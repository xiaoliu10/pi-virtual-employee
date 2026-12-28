/**
 * Work-item tests (autonomous work phase 2). Run with `node --test scripts/test-work.mjs`.
 *
 * Pinned properties: window-reply classification (markers lead a line, human
 * wins, next_check parses the model's OWN cadence — the field explicitly
 * rejected fixed high-frequency polling), the window prefix carrying
 * conditions/progress/lessons (the "self-evolution memory"), and the store's
 * staged-answer channel for waiting_human resumes.
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { after, test } from "node:test";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const workDir = await mkdtemp(join(root, "node_modules/.work-test-"));
after(() => rm(workDir, { recursive: true, force: true }));
const bundle = join(workDir, "work.mjs");
await build({
	stdin: {
		contents: `
			export * from "./src/scheduler/work.ts";
			export * from "./src/scheduler/mining.ts";
		`,
		resolveDir: root,
		loader: "ts",
	},
	outfile: bundle,
	bundle: true,
	platform: "node",
	format: "esm",
	packages: "external",
});
const work = await import(pathToFileURL(bundle).href);
const { parseWindowReply, parseNextCheck, explainNextCheck, buildWorkWindowPrefix, parseMiningReply, isDuplicateGoal, isSameDailySlot, nextRoutineStreak, DEFAULT_WINDOW_BUDGET, MIN_NEXT_CHECK_MS } = work;

test("parseWindowReply classifies the four window outcomes", () => {
	const done = parseWindowReply("对账完成，共 1204 笔无异常。\n[[TASK_DONE]]");
	assert.equal(done.kind, "done");
	assert.equal(done.text, "对账完成，共 1204 笔无异常。");

	const human = parseWindowReply("卡在审批。\n[[NEED_HUMAN]]: 需要财务总监在系统里授权");
	assert.equal(human.kind, "human");
	assert.match(human.question, /财务总监/);

	// Time-of-day neutral: pick a wall-clock time guaranteed to be in the future
	// (current time + 2h, wrapped) so the test doesn't fail in specific hours.
	const in2h = new Date(Date.now() + 2 * 3600_000);
	const hhmm = `${String(in2h.getHours()).padStart(2, "0")}:${String(in2h.getMinutes()).padStart(2, "0")}`;
	const self = parseWindowReply(`上午批次已核对，晚上还有一批。\n[[NEXT_CHECK]]: ${hhmm} | 晚间批次 21:00 生成`);
	assert.equal(self.kind, "next_check");
	assert.ok(self.nextCheckAt && self.nextCheckAt > Date.now(), "a later wall-clock time resolves to the future");
	assert.match(self.nextCheckReason, /晚间批次/);
	assert.equal(self.text, "上午批次已核对，晚上还有一批。");

	assert.equal(parseWindowReply("正在逐笔核对，进度 60%。").kind, "continue");
});

test("parseNextCheck understands relative minutes/hours, HH:MM, 明天HH:MM", () => {
	const now = new Date("2026-09-30T10:00:00");
	assert.equal(parseNextCheck("30m", now), now.getTime() + 30 * 60_000);
	assert.equal(parseNextCheck("2小时", now), now.getTime() + 120 * 60_000);
	const at = parseNextCheck("09:40", now);
	assert.ok(at && at > now.getTime(), "a past time today rolls to tomorrow");
	const atDate = new Date(at);
	assert.ok(atDate > now, "09:40 after 10:00 rolls forward");
	assert.equal(atDate.getHours(), 9);
	assert.equal(atDate.getMinutes(), 40);
	const tomorrow = parseNextCheck("明天09:00", new Date("2026-09-30T23:00:00"));
	assert.ok(tomorrow && tomorrow > new Date("2026-09-30T23:00:00").getTime(), "explicit 明天 rolls to tomorrow");
	assert.equal(new Date(tomorrow).getHours(), 9);
	assert.equal(parseNextCheck("嘎嘎"), undefined);
});

// Field 2026-10-04: the daily-reconciliation item paused with 「下次跟进时间
// 非法」 — the model writes spoken times the strict parser rejected, and the
// pause carried no raw string (now fixed via nextCheckRaw). Pinned: the
// spoken variants the field actually produces now parse, garbage still
// rejects, and the raw string travels on the decision.
test("parseNextCheck accepts spoken variants; parseWindowReply carries the raw time", () => {
	const now = new Date("2026-10-07T14:00:00"); // Wednesday 14:00 local
	const at = (s) => parseNextCheck(s, now);

	// Period prefixes: 下午/晚上 hour<12 → +12; 上午9点 spoken in the
	// afternoon already passed this morning → tomorrow morning.
	assert.equal(new Date(at("下午3点")).getHours(), 15);
	assert.equal(new Date(at("下午3点半")).getMinutes(), 30);
	assert.equal(new Date(at("晚上8点")).getHours(), 20);
	assert.equal(new Date(at("上午9点")).getDay(), (now.getDay() + 1) % 7, "14:00 → this morning is gone → tomorrow 09:00");
	assert.equal(new Date(at("上午9点")).getHours(), 9);
	assert.equal(new Date(at("明天上午9点")).getDate(), now.getDate() + 1);

	// 半: 9点半 → 09:30 / 14:00 → today gone → tomorrow.
	const half = new Date(at("9点半"));
	assert.equal(half.getMinutes(), 30);
	assert.equal(half.getHours(), 9);

	// 半小时 relatives.
	assert.equal(at("半小时"), now.getTime() + 30 * 60_000);
	assert.equal(at("1个半小时"), now.getTime() + 90 * 60_000);

	// Short dates with optional clock; past dates roll to next year.
	const d1 = new Date(at("10月8日 9点"));
	assert.equal(d1.getMonth(), 9);
	assert.equal(d1.getDate(), 8);
	assert.equal(d1.getHours(), 9);
	assert.equal(new Date(at("10-08 09:40")).getMinutes(), 40);
	const past = new Date(at("1月5日"));
	assert.equal(past.getFullYear(), 2027, "a past short date rolls to next year");

	// PM period on a short date must shift (+12): the anchored /^(下午|…)/ test
	// used to silently parse 「10月8日 下午3点」 as 03:00 (code review 2026-10-04).
	assert.equal(new Date(at("10月8日 下午3点")).getHours(), 15);
	assert.equal(new Date(at("10月8日 晚上8点")).getHours(), 20);
	// 「晚上12点」 is midnight, not noon.
	assert.equal(new Date(at("晚上12点")).getHours(), 0);
	// Overflow dates reject in their own month (Date would normalize 2/30 → 3/2).
	assert.equal(parseNextCheck("2026-02-30T10:00:00", new Date("2026-02-25T10:00:00")), undefined);
	assert.equal(parseNextCheck("2月30日", new Date("2026-02-25T10:00:00")), undefined);

	// Weekdays: 周五 from Wednesday → +2 days.
	const fri = new Date(at("周五 9:40"));
	assert.equal(fri.getDay(), 5);
	assert.equal(fri.getDate(), now.getDate() + 2);
	assert.equal(new Date(at("星期天 下午3点半")).getHours(), 15);

	// Date-only ISO parses LOCAL (spec would say UTC — trap); garbage rejects.
	const isoDate = new Date(at("2026-10-08"));
	assert.equal(isoDate.getHours(), 9, "date-only ISO → 09:00 local, not UTC midnight");
	assert.equal(at("10月40日"), undefined);
	assert.equal(at("25点"), undefined);
	assert.equal(at(""), undefined);

	// The raw string survives the decision for diagnosable pauses.
	const decision = parseWindowReply("进展：已巡检一轮。\n[[NEXT_CHECK]] 明天上午9点 | 批次 08:30 跑完", now);
	assert.equal(decision.kind, "next_check");
	assert.equal(decision.nextCheckRaw, "明天上午9点");
	assert.ok(decision.nextCheckAt && decision.nextCheckAt > now.getTime());
	const bad = parseWindowReply("[[NEXT_CHECK]] | 等批次跑完再看", now);
	assert.equal(bad.kind, "next_check");
	assert.equal(bad.nextCheckAt, undefined, "empty time part is invalid");
	assert.equal(bad.nextCheckRaw, "", "the raw string is carried even when empty");
});

test("buildWorkWindowPrefix carries conditions, progress, lessons and the protocol", () => {
	const prefix = buildWorkWindowPrefix({
		title: "月末对账",
		goal: "核对 9 月流水",
		conditions: "系统自动对账 08:00-09:30，勿手动触发",
		progress: "已核对 60%",
		lessons: ["登录态每天失效一次", "对账页在第 3 个标签"],
		turn: 0,
		budget: { maxTurns: 15, maxMinutes: 30 },
	});
	assert.match(prefix, /【当前时间】\d{4}-\d{2}-\d{2}（周[一二三四五六日]）/);
	assert.match(prefix, /不要从历史消息里的旧日期推断今天/);
	assert.match(prefix, /【自主任务】月末对账/);
	assert.match(prefix, /【目标】核对 9 月流水/);
	assert.match(prefix, /5 分钟/);
	assert.doesNotMatch(prefix, /15 分钟/, "the follow-up floor wording follows MIN_NEXT_CHECK_MIN (5), not a stale literal");
	assert.match(prefix, /系统自动对账 08:00-09:30/);
	assert.match(prefix, /已核对 60%/);
	assert.match(prefix, /登录态每天失效一次/);
	assert.match(prefix, /\[\[TASK_DONE\]\]/);
	assert.match(prefix, /\[\[NEXT_CHECK\]\]/);
	assert.match(prefix, /manage_work/);
});

test("parseMiningReply extracts proposals and tolerates fences/garbage", () => {
	const reply = '```json\n{"proposals":[{"title":"每日订单巡检","goal":"每天上午核对昨日订单状态，异常单标记并汇报","evidence":"对方：这个你能不能每天自己盯着","conditions":"","origin_conversation":"dt:group:abc"}]}\n```';
	const proposals = parseMiningReply(reply);
	assert.equal(proposals.length, 1);
	assert.equal(proposals[0].title, "每日订单巡检");
	assert.equal(proposals[0].originConversation, "dt:group:abc");
	assert.deepEqual(parseMiningReply("我觉得没啥可提案的。"), []);
	assert.deepEqual(parseMiningReply('{"proposals":[{"title":"没有目标"}]}'), []);
});

test("isDuplicateGoal collapses whitespace without merging distinct short goals", () => {
	assert.ok(isDuplicateGoal("每天 上午核对 订单状态，异常单标记并汇报", ["每天上午核对订单状态，异常单标记并汇报"]));
	assert.ok(!isDuplicateGoal("每天上午核对订单状态，异常单标记并汇报", ["每天上午核对订单状态，异常单标记并汇报并推送"]));
	assert.ok(!isDuplicateGoal("整理供应商合同台账", ["每天上午核对订单状态"]));
});

test("human ALWAYS outranks done and markdown marker payloads are clean", () => {
	for (const reply of [
		"摘要\n**[[NEED_HUMAN]]**: **请审批**\n[[TASK_DONE]]",
		"摘要\n[[TASK_DONE]]\n> - __[[NEED_HUMAN]]: 请审批__",
		"摘要\n`[[NEED_HUMAN]]`: 请审批\n**[[TASK_DONE]]**",
		"摘要\n*[[NEED_HUMAN]]*: *请审批*\n_[[TASK_DONE]]_",
	]) {
		const parsed = parseWindowReply(reply);
		assert.equal(parsed.kind, "human");
		assert.equal(parsed.question, "请审批");
		assert.equal(parsed.text, "摘要");
	}
	const next = parseWindowReply("摘要\n**[[NEXT_CHECK]]**: **30m** | **等批次**", new Date("2026-10-01T10:00:00"));
	assert.equal(next.nextCheckReason, "等批次");
	assert.ok(next.nextCheckAt);
	assert.equal(parseWindowReply("**[[NEED_HUMAN]]**: 请核查 order_status 字段").question, "请核查 order_status 字段");
});

test("explicit tomorrow always advances the day, even when its clock time is later today", () => {
	const now = new Date("2026-09-30T08:00:00");
	const target = new Date(parseNextCheck("明天09:40", now));
	assert.equal(target.getDate(), 1);
	assert.equal(target.getMonth(), 9);
	assert.equal(target.getHours(), 9);
});

test("follow-up strictly rejects impossible, past, malformed and <5-minute times", () => {
	const now = new Date("2026-09-30T10:00:00");
	for (const raw of ["0m", "1m", "4min", "10:04", "30m junk", "later 11:00", "25:30", "11:99", "11:5", "2026-09-29T10:00:00", "2026-02-30T10:00:00", "2026-13-01T10:00:00", "2026-10-01T24:00:00"]) {
		assert.equal(parseNextCheck(raw, now), undefined, raw);
	}
	assert.equal(parseNextCheck("5min", now), now.getTime() + 5 * 60_000, "5 minutes is the new floor and is accepted");
	assert.equal(parseNextCheck("15min", now), now.getTime() + 15 * 60_000);
	assert.equal(parseNextCheck("2026-09-30T10:15:00", now), now.getTime() + 15 * 60_000);
	assert.equal(MIN_NEXT_CHECK_MS, 5 * 60_000, "follow-up floor is 5 minutes (owner ruling 2026-12-09; was 15)");
});

test("explainNextCheck separates past / tooNear / unparseable (2026-11-30 ruling)", () => {
	const now = new Date("2026-11-30T10:00:00");
	assert.equal(explainNextCheck("30m", now), undefined);
	assert.equal(explainNextCheck("4分钟", now), "tooNear", "under the 5-min floor");
	assert.equal(explainNextCheck("10:04", now), "tooNear");
	assert.equal(explainNextCheck("10分钟", now), undefined, "10 minutes is a legal interval once the floor is 5");
	assert.equal(explainNextCheck("2020-01-01T10:00:00", now), "past", "explicit slot already gone");
	assert.equal(explainNextCheck("嘎嘎", now), "unparseable");
	assert.equal(explainNextCheck("", now), "unparseable");
	assert.equal(explainNextCheck("2026-02-30T10:00:00", now), "unparseable", "impossible date is not 'past'");
	// Clock forms roll to tomorrow, so a passed wall-clock time is NOT 'past'.
	assert.equal(explainNextCheck("09:00", now), undefined);
});

test("parseWindowReply carries the failure kind alongside the unusable declaration", () => {
	const now = new Date("2026-11-30T10:00:00");
	assert.equal(parseWindowReply("x\n[[NEXT_CHECK]]: 4分钟 | 依据", now).nextCheckFail, "tooNear");
	assert.equal(parseWindowReply("x\n[[NEXT_CHECK]]: 10分钟 | 依据", now).nextCheckFail, undefined, "10 minutes is legal above the 5-minute floor");
	assert.equal(parseWindowReply("x\n[[NEXT_CHECK]]: 2020-06-01 09:00 | 早该查", now).nextCheckFail, "past");
	assert.equal(parseWindowReply("x\n[[NEXT_CHECK]]: 嘎嘎 | 批次后", now).nextCheckFail, "unparseable");
	assert.equal(parseWindowReply("x\n[[NEXT_CHECK]]: 30m | 依据", now).nextCheckFail, undefined);
});

test("isSameDailySlot/nextRoutineStreak measure cron degeneration deterministically", () => {
	const t0 = new Date("2026-10-01T16:00:00").getTime();
	const nextDay = new Date("2026-10-02T16:10:00").getTime(); // 24h10m later, slot diff 10m
	const evening = new Date("2026-10-02T18:00:00").getTime(); // 26h later, slot diff 2h
	const twoDays = new Date("2026-10-03T16:00:00").getTime(); // 48h later
	assert.ok(isSameDailySlot(t0, nextDay));
	assert.ok(!isSameDailySlot(t0, evening));
	assert.ok(!isSameDailySlot(t0, twoDays));
	assert.ok(!isSameDailySlot(NaN, nextDay));
	assert.equal(nextRoutineStreak(t0, 2, nextDay), 3);
	assert.equal(nextRoutineStreak(t0, 2, evening), 0, "a different slot resets the streak");
	assert.equal(nextRoutineStreak(undefined, 2, nextDay), 0, "manual resume resets (conservative)");
});

test("window prefix injects the last check and confronts repeated fixed slots", () => {
	const budget = { maxTurns: 15, maxMinutes: 30 };
	const calm = buildWorkWindowPrefix({
		title: "月末对账", goal: "核对流水", turn: 0, budget,
		lastCheck: { at: new Date("2026-10-01T16:00:00").getTime(), reason: "每日巡检", streak: 1 },
	});
	assert.match(calm, /【上次跟进】/);
	assert.match(calm, /每日巡检/);
	assert.match(calm, /时间必须写明依据/);
	assert.doesNotMatch(calm, /节奏提示/);

	const hot = buildWorkWindowPrefix({
		title: "月末对账", goal: "核对流水", turn: 0, budget,
		lastCheck: { at: new Date("2026-10-01T16:00:00").getTime(), reason: null, streak: 2 },
	});
	assert.match(hot, /【节奏提示】/);
	assert.match(hot, /连续 2 次/);
	assert.match(hot, /定时任务/);
});

test("firstWindow adds the plan block before the protocol; later turns and non-kickoffs omit it", () => {
	const budget = { maxTurns: 15, maxMinutes: 30 };
	const first = buildWorkWindowPrefix({ title: "月末对账", goal: "核对流水", turn: 0, budget, firstWindow: true });
	assert.match(first, /【首个窗口：先出跟进计划】/);
	assert.match(first, /一天可以多次/);
	assert.match(first, /观察点/);
	assert.match(first, /无需等待确认/);
	assert.ok(first.indexOf("【首个窗口：先出跟进计划】") < first.indexOf("窗口规则："), "plan block precedes the protocol");
	const later = buildWorkWindowPrefix({ title: "月末对账", goal: "核对流水", turn: 1, budget, firstWindow: true });
	assert.doesNotMatch(later, /【首个窗口：先出跟进计划】/);
	const notKickoff = buildWorkWindowPrefix({ title: "月末对账", goal: "核对流水", turn: 0, budget });
	assert.doesNotMatch(notKickoff, /【首个窗口：先出跟进计划】/);
});

test("buildWorkWindowPrefix delay-awareness: notes only when late by ≥30min", () => {
	const base = { title: "巡检", goal: "对账", turn: 1, budget: { maxTurns: 15, maxMinutes: 30 }, lastCheck: { at: 1_000, reason: "下午观察点", streak: 0 } };
	// 20 minutes late → below threshold, no note.
	const onTime = buildWorkWindowPrefix({ ...base, lateByMs: 20 * 60_000 });
	assert.doesNotMatch(onTime, /【延迟说明】/);
	// 3 hours late → note with original slot and duration.
	const late = buildWorkWindowPrefix({ ...base, lateByMs: 3 * 3_600_000 });
	assert.match(late, /【延迟说明】/);
	assert.match(late, /晚了约 3 小时/);
	assert.match(late, /原定 /);
	assert.match(late, /下午观察点|快速核查/);
	// Omitted → no note (kickoffs/resumes).
	assert.doesNotMatch(buildWorkWindowPrefix({ ...base }), /【延迟说明】/);
});

// User ruling 2026-10-13: the default work window has UNLIMITED turns (0);
// An explicit budget is still enforced verbatim; only the DEFAULT changed.
// Pinned here so a future default flip cannot silently re-bound windows.
test("DEFAULT_WINDOW_BUDGET is unlimited turns (0) with the 90-minute cap kept", () => {
	// 90 minutes since the 2026-10-23 ruling: the spay 7-day reconciliation
	// patrol needs 25-30 min of pure scanning plus per-row re-reconciles, and a
	// 30-minute window timed out mid-scan without pushing anything.
	assert.deepEqual(DEFAULT_WINDOW_BUDGET, { maxTurns: 0, maxMinutes: 90 });
});

test("unlimited-turn window prompt: no turn count, explicit no-early-stop rule, time cap stated", () => {
	const prefix = buildWorkWindowPrefix({ title: "月末对账", goal: "核对流水", turn: 0, budget: { maxTurns: 0, maxMinutes: 30 } });
	assert.match(prefix, /本窗口不限轮数（时长上限 30 分钟）/);
	assert.match(prefix, /不要因为假想轮数将尽而自行停下/);
	assert.match(prefix, /收尾标记或时间上限/);
	assert.doesNotMatch(prefix, /最多 0 轮/);
	assert.ok(!prefix.includes("/0"), "no \"/0\" in the unlimited prompt");
	// An explicit budget stays a real, enforced limit stated in the same line.
	assert.match(prefix, /时长上限 30 分钟/);
});

test("window prompt teaches segmentation and the honest budget stop (2026-12-06: the cap defers on rhythm)", () => {
	const prefix = buildWorkWindowPrefix({ title: "spay 巡检", goal: "7 天对账巡检", turn: 0, budget: { maxTurns: 0, maxMinutes: 90 } });
	assert.match(prefix, /长任务请自行分段推进/, "the model is told to segment long work");
	assert.match(prefix, /先把扫描跑完（结果写到文件/, "scan-then-fix-then-push order is explicit");
	assert.match(prefix, /关键发现和进度用 manage_work 记下/, "progress durability names the real tool");
	assert.match(prefix, /不要自己把半成品结论发给群/, "half-done conclusions must not be pushed");
	assert.match(prefix, /引擎每轮会推送阶段进展/, "…while the engine's own handover push is distinguished");
	assert.match(prefix, /时间真的不够且能干净交接时，就该按这里写/, "no conflict with the no-early-stop rule");
	// The 2026-10-23 auto-defer ruling is DELETED (flood-loop 2026-11-06 root
	// cause): the prompt must teach the truthful budget stop + early handover.
	assert.match(prefix, /时间上限一到.{0,12}自动收尾/, "the budget stop is stated honestly (defers on rhythm, 2026-12-06)");
	assert.doesNotMatch(prefix, /时间上限[^；。]{0,30}暂停等管理员/, "the cap itself must not read as an admin block (errors/still may)");
	assert.match(prefix, /提前用 NEXT_CHECK 干净交接/, "…and clean handover is the model's own exit");
	assert.doesNotMatch(prefix, /超时会自动顺延/, "no stale auto-defer promise may survive in the prompt");
});

test("window prompt: only the final no-tool text is the delivered window result", () => {
	const prefix = buildWorkWindowPrefix({ title: "对账巡检", goal: "巡检", turn: 0, budget: { maxTurns: 0, maxMinutes: 90 } });
	assert.match(prefix, /只有最后一条不调用工具的文本会作为窗口结果推送到来源会话/, "the delivery channel is stated explicitly");
	assert.match(prefix, /中间的文本块.*只是你自己的过程记录/, "intermediate blocks are named as private notes");
	assert.match(prefix, /报告、明细、结论都必须完整写在最后这条收尾正文里/, "the deliverable must ride the closing text");
	// The resident rule keeps its own channel clause (PR #215) — the two must not conflict.
	const resident = buildWorkWindowPrefix({ title: "t", goal: "g", turn: 0, budget: { maxTurns: 0, maxMinutes: 30 }, resident: true });
	assert.match(resident, /绝不要在正文里写「报告已推群」/);
});

test("recovery brief block: rendered verbatim in the prefix memory section; absent → byte-identical prefix", () => {
	const base = { title: "中断的巡检", goal: "巡检", turn: 0, budget: { maxTurns: 0, maxMinutes: 30 } };
	const without = buildWorkWindowPrefix(base);
	const brief = "【恢复简报】以下为中断前进度，先核对现场（文件、浏览器、远端会话）再重复任何外部动作。\n- browser.open（800ms） 参数:url=… → 结果:登录页已打开";
	const withBrief = buildWorkWindowPrefix({ ...base, recoveryBrief: brief });
	assert.ok(withBrief.includes(brief), "the brief block rides the prefix verbatim");
	// The rest of the prefix is untouched — the brief is an inserted block, not a
	// rewrite (spot-check the load-bearing sections are still present).
	for (const section of ["【目标】巡检", "窗口规则：", "收尾标记或时间上限"]) {
		assert.ok(without.includes(section) && withBrief.includes(section), `section survives: ${section}`);
	}
	assert.doesNotMatch(without, /【恢复简报】/, "no brief block without one");
});

test("positive maxTurns keeps the classic turn-count wording (explicit budgets still cap)", () => {
	const prefix = buildWorkWindowPrefix({ title: "月末对账", goal: "核对流水", turn: 0, budget: { maxTurns: 15, maxMinutes: 30 } });
	assert.match(prefix, /本窗口最多 15 轮 \/ 30 分钟/);
	assert.doesNotMatch(prefix, /不限轮数/);
});

test("window protocol: KB-first before escalation; login expiry searches KB; resolution write-back", () => {
	const prefix = buildWorkWindowPrefix({ title: "巡检", goal: "对账", turn: 0, budget: { maxTurns: 15, maxMinutes: 30 } });
	// NEED_HUMAN requires a KB check first, and the question must say what was searched.
	assert.match(prefix, /先用 search_knowledge_base 查一遍/);
	assert.match(prefix, /已查知识库（关键词 X），未找到/);
	// Login expiry must NOT instruct skipping KB (field 2026-10-04: KB had the
	// correct account, the old line said "登录过期直接 NEED_HUMAN").
	assert.match(prefix, /登录过期\/账号异常 → 先 search_knowledge_base/);
	assert.doesNotMatch(prefix, /登录过期直接/);
	// Resolution write-back so the next identical stall never asks again.
	assert.match(prefix, /save_to_knowledge 存进知识库/);
	// First-window plan names KB search as the first stop for stall keywords.
	const first = buildWorkWindowPrefix({ title: "巡检", goal: "对账", turn: 0, budget: { maxTurns: 15, maxMinutes: 30 }, firstWindow: true });
	assert.match(first, /这类卡点先查知识库搜什么关键词/);
	// Human-only blockers (verification codes) are exempt from the KB check.
	assert.match(prefix, /验证码、口头确认、对方答复——可免查/);
	assert.match(prefix, /request_human/);
	assert.doesNotMatch(prefix, /不要索要验证码/);
	assert.match(prefix, /不要从历史记录猜码/);
	// KB gated off → protocol must not reference unregistered tools.
	const noKb = buildWorkWindowPrefix({ title: "巡检", goal: "对账", turn: 0, budget: { maxTurns: 15, maxMinutes: 30 }, kbSearchEnabled: false, kbLearnEnabled: false });
	assert.doesNotMatch(noKb, /search_knowledge_base|save_to_knowledge/);
	assert.match(noKb, /登录过期/);
	assert.match(noKb, /request_human/);
	assert.doesNotMatch(noKb, /不要索要验证码/);
});

test("window prefix: resident tasks forbid DONE and require NEXT_CHECK", () => {
	const base = { title: "t", goal: "g", turn: 0, budget: { maxTurns: 0, maxMinutes: 30 } };
	const resident = buildWorkWindowPrefix({ ...base, resident: true });
	const plain = buildWorkWindowPrefix(base);
	assert.match(resident, /常驻巡检/);
	assert.match(resident, /禁止输出/);
	assert.match(resident, /绝不要在正文里写「报告已推群」/);
	assert.doesNotMatch(plain, /禁止输出/);
	assert.match(plain, /目标全部完成/);
});
/**
 * Work-item tests (autonomous work phase 2). Run with `node --test scripts/test-work.mjs`.
 *
 * Pinned properties: window-reply classification (markers lead a line, human
 * wins, next_check parses the model's OWN cadence — the field explicitly
 * rejected fixed high-frequency polling), the window prefix carrying
 * conditions/progress/lessons (the "self-evolution memory"), and the store's
 * staged-answer channel for waiting_human resumes.
 */
// User ruling 2026-11-06: the window prompt must NOT teach a chat-dispatched
// one-shot the autonomous follow-up protocol — no 「观察点」cron planning, no
// [[NEXT_CHECK]] protocol block, and the header must say 执行任务 not 自主任务.
// (Field: 95b04015 — a chat task that planned observation points and pushed
// with the autonomous 「下次跟进/跟进原因」 template.)

