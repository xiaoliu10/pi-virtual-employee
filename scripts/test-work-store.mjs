/** Real SQL via node:sqlite; never load/rebuild the Electron native addon. */
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const tmp = await mkdtemp(join(root, "node_modules/.work-store-test-"));
after(() => rm(tmp, { recursive: true, force: true }));
await build({ entryPoints: [join(root, "src/db/work-item-store.ts")], outfile: join(tmp, "store.mjs"), bundle: true, platform: "node", format: "esm", packages: "external" });
const { WorkItemStore, WORK_FIELD_MAX_CHARS } = await import(pathToFileURL(join(tmp, "store.mjs")));
const schema = (await readFile(join(root, "src/db/sqlite.ts"), "utf8")).match(/CREATE TABLE IF NOT EXISTS work_items \([\s\S]*?\);/)[0];
function fixture(t) {
	const db = new DatabaseSync(":memory:");
	db.exec(schema);
	if (!db.prepare("PRAGMA table_info(work_items)").all().some(c => c.name === "answer")) db.exec("ALTER TABLE work_items ADD COLUMN answer TEXT");
	t.after(() => db.close());
	return { db, store: new WorkItemStore({ prepare: (sql) => db.prepare(sql) }) };
}
test("origin column added AFTER first insert is picked up on the next insert (no stale probe)", t => {
	// Review P2: caching the first probe let a store opened against a LEGACY table
	// (no origin column) drop origin forever, even after the migration added the
	// column in the same process — inserts kept writing NULL and reads fell back
	// to the forgeable note.
	const db = new DatabaseSync(":memory:");
	const legacySchema = schema.replace(/\n\s*origin\s+TEXT,/, "");
	assert.ok(!/\n\s*origin\s+TEXT,/.test(legacySchema), "fixture really lacks the column");
	db.exec(legacySchema);
	// `answer` rides the same migration; add it so only `origin` is under test.
	if (!db.prepare("PRAGMA table_info(work_items)").all().some((c) => c.name === "answer")) {
		db.exec("ALTER TABLE work_items ADD COLUMN answer TEXT");
	}
	const store = new WorkItemStore({ prepare: (sql) => db.prepare(sql) });
	t.after(() => db.close());

	const first = store.create({ title: "t1", goal: "g", origin: "injected", status: "queued" });
	assert.equal(first.origin, null, "returned row reflects what was actually persisted (no column)");

	db.exec("ALTER TABLE work_items ADD COLUMN origin TEXT");

	const second = store.create({ title: "t2", goal: "g", origin: "injected", status: "queued" });
	assert.equal(second.origin, "injected", "the SAME store instance must see the new column");
	const persisted = db.prepare("SELECT origin FROM work_items WHERE id = ?").get(second.id);
	assert.equal(persisted.origin, "injected", "origin must land in the DB after the late migration, not silently NULL");
});

function create(store, status = "proposed") { return store.create({ title: "月末对账", goal: "核对流水", status, createdBy: "proposer", originConversation: "dt:source" }); }

test("confirm atomically records confirming admin and queues only proposals", t => {
	const { store } = fixture(t);
	const item = create(store);
	assert.equal(store.confirm(item.id, ""), undefined);
	const confirmed = store.confirm(item.id, "verified-admin");
	assert.equal(confirmed.status, "queued");
	assert.equal(confirmed.created_by, "verified-admin");
	assert.equal(store.confirm(item.id, "other-admin"), undefined);
	assert.equal(store.get(item.id).created_by, "verified-admin");
});

test("queued confirmations and due items selected FIFO; future and blocked items excluded", t => {
	const { db, store } = fixture(t);
	const due = create(store, "scheduled");
	const queued = create(store, "queued");
	const future = create(store, "scheduled");
	create(store, "waiting_human"); create(store, "proposed");
	db.prepare("UPDATE work_items SET next_check_at = ? WHERE id = ?").run(100, due.id);
	db.prepare("UPDATE work_items SET updated_at = ? WHERE id = ?").run(200, queued.id);
	db.prepare("UPDATE work_items SET next_check_at = ? WHERE id = ?").run(500, future.id);
	assert.deepEqual(store.listDue(300).map(i => i.id), [due.id, queued.id]);
	assert.equal(store.nextWakeAt(), 100);
	assert.ok(store.claim(due.id, 300));
	assert.equal(store.claim(due.id, 300), undefined);
	assert.equal(store.claim(future.id, 300), undefined);
	assert.equal(store.nextWakeAt(), 500);
	assert.deepEqual(store.listByStatus(), []);
});

