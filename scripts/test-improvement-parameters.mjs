import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile, readFile, stat, symlink, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const work = await mkdtemp(join(root, 'node_modules/.parameter-files-'));
after(() => rm(work, { recursive: true, force: true }));
await build({ stdin: { contents: `
export { ParameterFileManager, PARAMETER_LIMITS } from './src/engine/improvement/parameter-files.ts';
export { ImprovementRunTracker } from './src/engine/improvement/run-tracker.ts';
export { createRunScriptTool } from './src/engine/tools/run-script.ts';
export { ConfigStore } from './src/db/config-store.ts';
export { executeCommand, disposeShellCommands } from './src/engine/tools/shell.ts';
`, resolveDir: root, loader: 'ts' }, outfile: join(work, 'test.mjs'), bundle: true, platform: 'node', format: 'esm', packages: 'external' });
const { ParameterFileManager, PARAMETER_LIMITS, ImprovementRunTracker, createRunScriptTool, ConfigStore, executeCommand, disposeShellCommands } = await import(pathToFileURL(join(work, 'test.mjs')));
const script = join(work, 'read.cjs');
await writeFile(script, `const fs = require('node:fs'); const file = process.argv[3]; setTimeout(() => { const p = JSON.parse(fs.readFileSync(file, 'utf8')); process.exit(p.fail ? 7 : 0); }, 150);`);
const stem = 'script-01234567';
async function manager() { const dir = await mkdtemp(join(work, 'profile-')); return { dir, files: new ParameterFileManager(dir) }; }
async function until(predicate) { for (let n = 0; n < 400; n++) { if (predicate()) return; await delay(10); } assert.fail('terminal lifecycle did not arrive'); }
async function fixture(t) {
 const { dir, files } = await manager();
 const db = new DatabaseSync(':memory:'); db.exec('CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
 const config = new ConfigStore(db);
 config.replaceAll({ security: { adminStaffIds: ['test-admin'] }, capabilities: { shell: { enabled: true, allowedCommands: ['node'] } } });
 const tracker = new ImprovementRunTracker(); tracker.subscribe(files);
 const ends = []; tracker.subscribe({ started() {}, finished(e) { ends.push(e); } });
 const deps = { config, resolveActor: () => ({ channel: 'dingtalk', chatType: 'single', senderId: 'test-admin', text: '确认' }), onConfigChanged() {}, conversationId: 'test:params', runObserver: tracker };
 const runCommand = async input => { const r = await executeCommand(deps, input, input.signal); return { text: r.content.map(c => c.text).join('\n'), isError: r.details?.refused === true }; };
 const tool = createRunScriptTool({ ...deps, userDataDir: dir, parameterFiles: files, runCommand });
 t.after(() => { disposeShellCommands(config); db.close(); });
 return { dir, files, config, tracker, ends, tool, deps, runCommand };
}
test('real observer: background survives return, concurrent parameters stay distinct, terminal cleans while RSI is off', async t => {
 const f = await fixture(t);
 const results = await Promise.all(['test-key', 'sekret'].map(value => f.tool.execute('same-call', { script, params: { value, domain: 'example.com' }, background: true })));
 assert.notEqual(results[0].details.paramsFile, results[1].details.paramsFile);
 for (const [i, r] of results.entries()) {
  assert.equal(JSON.parse(await readFile(r.details.paramsFile, 'utf8')).value, ['test-key', 'sekret'][i]);
  if (process.platform !== 'win32') { assert.equal((await stat(r.details.paramsFile)).mode & 0o777, 0o600); assert.equal((await stat(dirname(r.details.paramsFile))).mode & 0o777, 0o700); }
 }
 assert.equal(f.tracker.count(), 2);
 await until(() => f.ends.length === 2);
 for (const r of results) assert.equal(existsSync(r.details.paramsFile), false);
 assert.equal(f.files.reconcile().files, 0);
});
test('real observer: synchronous success, failure, spawn failure and immediate gate refusal do not leak', async t => {
 const f = await fixture(t);
 for (const params of [{}, { fail: 'yes' }]) {
  const r = await f.tool.execute('sync', { script, params });
  await until(() => !existsSync(r.details.paramsFile));
 }
 const failed = await f.tool.execute('spawn', { script, workingDir: join(work, 'missing') });
 await until(() => !existsSync(failed.details.paramsFile));
 assert.equal(f.ends.at(-1).outcome, 'not-started');
 f.config.update({ capabilities: { shell: { enabled: false } } });
 const refused = await f.tool.execute('refused', { script, params: { credential: 'sekret' } });
 assert.equal(refused.isError, true);
 assert.equal(f.files.reconcile().files, 0);
});
test('real terminal before wrapper returns is idempotent and never resurrects a file', async t => {
 const f = await fixture(t);
 const tool = createRunScriptTool({ ...f.deps, userDataDir: f.dir, parameterFiles: f.files, runCommand: async input => {
  const result = await f.runCommand(input);
  await until(() => f.ends.length === 1);
  assert.equal(f.files.reconcile().files, 0);
  return result;
 } });
 const r = await tool.execute('early', { script });
 assert.equal(existsSync(r.details.paramsFile), false);
});
test('no start callback: uncertain return or throw retains file; explicit refusal only cleans its own run', async () => {
 const { dir, files } = await manager();
 const tool = createRunScriptTool({ userDataDir: dir, parameterFiles: files, runCommand: async () => ({ text: 'finished background session nonsense' }) });
 const r = await tool.execute('unknown', { script, background: true });
 assert.equal(existsSync(r.details.paramsFile), true);
 const refusing = createRunScriptTool({ userDataDir: dir, parameterFiles: files, runCommand: async () => ({ text: 'denied', isError: true }) });
 await refusing.execute('unknown', { script });
 assert.equal(files.reconcile().files, 1);
 const throwing = createRunScriptTool({ userDataDir: dir, parameterFiles: files, runCommand: async () => { throw new Error('adapter failed'); } });
 await assert.rejects(throwing.execute('throw', { script }));
 assert.equal(files.reconcile().files, 2);
});
test('capacity limits bound UTF-8 bytes, count and aggregate; restart preserves unknown files', async () => {
 const { dir, files } = await manager();
 assert.throws(() => files.allocate(randomUUID(), stem, '界'.repeat(400000)), /能力不可用/);
 for (let i = 0; i < 16; i++) files.allocate(randomUUID(), stem, 'x'.repeat(PARAMETER_LIMITS.fileBytes));
 assert.throws(() => files.allocate(randomUUID(), stem, 'x'), /能力不可用/);
 const restarted = new ParameterFileManager(dir);
 assert.deepEqual(restarted.reconcile(), { files: 16, bytes: 16 * 1024 * 1024, unknownFiles: 16 });
 assert.throws(() => restarted.allocate(randomUUID(), stem, 'x'), /能力不可用/);
 const other = await manager();
 for (let i = 0; i < 256; i++) other.files.allocate(randomUUID(), stem, '{}');
 assert.throws(() => other.files.allocate(randomUUID(), stem, '{}'), /能力不可用/);
});
test('reject path injection, symlink roots/subdirectories/files; mismatched terminal cannot delete another run', async () => {
 const { dir, files } = await manager();
 assert.throws(() => files.allocate('../escape', stem, '{}'));
 assert.throws(() => files.allocate(randomUUID(), '../escape-01234567', '{}'));
 const id = randomUUID(), file = files.allocate(id, stem, '{}');
 files.started({ runId: id, processSessionId: 'owner' });
 files.finished({ runId: id, processSessionId: 'other', status: 'exited' });
 files.invocationReturned(id, { refused: true });
 assert.equal(existsSync(file), true);
 files.finished({ runId: id, processSessionId: 'owner', status: 'running' });
 assert.equal(existsSync(file), true);
 files.finished({ runId: id, processSessionId: 'owner', status: 'exited' });
 assert.equal(existsSync(file), false);
 const outside = join(work, 'outside'); await mkdir(outside);
 await symlink(outside, join(dir, 'script-params', stem), 'dir');
 assert.throws(() => files.allocate(randomUUID(), stem, '{}'));
 const linked = await manager(); await symlink(outside, join(linked.dir, 'script-params'), 'dir');
 assert.throws(() => linked.files.allocate(randomUUID(), stem, '{}'));
 const replaced = await manager(); const rid = randomUUID(), rf = replaced.files.allocate(rid, stem, '{}');
 const target = join(outside, 'secret'); await writeFile(target, 'sekret');
 await rm(rf); await symlink(target, rf);
 replaced.files.invocationReturned(rid, { refused: true });
 assert.equal(await readFile(target, 'utf8'), 'sekret');
 assert.throws(() => replaced.files.allocate(randomUUID(), stem, '{}'));
});
