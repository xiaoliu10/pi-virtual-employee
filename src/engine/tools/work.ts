/** Source-scoped work administration and scheduler-only working memory. */
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { bool, lit, num, obj, opt, str, union } from "@earendil-works/pi-schema";
import type { WorkItemStore } from "../../db/work-item-store.js";
import { WORK_FIELD_MAX_CHARS } from "../../db/work-item-store.js";
import type { ConfigStore } from "../../db/config-store.js";
import { isExplicitConfirmation, type ActorContext } from "./admin.js";
import { isDeclaredAdmin, isOwner } from "../../security/permissions.js";
import { MIN_NEXT_CHECK_MIN, MIN_NEXT_CHECK_MS, parseNextCheck } from "../../scheduler/work.js";

function fmtTime(ms: number | null): string {
	return ms ? new Date(ms).toLocaleString("zh-CN", { hour12: false }) : "—";
}

const STATUS_LABEL: Record<string, string> = {
	proposed: "待确认提案",
	queued: "已确认待开工",
	working: "执行中",
	waiting_human: "等待管理员恢复",
	scheduled: "按计划跟进",
	done: "已完成",
	cancelled: "已取消",
};

// InboundActor.channel uses the adapter name, not the conversation prefix.
const IM_PREFIX: Readonly<Record<string, string>> = {
	dingtalk: "dt:",
	feishu: "feishu:",
	wecom: "wecom:",
	echo: "echo:",
};

type VerifiedActor = NonNullable<ActorContext>;

function verifiedIMActor(actor: ActorContext, conversationId: string): actor is VerifiedActor {
	if (!actor || typeof actor.senderId !== "string" || !actor.senderId.trim()) return false;
	if (actor.chatType !== "single" && actor.chatType !== "group") return false;
	if (typeof actor.channel !== "string" || !Object.hasOwn(IM_PREFIX, actor.channel)) return false;
	const prefix = IM_PREFIX[actor.channel];
	return !!prefix && conversationId.startsWith(prefix) && conversationId.length > prefix.length;
}

/** Defaults never grant unattended work authority; a named admin must still be admin live. */

/** Next step for a stale/direct notebook call outside its owning work window.
 * Keep the gate closed: the absence of a work:<id> means no unambiguous task
 * to mutate. The guidance names the surface that DOES own this context. */
function nonWorkConversationRefusal(conversationId: string): string {
	const gate = "manage_work 只能在对应自主任务的工作会话（work:<id>）中使用。";
	if (conversationId.startsWith("sched:")) {
		return `${gate}\n当前是定时任务执行会话，不是 work_items 自主任务；进展、发现和结论应写在本轮收尾文本，由当前任务会话历史保留。不要重试本工具，也不要为记录进展另建任务；需要自主任务时请管理员在来源 IM 会话用 manage_work_items 创建。`;
	}
	if (conversationId.startsWith("worker:")) {
		return `${gate}\n当前是聊天派生的后台 worker，不是 work:<id> 工作窗口；请把结果写在本轮收尾文本，由来源会话接收。不要重试本工具或借它修改其他任务；需要持续跟进时由管理员在来源 IM 会话安排。`;
	}
	if (conversationId.startsWith("dt:") || conversationId.startsWith("feishu:") || conversationId.startsWith("wecom:") || conversationId.startsWith("echo:")) {
		return `${gate}\n当前是普通 IM 会话，没有对应的 work:<id> 工作窗口。需要查询或管理自主任务时，用 manage_work_items 并明确任务 id；不要用 manage_work 代替任务管理，也不要重试本工具。`;
	}
	return `${gate}\n当前会话无法确定要修改的自主任务，请勿重试；请在对应 work:<id> 工作窗口内记录，或由管理员在来源 IM 会话用 manage_work_items 管理任务。`;
}

function failure(reason: string) {
	return {
		content: [{ type: "text" as const, text: `⛔ ${reason}` }],
		details: { ok: false, refused: true, reason },
	};
}

const REWRITE_FIELDS = [
	{ key: "title", label: "标题", limit: 80 },
	{ key: "goal", label: "目标", limit: 2000 },
	// Aligned with the DB storage ceiling (single source WORK_FIELD_MAX_CHARS):
	// a 1000-char tool cap below the 8000-char row silently rejected long autonomous-task
	// conditions the field was built to hold (field Nova 2026-12-03).
	{ key: "conditions", label: "执行条件", limit: WORK_FIELD_MAX_CHARS },
] as const;

type Rewrite = { field: "title" | "goal" | "conditions"; label: string; value: string };

/** Collect admin rewrites (title/goal/conditions) from tool params. Every
 * provided field is validated up front so callers can apply all-or-nothing. */
import { sanitizeWorkItemTitle } from "../progress.js";

function titleParam(p: { title?: string }): string {
	return sanitizeWorkItemTitle(p.title ?? "", 80);
}

function addedPollingMinutes(before: string, after: string): number | undefined {
	const pattern = /(?:每(?:隔)?\s*(\d+)\s*分钟(?:\s*(?:跟进|执行|巡检|复查)(?:一次)?|\s*一次(?:跟进|执行|巡检|复查)?)|(?:跟进|执行|巡检|复查)(?:间隔|频率)(?:改为|为|是|改成)?\s*(\d+)\s*分钟)/g;
	const existing = Array.from(before.matchAll(pattern), m => m[0]);
	for (const match of after.matchAll(pattern)) {
		const index = existing.indexOf(match[0]);
		if (index < 0) return Number(match[1] ?? match[2]);
		existing.splice(index, 1);
	}
	return undefined;
}

