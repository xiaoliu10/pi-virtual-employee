import { createHash } from "node:crypto";
import type { ConfigStore } from "../../db/config-store.js";
import type { ImprovementStore } from "../../db/improvement-store.js";
import type { RunFinished, RunObserver, RunStarted } from "../run-lifecycle.js";
import type { ImprovementControl } from "./control.js";
import type { ImprovementRunTracker } from "./run-tracker.js";
import type { ImprovementCoordinator } from "./coordinator.js";
import type { TelemetryObservation } from "../../db/telemetry-store.js";

/** Wires opt-in evidence capture to the always-on in-memory process leases. */
export class ImprovementRuntime implements RunObserver {
	private unsubscribeRuns: () => void;
	private unsubscribeConfig: () => void;
	private tracked = new Set<string>();
	private diagnostics: string[] = [];
	private lastActivityAt: number | null = null;
	private listeners = new Set<() => void>();
	private disposed = false;
	constructor(private readonly deps: {
		config: ConfigStore;
		store: ImprovementStore;
		control: ImprovementControl;
		runs: ImprovementRunTracker;
		onIssue?: (id: string) => void;
		coordinator?: ImprovementCoordinator;
	}) {
		this.unsubscribeRuns = deps.runs.subscribe(this);
		this.unsubscribeConfig = deps.config.subscribe(cfg => {
			deps.control.setEnabled(cfg.rsi.enabled);
			try { deps.coordinator?.reconcileAuthorization(); } catch { this.diagnostic("recovery-unavailable"); }
			if (cfg.rsi.enabled) this.captureActive();
			this.changed();
		});
		deps.control.setEnabled(deps.config.all().rsi.enabled);
		if (deps.config.all().rsi.enabled) this.captureActive();
	}
	private enabled(): boolean { return !this.disposed && this.deps.config.all().rsi.enabled === true; }
	private diagnostic(code: string): void {
		this.diagnostics = [...this.diagnostics.filter(x => x !== code), code].slice(-8);
		this.changed();
	}
	private captureActive(): void { for (const run of this.deps.runs.snapshot()) this.started(run); }
	started(event: RunStarted): void {
		if (!this.enabled() || this.tracked.has(event.runId)) return;
		try {
			this.deps.store.startRun(event);
			this.tracked.add(event.runId);
			this.lastActivityAt = Date.now();
			this.changed();
		} catch { this.diagnostic("run-evidence-unavailable"); }
	}
	finished(event: RunFinished): void {
		if (this.disposed || !this.tracked.delete(event.runId)) return;
		try {
			// Closing an already captured run is protective accounting, even after opt-out.
			const run = this.deps.store.finishRun(event);
			this.lastActivityAt = Date.now();
			if (this.enabled() && run.outcome === "failed") {
				const family = createHash("sha256").update(event.scriptPath ?? "shell-command").digest("hex");
				const issue = this.deps.store.observe({
					key: `process:${event.status}:${event.code ?? "unknown"}`,
					title: event.status === "timed_out" ? "执行超过允许时限" : "执行返回失败",
					dimension: "reliability", targetKind: event.scriptPath ? "script" : "workflow",
					scope: { family, conversationId: event.conversationId },
					evidenceRefs: [`run:${event.runId}`],
					summary: "进程失败已记录；业务结果尚未核验，不能据此认定脚本有错或安全重试。",
				});
				this.deps.onIssue?.(issue.id);
			}
			this.changed();
		} catch { this.diagnostic("terminal-evidence-unavailable"); }
	}
	observeTelemetry(event: TelemetryObservation): void {
		if (!this.enabled()) return;
		if (event.kind === "tool" && event.ok && !event.refused) return;
		if (event.kind === "turn" && event.status === "ok" && !event.correction && event.retries === 0) return;
		try {
			const correction = event.kind === "turn" && event.correction;
			const refusal = event.kind === "tool" && event.refused;
			const signature = event.kind === "turn" ? (correction ? "correction" : event.status === "ok" ? "retry" : event.status) : createHash("sha256").update(event.name).digest("hex");
			const issue = this.deps.store.observe({ key: `${event.kind}:${signature}`, title: correction ? "用户反馈需要纠正" : refusal ? "操作被权限门禁拒绝" : "任务出现可诊断失败",
				dimension: correction ? "experience" : refusal ? "safety" : "reliability", targetKind: correction ? "rules" : "workflow",
				scope: { family: event.kind === "turn" ? "interaction" : `tool:${signature}`, conversationId: event.conversationId, ...(event.kind === "turn" && event.actorId ? { ownerId: event.actorId } : {}) },
				evidenceRefs: [`${event.kind}:${event.id}`], summary: refusal ? "权限拒绝是保护性结果；不能通过扩大权限修复。" : "弱信号已记录；尚无独立业务验收，保留诊断建议。" });
			this.lastActivityAt = Date.now(); this.deps.onIssue?.(issue.id); this.changed();
		} catch { this.diagnostic("telemetry-evidence-unavailable"); }
	}
	rollback(issueId: string): { ok: boolean; reason?: string } {
		if (typeof issueId !== "string" || issueId.length > 200) return { ok: false, reason: "invalid-issue" };
		try { const result = this.deps.coordinator?.rollback(issueId) ?? { ok: false, reason: "recovery-unavailable" }; this.changed(); return result; }
		catch { this.diagnostic("recovery-unavailable"); return { ok: false, reason: "recovery-unavailable" }; }
	}
	status() {
		let issues: ReturnType<ImprovementStore["list"]> = [];
		let runs: ReturnType<ImprovementStore["listRuns"]> = [];
		let deployments: ReturnType<ImprovementCoordinator["status"]> = [];
		try { deployments = this.deps.coordinator?.status() ?? []; } catch { this.diagnostics = [...new Set([...this.diagnostics, "history-unavailable"])].slice(-8); }
		try { issues = this.deps.store.list({ limit: 50 }); runs = this.deps.store.listRuns({ limit: 20 }); }
		catch { this.diagnostics = [...new Set([...this.diagnostics, "history-unavailable"])].slice(-8); }
		return {
			...this.deps.control.status(), configuredEnabled: this.enabled(), activeRuns: this.deps.runs.count(),
			lastActivityAt: this.lastActivityAt, diagnostics: [...this.diagnostics], deployments,
			issues: issues.map(row => ({ id: row.id, title: row.title, dimension: row.dimension, targetKind: row.target_kind,
				state: row.status, reason: this.deps.store.events(row.id)[0]?.reason, detections: row.repeat_count, evidenceRefs: row.evidence_refs, updatedAt: row.updated_at })),
			runs: runs.map(row => ({ runId: row.run_id, status: row.status ?? "running", outcome: row.outcome,
				businessOutcome: row.business_outcome, startedAt: row.started_at, endedAt: row.ended_at, durationMs: row.duration_ms })),
		};
	}
	subscribe(listener: () => void): () => void { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
	private changed(): void { for (const listener of [...this.listeners]) { try { listener(); } catch { /* UI observer only. */ } } }
	dispose(): void {
		this.disposed = true;
		this.unsubscribeRuns(); this.unsubscribeConfig(); this.listeners.clear(); this.tracked.clear(); this.deps.control.dispose();
	}
}
export type ImprovementStatus = ReturnType<ImprovementRuntime["status"]>;
