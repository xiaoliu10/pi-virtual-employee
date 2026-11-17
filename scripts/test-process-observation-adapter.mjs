import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { build } from 'esbuild';
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const temp = await realpath(await mkdtemp(join(tmpdir(), 'rsi-observation-policy-')));
after(() => rm(temp, { recursive: true, force: true }));
await build({ stdin: { contents: `export * from './src/engine/improvement/process-observation-adapter.ts'; export * from './src/engine/improvement/process-observation-oracle.ts'; export * from './src/engine/improvement/coordinator.ts'; export * from './src/engine/improvement/control.ts'; export * from './src/engine/improvement/versions.ts'; export * from './src/db/improvement-store.ts'; export * from './src/engine/command-session.ts';`, resolveDir: root, loader: 'ts' }, outfile: join(temp, 'bundle.mjs'), bundle: true, platform: 'node', format: 'esm', packages: 'external' });
const { createProcessObservationHook, ProcessObservationOracle, ImprovementCoordinator, ImprovementControl, VersionBundles, ImprovementStore, CommandSession } = await import(pathToFileURL(join(temp, 'bundle.mjs')));
const identity = { runId: 'private-script-run', conversationId: 'private-conversation', ownerId: 'private-owner' };
const longOutput = 'early diagnostic sekret test-key\n' + '中😀a'.repeat(10000);
async function idle(control) {
 for (let i = 0; i < 500 && control.status().running; i++) await new Promise(resolve => setTimeout(resolve, 5));
 assert.equal(control.status().running, false);
}
function setup(t) {
 const db = new DatabaseSync(':memory:'), store = new ImprovementStore(db), control = new ImprovementControl();
 let enabled = false;
 const versions = new VersionBundles({ db, rootDir: join(temp, `versions-${Math.random()}`) });
 const coordinator = new ImprovementCoordinator({ db, store, versions, control, enabled: () => enabled });
 const hook = createProcessObservationHook({ coordinator, enabled: () => enabled });
 t.after(() => { hook.dispose(); control.dispose(); db.close(); });
 return { db, store, control, versions, coordinator, hook, enable(value) { enabled = value; control.setEnabled(value); } };
}
function stream(hook, text = longOutput, input = identity) {
 const observation = hook.attach(input); assert.ok(observation);
 const source = new ProcessObservationOracle();
 observation.observer.append(text); source.append(text);
 let reads = 0;
 return { observation, source, read(offset) { reads++; const state = source.state(); return source.page(offset ?? Math.max(state.retainedFrom, state.totalBytes - 32000)); }, get reads() { return reads; }, close() { source.closed(); observation.observer.closed(); }, dispose() { observation.dispose(); source.dispose(); } };
}
function drain(s) {
 const pages = [];
 for (let i = 0; i < 20; i++) {
  const prepared = s.observation.prepare(s.read.bind(s)); assert.ok(prepared);
  pages.push(prepared.page); prepared.commit();
  if (!prepared.page.hasMore) return pages;
 }
 assert.fail('bounded drain did not terminate');
}
async function discover(s) {
 s.enable(true);
 const baseline = stream(s.hook); baseline.close();
 const page = drain(baseline)[0]; assert.ok(page.offset > 0);
 baseline.dispose(); await idle(s.control);
 assert.equal(s.store.list()[0].status, 'trial');
}
async function processStream(hook, exitCode = 0) {
 const observation = hook.attach(identity); assert.ok(observation);
 const child = spawn(process.execPath, ['-e', 'process.stdout.write("early diagnostic sekret test-key\\n" + "中😀a".repeat(10000)); process.stderr.write("stderr-tail"); process.exitCode = Number(process.argv[1]);', String(exitCode)], { stdio: ['ignore', 'pipe', 'pipe'] });
 const observed=[];
 const command = new CommandSession(child, 0, pid => { if (pid) process.kill(pid); }, {append(text){observed.push(text);observation.observer.append(text);},closed(){observation.observer.closed();}});
 await command.started; await command.completed;
 const actualStream=observed.join('');
 assert.equal(actualStream.split('stderr-tail').length,2);
 assert.equal(actualStream.replace('stderr-tail',''),longOutput,'both pipes retain all emitted content; cross-pipe scheduling order is unspecified');
 return { observation, command, actualStream, read: command.readLog.bind(command), dispose() { observation.dispose(); } };
}

