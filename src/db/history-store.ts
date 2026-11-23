/**
 * Conversation + message persistence (the "task" list shown in the sidebar).
 *
 * Each conversation is a task/section; messages are appended as the employee
 * runs. The live Agent transcript is kept in memory (on the Agent); this store
 * is the durable copy. Sessions are rebuilt from it on creation (see
 * `rehydrateMessages` in engine/context.ts), so conversation context survives
 * app restarts; long transcripts are summarized (compacted) in memory.
 */
import { randomUUID } from "node:crypto";
import type { DB } from "./sqlite.js";

/** Review 94189d6f P2: strip the notice segment from a merged reply+notice
 * row; null when the row IS the notice (caller deletes it). Notices are
 * synthetic paragraphs appended at the END (the reply and the notice are joined
 * with a blank line), so split on paragraph breaks and drop the LAST paragraph
 * when it carries a distinctive fragment — a real reply that merely mentions
 * the words earlier in the text survives. Returns null only when nothing is
 * left after stripping. Shared with the durable import and the worker
 * source-context excerpt (review adaf0751 P1-B): a MERGED row (real answer +
 * appended notice) must keep its answer everywhere, not only in the sweep. */
export function stripNotice(content: string, noticeRe: RegExp): string | null {
	const normalized = (text: string) => (text ?? "").replace(/\s+/g, "").trim();
	if (!noticeRe.test(normalized(content))) return null;
	const paragraphs = content.split(/\n\s*\n/);
	while (paragraphs.length > 0 && noticeRe.test(normalized(paragraphs[paragraphs.length - 1]))) {
		paragraphs.pop();
	}
	if (paragraphs.length === 0) return null;
	return paragraphs.join("\n\n").trim() || null;
}

/** Compaction checkpoint as returned by {@link HistoryStore.listContextMessages}:
 * already mapped to the camelCase shape rehydrateMessages consumes. */
export interface ContextCheckpoint {
	summary: string;
	tokensBefore: number;
	/** Context-view boundary: rows with created_at >= this survive. */
	beforeTs: number;
	updatedAt: number;
}

export interface ConversationRow {
	id: string;
	title: string | null;
	created_at: number;
	updated_at: number;
	model_supplier_id: string | null;
	model_model_id: string | null;
	/** Origin: console, im, scheduled, work, or eval (never infer trust from a stored label). */
	origin: string;
}

export interface MessageRow {
	id: string;
	conversation_id: string;
	role: "user" | "assistant";
	content: string;
	created_at: number;
}

/** One observed participant of an IM conversation (the roster row). */
export interface MemberRow {
	staff_id: string;
	name: string | null;
	first_seen_at: number;
	last_seen_at: number;
	message_count: number;
}

export interface MiningMessageRow extends MessageRow {
	/** SQLite insertion order disambiguates messages sharing a millisecond. */
	mining_rowid: number;
}

export interface MiningCursor {
	createdAt: number;
	rowid: number;
}

/** Distinctive fragments of DELIVERY-TIME fallback notices (durable engine).
 * They are not employee speech: replaying them into a transcript taught the
 * model to imitate them (box 2026-10-29), so the sweep removes them AND the
 * worker source-context excerpt filters them out. ONE constant, three
 * consumers — never a second copy (durable/runtime.ts keeps its own copy until
 * the component is retired; see PR-5). */
export const SYNTHETIC_FALLBACK_FRAGMENTS_RE = /执行已暂停|模型没有返回任何内容|请检查恢复状态|已尝试继续执行但模型没有实际动作/;

export class HistoryStore {
	constructor(private readonly db: DB) {
		db.exec(`CREATE TABLE IF NOT EXISTS context_checkpoints (
			conversation_id TEXT PRIMARY KEY, summary TEXT NOT NULL, tokens_before INTEGER NOT NULL,
			before_ts INTEGER NOT NULL, boundary_rowid INTEGER NOT NULL, updated_at INTEGER NOT NULL
		)`);
		// Runtime state, not user configuration. Safe for existing profiles too.
		db.exec(`CREATE TABLE IF NOT EXISTS work_mining_cursors (
			conversation_id TEXT PRIMARY KEY,
			created_at INTEGER NOT NULL,
			message_rowid INTEGER NOT NULL
		)`);
	}

	/** Latest inbound (user-role) message time in a conversation since `sinceTs` —
	 * lets reminder sweeps notice "the human already replied" and stay quiet. */
	lastInboundAt(conversationId: string, sinceTs: number): number | null {
		const row = this.db
			.prepare("SELECT MAX(created_at) AS t FROM messages WHERE conversation_id = ? AND role = 'user' AND created_at >= ?")
			.get(conversationId, sinceTs) as { t: number | null };
		return row?.t ?? null;
	}

