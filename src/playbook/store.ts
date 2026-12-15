/**
 * Confirmed-playbook persistence (phase 1): delivery/acceptance audit rows in
 * SQLite; the version ledger itself lives in VersionBundles.
 *
 * Deliberately its own module (design §4.4): acceptance semantics must not be
 * scattered across IM/Worker code. Events are append-only; delivery status
 * transitions are SQL-guarded (a stale UPDATE matches zero rows, never a
 * lost-update). Scopes bind a published flow to its ORIGIN (conversation),
 * so one tenant's retraction cannot retire another's (review P1).
 */
import { createHash, randomUUID } from "node:crypto";
import type { DB } from "../db/sqlite.js";
import type { AcceptanceAction, AcceptanceEvent, DeliveryRecord, DeliveryStatus } from "./types.js";

export interface PilotParamsLite { businessDate: string; regionCode: string }

/** Deterministic origin scope (design §4.1: 范围默认为发起人；管理员可显式
 *  发布到本会话 → the conversation IS the sharing boundary in phase 1). */
export function originScopeKey(conversationId: string): string {
	return "conv:" + createHash("sha256").update(conversationId).digest("hex").slice(0, 16);
}

function mapRow(r: Record<string, unknown>): DeliveryRecord {
	let params: PilotParamsLite | null = null;
	if (typeof r.params === "string" && r.params) {
		try {
			const p = JSON.parse(r.params) as Record<string, unknown>;
			if (typeof p.businessDate === "string" && typeof p.regionCode === "string") {
				params = { businessDate: p.businessDate, regionCode: p.regionCode };
			}
		} catch { /* stored params are advisory; malformed → null */ }
	}
	return {
		id: r.id as string,
		runId: r.run_id as string,
		sourceConversation: r.source_conversation as string,
		createdBy: r.created_by as string,
		instructionHash: r.instruction_hash as string,
		resultHash: r.result_hash as string,
		family: (r.family as string) ?? null,
		versionId: (r.version_id as string) ?? null,
		publishedVersionId: (r.published_version_id as string) ?? null,
		scopeKey: (r.scope_key as string) ?? null,
		params,
		status: r.status as DeliveryStatus,
		acceptedBy: (r.accepted_by as string) ?? null,
		acceptedAt: (r.accepted_at as number) ?? null,
		createdAt: r.created_at as number,
		updatedAt: r.updated_at as number,
	};
}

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
			published_version_id TEXT,
			scope_key TEXT,
			params TEXT,
			status TEXT NOT NULL,
			accepted_by TEXT,
			accepted_at INTEGER,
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
			message_id TEXT,
			at INTEGER NOT NULL
		);
		CREATE INDEX IF NOT EXISTS idx_pb_events_delivery ON pb_events(delivery_id, at);
		CREATE UNIQUE INDEX IF NOT EXISTS idx_pb_events_msg ON pb_events(message_id, delivery_id, action) WHERE message_id IS NOT NULL;`);
		this.migrateLegacy();
	}

	/** Pre-existing databases (the first cut shipped without the new columns):
	 *  additive ALTERs only, never destructive. */
	private migrateLegacy(): void {
		const cols = new Set((this.db.prepare("PRAGMA table_info(pb_deliveries)").all() as { name: string }[]).map((r) => r.name));
		if (!cols.has("published_version_id")) this.db.exec("ALTER TABLE pb_deliveries ADD COLUMN published_version_id TEXT");
		if (!cols.has("scope_key")) this.db.exec("ALTER TABLE pb_deliveries ADD COLUMN scope_key TEXT");
		if (!cols.has("params")) this.db.exec("ALTER TABLE pb_deliveries ADD COLUMN params TEXT");
		const ecols = new Set((this.db.prepare("PRAGMA table_info(pb_events)").all() as { name: string }[]).map((r) => r.name));
		if (ecols.has("message_id")) return;
		this.db.exec("ALTER TABLE pb_events ADD COLUMN message_id TEXT");
		this.db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_pb_events_msg ON pb_events(message_id, delivery_id, action) WHERE message_id IS NOT NULL");
	}

	private row(id: string): DeliveryRecord | undefined {
		// Rows arrive with snake_case column names (better-sqlite3 raw rows) — they
		// MUST go through mapRow; a direct cast silently yielded undefined
		// camelCase fields (a test caught the visibility check always failing).
		const raw = this.db.prepare("SELECT * FROM pb_deliveries WHERE id = ?").get(id) as Record<string, unknown> | undefined;
		return raw ? mapRow(raw) : undefined;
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
		params?: PilotParamsLite | null;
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
			publishedVersionId: null,
			scopeKey: null,
			params: input.params ?? null,
			status: "registered",
			acceptedBy: null,
			acceptedAt: null,
			createdAt: input.now,
			updatedAt: input.now,
		};
		this.db.prepare(`INSERT INTO pb_deliveries
			(id, run_id, source_conversation, created_by, instruction_hash, result_hash, family, version_id, published_version_id, scope_key, params, status, accepted_by, accepted_at, created_at, updated_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, NULL, NULL, ?, ?)`)
			.run(record.id, record.runId, record.sourceConversation, record.createdBy, record.instructionHash, record.resultHash,
				record.family, record.versionId, record.params ? JSON.stringify(record.params) : null, record.status, record.createdAt, record.updatedAt);
		return record;
	}

	/** Mark the real push outcome. Only a CONFIRMED receipt opens acceptance
	 *  (review P1: unknown receipts stay 待核对 — handled by the caller, which
	 *  simply does not call this for them). */
	markDelivered(id: string, ok: boolean, now: number): DeliveryRecord | undefined {
		this.db.prepare(`UPDATE pb_deliveries SET status = ?, updated_at = ? WHERE id = ? AND status = 'registered'`)
			.run(ok ? "delivered" : "delivery_failed", now, id);
		return this.row(id);
	}

	get(id: string): DeliveryRecord | undefined {
		return this.row(id);
	}

	isOpenForAcceptance(r: DeliveryRecord): boolean {
		return r.status === "delivered";
	}

	/** Accept. Idempotent: re-confirming an already-accepted record echoes the
	 *  existing state (duplicate=true) — the SERVICE decides whether a repeat
	 *  固化 continues the publish chain (two-step flow, review P0-1). */
	accept(input: { id: string; actorId: string; conversationId: string; solidify: boolean; now: number }): { record: DeliveryRecord; duplicate: boolean } | undefined {
		const r = this.row(input.id);
		if (!r) return undefined;
		if (r.status === "accepted") return { record: r, duplicate: true };
		if (r.status !== "delivered") return undefined;
		this.db.prepare(`UPDATE pb_deliveries SET status = 'accepted', accepted_by = ?, accepted_at = ?, updated_at = ?
			WHERE id = ? AND status = 'delivered'`).run(input.actorId, input.now, input.now, input.id);
		const updated = this.row(input.id)!;
		this.appendEvent({ deliveryId: input.id, action: input.solidify ? "confirm_solidify" : "confirm",
			actorId: input.actorId, conversationId: input.conversationId, detail: input.solidify ? "固化授权" : "验收确认", at: input.now });
		return { record: updated, duplicate: false };
	}

	/** Retract: NEW audit event; published-flow retirement is the SERVICE's
	 *  job (it must check pointer identity before touching versions). */
	retract(input: { id: string; actorId: string; conversationId: string; reason: string; now: number }): { record: DeliveryRecord; duplicate: boolean } | undefined {
		const r = this.row(input.id);
		if (!r) return undefined;
		if (r.status === "retracted") return { record: r, duplicate: true };
		if (r.status !== "accepted" && r.status !== "delivered") return undefined;
		this.db.prepare(`UPDATE pb_deliveries SET status = 'retracted', updated_at = ? WHERE id = ? AND status IN ('delivered','accepted')`)
			.run(input.now, input.id);
		const updated = this.row(input.id)!;
		this.appendEvent({ deliveryId: input.id, action: "retract", actorId: input.actorId,
			conversationId: input.conversationId, detail: input.reason, at: input.now });
		return { record: updated, duplicate: false };
	}

	/** P1-1: bind the delivery to the flow IT published (guarded: only an
	 *  accepted record can carry a publish; re-publish attempts on a record
	 *  that already published must be refused by the caller BEFORE this). */
	markPublished(id: string, published: { family: string; scopeKey: string; versionId: string }, now: number): DeliveryRecord | undefined {
		this.db.prepare(`UPDATE pb_deliveries SET family = ?, published_version_id = ?, scope_key = ?, updated_at = ?
			WHERE id = ? AND status = 'accepted' AND published_version_id IS NULL`)
			.run(published.family, published.versionId, published.scopeKey, now, id);
		return this.row(id);
	}

	/** Latest published, still-active flow version for a scope (any delivery). */
	lastPublished(scopeKey: string): DeliveryRecord | undefined {
		const r = this.db.prepare(`SELECT * FROM pb_deliveries WHERE scope_key = ? AND published_version_id IS NOT NULL
			ORDER BY updated_at DESC LIMIT 1`).get(scopeKey) as Record<string, unknown> | undefined;
		return r ? mapRow(r) : undefined;
	}

	appendEvent(input: {
		deliveryId: string; action: AcceptanceAction; actorId: string; conversationId: string;
		versionId?: string | null; detail: string; messageId?: string | null; at: number;
	}): AcceptanceEvent | null {
		const event: AcceptanceEvent = {
			id: randomUUID(), deliveryId: input.deliveryId, action: input.action, actorId: input.actorId,
			conversationId: input.conversationId, versionId: input.versionId ?? null, detail: input.detail,
			messageId: input.messageId ?? null, at: input.at,
		};
		try {
			this.db.prepare(`INSERT INTO pb_events (id, delivery_id, action, actor_id, conversation_id, version_id, detail, message_id, at)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
				.run(event.id, event.deliveryId, event.action, event.actorId, event.conversationId, event.versionId, event.detail, event.messageId, event.at);
			return event;
		} catch (err) {
			// The UNIQUE(message_id, delivery_id, action) index IS the idempotency
			// gate: a redelivered inbound message must not re-run the chain.
			if (String((err as Error).message).includes("UNIQUE")) return null;
			throw err;
		}
	}

	/** Whether the verify+publish chain already completed for this delivery. */
	hasVerifyReceipt(deliveryId: string, versionId: string): boolean {
		const r = this.db.prepare(`SELECT 1 AS x FROM pb_events WHERE delivery_id = ? AND version_id = ?
			AND action = 'confirm_solidify' AND detail LIKE '独立复验通过%' LIMIT 1`).get(deliveryId, versionId) as { x: number } | undefined;
		return !!r;
	}

	/** Statistics (design §5 归因链): acceptance-semantic actions never live here. */
	logStat(input: { stage: "attempt" | "select" | "invoke" | "fallback"; conversationId: string; detail: string; runId?: string; now: number }): void {
		this.db.prepare(`INSERT INTO pb_events (id, delivery_id, action, actor_id, conversation_id, version_id, detail, message_id, at)
			VALUES (?, '', ?, 'system', ?, ?, ?, NULL, ?)`)
			.run(randomUUID(), input.stage, input.conversationId, input.runId ?? null, input.detail, input.now);
	}

	stats(): Record<string, number> {
		const rows = this.db.prepare("SELECT action, COUNT(*) AS n FROM pb_events WHERE actor_id = 'system' GROUP BY action").all() as { action: string; n: number }[];
		const out: Record<string, number> = {};
		for (const r of rows) out[r.action] = r.n;
		return out;
	}

	eventsFor(deliveryId: string): AcceptanceEvent[] {
		// SAFETY: pb_events columns mirror AcceptanceEvent 1:1 (snake_case → camel).
		const rows = this.db.prepare("SELECT * FROM pb_events WHERE delivery_id = ? ORDER BY at ASC").all(deliveryId) as Record<string, unknown>[];
		return rows.map((r) => ({
			id: r.id as string, deliveryId: r.delivery_id as string, action: r.action as AcceptanceAction,
			actorId: r.actor_id as string, conversationId: r.conversation_id as string,
			versionId: (r.version_id as string) ?? null, detail: r.detail as string,
			messageId: (r.message_id as string) ?? null, at: r.at as number,
		}));
	}
}
