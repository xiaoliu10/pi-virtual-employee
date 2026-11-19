/**
 * MCP (Model Context Protocol) server configuration — the shared shape used by
 * config storage, the settings tool and the engine's MCP connector.
 *
 * The format mirrors the standard `mcpServers` shape (Claude Desktop / Cursor /
 * pi's mcp.json), so existing entries can be copied over. stdio servers take
 * `command`/`args`/`env`/`cwd`; HTTP servers take `url`/`headers` (streamable
 * HTTP). `env` and `headers` values may reference environment variables via
 * `${NAME}`, interpolated when the config is loaded.
 */

export interface McpServerConfig {
	/** Unique name: letters, digits, `_`, `-`. Tools are exposed as mcp__<name>__<tool>. */
	name: string;
	/** stdio transport: executable to launch (single executable, not a shell string). */
	command?: string;
	args?: string[];
	/** Extra environment for the child process, merged over this app's process.env. */
	env?: Record<string, string>;
	cwd?: string;
	/** Streamable HTTP transport endpoint. */
	url?: string;
	headers?: Record<string, string>;
	/** Per-request timeout seconds (default 60). */
	timeoutSec?: number;
	/** Disabled entries are skipped without connecting (default true). */
	enabled?: boolean;
}

export const MCP_NAME_RE = /^[A-Za-z0-9_-]+$/;

/** Interpolate `${NAME}` from the process environment; missing vars become "".
 * `env: null` means "no interpolation" — the persisted config keeps the literal
 * `${NAME}` reference and only the CONNECT path resolves it, so rotating an env
 * var takes effect without re-saving (and secrets never get frozen to plaintext
 * in the config DB). */
export function interpolateEnv(value: string, env: NodeJS.ProcessEnv | null = process.env): string {
	if (env === null) return value;
	return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, name: string) => env[name] ?? "");
}

const stringRecord = (value: unknown, env: NodeJS.ProcessEnv | null): Record<string, string> | undefined => {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const out: Record<string, string> = {};
	for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
		if (typeof raw === "string") out[key] = interpolateEnv(raw, env);
	}
	return out;
};

/** Normalize one raw server entry; returns the error reason instead of throwing. */
export function normalizeMcpServer(raw: unknown, env: NodeJS.ProcessEnv | null = process.env): { ok: true; value: McpServerConfig } | { ok: false; reason: string } {
	if (raw == null || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, reason: "条目必须是对象" };
	const record = raw as Record<string, unknown>;
	const name = typeof record.name === "string" ? record.name.trim() : "";
	if (!MCP_NAME_RE.test(name)) return { ok: false, reason: `name 非法（仅字母/数字/_/-）："${name || "(空)"}"` };
	const hasCommand = typeof record.command === "string" && record.command.trim().length > 0;
	const hasUrl = typeof record.url === "string" && record.url.trim().length > 0;
	if (!hasCommand && !hasUrl) return { ok: false, reason: `${name}: 缺少 command（stdio）或 url（HTTP）` };
	const server: McpServerConfig = { name };
	if (hasCommand) {
		server.command = interpolateEnv((record.command as string).trim(), env);
		if (Array.isArray(record.args)) {
			const args = record.args.filter((a): a is string => typeof a === "string").map((a) => interpolateEnv(a, env));
			if (args.length > 0) server.args = args;
		}
		const envOut = stringRecord(record.env, env);
		if (envOut) server.env = envOut;
		if (typeof record.cwd === "string" && record.cwd.trim()) server.cwd = interpolateEnv(record.cwd.trim(), env);
	}
	if (hasUrl) {
		server.url = (record.url as string).trim();
		const headers = stringRecord(record.headers, env);
		if (headers) server.headers = headers;
	}
	if (typeof record.timeoutSec === "number" && Number.isFinite(record.timeoutSec) && record.timeoutSec > 0) {
		server.timeoutSec = Math.floor(record.timeoutSec);
	}
	if (record.enabled === false) server.enabled = false;
	return { ok: true, value: server };
}

/** Normalize a raw servers value: an array of entries, or a record keyed by
 * name (the standard mcpServers shape). Invalid entries are skipped and
 * reported; the rest still connect (same contract as pi's mcp.json). */
export function normalizeMcpServers(raw: unknown, env: NodeJS.ProcessEnv | null = process.env): { servers: McpServerConfig[]; errors: string[] } {
	const servers: McpServerConfig[] = [];
	const errors: string[] = [];
	const seen = new Set<string>();
	const push = (keyName: string | null, entry: unknown): void => {
		const parsed = normalizeMcpServer(keyName ? { ...(entry as Record<string, unknown>), name: keyName } : entry, env);
		if (!parsed.ok) {
			errors.push(parsed.reason);
			return;
		}
		if (seen.has(parsed.value.name)) {
			errors.push(`${parsed.value.name}: 重名条目被跳过`);
			return;
		}
		seen.add(parsed.value.name);
		servers.push(parsed.value);
	};
	if (Array.isArray(raw)) {
		for (const entry of raw) push(null, entry);
	} else if (raw && typeof raw === "object") {
		for (const [name, entry] of Object.entries(raw as Record<string, unknown>)) push(name, entry);
	}
	return { servers, errors };
}

