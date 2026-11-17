import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { DatabaseSync } from 'node:sqlite';
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const dir = await mkdtemp(join(root, 'node_modules/.improvement-control-'));
after(() => rm(dir, { recursive: true, force: true }));
const file = join(dir, 'control.mjs');
await build({ entryPoints: [join(root, 'src/engine/improvement/control.ts')], outfile: file, bundle: true, platform: 'node', format: 'esm' });
const { ImprovementControl } = await import(pathToFileURL(file).href);
const trackerFile = join(dir, 'tracker.mjs');
await build({ entryPoints: [join(root, 'src/engine/improvement/run-tracker.ts')], outfile: trackerFile, bundle: true, platform: 'node', format: 'esm' });
const { ImprovementRunTracker } = await import(pathToFileURL(trackerFile).href);
const budgetFile = join(dir, 'budget.mjs');
await build({ entryPoints: [join(root, 'src/db/improvement-budget.ts')], outfile: budgetFile, bundle: true, platform: 'node', format: 'esm' });
const { ImprovementBudgetStore } = await import(pathToFileURL(budgetFile).href);
const flush = () => new Promise(resolve => setImmediate(resolve));
function deferred() { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; }

test('restarting preserves charged budgets and corrupt checkpoints fail closed', async t => {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  const storage = new ImprovementBudgetStore(db);
  const options = { storage, budget: { maxJobsPerDay: 1 } };
  const first = new ImprovementControl(options);
  first.setEnabled(true); first.enqueue({ issueId: 'one', run: async () => {} }); await flush();
  const generation = first.status().generation; first.dispose();
  const next = new ImprovementControl(options); t.after(() => next.dispose());
  next.setEnabled(true); let calls = 0; next.enqueue({ issueId: 'two', run: async () => { calls++; } }); await flush();
  assert.equal(calls, 0); assert.equal(next.status().jobsInWindow, 1);
  assert.ok(next.status().generation > generation);
  next.dispose();
  db.prepare('UPDATE improvement_control SET state=?').run('invalid JSON');
  const broken = new ImprovementControl(options); t.after(() => broken.dispose());
  broken.setEnabled(true); assert.equal(broken.status().enabled, false); assert.equal(broken.status().storageFailed, true);
});

test('failed budget persistence blocks producer before any model or execution call', async t => {
  let fail = false;
  const c = new ImprovementControl({ storage: { load() {}, save() { if (fail) throw Error('disk'); } } });
  t.after(() => c.dispose()); c.setEnabled(true); fail = true; let calls = 0;
  c.enqueue({ issueId: 'one', run: async () => { calls++; } }); await flush();
  assert.equal(calls, 0); assert.equal(c.status().enabled, false); assert.equal(c.status().storageFailed, true);
});

test('memory leases survive opt-out and expose active runs when tracking is later enabled', () => {
  let active = -1;
  const tracker = new ImprovementRunTracker(count => { active = count; });
  const start = { runId: 'run', processSessionId: 'process', conversationId: 'dt:test', startedAt: 1, background: true, scriptPath: '/tmp/task.py', versionId: 'stable' };
  tracker.started(start); start.versionId = 'mutated';
  assert.equal(active, 1); assert.equal(tracker.isVersionActive('stable'), true);
  assert.equal(tracker.isPathActive('/tmp/task.py'), true);
  const snapshot = tracker.snapshot(); snapshot[0].versionId = 'other';
  assert.equal(tracker.snapshot()[0].versionId, 'stable');
  let finished = 0;
  tracker.subscribe({ started() { throw Error('observer'); }, finished() { throw Error('observer'); } });
  tracker.subscribe({ started() {}, finished(event) { finished++; assert.equal(event.versionId, 'stable'); } });
  tracker.finished({ ...start, processSessionId: 'wrong', endedAt: 2, durationMs: 1, status: 'exited', code: 0, outcome: 'succeeded' });
  assert.equal(tracker.count(), 1);
  const terminal = { ...start, endedAt: 2, durationMs: 1, status: 'exited', code: 0, outcome: 'succeeded' };
  tracker.finished(terminal); tracker.finished(terminal);
  assert.equal(finished, 1); assert.equal(active, 0); assert.equal(tracker.isVersionActive('stable'), false);
});