function collectRewrites(p: { title?: string; goal?: string; conditions?: string }): { fields: Rewrite[] } | { failure: string } {
	const fields: Rewrite[] = [];
	for (const { key, label, limit } of REWRITE_FIELDS) {
		const raw = p[key];
		if (raw === undefined) continue;
		if (typeof raw !== "string") return { failure: `${label}必须是文本。` };
		const value = raw.trim();
		if (!value) return { failure: `修改后的${label}不能为空；不修改请省略该参数。` };
		if (value.length > limit) return { failure: `修改后的${label}不能超过 ${limit} 字。` };
		fields.push({ field: key, label, value });
	}
	return { fields };
}

/** Walk an item's origin chain (work:<parent> -> parent.origin_conversation -> ...)
 * and report whether conversationId sits on it. Mirrors resolvePushTarget
 * semantics: max 10 hops -- the cap doubles as the cycle guard. Used to let the
 * chain-root IM conversation manage derived one-shot tasks (review P2-1: their
 * origin_conversation is a work: id nobody can speak as, so the promised
 * "reply in the source conversation" resume path was unreachable). */
function chainIncludes(
	item: { origin_conversation: string | null },
	conversationId: string,
	getItem: (id: string) => { origin_conversation: string | null } | undefined,
): boolean {
	let cursor = item.origin_conversation;
	for (let hop = 0; cursor && hop < 10; hop++) {
		if (cursor === conversationId) return true;
		if (!cursor.startsWith("work:")) return false;
		cursor = getItem(cursor.slice(5))?.origin_conversation ?? null;
	}
	return false;
}

/** Resolve an item's root IM conversation by walking the origin chain
 * (work:<parent> -> parent.origin_conversation -> ...). Returns null when the
 * chain ends without an IM conversation or exceeds 10 hops (cycle guard). */
function walkOrigin(
	item: { origin_conversation: string | null },
	getItem: (id: string) => { origin_conversation: string | null } | undefined,
): string | null {
	let cursor = item.origin_conversation;
	for (let hop = 0; cursor && hop < 10; hop++) {
		if (!cursor.startsWith("work:")) {
			const target = cursor;
			return Object.values(IM_PREFIX).some((prefix) => target.startsWith(prefix)) ? target : null;
		}
		cursor = getItem(cursor.slice(5))?.origin_conversation ?? null;
	}
	return null;
}

/** request_human throttle (field 2026-11-13): one outstanding ask per item per
 * 30min — an unattended window retrying a login must not spam the admin chat. */
const HUMAN_REQUEST_THROTTLE_MS = 30 * 60_000;
const humanRequests = new WeakMap<WorkItemStore, Map<string, { sentAt?: number; inFlight: boolean }>>();

function lessonsOf(raw: string | null): string[] {
	try {
		const parsed: unknown = raw ? JSON.parse(raw) : [];
		return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === "string") : [];
	} catch {
		return [];
	}
}

