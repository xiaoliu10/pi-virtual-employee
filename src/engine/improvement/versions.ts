import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, parse } from "node:path";
import type { DB } from "../../db/sqlite.js";

export interface VersionManifest {
 family: string; kind: "script" | "skill" | "workflow" | "rules"; entry: string;
 files: Record<string, string>; baselineId?: string; contractHash: string; environmentHash: string; scopeKey: string;
}
export interface VersionInfo extends Omit<VersionManifest, "files"> { id: string; rootDir: string; hash: string }
export interface VersionLease { version: VersionInfo; entryPath: string; release(): void }
type Row = { id: string; manifest: string; quarantined: number };
type Pointer = { stable: string; trial: string | null; previous: string | null; trial_used: number };
const fail = (): never => { throw new Error("invalid-version-bundle"); };
function text(value: unknown): asserts value is string {
 if (typeof value !== "string" || !value || value.length > 256 || /[\x00-\x1f]/.test(value)) fail();
}
function pathCheck(path: string): void {
 if (typeof path !== "string" || path.length > 240 || path.includes("\\")) fail();
 for (const part of path.split("/")) {
  if (!part || part === "." || part === ".." || /[<>:"|?*\x00-\x1f]/.test(part) || /[. ]$/.test(part) || /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i.test(part) || !/^[\x20-\x7e]+$/.test(part)) fail();
 }
}
function normalize(m: VersionManifest): VersionManifest {
 if (!m || Object.keys(m).some(k => !["family", "kind", "entry", "files", "baselineId", "contractHash", "environmentHash", "scopeKey"].includes(k))) fail();
 for (const v of [m.family, m.scopeKey, m.contractHash, m.environmentHash]) text(v);
 if (!["script", "skill", "workflow", "rules"].includes(m.kind)) fail();
 if (m.baselineId !== undefined && !/^[a-f0-9]{64}$/.test(m.baselineId)) fail();
 pathCheck(m.entry);
 if (!m.files || typeof m.files !== "object" || Array.isArray(m.files)) fail();
 const keys = Object.keys(m.files).sort();
 if (!keys.length || keys.length > 100 || !Object.hasOwn(m.files, m.entry)) fail();
 const seen = new Map<string, string>(); let total = 0;
 const files: Record<string, string> = Object.create(null);
 for (const key of keys) {
  pathCheck(key);
  const parts = key.split("/");
  for (let i = 1; i <= parts.length; i++) {
   const prefix = parts.slice(0, i).join("/"); const lower = prefix.toLowerCase();
   if (seen.has(lower) && seen.get(lower) !== prefix) fail();
   seen.set(lower, prefix);
   if (i < parts.length && keys.includes(prefix)) fail();
  }
  const value = m.files[key];
  if (typeof value !== "string" || Buffer.from(value).toString("utf8") !== value) fail();
  const bytes = Buffer.byteLength(value); total += bytes;
  if (bytes > 256 * 1024 || total > 2 * 1024 * 1024) fail();
  files[key] = value;
 }
 return { family: m.family, kind: m.kind, entry: m.entry, files, ...(m.baselineId ? { baselineId: m.baselineId } : {}), contractHash: m.contractHash, environmentHash: m.environmentHash, scopeKey: m.scopeKey };
}
const digest = (m: VersionManifest): string => createHash("sha256").update(JSON.stringify(normalize(m))).digest("hex");
// Failed bytes remain blocked even when a builder changes baseline or evidence metadata.
const contentDigest = (m: VersionManifest): string => {
 const normalized = normalize(m);
 return createHash("sha256").update(JSON.stringify(normalized.files)).digest("hex");
};
let savepointSequence = 0;
function safeDirectory(path: string, create = false): void {
 const absolute = resolve(path); const root = parse(absolute).root; let current = root;
 for (const part of absolute.slice(root.length).split("/").filter(Boolean)) {
  current = join(current, part);
  if (!existsSync(current) && create) mkdirSync(current, { mode: 0o700 });
  const stat = lstatSync(current);
  if (stat.isSymbolicLink() || !stat.isDirectory()) fail();
 }
}

/** Immutable snapshots only. This module never executes bundle source. Caller owns authorization and business evaluation. */
export class VersionBundles {
 private readonly db: DB; private readonly root: string; private readonly now: () => number;
 constructor(options: { db: DB; rootDir: string; now?: () => number }) {
  this.db = options.db; this.root = resolve(options.rootDir); this.now = options.now ?? Date.now;
  safeDirectory(this.root, true); chmodSync(this.root, 0o700);
  this.db.exec(`CREATE TABLE IF NOT EXISTS rsi_versions(id TEXT PRIMARY KEY,manifest TEXT NOT NULL,quarantined INTEGER NOT NULL DEFAULT 0,created INTEGER NOT NULL);
   CREATE TABLE IF NOT EXISTS rsi_version_pointers(family TEXT NOT NULL,scope TEXT NOT NULL,stable TEXT NOT NULL,trial TEXT,previous TEXT,trial_used INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(family,scope));
   CREATE TABLE IF NOT EXISTS rsi_version_pins(run TEXT PRIMARY KEY,version TEXT NOT NULL,family TEXT NOT NULL,scope TEXT NOT NULL);`);
 }
 private atomic<T>(fn: () => T): T {
  const name = `rsi_versions_${++savepointSequence}`;
  this.db.exec(`SAVEPOINT ${name}`);
  try { const result = fn(); this.db.exec(`RELEASE SAVEPOINT ${name}`); return result; }
  catch (error) {
   this.db.exec(`ROLLBACK TO SAVEPOINT ${name}`);
   this.db.exec(`RELEASE SAVEPOINT ${name}`);
   throw error;
  }
 }
 private contentQuarantined(manifest: VersionManifest): boolean {
  const hash = contentDigest(manifest);
  const rows = this.db.prepare("SELECT manifest FROM rsi_versions WHERE quarantined=1").all() as { manifest: string }[];
  return rows.some(row => {
  const failed = normalize(JSON.parse(row.manifest));
  return failed.family === manifest.family && failed.scopeKey === manifest.scopeKey && failed.kind === manifest.kind && failed.entry === manifest.entry && failed.contractHash === manifest.contractHash && failed.environmentHash === manifest.environmentHash && contentDigest(failed) === hash;
 });
 }
 private blocked(id: string): boolean {
  const row = this.row(id);
  return !row || !!row.quarantined || this.contentQuarantined(JSON.parse(row.manifest));
 }
 private row(id: string): Row | undefined { return this.db.prepare("SELECT * FROM rsi_versions WHERE id=?").get(id) as Row | undefined; }
 private pointer(family: string, scopeKey: string): Pointer | undefined { return this.db.prepare("SELECT * FROM rsi_version_pointers WHERE family=? AND scope=?").get(family, scopeKey) as Pointer | undefined; }
 get(id: string): VersionInfo | undefined {
  const row = this.row(id); if (!row) return undefined;
  const { files: _files, ...manifest } = normalize(JSON.parse(row.manifest));
  return { ...manifest, id, hash: id, rootDir: join(this.root, id) };
 }
 stage(manifest: VersionManifest): VersionInfo {
  const m = normalize(manifest); const id = digest(m); let created = false;
  try {
   return this.atomic(() => {
    if (this.contentQuarantined(m)) fail();
    const old = this.row(id);
    if (old) { if (old.quarantined || !this.verify(id)) fail(); return this.get(id)!; }
    safeDirectory(this.root);
    const count = this.db.prepare("SELECT COUNT(*) AS n FROM rsi_versions").get() as { n: number };
    // Tombstones and crash leftovers count against a hard capacity; unknown files are never deleted.
    if (count.n >= 256 || readdirSync(this.root).length >= 256) throw new Error("version-capacity-exhausted");
    const dir = join(this.root, id); mkdirSync(dir, { mode: 0o700 }); created = true;
    for (const [path, content] of Object.entries(m.files)) {
     const target = join(dir, path); safeDirectory(dirname(target), true);
     writeFileSync(target, content, { encoding: "utf8", mode: 0o600, flag: "wx" });
    }
    this.db.prepare("INSERT INTO rsi_versions(id,manifest,created) VALUES(?,?,?)").run(id, JSON.stringify(m), this.now());
    if (!this.verify(id)) fail();
    return this.get(id)!;
   });
  } catch (error) { if (created) rmSync(join(this.root, id), { recursive: true, force: true }); throw error; }
 }
 verify(id: string): boolean {
  try {
   if (!/^[a-f0-9]{64}$/.test(id)) return false;
   const row = this.row(id); if (!row) return false;
   const m = normalize(JSON.parse(row.manifest)); if (digest(m) !== id) return false;
   const dir = join(this.root, id); safeDirectory(dir);
   const actual: string[] = []; let visited = 0;
   const walk = (base: string, prefix = ""): void => {
    for (const name of readdirSync(base)) {
     if (++visited > 24000 || prefix.length > 240) fail();
     const relative = prefix + name; const file = join(base, name); const stat = lstatSync(file);
     if (stat.isSymbolicLink()) fail();
     if (stat.isDirectory()) walk(file, relative + "/");
     else { if (!stat.isFile() || stat.nlink !== 1 || stat.size > 256 * 1024) fail(); actual.push(relative); }
    }
   };
   walk(dir);
   if (actual.sort().join("\n") !== Object.keys(m.files).sort().join("\n")) return false;
   for (const [path, content] of Object.entries(m.files)) if (!readFileSync(join(dir, path)).equals(Buffer.from(content))) return false;
   return true;
  } catch { return false; }
 }
 registerStable(id: string): boolean {
  return this.atomic(() => {
   const v = this.get(id); if (!v || this.blocked(id) || !this.verify(id) || this.pointer(v.family, v.scopeKey)) return false;
   this.db.prepare("INSERT INTO rsi_version_pointers(family,scope,stable) VALUES(?,?,?)").run(v.family, v.scopeKey, id); return true;
  });
 }
 select(input: { family: string; scopeKey: string; runId: string; useTrial?: boolean }): VersionLease | undefined {
  text(input.runId); text(input.family); text(input.scopeKey);
  return this.atomic(() => {
   const pin = this.db.prepare("SELECT * FROM rsi_version_pins WHERE run=?").get(input.runId) as { family: string; scope: string; version: string } | undefined;
   if (pin && (pin.family !== input.family || pin.scope !== input.scopeKey)) throw new Error("run-scope-conflict");
   const p = this.pointer(input.family, input.scopeKey);
   const trial = !pin && input.useTrial === true && p?.trial && !p.trial_used;
   const id = pin?.version ?? (trial ? p!.trial : p?.stable);
   if (!id || !this.verify(id) || (!pin && this.blocked(id))) return undefined;
   if (!pin) {
    const count = this.db.prepare("SELECT COUNT(*) AS n FROM rsi_version_pins").get() as { n: number };
    if (count.n >= 4096) throw new Error("version-pin-capacity-exhausted");
    this.db.prepare("INSERT INTO rsi_version_pins(run,version,family,scope) VALUES(?,?,?,?)").run(input.runId, id, input.family, input.scopeKey);
    if (trial) this.db.prepare("UPDATE rsi_version_pointers SET trial_used=1 WHERE family=? AND scope=?").run(input.family, input.scopeKey);
   }
   const version = this.get(id)!;
   return { version, entryPath: join(version.rootDir, version.entry), release: () => this.completeRun(input.runId) };
  });
 }
 startTrial(input: { candidateId: string; expectedStableId: string; authorize: () => boolean }): boolean {
  return this.atomic(() => {
   const v = this.get(input.candidateId); if (!v) return false;
   const p = this.pointer(v.family, v.scopeKey); const baseline = this.get(input.expectedStableId);
   if (!p || p.trial || p.stable !== input.expectedStableId || v.baselineId !== p.stable || !baseline || baseline.kind !== v.kind || baseline.environmentHash !== v.environmentHash || this.blocked(v.id) || this.blocked(p.stable) || !this.verify(v.id) || !this.verify(p.stable)) return false;
   if (input.authorize() !== true) return false;
   const result = this.db.prepare("UPDATE rsi_version_pointers SET trial=?,trial_used=0 WHERE family=? AND scope=? AND stable=? AND trial IS NULL").run(v.id, v.family, v.scopeKey, input.expectedStableId);
   return result.changes === 1;
  });
 }
 acceptTrial(input: { family: string; scopeKey: string; versionId: string; authorize: () => boolean }): boolean {
  return this.atomic(() => {
   const p = this.pointer(input.family, input.scopeKey);
   if (!p || p.trial !== input.versionId || this.blocked(input.versionId) || !this.verify(input.versionId) || !this.verify(p.stable)) return false;
   if (input.authorize() !== true) return false;
   return this.db.prepare("UPDATE rsi_version_pointers SET previous=stable,stable=trial,trial=NULL,trial_used=0 WHERE family=? AND scope=? AND trial=? AND stable=?").run(input.family, input.scopeKey, input.versionId, p.stable).changes === 1;
  });
 }
 rollback(input: { family: string; scopeKey: string; expectedVersionId: string }): { ok: boolean; reason?: string } {
  return this.atomic(() => {
   const p = this.pointer(input.family, input.scopeKey);
   if (!p) return { ok: false, reason: "no-stable" };
   if (p.trial === input.expectedVersionId) {
    this.db.prepare("UPDATE rsi_version_pointers SET trial=NULL,trial_used=0 WHERE family=? AND scope=?").run(input.family, input.scopeKey);
   } else if (p.stable === input.expectedVersionId) {
    if (p.trial) return { ok: false, reason: "resolve-trial-first" };
    if (!p.previous || this.blocked(p.previous) || !this.verify(p.previous)) return { ok: false, reason: "no-verified-predecessor" };
    const ancestor = this.get(p.previous)?.baselineId;
    const prior = ancestor && !this.blocked(ancestor) && this.verify(ancestor) ? ancestor : null;
    this.db.prepare("UPDATE rsi_version_pointers SET stable=previous,previous=? WHERE family=? AND scope=?").run(prior, input.family, input.scopeKey);
   } else return { ok: false, reason: "stale-version" };
   this.markQuarantined(input.expectedVersionId); return { ok: true };
  });
 }
 markQuarantined(id: string, _reason?: string): void {
  // Persist only a fixed state, never caller-provided diagnostic text or credentials.
  this.db.prepare("UPDATE rsi_versions SET quarantined=1 WHERE id=?").run(id);
 }
 /**
  * Human-confirmed release (docs/design/confirmed-playbook-reinforcement.md §4.2,
  * PR #265 implementation): atomic pointer move gated INSIDE the transaction on
  * caller authorization + verification receipt. `expectedStableId: null` publishes
  * the first version; otherwise it must equal the current stable (v2 upgrade,
  * previous kept for §4.3 fallback). Deliberately separate from the RSI trial
  * channel: a human release never consumes a trial slot.
  */
 publishVerified(input: { family: string; scopeKey: string; candidateId: string; expectedStableId: string | null; authorize: () => boolean; verifiedReceipt: () => boolean }): { ok: boolean; reason?: string } {
  return this.atomic(() => {
   text(input.family); text(input.scopeKey);
   const v = this.get(input.candidateId);
   if (!v || v.family !== input.family || v.scopeKey !== input.scopeKey) return { ok: false, reason: "candidate-mismatch" };
   if (this.blocked(input.candidateId) || !this.verify(input.candidateId)) return { ok: false, reason: "candidate-unverified" };
   if (input.authorize() !== true) return { ok: false, reason: "unauthorized" };
   if (input.verifiedReceipt() !== true) return { ok: false, reason: "no-verify-receipt" };
   const p = this.pointer(input.family, input.scopeKey);
   if (input.expectedStableId === null) {
    if (p) return { ok: false, reason: "pointer-exists" };
    this.db.prepare("INSERT INTO rsi_version_pointers(family,scope,stable) VALUES(?,?,?)").run(input.family, input.scopeKey, input.candidateId);
   } else {
    if (!p || p.stable !== input.expectedStableId) return { ok: false, reason: "stale-pointer" };
    if (p.trial) return { ok: false, reason: "trial-pending" };
    if (!this.verify(input.expectedStableId)) return { ok: false, reason: "predecessor-unverified" };
    this.db.prepare("UPDATE rsi_version_pointers SET previous=stable, stable=? WHERE family=? AND scope=? AND stable=?").run(input.candidateId, input.family, input.scopeKey, input.expectedStableId);
   }
   return { ok: true };
  });
 }
 /**
  * Retire a human-published flow (acceptance retraction, design §4.3): the
  * version is quarantined AND the pointer released (or walked back to a
  * verified predecessor), so the scope can publish a fresh first version
  * later instead of being locked forever by registerStable.
  */
 retire(input: { family: string; scopeKey: string; expectedVersionId: string }): { ok: boolean; reason?: string } {
  return this.atomic(() => {
   text(input.family); text(input.scopeKey);
   const p = this.pointer(input.family, input.scopeKey);
   if (!p) return { ok: false, reason: "no-pointer" };
   if (p.trial) return { ok: false, reason: "trial-pending" };
   if (p.stable !== input.expectedVersionId) return { ok: false, reason: "stale-version" };
   this.markQuarantined(input.expectedVersionId);
   if (p.previous && !this.blocked(p.previous) && this.verify(p.previous)) {
    this.db.prepare("UPDATE rsi_version_pointers SET stable=previous, previous=NULL WHERE family=? AND scope=?").run(input.family, input.scopeKey);
   } else {
    this.db.prepare("DELETE FROM rsi_version_pointers WHERE family=? AND scope=?").run(input.family, input.scopeKey);
   }
   return { ok: true };
  });
 }
 /**
  * Re-approve an earlier quarantined version after a retraction (design §4.1
  * 「重新固化」/§4.3「恢复历史版本」): same authorization + receipt gates as a
  * publish. Clears the quarantine tombstone ONLY for this exact version —
  * identical bytes staged via stage() stay blocked while quarantined.
  */
 restore(input: { family: string; scopeKey: string; versionId: string; authorize: () => boolean }): { ok: boolean; reason?: string } {
  // Deliberately NO receipt gate here: a restored version is NOT published —
  // the caller must re-run independent verification against the restored
  // bundle and only then publishVerified() it (fresh receipt, fresh pointer).
  return this.atomic(() => {
   text(input.family); text(input.scopeKey);
   const v = this.get(input.versionId);
   if (!v || v.family !== input.family || v.scopeKey !== input.scopeKey) return { ok: false, reason: "no-version" };
   if (!this.verify(input.versionId)) return { ok: false, reason: "corrupted" };
   if (input.authorize() !== true) return { ok: false, reason: "unauthorized" };
   const p = this.pointer(input.family, input.scopeKey);
   if (p && p.stable === input.versionId) return { ok: false, reason: "already-stable" };
   // CRITICAL (review P1-1, run c61feb6c): restore ONLY clears the quarantine
   // tombstone — it must NOT install a pointer. A restored version is NOT
   // published; the caller re-verifies it and lands it through
   // publishVerified (expectedStableId:null inserts the first-version
   // pointer atomically). Installing a pointer here made unverified content
   // instantly selectable by business runs.
   this.db.prepare("UPDATE rsi_versions SET quarantined=0 WHERE id=?").run(input.versionId);
   return { ok: true };
  });
 }
 /** Current stable id for a family+scope (peek, no pin). */
 stableId(input: { family: string; scopeKey: string }): string | undefined {
  return this.pointer(input.family, input.scopeKey)?.stable ?? undefined;
 }
 completeRun(runId: string): void { this.db.prepare("DELETE FROM rsi_version_pins WHERE run=?").run(runId); }
 reconcile(activeRunIds: string[]): { unknownRunIds: string[] } {
  if (activeRunIds.length > 4096) fail(); activeRunIds.forEach(text);
  const active = new Set(activeRunIds);
  const pins = this.db.prepare("SELECT run FROM rsi_version_pins ORDER BY run").all() as { run: string }[];
  return { unknownRunIds: pins.filter(p => !active.has(p.run)).map(p => p.run) };
 }
 list(input: { family?: string; scopeKey?: string; limit?: number } = {}): (VersionInfo & { quarantined: boolean; roles: string[] })[] {
  const limit = input.limit ?? 100; if (!Number.isInteger(limit) || limit < 1 || limit > 256) fail();
  const rows = this.db.prepare("SELECT * FROM rsi_versions ORDER BY created DESC,id").all() as Row[];
  return rows.map(row => ({ row, v: this.get(row.id)! })).filter(({ v }) => (!input.family || v.family === input.family) && (!input.scopeKey || v.scopeKey === input.scopeKey)).slice(0, limit).map(({ row, v }) => {
   const p = this.pointer(v.family, v.scopeKey); const roles = [p?.stable === v.id ? "stable" : "", p?.trial === v.id ? "trial" : "", p?.previous === v.id ? "rollback" : ""].filter(Boolean);
   if (this.db.prepare("SELECT 1 FROM rsi_version_pins WHERE version=? LIMIT 1").get(v.id)) roles.push("pinned");
   return { ...v, quarantined: this.blocked(row.id), roles: roles.length ? roles : ["candidate"] };
  });
 }
 prune(limitPerFamily: number, keepIds: readonly string[] = []): { deletedIds: string[]; reason?: string } {
  if (!Number.isInteger(limitPerFamily) || limitPerFamily < 1 || limitPerFamily > 256 || keepIds.length > 256) fail();
  return this.atomic(() => {
   const keep = new Set(keepIds); const counts = new Map<string, number>(); const deletedIds: string[] = [];
   for (const v of this.list({ limit: 256 })) {
    const key = JSON.stringify([v.family, v.scopeKey]); const count = counts.get(key) ?? 0; counts.set(key, count + 1);
    if (count < limitPerFamily || keep.has(v.id) || v.roles.some(role => role !== "candidate")) continue;
    // Filesystem deletion cannot roll back with SQLite. Only unreferenced candidates reach here;
    // a crash or SQL failure may leave an unverifiable candidate row, never a dangling active pointer.
    // Retain quarantined tombstones to prevent identical retries. Capacity fails closed at 256.
    if (v.quarantined) continue;
    safeDirectory(v.rootDir); rmSync(v.rootDir, { recursive: true });
    this.db.prepare("DELETE FROM rsi_versions WHERE id=?").run(v.id); deletedIds.push(v.id);
   }
   return { deletedIds, reason: "protected-versions-and-quarantine-retained;capacity-256" };
  });
 }
}
