/**
 * Pilot-family recognition for the confirmed-playbook reuse path
 * (docs/design/confirmed-playbook-reinforcement.md §4.2/§4.3).
 *
 * Deliberately DETERMINISTIC and NARROW: phase 1 reuses a published flow only
 * for the reconciliation-summary family with both key params spelled out in
 * THIS instruction. Anything ambiguous (no year, unknown region, different
 * system) falls back to the ordinary execution path — a wrong reuse is worse
 * than no reuse.
 */

const PILOT_KEYWORDS = ["对账", "摘要"];

/** Explicit ISO-ish date with a year: 2026-12-10 / 2026年12月10日 / 2026.12.10. */
const YEAR_DATE_RE = /(20\d{2})[年\-/.](\d{1,2})[月\-/.](\d{1,2})日?/;

/** Authorized region enumeration (pilot fixtures cover A/B only). */
const REGION_RE = /(?:区域|地区)\s*([AB])|([AB])\s*[区县]/i;

export interface PilotParams { businessDate: string; regionCode: string }

function countMatches(text: string, re: RegExp): number {
	const g = new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g");
	return (text.match(g) ?? []).length;
}

/** Parse THIS instruction's params; null = not a deterministic pilot request
 *  (ordinary path). Calendar-strict: 2026-02-30 never reaches a stable run. */
export function parsePilotRequest(text: string): PilotParams | null {
	if (!isPilotInstruction(text)) return null;
	// P2-1 (review): 「对比 12-10 和 12-11 的对账摘要」 names two dates — a
	// single-param reuse would answer the wrong question. Any instruction with
	// more than one date or region is ambiguous for THIS pilot → ordinary path.
	if (countMatches(text, YEAR_DATE_RE) !== 1) return null;
	if (countMatches(text, REGION_RE) !== 1) return null;
	const dm = YEAR_DATE_RE.exec(text);
	if (!dm) return null;
	const y = dm[1];
	const mo = dm[2].padStart(2, "0");
	const da = dm[3].padStart(2, "0");
	const businessDate = `${y}-${mo}-${da}`;
	const month = Number(mo);
	const day = Number(da);
	const daysInMonth = new Date(Number(y), month, 0).getDate();
	if (month < 1 || month > 12 || day < 1 || day > daysInMonth) return null;
	const rm = REGION_RE.exec(text);
	if (!rm) return null;
	return { businessDate, regionCode: (rm[1] ?? rm[2]).toUpperCase() };
}

/** Structural limits shared with store/service guards (single source). */
export const PILOT_MATCH_LIMITS = { text: 8000 } as const;

/**
 * Negative guards (design §4.2 排除场景, review hardening): the keywords can
 * equally appear in NEGATED, PLANNING, EXTERNAL-WRITE or CROSS-SYSTEM wordings
 * — reusing the stable flow for those would answer a question nobody asked (or
 * do something unrequested). Any hit → ordinary path.
 */
const REJECT_MARKERS = [
	// negation / meta-planning: 「不需要生成对账摘要」「计划以后…」「方案里…」
	"不需要", "不用", "不要", "无需", "不必", "禁止", "别生成", "只是计划", "计划中", "方案", "待办", "备忘",
	// external write verbs beyond a read-only summary (SKILL.md 排除场景)
	"写入", "导出到", "发送到", "上传到", "提交到", "同步到", "推送到",
	// cross-system ambiguity
	"另一个系统", "其它系统", "其他系统", "别的系统", "跨系统",
];

/** True when the text belongs to the pilot family (result-id minting gate). */
export function isPilotInstruction(text: string): boolean {
	if (!PILOT_KEYWORDS.every((k) => text.includes(k))) return false;
	return !REJECT_MARKERS.some((mk) => text.includes(mk));
}
