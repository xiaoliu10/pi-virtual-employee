/** Mock engine + deferred sends + deterministic timers; real node:sqlite store. */
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildSync } from "esbuild";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const tmp = await mkdtemp(join(root, "node_modules/.work-service-test-"));
after(() => rm(tmp, { recursive: true, force: true }));
buildSync({ stdin: { contents: 'export * from "./src/scheduler/work-service.ts"; export * from "./src/db/work-item-store.ts"; export { ContextStore } from "./src/context/store.ts"; export { createWorkTools } from "./src/engine/tools/work.ts";', resolveDir: root, loader: "ts" }, outfile: join(tmp, "service.mjs"), bundle: true, platform: "node", format: "esm", packages: "external" });
const { createWorkTools, WorkService, WorkItemStore, buildWorkLearning, pushHeaderLabel, buildRecoveryBrief, ContextStore } = await import(pathToFileURL(join(tmp, "service.mjs")));
const schema = (await readFile(join(root, "src/db/sqlite.ts"), "utf8")).match(/CREATE TABLE IF NOT EXISTS work_items \([\s\S]*?\);/)[0];
const flush = async () => { for (let i = 0; i < 4; i++) await new Promise(r => setImmediate(r)); };
function deferred() { let resolve, reject; const promise = new Promise((r, j) => { resolve = r; reject = j; }); return { promise, resolve, reject }; }
class Clock {
	time = new Date("2026-10-01T10:00:00").getTime();
	timers = new Map(); seq = 0;
	now = () => this.time;
	setTimeout = (fn, ms) => { const id = ++this.seq; this.timers.set(id, { fn, at: this.time + ms }); return id; };
	clearTimeout = id => this.timers.delete(id);
	async advance(ms) {
		const end = this.time + ms;
		for (;;) {
			const next = [...this.timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
			if (!next) break;
			this.time = next[1].at; this.timers.delete(next[0]); next[1].fn(); await flush();
		}
		this.time = end; await flush();
	}
}
/** Fire every armed timer that is due at the earliest pending deadline. */
function SENTINEL_DEADLINE(h) {
	const next = [...h.clock.timers.values()].sort((a, b) => a.at - b.at)[0];
	return next ? next.at : h.clock.time;
}
function fixture(t, overrides = {}) {
	const db = new DatabaseSync(":memory:"); db.exec(schema);
	if (!db.prepare("PRAGMA table_info(work_items)").all().some(c => c.name === "answer")) db.exec("ALTER TABLE work_items ADD COLUMN answer TEXT");
	// Real CCL ledger on the SAME db (P1 恢复简报): the service reads the
	// interrupted item's tool digests from here via opts.ledger.
	const ledger = new ContextStore(db);
	const h = { db, store: new WorkItemStore({ prepare: sql => db.prepare(sql) }), ledger, clock: new Clock(), sends: [], pushes: [], learned: [], released: [], errors: [], aborted: [], abortOpts: [], reclaimed: [], gates: [], admin: true };
	h.service = new WorkService({
		store: h.store, clock: h.clock, budget: { maxTurns: 3, maxMinutes: 30 }, ledger,
		isAdmin: id => h.admin && id === "admin",
		open: (item, cid) => ({ id: item.id, cid, abort: (opts) => { h.aborted.push(item.id); h.abortOpts.push({ id: item.id, opts }); } }),
		send: async (session, message, actor) => { h.sends.push({ session, message, actor }); return overrides.send ? overrides.send(h, session, message) : { reply: "成果\n[[TASK_DONE]]" }; },
		release: async cid => { h.released.push(cid); if (overrides.release) await overrides.release(h); },
		push: async (cid, text, delivery) => { h.pushes.push({ cid, text, delivery }); return overrides.push ? await overrides.push(h) : { ok: true }; },
		learn: (item, result) => { h.learned.push({ item, result }); },
		reclaimBackground: (itemId) => { h.reclaimed.push(itemId); },
		onError: err => h.errors.push(err),
		lastInboundAt: overrides.lastInboundAt ? (cid, sinceTs) => overrides.lastInboundAt(cid, sinceTs) : undefined,
		runawayCount: (cid) => { h.runawayQueried.push(cid); return h.runaway; },
		clearRunawayStops: (cid) => { h.runawayCleared.push(cid); h.runaway = 0; },
		...overrides.options,
	});
	// Watchdog counter injection (field 2026-11-06 postpone gate): engine owns the
	// real number, a test flips it between windows like a real soft-stop would.
	h.runaway = 0;
	h.runawayQueried = [];
	h.runawayCleared = [];
	h.create = (status = "queued", extra = {}) => h.store.create({ title: "月末对账", goal: "完成月末核对", status, createdBy: "admin", originConversation: "dt:source", ...extra });
	h.gate = () => { const gate = deferred(); h.gates.push(gate); return gate; };
	t.after(async () => {
		// ORDER: stop() (abort is now non-blocking) → resolve gates → whenIdle().
		// Resolving AFTER stop() means a window cannot finish and schedule a
		// follow-up whose tick re-arms work during teardown; awaiting whenIdle()
		// LAST means a gate-blocked send cannot deadlock cleanup (with several
		// concurrent windows, waiting on them before releasing their gates hangs
		// forever — the concurrency suite hit exactly that).
		await h.service.stop();
		for (const gate of h.gates) gate.resolve({ reply: "[[TASK_DONE]]" });
		await h.service.whenIdle();
		await flush();
		db.close();
	});
	return h;
}

test("done persists, each turn and KB see fresh conditions/progress/lessons; only source gets pushed", async t => {
	const h = fixture(t, { send: (h, session) => {
		if (h.sends.length === 1) {
			h.store.setField(session.id, "conditions", "自动对账期间勿手动触发");
			h.store.setField(session.id, "progress", "已核对60%（明确笔记）");
			h.store.addLesson(session.id, "页面在第三个标签");
			return { reply: "继续推进中" };
		}
		h.store.addLesson(session.id, "完成时新发现");
		return { reply: "核对全部完成\n[[TASK_DONE]]" };
	} });
	const item = h.create();
	h.service.start(); await flush();
	assert.equal(h.store.get(item.id).status, "done");
	assert.match(h.sends[0].message, /【目标】完成月末核对/);
	assert.match(h.sends[1].message, /自动对账期间勿手动触发/);
	assert.match(h.sends[1].message, /已核对60%/);
	assert.match(h.sends[1].message, /页面在第三个标签/);
	assert.ok(h.sends.every(s => s.actor === "admin"));
	assert.equal(h.learned.length, 1);
	assert.match(h.learned[0].item.lessons, /完成时新发现/);
	assert.match(h.learned[0].item.progress, /明确笔记/);
	assert.deepEqual(h.pushes.map(p => p.cid), ["dt:source"]);
	assert.doesNotMatch(h.pushes[0].text, /TASK_DONE/);
	assert.deepEqual(h.released, [`work:${item.id}`]);
	assert.equal(h.clock.timers.size, 0);
});

test("chat changes reach the next autonomous window via persisted source-scoped fields", async t => {
	const h = fixture(t);
	const item = h.create();
	const other = h.create("waiting_human", { originConversation: "dt:other" });
	h.create("cancelled");
	assert.deepEqual(h.store.activeBriefsForSource("dt:source").map(row => row.id), [item.id]);
	const tool = createWorkTools({ workItems: h.store, config: { all: () => ({security: { adminStaffIds: ["admin"], people: [] }}) }, conversationId: "dt:source", resolveActor: () => ({senderId: "admin", chatType: "single", channel: "dingtalk"}) }).find(t => t.name === "manage_work_items");
	h.store.setField(item.id, "conditions", "活动时段每10分钟执行一次。");
	const change = {action: "update", id: item.id, appendConditions: "跟进错过时先核实最新数据。", goal: "核实异常并汇总"};
	const denied = await tool.execute("other", {...change, id: other.id});
	assert.equal(denied.details.ok, false);
	const result = await tool.execute("change", change);
	assert.equal(result.details.updated, true);
	assert.equal(result.details.effective.status, "queued");
	h.service.start(); await flush();
	assert.match(h.sends[0].message, /核实异常并汇总/);
	assert.ok(h.sends[0].message.includes("活动时段每10分钟执行一次。\n跟进错过时先核实最新数据。"));
});

test("scheduled window delivers its complete report, including earlier turns", async t => {
	const report = "扫描明细开始\n\n" + Array.from({ length: 90 }, (_, i) => "行 " + i + ": 已核对，金额与流水一致。").join("\n") + "\n\n扫描明细结束";
	const h = fixture(t, { send: h => h.sends.length === 1
		? { reply: report }
		: { reply: "本轮结束，明天再查。\n[[NEXT_CHECK]]: 24h | 新批次生成后" } });
	const item = h.create(); h.service.start(); await flush();
	assert.equal(h.store.get(item.id).status, "scheduled");
	assert.equal(h.pushes.length, 1);
	assert.ok(h.pushes[0].text.includes(report), "earlier report turns must reach the source in full");
	assert.ok(h.pushes[0].text.includes("本轮结束，明天再查。"));
	assert.doesNotMatch(h.pushes[0].text, /NEXT_CHECK|以下为上次进展的节选/);
});

test("scheduled closing report is not clipped to its last 500 characters", async t => {
	const report = "报告首部\n\n" + "完整异常明细\n".repeat(180) + "\n\n报告末尾";
	const h = fixture(t, { send: () => ({ reply: report + "\n[[NEXT_CHECK]]: 24h | 新数据生成后" }) });
	h.create(); h.service.start(); await flush();
	assert.ok(h.pushes[0].text.includes(report), "IM delivery splits long text; the service must not drop it first");
});

test("human always wins, never wakes without explicit resume, answer appears once then clears", async t => {
	const h = fixture(t, { send: h => h.sends.length === 1 ? { reply: "[[NEED_HUMAN]]: 请审批\n[[TASK_DONE]]" } : h.sends.length === 2 ? { reply: "继续推进" } : { reply: "[[TASK_DONE]]" } });
	const item = h.create(); h.service.start(); await flush();
	assert.equal(h.store.get(item.id).status, "waiting_human");
	assert.equal(h.service.fireItem(item.id), false);
	assert.equal(h.learned.length, 0);
	await h.clock.advance(7 * 86_400_000);
	assert.equal(h.sends.length, 1, "reminders push but never SEND/resume");
	assert.equal(h.clock.timers.size, 1, "reminder timer re-arms (no auto-resume though)");
	h.store.resume(item.id, "财务审批已通过"); await flush();
	assert.match(h.sends[1].message, /财务审批已通过/);
	assert.doesNotMatch(h.sends[2].message, /财务审批已通过/);
	assert.equal(h.store.get(item.id).answer, null);
	assert.equal(h.store.get(item.id).status, "done");
});

test("model-selected 30m follow-up uses one exact timer, not periodic polling", async t => {
	const h = fixture(t, { send: h => h.sends.length === 1 ? { reply: "阶段成果\n[[NEXT_CHECK]]: 30m | 等批次完成" } : { reply: "[[TASK_DONE]]" } });
	const item = h.create(); h.service.start(); await flush();
	assert.equal(h.store.get(item.id).status, "scheduled");
	assert.equal(h.clock.timers.size, 1);
	await h.clock.advance(29 * 60_000);
	assert.equal(h.sends.length, 1);
	await h.clock.advance(60_000);
	assert.equal(h.sends.length, 2);
	assert.equal(h.store.get(item.id).status, "done");
});

test("markerless exhausted budget waits for humans; ANY declared time (even unusable) soft-falls-back", async t => {
	// Field 2026-10-03: an unusable/unparseable declared time used to pause the
	// item with NO next time at all — the chain died on a format slip. Both must
	// keep the chain alive now; only a markerless exhausted budget waits.
	for (const reply of ["[[NEXT_CHECK]]: 1m | 空跑", "[[NEXT_CHECK]]: 嘎嘎"]) {
		const h = fixture(t, { send: () => ({ reply }) });
		const item = h.create(); h.service.start(); await flush();
		assert.equal(h.store.get(item.id).status, "scheduled", reply);
		assert.ok(h.clock.timers.size >= 1, reply);
	}
	const bare = fixture(t, { send: () => ({ reply: "进行中" }) });
	const bareItem = bare.create(); bare.service.start(); await flush();
	assert.equal(bare.store.get(bareItem.id).status, "waiting_human", "markerless exhausted budget");
	assert.equal(bare.clock.timers.size, 1, "only the reminder timer — no auto-retry");
	assert.equal(bare.learned.length, 0);
});

test("unparseable NEXT_CHECK no longer kills the chain (soft 1h fallback) — field 2026-10-03", async t => {
	const h = fixture(t, { send: () => ({ reply: "[[NEXT_CHECK]]: 嘎嘎 09:00!! | 批次后检查" }) });
	const item = h.create(); h.service.start(); await flush();
	assert.equal(h.store.get(item.id).status, "scheduled", "chain stays alive");
	assert.ok(h.clock.timers.size >= 1, "a re-check timer exists");
});

test("throws are never retried; returned no-reply errors get graded quiet retries (user ruling 2026-10-08)", async t => {
	for (const mode of ["throw", "error"]) {
		const h = fixture(t, { send: () => { if (mode === "throw") throw new Error("secret=do-not-push"); return { error: "secret=do-not-push" }; } });
		const item = h.create("waiting_human"); h.store.resume(item.id, "审批通过");
		h.service.start(); await flush();
		// throw: exactly one attempt (an arbitrary exception may be anything) —
		// the window settles immediately. error (engine no-reply class): 1 + 2
		// graded quiet retries, then the honest pause — the window is still
		// running inside the backoff until the retries exhaust.
		assert.equal(h.store.get(item.id).status, mode === "throw" ? "waiting_human" : "working");
		await h.clock.advance(24 * 3_600_000); await flush();
		assert.equal(h.store.get(item.id).status, "waiting_human", "neither mode retries forever");
		assert.equal(h.store.get(item.id).answer, "审批通过", "staged answer retained for the next resume");
		assert.equal(h.released.length, 1);
		assert.equal(h.errors.length, 1);
		assert.doesNotMatch(h.pushes[0].text, /secret|do-not-push/);
		assert.equal(h.sends.length, mode === "throw" ? 1 : 3);
	}
});

test("setup throws are inside the full lifecycle try/finally", async t => {
	const h = fixture(t, { options: { open: () => { throw new Error("setup failure"); } } });
	const item = h.create(); h.service.start(); await flush();
	assert.equal(h.store.get(item.id).status, "waiting_human");
	assert.equal(h.sends.length, 0);
	assert.equal(h.released.length, 1);
	assert.equal(h.clock.timers.size, 1, "reminder timer armed for the stalled item");
});

test("restart recovery never repeats working effects; queued and due survive and run FIFO", async t => {
	const h = fixture(t);
	const interrupted = h.create("working");
	const future = h.create("scheduled");
	const due = h.create("scheduled");
	const queued = h.create();
	h.db.prepare("UPDATE work_items SET next_check_at = ? WHERE id = ?").run(h.clock.now() + 3_600_000, future.id);
	h.db.prepare("UPDATE work_items SET next_check_at = ? WHERE id = ?").run(h.clock.now() - 200, due.id);
	h.db.prepare("UPDATE work_items SET updated_at = ? WHERE id = ?").run(h.clock.now() - 100, queued.id);
	h.service.start(); await flush();
	assert.equal(h.store.get(interrupted.id).status, "waiting_human");
	assert.deepEqual(h.sends.map(s => s.session.id), [due.id, queued.id]);
	assert.equal(h.store.get(future.id).status, "scheduled");
});

// Runs at maxConcurrent:1 — the SERIAL-LOCK contract (a busy board queues new
// work and drains it in order). Concurrency itself is covered separately below.
test("busy confirmations and resumes stay queued and eventually execute FIFO", async t => {
	const h = fixture(t, { options: { maxConcurrent: 1 }, send: h => h.sends.length === 1 ? gate.promise : { reply: "[[TASK_DONE]]" }});
	const gate = h.gate(); const first = h.create(); h.service.start(); await flush();
	const second = h.create("proposed"); const third = h.create("waiting_human");
	h.store.confirm(second.id, "admin");
	assert.equal(h.service.fireItem(second.id), false, "busy means queued, not already fired");
	h.store.resume(third.id, "已处理");
	assert.equal(h.service.fireItem(third.id), false, "busy resume remains persisted");
	await flush(); assert.equal(h.sends.length, 1);
	assert.equal(h.store.get(second.id).status, "queued");
	gate.resolve({ reply: "[[TASK_DONE]]" }); await flush();
	assert.deepEqual(h.sends.map(s => s.session.id), [first.id, second.id, third.id]);
	assert.match(h.sends[2].message, /已处理/);
});

test("cancel aborts immediately, holds single-window lock until send settles, and late DONE cannot overwrite", async t => {
	const h = fixture(t, { options: { maxConcurrent: 1 }, send: h => h.sends.length === 1 ? gate.promise : { reply: "[[TASK_DONE]]" }});
	const gate = h.gate(); const first = h.create(); const second = h.create();
	h.service.start(); await flush(); h.store.cancel(first.id); await flush();
	assert.deepEqual(h.aborted, [first.id]);
	assert.equal(h.sends.length, 1, "abort-ignoring send is still in flight");
	assert.equal(h.store.get(second.id).status, "queued");
	gate.resolve({ reply: "[[TASK_DONE]]\n[[NEXT_CHECK]]: 30m" }); await flush();
	assert.equal(h.store.get(first.id).status, "cancelled");
	assert.equal(h.sends.length, 2);
	assert.equal(h.learned.length, 1); // only second
	assert.equal(h.pushes.length, 1);
	assert.equal(h.clock.timers.size, 0);
});

test("admin pause mid-window aborts the send; a late reply cannot overwrite the pause", async t => {
	const h = fixture(t, { options: { maxConcurrent: 1 }, send: h => h.sends.length === 1 ? gate.promise : { reply: "[[TASK_DONE]]" }});
	const gate = h.gate(); const first = h.create(); const second = h.create();
	h.service.start(); await flush();
	assert.equal(h.store.get(first.id).status, "working");
	h.store.pause(first.id, "先核对口径"); await flush();
	assert.deepEqual(h.aborted, [first.id], "the pause marker triggers an immediate abort");
	assert.equal(h.sends.length, 1, "abort-ignoring send is still in flight");
	assert.equal(h.store.get(first.id).status, "waiting_human");
	assert.equal(h.store.get(first.id).question, "管理员暂停：先核对口径");
	gate.resolve({ reply: "[[TASK_DONE]]" }); await flush();
	const row = h.store.get(first.id);
	assert.equal(row.status, "waiting_human", "the runner must not overwrite the admin pause");
	assert.equal(row.question, "管理员暂停：先核对口径");
	assert.ok(h.pushes.some(p => p.cid === "dt:source" && /管理员暂停/.test(p.text)), "source push carries the pause marker question");
	assert.equal(h.sends.length, 2, "queued work proceeds once the window settles");
	assert.equal(h.store.get(second.id).status, "done");
	assert.equal(h.learned.length, 1, "only the second item completed");
});

test("a true queued kickoff carries the first-window plan block", async t => {
	const h = fixture(t);
	const item = h.create();
	h.service.start(); await flush();
	assert.match(h.sends[0].message, /【首个窗口：先出跟进计划】/);
	assert.ok(h.sends[0].message.indexOf("【首个窗口：先出跟进计划】") < h.sends[0].message.indexOf("窗口规则："));
	assert.equal(h.store.get(item.id).status, "done");
});

test("later turns, resumed, progress-carrying and scheduled wakes skip the plan block", async t => {
	// A resumed window: window 1 ran to NEED_HUMAN (kicked_off=1 durably),
	// the admin's answer resumes it as a continuation.
	const resumed = fixture(t, { send: h => h.sends.length === 1
		? { reply: "[[NEED_HUMAN]]: 需要审批号" }
		: { reply: "[[TASK_DONE]]" } });
	const a = resumed.create();
	resumed.service.start(); await flush();
	assert.match(resumed.sends[0].message, /【首个窗口：先出跟进计划】/, "window 1 is a true kickoff");
	assert.equal(resumed.store.get(a.id).status, "waiting_human");
	resumed.store.resume(a.id, "管理员答复"); await flush();
	assert.doesNotMatch(resumed.sends[1].message, /【首个窗口：先出跟进计划】/, "resumed window never re-plans");
	assert.match(resumed.sends[1].message, /管理员答复/);
	// A window with carried progress is a continuation, not a kickoff
	// (seeded kicked_off=1: a prior window ran; progress without a prior
	// window is synthetic and the durable marker is the source of truth).
	const progressed = fixture(t);
	const b = progressed.create();
	progressed.db.prepare("UPDATE work_items SET kicked_off = 1 WHERE id = ?").run(b.id);
	progressed.store.setField(b.id, "progress", "已有前期进展");
	progressed.service.start(); await flush();
	assert.doesNotMatch(progressed.sends[0].message, /【首个窗口：先出跟进计划】/);
	// A scheduled wake (previous self-declared follow-up) is not a first window either.
	const scheduled = fixture(t);
	const c = scheduled.create("scheduled");
	scheduled.db.prepare("UPDATE work_items SET next_check_at = ?, kicked_off = 1 WHERE id = ?").run(scheduled.clock.now() - 100, c.id);
	scheduled.service.start(); await flush();
	assert.doesNotMatch(scheduled.sends[0].message, /【首个窗口：先出跟进计划】/);
	// Within a first window only turn 0 plans; follow-up turns continue.
	const multi = fixture(t, { send: h => h.sends.length === 1 ? gate.promise : { reply: "[[TASK_DONE]]" } });
	const gate = multi.gate();
	multi.create();
	multi.service.start(); await flush();
	gate.resolve({ reply: "第一步已完成，继续" }); await flush();
	assert.doesNotMatch(multi.sends[1].message, /【首个窗口：先出跟进计划】/);
});

test("deadline actually aborts a hung send, never races it with a new send", async t => {
	// Explicit 30-minute budget: this test drives the DEADLINE timer, and the
	// default window budget is a separate concern (pinned by its own test).
	const h = fixture(t, { options: { maxConcurrent: 1, budget: { maxTurns: 0, maxMinutes: 30 } }, send: h => h.sends.length === 1 ? gate.promise : { reply: "[[TASK_DONE]]" }});
	const gate = h.gate(); const first = h.create("waiting_human"); h.store.resume(first.id, "已审批，请核查");
	h.service.start(); await flush(); const second = h.create();
	await h.clock.advance(30 * 60_000);
	assert.deepEqual(h.aborted, [first.id], "the hung send was aborted at the deadline");
	assert.equal(h.sends.length, 1, "no new send was raced in");
	gate.resolve({ reply: "[[TASK_DONE]]" }); await flush();
	// 2026-12-06 ruling: a wall-clock cap must NOT strand a watching task in
	// waiting_human — the window defers on the task's OWN rhythm. The flood-loop
	// defense is untouched: this is a rhythm-deferred follow-up (≥15min floor),
	// never the immediate revival deleted in §8.2.
	const firstRow = h.store.get(first.id);
	assert.equal(firstRow.status, "scheduled", "the timeout defers on rhythm, no human block");
	assert.ok(firstRow.next_check_at !== null && firstRow.next_check_at > h.clock.time, "a continuation window is armed in the future");
	assert.equal(firstRow.question, null, "nothing for a human to answer");
	const firstPush = h.pushes[0]?.text ?? "";
	assert.match(firstPush, /🔁/, "pushed as a rhythm continuation, not ⏸️");
	assert.match(firstPush, /下次跟进/, "the card names the armed follow-up time");
	assert.equal(h.store.get(first.id).answer, "已审批，请核查", "aborted send is not a successful delivery");
	assert.equal(h.store.get(second.id).status, "done");
	assert.equal(h.sends.length, 2);
});

test("missing/revoked confirming identity waits before session/tool execution", async t => {
	for (const createdBy of [null, "", "   ", "revoked-admin"]) {
		let opened = 0;
		const h = fixture(t, { options: { open: () => { opened++; return { abort() {} }; } } });
		const item = h.create("queued", { createdBy }); h.service.start(); await flush();
		assert.equal(opened, 0);
		assert.equal(h.sends.length, 0);
		assert.equal(h.store.get(item.id).status, "waiting_human");
	}
});

test("an owner-created task runs its window (the work service gate accepts owner, v0.2.183)", async t => {
	// Field bug: a task CREATED BY AN OWNER passed the work tool's gate (work.ts
	// accepts owner) but failed the work service's inline gate (it compared
	// resolveRole === "admin"), so every window parked the task straight back
	// into waiting_human. Resume succeeded in chat, then the next window
	// re-parked it, and the client stayed on "待人工恢复" forever.
	let opened = 0;
	const isOwnerOrAdmin = id => id === "the-owner" || id === "admin";
	const h = fixture(t, {
		options: { isAdmin: isOwnerOrAdmin, open: () => { opened += 1; return { abort() {} }; } },
	});
	const item = h.create("queued", { createdBy: "the-owner" });
	h.service.start(); await flush();
	assert.equal(opened, 1, "an owner-created task opens its window, not parked");
	assert.equal(h.store.get(item.id).status, "done", "it runs to completion instead of waiting_human");
});

test("revocation after a turn forbids the next send and persists human block", async t => {
	const h = fixture(t, { send: h => { h.admin = false; return { reply: "下一轮开始操作" }; } });
	const item = h.create(); h.service.start(); await flush();
	assert.equal(h.sends.length, 1);
	assert.equal(h.store.get(item.id).status, "waiting_human");
	assert.equal(h.learned.length, 0);
});

test("shutdown clears due timers and aborts without dispatching queued work", async t => {
	const h = fixture(t, { options: { maxConcurrent: 1 }, send: () => gate.promise});
	const gate = h.gate(); const item = h.create(); const queued = h.create();
	h.service.start(); await flush();
	const stopping = h.service.stop(); await flush();
	assert.deepEqual(h.aborted, [item.id]);
	assert.equal(h.sends.length, 1);
	gate.resolve({ reply: "[[TASK_DONE]]" }); await stopping; await flush();
	assert.equal(h.store.get(item.id).status, "waiting_human");
	assert.equal(h.store.get(queued.id).status, "queued");
	assert.equal(h.clock.timers.size, 0);
});

test("failed and missing closing delivery acknowledgements surface without undoing work", async t => {
	for (const result of [{ ok: false, error: "offline" }, undefined]) {
		const h = fixture(t, { push: () => result });
		const item = h.create(); h.service.start(); await flush();
		assert.equal(h.store.get(item.id).status, "done");
		assert.equal(h.errors.length, 1);
		assert.match(String(h.errors[0]), /delivery not acknowledged/);
		assert.equal(h.pushes[0].delivery.kind, "work-result");
		assert.ok(h.pushes[0].delivery.occurrenceId.startsWith("work:" + item.id + ":window:"));
	}
});

test("push/cleanup errors cannot undo a persisted terminal outcome", async t => {
	const h = fixture(t, { release: () => { throw new Error("release"); }, push: () => { throw new Error("push"); } });
	const item = h.create(); h.service.start(); await flush();
	assert.equal(h.store.get(item.id).status, "done");
	assert.equal(h.errors.length, 2);
	assert.equal(h.learned.length, 1);
});

test("learning honors BOTH live KB toggles at completion", async t => {
	for (const kb of [{ enabled: false, learn: { enabled: true } }, { enabled: true, learn: { enabled: false } }, { enabled: true, learn: { enabled: true } }]) {
		const h = fixture(t, { options: { canLearn: () => kb.enabled && kb.learn.enabled } });
		const item = h.create(); h.service.start(); await flush();
		assert.equal(h.store.get(item.id).status, "done");
		assert.equal(h.learned.length, kb.enabled && kb.learn.enabled ? 1 : 0);
	}
	const kb = { enabled: true, learn: { enabled: true } };
	const h = fixture(t, { send: () => { kb.learn.enabled = false; return { reply: "[[TASK_DONE]]" }; }, options: { canLearn: () => kb.enabled && kb.learn.enabled } });
	h.create(); h.service.start(); await flush();
	assert.equal(h.learned.length, 0, "read toggles after execution, not at startup");
});

test("learning excludes raw answers/origin evidence and reuses sensitive-notebook backstop", t => {
	const h = fixture(t);
	const item = h.create();
	const input = buildWorkLearning({ ...item, conditions: "勿重复付款", progress: "已核查", lessons: JSON.stringify(["先检查结果"]), answer: "password=RAW", origin_note: "token=RAW" }, "完成");
	assert.match(input.content, /勿重复付款/);
	assert.match(input.content, /先检查结果/);
	assert.match(input.content, /已核查/);
	assert.doesNotMatch(input.content, /RAW/);
	for (const field of ["title", "goal", "conditions", "progress"]) {
		assert.equal(buildWorkLearning({ ...item, [field]: "密码是 do-not-copy" }, "完成"), undefined, field);
	}
	assert.equal(buildWorkLearning({ ...item, lessons: JSON.stringify(["token=do-not-copy"]) }, "完成"), undefined);
	assert.equal(buildWorkLearning(item, "password: do-not-copy"), undefined);
});

test("no dispatch before start; stop clears the sole future due timer", async t => {
	const h = fixture(t); const item = h.create();
	assert.equal(h.service.fireItem(item.id), false);
	await flush(); assert.equal(h.sends.length, 0);
	h.service.start(); await flush();
	assert.equal(h.store.get(item.id).status, "done");
	const future = h.create("scheduled");
	h.db.prepare("UPDATE work_items SET next_check_at = ? WHERE id = ?").run(h.clock.now() + 2 * 3_600_000, future.id);
	await flush();
	assert.equal(h.clock.timers.size, 1);
	await h.service.stop();
	assert.equal(h.clock.timers.size, 0);
	await h.clock.advance(3 * 3_600_000);
	assert.equal(h.sends.length, 1);
	assert.equal(h.store.get(future.id).status, "scheduled");
});

test("cleanup also retains the window lock until release settles", async t => {
	const h = fixture(t, { options: { maxConcurrent: 1 }, release: h => h.released.length === 1 ? gate.promise : undefined});
	const gate = h.gate(); const first = h.create(); const second = h.create();
	h.service.start(); await flush();
	assert.equal(h.store.get(first.id).status, "done");
	assert.equal(h.store.get(second.id).status, "queued");
	assert.equal(h.sends.length, 1);
	gate.resolve(); await flush();
	assert.equal(h.sends.length, 2);
	assert.equal(h.store.get(second.id).status, "done");
});

test("routine cadence: prefix carries the last check + warning; streak accumulates; push suggests a scheduled task", async t => {
	const h = fixture(t, { send: h => h.sends.length === 1
		? { reply: "对账批次 16:00 生成，今日无异常\n[[NEXT_CHECK]]: 明天16:00 | 每日巡检" }
		: { reply: "无异常\n[[TASK_DONE]]" } });
	const item = h.create("scheduled");
	// Seed: this window wakes from a follow-up the model declared for yesterday
	// 16:00 — already the 2nd consecutive same-daily-slot pick.
	const dueAt = new Date("2026-10-01T16:00:00").getTime();
	h.db.prepare("UPDATE work_items SET next_check_at = ?, next_check_reason = ?, fixed_streak = 2 WHERE id = ?")
		.run(dueAt, "每日巡检", item.id);
	h.service.start(); await flush();
	assert.equal(h.sends.length, 0, "not due until 16:00");
	await h.clock.advance(6 * 3_600_000);
	assert.equal(h.sends.length, 1);
	assert.match(h.sends[0].message, /【上次跟进】.*16:00.*（每日巡检）/);
	assert.match(h.sends[0].message, /【节奏提示】/);
	assert.match(h.sends[0].message, /连续 2 次/);
	const row = h.store.get(item.id);
	assert.equal(row.status, "scheduled");
	assert.equal(row.fixed_streak, 3, "same slot tomorrow → streak 3");
	assert.equal(row.next_check_reason, "每日巡检");
	assert.match(h.pushes[0].text, /连续 3 次/);
	assert.match(h.pushes[0].text, /定时任务/);
});

test("a different follow-up slot resets the streak; no conversion suggestion pushed", async t => {
	const h = fixture(t, { send: h => h.sends.length === 1
		? { reply: "批次提前了\n[[NEXT_CHECK]]: 2小时 | 等新批次" }
		: { reply: "[[TASK_DONE]]" } });
	const item = h.create("scheduled");
	h.db.prepare("UPDATE work_items SET next_check_at = ?, fixed_streak = 3 WHERE id = ?").run(h.clock.now(), item.id);
	h.service.start(); await flush();
	const row = h.store.get(item.id);
	assert.equal(row.status, "scheduled");
	assert.equal(row.fixed_streak, 0, "a 2h gap is not a daily slot");
	assert.equal(row.next_check_reason, "等新批次");
	assert.doesNotMatch(h.pushes[0].text, /定时任务/);
});

test("an invalid NEXT_CHECK soft-falls-back to the default re-check instead of killing the chain", async t => {
	// Field 2026-10-03: an unparseable/past declared time used to pause the item
	// with no next time at all — the chain died on a format slip. Now it must
	// stay scheduled on the default 1h re-check, with the raw slip surfaced.
	const h = fixture(t, { send: () => ({ reply: "进展正常\n[[NEXT_CHECK]]: 嘎嘎 09:00!! | 批次后检查" }) });
	const item = h.create("scheduled");
	h.db.prepare("UPDATE work_items SET next_check_at = ? WHERE id = ?").run(h.clock.now(), item.id);
	h.service.start(); await h.service.whenIdle();
	const row = h.store.get(item.id);
	assert.equal(row.status, "scheduled", "chain stays alive, no waiting_human");
	assert.ok(row.next_check_at !== null && row.next_check_at >= h.clock.now() + 55 * 60_000, "default ~1h re-check");
	assert.match(row.next_check_reason, /无法解析/);
	assert.match(row.next_check_reason, /嘎嘎/);
	assert.match(h.pushes[0].text, /顺延/);
});

test("an empty NEXT_CHECK (「空」 branch) still soft-falls-back +1h", async t => {
	const h = fixture(t, { send: () => ({ reply: "[[NEXT_CHECK]] | 只写了原因" }) });
	const item = h.create(); h.service.start(); await flush();
	const row = h.store.get(item.id);
	assert.equal(row.status, "scheduled");
	assert.match(row.next_check_reason, /无法解析/);
	assert.ok(row.next_check_at !== null && row.next_check_at >= h.clock.now() + 55 * 60_000);
	assert.equal(row.fallback_streak, 1);
});

test("an EXPIRED declared slot runs once immediately (2026-11-30 ruling), not an hour later", async t => {
	let calls = 0;
	const replies = [
		"完成今日部分\n[[NEXT_CHECK]]: 2020-01-01 09:00 | 早该查的",
		"补跑完成\n[[NEXT_CHECK]]: 30m | 已回到正常节奏",
	];
	const h = fixture(t, { send: () => ({ reply: replies[Math.min(calls++, replies.length - 1)] }) });
	const item = h.create(); h.service.start(); await flush();
	// The immediate schedule is LIVE: a second window ran WITHOUT any clock
	// advance — the only way it could fire is the "run now" re-check.
	assert.ok(h.sends.length >= 2, "the immediate re-run window actually fired");
	assert.match(h.pushes[0].text, /已过期，立即补跑一次/, "first push states the immediate re-run");
	assert.match(h.pushes[0].text, /早该查的/);
	const row = h.store.get(item.id);
	// The second window declared a valid 30m from the SAME clock instant —
	// proving no hour-long penalty ever applied to the expired declaration.
	assert.equal(row.status, "scheduled");
	assert.equal(row.next_check_at, h.clock.now() + 30 * 60_000);
	assert.match(row.next_check_reason, /已回到正常节奏/);
	assert.equal(row.fallback_streak, 0, "a usable declaration resets the meter");
});

test("three consecutive EXPIRED declarations escalate with kind-specific copy", async t => {
	const h = fixture(t, { send: () => ({ reply: "进展\n[[NEXT_CHECK]]: 2020-01-01 09:00 | 卡住" }) });
	const item = h.create(); h.service.start();
	for (let i = 0; i < 60 && h.store.get(item.id).status !== "waiting_human"; i++) await flush();
	const row = h.store.get(item.id);
	assert.equal(row.status, "waiting_human", "meter still pauses a looping model");
	assert.match(row.question, /都已过期/);
	assert.match(row.question, /2020-01-01 09:00/);
});

test("a TOO-NEAR declaration schedules at the 5-minute floor, healthy meter", async t => {
	const h = fixture(t, { send: () => ({ reply: "进展正常\n[[NEXT_CHECK]]: 3分钟 | 批次间隔" }) });
	const item = h.create("scheduled");
	h.db.prepare("UPDATE work_items SET next_check_at = ? WHERE id = ?").run(h.clock.now(), item.id);
	h.service.start(); await flush();
	const row = h.store.get(item.id);
	assert.equal(row.status, "scheduled");
	assert.ok(row.next_check_at !== null && row.next_check_at === h.clock.now() + 5 * 60_000, "floor schedule, not +1h");
	assert.match(row.next_check_reason, /低于最短跟进间隔/);
	assert.match(row.next_check_reason, /5 分钟/);
	assert.doesNotMatch(row.next_check_reason, /15 分钟/);
	assert.equal(row.fallback_streak, 0, "a clamped-but-working cadence is not a failure");
	assert.match(h.pushes[0].text, /最短间隔/);
});

test("three consecutive unusable NEXT_CHECKs escalate to a human; valid schedule and resume reset the meter", async t => {
	let bad = 0;
	const h = fixture(t, { send: () => ++bad <= 3
		? { reply: "[[NEXT_CHECK]]: 嘎嘎 | 等批次" }
		: { reply: "这轮有进展\n[[NEXT_CHECK]]: 2小时 | 等新批次" } });
	const item = h.create(); h.service.start(); await flush();
	let row = h.store.get(item.id);
	assert.equal(row.status, "scheduled");
	assert.equal(row.fallback_streak, 1, "first soft fallback recorded");

	// One advance runs the chained re-checks (w2 at +1h, w3 at +2h): both
	// unusable. Third one escalates instead of looping hourly forever.
	await h.clock.advance(2 * 3_600_000); await flush();
	row = h.store.get(item.id);
	assert.equal(row.status, "waiting_human");
	assert.match(row.question, /连续 3 次/);
	assert.match(row.question, /嘎嘎/);

	// Manual resume resets the meter; a valid schedule keeps it at zero.
	h.store.resume(item.id, "直接开始对账"); await flush();
	assert.equal(h.store.get(item.id).fallback_streak, 0, "resume clears the meter");
	row = h.store.get(item.id);
	assert.equal(row.status, "scheduled");
	assert.equal(row.fallback_streak, 0, "valid NEXT_CHECK keeps the meter at zero");
	assert.match(row.next_check_reason, /等新批次/);
});

test("admin update-reschedule (setSchedule) resets the fallback meter — the escalation's own suggested path", async t => {
	const h = fixture(t, { send: () => ({ reply: "[[NEXT_CHECK]]: 嘎嘎 | 等批次" }) });
	const item = h.create(); h.service.start(); await flush();
	await h.clock.advance(2 * 3_600_000); await flush(); // w2 → fb 2
	// One advance runs the chained re-checks (w2 at +1h, w3 at +2h): all three
	// unusable → third one escalates to waiting_human.
	await h.clock.advance(2 * 3_600_000); await flush();
	let row = h.store.get(item.id);
	assert.equal(row.status, "waiting_human");
	assert.match(row.question, /连续 3 次/);
	// Admin intervenes via update nextCheck (setSchedule) → meter must reset,
	// else one more slip escalates instantly at "4 ≥ 3".
	h.store.setSchedule(item.id, h.clock.now() + 3_600_000, "管理员指定时间");
	row = h.store.get(item.id);
	assert.equal(row.status, "scheduled");
	assert.equal(row.fallback_streak, 0, "setSchedule clears the meter");
});

test("waiting_human items are re-reminded every 24h instead of dying silently", async t => {
	const h = fixture(t, { send: () => {
		if (h.sends.length === 1) throw new Error("boom");
		return { reply: "已完成\n[[TASK_DONE]]" };
	} });
	const item = h.create(); h.service.start(); await flush();
	assert.equal(h.store.get(item.id).status, "waiting_human");
	// store writes stamp real Date.now(); pin AFTER the transition so the
	// reminder deadline (updated_at + 24h) is reachable via advance().
	h.db.prepare("UPDATE work_items SET updated_at = ? WHERE id = ?").run(h.clock.now(), item.id);
	// The wake timer was armed against the pre-pin (real) updated_at; restart
	// the service so it re-arms on the pinned deadline (test-only skew: in
	// production updated_at and the clock are both real time).
	await h.service.stop(); h.service.start(); await flush();
	assert.equal(h.pushes.length, 1, "the entry push");
	// A reminder wake timer EXISTS even though nothing is scheduled.
	assert.ok(h.clock.timers.size >= 1, "all-waiting_human board still has a timer");
	assert.equal(h.store.get(item.id).remind_count, 0);

	await h.clock.advance(23 * 3_600_000); await flush();
	assert.equal(h.pushes.length, 1, "no reminder before 24h");
	await h.clock.advance(1 * 3_600_000); await flush();
	assert.equal(h.pushes.length, 2, "first reminder at 24h");
	assert.match(h.pushes[1].text, /仍在等待人工/);
	assert.match(h.pushes[1].text, /已等待约 1 天/);
	assert.match(h.pushes[1].text, /执行出错/);
	assert.equal(h.store.get(item.id).remind_count, 1);

	await h.clock.advance(24 * 3_600_000); await flush();
	assert.equal(h.pushes.length, 3, "second reminder at 48h");
	assert.match(h.pushes[2].text, /已等待约 2 天/);

	// Resume detaches from the reminder loop.
	h.store.resume(item.id, "继续");
	await flush();
	await h.clock.advance(72 * 3_600_000); await flush();
	assert.equal(h.pushes.filter(p => /仍在等待人工/.test(p.text)).length, 2, "no reminders after resume");
	assert.equal(h.store.get(item.id).status, "done", "resumed window completed");
});

test("reminder staleness guard: inbound reply after the pause keeps the sweep quiet (field 2026-10-06)", async t => {
	// Fixture: lastInboundAt reports activity in the origin conversation AFTER the
	// pause — the human already answered (the resume path may have failed or the
	// answer is being processed); the sweep must NOT nag about the answered question.
	let inbound = null;
	const h = fixture(t, {
		send: () => ({ reply: "需要验证码\n[[NEED_HUMAN]]: 请提供验证码" }),
		lastInboundAt: (cid, sinceTs) => inbound,
	});
	const item = h.create(); h.service.start(); await flush();
	assert.equal(h.store.get(item.id).status, "waiting_human");
	h.db.prepare("UPDATE work_items SET updated_at = ? WHERE id = ?").run(h.clock.now(), item.id);
	await h.service.stop(); h.service.start(); await flush();
	assert.equal(h.pushes.length, 1, "the entry push");

	// Human replied in the group AFTER the pause → the FIRST reminder cycle is
	// suppressed (the answer landed; the resume path owns the follow-up).
	inbound = h.clock.now() + 1000;
	await h.clock.advance(30 * 3_600_000); await flush();
	assert.equal(h.pushes.length, 1, "answered question does not nag on the next cycle");
	assert.ok(h.errors.some((e) => String(e).includes("reminder suppressed")), "skip is surfaced via onError");
	assert.equal(h.store.get(item.id).remind_count, 1, "suppressed attempt still counts");

	// Watermark advanced with the suppression: a chatty group does NOT mute the
	// item forever — with no NEW inbound since the suppressed cycle, the next
	// cycle reminds again (silence = death is the failure mode this sweep exists for).
	await h.clock.advance(30 * 3_600_000); await flush();
	assert.equal(h.pushes.length, 2, "reminders resume when no NEW inbound since the watermark");
	assert.match(h.pushes[1].text, /仍在等待人工/);
});

test("third-plus reminders escalate the copy toward cancel-or-resume; admin-paused items are reminded too", async t => {
	const h = fixture(t, {});
	const item = h.create();
	h.store.pause(item.id, "管理员主动暂停");
	h.db.prepare("UPDATE work_items SET updated_at = ? WHERE id = ?").run(h.clock.now(), item.id);
	h.service.start(); await flush();
	// Fast-forward four reminder cycles.
	for (let i = 0; i < 4; i++) { await h.clock.advance(24 * 3_600_000); await flush(); }
	const reminders = h.pushes.filter(p => /仍在等待人工/.test(p.text));
	assert.equal(reminders.length, 4, "admin-paused items are reminded on the same cadence");
	assert.doesNotMatch(reminders[0].text, /第 \d+ 次提醒/);
	assert.match(reminders[3].text, /第 4 次提醒/);
	assert.match(reminders[3].text, /回复取消/);
});

test("re-entering waiting_human starts a fresh reminder episode (setSchedule path)", async t => {
	// Interval > 24h: a stale last_remind_at would push an expired reminder
	// instantly after the fresh NEED_HUMAN push (review-reproduced).
	const h = fixture(t, { send: () => ({ reply: "还缺数据\n[[NEED_HUMAN]]: 等财务给数字" }) });
	const item = h.create(); h.service.start(); await flush();
	const afterStall = h.store.get(item.id);
	assert.equal(afterStall.status, "waiting_human");
	// Age the stall, take one reminder, then admin reschedules 8 days out.
	h.db.prepare("UPDATE work_items SET updated_at = ? WHERE id = ?").run(h.clock.now() - 24 * 3_600_000, item.id);
	await h.service.stop(); h.service.start(); await flush();
	assert.equal(h.pushes.filter(p => /仍在等待人工/.test(p.text)).length, 1);
	h.store.setSchedule(item.id, h.clock.now() + 192 * 3_600_000, "8 天后复查");
	const rescheduled = h.store.get(item.id);
	assert.equal(rescheduled.remind_count, 0, "setSchedule clears the meter");
	assert.equal(rescheduled.last_remind_at, null);

	// New window stalls again -> fresh episode (setStatus cleared the meters).
	await h.clock.advance(192 * 3_600_000); await flush();
	assert.equal(h.store.get(item.id).status, "waiting_human");
	// Store writes stamp real Date.now() (ahead of the fake clock), so align
	// the fresh entry to the fake clock before observing the cadence.
	h.db.prepare("UPDATE work_items SET updated_at = ?, last_remind_at = NULL, remind_count = 0 WHERE id = ?").run(h.clock.now(), item.id);
	await h.service.stop(); h.service.start(); await flush();
	await h.clock.advance(23 * 3_600_000); await flush();
	const before = h.pushes.filter(p => /仍在等待人工/.test(p.text)).length;
	await h.clock.advance(1 * 3_600_000); await flush();
	const after = h.pushes.filter(p => /仍在等待人工/.test(p.text)).length;
	assert.equal(after - before, 1, "fresh episode: first reminder exactly 24h after re-entry");
	assert.doesNotMatch(h.pushes.at(-1).text, /第 \d+ 次提醒/, "copy does not escalate on a fresh episode");
});

test("reminder cadence follows the task's own rhythm (high-frequency task is not left silent for a day)", async t => {
	// Window 1 declares a 2h rhythm and keeps scheduling; window 3 stalls.
	let stalled = false;
	const h = fixture(t, { send: h => {
		if (stalled) return { reply: "卡住了\n[[NEED_HUMAN]]: 等数据源恢复" };
		return h.sends.length === 1
			? { reply: "首查完成\n[[NEXT_CHECK]]: 2小时 | 下一批数据" }
			: { reply: "进展\n[[NEXT_CHECK]]: 2小时 | 继续" };
	} });
	const item = h.create(); h.service.start(); await flush();
	// Ride one 2h cycle so the cadence is recorded, then stall.
	await h.clock.advance(2 * 3_600_000); await flush();
	stalled = true;
	await h.clock.advance(2 * 3_600_000); await flush();
	const row = h.store.get(item.id);
	assert.equal(row.status, "waiting_human");
	assert.ok(row.cadence_ms !== null && row.cadence_ms > 1.5 * 3_600_000 && row.cadence_ms <= 2 * 3_600_000, `EMA cadence ~2h, got ${row.cadence_ms}`);
	// Pin the stall entry to the fake clock (setStatus stamps real Date.now())
	// and re-arm, so the reminder deadline is reachable via advance().
	h.db.prepare("UPDATE work_items SET updated_at = ? WHERE id = ?").run(h.clock.now(), item.id);
	await h.service.stop(); h.service.start(); await flush();
	// First reminder after ~2h, NOT 24h.
	await h.clock.advance(1 * 3_600_000); await flush();
	assert.equal(h.pushes.filter(p => /仍在等待人工/.test(p.text)).length, 0, "no reminder before one rhythm interval");
	await h.clock.advance(1 * 3_600_000); await flush();
	const reminders = h.pushes.filter(p => /仍在等待人工/.test(p.text));
	assert.equal(reminders.length, 1, "first reminder at the task's own 2h rhythm");
	assert.match(reminders[0].text, /原节奏约每 2 小时一次/);
	assert.match(reminders[0].text, /观察点都在错过/);
	// EMA damping: a single outlier declaration does not collapse the rhythm.
});

test("cadence floor: a 30-minute rhythm task gets 30-minute reminders; EMA damps outliers", async t => {
	let stall = false;
	// Explicit 30-minute window budget: this test is about the REMINDER/EMA
	// rhythm, not the default window length.
	const h = fixture(t, { options: { budget: { maxTurns: 0, maxMinutes: 30 } }, send: h => {
		if (stall) return { reply: "卡\n[[NEED_HUMAN]]: 等权限" };
		return { reply: "进展\n[[NEXT_CHECK]]: 30分钟 | 快节奏" };
	} });
	const item = h.create(); h.service.start(); await flush();
	// Two 30min cycles → EMA converges to exactly 30min.
	for (let i = 0; i < 2; i++) { await h.clock.advance(30 * 60_000); await flush(); }
	stall = true;
	await h.clock.advance(30 * 60_000); await flush();
	assert.equal(h.store.get(item.id).status, "waiting_human");
	assert.equal(h.store.get(item.id).cadence_ms, 30 * 60_000, "EMA converged on the 30min rhythm");
	// Pin the stall entry to the fake clock (setStatus stamps real time) + re-arm.
	h.db.prepare("UPDATE work_items SET updated_at = ? WHERE id = ?").run(h.clock.now(), item.id);
	await h.service.stop(); h.service.start(); await flush();
	await h.clock.advance(29 * 60_000); await flush();
	assert.equal(h.pushes.filter(p => /仍在等待人工/.test(p.text)).length, 0, "no reminder before one 30min interval");
	await h.clock.advance(1 * 60_000); await flush();
	assert.ok(h.pushes.filter(p => /仍在等待人工/.test(p.text)).length >= 1, "reminder at the task's own 30min rhythm");

	// EMA damping is a property of the store: one 25h outlier moves a 30min
	// rhythm to only ~8.5h, not 25h.
	h.store.setCadence(item.id, 25 * 3_600_000);
	const damped = h.store.get(item.id).cadence_ms;
	assert.ok(damped > 4 * 3_600_000 && damped < 12 * 3_600_000, `one outlier damped, got ${damped}`);
});

test("sub-floor cadence clamps to the 30min reminder floor", async t => {
	let stall = false;
	const h = fixture(t, { send: h => {
		if (stall) return { reply: "卡\n[[NEED_HUMAN]]: 等资源" };
		return { reply: "进展\n[[NEXT_CHECK]]: 16分钟 | 极快节奏" };
	} });
	const item = h.create(); h.service.start(); await flush();
	for (let i = 0; i < 2; i++) { await h.clock.advance(16 * 60_000); await flush(); }
	stall = true;
	await h.clock.advance(16 * 60_000); await flush();
	// EMA of all-16min declarations is below the 30min floor → clamped.
	const cadence = h.store.get(item.id).cadence_ms;
	assert.ok(cadence !== null && cadence < 30 * 60_000, `sub-floor cadence kept raw (${cadence})`);
	h.db.prepare("UPDATE work_items SET updated_at = ? WHERE id = ?").run(h.clock.now(), item.id);
	await h.service.stop(); h.service.start(); await flush();
	await h.clock.advance(29 * 60_000); await flush();
	assert.equal(h.pushes.filter(p => /仍在等待人工/.test(p.text)).length, 0, "floor holds: no reminder before 30min");
	await h.clock.advance(1 * 60_000); await flush();
	assert.ok(h.pushes.filter(p => /仍在等待人工/.test(p.text)).length >= 1, "reminder at the 30min floor");
});

test("a pause landing during release suppresses the stale scheduled push (L4)", async t => {
	// The runner decides scheduled; while release() is still awaited, an admin
	// pause flips the row to waiting_human. The post-finally capture must see it
	// (fresh.status !== outcome) and skip the stale "下次跟进 X" push entirely.
	let pausedDuringRelease = false;
	const h = fixture(t, {
		send: () => ({ reply: "阶段成果\n[[NEXT_CHECK]]: 30m | 等批次" }),
		release: async h => {
			if (!pausedDuringRelease) {
				pausedDuringRelease = true;
				h.store.pause(h.store.list()[0].id, "管理员先停一下");
				await flush();
			}
		},
	});
	const item = h.create();
	h.service.start(); await flush();
	assert.ok(h.pushes.every(p => !/下次跟进/.test(p.text)), "no stale scheduled push after a concurrent pause");
	assert.equal(h.store.get(item.id).status, "waiting_human");
	assert.match(h.store.get(item.id).question, /管理员先停一下/);
});

test("a late-firing scheduled window tells the model it is catching up (delay awareness)", async t => {
	const h = fixture(t, { send: h => ({ reply: "查过了，无新异常\n[[TASK_DONE]]" }) });
	const item = h.create("scheduled");
	// Originally due 3h ago; the app was offline.
	h.db.prepare("UPDATE work_items SET next_check_at = ?, next_check_reason = ? WHERE id = ?")
		.run(h.clock.now() - 3 * 3_600_000, "下午观察点", item.id);
	h.service.start(); await flush();
	assert.match(h.sends[0].message, /【延迟说明】/);
	assert.match(h.sends[0].message, /晚了约 3 小时/);
	assert.match(h.sends[0].message, /下午观察点/);
	// On-time windows carry no delay note.
	const h2 = fixture(t, { send: () => ({ reply: "ok\n[[TASK_DONE]]" }) });
	const item2 = h2.create("scheduled");
	h2.db.prepare("UPDATE work_items SET next_check_at = ? WHERE id = ?").run(h2.clock.now(), item2.id);
	h2.service.start(); await h2.service.whenIdle();
	assert.doesNotMatch(h2.sends[0].message, /【延迟说明】/);
});

test("an admin update-nextCheck landing during release wins over the run's stale schedule metadata (Copilot fast-follow)", async t => {
	let updatedDuringRelease = false;
	const h = fixture(t, {
		send: () => ({ reply: "阶段成果\n[[NEXT_CHECK]]: 30m | 等批次" }),
		release: async h => {
			if (!updatedDuringRelease) {
				updatedDuringRelease = true;
				const row = h.store.list()[0];
				h.store.setSchedule(row.id, h.clock.now() + 2 * 3_600_000, "管理员改期到两小时后");
				await flush();
			}
		},
	});
	const item = h.create();
	h.service.start(); await flush();
	await h.service.whenIdle(); await flush();
	const push = h.pushes.find(p => /下次跟进/.test(p.text));
	assert.ok(push, "scheduled push still lands (row stays scheduled)");
	assert.match(push.text, /管理员改期到两小时后/, "push announces the admin's new schedule, not the run's local one");
	assert.doesNotMatch(push.text, /30 分钟|等批次/);
});

test("transient send failure is absorbed by quiet backoff retries — no execution-error pause", async t => {
	let calls = 0;
	const h = fixture(t, { send: () => {
		calls += 1;
		if (calls === 1) return { deterministic: true, reply: "很抱歉，刚才没有产出" };
		if (calls === 2) return { error: "Connection error." };
		return { reply: "核对全部完成\n[[TASK_DONE]]" };
	} });
	const item = h.create();
	h.service.start(); await flush();
	// L1 (review 2026-10-08): the backoff is REALLY waiting — a pending timer
	// at ~+60s must exist before the clock advances.
	assert.ok([...h.clock.timers.values()].some(timer => {
		const due = timer.at - h.clock.time;
		return due > 55_000 && due <= 60_000;
	}), "first backoff timer armed at ~60s");
	await h.clock.advance(10 * 60_000); await flush();
	assert.equal(h.store.get(item.id).status, "done", "item completes after retries absorb the blip");
	assert.equal(calls, 3, "2 quiet retries + the successful attempt");
	assert.ok(!h.pushes.some(p => /执行出错/.test(p.text)), "no execution-error surface for an absorbed blip");
});

test("persistent send failure escalates to the execution-error pause after graded retries", async t => {
	const h = fixture(t, { send: () => ({ deterministic: true, reply: "很抱歉，刚才没有产出" }) });
	const item = h.create();
	h.service.start(); await flush();
	await h.clock.advance(10 * 60_000); await flush();
	await flush();
	assert.equal(h.store.get(item.id).status, "waiting_human");
	assert.ok(h.pushes.some(p => /执行出错/.test(p.text)), "honest error pause after retries exhausted");
	assert.ok(h.errors.length >= 1, "onError recorded for observability");
});

test("a stop landing during backoff does not fire another send (review H1)", async t => {
	let calls = 0;
	const h = fixture(t, { send: () => { calls += 1; return { error: "Connection error." }; } });
	const item = h.create();
	h.service.start(); await flush();
	assert.equal(calls, 1, "first attempt made, now inside backoff");
	const stopped = h.service.stop();
	await h.clock.advance(10 * 60_000); await flush();
	await stopped;
	assert.equal(calls, 1, "no resend after a stop landing during the backoff");
	assert.equal(h.store.get(item.id).status, "waiting_human");
});

// ── unlimited-turn windows (user ruling 2026-10-13: 自主任务默认不限轮数) ──
// The default budget (maxTurns 0) must NOT bound a window by turn count: the
// 90-minute wall clock is the real limit, and a hard cap made long-running items
// stall mid-work. These pin the loop contract through the REAL WorkService.

test("default budget (fixture passes none) keeps working past 25 turns and reaches DONE", async t => {
	// budget undefined → DEFAULT_WINDOW_BUDGET { maxTurns: 0, maxMinutes: 90 }.
	// The model only finishes on turn 26: any turn cap below that would pause it.
	const h = fixture(t, { options: { budget: undefined }, send: h => h.sends.length < 26 ? { reply: "推进中" } : { reply: "全部完成\n[[TASK_DONE]]" } });
	const item = h.create();
	h.service.start(); await flush();
	assert.equal(h.sends.length, 26, "no turn ceiling stopped the window at 15/20/25");
	assert.equal(h.store.get(item.id).status, "done");
	assert.match(h.sends.at(-1).message, /本窗口不限轮数（时长上限 90 分钟）/);
	assert.doesNotMatch(h.sends[0].message, /本窗口最多 \d+ 轮/);
});

test("explicit maxTurns 0 also means unlimited (0 is a ruling, not a falsy bug)", async t => {
	const h = fixture(t, { options: { budget: { maxTurns: 0, maxMinutes: 30 } }, send: h => h.sends.length < 26 ? { reply: "推进中" } : { reply: "完成\n[[TASK_DONE]]" } });
	h.create();
	h.service.start(); await flush();
	assert.equal(h.sends.length, 26);
	assert.equal(h.store.get(h.store.list()[0].id).status, "done");
});

test("the wall-clock cap now defers on the task's own rhythm (2026-12-06 ruling)", async t => {
	// The cap is no longer an admin block: the window closes scheduled on the
	// task's rhythm and re-fires without a human. Each send advances the FAKE
	// clock so the loop's time check trips without spinning in microtasks.
	const h = fixture(t, { options: { budget: { maxTurns: 0, maxMinutes: 30 } }, send: h2 => { h2.clock.time += 6 * 60_000; return { reply: "持续推进，尚未完成" }; } });
	const item = h.create();
	h.service.start(); await flush();
	assert.ok(h.sends.length >= 5, "several turns ran inside the window");
	const row = h.store.get(item.id);
	assert.equal(row.status, "scheduled", "the time cap defers, it does not pause");
	assert.equal(row.question, null);
	assert.ok(row.next_check_at !== null && row.next_check_at > h.clock.time, "a follow-up window is armed");
	// Revival WITHOUT a user message: the deferred window re-fires on rhythm.
	const sendsBefore = h.sends.length;
	await h.clock.advance(60 * 60_000 + 60_000); await flush();
	assert.ok(h.sends.length > sendsBefore, "the deferred window re-fired itself — no human needed");
});

test("the FIRST hard timeout defers on rhythm; the retired streak meter stays untouched", async t => {
	const h = fixture(t, { options: { budget: { maxTurns: 0, maxMinutes: 30 } }, send: h2 => { h2.clock.time += 6 * 60_000; return { reply: "持续推进，尚未完成" }; } });
	const item = h.create();
	h.service.start(); await flush();
	const row = h.store.get(item.id);
	assert.equal(row.status, "scheduled", "the first cap stop defers");
	assert.equal(row.timeout_streak, 0, "the old defer meter stays retired — nothing writes it");
	assert.ok(row.next_check_at !== null, "a follow-up window is armed");
	assert.equal(row.question, null);
	assert.doesNotMatch(row.next_check_reason ?? "", /调大|maxMinutes/, "the copy must not chase the resize knob (field: 90→480→720 made it worse)");
	const before = h.sends.length;
	await h.clock.advance(2 * 3_600_000); await flush();
	assert.ok(h.sends.length > before, "the chain re-fires on rhythm, no human required");
});

test("a stale timeout_streak in the row is inert: model-declared closes are unaffected (the defer meter is retired)", async t => {
	// The consecutive-timeout breaker is gone with the auto-defer (design §8.2),
	// so windows no longer maintain timeout_streak. A stale value left by an old
	// binary must be inert — a normal model-declared close still works, and the
	// service does not touch the column either way.
	const nextCheck = fixture(t, {
		options: { budget: { maxTurns: 0, maxMinutes: 30 } },
		send: () => ({ reply: "扫描完成，已落盘；处理阶段下次继续\n[[NEXT_CHECK]]: 2 小时后" }),
	});
	const n = nextCheck.create();
	nextCheck.db.prepare("UPDATE work_items SET timeout_streak = 1 WHERE id = ?").run(n.id);
	nextCheck.service.start(); await flush();
	let row = nextCheck.store.get(n.id);
	assert.equal(row.status, "scheduled", "the model-declared NEXT_CHECK closes the window normally");
	assert.equal(row.timeout_streak, 1, "the retired meter is neither read nor written");

	const done = fixture(t, { options: { budget: { maxTurns: 0, maxMinutes: 30 } } }); // default send → DONE
	const d = done.create();
	done.db.prepare("UPDATE work_items SET timeout_streak = 1 WHERE id = ?").run(d.id);
	done.service.start(); await flush();
	row = done.store.get(d.id);
	assert.equal(row.status, "done");
	assert.equal(row.timeout_streak, 1, "still inert on a DONE close");
});

test("the CATCH timeout exit also stops for the admin (production's most common path)", async t => {
	// Deadline fires while send is in flight → the real engine aborts and returns
	// { error } → WorkService throws → the catch block. The send trips the clock
	// past the cap AND throws exactly once, reproducing the real ordering.
	const h = fixture(t, {
		options: { budget: { maxTurns: 0, maxMinutes: 30 } },
		send: h2 => {
			if (h2.sends.length === 1) {
				// The deadline timer fires first (it sets active.stopReason), and only
				// then the in-flight send fails — THROW, not { error }: an error-result
				// enters the silent-retry chain (60s backoff on the fake clock).
				const deadline = SENTINEL_DEADLINE(h2);
				h2.clock.time = deadline;
				for (const [id, timer] of [...h2.clock.timers]) {
					if (timer.at <= h2.clock.time) { h2.clock.timers.delete(id); timer.fn(); }
				}
				throw new Error("Completion aborted");
			}
			return { reply: "本轮收尾\n[[NEED_HUMAN]]: 供后续窗口用" };
		},
	});
	const item = h.create();
	h.service.start(); await flush();
	const row = h.store.get(item.id);
	assert.equal(row.status, "scheduled", "a caught timeout also defers on rhythm");
	assert.ok(row.next_check_at !== null, "the catch path arms the follow-up too");
	assert.equal(row.question, null);
	assert.deepEqual(h.errors, [], "a budget stop is not an execution error — no onError noise");
});

test("a per-item maxMinutes overrides the service default for THAT window", async t => {
	// The breaker tells the admin to raise maxMinutes — so the knob must actually
	// change the cap (subagent review P1-1). Service default is 30; the item says
	// 90, so the window must survive turns that push elapsed past 30 minutes and
	// only trip at 90 (with 40-minute turns: 40 → 80 pass, 120 trips).
	const h = fixture(t, { options: { budget: { maxTurns: 0, maxMinutes: 30 } }, send: h2 => { h2.clock.time += 40 * 60_000; return { reply: "继续推进" }; } });
	const item = h.create();
	h.store.setMaxMinutes(item.id, 90);
	assert.equal(h.store.get(item.id).max_minutes, 90);
	h.service.start(); await flush();
	assert.ok(h.sends.length >= 2, `must survive past the 30-minute service default (sends=${h.sends.length})`);
	const row = h.store.get(item.id);
	assert.equal(row.status, "scheduled", "it defers — but only after the 90-minute per-item cap, not 30");
	assert.match(row.next_check_reason ?? "", /时间上限（90 分钟）/, "the defer reason names the cap that ACTUALLY tripped");
});

test("unlimited turns: a cancel and a need-human pause still win immediately", async t => {
	// A pause must not need the turn counter to trip, and a cancelled item stays
	// silent (no push) even when the window would otherwise keep looping.
	const paused = fixture(t, { options: { budget: { maxTurns: 0, maxMinutes: 30 } }, send: () => ({ reply: "卡住了\n[[NEED_HUMAN]]: 等第三方接口恢复" }) });
	const p = paused.create();
	paused.service.start(); await flush();
	assert.equal(paused.sends.length, 1, "no extra turns after the marker");
	assert.equal(paused.store.get(p.id).status, "waiting_human");
	assert.match(paused.store.get(p.id).question, /等第三方接口恢复/);

	const cancelled = fixture(t, { options: { budget: { maxTurns: 0, maxMinutes: 30 } }, send: h => h.sends.length === 1 ? gate.promise : { reply: "[[TASK_DONE]]" } });
	const gate = cancelled.gate();
	const c = cancelled.create();
	cancelled.service.start(); await flush();
	cancelled.store.cancel(c.id); await flush();
	assert.deepEqual(cancelled.aborted, [c.id]);
	assert.equal(cancelled.pushes.length, 0, "a cancelled item pushes nothing");
	gate.resolve({ reply: "推进中" }); await flush();
	assert.equal(cancelled.store.get(c.id).status, "cancelled");
	assert.equal(cancelled.sends.length, 1, "the cancel stops the window, not the turn budget");
});

test("fake clock + deferred gate exit cleanly: no leaked timers after an unlimited window", async t => {
	const h = fixture(t, { options: { budget: { maxTurns: 0, maxMinutes: 30 } }, send: h => h.sends.length < 4 ? gate.promise : { reply: "[[TASK_DONE]]" } });
	const gate = h.gate();
	h.create();
	h.service.start(); await flush();
	assert.equal(h.clock.timers.size, 1, "only the window deadline is armed");
	gate.resolve({ reply: "继续推进" }); await flush();
	assert.equal(h.store.get(h.store.list()[0].id).status, "done");
	assert.equal(h.clock.timers.size, 0, "the deadline timer was cleared on exit");
	assert.equal(h.released.length, 1, "the conversation was released");
	await h.service.stop();
	assert.equal(h.clock.timers.size, 0, "stop() leaves nothing behind");
});

test("resident task: model DONE is deferred on cadence, not terminal (field 2026-10-17)", async t => {
	const h = fixture(t, { send: () => ({ reply: "本轮巡检无异常，任务完成\n[[TASK_DONE]]" }) });
	const item = h.create("queued", { resident: true });
	// give the defer a cadence to ride on (previous self-declared rhythm)
	h.store.setCadence(item.id, 3 * 60 * 60_000); // 3h
	h.service.start(); await flush();
	const after = h.store.get(item.id);
	assert.equal(after.status, "scheduled", "resident DONE must NOT go terminal");
	assert.ok(after.next_check_at && after.next_check_at > h.clock.now(), "deferred into the future");
	assert.match(after.next_check_reason, /常驻巡检/);
	assert.match(after.next_check_reason, /cancel/);
	// The routine streak tracks the MODEL's same-daily-slot rhythm only; an
	// engine-side defer is not a model-declared slot, so it must NOT count
	// toward the anti-cron degeneration meter.
	assert.equal(after.fixed_streak ?? -1, 0);
	// push tells the admin what happened and how to actually end it
	assert.match(h.pushes[0].text, /常驻巡检/);
});

test("non-resident DONE still goes terminal (default unchanged)", async t => {
	const h = fixture(t, { send: () => ({ reply: "全部完成\n[[TASK_DONE]]" }) });
	const item = h.create();
	h.service.start(); await flush();
	assert.equal(h.store.get(item.id).status, "done");
});

test("resident DONE with NO declared cadence defers 24h (review P1: was hourly + lying text)", async t => {
	const h = fixture(t, { send: () => ({ reply: "无异常，完成\n[[TASK_DONE]]" }) });
	const item = h.create("queued", { resident: true }); // cadence_ms stays NULL
	h.service.start(); await flush();
	const after = h.store.get(item.id);
	assert.equal(after.status, "scheduled");
	const deltaMs = after.next_check_at - h.clock.now();
	assert.ok(Math.abs(deltaMs - 24 * 3_600_000) < 5_000, `expected ~24h defer, got ${Math.round(deltaMs / 60_000)}min`);
	assert.match(after.next_check_reason, /默认节奏（24小时）/);
});

test("resident DONE defer does NOT accumulate the same-daily-slot streak (review P2: 24h cadence)", async t => {
	const h = fixture(t, { send: () => ({ reply: "无异常\n[[TASK_DONE]]" }) });
	const item = h.create("queued", { resident: true });
	h.store.setCadence(item.id, 24 * 60 * 60_000); // daily rhythm — isSameDailySlot would fire
	h.db.prepare("UPDATE work_items SET fixed_streak = 2 WHERE id = ?").run(item.id); // prior model-declared rhythm survives
	h.service.start(); await flush();
	// Engine defer must HOLD the streak (not +1 → no false cron warning, not reset
	// → prior model-declared rhythm survives; review P2).
	assert.equal(h.store.get(item.id).fixed_streak, 2);
});

// ─────────────────────────────────────────────────────────────────────────────
// CONCURRENCY (user ruling 2026-11-04): a profile routes task-shaped chat
// messages to work items, so a single window would serialize the WHOLE profile
// — worse than the per-conversation serialization it replaced. These pin the
// new contract: N windows run at once, the board still never exceeds the cap,
// and each window's abort/cancel touches only its own session.
// ─────────────────────────────────────────────────────────────────────────────

test("concurrency: several windows run AT ONCE (default 5), not one-by-one", async t => {
	const h = fixture(t);
	h.create(); h.create(); h.create();
	h.service.start(); await flush();
	assert.equal(h.sends.length, 3, "all three start without waiting for each other");
	assert.deepEqual(h.store.listDue(Date.now()), [], "none left queued");
});

test("concurrency: the board never exceeds maxConcurrent, and the rest wait durably", async t => {
	// Every send hangs on the same gate, so no window can finish and free a slot:
	// this is what makes the cap observable. (With instant-completing replies the
	// next tick legitimately admits the queued items as slots free up — that is
	// covered by the "a slot freed by one window" test below.)
	const h = fixture(t, { options: { maxConcurrent: 2 }, send: () => gate.promise });
	const gate = h.gate();
	for (let i = 0; i < 5; i++) h.create();
	h.service.start(); await flush();
	assert.equal(h.sends.length, 2, "capped at two windows");
	assert.equal(h.store.listDue(Date.now()).length, 3, "the remaining three stay queued, not dropped");
});

test("concurrency: cancel aborts ONLY its own window, the others keep running", async t => {
	const h = fixture(t, { send: (hx) => hx.sends.length === 1 ? gate.promise : { reply: "[[TASK_DONE]]" } });
	const gate = h.gate();
	const first = h.create(); h.create(); h.create();
	h.service.start(); await flush();
	assert.equal(h.sends.length, 3);
	h.store.cancel(first.id); await flush();
	assert.deepEqual(h.aborted, [first.id], "exactly one session aborted");
	gate.resolve({ reply: "[[TASK_DONE]]" }); await flush();
	assert.equal(h.store.get(first.id).status, "cancelled");
});

test("concurrency: pause aborts only the paused window", async t => {
	const h = fixture(t, { send: () => gate.promise });
	// Fixture default is maxConcurrent=5; two gated windows run together.
	const gate = h.gate();
	const a = h.create(); const b = h.create();
	h.service.start(); await flush();
	assert.equal(h.sends.length, 2);
	h.store.pause(a.id, "先核对口径"); await flush();
	assert.deepEqual(h.aborted, [a.id], "the paused window only");
	assert.equal(h.store.get(b.id).status, "working", "the other window is untouched");
});

test("concurrency: a slot freed by one window immediately admits a queued one", async t => {
	// First TWO windows gate (they fill the cap), the third only starts once a
	// slot is released. Gating "sends.length === 1" would let the second window
	// complete instantly and free a slot before the third is ever considered.
	const h = fixture(t, { options: { maxConcurrent: 2 }, send: (hx) => hx.sends.length <= 2 ? gate.promise : { reply: "[[TASK_DONE]]" } });
	const gate = h.gate();
	for (let i = 0; i < 3; i++) h.create();
	h.service.start(); await flush();
	assert.equal(h.sends.length, 2);
	gate.resolve({ reply: "[[TASK_DONE]]" }); await flush();
	assert.equal(h.sends.length, 3, "the third starts as soon as a slot frees");
});

test("concurrency: fireItem reports queued (not lost) when the board is full", async t => {
	const h = fixture(t, { options: { maxConcurrent: 1 }, send: () => gate.promise });
	const gate = h.gate();
	h.create(); h.service.start(); await flush();
	const extra = h.create();
	assert.equal(h.service.fireItem(extra.id), false, "no free slot → false");
	assert.equal(h.store.get(extra.id).status, "queued", "but durably queued, not dropped");
	gate.resolve({ reply: "[[TASK_DONE]]" }); await flush();
	assert.equal(h.store.get(extra.id).status, "done", "and it runs once the slot frees");
});

test("concurrency: stop() aborts EVERY in-flight window and leaves nothing running", async t => {
	const h = fixture(t, { send: () => gate.promise });
	const gate = h.gate();
	const a = h.create(); const b = h.create(); const c = h.create();
	h.service.start(); await flush();
	const stopping = h.service.stop(); await flush();
	assert.deepEqual([...h.aborted].sort(), [a.id, b.id, c.id].sort(), "all three aborted");
	gate.resolve({ reply: "[[TASK_DONE]]" }); await stopping; await flush();
	assert.equal(h.store.get(c.id).status, "waiting_human", "each window persists its own stop");
});

test("push headers follow ORIGIN: chat-dispatched items push as 后台任务, mined/proposed as 自主任务", async t => {
	// Field 2026-11-05: a chat-dispatched rerun of a SCHEDULED task's failed run
	// pushed as 「自主任务阶段进展」 — read as if the cron itself had gone
	// autonomous. The header family must follow origin_note, not the entity.
	assert.equal(pushHeaderLabel("从聊天转派（Router）"), "后台任务");
	assert.equal(pushHeaderLabel(null), "自主任务");
	assert.equal(pushHeaderLabel(undefined), "自主任务");
	assert.equal(pushHeaderLabel("[dt:manager5792 / s1] 挖掘来源"), "自主任务");

	// Integration: a chat-dispatched item settling into NEXT_CHECK pushes the
	// 后台任务 header; a mined-style item in the SAME situation pushes 自主任务.
	const h = fixture(t, { send: () => ({ reply: "阶段成果\n[[NEXT_CHECK]]: 30m | tengine 慢，下个窗口重试" } )});
	const chatItem = h.create("queued", { originNote: "从聊天转派（Router）" });
	const minedItem = h.create("queued", { originNote: "[dt:u2 / s9] 挖掘：重复行为" });
	h.service.start(); await flush();
	await h.clock.advance(31 * 60_000);
	await flush();
	const progressPushes = h.pushes.filter(p => p.text.includes("阶段进展"));
	assert.ok(progressPushes.length >= 2, `both settles must push progress: ${JSON.stringify(h.pushes.map(p => p.text.slice(0, 30)))}`);
	assert.ok(progressPushes.some(p => p.text.includes("🔁 **后台任务阶段进展：")), "chat-dispatched item must push the 后台任务 header");
	assert.ok(progressPushes.some(p => p.text.includes("🔁 **自主任务阶段进展：")), "mined item must keep the 自主任务 header");
});


// review P1 (2026-11-06): a window that hit its TIME BUDGET is deferred, not
// cancelled — the same item continues next window, so its background work must
// survive; only a real cancel/pause reclaims processes.
test("time-budget abort carries preserveBackground (NEXT_CHECK continuation)", async t => {
	// Same shape as the proven deadline test: EXPLICIT 30-minute budget, gate
	// blocks the first send so the window is in flight when the deadline fires.
	let gate;
	const h = fixture(t, { options: { maxConcurrent: 1, budget: { maxTurns: 0, maxMinutes: 30 } }, send: () => gate.promise });
	gate = h.gate();
	const first = h.create("queued");
	h.service.start();
	await flush();
	await h.clock.advance(30 * 60_000);
	await flush();
	assert.deepEqual(h.aborted, [first.id], "the budget deadline aborts the window");
	const seen = h.abortOpts.find((a) => a.opts !== undefined);
	assert.ok(seen, "the abort must carry opts");
	assert.equal(seen.opts?.preserveBackground, true, "timeout deferral MUST preserve background work (NEXT_CHECK continuation)");
	gate.resolve({ reply: "[[TASK_DONE]]" });
});


// field 2026-11-06 (2nd round): a FINISHED task must not leave its driver script
// running (four drv_worker.py copies kept polling files + holding profile locks
// after the login had already succeeded). Deferred/aborted windows are NOT done
// and must keep their background work.
test("DONE reclaims the window's background processes; a deferred window does not", async t => {
	const h = fixture(t, { send: () => ({ reply: "成果\n[[TASK_DONE]]" }) });
	const item = h.create("queued");
	await h.service.start();
	await flush();
	await h.service.whenIdle();
	assert.equal(h.store.get(item.id).status, "done");
	assert.deepEqual(h.reclaimed, [item.id], "reaching DONE must reclaim background processes exactly once");
});

test("a window that defers (NEXT_CHECK) does NOT reclaim", async t => {
	const h = fixture(t, { send: () => ({ reply: "进度：第一批已入库\n[[NEXT_CHECK]]: 30m" }) });
	const item = h.create("queued");
	await h.service.start();
	await flush();
	await h.service.whenIdle();
	assert.equal(h.store.get(item.id).status, "scheduled", "the item continues next window");
	assert.deepEqual(h.reclaimed, [], "a continuing item keeps its background work");
});

// ── Postpone gate (field 2026-11-06, the box) ────────────────────────────────
// A watchdog soft-stop used to leave `scheduled` untouched, so the killed loop
// restarted from its checkpoint, was killed again, and kill/re-arm spun forever
// (~18 LLM calls/minute for half an hour). These pin the gate that demotes the
// window to waiting_human instead of letting it re-arm itself.

test("postpone gate: a watchdog soft-stop stops the chain instead of re-arming it", async (t) => {
	const h = fixture(t, { send: () => ({ reply: "进度：第一批已入库\n[[NEXT_CHECK]]: 30m" }) });
	h.runaway = 1; // the engine's counter saw one soft-stop for this conversation
	const item = h.create("queued");
	await h.service.start();
	await flush();
	await h.service.whenIdle();
	const row = h.store.get(item.id);
	assert.equal(row.status, "waiting_human", "a soft-stopped window must not schedule itself");
	assert.equal(row.next_check_at, null, "no future window may be armed");
	assert.match(row.question ?? "", /循环空转|重复执行同样的步骤/, "the admin must be told what happened");
	assert.ok(h.pushes.some(p => /需要人工/.test(p.text)), "the pause must be pushed, not silent");
	// KEY ALIGNMENT: the engine counts under the session id the tools ran through
	// (`work:<itemId>`), never the origin conversation — a mismatched key makes the
	// gate a silent no-op, the exact failure class this change exists to kill.
	assert.ok(h.runawayQueried.includes(`work:${item.id}`), `gate must query work:<id>, got ${JSON.stringify(h.runawayQueried)}`);
});

test("postpone gate: a second soft-stop escalates the copy (cancel or split, not resume)", async (t) => {
	const h = fixture(t, { send: () => ({ reply: "进度：第一批已入库\n[[NEXT_CHECK]]: 30m" }) });
	h.runaway = 2;
	const item = h.create("queued");
	await h.service.start();
	await flush();
	await h.service.whenIdle();
	const row = h.store.get(item.id);
	assert.equal(row.status, "waiting_human");
	assert.match(row.question ?? "", /连续 2 次/, "the copy must say how many times the watchdog fired");
	assert.match(row.question ?? "", /建议取消或拆小|建议先核查/, "and recommend a different action than resuming again");
});

test("postpone gate: a clean window (no soft-stop) still schedules normally", async (t) => {
	const h = fixture(t, { send: () => ({ reply: "进度：第一批已入库\n[[NEXT_CHECK]]: 30m" }) });
	h.runaway = 0;
	const item = h.create("queued");
	await h.service.start();
	await flush();
	await h.service.whenIdle();
	assert.equal(h.store.get(item.id).status, "scheduled", "the gate must not touch healthy chains");
});

// ── Interrupted-notice push (field 2026-11-06, the box) ──────────────────────
// The admin @-mentioned three times; every dispatch succeeded (WORKER fired=true)
// and not one word came back, because each window was killed by the incident
// response and recoverWorking flipped it to waiting_human SILENTLY. A task that
// needs a human must say so in its origin conversation.

test("recoverWorking pushes an interrupted notice to each origin conversation", async (t) => {
	const h = fixture(t);
	// Two items left "working" by a crash, in two different conversations.
	const a = h.store.create({ title: "登录堡垒机", goal: "登录", status: "working", createdBy: "admin", originConversation: "dt:group:abc" });
	const b = h.store.create({ title: "对账巡检", goal: "巡检", status: "working", createdBy: "admin", originConversation: "dt:manager" });
	h.store.create({ title: "无来源", goal: "x", status: "working", createdBy: "admin" }); // no origin → no push
	await h.service.start();
	await flush();
	assert.equal(h.store.get(a.id).status, "waiting_human");
	assert.equal(h.store.get(b.id).status, "waiting_human");
	const notices = h.pushes.filter(p => /任务被中断/.test(p.text));
	assert.equal(notices.length, 2, "one notice per interrupted item that has an origin");
	assert.deepEqual(notices.map(p => p.cid).sort(), ["dt:group:abc", "dt:manager"]);
	assert.match(notices[0].text, /需要人工|核查/, "the notice must tell the admin what to do");
});

// ── 恢复简报（P1, design §9）：recoverWorking 翻出的任务，首个窗口 prefix 带
// 账本工具摘要 + 「先核对现场」护栏；空账本（旧任务）不加块，行为与现状一致。──

test("recovery brief content: recent tool digests (max 8, bounded lines) + the verify-first guard", () => {
	const rec = (seq, name, args, result, durationMs) => ({
		conversationId: "work:x", seq, kind: "tool-digest", text: "", ts: 1000 + seq,
		toolDigest: { name, argsBrief: args, resultBrief: result, durationMs },
	});
	// 10 digests → only the LAST 8 ride the brief (zero-padded names so the
	// substring probes can't collide: "step_1" vs "step_10").
	const rows = [];
	for (let i = 1; i <= 10; i++) rows.push(rec(i, `step_${String(i).padStart(2, "0")}`, `q=${i}`, `结果${i}`, i * 10));
	const brief = buildRecoveryBrief(rows);
	assert.ok(brief, "a ledger with digests yields a brief");
	assert.ok(brief.startsWith("【恢复简报】"));
	assert.ok(brief.includes("以下为中断前进度，先核对现场"), "the guard line is the brief's opening");
	assert.ok(!brief.includes("step_01") && !brief.includes("step_02"), "oldest digests beyond the cap are dropped");
	for (let i = 3; i <= 10; i++) assert.ok(brief.includes(`step_${String(i).padStart(2, "0")}`), `digest ${i} rides the brief`);
	assert.ok(brief.includes("step_10（100ms）"), "cost rides the line");
	// Empty ledger (old items without TurnRecords) → NO block at all.
	assert.equal(buildRecoveryBrief([]), undefined);
	assert.equal(buildRecoveryBrief([{ conversationId: "work:x", seq: 1, kind: "request", text: "只有请求行", ts: 1 }]), undefined, "a ledger without tool digests yields no brief");
	// Hand-written rows cannot blow the prefix up: each line is bounded.
	const long = rec(1, "explode", "长".repeat(400), "长".repeat(400), 5);
	assert.ok(buildRecoveryBrief([long]).length < 500, "individual lines are clipped");
});

test("the timeout defer copy speaks rhythm, not admin knobs (2026-12-06 ruling)", async t => {
	const h = fixture(t, { options: { budget: { maxTurns: 0, maxMinutes: 30 } }, send: h2 => { h2.clock.time += 6 * 60_000; return { reply: "推进中" }; } });
	const item = h.create();
	h.service.start(); await flush();
	const row = h.store.get(item.id);
	assert.equal(row.status, "scheduled");
	assert.match(row.next_check_reason ?? "", /时间上限（30 分钟）/);
	assert.match(row.next_check_reason ?? "", /顺延/);
	assert.doesNotMatch(row.next_check_reason ?? "", /调大|maxMinutes|拆成多个任务/, "the copy must not send the admin chasing maxMinutes");
	const pushed = h.pushes.at(-1)?.text ?? "";
	assert.match(pushed, /🔁/, "a rhythm-deferred window pushes as a continuation");
	assert.match(pushed, /下次跟进/);
	assert.doesNotMatch(pushed, /⏸️/, "…never as a human block");
});

test("the first window after recoverWorking carries 【恢复简报】 in its prefix; a fresh task does not", async (t) => {
	const h = fixture(t, { send: h2 => h2.sends.length <= 2 ? gate.promise : { reply: "[[TASK_DONE]]" } });
	const gate = h.gate();
	// An item left "working" by a crash, whose ledger holds tool digests.
	const recovered = h.store.create({ title: "中断的对账", goal: "完成对账", status: "working", createdBy: "admin", originConversation: "dt:source" });
	h.ledger.appendNext(`work:${recovered.id}`, { conversationId: `work:${recovered.id}`, kind: "request", text: "完成对账", ts: 1 });
	h.ledger.appendNext(`work:${recovered.id}`, { conversationId: `work:${recovered.id}`, kind: "tool-digest", text: "", ts: 2, toolDigest: { name: "search_knowledge_base", argsBrief: "q=对账入口", resultBrief: "找到登录指引", durationMs: 120 } });
	// A second, also-recovered item with an EMPTY ledger (old task, no TurnRecords).
	const oldTask = h.store.create({ title: "旧任务", goal: "旧目标", status: "working", createdBy: "admin", originConversation: "dt:source" });
	await h.service.start();
	await flush();
	assert.equal(h.store.get(recovered.id).status, "waiting_human", "recovery flipped both");
	assert.equal(h.store.get(oldTask.id).status, "waiting_human");
	// Explicit resume re-enters both; the RECOVERED one gets the brief.
	h.store.resume(recovered.id, "继续对账"); await flush();
	await flush();
	assert.ok(h.sends.some(s2 => s2.message.includes("【恢复简报】")), "the recovered window's prefix carries the brief");
	assert.ok(h.sends.some(s2 => /search_knowledge_base（120ms） 参数:q=对账入口 → 结果:找到登录指引/.test(s2.message)), "the digest line is inline (with its cost)");
	assert.ok(h.sends.some(s2 => s2.message.includes("先核对现场")), "the verify-first guard rides along");
	h.store.resume(oldTask.id, "继续旧任务"); await flush(); await flush();
	const oldSends = h.sends.filter(s2 => s2.message.includes("旧目标"));
	assert.ok(oldSends.length >= 1, "the old task's window ran");
	assert.ok(oldSends.every(s2 => !s2.message.includes("【恢复简报】")), "empty ledger → NO brief block (behavior identical to before)");
	await h.service.stop();
	for (const g of h.gates) g.resolve({ reply: "[[TASK_DONE]]" });
	await h.service.whenIdle();
});

test("the brief rides EVERY turn of the recovered window, but not a later window", async (t) => {
	const h = fixture(t, { send: h2 => h2.sends.length === 1 ? { reply: "进展\n[[NEED_HUMAN]]: 需要审批号" } : h2.sends.length === 2 ? { reply: "继续推进中" } : { reply: "[[TASK_DONE]]" } });
	const item = h.store.create({ title: "中断的巡检", goal: "巡检", status: "working", createdBy: "admin", originConversation: "dt:source" });
	h.ledger.appendNext(`work:${item.id}`, { conversationId: `work:${item.id}`, kind: "tool-digest", text: "", ts: 2, toolDigest: { name: "browser.open", argsBrief: "url=…", resultBrief: "登录页已打开", durationMs: 800 } });
	await h.service.start(); await flush();
	h.store.resume(item.id, "管理员答复"); await flush(); await flush();
	assert.equal(h.sends.length, 1, "the recovered window's turn 1 ran");
	assert.ok(h.sends[0].message.includes("【恢复简报】"), "turn 1 carries the brief");
	// NEED_HUMAN paused the window; a resume starts a NEW window — no brief there.
	h.store.resume(item.id, "审批号 1234"); await flush(); await flush();
	assert.ok(h.sends.length >= 3, "the continuation window ran to DONE");
	assert.ok(!h.sends[1].message.includes("【恢复简报】"), "a later window is an ordinary continuation");
});

test("a window that closes normally CLEARS the soft-stop history", async (t) => {
	// The counter answers "is this window still spinning?", a CONSECUTIVE-run
	// question. If a healthy close left it standing, one transient loop would
	// demote the item forever and the "已连续 N 次" copy would quote days-old numbers.
	const h = fixture(t, { send: () => ({ reply: "成果\n[[TASK_DONE]]" }) });
	const item = h.create("queued");
	await h.service.start();
	await flush();
	await h.service.whenIdle();
	assert.equal(h.store.get(item.id).status, "done");
	assert.ok(h.runawayCleared.includes(`work:${item.id}`), "a clean close must reset the counter");
});

test("a gate-demoted window KEEPS the history (so the second strike escalates)", async (t) => {
	const h = fixture(t, { send: () => ({ reply: "进度：第一批已入库\n[[NEXT_CHECK]]: 30m" }) });
	h.runaway = 1;
	const item = h.create("queued");
	await h.service.start();
	await flush();
	await h.service.whenIdle();
	assert.equal(h.store.get(item.id).status, "waiting_human");
	assert.deepEqual(h.runawayCleared, [], "the demotion must not erase the evidence it acted on");
});

test("a time-budget stop during a watchdog spin still demotes to the human stop (the gate spares nothing)", async (t) => {
	// 2026-12-06: a clean wall-clock cap defers on rhythm — but the 2026-11-06
	// flood-loop defense stays: when the watchdog has been killing loop spins in
	// this session, a rhythm defer would just re-arm the spin, so the postpone
	// gate demotes the scheduled close to waiting_human with the honest spin
	// copy. Same shape as the proven deadline test: EXPLICIT 30-minute budget,
	// a gate blocks the first send so the window is in flight when the deadline
	// fires. (A never-resolving send promise wedges whenIdle() forever — that
	// hung the whole suite twice; the gate must be RESOLVED to let the turn settle.)
	let gate;
	const h = fixture(t, { options: { budget: { maxTurns: 0, maxMinutes: 30 } }, send: () => gate.promise });
	gate = h.gate();
	h.runaway = 1;
	const item = h.create("queued");
	h.service.start();
	await flush();
	await h.clock.advance(30 * 60_000); // past maxMinutes → abortActive(TIMEOUT)
	await flush();
	gate.resolve({ reply: "已保存进度" });
	await h.service.whenIdle();
	const row = h.store.get(item.id);
	assert.equal(row.status, "waiting_human", "a spin-poisoned budget stop still stops for the admin");
	assert.match(row.question ?? "", /循环空转/, "the spin copy — the gate ran over the defer");
	assert.equal(row.next_check_at, null, "no follow-up armed behind a spinning window");
});

test("the timeout defer holds the routine streak (engine-side defer neither adds nor resets)", async t => {
	// Same contract as the resident-DONE defer: the cron-degeneration warning
	// (streak >= 3) must survive a budget stop, or a task that keeps hitting the
	// cap loses the "you should become a scheduled task" signal forever.
	const h = fixture(t, { options: { budget: { maxTurns: 0, maxMinutes: 30 } }, send: h2 => { h2.clock.time += 6 * 60_000; return { reply: "持续推进" }; } });
	const item = h.create();
	// setFixedStreak is status-guarded to 'scheduled'; plant the meter directly
	// (same shape as the stale timeout_streak test).
	h.db.prepare("UPDATE work_items SET fixed_streak = 3 WHERE id = ?").run(item.id);
	h.service.start(); await flush();
	const row = h.store.get(item.id);
	assert.equal(row.status, "scheduled", "the cap defers");
	assert.equal(row.fixed_streak, 3, "the streak is HELD, not reset by the engine-side defer");
});

test("the timeout defer rides the task's own cadence — floored at 15min, capped at a day", async t => {
	const run = async (cadenceMs) => {
		const h = fixture(t, { options: { budget: { maxTurns: 0, maxMinutes: 30 } }, send: h2 => { h2.clock.time += 6 * 60_000; return { reply: "推进中" }; } });
		const item = h.create();
		if (cadenceMs !== null) h.store.setCadence(item.id, cadenceMs);
		h.service.start(); await flush();
		const row = h.store.get(item.id);
		assert.equal(row.status, "scheduled");
		return row.next_check_at - h.clock.time;
	};
	const fast = await run(17 * 60_000);
	assert.ok(fast >= 15 * 60_000 && fast <= 20 * 60_000, `own cadence honored above the spin floor (got ${fast / 60_000}min)`);
	const floored = await run(2 * 60_000);
	assert.equal(floored, 5 * 60_000, "a cadence below the floor clamps to the 5-minute floor (review P2)");
	const unknown = await run(null);
	assert.equal(unknown, 60 * 60_000, "unknown rhythm defers by the default follow-up gap (1h)");
	const huge = await run(40 * 3_600_000);
	assert.equal(huge, 24 * 3_600_000, "an enormous cadence caps at one day");
});

test("a zero-action narration window pauses honestly instead of burning budget on continue (review adaf0751 P2-B)", async t => {
	const NOTICE = "⚠️ 已尝试继续执行但模型没有实际动作；如需前台亲自执行请回复『前台执行』。";
	const h = fixture(t, { send: () => ({ reply: NOTICE, narrationNoted: true }) });
	const item = h.create(); h.service.start(); await flush();
	assert.equal(h.store.get(item.id).status, "waiting_human", "zero action pauses for a human decision");
	assert.match(h.store.get(item.id).question ?? "", /过程叙述/, "the pause explains what happened");
	assert.equal(h.sends.length, 1, "the chain must not re-drive a turn that executed nothing");
	assert.ok(!(h.store.get(item.id).progress ?? "").includes("已尝试继续执行"), "the notice must not pollute work_items.progress");
});

test("a live window registers its dedicated notifier; settled removes it (pump yield source)", async t => {
	const registered = [];
	const h = fixture(t, { options: {
		progress: (item, session, convId) => {
			registered.push(convId);
			return { start() {}, stop() {}, drain: async () => {} };
		},
		send: async (session) => {
			registered.push({ cid: session.cid, alive: h.service.hasActiveNotifier(session.cid) });
			return { reply: "成果\n[[TASK_DONE]]" };
		},
	}});
	const item = h.create("queued"); h.service.start(); await flush();
	const cid = `work:${item.id}`;
	assert.ok(registered.includes(cid), "the notifier is created for the window's conversation");
	const during = registered.find((x) => typeof x === "object" && x.cid === cid && x.alive === true);
	assert.ok(during, "the registry must hold the entry while the window runs");
	assert.equal(h.service.hasActiveNotifier(cid), false, "settled window: the registry entry must be gone");
});
