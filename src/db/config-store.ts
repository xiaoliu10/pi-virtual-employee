/**
 * Typed config store. The whole AppConfig is persisted as one JSON blob under
 * the `appconfig` key. Reads and updates normalize the model configuration so
 * the default always points to an enabled supplier and an existing model.
 */
import { randomUUID } from "node:crypto";
import type { DB } from "./sqlite.js";
import { AUTH_CATALOG_PROVIDER_IDS } from "../shared/auth.js";
import { normalizeTimeoutSec } from "../shared/timeouts.js";
import { normalizeModelThinkingLevel, MODEL_THINKING_LEVELS } from "../shared/thinking.js";
import { normalizeMcpServers, type McpServerConfig } from "../shared/mcp.js";
import { DEFAULT_COMPUTER_CONFIG, normalizeComputerConfig, type ComputerConfig } from "../shared/computer.js";

export type ApiType = "anthropic" | "openai";
export type IMChannelType = "dingtalk" | "feishu" | "wecom" | "echo";

/** One configured IM channel instance (multiple may run concurrently). */
export interface ImChannelConfig {
	id: string;
	type: IMChannelType;
	enabled: boolean;
	name: string;
	appId: string;
	appSecret: string;
	/** DingTalk only: interactive-card (高级版) template id for GFM/table rendering. */
	cardTemplateId?: string;
}

const CHANNEL_LABELS: Record<IMChannelType, string> = {
	dingtalk: "钉钉 DingTalk",
	feishu: "飞书 Lark",
	wecom: "企业微信",
	echo: "Echo（测试通道）",
};

export function isValidChannelType(t: unknown): t is IMChannelType {
	return t === "dingtalk" || t === "feishu" || t === "wecom" || t === "echo";
}

/** Build a well-formed channel config, filling defaults (used by UI + migration). */
export function newChannelConfig(partial: Partial<ImChannelConfig> = {}): ImChannelConfig {
	const type: IMChannelType = isValidChannelType(partial.type) ? partial.type : "dingtalk";
	return {
		id: partial.id?.trim() || randomUUID(),
		type,
		enabled: partial.enabled ?? false,
		name: partial.name?.trim() || CHANNEL_LABELS[type],
		appId: partial.appId ?? "",
		appSecret: partial.appSecret ?? "",
		cardTemplateId: partial.cardTemplateId?.trim() || "",
	};
}

export interface Supplier {
	id: string;
	name: string;
	enabled: boolean;
	apiType: ApiType;
	baseUrl: string;
	apiKey: string;
	models: string[];
	/**
	 * Per-model image-input override. Key = modelId. Absent → inherit the base
	 * model registry's capability; `true`/`false` forces vision on/off. Lets the
	 * user correct relay/alias models whose real image support differs from the
	 * matched base model.
	 */
	modelImage?: Record<string, boolean>;
	/**
	 * Per-model context window override (tokens). Key = modelId. Absent →
	 * inherit the base registry model's contextWindow. Custom relay/alias models
	 * (e.g. a qwen served behind an OpenAI-compatible gateway) otherwise inherit
	 * an unrelated base model's ~128k window; once the real conversation passes
	 * that figure, pi-ai clamps max_completion_tokens to 1 and the model returns
	 * empty text — the "模型连续多次未返回内容" failure mode.
	 */
	modelContextWindow?: Record<string, number>;
	/**
	 * Per-model max output tokens override. Key = modelId. Absent → inherit the
	 * base registry model's maxTokens. Relay/alias models inherit an unrelated
	 * base model's cap, which can silently truncate long answers/reports.
	 */
	modelMaxTokens?: Record<string, number>;
	/**
	 * Per-model thinking/reasoning declaration. Key = modelId, value = the pi
	 * thinking level this model should run at ("off" = not a reasoning model).
	 * Absent → inherit the base registry model's reasoning capability. This is
	 * the SINGLE source for both the main turn and the progress side pass
	 * (field 2026-11-02: qwen's gateway default-thinking consumed the side
	 * pass's 409-token output budget, so no progress note ever pushed).
	 */
	modelThinkingLevel?: Record<string, string>;
	/**
	 * Account-login provider (pi-ai registry + shared auth.json). When set, this
	 * supplier's models resolve from the provider's registered catalog and
	 * authenticate via the stored credential (OAuth refresh included) —
	 * apiKey/baseUrl are unused on this path. Only catalog ids are accepted.
	 */
	authProvider?: string;
}

export interface ModelConfig {
	/** 会话亲和（2026-10-13 用户裁定默认开）：true 时每个 LLM 请求带会话标识 header，同一会话粘同一上游，提升网关侧 prompt 缓存命中。false 关闭。 */
	sessionAffinity?: boolean;
	suppliers: Supplier[];
	defaultSupplierId: string;
	defaultModelId: string;
}

/** A pluggable external knowledge source (RAGFlow / Dify / self-built REST). */
export type ExternalPresetType = "ragflow" | "dify" | "custom";

/** One HTTP operation template (search / upload / parse / list). Presets fill these. */
export interface ExternalOpTemplate {
	method: "GET" | "POST";
	/** Path relative to baseUrl. Supports {{datasetId}} {{query}} {{topK}} {{documentId}} placeholders. */
	path: string;
	/** Extra request headers (the Authorization header is auto-injected from apiKey). */
	headers?: Record<string, string>;
	/** JSON body template (POST, non-multipart). */
	bodyTemplate?: string;
	/** When set, the file is sent as multipart/form-data under this field name. */
	multipartField?: string;
}

export interface ExternalResponseMapping {
	/** Dot-path to the results array in the search response. */
	resultsPath: string;
	snippetPath: string;
	titlePath?: string;
	sourcePath?: string;
}

export interface ExternalListMapping {
	documentsPath: string;
	idPath: string;
	namePath: string;
	statusPath?: string;
}

/** Mapping for the "list datasets" operation (populate the datasetId dropdown). */
export interface ExternalDatasetsMapping {
	/** Dot-path to the datasets array in the response. */
	resultsPath: string;
	idPath: string;
	namePath: string;
}

export interface ExternalProviderConfig {
	id: string;
	name: string;
	enabled: boolean;
	/** Preset type — selecting it fills the operation templates (custom = blank, user-defined). */
	type: ExternalPresetType;
	baseUrl: string;
	apiKey: string;
	datasetId: string;
	operations: {
		search: ExternalOpTemplate;
		upload?: ExternalOpTemplate;
		parse?: ExternalOpTemplate;
		list?: ExternalOpTemplate;
		/** List all accessible datasets (no datasetId needed) — for the dataset picker. */
		datasets?: ExternalOpTemplate;
	};
	responseMapping: ExternalResponseMapping;
	listMapping?: ExternalListMapping;
	datasetsMapping?: ExternalDatasetsMapping;
}

/**
 * Knowledge-base config. `mode` is additive, not exclusive: "external" means
 * local content is still searched and fused with the external source(s).
 * Embedding reuses a configured OpenAI-compatible supplier (Anthropic has none).
 */
export interface KbConfig {
	enabled: boolean;
	mode: "local" | "external";
	local: {
		hybrid: { bm25Weight: number; vectorWeight: number; vectorEnabled: boolean };
		rerank: { enabled: boolean; kind: "none" | "llm" | "api"; topN: number };
		topK: number;
		embedding: {
			/** "supplier" reuses a configured OpenAI-compatible supplier; "custom" uses baseUrl+apiKey below. */
			mode: "supplier" | "custom";
			supplierId: string;
			baseUrl: string;
			apiKey: string;
			model: string;
			dimensions: number;
			batchSize: number;
		};
		chunk: { size: number; overlap: number };
		autoIndex: boolean;
	};
	external: { providers: ExternalProviderConfig[]; activeId: string };
	learn: {
		enabled: boolean;
		consolidate: { enabled: boolean; intervalMinutes: number; batch: number };
	};
	/**
	 * Automatic post-turn sedimentation of reusable facts shared in any chat
	 * (group or 1:1), plus recall-decay archival / hard delete. Independent of
	 * the model-tool `learn.enabled` gate so valuable facts are captured even
	 * when the model forgets to call save_to_knowledge.
	 */
	autoSediment: {
		enabled: boolean;
		/** Days with zero recall before an active entry is soft-archived. */
		archiveAfterDays: number;
		/** Additional days an archived entry stays recoverable before hard delete. */
		deleteAfterArchivedDays: number;
	};
	/** Whether the employee may curate the knowledge base mid-conversation (list/archive/delete/restore entries). */
	manage: {
		enabled: boolean;
	};
	/** Auto-research: when the KB misses, the employee may web-search and sediment findings (pending/low-confidence). */
	research: {
		enabled: boolean;
		engine: "bing" | "duckduckgo" | "custom";
	};
}