test('strict frozen data-only policy and opaque natural evidence reject changed candidates', async () => {
 let adapter;
 const hook = createProcessObservationHook({ coordinator: { register(a) { adapter = a; }, select() {} }, enabled: () => true });
 hook.attach(identity);
 assert.ok(Object.isFrozen(adapter.contract)); assert.ok(Object.isFrozen(adapter.contract.cases.streams[0]));
 const args = { baseline: adapter.baseline, contract: adapter.contract, signal: new AbortController().signal };
 const candidate = await adapter.produce(args), result = await adapter.evaluate({ ...args, candidate });
 assert.equal(result.passed, true, JSON.stringify(result));
 assert.ok(result.metrics.candidateContiguousBytes > result.metrics.baselineContiguousBytes);
 for (const bad of [
  { ...candidate, entry: 'other.json' },
  { ...candidate, files: { ...candidate.files, 'extra.json': '{}' } },
  { ...candidate, files: { 'observation-policy.json': '{"version":1,"implicitOffset":"unread","retry":true}' } },
  { ...candidate, files: { 'observation-policy.json': '{"version":2,"implicitOffset":"unread"}' } },
  { ...candidate, extra: true },
 ]) assert.equal((await adapter.evaluate({ ...args, candidate: bad })).passed, false);
 for (const evidence of [{ passed: true }, { outcome: 'passed', closed: true }, {}]) assert.equal(adapter.verifyBusiness({ version: { id: 'fake' }, evidence }).outcome, 'unknown');
 hook.dispose();
});

test('actual processes and coordinator: baseline omission -> trial -> one-run promotion -> distinct process reuse', async t => {
 const s = setup(t);
 assert.equal(s.hook.attach(identity), undefined); assert.equal(s.versions.list().length, 0);
 s.enable(true);
 const baseline = await processStream(s.hook);
 const initial = drain(baseline)[0]; assert.ok(initial.offset > 0); baseline.dispose(); await idle(s.control);
 assert.equal(s.store.list()[0].status, 'trial');
 const candidate = await processStream(s.hook, 7);
 assert.equal(candidate.command.code, 7);
 assert.equal(s.store.list()[0].status, 'trial', 'physical close alone cannot promote');
 const pages = drain(candidate);
 assert.equal(pages[0].offset, 0); assert.equal(pages.map(p => p.output).join(''), candidate.actualStream);
 assert.equal(s.store.list()[0].status, 'promoted'); candidate.dispose();
 const reused = await processStream(s.hook);
 assert.notEqual(reused.command.pid, candidate.command.pid);
 const reuseOutput=drain(reused).map(p=>p.output).join('');
 assert.ok(reuseOutput === reused.actualStream, JSON.stringify({actualBytes:Buffer.byteLength(reuseOutput),expectedBytes:Buffer.byteLength(reused.actualStream),prefix:reuseOutput.slice(0,80),tail:reuseOutput.slice(-80),issue:s.store.list()[0].status})); reused.dispose();
 assert.equal(s.coordinator.status()[0].naturalSamples.passed, 2);
 assert.equal(s.db.prepare('SELECT COUNT(*) n FROM rsi_version_pins').get().n, 0);
 for (const row of s.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all()) {
  const persisted = JSON.stringify(s.db.prepare(`SELECT * FROM "${row.name}"`).all());
  for (const secret of ['sekret', 'test-key', identity.runId, identity.conversationId, identity.ownerId, 'early diagnostic']) assert.ok(!persisted.includes(secret), `${row.name} leaked ${secret}`);
 }
 s.enable(false);
 const reusedDisabled = stream(s.hook); reusedDisabled.close(); assert.equal(drain(reusedDisabled)[0].offset, 0); reusedDisabled.dispose();
 assert.equal(s.hook.attach({ ...identity, ownerId: 'other-owner' }), undefined);
 assert.equal(s.hook.attach({ ...identity, conversationId: 'other-conversation' }), undefined);
 const restarted = new ImprovementCoordinator({ db: s.db, store: s.store, versions: s.versions, control: s.control, enabled: () => false });
 const fresh = createProcessObservationHook({ coordinator: restarted, enabled: () => false });
 const again = stream(fresh); again.close(); assert.equal(drain(again)[0].offset, 0); again.dispose(); fresh.dispose();
});

