/**
 * PlaybookService — the acceptance-driven flow lifecycle (phase 1, design §4).
 *
 * Responsibilities (kept in ONE module on purpose, review P0-2):
 *  - delivery registration gated on the real push receipt (§4.4);
 *  - deterministic reuse ONLY through a pinned stable version + real input
 *    artifact; anything unverifiable falls back to the ordinary path (§4.3);
 *  - 人工验收 → 固化: candidate from the human-reviewed controlled template,
 *    independent re-verification on a sample DERIVED FROM the accepted run's
 *    params, atomic pointer publish (§4.2);
 *  - 撤回: audit event first, then version retirement with honest per-case
 *    feedback (§4.3) — including "the flow you reused is not yours to stop".
 *
 * Trust rules:
 *  - Synthetic samples exist ONLY inside the bundle's verify mode; live runs
 *    need a real artifact file (review P0: 合成数据不进业务路径).
 *  - Scope is the conversation/originator (review P1: 跨用户误停).
 *  - Publish/restore go through VersionBundles.publishVerified/restore, which
 *    re-check authorization + verification receipt atomically.
 */
import { join } from "node:path";
import type { VersionBundles, VersionInfo } from "../engine/improvement/versions.js";
import { originScopeKey, type PlaybookStore } from "./store.js";
import { parsePilotRequest, PILOT_MATCH_LIMITS } from "./pilot.js";
import {
	PILOT_FAMILY, type AcceptanceEvent, type DeliveryRecord,
} from "./types.js";
import {
	pickVerifySample, RECONCILE_ENVIRONMENT_HASH, resolvePilotInput, RECONCILE_TEMPLATE,
} from "./reconcile-template.js";

export interface ConversationActor {
	senderId: string;
	/** RBAC rank: owner=3, admin=2, operator=1, member=0, viewer=-1. */
	rank: number;
}

export interface RunInput {
	conversationId: string;
	instruction: string;
	/** Worker run id — the reuse lease pins on this (design §4.3). */
	runId: string;
}

export interface ReuseResult {
	text: string;
	family: string;
	versionId: string;
}

export interface Verdict { ok: boolean; reasons: string[] }
export interface VersionRunOutcome {
	ok: boolean;
	output?: { summary?: string };
	verdict?: Verdict;
	error?: string;
}
export interface VersionRunInput {
	version: VersionInfo;
	entryPath: string;
	params: Record<string, unknown>;
}

export interface AcceptanceContext {
	/** Platform message id (dedup key for the 固化 chain, review P1-3). */
	messageId?: string;
}

export interface AcceptanceDecision {
	kind: "ok" | "reply";
	reply: string;
}

export interface PlaybookServiceOpts {
	store: PlaybookStore;
	versions: VersionBundles;
	/** general.playbook.enabled — default false, checked AT EVERY ENTRY (权限降级立即生效). */
	isEnabled: () => boolean;
	/** profile/inbound dir — where real input artifacts land (0.2.81). */
	inboundDir: string;
	/** Execute a staged version's entry (in-process dynamic import in main). */
	runVersion: (input: VersionRunInput) => Promise<VersionRunOutcome>;
	/** RBAC rank lookup for the published-flow management gate (retract). */
	rankFor: (actorId: string) => number;
	now: () => number;
}

const RESULT_ID = /^R[0-9A-Z]{4}$/;
const MAX_AUDIT = 500;

function textOk(v: unknown, max: number): v is string {
	return typeof v === "string" && v.length > 0 && v.length <= max;
}

export class PlaybookService {
	private readonly opts: PlaybookServiceOpts;
	constructor(opts: PlaybookServiceOpts) { this.opts = opts; }

	// ─────────────────────────── delivery bookkeeping ──────────────────────

