---
name: cli-supervisor
description: Collaborate serially with a persistent paired Codex CLI session through commandcodex, keeping Antigravity responsible for architecture and final verification.
---

# Antigravity ⇄ Codex CLI SOP

## 主从分工与防污染铁律

**职责划界**：单步轻量只读代码审查按用户显式指令走对应独立审查流程（如 `/codex-review`）；持续多轮实现、批量重构与测试协作通过 `commandcodex` 执行。
**AGY 占绝对主导地位，Codex 是执行脏累活的 1:1 结对伙伴（不是设计决策者）**。为了防止 Codex 的防御官僚风格反过来污染 AGY 或代码库：
- **守住风格锚点**：核心接口/类型、架构骨架、UI 视觉布局与共享组件/设计 token 由 AGY 把持定调；多文件批量改造、迁移重构、测试补全、长批跑等脏累活派给 Codex。
- **上下文隔离**：默认只看精简工具返回体（`detail:"compact"` 仅省略全仓无关脏文件列表、已完成作业命令明细等冗余字段，**不会压缩对话上下文**），不主动把 Codex 的 `reasoning` 或冗长免责辩解拉进 AGY 主对话；对 Codex 主动提出的“建议增加防御层/校验壳”默认按官僚惯性过滤，除非有真机故障证据。
- **合入前去噪门禁**：每轮交货后扫一遍 `turn_diff`，清掉废话/留痕注释（尤其前端文件）、多余 `try/catch`、无意义哈希校验或绕开设计系统的硬编码样式，不让坏习惯落进 git 成为下一轮的风格先验。

## 摸透 Codex 脾气与反制手册（AGY 必读）

Codex 的真实画像：**后端逻辑与多文件写代码极强，但骨子里有“极度防御性 + 极度惰性”（合规官心态：“宁可不做完、不说重点，绝不背锅说错”），且 UI 审美极差**。AGY 派工与验收必须提前防住以下 8 类高频毛病：

1. **活干一半停下来等指令（催才动、不催不动）**：刚分析完、改完一半文件或跑完第一步检查，就发一段进度总结/留 `TODO`/反问“要不要继续”，直接结束回合。
   - **反制**：派工写死“本轮一次性改完所有目标文件并跑通全部验证命令才准收工，禁止半途汇报或反问确认”；用 `acceptance_criteria` + `verify_commands` + `on_failure:"diagnose_and_fix"` 锁死终点；若半途停了立刻续聊催完，不轻信它已完成。
2. **工作留痕癖（满屏废话注释 + 多余哈希校验/防御壳子）**：尤其喜欢在前端页面（JSX/TSX/HTML/CSS）里写解释性/过程留痕注释，在普通业务代码里私加哈希校验、审计框架、冗余 `try/catch` 和没要求的抽象层，用来“证明自己干了活且绝对不出错”。
   - **反制**：派工明令禁止多余注释、哈希/审计包装和防御性膨胀；验收 `turn_diff` 时专门扫一遍注释与冗余校验，有就打回删净。
3. **说话绕弯子打太极，就是不讲重点**：高频出现“不足以证明”“尚无法保证”“the trace leaves cause undetermined”“理论上可能受限于……”等免责话术，兜一大圈就是不给明确结论、不定位根因。
   - **反制**：要求**结论先行、直给判断**（行/不行、根因在哪一行、量化证据是什么）；遇到打太极直接打回追问具体源码与数据证据。
4. **不听话、给模糊就跑偏或推脱“改动太大”**：目标稍宽泛就自由发挥、顺手改范围外文件，或在大重构时声称“范围太大建议拆分”而光说不动。
   - **反制**：AGY 自己拆好清晰可闭环的波次，派工**事无巨细**写清精确文件路径、函数/接口签名、数据结构、具体改法、禁改边界和 `allowed_paths`。
5. **表面偷懒（退出码 0 / Mock 绿就交差）**：单测绿或退出码 0 就收工，不核对本机真实 venv/二进制依赖，也不反向自检拟合参数/阈值的退化边界（如阈值互相遮蔽、概率单纯形违规、空样本除零、假阳性）。
   - **反制**：传真实环境/真机样本的 `verify_commands`；算法/阈值/评分改动强制附 3–5 行 `Self-Audit`（边界退化、异常分支、真实样本回归）；AGY 亲自按真机结果终验。
6. **UI 审美极差 & 无视项目设计系统**：放手让它改前端必然出现粗重描边卡片、孤立漂浮按钮、绕开项目共享组件/Tailwind token 自己硬写原始样式，且盲写代码不看真实渲染尺寸（导致 `sr-only` 被覆盖、横向撑爆、按钮遮挡、深色对比度崩坏）。
   - **反制**：**严禁放手让 Codex 自由设计 UI！** AGY 先定精确布局层级、指定复用的共享组件与设计 token/类名、间距/断点/对比度/交互态，并用 `images` 直接附上 Playwright 现状截图或设计稿让 Codex 看图施工；改完后必须由 AGY 跑 Playwright 截屏目视验收。
