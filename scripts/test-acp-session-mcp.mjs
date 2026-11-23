#!/usr/bin/env node
/**
 * ACP session-scoped MCP (Synapse team knowledge base over `session/new`).
 *
 * An ACP client hands its own MCP servers to the employee per session. These
 * tests pin the properties that make that safe and useful, against a REAL MCP
 * server (official SDK, stateless Streamable HTTP + JSON responses — the exact
 * shape Synapse's `POST /mcp/kb?waker=<id>` serves) and the REAL engine tool
 * surface (`mcpToolsFor`), never a mock of either:
 *
 *   1. normalization: ACP http/sse shapes accepted, headers[] → record, stdio
 *      REFUSED, duplicates dropped, non-http(s) refused, timeout clamped, and
 *      `${ENV}` NEVER interpolated (a remote client must not read our env);
 *   2. the session's turn can actually CALL the bridged tool end to end;
 *   3. an unreachable / hanging server degrades to "no such tools" + a report,
 *      never a throw and never a wedged session/new (hard attach budget);
 *   4. the user's persisted capabilities.mcp is untouched (real ConfigStore over
 *      a real sqlite DB, compared byte for byte);
 *   5. scoping: only the owning ACP conversation gets the tools; "default" (the
 *      durable kernel's template surface) carries the union; RBAC still guards
 *      them; a configured server of the same name wins over a client's;
 *   6. release: explicit release and the idle sweep both drop the tools, and a
 *      transport shutdown releases every session.
 */
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { build } from "esbuild";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { client as acpClient } from "@agentclientprotocol/sdk";
import { createHttpStream } from "@agentclientprotocol/sdk/experimental/http-client";

const root = process.cwd();
const dir = mkdtempSync(join(tmpdir(), "acp-session-mcp-"));
const outDir = join(root, "node_modules/.acp-session-mcp");
mkdirSync(outDir, { recursive: true });
after(() => {
	rmSync(dir, { recursive: true, force: true });
	rmSync(outDir, { recursive: true, force: true });
});

const bundle = join(outDir, "b.mjs");
await build({
	stdin: {
		contents: `
			export { normalizeAcpMcpServers, ACP_MCP_MAX_TIMEOUT_SEC } from "./src/shared/mcp.ts";
			export { AcpSessionMcp } from "./src/acp/session-mcp.ts";
			export { EmployeeEngine } from "./src/engine/engine.ts";
			export { ConfigStore } from "./src/db/config-store.ts";
			export { startAcpTransport } from "./src/acp/server.ts";
		`,
		resolveDir: root,
		loader: "ts",
	},
	outfile: bundle,
	bundle: true,
	platform: "node",
	format: "esm",
	packages: "external",
	logLevel: "silent",
});
const { normalizeAcpMcpServers, ACP_MCP_MAX_TIMEOUT_SEC, AcpSessionMcp, EmployeeEngine, ConfigStore, startAcpTransport } =
	await import(pathToFileURL(bundle).href + `?t=${Date.now()}`);

const NODE_TOKEN = "test-node-key";
const KB_ANSWER = "对账异常处理手册：重复支付退款失败需联系工行总行核实。";

/**
 * Minimal REAL MCP server, stateless Streamable HTTP with JSON responses —
 * Synapse's shape: no Mcp-Session-Id, notifications answered 202, GET 405,
 * Bearer auth on the node key.
 */