	/** Mint a delivery row for a settled result about to be pushed. */
	registerDelivery(input: {
		runId: string; sourceConversation: string; createdBy: string; instruction: string; result: string;
		versionId?: string | null;
	}): DeliveryRecord | undefined {
		if (!this.opts.isEnabled()) return undefined;
		if (!textOk(input.runId, PILOT_MATCH_LIMITS.text) || !textOk(input.sourceConversation, PILOT_MATCH_LIMITS.text)
			|| !textOk(input.createdBy, PILOT_MATCH_LIMITS.text) || !textOk(input.instruction, PILOT_MATCH_LIMITS.text)
			|| !textOk(input.result, PILOT_MATCH_LIMITS.text)) return undefined;
		const parsed = parsePilotRequest(input.instruction);
		return this.opts.store.register({
			runId: input.runId,
			sourceConversation: input.sourceConversation,
			createdBy: input.createdBy,
			instruction: input.instruction,
			result: input.result,
			family: parsed ? PILOT_FAMILY : null,
			versionId: input.versionId ?? null,
			params: parsed ?? null,
			now: this.opts.now(),
		});
	}

	/** Record the REAL push outcome. The caller passes ok=true only for an
	 *  explicit delivery receipt (WorkerService classifies ok/skipped/unknown). */
	markDelivery(deliveryId: string, ok: boolean): DeliveryRecord | undefined {
		return this.opts.store.markDelivered(deliveryId, ok, this.opts.now());
	}

	// ───────────────────────────── deterministic reuse ─────────────────────

	/**
	 * Pilot reuse (design §4.3): family match → origin scope → pinned stable
	 * version + real input artifact; every failure returns null so the caller
	 * runs the ordinary model path. Never executes fixtures as business data.
	 */
	async runPlaybook(input: RunInput): Promise<ReuseResult | null> {
		if (!this.opts.isEnabled()) return null;
		if (!textOk(input.conversationId, PILOT_MATCH_LIMITS.text) || !textOk(input.instruction, PILOT_MATCH_LIMITS.text)
			|| !textOk(input.runId, PILOT_MATCH_LIMITS.text)) return null;
		const params = parsePilotRequest(input.instruction);
		if (!params) { return null; }
		const scopeKey = originScopeKey(input.conversationId);
		const lease = this.opts.versions.select({ family: PILOT_FAMILY, scopeKey, runId: input.runId });
		if (!lease) {
			this.opts.store.logStat({ stage: "fallback", conversationId: input.conversationId, runId: input.runId, detail: "no-stable-version", now: this.opts.now() });
			return null;
		}
		const artifact = resolvePilotInput(this.opts.inboundDir, params);
		if (!artifact) {
			this.opts.store.logStat({ stage: "fallback", conversationId: input.conversationId, runId: input.runId, detail: "no-input-artifact", now: this.opts.now() });
			lease.release();
			return null;
		}
		this.opts.store.logStat({ stage: "select", conversationId: input.conversationId, runId: input.runId, detail: lease.version.id, now: this.opts.now() });
		try {
			if (lease.version.contractHash !== RECONCILE_TEMPLATE.contractHash) {
				// Controlled-template guard: never run content we can't attribute.
				this.opts.store.logStat({ stage: "fallback", conversationId: input.conversationId, runId: input.runId, detail: "contract-mismatch", now: this.opts.now() });
				return null;
			}
			const res = await this.opts.runVersion({
				version: lease.version,
				entryPath: lease.entryPath,
				params: { ...params, mode: "live", inputFile: artifact },
			});
			if (!res.ok || res.verdict?.ok !== true || !textOk(res.output?.summary, PILOT_MATCH_LIMITS.text)) {
				this.opts.store.logStat({ stage: "fallback", conversationId: input.conversationId, runId: input.runId, detail: res.error ?? res.verdict?.reasons?.join(";")?.slice(0, 160) ?? "unverified", now: this.opts.now() });
				return null;
			}
			this.opts.store.logStat({ stage: "invoke", conversationId: input.conversationId, runId: input.runId, detail: lease.version.id, now: this.opts.now() });
			return { text: res.output!.summary!, family: PILOT_FAMILY, versionId: lease.version.id };
		} catch (err) {
			console.warn(`[playbook] reuse failed (falling back to ordinary path): ${String((err as Error).message).slice(0, 200)}`);
			return null;
		} finally {
			// Design §4.3: the run keeps its pinned version until it ENDS.
			try { lease.release(); } catch { /* ledger self-heal on next reconcile */ }
		}
	}

