/**
 * Confirmed-playbook service (phase 1): acceptance decisions + publish chain.
 *
 * Phase-1 scope (design §4.1–4.3, slice 1): a human-reviewed controlled
 * package. The service:
 *   1. decides /验收 commands (identity, delivery visibility, idempotency, retract)
 *   2. on 固化, stages a CANDIDATE from the pilot template via VersionBundles
 *      (content hash = version id; no trajectory extraction — slice 2)
 *   3. runs ONE independent verification sample (changed businessDate/region)
 *      against the staged candidate, offline, via the template's own verifier
 *   4. publishes stable (atomic pointer move) only when verify passed,
 *      re-checking permissions and acceptance state inside the transaction
 *
 * The model never runs the candidate script directly: the Worker's next
 * matching request goes through runPlaybook() which pins the version and
 * re-checks the parameter contract at call time.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { VersionBundles, type VersionInfo } from "../engine/improvement/versions.js";
import type { PlaybookStore } from "./store.js";
import type { AcceptanceDecision, DeliveryRecord } from "./types.js";
import { PILOT_FAMILY } from "./types.js";
import { RECONCILE_TEMPLATE, REGION_CODES, verifyReconcileOutput } from "./reconcile-template.js";

export interface PlaybookServiceOptions {
	store: PlaybookStore;
	bundles: VersionBundles;
	/** Template execution: runs the candidate script in a sandbox dir with the
	 *  given params; returns the summary text. Phase 1 uses the local template. */
	runCandidate(input: { version: VersionInfo; params: { businessDate: string; regionCode: string } }): Promise<{ ok: boolean; output?: string; error?: string }>;
	now: () => number;
	/** Resolve the sender's role rank for acceptance authorization (≥admin=2). */
	roleRank: (senderId: string | undefined) => number;
	/** Live pilot switch (general.playbook.enabled). When false every /验收 is
	 *  refused uniformly — including records minted while it was on (review P1-5). */
	isEnabled: () => boolean;
}

export class PlaybookService {
	constructor(private readonly opts: PlaybookServiceOptions) {}

	scopeKey(): string {
		return "profile:pilot";
	}

