/**
 * Engine post-turn VERBATIM sedimentation wiring (2026-11-24).
 *
 * The feature stores the person's raw input with no LLM. These tests use the
 * real EmployeeEngine + the same scripted Agent double as test-engine-retry.mjs
 * and a KnowledgeService stub that records saveRawUserMemory calls. They pin:
 *  - the FULL user text is stored verbatim (no truncation/generalization);
 *  - scope downgrade rules (group viewer→person, operator→conversation, 1:1→person);
 *  - the secret red line, the config switch, ephemeral and sched/work exclusion;
 *  - the per-conversation serial chain never drops a turn nor misattributes owner.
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

function makeEngine(t, { autoSedimentEnabled = true, saveImpl } = {}) {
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
		// Capability gate checks for this exact method; the engine now writes raw
		// user input through it instead of LLM-extracted facts.
		saveRawUserMemory: (input) => {
			saved.push(input);
			return saveImpl ? saveImpl(input) : { id: `m${saved.length}`, created: true };
		},
	};
	const stub = {};
	const streamFn = async () => ({
		async *[Symbol.asyncIterator]() {},
		result: async () => ({ role: "assistant", content: [{ type: "text", text: "好的，已处理。" }], stopReason: "stop" }),
	});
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

test("a 1:1 turn stores the FULL user text verbatim in person scope", async (t) => {
	const { engine, saved } = makeEngine(t);
	const longText = `这是用户完整输入的一段较长说明：${"对账口径以财务确认为准。".repeat(20)}`;
	const agent = engine.getOrCreateSession("dt:single-1");
	await engine.send(agent, longText, { actor: { senderId: "staff-2", channel: "dingtalk", chatType: "single" } });
	await settle();
	assert.equal(saved.length, 1);
	assert.equal(saved[0].content, longText, "the raw content is stored untruncated and ungeneralized");
	assert.equal(saved[0].scope, "person");
	assert.ok(saved[0].owner?.startsWith("person:dingtalk:staff-2"));
	assert.ok(saved[0].title.length <= 51, "only the title is capped, never the content");
});

test("a group-chat viewer is downgraded to person scope (never widens to group memory)", async (t) => {
	const { engine, saved } = makeEngine(t);
	const agent = engine.getOrCreateSession("dt:group-1");
	await engine.send(agent, "差旅报销先在 OA 提交申请单，再贴发票。", {
		actor: { senderId: "staff-1", channel: "dingtalk", chatType: "group" },
	});
	await settle();
	assert.equal(saved.length, 1);
	assert.equal(saved[0].content, "差旅报销先在 OA 提交申请单，再贴发票。");
	assert.equal(saved[0].scope, "person", "default viewer cannot write conversation-scoped memory");
	assert.ok(saved[0].owner?.startsWith("person:dingtalk:staff-1"));
});

test("a group-chat operator stores verbatim input in conversation scope", async (t) => {
	const { engine, config, saved } = makeEngine(t);
	config.update({ security: { people: [{ staffId: "staff-9", name: "值班长", role: "operator" }] } });
	const agent = engine.getOrCreateSession("dt:group-2");
	await engine.send(agent, "值班期间异常要在群里同步处理进度。", {
		actor: { senderId: "staff-9", channel: "dingtalk", chatType: "group" },
	});
	await settle();
	assert.equal(saved.length, 1);
	assert.equal(saved[0].scope, "conversation");
	assert.equal(saved[0].content, "值班期间异常要在群里同步处理进度。");
	assert.ok(saved[0].owner?.startsWith("conversation:dt:group-2"));
});

test("a credential-bearing user message is refused (nothing stored)", async (t) => {
	const { engine, saved } = makeEngine(t);
	const agent = engine.getOrCreateSession("dt:single-2");
	await engine.send(agent, "后台密码是 hunter2", {
		actor: { senderId: "staff-3", channel: "dingtalk", chatType: "single" },
	});
	await settle();
	assert.deepEqual(saved, [], "secrets must never reach the KB even in verbatim mode");
});

test("engine-appended image suffix is stripped but the typed text is kept", async (t) => {
	const { engine, saved } = makeEngine(t);
	const agent = engine.getOrCreateSession("dt:single-img");
	// The engine persists image notes as a suffix; sedimentation must store only
	// what the person typed, not the synthetic note.
	await engine.send(agent, "记住这个口径\n[附带 2 张图片]", {
		actor: { senderId: "staff-5", channel: "dingtalk", chatType: "single" },
	});
	await settle();
	assert.equal(saved.length, 1);
	assert.equal(saved[0].content, "记住这个口径", "the image note is a system suffix, not user text");
});

test("disabling autoSediment suppresses the write entirely", async (t) => {
	const { engine, saved } = makeEngine(t, { autoSedimentEnabled: false });
	const agent = engine.getOrCreateSession("dt:single-3");
	const result = await engine.send(agent, "说个事", {
		actor: { senderId: "staff-4", channel: "dingtalk", chatType: "single" },
	});
	assert.equal(result.error, undefined);
	await settle();
	assert.deepEqual(saved, [], "switch off → no sedimentation");
});

test("an ephemeral (eval) turn does not sediment", async (t) => {
	const { engine, saved } = makeEngine(t);
	const agent = engine.getOrCreateSession("eval:probe-1");
	await engine.send(agent, "评测输入", { ephemeral: true });
	await settle();
	assert.deepEqual(saved, [], "ephemeral turns leave no memory behind");
});

test("unattended sched:/work: machine turns never trigger sedimentation", async (t) => {
	for (const cid of ["sched:task-9@1700", "work:item-3"]) {
		const { engine, saved } = makeEngine(t);
		const agent = engine.getOrCreateSession(cid);
		await engine.send(agent, "请按目标推进工作。", {
			actor: { senderId: "staff-sched", channel: "scheduler", chatType: "single" },
		});
		await settle();
		assert.deepEqual(saved, [], `${cid} machine turn (scheduler identity) is unattended execution, not a person teaching`);
	}
});

test("a person's correction inside a work:/sched: conversation DOES sediment (2026-11-29)", async (t) => {
	// The 144 Nova incident: the user corrected the login account in the worker
	// conversation; that teaching message must be persisted verbatim.
	for (const cid of ["work:item-7", "sched:task-2@1700"]) {
		const { engine, saved } = makeEngine(t);
		const agent = engine.getOrCreateSession(cid);
		await engine.send(agent, "登录的账号用错了，以后都用这个正确的。", {
			actor: { senderId: "staff-boss", channel: "dingtalk", chatType: "single" },
		});
		await settle();
		assert.equal(saved.length, 1, `${cid} correction from a real sender must be stored`);
		assert.equal(saved[0].content, "登录的账号用错了，以后都用这个正确的。");
		assert.ok(saved[0].owner?.endsWith("staff-boss"), "bound to the correcting sender");
	}
});

test("a correction-worded MACHINE prompt in sched:/work: does NOT sediment", async (t) => {
	// Task instructions may contain 「账号不对就换备用」 and false-hit the word
	// list; carried by scheduler identity they are the machine speaking.
	for (const cid of ["sched:task-3@1700", "work:item-4"]) {
		const { engine, saved } = makeEngine(t);
		const agent = engine.getOrCreateSession(cid);
		await engine.send(agent, "登录账号用错了就换备用号，继续对账。", {
			actor: { senderId: "staff-sched", channel: "scheduler", chatType: "single" },
		});
		await settle();
		assert.deepEqual(saved, [], `${cid} machine-prompt turn must not sediment`);
	}
});

test("back-to-back turns while a job runs are queued and keep each turn's own text and owner", async (t) => {
	// Hold the FIRST write open so the second turn's job must queue behind it.
	let releaseFirst;
	const gate = new Promise((res) => { releaseFirst = res; });
	let writes = 0;
	const { engine, saved } = makeEngine(t, {
		saveImpl: () => {
			writes += 1;
			if (writes === 1) return gate.then(() => ({ id: "m1", created: true }));
			return { id: `m${writes}`, created: true };
		},
	});
	const cid = "dt:group-busy";
	const agent = engine.getOrCreateSession(cid);
	await engine.send(agent, "甲：日报每天早上九点发。", {
		actor: { senderId: "staff-jia", channel: "dingtalk", chatType: "group" },
	});
	await engine.send(agent, "乙：周报用表格不要段落。", {
		actor: { senderId: "staff-yi", channel: "dingtalk", chatType: "group" },
	});
	assert.equal(writes, 1, "the second write is queued, never overlapping");
	releaseFirst();
	for (let i = 0; i < 50 && saved.length < 2; i += 1) await settle();
	assert.equal(saved.length, 2, "neither turn is dropped");
	assert.equal(saved[0].content, "甲：日报每天早上九点发。");
	assert.equal(saved[1].content, "乙：周报用表格不要段落。");
	assert.ok(saved[0].owner?.endsWith("staff-jia"));
	assert.ok(saved[1].owner?.endsWith("staff-yi"), "each verbatim message stays bound to its own sender");
});
