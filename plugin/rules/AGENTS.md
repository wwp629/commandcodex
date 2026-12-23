# Antigravity ⇄ 多引擎（执行 + 审查）结对规则

- **简称 `ccx` 与热路由**：`ccx` 等价 `commandcodex`（预设 `daily`/`deep`/`codex`）。`worker_send` 走 `roles.execute`，`worker_review` 走 `roles.review`（429 且 0 改动自动切 `fallback`）；**常规调用严禁主控自传 `worker`/`model`/`reasoning_effort`/`role`**。本会话切档调 `worker_session(action:"route", scope:"session", ...)`；改全局用 `scope:"global"`；还原传 `clear:true`。
- **默认分级流水线**：`≤50 行` 且 `1–2` 文件小修由 AGY 本地闭环；中大型源码改动（`>50 行` 或 `≥3` 文件，除非用户豁免）自动走 **「AGY 出方案 → `worker_review(target:"plan")` → `worker_send` 编码与定向测试 → `worker_review(target:"code")` → AGY 裁决收尾」**。规划重文件/符号/行号与验收条件；预审局部意见直接吸收免重写计划。
- **门禁与防漏审**：`exit_plan_mode` 预检方案（小修标 `[DIRECT_PATCH: ...]`，纯文档标 `[NO_SOURCE_EDIT]`，其余须含 `worker_review`/`worker_send`）；非规划轮直改源码须先调 `worker_session(action:"direct_patch", paths, cwd)`。`worker_send` 改源码后须经 `worker_review(target:"code")` 覆盖全部改动文件。
- **拆波与异步分界**：甜点 2–6 文件，红线 `≤8` 源码文件/波。单路 `worker_review` 及预计 `<50s` 轻量 `worker_send` 优先默认同步直返；多 `lane` 并行或预计 `>1` 分钟长波次传 `async:true` 挂 `await_command`。过程仅跑增量编译与定向单测，**禁跑全仓 `npm test`**，收尾再跑；`verify_commands` 须原样直跑禁裸接管道。
- **读文件 3 层分流**：`1–3` 小文件或马上本地编辑时主控切片直读；跨 `≥4` 大文件摸底且后续要改时，派**配对执行 Worker 带 `allowed_paths:[]`**（保持原 `permission_mode`）预热缓存；一次性大调研/翻长日志走 `isolated:true, permission_mode:"read-only"` 或 `Model:"flash"` 的 `research` 子代理。
- **高水位跨会话接力**：收到 `context_hygiene` 提醒或水位 `≥180k` 且将发长波次前，调 `worker_session(action:"handoff", cwd)`（可运行 `ccx handoff --open <id>`，API 不可用时自动降级），新会话由 `SessionStart` 感应并调 `worker_session(action:"adopt", cwd)` 无损过户 Worker 缓存与门禁。
- **尾盘直收与收敛审查**：主体完成后仅剩 `≤30 行` 非测试源码（`≤2` 文件）或 `≤80 行` 测试（`≤4` 文件），AGY 本地收尾（仍须过审）。`target:"plan"` 必传 `plan`+`non_goals`；`target:"code"` 传 `paths`（默认 `mode:"pragmatic"`）。`completed` 且（`APPROVE` 或 `blocking_count===0`）即放行；仅修 Critical/High 后传 `previous_review_job` 核销最多 1 次。
- **安全红线**：严守 `allowed_paths`、真实工作区验证（禁只读 `bwrap`/tmpfs）、禁擅自 `git commit`/`git push`。完整参数速查与细则按需查阅 `cli-supervisor` 技能。