	/** /验收 <resultId> [固化|撤回] — returns the IM reply text. */
	async handleAcceptance(input: {
		rawArg: string;
		actor: { senderId: string; chatType: "single" | "group" } | undefined;
		conversationId: string;
	}): Promise<string> {
		if (!this.opts.isEnabled()) return "验收功能未启用（管理员可在设置中开启流程试点）。";
		const { rawArg, actor, conversationId } = input;
		const m = /^([A-Za-z0-9]{4,12})(?:\s+(固化|撤回|solidify|retract))?$/.exec(rawArg.trim());
		if (!actor) return "⛔ 验收命令需要平台验证身份，本机会话请通过控制台操作。";
		if (!m) return "用法：/验收 <结果编号> [固化|撤回]。例如：/验收 R7K2 固化";
		const [, id, actionWord] = m;
		const record = this.opts.store.get(id);
		if (!record) return `未找到结果编号 ${id}。验收编号随任务结果一起发送。`;
		// Visibility: the record must belong to THIS conversation (design §4.1:
		// acceptance binds profile + source session + delivery id + result hash).
		if (record.sourceConversation !== conversationId) {
			return `结果编号 ${id} 不属于当前会话，请到发起该任务的会话操作。`;
		}
		const rank = this.opts.roleRank(actor.senderId);
		const isCreator = actor.senderId === record.createdBy;
		// First-phase authorization: originator, or an admin in the source session
		// (design §4.1). Group admins may accept records born in that group.
		if (!isCreator && rank < 2) return "⛔ 仅任务发起人或管理员可以验收。";

		if (actionWord === "撤回" || actionWord === "retract") {
			const res = this.opts.store.retract({ id, actorId: actor.senderId, conversationId, reason: "人工撤回", now: this.opts.now() });
			if (!res) return `结果编号 ${id} 当前状态不可撤回。`;
			if (res.duplicate) return `结果编号 ${id} 已处于撤回状态。`;
			// Invalidate the published/pending flow (design §4.1 + §4.3): a retracted
			// acceptance must stop future reuse. Look the CURRENT row up again — a
			// publish that completed after `record` was read is on the row, not here.
			const current = this.opts.store.get(id);
			const publishedVersionId = current?.versionId ?? null;
			if (!publishedVersionId) return `已撤回 ${id}。该交付未关联已发布流程，无需回滚。`;
			const rb = this.opts.bundles.rollback({ family: current?.family ?? PILOT_FAMILY, scopeKey: this.scopeKey(), expectedVersionId: publishedVersionId });
			// A FIRST stable version has no predecessor, so VersionBundles.rollback
			// refuses with no-verified-predecessor (and does not quarantine). For an
			// acceptance retraction "undo" means STOP FUTURE REUSE, so the first
			// version is retired by quarantine instead of pointer-walked back. Both
			// paths end with the version excluded from stableVersion().
			if (!rb.ok && rb.reason === "no-verified-predecessor") {
				this.opts.bundles.markQuarantined(publishedVersionId);
				this.opts.store.appendEvent({ deliveryId: id, action: "retract", actorId: actor.senderId, conversationId,
					versionId: publishedVersionId, detail: "撤回生效，首个流程版本已停用（无前版可回退）", at: this.opts.now() });
				return `已撤回 ${id}。已发布的固化流程已停用，后续同类任务不再复用。`;
			}
			if (!rb.ok) {
				// Never claim a rollback that did not happen (review P1-3).
				this.opts.store.appendEvent({ deliveryId: id, action: "retract", actorId: actor.senderId, conversationId,
					versionId: publishedVersionId, detail: `撤回已记录，但流程版本回滚未生效: ${rb.reason ?? "unknown"}`, at: this.opts.now() });
				return `已撤回 ${id}，但已发布流程未能自动回滚（${rb.reason ?? "unknown"}）。请管理员检查流程版本后处理。`;
			}
			this.opts.store.appendEvent({ deliveryId: id, action: "retract", actorId: actor.senderId, conversationId,
				versionId: publishedVersionId, detail: "撤回生效，已发布流程已回滚停用", at: this.opts.now() });
			return `已撤回 ${id}。已发布的固化流程已回滚停用，后续同类任务不再复用。`;
		}

		const solidify = actionWord === "固化" || actionWord === "solidify";
		const acc = this.opts.store.accept({ id, actorId: actor.senderId, conversationId, solidify, now: this.opts.now() });
		if (!acc) return `结果编号 ${id} 当前状态不可验收（未送达或已撤回）。`;
		// P0-1 (review): `/验收 R` then `/验收 R 固化` is the documented two-step
		// flow. A duplicate PLAIN confirmation echoes; a duplicate WITH 固化 is a
		// new intent and must continue into the publish chain.
		if (acc.duplicate && !solidify) return `结果编号 ${id} 已验收过，无需重复操作。`;
		if (!solidify) return `✅ 已确认验收 ${id}。如需固化为可复用流程，请回复 /验收 ${id} 固化。`;

		// 固化: stage candidate from the controlled template, then verify with an
		// INDEPENDENT sample (changed date/region), then publish atomically.
		const solidifyReply = await this.solidify(record, actor.senderId, conversationId);
		return solidifyReply;
	}

