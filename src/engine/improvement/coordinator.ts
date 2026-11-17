import { createHash, randomUUID } from "node:crypto";
import type { DB } from "../../db/sqlite.js";
import type { ImprovementStore } from "../../db/improvement-store.js";
import type { ImprovementControl, ImprovementPermit } from "./control.js";
import type { Dimension, IssueState, Scope, TargetKind } from "./types.js";
import type { VersionBundles, VersionInfo, VersionLease } from "./versions.js";

export interface FrozenImprovementContract {
	id: string;
	family: string;
	scope: Scope;
	environmentHash: string;
	dimension: Dimension;
	targetKind: Exclude<TargetKind, "core">;
	/** Frozen developer/administrator oracle. Never supplied by the candidate producer. */
	cases: unknown;
}
export interface CandidateArtifact { entry: string; files: Record<string, string> }
export interface IndependentEvaluation {
	passed: boolean;
	criticalFailures: number;
	evidenceRefs: string[];
	metrics: Record<string, number | boolean | string>;
}
export interface BusinessVerdict { outcome: "passed" | "failed" | "unknown"; evidenceRefs: string[] }
/** Internal registration boundary. None of these callbacks is exposed to model tools. */
export interface ImprovementAdapter {
	contract: FrozenImprovementContract;
	baseline: CandidateArtifact;
	/** False means offline evidence only: retain recommendation without natural trial. */
	naturalTrialSupported?: boolean;
	/** Bounded producer, isolated from tools and evaluator writes. */
	produce(input: { baseline: CandidateArtifact; signal: AbortSignal }): Promise<CandidateArtifact | undefined>;
	evaluate(input: { baseline: CandidateArtifact; candidate: CandidateArtifact; contract: FrozenImprovementContract; signal: AbortSignal }): Promise<IndependentEvaluation>;
	/** Rechecks actual effects/outputs independently of the process exit code. */
	verifyBusiness(input: { version: VersionInfo; evidence: unknown; contract: FrozenImprovementContract }): BusinessVerdict;
}
interface Registration { adapter: ImprovementAdapter; contract: FrozenImprovementContract; contractHash: string; scopeKey: string }
const volatileProtection = new WeakMap<DB, Map<string, { family: string; scope: string }>>();
interface Deployment { issue: string; candidate: string; receipt: string; version: string; baseline: string; generation: number; family: string; scope: string; contract: string; environment: string }
export interface ImprovementSelection {
	lease: VersionLease;
	/** Durable protection for new negative evidence, separate from the original natural sample. */
	protectFailure(): void;
	/** Call only at real completion, including background processes. */
	complete(evidence: unknown): BusinessVerdict;
}
function canonical(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
	if (value && typeof value === "object") return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
	return JSON.stringify(value) ?? "null";
}
export const improvementHash = (value: unknown): string => createHash("sha256").update(canonical(value)).digest("hex");
const scopeKey = (scope: Scope): string => improvementHash(scope);
function snapshot<T>(value: T): T { return structuredClone(value); }

