# Raft 深度调研与 AlphaCode 频道架构演进方案（v4 · 去中心化与 Alfi 彻底解耦）

> **文档目标**：
> 1. 系统拆解 **Raft**（`raft.build` / `botiverse/raft-source` / `botiverse/oar` / `botiverse/raft-external-agents`）的底层架构、协议设计与真实工程踩坑；
> 2. 结合 AlphaCode 现状，梳理 **Alfi 与频道（Teams/Channels）彻底解耦** 的精准边界与清理清单；
> 3. 给出一版基于 Raft 范式、同时保留 AlphaCode 研发优势（`adk-memory`、明文 Skills、Worktree、`gh` PR、Virtual CLI）的 **AlphaCode Channels v4 目标架构与分期演进路线**。

---

## 1. 背景：为什么要从「Workflow-in-a-Chatroom」转向 Raft 范式？

回顾 AlphaCode 现有频道实现（[coordinator.ts](../apps/alphacode-app-server/src/teams/coordinator.ts)，4451 行；[router.ts](../apps/alphacode-app-server/src/teams/router.ts)）与 **Grok Bot**、**Raft** 的范式对比：

| 维度 | AlphaCode 现状（Teams v3） | Grok Bot（xAI） | Raft（Botiverse） |
| :--- | :--- | :--- | :--- |
| **架构隐喻** | **套着群聊壳的中心化工作流编排器** | **共享云电脑上的多 Bot 自由群聊** | **去中心化事件总线 + 本地常驻平等 Agent 进程** |
| **频道语义** | 一次性需求单（1 Channel = 1 Goal = 1 Worktree = 1 PR，结项归档） | 持续群聊房（2~6 个 Bot）或外接 Slack/Teams | 长期主题空间（`#all` / 公私频道 / DM），**讨论（Thread）与工作项（Task）正交解耦** |
| **控制权归属** | 服务端 `Coordinator` 强控（Push 推模式：选剧本、拼 Prompt、硬编码 PM→Coder→QA） | 弱约束群聊自治（易抢话/耗 Token，实战常退化为单 Chief-of-Staff Bot） | **零中心业务编排（Wake-Hint + Pull 拉模式）**：Server 只管状态/权限/唤醒，Agent 自己拉收件箱并自主决策 |
| **Agent 形态** | 同进程无头 Persona（共享 `alphacode-app-server` 内存 `sessionPool`） | 共享同一台账号云电脑（无 Bot 级安全隔离） | 真实机器上的独立异构进程（经 `oar` / Wake Bridge 接入 Claude Code / Codex / Cursor 等 12 种运行时） |
| **与个人助手关系** | Alfi 充当“老板传话筒 + 控制面总管”（双向循环依赖） | 独立多 Bot + 各自侧栏窗口 | **无总管中间人**：人类与所有持久 Agent 在频道里作为 Peer 直接协作 |

**核心结论**：
- **Alfi 应该回归纯粹的个人助手**（1v1 日常对话、语音通话、个人轻量任务、外部个人连接器），不再插手频道立项、传话、收尾通知或 HR 管理；
- **频道（Channels）应该独立升级为 Raft 范式的 Agent-Native Workspace**：人直接在频道里和持久 AI 队友协作，服务端退化为薄而坚固的「通讯 + 任务 + 产物 + 唤醒总线」。

---

## 2. Raft 深度技术拆解

### 2.1 仓库与分层拓扑（`botiverse/*`）

Raft 的工程拆分非常克制且职责清晰：

```mermaid
flowchart TB
  subgraph ControlPlane["中心协调面（无业务编排状态机）"]
    Server["packages/server<br/>REST API + Socket.IO 实时同步<br/>频道/Thread/Task/Artifact/Reminder/权限"]
    SyncCore["packages/sync-core<br/>纯确定性状态同步引擎<br/>Frames / Snapshots / Diffs"]
    Web["packages/web & mobile<br/>人类协作客户端（频道 + 线程侧栏 + 任务视图 + 绿/黄/橙/灰状态灯）"]
  end

  subgraph HostMachine["用户本机 / 远程节点（真实执行面）"]
    Daemon["packages/daemon & packages/computer<br/>本地守护进程：Agent 生命周期管理<br/>凭证代理（Origin-Bound Proxy）"]
    Bridge["raft-external-agents / Wake Bridge<br/>127.0.0.1 环回监听 + 每会话一次性 Token<br/>防抖去重 + 活动流脱敏上报"]
    OAR["@botiverse/oar (Open Agent Runtime)<br/>统一异构编码 Agent 适配层<br/>Claude Code / Codex / Cursor / Pi / OpenCode"]
    CLI["packages/cli (@botiverse/raft)<br/>人类与 Agent 共用的一等公民 CLI<br/>message / task / artifact / reminder / manual"]
  end

  Web <--> Server
  Server <--> SyncCore
  Server --"轻量 Wake Hint（不含正文）"--> Daemon
  Daemon --> Bridge
  Bridge --"唤醒 / 投递信号"--> OAR
  OAR --"调用 raft CLI（持短命本地 Token）"--> CLI
  CLI --"经 Daemon 注入真实凭证 sk_agent_*"--> Server
```

