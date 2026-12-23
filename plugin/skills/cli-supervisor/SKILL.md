---
name: cli-supervisor
description: Orchestrate external CLI engines via commandcodex role routing (execute slot for heavy coding/testing and review slot for plan/code reviews), keeping Antigravity responsible for planning, arbitration, and final verification.
---

# Antigravity ⇄ 多引擎角色协同（执行槽位 + 审查槽位）SOP

## 派工

1. **工具简称 `ccx` 与档位路由（默认分级自动流水线）**：`ccx` 等价于 `commandcodex`（支持 `ccx presets`、`ccx use <档位>`、`ccx doctor` 等）。内置 **日常档（`daily`）**、**攻坚档（`deep`，兼容“深度/高配/旗舰/重载/heavy”）**、**全 Codex 档（`codex`）**。AGY（主控）定架构、出方案、裁决与收尾；`≤50 行`、`1–2 文件` 的小修直接本地闭环。`>50 行` 或 `≥3 文件` 的中大型编码任务无需用户口头指定步骤，默认自动走完 **「AGY 出方案 → `worker_review(target:"plan")` 预审 → `worker_send` 编码测试 → `worker_review(target:"code")` 收敛审查 → AGY 裁决收尾」** 四步闭环（用户明确要求直接修改或跳过审查除外）。规划轮重锚点（文件路径、符号名、行号、不变量与验收条件）禁写大段伪代码；`worker_review(target:"plan")` 检出的局部边界意见（如空值/正则/测试断言）授权执行轮直接合入派工指令，免 `enter_plan_mode` 重写整份计划（架构方向冲突仍回炉）。`worker_send` 自动按会话覆盖或 `~/.commandcodex/config.json` 路由至 `execute` 槽位，`worker_review` 自动路由至 `review` 槽位；未获用户明确指令时严禁主控擅自传 `worker`/`model`。用户说“当前任务/本会话切到 XX 档（或临时用某模型）”时调用 `worker_session(action:"route", scope:"session", ...)` 仅覆盖本会话（不影响并行窗口、免还原）；用户说“把 ccx/commandcodex 全局默认切到 XX 档”时调用 `worker_session(action:"route", scope:"global", ...)` 原子更新全局 `config.json`；用户说“恢复默认路由”时传 `clear:true`。同构时共用主 `session_id`；异构时 `worker_send` 持久绑定主 `session_id` 复用执行缓存，`worker_review(plan/code)` 自动持久绑定独立 `review_session_id` 复用审查缓存，互不覆盖。单轮守住 `≤8` 源码文件/波上限红线（甜点 2–6 个文件；复杂并发/状态机源码优先控制在 2–5 个强耦合文件/波，超 8 个触发 `oversized_wave_scope` 告警），避免把 4～7 个强耦合文件人为切碎成多个微波次。
   - **第 0 刀事前门禁**：`exit_plan_mode` 会预检方案——`≤2` 个源码文件且 `≤50` 行的小修须写 `[DIRECT_PATCH: pathA, pathB]`，纯文档/分析方案须写 `[NO_SOURCE_EDIT]`，其余源码改动须包含 `worker_review` / `worker_send`；非规划轮直接本地改源码须先调 `worker_session(action:"direct_patch", paths:[...], cwd:"...")` 授权（`COMMANDCODEX_GUARD_MODE=off` 或用户明确豁免可旁路）。
