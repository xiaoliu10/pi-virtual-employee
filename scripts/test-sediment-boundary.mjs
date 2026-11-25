/**
 * Verbatim sedimentation boundary (2026-11-24): auto-stored raw user inputs
 * are RETRIEVABLE but never auto-injected into context, and are excluded from
 * the LLM memory-consolidation candidates and protected from recall decay along
 * with manual entries. Model-written 'learned' memory keeps the old injection
 * behaviour. Real SQL via node:sqlite.
 * Run with `node --test scripts/test-sediment-boundary.mjs`.
 */
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const dir = await mkdtemp(join(root, "node_modules/.sediment-boundary-"));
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
const { KnowledgeContentStore, SEDIMENT_ORIGIN } = await import(pathToFileURL(bundle).href);

const DAY = 24 * 60 * 60 * 1000;
const PERSON = "person:dingtalk:staff-1";

function freshStore() {
	const db = new DatabaseSync(":memory:");
	db.exec(`
		CREATE TABLE kb_entries (
			id TEXT PRIMARY KEY, title TEXT, tags TEXT, content TEXT,
			origin TEXT NOT NULL DEFAULT 'manual', confidence REAL, version INTEGER DEFAULT 1, lineage TEXT,
			archived INTEGER DEFAULT 0, review_status TEXT DEFAULT 'approved',
			memory_scope TEXT, memory_owner TEXT, memory_summary TEXT, source_url TEXT,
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

const backdate = (db, id, ageDays) => {
	const ts = Date.now() - ageDays * DAY;
	db.prepare("UPDATE kb_entries SET created_at = ?, updated_at = ? WHERE id = ?").run(ts, ts, id);
};

test("verbatim sediment is excluded from prompt-injection candidates, learned memory is not", () => {
	const { store } = freshStore();
	// Auto-stored raw user input (the feature under test).
	const raw = store.saveRawUserMemory({
		content: "对方原话：每月五号前把对账单发给财务王姐。",
		title: "对方原话：每月五号前把对账单发给财务王姐。",
		scope: "person",
		owner: PERSON,
	});
	// A model-written memory via remember (the legacy injection path).
	const learned = store.saveMemoryFact({
		title: "模型记住的偏好",
		content: "该用户偏好 Excel 格式交付。",
		scope: "person",
		owner: PERSON,
	});

	// recallMemory feeds BOTH the cached system-prompt memory index and the
	// per-turn scoped prefix. Query with terms that match BOTH rows, so any
	// admission difference is due to the origin rule, not relevance filtering.
	const query = "对账单 财务 Excel 交付";
	const recalled = store.recallMemory({ ctx: { personOwner: PERSON }, query, limit: 10 })
		.map((e) => e.id);
	assert.ok(!recalled.includes(raw.id), "verbatim input is never auto-injected even when it matches the query");
	assert.ok(recalled.includes(learned.id), "model-written learned memory is still injected");

	// No-query index mode (the cached system-prompt path) also excludes it.
	const indexed = store.recallMemory({ ctx: { personOwner: PERSON }, query: "", limit: 10 }).map((e) => e.id);
	assert.ok(!indexed.includes(raw.id), "recency index excludes verbatim input");

	// The other injection candidate query (context-ordered index) agrees.
	const contextRows = store.listMemoryForContext({ personOwner: PERSON }, 10).map((e) => e.id);
	assert.ok(!contextRows.includes(raw.id), "listMemoryForContext also excludes verbatim input");
	assert.ok(contextRows.includes(learned.id));
});

test("verbatim sediment remains a normal retrievable memory-tagged entry (tool search path)", () => {
	const { db, store } = freshStore();
	const r = store.saveRawUserMemory({
		content: "生产后台地址是 internal-portal.example，走 VPN。",
		title: "生产后台地址",
		scope: "person",
		owner: PERSON,
	});
	const row = db.prepare("SELECT * FROM kb_entries WHERE id = ?").get(r.id);
	assert.equal(row.origin, SEDIMENT_ORIGIN);
	assert.equal(row.tags, ",memory,", "still tagged memory so the knowledge tool's memory-kind search finds it");
	// Content is verbatim and complete.
	assert.equal(row.content, "生产后台地址是 internal-portal.example，走 VPN。");
	// Chunk-indexed (the FTS/like retrieval tool reads chunks, not the injection query).
	const chunkN = db.prepare("SELECT COUNT(*) AS n FROM kb_chunks WHERE source_id = ?").get(r.id).n;
	assert.ok(chunkN >= 1);
});

test("recall decay archives cold sediment/learned but never a manual entry", () => {
	const { db, store } = freshStore();
	// Cold verbatim sediment → eligible.
	const sediment = store.saveRawUserMemory({ content: "一条很冷的对话原文。", title: "冷原文", scope: null, owner: null });
	backdate(db, sediment.id, 120);
	// Cold manual knowledge → must be protected even with zero recall.
	const manual = store.upsertEntry({ title: "手工录入的制度", content: "公司报销制度全文。", tags: "" });
	backdate(db, manual.id, 120);

	const { archived, deleted } = store.applyRecallDecay(90, 30);
	assert.deepEqual(archived, [sediment.id], "cold auto-sediment is archived");
	assert.deepEqual(deleted, []);
	assert.ok(!archived.includes(manual.id), "manual entries are never auto-decayed");
	assert.equal(db.prepare("SELECT archived FROM kb_entries WHERE id = ?").get(manual.id).archived, 0);
});

test("recall decay manages cold learned but never pending research", () => {
	const { db, store } = freshStore();
	const learned = store.saveLearned({ title: "冷门 learned", content: "很久没用上的自动学习条目。" });
	backdate(db, learned.id, 120);
	const researchId = store.saveResearched({ title: "待评审研究", content: "联网研究待人工确认。" });
	backdate(db, researchId, 120);
	const { archived } = store.applyRecallDecay(90, 30);
	assert.ok(archived.includes(learned.id), "cold learned entry is auto-managed and decays");
	assert.ok(!archived.includes(researchId), "pending research awaits human review, never auto-decayed");
});

test("memory-consolidation candidates never include verbatim sediment", () => {
	const { store } = freshStore();
	const raw = store.saveRawUserMemory({ content: "对话里的一句原文 SENTINEL-SEDIMENT。", title: "SENTINEL", scope: null, owner: null });
	const candidates = store.listConsolidationCandidates(50).map((e) => e.id);
	assert.ok(!candidates.includes(raw.id), "the LLM consolidation pass cannot rewrite/generalize raw input");
});
