/**
 * Internal delivery-policy narration must not reach a group chat.
 *
 * Field report (2026-11-18): a background check correctly posted its failure
 * reason to the group, but the same message ended with
 * 「已记 daily_run.log，不通知群。」 — the task's INTERNAL bookkeeping and
 * delivery instruction, echoed verbatim by the model. Delivered to the very
 * group it claims not to notify, it reads as a contradiction and leaks internal
 * run-log names into a customer-facing channel.
 *
 * Why a gate and not a prompt rule: the instruction lives in the task prompt,
 * and the model narrates it. `shouldPushScheduledResult` only inspects target /
 * silence / error, never the body, so no existing layer could catch this.
 *
 * User ruling (2026-11-18): failures DO go to the group WITH their reason; the
 * internal clause must not appear. Scope: every group-bound BACKGROUND-task
 * delivery. Foreground chat is deliberately untouched — 「这个任务不会通知群」 is
 * a legitimate answer to a user's question, and rewriting it would destroy
 * meaning. 1:1 pushes are untouched for the same reason (the ruling is about
 * groups).
 *
 * Deliberate limits:
 *  - clause-level removal, never a whole-message withhold: the failure reason
 *    and its evidence numbers are the deliverable;
 *  - only RUN-LOG bookkeeping (.log/.jsonl) is internal. A deliverable file
 *    name (report.xlsx / 明细.md) is information the user needs and survives;
 *  - bracket-aware splitting, so a clause inside （…） is never cut in half and
 *    leave unbalanced punctuation;
 *  - if a message consisted ONLY of internal clauses, a neutral line is sent
 *    instead of nothing: silence must never hide that a run happened, and the
 *    replacement claims neither success nor failure.
 */

/** Delivery kinds emitted by background runners (scheduled runs, work windows,
 * workers, crash recovery). Foreground chat kinds ("chat", "chat-progress",
 * "task-plan", "file") are intentionally absent. */
export const BACKGROUND_DELIVERY_KINDS: ReadonlySet<string> = new Set([
	"work-result",
	"work-progress",
	"work-notice",
	"worker-result",
	"worker-progress",
	"scheduled-result",
	"scheduled-progress",
	"scheduled-heartbeat",
	"scheduled-note",
	"durable-recovered",
]);

export function isBackgroundDeliveryKind(kind: string | undefined): boolean {
	return Boolean(kind && BACKGROUND_DELIVERY_KINDS.has(kind));
}

/** Group ids carry the channel's group namespace. Same convention the scheduler
 * tool uses when it describes a push target; a second IM channel must move this
 * behind the adapter rather than add another prefix here. */
export function isGroupConversation(conversationId: string): boolean {
	return conversationId.startsWith("dt:group:");
}

/** 「不通知群」/「无需推送到群聊」/「不再发群里」… — a delivery POLICY statement. */
const DELIVERY_POLICY_CLAUSE =
	/(?:不|无需|无须|不再|勿|别|禁止)\s*(?:再)?\s*(?:通知|推送|发送|播报|上报|发)(?:到|至)?\s*(?:本群|该群|群聊|群里|群)/;

/** 「已记 daily_run.log」/「已写入 run.jsonl」… — internal RUN-LOG bookkeeping.
 * Deliverable extensions are excluded on purpose (see the module comment). */
