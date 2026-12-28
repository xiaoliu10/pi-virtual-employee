/**
 * Router triage — decides whether an IM message runs inline (foreground turn)
 * or is dispatched to a background work item (Worker).
 *
 * DESIGN (docs/design/router-worker.md, D1): triage is CONSERVATIVE. Sending a
 * simple question to the background is the worst possible experience
 * (「你好」→「已转后台执行」), so dispatch needs POSITIVE evidence on two axes:
 *
 *   1. the plan the side pass produced has ≥2 numbered steps, AND
 *   2. the message contains a long-running action verb (部署/抓取/批量/爬取/
 *      监控/导出/登录+X …).
 *
 * Anything else — including EVERY failure mode (no plan, LLM down, malformed
 * plan, single step, short question) — stays in the foreground exactly as
 * before. A triage failure must never turn a message into a black hole.
 *
 * This module is pure (no I/O, no config) so the thresholds are testable
 * without a model.
 */

/** Verbs that imply work measured in minutes, not seconds. */
const LONG_RUNNING_VERBS: readonly string[] = [
	"部署", "上线", "发布",
	"抓取", "爬取", "采集", "批量", "遍历", "循环处理",
	"监控", "持续观察", "持续盯", "轮询", "定时",
	"录入", "导入", "导出", "生成报告", "生成日报", "生成报表", "对账", "核对全部",
	"全量", "重跑", "回放", "迁移", "备份", "归档",
	"跑完", "跑一遍", "跑测试", "编译", "构建", "打包",
	"下载全部", "下载所有", "逐条", "逐个",
	// Field 2026-11-09: 「继续 登录生产后台管理」 died as foreground narration —
	// 登录 was a task verb (task-planner looksLikeTask) but absent from this list.
	// Same conservative rule as the 盯/爬 probe below: multi-character forms only.
	"登录", "登陆", "检查", "验证", "打开", "访问", "上传", "同步", "重启",
];
// Review probe 2026-11-04: 「老板天天盯着我们」「周末去爬山」 + a 2-step plan
// both mis-dispatched because the single characters 盯/爬 match casual chat.
// Only multi-character forms stay.

/** Verbs that are explicitly SHORT — presence forces the foreground even if a
 *  long verb also appears (「监控脚本在哪」is a question about a script). */
const QUESTION_MARKERS: readonly RegExp[] = [
	/^(请问|问下|问一下|帮我查一下|查一下|查查)/,
	/(在哪|是什么|什么意思|为什么|怎么回事|怎么样|吗|呢)[？?]?$/,
	/^\s*(你好|在吗|hi|hello)/i,
	// Leading interrogatives: 「为什么昨天的对账任务又失败了帮我重新对一遍」 has
	// no ending marker — the ending-anchored rules above let it mis-dispatch
	// (review probe 2026-11-04). A message that OPENS with a question word is a
	// question even when it later contains task verbs.
	/^(为什么|怎么|如何|啥|什么)[，,？?]/,
];

/**
 * Signals that a request is a DEEP task regardless of its verb or plan
 * (field 2026-11-06, Nova): 「去 sls 帮我查一下这比流水」 sat in the single chat's
 * serial queue behind another task for 40+ minutes. It matches none of the
 * "long-running" verbs, and the side pass produced no plan that day — so the
 * Router never dispatched it and two unrelated jobs serialized in one chat.
 *
 * A request that names an EXTERNAL SYSTEM and an investigation/collection
 * action is minutes of work by nature: browser automation, log queries,
 * 堡垒机/跳板机 hops. It must go to a Worker even without a plan.
 */
const EXTERNAL_SYSTEM_MARKERS: readonly RegExp[] = [
	/\bsls\b/i, /日志/, /堡垒机/, /跳板机/, /后台系统/, /管理端/, /控制台/,
	/数据库|\bdb\b/i, /\bapi\b/i, /接口/, /工单/,
];

const DEEP_TASK_VERBS: readonly string[] = [
	"查一下", "查查", "查询", "排查", "定位", "分析", "核对", "对一下",
	"取一下", "拉一下", "导一下", "跑一下", "看一下日志", "追一下",
];