test('unknown without drain, empty pages, explicit gaps/repeats and UTF8 overflow cannot promote', async t => {
 for (const scenario of ['no-read', 'empty', 'gap', 'repeat', 'overflow', 'uncommitted']) {
  await t.test(scenario, async t => {
   const s = setup(t); await discover(s);
   const text = scenario === 'empty' ? '' : scenario === 'overflow' ? '中😀a'.repeat(40001) : longOutput;
   const trial = stream(s.hook, text); trial.close();
   if (scenario === 'empty') { drain(trial); drain(trial); }
   if (scenario === 'gap') { const p = trial.observation.prepare(trial.read.bind(trial), 8); assert.deepEqual(p.page, trial.source.page(8)); p.commit(); }
   if (scenario === 'repeat') { const first = trial.observation.prepare(trial.read.bind(trial), 0); first.commit(); const repeated = trial.observation.prepare(trial.read.bind(trial), 0); repeated.commit(); drain(trial); }
   if (scenario === 'overflow') {
    const first = trial.observation.prepare(trial.read.bind(trial)); first.commit();
    assert.equal(first.page.truncated, true);
    const repeated = trial.observation.prepare(trial.read.bind(trial)); repeated.commit();
    assert.equal(repeated.page.offset, first.page.offset, 'missing prefix cannot advance contiguous cursor');
    const pages = [first.page];
    while (pages.at(-1).hasMore) {
     const explicit = trial.observation.prepare(trial.read.bind(trial), pages.at(-1).nextOffset);
     explicit.commit(); pages.push(explicit.page);
    }
    assert.ok(!pages.map(p => p.output).join('').includes('\ufffd'));
   }
   if (scenario === 'uncommitted') trial.observation.prepare(trial.read.bind(trial));
   assert.equal(s.store.list()[0].status, 'trial');
   if (scenario === 'no-read') assert.equal(trial.reads, 0);
   trial.dispose();
   assert.equal(s.store.list()[0].status, 'rolled-back');
   assert.equal(s.coordinator.status()[0].naturalSamples.unknown, 1);
  });
 }
});

test('explicit offsets unchanged; aborted and stale commits never skip unseen bytes; close after drain completes', async t => {
 const s = setup(t); await discover(s); const trial = stream(s.hook);
 const abort = new AbortController(); abort.abort();
 assert.equal(trial.observation.prepare(trial.read.bind(trial), undefined, abort.signal), undefined); assert.equal(trial.reads, 0);
 const first = trial.observation.prepare(trial.read.bind(trial));
 const second = trial.observation.prepare(trial.read.bind(trial));
 assert.equal(first.page.offset, second.page.offset); assert.throws(() => first.commit(), /stale/);
 const cancelled = new AbortController(); const pending = trial.observation.prepare(trial.read.bind(trial), undefined, cancelled.signal); cancelled.abort(); assert.throws(() => pending.commit(), /stale/);
 const pages = [];
 let offset = 0;
 do {
  let seen;
  const prepared = trial.observation.prepare(value => { seen = value; return trial.read(value); }, offset);
  assert.equal(seen, offset); assert.deepEqual(prepared.page, trial.source.page(offset));
  prepared.commit(); pages.push(prepared.page); offset = prepared.page.nextOffset;
 } while (pages.at(-1).hasMore);
 assert.equal(pages.map(p => p.output).join(''), longOutput);
 assert.equal(s.store.list()[0].status, 'trial'); trial.close(); assert.equal(s.store.list()[0].status, 'promoted'); trial.dispose();
});

test('invalid full page quarantines and recovers in memory, preserving explicit offset and pinned policy', async t => {
 for (const explicit of [undefined, 8]) await t.test(String(explicit), async t => {
  const s = setup(t); await discover(s); const trial = stream(s.hook); trial.close();
  let calls = 0;
  const recovery = trial.observation.prepare(offset => { calls++; const page = trial.read(offset); return { ...page, output: page.output.slice(0, 2500) + 'forged-after-visible-excerpt' }; }, explicit);
  assert.equal(calls, 1); assert.deepEqual(recovery.page, trial.source.page(explicit ?? 0)); recovery.commit();
  assert.equal(s.store.list()[0].status, 'rolled-back'); assert.equal(s.coordinator.status()[0].naturalSamples.failed, 1);
  const next = trial.observation.prepare(trial.read.bind(trial)); assert.equal(next.page.offset, explicit === undefined ? recovery.page.nextOffset : 0);
  const future = stream(s.hook); assert.ok(drain(future)[0].offset > 0); future.dispose(); trial.dispose();
 });
});

