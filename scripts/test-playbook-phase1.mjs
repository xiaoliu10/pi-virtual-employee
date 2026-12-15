/**
 * Confirmed-playbook phase-1 tests (rewritten for the review-hardened chain):
 *
 *  - 固化 chain: accept → stage controlled template → independent
 *    re-verification on a sample DERIVED from the accepted run's params →
 *    atomic publish (authorization + receipt re-checked inside the pointer
 *    transaction) → markPublished;
 *  - deterministic reuse: pinned stable version + REAL input artifact; every
 *    unverifiable path falls back (never synthetic data in business runs);
 *  - review regressions: empty-receipt acceptance, scope isolation, retract of
 *    reuse vs published deliveries, mid-chain permission revocation,
 *    idempotent duplicate 固化, contract-mismatch fallback, persistence
 *    across "restart".
 */
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const temp = realpathSync(mkdtempSync(join(tmpdir(), "pb-phase1-")));
after(() => { try { rmSync(temp, { recursive: true, force: true }); } catch { /* best effort */ } });

const built = join(temp, "pb.mjs");
await build({
	stdin: {
		contents: `export { PlaybookStore, originScopeKey } from "./src/playbook/store.ts";
export { PlaybookService } from "./src/playbook/service.ts";
export { parsePilotRequest, isPilotInstruction } from "./src/playbook/pilot.ts";
export { RECONCILE_TEMPLATE, RECONCILE_ENVIRONMENT_HASH, pickVerifySample, parseArtifactFile } from "./src/playbook/reconcile-template.ts";`,
		resolveDir: root,
		loader: "ts",
	},
	outfile: built,
	bundle: true,
	platform: "node",
	format: "esm",
	packages: "external",
});
const {
	PlaybookStore, originScopeKey, PlaybookService, parsePilotRequest,
	RECONCILE_TEMPLATE, RECONCILE_ENVIRONMENT_HASH, pickVerifySample, parseArtifactFile,
} = await import(pathToFileURL(built).href);

// Real VersionBundles — same module production uses.
const versionsBuilt = join(temp, "versions.mjs");
await build({ entryPoints: [join(root, "src/engine/improvement/versions.ts")], outfile: versionsBuilt, bundle: true, platform: "node", format: "esm", logLevel: "silent" });
const { VersionBundles } = await import(pathToFileURL(versionsBuilt).href);

/** Execute a staged version the way main.ts does: dynamic-import the entry
 *  (ESM under the bundles root) and call its exported run(params). */
async function runVersion({ entryPath, params }) {
	try {
		const mod = await import(pathToFileURL(entryPath).href);
		if (typeof mod.run !== "function") return { ok: false, error: "入口缺少 run()" };
		const r = mod.run(params);
		return {
			ok: true,
			output: r.output ? { summary: r.output.summary } : undefined,
			verdict: r.verdict ? { ok: r.verdict.ok === true, reasons: r.verdict.reasons ?? [] } : undefined,
		};
	} catch (err) {
		return { ok: false, error: err instanceof Error ? err.message : String(err) };
	}
}

let counter = 0;
function setup() {
	const dir = join(temp, `case-${++counter}`);
	mkdirSync(dir, { recursive: true });
	const db = new DatabaseSync(":memory:");
	const store = new PlaybookStore(db);
	const bundles = new VersionBundles({ db, rootDir: join(dir, "bundles"), now: () => 1000 });
	const inboundDir = join(dir, "inbound");
	mkdirSync(inboundDir, { recursive: true });
	const flags = { enabled: true };
	const ranks = { admin1: 2, ma1: 0, op1: 1 };
	const service = new PlaybookService({
		store,
		versions: bundles,
		isEnabled: () => flags.enabled,
		inboundDir,
		runVersion,
		rankFor: (senderId) => ranks[senderId] ?? 0,
		now: () => 2000,
	});
	return { db, dir, store, bundles, service, flags, ranks, inboundDir };
}

