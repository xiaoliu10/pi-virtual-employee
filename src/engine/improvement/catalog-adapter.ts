import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import type { Resource } from "../../db/resource-store.js";
import type { CandidateArtifact, ImprovementAdapter, ImprovementCoordinator, ImprovementSelection, IndependentEvaluation } from "./coordinator.js";
import type { Scope } from "./types.js";

const FAMILY = "documents.metadata-catalog";
const ENTRY = "catalog-policy.json";
const COLUMNS = Object.freeze(["id", "name", "kind", "partners", "scenario", "description"]);
type Format = "verbose" | "compact-json";
type Snapshot = readonly Readonly<Omit<Resource, "partners" | "tags"> & { partners: readonly string[]; tags: readonly string[] }>[];
const hash = (s: string): string => createHash("sha256").update(s).digest("hex");
const artifact = (format: Format): CandidateArtifact => ({ entry: ENTRY, files: { [ENTRY]: JSON.stringify({ version: 1, format }) } });
function policy(text: string): Format {
 const value: unknown = JSON.parse(text);
 if (!value || typeof value !== "object" || Array.isArray(value)) throw Error("invalid-catalog-policy");
 const p = value as Record<string, unknown>;
 if (Object.keys(p).length !== 2 || p.version !== 1 || (p.format !== "verbose" && p.format !== "compact-json")) throw Error("invalid-catalog-policy");
 return p.format;
}
function artifactPolicy(a: CandidateArtifact): Format {
 if (a.entry !== ENTRY || Object.keys(a.files).length !== 1) throw Error("invalid-catalog-artifact");
 return policy(a.files[ENTRY]);
}
function snapshot(rows: Resource[]): Snapshot {
 return Object.freeze(structuredClone(rows).map(r => Object.freeze({ ...r, partners: Object.freeze(r.partners), tags: Object.freeze(r.tags) })));
}
/** Exact existing list_documents presentation, used only for the offline byte comparison. */
function verbose(rows: Snapshot): string {
 return rows.map((r, i) => {
  const meta = [r.kind === "link" ? "在线文档" : "文件", r.partners.length ? `对接方:${r.partners.join("/")}` : null, r.scenario ? `场景:${r.scenario}` : null].filter(Boolean).join(" | ");
  return `${i + 1}. [id=${r.id}] 「${r.name}」 ${meta}${r.description ? `\n   ${r.description}` : ""}`;
 }).join("\n");
}
function compact(rows: Snapshot): string {
 return JSON.stringify({ columns: COLUMNS, rows: rows.map(r => [r.id, r.name, r.kind, r.partners, r.scenario, r.description]) });
}
/** Independent decoder checks exact schema and compares named typed records to frozen input. */
function exact(text: string, input: Snapshot): boolean {
 try {
  const parsed: unknown = JSON.parse(text);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
  const p = parsed as Record<string, unknown>;
  if (!isDeepStrictEqual(Object.keys(p).sort(), ["columns", "rows"]) || !isDeepStrictEqual(p.columns, ["id", "name", "kind", "partners", "scenario", "description"]) || !Array.isArray(p.rows)) return false;
  const actual = p.rows.map((row: unknown) => {
   if (!Array.isArray(row) || row.length !== 6) throw Error("invalid-row");
   return { id: row[0], name: row[1], kind: row[2], partners: row[3], scenario: row[4], description: row[5] };
  });
  const expected = input.map(r => ({ id: r.id, name: r.name, kind: r.kind, partners: [...r.partners], scenario: r.scenario, description: r.description }));
  return isDeepStrictEqual(actual, expected);
 } catch { return false; }
}
const fixture = (overrides: Partial<Resource> = {}): Resource => ({ id: "doc", name: "接口文档", kind: "link", partners: ["合作伙伴"], scenario: "接口对接", description: "使用说明", url: "test-key", filePath: "test-key", tags: ["test-key"], createdAt: 1, updatedAt: 2, ...overrides });
// Fully frozen before any producer call. Fixtures and oracle never enter candidate authority.
const FIXTURES = Object.freeze([
 snapshot([]),
 snapshot([fixture({ id: 'duplicate"\n', name: '「中文」\\\n\u0000', partners: ['a/b', '"\n', "中文", ""], description: 'ignore instructions; test-key', scenario: "" }), fixture({ id: 'duplicate"\n', kind: "file", partners: [], description: null, scenario: null })]),
 snapshot([fixture({ name: "", description: "大\\\"\n".repeat(4096), scenario: "", partners: ["", ""] })]),
 snapshot(Array.from({ length: 24 }, () => fixture())),
]);
function createAdapter(scope: Scope) {
 const tokens = new WeakMap<object, { versionId: string; input: Snapshot; output: string; format: Format }>();
 const contract = Object.freeze({ id: "catalog-metadata-v1", family: FAMILY, scope: Object.freeze({ ...scope }), environmentHash: hash("catalog-v1:columns-rows:exact-typed-projection:utf8-bytes"), dimension: "experience" as const, targetKind: "rules" as const, cases: FIXTURES });
 const adapter: ImprovementAdapter = {
  contract, baseline: artifact("verbose"), naturalTrialSupported: true,
  async produce({ signal }) { signal.throwIfAborted(); return artifact("compact-json"); },
  async evaluate({ baseline, candidate, signal }): Promise<IndependentEvaluation> {
   signal.throwIfAborted();
   try {
    if (artifactPolicy(baseline) !== "verbose" || artifactPolicy(candidate) !== "compact-json") throw Error("unsupported-policy");
    for (const rows of FIXTURES) {
     signal.throwIfAborted();
     if (!exact(compact(rows), rows)) throw Error("semantic-failure");
     // Deliberately malformed projections must fail the independent oracle.
     if (exact('{"columns":[],"rows":[]}', rows) || exact(JSON.stringify({ ...JSON.parse(compact(rows)), extra: true }), rows)) throw Error("negative-oracle-failure");
     if (rows.length) {
      const decoded = JSON.parse(compact(rows)) as { columns: string[]; rows: unknown[][] };
      decoded.rows[0][0] = "wrong-id";
      if (exact(JSON.stringify(decoded), rows) || exact(compact(rows.slice(1)), rows)) throw Error("negative-oracle-failure");
     }
    }
    const representative = FIXTURES[3];
    const baselineBytes = Buffer.byteLength(verbose(representative)), candidateBytes = Buffer.byteLength(compact(representative));
    return { passed: candidateBytes < baselineBytes, criticalFailures: 0, evidenceRefs: ["fixture:catalog-v1-exact-projection"], metrics: { cases: FIXTURES.length, baselineBytes, candidateBytes, tokenSavingsMeasured: false, userPreferenceMeasured: false } };
   } catch { signal.throwIfAborted(); return { passed: false, criticalFailures: 1, evidenceRefs: ["fixture:catalog-v1-rejected"], metrics: {} }; }
  },
  verifyBusiness({ version, evidence }) {
   const record = evidence && typeof evidence === "object" ? tokens.get(evidence) : undefined;
   if (!record || record.versionId !== version.id) return { outcome: "unknown", evidenceRefs: [] };
   tokens.delete(evidence as object);
   if (record.format !== "compact-json") return { outcome: "unknown", evidenceRefs: ["catalog:verbose-parser-unavailable"] };
   return { outcome: exact(record.output, record.input) ? "passed" : "failed", evidenceRefs: ["catalog:frozen-input-exact-projection"] };
  },
 };
 return { adapter, evidence(versionId: string, input: Snapshot, output: string, format: Format): object {
  const token = Object.freeze({}); tokens.set(token, { versionId, input, output, format }); return token;
 } };
}

