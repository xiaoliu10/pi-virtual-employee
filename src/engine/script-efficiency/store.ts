import * as fs from 'node:fs';
import { join, dirname, resolve, parse } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { PublicRecord, VersionRecord } from './contracts.js';

export function rejectSymlinks(path: string): void {
  let current = resolve(path);
  while (true) {
    if (fs.lstatSync(current).isSymbolicLink()) throw new Error('unsafe-path');
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
}

/** Synchronous rename keeps the last hash check and replacement in one JS turn.
 * External writers must honor the same no-live-write convention; OS rename is not a hash CAS. */
export function atomicWrite(path: string, value: string, mode: number): void {
  const temporary = join(dirname(path), `.rsi-${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(temporary, value, { flag: 'wx', mode });
    fs.chmodSync(temporary, mode);
    fs.renameSync(temporary, path);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

interface Data { version: 1; recent: PublicRecord[]; versions: VersionRecord[] }
export class VersionStore {
  private data?: Data;
  constructor(readonly root: string) {}
  load(): Data {
    if (this.data) return this.data;
    // Do not follow a symlink in either existing storage or its parents.
    let existing = resolve(this.root);
    while (!fs.existsSync(existing) && existing !== parse(existing).root) existing = dirname(existing);
    rejectSymlinks(existing);
    fs.mkdirSync(this.root, { recursive: true, mode: 0o700 });
    rejectSymlinks(this.root);
    fs.chmodSync(this.root, 0o700);
    const file = join(this.root, 'records.json');
    let data: Data = { version: 1, recent: [], versions: [] };
    if (fs.existsSync(file)) {
      rejectSymlinks(file);
      const value: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!value || typeof value !== 'object' || !('version' in value) || value.version !== 1 ||
          !('recent' in value) || !Array.isArray(value.recent) || !('versions' in value) || !Array.isArray(value.versions)) {
        throw new Error('invalid-store');
      }
      data = value as Data;
    }
    this.data = data;
    return data;
  }
  peek(): PublicRecord[] { return this.data?.recent.map(row => ({ ...row, evidence: [...row.evidence] })) ?? []; }
  save(): void {
    const data = this.load();
    data.recent = data.recent.slice(-100);
    atomicWrite(join(this.root, 'records.json'), JSON.stringify(data), 0o600);
  }
  add(record: PublicRecord): void { this.load().recent.push(record); this.save(); }
  copy(id: string, kind: 'baseline' | 'candidate', source?: string): string {
    if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error('invalid-version');
    this.load();
    const path = join(this.root, `${id}.${kind}.py`);
    if (source !== undefined) fs.writeFileSync(path, source, { flag: 'wx', mode: 0o600 });
    rejectSymlinks(path);
    return fs.readFileSync(path, 'utf8');
  }
}
