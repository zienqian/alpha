# Alpha 自主迭代续接记录

## 当前轮次：2026-12-10，后台定时任务可靠性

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