/** True when the message names an external system AND an investigation action. */
export function isDeepTask(text: string): boolean {
	const t = text ?? "";
	if (!EXTERNAL_SYSTEM_MARKERS.some((re) => re.test(t))) return false;
	return DEEP_TASK_VERBS.some((v) => t.includes(v));
}

/** Pure conversation, never work: greetings, thanks, short acknowledgements. */
/**
 * Acknowledgement vocabulary. A message made ENTIRELY of these (plus
 * punctuation) is conversation, however long: 「好的，收到，谢谢啊」 must never
 * become a background task.
 */
const SMALL_TALK_WORDS: readonly string[] = [
	"你好", "您好", "在吗", "哈喽", "hello", "hi", "hey", "早上好", "晚上好", "下午好", "早安", "晚安",
	"谢谢", "多谢", "感谢", "辛苦了", "麻烦你了",
	"好的", "好滴", "好嘞", "收到", "明白", "了解", "知道了", "没问题", "可以", "行", "好",
	"嗯", "哦", "ok", "okay",
	// Sentence-final particles: 「好的，收到，谢谢啊」/「明白了，辛苦了」 leave one
	// of these behind after the words above are stripped.
	"啊", "了", "呢", "吧", "呀", "哈", "啦", "嘛", "的",
];

/** True for greetings/acknowledgements — the only chat that never routes. */
export function isSmallTalk(text: string): boolean {
	const t = (text ?? "").trim();
	if (!t || t.length > 40) return false;
	// Strip punctuation and every acknowledgement word, then require nothing
	// meaningful to remain. Word list instead of one regex so 「好的，收到，谢谢啊」
	// and 「好的收到」 behave identically.
	let rest = t.replace(/[\s，,。.!！?？~、;；\-—…·]+/g, "");
	for (const w of SMALL_TALK_WORDS) rest = rest.split(w).join("");
	return rest.length === 0;
}
export interface TriageInput {
	/** The raw user message. */
	text: string;
	/** The plan text the side pass produced, or undefined when it produced none. */
	plan?: string;
	/** Whether the structural task detector fired (looksLikeTask). */
	looksLikeTask: boolean;
}

export interface TriageDecision {
	/** true → dispatch to a background work item. */
	dispatch: boolean;
	/** Machine-readable reason, always populated (for logs and tests). */
	reason: "disabled" | "not-task" | "no-plan" | "too-few-steps" | "no-long-verb" | "question" | "reference" | "dispatch" | "deep-task" | "task" | "chat";
	/** Number of numbered steps found in the plan (0 when no plan). */
	steps: number;
}

/**
 * Count numbered plan steps. Accepts the shapes the planner actually emits
 * (`1. …`, `1) …`, `1、…`, `1．…`) and ignores numbering that appears mid-line
 * (「第 1 步」inside prose is not a step).
 */
export function countPlanSteps(plan: string | undefined): number {
	if (!plan) return 0;
	let max = 0;
	for (const line of plan.split(/\r?\n/)) {
		// Same separator set as parsePlan ([.、）)]), so the step count the
		// triage sees matches the plan the parser accepted (review P2-2: the
		// fullwidth ） was counted by parsePlan but not here → safe undercount).
		const m = /^\s*(\d{1,2})\s*[.)、）．]\s*\S/.exec(line);
		if (!m) continue;
		const n = Number(m[1]);
		// Require the sequence to start at 1 and stay monotonic-ish; a stray
		// "2." inside a sentence must not inflate the count.
		if (n === max + 1) max = n;
	}
	return max;
}

/** A bare context token: a verification code / serial number / order id /
 * UUID — alphanumeric (plus . _ -), no CJK, no spaces, ≤64 chars after
 * stripping trailing punctuation. Such a message is never a self-contained
 * task: it ANSWERS or REFERENCES something the conversation already
 * established (「875055」, 「1234567890123456789」, 「ORDER-2026-11-10-0001」).
 * Dispatching it spawns a worker born without the chat history — the
 * 2026-11-08/11-10 field bug (worker guessed 「订单系统」 and asked the user
 * what the number was). ONE implementation, shared with the worker-service
 * inject gate (single-implementation rule).
 *
 * Deliberate trade-off (review 7ba60092 P3-1): English confirmation words
 * (ok/done/continue/retry) also match and, for DONE workers, go to the
 * foreground instead of continuing the worker's private session — acceptable:
 * the foreground carries full chat history, and the CJK continuation words the
 * contract promises (继续/结果呢/重新执行) are unaffected. LIVE workers receive
 * everything unconditionally (verification-code handoff). */
