# AlphaCode Reactive Wakeup 与 Session Loop 技术设计

> 状态：设计草案（待评审 UI 细节）。更新日期：2026-12-19。  
> 目标：将 AlphaCode 的会话内异步等待从“阻塞/轮询（`task_output(block: true)` / shell `sleep`）”升级为**事件驱动的被动唤醒（Reactive Wakeup）+ 会话级自驱动循环（Session Loop）**。

---

## 1. 背景与定位

### 1.1 现状盘点

AlphaCode 已具备约 70% 的底层能力，但缺少“空闲态主动唤醒”的最后一公里：

| 现有模块 | 文件位置 | 已有能力 | 当前缺口 |
| :--- | :--- | :--- | :--- |
| **后台命令托管** | `packages/coding-agent/src/process/background-commands.ts` | 进程转后台、日志落盘、退出检测、`consumeNotifications()` | `finalizeTask()` 退出后**不对外推事件**；仅靠 `beforeModel` 顺路消费，会话一旦 `idle` 就无人唤醒 |
| **命令执行工具** | `packages/coding-agent/src/tools/run-command.ts`、`task-output.ts` | `runInBackground`、超时自动转后台、`task_output(block: true)` | 缺少 `isDaemon` 与超时提醒；模型被迫用 `task_output` 阻塞或反复轮询 |
| **单会话串行队列** | `apps/alphacode-app-server/src/server/server.ts` | `Entry.queue` + `drain()`、`steer`、热升级 `SessionHandoff`、`idle` 自动退出 | 队列为单一 FIFO，无优先级区分、无短窗合并、无异步唤醒源保活 |
| **跨会话定时任务** | `apps/alphacode-app-server/src/personal/scheduler.ts`、`schedule-expression.ts` | 5 段 Cron / 自然语言解析、SQLite 持久化、`[NOOP]` 静默归档 | 每次触发起全新独立 Task（冷上下文），最小间隔 `5m`，不适用于当前会话内异步盯梢 |

### 1.2 与现有 `PersonalScheduler` 的分工

| 维度 | `PersonalScheduler`（`alphacode schedule`） | **Reactive Wakeup / Session Loop**（本文设计） |
| :--- | :--- | :--- |
| **执行上下文** | 每次派发全新隔离 Task（冷上下文） | **留在当前会话内**（共享历史、worktree、变量与 Prompt Cache） |
| **适用场景** | 跨天/跨周例行巡检（日报、依赖检查） | 本地后台命令完成唤醒、异步子 Agent 汇报、盯 CI/PR/部署、临时值守 |
| **唤醒源** | 仅日历/周期时间 | **三源合一**：本地后台进程事件 + 定时器/Cron + 异步子 Agent |
| **最小粒度** | `5m` | 本地进程毫秒级事件推送；定时器 `60s`（动态）/ `1m`（固定周期） |
| **生命周期** | 落盘 SQLite，长期常驻 | 随会话存活（含 `app-server` 热升级交接；关闭 Web/CLI 窗口不中断） |

---

## 2. 总体架构：统一 Session Wakeup Bus

核心原则：**模型发起异步动作后立刻结束当前 Turn，进入 0 Token 休眠并把会话控制权还给用户；由 `app-server` 统一监听事件并通过低优先级队列自动唤醒下一轮推理。**

