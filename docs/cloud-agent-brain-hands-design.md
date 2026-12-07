# Alpha Cloud Agent 技术设计方案（形态 2 · 方案 ②：Go 控制面/NodeHub + 共享 Bun `@alpha/adk` Brain + 统一 Go `handsd`）

> **状态**：架构已锁定（方案 ②） · **更新日期**：2026-12-06
> **代码基线**：[apps/cloud-agent-server](../apps/cloud-agent-server/README.md) · [packages/coding-agent](../packages/coding-agent/src/create-coding-agent.ts) · [packages/adk](../packages/adk/README.md)
> **核心原则**：**0 重写 Agent Loop**、**真实凭证 0 入箱/0 下发本机**、**一套 10 MB Go 守护进程 `handsd` 通吃「用户本地电脑」与「云端 Sandbox 容器」**。

---

## 一、锁定架构与职责边界

采用与 Anthropic Managed Agents 一致的 **多语言微服务分工 + Brain & Hands 三层解耦**，全部云端组件在单台 2C4G 小 VPS 上通过 `docker compose`（或同机 `127.0.0.1`）极轻部署：

| 组件 | 技术栈与位置 | 职责（只做最擅长的事） | 状态属性 |
| --- | --- | --- | --- |
| **1. Cloud Control Plane & NodeHub** | **Go** (`apps/cloud-agent-server/cmd/server`) | 公网 HTTP/SSE 网关、JWT/API Key 鉴权、多租户隔离、设备配对与吊销、**WSS 反向隧道中心 `NodeHub`**、**`HandsGateway` 内部代理**、PostgreSQL/SQLite 唯一真相源（Session / Message / RunEvent / Approval / Usage）、限流计费 | 持久化状态唯一拥有者（单 DB，无双写分裂） |
| **2. Shared Cloud Brain** | **TypeScript / Bun** (`apps/cloud-brain`) | **100% 复用仓库现有 `@alpha/adk`、`@alpha/provider`、`@alpha/coding-agent`、`@alpha/adk-context`、`@alpha/adk-memory`**；负责 LLM 流式调用、Agent Loop、Context 压缩、`steer()` 引导；通过 `RemoteHandsBackend` 把工具执行发往 Go `HandsGateway` | **无状态运行进程**（全站共享 1 个进程，~80 MB 内存；挂了重启即恢） |
| **3. Unified Hands Daemon (`handsd`)** | **Go 静态单文件** (`apps/cloud-agent-server/cmd/handsd`) | 装在**用户电脑**（Win/macOS/Linux）或打进**云端 Docker/gVisor 镜像**；主动出站 WSS 反向连入 `NodeHub`；仅暴露 6 个受限原子能力（目录白名单 + 进程树强杀 + 输出截断），**0 模型凭证、0 Agent Loop** | 极轻无依赖（~10 MB 体积、空闲内存 ~10 MB），随时可断开/替换 |

### 为什么这套分工最干净？
1. **0 重写 Agent Loop**：本地 AlphaCode 与云端完全复用同一套 `@alpha/adk` 内核、重试退避、Context 预算压缩、Memory 和 `steer()`，以后迭代功能只需改一处。
2. **单数据库真相源，杜绝双写分裂**：只有 Go `cmd/server` 读写 PostgreSQL/SQLite；Bun `cloud-brain` 本身无数据库依赖，每次 Run 由 Go 传入上下文快照，Bun 将 ADK 事件流回传给 Go 落库并广播 SSE。
3. **本机零环境依赖、云端零重算力成本**：用户电脑只需下载一个 10 MB 的 `handsd` 单文件，不用装 Bun/Node；云端 1 台 2C4G 小 VPS（Go ~30 MB + 1 个共享 Bun Brain ~80 MB）即可承载数百并发会话。
4. **本地与云端 Sandbox 同一套抽象**：同一个 `cmd/handsd` 装在用户笔记本上是「本地节点」，放进云端 Docker/gVisor 容器里就是「云端沙箱节点」——对 Go `NodeHub` 和 Bun Brain 完全透明。

---

## 二、总体架构图与调用时序

### 2.1 系统拓扑

