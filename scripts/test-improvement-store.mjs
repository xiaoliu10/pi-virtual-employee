import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test, after } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
const tmp = await mkdtemp(join(tmpdir(), 'improvement-store-'));
after(() => rm(tmp, { recursive: true, force: true }));
await build({entryPoints:['src/db/improvement-store.ts'],outfile:join(tmp,'store.mjs'),bundle:true,platform:'node',format:'esm',packages:'external'});
const { ImprovementStore, IMPROVEMENT_LIMITS } = await import(pathToFileURL(join(tmp,'store.mjs')));
function fixture(t, path = ':memory:') { const db = new DatabaseSync(path); t.after(()=>db.close()); return { db, store:new ImprovementStore(db,{now:()=>1000}) }; }
const observation = {key:'failure',title:'Failure',dimension:'reliability',targetKind:'script',scope:{family:'reports'},evidenceRefs:['artifact:1'],summary:'Sanitized failure summary'};
const start = {runId:'run',processSessionId:'process',conversationId:'conversation',startedAt:10,background:true};
const finish = {runId:'run',endedAt:20,durationMs:10,status:'exited',code:0,outcome:'succeeded'};
function candidate(store) {return store.createCandidate({issueId:store.observe(observation).id,baselineHash:'base',candidateHash:'candidate',contractHash:'contract',environmentHash:'environment',artifactRef:'artifact:2',generation:4});}
function evaluation(candidateId) {return {candidateId,baselineHash:'base',candidateHash:'candidate',contractHash:'contract',environmentHash:'environment',passed:true,criticalFailures:0,evidenceRefs:['evaluation:1'],metrics:{latency:10}};}
function auth(candidateId,receiptId) {return {candidateId,receiptId,generation:4,baselineHash:'base',contractHash:'contract',environmentHash:'environment'};}
test('scope isolation, dedupe, CAS transitions and bounded audit',t=>{
 const {store}=fixture(t); const first=store.observe(observation);
 assert.equal(store.observe(observation).repeat_count,2);
 for(const scope of [{family:'other'},{family:'reports',conversationId:'chat'},{family:'reports',ownerId:'owner'}]) assert.notEqual(store.observe({...observation,scope}).id,first.id);
 assert.equal(store.list({scope:{family:'reports'}}).length,1);
 assert.throws(()=>store.observe({...observation,scope:{family:''}}));
 assert.throws(()=>store.observe({...observation,scope:{family:'reports',ownerId:''}}));
 assert.equal(store.transition(first.id,{from:'observed',to:'promoted',reason:'skip'}),false);
 assert.equal(store.transition(first.id,{from:'observed',to:'diagnosed',reason:'diagnosis'}),true);
 assert.equal(store.transition(first.id,{from:'observed',to:'diagnosed',reason:'late'}),false);
 for(let i=0;i<210;i++) store.observe(observation);
 assert.equal(store.events(first.id).length,200);
 assert.equal(store.get(first.id).status,'diagnosed');
});
test('real process terminal is separate from business evidence and idempotent',t=>{
 const {store}=fixture(t);store.startRun(start);assert.deepEqual(store.startRun(start),store.getRun('run'));
 assert.throws(()=>store.startRun({...start,conversationId:'other'}));
 const verdict={outcome:'passed',contractHash:'contract',evidenceRefs:['check:1']};
 assert.throws(()=>store.setBusinessOutcome('missing',verdict));
 assert.throws(()=>store.setBusinessOutcome('run',verdict));
 assert.throws(()=>store.finishRun({...finish,status:'running'}));
 assert.throws(()=>store.finishRun({...finish,code:null}));
 assert.equal(store.finishRun(finish).business_outcome,'unknown');
 assert.deepEqual(store.finishRun({...finish,code:7,outcome:'failed'}),store.getRun('run'));
 assert.throws(()=>store.setBusinessOutcome('run',{...verdict,evidenceRefs:[]}));
 assert.throws(()=>store.setBusinessOutcome('run',{...verdict,contractHash:''}));
 assert.equal(store.setBusinessOutcome('run',verdict).business_outcome,'passed');
});
test('immutable receipts, strict bindings, evidence and terminal issue veto',t=>{
 const {store}=fixture(t);const id=candidate(store);const receipt=store.recordEvaluation(evaluation(id));
 assert.equal(typeof id,'string');assert.equal(typeof receipt,'string');
 const request=auth(id,receipt);assert.equal(store.authorizeCandidate(request),true);
 for(const field of ['baselineHash','contractHash','environmentHash','generation','candidateId','receiptId']) assert.equal(store.authorizeCandidate({...request,[field]:field==='generation'?5:'wrong'}),false);
 for(const field of ['baselineHash','candidateHash','contractHash','environmentHash']) {
  const stale=store.recordEvaluation({...evaluation(id),[field]:'stale'});
  assert.equal(store.authorizeCandidate(auth(id,stale)),false);
  assert.ok(store.getEvaluation(stale));
 }
 for(const patch of [{passed:false},{criticalFailures:1}]) {const rejected=store.recordEvaluation({...evaluation(id),...patch});assert.equal(store.authorizeCandidate(auth(id,rejected)),false);}
 assert.throws(()=>store.recordEvaluation({...evaluation(id),evidenceRefs:[]}));
 assert.throws(()=>store.createCandidate({}));
 const row=store.getCandidate(id);row.candidate_hash='modified';assert.equal(store.getCandidate(id).candidate_hash,'candidate');
 const r=store.getEvaluation(receipt);r.evidence_refs.length=0;assert.equal(store.getEvaluation(receipt).evidence_refs.length,1);
 store.transition(row.issue_id,{from:'observed',to:'cancelled',reason:'disabled'});
 assert.equal(store.authorizeCandidate(request),false);
});
test('bounds, shape sanitization, corruption guards and SQL parameter binding',t=>{
 const {db,store}=fixture(t);
 assert.throws(()=>store.observe({...observation,title:'x'.repeat(301)}));
 assert.throws(()=>store.observe({...observation,evidenceRefs:Array(21).fill('ref')}));
 assert.throws(()=>store.list({limit:NaN}));
 const id=candidate(store);
 assert.throws(()=>store.recordEvaluation({...evaluation(id),metrics:{nested:{body:'no'}}}));
 const receipt=store.recordEvaluation({...evaluation(id),rawBody:'not persisted'});
 assert.equal(JSON.stringify(store.getEvaluation(receipt)).includes('not persisted'),false);
 db.prepare('UPDATE improvement_evaluations SET evidence_refs = ? WHERE id = ?').run('{broken',receipt);
 assert.equal(store.authorizeCandidate(auth(id,receipt)),false);
 assert.deepEqual(store.getEvaluation(receipt).evidence_refs,[]);
 store.observe({...observation,key:"'; DROP TABLE improvement_runs; --"});
 assert.deepEqual(store.listRuns(),[]);
 for(let i=0;i<205;i++) store.startRun({...start,runId:`run-${i}`});
 assert.equal(store.listRuns({limit:10000}).length,200);
 assert.equal(store.listRuns().length,50);
});
test('file reopen preserves candidate, evaluation and business outcome',t=>{
 const path=join(tmp,'durable.sqlite');let db=new DatabaseSync(path);let store=new ImprovementStore(db);
 const id=candidate(store), receipt=store.recordEvaluation(evaluation(id));store.startRun(start);store.finishRun(finish);db.close();
 db=new DatabaseSync(path);t.after(()=>db.close());store=new ImprovementStore(db);
 assert.equal(store.authorizeCandidate(auth(id,receipt)),true);assert.equal(store.getRun('run').business_outcome,'unknown');
});
test('storage cap refuses new rows without deleting active or referenced records',t=>{
 const {db,store}=fixture(t);const id=candidate(store);const receipt=store.recordEvaluation(evaluation(id));
 db.exec(`WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<${IMPROVEMENT_LIMITS.maxRowsPerTable}) INSERT INTO improvement_runs(run_id,process_session_id,conversation_id,started_at) SELECT 'r'||x,'p','c',1 FROM n`);
 assert.throws(()=>store.startRun(start),/capacity/);
 assert.equal(store.authorizeCandidate(auth(id,receipt)),true);
 assert.equal(store.listRuns({limit:200}).length,200);
});
test('audit write failure rolls back issue transition',t=>{
 const {db,store}=fixture(t);const issue=store.observe(observation);
 db.exec("CREATE TRIGGER fail_event BEFORE INSERT ON improvement_issue_events BEGIN SELECT RAISE(ABORT, 'injected'); END;");
 assert.throws(()=>store.transition(issue.id,{from:'observed',to:'diagnosed',reason:'diagnosis'}),/injected/);
 assert.equal(store.get(issue.id).status,'observed');assert.equal(store.events(issue.id).length,1);
});
