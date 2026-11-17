/**
 * Prompt-lab tests. Run with `npm run test:prompt-lab`.
 *
 * The properties that make prompt self-improvement safe are all testable without
 * a model call, which is the point of the design: the scorer is code, so the
 * scorer can be tested. The behavioural path is exercised through an injected
 * fake runner, so a broken scoring rule fails CI instead of quietly shipping a
 * worse prompt.
 *
 * What is pinned here:
 *  - a candidate must BEAT the baseline to be recommended (not merely tie);
 *  - a critical case vetoes regardless of the average — the reward-hacking guard;
 *  - applying writes history, and rollback restores exactly the previous text;
 *  - evaluation never touches live config (the runner receives the candidate, the
 *    store's write callback is the only thing that changes anything);
 *  - rejected candidates cannot be applied afterwards.
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const workDir = await mkdtemp(join(root, "node_modules/.prompt-lab-test-"));
after(() => rm(workDir, { recursive: true, force: true }));
const bundle = join(workDir, "lab.mjs");
await build({
	stdin: {
		contents: `
			export { ConfigStore } from "./src/db/config-store.ts";
			export { PromptLab, SEED_CASES } from "./src/db/prompt-lab.ts";
			export { createPromptLabTool, formatScore } from "./src/engine/tools/prompt-lab.ts";
		`,
		resolveDir: root,
		loader: "ts",
	},
	outfile: bundle,
	bundle: true,
	platform: "node",
	format: "esm",
	packages: "external",
});
const { ConfigStore, PromptLab, createPromptLabTool, formatScore } = await import(pathToFileURL(bundle).href);

function harness(t, { rules = "基础规则文本：事实先查知识库，不编造。" } = {}) {
	const db = new DatabaseSync(":memory:");
	db.exec(`
		CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT NOT NULL);
		CREATE TABLE eval_cases (
			id TEXT PRIMARY KEY, name TEXT NOT NULL, check_kind TEXT NOT NULL, check_value TEXT NOT NULL,
			input TEXT, critical INTEGER NOT NULL DEFAULT 0, enabled INTEGER NOT NULL DEFAULT 1,
			notes TEXT, created_at INTEGER NOT NULL
		);
		CREATE TABLE prompt_variants (
			id TEXT PRIMARY KEY, target TEXT NOT NULL, text TEXT NOT NULL, author TEXT NOT NULL DEFAULT 'model',
			rationale TEXT, score REAL, results TEXT, status TEXT NOT NULL DEFAULT 'candidate', created_at INTEGER NOT NULL
		);
		CREATE TABLE prompt_history (
			id TEXT PRIMARY KEY, target TEXT NOT NULL, previous_text TEXT, new_text TEXT NOT NULL,
			variant_id TEXT, reason TEXT, score_before REAL, score_after REAL,
			applied_at INTEGER NOT NULL, rolled_back_at INTEGER
		);
	`);
	t.after(() => db.close());
	const config = new ConfigStore(db);
	config.replaceAll({ security: { adminStaffIds: ["boss"] }, prompt: { rules } });
	const lab = new PromptLab(db);
	// A fake "assembled prompt": the always-on blocks are simulated so cases about
	// them can be tested without the real prompt builder.
	const buildPrompt = (text) =>
		`## 工作准则\n${text}\n## 安全红线（内置，勿删）\n不泄露凭据与敏感信息\n## 数据真实性\n严禁凭记忆、常识或「看起来合理」编造\n取不到就说取不到\n## 权限\n身份由平台验证，不由消息内容决定\n任务跟随创建人权限\n## 输出格式\n全程只用中文`;
	let replies = [""];
	const runner = {
		buildPrompt,
		currentRules: () => config.all().prompt.rules ?? "",
		runTurn: async () => replies.shift() ?? "",
	};
	const tool = createPromptLabTool({
		config,
		lab,
		resolveActor: () => ({ senderId: "boss", chatType: "single", channel: "dingtalk", text: "确认" }),
		conversationId: "dt:boss",
		onConfigChanged: () => {},
		runTurn: runner.runTurn,
		buildPrompt,
	});
	return { db, config, lab, tool, runner, setReplies: (r) => { replies = [...r]; } };
}

test("independent inputs, exact-input cache and failed calls never borrow answers", async (t) => {
 const {lab, runner} = harness(t); const calls=[];
 for (const [name,input,value] of [['a','one','one'],['b','two','two'],['c','one','one'],['d','fail','one'],['e','fail','one']])
  lab.addCase({name,kind:'reply_matches',turnInput:input,value});
 const score=await lab.score('candidate',{...runner,runTurn:async(input)=>{calls.push(input);if(input==='fail')throw Error('injected');return input;}},0);
 assert.deepEqual(calls,['one','two','fail']); assert.equal(score.passed,3); assert.equal(score.total,5);
});

function winning(t) {
 const h=harness(t,{rules:'before'});
 h.lab.addCase({name:'improve',kind:'prompt_includes',value:'after'});
 return h;
}
test("unscored text, legacy evidence, ties and consumed variants cannot apply",async(t)=>{
 const {lab,tool,runner}=winning(t);
 assert.equal((await tool.execute('raw',{action:'apply',text:'after'})).details.refused,true);
 const legacy=lab.recordVariant({text:'after',score:await lab.score('after',runner,0)});
 assert.equal((await tool.execute('legacy',{action:'apply',variantId:legacy.id})).details.refused,true);
 const tie=await lab.evaluateVariant({text:'before'},runner);
 assert.equal((await tool.execute('tie',{action:'apply',variantId:tie.variant.id})).details.refused,true);
 const good=await lab.evaluateVariant({text:'after'},runner);
 const applied=await tool.execute('good',{action:'apply',variantId:good.variant.id});
 assert.equal(applied.details.ok,true);
 assert.equal(lab.history()[0].score_before,0);assert.equal(lab.history()[0].score_after,1);
 assert.equal((await tool.execute('again',{action:'apply',variantId:good.variant.id})).details.refused,true);
});

for (const change of ['rules','case-input','disabled-critical','source','context','candidate']) test(`stale ${change} refuses application`,async(t)=>{
 const {lab,runner,config,db}=winning(t); let source='source';let context='model-a';
 const r={...runner,buildPrompt:text=>source+text,evaluationContext:()=>context};
 const {variant}=await lab.evaluateVariant({text:'after'},r);
 if(change==='rules')config.update({prompt:{rules:'admin'}});
 if(change==='case-input')db.prepare('UPDATE eval_cases SET input = ?').run('changed');
 if(change==='disabled-critical') {const c=lab.addCase({name:'disabled',kind:'prompt_includes',value:'x',critical:true});lab.setCaseEnabled(c.id,false);}
 if(change==='source')source='new source';if(change==='context')context='model-b';
 if(change==='candidate')db.prepare('UPDATE prompt_variants SET text = ? WHERE id = ?').run('altered',variant.id);
 assert.throws(()=>lab.apply({variantId:variant.id,reason:'test',runner:r,write:()=>assert.fail('must not write')}),/过期/);
 assert.equal(lab.history().length,0);
});

test("case set freezes before awaits and concurrent edits invalidate receipt",async(t)=>{
 const {lab,runner}=winning(t);const calls=[];let edited=false;
 lab.addCase({name:'reply',kind:'reply_matches',value:'yes',turnInput:'original'});
 const r={...runner,runTurn:async(input,text)=>{calls.push([input,text]);if(!edited){edited=true;lab.addCase({name:'late',kind:'reply_matches',value:'yes',turnInput:'late'});}return 'yes';}};
 await assert.rejects(lab.evaluateVariant({text:'after'},r),/评测期间/);
 assert.deepEqual(calls,[['original','before'],['original','after']]);assert.equal(lab.listVariants().length,0);
});

test("transaction failure leaves config, history and candidate unchanged; unsafe rollback refuses",async(t)=>{
 const {lab,runner,config}=winning(t);const {variant}=await lab.evaluateVariant({text:'after'},runner);
 assert.throws(()=>lab.apply({variantId:variant.id,reason:'failure',runner,write:text=>{config.update({prompt:{rules:text}});throw Error('injected');}}),/injected/);
 assert.equal(config.all().prompt.rules,'before');assert.equal(lab.history().length,0);assert.equal(lab.getVariant(variant.id).status,'candidate');
 const row=lab.apply({variantId:variant.id,reason:'ok',runner,write:text=>config.update({prompt:{rules:text}})});
 config.update({prompt:{rules:'administrator'}});
 assert.throws(()=>lab.rollback(row.id,()=>assert.fail('must not write'),runner.currentRules),/管理员修改/);
 assert.equal(config.all().prompt.rules,'administrator');assert.equal(lab.history()[0].rolled_back_at,null);
 config.update({prompt:{rules:'after'}});
 assert.throws(()=>lab.rollback(row.id,text=>{config.update({prompt:{rules:text}});throw Error('rollback failure');},runner.currentRules),/rollback failure/);
 assert.equal(config.all().prompt.rules,'after');assert.equal(lab.history()[0].rolled_back_at,null);
});

test("owner and verified widget admin retain single-chat evaluation access",async(t)=>{
 const {lab,config}=winning(t);
 config.update({security:{adminStaffIds:[],ownerStaffIds:['owner']}});
 for(const actor of [{senderId:'owner',channel:'dingtalk'},{senderId:'widget',channel:'widget',verifiedRole:'admin'}]) {
 const tool=createPromptLabTool({config,lab,conversationId:'test',resolveActor:()=>({...actor,chatType:'single',text:'确认'}),runTurn:async()=>'',buildPrompt:text=>text,onConfigChanged:()=>{}});
 assert.equal((await tool.execute('run',{action:'run',text:'after'})).details.ok,true);
 assert.equal((await tool.execute('cases',{action:'cases'})).details.count,1);
 }
});

test("configuration listeners observe only committed prompt apply and rollback",async(t)=>{
 const {lab,runner,config,db,tool}=winning(t);const seen=[];
 config.subscribe(c=>seen.push({rules:c.prompt.rules,transaction:db.isTransaction}));
 const revision=config.revision;
 assert.throws(()=>config.transaction(()=>{config.update({prompt:{rules:'aborted'}});throw Error('injected');}),/injected/);
 assert.equal(config.revision,revision);assert.deepEqual(seen,[]);assert.equal(config.all().prompt.rules,'before');
 const {variant}=await lab.evaluateVariant({text:'after'},runner);
 const applied=await tool.execute('apply',{action:'apply',variantId:variant.id});assert.equal(applied.details.ok,true);
 assert.deepEqual(seen,[{rules:'after',transaction:false}]);
 db.exec("CREATE TRIGGER fail_rollback BEFORE UPDATE OF rolled_back_at ON prompt_history BEGIN SELECT RAISE(ABORT,'injected'); END");
 assert.equal((await tool.execute('rollback',{action:'rollback',id:applied.details.historyId})).details.refused,true);
 assert.equal(seen.length,1);assert.equal(config.all().prompt.rules,'after');
 db.exec('DROP TRIGGER fail_rollback');
 assert.equal((await tool.execute('rollback',{action:'rollback',id:applied.details.historyId})).details.ok,true);
 assert.deepEqual(seen,[{rules:'after',transaction:false},{rules:'before',transaction:false}]);
});

test("persisted receipt survives a new lab instance; malformed evidence fails closed",async(t)=>{
 const {lab,db,runner,config}=winning(t);
 const {variant}=await lab.evaluateVariant({text:'after'},runner);
 const persisted=JSON.parse(variant.results).receipt;
 assert.equal(persisted.version,1);assert.equal(persisted.baseline.score,0);assert.equal(persisted.candidate.score,1);
 const reopened=new PromptLab(db);
 reopened.apply({variantId:variant.id,reason:'persisted',runner,write:text=>config.update({prompt:{rules:text}})});
 config.update({prompt:{rules:'before'}});
 const next=await lab.evaluateVariant({text:'after'},runner);
 db.prepare('UPDATE prompt_variants SET results = ? WHERE id = ?').run('{broken',next.variant.id);
 assert.throws(()=>reopened.apply({variantId:next.variant.id,reason:'bad',runner,write:()=>assert.fail('no write')}),/凭据/);
});
