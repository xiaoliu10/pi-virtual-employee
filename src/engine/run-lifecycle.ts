import type { CommandStatus } from "./command-session.js";

/** Trusted executor metadata. Never accepted from public tool arguments. */
export interface RunContext {
	runId: string;
	scriptPath?: string;
	versionId?: string;
	taskId?: string;
}

export interface RunStarted extends RunContext {
	processSessionId: string;
	conversationId: string;
	startedAt: number;
	background: boolean;
}

export interface RunFinished extends RunStarted {
	endedAt: number;
	durationMs: number;
	status: CommandStatus;
	code: number | null;
	outcome: "succeeded" | "failed" | "cancelled" | "not-started" | "unknown";
}

/** Internal, synchronous notification seam. No command text, arguments or output. */
export interface RunObserver {
	started(event: RunStarted): void;
	finished(event: RunFinished): void;
}

export function commandOutcome(status: CommandStatus, code: number | null): RunFinished["outcome"] {
	if (status === "failed") return "not-started";
	if (status === "killed") return "cancelled";
	if (status === "timed_out") return "failed";
	if (status === "exited") return code === 0 ? "succeeded" : code === null ? "unknown" : "failed";
	return "unknown";
}

/** Observability failures cannot change execution or leak observer error payloads. */
export function notifyRunObserver(observer: RunObserver | undefined, kind: "started", event: RunStarted): void;
export function notifyRunObserver(observer: RunObserver | undefined, kind: "finished", event: RunFinished): void;
export function notifyRunObserver(observer: RunObserver | undefined, kind: "started" | "finished", event: RunStarted | RunFinished): void {
	try {
		if (kind === "started") observer?.started({ ...event });
		else observer?.finished({ ...event } as RunFinished);
	} catch {
		// Best effort; observer implementations own their diagnostics.
	}
}
