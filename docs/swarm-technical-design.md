# AlphaCode Swarm 技术架构设计（`@alpha/swarm` 官方插件）

> 状态：实施定稿 · 2026-12-26  
> 定位：以官方一等插件包 **`@alpha/swarm`**（`packages/swarm`）统一取代原先内嵌在 `@alpha/coding-agent` 中的 `delegate_task`（`@alpha/tool-subagent`），提供从 **N=1 轻量单子代理** 到 **多角色并发蜂群（Lead + Workers + Task DAG + 事件驱动 Mailbox）** 的统一编排引擎。

---

## 1. 核心原则与架构定位

1. **回归极简微内核 + 插件化**：
   - `@alpha/coding-agent` 彻底移除 `delegate_task` 与 `SubagentRunner`，回归纯粹的单 Agent 本地编程工具集（文件 / 搜索 / Shell / Skills / Artifacts）；
   - 多 Agent 编排完全收口至官方插件 **`@alpha/swarm`**，遵循 [plugin-architecture-design.md](plugin-architecture-design.md) 规范，可按 Profile 独立启停、数据隔离于 `~/.alphacode/data/plugins/alpha_swarm/`，且遵守 `PLUG-1..PLUG-6` 生命周期与安全边界。
2. **「控制面工具 + 异步独立 Actor」，而非同步 Agent-as-a-Tool**：
   - 模型调用的 `swarm_control` / `swarm_task` / `swarm_message` 均为非阻塞控制面指令（毫秒级返回），不卡住主 Agent 工具调用栈；
   - 每个 Worker 是独立平级的托管 Agent Loop（独立上下文窗口、独立 `AbortController`、稳定 `promptCacheKey`），在无事时进入 `waiting`（0 Token 休眠），由事件总线按需毫秒级唤醒，彻底告别 Claude Code 式文件系统轮询与 `flock` 竞争。
3. **一套引擎覆盖 N=1 到 N=K**：
   - 轻量调研或单次隔离任务：`swarm_control(action: "spawn", readOnly: true, autoShutdown: true, ...)` 跑完一轮即汇报并自动优雅停机；
   - 复杂并行任务：Lead 拆解带 `blockedBy` 依赖边的 Task DAG，并发派生多个读写/评审 Worker，支持 P2P 直接通信、方案审批握手（`plan_approval`）、Worktree 隔离分支及 Lead `delegate` 编排锁定。

---

## 2. 宿主与插件的职责切分

### 2.1 薄宿主通过 `PluginServiceMap` 暴露的 3 个通用服务

为保障安全红线（插件不可接触 Provider 密钥、不可绕过 `PERM-1..PERM-5` 权限晶格、不可裸操作宿主 Git 状态），宿主在 `@alpha/plugin-sdk` 中定义并在 `apps/alphacode-app-server` 中注册 3 个零 Swarm 耦合的通用服务（后续 `@alpha/loop`、`@alpha/teams` 及社区编排插件共用）：

| 服务 ID | 契约能力 | 安全与架构边界 |
| :--- | :--- | :--- |
| **`@alpha/plugin-host#wakeup`** | `enqueueWakeup({ input, label, sourceIds, kind?, coalesceKey? })` | 统一走主会话低优先级队列、300ms 短窗合并与连续自动唤醒熔断，不打断用户输入与审批弹窗 |
| **`@alpha/plugin-host#agentFactory`** | `spawnAgent({ cwd, instructions, modelId?, extraTools?, extraAdkPlugins?, readOnly?, maxModelCalls?, maxToolCalls?, signal }) -> ManagedChildAgent` | 复用当前会话 Provider 凭证与预算护栏；所有子工具调用强制经过 ADK Capability Gateway、权限晶格与主会话序列化审批队列 |
| **`@alpha/plugin-host#worktree`**（可选） | `allocate({ name })` / `status(ref)` / `merge(ref)` / `cleanup(ref)` | 复用同仓库串行合并锁与 Worktree 注册保护，避免并发踩踏或绕过 Git 清理 |

### 2.2 `@alpha/swarm` 插件自身职责（`packages/swarm`）

- **Manifest**：
  - `id`: `"@alpha/swarm"`
  - `capabilities`: `["agent.tools", "agent.hooks", "agent.instructions", "agent.commands", "agent.services"]`
  - `requires`: `["@alpha/plugin-host#wakeup", "@alpha/plugin-host#agentFactory"]`
  - `optionalServices`: `["@alpha/plugin-host#worktree", "@alpha/artifact#store"]`
  - `provides`: `["@alpha/swarm#runtime"]`