	listConversations(): ConversationRow[] {
		return this.db
			.prepare("SELECT * FROM conversations ORDER BY updated_at DESC")
			.all() as ConversationRow[];
	}

	getConversation(id: string): ConversationRow | undefined {
		return this.db.prepare("SELECT * FROM conversations WHERE id = ?").get(id) as
			| ConversationRow
			| undefined;
	}

	/**
	 * Create if absent; returns the row. `origin` records where the conversation
	 * came from and is fixed at creation (ON CONFLICT keeps the first writer's).
	 * When omitted it is inferred from the id: IM adapters prefix conversation
	 * ids with `<channel>:` (e.g. `dt:group:…`), console ids are bare uuids.
	 */
	ensureConversation(id: string, title: string | null, origin?: string): ConversationRow {
		const now = Date.now();
		const inferred = origin ?? inferConversationOrigin(id);
		this.db
			.prepare(
				"INSERT INTO conversations (id, title, origin, created_at, updated_at) VALUES (?, ?, ?, ?, ?) " +
					"ON CONFLICT(id) DO NOTHING",
			)
			.run(id, title, inferred, now, now);
		return this.getConversation(id)!;
	}

	/** Whether a conversation is read-only in the console (created by an IM channel). */
	isReadOnly(id: string): boolean {
		return this.getConversation(id)?.origin === "im";
	}

	setTitle(id: string, title: string): void {
		this.db.prepare("UPDATE conversations SET title = ?, updated_at = ? WHERE id = ?").run(
			title,
			Date.now(),
			id,
		);
	}

	/**
	 * Store the conversation's PLATFORM name (a DingTalk group's title). Kept
	 * separate from setTitle so it never touches updated_at: this is metadata
	 * arriving with every inbound message, not user activity, and bumping it
	 * would reshuffle the sidebar order on each message. The name is what lets an
	 * admin refer to a group the only way they can — by name.
	 */
	setConversationName(id: string, name: string): void {
		this.db.prepare("UPDATE conversations SET title = ? WHERE id = ?").run(name, id);
	}

	touch(id: string): void {
		this.db.prepare("UPDATE conversations SET updated_at = ? WHERE id = ?").run(Date.now(), id);
	}

	deleteConversation(id: string): void {
		this.db.prepare("DELETE FROM context_checkpoints WHERE conversation_id = ?").run(id);
		this.db.prepare("DELETE FROM messages WHERE conversation_id = ?").run(id);
		this.db.prepare("DELETE FROM conversations WHERE id = ?").run(id);
		this.db.prepare("DELETE FROM work_mining_cursors WHERE conversation_id = ?").run(id);
	}

	/**
	 * Delete ONE-OFF machine conversations untouched since `cutoffMs`
	 * (scheduled-task runs / autonomous work / prompt-lab eval). Returns the
	 * number removed.
	 *
	 * Why only these origins (field 2026-10-13: the task list filled with
	 * hundreds of one-shot sched:/work: sessions the user can't act on): an IM
	 * conversation is a real chat the user may return to, and a console session
	 * is their own scratchpad — both are the user's data, never auto-deleted.
	 * A machine conversation is pure execution residue: its value is the push it
	 * already delivered, so age + inactivity is the right criterion.
	 *
	 * The id PREFIX is matched directly rather than the origin column: origin is
	 * only written by ensureConversation, so a row created by an older build may
	 * carry a different value, while the id prefix is immutable from birth. A
	 * conversation still being worked on has a fresh updated_at, so it is never
	 * pruned mid-run even when its prefix matches.
	 */
	/**
	 * Delete conversation RECORDS (message rows + telemetry) older than
	 * `cutoffMs`. Unlike pruneOneOffConversations this NEVER deletes
	 * conversations — the task list and every chat entry survive; only the
	 * message BODIES and turn/tool telemetry rows age out (field 2026-10-13:
	 * unbounded growth concern; a message row is small but 7×24 operation
	 * accumulates years of them). Returns the number of message rows removed.
	 */
	pruneOldMessages(cutoffMs: number): number {
		const run = this.db.prepare("DELETE FROM messages WHERE created_at < ?");
		const turns = this.db.prepare("DELETE FROM turn_events WHERE started_at < ?");
		const tools = this.db.prepare("DELETE FROM tool_events WHERE started_at < ?");
		// Derived summaries must expire with the history they describe.
		this.db.prepare("DELETE FROM context_checkpoints WHERE updated_at < ? OR conversation_id IN (SELECT conversation_id FROM messages WHERE created_at < ?)").run(cutoffMs, cutoffMs);
		const n = run.run(cutoffMs).changes;
		turns.run(cutoffMs);
		tools.run(cutoffMs);
		return n;
	}

