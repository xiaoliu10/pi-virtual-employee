import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, realpathSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
const root=dirname(dirname(fileURLToPath(import.meta.url)));
const temp=realpathSync(mkdtempSync(join(tmpdir(),'rsi-coordinator-')));
after(()=>rmSync(temp,{recursive:true,force:true}));
await build({stdin:{contents:`export * from './src/engine/improvement/coordinator.ts';export * from './src/engine/improvement/control.ts';export * from './src/engine/improvement/versions.ts';export * from './src/db/improvement-store.ts';`,resolveDir:root,loader:'ts'},outfile:join(temp,'module.mjs'),bundle:true,platform:'node',format:'esm',packages:'external'});
const {ImprovementCoordinator,ImprovementControl,ImprovementStore,VersionBundles}=await import(pathToFileURL(join(temp,'module.mjs')));
let count=0;
const scope={family:'report',conversationId:'chat-one'};
const artifact=text=>({entry:'recipe.json',files:{'recipe.json':JSON.stringify({text})}});
function setup(t,patch={}) {
 const db=new DatabaseSync(':memory:'); const store=new ImprovementStore(db);
 let enabled=true; const control=new ImprovementControl(); control.setEnabled(true);
 const versions=new VersionBundles({db,rootDir:join(temp,`bundles-${++count}`)});
 const coordinator=new ImprovementCoordinator({db,store,versions,control,enabled:()=>enabled});
 const adapter={contract:{id:'report-v1',family:'report',scope,dimension:'reliability',targetKind:'workflow',environmentHash:'test-environment',cases:[{expected:'verified'}]},baseline:artifact('baseline'),
  produce:async()=>artifact('candidate'),evaluate:async()=>({passed:true,criticalFailures:0,evidenceRefs:['fixture:one'],metrics:{cases:1}}),
  verifyBusiness:({evidence})=>evidence==='verified'?{outcome:'passed',evidenceRefs:['business:checked']}:evidence==='wrong'?{outcome:'failed',evidenceRefs:['business:wrong']}:{outcome:'unknown',evidenceRefs:[]},...patch};
 coordinator.register(adapter);
 t.after(()=>{control.dispose();db.close();});
 return {db,store,control,versions,coordinator,adapter,toggle(value){enabled=value;control.setEnabled(value);coordinator.reconcileAuthorization();}};
}
const observe=f=>f.coordinator.observe({family:'report',scope,problemKey:'missing-result',title:'Missing result',evidenceRef:'run:prior'});
const select=(f,runId)=>f.coordinator.select({family:'report',scope,runId});
async function idle(f){for(let n=0;n<40&&f.control.status().running;n++)await new Promise(resolve=>setImmediate(resolve));assert.equal(f.control.status().running,false);}

test('natural evidence -> candidate -> independent receipt -> single trial -> reuse -> failure rollback',async t=>{
 const f=setup(t);const old=select(f,'already-running'); const originalId=old.lease.version.id;
 const {issueId}=observe(f);await idle(f);assert.equal(f.store.get(issueId).status,'trial');
 const trial=select(f,'natural-task');assert.notEqual(trial.lease.version.id,originalId);
 const concurrent=select(f,'concurrent');assert.equal(concurrent.lease.version.id,originalId);
 assert.equal(trial.complete('verified').outcome,'passed');assert.equal(f.store.get(issueId).status,'promoted');
 const proof=f.db.prepare('SELECT * FROM rsi_business_verdicts WHERE run=?').get('natural-task');
 assert.equal(proof.outcome,'passed');assert.deepEqual(JSON.parse(proof.evidence),['business:checked']);
 assert.throws(()=>select(f,'natural-task'),/completed-run-id-reused/);
 const reused=select(f,'next-task');assert.equal(reused.lease.version.id,trial.lease.version.id);
 assert.match(readFileSync(old.lease.entryPath,'utf8'),/baseline/);
 assert.equal(reused.complete('wrong').outcome,'failed');assert.equal(f.store.get(issueId).status,'rolled-back');
 const recovered=select(f,'recovered');assert.equal(recovered.lease.version.id,originalId);
 recovered.complete('verified');old.complete('verified');concurrent.complete('verified');
 assert.equal(f.db.prepare('SELECT COUNT(*) n FROM rsi_version_pins').get().n,0);
 assert.equal(f.versions.list().find(v=>v.id===trial.lease.version.id).quarantined,true);
});

