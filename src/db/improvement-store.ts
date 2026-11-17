/**
 * 持续改进账本（improvement ledger）——持久化的问题/运行/候选/回执存储。
 *
 * 设计边界（与已批准方案 docs/design/rsi-continuous-improvement.md 对齐）：
 *
 *  - **账本是记录，不是协调器。** 它不决定何时生成候选、何时晋升；它只
 *    保证「写下来的东西自洽、可审计、且授权判定无法被宽松解释」。
 *  - **进程退出 ≠ 业务通过。** finishRun() 记录的 outcome 只描述进程；
 *    business_outcome 默认 'unknown'，只有携带证据与契约哈希的
 *    setBusinessOutcome() 才能给出 passed/failed 裁决。exit 0 永远不会
 *    自己变成业务成功。
 *  - **回执 insert-only。** 评测回执一旦写入不可更新（没有任何 UPDATE
 *    路径）；陈旧回执仍然可查询，但授权判定按精确哈希绑定，过期回执
 *    自然通不过授权，无需删除。
 *  - **授权是纯读判定。** authorizeCandidate() 不写任何状态、不接受
 *    「工具自述的通过」；它只是把候选行、回执行与调用方声明的绑定字段
 *    （含纪元 generation）做三方精确比对。账本是受信内部 API——它不
 *    防御同 profile 内绕过 API 的直写 DB（本地管理员本来就能改库），
 *    产品安全边界在 parent 的权限层，不在这里。
 *  - **作用域隔离。** 每个账本实例绑定一个 profile 的库（profile 隐含），
 *    问题按 (key, family, conversation, owner) 唯一；不存在跨 scope 合并。
 *  - **有界。** 所有字符串字段、数组长度、JSON 体积、列表条数、单问题
 *    审计条数都有上限，超限直接拒绝（而不是悄悄截断后留下看起来完整
 *    实际被啃掉的记录）。只存引用与脱敏摘要，不存源码/密钥/正文。
 *
 * 表结构由导出的 initializeImprovementSchema(db) 创建（IF NOT EXISTS，
 * 可重复调用）；构造函数自建，parent 的 sqlite 迁移也会再调一次——两者
 * 幂等兼容。驱动兼容 better-sqlite3（生产）与 node:sqlite（测试 fixture），
 * 只依赖 prepare/exec 两个方法；语句全部参数化，字符串永不拼进 SQL。
 */
import { randomUUID } from "node:crypto";
import type { DB } from "./sqlite.js";
import {
	ISSUE_STATES,
	IMPROVEMENT_DIMENSIONS,
	IMPROVEMENT_TARGET_KINDS,
	TERMINAL_ISSUE_STATES,
} from "../engine/improvement/types.js";
import type {
	AuthorizationRequest,
	CandidateInput,
	CandidateRow,
	IssueEventRow,
	IssueObservation,
	IssueRow,
	IssueState,
	IssueTransition,
	RunBusinessOutcome,
	RunBusinessRecord,
	RunFinishRecord,
	RunProcessOutcome,
	RunProcessStatus,
	RunRow,
	RunStartRecord,
	EvaluationMetrics,
	EvaluationReceiptRow,
	EvaluationRecord,
	Scope,
} from "../engine/improvement/types.js";

export interface ImprovementStoreOptions {
	/** 可注入时钟（测试/回放）；缺省 Date.now。 */
	now?: () => number;
}

/** 字段级上限。超限一律拒绝（throw ImprovementStoreError）。 */
export const IMPROVEMENT_LIMITS = {
	/** run/issue/candidate id 及进程会话 id 等。 */
	id: 128,
	/** issue 去重键（聚类器生成的稳定签名）。 */
	key: 200,
	title: 300,
	/** issue 摘要与 transition 理由：脱敏后仍可能较长，但必须有界。 */
	summary: 2000,
	reason: 500,
	/** scope 家族名 / conversationId / ownerId。 */
	scopeField: 128,
	/** 单条证据/哈希引用与单个字段值。 */
	ref: 200,
	hash: 200,
	artifactRef: 512,
	scriptPath: 1024,
	/** run.status / issue dimension 等 short enums 由集合校验，长度兜底。 */
	shortEnum: 32,
	maxEvidenceRefs: 20,
	maxRunEvidenceRefs: 20,
	/** metrics：键数 / 键名 / 字符串值 / 序列化总体积。 */
	maxMetricKeys: 32,
	metricKey: 64,
	metricStringValue: 200,
	maxMetricsJson: 4096,
	/** 列表读取的默认与最大条数。 */
	defaultListLimit: 50,
	maxListLimit: 200,
	/** 单个问题保留的审计事件条数（超过删最旧）。 */
	maxIssueEvents: 200,
	maxRowsPerTable: 10000,
} as const;

/** 状态机唯一真相：只有这里声明过的边可以走。 */
export const ISSUE_TRANSITIONS: Readonly<Record<IssueState, readonly IssueState[]>> = {
	observed: ["diagnosed", "cancelled"],
	diagnosed: ["candidate", "cancelled", "observed"],
	candidate: ["evaluating", "cancelled", "observed"],
	evaluating: ["eligible", "rejected", "quarantined", "cancelled", "observed"],
	eligible: ["trial", "cancelled"],
	trial: ["promoted", "quarantined", "rolled-back", "cancelled"],
	// 晋升后仍可补救性回滚（回滚的是改动本身，不是历史）。
	promoted: ["rolled-back"],
	"rolled-back": [],
	rejected: [],
	quarantined: [],
	cancelled: [],
};

/** 账本校验/完整性错误。与「授权判定不通过」（返回 false）严格区分。 */
export class ImprovementStoreError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ImprovementStoreError";
	}
}

/** 单条写语句的结果（better-sqlite3 与 node:sqlite 的形状公约数）。 */
interface StatementResult {
	changes?: number | bigint;
	lastInsertRowid?: number | bigint;
}

/** 原始数据库行：列名 → 值（解析成领域行的边界就在各 rowFromDb）。 */
interface RawRow {
	[column: string]: unknown;
}