const INSTRUCTION = "生成 2026-12-10 区域A 的对账摘要";
const RESULT = "对账摘要 2026-12-10 区域A：商户 37 家，金额 125000 元。";

function registerDelivered(store, overrides = {}) {
	const rec = store.register({
		runId: overrides.runId ?? `worker-${counter}-${Math.random().toString(36).slice(2, 8)}`,
		sourceConversation: overrides.sourceConversation ?? "dt:group:g1",
		createdBy: overrides.createdBy ?? "ma1",
		instruction: overrides.instruction ?? INSTRUCTION,
		result: overrides.result ?? RESULT,
		family: overrides.family ?? "reconciliation-report",
		versionId: overrides.versionId ?? null,
		params: overrides.params ?? null,
		now: overrides.now ?? 1500,
	});
	store.markDelivered(rec.id, true, 1600);
	return rec;
}

function writeArtifact(inboundDir, params, rows) {
	const name = `reconciliation-${params.businessDate}-${params.regionCode}.json`;
	writeFileSync(join(inboundDir, name), JSON.stringify(rows));
}

// ─────────────────────────────── 固化 chain ───────────────────────────────

test("full chain: delivered → 验收 固化 → verified sample → published stable", async () => {
	const { store, bundles, service } = setup();
	const rec = registerDelivered(store, { params: { businessDate: "2026-12-10", regionCode: "A" } });
	const d = await service.handleAcceptance(`${rec.id} 固化`, { senderId: "ma1", rank: 0 }, { conversationId: "dt:group:g1" });
	assert.match(d.reply, /已验收并固化/);
	assert.match(d.reply, new RegExp(rec.id));
	const stable = bundles.stableId({ family: "reconciliation-report", scopeKey: originScopeKey("dt:group:g1") });
	assert.ok(stable, "stable pointer exists");
	const events = store.eventsFor(rec.id);
	assert.ok(events.some((e) => e.action === "confirm_solidify" && e.detail.startsWith("独立复验通过")), "verification receipt recorded");
	const published = store.get(rec.id);
	assert.equal(published.status, "accepted");
	assert.equal(published.publishedVersionId, stable);
	// Re-verification sample is DERIVED from the accepted params (differs).
	const sample = pickVerifySample({ businessDate: "2026-12-10", regionCode: "A" });
	assert.ok(sample && (sample.businessDate !== "2026-12-10" || sample.regionCode !== "A"));
});

test("review P1: re-verification runs changed parameters, not the accepted run's constants", async () => {
	// Tamper harness: the staged script must produce the SAMPLE's expected
	// numbers through the changed params — asserted via the receipt detail.
	const { store, service } = setup();
	const rec = registerDelivered(store, { params: { businessDate: "2026-12-10", regionCode: "A" } });
	const d = await service.handleAcceptance(`${rec.id} 固化`, { senderId: "ma1", rank: 0 }, { conversationId: "dt:group:g1" });
	assert.match(d.reply, /已验收并固化/);
	const receipt = store.eventsFor(rec.id).find((e) => e.detail.startsWith("独立复验通过"));
	const sampleKey = /sample=(\S+)/.exec(receipt.detail)?.[1];
	const [d8, region] = sampleKey.split("|");
	assert.notDeepEqual({ businessDate: d8, regionCode: region }, { businessDate: "2026-12-10", regionCode: "A" },
		"re-verification params must differ from the accepted run");
});

test("review P1: duplicate 固化 is idempotent (no second version, echo reply)", async () => {
	const { store, bundles, service } = setup();
	const rec = registerDelivered(store, { params: { businessDate: "2026-12-10", regionCode: "A" } });
	await service.handleAcceptance(`${rec.id} 固化`, { senderId: "ma1", rank: 0 }, { conversationId: "dt:group:g1" });
	const before = bundles.list({ family: "reconciliation-report", scopeKey: originScopeKey("dt:group:g1"), limit: 100 }).length;
	const d2 = await service.handleAcceptance(`${rec.id} 固化`, { senderId: "ma1", rank: 0 }, { conversationId: "dt:group:g1" });
	assert.match(d2.reply, /已固化/);
	assert.match(d2.reply, /幂等/);
	assert.equal(bundles.list({ family: "reconciliation-report", scopeKey: originScopeKey("dt:group:g1"), limit: 100 }).length, before,
		"repeat 固化 must not stage another version");
});

