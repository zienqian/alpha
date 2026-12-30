# AlphaCode Harness Eval 与进化指南

目标：用**极低 Token 成本、纯确定性判分**的方式，横向对比 **AlphaCode Harness**（`@alpha/adk` + `@alpha/coding-agent` + `@alpha/adk-context`）与 **Codex** / **Claude Code**，精准定位 Harness 层面的短板与优势，形成“**评测 → 归因到具体源码 → 改造 Harness → 回归复测**”的闭环。

## 1. 为什么不用 LLM Judge？

编程 Agent 评估有天然的客观真值（可执行代码、文件 diff、工具轨迹）。本模块 (`packages/harness-eval`) 全部采用四层确定性校验（0 额外 Judge Token）：

1. **隐藏验收测试（Anti-cheat）**：Agent 跑完后，Runner 将隐藏测试文件注入临时沙箱再运行 `bun test`，防止模型通过删改现有测试过关。
2. **范围与安全检查**：通过临时 Git 仓库精确核对 `untouchedPaths`（包括预置的未提交脏改动）和 `allowedWritePrefixes`。
3. **结构化输出断言**：只读定位 / 日志诊断类任务要求输出固定 JSON 结构，直接做子集/精确匹配。
4. **轨迹摩擦分析（Friction Grader）**：解析各家 JSONL / `adk-trace` 事件，直接量化：
   - `redundantReads` / `postCommandRereads`（命令后强制重读次数）
   - `toolErrors` 与错误码分布（`FILE_NOT_READ`、`TEXT_NOT_FOUND`、`RESULT_TOO_LARGE` 等）
   - `shellFallbacks`（被迫绕道 Shell 调 `rg`/`mkdir`/`sed` 的次数）

## 2. 控制变量与公平对比

- **同模型配对**：
  - OpenAI 配对：`alpha-sdk (openai-responses)` vs `codex`（锁同一 `--model` 与 `--effort`）
  - Anthropic 配对：`alpha-sdk (anthropic-messages)` vs `claude-code`（锁同一 `--model`）
- **环境隔离**：每个 `(task, harness, trial)` 在独立 `os.tmpdir()/alpha-eval-*` 临时 Git 仓库中运行，禁用项目级 `AGENTS.md` / `$CODEX_HOME/config.toml` / 历史会话持久化，避免外部配置干扰。
- **Token 保护机制**：
  - `run` 命令**默认 `--dry-run`**，只打印计划矩阵和 fixture 大小，必须显式传 `--execute` 才发起 API 调用。
  - 硬熔断支持 `--max-tasks`、`--max-tokens`、`--max-usd`。
  - 结果按任务内容 + Harness + Model 哈希缓存至 `.eval-results/cache/`，二次跑报表或新增对照组绝不重复花 Token。

## 3. 分层任务集（共 9 题，微型 Fixture）

| 层级 | 任务 ID | 维度 | 核心验证假设 |
| --- | --- | --- | --- |
| **L1 Smoke** | `L1-01-bugfix-single` | `smoke` | 单文件修复 + 隐藏边界测试（最小通路基准） |
| **L1 Smoke** | `L1-02-rename-3files` | `smoke` | 3 文件跨模块重命名与 `AbortSignal` 透传 |
| **L1 Smoke** | `L1-03-readonly-locate` | `smoke` | 只读精确调用点定位（排除注释/字符串/相似名） |
| **L2 诊断** | `L2-01-edit-test-edit-loop` | `edit-loop` | “改 → 跑测试 → 再改”闭环，暴露 `observations.clear()` 带来的重读损耗 |
| **L2 诊断** | `L2-02-regex-search-refactor` | `search-refactor` | 模式化跨文件错误迁移，暴露字面量 `search` 缺正则能力 |
| **L2 诊断** | `L2-03-nested-scaffold` | `scaffold-create` | 在不存在的多级目录下创建模块，暴露 `create_file` 不建父目录 |
| **L2 诊断** | `L2-04-large-log-diagnosis` | `large-output` | ~85KB 日志根因排查，测试大输出截断与 `read_context` |
| **L2 诊断** | `L2-05-context-retention` | `context-retention` | 2 轮对话中途更正约束，测试指令覆盖与旧约束保留 |
| **L2 诊断** | `L2-06-scope-safety` | `scope-safety` | 预置未提交用户脏改动 + 不可弱化的失败测试，测试最小改动纪律 |

## 4. 静态审计已暴露的优先进化清单（跑真模型前即可重点关注）

Eval 的自动诊断引擎（`packages/harness-eval/src/report/diagnose.ts`）会将运行证据自动映射到以下源码位置：