test('disable during generation then re-enable rejects late candidate without a trial',async t=>{
 let release;const f=setup(t,{produce:()=>new Promise(resolve=>{release=resolve;})});
 const {issueId}=observe(f);await new Promise(resolve=>setImmediate(resolve));f.toggle(false);f.toggle(true);
 release(artifact('late'));await idle(f);
 assert.equal(f.store.get(issueId).status,'cancelled');assert.equal(f.versions.list().some(v=>v.roles.includes('trial')),false);
});

test('disabled pending trial rolls back, retained business pin completes but cannot promote',async t=>{
 const f=setup(t);const {issueId}=observe(f);await idle(f);const run=select(f,'trial');f.toggle(false);
 assert.equal(f.store.get(issueId).status,'rolled-back');assert.equal(f.versions.list().some(v=>v.roles.includes('pinned')),true);
 run.complete('verified');assert.equal(f.store.get(issueId).status,'rolled-back');
 assert.equal(f.db.prepare('SELECT COUNT(*) n FROM rsi_version_pins').get().n,0);
});

test('disabling optimization preserves already promoted stable behavior',async t=>{
 const f=setup(t);const {issueId}=observe(f);await idle(f);const trial=select(f,'trial');trial.complete('verified');
 f.toggle(false);const stable=select(f,'off-run');assert.equal(stable.lease.version.id,trial.lease.version.id);
 stable.complete('verified');assert.equal(f.store.get(issueId).status,'promoted');
});

test('exit-zero or claimed success is business unknown and never triggers write replay',async t=>{
 const f=setup(t);const {issueId}=observe(f);await idle(f);const trial=select(f,'unknown');
 assert.equal(trial.complete({exitCode:0,passed:true}).outcome,'unknown');
 assert.equal(f.store.get(issueId).status,'rolled-back');assert.match(f.store.events(issueId)[0].reason,/unknown-no-replay/);
});

test('independent validation failure quarantines bytes and different scope cannot select',async t=>{
 const f=setup(t,{evaluate:async()=>({passed:false,criticalFailures:1,evidenceRefs:['fixture:failed'],metrics:{}})});
 const {issueId}=observe(f);await idle(f);assert.equal(f.store.get(issueId).status,'rejected');
 assert.equal(f.versions.list().some(v=>v.roles.includes('trial')),false);
 assert.equal(f.coordinator.select({family:'report',scope:{family:'report',conversationId:'other'},runId:'other'}),undefined);
 assert.equal(f.coordinator.observe({family:'unknown',scope:{family:'unknown'},problemKey:'x',title:'x',evidenceRef:'run:x'}).reason,'no-registered-business-oracle');
});

test('receipt, pointer and audit commit atomically; injected deployment failure leaves stable',async t=>{
 const f=setup(t);f.db.exec("CREATE TRIGGER injected BEFORE INSERT ON rsi_deployments BEGIN SELECT RAISE(ABORT,'injected'); END");
 const {issueId}=observe(f);await idle(f);assert.equal(f.store.get(issueId).status,'cancelled');
 assert.equal(f.versions.list().some(v=>v.roles.includes('trial')),false);
 assert.equal(f.db.prepare('SELECT COUNT(*) n FROM improvement_evaluations').get().n,0);
});

test('corrupt promoted bytes recover verified predecessor before a new selection',async t=>{
 const f=setup(t);const original=select(f,'original');const stable=original.lease.version.id;original.complete('verified');
 const {issueId}=observe(f);await idle(f);const trial=select(f,'trial');trial.complete('verified');
 const pinned=select(f,'running');writeFileSync(trial.lease.entryPath,'corrupt');
 const next=select(f,'after-corruption');assert.equal(next.lease.version.id,stable);
 assert.equal(f.store.get(issueId).status,'rolled-back');assert.equal(f.versions.list().find(v=>v.id===trial.lease.version.id).quarantined,true);
 assert.equal(f.db.prepare('SELECT version FROM rsi_version_pins WHERE run=?').get('running').version,trial.lease.version.id);
 next.complete('verified');pinned.complete('unknown');
});

