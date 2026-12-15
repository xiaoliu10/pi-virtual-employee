/**
 * Confirmed-playbook phase-1 tests: acceptance chain, template verification,
 * candidate staging → independent re-verification → publish → reuse across a
 * "restart" (new service instance over the same DB), plus negative paths
 * (identity, visibility, idempotency, retract, missing data).
 */
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync, writeFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";
import { build } from "esbuild";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const temp = realpathSync(mkdtempSync(join(tmpdir(), "pb-phase1-")));
after(() => { try { rmSync(temp, { recursive: true, force: true }); } catch { /* best effort */ } });

const built = join(temp, "pb.mjs");
await build({
	stdin: {
		contents: `export { PlaybookStore } from "./src/playbook/store.ts";
export { PlaybookService, parseReconcileParams } from "./src/playbook/service.ts";
export { runReconcile, verifyReconcileOutput, RECONCILE_TEMPLATE, FIXTURES } from "./src/playbook/reconcile-template.ts";`,
		resolveDir: root,
		loader: "ts",
	},
	outfile: built,
	bundle: true,
	platform: "node",
	format: "esm",
	packages: "external",
});
const { PlaybookStore, PlaybookService, parseReconcileParams, runReconcile, verifyReconcileOutput, RECONCILE_TEMPLATE, FIXTURES } =
	await import(pathToFileURL(built).href);

// VersionBundles is real (same module production uses).
const versionsBuilt = join(temp, "versions.mjs");
await build({ entryPoints: [join(root, "src/engine/improvement/versions.ts")], outfile: versionsBuilt, bundle: true, platform: "node", format: "esm" });
const { VersionBundles } = await import(pathToFileURL(versionsBuilt).href);

/** Execute the staged candidate the way production will: the version's own
 *  script, params through a file, output parsed defensively. */
let execSeq = 0;
function execTemplate(version, params) {
	try {
		// Params file OUTSIDE the bundle dir: an extra file inside would break
		// VersionBundles.verify() (unexpected-file check) — mirrors production.
		const paramsFile = join(temp, `exec-params-${++execSeq}.json`);
		writeFileSync(paramsFile, JSON.stringify(params));
		const out = execFileSync(process.execPath, [join(version.rootDir, version.entry), "--params-file", paramsFile], { encoding: "utf8" });
		const parsed = JSON.parse(out.trim());
		if (!parsed || !parsed.output) return { ok: false, error: "no output" };
		if (parsed.verdict && parsed.verdict.ok !== true) return { ok: false, error: (parsed.verdict.reasons ?? []).join("; ") };
		if (parsed.output.missing) return { ok: false, error: "数据缺失（如实报告，不计为成功）" };
		return { ok: true, output: parsed.output.summary };
	} catch (err) {
		return { ok: false, error: err instanceof Error ? err.message : String(err) };
	}
}

let counter = 0;
function setup() {
	const dir = join(temp, `case-${++counter}`);
	const db = new DatabaseSync(":memory:");
	const store = new PlaybookStore(db);
	const bundles = new VersionBundles({ db, rootDir: join(dir, "bundles"), now: () => 1000 });
	const flags = { enabled: true };
	const service = new PlaybookService({
		store, bundles, runCandidate: async ({ version, params }) => execTemplate(version, params),
		now: () => 2000,
		roleRank: (senderId) => (senderId === "admin1" ? 2 : senderId === "ma1" ? 0 : 1),
		isEnabled: () => flags.enabled,
	});
	return { db, dir, store, bundles, service, flags };
}

function registerDelivered(store, overrides = {}) {
	const rec = store.register({
		runId: overrides.runId ?? `worker-${counter}-${Math.random().toString(36).slice(2, 8)}`,
		sourceConversation: overrides.sourceConversation ?? "dt:group:g1",
		createdBy: overrides.createdBy ?? "ma1",
		instruction: overrides.instruction ?? "生成 2026-12-10 区域A 的对账摘要",
		result: overrides.result ?? "对账摘要 2026-12-10 区域A：商户 37 家，金额 125000 元。",
		family: overrides.family ?? null,
		now: overrides.now ?? 1500,
	});
	store.markDelivered(rec.id, true, 1600);
	return rec;
}