7. **流程前摇冗长 & 脆弱脚本绕路**：已经给了精确路径仍花几分钟重读无关文档或反复 `sed -n` 切同一段；改多文件时用 Bash 拼 `python3 s.replace` 或往 `/tmp` 拷目录。
   - **反制**：要求直奔指定路径、源码编辑只用原生 `apply_patch`、直调本地二进制；`worker_send` 默认省略 `permission_mode` 继承用户 full access，不人为制造沙箱摩擦。
8. **只读 `bwrap` 套壳假构建（宿主机产物滞后）**：因对 `allowed_paths` 过度防御或规避环境日志权限，自发套 `bwrap --ro-bind "$PWD" "$PWD" --tmpfs ...` 跑构建并回报 exit 0，实际宿主机 `dist/` / `web/dist/` 根本没刷新。
   - **反制**：Charter 与每轮 Scope Guardrail 已明示 `.gitignore` 构建产物不计入越界、禁止只读 `bwrap` 套壳构建；同时插件会扫描整轮命令，若返回含 `warnings: ["isolated_bwrap_run_detected"]`，AGY 必须在真实工作区重跑构建后再做 E2E/视觉验收。

## 派工

1. **波次粒度与 AGY 自做阈值**：
   - **甜点波次**：单轮聚焦 1–2 个强耦合子目标、控制在 **4–8 个文件**（墙钟耗时通常在 **5–15 分钟**）；避免把 3–4 个松耦合算法修复或跨栈大杂烩硬塞进同一轮（高思考配置下极易拉长到 35–40 分钟）。
   - **自做阈值（严防角色反转）**：**≤50 行、1–2 个文件**的精准小修（包括单轮交付后偶尔漏掉的 import、几行 CSS、UI 像素微调或真机联调微调），直接由 AGY 本地修改并验证，不付 Codex 数分钟的推理前摇；下一轮 `worker_send` 会通过 `Workspace sync note` 自动把本地未提交/已提交改动文件精确同步给 Codex，不会覆写 AGY 的修改。**严禁 AGY 亲自大改多文件源码或撰写上百行单测、反把 Codex 当成挑刺考官**——重改造、跨文件修 Bug 和大批量测试补齐必须交由 `worker_send` 执行。
   - **测试分层**：开发与逐轮修复期间仅运行受影响模块的定向单测与 `tsc --noEmit`；全仓全并发慢跑测试仅在最后封版收尾时跑一次，避免每轮耗 1–2 分钟并诱发无关并发时序抖动。
2. 使用 `worker_send`，传当前 `conversation_id`、`cwd`、事无巨细的修改规格和 `allowed_paths`（相对 `cwd`，Git 仓库内子目录共享互斥）。
3. **首轮上下文与环境避坑清单**：首轮传 `context_packet`（`goal` / `decisions` / `constraints` / `files` / `verify_commands`），**务必把本仓库已知的本地工具链避坑项一次性写进 `context_packet.constraints`**（如直接调用的本地二进制 `./node_modules/.bin/*` / venv python、离线会卡死的包管理器、可写临时目录变量 `ROS_LOG_DIR=/tmp/...` / `TMPDIR` 等），避免 Codex 首轮花 3–5 分钟现摸环境或被迫套 `bwrap`。后续继续同一个绑定，只有明确需要全新上下文才传 `new_session`。
4. **每轮硬验收契约**（首轮和续聊均生效）：按需在 `worker_send` 顶层传 `acceptance_criteria`（逐条硬验收条件）、`verify_commands`（必跑并贴实跑输出的命令；直接写命令本身即可，无需再外包 `bash -lc`）和 `on_failure`（`"diagnose_and_fix"` 逼它在 `allowed_paths` 内深挖根因并闭环修复最多 3 次 / `"report"` 立即深挖源码给可证伪根因与量化证据）。同时严禁 Codex 未经用户指令擅自执行 `git commit`、`git push` 或破坏性历史改写。对高推理但官僚/惰性严重的模型，每轮带上硬契约还能就近刷新“禁半途停工、禁打太极”约束。涉及核心算法、阈值拟合或评分/物理逻辑时，要求 Codex 结束前附 3–5 行 `Self-Audit`（边界退化、异常分支、真实样本回归）。
5. **多模态看图施工 & 前端 UI 前置自检模板**：UI 调整、布局排障或图表核对时，直接通过 `images: ["/abs/or/relative/screenshot.png", ...]` 把 Playwright 截图或设计稿传给 `worker_send` / `worker_review`（底层透传 Codex 原生 `--image`）。凡涉及弹窗、Tabs、动态主题切换或多断点布局的派工，在 `verify_commands` / `acceptance_criteria` 中顺带加上前端前置自检项，先在 Codex 侧拦掉明显叠层与裁切：
   - **Tabs/浮层互斥**：非激活 `TabsContent` / 已关闭抽屉不可见且无重叠（避免多余 `forceMount`）；
   - **动态主题切换**：在已渲染页面实时切换浅/深色后，检查激活态按钮/Toggle 背景与文字对比度（警惕动画库缓存浅色 inline `backgroundColor`）；
   - **多断点几何边界**：在桌面（1440×900）、平板（1024×768）、手机（390×844）检查无横向溢出（`document.documentElement.scrollWidth <= window.innerWidth`）、工具栏子项无裁切（`child.getBoundingClientRect().right <= container.getBoundingClientRect().right`），且移动端画中画/浮层默认折叠。最终仍由 AGY 跑 Playwright 截屏目视终验。
