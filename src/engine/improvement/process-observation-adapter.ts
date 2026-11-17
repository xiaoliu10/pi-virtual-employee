import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { BusinessVerdict, CandidateArtifact, ImprovementAdapter, ImprovementCoordinator, ImprovementSelection, IndependentEvaluation } from "./coordinator.js";
import { ProcessObservationOracle, type ObservationLogPage, type ProcessLogObserver } from "./process-observation-oracle.js";
import type { Scope } from "./types.js";

const FAMILY = "process.background-script-observation.v1";
const ENTRY = "observation-policy.json";
type Policy = "latest" | "unread";
const hash = (value: string): string => createHash("sha256").update(value).digest("hex");
const artifact = (implicitOffset: Policy): CandidateArtifact => ({ entry: ENTRY, files: { [ENTRY]: JSON.stringify({ version: 1, implicitOffset }) } });
function policy(text: string): Policy {
 const p: unknown = JSON.parse(text);
 if (!p || typeof p !== "object" || Array.isArray(p) || Object.keys(p).sort().join(",") !== "implicitOffset,version") throw Error("invalid-observation-policy");
 const value = p as Record<string, unknown>;
 if (value.version !== 1 || (value.implicitOffset !== "latest" && value.implicitOffset !== "unread")) throw Error("invalid-observation-policy");
 return value.implicitOffset;
}
function artifactPolicy(value: CandidateArtifact): Policy {
 if (Object.keys(value).sort().join(",") !== "entry,files" || value.entry !== ENTRY || Object.keys(value.files).join(",") !== ENTRY) throw Error("invalid-observation-artifact");
 return policy(value.files[ENTRY]);
}
// Case definitions and oracle environment are frozen before any candidate is produced.
const CASES = Object.freeze([
 Object.freeze({ name: "early-diagnostics", unit: "diagnostic\n", count: 8000 }),
 Object.freeze({ name: "unicode-boundaries", unit: "中😀a", count: 10001 }),
 Object.freeze({ name: "retention-overflow", unit: "中😀a", count: 40001 }),
 Object.freeze({ name: "empty-no-read", unit: "", count: 0 }),
]);
const INVARIANTS = Object.freeze(["explicit-offset", "repeat-read", "no-read-no-pass", "append-before-physical-close", "forged-page", "forged-token", "changed-policy-shape"]);
interface Coverage { cursor: number; relevant: boolean; gap: boolean; overflow: boolean }
function cover(state: Coverage, page: ObservationLogPage, explicit?: number): void {
 state.overflow ||= page.truncated;
 if (page.offset !== state.cursor || (explicit !== undefined && explicit !== state.cursor)) state.gap = true;
 if (page.nextOffset > page.offset) {
  state.relevant = true;
  if (page.offset === state.cursor && (explicit === undefined || explicit === state.cursor)) state.cursor = page.nextOffset;
 }
}
function createAdapter(scope: Scope) {
 const tokens = new WeakMap<object, { version: string; outcome: BusinessVerdict["outcome"] }>();
 const contract = Object.freeze({ id: "process-observation-v1", family: FAMILY, scope: Object.freeze({ ...scope }),
  environmentHash: hash("independent-utf8-oracle-v1:retention=256000:page=32000:committed-return-bytes:physical-close:no-overflow"),
  dimension: "reliability" as const, targetKind: "workflow" as const, cases: Object.freeze({ streams: CASES, invariants: INVARIANTS }) });
 const adapter: ImprovementAdapter = {
  contract, baseline: artifact("latest"), naturalTrialSupported: true,
  async produce({ signal }) { signal.throwIfAborted(); return artifact("unread"); },
  async evaluate({ baseline, candidate, signal }): Promise<IndependentEvaluation> {
   signal.throwIfAborted();
   try {
    if (artifactPolicy(baseline) !== "latest" || artifactPolicy(candidate) !== "unread") throw Error("unsupported-observation-policy");
    let baselineBytes = 0, candidateBytes = 0;
    for (const fixture of CASES) {
     const oracle = new ProcessObservationOracle();
     try {
      oracle.append(fixture.unit.repeat(fixture.count));
      const { totalBytes, retainedFrom } = oracle.state();
      const latest = oracle.page(Math.max(retainedFrom, totalBytes - 32000));
      const coverage: Coverage = { cursor: 0, relevant: false, gap: false, overflow: retainedFrom > 0 };
      if (!retainedFrom) baselineBytes += latest.offset === 0 ? latest.nextOffset : 0;
      let request = 0;
      for (let i = 0; i < 10; i++) {
       signal.throwIfAborted();
       const page = oracle.page(request);
       if (!oracle.verify(page, request) || oracle.verify({ ...page, output: page.output + "forged" }, request) || oracle.verify({ ...page, totalBytes: totalBytes + 1 }, request)) throw Error("observation-oracle-failed");
       cover(coverage, page);
       if (!page.hasMore) break;
       request = page.nextOffset;
      }
      oracle.closed();
      if (!retainedFrom && totalBytes && (!coverage.relevant || coverage.gap || coverage.cursor !== totalBytes)) throw Error("coverage-failed");
      if (!retainedFrom) candidateBytes += coverage.cursor;
      if (!totalBytes && coverage.relevant) throw Error("empty-fake-pass");
      const explicit = oracle.page(1);
      if (!oracle.verify(explicit, 1)) throw Error("explicit-offset-failed");
      const repeated: Coverage = { cursor: 0, relevant: false, gap: false, overflow: false };
      cover(repeated, explicit, 1);
      if (!repeated.gap) throw Error("explicit-gap-fake-pass");
      if (totalBytes) {
       const first = oracle.page(0);
       const repeat: Coverage = { cursor: 0, relevant: false, gap: false, overflow: false };
       cover(repeat, first, 0); cover(repeat, first, 0);
       if (!repeat.gap) throw Error("repeat-fake-pass");
      }
     } finally { oracle.dispose(); }
    }
    const draining = new ProcessObservationOracle();
    try {
     draining.append("before-stop"); const page = draining.page(0);
     draining.append("after-stop");
     if (draining.state().closed || draining.verify(page, 0)) throw Error("premature-close");
     draining.closed();
     if (!draining.state().closed) throw Error("missing-close");
    } finally { draining.dispose(); }
    return { passed: candidateBytes > baselineBytes, criticalFailures: 0, evidenceRefs: ["fixture:process-observation-v1"],
     metrics: { baselineContiguousBytes: baselineBytes, candidateContiguousBytes: candidateBytes, cases: CASES.length, transportReceiptMeasured: false, externalBusinessVerified: false } };
   } catch { signal.throwIfAborted(); return { passed: false, criticalFailures: 1, evidenceRefs: ["fixture:process-observation-rejected"], metrics: {} }; }
  },
  verifyBusiness({ version, evidence }) {
   const token = evidence && typeof evidence === "object" ? tokens.get(evidence) : undefined;
   if (!token || token.version !== version.id) return { outcome: "unknown", evidenceRefs: [] };
   tokens.delete(evidence as object);
   return { outcome: token.outcome, evidenceRefs: [`observation:${token.outcome === "passed" ? "closed-contiguous-return-bytes" : token.outcome === "failed" ? "invalid-page" : "incomplete-coverage"}`] };
  },
 };
 return { adapter, evidence(version: string, outcome: BusinessVerdict["outcome"]) {
  const token = Object.freeze({}); tokens.set(token, { version, outcome }); return token;
 } };
}