```mermaid
flowchart TB
    subgraph Clients["多端客户端（公网访问）"]
        Web["Web / AlphaCode Web"]
        Mobile["AlphaGo 移动端"]
        CLI["远程 CLI / API"]
    end

    subgraph VPS["云端控制面（1 台 2C4G 小 VPS · docker compose 同机 127.0.0.1 通信）"]
        subgraph GoServer["apps/cloud-agent-server · cmd/server (Go, ~30MB)"]
            API["Gin 公网网关<br/>Auth(JWT/APIKey) · RateLimit · SSE(Last-Event-ID)"]
            State["Session / Run / Approval / Usage 服务"]
            Hub["NodeHub (WSS 反向隧道中心)<br/>设备配对 · 心跳 · 在线表 · RPC 多路复用"]
            HGW["HandsGateway (内部 HTTP/SSE API)"]
            Bus["EventBus (内存 PubSub / 可换 Redis)"]
            DB[("PostgreSQL / SQLite<br/>唯一真相源")]
        end

        subgraph BunBrain["apps/cloud-brain (共享 Bun 进程, ~80MB, 无状态)"]
            ADK["@alpha/adk + @alpha/provider<br/>@alpha/adk-context + @alpha/adk-memory<br/>真实 LLM API Key 托管在这里"]
            CA["@alpha/coding-agent<br/>注入 RemoteHandsBackend"]
        end
    end

    subgraph Nodes["执行节点层（同一套 Go cmd/handsd 单文件，~10MB，主动反向连出）"]
        LocalPC["用户本地电脑 (Win/macOS/Linux)<br/>handsd 守护进程<br/>• Workspace 白名单目录<br/>• 本机 Git / Shell / 工具链"]
        HomeSrv["自有闲置机器 / 内网机<br/>handsd 守护进程"]
        CloudBox["（Phase 2）云端 Docker + gVisor<br/>镜像内运行同一个 handsd"]
    end

    Clients -->|"HTTPS + SSE"| API
    API <--> State
    API <--> Bus
    State <--> DB
    State -->|"POST /internal/runs (127.0.0.1)<br/>传历史上下文 + 接收事件流"| ADK
    ADK --> CA
    CA -->|"POST /internal/hands/rpc (127.0.0.1)<br/>6 个原子工具调用"| HGW
    HGW <--> Hub
    Hub <--> DB

    LocalPC -->|"主动出站 WSS 反向长连接<br/>(Device Token 鉴权)"| Hub
    HomeSrv -->|"主动出站 WSS"| Hub
    CloudBox -.->|"主动出站 WSS (Ephemeral Token)"| Hub
```

### 2.2 一轮完整请求的执行时序

```mermaid
sequenceDiagram
    actor User as 用户 (Web / 手机)
    participant Go as Go Server (网关/DB/NodeHub)
    participant Brain as Bun Cloud Brain (@alpha/adk)
    participant Hands as 本地 handsd (用户电脑)

    User->>Go: POST /api/v1/sessions/:id/runs (含 request_id)
    Go->>Go: 鉴权 + 幂等校验 + 创建 Run(running) + 落盘 user message
    Go-->>User: 202 Accepted { run_id }
    User->>Go: GET /api/v1/runs/:id/events (SSE)

    Go->>Brain: POST /internal/runs (run_id, agent_cfg, messages, workspace_ref)
    Note over Brain: @alpha/adk 装配上下文，直接调 LLM Stream
    Brain-->>Go: Event Stream: model.delta
    Go->>Go: 写入 run_events + 广播 EventBus
    Go-->>User: SSE: model.delta (纯聊天时 0 触达用户电脑)

    Note over Brain: 模型调用 run_command("bun test")<br/>触发 CodingControls.approve 钩子
    Brain-->>Go: Event: approval.required { call_id, preview, digest }
    Go->>Go: 写 tool_approvals(pending) + Run(awaiting_approval)
    Go-->>User: SSE: approval.required

    User->>Go: POST /api/v1/runs/:id/approvals/:call_id { allow: true }
    Go->>Go: CAS 写 approved + Run(running)
    Go->>Brain: POST /internal/runs/:id/approvals/:call_id { allow: true }

    Note over Brain: CodingAgent 调用 RemoteHandsBackend.runCommand()
    Brain->>Go: POST /internal/hands/exec (node_id, workspace_id, cmd)
    Go->>Hands: WSS Frame: rpc.request (exec.run)
    loop 实时流式输出
        Hands-->>Go: WSS Frame: rpc.stream (stdout/stderr)
        Go-->>Brain: 转发流分片 (触发 onEvent: command.output)
        Brain-->>Go: Event: tool.output
        Go-->>User: SSE: tool.output
    end
    Hands-->>Go: WSS Frame: rpc.response { exit_code, stdout, stderr, truncated }
    Go-->>Brain: 返回 CommandOutcome

    Note over Brain: @alpha/adk 将 tool_result 喂回下一轮 LLM
    Brain-->>Go: Event: tool.completed → model.delta → run.completed (含 messages & usage)
    Go->>Go: 持久化新增 messages + usage + Run(completed)
    Go-->>User: SSE: run.completed
```

