# Alpha 自主迭代续接记录

## 当前轮次：2026-12-10，同会话 SSE 多客户端编码复用

- **状态：实现与验证完成，本轮结项。** 在指定目录 `C:/Users/ziyang/project/alpha` 接续基线 `601bedd`；T3 初查仅本轮活动，无适用 AGENTS.md。用户 `teams.test.ts` 和六份 HTML 原型保留，不改落后的 T3 worktree。
- 接续上一轮 P1。真实 HTTP 红测试复现四客户端五更新序列化 20 次（预期 5）。实现一次同步通知内按范围/投影 key/事件 ID 复用完整编码帧；仅会话路由显式启用，不缓存跨通知状态。每连接背压、存活、延迟 pull/重连保持独立；投影/编码失败清理该连接，不阻断其他订阅。
- 三轮真实 HTTP 基准（12 客户端/1 MiB 正文/40 更新）：序列化 **480 → 40**，同步通知中位 **19.1619 → 2.3047 ms**，全部客户端投递等待中位 **58.0121 → 48.2652 ms**；各客户端均收到 40 更新，总字节量保持 503,692,464。总进程 CPU 范围重叠，不声称稳定 CPU、RSS 或浏览器渲染收益。[详细测量与边界](session-fanout-iteration.md)。
- 新增 7 项回归，专项 **16 pass / 0 fail、287 assertions**。首轮新测试索引类型错误已修；最终 Nx build/typecheck/lint **11 个含依赖任务成功、退出 0，0 errors / 55 既有 warnings**。最终完整服务端 **412 pass / 0 fail、59 文件、4349 assertions、364.25 秒、退出 0**。日志 `.nx/autonomous-fanout-{red,targeted,checks-final,full}.log`。
- 本轮范围：server/{server,snapshot-streams}、两份专项、bench/session-fanout.js、两份 README、本记录及两份 SSE 记录，**仅本轮 10 文件本地提交**。`git diff --check` 通过。无协议/schema/依赖/Web 变化，无外部发布、模型调用或真实数据库操作。
- 下一轮 P1：长历史 token/tool 高频更新的全量传输成本，先用可重复流式负载衡量字节与状态新鲜度，再选择有界合并或兼容增量；P2：Teams 分频道通知范围。不要重复会话恢复、列表/搜索缓存或本轮通知内编码复用。回退本轮 `perf(server): share session snapshot encoding within notifications` 即可，无数据清理。

## 上一轮：2026-12-10，Web 会话创建恢复

- **状态：实现与验证完成，本轮结项。** 目录 `C:/Users/ziyang/project/alpha`；与上一轮协调后接续服务端提交 `6486c90`，只改 Web 与两份迭代记录。无适用 AGENTS.md；用户 `teams.test.ts` 与六份 HTML 原型保留。
- 设置页新增可搜索、默认折叠的会话创建恢复区。按需分页发现 pending，手动检查 Git 证据及原因，明确续接原会话；成功显式打开，不自动导航或发送消息。原工作区/分支和错误保留，失败强制重检，busy/blocked/deleted 不提供续接。
- 新增 **13 项恢复集成通过**，覆盖原会话打开、重复提交、未知结果、分页失败、卸载/重挂载及过期诊断。冻结代码完整 Web **363 pass / 0 fail，60文件、83.33秒，退出0**；最终 Nx Web build/typecheck/lint/i18n-check 共7项含依赖任务通过，0 lint errors / 28既有warnings。日志 `.nx/autonomous-creation-web-{targeted,full,final-checks}.log`。
- 当前范围：`apps/alphacode-web/src/features/{sessions/api.ts,settings/{settings-page,session-creation-recovery}.tsx}`、settings 双语资源/类型/审阅戳、独立专项、Web README 和 [详细记录](session-creation-recovery-web-iteration.md)。仅本轮11文件本地提交。**下一轮 P1：SSE 同会话长历史、多客户端可重复规模测量**，再判断共享投影或增量的收益。恢复服务端及 Web 入口已完成，不重复改造。P2：后续有浏览器验证任务时补窄屏长路径与实际键盘检查。
- 独立源码审核及设计一致性检查通过；沿用现有组件/语义 token，未做浏览器视觉验证。技能 launcher 下载失败；已直接读取 Web 子目录 PRODUCT/DESIGN，旧文档漂移未修改。回退本轮 `feat(web): recover interrupted session creations from settings` 即可；无数据/依赖/schema 变更。无性能收益主张、外部发布或用户服务重启。

## 上一轮：2026-12-10，创建中断诊断与显式续接

- **状态：实现与验证完成，本轮结项。** 工作目录 `C:/Users/ziyang/project/alpha`；已与上一轮协调，待 SSE 提交 `b9c71f4` 后才接共享路由和文档。无适用 AGENTS.md，保留用户 `teams.test.ts` 与六份 HTML 原型。
- 实现创建收据有界游标分页、只读 Git 原因诊断、按持久化标识显式续接。复用原创建 single-flight、项目准入、删除抑制和关闭等待，不要求用户保留原请求参数，不创建/重建/删除 Git 资源。诊断与原自动恢复共用同一证据检查。
- 新增独立 `session-creation-recovery.test.ts`，原实现四项失败；另用 SQLite trigger 复现初始化成功/收据写失败时在线重试跳过 Git 核对（期望 409，实际 200），已修复 pending 内存会话的快速路径。最终新旧创建/工作区专项 **29 pass / 0 fail，323 assertions**（`.nx/autonomous-creation-diagnostics-targeted-final.log`）。
- Nx build/typecheck/lint 最终 **11 项成功、退出 0，0 errors / 原有 55 warnings**（`.nx/autonomous-creation-diagnostics-checks-final.log`）。初轮夹具未在重启前清理注入的登记目录阻塞，已修正；新增两处非空断言警告已清除。发现收据快速路径问题后核验 PID/父进程并停止仅本轮测试树；冻结源码后完整服务端 **405 pass / 0 fail，59 文件、4201 assertions、362.27 秒、退出 0**（`.nx/autonomous-creation-diagnostics-full-final.log`）。
- 范围：runtime/session-worktree、server/{session-creation,session-creation-recovery,server,protocol}、新专项、两份 README、本记录及 [详细续接记录](session-creation-recovery-iteration.md)。暂不修改 Web。无性能收益主张、模型调用、发布或用户服务重启。
- `git diff --check` 通过，仅本轮 10 文件本地提交。下一轮已独立开始 Web 维护面板及 `docs/session-creation-recovery-web-iteration.md`，约定本轮提交后再更新总记录，未纳入本轮提交/验证。P1 收尾该 Web 面板：展示待恢复列表/原因并显式续接；P2 SSE 同会话长历史规模测量。诊断不是外部 Git 事务锁，无计划的旧请求仍需人工检查，不强制接管。
- 回退：整体 revert 本轮 `feat(sessions): diagnose and resume interrupted creations`，保留 pending 查询索引即可，无需清理收据或工作区。

## 上一轮：2026-12-10，SSE 范围通知与轻量心跳

- **状态：实现与验证完成，本轮结项。** 指定工作目录 `C:/Users/ziyang/project/alpha`，基线 `8d371d4`；无适用 AGENTS.md，T3 仅本轮活动。保留原 `teams.test.ts` 修改和六份 HTML 原型，不改旧 T3 worktree、不重启用户服务。
- 接续上一轮 P1；真实 HTTP 基准复现 9 个会话/18 客户端/128 KiB 历史/40 次单会话更新导致 640 份无关快照、84,385,280 bytes。原实现新增 HTTP 隔离回归失败（预期 1 份、实际 11 份）。
- 实现按会话及 Personal/Teams/Trace 分组通知；全局观察者和跨范围配置广播保留。抽取快照流管理，15 秒注释心跳、消费者独立背压、积压只记录 dirty 并在恢复后投影最新状态；删除/关闭释放监听和计时器。补齐重命名/回退/worktree 管理锁获取释放及项目删除失败后的通知，修复过去依赖心跳纠正的 canQueue 过期；正常与失败路径均回归。无协议/schema/依赖变更。
- 三轮独立前后基准：无关帧/字节均降为 0，两个活跃客户端各收到全部 40 更新；同步通知中位 0.8513 → 0.0927 ms，投递等待中位 5.1919 → 1.8199 ms，整段进程 CPU 中位 391 → 78 ms。后者包括客户端与 GET，不是独立序列化 CPU；没有浏览器渲染、RSS 或真实网络收益主张。详情与复现见 [SSE 迭代记录](session-events-iteration.md)。
- 服务端新增专项 9 项通过；Web SSE 4 pass（含新增心跳 watchdog）；桌面代理/协议 13 pass、142 assertions。服务端 Nx build/typecheck/lint 11 个含依赖任务成功、退出 0，0 errors / 原有 55 warnings；Web 测试类型检查及单文件 lint 通过。
- Web 本机 Node 26 原生 localStorage 与 jsdom 冲突，进程内关闭 experimental-webstorage 后通过；没有修改全局工具链。初次测试夹具缺失字段及类型问题已修。初次失败 Nx 汇总后未退出，仅核验并结束本轮 PID，最终 Nx 正常退出。
- 首轮全量 395 pass / 1 fail，仅新删除测试误把 HTTP chunk 当整帧；已修正排空后验证 EOF/404，并保留原生连接更新共享配置的广播。完整重跑 **397 pass / 0 fail，58 文件、4098 assertions、351.49 秒，退出 0**（`.nx/autonomous-sse-full-final.log`）。此后新增管理锁释放回归先失败，再补齐通知；最终相关路由/SSE 五文件 **65 pass / 0 fail，705 assertions、22.94 秒，退出 0**（`.nx/autonomous-sse-final-routes.log`），Nx build/typecheck/lint 再通过。明确全量结果早于最后锁通知补丁，补丁由最终专项覆盖。
- 本轮只本地提交 11 文件：服务端 server/snapshot-streams、三份测试/夹具、bench/session-events.js；Web session-stream 测试；两份 README、本记录与 SSE 记录。最终 diff 检查通过。下一轮在本轮收尾期间新增独立恢复测试/文档，已协调共享路由待本轮提交后接入；未纳入本轮暂存或测试结论，server.ts 管理锁补丁仅更新原已暂存 blob，保留工作树。
- 边界：一帧限制为应用 ReadableStream 队列，不含 Bun/OS 网络缓冲；同会话多客户端仍分别序列化完整快照，Teams 尚未细分频道，全局列表仍接收所有变化。无外部发布。
- 回退：整体 revert 本轮 `perf(server): scope snapshot events and send lightweight heartbeats`，不需要数据清理。下一轮 P1：尚不确定的 worktree 创建提供只读诊断及明确人工续接；P2：同会话长历史/多客户端或 Teams 频道规模基准后再考虑缓存/增量。

