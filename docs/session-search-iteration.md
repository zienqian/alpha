# 会话搜索迭代（2026-12-10）

状态：实现与验证完成。工作目录 `C:/Users/ziyang/project/alpha`；开始基线 `36679f3`，上一轮提交 `1dc10af` 后集成服务入口。无适用 AGENTS.md。先修改独立模块，等待上一轮完整验证与提交后才修改 server.ts、README 和总记录；保留原 teams.test.ts 与六份 HTML 原型。

选择依据：300 会话、53,951,970 bytes 的临时归档，旧搜索 9 次重复扫描中位 193.63 ms，其中归档读取与校验 150.26 ms、文本归一化与匹配 40.06 ms、摘要列表 1.53 ms、消息恢复 1.79 ms。冷扫描 367.64 ms。不把纯列表优化当作完整搜索收益。

## 实际实现

- SessionStore 新增可选 `readConditional(key, version?)`，SQLite 在同一读事务关联不透明令牌和校验后的正文。令牌包含连接身份、namespace/id、data_version 与 revision；未变化返回 unchanged，删除返回 missing。其他连接的同 revision 原地修改和损坏均可发现；普通 read 行为不变，第三方/Memory Store 无需实现可选方法。
- 服务实例缓存归一化搜索文本，最多 512 个会话/32 MiB 计费容量，不保存完整归档、运行时或查询结果。按 UTF-16 长度加记录开销估算，不代表精确堆/RSS；超大/未缓存归档仍完整搜索。
- 首版 LRU 在数据略超容量时不断淘汰，重复扫描实测约 204 ms，没有收益。最终稳定保留已准入条目，满容量时不驱逐；更新、删除和关闭释放容量。测试与基准均覆盖超容量扫描，防止再次引入抖动。
- 共享匹配逻辑保持 literal Unicode、不区分大小写、空白归一化、附件名、完整工具输入/输出、命中计数、前三段预览和排序。实时文字不缓存，归档工具覆盖同 callId 的裁剪预览，不重复计数。
- 路由接入索引；扫描每 16 项或累计约 8 ms 让出事件循环并检查取消。关闭释放缓存，clear 的代际检查阻止在途读取重新填充缓存。无 schema、依赖或 Web 改动。

## 测量与复现

Bun 1.4.4 / Windows；每次建立全新临时 SQLite，重开后测一次冷扫描与 9 次重复扫描，交替单条命中和无命中查询并断言数量。更新保持 updatedAt 不变并检查旧内容消失。不接触用户数据或调用模型。

```sh
bun apps/alphacode-app-server/bench/session-search.js
bun apps/alphacode-app-server/bench/session-search.js --indexed
bun apps/alphacode-app-server/bench/session-search.js --http
```

前两个命令在当前代码提供可比较的无缓存/缓存完整扫描；第三个测实际 HTTP/JSON 与注册表路径，并让 createChat 报错以确保不启动运行时。旧 HTTP 数据在路由接入前测得；复测需将 benchmark 放入 `1dc10af` 基线源码树。

| 场景 | 原 HTTP | 接入后 HTTP（无并行测试） |
| --- | ---: | ---: |
| 重复搜索中位数（9 次） | 220.96 ms | 18.81 ms |
| 重复搜索范围 | 175.67–237.03 ms | 17.47–21.27 ms |
| 单次冷扫描 | 454.97 ms | 355.54 ms |
| 从服务外连接更新后首次搜索 | 332.59 ms | 312.93 ms |
| 另一外部连接更新后首次搜索 | 311.61 ms | 282.63 ms |

重复搜索中位耗时减少约 91.5%。冷扫描和写入后各仅测一次，不据此宣称稳定收益。另一次接入后 HTTP 测量同时运行回归测试，中位 27.69 ms、冷扫描 460.43 ms，说明负载影响单次测量。

直接索引路径独立测量：重复扫描中位 18.81 ms，本连接成功 CAS 后首次扫描 17.87 ms；外部连接提交后所有令牌失效，首次扫描 387.14 ms。HTTP benchmark 的 afterLocalUpdate 是 benchmark 自身 Store 写入，对服务连接仍属于外部更新，不能误称为服务连接局部失效。原始缓存为 281 条、约 33.48 MB 计费（小于 32 MiB）；缩短一个会话后可容纳 282 条。

日志位于忽略的 `.nx`：`autonomous-search-before.json`、`autonomous-search-before-final.json`、`autonomous-search-after-final.json`、`autonomous-search-http-before.json`、`autonomous-search-http-after.json`、`autonomous-search-http-after-idle.json`。

## 验证

- 新增 4 项条件读取回归：零正文解码、本地更新/失败 CAS/删除、作用域与连接身份、关闭/非法参数、外部同版本损坏/修复、解码中外部提交的快照关联。
- 新增 7 项索引回归：旧路径结果一致、深层正文/附件/Unicode、实时消息去重、同时间戳更新/删除/损坏、容量/超大归档/跨项目隔离、第三方 Store 回退、在途 clear、超容量扫描保留命中、取消和排序。
- 完整 Session 包 **65 pass / 0 fail，9 文件，8.53 秒**；服务端新旧搜索专项和整个 server.test.ts **49 pass / 0 fail，475 assertions，9.64 秒**，涵盖 HTTP、跨项目/重启搜索、完整工具输出、会话删除和设置管理。初次新测试把 Archive 同时作为正文词和工具路径，三项预期冲突已改为唯一正文词，未修改产品行为迁就测试。
- Nx build/typecheck/lint 共 11 个含依赖任务成功且退出 0；0 errors / 55 条既有 warnings。Session 独立类型检查通过。日志：`autonomous-search-checks.log`、`autonomous-search-session-checks.log`、`autonomous-search-session-full.log`、`autonomous-search-server-targeted.log`。
- 未重复 Web 全量或无关 Teams 全量；本轮无 Web 修改。未推送、发布、访问真实数据库或重启用户服务。

## 边界、回退和后续

首次搜索、超容量的未缓存部分、外部持续提交仍需扫描正文；查询仍按文本量线性匹配，不是 FTS 数据库索引。单个大归档和摘要分页同步解码尚不能中途取消。缓存容量是估算文本计费，临时构造和整体 RSS 可能更高。

整体 revert 本轮 `perf(search): cache bounded versioned archive projections` 即可，无数据库迁移、持久索引或用户文件需要清理。

下一轮 P1：首次创建结果不确定的 worktree 显式恢复入口，读取现有 Git/登记证据，禁止盲目再建。P2：SSE 大会话负载测量；有证据后再决定冷搜索索引或工作线程改造。列表摘要与重复搜索优化已完成，不重复实现。