---

## 三、核心改造点：让 `@alpha/coding-agent` 原生支持远程 Hands

经核对仓库源码，[packages/coding-agent/src/context.ts](../packages/coding-agent/src/context.ts) 与 [packages/coding-agent/src/tools/index.ts](../packages/coding-agent/src/tools/index.ts) 的抽象已经非常干净，只需引入**一个极薄的 `HandsBackend` 接口**即可让同一套 Coding Agent 无缝支持本地与云端：

### 3.1 `HandsBackend` 接口（放在 `packages/coding-agent/src/hands.ts`）

```ts
export interface HandsBackend {
  readFile(path: string, options?: { signal?: AbortSignal; maxBytes?: number }): Promise<FileSnapshot | undefined>;
  writeFile(write: FileWrite, signal?: AbortSignal): Promise<FileWriteOutcome>;
  listFiles(input: { path?: string; maxEntries?: number }, signal?: AbortSignal): Promise<ListFilesOutcome>;
  search(input: SearchInput, signal?: AbortSignal): Promise<SearchOutcome>;
  runCommand(
    input: CommandInput,
    options: {
      signal?: AbortSignal;
      timeoutMs: number | null;
      onOutput?: (channel: 'stdout' | 'stderr', text: string) => void;
    },
  ): Promise<CommandOutcome>;
}
```

### 3.2 注入方式（对现有本地代码 100% 兼容）
- 在 `CodingContextOptions` / `CodingContext`（[contracts.ts](../packages/coding-agent/src/contracts.ts)）增加可选字段 `readonly hands?: HandsBackend`；
- **本地 AlphaCode / 现有全部单测**：不传 `hands` 时，默认自动创建 `createLocalHandsBackend(cwd, shell, fileAccess)`，内部直接调用现有的 [files.ts](../packages/coding-agent/src/files.ts)、[search.ts](../packages/coding-agent/src/search.ts) 和 [process/run-command.ts](../packages/coding-agent/src/process/run-command.ts)，**零行为变化**；
- **云端 `apps/cloud-brain`**：调用 `createCodingAgent({ ..., hands: createRemoteHandsBackend({ gatewayUrl, internalToken, nodeId, workspaceId }) })`，6 个工具（`read_file`、`list_files`、`search`、`edit_file`、`create_file`、`run_command`）自动经 Go `HandsGateway` 路由到远程 `handsd`；
- **审批与流式输出无缝衔接**：直接复用 `CodingControls.approve`（挂起等待 Go 发回审批决议）和 `CodingControls.onEvent`（将 `command.output` / `file.changed` 实时推送给 Go）。

---

## 四、两条内部接口契约

### 4.1 契约 A：Go `cmd/server` ↔ Bun `apps/cloud-brain`（本机 `127.0.0.1` HTTP + NDJSON/SSE）

均携带静态内部鉴权头 `X-Internal-Token`（由环境变量注入，仅监听 `127.0.0.1` 不对外暴露）：

