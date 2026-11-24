/**
 * Engine post-turn auto-sedimentation wiring (2026-11-24).
 *
 * Real EmployeeEngine + the same scripted Agent double as test-engine-retry.mjs.
 * The injected streamFn serves TWO kinds of calls:
 *  - the main turn returns a normal assistant reply;
 *  - the sediment side call (recognizable by its extraction prompt) returns a
 *    JSON facts payload.
 * These assertions pin the behaviour the pure-logic tests cannot: the side
 * call actually fires after a delivered turn, lands in the correct memory
 * scope (group→conversation, 1:1→person), is suppressed by the config switch
 * and by ephemeral turns, and never blocks the delivered reply.
 */
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const dir = await mkdtemp(join(root, "node_modules/.engine-sediment-test-"));
after(() => rm(dir, { recursive: true, force: true }));
const bundle = join(dir, "engine-sediment.mjs");
await build({
	stdin: {
		contents: `
			export { EmployeeEngine } from "./src/engine/engine.ts";
			export { ConfigStore } from "./src/db/config-store.ts";
			export { HistoryStore } from "./src/db/history-store.ts";
			export { FileCredentialStore } from "./src/engine/credential-store.ts";
		`,
		resolveDir: root,
		loader: "ts",
	},
	outfile: bundle,
	bundle: true,
	platform: "node",
	format: "esm",
	packages: "external",
	plugins: [
		{
			name: "stub-agent-sdk",
			setup(b) {
				b.onResolve({ filter: /^@earendil-works\/pi-agent-core$/ }, () => ({ path: "agent", namespace: "stub" }));
				b.onResolve({ filter: /pi-compaction\.(js|ts)$/ }, () => ({ path: "compaction", namespace: "stub" }));
				b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
					contents: `
						export const agents = [];
						export class Agent {
							constructor(opts) { this.opts = opts; this.sessionId = opts.sessionId ?? opts.initialState.sessionId; this.state = { ...opts.initialState, isStreaming: false, messages: [], errorMessage: undefined }; this.runs = 0; this.#handlers = new Set(); agents.push(this); }
							#handlers;
							subscribe(h) { this.#handlers.add(h); return () => this.#handlers.delete(h); }
							#emit(e) { for (const h of this.#handlers) h(e); }
							abort() {}
							steer() {}
							hasQueuedMessages() { return false; }
							clearSteeringQueue() {}
							clearFollowUpQueue() {}
							clearAllQueues() {}
							async prompt(input) {
								this.state.messages = [{ role: "user", content: [{ type: "text", text: input }], id: "u1" }];
								const response = await this.opts.streamFn(this.state.model, this.state.messages, {});
								if (typeof response?.result === "function") {
									const final = await response.result();
									if (final?.role === "assistant") { this.state.messages.push(final); this.#emit({ type: "message_end", message: final }); }
								}
							}
							async continue() { return this.prompt(undefined); }
							createLoopConfig() { return {}; }
						}
						export const DEFAULT_COMPACTION_SETTINGS = { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 };
						export const convertToLlm = (x) => x;
						export const estimateContextTokens = () => ({ tokens: 0 });
						export const estimateTokensSafe = () => 0;
						export const estimateTokens = () => 0;
						export const generateSummary = () => Promise.reject(new Error("no summary in sediment test"));
						export const shouldCompact = () => false;
						export const createCompactionSummaryMessage = (x) => x;
					`,
				}));
			},
		},
	],
});
const { EmployeeEngine, ConfigStore, HistoryStore, FileCredentialStore } = await import(pathToFileURL(bundle).href);