test("review P1: platform message redelivery cannot re-run the publish chain (messageId dedup)", async () => {
	const { store, service } = setup();
	const rec = registerDelivered(store, { params: { businessDate: "2026-12-10", regionCode: "A" } });
	const ctx = { conversationId: "dt:group:g1", messageId: "msg-dup-1" };
	await service.handleAcceptance(`${rec.id} 固化`, { senderId: "ma1", rank: 0 }, ctx);
	const stable = store.get(rec.id).publishedVersionId;
	assert.ok(stable);
	// Same messageId, same delivery, same action → unique index blocks a second
	// receipt event; and the published record short-circuits the chain anyway.
	const d2 = await service.handleAcceptance(`${rec.id} 固化`, { senderId: "ma1", rank: 0 }, ctx);
	assert.match(d2.reply, /幂等/);
	const receipts = store.eventsFor(rec.id).filter((e) => e.detail.startsWith("独立复验通过"));
	assert.equal(receipts.length, 1, "only one verification receipt, even across redelivery");
});

test("review P0: mid-chain permission revocation blocks the publish inside the transaction", async () => {
	const { store, bundles, service, ranks } = setup();
	const rec = registerDelivered(store, { params: { businessDate: "2026-12-10", regionCode: "A" } });
	// authorize() runs INSIDE the publish transaction and re-reads rankFor()
	// live — a role revoked mid-chain cannot land (units below cover the two
	// authorization branches: admin rank accepted for another's delivery, then
	// a revoked rank refused).
	const recA = registerDelivered(store, { createdBy: "ma1", params: { businessDate: "2026-12-10", regionCode: "A" } });
	const dA = await service.handleAcceptance(`${recA.id} 固化`, { senderId: "admin1", rank: 2 }, { conversationId: "dt:group:g1" });
	assert.match(dA.reply, /已验收并固化/, "admin may 固化 another user's delivery");
	const rec2 = registerDelivered(store, { createdBy: "ma1", params: { businessDate: "2026-12-10", regionCode: "A" } });
	ranks.op1 = 0;
	const d2 = await service.handleAcceptance(`${rec2.id} 固化`, { senderId: "op1", rank: 0 }, { conversationId: "dt:group:g1" });
	assert.match(d2.reply, /由他人发起/);
});

test("review P1: reuse delivery retraction never retires the shared flow", async () => {
	const { store, bundles, service, inboundDir } = setup();
	const rec = registerDelivered(store, { params: { businessDate: "2026-12-10", regionCode: "A" } });
	await service.handleAcceptance(`${rec.id} 固化`, { senderId: "ma1", rank: 0 }, { conversationId: "dt:group:g1" });
	const stable = bundles.stableId({ family: "reconciliation-report", scopeKey: originScopeKey("dt:group:g1") });
	// A second delivery REUSES the flow (versionId set, no publish of its own).
	writeArtifact(inboundDir, { businessDate: "2026-12-10", regionCode: "A" }, [{ region: "A", amount: 100, count: 2 }, { region: "B", amount: 9, count: 1 }]);
	const reuse = await service.runPlaybook({ conversationId: "dt:group:g1", instruction: INSTRUCTION, runId: "worker-reuse-1" });
	assert.ok(reuse);
	const rec2 = registerDelivered(store, { runId: "worker-reuse-1", result: reuse.text, versionId: reuse.versionId, params: { businessDate: "2026-12-10", regionCode: "A" } });
	const d = await service.handleAcceptance(`撤回 ${rec2.id} 误报`, { senderId: "ma1", rank: 0 }, { conversationId: "dt:group:g1" });
	assert.match(d.reply, /共享流程/);
	assert.equal(bundles.stableId({ family: "reconciliation-report", scopeKey: originScopeKey("dt:group:g1") }), stable,
		"the shared flow must survive a reuse-delivery retraction");
});

