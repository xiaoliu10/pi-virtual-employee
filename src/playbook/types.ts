/**
 * Confirmed-playbook (人工验收驱动流程固化) shared types — phase 1.
 *
 * Design: docs/design/confirmed-playbook-reinforcement.md §4. The phase-1 slice
 * is ONE pilot family (read-only reconciliation summary) driven by a
 * human-reviewed controlled package. Nothing here auto-generates executable
 * content from trajectories — that is slice 2.
 *
 * State model (design §4.4):
 *   delivery (登记) → delivered (真实送达) → accepted (人工验收)
 *   → verified (独立复验) → published (稳定版本) ; retraction at any point
 *   after acceptance writes a NEW audit event and invalidates the publish.
 */

export type DeliveryStatus =
	| "registered"   // result settled, id minted, awaiting real push
	| "delivered"    // IM push returned ok:true — acceptance is now open
	| "delivery_failed" // push returned ok:false — acceptance stays closed
	| "accepted"     // 人工验收 (固化 or plain)
	| "retracted";   // 撤回 — new audit event, pending publish invalidated

export type AcceptanceAction = "confirm" | "confirm_solidify" | "retract";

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
	/** VersionBundles version pinned for THIS run, when the run reused one. */
	versionId: string | null;
	status: DeliveryStatus;
	acceptedBy: string | null;
	acceptedAt: number | null;
	scope: "originator" | null;
	createdAt: number;
	updatedAt: number;
}

export interface AcceptanceEvent {
	id: string;
	deliveryId: string;
	action: AcceptanceAction;
	actorId: string;
	conversationId: string;
	/** Set for publish outcomes; sha256 of the staged bundle content. */
	versionId: string | null;
	detail: string;
	at: number;
}

export interface AcceptanceDecision {
	ok: boolean;
	reply: string;
	event?: AcceptanceEvent;
}

/** What the IM manager needs from the playbook service — kept narrow so the
 *  manager never depends on the whole service. */
export interface PlaybookAcceptanceView {
	handleAcceptance(input: {
		rawArg: string;
		actor: { senderId: string; chatType: "single" | "group" } | undefined;
		conversationId: string;
	}): Promise<string>;
}

/** Registry of the pilot family — one family, matched narrowly. */
export const PILOT_FAMILY = "reconciliation-report";