| 方向 | 接口 | 用途 |
| --- | --- | --- |
| Go → Bun | `POST /internal/runs` | 启动一次 Run。传入 `{ runId, sessionId, agentConfig, historyMessages, userInput, workspaceRef?, permissionMode, handsGatewayUrl }`；**响应直接为 NDJSON / SSE 事件流**（`model.delta`、`approval.required`、`tool.started`、`tool.output`、`tool.completed`、`messages.append`、`run.completed`、`run.failed`） |
| Go → Bun | `POST /internal/runs/:runId/approvals/:callId` | 解除挂起中的 `CodingControls.approve` Promise：`{ allow: true \| false }` |
| Go → Bun | `POST /internal/runs/:runId/cancel` | 触发对应 Run 的 `AbortController.abort()`（同时中止 LLM 流和进行中的 Hands RPC） |
| Go → Bun | `POST /internal/runs/:runId/steer` | （Phase 2）直接调用 `@alpha/adk` 的 `agent.steer(input)` 实现运行中插话引导 |
| Go → Bun | `GET /internal/healthz` | Go 启动与运行期健康检查 |
| Bun → Go | `POST /internal/hands/rpc` | 同步原子工具调用（`fs.read` / `fs.write` / `fs.edit` / `fs.list` / `fs.search`），请求体带 `{ node_id, workspace_id, method, params }` |
| Bun → Go | `POST /internal/hands/exec` | 流式命令执行（`exec.run`），响应为 NDJSON 流（`chunk` 分片 + 最终 `result`）；当 Bun 侧断连/Abort 时，Go 自动向 `handsd` 下发 `rpc.cancel` |

> **为什么 Go → Bun 用“单次长连接流式响应”？**
> `POST /internal/runs` 的 HTTP 响应流天然承载整轮 Run 的事件推送：Bun 不需要维护对 Go 的反向回调地址，也不需要接数据库；Go 一边读流、一边持久化 `run_events` 与 `messages` 并广播给前端 SSE；一旦 Bun 意外重启，流断开 Go 立即感知并将 Run 标记为 `failed (BRAIN_DISCONNECTED)`，状态机极其干净。

### 4.2 契约 B：Go `NodeHub` ↔ Go `handsd`（公网 WSS 反向隧道，`pkg/handsproto`）

- **连接地址**：`GET wss://<cloud-host>/api/v1/nodes/connect`（`Authorization: Bearer <device_token>`）
- **保活与重连**：`handsd` 每 15s 发 `ping`（带 CPU/内存/活跃命令数）；Go 45s 超时摘除节点；断线后 `handsd` 按 `1s → 2s → 4s → ... → 30s` 指数退避重连。
- **帧信封（JSON over WebSocket）**：

```go
type FrameType string

const (
    FrameHello       FrameType = "hello"        // handsd -> server: 握手、OS/Arch、本地授权的工作区列表
    FrameHelloAck    FrameType = "hello_ack"    // server -> handsd: 确认上线与心跳参数
    FramePing        FrameType = "ping"         // handsd -> server: 心跳 + 轻量资源遥测
    FramePong        FrameType = "pong"         // server -> handsd
    FrameRPCRequest  FrameType = "rpc.request"  // server -> handsd: 下发工具调用
    FrameRPCStream   FrameType = "rpc.stream"   // handsd -> server: 命令 stdout/stderr 流式分片
    FrameRPCResponse FrameType = "rpc.response" // handsd -> server: 最终执行结果或错误
    FrameRPCCancel   FrameType = "rpc.cancel"   // server -> handsd: 取消请求 / 强杀进程树
)

type Frame struct {
    Type        FrameType       `json:"type"`
    ReqID       string          `json:"req_id,omitempty"`
    Seq         int64           `json:"seq,omitempty"`
    WorkspaceID string          `json:"workspace_id,omitempty"`
    Method      string          `json:"method,omitempty"`
    Payload     json.RawMessage `json:"payload,omitempty"`
}
```

- **`handsd` 暴露的 6 个原子方法**（全部只认 `workspace_id` + 相对路径，绝不接受任意宿主机绝对路径）：

