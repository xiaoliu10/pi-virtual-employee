/**
 * Recall-decay sweep against the REAL KnowledgeContentStore SQL (2026-11-24).
 * Pins the exact housekeeping boundaries the user ruled on:
 *  - zero-recall + cold past archive window → soft archive (chunks dropped,
 *    row recoverable via restoreEntry);
 *  - archived + zero-recall + cold past delete window → hard delete;
 *  - ANY recall (hit_count > 0) is never archived or deleted, regardless of age;
 *  - entries still inside their window are left untouched.
 * Run with `node --test scripts/test-recall-decay.mjs`.
 */
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const dir = await mkdtemp(join(root, "node_modules/.recall-decay-test-"));
after(() => rm(dir, { recursive: true, force: true }));
const bundle = join(dir, "store.mjs");
await build({
	stdin: { contents: `export * from "${join(root, "src/knowledge/store.ts")}";`, resolveDir: root, loader: "ts" },
	outfile: bundle,
	bundle: true,
	platform: "node",
	format: "esm",
	packages: "external",
});
const { KnowledgeContentStore } = await import(pathToFileURL(bundle).href);

const DAY = 24 * 60 * 60 * 1000;
const MANUAL = "manual";

function freshStore() {
	const db = new DatabaseSync(":memory:");
	db.exec(`
		CREATE TABLE kb_entries (
			id TEXT PRIMARY KEY, title TEXT, tags TEXT, content TEXT,
			origin TEXT, confidence REAL, version INTEGER DEFAULT 1, lineage TEXT,
			archived INTEGER DEFAULT 0, review_status TEXT DEFAULT 'approved',
			memory_scope TEXT, memory_owner TEXT, memory_summary TEXT,
			hit_count INTEGER NOT NULL DEFAULT 0, last_used_at INTEGER,
			created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
		);
		CREATE TABLE kb_chunks (
			id TEXT PRIMARY KEY, source TEXT NOT NULL, source_id TEXT,
			title TEXT, tags TEXT, content TEXT NOT NULL,
			chunk_index INTEGER, embed_status TEXT DEFAULT 'pending',
			created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
		);
		CREATE INDEX idx_kb_chunks_source ON kb_chunks(source, source_id);
	`);
	// node:sqlite has no better-sqlite3-style .transaction(); pass-through shim.
	db.transaction = (fn) => (...args) => fn(...args);
	const store = new KnowledgeContentStore(db);
	return { db, store };
}

const chunkCount = (db, id) =>
	db.prepare("SELECT COUNT(*) AS n FROM kb_chunks WHERE source = ? AND source_id = ?").get(MANUAL, id).n;
const row = (db, id) => db.prepare("SELECT * FROM kb_entries WHERE id = ?").get(id);

/** Backdate both clocks; optionally mark recalled. */
function age(db, id, ageDays, { hits = 0, archived = false } = {}) {
	const ts = Date.now() - ageDays * DAY;
	db.prepare(
		"UPDATE kb_entries SET created_at = ?, updated_at = ?, last_used_at = ?, hit_count = ?, archived = ? WHERE id = ?",
	).run(ts, ts, hits > 0 ? ts : null, hits, archived ? 1 : 0, id);
}

test("cold zero-recall entry is soft-archived, drops chunks, and restores", () => {
	const { db, store } = freshStore();
	const r = store.saveMemoryFact({ title: "冷门流程", content: "一条很久没用上的流程说明。", scope: null, owner: null });
	age(db, r.id, 120);
	assert.equal(chunkCount(db, r.id) >= 1, true, "entry starts indexed");

	const { archived, deleted } = store.applyRecallDecay(90, 30);
	assert.deepEqual(archived, [r.id]);
	assert.deepEqual(deleted, []);
	assert.equal(row(db, r.id).archived, 1, "soft-archived, row retained");
	assert.equal(chunkCount(db, r.id), 0, "chunks dropped so retrieval skips it");

	store.restoreEntry(r.id);
	assert.equal(row(db, r.id).archived, 0, "archived entry is recoverable");
	assert.equal(chunkCount(db, r.id) >= 1, true, "restore rebuilds chunks");
});

test("long-archived zero-recall entry is hard-deleted", () => {
	const { db, store } = freshStore();
	const r = store.saveMemoryFact({ title: "归档冷数据", content: "早就归档且一直没用。", scope: null, owner: null });
	// Archived 60 days ago, well past the 30-day delete window.
	age(db, r.id, 200, { archived: true });
	db.prepare("UPDATE kb_entries SET updated_at = ?, last_used_at = ? WHERE id = ?")
		.run(Date.now() - 60 * DAY, Date.now() - 60 * DAY, r.id);

	const { archived, deleted } = store.applyRecallDecay(90, 30);
	assert.deepEqual(deleted, [r.id]);
	assert.deepEqual(archived, []);
	assert.equal(row(db, r.id), undefined, "row hard-deleted");
});

test("a recalled entry is never archived or deleted no matter how old", () => {
	const { db, store } = freshStore();
	const active = store.saveMemoryFact({ title: "常被召回", content: "经常命中的高价值事实。", scope: null, owner: null });
	age(db, active.id, 400, { hits: 12 });
	const archivedOld = store.saveMemoryFact({ title: "归档但被召回过", content: "归档条目但历史上命中过。", scope: null, owner: null });
	age(db, archivedOld.id, 400, { hits: 2, archived: true });

	const { archived, deleted } = store.applyRecallDecay(90, 30);
	assert.deepEqual(archived, [], "recalled active entry kept");
	assert.deepEqual(deleted, [], "recalled archived entry kept");
	assert.equal(row(db, active.id).archived, 0);
	assert.ok(row(db, archivedOld.id), "recalled archived row survives");
});

test("entries inside the window stay untouched (both active and archived)", () => {
	const { db, store } = freshStore();
	const warm = store.saveMemoryFact({ title: "较新条目", content: "才 10 天。", scope: null, owner: null });
	age(db, warm.id, 10);
	const recentlyArchived = store.saveMemoryFact({ title: "刚归档", content: "归档 5 天，还在保留期。", scope: null, owner: null });
	age(db, recentlyArchived.id, 100, { archived: true });
	db.prepare("UPDATE kb_entries SET updated_at = ?, last_used_at = ? WHERE id = ?")
		.run(Date.now() - 5 * DAY, Date.now() - 5 * DAY, recentlyArchived.id);

	const { archived, deleted } = store.applyRecallDecay(90, 30);
	assert.deepEqual(archived, []);
	assert.deepEqual(deleted, []);
	assert.equal(row(db, warm.id).archived, 0);
	assert.ok(row(db, recentlyArchived.id), "recently archived row retained past the delete window");
});

test("a cold-created but recently touched active entry is not archived", () => {
	const { db, store } = freshStore();
	const r = store.saveMemoryFact({ title: "老条目新修订", content: "创建很久，但最近被整理修订过。", scope: null, owner: null });
	// Old created_at, recent updated_at / last_used_at.
	db.prepare("UPDATE kb_entries SET created_at = ?, updated_at = ?, last_used_at = ? WHERE id = ?")
		.run(Date.now() - 120 * DAY, Date.now() - 5 * DAY, Date.now() - 5 * DAY, r.id);

	const { archived } = store.applyRecallDecay(90, 30);
	assert.deepEqual(archived, [], "the touch-based gate must protect a refined entry");
});
