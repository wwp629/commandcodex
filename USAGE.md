# `ccx`（`commandcodex`）多引擎协同使用详细指南

> **核心定位**：`ccx`（全称 `commandcodex`，两者在 CLI 命令与自然语言指令中完全等价）是用于 **Antigravity（AGY 主脑/架构师） ⇄ 热路由多 CLI 引擎（执行槽位 + 审查槽位）** 持久化结对协同的 MCP 插件与 CLI 编排器。内置 **`codex`、`codebuddy`、`agy`** 三种引擎驱动，支持中英文预设档位、会话级临时路由覆盖、独立进程后台执行、断线续传、双槽位缓存复用、第 0 刀事前门禁与 `Stop` 防漏审守卫、角色级 `fallback` 429 自动回退及 Git 审计收敛审查。

---

## 目录

1. [核心协作理念、路由优先级与安全机制](#1-核心协作理念路由优先级与安全机制)
2. [安装验证、预设档位与本机前置配置](#2-安装验证预设档位与本机前置配置)
3. [全情景使用指南：自然语言触发与显式调用举例](#3-全情景使用指南自然语言触发与显式调用举例)
4. [7 个 MCP 工具详尽参数与用法](#4-7-个-mcp-工具详尽参数与用法)
5. [高效协同规范（不降思考深度提速约 75%）](#5-高效协同规范不降思考深度提速约-75)
6. [独立 CLI 旁观与运维命令参考（`ccx` / `commandcodex`）](#6-独立-cli-旁观与运维命令参考ccx--commandcodex)
7. [环境变量与自定义 Worker 进阶配置](#7-环境变量与自定义-worker-进阶配置)
8. [典型告警字段与常见问题排查](#8-典型告警字段与常见问题排查)

---

## 1. 核心协作理念、路由优先级与安全机制

`ccx` 不是简单跑完即丢的一次性工具，而是为当前 Antigravity 会话建立 **1:1 持久化配对**，并将执行与审查拆成两个可热切换的角色槽位：

| 角色 / 槽位 | 职责范围 | 路由说明 |
| --- | --- | --- |
| **Antigravity（AGY 主控）** | 架构规划、方案设计、波次拆分、UI 视觉约束、过程裁决与收尾验收 | 直接闭环 **`≤50 行、1～2 个文件`** 的精准小修；派工前给出精确文件路径、符号名与起止行号；裁决审查结果、吸收 `≤30 行` 尾盘微调并完成收尾交付。 |
| **执行槽位（`execute` / `fast`）** | 多文件编码实现、跨模块重构、单测编写与定向验证等重活执行 | 由 `~/.commandcodex/config.json`（或会话级临时覆盖）动态决定使用 `codebuddy`、`agy` 或 `codex`，并在主 `session_id` 上连续 `resume` 复用缓存。 |
| **审查槽位（`review`）** | 方案可行性预审（`target="plan"`）与代码收敛审查（`target="code"`） | 默认强制 `read-only` 沙箱执行；异构模式下在独立 `review_session_id` 上跨方案预审与代码审查连续复用缓存，不打碎执行会话前缀。 |

### 三层路由优先级

每次调用 `worker_send` / `worker_review` 时，最终生效的引擎、模型、思考深度、权限模式与 `fallback` 按以下优先级解析：

```text
单次工具显式入参 > 会话级角色覆盖 (session_routing.roles) > 会话级预设 (session_routing.preset) > 全局 config.json 当前 roles
```

> 若会话处于 `#lane:<name>` 并行通道且未单独设置该 lane 的路由，会自动回退继承宿主会话的 `session_routing`；常规调用**不要**由主控硬编码 `worker` / `model` / `reasoning_effort` / `role`。

### 核心机制特性

- **默认分级自动流水线**：平时直接说业务需求即可。轻量小修（`≤50 行`、`1～2 个文件`）由 AGY 本地直改闭环；中大型任务（`>50 行` 或 `≥3 个文件`）默认自动按「AGY 出方案 → 预审方案（`worker_review(target="plan")`）→ 编码与定向测试（`worker_send`）→ 收敛审代码（`worker_review(target="code")`）→ AGY 裁决与收尾验证」四步闭环推进。
- **第 0 刀事前门禁（`orchestration-guard.mjs`）**：
  - 规划轮 `exit_plan_mode` 预检方案：仅 `≤2` 个源码文件、`≤50` 行的小修须标注 `[DIRECT_PATCH: pathA, pathB]`；纯文档/分析方案标注 `[NO_SOURCE_EDIT]`；其余源码改动须包含 `worker_review` / `worker_send`。
  - 非规划轮直接改源码须先调用 `worker_session(action="direct_patch", paths=[...], cwd="...")` 申领白名单票据（测试文件直改上限 80 行，非测试源码 50 行；设 `COMMANDCODEX_GUARD_MODE=off` 或用户口头明确豁免可旁路）；结构化代码审查返回 `REQUEST_CHANGES` 且存在阻断项时会写入 30 分钟 `review_rework_required` 并清除同工作区 `closeout_window`，阻断当前会话及所有 `#lane` 在主会话/子会话上的本地编辑、`direct_patch` 与 `exit_plan_mode` 绕过，直到有效 `APPROVE`/0 阻断审查或同工作区 `worker_send` 经跨 host/`#lane` 两阶段 CAS 对称清除。
- **审查槽位上下文膨胀预警（含 `codex`）**：审查会话累计轮次或单轮输入达到阈值时，普通审查终态通过 `context_hygiene.review_context` 返回提醒，`worker_session(action="adopt")` 返回顶层 `review_context_warning`，均写入 GuardStore 冷却（跨进程生效）；`COMMANDCODEX_REVIEW_WARN_TURNS` 默认 `8`（冷却 `+4` 轮），`COMMANDCODEX_REVIEW_WARN_TURN_INPUT_TOKENS` 默认 `1_000_000`（冷却 `+500k`），带阻塞项的 `REQUEST_CHANGES` 也参与评估。`fresh_session: true` 仅执行单次冷审查并保留原配对会话；如需彻底更换配对审查槽位请用 `worker_session(action:"reset")` 或开新会话。
- **`Stop` Hook 防漏审守卫与尾盘测试独立配额**：`worker_send` 实际改动源码后，若尚未通过 `worker_review(target="code")` 覆盖全部修改文件（包含 `#lane:*` 通道及部分 `paths` 复核后遗留的文件），`Stop` Hook 会在 `NO_TOOL_CALL` 且会话完全空闲时按 `send_job_id` 拦截收尾并提醒 1 次。存在活跃后台任务但漏挂 `await_command` 尝试结束回合时，`Stop` Hook 会通过 `wait.mjs` 存活监听表（`waiters/`）在 `NO_TOOL_CALL` 时将 `await_command` 塞回模型补挂（单 `job_id` 最多 2 次熔断），防止假卡死。尾盘直收窗口（`closeout_window`）对测试文件（`*.test.*` / `*.spec.*`）提供独立配额（**≤2 文件、≤25 行**，含 5 行缓冲，不占用非测试源码 `≤2 文件、≤20 行` 配额）；超限会标记 `exhausted: true` 并持久化阻断证据（即使跨 `turn_key`/跨 lane 也持续拒绝 `direct_patch` 与 `exit_plan_mode` 绕过，直到 30 分钟 TTL 到期或 `code_review_gate` 闭环），文案引导改用 `worker_send` 复用暖会话；任何经 `closeout_window` 放行的改动都会强制并入 `code_review_gate`（标记 `require_review: true`），在通过 `worker_review(target="code")` 清除前持续拦截收尾。`PreToolUse` 读护栏会拦截 `>10KB` 的历史 `transcript*.jsonl`（须 `≤120` 行切片或委托 `research(Model:"flash")`）、`>10KB` 的 `.system_generated/steps/*/output.txt`、`>20KB` 宽读及单轮超 8 次/1600 行；`run_command` 同步拦截无界只读输出（如 `git diff`/`git log -p`/`sed` 等）。只读子代理自动豁免主控防暴涨护栏（`read_file`/`run_command`/`PreInvocation`，可用 `COMMANDCODEX_SUBAGENT_READ_GUARD=strict` 关闭，源码写门禁不豁免）；`research` 子代理缺省 `Model` 自动降档 `flash`；`PreInvocation` 基于 `turn_context_guard.user_step_index` 区分同文案新回合与同轮子代理唤醒（`invocationNum === 0` 不误重置），对单轮上下文暴涨 ≥35k 注入一次提醒。
- **角色级显式 `permission_mode` 与无头 `agy` 驱动**：
  - `agy` 驱动通过 `agy --print ... --output-format stream-json --no-server` 运行，自动注入 `COMMANDCODEX_GUARD_MODE=off` 防止子代理触发递归门禁。
  - 严格保持权限隔离语义：仅当 `permission_mode="bypass"` 时才追加 `--dangerously-skip-permissions`；`inherit` 保持 CLI 默认权限，`read-only` 强制 `--mode plan`，`workspace-write` 会显式拒绝（因 `agy` 无法强制工作区写入隔离）。
  - 在 `config.json` 中可为任意角色或 `fallback` 显式配置 `permission_mode`（例如给无头 `agy` 执行槽位设 `"permission_mode": "bypass"`，使其能直接调用宿主机 JDK / Xcode 等构建工具链）。
- **429 `fallback` 自动回退、异步原地切换与 30 分钟冷却直通**：主引擎触发 429 / 频率限制 / 余额不足（`out of credits` 等）且具备完整零改动 Git 证据（含无忽略文件与仓库外改动）时，无论同步还是 `async: true` / `detachJobs: true` 后台运行（包括等待超时转后台后才触发 429），均由单一责任方在 `finalizeJob` 原地切换到 `roles.<role>.fallback` 执行 1 次（保持同一 `job_id`、锁与 `await_command` 不中断）；回退继承主任务有效权限（`isolated` 只读模式严禁提权），并将 `role_fallback_activated` 警告、`fallback_from` 及 `hint` 持久写入 `meta.json`、`summary.json` 及 `running` 返回值。同时记录宿主级 30 分钟冷却（`rate_limit_cooldowns`），冷却期内后续调用（含 `#lane:*`）直接路由至 fallback 跳过主引擎等待；执行 `worker_session(action="route")` 切换或清除路由时会同步清理冷却。
- **审查 `blocking_count` 落盘与自动闭卷核销提示**：每次结构化审查完成时将计算好的 `blocking_count` 持久写入 `review_result`；当会话/lane 最新一次已完成的代码审查为无 `parse_error` 的 `REQUEST_CHANGES` 时，下一波 `worker_send` 的 `[Review gate]` 提示会自动附带 `previous_review_job="<id>"`，引导主控走快速闭卷核销。
- **1:1 会话绑定、跨重启恢复与互斥锁**：PreToolUse Hook（`inject-conversation.mjs`）自动注入 `conversation_id`；默认开启 `COMMANDCODEX_DETACH_JOBS=true` 在独立 runner 进程执行，客户端重启后 `session-start.mjs` 自动接回 `await_command`；同仓库根与同会话通过文件锁严格串行。

---

## 2. 安装验证、预设档位与本机前置配置

### 2.1 安装或重新同步插件

在本仓库根目录执行：

```bash
npm run install:agy
```

或执行 `node dist/index.js install`（参数详见 `ccx install --help`）。安装时会自动完成 `agy plugin validate --strict` 校验，并同时在 `~/.local/bin/` 下创建 **`ccx`** 与 **`commandcodex`** 两个 CLI 软链（若任一路径已存在非软链普通文件，会在改动 Antigravity 前拒绝覆盖）。在 macOS 上，若 `/opt/homebrew/bin` 存在且可写（亦可通过 `COMMANDCODEX_EXTRA_BIN_DIRS` 显式覆盖），还会同步创建次级 `ccx` / `commandcodex` 软链（次级目录遇到非软链普通文件则打印跳过且不中断安装）。插件底层包名仍保留 `commandcodex`，避免双副本冲突。

**Kettu 桌面端推荐部署方式（MCP Library）**：

```bash
npm run install:kettu
```

（等价于 `ccx install --no-plugin-mcp` / `--kettu-mcp`）将 `commandcodex` 注册到 **Kettu MCP Library**（仅勾选 `antigravity`）可启用会话级同步预加载、消除闲置会话 `resume` 竞态（且 AGY 默认 Lazy 加载，不会增加每轮完整 schema token 开销）。`npm run install:kettu` 仅安装规则、技能与 Hooks 而不重复打包插件级 `mcp_config.json`，并会自动清理历史残留的 `~/.gemini/config/plugins/commandcodex/mcp_config.json`，将环境变量与入口写入 `hooks/install-meta.json` 供 Hooks 与 `ccx doctor` 读取。如需恢复插件内打包 `mcp_config.json`，显式传入 `--with-plugin-mcp`。

> 每次重新编译安装插件后，**新开对话**即可加载最新 MCP 进程与规则。

### 2.2 本机健康检查与预设查看

```bash
ccx doctor
ccx presets
```

`ccx doctor` 关键字段含义：
- `plugin_installed: true` & `plugin_version_match: true`：已安装插件与仓库版本一致；
- `mcp_host_mode`：MCP 配置来源模式——`"plugin"`（插件自带 `mcp_config.json`）、`"external"`（如 Kettu MCP Library，由 `hooks/install-meta.json` 记录）或 `"missing"`；
- `mcp_entrypoint_exists: true`：MCP 入口 `dist/index.js` 构建存在；
- `darwin_process_probe: "native_microsecond"`：macOS 微秒级原生进程身份探测正常（Linux 使用 `procfs` + `boot_id`）；
- `roles_config`：当前从 `~/.commandcodex/config.json` 热加载生效的角色配置（含 `permission_mode` 与 `fallback`）；
- `drivers[].ok: true`：`codex`、`codebuddy`、`agy` 三个引擎二进制均可用且版本正常。

### 2.3 三套内置预设档位与 `~/.commandcodex/config.json`

`ccx` 内置三套常用组合，并支持中英文别名（忽略大小写、内部空格及末尾可选“档”/“模式”后缀）：

| 预设 ID | 中文名 | 适用场景 | 识别的中英文口令 |
| :--- | :--- | :--- | :--- |
| `daily` | **日常档** | 日常高性价比快跑（`execute`/`fast` 主走 `codebuddy`，429 回退 `agy` + `bypass`） | `日常`、`日常档`、`标准`、`标准档`、`省流`、`省流档`、`daily` |
| `deep` | **攻坚档** | 复杂跨模块重构与硬骨头攻坚（`execute`/`fast` 主走 `agy` + `bypass`，429 回退 `codebuddy`） | `攻坚`、`攻坚档`、`深度`、`深度档`、`高配`、`旗舰`、`重载`、`重载档`、`heavy`、`pro`、`deep` |
| `codex` | **全 Codex 档** | 审查与执行均走 `codex`（`review: high`、`execute: medium`、`fast: low`，均带 `agy` 回退） | `全 Codex 档`、`全codex`、`全codex档`、`codex档`、`codex-all`、`all-codex`、`codex` |

> **说明**：当 `config.json` 中手动修改了同名预设（如调整 `presets.daily.roles` 里的模型版本号）或新增了自定义预设时，加载时会自动以内置预设为基底进行深拷贝合并，保留内置中英文别名并使用用户自定义的 `roles`；`description` 优先采用用户定义。

`~/.commandcodex/config.json` 示例（可按需增减 `presets`）：

```json
{
  "active_preset": "deep",
  "roles": {
    "review": {
      "worker": "codex",
      "model": "gpt-6.3-astra",
      "reasoning_effort": "medium",
      "fallback": { "worker": "agy", "model": "gemini-helium-high" }
    },
    "execute": {
      "worker": "agy",
      "model": "gemini-helium-high",
      "permission_mode": "bypass",
      "fallback": { "worker": "codebuddy", "model": "deepseek-v4.1-flash", "reasoning_effort": "high" }
    },
    "fast": {
      "worker": "agy",
      "model": "gemini-helium-medium",
      "permission_mode": "bypass",
      "fallback": { "worker": "codebuddy", "model": "deepseek-v4.1-flash", "reasoning_effort": "medium" }
    }
  },
  "presets": {
    "my-fast": {
      "description": "个人定制轻量档",
      "aliases": ["轻量", "极速"],
      "roles": {
        "execute": { "worker": "codebuddy", "model": "deepseek-v4.1-flash", "reasoning_effort": "medium" }
      }
    }
  }
}
```

### 2.4 `~/.codex/config.toml` 项目信任配置要点

- Codex CLI 会按**项目根（Git 仓库根目录，非 Git 目录则为工作目录本身）精确路径**查找 `[projects."<path>"] trust_level = "trusted"`。
- **重要提示**：Codex CLI **不支持父目录向下递归继承或通配符**。把 `/Users/xxx/projects` 加入信任列表，**不能**自动让日后在里面新建的子项目或新 `git init` 仓库生效。
- 每当启动全新的子仓库并需要顺畅协同时，建议先在该子项目执行一次交互式 `codex` 选择信任，或在 `~/.codex/config.toml` 末尾补充：

```toml
[projects."/abs/path/to/your/new-repo"]
trust_level = "trusted"
```

---

## 3. 全情景使用指南：自然语言触发与显式调用举例

### 3.1 无感自动触发（日常 80% 场景，直接提业务需求即可）

#### 情景 1：轻量小修（`≤50 行`、`1～2 个文件`）
- **你直接输入**：
  > 「把治疗默认时长从 30 分钟改回 20 分钟，并更新对应单测。」
- **自动发生**：主控 AGY 判定为小修，自动通过 `[DIRECT_PATCH: ...]` 或 `worker_session(action="direct_patch")` 申领白名单票据，直接本地修改并跑定向测试闭环，**不拉起外部引擎**，省时省额度。

#### 情景 2：中大型编码 / 跨模块重构（`>50 行` 或 `≥3 个文件`）
- **你直接输入**：
  > 「按 `docs/android-optimization-checklist.md` 完成设备日志上传与闹钟账号隔离改造，跑受影响的定向单测。」
- **自动发生**：无需你手写编排提示词，自动走完 **4 步闭环**：
  1. AGY 出方案并按 2～6 个文件拆波；
  2. 调 `worker_review(target="plan")` 预审路径、签名与不变量；
  3. 调 `worker_send` 分波编码与定向测试（复用主 `session_id` 缓存）；
  4. 调 `worker_review(target="code", paths=[...])` 收敛审查（若 `REQUEST_CHANGES` 修复后自动带 `previous_review_job` 闭卷核销），最后由 AGY 裁决并交付。

#### 情景 3：纯文档、只读分析、遥测统计或 Git 分支合并
- **你直接输入**：
  > 「统计过去 5 小时所有对话的运行情况」 / 「把 `fix/dialog-scale` 合并到 `main`」 / 「更新 `USAGE.md`」
- **自动发生**：规划标注 `[NO_SOURCE_EDIT]`，第 0 刀门禁与 `Stop` 守卫零误拦，直接执行并回复。

---

### 3.2 自然语言切换档位与模型（会话级临时覆盖 vs 全局默认切换）

> **无需手动编辑 `config.json`**，也不用担心多窗口并行串台。只要在聊天框顺嘴带一句，主控会按作用范围自动调用 `worker_session(action="route", ...)`。

#### 情景 4：当前任务较难，**仅当前对话**临时切高配档（免还原、不影响隔壁窗口）
- **你直接输入**（任选一种说法）：
  > 「这个任务比较复杂，ccx 切换到攻坚档来做」
  > 「本会话 ccx 切到深度档 / 重载档 / heavy」
  > 「当前任务比较关键，ccx 切到全 Codex 档」
- **自动发生**：调用 `worker_session(action="route", scope="session", preset="攻坚档")`。状态只保存在当前 `conversation_id`（子 `#lane:*` 自动继承）中，隔壁并行窗口依然按原全局档位运行；对话结束后自动失效，无需记得改回来。

#### 情景 5：**仅当前对话**临时微调单个槽位模型、思考深度或备用路由
- **你直接输入**：
  > 「这个会话把执行模型临时换成 `deepseek-v4.2-flash`，思考深度改 `high`」
  > 「当前对话把执行的备用路由改成 `codex` 的 `gpt-6.3-astra`」
  > 「这个会话清除执行槽位的备用路由」
- **自动发生**：调用 `worker_session(action="route", scope="session", target_role="execute", ...)`，自动继承当前生效的 `worker`、`permission_mode` 与未覆盖的 `fallback` 字段（**不会**把原本 `read-only` 的角色意外洗掉成默认权限）。

#### 情景 6：当前对话中途切回全局默认
- **你直接输入**：
  > 「这个会话恢复默认路由」 / 「取消当前会话的临时档位覆盖」
- **自动发生**：调用 `worker_session(action="route", scope="session", clear=true)` 清空本会话覆盖并回读真实有效路由（若是子 `#lane:*` 清除，则会诚实返回其继承自宿主的路由）。

#### 情景 7：更换订阅或调整日常主力，永久切换**全局默认档位**
- **你直接输入**：
  > 「把 ccx 全局默认切到日常档」
  > 「把 commandcodex 全局默认改成攻坚档」
- **自动发生**：调用 `worker_session(action="route", scope="global", preset="日常档")`，由宿主机 MCP 进程直接原子更新 `~/.commandcodex/config.json`，**无需打开终端或触发沙箱审批弹窗**；若同时传了 `preset` 和 `target_role`，会在内存中先完整校验后再一次性落盘。

---

### 3.3 自然语言显式点名调用、强制审查或豁免跳过

#### 情景 8：改动行数虽小但风险高，**显式强制走 `ccx` 完整审查链**
- **你直接输入**：
  > 「这段并发加锁逻辑虽然只改 1 个文件，用 ccx 走一遍方案预审、实现和代码审查」
- **自动发生**：即便未超过 50 行 / 3 文件阈值，仍按四步闭环执行。

#### 情景 9：机械批量微调赶时间，**显式豁免跳过 `ccx` 本地直改**
- **你直接输入**（包含以下任意关键词即可触发第 0 刀门禁与 `Stop` 守卫豁免）：
  > 「这 4 个文件的文案和常量**直接修改**，**这次不用 ccx**」
  > 「**本地直改**，**跳过审查**，改完跑一下单测就行」
- **边界保护**：正则带词尾边界保护，说「**不用 ccxt**，改用原生 API」或「**不走 ccx-proxy**」**不会**误触发门禁豁免。

#### 情景 10：只读深度排查疑难故障（不动任何文件、不覆盖主实施会话）
- **你直接输入**：
  > 「用 ccx 开启 **`read-only` + `isolated=true`** 排查为什么退出登录后旧闹钟回调还会触发，给出精确文件行号和可证伪根因。」
- **自动发生**：走轻量只读模式，不修改工作区，也不覆盖当前已绑定的主编码 `session_id`。

#### 情景 11：多 Worktree 并行、UI 截图验收、冷盲审与会话控制
- **多 Worktree 并行**：
  > 「在 `worktree-a` 和 `worktree-b` 分别用 `lane="api"` 和 `lane="ui"` 并行派发给 ccx（同一对话最多 4 路，同工作树仍严格互斥）。」
- **冷盲审（隔离当前审查缓存）**：
  > 「用 `worker_review` 开启 `fresh_session=true`，基于 `base_ref="main"` 做一次不带历史上下文的冷盲审。」
- **UI / 多模态视觉改造**：
  > 「先用 Playwright 截图，再通过 `worker_send` 的 `images` 传截图和规范给 ccx 按共享组件改造，完成后我再截图验收。」
- **查进度 / 看详情 / 中途取消 / 重开会话**：
  > 「看一下当前 ccx 任务状态和当前生效路由」（`worker_status` / `worker_session(action="get")`）
  > 「看看刚才那轮失败命令的具体报错」（`worker_inspect(section="failed_commands")`）
  > 「取消正在运行的 ccx 作业」（`worker_cancel`）
  > 「清空当前会话绑定，重新开一个新会话」（`worker_session(action="reset")`）

---

### 3.4 终端 CLI 显式命令速查举例

在终端中可直接使用短命令 **`ccx`**（与 `commandcodex` 完全等价）：

```bash
# 1. 查看所有内置与自定义预设及当前激活档位
ccx presets

# 2. 用中文或英文秒切全局默认档位
ccx use 日常档
ccx use 攻坚档
ccx use "全 Codex 档"      # 等价于 ccx use codex

# 3. 精细调整单个角色（含角色级 permission_mode 与 fallback）
ccx config set execute gemini-helium-high \
  --worker agy \
  --permission-mode bypass \
  --fallback-worker codebuddy \
  --fallback-model deepseek-v4.1-flash \
  --fallback-effort high

# 4. 将当前这套自定义组合另存为新预设
ccx config save-preset my-sprint --description "冲刺专档"

# 5. 实时旁观执行进度与缓存命中率 / 体检 / 人工接管
ccx watch --bell
ccx doctor
ccx takeover
```

---

## 4. 7 个 MCP 工具详尽参数与用法

### 4.1 `worker_send` —— 发送编码、重构或排查指令

首次调用自动新建并绑定执行会话；同会话后续调用自动 `resume` 并附加 Git 变更漂移提示（`Workspace sync note`）。

| 参数 | 必填 | 默认值 / 推荐 | 说明 |
| --- | --- | --- | --- |
| `cwd` | 是 | — | 目标仓库或工作目录路径 |
| `message` | 是 | — | 清晰的任务描述（建议含精确文件、符号名与起止行号） |
| `allowed_paths` | 否 | — | 允许手工修改的相对路径/文件列表；越界会明确标出（`.gitignore` 构建产物不计越界） |
| `acceptance_criteria` | 否 | — | 本轮逐条硬验收条件数组，每轮均注入 |
| `verify_commands` | 否 | — | 必须实跑且退出码为 0 的定向验证命令数组；未运行或失败会触发 `verify_commands_unverified` |
| `on_failure` | 否 | — | `"diagnose_and_fix"`（范围内闭环修复最多 3 次）或 `"report"`（仅定位根因与量化证据） |
| `context_packet` | 否 | — | 仅在开启新会话时注入的结构化背景（`goal` / `decisions` / `constraints` / `files` / `verify_commands`） |
| `images` | 否 | — | 本地图片/截图路径数组（`agy` 驱动不支持图片附件） |
| `permission_mode` | 否 | 角色配置或全局默认 | 常规建议省略以继承角色级配置（如无头 `agy` 预设自带 `bypass`）；只读调研可传 `"read-only"` |
| `network_access` | 否 | — | 仅 `workspace-write` 生效：`true` 允许外网与 `127.0.0.1` 回环，`false` 禁用网络 |
| `model` / `reasoning_effort` | 否 | 角色配置 | 单次覆盖模型与思考强度（`low` / `medium` / `high` / `xhigh` / `max`）；常规省略走热路由 |
| `role` | 否 | `"execute"` | 显式选择角色槽位（`"execute"` / `"fast"` / `"review"`）；长会话勿随意切 `"fast"` 以免打碎缓存 |
| `async` | 否 | `false` | 中大型任务推荐传 **`true`**（立即返回 `running` + `await_command` 零轮询唤醒） |
| `wait_seconds` | 否 | `45` | 同步最多等待秒数（`0..300`，设 `0` 等同 `async: true`） |
| `timeout_seconds` | 否 | `3600` | 墙钟硬超时秒数（`0` 关闭，或 `10..86400`） |
| `idle_timeout_seconds` | 否 | `0` | 无输出静默超时秒数（`0` 关闭，可按需设 `600` 防死锁） |
| `new_session` | 否 | `false` | 仅当抛弃旧会话上下文重新开始时设为 `true` |
| `isolated` | 否 | `false` | 与 `permission_mode: "read-only"` 配合，做不覆盖主绑定会话的一次性只读调研 |
| `lane` | 否 | — | 独立 Git worktree 并行通道名（最多 4 路；同工作区互斥） |
| `detail` | 否 | `"compact"`（受 `COMMANDCODEX_DEFAULT_DETAIL` 控制） | `"compact"` 精简字段并保护列表预算；`"lean"` 在 `compact` 基础上进一步省略冗余元数据与重复 `usage`；`"full"` 返回完整字段 |
| `worker` / `extra_args` | 否 | 角色配置 | 显式覆盖驱动（`"codex"` / `"codebuddy"` / `"agy"` / 自定义名）或透传底层 CLI 参数 |

---

### 4.2 `worker_review` —— 只读结构化方案/代码审查

强制以 `read-only` 沙箱执行审查，默认保持 `session_mode: "paired"` 复用独立 `review_session_id` 缓存，输出单份结构化 JSON 裁决（`APPROVE` / `REQUEST_CHANGES` / `INCOMPLETE`），并自动将计算后的 `blocking_count` 持久化写入 `meta.json` 与 `summary.json`。当 `status === "completed"` 且（`verdict === "APPROVE"` 或 `blocking_count === 0`）时即可放行；若最新一次已完成的代码审查返回 `REQUEST_CHANGES` 且无 `parse_error`，下一波 `worker_send` 的 `[Review gate]` 提示会自动拼入 `previous_review_job="<id>"`。审查槽位（含 `codex`）累计轮次或单轮输入超阈值时普通终态通过 `context_hygiene.review_context` 返回提醒（`worker_session(action="adopt")` 则返回顶层 `review_context_warning`；带阻塞项的 `REQUEST_CHANGES` 同样参与评估）。

| 参数 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `cwd` | 是 | — | 目标仓库目录 |
| `target` | 否 | `"code"` | `"plan"`（核查方案路径、签名与核心不变量，跳过无关脏文件扫描）或 `"code"`（代码变更审查） |
| `plan` | 否 | — | `target="plan"` 时传入的待审实现方案文本 |
| `non_goals` | 否 | — | 明确不做的边界列表，禁止审查员对非目标提需求 |
| `paths` | 否 | — | 限制审查聚焦的文件/目录列表（`code` 模式同步过滤无关脏文件） |
| `base_ref` | 否 | — | Git 基线引用，审查该提交以来的分支更改及当前工作区脏文件 |
| `session_mode` | 否 | `"paired"` | `"paired"`（复用缓存，默认）、`"isolated"`（独立审查会话）、`"fresh"`（单次冷盲审） |
| `previous_review_job` | 否 | — | 上轮已完成审查的 `job_id`，构造闭卷核销清单（仅核查原阻断项及补丁直接回归，不扩范围） |
| `fresh_session` | 否 | `false` | `true` 仅执行单次冷审查并保留原配对会话（用于降膨胀/冷盲审）；如需彻底更换配对审查槽位请用 `worker_session(action="reset")` 或开新会话 |
| `lane` | 否 | — | 对应并行通道 `lane` 下的审查，配合 `previous_review_job` 受同会话同 lane 校验 |
| `mode` | 否 | `"pragmatic"` | `"pragmatic"`（默认务实收敛，先自我证伪臆测）、`"standard"` 或 `"adversarial"` |
| `scope_hint` / `focus` | 否 | — | 审阅范围说明与重点关注的模块/不变量 |
| `images` | 否 | — | 附带 UI 截图供多模态检查 |
| `structured` | 否 | `true` | 是否要求与校验尾部结构化 JSON 裁决 |
| `role` / `async` / `wait_seconds` / `timeout_seconds` / `idle_timeout_seconds` / `model` / `reasoning_effort` / `detail` | 否 | `"review"` / 同上 | 默认路由至 `review` 槽位，其余同 `worker_send` |

---

### 4.3 其余 5 个配对管理与观测工具

| 工具 | 作用与核心参数 |
| --- | --- |
| `worker_wait` | 显式等待某次异步作业结束（`job_id`、`wait_seconds`）；常规优先用返回体中的 `await_command` 后台零轮询等待通知唤醒。 |
| `worker_status` | 非阻塞查询单次作业状态（`job_id`），或列出当前绑定会话与最近作业摘要（`limit`、`detail`）。 |
| `worker_inspect` | 按需定点读取完整产物：`summary` / `last_message`（支持 `offset` 与 `max_chars` 上限 `200000` 分页）/ `turn_diff` / `diff` / `failed_commands`（现已同时支持 Codex 与 **AGY `step_update` 失败命令与截断恢复**）/ `stderr` / `reasoning` / `events` / `prompt`。 |
| `worker_cancel` | 安全终止运行中的 worker 进程组（含严格进程身份校验；若仍有跨进程组存活后代会拒绝误放行锁并保留 `surviving_workers` 租约）。 |
| `worker_session` | 管理会话绑定、守卫票据、**跨会话无损接力**与**动态路由切换**：<br>• `action="get"`：返回绑定信息、`guard_state`、`session_routing`、`active_preset` 与当前 `effective_roles`；<br>• `action="handoff"`：校验无运行中任务（含 `#lane` 与 `isolated`）后，聚合近 2–3 个 job 与 Git 状态生成 `≤4500 chars` 紧凑交接包落盘至 `handoffs/`，返回 `handoff_id` 与 `ccx handoff --open <id>` 命令（支持可选 `goal` / `next_steps` / `decisions` / `constraints`）；<br>• `action="adopt"`：在新会话按 `handoff_id` → `from_conversation_id` → 同 `cwd`/`repo_root` 待接力快照 → 空闲绑定兜底的顺序，原子过户执行/审查 Worker 绑定、`session_routing`、`code_review_gate` 与有效冷却，同时记录 `adopted_lineage` 历史边界权限（支持 `force: true` 覆盖空闲目标绑定与崩溃后幂等重试）；接管高水位 Worker 绑定时返回可选 `worker_context_warning`，审查槽位膨胀时返回 `review_context_warning` 并写入冷却；<br>• `action="route"`：动态切换路由——<br>&nbsp;&nbsp;- `scope`: `"session"`（默认，仅当前对话并向子 `#lane` 继承）\| `"global"`（原子更新 `config.json`，免 `conversation_id`）；<br>&nbsp;&nbsp;- `preset`: 预设名或中英文别名（切换新预设时重置旧单槽位覆盖，可同次叠加 `target_role`）；<br>&nbsp;&nbsp;- `target_role`: `"review" \| "execute" \| "fast"`，配合 `worker` / `model` / `reasoning_effort` / `permission_mode` / `profile` / `fallback_worker` / `fallback_model` / `fallback_reasoning_effort` / `fallback_permission_mode` / `clear_fallback` 合并覆盖（自动继承现有有效配置）；<br>&nbsp;&nbsp;- `clear`: `true` 清空当前会话/lane 覆盖（子 `#lane` 会返回继承自宿主的路由）。<br>• `action="direct_patch"`：传入 `cwd` + `paths`（1～2 个源码文件）申领本地直改白名单票据（测试文件上限 80 行，非测试源码 50 行）；<br>• `action="history"`：分页看历史轮次及耗时/缓存趋势（`limit`、`offset`、`verbose`）；<br>• `action="list"`：列出全部绑定；<br>• `action="reset"`：解除当前绑定并清空守卫状态；<br>• `action="bind"`：传入 `session_id` + `cwd` 接管已有外部会话。 |

---

## 5. 高效协同规范（不降思考深度提速约 75%）

1. **重锚点规划 + 局部意见免回炉 + 异步挂后台**
   - AGY 规划轮只重锚点（文件路径、符号名、行号、不变量与验收条件），禁写大段伪代码；`worker_review(target="plan")` 检出的局部边界意见（如空值/正则/测试断言）授权执行轮直接合入派工指令，免 `enter_plan_mode` 重写整份计划（涉及架构方向冲突仍回炉）。
   - 中大型多文件 `worker_send` 默认传 **`async: true`** 直拿 `await_command` 挂后台，免 45s 同步等待超时跳板（闭卷 `previous_review_job` 复核可继续同步等）。
   - 守住 **`≤8` 源码文件/波**上限红线，避免把 4～7 个强耦合文件人为切碎成多个微波次。
   - Worker 开局用合并命令一次性读完所需切片（单条输出约 ≤40 KB / ≤1,000 行；跨多文件超限拆 2～3 批有界 `sed -n`，严禁单条命令 dump 多整份大文件；`read-only` 沙箱严禁 `<<` heredoc 和临时文件），随后连续用原生文件编辑工具（`Edit`/`Write` 或 `apply_patch`）写入。
2. **测试分层与增量全仓并发**
   - `package.json` 内置 **`npm run test:fast`**（仅跑核心单测，实测约 **2.8 秒**），且 `tsconfig.json` / `tsconfig.test.json` 已开启 `incremental` 增量编译。
   - 编码和调试期间**严禁运行全仓 `npm test`**，仅在 `verify_commands` 跑编译与定向单文件/过滤用例；收尾全仓回归直跑 **`npm test`**（已内置增量 `build` 与 `--test-concurrency=6`）。
3. **跨平台路径与沙箱一次性到位**
   - macOS 测试临时目录与路径断言统一经 `fs.realpathSync.native`（避免 `/var` ⇄ `/private/var` 差异）；显式测非 Git 隔离的夹具放到无 `.git` 祖先的外部 `os.tmpdir()`；
   - 涉及已知需宿主机权限的探针/安装/跨进程信号命令按所需权限一次跑通，避免受限沙箱挂掉再重跑。
4. **收敛审查 2 轮熔断与主控尾盘直收**
   - 审方案必传 `target="plan"` + `plan` + `non_goals`，审代码必传 `paths` 锁定本次改动路径（`code` 审查会自动注入 `Changed hunks map` 帮助直接定位改动行范围）。`APPROVE` 或 `blocking_count === 0` 即放行；仅在修复真实 Critical/High 阻断项后，才按 `[Review gate]` 提示传入 `previous_review_job` 做最多 1 次闭卷核销（同一任务链最多 2 轮）。
   - Medium / Low / Info 或范围外建议由 AGY 裁决跳过或本地吸收；主体改动完成后仅剩 `≤20 行` 非测试源码（≤2 文件）或 `≤25 行` 尾盘测试文件（≤2 文件）微调时，由 AGY 本地修改并验证（但仍强制过审 `worker_review(target="code")`）；`REQUEST_CHANGES` 阻断项必须经 `worker_send` 复用暖会话返修，禁止本地反复试错。

---

## 6. 独立 CLI 旁观与运维命令参考（`ccx` / `commandcodex`）

下表所有命令均可把 `ccx` 替换为 `commandcodex`：

| 命令 | 说明 |
| --- | --- |
| `ccx presets` | 查看当前激活预设与全部内置/自定义预设列表（含中文说明与别名）。 |
| `ccx use <preset>` | 切换全局默认预设档位（支持中英文别名，如 `日常档` / `攻坚档` / `"全 Codex 档"` / `daily` / `deep` / `codex`）。 |
| `ccx config show` | 查看 `~/.commandcodex/config.json` 当前角色、`active_preset` 与可用 `preset_names`。 |
| `ccx config presets` / `use <preset>` | 等价于顶层 `ccx presets` / `ccx use <preset>`。 |
| `ccx config save-preset <name> [--description <text>]` | 将当前 `roles` 配置保存为命名预设存入 `config.json`。 |
| `ccx config set <role> <model> [--worker <w>] [--effort <e>] [--permission-mode <m>] [--profile <p>] [--fallback-worker <w>] [--fallback-model <m>] [--fallback-effort <e>] [--fallback-permission-mode <m>] [--fallback-profile <p>] [--clear-fallback]` | 热更新单个角色（`review` / `execute` / `fast`）的主引擎、权限模式或 `fallback` 备用槽位（自动清除 `active_preset` 标记并保留自定义 `presets`）。 |
| `ccx config unset <role>` | 移除指定角色配置。 |
| `ccx handoff --open <id> [--title <t>] [--model <m>]` / `--list` / `--show <id>` | 跨会话无损接力 CLI：优先调用本机 `ConversationService` API 创建同组新会话并写入 `adopt` 首句；宿主返回 404/未启用 API 时以退出码 0 优雅降级为待接力快照，由新会话 `SessionStart` 自动感应接管。 |
| `ccx watch [job_id] [--conversation <id>] [--once] [--bell]` | 另开终端实时紧盯作业状态、修改文件数、本轮 Token 增量及缓存命中率；`--bell` 完成响铃；`--once` 跑完一轮即退。 |
| `ccx takeover [job_id] [--conversation <id>]` | 任务结束需人工微调时，生成安全的 `cd ... && <worker> ...` 接管命令（仍有运行中作业会拒绝抢接）。 |
| `ccx history [--conversation <id>] [--limit N] [--offset N] [--json]` | 按会话分页查看历史轮次、用时及累计用量统计（`--limit 1..200`）。 |
| `ccx diff <job_id>` | 打印某一历史轮次不可变的精确 Turn Diff Patch。 |
| `ccx gc [--keep N] [--days D] [--dry-run]` | 回收过期运行日志目录（默认保底保留最近 50 条或按天数；严格保护 `running` 与被 `bindings.json` 引用的记录）。 |
| `ccx list [limit]` | 列出最近 N 次作业概况（默认 20）。 |
| `ccx sessions` | 列出所有持久化 1:1 绑定记录。 |
| `ccx doctor` | 诊断 Node、Codex CLI、CodeBuddy CLI、`agy` CLI、角色配置、权限及插件版本匹配状态。 |
| `ccx install [...]` | 安装或更新本机 Antigravity 插件与 `ccx`/`commandcodex` 双软链（详情见 `--help`）。 |

---

## 7. 环境变量与自定义 Worker 进阶配置

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `COMMANDCODEX_HOME` | `~/.commandcodex` | 持久化状态根目录 |
| `COMMANDCODEX_CONFIG_FILE` | `<HOME>/config.json` | 热加载角色模型与预设配置文件路径 |
| `COMMANDCODEX_RUNS_DIR` | `<HOME>/runs` | 每次运行产物（`meta.json`、`events.jsonl`、`last-message.md`、patch 等）目录 |
| `COMMANDCODEX_BINDINGS_FILE` | `<HOME>/bindings.json` | 1:1 会话绑定映射与高水位文件 |
| `COMMANDCODEX_GUARD_DIR` | `<bindings 同级>/guards` | 会话门禁状态、`closeout_window` 与 `session_routing` 存储目录；宿主 `AppConfig.guardDir` 显式注入隔离测试目录后不再被全局环境变量穿透 |
| `COMMANDCODEX_HANDOFFS_DIR` | `<HOME>/handoffs` | 跨会话接力紧凑快照（默认 TTL 24h）存储目录 |
| `COMMANDCODEX_CONTEXT_WARN_TOKENS` | `180000` | 主控上下文高水位提醒阈值（设 `0`/`off`/`false` 关闭；冷却与已评估 `job_id` 原子持久化在 GuardStore，跨进程生效，水位回落至阈值以下或回落 ≥60k 后重新提醒） |
| `COMMANDCODEX_WORKER_CONTEXT_WARN_TOKENS` | `220000` | Worker 会话上下文高水位提醒阈值（`0`/`off`/`false` 独立关闭；`agy` 读 transcript、`codebuddy` 读单步 usage，`isolated` send 不触发，不对 Codex 累计 usage 误报） |
| `COMMANDCODEX_REVIEW_WARN_TURNS` | `8` | 审查槽位（含 `codex`）累计轮次膨胀预警阈值（`0`/`off`/`false` 关闭；冷却 `+4` 轮并持久化在 GuardStore；带阻塞项的 `REQUEST_CHANGES` 也评估） |
| `COMMANDCODEX_REVIEW_WARN_TURN_INPUT_TOKENS` | `1000000` | 审查槽位单轮输入 token 膨胀预警阈值（`0`/`off`/`false` 关闭；冷却 `+500000`） |
| `COMMANDCODEX_DEFAULT_DETAIL` | `"compact"` | MCP 工具默认投影详细度（`compact` \| `lean` \| `full`；显式 `detail` 参数优先） |
| `COMMANDCODEX_WAIT_QUIET_HB` | `false` | 设为 `true`/`1`/`on` 时自动给 `wait.mjs` 附加 `--quiet-hb`，隐藏无状态变化的纯 `[hb]` 心跳行 |
| `COMMANDCODEX_GUARD_MODE` | 开启 | 设为 `"off"` 可全局关闭事前门禁与 `Stop` 防漏审守卫（`agy` 子进程会自动注入 `"off"`） |
| `COMMANDCODEX_READ_GUARD` | 开启 | 设为 `"off"`/`"0"`/`"false"` 关闭 `read_file` 大文件/`transcript*.jsonl`/`output.txt`/预算护栏、`run_command` 无界只读输出拦截与 `invoke_subagent` 自动降档 |
| `COMMANDCODEX_SUBAGENT_READ_GUARD` | 开启 | 只读子代理自动豁免主控防暴涨护栏（`read_file`/`run_command`/`PreInvocation`）；设为 `"strict"` 关闭豁免（源码写门禁始终不豁免） |
| `COMMANDCODEX_READ_GUARD_MAX_CALLS` | `8` | 单轮 `read_file` 调用上限（设 `0`/`off`/`false` 关闭对应上限，换 `turn_key` 清零） |
| `COMMANDCODEX_READ_GUARD_MAX_LINES` | `1600` | 单轮 `read_file` 估算总行数上限（设 `0`/`off`/`false` 关闭对应上限） |
| `COMMANDCODEX_TURN_DELTA_WARN_TOKENS` | `35000` | `PreInvocation` 单轮上下文暴涨提醒阈值（设 `0`/`off`/`false` 关闭；按 `turn_context_guard.user_step_index` 区分同文案新回合与同轮子代理唤醒，同轮仅提醒 1 次） |
| `COMMANDCODEX_WAIT_DIR` | `/tmp/commandcodex-<uid>`（Windows 用 `os.tmpdir()`） | `wait.mjs` 跨重启心跳与状态桥目录 |
| `COMMANDCODEX_CODEX_BIN` | `"codex"` | Codex 可执行文件名或绝对路径 |
| `COMMANDCODEX_CODEBUDDY_BIN` | `"codebuddy-lowmem"` | CodeBuddy 可执行文件名或绝对路径（默认找不到时自动回退 `codebuddy`） |
| `COMMANDCODEX_AGY_BIN` | `"agy"` | Antigravity headless CLI 可执行文件名或绝对路径 |
| `COMMANDCODEX_DEFAULT_WORKER` | `"codex"` | 未配角色路由时的默认 worker 驱动名 |
| `COMMANDCODEX_PERMISSION_MODE` | `"inherit"` | 默认权限模式（`inherit` \| `read-only` \| `workspace-write` \| `bypass`） |
| `COMMANDCODEX_DEFAULT_MODEL` | 未设置 | 全局默认模型覆盖 |
| `COMMANDCODEX_EXTRA_ARGS` | `[]` | 全局透传给 worker 的额外参数（JSON 字符串数组或空格拆分格式） |
| `COMMANDCODEX_WORKSPACE_NETWORK` | `false` | `workspace-write` 模式下默认是否同时放行常规与回环网络（`true`/`1` 开启） |
| `COMMANDCODEX_DETACH_JOBS` | `true` | 是否默认采用独立 detached runner 后台运行（`false`/`0`/`off` 关闭） |
| `COMMANDCODEX_DEFAULT_WAIT_SECONDS` | `45` | 工具调用默认同步等待上限（`0..maxWaitSeconds`） |
| `COMMANDCODEX_MAX_WAIT_SECONDS` | `55` | 允许设置的最大同步等待上限（`5..300`） |
| `COMMANDCODEX_DEFAULT_TIMEOUT_SECONDS` | `3600` | 默认硬执行超时秒数（`0` 关闭，或 `10..86400`） |
| `COMMANDCODEX_DEFAULT_IDLE_TIMEOUT_SECONDS` | `0` | 默认无输出静默超时秒数（`0` 关闭，或 `10..86400`） |
| `COMMANDCODEX_MAX_BRIEF_CHARS` | `3000` | 工具返回摘要截断字符上限（`500..50000`，设 `6000` 可恢复旧默认） |
| `COMMANDCODEX_MAX_LOG_BYTES` | `52428800`（50 MiB） | 单次作业事件/标准错误落盘字节上限（`4 KiB..500 MiB`） |
| `COMMANDCODEX_EXECUTOR_CHARTER` | 内置工程宪章 | 首次创建执行会话时注入的宪章；设为 `off`/`false`/`none`/`0` 可关闭 |
| `COMMANDCODEX_WORKERS_FILE` | `<HOME>/workers.json` | 自定义通用驱动（`GenericExecDriver`）配置文件路径 |
| `COMMANDCODEX_WORKERS_JSON` | 未设置 | 内联 JSON 数组中定义自定义通用驱动 |

### 自定义通用 Worker 配置示例（`workers.json`）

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

- **`warnings` 出现 `oversized_wave_scope`**：`worker_send` 的 `allowed_paths` 超过 8 个非豁免源码文件，建议后续拆分为 2～6 个文件的小波次。
- **`warnings` 出现 `role_fallback_activated`**：主引擎触发 429 / 频率限制且确认零改动，已自动切换至 `roles.<role>.fallback` 执行 1 次；可在该次作业的 `meta.json` / `summary.json` 中查看 `fallback_from`（记录原 `worker`、`model` 与 `job_id`）及 `hint` 说明。
- **终态出现 `context_hygiene.review_context` 或 `adopt` 返回 `review_context_warning`**：审查槽位（含 `codex`）累计轮次或单轮输入超过阈值（`COMMANDCODEX_REVIEW_WARN_TURNS` / `COMMANDCODEX_REVIEW_WARN_TURN_INPUT_TOKENS`）。普通审查终态（`JobBrief`）的字段路径为 `context_hygiene.review_context`；`worker_session(action="adopt")` 返回顶层 `review_context_warning` 并写入冷却。可传 `fresh_session: true` 执行单次冷审查（保留原配对会话）；如需彻底更换配对审查槽位请用 `worker_session(action:"reset")` 或开新会话。
- **`warnings` 出现 `verify_commands_unverified`**：指定的 `verify_commands` 存在漏跑、返回非零退出码，或被 `||`/`|` 壳语法绕过真实退出状态。现已同时解析 Codex 与 **AGY `step_update` 工具事件**（含 `ACTIVE` 未截断完整命令回填），可用 `worker_inspect(section="failed_commands")` 排查失败原因后补跑。
- **`warnings` 出现 `isolated_bwrap_run_detected`**：worker 使用了只读 `bwrap` / `tmpfs` 覆盖层跑构建或测试（仅启动且 `exit 127` 失败的命令不会误报）。此时宿主机真实 `dist/` 可能未更新，AGY 须在真实工作区重跑构建。
- **AGY 子进程报找不到 JDK / Xcode 工具链或沙箱权限受阻**：无头 `--print` 模式无法弹窗批准提权，确认 `~/.commandcodex/config.json` 中使用 `agy` 的执行角色（`execute` / `fast`）已显式配置 `"permission_mode": "bypass"`（可通过 `ccx use 攻坚档` 或 `ccx config set ... --permission-mode bypass` 设置）。
- **AGY Token 统计口径说明**：`AgyExecDriver` 使用 `usageMode: "cumulative"`，并将 AGY 返回的未缓存 `input_tokens` 与 `cache_read_tokens` 归一化相加作为总 `input_tokens`，`cached_input_tokens` 取 `cache_read_tokens`，确保 `turn_usage` 为准确的单轮增量且缓存命中率口径与 Codex / CodeBuddy 一致。
- **`warnings` 出现 `live_descendants_retained_lock`**：主进程退出时仍留有经身份验证存活的子孙进程，工作区与会话锁会保留直至子进程全部退出。
- **报错 `Resource is busy (lock: ...)`**：同仓库根或同会话仍有活跃作业或存活后代。先用 `worker_status` 查看占用者，确需中止再调 `worker_cancel`。
- **提示 `stale_mcp_server: true`**：本机插件重新构建安装后，当前旧对话里的 MCP 进程尚未重启；**新开会话**即可加载新版代码与最新工具参数（如 `worker_session(action="route")`）。
- **报错 `Unknown preset`**：检查预设名称是否拼写正确，或先运行 `ccx presets` 查看当前全部可用预设 ID 与别名。
- **`turn_usage` 缺省且显示 `turn_usage_unavailable_reason`**：通常发生在中断恢复、手动重绑或切换 `session_id` 时无法严格计算本轮增量，可参考辅助字段 `usage_delta_since_last_recorded`。
- **全仓测试高并发偶发时序超时**：过程中请跑 `npm run test:fast`（~2.8s），全仓验证推荐限流并发 `node --test --test-concurrency=6 dist-test/test/*.test.js`。