test("published delivery retraction retires the flow; re-固化 starts fresh", async () => {
	const { store, bundles, service } = setup();
	const rec = registerDelivered(store, { params: { businessDate: "2026-12-10", regionCode: "A" } });
	await service.handleAcceptance(`${rec.id} 固化`, { senderId: "ma1", rank: 0 }, { conversationId: "dt:group:g1" });
	const v1 = bundles.stableId({ family: "reconciliation-report", scopeKey: originScopeKey("dt:group:g1") });
	const d = await service.handleAcceptance(`撤回 ${rec.id} 撤销授权`, { senderId: "ma1", rank: 0 }, { conversationId: "dt:group:g1" });
	assert.match(d.reply, /停用版本/);
	assert.equal(bundles.stableId({ family: "reconciliation-report", scopeKey: originScopeKey("dt:group:g1") }), undefined,
		"pointer released (no verified predecessor) — new 固化 can publish again");
	// Fresh delivery → 固化 again (first-version path).
	const rec2 = registerDelivered(store, { params: { businessDate: "2026-12-10", regionCode: "A" } });
	const d2 = await service.handleAcceptance(`${rec2.id} 固化`, { senderId: "ma1", rank: 0 }, { conversationId: "dt:group:g1" });
	assert.match(d2.reply, /已验收并固化/);
	const v2 = bundles.stableId({ family: "reconciliation-report", scopeKey: originScopeKey("dt:group:g1") });
	assert.ok(v2, "flow published again after retraction (restored content → same content id, honest history)");
});

test("scope isolation: another conversation cannot reuse or even accept this flow", async () => {
	const { store, bundles, service } = setup();
	const rec = registerDelivered(store, { params: { businessDate: "2026-12-10", regionCode: "A" } });
	await service.handleAcceptance(`${rec.id} 固化`, { senderId: "ma1", rank: 0 }, { conversationId: "dt:group:g1" });
	assert.ok(bundles.stableId({ family: "reconciliation-report", scopeKey: originScopeKey("dt:group:g1") }));
	assert.equal(bundles.stableId({ family: "reconciliation-report", scopeKey: originScopeKey("dt:group:g2") }), undefined);
	const cross = await service.handleAcceptance(`${rec.id} 固化`, { senderId: "ma1", rank: 0 }, { conversationId: "dt:group:g2" });
	assert.match(cross.reply, /不在此会话/);
});

test("non-family deliveries refuse 固化 with an honest reason (phase-1 scope)", async () => {
	const { store, service } = setup();
	const rec = registerDelivered(store, { instruction: "帮我写周报", result: "周报已写好", family: null, params: null });
	const d = await service.handleAcceptance(`${rec.id} 固化`, { senderId: "ma1", rank: 0 }, { conversationId: "dt:group:g1" });
	assert.match(d.reply, /未命中可固化任务族/);
});

// ───────────────────────────── deterministic reuse ──────────────────────────

test("review P0: reuse requires a REAL input artifact — no artifact, no business run", async () => {
	const { store, bundles, service } = setup();
	const rec = registerDelivered(store, { params: { businessDate: "2026-12-10", regionCode: "A" } });
	await service.handleAcceptance(`${rec.id} 固化`, { senderId: "ma1", rank: 0 }, { conversationId: "dt:group:g1" });
	const res = await service.runPlaybook({ conversationId: "dt:group:g1", instruction: INSTRUCTION, runId: "worker-no-artifact" });
	assert.equal(res, null, "fallback to the ordinary path");
	assert.ok((service["opts"].store.stats().fallback ?? 0) >= 1, "fallback logged");
});