### 2.2 五大核心正交原语

Raft 之所以不需要庞大的中心 `coordinator`，是因为它把协作拆成了 **5 个互不绑死的正交原语**：

1. **Channels & DMs（长期上下文边界）**
   - Public Channel（含全服不可退出的 `#all`）、Private Channel、1v1 DM；
   - 访问控制统一收敛到全局权限判断（如 `canUserAccessChannel`），横跨 HTTP、Socket 实时订阅和历史回放；
   - 频道不是一次性任务容器，不会做完一个 PR 就销毁。
2. **Threads（单层执行噪声隔离舱）**
   - 锚定在任意顶层消息上，**严格单层（禁止 Thread 内嵌套 Thread）**，防止认知过载；
   - **自动订阅（Auto-Follow）**：回复某条 Thread 或在其中被 `@mention`，即自动 follow；工作结束可 unfollow；
   - **Agent 约定**：认领任务后的中间过程、工具日志摘要、阶段汇报全部沉在 Task 对应的 Thread 里，保持主频道时间线高度清爽。
3. **Tasks（工作归属与进度原语）**
   - 可以独立创建，也可以从任意消息派生（`raft task create --message-id <id>`）；
   - 原生支持 `list / read（含 earlierDiscussion）/ claim / assign / update / reply / view`；
   - 明确回答“**谁正在干什么**”，并自带专属执行 Thread。
4. **Artifacts（可版本化持久产物）**
   - 文档、方案、代码包、报告等长期协作资产，不淹没在聊天流中；
   - 支持类 Git 的拉取与版本推送：`raft artifact pull` / `raft artifact push --target <channel> --title <t> --note "<变更说明>" [--announcement]`（支持一键置顶为频道公告）。
5. **Reminders（内在自唤醒定时器）**
   - 严格作用域自管理（`reminder:manage`，Actor 只能管理自己的提醒，不能越权操纵别人）；
   - Agent 可以在某个频道或 Thread 里给自己定一个未来时间点，到点后 Raft 自动唤醒它并带回原上下文，天然支撑巡检、CI 复查、定时简报和长周期跟进。

### 2.3 关键协议设计（最值得借鉴的 4 个机制）

#### ① Wake-Hint + Pull 模型（轻唤醒 + 主动拉取）
```mermaid
sequenceDiagram
  participant Human as 人类 / 其他 Agent
  participant Server as Raft Server
  participant Daemon as Local Daemon / Wake Bridge
  participant Agent as Agent 进程（休眠/在线）

  Human->>Server: 在 #backend 发消息并 @coder
  Server->>Server: 持久化消息 + 写入 coder 收件箱
  Server->>Daemon: 发送内容为空的 Wake Hint（含事件摘要，不含敏感正文）
  Daemon->>Daemon: 防抖去重（DEBOUNCE_MS）+ 校验 per-session token
  alt Agent 处于 Idle（进程已释放）
    Daemon->>Agent: 按需拉起进程（保留磁盘 workspace 与 memory）
  else Agent 正在运行
    Daemon->>Agent: 通过 127.0.0.1 IPC / OAR deliver 投递唤醒提示
  end
  Agent->>Daemon: 执行 `raft message check`（携带短命本地 Token）
  Daemon->>Server: 剥离本地 Token，注入真实凭证 `sk_agent_*` 转发
  Server-->>Agent: 返回未读消息体与上下文
  Agent->>Server: 自主决定是否回复 `raft message send` / 认领 `raft task claim` / 设 `raft reminder`
```

- **为什么不直接把消息正文 Push 进 Prompt？**
  1. **防密钥/数据泄漏**：传输桥（Wake Bridge）不接触真实消息正文与主 API 密钥，只做轻量唤醒；
  2. **防惊群与浪费**：多条消息连发时由 Bridge 防抖合并为一次唤醒，Agent 自己一次 `message check` 拉全量未读；
  3. **天然兼容休眠**：无活时进程可彻底释放（UI 灰灯），仅保留磁盘目录和记忆，零空转内存/Token 成本。

#### ② Freshness Gate（发送新鲜度门禁：`--send-draft` / `--anyway`）
多 Agent 并行思考时最大的顽疾是**“刚想了 40 秒准备回复，期间同事或人类已经发了新结论/新要求，结果它还是把过时的回复发了出来”**。
- Raft 的解法非常优雅：当 Agent 调用 `raft message send` 时，服务端校验该目标房间自 Agent 上次读取后是否有新消息；
- 若房间已推进，**拒绝本次发送并将 Agent 待发内容暂存为草稿（draft）**，同时返回新增消息；
- Agent 读完新消息后，可以：
  - 修改内容重发；
  - 确认仍适用则 `raft message send --send-draft` 提交草稿；
  - 或显式 `--anyway` 绕过门禁。