## 上一轮：2026-12-10，worktree 创建中断恢复

- **状态：实现与验证完成，本轮结项。** 工作目录 `C:/Users/ziyang/project/alpha`，基线 `0bdd601`；开始时仅本轮 T3 活动，无适用 AGENTS.md。保留原 `teams.test.ts` 状态、六份 HTML 原型和运行中的用户 CLI/服务，未修改 T3 旧 worktree。
- 范围：`src/runtime/session-worktree.ts`、`src/server/{server,session-creation,storage}.ts`、`test/{session-creation,session-worktree}.test.ts`、服务端 README 和本记录，共八个文件，仅提交本轮范围。
- 已复现真实登记写失败并重启后原请求永久 409（`.nx/autonomous-worktree-recovery-red.log`）。新增 SQLite FULL 持久化的 worktree 创建意图，先落盘规范路径、分支、原仓库/提交再执行 Git。原请求重试只读核对 Git 注册/路径/分支/数据目录/祖先关系，证据一致则补登记并接回原 ID；不重复 Git 创建，不动用户提交和文件。登记文件写成功后才发布内存记录，修复同进程失败重试绕过核对的问题。
- 新增 6 项回归并更新原失败场景：真实登记 IO 失败、在线修复、六路并发单次初始化、用户提交及未跟踪文件、独立 Bun 进程在 Git 前/后退出、意图 SQLite 写失败、项目删除禁止恢复，以及空格/中文目录、锁定、detached HEAD、错误仓库/分支和无关历史。创建专项 **15 pass / 0 fail，144 assertions**；Worktree 专项 **7 pass / 0 fail，78 assertions**。
- Nx build/typecheck/lint **11 个含依赖任务成功，退出 0**，0 errors / 原有 55 warnings（`.nx/autonomous-worktree-recovery-checks.log`）。专项日志：`autonomous-worktree-recovery-targeted.log` / `autonomous-worktree-recovery-runtime.log`。冻结代码后完整服务端 **389 pass / 0 fail，56 文件、3961 assertions、341.94 秒，退出 0**（`.nx/autonomous-worktree-recovery-full.log`），涵盖本轮恢复、既有 Teams/个人任务生命周期、跨端 HTTP/SSE、服务更新及工作区流程。`git diff --check` 通过。无 Web 修改，未重复 Web 全量。
- 无 Web/依赖变化。已有 Web 同页失败重试复用 requestId，直接获得恢复行为，不增加重复按钮。旧无标识 API 保持不变；未访问真实数据库、调用模型、重启用户服务或推送发布；无性能提升主张。
- 边界：资源不存在、证据不符、旧请求没有意图、或只记录意图尚未执行 Git，仍保留现场并报中断，需要人工检查；没有强制重建/接管入口。单服务所有权，不承诺与外部 Git 操作的事务锁或物理断电一致性。恢复表随收据保留，不自动过期。
- 回退：整体 revert 本轮 `fix(sessions): recover interrupted worktree creation from durable intent`；旧版忽略 `session_creation_worktrees`，无需数据迁移或清理，但会重新拒绝未登记 worktree 的中断重试。
- 下一轮 **P1：SSE 大会话/多客户端规模测量**。代码线索：`server.ts` 的 `changed()` 遍历全局 listeners，单会话 `/events` 也订阅这个集合；`stream()` 每次 flush 都 `JSON.stringify(value())`，15 秒 heartbeat 也触发完整快照。已有 `desiredSize`/highWaterMark=1 背压，不要宣称没有背压。先测另一会话增量导致无关客户端的字节量、序列化 CPU/响应时延及慢消费者行为，再决定事件范围过滤或序列化复用；本轮未实施或主张 SSE 性能收益。P2：给仍不确定的旧 worktree 创建提供只读诊断与人工恢复入口。列表/搜索缓存及有证据的新创建恢复已完成，不重复改造。

## 上一轮：2026-12-10，会话搜索有界缓存

- **状态：实现与验证完成，本轮结项。** 工作目录 `C:/Users/ziyang/project/alpha`；开始基线 `36679f3`，等待上一轮 `1dc10af` 提交后接入路由。无适用 AGENTS.md，保留原 `teams.test.ts` 与六份 HTML 原型；未修改落后的 T3 worktree。
- 证据：重复搜索大部分耗时来自完整归档读取/校验。新增可选 SQLite 条件读取（同事务绑定连接/作用域/data_version/revision 令牌）、服务级最多 512 条/32 MiB 计费文本缓存、完整工具与实时消息合并、取消让出点及关闭释放。保留搜索语义与自定义 Store 回退，无 schema/依赖/Web 改动。
- 首版 LRU 超容量扫描抖动，实测没有收益；最终稳定准入并补回归。300 会话、53,951,970 bytes：真实 HTTP 9 次重复搜索中位 **220.96 → 18.81 ms（减少约 91.5%）**。外部写入会失效重建，不宣称冷扫描或持续写入收益；缓存为文本计费估算，不是进程 RSS 限额。
- 新增 4 项 Session + 7 项搜索回归。完整 Session **65 pass / 0 fail**；新旧搜索及整个 server.test.ts **49 pass / 0 fail，475 assertions**。Nx build/typecheck/lint 11 个含依赖任务通过并退出 0，0 errors / 55 条既有 warnings；Session 独立类型检查通过。详情见 [搜索迭代记录](session-search-iteration.md)。
- 仅本地修改和提交，无推送/发布/真实模型/用户数据库操作。回退本轮 `perf(search): cache bounded versioned archive projections` 即可，无数据清理。复现 `bun apps/alphacode-app-server/bench/session-search.js`，分别追加 `--indexed` / `--http`。
- 下一轮：**P1 不确定 worktree 创建的显式恢复入口**；P2 SSE 规模测量。搜索热路径已完成，不重复列表或搜索缓存；冷搜索/超大归档同步解码保留为有测量依据后再推进的边界。

## 上一轮：2026-12-10，首次会话创建幂等性

- 工作目录 `C:/Users/ziyang/project/alpha`，接续基线 `36679f3`；Teams 上一轮已结项。无适用 AGENTS.md，保留 `teams.test.ts` 既有修改和六份 HTML 原型。
- **状态：实现与验证完成，本轮结项。** 本轮仅提交自己的 16 个文件：服务端创建路由/收据与专项、Web API/workspace/reload-drafts 与首次发送/项目测试、双语错误/types/review、两端 README 和本记录；保留用户原改动及下一轮独立搜索代码。
- 已复现丢失创建响应后并发重试得到六个不同 ID，旧代码两项回归失败（`.nx/autonomous-creation-red.log`）。新增 `session-creations.db`，仅保存创建标识/参数 hash/项目与会话身份/时间/状态；FULL 同步预留后创建，完成保存收据。同标识同参数并发合并并返回当前快照，异参数 409；保持旧无标识 API 行为及 201 状态码。
- 重启后恢复同一未发送草稿，已有归档则恢复最新对话和设置；不持久化草稿正文、不自动发消息、不让空草稿进入历史。默认工作区身份固定到第一次请求，不随全局配置变化。删除会话和移除项目先标记，旧请求 410；保留收据防止延迟重放。创建覆盖项目删除准入及服务关闭等待。
- 隔离会话登记后复用相同目录/分支和用户文件；已知 Git 前置校验失败可修正后重试。Git 结果不确定且没有持久化资源证据时明确拒绝盲重试，保留现场；外部删除未清理的隔离目录时返回 WORKTREE_NOT_FOUND，不回落主仓库执行。
- Web 创建标识跟随草稿与现有开发热更新恢复，导航/编辑/重试不改标识；Worktree 同页同项目/名称的失败重试复用，成功后新建用新标识。首次创建后仍先完成所选设置再发消息。新增中英冲突、删除和不确定结果提示，无依赖变化。
- 最终服务端专项 **11 pass / 0 fail，88 assertions**（`.nx/autonomous-creation-targeted-final.log`），含真实 Git、普通/隔离两种独立 Bun 进程退出、真实登记落盘失败、六路并发、重启、默认目录改变、删除抑制、原设置及已保存对话恢复、legacy API 和准入/关闭等待。Web 首发专项 **11 pass**（`.nx/autonomous-creation-web-final.log`），另将恢复键的正例纳入最终全量；Worktree 既有专项 3 项通过。
- 两端 build/typecheck/lint 通过（最终直接 Bun 包脚本六项均退出 0，`.nx/autonomous-creation-final-validation.log`），0 errors，服务端 55/Web 28 条既有 warnings，无新增。Nx 14 个含依赖任务汇总成功，但父 Bun 汇总后不退出，仅结束核验过 PID/父进程/命令的本轮残留。初次新增测试两处 nullable ID 类型错误已修。中英 i18n types/review/check 全通过（`.nx/autonomous-creation-i18n.log`），保留原 147 warnings、39 exceptions。
- **最终完整服务端 376 pass / 0 fail，55 文件、3824 assertions、396.63 秒，退出 0**（`.nx/autonomous-creation-server-verified.log`）。**最终完整 Web 349 pass / 0 fail，59 文件、142.04 秒，退出 0**（`.nx/autonomous-creation-web-verified-final.log`）。最终 Worktree 并发旧回执只清除自己的重试键，防止清掉下一次创建；补完后 Web build/typecheck/lint 与全量均重新通过（`.nx/autonomous-creation-web-final-checks.log`）。`git diff --check` 和暂存范围检查通过。
- 验证过程：Web 初轮 346 pass / 3 fail 均为 projects.test.tsx 旧请求体断言（原来期望 `{}`，现在携带 requestId），已改为继续验证省略 projectId 并要求 requestId。服务端初轮因最后补 worktree 丢失防护断言读取了已加载旧模块而失败，已停止核验身份的本轮旧测试进程并冻结代码完整重跑。最终均通过，无跳过测试或真实用户数据操作。后续轮次先做独立搜索测量，约定等待本轮结项再接服务端路由及共享文档。
- 边界：单服务拥有数据库，不承诺跨服务或 Git/归档/收据的跨存储事务；没有物理断电/真实模型/真实数据库操作、性能收益主张、推送发布或服务重启。普通浏览器刷新仍不保证保留重试键和草稿；CLI connect/fork 无本轮新保证。无法确认的 Git 创建还需人工检查；收据不自动过期，需随服务目录备份。
- 回退：整体 revert 本轮 `fix(sessions): make session creation retries idempotent`，旧版忽略新增收据数据库；回退后不保证创建去重。不要删除真实收据、数据库或工作区。
- 下一轮先收尾已启动的独立搜索优化（`docs/session-search-iteration.md`），本轮提交后可接搜索路由。后续 P1 不确定 worktree 创建的显式恢复入口（Git 完成但资源注册未落盘时仍拒绝盲重试）；P2 SSE 规模测量。不要重复创建收据、Teams outbox 或会话列表摘要缓存。

