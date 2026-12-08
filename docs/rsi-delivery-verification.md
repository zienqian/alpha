# RSI 首个可验收实现：交付与 QA 完成门禁

## 依据与范围

读取方案分支 `alphacode/alfi/228e3c28` 和 `team-artifacts/ch-228e3c28/spec.md`，该分支与任务起点相同，方案产物明确说明“本轮未改代码”。主工作区团队引擎尚未提交；本分支用两个 `chore(teams)` 提交原样保留所需基础文件及依赖，后续 `fix(teams)` 提交才是本轮修复，便于独立审阅。不修改主工作区和其他 Worker 的改动。

新增证据核验属实：原 `coordinator.ts` 只将开头 `[REJECT]` 识别为拒绝，其他 QA 文本一律通过；`qaApproved: false` 仍能发布交付，且无改动分支和文档后备分支直接设置 `waiting_pr`、发送 `completed`。此次优先修复这个边界，再单独处理重复调度。

## 完成门禁

- QA 必须有 `[PASS]` 开头的明确验收说明，以及真实成功的检查调用；实现任务要求验收命令退出码为 0。拒绝、失败、未执行、结果未知或含阻塞的结论不能通过。
- 员工运行状态不是 `completed` 时停止流程，空响应不再生成“已完成”兜底文字。
- 代码任务必须有相对基线的实际改动；不能用 PM spec 或调查承诺代替实现。纯文档任务允许无代码、无 PR，但必须有可读取且非空的文档，并经过独立 QA 实际检查与明确通过。
- 常规流程、赛马胜出交付、文档后备流程都经过同一最终门禁；赛马分数不再自动等同 QA 通过。
- 未通过时使用已有 `failed` 状态并释放写锁，只发送失败通知；重启遗留的运行中任务也不再自动提升到待审。保留产物和分支，不自动重开巡检。
- 暂存或提交失败时停止，不能声称分支已就绪；已由 Worker 提交的改动可直接交付，不制造空提交。

## 可重复验收

```powershell
bun test --conditions=alpha-source apps/alphacode-app-server/test/teams-delivery.test.ts
bun run --cwd apps/alphacode-app-server typecheck
bun --bun run eslint apps/alphacode-app-server/src/teams/coordinator.ts apps/alphacode-app-server/src/teams/delivery.ts apps/alphacode-app-server/test/teams-delivery.test.ts
```

回归覆盖 RSI 原报告场景（PM spec、研发仅承诺调查、QA 自然语言阻塞未测）、有改动但 QA 阻塞、仅声称 PASS 无执行、各种非完成运行状态，以及真实代码加实际 `bun test`、文档加实际 `read_file` 的正向交付。全部 fixture 使用临时 Git 仓库和 SQLite，模型响应与 GitHub 命令离线替身；不会执行真实巡检或对外创建 Issue/PR。

当前回归：18 pass，0 fail；构建 8 个工作区依赖后标准服务端和测试 typecheck 通过。ESLint 发现原样引入的 coordinator 中 8 处既有空 catch 回调错误（另有既有非空断言警告），新增门禁文件与测试不产生 lint 错误；不以关闭规则掩盖既有问题。

## 限制

此实现核实程序可观察的产物、运行状态与验收调用，不能证明模型对所有语义需求的判断永远正确；最终仍保留人工审阅。原线上三次 CI 的 run ID、日志与根因证据未包含在 RSI spec 中，不能据此宣称三次失败已确认同根因。整个分支供审阅，未合并或部署；主工作区既有团队 API 接入不在这次隔离基础快照中。