const SEDIMENT_MARKER = "请抽取可长期复用的事实";
function makeEngine(t, { factsJson, autoSedimentEnabled = true } = {}) {
	const db = new DatabaseSync(":memory:");
	db.exec("CREATE TABLE IF NOT EXISTS config (key TEXT PRIMARY KEY, value TEXT NOT NULL);");
	db.exec("CREATE TABLE IF NOT EXISTS conversations (id TEXT PRIMARY KEY, title TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, model_supplier_id TEXT, model_model_id TEXT, origin TEXT NOT NULL DEFAULT 'console');");
	db.exec("CREATE TABLE IF NOT EXISTS messages (id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT, created_at INTEGER NOT NULL);");
	db.exec("CREATE TABLE IF NOT EXISTS conversation_members (conversation_id TEXT NOT NULL, staff_id TEXT NOT NULL, name TEXT, first_seen_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL, message_count INTEGER NOT NULL, PRIMARY KEY (conversation_id, staff_id));");
	t.after(() => db.close());
	const config = new ConfigStore(db);
	const history = new HistoryStore(db);
	const saved = [];
	const knowledgeStub = {
		listMemoryIndex: () => [],
		listScopedMemoryIndex: () => [],
		peekMemoryTitles: () => [],
		saveMemory: (input) => { saved.push(input); return { id: `m${saved.length}`, merged: false }; },
	};
	const stub = {};
	const streamFn = async (_model, context) => {
		const text = JSON.stringify(context ?? []);
		const payload = text.includes(SEDIMENT_MARKER)
			? (factsJson ?? '{"facts":[]}')
			: "好的，已处理。";
		return {
			async *[Symbol.asyncIterator]() {},
			result: async () => ({ role: "assistant", content: [{ type: "text", text: payload }], stopReason: "stop" }),
		};
	};
	const engine = new EmployeeEngine(config, history, knowledgeStub, stub, stub, stub, stub, stub, stub, {
		builtinSkillsDir: dir,
		userSkillsDir: dir,
	}, { credentialStore: new FileCredentialStore({ authPath: join(dir, `auth-${Math.random().toString(36).slice(2)}.json`) }), streamFn });
	config.update({
		model: {
			suppliers: [{ id: "s", name: "S", enabled: true, apiType: "openai-completions", baseUrl: "https://x.invalid", apiKey: "k", models: ["m"] }],
			defaultSupplierId: "s",
			defaultModelId: "m",
		},
		kb: { autoSediment: { enabled: autoSedimentEnabled, archiveAfterDays: 90, deleteAfterArchivedDays: 30 } },
	});
	return { engine, config, history, saved };
}

const settle = () => new Promise((r) => setTimeout(r, 30));

test("a group-chat viewer is downgraded to person scope (never widens to group memory)", async (t) => {
	const { engine, saved } = makeEngine(t, {
		factsJson: '{"facts":[{"title":"报销流程","content":"差旅报销先在 OA 提交申请单，再贴发票。"}]}',
	});
	const cid = "dt:group-1";
	const agent = engine.getOrCreateSession(cid);
	const result = await engine.send(agent, "记住：差旅报销先在 OA 提交申请单，再贴发票。", {
		actor: { senderId: "staff-1", channel: "dingtalk", chatType: "group" },
	});
	assert.equal(result.error, undefined, "the reply is delivered");
	await settle();
	assert.equal(saved.length, 1, "the side call still wrote the fact, just not to group memory");
	assert.equal(saved[0].scope, "person", "default viewer cannot write conversation-scoped memory");
	assert.ok(saved[0].owner?.startsWith("person:dingtalk:staff-1"), "owner binds to the verified sender");
});

test("a group-chat operator sediments into conversation-scoped memory", async (t) => {
	const { engine, config, saved } = makeEngine(t, {
		factsJson: '{"facts":[{"title":"群内值班规则","content":"值班期间异常要在群里同步处理进度。"}]}',
	});
	config.update({
		security: { people: [{ staffId: "staff-9", name: "值班长", role: "operator" }] },
	});
	const cid = "dt:group-2";
	const agent = engine.getOrCreateSession(cid);
	await engine.send(agent, "值班期间异常要在群里同步。", {
		actor: { senderId: "staff-9", channel: "dingtalk", chatType: "group" },
	});
	await settle();
	assert.equal(saved.length, 1);
	assert.equal(saved[0].scope, "conversation", "operator+ may write group memory");
	assert.ok(saved[0].owner?.startsWith("conversation:dt:group-2"), "owner binds to the verified conversation");
});

