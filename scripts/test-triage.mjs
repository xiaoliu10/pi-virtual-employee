/**
 * Router triage — the "do NOT send this to the background" contract.
 *
 * docs/design/router-worker.md D1: dispatch needs POSITIVE evidence on two axes
 * (a ≥2-step plan AND a long-running action verb). The failure that matters is
 * asymmetric: sending 「你好」 to a background worker is a catastrophic UX
 * regression, while running a long task inline is merely what happens today.
 * So every ambiguous or failed case must land inline.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { build } from "esbuild";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const root = process.cwd();
const outDir = mkdtempSync(join(root, "node_modules/.triage-probe-"));
mkdirSync(outDir, { recursive: true });
process.on("exit", () => { try { rmSync(outDir, { recursive: true, force: true }); } catch { /* best effort */ } });

const bundle = join(outDir, "triage.mjs");
await build({
	stdin: { contents: `export * from "./src/im/triage.ts";`, resolveDir: root, loader: "ts" },
	outfile: bundle, bundle: true, platform: "node", format: "esm", packages: "external", logLevel: "silent",
});
const { triageMessage, countPlanSteps, isQuestion, hasLongRunningVerb, isForegroundEscape, FOREGROUND_ESCAPE_HINT, isDeepTask, isBareContextToken, looksLikeInputRequest, looksLikeChoiceRequest } = await import(pathToFileURL(bundle).href);

