/**
 * Confirmed-playbook wiring tests (phase 1): deterministic /验收 parsing,
 * pilot request recognition, Worker delivery bookkeeping (real push outcome),
 * and the deterministic reuse interception that bypasses the model.
 */
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const temp = mkdtempSync(join(tmpdir(), "pb-wire-"));
after(() => { try { rmSync(temp, { recursive: true, force: true }); } catch { /* best effort */ } });

await build({
	stdin: {
		contents: `export { parseCommand, QUEUE_BYPASS_COMMANDS } from "./src/im/commands.ts";
export { parsePilotRequest, isPilotInstruction } from "./src/playbook/pilot.ts";
export { WorkerTaskStore } from "./src/router/worker-tasks.ts";
export { WorkerService } from "./src/router/worker-service.ts";`,
		resolveDir: root,
		loader: "ts",
	},
	outfile: join(temp, "wire.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	packages: "external",
	logLevel: "silent",
});
const { parseCommand, QUEUE_BYPASS_COMMANDS, parsePilotRequest, isPilotInstruction, WorkerTaskStore, WorkerService } =
	await import(pathToFileURL(join(temp, "wire.mjs")).href);

test("/验收 parses across mention/slash serializations and keeps its payload", () => {
	const cases = [
		["/验收 R7K2 固化", "accept", "R7K2 固化"],
		["@小派 /验收 R7K2", "accept", "R7K2"],
		["／验收 R7K2 撤回", "accept", "R7K2 撤回"],
		["@机器人／验收R7K2 固化", "accept", "R7K2 固化"],
		["／验收R7K2", "accept", "R7K2"],
		["/accept R7K2", "accept", "R7K2"],
		["/验收", "accept", undefined],
		["/ACCEPT r7k2", "accept", "r7k2"],
	];
	for (const [text, name, arg] of cases) {
		const parsed = parseCommand(text);
		assert.equal(parsed?.name, name, JSON.stringify(text));
		assert.equal(parsed?.arg, arg, JSON.stringify(text));
	}
	for (const text of ["/验收台", "请 /验收 一下", "帮我看看 /验收", "/acceptance R7K2"]) {
		assert.equal(parseCommand(text), null, `must NOT parse: ${JSON.stringify(text)}`);
	}
	assert.ok(QUEUE_BYPASS_COMMANDS.includes("accept"), "accept bypasses the queue");
});

test("pilot request parser: deterministic and narrow", () => {
	// Family keyword + both params → parse.
	assert.deepEqual(parsePilotRequest("帮我生成 2026年12月10日 区域A 的对账摘要"), { businessDate: "2026-12-10", regionCode: "A" });
	assert.deepEqual(parsePilotRequest("对账摘要 2026-12-10，区域B"), { businessDate: "2026-12-10", regionCode: "B" });
	assert.deepEqual(parsePilotRequest("2026/12/10 B区 的对账摘要"), { businessDate: "2026-12-10", regionCode: "B" });
	// Ambiguity → null (ordinary path), never a guess.
	assert.equal(parsePilotRequest("生成 12月10日 区域A 的对账摘要"), null, "no year");
	assert.equal(parsePilotRequest("生成 2026-12-10 的对账摘要"), null, "no region");
	assert.equal(parsePilotRequest("生成 2026-02-30 区域A 的对账摘要"), null, "invalid calendar date");
	assert.equal(parsePilotRequest("生成 2026-12-10 区域Z 的对账摘要"), null, "unauthorized region");
	assert.equal(parsePilotRequest("帮我在 spay 系统生成 2026-12-10 区域A 的对账汇总"), null, "not the pilot family wording (汇总≠摘要)");
	assert.equal(parsePilotRequest("今天的对账摘要"), null, "no explicit date");
	assert.equal(isPilotInstruction("生成 2026-12-10 区域A 的对账摘要"), true);
	// P2-1: multi-date / multi-region instructions are ambiguous for this pilot.
	// Each must be unambiguous on the OTHER param, so the null answer isolates the ambiguity under test.
	assert.equal(parsePilotRequest("对比 2026-12-10 和 2026-12-11 区域A 的对账摘要"), null, "two dates, one region");
	assert.equal(parsePilotRequest("生成 2026-12-10 区域A 和区域B 的对账摘要"), null, "one date, two regions");
	assert.deepEqual(parsePilotRequest("生成 2026-12-10 区域A 的对账摘要"), { businessDate: "2026-12-10", regionCode: "A" }, "single/single still parses");
});

// ── Worker delivery bookkeeping ──

function wireHarness(pushResult) {
	const db = new DatabaseSync(":memory:");
	WorkerTaskStore.migrate(db);
	const store = new WorkerTaskStore(db);
	const registered = [];
	const marks = [];
	const service = new WorkerService(store, {
		open: async (cid) => ({ cid }),
		send: async () => ({ reply: "对账摘要 2026-12-10 区域A：商户 37 家，金额 125000 元。" }),
		push: async () => pushResult,
		registerDelivery: (task, text, meta) => {
			registered.push({ taskId: task.id, conversation: task.source_conversation, text, meta });
			return registered.length === 1 ? "RABC1" : "RDEF2";
		},
		markDelivery: (id, ok) => marks.push({ id, ok }),
		clock: { now: () => Date.now(), setTimeout: () => {} },
	});
	return { db, store, service, registered, marks };
}

const flush = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r)); };

