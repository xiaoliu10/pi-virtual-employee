/**
 * Work-item window logic — pure functions, no I/O.
 *
 * A work item is mined from daily conversations, confirmed by an admin, then
 * worked by the employee across SELF-SCHEDULED windows: at the end of each
 * window the model declares via text markers whether the goal is done, it
 * needs a human, or when to check back next ("系统对账 08:00–09:30，我 09:40
 * 再查"). The scheduler only wakes an item at its declared time — frequency is
 * the model's judgement, never a fixed polling cadence (field direction
 * 2026-09-30: 不丢失任务、持续跟进、但不要高频轮询).
 *
 * Marker protocol (same style as scheduler/autonomous.ts):
 *   [[TASK_DONE]]                — goal fully met
 *   [[NEED_HUMAN]]: <question>   — blocked on a person / external resource
 *   [[NEXT_CHECK]]: <time> | <why> — self-scheduled follow-up
 * A wall-clock timeout is NOT a pause (user ruling 2026-10-23): the window
 * defers itself on a short re-check so a long scan can finish across windows;
 * only two CONSECUTIVE timeouts, a genuine blocked marker ([[NEED_HUMAN]]), an
 * execution error or an admin pause wait for explicit admin resume. An unusable
 * NEXT_CHECK time soft-falls-back to the default re-check so the chain stays
 * alive.
 * Follow-ups must be at least MIN_NEXT_CHECK_MS away; no fixed polling cadence.
 */
import { beijingNow } from "../engine/tools/time.js";

import { AUTONOMOUS_DONE_MARK, AUTONOMOUS_HUMAN_MARK } from "./autonomous.js";

export { AUTONOMOUS_DONE_MARK, AUTONOMOUS_HUMAN_MARK };
export const AUTONOMOUS_NEXT_CHECK_MARK = "[[NEXT_CHECK]]";

export type WorkItemStatus = "proposed" | "queued" | "working" | "waiting_human" | "scheduled" | "done" | "cancelled";

/** One working window's budget. maxTurns 0 = UNLIMITED turns (user ruling
 * 2026-10-13): a window is bounded by its wall-clock cap and the marker
 * protocol, not a turn count — a hard 15-turn cap made long-running items
 * stall mid-work. maxMinutes stays a real, enforced limit. An explicit
 * positive maxTurns (WorkService constructor) still caps special windows.
 *
 * 90 minutes (user ruling 2026-10-23, field: the spay 7-day reconciliation
 * patrol needs 25-30 min of pure scanning plus a re-reconcile + refresh wait
 * per anomaly row — a 30-minute window timed out mid-scan and pushed
 * NOTHING, so the whole window was wasted). The window prompt teaches the
 * model to self-segment (scan → fix → push) and to defer with NEXT_CHECK
 * when the budget is nearly spent instead of pushing half-done work. */
export const DEFAULT_WINDOW_BUDGET = { maxTurns: 0, maxMinutes: 90 };
/** Minimum model-selected follow-up interval (reject, never silently clamp). */
export const MIN_NEXT_CHECK_MS = 5 * 60_000;
/** The same floor in whole minutes, for prompt / refusal wording (single source). */
export const MIN_NEXT_CHECK_MIN = MIN_NEXT_CHECK_MS / 60_000;
/** Default re-check (a calm follow-up) used when a work window gives no usable
 * NEXT_CHECK: the declared time was unparseable/unusable. Keeps the chain
 * alive instead of halting it — a format slip must not kill a task
 * (field 2026-10-03). Three consecutive soft-fallbacks escalate to a human.
 * The window prompt hardcodes 「1 小时」 — keep the wording in sync. */
export const DEFAULT_NEXT_CHECK_MS = 60 * 60_000;
/** waiting_human re-reminder cadence (field 2026-10-04: a paused task pushed
 * ONCE then went silent forever — admins miss pushes, and silence = death).
 * No auto-resume (non-idempotent ops); just never let it be silent.
 * The interval FOLLOWS THE TASK'S OWN RHYTHM: the item's recently declared
 * NEXT_CHECK gaps (cadence_ms, EMA-smoothed), clamped to [MIN, MAX]. A task
 * that checks every 2h gets 2h reminders — stalling must not make it quieter
 * than its normal progress pushes; an unknown/daily rhythm gets 24h. */
