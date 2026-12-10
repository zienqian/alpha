# SSE 通知范围与轻量心跳（2026-12-10）

后续：同会话多客户端的通知内编码复用已在 [独立迭代记录](session-fanout-iteration.md) 接续；下文是本阶段完成时的实现与测量，不代表后续仍逐客户端编码。

## 问题与实现

基线 `8d371d4` 的每个 SSE 连接都加入同一个通知集合。一个会话的文字、队列或标题变化会同步投影、序列化并发送所有其他打开会话的完整历史；Personal、Teams、Trace 也相互触发。原实现已有 `desiredSize` 与 `highWaterMark: 1` 背压，问题不是无限缓存。每 15 秒心跳仍重复生成完整快照。

本轮提取 `snapshot-streams.ts`，按会话 ID、Personal、Teams、Trace 分组订阅。单范围变化只访问该组及全局观察者；项目/设置等跨范围变化保留广播。覆盖普通聊天、admission/队列、标题、worktree、rewind、删除及项目移除的通知路径。另补齐管理锁获取/释放及项目移除失败后存活会话的通知；旧代码重命名后的 canQueue=false 需要靠后续全量心跳纠正，新增红测试复现并修复，异常退出也发布最终状态。

初次订阅和重连仍发送全量快照；心跳只发 `: heartbeat\n\n`，不调用快照函数、不附带 id。每个消费者独立保留一个已编码帧和 dirty 标记；积压期间不读取/序列化中间状态，恢复读取时生成最新版本，最新数据优先于未发送的心跳。删除、取消订阅和关闭清理监听组与定时器。协议仍是 v2，不需要新客户端或数据库迁移。

## 可重复测量

命令：`bun apps/alphacode-app-server/bench/session-events.js`，Bun 1.4.4，Windows；真实本地 HTTP 和临时 SQLite，9 个合成会话、每个 2 个客户端，每份正文 128 KiB，仅会话 0 变化 40 次。每次等待活跃客户端收到状态，再请求一次会话 GET；不调用模型、不触及用户数据库。统计排除初始快照，样本短于心跳周期。

先运行原基线，再运行修改后代码，各启动三个独立进程。下表为三轮结果的中位数，延迟列先在每轮 40 次操作内取中位。进程 CPU 包含服务、HTTP 客户端读流/解析、GET 和测试驱动，不能视为独立序列化 CPU 或线上负载数据。

| 指标 | 修改前 | 修改后 |
| --- | ---: | ---: |
| 无关客户端收到的快照 | 640 | 0 |
| 无关客户端收到的字节 | 84,385,280 | 0 |
| 每个活跃客户端收到的更新 | 40 | 40 |
| 同步通知耗时中位 | 0.8513 ms | 0.0927 ms |
| 活跃客户端投递等待中位 | 5.1919 ms | 1.8199 ms |
| GET 请求耗时中位 | 0.4404 ms | 0.3210 ms |
| 整段测量进程 CPU | 391 ms | 78 ms |

三轮同步通知范围：前 0.6244–1.2474 ms，后 0.0822–0.0970 ms；CPU 范围：前 328–422 ms，后 62–156 ms。短时绝对延迟会受调度和系统负载影响；确定性收益是这组工作负载不再发送无关快照。原始日志位于 `.nx/autonomous-sse-{before,after}-{0,1,2}.json`（本地忽略文件）。

## 回归与验证

- 原实现运行新 HTTP 隔离回归失败：预期另一会话只收到初始快照，实际收到 11 份（`.nx/autonomous-sse-red.log`）。
- 服务端新增专项 9 项全部通过：真实 HTTP 范围隔离、全局通知、共享项目配置更新、Teams 变更、队列编辑/取消、删除与重连；10,000 次阻塞更新只投影初始及最新状态；同会话快慢客户端独立；心跳不投影；生命周期释放；现有原生客户端忽略注释并正常重连；重命名及失败操作释放管理锁后主动恢复 canQueue。
- Web SSE 4 pass / 0 fail：新增虚拟 60 秒持续注释心跳维持连接、只发布一次数据、停止心跳 45 秒后 watchdog 仍重连。Web 代码未修改，测试类型检查与单文件 lint 通过。
- Web 测试环境：本机根目录 Node 20，Web 目录 fnm 切换到 Node 26；后者默认原生 localStorage 与 jsdom 冲突。使用进程内 `NODE_OPTIONS=--no-experimental-webstorage` 配合 `fnm exec --using v26.13.0 -- node node_modules/vitest/vitest.mjs run test/session-stream.test.ts` 通过，无全局环境或依赖修改。
- 桌面开发代理与桌面协议专项 13 pass / 0 fail，142 assertions。服务端 Nx build/typecheck/lint 11 个含依赖任务成功、退出 0；0 errors / 原有 55 warnings。
- 首轮完整服务端 395 pass / 1 fail：新增删除测试把 HTTP chunk 误认为完整帧；改为排空初始帧剩余字节后确认 EOF/404，专项重新通过。另复核并保留原生连接登记项目配置后的广播，避免其他会话的 defaultContext 过期。重跑完整服务端 **397 pass / 0 fail，58 文件、4098 assertions、351.49 秒，退出 0**（`.nx/autonomous-sse-full-final.log`）。随后补齐管理锁通知，最终显式执行 server、session-actions、session-creation、session-events、snapshot-streams 五个相关文件：**65 pass / 0 fail、705 assertions、22.94 秒，退出 0**（`.nx/autonomous-sse-final-routes.log`）；最终 Nx build/typecheck/lint 再次通过。全量数字对应锁通知补丁之前，最终补丁已由上述相关测试覆盖，不混称同一次完整运行。

## 边界与续接

- 此基准没有测量浏览器 DOM 渲染、真实模型延迟或进程 RSS，也没有实测物理慢网络。背压测试控制的是 ReadableStream 消费者；Bun/操作系统网络缓冲不计入一帧保证。
- 全局列表仍收到每个变化；同一活跃会话的多个客户端仍分别序列化完整历史。Teams 目前按整个服务分组，尚未按频道细分。不要把本轮结果解释为单会话规模问题已解决。
- 注释心跳仅表示连接存活，不承担数据库外部写入轮询；所有受支持的服务变更应显式通知。直接修改内部数据库不保证主动刷新，重连/重新 GET 可获得新状态。
- 回退本轮 `perf(server): scope snapshot events and send lightweight heartbeats` 整体提交即可，无数据迁移；回退后恢复原通知放大和快照心跳。
- 下一轮已在独立范围接续，新增的 session-creation-recovery 测试与诊断文档未纳入本轮提交或上述测试结论。下一优先级：检查尚未自动恢复的 worktree 创建状态，提供只读诊断和基于证据的人工续接入口。SSE 后续优化须针对同会话长历史、多订阅者或 Teams 频道先建立独立测量，避免未经测量引入快照缓存失效复杂度。
