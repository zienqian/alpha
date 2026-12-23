# AlphaCode Agent Teams 技术架构设计方案（v1.1 · UI 与交互定稿）

> **核心定位**：延续 AlphaCode「本地优先、极简克制、对话即控制面」的设计哲学，在现有 **Personal Agent（「你的 Alfi」）+ Skills + `@alpha/adk-memory` + Worktree** 底座之上，构建一支**自组织、可沉淀、与 GitHub（`gh`）原生闭环**的个人 AI 团队。
>
> **定稿 UI 原型**：[agent-teams-ui-design.html](./prototypes/agent-teams-ui-design.html)

---

## 1. 设计原则与定稿 UI 边界（极致做减法）

| 维度 | 定稿规范（做什么） | 明确克制（坚决不做） |
| :--- | :--- | :--- |
| **侧栏与多项目抽象** | 1. 顶部常驻「你的 Alfi / 搜索 ⌘K / Skills」，下方为 **胶囊分段 Tab（`项目 \| 频道`）**，底部固定「设置」，支持 `compact` 图标轨折叠<br>2. `项目` Tab 100% 保留原有编程工作区；`频道` Tab 专属承载 **活跃频道 + 团队（HR 及核心活跃员工）**<br>3. **单团队 + 按项目轻归组 + 结项自动归档（方案 B）**：1 支跨项目共享团队；多项目时活跃频道按 `alpha / agent-sdk / 通用` 自动轻分组；PR Merged/Closed 后频道自动归档（历史走 `⌘K` 秒搜） | 多「公司」硬切换导致重复雇人；独立审批后台/终审大屏；拖拽式 DAG 编排画布；复杂表单控制台 |
| **群聊与私聊 UI** | 1. **极简顶栏 + 右侧资产侧栏**：顶栏仅留 `# 频道名`、叠放圆形头像与 1 颗右侧栏开关图标（不把 PR 链接直接堆在顶栏）；点击展开右侧侧边栏，内含 **`产物`（文档 / 原型 / 新沉淀 Skill / 成员）** 与 **`GitHub`（关联 Issue / PR / `gh` 快捷命令）** 两个 Tab<br>2. **Alfi 同源气泡群聊**：圆形低饱和头像 + 柔灰气泡（Bug 拦截带左侧 2.5px 暖色细杠、PR 交付附同心圆角微条）+ 用户插话天蓝右气泡 + 员工私下小窗居中轻折叠事件<br>3. **原生引用回复**：悬停/双击消息引用，输入框上方预览条、气泡内引用块点击平滑溯源高亮，并自动精准路由给被引用员工<br>4. 员工/HR 1v1 私聊与 Alfi 同源纯气泡对话，档案抽屉（Skills / 履历 / 记忆 / HR 的 `culture.md` & 休眠人才库）默认收起按需展开 | 频道顶部进度脉络条、顶栏堆砌多个 PR/状态标签、红绿审批按钮栏、强迫用户在群内确认才能继续推进 |
| **协作与终审** | 1. **过程全自动闭环**：免中途审批阻塞，用户可随时进群插话或引用回复（Non-blocking Steer）<br>2. **GitHub Issue + PR（`gh`）作为原生终审协议**：合并即上线归档，关闭即项目黄了零污染销毁分支，行内 Comment 自动唤醒修复，冲突自动 Rebase<br>3. **双向立项**：支持用户发起 + 受配额控制的员工自驱提案 | 自造低配版 Diff/审阅审批系统；让 AI 绕过用户自行合并主分支或静默 `git push main` |
| **组织与安全** | 1. **HR（0 号创始员工）安全收口**：唯一持有招人、`find-skills` 安装外部技能、培训与休眠返聘权限<br>2. **三层记忆隔离**：复用 `@alpha/adk-memory` 的 `user` + `bot:<employeeId>` + `project:<projectId>`，实现人跨项目复用、项目知识绝不串台<br>3. **按员工白名单挂载 Skills**，全部资产以明文 Markdown/YAML 存在本地 | 允许普通业务 Agent 无限自我繁殖或私自下载未知第三方 Skill |

---

## 2. 总体架构

