---
name: cli-supervisor
description: Collaborate serially with a persistent paired Codex CLI session through commandcodex, keeping Antigravity responsible for architecture and final verification.
---

# Antigravity ⇄ Codex CLI SOP

## 派工

1. AGY 定架构、接口、UI 与验收；≤50 行、1–2 文件的小修直接本地闭环。大改走 `worker_send`，一条 conversation 串行绑定一个 worker，单轮控制在 1–2 个目标、2–6 个文件。
2. **上下文裁剪与有界批读**：AGY 派工必须先通过 `grep`/`wc -l` 锁定精确改动文件路径、关键符号名与起止行号，连同 `allowed_paths`、`acceptance_criteria`、`verify_commands` 和 `on_failure` 一次性给足；`context_packet.constraints` 预埋环境避坑项与 `macOS realpathSync.native` 路径约定，避免 Codex 开局盲扫或撞沙箱。在 `read-only` 沙箱下严禁使用 `<<` heredoc 与写临时文件；跨多文件调研单条批读输出控制在 ≤40 KB / ≤1,000 行，超限时拆 2～3 批 `sed -n` 切片读完，禁止一次性 dump 多整份大文件。后续续用同一绑定，明确换新主题才传 `new_session:true`。
3. **测试分层**。编码和调试只跑编译检查与 `--test-name-pattern` 或受影响的测试文件，**过程中严禁运行全仓 `npm test`**。全仓回归仅在 AGY 封版收尾或明确要求最终验收时执行一次。测试默认使用工作区内的临时目录。显式验证非 Git 隔离的夹具必须使用外部可写临时目录（如 `os.tmpdir()`），确保所有祖先目录均无 `.git`。`diagnose_and_fix` 最多三次定向修复，`report` 需给源码、可证伪根因与量化证据。算法或阈值改动附 3–5 行 Self-Audit。
4. 编码省略 `permission_mode`、`model`、`reasoning_effort` 继承本机配置（不靠降思考等级换速度，只靠单条批读 + 连续 `apply_patch` 压缩 RTT 往返）。临时只读调研传 `permission_mode:"read-only"` 与 `isolated:true` 以享轻量 Git 快照且不覆盖主实施绑定（恢复编码时省略即可）。独立 git worktree 可选传 `lane` 并行（每会话最多 4 路，同工作区仍互斥）。`workspace-write` 下 `network_access:true` 同时放行一般网络和回环。
5. 用原生 `apply_patch` 手改源码，避免无关注释和防御性抽象。验证直跑真实工作区与本地二进制，禁止 bwrap 只读层、tmpfs 或临时副本。gitignored 构建产物不计越界，禁止复制 `node_modules`、擅自提交/推送/改写历史或暂存秘密。涉及跨进程信号、进程探针或跨目录读写的验证按所需权限直接执行，避免受限沙箱挂掉重跑；下载与常驻进程需自带超时与清理。
6. 中大型任务传 `async:true` 或 `wait_seconds:0`，小任务可等 45–55s。`timeout_seconds` 默认 3600，`idle_timeout_seconds` 默认 0（可按需设 600）。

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
- `worker_review` 默认输出单份结构化 JSON；支持 `base_ref`、`images`、`mode:"adversarial"`、`focus`、`session_mode:"paired"|"isolated"|"fresh"` 与 `previous_review_job`。结论为 `APPROVE`、`REQUEST_CHANGES`、`INCOMPLETE`，非完成或缺失有效裁决视为未通过。
- 同一任务链最多 **2 轮审查**。首轮可用 `session_mode:"isolated"`（建独立审查上下文）或 `fresh_session:true`，第二轮沿用独立审阅会话并传 `previous_review_job` 仅增量复验已采纳项。真实 Critical/High 必修，AGY 可豁免 Low/Info 或缺乏实证的边角，并注明裁决。第二轮和相关验证结束即交付。同一问题三次失败后报告具体阻塞与 `takeover_command`。
- `turn_usage` 仅为已知本轮增量，`session_usage` 是累计。缺基线看诊断字段。`worker_session` 的 `get/history` 供观察，切换会话用显式 `bind/reset`。

## 人工观察

`commandcodex watch --bell` 显示状态、差量和缓存率。`commandcodex doctor` 检查路径、驱动、插件、hooks 与本机 Codex 默认配置。安装参数见 `commandcodex install --help`。
