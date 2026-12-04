/**
 * Engine transient-retry tests (PR: Claude Code / zcode style graded retries —
 * user ruling 2026-10-08: ONE immediate retry let a multi-second gateway
 * outage surface as an execution error / work-item pause).
 *
 * Real EmployeeEngine + real promptWithRetry loop; the Agent SDK is stubbed
 * with a scripted double that mirrors the SDK shapes promptWithRetry relies
 * on: errorMessage per run (cleared at run start, set on failure), a failure
 * assistant message appended on error (handleRunFailure), message_end events
 * through subscribe() on success, and continue() resuming from the transcript.
 * The retry backoff sleep is injected (retrySleepFn) so all 10 retries run
 * instantly; the recorded delays pin the backoff schedule itself.
 */
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const dir = await mkdtemp(join(root, "node_modules/.engine-retry-test-"));
after(() => rm(dir, { recursive: true, force: true }));

const bundle = join(dir, "engine-retry.mjs");
await build({
	stdin: {
		contents: `
			export { EmployeeEngine, TRANSIENT_RETRIES, LENGTH_EMPTY_GIVE_UP, transientRetryBackoffMs, isDegenerateReplyText } from "./src/engine/engine.ts";
			export { estimateTokensSafe } from "./src/engine/context.ts";
			export { ConfigStore, DEFAULTS } from "./src/db/config-store.ts";
			export { HistoryStore } from "./src/db/history-store.ts";
			export { FileCredentialStore } from "./src/engine/credential-store.ts";
			export { agents } from "@earendil-works/pi-agent-core";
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
				// The compaction primitives moved into the vendored module — stub it
				// with the same namespace so the hook stays wired.
				b.onResolve({ filter: /pi-compaction\.(js|ts)$/ }, () => ({ path: "compaction", namespace: "stub" }));
				b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
					contents: `
						export const agents = [];
						const textOf = (m) => (m?.content ?? []).filter((p) => p.type === "text").map((p) => p.text).join("");
						export class Agent {
							constructor(opts) {
								this.opts = opts;
								this.sessionId = opts.sessionId;
								this.state = { ...opts.initialState, isStreaming: false, messages: [], errorMessage: undefined };
								this.runs = 0;
								this.#handlers = new Set();
								agents.push(this);
							}
							#handlers;
							subscribe(h) { this.#handlers.add(h); return () => this.#handlers.delete(h); }
							#emit(event) { for (const h of this.#handlers) h(event); }
							abort() {}
							// Mirrors the SDK steering queue: steer() only enqueues.
							steered = [];
							steer(m) { this.steered.push(m); }
							signal = undefined;
							hasQueuedMessages() { return this.steered.length > 0; }
							clearSteeringQueue() { this.steered = []; }
							clearFollowUpQueue() {}
							clearAllQueues() { this.clearSteeringQueue(); }
							// Mirrors runWithLifecycle: errorMessage cleared at run start,
							// provider failures become a failure assistant message + state
							// errorMessage (NOT a throw), success emits message_end events.
							async #execute(input) {
								this.runs += 1;
								this.state.errorMessage = undefined;
								this.state.isStreaming = true;
								try {
									const context = this.state.messages.length ? this.state.messages : [{ role: "user", content: [{ type: "text", text: input }], id: "u1" }];
									const response = await this.opts.streamFn(this.state.model, context, {});
									for await (const event of response ?? []) {
										if (event?.type === "error" && event.error?.errorMessage) this.state.errorMessage = event.error.errorMessage;
									}
									if (typeof response?.result === "function") {
										const final = await response.result();
										if (final?.role === "assistant" && !this.state.errorMessage) {
											this.state.messages.push(final);
											this.#emit({ type: "message_end", message: final });
											// Exercise the engine's real cap hook for scripted tool batches.
											await this.createLoopConfig().finishTurn?.({
												toolResults: response.toolResults ?? [],
												context: { messages: this.state.messages },
											});
										}
									}
								} catch (err) {
									this.state.errorMessage = err instanceof Error ? err.message : String(err);
								}
								if (this.state.errorMessage) {
									// handleRunFailure: failure assistant message lands in the transcript.
									this.state.messages.push({
										role: "assistant",
										content: [{ type: "text", text: "" }],
										stopReason: "error",
										errorMessage: this.state.errorMessage,
									});
								}
								this.state.isStreaming = false;
							}
							async prompt(input) {
								this.state.messages = [{ role: "user", content: [{ type: "text", text: input }], id: "u1" }];
								await this.#execute(input);
							}
							async continue() {
								// Real SDK throws on an empty/system-only transcript; the engine's
								// safeContinue strips the dangling failure tail first, so resume
								// runs against the remaining transcript.
								if (!this.state.messages.length) throw new Error("No messages to continue from");
								await this.#execute(undefined);
							}
							createLoopConfig() { return {}; }
						}
						export const DEFAULT_COMPACTION_SETTINGS = { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 };
						export const convertToLlm = (x) => x;
						export const estimateContextTokens = () => ({ tokens: 0 });
						export const estimateTokensSafe = () => 0;
						export const estimateTokens = () => 0;
						// pi 1.x contract: generateSummary returns the summary string and
						// THROWS on failure (the 0.99 {ok, value} Result is gone). Hooks
						// may keep returning the old Result shape — translated here.
						export const generateSummary = (...args) => {
							if (!globalThis.__generateSummaryHook) return Promise.reject(new Error("stubbed generateSummary: no hook"));
							return Promise.resolve(globalThis.__generateSummaryHook(...args)).then((r) => {
								if (r && typeof r === "object" && "ok" in r) {
									if (!r.ok) throw new Error("stubbed summarizer failed");
									return r.value;
								}
								return r;
							});
						};
						export const shouldCompact = () => false;
						export const createCompactionSummaryMessage = (x) => x;
					`,
				}));
			},
		},
	],
});
const { EmployeeEngine, TRANSIENT_RETRIES, LENGTH_EMPTY_GIVE_UP, transientRetryBackoffMs, isDegenerateReplyText, estimateTokensSafe, ConfigStore, HistoryStore, FileCredentialStore, DEFAULTS } = await import(pathToFileURL(bundle).href);

/** Real engine + injected retry-sleep capturing the backoff schedule. */
function makeEngine(t, { streamFn, retrySleepFn } = {}) {
	const db = new DatabaseSync(":memory:");
	db.exec("CREATE TABLE IF NOT EXISTS config (key TEXT PRIMARY KEY, value TEXT NOT NULL);");
	db.exec("CREATE TABLE IF NOT EXISTS conversations (id TEXT PRIMARY KEY, title TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, model_supplier_id TEXT, model_model_id TEXT, origin TEXT NOT NULL DEFAULT 'console');");
	db.exec("CREATE TABLE IF NOT EXISTS messages (id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT, created_at INTEGER NOT NULL);");
	db.exec("CREATE TABLE IF NOT EXISTS conversation_members (conversation_id TEXT NOT NULL, staff_id TEXT NOT NULL, name TEXT, first_seen_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL, message_count INTEGER NOT NULL, PRIMARY KEY (conversation_id, staff_id));");
	t.after(() => db.close());
	const config = new ConfigStore(db);
	const history = new HistoryStore(db);
	const authPath = join(dir, `auth-${Math.random().toString(36).slice(2, 8)}.json`);
	const store = new FileCredentialStore({ authPath });
	t.after(() => {
		try { rmSync(`${authPath}.lock`, { force: true }); } catch { /* best effort */ }
	});
	const knowledgeStub = { listMemoryIndex: () => [], listScopedMemoryIndex: () => [] };
	const stub = {};
	const delays = [];
	const engine = new EmployeeEngine(config, history, knowledgeStub, stub, stub, stub, stub, stub, stub, {
		builtinSkillsDir: dir,
		userSkillsDir: dir,
	}, {
		credentialStore: store,
		streamFn,
		retrySleepFn: retrySleepFn ?? (async (ms) => { delays.push(ms); }),
	});
	// turnIds (and thus markTurnAbort) only register when a telemetry store
	// exists — provide a no-op one so the abort test drives the real path.
	engine.setTelemetryStore({ recordTurn: () => {}, recordTool: () => {} });
	return { engine, config, history, delays };
}

const supplierConfig = (config) => config.update({
	model: {
		suppliers: [{ id: "s", name: "S", enabled: true, apiType: "openai-completions", baseUrl: "https://x.invalid", apiKey: "k", models: ["m"] }],
		defaultSupplierId: "s",
		defaultModelId: "m",
	},
});

/**
 * Fill an agent's transcript with enough realistic CJK narration to clear the
 * 2_000-token progress-brief floor FOR REAL — estimateTokensSafe counts CJK
 * chars 1:1 and the stubbed estimateContextTokens faithfully returns
 * { tokens: 0 } (review M2: the old stub pinned 5_000, so every test silently
 * passed the gate regardless of transcript size, and the bare-number stub
 * before it made `.tokens` undefined → NaN → `NaN < 2_000` false). Tests that
 * need the side-channel LLM path must EARN it with transcript size; the
 * assertion uses the real engine/context helper and pins the value finite.
 */
function fillTranscriptPastProgressFloor(agent) {
	for (let i = 0; i < 40; i++) {
		agent.state.messages.push({
			role: "assistant",
			content: [{ type: "text", text: `第 ${i} 步：下载对账文件并逐条核对掉单记录与金额差异，差异清单已汇总同步给财务负责人确认口径并等待回复，继续推进剩余批次处理。` }],
		});
	}
	const tokens = estimateTokensSafe(agent.state.messages);
	assert.ok(Number.isFinite(tokens), `token estimate must be finite, got ${tokens}`);
	assert.ok(tokens >= 2_000, `fixture must REALLY clear the 2_000-token floor (got ${tokens})`);
	return tokens;
}

// ── backoff schedule pins ──

test("TRANSIENT_RETRIES is 10 and the backoff increases 1s→2s→…→cap 60s (Claude Code style)", () => {
	assert.equal(TRANSIENT_RETRIES, 10);
	const schedule = Array.from({ length: TRANSIENT_RETRIES }, (_, i) => transientRetryBackoffMs(i + 1));
	assert.deepEqual(schedule, [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000, 60000]);
	for (let i = 1; i < schedule.length; i++) assert.ok(schedule[i] >= schedule[i - 1], "never shortens");
	const total = schedule.reduce((a, b) => a + b, 0);
	assert.ok(total < 6 * 60_000, `whole retry ladder stays under 6 min (got ${total}ms)`);
	assert.equal(transientRetryBackoffMs(0), 1000, "clamps low inputs");
	assert.equal(transientRetryBackoffMs(999), 60000, "clamps high inputs to the cap");
});

// ── behavioral: the blip is absorbed ──

test("a transient gateway blip is absorbed: retries twice with increasing waits, real reply delivered", async (t) => {
	let runs = 0;
	const { engine, config, delays } = makeEngine(t, { streamFn: async () => {
		runs += 1;
		if (runs <= 2) throw new Error("Connection error.");
		return {
			async *[Symbol.asyncIterator]() { /* no events */ },
			result: async () => ({ role: "assistant", content: [{ type: "text", text: "对账完成" }], stopReason: "stop" }),
		};
	} });
	supplierConfig(config);
	const agent = engine.getOrCreateSession("conv-recover");
	const result = await engine.send(agent, "hi");
	assert.equal(result.reply, "对账完成", "the real reply surfaces, not the apology");
	assert.equal(result.deterministic, false, "not a stall");
	assert.equal(result.error, undefined);
	assert.equal(runs, 3, "initial + 2 retries");
	assert.deepEqual(delays, [1000, 2000], "backoff increases across retries");
});

// ── behavioral: persistent outage exhausts the ladder honestly ──

test("a persistent outage exhausts 10 retries (11 attempts) then surfaces the honest stall apology", async (t) => {
	const { engine, config, delays } = makeEngine(t, { streamFn: async () => { throw new Error("Connection error."); } });
	supplierConfig(config);
	const agent = engine.getOrCreateSession("conv-dead");
	const result = await engine.send(agent, "hi");
	assert.equal(result.deterministic, true, "chain runners key their pause on this flag");
	// A NAMED cause (Connection error.) surfaces it verbatim; the anonymous
	// stall apology (模型服务连续多次未返回内容) is only for content-less stalls.
	assert.match(result.reply, /没能完成你的请求/);
	assert.match(result.reply, /Connection error\./);
	assert.equal(agent.runs, 1 + TRANSIENT_RETRIES + 1, "no infinite retrying (last run is the final-summary ask, not a retry)");
	assert.equal(delays.length, TRANSIENT_RETRIES);
	assert.equal(delays[delays.length - 1], 60000, "ladder ends at the 60s cap");
});

// ── behavioral: a stop landing during the backoff fires no further requests ──

test("a /stop landing during the backoff ends the loop without another request (engine-side H1)", async (t) => {
	let sleeps = 0;
	const { engine, config } = makeEngine(t, {
		streamFn: async () => { throw new Error("Connection error."); },
		// Production /stop shape: manager calls engine.abortSession, NOT
		// markTurnAbort (review H1 — the old test drove the wrong entry point).
		retrySleepFn: async () => { sleeps += 1; engine.abortSession("conv-abort"); },
	});
	supplierConfig(config);
	const agent = engine.getOrCreateSession("conv-abort");
	const result = await engine.send(agent, "hi");
	assert.equal(agent.runs, 2, "only the final-summary run after the stop — no retried request");
	assert.equal(sleeps, 1, "loop exited at the post-sleep re-check");
	assert.equal(result.deterministic, true, "turn ends honestly instead of resuming");
});

test("the backoff window is visible to isIdle and interruptible by abortAllTurns (review M2)", async (t) => {
	let idleDuringWait;
	let sleeps = 0;
	const { engine, config } = makeEngine(t, {
		streamFn: async () => { throw new Error("Connection error."); },
		retrySleepFn: async () => {
			sleeps += 1;
			if (sleeps === 1) {
				idleDuringWait = engine.isIdle();
				// install_now shape: the updater only installs when isIdle clears;
				// abortAllTurns must reach the waiting turn anyway.
				assert.equal(engine.abortAllTurns("install_now"), 1, "the waiting turn is counted as aborted");
			}
		},
	});
	supplierConfig(config);
	const agent = engine.getOrCreateSession("conv-m2");
	const result = await engine.send(agent, "hi");
	assert.equal(idleDuringWait, false, "isIdle must be false inside the backoff window");
	assert.equal(agent.runs, 2, "no retried request after install_now");
	assert.equal(sleeps, 1, "loop exited at the post-sleep re-check");
	assert.equal(result.deterministic, true);
});

test("progress brief: a compaction-template echo falls back, a compliant four-field brief passes (review H1/L2)", async (t) => {
	const { engine, config } = makeEngine(t, { streamFn: async () => ({ async *[Symbol.asyncIterator]() {}, result: async () => ({ role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop" }) }) });
	supplierConfig(config);
	const agent = engine.getOrCreateSession("conv-progress");
	// progressBrief only calls the side channel once the transcript is worth it
	// (>= ~2000 tokens, counted for real — see fillTranscriptPastProgressFloor).
	fillTranscriptPastProgressFloor(agent);
	try {
		// H1: template echo must fall back to the deterministic brief — and must
		// NOT be discarded merely for using 「## 已完成」 or the word "Goal".
		globalThis.__generateSummaryHook = async () => ({ ok: true, value: "## Goal 跟踪处理掉单\n## Constraints & Preferences\n- 处理流程：获取对账文件" });
		const leaked = await engine.progressBrief(agent, "conv-progress");
		assert.ok(!leaked.includes("## Goal"), "template headings never reach the user");
		assert.ok(leaked.includes("任务仍在进行中"), "the deterministic brief is shown instead");

		globalThis.__generateSummaryHook = async () => ({ ok: true, value: "已完成：12 条重新对账；剩余：12 条待下载；正在：逐条下载对账文件；卡点：无" });
		const good = await engine.progressBrief(agent, "conv-progress");
		assert.equal(good, "⏳ 任务仍在进行中。已完成：12 条重新对账；剩余：12 条待下载；正在：逐条下载对账文件；卡点：无", "a compliant brief passes verbatim");

		// H1 negative: an English word or a Chinese markdown heading is NOT a leak.
		globalThis.__generateSummaryHook = async () => ({ ok: true, value: "## 已完成\n12 条对账完成；剩余：无；正在：汇总；卡点：无" });
		const cnHeading = await engine.progressBrief(agent, "conv-progress");
		assert.ok(!cnHeading.includes("（已耗时较长）"), "a Chinese ## heading must not trigger the fallback");

		// M2/D (hardened): the long fixture is now REALLY long — the old one fit
		// inside the budget and never exercised a cut. 已完成 alone exceeds one
		// field's cap and 卡点 exceeds its own (larger, independent 80-char cap):
		// per-field clamping must keep the 卡点 item (label + content) alive where
		// the old global 180-char slice could amputate it after a long 已完成.
		const doneBody = "逐条下载对账文件并核对金额差异，完成前三批共一百二十条记录的重新对账，".repeat(4);
		const blockedBody = "第四批数据依赖的财务接口返回超时，导致剩余对账无法继续，需要等待运维恢复服务后重试，同时已经把差异清单发给负责人确认口径，等待回复后继续处理剩余部分，并请运维同步恢复进度与预计时间";
		assert.ok(doneBody.length > 120 && blockedBody.length > 80, "fixture fields must really exceed their per-field caps");
		const long = `已完成：${doneBody}；剩余：12 条待下载检查的记录需要逐条处理；正在：逐条下载最新对账文件并核对金额差异；卡点：${blockedBody}`;
		globalThis.__generateSummaryHook = async () => ({ ok: true, value: long });
		const cut = await engine.progressBrief(agent, "conv-progress");
		assert.ok(cut.includes("卡点：第四批数据依赖的财务接口返回超时"), "the 卡点 item survives a long 已完成 (never globally amputated)");
		assert.ok(cut.includes("剩余：12 条待下载检查的记录"), "middle fields survive");
		// Per-field budget: prefix + labels/colons + clamped content (≤51 each,
		// 卡点 ≤81 under its independent cap) + 3 separators.
		assert.ok(cut.length <= "⏳ 任务仍在进行中。".length + 4 + 51 + 1 + 3 + 51 + 1 + 3 + 51 + 1 + 3 + 81, "bounded output (per-field caps, not a global slice)");
		assert.ok(!cut.endsWith("卡点："), "never ends on a dangling label");
	} finally {
		delete globalThis.__generateSummaryHook;
	}
});

// D (hardening): the model path FAILING entirely (the stub's generateSummary
// resolves { ok: false } with no hook installed) while a rehydrated compaction
// template sits as the LAST assistant turn. The old fallback tail
// (lastAssistantTailOf) echoed "## Goal … ## Constraints …" verbatim; the
// deterministic fallback must stay template-free, keep all four fields, and
// report unknown as 暂未确认 — never as an invented 无.
test("failed model + template-carrying last assistant: fallback keeps four fields, no template, unknown ≠ 无", async (t) => {
	const { engine, config } = makeEngine(t, { streamFn: async () => ({ async *[Symbol.asyncIterator]() {}, result: async () => ({ role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop" }) }) });
	supplierConfig(config);
	const agent = engine.getOrCreateSession("conv-fb-template");
	// The transcript must REALLY clear the 2_000-token floor so the side call is
	// genuinely attempted — and fails (no hook installed, the stub resolves
	// { ok: false }) — before the fallback runs.
	fillTranscriptPastProgressFloor(agent);
	agent.state.messages.push({
		role: "assistant",
		content: [{ type: "text", text: "## Goal 跟踪处理 24 条工行数币掉单异常\n## Constraints & Preferences\n- 处理流程：获取对账文件 → 下载 → 检查" }],
	});
	const brief = await engine.progressBrief(agent, "conv-fb-template");
	assert.ok(!brief.includes("## Goal") && !brief.includes("Constraints"), "no template headings reach the user");
	for (const label of ["已完成：", "剩余：", "正在：", "卡点："]) assert.ok(brief.includes(label), `field ${label} always present`);
	assert.ok(brief.includes("暂未确认"), "unevidenced fields read 暂未确认");
	assert.ok(!brief.includes("卡点：无"), "an unknown blocker is never reported as 无");
});

// A PARTIAL model report (labels missing) is not shown either — the
// deterministic fallback fills the gaps honestly instead of papering over them.
test("a partial model report (missing labels) falls back and fills 卡点 with 暂未确认, not 无", async (t) => {
	const { engine, config } = makeEngine(t, { streamFn: async () => ({ async *[Symbol.asyncIterator]() {}, result: async () => ({ role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop" }) }) });
	supplierConfig(config);
	const agent = engine.getOrCreateSession("conv-fb-partial");
	fillTranscriptPastProgressFloor(agent);
	try {
		globalThis.__generateSummaryHook = async () => ({ ok: true, value: "已完成：前三批共 120 条重新对账；剩余：12 条待处理" });
		const brief = await engine.progressBrief(agent, "conv-fb-partial");
		assert.ok(!brief.includes("前三批共 120 条"), "the partial report is not shown");
		assert.ok(brief.includes("卡点：暂无"), "the fallback fills an absent 卡点 with 暂无 (field request 2026-10-10)");
		assert.ok(!brief.includes("卡点：无"));
	} finally {
		delete globalThis.__generateSummaryHook;
	}
});

// The instruction itself must forbid defaulting unknown fields to 无: absent
// information reads 暂未确认; only an execution record that clearly shows no
// obstacle may say 无. Also pinned: a model-said 暂未确认 passes through.
test("the progress instruction demands 暂未确认 over invented 无; a 暂未确认 brief passes through", async (t) => {
	const { engine, config } = makeEngine(t, { streamFn: async () => ({ async *[Symbol.asyncIterator]() {}, result: async () => ({ role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop" }) }) });
	supplierConfig(config);
	const agent = engine.getOrCreateSession("conv-instruction");
	fillTranscriptPastProgressFloor(agent);
	let instruction;
	try {
		globalThis.__generateSummaryHook = async (...args) => {
			instruction = args[5];
			return { ok: true, value: "已完成：12 条重新对账；剩余：12 条待下载；正在：逐条下载；卡点：暂未确认" };
		};
		const brief = await engine.progressBrief(agent, "conv-instruction");
		assert.ok(instruction, "the instruction reached the summarizer");
		assert.match(instruction, /暂未确认/);
		assert.match(instruction, /严禁在记录没有依据时推断成「无」/);
		assert.doesNotMatch(instruction, /没有对应信息就写/, "the old 「未知 or 无」 default is gone");
		assert.ok(brief.includes("卡点：暂未确认"), "a model-said 暂未确认 is kept verbatim");
	} finally {
		delete globalThis.__generateSummaryHook;
	}
});

// Ordinary English vocabulary must not trip the template guard (review H1).
test("a compliant brief carrying the English word 'Goal' is not rejected", async (t) => {
	const { engine, config } = makeEngine(t, { streamFn: async () => ({ async *[Symbol.asyncIterator]() {}, result: async () => ({ role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop" }) }) });
	supplierConfig(config);
	const agent = engine.getOrCreateSession("conv-goal-word");
	fillTranscriptPastProgressFloor(agent);
	try {
		globalThis.__generateSummaryHook = async () => ({ ok: true, value: "已完成：完成 Goal 分解并下载全部文件；剩余：数据入库；正在：核对入库条数；卡点：无" });
		const brief = await engine.progressBrief(agent, "conv-goal-word");
		assert.ok(brief.includes("Goal"), "ordinary English vocabulary passes");
		assert.ok(brief.includes("已完成：完成 Goal 分解并下载全部文件"));
	} finally {
		delete globalThis.__generateSummaryHook;
	}
});

test("progress brief below the 2k-token floor returns the deterministic fallback without a side call (review M2: the gate is now real)", async (t) => {
	let sideCalls = 0;
	const { engine, config } = makeEngine(t, {
		streamFn: async () => ({ async *[Symbol.asyncIterator]() {}, result: async () => ({ role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop" }) }),
		retrySleepFn: async () => {},
	});
	supplierConfig(config);
	const agent = engine.getOrCreateSession("conv-small");
	agent.state.messages.push({ role: "assistant", content: [{ type: "text", text: "刚开始执行" }] });
	// No stubbed token count: the faithful stub returns { tokens: 0 }, so this
	// genuinely tiny transcript is below the floor on the REAL CJK-aware count.
	const tokens = estimateTokensSafe(agent.state.messages);
	assert.ok(Number.isFinite(tokens) && tokens < 2_000, `fixture must REALLY sit below the floor (got ${tokens})`);
	globalThis.__generateSummaryHook = async () => { sideCalls += 1; return { ok: true, value: "已完成：x；剩余：y；正在：z；卡点：无" }; };
	try {
		const brief = await engine.progressBrief(agent, "conv-small");
		assert.equal(sideCalls, 0, "no side-channel call below the floor");
		assert.ok(brief.includes("任务仍在进行中"), "deterministic fallback shown");
	} finally {
		delete globalThis.__generateSummaryHook;
	}
});

// ── review M1: the deterministic fallback must not reuse the PREVIOUS task's
// progress for the CURRENT one ──

test("cross-task: a NEW user request with no fresh report never inherits the old task's numbers/无 (review M1)", async (t) => {
	const { engine, config } = makeEngine(t, { streamFn: async () => ({ async *[Symbol.asyncIterator]() {}, result: async () => ({ role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop" }) }) });
	supplierConfig(config);
	const agent = engine.getOrCreateSession("conv-m1-newtask");
	// Old task, fully reported in the canonical four-field shape.
	agent.state.messages.push({ role: "user", content: [{ type: "text", text: "统计 9 月全部渠道的对账异常" }] });
	agent.state.messages.push({ role: "assistant", content: [{ type: "text", text: "已完成：24 条全部对账；剩余：0 条；正在：生成汇总；卡点：无" }] });
	// NEW task — the anchor. Everything before it is off-limits as evidence.
	agent.state.messages.push({ role: "user", content: [{ type: "text", text: "把上周的掉单明细整理成表格发我" }] });
	agent.state.messages.push({ role: "assistant", content: [{ type: "text", text: "已开始读取上周掉单明细，整理表格结构中。" }] });
	// No hook: the model path fails, so the deterministic fallback decides.
	const brief = await engine.progressBrief(agent, "conv-m1-newtask");
	assert.ok(!brief.includes("24 条"), "the old task's numbers are not reused for the new task");
	assert.ok(!brief.includes("卡点：无"), "the old task's 无 is not reused either");
	assert.ok(brief.includes("已完成：暂未确认"), "unevidenced fields of the NEW task read 暂未确认");
	assert.ok(brief.includes("当前请求：把上周的掉单明细整理成表格发我"), "the head is the CURRENT request, not the old task");
});

test("cross-task: an old compaction goal never heads a NEW task's brief (review M1)", async (t) => {
	const { engine, config } = makeEngine(t, { streamFn: async () => ({ async *[Symbol.asyncIterator]() {}, result: async () => ({ role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop" }) }) });
	supplierConfig(config);
	const agent = engine.getOrCreateSession("conv-m1-goal");
	// The OLD task's curated compaction record survived at the head.
	agent.state.messages.push({ role: "compactionSummary", summary: "## Goal 跟踪处理 24 条工行数币掉单异常\n## Constraints & Preferences\n- 处理流程：获取对账文件", timestamp: Date.now() });
	agent.state.messages.push({ role: "assistant", content: [{ type: "text", text: "已完成：24 条全部对账；剩余：0 条；正在：生成汇总；卡点：无" }] });
	// A NEW substantial request — the brief must be headed by IT, not the old goal.
	agent.state.messages.push({ role: "user", content: [{ type: "text", text: "核对本周新增渠道的流水一致性" }] });
	agent.state.messages.push({ role: "assistant", content: [{ type: "text", text: "正在拉取本周流水数据。" }] });
	const brief = await engine.progressBrief(agent, "conv-m1-goal");
	assert.ok(!brief.includes("掉单异常") && !brief.includes("工行数币"), "the old task's curated goal is not mixed into the new task's brief");
	assert.ok(brief.includes("当前请求：核对本周新增渠道的流水一致性"), "the current request heads the brief, labeled as a request");
	assert.ok(!brief.includes("24 条"), "no old-task numbers");
});

test("ack anchor: 「继续」 after an old report — evidence does not cross the anchor; unknown beats a cross-task misreport (review M1)", async (t) => {
	const { engine, config } = makeEngine(t, { streamFn: async () => ({ async *[Symbol.asyncIterator]() {}, result: async () => ({ role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop" }) }) });
	supplierConfig(config);
	const agent = engine.getOrCreateSession("conv-m1-ack");
	agent.state.messages.push({ role: "user", content: [{ type: "text", text: "统计 9 月全部渠道的对账异常" }] });
	agent.state.messages.push({ role: "assistant", content: [{ type: "text", text: "已完成：24 条全部对账；剩余：0 条；正在：生成汇总；卡点：无" }] });
	// A bare ack is still the anchor: what came before it is not evidence for
	// what comes after — conservatively unknown rather than possibly cross-task.
	agent.state.messages.push({ role: "user", content: [{ type: "text", text: "继续" }] });
	agent.state.messages.push({ role: "assistant", content: [{ type: "text", text: "继续处理剩余批次。" }] });
	const brief = await engine.progressBrief(agent, "conv-m1-ack");
	assert.ok(!brief.includes("24 条") && !brief.includes("卡点：无"), "the pre-ack report is not reused");
	assert.ok(brief.includes("暂未确认"), "unknown is reported honestly");
	// The ack itself is never quoted as the task (field 2026-09-30); the head is
	// the latest SUBSTANTIAL request, labeled as a request.
	assert.ok(brief.includes("当前请求：统计 9 月全部渠道的对账异常"), "acks are skipped for the head");
	assert.ok(!brief.includes("任务：继续"), "the ack is never the task name");
});

test("compaction-summary head is still used when every substantial request was compacted away (任务 label kept)", async (t) => {
	const { engine, config } = makeEngine(t, { streamFn: async () => ({ async *[Symbol.asyncIterator]() {}, result: async () => ({ role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop" }) }) });
	supplierConfig(config);
	const agent = engine.getOrCreateSession("conv-m1-summary");
	agent.state.messages.push({ role: "compactionSummary", summary: "## Goal 跟踪处理 24 条工行数币掉单异常\n## Constraints & Preferences\n- 处理流程：获取对账文件", timestamp: Date.now() });
	// Only acks since the compaction — no substantial request survives, so the
	// curated record is the only honest task identity (heartbeatGoalOf design).
	agent.state.messages.push({ role: "user", content: [{ type: "text", text: "继续" }] });
	agent.state.messages.push({ role: "assistant", content: [{ type: "text", text: "继续处理中。" }] });
	const brief = await engine.progressBrief(agent, "conv-m1-summary");
	assert.ok(brief.includes("任务：跟踪处理 24 条工行数币掉单异常"), "the curated summary heads the brief, labeled 任务");
	assert.ok(!brief.includes("## Goal"), "the template heading itself is never echoed");
});

/** Explicit entry signal + release gate; always release/await sends in finally. */
function enteredGate() {
	let enter;
	let release;
	const entered = new Promise((resolve) => { enter = resolve; });
	const blocked = new Promise((resolve) => { release = resolve; });
	return { entered, blocked, enter, release };
}

// ── steer (field 2026-10-10): a long task blocked the strict per-conversation
//    queue, so the user's "取消任务" never reached the model ──

test("steerConversation enqueues an instruction for a LIVE agent", (t) => {
	const { engine } = makeEngine(t, { streamFn: async () => ({ async *[Symbol.asyncIterator]() {}, result: async () => ({ role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop" }) }) });
	const agent = engine.getOrCreateSession("conv-steer-live");
	// A live turn: the SDK's steer only makes sense mid-run.
	agent.state.isStreaming = true;
	assert.equal(engine.steerConversation("conv-steer-live", "取消任务").status, "accepted", "a live agent accepts the steer");
	assert.equal(agent.steered.length, 1, "the message reached the SDK steering queue");
	assert.equal(agent.steered[0].content, "取消任务");
	assert.equal(engine.isConversationStreaming("conv-steer-live"), true);
});

test("steerConversation refuses an idle conversation (nothing to interrupt)", (t) => {
	const { engine } = makeEngine(t, { streamFn: async () => ({ async *[Symbol.asyncIterator]() {}, result: async () => ({ role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop" }) }) });
	const agent = engine.getOrCreateSession("conv-steer-idle");
	agent.state.isStreaming = false;
	assert.equal(engine.steerConversation("conv-steer-idle", "取消").status, "idle", "idle → the caller must run it as an ordinary turn");
	assert.equal(agent.steered.length, 0, "nothing is queued on an idle agent");
	assert.equal(engine.isConversationStreaming("conv-steer-idle"), false);
	// An unknown conversation is also not steer-able.
	assert.equal(engine.steerConversation("conv-steer-unknown", "取消").status, "idle");
});

test("steerConversation enforces the task-owner boundary on non-local chats", (t) => {
	const { engine } = makeEngine(t, { streamFn: async () => ({ async *[Symbol.asyncIterator]() {}, result: async () => ({ role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop" }) }) });
	const agent = engine.getOrCreateSession("dt:steer-owner");
	agent.state.isStreaming = true;
	// No turn has run, so turnActor has no owner → a foreign sender must be refused.
	const foreign = { senderId: "someone-else", channel: "dingtalk", chatType: "single" };
	const refused = engine.steerConversation("dt:steer-owner", "取消任务", foreign);
	assert.equal(refused.status, "rejected", "a non-owner cannot steer another's live task");
	assert.match(refused.reason, /发起人|权限/, "the refusal explains why");
	assert.equal(agent.steered.length, 0, "nothing reaches the queue on refusal");
});

test("steerConversation accepts the TASK OWNER mid-turn and persists senderName (review L2 positive path)", async (t) => {
	const gate = enteredGate();
	const { engine, history } = makeEngine(t, { streamFn: async () => {
		// Signal actual provider entry, not an assumed event-loop scheduling tick.
		gate.enter();
		await gate.blocked;
		return { async *[Symbol.asyncIterator]() {}, result: async () => ({ role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop" }) };
	} });
	const actor = { senderId: "owner-1", senderName: "任务发起人", channel: "dingtalk", chatType: "single" };
	const agent = engine.getOrCreateSession("dt:owner-live");
	const sendPromise = engine.send(agent, "do a long task", { actor });
	try {
		await gate.entered;
		const steered = engine.steerConversation("dt:owner-live", "取消任务", actor);
		assert.equal(steered.status, "accepted", "the task owner may steer their own live task");
		assert.equal(agent.steered.length, 1, "the steer is queued");
		const persisted = history.listMessages("dt:owner-live").find((m) => m.content.startsWith("取消任务\n"));
		assert.equal(persisted?.role, "user");
		assert.equal(persisted?.content, "取消任务\n[已接收中途指令（任务发起人），待任务步骤边界处理]");
	} finally {
		gate.release();
		await sendPromise;
	}
});

test("classifyWorkerFollowUp: NEW routes away, CONT/ambiguous/failure fail safe to continuation", async (t) => {
	const { engine, config } = makeEngine(t, { streamFn: async () => ({ async *[Symbol.asyncIterator]() {}, result: async () => ({ role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop" }) }) });
	supplierConfig(config);
	const agent = engine.getOrCreateSession("worker:cls");
	const prev = globalThis.__generateSummaryHook;
	t.after(() => { globalThis.__generateSummaryHook = prev; });
	globalThis.__generateSummaryHook = async () => ({ ok: true, value: "NEW" });
	assert.equal(await engine.classifyWorkerFollowUp(agent, "查 SLS 日志", "帮我查平阳数币金额", "worker:cls"), "new-task");
	globalThis.__generateSummaryHook = async () => ({ ok: true, value: "CONT" });
	assert.equal(await engine.classifyWorkerFollowUp(agent, "查 SLS 日志", "改成前后各一天", "worker:cls"), "continuation");
	globalThis.__generateSummaryHook = async () => ({ ok: true, value: "我不确定" });
	assert.equal(await engine.classifyWorkerFollowUp(agent, "查 SLS 日志", "随便", "worker:cls"), "continuation", "ambiguous output fails safe");
	globalThis.__generateSummaryHook = async () => { throw new Error("relay down"); };
	assert.equal(await engine.classifyWorkerFollowUp(agent, "查 SLS 日志", "另一件事", "worker:cls"), "continuation", "a failed pass never spawns a duplicate worker");
});

test("worker steer checks current owner and source conversation and persists accepted input", async (t) => {
	const gate = enteredGate();
	const { engine, history } = makeEngine(t, { streamFn: async () => {
		gate.enter(); await gate.blocked;
		return { async *[Symbol.asyncIterator]() {}, result: async () => ({ role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop" }) };
	} });
	const actor = { senderId: "owner", channel: "scheduler", chatType: "single", memoryConversationId: "dt:source" };
	const agent = engine.getOrCreateSession("worker:steer-test");
	const running = engine.send(agent, "查日志", { actor });
	try {
		await gate.entered;
		assert.equal(engine.steerConversation("worker:steer-test", "改时间", { ...actor, senderId: "foreign" }).status, "rejected");
		assert.equal(engine.steerConversation("worker:steer-test", "改时间", { ...actor, memoryConversationId: "dt:other" }).status, "rejected");
		assert.equal(agent.steered.length, 0);
		assert.equal(engine.steerConversation("worker:steer-test", "按订单日期前后各一天查", actor).status, "accepted");
		assert.equal(agent.steered.length, 1);
		assert.ok(history.listMessages("worker:steer-test").some((m) => m.content.startsWith("按订单日期前后各一天查\n")));
	} finally { gate.release(); await running; }
});

for (const mode of ["provider failure", "empty output"]) {
	test(`undelivered steer preserves deterministic failure for persistent ${mode}, and never leaks into the next send`, async (t) => {
		const gate = enteredGate();
		let recovered = false;
		const { engine, config, history, delays } = makeEngine(t, { streamFn: async () => {
			gate.enter();
			await gate.blocked;
			if (!recovered && mode === "provider failure") throw new Error("Connection error.");
			return {
				async *[Symbol.asyncIterator]() {},
				result: async () => ({ role: "assistant", content: [{ type: "text", text: recovered ? "恢复成功" : "" }], stopReason: "stop" }),
			};
		} });
		supplierConfig(config);
		const conversationId = `conv-steer-${mode}`;
		const agent = engine.getOrCreateSession(conversationId);
		const sendPromise = engine.send(agent, "do a long task");
		let result;
		try {
			await gate.entered;
			assert.equal(engine.steerConversation(conversationId, "取消任务").status, "accepted");
			assert.equal(agent.steered.length, 1);
		} finally {
			gate.release();
			result = await sendPromise;
		}
		assert.equal(result.deterministic, true, "the warning must not turn failure into success");
		if (mode === "provider failure") {
			assert.match(result.reply, /没能完成你的请求.*Connection error\./);
			assert.equal(result.error, "Connection error.");
		} else {
			assert.match(result.reply, /模型服务连续多次未返回内容/);
			assert.equal(result.error, undefined);
		}
		assert.match(result.reply, /有中途指令尚未送达模型/);
		assert.equal(agent.runs, 1 + TRANSIENT_RETRIES + 1, "final summary is still attempted before deterministic fallback");
		assert.equal(delays.length, TRANSIENT_RETRIES);
		assert.equal(agent.hasQueuedMessages(), false, "terminal failure clears the steering queue");
		assert.equal(history.listMessages(conversationId).filter((m) => m.role === "assistant").at(-1)?.content, result.reply, "the complete failure and warning are persisted");

		recovered = true;
		const next = await engine.send(agent, "try again");
		assert.equal(next.reply, "恢复成功", "the next send has no stale delivery warning");
		assert.equal(next.deterministic, false);
		assert.equal(next.error, undefined);
		assert.equal(agent.hasQueuedMessages(), false);
	});
}

test("undelivered steer warning survives a tool-cap final-summary overwrite", async (t) => {
	const gate = enteredGate();
	let runs = 0;
	const { engine, config, history } = makeEngine(t, { streamFn: async () => {
		runs += 1;
		if (runs === 1) {
			gate.enter();
			await gate.blocked;
		}
		return {
			async *[Symbol.asyncIterator]() {},
			result: async () => ({ role: "assistant", content: [{ type: "text", text: runs === 1 ? "正在处理工具步骤" : "已保存结果，剩余任务未完成" }], stopReason: "stop" }),
			toolResults: runs === 1 ? [{ role: "toolResult", content: [{ type: "text", text: "saved" }] }] : [],
		};
	} });
	supplierConfig(config);
	config.update({ general: { maxToolSteps: 1 } });
	const agent = engine.getOrCreateSession("conv-steer-cap");
	const sendPromise = engine.send(agent, "do a long task");
	let result;
	try {
		await gate.entered;
		assert.equal(engine.steerConversation("conv-steer-cap", "先收尾").status, "accepted");
	} finally {
		gate.release();
		result = await sendPromise;
	}
	assert.equal(runs, 2, "the real tool-cap hook forces a final summary");
	// The cap reply now LEADS with the cause notice (field 2026-11-08: a bare
	// summary left the user with no idea why the run stopped) — the invariant is
	// containment: the summary AND the steer warning both survive.
	assert.match(result.reply, /已保存结果，剩余任务未完成/);
	assert.match(result.reply, /工具调用已达上限（1 步）/, "the cause notice must be present");
	assert.doesNotMatch(result.reply, /正在处理工具步骤/, "summary replaces the initial narration");
	assert.match(result.reply, /有中途指令尚未送达模型/);
	assert.equal(result.deterministic, false, "the summary remains a model outcome");
	assert.equal(agent.hasQueuedMessages(), false);
	assert.equal(history.listMessages("conv-steer-cap").filter((m) => m.role === "assistant").at(-1)?.content, result.reply);
});

test("abortSession clears queued steering immediately", (t) => {
	const { engine } = makeEngine(t);
	const agent = engine.getOrCreateSession("conv-steer-clear-abort");
	agent.state.isStreaming = true;
	assert.equal(engine.steerConversation("conv-steer-clear-abort", "取消任务").status, "accepted");
	assert.equal(agent.hasQueuedMessages(), true);
	assert.equal(engine.abortSession("conv-steer-clear-abort"), true);
	assert.equal(agent.hasQueuedMessages(), false, "abort clears even before send's finally");
});

test("retryWaits accepts steering while not streaming, then /stop clears it and rejects more", async (t) => {
	const gate = enteredGate();
	let sleeps = 0;
	const { engine, config } = makeEngine(t, {
		streamFn: async () => { throw new Error("Connection error."); },
		retrySleepFn: async () => {
			sleeps += 1;
			gate.enter();
			await gate.blocked;
		},
	});
	supplierConfig(config);
	const agent = engine.getOrCreateSession("conv-steer-retry-stop");
	const sendPromise = engine.send(agent, "do a long task");
	let result;
	try {
		await gate.entered;
		assert.equal(agent.state.isStreaming, false, "the SDK run is over during backoff");
		assert.equal(engine.isConversationStreaming("conv-steer-retry-stop"), true, "retryWaits is a live turn");
		assert.equal(engine.steerConversation("conv-steer-retry-stop", "取消任务").status, "accepted");
		assert.equal(agent.hasQueuedMessages(), true);
		assert.equal(engine.abortSession("conv-steer-retry-stop"), true);
		assert.equal(agent.hasQueuedMessages(), false, "/stop clears the queued steer immediately");
		const refused = engine.steerConversation("conv-steer-retry-stop", "继续");
		assert.equal(refused.status, "rejected");
		assert.match(refused.reason, /中断/);
		assert.equal(agent.hasQueuedMessages(), false);
	} finally {
		gate.release();
		result = await sendPromise;
	}
	assert.equal(sleeps, 1);
	assert.equal(agent.runs, 2, "stop prevents a retry; only final summary remains");
	assert.equal(result.deterministic, true);
	assert.doesNotMatch(result.reply, /有中途指令尚未送达模型/, "explicit stop already cleared the queue");
	assert.equal(engine.isConversationStreaming("conv-steer-retry-stop"), false);
});

test("steerConversation rejects when the turn is already aborting (review L2)", (t) => {
	const { engine } = makeEngine(t, { streamFn: async () => ({ async *[Symbol.asyncIterator]() {}, result: async () => ({ role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop" }) }) });
	const agent = engine.getOrCreateSession("conv-steer-aborting");
	agent.state.isStreaming = true;
	agent.signal = { aborted: true }; // a torn-down / aborting run
	const r = engine.steerConversation("conv-steer-aborting", "取消");
	assert.equal(r.status, "rejected", "an aborting turn must not take new steering");
	assert.match(r.reason, /中断/, "the refusal points at the in-progress abort");
	assert.equal(agent.steered.length, 0);
});

// ── degenerate-reply guard (field 2026-10-16: 乱码「我完成. ## 11:30。5. …」直推进群) ──

const GARBAGE = "我完成.\n\n## 11:30。5.\n16 0.0 11:2.0 11 .\n\n8. 11 1\n.0 1. 1 1 1 1 1 1\n1 .\n.\n.\n. .\n\n. .\n . . .";

test("isDegenerateReplyText flags the field garbage; passes short/Chinese/English replies", () => {
	assert.equal(isDegenerateReplyText(GARBAGE), true, "the exact field sample is degenerate (3 CJK chars in 88)");
	assert.equal(isDegenerateReplyText("好的"), false, "short legit reply");
	assert.equal(isDegenerateReplyText("验证码已填入，登录成功；日终对账共核对 128 条，发现 3 条异常，清单如下，请查收。"), false, "real Chinese report");
	assert.equal(isDegenerateReplyText("Done. All 24 records were processed with zero errors today."), false, "English text has letter runs");
	assert.equal(isDegenerateReplyText('run_command command="ls -la /var/log/"'), false, "tool-card captions pass");
	assert.equal(isDegenerateReplyText("はい、かしこまりました。ただいまから対応いたしますので、しばらくおまちくださいませ。"), false, "kana counts as real script (review P2-1)");
	assert.equal(isDegenerateReplyText(""), false, "empty is handled elsewhere");
});

test("fragment-soup reply is replaced by the honest deterministic fallback; history never keeps the garbage", async (t) => {
	let runs = 0;
	const { engine, config, history } = makeEngine(t, { streamFn: async () => {
		runs += 1;
		return {
			async *[Symbol.asyncIterator]() { /* no events */ },
			result: async () => ({ role: "assistant", content: [{ type: "text", text: GARBAGE }], stopReason: "stop" }),
		};
	} });
	supplierConfig(config);
	const captured = [];
	engine.setTelemetryStore({ recordTurn: (r) => captured.push(r), recordTool: () => {} });
	const agent = engine.getOrCreateSession("conv-garbage");
	const result = await engine.send(agent, "hi");
	assert.equal(runs, 2, "turn reply + exactly ONE final-summary rescue attempt");
	assert.ok(result.reply.startsWith("⚠️"), "user sees the fallback, never the garbage");
	assert.match(result.reply, /没有得到模型回复/);
	assert.equal(result.deterministic, true, "chain runners pause on this flag");
	const assistantRows = history.listMessages("conv-garbage").filter((m) => m.role === "assistant");
	assert.ok(assistantRows.length >= 1 && assistantRows.at(-1).content.startsWith("⚠️"), "history persists the fallback — future turns never rehydrate the garbage");
	assert.equal(captured.at(-1).status, "degenerate_reply", "telemetry makes the degeneration visible");
});

test("legit Chinese reply passes the gate untouched", async (t) => {
	const { engine, config } = makeEngine(t, { streamFn: async () => ({
		async *[Symbol.asyncIterator]() { /* no events */ },
		result: async () => ({ role: "assistant", content: [{ type: "text", text: "验证码已填入，登录成功；日终对账共核对 128 条，发现 3 条异常，清单如下，请查收。" }], stopReason: "stop" }),
	}) });
	supplierConfig(config);
	const agent = engine.getOrCreateSession("conv-legit");
	const result = await engine.send(agent, "hi");
	assert.match(result.reply, /登录成功/);
	assert.equal(result.deterministic, false);
});

test("consecutive length-truncated empty runs: compact before the first retry, give up at the 3rd stall", async (t) => {
	let runs = 0;
	const warns = [];
	const origWarn = console.warn;
	console.warn = (...a) => { warns.push(a.join(" ")); };
	try {
		const { engine, config, delays } = makeEngine(t, { streamFn: async () => {
			runs += 1;
			// The field shape: thinking-only output truncated by the limit, zero visible text.
			return {
				async *[Symbol.asyncIterator]() { /* no events */ },
				result: async () => ({ role: "assistant", content: [{ type: "thinking", thinking: "……" }], stopReason: runs <= 3 ? "length" : "stop" }),
			};
		} });
		supplierConfig(config);
		const agent = engine.getOrCreateSession("conv-length-empty");
		const result = await engine.send(agent, "hi");
		assert.equal(runs, LENGTH_EMPTY_GIVE_UP + 1, "3 stalled attempts + the final-summary ask (NOT the full 10-retry ladder)");
		assert.deepEqual(delays, [1000, 2000], "two compaction-backed retries, then the give-up");
		assert.ok(warns.some((w) => w.includes("compacting before retry")), "the FIRST length stall compacts before retrying");
		assert.ok(warns.some((w) => w.includes("consecutive length-truncated")), "the 3rd stall ends the turn instead of scraping for fragments");
		assert.equal(result.deterministic, true, "ends honestly, not with fragment output");
	} finally {
		console.warn = origWarn;
	}
});

// F1 (field 2026-11-10): a 200k-token worker "compacted" three times yet measured
// ~199k→210k — the retained recent tail was itself over budget. The old recovery
// returned true on compacted=true WITHOUT verifying the fit, so the guaranteed
// truncate never ran and every retry re-hit the same 204800 wall. Recovery must
// only count when the transcript lands under the budget line; otherwise it falls
// through to the outright truncation that CAN get under it.
test("F1: a compaction that reports success but cannot get under budget falls through to outright truncation", async (t) => {
	const warns = [];
	const origWarn = console.warn;
	const origLog = console.log;
	console.warn = (...a) => { warns.push(a.join(" ")); };
	console.log = (...a) => { warns.push(a.join(" ")); };
	try {
		const { engine, config } = makeEngine(t, {
			streamFn: async () => { throw new Error("F1 recovery must not call the model"); },
		});
		supplierConfig(config);
		const agent = engine.getOrCreateSession("conv-f1-fit");
		// window 64000, no output reservation → usable 64000, budget 64000-16384=47616,
		// truncate target usable/2=32000 (well under the budget, as in production).
		agent.state.model = { ...agent.state.model, contextWindow: 64000, maxTokens: undefined };
		const block = "对账明细、页面 DOM 与日志输出内容。".repeat(14); // ~224 CJK chars ≈ 224 tokens
		for (let i = 0; i < 150; i++) {
			agent.state.messages.push({ role: "user", content: `第 ${i} 步 ${block}` });
			agent.state.messages.push({ role: "assistant", content: [{ type: "text", text: `结果 ${i} ${block}` }] });
		}
		const before = estimateTokensSafe(agent.state.messages);
		assert.ok(before > 47616, `fixture must really exceed the budget (got ${before})`);

		// Simulate the field failure realistically: compaction SHRINKS the transcript
		// (the real maybeCompact no_reduction guard rejects a zero-shrink pass) but the
		// retained tail is still over the budget line.
		const beforeCompact = agent.state.messages.length;
		engine.compactWithLife = async () => {
			agent.state.messages = agent.state.messages.slice(1); // drop just the oldest
			return { compacted: true };
		};

		const recovered = await engine.recoverFromContextOverflow(agent);
		const after = estimateTokensSafe(agent.state.messages);
		assert.ok(agent.state.messages.length < beforeCompact, "the compaction pass really shrank the transcript");
		assert.equal(recovered, true, "truncation still recovers the turn");
		assert.ok(after < before, "the transcript must actually shrink");
		assert.ok(after < 47616, `outright truncation must get under the budget line (got ${after})`);
		assert.ok(warns.some((w) => w.includes("still over budget")), "the failed-fit compaction is logged, not silently accepted");
		assert.ok(warns.some((w) => w.includes("dropped") && w.includes("older messages")), "the hard truncation path ran");
	} finally {
		console.warn = origWarn;
		console.log = origLog;
	}
});

// P3-1 follow-up: when the transcript is already minimal (truncateToFit has nothing
// it can drop) and still over budget, recovery must fail HONESTLY rather than claim
// success and let the next request 400 against the same wall.
test("F1b: fit failure with nothing left to truncate returns false, not a fake recovery", async (t) => {
	const { engine, config } = makeEngine(t, {
		streamFn: async () => { throw new Error("F1b recovery must not call the model"); },
	});
	supplierConfig(config);
	const agent = engine.getOrCreateSession("conv-f1-null");
	// window 64000 → budget 47616. A single enormous user message leaves <=2
	// non-system messages, so truncateToFit returns null (nothing splittable).
	agent.state.model = { ...agent.state.model, contextWindow: 64000, maxTokens: undefined };
	agent.state.messages = [{ role: "user", content: "字".repeat(60000) }];
	assert.ok(estimateTokensSafe(agent.state.messages) > 47616, "fixture must really exceed the budget");
	// Reports compaction success without shrinking — fit gate must reject it, then
	// truncation must report there is nothing left to drop.
	engine.compactWithLife = async () => ({ compacted: true });
	const recovered = await engine.recoverFromContextOverflow(agent);
	assert.equal(recovered, false, "no fake recovery when the transcript cannot be made to fit");
});

test("a large system prompt leaves a smaller history budget for completed tool exchanges", async (t) => {
	const { engine, config } = makeEngine(t);
	supplierConfig(config);
	const agent = engine.getOrCreateSession("system-budget");
	agent.state.model = { ...agent.state.model, contextWindow: 131072, maxTokens: 32768 };
	const system = { role: "system", content: "甲".repeat(71000) };
	const task = { role: "user", content: "keep this task" };
	const history = [system, task];
	for (let i = 0; i < 24; i++) {
		history.push({ role: "assistant", content: [{ type: "text", text: "乙".repeat(600) }, { type: "toolCall", id: String(i), name: "read", arguments: {} }] });
		history.push({ role: "toolResult", toolCallId: String(i), content: [{ type: "text", text: "ok" }] });
	}
	agent.state.messages = history.slice();
	const loop = agent.createLoopConfig();
	const next = { toolResults: history.slice(-1), context: { messages: history.slice() } };
	assert.ok(estimateTokensSafe(history) >= 81920);
	assert.equal(await loop.finishTurn(next), undefined);
	const kept = next.context.messages;
	assert.ok(estimateTokensSafe(kept) < 81920);
	assert.equal(kept[0], system);
	assert.ok(kept.includes(task));
	assert.deepEqual(kept.slice(-2), history.slice(-2));
	assert.ok(kept.length < history.length);
});

test("summary telemetry distinguishes budget stops, step caps and empty model output", (t) => {
	const { engine } = makeEngine(t);
	const rows = [];
	engine.setTelemetryStore({ recordTurn: row => rows.push(row) });
	for (const [capHit, contextBudgetHit] of [[false, true], [true, false], [false, false]]) {
		engine.recordTurnTelemetry({ conversationId: "synthetic", turnId: "test-turn", startedAt: Date.now(),
			reply: "summary", askedForSummary: true, capHit, contextBudgetHit, retries: 0, deterministic: false, correction: false });
	}
	assert.deepEqual(rows.map(r => [r.status, r.emptyReply, r.replyLen]), [
		["context_budget", false, 7], ["step_cap", false, 7], ["empty_reply", false, 7],
	]);
});

for (const accept of [true, false]) {
	test(`provider rejects a locally fitting summary: bounded tighter continuation (accept=${accept})`, async (t) => {
		const { engine, config } = makeEngine(t);
		supplierConfig(config);
		const agent = engine.getOrCreateSession("provider-overflow");
		agent.state.model = { ...agent.state.model, contextWindow: 64000, maxTokens: 8000 };
		const overflow = "400: This model's maximum context length is 64000 tokens";
		const estimates = [];
		let prompts = 0;
		const anchor = { role: "user", content: "finish the synthetic task" };
		const call = { role: "assistant", content: [{ type: "toolCall", id: "once", name: "fixture", arguments: {} }] };
		const capture = () => {
			assert.equal(agent.state.messages[0], anchor);
			assert.ok(agent.state.messages.includes(call));
			assert.equal(agent.state.messages.at(-1).toolCallId, "once");
			estimates.push(estimateTokensSafe(agent.state.messages));
			agent.state.errorMessage = overflow;
			agent.state.messages.push({ role: "assistant", content: [], stopReason: "error" });
		};
		agent.prompt = async () => {
			prompts++;
			agent.state.messages = [anchor, call, { role: "toolResult", toolCallId: "once", content: [{ type: "text", text: "始" + "甲".repeat(18000) + "终" }] }];
			capture();
		};
		agent.continue = async () => {
			assert.match(agent.state.messages.at(-1).content[0].text, /^始[\s\S]*终$/);
			capture();
			if (accept && estimates.length === 3) {
				agent.state.errorMessage = undefined;
				agent.state.messages.splice(-1, 1, { role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" });
			}
		};
		await engine.promptWithRetry(agent, undefined, "provider-overflow", "task");
		assert.equal(prompts, 1);
		assert.equal(estimates.length, 3);
		assert.ok(estimates[2] < estimates[1] && estimates[1] < estimates[0]);
		assert.equal(agent.state.errorMessage, accept ? undefined : overflow);
	});
}

test("request preflight keeps the newest browser images within the Base64 allowance", async (t) => {
	let sent;
	const { engine, config } = makeEngine(t, { streamFn: async (_model, context) => {
		sent = context.messages;
		return { result: async () => ({ role: "assistant", content: [], stopReason: "stop" }) };
	} });
	supplierConfig(config);
	const agent = engine.getOrCreateSession("browser-byte-preflight");
	const frame = { type: "image", data: "A".repeat(500_000), mimeType: "image/jpeg" };
	const inbound = { role: "user", content: [frame] };
	const messages = [inbound, ...Array.from({ length: 4 }, (_, i) => ({
		role: "toolResult", toolName: "browser_screenshot", toolCallId: String(i),
		content: [{ type: "text", text: `frame ${i}` }, frame],
	}))];
	await engine.rawStreamFn(agent.state.model, { messages }, {});
	assert.notEqual(sent, messages, "the request uses a separate projection");
	assert.equal(sent[0], inbound);
	assert.equal(sent[1].toolCallId, "0");
	assert.equal(sent[1].content[0].text, "frame 0");
	assert.equal(sent[1].content[1].type, "text");
	assert.deepEqual(sent.slice(2), messages.slice(2));
	assert.equal(messages[1].content[1], frame, "history retains the original image");
});

const BODY_413 = '413: {"message":"Request body is too large","code":"FST_ERR_CTP_BODY_TOO_LARGE"}';

for (const [layout, sizes, limit, expected] of [
	["one latest image", [1_200_000], 100_000, [1_200_000, 0]],
	["keep a smaller recent image", [1_200_000, 80_000], 100_000, [1_280_000, 80_000]],
	["second 413 shrinks the remaining image", [1_200_000, 240_000], 100_000, [1_440_000, 240_000, 0]],
]) {
	test(`HTTP 413 recovery with ${layout}`, async (t) => {
		const { engine, config, delays } = makeEngine(t);
		supplierConfig(config);
		const agent = engine.getOrCreateSession("body-413");
		agent.state.model = { ...agent.state.model, contextWindow: 200_000, maxTokens: 0 };
		const user = { role: "user", content: "检查画面" };
		agent.state.messages = [user, ...sizes.flatMap((size, i) => [
			{ role: "assistant", content: [{ type: "toolCall", id: `shot-${i}`, name: "browser_screenshot", arguments: {} }] },
			{ role: "toolResult", toolCallId: `shot-${i}`, content: [
				{ type: "text", text: "frame" }, { type: "image", data: "A".repeat(size), mimeType: "image/jpeg" },
			] },
		])];
		assert.ok(estimateTokensSafe(agent.state.messages) < 100_000);
		const sent = [];
		let prompts = 0;
		const send = () => {
			assert.equal(agent.state.messages[0], user);
			assert.equal(agent.state.messages.at(-1).toolCallId, `shot-${sizes.length - 1}`);
			const payload = JSON.stringify(agent.state.messages);
			sent.push([...payload.matchAll(/"data":"(A+)"/g)].reduce((n, m) => n + m[1].length, 0));
			const tooLarge = Buffer.byteLength(payload) > limit;
			agent.state.errorMessage = tooLarge ? BODY_413 : undefined;
			agent.state.messages.push({ role: "assistant", stopReason: tooLarge ? "error" : "stop", content: tooLarge ? [] : [{ type: "text", text: "done" }] });
		};
		agent.prompt = async () => { prompts++; send(); };
		agent.continue = async () => { send(); };
		engine.compactWithLife = async () => assert.fail("413 recovery should shrink the image without asking for a model summary");
		await engine.promptWithRetry(agent, undefined, "body-413", "task");
		assert.equal(prompts, 1);
		assert.deepEqual(sent, expected);
		assert.deepEqual(delays, []);
		assert.equal(agent.state.errorMessage, undefined);
	});
}

test("a thrown 413 resumes the committed input without replaying its attachment", async (t) => {
	const { engine, config } = makeEngine(t);
	supplierConfig(config);
	const agent = engine.getOrCreateSession("body-413-throw");
	agent.state.model = { ...agent.state.model, input: ["text", "image"] };
	let prompts = 0;
	agent.prompt = async (message, images) => {
		prompts++;
		agent.state.messages.push({ role: "user", content: [{ type: "text", text: message }, ...images] });
		throw Object.assign(new Error("gateway rejected input"), { status: 413 });
	};
	agent.continue = async () => {
		const { content } = agent.state.messages.at(-1);
		assert.equal(content[0].text, "inspect");
		assert.equal(content.filter(p => p.type === "image").length, 0);
	};
	assert.equal(await engine.promptWithRetry(agent, undefined, "body-413-throw", "inspect", [{ data: "A".repeat(800_000), mimeType: "image/jpeg" }]), 1);
	assert.equal(prompts, 1);
});

test("after a 413 shrink, a transient failure rides the existing backoff ladder instead of ending the turn", async (t) => {
	const { engine, config, delays } = makeEngine(t);
	supplierConfig(config);
	const agent = engine.getOrCreateSession("body-413-transient");
	agent.state.model = { ...agent.state.model, contextWindow: 200_000, maxTokens: 0 };
	agent.state.messages = [
		{ role: "user", content: "检查画面" },
		{ role: "assistant", content: [{ type: "toolCall", id: "shot", name: "browser_screenshot", arguments: {} }] },
		{ role: "toolResult", toolCallId: "shot", content: [{ type: "text", text: "frame" }, { type: "image", data: "A".repeat(1_200_000), mimeType: "image/jpeg" }] },
	];
	let continues = 0;
	agent.prompt = async () => {
		agent.state.errorMessage = BODY_413;
		agent.state.messages.push({ role: "assistant", content: [], stopReason: "error" });
	};
	agent.continue = async () => {
		continues += 1;
		if (continues === 1) {
			// The shrunken retry hits a transient gateway blip, not another 413.
			agent.state.errorMessage = "Connection error.";
			agent.state.messages.push({ role: "assistant", content: [], stopReason: "error" });
		} else {
			agent.state.errorMessage = undefined;
			agent.state.messages.push({ role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" });
		}
	};
	await engine.promptWithRetry(agent, undefined, "body-413-transient", "task");
	assert.equal(continues, 2);
	const imagesLeft = agent.state.messages.reduce((n, m) => n + (Array.isArray(m.content) ? m.content.filter((p) => p.type === "image").length : 0), 0);
	assert.equal(imagesLeft, 0, "the shrink happened before the transient failure");
	assert.deepEqual(delays, [2000], "the post-shrink transient failure rides the existing backoff ladder");
	assert.equal(agent.state.errorMessage, undefined);
});

test("an unchanged text-only 413 stops without a transient retry and is diagnosed as a body limit", async (t) => {
	const { engine, config, delays } = makeEngine(t);
	supplierConfig(config);
	const agent = engine.getOrCreateSession("body-413-still-too-large");
	agent.prompt = async () => {
		agent.state.messages.push({ role: "user", content: "text only" });
		agent.state.errorMessage = BODY_413;
	};
	agent.continue = async () => assert.fail("the unchanged body must not be replayed");
	await assert.rejects(() => engine.promptWithRetry(agent, undefined, "body-413-still-too-large", "task"), /HTTP 413/);
	assert.deepEqual(delays, []);
	assert.match(engine.deterministicFailure("HTTP 413"), /中转拒绝了过大的请求体/);
});

test("mid-turn recovery fits one oversized tool response and preserves its call and task", async (t) => {
	const { engine, config } = makeEngine(t);
	supplierConfig(config);
	const agent = engine.getOrCreateSession("tool-response-fit");
	agent.state.model = { ...agent.state.model, contextWindow: 64000, maxTokens: 0 };
	const user = { role: "user", content: "保留任务" };
	const call = { role: "assistant", content: [{ type: "toolCall", id: "call-one", name: "read", arguments: {} }] };
	agent.state.messages = [user, call, { role: "toolResult", toolCallId: "call-one", content: [{ type: "text", text: "BEGIN" + "字".repeat(70000) + "END" }] }];
	engine.compactWithLife = async () => ({ compacted: false, skipReason: "nothing_to_cut" });
	const loop = agent.createLoopConfig();
	const turn = { toolResults: [agent.state.messages[2]], context: { messages: agent.state.messages.slice() } };
	assert.ok(estimateTokensSafe(turn.context.messages) >= 47616);
	assert.equal(await loop.finishTurn(turn), undefined);
	assert.ok(estimateTokensSafe(turn.context.messages) < 47616);
	assert.deepEqual(turn.context.messages.slice(0, 2), [user, call]);
	assert.equal(turn.context.messages[2].toolCallId, "call-one");
	assert.match(turn.context.messages[2].content[0].text, /^BEGIN[\s\S]*省略[\s\S]*END$/);
});

// F2 (field 2026-11-10): the same give-up must read as a CONTEXT-LENGTH problem,
// not a model-service outage. There is no thrown error to classify, so the engine
// records a synthetic overflow cause; the user gets /new guidance instead of the
// misleading service-outage line (the service was healthy — the worker transcript
// had crossed qwen's 204800 hard limit).
test("F2: repeated length-truncated empty runs surface context-overflow guidance, not a service-outage line", async (t) => {
	let runs = 0;
	const { engine, config } = makeEngine(t, {
		streamFn: async () => {
			runs += 1;
			return {
				async *[Symbol.asyncIterator]() { /* no events */ },
				result: async () => ({ role: "assistant", content: [{ type: "thinking", thinking: "……" }], stopReason: runs <= LENGTH_EMPTY_GIVE_UP ? "length" : "stop" }),
			};
		},
	});
	supplierConfig(config);
	const agent = engine.getOrCreateSession("conv-length-classify");
	const result = await engine.send(agent, "hi");
	assert.equal(result.deterministic, true);
	assert.match(result.reply, /超出了模型能一次处理的长度上限/, "must use the context-overflow deterministic template");
	assert.match(result.reply, /\/new/, "must point at the /new remedy");
	assert.doesNotMatch(result.reply, /模型服务连续多次未返回内容/, "must not misreport a length stall as a service outage");
});

// PRE-TURN BUDGET GATE (field 2026-11-10 night): a follow-up injected into a
// day-long browser-automation worker started its turn on a ~200k-token
// transcript and burned 61 minutes against the 204800 wall. Context management
// is a structural guarantee: the turn must shrink BEFORE the first request.
test("pre-turn budget gate shrinks an over-budget transcript before the first request", async (t) => {
	const { engine, config } = makeEngine(t, { streamFn: async () => ({
		async *[Symbol.asyncIterator]() {},
		result: async () => ({ role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" }),
	}) });
	supplierConfig(config);
	const agent = engine.getOrCreateSession("conv-pregate");
	// window 64000 → budget 47616; the fixture must exceed it.
	agent.state.model = { ...agent.state.model, contextWindow: 64000, maxTokens: undefined };
	const block = "对账明细、页面 DOM 与日志输出内容。".repeat(14);
	for (let i = 0; i < 150; i++) {
		agent.state.messages.push({ role: "user", content: `第 ${i} 步 ${block}` });
		agent.state.messages.push({ role: "assistant", content: [{ type: "text", text: `结果 ${i} ${block}` }] });
	}
	const overBudget = estimateTokensSafe(agent.state.messages);
	assert.ok(overBudget > 47616, `fixture must really exceed the budget (got ${overBudget})`);
	// Spy on the recovery: the gate must call it ONCE, BEFORE the first request,
	// with the over-budget transcript in view.
	const recoverCalls = [];
	const origRecover = engine.recoverFromContextOverflow.bind(engine);
	engine.recoverFromContextOverflow = async (a) => {
		recoverCalls.push(estimateTokensSafe(a.state.messages));
		return origRecover(a);
	};
	const result = await engine.send(agent, "继续核对");
	assert.equal(result.deterministic, false, "the turn completes normally after the shrink");
	assert.equal(recoverCalls.length, 1, `the gate fired exactly once, pre-turn (got ${recoverCalls.length}: ${recoverCalls.map(n=>Math.round(n)).join(",")})`);
	assert.ok(recoverCalls[0] > 47616, "the gate saw the over-budget transcript");
	assert.ok(estimateTokensSafe(agent.state.messages) < overBudget, "the transcript actually shrank");
	// And the turn itself executed: the stub replaces messages on prompt, so
	// prove the turn ran by the non-deterministic reply.
	assert.match(result.reply, /done/);
});

// Chat progress pump feed (field 2026-11-10): busyConversations() used to ask
// ONLY the retired durable runtime, so under the default legacy kernel it
// returned [] forever and the pump logged busy=0 while a chat task ran for 13
// minutes — the pump has never fired since v0.2.192 (field note 2026-11-06).
// The feed must derive from the same live signals isConversationStreaming
// trusts: SDK isStreaming during prompt() and the retryWaits backoff set.
test("busyConversations sees legacy streaming and retry-wait sessions, clears when idle", async (t) => {
	const { engine, config } = makeEngine(t, { streamFn: async () => ({
		async *[Symbol.asyncIterator]() {},
		result: async () => ({ role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop" }),
	}) });
	supplierConfig(config);
	const a = engine.getOrCreateSession("conv-busy-streaming");
	const _b = engine.getOrCreateSession("conv-busy-backoff");
	assert.deepEqual(engine.busyConversations(), [], "idle sessions are not busy");
	// The SDK sets isStreaming for the whole prompt() duration (agent.js:351).
	a.state.isStreaming = true;
	// Mid-backoff turns are alive too (isConversationStreaming trusts retryWaits).
	engine.retryWaits.add("conv-busy-backoff");
	const busy = engine.busyConversations().map((x) => x.conversationId).sort();
	assert.deepEqual(busy, ["conv-busy-backoff", "conv-busy-streaming"], "both liveness signals feed the pump");
	a.state.isStreaming = false;
	engine.retryWaits.delete("conv-busy-backoff");
	assert.deepEqual(engine.busyConversations(), [], "the feed clears as soon as work ends");
});

// Hermes iteration_budget port (2026-11-06): maxToolSteps caps ONE turn; a model
// that keeps finishing and restarting turns runs unbounded. The RESET contract is
// what keeps the cap per-user-turn instead of per-process — a stale entry would
// abort the NEXT turn immediately. Pinned at the state level with a real tool
// result so finishTurn actually runs.
test("cumulative budget accumulates per tool step and resets with each user turn", async (t) => {
	let runs = 0;
	const { engine, config } = makeEngine(t, { streamFn: async () => {
		runs += 1;
		return {
			async *[Symbol.asyncIterator]() {},
			result: async () => ({ role: "assistant", content: [{ type: "text", text: `ok${runs}` }], stopReason: "stop" }),
			// A tool result is required for finishTurn to count a step.
			toolResults: [{ role: "toolResult", content: [{ type: "text", text: `r${runs}` }] }],
		};
	} });
	supplierConfig(config);
	config.update({ general: { maxToolSteps: 100, maxIterationsPerTurn: 50 } });
	const agent = engine.getOrCreateSession("conv-budget-state");
	const map = engine.conversationIterations;
	await engine.send(agent, "first turn");
	assert.equal(map.size, 0, "the counter must be cleared when the user turn ends (otherwise the next turn aborts instantly)");
	await engine.send(agent, "second turn");
	assert.equal(map.size, 0, "and again on the second message");
});

test("maxToolSteps=0 never trips the cap on a normal single-turn run", async (t) => {
	// The 0=unlimited branch (`if (max <= 0) return`) lives in the pi-session
	// loop's finishTurn hook; with the shipped default (0), no run may end with
	// a cap-stop notice — the ops task that typed a 19-digit id key-by-key died
	// on the old 20-step cap (field 2026-11-08).
	let runs = 0;
	const { engine, config } = makeEngine(t, { streamFn: async () => {
		runs += 1;
		return {
			async *[Symbol.asyncIterator]() {},
			result: async () => ({ role: "assistant", content: [{ type: "text", text: `step answer ${runs}` }], stopReason: "stop" }),
		};
	} });
	supplierConfig(config);
	config.update({ general: { maxToolSteps: 0 } });
	const agent = engine.getOrCreateSession("conv-cap-unlimited");
	const result = await engine.send(agent, "do a task");
	assert.doesNotMatch(result.reply, /工具调用已达上限/, "unlimited steps must not produce a cap notice");
	assert.match(result.reply, /step answer/, "the normal reply path is untouched");
});

test("the shipped default is unlimited (maxToolSteps=0)", () => {
	assert.equal(DEFAULTS.general.maxToolSteps, 0, "defaults must not carry the old 99/20 caps");
});

test("a tool-cap stop explains WHY and how to continue (formatCapHitReply)", async (t) => {
	// Field 2026-11-08: the old `capSummary || notice` short-circuit dropped the
	// cause whenever a summary existed — the user got a bare task summary with
	// no idea the run was stopped or that 「继续」 resumes it.
	let runs = 0;
	const { engine, config } = makeEngine(t, { streamFn: async () => {
		runs += 1;
		return {
			async *[Symbol.asyncIterator]() {},
			result: async () => ({ role: "assistant", content: [{ type: "text", text: `working ${runs}` }], stopReason: "stop" }),
			toolResults: [{ role: "toolResult", content: [{ type: "text", text: `r${runs}` }] }],
		};
	} });
	supplierConfig(config);
	config.update({ general: { maxToolSteps: 1 } });
	const agent = engine.getOrCreateSession("conv-cap-explain");
	const result = await engine.send(agent, "do a long task");
	assert.match(result.reply, /本轮工具调用已达上限（1 步）/, "the cause must be present");
	assert.match(result.reply, /回复「继续」/, "and the resume hint");
});

test("worker sessions get a task-boundary brief (field 2026-11-08: cross-task answer mixup)", async () => {
	// The reconciliation worker answered 「那日志到底查到没有」 with the
	// reconciliation report: withConversationContext SKIPPED worker: ids, so the
	// worker saw no task list and could not tell the user's question apart from
	// its own task. The brief must exist, be routed, and carry the boundary rule.
	const { readFileSync } = await import("node:fs");
	const src = readFileSync(join(root, "src/engine/engine.ts"), "utf8");
	assert.match(src, /if \(conversationId\.startsWith\("worker:"\)\) return this\.withWorkerTaskBrief/, "worker: ids must route to the task brief");
	assert.match(src, /【你手上的任务】/, "the brief names the worker's own task");
	assert.match(src, /【同一来源会话的其他任务/, "and lists the source conversation's other tasks");
	assert.match(src, /绝不把自己任务的产物当作其他任务的结果回复/, "with an explicit boundary rule");
	assert.match(src, /② 用户提出\*\*新的请求或继续指令\*\*/, "new work must still be executed — the boundary never gates follow-up work");
});