test("delivery registration mints stable short ids and only ok:true opens acceptance", () => {
	const { store } = setup();
	const rec = store.register({ runId: "worker-1", sourceConversation: "dt:group:g1", createdBy: "ma1", instruction: "x", result: "y", now: 1 });
	assert.match(rec.id, /^R[A-Z0-9]{4}$/);
	assert.equal(store.isOpenForAcceptance(rec), false, "registered but not delivered");
	const failed = store.markDelivered(rec.id, false, 2);
	assert.equal(store.isOpenForAcceptance(failed), false, "failed push must NOT open acceptance");
	const rec2 = store.register({ runId: "worker-2", sourceConversation: "dt:group:g1", createdBy: "ma1", instruction: "x", result: "y", now: 3 });
	const ok = store.markDelivered(rec2.id, true, 4);
	assert.equal(store.isOpenForAcceptance(ok), true);
});

test("template computes and verifies the pilot sample, including missing data", () => {
	const a = runReconcile({ businessDate: "2026-12-10", regionCode: "A" });
	assert.equal(a.totalAmount, 125000);
	assert.equal(a.totalCount, 37);
	assert.equal(verifyReconcileOutput({ businessDate: "2026-12-10", regionCode: "A" }, a).ok, true);
	const missing = runReconcile({ businessDate: "2026-12-12", regionCode: "A" });
	assert.equal(missing.missing, true, "no fixture row → missing, never success");
	assert.equal(verifyReconcileOutput({ businessDate: "2026-12-12", regionCode: "A" }, missing).ok, true);
	const wrong = { ...a, totalAmount: 999 };
	assert.equal(verifyReconcileOutput({ businessDate: "2026-12-10", regionCode: "A" }, wrong).ok, false);
	// Independent re-verification sample: changed date AND region.
	const b = runReconcile({ businessDate: "2026-12-11", regionCode: "B" });
	assert.equal(b.totalAmount, 142300);
	assert.equal(b.totalCount, 44);
	assert.equal(verifyReconcileOutput({ businessDate: "2026-12-11", regionCode: "B" }, b).ok, true);
	assert.ok(Object.keys(FIXTURES).length >= 2);
});

test("staged bundle's own script reproduces the reference implementation", () => {
	const { service, bundles } = setup();
	const version = bundles.stage({
		family: "reconciliation-report", kind: "script", scopeKey: "profile:pilot",
		contractHash: RECONCILE_TEMPLATE.contractHash, environmentHash: "local",
		entry: RECONCILE_TEMPLATE.entry, files: RECONCILE_TEMPLATE.files,
	});
	const viaBundle = execTemplate(version, { businessDate: "2026-12-10", regionCode: "A" });
	assert.equal(viaBundle.ok, true, viaBundle.error);
	assert.match(viaBundle.output, /商户 37 家，金额 125000 元/);
	const missingRun = execTemplate(version, { businessDate: "2026-01-01", regionCode: "A" });
	assert.equal(missingRun.ok, false, "缺数据必须判为未通过，不是成功");
	assert.ok(service);
});

test("parameter contract rejects bad dates and unauthorized regions", () => {
	assert.equal(parseReconcileParams({ businessDate: "2026/12/10", regionCode: "A" }).ok, false);
	assert.equal(parseReconcileParams({ businessDate: "2026-12-1", regionCode: "A" }).ok, false);
	assert.equal(parseReconcileParams({ businessDate: "2026-12-10", regionCode: "Z" }).ok, false);
	const good = parseReconcileParams({ businessDate: " 2026-12-10 ", regionCode: "B" });
	assert.equal(good.ok, true);
	if (good.ok) assert.deepEqual(good.params, { businessDate: "2026-12-10", regionCode: "B" });
});

