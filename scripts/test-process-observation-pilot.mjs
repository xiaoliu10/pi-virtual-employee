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
await build({ stdin: { contents: `export {buildTools} from './src/engine/definition.ts'; export {ConfigStore} from './src/db/config-store.ts'; export {disposeShellCommands} from './src/engine/tools/shell.ts'; export {createProcessObservationHook} from './src/engine/improvement/process-observation-adapter.ts'; export {ImprovementCoordinator} from './src/engine/improvement/coordinator.ts'; export {ImprovementControl} from './src/engine/improvement/control.ts'; export {ImprovementStore} from './src/db/improvement-store.ts'; export {VersionBundles} from './src/engine/improvement/versions.ts';`, resolveDir: root, loader: 'ts' }, outfile: join(temp, 'bundle.mjs'), bundle: true, platform: 'node', format: 'esm', packages: 'external' });
const { buildTools, ConfigStore, disposeShellCommands, createProcessObservationHook, ImprovementCoordinator, ImprovementControl, ImprovementStore, VersionBundles } = await import(pathToFileURL(join(temp, 'bundle.mjs')));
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
 const cleanup=[];
 t.after(()=>{disposeShellCommands(config);for(const fn of cleanup)fn();db.close();});
 return {db, config, options, starts, finishes, cleanup};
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

test('real registered script observations discover omission, trial contiguous pages, then reuse without repeating external work',async t=>{
 const s=setup(t), control=new ImprovementControl(), store=new ImprovementStore(s.db);
 const versions=new VersionBundles({db:s.db,rootDir:join(temp,'pilot-versions')});
 let enabled=true;
 const coordinator=new ImprovementCoordinator({db:s.db,store,versions,control,enabled:()=>enabled});
 const hook=createProcessObservationHook({coordinator,enabled:()=>enabled});
 control.setEnabled(true);
 s.cleanup.push(()=>{hook.dispose();control.dispose();});
 const tools=buildTools({...s.options,processObservation:hook});
 const run=tools.find(x=>x.name==='run_script'), manage=tools.find(x=>x.name==='manage_process');
 async function launch(label){
  const marker=join(temp,`${label}-count.txt`), count=s.finishes.length;
  const result=await run.execute(label,{script,background:true,params:{output,marker}});
  await until(()=>s.finishes.length===count+1);
  const id=s.starts.find(e=>e.runId===result.details.runId).processSessionId;
  return {id,marker};
 }
 const baseline=await launch('discovery');
 const missed=await manage.execute('baseline',{action:'log',sessionId:baseline.id});
 assert.ok(missed.details.offset>0);
 await until(()=>!control.status().running && store.list().some(x=>x.status==='trial'));
 const trial=await launch('trial');
 const actor=s.options.resolveActor();actor.senderId='viewer';
 const denied=await manage.execute('denied',{action:'log',sessionId:trial.id});
 assert.ok(!denied.content[0].text.includes('START:'));actor.senderId='test-admin';
 let cursor=0;
 for(let i=0;i<10;i++){
  const page=await manage.execute(`page-${i}`,{action:'log',sessionId:trial.id});
  assert.equal(page.details.offset,cursor);assert.equal(page.details.code,7);
  if(i===0)assert.ok(page.content[0].text.includes('START:'));
  assert.ok(page.details.nextOffset>=cursor);cursor=page.details.nextOffset;
  if(!page.details.hasMore)break;
 }
 assert.equal(cursor,Buffer.byteLength(output));
 assert.ok(store.list().some(x=>x.status==='promoted'));
 assert.equal(coordinator.status()[0].naturalSamples.passed,1);
 enabled=false;control.setEnabled(false);
 const reused=await launch('reuse-disabled');
 const first=await manage.execute('reuse-first',{action:'log',sessionId:reused.id});
 assert.equal(first.details.offset,0);assert.ok(first.content[0].text.includes('START:'));
 let next=first.details.nextOffset;
 while(next<Buffer.byteLength(output)){
  const page=await manage.execute('reuse-next',{action:'log',sessionId:reused.id});
  assert.equal(page.details.offset,next);assert.ok(page.details.nextOffset>next);next=page.details.nextOffset;
 }
 assert.equal(coordinator.status()[0].naturalSamples.passed,2);
 for(const run of [baseline,trial,reused])assert.equal(await readFile(run.marker,'utf8'),'run\n');
 assert.ok(s.finishes.every(e=>e.outcome==='failed'));
 const evidence=JSON.stringify(s.db.prepare('SELECT * FROM rsi_business_verdicts').all());
 assert.ok(!evidence.includes('operator intervention'));assert.ok(!evidence.includes('test-admin'));
});

test('observation is after execution gates and applies only to authorized background scripts',async t=>{
 const s=setup(t);let attached=0,disposed=0;
 const hook={attach(){attached++;return {observer:{append(){},closed(){}},prepare(){},dispose(){disposed++;}};},dispose(){}};
 const tools=buildTools({...s.options,processObservation:hook});
 const run=tools.find(x=>x.name==='run_script'), command=tools.find(x=>x.name==='run_command');
 const marker=join(temp,'gated-count.txt');
 const args={script,background:true,params:{output:'small',marker}};
 s.config.update({capabilities:{shell:{enabled:false}}});
 await run.execute('disabled',args);assert.equal(attached,0);
 s.config.update({capabilities:{shell:{enabled:true}}});
 s.options.resolveActor().senderId='viewer';await run.execute('denied',args);assert.equal(attached,0);
 s.options.resolveActor().senderId='test-admin';
 await run.execute('foreground',{...args,background:false});assert.equal(attached,0);
 await command.execute('raw',{command:'node -e "process.exit(0)"',background:true,runContext:{scriptPath:script}});assert.equal(attached,0);
 await run.execute('background',args);assert.equal(attached,1);
 disposeShellCommands(s.config);assert.equal(disposed,1);
});

test('unverified observation never returns candidate log bytes or silently reruns the process',async t=>{
 const s=setup(t);let preparations=0;
 const hook={attach(){return {observer:{append(){},closed(){}},prepare(){preparations++;throw Error('test-key');},dispose(){}};},dispose(){}};
 const tools=buildTools({...s.options,processObservation:hook});
 const run=tools.find(x=>x.name==='run_script'), manage=tools.find(x=>x.name==='manage_process');
 const marker=join(temp,'failed-read-count.txt');await run.execute('launch',{script,background:true,params:{output,marker}});
 await until(()=>s.finishes.length===1);
 const id=s.starts[0].processSessionId;
 const failed=await manage.execute('invalid',{action:'log',sessionId:id});
 assert.equal(failed.isError,true);assert.equal(failed.details.observationFailed,true);
 assert.ok(!failed.content[0].text.includes('START:'));assert.ok(!failed.content[0].text.includes('test-key'));
 assert.equal(preparations,1);assert.equal(await readFile(marker,'utf8'),'run\n');
 const abort=new AbortController();abort.abort();
 await manage.execute('aborted',{action:'poll',sessionId:id,waitSec:0},abort.signal);
 assert.equal(preparations,1);
});
