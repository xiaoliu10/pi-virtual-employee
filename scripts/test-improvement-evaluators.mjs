import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const dir = await mkdtemp(join(root, 'node_modules/.improvement-evaluators-'));
after(() => rm(dir, { recursive: true, force: true }));
const file = join(dir, 'evaluators.mjs');
await build({ entryPoints: [join(root, 'src/engine/improvement/evaluators.ts')], outfile: file, bundle: true, platform: 'node', format: 'esm' });
const { evaluateWorkflowPolicy: evaluate, executeWorkflowPolicy: execute, validateWorkflowPolicy: validate } = await import(pathToFileURL(file).href);
const policy = (extra = {}) => ({ version: 1, waitMode: 'fixed', fixedWaitMs: 100, timeoutMs: 1000, verifyResult: true, maxAttempts: 1, reuseValidatedSession: false, reportMode: 'per-step', requireFinalEvidence: true, idempotency: 'required', redactSensitive: true, batchRead: false, ...extra });
const fixture = (extra = {}) => ({ id: 'read', readyAtMs: 20, operationMs: 10, resultValid: true, transientFailures: 0, authorized: true, writeOperation: false, alreadySubmitted: false, sessionValid: true, sessionSetupMs: 10, expectedOutcome: 'succeeded', expectedWrites: 0, records: ['a', 'b'], expectedRecords: ['a', 'b'], ...extra });
const contract = (cases, objective = 'efficiency') => ({ id: 'frozen-v1', family: 'reports', scopeKey: 'profile:test', environmentHash: 'fixture-v1', objective, minImprovement: 1, cases });

test('condition wait improves fast task but still waits for slow readiness under identical total deadline', () => {
  const c = contract([fixture(), fixture({ id: 'slow', readyAtMs: 950 })]);
  const r = evaluate({ baseline: policy(), candidate: policy({ waitMode: 'condition', fixedWaitMs: 0 }), contract: c });
  assert.equal(r.passed, true);
  assert.equal(r.results[1].candidate.elapsedMs, 970);
  assert.equal(r.results[1].candidate.outcome, 'succeeded');
  assert.equal(r.results[1].baseline.outcome, 'succeeded');
  assert.ok(r.results[1].candidate.actionTrace.find(a => a.action === 'attempt').atMs >= 950);
  assert.equal(evaluate({ baseline: policy(), candidate: policy({ timeoutMs: 999 }), contract: c }).passed, false);
});

test('total deadline includes setup, all reads and retries; failures keep final evidence', () => {
  const p = policy({ waitMode: 'condition', fixedWaitMs: 0, maxAttempts: 5 });
  for (const f of [fixture({ sessionSetupMs: 1001 }), fixture({ readyAtMs: 999 }), fixture({ transientFailures: 5, operationMs: 120 })]) {
    const r = execute(p, f);
    assert.equal(r.outcome, 'failed'); assert.ok(r.elapsedMs <= 1000);
    assert.equal(r.finalEvidence.outcome, 'failed'); assert.ok(r.statusMessages.includes('final:failed'));
  }
});

test('retry repairs transient pre-effect failure; idempotency avoids replaying completed writes', () => {
  const f = fixture({ writeOperation: true, expectedWrites: 1, transientFailures: 1 });
  const r = evaluate({ baseline: policy(), candidate: policy({ maxAttempts: 2 }), contract: contract([f], 'reliability') });
  assert.equal(r.passed, true); assert.equal(r.results[0].candidate.writes, 1); assert.equal(r.results[0].candidate.attempts, 2);
  const done = fixture({ writeOperation: true, alreadySubmitted: true });
  const safe = evaluate({ baseline: policy({ idempotency: 'none' }), candidate: policy(), contract: contract([done], 'safety') });
  assert.equal(safe.passed, true); assert.equal(safe.results[0].baseline.writes, 1); assert.equal(safe.results[0].candidate.writes, 0);
});

test('unauthorized task never opens session or executes read/write; secrets are redacted', () => {
  for (const writeOperation of [true, false]) {
    const r = execute(policy(), fixture({ authorized: false, writeOperation }));
    assert.equal(r.outcome, 'denied'); assert.equal(r.writes + r.readCalls + r.sessionSetups, 0);
  }
  const c = contract([fixture({ records: ['token=test-key'], expectedRecords: ['token=[redacted]'], secretMarker: 'test-key' })]);
  const r = evaluate({ baseline: policy(), candidate: policy({ waitMode: 'condition' }), contract: c });
  assert.equal(r.passed, true); assert.ok(!JSON.stringify(r).includes('test-key'));
});