/** prepare() 返回语句的最小公约数：两驱动都只用到 run/get/all。 */
type StatementLike = {
	run(...params: unknown[]): StatementResult;
	get(...params: unknown[]): RawRow | undefined;
	all(...params: unknown[]): RawRow[];
};

/** 创建（或升级）账本表。幂等；parent 的 sqlite 迁移与构造函数都可调用。 */
export function initializeImprovementSchema(db: DB): void {
	db.exec(`
		CREATE TABLE IF NOT EXISTS improvement_issues (
			id              TEXT PRIMARY KEY,
			key             TEXT NOT NULL,
			family          TEXT NOT NULL,
			conversation_id TEXT,
			owner_id        TEXT,
			title           TEXT NOT NULL,
			dimension       TEXT NOT NULL,
			target_kind     TEXT NOT NULL,
			status          TEXT NOT NULL DEFAULT 'observed',
			evidence_refs   TEXT NOT NULL DEFAULT '[]',
			summary         TEXT NOT NULL,
			repeat_count    INTEGER NOT NULL DEFAULT 1,
			first_seen_at   INTEGER NOT NULL,
			last_seen_at    INTEGER NOT NULL,
			updated_at      INTEGER NOT NULL
		);
		-- 同一 (key, family, conversation, owner) 只允许一行：重复出现是
		-- repeat_count+1，而不是第二行。NULL 用 COALESCE 归一，保证
		-- profile 级（NULL）与显式 conversation 作用域不会互相吞并。
		CREATE UNIQUE INDEX IF NOT EXISTS idx_improvement_issues_scope
			ON improvement_issues(key, family, COALESCE(conversation_id, ''), COALESCE(owner_id, ''));
		CREATE INDEX IF NOT EXISTS idx_improvement_issues_status
			ON improvement_issues(status, updated_at);

		CREATE TABLE IF NOT EXISTS improvement_issue_events (
			seq       INTEGER PRIMARY KEY AUTOINCREMENT,
			issue_id  TEXT NOT NULL,
			from_state TEXT,
			to_state  TEXT NOT NULL,
			reason    TEXT NOT NULL,
			at        INTEGER NOT NULL
		);
		CREATE INDEX IF NOT EXISTS idx_improvement_issue_events_issue
			ON improvement_issue_events(issue_id, seq);

		CREATE TABLE IF NOT EXISTS improvement_runs (
			run_id                  TEXT PRIMARY KEY,
			process_session_id      TEXT NOT NULL,
			conversation_id         TEXT NOT NULL,
			script_path             TEXT,
			version_id              TEXT,
			task_id                 TEXT,
			started_at              INTEGER NOT NULL,
			background              INTEGER NOT NULL DEFAULT 0,
			ended_at                INTEGER,
			duration_ms             INTEGER,
			status                  TEXT,
			code                    INTEGER,
			outcome                 TEXT NOT NULL DEFAULT 'unknown',
			-- 业务校验与进程退出是两条独立维度；exit 0 不改这里的值。
			business_outcome        TEXT NOT NULL DEFAULT 'unknown',
			business_evidence_refs  TEXT NOT NULL DEFAULT '[]',
			business_contract_hash  TEXT,
			business_decided_at     INTEGER
		);
		CREATE INDEX IF NOT EXISTS idx_improvement_runs_conv
			ON improvement_runs(conversation_id, started_at);
		CREATE INDEX IF NOT EXISTS idx_improvement_runs_open
			ON improvement_runs(ended_at);

		CREATE TABLE IF NOT EXISTS improvement_candidates (
			id               TEXT PRIMARY KEY,
			issue_id         TEXT NOT NULL,
			baseline_hash    TEXT NOT NULL,
			candidate_hash   TEXT NOT NULL,
			contract_hash    TEXT NOT NULL,
			environment_hash TEXT NOT NULL,
			artifact_ref     TEXT NOT NULL,
			generation       INTEGER NOT NULL,
			created_at       INTEGER NOT NULL
		);
		CREATE INDEX IF NOT EXISTS idx_improvement_candidates_issue
			ON improvement_candidates(issue_id, created_at);

		CREATE TABLE IF NOT EXISTS improvement_evaluations (
			id               TEXT PRIMARY KEY,
			candidate_id     TEXT NOT NULL,
			baseline_hash    TEXT NOT NULL,
			candidate_hash   TEXT NOT NULL,
			contract_hash    TEXT NOT NULL,
			environment_hash TEXT NOT NULL,
			passed           INTEGER NOT NULL,
			critical_failures INTEGER NOT NULL DEFAULT 0,
			evidence_refs    TEXT NOT NULL DEFAULT '[]',
			metrics          TEXT NOT NULL DEFAULT '{}',
			created_at       INTEGER NOT NULL
		);
		CREATE INDEX IF NOT EXISTS idx_improvement_evaluations_candidate
			ON improvement_evaluations(candidate_id, created_at);
	`);
	for (const table of ["improvement_issues", "improvement_runs", "improvement_candidates", "improvement_evaluations"]) {
		db.exec(`CREATE TRIGGER IF NOT EXISTS ${table}_capacity BEFORE INSERT ON ${table}
			WHEN (SELECT COUNT(*) FROM ${table}) >= ${IMPROVEMENT_LIMITS.maxRowsPerTable}
			BEGIN SELECT RAISE(ABORT, 'improvement ledger capacity reached'); END;`);
	}

}

/* ── 校验辅助（全部 throw ImprovementStoreError） ───────────────────────── */

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function boundedText(value: unknown, field: string, max: number, required: true): string;
function boundedText(value: unknown, field: string, max: number, required: false): string | undefined;
function boundedText(value: unknown, field: string, max: number, required: boolean): string | undefined {
	if (value === undefined || value === null || value === "" || (typeof value === "string" && !value.trim())) {
		if (required) throw new ImprovementStoreError(`${field} 必填`);
		return undefined;
	}
	if (typeof value !== "string") throw new ImprovementStoreError(`${field} 必须是字符串`);
	if (value.length > max) throw new ImprovementStoreError(`${field} 超长（>${max} 字符）`);
	return value;
}

