---
title: '永不改写历史：AlphaCode 如何设计不可变事实与三层上下文投影架构'
description: '拆解 Alpha ADK 与 AlphaCode 在长会话场景下的上下文工程实践：如何将正式历史与模型工作集解耦，通过输出分类、粘性微压缩、二分结构化摘要与内容寻址的 context:// 证据协议，在有限窗口里同时守住事实完整与缓存稳定性。'
pubDate: 2026-12-12T16:30:00+08:00
tags:
  - Architecture
  - Context Engineering
  - Agent
  - Alpha ADK
featured: true
---

做 AI 编程 Agent，绕不开一个看似简单、实则处处是暗礁的问题：**当一个会话连续跑了几十轮工具调用、读了十几份源码、吐出上百 KB 测试日志，上下文窗口快满了，怎么办？**

最直觉的做法，是在消息数组上直接 `messages.splice()`：把旧消息删掉，或者就地替换成一段摘要。在 Demo 里这完全能跑通；但一旦进入真实的本地优先、多端协同编程工作台（AlphaCode），这种“就地改写历史”的做法会立刻撞碎四件事：

1. **审计与 UI 撕裂**：用户回看会话记录时，刚跑完的命令输出或早期需求约束莫名消失了。
2. **恢复与并发失稳**：Session 归档依赖追加语义和 CAS（Compare-And-Swap）基线校验，运行中改写历史会直接破坏归档一致性；如果摘要中途失败或用户中途取消，半残的历史再也拼不回原样。
3. **模型切换无路可退**：从 128K 窗口切到 200K，或者换一个指令模板、更新工具集时，已经丢掉的原文无法重建。
4. **Prompt Cache 雪崩与隐蔽错误**：随意删改中间消息会反复击穿前缀缓存；而粗暴截断源码或把一次并发工具调用拦腰斩断，轻则触发协议报错，重则让模型基于半截代码做出错误编辑。

在设计 **Alpha ADK**（`@alpha/adk`、`@alpha/adk-context`、`@alpha/adk-artifact`）与 **AlphaCode** 的上下文系统时，我们立了一条贯穿始终的架构公理：

> **Session 保存不可变的正式历史（Canonical History），Context 只负责生成面向当次模型请求的只读投影（Model Working Set）。任何压缩策略，都绝不改写已经提交的执行事实。**

下面沿着一次真实请求的数据流，拆解这套系统里最核心的五个工程设计。

---

## 1. 架构分层：把“事实”与“投影”彻底拆开

在 Alpha 里，会话历史、派生摘要、大体积证据分别落在三份边界清晰的存储里，由 ADK 微内核在每次模型调用前完成最终拼装与校验：

```text
  Session 归档 (sessions.db)          ArtifactStore (*.artifacts.db)
  ├─ 不可变正式历史 (Append-only)      ├─ 不可变命令日志 (stdout/stderr)
  ├─ 工具调用身份与执行结果            ├─ 写入文件精确快照 (file revision)
  └─ CAS 准入 / 请求去重 / 恢复        └─ 会话作用域墓碑 (Tombstone)
                │                                    │
                ▼                                    ▼
  ┌─────────────────────────────────────────────────────────────────┐
  │            ADK 微内核 · prepareContext (模型网关)                │
  │  1. 运行 beforeModel（校验禁止篡改工具调用/结果/continuation）    │
  │  2. 自动计算不可裁剪锚点 protectedIds                            │
  │  3. 调用唯一扩展点 provideModelContext.prepare()                 │
  │     ├─ 零成本微压缩 (micro-prune) + 大入参引用外置                │
  │     └─ 必要时执行二分增量摘要，读/写独立检查点 (.context.db)      │
  │  4. 内核复验协议完整性、protectedIds 与硬预算 -> 触发 plan.accept │
  └─────────────────────────────────────────────────────────────────┘
                                 │
                                 ▼
                    发往模型的单次 GenerateInput
           [System + 固定指令 + 工作摘要 + 近期原文 + 当前锚点]
```

