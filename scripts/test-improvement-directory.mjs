import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, mkdir, writeFile, rm, realpath, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
const root=dirname(dirname(fileURLToPath(import.meta.url)));
const temp=await realpath(await mkdtemp(join(tmpdir(),'rsi-directory-test-')));
after(()=>rm(temp,{recursive:true,force:true}));
await build({stdin:{contents:`export * from './src/filesystem/filesystem-service.ts'; export * from './src/engine/improvement/directory-adapter.ts'; export * from './src/engine/improvement/coordinator.ts'; export * from './src/engine/improvement/control.ts'; export * from './src/engine/improvement/versions.ts'; export * from './src/db/improvement-store.ts';`,resolveDir:root,loader:'ts'},outfile:join(temp,'bundle.mjs'),bundle:true,platform:'node',format:'esm',packages:'external'});
const {FileSystemService,createDirectoryImprovementAdapter,createDirectoryImprovementHook,parseDirectoryPolicy,ImprovementCoordinator,ImprovementControl,VersionBundles,ImprovementStore}=await import(pathToFileURL(join(temp,'bundle.mjs')));
const scope={family:'filesystem.directory-listing',conversationId:'hashed-test-scope'};
const policy=c=>({entry:'directory-policy.json',files:{'directory-policy.json':JSON.stringify({version:1,concurrency:c})}});

test('independent filesystem oracle validates recursive/depth/cap/links/vanishing/denial and deterministic overlap',async()=>{
 const adapter=createDirectoryImprovementAdapter(scope);
 assert.ok(Object.isFrozen(adapter.contract)); assert.ok(Object.isFrozen(adapter.contract.cases));
 const result=await adapter.evaluate({baseline:adapter.baseline,candidate:policy(4),contract:adapter.contract,signal:new AbortController().signal});
 assert.equal(result.passed,true,JSON.stringify(result)); assert.equal(result.criticalFailures,0);
 assert.equal(result.metrics.baselineMaxActive,1);assert.equal(result.metrics.candidateMaxActive,4);
 assert.ok(result.metrics.cases>=10);
});
test('closed JSON policy rejects arbitrary source, fields and concurrency',async()=>{
 for(const value of ['process.exit(0)','{"version":1,"concurrency":16}','{"version":1,"concurrency":4,"code":"sekret"}']) assert.throws(()=>parseDirectoryPolicy(value));
 const adapter=createDirectoryImprovementAdapter(scope);
 const result=await adapter.evaluate({baseline:adapter.baseline,candidate:policy(16),contract:adapter.contract,signal:new AbortController().signal});assert.equal(result.passed,false);
 assert.equal(adapter.verifyBusiness({version:{id:'x'},evidence:{passed:true},contract:adapter.contract}).outcome,'unknown');
});
test('default sequential and explicit parallel outputs match; realpath escape roots and child metadata denied',async()=>{
 const allowed=join(temp,'allowed'), outside=join(temp,'outside');await mkdir(allowed);await mkdir(outside);
 await writeFile(join(allowed,'a'),'test-key');await writeFile(join(outside,'secret'),'sekret');
 await symlink(outside,join(allowed,'escape'),'dir');
 const fs=new FileSystemService({all:()=>({filesystem:{allowedDirs:[allowed]}})});
 const before=await fs.listDirectory(allowed,true);fs.setDirectoryListingStrategy(4);
 assert.deepEqual(await fs.listDirectory(allowed,true),before);assert.deepEqual(before.entries.map(e=>e.name),['a']);
 await assert.rejects(fs.listDirectory(join(allowed,'escape'),true),/realpath-denied/);
 assert.throws(()=>fs.setDirectoryListingStrategy(8));
});
test('natural scoped lazy hook: disabled no registration, offline recommendation never starts an unverifiable trial',async t=>{
 const db=new DatabaseSync(':memory:'),store=new ImprovementStore(db),control=new ImprovementControl();let enabled=false;
 const versions=new VersionBundles({db,rootDir:join(temp,'versions')});
 const coordinator=new ImprovementCoordinator({db,store,versions,control,enabled:()=>enabled});
 t.after(()=>{control.dispose();db.close();});
 const dir=join(temp,'natural');await mkdir(dir);for(let i=0;i<8;i++)await writeFile(join(dir,`${i}.txt`),'test-key');
 const fs=new FileSystemService({all:()=>({filesystem:{allowedDirs:[dir]}})});
 fs.setImprovementCoordinator(createDirectoryImprovementHook({coordinator,enabled:()=>enabled}));
 await fs.listDirectory(dir,false,{conversationId:'private conversation'});assert.equal(versions.list().length,0);
 enabled=true;control.setEnabled(true);
 await fs.listDirectory(dir,false,{conversationId:'private conversation'});
 for(let n=0;n<2000&&control.status().running;n++)await new Promise(resolve=>setTimeout(resolve,5));
 assert.equal(control.status().running,false);
 assert.equal(store.list()[0].status,'eligible');
 assert.match(store.events(store.list()[0].id)[0].reason,/no-trustworthy-natural-oracle/);
 assert.equal(versions.list().some(v=>v.roles.includes('trial')),false);
 const before=await fs.listDirectory(dir,false,{conversationId:'private conversation'});assert.equal(before.entries.length,8);
 assert.equal(versions.list().some(v=>v.roles.includes('trial')),false);
 assert.equal(db.prepare('SELECT COUNT(*) n FROM rsi_version_pins').get().n,0);
 const persisted=JSON.stringify(db.prepare('SELECT * FROM improvement_issues').all());
 assert.ok(!persisted.includes('private conversation'));assert.ok(!persisted.includes(dir));
});
test('hook bounds registrations at 32 and excludes missing conversation',()=>{
 let registrations=0;const fake={register(){registrations++;},select(){return undefined;}};
 const hook=createDirectoryImprovementHook({coordinator:fake,enabled:()=>true});
 hook.select({conversationId:''});for(let i=0;i<40;i++)hook.select({conversationId:`chat-${i}`});assert.equal(registrations,32);
});