## 上一轮：2026-12-10，Teams 反馈沉淀恢复

- 工作目录 `C:/Users/ziyang/project/alpha`，基线 `54c149f`；初查 T3 仅本轮活动，无适用 AGENTS.md；保留 `teams.test.ts` 既有状态和六份 HTML 原型。
- **状态：实现与验证完成，本轮结项。** 修改 `teams/store.ts`、`taste.ts`、`coordinator.ts`，新增 `culture-recovery.ts` 和 `teams-culture-recovery.test.ts`，更新服务端 README。下一轮已开始独立会话创建幂等性，双方约定避开对方文件和共享暂存区，本轮仅提交自己的七个文件。
- 已复现关闭终态提交后进程退出导致反馈丢失、并发模型生成覆盖规则，两项旧代码测试均失败（`.nx/autonomous-culture-red.log`）。
- 已实现反馈/生成结果持久化、无模型的重启补记、读取最新规则后原子替换、删除抑制、周期重试和去重完成提示。最终 14 项专项已通过（103 assertions），覆盖真实离线模型协议、生成时互斥和服务退出等待。build/typecheck/lint 已通过，0 errors / 55 条既有 warnings。
- 实现细节：新增 `team_culture_outbox`，保存原反馈/频道快照，pending → generating → ready → done；本地关闭与关闭意图同事务，Git/远端 PR 操作前保存反馈。终态匹配才生成/应用，生成结果先落库、文件后写入，完成提示与确认同事务。保留 done 收据阻止重复结项重新生成，删除频道时清除收据。
- 恢复不重复模型调用：已保存结果原样复用；未保存结果的关闭用原反馈回退，合并仅归档反馈、不推断原则。写文件前重读最新 culture，保持原 80 行上限和条目去重，fsync 临时文件后替换；读权限/IO 错误不再伪装成默认文档。无新依赖，无 Web 修改。
- 专项包含五个独立 Bun 子进程退出位置（关闭意图、终态、模型认领、生成结果、文件替换）、并发模型与人工编辑、真实 20ms 周期补记、写入/确认失败与事务回滚、删除抑制、超过 100 频道、真实离线模型请求期间互斥和关闭等待、NONE 结果不重写。
- 工程验证日志：`.nx/autonomous-culture-targeted-final.log`（14 pass / 0 fail，103 assertions，8.30 秒）、`.nx/autonomous-culture-final-checks.log`、`.nx/autonomous-culture-final-types-lint.log`、`.nx/autonomous-culture-build-final.log`。初次 Nx 依赖构建/typecheck 通过，测试空函数触发两项 lint 错误已修；Nx 汇总后未退出，只结束核对过 PID/父进程/命令的本轮残留 Bun，后续直接跑现有 Bun 包脚本均退出 0。新增 fetch 替身的类型/unused 问题也已修复，最终无新增警告。
- 最终完整服务端 **365 pass / 0 fail，54 文件，3736 assertions，332.90 秒**，退出 0（`.nx/autonomous-culture-full-verified.log`）；覆盖新专项、真实 Git/独立进程崩溃、Teams HTTP、个人调度恢复、独立服务、升级回退等。首轮全量 364 pass / 1 fail：运行中最后一处提示文案修改造成旧 store 模块与新断言混用；冻结代码完整重跑后全部通过。`git diff --check` 和暂存区检查通过。
- 边界：没有性能收益主张、真实模型或用户数据库操作、推送/发布/服务重启；假定单服务拥有数据库，不与外部文件编辑者加事务锁，物理断电未模拟。模型已执行但结果未落库时不保证恢复该输出；反馈原文保留。规则已写但确认前被外部删除时，会再加入。外部通知仍不补发，已沉淀规则不随频道删除回滚。
- 回退：整体 revert 本轮 `fix(teams): persist and recover outcome culture feedback`；新增表可保留，回退前清完待办，旧版忽略待办。不要删真实数据库或现场。
- 后续优先级：**P1 首次会话创建响应丢失的幂等性**，Web `api.ts` 的 `createSession` 未携带请求标识，服务端 `server.ts` 的 `POST /api/sessions` 每次直接 `createEntry`/创建 worktree；先写 HTTP 丢响应回归。**P2 搜索/SSE 规模测量**。Teams 履历/规则补记均已实现，不重复改造。

## 上一轮：2026-12-10，Teams 成员履历可靠补记

- 工作目录 `C:/Users/ziyang/project/alpha`，基线 `e54e679`；初查 T3 仅本轮活动，保留 `teams.test.ts` 原有状态与六份 HTML 原型。祖先与仓库未发现适用 AGENTS.md。
- **状态：实现与验证完成，本轮结项。** 修改 `src/teams/store.ts`、`coordinator.ts`、新增 `worklog-recovery.ts`、新增 `test/teams-worklog-recovery.test.ts`，以及 Teams 恢复专项测试与服务端 README。
- 独立 Bun 子进程在第一位成员文件写入后退出（86），旧实现 **0 pass / 1 fail**，重启已 merged 但后续成员履历永久缺失，日志 `.nx/autonomous-worklog-red.log`。
- `.teams.db` 新增 `team_worklog_outbox`；本地/远端合并与恢复结项把成员快照、标题、项目、PR、时间和摘要与终态/消息原子提交。逐成员确认，单文件错误不影响其他成员，完成提示与最后待办确认原子提交。
- JSONL 按频道/merged 去重，检查全部历史，临时文件 fsync 后替换；保留旧记录及畸形行，重复投递不改写已有同频道履历。启动、45 秒原有周期、HTTP 对账及重复结项均尝试补记；不调用模型、Git 或重放外部通知。失败原因与补记完成以去重频道消息呈现。
- 删除意图存在时停止该频道补记，防止清理后文件复生；成功删除在同一事务清掉待办。无新依赖、无 Web 改动；culture 蒸馏留待下一阶段。
- 最终新增专项 **7 pass / 0 fail，66 assertions**（`.nx/autonomous-worklog-targeted-final.log`），覆盖独立进程退出、部分成员失败、真实 20ms 周期重试、HTTP 补记、待办确认失败、旧履历超过 20 条、事务回滚、删除失败后重启/重试、超过 100 频道与畸形旧行保留。已有合并/关闭/在线恢复 **36 pass / 0 fail，509 assertions，70.22 秒**（`.nx/autonomous-worklog-recovery.log`），新增真实 Git 崩溃恢复履历断言。
- Nx build/typecheck/lint 最终通过 **11 个含依赖任务**，0 errors / 55 条既有 warnings，无新增警告；初次 nullable 类型错误已修复（`.nx/autonomous-worklog-checks-verified.log`）。最后的完成消息/待办确认事务调整已再次跑专项和 Nx 检查。
- 完整服务端 **351 pass / 0 fail，53 文件，3633 assertions，323.18 秒**（`.nx/autonomous-worklog-full.log`）；覆盖 Teams HTTP、真实 Git 与独立子进程、个人调度/恢复、会话与服务升级。全量运行期间最后的确认事务收口另以最终专项验证；`git diff --check` 通过。
- 本轮为可靠性改造，不主张性能收益。未使用真实模型/用户数据库，未推送、发布或重启用户服务；不提供外部 JSONL 编辑者的跨进程锁，不追溯没有日志/待办的历史缺失。永久文件错误需修复权限/目录/空间；待办不阻止服务正常退出，下次启动继续。物理断电依赖底层持久化，未模拟。
- 回退：整体 revert `fix(teams): recover member worklogs from durable outbox`；新增表可保留，回退前应先清完待办，旧版忽略它们。不要删真实库或工作区。
- 下一轮优先级：**P1 culture 蒸馏幂等补记**（持久化反馈及生成结果，避免恢复重复调用/覆盖）；**P1 首次创建丢响应的服务端幂等创建**；**P2 搜索/SSE 规模测量**。本轮履历方案不要重复实现。

