/**
 * Pilot family: read-only reconciliation summary — human-reviewed controlled
 * template (design §4.2). The script + verifier ship WITH the code, reviewed
 * in this PR; 固化 never invents executable content (that is slice 2, gated on
 * sandbox + human review).
 *
 * Data-boundary rule (review P0): SYNTHETIC SAMPLES are for the isolated
 * re-verification ONLY. A business run (`mode:"live"`) must resolve a real
 * input artifact; without one the flow refuses and the worker falls back to
 * the ordinary path — the pilot can never hand synthetic numbers to a user.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const REGION_CODES = ["A", "B"] as const;

/** VersionBundles environment identity for the pilot family (sample schema v2). */
export const RECONCILE_ENVIRONMENT_HASH = "reconcile-sample-v2";

export interface FixtureRow { region: string; amount: number; count: number }

export interface ReconcileOutput {
	businessDate: string;
	regionCode: string;
	totalAmount: number;
	totalCount: number;
	missing: boolean;
	summary: string;
}

export interface ReconcileParams {
	businessDate: string;
	regionCode: string;
	/** "live" = business delivery, needs a real inputFile artifact;
	 *  "verify" = isolated re-verification against the bundle's synthetic samples. */
	mode: "live" | "verify";
	inputFile?: string;
}

/** The controlled "script": aggregate the given rows for date+region. */
export function runReconcileFromRows(params: { businessDate: string; regionCode: string }, rows: FixtureRow[]): ReconcileOutput {
	const matched = rows.filter((r) => r.region === params.regionCode);
	const missing = matched.length === 0;
	const totalAmount = matched.reduce((s, r) => s + r.amount, 0);
	const totalCount = matched.reduce((s, r) => s + r.count, 0);
	const summary = missing
		? `对账摘要 ${params.businessDate} 区域${params.regionCode}：数据缺失（输入工件无该区域记录），未按成功处理。`
		: `对账摘要 ${params.businessDate} 区域${params.regionCode}：商户 ${totalCount} 家，金额 ${totalAmount} 元。`;
	return { businessDate: params.businessDate, regionCode: params.regionCode, totalAmount, totalCount, missing, summary };
}

/** Independent verifier: recompute from the SAME rows through a second path
 *  (per-region reduce vs filter+reduce), including the missing case — 缺数据
 *  永远不算成功。 */
export function verifyReconcileOutput(params: { businessDate: string; regionCode: string }, output: ReconcileOutput, rows: FixtureRow[]): { ok: boolean; reasons: string[] } {
	const reasons: string[] = [];
	if (output.businessDate !== params.businessDate) reasons.push("日期不一致");
	if (output.regionCode !== params.regionCode) reasons.push("区域不一致");
	const byRegion = new Map<string, { amount: number; count: number }>();
	for (const r of rows) {
		const cur = byRegion.get(r.region) ?? { amount: 0, count: 0 };
		cur.amount += r.amount; cur.count += r.count;
		byRegion.set(r.region, cur);
	}
	const exp = byRegion.get(params.regionCode);
	if (!exp) {
		if (!output.missing) reasons.push("缺数据未标记为缺失");
	} else {
		if (output.missing) reasons.push("有数据却标记缺失");
		if (output.totalAmount !== exp.amount) reasons.push(`金额不符 (期望 ${exp.amount})`);
		if (output.totalCount !== exp.count) reasons.push(`商户数不符 (期望 ${exp.count})`);
	}
	return { ok: reasons.length === 0, reasons };
}

/** Parse a live input artifact: strict JSON row array, bounded size. Any
 *  unreadable/oversized/malformed input is a REFUSAL, not a silent empty run. */
export function parseArtifactFile(path: string): { ok: true; rows: FixtureRow[] } | { ok: false; error: string } {
	try {
		if (!path || !existsSync(path)) return { ok: false, error: "输入工件不存在" };
		const raw = readFileSync(path);
		if (raw.byteLength > 2 * 1024 * 1024) return { ok: false, error: "输入工件过大（>2MB）" };
		const parsed = JSON.parse(raw.toString("utf8"));
		if (!Array.isArray(parsed) || parsed.length > 50_000) return { ok: false, error: "输入工件格式应为行数组" };
		const rows: FixtureRow[] = [];
		for (const row of parsed) {
			if (!row || typeof row !== "object") return { ok: false, error: "输入工件含无效行" };
			const r = row as Record<string, unknown>;
			if (typeof r.region !== "string" || typeof r.amount !== "number" || typeof r.count !== "number"
				|| !Number.isFinite(r.amount) || !Number.isInteger(r.count) || r.count < 0) {
				return { ok: false, error: "输入工件字段不合法（region/amount/count）" };
			}
			rows.push({ region: r.region, amount: r.amount, count: r.count });
		}
		return { ok: true, rows };
	} catch (err) {
		return { ok: false, error: `输入工件读取失败: ${err instanceof Error ? err.message : String(err)}` };
	}
}