```mermaid
flowchart LR
  subgraph Web["apps/alphacode-web（极轻增量）"]
    Sidebar["SessionSidebar<br/>置顶 Alfi + 「项目 | 频道」胶囊 Tab"]
    ChannelUI["ChannelPage<br/>Alfi 同源气泡群聊 + 引用回复 + PR 胶囊"]
    DmUI["EmployeeDmPage<br/>1v1 私聊(含 HR) + 隐藏档案抽屉"]
  end

  subgraph Server["apps/alphacode-app-server"]
    TeamAPI["/api/teams/* (REST + SSE)"]
    Alfi["src/personal/router.ts<br/>新增 3 个团队控制面工具"]

    subgraph Teams["src/teams/（新增核心引擎）"]
      Store[("SQLite (teams.db)<br/>employees · rooms · messages · pr_sync")]
      Coord["Room Coordinator<br/>Actor 调度 · 私下小窗 · 写锁 · 轮次护栏"]
      HR["HR Service (0 号员工)<br/>find-skills · 招聘/返聘 · 培训 · 休眠"]
      GhBridge["gh Bridge & Watcher<br/>Issue/PR 创建 · Merge/Close/Comment/冲突同步"]
      Taste["Taste & Skill Distiller<br/>culture.md 品味校准 · 沉淀 SKILL.md"]
    end

    subgraph Reuse["100% 复用 AlphaCode 既有底座"]
      Runtime["runtime/create-runtime.ts<br/>createCodingAgent + 扩展 Skill/Policy 过滤"]
      WT["personal/worktree.ts<br/>隔离分支分配与零污染清理"]
      Skills["server/skills.ts & skill-download.ts<br/>skills.sh 安全下载校验与多目录加载"]
      Memory["memory/service.ts (@alpha/adk-memory)<br/>直接复用既有 bot Scope + Stage1/2 蒸馏"]
    end
  end

  subgraph External["开发者原生基础设施"]
    GH["GitHub / gh CLI<br/>Issue · PR · Review · Merge/Close"]
  end

  Web <--> TeamAPI
  TeamAPI <--> Store
  TeamAPI <--> Coord
  Alfi --> Coord
  Alfi --> HR
  Alfi --> GhBridge
  Coord --> Runtime
  Coord --> WT
  Coord --> HR
  HR --> Skills
  Runtime <--> Memory
  GhBridge <--> GH
  GhBridge --"Merged / Closed / Comment / Conflict"--> Coord
  GhBridge --"Merge / Close 信号"--> Taste
  Taste --> Memory
```

---

## 3. 核心原语与数据模型

### 3.1 统一内核：`Actor + Room`
不写死“PM → 研发 → QA”硬编码流水线，底层收敛为 2 个统一原语：
- **Actor**：用户、`Alfi`、`HR`、以及每一位 `Employee` 都是平等节点。每个业务员工拥有独立的人设、工具权限白名单、模型档位、挂载 Skills 与专属记忆。
- **Room**：统一承载所有对话场景，由 `kind` 与 `visibility` 区分：
  - `channel`：独立于单个项目文件夹的需求群（绑定 0 或 1 个 `projectId` + 隔离 `worktree` + GitHub Issue/PR）；
  - `dm`：用户与任意员工（含 HR）的 1v1 常驻私聊；
  - `side_chat`：员工之间通过 `ask_colleague` 发起的私下小窗对焦（默认折叠在主频道中，用户可点击旁听）。

### 3.2 本地明文资产目录（`~/.alphacode/teams/`）
延续 AlphaCode 明文可读可改的设计规范，全部团队资产落在本地目录：

```text
~/.alphacode/
├── skills/                             # 全局共享技能库（已有）
├── memory/
│   ├── users/default/                  # 个人记忆（已有）
│   └── bots/<employee-id>/             # 员工专属记忆（直接复用 @alpha/adk-memory 既有 "bot" Scope！）
└── teams/                              # 新增：团队明文资产
    ├── culture.md                      # 公司品味宪章（从 Merge/Close 反馈持续校准，≤ 80 行）
    └── employees/
        └── <employee-id>/
            ├── profile.yaml            # 姓名、角色、状态(active|dormant)、模型档位、toolPolicy、mountedSkills
            ├── skills/                 # 该员工工作中沉淀的专属 Skill（标准 SKILL.md，loadSkills 直接加载）
            └── worklog.jsonl           # 履历索引（channelId、issue/pr、结果 merged|closed、摘要、耗时）
```

