/**
 * manage_work is a work:<id>-window-only notebook. It must not leak into
 * scheduled-task, worker, or IM tool sets: those contexts have their own
 * conversation history and management surfaces, and a missing task id used to
 * produce a late, confusing refusal after the model had already done the work.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const dir = await mkdtemp(join(root, "node_modules/.work-tool-context-test-"));
const bundle = join(dir, "tools.mjs");
await build({
	stdin: { contents: 'export { buildTools } from "./src/engine/definition.ts";', resolveDir: root, loader: "ts" },
	outfile: bundle,
	bundle: true,
	platform: "node",
	format: "esm",
	packages: "external",
	logLevel: "silent",
});
const { buildTools } = await import(pathToFileURL(bundle).href);

const ITEM_ID = "a1234567-1111-2222-3333-444444444444";
const WORK = `work:${ITEM_ID}`;
const SOURCE = "dt:group:source";
const ACTOR = { senderId: "admin", channel: "scheduler", chatType: "single", text: "继续巡检" };

function fixture(conversationId, originConversationId) {
	const writes = [];
	const item = {
		id: ITEM_ID,
		title: "巡检任务",
		goal: "持续巡检并记录发现",
		conditions: null,
		progress: null,
		lessons: "[]",
		origin_conversation: SOURCE,
		status: "working",
		created_by: "admin",
	};
	const config = {
		all: () => ({
			security: { adminStaffIds: ["admin"], defaultRole: "viewer", people: [] },
			kb: { enabled: false, learn: { enabled: false }, manage: { enabled: false }, research: { enabled: false } },
			browser: { enabled: false },
			computer: { enabled: false },
			scheduler: { enabled: false },
			documents: { enabled: false },
			filesystem: { enabled: false },
			reports: { enabled: false },
			downloads: { enabled: false },
			skills: { disabled: [] },
		}),
	};
	const workItems = {
		get: (id) => (id === ITEM_ID ? item : undefined),
		list: () => [item],
		setField: (id, field, value) => {
			writes.push([id, field, value]);
			item[field === "set_progress" ? "progress" : field] = value;
			return item;
		},
		addLesson: (id, value) => { writes.push([id, "add_lesson", value]); return item; },
	};
	const tools = buildTools({
		config,
		conversationId,
		...(originConversationId ? { originConversationId } : {}),
		resolveActor: (cid) => (cid === conversationId || cid === originConversationId ? ACTOR : undefined),
		work: { items: workItems, fireItem: () => true, mine: async () => ({ scanned: 0, proposals: [] }) },
		kbEnabled: false,
		onSkillsChanged: async () => {},
		listSkills: async () => ({ skills: [], info: [] }),
		onConfigChanged: () => {},
	});
	return { tools, writes, item };
}

test("a real work:<id> window keeps manage_work and can persist progress", async () => {
	const f = fixture(WORK);
	const notebook = f.tools.find((tool) => tool.name === "manage_work");
	assert.ok(notebook, "the owning work window must retain its notebook");
	const result = await notebook.execute("call", { action: "set_progress", content: "已核对现场" });
	assert.equal(result.details.ok, true);
	assert.deepEqual(f.writes, [[ITEM_ID, "set_progress", "已核对现场"]]);
});

for (const [label, conversationId, originConversationId] of [
	["source IM", SOURCE, undefined],
	["scheduled autonomous", "sched:task-1:1730000000000", undefined],
	["chat worker", "worker:task-1", SOURCE],
]) {
	test(`${label} does not expose the work-window notebook`, () => {
		const f = fixture(conversationId, originConversationId);
		assert.equal(f.tools.some((tool) => tool.name === "manage_work"), false, "manage_work must not be offered outside work:<id>");
		assert.ok(f.tools.some((tool) => tool.name === "manage_work_items"), "the management surface remains available where it is valid");
	});
}
