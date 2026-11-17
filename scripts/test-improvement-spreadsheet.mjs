import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, realpath, rm, chmod, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import XLSX from 'xlsx';
import { readFile } from 'node:fs/promises';
const root=dirname(dirname(fileURLToPath(import.meta.url)));
const temp=await realpath(await mkdtemp(join(root,'node_modules/.sheet-improvement-')));
after(()=>rm(temp,{recursive:true,force:true}));
await build({stdin:{contents:`export * from './src/engine/improvement/spreadsheet-adapter.ts'; export * from './src/engine/improvement/coordinator.ts'; export * from './src/engine/improvement/control.ts'; export * from './src/engine/improvement/versions.ts'; export * from './src/db/improvement-store.ts'; export {buildTools} from './src/engine/definition.ts'; export {ConfigStore} from './src/db/config-store.ts'; export {DownloadService} from './src/downloads/download-service.ts';`,resolveDir:root,loader:'ts'},outfile:join(temp,'bundle.mjs'),bundle:true,platform:'node',format:'esm',packages:'external'});
const {createSpreadsheetImprovementHook,ImprovementCoordinator,ImprovementControl,VersionBundles,ImprovementStore,buildTools,ConfigStore,DownloadService}=await import(pathToFileURL(join(temp,'bundle.mjs')));
const sheet={'!ref':'C3:E1000',C3:{t:'s',v:'amount'},D3:{t:'s',v:'rate'},E3:{t:'s',v:'amount'},C4:{t:'n',v:12.5,w:'$12.50'},C5:{t:'s',v:'1,000'},C6:{t:'n',v:-2.5},C7:{t:'e',v:7},C8:{t:'b',v:true},D4:{t:'n',v:.25,w:'25%'},D5:{t:'n',v:.5,f:'1/2'},E1000:{t:'n',v:0}};
const expected=[{name:'amount',sum:1010,avg:1010/3,min:-2.5,max:1000,count:3},{name:'rate',sum:.75,avg:.375,min:.25,max:.5,count:2},{name:'amount',sum:0,avg:0,min:0,max:0,count:1}];
const input={conversationId:'private-chat',ownerId:'private-owner',sheet,headers:['amount','rate','amount'],baseline:()=>structuredClone(expected)};
function fixture(t){
 const db=new DatabaseSync(':memory:'),store=new ImprovementStore(db),control=new ImprovementControl();let enabled=false;
 const versions=new VersionBundles({db,rootDir:join(temp,`versions-${Math.random()}`)});
 const coordinator=new ImprovementCoordinator({db,store,versions,control,enabled:()=>enabled});
 const hook=createSpreadsheetImprovementHook({coordinator,enabled:()=>enabled});
 t.after(()=>{control.dispose();db.close();});
 return {db,store,control,versions,coordinator,hook,enable(value){enabled=value;control.setEnabled(value);}};
}
async function idle(control){for(let i=0;i<500&&control.status().running;i++)await new Promise(r=>setTimeout(r,5));assert.equal(control.status().running,false);}
test('actual sparse snapshot discovers policy, independently checks aggregate semantics, promotes and reuses while disabled',async t=>{
 const s=fixture(t);assert.equal(s.hook.summarize(input),undefined);assert.equal(s.versions.list().length,0);
 s.enable(true);assert.deepEqual(s.hook.summarize(input),expected);await idle(s.control);assert.equal(s.store.list()[0].status,'trial');
 const noBaseline={...input,baseline:()=>{throw Error('candidate must not rerun baseline');}};
 assert.deepEqual(s.hook.summarize(noBaseline),expected);assert.equal(s.store.list()[0].status,'promoted');
 s.enable(false);assert.deepEqual(s.hook.summarize(noBaseline),expected);
 const restarted=new ImprovementCoordinator({db:s.db,store:s.store,versions:s.versions,control:s.control,enabled:()=>false});
 const hook=createSpreadsheetImprovementHook({coordinator:restarted,enabled:()=>false});
 assert.deepEqual(hook.summarize(noBaseline),expected);
 assert.equal(hook.summarize({...input,ownerId:'another-owner'}),undefined);
 assert.equal(hook.summarize({...input,conversationId:'another-chat'}),undefined);
 assert.equal(s.db.prepare('SELECT COUNT(*) n FROM rsi_version_pins').get().n,0);
 assert.equal(s.coordinator.status()[0].naturalSamples.passed,3);
 for(const table of s.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all()){
  const persisted=JSON.stringify(s.db.prepare(`SELECT * FROM "${table.name}"`).all());
  assert.ok(!persisted.includes('private-owner'));assert.ok(!persisted.includes('private-chat'));assert.ok(!persisted.includes('$12.50'));
 }
});
test('strict policy and independent verifier reject extra fields, bad totals and forged receipts',async()=>{
 let adapter;
 const hook=createSpreadsheetImprovementHook({coordinator:{register(a){adapter=a;},select(){}},enabled:()=>true});hook.summarize(input);
 const args={baseline:adapter.baseline,contract:adapter.contract,signal:new AbortController().signal};
 const candidate=await adapter.produce(args);const result=await adapter.evaluate({...args,candidate});
 assert.equal(result.passed,true,JSON.stringify(result));assert.ok(result.metrics.sparseVisits<result.metrics.denseVisits);
 assert.equal(result.metrics.latencyMeasured,false);
 assert.equal(result.metrics.excludesSnapshotAndSparsePreprocessing,true);
 assert.ok(result.metrics.modeledCandidateAggregationVisits<result.metrics.modeledBaselineAggregationVisits);
 assert.equal(result.metrics.baselineTotalCellVisits,undefined);
 assert.equal(result.metrics.candidateTotalCellVisits,undefined);
 for(const raw of ['{}','{"version":1,"traversal":"sparse","code":"test-key"}','{"version":1,"traversal":"other"}']){
  assert.equal((await adapter.evaluate({...args,candidate:{entry:'spreadsheet-policy.json',files:{'spreadsheet-policy.json':raw}}})).passed,false);
 }
 assert.equal(adapter.verifyBusiness({version:{id:'fake'},evidence:{passed:true}}).outcome,'unknown');
});
test('incorrect baseline totals are detected and corrected against the same snapshot without repeated baseline call',t=>{
 const s=fixture(t);s.enable(true);let calls=0;
 const output=s.hook.summarize({...input,baseline:()=>{calls++;return [{...expected[0],sum:999}];}});
 assert.deepEqual(output,expected);assert.equal(calls,1);
 assert.equal(s.db.prepare("SELECT COUNT(*) n FROM rsi_business_verdicts WHERE outcome='failed'").get().n,1);
 assert.equal(s.store.list().length,0);
});
test('registered real XLSX extraction uses one parsed snapshot, checks totals and preserves source bytes',async t=>{
 const s=fixture(t);s.db.exec('CREATE TABLE config(key TEXT PRIMARY KEY,value TEXT NOT NULL)');
 const config=new ConfigStore(s.db);config.replaceAll({security:{adminStaffIds:['test-admin']},downloads:{dir:temp},filesystem:{allowedDirs:[temp]}});
 const path=join(temp,'natural.xlsx'),wb=XLSX.utils.book_new();XLSX.utils.book_append_sheet(wb,structuredClone(sheet),'Data');XLSX.writeFile(wb,path);
 const before=await readFile(path);
 const downloads=new DownloadService(config,temp,{});
 const tools=buildTools({config,conversationId:'dt:sheet',resolveActor:()=>({senderId:'test-admin',channel:'dingtalk',chatType:'single',text:'统计表格'}),onConfigChanged(){},browserEnabled:true,downloadsEnabled:true,downloadService:downloads,browser:{},spreadsheetSummary:s.hook,kbEnabled:false,learnEnabled:false});
 const tool=tools.find(x=>x.name==='inspect_spreadsheet');assert.ok(tool);s.enable(true);
 const baseline=await tool.execute('baseline',{path,mode:'summary'});assert.equal(baseline.details.ok,true);assert.deepEqual(baseline.details.stats,expected);
 await idle(s.control);assert.equal(s.store.list()[0].status,'trial');
 const trial=await tool.execute('trial',{path,mode:'summary'});assert.deepEqual(trial.details.stats,expected);assert.equal(s.store.list()[0].status,'promoted');
 s.enable(false);const reused=await tool.execute('reuse',{path,mode:'summary'});assert.deepEqual(reused.details.stats,expected);
 assert.deepEqual(await readFile(path),before);assert.equal(s.coordinator.status()[0].naturalSamples.passed,2);
 const denied=buildTools({config,conversationId:'dt:sheet',resolveActor:()=>({senderId:'viewer',channel:'dingtalk',chatType:'single',text:'read'}),onConfigChanged(){},browserEnabled:true,downloadsEnabled:true,downloadService:downloads,browser:{},spreadsheetSummary:s.hook,kbEnabled:false,learnEnabled:false}).find(x=>x.name==='inspect_spreadsheet');
 const result=await denied.execute('denied',{path,mode:'summary'});assert.equal(result.details.refused,true);
});

test('unsupported bounds stay on existing path and corrupted stable bundle rolls back before reuse',async t=>{
 const s=fixture(t);s.enable(true);
 assert.equal(s.hook.summarize({...input,sheet:{'!ref':'A1:XFD1048576'}}),undefined);
 s.hook.summarize(input);await idle(s.control);s.hook.summarize(input);
 const stable=s.versions.list().find(v=>v.roles.includes('stable'));const path=join(stable.rootDir,stable.entry);
 await chmod(path,0o600);await writeFile(path,'{"version":1,"traversal":"other"}');
 assert.deepEqual(s.hook.summarize(input),expected);assert.equal(s.store.list()[0].status,'rolled-back');
});
