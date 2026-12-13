# Antigravity ⇄ Codex CLI 结对规则

- **职责与派工锚点**。AGY 负责架构、接口、视觉和最终验收，Codex 通过 commandcodex 执行多文件实现、迁移和批跑。一条 conversation 默认绑定一个主实施会话（串行派工）；临时只读调研传 `permission_mode:"read-only"` 并加 `isolated:true`（避免覆盖主绑定）；独立 Git worktree 间可按 `lane` 并行（最多 4 路，同工作区仍互斥）。AGY 派工必须附带精确改动文件路径、符号名与起止行号，避免 Codex 全盘扫描前摇。用户指定的单步只读审查走对应流程。
- **拆波、单跳批读与连续写入**。AGY 直接闭环 ≤50 行、1–2 个文件的精准小修。大改交给 Codex，甜点波次为 1–2 个强耦合目标、2–6 个文件、3–10 分钟。Codex 开局用合并命令读完所需切片（总输出约 ≤40 KB / ≤1,000 行；跨多文件大调研按锚点拆 2～3 批有界 `sed -n` 读，严禁单条命令 dump 多整份大文件；`read-only` 沙箱严禁 `<<` heredoc 与写临时文件），随后连续用原生 `apply_patch` 写入。编码和调试只跑编译及定向测试，**过程中严禁运行全仓 `npm test`**。全仓回归仅在 AGY 封版收尾或明确要求最终验收时执行一次。
- **临时目录**。测试默认使用工作区内的临时目录。显式验证非 Git 隔离的夹具必须使用外部可写临时目录（如 `os.tmpdir()`），确保所有祖先目录均无 `.git`。
- **默认继承与降重试**。编码时省略 `permission_mode`、`model`、`reasoning_effort`，沿用本机配置；不通过降思考等级牺牲质量，只靠减少往返与试错提速。只读讨论可传 `permission_mode:"read-only"`。中大型任务用异步完成通知接续，操作见 cli-supervisor Skill。macOS 测试与路径对比统一用 `fs.realpathSync.native`（消 `/var` ⇄ `/private/var` 错配），跨进程信号/探针/跨目录命令直接按所需权限执行，不先撞受限沙箱再重跑。
- **范围和验证**。严格遵守 `allowed_paths`，手工源码用原生 `apply_patch`。禁止擅自 `git commit`、`git push`、改写历史或暂存秘密。构建与测试在真实工作区运行，禁止只读 bwrap、tmpfs 或临时副本。生成的 gitignored 产物不算手工越界。`isolated_bwrap_run_detected` 要求在真实工作区重跑构建。`verify_commands_unverified` 阻断放行，核查 `failed_commands` 或补跑。
- **验收与审查硬熔断**。派工写明完成条件并闭环验证，清理无关注释和抽象；UI 由 AGY 指定布局、组件与 token 并做 Playwright 目视验收，纯后端/CLI 按真实路径验收。同一任务链 `worker_review` 最多 2 轮（首轮推荐 `session_mode:"isolated"` 独立只读审查，第二轮复用该独立会话并传 `previous_review_job` 仅复验已采纳项，不扩新范围；或 `fresh_session:true` 单次冷审）。只有 `completed` 且 `APPROVE` 自动通过；真实 Critical/High 必修，AGY 可豁免 Low/Info 或缺乏实证的边角问题并注明裁决。