## 上一轮：2026-12-10，Web 首次发送准备与回归基线

- 状态：**实现与验证完成，本轮结项。**。工作目录 `C:/Users/ziyang/project/alpha`，基线 `3c19d8d`；T3 初查仅本轮活动，保留服务端 `teams.test.ts` 与六份 HTML 原型。无适用 AGENTS.md，未使用落后的 T3 worktree。

### 问题与实际改动

- 接续上轮 P1，复跑六个失败文件，确认 **19 fail / 50 pass**（`.nx/autonomous-web-baseline.log`）。5 个草稿断言落后于“非空草稿可在侧栏找回”的现行产品行为，8 项输入框测试缺 TooltipProvider，6 项进度测试误匹配回退操作的独立读屏状态区。
- 顺着草稿首次发送检查发现实际缺陷：创建远端会话后，标题/权限/计划模式/模型/推理设置任一步失败，下一次发送直接走远端普通路径，跳过尚未成功的设置。先新增五个 HTTP 边界集成回归，在旧实现上 **5 fail / 0 pass**，证实消息以错误配置被接收（`.nx/autonomous-web-first-send-red.log`）。
- `SessionDraft.initialSetup` 跟随远端草稿保留待准备状态和未保存标题；重试复用已创建会话，逐项确认设置后才发送。切换页面、画布标签和现有开发热更新文字草稿恢复都保留此状态；恢复不会自动发送。用户可在失败后修改所选设置，已保存标题不重复提交。
- 在共享工作区同时锁住本地和远端 ID，锁覆盖创建、设置、上传、请求接收的整个过程，并在 finally 释放；多面板/导航返回期间不能抢先发送、修改设置或删除准备中的会话。失败提示归属当前远端会话，不再丢在旧本地 ID 上。
- 显式保存界面默认交互模式及关闭推理，避免被项目继承的 Plan/high 覆盖。原有请求不确定性重试继续由 SessionCommands 管理。
- 统一测试渲染器提供真实 TooltipProvider；回复进度断言限定在会话消息列表，继续检查唯一尾部指示器，保留独立读屏状态。草稿测试改为验证侧栏找回、画布关闭后恢复、尚未发送不创建远端会话。未删除/跳过失败用例。
- Web README 更新首次发送和重试边界；无新依赖、数据库迁移或服务端改动。

### 验证与边界

- 原六文件加五个新增失败重试回归：**74 pass / 0 fail**（`.nx/autonomous-web-targeted.log`）；追加锁/设置更改/默认值回归后专项 **8 pass / 0 fail**，随后又补开发热更新恢复回归。
- 完整 Web：**347 pass / 0 fail，59 文件，134.32 秒**（`.nx/autonomous-web-full.log`）。最终首次发送专项 **9 pass / 0 fail**，覆盖五类失败重试、跨导航锁定、默认值一致性、失败后修改设置、开发热更新恢复（`.nx/autonomous-web-first-send-final.log`）。
- Nx build/typecheck/lint 通过，共执行 6 个含依赖任务；测试夹具非空断言清理后再次 typecheck/lint 成功，**0 errors / 28 条既有 warnings，无新增警告**（`.nx/autonomous-web-checks.log`、`.nx/autonomous-web-checks-final.log`）。`git diff --check` 通过。
- 本轮为可靠性与验证能力修复，不主张性能收益。关键流程通过 React/HTTP/SSE 夹具及键盘交互集成测试验证，未运行真实浏览器视觉验收、真实模型或用户数据库。
- 准备状态仍属于本页草稿；只有现有开发热更新机制会短暂保存无附件文字草稿，普通刷新/应用退出不保证恢复。创建请求已成功但响应丢失的服务端幂等创建仍不在本轮范围，未把本地锁表述为多客户端原子事务。
- 回退：整体 revert 本轮 `fix(web): preserve first-send settings across preparation retries` 即可，无 schema 迁移。未推送、发布或重启用户服务。

### 后续优先级

1. **P1**：Teams 结项后的成员履历/culture 幂等补记，接续已有恢复事务，不重复实现 Git 日志或在线对账。
2. **P1**：首次创建响应丢失时的服务端幂等创建，以及独立客户端同时修改设置与发消息的准入边界；先复现后决定 API 改造。
3. **P2**：完整搜索正文扫描与 SSE 规模测量；列表摘要缓存和本轮 Web 19 项基线修复已完成，不再重复分析。

## 上一轮：2026-12-10，会话列表规模优化

- 状态：**实现与验证完成，本轮结项。** 初查主仓库 b83b540 时上一轮仍验证 Teams，因此本轮只修改独立的 `packages/adk-session`，待上一轮提交 661d7b6 并结束后更新本记录。保留既有 `teams.test.ts` 未提交修改与六份 HTML 原型；未使用落后的 T3 worktree。未找到适用 AGENTS.md。
- 问题与改动：侧栏与搜索前置列表每次都解码/复制/校验完整归档。新增最多 1,024 条的摘要缓存，仅缓存标题、状态、时间和 revision；按需读取正文，成功本地写入精确失效，外部提交整体失效，关闭释放。同一只读事务保证分页元数据和正文一致；保持旧数据库、原游标、read 校验与公开 API。
- 测量：Bun 1.4.4 / Windows，300 会话、53,946,190 bytes，9 次重复全列表扫描中位数从 **169.75 ms 到 0.99 ms**。本地更新后 1.24 ms，外部连接更新失效后 141.00 ms。仅列表阶段收益，不宣称完整搜索或冷启动改善。可运行 `bun packages/adk-session/bench/list.js` 复现。
- 验证：新增 7 项回归；最终 Session 包 **61 pass / 0 fail**（含旧 SQLite 夹具与跨进程测试）；服务端列表/项目/管理/搜索 **14 pass / 0 fail，117 assertions**；Nx build/typecheck/lint/test 成功。中途共享分页提取引入的 memory cursor 错误已修复，最终无本轮失败。
- 边界与回退：无 schema/依赖变更，无推送/发布/真实库操作；外部频繁提交或超容量扫描会重新解码。按本轮提交 `perf(session): cache bounded SQLite list summaries` 整体 revert 可回退。详细测量、日志、并发边界及复现见 [会话列表迭代记录](session-list-iteration.md)。
- 下一轮优先：P1 修复上一轮已确认的 Web 验证基线 19 项失败；P1 Teams 成员履历/culture 幂等补记；P2 完整搜索正文扫描和 SSE 规模测量。列表优化已完成，不要重复实现。

## 上一轮：2026-12-10，Teams 恢复证据、在线对账与失败重试入口

- 工作目录：`C:/Users/ziyang/project/alpha`，基线 `b83b540`。初查上一轮仍全量验证，先只改 Web；收到其提交完成消息后才接续后端与本记录。祖先及仓库未找到适用 AGENTS.md，保留六份 HTML 原型，未使用落后的 T3 worktree。
- 状态：**实现与验证完成，本轮结项。**

### 实际改动

- 频道快照增加恢复证据：操作、持久化阶段、原仓库、保留的工作区/分支，本地合并另含原目标 ref 与双方完整 SHA。侧栏保留所有待恢复频道（包含 closed 和旧于最近 100 条者），显示「待恢复」；模型频道列表也保留入口。
- `POST /api/teams/channels/:roomId/recover` 在线处理指定频道，复用只读 Git 对账与已有事务逻辑；返回 merged/retry/unresolved/unchanged，不重放 Git、不删除资源。与合并/关闭/删除/PR 同步互斥，同项请求合并，参与保活和服务关闭等待；仍有 worker 收尾则拒绝。
- Web 增加证据展开、「重新对账」「继续关闭清理」和再次确认删除入口。未恢复时禁止继续推进、新指令和交叉合并。支持失败重试、双语结果反馈、键盘与读屏提示，保留既有组件和设计。
- 频道和侧栏删除统一确认，展示服务端原始错误；HTTP 错误与 HTTP 200 中的 ok:false 均拒绝。不再吞掉失败后导航；成功也仅在仍处于原频道时返回 Alfi。暂停、继续、合并、同步错误有明确提示；操作中的重复点击和交叉提交由同步 ref 防重。
- 服务端/Web README 更新；无 schema、新依赖或外部发布。Impeccable 引擎下载失败，按技能回退读取现有 PRODUCT/DESIGN 与代码。

### 验证