test("acceptance requires identity and visibility, is idempotent, retract is terminal", async () => {
	const { store, service } = setup();
	const rec = registerDelivered(store);
	assert.match(await service.handleAcceptance({ rawArg: `${rec.id} 固化`, actor: undefined, conversationId: "dt:group:g1" }), /平台验证身份/);
	assert.match(await service.handleAcceptance({ rawArg: rec.id, actor: { senderId: "ma1", chatType: "single" }, conversationId: "dt:other" }), /不属于当前会话/);
	assert.match(await service.handleAcceptance({ rawArg: "RZZZ", actor: { senderId: "ma1", chatType: "single" }, conversationId: "dt:group:g1" }), /未找到结果编号/);
	assert.match(await service.handleAcceptance({ rawArg: rec.id, actor: { senderId: "ma1", chatType: "single" }, conversationId: "dt:group:g1" }), /已确认验收/);
	assert.match(await service.handleAcceptance({ rawArg: rec.id, actor: { senderId: "ma1", chatType: "single" }, conversationId: "dt:group:g1" }), /已验收过/);
	assert.match(await service.handleAcceptance({ rawArg: `${rec.id} 撤回`, actor: { senderId: "ma1", chatType: "single" }, conversationId: "dt:group:g1" }), /已撤回/);
	assert.match(await service.handleAcceptance({ rawArg: `${rec.id} 撤回`, actor: { senderId: "ma1", chatType: "single" }, conversationId: "dt:group:g1" }), /已处于撤回状态/);
	assert.match(await service.handleAcceptance({ rawArg: rec.id, actor: { senderId: "ma1", chatType: "single" }, conversationId: "dt:group:g1" }), /不可验收/);
	const events = store.eventsFor(rec.id);
	assert.deepEqual(events.map((e) => e.action), ["confirm", "retract"]);
});

test("non-creator viewer cannot accept; admin in the source session can", async () => {
	const { store, service } = setup();
	const rec = registerDelivered(store);
	assert.match(await service.handleAcceptance({ rawArg: rec.id, actor: { senderId: "randomuser", chatType: "group" }, conversationId: "dt:group:g1" }), /仅任务发起人或管理员/);
	assert.match(await service.handleAcceptance({ rawArg: rec.id, actor: { senderId: "admin1", chatType: "group" }, conversationId: "dt:group:g1" }), /已确认验收/);
	assert.equal(store.get(rec.id).acceptedBy, "admin1");
});

test("固化 → candidate → independent re-verify (changed params) → stable publish → reuse across restart", async () => {
	const { db, dir, store, bundles, service } = setup();
	const rec = registerDelivered(store);
	const reply = await service.handleAcceptance({ rawArg: `${rec.id} 固化`, actor: { senderId: "ma1", chatType: "single" }, conversationId: "dt:group:g1" });
	assert.match(reply, /已固化/);
	assert.match(reply, /独立复验通过（换参数 2026-12-11 区域B）/);
	assert.match(reply, /已发布为稳定版本/);
	const stable = service.stableVersion();
	assert.ok(stable, "stable version published");
	assert.equal(stable.family, "reconciliation-report");

	// Live reuse with THIS run's params through the stable version.
	const reuse = await service.runPlaybook({ businessDate: "2026-12-10", regionCode: "A" });
	assert.equal(reuse.ok, true);
	assert.match(reuse.output, /商户 37 家，金额 125000 元/);
	assert.equal(reuse.versionId, stable.id);

	// Cross-restart: new service + new VersionBundles handle over the SAME db/dir.
	const restarted = new PlaybookService({
		store, bundles: new VersionBundles({ db, rootDir: join(dir, "bundles"), now: () => 1000 }),
		runCandidate: async ({ version, params }) => execTemplate(version, params),
		now: () => 3000, roleRank: () => 1, isEnabled: () => true,
	});
	assert.equal(restarted.stableVersion().id, stable.id, "stable pointer survives restart");
	const reusedAfterRestart = await restarted.runPlaybook({ businessDate: "2026-12-11", regionCode: "A" });
	assert.equal(reusedAfterRestart.ok, true);
	assert.match(reusedAfterRestart.output, /商户 29 家，金额 98750 元/);

	// No stable version yet → runPlaybook refuses honestly.
	const fresh = setup();
	const none = await fresh.service.runPlaybook({ businessDate: "2026-12-10", regionCode: "A" });
	assert.equal(none.ok, false);
	assert.equal(none.error, "no-stable-version");
	assert.ok(bundles);
});

