import { readFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, mkdir, writeFile, rm, realpath, stat, symlink, readdir, utimes } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { FileSystemService } from "../../filesystem/filesystem-service.js";
import type { DirectoryConcurrency, DirectoryEvidence, DirectoryImprovementHook, FileEntry } from "../../filesystem/filesystem-service.js";
import type { ConfigStore } from "../../db/config-store.js";
import type { CandidateArtifact, ImprovementAdapter, ImprovementCoordinator, FrozenImprovementContract, IndependentEvaluation } from "./coordinator.js";
import type { Scope } from "./types.js";

const FAMILY = "filesystem.directory-listing";
const ENTRY = "directory-policy.json";
const hash = (text: string): string => createHash("sha256").update(text).digest("hex");
const artifact = (concurrency: DirectoryConcurrency): CandidateArtifact => ({ entry: ENTRY, files: { [ENTRY]: JSON.stringify({ version: 1, concurrency }) } });
export function parseDirectoryPolicy(text: string): DirectoryConcurrency {
 const value: unknown = JSON.parse(text);
 if (!value || typeof value !== "object" || Array.isArray(value)) throw Error("invalid-directory-policy");
 const p = value as Record<string, unknown>;
 if (Object.keys(p).length !== 2 || p.version !== 1 || (p.concurrency !== 1 && p.concurrency !== 4)) throw Error("invalid-directory-policy");
 return p.concurrency;
}
function fromArtifact(a: CandidateArtifact): DirectoryConcurrency {
 if (a.entry !== ENTRY || Object.keys(a.files).length !== 1) throw Error("invalid-directory-artifact");
 return parseDirectoryPolicy(a.files[ENTRY]);
}
const compare = (a: FileEntry, b: FileEntry): number => a.isDir === b.isDir ? a.mtime - b.mtime : a.isDir ? 1 : -1;
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const CASES = Object.freeze([
 Object.freeze({ id: "flat", expected: ["a.TXT", "b", ".hidden", "folder"], recursive: false }),
 Object.freeze({ id: "recursive", expected: ["a.TXT", "b", "folder/child.txt", "folder/deep/end", ".hidden", "folder", "folder/deep", "folder/deep/stop"], recursive: true }),
 Object.freeze({ id: "depth-hidden", excluded: [".hidden/secret", "folder/deep/stop/too-deep" ] }),
 Object.freeze({ id: "cap", count: 300, truncated: true }),
 Object.freeze({ id: "symlink", internalFollowed: true, escapeDenied: true, sensitiveHidden: true }),
 Object.freeze({ id: "disappearing", missingSkipped: true }),
 Object.freeze({ id: "denial", rootDenied: true, unreadableEmpty: true }),
]);
const ENVIRONMENT = hash(`directory-v1:depth2:limit300:dfs:realpath:${process.platform}:${process.versions.node}`);