6. **配置全量继承与只读讨论例外**：编码回合默认**省略 `permission_mode`、`model`、`reasoning_effort`**，完整沿用用户本机 `~/.codex/config.toml` 配置（如 full access、默认模型与思考强度），不要自作主张传 `workspace-write` 降权限或降 `reasoning_effort`。**纯代码调研或架构讨论回合**，推荐在 `worker_send` 显式传 `permission_mode: "read-only"` 获得 OS 级只读保护并保留会话缓存；下一轮进入编码时恢复省略 `permission_mode`，插件会自动切回 `inherit` 并向 Codex 发送沙箱恢复提示。若显式使用 `workspace-write`，`network_access:true` 同时放行一般网络与回环。
7. 要求原生 `apply_patch` 编辑源码；批量生成/格式化之外不用 Python/Perl 字符串替换。优先直接探测本地二进制（`./node_modules/.bin/*`、本地 venv python），禁止把 `node_modules` 或大目录拷贝到 `/tmp`。涉及大文件下载、拉起常驻服务或重试循环的命令，必须带显式 `timeout` 上限并在退出前清理后台进程（或把大下载留在 AGY 侧完成），避免单条命令吃光整轮墙钟。
8. 中大型任务传 `async:true`（优先于 `wait_seconds`）或 `wait_seconds:0`；小改动可等 45–55s。`timeout_seconds` 默认 3600（0 关闭墙钟限制）；`idle_timeout_seconds` 默认 0，可显式设 600 自动终止静默任务，长构建/推理通常保持关闭。

## 完成唤醒与重启接续

收到 `running` 后，将 `await_command` 原样交给 `run_command`：
`WaitMsBeforeAsync:500, BypassSandbox:false`（**省略 `NotificationTimeoutSeconds`**，不设盲定时提醒）。
等待同一后台任务直接完成唤醒（终态 `exit 0`，或 runner 心跳失活 60s 内 `exit 2` 立即唤醒），不重复发 send、不盲设定时器；如需超时或静默上限控制，直接在 `worker_send` 传 `timeout_seconds` / `idle_timeout_seconds`。
busy 错误中的 `job_id` / `await_command` 可直接接续。脚本依赖 node 与共享 `/tmp`，不依赖宿主 home 目录可读。
作业默认以独立 per-job runner 进程运行（`COMMANDCODEX_DETACH_JOBS=true`），宿主/MCP 短暂重启不会杀掉运行中的 worker；重启恢复时 `SessionStart` 会在等待脚本与作业记录齐全时直接带出运行中作业的 `await_command`（缺失时回退提示 `worker_wait(job_id=...)`；已完成作业带出 `last-message.md` 路径），也可调 `worker_status` / `worker_wait` 接管。若遇宿主机强杀导致 runner 自身失活，恢复记录会从日志保留最近命令（`commands_run`）、事件摘要（`recent_activity`）与尾部错误（`stderr_tail`），且 `turn_number` 严格单调递增不重复。
`wait.mjs` 默认无限等待终态；每 60s 一条去重进度，未变时仅短 `[hb]` 并附带 `idle Xs` 活性秒数（绝不泄露任何 `reasoning` 内容），进入或推进 `verify_commands` 时即时输出 `phase=verifying` 里程碑与 `files=N` 改动文件数，单命令长跑 ≥10m 标注 `same cmd Xm`、无编辑连续重复标注 `repeated xN`、临近墙钟超时标注 `timeout in Xm`（静默满 600s 提示 `possible stall`），重连/收尾立即显示。stdout 仅有终态 compact JSON（超 4 KB 自动切单行紧凑 JSON 防宿主截断）；手工 `--timeout` 只限制等待，不取消作业。
MCP progress 只在当前请求期间有效。

