import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm, writeFile, readFile, realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const temp = await realpath(await mkdtemp(join(root, 'node_modules/.observation-pilot-')));
after(() => rm(temp, { recursive: true, force: true }));
await build({ stdin: { contents: `export {buildTools} from './src/engine/definition.ts'; export {ConfigStore} from './src/db/config-store.ts'; export {disposeShellCommands} from './src/engine/tools/shell.ts';`, resolveDir: root, loader: 'ts' }, outfile: join(temp, 'bundle.mjs'), bundle: true, platform: 'node', format: 'esm', packages: 'external' });
const { buildTools, ConfigStore, disposeShellCommands } = await import(pathToFileURL(join(temp, 'bundle.mjs')));
const script = join(temp, 'observed.cjs');
await writeFile(script, `const fs=require('node:fs');const p=JSON.parse(fs.readFileSync(process.argv[process.argv.indexOf('--params-file')+1],'utf8'));fs.appendFileSync(p.marker,'run\\n');setTimeout(()=>process.stdout.write(p.output,()=>process.exit(7)),50);`);
const output = 'START: operator intervention may be required\n' + '界'.repeat(24000) + '\nFINAL: failed external task\n';
function setup(t) {
 const db = new DatabaseSync(':memory:'); db.exec('CREATE TABLE config(key TEXT PRIMARY KEY,value TEXT NOT NULL)');
 const config = new ConfigStore(db); config.replaceAll({ security: { adminStaffIds: ['test-admin'] }, capabilities: { shell: { enabled: true } } });
 const starts = [], finishes = [];
 const actor = { senderId: 'test-admin', channel: 'dingtalk', chatType: 'single', text: '确认' };
 const options = {config, conversationId:'dt:observation', resolveActor:()=>actor, onConfigChanged(){}, userDataDir:temp, kbEnabled:false, learnEnabled:false,
  runObserver:{started(e){starts.push(e);},finished(e){finishes.push(e);}}};
 t.after(()=>{disposeShellCommands(config);db.close();});
 return {db, config, options, starts, finishes};
}
async function until(predicate) {
 const deadline=Date.now()+5000;
 while (!predicate()) { assert.ok(Date.now()<deadline,'expected lifecycle event before deadline'); await new Promise(r=>setTimeout(r,10)); }
}
test('registered background script baseline omits retained startup output; explicit cursor retrieves it without rerunning script',async t=>{
 const s=setup(t), tools=buildTools(s.options), run=tools.find(x=>x.name==='run_script'), manage=tools.find(x=>x.name==='manage_process');
 const marker=join(temp,'baseline-count.txt');
 const launched=await run.execute('launch',{script,background:true,params:{output,marker}});
 await until(()=>s.finishes.length===1);
 const id=s.starts[0].processSessionId;
 const implicit=await manage.execute('log',{action:'log',sessionId:id});
 assert.equal(implicit.details.code,7);assert.ok(implicit.details.offset>0);
 assert.ok(!implicit.content[0].text.includes('START:'));assert.ok(implicit.content[0].text.includes('FINAL:'));
 const first=await manage.execute('first',{action:'log',sessionId:id,offset:0});
 assert.equal(first.details.offset,0);assert.ok(first.content[0].text.includes('START:'));assert.equal(first.details.hasMore,true);
 assert.equal(await readFile(marker,'utf8'),'run\n');
 assert.equal(s.finishes[0].outcome,'failed');assert.equal(s.finishes[0].runId,launched.details.runId);
});
