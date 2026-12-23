# AlphaCode Personal Agent（「你的 Alfi」）技术方案设计（v2.1 · v1 单对话极简定稿）

> **核心定位**：v1 做到极简克制——无缝融入 AlphaCode 现有侧栏（置顶 1 项「你的 Alfi」），整个主区域**只有一个干净的居中纯白对话框**（无右侧画布、无审批中心、无收件箱、无工程管理面板）；幕后以 **DeepSeek Super-agent（Router + 隔离 Worker + Watchdog）** 承担并行与定时能力，100% 复用 AlphaCode 既有 ADK / Session / Memory / Artifact / 文件打开能力。

---

## 1. v1 产品范围锁定（极致做减法）

| 维度 | v1 纳入（现在做） | 明确延后至 v2+（先不做） |
| :--- | :--- | :--- |
| **前端界面** | 1. 现有侧栏顶部置顶 **「你的 Alfi」**<br>2. 主区纯白居中对话框（顶部悬浮 Alfi 头像 + iMessage 天蓝/柔灰短气泡 + 底部全胶囊输入框）<br>3. 文件/产物链接直接复用现有 `/api/sessions/:id/files` 与 `artifacts` 打开 | 右侧共享画布（终端、新建页面编辑器、文件浏览器、演示稿、内嵌网页标签页）、独立收件箱页、审批管理中心 |
| **人机交互** | 1. 99% 只读/个人工作区/Worktree 内任务**静默自动放行，零弹窗**<br>2. 仅极少数不可逆动作（如合并到 main、`git push`、删工作区外文件）由 Alfi 在**对话里发一句短气泡 + 2 颗无框轻药丸**（或直接打字回复） | 模态审批弹窗、复杂风险评估面板、多 Bot 创建与头像配置 |
| **幕后引擎** | 1. **Alfi Router**（常驻轻模型，只持有控制面工具，永远 1~2 秒内秒回）<br>2. **隔离 Worker**（复用标准 `Session` + `createCodingAgent`，按任务自动选个人工作区 / 零拷贝只读 / `git worktree`）<br>3. **Chain-of-Recall**（Router 仅持短存根，按需读取上下文）<br>4. **External Watchdog**（卡死超时检测 + 重启恢复） | 云端 VM / Computer Use、GitHub/飞书外部 Webhook、语音实时流 |

> **定稿交互原型**：[personal-agent-final.html](./prototypes/personal-agent-final.html)

---

## 2. 总体架构（前端极轻 · 引擎藏于幕后）

```mermaid
flowchart LR
  subgraph UI["apps/alphacode-web（仅新增 1 个轻页面）"]
    Side["现有 SessionSidebar<br/>顶部置顶「你的 Alfi」"]
    Chat["AlfiChatPage<br/>居中纯白对话框 · 短气泡 · 全胶囊输入"]
  end

  subgraph Server["apps/alphacode-app-server"]
    SessionAPI["复用 /api/sessions/:alfiId/*<br/>聊天 · SSE · 附件 · 排队 · Steer · 文件打开"]
    PersonalAPI["极简 /api/personal/*<br/>GET state · POST confirm"]

    subgraph Engine["src/personal/ (隐形 DeepSeek Super-agent 内核)"]
      Router["Alfi Router（标准置顶 Session · 轻模型）<br/>仅持 6 个控制面工具 · 短气泡人话风格"]
      Ledger[("SQLite (personal.db)<br/>tasks · schedules · links")]
      Pool["Worker Orchestrator<br/>并发池 + 预留 1 急单槽 · Worktree / 只读 / 个人区"]
      Sched["Cron Scheduler（v1.5/可选）<br/>只读巡检 · 无异常静默归档"]
      WD["External Watchdog<br/>卡死检测 · 超时恢复"]
    end

    subgraph Base["复用 AlphaCode 既有底座"]
      Runtime["createRuntime / createCodingAgent"]
      Memory["MemoryService (@alpha/adk-memory)"]
      Artifact["ArtifactStore (context://)"]
    end
  end

  UI <--> SessionAPI
  UI <--> PersonalAPI
  SessionAPI <--> Router
  PersonalAPI <--> Ledger
  Router <--> Ledger
  Router <--> Memory
  Router --> Pool
  Sched --> Router
  WD -.监督.-> Pool
  Pool --> Runtime
  Runtime <--> Memory
  Runtime <--> Artifact
  Runtime --"完成后汇报 / 极少数红线确认"--> Router
```

