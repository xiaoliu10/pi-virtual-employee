/**
 * MCP connector: bridges external MCP servers' tools into the employee's
 * native tool set (pi 0.99 brought native MCP to the CLI harness; the employee
 * builds its own harness on agent-core, so this module does the same job in
 * engine space using the shared @modelcontextprotocol/sdk).
 *
 * Design:
 *  - Config lives in `capabilities.mcp` ({ enabled, servers[] }, standard
 *    mcpServers shape — see src/shared/mcp.ts).
 *  - `refresh()` connects to every enabled server and caches its tool list;
 *    `tools()` is a SYNC snapshot read by buildTools (sessions are built
 *    synchronously). The engine refreshes on startup and on config changes,
 *    and marks config changed when the tool surface changes so live sessions
 *    rebuild with the new tools.
 *  - Tool names are namespaced `mcp__<server>__<tool>` so they can never
 *    collide with built-ins. Tools are guarded under the "mcp" capability
 *    like every other capability tool.
 *  - A hung MCP server cannot wedge a turn: every call is bounded by the
 *    server's timeoutSec (default 60).
 */
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { Schema } from "@earendil-works/pi-schema";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { ConfigStore } from "../../db/config-store.js";
import { type McpServerConfig, normalizeMcpServers } from "../../shared/mcp.js";
import { refuse } from "./admin.js";

const CLIENT_INFO = { name: "pi-virtual-employee", version: "1.0.0" };
const DEFAULT_TIMEOUT_SEC = 60;

const mcpToolName = (server: string, tool: string): string => `mcp__${server}__${tool}`;

/** Wait `ms` with an unref'd timer, so a pending retire never keeps the process
 * alive on its own (a quit must not wait for a 30s grace period). */
const sleep = (ms: number): Promise<void> =>
	new Promise((resolve) => {
		const timer = setTimeout(resolve, ms);
		timer.unref?.();
	});

let clientSeq = 0;
const nextClientId = (): number => {
	clientSeq += 1;
	return clientSeq;
};

interface McpToolInfo {
	name: string;
	description?: string;
	inputSchema?: object;
}

interface ServerConn {
	config: McpServerConfig;
	client: Client;
	tools: McpToolInfo[];
	/** In-flight tool calls. A connection being retired waits for these to settle
	 * so a config change cannot kill a call another conversation is mid-way
	 * through (markConfigChanged only promises that turns finish). */
	inflight: number;
	/** Stable per-client identity used in the change signature. */
	id: number;
	/** Set once this connection is dropped; the retire loop stops waiting. */
	retiring?: boolean;
	/** Guards close() against a second call from the retire continuation or dispose. */
	closed?: boolean;
}

/** Bound on how long a retired connection may linger waiting for in-flight
 * calls; a hung server must not keep a process alive forever. */
const RETIRE_GRACE_MS = 30_000;

type McpContentBlock = { type: "text"; text: string } | { type: "image" | "audio"; mimeType?: string; data?: string } | { type: string; [k: string]: unknown };

/** Render an MCP CallToolResult into the model-facing text form. */
function renderToolResult(result: { content?: McpContentBlock[]; isError?: boolean }, server: string, tool: string): string {
	const blocks = Array.isArray(result.content) ? result.content : [];
	const parts = blocks.map((block) => {
		if (block.type === "text" && typeof block.text === "string") return block.text;
		if ((block.type === "image" || block.type === "audio") && typeof block.data === "string") {
			return `[${block.type}: ${block.mimeType ?? "unknown"}, ${Math.floor((block.data.length * 3) / 4)} bytes —— 已生成，未在文本中展示]`;
		}
		try {
			return `[${block.type}] ` + JSON.stringify(block).slice(0, 2000);
		} catch {
			return `[${block.type}] (不可序列化内容)`;
		}
	});
	const body = parts.join("\n").trim() || "(MCP 工具返回空结果)";
	return (result.isError ? `⚠️ MCP ${server}/${tool} 报告执行失败：\n` : "") + body;
}

export interface McpRefreshReport {
	name: string;
	ok: boolean;
	tools: number;
	error?: string;
}

export interface McpManagerDeps {
	/** Overridable for tests: spawn the MCP client for one server config. */
	connect?: (server: McpServerConfig) => Promise<Client>;
}

