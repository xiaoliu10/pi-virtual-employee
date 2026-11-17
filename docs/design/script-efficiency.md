# 脚本自动优化（RSI Script Efficiency）— 已实现切片

状态：已实现（PR 待审）。设计总纲见研究阶段的 `rsi-script-efficiency.md`（未入库，内部调研材料）；本文档描述**实际落地**的默认关闭切片。

## 0. 用户可见语义（一句话）

`rsi.scriptEfficiency.enabled`（布尔，**默认 false**）。开启后：员工每次用 `run_script` 跑 `.py` 脚本，若脚本里存在「固定 `sleep` 紧邻显式就绪守卫」这一类可独立验证的保守优化，系统自动分析 → 独立验证 → 通过后原子应用；验证失败或证据不足一律保留旧版本；关闭后停止新优化、丢弃未应用候选，不影响运行中任务。

没有逐候选人工审批（用户 2026-11-17 裁定：开启即全自动；开关本身是唯一授权点）。

## 1. 组件

| 组件 | 路径 | 职责 |
| --- | --- | --- |
| Python 分析器 | `resources/script-efficiency/scan_python.py` | stdlib-only CLI（`analyze`/`verify` 子命令，UTF-8 JSON stdin/stdout）。绝不 import/执行目标脚本；错误信息不回显源码 |
| 生命周期服务 | `src/engine/script-efficiency/service.ts` (+`contracts.ts`/`store.ts`) | 观测自然运行、排队能力（单 worker）、代际（epoch）取消、应用前多重校验、原子替换、版本台账、回滚 |
| 配置与订阅 | `src/db/config-store.ts` | `rsi.scriptEfficiency.enabled` 默认 false；`subscribe()` 在持久化后同步通知（关闭=同步代际递增+中止在途实验） |
| 设置面 | `renderer/src/pages/SettingsPage.tsx`（通用页开关卡）+ `manage_settings` 工具 | 桌面设置页开关；**对话中修改**：管理员 IM 单聊 `manage_settings set rsi.scriptEfficiency.enabled true/false`（需「确认」，完全访问模式直接执行；保存即生效无需重启）；`rsi_status`/`rsi_rollback` 动作 |
| 接线 | `src/engine/definition.ts`、`src/engine/tools/run-script.ts`、`src/engine/engine.ts`、`electron/main.ts` | 服务注入；`run_script` 观测；打包路径（asarUnpack）与 will-quit 释放 |

## 2. 安全模型（为什么这是保守的）

1. **观察，从不重放**：服务只通过 `run_script` 的自然运行获取「基线正常」证据；分析/验证只把**源码文本**喂给分析器 CLI，从不执行业务脚本。
2. **极窄的可变换集合**：只有模块级 `time.sleep(<正数字面量 ≤30>)` 紧邻已存在的显式 Playwright 就绪守卫（`wait_for_selector` / `locator.wait_for` / `expect(...).to_be_visible`，且显式有限正超时）才产生候选（删 sleep 行 = 整行置空，其余字节逐一保留）。shadowing/重赋值/未知接收者/sleep-后紧跟动作/嵌套作用域/动态参数/timeout=0 全部保守拒绝。
3. **独立验证器**：重解析前后 AST，要求「除允许行外逐字节一致 + 业务语句与守卫仍在」。这是**受限变换保证**，不是业务等价证明。
4. **应用闸门**（全部满足才落盘）：验证 ok + 代际未变 + 基线 sha256 复读一致 + 该路径无**被观测到的**活跃运行；同目录临时文件 + rename 原子替换，保留文件 mode。（「被观测到」的边界见 §3——后台启动与关闭期间开始的运行不在租约内。）
5. **版本台账**：baseline/candidate 私有副本（0600，存储目录 0700）、版本记录原子 JSON、pending 崩溃恢复（重启后按当前哈希归类 applied/interrupted）。
6. **自动回滚**：已应用候选在同一脚本**之后一次自然失败运行**时自动恢复基线（哈希守卫比对，绝不重放脚本；成功运行与被拒绝/中止的运行都不会消费已武装的回滚）；管理员也可随时 `manage_settings rsi_rollback`（需确认）。重启后开关为关时，`rsi_status` 仍会读取已存在的持久记录（版本 id 可发现、可回滚）；RSI 从未开启过的实例零 IO。
7. **关闭即停**：`subscribe` 同步递增代际并中止在途分析/验证；迟到且无视 abort 的注入 promise 也会被代际闸门丢弃（测试覆盖）。已应用版本保留（不自动回退历史）。