export interface AppConfig {
	model: ModelConfig;
	identity: {
		name: string;
		/** Employee role/type, e.g. "虚拟客服" — used in the persona header + identity block. */
		role: string;
		/** Duty / service description, e.g. "在线为客户提供专业、礼貌、高效的服务". */
		duty: string;
		/** Service hours label, e.g. "7×24h". */
		serviceHours: string;
	};
	im: {
		enabled: boolean;
		channels: ImChannelConfig[];
		/** On-receipt acknowledgement: instantly reply a short message before the (slow) model runs. */
		ack: { enabled: boolean; text: string };
	};
	/** Explicit profile authorization; never inherited from the legacy script-efficiency flag. */
	rsi: { enabled: boolean };
	general: {
		autostart: boolean;
		/** Conversation kernel (migration gray switch, design doc §12).
		 * "legacy"    = bare pi-agent-core Agent driving — the DEFAULT again since
		 *               the 2026-11-09 single-kernel ruling (product name: agent-core,
		 *               docs/design/router-worker-core.md §0/§1).
		 * "pi-session"= Agent wrapped in a pi AgentSession (extension runtime / plugins)
		 * "durable"   = pi-durable Harness (crash recovery: a restarted process
		 *               resumes the run instead of losing it — docs/design/crash-recovery.md).
		 *               Opt-in only: its redrive-per-submission recovery caused the
		 *               2026-11 recovery storm, and its per-turn conversation import
		 *               dropped tool history between turns.
		 * Still a per-instance switch, not per-conversation: durable ownership of a
		 * storage is single-process, and mixing kernels inside one conversation would
		 * double-write its transcript. */
		engineKernel?: "legacy" | "pi-session" | "durable";
		/** v0.2.167 one-time carry-forward marker: an explicit engineKernel choice
		 * (written by update(), or the migration itself) so the legacy→durable
		 * bump never overrides a deliberate "legacy". */
		engineKernelCarried?: boolean;
		/** 2026-11-09 user ruling (docs/design/router-worker-core.md §0/§1): one-time
		 * REVERSE migration marker — a stored "durable" (the 0.2.167–0.2.213 default,
		 * materialized in almost every persisted blob) is reset to "legacy" exactly
		 * once. After the marker is set, an explicit "durable" written by update()
		 * is the user's choice and sticks. */
		engineKernelReset202611?: boolean;
		/** npm registry for the pi runtime bootstrap (default chain:
		 * npmmirror → Gitee mirror → npmjs). Empty = default chain. */
		piRegistryUrl?: string;
		/** Employee reply language. Drives the language directive in the system prompt. */
		language: "zh-CN" | "en-US";
		/**
		 * Per-LLM-request timeout in minutes. 0 = provider SDK default
		 * (≈10 min for Anthropic). Raise this for slow relays / long tool turns.
		 */
		requestTimeoutMin: number;
		/**
		 * Chat-turn progress heartbeat (minutes). When an IM turn runs longer than
		 * this, a brief in-progress note is pushed to that conversation. 0 = disabled.
		 * Separate from taskProgressMin: chat turns are watched interactively, task
		 * runs (scheduled / work windows) are long by design.
		 */
		longTaskProgressMin: number;
		/**
		 * Scheduled-task / work-window progress heartbeat (minutes). 0 = disabled.
		 * v0.2.171: split out of longTaskProgressMin — a work window runs for
		 * maxMinutes and its report is the deliverable, so a chat-cadence note is
		 * noise. Instances that never set this keep 30 (the intended default);
		 * ones that had tuned longTaskProgressMin keep their chat cadence.
		 */
		taskProgressMin: number;
		/**
		 * Turn watchdog (minutes): an IM turn still running after this is aborted
		 * so a wedged tool/LLM call can't block that conversation forever (the
		 * per-conversation queue is strict). 0 = disabled.
		 */
		turnTimeoutMin: number;
		/**
		 * Auto-prune one-off machine conversations (scheduled-task runs,
		 * autonomous work, eval) older than this many days. 0 = disabled.
		 * IM and console conversations are NEVER pruned — only ids the system
		 * minted itself (sched:/work:/eval:) qualify.
		 */
		oneOffRetentionDays: number;
		/** 对话记录（消息正文 + turn/tool 遥测）保留天数，超龄自动删除；会话条目保留。0 = 关闭。 */
		messageRetentionDays: number;
		/**
		 * Per-turn tool-loop cap. Each "step" is one assistant response that fired
		 * tool calls and received their results. After this many steps the agent
		 * loop is stopped gracefully and the model is asked to produce a final
		 * answer from what it has gathered. 0 = unlimited (preserves prior behavior;
		 * use a positive number as a safety net against an infinite tool-call loop).
		 */
		maxToolSteps: number;
		/** CUMULATIVE tool-iteration ceiling for one USER turn (Hermes
		 * iteration_budget, ported 2026-11-06). maxToolSteps resets every turn, so
		 * a model that keeps finishing and restarting turns runs unbounded (field:
		 * 203 LLM calls in 30 minutes with almost no tool output). 0 = unlimited
		 * (default; opt-in safety net). */
		maxIterationsPerTurn?: number;
		/** Progress watchdog (runaway loop + hung request detection). Optional for
		 * configs saved before 0.2.185 — readers default every field. */
		progressWatchdog?: {
			enabled: boolean;
			stallWindowMs: number;
			windowSize: number;
			softStopAfterWindows: number;
			/** Count-based identical-call thresholds (Hermes-style, 2026-11-06):
			 * a tight loop spins many times per time window, so counting catches
			 * it in seconds. Optional — readers default. */
			identicalWarnAfter?: number;
			identicalHaltAfter?: number;
			maxCyclePeriod?: number;
			hungRequestCapMs: number;
		};
		/**
		 * Plan-ahead (v0.2.186): for task-shaped messages, push a short numbered
		 * plan to the chat before execution and feed it to the turn. Bounded side
		 * pass; failures/NO_PLAN skip silently. Absent = enabled.
		 */
		taskPlanning?: {
			enabled: boolean;
		};
		/**
		 * Router/Worker dispatch (docs/design/router-worker.md). When on, a message
		 * the planner judged task-shaped (≥2 numbered steps + a long-running verb)
		 * is acknowledged and handed to a background work item instead of
		 * occupying the chat turn — so the conversation stays responsive while
		 * long work runs. Triage is CONSERVATIVE and every failure mode (no plan,
		 * LLM down, single step, question shape, non-admin) stays inline.
		 *
		 * Default ON. Setting it off restores the old inline
		 * behaviour. Absent is treated as ON — the same shape as taskPlanning,
		 * whose default is also enabled.
		 */
		chatDispatch?: {
			enabled: boolean;
		};
		/**
		 * Worker keep-alive window in MINUTES (user ruling 2026-11-11, spay
		 * code-handoff incident): within this window after a worker's last
		 * activity the conversation stays sticky — non-task messages (bare
		 * verification codes, questions, follow-ups) keep routing to that worker,
		 * and the IM settle sweep defers background-process cleanup to window
		 * expiry so helpers polling for the awaited input stay alive. 0 disables
		 * the window (the cold gates always apply). Default 120.
		 */
		workerKeepAliveMin?: number;
		/**
		 * Unattended auto-update mode. "full" (default for fresh installs and
		 * configs predating this tri-state): check → download → idle → restart &
		 * install without a human. "download_only": check + download, but STOP at
		 * ready — the install only happens on an explicit admin request (IM
		 * manage_update update with confirmation, or the settings-page button).
		 * Intended for hosts where the unattended NSIS install wedges. "off":
		 * interactive flow (announce, download on click). Legacy persisted values
		 * map: true → "full", false → "off".
		 */
		autoUpdate: boolean | "full" | "download_only" | "off";
		/** Optional personal access token sent as `Authorization: token <value>`
		 * when fetching auto-update metadata/installers from a private Gitee repo.
		 * Empty = anonymous (public repo). */
		updateFeedToken?: string;
		/**
		 * Confirmed-playbook pilot (docs/design/confirmed-playbook-reinforcement.md):
		 * human-acceptance-driven reuse of a VERIFIED read-only flow (currently the
		 * reconciliation-summary family). Default OFF — per-profile opt-in; when off
		 * no result ids are minted and /验收 answers 未启用. Reuse runs the
		 * human-reviewed controlled template only — never model-generated code.
		 */
		playbook?: { enabled: boolean };
	};
	/**
	 * Computer-use / browser automation. When enabled the employee gets Playwright
	 * browser tools (navigate / click / type / screenshot / read). `allowedDomains`
	 * restricts which hosts it may open (empty = unrestricted — use with care).
	 */
	browser: {
		enabled: boolean;
		headless: boolean;
		allowedDomains: string[];
		downloadHost: string;
		/**
		 * Consent to snapshot the machine's real browser profile (cookies/logins)
		 * into a VE-owned copy, so tasks that need the operator's accounts run
		 * already signed in. Explicit boolean, never inferred from a path string
		 * (browser-use's heuristic silently skipped isolation for custom dirs —
		 * issue #4548). Turning it OFF deletes every snapshot on next use/exit.
		 */
		useRealProfile: boolean;
	};
	computer: ComputerConfig;
	/** Scheduled tasks: the employee may create timed tasks in conversation; the scheduler runs them at their cron time. */
	scheduler: { enabled: boolean };
	prompt: {
		/** Editable extra instructions appended after the base prompt. */
		extra: string;
		/**
		 * Optional override for the employee's core behavioral rules (the 工作准则
		 * block). Empty → use the built-in default rules. When set, replaces the
		 * default core rules verbatim (capability/tool rules are still appended
		 * automatically based on enabled features).
		 */
		rules: string;
	};
	kb: KbConfig;
	/**
	 * Document resources: a catalog of deliverable docs (interface docs, specs, …)
	 * the employee can hand to integration partners. `dir` is where uploaded files
	 * are copied (empty → default under userData/documents). When enabled the
	 * employee gets list/provide/save document tools.
	 */
	documents: { enabled: boolean; dir: string };
	/**
	 * Local filesystem access (scoped, read-only listing + authorized delete).
	 * `allowedDirs` is a whitelist the employee may operate in (`~` expanded at
	 * runtime); anything outside is refused. Delete always requires explicit user
	 * authorization (two-step confirmed gate in the tool).
	 */
	filesystem: { enabled: boolean; allowedDirs: string[] };
	/**
	 * Restricted shell/command execution for headless-server operations
	 * (inspect processes, terminate one PID, inspect system/network state). Off by
	 * default; every execution additionally requires an admin's explicit
	 * confirmation in the CURRENT message. `allowedCommands` whitelists the
	 * executable names (e.g. "tasklist", "npx"); "*" allows anything (dangerous —
	 * a stolen admin IM account then equals full server control).
	 */
	capabilities: {
		shell: {
			enabled: boolean;
			allowedCommands: string[];
			/** Synchronous-command runtime limit in seconds. Default 300; 0 = unlimited. */
			timeoutSec: number;
			/** Background-command runtime limit in seconds. Default 0 = unlimited. */
			backgroundTimeoutSec: number;
			/** Default blocking wait for a process poll. 0 = return immediately. */
			pollTimeoutSec: number;
		};
		/** Native MCP connector: external servers' tools bridged into the tool set. */
		mcp: {
			enabled: boolean;
			servers: McpServerConfig[];
		};
		/** Work-item mining: periodic background pass over recent IM conversations
		 * that proposes autonomous work items for admin confirmation. Off by default
		 * — admins opt in; on-demand mining via manage_work_items is always available. */
		autonomousMining: {
			enabled: boolean;
			/** Hours between background mining passes (1-24). */
			intervalHours: number;
		};
	};
	/**
	 * Embeddable AI-assistant widget (v0.2.176): business systems embed a
	 * floating chat panel (or link the full page) that talks to this employee.
	 *
	 * SECURITY MODEL: the widget token is an ACCESS token, not an admin
	 * credential — widget conversations run as a viewer-role actor (conversation
	 * and knowledge search only; capability tools stay gated by the normal role
	 * checks). The token is visible to whoever can load the embedding page, so it
	 * must be rotatable (settings page) and is only meaningful together with
	 * `allowedOrigins` when exposed beyond loopback.
	 */
	widget: {
		/** Master switch. The server starts only when true (restart to apply). */
		enabled: boolean;
		/** Fixed port: business systems need a stable address (unlike the ephemeral console transport). */
		port: number;
		/** "loopback" binds 127.0.0.1 (reverse proxy / same-host embedding only); "lan" binds 0.0.0.0 and REQUIRES a token. */
		expose: "loopback" | "lan";
		/** Bearer token for the widget API. Empty while disabled; generated from the settings page. */
		token: string;
		/** Panel title / greeting headline / suggestion chips shown in the widget UI. */
		title: string;
		suggestions: string[];
		/** Footer disclaimer rendered inside the widget. */
		disclaimer: string;
		/** When non-empty, only these origins may embed (CORS + Referrer check). Empty = any origin (fine on loopback). */
		allowedOrigins: string[];
		/**
		 * Secret the business system's BACKEND presents to exchange (user, role) for
		 * a session ticket (v0.2.178). Never reaches a browser: with it, anyone
		 * could mint themselves an admin ticket. Empty = ticket exchange disabled
		 * (chat then refuses, since a widget session requires a ticket).
		 */
		secret: string;
		/**
		 * Highest role a ticket may carry, default admin. `owner` is never reachable
		 * from a widget regardless of this value — owner is the deployment owner.
		 */
		maxRole: "viewer" | "operator" | "admin";
		/**
		 * Session-ticket lifetime in seconds (0 = built-in default, 30 min).
		 *
		 * The embedded assistant holds ONE ticket for a whole conversation, so a
		 * TTL shorter than a real session forces the business system to re-mint
		 * mid-chat and surfaces "会话票据已过期" to end users. Tickets stay bound
		 * to (client address, Origin) and are rejected on mismatch, so a longer
		 * window does not meaningfully widen the attack surface.
		 */
		ticketTtlSec: number;
		/**
		 * Launcher look (v0.2.180). Business systems embed the widget as a small
		 * floating entry point, and the default text bubble reads as a placeholder
		 * next to their own UI (the ETC integration shipped its own hand-drawn
		 * button instead of using ours).
		 *
		 *   "text"  — the legacy "AI" letters (default: existing embeds are unchanged)
		 *   "robot" — built-in robot mark, no network, no CSP concerns
		 *   "spark" — built-in spark/AI mark
		 *   "url"   — an image at launcherIconUrl (business-system-controlled asset)
		 */
		launcherIcon: "text" | "robot" | "spark" | "url";
		/** Image used when launcherIcon === "url". http(s) only; see loader CSP notes. */
		launcherIconUrl: string;
		/** Launcher diameter in px (44-72). Smaller reads better next to dense admin UIs. */
		launcherSize: number;
		/**
		 * Peer addresses allowed to declare the real client via X-Forwarded-For
		 * (v0.2.178). Needed behind nginx, where every request arrives from
		 * 127.0.0.1 and address binding would otherwise be meaningless. Entries
		 * outside this list have the header IGNORED, so a client cannot forge it.
		 */
		trustedProxies: string[];
	};
	/**
	 * ACP (Agent Client Protocol) transport (2026-11): lets an external ACP
	 * client (Synapse) drive this employee over Streamable HTTP. The token is
	 * mandatory while enabled — loopback still requires it, so a stray browser
	 * page cannot POST prompts. ACP conversations run as ONE fixed service
	 * account (acp.actorStaffId) whose role comes from security.people; the
	 * external client owns interactive approval before sending each prompt.
	 */
	acp: {
		/** Master switch. The ACP listener starts only when true (restart to apply). */
		enabled: boolean;
		/** Fixed loopback port; the client needs a stable address. */
		port: number;
		/** Bearer token, required while enabled. Empty = service refuses to start. */
		token: string;
		/** Fixed service-account staff id used for every ACP turn's verified actor. */
		actorStaffId: string;
		/** Display name recorded in audit/history alongside the actor. */
		actorName: string;
	};
	/**
	 * Report / artifact center. Generated reports (scheduled-task outputs, etc.)
	 * are persisted locally (with run history) and pushed to a configurable Gitee
	 * repo; the IM push carries a shareable link. EVERY field is instance-specific
	 * — owner/repo/branch/tokens are all user-configured, nothing is hard-coded.
	 */
	reports: {
		enabled: boolean;
		/** Which publisher pushes reports: "gitee" (repo commit + raw link) or "oss" (Aliyun OSS + presigned URL). */
		target: "gitee" | "oss";
		publish: {
			/**
			 * How the Gitee share link is built from the pushed file path.
			 * - raw_with_token: `{webUrl}/{owner}/{repo}/raw/{branch}/{path}?access_token={readToken}` — tries to let readers open without login. Gitee may still require a collaborator login for private repos; if so switch mode.
			 * - web_blob: `{webUrl}/{owner}/{repo}/blob/{branch}/{path}` — Gitee's online view page; collaborators log in to view.
			 * - public: raw URL without token — use only with a public report repo.
			 */
			linkMode: "raw_with_token" | "web_blob" | "public";
		};
		gitee: {
			/** Gitee OpenAPI base, e.g. https://gitee.com/api/v5 */
			apiUrl: string;
			/** Gitee web base for building raw/blob links, e.g. https://gitee.com */
			webUrl: string;
			/** Repo owner (user/org name). */
			owner: string;
			/** Repo name. */
			repo: string;
			/** Target branch (created if missing on first push). Default "main". */
			branch: string;
			/** Subpath inside the repo, e.g. "reports/". Empty = repo root. */
			basePath: string;
			/** Personal access token with push scope — used to commit files. */
			writeToken: string;
			/** Token appended to raw links for read access (may equal writeToken). */
			readToken: string;
			/** Optional commit author name. */
			commitAuthor: string;
			/** Optional commit author email. */
			commitEmail: string;
		};
		/**
		 * Aliyun OSS publisher: putObject the report body into a private bucket and
		 * return a presigned GET URL (anyone with the link can read until expiry,
		 * no login required). region/bucket/credentials/endpoint all configurable.
		 */
		oss: {
			region: string;
			accessKeyId: string;
			accessKeySecret: string;
			bucket: string;
			/** Custom endpoint, e.g. https://oss-cn-hangzhou.aliyuncs.com or an internal/CDN domain. */
			endpoint: string;
			/** Prefix (virtual "folder") inside the bucket, e.g. "reports/". */
			basePath: string;
			/** Presigned URL validity in seconds (default 30 days). */
			urlTtlSec: number;
		};
	};
	/**
	 * Browser downloads: files the automated browser saves are captured into a
	 * managed workspace so the employee can list/read/analyze them. `dir` empty →
	 * default under userData/downloads. maxSizeMb rejects oversized files;
	 * retainDays is reserved for future cleanup. Per-instance, nothing hard-coded.
	 */
	downloads: {
		enabled: boolean;
		dir: string;
		maxSizeMb: number;
		retainDays: number;
	};
	/** Skills: declarative SKILL.md packages injected into the system prompt. */
	skills: {
		/** Disabled skill names (built-in or user); everything else is active. */
		disabled: string[];
		/** Skill-market index URL (empty = the project's own curated list). */
		marketUrl: string;
	};
	/**
	 * Security: conversation-side admin gate. `adminStaffIds` is the whitelist of
	 * IM sender ids (e.g. DingTalk senderStaffId) allowed to manage this
	 * employee's identity/admin list from a 1:1 chat. EMPTY = unclaimed: the
	 * first sender to claim in a 1:1 chat becomes the (only) admin; once
	 * non-empty, only listed ids may operate. The whitelist itself can also be
	 * edited from the desktop settings UI as a recovery path.
	 */
	security: {
		adminStaffIds: string[];
		/**
		 * Deployment owner(s): a strict superset of admin that may also change
		 * work items / scheduled tasks ACROSS conversations (the normal rule
		 * confines changes to the source chat for tenant isolation — correct for
		 * tenants, wrong for the person who owns the whole box; field 2026-10-28).
		 * Grant deliberately: an owner credential can reach every conversation's
		 * tasks and knowledge.
		 */
		ownerStaffIds?: string[];
		/**
		 * Role-based access control. Roles (per PERSON, resolved from the
		 * platform-verified senderStaffId — never from message text):
		 *   viewer   — chat, KB search, memory/learn. Default for unknown senders.
		 *   operator — + browser/computer/documents/filesystem/scheduler +
		 *              allowlisted run_command.
		 *   admin    — everything: full shell, settings, admin/identity ops.
		 * Source precedence: people[] entry > adminStaffIds (=admin) > defaultRole.
		 */
		people?: { staffId: string; name?: string; role: "viewer" | "operator" | "admin" | "owner" }[];
		defaultRole?: "viewer" | "operator" | "admin";
		/**
		 * 管理员完全访问模式。开启后，管理员（白名单/角色校验不变）在单聊中
		 * 执行管理操作不再需要每条消息带「确认」口令——管理员身份本身就是
		 * 授权。只去除口令，不放宽任何身份/来源/白名单校验；关掉立即恢复。
		 * 开关本身在 manage_access 里开启时仍需一次「确认」（一次性成本）。
		 */
		adminFullAccess?: boolean;
		/**
		 * Per-conversation capability floors (per GROUP/CHAT). Each entry RAISES
		 * the minimum role required for a capability inside that conversation
		 * (e.g. a production-data group may require operator for browser).
		 * Floors can only tighten — they never grant beyond the person's role.
		 * Keys are conversation ids (e.g. "dt:group:cid…"); "chat" = serve the
		 * conversation at all.
		 */
		conversations?: { id: string; name?: string; floors?: Record<string, string> }[];
	};
}