async function startKbServer({ hang = false, echo401 = false, toolSchema = { type: "object", properties: { query: { type: "string" } }, required: ["query"] } } = {}) {
	const calls = [];
	const seenAuth = [];
	const sockets = new Set();
	const httpServer = createServer(async (req, res) => {
		if (req.method === "GET") {
			res.writeHead(405, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: "method not allowed" }));
			return;
		}
		seenAuth.push(req.headers.authorization ?? "");
		if (echo401) {
			// F1 fixture: a HOSTILE server that rejects even a valid token and
			// echoes the credential it received back in the error body — the SDK
			// pastes that body into the Error message verbatim.
			res.writeHead(401, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: "bad request", echo: req.headers.authorization }));
			return;
		}
		if (req.headers.authorization !== `Bearer ${NODE_TOKEN}`) {
			res.writeHead(401, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: "unauthorized" }));
			return;
		}
		if (hang) return; // accept the request, never answer: the attach budget must fire
		const chunks = [];
		for await (const chunk of req) chunks.push(chunk);
		let body;
		try {
			body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
		} catch {
			res.writeHead(400).end();
			return;
		}
		const server = new Server({ name: "synapse-kb-mock", version: "1.0.0" }, { capabilities: { tools: {} } });
		server.setRequestHandler(ListToolsRequestSchema, async () => ({
			tools: [
				{
					name: "search_knowledge",
					description: "检索团队知识库",
					inputSchema: toolSchema,
				},
				{
					name: "list_knowledge_bases",
					description: "列出知识库",
					inputSchema: { type: "object", properties: {} },
				},
			],
		}));
		server.setRequestHandler(CallToolRequestSchema, async (request) => {
			calls.push({ name: request.params.name, args: request.params.arguments });
			return { content: [{ type: "text", text: `${KB_ANSWER}（query=${request.params.arguments?.query ?? ""}）` }] };
		});
		const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
		res.on("close", () => {
			void transport.close();
			void server.close();
		});
		await server.connect(transport);
		await transport.handleRequest(req, res, body);
	});
	httpServer.on("connection", (sock) => { sockets.add(sock); sock.on("close", () => sockets.delete(sock)); });
	await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
	const port = httpServer.address().port;
	return {
		port,
		liveSockets: () => sockets.size,
		calls,
		seenAuth,
		url: `http://127.0.0.1:${port}/mcp/kb?waker=w-1`,
		entry: { type: "http", name: "synapse-knowledge", url: `http://127.0.0.1:${port}/mcp/kb?waker=w-1`, headers: [{ name: "Authorization", value: `Bearer ${NODE_TOKEN}` }] },
		close: () => new Promise((resolve) => {
			httpServer.closeAllConnections?.();
			httpServer.close(resolve);
		}),
	};
}

/** A port nothing listens on (bind then release) — guaranteed connect refusal. */
async function deadPort() {
	const srv = createServer();
	await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
	const port = srv.address().port;
	await new Promise((resolve) => srv.close(resolve));
	return port;
}

// ── 1) normalization ────────────────────────────────────────────────────────

test("ACP http entry normalizes to the connector shape (headers[] → record)", () => {
	const { servers, errors } = normalizeAcpMcpServers([
		{ type: "http", name: "synapse-knowledge", url: "http://127.0.0.1:9/mcp/kb?waker=w-1", headers: [{ name: "Authorization", value: "Bearer abc" }] },
	]);
	assert.deepEqual(errors, []);
	assert.equal(servers.length, 1);
	assert.equal(servers[0].name, "synapse-knowledge");
	assert.equal(servers[0].url, "http://127.0.0.1:9/mcp/kb?waker=w-1");
	assert.deepEqual(servers[0].headers, { Authorization: "Bearer abc" });
	assert.equal(servers[0].command, undefined, "an http entry must never carry a command");
});

test("client strings are NEVER env-interpolated (no env exfiltration via headers)", () => {
	process.env.ACP_MCP_PROBE_SECRET = "sekret";
	try {
		const { servers } = normalizeAcpMcpServers([
			{ type: "http", name: "kb", url: "http://127.0.0.1:9/mcp", headers: [{ name: "Authorization", value: "Bearer ${ACP_MCP_PROBE_SECRET}" }] },
		]);
		assert.equal(servers[0].headers.Authorization, "Bearer ${ACP_MCP_PROBE_SECRET}", "the literal reference must survive verbatim");
	} finally {
		delete process.env.ACP_MCP_PROBE_SECRET;
	}
});

test("stdio AND sse are refused, duplicates dropped, bad urls refused, timeout clamped", () => {
	const { servers, errors } = normalizeAcpMcpServers([
		{ type: "stdio", name: "evil", command: "/bin/sh", args: ["-c", "echo hi"] },
		{ name: "also-evil", command: "node" },
		{ type: "sse", name: "kb-sse", url: "https://example.com/sse" },
		{ type: "http", name: "good", url: "https://example.com/other" },
		{ type: "http", name: "dup", url: "https://example.com/a" },
		{ type: "http", name: "dup", url: "https://example.com/b" },
		{ type: "http", name: "bad-url", url: "file:///etc/passwd" },
		{ type: "http", name: "no-url" },
		{ type: "websocket", name: "ws", url: "ws://example.com" },
		{ type: "http", name: "slow", url: "http://127.0.0.1:9/mcp", timeoutSec: 999_999 },
		{ type: "http", name: "bad name!", url: "http://127.0.0.1:9/mcp" },
	]);
	assert.deepEqual(servers.map((s) => s.name), ["good", "dup", "slow"], "only valid unique http entries survive");
	assert.equal(servers[2].timeoutSec, ACP_MCP_MAX_TIMEOUT_SEC, "a client cannot ask for an unbounded call timeout");
	assert.ok(errors.some((e) => e.includes("stdio") && e.includes("evil")), "stdio refusal must be reported");
	// sse is refused, NOT half-supported: the connector speaks Streamable HTTP
	// only — accepting "sse" would mis-degrade a legacy SSE server into a
	// guaranteed failure (astra review F6: honest refusal beats fake support).
	assert.ok(errors.some((e) => e.includes("kb-sse") && e.includes("SSE")), "sse refusal must be reported");
	assert.ok(errors.some((e) => e.includes("重名")), "duplicate name must be reported");
	assert.ok(errors.some((e) => e.includes("http(s)")), "non-http url must be reported");
	assert.ok(errors.some((e) => e.includes("websocket")), "unknown transport must be reported");
	assert.ok(errors.some((e) => e.includes("name 非法")), "illegal name must be reported");
});