const configBundle = join(outDir, "config.mjs");
await build({
	stdin: { contents: 'export { ConfigStore } from "./src/db/config-store.ts";', resolveDir: root, loader: "ts" },
	outfile: configBundle, bundle: true, platform: "node", format: "esm", packages: "external", logLevel: "silent",
});
const { ConfigStore } = await import(pathToFileURL(configBundle).href);
for (const [label, general, expected] of [
	["fresh install", undefined, true],
	["legacy config without dispatch", { taskPlanning: { enabled: true } }, true],
	["explicit opt-out", { chatDispatch: { enabled: false } }, false],
]) {
	test("config default: " + label, () => {
		const db = new DatabaseSync(":memory:");
		try {
			db.exec("CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
			if (general) db.prepare("INSERT INTO config VALUES ('appconfig', ?)").run(JSON.stringify({ general }));
			const config = new ConfigStore(db);
			assert.equal(config.all().general.chatDispatch.enabled, expected);
			assert.equal(new ConfigStore(db).all().general.chatDispatch.enabled, expected, "persists across reload");
		} finally { db.close(); }
	});
}

const PLAN3 = `📋 任务规划
1. 登录 spay 系统
2. 抓取昨日账单
3. 导出 Excel 并回传`;
const PLAN1 = `📋 任务规划
1. 抓取昨日账单`;

test("disabled flag restores old behaviour exactly", () => {
	const d = triageMessage({ text: "登录 spay 抓取账单并导出", plan: PLAN3, looksLikeTask: true }, false);
	assert.equal(d.dispatch, false);
	assert.equal(d.reason, "disabled");
});

test("a non-task message never dispatches", () => {
	const d = triageMessage({ text: "你好", plan: PLAN3, looksLikeTask: false }, true);
	assert.equal(d.dispatch, false);
	assert.equal(d.reason, "not-task");
});

test("no plan → still ROUTED (architecture: the Router does not execute tasks)", () => {
	const d = triageMessage({ text: "登录 spay 抓取昨日账单并导出 Excel", plan: undefined, looksLikeTask: true }, true);
	assert.equal(d.dispatch, true, "a task-shaped message routes even without a plan — the Worker plans for itself");
});

test("a single-step plan still ROUTES (shape decides, not step count)", () => {
	const d = triageMessage({ text: "导出昨天的报表", plan: PLAN1, looksLikeTask: true }, true);
	assert.equal(d.dispatch, true, "routing is by SHAPE (task vs question), never by estimated effort");
});

test("a task without a long-running verb still ROUTES", () => {
	const plan = `1. 看一下当前配置\n2. 告诉我端口号`;
	const d = triageMessage({ text: "看一下当前配置然后告诉我端口号", plan, looksLikeTask: true }, true);
	assert.equal(d.dispatch, true, "verb length is not a routing criterion any more");
});

test("a QUESTION about a long-running thing stays inline", () => {
	// 「监控脚本还在跑吗」 must not become a background task.
	const d = triageMessage({ text: "监控脚本还在跑吗？", plan: PLAN3, looksLikeTask: true }, true);
	assert.equal(d.dispatch, false);
	assert.equal(d.reason, "question");
});

test("the real dispatch case: a clear multi-step task routes", () => {
	const d = triageMessage({ text: "登录 spay 系统抓取昨日账单，然后导出 Excel 发我", plan: PLAN3, looksLikeTask: true }, true);
	assert.equal(d.dispatch, true);
});

test("countPlanSteps accepts the separator shapes the planner really emits", () => {
	assert.equal(countPlanSteps("1. a\n2. b\n3. c"), 3);
	assert.equal(countPlanSteps("1) a\n2) b"), 2);
	assert.equal(countPlanSteps("1、a\n2、b"), 2);
	assert.equal(countPlanSteps("1．a\n2．b"), 2);
	// Prose numbering must not inflate: the sequence has to start at 1.
	assert.equal(countPlanSteps("第 1 步先登录"), 0);
	assert.equal(countPlanSteps("参考 2. 那段代码"), 0);
	// Out-of-order jumps stop the count rather than counting loosely.
	assert.equal(countPlanSteps("1. a\n3. c"), 1);
});

test("isQuestion catches short chat and question shapes", () => {
	for (const t of ["你好", "在吗", "这条数据什么意思？", "为什么失败了", "帮我查一下状态", ""]) {
		assert.equal(isQuestion(t), true, `should be a question: ${t}`);
	}
	assert.equal(isQuestion("登录 spay 抓取昨日账单，导出 Excel 发我"), false);
});

test("hasLongRunningVerb recognises the action vocabulary", () => {
	for (const t of ["批量下载所有附件", "部署测试环境", "爬取商品列表", "生成日报", "对账本月流水"]) {
		assert.equal(hasLongRunningVerb(t), true, `should look long-running: ${t}`);
	}
	assert.equal(hasLongRunningVerb("现在几点"), false);
});

// ── field 2026-11-09: 「继续 登录生产后台管理」 died as foreground narration ──
// 登录 was a task verb (task-planner looksLikeTask) but missing from the
// long-running vocabulary. The added verbs are all multi-character forms (the
// 盯/爬 lesson) and must not weaken the question / short-chat exemptions.

test("hasLongRunningVerb recognises the login/verification vocabulary (field 2026-11-09)", () => {
	for (const t of ["登录生产后台", "登陆系统", "检查当前环境", "验证登录状态", "打开管理端", "访问控制台", "上传附件", "同步数据", "重启服务"]) {
		assert.equal(hasLongRunningVerb(t), true, `should look long-running: ${t}`);
	}
});

test("login-shaped task messages route with a ≥2-step plan (field dispatch case)", () => {
	// The exact field message, task-shaped with the side pass's plan.
	const d = triageMessage({ text: "继续 登录生产后台管理", plan: PLAN3, looksLikeTask: true }, true);
	assert.equal(d.dispatch, true, "the field message must route, not stay foreground");
	for (const text of ["登录 spay 后台，然后检查环境并验证登录状态", "重启网关服务，再检查健康状态"]) {
		const decision = triageMessage({ text, plan: PLAN3, looksLikeTask: true }, true);
		assert.equal(decision.dispatch, true, `must route: ${text}`);
	}
});

test("the new verbs never override the question / short-utterance exemptions", () => {
	// Question shapes carrying a new verb stay inline.
	for (const text of ["登录入口在哪", "重启了吗", "验证是什么意思", "怎么上传？"]) {
		const d = triageMessage({ text, plan: PLAN3, looksLikeTask: true }, true);
		assert.equal(d.dispatch, false, `question must stay inline: ${text}`);
		assert.equal(d.reason, "question");
	}
	// isQuestion's short exemption keys off TASK_VERB_HINT, not this verb list:
	// a bare new verb + 一下 with no hint stays chat, exactly as before.
	for (const text of ["验证一下", "同步一下", "打开一下"]) {
		assert.equal(isQuestion(text), true, `short utterance stays chat: ${text}`);
		const d = triageMessage({ text, plan: PLAN3, looksLikeTask: true }, true);
		assert.equal(d.dispatch, false);
		assert.equal(d.reason, "question");
	}
});

// ─────────────────────────────────────────────────────────────────────────────
// WIRING: the triage deciding "dispatch" is worth nothing unless a work item is
// actually created, fired, and the ACK returned instead of running inline.
// This drives the real manager method against a contract-based store stub.
// ─────────────────────────────────────────────────────────────────────────────

/** Minimal in-memory stand-in for WorkItemStore's create/list contract. */
function makeMemoryStore() {
	const rows = [];
	return {
		rows,
		create(input) {
			const row = {
				id: `${Math.random().toString(16).slice(2)}-test-item`,
				title: input.title, goal: input.goal,
				origin_conversation: input.originConversation ?? null,
				origin_note: input.originNote ?? null,
				status: input.status ?? "proposed",
				created_by: input.createdBy ?? null,
				created_channel: input.createdChannel ?? null,
			};
			rows.push(row);
			return row;
		},
		list() { return [...rows]; },
		get(id) { return rows.find((r) => r.id === id); },
	};
}

test("follow-up FIRST: a bare question routes into the RUNNING worker, not the inline session (field 2026-11-07)", async () => {
	const managerBundle = join(outDir, "mgr2.mjs");
	await build({
		stdin: {
			contents: `
				export { IMAdapterManager } from "./src/im/manager.ts";
				export { WorkerTaskStore } from "./src/router/worker-tasks.ts";
				export { WorkerService } from "./src/router/worker-service.ts";
			`,
			resolveDir: root, loader: "ts",
		},
		outfile: managerBundle, bundle: true, platform: "node", format: "esm",
		packages: "external", logLevel: "silent",
	});
	const { IMAdapterManager, WorkerTaskStore, WorkerService } = await import(pathToFileURL(managerBundle).href + `?t=${Date.now()}`);
	const db = new DatabaseSync(":memory:");
	WorkerTaskStore.migrate(db);
	const store = new WorkerTaskStore(db);
	const sends = [];
	const service = new WorkerService(store, {
		open: async (cid) => ({ cid }),
		send: async (_s, message) => { sends.push(message); return { reply: "收到验证码 123456，正在写入" }; },
		push: async () => {},
		clock: { now: () => Date.now(), setTimeout: () => {} },
	});
	const engine = {
		workerBridge: {
			spawn: (spec) => service.spawn(spec),
			inject: (cid, message, senderId) => service.inject(cid, message, senderId),
			cancelForEscape: (cid, senderId, note) => service.cancelForEscape(cid, senderId, note),
		},
	};
	const config = {
		all: () => ({
			general: {},
			security: { adminStaffIds: ["u1"], ownerStaffIds: [], people: [], defaultRole: "viewer" },
			capabilities: {},
		}),
	};
	const manager = Object.create(IMAdapterManager.prototype);
	Object.defineProperties(manager, { engine: { value: engine }, config: { value: config } });

	const ack1 = await manager.tryDispatchToWorker(
		{ conversationId: "dt:g1", text: "跑一下平阳数币今日金额监控", actor: { senderId: "u1", channel: "dingtalk", chatType: "group" } },
		undefined,
	);
	assert.equal(ack1, "");
	service.start();
	await new Promise((r) => setTimeout(r, 30));

	const ack2 = await manager.tryDispatchToWorker(
		{ conversationId: "dt:g1", text: "我没收到验证码，是不是没触发发送", actor: { senderId: "u1", channel: "dingtalk", chatType: "group" } },
		undefined,
	);
	assert.equal(ack2, "", "the follow-up is absorbed by the worker; the Router stays silent");
	assert.equal(sends.length, 2, "the question reached the worker session as a new turn");
	assert.match(sends[1], /没触发发送/, "the user's actual wording arrives in the worker session");
});

for (const chatDispatch of [undefined, {}, { enabled: true }]) {
test(`dispatch WIRING: spawns a worker with flag ${JSON.stringify(chatDispatch)}`, async () => {
	const managerBundle = join(outDir, "mgr.mjs");
	await build({
		stdin: {
			contents: `
				export { IMAdapterManager } from "./src/im/manager.ts";
				export { WorkerTaskStore } from "./src/router/worker-tasks.ts";
				export { WorkerService } from "./src/router/worker-service.ts";
			`,
			resolveDir: root, loader: "ts",
		},
		outfile: managerBundle, bundle: true, platform: "node", format: "esm",
		packages: "external", logLevel: "silent",
	});
	const { IMAdapterManager, WorkerTaskStore, WorkerService } = await import(pathToFileURL(managerBundle).href + `?t=${Date.now()}`);
	const db = new DatabaseSync(":memory:");
	WorkerTaskStore.migrate(db);
	const store = new WorkerTaskStore(db);
	const pushes = [];
	const service = new WorkerService(store, {
		open: async (cid) => ({ cid }),
		send: async () => ({ reply: "完成" }),
		push: async (cid, text) => { pushes.push({ cid, text }); },
		clock: { now: () => Date.now(), setTimeout: () => {} },
	});
	const engine = {
		workerBridge: {
			spawn: (spec) => service.spawn(spec),
			inject: (cid, message, senderId) => service.inject(cid, message, senderId),
			cancelForEscape: (cid, senderId, note) => service.cancelForEscape(cid, senderId, note),
		},
	};
	const config = {
		all: () => ({
			general: { chatDispatch },
			security: { adminStaffIds: ["u1"], ownerStaffIds: [], people: [], defaultRole: "viewer" },
			capabilities: {},
		}),
	};
	const manager = Object.create(IMAdapterManager.prototype);
	Object.defineProperties(manager, { engine: { value: engine }, config: { value: config } });

	const ack = await manager.tryDispatchToWorker(
		{ conversationId: "dt:single:abc", text: "登录 spay 抓取昨日账单，导出 Excel 发我", actor: { senderId: "u1", channel: "dingtalk", chatType: "single" } },
		PLAN3,
	);

	// Router/Worker infrastructure (2026-11-07): dispatch spawns a WORKER —
	// never a work item. Empty string = handed off, stay silent.
	assert.equal(ack, "", "the Router stays silent; the Worker reports by itself");
	const rows = store.listRecent(5);
	assert.equal(rows.length, 1, "exactly one worker must be spawned");
	const row = rows[0];
	assert.equal(row.source_conversation, "dt:single:abc", "results must be pushed back to the origin conversation");
	assert.equal(row.created_by, "u1");
	assert.equal(row.status, "queued", "dispatch must create a queued worker");
	assert.match(row.instruction, /登录 spay/, "the plan must become the worker's instruction");
	assert.match(row.instruction, /用户原始指令/, "the original wording must be preserved");
	// NO admin gate: Worker is dialogue infrastructure — RBAC governs the send
	// path per actor, exactly like an inline turn (2026-11-07).
});

}


// NOTE (review 94189d6f P1 resolution): the production call site (manager.ts)
// passes looksLikeTask:true for the planless dispatch path BY DESIGN (7457cdd
// "Router 只路由"): the not-task gate is intentionally bypassed and
// isQuestion/isSmallTalk are the real gatekeepers. Passing the real detector
// there REGRESSES dispatch for genuine task messages lacking multi-step
// evidence (verified: 「跑一下平阳数币今日金额监控」 stops routing). So these tests
// pin the field message through the shape checks, as production does.
test("the field message routes via the shape checks (production passes looksLikeTask:true)", () => {
	const d = triageMessage({ text: "继续 登录生产后台管理", plan: undefined, looksLikeTask: true }, true);
	assert.equal(d.dispatch, true, "「继续 登录生产后台管理」 is not a question (TASK_VERB_HINT carve-out) and not smalltalk → routed to a Worker");
});

test("a question-shaped short message with a task verb stays foreground (isQuestion)", () => {
	const d = triageMessage({ text: "登录密码是什么", plan: undefined, looksLikeTask: true }, true);
	assert.equal(d.dispatch, false, "Q&A must not be dispatched just because it carries a task verb");
	assert.equal(d.reason, "question");
});

// ─── 2026-11-10: bare context tokens never dispatch (review 7ba60092 P1) ────
// Field: 「875055」/「1234567890123456789」 reached a context-less worker (injected
// into a DONE one, or spawned as a fresh one) that guessed and asked 「这是什么
// 类型的编号？」. The manager's planless dispatch calls triageMessage with
// looksLikeTask hardcoded TRUE — the guard must fire at exactly this seam,
// otherwise the inject-gate fall-through loops back into a new worker.
test("bare context tokens stay inline at the manager's decision seam", () => {
	for (const t of ["875055", "1234567890123456789", "ORDER-2026-11-10-0001",
		"550e8400-e29b-41d4-a716-446655440000", "875055。", " 004966 ", "A" + "9".repeat(63)]) {
		const d = triageMessage({ text: t, plan: undefined, looksLikeTask: true }, true);
		assert.equal(d.dispatch, false, `bare token must stay inline: ${t}`);
	}
	assert.equal(triageMessage({ text: "1234567890123456789", plan: undefined, looksLikeTask: true }, true).reason,
		"reference", "long bare token routes as reference, not task");
});

test("isBareContextToken: cap boundary + CJK exclusion", () => {
	// ≤64 chars is a token, 65+ is not (documents the arbitrary cap).
	assert.equal(isBareContextToken("9".repeat(64)), true);
	assert.equal(isBareContextToken("9".repeat(65)), false);
	// CJK text is never a bare token — continuation words and mixed sentences
	// keep their existing routes.
	for (const t of ["重新执行", "继续", "结果呢", "查一下这笔流水 004966"]) {
		assert.equal(isBareContextToken(t), false, `CJK text is not a bare token: ${t}`);
	}
});

test("looksLikeInputRequest: explicit tail asks match (the spay field shape + variants)", () => {
	// The exact field message (2026-11-10, spay group) — ask sits in the tail.
	const field = "是的，如果是 spay 系统登录流程走到的验证码环节，那确实是我（或后台任务）触发登录时系统发到你手机的。你刚收到的是哪条？如果是 spay 生产环境的短信验证码，发给我（6位数字），我立刻用它完成登录继续跑。";
	assert.equal(looksLikeInputRequest(field), true, "发给我（6位数字） in the tail must match");
	assert.equal(looksLikeInputRequest("详情页打不开，请提供订单号，我继续查。"), true);
	assert.equal(looksLikeInputRequest("收到验证码后我再继续。"), true);
	assert.equal(looksLikeInputRequest("核对无误，请把回执发给我即可结束。"), true);
});

test("looksLikeInputRequest: real completion/error reports NEVER match (review 20886054 P1-1 probes)", () => {
	// Every line below is a normal report shape that full-text matching used to
	// catch via an incidental substring — the silent re-entry of the 2026-11-08
	// bare-token incident.
	assert.equal(looksLikeInputRequest("任务失败：登录页一直提示请输入验证码，重试三次后放弃。"), false, "quoted UI prompt (提示请输入)");
	assert.equal(looksLikeInputRequest("查完了：系统告诉我该订单已于昨日退款。"), false, "转述来源（告诉我）");
	assert.equal(looksLikeInputRequest("导出完成：共 37 笔，其中 6 位数字的旧单号已全部标注。"), false, "\d位数字 in a report");
	assert.equal(looksLikeInputRequest("已修复。之后如再遇到需要你授权的操作，我会先问你。"), false, "需要你 in a completion note");
	assert.equal(looksLikeInputRequest("收到数据后我立刻做了三重比对，无差异。"), false, "past-tense 收到…后我…");
	assert.equal(looksLikeInputRequest("报表已生成，请把文件转发给财务组即可。"), false, "outbound 转发给…, not an input ask");
});

test("looksLikeInputRequest: tail-anchored — ask survives in long reports, mid-text asks do not capture", () => {
	// P2-1: a long report (>2000 chars) whose LAST sentence asks must still match.
	const pad = "报表明细：" + "甲乙丙丁戊己庚辛壬癸".repeat(250) + "。";
	assert.ok(pad.length > 2000);
	assert.equal(looksLikeInputRequest(pad + "下一步需要登录复核，请把手机收到的验证码发给我。"), true, "tail ask in a long report");
	// A mid-report ask followed by a long completion tail does NOT capture.
	assert.equal(looksLikeInputRequest("中途请提供工号核验。" + pad + "全部完成，报表已生成。"), false, "stale mid-report ask");
});

test("looksLikeChoiceRequest: a worker asking the user to pick among lettered options matches (field Nova A/B/C)", () => {
	// Field 2026-11-30 Nova group: the worker listed A/B/C and ended 「要哪种？」;
	// the user's bare 「A」 was bounced to a foreground that never saw the list.
	const field = "对，就是 A/B/C，你回个字母我就直接做，不用再确认别的：\n\n- **A** 逐条试修 70 条（获取文件→下载验证→有文件的才重新对账）\n- **B** 先联系银联侧补对账文件，补齐后统一重新对账（我推荐，治本）\n- **C** 我出 70 条逐日明细文档，你们内部跟进\n\n选哪个？";
	assert.equal(looksLikeChoiceRequest(field), true);
	const variant = "## 下一步（你定）\nA. 逐条尝试修复\nB. 先联系银联侧\nC. 出明细清单\n\n要哪种？";
	assert.equal(looksLikeChoiceRequest(variant), true);
	// A single option is not a choice between alternatives.
	assert.equal(looksLikeChoiceRequest("方案 A 已开始执行，请等待结果。"), false, "a lone lettered line is not a multi-option question");
	// A completion report that merely mentions option letters does not match.
	assert.equal(looksLikeChoiceRequest("已按 A 方案处理完 27/70，剩下的在后台继续跑。"), false, "past-tense narration is not a pending choice");
	assert.equal(looksLikeChoiceRequest("报表已生成，共 37 笔。"), false, "no lettered options");
	assert.equal(looksLikeChoiceRequest(""), false, "empty text");
});

test("looksLikeChoiceRequest: digit / lowercase / full-width option shapes and false-positive guards", () => {
	// Digit options are the same field shape with a different marker (review P2-1).
	assert.equal(looksLikeChoiceRequest("请选择处理方式：\n1. 逐条试修\n2. 联系银联\n3. 出明细\n\n选哪个？"), true, "digit options");
	assert.equal(looksLikeChoiceRequest("a. 先查\nb. 再改\n怎么选？"), true, "lowercase letters");
	assert.equal(looksLikeChoiceRequest("Ａ．方案一\nＢ．方案二\n\n要哪种？"), true, "full-width letters/punctuation normalize");
	assert.equal(looksLikeChoiceRequest("- **A** 做这个\n- **B** 做那个\n你的选择？"), true, "markdown list with bold markers");
	// False-positive guards: ordinary prose must not impersonate a choice.
	assert.equal(looksLikeChoiceRequest("A. Smith 提交了报表，B. Lee 复核完毕。请选择合适的归档批次。"), false, "single inline option line is not a multi-line choice");
	assert.equal(looksLikeChoiceRequest("## A. 背景\n## B. 结论\n报表已生成。"), false, "headings without a choice ask");
	assert.equal(looksLikeChoiceRequest("A. 先查\nB. 再改\n我已经处理完了。"), false, "option lines but no pending ask (past-tense closing)");
	// Inline (single-line) lists are intentionally unsupported (line-anchored grammar).
	assert.equal(looksLikeChoiceRequest("A. 报告 B. 日志 C. 明细 选哪个？"), false, "single-line inline list is not detected by design");
});

test("looksLikeInputRequest: GROUP-chat asks match (field 2026-12-28 Nova group)", () => {
	// The screenshot's exact wording: the worker's settled output asked the user
	// to post the code IN THE GROUP; every INPUT_REQUEST_RE branch is single-chat
	// shaped (发给我/请提供/需要你…), so this missed the ask-then-settled handoff
	// and the bare code fell to a foreground with no worker context.
	const field = "✅ 验证码已重新发送：\n• 旧等待进程已终止（PID 2036，已确认退出）\n• 新一轮登录已发起：账号回填校验通过，「获取验证码」点击成功，页面进入 53 秒倒计时\n• 脚本继续等待验证码（15 分钟窗口）\n\n请以最新一条短信为准（旧码作废），把验证码回复到群里，我立即完成登录。";
	assert.equal(looksLikeInputRequest(field), true, "截图原话（把验证码回复到群里）必须命中");
	assert.equal(looksLikeInputRequest("请把验证码发到群里"), true);
	assert.equal(looksLikeInputRequest("验证码请回复到群里"), true);
	assert.equal(looksLikeInputRequest("把验证码发到群里就行"), true);
	assert.equal(looksLikeInputRequest("在群里回复验证码即可"), true, "after-destination marker (即可)");
	assert.equal(looksLikeInputRequest("麻烦在群里发一下验证码"), true);
	assert.equal(looksLikeInputRequest("把口令贴到群内，我马上用它继续"), true);
	// Colloquial shapes the v1 regex missed (review P2): no preposition, determiners, 回.
	assert.equal(looksLikeInputRequest("验证码发群里就行"), true, "no preposition");
	assert.equal(looksLikeInputRequest("请把验证码发到我们群里"), true, "determiner 我们群");
	assert.equal(looksLikeInputRequest("在群里回一下验证码"), true, "回 as the ask verb");
	// Review P1-2: 已/别/分享/同步 near the destination must NOT kill a real ask.
	assert.equal(looksLikeInputRequest("验证码已发，请回复到群里"), true, "已 not adjacent to the dest verb");
	assert.equal(looksLikeInputRequest("别急，请把验证码发到群里"), true, "别急 is not a negation of the ask");
	assert.equal(looksLikeInputRequest("已同步，请把验证码发到群里"), true);
	assert.equal(looksLikeInputRequest("分享完，请把码发到群里"), true);
	assert.equal(looksLikeInputRequest("我请你把验证码发到群里"), true, "explicit 请 outranks the self-actor veto");
});

test("looksLikeInputRequest: group REPORTS never match (review 25432f8a E-class false positives)", () => {
	// v1 matched these and routed bare tokens into workers that never asked —
	// the 2026-11-08/11-10 incident class. Each must stay false.
	assert.equal(looksLikeInputRequest("我把结果发到群里了，请查收。"), false, "E1 self-actor + 了 + 请查收");
	assert.equal(looksLikeInputRequest("我马上把结果发到群里。"), false, "E2 self-commitment");
	assert.equal(looksLikeInputRequest("报表发到群里了，请查收。"), false, "E3 trailing 了/请查收");
	assert.equal(looksLikeInputRequest("我在群里发了通知，请查收。"), false, "E4 trailing 了");
	assert.equal(looksLikeInputRequest("群里发了个通知，请查收。"), false, "E8 no ask marker + 了");
	assert.equal(looksLikeInputRequest("把验证码发到群里了，已完成。"), false, "completion after the destination");
	assert.equal(looksLikeInputRequest("报告已🔒🔒🔒🔒发到群里，请查收。"), false, "emoji must not push 请查收 out of the veto");
	// Destination must be the GROUP ITSELF (review P0-2).
	assert.equal(looksLikeInputRequest("请把文件发到群文件里"), false, "群文件 is not the group");
	assert.equal(looksLikeInputRequest("请把结果贴到群公告"), false, "群公告 is not the group");
	assert.equal(looksLikeInputRequest("请回复群友"), false, "群友 is not the group");
	// Relay / completion-before / negation.
	assert.equal(looksLikeInputRequest("报表转发到群里了。"), false, "relay verb 转发");
	// Relay isolated: 请 is an explicit marker and nothing else vetoes it, so only
	// the relay guard keeps this completion report out (mutation M8).
	assert.equal(looksLikeInputRequest("请查收，报表转发到群里。"), false, "relay guard is the only veto here");
	assert.equal(looksLikeInputRequest("请查收，日报已发到群里。"), false, "已 adjacent to the dest verb");
	assert.equal(looksLikeInputRequest("不用把验证码发到群里，我改用免密登录。"), false, "negated ask");
	assert.equal(looksLikeInputRequest("别把码发到群里，直接私聊我。"), false, "别把… negation");
	// Outbound / mass-send / bare mention.
	assert.equal(looksLikeInputRequest("报表已生成，请把文件转发给财务组即可。"), false, "outbound 转发给…组 (existing guard)");
	assert.equal(looksLikeInputRequest("请群发通知给全员。"), false, "群发 = mass send");
	assert.equal(looksLikeInputRequest("本轮巡检覆盖 3 个群，异常 0 条。"), false, "report mentioning 群");
	assert.equal(looksLikeInputRequest("报表发到群里。"), false, "destination but NO request marker (signal gate)");
	// Single-chat asks and the tail-anchor contract stay unchanged.
	assert.equal(looksLikeInputRequest("请把验证码发给我"), true, "single-chat ask unchanged");
	const pad = "报表明细：" + "甲乙丙丁戊己庚辛壬癸".repeat(250) + "。";
	assert.equal(looksLikeInputRequest("中途在群里回复验证码即可。" + pad + "全部完成，报表已生成。"), false, "stale mid-report group ask");
});

test("looksLikeInputRequest: EVERY group destination is examined (review P1-1 report-then-ask)", () => {
	// v1 vetoed the FIRST destination and returned false for the whole text,
	// so the headline incident shape (report to the group, THEN ask) still missed.
	assert.equal(looksLikeInputRequest("报告已发到群里。另外请把验证码回复到群里，我立即完成登录。"), true, "vetoed report must not hide a later ask");
	assert.equal(looksLikeInputRequest("报表转发到群里了。请把验证码贴到群里。"), true);
	assert.equal(looksLikeInputRequest("日报已发到群里，周报已发到群里，请把验证码发到群里。"), true);
	assert.equal(looksLikeInputRequest("请把验证码发到群里，日报已发到群里。"), true, "ask first (control)");
	// …but a report whose ONLY group mention is completed stays false.
	assert.equal(looksLikeInputRequest("日报已发到群里，周报已发到群里。"), false);
});

test("looksLikeInputRequest: v3 — 把-phrase completion reports are reports (review 563c2b2c P0-1)", () => {
	// v2 read the completion veto from a 3-char window before the destination
	// verb; the 把-object sits between 已 and the verb, so these leaked as asks
	// and a bare token was routed into a worker that never asked.
	for (const report of [
		"已把结果发到群里",
		"已经把对账结果发到群里",
		"刚才把结果发到群里",
		"之前把结果发到群里",
		"已成功把结果发到群里",
		"已把验证码发到群里",
		"已✅把结果发到群里",            // emoji inside the phrase must not shield 已
		"报告已🔒🔒🔒🔒发到群里，请查收。", // now vetoed by 已 itself, not only by 请查收
	]) {
		assert.equal(looksLikeInputRequest(report), false, report);
	}
	// …while an explicit request AFTER the completion word keeps the ask alive.
	assert.equal(looksLikeInputRequest("已同步，请把验证码发到群里"), true, "已 then 请");
	assert.equal(looksLikeInputRequest("你已收到短信，请把验证码发到群里"), true);
	assert.equal(looksLikeInputRequest("点击成功，请把验证码回复到群里"), true, "成功 then 请");
	assert.equal(looksLikeInputRequest("之前说的那个码，请发到群里"), true);
});

test("looksLikeInputRequest: v3 — negation vetoes the after-marker path too (review 563c2b2c P0-2)", () => {
	// v2 only ran the negation veto when a before-marker existed; a clause
	// authorised by 即可/就行 alone slipped through — the worker explicitly told
	// the user NOT to use the group, and a bare token was still routed to it.
	for (const negated of [
		"不用发到群里，私聊即可",
		"别发到群里，私聊就行",
		"不要发到群里，私发即可",
		"不用发到群里，直接发我即可",
		"甭发到群里，直接给我即可",
	]) {
		assert.equal(looksLikeInputRequest(negated), false, negated);
	}
	// Plain after-marker asks stay asks.
	assert.equal(looksLikeInputRequest("验证码发群里就行"), true);
	assert.equal(looksLikeInputRequest("在群里回复验证码吧"), true, "吧 marker");
	assert.equal(looksLikeInputRequest("在群里回复验证码就可"), true, "就可 marker");
});

test("looksLikeInputRequest: v3 — self-commitment is caught anywhere before 把 (review 563c2b2c P1-1)", () => {
	// v2 looked for 我 only within 6 chars of 把; a longer preamble leaked.
	for (const self of [
		"我先把东西整理一下然后把结果发到群里。",
		"我先跑完对账然后把结果发到群里。",
		"我先把数据拉下来，再把结果发到群里。",
	]) {
		assert.equal(looksLikeInputRequest(self), false, self);
	}
	// Explicit request marker before 把 overrides the self-actor veto.
	assert.equal(looksLikeInputRequest("我请你把验证码发到群里"), true);
	assert.equal(looksLikeInputRequest("我这边的对账已完成，请把验证码发到群里"), true);
	// Other markers / verbs are pinned too (review P2 untested branches).
	assert.equal(looksLikeInputRequest("请将验证码发到群里"), true, "将 as the ba marker");
	assert.equal(looksLikeInputRequest("劳驾在群里发一下验证码"), true, "劳驾");
	assert.equal(looksLikeInputRequest("务必在群里回复验证码"), true, "务必");
	assert.equal(looksLikeInputRequest("记得在群里回复验证码"), true, "记得");
});

test("looksLikeInputRequest: v3 — signal is CLAUSE-local (review 563c2b2c P1-2)", () => {
	// A marker in an earlier sentence must not authorise a destination that has
	// none of its own (pins the clause-cut logic).
	assert.equal(looksLikeInputRequest("请你帮我看看这个报表。报表发到群里。"), false, "earlier-sentence 请");
	assert.equal(looksLikeInputRequest("在群里回复验证码。这样就行。"), false, "就行 lands in the NEXT sentence");
	assert.equal(looksLikeInputRequest("在群里回复验证码；这样即可"), false, "； is a sentence break (accepted miss, documented)");
	// …and the same markers inside ONE clause do authorise.
	assert.equal(looksLikeInputRequest("请你把报表发到群里。"), true);
	assert.equal(looksLikeInputRequest("在群里回复验证码就行。"), true);
	// Isolate the after-veto (a marker is present, so ONLY 已同步/已查收 keeps these false).
	assert.equal(looksLikeInputRequest("把验证码发到群里，已同步。"), false, "已同步 after the destination");
	assert.equal(looksLikeInputRequest("把验证码发到群里，已查收。"), false, "已查收 after the destination");
});

test("looksLikeInputRequest: v4 — subject switch to the user keeps the ask (review c8e93ddf P1-A)", () => {
	// v3 scanned the whole clause for 我 and vetoed the worker's most natural
	// wording (describe being stuck, then ask the user to post) — e2e proved the
	// bare code fell to the foreground again. A 你/您 after the last self
	// reference means the subject is the user.
	for (const ask of [
		"我这边卡在验证码了，你把验证码发到群里",
		"我这边卡在验证码了，你把验证码发到群里就行",
		"我们这边已经重发了验证码，你把新码发到群里即可",
		"报告已发到群里。我这边继续等待，你把新码发到群里",
		"我这边卡在验证码了，请在群里回复验证码", // explicit marker path is never self-vetoed
	]) {
		assert.equal(looksLikeInputRequest(ask), true, ask);
	}
	// …while a genuine self-commitment (no subject switch) stays a report.
	assert.equal(looksLikeInputRequest("我先把数据拉下来，再把结果发到群里。"), false);
	assert.equal(looksLikeInputRequest("本人把结果发到群里"), false, "本人 alone");
	assert.equal(looksLikeInputRequest("这边把结果发到群里"), false, "这边 alone");
});

test("looksLikeInputRequest: v4 — completion words are bounded to their sub-clause / object (review c8e93ddf P1-B)", () => {
	// Completion word INSIDE the 把-object modifies a noun — not a report.
	for (const ask of [
		"把之前收到的验证码发到群里",
		"把之前那条短信里的验证码发到群里就行",
		"把登录成功的截图发到群里就行",
		"把支付成功的页面截图发到群里",
		"把刚收到的验证码发到群里",
	]) {
		assert.equal(looksLikeInputRequest(ask), true, ask);
	}
	// Completion word before the last comma belongs to the previous sub-clause.
	for (const ask of [
		"已同步旧记录，把新验证码发到群里就行",
		"刚才那条作废，最新的验证码发到群里就行", // the screenshot's 「旧码作废」 context
		"验证码已发给你，把收到的回复到群里就行",
		"日报已发到群里，把验证码发到群里",
		"登录成功，把截图发到群里",            // 成功 alone is not a completion marker
	]) {
		assert.equal(looksLikeInputRequest(ask), true, ask);
	}
	// …but a completion word in the SAME sub-clause before the verb is a report.
	assert.equal(looksLikeInputRequest("之前把收到的验证码发到群里"), false);
	assert.equal(looksLikeInputRequest("请查收，日报已发到群里。"), false);
	assert.equal(looksLikeInputRequest("刚把结果发到群里"), false, "刚 alone");
	assert.equal(looksLikeInputRequest("已请财务同事把对账单发到群里"), false, "已请 = already requested (completed marker is no override)");
	// 已 inside 已知 is a false friend, not a completion marker.
	assert.equal(looksLikeInputRequest("已知问题清单发到群里即可"), true, "已知 ≠ 已 + verb");
	// 成功 removed from the completion list: an ask after a success note is an ask.
	assert.equal(looksLikeInputRequest("登录成功了，把结果发到群里。"), true, "成功 is not treated as completion (documented trade-off)");
});

test("looksLikeInputRequest: v4 — negation-tail variants pinned (surviving mutations M10)", () => {
	for (const negated of ["无需发到群里，私聊即可", "不必发到群里，私聊就行", "不需要发到群里，发我即可"]) {
		assert.equal(looksLikeInputRequest(negated), false, negated);
	}
});

test("looksLikeInputRequest: v5 — 你的/您的 possessive is not a subject switch (review 1a5a3b7b P1)", () => {
	// v4 let ANY 你/您 after the last self word through, so a possessive inside
	// the worker's own clause turned a self-commitment into an ask — e2e proved a
	// bare token was then routed into a worker that never asked.
	assert.equal(looksLikeInputRequest("我先把你的那份数据拉下来，再把结果发到群里。"), false, "你的 as a possessive");
	assert.equal(looksLikeInputRequest("我按你的要求跑完了，然后把结果发到群里。"), false, "你的 before the last comma");
	// …while a genuine subject switch (also with 您, and after the last comma) stays an ask.
	assert.equal(looksLikeInputRequest("我这边卡在验证码了，你把验证码发到群里"), true);
	assert.equal(looksLikeInputRequest("我这边卡在验证码了，您把验证码发到群里"), true, "您 is supported");
	assert.equal(looksLikeInputRequest("我先跑完对账然后你那边把结果发到群里"), true);
	// A possessive AFTER the last comma is still the worker's own clause.
	assert.equal(looksLikeInputRequest("我先把数据拉下来，然后把你的那份结果发到群里。"), false, "你的 after the last comma");
	// A bare 你 BEFORE the last comma belongs to the previous sub-clause.
	assert.equal(looksLikeInputRequest("我先看你发的截图，然后把结果发到群里。"), false, "你 before the last comma");
	// Possessive INSIDE the window (after the last comma, before the last 把).
	assert.equal(looksLikeInputRequest("我先把数据拉下来，按你的要求把结果发到群里。"), false, "你的 inside the switch window");
	// Two commas: a bare 你 between them belongs to an earlier sub-clause.
	assert.equal(looksLikeInputRequest("我按你说的做完了，然后你那边也确认了，最后把结果发到群里。"), false, "你 between commas");
	// 你 before the last comma / 你 as the subject of the worker's own action stays a report.
	assert.equal(looksLikeInputRequest("你先别急，我把结果发到群里。"), false);
	assert.equal(looksLikeInputRequest("我把结果发到群里，你看一下"), false);
	assert.equal(looksLikeInputRequest("我把结果发到群里，你看下吧"), false);
});

test("looksLikeInputRequest: v5 — completed explicit markers and comma selection pinned (surviving mutants)", () => {
	// (?<!已经) branch: 已经请/已经麻烦 are reports, not live requests.
	assert.equal(looksLikeInputRequest("已经请财务把对账单发到群里"), false, "已经请");
	assert.equal(looksLikeInputRequest("已经麻烦同事把对账单发到群里"), false, "已经麻烦");
	// lastComma must be the LAST comma: a completion word between two commas
	// belongs to an earlier sub-clause.
	assert.equal(looksLikeInputRequest("已同步，刚才那条作废，最新的验证码发到群里就行"), true, "last comma, not first");
	// 刚好 is a false friend of 刚 (P3).
	assert.equal(looksLikeInputRequest("刚好把验证码发到群里就行"), true, "刚好 ≠ 刚");
	assert.equal(looksLikeInputRequest("刚刚把验证码发到群里"), false, "刚刚 is a completion word");
});

test("looksLikeInputRequest: v6 — 刚好 is a completion adverb unless an ask tail rescues it (review 94dab251 B1)", () => {
	// v5's 刚(?!才|好) turned 刚好 reports into asks — e2e proved a bare token was
	// then injected into a worker that never asked.
	assert.equal(looksLikeInputRequest("刚好把结果发到群里"), false, "刚好 = just happened to post");
	assert.equal(looksLikeInputRequest("刚好像把验证码发到群里"), false);
	assert.equal(looksLikeInputRequest("刚好把刚收到的验证码发到群里"), false);
	// An explicit ask tail (即可/就行/吧/一下/就可) rescues the genuine ask.
	assert.equal(looksLikeInputRequest("刚好把验证码发到群里就行"), true);
	assert.equal(looksLikeInputRequest("刚好把验证码发到群里即可"), true);
	// 刚刚 stays a completion word; 刚才/刚 keep their own behaviour.
	assert.equal(looksLikeInputRequest("刚刚把验证码发到群里"), false);
	assert.equal(looksLikeInputRequest("刚才把结果发到群里"), false);
	assert.equal(looksLikeInputRequest("刚把结果发到群里"), false);
});

test("looksLikeInputRequest: v6 — topic-comment subject in the previous sub-clause (review 94dab251 B2)", () => {
	// v5's comma window cut the 你 that carries the 把-clause subject in a
	// topic-comment structure — the bare code fell back to the foreground.
	for (const ask of [
		"我这边卡住了，你方便的话，把验证码发到群里",
		"我这边还在等，你看到短信后，把验证码发到群里",
		"我们这边重发了，你那边确认下，把新码发到群里",
		"我这边卡住了，你如果看到了，就把验证码发到群里",
		"我这边卡住了，您方便的话，把验证码发到群里",
	]) {
		assert.equal(looksLikeInputRequest(ask), true, ask);
	}
	// …but a sub-clause that names the worker as the actor stays a report.
	assert.equal(looksLikeInputRequest("我先跑完，你看我这边把结果发到群里"), false, "我这边 inside the 你 sub-clause");
	assert.equal(looksLikeInputRequest("你先别急，我把结果发到群里。"), false, "我 after the 你 sub-clause");
	assert.equal(looksLikeInputRequest("我把结果发到群里，你看一下"), false, "你 after the destination");
});

test("looksLikeInputRequest: v7 — a 你-initial sub-clause must be a topic/condition, not an aside (review 4354b7ac)", () => {
	// v6 counted ANY 你-initial sub-clause as a subject switch, so independent
	// comments (「你看一下」「你放心」「你那边也确认了」) turned self-commitments
	// into asks — e2e proved 6/6 of these routed a bare token into a worker that
	// never asked.
	assert.equal(looksLikeInputRequest("我先把数据拉下来，你看一下，再把结果发到群里。"), false, "你看一下 is an aside");
	assert.equal(looksLikeInputRequest("我按你的要求处理完了，你放心，把结果发到群里。"), false, "你放心 is an aside");
	assert.equal(looksLikeInputRequest("我按你说的做完了，你那边也确认了，最后把结果发到群里。"), false, "assertion, not a topic");
	// The genuine topic-comment shapes stay asks (v6 B2 contract).
	for (const ask of [
		"我这边卡住了，你方便的话，把验证码发到群里",
		"我这边还在等，你看到短信后，把验证码发到群里",
		"我们这边重发了，你那边确认下，把新码发到群里",
		"我这边卡住了，你如果看到了，就把验证码发到群里",
		"我这边卡住了，您方便的话，把验证码发到群里",
	]) {
		assert.equal(looksLikeInputRequest(ask), true, ask);
	}
	// 您 in the direct (comma-free) window pins the M20 survivor.
	assert.equal(looksLikeInputRequest("我先跑完对账然后您那边把验证码发到群里"), true, "您 without a comma");
});

test("looksLikeInputRequest: v8 — worker subject after/inside the topic sub-clause keeps it a report (review bb543488 #1)", () => {
	// v7 dropped selfInside/selfAfter, and these self-commitments were misread
	// as asks — e2e proved a bare token was routed into a worker that never asked.
	assert.equal(looksLikeInputRequest("我先把数据拉下来，你方便的话，我再把结果发到群里"), false, "我 after the topic sub-clause");
	assert.equal(looksLikeInputRequest("我先把数据拉下来，你看完后，我把结果发到群里"), false, "我 after the aside");
	assert.equal(looksLikeInputRequest("我先把数据拉下来，你看到后我核对一下，把结果发到群里"), false, "我 inside the topic sub-clause");
});

test("looksLikeInputRequest: v8 — no topic-keyword whitelist; 你也 is not an aside (review bb543488 #2/#3)", () => {
	// A conditional/topic whitelist (v7) was too narrow: these genuine asks have
	// no topic keyword, and the answer must still reach the asking worker.
	assert.equal(looksLikeInputRequest("我这边卡住了，你发一份就行，把验证码发到群里"), true);
	assert.equal(looksLikeInputRequest("我这边还在等，你那边有消息了，把新码发到群里"), true);
	// 你也 must not be an unconditional aside: it is a legal conditional here.
	assert.equal(looksLikeInputRequest("我这边卡住了，你也方便的话，把验证码发到群里"), true, "你也方便的话");
});

test("looksLikeInputRequest: v9 — 把-object is the worker's own output → no subject switch (review 247d3f13 variant C)", () => {
	// v8 dropped the topic whitelist, so the aside list alone gated the switch and
	// these self-commitments became asks (e2e: bare token routed into a worker
	// that never asked). All six have 结果 as the 把-object.
	for (const report of [
		"我先把数据拉下来，你不用管，把结果发到群里",
		"我先把数据拉下来，你别管，把结果发到群里",
		"我先把数据拉下来，你不用急，把结果发到群里",
		"我按你说的做完了，你也确认过了，把结果发到群里",
		"我先把数据拉下来，你也确认下，再把结果发到群里",
		"我按你说的做完了，你处理完了，把结果发到群里。",
	]) {
		assert.equal(looksLikeInputRequest(report), false, report);
	}
	// Variant C is scoped to the topic-comment switch ONLY: a direct-window
	// switch with the same object is still a genuine ask (A/B would kill these).
	assert.equal(looksLikeInputRequest("我先跑完对账然后你那边把结果发到群里"), true, "direct-window switch keeps the ask");
	assert.equal(looksLikeInputRequest("登录成功了，把结果发到群里。"), true, "no subject switch at all");
	// Input objects are unaffected by the output veto.
	assert.equal(looksLikeInputRequest("我这边卡住了，你发一份就行，把验证码发到群里"), true);
	assert.equal(looksLikeInputRequest("我这边还在等，你那边有消息了，把新码发到群里"), true);
	assert.equal(looksLikeInputRequest("我这边卡住了，你也方便的话，把验证码发到群里"), true);
});

test("looksLikeInputRequest: v9 — every aside-list entry is pinned (review 247d3f13 B2)", () => {
	// Seven of the nine aside entries had no killing test.
	// 这里只钉插入语表覆盖的形状（「你处理完了」+ 输入宾语属三代同款既存
	// 假阳性，按评审建议单列后续，不在本轮钉死）。
	for (const aside of ["你看一下", "你看下", "你看看", "你放心", "你别急", "你稍等", "你稍候", "你那边也确认过了", "你说的对", "你说的没错", "你说了算"]) {
		assert.equal(looksLikeInputRequest(`我先把数据拉下来，${aside}，把验证码发到群里`), false, aside);
	}
	// Bare 你说 is NOT an aside: as a topic it still switches the subject.
	assert.equal(looksLikeInputRequest("我这边卡住了，你说的那种方式，把验证码发到群里"), true, "你说 as a topic");
});

test("looksLikeInputRequest: v9 — self-actor checks stay load-bearing for INPUT objects (review 247d3f13 V4/V5)", () => {
	// With an input object the output veto does not apply, so selfInside/selfAfter
	// are the only guards keeping these self-commitments from being read as asks.
	assert.equal(looksLikeInputRequest("我这边卡住了，你方便的话，我再把验证码发到群里"), false, "我 after the topic sub-clause");
	assert.equal(looksLikeInputRequest("我这边卡住了，你看到后我核对一下，把验证码发到群里"), false, "我 inside the topic sub-clause");
});

test("looksLikeInputRequest: v10 — ambiguous objects (数据/文档) veto only without blocked context (review 4859094c regression)", () => {
	// v9's object veto treated 数据/文档 as worker output; when the worker
	// reports being BLOCKED they are inputs only the user holds — genuine asks
	// that v8 recognized and v9 lost.
	assert.equal(looksLikeInputRequest("我这边卡住了，你方便的话，把数据发到群里"), true, "blocked → 数据 is an input");
	assert.equal(looksLikeInputRequest("我这边卡住了，你方便的话，把文档发到群里"), true, "blocked → 文档 is an input");
	assert.equal(looksLikeInputRequest("我这边还在等，你那边有消息了，把文档发到群里"), true, "waiting → 文档 is an input");
	// Without blocked/waiting evidence the ambiguous-object veto stands.
	assert.equal(looksLikeInputRequest("我先把数据拉下来，你不用管，把数据发到群里"), false, "no blocked context → 数据 stays output");
	assert.equal(looksLikeInputRequest("我按你说的做完了，你也确认过了，把数据发到群里"), false, "no blocked context → 数据 stays output");
	assert.equal(looksLikeInputRequest("我先把数据拉下来，你不用急，把文档发到群里"), false, "no blocked context → 文档 stays output");
	// Unambiguous deliverables stay vetoed even when blocked wording appears.
	assert.equal(looksLikeInputRequest("我这边卡住了，你不用管，把报表发到群里"), false, "报表 is never an input");
});

test("group input: a past, negated or incidental wait cannot authorize a handoff", () => {
	for (const report of [
		"我刚才卡住了，现在恢复了，你不用管，把数据发到群里",
		"我这边卡住了，你不用管，把数据发到群里",
		"我这边超时后重试成功，你别管，把文档发到群里",
		"我这边没卡住，你不用急，把文档发到群里",
		"我这边没卡住，你方便的话，把数据发到群里",
		"我这边卡住了，现在恢复了，你方便的话，把文档发到群里",
		"我这边卡住了，你方便的话，你不用管，把数据发到群里",
		"我这边在等，你也确认过了，把文档发到群里",
	]) assert.equal(looksLikeInputRequest(report), false, report);
	assert.equal(looksLikeInputRequest("我这边还没收到，您方便的话，将数据发到群里"), true);
	// Filler between the condition and 把 must not turn the ask into a report.
	assert.equal(looksLikeInputRequest("我这边卡住了，你方便的话，帮忙把数据发到群里"), true, "帮忙 filler");
	assert.equal(looksLikeInputRequest("我这边卡住了，你方便的话，我就把数据发到群里"), false, "我再把 is still the worker");
});

test("looksLikeInputRequest: v10 — object window starts at 把 (boundary, review 4859094c mutation M-object)", () => {
	// Output words BEFORE 把 describe earlier narration, not the 把-object;
	// they must not veto the ask.
	assert.equal(looksLikeInputRequest("结果出来了，把验证码发到群里"), true, "结果 before 把 is outside the object window");
	assert.equal(looksLikeInputRequest("报告已收到，把验证码发到群里"), true, "报告 before 把 is outside the object window");
	// And they must not leak INTO the veto either: a wide window (e.g. the whole
	// tail) would read the earlier 结果/报告 and wrongly veto the ask.
	assert.equal(looksLikeInputRequest("结果还没出来，你方便的话，先把验证码发到群里"), true, "earlier 结果 must not veto via a wide window");
	assert.equal(looksLikeInputRequest("报告写完前，你先把验证码发到群里"), true, "earlier 报告 must not veto via a wide window");
	// A wide object window would also read output words AFTER the destination
	// (「…发到群里，报表我稍后自己整理」) and wrongly veto the ask.
	assert.equal(looksLikeInputRequest("我这边卡住了，你方便的话，把数据发到群里，报表我稍后自己整理"), true, "trailing self-report must not widen the window");
	// A truncated window (first 3 chars) would miss 对账结果's 结果 and pass a
	// self-commitment as an ask.
	assert.equal(looksLikeInputRequest("我先把报表导出，你不用管，把对账结果发到群里"), false, "object window must cover the full object");
});