export const DEFAULTS: AppConfig = {
	rsi: { enabled: false },
	model: { suppliers: [], defaultSupplierId: "", defaultModelId: "", sessionAffinity: true },
	identity: { name: "客服小派", role: "虚拟客服", duty: "在线为客户提供专业、礼貌、高效的服务", serviceHours: "7×24h" },
	im: { enabled: false, channels: [], ack: { enabled: true, text: "👍 收到，正在处理…" } },
	general: { autostart: false, language: "zh-CN", requestTimeoutMin: 0, longTaskProgressMin: 15, taskProgressMin: 30, turnTimeoutMin: 20, maxToolSteps: 0,
			progressWatchdog: { enabled: true, stallWindowMs: 300_000, windowSize: 32, softStopAfterWindows: 2, hungRequestCapMs: 600_000 }, taskPlanning: { enabled: true }, chatDispatch: { enabled: true }, workerKeepAliveMin: 120, autoUpdate: true, updateFeedToken: "", oneOffRetentionDays: 30, messageRetentionDays: 30, engineKernel: "legacy" as const, piRegistryUrl: "", playbook: { enabled: false } },
	browser: { enabled: false, headless: true, allowedDomains: [], downloadHost: "", useRealProfile: false },
	computer: DEFAULT_COMPUTER_CONFIG,
	scheduler: { enabled: true },
	prompt: { extra: "", rules: "" },
	documents: { enabled: false, dir: "" },
	filesystem: { enabled: false, allowedDirs: ["~/Downloads"] },
	capabilities: {
		shell: { enabled: false, allowedCommands: ["tasklist", "taskkill", "ping", "ipconfig", "systeminfo", "whoami", "hostname", "netstat", "where"], timeoutSec: 300, backgroundTimeoutSec: 0, pollTimeoutSec: 30 },
		mcp: { enabled: false, servers: [] },
		autonomousMining: { enabled: true, intervalHours: 4 },
	},
	widget: {
		enabled: false,
		port: 17880,
		expose: "loopback" as const,
		token: "",
		title: "AI 助理",
		suggestions: ["你是谁？", "你能帮我做什么？"],
		disclaimer: "内容由 AI 生成，仅供参考，请自行判断后使用。",
		allowedOrigins: [],
		secret: "",
		maxRole: "admin" as const,
		ticketTtlSec: 30 * 60,
		launcherIcon: "text" as const,
		launcherIconUrl: "",
		launcherSize: 52,
		trustedProxies: [],
	},
	acp: {
		enabled: false,
		port: 17890,
		token: "",
		actorStaffId: "acp-synapse",
		actorName: "Synapse ACP",
	},
	reports: {
		enabled: false,
		target: "gitee",
		publish: { linkMode: "raw_with_token" },
		gitee: {
			apiUrl: "https://gitee.com/api/v5",
			webUrl: "https://gitee.com",
			owner: "",
			repo: "",
			branch: "main",
			basePath: "reports/",
			writeToken: "",
			readToken: "",
			commitAuthor: "",
			commitEmail: "",
		},
		oss: {
			region: "oss-cn-hangzhou",
			accessKeyId: "",
			accessKeySecret: "",
			bucket: "",
			endpoint: "https://oss-cn-hangzhou.aliyuncs.com",
			basePath: "reports/",
			urlTtlSec: 30 * 24 * 3600,
		},
	},
	downloads: { enabled: true, dir: "", maxSizeMb: 200, retainDays: 30 },
	skills: { disabled: [], marketUrl: "" },
	security: { adminStaffIds: [], ownerStaffIds: [], people: [], defaultRole: "viewer", conversations: [] },
	kb: {
		enabled: true,
		mode: "local",
		local: {
			hybrid: { bm25Weight: 0.5, vectorWeight: 0.5, vectorEnabled: true },
			rerank: { enabled: false, kind: "none", topN: 4 },
			topK: 5,
			embedding: { mode: "supplier", supplierId: "", baseUrl: "", apiKey: "", model: "text-embedding-3-small", dimensions: 1536, batchSize: 64 },
			chunk: { size: 800, overlap: 120 },
			autoIndex: true,
		},
		external: { providers: [], activeId: "" },
		learn: {
			enabled: false,
			consolidate: { enabled: false, intervalMinutes: 360, batch: 40 },
		},
		// Auto-sedimentation defaults ON (user ruling 2026-11-24): facts shared in
		// group / 1:1 chats are captured without relying on the model to call a
		// tool. Decay stays conservative (90d cold → archive, +30d → delete).
		autoSediment: { enabled: true, archiveAfterDays: 90, deleteAfterArchivedDays: 30 },
		manage: { enabled: true },
		// Web research on by default (field 2026-10-06: the employee reported having
		// "no web tool"). Bing is the zero-config engine: no key, reachable from
		// mainland China. Existing saved configs keep their explicit values.
		research: { enabled: true, engine: "bing" },
	},
};