- 新增服务端 4 项真实临时 Git/SQLite/HTTP 路由回归，**4 pass / 0 fail，37 assertions，5.89 秒**；覆盖旧频道可发现性、证据、操作标记和用户文件保留、只处理指定频道、重复对账告警去重、人工处理后在线恢复、合并完成、关闭清理、互斥及关闭等待。测试夹具初期缺少必填 turnsUsed/maxTurns 且清理 API 写错，已修复。
- Web Teams 与辅助函数 **16 pass / 0 fail**（新增 6 项交互/接口回归），包含真实 App 侧栏失败不跳转、确认/重复点击、成功导航、closed 清理重试、合并证据、未确定结果及失败解释。日志 `.nx/autonomous-teams-online-targeted.log`、`.nx/autonomous-teams-recovery-web.log`。
- 完整 Web **319 pass / 19 fail，58 文件，133.86 秒**。为排除本轮回归，使用 `git archive b83b540` 提取独立源码副本（位于忽略的 `.nx/teams-recovery-baseline-b83b540`，仅复用依赖），复跑全部六个失败文件：合计 **50 pass / 19 fail**，失败用例集合与本轮完全相同（Only current/Only baseline 均为空）。既有失败：8 项 TooltipProvider 缺失、6 项 status 选择器匹配多个元素、5 项未发送草稿侧栏旧断言。未为追求全绿修改无关产品行为。日志 `.nx/autonomous-teams-online-web-final.log`、`.nx/autonomous-teams-online-web-baseline.log`、`.nx/autonomous-teams-online-web-baseline-rest.log`。
- 两端 build/typecheck/lint 直接执行现有 Bun 包脚本全部退出 0；服务端 55、Web 28 条既有 lint warnings，没有新增警告。此前 Nx 汇总后不退出的已知问题未重复触发。日志 `.nx/autonomous-teams-online-checks.log`。
- 双语 i18n types/review/check 通过（0 errors，既有 147 warnings、39 例外与 skills 页面提示），`git diff --check` 通过。未启动浏览器视觉验收。
- 最终完整服务端 **344 pass / 0 fail，52 文件、3564 assertions、354.80 秒**，退出 0；日志 `.nx/autonomous-teams-online-server-final.log`。包含本轮全部新增用例与此前进程崩溃/真实 Git/HTTP/调度回归。

### 边界、回退与下一轮

- 本轮是恢复可用性与可靠性改造，没有性能收益主张；不替代用户解决 Git 冲突/锁定，不对外部 Git 客户端加锁。未推送/发布/重启用户服务，未访问真实任务库。证据路径是持久化资源引用，不承诺资源仍存在。
- 按本轮提交 `feat(teams): expose recovery evidence and safe retry controls` 整体 revert 可回退，无数据库迁移；上一轮启动恢复仍有效，不要删除未结日志和保留工作区。
- **P1（下一轮）**：修复 Web 验证基线（上述 19 项已有失败），先确认草稿侧栏的新产品行为再修正断言；补 UI 视觉/键盘验收。不要重复实现 Teams 的持久化日志或在线恢复。
- **P1（后续）**：结项后的成员履历/culture 补记，目前恢复不重放这些跨存储副作用。
- **P2**：对 SSE 全量快照（含本轮恢复投影）与历史搜索做可重复规模测量，再确定性能改造。

## 上一轮：2026-12-10，Teams 关闭/删除崩溃恢复与清理续接

- 工作目录：`C:/Users/ziyang/project/alpha`，基线 `79f6ef1`；初查上一轮正完成提交，随后确认已跟踪文件干净、T3 仅本轮活动，保留六份 HTML 原型。祖先与仓库（含忽略文件）未找到适用 AGENTS.md。未使用落后的 T3 worktree。
- 状态：**实现及最终全量验证完成，本轮结项。**

### 实际改动

- 接续 P1：真实 Bun 子进程在清理完成后、关闭/删除落库前 `process.exit(86)`，旧代码两项回归失败（重启仍 waiting_pr）。新增 `team_closure_journal`，FULL 同步记录 prepared/cleaned 阶段；关闭状态、消息和删除日志原子提交，删除频道/子讨论/消息/PR 同步记录与日志也原子提交。
- 启动遍历所有日志，仅补数据库结项，不重放 Git/文件删除。未完成清理的关闭恢复 closed、删除恢复 failed（已有 merged/closed 保留），保留资源和去重消息；阻止新指令、恢复、合并与 PR 同步。显式重试原操作继续清理，关闭可转为删除，已确认远端关闭不重发。
- 检查 Git 注册和分支，支持工作区已移除、分支仍在的部分成功状态；拒绝清理锁定工作区、变更分支或被用户重新创建的非注册目录。Windows 路径比较兼容服务存储的小写规范，POSIX 保持区分大小写。
- 删除等待产物及成员 JSONL 履历清理完成，不再吞掉履历文件错误；以临时文件替换保留其他记录，失败保留操作日志，允许重试。关闭与重复删除沿用已有互斥和服务关闭等待。

### 验证

- 新增 19 项回归，覆盖独立进程退出、超过 100 个频道、重复启动、日志写入失败、部分清理后重试、真实 Git 分支锁、重建目录保护、事务回滚、履历清理失败、远端关闭去重、关闭转删除、并发/关闭等待及 Windows 路径大小写。
- 初期针对性 27 pass / 0 fail（400 assertions）+ 3 pass / 0 fail（51 assertions）。首次完整测试 337 pass / 1 fail，发现真实 HTTP 删除流程中的 Windows 路径大小写误判；已修复，原 HTTP 流程与两项新大小写回归 3 pass / 0 fail（35 assertions）。日志 `.nx/autonomous-closure-targeted.log`、`.nx/autonomous-closure-extra.log`、`.nx/autonomous-closure-windows-regression.log`。
- 新增 gh 测试替身缺少 detail 字段的类型错误已修复。Nx build/typecheck/lint 的 11 个任务打印成功但汇总后未退出；核对 PID/父进程和命令，仅结束本轮残留 Bun。最终直接执行服务端 build/typecheck/lint 全部退出 0，55 条既有 lint warnings，无新警告；日志 `.nx/autonomous-closure-final-checks.log`。`git diff --check` 通过。
- 最终完整服务端测试 **340 pass / 0 fail，51 文件，3527 assertions，317.03 秒**，退出 0；覆盖全部新增 19 项，以及 Teams HTTP、个人任务恢复、真实 Git、调度、61 秒 shell 和服务升级回滚。日志 `.nx/autonomous-closure-server-verified.log`。

### 边界、回退与下一轮

- 本轮为可靠性改造，无性能收益主张；仅服务端和文档，未推送、发布、重启用户服务或操作真实任务库，六份原型保留。验证期间下一轮已开始独立前端开发，已协调暂缓后端/续接文件与共享暂存区操作；其余工作区改动不属于本轮提交。
- 不保证与外部 Git 客户端并发修改的原子性；真实断电仍依赖 Git、SQLite 和文件系统持久化。远端操作成功到本地意图写入之间仍靠原有 GitHub 轮询对账。结项后的履历新增、culture 和通知仍非跨存储事务，恢复不重放。
- 可整体 revert 本轮提交 `fix(teams): persist closure intent and resume interrupted cleanup` 回退；新增表可保留。回退前必须处理未结清理记录，旧版本会忽略日志；不要删库或删除保留的现场。
- **P1（下一阶段，已有独立任务在途）**：Teams 恢复证据及显式重试 UI，复用现有合并只读对账算法与本轮关闭/删除续接。`apps/alphacode-web/src/features/teams/channel-page.tsx` 的关闭按钮仅 waiting_pr/failed 可见，关闭失败后目前可用删除或 API 继续；该文件的 handleDeleteChannel 与 `src/app.tsx` 侧栏删除均 catch 后无条件导航，需保留错误并留在频道，再提供恢复入口。不要重复实现持久化合并/关闭/删除后端。
- **P2**：结项成员履历补记；SSE 全量快照与历史搜索的可重复规模测量，再决定性能改造。

## 上一轮：2026-12-10，Teams 本地合并崩溃恢复

- 工作目录：`C:/Users/ziyang/project/alpha`，基线 `36e914e`；初始已跟踪文件干净，保留六份 HTML 原型。未找到适用 AGENTS.md。初查上一轮仍显示活动，读取后确认已结项；没有重叠开发，落后的 T3 worktree 未使用。
- 状态：**实现及验证完成，本轮结项。** 范围为 Teams coordinator/store/恢复模块、共享 personal 只读对账入口、回归及文档。

### 实际改动

- 先复现独立 Bun 子进程在真实 Git 合并和清理后、频道落库前 `process.exit(86)`：旧代码重启仍 waiting_pr，新增回归 1 fail。
- `.teams.db` 增加 `team_merge_journal`，FULL 同步保存 prepared/merged/cleaned 阶段及原仓库、目标 ref 和双方 SHA；频道状态、结项消息、移除日志原子提交。共享个人任务的只读 Git 对账算法，无新依赖。
- 启动直接遍历全部日志，修复 merged 或恢复 waiting_pr；不确定时 failed 并保留日志、现场和频道内证据消息。已确认清理才移除资源引用；重复启动不重复告警。无模型调用、Git 重放或自动删除；人工处理后重启可重新对账。
- 同频道合并/关闭/删除/PR 同步互斥，重复同项结项合并为一次；结项阻止新指令、暂停和恢复。按频道跟踪后台任务至 runtime 和工具退出，合并拒绝忙碌频道，关闭/删除先停止并等待该频道收尾，暂停后立即恢复也会等待旧 worker。保活与关闭等待包含恢复、结项和落库。
- 正常冲突 abort 成功后清除日志，保留直接重试能力；落库失败或 abort 失败保留证据。清理失败保留工作区记录并给出真实提示；删除失败不再吞掉错误后删除频道。已归档频道重复结项不会重复消息/履历，不能改写终态。

### 验证

- 针对性 Teams 回归 **28 pass / 0 fail，354 assertions，56.06 秒**（12 项新增 + 16 项现有），日志 `.nx/autonomous-teams-targeted-final.log`。随后补充第 13 项真实 Git 冲突及原地重试测试，纳入最终全量回归。
- 新测试包括四个进程异常退出点、超过 100 个频道的恢复、三阶段日志写入失败、未完成 Git 现场与人工修复、重复启动、重复/冲突操作、关闭等待、暂停 worker 收尾、锁定工作区、状态和消息写入原子性。
- 首次并发保护直接拒绝正在执行的关闭与刚暂停后的恢复，导致 2 项旧 HTTP 测试失败；调整为关闭先取消并等待、恢复先等待旧执行，旧行为和新安全保证均通过。新增测试首次类型检查发现 mock fetch 类型断言不当，已修复。
- Nx build/typecheck/lint 的 11 个任务输出成功，但汇总后进程未退出；核对 PID/父进程和命令后只停止本轮残留 Bun。最终服务端 build/typecheck/lint 直接执行均退出 0，55 条既有 lint warnings，无新错误。日志 `.nx/autonomous-teams-checks.log`、`.nx/autonomous-teams-direct-checks.log`。
- 最终固定版本完整服务端测试 **321 pass / 0 fail，51 文件，3242 assertions，284.78 秒**，退出 0；覆盖全部新增 13 项、原有 Teams HTTP/取消/恢复、个人任务恢复、调度和真实工具流程。日志 `.nx/autonomous-teams-server-final.log`。`git diff --check` 已通过。