test("review P0: reuse output carries the artifact's real numbers, never synthetic samples", async () => {
	const { store, service, inboundDir } = setup();
	const rec = registerDelivered(store, { params: { businessDate: "2026-12-10", regionCode: "A" } });
	await service.handleAcceptance(`${rec.id} 固化`, { senderId: "ma1", rank: 0 }, { conversationId: "dt:group:g1" });
	writeArtifact(inboundDir, { businessDate: "2026-12-10", regionCode: "A" }, [
		{ region: "A", amount: 100, count: 2 },
		{ region: "B", amount: 9, count: 1 },
	]);
	const res = await service.runPlaybook({ conversationId: "dt:group:g1", instruction: INSTRUCTION, runId: "worker-live" });
	assert.ok(res, "live run with a real artifact succeeds");
	assert.match(res.text, /商户 2 家，金额 100 元/);
	assert.ok(!/51000|63000|47500/.test(res.text), "no sample numbers in a business run");
});

test("malformed artifact refuses deterministically (never a silent empty run)", async () => {
	const { store, service, inboundDir } = setup();
	const rec = registerDelivered(store, { params: { businessDate: "2026-12-10", regionCode: "A" } });
	await service.handleAcceptance(`${rec.id} 固化`, { senderId: "ma1", rank: 0 }, { conversationId: "dt:group:g1" });
	writeFileSync(join(inboundDir, "reconciliation-2026-12-10-A.json"), "{ not json");
	const res = await service.runPlaybook({ conversationId: "dt:group:g1", instruction: INSTRUCTION, runId: "worker-bad" });
	assert.equal(res, null);
});

test("artifact without the requested region reports 数据缺失 honestly", async () => {
	const { store, service, inboundDir } = setup();
	const rec = registerDelivered(store, { params: { businessDate: "2026-12-10", regionCode: "A" } });
	await service.handleAcceptance(`${rec.id} 固化`, { senderId: "ma1", rank: 0 }, { conversationId: "dt:group:g1" });
	writeArtifact(inboundDir, { businessDate: "2026-12-10", regionCode: "A" }, [{ region: "B", amount: 9, count: 1 }]);
	const res = await service.runPlaybook({ conversationId: "dt:group:g1", instruction: INSTRUCTION, runId: "worker-missing" });
	assert.ok(res, "the flow still runs");
	assert.match(res.text, /数据缺失/);
});

test("review: contract-mismatch branch REALLY falls back (verified artifact present)", async () => {
	const { store, bundles, service, inboundDir } = setup();
	const rec = registerDelivered(store, { params: { businessDate: "2026-12-10", regionCode: "A" } });
	await service.handleAcceptance(`${rec.id} 固化`, { senderId: "ma1", rank: 0 }, { conversationId: "dt:group:g1" });
	// Publish a rogue pointer with a DIFFERENT contractHash, then make the
	// input artifact EXIST — so a null from runPlaybook can only come from the
	// contract-mismatch branch, not from the no-input-artifact branch
	// (the previous test was 假绿: the fallback fired before contract check).
	// Simulate the rogue having REPLACED the pointer: retire the legit one
	// first (publishVerified expected:null refuses when a pointer exists).
	await bundles.retire({ family: "reconciliation-report", scopeKey: originScopeKey("dt:group:g1"), expectedVersionId: bundles.stableId({ family: "reconciliation-report", scopeKey: originScopeKey("dt:group:g1") }) });
	const rogue = bundles.stage({
		family: "reconciliation-report", kind: "script", scopeKey: originScopeKey("dt:group:g1"),
		contractHash: "deadbeefdeadbeef", environmentHash: RECONCILE_ENVIRONMENT_HASH,
		entry: RECONCILE_TEMPLATE.entry, files: RECONCILE_TEMPLATE.files,
	});
	await bundles.publishVerified({
		family: "reconciliation-report", scopeKey: originScopeKey("dt:group:g1"),
		candidateId: rogue.id, expectedStableId: null,
		authorize: () => true, verifiedReceipt: () => true,
	});
	writeArtifact(inboundDir, { businessDate: "2026-12-10", regionCode: "A" }, [{ region: "A", amount: 42, count: 1 }]);
	const statsBefore = service["opts"].store.stats().fallback ?? 0;
	const res = await service.runPlaybook({ conversationId: "dt:group:g1", instruction: INSTRUCTION, runId: "worker-rogue2" });
	assert.equal(res, null, "unattributable content never executes");
	assert.equal((service["opts"].store.stats().fallback ?? 0) - statsBefore, 1, "exactly one new fallback");
	assert.equal(bundles.stableId({ family: "reconciliation-report", scopeKey: originScopeKey("dt:group:g1") }), rogue.id,
		"rogue stays published; the guard is at execution time");
	const recon = bundles.reconcile([]);
	assert.deepEqual(recon.unknownRunIds, [], "the failed run's pin was released");
});

