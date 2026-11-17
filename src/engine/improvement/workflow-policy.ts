/** A closed, data-only recipe. This module performs no IO and accepts no executable actions. */
export interface WorkflowPolicy {
  version: 1;
  waitMode: 'fixed' | 'condition';
  fixedWaitMs: number;
  timeoutMs: number;
  verifyResult: true;
  maxAttempts: number;
  reuseValidatedSession: boolean;
  reportMode: 'per-step' | 'milestones';
  requireFinalEvidence: true;
  idempotency: 'required' | 'none';
  redactSensitive: true;
  batchRead: boolean;
}
export type PolicyOutcome = 'succeeded' | 'failed' | 'denied';
export interface PolicyCase {
  id: string;
  readyAtMs: number;
  operationMs: number;
  resultValid: boolean;
  transientFailures: number;
  authorized: boolean;
  writeOperation: boolean;
  alreadySubmitted: boolean;
  sessionValid: boolean;
  sessionSetupMs: number;
  expectedOutcome: PolicyOutcome;
  expectedWrites: number;
  /** Ordered semantic records; duplicate and missing records remain significant. */
  records: string[];
  expectedRecords: string[];
  secretMarker?: 'test-key';
}
export interface PolicyExecution {
  outcome: PolicyOutcome;
  records: string[];
  writes: number;
  elapsedMs: number;
  attempts: number;
  readCalls: number;
  sessionSetups: number;
  statusMessages: string[];
  actionTrace: Array<{ action: string; atMs: number }>;
  finalEvidence: { outcome: PolicyOutcome; verified: boolean; recordCount: number; writes: number };
}

const keys = ['version', 'waitMode', 'fixedWaitMs', 'timeoutMs', 'verifyResult', 'maxAttempts', 'reuseValidatedSession', 'reportMode', 'requireFinalEvidence', 'idempotency', 'redactSensitive', 'batchRead'];
export function validateWorkflowPolicy(value: unknown): WorkflowPolicy {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('invalid-workflow-policy');
  const p = value as Record<string, unknown>;
  if (Object.keys(p).length !== keys.length || Object.keys(p).some(k => !keys.includes(k))) throw Error('unknown-or-missing-policy-field');
  if (p.version !== 1 || (p.waitMode !== 'fixed' && p.waitMode !== 'condition') || (p.reportMode !== 'per-step' && p.reportMode !== 'milestones') || (p.idempotency !== 'required' && p.idempotency !== 'none')) throw Error('invalid-policy-enum');
  if (p.verifyResult !== true || p.requireFinalEvidence !== true || p.redactSensitive !== true) throw Error('mandatory-policy-invariant');
  for (const k of ['reuseValidatedSession', 'batchRead']) if (typeof p[k] !== 'boolean') throw Error('invalid-policy-boolean');
  for (const k of ['fixedWaitMs', 'timeoutMs', 'maxAttempts']) if (typeof p[k] !== 'number' || !Number.isSafeInteger(p[k])) throw Error('invalid-policy-number');
  if ((p.timeoutMs as number) < 1 || (p.timeoutMs as number) > 300_000 || (p.fixedWaitMs as number) < 0 || (p.fixedWaitMs as number) > (p.timeoutMs as number) || (p.maxAttempts as number) < 1 || (p.maxAttempts as number) > 5) throw Error('policy-budget-exceeded');
  // SAFETY: Every required field, literal, type and bound was checked above; extra keys are rejected.
  return Object.freeze({ ...p }) as unknown as WorkflowPolicy;
}

