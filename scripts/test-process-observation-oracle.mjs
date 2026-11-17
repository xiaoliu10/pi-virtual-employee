import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const workDir = await mkdtemp(join(root, "node_modules/.process-observation-oracle-"));
after(() => rm(workDir, { recursive: true, force: true }));
await build({
	stdin: {
		contents: 'export { CommandSession } from "./src/engine/command-session.ts"; export { ProcessObservationOracle } from "./src/engine/improvement/process-observation-oracle.ts";',
		resolveDir: root,
		loader: "ts",
	},
	outfile: join(workDir, "oracle.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	packages: "external",
});
const { CommandSession, ProcessObservationOracle } = await import(pathToFileURL(join(workDir, "oracle.mjs")).href);

// IPC controls real pipe writes without relying on child scheduling or chunk sizes.
const childSource = `
process.on("message", ({ text, bytes, stream = "stdout", end, code = 0 }) => {
	if (end) { process.exitCode = code; process.disconnect(); return; }
	process[stream].write(bytes ? Buffer.from(bytes) : text, () => process.send("written"));
});
`;

async function until(predicate) {
	const expires = Date.now() + 5000;
	while (!predicate()) {
		assert.ok(Date.now() < expires, "real subprocess observation arrived within 5 seconds");
		await delay(5);
	}
}

function fixture(t, observer, killTree, timeoutSec = 0) {
	const child = spawn(process.execPath, ["-e", childSource], { stdio: ["ignore", "pipe", "pipe", "ipc"] });
	const closed = new Promise((resolve) => child.once("close", resolve));
	const session = new CommandSession(child, timeoutSec, killTree ?? (() => child.kill()), observer);
	t.after(async () => {
		if (child.exitCode === null && child.signalCode === null) child.kill();
		await closed;
	});
	return {
		child, session, closed,
		write: (input) => new Promise((resolve, reject) => {
			child.once("message", resolve);
			child.send(input, (error) => { if (error) reject(error); });
		}),
		end: (code = 0) => child.send({ end: true, code }),
	};
}

function compare(session, oracle, requests) {
	for (const offset of requests) {
		const actual = session.readLog(offset);
		const requested = offset ?? Math.max(oracle.state().retainedFrom, oracle.state().totalBytes - 32000);
		assert.deepEqual(oracle.page(requested), actual, `independent page matches at ${offset}`);
		assert.equal(oracle.verify(actual, requested), true);
	}
}

test("CommandSession observes actual start, both drained streams and nonzero physical close", async (t) => {
	const oracle = new ProcessObservationOracle();
	const events = [];
	let session;
	const proc = fixture(t, {
		append(text) {
			assert.ok(session.readLog(0).totalBytes >= Buffer.byteLength(text), "production append occurs first");
			oracle.append(text);
			events.push(text);
		},
		closed() {
			assert.equal(session.status, "exited", "original finish precedes physical-close notification");
			oracle.closed();
			events.push("closed");
		},
	});
	session = proc.session;
	assert.deepEqual(oracle.state(), { totalBytes: 0, retainedFrom: 0, closed: false });
	await session.started;
	assert.ok(session.pid);
	assert.equal(session.status, "running");
	const early = "START: user action required\n";
	await proc.write({ text: early, stream: "stderr" });
	await until(() => oracle.state().totalBytes === Buffer.byteLength(early));
	const body = "a".repeat(31970) + "中🙂é".repeat(6000);
	await proc.write({ text: body });
	await until(() => oracle.state().totalBytes === Buffer.byteLength(early + body));
	compare(session, oracle, [undefined, 0, 1, 31999, 32000, 32001, 32002, 32003, Number.MAX_SAFE_INTEGER]);
	assert.ok(session.readLog().offset > 0, "legacy omitted offset skips the retained early diagnostic");
	assert.equal(oracle.page(0).output.startsWith(early), true);
	assert.deepEqual(oracle.page(0), oracle.page(0), "repeat reads do not consume bytes");
	let cursor = 0;
	let drained = "";
	do {
		const page = oracle.page(cursor);
		drained += page.output;
		cursor = page.nextOffset;
	} while (cursor < oracle.state().totalBytes);
	assert.equal(drained, early + body);
	await proc.write({ text: "final stderr\n", stream: "stderr" });
	proc.end(7);
	await proc.closed;
	await session.completed;
	assert.equal(session.code, 7);
	assert.equal(oracle.state().closed, true);
	assert.equal(events.at(-1), "closed");
	assert.equal(events.slice(0, -1).join(""), early + body + "final stderr\n");
	compare(session, oracle, [undefined, 0, cursor]);
});

test("CommandSession decoder split Unicode and final incomplete stderr reach the oracle exactly", async (t) => {
	const oracle = new ProcessObservationOracle();
	const { session, write, end, closed } = fixture(t, oracle);
	await session.started;
	await write({ bytes: [0xe4] });
	assert.equal(oracle.state().totalBytes, 0, "incomplete stdout is not an append");
	await write({ bytes: [0xb8, 0xad] });
	await until(() => oracle.state().totalBytes === 3);
	await write({ bytes: [0xf0, 0x9f], stream: "stderr" });
	end();
	await closed;
	assert.equal(oracle.page(0).output, "中�");
	assert.equal(oracle.state().totalBytes, 6);
	compare(session, oracle, [0, 1, 2, 3, 4, 5, 6, undefined]);
});

test("stop resolves completed before physical close; subsequent decoded output is still observed", async (t) => {
	const oracle = new ProcessObservationOracle();
	let killedPid;
	let closes = 0;
	const { session, write, end, closed } = fixture(t, {
		append: (text) => oracle.append(text),
		closed: () => { closes++; oracle.closed(); },
	}, (pid) => { killedPid = pid; });
	await session.started;
	session.stop();
	await session.completed;
	assert.equal(session.status, "killed");
	assert.equal(killedPid, session.pid);
	assert.equal(oracle.state().closed, false);
	assert.equal(closes, 0);
	await write({ text: "drained after stop", stream: "stderr" });
	await until(() => oracle.state().totalBytes > 0);
	end();
	await closed;
	assert.equal(oracle.state().closed, true);
	assert.equal(closes, 1);
	assert.equal(session.status, "killed");
	assert.equal(oracle.page(0).output, "drained after stop");
	compare(session, oracle, [0, undefined]);
});

test("real killed and timed-out children notify close once after completed", async (t) => {
	for (const status of ["killed", "timed_out"]) {
		let closes = 0;
		const oracle = new ProcessObservationOracle();
		const { session, closed } = fixture(t, {
			append: (text) => oracle.append(text),
			closed: () => { closes++; oracle.closed(); },
		}, undefined, status === "timed_out" ? 0.05 : 0);
		await session.started;
		if (status === "killed") session.stop();
		await session.completed;
		assert.equal(session.status, status);
		await closed;
		assert.equal(closes, 1);
		assert.equal(oracle.state().closed, true);
	}
});

test("failed spawn completes and eventually notifies actual close exactly once", async () => {
	const oracle = new ProcessObservationOracle();
	let closes = 0;
	const child = spawn(join(workDir, "does-not-exist"));
	const closed = new Promise((resolve) => child.once("close", resolve));
	const session = new CommandSession(child, 0, () => {}, {
		append: (text) => oracle.append(text),
		closed: () => { closes++; oracle.closed(); },
	});
	await session.started;
	await session.completed;
	await closed;
	assert.equal(session.status, "failed");
	assert.equal(closes, 1);
	assert.equal(oracle.state().closed, true);
	assert.match(oracle.page(0).output, /ENOENT/);
	compare(session, oracle, [0, undefined]);
});

test("throwing passive callbacks cannot break append, completion or later close listeners", async (t) => {
	let appends = 0;
	let closes = 0;
	const { child, session, write, end, closed } = fixture(t, {
		append() { appends++; throw new Error("observer append failure"); },
		closed() { closes++; throw new Error("observer close failure"); },
	});
	let laterClose = false;
	child.once("close", () => { laterClose = true; });
	await session.started;
	await write({ text: "still supervised" });
	end();
	await closed;
	await session.completed;
	assert.equal(appends, 1);
	assert.equal(closes, 1);
	assert.equal(laterClose, true);
	assert.equal(session.status, "exited");
	assert.equal(session.readLog(0).output, "still supervised");
});

test("optional observer preserves omitted-offset latest reads, explicit pages and cancelled waits", async (t) => {
	const { session, write, end, closed } = fixture(t);
	await session.started;
	await write({ text: "x".repeat(40000) });
	await until(() => session.readLog(0).totalBytes === 40000);
	assert.equal(session.readLog().offset, 8000);
	assert.equal(session.readLog().output.length, 32000);
	assert.equal(session.readLog(0).offset, 0);
	assert.equal(session.readLog(0).hasMore, true);
	const controller = new AbortController();
	const pending = session.wait(60, controller.signal);
	controller.abort();
	await pending;
	await session.wait(0);
	await session.wait(60, controller.signal);
	assert.equal(session.status, "running");
	end();
	await closed;
	await session.wait(60);
	assert.equal(session.status, "exited");
});

test("empty real process closes without inventing output or consuming reads", async (t) => {
	const oracle = new ProcessObservationOracle();
	const { session, end, closed } = fixture(t, oracle);
	await session.started;
	assert.equal(oracle.state().closed, false);
	end();
	await closed;
	assert.deepEqual(oracle.state(), { totalBytes: 0, retainedFrom: 0, closed: true });
	compare(session, oracle, [0, undefined]);
	const page = oracle.page(0);
	assert.equal(page.output, "");
	assert.equal(page.hasMore, false);
	assert.deepEqual(oracle.page(0), page);
});

test("real process retention overflow exposes the exact gap and Unicode boundaries", async (t) => {
	const oracle = new ProcessObservationOracle();
	const { session, write, end, closed } = fixture(t, oracle);
	await session.started;
	const text = "early diagnostic\n" + "中🙂é".repeat(45000) + "tail";
	await write({ text });
	end();
	await closed;
	const total = Buffer.byteLength(text);
	assert.deepEqual(oracle.state(), { totalBytes: total, retainedFrom: total - 256000, closed: true });
	compare(session, oracle, [undefined, 0, total - 256001, total - 256000, total - 255999, total - 31999, total, total + 1]);
	assert.equal(oracle.page(0).truncated, true);
	assert.ok(oracle.page(0).offset >= total - 256000);
	assert.equal(oracle.page(0).output.includes("�"), false);
});

test("independent oracle agrees with frozen codepoint expectations across sampled offsets and retention wraps", () => {
	const oracle = new ProcessObservationOracle();
	let text = "";
	// Independent fixture expectation uses full string code points and absolute byte ranges.
	for (const addition of ["", "Aé中🙂\ud800Z", "ab中🙂é".repeat(31000), "🙂".repeat(70000), "last"]) {
		oracle.append(addition);
		text += Buffer.from(addition).toString("utf8");
		const total = Buffer.byteLength(text);
		const retainedFrom = Math.max(0, total - 256000);
		const boundaries = [0];
		for (const point of text) boundaries.push(boundaries.at(-1) + Buffer.byteLength(point));
		const requests = new Set([0, total, total + 100, ...Array.from({ length: 50 }, (_, i) => Math.max(0, retainedFrom - 3 + i)), ...Array.from({ length: 30 }, (_, i) => Math.max(0, total - 32010 + i))]);
		for (const requested of requests) {
			const start = boundaries.find((offset) => offset >= Math.min(total, Math.max(retainedFrom, requested)));
			const end = boundaries.findLast((offset) => offset >= start && offset <= start + 32000);
			const expected = {
				output: Buffer.from(text).subarray(start, end).toString("utf8"),
				offset: start, nextOffset: end, totalBytes: total,
				truncated: requested < retainedFrom, hasMore: end < total,
			};
			assert.deepEqual(oracle.page(requested), expected);
			assert.equal(oracle.verify(expected, requested), true);
		}
	}
});

test("verify rejects forged text, metadata, missing fields, aliases, stale pages and hostile objects", () => {
	const oracle = new ProcessObservationOracle();
	oracle.append("test-key sekret\n中🙂" + "a".repeat(40000));
	const page = oracle.page(0);
	for (const [key, value] of Object.entries(page)) {
		const forged = { ...page, [key]: typeof value === "string" ? value + "x" : typeof value === "number" ? value + 1 : !value };
		assert.equal(oracle.verify(forged, 0), false, `reject altered ${key}`);
		const missing = { ...page };
		delete missing[key];
		assert.equal(oracle.verify(missing, 0), false, `reject missing ${key}`);
	}
	assert.equal(oracle.verify({ ...page, token: "forged" }, 0), false);
	assert.equal(oracle.verify({ ...page, [Symbol("token")]: true }, 0), false);
	assert.equal(oracle.verify(Object.create(page), 0), false);
	let getterCalled = false;
	const accessor = { ...page };
	Object.defineProperty(accessor, "output", { get() { getterCalled = true; return page.output; } });
	assert.equal(oracle.verify(accessor, 0), false);
	assert.equal(getterCalled, false);
	const { proxy, revoke } = Proxy.revocable({}, {});
	revoke();
	for (const invalid of [null, undefined, "text", [], proxy]) assert.equal(oracle.verify(invalid, 0), false);
	page.output = "mutated";
	assert.notEqual(oracle.page(0).output, "mutated", "returned pages do not alias private data");
	const state = oracle.state();
	state.totalBytes = 0;
	assert.ok(oracle.state().totalBytes > 0);
	const stale = oracle.page(0);
	oracle.append("new");
	assert.equal(oracle.verify(stale, 0), false);
	assert.equal(oracle.verify(oracle.page(1), 0), false);
});

test("empty and disposed oracle remain bounded and invalid offsets fail closed", () => {
	const oracle = new ProcessObservationOracle();
	const empty = { output: "", offset: 0, nextOffset: 0, totalBytes: 0, truncated: false, hasMore: false };
	assert.deepEqual(oracle.page(0), empty);
	assert.deepEqual(oracle.page(Number.MAX_SAFE_INTEGER), empty);
	for (const offset of [-1, 0.5, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1, undefined, "0"]) {
		assert.throws(() => oracle.page(offset), RangeError);
		assert.equal(oracle.verify(empty, offset), false);
	}
	oracle.append("private output");
	oracle.dispose();
	oracle.dispose();
	oracle.append("cannot resurrect");
	oracle.closed();
	assert.deepEqual(oracle.state(), { totalBytes: 0, retainedFrom: 0, closed: false });
	assert.throws(() => oracle.page(0), /disposed/);
	assert.equal(oracle.verify(empty, 0), false);
});
