/**
 * Full-passthrough guard for tool results (stub removal, 2026-12-01).
 *
 * Field incident: the byte-identical result stub (Hermes tool_guardrails port,
 * a02f237) kept a PROCESS-WIDE map with no conversation/turn boundary. A second
 * identical large payload — even in a different conversation days later — was
 * replaced by a reference to a tool_call_id the current model had never seen,
 * so task lists / ids silently vanished from tool output (field: Nova could not
 * read a scheduled task's id). This suite pins that the real withTelemetry
 * wrapper ALWAYS delivers the tool's full result, while still reporting the
 * progress fingerprint the conversation-scoped watchdog relies on.
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { after, test } from "node:test";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const dir = await mkdtemp(join(root, "node_modules/.tool-passthrough-test-"));
after(() => rm(dir, { recursive: true, force: true }));
const bundle = join(dir, "t.mjs");
await build({
	stdin: { contents: `export { withTelemetry } from "./src/engine/definition.ts";`, resolveDir: root, loader: "ts" },
	outfile: bundle, bundle: true, platform: "node", format: "esm", packages: "external", logLevel: "silent",
});
const { withTelemetry } = await import(pathToFileURL(bundle).href);

const BIG = "数据行".repeat(400); // well above the old 512-char stub threshold
const payload = (text) => ({ content: [{ type: "text", text }], details: { ok: true } });

function toolReturning(result, calls = []) {
	return {
		name: "read_file",
		description: "test",
		inputSchema: { type: "object", properties: {} },
		async execute(toolCallId, params) {
			calls.push(toolCallId);
			return typeof result === "function" ? result(toolCallId) : result;
		},
	};
}

test("byte-identical repeats are delivered in full, every time (no reference stub)", async () => {
	const events = [];
	const wrapped = withTelemetry(toolReturning(payload(BIG)), (e) => events.push(e));
	const first = await wrapped.execute("call-1", { path: "/a" });
	const second = await wrapped.execute("call-2", { path: "/a" });
	const third = await wrapped.execute("call-3", { path: "/a" });
	assert.equal(first.content[0].text, BIG, "first call delivers full content");
	assert.equal(second.content[0].text, BIG, "second identical call MUST still deliver full content");
	assert.equal(third.content[0].text, BIG, "third identical call MUST still deliver full content");
	assert.doesNotMatch(second.content[0].text, /逐字节相同|tool_call_id/, "no reference stub may appear");
	assert.equal(events.length, 3, "telemetry still fires for every call");
	assert.ok(events.every((e) => e.ok && e.fingerprint), "every call carries the watchdog fingerprint");
	assert.equal(events[0].fingerprint, events[2].fingerprint, "identical calls share a fingerprint — the watchdog still sees repetition");
});

test("a different conversation object gets full content even after identical calls elsewhere", async () => {
	// The old stub's map was process-wide: this second wrapper instance models a
	// different conversation calling the same tool with the same payload.
	const w1 = withTelemetry(toolReturning(payload(BIG)), () => {});
	await w1.execute("convA-1", { path: "/list" });
	const w2 = withTelemetry(toolReturning(payload(BIG)), () => {});
	const fresh = await w2.execute("convB-1", { path: "/list" });
	assert.equal(fresh.content[0].text, BIG, "a fresh conversation must receive the real payload, not a cross-conversation reference");
});

test("changed content, refusals and errors pass through unchanged", async () => {
	const events = [];
	let n = 0;
	const wrapped = withTelemetry(toolReturning(() => payload(BIG + String(++n))), (e) => events.push(e));
	const a = await wrapped.execute("c1", {});
	const b = await wrapped.execute("c2", {});
	assert.notEqual(a.content[0].text, b.content[0].text, "progress must be visible");

	const refused = { content: [{ type: "text", text: BIG }], details: { refused: true } };
	const rw = withTelemetry(toolReturning(refused), (e) => events.push(e));
	const r = await rw.execute("c3", {});
	assert.deepEqual(r, refused, "refusal text is actionable and untouched");
	assert.equal(events.at(-1).ok, false, "refusals are recorded as friction");

	const boom = new Error("boom");
	const ew = withTelemetry({
		name: "read_file", description: "t", inputSchema: { type: "object", properties: {} },
		async execute() { throw boom; },
	}, (e) => events.push(e));
	await assert.rejects(() => ew.execute("c4", {}), /boom/, "exceptions propagate unchanged");
	assert.equal(events.at(-1).ok, false, "failures are still instrumented");
	assert.ok(events.at(-1).fingerprint, "a throwing tool still carries a fingerprint");
});

test("multi-block and image results pass through untouched", async () => {
	const multi = { content: [{ type: "text", text: BIG }, { type: "text", text: BIG }] };
	const mw = withTelemetry(toolReturning(multi), () => {});
	await mw.execute("m1", {});
	assert.deepEqual(await mw.execute("m2", {}), multi, "multi-block results are never rewritten");
	const image = { content: [{ type: "image", data: "…" }] };
	const iw = withTelemetry(toolReturning(image), () => {});
	await iw.execute("i1", {});
	assert.deepEqual(await iw.execute("i2", {}), image, "image results are never rewritten");
});
