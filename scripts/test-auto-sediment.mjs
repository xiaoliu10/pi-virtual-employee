/**
 * Verbatim auto-sedimentation pure logic (2026-11-24). The feature stores what a
 * person said VERBATIM (no LLM), so these tests pin the mechanical pieces:
 * engine-suffix stripping, mechanical title building, an admission gate whose
 * ONLY refusals are empty/secret, and the unchanged recall-decay classification.
 * Run with `node --test scripts/test-auto-sediment.mjs`.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";
import { mkdtemp, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const dir = await mkdtemp(join(root, "node_modules/.auto-sediment-test-"));
const bundle = join(dir, "auto-sediment.mjs");
await build({
	stdin: {
		contents: `export * from "${join(root, "src/knowledge/auto-sediment.ts")}";`,
		resolveDir: root,
		loader: "ts",
	},
	outfile: bundle,
	bundle: true,
	platform: "node",
	format: "esm",
	packages: "external",
});
const {
	stripSystemSuffixes,
	buildRawMemoryTitle,
	admitRawUserInput,
	classifyRecallDecay,
	DEFAULT_RECALL_DECAY,
	RAW_TITLE_CHAR_CAP,
} = await import(pathToFileURL(bundle).href);
test.after(() => rm(dir, { recursive: true, force: true }));

const DAY = 24 * 60 * 60 * 1000;
const now = Date.parse("2026-11-24T12:00:00.000Z");

// --- stripSystemSuffixes ----------------------------------------------------

test("stripSystemSuffixes removes engine-appended image and mid-turn notes", () => {
	assert.equal(stripSystemSuffixes("帮我查一下流水\n[附带 3 张图片]"), "帮我查一下流水");
	assert.equal(stripSystemSuffixes("继续处理\n[已接收中途指令（来自群聊），待任务步骤边界处理]"), "继续处理");
	assert.equal(stripSystemSuffixes("  普通消息，没有后缀  "), "普通消息，没有后缀");
});

test("stripSystemSuffixes keeps bracketed text the user actually typed", () => {
	// Only the exact engine suffixes are stripped; a user's own brackets survive.
	assert.equal(stripSystemSuffixes("注意【附带说明】这是我自己写的"), "注意【附带说明】这是我自己写的");
});

// --- buildRawMemoryTitle ----------------------------------------------------

test("buildRawMemoryTitle uses the user's own words, not a summary", () => {
	assert.equal(buildRawMemoryTitle("差旅报销先在 OA 提交申请单"), "差旅报销先在 OA 提交申请单");
	const longText = "这是一条非常非常长的用户输入".repeat(20);
	const title = buildRawMemoryTitle(longText);
	assert.ok(title.endsWith("…"), "an over-cap title is truncated with an ellipsis");
	assert.equal(title.length, RAW_TITLE_CHAR_CAP + 1);
	assert.ok(longText.startsWith(title.slice(0, RAW_TITLE_CHAR_CAP)), "title is a pure prefix of the raw text");
});

test("buildRawMemoryTitle collapses whitespace and newlines", () => {
	assert.equal(buildRawMemoryTitle("第一行\n第二行\t  第三行"), "第一行 第二行 第三行");
});

// --- admitRawUserInput ------------------------------------------------------

test("admitRawUserInput passes ordinary durable and short-lived text alike", () => {
	// No value/short-lived filtering anymore — the user asked for full capture.
	const durable = admitRawUserInput("差旅报销先在 OA 提交申请单，再贴发票。");
	assert.deepEqual(durable, { content: "差旅报销先在 OA 提交申请单，再贴发票。" });
	const shortLived = admitRawUserInput("明天下午三点开会评审这个方案。");
	assert.equal(shortLived.reason, undefined, "short-lived text is still stored verbatim");
	assert.equal(shortLived.content, "明天下午三点开会评审这个方案。");
});

test("admitRawUserInput rejects only empty input and credentials", () => {
	assert.equal(admitRawUserInput("   ").reason, "empty");
	assert.equal(admitRawUserInput("后台登录密码是 hunter2，注意保管。").reason, "secret");
	assert.equal(admitRawUserInput("调用头里带 sk-ABCDEFGH12345678 即可。").reason, "secret");
});

// --- classifyRecallDecay (unchanged lifecycle policy) ----------------------

function entry(over = {}) {
	return {
		id: "e1",
		hitCount: 0,
		createdAt: now - 10 * DAY,
		updatedAt: now - 10 * DAY,
		lastUsedAt: null,
		archived: 0,
		...over,
	};
}

test("classifyRecallDecay never touches a recalled entry, however old", () => {
	const old = entry({ hitCount: 1, createdAt: now - 400 * DAY, updatedAt: now - 400 * DAY });
	assert.equal(classifyRecallDecay(old, DEFAULT_RECALL_DECAY, now), "keep");
	const oldArchived = entry({ hitCount: 3, archived: 1, updatedAt: now - 400 * DAY, lastUsedAt: now - 400 * DAY });
	assert.equal(classifyRecallDecay(oldArchived, DEFAULT_RECALL_DECAY, now), "keep");
});

test("classifyRecallDecay keeps a fresh zero-recall entry", () => {
	assert.equal(classifyRecallDecay(entry({ createdAt: now - 10 * DAY, updatedAt: now - 10 * DAY }), DEFAULT_RECALL_DECAY, now), "keep");
});

test("classifyRecallDecay archives a cold entry past both time gates", () => {
	assert.equal(classifyRecallDecay(entry({ createdAt: now - 120 * DAY, updatedAt: now - 120 * DAY }), DEFAULT_RECALL_DECAY, now), "archive");
});

test("classifyRecallDecay keeps a cold-created but recently touched entry", () => {
	const touched = entry({ createdAt: now - 120 * DAY, updatedAt: now - 5 * DAY, lastUsedAt: now - 5 * DAY });
	assert.equal(classifyRecallDecay(touched, DEFAULT_RECALL_DECAY, now), "keep");
});

test("classifyRecallDecay hard-deletes only an archived entry past the delete window", () => {
	const due = entry({ archived: 1, createdAt: now - 200 * DAY, updatedAt: now - 60 * DAY, lastUsedAt: now - 60 * DAY });
	assert.equal(classifyRecallDecay(due, DEFAULT_RECALL_DECAY, now), "delete");
	const recent = entry({ archived: 1, createdAt: now - 100 * DAY, updatedAt: now - 10 * DAY, lastUsedAt: now - 10 * DAY });
	assert.equal(classifyRecallDecay(recent, DEFAULT_RECALL_DECAY, now), "keep");
});

test("classifyRecallDecay honours a custom window", () => {
	const cfg = { archiveAfterDays: 30, deleteAfterArchivedDays: 7 };
	assert.equal(classifyRecallDecay(entry({ createdAt: now - 31 * DAY, updatedAt: now - 31 * DAY }), cfg, now), "archive");
	assert.equal(classifyRecallDecay(entry({ createdAt: now - 20 * DAY, updatedAt: now - 20 * DAY }), cfg, now), "keep");
});