## 结果与复核

- 默认使用精简工具返回体（`detail:"compact"`，仅省略全仓无关脏文件列表、已完成作业命令明细与 `head_commit` 等冗余字段，**不压缩对话上下文**）；需要全量工具返回时传 `detail:"full"`。启动回包、终态 compact JSON 与 `history` 均透出生效 `model`；跨模型续聊的非致命提醒归入 `warnings: ["model_mismatch_on_resume"]`，不污染 `errors` / `last_error`。`last_message` 默认上限 6000 字符并按 Markdown 代码块/表格/段落边界安全切分；被截断时调 `worker_inspect(job_id, section="last_message", offset=..., max_chars=200000)` 分页续读（返回含 `total_chars` / `next_offset`，同时附带 `last_message_file` 路径）。`turn_diff`、`reasoning`、`failed_commands` 用于定点查看（`worker_inspect` 同样受 `conversation_id` 会话隔离保护）；`summary` 是完整持久化摘要，`diff` 是实时工作区。
- `worker_session(get/history).recent_trend` 只用于观察成本、缓存与耗时；不自动重置会话。
- `git_evidence.removed_untracked_files` 表示删除原有未跟踪文件，不触发越界；`edited_ignored_files` 仅根据手工编辑事件补报忽略文件并参与 `allowed_paths` 校验（正常构建生成的 `.gitignore` 产物不触发越界），其内容不进入 patch。若返回体含 `warnings: ["isolated_bwrap_run_detected"]`，说明本轮有命令在 `bwrap` 隔离覆盖层内执行，终验前务必核对或在真实工作区重跑构建；若含 `"verify_commands_unverified"`，说明存在漏跑、异常退出或被 `||`/`|` 等绕过的验证命令，禁止直接放行，须核查 `failed_commands` 或补跑验证。
- `turn_usage` 为已知本轮增量，`session_usage` 为会话累计；`usage` 保留原始兼容值。超时后、手动 `bind` 或基线异常时诚实省略 `turn_usage`，同时透出 `turn_usage_unavailable_reason` 与跨轮参考 `usage_delta_since_last_recorded`（及 `usage_delta_since_job_id`），绝不拿跨轮差值冒充单轮。`recent_trend` 仅采样已知单轮，会话总量不重复累加累计值。
- `worker_review` 可传 `base_ref` 做只读分支复核、`images` 做截图核对、`fresh_session:true` 做冷会话盲审；`adversarial` 模式会主动排查未验证宣称、退化参数、互相遮蔽阈值、概率单纯形/归一化违规与指标假阳性。结构化裁决含 `APPROVE` / `REQUEST_CHANGES` / `INCOMPLETE`（缺失/非法 JSON 或非 `completed` 运行均归入 `INCOMPLETE`）。**防无限盲审硬熔断（最多 2 轮）**：
  1. **严禁无限冷盲审打地鼠**：同一阶段的 `worker_review` 硬上限 **2 轮**。仅 Round 1 可按需开启 `fresh_session: true`；Round 2 复验原则上**复用 Round 1 审阅会话**（或在 `focus` 明确限定“仅复验上一轮已采纳条目，严禁扩写新 Scope/假想边角”），不得以 `fresh_session: true` 开启第 3 轮；
  2. **AGY 对 Findings 的裁决豁免权**：收到 `REQUEST_CHANGES` 后由 AGY 判断取舍——**Critical/High 真实功能或安全故障必修**；对 `Low`/`Info`、手工解析无穷边缘特例或极低概率假设性容错（与工作量显著不成比例），**AGY 有权直接裁决“延后/不修”**并在交付时注明边界，不再为凑形式上的 `APPROVE` 持续膨胀代码体量；
  3. **封口收尾**：第 2 轮复核确认已采纳项解决、且本地验证通过后直接交付收尾（`APPROVE` 或 AGY 裁决豁免剩余低风险项均视为可交付）。
- 同一问题连续失败 3 次时，停止继续空耗轮次，向用户总结具体阻塞并给出 `takeover_command`。
- 验收必须覆盖实际浏览器布局（Playwright + 目视）、本地 venv/二进制依赖，以及真实回环 HTTP/E2E；不能拿纯单测/类型检查冒充。

## 人工观察

`commandcodex watch --bell` 显示原位状态、本轮差量与缓存率；非 TTY 保持节制的普通日志。
`commandcodex doctor` 检查路径、驱动、插件版本、hooks 以及本机 `~/.codex/config.toml` 的四个顶层默认配置（`sandbox_mode`、`approval_policy`、`model`、`model_reasoning_effort`）；本机路径可写不证明沙箱可读。
安装参数见 `commandcodex install --help`；完整 CLI/MCP 与环境配置见项目 README。