> **零侵入复用点**：`@alpha/adk-memory` 的 [contracts.ts](../packages/adk-memory/src/contracts.ts) 已原生内置 `MemoryScopeType = "user" | "project" | "bot"`，员工记忆直接使用 `{ type: "bot", id: employeeId }`，无需改造记忆内核；[runtime/skills.ts](../apps/alphacode-app-server/src/runtime/skills.ts) 的 `loadSkills({ roots })` 原生支持多目录，员工专属 `skills/` 可直接追加为最高优先级 root。

### 3.3 SQLite 账本（`sessions.db.teams.db`，仅 4 张表）

```sql
-- 1. 员工索引（与 ~/.alphacode/teams/employees/<id>/profile.yaml 同步）
CREATE TABLE team_employees (
  id                TEXT PRIMARY KEY,          -- 如 hr | pm | coder | qa | colorist-a1b2
  name              TEXT NOT NULL,
  role              TEXT NOT NULL,
  is_hr             INTEGER NOT NULL DEFAULT 0,
  is_core           INTEGER NOT NULL DEFAULT 0,-- 核心常驻成员（侧栏始终展示）
  status            TEXT NOT NULL,             -- active | dormant（休眠于人才库，侧栏隐身）
  model_tier        TEXT NOT NULL,             -- fast | reasoning | coding
  tool_policy       TEXT NOT NULL,             -- hr_admin | readonly_doc | coding_worktree | qa_verify
  dm_room_id        TEXT NOT NULL,
  last_active_at    TEXT NOT NULL,
  created_at        TEXT NOT NULL
);

-- 2. 统一房间表（频道 / 私聊 / 员工小窗）
CREATE TABLE team_rooms (
  id                TEXT PRIMARY KEY,
  kind              TEXT NOT NULL,             -- channel | dm | side_chat
  parent_room_id    TEXT,                      -- side_chat 归属的主频道 ID
  title             TEXT NOT NULL,
  goal              TEXT,
  origin            TEXT NOT NULL DEFAULT 'user', -- user | employee_proposal | external_event
  proposer_id       TEXT,                      -- 自驱提案发起员工 ID
  project_id        TEXT,                      -- 可为空（纯文档/跨项目调研）
  workspace_root    TEXT,
  worktree_path     TEXT,
  worktree_branch   TEXT,
  gh_repo           TEXT,                      -- owner/repo
  gh_issue_number   INTEGER,
  gh_pr_number      INTEGER,
  gh_pr_state       TEXT,                      -- open | merged | closed | null
  status            TEXT NOT NULL,             -- running | waiting_pr | merged | closed | failed
  member_ids_json   TEXT NOT NULL,             -- JSON string[]
  write_lock_owner  TEXT,                      -- 当前持有 Worktree 写锁的 employee_id
  turns_used        INTEGER NOT NULL DEFAULT 0,
  max_turns         INTEGER NOT NULL DEFAULT 16,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL
);

-- 3. 统一消息时间线
CREATE TABLE team_messages (
  id                  TEXT PRIMARY KEY,
  room_id             TEXT NOT NULL,
  author_kind         TEXT NOT NULL,           -- user | employee | alfi | system
  author_id           TEXT NOT NULL,
  content             TEXT NOT NULL,
  reply_to_message_id TEXT,                    -- 可选：引用原消息 ID（前端点击溯源高亮，后端精准路由给原消息作者）
  side_chat_room_id   TEXT,                    -- 可选：挂载一条居中折叠的员工私下小窗引用
  deliver_meta_json   TEXT,                    -- 可选：气泡内 PR/技能微交付条元信息
  trace_summary       TEXT,                    -- 可选：单行折叠工具执行摘要
  created_at          TEXT NOT NULL
);

-- 4. GitHub PR 双向同步游标（幂等防重）
CREATE TABLE team_pr_sync_state (
  room_id                   TEXT PRIMARY KEY,
  last_head_sha             TEXT,
  last_mergeable            TEXT,              -- MERGEABLE | CONFLICTING | UNKNOWN
  processed_comment_ids     TEXT NOT NULL DEFAULT '[]', -- JSON string[]
  last_synced_at            TEXT NOT NULL
);
```

---

## 4. 核心子系统设计

### 4.1 `Room Coordinator`：全自动闭环 + 非阻塞插话 + 护栏

