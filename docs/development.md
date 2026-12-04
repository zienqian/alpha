# 开发者指南

本文档面向参与 **Alpha / AlphaCode** 源码开发、模块扩展、联调验证与 CI 发布的开发者。产品介绍与安装使用请返回 [项目首页](../README.md)。

---

## 本地运行

全仓库开发使用 **Bun 1.4.4**（见 [`.bun-version`](../.bun-version)），安装与任务执行统一使用 Bun。列表与搜索功能在运行时需要 `ripgrep`。

```powershell
bun install --frozen-lockfile
```

### 终端客户端（AlphaCode CLI）

```powershell
bun run dev
```

开发模式直接运行最新源码，无需预先 `build`。想在其他项目目录中体验最新开发版，可先在仓库根目录执行一次：

```powershell
bun run link:dev
```

随后在任意目标项目目录执行 `alphacode` 即可直接链接到当前仓库源码；更新代码后退出重开生效，`alphacode --watch` 支持源码变更自动重启。模型配置默认沿用仓库 `.env.local`（首次使用可参考 [`.env.example`](../.env.example)）。完整命令见 [AlphaCode CLI 文档](../apps/alphacode/README.md)。

### 桌面应用与 Web 工作区

| 命令 | 说明 |
| --- | --- |
| `bun run dev:app` | 启动 Electron 桌面客户端，自动连接 Vite 与共享 App Server；前端热更新，主进程变更自动重启 |
| `bun run dev:web` | 启动浏览器开发服务（`127.0.0.1:5173`），带真实 API / SSE 代理 |
| `bun run dev:server` | 独立启动本地 App Server（源码模式） |
| `bun run build:app` | 构建 Web 页面、Electron 主进程与 preload |
| `bun run package:app` | 打包包含 Electron、Bun、CLI、App Server 与 ripgrep 的独立应用目录（Windows 入口为 `apps/alphacode-app/dist/AlphaCode-win32-x64/AlphaCode.exe`） |

运行方式、测试及打包边界详见 [AlphaCode App 文档](../apps/alphacode-app/README.md) 与 [AlphaCode Web 文档](../apps/alphacode-web/README.md)。

---

## 仓库目录与依赖边界

### 应用层（`apps/`）

- [`apps/alphacode-app`](../apps/alphacode-app/README.md)：Electron 桌面外壳，加载 `alphacode-web` 构建产物并连接随包 Bun App Server。
- [`apps/alphacode-web`](../apps/alphacode-web/README.md)：React + Vite Web 会话工作区，与 CLI / 桌面端共享服务与会话。
- [`apps/alphacode`](../apps/alphacode/README.md)：OpenTUI + React 终端客户端，通过 App Server 提供流式 Markdown 回复与本地交互。
- [`apps/alphacode-app-server`](../apps/alphacode-app-server/README.md)：独立本地应用服务，负责会话、Agent 执行、多 Bot 调度、Worktree、队列、审批、Skills、Memory、Trace 与 HTTP/SSE。
- [`apps/cloud-agent-server`](../apps/cloud-agent-server/README.md)：独立的云端 Agent Go 后端服务模板（Gin + GORM + PostgreSQL/SQLite，独立 `go.mod`）。
- [`apps/example-agent`](../apps/example-agent)：组装 Provider 与 ADK 的最小示例，默认离线运行。

### 框架与基础包（`packages/`）

- [`packages/adk`](../packages/adk/README.md)：带内置 Loop 的单 Agent 微内核（唯一业务入口 `@alpha/adk/core`）。
- [`packages/provider`](../packages/provider/README.md)：零第三方 SDK 依赖的模型配置与协议适配（OpenAI Completions / Responses、Anthropic Messages、Codex Responses）。
- [`packages/coding-agent`](../packages/coding-agent/README.md)：六个静态编程工具、`readSkill`、`read_context`、cwd 上下文与跨平台 Shell 执行。
- [`packages/adk-session`](../packages/adk-session/README.md)：可选的会话管理与 Memory / SQLite 归档扩展。
- [`packages/adk-memory`](../packages/adk-memory/README.md)：本地优先的跨会话长期记忆扩展（Markdown 主题文件 + SQLite FTS5 + 两阶段整理）。
- [`packages/adk-context`](../packages/adk-context/README.md)：上下文预算、摘要检查点与原始消息引用回读。
- [`packages/adk-artifact`](../packages/adk-artifact/README.md)：会话隔离的不可变文本产物、内容校验引用与 Memory / SQLite 存储。
- [`packages/adk-trace`](../packages/adk-trace/README.md)：独立的 Fail-Open 执行链路追踪扩展。