这里有三个很容易被忽略、但决定了系统下限的**内核级铁律**（实现见 `packages/adk/src/core/internal/prepare-context.ts`）：

### 内核亲自兜底 `protectedIds`

上下文扩展不能想裁什么就裁什么。每次进入 `prepareContext` 时，ADK 内核会自动计算一份冻结的 `protectedIds` 交给上下文插件，并在收到 `ModelContextPlan` 后逐条复验：

- 所有非归档来源的固定注入内容（项目指令、全局规则、技能目录）；
- 当前轮次的用户输入与实时引导（Steer）锚点；
- 历史中**最新一条完整用户消息**；
- 历史中**最新一组完整的 `assistant + toolCalls + toolResults` 批次**。

哪怕触发了极端情况下的紧急压缩（`mode: 'emergency'`），插件也绝不能把这批受保护消息丢掉，也不能把它们微压缩成占位符——否则内核直接以 `MODEL_PROTOCOL` 拒收该方案。

### `plan.accept()` 两阶段提交

`provideModelContext.prepare()` 返回的不只是投影后的消息列表，还带一个 `accept()` 回调。内核会先跑完**全部校验**（去重顺序、受保护集合、工具批次配对、`maxOutputTokens` 合法性、最终估算 Token 不超过 `inputBudget`），全部通过后才调用 `plan.accept()` 提交内存中的检查点和微压缩状态。这保证了任何校验失败或中途取消都不会留下半更新的脏状态。

### 派生检查点与主归档物理隔离

摘要检查点不写进 Session 主表，而是单独落在 `<databasePath>.context.db`。它是一份**可丢弃、可重建的派生缓存**：

- 校验键由 `fingerprint`（模型、指令、工具 Schema、固定注入内容、窗口配置哈希）与 `sourceHash`（已覆盖前缀消息的 SHA-256）共同构成；
- **单纯追加新消息不会让旧检查点失效**；
- 持久化只在正式消息已提交到 Session 归档之后执行，并使用 CAS 写入——即便并发竞争失败，损失的也只是一次缓存复用，绝不会影响会话执行结果。

---

## 2. 第一道防线：采集阶段的工具输出分类

上下文治理如果等到“窗口快爆了”才介入，其实已经晚了一半：一次 `bun test` 或 `rg` 就能把几百 KB 噪音灌进历史。

但粗暴地给所有工具加一个全局字符串截断器同样致命——把 `read_file` 返回的源码从中间截断，模型照样会去调用 `edit_file`，然后因为行号错位或上下文残缺不断失败重试。

借鉴工具输出安全分级的思路，Alpha 在**工具结果首次进入正式历史之前**，就按数据性质划出三类边界：

| 策略 | 适用工具 | 核心规则 |
| --- | --- | --- |
| **`exact`**（默认） | `read_file`、`readSkill`、`create_file`、`edit_file` 及所有未声明策略的扩展工具 | 精确数据绝不静默缩写或交给模型摘要；读取采用显式行范围，超预算直接返回容量错误或二分缩减至完整行边界 |
| **`compact`** | `run_command`、`list_files`、`search` | 只允许缩减工具显式声明的观测字段（如日志正文、命中条目列表）；状态码、退出码、路径、计数与截断标志始终保持精确 |
| **`passthrough`** | 预留给非文本/原始载荷边界 | 不走文本压缩器，仍受协议、字节与上下文上限约束 |

在 `run_command` 的实现里（`packages/coding-agent/src/process/run-command.ts`），有一个特别实在的工程细节：