	pruneOneOffConversations(cutoffMs: number): number {
		const rows = this.db
			.prepare("SELECT id FROM conversations WHERE updated_at < ? AND (id LIKE 'sched:%' OR id LIKE 'work:%' OR id LIKE 'eval:%')")
			.all(cutoffMs) as { id: string }[];
		for (const row of rows) this.deleteConversation(row.id);
		return rows.length;
	}

	listMessages(conversationId: string): MessageRow[] {
		return this.db
			.prepare("SELECT * FROM messages WHERE conversation_id = ? ORDER BY created_at ASC")
			.all(conversationId) as MessageRow[];
	}

	/** Keep the first retained user row as the checkpoint boundary. Resolve its
	 * identity in SQLite so equal timestamps and repeated text are unambiguous. */
	recordCompaction(id: string, summary: string, tokensBefore: number, firstKeptId: string): void {
		this.db.prepare(
			`INSERT INTO context_checkpoints (conversation_id, summary, tokens_before, before_ts, boundary_rowid, updated_at)
			 SELECT conversation_id, ?, ?, created_at, rowid, ? FROM messages
			 WHERE conversation_id = ? AND id = ? AND role = 'user'
			 ON CONFLICT(conversation_id) DO UPDATE SET summary = excluded.summary,
			 tokens_before = excluded.tokens_before, before_ts = excluded.before_ts,
			 boundary_rowid = excluded.boundary_rowid, updated_at = excluded.updated_at
			 WHERE excluded.boundary_rowid >= context_checkpoints.boundary_rowid`
		).run(summary, tokensBefore, Date.now(), id, firstKeptId);
	}

	listContextMessages(id: string): { rows: MessageRow[]; checkpoint?: ContextCheckpoint } {
		const checkpoint = this.db.prepare(
			"SELECT summary, tokens_before AS tokensBefore, before_ts AS beforeTs, updated_at AS updatedAt, boundary_rowid AS boundary FROM context_checkpoints WHERE conversation_id = ?"
		).get(id) as (ContextCheckpoint & { boundary: number }) | undefined;
		const rows = this.db.prepare(
			"SELECT * FROM messages WHERE conversation_id = ? AND rowid >= ? ORDER BY rowid DESC LIMIT 40"
		).all(id, checkpoint?.boundary ?? 0) as MessageRow[];
		return { checkpoint, rows: rows.reverse() };
	}

	/** Bounded tail read for reports (session_detail / widget session query):
	 * newest N rows, returned oldest→newest. Never loads the full history. */
	listMessagesTail(conversationId: string, limit: number): MessageRow[] {
		const rows = this.db
			.prepare("SELECT * FROM messages WHERE conversation_id = ? ORDER BY created_at DESC, id DESC LIMIT ?")
			.all(conversationId, Math.max(1, limit)) as MessageRow[];
		return rows.reverse();
	}

	/** Message count for a conversation (header totals without loading rows). */
	countMessages(conversationId: string): number {
		return (this.db
			.prepare("SELECT COUNT(*) AS c FROM messages WHERE conversation_id = ?")
			.get(conversationId) as { c: number }).c;
	}

	/** Recent tail for explicit lookbacks; automatic mining uses durable pages below. */
	listMessagesSince(conversationId: string, sinceTs: number, limit = 40): MessageRow[] {
		return this.db
			.prepare(
				"SELECT * FROM (SELECT * FROM messages WHERE conversation_id = ? AND created_at > ? ORDER BY created_at DESC LIMIT ?) ORDER BY created_at ASC",
			)
			.all(conversationId, sinceTs, limit) as MessageRow[];
	}