1. **执行主循环（免审批全自动）**：
   - 每个频道维护一个轻量的接棒队列。启动后按需推进（例如：`PM 建 Issue 并定极简方案 → Coder 拿写锁在 Worktree 编码跑单测 → QA 独立审阅真实 Git Diff 并跑对抗边界测试 → QA 不通过则带复现用例打回 Coder → QA 全绿签字后调用 gh 开 PR`）。
   - **按任务自适应规模**：简单需求 Alfi 仍走现有单 Worker（[personal/orchestrator.ts](../apps/alphacode-app-server/src/personal/orchestrator.ts)），不强行拉群；多角色/需验收任务才拉 2~3 人频道。
2. **员工间私下小窗（`ask_colleague` 工具）**：
   - 任何运行中的员工都挂载轻量工具 `ask_colleague(targetEmployeeId, question)`。
   - Coordinator 创建一个 `kind = "side_chat"` 子房间，让目标员工用轻上下文快速回复（**硬上限 3 轮**，防止闲聊死循环），将结论返回给提问者，并在主频道挂一条静默折叠引用供用户旁听。
3. **用户随时插话（Non-blocking Steer）**：
   - 频道内用户发送消息时，**不打断已有状态机约束**，而是立即写入 `team_messages`：
     - 若有员工正在执行：调用该运行中 `ChatRuntime` 的实时 `steer` 能力注入用户指令；
     - 若频道处于 `waiting_pr` 状态：自动唤醒 `@被点名员工`（默认研发），修改后直接 `git push` 追加提交到同一 PR。
4. **四道防失控硬护栏**：
   - **写锁隔离**：`team_rooms.write_lock_owner` 保证同一 Worktree 任意时刻只有 1 名员工能改文件；
   - **轮次与 Token 预算**：单个频道默认 `max_turns = 16`（超限自动收口汇报，绝不死循环）；
   - **Watchdog 复用**：复用现有 15s 巡检 / 180s 无活动自动中止逻辑；
   - **终审红线**：在 `permissionDecision` 层硬拦截所有业务员工执行 `gh pr merge`、`git push origin main`、`git push --force`（非 `--force-with-lease`），**合并主线的唯一入口永远是用户本人**。

### 4.2 `HR Service`（0 号创始员工）：招人、配技能与人才库

HR 作为常驻 0 号员工（`id = "hr"`），**不持有任何业务代码修改工具**，唯一持有 5 个组织管理面工具：

| HR 工具 | 能力说明 |
| :--- | :--- |
| `search_skills(query)` | **三层优先查找**：① 先搜内部老员工已沉淀的 `employees/*/skills/` → ② 再查本地 `skillCatalog()` → ③ 最后检索 `skills.sh` 公共索引 |
| `equip_skill(employeeId, skillRef)` | 内部/本地 Skill 立即写入 `profile.yaml` 白名单；外部 `skills.sh` / GitHub 链接走现有 [skill-download.ts](../apps/alphacode-app-server/src/server/skill-download.ts) 安全校验后落盘安装 |
| `hire_or_recall_employee(spec)` | 先查 `status = 'dormant'` 的休眠老专家（匹配则 **0 秒返聘** 保留其全部记忆与技能）；无匹配则新建员工目录与 `profile.yaml` 并配齐 1~3 个核心技能 |
| `share_skill(fromId, toId, skillName)` | 内部培训（L&D）：将老员工沉淀出的优秀 `SKILL.md` 复制/共享到目标员工或全局技能库 |
| `archive_idle_employees(days)` | 自动将超过 N 天未干活的非常驻专家置为 `dormant`，侧栏安静隐身，资产完整保留 |

### 4.3 `createRuntime` 轻量扩展（零破坏性适配）
在 [apps/alphacode-app-server/src/runtime/create-runtime.ts](../apps/alphacode-app-server/src/runtime/create-runtime.ts) 的 `options` 中仅增加 4 个可选参数（现有项目会话和 Alfi 完全不受影响）：
- `extraSkillRoots?: readonly SkillRoot[]`：挂载 `~/.alphacode/teams/employees/<id>/skills`；
- `allowedSkillNames?: readonly string[]`：按员工白名单过滤全局 Skill，避免上下文膨胀；
- `extraSystemPrompt?: string`：注入该员工 `profile.yaml` 人设 + 全局 `culture.md` + 同事花名册摘要；
- `toolPolicy?: "hr_admin" | "readonly_doc" | "coding_worktree" | "qa_verify"`：按岗位裁剪 `coding-agent` 工具集（如 PM 禁写代码、QA 仅允许只读 + 跑测试命令）。