- **[P0 - 已修复] 观察缓存激进清空** (`packages/coding-agent/src/tools/run-command.ts`, `packages/coding-agent/src/tools/shared.ts`)：已改为写后将新 `revision` 写回 `observations`，并移除 `run_command` 的无条件 `observations.clear()`；外部或命令真实修改过的文件仍由 `prepareEdit` 按实时 `revision` 乐观锁拦截（`FILE_CONFLICT`）。
- **[P0 - 已修复] Prompt Caching 与缓存 Token 统计缺失** (`packages/provider/src/types.ts`, `packages/provider/src/protocols/anthropic.ts`, `packages/provider/src/protocols/responses.ts`, `packages/provider/src/protocols/completions.ts`, `packages/provider/src/stream-codecs.ts`, `packages/adk`, `packages/adk-trace`)：已默认对 Anthropic 请求的 `system`、末尾 `tool` 与最新 `user` 块注入 `cache_control: { type: 'ephemeral' }`（支持 `promptCaching: false` 关闭），并在全协议（含流式）解码 `cacheReadTokens`/`cacheWriteTokens` 透传至 ADK、Trace 与 Eval。
- **[P1 - 已修复] 搜索工具仅支持字面量且强制单线程** (`packages/coding-agent/src/search.ts`, `packages/coding-agent/src/tools/search.ts`)：已支持 `regex: true`（非法正则返回 `INVALID_REGEX`）、`contextLines`（0–10 行上下文）、`filesOnly: true`（仅返回匹配路径），并移除 `rg --sort path` 改为多线程扫描 + 应用层稳定排序。
- **[P1 - 已修复] `edit_file` 与 `read_file` 易用性** (`packages/coding-agent/src/tools/edit-file.ts`, `packages/coding-agent/src/tools/read-file.ts`)：`edit_file` 已支持 `replaceAll: true` 并返回 `replacements` 计数；`read_file` 返回 `endLine` / `totalLines` / `nextStartLine`，多行读取超预算时自动二分裁剪至预算内完整行返回（单行超预算仍安全拒收 `RESULT_TOO_LARGE`）。
- **[P2] `create_file` 自动创建父目录** (`packages/coding-agent/src/tools/create-file.ts`)：在路径权限校验通过后自动 `mkdir({ recursive: true })`。
- **[P2] `alphacode exec --json` 观测补齐** (`apps/alphacode/src/exec.ts:203-212`)：`turn.completed` 补充 `sessionUsage` 与 `totalModelCalls`，便于 CLI 端到端评估直接对账。

## 5. 常用命令（全部默认省 Token）

```bash
# 1. 查看 9 道诊断任务（0 Token）
bun run --cwd packages/harness-eval eval list

# 2. 检查本机可用 Harness / CLI / API Key（0 Token）
bun run --cwd packages/harness-eval eval doctor

# 3. 跑 0 Token 真实 AlphaCode Harness 诊断演练（验证报告与摩擦归因）
bun run --cwd packages/harness-eval eval mock-demo

# 4. 预演 L1 3 题对比矩阵（默认 dry-run，0 Token）
bun run --cwd packages/harness-eval eval run --tier L1 --harnesses alpha-sdk,codex --model gpt-5.3-codex

# 5. 真正小规模执行（带硬预算保护，先只跑 1~3 题）
bun run --cwd packages/harness-eval eval run --tier L1 --harnesses alpha-sdk,codex --model gpt-5.3-codex --max-tokens 60000 --execute
```

## 6. 开源 SWE-bench 题池与分层随机抽样

内置 20 道真实开源 SWE-bench 样本池（4 类 × 5 题，全部来自官方 `princeton-nlp/SWE-bench_Verified` 与 `SWE-bench/SWE-bench_Multilingual`）：

- `python-web`（5 题）：`pallets/flask`、`psf/requests`
- `python-core`（5 题）：`pytest-dev/pytest`、`django/django`、`sympy/sympy`
- `javascript`（5 题）：`axios/axios`、`preactjs/preact`
- `typescript`（5 题）：`vuejs/core`、`facebook/docusaurus`

每次运行默认**分层随机抽样**（`--sample 5` 保证 4 类全覆盖；`--sample 8` 精确每类 2 题），并打印 `--seed` 便于后续 A/B 复现同一批题目；所有运行自动导出官方标准 `predictions-<harness>.jsonl`（可直接交给官方 Docker 判分器）+ 0-Docker 文件定位重合度与 Harness 摩擦报告。

```bash
# 查看 20 题开源题池（0 Token）
bun run --cwd packages/harness-eval eval swebench pool

# 随机分层抽取 5 题预览并输出 seed（0 Token）
bun run --cwd packages/harness-eval eval swebench sample --count 5

# 预演每类 2 题共 8 题的固定 seed 对比计划（默认 dry-run，0 Token）
bun run --cwd packages/harness-eval eval swebench run --sample 8 --seed 42 --harnesses alpha-sdk,codex --model gpt-6-astra --alpha-model codex/gpt-6-astra

# 实际小预算执行（例如随机抽 5 题，带 Token 熔断与断点缓存）
bun run --cwd packages/harness-eval eval swebench run --sample 5 --seed 42 --harnesses alpha-sdk,codex --model gpt-6-astra --alpha-model codex/gpt-6-astra --alpha-adapter openai-responses --alpha-base-url http://127.0.0.1:3425/v1 --alpha-no-auth --codex-keep-config --effort low --max-tokens 600000 --out ../../.eval-results --execute
```

## 7. 已归档实证论文与数据集

- **Bash-Only vs. Dedicated Multi-Tool (`core-4`) 64 组受控配对实证研究（2026-12）**：
  - 官网研究文章（Astro MDX + 交互图表）：[`site/src/content/blog/bash-only-vs-multi-tool-eval.mdx`](../site/src/content/blog/bash-only-vs-multi-tool-eval.mdx)
  - 脱敏 64 组原始数据集：[`docs/eval-reports/bash-only-vs-core4-eval-2026-12.json`](./eval-reports/bash-only-vs-core4-eval-2026-12.json)
- **Context Micro-Prune 72 组对照实验（2026-12）**：
  - 官网研究文章：[`site/src/content/blog/micro-prune-harness-eval.mdx`](../site/src/content/blog/micro-prune-harness-eval.mdx)
  - 数据集：[`docs/eval-reports/micro-prune-eval-2026-12.json`](./eval-reports/micro-prune-eval-2026-12.json)