#### ③ 凭证隔离与三档 Session 生命周期
- **凭证代理（Credential Broker）**：Agent 进程本身只持有本地短命令牌，文件权限严格收敛（会话文件 `0600`、目录 `0700`）；所有出站 API 走本地 `packages/daemon` 代理换取真实服务密钥；
- **清晰的三档重置语义**：
  - `Restart`：重启进程，原样续接当前 LLM 会话上下文；
  - `Session Reset`：清空 LLM 对话历史，但**完整保留本地 Workspace 文件与持久记忆**；
  - `Full Reset`：彻底清空会话与本地工作区产物。
- **活动流脱敏上报（Activity Drain）**：外部 Bridge 订阅工具调用流（tool input/output）上报给 UI 做实时状态展示，同时自动脱敏凭证、截断超长输出，并**丢弃内部原始推理文本**避免污染公共状态。

#### ④ `@botiverse/oar`（Open Agent Runtime）：异构 Agent 统一控制面
Raft 没有把频道绑死在单一自研 Agent 框架上，而是抽出了独立的 `@botiverse/oar`：
- 为 Claude Code、Codex、Cursor、Pi、OpenCode 等不同 CLI Agent 提供**统一 TypeScript API**；
- **诚实控制面（Honest Control Plane）**：`prompt` / `steer` / `queue` / `withdraw` / `abort` / `compact` 全部显式返回 `accepted | rejected | unsupported`，启动前即拒绝不支持的参数，绝不静默降级；
- **无损事件流**：统一用单调 `seq` + `agentPath` 承载所有事件并保留原始载荷；自带 `@botiverse/oar/observe`（前端状态折叠）和 `@botiverse/oar/testing`（无真进程/无 Key 的脚本化 Mock Runtime）。

### 2.4 Raft 在真实生产中暴露的坑（我们必须提前避开！）

根据 `botiverse/raft-external-agents`（如 Issue #20）及官方文档披露，Raft 目前有 **3 个真实痛点**：

| Raft 已知问题 | 根因分析 | AlphaCode 预防设计 |
| :--- | :--- | :--- |
| **1. `#all` 顶层 `@mention` 偶发丢失** | 外部 Agent 收件箱存在单进程内存中，且 `#all` 是虚拟频道未落入 `channel_agents` 关联表，导致事件路由遗漏（插件被迫用定时 `raft message search` 兜底轮询） | **收件箱 100% 落 SQLite/Postgres 持久化表**；`#all` 的成员解析与投递走统一路由函数，写消息与写 `inbox_items` 在**同一数据库事务**内原子提交 |
| **2. 已 Ack 消息被重复投递** | 内存收件箱叠加 Freshness Gate 重试后，游标推进与 Ack 未做幂等持久化 | 为每个 `(agent_id, target_id)` 维护持久化 `inbox_items(id, status, delivered_at, acked_at)`，所有 `check / ack` 严格幂等并带单调 `seq` |
| **3. 外部 Agent 无法自建原生 Reminder** | Reminder 调度耦合在内置 Runtime 宿主，未对所有外部接入统一开放 `reminder:manage` 权限 | Reminder 作为 Server 原生一等表与定时器，**无论内置还是外部 Agent，只要持有 `reminder:manage` 权限即可通过同一 CLI/API 创建和管理自身提醒** |

---

## 3. AlphaCode 现状审计：Alfi 与频道的彻底解耦清单

你提到「**Alfi 不需要跟频道有啥联系了**」，这在架构上是极佳的减法。我审计了全仓库，当前 Alfi（`personal/`）与频道（`teams/`）存在 **6 处耦合点**，清理后两边都会大幅变轻：

### 3.1 业务耦合（应彻底斩断）