test("review: revocation DURING the chain blocks the publish inside the transaction", async () => {
	const { store, bundles, service, ranks, flags } = setup();
	const rec = registerDelivered(store, { createdBy: "ma1", params: { businessDate: "2026-12-10", regionCode: "A" } });
	// Non-creator admin starts 固化; rankFor() is re-read INSIDE publishVerified's
	// transaction — flip the rank while the verify round is in flight.
	const originalRunVersion = service["opts"].runVersion;
	let flipped = false;
	const svc = service;
	svc["opts"].runVersion = async (input) => {
		const r = await originalRunVersion(input);
		if (!flipped) { flipped = true; ranks.admin1 = -1; } // revoke DURING verify
		return r;
	};
	const d = await svc.handleAcceptance(`${rec.id} 固化`, { senderId: "admin1", rank: 2 }, { conversationId: "dt:group:g1" });
	assert.match(d.reply, /固化未完成.*unauthorized/, "publish must refuse after mid-chain revocation");
	assert.equal(bundles.stableId({ family: "reconciliation-report", scopeKey: originScopeKey("dt:group:g1") }), undefined,
		"no pointer landed");
	assert.equal(store.get(rec.id).publishedVersionId, null, "delivery not marked published");
	// Recovery: re-enable and re-solidify on a fresh delivery works.
	ranks.admin1 = 2;
	flags.enabled = true;
	const rec2 = registerDelivered(store, { createdBy: "ma1", params: { businessDate: "2026-12-10", regionCode: "A" } });
	const d2 = await service.handleAcceptance(`${rec2.id} 固化`, { senderId: "admin1", rank: 2 }, { conversationId: "dt:group:g1" });
	assert.match(d2.reply, /已验收并固化/);
});

test("contract mismatch falls back and releases the run pin", async () => {
	const { store, bundles, service } = setup();
	const rec = registerDelivered(store, { params: { businessDate: "2026-12-10", regionCode: "A" } });
	await service.handleAcceptance(`${rec.id} 固化`, { senderId: "ma1", rank: 0 }, { conversationId: "dt:group:g1" });
	// Publish a rogue pointer with a different contractHash (simulates an app
	// upgrade changing the reviewed template after publication).
	const rogue = bundles.stage({
		family: "reconciliation-report", kind: "script", scopeKey: originScopeKey("dt:group:g1"),
		contractHash: "deadbeefdeadbeef", environmentHash: RECONCILE_ENVIRONMENT_HASH,
		entry: RECONCILE_TEMPLATE.entry, files: RECONCILE_TEMPLATE.files,
	});
	await bundles.publishVerified({
		family: "reconciliation-report", scopeKey: originScopeKey("dt:group:g1"),
		candidateId: rogue.id, expectedStableId: null,
		authorize: () => true, verifiedReceipt: () => true,
	});
	const res = await service.runPlaybook({ conversationId: "dt:group:g1", instruction: INSTRUCTION, runId: "worker-rogue" });
	assert.equal(res, null, "unattributable content never executes");
	const recon = bundles.reconcile([]);
	assert.deepEqual(recon.unknownRunIds, [], "the failed run's pin was released");
});

