/**
 * Confirmed-playbook (人工验收驱动流程固化) shared types — phase 1.
 *
 * Design: docs/design/confirmed-playbook-reinforcement.md §4 (PR #265). The
 * phase-1 slice is ONE pilot family (read-only reconciliation summary) driven
 * by a human-reviewed controlled template. Nothing here auto-generates
 * executable content from trajectories — that is slice 2.
 *
 * State model (design §4.4):
 *   delivery (登记) → delivered (真实送达) → accepted (人工验收)
 *   → verified (独立复验) → published (稳定发布) ; retraction after acceptance
 *   writes a NEW audit event and invalidates/retires the published flow.
 */

export type DeliveryStatus =
	| "registered"      // result settled, id minted, awaiting real push
	| "delivered"       // push confirmed (ok:true / ledger-skipped) — acceptance opens
	| "delivery_failed" // push reported failure — acceptance stays closed
	| "accepted"        // 人工验收 (固化 or plain)
	| "retracted";      // 撤回 — new audit event, published flow retired

export type AcceptanceAction =
	| "confirm" | "confirm_solidify" | "retract"
	// Statistics-only rows (design §5 归因链计数): never acceptance semantics.
	| "attempt" | "select" | "invoke" | "fallback";

export interface DeliveryRecord {
	id: string;
	/** Worker task row id (runId). */
	runId: string;
	sourceConversation: string;
	createdBy: string;
	instructionHash: string;
	/** sha256 of the settled result text — the evidence identity. */
	resultHash: string;
	family: string | null;
	/** VersionBundles version REUSED by this run (null for ordinary runs). */
	versionId: string | null;
	/** Version this delivery's 固化 published (null until published). Distinct
	 *  from versionId: retracting a REUSE delivery must not retire someone
	 *  else's flow (review P1). */
	publishedVersionId: string | null;
	/** Origin-scope key for the published flow (conversation-isolated). */
	scopeKey: string | null;
	/** Parsed pilot params of the originating request, when family-matched. */
	params: { businessDate: string; regionCode: string } | null;
	status: DeliveryStatus;
	acceptedBy: string | null;
	acceptedAt: number | null;
	createdAt: number;
	updatedAt: number;
}

export interface AcceptanceEvent {
	id: string;
	deliveryId: string;
	action: AcceptanceAction;
	actorId: string;
	conversationId: string;
	/** Set for publish/verify outcomes; sha256 of the staged bundle content. */
	versionId: string | null;
	detail: string;
	/** Platform message id dedup key (repeat-delivery of the SAME inbound
	 *  message must not re-run the publish chain). */
	messageId: string | null;
	at: number;
}

/** Registry of the pilot family — one family, matched narrowly. */
export const PILOT_FAMILY = "reconciliation-report";