const BARE_CONTEXT_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._\-]{0,63}$/;
const TRAILING_PUNCT_RE = /[。，、！？.!?,;；:~～…]+$/;
export function isBareContextToken(text: string): boolean {
	const t = (text ?? "").trim().replace(TRAILING_PUNCT_RE, "").trim();
	return BARE_CONTEXT_TOKEN_RE.test(t);
}

/** True when a settled worker reply's LAST sentence asks the user to send
 * something (a verification code / password / id) — the natural pause of an
 * interactive run. Deliberately NARROW, in BOTH dimensions:
 *
 * · Tail-anchored: only the last ~160 chars are examined. Review 20886054 P1-1
 *   probe-proved that full-text matching catches mid-report quotations and
 *   past-tense narration (「登录页一直提示请输入验证码，重试三次后放弃」「系统告诉我
 *   该订单已退款」) and would silently re-open the 2026-11-08 bare-token
 *   incident via an incidental substring; the ask that captures an answer is
 *   by definition the LAST thing the worker said.
 * · Curated branches only: the loosest shapes (告诉我/需要你/\d位数字) are gone
 *   for the same reason. Quoted UI prompts are excluded via lookbehind. Every
 *   uncertain shape fails open toward the foreground (the pre-fix behaviour).
 *   Known misses (accepted): English asks, 「请回复 1 或 2」选择题, asks inside
 *   error/cancel columns of non-terminal runs.
 *
 * Field 2026-11-10: a spay-login worker ended its turn with 「……发给我（6位
 * 数字），我立刻用它完成登录继续跑。」; the user's bare 「847159」 hit the
 * bare-token gate and fell to a foreground that had NEVER seen the question
 * (worker deliveries are push-only since 0.2.208, they never enter the chat
 * history), so the model answered 「这串数字我这边没有对应的上下文」. */
const INPUT_REQUEST_RE = /(发给我|发我一下|(?<!提示|要求|让)请输入|请填写|请提供|需要你(提供|回复|发送|发我|确认|补充|上传)|回复我|回我一下|把.{0,24}发给我|收到.{0,12}(后|再)(我)?(立刻|马上|就|再)?(继续|执行|完成|用它))/;