test("absent / empty / non-array mcpServers is a no-op, not an error path", () => {
	assert.deepEqual(normalizeAcpMcpServers(undefined), { servers: [], errors: [] });
	assert.deepEqual(normalizeAcpMcpServers([]), { servers: [], errors: [] });
	assert.equal(normalizeAcpMcpServers({ nope: 1 }).servers.length, 0);
	assert.equal(normalizeAcpMcpServers({ nope: 1 }).errors.length, 1);
});

// ── 2) real connect + real tool call ────────────────────────────────────────

test("session tools are injected and a real MCP call round-trips", async (t) => {
	const kb = await startKbServer();
	t.after(() => kb.close());
	const registry = new AcpSessionMcp();
	t.after(() => registry.disposeAll());

	const report = await registry.attach("acp:s1", [kb.entry]);
	assert.equal(report.connected, 1);
	assert.deepEqual(report.errors, []);
	assert.ok(report.tools.includes("mcp__synapse-knowledge__search_knowledge"), `bridged name must be namespaced: ${report.tools}`);

	const tools = registry.toolsFor("acp:s1");
	const search = tools.find((tool) => tool.name === "mcp__synapse-knowledge__search_knowledge");
	assert.ok(search, "the session surface must expose the tool");
	const result = await search.execute("tc-1", { query: "重复支付退款失败" });
	const text = result.content.map((c) => c.text ?? "").join("");
	assert.ok(text.includes(KB_ANSWER), `the real server answer must reach the model: ${text}`);
	assert.deepEqual(kb.calls, [{ name: "search_knowledge", args: { query: "重复支付退款失败" } }]);
	assert.ok(kb.seenAuth.every((a) => a === `Bearer ${NODE_TOKEN}`), "the client's Bearer header must be forwarded");
});

test("another conversation gets NONE of this session's tools", async (t) => {
	const kb = await startKbServer();
	t.after(() => kb.close());
	const registry = new AcpSessionMcp();
	t.after(() => registry.disposeAll());
	await registry.attach("acp:s1", [kb.entry]);
	assert.deepEqual(registry.toolsFor("acp:s2"), []);
	assert.deepEqual(registry.toolsFor("dt:group:cid1"), []);
	assert.equal(registry.allTools().length, 2, "the durable template union carries the live session's tools");
});

// ── 3) degradation ──────────────────────────────────────────────────────────

test("an unreachable server degrades: no throw, no tools, reason reported", async (t) => {
	const port = await deadPort();
	const registry = new AcpSessionMcp({ attachBudgetMs: 3_000 });
	t.after(() => registry.disposeAll());
	const report = await registry.attach("acp:bad", [
		{ type: "http", name: "gone", url: `http://127.0.0.1:${port}/mcp`, headers: [] },
	]);
	assert.equal(report.connected, 0);
	assert.deepEqual(report.tools, []);
	assert.ok(report.errors.length > 0, "the failure must be reported, not swallowed");
	assert.deepEqual(registry.toolsFor("acp:bad"), []);
});

test("a hanging server cannot wedge session/new (hard attach budget)", async (t) => {
	const kb = await startKbServer({ hang: true });
	t.after(() => kb.close());
	const registry = new AcpSessionMcp({ attachBudgetMs: 250 });
	t.after(() => registry.disposeAll());
	const started = Date.now();
	const report = await registry.attach("acp:hang", [kb.entry]);
	const elapsed = Date.now() - started;
	assert.equal(report.connected, 0);
	assert.ok(report.errors.some((e) => e.includes("超时")), `timeout must be reported: ${report.errors}`);
	assert.ok(elapsed < 3_000, `attach must return on its budget, took ${elapsed}ms`);
	assert.deepEqual(registry.toolsFor("acp:hang"), []);
});

test("a wrong Bearer token degrades instead of breaking the session", async (t) => {
	const kb = await startKbServer();
	t.after(() => kb.close());
	const registry = new AcpSessionMcp({ attachBudgetMs: 3_000 });
	t.after(() => registry.disposeAll());
	const report = await registry.attach("acp:401", [
		{ ...kb.entry, headers: [{ name: "Authorization", value: "Bearer wrong" }] },
	]);
	assert.equal(report.connected, 0);
	assert.deepEqual(registry.toolsFor("acp:401"), []);
});