function stringValue(value: unknown, fallback = ""): string {
	return typeof value === "string" ? value : fallback;
}

function normalizedModels(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	return [...new Set(value
		.filter((model): model is string => typeof model === "string")
		.map((model) => model.trim())
		.filter(Boolean))];
}

/** Coerce an untrusted admin whitelist into clean, unique, non-empty ids. */
function normalizedAdminIds(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	return [...new Set(value
		.filter((id): id is string => typeof id === "string")
		.map((id) => id.trim())
		.filter(Boolean))];
}

/**
 * 0.2.125 migration: configs written before 0.2.123 carry the then-default
 * `kb.research: { enabled: false, engine: "duckduckgo" }` — a state nobody ever
 * chose (the field simply didn't exist when they were saved). Flip exactly that
 * legacy state to the new default (enabled + bing). Explicit choices survive:
 * `enabled:false` with any other engine, or engine changed to custom/bing,
 * are user decisions and stay untouched.
 */
function normalizeKbResearch(kb: AppConfig["kb"]): AppConfig["kb"] {
	const research = kb?.research;
	// v0.2.129: duckduckgo is unreachable from mainland China — any config still
	// pointing at it (legacy default, or enabled later via the capabilities toggle
	// which only writes `enabled`) silently yields empty research. Flip to bing.
	if (research && research.engine === "duckduckgo") {
		const flipped = { ...research, engine: "bing" as const };
		if (flipped.enabled === false) flipped.enabled = true; // legacy never-chosen state
		return { ...kb, research: flipped };
	}
	return kb;
}