/**
 * GROUP-chat asks (field 2026-12-28, Nova group) — v4 after reviews 25432f8a /
 * 563c2b2c / c8e93ddf. The SAME interactive pause worded for a group — 「把验证
 * 码回复到群里，我立即完成登录」「验证码请发到群里」「在群里回复验证码即可」.
 * Every branch of INPUT_REQUEST_RE above is single-chat shaped (发给我/请提供/
 * 需要你…), so a group ask missed the ask-then-settled handoff entirely and the
 * user's bare code fell to the foreground, which holds none of the worker's
 * execution context (worker deliveries are push-only since 0.2.208):
 * 「上下文里没有正在等待输入的任务」.
 *
 * Discipline: a MISSED ask fails open toward the foreground (pre-fix
 * behaviour), but a FALSE POSITIVE routes a bare token into a worker that never
 * asked — the 2026-11-08/11-10 incident class. So every ask must survive ALL of:
 *
 *  1. EVERY destination match is examined (matchAll); a vetoed report never
 *     hides a later genuine ask (review ①).
 *  2. The destination is the GROUP ITSELF — 群 must be followed by 里/内/中 or
 *     a non-word boundary, so 群文件/群公告/群待办/群直播/群友/群主 never match (②).
 *  3. Completion wording AFTER the destination vetoes it (了/请查收/已完成/
 *     已发送/已同步/已发), and relay wording right before it (转发到群里) (③).
 *  4. A completion word (已/已经/刚/刚才/之前) in the SAME sub-clause before the
 *     destination makes it a report — 「已把结果发到群里」「刚把结果发到群里」
 *     「之前把收到的验证码发到群里」 — unless an explicit request marker follows
 *     it that is not itself completed (已请… is a report too). Bounded (review
 *     c8e93ddf P1-B): a completion word INSIDE the 把-object modifies a noun
 *     (「把之前收到的验证码发到群里」「把登录成功的截图发到群里」) and one before
 *     the last comma belongs to the previous sub-clause (「已同步旧记录，把新
 *     验证码发到群里就行」「刚才那条作废，最新的验证码发到群里就行」).
 *  5. A request marker must exist in the ask CLAUSE (sentence-local), before
 *     the destination or right after it (即可/就行/吧/一下/就可) (⑤).
 *  6. Negation vetoes BOTH authorisation paths: 不用/别/不要 immediately before
 *     the marker (不用把/别把) or immediately before the destination verb when
 *     only an after-marker authorises (「不用发到群里，私聊即可」) (review P0-2).
 *  7. A 把/将 clause whose subject is the worker itself is a self-commitment,
 *     not a request (「我先把数据拉下来，再把结果发到群里」) — unless an explicit
 *     request marker precedes the 把 (「我请你把验证码发到群里」) or the subject
 *     has switched to the user before the 把 (「我这边卡在验证码了，你把验证码
 *     发到群里」) (review c8e93ddf P1-A). The switch must be a REAL one: 你/您
 *     after both the last self reference and the last comma in the clause, and
 *     not possessive (「我先把你的那份数据拉下来，再把结果发到群里」 stays a
 *     self-commitment — review 1a5a3b7b P1).
 */
const GROUP_DEST_ASK_RE = /(?:发|回复|贴|粘)(?:到|在|进)?\s*(?:本|我们|这个|该|咱|QQ)?\s*群(?:里|内|中|(?![\u4e00-\u9fa5A-Za-z0-9]))|群(?:里|内|中)(?:回复|发|贴|粘|回)/g;
/** Request markers; the LAST one in the clause decides the shape. */
const GROUP_ASK_MARKER_RE = /(请|麻烦|劳驾|烦请|需要你|务必|记得|把|将)/g;
const GROUP_ASK_EXPLICIT_RE = /(请|麻烦|劳驾|烦请|需要你|务必|记得)/;
/** An explicit marker that is itself completed (已请/已经请) is a report, not
 *  an override of the completion veto. */
const GROUP_ASK_EXPLICIT_LIVE_RE = /(?<!已)(?<!已经)(请|麻烦|劳驾|烦请|需要你|务必|记得)/;
const GROUP_ASK_AFTER_RE = /(即可|就行|吧|一下|就可)/;
/** Negation immediately before a request marker (「别急，请把…」 is an ask). */
const GROUP_ASK_NEGATION_RE = /(?:不用|不要|无需|不必|不需要|别|甭)(?:把|将|请|麻烦|需要你|务必|记得)/;
/** Negation immediately before the destination when only an after-marker
 *  authorises the clause (「不用发到群里，私聊即可」). */
const GROUP_ASK_NEGATION_TAIL_RE = /(?:不用|不要|无需|不必|不需要|别|甭)$/;
const GROUP_ASK_SELF_ACTOR_RE = /(我|我们|本人|这边)/g;
/** The worker's own deliverables. When a 把-object is one of these, the clause
 *  reports the worker's own output rather than asking the user for input. */
const GROUP_WORKER_OUTPUT_RE = /(结果|报表|报告|日报|周报|对账单|清单|分析|总结|明细|汇总|通知|结论|成果|产出)/;
// Data and documents may belong to either party. An inferred subject change
// needs an active wait followed immediately by a condition addressed to the
// user. A past timeout, a recovery or a reassurance cannot supply that pair.
const GROUP_WORKER_OUTPUT_AMBIG_RE = /数据|文档/;
const GROUP_CURRENT_WAIT_RE = /^(?:我(?:们)?(?:这边)?|这边|本人)(?:现在|目前)?(?:还|一直|仍然|仍)?(?:卡住了?|卡在[^，,]{1,8}|在等(?:待)?|没收到|收不到|等不到)(?:了)?$/;
const GROUP_USER_CONDITION_RE = /^[你您](?:那边)?(?:也)?(?:方便(?:的话|时)?|有空(?:的话|时)?|有消息了|收到后|拿到后)$/;

