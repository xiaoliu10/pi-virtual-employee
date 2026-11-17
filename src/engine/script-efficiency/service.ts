import * as fs from 'node:fs';
import { basename, extname, resolve, sep } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import type { AnalysisResult, VerificationResult, ServiceOptions, VersionRecord } from './contracts.js';
import { atomicWrite, rejectSymlinks, VersionStore } from './store.js';
export type { AnalysisResult, VerificationResult } from './contracts.js';

const MAX_SOURCE = 256 * 1024;
const TIMEOUT = 10_000;
const hash = (source: string) => createHash('sha256').update(source).digest('hex');
interface Snapshot { path: string; source: string; hash: string; mode: number }
interface Job extends Snapshot { epoch: number; key: string }

/** Only the analyzer CLI is spawned. Target scripts are observed, never replayed. */
export class ScriptEfficiencyService {
  private readonly store: VersionStore;
  private epoch = 0;
  private disposed = false;
  private active = new Map<string, number>();
  private pendingRollbacks = new Map<string, VersionRecord>();
  private queue: Job[] = [];
  private seen = new Map<string, number>();
  private worker = false;
  private controller?: AbortController;
  private unsubscribe?: () => void;
  private readonly now: () => number;
  constructor(private readonly opts: ServiceOptions) {
    this.store = new VersionStore(resolve(opts.rootDir));
    this.now = opts.now ?? Date.now;
    this.unsubscribe = opts.subscribe?.(() => {
      // Synchronous epoch is the authority, even if injected promises ignore abort.
      this.epoch++;
      this.controller?.abort();
      this.queue = [];
      this.seen.clear();
      this.changed();
    });
  }
  private enabled(): boolean { return !this.disposed && this.opts.enabled() === true; }
  private changed(): void { try { this.opts.onChange?.(); } catch { /* observer cannot affect lifecycle */ } }
  private snapshot(path: string): Snapshot {
    path = resolve(path);
    if (extname(path).toLowerCase() !== '.py' || path === this.store.root || path.startsWith(this.store.root + sep) ||
        /(?:^|[/\\])(?:\.git|\.ssh|\.aws|\.config|node_modules)(?:[/\\]|$)/.test(path) ||
        // Protected roots on BOTH platforms regardless of runtime OS (review F9):
        // the POSIX list alone was a functional no-op on Windows, the primary target.
        /^\/(?:etc|usr|bin|sbin|System|Library|proc|sys|dev)(?:\/|$)/.test(path) ||
        /^[a-zA-Z]:[\\/](?:Windows|Program Files|Program Files \(x86\)|ProgramData)(?:[\\/]|$)/i.test(path) ||
        (this.opts.allowedScript && !this.opts.allowedScript(path))) throw new Error('unsupported-path');
    rejectSymlinks(path);
    const stat = fs.statSync(path);
    if (!stat.isFile() || stat.size > MAX_SOURCE || (stat.mode & 0o444) === 0) throw new Error('unreadable-source');
    const buffer = fs.readFileSync(path);
    if (buffer.byteLength > MAX_SOURCE) throw new Error('oversized-source');
    const source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer);
    if (source.includes('\0')) throw new Error('invalid-source');
    return { path: fs.realpathSync(path), source, hash: hash(source), mode: stat.mode & 0o777 };
  }
  private recover(): void {
    let dirty = false;
    for (const version of this.store.load().versions) {
      if (version.state !== 'pending') continue;
      try { version.state = this.snapshot(version.path).hash === version.candidateHash ? 'applied' : 'interrupted'; }
      catch { version.state = 'interrupted'; }
      dirty = true;
    }
    if (dirty) this.store.save();
  }
  async beginRun(input: { scriptPath: string; conversationId: string; runId: string }): Promise<{ finish: (result: { ok: boolean; durationMs: number; skipped?: boolean }) => void } | undefined> {
    if (!this.enabled()) return undefined; // Absolutely no filesystem operations before this gate.
    let snap: Snapshot;
    try { snap = this.snapshot(input.scriptPath); this.recover(); } catch { return undefined; }
    const epoch = this.epoch;
    this.active.set(snap.path, (this.active.get(snap.path) ?? 0) + 1);
    let finished = false;
    return { finish: result => {
      if (finished) return;
      finished = true;
      const count = (this.active.get(snap.path) ?? 1) - 1;
      if (count) this.active.set(snap.path, count); else this.active.delete(snap.path);
      // A refused command never spawned the script (executor gate refusal or a
      // user abort that killed it): release the lease but record NOTHING — it is
      // not natural-run evidence, so it must neither enqueue analysis nor arm
      // the failure rollback. (Integration contract, parent wiring run_script.)
      if (result.skipped) return;
      try {
        this.record(snap, result.ok ? 'run-ok' : 'run-failed', 'natural-run', [], result.durationMs);
        if (!result.ok) {
          const version = [...this.store.load().versions].reverse().find(v => v.path === snap.path && v.state === 'applied' && v.candidateHash === snap.hash);
          this.queue = this.queue.filter(job => job.path !== snap.path || job.hash !== snap.hash);
          if (version) this.pendingRollbacks.set(snap.path, version);
        } else if (this.enabled() && epoch === this.epoch) this.enqueue(snap, epoch);
        const rollback = this.pendingRollbacks.get(snap.path);
        // Restore ONLY on a failed non-skipped finish (review F8): a later ok
        // run must not consume the armed rollback, and a skipped (refused/
        // aborted) run leaves it armed for the next real failure.
        if (!count && rollback && !result.ok) {
          this.pendingRollbacks.delete(snap.path);
          this.restore(rollback, 'later-natural-run-failed');
        }
      } catch { /* Persistence failure never breaks a natural run. */ }
      this.changed();
      this.kick();
    } };
  }
  status() {
    // peekIncludingStored keeps rollback ids discoverable after a restart with
    // the switch OFF (review F1) without breaking the never-enabled zero-IO contract.
    return { enabled: this.enabled(), running: this.worker, queued: this.queue.length, recent: this.store.peekIncludingStored() };
  }
  private record(snap: Snapshot, state: string, reason: string, evidence: string[] = [], durationMs?: number, id: string = randomUUID()): void {
    this.store.add({ id, script: basename(snap.path), state, reason, hash: snap.hash, timestamp: this.now(),
      evidence, ...(durationMs !== undefined && Number.isFinite(durationMs) ? { durationMs: Math.max(0, durationMs) } : {}) });
  }
  private enqueue(snap: Snapshot, epoch: number): void {
    if (this.store.load().versions.some(v => v.path === snap.path && v.state === 'applied' && v.candidateHash === snap.hash)) return;
    const key = `${snap.path}:${snap.hash}`;
    if ((this.seen.get(key) ?? -Infinity) > this.now()) return;
    if (this.queue.some(j => j.key === key)) return;
    if (this.queue.length >= 32) return;
    this.queue.push({ ...snap, epoch, key });
  }
  private valid(job: Job, signal: AbortSignal): boolean {
    return this.enabled() && job.epoch === this.epoch && !signal.aborted;
  }
  private kick(): void {
    if (this.worker || !this.enabled()) return;
    const index = this.queue.findIndex(job => !this.active.has(job.path));
    if (index < 0) return;
    const [job] = this.queue.splice(index, 1);
    this.worker = true;
    this.seen.set(job.key, Infinity);
    const controller = this.controller = new AbortController();
    void this.process(job, controller.signal).catch(() => {
      try { this.record(job, 'skipped', 'analysis-failed'); } catch { /* private storage unavailable */ }
    }).finally(() => {
      if (job.epoch === this.epoch) this.seen.set(job.key, this.now() + 60_000);
      while (this.seen.size > 256) this.seen.delete(this.seen.keys().next().value!);
      this.worker = false;
      if (this.controller === controller) this.controller = undefined;
      this.changed();
      this.kick();
    });
  }
  private async bounded<T>(operation: (signal: AbortSignal) => Promise<T>, signal: AbortSignal): Promise<T> {
    if (signal.aborted) throw new Error('cancelled');
    let timer: ReturnType<typeof setTimeout> | undefined;
    let abort: () => void = () => {};
    try {
      return await new Promise<T>((accept, reject) => {
        abort = () => reject(new Error('cancelled'));
        signal.addEventListener('abort', abort, { once: true });
        timer = setTimeout(() => reject(new Error('analysis-timeout')), TIMEOUT);
        Promise.resolve().then(() => operation(signal)).then(accept, reject);
      });
    } finally {
      clearTimeout(timer); signal.removeEventListener('abort', abort);
    }
  }
  private async process(job: Job, signal: AbortSignal): Promise<void> {
    if (!this.valid(job, signal)) return;
    const analysis = await this.bounded(s => this.opts.analyze ? this.opts.analyze(job.source, s) : this.cli<AnalysisResult>('analyze', { source: job.source }, s), signal);
    if (!this.valid(job, signal)) return;
    const candidate = analysis?.version === 1 ? analysis.candidate?.source : undefined;
    if (typeof candidate !== 'string' || !candidate || candidate === job.source || Buffer.byteLength(candidate) > MAX_SOURCE || candidate.includes('\0')) {
      this.record(job, 'skipped', 'no-supported-candidate'); return;
    }
    const verification = await this.bounded(s => this.opts.verify ? this.opts.verify(job.source, candidate, s) : this.cli<VerificationResult>('verify', { baseline: job.source, candidate }, s), signal);
    if (!this.valid(job, signal)) return;
    if (verification?.ok !== true) { this.record(job, 'skipped', 'verification-failed'); return; }
    if (this.active.has(job.path) || this.snapshot(job.path).hash !== job.hash) {
      this.record(job, 'skipped', 'baseline-changed-or-active'); return;
    }
    const id = randomUUID();
    this.store.copy(id, 'baseline', job.source);
    this.store.copy(id, 'candidate', candidate);
    const version: VersionRecord = { id, path: job.path, baselineHash: job.hash, candidateHash: hash(candidate), mode: job.mode, timestamp: this.now(), state: 'pending' };
    this.store.load().versions.push(version);
    this.store.save();
    // No awaits across the final lease/hash/epoch check and same-directory rename.
    const current = this.snapshot(job.path);
    if (!this.valid(job, signal) || this.active.has(job.path) || current.hash !== job.hash) {
      version.state = 'interrupted'; this.store.save(); return;
    }
    if (version.mode !== current.mode) { version.mode = current.mode; this.store.save(); }
    atomicWrite(job.path, candidate, current.mode);
    version.state = 'applied';
    this.store.save();
    this.store.prune();
    // Fixed evidence only: analyzer strings may contain source or credentials.
    this.record(job, 'applied', 'verified-constrained-transformation', ['independent-verifier-ok', 'baseline-sha256-matched', 'no-active-runs'], undefined, id);
  }
  private restore(version: VersionRecord, reason: string): { ok: boolean; reason?: string } {
    if (this.disposed) return { ok: false, reason: 'disposed' };
    if (this.active.has(version.path)) return { ok: false, reason: 'active-run' };
    const snap = this.snapshot(version.path);
    if (snap.hash !== version.candidateHash) return { ok: false, reason: 'current-hash-mismatch' };
    const baseline = this.store.copy(version.id, 'baseline');
    if (hash(baseline) !== version.baselineHash) return { ok: false, reason: 'backup-hash-mismatch' };
    if (this.active.has(version.path) || this.snapshot(version.path).hash !== version.candidateHash) return { ok: false, reason: 'current-hash-mismatch' };
    atomicWrite(version.path, baseline, version.mode);
    version.state = 'rolled-back'; this.store.save();
    this.store.prune();
    this.record(snap, 'rolled-back', reason, ['candidate-sha256-matched'], undefined, version.id);
    this.changed();
    return { ok: true };
  }
  async rollback(id: string): Promise<{ ok: boolean; reason?: string }> {
    try {
      this.recover();
      const version = this.store.load().versions.find(v => v.id === id && v.state === 'applied');
      return version ? this.restore(version, 'manual-rollback') : { ok: false, reason: 'version-not-applied' };
    } catch { return { ok: false, reason: 'rollback-unavailable' }; }
  }
  dispose(): void {
    this.disposed = true; this.epoch++; this.queue = []; this.controller?.abort(); this.unsubscribe?.(); this.changed();
  }
  private cli<T>(mode: 'analyze' | 'verify', input: object, signal: AbortSignal): Promise<T> {
    return new Promise((accept, reject) => {
      const child = spawn(this.opts.pythonCommand ?? 'python3', [this.opts.analyzerPath, mode], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      const chunks: Buffer[] = [];
      let bytes = 0;
      let settled = false;
      const finish = (error?: Error, value?: T) => {
        if (settled) return;
        settled = true; clearTimeout(timer); signal.removeEventListener('abort', abort);
        if (error) { child.kill('SIGKILL'); reject(error); } else accept(value!);
      };
      const abort = () => finish(new Error('analyzer-cancelled'));
      const timer = setTimeout(() => finish(new Error('analyzer-timeout')), TIMEOUT);
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
      child.on('error', () => finish(new Error('analyzer-unavailable')));
      child.stdin.on('error', () => finish(new Error('analyzer-input-failed')));
      child.stdout.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > 2 * 1024 * 1024) finish(new Error('analyzer-output-limit')); else chunks.push(chunk);
      });
      // Drain stderr without retaining or exposing command output.
      child.stderr.on('data', (chunk: Buffer) => { bytes += chunk.length; if (bytes > 2 * 1024 * 1024) finish(new Error('analyzer-output-limit')); });
      child.on('close', code => {
        if (code !== 0) { finish(new Error('analyzer-failed')); return; }
        try { finish(undefined, JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))) as T); }
        catch { finish(new Error('invalid-analyzer-response')); }
      });
      child.stdin.end(JSON.stringify(input));
    });
  }
}