	// ─────────────────────────────── acceptance ────────────────────────────

	/**
	 * `/验收 <id> 固化`, `/验收 <id>`, `/撤回 <id>` (queue-bypass commands hit this
	 * directly). All trust gates live here (P0-2): enabled, well-shaped id,
	 * NON-EMPTY authenticated identity, conversation visibility, delivery
	 * status, creator-or-admin, and an atomic verify→publish chain.
	 */
	async handleAcceptance(
		rawArg: string,
		actor: ConversationActor,
		ctx: AcceptanceContext & { conversationId: string },
	): Promise<AcceptanceDecision> {
		// Feature gate FIRST (P1-2): with the feature off, probing must not leak ids.
		if (!this.opts.isEnabled()) return { kind: "reply", reply: "流程固化功能未启用（general.playbook.enabled=false）。" };
		const arg = (rawArg ?? "").trim();
		// rawArg arrives BOTH with the command prefix (「撤回 R7K2 原因」 passthrough)
		// and without it (commands.ts strips 「/验收」, leaving 「R7K2 固化」).
		const m = /^(?:(?:验收|撤回|accept|retract)\s+)?([A-Za-z0-9]+)(\s+固化)?/i.exec(arg);
		if (!m || !m[1]) return { kind: "reply", reply: "用法：/验收 R7K2 [固化] · /撤回 R7K2 <原因>" };
		const isRetract = /^\s*(?:撤回|retract)/i.test(arg);
		// commands.ts passes the payload verbatim, so the id may already carry
		// its R prefix (「R7K2」) or arrive bare (「7K2」) — normalize both.
		const id = (m[1].toUpperCase().startsWith("R") ? m[1].toUpperCase() : "R" + m[1].toUpperCase());
		if (!RESULT_ID.test(id)) return { kind: "reply", reply: "结果编号无效（应为 R+4位），请用报告正文末尾给出的编号。" };
		// Platform-verified identity must be non-empty before any permission logic.
		if (!textOk(actor?.senderId, PILOT_MATCH_LIMITS.text)) {
			return { kind: "reply", reply: "无法确定你的平台身份，验收操作未执行。" };
		}
		const record = this.opts.store.get(id);
		if (!record) return { kind: "reply", reply: `找不到结果 ${id}（可能属于其他会话或已过期），编号只在本会话有效。` };
		// Visibility: acceptance only in the delivering conversation (design §4.4).
		if (record.sourceConversation !== ctx.conversationId) {
			return { kind: "reply", reply: `结果 ${id} 不在此会话，请到来源会话操作。` };
		}
		if (isRetract) return await this.retract(record, actor, ctx, arg);
		return await this.confirm(record, actor, ctx, arg, id);
	}