```text
                       ┌────────────────────────────────────────────────────┐
                       │                 三种异步事件源                      │
                       ├────────────────────────────────────────────────────┤
                       │ 1. 后台命令 (BackgroundCommandManager)             │
                       │    └─ exited / still_running 超时提醒              │
                       │ 2. 会话调度器 (SessionLoopManager)                 │
                       │    └─ 一次性 wakeup / 固定 cron / 可选 checkCommand│
                       │ 3. 异步子 Agent (Phase 3: delegate_task)           │
                       │    └─ subagent.completed / failed                  │
                       └─────────────────────────┬──────────────────────────┘
                                                 │ 统一发出 WakeupEvent
                                                 ▼
┌───────────────────────────────────────────────────────────────────────────┐
│  SessionWakeupBus (apps/alphacode-app-server/src/server/session-wakeup.ts)│
│  ├─ 联动 TimerCondition：事件到达时自动撤销匹配的兜底定时器                 │
│  ├─ 防重复：若当前 Turn 仍在运行且由 beforeModel 就地消费，则跳过重复唤醒   │
│  ├─ 短窗合并 (Coalesce, 300ms)：同时到达的多个事件合并为 1 条唤醒输入       │
│  ├─ 去重 (No Catch-up)：同一 loopId 在队列中最多保留 1 条未消费记录         │
│  ├─ 安全熔断：连续自动唤醒上限 / 连续失败暂停 / maxBudgetUsd 联动           │
│  └─ 生命周期：idle 自动关机保活 + prepareReload / SessionHandoff 迁移       │
└────────────────────────────────────────┬──────────────────────────────────┘
                                         │ enqueueWakeup(entry, item)
                                         ▼
┌───────────────────────────────────────────────────────────────────────────┐
│  Entry.queue + drain() (apps/alphacode-app-server/src/server/server.ts)   │
│  ├─ 优先级：user (normal) 永远插在 wakeup (low) 之前                       │
│  ├─ 用户插话：新用户消息 / steer 自动取消挂起的 self-paced wakeup          │
│  ├─ 空闲消费：绝不打断运行中的 Turn 或待审批的 Approval 弹窗               │
│  └─ SSE 实时推送：ChatState.backgroundTasks / ChatState.loops 同步多端     │
└───────────────────────────────────────────────────────────────────────────┘
```

---

## 3. 核心数据结构与协议扩展

### 3.1 后台命令视图与事件（`packages/coding-agent/src/contracts.ts`）

```ts
export type BackgroundCommandEvent =
  | {
      readonly type: 'exited';
      readonly taskId: string;
      readonly command: string;
      readonly cwd: string;
      readonly isDaemon: boolean;
      readonly status: Exclude<BackgroundCommandStatus, 'running'>;
      readonly exitCode: number | null;
      readonly elapsedMs: number;
      readonly outputPath?: string;
      readonly tail: string;
    }
  | {
      readonly type: 'still_running';
      readonly taskId: string;
      readonly command: string;
      readonly cwd: string;
      readonly elapsedMs: number;
      readonly timeoutSeconds: number;
      readonly outputPath?: string;
      readonly tail: string;
    };
```

在 `BackgroundCommandSummary` 中补充：
```ts
readonly isDaemon?: boolean;
readonly notificationTimeoutSeconds?: number;
readonly label?: string; // 源自 run_command.description，供 UI 友好展示
```

### 3.2 会话循环视图（`apps/alphacode-app-server/src/chat/contracts.ts`）

```ts
export type SessionLoopKind = "wakeup" | "cron";
export type SessionLoopStatus = "scheduled" | "queued" | "running" | "paused";
export type TimerCancelCondition = "never" | "any" | `task:${string}`;

export interface SessionLoopView {
  readonly id: string;                        // 8 位短 ID，如 "8f3aa412"
  readonly kind: SessionLoopKind;
  readonly status: SessionLoopStatus;
  readonly prompt: string;
  readonly reason?: string;                   // 供 UI 展示（如 "等待 CI 构建完成"）
  readonly expression?: string;               // cron 模式规范表达式（如 "every 5m"）
  readonly delaySeconds?: number;             // wakeup 模式延时
  readonly timerCondition?: TimerCancelCondition;
  readonly checkCommand?: string;             // 可选零 Token 预检命令
  readonly useLoopFile?: boolean;             // true 表示每次触发热读 loop.md
  readonly runCount: number;
  readonly maxRuns?: number;
  readonly consecutiveFailures: number;
  readonly createdAt: number;
  readonly nextFireAt: number;                // 含 jitter 的实际触发时间戳 (epoch ms)
  readonly expiresAt: number;                 // TTL 自动过期时间 (epoch ms)
  readonly lastRunAt?: number;
}

export interface SessionBackgroundTaskView {
  readonly taskId: string;
  readonly command: string;
  readonly label?: string;
  readonly cwd: string;
  readonly status: "running" | "completed" | "failed" | "killed" | "timed_out";
  readonly isDaemon: boolean;
  readonly startedAt: number;
  readonly endedAt?: number;
  readonly exitCode?: number | null;
  readonly outputPath?: string;
  readonly notificationTimeoutSeconds?: number;
}
```