function boundedInt(value: unknown, field: string, min: number): number {
	if (typeof value !== "number" || !Number.isFinite(value) || !Number.isSafeInteger(value)) {
		throw new ImprovementStoreError(`${field} 必须是整数`);
	}
	if (value < min) throw new ImprovementStoreError(`${field} 不能小于 ${min}`);
	return value;
}

function oneOf<T extends string>(value: unknown, field: string, allowed: readonly T[]): T {
	if (typeof value !== "string" || value.length > IMPROVEMENT_LIMITS.shortEnum) {
		throw new ImprovementStoreError(`${field} 必须是受限字符串`);
	}
	if (!(allowed as readonly string[]).includes(value)) {
		throw new ImprovementStoreError(`${field} 非法值：${value.slice(0, IMPROVEMENT_LIMITS.shortEnum)}`);
	}
	return value as T;
}

/** 证据引用数组：只存引用，数组有界、元素非空字符串、去重保序。 */
function boundedRefs(value: unknown, field: string, maxRefs: number, required: boolean): string[] {
	if (value === undefined || value === null) {
		if (required) throw new ImprovementStoreError(`${field} 必填`);
		return [];
	}
	if (!Array.isArray(value)) throw new ImprovementStoreError(`${field} 必须是字符串数组`);
	if (value.length > maxRefs) throw new ImprovementStoreError(`${field} 数量超限（>${maxRefs}）`);
	const out: string[] = [];
	for (const item of value) {
		const ref = boundedText(item, `${field}[]`, IMPROVEMENT_LIMITS.ref, true);
		if (!out.includes(ref)) out.push(ref);
	}
	if (required && out.length === 0) {
		throw new ImprovementStoreError(`${field} 不能为空（必须有至少一条证据引用）`);
	}
	return out;
}

/** 有界扁平指标记录：禁止嵌套，字符串值有界，总体积有界。 */
function boundedMetrics(value: unknown): EvaluationMetrics {
	if (value === undefined || value === null) return {};
	if (!isRecord(value)) throw new ImprovementStoreError("metrics 必须是扁平键值对象");
	const keys = Object.keys(value);
	if (keys.length > IMPROVEMENT_LIMITS.maxMetricKeys) {
		throw new ImprovementStoreError(`metrics 键数超限（>${IMPROVEMENT_LIMITS.maxMetricKeys}）`);
	}
	const out: EvaluationMetrics = Object.create(null);
	for (const key of keys) {
		if (key.length > IMPROVEMENT_LIMITS.metricKey) throw new ImprovementStoreError("metrics 键名超长");
		const raw = value[key];
		if (typeof raw === "number") {
			if (!Number.isFinite(raw)) throw new ImprovementStoreError(`metrics[${key}] 必须是有限数值`);
			out[key] = raw;
		} else if (typeof raw === "boolean") {
			out[key] = raw;
		} else if (typeof raw === "string") {
			if (raw.length > IMPROVEMENT_LIMITS.metricStringValue) {
				throw new ImprovementStoreError(`metrics[${key}] 字符串值超长`);
			}
			out[key] = raw;
		} else {
			throw new ImprovementStoreError(`metrics[${key}] 只允许 number/boolean/有界 string`);
		}
	}
	const json = JSON.stringify(out);
	if (json.length > IMPROVEMENT_LIMITS.maxMetricsJson) {
		throw new ImprovementStoreError(`metrics 序列化体积超限（>${IMPROVEMENT_LIMITS.maxMetricsJson}）`);
	}
	return out;
}

function normalizeScope(value: unknown): Scope {
	if (!isRecord(value)) throw new ImprovementStoreError("scope 必须是对象");
	const family = boundedText(value.family, "scope.family", IMPROVEMENT_LIMITS.scopeField, true);
	if (!family) throw new ImprovementStoreError("scope.family 必填");
	for (const field of ["conversationId", "ownerId"] as const) {
		if (value[field] !== undefined) boundedText(value[field], `scope.${field}`, IMPROVEMENT_LIMITS.scopeField, true);
	}
	const conversationId = boundedText(value.conversationId, "scope.conversationId", IMPROVEMENT_LIMITS.scopeField, false) || undefined;
	const ownerId = boundedText(value.ownerId, "scope.ownerId", IMPROVEMENT_LIMITS.scopeField, false) || undefined;
	return { family, conversationId, ownerId };
}

/** JSON 解析守卫：坏行（手工改库/半截写）降级为空值，读取永不崩溃。 */
function parseJsonArray(text: unknown): string[] {
	if (typeof text !== "string" || text.length > 8192) return [];
	try { return boundedRefs(JSON.parse(text), "stored refs", IMPROVEMENT_LIMITS.maxEvidenceRefs, false); }
	catch { return []; }
}

function listLimit(value?: number): number {
	if (value === undefined) return IMPROVEMENT_LIMITS.defaultListLimit;
	return Math.min(boundedInt(value, "limit", 1), IMPROVEMENT_LIMITS.maxListLimit);
}

function parseJsonObject(text: unknown): EvaluationMetrics {
	if (typeof text !== "string" || text.length > IMPROVEMENT_LIMITS.maxMetricsJson) return {};
	try {
		const parsed: unknown = JSON.parse(text);
		if (!isRecord(parsed)) return {};
		const out: EvaluationMetrics = Object.create(null);
		for (const [k, v] of Object.entries(parsed)) {
			if (typeof v === "number" || typeof v === "boolean" || typeof v === "string") out[k] = v;
		}
		return out;
	} catch {
		return {};
	}
}

/* ── 行映射 ─────────────────────────────────────────────────────────────── */

function issueRowFromDb(raw: RawRow): IssueRow {
	return {
		id: String(raw.id),
		key: String(raw.key),
		family: String(raw.family),
		conversation_id: raw.conversation_id == null ? null : String(raw.conversation_id),
		owner_id: raw.owner_id == null ? null : String(raw.owner_id),
		title: String(raw.title),
		dimension: raw.dimension as IssueRow["dimension"],
		target_kind: raw.target_kind as IssueRow["target_kind"],
		status: raw.status as IssueRow["status"],
		evidence_refs: parseJsonArray(raw.evidence_refs),
		summary: String(raw.summary),
		repeat_count: Number(raw.repeat_count ?? 0),
		first_seen_at: Number(raw.first_seen_at ?? 0),
		last_seen_at: Number(raw.last_seen_at ?? 0),
		updated_at: Number(raw.updated_at ?? 0),
	};
}

