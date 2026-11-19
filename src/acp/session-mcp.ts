/**
 * Session-scoped MCP for the ACP transport (2026-11).
 *
 * An ACP client (Synapse) hands its own MCP servers over in `session/new` — e.g.
 * a team knowledge base exposed as `POST /mcp/kb?waker=<id>` — so the employee
 * can retrieve knowledge on demand instead of receiving it pasted into the
 * prompt. Those servers belong to ONE ACP conversation:
 *
 *  - they are NEVER written to `capabilities.mcp` (the user's persisted config
 *    stays exactly as the user left it);
 *  - each session owns its OWN McpManager, so its connections, timeouts and
 *    retire/dispose semantics are the connector's own (no second copy of that
 *    logic — see McpManager.refreshServers);
 *  - a server that cannot be reached degrades to "this session has no such
 *    tools" plus a warning; it can never wedge `session/new` (hard attach
 *    budget) nor a turn (per-call timeout inside the connector);
 *  - connections are released when the session goes away (explicit release,
 *    idle sweep) and on process quit, so an abandoned client cannot leave
 *    orphan transports behind.
 *
 * Trust: the caller already passed the ACP Bearer gate, but its strings are
 * still remote input — normalizeAcpMcpServers refuses stdio, requires http(s),
 * clamps timeouts and does NOT interpolate `${ENV}` (that would let a client
 * read this process's environment through a header value).
 */
import type { AgentTool } from "@earendil-works/pi-agent-core";

import { normalizeAcpMcpServers } from "../shared/mcp.js";
import { createMcpManager, type McpManager } from "../engine/tools/mcp.js";

/** Hard ceiling on how long `session/new` may wait for client MCP servers.
 * Synapse's KB server is loopback and answers in milliseconds; anything slower
 * is treated as unavailable so session creation always returns promptly. */
const ATTACH_BUDGET_MS = 8_000;
/** An ACP client that stops talking releases its connections after this long.
 * ACP v1 has no session/end in this transport, so an idle sweep is what keeps
 * abandoned sessions from pinning transports for the process lifetime. */
const IDLE_TTL_MS = 2 * 60 * 60_000;
const SWEEP_INTERVAL_MS = 60_000;

export interface AcpMcpAttachReport {
	/** How many entries the client sent (before normalization). */
	requested: number;
	/** How many servers ended up connected with a tool list. */
	connected: number;
	/** Bridged tool names now available to THIS session (mcp__<server>__<tool>). */
	tools: string[];
	/** Refusals and connection failures, in client-facing Chinese. */
	errors: string[];
}

export interface AcpSessionMcpDeps {
	/** Overridable for tests: build the per-session connector. */
	createManager?: () => McpManager;
	attachBudgetMs?: number;
	idleTtlMs?: number;
	/** Overridable for tests so the idle-release path runs in milliseconds. */
	sweepIntervalMs?: number;
	now?: () => number;
	/** Called whenever the tool SURFACE may have changed outside an explicit
	 * attach/release (the idle sweep). The engine republishes the durable
	 * union from this — without it a swept session's tools linger on the model's
	 * surface until some other attach/release happens (astra review F8). */
	onSurfaceChange?: () => void;
}

interface SessionEntry {
	manager: McpManager;
	lastUsed: number;
}

const withTimeout = async <T>(promise: Promise<T>, ms: number, message: string): Promise<T> => {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error(message)), ms);
		timer.unref?.();
	});
	try {
		return await Promise.race([promise, timeout]);
	} finally {
		if (timer) clearTimeout(timer);
	}
};

/** Client-facing error, REDACTED. The MCP SDK builds errors as
 * `Error POSTing to endpoint: <response body>` — note: NO status code in that
 * template, and a hostile or broken server can echo the Authorization header
 * it received back in the body, so the raw message must never reach the logs
 * or `_meta.mcp.errors` (astra review F1; the probe showed the echoed token
 * verbatim in the SDK message). Report the server and the CLASS of failure —
 * nothing else. */