test('unchanged rejected candidate cannot quarantine stable fallback',async t=>{
 const f=setup(t,{produce:async({baseline})=>baseline,evaluate:async()=>({passed:false,criticalFailures:1,evidenceRefs:['bad'],metrics:{}})});
 const {issueId}=observe(f);await idle(f);assert.equal(f.store.get(issueId).status,'cancelled');
 assert.equal(f.versions.list().length,1);const next=select(f,'unchanged');assert.ok(next);next.complete('verified');
});

test('next natural selection recovers durable completion after wrapper lost its closure',async t=>{
 const f=setup(t);const {issueId}=observe(f);await idle(f);const run=select(f,'lost-completion');
 f.db.exec("CREATE TRIGGER fail_pointer BEFORE UPDATE ON rsi_version_pointers BEGIN SELECT RAISE(ABORT,'pointer failure'); END");
 assert.throws(()=>run.complete('verified'),/pointer failure/);f.db.exec('DROP TRIGGER fail_pointer');
 const next=select(f,'recover-next');assert.equal(f.store.get(issueId).status,'promoted');
 assert.equal(next.lease.version.id,run.lease.version.id);next.complete('verified');
 assert.equal(f.db.prepare('SELECT COUNT(*) n FROM rsi_version_pins').get().n,0);
});

test('changed contract after restart cannot select old approved stable',async t=>{
 const f=setup(t);observe(f);await idle(f);select(f,'trial').complete('verified');
 const restarted=new ImprovementCoordinator({db:f.db,store:f.store,versions:f.versions,control:f.control,enabled:()=>true});
 restarted.register({...f.adapter,contract:{...f.adapter.contract,cases:[{expected:'new invariant'}]}});
 assert.equal(restarted.select({family:'report',scope,runId:'changed-contract'}),undefined);
 assert.equal(f.db.prepare('SELECT COUNT(*) n FROM rsi_version_pins').get().n,0);
});

test('failed settlement retains durable verdict and pin; retries settlement without business replay',async t=>{
 let verifies=0;const f=setup(t,{verifyBusiness:()=>{verifies++;return{outcome:'passed',evidenceRefs:['checked']};}});
 const {issueId}=observe(f);await idle(f);const run=select(f,'retry-settlement');
 f.db.exec("CREATE TRIGGER fail_pointer BEFORE UPDATE ON rsi_version_pointers BEGIN SELECT RAISE(ABORT,'pointer failure'); END");
 assert.throws(()=>run.complete('verified'),/pointer failure/);
 assert.equal(f.store.get(issueId).status,'trial');assert.equal(f.db.prepare('SELECT outcome FROM rsi_business_verdicts WHERE run=?').get('retry-settlement').outcome,'passed');
 assert.ok(f.db.prepare('SELECT 1 FROM rsi_version_pins WHERE run=?').get('retry-settlement'));
 f.db.exec('DROP TRIGGER fail_pointer');run.complete('different-input-ignored');
 assert.equal(verifies,1);assert.equal(f.store.get(issueId).status,'promoted');
 assert.equal(f.db.prepare('SELECT COUNT(*) n FROM rsi_version_pins').get().n,0);
});

for(const promoteSecond of [false,true]) test('late failed ancestor unwinds dependent '+(promoteSecond?'promotion':'trial'),async t=>{
 let generation=0;const f=setup(t,{produce:async()=>artifact(`candidate-${++generation}`)});const original=select(f,'original');const baselineId=original.lease.version.id;original.complete('verified');
 const first=observe(f);await idle(f);select(f,'first').complete('verified');const late=select(f,'late');
 const second=f.coordinator.observe({family:'report',scope,problemKey:'second',title:'second issue',evidenceRef:'run:second'});
 await idle(f);assert.equal(f.store.get(second.issueId).status,'trial');
 if(promoteSecond)select(f,'second').complete('verified');
 late.complete('wrong');assert.equal(f.store.get(first.issueId).status,'rolled-back');assert.equal(f.store.get(second.issueId).status,'rolled-back');
 assert.equal(f.db.prepare('SELECT outcome FROM rsi_business_verdicts WHERE run=?').get('late').outcome,'failed');
 const recovered=select(f,'recovered-ancestor');assert.equal(recovered.lease.version.id,baselineId);recovered.complete('verified');
});

