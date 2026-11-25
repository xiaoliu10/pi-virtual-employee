/**
 * Verbatim user-input storage (2026-11-24): KnowledgeContentStore.saveRawUserMemory.
 *
 * Pins the contract that distinguishes verbatim sedimentation from the LLM
 * saveMemoryFact path:
 *  - the FULL raw content is kept untruncated even when the mechanical title is
 *    capped;
 *  - dedupe is on full content within a scope/owner and is a NO-OP (never an
 *    overwrite / version bump);
 *  - two different long inputs sharing a title prefix are BOTH kept (the old
 *    title-keyed writeMemoryFact would overwrite one with the other);
 *  - the same content under different scope/owner stays distinct.
 * Real SQL via node:sqlite, same in-memory schema convention as the other
 * knowledge-store tests. Run with `node --test scripts/test-raw-memory-store.mjs`.
 */
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const dir = await mkdtemp(join(root, "node_modules/.raw-memory-test-"));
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
	db.transaction = (fn) => (...args) => fn(...args);
	return { db, store: new KnowledgeContentStore(db) };
}

const PERSON = "person:dingtalk:staff-1";
const count = (db) => db.prepare("SELECT COUNT(*) AS n FROM kb_entries").get().n;
const rows = (db) => db.prepare("SELECT * FROM kb_entries ORDER BY created_at").all();

test("full verbatim content is kept even when the mechanical title is capped", () => {
	const { db, store } = freshStore();
	const long = "差旅报销流程".repeat(40); // > any title cap
	const r = store.saveRawUserMemory({ content: long, title: long.slice(0, 50) + "…", scope: "person", owner: PERSON });
	assert.equal(r.created, true);
	const row = db.prepare("SELECT * FROM kb_entries WHERE id = ?").get(r.id);
	assert.equal(row.content, long, "content stored verbatim and untruncated");
	assert.ok(row.title.length <= 51, "title is the short mechanical handle");
	assert.equal(row.origin, "sediment", "verbatim input carries its own origin so injection can exclude it");
	assert.equal(row.tags, ",memory,");
});

test("an exact repeated message is a no-op (no new row, no overwrite, no version bump)", () => {
	const { db, store } = freshStore();
	const first = store.saveRawUserMemory({ content: "周报用项目符号", title: "周报用项目符号", scope: "person", owner: PERSON });
	const versionAfterFirst = db.prepare("SELECT version FROM kb_entries WHERE id = ?").get(first.id).version;
	const second = store.saveRawUserMemory({ content: "周报用项目符号", title: "周报用项目符号（重复）", scope: "person", owner: PERSON });
	assert.equal(second.created, false, "duplicate content is not a new entry");
	assert.equal(second.id, first.id, "the duplicate resolves to the existing row");
	assert.equal(count(db), 1, "no second row inserted");
	assert.equal(db.prepare("SELECT version FROM kb_entries WHERE id = ?").get(first.id).version, versionAfterFirst, "version untouched");
});

test("different inputs sharing a title prefix are BOTH kept (no prefix-collision overwrite)", () => {
	const { db, store } = freshStore();
	// Two long messages whose first 50 chars coincide but bodies differ.
	const sharedPrefix = "关于生产环境发布窗口的统一规定".padEnd(60, "甲");
	const a = `${sharedPrefix}：仅允许工作日中午发布。`;
	const b = `${sharedPrefix}：紧急修复需双人复核。`;
	const ra = store.saveRawUserMemory({ content: a, title: a.slice(0, 50) + "…", scope: "person", owner: PERSON });
	const rb = store.saveRawUserMemory({ content: b, title: b.slice(0, 50) + "…", scope: "person", owner: PERSON });
	assert.equal(ra.created, true);
	assert.equal(rb.created, true);
	assert.notEqual(ra.id, rb.id, "prefix collision must not merge distinct messages");
	assert.equal(count(db), 2);
	const stored = rows(db).map((r) => r.content);
	assert.ok(stored.includes(a) && stored.includes(b), "both full bodies survive");
});

test("the same content under a different scope/owner stays distinct", () => {
	const { db, store } = freshStore();
	const text = "值班异常先在群里同步";
	const person = store.saveRawUserMemory({ content: text, title: text, scope: "person", owner: PERSON });
	const group = store.saveRawUserMemory({ content: text, title: text, scope: "conversation", owner: "conversation:dt:group-1" });
	const profile = store.saveRawUserMemory({ content: text, title: text, scope: null, owner: null });
	assert.equal(person.created && group.created && profile.created, true);
	assert.equal(count(db), 3, "scope/owner is part of the dedupe identity");
});

test("chunks are indexed so verbatim entries are retrievable", () => {
	const { db, store } = freshStore();
	const r = store.saveRawUserMemory({ content: "对账差异以财务确认口径为准", title: "对账口径", scope: "person", owner: PERSON });
	const chunkN = db.prepare("SELECT COUNT(*) AS n FROM kb_chunks WHERE source = ? AND source_id = ?").get("manual", r.id).n;
	assert.ok(chunkN >= 1, "verbatim memory is chunk-indexed for retrieval");
});