test("startup working recovery waits human without consuming answer or notebook", t => {
	const { db, store } = fixture(t);
	const item = create(store, "working");
	store.setField(item.id, "conditions", "勿重复扣款");
	store.addLesson(item.id, "先核查付款结果");
	db.prepare("UPDATE work_items SET answer = ? WHERE id = ?").run("已审批", item.id);
	store.recoverWorking();
	const recovered = store.get(item.id);
	assert.equal(recovered.status, "waiting_human");
	assert.equal(recovered.answer, "已审批");
	assert.match(recovered.question, /核查/);
	assert.equal(recovered.conditions, "勿重复扣款");
	assert.equal(store.claim(item.id, Date.now()), undefined);
});

test("resume atomically stages answer ONLY waiting_human; failed sends retain it", t => {
	const { store } = fixture(t);
	const item = create(store, "waiting_human");
	assert.equal(store.resume(item.id, "财务已审批").status, "queued");
	assert.equal(store.get(item.id).answer, "财务已审批");
	assert.equal(store.resume(item.id, "覆盖攻击"), undefined);
	assert.equal(store.get(item.id).answer, "财务已审批");
	store.claim(item.id, Date.now());
	store.clearAnswer(item.id, "错误答案");
	assert.equal(store.get(item.id).answer, "财务已审批");
	store.setStatus(item.id, "waiting_human", "发送失败", null);
	store.resume(item.id); // retry without replacing retained answer
	store.claim(item.id, Date.now());
	store.clearAnswer(item.id, "财务已审批");
	assert.equal(store.get(item.id).answer, null);
});

test("terminal states survive late runner/tool writes, cancel, confirm and resume", t => {
	const { store } = fixture(t);
	for (const terminal of ["done", "cancelled"]) {
		const item = create(store, "working");
		store.setField(item.id, "progress", "原笔记");
		store.setStatus(item.id, terminal, null, null);
		store.setStatus(item.id, "scheduled", null, Date.now());
		store.setStatus(item.id, "waiting_human", "晚到结果", null);
		store.setField(item.id, "progress", "晚到笔记");
		store.addLesson(item.id, "晚到经验");
		store.cancel(item.id);
		assert.equal(store.resume(item.id, "继续"), undefined);
		assert.equal(store.confirm(item.id, "admin"), undefined);
		assert.equal(store.get(item.id).status, terminal);
		assert.equal(store.get(item.id).progress, "原笔记");
		assert.equal(store.get(item.id).lessons, null);
	}
});

test("generic status writes cannot bypass admin confirm or explicit human resume", t => {
	const { store } = fixture(t);
	for (const status of ["proposed", "waiting_human"]) {
		const item = create(store, status);
		store.setStatus(item.id, "queued", null, null);
		store.setStatus(item.id, "scheduled", null, 1);
		assert.equal(store.get(item.id).status, status);
	}
});

test("fixed_streak only moves while scheduled; reason persists and clears with state", t => {
	const { store } = fixture(t);
	const item = create(store);
	store.confirm(item.id, "admin");
	store.setFixedStreak(item.id, 5);
	assert.equal(store.get(item.id).fixed_streak, 0, "queued items carry no streak");
	assert.equal(store.get(item.id).kicked_off, 0, "not kicked off before the first window");
	const working = store.claim(item.id, Date.now());
	assert.equal(working.status, "working");
	assert.equal(working.kicked_off, 1, "claim durably marks the first window");
	assert.equal(store.get(item.id).kicked_off, 1);
	store.setStatus(item.id, "scheduled", null, Date.now() + 3_600_000, "等晚间批次");
	assert.equal(store.get(item.id).next_check_reason, "等晚间批次");
	store.setFixedStreak(item.id, 3);
	assert.equal(store.get(item.id).fixed_streak, 3);
	store.setStatus(item.id, "waiting_human", "需要人工", null);
	assert.equal(store.get(item.id).status, "scheduled", "only the runner (from working) may leave scheduled");
	// Real runner path: the due scheduled item is claimed back to working, then paused.
	const again = store.claim(item.id, Date.now() + 7_200_000);
	assert.equal(again.status, "working");
	store.setStatus(item.id, "waiting_human", "需要人工", null);
	assert.equal(store.get(item.id).next_check_reason, null, "stale reason must not survive into waiting_human");
	assert.equal(store.get(item.id).fixed_streak, 3, "streak number is retained but only read on scheduled wake");
});

