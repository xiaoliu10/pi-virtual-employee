import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const dir = await mkdtemp(join(root, 'node_modules/.improvement-control-'));
after(() => rm(dir, { recursive: true, force: true }));
const file = join(dir, 'control.mjs');
await build({ entryPoints: [join(root, 'src/engine/improvement/control.ts')], outfile: file, bundle: true, platform: 'node', format: 'esm' });
const { ImprovementControl } = await import(pathToFileURL(file).href);
const flush = () => new Promise(resolve => setImmediate(resolve));
function deferred() { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; }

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