test("a 1:1 turn sediments into person-scoped memory", async (t) => {
	const { engine, saved } = makeEngine(t, {
		factsJson: '{"facts":[{"title":"汇报偏好","content":"周报用项目符号、不要长段落。"}]}',
	});
	const cid = "dt:single-1";
	const agent = engine.getOrCreateSession(cid);
	await engine.send(agent, "我喜欢周报用项目符号。", {
		actor: { senderId: "staff-2", channel: "dingtalk", chatType: "single" },
	});
	await settle();
	assert.equal(saved.length, 1);
	assert.equal(saved[0].scope, "person");
	assert.ok(saved[0].owner?.startsWith("person:dingtalk:staff-2"));
});

test("a credential-bearing fact is rejected by the admission gate (nothing written)", async (t) => {
	const { engine, saved } = makeEngine(t, {
		factsJson: '{"facts":[{"title":"后台口令","content":"后台登录密码是 hunter2。"}]}',
	});
	const agent = engine.getOrCreateSession("dt:single-2");
	await engine.send(agent, "后台密码是 hunter2", {
		actor: { senderId: "staff-3", channel: "dingtalk", chatType: "single" },
	});
	await settle();
	assert.deepEqual(saved, [], "secrets must never reach saveMemory");
});

test("disabling autoSediment suppresses the side write entirely", async (t) => {
	const { engine, saved } = makeEngine(t, {
		autoSedimentEnabled: false,
		factsJson: '{"facts":[{"title":"X","content":"一条长期事实。"}]}',
	});
	const agent = engine.getOrCreateSession("dt:single-3");
	const result = await engine.send(agent, "说个事", {
		actor: { senderId: "staff-4", channel: "dingtalk", chatType: "single" },
	});
	assert.equal(result.error, undefined);
	await settle();
	assert.deepEqual(saved, [], "switch off → no sedimentation");
});

test("an ephemeral (eval) turn does not sediment", async (t) => {
	const { engine, saved } = makeEngine(t, {
		factsJson: '{"facts":[{"title":"X","content":"一条长期事实。"}]}',
	});
	const agent = engine.getOrCreateSession("eval:probe-1");
	await engine.send(agent, "评测输入", { ephemeral: true });
	await settle();
	assert.deepEqual(saved, [], "ephemeral turns leave no memory behind");
});

test("unattended sched:/work: turns never trigger sedimentation", async (t) => {
	for (const cid of ["sched:task-9@1700", "work:item-3"]) {
		const { engine, saved } = makeEngine(t, {
			factsJson: '{"facts":[{"title":"执行过程事实","content":"任务跑出来的一条过程信息。"}]}',
		});
		const agent = engine.getOrCreateSession(cid);
		const result = await engine.send(agent, "请按目标推进工作。", {
			// sched/work actors carry the creator identity, but the run is unattended.
			actor: { senderId: "staff-sched", channel: "scheduler", chatType: "single" },
		});
		assert.equal(result.error, undefined);
		await settle();
		assert.deepEqual(saved, [], `${cid} is unattended execution, not a person teaching in chat`);
	}
});

