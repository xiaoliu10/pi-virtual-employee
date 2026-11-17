/**
 * 持续改进账本（improvement ledger）的共享类型。
 *
 * 本文件只承载类型与校验用常量，不承载行为；行为与 SQL 都在
 * src/db/improvement-store.ts。账本回答三个问题、且只回答这三个：
 *
 *   1. 问题（issue）——什么在反复变坏，处于生命周期的哪一步；
 *   2. 运行（run）——一次真实进程执行了没有、怎么退出的；进程退出与
 *      业务校验是两条独立维度，exit 0 永远不等于业务通过；
 *   3. 证据（candidate/evaluation receipt）——候选与评测回执按内容哈希
 *      绑定，授权（authorize）只承认哈希精确匹配、有证据、零关键失败的
 *      回执。回执只插不改。
 *
 * 与 runs 车道（src/engine/run-lifecycle.ts，parent 集成）保持「结构等价、
 * 不互相 import」：运行事件的字段形状在此独立声明，两处不一致会在
 * parent 接线时立即暴露为类型错误，而不是静默错位。
 */

/** 改进维度。 */
export const IMPROVEMENT_DIMENSIONS = [
	"correctness",
	"reliability",
	"capability",
	"safety",
	"efficiency",
	"experience",
	"maintainability",
] as const;
export type Dimension = (typeof IMPROVEMENT_DIMENSIONS)[number];

/** 改进目标种类（改的是哪一层东西）。 */
export const IMPROVEMENT_TARGET_KINDS = ["script", "skill", "workflow", "rules", "core"] as const;
export type TargetKind = (typeof IMPROVEMENT_TARGET_KINDS)[number];

/**
 * 问题生命周期状态。
 *
 * 流转只允许沿显式声明的边走（图见 improvement-store.ts 的
 * ISSUE_TRANSITIONS），并按 CAS（from 必须等于当前状态）提交；任何
 * 未经声明的跳转一律拒绝并留下不了事件痕迹。
 */
export const ISSUE_STATES = [
	"observed",
	"diagnosed",
	"candidate",
	"evaluating",
	"eligible",
	"trial",
	"promoted",
	"rejected",
	"quarantined",
	"cancelled",
	"rolled-back",
] as const;
export type IssueState = (typeof ISSUE_STATES)[number];

/** 终态（除 promoted → rolled-back 一条补救边外不再流转）。 */
export const TERMINAL_ISSUE_STATES = [
	"promoted",
	"rejected",
	"quarantined",
	"cancelled",
	"rolled-back",
] as const;
export type TerminalIssueState = (typeof TERMINAL_ISSUE_STATES)[number];

/**
 * 问题作用域。profile 由「账本实例绑定的数据库」隐含（每个 profile 一个
 * 库），因此这里不需要 profile 字段——也正因为如此，禁止任何跨 scope 的
 * 合并/聚合逻辑在账本内发生：family 不同的问题即使 key 相同也是两行。
 * conversationId/ownerId 缺省表示 profile 级作用域。
 */
export interface Scope {
	family: string;
	conversationId?: string;
	ownerId?: string;
}

/** observe() 的输入：一条新问题的首见证据，或既有问题的再次出现。 */
export interface IssueObservation {
	/** 稳定的去重键（同 scope 内唯一）；由调用方（聚类器）生成。 */
	key: string;
	title: string;
	dimension: Dimension;
	targetKind: TargetKind;
	scope: Scope;
	/** 证据引用（指向 artifact/telemetry 的 id/ref），只存引用不存正文。 */
	evidenceRefs: string[];
	/** 有界的脱敏摘要；不得携带源码片段或密钥。 */
	summary: string;
}

/** improvement_issues 行。evidence_refs 已从 JSON 解析；坏行降级为 []。 */
export interface IssueRow {
	id: string;
	key: string;
	family: string;
	conversation_id: string | null;
	owner_id: string | null;
	title: string;
	dimension: Dimension;
	target_kind: TargetKind;
	status: IssueState;
	evidence_refs: string[];
	summary: string;
	repeat_count: number;
	first_seen_at: number;
	last_seen_at: number;
	updated_at: number;
}

/** transition() 的输入。from 必须等于当前状态（CAS），to 必须是已声明边。 */
export interface IssueTransition {
	from: IssueState;
	to: IssueState;
	reason: string;
}

/** 单条状态流转审计。fromState 为 null 表示首次观察记录。 */
export interface IssueEventRow {
	seq: number;
	issue_id: string;
	from_state: IssueState | null;
	to_state: IssueState;
	reason: string;
	at: number;
}

/* ── 运行记录（结构镜像 runs 车道，故意不 import） ──────────────────────── */

