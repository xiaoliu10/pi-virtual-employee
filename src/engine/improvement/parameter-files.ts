import { constants, closeSync, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, realpathSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RunFinished, RunObserver, RunStarted } from "../run-lifecycle.js";

export interface RunParameterFiles extends RunObserver {
	allocate(runId: string, directoryName: string, body: string): string;
	/** A refusal is authoritative only before any process start was observed. */
	invocationReturned(runId: string, result: { refused?: boolean }): void;
}

export const PARAMETER_LIMITS = { fileBytes: 1024 * 1024, files: 256, totalBytes: 16 * 1024 * 1024 } as const;
const capabilityError = () => new Error("参数文件能力不可用：容量已满、路径不安全或需要核对遗留运行；未执行脚本。请核对运行状态后重试。");
type Lease = { file: string; dir: string; dev: number; ino: number; processSessionId?: string };

/** Independent of RSI enablement. Unknown files count against capacity and are never age-pruned.
 * One instance per profile, subscribed to the shared executor's run tracker.
 * The profile directory is a trusted application directory; managed descendants reject symlinks.
 */
export class ParameterFileManager implements RunParameterFiles {
	private readonly leases = new Map<string, Lease>();
	constructor(private readonly userDataDir: string) {}

	private root(): string {
		// Resolve the trusted profile anchor (e.g. macOS /tmp), then reject links below it.
		mkdirSync(this.userDataDir, { recursive: true, mode: 0o700 });
		const root = join(realpathSync(this.userDataDir), "script-params");
		if (/[&|<>^%()\r\n\t"'`$]/.test(root)) throw capabilityError();
		this.directory(root);
		return root;
	}
	private directory(path: string): void {
		try { mkdirSync(path, { mode: 0o700 }); } catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
		const stat = lstatSync(path);
		if (!stat.isDirectory() || stat.isSymbolicLink()) throw capabilityError();
		if (process.platform !== "win32" && (stat.mode & 0o077) !== 0) throw capabilityError();
	}
	private usage(root: string): { files: number; bytes: number; unknownFiles: number } {
		let files = 0, bytes = 0, unknownFiles = 0, entries = 0;
		const known = new Set([...this.leases.values()].map(lease => lease.file));
		const scan = (dir: string, depth: number) => {
			for (const name of readdirSync(dir)) {
				if (++entries > 1024) throw capabilityError();
				const path = join(dir, name), stat = lstatSync(path);
				if (stat.isSymbolicLink()) throw capabilityError();
				if (stat.isDirectory() && depth === 0) scan(path, 1);
				else if (stat.isFile()) { files++; bytes += stat.size; if (!known.has(path)) unknownFiles++; }
				else throw capabilityError();
			}
		};
		scan(root, 0);
		return { files, bytes, unknownFiles };
	}
	/** Explicit reconciliation report; does not delete or guess whether old processes survived. */
	reconcile(): { files: number; bytes: number; unknownFiles: number } {
		try { return this.usage(this.root()); } catch { throw capabilityError(); }
	}
	allocate(runId: string, directoryName: string, body: string): string {
		try {
			if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(runId) || !/^[\w.-]+-[0-9a-f]{8}$/.test(directoryName) || directoryName.length > 200 || this.leases.has(runId)) throw capabilityError();
			const bytes = Buffer.byteLength(body, "utf8");
			if (bytes > PARAMETER_LIMITS.fileBytes) throw capabilityError();
			const root = this.root(), usage = this.usage(root);
			if (usage.files >= PARAMETER_LIMITS.files || usage.bytes + bytes > PARAMETER_LIMITS.totalBytes) throw capabilityError();
			const dir = join(root, directoryName);
			this.directory(dir);
			const file = join(dir, `${runId}.json`);
			const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
			try {
				if (process.platform !== "win32") fchmodSync(fd, 0o600);
				const stat = fstatSync(fd);
				this.leases.set(runId, { file, dir, dev: stat.dev, ino: stat.ino });
				writeFileSync(fd, body, { encoding: "utf8" });
			} catch (error) { closeSync(fd); this.remove(runId); throw error; }
			closeSync(fd);
			return file;
		} catch { throw capabilityError(); }
	}
	started(event: RunStarted): void {
		const lease = this.leases.get(event.runId);
		if (lease && !lease.processSessionId) lease.processSessionId = event.processSessionId;
	}
	finished(event: RunFinished): void {
		const lease = this.leases.get(event.runId);
		if (lease?.processSessionId === event.processSessionId && event.status !== "running") this.remove(event.runId);
	}
	invocationReturned(runId: string, result: { refused?: boolean }): void {
		const lease = this.leases.get(runId);
		if (lease && !lease.processSessionId && result.refused) this.remove(runId);
	}
	private remove(runId: string): void {
		const lease = this.leases.get(runId);
		if (!lease) return;
		try {
			this.root(); this.directory(lease.dir);
			const stat = lstatSync(lease.file);
			if (!stat.isFile() || stat.isSymbolicLink() || stat.dev !== lease.dev || stat.ino !== lease.ino) return;
			unlinkSync(lease.file);
			this.leases.delete(runId);
			try { rmdirSync(lease.dir); } catch { /* Other invocations still own this directory. */ }
		} catch { /* Retain accounting; future allocation reports unsafe storage or capacity refusal. */ }
	}
}

const defaults = new Map<string, ParameterFileManager>();
/** Compatibility fallback: bounded, but unknown lifetimes stay retained until explicit reconciliation. */
export function defaultParameterFiles(userDataDir: string): ParameterFileManager {
	let manager = defaults.get(userDataDir);
	if (!manager) { manager = new ParameterFileManager(userDataDir); defaults.set(userDataDir, manager); }
	return manager;
}
