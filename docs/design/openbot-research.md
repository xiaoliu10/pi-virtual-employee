# OpenBot（CopilotKit/OpenBot）调研与 VE 借鉴设计

> 真实意图：同为「企业里的 AI 同事」，研究 OpenBot 的架构/治理/生态，提炼 VE（pi-virtual-employee）可落地的借鉴点——不是接入选型，是学习对象。
> 日期：2026-11-15 · 状态：草案
> 材料来源：3 个并行调研 lane（架构与隔离 / 治理与审批 / 协议与生态），全部经 `gh api`/clone 直读 GitHub 源码、OpenAPI 规范、issue 原文（main @ `93e1d5d`，2026-11-14；v1.0.3，2026-11-14）。OpenBot **后端源码不在公开仓库**（见 §2.3），可借鉴面 = 文档注释 + OpenAPI + 前端模板 + issue 教训。

## 1. 现状与接入点（VE 侧事实，均读自代码）

| VE 已有 | 位置 | 形态 |
|---|---|---|
| RBAC 四级角色 + 每能力门槛（immutable） | `src/security/permissions.ts` | viewer/operator/admin/owner；`CAPABILITY_MIN` 无 mcp 项 → 默认 viewer；会话级 `conversations[].floors` 可抬高 |
| shell 白名单 + 审计 | `src/engine/tools/shell.ts` | `capabilities.shell.allowedCommands`；cmd.exe 组合命令拒绝；`shell-audit.log` **best-effort** append（写失败仅 console.error） |
| 浏览器域名白名单 | `src/browser/browser-service.ts:411-423` | `browser.allowedDomains` **空 = 不限制**；`host === d \|\| host.endsWith("." + d)`；仅 navigate/click/type 等入口校验，JS 执行继承已放行页的边界 |
| 出站凭据脱敏 | `src/im/credential-egress.ts` | 原地打码 + fail-closed 兜底；「验证码」刻意豁免（waiting_human 流程邀请用户在会话里发码） |
| 运行遥测 | `src/db/telemetry-store.ts` | `turn_events`/`tool_events` 本地 sqlite，90 天 prune，无消息正文，error 截 300 字符；**无 initiator 概念字段** |
| 能力开关 | `src/engine/tools/capabilities.ts` | 对话侧 manage_capabilities，admin 口令确认 |
| 审批 | `src/engine/tools/admin.ts` + permissions | 一次性「确认授权」（单次、10 分钟、需管理员整句）；调度任务链式身份传递（PR #104） |
| 隔离形态 | — | Electron 单机、共享 Playwright chromium 实例、无容器、Cua 驱动桌面控制、sqlite 单库 |
| 协议 | `src/acp/` | ACP server（loopback+Bearer）已发布；MCP 客户端（用户配置 + ACP 会话级注入 PR #221） |

关键缺口（对照 OpenBot 后）：① 浏览器/高风险动作**无决策级审计行**（只有 tool_events 结果行，不记「哪条规则放行/拒绝」）；② telemetry 无 initiator 区分（人/定时/部署）；③ `allowedDomains` 空表 = 全放开（与 fail-closed 反向）；④ 共享浏览器无 tab 上限与闲置回收（一个 agent 的重页面可拖死整机）；⑤ 凭据仍走「聊天里发码/密码」+ 出站打码兜底。

## 2. 外部调研要点

### 2.1 架构与隔离（lane 0）

- **后端闭源**：`docs/development.md`——"The API server, the computer and the supervisor run from the published OpenBot images... The database schema and its migrations come with the server image." 开源 = MIT 应用模板（React 前端/Tauri 壳/agent harness 适配器/OpenAPI 规范/极密文档）。
- **四层隔离**：容器（每 person 一台 computer，Isolated Bot 独占容器，可选 gVisor）→ 网络（`data`/`default` 两网，server 唯一跨网者；compose 注释记录了一次真实渗透取证：computer 容器经网关摸到 postgres 凭据）→ 令牌（每机 `HMAC-SHA256(部署token, "…\n<kind>:<id>)"`，源于 Bot 从 `/proc/1/environ` 读走全局 token 的事故；`shared/computer-token.ts`）→ 出站（filter proxy 四档 allow_all/defaults_plus_allowlist/allowlist_only/deny_all，策略未送达前**一个包不出**，云 metadata 任何模式都拒；明说 raw socket 不归它管，是 NetworkPolicy 的活）。
- **computer 容器环境剥离**："The computer's container is given none of the server's settings, so a Bot's shell there reads no key, no licence and no database address."
- **并发**：Postgres 队列 `work_items` + `FOR UPDATE SKIP LOCKED` + DB 时钟租约 + 尝试上限 + advisory lock 选主；server 自跑，无独立 worker。
- **资源回收**：cgroup v2 working-set 感知（85% 阈值关 LRU 浏览器，默认 8 个上限 + 30 分钟闲置）；Bot 后台 tab 10 分钟回收。issue #879：改造前"几个重页面就把容器顶爆，OOM kill 一次带走所有 Bot 的浏览器"。
- **BYO model**：vault 加密落库、write-only、API 永不回读、admin-only、全审计；tenant `model.yaml` 声明 provider + credential_secret_ref。