/** Coordinates only trusted registered recipes. Unregistered scripts remain diagnostic-only. */
export class ImprovementCoordinator {
	private registrations = new Map<string, Registration>();
	private activeIssues = new Set<string>();
	constructor(private readonly deps: { db: DB; store: ImprovementStore; versions: VersionBundles; control: ImprovementControl; enabled: () => boolean }) {
		deps.db.exec(`CREATE TABLE IF NOT EXISTS rsi_pending_protection(version TEXT PRIMARY KEY, family TEXT NOT NULL, scope TEXT NOT NULL);
			CREATE TABLE IF NOT EXISTS rsi_deployments(
			issue TEXT PRIMARY KEY,candidate TEXT NOT NULL,receipt TEXT NOT NULL,version TEXT NOT NULL UNIQUE,
			baseline TEXT NOT NULL,generation INTEGER NOT NULL,family TEXT NOT NULL,scope TEXT NOT NULL,
			contract TEXT NOT NULL,environment TEXT NOT NULL);
			CREATE TRIGGER IF NOT EXISTS rsi_deployment_capacity BEFORE INSERT ON rsi_deployments
			WHEN (SELECT COUNT(*) FROM rsi_deployments)>=256 BEGIN SELECT RAISE(ABORT,'deployment-capacity'); END;
			CREATE TABLE IF NOT EXISTS rsi_business_verdicts(run TEXT PRIMARY KEY,version TEXT NOT NULL,contract TEXT NOT NULL,
			 outcome TEXT NOT NULL,evidence TEXT NOT NULL,at INTEGER NOT NULL);
			CREATE TRIGGER IF NOT EXISTS rsi_business_capacity BEFORE INSERT ON rsi_business_verdicts
			WHEN (SELECT COUNT(*) FROM rsi_business_verdicts)>=10000 BEGIN SELECT RAISE(ABORT,'business-evidence-capacity'); END;`);
	}
	private atomic<T>(fn: () => T): T {
		const name = `coordinator_${randomUUID().replaceAll("-", "")}`;
		this.deps.db.exec(`SAVEPOINT ${name}`);
		try { const result = fn(); this.deps.db.exec(`RELEASE ${name}`); return result; }
		catch (error) { this.deps.db.exec(`ROLLBACK TO ${name}`); this.deps.db.exec(`RELEASE ${name}`); throw error; }
	}
	private key(family: string, scope: string): string { return JSON.stringify([family, scope]); }
	/** Read-only recovery probe; never registers or enables an optimizer. */
	hasStable(input: { family: string; scope: Scope }): boolean {
		try { return this.deps.versions.list({ family: input.family, scopeKey: scopeKey(input.scope), limit: 256 }).some(v => v.roles.includes("stable") && !v.quarantined && this.deps.versions.verify(v.id)); }
		catch { return false; }
	}
	register(adapter: ImprovementAdapter): void {
		const contract = snapshot(adapter.contract);
		if (!contract.family || contract.family.length > 128 || contract.family !== contract.scope.family || !contract.id || !contract.environmentHash || JSON.stringify(contract).length > 256 * 1024) throw Error("invalid-improvement-registration");
		const key = scopeKey(contract.scope);
		if (this.registrations.size >= 64 || this.registrations.has(this.key(contract.family, key))) throw Error("duplicate-or-full-improvement-registration");
		const captured = Object.freeze({ contract, baseline: snapshot(adapter.baseline), naturalTrialSupported: adapter.naturalTrialSupported,
			produce: adapter.produce.bind(adapter), evaluate: adapter.evaluate.bind(adapter), verifyBusiness: adapter.verifyBusiness.bind(adapter) });
		const registration = { adapter: captured, contract, contractHash: improvementHash(contract), scopeKey: key };
		// Baselines are trusted snapshots; registration does not imply optimization authorization.
		const version = this.deps.versions.stage({ ...snapshot(adapter.baseline), family: contract.family, kind: contract.targetKind, scopeKey: key, contractHash: registration.contractHash, environmentHash: contract.environmentHash });
		this.deps.versions.registerStable(version.id);
		this.registrations.set(this.key(contract.family, key), registration);
		this.recoverInterrupted(registration);
	}
	private recoverInterrupted(reg: Registration): void {
		// Only predeployment work can be retried. Business processes and unknown pins are untouched.
		for (const state of ["diagnosed", "candidate", "evaluating"] as const) {
			for (const issue of this.deps.store.list({ state, scope: reg.contract.scope, limit: 200 })) {
				if (this.activeIssues.has(issue.id) || this.deps.db.prepare("SELECT 1 FROM rsi_deployments WHERE issue=?").get(issue.id)) continue;
				this.deps.store.transition(issue.id, { from: state, to: "observed", reason: "interrupted-predeployment-new-budgeted-attempt-required" });
			}
		}
	}
	/** Natural evidence event, already scoped by the trusted caller. */
	observe(input: { family: string; scope: Scope; evidenceRef: string; problemKey: string; title: string }): { issueId?: string; reason?: string } {
		if (!this.deps.enabled() || !this.deps.control.status().enabled) return { reason: "disabled" };
		const reg = this.registrations.get(this.key(input.family, scopeKey(input.scope)));
		if (!reg) return { reason: "no-registered-business-oracle" };
		const issue = this.deps.store.observe({ key: `${reg.contractHash.slice(0, 16)}:${input.problemKey}`, title: input.title,
			dimension: reg.contract.dimension, targetKind: reg.contract.targetKind, scope: reg.contract.scope,
			evidenceRefs: [input.evidenceRef], summary: "已登记独立验收契约；改进仅适用于相同任务族及作用域。" });
		if (issue.status !== "observed") return { issueId: issue.id, reason: issue.status };
		const queued = this.deps.control.enqueue({ issueId: issue.id, run: permit => this.improve(issue.id, reg, permit) });
		return { issueId: issue.id, reason: queued.reason };
	}
	private move(id: string, from: IssueState, to: IssueState, reason: string): void {
		if (!this.deps.store.transition(id, { from, to, reason })) throw Error("stale-improvement-state");
	}
	private current(reg: Registration, generation: number): boolean {
		const control = this.deps.control.status();
		return this.deps.enabled() && control.enabled && control.generation === generation && this.registrations.get(this.key(reg.contract.family, reg.scopeKey)) === reg;
	}
	private versionArtifact(version: VersionInfo): CandidateArtifact {
		// Verified manifest in this profile's database, never an arbitrary host directory.
		if (!this.deps.versions.verify(version.id)) throw Error("corrupt-improvement-version");
		const row = this.deps.db.prepare("SELECT manifest FROM rsi_versions WHERE id=?").get(version.id) as { manifest: string };
		try {
			const manifest = JSON.parse(row.manifest) as CandidateArtifact;
			return { entry: manifest.entry, files: { ...manifest.files } };
		} catch { throw Error("corrupt-improvement-manifest"); }
	}
	private async improve(issueId: string, reg: Registration, permit: ImprovementPermit): Promise<void> {
		let baselineLease: VersionLease | undefined;
		let candidateVersion: VersionInfo | undefined;
		this.activeIssues.add(issueId);
		try {
			if (!permit.current() || !this.current(reg, permit.generation)) return;
			this.move(issueId, "observed", "diagnosed", "registered-contract-frozen-before-generation");
			baselineLease = this.deps.versions.select({ family: reg.contract.family, scopeKey: reg.scopeKey, runId: `evaluation-${permit.id}` });
			if (!baselineLease || baselineLease.version.environmentHash !== reg.contract.environmentHash) throw Error("baseline-unavailable");
			const baseline = this.versionArtifact(baselineLease.version);
			const produced = await reg.adapter.produce({ baseline: snapshot(baseline), signal: permit.signal });
			if (!permit.current() || !this.current(reg, permit.generation)) throw Error("authorization-expired");
			if (!produced) throw Error("no-supported-candidate");
			const candidate = snapshot(produced);
			if (improvementHash(candidate) === improvementHash(baseline)) throw Error("unchanged-candidate");
			candidateVersion = this.deps.versions.stage({ ...candidate, family: reg.contract.family, kind: reg.contract.targetKind, baselineId: baselineLease.version.id,
				scopeKey: reg.scopeKey, contractHash: reg.contractHash, environmentHash: reg.contract.environmentHash });
			this.move(issueId, "diagnosed", "candidate", "bounded-candidate-staged");
			const candidateId = this.deps.store.createCandidate({ issueId, baselineHash: baselineLease.version.id, candidateHash: candidateVersion.id,
				contractHash: reg.contractHash, environmentHash: reg.contract.environmentHash, artifactRef: `version:${candidateVersion.id}`, generation: permit.generation });
			this.move(issueId, "candidate", "evaluating", "independent-frozen-contract-evaluation");
			const result = await reg.adapter.evaluate({ baseline: snapshot(baseline), candidate: snapshot(candidate), contract: snapshot(reg.contract), signal: permit.signal });
			if (!permit.current() || !this.current(reg, permit.generation)) throw Error("authorization-expired");
			this.atomic(() => {
				const receiptId = this.deps.store.recordEvaluation({ candidateId, baselineHash: baselineLease!.version.id, candidateHash: candidateVersion!.id,
					contractHash: reg.contractHash, environmentHash: reg.contract.environmentHash,
					passed: result.passed, criticalFailures: result.criticalFailures, evidenceRefs: result.evidenceRefs, metrics: result.metrics });
				if (!result.passed || result.criticalFailures !== 0) {
					this.deps.versions.markQuarantined(candidateVersion!.id);
					this.move(issueId, "evaluating", "rejected", "independent-evaluation-rejected"); return;
				}
				this.move(issueId, "evaluating", "eligible", reg.adapter.naturalTrialSupported === false ? "offline-only-no-trustworthy-natural-oracle" : "frozen-contract-passed-production-benefit-unmeasured");
				if (reg.adapter.naturalTrialSupported === false) return;
				const authorization = () => permit.current() && this.current(reg, permit.generation) && this.deps.store.authorizeCandidate({ candidateId, receiptId,
					generation: permit.generation, baselineHash: baselineLease!.version.id, contractHash: reg.contractHash, environmentHash: reg.contract.environmentHash });
				if (!this.deps.versions.startTrial({ candidateId: candidateVersion!.id, expectedStableId: baselineLease!.version.id, authorize: authorization })) throw Error("trial-cas-refused");
				this.move(issueId, "eligible", "trial", "eligible-for-one-fitting-natural-task");
				this.deps.db.prepare("INSERT INTO rsi_deployments VALUES(?,?,?,?,?,?,?,?,?,?)").run(issueId, candidateId, receiptId, candidateVersion!.id, baselineLease!.version.id, permit.generation,
					reg.contract.family, reg.scopeKey, reg.contractHash, reg.contract.environmentHash);
			});
		} catch (error) {
			const issue = this.deps.store.get(issueId);
			if (issue && ["observed", "diagnosed", "candidate", "evaluating", "eligible"].includes(issue.status)) {
				this.deps.store.transition(issueId, { from: issue.status, to: "cancelled", reason: permit.current() ? "candidate-unavailable-or-validation-failed" : "authorization-expired" });
			}
			throw error;
		} finally { this.activeIssues.delete(issueId); baselineLease?.release(); }
	}
	private deployment(versionId: string): Deployment | undefined {
		return this.deps.db.prepare("SELECT * FROM rsi_deployments WHERE version=?").get(versionId) as Deployment | undefined;
	}
	select(input: { family: string; scope: Scope; runId: string }): ImprovementSelection | undefined {
		const reg = this.registrations.get(this.key(input.family, scopeKey(input.scope)));
		if (!reg) return undefined;
		if (this.deps.db.prepare("SELECT 1 FROM rsi_business_verdicts WHERE run=?").get(input.runId)) throw Error("completed-run-id-reused");
		this.recoverProtection(reg);
		this.reconcileAuthorization();
		this.recoverSettlements(reg);
		// Durable negative evidence blocks selection even when no verified rollback ancestor remains.
		const unresolved = this.deps.db.prepare("SELECT 1 FROM rsi_business_verdicts b JOIN rsi_version_pins p ON p.run=b.run WHERE p.family=? AND p.scope=? AND b.outcome!='passed' LIMIT 1").get(input.family, reg.scopeKey);
		if (unresolved) return undefined;
		// Recover broken current artifacts before selection; existing pins are never reassigned.
		const currentVersions = this.deps.versions.list({ family: input.family, scopeKey: reg.scopeKey, limit: 256 });
		for (const version of currentVersions.filter(v => v.roles.includes("trial") || v.roles.includes("stable")).sort((a, b) => Number(b.roles.includes("trial")) - Number(a.roles.includes("trial")))) {
			if (!version.quarantined && this.deps.versions.verify(version.id)) continue;
			const deployment = this.deployment(version.id);
			if (!deployment || !this.rollback(deployment.issue).ok) return undefined;
		}
		const lease = this.deps.versions.select({ family: input.family, scopeKey: reg.scopeKey, runId: input.runId,
			useTrial: this.deps.enabled() && this.deps.control.status().enabled });
		if (!lease) return undefined;
		if (lease.version.environmentHash !== reg.contract.environmentHash || lease.version.contractHash !== reg.contractHash || lease.version.kind !== reg.contract.targetKind) { lease.release(); return undefined; }
		let completed = false;
		let verdict: BusinessVerdict | undefined;
		return { lease, protectFailure: () => {
			const deployment = this.deployment(lease.version.id);
			if (!deployment) return; // Trusted baseline has no candidate deployment.
			// Commit the negative signal before pointer recovery; a failed rollback must retain it.
			let pending = volatileProtection.get(this.deps.db);
			if (!pending) { pending = new Map(); volatileProtection.set(this.deps.db, pending); }
			pending.set(deployment.version, { family: deployment.family, scope: deployment.scope });
			this.recoverProtection(reg);
		}, complete: evidence => {
			if (completed) return { outcome: "unknown", evidenceRefs: [] };
			if (!verdict) {
				try { verdict = reg.adapter.verifyBusiness({ version: lease.version, evidence, contract: snapshot(reg.contract) }); }
				catch { verdict = { outcome: "unknown", evidenceRefs: [] }; }
				if (!verdict || !["passed", "failed", "unknown"].includes(verdict.outcome) || !Array.isArray(verdict.evidenceRefs) || verdict.evidenceRefs.length > 20 || verdict.evidenceRefs.some(x => typeof x !== "string" || !x || x.length > 200) || (verdict.outcome !== "unknown" && !verdict.evidenceRefs.length)) verdict = { outcome: "unknown", evidenceRefs: [] };
				verdict = snapshot(verdict);
			}
			// Persist the independent verdict before recovery; a failed pointer update must not erase evidence.
			this.deps.db.prepare("INSERT OR IGNORE INTO rsi_business_verdicts VALUES(?,?,?,?,?,?)").run(input.runId, lease.version.id, reg.contractHash, verdict.outcome, JSON.stringify(verdict.evidenceRefs), Date.now());
			this.recoverProtection(reg);
			const deployment = this.deployment(lease.version.id);
			if (deployment) this.settle(reg, deployment, verdict);
			// On failure the pin and captured verdict remain for settlement retry, never business replay.
			lease.release();
			completed = true;
			return verdict;
		} };
	}
	private recoverProtection(reg: Registration): void {
		const pending = volatileProtection.get(this.deps.db);
		for (const [version, binding] of pending ?? []) {
			if (binding.family !== reg.contract.family || binding.scope !== reg.scopeKey) continue;
			this.deps.db.prepare("INSERT OR IGNORE INTO rsi_pending_protection VALUES(?,?,?)").run(version, binding.family, binding.scope);
			pending!.delete(version); // Durable row now owns retry even if rollback fails.
		}
		const rows = this.deps.db.prepare("SELECT version FROM rsi_pending_protection WHERE family=? AND scope=? LIMIT 256").all(reg.contract.family, reg.scopeKey) as { version: string }[];
		for (const row of rows) this.atomic(() => {
			const d = this.deployment(row.version);
			if (!d) throw Error("protective-deployment-missing");
			const result = this.recoverDeployment(d, "late-invalid-output-protection");
			if (!result.ok) throw Error(`protective-rollback-${result.reason}`);
			this.deps.db.prepare("DELETE FROM rsi_pending_protection WHERE version=?").run(row.version);
		});
	}
	private recoverSettlements(reg: Registration): void {
		const pending = this.deps.db.prepare("SELECT b.run,b.version,b.contract,b.outcome,b.evidence FROM rsi_business_verdicts b JOIN rsi_version_pins p ON p.run=b.run WHERE p.family=? AND p.scope=? LIMIT 200").all(reg.contract.family, reg.scopeKey) as { run: string; version: string; contract: string; outcome: BusinessVerdict["outcome"]; evidence: string }[];
		for (const row of pending) {
			let verdict: BusinessVerdict;
			try { verdict = { outcome: row.contract === reg.contractHash ? row.outcome : "unknown", evidenceRefs: JSON.parse(row.evidence) }; }
			catch { verdict = { outcome: "unknown", evidenceRefs: [] }; }
			const deployment = this.deployment(row.version);
			if (deployment) this.settle(reg, deployment, verdict);
			this.deps.versions.completeRun(row.run);
		}
	}
	private settle(reg: Registration, d: Deployment, verdict: BusinessVerdict): void {
		this.atomic(() => {
			const issue = this.deps.store.get(d.issue);
			if (!issue || !["trial", "promoted"].includes(issue.status)) return;
			if (verdict.outcome !== "passed" || (issue.status === "trial" && !this.current(reg, d.generation))) {
				// Unknown effects are quarantined for reconciliation. Never replay business writes.
				const result = this.recoverDeployment(d, verdict.outcome === "failed" ? "business-verification-failed" : verdict.outcome === "unknown" ? "business-effects-unknown-no-replay" : "authorization-expired");
				if (!result.ok) throw Error(`protective-rollback-${result.reason}`);
				return;
			}
			if (issue.status === "promoted") return;
			const authorize = () => this.current(reg, d.generation) && d.contract === reg.contractHash && this.deps.store.authorizeCandidate({ candidateId: d.candidate, receiptId: d.receipt,
				generation: d.generation, baselineHash: d.baseline, contractHash: d.contract, environmentHash: d.environment });
			if (!this.deps.versions.acceptTrial({ family: d.family, scopeKey: d.scope, versionId: d.version, authorize })) throw Error("promotion-cas-refused");
			this.move(d.issue, "trial", "promoted", "natural-task-business-evidence-verified");
		});
	}
	status() {
		const rows = this.deps.db.prepare("SELECT * FROM rsi_deployments ORDER BY rowid DESC LIMIT 50").all() as Deployment[];
		return rows.map(d => {
			const counts = this.deps.db.prepare("SELECT outcome,COUNT(*) AS n FROM rsi_business_verdicts WHERE version=? GROUP BY outcome").all(d.version) as { outcome: string; n: number }[];
			const receipt = this.deps.store.getEvaluation(d.receipt);
			return { issueId: d.issue, versionId: d.version, baselineId: d.baseline, receiptId: d.receipt, state: this.deps.store.get(d.issue)?.status ?? "unknown",
				naturalSamples: Object.fromEntries(counts.map(c => [c.outcome, Number(c.n)])), offlineMetrics: receipt?.metrics ?? {}, evidenceRefs: receipt?.evidence_refs ?? [] };
		});
	}
	/** On disable/restart invalidate pending trials, while existing run pins stay intact. */
	reconcileAuthorization(): void {
		const rows = this.deps.db.prepare("SELECT * FROM rsi_deployments LIMIT 256").all() as Deployment[];
		for (const d of rows) {
			if (this.deps.store.get(d.issue)?.status !== "trial") continue;
			const reg = this.registrations.get(this.key(d.family, d.scope));
			if (!reg || !this.current(reg, d.generation) || reg.contractHash !== d.contract) this.rollback(d.issue);
		}
	}
	private recoverDeployment(d: Deployment, reason: string): { ok: boolean; reason?: string } {
		// Unwind current descendants before their failed ancestor. Old in-flight pins stay fixed.
		for (let remaining = 256; remaining > 0; remaining--) {
			const all = this.deps.versions.list({ family: d.family, scopeKey: d.scope, limit: 256 });
			const descendsFromFailed = (id: string): boolean => {
				const seen = new Set<string>();
				for (let version = this.deps.versions.get(id); version && !seen.has(version.id); version = version.baselineId ? this.deps.versions.get(version.baselineId) : undefined) {
					if (version.id === d.version) return true; seen.add(version.id);
				}
				return false;
			};
			const target = all.find(v => v.roles.includes("trial") && descendsFromFailed(v.id)) ?? all.find(v => v.roles.includes("stable") && descendsFromFailed(v.id));
			if (!target) {
				this.deps.versions.markQuarantined(d.version);
				const issue = this.deps.store.get(d.issue);
				if (issue && (issue.status === "trial" || issue.status === "promoted")) this.move(d.issue, issue.status, "rolled-back", reason);
				return { ok: true };
			}
			const result = this.deps.versions.rollback({ family: d.family, scopeKey: d.scope, expectedVersionId: target.id });
			if (!result.ok) return result;
			const deployment = this.deployment(target.id);
			const issue = deployment && this.deps.store.get(deployment.issue);
			if (deployment && issue && (issue.status === "trial" || issue.status === "promoted")) this.move(deployment.issue, issue.status, "rolled-back", target.id === d.version ? reason : "failed-baseline-dependent-deployment");
			if (target.id === d.version) return { ok: true };
		}
		return { ok: false, reason: "recovery-depth-exceeded" };
	}
	/** Admin or protective recovery entry; safe while optimization is disabled. */
	rollback(issueId: string): { ok: boolean; reason?: string } {
		return this.atomic(() => {
			const d = this.deps.db.prepare("SELECT * FROM rsi_deployments WHERE issue=?").get(issueId) as Deployment | undefined;
			const issue = this.deps.store.get(issueId);
			if (!d || !issue || !["trial", "promoted"].includes(issue.status)) return { ok: false, reason: "no-current-deployment" };
			return this.recoverDeployment(d, "protective-or-administrator-rollback");
		});
	}
}