function asksForSharedInput(head: string): boolean {
	const parts = head.split(/[，,]/).map((part) => part.trim());
	// Only the LAST TWO sub-clauses before 把 decide: a current first-person
	// wait followed by a condition addressed to the user. Filler between them
	// and 把 (帮忙/那就) is allowed — the self-actor check still vetoes
	// 「你方便的话，我再把…」.
	return GROUP_USER_CONDITION_RE.test(parts.at(-2) ?? "")
		&& GROUP_CURRENT_WAIT_RE.test(parts.at(-3) ?? "");
}
/** Asides that look like a topic but are independent comments about something
 *  else — they never switch the subject of the 把 clause. */
const GROUP_ASIDE_RE = /(看一下|看下|看看|放心|别急|稍等|稍候|你那边也|你放心|说的对|说的没错|说了算)/;
const GROUP_ASK_RELAY_RE = /转$/;
/** Completion words that make the sub-clause a REPORT when they precede the
 *  destination with no live request marker after them. */
const GROUP_ASK_DONE_MARK_RE = /(已经|已(?!知)|刚才|之前|刚)/g;
const GROUP_ASK_DONE_AFTER_RE = /(?:请查收|已查收|已完成|已发送|已发出|已同步|已发)/;
const GROUP_SENTENCE_BREAK_RE = /[。！？!?\n；;]/;