function sanitizeMcpError(raw: string | undefined): string {
	const text = String(raw ?? "");
	if (/超时|timeout/i.test(text)) return "连接超时";
	if (/(?:POSTing to endpoint|Streamable HTTP error|HTTP \d{3})/i.test(text)) {
		const status = text.match(/\b([45]\d\d)\b/);
		return status ? `服务器拒绝请求（HTTP ${status[1]}，请检查鉴权头与 URL）` : "服务器拒绝请求（请检查鉴权头与 URL）";
	}
	if (/ECONNREFUSED|fetch failed|ENOTFOUND|EAI_AGAIN/i.test(text)) return "无法连接到服务器";
	return "连接失败";
}

export class AcpSessionMcp {
	private readonly sessions = new Map<string, SessionEntry>();
	private sweeper: ReturnType<typeof setInterval> | undefined;
	private disposed = false;

	constructor(private readonly deps: AcpSessionMcpDeps = {}) {}

	private now(): number {
		return this.deps.now?.() ?? Date.now();
	}

	private createManager(): McpManager {
		return this.deps.createManager?.() ?? createMcpManager();
	}

	/**
	 * Connect the client's servers for one ACP conversation. Never throws: every
	 * failure mode ends in a report the caller can hand back in `_meta`, with the
	 * session left usable (just without those tools).
	 */
	async attach(conversationId: string, rawServers: unknown): Promise<AcpMcpAttachReport> {
		const requested = Array.isArray(rawServers) ? rawServers.length : 0;
		const { servers, errors } = normalizeAcpMcpServers(rawServers);
		for (const error of errors) console.warn(`[acp:mcp] ${conversationId}: ${error}`);
		if (this.disposed || servers.length === 0) {
			return { requested, connected: 0, tools: [], errors };
		}

		// A second session/new for the same conversation replaces its servers;
		// drop the old connector first so its transports cannot linger.
		await this.release(conversationId);

		const manager = this.createManager();
		this.sessions.set(conversationId, { manager, lastUsed: this.now() });
		this.ensureSweeper();

		const budget = this.deps.attachBudgetMs ?? ATTACH_BUDGET_MS;
		let report: Awaited<ReturnType<McpManager["refreshServers"]>>;
		try {
			report = await withTimeout(manager.refreshServers(servers), budget, `连接超时（${budget / 1000} 秒上限）`);
		} catch (err) {
			// Stop the refresh from opening any further servers, THEN release: the
			// per-server handshake bound (see McpManager.handshake) guarantees the
			// in-flight refresh settles, so the release's dispose cannot hang and
			// the teardown always completes (astra review F2).
			manager.cancelConnects();
			const message = err instanceof Error ? err.message : String(err);
			console.warn(`[acp:mcp] ${conversationId}: MCP 接入失败，本会话降级为无这些工具 — ${sanitizeMcpError(message)}`);
			// dispose() (not just a map delete) is what closes a connect that lands
			// AFTER the budget expired: the manager flags itself disposed and closes
			// whatever the in-flight refresh produced.
			void this.release(conversationId);
			return { requested, connected: 0, tools: [], errors: [...errors, sanitizeMcpError(message)] };
		}

		const failures = report.report.filter((r) => !r.ok);
		for (const failure of failures) {
			console.warn(`[acp:mcp] ${conversationId}: ${failure.name} 不可用（本会话无该服务器工具）— ${sanitizeMcpError(failure.error)}`);
		}
		// CROSS-SESSION SCHEMA CONFLICT (astra review F5): the durable registry
		// keeps the FIRST session's parameter schema for a tool name and only
		// swaps execute at call time, so if another live session already exposed
		// the same tool name with a DIFFERENT schema, this session's correct
		// arguments would be rejected by that foreign schema before reaching the
		// executor. Detect and refuse the whole attach: the client can rename its
		// server and retry; never silently accept a schema we cannot honor.
		const foreign = new Map<string, AgentTool>();
		for (const [cid, entry] of this.sessions) {
			if (cid === conversationId) continue;
			for (const tool of entry.manager.tools()) {
				if (!foreign.has(tool.name)) foreign.set(tool.name, tool);
			}
		}
		const mine = this.toolsFor(conversationId);
		const conflicts = mine.filter((tool) => {
			const other = foreign.get(tool.name);
			return other && JSON.stringify(other.parameters) !== JSON.stringify(tool.parameters);
		});
		if (conflicts.length > 0) {
			const names = conflicts.map((tool) => tool.name).join(", ");
			console.warn(`[acp:mcp] ${conversationId}: 与已接入会话的工具 schema 冲突，已拒绝接入 — ${names}`);
			await this.release(conversationId);
			return {
				requested,
				connected: 0,
				tools: [],
				errors: [...errors, `与已接入会话的同名工具参数定义冲突（${names}），本会话已拒绝接入；请更换服务器名或统一工具定义后重试`],
			};
		}
		const tools = this.toolsFor(conversationId).map((tool) => tool.name);
		const connected = report.report.filter((r) => r.ok).length;
		if (connected > 0) {
			console.log(`[acp:mcp] ${conversationId}: 已接入 ${connected}/${servers.length} 个客户端 MCP server，${tools.length} 个工具`);
		}
		return {
			requested,
			connected,
			tools,
			errors: [...errors, ...failures.map((f) => `${f.name}: ${sanitizeMcpError(f.error)}`)],
		};
	}