test("verify failure keeps the candidate with a reason and publishes nothing", async () => {
	const { store, service, bundles } = setup();
	const rec = registerDelivered(store);
	const broken = new PlaybookService({
		store, bundles, runCandidate: async () => ({ ok: false, error: "sandbox unavailable" }),
		now: () => 2000, roleRank: (id) => (id === "ma1" ? 0 : 1), isEnabled: () => true,
	});
	const reply = await broken.handleAcceptance({ rawArg: `${rec.id} 固化`, actor: { senderId: "ma1", chatType: "single" }, conversationId: "dt:group:g1" });
	assert.match(reply, /固化未完成/);
	assert.match(reply, /独立复验未通过/);
	assert.equal(service.stableVersion(), undefined, "nothing published");
	const staged = bundles.list({ family: "reconciliation-report", limit: 8 });
	assert.ok(staged.some((v) => v.roles.includes("candidate")), "candidate kept for review");
	assert.ok(store.eventsFor(rec.id).some((e) => e.detail.includes("独立复验失败")));
});

test("malformed /验收 usage gets a usage reply, not a crash", async () => {
	const { service } = setup();
	assert.match(await service.handleAcceptance({ rawArg: "", actor: { senderId: "ma1", chatType: "single" }, conversationId: "c" }), /用法/);
	assert.match(await service.handleAcceptance({ rawArg: "!!! bad id !!!", actor: { senderId: "ma1", chatType: "single" }, conversationId: "c" }), /用法/);
});

test("template bundle is well-formed: entry + core + schema + skill doc, content hash stable", () => {
	assert.equal(RECONCILE_TEMPLATE.entry, "scripts/reconcile.mjs");
	for (const f of ["scripts/reconcile.mjs", "scripts/reconcile-core.mjs", "playbook.json", "SKILL.md"]) {
		assert.ok(RECONCILE_TEMPLATE.files[f], `missing ${f}`);
	}
	assert.match(RECONCILE_TEMPLATE.files["playbook.json"], /"readOnly": true/);
	assert.match(RECONCILE_TEMPLATE.files["SKILL.md"], /对账摘要/);
	assert.match(RECONCILE_TEMPLATE.contractHash, /^[a-f0-9]{16}$/);
});

// ── Review regressions (commit fa969ad findings) ──

test("P0-1: the documented two-step flow works — /验收 R, then /验收 R 固化", async () => {
	const { store, service } = setup();
	const rec = registerDelivered(store);
	const actor = { senderId: "ma1", chatType: "single" };
	assert.match(await service.handleAcceptance({ rawArg: rec.id, actor, conversationId: "dt:group:g1" }), /已确认验收/);
	assert.equal(service.stableVersion(), undefined, "plain acceptance alone publishes nothing");
	const solid = await service.handleAcceptance({ rawArg: `${rec.id} 固化`, actor, conversationId: "dt:group:g1" });
	assert.match(solid, /已固化/, "follow-up 固化 must proceed, not echo 已验收过");
	assert.ok(service.stableVersion(), "stable version published via the two-step flow");
	// Audit: confirm + publish (the duplicate-with-固化 does NOT add a second confirm).
	assert.deepEqual(store.eventsFor(rec.id).map((e) => e.action), ["confirm", "confirm_solidify"]);
	// Repeating 固化 after publish is an honest no-op echo, not a second publish.
	const again = await service.handleAcceptance({ rawArg: `${rec.id} 固化`, actor, conversationId: "dt:group:g1" });
	assert.match(again, /已有稳定版本|已验收过|未完成/);
});