function looksLikeGroupAsk(tail: string): boolean {
	for (const m of tail.matchAll(GROUP_DEST_ASK_RE)) {
		const start = m.index ?? 0;
		const end = start + m[0].length;
		// Sentence-local windows: wording in an earlier sentence neither vetoes
		// nor authorises the ask in the last one.
		const beforeRaw = tail.slice(Math.max(0, start - 24), start);
		// The after-window stops at the NEXT destination: completion wording that
		// belongs to a later clause (「…发到群里，日报已发到群里」) says nothing
		// about THIS destination and must not veto the ask in front of it.
		const rest = tail.slice(end);
		const nextDest = new RegExp(GROUP_DEST_ASK_RE.source, "g").exec(rest);
		const afterRaw = rest.slice(0, Math.min(12, nextDest ? nextDest.index : rest.length));
		let cut = 0;
		for (let i = 0; i < beforeRaw.length; i++) {
			if (GROUP_SENTENCE_BREAK_RE.test(beforeRaw[i] as string)) cut = i + 1;
		}
		const clauseBefore = beforeRaw.slice(cut);
		const afterBreak = afterRaw.search(GROUP_SENTENCE_BREAK_RE);
		const clauseAfter = afterBreak >= 0 ? afterRaw.slice(0, afterBreak) : afterRaw;
		// (3) adjacency vetoes around the destination itself.
		const pre1 = tail.slice(Math.max(0, start - 1), start);
		if (GROUP_ASK_RELAY_RE.test(pre1)) continue;
		if (/^了/.test(afterRaw) || GROUP_ASK_DONE_AFTER_RE.test(clauseAfter)) continue;
		// (5) a request marker must exist in the ask clause (before or after).
		let markerKind: "explicit" | "ba" | null = null;
		let markerIndex = -1;
		for (const mm of clauseBefore.matchAll(GROUP_ASK_MARKER_RE)) {
			markerKind = mm[1] === "把" || mm[1] === "将" ? "ba" : "explicit";
			markerIndex = mm.index ?? -1;
		}
		const afterAsk = GROUP_ASK_AFTER_RE.test(clauseAfter);
		if (!markerKind && !afterAsk) continue;
		// (6) negation vetoes BOTH authorisation paths.
		if (GROUP_ASK_NEGATION_RE.test(clauseBefore)) continue;
		if (!markerKind && GROUP_ASK_NEGATION_TAIL_RE.test(clauseBefore)) continue;
		// (7) 把/将 clause: the worker itself must not be the subject.
		if (markerKind === "ba") {
			const head = clauseBefore.slice(0, markerIndex);
			// (review 247d3f13, variant C) the 把-object between 把/将 and the
			// destination tells report from ask: when it is the worker's OWN output
			// (结果/报表/报告/数据/对账单/明细/汇总/结论…), a 你-initial sub-clause is
			// a comment, not the subject — self-commitments must never route a bare
			// token. Scoped to the topic-comment switch ONLY: a direct-window switch
			// (「我先跑完对账然后你那边把结果发到群里」) is a genuine ask and stays.
			const objectText = clauseBefore.slice(markerIndex + 1);
			const objectIsWorkerOutput = GROUP_WORKER_OUTPUT_RE.test(objectText)
				|| (GROUP_WORKER_OUTPUT_AMBIG_RE.test(objectText) && !asksForSharedInput(head));
			if (!GROUP_ASK_EXPLICIT_RE.test(head)) {
				// Never .test() a /g module regex (lastIndex leaks across calls):
				// derive the last self reference from matchAll instead.
				let lastSelf = -1;
				let selfLen = 0;
				for (const sm of head.matchAll(GROUP_ASK_SELF_ACTOR_RE)) {
					lastSelf = sm.index ?? -1;
					selfLen = sm[0].length;
				}
				// Subject switched to the user after the last self reference — but only
				// a real subject switch counts: 你的/您的 is a possessive inside the
				// worker's own clause (「我先把你的那份数据拉下来，再把结果发到群里」),
				// and a 你 before the last comma belongs to the previous sub-clause.
				const headComma = Math.max(head.lastIndexOf("，"), head.lastIndexOf(","));
				const afterSelf = head.slice(Math.max(lastSelf + selfLen, headComma + 1));
				let switchToUser = /[你您](?!的)/.test(afterSelf);
				if (!switchToUser) {
					// Topic-comment (review 94dab251 B2): the subject may sit in the
					// PREVIOUS sub-clause (「我这边卡住了，你方便的话，把验证码发到群里」).
					// Count it only when a sub-clause STARTS with 你/您 and neither that
					// sub-clause nor anything after it names the worker as the actor.
					const parts = head.split(/[，,]/);
					for (let i = 0; i < parts.length; i++) {
						const part = parts[i] ?? "";
						if (!/^[你您](?!的)/.test(part)) continue;
						// (review 4354b7ac) 「你看一下」「你放心」「你那边也确认了」 are
						// asides, not the 把-clause subject — they must never switch it.
						// (review bb543488) a CONDITION/TOPIC whitelist was too narrow:
						// 「你发一份就行」「你那边有消息了」「你也方便的话」 are genuine
						// asks even without a generic topic keyword.
						if (GROUP_ASIDE_RE.test(part)) continue;
						// (review bb543488 #1) the worker's own subject may still govern
						// the 把 clause: a self word inside this sub-clause
						// (「你看到后我核对一下」) or after it
						// (「你方便的话，我再把结果发到群里」) keeps it a self-commitment.
						let selfInside = false;
						for (const _ of part.matchAll(GROUP_ASK_SELF_ACTOR_RE)) { selfInside = true; break; }
						let selfAfter = false;
						for (const _ of parts.slice(i + 1).join("，").matchAll(GROUP_ASK_SELF_ACTOR_RE)) { selfAfter = true; break; }
						if (!selfInside && !selfAfter && !objectIsWorkerOutput) { switchToUser = true; break; }
					}
				}
				if (lastSelf >= 0 && !switchToUser) continue;
			}
		}
		// (4) completion word in the same sub-clause before the destination.
		const lastComma = Math.max(clauseBefore.lastIndexOf("，"), clauseBefore.lastIndexOf(","),
			clauseBefore.lastIndexOf("："), clauseBefore.lastIndexOf(":"));
		let lastDone = -1;
		let lastDoneIsJust = false;
		for (const d of clauseBefore.matchAll(GROUP_ASK_DONE_MARK_RE)) {
			const at = d.index ?? -1;
			if (markerKind === "ba" && at > markerIndex) continue; // inside the 把-object: modifies a noun
			if (at < lastComma) continue; // belongs to the previous sub-clause
			lastDone = at;
			// 刚好 is a real completion adverb (「刚好把结果发到群里」 = just posted),
			// but it also opens genuine asks (「刚好把验证码发到群里就行」) — those
			// carry an after-marker, so only an explicit ask tail rescues it
			// (review 94dab251 B1: v5's 刚(?!才|好) turned 刚好 reports into asks).
			lastDoneIsJust = d[0] === "刚" && clauseBefore[at + 1] === "好";
		}
		if (lastDone >= 0 && !GROUP_ASK_EXPLICIT_LIVE_RE.test(clauseBefore.slice(lastDone)) && !(lastDoneIsJust && afterAsk)) continue;
		return true;
	}
	return false;
}

