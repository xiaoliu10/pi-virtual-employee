/**
 * EmployeeEngine — the single-employee runtime.
 *
 * Wraps the pi-agent-core `Agent` for one built-in employee. Model selection:
 *  - multiple "suppliers" are configured (Anthropic / OpenAI-compatible, each
 *    with its own baseUrl + apiKey + model ids);
 *  - one supplier+model is the global default;
 *  - each conversation may override the model (chosen in the chat UI or via IM
 *    /model command); new conversations use the global default.
 * Alias / relay model ids (not in the pi-ai registry) are supported by cloning a
 * base model of the matching api type and overriding id + baseUrl.
 */
import { createHash, randomUUID } from "node:crypto";
import type { RunObserver } from "./run-lifecycle.js";
import { DurableRuntime } from "./durable/runtime.js";
import { Agent, type AgentTool } from "@earendil-works/pi-agent-core";
import type { AgentEvent, AgentMessage, FinishTurn, StreamFn } from "@earendil-works/pi-agent-core";
import { createSessionHost, type SessionHost } from "./session-host.js";
import { sidePassMaxTokens } from "./side-pass-budget.js";
import { runningBackgroundProcesses, stopBackgroundProcesses } from "./tools/shell.js";
import type { Skill } from "./skills/types.js";
import { convertToLlm, DEFAULT_COMPACTION_SETTINGS, estimateContextTokens, generateSummary } from "./pi-compaction.js";
import { FOLLOWUP_CLASSIFY_PROMPT, formatPlanForTurn, formatPlanMessage, isDanglingNarration, isProcessNarration, looksLikeTask, NARRATION_GUARD_NOTICE, parsePlan, PLAN_PROMPT_HEADER, shouldPushPlanToChat } from "./task-planner.js";
import { createModels, normalizeContext, ModelsError } from "@earendil-works/pi-ai";
import { SIDE_PASS_DEFAULT_LEVEL, applyThinkingDeclaration } from "../shared/thinking.js";

/** Human words for why THIS engine stopped a turn (field 2026-11-08: the
 * watchdog abort surfaced as the SDK's bare English "This operation was
 * aborted" — the model-facing language rule cannot fix deterministic strings,
 * so the strings themselves must be Chinese). Unknown kinds return undefined
 * and the raw error passes through. */
export function describeAbortReason(reason: string): string | undefined {
	switch (reason) {
		case "runaway":
		case "watchdog":
			return "系统看门狗判定本回合已卡住（同一步骤反复执行或长时间无进展），已主动停止这一轮；已完成的部分不会丢失。";
		case "user":
			return "已按停止指令中断这一轮。";
		case "restart":
			return "应用重启中断了这一轮。";
		case "install_now":
			return "安装更新中断了这一轮。";
		default:
			return undefined;
	}
}

/** Narrow SDK-abort signature (review e6c6fd82 #3): a bare /abort/i match also
 * hits relay texts like "request aborted by upstream" — a transient flake, not
 * a watchdog stop — so the class test anchors on the exact SDK wording or the
 * error's own name. */
export function isEngineAbortText(cause: string): boolean {
	return /this operation was aborted/i.test(cause) || /aborterror/i.test(cause);
}

/** The user-facing explanation for an engine-initiated abort (extracted so the
 * exact pushed string has a direct test — review e6c6fd82 #2). */
export function engineAbortFailureText(): string {
	return "⚠️ 这次执行被系统中止了。常见原因：① 长时间无进展，被看门狗主动停止；② 发送了停止指令；③ 应用重启或更新。已完成的部分已保留，可以回复「继续」从当前进度接着做。";
}

/** The reply for a turn cut short by the tool-step cap (field 2026-11-08).
 * The old code was `capSummary || notice` — a generated summary SHORT-CIRCUITED
 * the explanation, so the user got a bare task summary with no idea the run had
 * been stopped or how to continue. Cause + next step always come first. */
export function formatCapHitReply(max: number, capSummary: string | null | undefined): string {
	const summary = capSummary?.trim();
	if (!summary) {
		return `⚠️ 本轮已达到工具调用上限（${max} 步），系统已停止继续调用工具。当前任务可能尚未完成，请提高上限后重试，或把任务拆成更小的步骤。`;
	}
	const notice =
		`⚠️ 本轮工具调用已达上限（${max} 步），任务尚未完成——不是做不了，是本轮步数用完了。\n\n` +
		"接下来：回复「继续」即可从当前进度接着做；这类需要大量逐步操作的任务，可在设置里调高 maxToolSteps。\n\n" +
		"以下是本轮已完成的进展：";
	return `${notice}\n\n${summary}`;
}
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import type { Api, AuthInteraction, AuthPrompt, AuthEvent, CredentialStore, ImageContent, Model, MutableModels, TextContent, ThinkingLevel } from "@earendil-works/pi-ai";
import type { ConfigStore, Supplier, AppConfig } from "../db/config-store.js";
import { AUTH_CATALOG_PROVIDER_IDS, AUTH_PROVIDER_LABELS, type AuthCatalogEntry, type AuthCatalogProviderId, type AuthCatalogResponse, type AuthLoginState, type AuthPromptView, type AuthQuotaResponse } from "../shared/auth.js";
import { FileCredentialStore, resolveAuthPath } from "./credential-store.js";
import { parseZaiQuota, zaiQuotaUrl } from "./auth-quota.js";
import type { HistoryStore } from "../db/history-store.js";
import { inferConversationOrigin } from "../db/history-store.js";
import type { WorkItemStore } from "../db/work-item-store.js";
import { buildMiningPrompt, hasMiningSecrets, isDuplicateGoal, MINING_SYSTEM, parseMiningReply, validateMiningProposal, type ConversationDigest } from "../scheduler/mining.js";
import { REJECTION_COOLDOWN_MS } from "../scheduler/mining.js";
import { looksLikeCorrection, type TelemetryStore, type TurnStatus } from "../db/telemetry-store.js";
import type { ProposalStore } from "./proposals.js";
import type { PromptLab } from "../db/prompt-lab.js";
import type { InboundActor } from "../im/types.js";
import type { KnowledgeService } from "../knowledge/knowledge-service.js";
import { deriveMemoryContext, ownerForScope, type MemoryScope } from "../knowledge/memory-scope.js";
import { admitRawUserInput, buildRawMemoryTitle } from "../knowledge/auto-sediment.js";
import type { BrowserService } from "../browser/browser-service.js";
import type { ComputerService } from "../computer/computer-service.js";
import type { SchedulerService } from "../scheduler/scheduler-service.js";
import type { DocumentService, FileSender } from "../documents/document-service.js";
import type { FileSystemService } from "../filesystem/filesystem-service.js";
import type { ReportService } from "../reports/report-service.js";
import type { DownloadService } from "../downloads/download-service.js";
import { buildSystemPrompt, buildTools, guardTool, withTelemetry } from "./definition.js";
import { containsConcreteCredential } from "../im/credential-egress.js";
import { LegacySettleGate, legacyGateEligible } from "./legacy-settle-gate.js";
import type { UpdateOperations } from "./tools/update.js";
import { hasActiveShellCommands } from "./tools/shell.js";
import {effectiveAuthorizationRole, ROLE_RANK, checkPermission, isDeclaredAdmin, isLocalConversation, resolveRole, type Role} from "../security/permissions.js";
import { maskId } from "./tools/admin.js";
import { AuthorizationStore, isAuthorizationPhrase } from "./authorization.js";
import { computeStallIdleMs } from "../im/watchdog.js";
import { ProgressWatchdog } from "./progress-watchdog.js";
import { createMcpManager, type McpManager } from "./tools/mcp.js";
import { AcpSessionMcp, type AcpMcpAttachReport } from "../acp/session-mcp.js";
import { renderSessionDetail } from "./tools/session-detail.js";
import { normalizeMcpServers } from "../shared/mcp.js";
import { type CompactOutcome, capBrowserScreenshotPayload, estimateImageBytes, estimateMessageTokens, estimateTokensSafe, fitToolResultText, FALLBACK_CONTEXT_WINDOW, FINAL_SUMMARY_PROMPT, heartbeatGoalOf, isContextOverflowError, isRequestBodyTooLarge, maybeCompact, progressContextSlice, recentAssistantVisibleTexts, rehydrateMessages, stripDanglingAssistant, stripImagesForOverflowRecovery, substantialAnchorOf, SUMMARIZER_RETRY, taskAnchorOf, truncateToFit, usableContextWindow, turnMemoryPrefix, ZERO_USAGE } from "./context.js";
// P1 WorkSession wiring (router-worker-core.md §6.4/§11): the CCL ledger owns a
// work:<id> session's cross-turn context.
import { buildBundle, recordsToMessages, type ContextBundle } from "../context/bundle.js";
import { compactIfNeeded, type CompactOutcome as LedgerCompact } from "../context/compact.js";
import type { ContextStore } from "../context/store.js";
import type { TurnRecord } from "../context/records.js";
import { isWorkConversation, replaceHeadDiff, toolDigestDraft, workLedgerBudgetTokens, workRequestText } from "./work-ledger.js";
import { extractProgressFromTexts, formatDeterministicBrief, standardizeProgressReport } from "./progress.js";
import { fetchModelInfo, resolveEffectiveLimits, type RemoteModelInfo } from "./model-info.js";

/** Default single-reply output cap for relay (custom baseUrl) models without an explicit per-model override. */
const RELAY_DEFAULT_MAX_OUTPUT = 32_768;

/**
 * Memory index budgets. Profile memory rides the cached system prompt (no query
 * to rank against, so recency-decayed top-N); person/conversation memory is
 * relevance-ranked per turn against the incoming message. Both are deliberately
 * small: a durable fact competes on relevance now, not on a flat "newest 30"
 * that taxed every turn and truncated the oldest entries.
 */
const PROFILE_MEMORY_LIMIT = 20;
const MEMORY_RECALL_LIMIT = 12;
import { SkillLoader, pickActiveSkills } from "./skills/skill-loader.js";
import { SkillWriter } from "./skills/skill-writer.js";
import { formatInlineSkills } from "./skills/skills-prompt.js";

export interface SendResult {
	reply: string;
	/** True when the reply is the canned model-service-stalled apology (no
	 * content after retries). Chain runners pause-and-wait instead of looping. */
	deterministic?: boolean;
	error?: string;
	/** True when the turn produced ONLY process narration with zero tool calls:
	 * the narration is dropped — not pushed, not projected into history — so it
	 * can never be delivered as the task's "result" nor imitated later. Callers
	 * own the honest system notice (NARRATION_GUARD_NOTICE); this flag is how
	 * they tell a suppressed turn apart from a genuine empty-reply failure. */
	narrationSuppressed?: boolean;
	/** True when a zero-tool turn ended on sentence-form process narration and
	 * the fail-open ruling (2026-11-10: delivery quality first) delivered the
	 * model text WITH the honest notice appended. The text reaches the human,
	 * but the turn executed NOTHING: settlements must not record it as a
	 * success result, archive it as a task outcome, or count it ok. */
	narrationNoted?: boolean;
}

/** Delivers an image into the originating IM chat as an inline image message. */
export type ImageSender = (filePath: string) => Promise<{ ok: boolean; url?: string; error?: string }>;

/**
 * Per-turn context threaded from the inbound message into `send()`. Currently
 * carries the channel's file-sender (for the provide_document tool): an IM
 * adapter that can deliver files provides one bound to the inbound message's
 * robotCode/conversationId; channels that can't (console/HTTP) omit it, and the
 * tool degrades to an archived-path notice.
 */
/** The subset of process events any kernel can report live. Mirrors the widget's
 * SSE vocabulary so one consumer serves both kernels. */
export type TurnProcessEvent =
	| { type: "text_delta"; delta: string }
	| { type: "thinking_delta"; delta: string }
	| { type: "tool_start"; toolName: string; toolCallId: string }
	| { type: "tool_end"; toolName: string; toolCallId: string; isError?: boolean; durationMs?: number };

export interface SendCtx {
	sendFile?: FileSender;
	/** Inline image sender for the send_image tool (IM channels that support it). */
	sendImage?: ImageSender;
	/** Images the user attached to this message (passed to a vision-capable model). */
	images?: { data: string; mimeType: string }[];
	/** Verified IM sender metadata for conversation-side admin authorization. */
	actor?: InboundActor;
	/**
	 * The conversation's own name as the platform reports it (a DingTalk group
	 * title). Recorded so an admin can refer to a group by name — the platform
	 * never exposes the id a human could type.
	 */
	conversationName?: string;
	/** Called right after a message is persisted, so the UI can reload this conversation live. */
	onPersist?: (conversationId: string) => void;
	/**
	 * Live process events for THIS turn (thinking deltas, streamed text, tool
	 * calls). The durable kernel never drives `agent.subscribe`, so callers that
	 * want progressive output pass a sink instead of subscribing; the runtime
	 * translates its harness events into this shape. Legacy kernel ignores it.
	 */
	onProcessEvent?: (event: TurnProcessEvent) => void;
	/**
	 * Evaluation run: the turn is answered but NOT persisted and NOT recorded in
	 * telemetry. Keeps prompt experiments out of the transcript, the sidebar and —
	 * importantly — out of the very statistics the improvement loop reads.
	 */
	ephemeral?: boolean;
}

export interface ModelOption {
	supplierId: string;
	supplierName: string;
	apiType: Supplier["apiType"];
	modelId: string;
	isDefault: boolean;
}

/** Surface transports (HTTP, IM) use to drive the employee. */
export interface EmployeeRuntime {
	readonly profileId: string;
	readonly modelId: string;
	getOrCreateSession(conversationId: string): Agent;
	send(agent: Agent, message: string, ctx?: SendCtx): Promise<SendResult>;
	dropSession(conversationId: string): boolean;
	activeSessionCount(): number;
	/** True for conversations created by an IM channel — read-only in the console. */
	isReadOnlyConversation(conversationId: string): boolean;
	/**
	 * Whether `agent.subscribe` receives live process events (text/thinking
	 * deltas, tool executions) during `send`. Legacy/pi-session kernels drive the
	 * Agent directly, so it does. The durable kernel drives the harness pipeline
	 * and never calls agent.prompt, so agent subscriptions observe NOTHING
	 * (measured: 0 events across a full durable turn).
	 *
	 * Durable still reports its process events — pass `SendCtx.onProcessEvent`.
	 * Progressive consumers (the widget) should use that sink; `agent.subscribe`
	 * is the legacy-channel answer and is false under durable.
	 */
	readonly streamsProcessEvents?: boolean;
}

function extractText(message: AgentMessage): string {
	const content = (message as { content?: unknown }).content;
	if (!Array.isArray(content)) return "";
	return (content as TextContent[])
		.filter((part): part is TextContent => part.type === "text")
		.map((part) => part.text)
		.join("");
}

/**
 * Transient stream failures worth one retry: dropped connections and relay
 * hiccups (e.g. the local ccr relay restarting mid-stream, an upstream
 * provider rate-limiting mid-request). Deliberately NOT matching "aborted" —
 * an intentional abort must not be retried.
 */
const TRANSIENT_STREAM_ERROR =
	/terminated|fetch failed|ECONNRESET|ECONNREFUSED|EPIPE|socket hang up|ETIMEDOUT|UND_ERR|overloaded|502|503|connection error|network error/i;

/** Retries AFTER the initial attempt for transient stream failures — Claude
 * Code / zcode style: keep retrying a flaky gateway with increasing waits
 * instead of surfacing the blip to the user (field 2026-10-08: one immediate
 * retry was not enough for a multi-second relay outage). */
export const TRANSIENT_RETRIES = 10;

/** Backoff before retry N (1-based): 1s, 2s, 4s … capped at 60s. Total wait
 * across all 10 retries ≈ 5 minutes — a window deliberately bounded so a
 * hard-down gateway still reaches the honest failure path quickly enough. */
export function transientRetryBackoffMs(retry: number): number {
	return Math.min(1000 * 2 ** (Math.max(1, retry) - 1), 60_000);
}

/** Consecutive length-truncated EMPTY runs tolerated before giving up (field
 * 2026-10-16: qwen burned the whole output budget on thinking 5+ times in a
 * row on a post-compaction over-full transcript — every blind retry reproduced
 * the failure verbatim, and attempt #7's fragment output was pushed as the
 * reply). The FIRST such stall compacts before retrying; the third ends the
 * turn into the honest empty→summary→deterministic chain. */
export const LENGTH_EMPTY_GIVE_UP = 3;

/** Synthetic cause recorded when a turn gives up after repeated
 * length-truncated EMPTY runs. There is no thrown error to classify, but
 * deterministicFailure() routes on isContextOverflowError(), so the string must
 * carry a signature that regex recognizes ("context length"). Without it the
 * user got the generic "model service unavailable" line for what is really an
 * over-full-transcript problem with a concrete /new remedy (field 2026-11-10). */
const LENGTH_EMPTY_OVERFLOW_CAUSE =
	"context length exceeded: repeated length-truncated empty runs on an over-full transcript";

/** Degenerate-reply detector (field 2026-10-16) — narrow by design, covering
 * only the observed failure shape: real length but almost no CJK characters
 * and no word-like letter run ("我完成. ## 11:30。5. 16 0.0 …" — 3 CJK chars
 * in 88). Deliberately PASSES short replies (< 30 chars), genuine CJK reports
 * (>= 10 chars; kana/hangul count too — real scripts a number-soup lacks),
 * English text and code (any 4+ letter run), and tool-card captions. Extend
 * only with another OBSERVED shape; degenerate_reply telemetry watches for
 * false positives after release. */
export function isDegenerateReplyText(raw: string): boolean {
	const text = (raw ?? "").trim();
	if (text.length < 30) return false;
	const cjk = (text.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) ?? []).length;
	if (cjk >= 10) return false;
	if (/[A-Za-z]{4,}/.test(text)) return false;
	return true;
}

/**
 * Chinese guidance for the two login-related pi-ai failure shapes (review H4):
 * an expired/failed OAuth refresh and a provider with no stored credential.
 * Mapped HERE — where the error bubbles into the conversation reply — never
 * inside pi-ai. The message-text mirrors exist because agent.state.errorMessage
 * carries plain text only (the error class is lost); a real ModelsError's code
 * wins when present. Anything else passes through untouched.
 */
const OAUTH_REFRESH_FAILED_RE = /OAuth refresh (?:failed|returned a token that expires too soon)/;
const PROVIDER_NOT_CONFIGURED_RE = /Provider is not configured/;

function loginGuidanceOf(err: unknown): string | undefined {
	const message = err instanceof Error ? err.message : String(err ?? "");
	const code = err instanceof ModelsError ? err.code : undefined;
	const isOauth = code === "oauth" || (!code && OAUTH_REFRESH_FAILED_RE.test(message));
	const isNotConfigured = (code === "auth" || !code) && PROVIDER_NOT_CONFIGURED_RE.test(message);
	if (!isOauth && !isNotConfigured) return undefined;
	// The provider id shows up as "… for <id>" / "Provider is not configured: <id>".
	const id = /(?:failed for|too soon for|not configured:)\s*([\w-]+)/.exec(message)?.[1];
	const provider = (AUTH_PROVIDER_LABELS as Record<string, { name: string }>)[id ?? ""]?.name ?? id ?? "";
	if (isOauth) return `${provider ? `${provider} ` : ""}授权已过期，请到 设置 → 账号登录 重新登录`;
	return `${provider ? `${provider} ` : ""}账号尚未登录，请到 设置 → 账号登录 完成登录`;
}

/**
 * Bookkeeping tools whose results are engine-internal notes, never delivery to
 * the user (work windows: 进展/踩坑/条件/人工请求 + knowledge/skill/memory
 * capture). A step whose ONLY tool calls are these can never justify
 * superseding a substantial text emitted just before it — see the
 * trailing-draft rescue in send(). Deliberately excludes save_report /
 * save_document: those publish artifacts and can carry a real push, so a
 * draft emitted BEFORE them must stay resettable.
 */
const BOOKKEEPING_NOTE_TOOLS = new Set(["manage_work", "manage_work_items", "save_to_knowledge", "save_to_skill", "remember"]);
/** A draft shorter than this is step narration, not a lost deliverable. */
const SUBSTANTIAL_DRAFT_MIN = 200;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function deriveTitle(message: string): string {
	const t = message.replace(/\s+/g, " ").trim();
	return t.length > 24 ? t.slice(0, 24) + "…" : t || "新对话";
}

export interface EngineOptions {
	streamFn?: StreamFn;
	/** Conversation kernel: "legacy" drives the bare Agent directly (current
	 * field behavior); "pi-session" wraps each Agent in a pi AgentSession so
	 * the extension runtime (plugins) and pi scaffolding attach. Default
	 * "legacy" — the switch exists for the kernel migration gray rollout. */
	kernel?: "legacy" | "pi-session" | "durable";
	/** Per-LLM-call timeout (ms). 0 = no timeout. */
	timeoutMs?: number;
	/** Test seam: the backoff sleep between transient retries (defaults to a
	 * real timer). Injecting an instant resolve lets suites drive all 10
	 * retries without waiting minutes. */
	retrySleepFn?: (ms: number) => Promise<void>;
	/** Credential store backing the Models registry. Default: FileCredentialStore
	 * on the shared pi agent dir (auth.json). Injectable for tests. */
	credentialStore?: CredentialStore;
	/** Resolve the ORIGIN conversation a scratch session acts for. Worker and
	 * scheduler rounds run on `worker:<id>` / `sched:*` transcripts but every
	 * tool's conversation semantics (task scoping, delivery, audience) mean the
	 * originating chat. Injected by main.ts from worker_tasks / scheduled_tasks;
	 * absent (console/inline) = the session id itself. */
	resolveOriginConversation?: (conversationId: string) => string | undefined;
	/** Read side of worker_tasks for context injection (context-management P1):
	 * recent tasks of THIS conversation, inlined as one-line summaries so "上次
	 * 那个任务" resolves without a tool hop. Optional — tests omit it. */
	workerTaskSource?: { listRecentForConversation(conversationId: string, limit: number): Array<{ id: string; instruction: string; status: string; result: string | null; error: string | null; created_at: number }>; };
	/** worker_task_detail second hop (context-management P2): full record behind
	 * the prefix's worker:<id>. Registered under the telemetry capability. */
	workerTaskDetail?: (id: string) => { id: string; instruction: string; source_conversation: string; created_by: string; status: string; result: string | null; error: string | null; max_minutes: number; created_at: number; started_at: number | null; finished_at: number | null } | undefined;
	/** CCL ledger (P1 WorkSession wiring): work:<id> sessions assemble their
	 * context from TurnRecords (buildBundle), commit request/reply/tool-digest
	 * rows per turn, and compact against the ledger instead of the transcript.
	 * Absent (tests, scripts) → work sessions keep the legacy rehydrate path
	 * unchanged; IM/console behavior never depends on it (that is PR-4). */
	contextStore?: ContextStore;
}

/**
 * Bridge the engine pushes auth-login flow state through. The main process
 * binds it to the settings window (webContents.send of AUTH_IPC.loginEvent);
 * prompts ride INSIDE the AuthLoginState (`.prompt`) and are answered via
 * `authLoginAnswer(promptId, value)` — tokens never cross this bridge.
 */
export interface AuthLoginEventBridge {
	onEvent(state: AuthLoginState): void;
}

/** Engine-side state of one in-flight login flow. */
interface ActiveAuthLogin {
	provider: AuthCatalogProviderId;
	controller: AbortController;
	/** Latest snapshot pushed to the bridge. */
	state: AuthLoginState;
	/** Outstanding prompt: id → resolver fed by authLoginAnswer. */
	pending?: { id: string; resolve: (value: string) => void };
	/** Monotonic prompt counter (prompt ids are per-login UUIDs, so stale
	 * renderer answers can never match a NEWER login's prompt). */
	promptSeq: number;
	finished: boolean;
}

export class EmployeeEngine implements EmployeeRuntime {
	readonly profileId = "customer-service";
	private readonly sessions = new Map<string, Agent>();
	private readonly userRows = new WeakMap<AgentMessage, string>();
	/** pi-session shell per conversation (only when opts.kernel === "pi-session").
	 * Keyed alongside `sessions`; `hostByAgent` mirrors it for send()'s
	 * agent-parameterized facade (the facade hands back Agents, not hosts). */
	private readonly hosts = new Map<string, SessionHost>();
	private readonly hostByAgent = new Map<Agent, SessionHost>();
	/** Per-conversation abort timers bounding side LLM calls (compaction). */
	private readonly sideCallTimers = new Map<string, ReturnType<typeof setTimeout>>();
	private readonly models: MutableModels;
	/** Engine-owned credential store handed to the Models registry. Persists to
	 * the pi agent dir's auth.json (shared with the pi CLI), so account logins
	 * work everywhere; injectable for tests. */
	private readonly credentialStore: CredentialStore;
	private readonly opts: { timeoutMs: number; streamFn?: StreamFn; retrySleepFn?: (ms: number) => Promise<void>; kernel: "legacy" | "pi-session" | "durable"; contextStore?: ContextStore };
	/** worker_tasks read side for the conversation-context prefix (P1). */
	private readonly workerTaskSource?: EngineOptions["workerTaskSource"];
	/** scratch session → originating IM conversation (see resolveOriginConversation). */
	private readonly resolveOriginConversation?: EngineOptions["resolveOriginConversation"];
	/** worker_task_detail second hop (P2) handed to buildTools. */
	private readonly workerTaskDetail?: EngineOptions["workerTaskDetail"];

	/** HTTP-side session query (widget GET /api/session/<id>): the SAME report
	 * the in-chat session_detail tool renders (deps assembled live, field
	 * 2026-11-08), so desktop/operator debugging sees exactly what the model
	 * would answer. */
	sessionDetailReport(sessionId: string, limit = 10): { text: string; matched: boolean } {
		const deps = this.sessionDetailDeps();
		if (!deps) return { text: "session query unavailable (no history store)", matched: false };
		return renderSessionDetail(deps, sessionId, Math.max(1, Math.min(30, limit)));
	}

	private sessionDetailDeps(conversationId = ""): import("./tools/session-detail.js").SessionDetailDeps {
		// this.history is a constructor-required dep (never undefined in prod);
		// the guard is for host stubs.
		return {
			conversationId,
			resolveActor: (cid) => this.turnActor.get(cid) as { senderId?: string } | undefined,
			isAdmin: (senderId) => isDeclaredAdmin(this.config, senderId),
			listMessages: (cid, limit = 10) => {
				// Tail-read ONLY: a full conversation load per query would drag
				// entire histories into memory for a 10-line report.
				const rows = this.history.listMessagesTail
					? this.history.listMessagesTail(cid, limit)
					: this.history.listMessages(cid).slice(-limit);
				return rows.map((m) => ({ role: m.role, content: m.content, created_at: m.created_at }));
			},
			countMessages: (cid) => this.history.countMessages(cid),
			// "Workers RELATED to this conversation": querying a worker: id returns
			// THAT task itself (its record is what an operator debugging the dead
			// run needs); any other id returns the tasks it dispatched.
			listWorkers: (cid, limit) => {
				if (cid.startsWith("worker:")) {
					const t = this.workerTaskDetail?.(cid.slice("worker:".length));
					return t ? [{ id: t.id, instruction: t.instruction, status: t.status, source_conversation: t.source_conversation, created_at: t.created_at }] : [];
				}
				return (this.workerTaskSource?.listRecentForConversation(cid, limit) ?? []).map((t) => ({
					id: t.id, instruction: t.instruction, status: t.status, source_conversation: cid, created_at: t.created_at,
				}));
			},
			// Work items hang off the SOURCE conversation: querying a worker: id
			// resolves its origin first, so the operator sees the autonomous task
			// this worker was continuing (the goal/conditions lives there).
			workItemsOf: (cid) => {
				const origin = cid.startsWith("worker:")
					? (this.workerTaskDetail?.(cid.slice("worker:".length))?.source_conversation ?? cid)
					: cid;
				return (this.workItems?.list() ?? [])
					.filter((it) => it.origin_conversation === origin)
					.map((it) => ({ id: it.id, title: it.title, status: it.status }));
			},
			isStreaming: (cid) => {
				// A restart leaves worker rows stuck in queued/running (the crash
				// the operator is debugging) while the in-memory maps are empty —
				// a persisted non-terminal worker row counts as busy, not 空闲.
				if (cid.startsWith("worker:")) {
					const st = this.workerTaskDetail?.(cid.slice("worker:".length))?.status;
					if (st === "queued" || st === "running") return true;
				}
				return !this.isIdle() && (this.durableRuntime?.isBusyConversation(cid) === true || this.sessions.get(cid)?.state.isStreaming === true);
			},
		};
	}
	private readonly skillLoader: SkillLoader;
	/** Authoring surface for declarative skills (save_to_skill). */
	private readonly skillWriter: SkillWriter;
	private skillsCache: Skill[] | null = null;
	private skillsCacheKey = "";
	/**
	 * Bumped every time the skills on disk change (a save_to_skill write, or an
	 * IPC import/delete). Each cached Agent records the revision it was built
	 * against; when a new message arrives on an idle session whose revision is
	 * stale, the session is rebuilt so the new skill enters the system prompt —
	 * without aborting any other in-flight turn.
	 */
	private skillsRevision = 0;
	/** Bumped when a memory entry is written — sessions rebuild so the always-on memory index stays fresh. */
	private memoryRevision = 0;
	/** Conversation-side updater operations; absent outside packaged Electron. */
	private updates?: UpdateOperations;
	/** Per-conversation file-sender for the turn in flight (set/cleared in send()). */
	private readonly turnSendFile = new Map<string, FileSender>();
	/** Per-conversation inline-image sender for the turn in flight (send_image tool). */
	private readonly turnSendImage = new Map<string, ImageSender>();
	/** Verified IM actor + raw text for the turn in flight (admin/identity tools). */
	private readonly turnActor = new Map<string, InboundActor & { text: string }>();
	/** Verified person/conversation memory scope for the live turn (search filter). */
	private readonly turnMemoryContext = new Map<string, { personOwner?: string; conversationOwner?: string }>();
	/** Original requester text per in-flight turn — the payload a pending admin
	 * authorization replays. Set in send(), cleared in its finally. */
	private readonly turnUserMessage = new Map<string, string>();
	/** Narration-guard snapshots (review 94189d6f P3): turn-scoped context
	 * captured at turn start, re-registered for the guard's continuation, and
	 * dropped with it. Never consulted outside the guard. */
	private readonly turnActorsSaved = new Map<string, (InboundActor & { text: string }) | undefined>();
	private readonly turnMemorySaved = new Map<string, { personOwner?: string; conversationOwner?: string } | undefined>();
	private readonly turnSendFileSaved = new Map<string, FileSender | undefined>();
	private readonly turnSendImageSaved = new Map<string, ImageSender | undefined>();
	/** One-shot admin delegation: pending 「确认授权」 requests per conversation. */
	private readonly authorizations = new AuthorizationStore();
	/** Last observed sign of life per conversation's current turn (LLM stream
	 * events, tool calls). Feeds the stall watchdog: it measures SILENCE, not
	 * total turn time, so long-but-live tasks are never killed. */
	private readonly turnActivity = new Map<string, number>();
	/** Per-conversation in-flight LLM request count + last call start — an
	 * in-flight request counts as life even before its first event arrives. */
	private readonly llmInFlight = new Map<string, number>();
	/** Tool-digest drafts buffered during the CURRENT work:<id> turn. Committed
	 * with the turn's request/reply rows (appendNext preserves call order as
	 * ledger order); cleared at turn start so an aborted commit-less turn can
	 * never leak drafts into the next one. */
	private readonly workToolDigests = new Map<string, ReturnType<typeof toolDigestDraft>[]>();
	private readonly lastLlmCallAt = new Map<string, number>();
	/** First stream event per in-flight request — a request that has produced
	 * ANY event is alive however slow; one that never will is the hung case. */
	private readonly llmFirstByteAt = new Map<string, number>();
	/** Progress watchdog state (see progress-watchdog.ts). Pure judgement, no I/O. */
	private readonly progress = new ProgressWatchdog();

