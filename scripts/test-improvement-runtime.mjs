import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const dir = await mkdtemp(join(root, 'node_modules/.improvement-runtime-'));
after(() => rm(dir, { recursive: true, force: true }));
const file = join(dir, 'runtime.mjs');
await build({ stdin: { contents: `
export {ConfigStore} from './src/db/config-store.ts';
export {ImprovementStore} from './src/db/improvement-store.ts';
export {ImprovementControl} from './src/engine/improvement/control.ts';
export {ImprovementRunTracker} from './src/engine/improvement/run-tracker.ts';
export {ImprovementRuntime} from './src/engine/improvement/runtime.ts';
export {createManageSettingsTool} from './src/engine/tools/settings.ts';
`, resolveDir: root, loader: 'ts' }, outfile: file, bundle: true, platform: 'node', format: 'esm', packages: 'external' });
const { ConfigStore, ImprovementStore, ImprovementControl, ImprovementRunTracker, ImprovementRuntime, createManageSettingsTool } = await import(pathToFileURL(file).href);
function fixture(t) {
 const db = new DatabaseSync(':memory:'); db.exec('CREATE TABLE config(key TEXT PRIMARY KEY,value TEXT NOT NULL)');
 const config = new ConfigStore(db); config.replaceAll({security:{adminStaffIds:['test-admin']}});
 const store = new ImprovementStore(db); const control = new ImprovementControl();
 const runs = new ImprovementRunTracker(count => control.setForegroundBusy(count > 0));
 const issues = [];
 const runtime = new ImprovementRuntime({config,store,control,runs,onIssue:id=>issues.push(id)});
 t.after(()=>{runtime.dispose();db.close();});
 return {config,store,control,runs,runtime,issues};
}
const start = (runId='one') => ({runId,processSessionId:`process-${runId}`,conversationId:'dt:test',scriptPath:'/work/example.py',startedAt:10,background:true});
const finish = (runId='one',code=0) => ({...start(runId),endedAt:20,durationMs:10,status:'exited',code,outcome:code===0?'succeeded':'failed'});

test('disabled execution retains memory lease but creates no improvement run or issue',t=>{
 const f=fixture(t); f.runs.started(start());
 assert.equal(f.runtime.status().activeRuns,1); assert.equal(f.store.getRun('one'),undefined);
 f.runs.finished(finish()); assert.equal(f.runtime.status().activeRuns,0);
 assert.deepEqual(f.store.listRuns(),[]); assert.deepEqual(f.store.list(),[]);
});

test('enable mid-run captures original identity; disable finishes accounting without new optimization',t=>{
 const f=fixture(t); f.runs.started(start()); f.config.update({rsi:{enabled:true}});
 assert.equal(f.store.getRun('one').ended_at,null); assert.equal(f.store.getRun('one').started_at,10);
 f.config.update({rsi:{enabled:false}}); f.runs.finished(finish('one',7));
 assert.equal(f.store.getRun('one').outcome,'failed'); assert.equal(f.store.getRun('one').business_outcome,'unknown');
 assert.equal(f.issues.length,0); assert.deepEqual(f.store.list(),[]);
});

test('failed natural execution generates scoped evidence while successful exit remains business-unknown',t=>{
 const f=fixture(t); f.config.update({rsi:{enabled:true}});
 f.runs.started(start()); f.runs.finished(finish());
 assert.equal(f.store.getRun('one').business_outcome,'unknown'); assert.equal(f.issues.length,0);
 f.runs.started(start('failed')); f.runs.finished(finish('failed',4));
 assert.equal(f.issues.length,1);
 const issue=f.store.get(f.issues[0]); assert.equal(issue.conversation_id,'dt:test');
 assert.deepEqual(issue.evidence_refs,['run:failed']); assert.equal(issue.dimension,'reliability');
 const status=f.runtime.status(); assert.equal(status.activeRuns,0); assert.ok(status.lastActivityAt);
 assert.equal(JSON.stringify(status).includes('/work/example.py'),false);
});

test('status conversation action requires verified admin but no confirmation and survives disabled state',async t=>{
 const f=fixture(t); let actor={senderId:'test-admin',chatType:'single',channel:'dingtalk',text:'查看持续改进状态'};
 const tool=createManageSettingsTool({config:f.config,conversationId:'dt:test',resolveActor:()=>actor,improvementStatus:()=>f.runtime.status()});
 let r=await tool.execute('status',{action:'rsi_status'}); assert.equal(r.details?.refused,undefined); assert.match(r.content[0].text,/"enabled": false/);
 actor={...actor,senderId:'viewer'}; assert.equal((await tool.execute('status',{action:'rsi_status'})).details.refused,true);
 actor={...actor,senderId:'test-admin',chatType:'group'}; assert.equal((await tool.execute('status',{action:'rsi_status'})).details.refused,true);
});

test('rollback remains admin-only and available while disabled',async t=>{
 const f=fixture(t);let calls=0;let actor={senderId:'test-admin',chatType:'single',channel:'dingtalk',text:'回退这项改进'};
 const tool=createManageSettingsTool({config:f.config,conversationId:'dt:test',resolveActor:()=>actor,improvementRollback:id=>{assert.equal(id,'issue-one');calls++;return{ok:true};}});
 assert.equal((await tool.execute('rollback',{action:'rsi_rollback',path:'issue-one'})).details.ok,true);
 actor={...actor,senderId:'viewer'};assert.equal((await tool.execute('rollback',{action:'rsi_rollback',path:'issue-one'})).details.refused,true);
 actor={...actor,senderId:'test-admin',chatType:'group'};assert.equal((await tool.execute('rollback',{action:'rsi_rollback',path:'issue-one'})).details.refused,true);
 assert.equal(calls,1);
});

test('natural corrections and permission refusals retain scope without changing permissions',t=>{
 const f=fixture(t);const event={kind:'turn',id:'t1',conversationId:'chat',actorId:'alice',status:'ok',correction:true,retries:0};
 f.runtime.observeTelemetry(event);assert.equal(f.store.list().length,0);
 f.config.update({rsi:{enabled:true}});const security=JSON.stringify(f.config.all().security);
 f.runtime.observeTelemetry(event);f.runtime.observeTelemetry({...event,id:'t2',actorId:'bob'});
 f.runtime.observeTelemetry({kind:'tool',id:'tool1',conversationId:'chat',name:'read_private',ok:false,refused:true});
 const rows=f.store.list();assert.equal(rows.length,3);assert.equal(rows.filter(r=>r.dimension==='experience').length,2);
 assert.equal(rows.find(r=>r.dimension==='safety').status,'observed');assert.equal(JSON.stringify(f.config.all().security),security);
});

test('persistence errors are visible and do not lose in-memory process completion',t=>{
 const f=fixture(t); f.config.update({rsi:{enabled:true}});
 f.store.startRun=()=>{throw Error('database failure');};
 f.runs.started(start()); f.runs.finished(finish());
 assert.equal(f.runs.count(),0); assert.ok(f.runtime.status().diagnostics.includes('run-evidence-unavailable'));
});
