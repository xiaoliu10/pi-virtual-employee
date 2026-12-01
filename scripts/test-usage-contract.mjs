/**
 * Usage contract at the model-request boundary.
 * Production incident (2026-11-30): one worker session received
 * 「Cannot read properties of undefined (reading 'totalTokens')」 on three consecutive turns.
 *
 * Root cause (measured, see the tests below): pi-ai 1.5.2 sizes every request
 * with estimateContextTokens() → getLastAssistantUsageInfo(), which reads
 * `assistant.usage.totalTokens` for any assistant message that is neither
 * aborted nor error WITHOUT first checking that a usage record exists. VE's
 * stripStaleUsage() DELETED the record from kept assistant messages, and
 * fitToolResultText() applies it without a compaction summary in front — so
 * one overflow recovery left a transcript that threw inside request sizing, i.e.
 * before any byte left for the gateway, on EVERY later request of the session.
 * The empty error reply then walked the retry ladder (10×) into the
 * deterministic failure card. A later compaction happened to place a newer
 * summary message in front of the poisoned tail, which is why the 03:01Z turn
 * self-healed.
 *
 * These tests run the REAL engine, the REAL Agent SDK and the REAL pi-ai
 * OpenAI-compatible adapter against a local SSE gateway stub that counts
 * requests, so "the request never left" and "the request left" are both
 * observed facts here rather than source greps.
 */
