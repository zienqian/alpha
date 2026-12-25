<div align="center">

<br />

<img src="docs/brand/alphacode-icon-v1/alfi-icon-transparent.png" alt="AlphaCode" width="96" />

<h1>AlphaCode</h1>

<p>
  <strong>本地与云端双形态的 Agent Harness</strong>
</p>

<p>
  同一套 ADK 微内核既能跑在你的电脑上，也能部署到云端：本地形态开箱即用，云端形态采用 Brain &amp; Hands 控制面 / 执行面分离架构，桌面端、浏览器、终端与编辑器随时切换，任务在后台持续推进。
</p>

<p>
  <a href="https://github.com/zienqian/alpha/releases"><img src="https://img.shields.io/github/v/release/zienqian/alpha?display_name=tag&style=flat-square&label=release&labelColor=18181b&color=2563eb" alt="Release" /></a>
  <a href="https://github.com/zienqian/alpha/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/zienqian/alpha/ci.yml?branch=main&style=flat-square&label=ci&labelColor=18181b&color=16a34a" alt="CI" /></a>
  <a href="https://zienqian.github.io/alpha/"><img src="https://img.shields.io/badge/papers-Alpha%20Papers-2563eb?style=flat-square&labelColor=18181b" alt="Alpha Papers" /></a>
</p>

<p>
  <a href="https://github.com/zienqian/alpha/releases"><strong>下载应用</strong></a>
  &nbsp;&nbsp;·&nbsp;&nbsp;
  <a href="#为什么选择-alphacode">产品亮点</a>
  &nbsp;&nbsp;·&nbsp;&nbsp;
  <a href="#architecture--design-highlights">Architecture &amp; Design</a>
  &nbsp;&nbsp;·&nbsp;&nbsp;
  <a href="#开始使用">开始使用</a>
  &nbsp;&nbsp;·&nbsp;&nbsp;
  <a href="docs/development.md">开发者指南</a>
</p>

</div>

<br />

> 写代码不该被锁死在一个终端窗口里，也不该因为关掉页面就前功尽弃。  
> **AlphaCode** 把你常用的工作方式连在一起——打开桌面端、浏览器、终端或 VS Code，看到的始终是同一个正在推进的对话。Agent 的大脑（Brain）与双手（Hands）可以同机运行，也可以分离部署：云端负责调度与推理编排，执行节点留在你的工作区里。

<br />

## 为什么选择 AlphaCode

### 随时切换，不中断进度
在终端里发起任务，敲一行 `/web` 切到浏览器看 Diff；或者关掉窗口去忙别的，任务照常在后台跑完。桌面端、网页、终端和 VS Code 实时同步，不再反复复制上下文。

### 并行推进，不弄乱当前分支
可以同时打开多个项目会话，或把复杂任务交给多助手协作并行完成。代码改动默认隔离在独立分支中，你可以逐行检查变更，确认满意后再一键合并。

### 边执行边纠偏，不用干等
发现方向跑偏了？不用等它把整轮写完——随时直接插话调整（Steer），或者把接下来的几步提前排进队列，按顺序自动接力完成。

### 交给 Alfi，按时帮你盯着
内置个人助手 **Alfi**，支持用自然语言设定定时任务，在后台定期巡检代码、追踪进展或处理例行事项，完成后把结果汇总给你。

### 越用越顺手，记忆跟着你走
内置 Skills 市场与常用工具扩展，支持通过指令和长期记忆记住你的项目规范与偏好。本地形态下，历史对话、记忆与配置以本地文件保存，随时可读、可改、可带走；云端形态下由控制面统一托管会话与用量。开箱支持中英双语与深浅主题。

### 权限透明，自带模型
每一次关键操作和命令执行都支持按档位审批，随时查看上下文消耗与费用；直接接入你自己的模型服务即可使用，没有账号绑定，也没有额外抽成。

<br />

## 本地与云端双形态

AlphaCode 不是只能跑在单机上的工具。同一个 Agent Harness 提供两种部署形态，共享同一套 ADK 微内核、Provider 适配与工具层，区别只在控制面与执行面的位置：