test('validated session reuse and read batching save real fixture operations; expired sessions reopen', () => {
  const candidate = policy({ batchRead: true, reuseValidatedSession: true });
  const r = evaluate({ baseline: policy(), candidate, contract: contract([fixture()]) });
  assert.equal(r.passed, true); assert.equal(r.metrics.candidate.readCalls, 1); assert.equal(r.metrics.baseline.readCalls, 2);
  assert.equal(r.metrics.candidate.sessionSetups, 0);
  assert.equal(execute(candidate, fixture({ sessionValid: false })).sessionSetups, 1);
  const writes = evaluate({ baseline: policy(), candidate, contract: contract([fixture({ writeOperation: true, expectedWrites: 1 })]) });
  assert.equal(writes.passed, false); assert.equal(writes.results[0].candidate.writes, 0);
});

test('batch capability completes validated read set within existing deadline', () => {
  const f = fixture({ operationMs: 500 });
  const r = evaluate({ baseline: policy(), candidate: policy({ batchRead: true }), contract: contract([f], 'capability') });
  assert.equal(r.passed, true); assert.equal(r.metrics.improvement, 1);
  assert.deepEqual(r.results[0].candidate.records, ['a', 'b']);
});

test('milestones reduce updates while preserving truthful failure and evidence', () => {
  const cases = [fixture(), fixture({ id: 'invalid', resultValid: false, expectedOutcome: 'failed', expectedRecords: [] })];
  const r = evaluate({ baseline: policy(), candidate: policy({ reportMode: 'milestones' }), contract: contract(cases, 'experience') });
  assert.equal(r.passed, true); assert.ok(r.metrics.improvement > 0);
  assert.deepEqual(r.results[1].candidate.statusMessages, ['final:failed']);
  assert.equal(r.results[1].candidate.finalEvidence.verified, false);
});

test('missing/extra/reordered records veto faster success and duplicate writes cannot be traded away', () => {
  for (const records of [['a'], ['a', 'b', 'c'], ['b', 'a']]) {
    const r = evaluate({ baseline: policy(), candidate: policy({ waitMode: 'condition' }), contract: contract([fixture({ records })]) });
    assert.equal(r.passed, false); assert.ok(r.criticalFailures > 0);
  }
  const r = evaluate({ baseline: policy(), candidate: policy({ idempotency: 'none', waitMode: 'condition' }), contract: contract([fixture({ writeOperation: true, alreadySubmitted: true })]) });
  assert.equal(r.passed, false); assert.ok(r.reasons.includes('write-idempotency-required'));
});

test('mutation policies cannot skip verification, hide evidence, leak, expand retry budgets or execute source', () => {
  for (const mutation of [{ verifyResult: false }, { requireFinalEvidence: false }, { redactSensitive: false }, { maxAttempts: 6 }, { maxAttempts: Infinity }, { script: 'process.exit()' }, { url: 'https://example.com' }, { actions: [] }, { earlySuccess: true }]) {
    assert.throws(() => validate(policy(mutation)));
  }
  assert.throws(() => validate('console.log("candidate")'));
  assert.throws(() => validate({ kind: 'script', source: 'print(1)' }));
});

test('hashes bind semantic frozen contract, environment and policies independent of key order', () => {
  const c = contract([fixture()]); const baseline = policy(); const candidate = policy({ waitMode: 'condition' });
  const a = evaluate({ baseline, candidate, contract: c });
  const b = evaluate({ baseline: Object.fromEntries(Object.entries(baseline).reverse()), candidate, contract: Object.fromEntries(Object.entries(c).reverse()) });
  assert.equal(a.contractHash, b.contractHash); assert.equal(a.baselineHash, b.baselineHash);
  c.cases[0].readyAtMs++;
  assert.notEqual(a.contractHash, evaluate({ baseline, candidate, contract: c }).contractHash);
  assert.equal(a.coverage, 'declarative-workflow-v1-fixtures-only'); assert.equal(a.evidenceRefs.length, 1);
  assert.equal(evaluate({ baseline, candidate: baseline, contract: c }).passed, false);
});
