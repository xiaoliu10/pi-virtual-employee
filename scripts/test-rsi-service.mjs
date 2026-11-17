import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { build } from 'esbuild';

const repo = dirname(dirname(fileURLToPath(import.meta.url)));
const scratch = fs.realpathSync(await mkdtemp(join(tmpdir(), 'rsi-service-')));
const bundle = join(scratch, 'service.js');
await build({ entryPoints: [join(repo, 'src/engine/script-efficiency/service.ts'), join(repo, 'src/engine/script-efficiency/store.ts')], outdir: scratch, bundle: true, platform: 'node', format: 'esm' });
const { ScriptEfficiencyService } = await import(pathToFileURL(bundle).href);
const { VersionStore } = await import(pathToFileURL(join(scratch, 'store.js')).href);
process.on('exit', () => fs.rmSync(scratch, { recursive: true, force: true }));
const baseline = '# example.com\nimport time\ntime.sleep(2)\npage.wait_for_selector("ready", timeout=3000)\n';
const candidate = baseline.replace('time.sleep(2)', '');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(predicate) {
  for (let i = 0; i < 200; i++) { if (predicate()) return; await sleep(5); }
  assert.fail('condition did not settle');
}
function deferred() { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; }
function fixture(overrides = {}) {
  const dir = fs.mkdtempSync(join(scratch, 'case-'));
  const path = join(dir, 'script.py');
  fs.writeFileSync(path, baseline, { mode: 0o750 });
  let enabled = true, listener, analyses = 0, verifications = 0;
  const options = { rootDir: join(dir, 'versions'), analyzerPath: join(dir, 'unused.py'), enabled: () => enabled,
    subscribe: fn => { listener = fn; return () => { listener = undefined; }; },
    analyze: async () => { analyses++; return { version: 1, findings: [], candidate: { source: candidate, changes: [] } }; },
    verify: async () => { verifications++; return { ok: true, reason: 'sekret', checks: ['test-key'] }; }, ...overrides };
  const service = new ScriptEfficiencyService(options);
  return { service, path, dir, options, analyses: () => analyses, verifications: () => verifications,
    toggle: value => { enabled = value; listener?.(); }, text: () => fs.readFileSync(path, 'utf8'),
    begin: () => service.beginRun({ scriptPath: path, conversationId: 'test', runId: 'run' }),
    done: async () => { await waitFor(() => !service.status().running && service.status().queued === 0); },
  };
}
async function apply(f) { const handle = await f.begin(); assert.ok(handle); handle.finish({ ok: true, durationMs: 12 }); await f.done(); assert.equal(f.text(), candidate); }

test('default off performs zero file IO and no callbacks/analyzer', async () => {
  let calls = 0;
  const service = new ScriptEfficiencyService({ rootDir: '/missing', analyzerPath: '/missing', enabled: () => false,
    allowedScript: () => { calls++; return true; }, analyze: async () => { calls++; throw Error(); } });
  // existsSync is deliberately NOT stubbed: beginRun (the disabled path) must
  // not touch the filesystem at all, but status() is allowed ONE stat of the
  // store root so persisted records stay discoverable after a restart with the
  // switch off (review F1) — it must not create anything or read targets.
  const names = ['lstatSync', 'statSync', 'readFileSync', 'mkdirSync', 'realpathSync', 'writeFileSync'];
  const originals = new Map(names.map(name => [name, fs[name]]));
  try {
    for (const name of names) fs[name] = () => { throw Error('unexpected IO'); };
    syncBuiltinESMExports();
    assert.equal(await service.beginRun({ scriptPath: '/missing.py', conversationId: 'test', runId: 'test' }), undefined);
    assert.deepEqual(service.status(), { enabled: false, running: false, queued: 0, recent: [] });
    assert.equal(fs.existsSync('/missing'), false, 'status must not have created the storage root');
    assert.equal(calls, 0);
  } finally { for (const [name, original] of originals) fs[name] = original; syncBuiltinESMExports(); service.dispose(); }
});