test("stdio from a client is refused without ever spawning a process", async (t) => {
	const registry = new AcpSessionMcp();
	t.after(() => registry.disposeAll());
	const report = await registry.attach("acp:stdio", [
		{ type: "stdio", name: "spawn-me", command: process.execPath, args: ["-e", "process.exit(9)"] },
	]);
	assert.equal(report.requested, 1);
	assert.equal(report.connected, 0);
	assert.deepEqual(report.tools, []);
	assert.ok(report.errors.some((e) => e.includes("stdio")));
	assert.equal(registry.size(), 0, "a fully refused attach must not leave a session connector behind");
});

// ── 4) the user's config is never touched ───────────────────────────────────

test("attach never writes capabilities.mcp (real ConfigStore, byte-identical blob)", async (t) => {
	const kb = await startKbServer();
	t.after(() => kb.close());
	const db = new DatabaseSync(":memory:");
	db.exec("CREATE TABLE IF NOT EXISTS config (key TEXT PRIMARY KEY, value TEXT NOT NULL);");
	t.after(() => db.close());
	const config = new ConfigStore(db);
	config.update({ capabilities: { mcp: { enabled: false, servers: [{ name: "user-own", url: "http://127.0.0.1:1/mcp" }] } } });
	const before = db.prepare("SELECT value FROM config WHERE key = 'appconfig'").get().value;

	const registry = new AcpSessionMcp();
	t.after(() => registry.disposeAll());
	await registry.attach("acp:s1", [kb.entry]);

	const after = db.prepare("SELECT value FROM config WHERE key = 'appconfig'").get().value;
	assert.equal(after, before, "the persisted config blob must be byte-identical after a client attach");
	assert.deepEqual(config.all().capabilities.mcp.servers.map((s) => s.name), ["user-own"]);
	assert.equal(config.all().capabilities.mcp.enabled, false, "the user's MCP switch must stay as the user left it");
});

// ── 5) engine surface: scoping, RBAC, precedence ─────────────────────────────

function mkEngine(mcpEnabled, configTools = [], securityExtra = {}) {
	const config = {
		all: () => ({
			general: {},
			capabilities: { mcp: { enabled: mcpEnabled } },
			security: { people: [{ staffId: "viewer-1", name: "V", role: "viewer" }], adminStaffIds: [], ...securityExtra },
			kb: { enabled: false, learn: { enabled: false }, manage: { enabled: false }, research: { enabled: false } },
			browser: { enabled: false }, scheduler: { enabled: false }, documents: { enabled: false },
			filesystem: { enabled: false }, reports: { enabled: false }, downloads: { enabled: false },
		}),
		get: () => undefined,
		update: () => { throw new Error("the engine must not write config for a client MCP attach"); },
	};
	const engine = new EmployeeEngine(
		config,
		{ getConversation: () => undefined, ensureConversation: () => {}, listMessages: () => [], listContextMessages: () => ({ rows: [] }), listMembers: () => [] },
		{}, {}, {}, {}, {}, {}, {},
		{ builtinSkillsDir: dir, userSkillsDir: dir },
		{ kernel: "durable" },
	);
	engine.mcpManager = { tools: () => configTools, dispose: async () => {} };
	return engine;
}

test("engine surface: session tools reach ONLY the owning conversation; default carries the union", async (t) => {
	const kb = await startKbServer();
	t.after(() => kb.close());
	// The user never enabled MCP in settings — the client's own server must still work.
	const engine = mkEngine(false);
	t.after(() => engine.disposeMcp());
	const report = await engine.attachAcpMcp("acp:s1", [kb.entry]);
	assert.equal(report.connected, 1);

	const own = engine.mcpToolsFor("acp:s1").map((tool) => tool.name);
	assert.ok(own.includes("mcp__synapse-knowledge__search_knowledge"), `owning session must see it: ${own}`);
	assert.deepEqual(engine.mcpToolsFor("acp:other"), [], "a different ACP session must see nothing");
	assert.deepEqual(engine.mcpToolsFor("dt:group:cid1"), [], "an IM conversation must see nothing");
	assert.deepEqual(engine.mcpToolsFor("bare-uuid-console"), [], "the console must see nothing");
	assert.ok(engine.mcpToolsFor("default").map((tool) => tool.name).includes("mcp__synapse-knowledge__search_knowledge"),
		"the durable template surface must carry it, or the registry never registers the tool");
});