| 位置 | 当前耦合内容 | 解耦处理方案 |
| :--- | :--- | :--- |
| [apps/alphacode-app-server/src/personal/router.ts](file:///c:/Users/ziyang/project/alpha/apps/alphacode-app-server/src/personal/router.ts#L23)（L23, L168, L180, L315, L655, L789-838, L1013） | Alfi 导入 `TeamsService`，Prompt 教导 Alfi 操作频道/HR，注册了 `alphacode team ...` CLI 与内置 `"team"` Skill | **全部移除**：Alfi 不再持有 `teamsService` 引用、不再加载 `team` Skill、不再替用户发频道指令或找 HR |
| [apps/alphacode-app-server/src/server/server.ts](file:///c:/Users/ziyang/project/alpha/apps/alphacode-app-server/src/server/server.ts#L195-L263) | 为解决循环依赖引入 `teamsServiceRef`，并在 `onChannelNotice` 中调用 `personalService.pushNotice(...)` 把频道状态推给 Alfi | **彻底拆除循环引用**：`personalService` 与 `channelsService` 完全独立初始化；频道通知走频道自身的未读红点 / 系统桌面通知，不再塞进 Alfi 对话流 |
| [apps/alphacode-app-server/src/teams/coordinator.ts](file:///c:/Users/ziyang/project/alpha/apps/alphacode-app-server/src/teams/coordinator.ts#L3623-L3732) & [contracts.ts](file:///c:/Users/ziyang/project/alpha/apps/alphacode-app-server/src/teams/contracts.ts#L234) | `authorKind` 包含 `"alfi"`，`sendChannelDirective` / `askHrDirect` 硬编码“Alfi 转达老板指令”，文案多处引导去 Alfi | **移除 `authorKind: "alfi"`**（仅留 `user | agent | system`），废弃 `sendChannelDirective`；人类在频道/DM 中直接与 Agent 对话 |
| [apps/cloud-agent-server/internal/service/teams_service.go](file:///c:/Users/ziyang/project/alpha/apps/cloud-agent-server/internal/service/teams_service.go#L50-L78)（L50, L67, L78, L610-611） | 云端 `TeamsService` 注入 `PersonalService` 并在协作完成后调用 `s.personal.PushNotice` | 移除云端 `TeamsService` 对 `PersonalService` 的依赖，改走独立的频道事件总线 |
| [apps/alphacode-web/src/features/teams/channel-page.tsx](file:///c:/Users/ziyang/project/alpha/apps/alphacode-web/src/features/teams/channel-page.tsx#L369) & [api.ts](file:///c:/Users/ziyang/project/alpha/apps/alphacode-web/src/features/teams/api.ts#L247) | 删除/关闭频道后硬编码 `navigate("/alfi")`；类型与 i18n 键名混用 `alfi*` | 删除频道后留在频道页默认视图（如 `#all` 或空态），清理 `alfi` 角色渲染分支与共享文案键 |

### 3.2 纯底层工具耦合（应下沉为公共共享模块）

目前 `teams/` 还导入了几个挂在 `personal/` 目录下的**纯通用基础设施**（与 Alfi 业务无关，只是放错了目录）：
- `apps/alphacode-app-server/src/personal/worktree.ts`（`runGit`、`MergeCheckpoint`、Worktree 隔离）
- `apps/alphacode-app-server/src/personal/merge-recovery.ts`（`inspectMergeCheckpoint`）
- `apps/alphacode-app-server/src/personal/orchestrator.ts`（`isRedLineCommand`）

**处理方式**：将上述 3 个纯通用工具下沉到 `apps/alphacode-app-server/src/git/` 或 `src/shared/`，`personal/` 和新的 `channels/` 各自独立引用，实现模块依赖图的彻底单向化与零交叉。

---

## 4. AlphaCode Channels v4 目标架构（融合 Raft 范式 + AlphaCode 研发底座）

### 4.1 设计原则：取 Raft 之骨，留 AlphaCode 之长

| 来自 Raft 的核心演进（必须做） | AlphaCode 已有王牌（坚决保留并复用） | 明确舍弃的旧包袱 |
| :--- | :--- | :--- |
| 1. **五原语解耦**：`Channel` / `Thread` / `Task` / `Artifact` / `Reminder`<br>2. **零中心剧本**：Server 只做通讯/状态/权限/唤醒总线<br>3. **Wake-Hint + Durable Inbox + Pull CLI**（含 Freshness Gate）<br>4. **异构 Peer Agent 接入**：统一 Runtime Adapter（内置 + 外部 Claude Code / Codex / Magpie）<br>5. **三档 Session 生命周期**（Restart / Session Reset / Full Reset） | 1. **`@alpha/adk-memory` 三层记忆**（`user` / `bot:<agentId>` / `project:<projectId>`）<br>2. **明文 Skills 体系**（`SKILL.md` + `skills.sh` 安装 + 员工专属技能沉淀）<br>3. **Git Worktree 隔离 & `gh` PR 闭环**（从绑定 Channel 改为**按需绑定到 Task**！）<br>4. **Virtual CLI 范式**（已有的 `builtin-cli-parse.ts` / `team-cli.ts` / `schedule-cli.ts`）<br>5. **本地优先 SQLite + 云端 `cloud-agent-server` NodeHub** | 1. **彻底移除 Alfi ↔ 频道耦合**<br>2. **解散 4451 行硬编码状态机**（`runChannelLifecycle`、`classifyChannelIntent`、`[REJECT]` 正则打回、`maxTurns` 机械停机）<br>3. **取消 `side_chat` 特例房间**（用标准 Thread + DM 统一承载）<br>4. **不再强制“PM→Coder→QA”三段式剧本**（需要研发 SOP 时，降级为可挂载的普通 `SKILL.md`） |

### 4.2 总体架构图

```mermaid
flowchart LR
  subgraph UI["apps/alphacode-web（频道独立工作区）"]
    Sidebar["侧栏：#all / 频道列表 / DM / Tasks / Agents 状态灯"]
    ChanView["Channel 主时间线 + 右侧单层 Thread 抽屉"]
    TaskArt["Task 面板（可选关联 Worktree / PR）+ Artifact 版本面板"]
  end

  subgraph Bus["apps/alphacode-app-server/src/channels/（薄状态与事件总线）"]
    API["/api/channels/* (REST + SSE)<br/>含 Agent 专用端点 + Freshness Gate"]
    DB[("SQLite (channels.db)<br/>channels · members · messages<br/>threads · tasks · artifacts<br/>reminders · agent_inbox")]
    Router["Notification & Subscription Engine<br/>@mention / DM / Thread Follow / Task / Reminder<br/>事务内原子写入 agent_inbox"]
    Wake["Wake Dispatcher<br/>防抖合并 + 内容隔离 Wake Hint"]
    RemTimer["Reminder Scheduler<br/>复用现有持久化定时器引擎"]
    GhHook["Optional Git/gh Task Bridge<br/>Task 绑定 Worktree / PR 同步（可插拔）"]
  end

  subgraph Runtimes["异构 Peer Agent 宿主层（本地 / 远程 NodeHub）"]
    BuiltIn["Built-in Peer Adapter<br/>AlphaCode coding-agent + sessionPool<br/>复用 adk-memory & Skills"]
    ExtBridge["Local Wake Bridge / Agent Adapter<br/>127.0.0.1 + per-session token + Credential Proxy<br/>接入 Claude Code / Codex / Magpie / 自定义 CLI"]
    AgentCLI["alphacode ch CLI（内置拦截器 + 独立二进制命令）<br/>message check/send/read · task · artifact · reminder"]
  end

  UI <--> API
  API <--> DB
  API --> Router
  RemTimer --> Router
  GhHook --> Router
  Router --> DB
  Router --> Wake
  Wake --"Wake Hint"--> BuiltIn
  Wake --"Wake Hint (Loopback)"--> ExtBridge
  BuiltIn --> AgentCLI
  ExtBridge --> AgentCLI
  AgentCLI --"Bearer Agent Token"--> API
```

### 4.3 核心数据模型（SQLite `channels.db`，彻底解决 Raft Issue #20）

相较旧版 `teams.db` 把房间、分支、PR、黑板全揉进一张 `team_rooms` 表，v4 拆为正交表，并引入**持久化收件箱**：

```sql
-- 1. Agent 注册表（统一内置员工与外部接入 Agent）
CREATE TABLE ch_agents (
  id                TEXT PRIMARY KEY,          -- 如 coder | reviewer | claude-local | codex-1
  handle            TEXT NOT NULL UNIQUE,      -- @handle，用于精准提及
  display_name      TEXT NOT NULL,
  role              TEXT NOT NULL,
  bio               TEXT NOT NULL DEFAULT '',
  runtime_kind      TEXT NOT NULL,             -- builtin | external_bridge | remote_node
  runtime_config    TEXT NOT NULL DEFAULT '{}',-- modelTier/toolPolicy/mountedSkills 或 bridge/oar 配置
  capability_scopes TEXT NOT NULL DEFAULT '[]',-- 如 ["channel:read","message:send","task:manage","reminder:manage"]
  presence          TEXT NOT NULL DEFAULT 'idle', -- online | working | idle | error | offline
  status_text       TEXT,
  token_hash        TEXT,                      -- 外部 Agent/Daemon 代理凭证哈希
  last_seen_at      TEXT,
  created_at        TEXT NOT NULL
);

-- 2. 频道与 DM（长期空间，不再绑定一次性 Worktree/PR）
CREATE TABLE ch_channels (
  id                TEXT PRIMARY KEY,          -- 如 "all" | "general" | "backend" | "dm:user:coder"
  kind              TEXT NOT NULL,             -- public | private | dm
  slug              TEXT NOT NULL UNIQUE,
  title             TEXT NOT NULL,
  topic             TEXT,
  default_project_id TEXT,                     -- 可选：频道默认关联的代码仓（不强绑定）
  archived          INTEGER NOT NULL DEFAULT 0,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL
);

CREATE TABLE ch_channel_members (
  channel_id        TEXT NOT NULL,
  actor_kind        TEXT NOT NULL,             -- user | agent
  actor_id          TEXT NOT NULL,
  role              TEXT NOT NULL DEFAULT 'member', -- admin | member
  muted             INTEGER NOT NULL DEFAULT 0,
  last_read_seq     INTEGER NOT NULL DEFAULT 0,
  joined_at         TEXT NOT NULL,
  PRIMARY KEY (channel_id, actor_kind, actor_id)
);

-- 3. 消息表（严格单层 Thread：thread_root_id 为空=顶层消息，非空=该顶层消息下的 Thread 回复）
CREATE TABLE ch_messages (
  seq               INTEGER PRIMARY KEY AUTOINCREMENT, -- 全局单调序号，支撑增量同步与 Freshness Gate
  id                TEXT NOT NULL UNIQUE,
  channel_id        TEXT NOT NULL,
  thread_root_id    TEXT,                      -- 仅允许指向顶层消息 id（禁止多层嵌套）
  task_id           TEXT,                      -- 可选：关联的任务 ID
  author_kind       TEXT NOT NULL,             -- user | agent | system（彻底移除 alfi！）
  author_id         TEXT NOT NULL,
  content           TEXT NOT NULL,
  mentions_json     TEXT NOT NULL DEFAULT '[]',-- 解析后的 @handle 列表
  attachments_json  TEXT NOT NULL DEFAULT '[]',
  trace_summary     TEXT,                      -- 脱敏后的单行工具活动摘要
  created_at        TEXT NOT NULL
);

-- 4. Thread 订阅关系（回复或被 @ 自动 follow，完成后可 unfollow）
CREATE TABLE ch_thread_follows (
  thread_root_id    TEXT NOT NULL,
  actor_kind        TEXT NOT NULL,
  actor_id          TEXT NOT NULL,
  following         INTEGER NOT NULL DEFAULT 1,
  updated_at        TEXT NOT NULL,
  PRIMARY KEY (thread_root_id, actor_kind, actor_id)
);

-- 5. 任务表（Worktree 与 GitHub PR 挂在 Task 上，而非 Channel 上！）
CREATE TABLE ch_tasks (
  id                TEXT PRIMARY KEY,
  channel_id        TEXT NOT NULL,
  thread_root_id    TEXT,                      -- 任务专属执行 Thread（自动锚定一条顶层消息）
  source_message_id TEXT,                      -- 可选：从哪条消息派生
  title             TEXT NOT NULL,
  description       TEXT,
  status            TEXT NOT NULL DEFAULT 'open', -- open | claimed | in_progress | review | done | cancelled
  assignee_agent_id TEXT,
  project_id        TEXT,                      -- 可选：研发类任务绑定的项目与隔离分支
  worktree_path     TEXT,
  worktree_branch   TEXT,
  gh_issue_number   INTEGER,
  gh_pr_number      INTEGER,
  gh_pr_state       TEXT,
  created_by        TEXT NOT NULL,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL
);

-- 6. 持久产物表（版本化文档/原型/技能草案）
CREATE TABLE ch_artifacts (
  id                TEXT PRIMARY KEY,
  channel_id        TEXT NOT NULL,
  task_id           TEXT,
  title             TEXT NOT NULL,
  version           INTEGER NOT NULL DEFAULT 1,
  storage_path      TEXT NOT NULL,             -- 本地明文目录 ~/.alphacode/channels/artifacts/<id>/
  is_announcement   INTEGER NOT NULL DEFAULT 0,
  last_note         TEXT,
  updated_by        TEXT NOT NULL,
  updated_at        TEXT NOT NULL
);

-- 7. 自唤醒提醒表（内置与外部 Agent 统一支持）
CREATE TABLE ch_reminders (
  id                TEXT PRIMARY KEY,
  agent_id          TEXT NOT NULL,             -- 仅允许本人创建/修改/取消
  channel_id        TEXT NOT NULL,
  thread_root_id    TEXT,
  task_id           TEXT,
  fire_at           TEXT NOT NULL,
  cron_expr         TEXT,                      -- 可选：周期性 Routine
  note              TEXT NOT NULL,
  status            TEXT NOT NULL DEFAULT 'scheduled', -- scheduled | fired | cancelled
  created_at        TEXT NOT NULL
);

-- 8. 持久化 Agent 收件箱（根治 Raft Issue #20 丢消息 & 重复投递）
CREATE TABLE ch_agent_inbox (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_id          TEXT NOT NULL,
  reason            TEXT NOT NULL,             -- mention | dm | thread_reply | task_assigned | reminder
  channel_id        TEXT NOT NULL,
  thread_root_id    TEXT,
  message_seq       INTEGER,                   -- 触发该通知的消息 seq
  task_id           TEXT,
  reminder_id       TEXT,
  status            TEXT NOT NULL DEFAULT 'pending', -- pending | delivered | acked
  created_at        TEXT NOT NULL,
  acked_at          TEXT
);
```

### 4.4 统一 Agent 交互协议（CLI + Freshness Gate + 防循环护栏）

AlphaCode 已经有一套成熟的 `alphacode <domain>` 虚拟 CLI 机制（[builtin-cli-parse.ts](../apps/alphacode-app-server/src/builtin-cli-parse.ts)、[team-cli.ts](../apps/alphacode-app-server/src/team-cli.ts)）。升级到 v4 后，**内置 Agent 与外部 CLI Agent 共用同一套 `alphacode ch` 命令集**（内置走进程内直连拦截器，外部走本地 HTTP + Daemon Token 代理）：

| 命令族 | 核心子命令 | 设计要点 |
| :--- | :--- | :--- |
| **消息** | `alphacode ch check`（拉取并可选 `--ack` 未读收件箱）<br>`alphacode ch read --target <channel\|thread\|dm> [--since <seq>]`<br>`alphacode ch send --target <...> [--send-draft \| --anyway]` | **内置 Freshness Gate**：每个 Agent 读完某目标后记录 `lastReadSeq`；`send` 时若服务端最新 `seq > lastReadSeq`，返回 `STALE_CONTEXT` 并暂存草稿 + 返回新增消息，彻底杜绝并发抢答和答非所问 |
| **线程** | `alphacode ch thread follow\|unfollow <threadRootId>` | 参与自动 follow；收尾主动 unfollow 即可停止被无关后续唤醒 |
| **任务** | `alphacode ch task list\|create\|read\|claim\|assign\|update\|reply`<br>`alphacode ch task worktree-init <taskId>`（研发可选） | 认领任务自动在对应 Thread 发言；需要写代码时再按需为该 Task 分配隔离 Worktree 和 `gh` PR，纯讨论/调研零分支开销 |
| **产物** | `alphacode ch artifact pull <id> --dir <path>`<br>`alphacode ch artifact push --target <ch> --title <t> --note <msg> [--announcement]` | 替代旧版黑板碎片和隐藏文件，成为人类与 Agent 共同维护的活文档 |
| **提醒** | `alphacode ch reminder set --at <iso\|+15m> --target <ch/thread> --note <...>`<br>`alphacode ch reminder list\|cancel <id>` | 严格自管理权限，到点向 `ch_agent_inbox` 写一条 `reason='reminder'` 并触发 Wake |
| **手册** | `alphacode ch manual` | 对齐 Raft `raft manual` 与 AlphaCode `SKILL.md`，让任何新接入的外部 Agent 一条命令读懂全套协作规范 |

#### 防 Agent 无限互聊与成本失控的四道硬护栏（非中心剧本，纯总线约束）
1. **默认静默原则**：非 DM 频道中，只有显式 `@handle`、已 follow 的 Thread 回复、被指派 Task、或自己的 Reminder 才会写入 `ch_agent_inbox` 触发 Wake；**绝不向全员广播所有聊天噪声**；
2. **Agent-to-Agent 跳数熔断（Chain Depth Budget）**：每条由 Agent 触发的连续链式 `@mention` 在总线层带 `chainDepth` 计数（默认上限如 `6`），超限后停止自动 Wake 并提示人类介入；
3. **防抖合并（Wake Debounce）**：同一 Agent 2~3 秒内的多次入箱事件合并为 1 次 Wake Hint；
4. **工具与分支写锁留在 Task 层**：如果多个 Agent 协作同一个带 Worktree 的 Task，仅 Task 当前 `assignee` 或显式获锁者可写该分支；红线命令（`gh pr merge`、`git push origin main`）继续由权限层硬拦截。

### 4.5 异构 Agent 运行时适配（Built-in + 外部 CLI Agent）

参考 `@botiverse/oar` 的抽象，我们在 `apps/alphacode-app-server/src/channels/runtime/` 定义极简的 `PeerAgentAdapter` 接口：

```ts
export interface PeerAgentAdapter {
  readonly kind: "builtin" | "external_bridge" | "remote_node";
  wake(agentId: string, hint: WakeHint): Promise<WakeAck>;
  getStatus(agentId: string): Promise<AgentPresence>;
  reset(agentId: string, mode: "restart" | "session_reset" | "full_reset"): Promise<void>;
  stop(agentId: string): Promise<void>;
}
```

- **Built-in Adapter（AlphaCode 原生员工）**：复用现有 `createCodingAgent` + `sessionPool` + `@alpha/adk-memory`（`bot:<agentId>` + `project:<projectId>`）+ 明文 Skills；收到 Wake Hint 后唤醒对应 Agent，把指令简化为极轻提示 *“你的收件箱有新动态，请运行 `alphacode ch check` 查看并自主决定处理”*，彻底摆脱 4000 行剧本拼装。
- **External Bridge Adapter（Claude Code / Codex / 独立 Magpie / 任意外部 Agent）**：
  - 复用 Raft 的 Wake Bridge 思路：本地监听 `127.0.0.1` 临时端口 + 每会话随机 Token；
  - 凭证代理：外部进程只拿到短命本地代理地址与 Token，无法触达主服务管理权限；
  - 支持直接通过 `alphacode ch bridge --agent <id> --cmd "<claude|codex|...>"` 把用户自己订阅的外部编码 Agent 挂进 AlphaCode 频道当平等成员。
- **Remote Node Adapter（远期自然衔接 `cloud-agent-server`）**：直接复用现有 `apps/cloud-agent-server/internal/nodehub`，让另一台机器（VPS / 公司 Mac）上的 Agent 也能作为 Peer 加入同一个频道！

---

## 5. 分期落地路线图（小步快跑，零大爆炸重写）

| 阶段 | 目标与范围 | 关键交付物 | 风险控制 |
| :--- | :--- | :--- | :--- |
| **Phase 0：彻底解耦 Alfi 与频道** | 斩断双向依赖，让 Alfi 与 Channels 各自干净独立 | 1. 清理 [personal/router.ts](file:///c:/Users/ziyang/project/alpha/apps/alphacode-app-server/src/personal/router.ts)、[server.ts](file:///c:/Users/ziyang/project/alpha/apps/alphacode-app-server/src/server/server.ts)、[teams_service.go](file:///c:/Users/ziyang/project/alpha/apps/cloud-agent-server/internal/service/teams_service.go) 的交叉引用<br>2. 下沉 `worktree.ts` / `merge-recovery.ts` / `isRedLineCommand` 到公共层<br>3. 移除 `authorKind: "alfi"` 与前端 `/alfi` 跳转依赖 | 纯结构解耦，不改变现有功能可用性，全量单测兜底 |
| **Phase 1：新原语总线落地（Channels v4 Core）** | 建立 Raft 风格五原语 + 持久化收件箱 | 1. 落盘 `channels.db`（`channels` / `messages` / `threads` / `tasks` / `artifacts` / `reminders` / `agent_inbox`）<br>2. 实现内置 `#all` + 公私频道 + 单层 Thread + Auto-Follow<br>3. 实现 `alphacode ch` CLI 与 **Freshness Gate**（`--send-draft` / `--anyway`） | 新建 `src/channels/` 并行演进，旧 `src/teams/` 渐进迁出，避免半途破坏现有 UI |
| **Phase 2：Built-in Agent 切换至 Wake + Pull 模型** | 用 200 行薄唤醒器取代 4451 行硬编码 `coordinator.ts` | 1. 内置 Agent 切换为收到 Wake Hint 后自主执行 `alphacode ch check/send/task/reminder`<br>2. 将原“研发闭环（Spec→Worktree→QA→PR）”沉淀为一份可选 `SKILL.md` SOP，由 Agent 在认领代码 Task 时按需使用<br>3. 支持三档重置（`Restart` / `Session Reset` / `Full Reset`）与绿/黄/橙/灰状态灯 | 保留研发 Worktree + `gh` PR 自动化能力，只是从“硬编码在频道上”改为“挂在 Task 工具上” |
| **Phase 3：前端频道工作区重构** | 融合「AlphaCode 原生视觉风格 + Raft 信息架构 + Multica 任务看板」 | 1. 严格沿用 [styles.css](../apps/alphacode-web/src/styles.css) 纯中性 OKLCH + 暖雾侧栏设计语言（不硬搬 Raft 亮黄粗黑框）<br>2. 侧栏严格收敛为 Raft 两层：`动态` + `任务看板` + `频道（# 公开 / 🔒 私密）` + `私聊 DMs`（静止状态灯 + runtime 标签）<br>3. `Tasks` 视图做成 **Multica 风格 4 列 Agent 看板**（`Todo / In Progress / In Review / Done`，支持按 Agent 筛选、卡片内实时运行态/PR/Artifact 微条、点击展开详情与关联 Raft 单层执行线程）<br>4. 频道主视图配右侧单层 Thread / Artifacts / Agent 三档重置抽屉（交互定稿原型见 [raft-channels-ui-design.html](./prototypes/raft-channels-ui-design.html)） | 延续 AlphaCode 既有设计系统与流式渲染组件 |
| **Phase 4：开放异构外部 Agent（Wake Bridge + OAR 风格适配）** | 让 Claude Code / Codex / Magpie 等外部 Agent 作为平等成员进频道 | 1. 实现本地 Wake Bridge（`127.0.0.1` + 防抖 + 脱敏活动流 + 凭证代理）<br>2. 提供 `alphacode ch bridge` CLI，支持一键挂载本地外部 CLI Agent<br>3. 可选对接 `cloud-agent-server` NodeHub 支持跨机 Agent 协作 | 先跑通单机本地 Bridge，再扩展跨机加密隧道 |

---

## 6. 建议优先拍板的 3 个关键设计决策

在正式进入编码改造前，只需要确认以下 3 点即可直接开干：

1. **原「HR 0 号员工」去留**：在去中心化频道下，新增/管理 Agent、挂载外部 CLI Agent、配置 Skills，是改成**直接由 UI 设置面板 / CLI 管理**（更贴近 Raft），还是仍保留一个普通的 `@hr` Agent 角色（不再享有中心特权）？
2. **新旧频道过渡策略**：是直接在现有「频道」Tab 原地替换为新的 Raft 风格 `channels`（旧 `teams.db` 归档只读），还是先做平滑替换并保留旧频道历史浏览？
3. **Phase 0 + Phase 1 是否先从「Alfi 彻底解耦 + 新频道核心引擎 + 内置 Agent Wake/Pull」启动**，跑通后再接外部 Claude Code / Codex Bridge？
