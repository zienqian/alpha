# AlphaCode App Server

AlphaCode 的独立本地业务应用，位于 `apps/alphacode-app-server`。负责 Agent 运行、会话与 SQLite 归档、消息队列、权限审批、Skills、Trace、HTTP/SSE，以及共享进程的发现、租约和后台更新。CLI、Web 和未来的桌面 App 都是客户端；服务不依赖 React、OpenTUI 或 CLI 源码。

`packages` 中的 ADK、Provider、Session、Coding Agent 和 Trace 提供可复用能力；本应用组合这些能力，定义 AlphaCode 的业务规则。可独立启动是部署边界，应用特定的会话、审批和项目配置仍归应用层所有。

职责类似 [Codex App Server](https://learn.chatgpt.com/docs/app-server)：将有状态的 Agent 能力通过协议提供给不同界面。当前沿用 AlphaCode HTTP/SSE 协议 v2，不实现 Codex JSON-RPC 协议，也不依赖 Codex。

## 实时快照同步

会话 SSE 仅订阅自己的会话变更，Personal、Teams、Trace 使用独立通知范围；全局列表订阅仍收到全部变化，项目和配置变更继续广播。初连/重连发送完整快照，15 秒心跳改为 SSE 注释，避免重复传输长历史。背压保留一个已编码帧和待刷新标记，慢客户端恢复读取后收到最新状态，不阻塞其他客户端。协议 v2 与快照结构不变；事件序号可以跳跃，心跳不代表数据更新。

同一次通知中，同会话可立即接收的客户端共用一次快照投影、JSON 序列化和 UTF-8 编码。复用仅持续到同步通知结束，不跨变化保留历史；慢客户端恢复和重连重新投影当前状态。投影失败只关闭对应连接并释放监听，不中断其他客户端更新。不同会话及不同投影不共享内容。

离线规模复现：`bun apps/alphacode-app-server/bench/session-events.js`（多会话范围）与 `bun apps/alphacode-app-server/bench/session-fanout.js`（同会话长历史、多客户端）。使用真实 loopback HTTP、临时 SQLite 和可控聊天状态；测量与边界见 [SSE 范围记录](../../docs/session-events-iteration.md) 和 [同会话复用记录](../../docs/session-fanout-iteration.md)。每个客户端仍接收完整快照，网络字节量不因编码复用而减少，尚无增量协议或跨通知的快照缓存。

## 历史会话搜索

`GET /api/sessions/search?q=...` 跨项目搜索标题、工作区、消息、附件名和完整归档工具参数/输出，不打开 Agent 或调用模型。保留 Unicode 不区分大小写的字面匹配、空白归一化、全部命中消息计数和最多三段预览；实时对话使用当前消息，已归档工具使用完整正文。

服务实例保留最多 512 个会话、32 MiB 计费容量的归一化搜索文本（UTF-16 文本长度加记录开销估算，不是整个进程的堆/RSS 上限）。SQLite 条件读取检查归档版本；未变化时不解码正文，本地 CAS、删除和其他连接写入会更新结果，损坏正文仍报错。缓存满后保留已有条目，未缓存或超大归档继续完整搜索，避免全量扫描的 LRU 抖动。删除项目/会话在后续搜索中释放其条目，服务关闭清空缓存。扫描每 16 个会话或累计约 8 ms 在会话间让出事件循环并检查取消；单个归档解码和列表分页仍是同步操作。

规模复现：`bun apps/alphacode-app-server/bench/session-search.js`（无缓存路径）、追加 `--indexed`（条件读取与缓存），或 `--http`（当前真实服务接口）。仅使用临时数据库和离线配置；测量方法、收益及外部写入后的重建边界见 [搜索迭代记录](../../docs/session-search-iteration.md)。

## 启动

在仓库根目录执行：

```powershell
bun install
bun run dev:server
# 桌面启动器：发现/启动共享服务，输出 ready 后退出
bun run dev:server --ensure
# 显式选择另一份数据库
bun run dev:server --database C:/work/alphacode/sessions.db

# 构建后启动
bun run build
bun run start:server
```

服务只监听 `127.0.0.1` 随机端口。数据库选择顺序是 `--database`、`ALPHACODE_DB`、全局 `config.yaml` 的 `databasePath`、`~/.alphacode/sessions.db`；`ALPHACODE_HOME` 可修改全局配置目录。显式路径和环境变量相对启动目录，配置内路径相对配置目录。启动服务无需模型配置，也不会启动 TUI、创建会话或请求模型。

Web / App 未选择项目时，`POST /api/sessions` 可省略 `projectId`。服务读取全局 `config.yaml` 的 `defaultWorkspace`（默认 `workspace`），以配置目录为基准解析相对路径并支持 `~`，首次使用时创建目录和登记项目。默认路径为 `~/.alphacode/workspace`，会话记录仍使用同一份数据库。已登记的真实路径会复用原项目；首次登记沿用最近项目的模型配置，没有项目时使用全局模型配置，新项目权限为 `ask`。显式传入无效项目会报错，不会回退。更改默认路径只影响后续未选项目的新会话。

目录选择参考（2026-11-14 核对官方文档）：[OpenClaw](https://docs.openclaw.ai/agent-workspace) 使用可配置的 `~/.openclaw/workspace` 作为默认工作目录；[OpenCode](https://opencode.ai/docs/troubleshooting/) 通常将数据库放在 `~/.local/share/opencode/opencode.db`；[Gemini CLI](https://geminicli.com/docs/cli/session-management/) 将对话记录放在 `~/.gemini/tmp/<project_hash>/chats/`。后两项是会话数据位置，与 Agent 读写文件的工作目录用途不同。AlphaCode 沿用已有的 `~/.alphacode` 根目录，在其下增加 `workspace/`。

就绪后 stdout 输出一条 JSON，含 `event: "ready"`、`origin`、`protocolVersion`、`pid`、`descriptorPath`。原生客户端从私有 descriptor 读取 token；日志不输出凭证。相同数据库已被其他服务占用时，显式启动返回 `SERVER_ALREADY_RUNNING`；客户端应使用 `ensureServer` 发现并复用它。服务沿用空闲退出规则：无连接和未完成任务时，默认 60 秒退出。CLI 仍然按需自动启动服务，无需预先运行此命令。

### 创建请求重试

`POST /api/sessions` 可携带 `requestId`（1–128 位字母、数字、`_` 或 `-`）。同一标识与相同项目/Worktree 参数的并发或重复请求返回同一会话的当前快照，保持 HTTP 201；不同参数返回 `409 SESSION_CREATE_CONFLICT`。不传标识的旧客户端仍每次新建，`/api/connect`、fork 和消息发送继续使用各自现有协议。

服务目录的 `session-creations.db` 在创建前以 SQLite FULL 同步预留身份，完成后保存收据；不保存凭证、提示词或对话内容。重启后按原 ID 恢复未发送草稿，已有归档则读取最新归档；不自动发送消息，空草稿仍不写入会话历史。默认工作区在第一次请求时确定，重试不随全局默认目录改变。删除会话或移除项目时先记录禁止重建的标记，旧请求返回 `410 SESSION_CREATE_DELETED`，收据不自动过期。

隔离会话的 worktree 登记后才能完成创建；重复请求复用同一目录、分支和用户文件。已知的 Git 前置校验失败可修正后重试。带 `requestId` 的创建在执行 Git 前，把选定的规范目录、仓库、分支、基础提交及时间保存到 `session-creations.db` 的 `session_creation_worktrees` 表；记录写入失败不会执行 Git。资源登记文件写入成功后才更新内存。

若进程在 Git 创建后、资源登记前退出，或登记持久化失败，修复 IO 问题后重试原请求即可对账，无需重启。服务检查 Git worktree 注册、规范路径、所属 Git 数据目录、当前分支和基础提交祖先关系，证据一致才补记登记并恢复原会话 ID。保留用户新增提交、已跟踪和未跟踪修改；恢复不会执行 Git 创建、切换、重置、合并或删除，不调用模型或发送消息。并发重试共享一次恢复，项目删除准入和服务关闭等待沿用创建流程。

目录缺失、锁定、detached HEAD、分支/仓库/基础历史不匹配，或升级前缺少资源记录且尚未登记时，仍返回 `409 SESSION_CREATE_INTERRUPTED` 并保留现场。只落盘记录、尚未执行 Git 的中断也不会盲目重新创建；这些情况需要人工核查，当前不提供重建或强制接管按钮。已完成并登记的 worktree 若被外部删除，仍返回 `WORKTREE_NOT_FOUND`，不会改为主仓库执行。删除/移除失败时保留禁止重建标记；修复后可重试删除，原会话仍可通过已知 ID 访问。

保证范围是单个服务拥有同一数据库（沿用 daemon 锁）；收据与 Git/会话归档并非跨存储事务，核对期间外部 Git 客户端修改现场也不具备原子性。未模拟物理断电；收据与资源记录需随服务目录备份且当前不做过期清理。仅回退 worktree 恢复改动时，旧版忽略新增资源表、保留原创建去重，但不能接回尚未登记的 worktree；无需删表、收据或工作区。若再回退首次创建去重功能，则旧版忽略整个附加数据库，不再提供创建去重。

### 创建中断的诊断与人工续接

浏览器刷新丢失创建标识时，可通过本地维护 API 找回待完成请求，无需手工查询或修改 SQLite。接口沿用服务的 Host/Origin 与原生 Bearer 访问规则，返回 `Cache-Control: no-store`；不返回参数 hash、凭据或草稿正文。协议类型从 `/protocol` 导出。

1. `GET /api/session-creations?limit=50` 返回 `{ creations, nextCursor }`，只列出 pending 收据的 `requestId/projectId/sessionId/createdAt/status`。按 requestId 排序，后续传 `after=<nextCursor>`；每页 1–100 条，默认 50。列表不执行 Git 检查，活跃创建也可能出现在其中；它不是历史会话列表，跨页期间新产生且排序更早的记录需刷新第一页发现。
2. `GET /api/session-creations/:requestId` 返回同一收据、已记录的 worktree（路径、原仓库、分支及基点）与 `recovery: { state, reason }`。`available/verified` 表示当前 Git 证据足以接回；`busy/operation_in_progress` 表示创建/管理操作正在进行；`ready/creation_complete` 和 `deleted/creation_deleted` 表示收据已完成或删除，不是当前 Git 健康检查。
3. 确认诊断后调用 `POST /api/session-creations/:requestId/recover`，JSON 正文必须为 `{}`。服务重新核对资源，只补登记并恢复原会话，返回 HTTP 200 的 `SessionView`；可使用其中的会话 ID 访问现有会话链接或 GET/SSE。重复续接或与原创建请求并发时复用一次初始化，返回同一 ID 和当前会话。它不创建新 worktree、不运行模型、不发送消息、不清理文件。

阻塞诊断与处理方向：

| reason | 含义与下一步 |
| --- | --- |
| `locked` | Git worktree 被锁；先确认维护者是否仍在使用，锁解除后重新诊断。接口不会自动解锁。 |
| `detached` / `branch_mismatch` | 当前分支与原计划不符；检查用户提交及工作区后决定是否恢复原分支，再重新诊断。 |
| `history_mismatch` | 原基点不是当前 HEAD 的祖先；保留现场，人工核对分支历史，不能强制接管。 |
| `repository_unavailable` / `repository_mismatch` / `repository_metadata_mismatch` | 原仓库不可用、项目指向其他仓库或 Git 公共数据目录不符；核对配置、仓库位置和 `.git` 关联。 |
| `path_unavailable` / `path_mismatch` / `registration_missing` / `checkout_mismatch` / `prunable` | 目录或 Git 登记无法对应；人工检查原路径与 Git worktree 列表。接口不会重建、prune 或删除资源。 |
| `missing_evidence` | 没有持久化资源计划，可能是旧请求或普通会话创建；该入口拒绝推断恢复。原参数仍在时可使用原创建请求重试；否则先人工检查现场。 |
| `project_missing` / `git_check_failed` | 项目配置丢失，或 Git 检查无法完成；修复配置、访问权限或 Git 环境后重新检查。 |

未知标识返回 404；不确定资源返回 `409 SESSION_CREATE_INTERRUPTED`；已删除收据返回 410，不能复活；项目/会话忙碌返回 409，关闭中返回 503。Git 可接回并不保证登记文件可写，遇到 500 应检查服务数据目录的 I/O 问题后重试。诊断仅表示观察时刻的证据，没有与外部 Git 操作之间的事务锁；恢复执行仍会重新核对。当前入口是维护 API，Web 的待恢复列表和按钮将在后续阶段接入。回退本轮可保留新增 pending 查询索引，不需要清理数据。

### Alfi 后台定时巡检

有启用且具有有效下次执行时间的 Alfi 定时计划时，服务保持运行，即使所有客户端已断开；暂停或删除最后一个计划后恢复默认空闲退出。计划每 30 秒检查一次，到期后执行只读巡检，不依赖客户端发送请求。待到期计划不会阻碍热更新；交接期间暂停派发，交接失败恢复后继续检查。

周期支持 `every 5m` 至 `every 168h`、`hourly`、`daily HH:MM`、`weekdays HH:MM`、`weekends HH:MM`、`weekly mon HH:MM` 和五段 cron。自然间隔按实际经过时间计算；其他表达式使用服务进程所在时区的日历时间，不是浏览器时区。cron 支持数字、星期英文别名、列表、范围和步进；星期日可写 `0` 或 `7`。日与星期字段均不以 `*` 开头时取并集，否则取交集（含 `*/n` 的实际匹配集合），参照 [Vixie cron 日期语义](https://dyn.manpages.debian.org/unstable/cron/crontab.5.en.html)。例如 `0 9 31 2 mon` 在二月每个周一执行，而 `0 9 */2 * mon` 只在奇数日期的周一执行。

所有周期的计划时刻至少相隔 5 分钟，cron 同时检查跨小时及相邻执行日的午夜边界；`*/7 * * * *` 因 56 分到下一小时 0 分只隔 4 分钟而被拒绝，但 `*/7 9 * * *` 有效。该下限按配置的日历时刻校验，夏令时跳变和逾期补跑不构成实际执行间隔承诺。手动执行不受频率间隔限制，仍受同计划不并发的约束。

解析拒绝永远不存在的日期（如 `0 9 31 4 *`），下次时间搜索覆盖完整 400 年公历周期，支持闰日以及 2100 年不闰带来的 8 年间隔。自然日历与 cron 都跳过夏令时中不存在的时刻，回拨出现的同一时刻只采用第一次；不存在的整日同样跳过。调用计算器返回的时间严格晚于参考时间，非法/越界日期不抛异常。

升级时不删除或改写已有表达式。不符合日期/频率规则的旧计划显示“周期无效”，清除下次时间，不自动派发或保活；可编辑修复、暂停或删除，恢复启用或手动运行前会校验。启动修复无效的时间戳并重新计算未来日历时刻，已逾期的有效计划保留一次补跑机会。计划仍没有独立时区配置；改变服务时区后应重启服务。跨年的下次执行日期在管理界面显示年份。

派发前同步保存本轮任务 ID、运行时间和下次执行时间。派发期间修改表达式或暂停计划不会被旧配置覆盖；已认领的本轮仍会执行，暂停影响后续轮次。删除计划不取消已认领的任务，可通过 Alfi 停止该后台任务。手动运行保留原定周期。关闭服务时先等待已接受的派发结束，再关闭 worker 和数据库。

停止后台任务时，先请求取消并等待工具执行、会话持久化和 runtime 关闭完成，然后清理取消任务的临时 worktree、发布取消结果。等待期间保留并发槽和计划运行锁，避免旧工具仍在操作文件时下一轮已经开始。初始化期间收到停止请求的任务不会再发送模型请求；排队任务取消后不会启动；重复取消不会重复通知，也不会改写已经完成或失败的结果。正常完成和 watchdog 超时同样在资源回收后才发布终态；runtime 返回失败或预算耗尽不会被误报为完成。

关闭期间拒绝新派发，等待已进入的配置读取、worktree 分配和取消清理，撤销尚未归属任务的 worktree。正在运行和排队的任务保存为 `interrupted`，保留工作区供后续检查；超时失败也保留工作区。显式取消仍沿用清理临时分支的语义。执行层若不响应取消，停止操作会继续等待，不提前声称停止成功。

代码任务的合并确认也参与保活和关闭等待，包括 Git 操作、任务状态以及确认消息的持久化。并发重复点击同一选项复用一次操作；合并开始后，其他确认选项被拒绝，并发取消会等待合并结果且不删除该工作区。如果先接受取消，随后到达的合并确认不会执行。合并失败时保留确认入口和分支，可处理原因后重试或选择保留；待合并确认在服务重启后仍可操作。

同一目标工作区的后台合并按顺序执行，目标是该工作区当前检出的分支。目标含已暂存、未暂存或未跟踪文件，或存在 merge/rebase/cherry-pick 等未完成操作时拒绝合并，保留用户现场。本轮合并产生的冲突会尝试 abort，失败原因会返回给用户。Git 拒绝删除 worktree 时不再绕过 Git 强制删除目录；若合并成功但清理失败，任务仍记为完成，同时保留资源记录并提示清理问题。Teams 共享这些 Git 保护及清理结果语义。

个人代码任务在合并前将原目标分支、目标提交和来源提交写入 `.personal.db` 的 `personal_merge_journal`，在 Git 成功和清理结束后分别记录阶段。任务完成和移除日志在同一个 SQLite 事务内提交，数据库使用 WAL + FULL 同步。个人任务要求目标检出具名分支，detached HEAD 会拒绝合并；实际合并使用已记录的来源提交。

服务启动会先对账，再接受个人任务操作及恢复定时计划结果。日志已记录成功，或 Git 能证明来源提交已进入原目标分支时，补记任务完成；即使当前切换了分支，也不会改为检查新分支。日志确认清理结束时移除资源引用，否则保留引用和清理提示供检查。只记录了合并意图、原目标分支未变化且没有未完成 Git 操作时，恢复确认供用户重试。仓库不可用、目标发生无法判断的变化或存在冲突/锁时，任务标记 `interrupted`，保留日志和全部现场，在任务摘要显示 `MERGE_RECOVERY_REQUIRED`；修复现场后可在 Alfi 对话底部展开“合并需要核对”，查看原仓库、目标分支、双方完整提交 SHA、持久化阶段及保留的工作区，点击“重新对账”即可在线恢复；重启也会再次对账。对账不执行合并、abort 或删除，也不重放历史聊天通知。

在线对账使用 `POST /api/personal/alfi/merge-recovery`（`{ taskId }`），返回 `outcome`（`completed` / `retry` / `unresolved` / `unchanged`）与最新 `state`；`state.mergeRecoveries` 包含全部未结日志的证据，不受最近任务页数限制。重复请求合并处理，与同一任务的确认、取消和运行互斥，服务关闭等待任务、计划结果和对账消息落库。已无日志时只刷新状态，未知任务返回 404、任务操作占用返回 409、关闭中返回 503。对账消息持久化一次；未确定的结果保留日志，只有证据充分才恢复确认或完成。只修正仍指向该任务的定时计划结果，不覆盖后续轮次或改变下次运行时间。

这些保证不提供跨外部 Git 客户端的事务锁，也不使 Git 和 SQLite 成为一个跨存储原子事务。进程异常退出已通过阶段故障注入验证；真实断电仍依赖文件系统与 Git/SQLite 的持久化结果，无法证明时保留现场。日志覆盖个人代码任务和 Teams 本地合并；升级前没有日志的历史中断记录不自动对账。回退版本可保留新增日志表，但应先处理未结日志；旧版本不会识别这些恢复记录。

重启后，中断的运行显示为失败，已完成的运行从持久化任务记录恢复完成/无变化状态，不重复通知。已认领但中断的轮次不会自动重放；普通逾期计划在下一次检查时合并执行一次，不补跑全部错过的周期。本地服务不负责开机自启或唤醒休眠电脑；服务显式关闭、系统休眠或关机期间不会执行任务，重新启动后才恢复检查。

### Teams 本地结项与恢复

Teams 的本地合并先向 `.teams.db` 的 `team_merge_journal` 保存原仓库、目标具名分支、双方提交 SHA，再记录 Git 成功和清理完成阶段（WAL + FULL 同步）。频道终态、结项消息与删除日志在同一个 SQLite 事务中提交。合并使用记录的 SHA，目标为当前检出的具名分支；detached HEAD 会拒绝。普通 Git 拒绝、成功 abort 的冲突仍可直接重试；日志落库异常或 abort 失败则保留证据。

启动对账直接读取所有日志，不受频道列表的 100 条上限影响，只修改数据库。能够证明已合并时补记 `merged`，明确尚未合并且原目标未变化时恢复 `waiting_pr`；不确定时标记 `failed`，在频道系统消息保留原目标、双方 SHA、阶段和工作区，提示 `MERGE_RECOVERY_REQUIRED`。未结日志会阻止合并、关闭、删除、恢复和新指令，避免覆盖证据。人工检查并处理 Git 现场后，可在频道点击「重新对账」，或调用 `POST /api/teams/channels/:roomId/recover`，无需重启。接口返回 `outcome`（`merged`、`retry`、`unresolved`、`unchanged`）及最新频道记录；只处理指定频道，重复请求合并，忙碌/互斥操作返回 409。对账不执行 Git 合并、abort、清理、模型调用或历史通知重放。已确认清理完成才移除资源引用，否则保留工作区路径供检查。

同频道的重复结项复用一次执行；合并、关闭、删除、在线对账和 PR 同步相互排斥。仍有 worker 或工具收尾时拒绝合并；关闭/删除会请求停止并等待该频道所有工作结束，再清理资源。暂停后立即恢复也会等待旧 worker 退出。结项期间不能发送新指令、取消或恢复；操作、启动对账和最后的状态/消息持久化均参与保活与服务关闭等待。不同频道继续独立推进，同仓库 Git 合并仍经过共享的串行入口。清理失败会保留资源记录并写入结项消息；删除失败则保留频道，允许处理原因后重试。

关闭和删除使用独立 `team_closure_journal`（同样 FULL 同步），先持久化操作意图，再清理资源，最后记录 `cleaned`。关闭状态、结项消息和移除日志原子提交；删除频道、子讨论、关联消息与 PR 同步记录，以及移除日志也在同一事务中提交。删除还等待产物和成员履历清理完成，履历文件通过临时文件替换，错误不再忽略。

启动遍历全部关闭/删除日志：`cleaned` 只补齐数据库结项；`prepared` 的关闭恢复为 `closed`、删除恢复为 `failed`（已有 `closed`/`merged` 终态保留），保留资源引用、日志和去重系统提示 `CHANNEL_CLEANUP_REQUIRED`。启动不重放 Git 或文件删除。未完成清理时禁止执行新指令、恢复、合并和 PR 同步；检查现场后显式重试原关闭或删除接口即可续接，关闭也可转为删除。频道快照的 `recovery` 包含操作、阶段和保留资源；本地合并还包含原目标与双方 SHA。待恢复频道即使已归档或旧于最近 100 条，也保留在侧栏并标注「待恢复」。Web 提供「继续关闭清理」和再次确认删除的入口；关闭清理重试也可调用 `POST /api/teams/channels/:roomId/settle` 的 `closed` 操作。已确认的远端关闭不在清理重试时重发。

清理重试会检查 Git worktree 注册与分支：已删除的工作区/分支允许跳过；已被用户重新创建的非注册目录、分支不匹配、锁定工作区或不可用仓库会保留现场并失败，不以递归文件删除绕过 Git。不能保证与外部 Git 客户端并发操作的原子性。

合并结项（本地分支、远端 PR 和启动/在线合并对账）会把逐成员履历待办写入 `team_worklog_outbox`，与频道终态和结项消息在同一事务提交。待办保存当时的成员、标题、项目、PR、时间和摘要，文件成功写入后才确认。`worklog.jsonl` 按频道和合并结果去重，检查全部历史，使用同步刷盘的临时文件原子替换，保留既有记录；进程在文件写入后、待办确认前退出，重启也不会重复追加。关闭操作沿用原行为，不新增合并履历。

启动补记遍历全部待办，不受最近 100 个频道限制。正常结项立即尝试，运行期间每 45 秒随现有 PR 检查重试（即使没有打开的 PR），也可通过频道恢复接口或重复合并结项请求立即重试。单成员文件错误不会阻止其他成员补记，也不会把已合并频道改成失败；频道显示去重的 `WORKLOG_RECOVERY_PENDING` 原因，全部补记成功后保存完成消息。补记不调用模型、Git 或重发外部通知。删除意图一旦持久化就暂停该频道的补记，避免重新创建已清理文件；成功删除在事务中一并移除待办。永久文件错误需要先修复目录、权限或磁盘空间；待办本身不阻止服务正常退出，下次启动继续尝试。

带反馈的合并/关闭将当时的反馈、频道标题/目标与结果写入 `team_culture_outbox`；本地关闭与关闭意图原子提交，本地 Git 合并和远端 PR 操作在执行前保存反馈，仅在频道到达对应终态后应用。待办依次记录待生成、已开始生成、生成结果和完成确认。生成结果先落库再写 `culture.md`，完成确认与频道提示原子提交；重复结项/清理不会再次调用模型，也不会替换已接收的反馈。没有反馈的结项不创建待办。

启动、原有 PR 轮询周期和在线对账会补记规则，不调用模型或重放外部通知。若进程在模型生成期间退出，模型可能已处理请求，因此恢复不重发；关闭反馈沿用原有确定性回退，把已保存的原因记为避免方向，合并反馈没有已保存的规则则不推断新的原则。完整原反馈保留在待办/完成记录中；已保存的生成结果精确复用。规则写入前重新读取当前内容，保留模型等待期间其他频道或用户提交的更改，按条目去重、沿用 80 行上限，以 fsync 临时文件替换避免半文件。读取权限/IO 错误不会被默认内容掩盖。

规则文件或确认暂时失败不撤销已完成的结项，频道显示去重的待补记提示，修复文件权限/磁盘后自动重试；完成也有明确提示。生成中的任务沿用结项互斥与服务关闭等待，周期重试不会抢占生成。待办不让服务无限保活，重启继续补记；删除意图阻止待办应用，成功删除清除待办和完成记录，但已经沉淀到团队共享宪章的规则继续保留。

履历和规则保证针对升级后的持久化记录，不追溯没有待办/日志的历史缺失，假定一个服务拥有数据库；不提供与外部进程同时编辑 JSONL/Markdown 的事务锁。规则去重基于当前文件的条目内容，文件写入后但确认前若被外部删除该条目，补记会重新加入。真实断电仍依赖 SQLite、文件系统和目录替换的持久化结果。外部通知尚无持久化补记，异常退出时仍可能缺失。远端 PR 操作到本地关闭意图写入之间的中断仍由 GitHub 状态轮询对账；远端合并的本地清理沿用原流程。底层工具不响应取消时，关闭/删除会继续等待，不会提前销毁工作区。回退代码前应先处理未结日志、履历和规则待办；新增表可保留，旧版不会识别它们。

## AlphaCode 内部集成入口

运行时默认将命令 stdout / stderr 保存到 `<databasePath>.artifacts.db`，与正式会话库、`.context.db` 摘要检查点分开管理。工具结果携带 `context://` 引用，模型可用只读 `read_context` 按 UTF-8 字节分页回读日志或摘要引用的原始消息。引用限定在当前 namespace / sessionId，重启恢复后仍有效；删除会话同时清理产物并阻止旧连接写回。命令每个通道最多采集 8 MiB，超出标记不完整；单会话保存限额为 128 MiB / 10,000 项，失败以 `artifactStorage` 返回，不改变执行事实。详见 [Artifact](../../packages/artifact/README.md) 与 [Context](../../packages/context/README.md)。

内置文件工具生成的文档也保存到同一产物库。运行时校验快照、工具结果及写入版本后，在后续模型输入中将 `create_file.content` 替换为 Artifact 引用；超过 1024 字符的 `edit_file.oldText/newText` 使用正式消息引用，以便恢复精确编辑参数。原始会话归档保留全部输入，带 provider continuation 的消息保持原样。文档链接在浏览器打开或下载快照，应用内不提供预览，普通文件路径链接则按对应回复之前的最后一次文件写入查找版本。快照保存失败时使用当前文件，不拿旧版本代替；旧会话没有快照的链接继续读取项目文件。

### 会话内实时监听（`monitor`）

启用 `backgroundCommands` 且未禁用 `monitorCommands`（或环境变量 `ALPHACODE_DISABLE_MONITOR` / `CLAUDE_CODE_DISABLE_MONITOR`）时，`@alpha/tool-bash` 额外暴露独立的 `monitor` 工具。工具调用启动后台子进程并立即返回回执；匹配 `matchPattern` 的 `stdout` 行经防洪合批后分配单调序号 `seq`，运行中经 `beforeModel` 注入、空闲时经 `SessionWakeupManager` 以 `trigger.kind = "monitor"` 队列唤醒，双路径通过 `isEventPending` / `markNotified(taskId, seq)` 精确去重（见 [formal-verification.md](../../docs/formal-verification.md) `MON-1..4`）。监听默认 5 分钟、交互上限 30 分钟（`alphacode exec` / `review` 上限 10 分钟），到期发一次 `monitor_expired` 通知由模型按需重新挂载；权限与 `run_command` 等价，不跨热更新或重启迁移子进程。

| 入口 | 用途 |
| --- | --- |
| `@alpha/alphacode-app-server/client` | 原生客户端连接、发现服务、HTTP/SSE、Chat 适配器 |
| `@alpha/alphacode-app-server/contracts` | Chat 状态与界面所需类型，无运行时依赖 |
| `@alpha/alphacode-app-server/protocol` | 协议版本与 SessionView 等 wire 类型 |
| `@alpha/alphacode-app-server/config` | 应用配置类型 |
| `@alpha/alphacode-app-server/settings` | 全局配置读取、校验与默认值 |
| `@alpha/alphacode-app-server/errors` | 配置错误与稳定错误码 |
| `@alpha/alphacode-app-server/testing` | 仅供 AlphaCode 集成测试使用的业务工厂 |

这些入口服务于同一 AlphaCode 产品的客户端集成。生产 CLI 通过 `/client` 连接服务，组件仅消费 `/contracts`；业务工厂没有根导出，lint 禁止生产 CLI 导入 `/testing`。基础包和其他应用不能反向依赖本服务。Web 继续使用同源 API，不加载 Bun、SQLite 或服务端实现。[AlphaCode App](../alphacode-app/README.md) 使用 Electron 承载同一 Web 界面，主进程通过 `--ensure` 发现服务，读取私有 descriptor 并转发 HTTP/SSE；凭证不进入渲染器。`--ensure` 复用原租约与服务发现逻辑，CLI 和桌面不会创建各自的 Agent owner。

```ts
import { ensureServer, createNativeClient } from "@alpha/alphacode-app-server/client";

const descriptor = await ensureServer(databasePath);
const client = createNativeClient(descriptor);
const info = await client.request("/api/info");
```

源码开发使用 `alpha-source` 导出条件；默认导出指向 `dist`。本次独立化仍针对 monorepo：后台更新依赖仓库布局、Bun 和 workspace 依赖，Web 静态资源来自 `apps/alphacode-web/dist`。尚未制作可脱离仓库分发的桌面 sidecar 安装包。

## 兼容与验证

输入框按钮栏显示上下文用量，点击或悬停可查看系统提示词、工具定义和对话消息的分组。服务端按最近一次实际模型请求的 UTF-8 序列化字节数除以 4 估算 token；包含投影后的工具调用和结果，不包含未发送草稿、排队消息、本次回复或会话标题生成。它不是计费累计用量，也不是模型 tokenizer 的精确结果。首次请求前显示未统计；已统计的聚合值随会话保存，不向前端暴露提示词内容。

窗口数值于 2026-11-13 核对 [OpenAI 官方模型文档](https://developers.openai.com/api/docs/models/gpt-6.1-sol)：`gpt-6.1-sol` / `openai/gpt-6.1-sol` 的 API 窗口为 1,050,000；`codex/gpt-6.1-sol` 使用 Codex 默认值 500,000。代理可能限制或调整窗口，可在全局 `config.yaml` 中覆盖，并通过 CLI 重新登记项目配置：

```yaml
model:
  id: codex/gpt-6.1-sol
  contextWindow: 500000
```

未知模型未配置上限时显示“未知”，仍可查看估算用量。修改 `ADK_MODEL` 为其他模型时不会沿用原模型的配置上限。该指标仅用于展示，不改变模型请求、自动压缩或截断对话。

数据库路径、namespace、归档格式、协议 v2、鉴权和请求去重规则保持不变。已有活跃服务仍可复用，不会因目录迁移强行接管。完整退出后，新客户端从本应用启动服务。API 与一致性约定见 [协议文档](src/server/README.md)。

```powershell
bun --bun run nx run-many -t build,typecheck,lint,test --projects=@alpha/alphacode-app-server,@alpha/alphacode
```

测试使用本地 HTTP、临时 SQLite 和离线模型夹具，覆盖独立进程启动、CLI 共享、流式快照、审批、恢复、队列与后台更新，不访问真实模型。

源码变化由 supervisor 自动检测，在生成、审批、队列和保存完成后交接运行状态。新代码加载或恢复失败时继续使用原 worker，并按 5 / 10 / 20 / 30 秒退避自动重试（实际时间受检查周期影响）；后续源码修改会立即进入新一轮检测。页面不提供更新操作。前端开发使用 `bun run dev:web` 或 `bun run dev:app`，由 Vite 独立处理 HMR，不依赖后端版本轮询或手动刷新。

为迁移前已经运行的 CLI/supervisor 保留 `apps/alphacode/src/server/main.ts` 和 `worker.ts` 转发入口，防止旧进程因入口被移动而持续更新失败。旧 supervisor 的监视目录仍由启动时确定；完整退出并重新启动 CLI 后，新 supervisor 使用 App Server 的目录监视后续后端改动。前端 Vite 热更新不受此限制。