/** Resolve the live artifact conventionally named for this run
 *  (`reconciliation-<date>-<region>.json`) inside the profile's inbound dir.
 *  Absent = null → the caller falls back to the ordinary worker path. */
export function resolvePilotInput(inboundDir: string, params: { businessDate: string; regionCode: string }): string | null {
	const name = `reconciliation-${params.businessDate}-${params.regionCode}.json`;
	const full = join(inboundDir, name);
	return existsSync(full) ? full : null;
}

/** Synthetic re-verification samples — ISOLATED to verify mode. Keyed by
 *  "date|region"; values differ from each other so a changed-parameter run
 *  exercises the real filter/aggregate paths, not a constant. */
export const VERIFY_SAMPLES: Record<string, FixtureRow[]> = {
	"2026-11-20|A": [{ region: "A", amount: 51000, count: 12 }],
	"2026-11-21|B": [{ region: "B", amount: 63000, count: 18 }],
	"2026-11-22|A": [{ region: "A", amount: 47500, count: 9 }, { region: "B", amount: 3000, count: 1 }],
};

/** Pick a verification sample that DIFFERS from the accepted run's params
 *  (review P1: 复验参数未真正替换). Falls through the list deterministically. */
export function pickVerifySample(original: { businessDate: string; regionCode: string } | null): { key: string; businessDate: string; regionCode: string } | null {
	for (const key of Object.keys(VERIFY_SAMPLES)) {
		const [businessDate, regionCode] = key.split("|");
		if (!original || (businessDate !== original.businessDate || regionCode !== original.regionCode)) {
			return { key, businessDate, regionCode };
		}
	}
	return null;
}

