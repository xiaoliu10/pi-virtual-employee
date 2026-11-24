/**
 * Conversation auto-sedimentation (2026-11-24).
 *
 * Why this exists: valuable facts shared in group / 1:1 IM chats were only
 * captured when the model voluntarily called `save_to_knowledge` / `remember`.
 * A prompt-only discipline has no backstop, so a turn that forgot to call the
 * tool lost the fact for good. This module turns the post-turn LLM extraction
 * into testable pure logic: prompt building, reply parsing, admission gating
 * (secret filtering + short-lived filtering + dedupe against existing titles),
 * and recall-decay classification are all deterministic and unit-tested; only
 * the model call and the KB write live in the engine.
 */
import { hasMiningSecrets } from "../scheduler/mining.js";
import { looksShortLived } from "./memory-write.js";

/** One reusable fact the model extracted from a finished turn. */
export interface SedimentedFact {
	title: string;
	content: string;
}

/**
 * Bound the extraction input. A single very long turn must not turn the
 * side-channel sedimentation call itself into a context-overflow risk; the
 * tail (most recent exchange) is the part most likely to carry the durable
 * instruction or correction.
 */
export const SEDIMENT_INPUT_CHAR_CAP = 12_000;

export const SEDIMENT_SYSTEM = `你是虚拟员工的知识沉淀助手。阅读本轮对话，只抽取对未来对话或任务有长期复用价值的事实，例如：
- 对方明确教你的系统操作、流程、SOP、后台用法、对账处理方式
- 稳定的账号/环境/路径/参数/坐标等非敏感事实（不得包含密码、令牌、验证码、密钥、身份证、银行卡等任何凭据）
- 对错误认知的纠正、长期有效的偏好或环境说明
不要抽取：一次性指令、临时任务内容、寒暄闲聊、短期时间限定的安排（今天/明天/本周等）、纯过程播报、已经只是当次任务细节的信息。
只输出 JSON，不要输出任何解释。没有值得沉淀的内容时输出 {"facts": []}。
输出格式：{"facts":[{"title":"简明标题（不含凭据）","content":"一条自包含、长期有效的事实，写清适用条件"}]}`;

export function buildSedimentPrompt(transcript: string): string {
	const trimmed = transcript.length > SEDIMENT_INPUT_CHAR_CAP
		? transcript.slice(transcript.length - SEDIMENT_INPUT_CHAR_CAP)
		: transcript;
	return `以下是本轮对话（user 为对方，assistant 为虚拟员工）：\n\n${trimmed}\n\n请抽取可长期复用的事实，按系统约定输出 JSON。`;
}

/**
 * Parse the model reply into facts. Tolerates fenced code and surrounding
 * prose; returns [] rather than throwing so a malformed side call can never
 * break the delivered turn.
 */
export function parseSedimentReply(reply: string): SedimentedFact[] {
	if (!reply || !reply.trim()) return [];
	const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(reply);
	const body = fenced ? fenced[1] : reply;
	const start = body.indexOf("{");
	const end = body.lastIndexOf("}");
	if (start < 0 || end <= start) return [];
	let parsed: unknown;
	try {
		parsed = JSON.parse(body.slice(start, end + 1));
	} catch {
		return [];
	}
	const raw = (parsed as { facts?: unknown }).facts;
	if (!Array.isArray(raw)) return [];
	const out: SedimentedFact[] = [];
	for (const item of raw) {
		const r = item as Record<string, unknown>;
		const title = typeof r.title === "string" ? r.title.trim() : "";
		const content = typeof r.content === "string" ? r.content.trim() : "";
		if (title && content) out.push({ title, content });
	}
	return out;
}

export interface AdmissionResult {
	fact: SedimentedFact;
	reason?: string;
}

/**
 * Deterministic admission gate. A rejected fact is dropped BEFORE any KB write.
 * Order matters:
 *  1. secrets — never persist credentials (same backstop as task mining);
 *  2. short-lived — relative dates / near-term absolute dates mislead later;
 *  3. existing-title dedupe — saveLearned already merges by exact title, so
 *     skip the redundant side LLM churn when the title is already present.
 */
export function admitSedimentedFacts(
	facts: SedimentedFact[],
	existingTitles: Set<string>,
	now = Date.now(),
): { admitted: SedimentedFact[]; rejected: AdmissionResult[] } {
	const admitted: SedimentedFact[] = [];
	const rejected: AdmissionResult[] = [];
	for (const fact of facts) {
		const joined = `${fact.title}\n${fact.content}`;
		if (hasMiningSecrets(joined)) {
			rejected.push({ fact, reason: "secret" });
			continue;
		}
		const shortLived = looksShortLived(fact.content, now);
		if (shortLived) {
			rejected.push({ fact, reason: "short_lived" });
			continue;
		}
		if (existingTitles.has(fact.title)) {
			rejected.push({ fact, reason: "duplicate" });
			continue;
		}
		admitted.push(fact);
	}
	return { admitted, rejected };
}

/**
 * Recall-decay policy (user ruling 2026-11-24): entries that are never recalled
 * and grow old lose weight first, then get archived, and finally hard-deleted.
 * Pure function so the exact boundary is unit-testable without a clock or DB.
 *
 * `lastUsedAt` falls back to `updatedAt` — an entry that is still being edited
 * or merged is not cold even if retrieval never surfaced it.
 */
export interface RecallDecayInput {
	id: string;
	hitCount: number;
	createdAt: number;
	updatedAt: number;
	lastUsedAt: number | null;
	archived: number;
}

export interface RecallDecayConfig {
	/** Days with zero recall before an active entry is soft-archived. */
	archiveAfterDays: number;
	/** Additional days an archived entry stays recoverable before hard delete. */
	deleteAfterArchivedDays: number;
}

export const DEFAULT_RECALL_DECAY: RecallDecayConfig = {
	archiveAfterDays: 90,
	deleteAfterArchivedDays: 30,
};

export type RecallDecayAction = "keep" | "archive" | "delete";

export function classifyRecallDecay(
	entry: RecallDecayInput,
	cfg: RecallDecayConfig = DEFAULT_RECALL_DECAY,
	now = Date.now(),
): RecallDecayAction {
	const day = 24 * 60 * 60_000;
	// Any real recall keeps an entry alive regardless of age: recall is the
	// value signal the user asked to weight on.
	if (entry.hitCount > 0) return "keep";
	const lastTouched = entry.lastUsedAt ?? entry.updatedAt;
	if (entry.archived) {
		return now - lastTouched >= cfg.deleteAfterArchivedDays * day ? "delete" : "keep";
	}
	const ageFromCreation = now - entry.createdAt;
	const staleSinceTouch = now - lastTouched;
	// Both gates must hold: give new entries the full cold window, and require
	// the touch-based window too so a freshly merged cold entry is not archived
	// purely on an old created_at.
	if (
		ageFromCreation >= cfg.archiveAfterDays * day &&
		staleSinceTouch >= cfg.archiveAfterDays * day
	) {
		return "archive";
	}
	return "keep";
}