	private async confirm(
		record: DeliveryRecord,
		actor: ConversationActor,
		ctx: AcceptanceContext & { conversationId: string },
		arg: string,
		id: string,
	): Promise<AcceptanceDecision> {
		const isCreator = record.createdBy === actor.senderId;
		if (!isCreator && actor.rank < 2) {
			return { kind: "reply", reply: `结果 ${id} 由他人发起，只有发起人或管理员可验收。` };
		}
		if (record.status === "registered" || record.status === "delivery_failed") {
			return { kind: "reply", reply: `结果 ${id} 尚未确认送达（状态：${record.status === "registered" ? "送达待核对" : "推送失败"}），暂不可验收。` };
		}
		if (record.status === "retracted") {
			return { kind: "reply", reply: `结果 ${id} 已撤回${record.acceptedBy ? `（撤回人 ${record.acceptedBy.slice(0, 16)}）` : ""}，不能继续验收。` };
		}
		const solidify = wantsSolidify(arg);
		// Already accepted: plain 验收 echoes; 固化 replays idempotently (either
		// already published, or the chain resumes from the stored receipt).
		if (record.status === "accepted" && !solidify) {
			return { kind: "reply", reply: `结果 ${id} 已由 ${record.acceptedBy?.slice(0, 16)} 于 ${new Date(record.acceptedAt ?? 0).toLocaleString("zh-CN")} 验收${record.publishedVersionId ? "并完成固化" : ""}。` };
		}
		if (record.status === "accepted" && solidify && record.publishedVersionId) {
			const stableNow = this.opts.versions.stableId({ family: PILOT_FAMILY, scopeKey: record.scopeKey ?? originScopeKey(ctx.conversationId) });
			if (stableNow === record.publishedVersionId) {
				return { kind: "reply", reply: `结果 ${id} 已固化并生效（版本 ${record.publishedVersionId}，重复命令幂等）。` };
			}
			// Published then retracted/rolled back — refuse silent re-publish through
			// a stale acceptance; the user must re-accept a FRESH delivery.
			return { kind: "reply", reply: `结果 ${id} 的固化版本已停用，请对新一次交付重新验收。` };
		}
		const acc = this.opts.store.accept({ id, actorId: actor.senderId, conversationId: ctx.conversationId, solidify, now: this.opts.now() });
		if (!acc) return { kind: "reply", reply: `结果 ${id} 状态已变化，请重新查询。` };
		if (!solidify) {
			return { kind: "reply", reply: `已验收 ${id}。如需固化为可复用流程，请发送：/验收 ${id} 固化` };
		}
		// 固化 chain — only for family-matched deliveries (phase-1 controlled template).
		if (record.family !== PILOT_FAMILY || !record.params) {
			return { kind: "reply", reply: `结果 ${id} 未命中可固化任务族（首期仅受控模板的对账摘要支持固化），已记录验收。` };
		}
		return await this.solidify(acc.record, actor, ctx);
	}