| Method | 核心入参 | 核心出参 | 节点侧安全与防护 |
| --- | --- | --- | --- |
| `fs.read` | `path`, `offset_line?`, `limit_lines?` | `content`, `revision`(SHA-256), `size`, `truncated` | 最大 1 MiB；严禁 `..` 与符号链接跨出目录 |
| `fs.write` | `path`, `content`, `expected_revision`(`null` 仅新建) | `status`(`applied`\|`rejected`), `revision`, `code?` | 校验 `expected_revision` CAS + 同目录临时文件原子 `rename`；`read_only` 拒绝 |
| `fs.edit` | `path`, `old_text`, `new_text`, `expected_revision` | `status`, `revision`, `diff_preview` | 精确匹配替换，拒绝模糊改写 |
| `fs.list` | `path?`, `max_entries?`(上限 1000) | `entries`, `truncated` | 优先调 `rg --files`（尊重 `.gitignore`），降级 Go 遍历 |
| `fs.search` | `query`, `path?`, `is_regex?`, `max_matches?`(上限 200) | `matches`, `truncated` | 优先调 `rg --json`，单行截断 512 bytes |
| `exec.run` | `command`, `cwd?`, `timeout_ms?`(默认 60s，上限 10m) | 流式推 `rpc.stream`；结束返回 `exit_code`, `stdout`, `stderr`, `truncated`, `output_incomplete` | Linux/macOS `Setpgid: true`、Windows **Job Object** 进程树隔离；单通道上限 2 MiB 防爆；白名单精简环境变量 |
| `rpc.cancel` | `req_id` | 触发 `exec.run` 终止并返回 `CANCELLED` | 强杀整棵进程树（`-pgid` SIGTERM → 2s SIGKILL / `TerminateJobObject`） |

---

## 五、安全模型：设备配对、四层防线与本机主权

### 5.1 设备配对流（RFC 8628 Device Flow 风格）
1. 用户在本机运行：
   ```bash
   handsd init --workspace alpha=C:\Users\me\project\alpha
   handsd pair --server https://cloud.alpha.dev
   ```
2. `handsd` 调 `POST /api/v1/nodes/pair/start` → 云端返回 `device_code`、8 位 `user_code`（如 `K7M2-9PXQ`，10 分钟过期）和 `verify_url`。
3. 用户在已登录浏览器打开 `verify_url`，核对主机名与授权工作区列表后点击**确认绑定**（`POST /api/v1/nodes/pair/approve`）。
4. `handsd` 轮询 `POST /api/v1/nodes/pair/poll` 拿到 `node_id` 与一次性下发的 `device_token`（本机 `0600` 落盘，**云端只存 `SHA-256(device_token)`**）。
5. **随时一键吊销**：网页/手机点击移除设备，云端立即作废 `token_hash` 并断开 WSS。

### 5.2 四层纵深防御
1. **目录沙盒锁（Workspace Jail）**：`handsd` 仅开放本地配置文件中显式登记的工作区；路径规范化采用 `EvalSymlinks` + 前缀 containment 校验，硬拦截 `.ssh/`、`.aws/`、`.gnupg/` 等敏感路径。
2. **云端审批门禁（复用 Coding Agent 策略引擎）**：每个 Workspace 支持 `ask`（默认，写与命令均需审批）/ `auto`（读写自动，命令需审批）/ `full`（全放行，仅推荐用于隔离容器）。审批绑定参数与目标文件的 **SHA-256 `digest`**，CAS 一次性生效。
3. **本机物理急停主权**：`handsd` 终端实时打印云端下发的操作日志；用户随时 `Ctrl+C` 或 `handsd pause` 立即强杀正在运行的子进程并拒收后续远程调用。
4. **凭证与断线语义安全**：
   - 真实 LLM API Key 仅存放在云端 `apps/cloud-brain` 环境变量中，**永不进入 `handsd`**；
   - 若执行 `exec.run` 期间隧道断开，Go 向 Brain 返回明确错误码，Brain 将工具结果标记为 `outcome_unknown`，**绝不盲目重放带副作用命令**。

---

## 六、数据库 Schema 与对外 API 契约（Go 唯一拥有）

在现有 [internal/model/agent.go](../apps/cloud-agent-server/internal/model/agent.go) 基础上，使用 **`goose`** 管理版本化 SQL 迁移（同时兼容 SQLite 与 PostgreSQL，所有查询强制带 `owner_id`）：

```text
users ──┬── api_keys
        ├── nodes ──── workspaces
        ├── agents
        └── sessions ──┬── runs ──┬── tool_approvals
                       │          └── run_events (自增 id = SSE Last-Event-ID)
                       └── messages
```