### 边界、回退与下一轮

- 本轮为可靠性改造，无性能收益主张。未推送、发布、重启用户服务或操作真实任务库；六份原型保留。
- 核心频道状态与消息可恢复；成员 JSONL 履历、culture.md 和外部通知仍非跨存储事务，崩溃时可能缺失，恢复不重放。远端 PR 使用原有 GitHub 轮询对账；关闭/删除尚未增加持久化操作日志。无外部 Git 客户端锁；不响应取消的底层工具会延长关闭等待。
- 按本轮提交 `fix(teams): recover local merges and serialize channel settlement` 整体 revert 可回退。新增表可留在数据库中；回退前应处理未结日志，旧版不能识别它们，不要删库或删除保留的 worktree。
- **P1（下一轮）**：Teams 关闭/删除的跨进程结项与失败清理续接，优先复现清理完成到频道写库之间的异常退出窗口；核心合并已覆盖，勿重复重做。
- **P1（后续）**：Teams 复用个人任务的在线对账入口，减少人工处理后重启服务的步骤；补核心结项后的成员履历补记机制。
- **P2**：SSE 全量快照与历史搜索的可重复规模测量，再决定性能改造。

## 上一轮：2026-12-10，异常合并恢复操作入口

- 工作目录：`C:/Users/ziyang/project/alpha`，基线 `8a0d3be`；初始已跟踪文件干净，保留六份 HTML 原型。未发现适用 AGENTS.md，T3 检查仅本轮活动；指定主仓库比 T3 worktree 更新，继续在主仓库开发。
- 状态：**实现及验证完成，本轮结项。** 接续上一轮 P1，范围是 personal 恢复、orchestrator/router/scheduler、Alfi 页面与 i18n。

### 实际改动

- Alfi 增加可展开的合并恢复证据：原仓库、目标分支、双方完整 SHA、最后持久化阶段、保留的工作区/分支和摘要。直接查询全部未结日志，不依赖最近 20 条任务；正常聊天和原确认交互保持原样。
- 增加按任务的在线重新对账 API 与按钮，无需重启。复用已有只读 Git 对账算法，只更新 SQLite；结果分别是完成、恢复待确认、仍不确定、已无日志。未确定时保留日志和 Git 现场，不提供绕过保护或强制清理操作。
- 同任务重复请求合并，与运行、合并确认、取消互斥；对账和最终计划/消息持久化参与保活及关闭等待。结束后刷新 SSE，持久化结果和保留的工作区路径，证据区消失后仍可检查资源。
- 修正仍指向该任务的计划结果，不影响后续轮次及 nextRunAt；恢复待确认后再确认合并/保留也同步结果。补双语文案、加载/失败重试/结果反馈，修复聊天全局键盘监听抢走恢复控件焦点。
- 无新增依赖、数据库 schema 迁移或外部操作；README 补接口、并发和恢复边界。

### 验证

- 新增 6 项服务端恢复回归，使用真实临时 Git 仓库和旧有故障子进程：旧任务证据、重复请求、人工处理后在线恢复、指定任务隔离、保留用户未跟踪文件和 Git 操作标记、与确认/取消互斥、关闭等待、HTTP 校验、计划后续轮次保护及恢复确认后结项。
- 最终服务端针对性测试 **39 pass / 0 fail，438 assertions，75.14 秒**（恢复、调度生命周期和计划 HTTP），日志 `.nx/autonomous-recovery-ui-targeted-final.log`。
- Web 最终 **16 pass / 0 fail，3 文件**；新增 7 项交互回归覆盖真实请求参数、重复点击、失败重试、远端忙碌、三种成功结果、页面接线和键盘焦点。日志 `.nx/autonomous-recovery-ui-web-final.log`。本轮没有启动浏览器进行视觉验收。
- Nx build/typecheck/lint 的 14 个任务打印成功，但汇总后进程未退出；核对父 PID/命令后只停止本轮残留 Bun。随后服务端和 Web 的 build/typecheck/lint 全部直接执行、正常退出 0；服务端 55、Web 28 条既有 lint warnings。日志 `.nx/autonomous-recovery-ui-checks-final.log`、`.nx/autonomous-recovery-ui-direct-checks.log`。
- i18n 类型生成、双语 review、i18n-check 通过（0 errors，既有 147 warnings、39 例外及 skills 页面提示）。`git diff --check` 通过。
- 首次类型检查补齐了调度测试替身接口，HTTP 测试补 JSON 头；首次 Web 执行遇到 fnm 的坏 Bun 包装器，使用既有 `C:/Users/ziyang/.bun/bin` 后通过。早期全量测试加载旧模块后新增了路径断言，出现 1 项混合版本失败；最终固定代码完整测试 **308 pass / 0 fail，50 文件，3058 assertions，245.74 秒**，退出 0；覆盖真实 Git、进程恢复、61 秒 shell、30 秒调度、HTTP、服务更新和 Teams。日志 `.nx/autonomous-recovery-ui-server-final.log`。

### 边界、回退与下一轮

- 本轮为可靠性和恢复流程改进，没有性能收益主张。未推送、发布、重启用户服务或操作真实任务库；保留六份原型。UI 使用现有组件；Impeccable 引擎下载失败，按技能回退到现有项目代码上下文。
- 对账无法替代用户解决真实冲突；无外部 Git 客户端事务锁。仅处理个人任务的已有合并日志，Teams 和升级前无日志任务仍不覆盖。
- 按本轮提交 `feat(personal): add safe online merge recovery controls` 整体 revert 即可回退；无 schema 回退。旧的启动恢复仍有效；不要删除未结日志或任务库。
- **P1（下一轮）**：Teams 本地合并结项可靠性。`teams/coordinator.ts` 的 `settleChannel` 先 `mergeTaskWorktree` 后 `settleChannelPr`，未传 checkpoint，仍有 Git 成功/清理后任务落库前崩溃窗口；先复现再补日志和结项互斥，优先复用现有机制。
- **P2**：SSE 全量快照与历史搜索的可重复规模测量，再决定性能改造。

## 上一轮：2026-12-10，日历调度与频率一致性

- 工作目录：`C:/Users/ziyang/project/alpha`，基线 `4e017a8`。已跟踪文件初始干净，保留六份未跟踪 HTML；祖先和仓库内无适用 AGENTS.md，T3 仅本轮活动。T3 worktree 落后，继续使用用户指定主仓库。
- 状态：**实现及验证完成，本轮结项**。接续上一轮 P1 稀疏日期与频率策略，未扩展到其他开发方向。

### 实际改动

- 将表达式解析与时间计算从 scheduler 拆为 `personal/schedule-expression.ts`，保留原导出入口。使用独立于 DST 的公历日期枚举，覆盖 400 年周期；修复超过 366 天的闰日、非闰世纪，以及仅星期日闰日的 40 年间隔。
- 拒绝永远不存在的日期；修复星号步进日字段与星期组合的交集语义，以及星期日 `7` 的范围/步进展开。自然周期与 cron 统一名义 5 分钟下限，校验小时及相邻日期边界，不错误拒绝不相邻执行日；只缓存有界的校验结果，不共享可变字段集合。
- 日历计算使用服务时区；不存在的时刻/整日跳过，回拨重复时刻只取首次；自然间隔仍按实际经过时间。非法参考时间和越界结果返回 undefined。无新增依赖、数据库迁移或公共协议变更。
- 启动时修复缺失/非法 nextRunAt、重算未来日历时刻，保留有效逾期计划的一次补跑。旧无效表达式及启用标记保留，但清除下次时间、不派发、不保活；可以暂停或修改修复，恢复/手动执行时返回明确的 400 错误。
- Web 管理界面补充跨年年份、服务时区/频率双语说明，并禁用无效计划的立即运行；模型工具同步说明约束。README 记录完整语义、兼容策略及边界。

### 验证

- 原实现新增的 6 组回归全部失败，确认了日期、频率、字段语义和异常日期问题。
- 新增 10 项表达式测试及 3 项生命周期测试；时区覆盖 New York、Lord Howe、Apia，4 次独立 Bun 子进程执行，防止修改全局时区影响其他测试；用独立逐分钟算法对照 60 个连续发生点。
- 完整服务端测试 **302 pass / 0 fail，50 文件，2954 assertions，237.89 秒**。包含真实 Git、进程恢复、61 秒 shell、30 秒后台调度、HTTP、服务更新和 Teams。日志 `.nx/autonomous-calendar-tests.log`。
- 全量测试加载后补强了 40 年日期间隔、月边界频率和旧计划 HTTP 修复场景；最终针对性验证 **3 pass / 0 fail，47 assertions**，日志 `.nx/autonomous-calendar-final-regressions.log`；最终表达式/生命周期 **25 pass / 0 fail，238 assertions**，日志 `.nx/autonomous-calendar-unit-final.log`。
- Web 定时计划修复流程和 i18n 测试 **5 pass / 0 fail，2 文件**；验证未来年份、无效状态、频率提示及编辑后恢复运行。日志 `.nx/autonomous-calendar-web-tests.log`。
- Nx build/typecheck/lint 的 14 个任务均打印成功；Nx 汇总后未退出，已确认仅残留本轮进程并结束。随后服务端 build/typecheck/lint、Web build/typecheck/lint 及最终变更测试类型检查均正常退出 0。服务端 55、Web 28 条既有 lint warning；变更核心与测试文件单独 lint 无警告。日志 `.nx/autonomous-calendar-checks.log`、`.nx/autonomous-calendar-server-final.log`、`.nx/autonomous-calendar-web-final.log`。
- 国际化首次检查要求重新生成类型，已生成并复核双语、更新 review；最终 i18n-check 退出 0，0 errors（既有 147 warnings、39 例外及 skills 页面拼接提示）。`git diff --check` 通过。