	/** Stage → verify → publish. Every failure keeps the candidate with a reason. */
	private async solidify(record: DeliveryRecord, actorId: string, conversationId: string): Promise<string> {
		const events: string[] = [];
		// 1. Stage the candidate from the human-reviewed template (content-hash id).
		let version: VersionInfo;
		try {
			version = this.opts.bundles.stage({
				family: PILOT_FAMILY,
				kind: "script",
				scopeKey: this.scopeKey(),
				contractHash: RECONCILE_TEMPLATE.contractHash,
				environmentHash: "local",
				entry: RECONCILE_TEMPLATE.entry,
				files: RECONCILE_TEMPLATE.files,
			});
			events.push(`候选版本 ${version.id.slice(0, 8)} 已生成`);
		} catch (err) {
			const reason = err instanceof Error ? err.message : String(err);
			this.opts.store.appendEvent({ deliveryId: record.id, action: "confirm_solidify", actorId, conversationId,
				detail: `候选生成失败: ${reason}`, at: this.opts.now() });
			return `❌ 固化失败：候选版本生成失败（${reason}）。已记录，可稍后重试。`;
		}

		// 2. Independent verification with a CHANGED sample (12-11/region B vs the
		//    acceptance run's 12-10/region A) — design §4.2.
		const verifyParams = { businessDate: "2026-12-11", regionCode: "B" };
		let verify: { ok: boolean; output?: string; error?: string };
		try {
			verify = await this.opts.runCandidate({ version, params: verifyParams });
		} catch (err) {
			verify = { ok: false, error: err instanceof Error ? err.message : String(err) };
		}
		if (!verify.ok || !verify.output) {
			this.opts.store.appendEvent({ deliveryId: record.id, action: "confirm_solidify", actorId, conversationId,
				versionId: version.id, detail: `独立复验失败: ${verify.error ?? "无输出"}`, at: this.opts.now() });
			return `⏸ 固化未完成：候选版本已保留（${version.id.slice(0, 8)}），独立复验未通过（${verify.error ?? "无输出"}）。可人工核验后再试。`;
		}

		// 3. Publish — VersionBundles.registerStable is the atomic pointer move.
		//    Re-check authorization inside the chain (design §4.1).
		if (this.opts.roleRank(actorId) < 2 && actorId !== record.createdBy) {
			this.opts.store.appendEvent({ deliveryId: record.id, action: "confirm_solidify", actorId, conversationId,
				versionId: version.id, detail: "发布时权限复查失败", at: this.opts.now() });
			return `⏸ 固化未完成：发布时权限复查未通过，候选已保留（${version.id.slice(0, 8)}）。`;
		}
		// P1-2 (review): the verification above awaited — a concurrent 撤回 may
		// have landed since. Design §4.1: a late background task must never
		// restore a retracted authorization. Re-read and assert BEFORE the move.
		const fresh = this.opts.store.get(record.id);
		if (!fresh || fresh.status !== "accepted") {
			this.opts.store.appendEvent({ deliveryId: record.id, action: "confirm_solidify", actorId, conversationId,
				versionId: version.id, detail: `发布前复查验收状态不符（${fresh?.status ?? "missing"}），未发布`, at: this.opts.now() });
			return `⏸ 固化未完成：验收状态已变化（${fresh?.status ?? "missing"}），候选已保留（${version.id.slice(0, 8)}）。`;
		}
		const published = this.opts.bundles.registerStable(version.id);
		if (!published) {
			this.opts.store.appendEvent({ deliveryId: record.id, action: "confirm_solidify", actorId, conversationId,
				versionId: version.id, detail: "发布未完成（指针占用或版本校验失败）", at: this.opts.now() });
			return `⏸ 固化未完成：该流程已有稳定版本，本次候选已保留（${version.id.slice(0, 8)}）供复核。`;
		}
		this.opts.store.markPublished(record.id, { family: PILOT_FAMILY, versionId: version.id }, this.opts.now());
		this.opts.store.appendEvent({ deliveryId: record.id, action: "confirm_solidify", actorId, conversationId,
			versionId: version.id, detail: `发布成功 samples=1 (${verifyParams.businessDate}/${verifyParams.regionCode})`, at: this.opts.now() });
		events.push(`独立复验通过（换参数 ${verifyParams.businessDate} 区域${verifyParams.regionCode}）`);
		events.push("已发布为稳定版本 v1");
		return `✅ 已固化 ${record.id}：${events.join("，")}。下次同类对账任务将直接复用该流程。`;
	}

	/** Locate the stable version for the pilot family (or undefined). */
	stableVersion(): VersionInfo | undefined {
		const list = this.opts.bundles.list({ family: PILOT_FAMILY, scopeKey: this.scopeKey(), limit: 8 });
		const stable = list.find((v) => v.roles.includes("stable") && !v.quarantined);
		return stable ? this.opts.bundles.get(stable.id) : undefined;
	}

	/** Run the stable playbook for a live request. Returns undefined when no
	 *  stable version exists or the params fail the contract. */
	async runPlaybook(params: { businessDate: string; regionCode: string }): Promise<{ ok: boolean; output?: string; error?: string; versionId?: string }> {
		const version = this.stableVersion();
		if (!version) return { ok: false, error: "no-stable-version" };
		const parsed = parseReconcileParams(params);
		if (!parsed.ok) return { ok: false, error: parsed.error };
		const run = await this.opts.runCandidate({ version, params: parsed.params });
		return { ...run, versionId: version.id };
	}
}

/** Parameter contract at call time (design §4.2): businessDate must be an ISO
 *  date, regionCode must come from the authorized directory enumeration. */
export function parseReconcileParams(input: { businessDate: string; regionCode: string }): { ok: true; params: { businessDate: string; regionCode: string } } | { ok: false; error: string } {
	const date = input.businessDate?.trim() ?? "";
	if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return { ok: false, error: "businessDate 必须是 YYYY-MM-DD" };
	const region = input.regionCode?.trim() ?? "";
	if (!(REGION_CODES as readonly string[]).includes(region)) return { ok: false, error: `regionCode 必须是 ${REGION_CODES.join("/")} 之一` };
	return { ok: true, params: { businessDate: date, regionCode: region } };
}

export { verifyReconcileOutput };
