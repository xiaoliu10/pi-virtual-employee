import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, realpath, rm, writeFile, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const temp = await realpath(await mkdtemp(join(root, 'node_modules/.rsi-catalog-test-')));
after(() => rm(temp, { recursive: true, force: true }));
await build({ stdin: { contents: `export * from './src/engine/improvement/catalog-adapter.ts'; export * from './src/engine/improvement/coordinator.ts'; export * from './src/engine/improvement/control.ts'; export * from './src/engine/improvement/versions.ts'; export * from './src/db/improvement-store.ts'; export {buildTools} from './src/engine/definition.ts'; export {ConfigStore} from './src/db/config-store.ts';`, resolveDir: root, loader: 'ts' }, outfile: join(temp, 'bundle.mjs'), bundle: true, platform: 'node', format: 'esm', packages: 'external' });
const { createCatalogImprovementHook, ImprovementCoordinator, ImprovementControl, VersionBundles, ImprovementStore, buildTools, ConfigStore } = await import(pathToFileURL(join(temp, 'bundle.mjs')));
const rows = Array.from({ length: 24 }, (_, i) => ({ id: 'duplicate"\n', name: `中文\\\n\u0000${i}`, kind: i % 2 ? 'link' : 'file', partners: ['a/b', '"\n', '', '中文'], scenario: i % 2 ? null : '', description: i % 2 ? '大"\n'.repeat(100) : null, url: 'test-key', filePath: 'test-key', tags: ['test-key'], createdAt: 1, updatedAt: 2 }));
const expected = input => input.map(r => [r.id, r.name, r.kind, r.partners, r.scenario, r.description]);
const candidate = text => ({ entry: 'catalog-policy.json', files: { 'catalog-policy.json': text } });
async function idle(control) {
 for (let i = 0; i < 1000 && control.status().running; i++) await new Promise(resolve => setTimeout(resolve, 5));
 assert.equal(control.status().running, false);
}
function setup(t) {
 const db = new DatabaseSync(':memory:'), store = new ImprovementStore(db), control = new ImprovementControl();
 let enabled = false;
 const versions = new VersionBundles({ db, rootDir: join(temp, `versions-${Math.random()}`) });
 const coordinator = new ImprovementCoordinator({ db, store, versions, control, enabled: () => enabled });
 const hook = () => createCatalogImprovementHook({ coordinator, enabled: () => enabled });
 t.after(() => { control.dispose(); db.close(); });
 return { db, store, control, versions, coordinator, hook, enable(value) { enabled = value; control.setEnabled(value); } };
}
test('frozen independent fixtures, strict data policy, opaque evidence, smaller actual bytes', async () => {
 let adapter;
 const hook = createCatalogImprovementHook({ coordinator: { register(a) { adapter = a; }, select() {} }, enabled: () => true });
 hook.render('scope', rows);
 assert.ok(Object.isFrozen(adapter.contract)); assert.ok(Object.isFrozen(adapter.contract.cases[1][0].partners));
 const args = { baseline: adapter.baseline, contract: adapter.contract, signal: new AbortController().signal };
 const produced = await adapter.produce(args);
 const result = await adapter.evaluate({ ...args, candidate: produced });
 assert.equal(result.passed, true, JSON.stringify(result));
 assert.ok(result.metrics.candidateBytes < result.metrics.baselineBytes);
 console.log(`catalog representative UTF-8 bytes: ${result.metrics.baselineBytes} -> ${result.metrics.candidateBytes}`);
 for (const text of ['process.exit(0)', '{"version":1,"format":"other"}', '{"version":1,"format":"compact-json","code":"test-key"}']) {
  assert.equal((await adapter.evaluate({ ...args, candidate: candidate(text) })).passed, false);
 }
 assert.equal(adapter.verifyBusiness({ version: { id: 'fake' }, evidence: { passed: true }, contract: adapter.contract }).outcome, 'unknown');
});
test('natural baseline -> trial -> promotion -> reuse, disable and restart preserve stable, scoped output and no data persistence', async t => {
 const s = setup(t), hook = s.hook(), before = structuredClone(rows);
 assert.equal(hook.render('private-chat', rows), undefined); assert.equal(s.versions.list().length, 0);
 s.enable(true);
 assert.equal(hook.render('private-chat', rows), undefined);
 await idle(s.control);
 assert.equal(s.store.list()[0].status, 'trial');
 const output = hook.render('private-chat', rows);
 assert.deepEqual(JSON.parse(output), { columns: ['id', 'name', 'kind', 'partners', 'scenario', 'description'], rows: expected(rows) });
 assert.ok(!output.includes('test-key')); assert.deepEqual(rows, before);
 assert.equal(s.store.list()[0].status, 'promoted');
 assert.equal(hook.render('private-chat', rows), output);
 assert.deepEqual(JSON.parse(hook.render('private-chat', [])).rows, []);
 assert.equal(s.store.list().length, 1);
 s.enable(false);
 assert.equal(hook.render('private-chat', rows), output);
 // New coordinator represents process restart, with persistent DB/bundle state.
 const restarted = new ImprovementCoordinator({ db: s.db, store: s.store, versions: s.versions, control: s.control, enabled: () => false });
 const fresh = createCatalogImprovementHook({ coordinator: restarted, enabled: () => false });
 assert.equal(fresh.render('private-chat', rows), output);
 assert.equal(fresh.render('another-chat', rows), undefined);
 assert.equal(s.store.list().length, 1);
 assert.equal(s.db.prepare('SELECT COUNT(*) n FROM rsi_version_pins').get().n, 0);
 const persisted = JSON.stringify(s.db.prepare('SELECT * FROM improvement_issues').all());
 assert.ok(!persisted.includes('private-chat')); assert.ok(!persisted.includes('test-key'));
 assert.equal(s.db.prepare("SELECT COUNT(*) n FROM rsi_business_verdicts WHERE outcome='unknown'").get().n, 1);
});
test('corrupt promoted policy safely rolls back without replay or changing caller baseline', async t => {
 const s = setup(t), hook = s.hook(); s.enable(true);
 hook.render('corrupt-chat', rows); await idle(s.control); assert.ok(hook.render('corrupt-chat', rows));
 const stable = s.versions.list().find(v => v.roles.includes('stable'));
 const policyPath = join(stable.rootDir, stable.entry);
 await chmod(policyPath, 0o600); await writeFile(policyPath, '{"version":1,"format":"invalid"}');
 assert.equal(hook.render('corrupt-chat', rows), undefined);
 assert.equal(s.versions.list().find(v => v.id === stable.id).quarantined, true);
 assert.equal(hook.render('corrupt-chat', rows), undefined);
 assert.equal(s.db.prepare('SELECT COUNT(*) n FROM rsi_version_pins').get().n, 0);
});
test('sixteen lazy scopes maximum, no empty scope, no opportunity under four rows', () => {
 let registrations = 0, observations = 0;
 const hook = createCatalogImprovementHook({ coordinator: { register() { registrations++; }, select() {}, observe() { observations++; } }, enabled: () => true });
 assert.equal(hook.render('', rows), undefined);
 for (let i = 0; i < 20; i++) hook.render(`scope-${i}`, []);
 assert.equal(registrations, 16); assert.equal(observations, 0);
});
test('selected policy errors complete unknown once; frozen snapshot survives caller mutation', async () => {
 const entryPath = join(temp, 'selected-policy.json');
 await writeFile(entryPath, '{"version":1,"format":"compact-json"}');
 const input = structuredClone(rows), before = expected(structuredClone(input));
 let adapter, completions = 0, verdict;
 const coordinator = {
  register(a) { adapter = a; },
  select() {
   input[0].name = 'changed'; input[0].partners.push('changed');
   return { lease: { entryPath, version: { id: 'selected' } }, complete(evidence) { completions++; verdict = adapter.verifyBusiness({ version: { id: 'selected' }, evidence, contract: adapter.contract }); return verdict; } };
  },
 };
 const hook = createCatalogImprovementHook({ coordinator, enabled: () => true });
 assert.deepEqual(JSON.parse(hook.render('snapshot', input)).rows, before);
 assert.equal(completions, 1); assert.equal(verdict.outcome, 'passed');
 await writeFile(entryPath, '{"version":1,"format":"compact-json","extra":true}');
 assert.equal(hook.render('snapshot', input), undefined);
 assert.equal(completions, 2); assert.equal(verdict.outcome, 'unknown');
});
test('registered document tool reaches scoped trial and preserves typed metadata without duplicate query',async t=>{
 const s=setup(t);s.db.exec('CREATE TABLE config(key TEXT PRIMARY KEY,value TEXT NOT NULL)');
 const config=new ConfigStore(s.db);config.replaceAll({security:{adminStaffIds:['test-admin']}});
 let queries=0;const tools=buildTools({config,conversationId:'dt:catalog',resolveActor:()=>({senderId:'test-admin',channel:'dingtalk',chatType:'single',text:'列出文档'}),
  documentsEnabled:true,kbEnabled:false,learnEnabled:false,documents:{search(){queries++;return rows;}},catalogPresentation:s.hook()});
 const tool=tools.find(t=>t.name==='list_documents');assert.ok(tool);s.enable(true);
 const baseline=await tool.execute('first',{});assert.ok(baseline.content[0].text.includes('[id='));await idle(s.control);
 const trial=await tool.execute('second',{});assert.deepEqual(JSON.parse(trial.content[0].text).rows,expected(rows));
 assert.equal(queries,2);assert.equal(s.store.list()[0].status,'promoted');
 assert.equal(s.coordinator.status()[0].naturalSamples.passed,1);
});

test('fewer than four rows registers baseline without observing opportunities', t => {
 const s = setup(t), hook = s.hook(); s.enable(true);
 assert.equal(hook.render('small', rows.slice(0, 3)), undefined);
 assert.equal(s.store.list().length, 0);
 assert.equal(s.versions.list().length, 1);
 assert.equal(s.db.prepare('SELECT COUNT(*) n FROM rsi_version_pins').get().n, 0);
});