import assert from "node:assert/strict";
import { after, test } from "node:test";
import http from "node:http";
import { DatabaseSync } from "node:sqlite";
import { rmSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const dir = await mkdtemp(join(root, "node_modules/.usage-contract-test-"));
after(() => rm(dir, { recursive: true, force: true }));

const bundle = join(dir, "usage-contract.mjs");
await build({
	stdin: {
		contents: `
			export { EmployeeEngine } from "./src/engine/engine.ts";
			export { fitToolResultText, stripStaleUsage, estimateTokensSafe } from "./src/engine/context.ts";
			export { calculateContextTokens, estimateContextTokens, estimateTokens, generateSummaryWithUsage } from "./src/engine/pi-compaction.ts";
			export { ConfigStore } from "./src/db/config-store.ts";
			export { HistoryStore } from "./src/db/history-store.ts";
			export { FileCredentialStore } from "./src/engine/credential-store.ts";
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
const { EmployeeEngine, fitToolResultText, stripStaleUsage, estimateTokensSafe, calculateContextTokens, estimateContextTokens, estimateTokens, generateSummaryWithUsage, ConfigStore, HistoryStore, FileCredentialStore } = await import(pathToFileURL(bundle).href);

const TOTAL_TOKENS_ERROR = "Cannot read properties of undefined (reading 'totalTokens')";
const ANSWER = "好的，已处理";
const SUMMARY = "## Goal\nok";
const ZERO_USAGE = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const textOf = (message) => (Array.isArray(message.content) ? message.content : [])
	.filter((part) => part?.type === "text")
	.map((part) => part.text)
	.join("");
const NOW = Date.now();
const user = (text, timestamp) => ({ role: "user", content: [{ type: "text", text }], timestamp });
/** A COMPLETED reply. `usage` is passed explicitly so each test documents the exact record shape it means. */
const reply = (text, timestamp, extra = {}) => ({
	role: "assistant",
	content: [{ type: "text", text }],
	api: "openai-completions",
	provider: "relay",
	model: "m",
	stopReason: "stop",
	timestamp,
	...extra,
});
/** What the 401 storm left behind: an empty error reply, no usage record. */
const failed = (timestamp) => ({
	role: "assistant",
	content: [],
	api: "openai-completions",
	provider: "relay",
	model: "m",
	stopReason: "error",
	errorMessage: '401: {"message":"Incorrect API key provided","type":"invalid_api_key"}',
	timestamp,
});

/** OpenAI-compatible chat.completions SSE stub. Counts requests and keeps their bodies. */
async function startGateway(t) {
	const requests = [];
	const server = http.createServer((req, res) => {
		const chunks = [];
		req.on("data", (chunk) => chunks.push(chunk));
		req.on("end", () => {
			if (req.method !== "POST") {
				// Model-info probes etc. — never a completion.
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ object: "list", data: [] }));
				return;
			}
			let body = {};
			try { body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); } catch { body = {}; }
			requests.push({ url: req.url, body });
			const summarizing = JSON.stringify(body.messages?.[0] ?? "").includes("context summarization assistant");
			const text = summarizing ? SUMMARY : ANSWER;
			res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
			const chunk = (payload) => res.write(`data: ${JSON.stringify({ id: "chatcmpl-test", object: "chat.completion.chunk", created: 1, model: "m", ...payload })}\n\n`);
			chunk({ choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] });
			chunk({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
			chunk({ choices: [], usage: { prompt_tokens: 120, completion_tokens: 8, total_tokens: 128 } });
			res.write("data: [DONE]\n\n");
			res.end();
		});
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise((resolve) => {
		server.closeAllConnections?.();
		server.close(() => resolve());
	}));
	return {
		baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
		requests,
		kinds: () => requests.map((r) => (JSON.stringify(r.body.messages?.[0] ?? "").includes("context summarization assistant") ? "summary" : "answer")),
	};
}

/** Real engine + real SDK + real pi-ai adapter (no streamFn double: the production request path). */
function makeEngine(t) {
	const db = new DatabaseSync(":memory:");
	db.exec("CREATE TABLE IF NOT EXISTS config (key TEXT PRIMARY KEY, value TEXT NOT NULL);");
	db.exec("CREATE TABLE IF NOT EXISTS conversations (id TEXT PRIMARY KEY, title TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, model_supplier_id TEXT, model_model_id TEXT, origin TEXT NOT NULL DEFAULT 'console');");
	db.exec("CREATE TABLE IF NOT EXISTS messages (id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT, created_at INTEGER NOT NULL);");
	db.exec("CREATE TABLE IF NOT EXISTS conversation_members (conversation_id TEXT NOT NULL, staff_id TEXT NOT NULL, name TEXT, first_seen_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL, message_count INTEGER NOT NULL, PRIMARY KEY (conversation_id, staff_id));");
	t.after(() => db.close());
	const config = new ConfigStore(db);
	const history = new HistoryStore(db);
	const authPath = join(dir, `auth-${Math.random().toString(36).slice(2, 8)}.json`);
	const store = new FileCredentialStore({ authPath });
	t.after(() => {
		try { rmSync(`${authPath}.lock`, { force: true }); } catch { /* best effort */ }
	});
	const knowledgeStub = { listMemoryIndex: () => [], listScopedMemoryIndex: () => [] };
	const stub = {};
	const engine = new EmployeeEngine(config, history, knowledgeStub, stub, stub, stub, stub, stub, stub, {
		builtinSkillsDir: dir,
		userSkillsDir: dir,
	}, {
		credentialStore: store,
		retrySleepFn: async () => {},
	});
	engine.setTelemetryStore({ recordTurn: () => {}, recordTool: () => {} });
	return { engine, config, history };
}

/** One OpenAI-compatible relay supplier; everything fake (RFC 2606 host is replaced by the local stub). */
function configure(config, baseUrl, extra = {}) {
	return config.update({
		model: {
			suppliers: [{ id: "s", name: "S", enabled: true, apiType: "openai", baseUrl, apiKey: "test-key", models: ["m"], ...extra }],
			defaultSupplierId: "s",
			defaultModelId: "m",
		},
	});
}

// ---------------------------------------------------------------------------
// THE regression. The transcript shape is exactly what fitToolResultText used
// to leave behind: a completed assistant reply whose usage record was deleted.
// Before the fix this turn burned all 10 retries in ~1ms each (no request ever
// left) and ended in the deterministic failure card carrying the TypeError.
// ---------------------------------------------------------------------------
test("regression (生产现场): an assistant reply without a usage record no longer bricks the session", async (t) => {
	const gateway = await startGateway(t);
	const { engine, config } = makeEngine(t);
	configure(config, gateway.baseUrl);
	const agent = engine.getOrCreateSession("conv-usage-repro");
	agent.state.messages.push(
		user("第一问", NOW - 3000),
		reply("第一答", NOW - 2000, { usage: undefined }),
		user("第二问", NOW - 1000),
	);

	// Hazard self-check: the RAW upstream call must still throw on this
	// transcript (same call rawStreamFn makes in production). If a future pi-ai
	// tolerates usage-less assistant messages this assertion fails on purpose —
	// it tells the maintainer the boundary normalization is no longer load-bearing.
	const raw = await engine.models.streamSimple(agent.state.model, { messages: agent.state.messages }, { apiKey: "test-key" }).result();
	assert.equal(raw.stopReason, "error");
	assert.equal(raw.errorMessage, TOTAL_TOKENS_ERROR);
	assert.equal(gateway.requests.length, 0, "the upstream failure happens before any request leaves");

	const result = await engine.send(agent, "继续");
	assert.equal(result.deterministic, false, `turn must not end in the deterministic failure card (reply: ${result.reply})`);
	assert.ok(!result.reply.includes(TOTAL_TOKENS_ERROR), `the TypeError must not reach the user (reply: ${result.reply})`);
	assert.ok(result.reply.includes(ANSWER), `the model's answer is delivered (reply: ${result.reply})`);
	assert.deepEqual(gateway.kinds(), ["answer"], "exactly one request — no retry ladder");
	assert.ok(JSON.stringify(gateway.requests[0].body).includes("第一答"), "the earlier reply is still sent, not dropped");
});

// Boundary precision: only the broken shape is touched.
test("boundary: a real usage record passes through by reference; only usage-less assistant messages get a zero record; the transcript itself is not mutated", async (t) => {
	const gateway = await startGateway(t);
	const { engine, config } = makeEngine(t);
	configure(config, gateway.baseUrl);
	const agent = engine.getOrCreateSession("conv-usage-identity");
	const realUsage = { input: 120, output: 8, cacheRead: 0, cacheWrite: 0, totalTokens: 128, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
	agent.state.messages.push(
		user("第一问", NOW - 4000),
		reply("带 usage", NOW - 3000, { usage: realUsage }),
		user("第二问", NOW - 2000),
		reply("无 usage", NOW - 1000, { usage: undefined }),
		user("第三问", NOW - 500),
	);
	const sent = [];
	const original = engine.models.streamSimple.bind(engine.models);
	engine.models.streamSimple = (model, context, options) => {
		sent.push(context);
		return original(model, context, options);
	};

	const result = await engine.send(agent, "继续");
	assert.equal(result.deterministic, false, `reply: ${result.reply}`);
	assert.ok(sent.length >= 1, "the turn reached the real request path");
	const messages = sent.at(-1).messages;
	const withReal = messages.find((m) => m.role === "assistant" && textOf(m) === "带 usage");
	const without = messages.find((m) => m.role === "assistant" && textOf(m) === "无 usage");
	assert.equal(withReal?.usage, realUsage, "a real record is forwarded as the SAME object — never rewritten, never merged");
	assert.deepEqual(without?.usage, ZERO_USAGE, "a missing record is completed with an all-zero Usage");
	assert.equal(agent.state.messages.find((m) => m.role === "assistant" && textOf(m) === "无 usage")?.usage, undefined, "normalization is request-local: the live transcript is left alone");
});

// The producer. fitToolResultText is the one stripStaleUsage caller that does
// NOT put a compaction summary in front of the kept messages, so its output is
// what pi-ai's estimator reads next.
test("producer: fitToolResultText zeroes (never deletes) kept assistant usage, and the rebuilt transcript passes the real estimator", async (t) => {
	const gateway = await startGateway(t);
	const { engine, config } = makeEngine(t);
	configure(config, gateway.baseUrl);
	const realUsage = { input: 40_000, output: 12, cacheRead: 0, cacheWrite: 0, totalTokens: 40_012, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
	const huge = "x".repeat(60_000); // 15k tokens at the ASCII rate
	const fake = {
		state: {
			messages: [
				user("任务", NOW - 3000),
				reply("", NOW - 2000, { content: [{ type: "toolCall", id: "c1", name: "shell", arguments: {} }], usage: realUsage }),
				{ role: "toolResult", toolCallId: "c1", toolName: "shell", content: [{ type: "text", text: huge }], isError: false, timestamp: NOW - 1000 },
			],
		},
	};
	const budget = 8000;
	assert.ok(estimateTokensSafe(fake.state.messages) >= budget, "fixture starts over budget");
	assert.equal(fitToolResultText(fake, budget), true, "fixture is recoverable by shortening the tool output");
	for (const message of fake.state.messages) {
		if (message.role === "assistant") {
			assert.deepEqual(message.usage, ZERO_USAGE, "a kept assistant message carries an all-zero record, not a deleted one");
		}
	}
	assert.notEqual(fake.state.messages[1].usage, realUsage, "the stale floor is still removed");

	// The call both fitToolResultText callers continue into (driveTurn / continue).
	const model = engine.getOrCreateSession("conv-fit").state.model;
	const out = await engine.models.streamSimple(model, { messages: fake.state.messages }, { apiKey: "test-key" }).result();
	assert.notEqual(out.errorMessage, TOTAL_TOKENS_ERROR);
	assert.deepEqual(gateway.kinds(), ["answer"], "the request actually leaves");
});

// The handoff's original hypothesis, kept as a guard: usage-less ERROR replies
// (the 401 storm) plus an over-budget transcript go through the pre-turn budget
// gate — compaction succeeds, the turn answers. Error replies are skipped by
// every estimator, so this path was never the crash; it must stay that way.
test("401-storm shape: usage-less error replies plus an over-budget transcript compact, then answer (pre-turn budget gate)", async (t) => {
	const gateway = await startGateway(t);
	const { engine, config } = makeEngine(t);
	configure(config, gateway.baseUrl, { modelContextWindow: { m: 60_000 }, modelMaxTokens: { m: 2000 } });
	const agent = engine.getOrCreateSession("conv-storm");
	// Production saves suppliers through the engine's config hook, which also writes
	// the relay key into the Models credential store for the borrowed builtin
	// provider (syncProviderCredentials) — that STORED key is what the keyless
	// compaction summarizer authenticates with. config.update() bypasses the hook,
	// so perform the same write here or the summarizer reports "Provider is not
	// configured" and recovery falls back to dropping messages.
	await engine.credentialStore.modify(agent.state.model.provider, async () => ({ type: "api_key", key: config.all().model.suppliers[0].apiKey }));
	const huge = "账".repeat(50_000); // CJK counts one token per character
	agent.state.messages.push(
		user("任务A", NOW - 9000),
		reply(huge, NOW - 8000, { usage: undefined }),
		user("任务B", NOW - 7000),
		failed(NOW - 6000),
		failed(NOW - 5000),
		reply("B 的回复", NOW - 4000, { usage: undefined }),
		user("继续", NOW - 3000),
	);

	const result = await engine.send(agent, "继续");
	assert.equal(result.deterministic, false, `reply: ${result.reply}`);
	assert.ok(result.reply.includes(ANSWER), `reply: ${result.reply}`);
	assert.deepEqual(gateway.kinds(), ["summary", "answer"], "pre-turn shrink (one summarization) then exactly one answer request");
	assert.equal(agent.state.messages.some((m) => m.role === "compactionSummary"), true, "the gate compacted before the first request");
	assert.ok(agent.state.messages.some((m) => m.role === "assistant"), "the kept tail survives compaction");
	// The kept tail may still be usage-less: the request boundary, not the
	// transcript, owns that repair. The next request succeeding above is the
	// behavioural proof; no live-transcript rewrite is required here.
});

// Summary call itself: a successful stream result with NO usage must return a
// complete zero Usage (upstream compaction.js combines historyUsage and
// turnPrefixResult.usage; letting undefined escape would crash that merge).
test("turn-prefix summary result without usage returns a complete zero record", async () => {
	const model = { api: "openai-completions", provider: "relay", id: "m", name: "m", reasoning: false, input: ["text"], cost: ZERO_USAGE.cost, contextWindow: 8192, maxTokens: 1024 };
	const noUsage = async () => ({
		async *[Symbol.asyncIterator]() {},
		result: async () => ({ role: "assistant", content: [{ type: "text", text: SUMMARY }], stopReason: "stop", timestamp: Date.now() }),
	});
	const result = await generateSummaryWithUsage(
		[user("任务", NOW)], model, 16_384, "test-key", undefined, undefined,
		undefined, undefined, undefined, noUsage, undefined, { enabled: false }, undefined, "session-1",
	);
	assert.equal(result.text, SUMMARY);
	assert.deepEqual(result.usage, ZERO_USAGE, "a successful summary without provider usage is zero-spend, not undefined");
});

test("normal usage maths is unchanged (missing record is zero, real totals stay exact)", () => {
	const real = { input: 100, output: 50, cacheRead: 25, cacheWrite: 10, totalTokens: 185, cost: { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 0.25, total: 3.75 } };
	assert.equal(calculateContextTokens(real), 185, "native totalTokens is authoritative");
	assert.equal(calculateContextTokens({ ...real, totalTokens: 0 }), 185, "zero total falls back to components");
	assert.equal(calculateContextTokens(undefined), 0);
	assert.equal(calculateContextTokens(null), 0);

	const messages = [user("q1", NOW - 2000), reply("a1", NOW - 1000, { usage: real }), user("q2", NOW)];
	const estimate = estimateContextTokens(messages);
	assert.equal(estimate.usageTokens, 185);
	assert.equal(estimate.lastUsageIndex, 1);
	assert.equal(estimate.trailingTokens, estimateTokens(messages[2]), "trailing user text still uses the unchanged estimator");
	assert.equal(estimate.tokens, 185 + estimateTokens(messages[2]));

	const missing = [user("q1", NOW - 2000), reply("a1", NOW - 1000, { usage: undefined }), user("q2", NOW)];
	const missingEstimate = estimateContextTokens(missing);
	assert.equal(missingEstimate.usageTokens, 0, "a missing record is skipped rather than read");
	assert.equal(missingEstimate.lastUsageIndex, null);
	assert.equal(missingEstimate.tokens, estimateTokens(missing[0]) + estimateTokens(missing[1]) + estimateTokens(missing[2]));
});

// Unit level pin of the producer change (next to the 2026-09-18 stale-floor test in test-context.mjs).
test("stripStaleUsage: stale record → all-zero record (floor removed, shape kept); nothing to do → same object", () => {
	const stale = reply("hello world", NOW, { usage: { input: 188_760, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 188_760, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
	assert.equal(estimateTokensSafe([stale]), 188_760, "fixture: the record pins the estimate");
	const neutralized = stripStaleUsage(stale);
	assert.deepEqual(neutralized.usage, ZERO_USAGE);
	assert.ok(estimateTokensSafe([neutralized]) < 1000, `expected char-based estimate, got ${estimateTokensSafe([neutralized])}`);
	assert.equal(stale.usage.totalTokens, 188_760, "the input message is not mutated");

	const u = user("任务", NOW);
	assert.equal(stripStaleUsage(u), u, "non-assistant messages pass through");
	const plain = reply("回答", NOW, { usage: undefined });
	assert.equal(stripStaleUsage(plain), plain, "a message without a record passes through");
});
