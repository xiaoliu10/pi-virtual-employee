/**
 * Context-window tests. Run with `npm run test:context`.
 *
 * Field incident this file exists for: a qwen relay rejected a request at its
 * 204800-token limit (`ContextWindowExceededError`) and the whole turn was lost,
 * because the app's size estimate divided characters by 4 — an English heuristic
 * that under-counts Chinese by 3–5×. Compaction therefore never fired, and a
 * conversation the app judged "~50k tokens" was really over the model's limit.
 *
 * So the pinned properties are: the estimate must not under-count CJK, the
 * provider's rejection must be recognised however it is worded, and the
 * last-resort truncation must actually free room while keeping a usable tail.
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { test } from "node:test";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const workDir = await mkdtemp(join(root, "node_modules/.context-test-"));
process.on("exit", () => { void rm(workDir, { recursive: true, force: true }); });
const bundle = join(workDir, "context.mjs");
await build({
	stdin: {
			contents: `
				export { estimateTokensSafe, estimateMessageTokens, countImageParts, estimateImageBytes, isRequestBodyTooLarge, VISION_TOKENS_PER_IMAGE, stripImagesForOverflowRecovery, IMAGE_STRIPPED_PLACEHOLDER, isContextOverflowError, truncateToFit, findCompactionCut, findForcedCompactionCut, stripDanglingAssistant, stripStaleUsage, progressContextSlice, FALLBACK_CONTEXT_WINDOW, usableContextWindow, FINAL_SUMMARY_PROMPT, isSyntheticUserMessage, taskAnchorOf, substantialAnchorOf, heartbeatGoalOf, maybeCompact, stripSyntheticPromptPrefix, turnMemoryPrefix, TURN_MEMORY_TAIL, lastAssistantTailOf, recentAssistantVisibleTexts, isCompactionTemplateText } from "./src/engine/context.ts";
				export { buildAutonomousTurnPrefix } from "./src/scheduler/autonomous.ts";
				// pi 1.x moved the compaction primitives to the coding-agent package;
				// the app vendors them in src/engine/pi-compaction.ts.
				export { shouldCompact, DEFAULT_COMPACTION_SETTINGS, estimateTokens } from "./src/engine/pi-compaction.ts";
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
const { estimateTokensSafe, estimateMessageTokens, countImageParts, estimateImageBytes, isRequestBodyTooLarge, VISION_TOKENS_PER_IMAGE, stripImagesForOverflowRecovery, IMAGE_STRIPPED_PLACEHOLDER, isContextOverflowError, truncateToFit, findCompactionCut, findForcedCompactionCut, stripDanglingAssistant, stripStaleUsage, progressContextSlice, FALLBACK_CONTEXT_WINDOW, estimateTokens, usableContextWindow, shouldCompact, DEFAULT_COMPACTION_SETTINGS, FINAL_SUMMARY_PROMPT, isSyntheticUserMessage, taskAnchorOf, substantialAnchorOf, heartbeatGoalOf, maybeCompact, stripSyntheticPromptPrefix, turnMemoryPrefix, TURN_MEMORY_TAIL, lastAssistantTailOf, recentAssistantVisibleTexts, isCompactionTemplateText, buildAutonomousTurnPrefix } = await import(pathToFileURL(bundle).href);

const user = (text) => ({ role: "user", content: text, timestamp: Date.now() });
const assistant = (text) => ({ role: "assistant", content: [{ type: "text", text }], timestamp: Date.now() });

test("Chinese text is not under-counted the way pi's English heuristic does", () => {
	const cn = "这是一段中文内容，用来验证估算不会严重低估。".repeat(50); // 1100 chars
	const mine = estimateMessageTokens(user(cn));
	const theirs = estimateTokens(user(cn));
	assert.ok(mine > theirs * 2, `CJK must be counted far higher than chars/4 (got ${mine} vs ${theirs})`);
	assert.ok(mine >= cn.length * 0.9, "a Chinese character is roughly one token, so the estimate must be near the char count");

	// English still tracks the usual ~4 chars/token.
	const en = "The quick brown fox jumps over the lazy dog. ".repeat(20);
	const enMine = estimateMessageTokens(user(en));
	const enTheirs = estimateTokens(user(en));
	assert.ok(enMine >= enTheirs && enMine <= enTheirs * 1.4, `English should stay near pi's estimate (${enMine} vs ${enTheirs})`);

	// Mixed content, and the aggregate never below pi's own number.
	const messages = [user(cn), assistant(en), user("混合 mixed 内容")];
	assert.ok(estimateTokensSafe(messages) >= estimateTokens(messages.reduce((a, m) => a + (typeof m.content === "string" ? m.content.length : 0), 0) / 4));
	assert.ok(estimateTokensSafe(messages) >= 1100, "the CJK block dominates and must show up");
});

test("tool call arguments and results are counted, not just prose", () => {
	// A single tool result can be the thing that blows the window (page dumps,
	// file reads, logs), so it must not be invisible to the estimate.
	const huge = { role: "toolResult", content: [{ type: "text", text: "数据".repeat(2000) }] };
	const small = user("好的");
	assert.ok(estimateMessageTokens(huge) > 3000, `a big tool result must weigh (got ${estimateMessageTokens(huge)})`);
	assert.ok(estimateMessageTokens(huge) > estimateMessageTokens(small) * 100);
	const withArgs = { role: "assistant", content: [{ type: "toolCall", name: "read_file", arguments: { path: "/tmp/x", body: "字".repeat(500) } }] };
	assert.ok(estimateMessageTokens(withArgs) > 400, "tool-call arguments count too");
});

test("every way a relay words 'too long' is recognised", () => {
	const samples = [
		'litemllm.ContextWindowExceededError: This model\'s maximum context length is 204800 tokens',
		'{"error":{"message":"This model\'s maximum context length is 8192 tokens"}}',
		"400 Bad Request: context_length_exceeded",
		"Error code: 400 - context length exceeded, reduce the length of the input prompt",
		"the prompt is too long",
		"too many tokens in the request",
		// Byte-body rejections route into the SAME recovery (field 190, 2026-12-04).
		'413: {"message":"Request body is too large","type":"api_error","code":"FST_ERR_CTP_BODY_TOO_LARGE"}',
		"413 Request Entity Too Large",
		"HttpError: 413 Payload Too Large",
	];
	for (const text of samples) assert.equal(isContextOverflowError(text), true, `must recognise: ${text}`);
	// Only the byte flavour carries a byte ledger; token-worded overflows do not.
	for (const text of ['413: {"message":"Request body is too large","code":"FST_ERR_CTP_BODY_TOO_LARGE"}', "Request body is too large", "payload too large", "HTTP/1.1 413", "Request Body Too Large", "status=413", "(413)", "request failed\n413"])  {
		assert.equal(isRequestBodyTooLarge(text), true, `byte flavour must be recognised: ${text}`);
	}
	for (const text of ["maximum context length is 204800 tokens", "ECONNRESET", "order-413-ready", "/reports/413/", "build_413_x", "error 1413 too large", "task 4130", "Connection error: ECONNREFUSED example.com:413", '401: {"message":"API key 413 expired"}', "API key 413 expired", "visit /reports/413/now", "port 4130 closed"]) {
		assert.equal(isRequestBodyTooLarge(text), false, `must NOT claim byte flavour: ${text}`);
	}
	assert.equal(isRequestBodyTooLarge("server rejected the request", { status: 413 }), true);
	assert.equal(isRequestBodyTooLarge("content too large", { statusCode: 401 }), false);
	for (const text of ["ECONNRESET", "429 rate limit exceeded", "invalid api key", "内容太长"]) {
		assert.equal(isContextOverflowError(text), false, `must NOT claim: ${text}`);
	}
});

test("last-resort truncation frees room and keeps a usable tail on a turn boundary", () => {
	// 30 turns of Chinese, each ~2k tokens → far past a small window.
	const messages = [];
	for (let i = 0; i < 30; i += 1) {
		messages.push(user(`第 ${i} 个问题：请汇总这批数据。` + "数据".repeat(900)));
		messages.push(assistant("好的，这是汇总结果。" + "结果".repeat(900)));
	}
	const agent = { state: { messages } };
	const before = estimateTokensSafe(messages);
	assert.ok(before > 40_000, `fixture must be big (got ${before})`);

	const dropped = truncateToFit(agent, 8_000);
	assert.ok(dropped > 0, "something must be dropped");
	const after = estimateTokensSafe(agent.state.messages);
	assert.ok(after < before / 2, `must actually free room (${before} → ${after})`);
	assert.equal(agent.state.messages[0].role, "compactionSummary", "the cut is disclosed, not silent");
	assert.match(agent.state.messages[0].summary, /上下文超出模型上限/);
	assert.equal(agent.state.messages[1].role, "user", "the kept tail starts on a user turn (providers require clean turn order)");

	// Too short to split → honest null rather than an empty transcript.
	const tiny = { state: { messages: [user("你好"), assistant("你好，有什么可以帮你？")] } };
	assert.equal(truncateToFit(tiny, 1), null);
	assert.equal(tiny.state.messages.length, 2, "nothing was destroyed");
});

// Field incident 2026-09-23: a single-turn task (one goal + a long execution
// trace of run_command OCR attempts) hit the budget gate mid-turn; the
// summarizer call failed once (relay under load), and the "last resort" then
// gave up too: the drop target (94k) exceeded the whole transcript (~60k), and
// the forward scan for a user boundary ran off the end (single turn → none).
// Recovery reported "nothing left to drop" and the turn was chopped — although
// a deterministic partial drop was trivially possible. Pinned: truncateToFit
// must ALWAYS be able to shrink such a transcript.
test("last-resort drop works for single-turn transcripts and oversized targets", () => {
	const task = user("任务：识别堡垒机登录页验证码并用 ddddocr 完成登录");
	const messages = [task];
	for (let i = 0; i < 30; i += 1) {
		messages.push(assistant(`第 ${i} 步尝试 OCR。` + "试".repeat(1800)));
		messages.push({ role: "toolResult", content: [{ type: "text", text: "无输出" + "果".repeat(300) }], timestamp: Date.now() });
	}
	const agent = { state: { messages } };
	const before = estimateTokensSafe(agent.state.messages);
	assert.ok(before > 40_000, `fixture must be big (got ${before})`);

	// Target far above the transcript size — the old code hit cut=0 → null.
	const dropped = truncateToFit(agent, before + 40_000);
	assert.ok(dropped !== null && dropped > 0, "must drop instead of giving up when the target exceeds the transcript");
	assert.equal(agent.state.messages[0].role, "compactionSummary", "the cut is disclosed, not silent");
	assert.equal(agent.state.messages[1], task, "the task statement is kept verbatim");
	assert.equal(agent.state.messages[2].role, "assistant", "tail must not open on an orphaned toolResult");
	const after = estimateTokensSafe(agent.state.messages);
	assert.ok(after < before * 0.75, `must actually free room (${before} → ${after})`);

	// Too short to split → honest null rather than an empty transcript.
	const tiny = { state: { messages: [user("你好"), assistant("你好，有什么可以帮你？")] } };
	assert.equal(truncateToFit(tiny, 1), null);
	assert.equal(tiny.state.messages.length, 2, "nothing was destroyed");
});

// Field incident 2026-09-17: the fallback window was 128k while a litellm-relayed
// qwen really has 204800 — the budget gate drew its line on the fake figure and
// never let the conversation breathe. The default is now 200k (relay models can
// set the per-model override higher still).
test("fallback context window is 200k, not the old English-heuristic-era 128k", () => {
	assert.equal(FALLBACK_CONTEXT_WINDOW, 200_000);
});

// Field incident 2026-09-17: a 112k conversation whose final turn's own tool
// results filled the keep-recent tail had NO user boundary in the tail, so
// compaction returned "nothing to do" forever while the budget gate kept
// tripping every turn — every task ended as a forced mid-task summary.
test("cut point falls back to the last user turn when the tail is inside the final turn", () => {
	const messages = [user("旧任务")];
	for (let i = 0; i < 20; i += 1) messages.push(assistant("历史内容。" + "案".repeat(2200))); // past 20k tail
	messages.push(user("本轮请求"));
	// Final turn's tool result — huge, and followed only by assistant text, so
	// the naive forward scan for a user boundary runs off the transcript end.
	messages.push(assistant("正在查询…"));
	messages.push({ role: "toolResult", content: "结果" + "账".repeat(30_000), timestamp: Date.now() });
	messages.push(assistant("汇总：查询到很多数据。"));

	const cut = findCompactionCut(messages, 20_000);
	assert.ok(cut > 0, "must find a cut point, not give up");
	assert.equal(messages[cut].role, "user", "tail must start on a user turn");
	assert.equal(cut, messages.length - 4, "cut must rewind to the LAST user message");
	assert.ok(estimateTokensSafe(messages.slice(0, cut)) > 20_000, "the summarizable head is not empty");

	// Ordinary case unchanged: short final turn keeps the naive behaviour —
	// everything fits in the tail ⇒ nothing to summarize (cut 0).
	const small = [user("hi"), assistant("同样是回答，内容很短"), user("好"), assistant("好")];
	assert.equal(findCompactionCut(small, 20_000), 0);

	// No user message at all anywhere → 0 (nothing summarizable before a boundary).
	const roleless = [assistant("只有一条助手消息，且很长。" + "长".repeat(30_000))];
	assert.equal(findCompactionCut(roleless, 20_000), 0);
});

// Field incident 2026-09-24 (screenshot): a new reconciliation request got a
// heartbeat about a DAYS-OLD host-heartbeat task — the slice anchored on the
// conversation's FIRST user message. In a long-lived IM conversation the
// anchor must be the LATEST user request; stale goals must never reach the
// summarizer.
test("a compaction summary rehydrated as a plain assistant message is excluded from the progress slice (field 2026-10-09: '## Goal … ## Constraints' echoed verbatim)", () => {
	const templateText = "## Goal 跟踪处理 24 条工行数币掉单异常\n## Constraints & Preferences\n- 处理流程：获取对账文件 → 下载 → 检查";
	const template = { role: "assistant", content: [{ type: "text", text: templateText }] };
	const real = { role: "assistant", content: [{ type: "text", text: "已完成 12 条重新对账，剩余 12 条待下载检查" }] };
	const anchor = { role: "user", content: "跟踪处理掉单异常" };
	const slice = progressContextSlice([template, real, anchor], 20_000);
	assert.ok(!slice.some((m) => m === template), "the English template summary must not reach the heartbeat model");
	assert.ok(slice.some((m) => m === real), "real narration stays");
	assert.ok(isCompactionTemplateText(templateText), "signature: both headings together");
	assert.equal(isCompactionTemplateText("## Goal 单独出现不算"), false, "one heading alone is not the template");
});

test("progress context anchors on the current request, not days-old goals", () => {
	const staleGoal = user("任务（几天前）：在 sls 中检查机组主机心跳是否都为 ok");
	const filler = [];
	for (let i = 0; i < 30; i += 1) filler.push(assistant("中间步骤。" + "步".repeat(2400)));
	const current = user("统计 9 月 1 日到 27 日对账异常，筛选重复支付、掉单、金额不一致");
	const work = [assistant("正在核对第 3 批异常明细。")];
	const messages = [staleGoal, ...filler, current, ...work];

	const slice = progressContextSlice(messages, 20_000);
	assert.ok(!slice.includes(staleGoal), "days-old goals must NOT be fed to the summarizer");
	assert.ok(slice.includes(current), "the current request must be in view");
	assert.ok(slice.some((m) => m.role === "assistant" && JSON.stringify(m.content).includes("正在核对第 3 批异常明细")), "recent narration stays in view");
	assert.ok(slice.length < messages.length, "the middle bulk is not needed for a progress report");

	// The current request OUTSIDE the keep window (its own execution trace
	// outran the tail): it must be prepended so the goal stays in view.
	const trace = [];
	for (let i = 0; i < 30; i += 1) trace.push(assistant("执行。" + "执".repeat(2400)));
	const slice2 = progressContextSlice([staleGoal, current, ...trace], 20_000);
	assert.equal(slice2[0], current, "the current request is kept in view when the tail outran it");
	assert.ok(!slice2.includes(staleGoal));

	// Short transcript where the tail already covers everything — unchanged.
	const small = [user("任务 A"), assistant("做了一半")];
	const sliceSmall = progressContextSlice(small, 20_000);
	assert.equal(sliceSmall.length, small.length);
	assert.equal(sliceSmall[0], small[0]);

	assert.deepEqual(progressContextSlice([], 20_000), []);
});

// Field incident 2026-09-25 (screenshot): the heartbeat echoed the harness's
// structured summary template verbatim ("# Goal 推送类型为电子发票的凭证…")
// because the slice included a compaction/branch summary message and the model
// copied the newest content. Historical summaries must never reach the
// heartbeat summarizer — the anchor + execution tail carry enough.
test("progress slice excludes historical summary templates", () => {
	const task = user("任务：推送电子发票凭证到政采网");
	const compaction = { role: "compactionSummary", summary: "## Goal 推送类型为电子发票的凭证（共 24 张）\n\n## Constraints & Preferences - 凭证类型: 电子", tokensBefore: 90_000, timestamp: Date.now() };
	const branch = { role: "branchSummary", summary: "## Goal …", fromId: "leaf-1", timestamp: Date.now() };
	const work = [assistant("正在推送第 3 张凭证。")];

	const slice = progressContextSlice([compaction, task, branch, ...work], 20_000);
	assert.ok(!slice.includes(compaction) && !slice.includes(branch), "summary templates must not reach the heartbeat summarizer");
	assert.equal(slice[0], task, "the current request still anchors the slice");
	assert.ok(slice.includes(work[0]), "execution narration stays in view");
});

// Field request 2026-09-18: an explicit /compact must EXECUTE, not refuse.
// Single-turn sessions (one task statement + a huge execution trace) had no
// user boundary to cut on — now the forced path keeps the task statement and
// summarizes the middle.
test("forced cut handles single-turn transcripts: keep the task, summarize the middle", () => {
	const task = user("任务：整理 7 月运营数据，逐部门导出明细文件");
	const messages = [task];
	// One long turn: alternating assistant narration and tool results.
	for (let i = 0; i < 30; i += 1) {
		messages.push(assistant(`执行第 ${i} 步。` + "执".repeat(2000)));
		messages.push({ role: "toolResult", content: "结果" + "果".repeat(600), timestamp: Date.now() });
	}

	const forced = findForcedCompactionCut(messages, 20_000);
	assert.ok(forced, "a 40k+ single-turn session must yield a forced cut");
	assert.equal(forced.keepIndex, 0, "the task statement is the kept anchor");
	assert.ok(forced.cut > 1 && forced.cut < messages.length, "middle content exists on both sides");
	assert.equal(messages[forced.cut].role, "assistant", "tail must not open on an orphaned toolResult");

	// Summarizable middle is substantial.
	const middle = messages.slice(1, forced.cut);
	assert.ok(estimateTokensSafe(middle) > 10_000, "the summarized middle must actually free room");

	// Tiny sessions still refuse: nothing outside the keep window.
	const tiny = [user("hi"), assistant("hello")];
	assert.equal(findForcedCompactionCut(tiny, 20_000), null);
});

// Field incident 2026-09-18: "Cannot continue from message role: assistant".
// An aborted/interrupted request leaves a trailing assistant message (empty, or
// carrying toolCalls whose results never arrived); continuing from it throws.
test("stripDanglingAssistant removes the un-resumable tail but keeps completed replies", () => {
	const toolCall = (id) => ({ role: "assistant", content: [{ type: "text", text: "查一下" }, { type: "toolCall", id, name: "x", arguments: {} }], timestamp: Date.now() });

	// Empty assistant tail (stream died before any text) → removed.
	let msgs = [user("任务"), assistant("")];
	assert.equal(stripDanglingAssistant(msgs), 1);
	assert.equal(msgs.length, 1);

	// Assistant with toolCalls but no toolResult (watchdog aborted the loop) → removed.
	msgs = [user("任务"), toolCall("c1")];
	assert.equal(stripDanglingAssistant(msgs), 1);
	assert.equal(msgs.length, 1);

	// Completed final reply (text, no tool calls) → preserved.
	msgs = [user("任务"), assistant("已完成：结果是 42。")];
	assert.equal(stripDanglingAssistant(msgs), 0);
	assert.equal(msgs.length, 2);

	// Trailing toolResult or user → nothing to strip.
	msgs = [user("任务"), toolCall("c2"), { role: "toolResult", content: "ok", timestamp: Date.now() }];
	assert.equal(stripDanglingAssistant(msgs), 0);
	msgs = [user("任务")];
	assert.equal(stripDanglingAssistant(msgs), 0);
});

// F3 (field 2026-11-10): a length-truncated THINKING-ONLY assistant message used to
// survive stripDanglingAssistant, because messageText() counts the thinking block,
// so the old `!text` check read it as non-empty. Each retry then piled another
// up-to-maxTokens reasoning block onto the transcript until the provider hard-
// rejected at 204800. Visible-text emptiness is what must decide (F3).
test("stripDanglingAssistant drops a thinking-only length tail, keeps thinking+visible replies", () => {
	const thinkingOnly = (reason) => ({
		role: "assistant",
		content: [{ type: "thinking", thinking: reason }],
		stopReason: "length",
		timestamp: Date.now(),
	});

	// Thinking-only length run → removed even though the reasoning string is long.
	let msgs = [user("任务"), thinkingOnly("推理链。".repeat(500))];
	assert.equal(stripDanglingAssistant(msgs), 1);
	assert.equal(msgs.length, 1, "the unrecoverable thinking tail is popped");

	// Thinking PLUS visible answer text → preserved (a real, resumable reply).
	msgs = [
		user("任务"),
		{
			role: "assistant",
			content: [{ type: "thinking", thinking: "推理" }, { type: "text", text: "结论是 42。" }],
			stopReason: "stop",
			timestamp: Date.now(),
		},
	];
	assert.equal(stripDanglingAssistant(msgs), 0);
	assert.equal(msgs.length, 2);

	// Repeated strips unwind a whole stack of thinking-only length runs.
	msgs = [user("任务"), thinkingOnly("a"), thinkingOnly("b"), thinkingOnly("c")];
	assert.equal(stripDanglingAssistant(msgs), 1, "only the single trailing message per call");
	assert.equal(stripDanglingAssistant(msgs), 1);
	assert.equal(stripDanglingAssistant(msgs), 1);
	assert.equal(msgs.length, 1);
});

// Field incident 2026-09-18 (16:26 北京时间): the budget gate ran a compaction
// that SUCCEEDED ("compacted 434 turns → summary") yet immediately ruled
// "~188760 ≥ 188416 — could not free room" and killed the turn. Cause: the
// kept tail's last usage record described the PRE-compaction request, and
// estimateTokensSafe trusts that floor — so a freshly compacted transcript
// still estimated at its old size. Stripping the stale record must drop the
// estimate back to char counting.
test("stale usage floor must not survive a compaction cut", () => {
	const withUsage = (text, total) => ({
		role: "assistant",
		content: [{ type: "text", text }],
		usage: { totalTokens: total },
		stopReason: "stop",
		timestamp: Date.now(),
	});

	// Floor active: a usage record pins the estimate at the provider's number.
	const floored = [withUsage("hello world", 188760)];
	assert.equal(estimateTokensSafe(floored), 188760);

	// After stripping: falls back to char-based estimation (tiny here).
	const stripped = floored.map(stripStaleUsage);
	assert.ok(estimateTokensSafe(stripped) < 1000, `expected char-based estimate, got ${estimateTokensSafe(stripped)}`);
	assert.equal(stripped[0].usage?.totalTokens, 0, "the stale floor is neutralized with a valid zero Usage, not a deleted field");
	assert.deepEqual(stripped[0].usage?.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 });

	// Non-assistant and usage-less messages pass through untouched.
	const u = user("任务");
	const plain = assistant("回答");
	assert.equal(stripStaleUsage(u), u);
	assert.equal(stripStaleUsage(plain), plain);
});

// Field 2026-09-23: a litellm qwen relay rejected a request with 73729 input
// tokens because 131072 OUTPUT tokens were also requested (73729 + 131072 =
// 204801 > 204800). Both compaction gates must measure against
// window − output reservation, not the raw window.
test("usableContextWindow subtracts the output reservation (the litellm 1-token-over failure)", () => {
	assert.equal(usableContextWindow(204800, 131072), 73728, "204800 window with a 131072 output cap leaves exactly 73728 of input");
	assert.equal(usableContextWindow(204800, undefined), 204800, "no maxTokens → raw window");
	assert.equal(usableContextWindow(200000, 32768), 167232, "normal reservation");
	// A bogus over-large maxTokens must not zero the budget — floored at window/4.
	assert.equal(usableContextWindow(204800, 999_999), 51_200);
	assert.equal(usableContextWindow(204800, 0), 204800);
});

test("the output reservation makes the compaction gate fire where the raw window would not", () => {
	// Real gate settings (shouldCompact = tokens > window − reserveTokens).
	const tokens = 100_000;
	assert.equal(shouldCompact(tokens, usableContextWindow(204800, 131072), DEFAULT_COMPACTION_SETTINGS), true, "100k input vs 73728 usable → compact BEFORE the provider rejects");
	assert.equal(shouldCompact(tokens, 204800, DEFAULT_COMPACTION_SETTINGS), false, "against the raw window the same transcript looked fine — that is the bug");
});

// Field incident 2026-09-24 (Nova, 06:04): after a successful in-turn compaction
// brought the context to ~18k, the task generated ~140k of new tool results in 46
// seconds. The second recovery called findCompactionCut, which walked back 20k
// from the end and then fell back to cut=1 — capturing ONLY the previous
// compactionSummary, producing empty_head. The forced-cut fallback was NOT
// triggered because its condition only checked cut===0 || cut===messages.length,
// missing cut=1 with a summary head. Recovery then fell to truncateToFit, which
// could only drop the tiny summary note, and the turn was killed.
// Pinned: the forced cut must fire when the normal cut captures only a prior summary.
test("forced cut fires when normal cut captures only a prior compactionSummary", () => {
	const summary = { role: "compactionSummary", summary: "之前的对话摘要：已完成数据收集。", tokensBefore: 50000, timestamp: Date.now() };
	const task = user("任务：生成 SLS 日志分析报告");
	const messages = [summary, task];
	// 46 seconds of massive tool results (~140k tokens).
	for (let i = 0; i < 40; i += 1) {
		messages.push(assistant(`分析第 ${i} 批日志。` + "析".repeat(1500)));
		messages.push({ role: "toolResult", content: [{ type: "text", text: "日志条目" + "录".repeat(1200) }], timestamp: Date.now() });
	}

	// Normal cut should land at or before index 1 (only captures the summary).
	const normalCut = findCompactionCut(messages, 20_000);
	assert.ok(normalCut <= 1, `normal cut should land on or before the summary head (got ${normalCut})`);

	// The trigger condition from maybeCompact (the fix).
	const shouldForce = normalCut === 0 || normalCut === messages.length || (normalCut <= 1 && messages[0]?.role === "compactionSummary");
	assert.ok(shouldForce, "forced cut MUST fire when the normal cut only captures a prior compactionSummary");

	// The forced cut must find a valid cut point for the regrown content.
	const forced = findForcedCompactionCut(messages, 20_000);
	assert.ok(forced, "forced cut must find a cut point for regrown post-compaction content");
	assert.equal(forced.keepIndex, 1, "the task statement is the kept anchor");
	assert.ok(forced.cut > 2, `the forced cut must go deeper than just the summary (got cut=${forced.cut})`);

	// After extracting previousSummary, the summarizable old is NOT empty.
	const old = messages.slice(0, forced.cut).filter((_, i) => i !== forced.keepIndex);
	assert.equal(old[0].role, "compactionSummary", "the previous summary chains in");
	const oldAfterSummary = old.slice(1);
	assert.ok(oldAfterSummary.length > 0, "must have new content to summarize (not empty_head)");
	assert.ok(estimateTokensSafe(oldAfterSummary) > 10_000, "the summarizable content must be substantial");
});

// Field incident 2026-09-24 (user report: "这个prompt 怎么直接发出来了"): the
// long-task heartbeat leaked the INTERNAL finalSummary instruction to the user
// ("⏳ 任务仍在进行中（已耗时较长）。任务：现在请不要调用任何工具，直接用一段
// 简明的中文总结：…"). Chain: budget gate ends the turn → finalSummary appends
// its instruction as a synthetic USER message in the persistent transcript → a
// later compaction anchors on it as a user boundary and summarizes away the
// REAL task message → the heartbeat's goal-pick (first user message) finds the
// instruction and quotes its first 60 chars as the task name. Pinned: synthetic
// instructions are never picked as the task goal.
test("synthetic final-summary instruction is never picked as the task goal", () => {
	const realTask = user("任务：整理本周告警并出周报");
	const synthetic = user(FINAL_SUMMARY_PROMPT);
	assert.ok(isSyntheticUserMessage(synthetic), "the finalSummary prompt must be detected");
	assert.ok(!isSyntheticUserMessage(realTask), "a real task must NOT be flagged");
	assert.ok(!isSyntheticUserMessage(assistant("现在请不要调用任何工具，直接用一段简明的中文总结：回应")), "only user-role messages are flagged");

	// Anchor picks the real task even when the instruction came first.
	assert.equal(taskAnchorOf([synthetic, realTask]), realTask);

	// Latest real task wins — the heartbeat reports the CURRENT request, not a
	// days-old completed one (field 2026-09-24 screenshot).
	const taskA = user("任务A：在 sls 中检查主机心跳");
	const taskB = user("任务B：统计 9 月对账异常");
	assert.equal(taskAnchorOf([taskA, taskB]), taskB);

	// The leak case: real task compacted away, only the instruction remains →
	// NO anchor (falls back to the goal-less heartbeat line), never the instruction.
	assert.equal(taskAnchorOf([synthetic, assistant("总结：已完成。")]), undefined, "the instruction itself must never be the task goal (this was the leak)");

	// Progress slice must not PREPEND the instruction into the goal slot when the
	// keep-window doesn't cover it (transcript larger than the slice budget).
	const big = [];
	for (let i = 0; i < 10; i += 1) big.push(assistant("执行中。" + "行".repeat(1500)));
	const sliceOnly = progressContextSlice([synthetic, ...big], 2_000);
	assert.ok(!sliceOnly.includes(synthetic), "with the real task compacted away, the instruction is never put in the goal slot");
	const sliceReal = progressContextSlice([realTask, synthetic, ...big], 2_000);
	assert.equal(sliceReal[0], realTask, "the real task is the goal");
});

// Field incident 2026-09-24: the compaction summarizer goes DIRECTLY through
// models (bypassing makeStreamFn), so it was INVISIBLE to the stall watchdog and
// had NO timeout — a hung request kept the PREVIOUS turn's silence clock running
// while its visible work was already done; the watchdog fired minutes into the
// NEXT queued request ("本回合已连续 20 分钟无任何进展" only 4 minutes after the
// new task), and the completed reply was discarded. maybeCompact now takes an
// abort signal; the engine bounds it and counts the call as in-flight life.
test("maybeCompact forwards the abort signal to the summarizer request", async () => {
	const task = user("任务：统计对账异常");
	const messages = [task];
	for (let i = 0; i < 30; i += 1) messages.push(assistant("执行。" + "执".repeat(2400)));
	const agent = { state: { messages, model: { id: "test", contextWindow: 200_000, maxTokens: 131_072 } } };

	let seenSignal;
	// pi 1.x: maybeCompact takes an optional StreamFn (the engine passes its
	// rawStreamFn so the summary rides the same supplier path as real turns).
	const streamFn = async (_model, _context, options) => {
		seenSignal = options.signal;
		// Error events resolve result() with the terminal assistant message,
		// including non-empty partial content on abort. Never persist that text.
		return { result: async () => ({ role: "assistant", content: [{ type: "text", text: "partial summary" }], stopReason: "aborted", errorMessage: "aborted by test" }) };
	};
	const controller = new AbortController();
	controller.abort();
	const outcome = await maybeCompact(agent, true, controller.signal, streamFn);
	assert.equal(outcome.compacted, false);
	assert.equal(outcome.skipReason, "summary_failed", "an aborted summarizer fails the pass cleanly");
	assert.ok(seenSignal, "the signal must reach the summarizer request");
	assert.equal(seenSignal.aborted, true, "the caller's signal is the one wired in");
	assert.equal(agent.state.messages.length, messages.length, "a failed pass leaves the transcript untouched");
});

// Review 06814b70 P2-2 (handoff §三 anchor 1, ported to the LEGACY path — under
// the agent-core default kernel this maybeCompact IS the production compaction):
// a pathological summary that does not reduce the transcript must be dropped,
// not applied. The box's 6-failure loop (compact→still-over→compact→400) dies
// at the core; /compact reports the honest skipReason instead of a fake success.
test("maybeCompact drops a summary that does not reduce the transcript (no_reduction)", async () => {
	const messages = [user("任务：统计对账异常")];
	for (let i = 0; i < 30; i += 1) messages.push(assistant("执行。" + "执".repeat(2400)));
	const agent = { sessionId: "conv-huge-summary", state: { messages: [...messages], model: { id: "test", contextWindow: 200_000, maxTokens: 131_072 } } };
	// Pathological summarizer: echoes back a "summary" far larger than the head it
	// replaces (the model regurgitating its input).
	const huge = async () => ({ result: async () => ({ role: "assistant", content: [{ type: "text", text: "摘".repeat(400_000) }], stopReason: "stop" }) });
	const outcome = await maybeCompact(agent, true, undefined, huge);
	assert.equal(outcome.compacted, false);
	assert.equal(outcome.skipReason, "no_reduction");
	assert.equal(agent.state.messages.length, messages.length, "transcript untouched — the useless summary is never applied");
	// Repeated attempts are stable (no drift, no deeper hole).
	const again = await maybeCompact(agent, true, undefined, huge);
	assert.equal(again.skipReason, "no_reduction");
	assert.equal(agent.state.messages.length, messages.length);
	// Positive control: a small summary still compacts.
	const small = async () => ({ result: async () => ({ role: "assistant", content: [{ type: "text", text: "小摘要：对账异常 3 条" }], stopReason: "stop" }) });
	const fine = await maybeCompact(agent, true, undefined, small);
	assert.equal(fine.compacted, true);
	assert.ok(agent.state.messages.length < messages.length, "the healthy path still shrinks the transcript");
});

// Field incident 2026-09-24 (SLS task): killed with "recovery could not free
// room (~158293 ≥ 156416)" — the SAME 158293 appeared as both the before-drop
// and after-drop number. truncateToFit kept the tail verbatim, including the
// assistant's provider-usage record from the PRE-drop request, which floors
// estimateTokensSafe at the old size — so a drop that DID free room was
// re-checked as still-over-budget and the turn died (same bug class as
// maybeCompact's 0.2.85 strip, which the fallback path never got).
// Pinned: after truncateToFit the estimate must reflect the KEPT content.
test("truncateToFit drop is honestly re-measured: stale usage floor must not survive", () => {
	const withUsage = (text, total) => ({
		role: "assistant",
		content: [{ type: "text", text }],
		usage: { totalTokens: total },
		stopReason: "stop",
		timestamp: Date.now(),
	});
	const messages = [user("任务：检查所有机器组心跳")];
	for (let i = 0; i < 50; i += 1) messages.push(withUsage(`第 ${i} 步结果。` + "果".repeat(1600), 158_293));
	const agent = { state: { messages } };
	const before = estimateTokensSafe(messages);
	assert.ok(before >= 158_293, "the usage floor pins the pre-drop estimate (fixture setup)");

	const dropped = truncateToFit(agent, 60_000);
	assert.ok(dropped !== null && dropped > 0, "must drop");

	const after = estimateTokensSafe(agent.state.messages);
	assert.ok(after < 158_293, `post-drop estimate must reflect kept content, not the pre-drop usage floor (got ${after})`);
	assert.ok(after < before * 0.5, `the drop must be visible in the measure (${before} → ${after})`);
});

// Field incident 2026-09-29 (user: "这个过程汇报总结没有实质性的内容"): the
// long-task heartbeat fell back to the goal-less line because EVERY user
// message — the task statement AND "继续" alike — had been compacted away
// under later tool results, and the side-channel LLM pass had failed. Field
// history rules out quoting user messages (narration leak 2026-09-23, steering
// misquote 2026-09-24); the one remaining honest source is the chained
// compaction summary. Pinned: the fallback quotes the curated summary — with
// the "## Goal" template stripped and the truncateToFit discard-note excluded.
test("lastAssistantTailOf returns the tail of the most recent assistant turn", () => {
	// Normal: last assistant message tail, capped at 80 with a leading ellipsis.
	assert.equal(lastAssistantTailOf([assistant("短回复")]), "短回复");
	const longA = assistant("前段" + "中".repeat(200) + "队伍已回城调动到营帐三补兵");
	const tail = lastAssistantTailOf([longA]);
	assert.ok(tail.startsWith("…"), "long tail gets a leading ellipsis");
	assert.ok(tail.endsWith("队伍已回城调动到营帐三补兵"), "tail preserves the meaningful ending");
	assert.ok(tail.length <= 81, "cap 80 + ellipsis");
	// Custom cap.
	// cap 4 on an 8-char string: 8 > 4 → ellipsis + slice(-4).
	assert.equal(lastAssistantTailOf([assistant("abcdefgh")], 4), "…efgh");
	assert.equal(lastAssistantTailOf([assistant("abcdefgh")], 8), "abcdefgh", "exact-length is returned as-is");
	// Skips non-assistant messages; picks the LATEST assistant turn.
	assert.equal(lastAssistantTailOf([user("继续"), assistant("第一轮"), user("继续"), assistant("第二轮")]), "第二轮");
	// A tool-only assistant turn (no text part) is skipped for the prior turn.
	const toolOnly = { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "run_command", input: {} }] };
	assert.equal(lastAssistantTailOf([toolOnly, assistant("真实文本回复")]), "真实文本回复");
	assert.equal(lastAssistantTailOf([toolOnly]), "", "a tool-only turn with no prior text yields empty");
	// Empty assistant content or no assistant → empty.
	assert.equal(lastAssistantTailOf([user("继续")]), "");
	assert.equal(lastAssistantTailOf([]), "");
});

test("heartbeat fallback goal comes from the compaction summary, never user messages", () => {
	const realSummary = { role: "compactionSummary", summary: "## Goal 检查所有机器组心跳\n## Constraints 只读操作", tokensBefore: 50000, timestamp: Date.now() };
	const discardNote = { role: "compactionSummary", summary: "（上下文超出模型上限，本次请求已丢弃更早的 3 条消息以继续；完整历史仍可在会话记录中查看。）", tokensBefore: 90000, timestamp: Date.now() };
	const steering = user("如果图片不好识别可以换下一张");

	// Summary present → goal extracted, template stripped.
	assert.equal(heartbeatGoalOf([realSummary, assistant("执行中" + "中".repeat(3000))]), "检查所有机器组心跳", "the ## Goal template must be stripped, not echoed");

	// User messages are NEVER quoted (2026-09-24 steering misquote) — even when
	// one exists, the fallback does not use it; only the summary qualifies.
	assert.equal(heartbeatGoalOf([steering, assistant("执行中" + "中".repeat(3000))]), "", "a steering user line must not become the task name");
	assert.equal(heartbeatGoalOf([user("继续"), assistant("执行中" + "中".repeat(3000))]), "", "继续 alone is not a task record");

	// Discard-note records the cut, not the task — excluded even as the head.
	assert.equal(heartbeatGoalOf([discardNote, assistant("执行中" + "中".repeat(3000))]), "");
	assert.equal(heartbeatGoalOf([discardNote, realSummary, assistant("执行中" + "中".repeat(3000))]), "检查所有机器组心跳", "a real summary deeper than the discard-note still qualifies");

	// Nothing honest to quote → empty (the goal-less line is the last resort).
	assert.equal(heartbeatGoalOf([assistant("执行中" + "中".repeat(3000))]), "");
	assert.equal(heartbeatGoalOf([]), "");
});

// Field 2026-09-30: the heartbeat fallback quoted a pure acknowledgment as the
// task ("任务：确认。" when the admin replied 确认). The layered fallback must
// skip acks/steering-noise and quote the latest SUBSTANTIAL request instead.
test("substantialAnchorOf skips acknowledgments and picks the latest substantial request", () => {
	const ack = user("确认");
	const steering = user("好的");
	const substantial = user("统计 9 月 1 日到 27 日对账异常，筛选重复支付、掉单、金额不一致");
	assert.match(substantialAnchorOf([ack, steering, substantial]), /统计 9 月 1 日到 27 日对账异常/, "latest substantial request wins");
	assert.equal(substantialAnchorOf([ack, steering]), "", "pure acks contribute nothing (generic line)");
	assert.equal(substantialAnchorOf([]), "");

	// The finalSummary instruction is never quoted, even when it is the only
	// non-ack user message.
	const synthetic = user(FINAL_SUMMARY_PROMPT);
	assert.equal(substantialAnchorOf([synthetic, ack]), "");
});

// Field 2026-10-03: the heartbeat fallback rendered the scheduler-injected
// time prefix (【系统注入的真实执行时间：…】, glued onto the task prompt by the
// runner) as the "current request" — the anchor must quote the REAL request.
// Same class of scaffolding for work windows (【工作窗口开始】…【目标】…).
test("substantialAnchorOf strips runner-injected scaffolding from the anchor", () => {
	const timePrefix = "【系统注入的真实执行时间：2026-10-03（周六）16:30:11，北京时间。报告中的日期、「昨天/今天」等时间口径一律以此为准，不要自行猜测日期。】\n\n";
	const scheduled = user(timePrefix + "对账异常巡检：查询今日对账情况并汇报异常");
	const anchor = substantialAnchorOf([scheduled]);
	assert.match(anchor, /^对账异常巡检/, "real task text, not the injected prefix");
	assert.doesNotMatch(anchor, /系统注入|真实执行时间/);

	// The prefix alone carries no task identity: nothing substantive remains →
	// the generic line wins over quoting scaffolding.
	assert.equal(substantialAnchorOf([user(timePrefix)]), "");

	// Work-window turns carry task identity INSIDE the scaffold — the 【目标】
	// line is the anchor.
	const windowTurn = user(
		"【工作窗口开始】\n【自主任务】月末对账\n【目标】核对 9 月流水并汇报异常\n" +
		"【执行条件（务必遵守）】\n系统自动对账 08:00-09:30\n\n窗口规则：\n- 最多 15 轮。\n请按目标与执行条件推进工作。",
	);
	const windowAnchor = substantialAnchorOf([windowTurn]);
	assert.equal(windowAnchor, "核对 9 月流水并汇报异常");

	assert.equal(stripSyntheticPromptPrefix("普通用户消息，没有任何前缀"), "普通用户消息，没有任何前缀", "real user text passes through untouched");
});

test("substantialAnchorOf strips the autonomous chain scaffold too (turn 0 and continue turns)", () => {
	// Build the CURRENT prefix from the production builder so a future marker
	// rename or optional protocol line cannot silently disable stripping.
	const budget = { maxTurns: 30, maxMinutes: 90 };
	const request = "对账异常巡检：查询今日对账情况并汇报异常";
	const timePrefix = "【系统注入的真实执行时间：2026-10-03（周六）16:30:11，北京时间。报告中的日期、「昨天/今天」等时间口径一律以此为准，不要自行猜测日期。】\n\n";
	for (const [label, featureFlags] of [
		["all knowledge features", {}],
		["knowledge disabled", { kbEnabled: false }],
		["learning disabled", { kbLearn: false }],
	]) {
		const turn0 = user(timePrefix + buildAutonomousTurnPrefix({ turn: 0, budget, ...featureFlags }) + request);
		const anchor = substantialAnchorOf([turn0]);
		assert.equal(anchor, request, `${label}: turn 0 anchor is the real task`);
		assert.doesNotMatch(anchor, /多轮自主执行模式|任务类型边界|系统注入/);

		// Chronological order matters: the latest continue turn must strip to a
		// pure ack, then fall through to the turn-0 request. Reversing the array
		// would hit turn 0 first and hide an incomplete continue-strip regression.
		const continueTurn = user(buildAutonomousTurnPrefix({ turn: 2, budget, ...featureFlags }) + "继续。");
		assert.equal(stripSyntheticPromptPrefix(continueTurn.content), "继续。", `${label}: the whole continue scaffold is removed`);
		assert.equal(substantialAnchorOf([turn0, continueTurn]), request, `${label}: a continue turn falls back to the real task`);
	}
});

test("legacy autonomous chain markers remain strippable after the rename", () => {
	const turn0 = user(
		"【自主任务模式】旧版协议。\n" +
		"- 无人值守：先检测登录状态再操作，登录过期直接 [[NEED_HUMAN]] 说明，不要尝试索要验证码。\n\n" +
		"对账异常巡检：查询今日对账情况并汇报异常",
	);
	assert.equal(substantialAnchorOf([turn0]), "对账异常巡检：查询今日对账情况并汇报异常");
	const continued = user("【自主任务模式 · 第 3 轮】目标尚未完成，请继续推进。继续。");
	assert.equal(substantialAnchorOf([continued, turn0]), "对账异常巡检：查询今日对账情况并汇报异常");
});

test("empty goal line does not swallow the next scaffold line; 【自主任务】 fallback stays reachable", () => {
	const windowTurn = user("【工作窗口开始】\n【自主任务】兜底自主任务\n【目标】\n【执行条件（务必遵守）】\n系统自动对账 08:00-09:30");
	assert.equal(substantialAnchorOf([windowTurn]), "兜底自主任务");
});

// Field 2026-10-09 (hardening): a compaction summary rehydrated as a PLAIN
// assistant message used to be quoted verbatim as "recent progress" — "## Goal
// … ## Constraints …" reaching the user through the heartbeat fallback tail.
// lastAssistantTailOf now skips template messages (the signature is judged on
// the RAW visible text, the cut on the flattened text); the live transcript
// and the compaction protocol are untouched.
test("lastAssistantTailOf skips a rehydrated compaction template; an ordinary '## Goal' mention is still quoted", () => {
	const template = assistant("## Goal 跟踪处理 24 条工行数币掉单异常\n## Constraints & Preferences\n- 处理流程：获取对账文件 → 下载 → 检查");
	const real = assistant("第一步已完成文件下载，" + "正在逐条核对金额差异并汇总差异清单。".repeat(30));
	const tail = lastAssistantTailOf([real, user("继续"), template]);
	assert.ok(!tail.includes("## Goal") && !tail.includes("Constraints"), "the template is never the tail");
	assert.ok(tail.startsWith("…"), "the earlier REAL turn still supplies the tail");
	assert.ok(tail.length <= 81, "the cut still applies to the real tail");

	// Only the template (plus non-assistant) → empty, never an echo.
	assert.equal(lastAssistantTailOf([user("继续"), template]), "");

	// A single 「## Goal」 heading is NOT the template signature — ordinary
	// English vocabulary must not be rejected (review H1 negative).
	const single = assistant("## Goal 只是引用的一个英文词，这一条是真实的执行叙述。");
	assert.ok(lastAssistantTailOf([single]).includes("## Goal"));
});

test("recentAssistantVisibleTexts returns chronological visible texts, skipping empty turns and template echoes", () => {
	const first = assistant("第一条真实叙述");
	const template = assistant("## Goal x\n## Constraints & Preferences y");
	const empty = assistant("");
	const second = assistant("第二条真实叙述");
	assert.deepEqual(recentAssistantVisibleTexts([first, template, empty, second, user("继续")]), ["第一条真实叙述", "第二条真实叙述"]);
	assert.deepEqual(recentAssistantVisibleTexts([template, empty]), []);
	assert.deepEqual(recentAssistantVisibleTexts([]), []);
	// Bounded by limit, keeping the NEWEST turns.
	const many = Array.from({ length: 12 }, (_, i) => assistant(`叙述 ${i}`));
	assert.equal(recentAssistantVisibleTexts(many).length, 8);
	assert.equal(recentAssistantVisibleTexts(many)[0], "叙述 4");
});

// Review M1: the heartbeat fallback's evidence scan is bounded to the CURRENT
// task — stopAt the task anchor (latest real user message) so a previous
// task's four-field report is never reused for the new one.
test("recentAssistantVisibleTexts: stopAt bounds evidence to the current task (review M1)", () => {
	const oldReport = assistant("已完成：24 条全部对账；剩余：0 条；正在：生成汇总；卡点：无");
	const anchor = user("把上周的掉单明细整理成表格发我");
	const narration = assistant("已开始读取上周掉单明细，整理表格结构中。");
	// Stop at the anchor: the old task's report is invisible.
	assert.deepEqual(recentAssistantVisibleTexts([oldReport, anchor, narration], 8, anchor), ["已开始读取上周掉单明细，整理表格结构中。"]);
	// The anchor is the LAST message (turn just started): nothing qualifies —
	// conservatively empty rather than borrowing the old task's report.
	assert.deepEqual(recentAssistantVisibleTexts([oldReport, anchor], 8, anchor), []);
	// An ack anchor bounds just the same (宁可未知，不跨任务误报).
	const ack = user("继续");
	assert.deepEqual(recentAssistantVisibleTexts([oldReport, ack, narration], 8, ack), ["已开始读取上周掉单明细，整理表格结构中。"]);
	// No stopAt → legacy unbounded scan (both turns qualify).
	assert.deepEqual(recentAssistantVisibleTexts([oldReport, anchor, narration], 8), [oldReport.content[0].text, narration.content[0].text].map((s) => s.replace(/\s+/g, " ").trim()));
	// stopAt a message that is NOT in the transcript → no boundary applied.
	assert.deepEqual(recentAssistantVisibleTexts([oldReport, anchor, narration], 8, user("别的会话的消息")).length, 2);
	// Template echoes between anchor and tail are still skipped under stopAt.
	const template = assistant("## Goal x\n## Constraints & Preferences y");
	assert.deepEqual(recentAssistantVisibleTexts([oldReport, anchor, template, narration], 8, anchor), ["已开始读取上周掉单明细，整理表格结构中。"]);
});

test("turnMemoryPrefix 注入块被 stripSyntheticPromptPrefix 完全剥除（现场 2026-10-23：记忆前缀泄漏进心跳进度汇报）", () => {
	const lines = ["- 钉钉登录方式 — 扫码登录，验证码问管理员", "- 日报口径 — 昨日 18:00 后生成"];
	const request = "帮我跑一下昨天的对账巡检";
	const injected = turnMemoryPrefix(lines) + request;
	assert.ok(injected.includes("本回合自动携带"), "fixture really carries the prefix");

	// stripSyntheticPromptPrefix is what the heartbeat anchor uses to quote the
	// real request — the memory block must not survive into that quote.
	assert.equal(stripSyntheticPromptPrefix(injected), request, "the injected prefix is stripped, request survives verbatim");
	assert.equal(stripSyntheticPromptPrefix(request), request, "a message without the prefix is untouched");

	// Truncated prefix (TAIL lost): the real request always lives AFTER the tail,
	// so nothing user-written can survive — the whole visible text is synthetic
	// memory content and must be dropped, not quoted as 「当前请求」 (field
	// 2026-10-23, the leak #99's tail-anchored strip still missed).
	const truncated = injected.slice(0, injected.indexOf("与对方当前") - 2);
	assert.ok(truncated.startsWith("【本回合自动携带") && !truncated.includes(TURN_MEMORY_TAIL), "fixture really is head-only");
	assert.equal(stripSyntheticPromptPrefix(truncated), "", "a truncated memory block is dropped wholesale");
	const truncatedAnchor = substantialAnchorOf([{ role: "user", content: truncated }]);
	assert.equal(truncatedAnchor, "", "the heartbeat anchor skips the truncated block instead of quoting it");
	// …and falls through to the NEXT real user message.
	const anchoredToNext = substantialAnchorOf([
		{ role: "user", content: truncated },
		{ role: "assistant", content: "好的。" },
		{ role: "user", content: request },
	]);
	assert.equal(anchoredToNext, request, "the anchor falls through to the next real request");

	// taskAnchorOf must not treat the truncated block as "the latest real user
	// message" either — otherwise the brief would still be headed by it.
	const truncatedMsg = { role: "user", content: truncated };
	assert.equal(isSyntheticUserMessage(truncatedMsg), true, "a truncated memory block is synthetic, not a user request");
	assert.notEqual(taskAnchorOf([truncatedMsg])?.content, truncated, "taskAnchorOf skips it");
	assert.equal(taskAnchorOf([truncatedMsg, { role: "user", content: request }])?.content, request);

	// P2-2: multimodal turns carry an array of parts — the same judgement must
	// apply (the array path used to bypass every synthetic check).
	const truncatedArray = { role: "user", content: [{ type: "text", text: truncated }, { type: "image", data: "AA==", mimeType: "image/png" }] };
	assert.equal(isSyntheticUserMessage(truncatedArray), true, "array content is judged by its text part");

	// P2-4: a COMPLETE pure-memory block (head + tail, no request) is equally
	// synthetic — strip empties it and the anchor must skip it, not pick it.
	const pureBlock = { role: "user", content: turnMemoryPrefix(["- 偏好 — 简短"]) };
	assert.equal(stripSyntheticPromptPrefix(pureBlock.content), "", "a pure block strips to nothing");
	assert.equal(isSyntheticUserMessage(pureBlock), true, "a pure block is synthetic (matches strip)");
	assert.equal(substantialAnchorOf([pureBlock]), "", "no request survives");
	// …but a block WITH a real request after the tail stays a real message.
	const withRequest = { role: "user", content: turnMemoryPrefix(["- 偏好 — 简短"]) + request };
	assert.equal(isSyntheticUserMessage(withRequest), false, "block + real request is a real message");
	assert.equal(substantialAnchorOf([withRequest]), request);

	// substantialAnchorOf must quote the request, not the memory headlines.
	const anchor = substantialAnchorOf([{ role: "user", content: injected }]);
	assert.equal(anchor, request, "the heartbeat anchor quotes the real request");
});

test("记忆前缀后紧跟 runner 脚手架时两者都被剥（注入顺序无关）", () => {
	const injected = turnMemoryPrefix(["- 偏好 — 简短"]) + "【系统注入的真实执行时间：2026-10-23 09:00】\n跑巡检";
	assert.equal(stripSyntheticPromptPrefix(injected), "跑巡检");
});

test("progressContextSlice 剥掉用户消息里的记忆前缀（侧信道不得读到注入块）", () => {
	const request = "帮我跑一下昨天的对账巡检";
	const messages = [
		{ role: "user", content: turnMemoryPrefix(["- 偏好 — 简短"]) + request },
		{ role: "assistant", content: "已开始读取上周掉单明细。" },
	];
	const slice = progressContextSlice(messages);
	const texts = slice.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)));
	assert.ok(texts.some((t) => t === request), "the real request survives");
	assert.ok(!texts.some((t) => t.includes("本回合自动携带")), "no memory prefix reaches the side pass");
	// The anchor is inside the tail window here — it must appear EXACTLY ONCE.
	// The map produces a clone for scaffolded messages, so identity dedup has to
	// compare the stripped clone (regression: the request reached the side pass
	// twice, back to back).
	assert.equal(slice.filter((m) => m.role === "user").length, 1, "the current request is not duplicated");

	// A prefix-free message keeps its object identity (no-op strip returns self).
	const plain = { role: "user", content: "普通请求" };
	assert.equal(progressContextSlice([plain])[0], plain, "a scaffold-free message is returned as-is");

	// Multimodal turn: the image part survives the strip (text-only rewrite).
	const vision = {
		role: "user",
		content: [{ type: "text", text: turnMemoryPrefix(["- 偏好"]) + request }, { type: "image", source: { type: "base64", data: "AAA" } }],
	};
	const out = progressContextSlice([vision]).find((m) => Array.isArray(m.content));
	assert.equal(out.content.length, 2, "image part preserved");
	assert.equal(out.content[0].text, request);
});

// ── Field 2026-11-10 (Nova): image-blind accounting wedged a screen-automation
// worker at the provider's 204800 limit. Compaction ran three times yet every
// retry re-sent ~200k vision tokens, because image parts counted ZERO here and
// the keep-recent tail walk treated screenshots as free.
const shot = (text) => ({
	role: "toolResult",
	content: [
		{ type: "text", text },
		{ type: "image", data: "iVBORw0KGgo=" + "A".repeat(200), mimeType: "image/png" },
	],
	timestamp: Date.now(),
});

test("image parts carry a conservative vision-token cost in the ONE estimator", () => {
	const plain = { role: "toolResult", content: [{ type: "text", text: "截图完成" }], timestamp: Date.now() };
	const withOne = shot("截图完成");
	assert.equal(countImageParts(plain), 0);
	assert.equal(countImageParts(withOne), 1);
	assert.equal(estimateMessageTokens(withOne) - estimateMessageTokens(plain), VISION_TOKENS_PER_IMAGE,
		"one image part must add exactly the vision cost");
	const two = { ...withOne, content: [withOne.content[0], withOne.content[1], { ...withOne.content[1] }] };
	assert.equal(countImageParts(two), 2);
});

test("the keep-recent tail walk stops at screenshots instead of hoarding them", () => {
	const messages = [user("任务：X11 远程桌面逐键输入 19 位数字")];
	for (let i = 0; i < 40; i += 1) messages.push(shot(`第 ${i} 键完成`));
	messages.push(assistant("继续。"));
	// A single-turn trace has no internal user boundary: the ordinary cut would
	// rewind to index 0, so the FORCED cut is the one forced compaction uses
	// (keeps the task statement verbatim, summarizes the middle, caps the tail).
	const forced = findForcedCompactionCut(messages, 20_000);
	assert.ok(forced, "a forced cut must exist for an image-heavy single-turn trace");
	const cut = forced.cut;
	assert.ok(cut > forced.keepIndex + 1 && cut < messages.length, `cut must split the trace (got ${cut})`);
	const tailImages = messages.slice(cut).reduce((a, m) => a + countImageParts(m), 0);
	assert.ok(tailImages <= 4, `at 6k/frame the 20k tail budget keeps ~3 screenshots, got ${tailImages}`);
});

test("stripImagesForOverflowRecovery drops old screenshots but protects the live tail", () => {
	const messages = [user("任务")];
	for (let i = 0; i < 10; i += 1) messages.push(shot(`step ${i}`));
	const agent = { state: { messages } };
	const stripped = stripImagesForOverflowRecovery(agent, 2);
	assert.equal(stripped, 8, "9th/10th shots sit in the protected last-two-messages tail");
	const imagesLeft = agent.state.messages.reduce((a, m) => a + countImageParts(m), 0);
	assert.equal(imagesLeft, 2, "the protected tail keeps both of its screenshots");
	assert.ok(JSON.stringify(agent.state.messages[1]).includes(IMAGE_STRIPPED_PLACEHOLDER), "the placeholder explains the drop to the model");
	// Idempotent: a second pass finds nothing left to strip outside the tail.
	assert.equal(stripImagesForOverflowRecovery(agent, 2), 0);
});

test("forced compaction frees an image-wedged single-turn transcript (the field wedge)", async () => {
	const messages = [user("任务：X11 远程桌面逐键输入并核对回显")];
	for (let i = 0; i < 40; i += 1) messages.push(shot(`第 ${i} 键`));
	messages.push(assistant("继续输入。"));
	const before = estimateTokensSafe(messages);
	assert.ok(before > 100_000, `fixture must look oversized once images count (got ${before})`);
	const agent = { sessionId: "conv-image-wedge", state: { messages: [...messages], model: { id: "test", contextWindow: 204_800, maxTokens: 32_000 } } };
	const small = async () => ({ result: async () => ({ role: "assistant", content: [{ type: "text", text: "摘要：已输入前 30 键，回显正常。" }], stopReason: "stop" }) });
	const outcome = await maybeCompact(agent, true, undefined, small);
	assert.equal(outcome.compacted, true, "with images counted, the head (most screenshots) becomes summarizable");
	const afterImages = agent.state.messages.reduce((a, m) => a + countImageParts(m), 0);
	assert.ok(afterImages <= 8, `the kept tail holds only recent screenshots, got ${afterImages}`);
	assert.ok(estimateTokensSafe(agent.state.messages) < before / 2, "the request will fit the provider limit now");
});

// ── Review a1a019c4 closures ─────────────────────────────────────────────────
test("an image-only toolResult costs exactly the vision rate — pi's flat baseline is REPLACED, not added (P2-3)", () => {
	const img = { role: "toolResult", content: [{ type: "image", data: "A".repeat(400), mimeType: "image/png" }], timestamp: Date.now() };
	// pi's estimateTokens charges this block its flat 1200; the estimator must
	// subtract that baseline and charge VISION_TOKENS_PER_IMAGE once — 6000, not 7200.
	assert.equal(estimateMessageTokens(img), VISION_TOKENS_PER_IMAGE);
});

test("strip escalates into the protected tail when a budget is given and the tail still overflows (P1-1)", () => {
	const messages = [user("任务")];
	for (let i = 0; i < 5; i += 1) messages.push(shot(`step ${i}`));
	const agent = { state: { messages } };
	// Budget no tail could ever meet → the ladder must walk 2 → 1 → 0.
	const stripped = stripImagesForOverflowRecovery(agent, 2, 100);
	assert.equal(stripped, 5, "escalation strips the live tail too when nothing fits");
	assert.equal(agent.state.messages.reduce((a, m) => a + countImageParts(m), 0), 0);
});

test("strip stops escalating as soon as the budget is met (P1-1)", () => {
	const messages = [user("任务"), shot("a"), shot("b"), shot("c")];
	const agent = { state: { messages } };
	// After the keep=2 pass one shot (~6k) remains, under the 8k budget → no escalation.
	const stripped = stripImagesForOverflowRecovery(agent, 2, 8_000);
	assert.equal(stripped, 2);
	assert.equal(agent.state.messages.reduce((a, m) => a + countImageParts(m), 0), 1, "the fitting tail keeps its screenshot");
});

test("estimateImageBytes counts encoded bytes, including Base64 padding", () => {
	const img = (chars) => ({ role: "toolResult", content: [{ type: "text", text: "shot" }, { type: "image", data: "A".repeat(chars), mimeType: "image/jpeg" }] });
	assert.equal(estimateImageBytes([img(4000)]), 4000);
	const padded = { role: "toolResult", content: [{ type: "image", data: "A".repeat(3998) + "==", mimeType: "image/jpeg" }] };
	assert.equal(estimateImageBytes([padded]), 4000, "padding is included on the wire");
	// Shape-drift branch (no type field) is still counted; text-only is zero.
	const drift = { role: "toolResult", content: [{ data: "A".repeat(40), mimeType: "image/png" }] };
	assert.equal(estimateImageBytes([drift]), 40);
	assert.equal(estimateImageBytes([user("no images")]), 0);
	// The token ledger is blind to this: two frames of 3 KB and 3 MB score alike.
	const tiny = img(4), huge = img(4_000_000);
	assert.equal(countImageParts(tiny), countImageParts(huge), "token view: identical frame count");
	assert.ok(estimateImageBytes([huge]) > estimateImageBytes([tiny]) * 100_000, "byte view: ~1,000,000× apart");
});

test("the strip ladder keeps going while the BYTE ledger is over even though tokens already fit (field 190 413)", () => {
	// Token-fitting transcript whose image PAYLOAD is over a byte ceiling — the
	// exact shape of a relay 413: a small old frame, then a huge frame in the
	// PROTECTED tail. Tokens trivially fit, so only the byte ledger can force
	// the ladder past keep=2 into the protected tail (keep=1, keep=0).
	const shot = (text, kb) => ({ role: "toolResult", content: [{ type: "text", text }, { type: "image", data: "A".repeat(Math.floor(kb * 1024 * 4 / 3)), mimeType: "image/jpeg" }] });
	const messages = [user("巡检游戏画面"), shot("small-frame", 50), assistant("继续。"), shot("huge-frame", 300), assistant("继续。")];
	const tokenBudget = 1_000_000;
	// Token-only (old behaviour): keep=2 strips the one frame outside the tail and STOPS — the 300 KB tail frame survives.
	const a1 = { state: { messages: structuredClone(messages) } };
	assert.equal(stripImagesForOverflowRecovery(a1, 2, tokenBudget), 1, "token-only pass strips only the frame outside the tail");
	assert.equal(estimateImageBytes(a1.state.messages), 400 * 1024, "the oversized tail frame is kept when only tokens are measured");
	// Byte ceiling under the tail frame's weight: the ladder MUST enter the tail.
	const a2 = { state: { messages: structuredClone(messages) } };
	const ceiling = 100 * 1024;
	const stripped = stripImagesForOverflowRecovery(a2, 2, tokenBudget, ceiling);
	assert.equal(stripped, 2, "byte ceiling forces stripping the tail frame too (both frames gone)");
	assert.equal(estimateImageBytes(a2.state.messages), 0, "payload must land under the ceiling");
	assert.equal(a2.state.messages.reduce((a, m) => a + countImageParts(m), 0), 0);
	// A ceiling the transcript already meets must not strip anything from the tail.
	const a3 = { state: { messages: structuredClone(messages) } };
	assert.equal(stripImagesForOverflowRecovery(a3, 2, tokenBudget, 400 * 1024), 1, "comfortable byte ceiling keeps the tail frame");
	assert.equal(estimateImageBytes(a3.state.messages), 400 * 1024);
});

test("projection system messages carry the prompt in sections — CJK sections count at the CJK rate, not chars÷4 (review e7db0afd P2-A)", () => {
	const long = "预算门必须看见的真实员工提示，逐字计入计量。".repeat(400);
	const sys = { role: "system", content: [], sections: { preamble: long }, timestamp: Date.now() };
	const est = estimateMessageTokens(sys);
	assert.ok(est >= long.length * 0.9, `CJK sections must count at ~1 token/char (got ${est} for ${long.length} chars)`);
	assert.ok(est > (long.length / 4) * 2, "strictly above pi's chars÷4 under-count (the old blind spot)");
});