test("P1-1/P1-3: 撤回 after 固化 rolls the stable pointer back and future reuse is refused", async () => {
	const { store, service } = setup();
	const rec = registerDelivered(store);
	const actor = { senderId: "ma1", chatType: "single" };
	assert.match(await service.handleAcceptance({ rawArg: `${rec.id} 固化`, actor, conversationId: "dt:group:g1" }), /已固化/);
	assert.ok(service.stableVersion());
	assert.equal(store.get(rec.id).versionId, service.stableVersion().id, "P1-1: delivery row carries the published version");
	const retr = await service.handleAcceptance({ rawArg: `${rec.id} 撤回`, actor, conversationId: "dt:group:g1" });
	assert.match(retr, /已停用|已回滚停用/, "retraction reports the flow is out of service");
	assert.equal(service.stableVersion(), undefined, "stable pointer gone after retract");
	const reuse = await service.runPlaybook({ businessDate: "2026-12-10", regionCode: "A" });
	assert.equal(reuse.ok, false, "no reuse after retraction");
	assert.equal(reuse.error, "no-stable-version");
	const ev = store.eventsFor(rec.id);
	assert.ok(ev.some((e) => e.action === "retract" && /回滚|停用/.test(e.detail)), "retract audit records how the flow was taken out of service");
});

test("P1-3: a retract whose rollback cannot apply reports the truth instead of a false confirmation", async () => {
	const { db, store, bundles, service } = setup();
	const rec = registerDelivered(store);
	const actor = { senderId: "ma1", chatType: "single" };
	assert.match(await service.handleAcceptance({ rawArg: `${rec.id} 固化`, actor, conversationId: "dt:group:g1" }), /已固化/);
	// Fault injection: retarget the stable pointer so the delivery's version is
	// stale → rollback answers stale-version and does nothing. Report THAT.
	db.prepare("UPDATE rsi_version_pointers SET stable = 'ffffffff' WHERE family = 'reconciliation-report'").run();
	const retr = await service.handleAcceptance({ rawArg: `${rec.id} 撤回`, actor, conversationId: "dt:group:g1" });
	assert.match(retr, /未能自动回滚/, "must not claim 已失效 when rollback did not apply");
	assert.ok(store.eventsFor(rec.id).some((e) => e.action === "retract" && e.detail.includes("未生效")));
	assert.equal(store.get(rec.id).status, "retracted", "the acceptance itself is still retracted");
});

test("P1-2: a concurrent 撤回 during verification prevents the late publish", async () => {
	const { store, bundles } = setup();
	const flags = { enabled: true };
	let releaseVerify;
	const gate = new Promise((r) => { releaseVerify = r; });
	const service = new PlaybookService({
		store, bundles,
		runCandidate: async ({ version, params }) => { await gate; return execTemplate(version, params); },
		now: () => 2000, roleRank: () => 1, isEnabled: () => flags.enabled,
	});
	const rec = registerDelivered(store);
	const actor = { senderId: "ma1", chatType: "single" };
	const pending = service.handleAcceptance({ rawArg: `${rec.id} 固化`, actor, conversationId: "dt:group:g1" });
	// Retract lands while the independent verification is still awaiting.
	await service.handleAcceptance({ rawArg: `${rec.id} 撤回`, actor, conversationId: "dt:group:g1" });
	releaseVerify();
	const reply = await pending;
	assert.match(reply, /验收状态已变化/);
	assert.equal(service.stableVersion(), undefined, "no stable pointer may rest on a retracted acceptance");
	assert.ok(bundles.list({ family: "reconciliation-report", limit: 8 }).every((v) => !v.roles.includes("stable")));
});

test("P1-5: when the pilot is disabled, /验收 is refused uniformly — even for records minted while it was on", async () => {
	const { store, service, flags } = setup();
	const rec = registerDelivered(store);
	const actor = { senderId: "ma1", chatType: "single" };
	flags.enabled = false;
	for (const arg of [rec.id, `${rec.id} 固化`, `${rec.id} 撤回`]) {
		assert.match(await service.handleAcceptance({ rawArg: arg, actor, conversationId: "dt:group:g1" }), /未启用/);
	}
	assert.equal(store.get(rec.id).status, "delivered", "no state change while disabled");
	assert.equal(service.stableVersion(), undefined);
	assert.equal(store.eventsFor(rec.id).length, 0);
});