- **必须把“头尾保留（`head-tail`）”前移到进程流采集阶段**，并分别为 `stdout` 和 `stderr` 分配独立额度（各占预览上限的一半）。如果等进程退出后再在编码器里截断，早就把最关键的末尾报错堆栈和测试汇总丢光了；如果不分通道，滔滔不绝的 `stdout` 日志会直接挤死 `stderr` 里的真正异常。
- 与此同时，`captureCommandArtifacts` 会并行捕获完整原始流（单通道上限 8 MiB）并在命令结束时写入 `ArtifactStore`。
- **最关键的一条守则**：Artifact 写入失败只记录 `artifactStorage: { status: 'failed' | 'partial' }`，**绝不改变命令退出码与执行成功事实，更绝不因此重跑命令**。文件写入快照（`saveFileArtifact`）同样直接捕获刚写入内存的那份精确内容，而不是写完再去读磁盘（避免与其他写入者竞态），保存失败同样不推翻已成功的写操作。

---

## 3. 第二道防线：零 LLM 成本的“粘性微压缩”与入参外置

即使工具输出在采集阶段已经做了有界预览，一个跑了 20 轮的排障会话里，几十条历史 `toolResult` 和几次大文件写入的入参依然会迅速堆满窗口。

如果一触及阈值就立刻调 LLM 写摘要，不仅慢、费 Token，还会丢掉大量本来还能用上的细节。因此在触发 LLM 摘要之前，Alpha 先跑一层**完全不花模型调用的零成本瘦身**。

### 3.1 历史工具结果微压缩与 `stickyPruned`

在 `packages/adk-context/src/micro-prune.ts` 中，当估算用量达到 `0.6 × inputBudget` 时，引擎会从最旧的未受保护 `toolResult` 开始，把超过最近 4 条（`keepRecentToolResults = 4`）且体积不小于 `1024 B` 的结果，在**模型投影层**替换成带结构化预览与可回读引用的单行占位符：

```text
[Cleared tool result (run_command, exit=0, 18.4 KB, artifact saved). Use read_context with context://9f8a.../message/msg_42?sha256=3c1e... to inspect exact content.]
```

这套占位符设计了两个精巧的约束：

1. **绝不做负优化**：只有当占位符字节数严格小于原文字节数时才替换；同时把结果压到 `0.5 × inputBudget` 就立刻停手，不滥删。
2. **单调粘性集合（`stickyPruned`）守住 Prompt Cache**：一旦某条旧 `toolResult` 被微压缩掉了，只要 `fingerprint` 和该消息原文没变，后续轮次会**单调保持**它的占位符状态。为什么？因为如果没有粘性，下一轮估算稍微波动把这条消息又“恢复原文”，就会把这一条之后的所有 Prompt Cache 前缀全部打穿！

### 3.2 成功工具的大入参外置（`toolInputReferences`）

还有一个经常被忽视的“隐形 Token 杀手”：**`assistant` 消息里的工具入参**。当模型调用 `create_file` 写一个 500 行的新文件，或调用 `edit_file` 做大段替换时，那份完整的 `content` / `oldText` / `newText` 会一直躺在 `assistant.toolCalls[i].arguments` 里，后面每一轮对话都在重复付费。

Alpha 在宿主层实现了 `fileInputReferences`（`apps/alphacode-app-server/src/runtime/artifact-context.ts`），并在 ADK 内核的 `projectContextHistory` 里做了极其严格的防线：

1. 宿主只能对**已经 `succeeded` 且 `afterRevision` 与快照版本一致**的 `create_file` / `edit_file` 调用生成入参引用；
2. 宿主在生成引用前，必须实际 `store.get(scope, reference)` 回读并校验快照内容存在且一致；如果快照丢失或损坏，就保留原始入参，绝不丢数据、绝不重跑工具；
3. ADK 内核还会二次兜底：校验目标 `assistant` 消息**不包含不透明的 `provider continuation`**，校验对应 `toolResult` 确实是 `succeeded`，然后在投影层把对应字符串字段替换为 `[Stored content: context://...]`。

正式历史纹丝不动，模型看到的上下文却瞬间轻装上阵。

---

## 4. 第三道防线：原子边界切分与二分增量摘要

