import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { CandidateArtifact, ImprovementAdapter, ImprovementCoordinator, ImprovementSelection, IndependentEvaluation } from "./coordinator.js";
import { freezeSpreadsheetSnapshot, referenceSpreadsheetStats, verifySpreadsheetStats, type SpreadsheetSnapshot, type SpreadsheetStat } from "./spreadsheet-oracle.js";
import type { Scope } from "./types.js";

const FAMILY = "spreadsheet.numeric-summary.v1";
const ENTRY = "spreadsheet-policy.json";
const hash = (value: string): string => createHash("sha256").update(value).digest("hex");
type Traversal = "dense" | "sparse";
const artifact = (traversal: Traversal): CandidateArtifact => ({ entry: ENTRY, files: { [ENTRY]: JSON.stringify({ version: 1, traversal }) } });
function policy(raw: string): Traversal {
 let value: unknown;
 try { value = JSON.parse(raw); } catch { throw Error("invalid-spreadsheet-policy"); }
 if (!value || typeof value !== "object" || Array.isArray(value)) throw Error("invalid-spreadsheet-policy");
 const p = value as Record<string, unknown>;
 if (Object.keys(p).sort().join(",") !== "traversal,version" || p.version !== 1 || (p.traversal !== "dense" && p.traversal !== "sparse")) throw Error("invalid-spreadsheet-policy");
 return p.traversal;
}
function artifactPolicy(a: CandidateArtifact): Traversal {
 if (a.entry !== ENTRY || Object.keys(a).sort().join(",") !== "entry,files" || Object.keys(a.files).join(",") !== ENTRY) throw Error("invalid-spreadsheet-artifact");
 return policy(a.files[ENTRY]);
}
/** Candidate executor: enumerate populated cells only; preserve ascending row addition order. */
function sparse(snapshot: SpreadsheetSnapshot): { stats: SpreadsheetStat[]; visited: number } {
 const cells = Object.entries(snapshot.cells).map(([address, cell]) => {
  const match = /^([A-Z]+)([1-9][0-9]*)$/.exec(address);
  if (!match) throw Error("invalid-snapshot-address");
  let column = 0;
  for (const ch of match[1]) column = column * 26 + ch.charCodeAt(0) - 64;
  return { row: Number(match[2]) - 1, column: column - 1, cell };
 }).filter(c => c.row > snapshot.firstRow && c.row <= snapshot.lastRow && c.column >= snapshot.firstCol && c.column <= snapshot.lastCol)
  .sort((a, b) => a.row - b.row || a.column - b.column);
 const totals = new Map<number, { sum: number; count: number; min: number; max: number }>();
 for (const { column, cell } of cells) {
  if (cell.t === "e" || cell.t === "b" || cell.t === "d" || cell.t === "z" || typeof cell.v === "boolean" || cell.v == null) continue;
  const numericText = typeof cell.v === "string" ? cell.v.trim().replace(/[,，]/g, "") : "";
  const value = typeof cell.v === "number" ? cell.v : numericText ? Number(numericText) : NaN;
  if (!Number.isFinite(value)) continue;
  const total = totals.get(column) ?? { sum: 0, count: 0, min: Infinity, max: -Infinity };
  total.sum += value; total.count++; total.min = Math.min(total.min, value); total.max = Math.max(total.max, value);
  if (!Number.isFinite(total.sum)) throw Error("spreadsheet-aggregate-overflow");
  totals.set(column, total);
 }
 return { visited: cells.length, stats: [...totals].sort(([a], [b]) => a - b).map(([column, total]) => ({ name: snapshot.headers[column - snapshot.firstCol] ?? `列${column}`, ...total, avg: total.sum / total.count })) };
}
const FIXTURE_INPUTS = [
 { sheet: { "!ref": "C3:E8", C3: { v: "amount" }, D3: { v: "rate" }, E3: { v: "amount" }, C4: { t: "n", v: 12.5, w: "$12.50" }, C5: { t: "s", v: "1,000" }, C6: { t: "n", v: -2.5 }, C7: { t: "e", v: 7 }, C8: { t: "b", v: true }, D4: { t: "n", v: 0.25, w: "25%" }, D5: { t: "n", f: "1/2", v: 0.5 }, D6: { f: "1/3" }, E8: { t: "n", v: 0 } }, headers: ["amount", "rate", "amount"] },
 { sheet: { "!ref": "A1:Z1000", A1: { v: "first" }, Z1: { v: "last" }, A2: { v: 2 }, A1000: { v: 3 }, Z500: { v: 7 } }, headers: Array.from({ length: 26 }, (_, i) => `column-${i}`) },
 { sheet: { "!ref": "B4:B4", B4: { v: "empty" } }, headers: ["empty"] },
];
// Candidate never receives cases or the oracle; only these closed policy bytes can change.
const FIXTURES = Object.freeze(FIXTURE_INPUTS.map(f => {
 const snapshot = freezeSpreadsheetSnapshot(f.sheet, f.headers);
 if (!snapshot) throw Error("invalid-developer-spreadsheet-fixture");
 return snapshot;
}));
function createAdapter(scope: Scope) {
 const tokens = new WeakMap<object, { versionId: string; snapshot: SpreadsheetSnapshot; stats: SpreadsheetStat[] }>();
 const adapter: ImprovementAdapter = {
  contract: { id: "spreadsheet-summary-v1", family: FAMILY, scope, targetKind: "workflow", dimension: "efficiency", environmentHash: hash("parsed-workbook-snapshot-v1:raw-numeric:ascending-row-addition:bounded-200000:oracle-row-major"), cases: FIXTURES },
  baseline: artifact("dense"), naturalTrialSupported: true,
  async produce({ signal }) { signal.throwIfAborted(); return artifact("sparse"); },
  async evaluate({ baseline, candidate, signal }): Promise<IndependentEvaluation> {
   signal.throwIfAborted();
   try {
    if (artifactPolicy(baseline) !== "dense" || artifactPolicy(candidate) !== "sparse") throw Error("unsupported-policy");
    let denseVisits = 0, sparseVisits = 0;
    for (const snapshot of FIXTURES) {
     signal.throwIfAborted();
     const result = sparse(snapshot);
     if (!verifySpreadsheetStats(snapshot, result.stats)) throw Error("summary-mismatch");
     if (result.stats.length) {
      const corrupt = structuredClone(result.stats); corrupt[0].sum += 1;
      if (verifySpreadsheetStats(snapshot, corrupt) || verifySpreadsheetStats(snapshot, result.stats.slice(1))) throw Error("oracle-negative-case");
     }
     denseVisits += (snapshot.lastRow - snapshot.firstRow) * (snapshot.lastCol - snapshot.firstCol + 1);
     sparseVisits += result.visited;
    }
    return { passed: sparseVisits < denseVisits, criticalFailures: 0, evidenceRefs: ["fixture:spreadsheet-snapshot-summary-v1"], metrics: { cases: FIXTURES.length, denseVisits, sparseVisits, modeledBaselineAggregationVisits: denseVisits * 3, modeledCandidateAggregationVisits: denseVisits * 2 + sparseVisits, excludesSnapshotAndSparsePreprocessing: true, latencyMeasured: false, remoteExportComplete: false } };
   } catch { signal.throwIfAborted(); return { passed: false, criticalFailures: 1, evidenceRefs: ["fixture:spreadsheet-summary-rejected"], metrics: {} }; }
  },
  verifyBusiness({ version, evidence }) {
   const item = evidence && typeof evidence === "object" ? tokens.get(evidence) : undefined;
   if (!item || item.versionId !== version.id) return { outcome: "unknown", evidenceRefs: [] };
   tokens.delete(evidence as object);
   return { outcome: verifySpreadsheetStats(item.snapshot, item.stats) ? "passed" : "failed", evidenceRefs: ["spreadsheet:independent-snapshot-counts-totals-extrema"] };
  },
 };
 return { adapter, evidence(versionId: string, snapshot: SpreadsheetSnapshot, stats: SpreadsheetStat[]) {
  const token = Object.freeze({}); tokens.set(token, { versionId, snapshot, stats: structuredClone(stats) }); return token;
 } };
}

