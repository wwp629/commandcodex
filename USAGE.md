# `commandcodex` 多引擎协同使用详细指南

> **核心定位**：`commandcodex` 是用于 **Antigravity（AGY 主脑/架构师） ⇄ 双 CLI 引擎（CodeBuddy 力工编码 + Codex 只读审查）** 持久化结对协同的 MCP 插件与 CLI 编排器。支持独立进程后台执行、断线续传、异构双槽位缓存复用、严格工作区防撞锁、Git 审计与自动化收敛代码审查。

---

## 目录

1. [核心协作理念与职责边界](#1-核心协作理念与职责边界)
2. [安装验证与本机前置配置](#2-安装验证与本机前置配置)
3. [快速上手：自然语言触发常用模板](#3-快速上手自然语言触发常用模板)
4. [7 个 MCP 工具详尽参数与用法](#4-7-个-mcp-工具详尽参数与用法)
5. [高效协同规范（不降思考深度提速约 75%）](#5-高效协同规范不降思考深度提速约-75)
6. [独立 CLI 旁观与运维命令参考](#6-独立-cli-旁观与运维命令参考)
7. [环境变量与自定义 Worker 进阶配置](#7-环境变量与自定义-worker-进阶配置)
8. [典型告警字段与常见问题排查](#8-典型告警字段与常见问题排查)

---

## 1. 核心协作理念与职责边界

`commandcodex` 不是简单跑完即丢的一次性工具，而是为当前 Antigravity 会话建立 **1:1 持久化配对**：

| 角色 | 职责范围 | 典型动作 |
| --- | --- | --- |
| **Antigravity (AGY)** | 架构规划、方案设计、波次拆分、UI 视觉约束、过程裁决与收尾验收 | 自己直接闭环 **`≤50 行、1～2 个文件`** 的精准小修；为 Worker 精准定位文件、符号与行号锚点；裁决审查结果、吸收尾盘微调并完成收尾交付。 |
| **CodeBuddy CLI (`execute`/`fast`)** | 多文件编码实现、跨模块迁移重构、单测编写与定向验证等力工执行 | 默认由 `roles.execute` 路由至 `codebuddy`（如 `deepseek-v4.1-flash / high`），经 `codebuddy-lowmem` 拉起并在主 `session_id` 上连续 `resume` 复用缓存。 |
| **Codex CLI (`review`)** | 方案可行性预审（`target="plan"`）与代码收敛审查（`target="code"`） | 默认由 `roles.review` 路由至 `codex`（如 `gpt-6.3-astra / medium`），在独立 `review_session_id` 上跨方案预审与代码审查连续复用缓存。 |

**核心机制特性**：
- **默认分级自动流水线与第 0 刀事前门禁**：平时直接输入业务需求即可——轻量小修（`≤50 行`、`1～2 个文件`）由 AGY 本地直改闭环；中大型任务（`>50 行` 或 `≥3 个文件`）默认自动按「AGY 出方案 → Codex 预审方案 → CodeBuddy 编码测试 → Codex 收敛审代码 → AGY 裁决收尾」四步闭环执行。`plugin/hooks/orchestration-guard.mjs` 会执行第 0 刀预检：`exit_plan_mode` 中小修须标注 `[DIRECT_PATCH: pathA, pathB]`（`≤2` 个源码文件、`≤50` 行），纯文档/分析方案标注 `[NO_SOURCE_EDIT]`，其余源码改动须包含 `worker_review` / `worker_send`；非规划轮直接改源码须先调用 `worker_session(action="direct_patch", paths=[...], cwd="...")` 申领白名单票据（设 `COMMANDCODEX_GUARD_MODE=off` 或用户明确豁免可关闭门禁）。
- **`Stop` Hook 防漏审守卫**：`worker_send` 实际改动源码后，若尚未通过 `worker_review(target="code")` 覆盖全部修改文件（包括 `#lane:*` 通道及部分 `paths` 审查后遗留的未审文件），`Stop` Hook 会在 `NO_TOOL_CALL` 且会话完全空闲时按 `send_job_id` 拦截收尾并提醒 1 次（同任务防死循环只拦 1 次）。
- **角色 `fallback` 备用路由与 `agy` 驱动**：除 `codex` 与 `codebuddy` 外内置无头 `agy` 驱动（`agy --print ... --output-format stream-json --no-server`，自动注入 `COMMANDCODEX_GUARD_MODE=off` 防递归拦截；仅 `permission_mode="bypass"` 附加 `--dangerously-skip-permissions`，`inherit` 保持原权限，`workspace-write` 会显式拒绝）。可通过 `commandcodex config set <role> <model> --fallback-worker <w> --fallback-model <m>` 为任意角色配置备用路由（`--clear-fallback` 清除）；同步等待终态下，主引擎遇 429 / 频率限制、未显式传入 `worker`/`model` 且具备完整零改动 Git 证据（含无忽略文件与仓库外改动）时自动回退执行 1 次并附加 `role_fallback_activated` 告警（`async:true` 或等待过期返回的 `running` 任务不会自动补发）。
- **1:1 会话自动绑定**：PreToolUse Hook（`plugin/hooks/inject-conversation.mjs`）会自动把当前 AGY 的 `conversation_id` 注入工具调用。同一个 AGY 对话下连续多次调 `worker_send`，底层自动执行 `codex exec resume <session_id>` 延续上下文，无需重复传背景。
- **跨重启断线恢复**：默认开启 `COMMANDCODEX_DETACH_JOBS=true`，每个任务在独立 runner 进程中运行。即使 AGY 客户端重启或切换窗口（如 `agy -c`），SessionStart Hook（`plugin/hooks/session-start.mjs`）也会自动检出仍运行中的 `await_command` 或已落盘摘要，不丢失进度与产物。
- **内置互斥文件锁**：同一仓库根目录与同一会话同一时刻严格串行，即使后台子孙进程（如 `setsid` / 孤儿进程）未退出，持久化租约也会阻止后续任务抢占改写工作区。

---

## 2. 安装验证与本机前置配置

### 2.1 安装或重新同步插件

在本仓库根目录执行：

```bash
npm run install:agy
```

或全局安装后执行 `commandcodex install`。常用安装参数可通过 `commandcodex install --help` 查看，默认保留 `permission_mode = inherit`（继承本机 Codex CLI 配置，不强制降权）。

### 2.2 本机健康检查

```bash
commandcodex doctor
```

关键字段含义：
- `plugin_installed: true` & `plugin_version_match: true`：本机已安装的插件版本与仓库一致；
- `mcp_entrypoint_exists: true`：MCP 入口 `dist/index.js` 构建存在；
- `darwin_process_probe: "native_microsecond"`：macOS 微秒级原生进程身份探测正常（Linux 使用 `procfs` + `boot_id`）；
- `codex_config`：当前从 `~/.codex/config.toml` 读取到的顶层生效配置（`model`、`model_reasoning_effort`、`approval_policy` 等）；
- `drivers[].ok: true`：`codex` 与 `codebuddy` 双引擎二进制均可用且版本正常。

### 2.3 `~/.codex/config.toml` 项目信任配置要点

- Codex CLI 会按**项目根（Git 仓库根目录，非 Git 目录则为工作目录本身）精确路径**查找 `[projects."<path>"] trust_level = "trusted"`。
- **重要提示**：Codex CLI **不支持父目录向下递归继承或通配符**。把 `/Users/xxx/projects` 加入信任列表，**不能**自动让日后在里面新建的子项目或新 `git init` 仓库生效。
- 每当在工作区启动全新的子仓库并需要顺畅协同时，建议先在该子项目执行一次交互式 `codex` 选择信任，或在 `~/.codex/config.toml` 末尾补充：

```toml
[projects."/abs/path/to/your/new-repo"]
trust_level = "trusted"
```

---

## 3. 快速上手：自然语言触发常用模板

日常不需要自己拼接 MCP JSON，直接在 Antigravity 对话中说出对应意图即可触发：

### 场景 A：多文件编码实现 / 模块重构
> 「按我们刚刚确认的设计，使用 `commandcodex` 派给 Codex 完成以下重构：…… 仅跑受影响模块的定向单测，禁止过程跑全量，改完后告诉我实测结果。」

### 场景 B：只读调研或复杂故障排查（不动任何文件、不覆盖主开发上下文）
> 「用 `commandcodex` 让 Codex 开启 **`read-only` + `isolated=true`** 排查 XX 状态为什么没有正确更新，给出文件行号与可证伪根因（自动走轻量 Git 模式并保护原实施会话）。」

### 场景 C：方案与代码收敛审查（共享 1:1 会话缓存）
> 审方案（跳过脏文件干扰，审完无缝衔接 `worker_send`）：
> 「使用 `worker_review` 传入 `target="plan"`、`plan="..."` 与 `non_goals=[...]` 对本次实现方案做只读可行性核验。」
> 审代码（默认 `mode="pragmatic"` + `session_mode="paired"`，仅在有 Critical/High 阻断项修复后传 `previous_review_job` 闭卷复核）：
> 「使用 `worker_review` 传入 `paths=[...]` 锁定本次改动文件做只读收敛审查；若 `blocking_count === 0` 则直接由我裁决收口。」

若只需一次完全隔离的冷盲审：
> 「使用 `worker_review` 开启 **`fresh_session: true`** 对 `base_ref="<commit>"` 做一次冷盲审。」

### 场景 D：多 Worktree 独立模块并行开发
> 「在 `worktree-a` 和 `worktree-b` 两个独立 Git 工作树目录分别传入 `lane="api"` 与 `lane="ui"` 并行派发给 Codex（同一对话最多支持 4 路并受同工作树互斥锁保护）。」

### 场景 D：UI / 多模态视觉改造
> 「先用 Playwright 截取当前页面，再通过 `worker_send` 的 `images` 把截图和布局规范传给 Codex，按我们的共享组件与 token 修改后，我再截图目视验收。」

### 场景 E：中途中止或全新重开话题
> - 中止当前任务：「取消正在执行的 Codex 作业（`worker_cancel`）。」
> - 清空当前上下文绑定开新会话：「调用 `worker_session(action="reset")`（或在下次派工传 `new_session=true`）。」

---

## 4. 7 个 MCP 工具详尽参数与用法

### 4.1 `worker_send` —— 发送编码、重构或排查指令

首次调用自动新建并绑定 Codex 会话；同会话后续调用自动 `resume` 并附加 Git 变更漂移提示（`Workspace sync note`）。

| 参数 | 必填 | 默认值 / 推荐 | 说明 |
| --- | --- | --- | --- |
| `cwd` | 是 | — | 目标仓库或工作目录路径 |
| `message` | 是 | — | 清晰的任务描述（建议含精确文件、符号名与起止行号） |
| `allowed_paths` | 否 | — | 允许手工修改的相对路径/文件列表；越界会在结果中明确标出（`.gitignore` 构建产物不计越界） |
| `acceptance_criteria` | 否 | — | 本轮逐条硬验收条件数组，每轮均注入 |
| `verify_commands` | 否 | — | 必须实跑且退出码为 0 的定向验证命令数组；未运行或失败会触发 `verify_commands_unverified` 告警 |
| `on_failure` | 否 | — | `"diagnose_and_fix"`（范围内部闭环修复最多 3 次）或 `"report"`（仅定位根因与量化证据） |
| `context_packet` | 否 | — | 仅在开启新会话时注入的结构化背景（`goal` / `decisions` / `constraints` / `files` / `verify_commands`） |
| `images` | 否 | — | 传给 Codex `--image` 的本地图片/截图路径数组 |
| `permission_mode` | 否 | `"inherit"` | 编码轮**强烈建议省略**以继承 `~/.codex/config.toml`；只读讨论可显式传 `"read-only"`；另有 `"workspace-write"`、`"bypass"` |
| `network_access` | 否 | — | 仅当 `workspace-write` 时生效：`true` 同时允许外网与 `127.0.0.1` 回环，`false` 禁用网络 |
| `model` / `reasoning_effort` | 否 | 继承角色配置 | 覆盖本次模型与思考强度（`low` / `medium` / `high` / `xhigh` / `max`）；常规建议省略，自动走 `~/.commandcodex/config.json` 角色热路由 |
| `role` | 否 | `"execute"` | 显式选择角色槽位（`"execute"` / `"fast"` / `"review"`）；已有主会话建议保持默认 `"execute"` 以维护 Prompt Cache |
| `async` | 否 | `false` | 中大型任务推荐传 **`true`**（立即返回 `running` + `await_command` 走后台零轮询唤醒） |
| `wait_seconds` | 否 | `45` | 同步最多等待秒数（`0..300`，设 `0` 等同 `async: true`） |
| `timeout_seconds` | 否 | `3600` | 墙钟硬超时秒数（`0` 关闭，或 `10..86400`） |
| `idle_timeout_seconds` | 否 | `0` | 无输出静默超时秒数（`0` 关闭，可按需设 `600` 防死锁卡死） |
| `new_session` | 否 | `false` | 仅当确定抛弃旧会话上下文重新开始时设为 `true` |
| `isolated` | 否 | `false` | 与 `permission_mode: "read-only"` 配合使用，开展一次性不修改、不覆盖主绑定会话的只读调研 |
| `lane` | 否 | — | 可选独立工作树并行通道名称（最多 4 路并发；同工作区仍严格互斥） |
| `detail` | 否 | `"compact"` | 返回体详略；`"compact"` 按运行态白名单精简字段并保护列表总预算（保留越界、告警与 `await_command`） |
| `worker` / `extra_args` | 否 | 按角色配置或 `"codex"` | 显式覆盖驱动名称（`"codex"` / `"codebuddy"` / 自定义名）或透传底层 CLI 参数 |

---

### 4.2 `worker_review` —— 只读结构化方案/代码审查

强制以 `read-only` 沙箱执行审查，默认保持 `session_mode: "paired"` 共享 1:1 会话 Prompt Cache（先 `target: "plan"` 审方案，再 `worker_send` 实现时直接复用已缓存前缀），默认仅要求输出单份结构化 JSON 裁决（`APPROVE` / `REQUEST_CHANGES` / `INCOMPLETE`；当 `status === "completed"` 且 `verdict === "APPROVE"` 或 `blocking_count === 0` 时即可放行；最新审查回复被截断会强制落入 `INCOMPLETE`）。在结构化审查已存在完整 `review_result` 时，`compact` 返回会自动省略重复的 raw `last_message`，并展示前 8 条 findings 与 `blocking_count`。

| 参数 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `cwd` | 是 | — | 目标仓库目录 |
| `target` | 否 | `"code"` | `"plan"`（核查方案与源码一致性和核心不变量，默认跳过工作区脏文件扫描）或 `"code"`（代码变更审查） |
| `plan` | 否 | — | `target="plan"` 时传入的待审实现方案文本 |
| `non_goals` | 否 | — | 明确不做的边界列表，禁止审查员对非目标提需求或建议重构 |
| `paths` | 否 | — | 限制审查聚焦的文件/目录路径列表（`code` 模式下同步过滤无关脏文件） |
| `base_ref` | 否 | — | Git 基线引用（如 `"main"` 或某 commit SHA），审查该提交以来的分支更改及当前工作区脏文件（大范围自动仅传输基线 refs + 样本） |
| `session_mode` | 否 | `"paired"` | `"paired"`（复用 1:1 绑定会话与缓存，默认）、`"isolated"`（复用独立的 `review_session_id`）、`"fresh"`（单次隔离冷审） |
| `previous_review_job` | 否 | — | 传入上轮已完成审查的 `job_id`，构造闭卷核销清单（仅核查原阻断项修复及直接回归，不扩新范围） |
| `fresh_session` | 否 | `false` | **`true`** 等价强制 `"fresh"`（不影响原绑定） |
| `lane` | 否 | — | 对应并行通道 `lane` 下的审查，配合 `previous_review_job` 受同会话同 lane 校验保护 |
| `mode` | 否 | `"pragmatic"` | `"pragmatic"`（默认务实收敛，仅真 `critical/high` 阻断，且要求先结合调用点证伪并丢弃臆测）、`"standard"`（标准审查）或 `"adversarial"`（对抗式深挖） |
| `scope_hint` / `focus` | 否 | — | 审阅范围说明与重点关注的模块/不变量 |
| `images` | 否 | — | 附带 UI 截图供多模态检查 |
| `structured` | 否 | `true` | 是否要求与校验尾部结构化 JSON 裁决 |
| `role` / `async` / `wait_seconds` / `timeout_seconds` / `idle_timeout_seconds` / `model` / `reasoning_effort` / `detail` | 否 | `"review"` / 同上 | 默认路由到 `config.json` 的 `review` 槽位，其余与 `worker_send` 行为一致 |

---

### 4.3 其余 5 个配对管理与观测工具

| 工具 | 作用与核心参数 |
| --- | --- |
| `worker_wait` | 显式等待某次异步作业结束（传 `job_id` 与 `wait_seconds`）；常规无需主动调用，优先用返回体中的 `await_command` 在后台零轮询等待通知唤醒。 |
| `worker_status` | 非阻塞查询单次作业状态（传 `job_id`），或列出当前绑定会话与最近若干次运行摘要（传 `limit`，默认 10，`detail: "compact" \| "full"`）。 |
| `worker_inspect` | 按需定点读取完整运行产物（避免大输出直接塞爆对话上下文）：<br>• `section`: `"summary"`（完整裁决与全部 findings）/ `"last_message"`（支持 `offset` 与 `max_chars` 上限 `200000` 无限分页续读）/ `"turn_diff"`（本轮补丁）/ `"diff"`（当前工作区实时 diff）/ `"failed_commands"`（失败命令详情）/ `"stderr"` / `"reasoning"` / `"commands"` / `"events"` / `"prompt"`。 |
| `worker_cancel` | 向运行中的 worker 进程组发送安全终止请求（含严格进程身份校验；若仍有跨进程组 `setsid` 存活后代则会拒绝误放行锁并持久化 `surviving_workers` 租约）。 |
| `worker_session` | 管理 `conversation_id ↔ worker session_id` 绑定关系与守卫票据：<br>• `action="get"`：查看当前绑定信息与 `guard_state`；<br>• `action="history"`：分页看历史轮次及耗时/缓存趋势（`limit`, `offset`, `verbose`）；<br>• `action="list"`：列出全部绑定；<br>• `action="direct_patch"`：传入 `cwd` + `paths`（1～2 个非豁免源码文件）申领 `≤50` 行本地直改白名单票据；<br>• `action="reset"`：解除当前绑定并清空守卫状态以便重开会话；<br>• `action="bind"`：传入 `session_id` + `cwd` 接管已有外部 Codex 会话。 |

---

## 5. 高效协同规范（不降思考深度提速约 75%）

经项目实测，保持 `model_reasoning_effort = "high"` 时，耗时主要发生在“反复小步读文件往返（20～39 跳）”“沙箱权限碰撞重试”与“过程跑重测试”。插件规则已固化以下优化措施：

1. **精准锚点 + 有界批读 + 连续写入**
   - AGY 在派工前先用 `grep`/`wc -l` 定位目标，直接给出**修改文件路径、符号名与起止行号**；
   - Codex 收到后用合并命令一次性读完所需切片（**单条输出控制在约 ≤40 KB / ≤1,000 行**；跨多文件超限调研拆 2～3 批有界 `sed -n` 读取，严禁单条命令一次性 dump 多整份大文件；`read-only` 沙箱下严禁使用 `<<` heredoc 或临时文件），随即连续使用原生 `apply_patch` 一次改完所有文件。
2. **测试分层与禁止过程全量测试**
   - `package.json` 内置了 **`npm run test:fast`**（仅跑无长眠等待的核心单测，实测仅约 **2.8 秒**）。
   - Codex 编码与调试期间**严禁运行全仓 `npm test`**，仅在 `verify_commands` 跑 `tsc`/定向单文件或 `--test-name-pattern` 过滤单用例；全仓回归留待最终封版由 AGY 运行一次（本机高核数环境下推荐带限流并发 `node --test --test-concurrency=6 dist-test/test/*.test.js`）。
3. **跨平台路径与沙箱一次性到位**
   - macOS 测试临时目录与路径断言统一经 `fs.realpathSync.native`（避免 `/var` ⇄ `/private/var` 差异），测试脚本定位仓库资源优先用 `import.meta.dirname`；显式测非 Git 隔离的夹具放到 `.git` 祖先之外的外部 `os.tmpdir()`；
   - 跨进程信号、进程探针或跨目录命令直接按所需权限执行，避免先在受限沙箱挂一遍再提权重跑。
4. **收敛审查 2 轮熔断与主控尾盘直收**
   - 审方案用 `target: "plan"` + `plan` + `non_goals`，审代码用 `paths` 限定路径。当返回 `APPROVE` 或 `blocking_count === 0` 时即通过；仅在存在真实 Critical/High 阻断项修复后，才使用 `previous_review_job` 进行最多 1 次闭卷核销（同一任务链最多 2 轮）。
   - Medium / Low / Info 或范围外建议由 AGY 裁决跳过或本地直接吸收；Codex 完成主体改动后仅剩 `≤30 行` 尾盘微调时，由 AGY 本地修改并验证交付，避免额外往返。

---

## 6. 独立 CLI 旁观与运维命令参考

`commandcodex` 除提供 MCP Server 外，还提供一整套独立终端命令行工具：

| 命令 | 说明 |
| --- | --- |
| `commandcodex watch [job_id] [--conversation <id>] [--once] [--bell]` | 在另开终端中实时紧盯作业状态：显示活跃步骤、修改文件数、本轮 Token 增量及缓存命中率；`--bell` 完成响铃；`--once` 跑完一轮即退。 |
| `commandcodex takeover [job_id] [--conversation <id>]` | 当任务已结束或需人工介入微调时，生成可安全复制执行的 `cd ... && codex resume ...` 接管命令（如仍有运行中作业会拒绝抢接以免冲突）。 |
| `commandcodex history [--conversation <id>] [--limit N] [--offset N] [--json]` | 按会话分页查看历史轮次、用时及累计用量统计（`--limit 1..200`）。 |
| `commandcodex diff <job_id>` | 打印某一历史轮次不可变的精确 Turn Diff Patch。 |
| `commandcodex gc [--keep N] [--days D] [--dry-run]` | 回收过期运行日志目录（默认保底保留最近 50 条或按天数；原子校验锁住所有 `running` 与被 `bindings.json` 引用的记录绝不误删）。 |
| `commandcodex list [limit]` | 列出最近 N 次作业概况（默认 20）。 |
| `commandcodex sessions` | 列出所有持久化 1:1 绑定记录。 |
| `commandcodex config [show \| set <role> <model> [--worker <w>] [--effort <e>] [--fallback-worker <w>] [--fallback-model <m>] [--clear-fallback] \| unset <role>]` | 查看或热更新 `~/.commandcodex/config.json` 中的角色引擎、模型与 `fallback` 备用槽位（`review` / `execute` / `fast`），立即对后续任务生效，无需重启 MCP。 |
| `commandcodex doctor` | 诊断 Node、Codex CLI、CodeBuddy CLI、`agy` CLI、角色配置、权限及插件版本匹配状态。 |
| `commandcodex install [...]` | 安装或更新本机 Antigravity 插件与 CLI 软链（详情见 `--help`）。 |

---

## 7. 环境变量与自定义 Worker 进阶配置

所有运行配置支持通过环境变量覆盖（可在 MCP 安装配置或启动环境中设定）：

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `COMMANDCODEX_HOME` | `~/.commandcodex` | 持久化状态根目录 |
| `COMMANDCODEX_CONFIG_FILE` | `<HOME>/config.json` | 热加载角色模型配置（`roles.review` / `roles.execute` / `roles.fast`） |
| `COMMANDCODEX_RUNS_DIR` | `<HOME>/runs` | 每次运行产物（`meta.json`、`events.jsonl`、`last-message.md`、patch 等）目录 |
| `COMMANDCODEX_BINDINGS_FILE` | `<HOME>/bindings.json` | 1:1 会话绑定映射与高水位文件 |
| `COMMANDCODEX_WAIT_DIR` | `/tmp/commandcodex-<uid>` (Windows 用 `os.tmpdir()`) | `wait.mjs` 跨重启心跳与状态桥目录 |
| `COMMANDCODEX_CODEX_BIN` | `"codex"` | Codex 可执行文件名或绝对路径 |
| `COMMANDCODEX_CODEBUDDY_BIN` | `"codebuddy-lowmem"` | CodeBuddy 可执行文件名或绝对路径（默认找不到 `codebuddy-lowmem` 时自动回退 `codebuddy`） |
| `COMMANDCODEX_DEFAULT_WORKER` | `"codex"` | 默认调用的 worker 驱动名 |
| `COMMANDCODEX_PERMISSION_MODE` | `"inherit"` | 默认权限模式（`inherit` \| `read-only` \| `workspace-write` \| `bypass`） |
| `COMMANDCODEX_DEFAULT_MODEL` | 未设置（由 CLI 配置决定） | 全局默认模型覆盖 |
| `COMMANDCODEX_EXTRA_ARGS` | `[]` | 全局透传给 worker 的额外参数（JSON 字符串数组或空格拆分格式） |
| `COMMANDCODEX_WORKSPACE_NETWORK` | `false` | `workspace-write` 模式下默认是否同时允许常规与回环网络（`true`/`1` 开启） |
| `COMMANDCODEX_DETACH_JOBS` | `true` | 是否默认采用独立 detached runner 后台运行（`false`/`0`/`off` 关闭） |
| `COMMANDCODEX_DEFAULT_WAIT_SECONDS` | `45` | 工具调用默认同步等待上限（`0..maxWaitSeconds`） |
| `COMMANDCODEX_MAX_WAIT_SECONDS` | `55` | 允许设置的最大同步等待上限（`5..300`） |
| `COMMANDCODEX_DEFAULT_TIMEOUT_SECONDS` | `3600` | 默认硬执行超时秒数（`0` 关闭，或 `10..86400`） |
| `COMMANDCODEX_DEFAULT_IDLE_TIMEOUT_SECONDS` | `0` | 默认无输出静默超时秒数（`0` 关闭，或 `10..86400`） |
| `COMMANDCODEX_MAX_BRIEF_CHARS` | `6000` | 工具返回摘要截断字符上限（`500..50000`） |
| `COMMANDCODEX_MAX_LOG_BYTES` | `52428800` (50 MiB) | 单次作业事件/标准错误落盘字节上限（`4 KiB..500 MiB`） |
| `COMMANDCODEX_EXECUTOR_CHARTER` | 内置工程宪章字符串 | 首次创建执行会话时注入的宪章；设为 `off`/`false`/`none`/`0` 可关闭 |
| `COMMANDCODEX_WORKERS_FILE` | `<HOME>/workers.json` | 自定义通用驱动（`GenericExecDriver`）配置文件路径 |
| `COMMANDCODEX_WORKERS_JSON` | 未设置 | 内联 JSON 数组中定义自定义通用驱动 |

### 自定义通用 Worker 配置示例（`workers.json`）

可通过 `workers.json` 接入其他支持标准输入/流式输出的命令行 Agent（注意：`readOnlyArgs` 与 `resumeArgs` 决定能力开关，`takeoverTemplate` 里的 `{{session_id}}` 会自动执行安全 Shell 转义）：

```json
[
  {
    "name": "custom-agent",
    "command": "my-agent-cli",
    "args": ["--json"],
    "readOnlyArgs": ["--sandbox", "read-only"],
    "resumeArgs": ["resume", "{{session_id}}"],
    "versionArgs": ["--version"],
    "takeoverTemplate": "my-agent-cli attach {{session_id}}"
  }
]
```

---

## 8. 典型告警字段与常见问题排查

- **`warnings` 出现 `oversized_wave_scope`**：表示 `worker_send` 的 `allowed_paths` 超过 8 个非豁免源码文件，建议后续拆分为 2～6 个文件的小波次执行。
- **`warnings` 出现 `role_fallback_activated`**：表示主引擎遇到 429 / 频率限制且未改动任何文件，已自动切换至 `roles.<role>.fallback` 指定的备用引擎/模型执行一次。
- **`warnings` 出现 `isolated_bwrap_run_detected`**：说明 worker 执行过程中使用了只读 `bwrap` / `tmpfs` 覆盖层跑构建或测试（注意仅启动且以 `exit 127` 失败的命令不会误报）。此时宿主机真实 `dist/` 可能未更新，AGY 必须在真实工作区重新构建后验收。
- **`warnings` 出现 `verify_commands_unverified`**：表示指定的 `verify_commands` 存在漏跑、返回非零退出码，或被 `||`/`|` 等壳语法绕过真实退出状态。禁止放行，可通过 `worker_inspect(section="failed_commands")` 排查并补跑。
- **`warnings` 出现 `live_descendants_retained_lock`**：主进程退出时（例如触发 250ms 管道 drain 超时）仍留有经身份验证存活的子孙进程。此时工作区与会话锁会带着持久化 `surviving_workers` 自动保留直至子进程全部退出，防止下一轮误闯工作区。
- **报错 `Resource is busy (lock: ...)`**：同一仓库根或同一会话尚有活跃作业（或未退出的 `surviving_workers` 后代）。运行 `worker_status` 查看当前占用者，若确认卡死可调 `worker_cancel` 终止。
- **`turn_usage` 缺省且显示 `turn_usage_unavailable_reason`**：通常出现在中断恢复、手动重绑或切换新 `session_id` 时无法按同一累积流计算本轮严格增量，此时可看辅助跨轮参考字段 `usage_delta_since_last_recorded`。
- **全仓测试高并发偶发时序超时**：默认 `npm test` 会全并发启动所有 34 个测试文件，高并发下个别极短定时测试偶发受 CPU 挤压；过程中请跑 `npm run test:fast`（~2.8s），全仓验证使用限流并发 `node --test --test-concurrency=6 dist-test/test/*.test.js` 即可稳定全部通过。