### 边界、回退与下一轮

- 本轮为功能正确性改造，无性能收益主张。仅本地开发与提交；未推送、发布、重启用户服务或操作真实任务库。用户的六份 HTML 原型保持不变。
- 名义最小间隔不保证 DST 跳变、逾期补跑或手动执行的实际间隔；计划仍共享服务时区，没有独立时区/操作系统唤醒能力。升级后旧的过密计划需要修改，数据仍在。
- 按本轮提交 `fix(personal): make calendar schedules reachable and frequency-consistent` 整体 revert 可回退，无 schema 回退；恢复旧版也会恢复旧的 cron 行为及频率漏洞，回退前应检查受影响计划，不要删除数据库。
- **P1（下一轮）**：异常合并恢复的用户操作入口。前轮已有 journal/启动对账，但用户仍需根据摘要手动检查并重启；优先补“查看证据→保留现场→显式重新对账”的可恢复流程，不能绕过未结日志保护。
- **P2**：SSE 全量快照与历史搜索的可重复规模测量，再决定性能改造；Teams 结项日志可独立接续。

## 上一轮：2026-12-10，个人代码任务合并崩溃恢复

- 工作目录：`C:/Users/ziyang/project/alpha`，基线 `0b1b8cc`；T3 worktree 落后，继续按指定路径工作。
- 初始检查：已跟踪文件干净，保留六份未跟踪 HTML 原型；T3 仅本轮活动，无重叠开发；未发现适用 AGENTS.md。已有 CLI/服务在运行，本轮未重启用户服务、未修改真实任务数据。
- 状态：实现及全量验证完成，本轮结项，可继续下一阶段。修改范围为 personal worktree/store/orchestrator/router/scheduler、恢复模块及测试和文档。
- 先复现：子进程在真实 Git 合并及清理之后、任务状态写入之前异常退出，原代码重启仍显示 waiting_confirm（新增回归 1 fail）。

### 实际改动

- SQLite 新增独立 `personal_merge_journal` 表，FULL 同步保存 prepared/merged/cleaned 阶段、原目标 ref 和双方 SHA。任务完成与日志删除原子提交，不改已有任务表或公共协议，不新增依赖。
- 合并使用已记录的 SHA；个人任务要求目标具名分支，detached HEAD 明确拒绝。日志保存失败即停止后续 Git/清理；已存在未对账日志时拒绝重新合并、保留确认或取消，防止失败路径覆盖证据及删除工作区。
- 启动只读 Git 对账：根据已成功日志或提交祖先关系补记完成；未执行合并且原目标未变化、无未完成操作时恢复确认；不确定则 interrupted、保留日志和现场。对账不会合并、abort 或删除。用户切换分支、脏工作区不受影响，原目标 ref 仍是对账依据；人工处理后下次启动重新对账。
- 启动对账参与保活、关闭及新操作等待；调度器在对账后恢复计划结果，支持前次失败、人工修复后再恢复完成。清理未确认时保留资源引用和摘要，正常合并的清理失败也持久化摘要。
- README 说明恢复策略、具名分支要求、人工检查入口和兼容边界。

### 验证

- 原实现新增回归 1 fail，复现真实 Git 合并/清理完成后，子进程在任务写库前退出导致的幽灵确认。
- 恢复测试覆盖独立 Bun 子进程在四个阶段直接 `process.exit(86)`（绕过关闭/finally）、三个阶段日志写入异常、启动立即关闭、超过任务列表默认页数、当前分支改变及脏文件、目标推进/未完成 merge/仓库不可用、显式重试、重复重启、调度结果及人工修复后再次对账。不是物理断电试验。
- 最终 `NX_DAEMON=false NX_TUI=false bun --bun run nx run-many -t build,typecheck,lint -p @alpha/alphacode-app-server --skip-nx-cache --output-style=static`：11 个任务通过，既有 55 条 lint warning，无新增错误。`git diff --check` 通过。
- 完整服务端测试 **289 pass / 0 fail，49 文件，2751 assertions，234.69 秒**，包含全部新增 **13 项恢复回归、171 assertions** 及原有真实 Git 合并、61 秒 shell 执行、30 秒巡检、服务更新与 Teams 集成。日志 `.nx/autonomous-merge-recovery-tests.log`；最终构建/类型/lint 日志 `.nx/autonomous-merge-recovery-final-checks.log`。

### 边界、回退与下一轮

- 本轮为可靠性改造，无性能收益主张。未重启用户运行中的服务，未操作真实任务库；仅本地开发和提交，无推送/发布，保留六份原型。
- 不提供跨外部 Git 客户端事务锁。真实断电依赖 Git、SQLite、文件系统实际持久化；无法证明时保留现场。Teams 及升级前无日志的个人任务中断不自动恢复；异常恢复当前在任务摘要提示人工检查，未新增专门修复 UI。
- 按本轮提交 `fix(personal): reconcile interrupted worktree merges from durable journal` 整体 revert 可回退代码。新增表可保留，旧版忽略；回退前须检查并处理未结日志，避免旧版绕过本轮恢复保护。不要删除任务库或日志来“修复”。
- **P1（下一轮）**：cron 稀疏日期及频率策略，接续既有 366 天搜索上限与自然间隔/cron 频率规则不一致的证据。
- **P2**：异常合并恢复操作入口、Teams 结项日志；SSE 全量快照/会话搜索规模测量后再决定性能改造。

## 上一轮：2026-12-10，worktree 合并确认与结项一致性

- 工作目录：`C:/Users/ziyang/project/alpha`，基线 `7b5a4c2`。T3 提供的 worktree 落后于 main，本轮按指定路径直接修改主仓库。
- 初始检查：已跟踪文件干净，保留六份未跟踪 HTML 原型；T3 活动线程列表只有本轮，无重叠开发任务；祖先和仓库内未发现适用 AGENTS.md。
- 接续上一轮 P1：合并确认未参与关闭等待，重复确认/取消能交叉合并、删除同一 worktree。状态：实现和全量验证完成，可续接下一阶段。

### 实际改动

- 同一任务的确认在异步执行前认领所有权，重复相同选项共用结果，冲突选项拒绝；取消先到则拒绝合并，合并先到则取消等待且不删除资源（包括合并失败时）。校验选项与待确认状态，丢失 worker 的工具审批不再假报成功。
- 合并确认参与活动工作与 orchestrator 关闭等待；服务层进一步等待确认历史写入和最终快照，并合并重复 HTTP 确认。关闭可重复等待，关闭后拒绝新确认。
- 合并失败保留分支与确认入口，可重试或保留；启动恢复保留等待合并的确认，仍将失去执行上下文的 worker/tool 确认标记 interrupted。
- 同一目标 Git 工作区的合并按真实根路径串行，兼容从子目录登记的项目；目标有任何未提交/未跟踪改动或已有 merge/rebase 等操作时拒绝合并，避免混入用户改动或 abort 用户现场；检查来源分支、status/add/commit 返回值。
- 清理不再吞掉 Git 错误，也不再在 Git 拒绝移除后直接递归删除目录。合并已成功但清理失败时仍记为完成，保留资源记录并报告清理问题；Teams 共享调用方同步展示该结果。
- 更新服务 README 中的交互、重启、Git 保护和事务边界说明。

### 验证

- 最初 7 项针对原实现的回归全部失败（只添加 merger 注入入口，未改变行为）；修复后通过。
- 新增 `personal-confirm-lifecycle.test.ts`：16 项全部通过，202 assertions，约 26 秒；覆盖真实临时 Git 仓库的并发合并、脏索引/未跟踪文件、已有冲突现场、本轮冲突回退、锁定 worktree 清理失败、取消次序、重试和服务关闭。
- 服务集成使用真实 Git pre-merge-commit hook 控制合并阶段，验证等待确认在服务启动后保留、重复确认只写一次消息、关闭期间等待合并并持久化历史后再关 SQLite。
- Nx build/typecheck/lint：11 个任务通过，既有 55 个 lint warning。首次类型检查发现测试误用不支持的 updateTask 字段，已修复；首次 Nx 失败汇总后未退出，仅停止本轮该进程，最终静态输出命令正常退出 0。
- 完整服务端测试：**276 pass / 0 fail，48 文件，2580 assertions，203.90 秒**，包含新增 16 项、原有个人任务 HTTP 合并与重启、30 秒巡检、服务更新和 Teams 流程。`git diff --check` 通过。日志 `.nx/autonomous-confirm-tests.log`；最终检查日志 `.nx/autonomous-confirm-final-checks.log`。
- 本轮是可靠性改造，没有声称性能收益；无新依赖和数据库 schema 迁移。

### 边界、回退与下一轮