	/**
	 * Incremental page for the console's reconnect path, keyed by a COMPOSITE
	 * cursor (created_at, rowid).
	 *
	 * Why not `created_at > ?` alone (what the single-ts variant does): two
	 * messages can share a millisecond — a user turn and the assistant reply land
	 * in the same tick when the reply is instant, and an IM burst does it often.
	 * With a ts-only cursor the second one is skipped forever, because the cursor
	 * has already moved past that millisecond. `listMiningMessages` solved this
	 * the same way; this is the console-side twin.
	 */
	listMessagesSinceCursor(conversationId: string, after: MiningCursor | undefined, limit = 500): { rows: MessageRow[]; cursor: MiningCursor } {
		const rows = (after
			? this.db
					.prepare(
						`SELECT *, rowid AS mining_rowid FROM messages
						 WHERE conversation_id = ? AND (created_at > ? OR (created_at = ? AND rowid > ?))
						 ORDER BY created_at ASC, rowid ASC LIMIT ?`,
					)
					.all(conversationId, after.createdAt, after.createdAt, after.rowid, limit)
			: this.db
					.prepare("SELECT *, rowid AS mining_rowid FROM messages WHERE conversation_id = ? ORDER BY created_at ASC, rowid ASC LIMIT ?")
					.all(conversationId, limit)) as MiningMessageRow[];
		const last = rows[rows.length - 1];
		return {
			rows,
			cursor: last ? { createdAt: last.created_at, rowid: last.mining_rowid } : (after ?? { createdAt: 0, rowid: 0 }),
		};
	}

	getMiningCursor(conversationId: string): MiningCursor | undefined {
		return this.db.prepare(
			"SELECT created_at AS createdAt, message_rowid AS rowid FROM work_mining_cursors WHERE conversation_id = ?",
		).get(conversationId) as MiningCursor | undefined;
	}

	/** Oldest unprocessed page, NOT the tail: bounded scans must not skip backlog. */
	listMiningMessages(conversationId: string, cursor: MiningCursor, untilTs: number, limit = 25): MiningMessageRow[] {
		return this.db.prepare(`SELECT *, rowid AS mining_rowid FROM messages
			WHERE conversation_id = ? AND (created_at > ? OR (created_at = ? AND rowid > ?))
			AND created_at <= ? ORDER BY created_at ASC, rowid ASC LIMIT ?`)
			.all(conversationId, cursor.createdAt, cursor.createdAt, cursor.rowid, untilTs, limit) as MiningMessageRow[];
	}

	/** Advance only after a successful source scan; failures remain retryable. */
	setMiningCursor(conversationId: string, cursor: MiningCursor): void {
		this.db.prepare(`INSERT INTO work_mining_cursors (conversation_id, created_at, message_rowid)
			VALUES (?, ?, ?) ON CONFLICT(conversation_id) DO UPDATE SET
			created_at = excluded.created_at, message_rowid = excluded.message_rowid
			WHERE excluded.created_at > work_mining_cursors.created_at OR
			(excluded.created_at = work_mining_cursors.created_at AND excluded.message_rowid > work_mining_cursors.message_rowid)`)
			.run(conversationId, cursor.createdAt, cursor.rowid);
	}

	/** Per-conversation model override (null → use global default). */
	getModelOverride(conversationId: string): { supplierId: string; modelId: string } | null {
		const row = this.db
			.prepare("SELECT model_supplier_id AS s, model_model_id AS m FROM conversations WHERE id = ?")
			.get(conversationId) as { s: string | null; m: string | null } | undefined;
		if (row && row.s && row.m) return { supplierId: row.s, modelId: row.m };
		return null;
	}

	setModelOverride(conversationId: string, supplierId: string, modelId: string): void {
		this.db
			.prepare(
				"UPDATE conversations SET model_supplier_id = ?, model_model_id = ?, updated_at = ? WHERE id = ?",
			)
			.run(supplierId, modelId, Date.now(), conversationId);
	}

	/** Drop the per-conversation model pin so the conversation follows the global default again. */
	clearModelOverride(conversationId: string): void {
		this.db
			.prepare("UPDATE conversations SET model_supplier_id = NULL, model_model_id = NULL WHERE id = ?")
			.run(conversationId);
	}

	/** Idempotent projection from a durable execution into the UI transcript. */

