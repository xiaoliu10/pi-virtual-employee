import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { mkdtempSync, realpathSync, rmSync, readFileSync, writeFileSync, symlinkSync, statSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { build } from 'esbuild';
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const temp = realpathSync(mkdtempSync(join(tmpdir(), 'rsi-versions-')));
after(() => rmSync(temp, { recursive: true, force: true }));
const built = join(temp, 'versions.mjs');
await build({ entryPoints: [join(root, 'src/engine/improvement/versions.ts')], outfile: built, bundle: true, platform: 'node', format: 'esm' });
const { VersionBundles } = await import(pathToFileURL(built).href);
let counter = 0;
function setup(t) {
 const dir = join(temp, String(++counter)); mkdirSync(dir);
 const dbPath = join(dir, 'versions.db'); const db = new DatabaseSync(dbPath); t.after(() => db.close());
 const options = { db, rootDir: join(dir, 'bundles'), now: () => 100 };
 return { db, dbPath, dir, options, bundles: new VersionBundles(options) };
}
function manifest(overrides = {}) {
 return { family: 'daily-report', kind: 'script', scopeKey: 'profile:one', contractHash: 'contract', environmentHash: 'environment', entry: 'src/main.mjs', files: {
  'src/main.mjs': "import { value } from './sibling.mjs'; import { readFileSync } from 'node:fs'; console.log(value + readFileSync(new URL('../data/message.txt', import.meta.url), 'utf8'));",
  'src/sibling.mjs': "export const value = 'hello ';", 'data/message.txt': 'world'
 }, ...overrides };
}
function pair(bundles) {
 const stable = bundles.stage(manifest()); assert.equal(bundles.registerStable(stable.id), true);
 const candidate = bundles.stage(manifest({ baselineId: stable.id, files: { 'src/main.mjs': "console.log('candidate')" } }));
 return { stable, candidate };
}
const selection = (runId, useTrial = true) => ({ family: 'daily-report', scopeKey: 'profile:one', runId, useTrial });
const trial = (candidate, stable, authorize = () => true) => ({ candidateId: candidate.id, expectedStableId: stable.id, authorize });
const promotion = (version, authorize = () => true) => ({ family: version.family, scopeKey: version.scopeKey, versionId: version.id, authorize });
const rollback = version => ({ family: version.family, scopeKey: version.scopeKey, expectedVersionId: version.id });

test('immutable copy preserves sibling imports/resources and original source is never overwritten', t => {
 const { bundles, dir } = setup(t);
 const original = join(dir, 'original.txt'); writeFileSync(original, 'world');
 const m = manifest(); m.files['data/message.txt'] = readFileSync(original, 'utf8');
 const version = bundles.stage(m);
 writeFileSync(original, 'changed'); m.files['data/message.txt'] = 'mutated';
 assert.equal(bundles.verify(version.id), true);
 assert.equal(execFileSync(process.execPath, [join(version.rootDir, version.entry)], { encoding: 'utf8' }).trim(), 'hello world');
 assert.equal(readFileSync(original, 'utf8'), 'changed');
 assert.equal(statSync(version.rootDir).mode & 0o777, 0o700);
 assert.equal(statSync(join(version.rootDir, version.entry)).mode & 0o777, 0o600);
 const reordered = manifest(); reordered.files = Object.fromEntries(Object.entries(reordered.files).reverse());
 assert.equal(bundles.stage(reordered).id, version.id);
});

test('durable run pins survive promotion/rollback/restart, trial off uses stable and trial only gets one run', t => {
 const { bundles, options, dbPath } = setup(t); const { stable, candidate } = pair(bundles);
 const old = bundles.select(selection('old'));
 assert.equal(bundles.startTrial(trial(candidate, stable)), true);
 const off = bundles.select(selection('off', false)); assert.equal(off.version.id, stable.id);
 const first = bundles.select(selection('trial')); assert.equal(first.version.id, candidate.id);
 const concurrent = bundles.select(selection('concurrent')); assert.equal(concurrent.version.id, stable.id);
 first.release(); assert.equal(bundles.select(selection('later')).version.id, stable.id);
 assert.equal(bundles.acceptTrial(promotion(candidate)), true);
 assert.equal(bundles.select(selection('old')).version.id, stable.id);
 assert.equal(bundles.select(selection('new')).version.id, candidate.id);
 const reopenedDb = new DatabaseSync(dbPath); t.after(() => reopenedDb.close());
 const restarted = new VersionBundles({ ...options, db: reopenedDb });
 assert.equal(restarted.select(selection('old')).version.id, stable.id);
 assert.deepEqual(restarted.rollback(rollback(candidate)), { ok: true });
 assert.equal(restarted.select(selection('new')).version.id, candidate.id);
 assert.equal(restarted.select(selection('after')).version.id, stable.id);
 assert.equal(readFileSync(old.entryPath, 'utf8'), manifest().files['src/main.mjs']);
 assert.equal(bundles.verify(candidate.id), true);
 assert.throws(() => bundles.select({ ...selection('old'), family: 'other' }), /run-scope-conflict/);
 old.release(); old.release(); off.release(); concurrent.release();
});

test('trial rejection quarantines content and active runs keep their artifact', t => {
 const { bundles } = setup(t); const { stable, candidate } = pair(bundles);
 assert.equal(bundles.startTrial(trial(candidate, stable)), true);
 const pin = bundles.select(selection('failed'));
 assert.deepEqual(bundles.rollback(rollback(candidate)), { ok: true });
 assert.equal(bundles.select(selection('failed')).version.id, candidate.id);
 assert.equal(bundles.select(selection('next')).version.id, stable.id);
 assert.equal(bundles.startTrial(trial(candidate, stable)), false);
 assert.throws(() => bundles.stage(manifest({ baselineId: stable.id, files: { 'src/main.mjs': "console.log('candidate')" } })), /invalid-version/);
 bundles.prune(1); assert.equal(bundles.verify(candidate.id), true);
 assert.equal(bundles.list().find(v => v.id === candidate.id).quarantined, true);
 pin.release();
});

test('stale baselines, changed scope/environment, false authorization and unresolved trials refuse mutations', t => {
 const { bundles } = setup(t); const { stable, candidate } = pair(bundles);
 assert.equal(bundles.registerStable(candidate.id), false);
 assert.equal(bundles.startTrial(trial(candidate, stable, () => false)), false);
 assert.equal(bundles.startTrial({ ...trial(candidate, stable), expectedStableId: candidate.id }), false);
 for (const change of [{ scopeKey: 'other' }, { family: 'other' }, { environmentHash: 'changed' }, { kind: 'rules' }]) {
  const c = bundles.stage(manifest({ baselineId: stable.id, ...change })); assert.equal(bundles.startTrial(trial(c, stable)), false);
 }
 assert.equal(bundles.startTrial(trial(candidate, stable)), true);
 assert.equal(bundles.startTrial(trial(candidate, stable)), false);
 assert.equal(bundles.acceptTrial(promotion(candidate, () => false)), false);
 assert.equal(bundles.acceptTrial(promotion(stable)), false);
 assert.equal(bundles.select(selection('still-trial')).version.id, candidate.id);
 assert.equal(bundles.rollback(rollback(stable)).reason, 'resolve-trial-first');
 bundles.rollback(rollback(candidate));
 assert.equal(bundles.rollback(rollback(stable)).reason, 'no-verified-predecessor');
 assert.equal(bundles.select(selection('still-stable')).version.id, stable.id);
});

test('corruption and unexpected files prevent selection, activation and rollback', t => {
 const { bundles } = setup(t); const { stable, candidate } = pair(bundles);
 writeFileSync(join(candidate.rootDir, candidate.entry), 'corrupt');
 assert.equal(bundles.verify(candidate.id), false);
 assert.equal(bundles.startTrial(trial(candidate, stable)), false);
 writeFileSync(join(candidate.rootDir, candidate.entry), "console.log('candidate')");
 assert.equal(bundles.startTrial(trial(candidate, stable)), true);
 assert.equal(bundles.acceptTrial(promotion(candidate)), true);
 writeFileSync(join(stable.rootDir, 'extra'), 'unexpected');
 assert.equal(bundles.verify(stable.id), false);
 assert.equal(bundles.rollback(rollback(candidate)).reason, 'no-verified-predecessor');
 writeFileSync(join(candidate.rootDir, candidate.entry), 'corrupt');
 assert.equal(bundles.select(selection('bad')), undefined);
});

test('path escapes, devices, ADS, case collisions, symlinks, excess size and malformed UTF8 are refused', t => {
 const { bundles, dir, options } = setup(t);
 for (const path of ['../escape', '/absolute', 'a/../b', 'C:/drive', '\\\\server\\file', 'a\\b', 'a//b', 'NUL.txt', 'COM1', 'lpt².txt', 'a:ads', 'a.', 'a ', 'a\nfile']) {
  assert.throws(() => bundles.stage(manifest({ entry: path, files: { [path]: 'x' } })), /invalid-version/);
 }
 for (const files of [{ 'A/a': '', 'a/b': '' }, { a: '', 'a/b': '' }, { a: '\ud800' }, { a: 'x'.repeat(256 * 1024 + 1) }, Object.fromEntries(Array.from({ length: 101 }, (_, i) => [String(i), 'x'])), Object.fromEntries(Array.from({ length: 9 }, (_, i) => [String(i), 'x'.repeat(256 * 1024)]))]) {
  assert.throws(() => bundles.stage(manifest({ entry: Object.keys(files)[0], files })), /invalid-version/);
 }
 const target = join(dir, 'target'); mkdirSync(target); const link = join(dir, 'link'); symlinkSync(target, link);
 assert.throws(() => new VersionBundles({ ...options, rootDir: join(link, 'bundles') }), /invalid-version/);
 const version = bundles.stage(manifest());
 rmSync(join(version.rootDir, 'src'), { recursive: true }); symlinkSync(target, join(version.rootDir, 'src'));
 assert.equal(bundles.verify(version.id), false);
});

test('retention protects stable, trial, rollback, active pins and caller evidence references; reconcile never releases unknown runs', t => {
 const { bundles } = setup(t); const { stable, candidate } = pair(bundles);
 bundles.select(selection('unknown-process')); bundles.startTrial(trial(candidate, stable));
 const extra = bundles.stage(manifest({ contractHash: 'evidence' }));
 const disposable = bundles.stage(manifest({ contractHash: 'unused' }));
 const disposable2 = bundles.stage(manifest({ contractHash: 'unused-2' }));
 const pruned = bundles.prune(1, [extra.id]);
 assert.ok(pruned.deletedIds.some(id => id === disposable.id || id === disposable2.id));
 assert.equal(bundles.verify(stable.id), true); assert.equal(bundles.verify(candidate.id), true); assert.equal(bundles.verify(extra.id), true);
 for (const id of pruned.deletedIds) { assert.equal(bundles.get(id), undefined); assert.equal(bundles.verify(id), false); }
 bundles.acceptTrial(promotion(candidate)); bundles.prune(1);
 assert.equal(bundles.verify(stable.id), true);
 assert.deepEqual(bundles.reconcile([]), { unknownRunIds: ['unknown-process'] });
 assert.ok(bundles.list().find(v => v.id === stable.id).roles.includes('pinned'));
 assert.deepEqual(bundles.reconcile(['unknown-process']), { unknownRunIds: [] });
});

test('SQLite abort during start/promotion/rollback leaves pointers and pins unchanged', t => {
 const { bundles, db } = setup(t); const { stable, candidate } = pair(bundles);
 const block = () => db.exec("CREATE TRIGGER fail_pointer BEFORE UPDATE ON rsi_version_pointers BEGIN SELECT RAISE(ABORT,'injected'); END");
 const unblock = () => db.exec('DROP TRIGGER fail_pointer');
 block(); assert.throws(() => bundles.startTrial(trial(candidate, stable)), /injected/); unblock();
 assert.equal(bundles.select(selection('before')).version.id, stable.id);
 bundles.startTrial(trial(candidate, stable));
 block(); assert.throws(() => bundles.select(selection('failed-pin')), /injected/);
 assert.equal(db.prepare("SELECT COUNT(*) AS n FROM rsi_version_pins WHERE run='failed-pin'").get().n, 0);
 assert.throws(() => bundles.acceptTrial(promotion(candidate)), /injected/);
 assert.throws(() => bundles.rollback(rollback(candidate)), /injected/); unblock();
 assert.equal(bundles.select(selection('after')).version.id, candidate.id);
 assert.equal(bundles.list().find(v => v.id === candidate.id).quarantined, false);
});

test('capacity fails closed instead of deleting protected or unknown artifacts', t => {
 const { bundles, options } = setup(t);
 for (let i = 0; i < 256; i++) mkdirSync(join(options.rootDir, `unknown-${i}`));
 assert.throws(() => bundles.stage(manifest()), /version-capacity-exhausted/);
 assert.deepEqual(bundles.list(), []);
});

test('quarantine blocks identical bytes with changed baseline and receipt metadata, including already staged aliases', t => {
 const { bundles } = setup(t); const { stable, candidate } = pair(bundles);
 const changed = manifest({ baselineId: candidate.id, contractHash: 'contract', files: { 'src/main.mjs': "console.log('candidate')" } });
 const alias = bundles.stage(changed);
 bundles.startTrial(trial(candidate, stable)); bundles.rollback(rollback(candidate));
 assert.throws(() => bundles.stage(changed), /invalid-version/);
 assert.throws(() => bundles.stage({ ...changed, baselineId: stable.id }), /invalid-version/);
 assert.equal(bundles.registerStable(alias.id), false);
 const fresh = bundles.stage(manifest({ files: { 'src/main.mjs': "console.log('fresh')" }, baselineId: stable.id }));
 bundles.startTrial(trial(fresh, stable)); bundles.acceptTrial(promotion(fresh));
 const prepared = manifest({ ...changed, baselineId: fresh.id });
 assert.throws(() => bundles.stage(prepared), /invalid-version/);
});

test('failed candidate bytes do not quarantine independent scope or changed contract',t=>{
 const {bundles}=setup(t);const {stable,candidate}=pair(bundles);
 const independent=bundles.stage(manifest({scopeKey:'scope-two',files:{'src/main.mjs':"console.log('candidate')"}}));
 assert.equal(bundles.registerStable(independent.id),true);
 bundles.startTrial(trial(candidate,stable));bundles.rollback(rollback(candidate));
 const selected=bundles.select({...selection('scope-two'),scopeKey:'scope-two'});
 assert.equal(selected.version.id,independent.id);selected.release();
 assert.ok(bundles.stage(manifest({contractHash:'new-contract',files:{'src/main.mjs':"console.log('candidate')"}})));
});

test('unique savepoints permit nested ledger authorization and preserve outer rollback', t => {
 const { bundles, db } = setup(t); const { stable, candidate } = pair(bundles);
 db.exec('CREATE TABLE ledger(receipt TEXT)');
 const authorize = () => {
  db.exec('SAVEPOINT ledger_authorize');
  db.prepare('INSERT INTO ledger VALUES(?)').run('authorized');
  db.exec('RELEASE SAVEPOINT ledger_authorize');
  return true;
 };
 db.exec('BEGIN IMMEDIATE');
 assert.equal(bundles.startTrial(trial(candidate, stable, authorize)), true);
 db.exec('ROLLBACK');
 assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ledger').get().n, 0);
 assert.equal(bundles.select(selection('after-outer-rollback')).version.id, stable.id);
 assert.equal(bundles.startTrial(trial(candidate, stable, authorize)), true);
 db.exec('BEGIN IMMEDIATE');
 assert.equal(bundles.acceptTrial(promotion(candidate, authorize)), true);
 db.exec('ROLLBACK');
 assert.equal(bundles.list().find(v => v.id === candidate.id).roles.includes('trial'), true);
 db.exec("CREATE TRIGGER nested_fail BEFORE UPDATE ON rsi_version_pointers BEGIN SELECT RAISE(ABORT,'injected'); END");
 assert.throws(() => bundles.acceptTrial(promotion(candidate, authorize)), /injected/);
 assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ledger').get().n, 1);
 db.exec('DROP TRIGGER nested_fail');
 assert.equal(bundles.acceptTrial(promotion(candidate, authorize)), true);
});