test('disable invalidates adoption while running sessions keep selected unread policy; owners and conversations isolate trials', async t => {
 const s = setup(t); await discover(s); const trial = stream(s.hook);
 for (const input of [{ ...identity, ownerId: 'other-owner' }, { ...identity, conversationId: 'other-conversation' }]) {
  const other = stream(s.hook, 'small', input); other.close(); drain(other); other.dispose();
 }
 assert.equal(s.versions.list().filter(v => v.roles.includes('stable')).length, 3);
 s.enable(false); s.coordinator.reconcileAuthorization(); s.enable(true);
 const pages = drain(trial); assert.equal(pages[0].offset, 0); trial.close(); trial.dispose();
 assert.equal(s.store.list()[0].status, 'rolled-back');
 const future = stream(s.hook); assert.ok(drain(future)[0].offset > 0); future.dispose();
});

test('completion failure keeps failed verdict and pin until coordinator recovery, never retries command', async t => {
 const s = setup(t); await discover(s); const trial = stream(s.hook); trial.close();
 const original = s.versions.rollback.bind(s.versions);
 s.versions.rollback = () => { throw Error('injected-pointer-failure'); };
 assert.throws(() => trial.observation.prepare(offset => ({ ...trial.read(offset), output: 'forged' })), /injected-pointer-failure/);
 assert.equal(s.db.prepare('SELECT COUNT(*) n FROM rsi_pending_protection').get().n, 1);
 assert.equal(s.db.prepare('SELECT COUNT(*) n FROM rsi_version_pins').get().n, 1);
 s.versions.rollback = original;
 const future = stream(s.hook); assert.ok(drain(future)[0].offset > 0); future.dispose(); trial.dispose();
 assert.equal(s.store.list()[0].status, 'rolled-back');
 assert.equal(s.db.prepare('SELECT COUNT(*) n FROM rsi_pending_protection').get().n, 0);
 assert.equal(s.db.prepare('SELECT COUNT(*) n FROM rsi_version_pins').get().n, 0);
});

test('sixteen attached sessions including closed/unobserved, sixteen lazy scopes, disposal frees capacity', t => {
 const s = setup(t); s.enable(true);
 const attached = Array.from({ length: 16 }, () => stream(s.hook, '')); attached.forEach(x => x.close());
 assert.equal(s.hook.attach(identity), undefined);
 attached[0].dispose(); const replacement = stream(s.hook, ''); replacement.dispose(); attached.forEach(x => x.dispose());
 for (let i = 0; i < 15; i++) { const session = stream(s.hook, '', { ...identity, ownerId: `owner-${i}` }); session.dispose(); }
 assert.equal(s.hook.attach({ ...identity, ownerId: 'seventeenth' }), undefined);
 assert.equal(s.store.list().length, 0); assert.equal(s.versions.list().length, 16);
 s.hook.dispose(); assert.equal(s.hook.attach(identity), undefined);
});

test('post-promotion invalid page rolls back captured deployment even outside status window; rollback failure refuses recovery', async t => {
 for (const fail of [false, true]) await t.test(String(fail), async t => {
  const s = setup(t); await discover(s); const trial = stream(s.hook); trial.close(); drain(trial);
  assert.equal(s.store.list()[0].status, 'promoted');
  const status = s.coordinator.status.bind(s.coordinator);
  s.coordinator.status = () => [];
  const rollback = s.versions.rollback.bind(s.versions);
  if (fail) s.versions.rollback = () => ({ ok: false, reason: 'injected' });
  const badRead = offset => ({ ...trial.read(offset), output: 'forged-late' });
  if (fail) {
   assert.throws(() => trial.observation.prepare(badRead), /protective-rollback-injected/);
   assert.equal(s.store.list()[0].status, 'promoted');
   s.versions.rollback = rollback;
  }
  const recovered = trial.observation.prepare(badRead);
  assert.deepEqual(recovered.page, trial.source.page(trial.source.state().totalBytes)); recovered.commit();
  assert.equal(s.store.list()[0].status, 'rolled-back');
  assert.deepEqual(status()[0].naturalSamples, { passed: 1 });
  trial.dispose();
 });
});

test('late invalid page overrides pending passing settlement through separate durable protection', async t => {
 const s=setup(t); await discover(s); const trial=stream(s.hook); trial.close();
 const accept=s.versions.acceptTrial.bind(s.versions);
 s.versions.acceptTrial=()=>{throw Error('injected-promotion-failure');};
 drain(trial);
 assert.equal(s.store.list()[0].status,'trial');
 assert.equal(s.db.prepare("SELECT COUNT(*) n FROM rsi_business_verdicts WHERE outcome='passed'").get().n,1);
 s.versions.acceptTrial=accept;
 const recovered=trial.observation.prepare(offset=>({...trial.read(offset),output:'forged-late'}));recovered.commit();
 assert.equal(s.store.list()[0].status,'rolled-back');
 const future=stream(s.hook);assert.ok(drain(future)[0].offset>0);future.dispose();trial.dispose();
});