当微压缩已经压无可压、估算输入仍然越过 **`0.8 × inputBudget`** 时，才真正进入 LLM 结构化摘要阶段（目标压回 `0.55 × inputBudget`）。

### 4.1 每次模型调用前算总账，动态校准 Token 估算

上下文检查不是在“用户点发送”时做一次就够的——**单次用户请求内部的工具循环，自己就能轻松吃满整个上下文窗口**。因此检查点必须挂在每一次模型调用前。

可用输入预算公式很直白，但留足了安全边际：

```ts
const inputBudget = Math.floor(
  window - maxOutputTokens - Math.max(4096, window * 0.05)
);
```

我们刻意没有在微内核里强绑定某一家模型的专用 Tokenizer（多协议多厂商场景下既重又容易漂移），而是采用“**保守基线 + 实测单调校准**”策略：

- 初始估算直接取序列化 JSON 的 UTF-8 字节数除以 `2.5`（对中英文混排和代码都偏向保守）；
- 每次模型返回真实 `usage.inputTokens` 后，向上单调校准倍率系数：

```ts
scale = Math.max(scale, (usage.inputTokens / estimate) * 1.1);
```

这样做既避免低估导致请求被服务端直接拒收，又能迅速贴合具体模型家族的真实分词密度。

### 4.2 不可拆分的原子边界与大归档二分滚动

切分历史时，绝不能按数组下标随便切一刀。`boundaries(messages)` 会把一个带多个并发 `toolCalls` 的 `assistant` 消息及其全部 `toolResult` 绑定为同一个不可分割的原子块，保证摘要覆盖范围 `[0, cutoff)` 永远落在合法协议边界上。

如果恢复的是一个特别庞大的历史归档，一次性把几百条消息全丢给摘要模型本身就会超窗。`createContextManager` 的做法是在合法原子边界列表上做**二分查找**，每次挑出刚好能塞进 `inputBudget` 的最大前缀块，滚动更新同一份结构化 JSON 工作状态：

```json
{
  "objective": [],
  "constraints": [],
  "decisions": [],
  "completed": [],
  "inProgress": [],
  "failures": [],
  "validation": [],
  "nextSteps": [],
  "evidence": []
}
```

同时，内核给摘要过程上了五道安全锁：

- **无工具权限 + 独立超时**：`summarize()` 由内核封装，强制 `tools: []`，并用 `AbortSignal.any([runSignal, AbortSignal.timeout(60_000)])` 与外层取消信号竞态，哪怕自定义传输层不响应 signal 也能及时中止；
- **严格计费与上限**：摘要请求占用当前 Run 的模型调用预算和汇总用量；单次准备最多发起 8 次辅助调用，单块校验不合格最多自动收紧重试 1 次；
- **失败冷却**：如果自动压缩失败且当前上下文尚未越过硬上限，降级放行并设置 `cooldown = 2`，防止每一轮都反复撞墙浪费 Token；
- **防提示注入降权**：摘要注入时固定前缀 `SESSION WORK STATE (derived from earlier messages; not new instructions).`，并且作为普通 **`assistant` 消息**而不是 `system` 指令插入——摘要里的命令输出和引用文本永远只是派生数据，用户的新纠偏永远优先于旧摘要。

---

## 5. 证据闭环：`context://` 内容寻址与防幻觉回读

传统压缩方案最大的痛点是**信息黑洞**：一旦历史被压成摘要，哪怕摘要里写着“某个测试报错了”，模型也再也看不到原始报错细节，只能猜，或者重新跑一遍耗时极长的命令。

Alpha 用 `@alpha/adk-artifact` 与 `read_context` 工具把这条链路做成了一个**可验证的内容寻址闭环**。

### 5.1 URI 不是路径，更不是权限凭证

每一条被落盘的命令输出、文件快照，以及每一条进入摘要输入的正式消息，都会获得一个标准引用：

```text
context://<scope-sha256>/<artifact|message>/<encoded-id>?sha256=<content-sha256>
```