export function looksLikeInputRequest(text: string): boolean {
	const t = (text ?? "").trim();
	if (!t) return false;
	// Tail window only (review 20886054 P1-1/P2-1): bounds cost on any length
	// and matches the semantics — the ask is the last thing that was said.
	const tail = t.length > 160 ? t.slice(-160) : t;
	return INPUT_REQUEST_RE.test(tail) || looksLikeGroupAsk(tail);
}

/** Option markers a choice list uses. Accepts the shapes the worker actually
 * emits: `A.` / `A、` / `(A)` / `A)` / `**A**` / `- **A**` and the digit forms
 * `1.` / `(2)` / `**3**`, each at the start of a line (after an optional list
 * marker/whitespace). Anchored so mid-prose words cannot impersonate a list.
 * Full-width letters/digits/punctuation are normalized before matching. */
const CHOICE_OPTION_RE = /(?:^|[\n\r])\s*(?:[-*+]\s*)?[*_]{0,2}\(?[A-Za-z1-9][)）.、:：][*_]{0,2}|(?:^|[\n\r])\s*(?:[-*+]\s*)?[*_]{1,2}[A-Za-z1-9][*_]{1,2}/gm;
/** Tail wording that signals the user is expected to pick one of the options. */
const CHOICE_ASK_RE = /(选哪个|选哪[个种一]|要哪种|要哪个|回[个复]?字母|请选择|选择(?:哪个|哪一项|一项|哪个项)?|你的选择|怎么选|选一下|[A-Za-z1-9]\s*还是\s*[A-Za-z1-9]|回复?\s*[A-Za-z1-9]|回\s*[A-Za-z1-9])/;

/** Normalize full-width letters/digits/punctuation so Ａ．/（A）/１、 match the
 * ASCII option grammar. Kept local: only the choice detector needs it. */
