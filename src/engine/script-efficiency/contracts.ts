export interface Finding { line: number; kind: string; seconds?: number; reason: string }
export interface AnalysisResult {
  version: 1;
  findings: Finding[];
  candidate?: { source: string; changes: Array<{ line: number; kind: string; reason: string }> };
  reason?: string;
}
export interface VerificationResult { ok: boolean; reason: string; checks: string[] }
export interface ServiceOptions {
  rootDir: string;
  analyzerPath: string;
  pythonCommand?: string;
  enabled: () => boolean;
  subscribe?: (listener: () => void) => () => void;
  now?: () => number;
  analyze?: (source: string, signal: AbortSignal) => Promise<AnalysisResult>;
  verify?: (baseline: string, candidate: string, signal: AbortSignal) => Promise<VerificationResult>;
  onChange?: () => void;
  allowedScript?: (path: string) => boolean;
}
export interface PublicRecord {
  id: string;
  script: string;
  state: string;
  reason: string;
  hash: string;
  timestamp: number;
  durationMs?: number;
  evidence: string[];
}
export interface VersionRecord {
  id: string;
  path: string;
  baselineHash: string;
  candidateHash: string;
  mode: number;
  timestamp: number;
  state: 'pending' | 'applied' | 'rolled-back' | 'interrupted';
}