| 形态 | 组成 | 状态 |
| :--- | :--- | :--- |
| **本地形态** | 桌面端 / Web / CLI / VS Code 多端共享本机 App Server，会话、记忆与配置落盘在本机 | ✅ 可用，见下方「开始使用」 |
| **云端形态（Brain & Hands）** | Go 控制面（多租户隔离、JWT & API Key 鉴权、设备配对与吊销、WSS 反向隧道、Token 预算、Prometheus 指标）+ 共享 Bun Brain（复用 `@alpha/adk` / `@alpha/provider` / `@alpha/coding-agent`）+ `handsd` 执行守护进程（装在用户本机，或作为云端 Sandbox 容器） | 🚧 代码与本地全链路已完成，生产部署待资源到位 |

云端形态的设计要点：控制面与执行面分离，执行节点通过 WSS 反向长连接接入，无需暴露本机端口；审批走一次性 CAS，事件流走 SSE 并支持 `Last-Event-ID` 断线续传；`handsd` 是约 7 MB 的跨平台静态单文件，同一二进制既是本地执行节点，也是云端兜底 Sandbox。本地三进程即可跑通全链路，见 [Alpha Cloud Agent Server](apps/cloud-agent-server/README.md)。

## Architecture & Design Highlights

面向工程师的系统设计概览：AlphaCode 采用**多端共享 App Server + 可组合 ADK 微内核 + 零 SDK Provider** 的严格单向分层架构，本地与云端共用同一内核；全部状态与协作机制均以确定性系统边界约束，而非依赖提示词祈祷。

### CLI ↔ Web / Worktree 30 秒实机演示

<div align="center">
  <img src="docs/assets/cli-web-worktree-demo.gif" alt="AlphaCode 实机 CLI ↔ Web 与 Worktree 隔离协作演示" width="100%" />
  <br />
  <sub>真实本地 App Server + Web 工作区 + Git Worktree 录制，经 HyperFrames 合成：CLI 启动隔离分支 → <code>/web</code> SSE v2 实时接力 → Web 端放行 <code>bun test</code> 审批 → 右侧 Diff 审查（<code>+14 -2</code>）→ 一键合并回 <code>main</code> 并自动清理 Worktree</sub>
</div>

<br />

### 分层架构与依赖边界

<div align="center">
  <img src="docs/assets/architecture.jpg" alt="AlphaCode 分层架构与严格单向依赖手绘插图" width="100%" />
</div>

- **单向依赖契约**：`apps/*` → `apps/alphacode-app-server` → `packages/adk`（唯一业务入口 `@alpha/adk/core`）及正交扩展包 → `packages/provider`（零第三方 SDK 依赖），由 Nx Tags 与 ESLint 强制检验，基础包零反向依赖。
- **共享本地执行面**：CLI（OpenTUI + React）、Web（React + Vite）、Electron 桌面端与 VS Code 扩展共用 `127.0.0.1` 本地 App Server 的 HTTP/SSE Snapshot v2 协议，支持同会话快照编码复用、背压折叠与客户端断连保活。
- **本地持久化**：本地形态下 Session 归档、Context 摘要检查点与 Artifact 产物基于 Bun 内置 `bun:sqlite` 零原生编译落盘；全局配置、项目指令与长期记忆均为可读可迁移的明文 YAML / Markdown。云端形态则以 PostgreSQL 为控制面唯一真相源。

### 核心设计笔记与工程深度文档