/** One already parsed read-only snapshot; no additional file reads, queries, or generated source. */
export function createSpreadsheetImprovementHook(options: { coordinator: ImprovementCoordinator; enabled: () => boolean }) {
 const registrations = new Map<string, ReturnType<typeof createAdapter>>();
 return { summarize(input: { conversationId: string; ownerId: string; sheet: Record<string, unknown>; headers: readonly unknown[]; baseline: () => SpreadsheetStat[] }): SpreadsheetStat[] | undefined {
  if (!input.conversationId || !input.ownerId) return undefined;
  const scope = { family: FAMILY, conversationId: hash(input.conversationId), ownerId: hash(input.ownerId) };
  const key = JSON.stringify(scope);
  if (!options.enabled() && !registrations.has(key) && !options.coordinator.hasStable({ family: FAMILY, scope })) return undefined;
  const snapshot = freezeSpreadsheetSnapshot(input.sheet, input.headers);
  if (!snapshot) return undefined;
  let selection: ImprovementSelection | undefined, completed = false;
  try {
   let registered = registrations.get(key);
   if (!registered) {
    if (registrations.size >= 16 || (!options.enabled() && !options.coordinator.hasStable({ family: FAMILY, scope }))) return undefined;
    registered = createAdapter(scope); options.coordinator.register(registered.adapter); registrations.set(key, registered);
   }
   selection = options.coordinator.select({ family: FAMILY, scope, runId: `spreadsheet-${randomUUID()}` });
   if (!selection) return undefined;
   const traversal = policy(readFileSync(selection.lease.entryPath, "utf8"));
   const stats = traversal === "sparse" ? sparse(snapshot).stats : input.baseline();
   if (!verifySpreadsheetStats(snapshot, stats)) {
    selection.protectFailure(); completed = true;
    selection.complete(registered.evidence(selection.lease.version.id, snapshot, stats));
    return referenceSpreadsheetStats(snapshot);
   }
   completed = true;
   const verdict = selection.complete(registered.evidence(selection.lease.version.id, snapshot, stats));
   if (verdict.outcome !== "passed") return referenceSpreadsheetStats(snapshot);
   const denseVisits = (snapshot.lastRow - snapshot.firstRow) * (snapshot.lastCol - snapshot.firstCol + 1);
   if (traversal === "dense" && denseVisits >= 1000 && Object.keys(snapshot.cells).length * 4 < denseVisits && options.enabled()) {
    options.coordinator.observe({ family: FAMILY, scope, evidenceRef: "spreadsheet:actual-sparse-population", problemKey: "dense-blank-cell-visits", title: "稀疏表格数值提取与独立合计核对" });
   }
   return stats;
  } catch {
   if (selection && !completed) { try { selection.complete(undefined); } catch { /* Durable coordinator recovery owns settlement. */ } }
   // A selected implementation may have failed; recover only from the verified snapshot.
   return selection ? referenceSpreadsheetStats(snapshot) : undefined;
  }
 } };
}