## 3. 刻意的限制（诚实边界）

- **目标人群**：模块级、同步 Playwright、`sync_playwright().start()` 可静态溯源的 `.py` 脚本。`with`/函数内/嵌套套件/异步改造/重试退避/限速逻辑**不在**本切片。
- **后台启动观测**：`background=true` 的 `run_script` 记录「启动正常」并允许进入分析；其真实结束结果本切片不观测——失败自动回滚依赖一次被观测到的同步失败运行。**租约边界**：后台启动即释放活跃租约，因此「无活跃运行」闸门只对同步运行完整生效；被改文件对仍在运行的后台解释器无影响（CPython 启动时已读入源码），风险仅剩运行中惰性 import 读到新文件——而新文件是已验证等价的受限变换。
- **关闭期间开始的运行不被追踪**：开关关闭时 `beginRun` 直接返回（零 IO），这些运行不持租约；若随后开启开关并有同路径运行完成应用，理论上可能替换一个关闭期间启动、仍在运行的脚本的磁盘文件（同样受「已验证等价变换」约束）。
- **拒绝/中止/环境损坏不算证据**：执行闸门拒绝（refused）、用户中止（killed）、外部终止同步进程（exited 且 code=null）、以及 spawn 失败（如 python 不存在，脚本从未启动）都不产生任何记录、不入队、不触发回滚（skipped finish 仅释放租约）。
- **rename 不是 OS 级哈希 CAS**：服务管理的租约内无竞态；外部进程绕过租约并发写同一文件不在防护范围（无活动写入假设）。
- **无 fsync 断电持久性声明**：原子写 + pending 恢复覆盖进程崩溃，不覆盖掉电；副本保留可手工恢复。版本台账按路径保留最近 10 个终态版本并删除其私有副本（pending 永不剪枝）。
- **符号链接父目录一律拒绝**（macOS 上注意传 `/private/tmp` 规范路径）。受保护根目录同时覆盖 POSIX（/etc、/usr、/System 等）与 Windows（C:\Windows、Program Files、ProgramData，不区分运行平台）；应用自带安装目录经 `allowedScript` 钩子显式排除。`rsi_status` 为管理员读（单聊白名单管理员，无需确认）；`rsi_rollback` 为确认写。

## 4. 打包与运行时路径

- `build-electron.mjs` 将 `resources/script-efficiency/` 复制进 `dist-electron/resources/`；`electron-builder` `asarUnpack` 增加 `dist-electron/resources/script-efficiency/**/*`——分析器是普通 python 文件，必须能被子进程按路径执行，不能留在 asar 内。
- 运行时：打包版取 `process.resourcesPath/app.asar.unpacked/dist-electron/resources/script-efficiency/scan_python.py`，dev 取 `__dirname` 同相对路径；python 命令 Windows 用 `python`、其余 `python3`。
- 存储：`<userData>/script-efficiency/`（版本副本与记录）。关闭状态下零 IO（连接收都不创建目录）。

## 5. 验证

- 单元：`scripts/test-rsi-config.mjs`（6，配置/订阅）、`scripts/test-rsi-service.mjs`（17，生命周期全场景，注入 stub + 真实 CLI 传输）、`scripts/test-rsi-python.mjs`（17 组 fixture，真实 python3）。
- 集成：`scripts/test-rsi-integration.mjs`（6 场景，真实 ConfigStore + 真实分析器 CLI，目标脚本不执行）：默认关零 IO / 真实应用闭环 / 幂等 / 验证失败保留旧版 / 中途关停丢弃 / 后续自然失败自动回滚。
- 门禁：`npm run test:all`（153 套件）+ `npm run typecheck` + `npm run verify:immutable`（16 区域；本 PR 含一次 `IMMUTABLE_ACK` 登记见 commit 88b99a3）。

## 6. 后续路线（未实现，仅记录）

S1 更广的等待改写需运行时证据（profile 空闲比）；对账类带写副作用的脚本永远不做新旧双跑；S2+ 见内部研究文档。
