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

## 独立后续提交：CI 重复派工

- 以仓库、分支、工作流、完整提交 SHA 和失败日志正文的 SHA-256 指纹归并；只移除 gh 输出中 job/step 前缀之后的传输时间戳，保留错误正文中的时间、路径与测试差异。没有提交或日志证据时退回 run ID + attempt，绝不因同标题或同工作流推断同根因。
- 房间创建时就在原始目标里持久记录事件与指纹，重启后从房间凭据复用诊断，不依赖最多 200 项的旧 processed 缓存。旧频道仅凭精确 run URL 复用，不猜测根因。
- 每项目同时保留一个活跃 CI 修复任务；其他独立事件持久排队，即使退出最近三条查询窗口也保留。不同错误、不同提交或同 run 新 attempt 的独立错误可分别派工。
- 房间 failed/closed 后允许再次巡检重试，仍受原每日预算约束；派工前失败不消费预算，房间已落盘但配置未保存时从当天房间凭据恢复预算。成功派工即时保存配额，后续失败不丢失已经完成的派工记录。
- 同一服务进程内的不同引擎实例共享巡检防重入；异常释放锁，重启用持久房间恢复，不自动修改其他频道。保存最终状态时重新读取用户配置，避免覆盖巡检过程中用户的暂停操作。

```powershell
bun test --conditions=alpha-source apps/alphacode-app-server/test/teams-delivery.test.ts apps/alphacode-app-server/test/teams-autonomy-ci.test.ts apps/alphacode-app-server/test/personal.test.ts apps/alphacode-app-server/test/skills.test.ts apps/alphacode-app-server/test/tool-records.test.ts
bun run --cwd apps/alphacode-app-server typecheck
```

联合验收实际结果：53 pass、0 fail、324 次断言；其中完成门禁 18 项、CI 调度 10 项，其余为既有 worktree、技能策略和工具结果回归。CI 样本按原方案的“三次告警”模式构造，明确注入相同/不同错误、提交与 attempt；不冒称拿到了原线上日志。样本派工对照：三条相同证据从原逻辑的三单降为一单；三条证据不足的失败仍分别三单。

环境记录：基础提交的 bun.lock 缺少已存在的 cloud-brain 工作区条目，`bun install --frozen-lockfile` 失败；本地 `bun install --ignore-scripts` 安装后构建 8 个依赖包成功，安装造成的无关 lockfile 漂移不纳入修复。ESLint 对 coordinator 与 gh-bridge 的检查仍被基础快照内 9 处既有空 catch 回调错误阻塞，新增助手与调度代码无 lint 错误。

CI 范围限制：防重入适用于当前单服务进程，不是跨进程分布式锁；独立故障在活跃 CI 任务释放后再派工，连续失败会按既有每日预算重试；已观察事件账本暂未做历史压缩。只保留和验证本地状态，不开启真实自主巡检。

## 限制

此实现核实程序可观察的产物、运行状态与验收调用，不能证明模型对所有语义需求的判断永远正确；最终仍保留人工审阅。原线上三次 CI 的 run ID、日志与根因证据未包含在 RSI spec 中，不能据此宣称三次失败已确认同根因。整个分支供审阅，未合并或部署；主工作区既有团队 API 接入不在这次隔离基础快照中。