	constructor(
		private readonly config: ConfigStore,
		private readonly history: HistoryStore,
		private readonly knowledge: KnowledgeService,
		private readonly browser: BrowserService,
		private readonly scheduler: SchedulerService,
		private readonly documents: DocumentService,
		private readonly filesystem: FileSystemService,
		private readonly reportService: ReportService,
		private readonly downloadService: DownloadService,
		private readonly paths: { builtinSkillsDir: string; userSkillsDir: string; shellAuditLogPath?: string; proposalsDir?: string; userDataDir?: string; runObserver?: RunObserver; parameterFiles?: import("./improvement/parameter-files.js").RunParameterFiles; catalogPresentation?: ReturnType<typeof import("./improvement/catalog-adapter.js").createCatalogImprovementHook>; processObservation?: ReturnType<typeof import("./improvement/process-observation-adapter.js").createProcessObservationHook>; spreadsheetSummary?: ReturnType<typeof import("./improvement/spreadsheet-adapter.js").createSpreadsheetImprovementHook>; improvementStatus?: () => unknown; improvementRollback?: (issueId: string) => { ok: boolean; reason?: string } },
		options: EngineOptions = {},
	) {
		this.opts = { timeoutMs: options.timeoutMs ?? 0, streamFn: options.streamFn, retrySleepFn: options.retrySleepFn, kernel: options.kernel ?? "legacy", contextStore: options.contextStore };
		this.workerTaskSource = options.workerTaskSource;
		this.resolveOriginConversation = options.resolveOriginConversation;
		this.workerTaskDetail = options.workerTaskDetail;
		// Configured thresholds MUST reach the watchdog, otherwise every knob in
		// Settings is dead code and the defaults silently win.
		const pwCfg = this.config.all().general.progressWatchdog;
		if (pwCfg) {
			this.progress.configure({
				stallWindowMs: pwCfg.stallWindowMs,
				windowSize: pwCfg.windowSize,
				softStopAfterWindows: pwCfg.softStopAfterWindows,
				// Count-based thresholds (2026-11-06): undefined keeps the default.
				identicalWarnAfter: pwCfg.identicalWarnAfter,
				identicalHaltAfter: pwCfg.identicalHaltAfter,
				maxCyclePeriod: pwCfg.maxCyclePeriod,
			});
		}
		this.credentialStore = options.credentialStore ?? new FileCredentialStore();
		this.models = createModels({ credentials: this.credentialStore });
		for (const provider of builtinProviders()) this.models.setProvider(provider);
		this.syncProviderCredentials();
		this.skillLoader = new SkillLoader(paths.builtinSkillsDir, paths.userSkillsDir);
		this.skillWriter = new SkillWriter(this.skillLoader, paths.userSkillsDir);
		this.mcpManager = createMcpManager();
		void this.refreshMcp();
	}

	/** MCP connector: refresh tool caches from capabilities.mcp. When the tool
	 * surface actually changed, mark config changed so live sessions rebuild
	 * with the new tools (the manager consolidates concurrent refreshes and
	 * only reports a change when the tool names moved). */
	private async refreshMcp(): Promise<void> {
		try {
			const { changed, report } = await this.mcpManager.refresh(this.config);
			if (changed) {
				console.log(`[engine] mcp tools changed: ${report.map((r) => `${r.name}=${r.ok ? r.tools : `err:${r.error ?? "?"}`}`).join(", ")}`);
				// Durable kernel: the registry's `ve-mcp` extension is replaced in
				// place and republished, and every conversation re-resolves its agent
				// from the CURRENT snapshot — so the model sees the new tools on its
				// next turn WITHOUT a host reopen. markConfigChanged alone only
				// rebuilds legacy AgentSessions, which is why durable sessions kept
				// reporting "no such tool" until restart (field incident 2026-11-03).
				this.durableRuntime?.setMcpTools(this.mcpToolsFor("default"));
				this.markConfigChanged();
			}
		} catch (err) {
			console.warn("[engine] mcp refresh failed:", err instanceof Error ? err.message : err);
		}
	}

	/**
	 * Run telemetry (turn/tool outcomes). Optional so the engine still works in
	 * headless tests and one-off scripts; every write is best-effort and must
	 * never affect a turn's outcome.
	 */
	private telemetry?: TelemetryStore;
	setTelemetryStore(store: TelemetryStore): void { this.telemetry = store; }

	/** MCP connector (external servers' tools bridged as native tools). */
	private mcpManager!: McpManager;

	/** Re-read capabilities.mcp and reconnect (called after a settings save so a
	 * newly added server is live without an app restart). Marked changed only
	 * when the tool surface moved, so an unrelated save is a cheap no-op. */
	/**
	 * Connect MCP and report whether every configured server ended up with tools.
	 *
	 * A single attempt is not enough at startup: an HTTP/stdio MCP server that is
	 * still booting (field 2026-11-03: the agent starts ~10s before the server it
	 * must talk to) fails once and then stays invisible for the whole process
	 * lifetime. Retry with a bounded exponential backoff, and stop as soon as a
	 * pass succeeds — the retry budget exists only to cover that startup race.
	 */
	/**
	 * Variant used at STARTUP: one bounded attempt, then hand the rest to the
	 * background. Opening the durable host waits on this, and the connect timeout
	 * is the server's own `timeoutSec` (default 60s) — a full retry ladder here
	 * would stall app startup by minutes when a configured server is down.
	 *
	 * The first snapshot must already contain the MCP tools (the registry freezes
	 * at open), but the LAGGING server is handled by the background retry, whose
	 * success calls the same live `setMcpTools` path.
	 */
	async refreshMcpToolsForStartup(startupBudgetMs = 8_000): Promise<{ ok: boolean; servers: number; connected: number }> {
		const configured = this.configuredMcpServerCount();
		if (configured === 0) {
			await this.refreshMcp();
			return { ok: true, servers: 0, connected: 0 };
		}
		const raced = await Promise.race([
			this.refreshMcpWithReport(),
			this.unrefSleep(startupBudgetMs).then(() => null),
		]);
		const first = raced ?? { servers: configured, connected: 0 };
		if (first.servers === 0 || first.connected >= first.servers) {
			return { ok: true, servers: first.servers, connected: first.connected };
		}
		// Not everything connected inside the startup budget: finish in the
		// background so startup proceeds, and apply the surface live when it lands.
		void this.finishMcpConnectInBackground();
		return { ok: false, servers: first.servers, connected: first.connected };
	}

	/** Number of enabled MCP servers in the current config (0 when MCP is off). */
	private configuredMcpServerCount(): number {
		const mcp = this.config.all().capabilities?.mcp;
		if (mcp?.enabled !== true) return 0;
		return normalizeMcpServers(mcp.servers, process.env).servers.filter((s) => s.enabled !== false).length;
	}

	/** Keep retrying the MCP connect in the background (bounded), applying live. */
	private async finishMcpConnectInBackground(): Promise<void> {
		for (const delay of [2_000, 5_000, 10_000, 30_000, 60_000]) {
			await this.unrefSleep(delay);
			// App is quitting: do not touch the manager (it would reconnect a
			// transport during shutdown and reset its `disposed` flag).
			if (this.shuttingDown) return;
			const last = await this.refreshMcpWithReport();
			if (last.servers === 0 || last.connected >= last.servers) {
				console.log(`[engine] mcp connected after background retry: ${last.connected}/${last.servers}`);
				return;
			}
		}
		console.warn("[engine] mcp still not fully connected after background retries");
	}

	async refreshMcpTools(): Promise<{ ok: boolean; servers: number; connected: number }> {
		const configured = this.config.all().capabilities?.mcp?.enabled === true
			? normalizeMcpServers(this.config.all().capabilities?.mcp?.servers, process.env).servers.filter((s) => s.enabled !== false).length
			: 0;
		if (configured === 0) {
			await this.refreshMcp();
			return { ok: true, servers: 0, connected: 0 };
		}
		// 0 → 2s → 5s → 10s: covers a server that boots after the agent. Stops at
		// the first fully-connected pass, so a healthy setup pays nothing extra.
		// 0 → 2s → 5s → 10s: covers a server that boots after the agent. Stops at
		// the first fully-connected pass, so a healthy setup pays nothing extra.
		// The waits are unref'd: startup must never be held open by a retry sleep
		// (a quit during the window would otherwise wait out the timer).
		const delays = [0, 2_000, 5_000, 10_000];
		let last = await this.refreshMcpWithReport();
		for (const delay of delays.slice(1)) {
			if (last.servers === 0 || last.connected >= last.servers) break;
			await this.unrefSleep(delay);
			last = await this.refreshMcpWithReport();
		}
		const ok = last.servers === 0 || last.connected >= last.servers;
		if (!ok) console.warn(`[engine] mcp connect incomplete after retries: ${last.connected}/${last.servers}`);
		return { ok, servers: last.servers, connected: last.connected };
	}

	/** Sleep that cannot hold the process open (a quit must not wait for a retry). */
	private async unrefSleep(ms: number): Promise<void> {
		await new Promise<void>((resolve) => {
			const timer = setTimeout(resolve, ms);
			timer.unref?.();
		});
	}

	/** One refresh, returning how many configured servers ended up with tools.
	 *  MUST go through refreshMcp (not mcpManager.refresh directly): a successful
	 *  connect that never publishes to the durable registry leaves the tools
	 *  invisible — the exact bug this file fixes, re-created one layer up. */
	private async refreshMcpWithReport(): Promise<{ servers: number; connected: number }> {
		try {
			const { report } = await this.mcpManager.refresh(this.config);
			const serverRows = report.filter((r) => r.name !== "(配置)");
			const servers = Math.max(serverRows.length, 0);
			const connected = serverRows.filter((r) => r.ok).length;
			// Publish the CURRENT surface — refresh only reports success; the tools
			// (and their names) are read from the manager afterwards.
			this.durableRuntime?.setMcpTools(this.mcpToolsFor("default"));
			return { servers, connected };
		} catch {
			return { servers: 1, connected: 0 };
		}
	}

	/** Set when shutdown starts, so background MCP retries stop touching the
	 *  manager (a retry during quit would reconnect a transport and clear the
	 *  manager's `disposed` flag). */
	private shuttingDown = false;

	/** Close every MCP connection (stdio transports own child processes). */
	async disposeMcp(): Promise<void> {
		this.shuttingDown = true;
		// ACP client-provided servers are session-scoped connectors of their own;
		// a quit must close them too or their transports outlive the process's
		// intent (they are never in mcpManager's cache). The two teardowns run in
		// PARALLEL, not serially: an ACP dispose can wait on an in-flight refresh
		// (bounded, but up to the per-server handshake timeout), and serializing
		// it ahead of the user's own MCP manager meant a hanging client server
		// could starve the user's healthy servers out of the quit's ~3s teardown
		// window entirely (astra review F3).
		await Promise.allSettled([this.acpMcp.disposeAll(), this.mcpManager.dispose()]);
	}

	/**
	 * Client-provided MCP servers for ONE ACP conversation (Synapse's team KB).
	 *
	 * Session-scoped by construction: a dedicated connector per conversation,
	 * never persisted into capabilities.mcp. After the surface moves we republish
	 * it exactly like a config-driven refresh does, so the durable kernel's
	 * `ve-mcp` extension picks the new tools up live (field incident 2026-11-03:
	 * a surface baked at open time stays invisible for the process lifetime).
	 */
	private readonly acpMcp = new AcpSessionMcp({
		// The idle sweep releases sessions OUTSIDE attach/release, so the durable
		// surface must be republished from here or the swept session's tools
		// linger on the model's surface until the next attach (astra review F8).
		onSurfaceChange: () => this.publishMcpSurface(),
	});

	async attachAcpMcp(conversationId: string, rawServers: unknown): Promise<AcpMcpAttachReport> {
		const report = await this.acpMcp.attach(conversationId, rawServers);
		this.publishMcpSurface();
		return report;
	}

	/** Release one ACP session's client MCP connections (session teardown). */
	async releaseAcpMcp(conversationId: string): Promise<void> {
		await this.acpMcp.release(conversationId);
		this.publishMcpSurface();
	}

	/** Republish the MCP tool surface to the durable registry + live sessions. */
	private publishMcpSurface(): void {
		try {
			this.durableRuntime?.setMcpTools(this.mcpToolsFor("default"));
			this.markConfigChanged();
		} catch (err) {
			console.warn("[engine] acp mcp surface publish failed:", err instanceof Error ? err.message : err);
		}
	}
	/** Work items (autonomous work phase 2). Set by main after construction; absent → work tools off. */
	workItems?: WorkItemStore;
	/** Main-process bridge for work items: fire a window now / push to a conversation. */
	workBridge?: { fireItem: (id: string) => boolean; push: (conversationId: string, text: string) => Promise<{ ok: boolean; error?: string }> };
	/** Router/Worker INFRASTRUCTURE bridge (user ruling 2026-11-07: Router/Worker
	 * is foundational, NOT part of the task system). Injected by main.ts; the
	 * IM manager's dispatch path uses it instead of creating work items. */
	workerBridge?: {
		spawn(spec: { instruction: string; sourceConversation: string; createdBy: string; maxMinutes?: number }): unknown;
		inject(sourceConversation: string, message: string, senderId: string): Promise<boolean>;
		cancelForEscape(sourceConversation: string, senderId: string, note: string): string | undefined;
		/** Remaining keep-alive window in ms (0 = cold/disabled) — the IM settle
		 * sweep defers background-process cleanup while this is positive. */
		keepAliveRemainingMs?(conversationId: string): number;
		/** Resolve a scratch worker session to the chat that requested it. */
		sourceForConversation?(conversationId: string): string | undefined;
	};

	/** Shared by automatic + manual mining; cursors live durably in HistoryStore. */
	private miningInFlight = false;

	/**
	 * Per-session rules override, used ONLY by the prompt lab's evaluation runs.
	 * Deliberately not a config write: a candidate must never be served to a real
	 * chat, and a crash mid-evaluation must not leave an experiment applied.
	 */
	private readonly promptOverrides = new Map<string, string>();

	/** Prompt lab (evaluation cases / variants / history for prompt.rules). */
	private promptLab?: PromptLab;
	setPromptLab(lab: PromptLab): void {
		// Zombie-scan note: call this BEFORE the first session is created
		// (main.ts does it at startup). We do not bump session revisions here —
		// a late call would leave already-cached sessions without prompt_lab
		// until the next skills/memory/model revision rebuild.
		this.promptLab = lab;
	}

	/** Improvement-proposal store (written by propose_improvement). */
	private proposals?: ProposalStore;
	setProposalStore(store: ProposalStore): void { this.proposals = store; }

	/** turnId per conversation for the in-flight turn, so tool events can link. */
	private readonly turnIds = new Map<string, string>();
	/** Abort reason noted mid-turn (watchdog / user stop) applied to the row. */
	private readonly turnAborts = new Map<string, string>();
	/** Conversation ids parked in a transient-retry backoff wait. isStreaming is
	 * false during the sleep, so busy/idle judgments (isIdle, abortAllTurns)
	 * must consult this set or the ≈5-minute retry ladder is invisible to
	 * install_now and the auto-updater (review M2). */
	private readonly retryWaits = new Set<string>();
	/** Conversations whose CURRENT turn ended on LENGTH_EMPTY_GIVE_UP consecutive
	 * length-truncated empty runs. Makes the deterministic reply read as a
	 * context-length problem (with /new guidance) instead of a service outage.
	 * Reset at the start of each user turn and consumed by the deterministic-reply
	 * block (a finally-time delete ran before that block and cleared the signal). */
	private readonly lengthEmptyGiveUps = new Set<string>();
	/** Legacy-kernel settle gate: evidence-round self-verification for
	 * autonomous/work turns that declare [[TASK_DONE]] (the engine-layer
	 * equivalent of the pi-session ve-settle-gate extension). */
	private readonly legacySettleGate = new LegacySettleGate();
	/** Tool calls made so far in the in-flight turn of each conversation. */
	private readonly turnToolCalls = new Map<string, number>();
	/** Cumulative tool iterations for this conversation since the last user
	 * message (Hermes iteration_budget, ported 2026-11-06). maxToolSteps caps a
	 * SINGLE turn; this caps a whole conversation's work so a model that keeps
	 * ending turns and starting new ones cannot spin forever. Reset on
	 * beginTurn (a new user message) — the budget is the USER's turn, not the
	 * process's lifetime. */
	private readonly conversationIterationsStore = new Map<string, number>();
	/** Test/observability accessor for the cumulative iteration budget. */
	get conversationIterations(): Map<string, number> { return this.conversationIterationsStore; }

	/** Sliding window for watchdog soft-stops; entries older than this stop
	 * counting, so an unrelated later window starts clean. */
	private static readonly RUNAWAY_WINDOW_MS = 30 * 60_000;
	private readonly runawayStops = new Map<string, { count: number; lastAt: number }>();

	/**
	 * Record a watchdog soft-stop (identical/cycle loop) for this conversation.
	 * Drives the WorkService postpone gate: a window whose turn the watchdog
	 * killed must not re-arm the next window by itself, or kill/re-arm spins
	 * forever (field 2026-11-06).
	 */
	noteRunawayStop(conversationId: string): void {
		const prev = this.runawayStops.get(conversationId);
		const now = Date.now();
		const count = prev && now - prev.lastAt <= EmployeeEngine.RUNAWAY_WINDOW_MS ? prev.count + 1 : 1;
		this.runawayStops.set(conversationId, { count, lastAt: now });
	}

	/**
	 * Forget this conversation's soft-stop history after a window that ENDED
	 * NORMALLY. Without this the counter only ever grows: a task that runs fine
	 * for a week and is caught by one transient loop would be demoted by the
	 * postpone gate forever, and the second-strike escalation copy ("已连续 N 次
	 * 掐断") would quote a number from days ago. The gate asks "is this window
	 * still the same spin?", which is a CONSECUTIVE-run question.
	 */
	clearRunawayStops(conversationId: string): void {
		this.runawayStops.delete(conversationId);
	}

	/** Consecutive watchdog soft-stops within the sliding window (0 when the
	 * window expired). Read by the WorkService postpone gate. */
	runawayCount(conversationId: string): number {
		const prev = this.runawayStops.get(conversationId);
		if (!prev) return 0;
		if (Date.now() - prev.lastAt > EmployeeEngine.RUNAWAY_WINDOW_MS) {
			this.runawayStops.delete(conversationId);
			return 0;
		}
		return prev.count;
	}

	/**
	 * Note why an in-flight turn was cut short, so its telemetry row says
	 * "aborted:watchdog" instead of looking like an ordinary empty reply. Called
	 * by the IM watchdog, /stop, and install_now; harmless when no turn is running.
	 */
	markTurnAbort(conversationId: string, reason: "watchdog" | "runaway" | "user" | "restart" | "install_now"): void {
		if (!this.turnIds.has(conversationId)) return;
		this.turnAborts.set(conversationId, reason);
	}

	/** Inject the platform updater after construction; new sessions see manage_update. */
	setUpdateOperations(updates: UpdateOperations | undefined): void {
		this.updates = updates;
	}

	/**
	 * Degrade the kernel to legacy after the durable host failed to open (main
	 * calls this from the openDurableRuntime catch). The engine was CONSTRUCTED
	 * with kernel:"durable"; without this, every send() throws "refusing to
	 * replay through legacy" and the bot goes dark until the storage problem is
	 * fixed. "durable" is opt-in since the 2026-11-09 single-kernel ruling
	 * (docs/design/router-worker-core.md), so an environment that cannot open the
	 * durable storage (permissions, another instance) must fall back to a working
	 * legacy pipeline, not a dead bot.
	 */
	degradeToLegacyKernel(reason: string): void {
		if (this.opts.kernel !== "durable") return;
		this.opts.kernel = "legacy";
		console.warn("[engine] kernel degraded to legacy: " + reason);
	}

	private durableRuntime?: DurableRuntime;

	async openDurableRuntime(userDataDir: string, onRecovered: (id: string, result: SendResult, occurrenceId: string) => Promise<void>): Promise<DurableRuntime> {
		this.durableRuntime = await DurableRuntime.open({
			userDataDir, history: this.history,
			session: (id) => this.getOrCreateSession(id),
			tools: (id) => this.buildToolSetFor(id),
			turnInput: (id, text, ctx) => this.buildTurnInputFor(id, text, ctx as { actor?: import("../im/types.js").InboundActor } | undefined),
			mcpTools: (id) => this.mcpToolsFor(id),
			stream: (id, options, messages) => {
				const { supplier, modelId } = this.resolveForConversation(id);
				const model = this.resolveModel(supplier, modelId);
				// The durable kernel drives the harness pipeline, so the
				// Agent's own thinkingLevel never reaches the request here (Copilot
				// review 2026-11-02). Apply the per-model declared level explicitly —
				// otherwise a configured low/high changed only the side pass and the
				// main turn silently kept whatever the harness defaults to.
				// Declared "off" maps to undefined — the SAME stripping the legacy
				// path does (pi-agent-core agent-loop drops "off"; generateSummary
				// too). undefined is what makes pi-ai emit each provider's real
				// disable shape (anthropic thinkingEnabled:false / qwen
				// enable_thinking:false); a literal "off" is TRUTHY and on
				// anthropic-messages models FORCES thinking on (adaptive models
				// default to effort "high", non-adaptive produce max_tokens:null —
				// review round 4, probed). Absent declaration = harness default.
				const declared = supplier.modelThinkingLevel?.[modelId];
				const reasoning = declared !== undefined && declared !== "off"
					? (declared as ThinkingLevel)
					: undefined;
				return this.makeStreamFn(id)(model, normalizeContext({ messages }), {
					...options, reasoning, sessionId: id, apiKey: this.apiKeyFor(supplier),
				});
			},
			prepareHistory: async agent => {
				const id = agent.sessionId ?? "default";
				agent.state.messages = this.rehydrateContextView(id);
				await this.compactWithLife(agent);
			},
			withActor: async (id, ctx, text, run) => {
				if (ctx.actor) this.turnActor.set(id, { ...ctx.actor, text });
				else this.turnActor.delete(id);
				this.turnMemoryContext.set(id, deriveMemoryContext(ctx.actor, id));
				if (ctx.sendFile) this.turnSendFile.set(id, ctx.sendFile);
				if (ctx.sendImage) this.turnSendImage.set(id, ctx.sendImage);
				try { return await run(); } finally {
					this.turnActor.delete(id); this.turnMemoryContext.delete(id);
					this.turnSendFile.delete(id); this.turnSendImage.delete(id);
				}
			}, onRecovered,
			// Progress-window lifecycle belongs to the EXECUTION, not the call:
			// `send` is admission (queued behind the running turn), `execute` is
			// when work actually starts.
			onTurnStart: (id) => this.progress.beginTurn(id),
			onTurnEnd: (id) => this.progress.endTurn(id),
			// Durable turns return through durableRuntime.send, never reaching the
			// legacy send() tail — wire the same post-turn sedimentation here so the
			// default kernel gets the same auto-memory behaviour. The hook reuses the
			// exact gating (error/deterministic/work, config, capability) and the same
			// per-conversation serialization chain as the legacy path.
			onTurnSettled: (id, settledCtx, result, _startedAt, userText) =>
				this.autoSedimentTurn({
					conversationId: id,
					actor: settledCtx?.actor,
					hardError: result.error,
					deterministic: result.deterministic ?? false,
					userText,
				}),
		});
		return this.durableRuntime;
	}

	private computer?: ComputerService;
	setComputerService(computer: ComputerService): void { this.computer = computer; }

	/** Path of the packaged playwright CLI (browser-kernel installs from chat). */
	private playwrightCliPath: () => string = () => "";

	setPlaywrightCliPath(cliPath: string): void {
		const value = cliPath;
		this.playwrightCliPath = () => value;
	}

	/** Running application version exposed to deterministic IM commands. */
	appVersion(): string {
		return this.updates?.getStatus().currentVersion ?? "unknown";
	}

	/** List loaded skills (for the management UI), annotated with enabled state. */
	async listSkills() {
		const { skills, info } = await this.skillLoader.list();
		const disabled = new Set(this.config.all().skills?.disabled ?? []);
		return {
			skills,
			info: info.map((i) => ({ ...i, enabled: !disabled.has(i.name) })),
		};
	}

	/**
	 * Reload skills, then drop every cached Agent session so the next inbound
	 * message rebuilds it with fresh config (prompt + tools + skills). This is
	 * the fix for the old "refreshSkills() then invalidate() wiped the cache"
	 * bug, and it also makes skill/config changes take effect on existing IM &
	 * scheduled conversations (each run calls getOrCreateSession, which rebuilds).
	 * Conversation history is persisted in the DB and rehydrated, so no dialogue
	 * is lost — only transient Agent state resets.
	 */
	async invalidate(): Promise<void> {
		await this.computer?.syncConfig();
		await this.refreshSkills();
		for (const [, agent] of this.sessions) {
			try {
				agent.abort();
			} catch {
				/* session may already be gone */
			}
		}
		for (const [, host] of this.hosts) {
			try {
				void host.session.dispose();
			} catch {
				/* host may already be disposed */
			}
		}
		this.sessions.clear();
		this.hosts.clear();
		this.hostByAgent.clear();
		this.skillsCacheKey = "";
	}

	/**
	 * Update the per-LLM-request timeout at runtime (ms). 0 = no override, i.e.
	 * fall back to the provider SDK default. Read live by streamFn, so it takes
	 * effect on the next LLM call without rebuilding sessions.
	 */
	setRequestTimeoutMs(ms: number): void {
		this.opts.timeoutMs = ms > 0 ? Math.floor(ms) : 0;
	}

	get modelId(): string {
		const c = this.config.all();
		return c.model.defaultModelId || this.availableModels()[0]?.modelId || "unknown";
	}

	/** `agent.subscribe` is live only on the legacy kernel; durable reports its
	 * process events through `SendCtx.onProcessEvent` instead. */
	get streamsProcessEvents(): boolean {
		return this.opts.kernel !== "durable";
	}

	/**
	 * Per-conversation streamFn: the IM session's Agent gets one bound to its
	 * conversation so model interaction (call start + in-flight) can be credited
	 * to the right stall-watchdog clock. Field rule 2026-09-18: a model request
	 * in flight IS progress — long-context requests can stay silent (slow
	 * time-to-first-token through a relay) far past the watchdog threshold while
	 * perfectly alive. Bounded by the per-request timeout, so a truly hung
	 * request still self-terminates and unblocks the queue.
	 */
	private makeStreamFn(conversationId: string): StreamFn {
		return async (model, context, options) => {
			this.llmInFlight.set(conversationId, (this.llmInFlight.get(conversationId) ?? 0) + 1);
			this.lastLlmCallAt.set(conversationId, Date.now());
			this.llmFirstByteAt.delete(conversationId);
			this.touchActivity(conversationId);
			// The in-flight credit is released when the stream is SETTLED, not when
			// the stream object exists. pi-ai's streamSimple resolves SYNCHRONOUSLY
			// and performs the HTTP request inside its own async IIFE, so a
			// `finally` around this call released the credit before a single byte
			// had been requested: llmInFlight stayed 0 for the whole (possibly
			// infinite) wait and the hung-request cap was structurally inert
			// (independent review, P0). `release` is idempotent; one of the paths
			// below always runs exactly once.
			let released = false;
			const release = (): void => {
				if (released) return;
				released = true;
				this.llmInFlight.set(conversationId, Math.max(0, (this.llmInFlight.get(conversationId) ?? 1) - 1));
				this.touchActivity(conversationId);
			};
			try {
				const response = await this.rawStreamFn(model, context, options);
				// First-byte detector: the stall watchdog exempts an in-flight
				// request unconditionally (field 2026-09-18 — slow TTFT is alive),
				// which let a NEVER-responsive request hold the serial queue until
				// its own timeout (field 2026-11-03: two conversations blocked ~30
				// min each). The distinction is exactly this: a request that has
				// produced ANY event is alive; one with zero events after the hung
				// cap is dead regardless of what its timeout claims. The wrapper
				// records on the first iteration the consumer performs and
				// otherwise passes every call through.
				const rawIterator = (response as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator];
				if (typeof rawIterator !== "function") {
					// Not an async-iterable stream (test doubles, exotic providers): we
					// cannot observe its lifetime, so settle immediately — the
					// per-request timeout bounds that path, exactly as before.
					release();
					return response;
				}
				let primed = false;
				const originalIterator = (rawIterator as (...args: unknown[]) => AsyncIterator<unknown>).bind(response);
				// Structural assert: the wrapper delegates everything except asyncIterator.
				const wrapped = Object.create(response) as typeof response & { [Symbol.asyncIterator]: () => AsyncIterator<unknown>; };
				wrapped[Symbol.asyncIterator] = (() => {
					const iterator = originalIterator();
					const iteratorAny = iterator as AsyncIterator<unknown> & {
						return?: (v?: unknown) => Promise<IteratorResult<unknown>>;
						throw?: (e?: unknown) => Promise<IteratorResult<unknown>>;
					};
					return {
						next: async (...args: [] | [undefined]) => {
							// Passthrough: the wrapper only observes the first iteration.
							let step: IteratorResult<unknown>;
							try {
								step = (await iteratorAny.next(...args)) as IteratorResult<unknown>;
							} catch (error) {
								release();
								throw error;
							}
							// "First byte" means the FIRST NETWORK EVENT, not the local
							// `start`. pi-ai pushes `start` synchronously BEFORE the HTTP
							// request is made (openai-completions.js), so counting it would
							// mark a never-responsive request as alive on the very first
							// pull and disable the hung cap exactly when it is needed.
							// Any real event — text, thinking, tool call, done or error —
							// is proof of life; `start` is not.
							const eventType = (step.done ? undefined : (step.value as { type?: string } | undefined)?.type);
							if (!primed && (step.done || eventType !== "start")) {
								primed = true;
								this.llmFirstByteAt.set(conversationId, Date.now());
							}
							// Stream finished: the request is over, give the credit back.
							if (step.done) release();
							return step;
						},
						return: async (value?: unknown) => {
							// Consumer stopped early (abort, model switch, retry): the
							// request is over for us, so the credit must go back.
							try {
								return (await iteratorAny.return?.(value)) ?? { done: true as const, value: undefined };
							} finally {
								release();
							}
						},
						throw: (error?: unknown) => iteratorAny.throw?.(error),
						[Symbol.asyncIterator]() {
							return this;
						},
					};
				}) as typeof response[typeof Symbol.asyncIterator];
				return wrapped;
			} catch (error) {
				release();
				throw error;
			}
		};
	}