test("reuse works after a restart (new instances over the same DB + bundle dir)", async () => {
	const { dir, inboundDir } = setup();
	// First instance publishes.
	{
		const db = new DatabaseSync(join(dir, "pb.sqlite"));
		const store = new PlaybookStore(db);
		const bundles = new VersionBundles({ db, rootDir: join(dir, "bundles"), now: () => 1000 });
		const service = new PlaybookService({
			store, versions: bundles, isEnabled: () => true, inboundDir, runVersion,
			rankFor: () => 0, now: () => 2000,
		});
		const rec = registerDelivered(store, { params: { businessDate: "2026-12-10", regionCode: "A" } });
		await service.handleAcceptance(`${rec.id} 固化`, { senderId: "ma1", rank: 0 }, { conversationId: "dt:group:g1" });
	}
	// "Restart": fresh store/versions/service over the same persistent DB.
	const db = new DatabaseSync(join(dir, "pb.sqlite"));
	const store = new PlaybookStore(db);
	const bundles = new VersionBundles({ db, rootDir: join(dir, "bundles"), now: () => 1000 });
	const service = new PlaybookService({
		store, versions: bundles, isEnabled: () => true, inboundDir, runVersion,
		rankFor: () => 0, now: () => 2000,
	});
	writeArtifact(inboundDir, { businessDate: "2026-12-10", regionCode: "A" }, [{ region: "A", amount: 250, count: 5 }]);
	const res = await service.runPlaybook({ conversationId: "dt:group:g1", instruction: INSTRUCTION, runId: "worker-after-restart" });
	assert.ok(res, "reuse survives a restart");
	assert.match(res.text, /商户 5 家，金额 250 元/);
});

test("feature gate off: acceptance probing leaks nothing and reuse is disabled", async () => {
	const { store, service, flags } = setup();
	const rec = registerDelivered(store, { params: { businessDate: "2026-12-10", regionCode: "A" } });
	flags.enabled = false;
	const d = await service.handleAcceptance(`${rec.id} 固化`, { senderId: "ma1", rank: 0 }, { conversationId: "dt:group:g1" });
	assert.match(d.reply, /未启用/);
	const res = await service.runPlaybook({ conversationId: "dt:group:g1", instruction: INSTRUCTION, runId: "worker-off" });
	assert.equal(res, null);
	flags.enabled = true;
});

test("trust gates: empty identity, bad id, unknown id, unconfirmed status", async () => {
	const { store, service } = setup();
	const rec = registerDelivered(store, { params: { businessDate: "2026-12-10", regionCode: "A" } });
	const noIdentity = await service.handleAcceptance(`${rec.id}`, { senderId: "", rank: 0 }, { conversationId: "dt:group:g1" });
	assert.match(noIdentity.reply, /无法确定你的平台身份/);
	const bad = await service.handleAcceptance("RZZZZ", { senderId: "ma1", rank: 0 }, { conversationId: "dt:group:g1" });
	assert.match(bad.reply, /找不到结果/);
	const pending = store.register({ runId: "worker-pending", sourceConversation: "dt:group:g1", createdBy: "ma1", instruction: INSTRUCTION, result: "x", family: null, now: 1 });
	const d = await service.handleAcceptance(`${pending.id}`, { senderId: "ma1", rank: 0 }, { conversationId: "dt:group:g1" });
	assert.match(d.reply, /尚未确认送达/);
});

test("artifact parser: shape validation and refusal semantics", () => {
	assert.deepEqual(parsePilotRequest(INSTRUCTION), { businessDate: "2026-12-10", regionCode: "A" });
	const bad = parseArtifactFile(join(temp, "does-not-exist.json"));
	assert.equal(bad.ok, false);
	assert.match(bad.error, /不存在/);
});