test("admin setSchedule reschedules queued/waiting_human/scheduled; working and terminal refuse", t => {
	const { store } = fixture(t);
	const item = create(store);
	store.confirm(item.id, "admin");
	const at = Date.now() + 3_600_000;
	const scheduled = store.setSchedule(item.id, at, "等晚间批次");
	assert.equal(scheduled.status, "scheduled");
	assert.equal(scheduled.next_check_at, at);
	assert.equal(scheduled.next_check_reason, "等晚间批次");
	assert.equal(scheduled.question, null);
	// Admin replacing the schedule RESETS the routine meter: a stale streak plus
	// one follow-up at the admin's new time must not fire a false warning
	// (Copilot review 2026-10-02).
	assert.equal(scheduled.fixed_streak, 0);
	// COALESCE: rescheduling without a new reason keeps the stored one.
	assert.equal(store.setSchedule(item.id, at + 60_000).next_check_reason, "等晚间批次");
	// queued → waiting_human (via the real runner path) → scheduled again.
	assert.ok(store.claim(item.id, at + 60_000));
	store.setStatus(item.id, "waiting_human", "需要人工", null);
	const fromWaiting = store.setSchedule(item.id, at + 60_000, "改等批次");
	assert.equal(fromWaiting.status, "scheduled");
	assert.equal(fromWaiting.question, null);
	assert.equal(fromWaiting.next_check_reason, "改等批次", "an explicit new reason replaces the old one");
	// A mid-window reschedule would fight the runner: working refuses.
	assert.ok(store.claim(item.id, at + 60_000));
	assert.equal(store.setSchedule(item.id, at + 120_000, "改期攻击"), undefined);
	assert.equal(store.get(item.id).status, "working");
	assert.equal(store.get(item.id).next_check_at, null);
	// Terminal states are untouchable.
	store.setStatus(item.id, "done", null, null);
	assert.equal(store.setSchedule(item.id, at + 180_000), undefined);
	assert.equal(store.get(item.id).status, "done");
	assert.equal(store.get(item.id).fixed_streak, 0, "setSchedule never touches the streak meter");
});

test("admin pause turns queued/scheduled/working into waiting_human with the marker question", t => {
	for (const [status, reason, expected] of [
		["queued", "先核对口径", "管理员暂停：先核对口径"],
		["scheduled", "", "管理员暂停：管理员主动暂停"],
		["working", undefined, "管理员暂停：管理员主动暂停"],
	]) {
		const { store } = fixture(t);
		const item = create(store, status);
		const paused = store.pause(item.id, reason);
		assert.equal(paused.status, "waiting_human");
		assert.equal(paused.question, expected);
		assert.equal(paused.next_check_at, null, "pause clears any pending follow-up");
		assert.equal(paused.next_check_reason, null);
		// Already paused (waiting_human) refuses: no double-pause overwrite.
		assert.equal(store.pause(item.id, "重复暂停"), undefined);
		assert.equal(store.get(item.id).question, expected);
	}
});

test("pause refuses proposed and terminal states", t => {
	for (const status of ["proposed", "done", "cancelled"]) {
		const { store } = fixture(t);
		const item = create(store, status);
		assert.equal(store.pause(item.id), undefined);
		assert.equal(store.get(item.id).status, status);
	}
});

test("setField clamps free-text notebook fields to the shared storage ceiling", t => {
	const { store } = fixture(t);
	const item = create(store, "working");
	const exact = "条".repeat(WORK_FIELD_MAX_CHARS);
	assert.equal(store.setField(item.id, "conditions", exact).conditions.length, WORK_FIELD_MAX_CHARS, "exactly at the ceiling is kept whole");
	const over = "条".repeat(WORK_FIELD_MAX_CHARS + 1);
	assert.equal(store.setField(item.id, "conditions", over).conditions.length, WORK_FIELD_MAX_CHARS, "the DB row is the hard backstop and clamps, never errors");
});

test("setField accepts admin rewrites of title/goal but never terminal rows", t => {
	const { store } = fixture(t);
	const item = create(store, "working");
	assert.equal(store.setField(item.id, "title", "新标题").title, "新标题");
	assert.equal(store.setField(item.id, "goal", "新目标").goal, "新目标");
	store.setStatus(item.id, "done", null, null);
	assert.equal(store.setField(item.id, "title", "晚到改写").title, "新标题", "terminal rows ignore late rewrites");
	assert.equal(store.get(item.id).title, "新标题");
});

test("setSchedule and pause notify subscribers so the service wakes immediately", t => {
	const { store } = fixture(t);
	const item = create(store, "queued");
	const events = [];
	store.subscribe((id) => events.push(id));
	store.setSchedule(item.id, Date.now() + 60_000);
	store.pause(item.id);
	assert.deepEqual(events, [item.id, item.id]);
});

test("create persists resident flag (常驻巡检)", (t) => {
	const { db, store } = fixture(t);
	const plain = store.create({ title: "一次性修复", goal: "修完即止" });
	const resident = store.create({ title: "每日对账巡检", goal: "持续巡检", resident: true });
	assert.equal(plain.resident, 0);
	assert.equal(resident.resident, 1);
	// re-read from disk: column really persisted
	const back = db.prepare("SELECT resident FROM work_items WHERE id = ?").get(resident.id);
	assert.equal(back.resident, 1);
});