export const REMIND_MIN_MS = 30 * 60_000;
export const REMIND_DEFAULT_MS = 24 * 3_600_000;
export const REMIND_MAX_MS = 24 * 3_600_000;
/** When a scheduled window fires this much late (app was closed/busy), tell
 * the model it is catching up so it re-checks what happened in between. */
export const LATE_AWARE_MS = 30 * 60_000;

/**
 * True when two follow-up times are essentially "the same time tomorrow": a
 * 20–28h gap whose wall-clock slots differ by ≤45min. This is how a work item
 * degenerates into a de-facto cron (field 2026-10-02: 每天对账巡检 declared
 * 每天 16:30, indistinguishable from a scheduled task) — detectable WITHOUT
 * trusting the model to self-report.
 */
export function isSameDailySlot(prev: number, next: number): boolean {
	if (!Number.isFinite(prev) || !Number.isFinite(next)) return false;
	const gap = next - prev;
	if (gap < 20 * 3_600_000 || gap > 28 * 3_600_000) return false;
	const a = new Date(prev);
	const b = new Date(next);
	return Math.abs(a.getHours() * 60 + a.getMinutes() - (b.getHours() * 60 + b.getMinutes())) <= 45;
}

/** Streak counter for consecutive same-daily-slot follow-ups; anything else resets. */
export function nextRoutineStreak(prevAt: number | undefined, prevStreak: number, nextAt: number): number {
	return prevAt !== undefined && isSameDailySlot(prevAt, nextAt) ? prevStreak + 1 : 0;
}

export interface WorkWindowDecision {
	kind: "done" | "human" | "next_check" | "continue";
	question?: string;
	/** Parsed epoch ms for next_check decisions; undefined when unparseable. */
	nextCheckAt?: number;
	/** When nextCheckAt is undefined: why — the slot already passed (past),
	 * the interval is under the policy floor (tooNear), or no time at all
	 * (unparseable). Each recovery differs (see the scheduler's fallback). */
	nextCheckFail?: NextCheckFail;
	nextCheckReason?: string;
	/** The raw time string as the model wrote it — surfaced in pause questions
	 * so a malformed format is diagnosable without archaeology (field
	 * 2026-10-04: the invalid-time pause lost the original string, and the
	 * box-side log had no [work] line either; the format had to be inferred). */
	nextCheckRaw?: string;
	text: string;
}