function runRowFromDb(raw: RawRow): RunRow {
	return {
		run_id: String(raw.run_id),
		process_session_id: String(raw.process_session_id),
		conversation_id: String(raw.conversation_id),
		script_path: raw.script_path == null ? null : String(raw.script_path),
		version_id: raw.version_id == null ? null : String(raw.version_id),
		task_id: raw.task_id == null ? null : String(raw.task_id),
		started_at: Number(raw.started_at ?? 0),
		background: Number(raw.background ?? 0),
		ended_at: raw.ended_at == null ? null : Number(raw.ended_at),
		duration_ms: raw.duration_ms == null ? null : Number(raw.duration_ms),
		status: raw.status == null ? null : (String(raw.status) as RunProcessStatus),
		code: raw.code == null ? null : Number(raw.code),
		outcome: String(raw.outcome ?? "unknown") as RunProcessOutcome,
		business_outcome: String(raw.business_outcome ?? "unknown") as RunBusinessOutcome,
		business_evidence_refs: parseJsonArray(raw.business_evidence_refs),
		business_contract_hash: raw.business_contract_hash == null ? null : String(raw.business_contract_hash),
		business_decided_at: raw.business_decided_at == null ? null : Number(raw.business_decided_at),
	};
}

function candidateRowFromDb(raw: RawRow): CandidateRow {
	return {
		id: String(raw.id),
		issue_id: String(raw.issue_id),
		baseline_hash: String(raw.baseline_hash),
		candidate_hash: String(raw.candidate_hash),
		contract_hash: String(raw.contract_hash),
		environment_hash: String(raw.environment_hash),
		artifact_ref: String(raw.artifact_ref),
		generation: Number(raw.generation ?? 0),
		created_at: Number(raw.created_at ?? 0),
	};
}

function evaluationRowFromDb(raw: RawRow): EvaluationReceiptRow {
	return {
		id: String(raw.id),
		candidate_id: String(raw.candidate_id),
		baseline_hash: String(raw.baseline_hash),
		candidate_hash: String(raw.candidate_hash),
		contract_hash: String(raw.contract_hash),
		environment_hash: String(raw.environment_hash),
		passed: Number(raw.passed ?? 0),
		critical_failures: Number(raw.critical_failures ?? 0),
		evidence_refs: parseJsonArray(raw.evidence_refs),
		metrics: parseJsonObject(raw.metrics),
		created_at: Number(raw.created_at ?? 0),
	};
}

/* ── 存储 ───────────────────────────────────────────────────────────────── */

export class ImprovementStore {
	private readonly now: () => number;
	private readonly statements = new Map<string, StatementLike>();

	constructor(private readonly db: DB, options?: ImprovementStoreOptions) {
		this.now = options?.now ?? Date.now;
		initializeImprovementSchema(db);
	}

	private stmt(sql: string): StatementLike {
		let prepared = this.statements.get(sql);
		if (!prepared) {
			// SAFETY: better-sqlite3 与 node:sqlite 的语句对象在 run/get/all
			// 三个方法上运行时形状一致（tests/fixtures 证明）；类型层没有公约
			// 接口，因此在驱动边界上做一次显式收窄，之后的调用不再断言。
			const driverStatement = this.db.prepare(sql) as unknown as StatementLike;
			prepared = driverStatement;
			this.statements.set(sql, prepared);
		}
		return prepared;
	}

	/** Nest safely inside atomic version selection and receipt transactions. */
	private tx<T>(fn: () => T): T {
		const point = `ledger_${randomUUID().replaceAll("-", "")}`;
		this.db.exec(`SAVEPOINT ${point}`);
		try {
			const result = fn();
			this.db.exec(`RELEASE SAVEPOINT ${point}`);
			return result;
		} catch (error) {
			try {
				this.db.exec(`ROLLBACK TO SAVEPOINT ${point}`);
				this.db.exec(`RELEASE SAVEPOINT ${point}`);
			} catch {
				/* 事务已不存在——保底不遮蔽原始错误 */
			}
			throw error;
		}
	}

	private changes(result: StatementResult): number {
		return Number(result.changes ?? 0);
	}

	private insertEvent(issueId: string, fromState: IssueState | null, toState: IssueState, reason: string, at: number): void {
		this.stmt(
			"INSERT INTO improvement_issue_events (issue_id, from_state, to_state, reason, at) VALUES (?, ?, ?, ?, ?)",
		).run(issueId, fromState, toState, reason, at);
		// 单问题审计条数封顶：重复观察类高频写入不允许无限增长账本。
		this.stmt(
			`DELETE FROM improvement_issue_events WHERE issue_id = ? AND seq NOT IN (
				SELECT seq FROM improvement_issue_events WHERE issue_id = ? ORDER BY seq DESC LIMIT ?
			)`,
		).run(issueId, issueId, IMPROVEMENT_LIMITS.maxIssueEvents);
	}

	/* ── 问题 ────────────────────────────────────────────────────────────── */

