#!/usr/bin/env node
/**
 * Internal delivery-policy narration must not reach a GROUP.
 *
 * Field report (2026-11-18): a background check posted its failure reason to the
 * group — correct — but the same message ended with 「已记 daily_run.log，
 * 不通知群。」. That clause is the task's INTERNAL bookkeeping/delivery instruction
 * echoed by the model; it contradicts the delivery the user is reading.
 *
 * User ruling: failures DO go to the group with their reason; the internal
 * clause must not appear. Scope: all group-bound background-task deliveries.
 *
 * Two layers pinned here:
 *  1. the real IMAdapterManager push path (single outbound choke point), driven
 *     with a captured adapter — group background pushes are cleaned, foreground
 *     chat answers and 1:1 pushes are NOT touched;
 *  2. the pure strip policy, including false-positive guards (deliverable file
 *     names, ordinary prose, markdown tables).
 *
 * All data synthetic; no network, no real paths, no credentials.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { mkdtemp, rm } from "node:fs/promises";
import { after } from "node:test";
import { build } from "esbuild";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const dir = await mkdtemp(join(root, "node_modules/.internal-narration-test-"));
after(() => rm(dir, { recursive: true, force: true }));
const bundle = join(dir, "narration.mjs");
await build({
	stdin: {
		contents: `export { IMAdapterManager } from "./src/im/manager.ts";
			export { stripInternalDeliveryNarration, isBackgroundDeliveryKind, isGroupConversation, INTERNAL_ONLY_NOTICE } from "./src/im/internal-narration.ts";`,
		resolveDir: root,
		loader: "ts",
	},
	outfile: bundle,
	bundle: true,
	platform: "node",
	format: "esm",
	packages: "external",
	logLevel: "silent",
});
const { IMAdapterManager, stripInternalDeliveryNarration, isBackgroundDeliveryKind, isGroupConversation, INTERNAL_ONLY_NOTICE } = await import(pathToFileURL(bundle).href);

/** A captured proactive adapter: records exactly what would hit the wire. */
function managerWithCapture() {
	const captured = [];
	const manager = new IMAdapterManager({}, { all: () => ({}) }, {});
	manager.active.set("dingtalk", {
		channel: "dingtalk",
		metadata: { displayName: "capture", capabilities: { proactive: true } },
		egressAudience: () => "restricted",
		push: async (conversationId, text) => {
			captured.push({ conversationId, text });
			return { ok: true };
		},
	});
	return { manager, captured };
}

const FAILURE_WITH_INTERNAL =
	"本次未成功（部分补推未生效：43/84 条未见次数/状态变化），已记 daily_run.log，不通知群。";

test("group background failure keeps its reason but drops the internal clause", async () => {
	const { manager, captured } = managerWithCapture();
	const result = await manager.pushToConversation("dt:group:g1", FAILURE_WITH_INTERNAL, { kind: "work-result" });
	assert.equal(result.ok, true);
	assert.equal(captured.length, 1, "the failure is still delivered to the group");
	const sent = captured[0].text;
	assert.ok(sent.includes("本次未成功"), "the failure reason survives");
	assert.ok(sent.includes("43/84"), "the evidence numbers survive");
	assert.ok(!sent.includes("不通知群"), "the internal delivery instruction is gone");
	assert.ok(!sent.includes("daily_run.log"), "the internal run-log bookkeeping is gone");
});

test("foreground chat answers about notification are NOT rewritten", async () => {
	const { manager, captured } = managerWithCapture();
	const answer = "这个任务不会通知群，只会在单聊里发给你。";
	await manager.pushToConversation("dt:group:g1", answer, { kind: "chat" });
	assert.equal(captured[0].text, answer, "a legitimate answer must survive verbatim");
});

test("1:1 background pushes are out of scope (group-only ruling)", async () => {
	const { manager, captured } = managerWithCapture();
	await manager.pushToConversation("dt:staff-1", FAILURE_WITH_INTERNAL, { kind: "scheduled-result" });
	assert.equal(captured[0].text, FAILURE_WITH_INTERNAL, "single chat keeps the original text");
});

// ── Pure policy: what counts as internal, and what must survive ──────────────

test("policy: failure reason and evidence survive; policy + run-log clauses go", () => {
	const out = stripInternalDeliveryNarration(FAILURE_WITH_INTERNAL);
	assert.equal(out.removed, 2);
	assert.equal(out.text, "本次未成功（部分补推未生效：43/84 条未见次数/状态变化）。");
});