### 核心表摘要
- `users` / `api_keys`：账号与 Hash 化 API Key。
- `nodes`：`id`, `owner_id`, `name`, `kind`(`local`\|`cloud_sandbox`), `os`, `arch`, `version`, `token_hash`, `status`(`online`\|`offline`\|`paused`\|`revoked`), `capabilities_json`, `last_seen_at`。
- `node_pairings`：`device_code_hash`, `user_code`, `hostname`, `os`, `arch`, `workspaces_json`, `status`, `approved_user_id`, `expires_at`。
- `workspaces`：`id`, `owner_id`, `node_id`, `alias`, `remote_id`, `read_only`, `permission_mode`(`ask`\|`auto`\|`full`)。
- `agents`：沿用现有表 + `owner_id`, `max_steps`, `tool_policy_json`。
- `sessions`：`id`, `owner_id`, `agent_id`, `workspace_id`（**可空**，`NULL` 表示纯云端对话，0 节点依赖）, `title`, `status`, `updated_at`。
- `runs`：`id`, `session_id`, `owner_id`, `request_id`（同会话唯一，实现幂等）, `status`(`queued`\|`running`\|`awaiting_approval`\|`waiting_node`\|`completed`\|`cancelled`\|`failed`), `step_count`, `input_tokens`, `output_tokens`, `error_code`, `started_at`, `finished_at`。
- `messages`：`id`, `session_id`, `run_id`, `seq`, `role`(`user`\|`assistant`\|`tool`), `content_json`, `created_at`。
- `tool_approvals`：`id`, `run_id`, `call_id`(unique), `tool_name`, `digest`, `preview_json`, `status`(`pending`\|`approved`\|`denied`\|`expired`), `decided_at`。
- `run_events`：`id`(单调自增), `run_id`, `session_id`, `type`, `payload_json`, `created_at`。

### 对外 REST + SSE 接口（API v1）
- **认证与节点**：
  - `POST /api/v1/auth/login` · `POST /api/v1/api-keys`
  - `POST /api/v1/nodes/pair/{start,approve,poll}`
  - `GET /api/v1/nodes` · `PATCH /api/v1/workspaces/:id` · `DELETE /api/v1/nodes/:id`
  - `GET /api/v1/nodes/connect`（WSS 升级）
- **会话与运行**：
  - `POST/GET /api/v1/sessions` · `GET /api/v1/sessions/:id/messages`
  - `POST /api/v1/sessions/:id/runs`（`{ request_id, input }` → `202 { run_id, status }`）
  - `GET /api/v1/runs/:id/events`（SSE，支持 `Last-Event-ID` 从 `run_events` 补发后无缝转实时 `EventBus`）
  - `POST /api/v1/runs/:id/cancel`
  - `POST /api/v1/runs/:id/approvals/:call_id`（`{ allow: true | false }`）

---

## 七、仓库目录规划