	/**
	 * Delete persisted DELIVERY-TIME notices (the durable fallbacks) from every
	 * conversation's history. They are not employee speech, and replaying them into
	 * a durable transcript taught the model to imitate them (box, 2026-10-29: a
	 * session answered with "执行已暂停，请检查恢复状态。" verbatim after three such
	 * notices had accumulated in its imported history). Idempotent: returns the
	 * number of rows removed, so a second run removes nothing.
	 */
	sweepSyntheticFallbackReplies(): number {
		const rows = this.db.prepare("SELECT id, content FROM messages WHERE role = 'assistant'").all() as { id: string; content: string }[];
		const normalized = (text: string) => (text ?? "").replace(/\s+/g, "").trim();
		// Same distinctive-fragment rule as the durable import (SHARED constant —
		// the worker source-context excerpt uses it too, so a notice can never be
		// fed back to a worker as if the employee had said it): a reworded notice
		// must not silently stop being swept. Review 94189d6f P2: a row that
		// MERGES a real reply with the notice must lose only the notice segment —
		// deleting the whole row erased genuine answers from history/UI.
		const noticeRe = SYNTHETIC_FALLBACK_FRAGMENTS_RE;
		let changed = 0;
		const strip = this.db.prepare("UPDATE messages SET content = ? WHERE id = ?");
		const del = this.db.prepare("DELETE FROM messages WHERE id = ?");
		for (const row of rows) {
			if (!noticeRe.test(normalized(row.content))) continue;
			const stripped = stripNotice(row.content, noticeRe);
			if (stripped === null) {
				del.run(row.id); // pure notice — delete the row as before
			} else if (stripped !== row.content) {
				strip.run(stripped, row.id); // real answer survives, notice segment removed
			}
			changed += 1;
		}
		return changed;
	}
	appendMessageOnce(conversationId: string, role: "user" | "assistant", content: string, id: string): void {
		this.db.prepare("INSERT OR IGNORE INTO messages (id, conversation_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)").run(id, conversationId, role, content, Date.now());
		this.touch(conversationId);
	}

	appendMessage(
		conversationId: string,
		role: "user" | "assistant",
		content: string,
	): MessageRow {
		const now = Date.now();
		const id = randomUUID();
		this.db
			.prepare(
				"INSERT INTO messages (id, conversation_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)",
			)
			.run(id, conversationId, role, content, now);
		this.touch(conversationId);
		return { id, conversation_id: conversationId, role, content, created_at: now };
	}

	/**
	 * Record that a platform-verified sender appeared in a conversation. Called
	 * for EVERY inbound IM message — including ones we refuse to serve — because
	 * the roster is what lets an admin say "给这个群的人设权限" without knowing
	 * staffIds. Idempotent per (conversation, sender): repeats bump the counter and
	 * last-seen, and fill in a name the first time one is known.
	 */
	recordMember(conversationId: string, staffId: string, name?: string): void {
		const now = Date.now();
		this.db
			.prepare(
				`INSERT INTO conversation_members (conversation_id, staff_id, name, first_seen_at, last_seen_at, message_count)
				 VALUES (?, ?, ?, ?, ?, 1)
				 ON CONFLICT(conversation_id, staff_id) DO UPDATE SET
					last_seen_at = excluded.last_seen_at,
					message_count = message_count + 1,
					name = COALESCE(NULLIF(excluded.name, ''), name)`,
			)
			.run(conversationId, staffId, name?.trim() || null, now, now);
	}

	/** Observed participants of one conversation, most recently active first. */
	listMembers(conversationId: string): MemberRow[] {
		return this.db
			.prepare(
				"SELECT staff_id, name, first_seen_at, last_seen_at, message_count FROM conversation_members WHERE conversation_id = ? ORDER BY last_seen_at DESC",
			)
			.all(conversationId) as MemberRow[];
	}
}

/**
 * Infer a conversation's origin from its id. IM adapters prefix ids with their
 * channel (`dt:` / `feishu:` / `wecom:` / `echo:`); scheduled tasks use `sched:`,
 * autonomous work uses `work:`; everything else (bare uuids) is the console UI.
 */
export function inferConversationOrigin(id: string): string {
	if (/^(dt|feishu|wecom|echo):/.test(id)) return "im";
	if (id.startsWith("sched:")) return "scheduled";
	// Unattended work MUST NOT inherit the console's implicit admin trust.
	if (id.startsWith("work:")) return "work";
	// Prompt-lab evaluation runs: isolated, never persisted, excluded from telemetry
	// so the improvement loop does not measure its own experiments.
	if (id.startsWith("eval:")) return "eval";
	// Embedded-assistant widget conversations (v0.2.176): served to BUSINESS
	// systems' end users over a bearer-token HTTP surface. They are REMOTE and
	// untrusted — never treat them as the local console (RBAC trust boundary),
	// and never let them write profile-scope memory.
	if (id.startsWith("widget:")) return "widget";
	// ACP transport (2026-11): remote machine clients (Synapse). Like widget,
	// REMOTE and untrusted — never inherits the console's implicit admin; the
	// turn's verified actor carries the role instead.
	if (id.startsWith("acp:")) return "acp";
	return "console";
}