---

## 3. 核心引擎设计

### 3.1 Alfi Router（严格隔离重工具 · 永远秒回）

Alfi Router 基于 `@alpha/adk/core` 运行，本身持久化为一个固定 ID 的 `Session`（例如 `personal:alfi`），**不挂载 `edit_file` / `run_command` / `search` 等耗时工具**，只挂载 **6 个控制面工具**：

| 工具名 | 作用 |
| :--- | :--- |
| `list_projects` | 读取已登记项目列表（`registry.configs`）与默认个人工作区，供跨项目自动路由 |
| `dispatch_task` | 将耗时任务（写笔记、调研、跨项目修代码）派发给隔离 Worker，**立即返回**，主对话绝不卡死 |
| `steer_or_cancel_task` | 用户随时插话改主意或喊停时，实时对运行中 Worker 执行 `steer` 或取消 |
| `recall_object` | **Chain-of-Recall**：按需展开后台任务摘要、报告快照或报错日志（有界 4~8 KiB），保持 Router 上下文轻盈 |
| `ask_inline_confirm` | 仅在极少数不可逆/越界动作时使用：向对话流输出 1 句短问题 + 2 个快捷选项（`allow` / `deny`），等待用户点选或直接打字回复 |
| `memory_search` / `memory_remember` | 直接复用 `@alpha/adk-memory` 读写 `user:default` 个人长期记忆 |

**回复风格约束（内置 System Prompt）**：
- 短句、自然、说人话，按需分成 1~2 个短气泡，不吐工程术语（不暴露内部 Task ID、工具调用日志、JSON 结构）；
- 产出文件/报告直接给可点击的 `[文件名](context://...)` 链接，点击复用 AlphaCode 现有文件/Artifact 预览；
- 后台任务跑完且有明确结论时才发短消息汇报；无事发生则静默完成。

### 3.2 后台隔离 Worker（复用标准 Session）

每个后台任务对应一个标准持久化 `Session`（复用 `createRuntime` / `createCodingAgent`），按任务类型自动选择隔离策略：

| 任务类型 | 隔离方式 | 权限策略 | 交付方式 |
| :--- | :--- | :--- | :--- |
| **个人笔记 / 整理 / 写作** | `~/.alphacode/workspace/`（默认个人工作区） | 区内读写静默放行 | 生成 Markdown/HTML 并存入 ArtifactStore，Alfi 发链接 |
| **项目只读调研 / 排查** | `shared_readonly`（零拷贝只读） | 只读工具静默放行，禁写 | 生成排查报告快照，Alfi 简报结论 + 链接 |
| **跨项目代码修改** | `git_worktree`（`~/.alphacode/worktrees/<hash>/<id>` 独立分支） | Worktree 内读写与本地单测静默放行 | 跑通验证后，Alfi 在对话里告知结果并询问“要直接合回 main 吗？” |

### 3.3 静默护栏与 External Watchdog

1. **红线规则（静态拦截）**：仅拦截工作区外删除/写入、`git push`、破坏性系统命令，转为 `ask_inline_confirm` 对话内轻确认（用户在设置切为 `full` 模式时可全放行）。
2. **External Watchdog**：独立 15 秒定时器巡检运行中 Worker：
   - 连续超过 180 秒无事件流 → 判定卡死，尝试温和中止并在对话里告知用户；
   - `app-server` 异常重启 → 将遗留 `running` 任务标记为 `interrupted`，绝不自动盲目重跑有副作用命令。

---

## 4. 极简数据模型与接口（仅 3 张表）

### 4.1 SQLite 账本（`sessions.db.personal.db`）