const RUN_LOG_BOOKKEEPING_CLAUSE =
	/已(?:记录|记入|记到|记|写入|落盘|追加到|追加至)\s*[`'"“”]?[A-Za-z0-9_.\-/\\]+\.(?:log|jsonl)(?![A-Za-z0-9])/i;

const OPEN_BRACKETS = "（(【[「『";
const CLOSE_BRACKETS = "）)】]」』";
const CLAUSE_DELIMITERS = "，,；;。";

interface Clause { text: string; delim: string }

/** Split one line into top-level clauses, keeping each delimiter. Delimiters
 * INSIDE brackets belong to the clause: cutting there would unbalance them. */
function splitClauses(line: string): Clause[] {
	const clauses: Clause[] = [];
	let depth = 0;
	let buffer = "";
	for (const ch of line) {
		if (OPEN_BRACKETS.includes(ch)) depth += 1;
		else if (CLOSE_BRACKETS.includes(ch)) depth = Math.max(0, depth - 1);
		if (depth === 0 && CLAUSE_DELIMITERS.includes(ch)) {
			clauses.push({ text: buffer, delim: ch });
			buffer = "";
			continue;
		}
		buffer += ch;
	}
	if (buffer) clauses.push({ text: buffer, delim: "" });
	return clauses;
}

function isInternalClause(text: string): boolean {
	const probe = text.trim();
	if (!probe) return false;
	return DELIVERY_POLICY_CLAUSE.test(probe) || RUN_LOG_BOOKKEEPING_CLAUSE.test(probe);
}

/** Depth cap for nested brackets: pathological input must not recurse forever. */
const MAX_BRACKET_DEPTH = 8;

/**
 * Clean one segment: first recurse into bracket groups, then drop internal
 * top-level clauses.
 *
 * Recursion matters: judging a whole clause by a regex that also sees inside
 * （…） dropped the ENTIRE clause — taking the failure reason with it — when the
 * policy phrase was merely a parenthetical note. Cleaning the inner text keeps
 * the evidence and still removes the internal phrase.
 */
function cleanSegment(segment: string, depth: number): NarrationStripResult {
	let removed = 0;
	let withBrackets = "";
	let i = 0;
	while (i < segment.length) {
		const open = segment[i];
		const openIdx = OPEN_BRACKETS.indexOf(open);
		if (openIdx < 0 || depth >= MAX_BRACKET_DEPTH) {
			withBrackets += open;
			i += 1;
			continue;
		}
		const close = CLOSE_BRACKETS[openIdx];
		let level = 1;
		let j = i + 1;
		while (j < segment.length && level > 0) {
			if (segment[j] === open) level += 1;
			else if (segment[j] === close) level -= 1;
			if (level > 0) j += 1;
		}
		if (level !== 0) {
			// Unbalanced: treat the rest as plain text rather than guess a span.
			withBrackets += segment.slice(i);
			break;
		}
		const inner = cleanSegment(segment.slice(i + 1, j), depth + 1);
		removed += inner.removed;
		// An emptied bracket group carries no information: drop it whole.
		if (inner.text.trim()) withBrackets += `${open}${inner.text}${close}`;
		i = j + 1;
	}
	const clauses = splitClauses(withBrackets);
	const kept = clauses.filter((clause) => {
		if (isInternalClause(clause.text)) {
			removed += 1;
			return false;
		}
		return true;
	});
	if (kept.length === clauses.length) return { text: withBrackets, removed };
	if (kept.length === 0) return { text: "", removed };
	let rebuilt = kept.map((clause) => `${clause.text}${clause.delim}`).join("");
	// A removed trailing clause leaves a dangling delimiter. At line level close
	// the sentence; INSIDE brackets there is no sentence to close, so just drop it
	// (「（…未生效。）」 would be a punctuation artifact).
	rebuilt = depth > 0 ? rebuilt.replace(/[，,；;。]\s*$/, "") : rebuilt.replace(/[，,；;]\s*$/, "。");
	return { text: rebuilt, removed };
}

/** Sent when nothing user-facing remains. States neither success nor failure. */
export const INTERNAL_ONLY_NOTICE = "ℹ️ 本轮后台任务没有对外说明内容（内部记账已省略），详情见运行日志。";

export interface NarrationStripResult {
	text: string;
	/** Number of internal clauses removed (0 = text untouched). */
	removed: number;
}

/**
 * Remove internal delivery-policy / run-log clauses from a background report.
 * Returns the original text when nothing matched, so ordinary reports keep
 * their exact bytes (including markdown tables and links).
 */
export function stripInternalDeliveryNarration(text: string): NarrationStripResult {
	if (!text) return { text, removed: 0 };
	let removed = 0;
	const keptLines: string[] = [];
	for (const line of text.split("\n")) {
		const cleaned = cleanSegment(line, 0);
		removed += cleaned.removed;
		// Preserve blank lines so paragraph structure is not silently merged.
		keptLines.push(cleaned.removed > 0 ? cleaned.text : line);
	}
	if (removed === 0) return { text, removed: 0 };
	const cleaned = keptLines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
	return { text: cleaned || INTERNAL_ONLY_NOTICE, removed };
}
