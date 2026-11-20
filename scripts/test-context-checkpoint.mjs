/**
 * Context-checkpoint persistence (P0 2026-11-20, handoff-worker-context-20261109.md).
 *
 * Field root cause: compaction only shrank the in-memory projection — the
 * summary never reached the DB, so every rebuild (restart, durable new
 * execution) re-imported the FULL history and the next request hit the
 * provider wall again (the box's "377 turns" 209k→298k loop).
 *
 * Pinned properties:
 *  1. a recorded checkpoint bounds the CONTEXT view but leaves listMessages
 *     (UI/mining) untouched;
 *  2. checkpoints only advance (a stale pass must not resurface archived rows);
 *  3. rehydrate leads with the checkpoint summary (restart keeps task memory);
 *  4. a durable NEW execution imports summary + kept rows only.
 *
 * Run: npm run test:context-checkpoint (wired into run-all-tests).
 */
import assert from "node:assert/strict";
import { test, after } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { DatabaseSync } from "node:sqlite";
import { Agent } from "@earendil-works/pi-agent-core";
import { fauxProvider, fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";

const dir = await mkdtemp(join(process.cwd(), "node_modules/.checkpoint-test-"));
after(() => rm(dir, { recursive: true, force: true }));
await build({
	stdin: {
		contents: `
			export { HistoryStore } from "./src/db/history-store.ts";
			export { rehydrateMessages } from "./src/engine/context.ts";
			export { COMPACTION_SUMMARY_PREFIX, COMPACTION_SUMMARY_SUFFIX } from "./src/engine/pi-compaction.ts";
			export { DurableRuntime } from "./src/engine/durable/runtime.ts";
		`,
		resolveDir: process.cwd(),
		loader: "ts",
	},
	outfile: join(dir, "checkpoint.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	packages: "external",
});
const { HistoryStore, rehydrateMessages, COMPACTION_SUMMARY_PREFIX, COMPACTION_SUMMARY_SUFFIX, DurableRuntime } = await import(
	pathToFileURL(join(dir, "checkpoint.mjs")).href
);

function makeHistory(t) {
	const db = new DatabaseSync(":memory:");
	db.exec(`
		CREATE TABLE conversations (id TEXT PRIMARY KEY, title TEXT, created_at INTEGER, updated_at INTEGER, origin TEXT NOT NULL DEFAULT 'console', model_supplier_id TEXT, model_model_id TEXT);
		CREATE TABLE messages (id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT, created_at INTEGER NOT NULL);
		CREATE TABLE context_checkpoints (conversation_id TEXT PRIMARY KEY, summary TEXT NOT NULL, tokens_before INTEGER NOT NULL, before_ts INTEGER NOT NULL, boundary_rowid INTEGER NOT NULL, updated_at INTEGER NOT NULL);
	`);
	const history = new HistoryStore(db);
	t.after(() => db.close());
	return history;
}

test("checkpoint bounds the context view; the full table (UI/mining) is untouched", (t) => {
	const history = makeHistory(t);
	const cid = "conv-checkpoint-basic";
	history.ensureConversation(cid, "t");
	const rows = [];
	for (let i = 0; i < 6; i += 1) {
		rows.push(history.appendMessage(cid, i % 2 === 0 ? "user" : "assistant", `轮次 ${i} 的内容`));
	}
	const cut = rows[2].id; // rows 0-1 belong to the summarized head
	history.recordCompaction(cid, "摘要：前三轮已完成登录准备。", 500, cut);
	const view = history.listContextMessages(cid);
	assert.equal(view.checkpoint.summary, "摘要：前三轮已完成登录准备。");
	assert.equal(view.checkpoint.tokensBefore, 500);
	assert.deepEqual(
		view.rows.map((r) => r.content),
		rows.slice(2).map((r) => r.content),
		"only rows at/after the cut survive the context view",
	);
	assert.equal(history.listMessages(cid).length, 6, "the full table (UI/mining) must keep every row");
});

test("checkpoints only advance: a stale pass cannot resurface archived rows", (t) => {
	const history = makeHistory(t);
	const cid = "conv-checkpoint-monotone";
	history.ensureConversation(cid, "t");
	const rows = [];
	for (let i = 0; i < 4; i += 1) rows.push(history.appendMessage(cid, i % 2 === 0 ? "user" : "assistant", `内容 ${i}`));
	history.recordCompaction(cid, "摘要 v2", 300, rows[2].id);
	history.recordCompaction(cid, "过期摘要", 100, rows[0].id); // older cut — must be refused
	const view = history.listContextMessages(cid);
	assert.equal(view.checkpoint.summary, "摘要 v2", "the boundary must not move backwards");
	assert.equal(view.rows.length, 2);
	history.recordCompaction(cid, "摘要 v3", 320, history.appendMessage(cid, "user", "下一轮").id); // advance is fine
	assert.equal(history.listContextMessages(cid).checkpoint.summary, "摘要 v3");
});

test("rehydrate leads with the checkpoint summary: a restart keeps the task memory", (t) => {
	const history = makeHistory(t);
	const cid = "conv-checkpoint-restart";
	history.ensureConversation(cid, "t");
	const rows = [];
	for (let i = 0; i < 6; i += 1) rows.push(history.appendMessage(cid, i % 2 === 0 ? "user" : "assistant", `轮次 ${i}`));
	history.recordCompaction(cid, "重启后必须还记得的目标与结论。", 700, rows[2].id);
	const view = history.listContextMessages(cid);
	const messages = rehydrateMessages(view.rows, view.checkpoint);
	assert.equal(messages[0].role, "compactionSummary", "the checkpoint leads the rebuilt transcript");
	assert.match(messages[0].summary, /重启后必须还记得/);
	assert.equal(messages[0].tokensBefore, 700);
	assert.equal(messages[1].role, "user", "the kept tail still starts on a turn boundary");
	assert.equal(messages[1].content, "轮次 2");
	// A checkpoint with no surviving rows still yields the summary alone.
	const lone = rehydrateMessages([], { summary: "只有摘要。", tokensBefore: 1, beforeTs: Date.now(), updatedAt: Date.now() });
	assert.equal(lone.length, 1);
	assert.equal(lone[0].role, "compactionSummary");
});

test("a durable NEW execution imports the checkpoint view, not the full table", async (t) => {
	const db = new DatabaseSync(":memory:");
	db.exec(`
		CREATE TABLE conversations (id TEXT PRIMARY KEY, title TEXT, created_at INTEGER, updated_at INTEGER, origin TEXT NOT NULL DEFAULT 'console', model_supplier_id TEXT, model_model_id TEXT);
		CREATE TABLE messages (id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT, created_at INTEGER NOT NULL);
		CREATE TABLE context_checkpoints (conversation_id TEXT PRIMARY KEY, summary TEXT NOT NULL, tokens_before INTEGER NOT NULL, before_ts INTEGER NOT NULL, boundary_rowid INTEGER NOT NULL, updated_at INTEGER NOT NULL);
	`);
	const history = new HistoryStore(db);
	t.after(() => db.close());
	const cid = "dingtalk:checkpoint-import";
	history.ensureConversation(cid, "t");
	history.appendMessage(cid, "user", "已归档的早期消息A");
	history.appendMessage(cid, "assistant", "已归档的早期消息B");
	const kept = history.appendMessage(cid, "user", "保留的用户消息");
	history.recordCompaction(cid, "检查点：登录已完成，等待验证码。", 200, kept.id);
	history.appendMessage(cid, "assistant", "保留的答复");

	const faux = fauxProvider();
	faux.setResponses([fauxAssistantMessage("done")]);
	const sessions = new Map();
	const session = (id) => {
		if (!sessions.has(id)) {
			sessions.set(id, new Agent({ streamFn: faux.provider.streamSimple, sessionId: id, initialState: { model: faux.provider.getModels()[0], systemPrompt: "test" } }));
		}
		return sessions.get(id);
	};
	let seen = "";
	const runtime = await DurableRuntime.open({
		userDataDir: dir,
		history,
		session,
		tools: () => [],
		stream: (_id, opts, messages) => {
			for (const m of messages ?? []) {
				seen += typeof m.content === "string" ? m.content : JSON.stringify(m.content);
			}
			return faux.provider.streamSimple(faux.provider.getModels()[0], { messages }, opts);
		},
		withActor: async (_id, _ctx, _text, run) => run(),
		onRecovered: async () => {},
	});
	try {
		const result = await runtime.send(session(cid), "继续", { actor: { senderId: "p1", channel: "dingtalk", chatType: "single" } });
		assert.equal(result.reply, "done");
		assert.match(seen, /检查点：登录已完成/, "the checkpoint summary must reach the model");
		assert.doesNotMatch(seen, /已归档的早期消息A/, "archived rows must NOT reach the model");
		assert.match(seen, /保留的用户消息/, "kept rows still reach the model");
		assert.ok(seen.includes(COMPACTION_SUMMARY_PREFIX.trim().slice(0, 30)), "the summary rides the standard compaction framing");
	} finally {
		await runtime.close();
	}
});