function normalizeChoiceText(text: string): string {
	return text.replace(/[Ａ-Ｚａ-ｚ０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
		.replace(/[．。]/g, ".")
		.replace(/[（]/g, "(")
		.replace(/[）]/g, ")")
		.replace(/[、]/g, "、");
}

/** True when the worker's last delivery poses a MULTI-option choice and asks
 * the user to pick by letter or digit (field Nova 2026-11-30: it listed A/B/C
 * and ended 「要哪种？」). Narrow by construction — a bare 「A」 must only be
 * re-routed to a cold worker when that worker is genuinely waiting on a
 * choice answer: at least TWO distinct option lines AND a choice ask in the
 * tail. A lone option line or past-tense narration never matches. Inline
 * (single-line) option lists are intentionally NOT detected: the line-anchored
 * grammar is what keeps ordinary prose from impersonating a choice. */
export function looksLikeChoiceRequest(text: string): boolean {
	const raw = (text ?? "").trim();
	if (!raw) return false;
	const t = normalizeChoiceText(raw);
	const distinct = new Set(
		(t.match(CHOICE_OPTION_RE) ?? [])
			.map((m) => m.replace(/^\s*(?:[-*+]\s*)?/, "").match(/[A-Za-z1-9]/)?.[0])
			.filter(Boolean) as string[],
	);
	if (distinct.size < 2) return false;
	const tail = t.length > 200 ? t.slice(-200) : t;
	return CHOICE_ASK_RE.test(tail);
}

/** Does the message ask a question (which must never go to the background)? */
export function isQuestion(text: string): boolean {
	const t = (text ?? "").trim();
	if (!t) return true; // empty → nothing to dispatch
	// A short utterance is chat ONLY when it carries no task verb: 「导出昨天的报表」
	// is 7 chars and clearly a task. The old blanket "≤12 chars = chat" rule made
	// the Router an executor for exactly the short instructions users type most.
	if (t.length <= 12 && !/[，,。\n]/.test(t) && !TASK_VERB_HINT.test(t)) return true;
	return QUESTION_MARKERS.some((re) => re.test(t));
}

/** Cheap task-verb hint used to keep short INSTRUCTIONS out of the "chat" bucket.
 * Deliberately broad: a false positive routes a short task (correct), while a
 * false negative would execute it in the Router (the architecture violation). */
const TASK_VERB_HINT = /登录|抓取|爬|下载|整理|汇总|生成|监控|巡检|对账|采集|导出|导入|推送|部署|排查|分析|批量|核对|配置|查询|查一下|跑到|跑一遍|执行|重跑|迁移|备份|归档|修复|改一下|写个|写一个|建一个|创建|删除|清理|安装|升级/;

/** Any long-running verb present? */
export function hasLongRunningVerb(text: string): boolean {
	const t = text ?? "";
	return LONG_RUNNING_VERBS.some((v) => t.includes(v));
}

/**
 * The triage itself. `enabled` mirrors the `chatDispatch` flag (default on);
 * explicitly disabling it restores the old inline behaviour.
 */
export function triageMessage(input: TriageInput, enabled: boolean): TriageDecision {
	if (!enabled) return { dispatch: false, reason: "disabled", steps: 0 };
	const text = input.text ?? "";
	if (!input.looksLikeTask) return { dispatch: false, reason: "not-task", steps: 0 };
	const steps = countPlanSteps(input.plan);
	// ARCHITECTURE (docs/design/router-worker.md §3, user ruling 2026-11-06):
	// the Router does not EXECUTE tasks — it routes them. Every task-shaped
	// message goes to a Worker; only explicit non-task shapes stay foreground.
	// The earlier "conservative" flip (dispatch only with a plan AND a long verb)
	// made the Router an executor: two unrelated jobs then serialized inside one
	// chat's queue and the user correctly observed "VE runs globally serial".
	//
	// What still stays in the foreground is decided by SHAPE, never by how much
	// work it looks like:
	//   · questions — 「日志在哪？」「sls 查询失败了吗？」 (asking must stay chat)
	//   · conversation openers / pleasantries
	//   · commands (/stop, /new …) — handled long before this function
	// Everything else that looks like a task is routed, plan or no plan: a
	// Worker window plans for itself from the raw instruction.
	if (isQuestion(text)) return { dispatch: false, reason: "question", steps };
	if (isSmallTalk(text)) return { dispatch: false, reason: "chat", steps };
	// Review 7ba60092 P1: a bare token (serial/code/id) is a REFERENCE, not a
	// task. Without this gate the planless dispatch (looksLikeTask hardcoded
	// true) spawns a fresh worker whose whole instruction is the token —
	// reproducing the exact context-loss bug the inject gate exists for. The
	// foreground turn holds the conversation history that resolves it.
	if (isBareContextToken(text)) return { dispatch: false, reason: "reference", steps };
	return { dispatch: true, reason: isDeepTask(text) ? "deep-task" : "task", steps };
}

/**
 * The escape hatch advertised in the ACK (design D6 / risk table): the user can
 * always pull the work back into the foreground.
 */
export const FOREGROUND_ESCAPE_HINT = "如需改为前台执行，回复「前台执行」";

/**
 * Exact foreground-escape phrase match, with isAuthorizationPhrase's punctuation
 * tolerance. A bare 「前台执行」 pulls a chat-dispatched item back inline; any
 * longer sentence containing those words is ordinary text and must NOT hijack
 * a real request.
 */
export function isForegroundEscape(raw: string): boolean {
	const t = (raw ?? "").trim().replace(/^[!！。.?？、,，…\s]+/, "").replace(/[!！。.?？、,，…\s]+$/, "");
	return t === "前台执行";
}