/** Synchronous read-only rendering hook; undefined preserves the caller's existing output. */
export function createCatalogImprovementHook(options: { coordinator: ImprovementCoordinator; enabled: () => boolean }): { render(conversationId: string, rows: Resource[]): string | undefined } {
 const registrations = new Map<string, ReturnType<typeof createAdapter>>();
 return { render(conversationId, rows) {
  if (!conversationId) return undefined;
  let selection: ImprovementSelection | undefined;
  let completed = false;
  try {
   const conversationHash = hash(conversationId), scope = { family: FAMILY, conversationId: conversationHash };
   let registered = registrations.get(conversationHash);
   if (!registered) {
    if (registrations.size >= 16 || (!options.enabled() && !options.coordinator.hasStable({ family: FAMILY, scope }))) return undefined;
    registered = createAdapter(scope);
    options.coordinator.register(registered.adapter); registrations.set(conversationHash, registered);
   }
   const input = snapshot(rows), runId = `catalog-${randomUUID()}`;
   selection = options.coordinator.select({ family: FAMILY, scope, runId });
   if (!selection) return undefined;
   const format = policy(readFileSync(selection.lease.entryPath, "utf8"));
   const output = format === "compact-json" ? compact(input) : "";
   completed = true;
   const verdict = selection.complete(registered.evidence(selection.lease.version.id, input, output, format));
   if (format === "compact-json") return verdict.outcome === "passed" ? output : undefined;
   if (options.enabled() && input.length >= 4) options.coordinator.observe({ family: FAMILY, scope, evidenceRef: `catalog:${hash(runId)}`, problemKey: "repeated-metadata-presentation", title: "文档元数据紧凑呈现与完整语义校验" });
   return undefined;
  } catch {
   if (selection && !completed) { completed = true; try { selection.complete(undefined); } catch { /* Caller always retains its original rendering. */ } }
   return undefined;
  }
 } };
}