```text
packages/coding-agent/src/
├── hands.ts                      # [新增] HandsBackend 接口 + LocalHandsBackend 默认封装
├── context.ts                    # [小改] CodingContext 注入 hands 字段
└── tools/*.ts                    # [小改] 6 个工具改经 ctx.app.hands 调用（本地行为零变化）

apps/cloud-brain/                 # [新增] 极薄共享 Bun Brain 服务（约 500–800 行 TS，0 重写 Loop）
├── package.json                  # 依赖 @alpha/adk, @alpha/provider, @alpha/coding-agent, @alpha/adk-context
├── src/
│   ├── index.ts                  # Bun.serve 监听 127.0.0.1:8081，X-Internal-Token 校验
│   ├── remote-hands.ts           # RemoteHandsBackend 实现（调 Go HandsGateway）
│   ├── run-executor.ts           # 组装 Agent + CodingControls.approve + 流式输出 NDJSON 给 Go
│   └── registry.ts               # 活跃 Run 的 AbortController 与 pending Approval Promise 表
└── Dockerfile                    # 基于 oven/bun 精简镜像

apps/cloud-agent-server/          # [基于现有 Go 模板扩展]
├── cmd/
│   ├── server/main.go            # [已有] 公网控制面 + NodeHub + HandsGateway + DB
│   └── handsd/main.go            # [新增] 10MB 跨平台静态单文件守护进程 (init/pair/run/pause)
├── pkg/
│   └── handsproto/               # [新增] server 与 handsd 共享的 WSS 帧协议结构体
├── migrations/                   # [新增] goose SQL 迁移文件
├── internal/
│   ├── config/                   # [已有] 增加 JWT、InternalToken、BrainURL、Tunnel 配置
│   ├── database/                 # [已有] 接入 goose 嵌入迁移
│   ├── middleware/               # [已有] 增加 Auth(JWT/APIKey)、InternalAuth、RateLimit
│   ├── model/ & repository/      # [扩展] 完整控制面模型与 Repo
│   ├── auth/                     # [新增] JWT、Hash、Device Pairing 状态机
│   ├── nodehub/                  # [新增] WSS 连接管理、心跳、RPC 多路复用、HandsGateway Handler
│   ├── brainclient/              # [新增] Go 调同机 apps/cloud-brain 的流式客户端
│   ├── eventbus/                 # [新增] 内存 Broker（带 run_events DB 回放）
│   ├── hands/                    # [新增] handsd 本地实现（Workspace Jail、fs/*、exec 跨平台进程树）
│   └── service/ & handler/       # [扩展] Node/Workspace/Session/Run/Approval/SSE
├── Dockerfile                    # [已有] 构建 cmd/server
├── Dockerfile.hands              # [新增·M4] 打包 cmd/handsd + git + rg 的云端 Sandbox 镜像
└── docker-compose.yml            # [新增] 一键起 cloud-agent-server + cloud-brain + postgres
```

---

## 八、MVP 里程碑规划（M0 → M4）

### M0：基线、协议冻结与鉴权骨架（预计 2–3 天）
- **交付物**：
  1. 在 `apps/cloud-agent-server` 定义 `pkg/handsproto` 完整帧协议与 6 个原子接口结构体。
  2. 引入 `goose` 迁移，落地全套控制面数据表（兼容 SQLite 与 PostgreSQL）。
  3. 实现 JWT 登录 + API Key 鉴权中间件、全查询 `owner_id` 隔离、统一错误码。
  4. 更新 `Makefile`：`build-server`、`build-handsd`、`test-race`。
- **退出标准**：`go test -race ./...` 全绿，SQLite/Postgres 迁移通过，未鉴权请求统一返回 `401`。

### M1：反向隧道闭环 — `NodeHub` + 跨平台 `cmd/handsd`（预计 4–5 天）
- **交付物**：
  1. 实现设备配对接口（`pair/start`、`pair/approve`、`pair/poll`）与吊销接口（`DELETE /nodes/:id`）。
  2. 实现 `internal/nodehub`（WSS 接入、心跳超时摘除、基于 `req_id` 的 RPC 多路复用与流式帧）及 `HandsGateway` 内部 HTTP/NDJSON 接口。
  3. 实现 `cmd/handsd` + `internal/hands`：
     - `handsd init` / `pair` / `run`（指数退避重连 + 终端审计日志 + `Ctrl+C` 急停）；
     - Workspace Jail 路径防逃逸（含 symlink 校验）+ 6 个原子能力；
     - 进程树强杀（**Windows Job Object** + **Linux/macOS `Setpgid`**）+ 2 MiB 输出防爆截断。
- **退出标准**：
  - Windows 本机运行 `handsd pair` 并连上 `cmd/server`；
  - 集成测试验证：`../` 与符号链接逃逸 100% 拒绝；长命令中发 `rpc.cancel` 2 秒内杀干净子进程树；断网/重启服务端后 `handsd` 自动重连。

### M2：打通共享 Bun Brain — `HandsBackend` 抽象 + 端到端流式对话（预计 4–5 天）
- **交付物**：
  1. 重构 `packages/coding-agent`：抽出 `HandsBackend` 接口并保持 `LocalHandsBackend` 默认零行为变化（现有全部单测全绿）。
  2. 新建 `apps/cloud-brain`：封装 `RemoteHandsBackend`（调 Go `HandsGateway`）与 `POST /internal/runs` NDJSON 事件流入口，直接复用 `@alpha/adk`、`@alpha/provider`、`@alpha/adk-context`。
  3. 在 Go `cmd/server` 实现 `brainclient`、`eventbus`、`POST /sessions/:id/runs`（`request_id` 幂等）、`GET /runs/:id/events`（真 SSE + `Last-Event-ID` 断点补发）、`POST /runs/:id/cancel`。