/** Strip markdown emphasis so "**[[NEED_HUMAN]]: …" still leads its line. */
function stripLineEmphasis(line: string): string {
	const stripped = line.replace(/^[\s>*_#`-]+/, "");
	const mark = ALL_MARKS.find((m) => stripped.startsWith(m));
	// Keep underscores INSIDE protocol names; only strip payload decoration.
	if (!mark) return stripped;
	const body = stripped.slice(mark.length)
		.replace(/\*\*|__|`/g, "")
		.replace(/^[*_]+/, "")
		.replace(/(^|[\s:：|])([*_])([^*_]+)\2(?=$|[\s|])/g, "$1$3")
		.replace(/[*_]+$/, "");
	return mark + body;
}

function markerLine(text: string, mark: string): { index: number; stripped: string } | undefined {
	const lines = text.split("\n");
	for (let i = lines.length - 1; i >= 0; i--) {
		const stripped = stripLineEmphasis(lines[i]);
		if (stripped.startsWith(mark)) return { index: i, stripped };
	}
	return undefined;
}

function stripMarkerLines(text: string, marks: string[]): string {
	return text
		.split("\n")
		.filter((line) => !marks.some((m) => stripLineEmphasis(line).startsWith(m)))
		.join("\n")
		.trimEnd();
}

const ALL_MARKS = [AUTONOMOUS_DONE_MARK, AUTONOMOUS_HUMAN_MARK, AUTONOMOUS_NEXT_CHECK_MARK];

/**
 * Parse a follow-up time. Accepted forms, strictest first:
 *   relative   「30分钟」「2小时」「半小时」「1个半小时」
 *   ISO        「2026-10-05 09:40[:ss]」 (year REQUIRED; no zone = local)
 *   clock      「9:40」「9点30」「明天 9:40」+ spoken variants the field actually
 *              produced (2026-10-04 pause: 「上午9点」「9点半」 were rejected):
 *              明天/后天 prefix, 早上/上午/中午/下午/傍晚/晚上 period prefix
 *              (下午/傍晚/晚上 hour<12 → +12), 「X点半」 → :30
 *   short date 「10月8日」「10-08」「10/8」 optional clock → this year, or next
 *              year once past; weekday 「周五」「星期五 9:40」 → next occurrence
 * Explicit 明天/后天 ALWAYS means that day. Reject malformed, impossible, past
 * or <MIN_NEXT_CHECK_MS times (rather than silently scheduling them) — explainNextCheck
 * tells those three rejections apart.
 */
/** Resolve the declared time WITHOUT the minimum-interval floor (still finite;
 * clock forms roll to tomorrow as before). Internal to the two exports below. */
function resolveNextCheck(raw: string, now = new Date()): number | undefined {
	const s = raw.trim();
	const finite = (at: number) => Number.isFinite(at) ? at : undefined;
	const rel = /^(\d+)\s*(分钟|分|min|m|小时|h|时)$/i.exec(s);
	if (rel) {
		const unit = rel[2].toLowerCase();
		const minutes = Number(rel[1]) * (unit === "h" || unit === "小时" || unit === "时" ? 60 : 1);
		return finite(now.getTime() + minutes * 60_000);
	}
	// 半小时 / N个半小时 — common spoken relatives the strict regex rejected.
	const halfRel = /^(?:(\d+)\s*个\s*)?半小时$/.exec(s);
	if (halfRel) return finite(now.getTime() + ((halfRel[1] ? Number(halfRel[1]) * 60 : 0) + 30) * 60_000);
	// ISO datetime; time part OPTIONAL (date-only → 09:00 local). Without a zone
	// suffix the parts are constructed as LOCAL time — Date.parse would treat a
	// date-only string as UTC (spec), silently shifting the day half the planet.
	const iso = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?)?(Z|[+-]\d{2}:\d{2})?$/.exec(s);
	if (iso) {
		const [, y, m, d, h, min, sec, zone] = iso;
		const month = Number(m);
		const day = Number(d);
		const hour = Number(h ?? 9);
		const minute = Number(min ?? 0);
		const second = Number(sec ?? 0);
		if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return undefined;
		if (zone) return finite(Date.parse(s));
		const target = new Date(Number(y), month - 1, day, hour, minute, second);
		// Date normalizes overflow (2026-02-30 → Mar 2); the round-trip rejects it.
		if (target.getDate() !== day || target.getMonth() !== month - 1) return undefined;
		return finite(target.getTime());
	}

	const time = /^(明天|后天|大后天)?\s*(早上|上午|中午|下午|傍晚|晚上)?\s*(\d{1,2})(?:[:：](\d{2})|点(?:(半)|(\d{1,2})分?)?)?$/.exec(s);
	if (time) {
		let hour = Number(time[3]);
		const minute = time[4] !== undefined ? Number(time[4]) : time[5] === "半" ? 30 : time[6] !== undefined ? Number(time[6]) : 0;
		if (hour > 23 || minute > 59) return undefined;
		if ((time[2] === "下午" || time[2] === "傍晚" || time[2] === "晚上") && hour < 12) hour += 12;
		// 「晚上12点」口语上是午夜而非正午。
		if (hour === 12 && (time[2] === "傍晚" || time[2] === "晚上")) hour = 0;
		const target = new Date(now);
		target.setHours(hour, minute, 0, 0);
		const dayOffset = time[1] === "明天" ? 1 : time[1] === "后天" ? 2 : time[1] === "大后天" ? 3 : 0;
		if (dayOffset > 0) target.setDate(target.getDate() + dayOffset);
		// A period prefix pins half of the day: 「上午9点」 at 14:00 already
		// passed this morning → tomorrow morning, not tonight 21:00.
		if (dayOffset === 0 && (time[2] === "早上" || time[2] === "上午") && now.getHours() >= 12 && target.getTime() <= now.getTime()) target.setDate(target.getDate() + 1);
		if (target.getTime() <= now.getTime()) target.setDate(target.getDate() + 1);
		return finite(target.getTime());
	}

	// Short date, optional clock: 「10月8日」「10-08 09:40」「10/8 14:30」.
	// Dash goes LAST in the class: `[月-/.]` would parse 月-/ as a range
	// (U+6708 > U+002F) and throw SyntaxError at first call.
	const shortDate = /^(\d{1,2})[月./-](\d{1,2})[日号]?(?:\s*(?:早上|上午|中午|下午|傍晚|晚上)?\s*(\d{1,2})(?:[:：](\d{2})|点(?:(半)|(\d{1,2})分?)?)?)?$/.exec(s);
	if (shortDate) {
		const month = Number(shortDate[1]);
		const day = Number(shortDate[2]);
		if (month < 1 || month > 12 || day < 1 || day > 31) return undefined;
		let hour = shortDate[3] !== undefined ? Number(shortDate[3]) : 9;
		const minute = shortDate[4] !== undefined ? Number(shortDate[4]) : shortDate[5] === "半" ? 30 : shortDate[6] !== undefined ? Number(shortDate[6]) : 0;
		if (hour > 23 || minute > 59) return undefined;
		// The period word sits mid-string (「10月8日 下午3点」), so the PM test
		// must be unanchored — /^(下午|…)/ can never match a digit-led string,
		// which silently parsed 「下午3点」 as 03:00 (code review 2026-10-04).
		if (shortDate[3] !== undefined && /(下午|傍晚|晚上)/.test(s)) {
			if (hour < 12) hour += 12;
			else if (hour === 12) hour = 0;
		}
		const target = new Date(now.getFullYear(), month - 1, day, hour, minute, 0, 0);
		// Date normalizes overflow (2月30日 → 3月2日); the round-trip rejects it.
		if (target.getDate() !== day || target.getMonth() !== month - 1) return undefined;
		if (target.getTime() <= now.getTime()) target.setFullYear(target.getFullYear() + 1);
		return finite(target.getTime());
	}

	// Weekday: 「周五」「星期五 9:40」「礼拜天 下午3点半」 → next occurrence.
	const weekday = /^(?:周|星期|礼拜)([一二三四五六日天])\s*(?:(早上|上午|中午|下午|傍晚|晚上)?\s*(\d{1,2})(?:[:：](\d{2})|点(?:(半)|(\d{1,2})分?)?)?)?$/.exec(s);
	if (weekday) {
		const names = ["日", "一", "二", "三", "四", "五", "六"];
		const target = new Date(now);
		let hour = weekday[3] !== undefined ? Number(weekday[3]) : 9;
		const minute = weekday[4] !== undefined ? Number(weekday[4]) : weekday[5] === "半" ? 30 : weekday[6] !== undefined ? Number(weekday[6]) : 0;
		if (hour > 23 || minute > 59) return undefined;
		if ((weekday[2] === "下午" || weekday[2] === "傍晚" || weekday[2] === "晚上") && hour < 12) hour += 12;
		if (hour === 12 && (weekday[2] === "傍晚" || weekday[2] === "晚上")) hour = 0;
		target.setHours(hour, minute, 0, 0);
		const delta = (names.indexOf(weekday[1]) - target.getDay() + 7) % 7;
		target.setDate(target.getDate() + delta);
		if (target.getTime() <= now.getTime()) target.setDate(target.getDate() + 7);
		return finite(target.getTime());
	}
	return undefined;
}

export function parseNextCheck(raw: string, now = new Date()): number | undefined {
	const at = resolveNextCheck(raw, now);
	return at !== undefined && at - now.getTime() >= MIN_NEXT_CHECK_MS ? at : undefined;
}

/** Why parseNextCheck said no: the slot is already gone, the interval is under
 * the floor, or the text means no time at all. Drives the scheduler's three
 * different recoveries (immediate re-run / floor schedule / default defer).
 * undefined = the declaration was usable as-is. */
export type NextCheckFail = "past" | "tooNear" | "unparseable";
export function explainNextCheck(raw: string, now = new Date()): NextCheckFail | undefined {
	if (parseNextCheck(raw, now) !== undefined) return undefined;
	const at = resolveNextCheck(raw, now);
	if (at === undefined) return "unparseable";
	return at < now.getTime() ? "past" : "tooNear";
}

/** Classify a window's final reply (markers stripped from the pushed text). */
export function parseWindowReply(reply: string, now = new Date()): WorkWindowDecision {
	const done = markerLine(reply, AUTONOMOUS_DONE_MARK);
	const human = markerLine(reply, AUTONOMOUS_HUMAN_MARK);
	const next = markerLine(reply, AUTONOMOUS_NEXT_CHECK_MARK);
	// Precedence: a human question always stops the chain; done outranks a
	// self-scheduled check ("全部完成" beats "我本想明天再看一眼").
	if (human) {
		const raw = human.stripped.trim();
		const question = raw.startsWith(AUTONOMOUS_HUMAN_MARK)
			? raw.slice(AUTONOMOUS_HUMAN_MARK.length).replace(/^[:：\s]+/, "").trim()
			: "";
		return { kind: "human", question, text: stripMarkerLines(reply, ALL_MARKS) };
	}
	if (done) return { kind: "done", text: stripMarkerLines(reply, ALL_MARKS) };
	if (next) {
		const body = next.stripped.trim().slice(AUTONOMOUS_NEXT_CHECK_MARK.length).replace(/^[:：\s]+/, "");
		const [timePart, ...reasonParts] = body.split("|");
		const nextCheckAt = parseNextCheck(timePart ?? "", now);
		return {
			kind: "next_check",
			nextCheckAt,
			nextCheckFail: nextCheckAt === undefined ? explainNextCheck(timePart ?? "", now) : undefined,
			nextCheckReason: (reasonParts.join("|").trim() || undefined)?.slice(0, 200),
			nextCheckRaw: (timePart ?? "").trim(),
			text: stripMarkerLines(reply, ALL_MARKS),
		};
	}
	return { kind: "continue", text: reply };
}

export interface WorkItemWindowContext {
	title: string;
	goal: string;
	conditions?: string | null;
	progress?: string | null;
	lessons?: string[] | null;
	turn: number;
	budget: { maxTurns: number; maxMinutes: number };
	/** The user's reply when resuming from waiting_human. */
	answer?: string;
	/** Previous self-declared follow-up, injected so the model judges rhythm
	 * with facts instead of re-declaring "明天同一时间" by default. */
	lastCheck?: { at: number; reason?: string | null; streak: number };
	/** True for a queued kickoff with no history/resume: the model must lay out
	 * a short follow-up plan before starting (field feedback 2026-10-02: the
	 * first window executed immediately without a plan). */
	firstWindow?: boolean;
	/** How late this window started vs the self-declared follow-up time
	 * (app closed/busy past the point). The prefix tells the model to
	 * re-check what happened in between instead of trusting the timeline. */
	lateByMs?: number;
	/** 常驻巡检任务：无自然终点，DONE 被引擎拦截（field 2026-10-17）。 */
	resident?: boolean;
	/** KB tool availability (engine definition gates). Protocol must never
	 * reference unregistered tools; undefined = enabled (tests/legacy). */
	kbSearchEnabled?: boolean;
	kbLearnEnabled?: boolean;
	/** 【恢复简报】 block (P1, design §9): the interrupted task's recent tool
	 * digests + the verify-before-repeat guard, built by WorkService from the
	 * CCL ledger for the first window after recoverWorking(). Absent (empty
	 * ledger) → the prefix stays byte-identical to before. */
	recoveryBrief?: string;
	/** The real current time (epoch ms). Rendered as 【当前时间】 so the model
	 * never infers "today" from history anchors: a long-lived chain whose
	 * transcript is full of late-September dates reported "现在是 2026-09-30，
	 * 10 月份没有数据" on 2026-10-09 (field 2026-10-09). undefined = now. */
	now?: number;
}

// A true kickoff must plan before acting — and the plan must justify its own
// rhythm (field 2026-10-02: 自主任务的要素在于不定时，固定每天一次和定时任务没区别).
const FIRST_WINDOW_PLAN =
	"【首个窗口：先出跟进计划】给出简要计划再开始第一步：① 分几步完成目标；② 这件工作在一天里哪些时刻会有新信息可查（数据何时生成、批次何时跑完、何时出结果）——列出这些「观察点」及依据，并说明打算怎么覆盖它们（一天可以多次，例如 09:00 查昨日历史、12:30 查今日上午批次、15:00 查今日下午批次）；③ 有卡点的工作，计划里要写明「这类卡点先查知识库搜什么关键词；知识库没有再找谁问、问什么」（账号/登录/流程类卡点几乎都先在知识库；不确定解决时间就通过 [[NEED_HUMAN]] 问清再定跟进）。计划写完即开始第一步，无需等待确认。";

/** System-side prefix for every window turn — goal, memory, budget, protocol. */
export function buildWorkWindowPrefix(ctx: WorkItemWindowContext): string {
	const memory: string[] = [];
	if (ctx.conditions?.trim()) memory.push(`【执行条件（务必遵守）】\n${ctx.conditions.trim()}`);
	if (ctx.progress?.trim()) memory.push(`【此前进展】\n${ctx.progress.trim()}`);
	if (ctx.lessons?.length) memory.push(`【踩坑记录（别再踩）】\n${ctx.lessons.map((l) => `- ${l}`).join("\n")}`);
	if (ctx.recoveryBrief?.trim()) memory.push(ctx.recoveryBrief.trim());
	if (ctx.firstWindow && ctx.turn === 0) memory.push(FIRST_WINDOW_PLAN);
	const head = ctx.turn === 0 ? "【工作窗口开始】" : `【工作窗口继续 · 本窗第 ${ctx.turn + 1} 轮】`;
	const t = beijingNow(ctx.now ? new Date(ctx.now) : new Date());
	const nowLine = `【当前时间】${t.date}（${t.weekdayName}）${t.time}，北京时间——「今天/昨天/本月」等时间口径一律以此为准，不要从历史消息里的旧日期推断今天。`;
	const answerBlock = ctx.answer ? `\n用户对你上一轮问题的回复：${ctx.answer}\n` : "";
	const lastCheck = ctx.lastCheck
		? `\n【上次跟进】${new Date(ctx.lastCheck.at).toLocaleString("zh-CN", { hour12: false })}${ctx.lastCheck.reason ? `（${ctx.lastCheck.reason}）` : ""}\n`
		: "";
	// A repeated fixed daily slot means the item has degenerated into a cron.
	// Confront the model with the measured streak — do NOT rely on its judgement.
	const lateNote = ctx.lateByMs !== undefined && ctx.lateByMs >= LATE_AWARE_MS
		? `\n【延迟说明】本次跟进比原定时间晚了约 ${ctx.lateByMs < 3_600_000 ? `${Math.max(1, Math.round(ctx.lateByMs / 60_000))} 分钟` : `${Math.floor(ctx.lateByMs / 3_600_000)} 小时`}（原定 ${ctx.lastCheck ? new Date(ctx.lastCheck.at).toLocaleString("zh-CN", { hour12: false }) : "未知"}）——应用当时可能未运行或正忙，中间的观察点可能已经错过。先快速核查这段时间是否已有新进展或新数据，再决定本次怎么查，不要把现在当成原定的跟进时刻。\n`
		: "";
	const cadenceWarning = (ctx.lastCheck?.streak ?? 0) >= 2
		? `\n【节奏提示】你已连续 ${ctx.lastCheck!.streak} 次把这个观察点安排在相近的固定时间。如果这是因为该时刻确有新信息可查（如「09:00 前历史对账已生成」），写明依据后可以维持；但请确认你覆盖了今天所有的观察点（如 12:30/15:00），不要只查这一个。若这件工作每天只在这一处固定点查、且查了也不需要判断动作，可以考虑建议管理员转成定时任务，自主任务留给需要判断力的跟进。\n`
		: "";
	const kbSearch = ctx.kbSearchEnabled !== false;
	const kbLearn = ctx.kbLearnEnabled !== false;
	const needHumanBullet = kbSearch
		? `- 需要人参与 / 需其他单位配合资源 / 权限不足 → 先用 search_knowledge_base 查一遍（账号密码、地址入口、操作流程、规则这类问题知识库大概率已有沉淀，直接问人等于把知识库当摆设；明显只有人能当场提供的信息——验证码、口头确认、对方答复——可免查，问题里写明为什么没查），确认查不到再最后一行单独写 ${AUTONOMOUS_HUMAN_MARK}: 具体需要谁做什么。问题里必须写明「已查知识库（关键词 X），未找到」，以及已尝试的办法——让管理员一次就能给准信。任务会暂停等人，不要空转。`
		: `- 需要人参与 / 需其他单位配合资源 / 权限不足 → 最后一行单独写 ${AUTONOMOUS_HUMAN_MARK}: 具体需要谁做什么，并写明已尝试的办法。任务会暂停等人，不要空转。`;
	const unattendedBullet = kbSearch
		? `- 无人值守：先检测登录状态再操作。登录过期/账号异常 → 先 search_knowledge_base 搜「系统名 + 登录/账号」找最新的账号密码或登录指引，找得到就自己重新登录继续干；若登录需要发到用户手机的短信验证码等实时人工输入，立即用 manage_work 的 request_human 请求来源会话协助，并以 ${AUTONOMOUS_HUMAN_MARK} 暂停等答复；不要从历史记录猜码、不要反复发送短信使旧码失效。其他登录资源确实查不到时也用 ${AUTONOMOUS_HUMAN_MARK} 说明。`
		: `- 无人值守：先检测登录状态再操作，登录过期或需要短信验证码等实时人工输入时，用 manage_work 的 request_human 请求来源会话协助，并以 ${AUTONOMOUS_HUMAN_MARK} 暂停等答复；不要猜码或反复发送短信。`;
	const lessonBullet = `- 踩过的坑（登录态、页面路径、接口 quirks）→ 用 manage_work 记录，别指望下次还记得。${kbLearn ? "卡点解决后若沉淀出了可复用的信息（正确账号、新流程、报错根因），用 save_to_knowledge 存进知识库——下次同类卡点直接查库解决，不再问人。" : ""}`;
	// Unlimited-turn window (user ruling 2026-10-13): the model must not stop
	// early out of an imagined turn limit — only the closing markers or the time
	// cap end the window. Explicit positive budgets keep the count wording.
	const turnRule = ctx.budget.maxTurns > 0
		? `本窗口最多 ${ctx.budget.maxTurns} 轮 / ${ctx.budget.maxMinutes} 分钟`
		: `本窗口不限轮数（时长上限 ${ctx.budget.maxMinutes} 分钟）：没有「轮数用尽」，不要因为假想轮数将尽而自行停下或草草收尾，是否结束只由收尾标记或时间上限决定`;
	// Segmentation teaching (user ruling 2026-10-23): long scans + per-row fixes
	// do not fit one window even at 90 minutes. The model must plan in segments
	// and hand over cleanly when the budget runs low, rather than burning the
	// whole window on the scan and pushing nothing.
	const segmentRule = `- 长任务请自行分段推进：先把扫描跑完（结果写到文件，关键发现和进度用 manage_work 记下），再逐项处理，最后一次性给出结论。任一时点估计剩余时间装不下未完部分，就写 ${AUTONOMOUS_NEXT_CHECK_MARK} 顺延到下一窗口继续——不要自己把半成品结论发给群（引擎每轮会推送阶段进展，那是交接信息，不是结论）。「不要因假想轮数草草收尾」指的是别为想象中的轮数上限提前收工；时间真的不够且能干净交接时，就该按这里写 NEXT_CHECK 分段。`;
	const protocol = [
		`窗口规则：`,
		`- ${turnRule}，请优先推进关键路径，并把重要发现写入进展/踩坑。时间上限一到本轮窗口自动收尾，并按任务节奏顺延到下一窗口自动继续（这是正常轮转，不是异常，无需人工恢复）——但临近上限时仍应提前用 NEXT_CHECK 干净交接，收尾更从容、进展更完整，不要拖到被硬停；执行出错或需要人协助才暂停等管理员明确恢复，不自动重试；写不出合法跟进时间时会按默认 1 小时顺延（连续 3 次除外）而不会暂停。`,
		segmentRule,
		`- 收尾顺序：先做完所有动作（工具调用、进展/踩坑记录），然后一次性写完收尾正文（进展、发现、汇报），最后一行才是结束标记（${AUTONOMOUS_DONE_MARK} / ${AUTONOMOUS_HUMAN_MARK} / ${AUTONOMOUS_NEXT_CHECK_MARK}）。**只有最后一条不调用工具的文本会作为窗口结果推送到来源会话**——中间的文本块（包括写在 manage_work${kbLearn ? "/save_to_knowledge" : ""} 调用前后的汇报）只是你自己的过程记录，引擎不会推送；报告、明细、结论都必须完整写在最后这条收尾正文里。标记行被输出截断等于没有收尾，窗口会空转到时间上限。`,
		...(ctx.resident
			? [`- 本任务是**常驻巡检**：没有「全部完成」的一天，禁止输出 ${AUTONOMOUS_DONE_MARK}（引擎不会接受——会被当作「本轮无异常」自动按节奏顺延并推送管理员）。本轮若需交付明细或巡检报告，直接写在本窗口回复正文中，由引擎随窗口结果推送到来源会话（工作窗口没有自行推群的通用发消息工具；未经工具投递确认，绝不要在正文里写「报告已推群」）。本轮无异常/无事发生 → ${AUTONOMOUS_NEXT_CHECK_MARK} 按既定节奏顺延（连续正常可按你声明的策略降频）；只有管理员能 cancel 结束常驻任务。`]
			: [`- 目标全部完成 → 最后一行单独写 ${AUTONOMOUS_DONE_MARK}，上方给出成果总结。`]),
		needHumanBullet,
		`- 本轮告一段落但目标未完成 → 最后一行单独写 ${AUTONOMOUS_NEXT_CHECK_MARK}: 下次跟进时间 | 原因。时间用以下三种写法之一：①「30分钟」「2小时」相对时间；②「2026-10-05 09:40」带年份的完整时间；③「9:40」「9点30」「明天 9:40」钟点。口语变体（「9点半」「上午9点」等）会尽量兼容，但解析不了会按默认 1 小时顺延（连续 3 次无法解析才会暂停；时间部分不能为空——先时间再「| 原因」；至少距现在 ${MIN_NEXT_CHECK_MIN} 分钟；非法/过去/过近时间不会原样生效：过期的时刻会立即补跑一次（连续 3 次声明已过期时刻会暂停）；不足 ${MIN_NEXT_CHECK_MIN} 分钟会按最短间隔 ${MIN_NEXT_CHECK_MIN} 分钟安排；完全无法解析才默认 1 小时顺延）。下次时间完全由本次执行结果决定，不约定固定频率，一天可多次也可隔天：\n  · 有卡点（等第三方补数据、等对方处理、等资源）→ 不要盲目定时重试：如果不确定卡点何时解决，先写 ${AUTONOMOUS_HUMAN_MARK} 把问题抛出来问清楚（如「这个卡点大概什么时候能解决？」），按答复定下次时间；\n  · 时间常识：深夜/非工作时间对接方通常不会处理，把跟进推到对方可能处理的时间，不要空查；\n  · 按「观察点」安排：一天里哪些时刻会有新信息（数据生成、批次跑完、出结果）就在那些时刻查，一天可以多次（如 09:00 查昨日、12:30 查今日上午、15:00 查今日下午）；\n  · 发现异常可缩短间隔、提前再查；连续多轮全无异常且无新信息才拉长。时间必须写明依据，不要不加思考地默认「明天同一时间」。若写不出合法时间，系统会按默认 1 小时顺延并在推送里告知管理员，不会因格式问题暂停。`,
		`- 工作过程中了解到执行条件（如「系统对账 08:00-09:30 自动跑，此时段勿手动对账」、依赖的单位/资源、账号权限边界）→ 立即用 manage_work 记录到条件里，后续窗口会带着这些条件工作。`,
		lessonBullet,
		unattendedBullet,
	].join("\n");
	return `${head}\n${nowLine}\n【自主任务】${ctx.title}\n【目标】${ctx.goal}\n${[...memory, protocol].join("\n\n")}\n${answerBlock}${lastCheck}${lateNote}${cadenceWarning}\n`;
}