/**
 * Normalize the security block: admin whitelist + the RBAC policy (per-person
 * roles, default role, per-conversation capability floors). Hand-edited config
 * files are untrusted input, so unknown roles are dropped, ids are trimmed and
 * de-duplicated, and people/conversation entries must be well-formed.
 *
 * Floor VALUES are kept even when unrecognized (only blanks are dropped):
 * permissions.ts then fails CLOSED on them (admin-only + an explanatory
 * refusal) instead of silently relaxing the floor to the capability default.
 * Floor KEYS are free-form: an unknown capability name never matches a
 * capability check, so a typo there affects nothing.
 */
function normalizeSecurity(merged: AppConfig): AppConfig["security"] {
	const raw = merged.security ?? { adminStaffIds: [] };
	const adminFullAccess = (merged.security as { adminFullAccess?: unknown } | undefined)?.adminFullAccess === true;
	const isRole = (v: unknown): v is "viewer" | "operator" | "admin" | "owner" =>
		v === "viewer" || v === "operator" || v === "admin" || v === "owner";

	const byId = new Map<string, { staffId: string; name?: string; role: "viewer" | "operator" | "admin" | "owner" }>();
	for (const entry of Array.isArray(raw.people) ? raw.people : []) {
		const staffId = typeof entry?.staffId === "string" ? entry.staffId.trim() : "";
		if (!staffId || !isRole(entry?.role)) continue;
		const name = typeof entry?.name === "string" && entry.name.trim() ? entry.name.trim() : undefined;
		byId.set(staffId, { staffId, ...(name ? { name } : {}), role: entry.role });
	}

	const byConv = new Map<string, { id: string; name?: string; floors: Record<string, string> }>();
	for (const entry of Array.isArray(raw.conversations) ? raw.conversations : []) {
		const id = typeof entry?.id === "string" ? entry.id.trim() : "";
		if (!id) continue;
		const floors: Record<string, string> = {};
		for (const [key, value] of Object.entries(entry?.floors ?? {})) {
			const capability = key.trim();
			const role = typeof value === "string" ? value.trim() : "";
			if (capability && role) floors[capability] = role;
		}
		const name = typeof entry?.name === "string" && entry.name.trim() ? entry.name.trim() : undefined;
		byConv.set(id, { id, ...(name ? { name } : {}), floors });
	}

	return {
		adminStaffIds: normalizedAdminIds(raw.adminStaffIds),
		// Normalization rebuilds the security block from known fields, so a new
		// field that is not listed here is silently DROPPED on every save
		// (verified: ownerStaffIds became undefined after ConfigStore.update).
		ownerStaffIds: normalizedAdminIds((raw as { ownerStaffIds?: unknown }).ownerStaffIds),
		people: [...byId.values()],
		defaultRole: isRole(raw.defaultRole) ? raw.defaultRole : "viewer",
		adminFullAccess,
		conversations: [...byConv.values()],
	};
}

/** Normalize the restricted shell whitelist and runtime limit. */
function normalizeCapabilities(merged: AppConfig): AppConfig["capabilities"] {
	const shell = merged.capabilities?.shell;
	const allowed = Array.isArray(shell?.allowedCommands)
		? [...new Set(shell.allowedCommands
			.filter((c): c is string => typeof c === "string")
			.map((c) => c.trim().toLowerCase().replace(/\.(exe|bat|cmd|com|ps1|js)$/i, ""))
			.filter((c) => c === "*" || /^[a-z0-9._-]+$/.test(c)))]
		: [];
	// Persist MCP entries VERBATIM (env: null → no interpolation): `${NAME}`
	// references stay literal in the DB and are resolved only when connecting.
	// Interpolating here froze secrets into plaintext on every save and made a
	// rotated env var take effect only after re-saving (review finding).
	const { servers: mcpServers } = normalizeMcpServers(merged.capabilities?.mcp?.servers, null);
	return {
		shell: {
			enabled: shell?.enabled === true,
			allowedCommands: allowed,
			timeoutSec: normalizeTimeoutSec(shell?.timeoutSec, DEFAULTS.capabilities.shell.timeoutSec),
			backgroundTimeoutSec: normalizeTimeoutSec(shell?.backgroundTimeoutSec, DEFAULTS.capabilities.shell.backgroundTimeoutSec),
			pollTimeoutSec: normalizeTimeoutSec(shell?.pollTimeoutSec, DEFAULTS.capabilities.shell.pollTimeoutSec),
		},
		mcp: {
			enabled: merged.capabilities?.mcp?.enabled === true,
			servers: mcpServers,
		},
		autonomousMining: {
			enabled: merged.capabilities?.autonomousMining?.enabled === true,
			intervalHours: Math.min(24, Math.max(1, Math.floor(Number(merged.capabilities?.autonomousMining?.intervalHours) || 4))),
		},
	};
}