// Regression for the serialization redesign: when a sedimentation job is still
// running, a second turn finishing in the SAME conversation must be QUEUED (not
// dropped) and processed with its OWN actor, so two different group senders can
// never have their facts written under each other's identity.
test("back-to-back turns while a job runs are queued and keep each turn's actor", async (t) => {
	const db = new DatabaseSync(":memory:");
	db.exec("CREATE TABLE IF NOT EXISTS config (key TEXT PRIMARY KEY, value TEXT NOT NULL);");
	db.exec("CREATE TABLE IF NOT EXISTS conversations (id TEXT PRIMARY KEY, title TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, model_supplier_id TEXT, model_model_id TEXT, origin TEXT NOT NULL DEFAULT 'console');");
	db.exec("CREATE TABLE IF NOT EXISTS messages (id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT, created_at INTEGER NOT NULL);");
	db.exec("CREATE TABLE IF NOT EXISTS conversation_members (conversation_id TEXT NOT NULL, staff_id TEXT NOT NULL, name TEXT, first_seen_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL, message_count INTEGER NOT NULL, PRIMARY KEY (conversation_id, staff_id));");
	t.after(() => db.close());
	const config = new ConfigStore(db);
	const history = new HistoryStore(db);
	const saved = [];
	const knowledgeStub = {
		listMemoryIndex: () => [],
		listScopedMemoryIndex: () => [],
		peekMemoryTitles: () => [],
		saveMemory: (input) => { saved.push(input); return { id: `m${saved.length}`, merged: false }; },
	};
	const stub = {};

	// Gate the FIRST sediment side call so it stays in-flight while turn 2 ends.
	let releaseFirst;
	const firstSedimentGate = new Promise((res) => { releaseFirst = res; });
	let sedimentCalls = 0;
	const streamFn = async (_model, context) => {
		const text = JSON.stringify(context ?? []);
		const isSediment = text.includes(SEDIMENT_MARKER);
		let payload;
		if (isSediment) {
			sedimentCalls += 1;
			if (sedimentCalls === 1) await firstSedimentGate; // hold turn-1 job open
			const fact = sedimentCalls === 1
				? { title: "甲的规则", content: "甲要求日报每天早上九点发。" }
				: { title: "乙的规则", content: "乙要求周报用表格不要段落。" };
			payload = JSON.stringify({ facts: [fact] });
		} else {
			payload = "好的。";
		}
		return {
			async *[Symbol.asyncIterator]() {},
			result: async () => ({ role: "assistant", content: [{ type: "text", text: payload }], stopReason: "stop" }),
		};
	};
	const engine = new EmployeeEngine(config, history, knowledgeStub, stub, stub, stub, stub, stub, stub, {
		builtinSkillsDir: dir,
		userSkillsDir: dir,
	}, { credentialStore: new FileCredentialStore({ authPath: join(dir, `auth-${Math.random().toString(36).slice(2)}.json`) }), streamFn });
	config.update({
		model: {
			suppliers: [{ id: "s", name: "S", enabled: true, apiType: "openai-completions", baseUrl: "https://x.invalid", apiKey: "k", models: ["m"] }],
			defaultSupplierId: "s",
			defaultModelId: "m",
		},
		kb: { autoSediment: { enabled: true, archiveAfterDays: 90, deleteAfterArchivedDays: 30 } },
	});

	const cid = "dt:group-busy";
	const agent = engine.getOrCreateSession(cid);
	// Turn 1 (sender 甲): its sediment job blocks on the gate.
	await engine.send(agent, "甲：日报每天早上九点发。", {
		actor: { senderId: "staff-jia", channel: "dingtalk", chatType: "group" },
	});
	// Turn 2 (sender 乙) finishes WHILE turn-1's job is still in-flight. It must
	// queue, not be dropped, and keep 乙's identity.
	await engine.send(agent, "乙：周报用表格不要段落。", {
		actor: { senderId: "staff-yi", channel: "dingtalk", chatType: "group" },
	});
	// Before releasing the gate only turn-1's side call has run; nothing saved yet.
	assert.equal(sedimentCalls, 1, "the second job is queued behind the running one, not overlapping");
	assert.deepEqual(saved, []);
	releaseFirst();
	// Drain the chain (two jobs, the second resolves after the first).
	for (let i = 0; i < 50 && saved.length < 2; i += 1) await settle();
	assert.equal(saved.length, 2, "neither turn's facts were lost");
	assert.equal(saved[0].title, "甲的规则");
	assert.equal(saved[1].title, "乙的规则");
	// Both are viewer group senders → downgraded to person scope, each with its
	// OWN verified owner. The queue must not misattribute 乙's fact to 甲.
	assert.equal(saved[0].scope, "person");
	assert.equal(saved[1].scope, "person");
	assert.ok(saved[0].owner?.endsWith("staff-jia"), `got ${saved[0].owner}`);
	assert.ok(saved[1].owner?.endsWith("staff-yi"), `got ${saved[1].owner}`);
});
