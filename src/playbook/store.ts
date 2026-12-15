/**
 * Confirmed-playbook persistence (phase 1): delivery/acceptance audit rows in
 * SQLite + the version ledger delegated to VersionBundles.
 *
 * Deliberately its own module (design §4.4): acceptance semantics must not be
 * scattered across IM/Worker code. The store is append-only for events; the
 * delivery row's status transitions are guarded (accepted → retracted only;
 * no un-retract).
 */
import { createHash, randomUUID } from "node:crypto";
import type { DB } from "../db/sqlite.js";
import type { AcceptanceAction, AcceptanceEvent, DeliveryRecord, DeliveryStatus } from "./types.js";

const OPEN_FOR_ACCEPTANCE: ReadonlySet<DeliveryStatus> = new Set(["delivered"]);

export class PlaybookStore {
	private readonly db: DB;
	constructor(db: DB) {
		this.db = db;
		db.exec(`CREATE TABLE IF NOT EXISTS pb_deliveries (
			id TEXT PRIMARY KEY,
			run_id TEXT NOT NULL,
			source_conversation TEXT NOT NULL,
			created_by TEXT NOT NULL,
			instruction_hash TEXT NOT NULL,
			result_hash TEXT NOT NULL,
			family TEXT,
			version_id TEXT,
			status TEXT NOT NULL,
			accepted_by TEXT,
			accepted_at INTEGER,
			scope TEXT,
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL
		);
		CREATE INDEX IF NOT EXISTS idx_pb_deliveries_conv ON pb_deliveries(source_conversation, created_at);
		CREATE TABLE IF NOT EXISTS pb_events (
			id TEXT PRIMARY KEY,
			delivery_id TEXT NOT NULL,
			action TEXT NOT NULL,
			actor_id TEXT NOT NULL,
			conversation_id TEXT NOT NULL,
			version_id TEXT,
			detail TEXT NOT NULL,
			at INTEGER NOT NULL
		);
		CREATE INDEX IF NOT EXISTS idx_pb_events_delivery ON pb_events(delivery_id, at);`);
	}

	private row(id: string): DeliveryRecord | undefined {
		// Rows arrive with snake_case column names (better-sqlite3 raw rows) — they
		// MUST go through toRecord; a direct cast silently yielded undefined
		// camelCase fields (test caught a visibility check always failing).
		const raw = this.db.prepare("SELECT * FROM pb_deliveries WHERE id = ?").get(id) as Record<string, unknown> | undefined;
		return raw ? PlaybookStore.toRecord(raw) : undefined;
	}

	private static toRecord(r: Record<string, unknown>): DeliveryRecord {
		return {
			id: r.id as string,
			runId: r.run_id as string,
			sourceConversation: r.source_conversation as string,
			createdBy: r.created_by as string,
			instructionHash: r.instruction_hash as string,
			resultHash: r.result_hash as string,
			family: (r.family as string) ?? null,
			versionId: (r.version_id as string) ?? null,
			status: r.status as DeliveryStatus,
			acceptedBy: (r.accepted_by as string) ?? null,
			acceptedAt: (r.accepted_at as number) ?? null,
			scope: (r.scope as DeliveryRecord["scope"]) ?? null,
			createdAt: r.created_at as number,
			updatedAt: r.updated_at as number,
		};
	}

	/** Mint a short, collision-checked result id (design: `/验收 R7K2 固化`). */
	private mintResultId(now: number): string {
		for (let i = 0; i < 8; i++) {
			const candidate = createHash("sha256").update(`${now}:${i}:${randomUUID()}`).digest("base64url")
				.replace(/[^A-Z2-9a-z]/g, "").slice(0, 4).toUpperCase();
			if (candidate.length !== 4) continue;
			const clash = this.db.prepare("SELECT 1 FROM pb_deliveries WHERE id = ?").get(`R${candidate}`);
			if (!clash) return `R${candidate}`;
		}
		// Astronomically unlikely; deterministic fallback keeps the flow alive.
		return `R${createHash("sha256").update(randomUUID()).digest("hex").slice(0, 4).toUpperCase()}`;
	}

	register(input: {
		runId: string;
		sourceConversation: string;
		createdBy: string;
		instruction: string;
		result: string;
		family?: string | null;
		versionId?: string | null;
		now: number;
	}): DeliveryRecord {
		const id = this.mintResultId(input.now);
		const record: DeliveryRecord = {
			id,
			runId: input.runId,
			sourceConversation: input.sourceConversation,
			createdBy: input.createdBy,
			instructionHash: createHash("sha256").update(input.instruction).digest("hex"),
			resultHash: createHash("sha256").update(input.result).digest("hex"),
			family: input.family ?? null,
			versionId: input.versionId ?? null,
			status: "registered",
			acceptedBy: null,
			acceptedAt: null,
			scope: null,
			createdAt: input.now,
			updatedAt: input.now,
		};
		this.db.prepare(`INSERT INTO pb_deliveries
			(id, run_id, source_conversation, created_by, instruction_hash, result_hash, family, version_id, status, accepted_by, accepted_at, scope, created_at, updated_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?)`)
			.run(record.id, record.runId, record.sourceConversation, record.createdBy, record.instructionHash, record.resultHash,
				record.family, record.versionId, record.status, record.scope, record.createdAt, record.updatedAt);
		return record;
	}

	/** Mark real delivery outcome. Only `ok:true` opens acceptance (design §4.1:
	 *  a failed/unknown push must never become an accepted delivery). */
	markDelivered(id: string, ok: boolean, now: number): DeliveryRecord | undefined {
		const r = this.row(id);
		if (!r || r.status !== "registered") return r;
		const status: DeliveryStatus = ok ? "delivered" : "delivery_failed";
		this.db.prepare("UPDATE pb_deliveries SET status = ?, updated_at = ? WHERE id = ? AND status = 'registered'").run(status, now, id);
		return this.row(id);
	}