/** Private filesystem fixtures run the actual production traversal, never candidate source. */
async function evaluatePolicy(concurrency: DirectoryConcurrency, signal: AbortSignal): Promise<{ cases: number; maxActive: number }> {
 const temp = await realpath(await mkdtemp(path.join(os.tmpdir(), "ve-directory-eval-")));
 let maxActive = 0, active = 0, disappearing: string | undefined;
 try {
  const root = path.join(temp, "allowed"), outside = path.join(temp, "outside");
  await mkdir(root); await mkdir(outside);
  const config = { all: () => ({ filesystem: { allowedDirs: [root] } }) } as unknown as ConfigStore;
  const fs = new FileSystemService(config, { before: async absolute => {
   signal.throwIfAborted();
   active++; maxActive = Math.max(maxActive, active);
   // One event-loop turn guarantees measurable overlap without a wall-clock assertion.
   await new Promise<void>(resolve => setImmediate(resolve));
   if (absolute === disappearing) { await rm(absolute, { force: true }); disappearing = undefined; }
  }, after: () => { active--; } });
  fs.setDirectoryListingStrategy(concurrency);
  let cases = 0;
  const check = (ok: boolean): void => { signal.throwIfAborted(); if (!ok) throw Error("directory-independent-oracle-failed"); cases++; };
  const file = async (relative: string, text = "fixture"): Promise<void> => {
   const abs = path.join(root, relative); await mkdir(path.dirname(abs), { recursive: true }); await writeFile(abs, text);
   await utimes(abs, 1_700_000_000, 1_700_000_000);
  };
  // Oracle membership is declared independently, not obtained from the baseline.
  await file("a.TXT"); await file("b"); await file("folder/child.txt"); await file("folder/deep/end");
  await file("folder/deep/stop/too-deep"); await file(".hidden/secret");
  const expected = async (names: string[]): Promise<FileEntry[]> => {
   // Preserve DFS order for equal mtimes. Metadata oracle is direct stat of known fixture members.
   const records = await Promise.all(names.map(async relative => {
    const abs = path.join(root, relative), s = await stat(abs), isDir = s.isDirectory();
    return { name: path.basename(abs), path: abs, isDir, size: isDir ? 0 : s.size, mtime: s.mtimeMs, atime: s.atimeMs, ext: isDir ? "" : path.extname(abs).toLowerCase() };
   }));
   return records.sort(compare);
  };
  const flatExpected = await expected([".hidden", "a.TXT", "b", "folder"]);
  const flat = await fs.listDirectory(root);
  check(same(flat, { entries: flatExpected, truncated: false }));
  const recursiveExpected = await expected([".hidden", "a.TXT", "b", "folder", "folder/child.txt", "folder/deep", "folder/deep/end", "folder/deep/stop"]);
  const recursive = await fs.listDirectory(root, true);
  check(same(recursive, { entries: recursiveExpected, truncated: false }));
  // Internal directory links keep existing recursion semantics; external links cannot escape.
  await writeFile(path.join(outside, "sekret"), "test-key");
  await symlink(outside, path.join(root, "escape"), "dir");
  await symlink(path.join(root, "folder"), path.join(root, "inside"), "dir");
  await symlink(path.join(root, "a.TXT"), path.join(root, "alias"));
  fs.addSensitiveFile(path.join(root, "a.TXT"));
  const links = await fs.listDirectory(root, true);
  check(!links.entries.some(e => ["escape", "alias", "a.TXT", "sekret"].includes(e.name)) && links.entries.some(e => e.path === path.join(root, "inside/child.txt")));
  let denied = false; try { await fs.listDirectory(path.join(root, "escape"), true); } catch { denied = true; } check(denied);
  denied = false; try { await fs.listDirectory(outside); } catch { denied = true; } check(denied);
  check(same(await fs.listDirectory(path.join(root, "absent")), { entries: [], truncated: false }));
  check(same(await fs.listDirectory(path.join(root, "b")), { entries: [], truncated: false }));
  const cap = path.join(root, "cap"); await mkdir(cap);
  for (let i = 0; i < 305; i++) await file(`cap/${String(i).padStart(3, "0")}`);
  // readdir supplies traversal order; independently specified cap and direct-stat oracle.
  const capNames = (await readdir(cap)).slice(0, 300).map(name => `cap/${name}`);
  check(same(await fs.listDirectory(cap), { entries: await expected(capNames), truncated: true }));
  const vanishing = path.join(root, "vanishing"); await mkdir(vanishing);
  await file("vanishing/gone"); await file("vanishing/kept"); disappearing = path.join(vanishing, "gone");
  check(same(await fs.listDirectory(vanishing), { entries: await expected(["vanishing/kept"]), truncated: false }));
  check(maxActive === concurrency);
  return { cases, maxActive };
 } finally { await rm(temp, { recursive: true, force: true }); }
}

