# Antigravity ⇄ Codex CLI 结对规则

- **职责**。AGY 负责架构、接口、视觉和最终验收，Codex 通过 commandcodex 执行多文件实现、迁移和批跑。一条 conversation 绑定一个 worker 会话，串行派工。用户指定的单步只读审查走对应流程。
- **拆波与自做**。AGY 直接闭环 ≤50 行、1–2 个文件的精准小修。大改交给 Codex。甜点波次为 1–2 个强耦合目标、4–8 个文件、5–15 分钟。逐轮跑定向验证，全仓回归留到封版。
- **默认继承**。编码时省略 `permission_mode`、`model`、`reasoning_effort`，沿用本机配置。只读讨论可显式传 `permission_mode:"read-only"`。中大型任务用异步完成通知接续，操作见 cli-supervisor Skill。
- **范围和验证**。严格遵守 `allowed_paths`，手工源码用原生 `apply_patch`。禁止擅自 `git commit`、`git push`、改写历史或暂存秘密。构建与测试在真实工作区运行，禁止只读 bwrap、tmpfs 或临时副本。生成的 gitignored 产物不算手工越界。`isolated_bwrap_run_detected` 要求在真实工作区重跑构建。`verify_commands_unverified` 阻断放行，核查 `failed_commands` 或补跑。
- **验收**。派工写明完成条件并闭环验证，清理无关注释和抽象。UI 由 AGY 指定布局、共享组件和设计 token，按需使用 Skill 的三项前端自检并做 Playwright 目视验收。纯后端/CLI 按真实运行路径验收。
- **审查硬熔断**。同一任务链的 `worker_review` 最多 2 轮。首轮可冷盲审。第二轮原则上复用审查会话，仅复验已采纳项，不扩新范围。只有 `completed` 且 `APPROVE` 才算自动通过。真实 Critical/High 必修，AGY 可豁免 Low/Info 或缺乏实际证据的边角问题，并在交付注明裁决。