2. **上下文裁剪与有界批读**：AGY 派工必须先通过 `grep`/`wc -l` 锁定精确改动文件路径、关键符号名与起止行号（涉及二进制 JAR/AAR/SDK 签名时由主控派工前用 `javap` 等预查并喂入锚点），连同 `allowed_paths`、`acceptance_criteria`、`verify_commands` 和 `on_failure` 一次性给足；`context_packet.constraints` 预埋环境避坑项与 `macOS realpathSync.native` 路径约定，避免 Worker 开局盲扫或撞沙箱。在 `read-only` 沙箱下严禁使用 `<<` heredoc 与写临时文件；跨多文件调研单条批读输出控制在 ≤40 KB / ≤1,000 行，超限时拆 2～3 批 `sed -n` 切片读完，禁止一次性 dump 多整份大文件。后续续用同一绑定，明确换新主题才传 `new_session:true`。
3. **测试分层**。编码和调试只跑编译检查与 `--test-name-pattern` 或受影响的测试文件（本地 Android/JVM 定向单测默认复用构建守护进程，禁无故加 `--no-daemon`；Worker 跑最终 `verify_commands` 须原样直跑，禁裸接 `| tail`/`| grep` 管道掩盖退出码），**过程中严禁运行全仓 `npm test`**。收尾全仓回归直跑 `npm test`（已内置增量 `build` 与 `--test-concurrency=6`）。测试默认使用工作区内的临时目录。显式验证非 Git 隔离的夹具必须使用外部可写临时目录（如 `os.tmpdir()`），确保所有祖先目录均无 `.git`。`diagnose_and_fix` 最多三次定向修复，`report` 需给源码、可证伪根因与量化证据。
4. **角色热路由与 `fallback` 备用路由**：编码与审查均省略 `permission_mode`、`worker`、`model`、`reasoning_effort` 与 `role`，自动按 `~/.commandcodex/config.json` 热加载（可通过 `commandcodex config set <role> <model> [--worker <w>] [--effort <e>] [--fallback-worker <w>] [--fallback-model <m>]` 配置主驱动或备用驱动，或用 `--clear-fallback` 清除）。主引擎遇 429 / 频率限制且 0 文件改动、未显式指定 `worker`/`model` 时自动单次切换至备用路由并附带 `role_fallback_activated` 告警。切勿在主执行长会话中途随意切 `role:"fast"` 以免打碎缓存（仅全新轻量单次任务或独立 `lane` 按需使用）。只读调研传 `permission_mode:"read-only"` 与 `isolated:true` 以不覆盖主实施绑定（恢复编码时省略即可）。独立 git worktree 可选传 `lane` 并行（每会话最多 4 路，同工作区仍互斥），多 `lane` 并行派发 `worker_send` / `worker_review` 时显式传 `async:true` 同轮并发启动。`workspace-write` 下 `network_access:true` 同时放行一般网络和回环。
5. **范围上报与尾盘主控直收**：用原生文件编辑工具（`Edit`/`Write` 或 `apply_patch`）手改源码，避免无关注释和防御性抽象。若 Worker 因接口签名冲突或需改 `allowed_paths` 外文件而停手上报，或完成主体实现后仅剩 `≤30 行` 边角修正/单条验证补跑，**由主控 AGY 直接在本地完成微调并验证交付，禁止为小尾巴再次派单往返**。验证直跑真实工作区与本地二进制，禁止 bwrap 只读层、tmpfs 或临时副本。gitignored 构建产物不计越界，禁止复制 `node_modules`、擅自提交/推送/改写历史或暂存秘密。涉及跨进程信号、进程探针或跨目录读写的验证按所需权限直接执行，避免受限沙箱挂掉重跑；下载与常驻进程需自带超时与清理。
6. 中大型多文件 `worker_send` 默认传 `async:true` 直拿 `await_command` 挂后台，免 45s 同步等待超时跳板（闭卷 `previous_review_job` 复核及小任务可继续同步等 45–55s）。`timeout_seconds` 默认 3600，`idle_timeout_seconds` 默认 0（可按需设 600）。
   - **核心工具参数速查（Kettu `call_kettu_tool(server:"commandcodex", tool:"...", arguments:{...})` 可免查 Schema 直调）**：
     - `worker_send`: `{ cwd, message, allowed_paths?, acceptance_criteria?, verify_commands?, on_failure?:"diagnose_and_fix"|"report", context_packet?, images?, lane?, async?, wait_seconds?, isolated?, permission_mode?, new_session? }`
     - `worker_review`: `{ cwd, target?:"plan"|"code", plan?, non_goals?, paths?, mode?:"pragmatic"|"adversarial"|"standard", focus?, scope_hint?, base_ref?, previous_review_job?, session_mode?, lane?, async?, wait_seconds? }`
     - `worker_session`: `{ action:"get"|"reset"|"bind"|"list"|"history"|"direct_patch"|"route", cwd?, paths?, lane?, scope?:"session"|"global", preset?, target_role?:"review"|"execute"|"fast", clear?, clear_fallback? }`

### 前端几何自检

纯后端/CLI 改动无需强制跑浏览器验收。UI、布局和图表任务由 AGY 指定共享组件、token、断点及交互态，通过 `worker_send` 或 `worker_review` 的 `images: ["/path/screenshot.png"]` 传现状截图或设计稿。按任务加入三项检查，AGY 最终跑 Playwright 截图并目视验收。