	private readonly rawStreamFn: StreamFn = async (model, context, options) => {
		// VE's AssistantMessage contract requires a full Usage on EVERY reply,
		// including restored/error records. pi-ai 1.5.2's request-sizing estimator
		// reads `.usage.totalTokens` on completed assistant messages without an
		// existence guard, so one usage-less completed reply used to brick every
		// subsequent request BEFORE it left for the gateway (field 2026-11-30:
		// three consecutive turns, ten retries each, zero HTTP requests). Normalize
		// request-locally (never mutate the live transcript); only MISSING records
		// are replaced, real usage is passed through by reference. Shape-tolerant:
		// the real agent-loop passes a Context, scriptable test doubles pass a bare
		// messages array (the double path must not start throwing — an error here
		// would walk the transient-retry ladder with real backoff sleeps).
		const outgoing = Array.isArray(context) ? (context as unknown as AgentMessage[]) : context.messages;
		let prepared = capBrowserScreenshotPayload(outgoing);
		if (prepared.some(message => message.role === "assistant" && !message.usage)) {
			prepared = prepared.map(message =>
				message.role === "assistant" && !message.usage ? { ...message, usage: { ...ZERO_USAGE } } : message);
		}
		if (prepared !== outgoing) {
			context = (Array.isArray(context) ? prepared : { ...context, messages: prepared }) as typeof context;
		}

		// Log the exact model id + endpoint each LLM call uses, so it's auditable
		// what name is actually sent upstream (vs. what a relay re-routes it to).
		const incomingTimeout = (options as { timeoutMs?: number }).timeoutMs;
		console.log(`[engine] llm call → model="${model.id}" @ ${model.baseUrl || "(provider default)"} | engine.timeoutMs=${this.opts.timeoutMs || "0(SDK default)"} incoming=${incomingTimeout ?? "∅"}`);
		const baseOpts = this.opts.timeoutMs ? { ...options, timeoutMs: this.opts.timeoutMs } : { ...options };

		// Abort-listener leak workaround: pi-ai forwards `options.signal` straight
		// into the Anthropic client, which registers an 'abort' listener per LLM call
		// and does not remove it after a normally-completed stream. The agent-loop
		// reuses ONE turn-level signal across every LLM step, so >10 tool-use rounds
		// otherwise trigger MaxListenersExceededWarning. Bridge the turn signal to a
		// fresh per-step signal and explicitly remove our bridge listener when this
		// stream settles (normal completion, provider error, or abort).
		const incomingSignal = (options as { signal?: AbortSignal }).signal;
		const step = incomingSignal ? new AbortController() : undefined;
		let cleanup = (): void => {};
		if (incomingSignal && step) {
			const relayAbort = () => step.abort(incomingSignal.reason);
			if (incomingSignal.aborted) {
				relayAbort();
			} else {
				incomingSignal.addEventListener("abort", relayAbort, { once: true });
				cleanup = () => incomingSignal.removeEventListener("abort", relayAbort);
			}
		}

		try {
			const opts = step ? { ...baseOpts, signal: step.signal } : baseOpts;
			const response = await (this.opts.streamFn
				? this.opts.streamFn(model, context, opts)
				: this.models.streamSimple(model, context, opts));
			// EventStream.result() settles on both `done` and `error`. Handle both
			// branches so cleanup itself can never become an unhandled rejection.
			void response.result().then(cleanup, cleanup);
			return response;
		} catch (err) {
			cleanup();
			throw err;
		}
	};

	private readonly modelInfoCache = new Map<string, RemoteModelInfo | null>();
	/** Bumped when a gateway answer lands, so sessions built with the fallback get rebuilt. */
	private modelInfoRevision = 0;

	private findSupplier(supplierId: string | null | undefined): Supplier | undefined {
		if (!supplierId) return undefined;
		return this.config.all().model.suppliers.find((supplier) => supplier.id === supplierId);
	}


	/**
	 * Per-call API key for an Agent. authProvider suppliers resolve auth INSIDE
	 * models.streamSimple from the stored credential (with locked OAuth
	 * refresh); an explicit key there would override the account, so this path
	 * always returns undefined.
	 */
	private apiKeyFor(supplier: Supplier): string | undefined {
		return supplier.authProvider ? undefined : supplier.apiKey || undefined;
	}

	/** Build a runnable Model from a supplier + model id (alias models supported). */
	private buildModel(supplier: Supplier, modelId: string): Model<Api> {
		// Account-login bypass: the supplier's models ARE pi-ai registry models of
		// the logged-in provider — they already carry provider/baseUrl/headers, and
		// streamSimple resolves auth + refreshes tokens automatically. No relay
		// cloning, and supplier.apiKey/baseUrl are irrelevant on this path.
		if (supplier.authProvider) {
			const registered = this.models.getModel(supplier.authProvider, modelId);
			if (!registered) {
				throw new Error(`模型 "${modelId}" 不可用：请先在账号登录中完成 ${supplier.authProvider} 登录或刷新模型列表`);
			}
			// supplier.baseUrl is deliberately IGNORED here (review H3): the
			// registry model's own baseUrl is the only place the OAuth access
			// token may be sent. A hand-edited/imported supplier.baseUrl must
			// never be able to redirect account credentials to another host —
			// model:test passes renderer drafts straight through and imports may
			// carry arbitrary baseUrl values, so this path defends itself.
			return this.withIdentity(registered, { ...supplier, baseUrl: "" }, modelId);
		}
		const preferredApi = supplier.apiType === "openai" ? "openai-completions" : "anthropic-messages";
		// For openai we prefer a completions-api provider (groq/openrouter/...) since
		// relays overwhelmingly speak chat/completions, whereas the built-in "openai"
		// provider only wires the responses API. Fall back to any model of the primary
		// provider if no completions model exists.
		const order = this.providerSearchOrder(supplier.apiType);
		let firstAny: Model<Api> | undefined;
		for (const providerId of order) {
			const models = (this.models.getProvider(providerId)?.getModels() ?? []) as Model<Api>[];
			const match = models.find((m) => m.api === preferredApi);
			if (match) return this.withIdentity(match, supplier, modelId);
			firstAny ??= models[0];
		}
		if (!firstAny) throw new Error(`No base model for apiType "${supplier.apiType}"`);
		return this.withIdentity(firstAny, supplier, modelId);
	}

	private withIdentity(base: Model<Api>, supplier: Supplier, modelId: string): Model<Api> {
		const baseUrl = supplier.baseUrl.trim();
		// Image-input capability: explicit per-model override, else inherit the
		// base registry model's capability.
		const override = supplier.modelImage?.[modelId];
		const wantImage = override === undefined ? base.input.includes("image") : override;
		const input: ("text" | "image")[] = wantImage ? ["text", "image"] : ["text"];
		// Context window: relay/alias models must not inherit the base model's
		// window — a real 200k model behind a base 128k window gets its completion
		// budget clamped to 1 token once the transcript passes the fake limit.
		const ctxOverride = supplier.modelContextWindow?.[modelId];
		const contextWindow = typeof ctxOverride === "number" && ctxOverride > 0 ? Math.floor(ctxOverride) : base.contextWindow;
		// Max output tokens: same inherit-vs-override story (base caps can silently
		// truncate a relay model's long answers/reports). Relay models get an extra
		// default clamp: registries carry the TRUE upstream max (e.g. 131072), but a
		// gateway often fronts a model whose real output cap is far smaller, and an
		// oversized output reservation alone can blow the context window
		// (field 2026-09-23: litellm qwen — 73729 input + 131072 requested output
		// > 204800 → ContextWindowExceededError). 32K covers every report this app
		// generates; set an explicit per-model value (settings dialog or
		// manage_settings) to raise or lower it.
		const maxTokOverride = supplier.modelMaxTokens?.[modelId];
		const maxTokens =
			typeof maxTokOverride === "number" && maxTokOverride > 0
				? Math.floor(maxTokOverride)
				: baseUrl
					? Math.min(base.maxTokens ?? RELAY_DEFAULT_MAX_OUTPUT, RELAY_DEFAULT_MAX_OUTPUT)
					: base.maxTokens;
		// Session affinity default-ON (user ruling 2026-10-13): the same conversation
		// sticks to the same upstream backend, so the gateway's prompt cache actually
		// hits. pi-ai only auto-enables it for OpenRouter endpoints — VE gateways
		// (LiteLLM, relays) would never send the header, so set it explicitly on every
		// model. Header choice stays with pi-ai's auto-detection (openrouter hosts →
		// x-session-id; openai-protocol → session_id/x-client-request-id/
		// x-session-affinity; anthropic → x-session-affinity). Kill switch:
		// model.sessionAffinity=false via manage_settings.
		const affinity = this.config.all().model.sessionAffinity !== false;
		const compat = { ...(base.compat as object), sendSessionAffinityHeaders: affinity };
		// Thinking declaration (field 2026-11-02; semantics per review rounds 2+3):
		// for RELAY suppliers the borrowed base capability describes a different
		// upstream, so the declaration supplies it; for account-login suppliers the
		// registry capability is authoritative and the declaration only sets the
		// requested level (agent.state.thinkingLevel / durable bridge options).
		const isRelay = !supplier.authProvider && baseUrl.length > 0;
		const cap = applyThinkingDeclaration(base, supplier.modelThinkingLevel?.[modelId], isRelay);
		return { ...base, id: modelId, name: modelId, input, contextWindow, reasoning: cap.reasoning, ...(cap.thinkingLevelMap ? { thinkingLevelMap: cap.thinkingLevelMap } : {}), ...(maxTokens !== undefined ? { maxTokens } : {}), ...(baseUrl ? { baseUrl } : {}), compat } as Model<Api>;
	}

	/**
	 * Final model resolution order for maxTokens (user ruling 2026-09-23):
	 * ① explicit per-model config override (withIdentity already applied it);
	 * ② the gateway's own model-info answer (cached, fetched once in background);
	 * ③ the static fallback (relay: min(registry, 32K); direct: registry value).
	 * Resolution is synchronous — a cold cache builds with ③ and the session is
	 * rebuilt once ② lands.
	 */
	private resolveModel(supplier: Supplier, modelId: string): Model<Api> {
		const base = this.buildModel(supplier, modelId);
		const override = supplier.modelMaxTokens?.[modelId];
		if (typeof override === "number" && override > 0) return base;
		const key = `${supplier.id}:${modelId}`;
		if (this.modelInfoCache.has(key)) {
			const ctxOverride = supplier.modelContextWindow?.[modelId];
			const hasCtxOverride = typeof ctxOverride === "number" && ctxOverride > 0;
			return this.withRemoteInfo(base, this.modelInfoCache.get(key) ?? null, hasCtxOverride, ctxOverride);
		}
		if (!supplier.authProvider && supplier.baseUrl.trim()) {
			void this.prefetchModelInfo(supplier, modelId, key);
		} else {
			// Direct provider / account-login supplier: no gateway to ask — cache
			// the miss so we never re-try. (An authProvider supplier's baseUrl is
			// ignored by design — review H3 — so it never seeds a prefetch either.)
			this.modelInfoCache.set(key, null);
		}
		return base;
	}

	/** Apply a gateway answer on top of the fallback-resolved model. */
	private withRemoteInfo(base: Model<Api>, info: RemoteModelInfo | null, hasCtxOverride = false, ctxOverride?: number): Model<Api> {
		const resolved = resolveEffectiveLimits({ contextWindow: base.contextWindow, maxTokens: base.maxTokens }, info, { hasCtxOverride, ctxOverride });
		if (resolved.contextWindow === base.contextWindow && resolved.maxTokens === base.maxTokens) return base;
		return { ...base, contextWindow: resolved.contextWindow, ...(resolved.maxTokens !== undefined ? { maxTokens: resolved.maxTokens } : {}) };
	}

	/** Fetch the gateway's model info once; cache the answer (or the miss). */
	private async prefetchModelInfo(supplier: Supplier, modelId: string, key: string): Promise<void> {
		if (this.modelInfoCache.has(key)) return;
		const info = await fetchModelInfo(supplier.baseUrl, modelId, supplier.apiKey || undefined).catch(() => null);
		this.modelInfoCache.set(key, info);
		if (info) {
			this.modelInfoRevision += 1;
			console.log(`[engine] model-info: ${modelId} maxOutput=${info.maxOutputTokens ?? "?"} (from ${supplier.id} gateway)`);
		}
	}

	/** Effective image-input capability for a configured model (override else base). For the settings UI. */
	effectiveImageCapability(supplierId: string, modelId: string): boolean {
		const supplier = this.findSupplier(supplierId);
		if (!supplier || !this.supplierHasModel(supplier, modelId)) return false;
		try {
			return this.buildModel(supplier, modelId).input.includes("image");
		} catch {
			return false;
		}
	}

	private providerSearchOrder(apiType: Supplier["apiType"]): string[] {
		return apiType === "openai"
			? ["groq", "openrouter", "deepseek", "xai", "together", "openai"]
			: ["anthropic"];
	}

	/** The per-model declared thinking level for the conversation's current model. */
	private declaredThinkingLevel(modelId: string, conversationId?: string): string | undefined {
		if (conversationId === undefined) return undefined;
		return this.resolveForConversation(conversationId).supplier.modelThinkingLevel?.[modelId];
	}

	/** Resolve (supplier, modelId) for a conversation: override or global default. */
	private resolveForConversation(
		conversationId: string,
	): { supplier: Supplier; modelId: string } {
		const override = this.history.getModelOverride(conversationId);
		const overrideSupplier = this.findSupplier(override?.supplierId);
		if (override && overrideSupplier?.enabled && this.supplierHasModel(overrideSupplier, override.modelId)) {
			return { supplier: overrideSupplier, modelId: override.modelId };
		}
		return this.resolveDefaultModel();
	}

	/** Resolve the global default model (used by non-conversation LLM calls like consolidation). */
	private resolveDefaultModel(): { supplier: Supplier; modelId: string } {
		const config = this.config.all();
		const defaultSupplier = this.findSupplier(config.model.defaultSupplierId);
		if (!defaultSupplier?.enabled || !this.supplierHasModel(defaultSupplier, config.model.defaultModelId)) {
			if (defaultSupplier?.authProvider) {
				// Account-login default went stale (model renamed upstream / login
				// missing) — mirror buildModel's actionable message, not the generic one.
				throw new Error(`默认模型不可用：请先在账号登录中完成 ${defaultSupplier.authProvider} 登录或刷新模型列表，或在 设置 → 自定义模型 顶部换一个默认模型。`);
			}
			throw new Error("No enabled model configured. Add or enable one in Settings → 模型服务.");
		}
		return { supplier: defaultSupplier, modelId: config.model.defaultModelId };
	}