### 依赖方向

AlphaCode App Server 在应用层组装 Coding、Session、Memory、Context、Artifact、Trace、ADK 与 Provider；CLI 通过服务客户端接口接入，Web / 桌面端使用 HTTP/SSE。

- 基础包不反向依赖 AlphaCode 业务。
- Coding 复用 core 工厂与插件，Session 仅引用 core 公开类型，两者不互相依赖。
- ADK 仅通过公开类型单向依赖 Provider，内核不反向依赖扩展。
- 使用 Nx 标签、ESLint 与产物测试检查跨包与运行时边界。ADK 的唯一业务入口是 `@alpha/adk/core`。

---

## 开发规范与常用命令

根目录 `workspaces` 管理应用与库包，`bun.lock` 固定全部依赖；Nx 负责任务编排与缓存，ESLint 检查包边界，`tsrs` 负责库包构建与全仓类型检查。终端与 Web 统一使用 React：AlphaCode 通过 Bun 原生 JSX 转换与 `@opentui/react` 构建，Web 使用 React DOM、Vite 与 `@vitejs/plugin-react`。

### 导入约定

- 相对模块的 `import` / `export` 统一省略代码扩展名（如 `./config`、`../contracts`），类型导入与动态 `import()` 遵循同一约定，由 ESLint 检查。
- 跨包统一使用公开入口（如 `@alpha/adk/core`）；JSON 等资源导入、`package.json` 入口和文件系统路径保留实际扩展名。

### 构建、检查与测试

```sh
bun install --frozen-lockfile
bun run build
bun run typecheck
bun run lint
bun run test
bun run i18n:check
bun run graph
```

- `bun run graph`：打开 Nx 项目依赖图。
- `bun run test`：执行 Nx 完整测试任务（先构建依赖）。终端与库包使用 `bun:test`，Web 使用 Vitest + jsdom + React Testing Library。普通测试均使用离线夹具，不自动请求外部模型。
- `bun run test:app`：验证桌面协议、服务连接与 SSE 转发（桌面源码工程名 `alphacode-app`，对外产品名 **AlphaCode**）。
- 包名目前均为内部 `private` 占位名称，尚未配置 npm 自动发布。

### 运行时与编译器说明

- **SQLite**：Session / Memory / Artifact / Trace 使用 Bun 内置的 `bun:sqlite`，无需第三方驱动或原生编译。数据库表结构与归档 `formatVersion=1` 保持向后兼容，历史夹具用于回归验证恢复、重放与续写。
- **Shell 与进程**：`@alpha/coding-agent` 直接接收 `cwd`，进程通过 `cross-spawn` 启动，按 OpenCode 路线选择 Shell 与处理取消。
- **tsrs 与 TypeScript**：构建和类型检查使用 Rust 实现的 `tsrs`（TypeScript 7.1 beta 实验版本，固定在锁文件中）。根依赖中的 TypeScript 6.0 供 ESLint TypeScript 工具使用，与 `tsrs` 编译器版本不同。遇到 `tsrs` 诊断问题时，可用 `bun --bun run tsc -p packages/adk/tsconfig.json --noEmit` 辅助排查（两者诊断不保证完全一致）。

---

## 模块联调与真实模型探针

真实模型联调需单独配置并显式运行，不在默认测试或 Nx 缓存中执行。可在本地 `.env.local`（已忽略提交，模板见 [`.env.example`](../.env.example)）中配置端点、模型与认证方式：

- **ADK**：[使用说明](../packages/adk/README.md) · [P0 Spec](./adk-p0-spec.md) · [P0 TODO](./adk-p0-todo.md) · [验收记录](./adk-p0-validation.md)
  - 离线示例：`bun run --filter @alpha/example-agent start`
  - 真实闭环探针：`bun --env-file=.env.local packages/adk/integration/live.js`
- **Session**：[使用说明](../packages/adk-session/README.md) · [S2 Spec](./adk-session-s2-spec.md) · [S2 示例](./adk-session-example-s2.ts) · [验收记录](./adk-session-s2-validation.md)
  - 离线示例：`bun run --filter @alpha/adk-session example`（可追加 `--sqlite`）
  - 真实模型验证：`bun --env-file=.env.local apps/example-agent/integration/session-live.js`
