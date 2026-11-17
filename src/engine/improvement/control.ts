import { randomUUID } from "node:crypto";

/** Internal policy, not model-editable configuration. */
export interface ImprovementBudget {
	maxQueued: number;
	maxAttemptsPerIssue: number;
	maxJobsPerDay: number;
	jobTimeoutMs: number;
	cooldownMs: number;
}
export const DEFAULT_IMPROVEMENT_BUDGET: Readonly<ImprovementBudget> = Object.freeze({
	maxQueued: 16, maxAttemptsPerIssue: 2, maxJobsPerDay: 12,
	jobTimeoutMs: 180_000, cooldownMs: 86_400_000,
});
export interface ImprovementPermit {
	readonly id: string;
	readonly generation: number;
	readonly signal: AbortSignal;
	/** Check immediately before committing; no await between this and commit. */
	current(): boolean;
}
export interface ControlledJob {
	/** Scope-qualified issue id from the trusted ledger, never a model-provided title. */
	issueId: string;
	run(permit: ImprovementPermit): Promise<void>;
}
interface Attempt { count: number; resetAt: number }
export interface ImprovementControlState {
	version: 1;
	generation: number;
	daily: { count: number; resetAt: number };
	attempts: Array<[string, Attempt]>;
}
export interface ImprovementBudgetStorage {
	load(): ImprovementControlState | undefined;
	save(state: ImprovementControlState): void;
}
interface JobResult { issueId: string; outcome: "completed" | "cancelled" | "failed" | "timed-out" }