### 3.3 `ChatState` 与 `ChatMessage` 扩展（`chat/contracts.ts`）

在 `ChatState` 新增：
```ts
backgroundTasks?: readonly SessionBackgroundTaskView[];
loops?: readonly SessionLoopView[];
/** 当前是否处于“会话本身 idle，但存在待自动唤醒的后台工作”状态 */
awaitingWakeup?: boolean;
```

在 `ChatMessage` 新增触发来源标记（区分人工消息与系统自动唤醒）：
```ts
trigger?: {
  readonly kind: "background_task" | "loop" | "subagent";
  readonly sourceIds: readonly string[];
  readonly label: string;
  readonly runNumber?: number;
};
```

---

## 4. 四大核心子系统详细设计

### 4.1 后台命令事件化（`packages/coding-agent`）

1. **`run-command.ts` 参数与引导升级**
   - `runCommandTool` 新增两个可选入参：
     - `isDaemon?: boolean`：标记不会自行退出的常驻服务（如 dev server、watcher、tunnel）。默认 `false`。
     - `notificationTimeoutSeconds?: number`（范围 `10..3600`）：命令转后台后若超过该时长仍未退出，主动发一次 `still_running` 提醒。仅对 `isDaemon !== true` 生效。
   - **Stdin 防死锁**：命令进入后台时确保不会因等待 stdin 卡死（非交互命令默认关闭或销毁 `child.stdin`）。
   - **反轮询提示词**：当 `run_command` 返回 `status: 'backgrounded'` 时，将 `hint` 更新为：
     - 非常驻任务：明确告知模型“命令已在后台运行，完成后系统会自动唤醒你，**不要轮询 `task_output`**；可以直接结束本轮或继续处理其他独立工作”。
     - 常驻任务（`isDaemon: true`）：告知模型“常驻服务已在后台启动，不会发送完成通知；需要时用 `task_output(block: false)` 查日志，不再需要时用 `task_stop` 关闭”。
2. **`task-output.ts` 角色收窄**
   - 默认行为改为 `block: false`（立即读取增量/全量日志快照），保留显式 `block: true` 仅用于向后兼容短等场景；并在工具描述中明确禁止循环轮询。
3. **`background-commands.ts` 事件发射与去重**
   - `createBackgroundCommandManager(options)` 支持传入 `onEvent?: (event: BackgroundCommandEvent) => void` 与 `onChanged?: () => void`（同步推送 `ChatState.backgroundTasks`）。
   - `adopt()`：
     - 若 `isDaemon === true`：不挂 30 分钟默认 `ttlTimer`（仅在会话关闭 `dispose()` 时清理进程树）；正常运行时不触发完成唤醒，**但若意外非 0 退出（崩溃）可发一条低优先级崩溃提示**。
     - 若 `isDaemon !== true` 且设置了 `notificationTimeoutSeconds`：挂单次 `notificationTimer`，到期且仍在运行时发出 `still_running` 事件。
     - `finalizeTask()`：清除 `ttlTimer` 与 `notificationTimer`，若 `!task.notified` 则立即发出 `exited` 事件。
4. **与 `coding-plugin.ts` 的去重协同**
   - 场景 A（同 Turn 内结束）：后台任务在当前 Turn 还没结束前就跑完了 → `beforeModel` 调用 `consumeNotifications()` 就地注入并标记 `task.notified = true`；Wakeup Bus 消费前检查通知是否已被就地消费，已消费则跳过，避免重复唤醒。
   - 场景 B（Turn 结束后结束）：会话已 `idle` → `exited` 事件通过 Wakeup Bus 标记 `notified = true` 并入队唤醒新 Turn。

