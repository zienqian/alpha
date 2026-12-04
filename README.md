<p align="center">
  <br>
  <img src="apps/alphacode-web/public/icons/alphacode-180.png" alt="AlphaCode" width="104" />
</p>

<h1 align="center">AlphaCode</h1>

<p align="center">
  本地优先、多端协同的 AI 编程工作台
</p>

<p align="center">
  <a href="https://github.com/zienqian/alpha/releases"><img src="https://img.shields.io/github/v/release/zienqian/alpha?display_name=tag&style=flat-square&label=release&labelColor=18181b&color=2563eb" alt="Release" /></a>
  <a href="https://github.com/zienqian/alpha/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/zienqian/alpha/ci.yml?branch=main&style=flat-square&label=ci&labelColor=18181b" alt="CI" /></a>
</p>

<p align="center">
  <a href="https://github.com/zienqian/alpha/releases">下载应用</a>
  &nbsp;&nbsp;·&nbsp;&nbsp;
  <a href="#特性">特性</a>
  &nbsp;&nbsp;·&nbsp;&nbsp;
  <a href="#开始使用">开始使用</a>
  &nbsp;&nbsp;·&nbsp;&nbsp;
  <a href="docs/development.md">开发指南</a>
</p>

<br>

**AlphaCode** 将桌面应用、Web 工作区与终端 CLI 连接至同一个本地引擎，让 AI 协作不再局限于单一窗口。任务在后台持续运行，跨端实时同步，数据完全留在本地。

<br>

## 特性

- **多端协同** — 桌面端、浏览器与终端共享同一会话与引擎，随时无缝切换，关闭窗口不中断任务
- **多 Bot 与 Worktree 隔离** — 为项目配置常驻 Bot 并行推进任务，代码修改默认在隔离分支中完成，审阅 Diff 后再合并
- **排队与实时引导** — 执行中可连续排队后续指令，或随时一键引导（Steer）纠偏，无需等待整轮结束
- **多会话画布与秒搜** — 拖拽分屏并行处理多个项目，全局快捷键毫秒级检索全部历史对话
- **Skills 与长期记忆** — 内置 Skills 市场与标准技能扩展；跨会话记忆以明文 Markdown 存在本地，随时可读可改
- **安全可控** — 三档细粒度权限审批、多模态附件、执行追踪与自带模型接入，开箱支持中英双语与深浅主题

<br>

## 开始使用

### 桌面应用（推荐）

前往 [GitHub Releases](https://github.com/zienqian/alpha/releases) 下载对应平台发行包（支持 macOS、Windows 与 Linux），解压即用，无需预先安装 Node 或 Bun。

> 在桌面端菜单选择 **工具 → 安装 `alphacode` 终端命令…**，即可同步启用终端 CLI。

### 从源码运行

```bash
git clone https://github.com/zienqian/alpha.git
cd alpha
bun install
bun run dev:app
```

首次启动会自动在 `~/.alphacode/config.yaml` 生成配置模板，填入你的模型端点与环境变量名即可开始。详细配置与命令行说明见 [CLI 文档](apps/alphacode/README.md) 与 [桌面应用文档](apps/alphacode-app/README.md)。

<br>

## 生态与文档

AlphaCode 构建于本仓库内的模块化 **Alpha ADK** 框架之上，核心能力可独立复用：

- [AlphaCode App](apps/alphacode-app/README.md) · [Web](apps/alphacode-web/README.md) · [CLI](apps/alphacode/README.md) · [App Server](apps/alphacode-app-server/README.md) — 多端应用与本地共享引擎
- [Alpha ADK](packages/adk/README.md) · [Coding Agent](packages/coding-agent/README.md) · [Provider](packages/provider/README.md) — Agent 微内核、编程工具与多协议模型适配
- [Session](packages/adk-session/README.md) · [Memory](packages/adk-memory/README.md) · [Context](packages/adk-context/README.md) · [Artifact](packages/adk-artifact/README.md) · [Trace](packages/adk-trace/README.md) — 会话归档、长期记忆与可观测性扩展
- [开发者指南](docs/development.md) — Monorepo 架构、本地测试、CI 构建与自动发版说明

<br>

---

<p align="center">
  <sub>Built with <a href="packages/adk/README.md">Alpha ADK</a></sub>
</p>