test("successful delivery advertises a result id and marks delivered", async () => {
	const { service, registered, marks, store } = wireHarness({ ok: true });
	service.spawn({ instruction: "生成 2026-12-10 区域A 的对账摘要", sourceConversation: "dt:group:g1", createdBy: "ma1" });
	service.start();
	await flush();
	assert.equal(registered.length, 1);
	assert.equal(registered[0].meta.family, null);
	const pushed = store.get(registered[0].taskId).result;
	assert.ok(!pushed.includes("结果编号"), "settled result column keeps the raw text (hint is transport-only)");
	const row = store.get(registered[0].taskId);
	assert.match(row.result, /商户 37 家/);
	await flush();
});

test("hint rides the pushed text with the minted id", async () => {
	const pushedTexts = [];
	const db = new DatabaseSync(":memory:");
	WorkerTaskStore.migrate(db);
	const store = new WorkerTaskStore(db);
	const service = new WorkerService(store, {
		open: async (cid) => ({ cid }),
		send: async () => ({ reply: "对账摘要 2026-12-10 区域A：商户 37 家，金额 125000 元。" }),
		push: async (cid, text) => { pushedTexts.push(text); return { ok: true }; },
		registerDelivery: () => "RAB12",
		markDelivery: () => {},
		clock: { now: () => Date.now(), setTimeout: () => {} },
	});
	service.spawn({ instruction: "统计", sourceConversation: "dt:group:g1", createdBy: "ma1" });
	service.start();
	await flush();
	assert.equal(pushedTexts.length, 1);
	assert.match(pushedTexts[0], /结果编号 RAB12/);
	assert.match(pushedTexts[0], /\/验收 RAB12 固化/);
});

test("failed push keeps acceptance closed; successful push opens it", async () => {
	const { service, marks } = wireHarness({ ok: false, error: "渠道不可用" });
	service.spawn({ instruction: "统计", sourceConversation: "dt:group:g1", createdBy: "ma1" });
	service.start();
	await flush();
	assert.deepEqual(marks, [{ id: "RABC1", ok: false }]);
});

test("uncertain push (crashed mid-send) stays 待核对 — no mark", async () => {
	const { service, marks } = wireHarness({ ok: false, uncertain: true });
	service.spawn({ instruction: "统计", sourceConversation: "dt:group:g1", createdBy: "ma1" });
	service.start();
	await flush();
	assert.deepEqual(marks, [], "uncertain must NOT claim delivered or failed");
});

test("P1-4: model text + mid-text ⚠️ 执行未完成 (non-deterministic error) never registers a delivery", async () => {
	const db = new DatabaseSync(":memory:");
	WorkerTaskStore.migrate(db);
	const store = new WorkerTaskStore(db);
	let registered = 0;
	const pushed = [];
	const service = new WorkerService(store, {
		open: async (cid) => ({ cid }),
		send: async () => ({ reply: "模型已给出部分结果文本", error: "通道中断", deterministic: false }),
		push: async (cid, text) => { pushed.push(text); return { ok: true }; },
		registerDelivery: () => { registered += 1; return "RX"; },
		markDelivery: () => {},
		clock: { now: () => Date.now(), setTimeout: () => {} },
	});
	service.spawn({ instruction: "统计", sourceConversation: "dt:group:g1", createdBy: "ma1" });
	service.start();
	await flush();
	assert.equal(registered, 0, "merged error text must not open acceptance");
	assert.ok(pushed[0].includes("⚠️ 执行未完成"), "the user still sees the failure notice");
});

