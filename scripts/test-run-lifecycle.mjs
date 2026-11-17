import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, readFile, readdir, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const work = await mkdtemp(join(root, "node_modules/.run-lifecycle-"));
after(() => rm(work, { recursive: true, force: true }));
await build({ stdin: { contents: `
export { ConfigStore } from './src/db/config-store.ts';
export { executeCommand, createRunCommandTool, createManageProcessTool, disposeShellCommands } from './src/engine/tools/shell.ts';
export { createRunScriptTool } from './src/engine/tools/run-script.ts';
export { buildTools } from './src/engine/definition.ts';
export { ImprovementRunTracker } from './src/engine/improvement/run-tracker.ts';
export { ParameterFileManager } from './src/engine/improvement/parameter-files.ts';
`, resolveDir: root, loader: "ts" }, outfile: join(work, "tools.mjs"), bundle: true, platform: "node", format: "esm", packages: "external" });
const { ConfigStore, executeCommand, createRunCommandTool, createManageProcessTool, disposeShellCommands, createRunScriptTool, buildTools, ImprovementRunTracker, ParameterFileManager } = await import(pathToFileURL(join(work, "tools.mjs")));
const script = join(work, "hold.cjs");
await writeFile(script, `const fs = require('node:fs');
if (process.argv[2] === '--params-file') {
 const file = process.argv[3];
 setTimeout(() => { console.log(fs.readFileSync(file, 'utf8')); }, 250);
} else if (process.argv[2] === 'hold') { setTimeout(() => {}, 10000); }
else { process.exit(Number(process.argv[2] || 0)); }
`);