### 2.2 治理/审批/审计（lane 1）

- **统一动作网关（server 侧，非 computer 本体）**，固定五步："1. resolve the target; 2. evaluate the current action policy; 3. write an audit row for the decision; 4. call the computer only when the decision forwards; 5. write a second audit row if a forwarded action fails."
- **策略引擎**：规则 = CEL 表达式；`{mode: enforce|dry-run, deny[], allow[]}`；**deny 先于 allow**；**fail-closed**："a missing or empty policy permits nothing, a broken deny rule denies, and a broken allow rule does not permit"；畸形配置拒绝启动；企业前置快照没加载 = 全拒。
- **initiator 语义**：`initiator_kind` ∈ person/deployment/routine/responsibility/memory/handoff，随**部署签名的 run assertion** 下发——"A Bot cannot relabel its own run, because the assertion is signed by the deployment."；策略可检 `initiator.kind`（区分「有人在看」与无人值守）。
- **审批**：四层优先级（行为类别硬问 > 规则最严匹配 > Auto-review > Extra vigilant），最严胜出；四档回答（once/conversation/always/deny）+ 第五态 **hand_off**（改密码类 Bot 不可能代答的动作 → "I did it myself"）；本机文件夹命令审批 **2 分钟窗口且默认拒绝**，倒计时从「人真正看到」起算（issue #1604）；审批话术由 shared 层单向导出防两侧漂移（`shared/approval-outcomes.ts`："so the Bot reports it truthfully and does not go looking for another way round"）。
- **审计**：`audit_events` 单表，**append-only 由 DB 触发器强制**（issue #205 实证 `prevent_audit_event_mutation()`——"Recovery is not removing the row, it is rotating the secret"）；字段含 actorUserId + initiatorKind/Id + decisionAllowed + decisionRule；秘密只记「请求过/给过 + 字符数」；CSV 导出转义公式注入、导出本身入审计；**无保留期上限**（VE 反而有 90 天 prune）。
- **凭据**：vault 是一级原语，"a Bot never sees what is in it"；网页登录走 **sign-in request**——人在私有表单填写，"what they type goes to the Bot's browser and nowhere else"；按站点 origin 匹配 + 过期。

### 2.3 协议/生态/反面证据（lane 2）

- **协议**：外部 agent 接入走 **AG-UI**（CopilotKit 自家协议，16 种事件，SSE/WS）；**ACP 全树零匹配**；MCP 仅 remote HTTP（+OAuth PKCE），stdio 无原生支持（#1685 open）。工具窄化哲学：">50 工具收进 search_tools… It is not a boundary… The grant, the policy and the audit row decide what may happen."
- **IM 通道：MIT 仓库零 IM 代码**；Slack/Teams/Telegram 在闭源镜像/hosted；**Feishu 社区 PR #413 被维护者以「具名第三方通道不进模板默认值」拒绝合并**（Slack PR #297 两轮 review 后同样关闭）；钉钉/企微连 issue 都没有。
- **成熟度**：3 个月 12.4k stars / 58 贡献者（第一名独占 678 commits，单点明显）；v1.0.0（11-09）**4 天后（11-13，PR #1530）把 server/worker/toolkit/supervisor/agent-computer/Helm 全部移出仓库改闭源镜像**；持久会话/记忆/治理 = 「CopilotKit Intelligence」单独授权（本地免费需账号登录，K8s 生产收费）；维护者 HN 自述 "this is in alpha"。
- **Windows 薄弱**：依赖 WSL2 + Podman；中文 locale 初始化失败（#1550）；无 Linux Desktop（#1536）；升级 `requiresDowntime: true`、`rollbackCompatible: false`、recovery=restore-backup。
- **安全流程缺口**：无 SECURITY.md，多个 SSRF/绕过经 issue 明文提交（#700/#684）。
- **同名混淆**：`nightly-labs/openbot`（7.9k★，license 未声明）；`openvort/openvort`（393★，AGPL，**支持企微/钉钉/飞书**——与 VE 生态位最重叠的是它而非 OpenBot）。