test('failed late protection survives disposal and coordinator restart without a second bad read',async t=>{
 const s=setup(t);await discover(s);const trial=stream(s.hook);trial.close();drain(trial);
 const rollback=s.versions.rollback.bind(s.versions);
 s.versions.rollback=()=>{throw Error('injected-rollback-failure');};
 assert.throws(()=>trial.observation.prepare(offset=>({...trial.read(offset),output:'forged-late'})),/injected/);
 assert.equal(s.db.prepare('SELECT COUNT(*) n FROM rsi_pending_protection').get().n,1);
 trial.dispose();s.versions.rollback=rollback;
 const restarted=new ImprovementCoordinator({db:s.db,store:s.store,versions:s.versions,control:s.control,enabled:()=>true});
 const fresh=createProcessObservationHook({coordinator:restarted,enabled:()=>true});
 const future=stream(fresh);assert.ok(drain(future)[0].offset>0);
 assert.equal(s.store.list()[0].status,'rolled-back');
 assert.equal(s.db.prepare('SELECT COUNT(*) n FROM rsi_pending_protection').get().n,0);
 assert.deepEqual(s.coordinator.status()[0].naturalSamples,{passed:1});
 future.dispose();fresh.dispose();
});

test('protection insert failure remains blocking across valid completion, disposal and fresh selection',async t=>{
 for(const action of ['valid','dispose','fresh'])await t.test(action,async t=>{
  const s=setup(t);await discover(s);const trial=stream(s.hook);trial.close();
  const accept=s.versions.acceptTrial.bind(s.versions);
  s.versions.acceptTrial=()=>{throw Error('injected-promotion');};drain(trial);s.versions.acceptTrial=accept;
  s.db.exec("CREATE TEMP TRIGGER fail_protection BEFORE INSERT ON rsi_pending_protection BEGIN SELECT RAISE(ABORT,'injected-protection-insert'); END");
  assert.throws(()=>trial.observation.prepare(offset=>({...trial.read(offset),output:'forged'})),/injected-protection-insert/);
  const blocked=new ImprovementCoordinator({db:s.db,store:s.store,versions:s.versions,control:s.control,enabled:()=>true});
  const blockedHook=createProcessObservationHook({coordinator:blocked,enabled:()=>true});
  assert.equal(blockedHook.attach(identity),undefined);blockedHook.dispose();
  s.db.exec('DROP TRIGGER fail_protection');
  if(action==='valid'){const p=trial.observation.prepare(trial.read.bind(trial));p.commit();}
  if(action==='dispose')trial.dispose();
  const fresh=new ImprovementCoordinator({db:s.db,store:s.store,versions:s.versions,control:s.control,enabled:()=>true});
  const hook=createProcessObservationHook({coordinator:fresh,enabled:()=>true});
  const next=stream(hook);assert.ok(drain(next)[0].offset>0);
  assert.equal(s.store.list()[0].status,'rolled-back');next.dispose();hook.dispose();trial.dispose();
 });
});

test('older stable protection never depends on presentation status at capture time',async t=>{
 const s=setup(t);await discover(s);const trial=stream(s.hook);trial.close();drain(trial);trial.dispose();
 s.coordinator.status=()=>[];
 const older=stream(s.hook);older.close();drain(older);
 const recovered=older.observation.prepare(offset=>({...older.read(offset),output:'forged-old'}));recovered.commit();
 assert.equal(s.store.list()[0].status,'rolled-back');older.dispose();
});

test('old baseline stays pinned after trial creation; late append prevents premature completion', async t => {
 const s = setup(t); s.enable(true);
 const baseline = stream(s.hook); drain(baseline); await idle(s.control);
 assert.equal(s.store.list()[0].status, 'trial');
 const oldRead = baseline.observation.prepare(baseline.read.bind(baseline)); assert.ok(oldRead.page.offset > 0); oldRead.commit(); baseline.dispose();
 const trial = stream(s.hook, 'first'); drain(trial);
 trial.observation.observer.append('late stderr'); trial.source.append('late stderr'); trial.close();
 assert.equal(s.store.list()[0].status, 'trial');
 const remaining = drain(trial); assert.equal(remaining[0].output, 'late stderr');
 assert.equal(s.store.list()[0].status, 'promoted'); trial.dispose();
});