- **内置模块**：
  - `store.ts`：SQLite WAL 持久化（`swarms` / `swarm_workers` / `swarm_tasks` / `swarm_messages` / `swarm_protocols`），支持 `:memory:` 离线测试与崩溃后状态读取；
  - `dag.ts`：Task DAG 引擎（环检测、单事务原子 `claim`、上游 `completed` 自动解锁下游）；
  - `mailbox.ts`：事件驱动邮箱与请求-响应协议状态机（`message` / `broadcast` / `idle_notification` / `shutdown_request` / `shutdown_response` / `plan_approval_request` / `plan_approval_response`）；
  - `coordinator.ts`：Swarm 生命周期协调器、Worker Actor 并发驱动（`working ↔ waiting` 0 Token 休眠与事件唤醒）、Lead Delegate 模式守卫、`autoShutdown` 单轮自动收尾与全员级联清理；
  - `tools.ts`：收敛为 3 个原生工具（`swarm_control`、`swarm_task`、`swarm_message`）与 `/swarm` Slash 命令；
  - `plugin.ts`：标准 `defineRuntimePlugin` 装配与 `onDispose` 可逆回收。

---

## 3. 数据模型（SQLite WAL）

存储于 `ctx.storagePath("swarms.db")`（按 `sessionId` 隔离）：

- **`swarms`**：`id`, `session_id`, `title`, `lead_mode` (`normal | delegate`), `status` (`active | shutting_down | completed | aborted`), `max_workers`, `created_at`, `updated_at`
- **`swarm_workers`**：`id`, `swarm_id`, `name`（同 swarm 唯一，小写字母/数字/`-`/`_`）, `role`, `brief`, `model_id`, `read_only`, `auto_shutdown`, `require_plan_approval`, `plan_approved`, `workspace_mode` (`inherit | worktree`), `worktree_path`, `worktree_branch`, `state` (`starting | working | waiting | shutting_down | stopped | failed`), `turns_completed`, `last_summary`, `created_at`, `updated_at`
- **`swarm_tasks`**：`id`, `swarm_id`, `title`, `description`, `status` (`pending | blocked | in_progress | completed | cancelled`), `owner_worker`, `blocked_by_json`, `result_summary`, `version`, `created_at`, `updated_at`
- **`swarm_messages`**：`id`, `swarm_id`, `from_actor`, `to_actor`（具体 name / `lead` / `*`）, `kind`, `request_id`, `content`, `approved`, `read_at`, `created_at`
- **`swarm_protocols`**：`request_id`, `swarm_id`, `kind` (`shutdown_request | plan_approval_request`), `sender`, `target`, `status` (`pending | approved | rejected | cancelled`), `payload`, `response_note`, `created_at`, `resolved_at`

---

## 4. 对话入口、命令拦截与工具契约

### 4.1 开箱即用（默认启用 + 零工具面膨胀）

`@alpha/swarm` 默认处于启用状态（无需任何环境变量或前置 CLI 开启命令）。为了同时满足「用户在对话里直接说“开个 swarm”即可用」与「保持 AlphaCode 极简工具面（不往普通对话的 `tools[]` 里硬塞冗余 Schema）」，采用与 `loop` / `plan` / `bg` / `schedule` 同构的插件模式：

- **Lead 侧（对话入口）**：
  - 用户可直接用自然语言说「开个 swarm 并行做前后端和单测」，或输入 `/swarm <目标描述>`（`passthrough: true` 自动展开内置 `swarm` Skill 进入模型）；
  - 模型通过 `run_command` 调用 `alphacode swarm start|spawn|task|message|status|mode|merge|shutdown|kill|close`，由插件注册的 **`ctx.addCommandInterceptor("swarm", ...)`** 进程内零开销拦截执行（不启动子进程，不增加 `tools[]` 数量）；
  - `/swarm status`、`/swarm delegate on|off`、`/swarm stop [worker|all]` 本地 0 Token 直返。
- **Worker 侧（结构化工具）**：
  - 每个被派生的 Worker 独立持有结构化工具 `swarm_task` 与 `swarm_message`（即便 `readOnly` Worker 禁用 Shell，也能正常领任务、更新状态、与同伴 P2P 通信）。
- 如需自定义宿主在 Lead 侧直接暴露原生工具，可通过插件配置 `registerLeadTools: true` 开启 `swarm_control` / `swarm_task` / `swarm_message`。

### 4.2 三个结构化工具契约（Worker 及可选 Lead 直连）

1. **`swarm_control`**（仅 Lead 持有）
   - `start`：初始化当前会话的 Swarm（指定 `title`、`leadMode?: "normal" | "delegate"`、`maxWorkers?`）；
   - `set_mode`：在 `normal` 与 `delegate` 间切换 Lead 编排模式；
   - `spawn`：派生 1 个命名 Worker 或按 `tasks[]` 批量分片派生同构 Worker；支持 `readOnly`、`workspace: "inherit" | "worktree"`、`autoShutdown`、`requirePlanApproval`、`modelId`、`maxModelCalls`；
   - `status`：返回当前 Swarm、全部 Worker 状态、Task DAG 统计与挂起协议摘要；
   - `shutdown`：向指定 Worker 或全员发送 `shutdown_request`（优雅握手停机）；
   - `kill`：立即中止指定 Worker（或全部）的 `AbortController` 并标记 `stopped`；
   - `merge_worktree`：将已停机/空闲 Worker 的独立 Worktree 变更经宿主 `#worktree` 有序合并回主工作区并清理；
   - `close`：优雅关闭整个 Swarm 并回收所有活跃 Worker 与临时资源。