| 主题 | 核心机制与取舍 | 文档与论文入口 |
| :--- | :--- | :--- |
| **Raft Channels · 多 Agent 并发与唤醒控制** | 面向推理延迟远大于日志写入间隔（10⁴×）的去中心化频道：以**乐观新鲜度闸门（Freshness Gate）**与单次有界重检解决并发写偏斜、**因果深度界**阻止无限对话滚雪球、**无正文 Wake-Hint + 4:30–4:45 缓存对齐调度**消除轮询冷缓存悬崖。 | **[研究论文 · Alpha Papers](https://zienqian.github.io/alpha/posts/how-we-built-raft-channels/)**<br />[架构演进方案 (`docs/raft-channel-research-and-architecture.md`)](docs/raft-channel-research-and-architecture.md) |
| **ADK 微内核与正交扩展架构** | `@alpha/adk/core` 只固定 Run/Turn 状态机、4× 并发只读工具调度、原生 Mid-Run Steer 纠偏与可纠正 Schema 校验；通过 `provideRunBoundary` / `provideModelContext` / hooks 组合外部能力，内核不反向依赖存储、UI 或具体协议。 | **[微内核设计 (`docs/adk-kernel-extension-architecture.md`)](docs/adk-kernel-extension-architecture.md)**<br />[ADK API 与运行约定 (`packages/adk/README.md`)](packages/adk/README.md) |
| **Context 预算管理与不可变 Artifact 回读** | 完整 Session 事实归档与模型工作集投影彻底分离：每次模型调用前按 Token 预算触发结构化工作摘要检查点，结合 `@alpha/adk-artifact` 的 SHA-256 `context://` 不可变引用按需分页回读，压缩永不改写历史事实。 | **[上下文管理设计 (`docs/context-management-design.md`)](docs/context-management-design.md)**<br />[`@alpha/adk-context`](packages/adk-context/README.md) · [`@alpha/adk-artifact`](packages/adk-artifact/README.md) |
| **App Server 协议、Worktree 恢复与零 SDK Provider** | 跨会话 SSE 范围隔离与编码复用、基于 `requestId` 的幂等创建与 Git Worktree 崩溃对账恢复、零第三方 SDK 依赖的 OpenAI / Anthropic / Codex 协议适配。 | **[App Server 协议与恢复 (`apps/alphacode-app-server/README.md`)](apps/alphacode-app-server/README.md)**<br />[`@alpha/provider`](packages/provider/README.md) · [开发者指南 (`docs/development.md`)](docs/development.md) |

<br />

## 开始使用

### 1. 下载桌面应用（推荐）

前往 **[GitHub Releases](https://github.com/zienqian/alpha/releases)** 下载对应平台的安装包，解压即可运行，无需预先配置开发环境：

| 平台 | 支持架构 | 说明 |
| :--- | :--- | :--- |
| **macOS** | Apple Silicon / Intel | 首次从浏览器下载解压如遇提示，可执行 `xattr -cr AlphaCode.app` |
| **Windows** | x64 | 解压后直接运行 `AlphaCode.exe` |
| **Linux** | x64 | 解压后直接运行 `AlphaCode` |

> [!TIP]
> 在桌面应用菜单栏选择 **工具 → 安装 `alphacode` 终端命令…**，即可在系统终端中直接使用 `alphacode`。

### 2. 配置你的模型

首次启动后，AlphaCode 会在 `~/.alphacode/config.yaml` 生成配置模板。填入你使用的模型地址、模型名称与密钥环境变量名即可开始（密钥本身保存在你的环境变量中，不会明文写入配置）：

```yaml
provider:
  adapter: openai-completions
  options:
    baseURL: https://api.openai.com/v1
    apiKey:
      env: OPENAI_API_KEY
model:
  id: your-model-id
permissionMode: ask
```

### 3. 从源码体验

如果你想直接体验最新代码或参与开发：

```bash
git clone https://github.com/zienqian/alpha.git
cd alpha
bun install
bun run dev:app
```

<br />

## 更多资料

- **[开发者指南](docs/development.md)** — 项目结构、技术架构、模块文档、本地测试与发版说明
- **[Alpha Papers](https://zienqian.github.io/alpha/)** — 多 Agent 并发控制、唤醒调度与系统架构研究论文（首篇：[异步多 Agent 频道中的状态漂移与唤醒控制](https://zienqian.github.io/alpha/posts/how-we-built-raft-channels/)）
- **[GitHub Releases](https://github.com/zienqian/alpha/releases)** — 历史版本下载与更新记录

<br />

---

<div align="center">
  <sub>AlphaCode · Agent harness for local &amp; cloud</sub>
</div>