/** 结构镜像 src/engine/command-session.ts 的 CommandStatus。 */
export type RunProcessStatus = "running" | "exited" | "failed" | "timed_out" | "killed";

/**
 * 进程级结局。'succeeded' 只代表退出码 0；业务是否真正通过由
 * setBusinessOutcome() 独立裁决（默认 'unknown'）。
 */
export type RunProcessOutcome = "succeeded" | "failed" | "cancelled" | "not-started" | "unknown";

/** 业务校验结局。只有 'passed'/'failed' 是裁决，'unknown' 表示尚未裁决。 */
export type RunBusinessOutcome = "passed" | "failed" | "unknown";

export interface RunStartRecord {
	runId: string;
	processSessionId: string;
	conversationId: string;
	scriptPath?: string;
	versionId?: string;
	taskId?: string;
	startedAt: number;
	background: boolean;
}

export interface RunFinishRecord {
	runId: string;
	endedAt: number;
	durationMs: number;
	status: RunProcessStatus;
	/** null = 被外部杀死/无从得知退出码；null 不等于成功。 */
	code: number | null;
	outcome: RunProcessOutcome;
}

export interface RunBusinessRecord {
	runId: string;
	outcome: RunBusinessOutcome;
	/** 裁决证据引用；definitive 结局必须有至少一条。 */
	evidenceRefs: string[];
	/** 裁决时冻结的验收契约哈希；definitive 结局必填。 */
	contractHash: string;
}

/** improvement_runs 行。business_* 与进程退出互相独立。 */
export interface RunRow {
	run_id: string;
	process_session_id: string;
	conversation_id: string;
	script_path: string | null;
	version_id: string | null;
	task_id: string | null;
	started_at: number;
	background: number;
	ended_at: number | null;
	duration_ms: number | null;
	status: RunProcessStatus | null;
	code: number | null;
	outcome: RunProcessOutcome;
	business_outcome: RunBusinessOutcome;
	business_evidence_refs: string[];
	business_contract_hash: string | null;
	business_decided_at: number | null;
}

/* ── 候选与评测回执 ──────────────────────────────────────────────────────── */

/** 回执里允许的指标值类型；字符串有界，禁止嵌套结构。 */
export type EvaluationMetricValue = number | boolean | string;
export type EvaluationMetrics = Record<string, EvaluationMetricValue>;

/**
 * 候选元数据。四个哈希在创建时冻结；此后不可变。generation 是协调器的
 * 纪元号（禁用/重开会使旧纪元失效），授权时必须精确匹配。
 * 实际的晋升（promotion）不是账本的职责——账本只回答「这个候选是否还
 * 被它自己的评测证据支持」。
 */
export interface CandidateInput {
	issueId: string;
	baselineHash: string;
	candidateHash: string;
	contractHash: string;
	environmentHash: string;
	/** 指向候选产物的引用（artifact id/路径引用），不存产物正文。 */
	artifactRef: string;
	generation: number;
}

export interface CandidateRow {
	id: string;
	issue_id: string;
	baseline_hash: string;
	candidate_hash: string;
	contract_hash: string;
	environment_hash: string;
	artifact_ref: string;
	generation: number;
	created_at: number;
}

/**
 * 评测回执输入。由受信评测器（parent 注入的 adapter）在评分完成后
 * 服务端写入；绝不接受工具参数直传的「我已经通过了」作为回执——那是
 * 待评测的声明，不是证据。passed=true 必须携带至少一条证据引用。
 */
export interface EvaluationRecord {
	candidateId: string;
	baselineHash: string;
	candidateHash: string;
	contractHash: string;
	environmentHash: string;
	passed: boolean;
	criticalFailures: number;
	evidenceRefs: string[];
	metrics: EvaluationMetrics;
}

/** improvement_evaluations 行（insert-only 回执）。metrics 已解析。 */
export interface EvaluationReceiptRow {
	id: string;
	candidate_id: string;
	baseline_hash: string;
	candidate_hash: string;
	contract_hash: string;
	environment_hash: string;
	passed: number;
	critical_failures: number;
	evidence_refs: string[];
	metrics: EvaluationMetrics;
	created_at: number;
}

/**
 * authorizeCandidate() 的输入。除 candidateId/receiptId 外的全部绑定字段
 * 必须与候选行、回执行三方精确相等（含 generation 纪元），外加
 * passed=true、零关键失败、证据非空——任何一项不满足即 false，不存在
 * 「宽松模式」。调用方（parent 协调器）用它决定是否允许进入 trial。
 */
export interface AuthorizationRequest {
	candidateId: string;
	receiptId: string;
	generation: number;
	baselineHash: string;
	contractHash: string;
	environmentHash: string;
}