2. **`swarm_task`**（Lead + 全部 Worker 持有）
   - `create`：创建任务，可选 `blockedBy: string[]`（自动环检测；存在未完成前置则初始状态为 `blocked`，否则 `pending`）；
   - `list` / `get`：查看任务图与依赖关系；
   - `claim`：单事务原子认领指定或首个未阻塞的 `pending` 任务（并发冲突时返回 `TASK_ALREADY_CLAIMED`）；
   - `update`：更新任务状态为 `in_progress` / `completed` / `cancelled` 并附 `resultSummary`；标记 `completed` 时自动解除所有满足前置条件的下游 `blocked` 任务并唤醒空闲 Worker。
3. **`swarm_message`**（Lead + 全部 Worker 持有）
   - `to`：目标 Worker 名称、`"lead"` 或 `"*"`（广播）；
   - `kind`：`"message" | "broadcast" | "plan_approval_request" | "plan_approval_response" | "shutdown_request" | "shutdown_response"`；
   - `content`、`requestId?`、`approved?`；
   - 发给 Worker 会即时唤醒处于 `waiting` 的目标 Actor；发给 `"lead"` 通过宿主 `#wakeup` 进入 300ms 合并唤醒队列。

### 4.2 `/swarm` Slash 命令

- `/swarm status`：查看当前 Swarm、Worker 与 Task DAG 摘要（0 Token 本地直返）；
- `/swarm delegate on|off`：一键开关 Lead Delegate 模式（防 Coordinator Drift）；
- `/swarm stop [workerName|all]`：立刻中止指定 Worker 或关闭整个 Swarm。

---

## 5. 形式化验证不变量（接入 `bun run verify:formal`）

按照 [formal-verification.md](formal-verification.md) 规范，在 `scripts/formal/invariants.test.ts` 中新增 L2（BFS 状态空间穷举）与 L3（真实 `SwarmStore` + `SwarmCoordinator` 属性测试）：

| ID | 形式化不变量 |
| :--- | :--- |
| **SWARM-1 (DAG Acyclicity & Blocking Soundness)** | 任何导致环路的 `blockedBy` 边均被拒绝；任何任务只要存在至少一个非 `completed` 的前置依赖，其状态绝不可为 `in_progress` 或 `completed`，且无法被 `claim`。 |
| **SWARM-2 (Atomic Single-Owner Claim)** | 同一任务在任意并发/交错 `claim` 序列下至多被 1 个 Worker 持有；已 `in_progress` / `completed` / `cancelled` 的任务永远不可被重复认领。 |
| **SWARM-3 (Protocol Single-Settlement)** | 每个 `shutdown_request` / `plan_approval_request`（按 `requestId`）至多被结算一次（`pending → approved | rejected | cancelled`），重复或非法角色的响应被拒绝且不改变终态。 |
| **SWARM-4 (Plan Gate Confinement)** | 标记 `requirePlanApproval === true` 且尚未收到已批准的 `plan_approval_response` 前，该 Worker 的任何写/修改类操作必被策略门禁拒绝。 |
| **SWARM-5 (Lead Delegate Confinement)** | 当 Swarm 处于 `leadMode === "delegate"` 且状态活跃时，Lead 的任何非只读且非 `swarm_*` 工具调用必被拒绝。 |
| **SWARM-6 (Bounded Concurrency & Clean Teardown)** | 活跃运行中的 Worker 数量恒 $\le \text{maxWorkers}$；一旦 Swarm 进入 `completed` / `aborted` 或触发 `dispose()`，所有 Worker 终态收敛为 `stopped` / `failed` 且不残留活跃运行句柄，后续 `spawn` 必被拒绝。 |

---

## 6. 分期落地计划

- **Phase 1（本轮交付）**：
  1. 彻底移除 `delegate_task`（`@alpha/tool-subagent`）及关联残留；
  2. 在 `@alpha/plugin-sdk` 与 `apps/alphacode-app-server` 补齐 `#wakeup`、`#agentFactory`、`#worktree` 三个宿主服务；
  3. 实现 `packages/swarm`（`@alpha/swarm` RuntimePlugin），接入 `createBuiltinRuntimePlugins`，并完成 L2/L3 形式化验证与全套离线测试。
- **Phase 2（后续演进）**：
  - 落地 `ServerPluginHost`（`/api/p/<slug>/*` + SSE）与沙箱 UI 看板面板，支持可视化查看每个 Worker 实时工具流与定向 `steer`。