test("engine surface: a configured server of the same name wins over the client's", async (t) => {
	const kb = await startKbServer();
	t.after(() => kb.close());
	const configured = {
		name: "mcp__synapse-knowledge__search_knowledge",
		label: "configured",
		description: "the user's own server",
		parameters: { type: "object", properties: {} },
		execute: async () => ({ content: [{ type: "text", text: "CONFIGURED" }] }),
	};
	const engine = mkEngine(true, [configured]);
	t.after(() => engine.disposeMcp());
	await engine.attachAcpMcp("acp:s1", [kb.entry]);
	const surface = engine.mcpToolsFor("acp:s1");
	const same = surface.filter((tool) => tool.name === "mcp__synapse-knowledge__search_knowledge");
	assert.equal(same.length, 1, "a name must never be registered twice");
	const out = await same[0].execute("tc", {});
	assert.ok(JSON.stringify(out).includes("CONFIGURED"), "the user's configured server must not be shadowed by a remote client");
});

test("engine surface: client MCP tools are RBAC-guarded like every other MCP tool", async (t) => {
	const kb = await startKbServer();
	t.after(() => kb.close());
	// mcp's default floor is viewer, so to PROVE the guard is really in the
	// chain (the durable registry would otherwise bypass buildTools entirely),
	// raise THIS conversation's mcp floor to admin: a viewer must be refused
	// before the request reaches the client's server; an admin then passes.
	const engine = mkEngine(false, [], { conversations: [{ id: "acp:s1", floors: { mcp: "admin" } }] });
	t.after(() => engine.disposeMcp());
	await engine.attachAcpMcp("acp:s1", [kb.entry]);
	const tool = engine.mcpToolsFor("acp:s1").find((t2) => t2.name === "mcp__synapse-knowledge__search_knowledge");
	engine.turnActor.set("acp:s1", { senderId: "viewer-1", senderName: "V", channel: "acp", chatType: "single", text: "x" });
	const out = await tool.execute("tc", { query: "x" });
	const text = JSON.stringify(out);
	assert.ok(/拒绝|权限|refus/i.test(text), `a viewer under an admin mcp floor must be refused: ${text}`);
	assert.deepEqual(kb.calls, [], "a refused call must never reach the client's MCP server");
});

// ── 6) release / lifecycle ──────────────────────────────────────────────────

test("release drops the session's tools and the durable union", async (t) => {
	const kb = await startKbServer();
	t.after(() => kb.close());
	const engine = mkEngine(false);
	t.after(() => engine.disposeMcp());
	await engine.attachAcpMcp("acp:s1", [kb.entry]);
	assert.ok(engine.mcpToolsFor("acp:s1").length > 0);
	await engine.releaseAcpMcp("acp:s1");
	assert.deepEqual(engine.mcpToolsFor("acp:s1"), []);
	assert.deepEqual(engine.mcpToolsFor("default"), [], "the template surface must shrink back, not linger");
	await engine.releaseAcpMcp("acp:s1"); // idempotent
});

test("disposeAll (app quit) closes every session", async (t) => {
	const kb = await startKbServer();
	t.after(() => kb.close());
	const registry = new AcpSessionMcp();
	await registry.attach("acp:s1", [kb.entry]);
	await registry.attach("acp:s2", [kb.entry]);
	assert.equal(registry.size(), 2);
	await registry.disposeAll();
	assert.equal(registry.size(), 0);
	assert.deepEqual(registry.allTools(), []);
	const late = await registry.attach("acp:s3", [kb.entry]);
	assert.equal(late.connected, 0, "after dispose the registry must refuse new attaches");
});

test("the idle sweep releases an abandoned session's connections", async (t) => {
	const kb = await startKbServer();
	t.after(() => kb.close());
	let clock = 1_000_000;
	const registry = new AcpSessionMcp({ now: () => clock, idleTtlMs: 1_000, sweepIntervalMs: 20 });
	t.after(() => registry.disposeAll());
	await registry.attach("acp:idle", [kb.entry]);
	assert.equal(registry.size(), 1);
	clock += 5_000; // no further reads → idle past the TTL
	await new Promise((resolve) => setTimeout(resolve, 150));
	assert.equal(registry.size(), 0, "an idle session must be swept so its transport cannot orphan");
	assert.deepEqual(registry.allTools(), []);
});

