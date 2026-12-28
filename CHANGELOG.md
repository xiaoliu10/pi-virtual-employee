# 更新日志

本项目遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 格式，版本号遵循语义化版本。

开源前的内部迭代细节不在此逐一罗列（完整历史见 git log）；以下从开源基线版本开始记录。

## 0.2.251

### English

- Autonomous tasks can now choose a follow-up as soon as **5 minutes** from now (previously 15). The default fallback for an unparseable next-check time stays at 1 hour; the consecutive-failure and runaway safeguards are unchanged. The tool descriptions, prompts and docs use the same minimum. (#264)
- New design document for human-confirmed reusable playbooks — how acceptance is attributed to a delivered result, how parameter contracts and independent re-verification work, and how a confirmed version is selected and retired. (#265)
- **Confirmed playbooks, phase 1** — a deliberately narrow pilot for the read-only reconciliation-summary task family, **off by default** (`general.playbook.enabled`). When enabled, a delivered result carries a result ID. In the delivering conversation the creator or an administrator can run `/验收 <result-id>` to accept it, `/验收 <result-id> 固化` to stage a controlled template and publish it only after independent re-verification on a different sample, or `/撤回 <result-id> <reason>` to retract it. A matching future IM worker task (an explicit date with a year and one of the pilot regions A/B) can reuse the pinned stable version before a model turn. Live runs require a real `reconciliation-<date>-<region>.json` input artifact in the profile inbound directory. Missing inputs, ambiguity, contract mismatch or a failed check fall back to ordinary execution. Synthetic samples are confined to verification mode. Automatic candidate generation and the scheduled/autonomous entry points are **not** part of this phase. (#266)

### 中文

- 自主任务可选择的最短跟进间隔从 15 分钟缩短至 **5 分钟**。下次跟进时间无法解析时仍按默认 1 小时顺延，连续失败与防失控保护不变。工具描述、提示词和文档统一使用同一最短间隔。（#264）
- 新增人工验收驱动的可复用流程设计文档，说明如何将验收归因到已交付结果、参数契约与独立复验如何工作，以及确认版本的选择与停用机制。（#265）
- **流程固化第一阶段**——首期仅试点只读的对账摘要任务族，**默认关闭**（`general.playbook.enabled`）。启用后，已交付结果携带结果编号。创建人或管理员可在交付会话中用 `/验收 <结果编号>` 验收，`/验收 <结果编号> 固化` 暂存受控模板、经换参独立样本复验通过后才发布，`/撤回 <结果编号> <原因>` 撤回。后续同类 IM worker 任务在模型调用前可复用已锁定的稳定版本，需明确带年份的日期和试点区域 A/B 之一。现场执行必须有 profile 入站目录中的真实 `reconciliation-<日期>-<区域>.json` 输入文件，缺文件、意图有歧义、契约不匹配或验证失败均回落到原执行路径。合成样本仅用于复验模式。自动生成候选与定时/自主任务入口**不在本阶段范围内**。（#266）

## 0.2.250

### English

- A bare code posted in a group chat now reaches the worker that actually asked for it. When a finished worker's own last delivery asks the user to post an input into the group (for example 「把验证码发到群里」), that answer is handed to the asking worker's session instead of surfacing at the front desk, where the front model used to see a naked code and ask what it meant. Recognition is deliberately conservative because a false positive is the worst outcome: routing a code into a worker that never asked is worse than letting the front desk handle it.
- The detector now separates self-commitments from requests by the wording around the destination. Asides (「你看一下」「你放心」「你那边也确认了」), the worker's own subject (「我再把结果发到群里」) and clauses whose 把-object is the worker's own deliverable (结果/报表/报告/对账单/明细/汇总/结论…) are treated as reports and never capture a code. Data and documents, which may belong to either side, are only treated as user input when the worker's last two sub-clauses before 把 form a current first-person wait plus a condition addressed to the user (「我这边卡住了，你方便的话，把数据发到群里」).
- Missed recognition still falls back to the front desk, so an unrecognised ask behaves exactly as before. Known gaps in v0.2.250, verified against the released build: the wait clause must be exactly one of the listed forms — a wait with an object (「我这边在等你回复，你方便的话，把数据发到群里」) or an unlisted wait word (「我这边超时了」) is NOT recognised; a condition outside the list (「你看到短信后」) is NOT recognised; English phrasing, choice questions and semicolon-separated clauses are NOT recognised. Conversely, a 把-clause with NO self reference in the head (「你不用管，把数据发到群里」) IS still treated as an ask and can capture a code — this pre-existing false positive is NOT fixed in this release. (#267)

### 中文

- 群聊里裸发的验证码现在会回到真正提问的 worker。当已结束的 worker 最后一条交付本身就是让用户把输入发到群里（如「把验证码发到群里」）时，这个回答会被送进该 worker 的会话，而不是落到前台——过去前台模型只看到一个孤零零的验证码，反过来问用户这是什么意思。识别刻意保守，因为假阳性是最坏结果：把验证码送进从未提问的 worker，比让它落前台更糟。
- 识别器现在按目的地周围的措辞区分自述承诺与索求。插入语（「你看一下」「你放心」「你那边也确认了」）、worker 自己的主语（「我再把结果发到群里」），以及把字句宾语是 worker 自产（结果/报表/报告/对账单/明细/汇总/结论…）的句子，都按汇报处理，绝不接收验证码。数据与文档可能属于任一方，只有当把字句前最后两个子句构成「第一人称当前等待 + 面向用户的条件」（「我这边卡住了，你方便的话，把数据发到群里」）时，才视为用户输入。
- 漏判仍回落到前台，未识别的索求行为与此前完全一致。v0.2.250 的已知缺口（已对已发布构建逐条核实）：等待子句必须是词表内的确切形式——带宾语的等待（「我这边在等你回复，你方便的话，把数据发到群里」）或词表外的等待词（「我这边超时了」）不识别；条件词表外的条件（「你看到短信后」）不识别；英文措辞、选择题、含分号分隔的句子不识别。反过来，头部没有任何自述词的把字句（「你不用管，把数据发到群里」）仍会被当作索求并可能接收验证码——这一此前即存在的假阳性本版未修复。（#267）

## 0.2.249

### English

- HTTP 413 (request body too large) no longer kills a task on the spot: when the model gateway rejects an oversized request, the engine now shrinks the same turn's input along a bounded ladder — dropping older browser screenshots outside the message tail first, then compacting the transcript — and retries in place instead of surfacing a failure card. A bare `413` inside error text is classified strictly, so a port, path, or ID that merely contains the digits no longer triggers the recovery; a transient blip on the post-shrink retry returns to the existing backoff ladder rather than becoming an immediate hard error, and when nothing more can be freed the honest 413 message is still returned. (#261)
- Browser screenshots are now size-bounded before they ever leave the machine. Each JPEG frame must fit within a 400 KiB raw-byte ceiling (measured before Base64 expansion), using an automatic quality ladder (70 → 50 → 35 → 25) that preserves viewport coordinates; if even the lowest quality exceeds the ceiling, the frame is omitted with an explicit note instead of being sent. A pre-send byte check additionally caps the total screenshot bytes in the outgoing request (an allowance sized for three ceiling frames), replacing excess older frames with text placeholders, so oversized image payloads are intercepted before the gateway can answer 413. (#261)
- The autonomous-task time cap no longer stalls work while waiting for a human. When a task reaches its time limit at any of the three timeout exits (loop head, post-send, catch), the outcome is now `scheduled` and the next check is deferred by the task's own rhythm — `clamp(cadence EMA or 1h, 15 min, 24h)` — with an honest reason stating this is not an error and needs no manual recovery, instead of instructing the planner to keep raising `maxMinutes`. The 2026-11-06 flood defense is retained intact: the 15-minute deferral floor prevents instant revival, and the runaway-downgrade and self-scheduling gates in `finally` still cover the new scheduled outcomes. The misleading pause copy has been corrected, and deferrals preserve the routine streak so cron-degraded reminders are not reset by a timeout. (#262)

### 中文

- HTTP 413（请求体过大）不再直接判任务失败：模型中转拒绝超大请求时，引擎现在沿有界梯子缩减同一轮的输入——先剔除消息尾部之外的旧浏览器截图，再压缩会话记录——并在原地重试，而不是抛出失败卡片。错误文本中的裸 `413` 改为严格分类，端口、路径或 ID 里恰好包含这三位数字不再误触发恢复；缩减后重试若遇到瞬断，会回到既有退避梯子而不是立刻硬失败，实在无内容可缩减时仍如实返回 413 提示。（#261）
- 浏览器截图在离开本机前即受到体积约束。每一帧 JPEG 必须落在 400 KiB 原始字节上限内（按 Base64 膨胀前计量），通过自动降画质阶梯（70 → 50 → 35 → 25）实现且视口坐标保持不变；若最低画质仍超限，则明确省略该帧并附说明，而不是强行发送。发送前还有一道截图总字节预检（按三帧上限体量设定额度），把超额的旧截图替换为文本占位，使超大图片载荷在中转返回 413 之前就被拦截。（#261）
- 自主任务的时间上限不再卡等人。任务在三处超时出口（循环头、send 之后、catch）到达时间上限时，结局改为 `scheduled`，下次检查按任务自身节奏顺延——`clamp(任务节奏 EMA 或 1h, 15min, 24h)`——并如实说明「非异常、无需人工恢复」，不再指引规划者不断调大 `maxMinutes`。2026-11-06 的洪水防线原样保留：15 分钟顺延下限杜绝立即复活，`finally` 中的 runaway 降级门与 origin 自排程门仍自动覆盖新的 scheduled 结局。误导性的暂停文案已修正，且顺延会保留 routine streak，cron 退化提醒不会被超时清零。（#262）

## 0.2.248

### English

- Autonomous-task execution conditions now accept up to 8000 characters, aligned with the storage layer as a single source of truth (previously a hard-coded 1000-character tool-layer cap rejected long conditions the row could actually hold). Over-ceiling rewrites still fail explicitly with zero writes; the automatic mining proposal defenses stay unchanged. (#258)
- Private Gitee update feeds are now supported: an optional update-source token (settings → Software Update) is sent as an Authorization header for update checks and downloads, fixing the 403 Forbidden wall on private-repo feeds. A mid-session token change takes effect on the next check without a restart; Gitee 403 HTML walls in logs and the settings-page error line collapse to one redacted line; manual-download links point at the Gitee release page in private-repo mode; the token never enters logs, exported employee packages, or error messages. Note: reaching this release requires one manual install; later versions can auto-update once the token is configured. (#259)

### 中文

- 自主任务「执行条件」上限放宽到 8000 字，与存储层对齐并收敛为单一事实源（原工具层硬编码 1000 字上限会拒掉行本可容纳的长条件）。超上限的改写仍明确报错且零写入；自动挖掘提案防线不变。（#258）
- 支持私有 Gitee 更新源：设置 → 软件更新新增可选「更新源令牌」，检查与下载更新时携带 Authorization 头，根治私有仓 403 报错。令牌保存后下次检查即生效，无需重启；Gitee 403 HTML 墙在日志与设置页错误行中折叠为单行脱敏提示；私有仓模式下手动下载链接指向 Gitee release 页面；令牌不进日志、导出包与错误消息。注意：到达本版本需手动安装一次；配置令牌后后续版本即可应用内自动更新。（#259）

## 0.2.247

### English

- A bare letter or digit answer (such as replying `A` to an A/B/C choice) now reaches the worker that posed the choice, even after its keep-alive window has passed. Previously the reply could fall back to the source chat, whose history never contains worker-pushed choice lists, so the employee answered that no options were available. The worker's own transcript is checked for a pending multi-option question; ordinary prose and past-tense reports never trigger the handoff, and any lookup failure safely keeps the old behavior. (#256)

### 中文

- 用户用裸字母或裸数字回答选择题（例如对 A/B/C 选项回复 `A`）时，即使已超过 worker 的保活窗口，回复也会送达提出该选择题的 worker。此前回复可能落回来源会话，而来源会话历史不包含 worker 推送的选项列表，导致员工误答「没有待选择的选项」。系统会检查 worker 自身会话记录中是否存在待回答的多选项问题；普通叙述和过去式报告不会触发该回交，读取失败时也会安全地保持原有行为。（#256）

## 0.2.246

### English

- Tool results are now always delivered in full. The duplicate-result stub introduced in v0.2.198 kept a process-wide memory with no conversation or turn boundary: a second byte-identical large payload — even from a different conversation days later — was replaced by a reference to a tool call the current model had never seen, so task lists and ids silently vanished from tool output. The stub is removed; loop protection stays with the conversation-scoped progress watchdog, which never rewrites results. (#253)

### 中文

- 工具结果现在始终全文送达。v0.2.198 引入的重复结果去重桩使用进程级记忆、没有会话与轮次边界：第二次出现逐字节相同的大载荷——哪怕是几天后另一个会话的调用——会被替换成指向当前模型从未见过的工具调用的引用，导致任务列表和 id 在工具输出中静默消失。去重桩已移除；防失控仍由按会话隔离、从不改写结果的进度看门狗承担。（#253）

## 0.2.245

### English

- Sessions no longer wedge in a repeated pre-request crash when a completed assistant message carries no usage record. Missing usage is normalized to a zero-count record at the request boundary and context estimation tolerates it; real usage accounting and compaction behavior are unchanged. (#250)
- The work-window notebook tool (`manage_work`) is now offered only inside its owning `work:<id>` window. Scheduled-task, worker, and chat sessions no longer see it; a stale call gets context-specific next-step guidance instead of a bare refusal, and scheduled-task prompts state the task-type boundary so progress lands in the turn's closing text. Heartbeat anchors strip the full scheduled-task scaffold regardless of knowledge-feature settings, with legacy formats still supported. (#251)

### 中文

- 已完成的助手消息缺少 usage 记录时，会话不再在每次请求前反复崩溃。缺失的 usage 在请求边界按全零记录规范化，上下文估算同步兼容；真实用量统计与压缩行为不变。（#250）
- 工作窗口笔记工具（manage_work）只在所属 work:<id> 窗口内提供。定时任务、worker 与聊天会话不再看到该工具；旧调用被拒绝时会按会话类型给出明确的下一步指引，定时任务提示明确任务类型边界，进展写入本轮收尾文本。心跳任务锚点按完整协议边界剥离定时任务脚手架，不再依赖知识库开关，旧格式继续兼容。（#251）

## 0.2.244

### English

- Autonomous-task follow-up declarations that cannot land as written are now handled by cause instead of a blanket one-hour defer: an already-past slot runs once immediately; an interval below the 15-minute floor is scheduled at the floor with an honest notice; only truly unparseable times keep the default one-hour defer. Escalation copy now names the actual cause. (#248)

### 中文

- 自主任务的跟进声明无法按原样生效时，改为按原因分类处理，不再一律顺延一小时：已过期的时刻立即补跑一次；低于 15 分钟下限的间隔按最短间隔安排并如实说明；只有完全无法解析的时间才维持默认一小时顺延。暂停升级文案会写明真实原因。（#248）

## 0.2.243

### English

- Administrators can append instructions to an autonomous task in chat. Existing conditions are preserved, and repeating the same addition keeps a single copy. Editing other conditions now works when the task already contains a polling interval. (#246)

### 中文

- 管理员可以在对话中给自主任务追加执行要求。VE 会保留已有条件，重复追加同一条要求时只保留一份。即使任务里已有跟进间隔，也能正常编辑其他条件。（#246）

## 0.2.242

### English

- VE recognizes more ways people correct a mistake. In work and scheduled-task conversations, eligible corrections from a human sender can be saved verbatim for knowledge-base search. (#243)
- Chat and worker sessions show active autonomous tasks from their source conversation. Task updates report the values read back from storage, and distinguish a single follow-up from a recurring schedule. (#244)

### 中文

- VE 能识别更多纠正错误的说法。在工作和定时任务会话中，符合保存条件的用户纠正原文可通过知识库检索。（#243）
- 聊天和 worker 会话会展示同一来源会话的活动自主任务。更新任务后会回读并报告实际生效值，区分单次跟进与固定周期。（#244）

## 0.2.241

### English

- Group and 1:1 chats now automatically store each person's raw input as retrievable knowledge. The text is saved verbatim — no LLM summarization or generalization — and only credentials (passwords, tokens, verification codes, ID/bank numbers) are refused. (#241)
- These verbatim entries are never auto-injected into the model context; they surface only through the knowledge-base search tool, while `remember`-written memory keeps normal context injection. (#241)
- Verbatim entries cannot be rewritten by memory consolidation. Recall-based cleanup now applies only to auto-managed entries (verbatim/learned/derived), never to manual or pending-review entries; any entry ever recalled is kept. (#241)
- Retrieval ranking boosts frequently recalled and recently used entries; cold entries stay searchable and are only archived/deleted on the decay schedule. (#241)

### 中文

- 群聊和单聊现在会把对方每轮输入的原文自动存为可检索知识：原样完整保存，不经模型提炼或概括；仅密码、令牌、验证码、身份证/银行卡号等凭据会被拦截。（#241）
- 这些原文条目不自动注入模型上下文，只在员工调用知识库查询工具时按需命中；通过「记住」写入的记忆仍按原机制自动注入。（#241）
- 原文条目不被「记忆巩固」改写。召回清理只作用于自动管理的条目（原文/AI沉淀/AI归纳），手工条目与待人工评审条目不参与；凡被召回过的条目都会保留。（#241）
- 检索排序对频繁召回、近期使用的条目加权；冷门条目不隐藏、仍可检索，仅按衰减节奏归档或删除。（#241）

## 0.2.240

### English

- When a provider rejects a compacted tool turn for exceeding its context window, VE can shorten long tool results again and resume once from the existing tool result. The retry requires the estimated input to fall below half the size of the rejected request. (#239)

### 中文

- 工具回合压缩后若仍被网关判定超限，VE 可再次缩短长文本工具结果。完整输入的估算量降至上次被拒请求的一半以下时，从已有工具结果再续跑一次。（#239）

## 0.2.239

### English

- Long tool runs now account for the space used by the system prompt and tool definitions when deciding how much history to keep. This lets the task continue when the remaining history fits. (#237)
- Turn diagnostics distinguish a context-budget pause, a tool-step limit, and a model response with no visible text. (#237)

### 中文

- 长任务在决定保留多少历史消息时，会先扣除系统提示和工具定义占用的空间。剩余历史能放入上下文窗口时，任务可继续执行。（#237）
- 回合诊断分别记录上下文预算暂停、工具步数封顶和模型未返回正文，便于定位任务中断原因。（#237）

## 0.2.238

### English

- The desktop app again includes the SDK used by Anthropic providers. Connections to the Messages API can load the provider from the installed app. (#235)
- Long conversations resume from their compaction summary. Oversized tool results keep their beginning and end so the worker can continue when the shortened result fits the context window. (#234)
- ACP clients can supply MCP servers when creating a session. The tools are available within that session. (#221)

### 中文

- 桌面安装包重新包含 Anthropic 供应商所需的 SDK，安装后的应用可加载供应商并调用 Messages API。（#235）
- 长对话恢复时从压缩摘要继续。超长工具结果保留开头和结尾，缩短后的结果能放入上下文窗口时，任务可继续执行。（#234）
- ACP 客户端可在创建会话时指定 MCP 服务，相关工具仅在该会话内可用。（#221）

## 0.2.237

### English

- Group replies now mask credential values printed after a reference to a password file. The file name remains readable. (#229)
- Background tasks still report failures to the group with the reason and affected counts. Group reports now omit internal phrases about recording a run log or suppressing a notification. (#230)

All 169 suites passed on the merged changes, including 81 credential tests and 13 background-report tests.

### 中文

- 群聊回复在提到密码文件后给出凭据值时，现在会遮盖该值，保留可读的文件名。（#229）
- 后台任务失败时，群里仍会收到失败原因和受影响的数量。群通知会省略写运行日志和不发通知等内部说明。（#230）

合并后的 169 个测试套件全部通过，其中包括 81 项凭据测试和 13 项后台汇报测试。

## 0.2.235

### English

- **The widget launcher yields while the panel is open (#222).** Field report: with the panel enlarged or dragged (free windowing since v0.2.234), the panel's send row landed on the launcher's fixed anchor (right:24/bottom:24) and the two overlapped — the launcher button sat on top of the send button. The launcher now hides while the panel is open (it is redundant anyway — the panel's header button closes it) and comes back on close. Zero new CSS (reuses the global `.hidden`); the standalone page channel has no launcher and is unaffected. The panel can now be dragged anywhere without ever overlapping the launcher.
- **One run, one progress line (#223).** Field logs (box Nova): a reconciliation run received notes at 13:11 (the run's own notifier), 13:19 (the global progress pump), 13:21 (the notifier again) — two independent reporting systems on the same 10-minute cadence with different phase anchors, so the overlap read as "two notes 2 minutes apart". The pump now YIELDS conversations whose run carries a dedicated notifier (worker runs, scheduled runs, work windows): the dedicated notifier's cadence starts at run start and stops with the run, so it is the correct single line; the pump keeps serving conversations without one (inline chat turns — its original mission). Every yield is logged per tick (`yielded=N [ids]`) so a regression can never silently reintroduce the double line. Config knob semantics are unchanged (worker tasks still follow `longTaskProgressMin`, per the 2026-11-13 ruling).

Validation: all 149 test suites pass on the integrated code (three new suites: pump-yield behaviour with log-trace assertions, and notifier registry lifetime for worker runs and work windows), both TypeScript projects pass, and all 16 immutable regions remain unchanged.

Boundaries: the pump's cadence and knobs are untouched — this only removes the duplicate line; the 13:26-style turn-closing reply (the model writing a summary-shaped message when a long turn ends while background work continues) is conversational delivery and intentionally out of scope here.

### 中文

- **面板展开期间浮钮让位（#222）。** 现场反馈：面板被拖大或拖动（v0.2.234 自由窗化）后，发送行恰好落到浮钮的固定锚点（right:24/bottom:24）上，两者重叠——浮钮压住了发送按钮。现在面板打开期间浮钮隐藏（它本就冗余——面板头部有关闭按钮），关闭后恢复。零新增 CSS（复用全局 `.hidden`）；独立页面通道没有浮钮，不受影响。面板从此可以拖到任何位置而不会再与浮钮重叠。
- **同一 run 只有一条进度线（#223）。** 现场日志（盒子 Nova）：一个对账 run 在同群收到 13:11（run 专属通知器）、13:19（全局 progress pump）、13:21（通知器）三条进度——两套独立系统、同一份 10 分钟节奏、相位锚点不同，交错处读作「不到 10 分钟，2 分钟就发了」。现在 pump 对带专属通知器的 run 让位（worker run / 定时任务 run / 工作窗口）：专属通知器的节奏从 run 起点对齐、随 run 结束停止，是正确的唯一一条线；pump 保留给没有专属汇报者的会话（inline chat 长回合——它的原始使命）。每次让位都在 tick 日志留痕（`yielded=N [ids]`），回归若让双线复活可立即从日志定位。配置旋钮语义不变（worker 任务继续走 `longTaskProgressMin`，2026-11-13 裁定）。

验证：集成后全部 149 个测试套件通过（三个新套件：pump 让位行为含日志留痕断言、worker run 与 work window 的通知器注册表生命周期），两个 TypeScript 项目通过，16 个不可变区域未变。

边界：pump 的节奏与旋钮零改动——本次只去掉重复线；13:26 那类「长回合收尾时模型写总结体消息（后台工作仍在继续）」属于对话投递，刻意不在本版范围。

## 0.2.207

### English
- **「重新执行」now actually re-runs, deterministically**: the interrupt notice promised「回复『重新执行』我就重跑这一轮」— but when the user replied exactly that, the model asked「请告诉我要重新执行的具体任务是什么？」. Three defects stacked: the worker session's transcript is in-memory only (30 minutes of work history died with the restart), the notice never landed in the group's history (pushes are transport-only), and no code recognized the word. Now `inject()` intercepts the exact reply before routing: it finds the interrupted row in `worker_tasks` (where the original instruction survives verbatim) and spawns a NEW worker with the same instruction/source/creator/budget — zero dependence on any session history, zero model turns wasted asking "what should I re-run?". (Field regression found 2026-11-08: the 0.2.207 attempt also wrote worker deliveries into the source conversation's history — but worker user-turns never land there, so those copies arrived as orphan assistant fragments and POISONED the chat's rehydrated context. The history-write half was reverted in 0.2.208; the deterministic intercept needs no history.)

### 中文
- **「重新执行」现在真的会重跑，而且是确定性的**：中断通知承诺「回复『重新执行』我就重跑这一轮」——用户照做了，模型却回「请告诉我要重新执行的具体任务是什么？」。三层缺陷叠加：worker 会话的 transcript 是纯内存（30 分钟工作历史随重启消失）、通知从未落入群聊历史（推送只是传输层）、没有任何代码认识「重新执行」这个词。现在 `inject()` 在路由之前拦截这个精确回复：直接在 `worker_tasks` 表里找到被中断的行（原始指令原文就在那里），用它同样的指令/来源/创建人/预算 spawn 全新 worker——完全不依赖任何会话历史，不浪费一个模型回合去问「要重跑什么」。对话性投递（中断通知、重跑确认、最终结果）现在也会落入会话历史，群里模型能看到完整脉络。

## 0.2.206

### English
- **The progress watchdog no longer kills healthy browser waits**: a worker driving a bastion login polled `browser_screenshot` three times while the page loaded; the three identical frames tripped the identical-loop counter and the watchdog soft-stopped a HEALTHY turn — the user saw「⚠️ 执行未完成：This operation was aborted」while the log at that very moment read `最近活动 0s` (the task was visibly working). Observation tools (screenshot/read/evaluate/process polling/file listing) now get a separate, larger threshold — still finite, so a truly stuck observer is still stopped.
- **Scheduled/autonomous tasks report on the TASK cadence**: the scheduled-task runner's heartbeat read `longTaskProgressMin` (the chat knob, 10 min) instead of `taskProgressMin` (the task knob, 30), so a long-running task chatted every 10 minutes. The settings catalog text that said the chat knob covers「定时任务执行期」— the source of the confusion — is fixed too.
- **Owner authority is now global**: `hasAnyAdmin()` — the UNCLAIMED probe every admin gate consults before checking the caller — did not count owners, so a deployment whose only configured principal was its owner refused that owner with「管理员尚未设置」. Also fixed: the admin list, the last-admin guard, and role demotion now all count `ownerStaffIds`, and the demotion guard excludes the target from whitelist checks because a `people[]` entry SHADOWS a whitelist grant (otherwise demoting the only owner yields a claimed-but-unmanaged deployment). Owner can now manage config, scripts, knowledge and memory from a 1:1 chat, per the design contract that owner is a strict superset of admin.
- **An interrupted worker says so, once**: a worker left `running` by a dead process used to stay that way forever (progress notes promising「报告已生成完毕」followed by silence). Startup reconciliation flips stale rows to `error` with an honest notice — reason, warning that earlier progress notes were estimates, and a re-run offer. The notice is once-per-row (a reboot loop cannot produce a notice loop) and starts NOTHING: no re-dispatch, no re-queue, zero model turns.
- **Unattended updates wait for tasks to finish**: the update gate now requires「no task still owes a result」(queued/running workers, non-terminal work items), not merely a momentarily idle model — `isIdle` goes true BETWEEN two durable submissions of the same worker, which is exactly where a restart used to land.

### 中文
- **进度看门狗不再误杀正常的浏览器等待**：worker 过堡垒机登录时页面加载中连拍了三次 `browser_screenshot`，三次相同帧触发了 identical-loop 计数，看门狗把一个完全健康的回合 soft-stop 了——用户看到「⚠️ 执行未完成：This operation was aborted」，而停止瞬间的日志写着「最近活动 0s」（任务正在干活）。观察型工具（截图/读页/evaluate/进程轮询/文件列表）现在有独立且更大的阈值——仍然有限，真卡死的观察者照样会被停。
- **定时/自主任务按任务节奏汇报**：定时任务执行器的心跳读的是 `longTaskProgressMin`（聊天节奏，10 分钟）而不是 `taskProgressMin`（任务节奏，30 分钟），长任务每 10 分钟就推一次进度。设置目录里那句「聊天参数覆盖定时任务执行期」的误导文案（混淆的源头）也一并修正。
- **owner 权限真正全局化**：`hasAnyAdmin()`——所有 admin 门槛在检查调用者之前先查的「部署是否已认领」探针——不认 owner，导致只配了 owner 的部署把自己的 owner 拒之门外（「管理员尚未设置」）。同时修复：管理员列表、最后管理员守卫、角色降级守卫都补上 `ownerStaffIds`；降级守卫把 target 从 whitelist 检查中剔除——因为 `people[]` 条目会**遮蔽** whitelist 授权（否则把唯一 owner 降级会得到「已认领但无人管理」的部署）。现在 owner 可以在单聊里管理配置、脚本、知识和记忆，与「owner 是 admin 严格超集」的设计契约一致。
- **被中断的 worker 会说一声，且只说一次**：进程死掉后遗留的 `running` worker 曾经永远悬着（进度汇报说「报告已生成完毕」然后石沉大海）。启动对账把陈旧行翻成 `error` 并推送诚实通知——说明原因、警告之前的进度只是估计、并给出重跑选项。通知每行只发一次（重启循环不会造成通知循环），且**不启动任何东西**：不重派、不重排队、零模型回合。
- **无人值守更新等任务收尾**：更新门现在要求「没有任务还欠着一个结果」（排队/运行中的 worker、非终态工作项），而不是模型恰好空闲——`isIdle` 在同一个 worker 的两次 durable 提交之间会短暂为 true，那正是重启曾经落进去的位置。

## 0.2.205

### English
- **Windows on a small display finally shows its window**: a 1024×768 box ran three live processes — renderers, GPU, DingTalk connected — with no window handle at all, because the default 1360×860 window (and its 1060×680 minimum) did not fit the screen. The window now clamps to the real work area, and a `ready-to-show` guard re-centers and shows it if it ever lands off-screen.
- **An owner is an owner inside a worker**: task-tool scoping used the worker's own transcript id and `verifiedIMActor()` rejects non-IM prefixes, so an owner asking「当前有哪些自主任务？」in a worker was silently downgraded to the single-conversation path and got「当前没有已登记的自主任务」. Worker rounds now resolve to their ORIGIN conversation, and the actor lookup falls back to the transcript id (where the engine stamps it).

### 中文
- **小屏 Windows 终于能看到窗口**：1024×768 的盒子上三个进程都在跑（渲染器、GPU、钉钉已连接），却完全没有窗口句柄——默认的 1360×860 窗口（以及 1060×680 的最小尺寸）比屏幕还大。现在窗口按真实工作区夹取，并加一道 `ready-to-show` 守卫：一旦落在屏幕外就重新居中并显示。
- **worker 里的 owner 仍然是 owner**：任务工具的作用域用的是 worker 自己的转录 id，而 `verifiedIMActor()` 拒绝非 IM 前缀——于是 owner 在 worker 里问「当前有哪些自主任务？」被静默降级成只查本会话，回答「当前没有已登记的自主任务」。现在 worker 轮次解析回**来源会话**，身份查找也回退到转录 id（引擎实际存放它的地方）。

## 0.2.204

### English
- **Worker turns are serialized per session**: a message typed while the worker is still running used to hit the kernel's mutual exclusion ("Agent is already processing…") and surface as 「⚠️ 执行未完成」. Follow-ups now queue behind the running turn on a per-session chain (shared with the dispatch turn) and are answered next — never rejected, never dropped, never reported as a failure.

### 中文
- **同一 worker 会话的轮次串行化**：worker 还在跑时用户追问，过去会撞上内核的并发互斥（「Agent is already processing…」）并显示「⚠️ 执行未完成」。现在追问排在当前轮之后的会话队列里（与派发轮共用同一条链），跑完即答——不拒绝、不丢失、不报失败。

## 0.2.203

### English
- **Context management (context-management.md) implemented end to end**: durable rounds persist their memory anchors (memoryConversationId) on the execution record, so conversation-scoped memory survives tool calls — even after crash recovery; every IM turn now opens with a bounded context digest: who is in this conversation (recent speakers first, ≤10) and which tasks it recently ran (≤3, with worker IDs); finished workers land as searchable knowledge entries and a new worker_task_detail tool pulls the full record behind the prefix's worker:<id>. All injection paths pinned by mutation tests + budget assertions.

### 中文
- **上下文管理（context-management.md）全链路落地**：durable 轮把记忆锚点（memoryConversationId）持久化在执行记录上，工具调用期间——包括崩溃恢复后——会话级记忆不再丢失；每个 IM 轮次开头注入有界的上下文速览：本会话成员（最近发言优先，≤10）与最近执行的任务（≤3 条，带 worker 编号）；完成的任务落库为可检索知识条目，新增 worker_task_detail 工具按编号查完整记录。全部注入路径由变异测试 + 预算断言钉死。

## 0.2.202

### English
- **Follow-up routing now happens BEFORE task triage**: a running worker on a conversation owns the dialogue — a bare reply (like an OTP code the worker asked for) is injected into the worker's session instead of falling to the context-less inline chat. Field 2026-11-07: the worker said "send me the code", the user's reply was triaged as a question, and the inline session answered "waiting for which SMS?" — three contexts, zero continuity.

### 中文
- **追问判定提前到任务 triage 之前**：会话上有运行中的 worker 时，对话归它——用户的裸回复（比如 worker 要的验证码）注入 worker 会话，不再落进没有上下文的 inline 聊天。现场 2026-11-07：worker 说「把验证码发给我」，用户回复被判为问句，inline 会话答「你在等哪方面的短信？」——三个上下文零连贯。

## 0.2.201

### English
- **The 🤔 thinking reaction no longer flashes away on dispatched turns**: an empty reply (Router dispatched the message to a worker, silent by design) now parks the reaction on the message; it is recalled only when real output — worker progress or the result — actually lands on the conversation. Inline replies recall it as before.

### 中文
- **派发轮的 🤔 不再一闪而过**：空回复（消息已被 Router 派发给 worker，按设计静默）现在会把表情留在消息上，直到真实的输出——worker 的进度或结果——真正推送到该会话时才撤下。inline 回复照旧在回复落地时撤。

## 0.2.200

### English
- **Router/Worker is infrastructure again**: a dedicated `worker_tasks` linear state machine (queued → running → done | cancelled) replaces dispatch into `work_items`. A worker is one persistent durable conversation whose completion is a code event (the turn settling), not a parsed marker; `[[NEXT_CHECK]]` written there is inert text. Follow-ups continue the same session as conversation, not as state. The transitional oneShot prompt branches and the chat NEXT_CHECK gate are deleted.
- **One browser per profile, many tab owners**: the box playwright shim v5.1 attaches to a live Chromium (own tab, own pages) or launches as host with `--remote-debugging-port=0`; two-strike stale-endpoint sweep. Real-Chromium e2e verified on the box. Immutable discipline: no profile clones, no `connect_over_cdp`, taskkill on a browser is an incident.
- **Progress notes explain themselves**: timer install, first degraded push and every successful push are now logged (`progress pushed #N to <target>`); `taskProgressMin` vs `longTaskProgressMin` confusion documented.

### 中文
- **Router/Worker 回归基础设施**：新增独立 `worker_tasks` 线性状态机（queued → running → done | cancelled），派发不再写入 `work_items`。一个 worker 是一个持久 durable 会话，完成由代码事件（回合结算）判定而非解析标记；在其中写 `[[NEXT_CHECK]]` 只是惰性文本。追问是同一会话的对话延续，不是状态。过渡期的 oneShot prompt 分支与 chat NEXT_CHECK 闸门已删除。
- **一个浏览器多标签页**：盒子 playwright shim v5.1 附着到存活的 Chromium（自己的标签页、自己的页），无端点则作为宿主启动并带 `--remote-debugging-port=0`；残留端点两击清扫。已在盒子做真 Chromium 端到端验证。不可变纪律：不克隆 profile、不自己 `connect_over_cdp`、对浏览器 taskkill 属于事故。
- **进度汇报自证**：定时器安装、首次降级推送、每次成功推送都会留日志（`progress pushed #N to <target>`）；`taskProgressMin` 与 `longTaskProgressMin` 的语义区分已写清。

## v0.2.191 — Upgrade fix, dispatch on by default, concurrent workers

### English

**Upgrading to 0.2.190 broke every existing install's task queue (P0)**: `priority` was added to `CREATE TABLE` but not to the migration block. Because the table is created with `IF NOT EXISTS`, an existing database was never rebuilt — so every profile upgrading to 0.2.190 had no such column, and the first write threw `no such column: priority`. It went unnoticed because every test builds its fixture from `CREATE TABLE` (which always carries the newest columns); only an in-place upgrade exercises the `ALTER` path, and nothing tested it. Fixed, and the migration is now a testable function driven against a frozen pre-0.2.190 table with an assertion that no declared column is lost.

**Chat dispatch is now on by default**: the gray release validated the chain, so dispatch no longer needs a switch. Legacy configs that never stored the key inherit the new default; an explicit `false` still opts out. Only a message whose plan has ≥2 numbered steps, a long-running verb, and an admin sender is handed to the background — questions, single-step commands and non-admin senders stay inline.

**Workers run concurrently (5 per profile)**: this had to land BEFORE dispatch could default on. The window runner was strictly single-window, so routing chat tasks to it would have serialised the entire profile — strictly worse than the per-conversation queue it replaced (two chats could previously run in parallel). Windows are now claimed into a bounded pool of 5, each independently tracked. Three defects in the first implementation were caught by tests: a re-entrancy race that admitted 5 windows despite a cap of 2 (a window that settled instantly deleted itself mid-loop, so the size never grew), a non-idempotent wake timer that stacked two timers for the same instant, and a shutdown path that awaited in-flight sends and deadlocked on any session that ignores abort.

**A non-admin's task is no longer acknowledged and then dropped (P1)**: the dispatch path returned a courtesy warning ("this will continue in the session"), and the caller treats any non-empty result as "dispatched" — so a viewer's task was acknowledged in text and never executed. It now falls through to inline execution. The bug predates this release but was masked by the default-off switch.

### 中文

**升级到 0.2.190 打坏了所有既有安装的任务队列（P0）**：`priority` 加进了 `CREATE TABLE` 却漏了迁移块。建表用的是 `IF NOT EXISTS`，既有数据库根本不会重建——于是每个升级到 0.2.190 的 profile 都没有这一列，第一次写入就抛 `no such column: priority`。测试没抓到是因为所有 fixture 都用 `CREATE TABLE` 建表（永远带最新列），只有「原地升级」才走 `ALTER` 路径，而这条路径没有任何测试。已修复，并把迁移抽成可测函数，用冻结的 0.2.190 之前的表结构驱动，断言升级后不丢任何声明的列。

**聊天任务转后台改为默认开启**：灰度验证了整条链路，不再需要手动开开关。从未保存过该项的旧配置继承新默认；显式设为 `false` 仍然关闭。只有「规划 ≥2 编号步骤 + 含耗时动词 + 管理员发起」的消息才转后台——问答、单步命令、非管理员一律留在前台。

**Worker 支持并发（每 profile 5 个）**：这件事必须在默认开启之前落地。窗口执行器原本是严格单窗口，把聊天任务导过去会让整个 profile 串行——比它替代的「按会话排队」更糟（原来两个会话可以并行）。现在窗口进入上限为 5 的池子，各自独立跟踪。第一版实现里的三个缺陷都被测试抓到：重入竞态（上限设 2 却起了 5 个——瞬间完成的窗口在循环中途把自己删掉，计数永远长不起来）、非幂等的唤醒定时器（同一到期时间叠了两个）、关停路径等待 in-flight send 导致遇到不响应 abort 的会话时死锁。

**非管理员的任务不再「回执后消失」（P1）**：派发路径返回一句客气的警告（「该任务将继续在会话内执行」），而调用方把任何非空返回都当作「已派发」——于是普通成员的任务被文字确认后再也不执行。现在正确落回前台执行。该缺陷在本次之前就存在，只是被「默认关闭」的开关挡住了。

## v0.2.190 — Router/Worker dispatch, script authoring without escaping, heartbeat fix

### English

**Long tasks no longer occupy the chat (Router/Worker P1, gray release)**: the single biggest field complaint — a 09:42 monitor job holding a conversation for 85 minutes while a 10:21 message queued for 30 — is an architecture problem, not a model one. A message the planner judges task-shaped (≥2 numbered steps AND a long-running verb: deploy/scrape/batch/export/reconcile/build…) is now acknowledged and handed to a background work item; the chat stays responsive and progress/results push back to the same conversation. Triage is deliberately conservative: simple questions, single-step commands, question-shaped text, and EVERY failure mode (no plan, LLM down, non-admin sender, dispatch error) stay inline — a triage failure can never swallow a message. `general.chatDispatch` is OFF by default; with it off the behaviour is unchanged. Dispatched tasks also jump the queue (`work_items.priority` = 0 vs 100 for mined work) so "已转后台" cannot mean "queued behind a mining window".

**Authoring a script no longer means fighting three layers of escaping**: VE had no write tool at all, so creating a script meant inline `echo >` / `Set-Content` / `python -c` — JSON argument, shell quoting and the target language's syntax stacked on top of each other, failing repeatedly in exactly the way the user never asked about. New `write_text_file` takes the file body as an ordinary argument (UTF-8, no BOM), verifies by reading back, writes atomically (temp file + rename) so a failed write cannot destroy a working script, and is confined by the same whitelist as list/delete plus a deny-list for the app's own databases and config. The workspace lives in its own root, outside every profile.

**Progress notes actually fire again (P0)**: the IM heartbeat read `agent.state.isStreaming`, which the durable kernel never sets — so every tick returned silently and a 20-minute turn produced zero progress notes despite `longTaskProgressMin=10`. The fix had been written on 2026-11-03 but never merged to main. It now asks the kernel instead.

**Plans are gated and readable**: a plan is pushed to chat only when the work is estimated at ≥30 minutes (a task that finishes in a minute does not need a plan pushed at it), and what IS pushed is a short human outline — goal, flow, ETA — instead of a mechanical numbered checklist. The full steps still go to the executing turn as context.

**Recovery: parked messages are re-driven**: a submission left in `placed` (queued behind a run the restart killed) used to sit until recovery timed out, reporting "执行已暂停" for a message that never ran. Recovery now re-drives it with a durable `continue`.

**MCP: the guard test could not fail**: the test pinning "MCP tools are visible to the durable kernel" read `harness.registry`, which does not exist — so its assertions never executed and the fix shipped behind a permanently green check. Repaired, plus a real stdio end-to-end chain (startup connect, late connect, RBAC execution).

**Update watchdog: profile identity survives a mangled launch**: a main process without `--profile` was recorded as the default profile, so the watchdog relaunched it bare — an instance with no identity, and every later snapshot inherited it. The identity is now recovered from a child's `--user-data-dir` (requiring ≥2 agreeing children, so an orphan cannot confer the wrong profile).

### 中文

**长任务不再占死聊天（Router/Worker P1，灰度）**：最大的现场抱怨——09:42 的监控任务占住会话 85 分钟、10:21 的消息排队 30 分钟——是架构问题不是模型问题。规划判定为任务型（≥2 编号步骤 **且** 含耗时动词：部署/抓取/批量/导出/对账/构建…）的消息现在先进回执、再交给后台工作项执行；前台继续可聊，进度与结果回投同一会话。分诊刻意保守：简单问答、单步命令、提问形状、以及**任何失败**（无规划、模型不可用、非管理员、派发异常）一律留在前台——分诊失败绝不吞消息。`general.chatDispatch` 默认关闭，关时行为不变。转派的任务还会插队（`work_items.priority` = 0，挖掘任务 100），「已转后台」不会变成「排在挖掘窗口后面」。

**写脚本不再和三层转义搏斗**：VE 此前根本没有写文件工具，创建脚本只能用内联 `echo >` / `Set-Content` / `python -c`——JSON 参数、shell 引号、目标语言语法三层叠加，反复以与用户任务无关的方式失败。新增 `write_text_file`：文件内容作为普通参数（UTF-8 无 BOM）、写完读回校验、原子写（临时文件 + rename，失败不毁掉可用的旧脚本），并受与 list/delete 相同的白名单约束，另加应用自身数据库与配置的黑名单。工作区位于 profile 之外的独立根目录。

**进度汇报恢复推送（P0）**：IM 心跳读 `agent.state.isStreaming`，而 durable 内核从不设置该标志——每个 tick 静默早退，20 分钟的回合零进度（`longTaskProgressMin=10` 明明生效）。该修复 2026-11-03 就写好了但从未合入 main。现在改为问内核。

**规划加了时长门控、可读性提升**：只有预计 ≥30 分钟的任务才把规划推到聊天（一分钟就完的任务不需要被推一份规划），且推的是简短人话大纲——目标、流程、预计耗时——而不是机械编号清单。完整步骤仍作为上下文交给执行回合。

**恢复：已排队（placed）的消息会被重新驱动**：排在「被重启杀掉的那次运行」之后的 submission 原来只能干等到超时，并对一条从未执行的消息报「执行已暂停」。现在用 durable `continue` 重新驱动。

**MCP：那条守护测试根本不可能失败**：用来钉住「MCP 工具对 durable 内核可见」的测试读 `harness.registry`——该句柄不存在，断言从未执行，修复在永远绿的勾选下发布。已修复，并补了真实 stdio 端到端链路（启动期连接、迟到连接、RBAC 实际执行）。

**更新 watchdog：参数被剥离时身份不丢**：无 `--profile` 的主进程被记为 default profile，watchdog 于是裸启动它——一个没有身份的实例，且后续每次快照都继承这个空条目。现在从子进程的 `--user-data-dir` 反推身份（要求 ≥2 个一致子进程，防止孤儿子进程撞 PID 导致的错配）。

## v0.2.189 — task planning budget fix, progress push readability, turn-settle process inventory

### English

**Task planning actually delivers (field regression fix)**: the plan-ahead side pass still carried the hard-coded 512-token reserve that the 2026-11-02 ruling abolished for progress briefs — qwen's default-thinking alone blew the cap and EVERY plan was silently skipped (`generation hit the token cap`). The budget now lives in one place, `sidePassMaxTokens()` (max-output resolution, ceil(maxOut/0.8)), shared by the progress brief and the planner; the planner's side-call timeout aligns at 180s. Regression guards: the wiring test asserts each side pass delegates to the helper (a same-line literal or a decoy call turns it red — mutation-proved), and the helper's values are pinned by dedicated tests. An independent code review round (APPROVE, no P0/P1) inventoried all `generateSummary` call sites and numerically probed the clamp across 11 values.

**Progress pushes stop reading like delivery bugs**: scheduled-progress pushes hard-cut the last progress text with `slice(-500)` — mid-sentence, under a full title. The cut now lands on paragraph boundaries (`tailExcerpt`), honestly marked 「……（以下为上次进展的节选）」. The three autonomous-task push templates (progress / done / needs-human) gained basic structure: section separators and labeled metadata (下次跟进 / 跟进原因 / 恢复方式).

**Turn-settle background-process inventory (async by design)**: a monitor script kept running after its task result was already pushed and nothing told the user — silent strays read as delivery bugs. 5s after a turn settles (fire-and-forget; the settle path never waits on process bookkeeping), any still-running background process for that conversation is reported with sessionId/pid/command plus poll/kill guidance. Silent when nothing is running.

### 中文

**任务规划真正送达（字段回归修复）**：规划旁路仍带着 2026-11-02 裁定为进度旁路废除的硬编码 512 token 预留——qwen 默认思考单独就能吃满预算，**每条任务规划都被静默跳过**（`generation hit the token cap`）。预算收敛到一处 `sidePassMaxTokens()`（按模型 max-output 解析，ceil(maxOut/0.8)），进度旁路与规划共用；规划旁路超时对齐 180 秒。回归守卫：wiring 测试断言每个旁路必须委托 helper（同行字面量或 decoy 调用都会转红——变异实测），helper 数值由专项测试钉死。独立 code review 一轮（APPROVE，无 P0/P1）盘点全部 `generateSummary` 调用点并对钳制做 11 值数值探针。

**进度推送不再像投递 bug**：定时任务阶段进展用 `slice(-500)` 硬切上次进展——句子中间开口、顶着完整标题。现在切点落在段落边界（`tailExcerpt`），并如实标注「……（以下为上次进展的节选）」。三条自主任务推送模板（进展/完成/需人工）补基本结构：分节分隔线与字段化元信息（下次跟进 / 跟进原因 / 恢复方式）。

**回合收尾后台进程盘点（异步，用户裁定）**：数币监控的结果已推送，监控脚本仍在后台运行，没有任何消息告知用户——静默的游离进程被当成投递 bug。回合收尾 5 秒后（fire-and-forget；结算路径永不等待进程簿记），如该会话仍有运行中的后台进程，推送一条盘点（sessionId/pid/命令 + poll/kill 指引）；无运行进程则静默。

## v0.2.184 — work gates accept owner, progress notes finally push, per-model thinking levels

### English

**Owner-created autonomous work no longer bounces back to "awaiting human" (P0)**: the WorkService window gate — a separate inline check in `electron/main.ts`, not the `work.ts` gate fixed in v0.2.182 — still compared `resolveRole === "admin"` literally, so an owner-created work item passed creation, then EVERY execution window judged "admin identity missing" and wrote itself back to `waiting_human`. The field loop was: admin resumes → "re-queued" → next window bounced again. Both gates now share one authority, `isDeclaredAdmin()` (explicit declaration + rank ≥ admin), preserving the rule that a permissive `defaultRole` cannot resurrect a removed confirmer — while credential egress keeps the live `isAdmin()` (honours `defaultRole`) after a review catch.

**Autonomous-task progress notes actually push again**: every side-pass summary died with `Summarization failed: generation hit the token cap` — the 512-token reserve (409 after pi-ai's 0.8 factor) is SHARED by thinking and the answer, and default-thinking qwen consumed the whole budget on a 120-char report. The output reserve is now 4096 (still clamped by the model's max tokens), and thinking level is configurable per model.

**Per-model thinking levels (设置 → 模型 → 思考档位)**: each model can declare a pi thinking level (`off/minimal/low/medium/high/xhigh/max`). Capability semantics differ by supplier kind — relay (hand-entered baseUrl) suppliers take the declaration as the capability truth (the borrowed base model describes a different upstream); account-login suppliers keep the registry model's capability and the declaration only sets the requested level. `off` strips to "no level" (the literal form forces thinking ON on Anthropic-API models and can produce `max_tokens: null`); pi-ai's `clampThinkingLevel` degrades unsupported levels automatically; undeclared models behave exactly as before. Verified by payload-level probes (real `streamSimple` + `onPayload`) across four independent review rounds.

### 中文

**owner 创建的自主任务不再反复打回「待人工恢复」（P0）**：WorkService 的窗口开工门禁是 `electron/main.ts` 里另一段内联判断（不是 v0.2.182 修过的 `work.ts` 那处），仍按 `resolveRole === "admin"` 字面比较——owner 创建的任务创建成功，但**每个执行窗口**都被判「管理员身份缺失」写回 `waiting_human`。现场循环：管理员恢复 → 「已重新入队」→ 下个窗口又被打回。两处门禁现收敛到同一权威 `isDeclaredAdmin()`（显式声明 + rank ≥ admin），保留「permissive defaultRole 不能复活已移除确认人」的防护；凭据外发经 review 提醒仍用实时的 `isAdmin()`（尊重 `defaultRole`）。

**自主任务进度汇报恢复推送**：旁路总结全部死于 `generation hit the token cap`——512 token 预留（pi-ai 折算 409）由思考与正文**共享**，默认开思考的 qwen 在一段 120 字汇报上就能吃满预算。输出预留提到 4096（仍受模型 max tokens 钳制），且思考档位可按模型配置。

**每模型思考档位（设置 → 模型 → 思考档位）**：每个模型可声明 pi 思考档位（`off/minimal/low/medium/high/xhigh/max`）。能力语义按供应商类型分叉——中继型（手填 baseUrl）以声明为能力真源（借来的基底模型描述的是另一个上游）；账号登录型保持 registry 模型能力、声明只设请求档位。`off` 剥离为「无档位」（字面 off 在 anthropic API 模型上会强制开启思考、甚至产生 `max_tokens: null`）；不支持的档位由 pi-ai `clampThinkingLevel` 自动降级；未声明的模型行为与之前完全一致。经四轮独立 review 的 payload 级探针（真实 `streamSimple` + `onPayload`）验证。

## v0.2.183 — MCP settings UI, durable streaming for widgets, and a P0 widget CSS fix

### English

**Widget CSS fix (P0, all embedders)**: the loader's shared stylesheet ended `@keyframes ve-blink` one brace short. A CSS parser drops the ENTIRE stylesheet on an unclosed block, so `.launcher { position:absolute }` never applied and the floating button rendered off-viewport — embedders lost their entry point entirely (present since v0.2.179). Fixed, plus a real regression gate: the loader's evaluated stylesheet is parsed with a CSS parser and the launcher's `position:absolute` is asserted; reintroducing the bug turns the test red with "Unclosed block".

**Durable kernel now streams widget process events**: the durable kernel (the default) drives the harness pipeline and never calls `agent.prompt`, so `agent.subscribe` observed nothing and the widget fell back to a single JSON response — every embedder showed "spinner → whole answer at once". The runtime now attaches `watchEvents()` per turn, translates harness events into the same event vocabulary the legacy kernel emits, and delivers them through `SendCtx.onProcessEvent`; the widget feeds its SSE from that sink, so streaming works on BOTH kernels with zero consumer changes (event names, order, and the per-increment credential gate are unchanged). Hardened during review: a credential split across deltas can no longer leak its prefix (risky tail bytes are held back and released at turn end), tool failures report `isError` correctly, and the event watcher cannot leak past the turn.

**MCP settings UI**: the console gains an "MCP servers" section (enable toggle, server list with stdio/HTTP transport, per-server enable, args/env/headers editors, delete/add, and a per-server "test connection" that lists the tools it finds). Connection lifecycle is fixed alongside: dropped/replaced/disabled servers now close their stdio children (previously one leaked process per refresh), a failed tool discovery closes its transport, disposal coordinates with in-flight refreshes, and app quit waits (bounded) for teardown. Saving MCP config takes effect immediately (reconnect without restart), `${ENV}` references stay literal in storage and resolve only at connect time, and saving refuses rows that would be silently dropped.

### 中文

**小组件 CSS 修复（P0，影响所有接入方）**：loader 共享样式表的 `@keyframes ve-blink` 少一个闭合花括号。CSS 解析器遇到未闭合块会丢弃**整份样式表**，`.launcher { position:absolute }` 随之失效，浮钮渲染到视口外——接入方完全看不到入口（该缺陷自 v0.2.179 起）。已修复，并补上真正的防回归门禁：对 loader 实际求值的样式表用 CSS 解析器校验、断言 `.launcher` 的 `position:absolute`；把 bug 改回去测试立即以「Unclosed block」转红。

**durable 内核支持小组件过程事件**：durable（默认内核）驱动 harness 流水线、从不调用 `agent.prompt`，`agent.subscribe` 观测不到事件，widget 因此回落为一次性 JSON——所有接入方都是「转圈 → 整段出现」。现在 runtime 每回合挂 `watchEvents()`，把 harness 事件翻译成与 legacy 内核相同的词汇表，经 `SendCtx.onProcessEvent` 交付；widget 从这个 sink 喂 SSE——**两个内核都有流式，消费方零改动**（事件名、顺序、逐增量凭据门禁全部不变）。review 中加固：跨增量拼凑的凭据不再泄露前缀（风险尾部扣住、回合结束放行）、工具失败正确上报 `isError`、事件监听不会泄漏到回合之外。

**MCP 设置页**：控制台新增「MCP 服务器」分区（启用开关、服务器列表、stdio/HTTP 传输、单条启用、参数/环境变量/请求头编辑、删除/添加、逐台「测试连接」并列出发现的工具）。连接生命周期同步修复：被替换/禁用/移除的服务器现在会关闭其 stdio 子进程（此前每次刷新泄漏一个进程）、发现失败也会关闭传输、dispose 与在途刷新协调、应用退出等待（有上限的）清理。保存 MCP 配置立即生效（免重启重连）、`${ENV}` 引用在存储中保持字面量、连接时才解析、保存会拒绝会被静默丢弃的无效行。

## v0.2.182 — owner is a strict superset of admin / owner 是 admin 的严格超集

### English

Field bug: the deployment owner was asked to type the confirmation keyword before `run_command` would fire. The confirmation exemption compared `role !== "admin"` literally, so granting owner silently REMOVED admin powers. Fixed six gates to rank comparison (`ROLE_RANK`), per the design rule that every admin-gated action must accept owner: shell confirmation + allowlist, one-shot authorization, profile memory, scheduler resume, and the scheduler scope description. Low-privilege boundaries (operator/viewer refusals and downgrades) are preserved and pinned by tests.

### 中文

现场 bug：部署 owner 发起 `run_command` 被要求输入「确认」。确认豁免写的是 `role !== "admin"` 字面量比较，owner（rank 3）被当成非 admin。按设计规则「owner 是 admin 的严格超集，任何 admin-gated 动作必须接受 owner」修复六处门禁（统一改 rank 比较）：shell 确认 + 白名单、一次性授权、profile 记忆、定时任务续跑、任务身份描述文案。低权限边界（operator/viewer 的拒绝与降级）保持不变并有测试钉住。

## v0.2.181 — Copy embed snippet from the settings page / 设置页一键复制接入代码

### English

The settings page's "running" status line now has a **copy embed snippet** button: it builds the complete `<script src="http://<host>:<port>/widget.js" data-token=... >` tag from the listener's ACTUAL state — the real bound port (after automatic reassignment), the machine's LAN IPv4 when exposing to the network, and the saved token with HTML attribute escaping. Paste it into the business system and go.

### 中文

设置页「服务运行中」状态行新增**复制接入代码**按钮：按监听器的**实际状态**生成完整 `<script>` 标签——实际绑定端口（自动改派后也是准的）、暴露到网络时自动取本机局域网 IPv4、已保存的令牌（做 HTML 属性转义）。粘贴进业务系统即可接入。

## v0.2.180 — Configurable launcher icon / 浮钮图标可配置

### English

The widget's entry point is no longer locked to a text bubble: a business system can choose a built-in robot or spark mark, or its own image, and set the size.

- `launcherIcon`: `text` (default) | `robot` | `spark` | `url`
- `launcherIconUrl`: used when the icon is `url`
- `launcherSize`: 52 by default, clamped to 44–72

Built-in marks are inline SVG, so embedding the widget never requires a CSP allowance for an image host. Custom images must be `http(s)` (other schemes fall back to the text mark), are loaded with `no-referrer`, and degrade to the legacy "AI" bubble if they fail to load.

The default stays `text`, so existing embeds look exactly as before.

### 中文

小组件的入口不再固定为文字气泡：业务系统可以选择内置的机器人或星火图标，也可以用自己的图片，并调整尺寸。

- `launcherIcon`：`text`（默认）| `robot` | `spark` | `url`
- `launcherIconUrl`：图标为 `url` 时使用
- `launcherSize`：默认 52，限制在 44–72

内置图标是内联 SVG，嵌入方无需为图片域名配置 CSP 白名单。自定义图片仅接受 `http(s)`（其它协议回退为文字图标），以 `no-referrer` 加载，加载失败时回退为原有「AI」文字气泡，不会留下空白圆。

默认值保持 `text`，现有接入方的界面完全不变。

## v0.2.179 — Live process display in the embedded assistant / 嵌入助理的过程实时展示

### English

The widget now behaves like a real conversation: thinking, tool calls and streaming text appear as they happen instead of leaving the user staring at a silent bubble during a multi-minute turn.

- **Server-Sent Events**: `POST /api/widget/chat` with `Accept: text/event-stream` streams `meta → thinking_delta → tool_start → tool_end (with duration) → delta → done`.
- **Streaming stays behind the credential gate**: the widget serves a business system's users, so every increment is passed through the same outbound credential gate as an IM push. Text is accumulated and only gated increments are sent; the moment a credential completes across deltas, the client gets a `replace` and the bubble resets — no delta can ever carry a secret.
- **Client rendering** (bubble and full page share one set of rules): streaming text with a cursor, a collapsed "thinking process" panel, and tool-call rows with a spinner that resolve to ✓/✗ plus elapsed time.
- **Honest fallback**: the durable kernel (the default since v0.2.167) does not drive agent subscriptions, so it serves plain JSON instead of an empty stream; a "thinking…" placeholder keeps that path readable.

### 中文

小组件现在就是真正的实时对话：思考、工具调用、流式文本随发生随显示，不再让用户在一次几分钟的回合里对着无反应的气泡干等。

- **SSE 流式**：`POST /api/widget/chat` 带 `Accept: text/event-stream` 时按 `meta → thinking_delta → tool_start → tool_end（含耗时）→ delta → done` 推送。
- **流式同样走凭据门禁**：小组件面向业务系统用户，每个增量都过与 IM 群推送相同的出站门禁。服务端累积全文、只发送门禁后的安全增量；凭据跨增量拼齐的那一刻客户端收到 `replace` 重置气泡——任何一条增量都不可能带走凭据。
- **客户端渲染**（浮窗与整页同一套规则）：流式文本带光标、「思考过程」折叠面板、工具调用行（转圈 → ✓/✗ + 耗时）。
- **诚实回退**：durable 内核（v0.2.167 起默认）不驱动 agent 订阅，因此回退为普通 JSON 而不是空流；「正在思考…」占位保证该路径依然可读。

## v0.2.178 — Widget ticket auth & business-side role passthrough / 小组件票据鉴权与业务方权限透传

### English

The embedded assistant now honours the BUSINESS system's own account model: a user who is an admin over there can act as an admin here, and the port is closed to anyone without credentials.

- **Session tickets replace trust-the-browser role claims.** The business system's backend calls `POST /api/widget/session` (Bearer widget token + `X-VE-Secret` header) with `{user, role}` and receives a short-lived ticket (TTL 5 min). The browser only ever holds the ticket — the secret never reaches a page.
- **Tickets are bound to their declared consumer**: the exchange declares the `origin` (and optionally `clientIp`) of the browser that will use the ticket. A ticket replayed from another machine or origin is refused with a specific reason.
- **Roles ascend to admin, never owner**: a ticketed admin passes the same gates as a local admin (shell, settings, task management, confirmations); `owner` remains deployment-owner-only. A widget actor with no verified role is a viewer — `security.defaultRole` does not apply.
- **Reverse-proxy aware**: configure trusted proxy addresses; only their `X-Forwarded-For` is honoured, and only when the chain's last hop names the trusted proxy itself (fail-closed against forged chains).
- **CORS preflight allows `X-VE-Ticket`**, so the cross-origin embed works in real browsers.

### 中文

小组件现在尊重业务系统自己的账号体系：在那边是管理员的用户，在这里也能以管理员身份行事；而没有凭据的任何人都进不了这个端口。

- **会话票据取代「浏览器说了算」的角色声明**。业务系统后端调用 `POST /api/widget/session`（携带 Bearer 访问令牌 + `X-VE-Secret` 头）提交 `{user, role}`，换取一张短期票据（5 分钟有效）。浏览器只持有票据——接入密钥永远不会出现在页面里。
- **票据绑定「声明的使用方」**：换票时声明使用方浏览器的 `origin`（可选 `clientIp`）；票据被转到别的机器或别的来源会以明确原因拒绝。
- **角色上限 admin，永远到不了 owner**：持票据的 admin 与本地管理员走完全相同的门禁（命令、设置、任务管理、确认授权）；`owner` 仍是部署者专属。无票据的 widget 会话是 viewer——不受「默认角色」影响。
- **支持反向代理**：配置信任的代理地址后才会采用 `X-Forwarded-For`，且要求链的最后一跳就是该可信代理（对伪造链 fail-closed）。
- **CORS 预检放行 `X-VE-Ticket`**，跨域嵌入在真实浏览器中可用。

## v0.2.177 — Widget port allocation across profiles / 多 profile 小组件端口自动分配

### English

Running several profiles on one machine (`--profile Nova`, `--profile Orion`, …) used to break the widget: every profile defaulted to port 17880, so the second listener died on `EADDRINUSE` while the settings page still showed "enabled".

- **Automatic port allocation**: at startup the widget probes the configured port, and if it is busy walks forward from 17880 to the first free one, then **persists it into that profile's config** — the address stays stable across restarts, which matters because business systems embed a literal URL.
- **Manual "自动分配" button** in Settings → 助理小组件 to re-pick deterministically without a restart.
- **Failures are visible now**: the settings page shows "服务运行中 :17881" or the actual reason ("端口 17880 已被占用（可能是同机另一个 profile 的实例）") instead of one line in `main.log`.
- **Cross-mode conflict detection**: probing only the widget's own bind host is wrong — measured on macOS, a `0.0.0.0` holder does NOT block a later `127.0.0.1` bind (SO_REUSEADDR), so a loopback profile could claim a port a lan profile already owned. Ports are now treated as taken when **any** interface holds them.

### 中文

同机跑多个 profile（`--profile Nova`、`--profile Orion` 等）时小组件会坏：每个 profile 都默认 17880，第二个监听直接 `EADDRINUSE` 死掉，而设置页还显示「已启用」。

- **自动分配端口**：启动时探测配置端口，被占用就从 17880 往后找第一个空闲端口，并**写回该 profile 的配置**——重启后地址不变，因为业务系统嵌入的是写死的 URL。
- 设置页新增**「自动分配」按钮**，不用重启就能确定性地重选。
- **失败可见**：设置页直接显示「服务运行中 :17881」或真实原因（「端口 17880 已被占用（可能是同机另一个 profile 的实例）」），不再只是 `main.log` 里一行 WARN。
- **跨暴露模式冲突检测**：只探自己的绑定地址是错的——macOS 实测，`0.0.0.0` 已占用并不阻止之后 `127.0.0.1` 绑定（SO_REUSEADDR），loopback profile 会抢走 lan profile 已占的端口。现在只要求**任一接口**占用即判定为不可用。

## v0.2.176 — Embeddable assistant widget for business systems / 可嵌入业务系统的 AI 助理小组件

### English

A business system can now embed the virtual employee as an AI assistant panel — a floating bubble (Shadow DOM, no style leakage) or a full-page chat — served over a small HTTP surface on the VE host.

- **New widget server** (`GET /widget.js`, `GET /widget`, `GET /api/widget/config`, `POST /api/widget/chat`). Style follows the Alibaba Cloud console assistant: bubble → panel with title, greeting, suggestion chips, message list, Shift+Enter input, AI disclaimer.
- **Bearer token = access token**, not an admin credential. End users are addressed as `widget-user-<key>` and are **clamped to the viewer role** — `security.defaultRole` cannot lift them.
- **Widget conversations are a remote, untrusted channel** (`widget:` origin). They are not the local console: no profile-scope memory writes, no actorless admin path.
- **Same outbound credential gate as IM group pushes**: replies carrying credentials are withheld.
- **Abuse limits**: 256KB body cap, 4000-char message cap, 30 req/min per token+client, one in-flight turn per conversation.
- Configurable from Settings → 助理小组件 (port 17880, loopback/LAN exposure, token, title, suggestions, disclaimer, allowed origins).

### 中文

业务系统现在可以把虚拟员工嵌成 AI 助理面板——右下角浮窗（Shadow DOM，样式不互相污染）或整页对话，由 VE 主机上一个小型 HTTP 服务提供。

- **新增小组件服务**（`GET /widget.js`、`GET /widget`、`GET /api/widget/config`、`POST /api/widget/chat`）。样式对齐阿里云控制台 AI 助理：气泡 → 面板（标题、欢迎语、建议 chips、消息列表、Shift+Enter 输入、AI 声明）。
- **Bearer 令牌是访问令牌**，不是管理员凭据。终端用户身份为 `widget-user-<key>`，角色**强制封顶 viewer**——`security.defaultRole` 无法提权。
- **widget 会话是远端不可信通道**（`widget:` 来源），不等同本机控制台：不能写 profile 作用域记忆，也没有无 actor 的 admin 兜底路径。
- **与 IM 群推送同一道出站凭据门禁**：带凭据的回复会被拦下。
- **滥用防护**：body 上限 256KB、消息上限 4000 字、每 token+客户端 30 次/分钟、同一会话同时仅一个在途回合。
- 设置页「助理小组件」可配：端口 17880、暴露范围（本机/局域网）、令牌、标题、建议问题、免责声明、允许的来源域名。

## [0.2.91] — 2026-09-21

### 开源基线

首个开源发布版本。桌面形态的虚拟员工（Virtual Employee）应用：以 pi agent SDK 为对话内核、Electron 承载，接入钉钉/飞书等 IM 渠道，让一个真正动手干活的 AI 员工为团队服务。

### 核心能力

- **对话引擎**：多轮对话、自动上下文压缩（/compact 与阈值触发双通路）、长任务进度心跳、停滞看门狗（in-flight 模型调用视为存活）
- **IM 集成**：钉钉单聊/群聊（AI 卡片流式回复、表情回应、文件收发、@提及解析）、飞书、企微适配器
- **工具体系**：知识库（含向量检索与记忆层）、联网调研、浏览器自动化、本地文件、文档库、报告发布、受控命令执行、Computer Use 桌面操控
- **定时任务**：cron 调度、无人值守执行、结果自动推送回创建会话、跟随创建人权限
- **权限模型**：平台验证身份的三级角色（viewer/operator/admin）+ 会话能力门槛 + 危险操作「确认」门
- **自我运维**：应用自动更新（独立 watchdog 安装器 + 熔断）、运行遥测、失败聚类、改进提案回路、提示词自评测（prompt_lab）
- **不可变内核**：安全红线、数据真实性红线、权限判定、更新熔断等关键区域哈希钉死，变更必须显式确认

### 暂未开源的历史能力

内置提示词中沉淀的特定部署环境运维经验（登录态实测、堡垒机 canvas 操作等）已从开源版本中移除，核心红线（不泄露凭据、不编造数据）完整保留。