/** Single-worker authorization and resource control. Persistence belongs to the ledger. */
export class ImprovementControl {
	private generation = 0;
	private enabled = false;
	private disposed = false;
	private queue: ControlledJob[] = [];
	private active?: { issueId: string; controller: AbortController; id: string };
	private attempts = new Map<string, Attempt>();
	private daily = { count: 0, resetAt: 0 };
	private busy = false;
	private foregroundProbe?: () => boolean;
	setForegroundProbe(probe: () => boolean): void { this.foregroundProbe = probe; }
	private foregroundBusy(): boolean {
		try { return this.busy || this.foregroundProbe?.() === true; } catch { return true; }
	}
	private lastResult?: JobResult;
	private restored = false;
	private storageFailed = false;
	private budget: Readonly<ImprovementBudget>;
	constructor(private readonly options: {
		budget?: Partial<ImprovementBudget>;
		now?: () => number;
		onResult?: (result: JobResult) => void;
		storage?: ImprovementBudgetStorage;
	} = {}) {
		this.budget = Object.freeze({ ...DEFAULT_IMPROVEMENT_BUDGET, ...options.budget });
		for (const value of Object.values(this.budget)) {
			if (!Number.isSafeInteger(value) || value < 1) throw new Error("invalid-improvement-budget");
		}
	}
	private now(): number { return (this.options.now ?? Date.now)(); }
	setEnabled(value: boolean): void {
		if (this.disposed || value === this.enabled) return;
		if (value && !this.restored) {
			try {
				const saved = this.options.storage?.load();
				if (saved) { this.generation = saved.generation; this.daily = { ...saved.daily }; this.attempts = new Map(saved.attempts.map(([key, state]) => [key, { ...state }])); }
				this.restored = true;
			} catch { this.storageFailed = true; return; }
		}
		this.enabled = value === true;
		this.generation++;
		this.queue = [];
		this.active?.controller.abort();
		// Store generation before enabling work; disable invalidates even if storage fails.
		if (!this.persist()) this.enabled = false;
		this.kick();
	}
	private persist(): boolean {
		try {
			this.options.storage?.save({ version: 1, generation: this.generation, daily: { ...this.daily }, attempts: [...this.attempts].map(([key, state]) => [key, { ...state }]) });
			this.storageFailed = false; return true;
		} catch { this.storageFailed = true; this.enabled = false; this.queue = []; this.active?.controller.abort(); return false; }
	}
	setForegroundBusy(value: boolean): void { this.busy = value; if (!value) this.kick(); }
	enqueue(job: ControlledJob): { accepted: boolean; reason?: string } {
		if (!this.enabled || this.disposed) return { accepted: false, reason: "disabled" };
		if (!job.issueId || job.issueId.length > 200) return { accepted: false, reason: "invalid-issue" };
		if (this.active?.issueId === job.issueId || this.queue.some(j => j.issueId === job.issueId)) return { accepted: false, reason: "duplicate" };
		if (this.queue.length >= this.budget.maxQueued) return { accepted: false, reason: "queue-full" };
		const attempt = this.attempts.get(job.issueId);
		if (attempt && attempt.resetAt > this.now() && attempt.count >= this.budget.maxAttemptsPerIssue) return { accepted: false, reason: "cooldown" };
		this.queue.push(job);
		this.kick();
		return { accepted: true };
	}
	status() {
		return { enabled: this.enabled && !this.disposed, generation: this.generation,
			running: !!this.active, queued: this.queue.length, foregroundBusy: this.foregroundBusy(),
			jobsInWindow: this.daily.count, storageFailed: this.storageFailed, lastResult: this.lastResult ? { ...this.lastResult } : undefined };
	}
	/** Explicit idle/event tick; callers own the recovery timer. */
	tick(): void { this.kick(); }
	private kick(): void {
		if (!this.enabled || this.disposed || this.active || this.foregroundBusy() || !this.queue.length) return;
		const now = this.now();
		if (now >= this.daily.resetAt) this.daily = { count: 0, resetAt: now + 86_400_000 };
		if (this.daily.count >= this.budget.maxJobsPerDay) return;
		for (const [key, attempt] of this.attempts) if (attempt.resetAt <= now) this.attempts.delete(key);
		const job = this.queue.shift()!;
		const attempt = this.attempts.get(job.issueId) ?? { count: 0, resetAt: now + this.budget.cooldownMs };
		if (attempt.count >= this.budget.maxAttemptsPerIssue) { this.kick(); return; }
		// Bound accounting cardinality without evicting active cooldowns.
		if (!this.attempts.has(job.issueId) && this.attempts.size >= 1024) return;
		attempt.count++;
		this.attempts.set(job.issueId, attempt);
		this.daily.count++;
		// Charge before dispatch. A restart cannot erase attempts already spent.
		if (!this.persist()) return;
		const controller = new AbortController();
		const id = randomUUID(), generation = this.generation;
		this.active = { issueId: job.issueId, controller, id };
		const permit: ImprovementPermit = Object.freeze({ id, generation, signal: controller.signal,
			current: () => !this.disposed && this.enabled && this.generation === generation && !controller.signal.aborted && this.active?.id === id,
		});
		let timedOut = false;
		const timer = setTimeout(() => { timedOut = true; controller.abort(); }, this.budget.jobTimeoutMs);
		// Keep the slot until the producer settles. Racing an abort-ignoring
		// operation would launch another optimizer while the first still runs.
		void Promise.resolve().then(() => {
			if (permit.current()) return job.run(permit);
		}).then(() => {
			this.lastResult = { issueId: job.issueId, outcome: timedOut ? "timed-out" : permit.current() ? "completed" : "cancelled" };
		}, () => {
			this.lastResult = { issueId: job.issueId, outcome: timedOut ? "timed-out" : controller.signal.aborted ? "cancelled" : "failed" };
		}).finally(() => {
			clearTimeout(timer);
			this.active = undefined;
			try { if (this.lastResult) this.options.onResult?.({ ...this.lastResult }); }
			catch { /* Reporting does not grant or revoke execution authority. */ }
			this.kick();
		});
	}
	dispose(): void { this.disposed = true; this.enabled = false; this.generation++; this.queue = []; this.active?.controller.abort(); }
}