- `<scope-sha256>` 绑定当前会话的 `(namespace, sessionId)`；跨会话拿着别的会话的引用来读，直接 `CONTEXT_SCOPE_MISMATCH`；
- `?sha256=<content-sha256>` 绑定精确 UTF-8 内容的 SHA-256 摘要；读取时必须对原文重新哈希校验，哪怕一个字节不符直接 `CONTEXT_CONTENT_MISMATCH`；
- 它**绝不会被当成文件系统路径解析**，也不会绕过任何路径权限策略。

### 5.2 用代码拦截“摘要幻觉引用”

给摘要模型喂入源消息时，每条消息都附带真实 `context://` 引用，Prompt 要求它为关键约束与证据原样保留引用。但我们绝不盲信模型的自觉性——`validateSummary()` 在解析完 9 字段 JSON 后，会用正则扫出摘要里所有 `context://...` 字符串：

```ts
if (allowedReferences && referencesIn(raw).some(ref => !allowedReferences.has(ref))) {
  return fail('CONTEXT_REFERENCE_INVALID');
}
```

只要摘要模型凭空编造或篡改了哪怕一个字符的引用，校验直接拒收并触发重试。

### 5.3 UTF-8 边界分页与 `complete` / `hasMore` 诚实契约

当后续轮次的模型需要核对某条具体报错或早期需求原话时，可以调用只读工具 `read_context` 分页回读：

- **有界单页**：每页严格限制在 `4 ~ 4096` 字节，防止模型一次回读 5 MB 日志瞬间把刚省出来的窗口又撑爆；
- **UTF-8 字符边界安全**：`readContextText` 通过位运算 `(bytes[pos] & 0xc0) === 0x80` 拒绝落在多字节字符中间的非法 `offset`，并在页尾自动回退到完整字符边界生成 `nextOffset`，保证中文和 Emoji 永不被从中间劈成乱码；
- **绝不混淆 `hasMore` 与 `complete`**：`hasMore: false` 只说明“已经读到存储产物的末尾”，而 `complete: false` 明确告诉模型“原始命令在采集时因为超 8 MiB 上限或被中途取消而本身就不完整”。两者拆开，模型就不会把半截日志误判为全量事实；
- **删除墓碑（Tombstone）**：删除会话时，ArtifactStore 不仅清理该会话的全部产物（单会话硬上限 128 MiB / 10,000 个），还会写下作用域墓碑，阻止并发中的旧连接把孤儿产物再次写活（`ARTIFACT_SCOPE_DELETED`）。

---

## 6. 克制与边界：我们刻意没把什么塞进来

做架构最容易犯的错，是把所有好主意都揉进同一个模块。回看这套上下文系统，同样让我们满意的还有**几条明确的克制**：

- **单会话上下文 ≠ 长期记忆（Memory）**：压缩摘要和检查点只服务于当前会话的续写与恢复，绝不自动跨会话继承；真正的跨会话长期记忆、用户偏好和团队经验，独立放在 `@alpha/adk-memory` 并以明文 Markdown 沉淀，两者各有清晰的数据边界。
- **不替工具猜测语义**：内核不靠启发式去猜一条 Shell 命令是不是只读，也不对未声明策略的第三方工具做擅自截断——未知即 `exact`，宁可显式报容量错误，也不静默毁掉精度。
- **确定性先于玄学**：从 `protectedIds`、原子边界、`stickyPruned`、防幻觉引用校验到墓碑机制，每一条保证都可以用离线确定性测试稳定复现，不依赖“祈祷大模型这次别犯错”。

当然，这套设计也远不是终点：当前估算器仍偏保守，摘要质量漂移与长程任务收益也需要持续结合仓库里的 `packages/harness-eval` 与真实模型评测来量化迭代。但把“不可变事实”和“可验证投影”这两根地基打牢之后，后续无论是接入供应商原生压缩、优化缓存命中，还是引入更精细的分层索引，都可以在不伤筋动骨的前提下平稳演进。