- **退出标准**：
  - 离线 Mock 模型端到端集成测试覆盖：纯对话（`workspace_id=NULL`，0 节点）、多步工具调用闭环（Brain → Go → WSS → `handsd` → 回传结果 → LLM）、中途取消杀本机子进程、SSE 断线重连 `Last-Event-ID` 补齐事件；
  - 真实模型冒烟验收：通过公网/本地 Go API 下达任务，本机 `handsd` 读文件并执行命令，前端实时看到流式回复与命令输出。

### M3：审批门禁、离线治理与多租户安全加固（预计 3–4 天）
- **交付物**：
  1. 打通 Human-in-the-Loop 审批流：`CodingControls.approve` 挂起 → Go 写 `tool_approvals(pending)` 推 `approval.required` → 用户调用 `POST /runs/:id/approvals/:call_id` → Go CAS 更新并回调 Bun 解除挂起恢复执行。
  2. 节点离线与异常语义：节点离线时明确返回 `NODE_OFFLINE`（或可选进入 `waiting_node` 排队）；执行中隧道断开向 Brain 报告 `outcome_unknown` 不自动重放；同一 Session 串行保护与基础排队。
  3. 生产治理：按用户限流（Token Bucket）+ 单日 Token 预算拦截；Prometheus `/metrics`（在线节点、活跃 Run、TTFT、Token 消耗、RPC 耗时）；日志脱敏检查。
- **退出标准**：
  - 跨租户越权（访问他人 Node/Session/Run/Approval）全部拒绝；
  - 审批等待期间刷新客户端页面仍可恢复审批并完成任务；
  - `go test -race ./...` 与 `bun run test` 全部通过。

### M4：联调演示、一键部署与云端兜底 Sandbox 验证（预计 3–4 天）
- **交付物**：
  1. 最小 Web 演示台（或对接现有 `apps/alphacode-web` 适配层）：跑通「登录 → 设备配对 → 选本机工作区 → 对话/工具/审批 → 吊销设备」。
  2. `docker-compose.yml` 一键部署编排（`cloud-agent-server` + `cloud-brain` + `postgres`）+ Windows/macOS/Linux `handsd` 跨平台构建脚本。
  3. **云端 Sandbox 兜底验证**：编写 `Dockerfile.hands`（把同一个 `cmd/handsd` 装进带 `git`/`rg` 的隔离容器，启动时持临时 Token 反向连入 `NodeHub`），验证电脑关机时可无缝切到云端 Docker/gVisor 节点执行。
- **退出标准**：
  - 真实 2C4G 公网 VPS + 本机 Windows `handsd` 完整跑通公网端到端验收清单（含手机浏览器审批、断网重连、本机急停、一键吊销与云端兜底容器切换）。

---

## 九、后续演进预留（不在 MVP，但架构零阻碍）

1. **云端接入 `@alpha/adk-memory` 跨端共享记忆**：由于云端 Brain 本身就是 `@alpha/adk` 生态，M4 之后接入现有长期记忆与 Auto-Dream 几乎零改造成本，实现手机（AlphaGo）、Web 与桌面共享同一记忆。
2. **云端运行中插话引导（`steer()`）**：`POST /internal/runs/:runId/steer` 已在契约 A 预留，可直接透传给 `@alpha/adk` 原生 `agent.steer()`。
3. **多副本水平扩展**：将 Go 侧 `EventBus` 与 `NodeHub` 节点路由表切换为 Redis PubSub/Streams，即可横向扩容多个无状态 `cmd/server` 与 `apps/cloud-brain` 副本。
4. **本地额外 OS 沙箱 & 云端按需调度器**：`handsd` 内部后续可选叠加 macOS `Seatbelt` / Linux `bubblewrap` 封装；云端兜底容器可接入 `Docker + gVisor` 或 `K3s + agent-sandbox` 实现自动休眠与按需拉起。
