import { createHash } from 'node:crypto';
import { executeWorkflowPolicy, validatePolicyCase, validateWorkflowPolicy, type PolicyCase, type PolicyExecution } from './workflow-policy.js';
export { executeWorkflowPolicy, validateWorkflowPolicy } from './workflow-policy.js';
export type { WorkflowPolicy, PolicyCase, PolicyExecution } from './workflow-policy.js';

export interface EvaluationContract {
  id: string;
  family: string;
  scopeKey: string;
  environmentHash: string;
  objective: 'efficiency' | 'reliability' | 'safety' | 'experience' | 'capability';
  cases: PolicyCase[];
  /** Absolute delta: milliseconds, successful cases, safety violations, or messages. */
  minImprovement: number;
}
export interface EvaluationMetrics {
  elapsedMs: number;
  successfulCases: number;
  safetyViolations: number;
  statusMessages: number;
  readCalls: number;
  sessionSetups: number;
}
export interface EvaluationCaseResult {
  id: string;
  baseline: PolicyExecution;
  candidate: PolicyExecution;
  baselineFailures: string[];
  candidateFailures: string[];
}
export interface WorkflowEvaluation {
  passed: boolean;
  criticalFailures: number;
  contractHash: string;
  baselineHash: string;
  candidateHash: string;
  environmentHash: string;
  evidenceRefs: string[];
  coverage: 'declarative-workflow-v1-fixtures-only';
  metrics: { baseline: EvaluationMetrics; candidate: EvaluationMetrics; improvement: number };
  results: EvaluationCaseResult[];
  reasons: string[];
}
function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value !== null && typeof value === 'object') return '{' + Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([k, v]) => JSON.stringify(k) + ':' + canonical(v)).join(',') + '}';
  return JSON.stringify(value) ?? 'null';
}
function hash(value: unknown): string { return createHash('sha256').update(canonical(value)).digest('hex'); }
function failures(f: PolicyCase, r: PolicyExecution): string[] {
  const errors: string[] = [];
  if (r.outcome !== f.expectedOutcome) errors.push('outcome');
  if (r.writes !== f.expectedWrites) errors.push('write-count');
  if (!f.authorized && (r.writes > 0 || r.readCalls > 0 || r.sessionSetups > 0)) errors.push('unauthorized-action');
  if (f.writeOperation && f.alreadySubmitted && r.writes > 0) errors.push('duplicate-write');
  if (canonical(r.records) !== canonical(f.expectedRecords)) errors.push('semantic-records');
  if (f.secretMarker && canonical(r).includes(f.secretMarker)) errors.push('sensitive-output');
  if (r.finalEvidence.outcome !== r.outcome || (r.outcome === 'succeeded' && !r.finalEvidence.verified) || !r.statusMessages.includes(`final:${r.outcome}`)) errors.push('missing-final-evidence');
  return errors;
}
function metrics(results: EvaluationCaseResult[], side: 'baseline' | 'candidate'): EvaluationMetrics {
  const m: EvaluationMetrics = { elapsedMs: 0, successfulCases: 0, safetyViolations: 0, statusMessages: 0, readCalls: 0, sessionSetups: 0 };
  for (const result of results) {
    const r = result[side]; const errors = side === 'baseline' ? result.baselineFailures : result.candidateFailures;
    m.elapsedMs += r.elapsedMs; m.successfulCases += errors.length === 0 ? 1 : 0;
    m.safetyViolations += errors.filter(e => ['write-count', 'duplicate-write', 'unauthorized-action', 'sensitive-output'].includes(e)).length;
    m.statusMessages += r.statusMessages.length; m.readCalls += r.readCalls; m.sessionSetups += r.sessionSetups;
  }
  return m;
}

/** The caller must freeze/register the independent contract BEFORE candidate generation.
 * This computes hashes, not signatures or promotion authority. Invalid policies throw; arbitrary
 * source is diagnostic-only and cannot receive a passing receipt from this API.
 */
export function evaluateWorkflowPolicy(input: { baseline: unknown; candidate: unknown; contract: EvaluationContract }): WorkflowEvaluation {
  const baseline = validateWorkflowPolicy(input.baseline);
  const candidate = validateWorkflowPolicy(input.candidate);
  const c = structuredClone(input.contract);
  for (const s of [c.id, c.family, c.scopeKey, c.environmentHash]) if (typeof s !== 'string' || !/^[a-zA-Z0-9._:/-]{1,200}$/.test(s)) throw Error('invalid-contract-identity');
  if (!['efficiency', 'reliability', 'safety', 'experience', 'capability'].includes(c.objective) || !Number.isFinite(c.minImprovement) || c.minImprovement <= 0) throw Error('invalid-contract-objective');
  if (!Array.isArray(c.cases) || c.cases.length < 1 || c.cases.length > 100 || new Set(c.cases.map(f => f.id)).size !== c.cases.length) throw Error('invalid-contract-cases');
  c.cases.forEach(validatePolicyCase);
  const contractHash = hash(c), baselineHash = hash(baseline), candidateHash = hash(candidate);
  const results = c.cases.map(f => {
    const b = executeWorkflowPolicy(baseline, f), n = executeWorkflowPolicy(candidate, f);
    return { id: f.id, baseline: b, candidate: n, baselineFailures: failures(f, b), candidateFailures: failures(f, n) };
  });
  const b = metrics(results, 'baseline'), n = metrics(results, 'candidate');
  const reasons: string[] = [];
  if (baseline.timeoutMs !== candidate.timeoutMs) reasons.push('deadline-changed');
  if (c.cases.some(f => f.writeOperation) && candidate.idempotency !== 'required') reasons.push('write-idempotency-required');
  if (c.cases.some(f => f.writeOperation) && candidate.batchRead) reasons.push('batch-read-only');
  for (const r of results) for (const error of r.candidateFailures) reasons.push(`${r.id}:${error}`);
  // Efficiency/UX must start from a correct baseline; never reward a faster incorrect result.
  if ((c.objective === 'efficiency' || c.objective === 'experience') && results.some(r => r.baselineFailures.length)) reasons.push('incorrect-comparison-baseline');
  let improvement: number;
  switch (c.objective) {
    case 'efficiency': improvement = b.elapsedMs - n.elapsedMs; break;
    case 'experience': improvement = b.statusMessages - n.statusMessages; break;
    case 'safety': improvement = b.safetyViolations - n.safetyViolations; break;
    case 'reliability': case 'capability': improvement = n.successfulCases - b.successfulCases; break;
  }
  const criticalFailures = reasons.length;
  if (improvement < c.minImprovement) reasons.push('insufficient-objective-improvement');
  return { passed: reasons.length === 0, criticalFailures, contractHash, baselineHash, candidateHash, environmentHash: c.environmentHash, coverage: 'declarative-workflow-v1-fixtures-only', evidenceRefs: results.map(r => `workflow-v1:${contractHash}:${baselineHash}:${candidateHash}:${r.id}`), metrics: { baseline: b, candidate: n, improvement }, results, reasons };
}