/**
 * Strip this server's exact `mcp__<server>__` prefix from a bridged tool name.
 * Server names may contain underscores, so a generic pattern cannot do this —
 * derive the prefix from the name itself (P3: `mcp__my_server__t` must strip).
 */
export function stripMcpToolPrefix(serverName: string, bridgedName: string): string {
	const prefix = `mcp__${serverName}__`;
	return bridgedName.startsWith(prefix) ? bridgedName.slice(prefix.length) : bridgedName;
}

/** Upper bound on a client-supplied per-call timeout: an ACP client must not be
 * able to pin a turn for hours by asking for timeoutSec: 999999. */
export const ACP_MCP_MAX_TIMEOUT_SEC = 120;

/**
 * Normalize the `mcpServers` array an ACP client sends in `session/new`
 * (ACP v1 McpServer shape) into the connector's own config shape.
 *
 * Deliberately STRICTER than the persisted-config path:
 *  - **no `${ENV}` interpolation** (env: null). These strings come from a remote
 *    client; interpolating them would let a caller read this process's env
 *    (tokens included) by sending `Bearer ${SOME_SECRET}` as a header.
 *  - **http/sse only**. stdio would spawn a child process on the employee's box
 *    on a remote caller's instruction — refused and reported, never launched.
 *  - http(s) absolute URL required; per-call timeout clamped.
 * Nothing here is persisted: the result lives only in the ACP session's own
 * connector (see src/acp/session-mcp.ts).
 */
export function normalizeAcpMcpServers(raw: unknown): { servers: McpServerConfig[]; errors: string[] } {
	const servers: McpServerConfig[] = [];
	const errors: string[] = [];
	if (raw == null) return { servers, errors };
	if (!Array.isArray(raw)) {
		errors.push("mcpServers 必须是数组（ACP v1 McpServer[]）");
		return { servers, errors };
	}
	const seen = new Set<string>();
	for (const entry of raw) {
		if (entry == null || typeof entry !== "object" || Array.isArray(entry)) {
			errors.push("mcpServers 条目必须是对象");
			continue;
		}
		const record = entry as Record<string, unknown>;
		const name = typeof record.name === "string" ? record.name.trim() : "";
		if (!MCP_NAME_RE.test(name)) {
			errors.push(`name 非法（仅字母/数字/_/-）："${name || "(空)"}"`);
			continue;
		}
		if (seen.has(name)) {
			errors.push(`${name}: 重名条目被跳过`);
			continue;
		}
		// ACP marks stdio by type OR by the presence of command; both are refused.
		const type = typeof record.type === "string" ? record.type : (typeof record.command === "string" ? "stdio" : "http");
		if (type === "stdio" || typeof record.command === "string") {
			errors.push(`${name}: ACP 会话不接受 stdio MCP server（仅 Streamable HTTP），已拒绝`);
			continue;
		}
		// SSE is REFUSED, not half-supported: the connector is Streamable HTTP only
		// (astra review F6, 2026-11-16 — accepting "sse" while speaking Streamable
		// HTTP would mis-degrade a legacy SSE server into a guaranteed failure). Say
		// no in the report instead; real SSE support is a connector change, not a
		// type-string change.
		if (type === "sse") {
			errors.push(`${name}: 暂不支持 SSE 传输（仅 Streamable HTTP），已拒绝`);
			continue;
		}
		if (type !== "http") {
			errors.push(`${name}: 不支持的 MCP 传输类型 "${type}"（仅 Streamable HTTP）`);
			continue;
		}
		const url = typeof record.url === "string" ? record.url.trim() : "";
		if (!/^https?:\/\//i.test(url)) {
			errors.push(`${name}: url 必须是 http(s) 绝对地址`);
			continue;
		}
		// ACP headers are [{ name, value }]; a plain record is accepted too so a
		// client that already speaks the config shape works unchanged.
		const headers: Record<string, string> = {};
		if (Array.isArray(record.headers)) {
			for (const header of record.headers) {
				if (!header || typeof header !== "object") continue;
				const h = header as Record<string, unknown>;
				if (typeof h.name === "string" && h.name.trim() && typeof h.value === "string") headers[h.name.trim()] = h.value;
			}
		} else if (record.headers && typeof record.headers === "object" && !Array.isArray(record.headers)) {
			for (const [key, value] of Object.entries(record.headers as Record<string, unknown>)) {
				if (typeof value === "string") headers[key] = value;
			}
		}
		const timeoutSec = typeof record.timeoutSec === "number" && Number.isFinite(record.timeoutSec) && record.timeoutSec > 0
			? Math.min(Math.floor(record.timeoutSec), ACP_MCP_MAX_TIMEOUT_SEC)
			: undefined;
		// env: null — verbatim strings, never interpolated from our environment.
		const parsed = normalizeMcpServer({ name, url, headers, ...(timeoutSec ? { timeoutSec } : {}) }, null);
		if (!parsed.ok) {
			errors.push(parsed.reason);
			continue;
		}
		seen.add(name);
		servers.push(parsed.value);
	}
	return { servers, errors };
}
