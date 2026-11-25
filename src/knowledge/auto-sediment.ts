/**
 * Conversation auto-sedimentation (2026-11-24).
 *
 * User ruling: do NOT generalize or summarize what a person says in chat —
 * persist the user's OWN input verbatim. There is deliberately NO side-channel
 * LLM here. The post-turn hook mechanically stores each user message as a
 * scoped memory entry whose content is the raw text (only system-appended
 * suffixes are stripped) and whose title is a mechanical prefix of that text,
 * never a model-written summary.
 *
 * The only content that is refused is credentials (the project-wide secret red
 * line, which no prompt or feature may switch off). Everything else — including
 * short-lived arrangements, small talk, one-off instructions — is stored as
 * given; recall-decay later archives/deletes what is never recalled, so value
 * filtering happens by usage, not by a model guessing at write time.
 *
 * This module keeps the deterministic, unit-testable pieces: suffix stripping,
 * mechanical title building, the secret gate, exact-content dedupe, and the
 * recall-decay classification.
 */
import { hasMiningSecrets } from "../scheduler/mining.js";

/** System suffixes the engine appends to a stored user row (never user text). */
const IMAGE_NOTE_RE = /\n?\[附带 \d+ 张图片\]\s*$/;
const MID_TURN_NOTE_RE = /\n?\[已接收中途指令[^\]]*，待任务步骤边界处理\]\s*$/;

/** Remove engine-appended suffixes so only what the person actually typed remains. */
export function stripSystemSuffixes(text: string): string {
	return text.replace(IMAGE_NOTE_RE, "").replace(MID_TURN_NOTE_RE, "").trim();
}

/** Max characters of a mechanical title (the FULL text is always kept in content). */
export const RAW_TITLE_CHAR_CAP = 50;

/**
 * Build a title mechanically from the raw text: first line, whitespace
 * collapsed, truncated to RAW_TITLE_CHAR_CAP. This is a presentation handle,
 * not a summary — no model is involved and the wording is the user's own.
 */
export function buildRawMemoryTitle(content: string): string {
	const firstLine = content.replace(/\s+/g, " ").trim();
	if (firstLine.length <= RAW_TITLE_CHAR_CAP) return firstLine;
	return `${firstLine.slice(0, RAW_TITLE_CHAR_CAP)}…`;
}

/** A user message eligible for verbatim persistence. */
export interface RawAdmissionResult {
	content: string;
	reason?: "empty" | "secret";
}

/**
 * Deterministic admission for verbatim storage. The ONLY refusals are:
 *  1. empty  — nothing to store;
 *  2. secret — credentials/IDs must never reach the KB (project red line).
 * There is intentionally no "short-lived" or "low value" rejection: the user
 * asked for complete capture, and recall-decay handles eventual cleanup.
 */
export function admitRawUserInput(raw: string): RawAdmissionResult {
	const content = stripSystemSuffixes(raw);
	if (!content) return { content, reason: "empty" };
	if (hasMiningSecrets(content)) return { content, reason: "secret" };
	return { content };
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