export function newSupplier(partial: Partial<Supplier> = {}): Supplier {
	const authProvider = normalizedAuthProvider(partial.authProvider);
	return {
		id: partial.id?.trim() || randomUUID(),
		name: partial.name?.trim() || "新供应商",
		enabled: partial.enabled ?? true,
		apiType: partial.apiType === "openai" ? "openai" : "anthropic",
		// Account-login suppliers carry NO baseUrl/apiKey of their own (review
		// H3, defense in depth): their auth resolves from auth.json inside pi-ai
		// and their endpoints come from the provider registry. A hand-edited or
		// imported baseUrl must never redirect OAuth access tokens to another
		// host, and a per-supplier key would shadow the account. Cleared on
		// EVERY normalize path (config read/update/import), not just in the
		// engine's model builder.
		baseUrl: authProvider ? "" : partial.baseUrl?.trim() ?? "",
		apiKey: authProvider ? "" : partial.apiKey ?? "",
		models: normalizedModels(partial.models),
		modelImage: normalizedModelImage(partial.modelImage),
		modelContextWindow: normalizedModelContextWindow(partial.modelContextWindow),
		modelMaxTokens: normalizedModelContextWindow(partial.modelMaxTokens),
		modelThinkingLevel: normalizedModelThinkingLevel(partial.modelThinkingLevel),
		authProvider,
	};
}

/** Coerce an untrusted modelImage map into `{ modelId: boolean }`; drop junk. */
function normalizedModelImage(value: unknown): Record<string, boolean> | undefined {
	if (!value || typeof value !== "object") return undefined;
	const out: Record<string, boolean> = {};
	for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
		if (typeof v === "boolean") out[k] = v;
	}
	return Object.keys(out).length ? out : undefined;
}

/** Coerce an untrusted modelContextWindow map into `{ modelId: tokens }`; drop junk. */
function normalizedModelContextWindow(value: unknown): Record<string, number> | undefined {
	if (!value || typeof value !== "object") return undefined;
	const out: Record<string, number> = {};
	for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
		if (typeof v === "number" && Number.isFinite(v) && v > 0) out[k] = Math.floor(v);
	}
	return Object.keys(out).length ? out : undefined;
}

/** Coerce an untrusted per-model thinking-level map into `{ modelId: level }`; drop junk. */
function normalizedModelThinkingLevel(value: unknown): Record<string, string> | undefined {
	if (!value || typeof value !== "object") return undefined;
	const out: Record<string, string> = {};
	for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
		if (typeof v === "string" && (MODEL_THINKING_LEVELS as readonly string[]).includes(v)) out[k] = v;
	}
	return Object.keys(out).length ? out : undefined;
}

/** Coerce an untrusted authProvider into a known catalog id; drop junk. */
function normalizedAuthProvider(value: unknown): string | undefined {
	const id = typeof value === "string" ? value.trim() : "";
	return (AUTH_CATALOG_PROVIDER_IDS as readonly string[]).includes(id) ? id : undefined;
}

/** Normalize untrusted/legacy model config and reconcile its global default. */
export function normalizeModelConfig(value: unknown): ModelConfig {
	const raw = value && typeof value === "object" ? value as Record<string, unknown> : {};
	const suppliers = Array.isArray(raw.suppliers)
		? raw.suppliers
			.filter((entry): entry is Record<string, unknown> => !!entry && typeof entry === "object")
			.map((entry) => newSupplier({
				id: stringValue(entry.id),
				name: stringValue(entry.name),
				enabled: typeof entry.enabled === "boolean" ? entry.enabled : true,
				apiType: entry.apiType === "openai" ? "openai" : "anthropic",
				baseUrl: stringValue(entry.baseUrl),
				apiKey: stringValue(entry.apiKey),
				models: normalizedModels(entry.models),
				modelImage: normalizedModelImage(entry.modelImage),
				modelContextWindow: normalizedModelContextWindow(entry.modelContextWindow),
				modelMaxTokens: normalizedModelContextWindow(entry.modelMaxTokens),
				modelThinkingLevel: normalizedModelThinkingLevel(entry.modelThinkingLevel),
				authProvider: normalizedAuthProvider(entry.authProvider),
			}))
		: [];

	let defaultSupplierId = stringValue(raw.defaultSupplierId);
	let defaultModelId = stringValue(raw.defaultModelId).trim();
	// authProvider (account-login) suppliers keep their models in the pi-ai registry,
	// invisible here — a non-empty default pointing at one is accepted as-is; the
	// engine validates it against the registry at resolve time.
	// 会话亲和开关：缺省 = 开（与引擎默认一致）；显式 false 才关。
	const sessionAffinity = typeof raw.sessionAffinity === "boolean" ? raw.sessionAffinity : true;

	const current = suppliers.find((supplier) =>
		supplier.id === defaultSupplierId && supplier.enabled &&
		(supplier.models.includes(defaultModelId) || (defaultModelId !== "" && supplier.authProvider !== undefined)));

	if (!current) {
		const firstSupplier = suppliers.find((supplier) => supplier.enabled && supplier.models.length > 0);
		defaultSupplierId = firstSupplier?.id ?? "";
		defaultModelId = firstSupplier?.models[0] ?? "";
	}

	return { suppliers, defaultSupplierId, defaultModelId, sessionAffinity };
}

/**
 * Normalize IM config to the multi-channel shape. Converts the legacy
 * single-channel object ({channel, appId, appSecret}) into one channels[]
 * entry, and re-forms each stored channel through newChannelConfig.
 */
function normalizeIm(merged: AppConfig["im"]): AppConfig["im"] {
	const raw = merged as AppConfig["im"] & { channel?: unknown; appId?: unknown; appSecret?: unknown };
	const channels = Array.isArray(raw.channels)
		? (raw.channels as unknown[])
				.filter((c): c is Record<string, unknown> => !!c && typeof c === "object")
				.map((c) => newChannelConfig(c as Partial<ImChannelConfig>))
		: [];
	if (channels.length === 0 && (raw.appId || (typeof raw.channel === "string" && raw.channel))) {
		const type: IMChannelType = isValidChannelType(raw.channel) ? raw.channel : "dingtalk";
		channels.push(
			newChannelConfig({
				type,
				enabled: !!raw.enabled,
				appId: typeof raw.appId === "string" ? raw.appId : "",
				appSecret: typeof raw.appSecret === "string" ? raw.appSecret : "",
			}),
		);
	}
	const ackRaw = (raw as { ack?: unknown }).ack;
	const ack = ackRaw && typeof ackRaw === "object"
		? {
				enabled: typeof (ackRaw as { enabled?: unknown }).enabled === "boolean" ? (ackRaw as { enabled: boolean }).enabled : true,
				text: typeof (ackRaw as { text?: unknown }).text === "string" ? (ackRaw as { text: string }).text : "👍 收到，正在处理…",
			}
		: { enabled: true, text: "👍 收到，正在处理…" };
	return { enabled: !!raw.enabled, channels, ack };
}

function getKey(db: DB, key: string): string | undefined {
	return (db.prepare("SELECT value FROM config WHERE key = ?").get(key) as { value: string } | undefined)
		?.value;
}

export function isValidExternalPresetType(t: unknown): t is ExternalPresetType {
	return t === "ragflow" || t === "dify" || t === "custom";
}

/**
 * Normalize external providers to the structured multi-operation shape.
 * Converts the legacy flat config ({url, method, headers, bodyTemplate}) into a
 * `type:"custom"` provider: the old `url` is split into baseUrl + search.path,
 * and a Bearer header is lifted into apiKey. New-shape providers are re-formed
 * defensively (valid type, a search op present).
 */
function normalizeExternalProviders(external: unknown): AppConfig["kb"]["external"] {
	const raw = (external && typeof external === "object" ? external : {}) as AppConfig["kb"]["external"] & {
		providers?: unknown[];
	};
	const providers = Array.isArray(raw.providers)
		? (raw.providers as unknown[])
				.filter((p): p is Record<string, unknown> => !!p && typeof p === "object")
				.map((p) => normalizeOneProvider(p))
		: [];
	const activeId = typeof raw.activeId === "string" && providers.some((p) => p.id === raw.activeId)
		? raw.activeId
		: "";
	return { providers, activeId };
}