	/**
	 * 记录一次问题观察。同 scope 内相同 key → repeat_count+1 并刷新
	 * last_seen_at；不同 scope（family/conversation/owner 任一不同）→
	 * 独立新行，永不合并。返回的是写入后的完整行。
	 */
	observe(input: IssueObservation): IssueRow {
		if (!isRecord(input)) throw new ImprovementStoreError("observe 输入必须是对象");
		const key = boundedText(input.key, "key", IMPROVEMENT_LIMITS.key, true) as string;
		const title = boundedText(input.title, "title", IMPROVEMENT_LIMITS.title, true) as string;
		const dimension = oneOf(input.dimension, "dimension", IMPROVEMENT_DIMENSIONS);
		const targetKind = oneOf(input.targetKind, "targetKind", IMPROVEMENT_TARGET_KINDS);
		const scope = normalizeScope(input.scope);
		const evidenceRefs = boundedRefs(input.evidenceRefs, "evidenceRefs", IMPROVEMENT_LIMITS.maxEvidenceRefs, true);
		const summary = boundedText(input.summary, "summary", IMPROVEMENT_LIMITS.summary, true) as string;
		const now = this.now();

		return this.tx(() => {
			const existing = this.stmt(
				`SELECT * FROM improvement_issues
				 WHERE key = ? AND family = ?
				   AND COALESCE(conversation_id, '') = COALESCE(?, '')
				   AND COALESCE(owner_id, '') = COALESCE(?, '')`,
			).get(key, scope.family, scope.conversationId ?? null, scope.ownerId ?? null);

			if (existing) {
				const id = String(existing.id);
				this.stmt(
					`UPDATE improvement_issues
					 SET repeat_count = repeat_count + 1, last_seen_at = ?, updated_at = ?,
					     evidence_refs = ?
					 WHERE id = ?`,
				).run(now, now, JSON.stringify(this.mergeRefs(parseJsonArray(existing.evidence_refs), evidenceRefs)), id);
				this.insertEvent(id, existing.status as IssueState, existing.status as IssueState, `repeat #${Number(existing.repeat_count ?? 0) + 1}`, now);
				return this.get(id) as IssueRow;
			}

			const row: IssueRow = {
				id: randomUUID(),
				key,
				family: scope.family,
				conversation_id: scope.conversationId ?? null,
				owner_id: scope.ownerId ?? null,
				title,
				dimension,
				target_kind: targetKind,
				status: "observed",
				evidence_refs: evidenceRefs,
				summary,
				repeat_count: 1,
				first_seen_at: now,
				last_seen_at: now,
				updated_at: now,
			};
			this.stmt(
				`INSERT INTO improvement_issues
					(id, key, family, conversation_id, owner_id, title, dimension, target_kind, status, evidence_refs, summary, repeat_count, first_seen_at, last_seen_at, updated_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			).run(
				row.id, row.key, row.family, row.conversation_id, row.owner_id, row.title,
				row.dimension, row.target_kind, row.status, JSON.stringify(row.evidence_refs),
				row.summary, row.repeat_count, row.first_seen_at, row.last_seen_at, row.updated_at,
			);
			this.insertEvent(row.id, null, "observed", "first observed", now);
			return row;
		});
	}

	/** 合并旧引用与新引用（保序去重，封顶 maxEvidenceRefs）。 */
	private mergeRefs(oldRefs: string[], newRefs: string[]): string[] {
		const merged = [...oldRefs];
		for (const ref of newRefs) if (!merged.includes(ref)) merged.push(ref);
		return merged.slice(-IMPROVEMENT_LIMITS.maxEvidenceRefs);
	}

	get(id: string): IssueRow | undefined {
		if (typeof id !== "string" || id.length === 0 || id.length > IMPROVEMENT_LIMITS.id) return undefined;
		const raw = this.stmt("SELECT * FROM improvement_issues WHERE id = ?").get(id);
		return raw ? issueRowFromDb(raw) : undefined;
	}

	/** 有界列表：updated_at 倒序。state/scope 提供即精确过滤。 */
	list(opts?: { limit?: number; state?: IssueState; scope?: Scope }): IssueRow[] {
		const limit = listLimit(opts?.limit);
		const conditions: string[] = [];
		const args: unknown[] = [];
		if (opts?.state !== undefined) {
			conditions.push("status = ?");
			args.push(oneOf(opts.state, "state", ISSUE_STATES));
		}
		if (opts?.scope !== undefined) {
			const scope = normalizeScope(opts.scope);
			conditions.push("family = ?");
			args.push(scope.family);
			conditions.push("COALESCE(conversation_id, '') = ?", "COALESCE(owner_id, '') = ?");
			args.push(scope.conversationId ?? "", scope.ownerId ?? "");
		}
		const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
		const rows = this.stmt(
			`SELECT * FROM improvement_issues ${where} ORDER BY updated_at DESC, id DESC LIMIT ?`,
		).all(...args, limit);
		return rows.map(issueRowFromDb);
	}

	/**
	 * CAS 状态流转：from 必须等于当前状态，且 from→to 必须是已声明边。
	 * 任何不满足都不产生行变更、不产生审计事件，返回 false。成功则原子
	 * 写入新状态并追加审计（事务内）。
	 */
	transition(id: string, input: IssueTransition): boolean {
		if (typeof id !== "string" || id.length === 0 || id.length > IMPROVEMENT_LIMITS.id) return false;
		if (!isRecord(input)) throw new ImprovementStoreError("transition 输入必须是对象");
		const from = oneOf(input.from, "from", ISSUE_STATES);
		const to = oneOf(input.to, "to", ISSUE_STATES);
		const reason = boundedText(input.reason, "reason", IMPROVEMENT_LIMITS.reason, true) as string;
		const allowed = ISSUE_TRANSITIONS[from];
		if (!allowed || !(allowed as readonly string[]).includes(to)) return false;

		return this.tx(() => {
			const result = this.stmt(
				"UPDATE improvement_issues SET status = ?, updated_at = ? WHERE id = ? AND status = ?",
			).run(to, this.now(), id, from);
			if (this.changes(result) === 0) return false;
			this.insertEvent(id, from, to, reason, this.now());
			return true;
		});
	}

	/** 有界审计：单问题最多保留 maxIssueEvents 条，返回最新在前。 */
	events(id: string): IssueEventRow[] {
		if (typeof id !== "string" || id.length === 0 || id.length > IMPROVEMENT_LIMITS.id) return [];
		const rows = this.stmt(
			"SELECT seq, issue_id, from_state, to_state, reason, at FROM improvement_issue_events WHERE issue_id = ? ORDER BY seq DESC LIMIT ?",
		).all(id, IMPROVEMENT_LIMITS.maxIssueEvents);
		return rows.map((raw) => ({
			seq: Number(raw.seq ?? 0),
			issue_id: String(raw.issue_id),
			from_state: raw.from_state == null ? null : (String(raw.from_state) as IssueState),
			to_state: String(raw.to_state) as IssueState,
			reason: String(raw.reason),
			at: Number(raw.at ?? 0),
		}));
	}

	/* ── 运行 ────────────────────────────────────────────────────────────── */

	/**
	 * 记录进程启动。同一 runId 重复上报且载荷一致 → 幂等返回既有行；
	 * 载荷冲突 → 抛错（run 身份完整性被破坏，调用方有 bug）。
	 */
	startRun(input: RunStartRecord): RunRow {
		return this.tx(() => this.startRunInTransaction(input));
	}

	private startRunInTransaction(input: RunStartRecord): RunRow {
		if (!isRecord(input)) throw new ImprovementStoreError("startRun 输入必须是对象");
		const runId = boundedText(input.runId, "runId", IMPROVEMENT_LIMITS.id, true) as string;
		const processSessionId = boundedText(input.processSessionId, "processSessionId", IMPROVEMENT_LIMITS.id, true) as string;
		const conversationId = boundedText(input.conversationId, "conversationId", IMPROVEMENT_LIMITS.id, true) as string;
		const scriptPath = boundedText(input.scriptPath, "scriptPath", IMPROVEMENT_LIMITS.scriptPath, false) ?? null;
		const versionId = boundedText(input.versionId, "versionId", IMPROVEMENT_LIMITS.id, false) ?? null;
		const taskId = boundedText(input.taskId, "taskId", IMPROVEMENT_LIMITS.id, false) ?? null;
		const startedAt = boundedInt(input.startedAt, "startedAt", 0);
		if (typeof input.background !== "boolean") throw new ImprovementStoreError("background must be boolean");
		const background = input.background;

		const existing = this.getRun(runId);
		if (existing) {
			const identical =
				existing.process_session_id === processSessionId &&
				existing.conversation_id === conversationId &&
				existing.script_path === scriptPath &&
				existing.version_id === versionId &&
				existing.task_id === taskId &&
				existing.started_at === startedAt &&
				existing.background === (background ? 1 : 0);
			if (!identical) throw new ImprovementStoreError(`startRun runId 冲突：${runId} 已以不同载荷存在`);
			return existing;
		}

		this.stmt(
			`INSERT INTO improvement_runs
				(run_id, process_session_id, conversation_id, script_path, version_id, task_id,
				 started_at, background, ended_at, duration_ms, status, code, outcome,
				 business_outcome, business_evidence_refs, business_contract_hash, business_decided_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, 'unknown', 'unknown', '[]', NULL, NULL)`,
		).run(runId, processSessionId, conversationId, scriptPath, versionId, taskId, startedAt, background ? 1 : 0);
		return this.getRun(runId) as RunRow;
	}

	/**
	 * 记录进程终局。幂等：首个终局生效，后续重复调用原样返回既有行
	 * （晚到的重复终局不得覆盖第一次记录——这正是「进程生命周期只有一次
	 * 终局」语义的落地）。runId 不存在 → 抛错。
	 */
	finishRun(input: RunFinishRecord): RunRow {
		if (!isRecord(input)) throw new ImprovementStoreError("finishRun 输入必须是对象");
		const runId = boundedText(input.runId, "runId", IMPROVEMENT_LIMITS.id, true) as string;
		const existing = this.getRun(runId);
		if (!existing) throw new ImprovementStoreError(`finishRun：run 不存在（${runId}）——必须先 startRun`);
		if (existing.ended_at !== null) return existing;

		const endedAt = boundedInt(input.endedAt, "endedAt", 0);
		if (endedAt < existing.started_at) throw new ImprovementStoreError("finishRun：endedAt 早于 startedAt");
		const durationMs = boundedInt(input.durationMs, "durationMs", 0);
		const status = oneOf<RunProcessStatus>(input.status, "status", ["running", "exited", "failed", "timed_out", "killed"]);
		const code = input.code === null || input.code === undefined
			? null
			: boundedInt(input.code, "code", Number.MIN_SAFE_INTEGER);
		const outcome = oneOf<RunProcessOutcome>(input.outcome, "outcome", [
			"succeeded", "failed", "cancelled", "not-started", "unknown",
		]);

		if (status === "running" || (outcome === "succeeded" && (status !== "exited" || code !== 0)) ||
			(outcome === "not-started" && status !== "failed") ||
			(outcome === "cancelled" && status !== "killed") ||
			(status === "timed_out" && outcome !== "failed") ||
			(status === "failed" && outcome !== "not-started") ||
			(status === "exited" && code === 0 && outcome !== "succeeded") ||
			(status === "exited" && code !== null && code !== 0 && outcome !== "failed")) {
			throw new ImprovementStoreError("inconsistent process terminal outcome");
		}
		// CAS on ended_at IS NULL：并发双终局只有一个写入成功。
		this.stmt(
			`UPDATE improvement_runs
			 SET ended_at = ?, duration_ms = ?, status = ?, code = ?, outcome = ?
			 WHERE run_id = ? AND ended_at IS NULL`,
		).run(endedAt, durationMs, status, code, outcome, runId);
		return this.getRun(runId) as RunRow;
	}

	getRun(runId: string): RunRow | undefined {
		if (typeof runId !== "string" || runId.length === 0 || runId.length > IMPROVEMENT_LIMITS.id) return undefined;
		const raw = this.stmt("SELECT * FROM improvement_runs WHERE run_id = ?").get(runId);
		return raw ? runRowFromDb(raw) : undefined;
	}

	/** 有界列表：started_at 倒序；conversationId 提供即精确过滤。 */
	listRuns(opts?: { limit?: number; conversationId?: string }): RunRow[] {
		const limit = listLimit(opts?.limit);
		const conditions: string[] = [];
		const args: unknown[] = [];
		if (opts?.conversationId !== undefined) {
			const conversationId = boundedText(opts.conversationId, "conversationId", IMPROVEMENT_LIMITS.id, true) as string;
			conditions.push("conversation_id = ?");
			args.push(conversationId);
		}
		const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
		const rows = this.stmt(
			`SELECT * FROM improvement_runs ${where} ORDER BY started_at DESC, run_id DESC LIMIT ?`,
		).all(...args, limit);
		return rows.map(runRowFromDb);
	}

	/**
	 * 写业务裁决。与进程退出互相独立：
	 *  - passed/failed（definitive）：进程必须已终局；必须携带至少一条证据
	 *    引用与契约哈希，否则拒绝——没有证据的「通过」不是裁决是愿望。
	 *  - unknown：显式撤回裁决（对账修正用），清空证据与契约哈希。
	 * 允许后续修正性覆写（每次覆写同样全量校验并刷新 decided_at）；runId
	 * 不存在 → 抛错。
	 */
	setBusinessOutcome(runId: string, input: Omit<RunBusinessRecord, "runId">): RunRow {
		if (!isRecord(input)) throw new ImprovementStoreError("setBusinessOutcome 输入必须是对象");
		boundedText(runId, "runId", IMPROVEMENT_LIMITS.id, true);
		const existing = this.getRun(runId);
		if (!existing) throw new ImprovementStoreError(`setBusinessOutcome：run 不存在（${runId}）`);
		const outcome = oneOf<RunBusinessOutcome>(input.outcome, "outcome", ["passed", "failed", "unknown"]);
		const now = this.now();

		if (outcome === "unknown") {
			this.stmt(
				`UPDATE improvement_runs
				 SET business_outcome = 'unknown', business_evidence_refs = '[]',
				     business_contract_hash = NULL, business_decided_at = ?
				 WHERE run_id = ?`,
			).run(now, runId);
			return this.getRun(runId) as RunRow;
		}

		if (existing.ended_at === null) {
			throw new ImprovementStoreError("setBusinessOutcome：进程尚未终局，不能写业务裁决（exit 码不是业务结论）");
		}
		const evidenceRefs = boundedRefs(input.evidenceRefs, "evidenceRefs", IMPROVEMENT_LIMITS.maxRunEvidenceRefs, true);
		const contractHash = boundedText(input.contractHash, "contractHash", IMPROVEMENT_LIMITS.hash, true) as string;
		this.stmt(
			`UPDATE improvement_runs
			 SET business_outcome = ?, business_evidence_refs = ?, business_contract_hash = ?, business_decided_at = ?
			 WHERE run_id = ?`,
		).run(outcome, JSON.stringify(evidenceRefs), contractHash, now, runId);
		return this.getRun(runId) as RunRow;
	}

	/* ── 候选与评测回执 ─────────────────────────────────────────────────── */

	/** 冻结候选元数据（四哈希 + 纪元）。issue 必须存在且未被取消/隔离。 */
	createCandidate(input: CandidateInput): string {
		return this.tx(() => this.createCandidateInTransaction(input));
	}

	private createCandidateInTransaction(input: CandidateInput): string {
		if (!isRecord(input)) throw new ImprovementStoreError("createCandidate 输入必须是对象");
		const issueId = boundedText(input.issueId, "issueId", IMPROVEMENT_LIMITS.id, true) as string;
		const issue = this.get(issueId);
		if (!issue) throw new ImprovementStoreError(`createCandidate：issue 不存在（${issueId}）`);
		if ((TERMINAL_ISSUE_STATES as readonly string[]).includes(issue.status)) {
			throw new ImprovementStoreError(`createCandidate：issue 处于 ${issue.status} 终态，不允许再挂候选`);
		}
		const baselineHash = boundedText(input.baselineHash, "baselineHash", IMPROVEMENT_LIMITS.hash, true) as string;
		const candidateHash = boundedText(input.candidateHash, "candidateHash", IMPROVEMENT_LIMITS.hash, true) as string;
		const contractHash = boundedText(input.contractHash, "contractHash", IMPROVEMENT_LIMITS.hash, true) as string;
		const environmentHash = boundedText(input.environmentHash, "environmentHash", IMPROVEMENT_LIMITS.hash, true) as string;
		const artifactRef = boundedText(input.artifactRef, "artifactRef", IMPROVEMENT_LIMITS.artifactRef, true) as string;
		const generation = boundedInt(input.generation, "generation", 0);
		const now = this.now();
		const row: CandidateRow = {
			id: randomUUID(),
			issue_id: issueId,
			baseline_hash: baselineHash,
			candidate_hash: candidateHash,
			contract_hash: contractHash,
			environment_hash: environmentHash,
			artifact_ref: artifactRef,
			generation,
			created_at: now,
		};
		this.stmt(
			`INSERT INTO improvement_candidates
				(id, issue_id, baseline_hash, candidate_hash, contract_hash, environment_hash, artifact_ref, generation, created_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		).run(
			row.id, row.issue_id, row.baseline_hash, row.candidate_hash, row.contract_hash,
			row.environment_hash, row.artifact_ref, row.generation, row.created_at,
		);
		return row.id;
	}

	getCandidate(id: string): CandidateRow | undefined {
		if (typeof id !== "string" || id.length === 0 || id.length > IMPROVEMENT_LIMITS.id) return undefined;
		const raw = this.stmt("SELECT * FROM improvement_candidates WHERE id = ?").get(id);
		return raw ? candidateRowFromDb(raw) : undefined;
	}

	/** 按 issue 列候选（created_at 倒序、有界）；协调器据此取最新一代。 */
	listCandidates(opts?: { issueId?: string; limit?: number }): CandidateRow[] {
		const limit = listLimit(opts?.limit);
		const conditions: string[] = [];
		const args: unknown[] = [];
		if (opts?.issueId !== undefined) {
			const issueId = boundedText(opts.issueId, "issueId", IMPROVEMENT_LIMITS.id, true) as string;
			conditions.push("issue_id = ?");
			args.push(issueId);
		}
		const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
		const rows = this.stmt(
			`SELECT * FROM improvement_candidates ${where} ORDER BY created_at DESC, id DESC LIMIT ?`,
		).all(...args, limit);
		return rows.map(candidateRowFromDb);
	}

	/**
	 * 写入一条评测回执（insert-only，永不更新）。passed=true 必须携带
	 * 证据；四哈希此处只做「非空且有界」校验，不强制与候选行一致——
	 * 回执如实记录评测当时绑定的内容；一致性由 authorizeCandidate() 按
	 * 精确匹配裁决，过期回执因此自然失去授权资格而仍可查询。
	 */
	recordEvaluation(input: EvaluationRecord): string {
		return this.tx(() => this.recordEvaluationInTransaction(input));
	}

	private recordEvaluationInTransaction(input: EvaluationRecord): string {
		if (!isRecord(input)) throw new ImprovementStoreError("recordEvaluation 输入必须是对象");
		const candidateId = boundedText(input.candidateId, "candidateId", IMPROVEMENT_LIMITS.id, true) as string;
		const candidate = this.getCandidate(candidateId);
		if (!candidate) throw new ImprovementStoreError(`recordEvaluation：candidate 不存在（${candidateId}）`);
		const baselineHash = boundedText(input.baselineHash, "baselineHash", IMPROVEMENT_LIMITS.hash, true) as string;
		const candidateHash = boundedText(input.candidateHash, "candidateHash", IMPROVEMENT_LIMITS.hash, true) as string;
		const contractHash = boundedText(input.contractHash, "contractHash", IMPROVEMENT_LIMITS.hash, true) as string;
		const environmentHash = boundedText(input.environmentHash, "environmentHash", IMPROVEMENT_LIMITS.hash, true) as string;
		if (typeof input.passed !== "boolean") throw new ImprovementStoreError("passed must be boolean");
		const passed = input.passed;
		const criticalFailures = boundedInt(input.criticalFailures, "criticalFailures", 0);
		const evidenceRefs = boundedRefs(input.evidenceRefs, "evidenceRefs", IMPROVEMENT_LIMITS.maxEvidenceRefs, passed);
		const metrics = boundedMetrics(input.metrics);
		const now = this.now();
		const row: EvaluationReceiptRow = {
			id: randomUUID(),
			candidate_id: candidateId,
			baseline_hash: baselineHash,
			candidate_hash: candidateHash,
			contract_hash: contractHash,
			environment_hash: environmentHash,
			passed: passed ? 1 : 0,
			critical_failures: criticalFailures,
			evidence_refs: evidenceRefs,
			metrics,
			created_at: now,
		};
		this.stmt(
			`INSERT INTO improvement_evaluations
				(id, candidate_id, baseline_hash, candidate_hash, contract_hash, environment_hash,
				 passed, critical_failures, evidence_refs, metrics, created_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		).run(
			row.id, row.candidate_id, row.baseline_hash, row.candidate_hash, row.contract_hash,
			row.environment_hash, row.passed, row.critical_failures, JSON.stringify(row.evidence_refs),
			JSON.stringify(metrics), row.created_at,
		);
		return row.id;
	}

	getEvaluation(id: string): EvaluationReceiptRow | undefined {
		if (typeof id !== "string" || id.length === 0 || id.length > IMPROVEMENT_LIMITS.id) return undefined;
		const raw = this.stmt("SELECT * FROM improvement_evaluations WHERE id = ?").get(id);
		return raw ? evaluationRowFromDb(raw) : undefined;
	}

	/** 按候选列回执（created_at 倒序、有界）；陈旧回执保持可查询。 */
	listEvaluations(opts?: { candidateId?: string; limit?: number }): EvaluationReceiptRow[] {
		const limit = listLimit(opts?.limit);
		const conditions: string[] = [];
		const args: unknown[] = [];
		if (opts?.candidateId !== undefined) {
			const candidateId = boundedText(opts.candidateId, "candidateId", IMPROVEMENT_LIMITS.id, true) as string;
			conditions.push("candidate_id = ?");
			args.push(candidateId);
		}
		const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
		const rows = this.stmt(
			`SELECT * FROM improvement_evaluations ${where} ORDER BY created_at DESC, id DESC LIMIT ?`,
		).all(...args, limit);
		return rows.map(evaluationRowFromDb);
	}

	/**
	 * 授权判定（纯读，永不写入）。通过条件全部满足才返回 true：
	 *  1. candidate 与 receipt 都存在，且 receipt.candidate_id = candidateId；
	 *  2. receipt 与 candidate、以及调用方声明，三方在 baseline/contract/
	 *     environment 哈希上精确相等，receipt.candidate_hash 与 candidate
	 *     的 candidate_hash 相等（回执确实评的是这个候选）；
	 *  3. generation 纪元精确等于 candidate.generation（禁用/重开即失效）；
	 *  4. receipt.passed = true、critical_failures = 0、证据非空。
	 * 任何一项不满足 → false。不存在缺哈希的「宽松授权」路径。
	 */
	authorizeCandidate(request: AuthorizationRequest): boolean {
		return this.tx(() => this.authorizeCandidateInTransaction(request));
	}

	private authorizeCandidateInTransaction(request: AuthorizationRequest): boolean {
		if (!isRecord(request)) return false;
		const candidateId = typeof request.candidateId === "string" ? request.candidateId : "";
		const receiptId = typeof request.receiptId === "string" ? request.receiptId : "";
		const candidate = candidateId ? this.getCandidate(candidateId) : undefined;
		const receipt = receiptId ? this.getEvaluation(receiptId) : undefined;
		if (!candidate || !receipt) return false;
		const issue = this.get(candidate.issue_id);
		if (!issue || (TERMINAL_ISSUE_STATES as readonly string[]).includes(issue.status)) return false;
		if (receipt.candidate_id !== candidate.id) return false;
		if (typeof request.generation !== "number" || !Number.isInteger(request.generation)) return false;
		if (request.generation !== candidate.generation) return false;
		const declared = {
			baselineHash: request.baselineHash,
			contractHash: request.contractHash,
			environmentHash: request.environmentHash,
		};
		for (const [field, value] of Object.entries(declared)) {
			if (typeof value !== "string" || value.length === 0) return false;
			const declaredKey = field as "baselineHash" | "contractHash" | "environmentHash";
			const receiptKey = declaredKey.replace(/Hash$/, "_hash") as "baseline_hash" | "contract_hash" | "environment_hash";
			if (receipt[receiptKey] !== value) return false;
			if (candidate[receiptKey] !== value) return false;
		}
		if (!candidate.candidate_hash.trim() || candidate.candidate_hash === "undefined" || candidate.candidate_hash === "null") return false;
		if (receipt.candidate_hash !== candidate.candidate_hash) return false;
		if (receipt.passed !== 1) return false;
		if (receipt.critical_failures !== 0) return false;
		if (receipt.evidence_refs.length === 0) return false;
		return true;
	}

}
