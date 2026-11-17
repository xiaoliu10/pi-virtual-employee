#!/usr/bin/env node
/**
 * RSI integration test: real ConfigStore + real ScriptEfficiencyService +
 * the REAL python analyzer CLI (resources/script-efficiency/scan_python.py).
 *
 * The fixture scripts are never executed — the "natural run" is simulated
 * through beginRun/finish (that is the contract: the optimizer observes runs,
 * it must never replay production scripts). Covers the wiring semantics the
 * parent integration owns:
 *   1. default OFF → beginRun is a no-op and does zero filesystem IO;
 *   2. ON → real analyzer/verify cycle applies the candidate (sleep line blanked);
 *   3. a later run of the optimized script re-analyzes to "no candidate" (idempotent);
 *   4. manual rollback restores the baseline bytes;
 *   5. a failing verifier keeps the old version (skipped, file untouched);
 *   6. disabling mid-flight discards the pending observation (epoch guard);
 *   7. a refused/killed run (finish skipped:true) records nothing and releases the lease.
 */
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { existsSync, realpathSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { mkdtemp, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
// Everything under node_modules/<dot-dir> stays out of git; realpath because
// the service rejects symlinked parent paths (/tmp is a symlink on macOS).
// NOTE: the esbuild bundle lives under node_modules, but the fixture SCRIPTS
// must NOT — the service deliberately refuses to optimize anything under
// node_modules (vendored code), so fixtures go to the OS temp dir.
const dir = realpathSync(await mkdtemp(join(root, "node_modules/.rsi-integration-")));
const fixtures = realpathSync(await mkdtemp(join(tmpdir(), "rsi-integration-")));
after(() => Promise.allSettled([rm(dir, { recursive: true, force: true }), rm(fixtures, { recursive: true, force: true })]));

const bundle = join(dir, "rsi-bundle.mjs");
await build({
	stdin: {
		contents: 'export { ConfigStore } from "./src/db/config-store.js"; export { ScriptEfficiencyService } from "./src/engine/script-efficiency/service.js";',
		resolveDir: root,
		loader: "ts",
	},
	outfile: bundle,
	bundle: true,
	platform: "node",
	format: "esm",
	packages: "external",
});
const { ConfigStore, ScriptEfficiencyService } = await import(pathToFileURL(bundle).href);

const analyzerPath = realpathSync(join(root, "resources", "script-efficiency", "scan_python.py"));
const fixtureDir = join(fixtures, "scripts");
mkdirSync(fixtureDir, { recursive: true });

function makeConfig() {
	const db = new DatabaseSync(":memory:");
	db.exec("CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
	return new ConfigStore(db);
}

function makeService(config, overrides = {}) {
	return new ScriptEfficiencyService({
		rootDir: join(dir, `storage-${Math.random().toString(36).slice(2, 8)}`),
		analyzerPath,
		pythonCommand: "python3",
		enabled: () => config.all().rsi.scriptEfficiency.enabled === true,
		subscribe: (listener) => config.subscribe(listener),
		...overrides,
	});
}

// Analyzer-eligible fixture (same shape as the analyzer lane's own tests).
function fixtureSource() {
	return [
		"import time",
		"from playwright.sync_api import sync_playwright, expect",
		"pw = sync_playwright().start()",
		"browser = pw.chromium.launch()",
		"page = browser.new_page()",
		"locator = page.locator('#ready')",
		"time.sleep(2)",
		"page.wait_for_selector('#ready', timeout=1000)",
		"print('业务: test-key')",
		"",
	].join("\n");
}

function makeScript(name, source = fixtureSource()) {
	const path = join(fixtureDir, name);
	writeFileSync(path, source, "utf8");
	return realpathSync(path);
}

async function waitFor(predicate, timeoutMs = 20_000, label = "condition") {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		if (predicate()) return;
		if (Date.now() > deadline) throw new Error(`timeout waiting for ${label}`);
		await new Promise((resolve) => setTimeout(resolve, 200));
	}
}

const sleepLine = "time.sleep(2)";

test("default OFF: beginRun is undefined and performs zero filesystem IO", () => {
	const config = makeConfig();
	assert.equal(config.all().rsi.scriptEfficiency.enabled, false);
	const service = makeService(config);
	const storage = join(dir, "storage-default-off");
	const quiet = new ScriptEfficiencyService({
		rootDir: storage,
		analyzerPath,
		pythonCommand: "python3",
		enabled: () => false,
	});
	const script = makeScript("off-check.py");
	const handleSync = quiet.beginRun({ scriptPath: script, conversationId: "c1", runId: "r1" });
	assert.ok(handleSync instanceof Promise);
	return handleSync.then((handle) => {
		assert.equal(handle, undefined);
		assert.equal(existsSync(storage), false, "disabled service must not create any storage");
		quiet.dispose();
		service.dispose();
	});
});

test("ON: real analyzer cycle applies the verified candidate (sleep line blanked)", async () => {
	const config = makeConfig();
	const service = makeService(config);
	const script = makeScript("job.py");
	config.update({ rsi: { scriptEfficiency: { enabled: true } } });

	const handle = await service.beginRun({ scriptPath: script, conversationId: "c1", runId: "r1" });
	assert.ok(handle, "enabled service must observe the run");
	handle.finish({ ok: true, durationMs: 42 });

	await waitFor(() => service.status().recent.some((r) => r.script === "job.py" && r.state === "applied"), 20_000, "applied record");
	const applied = readFileSync(script, "utf8");
	assert.ok(!applied.includes(sleepLine), "sleep line must be removed");
	assert.ok(applied.includes("page.wait_for_selector('#ready', timeout=1000)"), "guard must survive");
	assert.ok(applied.includes("print('业务: test-key')"), "business lines must survive");

	// (3) idempotent: analyzing the optimized source again yields no new candidate.
	const recordsBefore = service.status().recent.length;
	const handle2 = await service.beginRun({ scriptPath: script, conversationId: "c1", runId: "r2" });
	assert.ok(handle2);
	handle2.finish({ ok: true, durationMs: 13 });
	await new Promise((resolve) => setTimeout(resolve, 1500));
	assert.equal(readFileSync(script, "utf8"), applied, "optimized file must stay stable on re-runs");
	assert.ok(service.status().recent.length >= recordsBefore);

	// (4) manual rollback restores the exact baseline bytes.
	const appliedRecord = service.status().recent.find((r) => r.script === "job.py" && r.state === "applied");
	assert.ok(appliedRecord?.id, "applied record must carry the version id");
	const rollback = await service.rollback(appliedRecord.id);
	assert.equal(rollback.ok, true);
	assert.equal(readFileSync(script, "utf8"), fixtureSource(), "rollback must restore baseline bytes");
	service.dispose();
});

test("failing verifier keeps the old version (file untouched, state=skipped)", async () => {
	const config = makeConfig();
	const service = makeService(config, {
		verify: async () => ({ ok: false, reason: "forced-failure", checks: [] }),
	});
	const source = fixtureSource();
	const script = makeScript("guarded.py", source);
	config.update({ rsi: { scriptEfficiency: { enabled: true } } });

	const handle = await service.beginRun({ scriptPath: script, conversationId: "c1", runId: "r1" });
	assert.ok(handle);
	handle.finish({ ok: true, durationMs: 5 });
	await waitFor(() => service.status().recent.some((r) => r.script === "guarded.py" && r.state === "skipped" && r.reason === "verification-failed"), 20_000, "verification-failed record");
	assert.equal(readFileSync(script, "utf8"), source, "old version must be kept when verification fails");
	service.dispose();
});

test("disabling mid-flight discards the observation (no enqueue, no apply)", async () => {
	const config = makeConfig();
	const service = makeService(config);
	const source = fixtureSource();
	const script = makeScript("flightswitch.py", source);
	config.update({ rsi: { scriptEfficiency: { enabled: true } } });

	const handle = await service.beginRun({ scriptPath: script, conversationId: "c1", runId: "r1" });
	assert.ok(handle);
	// The run ends AFTER the switch went off — the synchronous epoch bump in the
	// config subscriber must make this observation a dead generation.
	config.update({ rsi: { scriptEfficiency: { enabled: false } } });
	handle.finish({ ok: true, durationMs: 4 });
	await new Promise((resolve) => setTimeout(resolve, 1500));
	assert.equal(readFileSync(script, "utf8"), source, "a dead-generation observation must never be applied");
	assert.ok(service.status().recent.every((r) => r.state !== "applied"), "no version may be applied after disable");
	service.dispose();
});

test("refused/killed runs (skipped finish) record nothing and release the lease", async () => {
	const config = makeConfig();
	const service = makeService(config);
	const script = makeScript("refused.py");
	config.update({ rsi: { scriptEfficiency: { enabled: true } } });

	const recordsBefore = service.status().recent.length;
	const handle = await service.beginRun({ scriptPath: script, conversationId: "c1", runId: "r1" });
	assert.ok(handle);
	handle.finish({ ok: false, durationMs: 1, skipped: true });
	assert.equal(service.status().recent.length, recordsBefore, "skipped finish must not add a record");

	// The lease must be released: a follow-up run still observes normally and
	// the worker may process this path again.
	const handle2 = await service.beginRun({ scriptPath: script, conversationId: "c1", runId: "r2" });
	assert.ok(handle2, "lease must be free after a skipped finish");
	handle2.finish({ ok: true, durationMs: 3 });
	await waitFor(() => service.status().recent.some((r) => r.script === "refused.py" && (r.state === "applied" || r.state === "skipped")), 20_000, "worker processed refused.py");
	service.dispose();
});

test("restart with switch OFF: persisted records stay discoverable and rollback still works (review F1)", async () => {
	const config = makeConfig();
	const rootDir = join(dir, `storage-restart-${Math.random().toString(36).slice(2, 8)}`);
	const first = new ScriptEfficiencyService({
		rootDir,
		analyzerPath,
		pythonCommand: "python3",
		enabled: () => config.all().rsi.scriptEfficiency.enabled === true,
		subscribe: (listener) => config.subscribe(listener),
	});
	const source = fixtureSource();
	const script = makeScript("restart.py", source);
	config.update({ rsi: { scriptEfficiency: { enabled: true } } });
	const handle = await first.beginRun({ scriptPath: script, conversationId: "c1", runId: "r1" });
	assert.ok(handle);
	handle.finish({ ok: true, durationMs: 7 });
	await waitFor(() => first.status().recent.some((r) => r.script === "restart.py" && r.state === "applied"), 20_000, "applied");
	assert.ok(!readFileSync(script, "utf8").includes(sleepLine));

	// "Restart": a brand-new service instance over the same storage, switch OFF
	// (this is the state after an app restart with rsi disabled). status() must
	// still surface the persisted records — otherwise the rollback id would be
	// undiscoverable through the only product surface (manage_settings rsi_status).
	first.dispose();
	const restarted = new ScriptEfficiencyService({
		rootDir,
		analyzerPath,
		pythonCommand: "python3",
		enabled: () => false,
	});
	assert.equal(restarted.status().enabled, false);
	const appliedRecord = restarted.status().recent.find((r) => r.script === "restart.py" && r.state === "applied");
	assert.ok(appliedRecord?.id, "persisted recent must be visible while disabled after restart");
	const rollback = await restarted.rollback(appliedRecord.id);
	assert.equal(rollback.ok, true, "rollback must work while disabled (user ruling)");
	assert.equal(readFileSync(script, "utf8"), source);
	restarted.dispose();
});

test("armed rollback is not consumed by a later ok run (review F8)", async () => {
	const config = makeConfig();
	const service = makeService(config);
	const source = fixtureSource();
	const script = makeScript("armguard.py", source);
	config.update({ rsi: { scriptEfficiency: { enabled: true } } });

	const setup = await service.beginRun({ scriptPath: script, conversationId: "c1", runId: "r1" });
	assert.ok(setup);
	setup.finish({ ok: true, durationMs: 5 });
	await waitFor(() => service.status().recent.some((r) => r.script === "armguard.py" && r.state === "applied"), 20_000, "applied");
	const candidate = readFileSync(script, "utf8");

	// Two overlapping runs: the first FAILS (arms the auto-rollback, lease still
	// held by the second), the second SUCCEEDS. The armed rollback must survive
	// the ok run (file stays candidate) and only fire on a real later failure.
	const runA = await service.beginRun({ scriptPath: script, conversationId: "c1", runId: "rA" });
	const runB = await service.beginRun({ scriptPath: script, conversationId: "c1", runId: "rB" });
	assert.ok(runA && runB);
	runA.finish({ ok: false, durationMs: 3 });
	runB.finish({ ok: true, durationMs: 3 });
	await new Promise((resolve) => setTimeout(resolve, 1200));
	assert.equal(readFileSync(script, "utf8"), candidate, "a later OK run must not consume the armed rollback");

	// The next genuine failure restores the baseline.
	const runC = await service.beginRun({ scriptPath: script, conversationId: "c1", runId: "rC" });
	assert.ok(runC);
	runC.finish({ ok: false, durationMs: 2 });
	await waitFor(() => service.status().recent.some((r) => r.script === "armguard.py" && r.state === "rolled-back" && r.reason === "later-natural-run-failed"), 20_000, "rollback on later failure");
	assert.equal(readFileSync(script, "utf8"), source);
	service.dispose();
});

test("natural failure after an applied candidate arms the automatic rollback", async () => {
	const config = makeConfig();
	const service = makeService(config);
	const source = fixtureSource();
	const script = makeScript("autorestore.py", source);
	config.update({ rsi: { scriptEfficiency: { enabled: true } } });

	const handle = await service.beginRun({ scriptPath: script, conversationId: "c1", runId: "r1" });
	assert.ok(handle);
	handle.finish({ ok: true, durationMs: 6 });
	await waitFor(() => service.status().recent.some((r) => r.script === "autorestore.py" && r.state === "applied"), 20_000, "applied");
	assert.ok(!readFileSync(script, "utf8").includes(sleepLine));

	// A LATER natural failure of the same script rolls the applied candidate back
	// (hash-guarded: the service never replays anything — it restores the backup).
	const handle2 = await service.beginRun({ scriptPath: script, conversationId: "c1", runId: "r2" });
	assert.ok(handle2);
	handle2.finish({ ok: false, durationMs: 9 });
	await waitFor(() => service.status().recent.some((r) => r.script === "autorestore.py" && r.state === "rolled-back" && r.reason === "later-natural-run-failed"), 20_000, "auto rollback");
	assert.equal(readFileSync(script, "utf8"), source, "automatic rollback must restore baseline bytes");
	service.dispose();
});