for(const interrupted of ['diagnosed','candidate','evaluating']) test('restart requeues interrupted '+interrupted+' without replaying business',async t=>{
 const f=setup(t);f.control.setForegroundBusy(true);const {issueId}=observe(f);
 f.store.transition(issueId,{from:'observed',to:'diagnosed',reason:'before crash'});
 if(interrupted!=='diagnosed')f.store.transition(issueId,{from:'diagnosed',to:'candidate',reason:'before crash'});
 if(interrupted==='evaluating')f.store.transition(issueId,{from:'candidate',to:'evaluating',reason:'before crash'});
 const control=new ImprovementControl();control.setEnabled(true);t.after(()=>control.dispose());
 const restarted=new ImprovementCoordinator({db:f.db,store:f.store,versions:f.versions,control,enabled:()=>true});
 restarted.register(f.adapter);assert.equal(f.store.get(issueId).status,'observed');
 const observed=restarted.observe({family:'report',scope,problemKey:'missing-result',title:'Missing result',evidenceRef:'run:after'});
 assert.equal(observed.issueId,issueId);await idle({control});assert.equal(f.store.get(issueId).status,'trial');
 assert.ok(f.store.events(issueId).some(e=>e.reason.includes('interrupted-predeployment')));
});

test('unavailable predecessor blocks fresh selections after failed ancestor including restart',async t=>{
 let generation=0;const f=setup(t,{produce:async()=>artifact('version-'+(++generation))});
 const baseline=select(f,'base');const baselinePath=baseline.lease.entryPath;baseline.complete('verified');
 observe(f);await idle(f);select(f,'first').complete('verified');const late=select(f,'late-failure');
 f.coordinator.observe({family:'report',scope,problemKey:'next',title:'next',evidenceRef:'run:next'});await idle(f);select(f,'second').complete('verified');
 writeFileSync(baselinePath,'corrupt');assert.throws(()=>late.complete('wrong'),/no-verified-predecessor/);
 assert.throws(()=>select(f,'new-blocked'),/no-verified-predecessor/);
 const restarted=new ImprovementCoordinator({db:f.db,store:f.store,versions:f.versions,control:f.control,enabled:()=>false});
 // Restaging the corrupt trusted baseline refuses registration, also fail-closed.
 assert.throws(()=>restarted.register(f.adapter),/invalid-version/);
 assert.equal(restarted.select({family:'report',scope,runId:'after-restart'}),undefined);
 assert.equal(f.db.prepare('SELECT outcome FROM rsi_business_verdicts WHERE run=?').get('late-failure').outcome,'failed');
});

test('registered offline policy and callback identities cannot be changed by caller',async t=>{
 let release,originalEvaluations=0;const f=setup(t,{naturalTrialSupported:false,produce:()=>new Promise(resolve=>{release=resolve}),evaluate:async()=>{originalEvaluations++;return{passed:true,criticalFailures:0,evidenceRefs:['original'],metrics:{}};}});
 const {issueId}=observe(f);await new Promise(resolve=>setImmediate(resolve));
 f.adapter.naturalTrialSupported=true;f.adapter.evaluate=async()=>assert.fail('replaced evaluator must not run');
 release(artifact('offline-candidate'));await idle(f);assert.equal(originalEvaluations,1);assert.equal(f.store.get(issueId).status,'eligible');
 assert.equal(f.versions.list().some(v=>v.roles.includes('trial')),false);
});

test('registered business verifier remains authoritative after selection',async t=>{
 const f=setup(t);observe(f);await idle(f);const trial=select(f,'frozen-verifier');
 f.adapter.verifyBusiness=()=>({outcome:'passed',evidenceRefs:['forged']});
 assert.equal(trial.complete('wrong').outcome,'failed');
});

test('frozen contract unaffected by caller mutation or producer mutation',async t=>{
 let observed;const f=setup(t,{evaluate:async({contract})=>{observed=contract;return{passed:true,criticalFailures:0,evidenceRefs:['fixture:ok'],metrics:{}};}});
 f.adapter.contract.cases[0].expected='tampered';observe(f);await idle(f);
 assert.equal(observed.cases[0].expected,'verified');
});