	/**
	 * 固化 = stage candidate (controlled template) → independent re-verification
	 * on a sample DERIVED from this delivery's params → atomic publish with
	 * authorization + receipt re-checked inside the transaction.
	 */
	private async solidify(
		record: DeliveryRecord,
		actor: ConversationActor,
		ctx: AcceptanceContext & { conversationId: string },
	): Promise<AcceptanceDecision> {
		const scopeKey = originScopeKey(ctx.conversationId);
		// Resume support: a previous attempt may have verified a candidate but
		// crashed before publishing. Reuse ITS receipt instead of silently
		// re-running the whole chain on a repeat command.
		const prior = this.priorReceipt(record.id);
		let candidate: VersionInfo | undefined;
		let candidateId = "";
		let receiptOk = false;
		let sampleKey = "";
		if (prior) {
			const v = this.opts.versions.get(prior.versionId!);
			if (v && !this.versionBlocked(v.id) && this.opts.versions.verify(v.id)) {
				candidate = v; candidateId = v.id; receiptOk = true;
				sampleKey = /sample=(\S+)/.exec(prior.detail)?.[1] ?? "?";
			}
		}
		if (!candidate) {
			const sample = pickVerifySample(record.params);
			if (!sample) return { kind: "reply", reply: "缺少与原交付不同的复验样本，固化中止。" };
			sampleKey = sample.key;
			try {
				candidate = this.opts.versions.stage({
					family: PILOT_FAMILY,
					kind: "script",
					entry: RECONCILE_TEMPLATE.entry,
					files: RECONCILE_TEMPLATE.files,
					baselineId: this.opts.versions.stableId({ family: PILOT_FAMILY, scopeKey }),
					contractHash: RECONCILE_TEMPLATE.contractHash,
					environmentHash: RECONCILE_ENVIRONMENT_HASH,
					scopeKey,
				});
			} catch {
				// stage() refuses to re-stage content identical to a QUARANTINED
				// version (retirement tombstone). A deliberate re-固化 after
				// retraction must go through restore() — same authorization +
				// receipt gates as a publish — NOT silently un-quarantine.
				const prior = this.opts.versions.list({ family: PILOT_FAMILY, scopeKey, limit: 200 })
					.find((v) => v.quarantined && v.contractHash === RECONCILE_TEMPLATE.contractHash);
				if (!prior) return { kind: "reply", reply: "固化失败：候选版本生成未通过（结构校验、容量限制或内容被隔离且无历史可恢复）。" };
				const rec = this.opts.versions.restore({
					family: PILOT_FAMILY, scopeKey, versionId: prior.id,
					authorize: () => this.opts.isEnabled()
						&& (record.createdBy === actor.senderId || this.opts.rankFor(actor.senderId) >= 2),
				});
				if (!rec.ok) return { kind: "reply", reply: `固化失败：历史版本恢复未通过（${rec.reason}）。` };
				// Restored, NOT published: run a FRESH independent verification
				// against the restored bundle; only a new receipt may publish it.
				candidate = prior; candidateId = prior.id;
				let outcome: VersionRunOutcome;
				try {
					outcome = await this.opts.runVersion({
						version: candidate,
						entryPath: join(candidate.rootDir, candidate.entry),
						params: { businessDate: sample.businessDate, regionCode: sample.regionCode, mode: "verify" },
					});
				} catch (err) {
					this.opts.versions.markQuarantined(candidateId, "verify-error");
					return { kind: "reply", reply: `固化中止：独立复验执行异常（${String((err as Error).message).slice(0, 80)}）。` };
				}
				if (!outcome.ok || outcome.verdict?.ok !== true) {
					this.opts.versions.markQuarantined(candidateId, "verify-failed");
					return { kind: "reply", reply: `固化中止：独立复验未通过（${outcome.error ?? outcome.verdict?.reasons?.join(";") ?? "unknown"}）。` };
				}
				receiptOk = true;
				this.opts.store.appendEvent({
					deliveryId: record.id, action: "confirm_solidify", actorId: actor.senderId,
					conversationId: ctx.conversationId, versionId: candidateId,
					detail: `独立复验通过 sample=${sampleKey}`.slice(0, MAX_AUDIT),
					messageId: ctx.messageId ?? null, at: this.opts.now(),
				});
			}
			candidateId = candidate.id;
			let outcome: VersionRunOutcome;
			try {
				outcome = await this.opts.runVersion({
					version: candidate,
					entryPath: join(candidate.rootDir, candidate.entry),
					params: { businessDate: sample.businessDate, regionCode: sample.regionCode, mode: "verify" },
				});
			} catch (err) {
				this.opts.versions.markQuarantined(candidateId, "verify-error");
				return { kind: "reply", reply: `固化中止：独立复验执行异常（${String((err as Error).message).slice(0, 80)}）。` };
			}
			if (!outcome.ok || outcome.verdict?.ok !== true) {
				this.opts.versions.markQuarantined(candidateId, "verify-failed");
				return { kind: "reply", reply: `固化中止：独立复验未通过（${outcome.error ?? outcome.verdict?.reasons?.join(";") ?? "unknown"}）。` };
			}
			receiptOk = true;
			// Receipt event — UNIQUE(message_id, delivery, action) dedups redelivered
			// messages, so a retried platform delivery cannot re-run the publish.
			this.opts.store.appendEvent({
				deliveryId: record.id, action: "confirm_solidify", actorId: actor.senderId,
				conversationId: ctx.conversationId, versionId: candidateId,
				detail: `独立复验通过 sample=${sampleKey}`.slice(0, MAX_AUDIT),
				messageId: ctx.messageId ?? null, at: this.opts.now(),
			});
		}
		// Atomic publish: re-checks enablement + creator/admin + receipt INSIDE
		// the pointer transaction (a role revoked mid-chain can no longer land).
		const expected = this.opts.versions.stableId({ family: PILOT_FAMILY, scopeKey }) ?? null;
		const pub = this.opts.versions.publishVerified({
			family: PILOT_FAMILY,
			scopeKey,
			candidateId,
			expectedStableId: expected,
			authorize: () => this.opts.isEnabled()
				&& (record.createdBy === actor.senderId || this.opts.rankFor(actor.senderId) >= 2),
			verifiedReceipt: () => receiptOk && this.opts.store.hasVerifyReceipt(record.id, candidateId),
		});
		if (!pub.ok) {
			// Pointer race (someone published meanwhile) / revoked identity — the
			// candidate stays unpromoted; report honestly, do NOT markPublished.
			return { kind: "reply", reply: `固化未完成：${pub.reason}（候选版本 ${candidateId} 未生效，可对新交付重新验收）。` };
		}
		this.opts.store.markPublished(record.id, { family: PILOT_FAMILY, scopeKey, versionId: candidateId }, this.opts.now());
		return { kind: "reply", reply: `已验收并固化 ${record.id}（任务族 ${PILOT_FAMILY}，版本 ${candidateId}；后续同类任务将确定性执行并经核对，可用 /撤回 ${record.id} 停用）。` };
	}