---

### 4.2 会话内调度原语：`schedule` / `loop_*`（`apps/alphacode-app-server/src/runtime/`）

参考 `html-preview-tools.ts`，作为原生 `extraTools` 注入编码会话（默认免审批，`plan` 模式仅放行查询与取消）：

| 工具名 | `effect` | 参数 | 设计要点 |
| :--- | :--- | :--- | :--- |
| `loop_wakeup` | `"write"` | `delaySeconds (60..3600)`, `prompt`, `reason`, `timerCondition?`, `checkCommand?`, `useLoopFile?` | 面向 AI 异步等待外部事件。支持 `timerCondition: "never" \| "any" \| "task:<id>"`（匹配事件到达时自动撤销闹钟）。同一会话默认仅保留 1 个无条件 self-paced wakeup，重设自动覆盖。 |
| `loop_create` | `"write"` | `expression`, `prompt`, `recurring?`, `maxRuns?`, `ttlHours?`, `exactTiming?`, `checkCommand?`, `useLoopFile?` | 面向固定周期/定时任务。复用 `schedule-expression.ts`（扩展可选 `minIntervalMinutes: 1`）。单会话上限 20 个。 |
| `loop_list` | `"read"` | 无 | 列出当前会话全部活跃/暂停的循环与定时任务。 |
| `loop_cancel` | `"write"` | `id?`, `all?` | 取消指定 ID 或全部任务。 |

#### 关键工程策略
1. **确定性 Jitter + Prompt Cache TTL 协同**：
   - `exactTiming !== true` 时，使用 `sha256(loopId)` 计算确定性偏移防惊群；
   - `every 5m` 专门锚定在 `270s~285s`，尽量命中 5 分钟 Prompt Cache 热读窗口；
   - 工具描述提示模型：高频盯梢建议 `delaySeconds` 取 `180~270` 保活缓存，低频巡检取 `900~3600`。
2. **可选零 Token 预检（`checkCommand`，借鉴 Hermes Agent）**：
   - 执行 `checkCommand` 前需经现有 `permission-policy.ts` 校验（只允许已放行或安全只读命令，不绕过权限边界）；
   - 到点时先在本地跑 `checkCommand`，计算 `exitCode + stdout/stderr` 摘要与上一次比对：**无变化则直接跳过本次 LLM 唤醒**，仅更新 `lastCheckedAt`，大幅节省轮询 Token。
3. **`/loop` 与 `loop.md` 入口**：
   - 管理子命令本地直返（0 Token）：`/loop list`、`/loop stop [id|all]`、`/loop pause <id>`、`/loop resume <id>`；
   - 启动类走内置 Skill `builtin-skills/loop/SKILL.md`：`/loop 5m <prompt>`、`/loop <prompt>`、裸 `/loop`；
   - `loop.md` 热读顺序（沿用 `runtime/skills.ts` 信任规则）：`<cwd>/.alphacode/loop.md` → `<cwd>/.claude/loop.md`（仅受信任项目）→ `~/.alphacode/loop.md` → `~/.claude/loop.md`，截断上限 25,000 字节。
4. **全局熔断开关**：支持环境变量 `ALPHACODE_DISABLE_LOOP=1`（兼容 `CLAUDE_CODE_DISABLE_CRON=1`）。

---

### 4.3 `app-server` 统一唤醒总线（`server/session-wakeup.ts` + `server/server.ts`）