	get(id: string): DeliveryRecord | undefined {
		return this.row(id);
	}

	/** The conversation's most recent delivered-but-not-yet-accepted record. */
	latestOpenFor(sourceConversation: string): DeliveryRecord | undefined {
		// SAFETY: row shape mirrors DeliveryRecord (snake_case columns mapped 1:1 by toRecord below).
		const r = this.db.prepare(`SELECT * FROM pb_deliveries WHERE source_conversation = ? AND status = 'delivered'
			ORDER BY created_at DESC LIMIT 1`).get(sourceConversation) as unknown as Record<string, unknown> | undefined;
		return r ? PlaybookStore.toRecord(r) : undefined;
	}

	/** Latest delivered record regardless of acceptance state (for idempotent re-send). */
	latestDeliveredFor(sourceConversation: string): DeliveryRecord | undefined {
		// SAFETY: row shape mirrors DeliveryRecord (mapped by toRecord below).
		const r = this.db.prepare(`SELECT * FROM pb_deliveries WHERE source_conversation = ? AND status IN ('delivered','accepted')
			ORDER BY created_at DESC LIMIT 1`).get(sourceConversation) as unknown as Record<string, unknown> | undefined;
		return r ? PlaybookStore.toRecord(r) : undefined;
	}

	isOpenForAcceptance(r: DeliveryRecord): boolean {
		return OPEN_FOR_ACCEPTANCE.has(r.status);
	}

	/** Accept. Idempotent: re-confirming an already-accepted record echoes state
	 *  without a second audit event. */
	accept(input: { id: string; actorId: string; conversationId: string; solidify: boolean; now: number }): { record: DeliveryRecord; duplicate: boolean } | undefined {
		const r = this.row(input.id);
		if (!r) return undefined;
		// Re-accepting an already-accepted delivery echoes the existing state
		// (idempotent re-send) instead of pretending the command failed.
		if (r.status === "accepted") return { record: r, duplicate: true };
		if (r.status !== "delivered") return undefined;
		const status: DeliveryStatus = "accepted";
		this.db.prepare(`UPDATE pb_deliveries SET status = ?, accepted_by = ?, accepted_at = ?, updated_at = ?
			WHERE id = ? AND status = 'delivered'`).run(status, input.actorId, input.now, input.now, input.id);
		const updated = this.row(input.id)!;
		this.appendEvent({ deliveryId: input.id, action: input.solidify ? "confirm_solidify" : "confirm",
			actorId: input.actorId, conversationId: input.conversationId, detail: input.solidify ? "固化授权" : "验收确认", at: input.now });
		return { record: updated, duplicate: false };
	}

	/** P1-1 (review): after a successful publish the delivery row must carry
	 *  the published family/versionId — otherwise a later retract can never
	 *  find the stable pointer to roll back. Guarded: only an accepted record
	 *  may be bound to a published version. */
	markPublished(id: string, published: { family: string; versionId: string }, now: number): DeliveryRecord | undefined {
		this.db.prepare(`UPDATE pb_deliveries SET family = ?, version_id = ?, updated_at = ?
			WHERE id = ? AND status = 'accepted'`).run(published.family, published.versionId, now, id);
		return this.row(id);
	}

	/** Retract: writes a NEW audit event, invalidates any pending publish, and
	 *  transitions the record to retracted (terminal). */
	retract(input: { id: string; actorId: string; conversationId: string; reason: string; now: number }): { record: DeliveryRecord; duplicate: boolean } | undefined {
		const r = this.row(input.id);
		if (!r) return undefined;
		if (r.status === "retracted") return { record: r, duplicate: true };
		if (r.status !== "accepted" && r.status !== "delivered") return undefined;
		this.db.prepare(`UPDATE pb_deliveries SET status = 'retracted', updated_at = ? WHERE id = ? AND status IN ('delivered','accepted')`).run(input.now, input.id);
		const updated = this.row(input.id)!;
		this.appendEvent({ deliveryId: input.id, action: "retract", actorId: input.actorId,
			conversationId: input.conversationId, detail: input.reason, at: input.now });
		return { record: updated, duplicate: false };
	}

	appendEvent(input: { deliveryId: string; action: AcceptanceAction; actorId: string; conversationId: string; versionId?: string | null; detail: string; at: number }): AcceptanceEvent {
		const event: AcceptanceEvent = {
			id: randomUUID(), deliveryId: input.deliveryId, action: input.action, actorId: input.actorId,
			conversationId: input.conversationId, versionId: input.versionId ?? null, detail: input.detail, at: input.at,
		};
		this.db.prepare(`INSERT INTO pb_events (id, delivery_id, action, actor_id, conversation_id, version_id, detail, at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
			.run(event.id, event.deliveryId, event.action, event.actorId, event.conversationId, event.versionId, event.detail, event.at);
		return event;
	}

	eventsFor(deliveryId: string): AcceptanceEvent[] {
		// SAFETY: pb_events columns mirror AcceptanceEvent 1:1 (snake_case → camel).
		const rows = this.db.prepare("SELECT * FROM pb_events WHERE delivery_id = ? ORDER BY at ASC").all(deliveryId) as unknown as Record<string, unknown>[];
		return rows.map((r) => ({
			id: r.id as string, deliveryId: r.delivery_id as string, action: r.action as AcceptanceAction,
			actorId: r.actor_id as string, conversationId: r.conversation_id as string,
			versionId: (r.version_id as string) ?? null, detail: r.detail as string, at: r.at as number,
		}));
	}
}