```sql
-- 1. 后台任务账本（关联标准 sessions.db 中的 worker_session_id）
CREATE TABLE personal_tasks (
  id                TEXT PRIMARY KEY,
  title             TEXT NOT NULL,
  goal              TEXT NOT NULL,
  kind              TEXT NOT NULL,     -- personal_doc | research | coding | schedule_run
  project_id        TEXT,
  workspace_root    TEXT NOT NULL,
  isolation_mode    TEXT NOT NULL,     -- personal_workspace | shared_readonly | git_worktree
  worktree_path     TEXT,
  worktree_branch   TEXT,
  worker_session_id TEXT NOT NULL,
  status            TEXT NOT NULL,     -- queued | running | waiting_confirm | completed | failed | cancelled | interrupted
  pending_confirm   TEXT,              -- JSON: { id, prompt, options }（仅极少数红线动作非空）
  result_summary    TEXT,
  output_ref        TEXT,              -- context:// 或本地文件路径
  last_activity_at  TEXT NOT NULL,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL
);

-- 2. 自然语言定时规则（v1.5 / 按需启用，默认只读 + 无异常静默归档）
CREATE TABLE personal_schedules (
  id                TEXT PRIMARY KEY,
  name              TEXT NOT NULL,
  prompt            TEXT NOT NULL,
  project_id        TEXT,
  schedule_json     TEXT NOT NULL,
  auto_archive_noop INTEGER NOT NULL DEFAULT 1,
  enabled           INTEGER NOT NULL DEFAULT 1,
  last_run_at       TEXT,
  next_run_at       TEXT,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL
);

-- 3. Chain-of-Recall 对象关联
CREATE TABLE personal_links (
  from_id           TEXT NOT NULL,
  to_id             TEXT NOT NULL,
  relation          TEXT NOT NULL,
  created_at        TEXT NOT NULL,
  PRIMARY KEY (from_id, to_id, relation)
);
```

### 4.2 接口复用设计

- **聊天全链路**：**100% 复用现有 `/api/sessions/:alfiSessionId/*`**（发消息、SSE 流、附件上传、历史搜索、排队/Steer、文件与 Artifact 预览）。
- **新增仅 2 个轻量端点**：
  - `GET /api/personal/alfi`：返回/自动初始化固定 `alfiSessionId` 及当前待确认轻药丸（若有）；
  - `POST /api/personal/confirm`：`{ taskId, confirmId, choice }`，响应对话内轻确认并唤醒对应 Worker 或执行 Worktree 合并。

---

## 5. 代码落位与最小实施清单（Phase 1）

| 模块 | 文件路径 | 职责 |
| :--- | :--- | :--- |
| 后端引擎 | `apps/alphacode-app-server/src/personal/store.ts` | 3 张 SQLite 表的读写与重启 `interrupted` 恢复 |
| 后端引擎 | `apps/alphacode-app-server/src/personal/worktree.ts` | 独立 `git worktree` 创建、合并与清理（精简复用经测试逻辑） |
| 后端引擎 | `apps/alphacode-app-server/src/personal/orchestrator.ts` | 并发 Worker 调度（复用 `createRuntime`，预留 1 急单槽）+ Watchdog 定时巡检 |
| 后端引擎 | `apps/alphacode-app-server/src/personal/router.ts` | Alfi Router Session + 6 个控制面工具 + 短气泡人话指令 |
| 服务路由 | `apps/alphacode-app-server/src/server/personal.ts` | 挂载 `/api/personal/alfi` 与 `/api/personal/confirm` |
| 前端入口 | `apps/alphacode-web/src/features/sessions/session-sidebar.tsx` | 侧栏顶部置顶「你的 Alfi」入口（1 行） |
| 前端视图 | `apps/alphacode-web/src/features/personal/alfi-page.tsx` | 纯白居中 iMessage 风格对话框（顶部柔白渐隐 Alfi 头像、短气泡、轻确认药丸、全胶囊输入框） |

### 演进路线
- **Phase 1（当前锁定）**：纯对话「你的 Alfi」+ 隐形 Super-agent Router/Worker/Worktree/Watchdog + 个人记忆 + 极少数红线对话内轻确认。
- **Phase 2**：按需补齐自然语言定时巡检（无异常静默归档）与右侧共享画布（网页 / 页面文档 / 文件 / 终端）。
- **Phase 3**：接入实时语音派活（对接 [alphago-voice-research.md](alphago-voice-research.md)）与 MCP 外部工具生态。