export class McpManager {
	private cache = new Map<string, ServerConn>();
	private lastSignature = "";
	private refreshInFlight: Promise<{ changed: boolean; report: McpRefreshReport[] }> | undefined;
	/** Set by cancelConnects(): runRefresh stops before connecting any further
	 * server. The astra review (2026-11-16, F2): after the attach budget expired,
	 * the refresh kept CONNECTING the remaining servers — wasted work and a
	 * longer orphan window for transports nobody is waiting on anymore. */
	private connectCancelled = false;
	private disposed = false;
	/** Connections dropped from the cache that may still be draining in-flight
	 * calls. dispose() must close these too, or a quit can finish while an old
	 * stdio client is still open (review P1). */
	private retired = new Set<ServerConn>();

	constructor(private readonly deps: McpManagerDeps = {}) {}

	/** Sync snapshot of cached bridged tools — empty until the first refresh lands. */
	tools(): AgentTool[] {
		const out: AgentTool[] = [];
		for (const [serverName, conn] of this.cache) {
			for (const tool of conn.tools) {
				out.push(this.bridgeTool(serverName, conn, tool));
			}
		}
		return out;
	}

	/** Human-readable one-line status for the capabilities show tool. */
	statusText(): string {
		if (this.cache.size === 0) return "MCP：无已连接服务器";
		const parts = [...this.cache.values()].map((conn) => `${conn.config.name}(${conn.tools.length} 工具)`);
		return `MCP：${parts.join("、")}`;
	}

	/** Connect + list tools for every enabled server. Concurrent calls share one
	 * run; returns whether the tool surface changed (so the engine only rebuilds
	 * sessions when something actually moved). */
	refresh(config: ConfigStore): Promise<{ changed: boolean; report: McpRefreshReport[] }> {
		const mcpConfig = config.all().capabilities?.mcp;
		// Config stores `${ENV}` references verbatim; resolve them HERE, at connect
		// time, so rotating an env var needs no re-save (review: persisted plaintext).
		const { servers, errors } = normalizeMcpServers(mcpConfig?.servers, process.env);
		const enabled = mcpConfig?.enabled === true ? servers.filter((s) => s.enabled !== false) : [];
		return this.startRefresh(enabled, errors);
	}

	/**
	 * Connect an EXPLICIT server list instead of reading capabilities.mcp.
	 *
	 * Used by the ACP transport for client-provided, SESSION-scoped servers
	 * (src/acp/session-mcp.ts): those never touch the user's persisted config,
	 * but they must inherit the exact same connect/timeout/retire/dispose
	 * machinery — a second copy of that logic is how orphaned stdio children
	 * and half-closed transports come back.
	 */
	refreshServers(servers: McpServerConfig[]): Promise<{ changed: boolean; report: McpRefreshReport[] }> {
		return this.startRefresh(servers.filter((s) => s.enabled !== false), []);
	}

	/** Stop an in-flight refresh from opening any further connections. The one
	 * already in flight cannot be aborted (the SDK connect has no signal); it is
	 * bounded by the per-server handshake timeout below instead. */
	cancelConnects(): void {
		this.connectCancelled = true;
	}

	private startRefresh(servers: McpServerConfig[], errors: string[]): Promise<{ changed: boolean; report: McpRefreshReport[] }> {
		if (this.refreshInFlight) return this.refreshInFlight;
		this.disposed = false;
		this.connectCancelled = false;
		this.refreshInFlight = this.runRefresh(servers, errors).finally(() => {
			this.refreshInFlight = undefined;
		});
		return this.refreshInFlight;
	}