test("policy: a deliverable file name is information, not internal bookkeeping", () => {
	for (const text of [
		"明细已写入 report.xlsx，请查收。",
		"日报已写入 日报.md。",
		"结果已写入 out.csv。",
	]) {
		const out = stripInternalDeliveryNarration(text);
		assert.equal(out.removed, 0, `untouched: ${text}`);
		assert.equal(out.text, text);
	}
});

test("policy: ordinary prose and markdown tables keep their exact bytes", () => {
	const table = "| 单位 | 状态 |\n|---|---|\n| 示例单位 | 未推送 |\n\n巡检完成，未发现异常。";
	assert.deepEqual(stripInternalDeliveryNarration(table), { text: table, removed: 0 });
	const link = "报告已生成：https://example.com/r.xlsx，请查收。";
	assert.deepEqual(stripInternalDeliveryNarration(link), { text: link, removed: 0 });
});

test("policy: a nested policy phrase is removed without destroying its clause", () => {
	const text = "本次未成功（部分补推未生效，不通知群），已记 run.log。";
	const out = stripInternalDeliveryNarration(text);
	// The failure reason and its bracket survive; only the internal parts go.
	assert.ok(out.text.includes("本次未成功"), "the reason is never dropped with the phrase");
	assert.ok(out.text.includes("（部分补推未生效）"), "brackets stay balanced and keep the evidence");
	assert.ok(!out.text.includes("不通知群"), "the nested phrase is still removed");
	assert.ok(!out.text.includes("run.log"));
	assert.equal(out.removed, 2);
});

test("policy: an internal-only message still delivers a neutral line", () => {
	const out = stripInternalDeliveryNarration("已记 daily_run.log，不通知群。");
	assert.equal(out.removed, 2);
	assert.equal(out.text, INTERNAL_ONLY_NOTICE);
	assert.ok(!out.text.includes("成功") && !out.text.includes("失败"), "claims neither outcome");
});

test("policy: multi-paragraph report keeps its other paragraphs", () => {
	const text = "日志已由脚本写入（末行 17:01:53 的 VERDICT FAIL 记录，与本轮一致），无需补写。\n\n[后台] 例：本次未成功（43/84 条未见变化），已记 daily_run.log，不通知群。";
	const out = stripInternalDeliveryNarration(text);
	assert.ok(out.text.includes("VERDICT FAIL"), "the first paragraph survives");
	assert.ok(out.text.includes("本次未成功"), "the failure survives");
	assert.ok(!out.text.includes("不通知群") && !out.text.includes("daily_run.log"));
});

test("policy: stripping is idempotent", () => {
	const once = stripInternalDeliveryNarration(FAILURE_WITH_INTERNAL);
	const twice = stripInternalDeliveryNarration(once.text);
	assert.equal(twice.removed, 0);
	assert.equal(twice.text, once.text);
});

test("scope: background kinds are recognised, foreground kinds are not", () => {
	for (const kind of ["work-result", "work-progress", "work-notice", "worker-result", "worker-progress", "scheduled-result", "scheduled-progress", "scheduled-heartbeat", "scheduled-note", "durable-recovered"]) {
		assert.equal(isBackgroundDeliveryKind(kind), true, kind);
	}
	for (const kind of ["chat", "chat-progress", "task-plan", "file", undefined]) {
		assert.equal(isBackgroundDeliveryKind(kind), false, String(kind));
	}
	assert.equal(isGroupConversation("dt:group:g1"), true);
	assert.equal(isGroupConversation("dt:staff-1"), false);
});

test("every group background kind is cleaned through the real push path", async () => {
	for (const kind of ["work-progress", "work-notice", "worker-result", "worker-progress", "scheduled-result", "scheduled-progress", "scheduled-heartbeat", "scheduled-note", "durable-recovered"]) {
		const { manager, captured } = managerWithCapture();
		await manager.pushToConversation("dt:group:g1", FAILURE_WITH_INTERNAL, { kind });
		assert.ok(!captured[0].text.includes("不通知群"), `cleaned for kind=${kind}`);
		assert.ok(captured[0].text.includes("本次未成功"), `reason kept for kind=${kind}`);
	}
});

test("an unkinded push is out of scope (no silent widening)", async () => {
	const { manager, captured } = managerWithCapture();
	await manager.pushToConversation("dt:group:g1", FAILURE_WITH_INTERNAL, {});
	assert.equal(captured[0].text, FAILURE_WITH_INTERNAL, "unknown provenance is not rewritten");
});
