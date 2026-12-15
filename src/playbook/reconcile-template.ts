/**
 * Pilot family: read-only reconciliation summary — human-reviewed controlled
 * template (design §4.2). The script + verifier ship WITH the code, reviewed
 * in PR; 固化 never invents executable content in phase 1.
 *
 * The "script" is a pure function here: it computes the summary from synthetic
 * fixture rows and writes nothing outside its sandbox dir. Phase 2 swaps the
 * executor for the run_script parameter-file path.
 */
import { createHash } from "node:crypto";

export const REGION_CODES = ["A", "B"] as const;

export interface FixtureRow { region: string; amount: number; count: number }

/** Synthetic fixtures keyed by businessDate/region — deterministic, offline. */
export const FIXTURES: Record<string, FixtureRow[]> = {
	"2026-12-10": [{ region: "A", amount: 125000, count: 37 }, { region: "B", amount: 86400, count: 21 }],
	"2026-12-11": [{ region: "A", amount: 98750, count: 29 }, { region: "B", amount: 142300, count: 44 }],
};

export interface ReconcileOutput {
	businessDate: string;
	regionCode: string;
	totalAmount: number;
	totalCount: number;
	missing: boolean;
	summary: string;
}

/** The controlled "script": filter fixtures by date+region, aggregate, render. */
export function runReconcile(input: { businessDate: string; regionCode: string }, rows: FixtureRow[] = FIXTURES[input.businessDate] ?? []): ReconcileOutput {
	const matched = rows.filter((r) => r.region === input.regionCode);
	const missing = matched.length === 0;
	const totalAmount = matched.reduce((s, r) => s + r.amount, 0);
	const totalCount = matched.reduce((s, r) => s + r.count, 0);
	const summary = missing
		? `对账摘要 ${input.businessDate} 区域${input.regionCode}：数据缺失（无该日该区域记录），未按成功处理。`
		: `对账摘要 ${input.businessDate} 区域${input.regionCode}：商户 ${totalCount} 家，金额 ${totalAmount} 元。`;
	return { businessDate: input.businessDate, regionCode: input.regionCode, totalAmount, totalCount, missing, summary };
}

/**
 * Independent verifier (design §4.2): recompute the expectation from the
 * fixture table and compare — including the missing-data case, which must NOT
 * count as success.
 */
export function verifyReconcileOutput(params: { businessDate: string; regionCode: string }, output: ReconcileOutput): { ok: boolean; reasons: string[] } {
	const reasons: string[] = [];
	if (output.businessDate !== params.businessDate) reasons.push("日期不一致");
	if (output.regionCode !== params.regionCode) reasons.push("区域不一致");
	const expected = (FIXTURES[params.businessDate] ?? []).filter((r) => r.region === params.regionCode);
	const expAmount = expected.reduce((s, r) => s + r.amount, 0);
	const expCount = expected.reduce((s, r) => s + r.count, 0);
	if (expected.length === 0) {
		if (!output.missing) reasons.push("缺数据未标记为缺失");
	} else {
		if (output.missing) reasons.push("有数据却标记缺失");
		if (output.totalAmount !== expAmount) reasons.push(`金额不符 (期望 ${expAmount})`);
		if (output.totalCount !== expCount) reasons.push(`商户数不符 (期望 ${expCount})`);
	}
	return { ok: reasons.length === 0, reasons };
}