/** Evidence is an opaque token issued only by the hook, not a model-supplied success claim. */
export function createDirectoryImprovementAdapter(scope: Scope): ImprovementAdapter & { collect(evidence: DirectoryEvidence | undefined, versionId: string): object } {
 const tokens = new WeakMap<object, { evidence: DirectoryEvidence | undefined; versionId: string }>();
 const contract: FrozenImprovementContract = Object.freeze({ id: "directory-listing-v1", family: FAMILY, scope: Object.freeze({ ...scope }),
  environmentHash: ENVIRONMENT, dimension: "efficiency", targetKind: "workflow", cases: CASES });
 return {
  contract, baseline: artifact(1), naturalTrialSupported: false,
  collect(evidence, versionId) { const token = Object.freeze({}); tokens.set(token, { evidence, versionId }); return token; },
  async produce({ signal }) { signal.throwIfAborted(); return artifact(4); },
  async evaluate({ baseline, candidate, signal }): Promise<IndependentEvaluation> {
   try {
    if (fromArtifact(baseline) !== 1 || fromArtifact(candidate) !== 4) throw Error("unsupported-directory-policy");
    const old = await evaluatePolicy(1, signal), next = await evaluatePolicy(4, signal);
    return { passed: true, criticalFailures: 0, evidenceRefs: ["fixture:directory-v1-independent"],
     metrics: { cases: next.cases, baselineMaxActive: old.maxActive, candidateMaxActive: next.maxActive, productionBenefitMeasured: false } };
   } catch (error) {
    signal.throwIfAborted();
    // Infrastructure is not semantic evidence. Propagate instead of inventing a receipt.
    if ((error as Error).message !== "directory-independent-oracle-failed" && !(error as Error).message.startsWith("invalid-directory") && (error as Error).message !== "unsupported-directory-policy") throw error;
    return { passed: false, criticalFailures: 1, evidenceRefs: ["fixture:directory-v1-rejected"], metrics: { cases: 0 } };
   }
  },
  verifyBusiness({ version, evidence }) {
   const record = evidence && typeof evidence === "object" ? tokens.get(evidence) : undefined;
   if (!record || record.versionId !== version.id) return { outcome: "unknown", evidenceRefs: [] };
   tokens.delete(evidence as object);
   const e = record.evidence;
   if (!e) return { outcome: "failed", evidenceRefs: ["listing:execution-failed"] };
   const hidden = new Set(e.hidden);
   const expected = e.collected.filter(entry => !hidden.has(entry.path)).sort(compare);
   const valid = e.collected.length <= 300 && e.examined >= e.collected.length &&
    new Set(e.collected.map(entry => entry.path)).size === e.collected.length &&
    e.collected.every(entry => Number.isFinite(entry.size) && Number.isFinite(entry.mtime) && Number.isFinite(entry.atime) && entry.size >= 0 && entry.name === path.basename(entry.path) && entry.ext === (entry.isDir ? "" : path.extname(entry.name).toLowerCase())) &&
    same(expected, e.result.entries) && e.result.truncated === e.truncated && (!e.truncated || e.collected.length === 300);
   if (!valid) return { outcome: "failed", evidenceRefs: ["listing:structural-invariant-failed"] };
   // A live directory has no frozen input: races/read errors prevent an exact coverage oracle.
   // Even an error-free single traversal cannot prove the namespace did not change while reading.
   // Keep the candidate unpromoted rather than equating structural validity with exact business success.
   return { outcome: "unknown", evidenceRefs: [e.readErrors || e.metadataErrors ? "listing:coverage-incomplete" : "listing:structure-verified-live-coverage-unknown"] };
  },
 };
}

/** Parent wiring: fs.setImprovementCoordinator(createDirectoryImprovementHook({ coordinator, enabled })). */
export function createDirectoryImprovementHook(options: { coordinator: ImprovementCoordinator; enabled: () => boolean }): DirectoryImprovementHook {
 const registrations = new Map<string, ReturnType<typeof createDirectoryImprovementAdapter>>();
 return { select({ conversationId }) {
  if (!options.enabled() || !conversationId) return undefined;
  const conversationHash = hash(conversationId);
  let adapter = registrations.get(conversationHash);
  if (!adapter) {
   if (registrations.size >= 32) return undefined;
   adapter = createDirectoryImprovementAdapter({ family: FAMILY, conversationId: conversationHash });
   options.coordinator.register(adapter); registrations.set(conversationHash, adapter);
  }
  const runId = `directory-${randomUUID()}`;
  const selection = options.coordinator.select({ family: FAMILY, scope: adapter.contract.scope, runId });
  if (!selection) return undefined;
  const selected = adapter;
  // Read only the exact leased, coordinator-verified data artifact.
  let concurrency: DirectoryConcurrency;
  try { concurrency = parseDirectoryPolicy(readFileSync(selection.lease.entryPath, "utf8")); }
  catch { selection.complete(selected.collect(undefined, selection.lease.version.id)); return undefined; }
  return {
   concurrency,
   complete(evidence) {
    selection.complete(selected.collect(evidence, selection.lease.version.id));
    if (options.enabled() && evidence && evidence.examined >= 4) options.coordinator.observe({ family: FAMILY, scope: selected.contract.scope,
     evidenceRef: `listing:${hash(runId)}`, problemKey: "sequential-metadata", title: "目录元数据读取可并行验证" });
   },
  };
 } };
}