### 2.4 直接可抄的「绕过面教训」（issue 原文 → VE 回归测试原料）

| Issue | 绕过手法 | 对 VE 的意义 |
|---|---|---|
| #101 | 官方 "Never submit a form" 规则被 `computer_type(submit:true)` 绕过——同一意图多条工具通道，policy subject 只盯了 `key=="Enter"` | VE 白名单/开关按**意图**而非工具名设防；新增工具时审「同语义旁路」 |
| #205 | MCP URL 校验被 trailing dot / `.svc` 后缀 / URL 内嵌凭据（`https://oauth:s3cret@…`，且 verbatim 进 append-only 审计表）绕过 | `browser-service.ts` 的 `endsWith` host 匹配与凭据类 URL 需回归测试；审计写入前按字段值而非字段名脱敏 |
| #36 | agent endpoint 校验被 **307 重定向**绕到云 metadata；修复 = 每跳重校验封顶 3 跳；**DNS rebinding 明示未关**（"a name that passes and then resolves to a private address between the check and the connection still gets through"） | 核实 VE navigate 是否对重定向逐跳校验 allowedDomains；残余风险如实声明 |
| #1604 | 审批倒计时从 dialog 创建起算 → 排队审批「到人手上已过期」；修复 = 从「人看到」起算 | VE 看门狗/超时锚点核对（推断：VE 的 10 分钟授权窗口从回复时刻起算，IM 场景人与消息几乎同时，风险低——需核实） |
| #1235 | 出站 filter **明确拒绝**给 app loopback 加 proxy bypass（会开策略后门） | VE 若做任何代理/白名单，不留 loopback 例外面 |

## 3. 方案对比与推荐

**方案 A（推荐）：治理骨架渐进增强**——不引入 OpenBot 的网关层/CEL/容器，把它的三条跨层一致性机制移植进 VE 现有结构。改动面小、全部落在既有文件、不新增运行时依赖。为什么不用更简单的替代（什么都不做）：VE 现有三张散表（shell 白名单/allowedDomains/egress）各自为政且审计粒度不同，OpenBot 的价值恰恰在「决策先审计、initiator 可区分、绕过面有测试」这三件跨模块的事，零散打补丁学不到。

**方案 B（独立候选，需拍板）：凭据私有通道**——对标 sign-in request：小组件私有表单收凭据 → Electron safeStorage 落盘 → 直达目标（浏览器/storage），不入对话历史、不入记忆、出站审计只记字符数。根治两个现患：spay 登录反复 `EXPIRED inputs=3`（用户在聊天里发码，时序赌运气）与 credential-egress 被迫豁免「验证码」。改动面大（新通道 + 加密存储 + 审计），收益也大。

**方案 C：明确不抄清单**（防过度设计）——容器/computer per-Bot/supervisor/Postgres SKIP LOCKED 队列（单机 sqlite 简单租约已够）/AG-UI（VE 已投 ACP+MCP，两协议族无桥接）/Intelligence 式外置依赖（#987 证明它自己都在修这个坑）/SSO/SCIM/LISTEN-NOTIFY。战略定位两条：① VE 的 IM-first（钉钉直连、单机盒子）生态位正是 OpenBot **明确拒绝做**的（拒绝具名通道 PR），无正面冲突，是差异化优势；② OpenBot v1.0 四天后抽走内核源码是「开源信用自杀」的反面教材——VE 坚持全开源不动摇。

## 4. 详细设计（方案 A，四个独立可验证切片）

### A1 决策级审计行：先审计、后执行、失败补行

- **数据流（改后）**：`browser`/`computer` 高风险动作 → resolve 目标（URL/host/应用名）→ 评估现有 gate（allowedDomains / allowedApps）→ **先写一行审计**（含 decision + 命中的规则名，如 `allowed_domains` / `domain_not_listed`）→ 放行才执行 → 执行失败补第二行。
- **文件**：`src/browser/browser-service.ts`（navigate/assertAllowedHost 处，决策行 + 失败行）；`src/engine/tools/shell.ts`（现有 audit() 事件补 `decision` 与 `rule` 字段——白名单命中/拒绝现在只记结果不记原因）；审计落点沿用 `shell-audit.log` 同目录新增 `action-audit.log`（或并入现有文件，实现时定，倾向独立文件避免 shell 专属语义）。
- **兼容**：纯增量字段，无消费方破坏；immutable 区不涉及（shell.ts 有部分在守卫区外，动手前核对 manifest）。
- **测试**：放行/拒绝/执行失败三行各断言一次；拒绝行含规则名。