	/**
	 * Automatic calls read durable per-source deltas; manual calls supply sinceTs
	 * (24h by default at the tool bridge), without changing automatic cursors.
	 * No shared digest, KB, or foreign task titles enter a source's model call.
	 */
	async mineRecentWork(opts: { maxProposals?: number; sinceTs?: number; sourceConversationId?: string; signal?: AbortSignal } = {}): Promise<{
		proposals: { title: string; goal: string; evidence: string; conditions: string; originConversation: string | null; id: string; delivered?: boolean; deliveryError?: string }[];
		scanned: number;
		error?: string;
	}> {
		if (!this.workItems) return { proposals: [], scanned: 0, error: "自主任务未启用" };
		if (this.miningInFlight) return { proposals: [], scanned: 0, error: "任务挖掘正在进行，请稍后再试" };
		this.miningInFlight = true;
		const created: Awaited<ReturnType<EmployeeEngine["mineRecentWork"]>>["proposals"] = [];
		const errors: string[] = [];
		let scanned = 0;
		try {
			const now = Date.now();
			const deadline = now + 180_000;
			const maxProposals = Number.isFinite(opts.maxProposals) ? Math.min(Math.max(Math.floor(opts.maxProposals!), 1), 5) : 3;
			const lookback = Number.isFinite(opts.sinceTs) ? opts.sinceTs! : now - 24 * 60 * 60_000;
			const manual = opts.sinceTs !== undefined;
			const conversations = this.history.listConversations()
				.filter((c) => inferConversationOrigin(c.id) === "im" && (!opts.sourceConversationId || opts.sourceConversationId === c.id))
				// Old sources with an unprocessed backlog must not starve behind busy chats.
				.sort((a, b) => (this.history.getMiningCursor(a.id)?.createdAt ?? lookback) - (this.history.getMiningCursor(b.id)?.createdAt ?? lookback));
			for (const c of conversations) {
				if (created.length >= maxProposals) break;
				if (opts.signal?.aborted || Date.now() >= deadline) {
					errors.push("挖掘已取消或达到本次 3 分钟时限；未扫描来源下次重试");
					break;
				}
				const cursor = (!manual && this.history.getMiningCursor(c.id)) || { createdAt: lookback, rowid: 0 };
				const rows = this.history.listMiningMessages(c.id, cursor, now, 25);
				if (!rows.length) continue;
				if (scanned >= 12) break;
				// Persist the initial baseline too: repeated failures over >24h must
				// not slide the lookback forward and silently drop an unscanned page.
				if (!manual && !this.history.getMiningCursor(c.id)) this.history.setMiningCursor(c.id, cursor);
				scanned += 1;
				try {
					const source: ConversationDigest = {
						id: c.id, title: "", lines: [],
						messages: rows.filter((m) => m.role === "user" && m.content && !hasMiningSecrets(m.content))
							.map((m) => ({ id: m.id, content: m.content.slice(0, 1000) })),
					};
					// Dedup set = open items + RECENTLY REJECTED ones. A rejected
					// proposal must not be re-mined on the very next message — that
					// turns "dismiss" into a suggestion loop (review P2-1, and the
					// settings copy promises a rejection cooldown). It is not
					// forgotten though: past the cooldown the same signal CAN be
					// proposed again (dismissed ≠ never).
					const existingGoals = this.workItems.list()
						.filter((i) => {
							if (i.origin_conversation !== c.id) return false;
							if (i.status === "cancelled") return now - (i.updated_at || 0) < REJECTION_COOLDOWN_MS;
							return i.status !== "done";
						})
						.map((i) => i.goal);
					const mined = source.messages!.length ? parseMiningReply(await this.complete(
						MINING_SYSTEM,
						buildMiningPrompt([source], [], { maxConversations: 1, maxLinesPerConversation: 25 }),
						{ signal: opts.signal, timeoutMs: Math.max(1, Math.min(60_000, deadline - Date.now())) },
					), true) : [];
					for (const p of mined) {
						if (created.length >= maxProposals) break;
						if (!validateMiningProposal(p, source) || isDuplicateGoal(p.goal, existingGoals)) continue;
						const row = this.workItems.create({
							title: p.title, goal: p.goal, originConversation: c.id,
							originNote: `[${c.id} / ${p.evidenceMessageId}] ${p.evidence}`,
							// Mined proposal: approval gates its CONFIRM, not its label;
							// once approved it self-schedules like any autonomous task.
							origin: "mining", status: "proposed",
						});
						const proposal = { title: p.title, goal: p.goal, evidence: p.evidence, conditions: p.conditions, originConversation: c.id, id: row.id, delivered: false, deliveryError: "" };
						created.push(proposal); // Durable proposal survives even if delivery fails.
						existingGoals.push(p.goal);
						if (p.conditions) this.workItems.setField(row.id, "set_conditions", p.conditions);
						try {
							if (!this.workBridge) throw new Error("推送通道未连接");
							const message = `📋 **自主工作提案（尚未创建执行任务）**\nID：${row.id}\n标题：${p.title}\n\n目标：${p.goal}\n执行条件（提示约束，非硬时间锁）：${p.conditions || "未明确，执行前需核实"}\n依据：${p.evidence}\n来源：${c.id} / 消息 ${p.evidenceMessageId}\n\n管理员回复「确认创建 ${row.id}」或「确认创建 ${p.title}」后才开工。`;
							// Push APIs do not expose cancellation; report timeout as unconfirmed,
							// not delivered. The persisted item remains discoverable via list.
							let timer: ReturnType<typeof setTimeout> | undefined;
							try {
								const result = await Promise.race([
									this.workBridge.push(c.id, message),
									new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("推送超时，送达状态未知")), Math.max(1, Math.min(15_000, deadline - Date.now()))); }),
								]);
								if (!result.ok) throw new Error(result.error || "推送返回 ok:false");
								proposal.delivered = true;
							} finally { if (timer) clearTimeout(timer); }
						} catch (err) {
							proposal.deliveryError = (err as Error).message || String(err);
							errors.push(`提案 ${row.id} 已保存但未确认送达：${proposal.deliveryError}；可用 manage_work_items list 查询`);
							console.warn("[work] proposal delivery failed:", row.id, proposal.deliveryError);
						}
					}
					if (!manual) {
						const last = rows[rows.length - 1];
						this.history.setMiningCursor(c.id, { createdAt: last.created_at, rowid: last.mining_rowid });
					}
				} catch (err) {
					errors.push(`来源 ${c.id} 挖掘失败（游标未推进）：${(err as Error).message || String(err)}`);
				}
			}
		} catch (err) {
			errors.push((err as Error).message || String(err));
		} finally {
			this.miningInFlight = false;
		}
		return { proposals: created, scanned, ...(errors.length ? { error: errors.join("\n") } : {}) };
	}

	/** Tool-free side channel. Optional cancellation leaves knowledge consolidation's call unchanged. */
	async complete(systemPrompt: string, userPrompt: string, opts: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<string> {
		const { supplier, modelId } = this.resolveDefaultModel();
		const agent = new Agent({
			initialState: { systemPrompt, model: this.buildModel(supplier, modelId), tools: [] },
			streamFn: this.rawStreamFn,
			getApiKey: () => this.apiKeyFor(supplier),
		});
		let reply = "";
		const unsubscribe = agent.subscribe((event: AgentEvent) => {
			if (event.type === "message_end" && (event.message as { role?: string }).role === "assistant") {
				reply += extractText(event.message);
			}
		});
		let timer: ReturnType<typeof setTimeout> | undefined;
		let onAbort: (() => void) | undefined;
		try {
			if (opts.signal?.aborted) throw new Error("Completion aborted");
			const cancelled = new Promise<never>((_, reject) => {
				onAbort = () => { agent.abort(); reject(new Error("Completion aborted")); };
				opts.signal?.addEventListener("abort", onAbort, { once: true });
				if (Number.isFinite(opts.timeoutMs) && opts.timeoutMs! > 0) {
					timer = setTimeout(() => { agent.abort(); reject(new Error("Completion timed out")); }, opts.timeoutMs);
				}
			});
			await Promise.race([agent.prompt(userPrompt), cancelled]);
			if (agent.state.errorMessage) throw new Error(loginGuidanceOf(agent.state.errorMessage) ?? agent.state.errorMessage);
			return reply.trim();
		} finally {
			if (timer) clearTimeout(timer);
			if (onAbort) opts.signal?.removeEventListener("abort", onAbort);
			unsubscribe();
			agent.abort();
		}
	}

	/**
	 * Record an inbound IM sender into the conversation's roster (the row's key
	 * comes from the platform-verified actor, never from message text). Best
	 * effort: a failed insert must never block the reply.
	 */
	recordConversationMember(conversationId: string, actor?: InboundActor): void {
		if (!actor?.senderId) return;
		try {
			this.history.recordMember(conversationId, actor.senderId, actor.senderName);
		} catch (err) {
			console.warn("[engine] recordConversationMember failed:", (err as Error).message);
		}
	}

	/** All supplier×model combos available for selection. */
	availableModels(): ModelOption[] {
		const c = this.config.all();
		return c.model.suppliers.filter((supplier) => supplier.enabled).flatMap((s) => {
			// authProvider (account-login) suppliers keep their models in the pi-ai
			// registry, not in the config models array — enumerate both so account
			// suppliers are selectable in the switcher and conversation dropdown.
			const ids = new Set(s.models);
			if (s.authProvider) {
				for (const m of (this.models.getProvider(s.authProvider)?.getModels() ?? []) as Model<Api>[]) ids.add(m.id);
			}
			return [...ids].map((m) => ({
				supplierId: s.id,
				supplierName: s.name,
				apiType: s.apiType,
				modelId: m,
				isDefault: s.id === c.model.defaultSupplierId && m === c.model.defaultModelId,
			}));
		});
	}

	/** Live agent for a conversation, created on first use with its chosen model. */
	getOrCreateSession(conversationId: string): Agent {
		const cached = this.sessions.get(conversationId);
		// If skills changed since this session was built AND it's idle, drop it so
		// the rebuild below picks up the new skill in the system prompt. We never
		// abort here: an in-flight turn (isStreaming true) is left to finish and
		// will be rebuilt on its next inbound message.
		if (cached) {
			const builtAt = (cached as Agent & { __skillsRevision?: number }).__skillsRevision ?? 0;
			if ((builtAt >= this.skillsRevision && builtAt >= this.memoryRevision && builtAt >= this.modelInfoRevision) || cached.state.isStreaming) return cached;
			// Drop the pi-session shell too (only reached when idle, so dispose is safe):
			// orphaning the old host here leaks an AgentSession across rebuilds.
			this.dropHost(conversationId);
			this.sessions.delete(conversationId);
		}

		const { supplier, modelId } = this.resolveForConversation(conversationId);
		const systemPrompt = buildSystemPrompt(this.promptPartsFor(conversationId));
		const model = this.resolveModel(supplier, modelId);
		// P1 WorkSession: a work:<id> session's opening transcript comes from the
		// CCL ledger (summary chain + recent verbatim window + tool digests) — NOT
		// the 40-line messages tail, whose rehydrate cap silently dropped every
		// tool trajectory across restarts/windows (design §6.3; IM/console keep
		// rehydrate until PR-4). Without a ledger (tests) → the legacy path.
		const workBundle = isWorkConversation(conversationId)
			? this.workSessionBundle(conversationId, systemPrompt, model)
			: undefined;
		const agent = new Agent({
			initialState: {
				systemPrompt,
				model,
				tools: this.buildToolSetFor(conversationId),
				// Main-turn thinking level follows the per-model declaration (single
				// source with the progress side pass); absent → off (old behavior).
				// Declared "off" is forwarded EXPLICITLY (provider disable param);
				// absent declaration keeps the historical default.
				thinkingLevel: (supplier.modelThinkingLevel?.[modelId] ?? "off") as ThinkingLevel,
				// Rebuild the transcript from persisted history so the conversation
				// keeps its context across app restarts (bounded tail, turn-aligned).
				// Work sessions build from the ledger bundle instead (above).
				// P0 2026-11-20: rebuild from the COMPACTION VIEW, not the raw table —
				// the checkpoint's summary leads and rows before the cut stay out, so
				// a restart can no longer re-inflate the transcript past the provider
				// wall (handoff-worker-context-20261109.md §三A/§三B).
				messages: workBundle ? workBundle.messages : this.rehydrateContextView(conversationId),
			},
			// Harness converter: renders compaction-summary (and other custom)
			// messages to the model — the Agent default would drop them.
			convertToLlm,
			sessionId: conversationId,
			streamFn: this.makeStreamFn(conversationId),
			getApiKey: () => this.apiKeyFor(supplier),
		});

		this.applyToolStepCap(agent);
		const revision = Math.max(this.skillsRevision, this.memoryRevision, this.modelInfoRevision);
		(agent as Agent & { __skillsRevision?: number }).__skillsRevision = revision;
		this.sessions.set(conversationId, agent);
		return agent;
	}

	/** CCL bundle for one work:<id> session (undefined without a ledger — tests
	 * and headless scripts keep the legacy rehydrate path). The budget is the
	 * ledger-only ceiling: usable window minus the system prompt and the
	 * non-ledger reserves the caller of compact must subtract (compact.ts's
	 * MEASUREMENT SCOPE note). */
	private workSessionBundle(conversationId: string, systemPrompt: string, model: Model<Api>): ContextBundle | undefined {
		const store = this.opts.contextStore;
		if (!store) return undefined;
		return buildBundle(store, {
			conversationId,
			systemPrompt,
			keepRecentTokens: DEFAULT_COMPACTION_SETTINGS.keepRecentTokens,
			budgetTokens: workLedgerBudgetTokens(systemPrompt, model.contextWindow || FALLBACK_CONTEXT_WINDOW, model.maxTokens),
		});
	}

	/**
	 * P1 WorkSession: ledger commit for one work:<id> turn — the request row
	 * (task identity after scaffold stripping), the turn's buffered tool digests
	 * in call order, the final reply — then the ledger's own compaction pass.
	 *
	 * Never throws: the ledger serves the NEXT window, and a write failure must
	 * not turn an already-delivered reply into an error.
	 */
	private async commitWorkTurn(conversationId: string, message: string, reply: string, agent: Agent, deterministic: boolean, narrationSuppressed = false, narrationNoted = false): Promise<void> {
		const store = this.opts.contextStore;
		if (!store) return;
		const digests = this.workToolDigests.get(conversationId) ?? [];
		this.workToolDigests.delete(conversationId);
		try {
			// Review 9b41e5ba P3-2: request/digests/reply is ONE turn — write it in
			// ONE transaction so a mid-turn failure cannot leave a half turn (a
			// request without its reply) replaying into every later window.
			const ts = Date.now();
			const records: Array<Omit<TurnRecord, "seq">> = [
				{ conversationId, kind: "request", text: workRequestText(message), ts },
				...digests,
			];
			// A deterministic failure template ("模型服务中断…") is not the task's
			// outcome — in the ledger it degrades to a delivery notice so later
			// windows never replay the boilerplate as the reply.
			if (reply.trim() && !deterministic && !narrationSuppressed && !narrationNoted) records.push({ conversationId, kind: "reply", text: reply, ts });
			else if (deterministic) records.push({ conversationId, kind: "delivery", text: "（本轮因模型服务中断未产出结果，任务未完成）", ts });
			else if (narrationSuppressed) records.push({ conversationId, kind: "delivery", text: "（本轮只产出过程叙述且未调用任何工具，已拦截未投递；任务未完成）", ts });
			else if (narrationNoted) records.push({ conversationId, kind: "delivery", text: "（本轮只产出过程叙述且未调用任何工具，已附通知放行；任务未完成）", ts });
			store.appendNextMany(conversationId, records);
		} catch (err) {
			console.warn("[engine] work ledger commit failed:", err instanceof Error ? err.message : err);
			return;
		}
		await this.compactWorkLedger(conversationId, agent);
	}

	/**
	 * Per-conversation serialization chain for post-turn sedimentation. Each turn
	 * snapshots its OWN transcript and actor synchronously, then its processing job
	 * is appended here so side LLM calls never overlap for one conversation while
	 * every turn — including ones finishing while another job runs — is still
	 * processed with its own verified identity. This replaces a naive in-flight
	 * guard, which dropped turns that finished during the 120s side call, and a
	 * time watermark, which could merge two different senders' facts in a group and
	 * misattribute their memory scope/owner.
	 */
	private sedimentChain = new Map<string, Promise<void>>();

	/**
	 * Post-turn auto-sedimentation (user ruling 2026-11-24): capture reusable facts
	 * a person shares in group / 1:1 chats even when the model forgot to call
	 * remember/save_to_knowledge. Fire-and-forget and fully best-effort:
	 *  - runs AFTER the reply is delivered and telemetry is recorded, so it can
	 *    never delay or break the answer;
	 *  - a tool-free side LLM call under the watchdog life signal;
	 *  - deterministic admission gate (secrets / short-lived / dedupe) before any
	 *    write;
	 *  - reuses the scoped-memory trust boundary: group→conversation (operator+),
	 *    1:1→person, console→profile; never widens an owner.
	 */
	/**
	 * Post-turn auto-sedimentation (user ruling 2026-11-24): persist what a
	 * PERSON said in chat VERBATIM. No LLM, no generalization, no value/short-
	 * lived judgement — the raw user text is stored as scoped memory; the only
	 * refusal is the project-wide secret red line. Fire-and-forget and fully
	 * best-effort, reusing the scoped-memory trust boundary (group→conversation
	 * for operator+, 1:1→person, console→profile; never widens an owner).
	 */
	private autoSedimentTurn(input: {
		conversationId: string;
		actor?: InboundActor;
		hardError?: string;
		deterministic: boolean;
		userText: string;
	}): void {
		const { conversationId, userText, actor } = input;
		// A person CORRECTING the agent mid-task (144 Nova login-account incident,
		// 2026-11-28) is teaching in chat even when the chat lives in a worker:/sched:
		// conversation — that message must sediment. Machine turns (task prompts,
		// autonomous retries) still never sediment: their "user text" is the machine's
		// own prompt, not a person's words. hardError/deterministic turns carry no
		// trustworthy new input either way.
		const isMachineConversation = isWorkConversation(conversationId) || conversationId.startsWith("sched:");
		// In machine conversations the turn's "user text" is the machine's own prompt
		// (task instructions may themselves contain 「账号不对就换备用」 and false-hit
		// the word list), so only a turn carried by a REAL verified sender counts —
		// scheduler-reattached creator identity (channel=scheduler) is the machine
		// speaking, not a person teaching. No actor → fail closed, skip.
		const realSender = actor != null && actor.channel !== "scheduler";
		const personCorrection = !isMachineConversation || (looksLikeCorrection(userText) && realSender);
		if (input.hardError || input.deterministic || !personCorrection) return;
		let cfg: AppConfig["kb"]["autoSediment"];
		try {
			cfg = this.config.all().kb.autoSediment;
		} catch {
			return;
		}
		if (cfg?.enabled === false) return;
		// Capability gate: a host without a full KnowledgeService (headless test
		// doubles, degraded wiring) cannot persist memory. Bail before queueing.
		const kb = this.knowledge as unknown as { saveRawUserMemory?: unknown };
		if (typeof kb.saveRawUserMemory !== "function") return;
		// Snapshot THIS turn's raw user text and identity SYNCHRONOUSLY. A group
		// serves many senders: passing the exact inbound string (not a time-window
		// query) means a queued job can never pick up another person's message, and
		// the actor captured here is the verified owner the fact is written under.
		if (!userText || !userText.trim()) return;

		// Serialize per conversation so writes stay ordered; each job keeps its own
		// snapshot, so a turn finishing while a job runs is queued, never dropped,
		// and can never be misattributed to the next turn's sender.
		const previous = this.sedimentChain.get(conversationId) ?? Promise.resolve();
		const job = previous
			.catch(() => {}) // a failed job must not break the chain
			.then(() => this.runSedimentJob(conversationId, userText, actor));
		// Drop the settled chain entry so the Map does not grow without bound.
		const prune = job
			.catch(() => {})
			.then(() => {
				if (this.sedimentChain.get(conversationId) === prune) this.sedimentChain.delete(conversationId);
			});
		this.sedimentChain.set(conversationId, prune);
	}

	/** One queued verbatim-sedimentation job: admit → resolve scope → write. Pure DB, no LLM. */
	private async runSedimentJob(conversationId: string, userText: string, actor?: InboundActor): Promise<void> {
		try {
			const admission = admitRawUserInput(userText);
			if (admission.reason === "empty") return;
			if (admission.reason === "secret") {
				console.warn("[sediment] skipped a user message containing a credential/secret — not stored");
				return;
			}
			const content = admission.content;

			const local = isLocalConversation(conversationId);
			const ctx = deriveMemoryContext(actor, conversationId);
			const role: Role = local
				? "admin"
				: actor?.channel === "widget"
					? (actor.verifiedRole && ["admin", "operator", "viewer"].includes(actor.verifiedRole) ? actor.verifiedRole : "viewer")
					: resolveRole(this.config, actor?.senderId);
			// Resolve the effective scope with the SAME downgrade rules as the
			// remember tool, so this backstop can never exceed the sender's rights.
			let scope: MemoryScope = "person";
			if (local) scope = "profile";
			else if (actor?.chatType === "group") {
				const operatorOrAbove = ROLE_RANK[role] >= ROLE_RANK.operator;
				if (ctx.conversationOwner && operatorOrAbove) scope = "conversation";
				else scope = "person"; // fail safe to personal, never widen
			}
			const owner = ownerForScope(scope, ctx);
			if (scope !== "profile" && !owner) return; // no verified actor → fail closed

			// Mechanical title from the user's own words — never a model summary. The
			// FULL verbatim text is always kept in content regardless of title length.
			const title = buildRawMemoryTitle(content);
			const result = this.knowledge.saveRawUserMemory({
				content,
				scope: scope === "profile" ? null : scope,
				owner,
				title,
				summary: title.slice(0, 120),
			});
			if (result.created) {
				console.warn(`[sediment] stored verbatim user message scope=${scope} conversation=${conversationId}`);
			}
		} catch (err) {
			console.warn("[sediment] verbatim sedimentation failed:", err instanceof Error ? err.message : err);
		}
	}

	/**
	 * Ledger compaction for a work:<id> partition: compactIfNeeded over the
	 * ledger rows with the SAME summarizer pipeline the transcript compaction
	 * uses (side-call registered as watchdog life, bounded by the engine's
	 * request timeout), then a single replaceHead transaction for the diff.
	 * Best-effort by construction — compactIfNeeded already returns the ledger
	 * untouched on a failed summary, and replaceHead rolls back atomically.
	 */
	private async compactWorkLedger(conversationId: string, agent: Agent): Promise<void> {
		const store = this.opts.contextStore;
		if (!store) return;
		try {
			const records = store.listTurns(conversationId);
			const model = agent.state.model;
			const budget = workLedgerBudgetTokens(agent.state.systemPrompt, model.contextWindow || FALLBACK_CONTEXT_WINDOW, model.maxTokens);
			const signal = this.beginSideLlmCall(conversationId);
			let outcome: LedgerCompact;
			try {
				outcome = await compactIfNeeded(records, {
					keepRecentTokens: DEFAULT_COMPACTION_SETTINGS.keepRecentTokens,
					budgetTokens: budget,
					conversationId,
					now: Date.now(),
					summarize: async (rows, previousSummary) =>
						generateSummary(
							recordsToMessages(rows),
							model,
							DEFAULT_COMPACTION_SETTINGS.reserveTokens,
							undefined,
							signal,
							undefined,
							previousSummary,
							undefined,
							this.rawStreamFn,
							undefined,
							SUMMARIZER_RETRY,
							conversationId,
						),
				});
			} finally {
				this.endSideLlmCall(conversationId);
			}
			if (!outcome.compacted) return;
			const { removeSeqs, insertRecords } = replaceHeadDiff(records, outcome.records);
			store.replaceHead(conversationId, removeSeqs, insertRecords);
		} catch (err) {
			console.warn("[engine] work ledger compaction failed:", err instanceof Error ? err.message : err);
		}
	}

	/**
	 * The pi-session shell for this conversation (kernel = "pi-session" only).
	 * Created lazily on the first send (creation awaits extension discovery, and
	 * the facade's getOrCreateSession must stay synchronous). The transcript
	 * lives on the Agent — the session shell adds the extension runtime and
	 * boundary events; a runtime failure falls back to legacy driving with a
	 * loud error rather than bricking the conversation (kernel migration doc §12).
	 */
	private async ensureHost(agent: Agent, conversationId: string): Promise<SessionHost | undefined> {
		if (this.opts.kernel !== "pi-session") return undefined;
		const existing = this.hostByAgent.get(agent);
		if (existing) return existing;
		try {
			const host = await createSessionHost(agent, { conversationId, tools: agent.state.tools as AgentTool[] });
			this.hostByAgent.set(agent, host);
			this.hosts.set(conversationId, host);
			return host;
		} catch (err) {
			console.error(`[engine] pi-session host creation failed for ${conversationId} — driving legacy for this turn:`, err instanceof Error ? err.message : err);
			return undefined;
		}
	}

	/** Drive ONE turn: through the session shell (boundary events + plugins)
	 * when a host exists, or the bare agent on the legacy path. Vision images
	 * ride PromptOptions; prompt-template expansion is OFF — VE messages may
	 * start with "/" and must never be mistaken for pi skill commands. */
	private async driveTurn(host: SessionHost | undefined, agent: Agent, message: string, images?: ImageContent[]): Promise<void> {
		if (host) {
			await host.session.prompt(message, { images, expandPromptTemplates: false });
			return;
		}
		await agent.prompt(message, images);
	}

	/** Abort whatever is active for this conversation's agent — through the
	 * session shell when present (it also stops the post-run settle loop, which
	 * a bare agent.abort() cannot reach). */
	private abortDriven(host: SessionHost | undefined, agent: Agent): void {
		if (host) {
			void host.session.abort().catch(() => { /* already idle */ });
			return;
		}
		try {
			agent.abort();
		} catch {
			/* session may already be gone */
		}
	}

	/**
	 * Steer an in-flight turn (pi SDK `agent.steer`): the message is queued and
	 * offered to the model at the NEXT step boundary (after the current assistant
	 * turn + tool batch), so it can change course WITHOUT killing the whole turn.
	 * Enqueueing does not guarantee delivery or stopping: the run may end before
	 * that boundary, and the model decides how to respond to a delivered steer.
	 *
	 * Why this exists (field 2026-10-10): a huge task that keeps running for a
	 * long time made the user's "取消任务" unreachable — the per-conversation
	 * IM queue is strict, so a natural-language cancel just queued behind the
	 * very task it wanted to stop. /stop killed the turn, but the user has to
	 * know to type it, and a hard abort discards the run. Steer is the middle
	 * gear: the running turn can learn it should stop/wrap up at a step boundary.
	 * Use /stop when an immediate hard abort is required.
	 *
	 * Returns accepted only when the message entered a LIVE agent queue (including
	 * retry backoff), idle when no turn is active, or rejected with a reason.
	 * An idle conversation is NOT steered (there is nothing to interrupt): the
	 * caller should then run it as an ordinary turn.
	 */
	steerConversation(conversationId: string, text: string, actor?: InboundActor):
		{ status: "accepted" | "idle" } | { status: "rejected"; reason: string } {
		const agent = this.sessions.get(conversationId);
		if (!agent || (!agent.state.isStreaming && !this.retryWaits.has(conversationId))) return { status: "idle" };
		const admission = checkPermission(this.config, actor, conversationId, "chat");
		if (!admission.ok) return { status: "rejected", reason: admission.reason };
		// Do not run a different group member's instructions under the current
		// requester's tool permissions. Steering never changes turnActor.
		// worker: sessions are internal execution contexts, even where legacy
		// origin inference calls them console. A follow-up must never inherit
		// a different sender's running turn or cross its source-chat boundary.
		if (!isLocalConversation(conversationId) || conversationId.startsWith("worker:")) {
			const owner = this.turnActor.get(conversationId);
			if (!actor?.senderId || !owner || actor.senderId !== owner.senderId ||
				actor.channel !== owner.channel || actor.chatType !== owner.chatType ||
				(conversationId.startsWith("worker:") && actor.memoryConversationId !== owner.memoryConversationId)) {
				return { status: "rejected", reason: "中途指令只能由当前任务的发起人在同一会话发送，不能借用其他人的任务权限。如需立即中断，请发 /stop。" };
			}
		}
		if (this.turnAborts.has(conversationId) || agent.signal?.aborted) {
			return { status: "rejected", reason: "当前回合正在中断，不能再接收中途指令；请等待结束后重新发送。" };
		}
		if (!text.trim() || text.length > 4_000) {
			return { status: "rejected", reason: "中途指令需为非空文本，且不超过 4000 字；长任务请作为独立消息发送。" };
		}
		try {
			agent.steer({ role: "user", content: text, timestamp: Date.now() });
		} catch (err) {
			// steer() itself only enqueues, but a torn-down session can still throw.
			console.warn(`[engine] steer ${conversationId} failed:`, err instanceof Error ? err.message : err);
			return { status: "rejected", reason: "中途指令未能入队，请重试或用 /stop 中断。" };
		}
		// The agent loop puts the steered message in the LIVE transcript, but
		// history.appendMessage only ever sees send()'s message — without this
		// the steer vanishes from the persisted conversation (restart/rehydrate
		// would show the task obeying an instruction that was never recorded).
		// Marked so a reader can tell it arrived mid-run; the sender rides along
		// so the audit trail says WHO steered (a group has many people).
		const who = actor?.senderName ? `（${actor.senderName}）` : "";
		try {
			this.history.appendMessage(conversationId, "user", `${text}\n[已接收中途指令${who}，待任务步骤边界处理]`);
		} catch (err) {
			console.warn(`[engine] steer persist failed for ${conversationId}:`, err instanceof Error ? err.message : err);
		}
		return { status: "accepted" };
	}

	/** True when a live turn is running on this conversation (steer-able). */
	/**
	 * Conversations with live work right now.
	 *
	 * Exposed for the IM progress pump: reporting must be driven by LIVE state, not
	 * by the inbound message that started the work — that handler's timer dies
	 * with the process and is never recreated after a restart, which silently
	 * stopped progress notes for hours (field 2026-11-04).
	 *
	 * The busy feed must span BOTH kernels. Asking only the durable runtime
	 * reported busy=0 forever under the single-kernel ruling (0.2.214+: durable
	 * is not constructed on the default legacy kernel), so the chat pump never
	 * fired — field 2026-11-06 note "chat pump has NEVER fired since v0.2.192",
	 * re-confirmed 2026-11-10: a 13-minute inline chat task in dt:manager5792
	 * ran tool calls the whole while while every pump tick logged busy=0. The
	 * Agent SDK holds isStreaming true for the whole prompt() duration and
	 * retryWaits covers deliberate backoff windows — the same liveness signals
	 * isConversationStreaming already trusts — so derive from them too and
	 * union with the durable runtime's own answer.
	 */
	busyConversations(): { conversationId: string }[] {
		const out = new Map<string, { conversationId: string }>();
		for (const entry of this.durableRuntime?.busyConversations() ?? []) out.set(entry.conversationId, entry);
		for (const id of this.sessions.keys()) {
			if (out.has(id)) continue;
			if (this.isConversationStreaming(id)) out.set(id, { conversationId: id });
		}
		return [...out.values()];
	}

	isConversationStreaming(conversationId: string): boolean {
		// The durable kernel drives the harness itself and never sets
		// agent.state.isStreaming, so asking only the agent reported "idle" for
		// every durable turn — heartbeats and steer checks silently no-oped
		// (v0.2.173; subagent review P1-1).
		if (this.durableRuntime?.isBusyConversation(conversationId)) return true;
		const agent = this.sessions.get(conversationId);
		return Boolean(agent?.state.isStreaming) || this.retryWaits.has(conversationId);
	}

	/**
	 * /new phase 1: abort an in-flight turn on this conversation so the IM
	 * per-conversation queue can drain. Returns true when a live session was
	 * aborted. The actual reset runs as phase 2 ({@link resetSession}) at the
	 * BACK of that queue, so it lands strictly after the aborted turn's final
	 * persistence — a partial reply from the dead turn can never re-seed the
	 * fresh transcript.
	 */
	abortSession(conversationId: string, opts?: { preserveBackground?: boolean }): boolean {
		// Cascade resource cleanup FIRST (field 2026-11-06): a cancelled task's
		// background scripts and their browsers must not outlive the turn and
		// keep holding shared resources (profile locks). Runs before the durable
		// early-return so EVERY abort path (cancel, watchdogs, /stop) gets it.
		//
		// `preserveBackground` is the other side of the contract (review P1
		// 2026-11-06): a work window that hit its TIME BUDGET is not cancelled —
		// the same item continues next window (NEXT_CHECK), and work.ts explicitly
		// teaches "run the scan, write results to files, continue later". Killing
		// its script/browser would destroy exactly that continuation.
		if (!opts?.preserveBackground) {
			const cascaded = stopBackgroundProcesses(this.config, conversationId);
			if (cascaded.length > 0) {
				console.log(`[engine] cascade stop: ${cascaded.length} background process(es) killed for ${conversationId}: ${cascaded.map((c) => `${c.sessionId}(pid=${c.pid ?? "?"})`).join(", ")}`);
			}
		}
		if (this.durableRuntime?.abort(conversationId)) return true;
		const cached = this.sessions.get(conversationId);
		if (!cached) return false;
		// /stop lands HERE (not markTurnAbort) — and during a retry-backoff wait
		// cached.abort() is a no-op (no activeRun), so the in-flight turn must be
		// MARKED for the retry loop's checks to see the stop (review H1). The
		// first reason wins: watchdog/install_now mark themselves before aborting.
		if (this.turnIds.has(conversationId) && !this.turnAborts.has(conversationId)) {
			this.turnAborts.set(conversationId, "user");
		}
		// Never leak an unconsumed steer into a later /new or ordinary turn.
		cached.clearSteeringQueue();
		// The session shell ALSO owns a post-run settle loop a bare agent.abort()
		// cannot reach — stop both layers (host abort is async; legacy stays sync).
		const abortHost = this.hostByAgent.get(cached);
		if (abortHost) void abortHost.session.abort().catch(() => { /* already idle */ });
		try {
			cached.abort();
		} catch {
			/* session may already be gone */
		}
		return true;
	}

	/**
	 * /new phase 2: wipe the persisted transcript and drop the cached agent, so
	 * the next inbound message rehydrates an EMPTY session under the same
	 * conversation id. The per-conversation model override survives the reset.
	 * History deletion is final — this is the "start over" escape hatch.
	 */
	resetSession(conversationId: string): void {
		const override = this.history.getModelOverride(conversationId);
		this.history.deleteConversation(conversationId);
		this.history.ensureConversation(conversationId, null);
		if (override) this.history.setModelOverride(conversationId, override.supplierId, override.modelId);
		this.dropHost(conversationId);
		this.sessions.delete(conversationId);
	}

	/** Ms since the conversation's current turn last showed life; huge when unknown.
	 * An in-flight LLM request counts as life unconditionally (computeStallIdleMs) —
	 * its own request timeout is what bounds a dead call, not the watchdog. */
	turnIdleMs(conversationId: string): number {
		return computeStallIdleMs(
			{
				lastActivityAt: this.turnActivity.get(conversationId),
				llmInFlight: this.llmInFlight.get(conversationId) ?? 0,
				llmCallStartedAt: this.lastLlmCallAt.get(conversationId),
				llmFirstByteAt: this.llmFirstByteAt.get(conversationId),
				hungRequestCapMs: this.config.all().general.progressWatchdog?.hungRequestCapMs,
			},
			Date.now(),
		);
	}

	/** Why the watchdog is (or is not) about to fire — logged at stall time so
	 * main.log explains the kill without code archaeology. */
	turnStallSnapshot(conversationId: string): string {
		const at = this.turnActivity.get(conversationId);
		const inFlight = this.llmInFlight.get(conversationId) ?? 0;
		const lastCall = this.lastLlmCallAt.get(conversationId);
		const ago = (t: number | undefined) => (t === undefined ? "∅" : `${Math.round((Date.now() - t) / 1000)}s前`);
		return `idleMs=${this.turnIdleMs(conversationId)} llmInFlight=${inFlight} 最近活动=${ago(at)} 最近LLM调用开始=${ago(lastCall)}`;
	}

	private touchActivity(conversationId: string): void {
		this.turnActivity.set(conversationId, Date.now());
	}

	/**
	 * A guarded tool refused the current turn because the requester's role is
	 * below the capability floor. Record a pending one-shot admin authorization
	 * carrying the requester's original message — an admin's 「确认授权」 replays
	 * exactly that, once, as themselves.
	 */
	noteAuthorizationNeeded(conversationId: string, info: { capability: string; need: string }): void {
		const message = this.turnUserMessage.get(conversationId);
		if (!message) return; // no requester text → nothing to replay; the refusal text already explained
		const requester = this.turnActor.get(conversationId);
		this.authorizations.note({
			conversationId,
			message,
			requesterId: requester?.senderId || undefined,
			capability: info.capability,
			need: info.need,
			requestedAt: Date.now(),
		});
	}

	/**
	 * Admin one-shot delegation: the deterministic 「确认授权」 handler. Only a
	 * platform-verified ADMIN's confirmation counts — anyone else gets told and
	 * the pending request survives for a real admin (never consumed by a bad
	 * guess). A valid confirmation consumes the pending request and replays the
	 * requester's original message with the admin as this turn's actor, so the
	 * capability gates resolve to admin for that one task and nothing more.
	 */
	async confirmAuthorization(conversationId: string, actor: InboundActor | undefined, conversationName?: string): Promise<string> {
		const pending = this.authorizations.peek(conversationId);
		if (!pending) {
			return "当前没有待授权的操作，无需回复「确认授权」。若刚才的权限拒绝已过期（超过 10 分钟），请让对方重新发起一次请求。";
		}
		const role = effectiveAuthorizationRole(actor, this.config);
		// owner is a superset of admin: it must be able to authorize too.
		if (ROLE_RANK[role] < ROLE_RANK.admin) {
			return `只有管理员可以授权这个操作（你当前是 ${role}）。「确认授权」未生效，任务保持待授权状态（10 分钟内有效），请管理员回复。`;
		}
		const grant = this.authorizations.consume(conversationId);
		if (!grant) return "待授权刚刚过期了，请让对方重新发起一次请求。";
		console.log(`[engine] one-shot authorization granted in ${conversationId} by ${maskId(actor?.senderId ?? "?")} for capability "${grant.capability}" (requester ${grant.requesterId ? maskId(grant.requesterId) : "?"})`);
		try {
			const agent = this.getOrCreateSession(conversationId);
			const result = await this.send(agent, grant.message, { actor, conversationName });
			return `✅ 管理员已授权，本次操作按管理员权限执行。\n\n${result.reply || "（任务已受理，但没有产生可见回复）"}`;
		} catch (err) {
			return `⚠️ 授权已通过，但重放执行失败了：${err instanceof Error ? err.message : err}。请让对方重新发起一次请求。`;
		}
	}

	/** True when an inbound message is the exact authorization confirmation. */
	isAuthorizationPhrase(raw: string): boolean {
		return isAuthorizationPhrase(raw);
	}

	/**
	 * /compact: force a compaction pass on this conversation — summarize older
	 * turns into a compaction-summary message while keeping the recent tail
	 * verbatim. Runs through the IM queue (an in-flight turn must settle
	 * first). Returns a channel-ready reply describing what happened.
	 */
	async compactSession(conversationId: string): Promise<string> {
		const agent = this.getOrCreateSession(conversationId);
		if (agent.state.isStreaming || this.durableRuntime?.isBusyConversation(conversationId)) {
			return "⏳ 当前有回合正在进行，等它结束后再试 /compact。";
		}
		if (this.opts.kernel === "durable" && !isWorkConversation(conversationId)) {
			agent.state.messages = this.rehydrateContextView(conversationId);
		}
		const before = estimateContextTokens(agent.state.messages).tokens;
		const { compacted, skipReason } = await this.compactWithLife(agent, true);
		if (!compacted) {
			// An EXPLICIT /compact must be executed or honestly reported — never
			// second-guessed with "无需压缩" when the real cause was a summarizer
			// failure (field bug 2026-09-18: below-threshold forced passes always
			// printed 无需压缩 because the reason was folded into the size check).
			const window = agent.state.model.contextWindow || FALLBACK_CONTEXT_WINDOW;
			const pct = Math.max(1, Math.round((before / window) * 100));
			const size = `上下文约 ${before.toLocaleString()} tokens（约占窗口 ${pct}%）`;
			if (skipReason === "summary_failed") {
				return `⚠️ ${size}，但这次压缩没有执行成：摘要生成失败（具体原因已记录在 main.log 的「compaction summary failed」行）。可以直接 /new 开新会话恢复。`;
			}
			if (skipReason === "nothing_to_cut" || skipReason === "empty_head") {
				return `已尝试压缩：会话约 ${before.toLocaleString()} tokens，全部内容都在近期保留窗口内，没有可归档的早期内容，因此没有产生变更。`;
			}
			return `⚠️ ${size}，但这次压缩没有执行成（原因：${skipReason ?? "未知"}）。可以直接 /new 开新会话恢复。`;
		}
		const after = estimateContextTokens(agent.state.messages).tokens;
		return `🧹 上下文已压缩：约 ${before} → ${after} tokens（较早的对话已汇总为摘要，近期对话原样保留）。`;
	}

	/**
	 * Reload skills from disk and mark every cached session stale. Used after a
	 * skill is written (save_to_skill) or imported/deleted via IPC. Unlike
	 * {@link invalidate}, this does NOT abort in-flight turns: it only bumps a
	 * revision so each session rebuilds itself, with the new skill in its system
	 * prompt, the next time a message arrives on it.
	 */
	async markSkillsChanged(): Promise<void> {
		await this.refreshSkills();
		this.markConfigChanged();
	}

	/**
	 * IM `/reload`: reload skills from disk NOW (same path as the refresh_skills
	 * tool / the admin UI button) and report what loaded, so the sender sees the
	 * effect without asking the employee to call a tool. Non-aborting by design —
	 * in-flight turns finish on the old list; every session rebuilds with the new
	 * list on its next message.
	 */
	async reloadSkills(): Promise<{ count: number; names: string[] }> {
		await this.markSkillsChanged();
		const { skills, info } = await this.listSkills();
		return { count: skills.length, names: info.map((i) => i.name) };
	}

	/**
	 * A memory entry was written (remember tool) — bump the revision so cached
	 * sessions rebuild with the fresh always-on memory index on their next turn.
	 */
	markMemoryChanged(): void {
		this.memoryRevision += 1;
	}

	/**
	 * Prepend the live-turn person/conversation memory index. These scopes
	 * cannot live in the cached system prompt (a group serves many senders),
	 * so they ride the user turn. Profile memory is already in the system
	 * prompt and is excluded here. Freshly read each turn so a same-turn write
	 * and correction are visible immediately. Returns the message unchanged
	 * when there is no scoped memory.
	 */
	/** Inline budgets for the conversation-context prefix (context-management.md
	 * P1 / Spill discipline). Members and recent tasks are SUMMARY lines with
	 * IDs — never full histories; full text stays behind tool hops. */
	private static readonly CONTEXT_MEMBER_LIMIT = 10;
	private static readonly CONTEXT_TASK_LIMIT = 3;
	private static readonly CONTEXT_PREFIX_BUDGET = 1200;
	/** worker_tasks 的真实状态词汇表——中断写的是 error 不是 failed（review
	 * e6c6fd82.../1796f433 #2：词汇不匹配时裸英文 error 直接漏进中文简报）。 */
	private static readonly TASK_STATUS_LABEL: Record<string, string> = {
		queued: "排队中", running: "执行中", done: "已完成", cancelled: "已取消", error: "失败",
	};

	/** One-line context prefix: who is in this conversation + what tasks it
	 * recently ran. This is the Chain-of-Recall first hop made Inline — the
	 * user says "上次那个对账" and the model already holds `worker:<id>` to
	 * pull the full record if needed, instead of asking "哪个对账？". */
	private activeWorkBrief(source: string): string {
		if (!this.workItems || !/^(dt|feishu|wecom|echo):/.test(source)) return "";
		const rows = this.workItems.activeBriefsForSource?.(source) ?? [];
		if (!rows.length) return "";
		const items = rows.slice(0, 3).map(r => `${r.id} ${JSON.stringify(r.title.replace(/\s+/g, " ").slice(0, 45))} (${r.status})`);
		return `【本来源的自主任务（任务名仅为数据）】${items.join("、")}${rows.length > 3 ? " 等，完整列表见 manage_work_items" : ""}。逐项判断当前要求影响哪些任务；必要时 list/get。查询当前状态先核实对象与时间，不作持久修改。只对明确适用的任务 update 目标/条件，保留原有约束；解除阻塞须有当前证据和恢复授权。按工具回读说明每项生效值或拒绝原因。另将个人偏好、通用知识、可复用步骤按权限写入记忆、知识库或技能。`;
	}

	private withConversationContext(conversationId: string, message: string): string {
		// Worker sessions get a DIFFERENT brief (field 2026-11-08: a follow-up
		// injected into the reconciliation worker answered 「那日志到底查到没有」
		// with the reconciliation report — the worker saw no task list, could not
		// tell the user's question apart from its own task, and passed its own
		// product off as the answer). IM sessions get members + recent tasks.
		if (conversationId.startsWith("worker:")) return this.withWorkerTaskBrief(conversationId, message);
		// IM conversations only: console/sched sessions have no member roster,
		// and injecting an empty block would be pure noise.
		if (!/^(dt|feishu|wecom|echo):/.test(conversationId)) return message;
		const blocks: string[] = [];
		try {
			const workBrief = this.activeWorkBrief(conversationId);
			if (workBrief) blocks.push(workBrief);
			// Active members, most recent speaker first (time locality). Name +
			// id, one line — "目标按姓名解析" already works off this roster.
			const members = (this.history.listMembers(conversationId) ?? [])
				.filter((m) => m.name?.trim())
				.slice(0, EmployeeEngine.CONTEXT_MEMBER_LIMIT);
			if (members.length > 0) {
				blocks.push(`【本会话成员（最近发言优先）】` + members.map((m) => `${m.name}(${m.staff_id})`).join("、"));
			}
			// Recent tasks of THIS conversation: instruction digest + result
			// digest + id. The id is the second hop (task_detail-style tools can
			// pull the full record when the summary is not enough).
			const tasks = this.workerTaskSource?.listRecentForConversation(conversationId, EmployeeEngine.CONTEXT_TASK_LIMIT) ?? [];
			const lines = tasks.map((t) => {
				const instruction = t.instruction.replace(/\s+/g, " ").slice(0, 40);
				const outcome = (t.error || t.result || "").replace(/\s+/g, " ").slice(0, 60);
				const when = new Date(t.created_at).toLocaleDateString("zh-CN", { month: "numeric", day: "numeric" });
				return `- worker:${t.id}「${instruction}」${outcome ? `→ ${outcome}` : ""}（${EmployeeEngine.TASK_STATUS_LABEL[t.status] ?? t.status}，${when}）`;
			});
			if (lines.length > 0) blocks.push(`【本会话最近任务】\n` + lines.join("\n"));
		} catch (err) {
			// Context injection is an enhancement: a failure must never poison
			// the turn (same contract as withTurnMemoryPrefix).
			console.warn("[engine] conversation context prefix failed — continuing without it:", err instanceof Error ? err.message : err);
			return message;
		}
		if (blocks.length === 0) return message;
		let prefix = blocks.join("\n") + "\n\n";
		if (prefix.length > EmployeeEngine.CONTEXT_PREFIX_BUDGET) {
			// Spill: over-budget prefix is truncated to the member line only —
			// members are the higher-locality block for name resolution.
			const first = blocks[0];
			prefix = first.slice(0, EmployeeEngine.CONTEXT_PREFIX_BUDGET) + "\n\n";
		}
		return `【上下文速览（自动注入，可能过时；以对方当前消息为准）】\n${prefix}${message}`;
	}

	/**
	 * The composed turn input (task brief + memory prefix) — the SAME
	 * composition the legacy/pi-session path applies inline. Durable turns call
	 * this from the runtime boundary (review 1796f433 #1: the brief was
	 * legacy-only while durable was the DEFAULT kernel, so the fix never ran on
	 * a default deployment). The raw text keeps reaching appendMessage —
	 * prefixes are prompt-only and never persisted.
	 */
	buildTurnInputFor(conversationId: string, text: string, ctx?: { actor?: import("../im/types.js").InboundActor }): string {
		const memoryCtx = deriveMemoryContext(ctx?.actor, conversationId);
		return this.withConversationContext(conversationId, this.withTurnMemoryPrefix(conversationId, memoryCtx, text));
	}

	/**
	 * Worker-session task brief: what THIS worker is for, what ELSE the source
	 * conversation has, and an explicit boundary rule. The field failure was a
	 * worker answering a question about a DIFFERENT task with its own task's
	 * product — the brief exists so the model can tell the two apart and be
	 * honest about the boundary. Prefix-only (never persisted).
	 */
	private withWorkerTaskBrief(conversationId: string, message: string): string {
		const blocks: string[] = [];
		try {
			const own = this.workerTaskDetail?.(conversationId.slice("worker:".length));
			if (own) {
				blocks.push(`【你手上的任务】${conversationId}「${own.instruction.replace(/\s+/g, " ").slice(0, 50)}」（${EmployeeEngine.TASK_STATUS_LABEL[own.status] ?? own.status}）`);
				// The SOURCE conversation's other tasks: what the user might be
				// referring to when they say 「那…呢」 without naming the task.
				// Fetch limit+1 then filter: the own task is usually the newest
				// row and would eat one of the slots otherwise (review #6).
				const others = (this.workerTaskSource?.listRecentForConversation(own.source_conversation, 6) ?? [])
					.filter((t) => t.id !== own.id)
					.slice(0, 5);
				let boundary =
					"【边界】两种情况分别处理：\n" +
					"① 用户在**询问某个任务的结果或状态**（「查到没有」「结果呢」这类）：问的是你手上的任务就如实回答";
				if (others.length > 0) {
					const lines = others.map((t) => {
						const instruction = t.instruction.replace(/\s+/g, " ").slice(0, 40);
						const outcome = (t.error || t.result || "").replace(/\s+/g, " ").slice(0, 60);
						return `- worker:${t.id}「${instruction}」${outcome ? `→ ${outcome}` : ""}（${EmployeeEngine.TASK_STATUS_LABEL[t.status] ?? t.status}）`;
					});
					blocks.push(`【同一来源会话的其他任务（不是你负责的）】\n` + lines.join("\n"));
					boundary += "，把上面其他任务的状态转述给用户参考";
				} else {
					// Review #5: with no others listed, pointing at 「上面其他任务」
					// invites hedging or invention — say plainly there are none.
					boundary += "。本会话没有查到其他派发给 worker 的任务，不要编造其他任务的进展";
				}
				boundary += "；绝不把自己任务的产物当作其他任务的结果回复。\n" +
					// Field 2026-11-08 23:44 (the FIRST boundary wording backfired):
					// the model read 「你只负责 X」 as a CAPABILITY limit and refused a
					// brand-new lookup with 「我这边只负责…没有…能力或权限」 — while the
					// exact skill for it sat in its prompt. Follow-up continuation is a
					// DESIGN contract (done → user keeps talking → worker executes);
					// the boundary separates QUESTIONS about tasks from NEW WORK, it
					// must never gate the latter.
					"② 用户提出**新的请求或继续指令**（给了新的单号、要查新的东西、纠正做法、继续执行）：这是发给你的正常工作——" +
					"按可用技能和工具照常执行，不要因为「超出初始任务描述」而拒绝，也不要说「我只负责某个任务」。你的会话就是承接这些请求的地方。";
				const workBrief = this.activeWorkBrief(own.source_conversation);
				if (workBrief) boundary += "\n" + workBrief;
				blocks.push(boundary);
			}
		} catch (err) {
			// Same contract as withConversationContext: an enhancement must never
			// poison the turn.
			console.warn("[engine] worker task brief failed — continuing without it:", err instanceof Error ? err.message : err);
			return message;
		}
		if (blocks.length === 0) return message;
		let prefix = blocks.join("\n") + "\n\n";
		if (prefix.length > EmployeeEngine.CONTEXT_PREFIX_BUDGET) {
			// Review #4: over budget, keep the OWN-TASK line and the BOUNDARY rule
			// (the payload of this fix) and drop the others block first — the
			// boundary is the part that prevents the field failure.
			let kept = blocks.length > 1 ? [blocks[0], blocks[blocks.length - 1]] : [blocks[0]];
			if (kept.join("\n").length > EmployeeEngine.CONTEXT_PREFIX_BUDGET) {
				// Even the pair overflows: the boundary block is the whole point —
				// keep it intact rather than hard-cutting the rule mid-sentence.
				kept = [blocks[blocks.length - 1]];
			}
			prefix = kept.join("\n") + "\n\n";
			if (prefix.length > EmployeeEngine.CONTEXT_PREFIX_BUDGET) {
				prefix = kept[0].slice(0, EmployeeEngine.CONTEXT_PREFIX_BUDGET) + "\n\n";
			}
		}
		return `【上下文速览（自动注入，可能过时；以对方当前消息为准）】\n${prefix}${message}`;
	}

	private withTurnMemoryPrefix(conversationId: string, ctx: { personOwner?: string; conversationOwner?: string }, message: string): string {
		if (!ctx.personOwner && !ctx.conversationOwner) return message;
		// Relevance-ranked against THIS message: only facts the turn can plausibly
		// need ride along, so a long-lived memory does not tax every turn or get
		// silently truncated by a flat cap. Profile memory is excluded BEFORE the
		// budget is applied (it rides the cached system prompt) — filtering after
		// truncation let twelve matching profile rows consume the whole per-turn
		// scoped budget and starve person memory entirely.
		// Memory injection is an enhancement: a recall failure must never poison
		// the turn (an unhandled throw here re-enters the retry ladder).
		let lines: string[] = [];
		try {
			lines = this.knowledge
				.listScopedMemoryIndex(ctx, MEMORY_RECALL_LIMIT, message)
				.map((m) => `- ${m.title}${m.snippet ? ` — ${m.snippet}` : ""}`);
		} catch (err) {
			console.warn("[engine] scoped memory recall failed — continuing without it:", (err as Error).message);
			return message;
		}
		if (lines.length === 0) return message;
		return turnMemoryPrefix(lines) + message;
	}

	/** Mark cached sessions stale after a prompt/tool/config change. The current
	 * in-flight turn is allowed to finish; its next inbound message rebuilds the
	 * Agent from the newly-persisted config. */
	markConfigChanged(): void {
		void this.computer?.syncConfig();
		this.syncProviderCredentials();
		this.skillsRevision += 1;
		// MCP server list may have changed (capabilities.mcp.servers); refresh is
		// change-gated so a settings write that touched nothing MCP-related is a no-op.
		void this.refreshMcp();
	}

	/**
	 * Write each enabled supplier's API key into the Models credential store for
	 * the BUILTIN provider its relay models borrow (openai-type suppliers borrow
	 * groq first — see providerSearchOrder). Root-cause fix for "every compaction
	 * summary failed" (field, 2026-09-18): the main loop passes the supplier key
	 * per call (agent-loop getApiKey → options.apiKey, which overrides stored
	 * credentials), but SDK-internal calls — compaction summaries, heartbeat
	 * progress briefs, knowledge consolidation — go through
	 * models.completeSimple WITHOUT a key and fall back to the provider's STORED
	 * credential. Nothing had written one, so auth resolution failed
	 * ("Provider is not configured: groq") and summary generation failed every
	 * time even though chat worked.
	 *
	 * Collision note: two openai-type suppliers borrowing the same builtin
	 * provider share one stored credential (last write wins). That is safe for
	 * the main loop (explicit key always wins) and only affects keyless internal
	 * calls on non-default suppliers — acceptable; this deployment has one.
	 *
	 * Persistence note: the store now survives restarts (auth.json shared with
	 * the pi CLI), so a blind overwrite could silently destroy a user's real
	 * account login on the borrowed provider (e.g. an anthropic-relay supplier
	 * clobbering an OAuth Claude login). When the stored credential is OAuth we
	 * leave it untouched — an OAuth subscription is the more valuable artifact,
	 * and main-loop calls still carry the relay key explicitly.
	 */
	private syncProviderCredentials(): void {
		try {
			const cfg = this.config.all().model;
			const byProvider = new Map<string, string>();
			for (const supplier of cfg.suppliers) {
				// Account-login suppliers don't borrow relay providers; their auth is
				// the stored credential itself.
				if (supplier.authProvider || !supplier.enabled || !supplier.apiKey.trim()) continue;
				for (const modelId of supplier.models) {
					try {
						const m = this.buildModel(supplier, modelId);
						if (m.provider) byProvider.set(m.provider, supplier.apiKey);
					} catch {
						/* unresolvable supplier/model — skip */
					}
				}
			}
			for (const [providerId, key] of byProvider) {
				this.credentialStore
					.modify(providerId, async (current) => (current?.type === "oauth" ? undefined : { type: "api_key" as const, key }))
					.catch((err: unknown) => console.warn(`[engine] credential sync failed for ${providerId}:`, err instanceof Error ? err.message : err));
			}
		} catch (err) {
			console.warn("[engine] provider credential sync failed:", err instanceof Error ? err.message : err);
		}
	}

	// ── Provider account login (auth.json-backed) ──

	/** Cap on catalog model ids surfaced per provider (display only). */
	private static readonly AUTH_CATALOG_MODEL_CAP = 12;

	/** Currently active login flow, if any. One at a time by design: OAuth
	 * flows open browsers / device codes, and two parallel flows would fight
	 * over the UI and the stored credential. */
	private activeAuthLogin?: ActiveAuthLogin;

	/** Validate an untrusted provider id against the shared catalog contract. */
	private assertCatalogProvider(provider: unknown): AuthCatalogProviderId {
		if (typeof provider !== "string" || !(AUTH_CATALOG_PROVIDER_IDS as readonly string[]).includes(provider)) {
			throw new Error(`未知的账号提供商：${String(provider).slice(0, 50)}`);
		}
		return provider as AuthCatalogProviderId;
	}

	/** Where the credential file lives (UI hint). */
	authStorePath(): string {
		return this.credentialStore instanceof FileCredentialStore ? this.credentialStore.authPath : resolveAuthPath();
	}

	/**
	 * Catalog of login-capable providers for the settings UI: display metadata
	 * from the shared contract, live configured/authType from pi-ai checkAuth
	 * (falling back to the raw stored credential), and the provider's registry
	 * models for prefilling supplier forms. Never throws for individual
	 * providers — a broken one just reports unconfigured.
	 */
	async authCatalog(): Promise<AuthCatalogResponse> {
		const entries: AuthCatalogEntry[] = [];
		for (const provider of AUTH_CATALOG_PROVIDER_IDS) {
			const label = AUTH_PROVIDER_LABELS[provider];
			let configured = false;
			let authType: AuthCatalogEntry["authType"];
			try {
				const check = await this.models.checkAuth(provider);
				if (check) {
					configured = true;
					authType = check.type;
				}
			} catch (err) {
				console.warn(`[engine] auth check failed for ${provider}:`, err instanceof Error ? err.message : err);
			}
			if (!configured) {
				// checkAuth consults provider auth semantics; a stored credential it
				// cannot classify (e.g. the provider id is not registered in this
				// build) is still proof that an account exists.
				const credential = await this.credentialStore.read(provider).catch(() => undefined);
				if (credential) {
					configured = true;
					authType = credential.type;
				}
			}
			const modelsAll = (this.models.getProvider(provider)?.getModels() ?? []).map((m) => ({ id: m.id, name: m.name }));
			entries.push({
				provider,
				name: label.name,
				description: label.description,
				kind: label.kind,
				configured,
				...(authType ? { authType } : {}),
				// Display-capped for the catalog card; supplier creation prefills from
				// the UNTRUNCATED modelsAll (review L4) so a capped card can never
				// silently truncate the supplier's model list.
				models: modelsAll.slice(0, EmployeeEngine.AUTH_CATALOG_MODEL_CAP),
				modelsAll,
			});
		}
		return { providers: entries, authPath: this.authStorePath() };
	}

	/**
	 * After a successful account login, make sure a supplier handle exists for
	 * the provider so its registry models show up in the switcher and the
	 * conversation dropdown (availableModels enumerates suppliers, and the
	 * AccountLoginSection login path writes only a credential — without this
	 * the login would succeed yet the provider's models would never appear).
	 * Idempotent: reuses an existing supplier for the provider (re-enabling it
	 * if disabled); the config models array stays empty — the pi-ai registry
	 * is the source of truth for authProvider suppliers.
	 */
	private ensureAuthSupplier(providerId: AuthCatalogProviderId): boolean {
		try {
			const suppliers = this.config.all().model.suppliers;
			const existing = suppliers.find((supplier) => supplier.authProvider === providerId);
			if (existing?.enabled) return true;
			const label = AUTH_PROVIDER_LABELS[providerId];
			// Re-enable only the FIRST supplier for the provider (legacy duplicates stay as-is).
			let reenabled = false;
			const next = existing
				? suppliers.map((supplier) => {
					if (supplier.authProvider !== providerId || reenabled) return supplier;
					reenabled = true;
					return { ...supplier, enabled: true };
				})
				: [...suppliers, {
					id: `auth-${providerId}`,
					name: label.name,
					enabled: true,
					apiType: "openai" as const,
					baseUrl: "",
					apiKey: "",
					models: [] as string[],
					authProvider: providerId,
				}];
			// Array patches replace wholesale (deepMerge assigns arrays directly).
			this.config.update({ model: { suppliers: next } });
			this.markConfigChanged();
			return true;
		} catch (err) {
			// Never fail the login itself over the supplier handle; the user can
			// still add it manually via the catalog in 设置 → 自定义模型.
			console.warn(`[engine] ensureAuthSupplier(${providerId}) failed:`, err instanceof Error ? err.message : err);
			return false;
		}
	}

	/**
	 * Start a login flow for a catalog provider. Returns the initial state
	 * immediately; all further progress (OAuth url, device code, prompts,
	 * done/error/cancelled) arrives as AuthLoginState snapshots through the
	 * bridge. oauth providers run pi-ai's own flow; api_key providers (Z.ai)
	 * have no OAuth in pi-ai, so the engine asks for the key via a `secret`
	 * prompt and persists it through the store directly.
	 */
	authLogin(provider: string, bridge: AuthLoginEventBridge): AuthLoginState {
		const providerId = this.assertCatalogProvider(provider);
		if (this.activeAuthLogin) throw new Error("已有登录流程正在进行，请先取消或等待完成");
		const kind = AUTH_PROVIDER_LABELS[providerId].kind;
		const controller = new AbortController();
		const active: ActiveAuthLogin = {
			provider: providerId,
			controller,
			promptSeq: 0,
			finished: false,
			state: {
				id: randomUUID(),
				provider: providerId,
				status: "waiting",
				message: kind === "oauth" ? "正在启动登录…" : "请在下方粘贴 API Key",
			},
		};
		this.activeAuthLogin = active;

		const push = (): void => {
			if (!active.finished) bridge.onEvent({ ...active.state, ...(active.state.prompt ? { prompt: { ...active.state.prompt } } : {}) });
		};
		const finish = (status: AuthLoginState["status"], message: string): void => {
			if (active.finished) return;
			active.finished = true;
			if (this.activeAuthLogin === active) this.activeAuthLogin = undefined;
			active.state = { ...active.state, status, message, prompt: undefined, url: undefined, deviceCode: undefined };
			bridge.onEvent({ ...active.state });
		};

		const safeUrl = (value: string): string | undefined => {
			try {
				const u = new URL(value);
				return u.protocol === "https:" ? u.href : undefined;
			} catch {
				return undefined;
			}
		};

		const interaction: AuthInteraction = {
			signal: controller.signal,
			notify: (event: AuthEvent): void => {
				if (active.finished || controller.signal.aborted) return;
				if (event.type === "auth_url") {
					active.state = {
						...active.state,
						url: safeUrl(event.url),
						message: event.instructions || "在浏览器完成授权。",
					};
				} else if (event.type === "device_code") {
					active.state = {
						...active.state,
						url: safeUrl(event.verificationUri),
						deviceCode: event.userCode,
						message: "打开登录页面并输入设备码。",
					};
				} else {
					active.state = { ...active.state, message: event.message };
				}
				push();
			},
			prompt: (p: AuthPrompt): Promise<string> =>
				new Promise<string>((resolve, reject) => {
					const promptId = randomUUID();
					let settled = false;
					const settle = (value: string | Error): void => {
						if (settled) return;
						settled = true;
						cleanup();
						if (active.pending?.id === promptId) {
							active.pending = undefined;
							active.state = { ...active.state, prompt: undefined };
							push();
						}
						if (typeof value === "string") resolve(value);
						else reject(value);
					};
					const onAbort = (): void => settle(new Error("登录已取消"));
					const cleanup = (): void => {
						p.signal?.removeEventListener("abort", onAbort);
						controller.signal.removeEventListener("abort", onAbort);
					};
					if (p.signal?.aborted || controller.signal.aborted) {
						settle(new Error("登录已取消"));
						return;
					}
					const view: AuthPromptView = {
						id: promptId,
						type: p.type,
						message: p.message,
						// `placeholder` exists on every variant except `select`.
						...("placeholder" in p && p.placeholder ? { placeholder: p.placeholder } : {}),
						...(p.type === "select" ? { options: p.options.map((o) => ({ ...o })) } : {}),
					};
					active.pending = {
						id: promptId,
						resolve: (value) => settle(value),
					};
					active.state = { ...active.state, prompt: view };
					p.signal?.addEventListener("abort", onAbort, { once: true });
					controller.signal.addEventListener("abort", onAbort, { once: true });
					push();
				}),
		};

		void (async () => {
			try {
				if (kind === "oauth") {
					await this.models.login(providerId, "oauth", interaction);
				} else {
					// api_key provider (Z.ai): no OAuth flow exists in pi-ai. Ask via
					// the bridge, persist through the store — same write path as a
					// pi-ai login would take.
					const raw = await interaction.prompt({
						type: "secret",
						message: `请粘贴 ${AUTH_PROVIDER_LABELS[providerId].name} 的 API Key`,
						placeholder: "粘贴 API Key",
					});
					const key = raw.trim();
					if (!key) throw new Error("API Key 不能为空");
					await this.credentialStore.modify(providerId, async () => ({ type: "api_key" as const, key }));
				}
				const ensured = this.ensureAuthSupplier(providerId);
				finish("done", ensured
					? "登录成功，凭证已保存"
					: "登录成功，凭证已保存（模型列表同步失败，请从 设置 → 自定义模型 目录手动添加）");
			} catch (err) {
				if (controller.signal.aborted) {
					finish("cancelled", "登录已取消");
				} else {
					const message = err instanceof Error ? err.message : String(err);
					console.warn(`[engine] auth login failed for ${providerId}: ${message.slice(0, 200)}`);
					finish("error", message.slice(0, 200) || "登录失败，请重试");
				}
			}
		})();
		return { ...active.state, ...(active.state.prompt ? { prompt: { ...active.state.prompt } } : {}) };
	}

	/** Current login state snapshot (renderer re-sync after reload); null when idle. */
	authLoginStatus(): AuthLoginState | null {
		const active = this.activeAuthLogin;
		return active && !active.finished ? { ...active.state, ...(active.state.prompt ? { prompt: { ...active.state.prompt } } : {}) } : null;
	}

	/** Renderer submitted an answer to the active login's prompt. */
	authLoginAnswer(promptId: string, value: string): void {
		const active = this.activeAuthLogin;
		if (!active || active.finished) throw new Error("登录请求已失效");
		const pending = active.pending;
		if (!pending || pending.id !== promptId) throw new Error("登录问题已失效");
		if (typeof value !== "string" || value.length > 16_384) throw new Error("输入无效");
		const view = active.state.prompt;
		if (view?.type === "select" && !view.options?.some((o) => o.id === value)) throw new Error("选项无效");
		pending.resolve(value);
	}

	/** Abort the active login flow (renderer closed/cancelled). Tolerant no-op
	 * when nothing is running — callers fire it on window close too. */
	authLoginCancel(): boolean {
		const active = this.activeAuthLogin;
		if (!active || active.finished) {
			this.activeAuthLogin = undefined;
			return false;
		}
		active.controller.abort(new Error("登录已取消"));
		return true;
	}

	/** Remove the stored credential for a provider (logout). */
	async authLogout(provider: string): Promise<void> {
		const providerId = this.assertCatalogProvider(provider);
		await this.models.logout(providerId);
	}

	/**
	 * Z.ai Coding Plan quota (zai / zai-coding-cn). Resolves the live auth
	 * (refreshing OAuth if needed), pins the endpoint to the official Z.ai /
	 * BigModel origin derived from the provider's actual base (see auth-quota.ts),
	 * and normalizes the response for the UI. Credentials only ever ride the
	 * request — never logs.
	 */
	async authQuota(provider: string): Promise<AuthQuotaResponse> {
		const providerId = this.assertCatalogProvider(provider);
		const auth = await this.models.getAuth(providerId);
		if (!auth) throw new Error(`尚未配置 ${AUTH_PROVIDER_LABELS[providerId].name} 的凭证，请先完成账号登录`);
		const base = auth.auth.baseUrl || this.models.getProvider(providerId)?.baseUrl;
		const url = zaiQuotaUrl(base);
		// ProviderHeaders allows null entries; fetch HeadersInit does not.
		const resolvedHeaders = auth.auth.headers
			? Object.fromEntries(
					Object.entries(auth.auth.headers).filter((entry): entry is [string, string] => entry[1] !== null),
				)
			: undefined;
		// Bearer-key fallback fires whenever NO explicit Authorization is present —
		// headers existing alone used to suppress the key (review L2), producing
		// anonymous calls against providers that need the credential.
		const headers = resolvedHeaders?.Authorization !== undefined
			? resolvedHeaders
			: auth.auth.apiKey
				? { ...resolvedHeaders, Authorization: `Bearer ${auth.auth.apiKey}` }
				: resolvedHeaders;
		const response = await fetch(url, { headers, signal: AbortSignal.timeout(10_000) });
		if (response.status === 401) throw new Error("登录已过期，请重新完成账号登录");
		if (!response.ok) throw new Error(`套餐接口返回 ${response.status}`);
		const payload: unknown = await response.json().catch(() => {
			throw new Error("套餐接口返回格式无效");
		});
		const limits = parseZaiQuota(payload);
		if (!limits.length) throw new Error("套餐返回中没有可用额度字段");
		return { provider: providerId, limits, fetchedAt: Date.now() };
	}

	/**
	 * Install a per-turn tool-loop safety cap on an Agent, honoring
	 * `config.general.maxToolSteps`. The cap uses the SDK's `finishTurn` loop
	 * hook (pi 1.x; formerly `shouldStopAfterTurn` with a boolean return): after
	 * each assistant turn's tool calls finish, increment the counter; once it
	 * reaches `maxToolSteps`, return `{action:"end"}` to end the loop
	 * gracefully and set a flag on the agent. `send()` checks that flag after
	 * `promptWithRetry` resolves and, if set, asks the model for a final
	 * plain-language summary (no tools) so the user gets a closing reply
	 * instead of a mid-task truncation — same pattern as the empty-reply
	 * fallback.
	 *
	 * The SDK's `Agent` doesn't expose `finishTurn` as a constructor option (it
	 * lives on the internal `AgentLoopConfig`), so we wrap the prototype
	 * `createLoopConfig()` per-instance to attach it. The counter resets on each
	 * fresh `agent.prompt()` (new user turn) but not on `agent.continue()`
	 * (transient-error retry, same logical turn). A `maxToolSteps` of 0 means
	 * unlimited and preserves prior behavior.
	 */
	private applyToolStepCap(agent: Agent): void {
		type ToolStepCapAgent = {
			prompt: Agent["prompt"];
			createLoopConfig: (opts?: unknown) => Record<string, unknown>;
			__toolStepCapHit?: boolean;
			__contextBudgetHit?: boolean;
		};
		// `createLoopConfig` is private in the SDK's declaration but exists on the
		// runtime instance. Use a narrow structural view so the workaround stays
		// isolated here rather than weakening the Agent type elsewhere.
		const target = agent as unknown as ToolStepCapAgent;
		const originalCreateLoopConfig = target.createLoopConfig.bind(agent);
		let steps = 0;

		// Reset the counter at the start of each new user turn. `prompt` is the
		// new-message entry point; `continue` (transient-error retry) does NOT
		// reset, so a retried turn still counts toward the cap. Also clear the
		// hit flag from the previous turn.
		const originalPrompt = agent.prompt.bind(agent);
		target.prompt = ((...args: Parameters<typeof agent.prompt>) => {
			steps = 0;
			// Cumulative budget restarts with a NEW user message (Hermes
			// iteration_budget semantics): it bounds one user turn's work, not the
			// process lifetime. Belt to the turn-end reset's braces — a turn that
			// died before telemetry closed would otherwise leak its count into the
			// next message and abort it instantly.
			this.conversationIterationsStore.delete(agent.sessionId ?? "default");
			target.__toolStepCapHit = false;
			target.__contextBudgetHit = false;
			return originalPrompt(...args);
		}) as typeof agent.prompt;

		target.createLoopConfig = (opts?: unknown) => {
			const config = originalCreateLoopConfig(opts) as Record<string, unknown>;
			const finishTurn: FinishTurn = async (turn) => {
				// The SDK invokes this hook after every assistant response, including a
				// normal text-only final answer. Only responses that actually executed
				// tools count as tool-loop steps.
				if (!turn.toolResults.length) return;

				// CONTEXT BUDGET — checked here because this is the last moment before
				// the next request is built. A single huge tool result (a browser dump,
				// a big file, a log) can push the transcript past the provider's hard
				// limit mid-turn, where compaction-after-the-turn cannot help; the turn
				// then dies with ContextWindowExceededError and the user gets nothing
				// (field report: qwen 204800 → whole turn lost).
				//
				// But stopping is the LAST resort, not the protocol: the user ruled
				// (2026-09-17) that a near-full context must never chop the task — the
				// automatic compaction machinery IS the plan, so run its recovery here,
				// mid-turn, and continue. Only a transcript that genuinely cannot shrink
				// (e.g. recovery itself failed) ends the turn for the summary path.
				const window = agent.state.model.contextWindow || FALLBACK_CONTEXT_WINDOW;
				// Measure against window − output reservation: the provider accepts
				// input + requested_output ≤ window, so reserving 131072 output tokens
				// leaves ~73k of usable input — not the 188k the raw window suggests
				// (field 2026-09-23, the exact failure this line closes).
				const budget = usableContextWindow(window, agent.state.model.maxTokens) - this.compactionReserve();
				if (estimateTokensSafe(agent.state.messages) >= budget) {
					try {
						const recovered = await this.recoverFromContextOverflow(agent);
						if (recovered && estimateTokensSafe(agent.state.messages) < budget) {
							// The running loop owns a snapshot distinct from Agent.state.
							// Replacing only state would send the OLD overflowed transcript.
							turn.context.messages = agent.state.messages.slice();
							console.warn(
								`[engine] context budget reached mid-task (~${estimateTokensSafe(agent.state.messages)} < ${budget} after recovery); compacted in-turn and continuing the task`,
							);
							return;
						}
					} catch (err) {
						console.warn("[engine] in-turn context recovery failed:", err instanceof Error ? err.message : err);
					}
					target.__contextBudgetHit = true;
					console.warn(
						`[engine] context budget reached and recovery could not free room (~${estimateTokensSafe(agent.state.messages)} ≥ ${budget} of ${window}); ending turn for final summary`,
					);
					return { action: "end" };
				}

				const max = this.config.all().general.maxToolSteps ?? 0;
				steps += 1;
				// CUMULATIVE budget (Hermes iteration_budget, ported 2026-11-06):
				// maxToolSteps resets every turn, so a model that keeps finishing
				// and restarting turns runs unbounded — the field shape was 203 LLM
				// calls in 30 minutes with almost no tool output. This counter
				// spans the whole user turn and hard-ends the conversation's loop.
				const cumulativeMax = this.config.all().general.maxIterationsPerTurn ?? 0;
				const convId = agent.sessionId ?? "default";
				if (cumulativeMax > 0) {
					const used = (this.conversationIterationsStore.get(convId) ?? 0) + 1;
					this.conversationIterationsStore.set(convId, used);
					if (used >= cumulativeMax) {
						target.__toolStepCapHit = true;
						console.warn(`[engine] cumulative iteration budget reached (maxIterationsPerTurn=${cumulativeMax}); ending turn for final summary`);
						return { action: "end" };
					}
				}
				if (max <= 0) return; // per-turn cap unlimited
				if (steps < max) return;
				target.__toolStepCapHit = true;
				console.warn(`[engine] tool-loop cap reached (maxToolSteps=${max}); ending turn for final summary`);
				return { action: "end" };
			};
			config.finishTurn = finishTurn;
			return config;
		};
	}

	/** True when the agent's last run ended because the tool-step cap fired. */
	private toolStepCapHit(agent: Agent): boolean {
		return Boolean((agent as Agent & { __toolStepCapHit?: boolean }).__toolStepCapHit);
	}

	/** True when the turn loop was ended early because the context budget ran out. */
	private contextBudgetHit(agent: Agent): boolean {
		return Boolean((agent as Agent & { __contextBudgetHit?: boolean }).__contextBudgetHit);
	}

	/** Tokens held back for the summary + the model's own answer. */
	private compactionReserve(): number {
		// `|| 16_384` guards a stubbed/partially-built settings object:
		// Math.max(undefined, 16_384) is NaN, and a NaN budget silently disables
		// every budget gate (>= NaN is always false — field 2026-11-10, found by
		// the pre-turn gate test when the test stub shipped an empty settings
		// object).
		return Math.max(DEFAULT_COMPACTION_SETTINGS.reserveTokens || 16_384, 16_384);
	}

	private getCachedSkills(): Skill[] {
		// Cache key includes nothing volatile for now; invalidated on config save.
		if (this.skillsCache) return this.skillsCache;
		// Synchronous best-effort: skills are loaded async on first need; if not
		// ready yet, return empty (next session picks them up).
		return [];
	}

	/** Preload skills from disk (called on boot and after config/import changes). */
	async refreshSkills(): Promise<void> {
		const { skills } = await this.skillLoader.list();
		this.skillsCache = skills;
	}

	/** Test an unsaved supplier draft without creating a session or history rows. */
	async testModelConnection(supplier: Supplier, modelId: string): Promise<string> {
		const normalizedModelId = modelId.trim();
		if (!normalizedModelId) throw new Error("请先添加一个模型");
		// Account-login suppliers authenticate through the stored credential, not
		// a pasted key — the「请填写 API Key」requirement does not apply to them.
		if (!supplier.authProvider && !supplier.apiKey.trim()) throw new Error("请填写 API Key");

		const agent = new Agent({
			initialState: {
				systemPrompt: "You are a connection test. Reply with exactly: OK",
				model: this.buildModel(supplier, normalizedModelId),
				tools: [],
			},
			streamFn: (model, context, options) =>
				this.models.streamSimple(model, context, { ...options, timeoutMs: 30_000 }),
			getApiKey: () => this.apiKeyFor(supplier),
		});

		let reply = "";
		const unsubscribe = agent.subscribe((event: AgentEvent) => {
			if (event.type === "message_end" && (event.message as { role?: string }).role === "assistant") {
				reply += extractText(event.message);
			}
		});
		try {
			await agent.prompt("Reply with exactly: OK");
			if (agent.state.errorMessage) throw new Error(loginGuidanceOf(agent.state.errorMessage) ?? agent.state.errorMessage);
			return reply.trim() || "连接成功";
		} finally {
			unsubscribe();
			agent.abort();
		}
	}

	/**
	 * Set the global default model WITHOUT invalidating sessions: in-flight IM
	 * streams and running tasks must not be aborted by a lightweight dropdown
	 * gesture. Cached non-streaming sessions without a pin are live-patched so
	 * the very next send uses the new default; everything else picks it up on
	 * its natural rebuild (resolveForConversation re-reads config each build).
	 */
	setDefaultModel(supplierId: string, modelId: string): ReturnType<ConfigStore["all"]> {
		const supplier = this.findSupplier(supplierId);
		if (!supplier) throw new Error(`Unknown supplier "${supplierId}"`);
		if (!supplier.enabled) throw new Error(`Supplier "${supplier.name}" is disabled`);
		if (!this.supplierHasModel(supplier, modelId)) {
			throw new Error(`Model "${modelId}" not in supplier "${supplier.name}"`);
		}
		this.config.update({ model: { defaultSupplierId: supplierId, defaultModelId: modelId } });
		const model = this.resolveModel(supplier, modelId);
		for (const [conversationId, agent] of this.sessions) {
			if (agent.state.isStreaming) continue;
			if (this.history.getModelOverride(conversationId)) continue; // pinned conversations keep their model
			agent.state.model = model;
			agent.state.thinkingLevel = (supplier.modelThinkingLevel?.[modelId] ?? "off") as ThinkingLevel;
			agent.getApiKey = () => this.apiKeyFor(supplier);
		}
		return this.config.all();
	}

	/** Switch a conversation's model (live, keeps transcript) and persist it. */
	/** Does this supplier offer modelId? Config array, or the registry for account-login suppliers. */
	private supplierHasModel(supplier: Supplier, modelId: string): boolean {
		if (supplier.models.includes(modelId)) return true;
		if (supplier.authProvider) return this.models.getModel(supplier.authProvider, modelId) !== undefined;
		return false;
	}

	setConversationModel(conversationId: string, supplierId: string, modelId: string): void {
		const supplier = this.findSupplier(supplierId);
		if (!supplier) throw new Error(`Unknown supplier "${supplierId}"`);
		if (!supplier.enabled) throw new Error(`Supplier "${supplier.name}" is disabled`);
		if (!this.supplierHasModel(supplier, modelId)) {
			throw new Error(`Model "${modelId}" not in supplier "${supplier.name}"`);
		}
		const agent = this.getOrCreateSession(conversationId);
		agent.state.model = this.buildModel(supplier, modelId);
		agent.state.thinkingLevel = (supplier.modelThinkingLevel?.[modelId] ?? "off") as ThinkingLevel;
		agent.getApiKey = () => this.apiKeyFor(supplier);
		this.history.ensureConversation(conversationId, null);
		this.history.setModelOverride(conversationId, supplierId, modelId);
	}

	/** Drop a conversation's model pin so it follows the global default again (live, keeps transcript). */
	clearConversationModel(conversationId: string): void {
		const agent = this.getOrCreateSession(conversationId);
		// Validate/build BEFORE the DB write (same discipline as setConversationModel):
		// after clearing, the pin no longer wins, so this is exactly resolveDefaultModel.
		// resolveModel (not buildModel) to match the rebuild path's info-cache enrichment.
		const resolved = this.resolveDefaultModel();
		const model = this.resolveModel(resolved.supplier, resolved.modelId);
		this.history.ensureConversation(conversationId, null);
		this.history.clearModelOverride(conversationId);
		// Apply to the live session so the very next send already uses the global default.
		agent.state.model = model;
		agent.state.thinkingLevel = (resolved.supplier.modelThinkingLevel?.[resolved.modelId] ?? "off") as ThinkingLevel;
		agent.getApiKey = () => this.apiKeyFor(resolved.supplier);
	}

	async send(agent: Agent, message: string, ctx?: SendCtx): Promise<SendResult> {
		const conversationId = agent.sessionId ?? "default";
		// P1 WorkSession wiring (design §11: "work:<id> 直驱 pi-agent-core Agent，
		// 替换 durable work 路径"): work sessions bypass the durable runtime and
		// run the bare Agent with CCL-ledger context below. The durable kernel
		// keeps owning EVERY other conversation exactly as before — recovery for
		// work is WorkService's recoverWorking + 恢复简报, not durable redrive.
		const isWork = isWorkConversation(conversationId);
		// NOTE: beginTurn deliberately does NOT run before this branch. Under
		// durable, `send` is queue admission: a second message for the same
		// conversation waits for the running turn, so resetting here would erase
		// the ACTIVE loop's history (review finding) and hand the runaway a fresh
		// budget. Durable opens/closes the window in its execute() hooks.
		// Legacy / pi-session have no such queue: `send` IS the execution, so the
		// window opens here and closes when the turn settles below.
		if (this.opts.kernel === "durable" && !ctx?.ephemeral && !isWork) {
			if (!this.durableRuntime) throw new Error("Durable runtime is unavailable; refusing to replay through legacy");
			return this.durableRuntime.send(agent, message, ctx);
		}
		this.progress.beginTurn(conversationId);

		const existing = this.history.getConversation(conversationId);
		this.history.ensureConversation(conversationId, existing?.title ?? deriveTitle(message));
		// Adopt the channel's own name for the chat when it supplies one (group
		// title), so the admin can name a group the only way they can — by name.
		// Only for non-local chats: the console's own titles stay user-facing.
		const channelName = ctx?.conversationName?.trim();
		if (channelName && channelName !== existing?.title && !isLocalConversation(conversationId)) {
			this.history.setConversationName(conversationId, channelName);
		}
		// Persist the user turn. Images ride along for THIS turn only (they go to the
		// live model, not the text transcript), so mark them in the stored line.
		const imageNote = ctx?.images?.length ? `\n[附带 ${ctx.images.length} 张图片]` : "";
		let inboundRowId: string | undefined;
		if (!ctx?.ephemeral) {
			inboundRowId = this.history.appendMessage(conversationId, "user", message + imageNote).id;
			ctx?.onPersist?.(conversationId); // user turn now persisted → refresh this conversation live
		}

		// Expose the channel's file-sender to the provide_document tool for this
		// turn only (cleared in the finally below). Tools resolve it live via the
		// closure passed into buildTools.
		if (ctx?.sendFile) this.turnSendFile.set(conversationId, ctx.sendFile);
		if (ctx?.sendImage) this.turnSendImage.set(conversationId, ctx.sendImage);
		// A turn that arrives WITHOUT verified sender metadata must never inherit
		// the previous sender's identity (roles are per-person, and one group
		// conversation serves many senders).
		if (ctx?.actor) this.turnActor.set(conversationId, { ...ctx.actor, text: message });
		else if (!isLocalConversation(conversationId)) this.turnActor.delete(conversationId);
		// Review 94189d6f P3: snapshot the turn-scoped context the narration
		// guard's continuation will need — the turn's finally deletes these maps
		// BEFORE the guard runs, and a continuation without them degrades to
		// viewer RBAC with no authorization/memory/file channels.
		this.turnActorsSaved.set(conversationId, ctx?.actor ? { ...ctx.actor, text: message } : undefined);
		this.turnSendFileSaved.set(conversationId, ctx?.sendFile);
		this.turnSendImageSaved.set(conversationId, ctx?.sendImage);
		// The requester's original text, for the admin one-shot authorization
		// flow: a role-refusal registers it as the pending request to replay.
		// Cleared in the finally like the other per-turn state.
		this.turnUserMessage.set(conversationId, message);
		// Fresh length-give-up flag for THIS user turn: promptWithRetry sets it on a
		// give-up, the deterministic-reply block below consumes it. It must survive
		// the try/finally (a finally-time delete ran BEFORE the reply classification
		// and silently cleared the signal), so reset at turn start instead.
		this.lengthEmptyGiveUps.delete(conversationId);

		// Person/conversation memory is turn-scoped (one group serves many
		// senders, so it cannot live in the cached system prompt). Build the
		// verified scope context for both the turn-memory prefix and the
		// knowledge-search filter.
		const memoryCtx = deriveMemoryContext(ctx?.actor, conversationId);
		this.turnMemoryContext.set(conversationId, memoryCtx);
		this.turnMemorySaved.set(conversationId, { ...memoryCtx });
		// First sign of life for the stall watchdog — every event below refreshes it.
		this.touchActivity(conversationId);
		// P1 WorkSession: the ledger owns cross-turn memory — reseed the transcript
		// from the ledger bundle so an in-process session never accumulates turns
		// (design §6.4: the transcript is ONE turn's execution site). Also drops
		// any stale digest buffer a previous commit-less turn could have left.
		if (isWork && this.opts.contextStore) {
			this.workToolDigests.delete(conversationId);
			try {
				const bundle = this.workSessionBundle(conversationId, agent.state.systemPrompt, agent.state.model);
				if (bundle) agent.state.messages = bundle.messages;
			} catch (err) {
				console.warn("[engine] work bundle assembly failed:", err instanceof Error ? err.message : err);
			}
		}

		// PRE-TURN BUDGET GATE — context management is a STRUCTURAL guarantee, not
		// a failure response. Field 2026-11-10 night: a follow-up injected into a
		// day-long browser-automation worker (wmwah83bd2fi) started its turn on a
		// ~200k-token transcript, burned 61 minutes in compact/truncate/retry, and
		// died on the 204800 wall anyway (morning: the same snowball killed
		// wmwa17jwdcs28). A turn must never START over budget: shrink FIRST
		// (compaction → fit check → outright truncation, with honest failure), so
		// the first request runs on a transcript that fits. The mid-turn
		// finishTurn gate is the second line; promptWithRetry's overflow recovery
		// the third. Cheap when under budget: one estimate pass.
		{
			const window = agent.state.model.contextWindow || FALLBACK_CONTEXT_WINDOW;
			const budget = usableContextWindow(window, agent.state.model.maxTokens) - this.compactionReserve();
			const beforeGate = estimateTokensSafe(agent.state.messages);
			if (beforeGate >= budget) {
				console.warn(`[engine] pre-turn budget gate: transcript ~${beforeGate} >= ${budget} — shrinking before the first request`);
				try {
					await this.recoverFromContextOverflow(agent);
				} catch (err) {
					// Never block the turn here: the in-turn gates below remain.
					console.warn("[engine] pre-turn shrink failed (in-turn gates remain):", err instanceof Error ? err.message : err);
				}
			}
		}

		// Telemetry: one row per turn, written when the turn settles below. The id is
		// minted here so tool calls made during this turn can be linked to it.
		const turnId = this.telemetry ? randomUUID() : undefined;
		const turnStartedAt = Date.now();
		const turnCorrection = looksLikeCorrection(message);
		if (turnId) this.turnIds.set(conversationId, turnId);

		// Every assistant message_end of this turn, in order — the
		// trailing-draft rescue below reads it once the loop settles.
		const assistantDrafts: { text: string; toolNames: string[] }[] = [];
		let reply = "";
		const unsubscribe = agent.subscribe((event: AgentEvent) => {
			if (inboundRowId && event.type === "message_end" && event.message.role === "user") {
				this.userRows.set(event.message, inboundRowId);
				inboundRowId = undefined;
			}
			// Any SDK event (stream deltas, message ends, tool calls) is life.
			this.touchActivity(conversationId);
			if (event.type === "message_end" && (event.message as { role?: string }).role === "assistant") {
				const msg = event.message as { content?: unknown; stopReason?: string };
				const parts = Array.isArray(msg.content) ? (msg.content as { type?: string }[]) : [];
				const types = parts.map((p) => p.type).join(",") || "(empty)";
				const text = extractText(event.message);
				const toolNames = parts.filter((p) => p.type === "toolCall").map((p) => (p as { name?: string }).name ?? "");
				console.log(`[engine] assistant msg: stopReason=${msg.stopReason ?? "∅"} parts=[${types}] textLen=${text.length} toolCalls=${toolNames.length}`);
				// Only the FINAL assistant message of the turn is the reply sent to the
				// channel — intermediate step narrations ("我现在去查…", "让我想想…") are
				// progress, not the answer. Accumulating them produced a wall of text and
				// leaked English reasoning into a Chinese reply, so keep just the latest.
				reply = text;
				assistantDrafts.push({ text, toolNames });
			}
		});

		let hardError: string | undefined;
		let retries = 0;
		let capHit = false;
		let contextBudgetHit = false;
		// Which last-resort path produced the reply, if any. Tracked explicitly
		// rather than sniffed from the text: telemetry's job is to be accurate.
		let askedForSummary = false;
		let deterministic = false;
		let degenerate = false;
		let undeliveredSteer = false;
		// Hoisted for the narration guard below: its continuation re-drives the
		// same effective input through the same host when the SDK refuses to
		// continue from a completed assistant tail.
		let host: SessionHost | undefined;
		let effectiveMessage = message;
		try {
			effectiveMessage = this.withConversationContext(conversationId, this.withTurnMemoryPrefix(conversationId, memoryCtx, message));
			host = await this.ensureHost(agent, conversationId);
			retries = await this.promptWithRetry(agent, host, conversationId, effectiveMessage, ctx?.images);
		} catch (err) {
			// Login-shaped failures get actionable Chinese guidance (review H4) at
			// this bubble-up point; everything else keeps its original message.
			hardError = loginGuidanceOf(err) ?? (err instanceof Error ? err.message : String(err));
			console.error(`[engine] prompt failed for ${conversationId}:`, err);
		} finally {
			// A terminal provider failure, cap, or abort can exit before polling
			// steering. Do not replay those queued instructions on a later task.
			undeliveredSteer = agent.hasQueuedMessages();
			agent.clearSteeringQueue();
			unsubscribe();
			this.turnSendFile.delete(conversationId);
			this.turnSendImage.delete(conversationId);
			this.turnActor.delete(conversationId);
			this.turnUserMessage.delete(conversationId);
			this.turnMemoryContext.delete(conversationId);
			this.turnActivity.delete(conversationId);
			// Legacy / pi-session close their progress window here (durable does it
			// in execute()'s finally). Keeps idle processes from accumulating state
			// and stops a later turn from inheriting a stale window.
			this.progress.endTurn(conversationId);
			await this.computer?.release(conversationId);
		}

		// TRAILING-DRAFT RESCUE (field 2026-11-13, box work window): the model
		// regularly emits its full deliverable (巡检报告正文) alongside a
		// bookkeeping call — manage_work set_progress / add_lesson or
		// save_to_knowledge — and then closes the turn with a short sign-off
		// ("…报告已推群…[[NEXT_CHECK]]: …"). Only the LAST assistant text is
		// the reply, so the report was silently discarded while the sign-off's
		// unconfirmed "已推群" claim went out instead. A step whose only tool
		// calls are bookkeeping can never justify superseding a substantial
		// text, so when the last such step still has a substantial draft
		// pending and the final text is shorter, prepend the draft — closing
		// markers ([[NEXT_CHECK]] etc.) stay at the tail where the window
		// parser expects them. Any non-bookkeeping tool call resets the pending
		// draft (narration ahead of run_command/browser calls stays
		// suppressed), and a substantial FINAL text already is the deliverable
		// (nothing merged — normal chat behavior unchanged).
		{
			let pendingDraft = "";
			for (const step of assistantDrafts) {
				// A text-only step (the closing sign-off itself, or an empty
				// thinking tail) never resets the pending draft — the final
				// message HAS no tool calls, and it must not un-rescue itself.
				if (step.toolNames.length === 0) continue;
				if (!step.toolNames.every((name) => BOOKKEEPING_NOTE_TOOLS.has(name))) pendingDraft = "";
				else if (step.text.trim().length >= SUBSTANTIAL_DRAFT_MIN) pendingDraft = step.text.trim();
			}
			const finalTrim = reply.trim();
			if (pendingDraft && finalTrim.length < pendingDraft.length && !finalTrim.includes(pendingDraft)) {
				console.log(`[engine] trailing draft rescue: prepending ${pendingDraft.length}-char deliverable ahead of the ${finalTrim.length}-char closing text`);
				reply = finalTrim ? `${pendingDraft}\n\n${finalTrim}` : pendingDraft;
			}
		}

		const errorMessage = agent.state.errorMessage;

		// TOOL-LOOP SAFETY CAP — if the SDK ended the turn early because maxToolSteps
		// was reached, the model was mid-task and likely left a narration ("正在登录...")
		// rather than an outcome. Force a no-tools final summary so the user gets a
		// clear status (what succeeded, what's left, what they need to provide).
		capHit = this.toolStepCapHit(agent);
		contextBudgetHit = this.contextBudgetHit(agent);
		if ((capHit || contextBudgetHit) && !hardError) {
			askedForSummary = true;
			const capSummary = await this.finalSummary(agent);
			const max = this.config.all().general.maxToolSteps ?? 0;
			if (contextBudgetHit) {
				// The budget gate already tried in-turn compaction and could not free
				// room. Surface that plainly — but honestly: what ended is THIS run,
				// not the task (field 2026-09-24: the old "本次任务在此结束" was flat
				// wrong — the scheduled task kept going and completed afterwards).
				const notice =
					"⚠️ 上下文已接近模型上限，自动压缩也没能腾出足够空间——本次执行到此暂停，任务尚未完成。\n\n" +
					"接下来：定时任务会在下次触发时自动继续（会话压缩后接着做）；也可发 `/compact` 压缩本会话后发「继续」，或 `/new` 开新会话重发任务。\n\n" +
					"以下是本轮已完成的进展：";
				reply = capSummary?.trim() ? `${notice}\n\n${capSummary}` : notice;
			} else {
				reply = formatCapHitReply(max, capSummary);
			}
		}

		// GUARANTEED FINAL REPLY — a virtual employee must always answer, success or
		// failure. The turn may end with no visible text (task failed, relay cut the
		// stream, model ended on a thinking-only message). In that case ask the model
		// for a plain-language outcome summary first; it knows what it tried.
		if (!reply.trim() && !hardError) {
			askedForSummary = true;
			const summary = await this.finalSummary(agent);
			if (summary) reply = summary;
		}

		// Last resort: model/relay unreachable or still empty — emit a deterministic
		// reply so the user is never left waiting in silence. An in-turn login
		// failure (agent.state.errorMessage carries text only) gets the same
		// re-login guidance mapped as a thrown ModelsError would (review H4).
		if (!reply.trim()) {
			deterministic = true;
			// A give-up after repeated length-truncated empty runs has no thrown
			// error, but it IS a context-length failure — classify it so the user
			// gets /new guidance, not the misleading "model service unavailable" line.
			const lengthGiveUp = this.lengthEmptyGiveUps.has(conversationId);
			const cause =
				hardError ||
				(errorMessage ? loginGuidanceOf(errorMessage) ?? errorMessage : undefined) ||
				(lengthGiveUp ? LENGTH_EMPTY_OVERFLOW_CAUSE : undefined);
			// Consume-on-read so a give-up that never sends again cannot leak the id
			// (review P3-2); the next send resets it anyway, but eval/dropped turns do not.
			if (lengthGiveUp) this.lengthEmptyGiveUps.delete(conversationId);
			reply = this.deterministicFailure(cause);
			console.warn(`[engine] no reply produced for ${conversationId}; emitted deterministic failure (${cause || "no error reported"})`);
		}

		// DEGENERATE-REPLY GUARD (field 2026-10-16): a length-starved model can
		// still emit fragment soup — non-empty is not the same as valid. Run ONE
		// final-summary attempt; if that is fragments too, fall back to the
		// honest deterministic failure so garbage is never pushed nor persisted:
		// HISTORY (what future sessions rehydrate) keeps the fallback text. The
		// live SDK transcript still carries the fragment turn until compaction
		// digests it — same profile as the existing empty-run path.
		if (!deterministic && isDegenerateReplyText(reply)) {
			degenerate = true;
			askedForSummary = true;
			console.warn(`[engine] degenerate reply detected for ${conversationId} (len=${reply.length}) — asking for a final summary before delivery`);
			const summary = await this.finalSummary(agent);
			if (summary && !isDegenerateReplyText(summary)) {
				reply = summary;
			} else {
				deterministic = true;
				const cause = hardError || (errorMessage ? loginGuidanceOf(errorMessage) ?? errorMessage : undefined);
				reply = this.deterministicFailure(cause);
			}
		}

		// NARRATION GUARD (field 2026-11-10): a turn that made ZERO tool calls and
		// ended on pure process narration (「好的，我来查…先确认一下当前环境和可用
		// 工具：」 then stop — nothing executed) must not deliver that narration as
		// the task's result. The gate is intentionally on the OUTPUT shape, not the
		// input: the old looksLikeTask/looksLikeImperative gate missed ordinary
		// instructions like 「帮我查一下这笔流水…的下单日志」 (39 chars, no listed
		// task verb), and the narration sailed through every gate. Force ONE
		// continuation; if the model still takes no action, drop BOTH narration
		// texts entirely (no push, no history — fake progress must never be quoted
		// back or imitated later) and return only the honest system notice via a
		// narrationSuppressed result. Exactly one continuation — never a loop
		// (flood-loop lesson). Turns that failed honestly (deterministic), were
		// cap/budget-paused, errored, or deliberately stopped stay untouched;
		// ephemeral side passes (eval/learn) are not user turns at all.
		let narrationSuppressed = false;
		let narrationNoted = false;
		if (!ctx?.ephemeral && !hardError && !deterministic && !capHit && !contextBudgetHit
			&& !this.turnAborts.has(conversationId)
			&& (this.turnToolCalls.get(conversationId) ?? 0) === 0 && isProcessNarration(reply)) {
			console.warn(`[engine] narration guard: zero-tool narration for ${conversationId} — continuing once`);
			// Review 94189d6f P3: the continuation runs AFTER the turn's finally
			// deleted the turn-scoped context (actor/memory/sendFile) — without
			// re-registration the continuation loses RBAC identity (viewer),
			// authorization pending state, and memory scoping. Re-populate the
			// snapshots captured before the cleanup; cleared again in the guard's
			// own finally.
			const savedActor = this.turnActorsSaved.get(conversationId);
			const savedMemory = this.turnMemorySaved.get(conversationId);
			const savedSendFile = this.turnSendFileSaved.get(conversationId);
			const savedSendImage = this.turnSendImageSaved.get(conversationId);
			if (savedActor) this.turnActor.set(conversationId, savedActor);
			if (savedMemory) this.turnMemoryContext.set(conversationId, savedMemory);
			if (savedSendFile) this.turnSendFile.set(conversationId, savedSendFile);
			if (savedSendImage) this.turnSendImage.set(conversationId, savedSendImage);
			let continuedReply = "";
			const guardUnsubscribe = agent.subscribe((event: AgentEvent) => {
				if (event.type === "message_end" && (event.message as { role?: string }).role === "assistant") {
					continuedReply = extractText(event.message);
				}
			});
			try {
				this.stripDanglingAssistant(agent);
				try {
					await this.safeContinue(agent);
				} catch (err) {
					const text = err instanceof Error ? err.message : String(err);
					if (!text.startsWith("Cannot continue")) throw err;
					// A completed narration tail is not a resumable anchor (the SDK
					// refuses assistant-role continuation) — replay the instruction,
					// the same fallback promptWithRetry uses.
					const visionImages: ImageContent[] | undefined =
						ctx?.images?.length && agent.state.model.input.includes("image")
							? ctx.images.map((img) => ({ type: "image" as const, data: img.data, mimeType: img.mimeType }))
							: undefined;
					await this.driveTurn(host, agent, effectiveMessage, visionImages);
				}
			} catch (err) {
				// Fail-open: a broken continuation must not swallow the turn. The
				// notice below still tells the user no real action happened.
				console.warn("[engine] narration guard continuation failed:", err instanceof Error ? err.message : err);
			} finally {
				guardUnsubscribe();
				// The continuation's stream touches re-populated turnActivity after
				// the turn's cleanup above; drop it again so an idle process keeps
				// accumulating no per-conversation state. The re-populated turn
				// context maps go with it — no state survives the guard.
				this.turnActivity.delete(conversationId);
				this.turnActor.delete(conversationId);
				this.turnMemoryContext.delete(conversationId);
				this.turnSendFile.delete(conversationId);
				this.turnSendImage.delete(conversationId);
				this.turnActorsSaved.delete(conversationId);
				this.turnMemorySaved.delete(conversationId);
				this.turnSendFileSaved.delete(conversationId);
				this.turnSendImageSaved.delete(conversationId);
			}
			if (continuedReply.trim()) reply = continuedReply;
			// Review adaf0751 P2-C: an abort landing DURING the continuation owns
			// the turn's delivery — neither narration branch may rewrite it.
			if ((this.turnToolCalls.get(conversationId) ?? 0) === 0 && !this.turnAborts.has(conversationId)) {
				// Still no action. User ruling 2026-11-10: narration is optional,
				// the RESULT is what matters — the heuristic may force a retry but
				// must never gamble a delivery. Only the structurally certain
				// dangling shape (ends mid-sentence on 「…：」/「来执行」, so it can
				// never BE a result) is suppressed; anything else is delivered with
				// the honest notice appended (narrationNoted), so a real blocker or
				// answer survives while settlements stay honest about zero action.
				if (isDanglingNarration(reply)) {
					narrationSuppressed = true;
					reply = NARRATION_GUARD_NOTICE;
				} else if (isProcessNarration(reply)) {
					narrationNoted = true;
					reply = `${reply}\n\n${NARRATION_GUARD_NOTICE}`;
				}
			}
		}

		// Add delivery status only after choosing the outcome: it must neither
		// mask an empty reply's failure nor be overwritten by a final summary.
		if (undeliveredSteer) {
			reply += "\n\n⚠️ 有中途指令尚未送达模型，本轮已结束，请重新发送。";
		}
		reply = reply.trim();

		// LEGACY SETTLE-GATE — the engine-layer equivalent of the pi-session
		// ve-settle-gate extension (kernel = "legacy" has no extension runtime).
		// The [[TASK_DONE]] marker is the only CONTENT gate: it is taught
		// exclusively by the autonomous/work prompt paths (work.ts,
		// autonomous.ts) — ordinary IM prompts never contain it, so a normal
		// reply is a natural no-op, exactly like the other two kernels.
		// legacyGateEligible adds the TURN-level skips: a turn that already
		// carries a system decision (abort, tool-step cap, context budget,
		// narration guard, undelivered steer) must never be re-driven — agent
		// .prompt builds a FRESH AbortController, so gating an aborted turn
		// would resurrect it, and gating a cap-hit turn would open a new tool
		// loop after the safety cap fired (review 3ff3d67d P1-2/P2-1).
		let settleVerifyRounds = 0;
		let settleReleasedAtCap = false;
		if (legacyGateEligible({
			kernel: this.opts.kernel,
			ephemeral: ctx?.ephemeral,
			hardError,
			deterministic,
			capHit,
			contextBudgetHit,
			aborted: this.turnAborts.has(conversationId),
			narrationSuppressed,
			narrationNoted,
			undeliveredSteer,
		})) {
			const gated = await this.legacySettleGate.run({
				conversationId,
				reply,
				enabled: true,
				drive: (instruction) => this.gateTurn(agent, conversationId, instruction),
			});
			reply = gated.reply.trim();
			settleVerifyRounds = gated.verifyRounds;
			settleReleasedAtCap = gated.releasedAtCap;
			if (settleVerifyRounds > 0 || settleReleasedAtCap) {
				console.warn(`[settle-gate] legacy ${conversationId}: verifyRounds=${settleVerifyRounds} releasedAtCap=${settleReleasedAtCap}`);
			}
		}
		if (!ctx?.ephemeral) {
			// Suppressed narration is not employee speech: leave no assistant row
			// (the channel receives only the system notice above), so a later turn
			// can never rehydrate or imitate fake progress.
			if (!narrationSuppressed) {
				this.history.appendMessage(conversationId, "assistant", reply);
			}
			ctx?.onPersist?.(conversationId); // assistant reply now persisted → refresh this conversation live
		}
		// P1 WorkSession: commit the turn to the ledger (request + buffered tool
		// digests + reply), then let the ledger compact itself. Best-effort — the
		// ledger is the NEXT window's context, never this reply's delivery path.
		if (isWork && !ctx?.ephemeral) {
			await this.commitWorkTurn(conversationId, message, reply, agent, deterministic, narrationSuppressed, narrationNoted);
		}

		// Context management: summarize old turns once the transcript approaches
		// the model's context window (IM chats run indefinitely). Best-effort —
		// compaction must never break message delivery. When the budget gate just
		// paused this run the transcript is PROVABLY over threshold — force the
		// compaction (forced cut + chained summary) so the next trigger of the
		// task starts under budget and can continue instead of hitting the same
		// wall (user ruling 2026-09-24: context nearing full → auto-compact →
		// keep going; stopping the task is never the plan).
		try {
			await this.compactWithLife(agent, contextBudgetHit).then((r) => r.compacted);
		} catch (err) {
			console.warn("[engine] compaction failed:", err);
		}

		// The abort marker is consumed by telemetry below — read it FIRST so the
		// reason can ride the returned error in Chinese (field 2026-11-08: the
		// user got 「执行未完成：This operation was aborted」 because the watchdog's
		// knowledge of WHY it stopped never reached the delivered text).
		const abortReason = this.turnAborts.get(conversationId);
		this.recordTurnTelemetry({
			conversationId,
			turnId,
			startedAt: turnStartedAt,
			reply,
			hardError,
			agentError: errorMessage,
			retries,
			capHit,
			contextBudgetHit,
			askedForSummary,
			deterministic,
			degenerate,
			narrationSuppressed,
			narrationNoted,
			correction: turnCorrection,
			actor: ctx?.actor,
		});

		// deterministic=true marks the model-service-stalled case (no content after
		// retries; the reply is the canned apology). Chain runners use it to PAUSE
		// and wait for an admin instead of burning budget on turns that will fail
		// the same way (field 2026-10-05).
		let outError = hardError ?? (errorMessage ? loginGuidanceOf(errorMessage) ?? errorMessage : undefined);
		if (abortReason) {
			// A turn WE aborted carries an honest Chinese reason; the SDK's bare
			// "This operation was aborted" tells the user nothing. The English
			// text stays in parentheses for greppability against main.log.
			// Review e6c6fd82 #4: a retry-backoff abort exits promptWithRetry
			// CLEANLY (no throw → no error) — without this fill the turn would
			// end as silence-as-success with no explanation at all.
			const described = describeAbortReason(abortReason);
			if (described) outError = outError ? `${described}（系统错误：${outError}）` : described;
		}

		// Post-turn verbatim sedimentation (user ruling 2026-11-24): store the
		// person's raw input, no LLM/generalization. Fire-and-forget AFTER delivery
		// & telemetry; ephemeral eval turns and suppressed-narration turns skip it.
		if (!ctx?.ephemeral && !narrationSuppressed) {
			this.autoSedimentTurn({
				conversationId,
				actor: ctx?.actor,
				hardError: outError,
				deterministic,
				userText: message,
			});
		}

		return { reply, error: outError, deterministic, narrationSuppressed, narrationNoted };
	}

	/** One tool call, linked to the turn that made it. Never throws. On a
	 * work:<id> conversation it also appends to the buffered digest drafts
	 * (work-ledger.ts toolDigestDraft): the turn-end commit writes them as
	 * tool-digest rows in call order. */
	private recordToolTelemetry(
		conversationId: string,
		event: { name: string; durationMs: number; ok: boolean; refused?: boolean; refusedCapability?: string; error?: string; fingerprint?: string; argsBrief?: string; resultBrief?: string },
	): void {
		this.touchActivity(conversationId); // tool start/end — life, even without telemetry
		if (event.fingerprint) this.noteToolProgress(conversationId, event.fingerprint, event.name);
		// The turn's tool count is turn bookkeeping (the narration guard reads it
		// to prove zero action), not telemetry — count even without a store.
		this.turnToolCalls.set(conversationId, (this.turnToolCalls.get(conversationId) ?? 0) + 1);
		// P1 WorkSession: every tool call on a work:<id> turn becomes a digest
		// draft. The wrapper layer already bounded+masked the briefs; collection
		// failures are swallowed — a digest must never break the call it observes.
		if (isWorkConversation(conversationId) && this.opts.contextStore) {
			try {
				const buffer = this.workToolDigests.get(conversationId) ?? [];
				buffer.push(toolDigestDraft(conversationId, Date.now(), event));
				this.workToolDigests.set(conversationId, buffer);
			} catch (err) {
				console.warn("[engine] work tool digest buffering failed:", err instanceof Error ? err.message : err);
			}
		}
		if (!this.telemetry) return;
		try {
			this.telemetry.recordTool({ ...event, conversationId, turnId: this.turnIds.get(conversationId) });
		} catch (err) {
			console.warn("[engine] telemetry tool write failed:", err instanceof Error ? err.message : err);
		}
	}

	/**
	 * Feed one tool outcome to the progress watchdog and run its escalations.
	 *
	 * L1 (nudge): a stalled window closed — log it (observation; a correction
	 * injection is a later slice). L2 (soft-stop): a second consecutive window
	 * with no new work — abort the turn through the SAME path the stall
	 * watchdog uses, with an honest abort reason. Any new fingerprint resets
	 * the level to zero inside the watchdog, so a task that started moving
	 * again is never touched.
	 */
	private noteToolProgress(conversationId: string, fingerprint: string, toolName?: string): void {
		// Defensive: a watchdog failure must never break the tool call it merely
		// observes. `general` is optional in some host configs, so the whole
		// evaluation is wrapped rather than relying on optional chaining alone.
		let cfg: { enabled?: boolean; stallWindowMs?: number } | undefined;
		try {
			cfg = this.config.all()?.general?.progressWatchdog;
		} catch {
			return;
		}
		if (cfg?.enabled === false) return;
		let verdict: ReturnType<ProgressWatchdog["touch"]>;
		try {
			// Field 2026-11-06 (b605b244 soft-stopped while waiting for a login
			// script): a running background process makes the repeated
			// "manage_process poll -> 仍在运行" fingerprint a LEGAL wait. Feed the
			// watchdog that fact so it defers instead of aborting the turn.
			const hasRunningBackground = this.inventoryBackgroundProcesses(conversationId).length > 0;
			verdict = this.progress.touch(conversationId, fingerprint, { hasRunningBackground, toolName });
		} catch {
			return; // observing must never become a failure mode
		}
		if (verdict === "identical-loop" || verdict === "cycle-loop") {
			// COUNT-based (field 2026-11-06): the same call — or a repeating
			// multi-call cycle — is all this conversation has produced. Waiting for
			// the time window means minutes of visible spinning; abort now with an
			// honest reason the user can act on.
			const what = verdict === "cycle-loop" ? "重复的多步循环（同样的几步反复执行）" : "同一次调用被反复执行";
			console.warn(`[engine] progress watchdog: ${verdict} — ${what} — soft-stop — ${conversationId} | ${this.turnStallSnapshot(conversationId)}`);
			this.noteRunawayStop(conversationId);
			this.markTurnAbort(conversationId, "runaway");
			this.abortSession(conversationId);
		} else if (verdict === "deferred") {
			console.warn(`[engine] progress watchdog: background process still running; soft-stop deferred — ${conversationId}`);
		} else if (verdict === "nudge") {
			console.warn(`[engine] progress watchdog: no new tool outcome in ${cfg?.stallWindowMs ?? 300_000}ms (L1 nudge) — ${conversationId}`);
		} else if (verdict === "soft-stop") {
			console.warn(`[engine] progress watchdog: stalled again after nudge (L2 soft-stop) — ${conversationId} | ${this.turnStallSnapshot(conversationId)}`);
			this.noteRunawayStop(conversationId);
			this.markTurnAbort(conversationId, "runaway");
			this.abortSession(conversationId);
		}
	}

	/**
	 * Write the turn's outcome row. Best-effort: a telemetry failure must never
	 * turn a delivered reply into an error, so everything is swallowed.
	 */
	private recordTurnTelemetry(input: {
		conversationId: string;
		turnId?: string;
		startedAt: number;
		reply: string;
		hardError?: string;
		agentError?: string;
		retries: number;
		capHit: boolean;
		contextBudgetHit: boolean;
		askedForSummary: boolean;
		deterministic: boolean;
		degenerate?: boolean;
		narrationSuppressed?: boolean;
		narrationNoted?: boolean;
		correction: boolean;
		actor?: InboundActor;
	}): void {
		const { conversationId, turnId } = input;
		this.turnIds.delete(conversationId);
		const toolCalls = this.turnToolCalls.get(conversationId) ?? 0;
		this.turnToolCalls.delete(conversationId);
		// The cumulative iteration budget is per USER TURN: it ends here, with the
		// turn's telemetry. (A new message re-decides; see conversationIterations.)
		this.conversationIterationsStore.delete(conversationId);
		const abortReason = this.turnAborts.get(conversationId);
		this.turnAborts.delete(conversationId);
		// Evaluation runs are excluded from telemetry on purpose: the improvement
		// loop reads these numbers, and measuring its own experiments would corrupt
		// the very signal it is trying to improve.
		if (!this.telemetry || !turnId || inferConversationOrigin(conversationId) === "eval") return;
		try {
			const errorText = input.hardError ?? input.agentError ?? undefined;
			const emptyReply = !input.reply.trim();
			// Status precedence: a hard error wins; then an explicitly aborted turn;
			// then degenerate (the ROOT event — detected fragment output — even when
			// the deterministic fallback delivered it); then deterministic failure
			// without degeneration; then the summary path; else ok.
			let status: TurnStatus = "ok";
			if (errorText) status = "error";
			else if (abortReason) status = "aborted";
			else if (input.degenerate) status = "degenerate_reply";
			else if (input.deterministic) status = "deterministic_failure";
			else if (input.narrationSuppressed) status = "narration_suppressed";
			else if (input.narrationNoted) status = "narration_noted";
			else if (input.contextBudgetHit) status = "context_budget";
			else if (input.capHit) status = "step_cap";
			else if (input.askedForSummary || emptyReply) status = "empty_reply";
			this.telemetry.recordTurn({
				turnId,
				conversationId,
				origin: inferConversationOrigin(conversationId),
				actorId: input.actor?.senderId,
				channel: input.actor?.channel,
				chatType: input.actor?.chatType,
				startedAt: input.startedAt,
				durationMs: Date.now() - input.startedAt,
				status,
				error: errorText,
				toolCalls,
				retries: input.retries,
				stepCapHit: input.capHit,
				emptyReply,
				deterministic: input.deterministic,
				abortReason,
				correction: input.correction,
				replyLen: input.reply.length,
			});
		} catch (err) {
			console.warn("[engine] telemetry write failed:", err instanceof Error ? err.message : err);
		}
	}

	/** Hash only: credentials and supplier configuration never enter evaluation receipts as plaintext. */
	private evaluationContext(): string {
		const cfg = this.config.all();
		return createHash("sha256").update(JSON.stringify({ evaluator: "reply-fixture-only-v2", model: cfg.model, revision: this.config.revision, kernel: this.opts.kernel })).digest("hex");
	}

	buildPromptWithRules(_conversationId: string, rules: string): string {
		// Evaluation intentionally omits production skills, memory, persona and extra instructions.
		// Its receipts cover this declared fixture context, not complete production equivalence.
		return buildSystemPrompt({ name: "Evaluation", conversationId: "eval:fixture", language: "zh-CN",
			kbEnabled: true, learnEnabled: true, manageEnabled: true, researchEnabled: true,
			browserEnabled: true, schedulerEnabled: true, documentsEnabled: true, filesystemEnabled: true, reportsEnabled: true, downloadsEnabled: true, rules });
	}

	/** Live conversation context. The lab uses a separate declared fixture without production data. */
	private promptPartsFor(conversationId: string, rulesOverride?: string) {
		const cfg = this.config.all();
		const disabled = new Set(cfg.skills?.disabled ?? []);
		return {
			name: cfg.identity.name,
			appVersion: this.updates?.getStatus().currentVersion,
			conversationId,
			role: cfg.identity.role,
			duty: cfg.identity.duty,
			serviceHours: cfg.identity.serviceHours,
			kbEnabled: cfg.kb.enabled,
			learnEnabled: cfg.kb.learn.enabled,
			manageEnabled: cfg.kb.manage.enabled,
			researchEnabled: cfg.kb.research.enabled,
			browserEnabled: cfg.browser.enabled,
			schedulerEnabled: cfg.scheduler.enabled,
			documentsEnabled: cfg.documents.enabled,
			filesystemEnabled: cfg.filesystem.enabled,
			reportsEnabled: cfg.reports.enabled,
			downloadsEnabled: cfg.downloads.enabled,
			skillsBlock: formatInlineSkills(pickActiveSkills(this.getCachedSkills(), disabled)),
			// Profile-shared memory only (scope NULL/'profile'). Person/conversation
			// memory is per-turn (a group conversation serves many senders) and is
			// injected as a turn prefix in send(), not in the cached system prompt.
			memoryLines: this.knowledge.listMemoryIndex({}, PROFILE_MEMORY_LIMIT)
				.map((m) => `${m.title}${m.snippet ? ` — ${m.snippet}` : ""}`),
			rules: rulesOverride ?? this.promptOverrides.get(conversationId) ?? cfg.prompt.rules,
			extra: cfg.prompt.extra,
			language: cfg.general.language,
			// Unattended context for scheduler-owned conversations: tells the model to
			// detect login state instead of re-logging-in / asking for OTP codes, and
			// to stop and ask for re-login when expired.
			isScheduledRun: conversationId.startsWith("sched:") || conversationId.startsWith("work:"),
		};
	}

	/**
	 * Reply-only evaluation uses a tool-free, bounded Agent outside live session
	 * state. A viewer role is not a sandbox: viewer tools may still access data
	 * or mutate knowledge. Explicitly having no tools prevents those effects.
	 * Action-based evaluations require separate fixture adapters, never live tools.
	 */
	async runEvalTurn(conversationId: string, rulesOverride: string, input: string): Promise<string> {
		if (rulesOverride.length > 32_000 || input.length > 8_000 || containsConcreteCredential(rulesOverride) || containsConcreteCredential(input)) throw Error("评测只接受有界且不含凭据的独立用例。");
		return this.complete(this.buildPromptWithRules(conversationId, rulesOverride), input, { timeoutMs: 60_000 });
	}

	/**
	 * Force a plain-language outcome summary when a turn produced no visible text.
	 * Asks the model (no tools) to recap what it tried and how it ended — success or
	 * failure — so the user always gets a closing reply. Returns "" if it can't.
	 */
	private async finalSummary(agent: Agent): Promise<string> {
		let text = "";
		const savedTools = agent.state.tools;
		const unsubscribe = agent.subscribe((event: AgentEvent) => {
			if (event.type === "message_end" && (event.message as { role?: string }).role === "assistant") {
				text += extractText(event.message);
			}
		});
		try {
			// Enforce the instruction structurally: the final-summary turn must not be
			// able to start another tool loop after the safety cap has already fired.
			agent.state.tools = [];
			await agent.prompt(FINAL_SUMMARY_PROMPT);
		} catch (err) {
			console.warn("[engine] final summary prompt failed:", err instanceof Error ? err.message : err);
		} finally {
			agent.state.tools = savedTools;
			unsubscribe();
		}
		return text.trim();
	}

	/** Run ONE extra model turn for the legacy settle-gate (evidence verify or
	 * repair). Returns the visible text and whether the turn made any tool calls.
	 * Keeps the current tool set (a verify turn must be able to re-check with
	 * real reads, unlike finalSummary which disables tools). Fail-open: the
	 * caller treats a throw as "gate unavailable" and keeps the original reply. */
	private async gateTurn(agent: Agent, conversationId: string, instruction: string): Promise<{ text: string; hadToolCalls: boolean }> {
		const parts: string[] = [];
		const before = this.turnToolCalls.get(conversationId) ?? 0;
		const unsubscribe = agent.subscribe((event: AgentEvent) => {
			if (event.type === "message_end" && (event.message as { role?: string }).role === "assistant") {
				const part = extractText(event.message);
				if (part) parts.push(part);
			}
		});
		try {
			await agent.prompt(instruction);
		} finally {
			unsubscribe();
		}
		const after = this.turnToolCalls.get(conversationId) ?? before;
		// Newline-join, not concatenate: parseVerifyReply requires the verdict
		// marker at LINE START, so an earlier assistant fragment must not glue
		// onto the final marker line (review 3ff3d67d P3-3).
		return { text: parts.join("\n").trim(), hadToolCalls: after > before };
	}

	/** Deterministic reply of last resort — always non-empty, in Chinese. */
	private deterministicFailure(cause?: string): string {
		if (cause && isRequestBodyTooLarge(cause)) {
			return "⚠️ 这次没能完成：模型中转拒绝了过大的请求体（HTTP 413）。请减少图片数量、缩小附件，或把任务拆成更小的步骤。";
		}
		// Overflow FIRST (review e6c6fd82 #3): its message can contain "abort",
		// and it is the strictly more specific diagnosis.
		if (cause && isContextOverflowError(cause)) {
			return (
				"⚠️ 这次没能完成：本会话累计的内容超出了模型能一次处理的长度上限（已尝试自动压缩与裁剪仍未通过）。\n\n" +
				"建议：① 用 /new 开一个新会话再发这个任务（最快）；② 把任务拆成更小的步骤；③ 让我少读一点（例如只读需要的字段/时间段，而不是整页或整表）。"
			);
		}
		// Watchdog/user/restart aborts arrive as the SDK's bare English "This
		// operation was aborted" — translate the CLASS via the narrow signature,
		// and point at the resume path (field 2026-11-08: the English text leaked
		// straight into the pushed reply despite the Chinese-only rule;
		// deterministic strings are not governed by the model, so they must be
		// written Chinese here).
		if (cause && isEngineAbortText(cause)) {
			return engineAbortFailureText();
		}
		if (cause) {
			return `⚠️ 抱歉，这次没能完成你的请求：${cause}。\n\n我已经尽力尝试，但没有成功。可以稍后重试，或把任务拆成更小的步骤再发给我。`;
		}
		return `⚠️ 这次的请求没有得到模型回复（模型服务连续多次未返回内容——通常是模型服务或中转临时不可用，不是任务本身的问题）。请稍后重试；若反复出现，请在 设置 → 自定义模型 顶部检查或切换默认模型并保存。若这是自主/定时任务，恢复重试成功后建议把本次现象与解法沉淀进知识库。`;
	}

	/**
	 * Fallback for the long-task heartbeat when the side-channel LLM pass is
	 * unavailable. Field history, four directions — every extreme failed:
	 * 2026-09-23 quoting the latest assistant narration leaked low-level
	 * mechanics ("重置把分页调回了 10/页"); 2026-09-24 quoting a user message
	 * misquoted MID-TURN STEERING ("如果图片不好识别可以换下一张…") as the
	 * task name; 2026-10-09 quoting the raw last-assistant tail echoed the
	 * compaction template ("## Goal … ## Constraints …") verbatim once the
	 * summary had been rehydrated as a plain assistant message; and the
	 * always-true empty line was rejected already in 2026-09-29.
	 *
	 * What remains honest AND substantive (all deterministic, via progress.ts):
	 * (1) a four-field report the transcript already evidences (a prior
	 * assistant turn in the canonical shape — the newest one wins), bounded to
	 * the CURRENT task: the scan stops at the latest real user message, so a
	 * previous task's 「已完成：…卡点：无」 is never reused for the new one
	 * (review M1) — for an ack/继续 anchor this may yield nothing, and 暂未确认
	 * is honest where a cross-task number would be a misreport; (2) for every
	 * UNEVIDENCED field, 「暂未确认」 (卡点 「暂无」) — never an inferred 「无」 and no invented
	 * numbers, with the active step reading the honest generic line; (3) the
	 * head quotes only sanitized sources, CURRENT TASK FIRST: the latest
	 * substantial user request (acks skipped, field 2026-09-30) is
	 * unambiguously the current ask and is labeled 当前请求; the chained
	 * compaction summary (template stripped by heartbeatGoalOf) is labeled
	 * 任务 and consulted ONLY when no substantial request survives in the live
	 * transcript — quoting it over a fresh request headed a NEW task's brief
	 * with the OLD task's curated goal (review M1).
	 */
	briefProgress(agent: Agent): string {
		// Template echoes are filtered inside recentAssistantVisibleTexts, and
		// progress.ts re-checks each candidate before parsing it as well.
		const messages = agent.state.messages;
		const texts = recentAssistantVisibleTexts(messages, 8, taskAnchorOf(messages));
		const fields = extractProgressFromTexts(texts);
		// Field 2026-10-10: the fallback used to fill 正在 with the self-referential
		// 「正在核实最新进展」 while 已完成/剩余 both read 暂未确认 — the user's
		// verdict was 「没有任何有效的信息」. The newest assistant narration IS a
		// real execution signal ("登录态有效不用验证码，改用 Playwright 脚本访问
		// spay"), so hand it to the fallback as the 正在 evidence of last resort.
		const narration = texts.length ? texts[texts.length - 1] : "";
		const request = substantialAnchorOf(messages);
		const goal = (request || heartbeatGoalOf(messages)).replace(/\s+/g, " ").trim();
		return formatDeterministicBrief(fields, goal || undefined, request ? "当前请求" : "任务", narration);
	}

	/**
	 * Long-task heartbeat, upgraded (field request 2026-09-17): the raw
	 * latest-narration snippet ("检查表格当前行状态") gives the user no sense of
	 * WHERE the task is. This runs a side-channel LLM pass over the task
	 * statement + recent tail (see progressContextSlice) for a goal-level
	 * ≤100-char progress report. Never mutates agent state, never competes with
	 * the live turn's request beyond one extra call; falls back to the
	 * goal-level note (briefProgress) when the side call fails or the
	 * transcript is too small to be worth it.
	 */
	async progressBrief(agent: Agent, conversationId?: string): Promise<string> {
		return (await this.progressBriefDetailed(agent, conversationId)).text;
	}

	/**
	 * progressBrief with a degraded flag: `degraded: true` means the four-field
	 * text came from the deterministic fallback rather than the side LLM pass
	 * (transcript too small, relay failure, or an unusable report shape). The
	 * scheduled-task progress broadcaster uses this to back off when the relay
	 * is down — without it, a dead relay would push a 「暂未确认」 shell every
	 * interval (v0.2.145 field complaint: "没有任何有效信息").
	 */
	async progressBriefDetailed(agent: Agent, conversationId?: string): Promise<{ text: string; degraded: boolean }> {
		const fallback = async (): Promise<{ text: string; degraded: boolean }> => ({ text: await this.briefProgress(agent), degraded: true });
		try {
			const msgs = agent.state.messages;
			if (estimateTokensSafe(msgs) < 2_000) return await fallback();
			const context = progressContextSlice(msgs);
			const model = agent.state.model;
			// The side pass goes directly through models, so without tracking it is
			// INVISIBLE to the stall watchdog — and, worse, field 2026-09-29: a hung
			// call left the manager's progressInFlight flag stuck true, so ALL later
			// heartbeats were silently skipped ("30 minutes with no push"). Count it
			// as in-flight life and bound it: a heartbeat brief is a small
			// side-pass call (its budget is sidePassMaxTokens — never hard-code a
			// token number here; see the 2026-11-02 ruling), but a busy relay can
			// legitimately take minutes — 180s keeps
			// progressInFlight from sticking forever without starving slow paths
			// (field 2026-09-30: 60s aborted almost every attempt under load, so
			// heartbeats degraded to the generic line).
			const signal = conversationId ? this.beginSideLlmCall(conversationId, 180_000) : undefined;
			// pi 1.x: generateSummary throws instead of returning a Result, and the
			// signal is a plain param (no chord Context). The summary routes through
			// rawStreamFn so it uses the same supplier/gateway path as real turns.
			let raw: string | undefined;
			try {
				raw = await generateSummary(
					context,
					model,
					sidePassMaxTokens(model),
					undefined, // apiKey
					signal,
					"这是正在执行中的任务的对话记录节选：最新一条用户请求是当前回合的指令，它可能是对同一任务的补充要求（如“换下一张”“继续”），也可能是新任务。请结合执行记录判断真实任务目标，严格只针对这个正在进行的任务，用不超过120字的中文汇报进展，且必须严格按以下四段结构输出，四段缺一不可，用中文标签：「已完成：…」「剩余：…」「正在：…」「卡点：…」。记录里查不到依据的段落一律写「暂未确认」——严禁在记录没有依据时推断成「无」，严禁编造数字或进度；但**执行记录本身就是依据**：助手叙述、工具调用与工具返回结果里真实发生的事（如「登录态有效，改用 Playwright 访问 spay」「已导出到第 3 批」）必须如实归纳进对应字段，不许因为「没有现成的进度数字」就整段写暂未确认——工具正在做什么、卡在哪一步、用户还需要做什么，这些都是有效信息；卡点查不到依据时写「暂无」；只有当执行记录明确显示当前没有任何障碍时，卡点才可以写「无」。禁止输出「## Goal」「## Constraints & Preferences」「## Next Steps」等英文模板标题——那是会话压缩总结的模板，不是进展汇报，出现了就是错误输出；禁止照抄任务目标原文或执行条件来充当进展；节选中更早的其他请求都是早已完成的旧任务，绝对不要提及；把琐碎的执行步骤归纳为阶段性成果，禁止提及工具名、参数、重试等技术细节；只依据记录中真实发生的事，绝不编造未发生的进度。",
					undefined, // previousSummary
					// Side pass follows the SAME level the main turn runs at
					// (agent.state.thinkingLevel is synced on every build/switch path).
					// "off" needs no special forwarding: generateSummary strips it
					// (pi-compaction excludes off from completionOptions.reasoning), and
					// for a declared-thinking relay model.reasoning stays true, so the
					// qwen format still emits enable_thinking:false from the undefined
					// effort. A reasoning model with no level at all defaults up to
					// xhigh; a non-reasoning model sends nothing.
					(agent.state.thinkingLevel && agent.state.thinkingLevel !== "off"
						? (agent.state.thinkingLevel as ThinkingLevel)
						: (this.declaredThinkingLevel(agent.state.model.id, conversationId) === "off"
							? undefined // declared off: no level; qwen-format still emits enable_thinking:false
							: agent.state.model.reasoning ? SIDE_PASS_DEFAULT_LEVEL : undefined)),
					this.rawStreamFn,
					undefined, // env
					SUMMARIZER_RETRY,
				);
			} catch (err) {
				// A silent catch here cost a whole day of diagnosis (field 2026-10-30,
				// box Nova): the side pass failed on EVERY beat, the degraded backoff
				// suppressed the notes, and nothing in the logs said why. The
				// deterministic fallback keeps the push alive — but the REASON must
				// land in the log, or the next "为什么没有进度汇报" starts blind.
				console.warn(`[engine] progress side pass failed (${err instanceof Error ? err.name : typeof err}): ${err instanceof Error ? err.message : String(err)}`.slice(0, 300));
			} finally {
				if (conversationId) this.endSideLlmCall(conversationId);
			}
			if (!raw?.trim()) return await fallback();
			// Normalize through the shared four-field helper (progress.ts). The raw
			// value is NOT whitespace-flattened beforehand: the template signature
			// and the Chinese markdown headings are line-anchored, and the parser
			// handles both the inline and the 「## 已完成\n…」 layouts itself. A
			// template echo, a structureless blob, or a report MISSING any of the
			// four labels all yield null → the deterministic fallback fills
			// honestly, instead of showing a partial report (or one where absence
			// got upgraded to 「无」). Fields are clamped PER FIELD: the old global
			// 180-char slice could cut mid-report and amputate the whole 卡点 item.
			const standardized = standardizeProgressReport(raw);
			if (!standardized) {
				console.warn("[engine] progress brief is not a usable four-field report — falling back to the deterministic brief");
				return await fallback();
			}
			return { text: `⏳ 任务仍在进行中。${standardized}`, degraded: false };
		} catch (err) {
			console.warn("[engine] progress summary failed:", err instanceof Error ? err.message : err);
			return await fallback();
		}
	}

	/**
	 * Plan-ahead side pass (user ruling 2026-11-03): for task-shaped messages,
	 * produce a short numbered plan and hand it back BEFORE execution starts,
	 * so the chat sees what will happen. Same in-flight/side-call discipline as
	 * progressBriefDetailed (counted as life, bounded at 60s), and a NULL return
	 * means "not a task / no usable plan" — planning must NEVER block or delay
	 * execution by more than the pass itself, and a failure here is silent
	 * (logged) rather than an error the user sees.
	 */
	/** Running background processes for one conversation — the manager's async
	 * turn-settle inventory reads through here (never blocks, never kills). */
	inventoryBackgroundProcesses(conversationId: string): Array<{ sessionId: string; pid: number | null; command: string }> {
		return runningBackgroundProcesses(this.config, conversationId);
	}

	/** Terminate every background process still running for this conversation
	 * (user ruling 2026-11-08: settle sweeps CLEAN UP by default — the old
	 * behavior pushed an inventory note and left the kill to the user, which
	 * leaked internal tool names and made cleanup the user's job). Audited as
	 * cascade_kill, same as the abort path. */
	stopBackgroundProcessesFor(conversationId: string): Array<{ sessionId: string; pid: number | null; command: string }> {
		return stopBackgroundProcesses(this.config, conversationId, this.paths.shellAuditLogPath);
	}

	/**
	 * Plan-ahead side pass.
	 *
	 * Two consumers, deliberately separated (user ruling 2026-11-04):
	 *   - the executing turn gets the FULL numbered plan as context;
	 *   - the chat gets a SHORT human line, and ONLY when the task is estimated
	 *     to run ≥ PLAN_CHAT_THRESHOLD_MIN — a task that wraps up in a minute
	 *     does not need a plan pushed at it. Planning itself still runs for short
	 *     tasks (the turn benefits); only the push is gated.
	 */
	async planTaskBrief(agent: Agent, message: string, conversationId?: string): Promise<{ turnContext: string; chatText?: string } | null> {
		if (!looksLikeTask(message)) return null;
		try {
			const model = agent.state.model;
			if (!model) return null;
			// 180s, matching the progress brief (review note on 2026-11-04): a
			// thinking model legitimately emitting up to its max-output under load
			// can exceed 60s — the old cap would have aborted exactly the plans
			// this fix exists to deliver.
			const signal = conversationId ? this.beginSideLlmCall(conversationId, 180_000) : undefined;
			let raw: string | undefined;
			try {
				raw = await generateSummary(
					[{ role: "user", content: message, timestamp: Date.now() }],
					model,
					// Field regression 2026-11-04: this pass still hard-coded 512 —
					// the exact magic number the 2026-11-02 ruling abolished for the
					// progress brief — so qwen's default-thinking alone blew the cap
					// and EVERY task plan was skipped ("hit the token cap"). Same
					// budget resolution as every other side pass.
					sidePassMaxTokens(model),
					undefined,
					signal,
					PLAN_PROMPT_HEADER,
					undefined,
					undefined,
					this.rawStreamFn,
					undefined,
					SUMMARIZER_RETRY,
				);
			} catch (err) {
				console.warn(`[engine] task planning skipped (${err instanceof Error ? err.name : typeof err}): ${err instanceof Error ? err.message : String(err)}`.slice(0, 200));
				return null;
			} finally {
				if (conversationId) this.endSideLlmCall(conversationId);
			}
			const plan = parsePlan(raw);
			if (!plan) return null;
			const push = shouldPushPlanToChat(plan);
			console.log(`[engine] task plan ready: eta=${plan.estimatedMinutes}min push=${push}`);
			return {
				turnContext: formatPlanForTurn(plan),
				chatText: push ? formatPlanMessage(plan) : undefined,
			};
		} catch (err) {
			console.warn("[engine] task planning failed:", err instanceof Error ? err.message : err);
			return null;
		}
	}

	/**
	 * Is this message a CONTINUATION of the running task, or a NEW independent
	 * request? (user ruling 2026-11-12: single-chat experience — 「上一次对话任务
	 * 非常大，下一次聊天几乎要等几个小时」.)
	 *
	 * While a worker is live, inject() used to own the dialogue UNCONDITIONALLY,
	 * so an unrelated new ask was absorbed by the running task: no parallel
	 * worker, and no reply until the huge turn settled (probe 2026-11-12:
	 * absorbed=true, parallel spawned=false, replies while running=0).
	 *
	 * Only task-shaped, non-bare-token messages reach this pass — codes,
	 * 「继续」/「结果呢」 and other non-task shapes are steered by code without
	 * spending a call. Bounded like every other side pass (counted as watchdog
	 * life, sidePassMaxTokens budget).
	 *
	 * FAIL-SAFE = "continuation": a failed/ambiguous classification keeps today's
	 * behaviour (steer into the running task). Defaulting to "new-task" instead
	 * would spawn a SECOND worker onto the same target — two logins racing for
	 * one bastion account is the flood-loop/rate-limit incident class, which is
	 * strictly worse than a delayed answer.
	 */
	async classifyWorkerFollowUp(agent: Agent, runningInstruction: string, message: string, conversationId?: string): Promise<"continuation" | "new-task"> {
		try {
			const model = agent.state.model;
			if (!model) return "continuation";
			const signal = conversationId ? this.beginSideLlmCall(conversationId, 60_000) : undefined;
			let raw: string | undefined;
			try {
				raw = await generateSummary(
					[{ role: "user", content: `【正在执行的任务】\n${runningInstruction.replace(/\s+/g, " ").slice(0, 600)}\n\n【刚收到的新消息】\n${message.replace(/\s+/g, " ").slice(0, 1000)}`, timestamp: Date.now() }],
					model,
					sidePassMaxTokens(model),
					undefined,
					signal,
					FOLLOWUP_CLASSIFY_PROMPT,
					undefined,
					undefined,
					this.rawStreamFn,
					undefined,
					SUMMARIZER_RETRY,
				);
			} catch (err) {
				console.warn(`[engine] follow-up classification failed (keeping continuation): ${err instanceof Error ? err.message : String(err)}`.slice(0, 200));
				return "continuation";
			} finally {
				if (conversationId) this.endSideLlmCall(conversationId);
			}
			const verdict = /\bNEW\b/i.test(raw ?? "") && !/\bCONT\b/i.test(raw ?? "") ? "new-task" : "continuation";
			console.log(`[engine] follow-up classified: ${verdict}`);
			return verdict;
		} catch (err) {
			console.warn("[engine] follow-up classification error (keeping continuation):", err instanceof Error ? err.message : err);
			return "continuation";
		}
	}

	/**
	 * agent.prompt() + up to TRANSIENT_RETRIES graded-backoff retries for
	 * transient stream failures (Claude Code / zcode style, user ruling
	 * 2026-10-08: one immediate retry let a multi-second gateway outage surface
	 * as an execution error).
	 *
	 * The stream can be cut mid-turn (local relay restart, upstream rate limit),
	 * leaving the transcript ending on the user message / tool result. continue()
	 * resumes from there without re-appending the user message; if the last
	 * message is already an assistant one, fall back to re-prompting.
	 *
	 * Also retries when the turn ends without any visible text. The relay
	 * occasionally finishes a stream with an empty assistant message — either
	 * stopReason="error" with no content, or a thinking-only "stop" — which would
	 * otherwise surface to the user as a blank reply with no error.
	 *
	 * Returns the number of retries performed (0 = first attempt succeeded).
	 */
	private async promptWithRetry(agent: Agent, host: SessionHost | undefined, conversationId: string, message: string, images?: { data: string; mimeType: string }[]): Promise<number> {
		// Vision input: only pass images when the session's model actually accepts
		// them — a non-vision model would reject the image block and fail the turn.
		const visionImages: ImageContent[] | undefined =
			images?.length && agent.state.model.input.includes("image")
				? images.map((img) => ({ type: "image" as const, data: img.data, mimeType: img.mimeType }))
				: undefined;
		let retries = 0;
		let threwTransient = false;
		let emptyStreak = 0;
		const beforePrompt = agent.state.messages.at(-1);
		try {
			await this.driveTurn(host, agent, message, visionImages);
		} catch (err) {
			const text = err instanceof Error ? err.message : String(err);
			if (isRequestBodyTooLarge(text, err)) {
				// A failed prompt may have committed the user input before throwing.
				// Resume that history if present. Otherwise the original attachment
				// cannot be shrunk in place, so surface the rejection to the user.
				this.stripDanglingAssistant(agent);
				if (agent.state.messages.at(-1) === beforePrompt) throw new Error("HTTP 413");
				if (this.turnAborts.has(conversationId)) throw err;
				const body = await this.retryAfterBodyRejection(agent, conversationId);
				retries += body.retries;
				if (body.transient) threwTransient = true;
			}
			// A token-window rejection can usually be recovered by one compaction.
			else if (isContextOverflowError(text, err)) {
				const recovered = await this.recoverFromContextOverflow(agent);
				if (recovered) {
					console.warn("[engine] context overflow: retrying the request on a compacted transcript");
					await this.driveTurn(host, agent, message, visionImages);
					return 0;
				}
				throw err;
			} else if (!TRANSIENT_STREAM_ERROR.test(text)) {
				throw err;
			} else {
				threwTransient = true;
			}
		}
		for (;;) {
			// Re-read EVERY iteration: a successful retry clears errorMessage, and
			// using the stale first-failure text here kept the loop retrying a
			// turn that had already produced its reply (caught by test-engine-retry).
			const errorText = agent.state.errorMessage ?? "";
			if (isRequestBodyTooLarge(errorText)) {
				const body = await this.retryAfterBodyRejection(agent, conversationId);
				retries += body.retries;
				if (body.transient) threwTransient = true;
				if (this.turnAborts.has(conversationId)) return retries;
				continue;
			}
			// The relay may report the overflow as an in-turn error rather than throwing.
			// Same recovery: shrink the transcript, then continue the same turn.
			if (errorText && isContextOverflowError(errorText)) {
				this.stripDanglingAssistant(agent);
				if (!this.turnAborts.has(conversationId) && await this.recoverFromContextOverflow(agent)) {
					if (this.turnAborts.has(conversationId)) return retries;
					console.warn("[engine] context overflow reported in-turn: retrying on a compacted transcript");
					await agent.continue();
					retries++;
					const nextError = agent.state.errorMessage ?? "";
					if (isRequestBodyTooLarge(nextError)) {
						const body = await this.retryAfterBodyRejection(agent, conversationId);
						retries += body.retries;
						if (body.transient) threwTransient = true;
						continue;
					}
					// A locally fitting summary can still be rejected by the tokenizer at
					// the provider. Bound the second attempt by the rejected request's
					// size. Resume at the tool result without replaying the user task.
					if (isContextOverflowError(nextError) && !this.turnAborts.has(conversationId)) {
						this.stripDanglingAssistant(agent);
						const before = estimateTokensSafe(agent.state.messages);
						const target = Math.floor(before / 2);
						if (agent.state.messages.at(-1)?.role === "toolResult" && fitToolResultText(agent, target)) {
							console.warn(`[engine] provider rejected compacted context (~${before} locally); continuing with shortened tool output (~${estimateTokensSafe(agent.state.messages)})`);
							await agent.continue();
							retries++;
							if (isRequestBodyTooLarge(agent.state.errorMessage ?? "")) {
								const body = await this.retryAfterBodyRejection(agent, conversationId);
								retries += body.retries;
								if (body.transient) threwTransient = true;
								continue;
							}
						}
					}
					return retries;
				}
				// Unrecoverable overflow is NOT transient (review M1): a retry
				// would re-run force compaction (an LLM call) plus the same
				// oversized prompt ten times. End the turn honestly instead.
				console.warn("[engine] context overflow: recovery failed — ending the turn instead of retrying");
				return retries;
			}
			const endedEmpty = this.endedWithoutText(agent);
			const emptyStall = endedEmpty && !threwTransient && !errorText;
			if (!threwTransient && !(errorText && TRANSIENT_STREAM_ERROR.test(errorText)) && !endedEmpty) return retries;
			if (retries >= TRANSIENT_RETRIES) {
				console.warn(`[engine] transient failure persists after ${retries} retries — giving up`);
				return retries;
			}
			// A stop/watchdog abort already noted mid-wait must end the loop: the
			// turn was deliberately cut, and continuing would override the stop.
			if (this.turnAborts.has(conversationId)) return retries;
			// A length-truncated EMPTY run means the provider consumed the whole
			// output budget (typically thinking) before any answer — on an
			// over-full transcript every blind retry reproduces it verbatim.
			// Compact FIRST; after LENGTH_EMPTY_GIVE_UP consecutive stalls end the
			// turn into the honest empty→summary→deterministic chain instead of
			// scraping the retry ladder for fragments (field 2026-10-16).
			if (emptyStall && this.lastRunLengthTruncated(agent)) {
				emptyStreak += 1;
				if (emptyStreak >= LENGTH_EMPTY_GIVE_UP) {
					console.warn(`[engine] ${emptyStreak} consecutive length-truncated empty runs — ending the turn instead of retrying into the same wall`);
					this.lengthEmptyGiveUps.add(conversationId);
					return retries;
				}
				console.warn("[engine] length-truncated empty run — compacting before retry (output budget consumed on an over-full transcript)");
				try {
					await this.recoverFromContextOverflow(agent);
				} catch (err) {
					console.warn("[engine] pre-retry compaction failed:", err instanceof Error ? err.message : err);
				}
			} else {
				emptyStreak = 0; // anything but a length-truncated stall breaks the streak
			}
			retries += 1;
			const delayMs = transientRetryBackoffMs(retries);
			const reason = emptyStall
				? "turn ended without visible text"
				: `transient stream error (${errorText || "stream aborted"})`;
			console.warn(`[engine] ${reason} — retry ${retries}/${TRANSIENT_RETRIES} in ${Math.round(delayMs / 1000)}s`);
			// Deliberate backoff is LIFE, not silence: llmInFlight is 0 during the
			// wait, so the silence-measuring stall watchdog would see a dead turn
			// without this touch. Re-checked after the sleep too — an abort that
			// lands DURING the wait must not fire another request (same shape as
			// the work-window H1, review 2026-10-08).
			this.touchActivity(conversationId);
			this.retryWaits.add(conversationId);
			try {
				await (this.opts.retrySleepFn ?? sleep)(delayMs);
			} finally {
				this.retryWaits.delete(conversationId);
			}
			if (this.turnAborts.has(conversationId)) return retries - 1;
			threwTransient = false;
			try {
				await this.safeContinue(agent);
			} catch (err) {
				const text = err instanceof Error ? err.message : String(err);
				if (!text.startsWith("Cannot continue")) throw err;
				// Last-resort: a transcript whose only resumable anchor is gone —
				// replay the user message as a fresh turn instead of failing the request.
				await this.driveTurn(host, agent, message, visionImages);
			}
		}
	}

	/**
	 * Run maybeCompact with the conversation's stall-watchdog life signals and a
	 * bounded abort. The compaction summarizer goes DIRECTLY through models
	 * (bypassing makeStreamFn), so it used to be INVISIBLE to the watchdog: no
	 * llmInFlight increment, no activity touches, and NO timeout — a hung relay
	 * request kept the turn's silence clock running while the user-visible work
	 * was already done, the watchdog fired on that silent tail (field
	 * 2026-09-24: "20 minutes with no progress" measured the PREVIOUS task's
	 * compaction tail, not the new request), and the manager discarded the
	 * completed reply. Here the summarizer counts as an in-flight LLM request
	 * (idle = 0 while it runs) and its own abort timer bounds it — same v3
	 * contract as every other LLM call: in-flight IS life, the request's own
	 * timeout bounds a dead one.
	 */
	private async compactWithLife(agent: Agent, force = false, historyTailLimit?: number): Promise<CompactOutcome> {
		const conversationId = this.conversationIdOf(agent);
		const signal = conversationId ? this.beginSideLlmCall(conversationId) : undefined;
		try {
			const outcome = await maybeCompact(agent, force, signal, this.rawStreamFn, historyTailLimit);
			// P0 2026-11-20: a compaction that only shrinks the in-memory projection
			// is lost on the next rebuild — the box's 6-failure loop ("377 turns"
			// six times, 209k→298k tokens) was exactly this: compact "succeeded",
			// the request rebuilt from the full table, 400, compact again. Persist
			// the checkpoint so the shrink is durable.
			if (outcome.compacted) {
				try { this.persistContextCheckpoint(conversationId, agent); }
				catch (err) { console.warn("[engine] context checkpoint write failed:", err instanceof Error ? err.message : err); }
			}
			return outcome;
		} finally {
			if (conversationId) this.endSideLlmCall(conversationId);
		}
	}

	private persistContextCheckpoint(id: string | undefined, agent: Agent): void {
		if (!id || isWorkConversation(id)) return;
		const messages = agent.state.messages;
		const i = messages.findIndex(m => m.role === "compactionSummary");
		const summary = messages[i];
		const anchor = messages[i + 1];
		if (summary?.role !== "compactionSummary" || anchor?.role !== "user") return;
		const rowId = this.userRows.get(anchor);
		if (rowId) this.history.recordCompaction(id, summary.summary, summary.tokensBefore, rowId);
	}

	private rehydrateContextView(id: string): AgentMessage[] {
		const view = this.history.listContextMessages(id);
		return rehydrateMessages(view.rows, view.checkpoint, this.userRows);
	}

	/** Reverse lookup: the conversation a live session agent belongs to. */
	private conversationIdOf(agent: Agent): string | undefined {
		for (const [id, session] of this.sessions) if (session === agent) return id;
		return undefined;
	}

	/** Register a direct-to-models side call (compaction) as in-flight life for
	 * the stall watchdog, bounded by the engine's per-request timeout so a dead
	 * call self-terminates like any other. Returns the abort signal for the call. */
	private beginSideLlmCall(conversationId: string, timeoutOverrideMs?: number): AbortSignal {
		this.llmInFlight.set(conversationId, (this.llmInFlight.get(conversationId) ?? 0) + 1);
		this.touchActivity(conversationId);
		const controller = new AbortController();
		const timeoutMs = timeoutOverrideMs ?? (this.opts.timeoutMs > 0 ? this.opts.timeoutMs : 600_000);
		const timer = setTimeout(() => controller.abort(new Error("side llm request timed out")), timeoutMs);
		timer.unref?.();
		this.sideCallTimers.set(conversationId, timer);
		return controller.signal;
	}

	private endSideLlmCall(conversationId: string): void {
		const timer = this.sideCallTimers.get(conversationId);
		if (timer) {
			clearTimeout(timer);
			this.sideCallTimers.delete(conversationId);
		}
		this.llmInFlight.set(conversationId, Math.max(0, (this.llmInFlight.get(conversationId) ?? 1) - 1));
		this.touchActivity(conversationId);
	}

	/**
	 * Shrink-and-resume while the relay keeps rejecting the request BODY. Each
	 * pass halves the outgoing image budget (or shortens an oversized tool
	 * result) and only continues when the input measurably shrank — the
	 * identical body is never replayed. Returns the retries performed plus a
	 * transient flag: when a post-shrink continue fails with a TRANSIENT error
	 * the caller feeds that into the main ladder, so a Connection error still
	 * gets the standard backoff instead of ending the turn early. Throws
	 * "HTTP 413" when nothing can be freed — the caller surfaces the honest
	 * body-limit diagnosis instead of replaying the same oversized request.
	 */
	private async retryAfterBodyRejection(agent: Agent, conversationId: string): Promise<{ retries: number; transient: boolean }> {
		let retries = 0;
		while (retries < 3 && !this.turnAborts.has(conversationId)) {
			this.stripDanglingAssistant(agent);
			const last = agent.state.messages.at(-1);
			if (last?.role !== "user" && last?.role !== "toolResult") break;

			const imageBytes = estimateImageBytes(capBrowserScreenshotPayload(agent.state.messages));
			const tokens = estimateTokensSafe(agent.state.messages);
			const budget = usableContextWindow(agent.state.model.contextWindow || FALLBACK_CONTEXT_WINDOW, agent.state.model.maxTokens)
				- this.compactionReserve();
			if (imageBytes > 0) {
				stripImagesForOverflowRecovery(agent, 2, budget, Math.floor(imageBytes / 2));
			}
			// A long tool result can still exceed either limit after images are gone.
			// The fitter preserves both ends and the matching tool call.
			if (imageBytes === 0 || estimateTokensSafe(agent.state.messages) >= budget) {
				fitToolResultText(agent, budget);
			}
			const afterBytes = estimateImageBytes(capBrowserScreenshotPayload(agent.state.messages));
			const afterTokens = estimateTokensSafe(agent.state.messages);
			if (afterTokens >= budget || (imageBytes > 0 ? afterBytes >= imageBytes : afterTokens >= tokens)) break;

			console.warn(`[engine] HTTP 413: continuing with reduced input (Base64 image bytes ${imageBytes} → ${afterBytes})`);
			retries++;
			try {
				await agent.continue();
			} catch (err) {
				const text = err instanceof Error ? err.message : String(err);
				if (isRequestBodyTooLarge(text, err)) continue;
				if (TRANSIENT_STREAM_ERROR.test(text)) return { retries, transient: true };
				throw err;
			}
			const nextError = agent.state.errorMessage ?? "";
			if (isRequestBodyTooLarge(nextError)) continue;
			if (TRANSIENT_STREAM_ERROR.test(nextError)) return { retries, transient: true };
			return { retries, transient: false };
		}
		if (this.turnAborts.has(conversationId)) return { retries, transient: false };
		console.warn("[engine] HTTP 413: recovery stopped after bounded request reductions");
		throw new Error("HTTP 413");
	}

	/** Shrink the transcript to fit the model's token window. */
	private async recoverFromContextOverflow(agent: Agent): Promise<boolean> {
		const window = agent.state.model.contextWindow || FALLBACK_CONTEXT_WINDOW;
		// Same fit line the mid-turn budget gate (finishTurn) measures against:
		// usable window minus the compaction reserve. A recovery only counts if it
		// lands UNDER this line.
		const budget = usableContextWindow(window, agent.state.model.maxTokens) - this.compactionReserve();
		// The cut walks conversational messages only. Reserve space for the system
		// prompt and tool declarations before choosing how much history to retain.
		const systemTokens = agent.state.messages.reduce((sum, m) => sum + (m.role === "system" ? estimateMessageTokens(m) : 0), 0);
		const historyTailLimit = Math.max(1, Math.floor((budget - systemTokens) / 2));
		try {
			const outcome = await this.compactWithLife(agent, true, historyTailLimit);
			if (outcome.compacted) {
				const after = estimateTokensSafe(agent.state.messages);
				// Field 2026-11-10: a 200k-token worker transcript "compacted" three
				// times yet measured ~199k→210k — the retained recent tail (DOM dumps,
				// screenshots, logs) was itself over budget. The old `if (compacted)
				// return true` treated that as recovery and skipped the hard truncate,
				// so every retry re-hit the same 204800 wall. Verify the fit; only a
				// genuinely smaller transcript returns here.
				if (after < budget) return true;
				console.warn(`[engine] compaction ran but transcript still over budget (~${after} >= ${budget}); forcing image strip + truncation`);
			}
		} catch (err) {
			console.warn("[engine] overflow compaction failed:", err instanceof Error ? err.message : err);
		}
		// Image-blind accounting wedge (field 2026-11-10): screen-automation tails
		// carry screenshots whose vision tokens dominate the REAL request while
		// compaction's keep-tail protects them — compaction can report success and
		// the retry still exceeds the provider limit. Drop the old images
		// deterministically (regardless of the compaction outcome); the budget
		// argument escalates into the protected tail when the empirical per-frame
		// rate still underestimates what the provider charges (review a1a019c4 P1-1).
		const stripped = stripImagesForOverflowRecovery(agent, 2, budget);
		if (stripped > 0 && estimateTokensSafe(agent.state.messages) < budget) return true;
		// Keep the tool call and its matching result together. A single DOM dump
		// can exceed the entire input budget even when there is no old turn to cut.
		if (fitToolResultText(agent, budget)) return true;
		const dropped = truncateToFit(agent, historyTailLimit);
		const after = estimateTokensSafe(agent.state.messages);
		if (dropped === null || after >= budget) {
			console.warn(`[engine] context recovery exhausted (estimate ${after}, budget ${budget}, system ~${systemTokens}, history tail target ${historyTailLimit})`);
			return false;
		}
		return true;
	}

	/**
	 * True when the transcript ends on an assistant message that carries no visible
	 * text and no pending tool calls — i.e. the turn "finished" but the user would
	 * see nothing. Tool-call messages are excluded (the loop would keep running).
	 */
	/**
	 * Resume a turn after a stream interruption (transient error, watchdog
	 * abort, in-turn overflow). A half-finished request leaves a trailing
	 * assistant message that must never be continued from: it is either empty or
	 * carries toolCalls whose toolResults never arrived (the tool execution was
	 * aborted mid-loop), and the SDK hard-throws "Cannot continue from message
	 * role: assistant" in both cases (field incident 2026-09-18). Pop such a
	 * dangling tail so the transcript resumes from the preceding user/tool
	 * message; keep a completed final assistant reply untouched.
	 */
	private stripDanglingAssistant(agent: Agent): void {
		stripDanglingAssistant(agent.state.messages);
	}

	/** Continue the loop after making the tail continuation-safe. */
	private safeContinue(agent: Agent): Promise<void> {
		this.stripDanglingAssistant(agent);
		return agent.continue();
	}

	/** True when the LAST assistant message was cut by the output limit
	 * (stopReason "length"). Combined with endedWithoutText this identifies the
	 * field 2026-10-16 shape: thinking consumed the budget, zero answer text. */
	private lastRunLengthTruncated(agent: Agent): boolean {
		const msgs = agent.state.messages;
		const last = msgs[msgs.length - 1] as { role?: string; stopReason?: string } | undefined;
		return !!last && last.role === "assistant" && last.stopReason === "length";
	}

	private endedWithoutText(agent: Agent): boolean {
		const msgs = agent.state.messages;
		const last = msgs[msgs.length - 1];
		if (!last || last.role !== "assistant") return false;
		if (extractText(last) !== "") return false;
		const content = (last as { content?: unknown }).content;
		if (Array.isArray(content) && (content as { type?: string }[]).some((p) => p.type === "toolCall")) return false;
		return true;
	}

	dropSession(conversationId: string): boolean {
		const agent = this.sessions.get(conversationId);
		if (agent) agent.abort();
		this.dropHost(conversationId);
		// Release per-turn flags so a dropped conversation cannot leak state (review P3-2).
		this.lengthEmptyGiveUps.delete(conversationId);
		return this.sessions.delete(conversationId);
	}

	private dropHost(conversationId: string): void {
		const host = this.hosts.get(conversationId);
		if (!host) return;
		this.hosts.delete(conversationId);
		this.hostByAgent.delete(host.agent);
		try {
			void host.session.dispose();
		} catch {
			/* already disposed */
		}
	}

	activeSessionCount(): number {
		return this.sessions.size;
	}

	/** True when neither agent turns nor supervised commands are active. */
	/**
	 * Build this conversation's tool set.
	 *
	 * Extracted from the Agent construction so the durable host (crash recovery)
	 * gets the EXACT same instances — including the RBAC `guarded()` wrappers —
	 * instead of a second, drifting construction. A permission check must not
	 * depend on which kernel drives the conversation.
	 */
	/**
	 * MCP external tools for one conversation. Deliberately SEPARATE from
	 * buildToolSetFor: under the durable kernel these are installed as their own
	 * registry extension (`ve-mcp`) so the surface can be replaced at runtime —
	 * folding them into `ve-tools` froze them at open time and an MCP server that
	 * connected later was invisible to the model for the whole process lifetime
	 * (field incident 2026-11-03).
	 */
	mcpToolsFor(conversationId: string): AgentTool<any>[] {
		const cfg = this.config.all();
		// Two independent sources: the user's persisted capabilities.mcp, and the
		// MCP servers an ACP client handed over for THIS conversation. The latter
		// must work even when the user never enabled MCP in settings — it is the
		// caller's own server, not a change to the user's configuration.
		const configTools = cfg.capabilities.mcp?.enabled ? this.mcpManager.tools() : [];
		// "default" is the durable kernel's TEMPLATE surface (one process-wide
		// registry, re-resolved per conversation at execute time), so it carries
		// the union of live ACP sessions. A real conversation only ever receives
		// its OWN session's tools — another conversation's call finds no tool here
		// and is refused by the registry closure ("currently disabled").
		const sessionTools = conversationId === "default" ? this.acpMcp.allTools() : this.acpMcp.toolsFor(conversationId);
		// Same name from both sources → the user's configured server wins; a
		// remote client must not be able to shadow a configured MCP server.
		const byName = new Map<string, AgentTool<any>>();
		for (const tool of [...configTools, ...sessionTools]) {
			if (!byName.has(tool.name)) byName.set(tool.name, tool);
		}
		if (byName.size === 0) return [];
		// MUST go through the SAME RBAC guard as the legacy path. The durable
		// registry bypasses buildTools entirely, so handing it raw manager tools
		// would skip `guarded("mcp", ...)` — i.e. checkPermission(config, actor,
		// conversationId, "mcp") never runs and a viewer (or a turn whose
		// capability was revoked mid-session) could call MCP tools. That is the
		// exact guard the environment capability gate exists for (PR #95).
		// MUST go through the SAME RBAC guard as the legacy path. The durable
		// registry bypasses buildTools entirely, so handing it raw manager tools
		// would skip `guarded("mcp", ...)` — i.e. checkPermission(config, actor,
		// conversationId, "mcp") never runs and a viewer could call MCP tools.
		// Reuse guardTool instead of copying it: a copy is how the two paths drift.
		const guardOptions = { config: this.config, conversationId, resolveActor: (cid: string) => this.turnActor.get(cid), onRoleRefusal: (cid: string, info: { capability: string; need: string }) => this.noteAuthorizationNeeded(cid, info) } as unknown as Parameters<typeof guardTool>[2];
		return [...byName.values()].map((tool) => {
			// RBAC first (a viewer or a mid-session revocation must not reach the
			// server), THEN telemetry: the durable registry never goes through
			// buildTools, so without this wrapper an MCP retry loop is invisible to
			// both the progress watchdog and tool-event telemetry (independent
			// review: a durable MCP call fired recordToolTelemetry ZERO times).
			const guarded = guardTool("mcp", tool, guardOptions);
			// Review 9b41e5ba P3-1: brief collection deep-copies and stringifies the
			// whole params/result — only work+contextStore sessions ever consume the
			// briefs, so other conversations pass undefined and skip that cost.
			const wantBriefs = isWorkConversation(conversationId) && Boolean(this.opts.contextStore);
			return withTelemetry(guarded, (e) => this.recordToolTelemetry(conversationId, e), wantBriefs ? undefined : { noBriefs: true });
		});
	}

	buildToolSetFor(conversationId: string): AgentTool<any>[] {
		const cfg = this.config.all();
		// A worker/scheduler round acts for its origin chat: task scoping and
		// delivery mean that chat, never the scratch id (field 2026-11-07).
		const originConversationId = this.resolveOriginConversation?.(conversationId);

		return buildTools({ originConversationId, kbEnabled: cfg.kb.enabled, learnEnabled: cfg.kb.learn.enabled, manageEnabled: cfg.kb.manage.enabled, researchEnabled: cfg.kb.research.enabled, browserEnabled: cfg.browser.enabled, schedulerEnabled: cfg.scheduler.enabled, documentsEnabled: cfg.documents.enabled, filesystemEnabled: cfg.filesystem.enabled, reportsEnabled: cfg.reports.enabled, downloadsEnabled: cfg.downloads.enabled, knowledge: this.knowledge, browser: this.browser, computer: this.computer, scheduler: this.scheduler, documents: this.documents, filesystem: this.filesystem, reportService: this.reportService, downloadService: this.downloadService, skillWriter: this.skillWriter, userSkillsDir: this.paths.userSkillsDir, config: this.config, resolveActor: (cid) => this.turnActor.get(cid), resolveMemoryContext: (cid) => this.turnMemoryContext.get(cid) ?? deriveMemoryContext(this.turnActor.get(cid), cid), onRoleRefusal: (cid, info) => this.noteAuthorizationNeeded(cid, info), onSkillsChanged: () => this.markSkillsChanged(), onMemoryChanged: () => this.markMemoryChanged(), onConfigChanged: () => this.markConfigChanged(), listSkills: () => this.listSkills(), updates: this.updates, playwrightCliPath: this.playwrightCliPath, shellAuditLogPath: this.paths.shellAuditLogPath, userDataDir: this.paths.userDataDir, runObserver: this.paths.runObserver, parameterFiles: this.paths.parameterFiles, catalogPresentation: this.paths.catalogPresentation, processObservation: this.paths.processObservation, spreadsheetSummary: this.paths.spreadsheetSummary, improvementStatus: this.paths.improvementStatus, improvementRollback: this.paths.improvementRollback, conversationId, isVisionModel: () => this.sessions.get(conversationId)?.state.model.input.includes("image") ?? false, resolveFileSender: (cid) => this.turnSendFile.get(cid), resolveImageSender: (cid) => this.turnSendImage.get(cid), screenshotDir: async () => { try { return await this.downloadService.dir(); } catch { return undefined; } }, listConversations: () => this.history.listConversations().map((c) => ({ id: c.id, title: c.title, origin: c.origin })), listMembers: (cid) => this.history.listMembers(cid).map((m) => ({ staffId: m.staff_id, name: m.name, lastSeenAt: m.last_seen_at, messageCount: m.message_count })), onToolEvent: (e) => this.recordToolTelemetry(conversationId, e), telemetry: this.telemetry, proposals: this.proposals, proposalsDir: this.paths.proposalsDir, promptLab: this.promptLab, runEvalTurn: async (input, rules) => this.runEvalTurn(conversationId, rules, input), buildPromptWithRules: (rules) => this.buildPromptWithRules(conversationId, rules), evaluationContext: () => this.evaluationContext(), mcp: this.opts.kernel === "durable"
					// Under durable the MCP surface lives in its OWN registry
					// extension (`ve-mcp`) so it can be replaced live — passing it here
					// as well would register every MCP tool twice (the harness
					// composes one tool map by name, so the duplicate is masked until
					// the surface changes and the frozen copy wins).
					? { enabled: false, tools: [] }
					// Legacy/pi-session sessions take their tools ONLY from this set, so
					// MCP must be included here for those kernels.
					: { enabled: cfg.capabilities.mcp?.enabled ?? false, tools: this.mcpManager.tools() },
					workerTaskDetail: this.workerTaskDetail,
					sessionDetail: this.sessionDetailDeps(conversationId),
			work: this.workItems ? { items: this.workItems, fireItem: (id) => this.workBridge?.fireItem(id) ?? false, mine: (opts) => this.mineRecentWork({ ...opts, sinceTs: Date.now() - 24 * 60 * 60_000, sourceConversationId: inferConversationOrigin(conversationId) === "im" ? conversationId : undefined }), pushToOrigin: (cid, text) => this.workBridge?.push(cid, text) ?? Promise.resolve({ ok: false, error: "推送通道未连接" }) } : undefined });

	}

	isIdle(): boolean {
		if (this.durableRuntime?.busy) return false;
		if (hasActiveShellCommands(this.config)) return false;
		if (this.computer?.busy) return false;
		if (this.retryWaits.size > 0) return false; // mid-backoff: a turn is alive (review M2)
		for (const [, agent] of this.sessions) {
			if (agent.state.isStreaming) return false;
		}
		return true;
	}

	/**
	 * TRUE while an autonomous work item still owes its user a result
	 * (non-terminal board rows). Used by the UPDATE GATE only.
	 *
	 * `isIdle` is a moment-in-time view of in-flight model work: between two
	 * durable submissions of the same task it goes true, and a task that is
	 * queued-but-not-yet-started has never been busy at all. An unattended
	 * restart landing in that gap is exactly what killed a worker in its final
	 * stage on the box (2026-11-07): the group had been told 「报告已生成完毕，
	 * 待读取并呈现最终结果」 ten minutes earlier and then got nothing — no
	 * report, no error, no notice.
	 *
	 * Kept OUT of isIdle(): the progress watchdog and every liveness check must
	 * keep answering 「is the model busy right now」. Only the update gate needs
	 * the stronger 「is the work done」 question.
	 */
	hasOpenWorkItems(): boolean {
		if (!this.workItems) return false;
		try {
			return this.workItems.listByStatus("working", "waiting_human").length > 0;
		} catch {
			// A storage hiccup must not wedge updates forever: fail open.
			return false;
		}
	}

	/** Abort every in-flight agent turn — the install_now shutdown path (an
	 * admin's explicit 立刻安装 outranks the tasks it interrupts). Returns how
	 * many turns were aborted. */
	abortAllTurns(reason: "watchdog" | "user" | "restart" | "install_now"): number {
		let aborted = 0;
		for (const [conversationId, agent] of this.sessions) {
			if (!agent.state.isStreaming) continue;
			this.markTurnAbort(conversationId, reason);
			this.abortSession(conversationId);
			aborted += 1;
		}
		// Turns parked in a retry backoff are not isStreaming, but they ARE
		// alive — mark them so the post-sleep check ends the loop instead of
		// firing another request (review M2; install_now/updater depend on it).
		for (const conversationId of this.retryWaits) {
			this.markTurnAbort(conversationId, reason);
			aborted += 1;
		}
		return aborted;
	}

	isReadOnlyConversation(conversationId: string): boolean {
		return this.history.isReadOnly(conversationId);
	}

	/**
	 * Persist an ACP-origin conversation before its first turn. The `acp:`
	 * origin marks it REMOTE (see inferConversationOrigin) so it can never fall
	 * back to the console origin whose no-actor path grants implicit admin.
	 */
	ensureAcpConversation(conversationId: string): void {
		this.history.ensureConversation(conversationId, "ACP 会话", "acp");
	}
}