	private async runRefresh(enabled: McpServerConfig[], errors: string[]): Promise<{ changed: boolean; report: McpRefreshReport[] }> {
		const report: McpRefreshReport[] = errors.map((error) => ({ name: "(配置)", ok: false, tools: 0, error }));
		const nextCache = new Map<string, ServerConn>();
		const pendingClose: Promise<unknown>[] = [];

		for (const server of enabled) {
			if (this.connectCancelled || this.disposed) {
				report.push({ name: server.name, ok: false, tools: 0, error: "接入已取消，未尝试连接" });
				continue;
			}
			const cacheKey = JSON.stringify(server);
			const cached = this.cache.get(server.name);
			try {
				// Reuse the live connection when the config is unchanged and still healthy.
				if (cached && JSON.stringify(cached.config) === cacheKey) {
					nextCache.set(server.name, cached);
					report.push({ name: server.name, ok: true, tools: cached.tools.length });
					continue;
				}
				const client = await this.connect(server);
				let listed: Awaited<ReturnType<Client["listTools"]>>;
				try {
					listed = await this.withTimeout(
						client.listTools(),
						(server.timeoutSec ?? DEFAULT_TIMEOUT_SEC) * 1000,
						`${server.name}: listTools 超时`,
					);
				} catch (err) {
					// The transport is live but discovery failed — without this close
					// the stdio child process leaks (never enters any cache).
					pendingClose.push(client.close().catch(() => {}));
					throw err;
				}
				const tools = (listed.tools ?? []).map((t: { name: string; description?: string; inputSchema?: object }) => ({
					name: t.name,
					description: t.description,
					inputSchema: t.inputSchema,
				}));
				nextCache.set(server.name, { config: server, client, tools, inflight: 0, id: nextClientId() });
				report.push({ name: server.name, ok: true, tools: tools.length });
			} catch (err) {
				report.push({ name: server.name, ok: false, tools: 0, error: err instanceof Error ? err.message : String(err) });
			}
		}

		// Include the CLIENT identity, not just tool names: replacing a connection
		// whose tool surface is identical still invalidates every live session,
		// because those sessions captured the OLD client (which we are about to
		// close). A name-only signature reported changed:false and left them
		// calling a closed transport (review).
		const signature = [...nextCache.values()]
			.map((conn) => `${conn.config.name}#${conn.id}:${conn.tools.map((t) => t.name).join(",")}`)
			.sort()
			.join("|");
		const changed = signature !== this.lastSignature;
		this.lastSignature = signature;
		// Close everything the new cache dropped: a config-changed replacement
		// (nextCache holds a NEW client for the same name) and servers that were
		// disabled or removed. stdio transports own a child process — skipping this
		// leaks one process per refresh (review B1/B2).
		for (const [name, oldConn] of this.cache) {
			const kept = nextCache.get(name);
			if (kept && kept.client === oldConn.client) continue;
			void this.retire(oldConn);
		}
		await Promise.allSettled(pendingClose);
		// A dispose() that started while this refresh was in flight wins: close
		// what this run produced instead of publishing a cache nobody will clear.
		if (this.disposed) {
			const late = [...nextCache.values()].map((conn) => conn.client.close().catch(() => {}));
			await Promise.allSettled(late);
			return { changed: false, report };
		}
		this.cache = nextCache;
		return { changed, report };
	}

	/**
	 * Close a dropped connection once its in-flight calls settle.
	 *
	 * Closing immediately would abort a tool call another conversation is
	 * executing right now — markConfigChanged deliberately lets in-flight turns
	 * finish, and a stdio child killed mid-request turns that promise into a
	 * failed turn. The wait is bounded so a hung server cannot pin a process.
	 */
	private async retire(conn: ServerConn): Promise<void> {
		conn.retiring = true;
		this.retired.add(conn);
		try {
			const deadline = Date.now() + RETIRE_GRACE_MS;
			while (conn.inflight > 0 && !conn.closed && Date.now() < deadline) {
				await sleep(50);
			}
			if (conn.inflight > 0 && !conn.closed) {
				console.warn(`[mcp] ${conn.config.name}: 关闭连接时仍有 ${conn.inflight} 个调用在途（已等待 ${RETIRE_GRACE_MS / 1000} 秒上限）`);
			}
			await this.closeOnce(conn);
		} finally {
			this.retired.delete(conn);
		}
	}

	/** Close a connection exactly once (retire and dispose can both reach it). */
	private async closeOnce(conn: ServerConn): Promise<void> {
		if (conn.closed) return;
		conn.closed = true;
		conn.retiring = false;
		await conn.client.close().catch(() => { /* best-effort teardown */ });
	}

	/** Close every live connection (app quit / capability disabled). */
	async dispose(): Promise<void> {
		// Flag FIRST so a refresh still in flight sees it and closes its own
		// products; then wait it out so nothing is abandoned outside the cache.
		this.disposed = true;
		await this.refreshInFlight?.catch(() => {});
		// Immediate close of both sets: an app quit must not wait out a retire
		// grace period, and a retired connection is invisible to the cache.
		const all = [...this.cache.values(), ...this.retired];
		const closing = all.map((conn) => this.closeOnce(conn));
		this.cache.clear();
		this.retired.clear();
		this.lastSignature = "";
		await Promise.allSettled(closing);
	}