	/** This session's bridged tools (sync snapshot; empty when none/failed).
	 * Reading counts as use, so an active session is never swept. */
	toolsFor(conversationId: string): AgentTool[] {
		const entry = this.sessions.get(conversationId);
		if (!entry) return [];
		entry.lastUsed = this.now();
		return entry.manager.tools();
	}

	/**
	 * Union of every live session's tools, deduped by name.
	 *
	 * The durable kernel registers ONE process-wide tool surface and re-resolves
	 * the tool per conversation at execute time (engine.mcpToolsFor). This union
	 * is that template list; a conversation still only ever gets its OWN
	 * session's instance, and a call from any other conversation is refused.
	 */
	allTools(): AgentTool[] {
		const byName = new Map<string, AgentTool>();
		// SIDE-EFFECT-FREE snapshot (astra review F4): reading the union must not
		// refresh any session's idle clock — the engine republishes this union on
		// every attach, so a lastUsed write here would keep EVERY old session
		// alive as long as new ones keep arriving, defeating the idle sweep.
		// Only toolsFor() (a real read by the owning conversation) counts as use.
		for (const entry of this.sessions.values()) {
			for (const tool of entry.manager.tools()) {
				if (!byName.has(tool.name)) byName.set(tool.name, tool);
			}
		}
		return [...byName.values()];
	}

	/** Number of sessions currently holding client MCP connections (diagnostics). */
	size(): number {
		return this.sessions.size;
	}

	/** Drop one session's connections. Safe to call twice / for unknown ids. */
	async release(conversationId: string): Promise<void> {
		const entry = this.sessions.get(conversationId);
		if (!entry) return;
		this.sessions.delete(conversationId);
		if (this.sessions.size === 0) this.stopSweeper();
		await entry.manager.dispose().catch(() => { /* best-effort teardown */ });
	}

	/** Process quit / transport shutdown: close every session's connections. */
	async disposeAll(): Promise<void> {
		this.disposed = true;
		this.stopSweeper();
		const entries = [...this.sessions.values()];
		this.sessions.clear();
		await Promise.allSettled(entries.map((entry) => entry.manager.dispose()));
	}

	private ensureSweeper(): void {
		if (this.sweeper || this.disposed) return;
		this.sweeper = setInterval(() => {
			const ttl = this.deps.idleTtlMs ?? IDLE_TTL_MS;
			const cutoff = this.now() - ttl;
			for (const [conversationId, entry] of [...this.sessions]) {
				if (entry.lastUsed > cutoff) continue;
				console.log(`[acp:mcp] ${conversationId}: 空闲超过 ${Math.round(ttl / 60_000)} 分钟，释放客户端 MCP 连接`);
				void this.release(conversationId).then(() => this.deps.onSurfaceChange?.()).catch(() => {});
			}
		}, this.deps.sweepIntervalMs ?? SWEEP_INTERVAL_MS);
		// A cleanup timer must never be the reason the process stays alive.
		this.sweeper.unref?.();
	}

	private stopSweeper(): void {
		if (!this.sweeper) return;
		clearInterval(this.sweeper);
		this.sweeper = undefined;
	}
}