#### (1) 优先级队列改造（`server.ts` `QueuedRequest`）
```ts
interface QueuedRequest {
  input: string;
  attachments?: readonly StoredUpload[];
  journal: Journal;
  file: string;
  steering?: boolean;
  priority?: "normal" | "low";
  trigger?: ChatMessage["trigger"];
}
```
- **插队规则**：用户消息（`normal`）插入所有 `low` 优先级项之前；用户之间维持 FIFO。
- **用户插话联动**：用户新发消息或 `steer` 时，自动撤销当前会话中 `kind === "wakeup"` 且 `timerCondition !== "never"` 的挂起项（含队列中未消费的对应唤醒项），避免旧等待干扰新方向；固定 `cron` 不受影响。
- **短窗合并（Coalesce）**：后台任务事件进入 300ms 缓冲窗，同一会话同窗内结束的多个任务合并成一条结构化系统消息入队。
- **No Catch-up**：同一 `loopId` 若已在 `queue` 中或正在 `activeRun` 中，新的定时触发直接跳过，只推进 `nextFireAt`。

#### (2) 安全护栏与熔断
- **连续自动唤醒上限**：单会话在没有人工消息介入的情况下，连续自动唤醒超过 **15 次** 自动暂停循环并发出提示，需用户确认/恢复。
- **连续失败暂停**：同一 loop 连续 3 次以 `failed` / `limited` / `cancelled` 结束自动 `paused`。
- **预算联动**：`createBudgetGuardPlugin` 触发 `onBudgetExceeded` 时，立即暂停该会话所有 loop 并停止待唤醒定时。
- **默认 TTL**：`cron` 默认 7 天过期（上限 30 天）；`wakeup` 过期即自动移除。

#### (3) `app-server` 生命周期集成
- **Idle 保活**（`server.ts:2052`）：
  - 当任一会话存在运行中的非 Daemon 后台命令或活跃 `loops` 时，`hasPendingWakeups()` 返回 `true`，阻止 `app-server` 60 秒自动退出。
- **热升级交接**（`handoff.ts` + `server.ts:2098`）：
  - 处于 `scheduled` 等待期的 `loops` **不阻塞** `canReload()`，随 `SessionHandoff.loops` 经 IPC 迁移到新 worker 后重建定时器；
  - 存在活跃 OS 子进程（`running` 状态后台命令）时，`canReload()` 保持 `false` 直到子进程结束或被停止，避免热升级丢掉子进程句柄。
- **会话销毁**：删除或关闭会话时同步 `dispose()` 后台命令并清理所有 `loops`。

---

### 4.4 异步 `delegate_task`（Phase 3 规划）

在 `packages/coding-agent/src/tools/delegate-task.ts` 增加 `runInBackground?: boolean`：
- 后台子 Agent 复用现有 `SubagentRunner` 并发上限与审批序列化队列；
- 完成后发出 `subagent.completed` / `subagent.failed` 事件进入同一条 **Session Wakeup Bus**，主会话无需阻塞工具调用即可并行推进多个子任务。

---

## 5. 控制 API（`apps/alphacode-app-server` + `packages/alphacode-client`）

新增会话级轻量控制路由，支持 Web / Desktop / CLI 不打断对话直接操作：

- `GET /api/sessions/:id/wakeups` — 获取当前会话 `backgroundTasks` 与 `loops`
- `POST /api/sessions/:id/background-tasks/:taskId/stop` — 强杀后台命令
- `GET /api/sessions/:id/background-tasks/:taskId/output` — 查看后台命令实时/完整日志
- `POST /api/sessions/:id/loops/:loopId/pause` / `resume` — 暂停或恢复循环
- `DELETE /api/sessions/:id/loops/:loopId` — 取消单个循环
- `DELETE /api/sessions/:id/loops` — 一键清空当前会话所有循环

---

## 6. UI 交互设计（In-Turn 收敛方案）

重点规避早期反重力踩过的“**会话假完成（Done）**”坑，同时避免在 Composer 输入框上方叠加过多浮动条。按照 **In-Turn 收敛原则**：除了 `SessionQueue`（用户尚未发送的草稿排队）留在 Composer 上方外，**后台任务/定时唤醒、任务计划（`SessionPlanBar`）、权限审批（`SessionApproval`）、模型重试（`SessionRetry`）统一收敛进对应 Turn 内展示**：