async function until(predicate) {
 for (let i = 0; i < 300; i++) { if (predicate()) return; await delay(10); }
 assert.fail('terminal observer did not arrive within 3 seconds');
}
function fixture(t) {
 const db = new DatabaseSync(':memory:');
 db.exec('CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
 const config = new ConfigStore(db);
 config.replaceAll({ security: { adminStaffIds: ['test-admin'] }, capabilities: { shell: { enabled: true, allowedCommands: ['node'] } } });
 const actor = { channel: 'dingtalk', chatType: 'single', senderId: 'test-admin', text: '确认' };
 const starts = [], ends = [];
 const deps = { config, resolveActor: () => actor, onConfigChanged() {}, conversationId: 'test:runs', runObserver: { started(e) { starts.push(e); }, finished(e) { ends.push(e); } } };
 t.after(() => { disposeShellCommands(config); db.close(); });
 const run = (arg, extra = {}, signal) => executeCommand(deps, { command: `node "${script}" ${arg}`, ...extra }, signal);
 return { config, actor, deps, starts, ends, run };
}

test('registered run_script forwards trusted metadata to the shared executor observer', async t => {
 const f = fixture(t);
 const tracker = new ImprovementRunTracker();
 tracker.subscribe(f.deps.runObserver);
 const parameters = new ParameterFileManager(work); tracker.subscribe(parameters);
 const tools = buildTools({ ...f.deps, runObserver: tracker, parameterFiles: parameters, userDataDir: work, kbEnabled: false, learnEnabled: false });
 const tool = tools.find(tool => tool.name === 'run_script');
 assert.ok(tool);
 const result = await tool.execute('public-id', { script, params: { purpose: 'test-key' }, background: true });
 assert.equal(f.starts.length, 1);
 assert.equal(f.starts[0].runId, result.details.runId);
 assert.equal(f.starts[0].scriptPath, script);
 assert.equal(f.ends.length, 0);
 await until(() => f.ends.length === 1);
 assert.equal(f.ends[0].outcome, 'succeeded');
 await assert.rejects(stat(result.details.paramsFile), { code: 'ENOENT' });
});

test('background lifetime persists after launch, without polling; terminal is exactly once and metadata only', async t => {
 const f = fixture(t);
 const r = await f.run('hold', { background: true, runContext: { runId: 'trusted-run', scriptPath: script, versionId: 'v1', taskId: 'task' } });
 assert.equal(r.details.status, 'running');
 assert.equal(r.details.runId, 'trusted-run');
 await delay(80);
 assert.equal(f.starts.length, 1); assert.equal(f.ends.length, 0);
 process.kill(-r.details.pid, 'SIGKILL');
 await until(() => f.ends.length === 1);
 assert.equal(f.ends[0].outcome, 'unknown'); assert.equal(f.ends[0].code, null);
 assert.equal(f.ends[0].processSessionId, r.details.sessionId);
 assert.equal(f.ends[0].runId, 'trusted-run');
 assert.equal(f.ends[0].versionId, 'v1');
 assert.ok(f.ends[0].endedAt >= f.starts[0].startedAt);
 assert.equal(f.ends[0].durationMs, f.ends[0].endedAt - f.ends[0].startedAt);
 assert.deepEqual(Object.keys(f.ends[0]).sort(), ['runId','scriptPath','versionId','taskId','processSessionId','conversationId','startedAt','background','endedAt','durationMs','status','code','outcome'].sort());
 await createManageProcessTool(f.deps).execute('poll', { action: 'poll', sessionId: r.details.sessionId, waitSec: 0 });
 disposeShellCommands(f.config);
 await delay(30); assert.equal(f.ends.length, 1);
});

test('completed zero, nonzero, real OS spawn failure and unique default identities', async t => {
 const f = fixture(t);
 for (const code of [0, 7]) {
  const r = await f.run(String(code));
  await until(() => f.ends.length === code / 7 + 1);
  assert.equal(f.ends.at(-1).outcome, code === 0 ? 'succeeded' : 'failed');
  assert.equal(f.ends.at(-1).code, code);
  assert.equal(f.ends.at(-1).runId, r.details.runId);
 }
 const fail = await f.run('0', { workingDir: join(work, 'nonexistent-cwd') });
 await until(() => f.ends.length === 3);
 assert.equal(fail.details.status, 'failed');
 assert.equal(f.ends[2].outcome, 'not-started');
 assert.equal(f.starts.length, 3);
 assert.equal(new Set(f.ends.map(e => e.runId)).size, 3);
});

test('explicit cancellation, abort and timeout have distinct terminal classifications after close', async t => {
 const f = fixture(t);
 const r = await f.run('hold', { background: true });
 await createManageProcessTool(f.deps).execute('kill', { action: 'kill', sessionId: r.details.sessionId });
 await until(() => f.ends.length === 1);
 assert.equal(f.ends[0].outcome, 'cancelled'); assert.equal(f.ends[0].status, 'killed');
 assert.throws(() => process.kill(r.details.pid, 0), /ESRCH/);
 const ac = new AbortController();
 const pending = f.run('hold', {}, ac.signal);
 await until(() => f.starts.length === 2); ac.abort(); await pending;
 await until(() => f.ends.length === 2); assert.equal(f.ends[1].outcome, 'cancelled');
 f.config.update({ capabilities: { shell: { timeoutSec: 1 } } });
 await f.run('hold'); await until(() => f.ends.length === 3);
 assert.equal(f.ends[2].status, 'timed_out'); assert.equal(f.ends[2].outcome, 'failed');
});

test('observer throws cannot affect execution; public run_command cannot inject trusted context', async t => {
 const f = fixture(t);
 f.deps.runObserver = { started() { throw Error('sekret'); }, finished(e) { f.ends.push(e); throw Error('sekret'); } };
 const r = await createRunCommandTool(f.deps).execute('call', { command: `node "${script}" 0`, runContext: { runId: 'forged' } });
 await until(() => f.ends.length === 1);
 assert.equal(r.details.code, 0); assert.notEqual(r.details.runId, 'forged');
 assert.equal(f.ends[0].runId, r.details.runId);
});

test('execution refusals produce no observer callbacks (capability, identity, allowlist, hygiene, cwd, abort)', async t => {
 const f = fixture(t);
 f.config.update({ capabilities: { shell: { enabled: false } } });
 assert.equal((await f.run('0')).details.refused, true);
 f.config.update({ capabilities: { shell: { enabled: true } } });
 f.actor.senderId = 'viewer'; assert.equal((await f.run('0')).details.refused, true);
 f.config.update({ security: { people: [{ staffId: 'viewer', role: 'operator', name: 'test' }] } });
 assert.equal((await executeCommand(f.deps, { command: 'unlisted' })).details.refused, true);
 f.actor.senderId = 'test-admin';
 assert.equal((await executeCommand(f.deps, { command: 'pkill chrome' })).details.refused, true);
 assert.equal((await f.run('0', { workingDir: 'relative' })).details.refused, true);
 const ac = new AbortController(); ac.abort();
 assert.equal((await f.run('0', {}, ac.signal)).details.refused, true);
 assert.equal(f.starts.length, 0); assert.equal(f.ends.length, 0);
});

test('two concurrent real same-script runs retain distinct private parameters through background exit', async t => {
 const f = fixture(t); const calls = [];
 const userDataDir = join(work, 'private-params');
 const tool = createRunScriptTool({ ...f.deps, userDataDir, runCommand: async input => {
  calls.push(input);
  const result = await executeCommand(f.deps, input, input.signal);
  return { text: result.content[0].text };
 } });
 const results = await Promise.all(['first', 'second'].map(note => tool.execute('../../hostile', { script, params: { note }, background: true, runContext: { runId: 'forged' } })));
 assert.equal(f.starts.length, 2); assert.equal(f.ends.length, 0);
 assert.notEqual(results[0].details.paramsFile, results[1].details.paramsFile);
 for (let i = 0; i < 2; i++) {
  const { details } = results[i];
  assert.match(details.runId, /^[0-9a-f-]{36}$/);
  assert.equal(details.runId, calls[i].runContext.runId);
  assert.ok(details.paramsFile.endsWith(`${details.runId}.json`));
  assert.ok(!details.paramsFile.includes('hostile'));
  if (process.platform !== 'win32') assert.equal((await stat(details.paramsFile)).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(await readFile(details.paramsFile, 'utf8')), { note: i === 0 ? 'first' : 'second' });
 }
 await until(() => f.ends.length === 2);
 assert.ok(f.ends.every(e => e.outcome === 'succeeded' && e.scriptPath === script));
 const listed = await createManageProcessTool(f.deps).execute('list', { action: 'list' });
 for (const r of results) {
  const event = f.ends.find(e => e.runId === r.details.runId);
  const log = await createManageProcessTool(f.deps).execute('log', { action: 'log', sessionId: event.processSessionId });
  assert.ok(log.details.output.includes((await readFile(r.details.paramsFile, 'utf8'))));
 }
 assert.equal(listed.details.sessions.length, 2);
 assert.equal((await readdir(join(userDataDir, 'script-params'))).length, 1);
});
