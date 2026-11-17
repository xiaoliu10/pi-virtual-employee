import { resolve } from "node:path";
import type { RunFinished, RunObserver, RunStarted } from "../run-lifecycle.js";

/** Memory-only leases exist even with RSI disabled. Process outcome is not business acceptance. */
export class ImprovementRunTracker implements RunObserver {
	private readonly active = new Map<string, RunStarted>();
	private readonly observers = new Set<RunObserver>();
	constructor(private readonly onActivity?: (active: number) => void) {}
	subscribe(observer: RunObserver): () => void {
		this.observers.add(observer);
		return () => { this.observers.delete(observer); };
	}
	started(event: RunStarted): void {
		if (this.active.has(event.runId)) return;
		this.active.set(event.runId, { ...event });
		this.activity();
		for (const observer of [...this.observers]) {
			try { observer.started({ ...event }); } catch { /* Independent subscribers cannot break leases. */ }
		}
	}
	finished(event: RunFinished): void {
		const start = this.active.get(event.runId);
		if (!start || start.processSessionId !== event.processSessionId) return;
		this.active.delete(event.runId);
		// Trust the internally captured identity rather than mutable completion metadata.
		const finished: RunFinished = { ...event, ...start };
		for (const observer of [...this.observers]) {
			try { observer.finished({ ...finished }); } catch { /* Keep notifying other subscribers. */ }
		}
		this.activity();
	}
	private activity(): void { try { this.onActivity?.(this.active.size); } catch { /* Metrics only. */ } }
	count(): number { return this.active.size; }
	isVersionActive(versionId: string): boolean { return [...this.active.values()].some(run => run.versionId === versionId); }
	isPathActive(scriptPath: string): boolean {
		const path = resolve(scriptPath);
		return [...this.active.values()].some(run => run.scriptPath && resolve(run.scriptPath) === path);
	}
	/** Used when persistence is enabled mid-run; never synthesizes a success. */
	snapshot(): RunStarted[] { return [...this.active.values()].map(run => ({ ...run })); }
}