- **Coding Agent**：[使用说明](../packages/coding-agent/README.md) · [R3 重构评审](./coding-agent-refactor-review.html) · [API 类型](./coding-agent-api-c1.d.ts) · [组合用例](./coding-agent-example-c1.ts) · [实现规格](./coding-agent-c1-spec.md) · [验收记录](./coding-agent-c1-validation.md)
  - 真实修复探针：`bun --env-file=.env.local packages/coding-agent/integration/live.js`
- **Provider**：[使用说明](../packages/provider/README.md)
- **Memory / Context / Artifact / Trace**：[Memory](../packages/adk-memory/README.md) · [Context](../packages/adk-context/README.md) · [Artifact](../packages/adk-artifact/README.md) · [Trace](../packages/adk-trace/README.md)

---

## GitHub CI 与自动发布

[CI 工作流](../.github/workflows/ci.yml) 在推送到 `main`、提交或更新 PR 时自动运行，也支持在 GitHub Actions 手动触发。CI 使用 `.bun-version` 指定的 Bun 和锁定依赖，在以下四个平台分别构建 CLI 与桌面 App：

- `linux-x64`（Ubuntu）
- `win32-x64`（Windows）
- `darwin-x64`（macOS Intel）
- `darwin-arm64`（macOS Apple Silicon）

### 构建与离线集成测试

每个平台先通过 Nx 构建 CLI 及其依赖，并运行 `--help` / `--version` 冒烟检查；随后打包独立 App（内含完整 CLI、Bun、App Server、Web 与 ripgrep），执行桌面、随包 Bun 后端与 CLI 的离线集成测试（覆盖无全局 Bun、包目录移动和用户独立 CLI 优先）。CI 无需模型 API 密钥，不启动 Electron 图形窗口。

构建产物保留在对应 Actions 运行的 **Artifacts** 中（14 天）：

- `alphacode-cli-<platform>-<arch>`：CLI、App Server 与库包的 `dist` 产物，需检出同一提交并安装依赖后通过 `bun --no-env-file apps/alphacode/dist/index.js` 运行。
- `alphacode-app-<platform>-<arch>`：零依赖独立应用目录，解压 `.tar.gz` 后运行 `AlphaCode.exe`、`AlphaCode.app` 或 `AlphaCode`。使用 tar 保留可执行权限、符号链接及隐藏运行时文件（参见 [GitHub artifact 文档](https://github.com/actions/upload-artifact#permission-loss)）。

当前 App 产物尚未签名或公证；桌面图形界面仍需在目标系统上实机验收。

### 自动发布 GitHub Releases

合并或推送到 `main` 后，CI 对比当前提交与历史中最新的 `vX.Y.Z` tag：

- 当 CLI、App、Web、App Server、共享库、锁文件或构建打包脚本发生变化时自动发版；仅文档、测试或示例变化时跳过发布。
- CLI 与 App 共用版本号，默认自动递增补丁版本（如 `0.1.8` → `0.1.9`）。如需主动升级次版本或主版本，同步调高 `apps/alphacode/package.json` 与 `apps/alphacode-app/package.json` 的版本并更新 `bun.lock`。
- 发版判断与版本更新逻辑位于 [`scripts/release.ts`](../scripts/release.ts)，可在本地运行 `bun scripts/release.ts plan` 预览（不修改文件）。
- 四个平台全部构建并通过离线集成测试后，CI 将版本变更提交回 `main`、创建 tag 并创建 Release 草稿，上传八个平台压缩包与 `SHA256SUMS`，全部上传成功后公开发布至 [GitHub Releases](https://github.com/zienqian/alpha/releases)。
- 发布仅使用 `GITHUB_TOKEN`（仅发布 job 持有 `contents: write`）；PR 只构建不发布。构建期间若 `main` 有新提交，旧运行自动跳过发布，避免覆盖最新提交；上传中断时草稿可重跑续传，已公开 Release 不会被重写。

---

## 历史资料

> 以下文档记录了早期阶段或旧版实现的调研与验收，其中的运行环境、命令与实现状态不再代表当前仓库，仅作历史参考。

[AlphaCode 交互文档](./alphacode-design-a1.html) · [AlphaCode P0 规格](./alphacode-p0-spec.md) · [AlphaCode 实施 TODO](./alphacode-p0-todo.md) · [AlphaCode 验收记录](./alphacode-p0-validation.md)