function normalizeOneProvider(raw: Record<string, unknown>): ExternalProviderConfig {
	const id = typeof raw.id === "string" && raw.id ? raw.id : randomUUID();
	const type: ExternalPresetType = isValidExternalPresetType(raw.type) ? raw.type : "custom";
	const name = typeof raw.name === "string" ? raw.name : "外接知识库";
	const enabled = raw.enabled !== false;

	// Already in the new structured shape (has operations.search).
	const ops = raw.operations as Record<string, unknown> | undefined;
	if (ops && ops.search && typeof ops.search === "object") {
		return {
			id,
			name,
			enabled,
			type,
			baseUrl: stringValue(raw.baseUrl),
			apiKey: stringValue(raw.apiKey),
			datasetId: stringValue(raw.datasetId),
			operations: normalizeOperations(ops),
			responseMapping: normalizeResponseMapping(raw.responseMapping),
			listMapping: normalizeListMapping(raw.listMapping),
			datasetsMapping: normalizeDatasetsMapping(raw.datasetsMapping),
		};
	}

	// Legacy flat shape: derive a custom provider from url/method/headers/bodyTemplate.
	return migrateLegacyProvider(raw, id, name, enabled);
}

function normalizeOperations(ops: Record<string, unknown>): ExternalProviderConfig["operations"] {
	const pick = (key: string): ExternalOpTemplate | undefined => {
		const o = ops[key];
		if (!o || typeof o !== "object") return undefined;
		const op = o as Record<string, unknown>;
		const method = op.method === "GET" ? "GET" : "POST";
		const path = stringValue(op.path);
		if (!path) return undefined;
		const out: ExternalOpTemplate = { method, path };
		if (op.headers && typeof op.headers === "object") out.headers = op.headers as Record<string, string>;
		if (typeof op.bodyTemplate === "string") out.bodyTemplate = op.bodyTemplate;
		if (typeof op.multipartField === "string" && op.multipartField) out.multipartField = op.multipartField;
		return out;
	};
	const search = pick("search") ?? { method: "POST" as const, path: "" };
	return {
		search,
		upload: pick("upload"),
		parse: pick("parse"),
		list: pick("list"),
		datasets: pick("datasets"),
	};
}

function normalizeDatasetsMapping(m: unknown): ExternalDatasetsMapping | undefined {
	if (!m || typeof m !== "object") return undefined;
	const r = m as Record<string, unknown>;
	if (typeof r.resultsPath !== "string" || !r.resultsPath) return undefined;
	return {
		resultsPath: r.resultsPath,
		idPath: typeof r.idPath === "string" && r.idPath ? r.idPath : "id",
		namePath: typeof r.namePath === "string" && r.namePath ? r.namePath : "name",
	};
}

function normalizeResponseMapping(m: unknown): ExternalResponseMapping {
	const r = (m && typeof m === "object" ? m : {}) as Record<string, unknown>;
	return {
		resultsPath: stringValue(r.resultsPath, "data"),
		snippetPath: stringValue(r.snippetPath, "content"),
		titlePath: typeof r.titlePath === "string" && r.titlePath ? r.titlePath : undefined,
		sourcePath: typeof r.sourcePath === "string" && r.sourcePath ? r.sourcePath : undefined,
	};
}

function normalizeListMapping(m: unknown): ExternalListMapping | undefined {
	if (!m || typeof m !== "object") return undefined;
	const r = m as Record<string, unknown>;
	if (!r.documentsPath) return undefined;
	return {
		documentsPath: stringValue(r.documentsPath),
		idPath: stringValue(r.idPath, "id"),
		namePath: stringValue(r.namePath, "name"),
		statusPath: typeof r.statusPath === "string" && r.statusPath ? r.statusPath : undefined,
	};
}

/** Convert a legacy flat provider ({url, method, headers, bodyTemplate}) into custom ops. */
function migrateLegacyProvider(
	raw: Record<string, unknown>,
	id: string,
	name: string,
	enabled: boolean,
): ExternalProviderConfig {
	const url = stringValue(raw.url);
	let baseUrl = "";
	let searchPath = "";
	try {
		const u = new URL(url);
		baseUrl = u.origin;
		searchPath = u.pathname + u.search;
	} catch {
		baseUrl = url; // fall back: keep whole string as baseUrl
		searchPath = "";
	}
	// Lift a Bearer Authorization header into apiKey; keep any other headers.
	const headers = (raw.headers && typeof raw.headers === "object"
		? { ...(raw.headers as Record<string, string>) }
		: {});
	let apiKey = "";
	const auth = headers.Authorization ?? headers.authorization;
	const bearer = typeof auth === "string" ? auth.match(/^Bearer\s+(.+)$/i) : null;
	if (bearer) {
		apiKey = bearer[1];
		delete headers.Authorization;
		delete headers.authorization;
	}
	const method = raw.method === "GET" ? "GET" : "POST";
	const bodyTemplate = typeof raw.bodyTemplate === "string" ? raw.bodyTemplate : "";
	const search: ExternalOpTemplate = { method, path: searchPath };
	if (Object.keys(headers).length > 0) search.headers = headers;
	if (bodyTemplate) search.bodyTemplate = bodyTemplate;
	return {
		id,
		name,
		enabled,
		type: "custom",
		baseUrl,
		apiKey,
		datasetId: "",
		operations: { search },
		responseMapping: normalizeResponseMapping(raw.responseMapping),
	};
}

/** Build the default supplier from legacy flat keys, if present. */
function migrateLegacy(db: DB): Supplier | null {
	const get = (key: string) => getKey(db, key);
	const provider = get("model.provider");
	const modelId = get("model.modelId");
	if (!provider && !modelId) return null;

	const apiType: ApiType = provider === "openai" ? "openai" : "anthropic";
	const supplier = newSupplier({
		name: apiType === "openai" ? "OpenAI" : "Anthropic",
		enabled: true,
		apiType,
		baseUrl: get("model.baseUrl") ?? "",
		apiKey: apiType === "openai"
			? (get("model.apiKey.openai") ?? process.env.OPENAI_API_KEY ?? "")
			: (get("model.apiKey.anthropic") ?? process.env.ANTHROPIC_API_KEY ?? ""),
		models: modelId ? [modelId] : [],
	});

	db.prepare(
		"DELETE FROM config WHERE key IN ('model.provider','model.modelId','model.baseUrl','model.apiKey.anthropic','model.apiKey.openai')",
	).run();
	return supplier;
}

export function normalizeRsi(value: unknown): AppConfig["rsi"] {
	return { enabled: !!value && typeof value === "object" && (value as { enabled?: unknown }).enabled === true };
}

export class ConfigStore {
	private readonly listeners = new Set<(config: AppConfig) => void>();
	private changeRevision = 0;
	private deferredNotification?: AppConfig;
	private deferringNotifications = false;
	get revision(): number { return this.changeRevision; }
	constructor(private readonly db: DB) {}

	/** Synchronous explicit-write notifications; normalization reads never notify. */
	subscribe(listener: (config: AppConfig) => void): () => void {
		this.listeners.add(listener);
		return () => { this.listeners.delete(listener); };
	}

	/** Own the outer transaction so listeners only observe durable configuration. */
	transaction<T>(operation: () => T): T {
		const state = this.db as DB & { inTransaction?: boolean; isTransaction?: boolean };
		if (this.deferringNotifications || state.inTransaction === true || state.isTransaction === true) throw Error("config-transaction-already-active");
		const point = `config_${randomUUID().replaceAll("-", "")}`;
		this.db.exec(`SAVEPOINT ${point}`);
		this.deferringNotifications = true;
		let result: T;
		try {
			result = operation();
			if (result && typeof (result as { then?: unknown }).then === "function") throw Error("config-transaction-must-be-synchronous");
			this.db.exec(`RELEASE ${point}`);
		} catch (error) {
			try { this.db.exec(`ROLLBACK TO ${point}`); this.db.exec(`RELEASE ${point}`); }
			finally { this.deferringNotifications = false; this.deferredNotification = undefined; }
			throw error;
		}
		this.deferringNotifications = false;
		const changed = this.deferredNotification;
		this.deferredNotification = undefined;
		if (changed) this.notify(changed);
		return result;
	}

	private notify(config: AppConfig): void {
		if (this.deferringNotifications) { this.deferredNotification = structuredClone(config); return; }
		this.changeRevision++;
		for (const listener of [...this.listeners]) {
			try { listener(structuredClone(config)); }
			catch { console.warn("[config] change listener failed"); }
		}
	}