- 仅本地开发与提交，未推送/发布。按本轮提交 `fix(personal): serialize worktree settlement and drain confirmations` 整体 `git revert <commit>` 可回退；已有任务数据不需迁移。
- 事务互斥仅覆盖本服务进程内的共享 Git 合并入口，不阻止外部 Git 客户端同时修改目标。正常关闭会等待已接受操作，不强制终止不返回的 Git hook。
- **P1（下一阶段）**：强制终止/断电后的 Git 与 SQLite 结项对账。Git 合并成功、worktree 已清理而状态尚未保存的窗口仍需持久化操作日志及启动对账；本轮只保证正常关闭和未开始合并的确认恢复。应先写进程级故障注入回归，再实现恢复策略。
- **P1（随后）**：cron 日期边界与频率策略（366 天搜索上限、cron 与自然表达式的 5 分钟限制不一致）。
- **P2**：SSE 全量快照和会话搜索的可重复规模测量。

## 上一轮：2026-12-10，后台 worker 停止与资源回收

- 工作目录：`C:/Users/ziyang/project/alpha`，基线 `b6c7c4e`。
- 初始检查：主仓库已跟踪文件干净；T3 仅本轮运行，无其他同项目活动任务；祖先和仓库内未发现适用的 AGENTS.md。按用户指定位置直接修改主仓库，未使用落后于 main 的 T3 worktree。保留六份未跟踪 HTML 原型。
- 状态：实现与验证完成，可接续下一轮。本轮范围为 orchestrator、生命周期测试和两份记录及服务说明。

### 实际改动

- 统一取消、watchdog 超时和关闭的停止原因，等待执行、runtime 关闭和工作区清理后再保存终态及通知；收尾期间保留并发槽与定时计划运行锁。原实现会提前通知失败/取消、提前释放并发槽，并可能删除仍被工具使用的 worktree。
- 在配置读取与 runtime 初始化的异步边界检查停止请求，已取消任务不再调用模型。并发取消合并为同一次操作；排队取消不会启动 worker；已完成/失败结果不被取消覆盖。
- 派发配置读取和 worktree 分配纳入活动工作与关闭等待，关闭后拒绝新派发，清理尚未归属任务的 worktree；队列和运行任务保存为 interrupted。关闭也等待取消清理，避免数据库先关。
- 模型运行返回 failed/limited/cancelled 不再误报成功；runtime close 失败则保留工作区、返回失败。修复审批通知同步触发取消时漏掉取消信号的窗口。
- 新增可注入的 worker runtime 工厂用于确定性控制异步阶段，无运行时依赖变化；更新服务说明。

### 验证

- 先对原实现运行 7 项回归，7 项均失败；修复后通过。最终生命周期文件 **16 pass / 0 fail，79 assertions，3.37 秒**。
- 覆盖初始化取消、并发取消、实际 Git worktree 清理顺序、并发槽、watchdog 与真实 scheduler 的运行锁、关闭及队列、在途 worktree 分配补偿清理、失败返回值、持久化关闭失败、审批通知时取消。
- 真实执行集成：离线模型调用 `run_command` 启动常驻 Bun 子进程；取消返回后以 PID 检查确认进程已退出，且不再请求下一轮模型。这是可靠性验证，不是性能提升测量。
- `NX_DAEMON=false NX_TUI=false bun --bun run nx run-many -t build,typecheck,lint -p @alpha/alphacode-app-server --skip-nx-cache --output-style=static` 通过（11 个任务）。既有 55 个 lint warning；首次检查发现新增测试的 5 个 lint 错误，全部修复。最终新增测试类型检查、两个变更 TS 文件 lint 均退出 0，无警告。
- `bun test ./apps/alphacode-app-server/test --timeout 30000`：**260 pass / 0 fail，47 文件，2378 assertions，176.88 秒**。包含全部 16 项新增回归、真实 30 秒调度集成、个人任务合并和 Teams 端到端流程。日志：`.nx/autonomous-worker-tests.log`、`.nx/autonomous-worker-checks.log`。`git diff --check` 通过。

### 边界、回退与下一轮

- 无 schema 迁移、新依赖或外部发布；按本轮本地提交 `fix(personal): drain workers before releasing task ownership` 整体 `git revert <commit>` 可回退。README 记录了取消仍会删除临时工作区，超时/关闭保留工作区的既有语义。
- 若底层执行或初始化完全不响应取消，操作继续等待并保留资源占用，不假报停止成功；没有额外实现强制杀死服务进程或新的超时策略。
- **P1（下一轮）**：worktree 结项事务一致性。`resolveConfirm` 的合并异步操作尚未纳入关闭追踪；合并请求与重复确认/取消之间需要串行化，避免同一工作区交叉合并和删除。先写回归，再决定实现边界。
- **P1（后续）**：cron 日期边界与频率策略。`scheduler.ts` 仍有 366 天搜索上限，cron 没有自然间隔的 5 分钟下限；稀疏日期可能找不到未来运行时间。应明确语义并补日期测试。
- **P2**：按可重复测量检查 SSE 全量快照和会话搜索规模成本，再决定性能改造。

## 上一轮：2026-12-10，后台定时任务可靠性

- 工作目录：`C:/Users/ziyang/project/alpha`，基线 `2259179`。
- 状态：已完成实现及验证，可继续下一轮。修改范围为 `personal/scheduler.ts`、`personal/orchestrator.ts`、`personal/router.ts`、`server/server.ts`、服务说明与相关测试。
- 检查结果：主仓库已跟踪文件干净；T3 无其他运行中的项目开发任务；未发现适用的 AGENTS.md。保留根目录六份未跟踪 HTML 原型。
- 已阅读 `docs/auto-optimization-log.md` 最近轮次：最新功能为文件提及，上一阶段增加 Alfi 定时巡检。本轮优先补齐自动化可靠性。

## 优先级

1. **P0（已完成）**：启用定时任务时，服务仍在无客户端 60 秒后退出；异步派发覆盖暂停/修改；重启保留假运行状态。已完成保活、派发状态持久化和恢复闭环。
2. **P1（下一轮优先）**：个人任务取消与 watchdog 停滞后的实际 worker 终止、排队及关闭一致性。证据：`orchestrator.ts` 取消时立即标记 cancelled，watchdog 立即发 stalled，但 `runWorker` 的 `finally` 稍后才执行；需要验证工具退出前是否可能接受同计划下一轮。当前轮补齐取消事件和状态释放，没有重构底层终止过程。
3. **P1（后续）**：定时任务 cron 日期边界与频率策略：目前自然间隔有 5 分钟下限，cron 没有；稀疏日期受 366 天搜索窗口限制。单独确定产品语义并验证。
4. **P2（后续）**：以可重复测量检查全量 SSE 快照和历史会话搜索的规模成本，再选择优化；不以推测报告性能收益。

## 验证与交接

### 实际完成

- 将未来计划保活与活动任务判断分离：有有效下次执行时间的启用计划阻止空闲退出，但不会阻止热更新。热更新准备和服务关闭同步暂停调度，交接失败/恢复时解冻。
- 在第一个异步步骤前持久化任务 ID、lastRunAt、nextRunAt；用预分配 ID 关联提前到达的事件。后续派发完成不写回旧表达式和启用状态，失败也只更新当前运行状态。
- 每次跨越异步边界后重新读取待派发计划，尊重暂停/删除；关闭等待已接受的派发再关闭 worker/SQLite；取消事件清除计划运行锁。
- 启动时将中断/失联运行恢复为 failed，已完成任务恢复 completed/noop，不重放已认领轮次、不重复通知。
- 新增 12 项生命周期回归和 1 项真实计时器 HTTP 集成测试。README 说明手动执行、暂停/删除、重启和操作系统休眠边界。

### 验证结果

- 首先运行 6 项针对原实现的回归：6 项均复现失败（提前持久化、提前完成、跨异步暂停、重启状态、关闭等待等）；修复后全部通过。
- `NX_DAEMON=false NX_TUI=false bun --bun run nx run-many -t build,typecheck,lint -p @alpha/alphacode-app-server --skip-nx-cache --output-style=static`：11 个任务成功，退出码 0。lint 有既有非空断言警告；本轮新增测试的 2 个警告已消除，并单独复查变更文件。
- `bun test ./apps/alphacode-app-server/test --timeout 30000`：241 pass / 0 fail，46 文件，2290 assertions，173.75 秒。包含原有会话、队列、更新回退、独立服务及 Teams 集成测试。
- 全量测试加载后又补充了 3 个恢复场景；最终 `bun test apps/alphacode-app-server/test/personal-scheduler-lifecycle.test.ts`：12 pass / 0 fail，45 assertions。最终测试类型检查与该文件 lint 均退出 0。
- 真实定时器集成测试使用 500ms 空闲阈值、默认 30 秒调度周期，无 HTTP 轮询保活；巡检完成后暂停计划，服务正常空闲退出。首次单独验证耗时 30.64 秒。这是可靠性验证，不是性能提升数据。
- `git diff --check` 通过。测试日志位于忽略的 `.nx/autonomous-scheduler-tests.log` 和 `.nx/autonomous-scheduler-final-checks.log`。
- 工具链说明：首次 Nx 默认动态输出在打印成功后未退出，已仅停止该轮自己的 Nx 进程；切换 `NX_TUI=false --output-style=static` 后正常成功退出。后续优先使用静态输出。

### 边界与回退

- 仅修改本地仓库，未推送或发布；六个原型文件保持未跟踪。不创建或修改触发本轮工作的外部定时任务。
- 没有数据库 schema 变更，没有新依赖；沿用现有 scheduleJson 字段。按本轮本地提交 `fix(personal): make scheduled runs durable across lifecycle transitions` 整体 `git revert <commit>` 即可回退，保留已有计划及任务数据。
- 显式退出服务、系统关机和休眠期间仍无法执行任务，不承诺操作系统级唤醒或 exactly-once 工具执行。计划启用时服务会常驻，这是修复后台巡检所需的行为变化。
