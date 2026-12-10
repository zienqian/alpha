# 会话列表规模优化续接（2026-12-10）

- 状态：**实现及验证完成。** 主仓库初查基线 b83b540；当时另一个定时轮次仍在完成 Teams 恢复入口及全量验证，避开其全部修改和共享进度文件。其完成提交 661d7b6 后，本轮才更新共享续接记录。未找到适用 AGENTS.md，未使用落后的 T3 worktree。
- 本轮范围：`packages/adk-session/src/sqlite`、分页辅助函数、该包测试/基准及 README。本轮不改 Teams、Web 或服务端路由，不操作真实数据库。
- 证据：SQLite `list()` 查询完整 body，再调用 snapshot 做 JSON 解析、递归冻结复制与全历史校验，仅为返回标题、时间和状态。registry.list 被会话列表与全局搜索调用。
- 实现：先建立固定规模基准，再增加最多 1,024 条的 LRU 摘要缓存，不保留正文；查询分页元数据，仅未命中时读取/完整校验归档。成功本地 CAS 只失效对应条目，外部提交通过 data_version 清空缓存，关闭释放缓存。元数据和正文查询使用同一只读事务；共享分页保持原 cursor 格式、UTF-8 排序和冻结结果。schema、版本、公开 API 与 read() 全量校验不变。

## 测量与复现

仓库根执行 `bun packages/adk-session/bench/list.js`。Windows、Bun 1.4.4；300 个会话，每条一个合法已完成 turn，累计 JSON 53,946,190 bytes；100 条分页遍历全部会话，重开 Store 测首次扫描，随后 9 次扫描取中位数。只使用临时数据库，无真实用户数据或外部模型。

| 指标（ms） | 修改前 | 修改后最终运行 |
| --- | ---: | ---: |
| 首次扫描 | 184.48 | 133.66 |
| 重复扫描中位数 | 169.75 | 0.99 |
| 重复扫描最小 / 最大 | 142.84 / 200.51 | 0.92 / 1.27 |
| 本地更新一个会话后扫描 | 未测 | 1.24 |
| 外部连接更新后扫描 | 未测 | 141.00 |

收益结论仅限该固定规模下归档稳定时的列表扫描；不是全局搜索或 UI 端到端计时，也没有足够重复数据主张冷启动改善。外部持续写入和超过缓存容量的扫描仍需解码正文。初期修改后两次重复扫描中位数为 0.98 / 1.00 ms，与最终测量一致。

## 验证与交付

- 新增 7 项测试：重复列表不再解析正文且 read 仍校验、成功/失败 CAS 和事务回滚、pending 状态、外部增改删、同 revision 原始数据损坏与修复、读取中途另一连接提交的一致快照、命名空间/分页/关闭、超过 1,000 条时容量淘汰。
- Nx `build,typecheck,lint,test -p @alpha/adk-session --skip-nx-cache --output-style=static` 成功，含依赖构建；当时 60 项测试。之后补充读取中途提交测试，最终完整包测试 **61 pass / 0 fail，8 文件，7.74 秒**，含旧 Node/Bun SQLite 夹具、跨进程 CAS/崩溃恢复与打包边界。日志 `.nx/autonomous-session-list-final.log`、`.nx/autonomous-session-list-tests-final.log`。
- 服务端最终 **14 pass / 0 fail，117 assertions，2.41 秒**：注册/删除项目、全局会话列表、改名/删除、跨项目搜索、超长工具输出及重启后搜索。日志 `.nx/autonomous-session-list-server-final.log`。本轮未改 Web，也未重跑无关 Teams 全量测试。
- 首次完整包测试发现共享分页构造 cursor 时错误展开完整 SessionData，导致 memory 分页失败；改为显式写 createdAt/id 后全部通过。未留下已知本轮失败。
- 无依赖/schema 变更、推送、发布或用户服务重启；保留原有 `teams.test.ts` 未提交改动及六份 HTML 原型。按本轮提交 `perf(session): cache bounded SQLite list summaries` 整体 revert 即可回退，无数据迁移。

## 后续优先级

1. P1：上一轮确认的 Web 测试基线 19 项失败，按产品现状修正测试或实际缺陷；不重复开发 Teams 恢复。
2. P1：Teams 结项成员履历/culture 的幂等补记。
3. P2：测量完整搜索的正文扫描成本及 SSE 快照规模；本轮仅消除重复列表的归档校验。若频繁外部写入或大于 1,024 个会话成为主要场景，再据实测评估持久化摘要/索引，避免盲目增加迁移和缓存一致性负担。