/** The bundle manifest content: staged via VersionBundles with a content-hash id. */
export const RECONCILE_TEMPLATE: {
	entry: string;
	contractHash: string;
	files: Record<string, string>;
} = (() => {
	const script = [
		"// reconciliation-report candidate script (controlled template, phase 1).",
		"// Params arrive as JSON via --params-file; reads fixtures bundled alongside.",
		'import { runReconcile, verifyReconcileOutput } from "./reconcile-core.mjs";',
		'import { readFileSync } from "node:fs";',
		"const paramsPath = process.argv[process.argv.indexOf(\"--params-file\") + 1];",
		"const params = JSON.parse(readFileSync(paramsPath, \"utf8\"));",
		"const output = runReconcile(params);",
		"const verdict = verifyReconcileOutput(params, output);",
		"console.log(JSON.stringify({ output, verdict }));",
	].join("\n");
	const core = [
		"// Shared logic (mirrors runReconcile/verifyReconcileOutput above; kept as the",
		"// staged copy so the version bundle is self-contained).",
		`const FIXTURES = ${JSON.stringify(FIXTURES)};`,
		`const REGION_CODES = ${JSON.stringify(REGION_CODES)};`,
		"function runReconcile(input, rows = FIXTURES[input.businessDate] ?? []) {",
		"  const matched = rows.filter((r) => r.region === input.regionCode);",
		"  const missing = matched.length === 0;",
		"  const totalAmount = matched.reduce((s, r) => s + r.amount, 0);",
		"  const totalCount = matched.reduce((s, r) => s + r.count, 0);",
		"  const summary = missing",
		"    ? `对账摘要 ${input.businessDate} 区域${input.regionCode}：数据缺失（无该日该区域记录），未按成功处理。`",
		"    : `对账摘要 ${input.businessDate} 区域${input.regionCode}：商户 ${totalCount} 家，金额 ${totalAmount} 元。`;",
		"  return { businessDate: input.businessDate, regionCode: input.regionCode, totalAmount, totalCount, missing, summary };",
		"}",
		"function verifyReconcileOutput(params, output) {",
		"  const reasons = [];",
		"  if (output.businessDate !== params.businessDate) reasons.push('日期不一致');",
		"  if (output.regionCode !== params.regionCode) reasons.push('区域不一致');",
		"  const expected = (FIXTURES[params.businessDate] ?? []).filter((r) => r.region === params.regionCode);",
		"  const expAmount = expected.reduce((s, r) => s + r.amount, 0);",
		"  const expCount = expected.reduce((s, r) => s + r.count, 0);",
		"  if (expected.length === 0) { if (!output.missing) reasons.push('缺数据未标记为缺失'); }",
		"  else {",
		"   if (output.missing) reasons.push('有数据却标记缺失');",
		"   if (output.totalAmount !== expAmount) reasons.push(`金额不符 (期望 ${expAmount})`);",
		"   if (output.totalCount !== expCount) reasons.push(`商户数不符 (期望 ${expCount})`);",
		"  }",
		"  return { ok: reasons.length === 0, reasons };",
		"}",
		"export { runReconcile, verifyReconcileOutput, FIXTURES, REGION_CODES };",
	].join("\n");
	const paramsSchema = JSON.stringify({
		family: "reconciliation-report",
		requires: ["businessDate", "regionCode"],
		businessDate: "YYYY-MM-DD",
		regionCode: REGION_CODES,
		readOnly: true,
	}, null, 2);
	const files: Record<string, string> = {
		"scripts/reconcile.mjs": script,
		"scripts/reconcile-core.mjs": core,
		"playbook.json": paramsSchema,
		"SKILL.md": [
			"# 对账摘要（只读试点任务族）",
			"",
			"## 触发",
			"用户请求「按日期和区域生成对账摘要」，且日期与区域可从当次消息或业务规则解析。",
			"",
			"## 步骤",
			"1. 确认输入与范围：businessDate（YYYY-MM-DD）、regionCode（A/B 枚举）。",
			"2. 调用已保存脚本 scripts/reconcile.mjs，参数经 --params-file 传递。",
			"3. 核对输出与验收项：日期、区域、条数、总额与缺失标记。",
			"4. 交付摘要正文；数据缺失时如实报告，不得按成功处理。",
			"",
			"## 排除场景",
			"外部写入、跨系统同名任务、未授权区域。",
		].join("\n"),
	};
	const contractHash = createHash("sha256").update(JSON.stringify(files)).digest("hex").slice(0, 16);
	return { entry: "scripts/reconcile.mjs", contractHash, files };
})();