### A2 initiator 进遥测：区分「有人在看」与无人值守

- **文件**：`src/db/telemetry-store.ts`（`tool_events`/`turn_events` 加 `initiator_kind` 列：person/routine/deployment/handoff，映射自 VE 既有身份模型——调度链式身份 PR #104 已区分发起人，runtime 处把 kind 传给 recordToolTelemetry/recordTurn）；查询侧 `my_stats`/失败聚类加「无人值守」过滤维度。
- **测试**：定时任务 turn 记 `routine`、IM turn 记 `person`、ACP turn 记 `deployment`（推断命名，实现时对齐 VE 术语）；存量行为不变（列可空）。

### A3 白名单绕过面回归测试集（先验证、后修复）

- **第一步（验证切片）**：写测试实测 `browser-service.ts` 对以下输入的行为——`evil.com.`（trailing dot）、`attacker-allowed.com` 内嵌凭据 URL（`http://user:pass@host/`）、navigate 后 30x 重定向到非白名单域（是否逐跳校验）、大小写混合 host。**测试先行，红了才改**（OpenBot 自己的教训就是规则模板自带洞 #101）。
- **修复原则**：host 归一化（root-anchored、去 trailing dot）在 `assertAllowedHost` 入口；重定向逐跳重校验封顶跳数；凭据内嵌 URL 直接拒绝并在审计行记 `credentials_in_url`。残余风险如实写注释（DNS rebinding OpenBot 都明示未关，VE 若不解决就声明，不假装关掉）。
- **文件**：`src/browser/browser-service.ts` + 新增 `scripts/test-browser-allowlist-bypass.mjs`。

### A4 浏览器资源防线：tab 上限 + 闲置回收

- **对标**：#879（OOM 一锅端）——VE 共享 Playwright 实例上任何 profile 的重页面都能拖死整机。
- **文件**：`src/browser/browser-service.ts`：per-profile 活跃 tab 上限（配置 `browser.maxOpenTabs`，默认 8，对齐 OpenBot）+ 后台 tab 闲置回收（默认 10 分钟，配置可关）；回收前若 tab 有未读截图/下载引用则跳过（保守优先）。
- **测试**：开 9 个 tab 断言第 9 个触发 LRU 关闭；闲置计时用注入时钟。

### 实施顺序与验证

A3（测试先行，纯脚本零风险）→ A1（审计增量）→ A2（telemetry 增量）→ A4（行为改变，最后）。每个切片独立 PR、独立可回滚；全部不触碰 immutable 守卫区（动手前逐个核对 manifest）。

### 风险与回滚

A1/A2 纯增量字段，回滚 = 还原文件；A3 若全绿则零代码改动；A4 改变浏览器行为，回滚 = 配置调大/关闭 + git revert。发布遵循既有门禁（149 套件 + typecheck + verify:immutable + 双端 verify:asar）。

## 5. 盲区与待拍板

- **未验证**：VE navigate 对重定向的现行行为（A3 第一步就是验证它，测试先行）；「确认授权」10 分钟窗口的起算点（#1604 教训，需核对代码）。
- **证据边界**：OpenBot 后端闭源，治理描述全部来自其文档注释/OpenAPI/issue——文档写得极密（含真实事故取证），但 Alpha 阶段文档与镜像实际行为可能漂移；star/活跃度数据为 2026-11-15 时点。
- **未评估成本**：若未来要做 OpenBot 式统一策略表（CEL deny/allow），需选型 CEL JS 实现 vs 自研简单谓词——本次刻意不做（VE 三张散表各自语义清晰，统一化收益低于迁移风险），仅记为远期选项。
- **需用户拍板**：
  1. 方案 A 四个切片是否立项、按何顺序（推荐 A3 先行）；
  2. 方案 B（凭据私有通道）是否立项——改动面大，但根治 spay 验证码现患；
  3. A4 的默认值（maxOpenTabs=8 / 闲置 10 分钟）是否符合盒子实际负载。