1. **Turn 末尾的后台任务与定时唤醒卡片（`TurnWakeupCard`）**
   - 直接内嵌在发起任务的 Turn 末尾（类似 Antigravity 2.0 展示）；
   - 显示运行中后台命令数、耗时、常驻 Daemon 区分标签、以及定时唤醒实时倒计时；支持一键展开/收起、查看日志、暂停/恢复、停止/取消；
   - 任务全部结束后原地沉淀为紧凑的“已完成”只读摘要条（保留日志入口）。
2. **现有 Composer 上方组件收敛进 Turn**
   - `SessionPlanBar`：迁入当前活跃/最新 Turn 内；
   - `SessionApproval`：迁入当前 Turn 末尾（紧贴等待审批的工具调用；当用户向上滚动离开底部时提供轻量“回到底部审批”悬浮跳转）；
   - `SessionRetry`：迁入当前 Turn 末尾（与 `ReplyProgress` 对齐）；
   - `SessionQueue`：唯一保留在 Composer 输入框上方。
3. **对话消息流中的自动唤醒事件分割条**（`session-content.tsx`）
   - `message.trigger` 渲染为低饱和事件分割条（如 `⚙ 后台任务 bg_1 已完成 · exit 0 · 42s [日志]` 或 `🔁 自动唤醒 #3 · 检查 PR CI`），紧接 AI 的下一轮回复，不伪装成普通用户气泡。
4. **左侧边栏会话列表状态区分**（`session-nav-item.tsx`）
   - 区分“正在推理（`busy`）”、“等待后台自动唤醒（`awaitingWakeup`）”、“仅常驻服务运行（`daemon`）”与“空闲（`idle`）”。
5. **右侧滑出日志抽屉 & CLI 状态条**
   - 点击任意后台任务的「日志」按钮滑出只读日志抽屉（复用现有侧滑面板样式）并支持一键停止；
   - CLI 输入框上方展示精简单行状态提示，空闲且输入为空时按 `Esc` 取消挂起的 `wakeup`。

---

## 7. 分期实施与测试计划

### 分期里程碑
- **Phase 1（核心闭环：本地后台命令事件唤醒 + UI 状态托盘）**
  - `background-commands.ts` / `run-command.ts` / `task-output.ts` / `coding-plugin.ts`；
  - `server/session-wakeup.ts` + `server.ts` 优先级队列、300ms Coalesce、`idle` 保活；
  - `ChatState.backgroundTasks` + REST 控制接口 + Web/Desktop/CLI 后台任务托盘与系统唤醒消息样式。
- **Phase 2（外部事件自唤醒：`/loop` + `loop_*` + `TimerCondition`）**
  - `schedule-expression.ts` 支持 `minIntervalMinutes: 1`；
  - `runtime/loop-tools.ts` + `builtin-skills/loop/SKILL.md` + `/loop` 本地子命令 + `loop.md` 热读；
  - Jitter、Prompt Cache 协同、可选 `checkCommand` 零 Token 预检、`SessionHandoff` 迁移。
- **Phase 3（异步子 Agent）**
  - `delegate_task` 支持 `runInBackground` 接入 Wakeup Bus。

### 核心验证矩阵
1. **零轮询闭环**：后台命令在 Turn 结束后退出 → 300ms 内合并唤醒新 Turn，且不与 `beforeModel` 重复投递；
2. **Daemon 语义**：`isDaemon: true` 正常运行不唤醒、不被 30m TTL 误杀、会话关闭时完整杀进程树；
3. **超时提醒**：`notificationTimeoutSeconds` 触发 `still_running` 唤醒，进程提前退出则自动清理定时器；
4. **队列抢占与 `TimerCondition`**：用户插话排在 `low` 唤醒前并取消对应 `wakeup`；任务完成自动撤销绑定该 `taskId` 的兜底定时器；
5. **防失控护栏**：No Catch-up、连续 15 次自动唤醒熔断、连续 3 次失败暂停、`maxBudgetUsd` 耗尽立即清空；
6. **热升级与保活**：存在待唤醒任务时 `idle` 不关机；`prepareReload()` 正确交接 `loops` 且新 worker 按时触发。