export function createWorkTools(deps: {
	workItems: WorkItemStore;
	/** Deliver a message to an IM conversation (the human-request channel of
	 * request_human). Resolution of the origin chain stays inside this module. */
	pushToOrigin?: (conversationId: string, text: string) => Promise<{ ok: boolean; error?: string }>;
	/** False means the persisted queued item will be picked up by the runner later. */
	fireItem: (id: string) => boolean;
	/** Optional immediate executor abort. The runner must also honor persisted cancellation. */
	cancelItem?: (id: string) => void | Promise<void>;
	/** Reclaim background processes owned by this item's window(s). Runs on
	 * cancel even when no turn is active (review P2-2 2026-11-06). */
	reclaimBackground?: (id: string) => void;
	/** Mining delivers proposals to their source conversations, never creates confirmed work. */
	mine: (opts: { maxProposals?: number }) => Promise<{ proposals: { title: string; goal: string; evidence: string; conditions: string; originConversation: string | null; id: string }[]; scanned: number; error?: string }>;
	config: ConfigStore;
	resolveActor: (conversationId: string) => ActorContext;
	conversationId: string;
}): AgentTool[] {
	const { workItems, fireItem, mine, config, resolveActor, conversationId } = deps;

	// Unlike the shared settings/admin gate, work confirmation is valid in its
	// source group too. Identity comes only from verified inbound metadata.
	function adminGate(actor: ActorContext, needConfirmation: boolean) {
		if (!verifiedIMActor(actor, conversationId)) {
			return failure("自主任务管理需要来源 IM 单聊或群聊中经过平台验证的发送者身份；定时任务和无身份会话不能确认或恢复工作。");
		}
		if (!isDeclaredAdmin(config, actor.senderId)) return failure("此操作需要当前管理员权限，创建人或默认角色不能代替管理员授权。");
		// 管理员完全访问模式：确认创建口令也一并豁免（管理员身份即授权）。
		if (needConfirmation && config.all().security.adminFullAccess !== true && (typeof actor.text !== "string" || !isExplicitConfirmation(actor.text))) {
			return failure("请管理员在任务来源会话的当前消息中明确确认（如「确认创建」）。");
		}
		return { actor };
	}

	const manageWork: AgentTool = {
		name: "manage_work",
		label: "自主任务笔记",
		description:
			"仅在当前自主任务的 work:<id> 工作窗口内使用；需要该任务创建管理员的有效调度身份且任务正在执行。" +
			"action=set_conditions：记录执行条件/时间窗/依赖；action=add_lesson：记录踩坑；action=set_progress：更新进展。" +
			"这三个动作只是任务笔记，跨窗口保留但【不会推送给任何人】；要交付给来源会话的报告或结论，写在窗口收尾正文（最后一条不调用工具的文本）里。" +
			"需要人工介入（验证码、授权、凭据、资源）时用 action=request_human：向任务来源会话的管理员推送一条请求，30 分钟节流防刷屏。" +
			"收到投递成功回执后停止依赖该人工输入的重试，不要重复发送短信使验证码失效；等待人工用 [[NEED_HUMAN]] 收尾，管理员在来源会话答复后恢复任务。不得用 set_progress 冒充已请求人工。",
		parameters: obj({
			action: union([lit("set_conditions"), lit("add_lesson"), lit("set_progress"), lit("request_human")]),
			content: str({ description: "要记录的内容，简明具体；request_human 时为给管理员的请求说明（需要什么、为什么、怎么给）" }),
		}, { open: true }),
		async execute(_toolCallId, params) {
			const p = params as { action: "set_conditions" | "add_lesson" | "set_progress" | "request_human"; content: string };
			const itemId = conversationId.startsWith("work:") ? conversationId.slice(5) : "";
			if (!itemId) return failure(nonWorkConversationRefusal(conversationId));
			const actor = resolveActor(conversationId);
			if (!actor || actor.channel !== "scheduler" || actor.chatType !== "single" ||
				typeof actor.senderId !== "string" || !actor.senderId.trim()) {
				return failure("工作笔记需要经过验证的任务调度身份。");
			}
			const item = workItems.get(itemId);
			if (!item || item.status !== "working" || !item.created_by || actor.senderId !== item.created_by ||
				!isDeclaredAdmin(config, item.created_by)) {
				return failure("只能记录当前正在执行的自主任务，且调度身份必须匹配仍有管理员权限的创建人。");
			}
			if (!["set_conditions", "add_lesson", "set_progress", "request_human"].includes(p.action)) return failure("未知的笔记操作。");
			const content = typeof p.content === "string" ? p.content.trim() : "";
			if (!content) return failure("内容不能为空。");
			if (p.action === "request_human") {
				// Notes are not delivery. Only an acknowledged push may report success
				// or consume the notification budget; rejected/throwing sends may retry.
				const refuse = (reason: string) => {
					console.warn(`[work] human request not delivered: item=${itemId} reason=${reason}`);
					return failure(reason);
				};
				const origin = walkOrigin(item, (id) => workItems.get(id));
				if (!origin) return refuse("无法解析任务来源 IM 会话（来源为空、无效、过深或成环）。");
				if (!deps.pushToOrigin) return refuse("当前部署未接通来源会话推送通道，人工请求无法投递。");
				let requests = humanRequests.get(workItems);
				if (!requests) { requests = new Map(); humanRequests.set(workItems, requests); }
				const now = Date.now();
				for (const [id, state] of requests) {
					if (!state.inFlight && now - (state.sentAt ?? 0) >= HUMAN_REQUEST_THROTTLE_MS) requests.delete(id);
				}
				const prior = requests.get(itemId);
				if (prior?.inFlight) return refuse("同一任务的人工请求正在发送，请等待发送结果。");
				if (prior?.sentAt !== undefined) {
					const waitMin = Math.ceil((prior.sentAt + HUMAN_REQUEST_THROTTLE_MS - now) / 60_000);
					return refuse(`人工请求已发出（节流中，约 ${waitMin} 分钟后可再次请求）。不要重复发送短信使当前验证码失效。`);
				}
				requests.set(itemId, { inFlight: true });
				try {
					const result = await deps.pushToOrigin(origin, `⏸ 自主任务「${item.title}」需要人工介入：\n${content}`);
					if (result?.ok !== true) throw new Error(result?.error || "推送通道未确认投递成功");
				} catch (err) {
					requests.delete(itemId);
					return refuse(`人工请求推送失败，尚未确认送达：${err instanceof Error ? err.message : String(err)}`);
				}
				requests.set(itemId, { sentAt: Date.now(), inFlight: false });
				console.log(`[work] human request pushed: item=${itemId} origin=${origin}`);
				return {
					content: [{ type: "text", text: "已向来源会话推送人工介入请求。停止依赖该验证码的登录重试，不要重新发送短信使当前验证码失效；等待人工时用 [[NEED_HUMAN]] 收尾，管理员在来源会话答复后恢复任务。" }],
					details: { ok: true, pushed: true, origin },
				};
			}
			const updated = p.action === "add_lesson"
				? workItems.addLesson(itemId, content)
				: workItems.setField(itemId, p.action, content);
			if (!updated) return failure("记录失败，自主任务可能已停止。");
			const label = p.action === "set_conditions" ? "执行条件" : p.action === "add_lesson" ? "踩坑记录" : "进展";
			return {
				content: [{ type: "text", text: `已记录到自主任务「${item.title}」的${label}（共 ${lessonsOf(updated.lessons).length} 条踩坑）。这是内部笔记，不会推送给来源会话；要交付的报告或结论写在窗口收尾正文（最后一条不调用工具的文本）里。` }],
				details: { ok: true },
			};
		},
	};

	const manageItems: AgentTool = {
		name: "manage_work_items",
		label: "自主任务",
		description:
			"管理从对话挖掘、由管理员确认的自主任务。查询（list/get）：普通成员仅见本来源会话；管理员可跨会话读取全部自主任务（跨会话条目标注「来源：其他会话」）。变更（create/confirm/resume/update/pause/cancel）只能在任务来源会话中进行，且需管理员身份。" +
			"【术语边界，2026-10-17 现场教训】**自主任务 = 本工具管理的 work item**：员工自己决定观察点与节奏持续跟进，卡住暂停等人，没有固定 cron。**定时任务 = create_scheduled_task 管的东西**：到点执行固定 prompt。用户说「自主任务」时指前者——用本工具的 create/confirm/resume，绝不用 create_scheduled_task 顶替（其 autonomous 参数只是「到点后多跑几轮」，仍是定时任务）。" +
			"action=list：列出当前来源会话的自主任务；action=get：查看完整目标、执行条件、进展、踩坑和待答问题；" +
			"action=mine：管理员扫描近期对话并把待确认提案推送到各自来源会话；" +
			"action=create：来源会话的管理员要求**直接创建**自主任务时一步到位（field 2026-10-17：说「重建自主任务」「建一个自主任务」就用这个，不要退而用 create_scheduled_task——那是定时任务，另一套东西）；需要 title + goal，可附 conditions；创建即入队开工；巡检/监控/每日对账类**常驻任务**必须带 resident=true（无自然终点，不允许自行 DONE，field 2026-10-17：每日对账巡检被模型在无异常日宣布 DONE 杀死）；" +
			"action=confirm：来源会话的管理员在当前消息明确「确认创建」后开工；可按管理员要求附带改写后的 title/goal/conditions（例如删掉「每天16:30」改为按需跟进），不必原样接受提案；" +
			"action=resume：来源会话的管理员恢复等待人工/资源的任务——把答复直接告诉员工即可（无需确认口令），answer 持久化为下一轮输入；【铁律】当管理员在会话里直接提供了内容（验证码、账号、参数、决定），而本来源会话有任务正处于 waiting_human/等待人工，这条消息就是给那个任务的答复——直接 resume 它，**严禁** create_scheduled_task 另建任务接手（那会让原任务永远卡住、现场跑两份重复工作，2026-10-17 现场教训）；" +
			"用户要求每隔一段时间反复执行时，update 必须提供 repeatMinutes 以核实调度能力；只改 conditions 只会修改下一窗口读到的文字。仅改一次跟进才用 nextCheck。对话里追加执行要求用 appendConditions，只传新增原文；替换或删除条件才用 conditions。" +
			`action=update：按管理员要求调整自主任务——title/goal/conditions 在非执行中状态（排队/等待人工/已计划/提案）可改；执行中请先 action=pause 暂停再调整（避免在飞窗口覆盖你的修改）；nextCheck 可改约下次跟进时间（距现在至少 ${MIN_NEXT_CHECK_MIN} 分钟，仅排队/等待人工/已计划状态可改，执行中不能改期）；maxMinutes 可调本任务的窗口时长上限（分钟，仅排队/等待人工/已计划状态可改；执行中不能改——当前窗口按开工时的上限跑完，改动对下一个窗口生效）——任务连续因时间上限顺延、装不进窗口时用它调大，比拆任务更顺手；` +
			"action=pause：管理员暂停执行中/排队/计划中的任务，尽快中止当前窗口并等待管理员明确恢复；" +
			"action=cancel：来源会话的管理员取消未完成任务。id 可用 list 中的唯一短前缀，歧义时必须提供完整 id。",
		parameters: obj({
			action: union([
				lit("list"), lit("get"), lit("mine"),
				lit("create"), lit("confirm"), lit("resume"), lit("cancel"),
				lit("update"), lit("pause"),
			]),
			id: opt(str({ description: "自主任务完整 id 或短前缀（list 里取；普通成员的前缀在本来源会话内唯一，管理员在全部会话内唯一）" })),
			answer: opt(str({ description: "resume 时对暂停问题的答复，先持久化再排队执行" })),
			title: opt(str({ description: "confirm/update 时按管理员要求改写的标题（≤80 字）；不修改则省略" })),
			goal: opt(str({ description: "confirm/update 时按管理员要求改写的目标（≤2000 字）；不修改则省略" })),
			conditions: opt(str({ description: `confirm/update 时按管理员要求改写的执行条件（≤${WORK_FIELD_MAX_CHARS} 字）；不修改则省略` })),
			appendConditions: opt(str({ description: `update 时追加执行条件，与 conditions 互斥。保留已有条件，合计最多 ${WORK_FIELD_MAX_CHARS} 字。` })),
			repeatMinutes: opt(num({ description: "用户要求长期固定间隔时填写其分钟数，工具会校验当前自主任务支持的调度方式。" })),
			nextCheck: opt(str({ description: `update 时改约下次跟进时间，如「30m」「明天09:40」（距现在至少 ${MIN_NEXT_CHECK_MIN} 分钟）；仅排队/等待人工/已计划状态可改` })),
			reason: opt(str({ description: "update 时为改期写明依据（随 nextCheck 保存）；pause 时为暂停原因" })),
			maxMinutes: opt(num({ description: "update 时调整本任务的工作窗口时长上限（分钟，正数；建议 30-480）。任务连续因时间上限自动顺延、装不进窗口时用它调大。仅非执行中状态可改，改动对下一个窗口生效；不修改则省略" })),
			resident: opt(bool({ description: "create 时声明任务性质：巡检/监控/每日对账这类**无自然终点**的常驻任务必须 true——此类任务不允许自行宣布完成（DONE 会被引擎拦截为按节奏顺延并推送管理员）；有明确完成标志的一次性任务省略或 false" })),
		}, { open: true }),
		async execute(_toolCallId, params) {
			const p = params as {
				action: "list" | "get" | "mine" | "create" | "confirm" | "resume" | "cancel" | "update" | "pause";
				appendConditions?: string; repeatMinutes?: number; id?: string; answer?: string; title?: string; goal?: string; conditions?: string; nextCheck?: string; reason?: string; resident?: boolean; maxMinutes?: number;
			};
			if (!["list", "get", "mine", "create", "confirm", "resume", "cancel", "update", "pause"].includes(p.action)) return failure("未知的自主任务操作。");
			// Worker windows (work:<id>) are the router/worker async-call mechanism
			// (user ruling 2026-11-06). They MUST NOT morph into scheduled or
			// autonomous tasks — that pollutes the global lists with entries the
			// operator never asked for. Allowed: deriving plain ONE-SHOT tasks
			// (origin=manual, no resident, no self-follow-up — they run once and
			// end). This branch is a semantic boundary placed BEFORE the IM identity
			// gate on purpose: the honest refusal ("worker windows cannot do X")
			// tells the model to stop trying; the generic identity failure would
			// read as a fixable credential problem and invite retries.
			if (conversationId.startsWith("work:")) {
				if (p.action === "list" || p.action === "get") {
					const scoped = workItems.list().filter((item) => item.origin_conversation === conversationId);
					if (p.action === "list") {
						const lines = scoped.slice(0, 30).map((item) => `${item.id.slice(0, 8)} 「${item.title}」 [${STATUS_LABEL[item.status] ?? item.status}]`);
						return {
							content: [{ type: "text", text: lines.length ? `本后台任务派生的一次性任务 ${scoped.length} 个：\n${lines.join("\n")}` : "本后台任务还没有派生过一次性任务。" }],
							details: { ok: true, count: scoped.length },
						};
					}
					// get: full details of ONE derivation (review P2-2 — it used to be
					// merged into the list branch, so the promised goal/conditions/
					// progress/lessons detail was unreachable).
					const wanted = (p.id ?? "").trim();
					if (!wanted) return failure("action=get 需要 id（用 list 取短前缀）。");
					const matches = scoped.filter((item) => item.id === wanted || item.id.startsWith(wanted));
					if (matches.length === 0) return failure(`本后台任务没有 id 前缀为 ${wanted} 的派生任务（可能是别人的、已删除，或 id 写错；用 list 核对）。`);
					if (matches.length > 1) return failure(`前缀 ${wanted} 命中 ${matches.length} 个派生任务，请提供完整 id。`);
					const item = matches[0];
					const lessons = lessonsOf(item.lessons);
					const detail = [
						`「${item.title}」 [${item.status}]`,
						`目标：${item.goal || "（未记录）"}`,
						item.conditions ? `执行条件：${item.conditions}` : null,
						item.progress ? `进展：${item.progress}` : null,
						lessons.length ? `踩坑：\n- ${lessons.join("\n- ")}` : null,
						item.question ? `待答：${item.question}` : null,
					].filter(Boolean).join("\n");
					return {
						content: [{ type: "text", text: detail }],
						details: { ok: true, id: item.id, status: item.status },
					};
				}
				if (p.action === "mine" || p.action === "confirm") {
					return failure("后台任务窗口不能挖掘或确认自主任务提案——router/worker 是一次性异步调用，创建自主（常驻）任务会污染任务列表。如需后续跟进，请派生一次性任务（create 且不带 resident），或在任务结果中说明，由来源会话的管理员决定。");
				}
				if (p.action === "create") {
					if (p.resident === true) {
						return failure("后台任务窗口只能派生一次性任务：resident=true 是无自然终点的常驻任务，不允许从后台任务派生。一次性任务完成后即终结。");
					}
					if (!p.title?.trim() || !p.goal?.trim()) return failure("派生一次性任务需要 title 和 goal。");
					// Depth limit = 1 (review P2-1): the per-window cap counts only
					// direct children, so without this a derived task's own window
					// could derive grandchildren, and the tree grows unbounded.
					// A derived task is recognizable by its origin: manual is ONLY
					// set by this derivation path.
					const parentItem = workItems.get(conversationId.slice(5));
					if (parentItem?.origin === "manual") {
						return failure("派生的一次性任务不能再派生（只允许一层派生）。剩余工作请写进本任务结果，交回来源会话的管理员安排。");
					}
					const actor2 = resolveActor(conversationId);
					const chainBy = typeof actor2?.senderId === "string" && actor2.senderId.trim() ? actor2.senderId : null;
					const chainChannel = typeof actor2?.channel === "string" ? actor2.channel : null;
					if (!chainBy) {
						// Fail-closed (review P3-2): a null created_by row can never
						// execute (parked forever) -- creating it would be a dead row.
						return failure("无法确定本任务的调度身份（created_by），拒绝派生一次性任务。请把剩余工作写进任务结果，由管理员在来源 IM 会话中直接创建。");
					}
					// Runaway guard: a worker prompt must not farm derived tasks. Three
					// UNFINISHED derivations per worker window is already generous for
					// legitimate "split the remaining work" usage.
					const unfinished = workItems.list().filter((item) => item.origin_conversation === conversationId
						&& !["done", "cancelled"].includes(item.status));
					if (unfinished.length >= 3) {
						return failure(`本后台任务派生的未完结一次性任务已达上限（3 个）。请等现有任务完成，或把剩余工作写进任务结果交回管理员。`);
					}
					const created = workItems.create({
						title: titleParam(p),
						goal: p.goal.trim().slice(0, 2000),
						originConversation: conversationId,
						originNote: "后台任务派生（一次性）",
						// manual = one-shot: no self-follow-up (work-origin.ts), labelled
						// 手动任务 in pushes — the truthful shape of a derived task.
						origin: "manual",
						status: "queued",
						createdBy: chainBy,
						createdChannel: chainChannel,
					});
					if (p.conditions?.trim()) workItems.setField(created.id, "conditions", p.conditions.trim().slice(0, WORK_FIELD_MAX_CHARS));
					const fired = fireItem(created.id);
					return {
						content: [{ type: "text", text: `✅ 已派生一次性任务「${created.title}」${fired ? "，已开工" : "，已入队，稍后自动开工"}。它是一次性任务（完成即终结，不会自动续期）；本后台任务不能创建定时或常驻自主任务。` }],
						details: { ok: true, created: true, id: created.id, fired, queued: !fired },
					};
				}
				// resume/pause/cancel/update target "the task of this source
				// conversation" — but a worker window's source IS its own parent task.
				// Managing OTHER work items belongs to the operator in the IM source
				// conversation, not to a background run.
				return failure("后台任务窗口只能派生或查看一次性任务；对其他自主任务的操作（恢复/暂停/取消/调整）请在任务来源 IM 会话中由管理员进行。");
			}
			const actor = resolveActor(conversationId);
			if (!verifiedIMActor(actor, conversationId)) return failure("请在经过平台验证的任务来源 IM 单聊或群聊中管理自主任务。");
			if (p.action !== "list" && p.action !== "get") {
				// Admin role is the authorization (field 2026-10-03: repeated
				// confirmation phrases for every resume are gate fatigue); the explicit
				// phrase stays only on confirm — the one deliberate act that starts
				// unattended execution. Resume/update/pause/cancel rely on the verified
				// source + live admin role checks.
				const gate = adminGate(actor, p.action === "confirm" || p.action === "create");
				if ("content" in gate) return gate;
			}

			if (p.action === "mine") {
				const result = await mine({ maxProposals: 3 });
				if (result.error) return failure(`挖掘失败：${result.error}`);
				// Even an admin may be speaking in a group: don't echo other DMs'
				// proposal titles/evidence here. Mining itself pushes to each source.
				const local = result.proposals.filter((proposal) => proposal.originConversation === conversationId);
				const lines = local.map((proposal) => `- ${proposal.id} 「${proposal.title}」`);
				return {
					content: [{ type: "text", text: `扫描了 ${result.scanned} 个近期会话，提案已分别推送到各自来源会话等待管理员确认。当前会话 ${local.length} 个提案${lines.length ? `：\n${lines.join("\n")}` : "。"}\n管理员须在提案来源会话回复「确认创建」。` }],
					details: { ok: true, proposals: local.length },
				};
			}

			if (p.action === "create") {
				// Direct creation (field 2026-10-17): the admin says 「重建自主任务」/
				// 「建一个自主任务」 — the old two-step mine→confirm left the model
				// with no one-shot entry and it reached for
				// create_scheduled_task(autonomous:true) instead, which is a
				// DIFFERENT thing (cron 到点执行 vs 员工自决节奏). One action,
				// one term: 自主任务 lives in manage_work_items.
				if (!p.title?.trim() || !p.goal?.trim()) return failure("create 需要 title 与 goal：写清要持续跟进的目标。");
				const created = workItems.create({
					title: titleParam(p),
					goal: p.goal.trim().slice(0, 2000),
					originConversation: conversationId,
					originNote: `管理员要求直接创建：${sanitizeWorkItemTitle(p.title ?? "", 120)}`,
					// Admin-ordered AUTONOMOUS work: same class as an approved mined
					// proposal — self-schedules, pushes as 自主任务 (the reply says so).
					origin: "mining",
					status: "queued",
					createdBy: actor.senderId,
					createdChannel: actor.channel,
					resident: p.resident === true,
				});
				if (p.conditions?.trim()) workItems.setField(created.id, "conditions", p.conditions.trim().slice(0, WORK_FIELD_MAX_CHARS));
				const fired = fireItem(created.id);
				return {
					content: [{ type: "text", text: `✅ 已创建自主任务「${created.title}」${fired ? "，已开工" : "，已入队，稍后自动开工"}。这是自主任务（员工自己决定观察点与节奏，卡住会暂停等人），不是定时任务；进展会推送到本来源会话。${p.resident === true ? "\n性质：常驻巡检——没有「全部完成」的一天，每轮以 NEXT_CHECK 顺延；如需结束由管理员 cancel。" : ""}` }],
					details: { ok: true, created: true, id: created.id, fired, queued: !fired, resident: p.resident === true },
				};
			}

			// Scope BEFORE prefix matching, limits, error messages and details.
			// Reads are conversation-scoped for ordinary users (DM privacy — the
			// mine path deliberately never echoes other conversations' content),
			// but an ADMIN manages items across all of their conversations: field
			// 2026-10-04, a paused group-owned item was undiagnosable from a DM
			// because list/get couldn't see it. Mutations stay source-scoped and
			// admin-gated below.
			const admin = isDeclaredAdmin(config, actor.senderId);
			const scoped = admin ? workItems.list() : workItems.list().filter((item) => item.origin_conversation === conversationId);
			if (p.action === "list") {
				const items = scoped.slice(0, 30);
				const lines = items.map((item) => {
					const next = item.status === "scheduled" && item.next_check_at ? `，下次跟进 ${fmtTime(item.next_check_at)}` : "";
					const wait = item.status === "waiting_human" && item.question ? `，待答：${item.question.slice(0, 60)}` : "";
					const cross = admin && item.origin_conversation !== conversationId ? "（来源：其他会话）" : "";
					return `${item.id.slice(0, 8)} 「${item.title}」 [${STATUS_LABEL[item.status] ?? item.status}]${next}${wait}${cross}`;
				});
				return {
					content: [{ type: "text", text: lines.length ? `${admin ? "全部会话" : "当前会话"}共 ${scoped.length} 个自主任务${scoped.length > items.length ? "（显示前 30 个）" : ""}：\n${lines.join("\n")}\n用 action=get 查看完整目标和工作笔记；前缀歧义时使用完整 id。` : `当前来源会话还没有自主任务。管理员可用 action=mine 挖掘待确认提案。` }],
					details: { ok: true, count: scoped.length, items: items.map((item) => ({ id: item.id, title: item.title, status: item.status })) },
				};
			}

			const id = typeof p.id === "string" ? p.id.trim() : "";
			if (!id) return failure("请提供自主任务 id，先用 action=list 查看当前来源会话的自主任务。");
			const exact = scoped.find((item) => item.id === id);
			const matches = exact ? [exact] : scoped.filter((item) => item.id.startsWith(id));
			if (matches.length > 1) return failure("id 前缀有歧义，请用 action=list 取得完整 id 后重试。");
			const item = matches[0];
			if (!item) return failure("当前来源会话未找到该自主任务，请先用 action=list 确认 id。");

			// Reads may cross conversations for an admin (see scoping above), but
			// MUTATIONS stay bound to the source conversation — the admin对话 push
			// design (confirm/resume land where the item was created) and the
			// pre-2026-10-04 behavior both depend on this. The old conversation
			// filter enforced it incidentally; now it must be explicit.
			if (p.action !== "get" && item.origin_conversation !== conversationId
				// Derived tasks (review P2-1): their origin_conversation is a work:
				// id nobody can speak as -- the chain-root IM conversation must be
				// able to resume/pause/cancel/update them, or the waiting_human
				// push's promise ("reply in the source conversation") is a lie.
				&& !chainIncludes(item, conversationId, (wid) => workItems.get(wid))) {
				// Owner跨会话变更：租户隔离约束的是「不同的人/群之间」，而不是
				// 「整个部署的所有者」本身（field 2026-10-28：owner 被拦在自己
				// 机器的任务外面，只能到来源会话去改）。
				if (!isOwner(config, actor.senderId)) {
					return failure("自主任务只能在它的来源会话中变更；请到来源会话操作（此处仅可查看）。部署所有者（owner）可跨会话变更。");
				}
			}

			if (p.action === "get") {
				const lessons = lessonsOf(item.lessons);
				return {
					content: [{ type: "text", text: `自主任务：${item.title}${item.resident === 1 ? "（性质：常驻巡检）" : ""}\nid：${item.id}\n状态：${STATUS_LABEL[item.status] ?? item.status}\n目标：\n${item.goal}\n执行条件：\n${item.conditions ?? "（未记录）"}\n进展：\n${item.progress ?? "（未记录）"}\n踩坑：\n${lessons.length ? lessons.map((lesson) => `- ${lesson}`).join("\n") : "（未记录）"}\n待答问题：\n${item.question ?? "（无）"}\n下次跟进：${fmtTime(item.next_check_at)}` }],
					details: { ok: true, item: { id: item.id, title: item.title, status: item.status, goal: item.goal, conditions: item.conditions, progress: item.progress, lessons, question: item.question, next_check_at: item.next_check_at } },
				};
			}

			if (p.action === "confirm") {
				if (item.status !== "proposed") return failure("只有待确认提案可以确认创建。");
				// Admin rewrites: validate EVERY field before writing anything —
				// a half-applied adjust must never be mistaken for the admin's intent.
				const rewrites = collectRewrites(p);
				if ("failure" in rewrites) return failure(rewrites.failure);
				const modified: string[] = [];
				for (const rewrite of rewrites.fields) {
					const updated = workItems.setField(item.id, rewrite.field, rewrite.value);
					if (!updated) return failure("应用修改失败，自主任务状态可能已改变。");
					modified.push(rewrite.label);
				}
				const confirmed = workItems.confirm(item.id, actor.senderId, actor.channel);
				if (!confirmed || confirmed.status !== "queued" || confirmed.created_by !== actor.senderId) return failure("确认失败，自主任务状态可能已改变。");
				const fired = fireItem(item.id);
				const changedNote = modified.length ? `（已按管理员要求修改${modified.join("、")}）` : "";
				return {
					content: [{ type: "text", text: `✅ 已确认创建「${confirmed.title}」${changedNote}${fired ? "，已开工" : "，已入队，稍后自动开工"}。进展会推送到本来源会话。` }],
					details: { ok: true, confirmed: true, fired, queued: !fired, modified },
				};
			}

			if (p.action === "resume") {
				if (item.status !== "waiting_human") return failure("只有等待人工/资源确认的自主任务可以恢复。");
				if (p.answer !== undefined && typeof p.answer !== "string") return failure("answer 必须是文本。");
				// Atomic waiting_human -> queued transition stages the answer before
				// fireItem. A busy runner must not lose the reply or leave it waiting.
				const resumed = workItems.resume(item.id, p.answer);
				if (!resumed || resumed.status !== "queued") return failure("恢复失败，自主任务状态可能已改变。");
				const fired = fireItem(item.id);
				return {
					content: [{ type: "text", text: `已确认恢复「${item.title}」，答复已保存${fired ? "，已继续执行" : "，已入队，稍后自动继续"}。` }],
					details: { ok: true, resumed: true, fired, queued: !fired },
				};
			}

			if (p.action === "update") {
				let conditions = p.conditions;
				const previous = item.conditions ?? "";
				if (p.appendConditions !== undefined) {
					if (conditions !== undefined) return failure("conditions 与 appendConditions 只能选一个。");
					if (typeof p.appendConditions !== "string" || !p.appendConditions.trim()) return failure("追加的执行条件不能为空。");
					const note = p.appendConditions.trim();
					const alreadyPresent = ("\n" + previous + "\n").includes("\n" + note + "\n");
					conditions = alreadyPresent ? previous : [previous, note].filter(Boolean).join("\n");
				}
				const minutes = p.repeatMinutes ?? (typeof conditions === "string" && conditions !== previous
					? addedPollingMinutes(previous, conditions) : undefined);
				if (minutes !== undefined) {
					const min = MIN_NEXT_CHECK_MS / 60_000;
					const reason = Number.isFinite(minutes) && minutes < min ? `单次跟进也至少需要 ${min} 分钟。` : "";
					return failure(reason + "自主任务按每轮结果决定下次时间，只支持改约单次跟进。固定周期需要定时任务。本次没有写入任何变更。");
				}
				if (item.status === "done" || item.status === "cancelled") return failure("已完成或已取消的自主任务不能调整。");
				if (item.status === "proposed" && p.nextCheck !== undefined) return failure("提案尚未确认，不能设置跟进时间；请先确认创建（confirm 可附带改写）。");
				// While a window is executing, the runner has already built its prompt
				// from the OLD text, and a later manage_work write or its outcome could
				// silently overwrite the admin's new values (Copilot review 2026-10-02).
				// Refuse mid-window rewrites instead of racing the active window:
				// pause → update → resume is the safe path.
				if (item.status === "working" && (p.title !== undefined || p.goal !== undefined || conditions !== undefined || p.nextCheck !== undefined || p.maxMinutes !== undefined))
					return failure("任务正在执行中，本轮已按旧目标/条件开工；为避免在飞窗口覆盖你的修改，请先 action=pause 暂停后再调整（或等本轮结束）。");
				// Validate all provided fields before writing.
				const rewrites = collectRewrites({ ...p, conditions });
				if ("failure" in rewrites) return failure(rewrites.failure);
				let nextCheckAt: number | undefined;
				if (p.nextCheck !== undefined) {
					if (typeof p.nextCheck !== "string" || !p.nextCheck.trim()) return failure("nextCheck 必须是时间文本，如「30m」「明天09:40」。");
					const at = parseNextCheck(p.nextCheck, new Date());
					if (at === undefined) return failure(`跟进时间非法、已过去或不足 ${MIN_NEXT_CHECK_MIN} 分钟；请给出如「30m」「明天09:40」的合法未来时间（最小间隔 ${MIN_NEXT_CHECK_MIN} 分钟）。`);
					if (item.status === "working") return failure("任务正在执行中，不能修改跟进时间；请等本轮结束后再调整。");
					nextCheckAt = at;
				}
				if (p.maxMinutes !== undefined) {
					if (typeof p.maxMinutes !== "number" || !Number.isFinite(p.maxMinutes) || p.maxMinutes <= 0)
						return failure("maxMinutes 必须是正数（分钟），如 180。");
					if (p.maxMinutes > 1440) return failure("maxMinutes 上限 1440 分钟（24 小时）；更长的跨度请拆分任务。");
				}
				if (!rewrites.fields.length && nextCheckAt === undefined && p.maxMinutes === undefined) return failure("请提供要调整的内容：title / goal / conditions / nextCheck / maxMinutes。");
				const applied: string[] = [];
				for (const rewrite of rewrites.fields) {
					const updated = workItems.setField(item.id, rewrite.field, rewrite.value);
					if (!updated) return failure("调整失败，自主任务状态可能已改变。");
					applied.push(rewrite.label);
				}
				if (nextCheckAt !== undefined) {
					const reason = typeof p.reason === "string" && p.reason.trim() ? p.reason.trim() : undefined;
					const scheduled = workItems.setSchedule(item.id, nextCheckAt, reason);
					if (!scheduled) return failure("调整跟进时间失败，任务可能正在执行中；请等本轮结束后再改期。");
					applied.push(`下次跟进 → ${fmtTime(nextCheckAt)}${reason ? `（${reason}）` : ""}`);
				}
				if (p.maxMinutes !== undefined) {
					const budgeted = workItems.setMaxMinutes(item.id, Math.round(p.maxMinutes));
					if (!budgeted) return failure("调整窗口时长失败，任务可能正在执行中；请等本轮结束后再改。");
					applied.push(`窗口时长上限 → ${Math.round(p.maxMinutes)} 分钟（下一个窗口生效）`);
				}
				// Re-read so the acknowledgement names the UPDATED title when the admin
				// rewrote it (Copilot review 2026-10-02).
				const afterUpdate = workItems.get(item.id);
				if (!afterUpdate || rewrites.fields.some(r => afterUpdate[r.field] !== r.value)
					|| (nextCheckAt !== undefined && afterUpdate.next_check_at !== nextCheckAt)
					|| (p.maxMinutes !== undefined && afterUpdate.max_minutes !== Math.round(p.maxMinutes))) {
					return failure("写后回读与请求不一致，不能确认全部生效。请 get 核对任务当前字段。");
				}
				const effective = { status: afterUpdate.status, nextCheckAt: afterUpdate.next_check_at, fixedInterval: false };
				return {
					content: [{ type: "text", text: `已更新「${afterUpdate.title}」：${applied.join("；")}。回读状态：${STATUS_LABEL[effective.status]}，下次跟进：${fmtTime(effective.nextCheckAt)}。目标与条件由下一窗口读取。固定周期未设置。` }],
					details: { ok: true, updated: true, applied, effective },
				};
			}

			if (p.action === "pause") {
				if (item.status === "proposed") return failure("提案尚未开工，无需暂停；不想执行可直接用 action=cancel 取消。");
				if (item.status === "done" || item.status === "cancelled") return failure("该自主任务已结束。");
				const reason = typeof p.reason === "string" && p.reason.trim() ? p.reason.trim() : undefined;
				const paused = workItems.pause(item.id, reason);
				if (!paused || paused.status !== "waiting_human") return failure("暂停失败，自主任务状态可能已改变（已暂停或已结束的任务无需再次暂停）。");
				let abortRequested = false;
				if (deps.cancelItem) {
					try {
						await deps.cancelItem(item.id);
						abortRequested = true;
					} catch {
						// The pause is already durable; the service also stops the
						// window at its next checkpoint via the pause marker.
					}
				}
				return {
					content: [{ type: "text", text: `已暂停「${item.title}」。如在执行中，已请求立即中止当前窗口（在飞动作会尽快停下）；管理员直接回复答复内容即可恢复。` }],
					details: { ok: true, paused: true, abortRequested, question: paused.question },
				};
			}

			if (item.status === "done" || item.status === "cancelled") return failure("已完成或已取消的自主任务不能再次取消。");
			const cancelled = workItems.cancel(item.id);
			if (!cancelled || cancelled.status !== "cancelled") return failure("取消失败，自主任务状态可能已改变。");
			let abortRequested = false;
			if (deps.cancelItem) {
				try {
					await deps.cancelItem(item.id);
					abortRequested = true;
				} catch {
					// Keep cancellation durable even if the immediate abort bridge fails.
				}
			}
			// Review P2-2 (2026-11-06): a finished window can leave a long script
			// running (the design tells the model to write results to files and
			// harvest next window). abortSession never runs in that shape, so the
			// cancel itself must reclaim the item's background processes.
			if (deps.reclaimBackground) {
				try { deps.reclaimBackground(item.id); } catch { /* durable state wins */ }
			}
			return {
				content: [{ type: "text", text: `已取消自主任务「${item.title}」。如在执行中，已请求立即中止当前窗口（在飞动作会尽快停下）。` }],
				details: { ok: true, cancelled: true, abortRequested },
			};
		},
	};

	return [manageWork, manageItems];
}