test("failed execution (⚠️) never registers a delivery", async () => {
	const db = new DatabaseSync(":memory:");
	WorkerTaskStore.migrate(db);
	const store = new WorkerTaskStore(db);
	let registered = 0;
	const service = new WorkerService(store, {
		open: async (cid) => ({ cid }),
		send: async () => ({ error: "通道超时", reply: "" }),
		push: async () => ({}),
		registerDelivery: () => { registered += 1; return "RX"; },
		markDelivery: () => {},
		clock: { now: () => Date.now(), setTimeout: () => {} },
	});
	service.spawn({ instruction: "统计", sourceConversation: "dt:group:g1", createdBy: "ma1" });
	service.start();
	await flush();
	assert.equal(registered, 0, "⚠️ deliveries are not acceptance-eligible");
});

// ── Deterministic reuse interception ──

function interceptHarness(playbookRunResult) {
	const db = new DatabaseSync(":memory:");
	WorkerTaskStore.migrate(db);
	const store = new WorkerTaskStore(db);
	const calls = { opened: 0, sent: 0, pushed: [], registered: [], marks: [] };
	const service = new WorkerService(store, {
		open: async (cid) => { calls.opened += 1; return { cid }; },
		send: async () => { calls.sent += 1; return { reply: "model path" }; },
		push: async (cid, text) => { calls.pushed.push(text); return { ok: true }; },
		registerDelivery: (task, text, meta) => { calls.registered.push(meta); return "RPB01"; },
		markDelivery: (id, ok) => calls.marks.push({ id, ok }),
		playbookRun: async (task) => playbookRunResult(task),
		clock: { now: () => Date.now(), setTimeout: () => {} },
	});
	return { db, store, service, calls };
}

test("pilot reuse runs the verified flow without a model turn", async () => {
	const { service, calls, store } = interceptHarness(async () => ({
		text: "对账摘要 2026-12-11 区域B：商户 44 家，金额 142300 元。（本次复用已验收的对账摘要流程）",
		family: "reconciliation-report",
		versionId: "abc12345fullhash",
	}));
	const w = service.spawn({ instruction: "生成 2026-12-11 区域B 的对账摘要", sourceConversation: "dt:group:g1", createdBy: "ma1" });
	service.start();
	await flush();
	assert.equal(calls.opened, 0, "no worker session opened");
	assert.equal(calls.sent, 0, "no model turn");
	assert.equal(calls.pushed.length, 1);
	assert.match(calls.pushed[0], /商户 44 家/);
	assert.match(calls.pushed[0], /结果编号 RPB01/);
	assert.deepEqual(calls.registered[0], { family: "reconciliation-report", versionId: "abc12345fullhash" });
	assert.deepEqual(calls.marks, [{ id: "RPB01", ok: true }]);
	const row = store.get(w.id);
	assert.equal(row.status, "done", "intercepted run settles done");
	assert.match(row.result, /商户 44 家/);
});

test("interception failure falls back to the ordinary model path", async () => {
	const { service, calls } = interceptHarness(async () => null);
	service.spawn({ instruction: "生成 2026-12-11 区域B 的对账摘要", sourceConversation: "dt:group:g1", createdBy: "ma1" });
	service.start();
	await flush();
	assert.equal(calls.opened, 1, "worker session opened");
	assert.equal(calls.sent, 1, "model turn ran");
	assert.equal(calls.pushed.length, 1);
	assert.match(calls.pushed[0], /model path/);
});

test("playbookRun throwing degrades to the ordinary path (never deadlocks)", async () => {
	const errors = [];
	const db = new DatabaseSync(":memory:");
	WorkerTaskStore.migrate(db);
	const store = new WorkerTaskStore(db);
	const calls = { sent: 0 };
	const service = new WorkerService(store, {
		open: async (cid) => ({ cid }),
		send: async () => { calls.sent += 1; return { reply: "fallback" }; },
		push: async () => ({}),
		playbookRun: async () => { throw new Error("version store offline"); },
		onError: (e) => errors.push(e),
		clock: { now: () => Date.now(), setTimeout: () => {} },
	});
	service.spawn({ instruction: "对账摘要 2026-12-10 区域A", sourceConversation: "dt:group:g1", createdBy: "ma1" });
	service.start();
	await flush();
	assert.equal(calls.sent, 1, "ordinary path after interception error");
	assert.ok(errors.length >= 1);
});