test('default disabled runs nothing and foreground work delays queued optimization', async t => {
  const c = new ImprovementControl(); t.after(() => c.dispose());
  let calls = 0;
  const job = { issueId: 'scope:one', run: async () => { calls++; } };
  assert.deepEqual(c.enqueue(job), { accepted: false, reason: 'disabled' });
  c.setEnabled(true); c.setForegroundBusy(true);
  assert.equal(c.enqueue(job).accepted, true);
  await flush(); assert.equal(calls, 0);
  c.setForegroundBusy(false); await flush();
  assert.equal(calls, 1); assert.equal(c.status().lastResult.outcome, 'completed');
});

test('live foreground probe prevents dispatch between polling ticks',async t=>{
 const c=new ImprovementControl();t.after(()=>c.dispose());let busy=true,calls=0;
 c.setForegroundProbe(()=>busy);c.setEnabled(true);c.enqueue({issueId:'probe',run:async()=>{calls++;}});
 await flush();assert.equal(calls,0);busy=false;c.tick();await flush();assert.equal(calls,1);
});

test('disable clears queue and old permit remains invalid after re-enable', async t => {
  const c = new ImprovementControl(); t.after(() => c.dispose());
  const blocked = deferred(); let permit; let applied = 0; let queuedCalls = 0;
  c.setEnabled(true);
  c.enqueue({ issueId: 'scope:first', run: async p => { permit = p; await blocked.promise; if (p.current()) applied++; } });
  c.enqueue({ issueId: 'scope:queued', run: async () => { queuedCalls++; } });
  await flush(); assert.equal(permit.current(), true);
  c.setEnabled(false); assert.equal(permit.signal.aborted, true); assert.equal(permit.current(), false);
  c.setEnabled(true); assert.equal(permit.current(), false);
  blocked.resolve(); await flush();
  assert.equal(applied, 0); assert.equal(queuedCalls, 0);
  assert.equal(c.status().lastResult.outcome, 'cancelled');
});

test('timed out abort-ignoring producer retains its slot until it actually settles', async t => {
  const c = new ImprovementControl({ budget: { jobTimeoutMs: 15 } }); t.after(() => c.dispose());
  const blocked = deferred(); let permit; let second = 0;
  c.setEnabled(true);
  c.enqueue({ issueId: 'scope:first', run: async p => { permit = p; await blocked.promise; } });
  c.enqueue({ issueId: 'scope:second', run: async () => { second++; } });
  await new Promise(resolve => setTimeout(resolve, 35));
  assert.equal(permit.signal.aborted, true); assert.equal(permit.current(), false);
  assert.equal(c.status().running, true); assert.equal(second, 0);
  blocked.resolve(); await flush();
  assert.equal(second, 1);
});

test('attempt cooldown and daily budget survive disable/re-enable', async t => {
  let now = 100;
  const c = new ImprovementControl({ now: () => now, budget: { maxJobsPerDay: 2, maxAttemptsPerIssue: 2, cooldownMs: 100 } });
  t.after(() => c.dispose()); c.setEnabled(true);
  let calls = 0;
  const job = { issueId: 'scope:one', run: async () => { calls++; throw Error('expected'); } };
  c.enqueue(job); await flush();
  c.enqueue(job); await flush();
  c.setEnabled(false); c.setEnabled(true);
  assert.equal(c.enqueue(job).reason, 'cooldown');
  now = 201; assert.equal(c.enqueue(job).accepted, true); await flush();
  assert.equal(calls, 2); assert.equal(c.status().queued, 1);
  now += 86_400_001; c.tick(); await flush(); assert.equal(calls, 3);
});

test('dedupe, queue bound, observer failure and dispose do not grant extra jobs', async () => {
  const c = new ImprovementControl({ budget: { maxQueued: 1 }, onResult: () => { throw Error('reporting'); } });
  c.setEnabled(true); c.setForegroundBusy(true);
  let calls = 0;
  assert.equal(c.enqueue({ issueId: 'one', run: async () => { calls++; } }).accepted, true);
  assert.equal(c.enqueue({ issueId: 'one', run: async () => {} }).reason, 'duplicate');
  assert.equal(c.enqueue({ issueId: 'two', run: async () => {} }).reason, 'queue-full');
  c.setForegroundBusy(false); await flush(); assert.equal(calls, 1);
  c.dispose(); c.setEnabled(true);
  assert.equal(c.enqueue({ issueId: 'three', run: async () => {} }).reason, 'disabled');
  assert.equal(c.status().enabled, false);
  assert.throws(() => new ImprovementControl({ budget: { maxQueued: 0 } }), /invalid-improvement-budget/);
});