### 4.4 `gh Bridge & Watcher`：GitHub 双向活连接

直接复用开发者本机已认证的 `gh` CLI（通过 `Bun.spawn(["gh", ...])` 调用，零额外 OAuth 维护成本；若仓库无远端或纯文档任务，则自动降级为本地 Markdown Artifact + Alfi 汇报）：

1. **出站动作（团队 → GitHub）**：
   - 立项：`gh issue create --title ... --body ... --label agent-team`（员工自驱加 `proposal` 标签）；
   - 交卷：`git push -u origin <branch>` + `gh pr create --title ... --body "Closes #<issue>\n..."`；
   - QA 签字：`gh pr review <pr> --comment --body "..."`。
2. **入站感知（GitHub → 团队）**：
   - 仅当存在 `gh_pr_state = 'open'` 的活跃频道时，后台轻量定时器（默认每 45 秒，或由用户手动触发）执行 `gh pr view <num> --json state,mergeable,headRefOid,reviews,comments`：
   - **检测 `MERGED`**：清理本地 Worktree → 频道归档 → 写入参与员工 `worklog.jsonl` → 触发记忆 `Stage 1` 抽取与正向品味更新 `culture.md` → Alfi 发一句简短收尾汇报；
   - **检测 `CLOSED`（未合并）**：判定项目黄了 → 销毁本地 Worktree 与远端临时分支 → 频道标记 `closed` → 读取 PR 关闭前的用户评论，后台轻量更新 `culture.md`（负向品味校准）→ Alfi 简短同步；
   - **检测新 Review Comment**（ID 不在 `processed_comment_ids`）：自动唤醒对应员工（代码行内评论叫 Coder，方案评论叫 PM）→ 在 Worktree 修复并 `git push` → 通过 `gh pr comment` 回复已修复；
   - **检测 `CONFLICTING`**（如你刚合并了另一个 PR）：后台静默唤醒 Coder 执行 `git fetch && git rebase origin/<default>` 解冲突、重跑单测并 `git push --force-with-lease`，保持 PR 永远绿色可合。

### 4.5 品味校准（`culture.md`）与受控自驱提案

- **品味校准（`src/teams/taste.ts`）**：
  - 每次 PR 被 Merge 或 Close 后，使用轻模型对比「该 PR 做了什么 + 用户的评论/决策」，仅在提炼出可泛化的品味信号时（如“不爱加配置开关”、“偏好零依赖实现”），对 `~/.alphacode/teams/culture.md` 做一次去重压缩更新（硬上限 80 行）。用户可随时像编辑笔记一样直接改 `culture.md`。
- **员工自驱提案（Phase 3 启用，默认克制）**：
  - 受全局配置 `teams.autonomy` 控制（`enabled: boolean`、`dailyMaxProposals: 1`、`quietHoursOnly: true`）。
  - 触发源：近期 git 提交热点 / 重复人工操作 / 外部新 Bug Issue / CI 失败。先用低成本轻模型结合 `culture.md` 过滤，确认高匹配度后才开隔离分支跑通并提 PR（标明 `proposal` 标签），绝不制造垃圾 PR。

### 4.6 Alfi Router 极简衔接
在 [apps/alphacode-app-server/src/personal/router.ts](../apps/alphacode-app-server/src/personal/router.ts) 仅新增 **3 个控制面工具**，让 Alfi 依然保持 1~2 秒秒回：
1. `launch_team_channel({ title, goal, projectId?, roles? })`：把复杂需求交给团队拉群全自动跑完；
2. `ask_hr({ request })`：把招人、配技能、归档员工转交给 0 号员工 HR；
3. `manage_team_pr({ prNumber, action: "merge" | "close" | "status", reason? })`：支持用户在 Alfi 对话里直接说“把 #145 关了”或“#143 帮我合了”，直接通过 `gh` 执行并触发同步收尾。

---

## 5. 接口契约（对齐 `/api/personal/*` 风格）