test('successful apply retains private copies, mode, persisted records and reuses candidate', async () => {
  const f = fixture(); await apply(f);
  assert.equal(fs.statSync(f.path).mode & 0o777, 0o750);
  const record = f.service.status().recent.find(r => r.state === 'applied'); assert.ok(record);
  assert.equal(fs.statSync(f.options.rootDir).mode & 0o777, 0o700);
  for (const name of fs.readdirSync(f.options.rootDir)) assert.equal(fs.statSync(join(f.options.rootDir, name)).mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(join(f.options.rootDir, `${record.id}.baseline.py`), 'utf8'), baseline);
  assert.equal(fs.readFileSync(join(f.options.rootDir, `${record.id}.candidate.py`), 'utf8'), candidate);
  const next = await f.begin(); next.finish({ ok: true, durationMs: 2 }); await f.done();
  assert.equal(f.analyses(), 1); assert.equal(f.verifications(), 1);
  assert.ok(!JSON.stringify(f.service.status()).includes('sekret'));
  f.service.dispose();
  const reopened = new ScriptEfficiencyService({ ...f.options, enabled: () => false });
  assert.deepEqual(await reopened.rollback(record.id), { ok: true }); assert.equal(f.text(), baseline); reopened.dispose();
});

for (const stage of ['analyze', 'verify']) test(`disable/re-enable discards late ${stage} ignoring abort`, async () => {
  const late = deferred(); let started = false;
  const f = fixture({ [stage]: async () => { started = true; return late.promise; } });
  (await f.begin()).finish({ ok: true, durationMs: 1 }); await waitFor(() => started);
  f.toggle(false); f.toggle(true);
  late.resolve(stage === 'analyze' ? { version: 1, findings: [], candidate: { source: candidate, changes: [] } } : { ok: true, reason: '', checks: [] });
  await f.done(); assert.equal(f.text(), baseline); assert.ok(!f.service.status().recent.some(r => r.state === 'applied')); f.service.dispose();
});

test('concurrent active runs defer analysis and newly active runs block application', async () => {
  const late = deferred(); let started = false;
  const f = fixture({ verify: async () => { started = true; return late.promise; } });
  const first = await f.begin(), second = await f.begin(); first.finish({ ok: true, durationMs: 1 });
  await sleep(15); assert.equal(f.analyses(), 0); second.finish({ ok: true, durationMs: 1 }); await waitFor(() => started);
  const third = await f.begin(); late.resolve({ ok: true, reason: '', checks: [] });
  await f.done(); assert.equal(f.text(), baseline); third.finish({ ok: true, durationMs: 1 }); await f.done(); f.service.dispose();
});

test('in-place source edit is never overwritten', async () => {
  const late = deferred(); let started = false;
  const f = fixture({ verify: async () => { started = true; return late.promise; } });
  (await f.begin()).finish({ ok: true, durationMs: 1 }); await waitFor(() => started);
  fs.writeFileSync(f.path, '# changed\n'); late.resolve({ ok: true, reason: '', checks: [] }); await f.done();
  assert.equal(f.text(), '# changed\n'); f.service.dispose();
});

test('failing verifier skips candidate and cooldown dedupes repeated natural runs', async () => {
  const f = fixture({ verify: async () => ({ ok: false, reason: baseline, checks: [] }) });
  for (let i = 0; i < 3; i++) { (await f.begin()).finish({ ok: true, durationMs: 1 }); await f.done(); }
  assert.equal(f.text(), baseline); assert.equal(f.analyses(), 1);
  assert.ok(!JSON.stringify(f.service.status()).includes('time.sleep')); f.service.dispose();
});

test('later natural failure rolls back only candidate hash, waits for active lease', async () => {
  const f = fixture(); await apply(f);
  const failing = await f.begin(), concurrent = await f.begin();
  failing.finish({ ok: false, durationMs: 1 }); assert.equal(f.text(), candidate);
  // Review F8 (user ruling): a later OK run must NOT consume the armed
  // rollback — only a genuine later FAILED run triggers the restore.
  concurrent.finish({ ok: true, durationMs: 1 }); await f.done(); assert.equal(f.text(), candidate);
  const later = await f.begin(); later.finish({ ok: false, durationMs: 1 }); await f.done();
  assert.equal(f.text(), baseline);
  assert.ok(f.service.status().recent.some(r => r.reason === 'later-natural-run-failed')); f.service.dispose();
});