	all(): AppConfig {
		const row = this.db.prepare("SELECT value FROM config WHERE key = 'appconfig'").get() as
			| { value: string }
			| undefined;

		if (row?.value) {
			try {
				const parsed = JSON.parse(row.value) as DeepPartial<AppConfig>;
				// NOTE: kb.research legacy migration runs lazily on the next all() read — no need to duplicate it here.
	const merged = deepMerge(DEFAULTS, parsed);
				// One-time default bump (field 2026-10-13): oneOffRetentionDays shipped
				// as 7 in 0.2.145, user ruling raised it to 30. A persisted 7 is almost
				// certainly the old default rather than a deliberate choice, so carry it
				// forward; any OTHER stored value is the user's and is left alone.
				if (merged.general.oneOffRetentionDays === 7) merged.general.oneOffRetentionDays = 30;
				// One-time carry-forward (v0.2.167): engineKernel's default flipped
				// legacy→durable, and every install that ever ran ≤0.2.166 has the OLD
				// default materialized in its persisted blob (all()/update() write the
				// whole merged config back) — the deepMerge above would keep that stored
				// "legacy" forever, so the flip would only ever reach fresh installs.
				// A stored "legacy" WITHOUT the carry marker is treated as the
				// materialized old default and bumped to "durable"; the marker then
				// makes any LATER explicit "legacy" (deliberate opt-out) stick.
				// Retired by the 2026-11-09 ruling below: once the reverse migration has
				// run, nothing may bump a stored "legacy" back to "durable".
				if (merged.general.engineKernel === "legacy" && !merged.general.engineKernelCarried && !merged.general.engineKernelReset202611) {
					merged.general.engineKernel = "durable";
					merged.general.engineKernelCarried = true;
				}
				// One-time REVERSE migration (2026-11-09 user ruling,
				// docs/design/router-worker-core.md §0/§1/§11): durable is no longer the
				// default — its per-submission redrive produced a recovery storm, and its
				// per-turn conversation import lost tool history between turns. Runs
				// AFTER the carry-forward above so a blob holding the materialized old
				// "legacy" default (bumped to "durable" in this same read) also lands on
				// "legacy". Both markers are written: the reset marker makes this
				// idempotent, and the carry marker keeps the retired bump from resurrecting
				// "durable" on the next read. An explicit "durable" written by update()
				// AFTER this migration is a user decision and is left alone.
				if (merged.general.engineKernel === "durable" && !merged.general.engineKernelReset202611) {
					merged.general.engineKernel = "legacy";
					merged.general.engineKernelCarried = true;
					merged.general.engineKernelReset202611 = true;
				}
				const normalized = {
					...merged,
					rsi: normalizeRsi(merged.rsi),
					model: normalizeModelConfig(parsed.model ?? merged.model),
					im: normalizeIm(merged.im),
					kb: normalizeKbResearch({ ...merged.kb, external: normalizeExternalProviders(merged.kb.external) }),
					security: normalizeSecurity(merged),
					capabilities: normalizeCapabilities(merged),
					computer: normalizeComputerConfig(merged.computer),
				};
				if (JSON.stringify(normalized) !== JSON.stringify(parsed)) this.persist(normalized);
				return normalized;
			} catch {
				/* fall through to legacy/default seed */
			}
		}

		const legacy = migrateLegacy(this.db);
		const cfg: AppConfig = JSON.parse(JSON.stringify(DEFAULTS));
		const legacyIm = {
			enabled: getKey(this.db, "im.enabled") === "1",
			channel: getKey(this.db, "im.channel"),
			appId: getKey(this.db, "im.appId"),
			appSecret: getKey(this.db, "im.appSecret"),
		};
		if (legacyIm.channel || legacyIm.enabled || legacyIm.appId) {
			const type: IMChannelType = isValidChannelType(legacyIm.channel) ? legacyIm.channel : "dingtalk";
			cfg.im = {
				enabled: legacyIm.enabled,
				channels: [
					newChannelConfig({
						type,
						enabled: legacyIm.enabled,
						appId: legacyIm.appId ?? "",
						appSecret: legacyIm.appSecret ?? "",
					}),
				],
				ack: { enabled: true, text: "👍 收到，正在处理…" },
			};
		}
		const legacyName = getKey(this.db, "identity.name");
		if (legacyName) cfg.identity.name = legacyName;
		const legacyAutostart = getKey(this.db, "general.autostart");
		if (legacyAutostart !== undefined) cfg.general.autostart = legacyAutostart === "1";
		this.db.prepare(
			"DELETE FROM config WHERE key IN ('im.enabled','im.channel','im.appId','im.appSecret','identity.name','general.autostart')",
		).run();

		if (legacy) {
			cfg.model = normalizeModelConfig({
				suppliers: [legacy],
				defaultSupplierId: legacy.id,
				defaultModelId: legacy.models[0] ?? "",
			});
		} else {
			const seed = newSupplier({
				name: "Anthropic",
				enabled: true,
				apiType: "anthropic",
				models: ["claude-sonnet-4-5"],
			});
			cfg.model = normalizeModelConfig({
				suppliers: [seed],
				defaultSupplierId: seed.id,
				defaultModelId: seed.models[0],
			});
		}
		this.persist(cfg);
		return cfg;
	}

	update(patch: DeepPartial<AppConfig>): AppConfig {
		// NOTE: kb.research legacy migration runs lazily on the next all() read — no need to duplicate it here.
		// An explicit engineKernel write is a user decision, not a materialized
		// default — mark it so NEITHER migration undoes it: the v0.2.167
		// carry-forward must never flip it back, AND the 2026-11-09 reverse
		// migration keys off its own marker, so an explicit write here (including
		// "durable") is never reset by it. Review P1 2026-11-09: installs whose
		// stored kernel is NOT "durable" (0.2.167-era deliberate legacy opt-outs,
		// explicit pi-session) never ran the reset migration — without stamping
		// the marker here their FIRST explicit "durable" was eaten on the next read.
		if (patch.general && patch.general.engineKernel != null) {
			patch = { ...patch, general: { ...patch.general, engineKernelCarried: true, engineKernelReset202611: true } };
		}
	const merged = deepMerge(this.all(), patch);
		const normalized = {
			...merged,
			rsi: normalizeRsi(merged.rsi),
			model: normalizeModelConfig(merged.model),
			im: normalizeIm(merged.im),
			kb: { ...merged.kb, external: normalizeExternalProviders(merged.kb.external) },
			security: normalizeSecurity(merged),
			capabilities: normalizeCapabilities(merged),
			computer: normalizeComputerConfig(merged.computer),
		};
		this.persist(normalized);
		this.notify(normalized);
		return normalized;
	}

	/**
	 * Fully replace config from an imported employee package. Unlike `update`
	 * (which merges onto the current config), this treats `cfg` as the whole
	 * new config: deep-merged onto DEFAULTS only, normalized, then persisted.
	 *
	 * Kernel note (2026-11-09): an imported engineKernel carries no migration
	 * markers, so an imported "durable" — demoted to opt-in by the
	 * single-kernel ruling — is deliberately reset to "legacy" by the next
	 * all() read, exactly like the stored pre-ruling default. An import must
	 * not silently re-arm the retired kernel; re-enable durable explicitly
	 * through update()/settings after import if actually wanted.
	 */
	replaceAll(cfg: unknown): AppConfig {
		const parsed = (cfg && typeof cfg === "object" ? cfg : {}) as DeepPartial<AppConfig>;
		const merged = deepMerge(DEFAULTS, parsed);
		const normalized = {
			...merged,
			// Imported artifacts cannot authorize automatic improvements in this profile.
			rsi: { enabled: false },
			model: normalizeModelConfig(parsed.model ?? merged.model),
			im: normalizeIm(merged.im),
			kb: { ...merged.kb, external: normalizeExternalProviders(merged.kb.external) },
			security: normalizeSecurity(merged),
			capabilities: normalizeCapabilities(merged),
			computer: normalizeComputerConfig(merged.computer),
		};
		this.persist(normalized);
		this.notify(normalized);
		return normalized;
	}

	private persist(cfg: AppConfig): void {
		this.db
			.prepare(
				"INSERT INTO config (key, value) VALUES ('appconfig', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
			)
			.run(JSON.stringify(cfg));
	}
}

type DeepPartial<T> = { [K in keyof T]?: T[K] extends object ? DeepPartial<T[K]> : T[K] };

function deepMerge<T>(base: T, patch: DeepPartial<T> | undefined): T {
	if (!patch) return base;
	const out: any = Array.isArray(base) ? [...(base as any)] : { ...(base as any) };
	for (const k of Object.keys(patch)) {
		const value = (patch as any)[k];
		if (value === undefined) continue;
		out[k] = typeof value === "object" && value !== null && !Array.isArray(value)
			? deepMerge((base as any)[k] ?? {}, value)
			: value;
	}
	return out as T;
}