| 方法与路径 | 职责 |
| :--- | :--- |
| `GET /api/teams/state` | 返回侧栏所需的精简快照：按项目轻归组的活跃频道列表（含 `#PR` 与状态，已结项自动归档）、侧栏活跃员工列表、当前仓库 `gh` 可用状态 |
| `GET /api/teams/events` | SSE 实时推送侧栏频道/PR 状态变化与新消息通知（复用现有 `stream` 工具） |
| `GET /api/teams/rooms/:roomId` | 获取频道或 1v1 私聊消息流（含 `replyToMessageId` 引用链）、关联 `gh` Issue/PR 信息与折叠小窗内容 |
| `POST /api/teams/rooms/:roomId/messages` | 在频道内插话/引用回复（`{ input, replyToMessageId? }`，Non-blocking Steer）或向 HR/员工发 1v1 私聊消息 |
| `GET /api/teams/employees/:id/profile` | 按需加载员工档案抽屉（`profile.yaml`、已装备 Skills 来源、近期 `worklog.jsonl`、专属记忆摘要） |
| `POST /api/teams/channels/:roomId/sync-gh` | 立即触发一次 `gh` 状态同步（前端切回窗口时可静默调用） |

---

## 6. 代码落位清单

| 层级 | 文件路径 | 职责 |
| :--- | :--- | :--- |
| **后端 · 数据与档案** | `apps/alphacode-app-server/src/teams/contracts.ts` | 员工、房间、消息、`gh` 同步等 TypeScript 契约 |
| **后端 · 数据与档案** | `apps/alphacode-app-server/src/teams/store.ts` | `teams.db` 4 张表 CRUD + `~/.alphacode/teams/` 明文读写 |
| **后端 · 核心引擎** | `apps/alphacode-app-server/src/teams/coordinator.ts` | Actor 调度、接棒队列、写锁、`ask_colleague` 小窗、轮次护栏 |
| **后端 · 核心引擎** | `apps/alphacode-app-server/src/teams/hr.ts` | 0 号员工 HR 工具集（`find-skills` 三层检索、招人/返聘、培训、休眠） |
| **后端 · GitHub 闭环** | `apps/alphacode-app-server/src/teams/gh-bridge.ts` | `gh` CLI 封装（Issue/PR 创建、状态/Comment/冲突轮询、自动清理） |
| **后端 · 成长复利** | `apps/alphacode-app-server/src/teams/taste.ts` | `culture.md` 品味蒸馏 + 员工工作沉淀 `SKILL.md` |
| **后端 · 路由与集成** | `apps/alphacode-app-server/src/server/teams.ts` | 挂载 `/api/teams/*` HTTP + SSE 路由 |
| **后端 · 既有小改** | `apps/alphacode-app-server/src/runtime/create-runtime.ts` | 增加 4 个可选参数（员工 Skill 目录、白名单、额外指令、工具策略） |
| **后端 · 既有小改** | `apps/alphacode-app-server/src/personal/router.ts` | Alfi 新增 3 个控制面工具对接 `teams` |
| **前端 · 侧栏** | `apps/alphacode-web/src/features/sessions/session-sidebar.tsx` | Alfi 下方增加极简 `项目 \| 频道` 分段 Tab（`项目` 零改动） |
| **前端 · 频道与员工** | `apps/alphacode-web/src/features/teams/` | `api.ts`、`channel-page.tsx`、`employee-dm-page.tsx`、`employee-profile-sheet.tsx` |

---

## 7. 分期实施与验证路线

### Phase 1（MVP 端到端闭环 · 优先落地）
- **目标**：跑通「Alfi 一句话提需求 → HR 招人/配 Skill → 频道全自动闭环（含员工小窗对焦 + QA 对抗验收）→ 自动开 GitHub Issue & PR → `gh` 合并/关闭自动清理 Worktree 并归档」。
- **内置种子团队**：默认初始化 `HR（0 号）` + `林策（PM）` + `陈墨（研发）` + `苏柠（QA）` 4 个本地明文配置（用户可随时通过跟 HR 聊天改名、增删或调整人设）。
- **前端**：侧栏 `项目 | 频道` 胶囊 Tab（按项目轻归组 + PR 结项自动归档）+ Alfi 同源气泡群聊（含引用回复、居中折叠小窗旁听、`#Issue / PR` 胶囊）+ 员工/HR 1v1 私聊与隐藏档案抽屉。
- **验收标准**：
  1. 在 Alfi 提 1 个真实小需求，全程零弹窗完成 Issue 创建 → 独立 Worktree 编码 → QA 跑单测 → 开出 PR；
  2. 执行 `gh pr close` 后，本地 Worktree 自动销毁、分支清理、频道自动归档；
  3. 执行 `gh pr merge` 后，本地 Worktree 自动清理、员工 `worklog.jsonl` 自动追加履历；
  4. 在频道运行中途引用某条消息插话，Coordinator 自动路由给被引用员工实时吸收指令并追加提交，无阻塞卡死。