test('manual rollback refuses active and changed sources, remains available disabled', async () => {
  const f = fixture(); await apply(f); const id = f.service.status().recent.find(r => r.state === 'applied').id;
  const running = await f.begin(); f.toggle(false);
  assert.equal((await f.service.rollback(id)).reason, 'active-run'); running.finish({ ok: true, durationMs: 1 });
  fs.writeFileSync(f.path, '# external\n'); assert.equal((await f.service.rollback(id)).reason, 'current-hash-mismatch');
  fs.writeFileSync(f.path, candidate); assert.deepEqual(await f.service.rollback(id), { ok: true }); f.service.dispose();
});

test('oversized, unreadable, symlink and unsupported inputs skipped safely', async () => {
  const f = fixture();
  fs.writeFileSync(f.path, 'x'.repeat(256 * 1024 + 1)); assert.equal(await f.begin(), undefined);
  fs.writeFileSync(f.path, baseline); fs.chmodSync(f.path, 0); assert.equal(await f.begin(), undefined); fs.chmodSync(f.path, 0o600);
  const link = join(f.dir, 'link.py'); fs.symlinkSync(f.path, link);
  assert.equal(await f.service.beginRun({ scriptPath: link, conversationId: '', runId: '' }), undefined);
  assert.equal(f.analyses(), 0); f.service.dispose();
});

test('oversized candidate is skipped before verifier', async () => {
  const f = fixture({ analyze: async () => ({ version: 1, findings: [], candidate: { source: 'x'.repeat(256 * 1024 + 1), changes: [] } }) });
  (await f.begin()).finish({ ok: true, durationMs: 1 }); await f.done(); assert.equal(f.verifications(), 0); assert.equal(f.text(), baseline); f.service.dispose();
});

test('dispose aborts hung injected work without target mutation', async () => {
  let started = false;
  const f = fixture({ analyze: async () => { started = true; return new Promise(() => {}); } });
  (await f.begin()).finish({ ok: true, durationMs: 1 }); await waitFor(() => started); f.service.dispose();
  await f.done(); assert.equal(f.text(), baseline);
});

test('CLI invokes only injected command/analyzer in analyze and verify modes', async () => {
  const f = fixture({ analyze: undefined, verify: undefined, pythonCommand: process.execPath });
  const cli = join(f.dir, 'analyzer.mjs');
  fs.writeFileSync(cli, `let input=''; for await (const chunk of process.stdin) input+=chunk; const data=JSON.parse(input);\nif(process.argv[2]==='analyze') console.log(JSON.stringify({version:1,findings:[],candidate:{source:data.source.replace('time.sleep(2)',''),changes:[]}})); else console.log(JSON.stringify({ok:true,reason:'ok',checks:[]}));`);
  f.options.analyzerPath = cli; await apply(f); f.service.dispose();
});

test('CLI output bounded and child aborted on disable', async () => {
  const f = fixture({ analyze: undefined, verify: undefined, pythonCommand: process.execPath });
  const cli = join(f.dir, 'analyzer.mjs'); f.options.analyzerPath = cli;
  fs.writeFileSync(cli, `process.stdout.write('x'.repeat(3*1024*1024));`);
  (await f.begin()).finish({ ok: true, durationMs: 1 }); await f.done(); assert.equal(f.text(), baseline); f.service.dispose();
  const g = fixture({ analyze: undefined, verify: undefined, pythonCommand: process.execPath });
  const hung = join(g.dir, 'analyzer.mjs'); g.options.analyzerPath = hung;
  fs.writeFileSync(hung, 'setInterval(()=>{},1000);');
  (await g.begin()).finish({ ok: true, durationMs: 1 }); await waitFor(() => g.service.status().running);
  g.toggle(false); await g.done(); assert.equal(g.text(), baseline); g.service.dispose();
});