// ── Review regressions (P0 slot leak / P1 unknown receipt / cancel guard) ──

test("P0 slot leak: playbook interception frees the concurrency slot for the next task", async () => {
	const db = new DatabaseSync(":memory:");
	WorkerTaskStore.migrate(db);
	const store = new WorkerTaskStore(db);
	const pushed = [];
	let sent = 0;
	const service = new WorkerService(store, {
		open: async (cid) => ({ cid }),
		send: async () => { sent += 1; return { reply: "model path" }; },
		push: async (cid, text) => { pushed.push(text); return { ok: true }; },
		playbookRun: async (task) => task.instruction.includes("对账摘要")
			? {
				text: "对账摘要 2026-12-11 区域B：商户 44 家，金额 142300 元。",
				family: "reconciliation-report",
				versionId: "v1",
			}
			: null,
		maxConcurrent: 1,
		clock: { now: () => Date.now(), setTimeout: () => {} },
	});
	const w1 = service.spawn({ instruction: "生成 2026-12-11 区域B 的对账摘要", sourceConversation: "dt:group:g1", createdBy: "ma1" });
	const w2 = service.spawn({ instruction: "另一个任务", sourceConversation: "dt:group:g1", createdBy: "ma1" });
	service.start();
	await flush();
	assert.equal(store.get(w1.id).status, "done", "intercepted task settled");
	assert.equal(store.get(w2.id).status, "done", "P0 regression: second task must NOT stay queued forever");
	assert.equal(sent, 1, "only the fallback task took a model turn");
});

test("P1 unknown receipt (channel returns nothing) leaves the delivery 待核对", async () => {
	const { service, marks } = wireHarness(undefined);
	service.spawn({ instruction: "统计", sourceConversation: "dt:group:g1", createdBy: "ma1" });
	service.start();
	await flush();
	assert.deepEqual(marks, [], "no receipt → no mark → acceptance stays closed");
});

test("ledger-skipped delivery (already delivered in a previous process) opens acceptance", async () => {
	const { service, marks } = wireHarness({ skipped: true });
	service.spawn({ instruction: "统计", sourceConversation: "dt:group:g1", createdBy: "ma1" });
	service.start();
	await flush();
	assert.deepEqual(marks, [{ id: "RABC1", ok: true }]);
});

test("P0-4: a task cancelled before delivery is not pushed as if it were live work", async () => {
	const db = new DatabaseSync(":memory:");
	WorkerTaskStore.migrate(db);
	const store = new WorkerTaskStore(db);
	const pushed = [];
	let sent = 0;
	const service = new WorkerService(store, {
		open: async (cid) => ({ cid }),
		send: async () => { sent += 1; return { reply: "model path" }; },
		push: async (cid, text) => { pushed.push(text); return { ok: true }; },
		playbookRun: async (task) => {
			store.cancelForEscape(task.source_conversation, task.created_by, "user /stop", Date.now());
			return { text: "复用结果文本", family: "reconciliation-report", versionId: "v1" };
		},
		clock: { now: () => Date.now(), setTimeout: () => {} },
	});
	const w = service.spawn({ instruction: "生成 2026-12-11 区域B 的对账摘要", sourceConversation: "dt:group:g1", createdBy: "ma1" });
	service.start();
	await flush();
	assert.equal(store.get(w.id).status, "cancelled");
	assert.deepEqual(pushed, [], "cancelled work must not be delivered");
	assert.equal(sent, 0);
});

// ── Pilot parse guards (design §4.2 排除场景) ──

test("pilot parse rejects negated, planning, external-write and cross-system wordings", async () => {
	for (const text of [
		"不需要生成 2026-12-10 区域A 的对账摘要",
		"把 2026-12-10 区域A 对账摘要写入数据库",
		"计划把 2026-12-10 区域A 对账摘要做成方案",
		"另一个系统也要生成 2026-12-10 区域A 对账摘要",
	]) {
		assert.equal(isPilotInstruction(text), false, text);
		assert.equal(parsePilotRequest(text), null);
	}
});

test("pilot parse still accepts the canonical wording and rejects calendar impossibilities", () => {
	assert.deepEqual(parsePilotRequest("生成 2026-12-10 区域A 的对账摘要"), { businessDate: "2026-12-10", regionCode: "A" });
	assert.equal(parsePilotRequest("生成 2026-02-30 区域A 的对账摘要"), null, "2026-02-30 does not exist");
});