/** The staged bundle manifest content (contract-hash identified). */
export const RECONCILE_TEMPLATE: { entry: string; contractHash: string; files: Record<string, string> } = (() => {
	const core = [
		"// Controlled reconciliation core (reviewed with the app; NOT model-generated).",
		"export function runFromRows(params, rows) {",
		"  const matched = rows.filter((r) => r.region === params.regionCode);",
		"  const missing = matched.length === 0;",
		"  const totalAmount = matched.reduce((s, r) => s + r.amount, 0);",
		"  const totalCount = matched.reduce((s, r) => s + r.count, 0);",
		"  const summary = missing",
		"    ? `对账摘要 ${params.businessDate} 区域${params.regionCode}：数据缺失（输入工件无该区域记录），未按成功处理。`",
		"    : `对账摘要 ${params.businessDate} 区域${params.regionCode}：商户 ${totalCount} 家，金额 ${totalAmount} 元。`;",
		"  return { businessDate: params.businessDate, regionCode: params.regionCode, totalAmount, totalCount, missing, summary };",
		"}",
		"export function verify(params, output, rows) {",
		"  const reasons = [];",
		"  if (output.businessDate !== params.businessDate) reasons.push('日期不一致');",
		"  if (output.regionCode !== params.regionCode) reasons.push('区域不一致');",
		"  const agg = {};",
		"  for (const r of rows) { const c = agg[r.region] ?? { amount: 0, count: 0 }; c.amount += r.amount; c.count += r.count; agg[r.region] = c; }",
		"  const exp = agg[params.regionCode];",
		"  if (!exp) { if (!output.missing) reasons.push('缺数据未标记为缺失'); }",
		"  else {",
		"    if (output.missing) reasons.push('有数据却标记缺失');",
		"    if (output.totalAmount !== exp.amount) reasons.push(`金额不符 (期望 ${exp.amount})`);",
		"    if (output.totalCount !== exp.count) reasons.push(`商户数不符 (期望 ${exp.count})`);",
		"  }",
		"  return { ok: reasons.length === 0, reasons };",
		"}",
	].join("\n");
	const script = [
		"// reconciliation-report flow entry (controlled template, phase 1).",
		"// Data boundary: mode=live REQUIRES a real inputFile artifact — never",
		"// bundled samples; mode=verify runs ONLY the bundled synthetic samples",
		"// (isolated re-verification). A live run without input refuses outright.",
		'import { readFileSync, existsSync } from "node:fs";',
		'import { dirname, join } from "node:path";',
		'import { fileURLToPath } from "node:url";',
		'import { runFromRows, verify } from "./reconcile-core.mjs";',
		"const HERE = dirname(fileURLToPath(import.meta.url));",
		"function loadSample(params) {",
		"  return JSON.parse(readFileSync(join(HERE, '..', 'examples', `sample-${params.businessDate}-${params.regionCode}.json`), 'utf8'));",
		"}",
		"function loadLive(params) {",
		"  if (!params.inputFile || !existsSync(params.inputFile)) return { error: '缺少本次任务的输入数据工件（未生成业务结果）' };",
		"  let rows;",
		"  try { rows = JSON.parse(readFileSync(params.inputFile, 'utf8')); }",
		"  catch (err) { return { error: `输入工件读取失败: ${err && err.message ? err.message : String(err)}` }; }",
		"  if (!Array.isArray(rows) || rows.some((r) => !r || typeof r.region !== 'string' || typeof r.amount !== 'number' || typeof r.count !== 'number')) {",
		"    return { error: '输入工件格式不合法' };",
		"  }",
		"  return { rows };",
		"}",
		"export function run(params) {",
		"  if (params.mode === 'verify') {",
		"    const rows = loadSample(params);",
		"    const output = runFromRows(params, rows);",
		"    const verdict = verify(params, output, rows);",
		"    return { output, verdict, synthetic: true };",
		"  }",
		"  const loaded = loadLive(params);",
		"  if (loaded.error) return { output: null, verdict: { ok: false, reasons: [loaded.error] } };",
		"  const output = runFromRows(params, loaded.rows);",
		"  const verdict = verify(params, output, loaded.rows);",
		"  return { output, verdict, synthetic: false };",
		"}",
		"// CLI path: node reconcile.mjs --params-file <file> (non-zero exit on refuse).",
		"const idx = process.argv.indexOf('--params-file');",
		"if (idx >= 0 && process.argv[idx + 1]) {",
		"  const params = JSON.parse(readFileSync(process.argv[idx + 1], 'utf8'));",
		"  const result = run(params);",
		"  console.log(JSON.stringify(result));",
		"  if (!result.verdict.ok) process.exitCode = 1;",
		"}",
	].join("\n");
	const playbookJson = JSON.stringify({
		family: "reconciliation-report",
		requires: ["businessDate", "regionCode"],
		businessDate: "YYYY-MM-DD",
		regionCode: REGION_CODES,
		readOnly: true,
		liveInput: "artifact file required (reconciliation-<date>-<region>.json in the profile inbound dir); no artifact = no business run",
	}, null, 2);
	const skillMd = [
		"# 对账摘要（只读试点任务族）",
		"",
		"## 触发",
		"用户请求「按日期和区域生成对账摘要」，且日期与区域可从当次消息确定，输入数据工件已随会话提供。",
		"",
		"## 步骤",
		"1. 确认输入与范围：businessDate（YYYY-MM-DD）、regionCode（A/B 枚举）、本次输入工件。",
		"2. 无输入工件 → 如实说明并退回普通执行路径，绝不使用样本数据。",
		"3. 调用已保存脚本 run({mode:'live', inputFile, …})，参数经参数文件传递。",
		"4. 核对输出与验收项：日期、区域、条数、金额与缺失标记。",
		"5. 交付摘要正文；数据缺失时如实报告，不得按成功处理。",
		"",
		"## 排除场景",
		"外部写入、跨系统同名任务、未授权区域、多日期/多区域的歧义请求。",
	].join("\n");
	const samples: Record<string, string> = {};
	for (const [key, rows] of Object.entries(VERIFY_SAMPLES)) {
		const [d, r] = key.split("|");
		samples[`examples/sample-${d}-${r}.json`] = JSON.stringify(rows, null, 1);
	}
	const files: Record<string, string> = {
		"scripts/reconcile.mjs": script,
		"scripts/reconcile-core.mjs": core,
		"playbook.json": playbookJson,
		"SKILL.md": skillMd,
		...samples,
	};
	const contractHash = createHash("sha256").update(JSON.stringify(files)).digest("hex").slice(0, 16);
	return { entry: "scripts/reconcile.mjs", contractHash, files };
})();

/** Convenience wrapper used by tests: run the TS mirror over a row set. */
export function runReconcileWithRows(params: { businessDate: string; regionCode: string }, rows: FixtureRow[]): { output: ReconcileOutput; verdict: { ok: boolean; reasons: string[] } } {
	const output = runReconcileFromRows(params, rows);
	return { output, verdict: verifyReconcileOutput(params, output, rows) };
}