test('recent list bounded and pending apply recovered on reopen', async () => {
  const f = fixture(); await apply(f);
  const id = f.service.status().recent.find(r => r.state === 'applied').id;
  for (let i = 0; i < 110; i++) (await f.begin()).finish({ ok: true, durationMs: i });
  assert.equal(f.service.status().recent.length, 100); f.service.dispose();
  const file = join(f.options.rootDir, 'records.json'); const data = JSON.parse(fs.readFileSync(file, 'utf8')); data.versions[0].state = 'pending'; fs.writeFileSync(file, JSON.stringify(data));
  const reopened = new ScriptEfficiencyService({ ...f.options, enabled: () => false });
  assert.deepEqual(await reopened.rollback(id), { ok: true }); assert.equal(f.text(), baseline); reopened.dispose();
});

test('later failed run never rolls back externally edited candidate', async () => {
  const f = fixture(); await apply(f); const running = await f.begin();
  fs.writeFileSync(f.path, '# user edit\n'); running.finish({ ok: false, durationMs: 1 });
  assert.equal(f.text(), '# user edit\n'); f.service.dispose();
});

test('hung analyzer CLI times out and releases worker', async () => {
  const f = fixture({ analyze: undefined, verify: undefined, pythonCommand: process.execPath });
  const cli = join(f.dir, 'analyzer.mjs'); f.options.analyzerPath = cli;
  fs.writeFileSync(cli, 'setInterval(()=>{},1000);');
  (await f.begin()).finish({ ok: true, durationMs: 1 });
  const started = Date.now();
  while (f.service.status().running && Date.now() - started < 12_000) await sleep(25);
  assert.equal(f.service.status().running, false); assert.equal(f.text(), baseline); f.service.dispose();
});

test('prune caps terminal versions per path and removes their copies, pending untouched (review F7)', async () => {
  const dir = fs.mkdtempSync(join(scratch, 'prune-'));
  const store = new VersionStore(join(dir, 'versions'));
  const mkVersion = (id, path, state) => ({ id, path, baselineHash: 'b' + id, candidateHash: 'c' + id, mode: 0o750, timestamp: 1, state });
  const idA = (i) => `aaaa${String(i).padStart(4, '0')}-1111-2222-3333-444444444444`;
  // 12 terminal versions for path A (cap 10), 1 for path B, 1 pending for A.
  for (let i = 0; i < 12; i++) {
    const id = idA(i);
    store.load().versions.push(mkVersion(id, '/x/a.py', 'applied'));
    store.copy(id, 'baseline', 'baseline-' + i);
    store.copy(id, 'candidate', 'candidate-' + i);
  }
  store.load().versions.push(mkVersion('bbbb0000-1111-2222-3333-444444444444', '/x/b.py', 'rolled-back'));
  store.copy('bbbb0000-1111-2222-3333-444444444444', 'baseline', 'b-baseline');
  const pendingId = 'ffff0000-1111-2222-3333-444444444444';
  store.load().versions.push(mkVersion(pendingId, '/x/a.py', 'pending'));
  store.copy(pendingId, 'baseline', 'p-baseline');
  store.save();

  store.prune(10);
  const kept = store.load().versions;
  const keptA = kept.filter((v) => v.path === '/x/a.py' && v.state === 'applied');
  assert.equal(keptA.length, 10, 'terminal versions per path capped at 10');
  assert.equal(kept.some((v) => v.id === pendingId), true, 'pending versions are never pruned');
  assert.equal(kept.some((v) => v.path === '/x/b.py'), true, 'other paths untouched');
  // The 2 oldest A versions had their copies removed; the survivors keep theirs.
  assert.equal(fs.existsSync(join(dir, 'versions', idA(0) + '.baseline.py')), false);
  assert.equal(fs.existsSync(join(dir, 'versions', idA(0) + '.candidate.py')), false);
  assert.equal(fs.existsSync(join(dir, 'versions', idA(11) + '.baseline.py')), true);
  assert.equal(fs.readFileSync(join(dir, 'versions', pendingId + '.baseline.py'), 'utf8'), 'p-baseline');
  // Second prune is a no-op.
  const snapshot = JSON.stringify(store.load().versions);
  store.prune(10);
  assert.equal(JSON.stringify(store.load().versions), snapshot);
});
