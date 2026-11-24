/**
 * Auto-sedimentation pure logic (2026-11-24): reply parsing, deterministic
 * admission gate (secrets / short-lived / dedupe) and recall-decay
 * classification. No DB, no clock side effects — every boundary is pinned here
 * so a later tweak cannot silently start persisting credentials or deleting
 * recalled facts. Run with `node --test scripts/test-auto-sediment.mjs`.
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
	parseSedimentReply,
	admitSedimentedFacts,
	classifyRecallDecay,
	DEFAULT_RECALL_DECAY,
} = await import(pathToFileURL(bundle).href);
test.after(() => rm(dir, { recursive: true, force: true }));

const DAY = 24 * 60 * 60 * 1000;
const now = Date.parse("2026-11-24T12:00:00.000Z");

// --- parseSedimentReply -----------------------------------------------------

test("parseSedimentReply reads a plain JSON object", () => {
	const facts = parseSedimentReply('{"facts":[{"title":"T1","content":"C1"},{"title":"T2","content":"C2"}]}');
	assert.deepEqual(facts, [
		{ title: "T1", content: "C1" },
		{ title: "T2", content: "C2" },
	]);
});

test("parseSedimentReply tolerates fenced code and surrounding prose", () => {
	const reply = "好的，结果如下：\n```json\n{\"facts\":[{\"title\":\"T\",\"content\":\"C\"}]}\n```\n以上。";
	assert.deepEqual(parseSedimentReply(reply), [{ title: "T", content: "C" }]);
});

test("parseSedimentReply returns [] for empty / malformed payloads", () => {
	assert.deepEqual(parseSedimentReply(""), []);
	assert.deepEqual(parseSedimentReply("   "), []);
	assert.deepEqual(parseSedimentReply("not json at all"), []);
	assert.deepEqual(parseSedimentReply('{"facts": []}'), []);
	assert.deepEqual(parseSedimentReply('{"wrong": 1}'), []);
});

test("parseSedimentReply drops items missing title or content and trims", () => {
	const reply = '{"facts":[{"title":"  T  ","content":" C "},{"title":"only-title"},{"content":"only-content"},{"title":"","content":""}]}';
	assert.deepEqual(parseSedimentReply(reply), [{ title: "T", content: "C" }]);
});

// --- admitSedimentedFacts ---------------------------------------------------

test("admitSedimentedFacts passes durable, novel, clean facts", () => {
	const { admitted, rejected } = admitSedimentedFacts(
		[{ title: "报销流程", content: "差旅报销需要先在 OA 提交申请单，再贴发票。" }],
		new Set(),
		now,
	);
	assert.equal(admitted.length, 1);
	assert.equal(rejected.length, 0);
});

test("admitSedimentedFacts rejects credentials before any write", () => {
	const { admitted, rejected } = admitSedimentedFacts(
		[
			{ title: "后台密码", content: "后台登录密码是 hunter2，注意保管。" },
			{ title: "接口密钥", content: "调用头里带 sk-ABCDEFGH12345678 即可。" },
		],
		new Set(),
		now,
	);
	assert.equal(admitted.length, 0);
	assert.deepEqual(rejected.map((r) => r.reason), ["secret", "secret"]);
});

test("admitSedimentedFacts rejects short-lived relative-date facts", () => {
	const { admitted, rejected } = admitSedimentedFacts(
		[{ title: "临时安排", content: "明天下午三点开会评审这个方案。" }],
		new Set(),
		now,
	);
	assert.equal(admitted.length, 0);
	assert.equal(rejected[0].reason, "short_lived");
});

test("admitSedimentedFacts rejects exact-title duplicates", () => {
	const existing = new Set(["报销流程"]);
	const { admitted, rejected } = admitSedimentedFacts(
		[
			{ title: "报销流程", content: "另一条同标题事实。" },
			{ title: "全新事实", content: "一条没有出现过的长期事实。" },
		],
		existing,
		now,
	);
	assert.deepEqual(admitted.map((f) => f.title), ["全新事实"]);
	assert.equal(rejected[0].reason, "duplicate");
});

// --- classifyRecallDecay ----------------------------------------------------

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
	const fresh = entry({ createdAt: now - 10 * DAY, updatedAt: now - 10 * DAY });
	assert.equal(classifyRecallDecay(fresh, DEFAULT_RECALL_DECAY, now), "keep");
});

test("classifyRecallDecay archives a cold entry past both time gates", () => {
	const cold = entry({ createdAt: now - 120 * DAY, updatedAt: now - 120 * DAY });
	assert.equal(classifyRecallDecay(cold, DEFAULT_RECALL_DECAY, now), "archive");
});

test("classifyRecallDecay keeps a cold-created but recently touched entry", () => {
	// Old created_at, but updated recently (e.g. merged/refined) — the
	// touch-based gate must prevent archiving purely on age.
	const touched = entry({ createdAt: now - 120 * DAY, updatedAt: now - 5 * DAY, lastUsedAt: now - 5 * DAY });
	assert.equal(classifyRecallDecay(touched, DEFAULT_RECALL_DECAY, now), "keep");
});

test("classifyRecallDecay hard-deletes only an archived entry past the delete window", () => {
	const archivedDue = entry({
		archived: 1,
		createdAt: now - 200 * DAY,
		updatedAt: now - 60 * DAY,
		lastUsedAt: now - 60 * DAY,
	});
	assert.equal(classifyRecallDecay(archivedDue, DEFAULT_RECALL_DECAY, now), "delete");
	const archivedRecent = entry({
		archived: 1,
		createdAt: now - 100 * DAY,
		updatedAt: now - 10 * DAY,
		lastUsedAt: now - 10 * DAY,
	});
	assert.equal(classifyRecallDecay(archivedRecent, DEFAULT_RECALL_DECAY, now), "keep");
});

test("classifyRecallDecay honours a custom window", () => {
	const cfg = { archiveAfterDays: 30, deleteAfterArchivedDays: 7 };
	const cold = entry({ createdAt: now - 31 * DAY, updatedAt: now - 31 * DAY });
	assert.equal(classifyRecallDecay(cold, cfg, now), "archive");
	const stillWarm = entry({ createdAt: now - 20 * DAY, updatedAt: now - 20 * DAY });
	assert.equal(classifyRecallDecay(stillWarm, cfg, now), "keep");
});