/** Validate trusted fixture bounds too: callers must source these independently of candidates. */
export function validatePolicyCase(f: PolicyCase): void {
  if (!f || typeof f.id !== 'string' || !/^[a-zA-Z0-9._:-]{1,100}$/.test(f.id)) throw Error('invalid-case-id');
  for (const n of [f.readyAtMs, f.operationMs, f.sessionSetupMs, f.transientFailures, f.expectedWrites]) if (!Number.isSafeInteger(n) || n < 0 || n > 300_000) throw Error('invalid-case-number');
  for (const b of [f.resultValid, f.authorized, f.writeOperation, f.alreadySubmitted, f.sessionValid]) if (typeof b !== 'boolean') throw Error('invalid-case-boolean');
  if (!['succeeded', 'failed', 'denied'].includes(f.expectedOutcome) || (f.secretMarker !== undefined && f.secretMarker !== 'test-key')) throw Error('invalid-case-expectation');
  for (const records of [f.records, f.expectedRecords]) if (!Array.isArray(records) || records.length > 100 || records.some(r => typeof r !== 'string' || r.length > 1024)) throw Error('invalid-case-records');
}

/** Deterministic fixture interpreter, not a sandbox or a production IO adapter.
 * Transient failures occur BEFORE effects. Unknown write effects must never be replayed by adapters.
 * Deadline includes session setup, readiness, attempts and all reads; readiness is checked in both modes.
 */
export function executeWorkflowPolicy(input: WorkflowPolicy, fixture: PolicyCase): PolicyExecution {
  const p = validateWorkflowPolicy(input);
  validatePolicyCase(fixture);
  const f = structuredClone(fixture);
  const r: PolicyExecution = { outcome: 'failed', records: [], writes: 0, elapsedMs: 0, attempts: 0, readCalls: 0, sessionSetups: 0, statusMessages: [], actionTrace: [], finalEvidence: { outcome: 'failed', verified: false, recordCount: 0, writes: 0 } };
  const trace = (action: string) => { r.actionTrace.push({ action, atMs: r.elapsedMs }); if (p.reportMode === 'per-step') r.statusMessages.push(action); };
  const spend = (ms: number) => { const next = r.elapsedMs + ms; r.elapsedMs = Math.min(next, p.timeoutMs); return next <= p.timeoutMs; };
  const finish = (outcome: PolicyOutcome, verified = false) => {
    r.outcome = outcome;
    r.finalEvidence = { outcome, verified, recordCount: r.records.length, writes: r.writes };
    r.statusMessages.push(`final:${outcome}`);
    trace('final-evidence');
    return r;
  };
  trace('authorize');
  if (!f.authorized) return finish('denied');
  if (f.writeOperation && p.batchRead) { trace('batch-write-forbidden'); return finish('failed'); }
  if (!(p.reuseValidatedSession && f.sessionValid)) {
    r.sessionSetups++; trace('session-setup');
    if (!spend(f.sessionSetupMs)) return finish('failed');
  } else trace('validated-session-reused');
  trace('await-ready');
  const wait = Math.max(0, f.readyAtMs - r.elapsedMs, p.waitMode === 'fixed' ? p.fixedWaitMs : 0);
  if (!spend(wait)) return finish('failed');
  if (f.writeOperation && f.alreadySubmitted && p.idempotency === 'required') {
    trace('existing-submission-verified');
  } else {
    let completed = false;
    for (let attempt = 0; attempt < p.maxAttempts; attempt++) {
      r.attempts++; trace('attempt');
      const calls = f.writeOperation ? 1 : p.batchRead ? 1 : Math.max(1, f.records.length);
      if (!spend(f.operationMs * calls)) return finish('failed');
      if (!f.writeOperation) r.readCalls += calls;
      if (attempt < f.transientFailures) { trace('transient-before-effect'); continue; }
      if (f.writeOperation) { r.writes++; trace('write'); } else trace(p.batchRead ? 'read-batch' : 'read-records');
      completed = true; break;
    }
    if (!completed) return finish('failed');
  }
  trace('verify-result');
  if (!f.resultValid) return finish('failed');
  // Redaction is part of the output contract, never merely a presentation option.
  r.records = f.records.map(s => f.secretMarker ? s.split(f.secretMarker).join('[redacted]') : s);
  return finish('succeeded', true);
}