test("delete only removes TERMINAL items; live items are refused (field 2026-10-18)", (t) => {
	const { db, store } = fixture(t);
	const done = store.create({ title: "已完成", goal: "g", status: "done" });
	const cancelled = store.create({ title: "已取消", goal: "g" });
	store.cancel(cancelled.id);
	const live = store.create({ title: "进行中", goal: "g", status: "scheduled" });
	assert.equal(store.delete(live.id), undefined, "live items must not be deletable");
	assert.equal(store.get(live.id).status, "scheduled");
	assert.ok(store.delete(done.id), "done item deletable");
	assert.ok(store.delete(cancelled.id), "cancelled item deletable");
	assert.equal(store.get(done.id), undefined);
	assert.equal(store.get(cancelled.id), undefined);
	assert.equal(store.get(live.id).id, live.id);
	// unknown id is a no-op, not a crash
	assert.equal(store.delete("nope"), undefined);
	// deleted rows ignore every later write (no zombie resurrection)
	assert.equal(store.setField(done.id, "goal", "复活"), undefined);
	assert.equal(store.addLesson(done.id, "复活"), undefined);
	assert.equal(store.setStatus(done.id, "scheduled", null, null)?.id, undefined);
	assert.equal(store.get(done.id), undefined);
});

// ─────────────────────────────────────────────────────────────────────────────
// SCHEMA/MIGRATION PARITY.
//
// Field 2026-11-04 (release-blocking): `priority` was added to CREATE TABLE but
// forgotten in the ALTER-migration block in sqlite.ts. Every EXISTING profile —
// whose work_items table predates 0.2.190 — therefore had no such column, and
// the first lifecycle write threw "no such column: priority" right after the
// upgrade (while chatDispatch had just defaulted to ON). Nothing caught it
// because every test fixture builds the table from CREATE TABLE, which always
// has the new column; only an UPGRADE from an old table exercises the ALTER path.
//
// This test reproduces that upgrade: build the OLD table (a frozen snapshot of
// the pre-0.2.190 shape), run the real migrateWorkItems() from sqlite.ts, and
// assert every column declared in CREATE TABLE now exists.
// ─────────────────────────────────────────────────────────────────────────────

/** Frozen pre-0.2.190 work_items shape — columns added later must be absent. */
const LEGACY_WORK_ITEMS = `CREATE TABLE work_items (
	id TEXT PRIMARY KEY, title TEXT NOT NULL, goal TEXT NOT NULL, conditions TEXT,
	progress TEXT, lessons TEXT, origin_conversation TEXT, origin_note TEXT,
	status TEXT NOT NULL DEFAULT 'proposed', question TEXT, next_check_at INTEGER,
	next_check_reason TEXT, fixed_streak INTEGER NOT NULL DEFAULT 0,
	timeout_streak INTEGER NOT NULL DEFAULT 0, max_minutes INTEGER,
	fallback_streak INTEGER NOT NULL DEFAULT 0, last_remind_at INTEGER,
	remind_count INTEGER NOT NULL DEFAULT 0, cadence_ms INTEGER,
	kicked_off INTEGER NOT NULL DEFAULT 0, created_by TEXT, created_channel TEXT,
	resident INTEGER NOT NULL DEFAULT 0, answer TEXT,
	created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);`;

const sqliteBundle = join(tmp, "sqlite.mjs");
await build({
	stdin: { contents: `export { migrateWorkItems } from "./src/db/sqlite.ts";`, resolveDir: root, loader: "ts" },
	outfile: sqliteBundle, bundle: true, platform: "node", format: "esm", packages: "external",
});
const { migrateWorkItems } = await import(pathToFileURL(sqliteBundle).href);

test("upgrading a pre-0.2.190 database yields EVERY column declared in CREATE TABLE", t => {
	const db = new DatabaseSync(":memory:");
	t.after(() => db.close());
	db.exec(LEGACY_WORK_ITEMS);
	// Sanity: the legacy table really is missing priority, or this test proves nothing.
	assert.equal(db.prepare("PRAGMA table_info(work_items)").all().some(c => c.name === "priority"), false);

	migrateWorkItems(db);

	const after = new Set(db.prepare("PRAGMA table_info(work_items)").all().map(c => c.name));
	// Every column CREATE TABLE declares must survive the upgrade path.
	const fresh = new DatabaseSync(":memory:");
	t.after(() => fresh.close());
	fresh.exec(schema);
	const declared = fresh.prepare("PRAGMA table_info(work_items)").all().map(c => c.name);
	const missing = declared.filter(name => !after.has(name));
	assert.deepEqual(missing, [], `columns lost on upgrade: ${missing.join(", ")}`);
	// ...including the one that actually broke the release.
	assert.ok(after.has("priority"), "priority must exist after upgrading a legacy database");
});