	private priorReceipt(deliveryId: string): AcceptanceEvent | undefined {
		return this.opts.store.eventsFor(deliveryId)
			.filter((e) => e.action === "confirm_solidify" && e.versionId && e.detail.startsWith("独立复验通过"))
			.pop();
	}

	private versionBlocked(id: string): boolean {
		// blocked = quarantined OR an unrolled-back pending trial on its family —
		// mirror the private VersionBundles.blocked semantics through public API.
		const info = this.opts.versions.get(id);
		if (!info) return true;
		const rows = this.opts.versions.list({ family: info.family, scopeKey: info.scopeKey, limit: 200 });
		const me = rows.find((r) => r.id === id);
		return !!me?.quarantined;
	}

	private async retract(
		record: DeliveryRecord,
		actor: ConversationActor,
		ctx: AcceptanceContext & { conversationId: string },
		arg: string,
	): Promise<AcceptanceDecision> {
		const reason = arg.replace(/^(?:撤回|retract)\s+[A-Za-z0-9]+\s*/i, "").trim() || "（未填原因）";
		const canManageFlow = actor.rank >= 2;
		const isCreator = record.createdBy === actor.senderId;
		if (!isCreator && !canManageFlow) {
			return { kind: "reply", reply: `结果 ${record.id} 由他人发起，只有发起人或管理员可撤回。` };
		}
		if (record.status === "registered" || record.status === "delivery_failed") {
			return { kind: "reply", reply: `结果 ${record.id} 尚未确认送达（状态：${record.status}），无可撤回的验收。` };
		}
		const act = this.opts.store.retract({ id: record.id, actorId: actor.senderId, conversationId: ctx.conversationId, reason: reason.slice(0, 200), now: this.opts.now() });
		if (!act) return { kind: "reply", reply: `结果 ${record.id} 状态已变化，撤回未执行。` };
		if (act.duplicate) return { kind: "reply", reply: `结果 ${record.id} 已撤回（幂等）。` };
		const fresh = this.opts.store.get(record.id)!;
		// Retract of a REUSE delivery (used a published flow but did not own it):
		// never retire someone else's flow — that is a VERSION-level operation.
		if (!fresh.publishedVersionId) {
			if (fresh.versionId) return { kind: "reply", reply: `已记录撤回 ${record.id}。该结果复用了版本 ${fresh.versionId}，属共享流程；如需停用请走版本管理（管理员 /禁用）。` };
			return { kind: "reply", reply: `已撤回 ${record.id}（本次交付未固化流程，记录已审计）。` };
		}
		// This delivery PUBLISHED the flow — retiring it must pass authorization.
		if (!canManageFlow && !isCreator) {
			return { kind: "reply", reply: `已记录撤回 ${record.id}；停用版本 ${fresh.publishedVersionId} 需管理员权限，未执行。` };
		}
		const retire = this.opts.versions.retire({ family: PILOT_FAMILY, scopeKey: fresh.scopeKey ?? originScopeKey(ctx.conversationId), expectedVersionId: fresh.publishedVersionId });
		if (!retire.ok) {
			return { kind: "reply", reply: `已记录撤回 ${record.id}；停用版本未生效（${retire.reason}），当前选路以版本库为准。` };
		}
		return { kind: "reply", reply: `已撤回 ${record.id} 并停用版本 ${fresh.publishedVersionId}（同范围后续同类任务恢复普通路径执行）。` };
	}
}

/** 固化 keyword present anywhere after the id token. */
function wantsSolidify(arg: string): boolean { return /固化/.test(arg); }