### Phase 2（智能跃迁：活 PR + 品味与技能复利）
- PR 行内 Review Comment 自动唤醒对应员工修复并回复；
- 检测到 PR `CONFLICTING` 时后台静默 Rebase 解冲突并重跑单测；
- `culture.md` 品味校准闭环 + 员工在踩坑修复后自动提议沉淀 `SKILL.md`；
- 闲置专项员工自动转入 `dormant` 人才库休眠、下次需求 0 秒返聘。

### Phase 3（自驱与高阶探索）
- 受日预算配额保护的员工自驱提案（PM/QA 主动发掘痛点并在隔离分支做出可体验 PR 等你裁决）；
- 开放性分歧需求的「双路径赛马 + 内部盲评淘汰」；
- 外部 GitHub 新 Bug Issue / CI 失败自动触发急救频道并提交修复 PR。

---

## 8. v2 智能编排与可靠性重构方案（基于真实 Dogfood 复盘）

针对 v1 实测暴露出的「硬超时腰斩 / 失败吞错甩空目录 / 关闭后僵尸复活 / 死板三步瀑布 / Alfi 无法指挥既有频道 / 同根因 CI 重复立项 / 只读排查受阻」等根因，v2 升级以下 5 项核心机制：

1. **执行层可靠性底座（`TurnOutcome` + 无活动 Watchdog + 频道级 `AbortController`）**
   - 取消固定 180s 墙钟强杀，改为 **180s 无活动 Watchdog（任意流式/工具事件自动续期）+ 12 分钟硬上限**；
   - `runEmployeeTurn` 显式捕获 `error` / `cancelled` / 无已提交回复状态，遇瞬时 `MODEL_FAILED` 自动退避重试 1 次，仍失败则返回 `{ ok: false }` 并诚实终止/阻塞，**绝不把半截开场白或空 Worktree 甩给 QA**；
   - 为每个运行中频道绑定独立 `AbortController`：一旦频道被 `closed`/`merged`，立刻中断活跃 runtime 并在每步边界退出，彻底消灭僵尸复活与 `FILE_NOT_FOUND`。
2. **Lead 驱动的自适应多角色协作循环（取代硬编码 PM→Coder→QA）**
   - 自动识别任务交付类型：`doc`（调研/方案/演进设计）或 `code`（代码实现/Bug 修复）；
   - 每轮由轻量 Lead 调度器基于目标、全员花名册（**真正调度新招专项专家如沈砚**）、当前消息流与产物/Diff 状态动态选出下一棒成员与聚焦指令；
   - `doc` 任务汇聚多角色证据并落盘正式 Markdown 方案文档，QA 审文档与代码证据而非强查 `git diff`；`code` 任务坚持真实 Diff 门禁，仅 `qa` 允许输出 `[REJECT]`。
3. **Alfi 完整团队指挥面**
   - 在 `personal/router.ts` 新增 `list_team_channels`、`read_team_channel`、`message_team_channel` 三个工具，让 Alfi 可直接查看任意频道进展、查阻塞原因、向既有频道下达纠偏或续跑指令。
4. **只读工具与有眼小窗（`ask_colleague`）**
   - `isSafeReadOnlyTeamCommand` 放行只读 `gh run/issue/pr view|list|diff|checks`；
   - `ask_colleague`（`side_chat`）改走轻量只读代码环境（`readonly_doc`），同事私下对齐时可真实查代码核实路径。
5. **自驱巡检根因归并 + 活跃频道防重**
   - CI 失败按 `(repo, workflowName, headBranch)` 归并去重；若存在同项目同根因活跃频道，则仅向该频道追加最新信号而不重复建群/刷 Issue。
