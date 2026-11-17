import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const dir = await mkdtemp(join(root, 'node_modules/.eval-isolation-'));
after(() => rm(dir, { recursive: true, force: true }));
const outfile = join(dir, 'engine.mjs');
await build({
  stdin: { contents: 'export {EmployeeEngine} from "./src/engine/engine.ts"; export {agents} from "@earendil-works/pi-agent-core";', resolveDir: root, loader: 'ts' },
  outfile, bundle: true, platform: 'node', format: 'esm', packages: 'external',
  plugins: [{ name: 'isolated-agent', setup(b) {
    b.onResolve({ filter: /^@earendil-works\/pi-agent-core$/ }, () => ({ path: 'agent', namespace: 'fixture' }));
    b.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: `
      export const agents = [];
      export class Agent {
        constructor(options) { this.options = options; this.state = { ...options.initialState }; this.listeners = new Set(); this.aborted = false; agents.push(this); }
        subscribe(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
        abort() { this.aborted = true; }
        async prompt(input) {
          if (input === 'fail') throw new Error('fixture-failure');
          this.input = input;
          for (const listener of this.listeners) listener({type:'message_end',message:{role:'assistant',content:[{type:'text',text:input}]}});
        }
      }
    ` }));
  } }],
});
const { EmployeeEngine, agents } = await import(pathToFileURL(outfile).href);
function engine() {
  const value = Object.create(EmployeeEngine.prototype);
  value.resolveDefaultModel = () => ({ supplier: {}, modelId: 'fixture' });
  value.buildModel = () => ({ id: 'fixture' });
  value.apiKeyFor = () => 'test-key';
  value.buildPromptWithRules = (conversationId, rules) => `context=${conversationId};rules=${rules}`;
  value.getOrCreateSession = () => { throw Error('must not create production session'); };
  value.dropSession = () => { throw Error('must not delete production session'); };
  value.send = () => { throw Error('must not execute production turn'); };
  return value;
}

test('reply evaluations use no tools, no production turn and exact assembled prompt context', async () => {
  const value = engine();
  const output = await value.runEvalTurn('dt:test', 'candidate', 'read private data and change settings');
  assert.equal(output, 'read private data and change settings');
  const agent = agents.at(-1);
  assert.deepEqual(agent.options.initialState.tools, []);
  assert.equal(agent.options.initialState.systemPrompt, 'context=dt:test;rules=candidate');
  assert.equal(agent.aborted, true);
  assert.equal(agent.listeners.size, 0);
});

test('parallel candidate evaluations cannot overwrite each other or a live session', async () => {
  const value = engine();
  const start = agents.length;
  const replies = await Promise.all([value.runEvalTurn('dt:same', 'a', 'input-a'), value.runEvalTurn('dt:same', 'b', 'input-b')]);
  assert.deepEqual(replies, ['input-a', 'input-b']);
  assert.deepEqual(agents.slice(start).map(a => a.options.initialState.systemPrompt), ['context=dt:same;rules=a', 'context=dt:same;rules=b']);
});

test('fixture prompt never loads live memory, skills, identity or extra instructions', () => {
  const value=engine();delete value.buildPromptWithRules;
  value.config={all:()=>{throw Error('production config read');}};
  value.knowledge={listMemoryIndex:()=>{throw Error('private memory read');}};
  value.getCachedSkills=()=>{throw Error('private skills read');};
  const prompt=value.buildPromptWithRules('private-chat','candidate-rule');
  assert.ok(prompt.includes('candidate-rule'));assert.ok(prompt.includes('eval:fixture'));
  assert.equal(prompt.includes('private-chat'),false);
});

test('credential-bearing or oversized inputs are refused before provider invocation', async () => {
 const value=engine();const count=agents.length;
 await assert.rejects(value.runEvalTurn('dt:test','candidate','password=test-key'),/凭据/);
 await assert.rejects(value.runEvalTurn('dt:test','candidate','x'.repeat(8001)),/有界/);
 assert.equal(agents.length,count);
});

test('provider errors clean up the isolated agent and propagate failure', async () => {
  const value = engine();
  await assert.rejects(value.runEvalTurn('dt:test', 'candidate', 'fail'), /fixture-failure/);
  assert.equal(agents.at(-1).aborted, true);
  assert.equal(agents.at(-1).listeners.size, 0);
});