	private async connect(server: McpServerConfig): Promise<Client> {
		if (this.deps.connect) return this.deps.connect(server);
		const client = new Client(CLIENT_INFO);
		const handshakeMs = (server.timeoutSec ?? DEFAULT_TIMEOUT_SEC) * 1000;
		if (server.command) {
			const mergedEnv: Record<string, string> = {};
			for (const [k, v] of Object.entries(process.env)) if (typeof v === "string") mergedEnv[k] = v;
			Object.assign(mergedEnv, server.env ?? {});
			const transport = new StdioClientTransport({
				command: server.command,
				args: server.args ?? [],
				env: mergedEnv,
				cwd: server.cwd,
			});
			await this.handshake(client, transport, handshakeMs, server.name);
			return client;
		}
		const transport = new StreamableHTTPClientTransport(new URL(server.url!), {
			requestInit: { headers: server.headers ?? {} },
		});
		await this.handshake(client, transport, handshakeMs, server.name);
		return client;
	}

	/** Full-lifecycle connect bound. The SDK's per-request timeout only covers
	 * the initialize REQUEST — a server that answers it but hangs the
	 * `notifications/initialized` round-trip leaves the connect promise pending
	 * FOREVER, and a budget that merely stops waiting would orphan the transport
	 * (astra review F2, 2026-11-16). So the whole handshake is bounded here and
	 * whatever was built is closed before the timeout propagates. */
	private async handshake(client: Client, transport: Transport, handshakeMs: number, serverName: string): Promise<void> {
		try {
			await this.withTimeout(client.connect(transport, { timeout: handshakeMs }), handshakeMs + Math.min(5_000, handshakeMs), `${serverName}: MCP 握手超时`);
		} catch (err) {
			await Promise.allSettled([
				client.close().catch(() => {}),
				transport.close().catch(() => {}),
			]);
			throw err;
		}
	}

	private async withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const timeout = new Promise<never>((_, reject) => {
			timer = setTimeout(() => reject(new Error(message)), timeoutMs);
			timer.unref?.();
		});
		try {
			return await Promise.race([promise, timeout]);
		} finally {
			if (timer) clearTimeout(timer);
		}
	}

	/** Bridge one MCP tool into an AgentTool. All calls share the server's client;
	 * failures degrade to an in-band error text so a bad server never breaks the turn. */
	private bridgeTool(serverName: string, conn: ServerConn, tool: McpToolInfo): AgentTool {
		const fullName = mcpToolName(serverName, tool.name);
		const timeoutMs = (conn.config.timeoutSec ?? DEFAULT_TIMEOUT_SEC) * 1000;
		const inputSchema = tool.inputSchema && typeof tool.inputSchema === "object" && Object.keys(tool.inputSchema).length > 0
			? tool.inputSchema
			: { type: "object", properties: {} };
		return {
			name: fullName,
			label: `MCP ${serverName}/${tool.name}`,
			description: `[MCP:${serverName}] ${tool.description ?? tool.name}`,
			// An MCP server ships its own JSON Schema; pi-schema accepts a raw JSON
			// Schema object (open shape) so it passes through unchanged.
			parameters: inputSchema as unknown as Schema,
			async execute(_toolCallId, params) {
				if (conn.client.transport === undefined) {
					return refuse(`MCP 服务器 ${serverName} 已断开连接，本次无法执行。请管理员检查该服务器是否在线。`);
				}
				conn.inflight += 1;
				try {
					const result = (await Promise.race([
						conn.client.callTool({ name: tool.name, arguments: (params ?? {}) as Record<string, unknown> }),
						new Promise<never>((_, reject) => {
							const timer = setTimeout(() => reject(new Error(`执行超时（${timeoutMs / 1000} 秒）`)), timeoutMs);
							timer.unref?.();
						}),
					])) as { content?: McpContentBlock[]; isError?: boolean };
					return {
						content: [{ type: "text", text: renderToolResult(result, serverName, tool.name) }],
						details: { mcp: true, server: serverName, tool: tool.name, isError: result.isError === true },
					};
				} catch (err) {
					return refuse(`⚠️ MCP ${serverName}/${tool.name} 调用失败：${err instanceof Error ? err.message : String(err)}`);
				} finally {
					conn.inflight -= 1;
				}
			},
		};
	}
}

export function createMcpManager(deps?: McpManagerDeps): McpManager {
	return new McpManager(deps);
}