export interface ObservationSession {
 observer: ProcessLogObserver;
 prepare(readLog: (offset?: number) => ObservationLogPage, explicitOffset?: number, signal?: AbortSignal): { page: ObservationLogPage; commit(): void } | undefined;
 dispose(): void;
}

/** Pins one data policy per authorized process; never executes or retries the process. */
export function createProcessObservationHook(options: { coordinator: ImprovementCoordinator; enabled: () => boolean }): {
 attach(input: { runId: string; conversationId: string; ownerId: string }): ObservationSession | undefined;
 dispose(): void;
} {
 const registrations = new Map<string, ReturnType<typeof createAdapter>>();
 const sessions = new Set<ObservationSession>();
 let disposed = false;
 return {
  attach(input) {
   if (disposed || sessions.size >= 16 || !input.runId || !input.conversationId || !input.ownerId) return undefined;
   const scope: Scope = { family: FAMILY, conversationId: hash(input.conversationId), ownerId: hash(input.ownerId) };
   const key = JSON.stringify(scope);
   let registered = registrations.get(key), selection: ImprovementSelection | undefined;
   let selectedPolicy: Policy;
   try {
    if (!registered) {
     if (registrations.size >= 16 || (!options.enabled() && !options.coordinator.hasStable({ family: FAMILY, scope }))) return undefined;
     registered = createAdapter(scope); options.coordinator.register(registered.adapter); registrations.set(key, registered);
    }
    selection = options.coordinator.select({ family: FAMILY, scope, runId: `observation-${randomUUID()}` });
    if (!selection) return undefined;
    if (selection.lease.version.entry !== ENTRY) throw Error("invalid-observation-entry");
    selectedPolicy = policy(readFileSync(selection.lease.entryPath, "utf8"));
   } catch {
    try { selection?.complete(undefined); } catch { /* Coordinator retains the captured unknown verdict and pin for recovery. */ }
    return undefined;
   }
   const pinned = selection, registration = registered;
   const oracle = new ProcessObservationOracle();
   const coverage: Coverage = { cursor: 0, relevant: false, gap: false, overflow: false };
   let ended = false, completed = false, observed = false, invalid = false, generation = 0;
   let completion: object | undefined;
   let deploymentIssue: string | undefined, protectedAfterCompletion = false;
   const finish = (outcome: BusinessVerdict["outcome"]) => {
    if (completed) return;
    completion ??= registration.evidence(pinned.lease.version.id, outcome);
    try {
     pinned.complete(completion); completed = true;
     deploymentIssue = options.coordinator.status().find(item => item.versionId === pinned.lease.version.id)?.issueId;
    }
    catch { /* Keep the first verdict/pin; the coordinator retries durable settlement without replay. */ }
   };
   const maybeFinish = () => {
    if (completion) { finish("unknown"); return; }
    const state = oracle.state();
    if (state.closed && coverage.relevant && coverage.cursor === state.totalBytes && !coverage.gap && !coverage.overflow && !invalid) finish("passed");
   };
   const session: ObservationSession = {
    observer: {
     append(text) { if (!ended) { oracle.append(text); coverage.overflow ||= oracle.state().retainedFrom > 0; generation++; } },
     closed() { if (!ended) { oracle.closed(); maybeFinish(); } },
    },
    prepare(readLog, explicitOffset, signal) {
     if (ended || signal?.aborted) return undefined;
     const ticket = ++generation;
     const state = oracle.state();
     const request = explicitOffset ?? (selectedPolicy === "unread" ? coverage.cursor : Math.max(state.retainedFrom, state.totalBytes - 32000));
     let page = readLog(explicitOffset ?? (selectedPolicy === "unread" ? coverage.cursor : undefined));
     if (!oracle.verify(page, request)) {
      invalid = true;
      if (completed && selectedPolicy === "unread" && !protectedAfterCompletion) {
       // This run already settled. A later bad page protects the deployment without inventing another sample.
       if (!deploymentIssue || !options.coordinator.rollback(deploymentIssue).ok) throw Error("observation-protective-rollback-failed");
       protectedAfterCompletion = true;
      } else if (!completed) finish("failed");
      const recoveryOffset = explicitOffset ?? coverage.cursor;
      page = oracle.page(recoveryOffset);
      if (!oracle.verify(page, recoveryOffset)) throw Error("observation-recovery-failed");
     }
     // The returned page cannot be changed between verification and result construction.
     const captured = Object.freeze({ ...page });
     let committed = false;
     return { page: captured, commit() {
      if (committed) return;
      if (ended || signal?.aborted || ticket !== generation) throw Error("stale-observation-commit");
      committed = true;
      const before = coverage.cursor;
      cover(coverage, captured, explicitOffset);
      if (!observed && explicitOffset === undefined && selectedPolicy === "latest" && captured.nextOffset > captured.offset && (captured.offset > before || captured.offset < before)) {
       observed = true;
       try { options.coordinator.observe({ family: FAMILY, scope, evidenceRef: "observation:committed-byte-gap-or-repeat", problemKey: "implicit-latest-byte-coverage", title: "后台脚本输出分页连续性" }); }
       catch { /* Discovery failure cannot alter the already verified return bytes. */ }
      }
      maybeFinish();
     } };
    },
    dispose() {
     if (ended) return;
     ended = true; generation++; finish("unknown"); oracle.dispose(); sessions.delete(session);
    },
   };
   sessions.add(session);
   return session;
  },
  dispose() { if (disposed) return; disposed = true; for (const session of sessions) session.dispose(); },
 };
}