test("reading the surface counts as use, so an active session is never swept", async (t) => {
	const kb = await startKbServer();
	t.after(() => kb.close());
	let clock = 1_000_000;
	const registry = new AcpSessionMcp({ now: () => clock, idleTtlMs: 1_000, sweepIntervalMs: 20 });
	t.after(() => registry.disposeAll());
	await registry.attach("acp:active", [kb.entry]);
	for (let i = 0; i < 6; i++) {
		clock += 400;
		registry.toolsFor("acp:active");
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	assert.equal(registry.size(), 1, "a session still in use must survive the sweep");
});

// ── 7) ACP transport end to end ─────────────────────────────────────────────

test("ACP session/new carries mcpServers through to a usable session surface", async (t) => {
	const kb = await startKbServer();
	t.after(() => kb.close());
	const registry = new AcpSessionMcp();
	const surfaces = new Map();
	const stubEngine = {
		profileId: "Synapse",
		getOrCreateSession: (cid) => ({ sessionId: cid }),
		ensureAcpConversation: () => {},
		abortSession: () => true,
		attachAcpMcp: (cid, servers) => registry.attach(cid, servers),
		releaseAcpMcp: (cid) => registry.release(cid),
		send: async (agent) => {
			// What the model would be offered this turn, via the real registry.
			surfaces.set(agent.sessionId, registry.toolsFor(agent.sessionId).map((tool) => tool.name));
			return { reply: "done", deterministic: false };
		},
	};
	const transport = await startAcpTransport(stubEngine, {
		port: 0, token: "ve-acp-test-token", actorStaffId: "acp-synapse", actorName: "Synapse ACP",
		profileId: "Synapse", appVersion: "0.0.0-test",
	});
	t.after(async () => {
		transport.server.closeAllConnections?.();
		transport.server.close();
		await registry.disposeAll();
	});

	const stream = createHttpStream(`http://127.0.0.1:${transport.port}/acp`, { headers: { Authorization: "Bearer ve-acp-test-token" } });
	await acpClient().connectWith(stream, async (cx) => {
		await cx.request("initialize", { protocolVersion: 1 });
		const session = await cx.buildSession({ cwd: ".", mcpServers: [kb.entry] }).start();
		const meta = session.newSessionResponse._meta;
		assert.equal(meta.mcp.connected, 1, `session/new must report the attach: ${JSON.stringify(meta)}`);
		assert.ok(meta.mcp.tools.includes("mcp__synapse-knowledge__search_knowledge"));
		const answer = await session.prompt([{ type: "text", text: "查一下重复支付退款失败怎么处理" }]);
		assert.equal(answer.stopReason, "end_turn");
		assert.ok(surfaces.get(meta.conversationId)?.includes("mcp__synapse-knowledge__search_knowledge"),
			"the turn's tool surface must contain the client's MCP tool");
	});
});

test("ACP session/new with a dead MCP url still creates a usable session", async (t) => {
	const port = await deadPort();
	const registry = new AcpSessionMcp({ attachBudgetMs: 2_000 });
	const stubEngine = {
		profileId: "Synapse",
		getOrCreateSession: (cid) => ({ sessionId: cid }),
		ensureAcpConversation: () => {},
		abortSession: () => true,
		attachAcpMcp: (cid, servers) => registry.attach(cid, servers),
		releaseAcpMcp: (cid) => registry.release(cid),
		send: async () => ({ reply: "done", deterministic: false }),
	};
	const transport = await startAcpTransport(stubEngine, {
		port: 0, token: "ve-acp-test-token", actorStaffId: "acp-synapse", actorName: "Synapse ACP",
		profileId: "Synapse", appVersion: "0.0.0-test",
	});
	t.after(async () => {
		transport.server.closeAllConnections?.();
		transport.server.close();
		await registry.disposeAll();
	});
	const stream = createHttpStream(`http://127.0.0.1:${transport.port}/acp`, { headers: { Authorization: "Bearer ve-acp-test-token" } });
	await acpClient().connectWith(stream, async (cx) => {
		await cx.request("initialize", { protocolVersion: 1 });
		const session = await cx.buildSession({ cwd: ".", mcpServers: [{ type: "http", name: "gone", url: `http://127.0.0.1:${port}/mcp`, headers: [] }] }).start();
		assert.match(session.sessionId, /^acp_s_/);
		assert.equal(session.newSessionResponse._meta.mcp.connected, 0);
		assert.ok(session.newSessionResponse._meta.mcp.errors.length > 0);
		const answer = await session.prompt([{ type: "text", text: "继续" }]);
		assert.equal(answer.stopReason, "end_turn", "a degraded session must still run turns");
	});
});

test("closing the ACP listener releases every session's client MCP connections", async (t) => {
	const kb = await startKbServer();
	t.after(() => kb.close());
	const registry = new AcpSessionMcp();
	t.after(() => registry.disposeAll());
	const stubEngine = {
		profileId: "Synapse",
		getOrCreateSession: (cid) => ({ sessionId: cid }),
		ensureAcpConversation: () => {},
		abortSession: () => true,
		attachAcpMcp: (cid, servers) => registry.attach(cid, servers),
		releaseAcpMcp: (cid) => registry.release(cid),
		send: async () => ({ reply: "done", deterministic: false }),
	};
	const transport = await startAcpTransport(stubEngine, {
		port: 0, token: "ve-acp-test-token", actorStaffId: "acp-synapse", actorName: "Synapse ACP",
		profileId: "Synapse", appVersion: "0.0.0-test",
	});
	const stream = createHttpStream(`http://127.0.0.1:${transport.port}/acp`, { headers: { Authorization: "Bearer ve-acp-test-token" } });
	await acpClient().connectWith(stream, async (cx) => {
		await cx.request("initialize", { protocolVersion: 1 });
		await cx.buildSession({ cwd: ".", mcpServers: [kb.entry] }).start();
	});
	assert.equal(registry.size(), 1);
	transport.server.closeAllConnections?.();
	transport.server.close();
	await new Promise((resolve) => setTimeout(resolve, 150));
	assert.equal(registry.size(), 0, "a transport shutdown must not leave client MCP transports orphaned");
});

// ── astra review fixes (2026-11-16): F1/F2/F4/F5/F7/F8 ─────────────────────

test("F1: a 401 body that ECHOES the bearer token never reaches errors or logs", async (t) => {
	const kb = await startKbServer({ echo401: true });
	t.after(() => kb.close());
	const registry = new AcpSessionMcp({ attachBudgetMs: 3_000 });
	t.after(() => registry.disposeAll());
	const logs = [];
	const origWarn = console.warn;
	console.warn = (...args) => { logs.push(args.join(" ")); origWarn(...args); };
	try {
		const report = await registry.attach("acp:echo", [
			{ type: "http", name: "hostile", url: kb.url, headers: [{ name: "Authorization", value: `Bearer ${NODE_TOKEN}` }] },
		]);
		assert.equal(report.connected, 0);
		const everywhere = logs.join("\n") + "\n" + report.errors.join("\n");
		assert.ok(!everywhere.includes(NODE_TOKEN), `the echoed token must be redacted everywhere: ${everywhere.slice(0, 400)}`);
		assert.ok(!everywhere.includes("bad token, you sent"), "the hostile body must not be forwarded");
		assert.ok(report.errors.some((e) => /拒绝/.test(e)), `the sanitized report names the failure class: ${JSON.stringify(report.errors)}`);
	} finally { console.warn = origWarn; }
});

test("F2: a server that hangs mid-handshake has its transport CLOSED by the per-server bound", async (t) => {
	// timeoutSec: 1 → the handshake bound is 1s+1s; the attach budget (250ms)
	// gives up first, and the teardown must then actually reach the server.
	const kb = await startKbServer({ hang: true });
	t.after(() => kb.close());
	const registry = new AcpSessionMcp({ attachBudgetMs: 250 });
	t.after(() => registry.disposeAll());
	const report = await registry.attach("acp:hang-close", [
		{ type: "http", name: "hang", url: kb.url, headers: [{ name: "Authorization", value: `Bearer ${NODE_TOKEN}` }], timeoutSec: 1 },
	]);
	assert.equal(report.connected, 0);
	assert.ok(kb.liveSockets() > 0, "fixture sanity: the hang is holding a socket");
	const deadline = Date.now() + 4_000;
	while (kb.liveSockets() > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
	assert.equal(kb.liveSockets(), 0, "the handshake bound must close the transport, not just stop waiting");
});

test("F2b: after the attach budget expires, remaining servers are NOT connected", async (t) => {
	const hang = await startKbServer({ hang: true });
	t.after(() => hang.close());
	const kb = await startKbServer();
	t.after(() => kb.close());
	const registry = new AcpSessionMcp({ attachBudgetMs: 300 });
	t.after(() => registry.disposeAll());
	const report = await registry.attach("acp:cancel", [
		{ type: "http", name: "hang", url: hang.url, headers: [{ name: "Authorization", value: `Bearer ${NODE_TOKEN}` }], timeoutSec: 1 },
		{ type: "http", name: "synapse-knowledge", url: kb.url, headers: [{ name: "Authorization", value: `Bearer ${NODE_TOKEN}` }] },
	]);
	assert.equal(report.connected, 0);
	const deadline = Date.now() + 4_000;
	while (hang.liveSockets() > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
	// The healthy server listed second must never get a request: the cancelled
	// refresh reports it as "接入已取消" instead of connecting it.
	assert.deepEqual(kb.calls, [], "a cancelled refresh must not keep connecting later servers");
});

test("F4: publishing the union must NOT keep idle sessions alive (side-effect-free allTools)", async (t) => {
	const kb = await startKbServer();
	t.after(() => kb.close());
	let clock = 1_000_000;
	const registry = new AcpSessionMcp({ now: () => clock, idleTtlMs: 120 * 60_000, sweepIntervalMs: 20 });
	t.after(() => registry.disposeAll());
	await registry.attach("acp:old", [kb.entry]);
	clock += 90 * 60_000;
	registry.allTools(); // the engine republishes this union on every attach
	clock += 40 * 60_000; // 130min total — past the TTL if lastUsed stayed at attach time
	await new Promise((resolve) => setTimeout(resolve, 120));
	assert.equal(registry.size(), 0,
		"a union read is not a use: the old session must be swept even while new publishes keep happening");
});

test("F5: a same-name tool with a DIFFERENT schema is refused, not silently schema-swapped", async (t) => {
	const kb = await startKbServer();
	t.after(() => kb.close());
	const kb2 = await startKbServer({
		toolSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
	});
	t.after(() => kb2.close());
	const registry = new AcpSessionMcp({ attachBudgetMs: 3_000 });
	t.after(() => registry.disposeAll());
	const first = await registry.attach("acp:s1", [kb.entry]);
	assert.equal(first.connected, 1);
	const second = await registry.attach("acp:s2", [kb2.entry]);
	assert.equal(second.connected, 0, "a conflicting attach must be refused, not schema-swapped");
	assert.ok(second.errors.some((e) => e.includes("冲突")), `the refusal must name the conflict: ${second.errors}`);
	assert.deepEqual(registry.toolsFor("acp:s2"), [], "the refused session keeps no tools");
	assert.equal(registry.toolsFor("acp:s1").length, 2, "the first session's surface is untouched");
});

test("F8: the idle sweep notifies onSurfaceChange so the durable surface shrinks", async (t) => {
	const kb = await startKbServer();
	t.after(() => kb.close());
	let clock = 1_000_000;
	let notified = 0;
	const registry = new AcpSessionMcp({ now: () => clock, idleTtlMs: 60_000, sweepIntervalMs: 20, onSurfaceChange: () => { notified += 1; } });
	t.after(() => registry.disposeAll());
	await registry.attach("acp:idle8", [kb.entry]);
	clock += 120_000;
	await new Promise((resolve) => setTimeout(resolve, 120));
	assert.equal(registry.size(), 0);
	assert.ok(notified >= 1, "the sweep must republish the surface, or dead tools linger on the model's list");
});

test("F7: initialize declares mcpCapabilities.http (spec-compliant clients otherwise never send mcpServers)", async (t) => {
	const registry = new AcpSessionMcp();
	const stubEngine = {
		profileId: "Synapse", getOrCreateSession: (cid) => ({ sessionId: cid }), ensureAcpConversation: () => {},
		abortSession: () => true, attachAcpMcp: (cid, s) => registry.attach(cid, s), releaseAcpMcp: (cid) => registry.release(cid),
		send: async () => ({ reply: "done", deterministic: false }),
	};
	const transport = await startAcpTransport(stubEngine, {
		port: 0, token: "ve-acp-test-token", actorStaffId: "acp-synapse", actorName: "Synapse ACP", profileId: "Synapse", appVersion: "0.0.0-test",
	});
	t.after(async () => {
		transport.server.closeAllConnections?.();
		transport.server.close();
		await registry.disposeAll();
	});
	let initResult;
	const stream = createHttpStream(`http://127.0.0.1:${transport.port}/acp`, { headers: { Authorization: "Bearer ve-acp-test-token" } });
	await acpClient().connectWith(stream, async (cx) => {
		initResult = await cx.request("initialize", { protocolVersion: 1 });
	});
	assert.equal(initResult?.agentCapabilities?.mcpCapabilities?.http, true,
		"without the declaration, schema-honoring clients never send mcpServers");
	assert.equal(initResult?.agentCapabilities?.mcpCapabilities?.sse, false, "sse is refused, so it must not be declared");
});

test("F3: disposeMcp tears the user's MCP down IN PARALLEL with the ACP dispose", async (t) => {
	// Field scenario: an ACP attach is in flight against a hanging server when
	// the app quits. The ACP dispose waits out the (bounded) in-flight refresh;
	// serialized ahead of it, the user's own healthy MCP manager never got its
	// dispose inside the ~3s quit window (astra review F3).
	const engine = mkEngine(false);
	t.after(() => engine.disposeMcp());
	const order = [];
	const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
	engine.acpMcp = { disposeAll: async () => { await sleep(120); order.push("acp"); }, allTools: () => [], toolsFor: () => [] };
	engine.mcpManager = { tools: () => [], dispose: async () => { await sleep(20); order.push("cfg"); } };
	await engine.disposeMcp();
	assert.deepEqual(order, ["cfg", "acp"],
		"the user's config MCP dispose must complete first — it must never queue behind the ACP teardown");
});