- Tabs 和浮层互斥。非激活面板与关闭的抽屉不可见，无重叠。
- 已渲染页面实时切换深浅主题，检查激活按钮的背景与文字对比，留意残留的 inline 样式。
- 在 1440×900、1024×768、390×844 检查横向溢出与工具栏裁切。验证 `scrollWidth <= innerWidth`、子项 `getBoundingClientRect().right` 不超过容器，移动浮层默认折叠。

## 唤醒与重启

- 收到 `running` 后原样后台运行 `await_command`，用 `WaitMsBeforeAsync:500`、`BypassSandbox:false`，省略 `NotificationTimeoutSeconds`。等该任务唤醒，不重复派工或快速轮询。busy 返回的 `job_id`、`await_command` 可接续。
- `wait.mjs` 依赖 Node 和共享临时目录，默认等到终态。终态 stdout 为 JSON、退出 0，心跳过期退出 2。手工 `--timeout` 只限制等待。stderr 显示验证里程碑、文件数、idle、重复与临近超时。MCP progress 仅在请求期间有效。
- `COMMANDCODEX_DETACH_JOBS` 默认开启。宿主重启后从 `SessionStart` 的 `await_command` 或 `worker_status`、`worker_wait` 接回，按需 `worker_cancel`。异常恢复保留诊断与单调 `turn_number`。

## 复核与交付

- 默认 `detail:"compact"`（按状态白名单裁剪且结构化审查不重传 raw 正文），常规只走 `send → 终态` 或 `send(async) → await_command` 路径，不重复查岗。按需 `detail:"full"` 或 `worker_inspect` 分页看全量 findings、`last_message`、`turn_diff`、`failed_commands` 与 `stderr`。
- 扫 `turn_diff` 并用实际二进制、样本和相关运行路径验收。`isolated_bwrap_run_detected` 后在真实工作区重跑构建。`verify_commands_unverified` 阻断通过，查失败命令或补跑。已有未跟踪文件的清理不算越界，手工忽略文件编辑参与范围检查。
- `worker_review` 默认输出单份结构化 JSON，支持 `target:"plan"|"code"`、`plan`、`non_goals`、`paths`、`base_ref`、`images`、`mode:"pragmatic"|"adversarial"|"standard"`（默认 `pragmatic`，提示词要求结合周边调用点主动证伪并丢弃无依据臆测）、`focus`、`session_mode:"paired"|"isolated"|"fresh"`（默认 `paired` 以复用 1:1 缓存）与 `previous_review_job`。结论为 `APPROVE`、`REQUEST_CHANGES`、`INCOMPLETE`。
- **`Stop` Hook 防漏审守卫**：`worker_send` 修改源码完成后，若尚未通过 `worker_review(target:"code")` 覆盖全部改动文件（含 `#lane:*` 与部分 `paths` 复核后的剩余文件），`Stop` Hook 会在 `NO_TOOL_CALL` 且完全空闲时按 `send_job_id` 拦截并提醒 1 次。
- **收敛审查与 2 轮熔断**：
  - 审方案必传 `target:"plan"` + `plan` + `non_goals`（跳过无关脏文件扫描，仅核对路径/签名真实性与核心不变量破坏风险）；审代码传 `paths` 锁定本次修改路径。
  - 当 `status === "completed"` 且（`review_result.verdict === "APPROVE"` 或 `review_result.blocking_count === 0`）即允许通过；Medium/Low/Info 或 `in_scope === false` 建议由 AGY 直接裁决豁免或本地吸收，**无需强迫审查引擎重跑第 2 轮**。
  - 仅在修复真实 Critical/High 阻断项后，才传 `previous_review_job` 做最多 1 次闭卷核销（仅核查原阻断项修复及补丁自身直接回归，严禁扩新范围；同一任务链最多 2 轮）。同一问题三次失败后报告具体阻塞与 `takeover_command`。
- `turn_usage` 仅为已知本轮增量，`session_usage` 是累计。缺基线看诊断字段。`worker_session` 的 `get/history` 供观察，切换会话用显式 `bind/reset`。

## 人工观察

`ccx watch --bell`（或 `commandcodex watch --bell`）显示状态、差量和缓存率。`ccx presets` / `ccx use <preset>` / `ccx config [show|presets|use|save-preset|set|unset]` 管理角色预设与热加载路由。`ccx doctor` 检查路径、已注册驱动健康状态、插件、hooks、角色配置与本机默认配置。安装参数见 `ccx install --help`。
