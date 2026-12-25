# AlphaCode 微内核与可安装插件架构设计（DSH 命名对齐版）

> 状态：设计草案 · 2026-12-25。  
> 承接并演进 [ADK 微内核与扩展架构设计](adk-kernel-extension-architecture.md) 中尚未落地的 Plugin Host 层，将 AlphaCode 从“微内核 + 巨石宿主”拉回“**极简微内核 + 薄宿主 + 一等官方/社区插件包**”主线。命名体系全面与 **DSH (`deepseek-ai/dsh`)** 及现有 `@alpha/adk` 保持一致，全栈统一使用 **`plugin`** 术语。

---

## 1. 背景与问题诊断

### 1.1 当前架构的真实状态

AlphaCode 底层已经具备干净的微内核与正交包体系：

- `@alpha/adk/core`（`packages/adk`）已经固定了单 Agent Run/Turn 状态机、能力网关（Gateway）、4× 只读工具并发调度、原生 Mid-Run Steer、预算与取消、不可变事件分发，以及 `Plugin<C>` 契约（`setup` / `start` / `dispose` / `requires`）。
- `@alpha/provider`（`packages/provider`）已原生支持可插拔的自定义 `adapters`。
- 现有的 `packages/adk-session`、`adk-context`、`adk-memory`、`adk-trace`、`adk-artifact`、`coding-agent` 在本质上都已经以 `@alpha/adk/core` `Plugin` 的形态实现，且全部为仓库内私有包（`private: true`），没有外部已发布包兼容负担；可以作为 Phase 0 独立重构一次性收敛为简洁统一的 `@alpha/session`、`@alpha/context`、`@alpha/memory`、`@alpha/trace`、`@alpha/artifact`。

但**应用宿主层已经显著偏离主线**：

1. **宿主膨胀成硬编码巨石**：`apps/alphacode-app-server/src/server/server.ts`（2,400+ 行）和 `runtime/create-runtime.ts`（1,970+ 行）把 `personal`（Alfi）、`teams`、`channels`（Raft）、`voice`（Qwen3 TTS sidecar）、`html-preview`、`intelligent-ui`、`loop`、`browser-stream`、11 个 `builtin-skills`、6 个虚拟 CLI 拦截器全部硬编码组装进主流程。
2. **用户扩展能力高度碎片化**：用户若想扩展 AlphaCode，必须在 4 套互不关联的入口分别配置：Skills（仅提示词）、`hooks.json`（仅子进程 shell）、`mcp.json`（仅外部工具协议）、`config.yaml`（仅静态模型参数）。没有统一的插件包分发、安装、版本锁定、启停与热重载闭环。
3. **官方能力与第三方能力不平等**：连本已按插件实现的 `session`、`context`、`memory`、`trace` 也因为缺少跨插件服务注入与单槽仲裁机制，被迫写死在 `create-runtime.ts` 中，无法通过配置替换或独立开关。

### 1.2 设计目标

1. **回归极简微内核**：除 Agent Loop 内核、Plugin Host 与安全传输底座外，包括 `session`、`artifact`、`context`、`memory`、`trace`、`coding` 在内的能力均作为**官方一等插件包（Official Plugins）**运行在同一套插件契约上。
2. **全栈命名与 DSH 对齐**：
   - 全栈统一称作 **`plugin`**（与 `@alpha/adk/core` 的 `Plugin<C>`、DSH 的 `dsh plugin` 保持同一心智模型）；
   - Monorepo 目录统一在 `packages/` 下按能力域组织（目录分组名不进入 npm 包名）；
   - 官方 npm 包名一律采用扁平单斜杠 **`@alpha/<name>`**（去掉冗余 `adk-` / `plugin-` 前缀，如 `@alpha/session`、`@alpha/context`、`@alpha/memory`、`@alpha/artifact`、`@alpha/trace`、`@alpha/html-preview`、`@alpha/voice`），Profile 组合包为 `@alpha/bundle-<name>`；
   - 打包分发的插件，其 **`id` 直接等于 npm 包名**（零心智换算）；CLI 命令对齐为 `alphacode plugin add/remove/list/...` 与 `--profile <name>`。
3. **不削弱现有工程护栏**：完整保留 `eslint.config.js` 单向依赖边界、权限晶格形式化不变量（`PERM-1..PERM-5`）、ADK 运行不变量（`RUN-1..RUN-4` / `HIST-1`）与 Electron 渲染器沙箱隔离。
4. **渐进演进、可证伪验收**：先建立 Plugin Host 与 Runtime 级插件闭环并用官方插件 Dogfooding 验证，再扩展到 Server 路由、Profile 与 Web UI 沙箱面板。

---

## 2. 行业对标与 AlphaCode 的取舍

| 维度 | DSH (`@deepseek-ai/dsh`) | Pi (`pi-coding-agent`) | **AlphaCode 的选择** |
| :--- | :--- | :--- | :--- |
| **术语与命令** | 全栈 `plugin` + `dsh plugin [--profile <name>] add <pkg>` | `extension` / `package` + `pi install` + `pi -e` | **对齐 DSH**：全栈统一 `plugin`、`alphacode plugin [--profile <name>] add`；同时吸收 Pi 的 `--plugin <path>` 临时试用与单文件 `.ts` 零配置体验 |
| **包与目录命名** | `packages/<group>/*` 分组，npm 包名扁平 `@deepseek-ai/dsh-<name>`，Profile 用 `@deepseek-ai/dsh-bundle-*` | 顶层核心包 + 任意社区 npm 包名（靠 `pi` 字段识别） | **对齐 DSH**：官方包统一位于 `packages/`（能力分组不进包名），全部扁平命名为 `@alpha/<name>`（存量 `adk-*` 同步简化为 `@alpha/session` / `context` / `memory` / `artifact` / `trace`），Profile 组合用 `@alpha/bundle-*`；社区包不强绑前缀，靠 `package.json` 的 `"alphacode"` 字段识别 |
| **内核形态** | Cordis 框架（“一切皆插件”，`ctx.effect` 可逆挂载） | 单进程 TUI + 4 工具极简核 | **保留 `@alpha/adk/core` 微内核**（不引入 Cordis 代理魔法），在 `@alpha/plugin-host` 补齐强类型单槽仲裁、服务依赖图与可逆 `onDispose` |
| **运行时与安装** | pnpm 管理 `~/.dsh/profiles/<name>/` 独立依赖树 | Node ESM + 全局/项目 `settings.json` | 复用 **Bun 1.4.4**（含 Electron `resources/runtime` 内置 `bun`），原生加载 `.ts`，桌面发行版开箱可用 |
| **安全边界** | 审慎对待 `postinstall`、鼓励锁定 Git commit SHA | 全局 vs 项目级（`--local` 需 project trust） | 安装默认 `--ignore-scripts`；项目级插件需 `trustedProjects` + 内容摘要双确认；工具强制经 ADK Gateway 与权限晶格 |

---

## 3. 目标架构：三层同心圆与红线边界

```text
┌─────────────────────────────────────────────────────────────────────────┐
│  Layer 3 · Community / User Plugins                                     │
│  npm / git(#sha) / local package / 单文件 .ts                            │
│  一等公民：新增工具/Skills/命令/路由/面板，或直接替换官方 memory/context   │
├─────────────────────────────────────────────────────────────────────────┤
│  Layer 2 · Official Plugins (官方一等插件包，按 Profile Bundle 组合预装)   │
│  · 基础槽：@alpha/provider · @alpha/session · @alpha/artifact            │
│           @alpha/context · @alpha/trace                                 │
│  · 编码包：@alpha/coding-agent · @alpha/memory                           │
│  · 场景包：@alpha/html-preview · @alpha/intelligent-ui · @alpha/loop     │
│           @alpha/voice · @alpha/personal · @alpha/channels · @alpha/teams│
├─────────────────────────────────────────────────────────────────────────┤
│  Layer 1 · Thin Host & Plugin Runtime                                   │
│  · @alpha/plugin-sdk  : 纯契约、类型与 define* 构造器（零宿主依赖）       │
│  · @alpha/plugin-host : 清单校验 / 槽位仲裁 / 服务依赖 / 安装器 / 信任    │
│  · App Server 传输底座 : 127.0.0.1 监听 / Bearer & Origin 鉴权 /         │
│                         SSE Snapshot v2 / 进程锁 / 优雅退出              │
├─────────────────────────────────────────────────────────────────────────┤
│  Layer 0 · ADK Microkernel (@alpha/adk/core)                            │
│  Run/Turn 状态机 · Capability Gateway · 4x 只读并发 · Steer · 预算/取消  │
│  （核心不变量由 bun run verify:formal 持续守卫）                          │
└─────────────────────────────────────────────────────────────────────────┘
```

### 3.1 严格不可扩展的红线（Non-Extensible Core）

以下机制**永远属于内核/底座**，不允许任何插件覆盖或绕过：

1. **ADK 能力网关与状态机不变量**：插件不能直接拿到内部 `Loop`、`callModel`、`callTool` 或可写历史数组；任何工具执行必须经由 `prepare` → `authorizeTool` → 预算扣减 → `execute` → 配对结果提交。
2. **权限晶格裁决权**：`deny` 规则、`plan` 只读限制与控制字符防护（`PERM-1..PERM-5`）始终在宿主策略层裁决，插件工具只能声明自身 `effect` 与元数据，不能自我豁免审批。
3. **App Server 安全传输底座**：插件不能自行绑定端口、读取 App Server Bearer Token、或修改 CORS/Origin 校验规则；Server 路由只能挂载在受控命名空间 `/api/p/<pluginSlug>/*` 下。
4. **Electron 渲染器隔离边界**：Web UI 插件绝不直接注入宿主 React 组件树，不获得 Node/Electron IPC 权限，只能通过受限沙箱 iframe + `postMessage` Bridge 与自己命名空间的 API 通信。

---

## 4. 统一插件包规范（Manifest & 发现机制）

### 4.1 命名对齐规则（对齐 DSH）

| 维度 | 官方包规则 | 社区/用户包规则 | 示例 |
| :--- | :--- | :--- | :--- |
| **Monorepo 路径** | 统一位于 `packages/` 下（基础包直放 `packages/<name>`，官方功能插件可分组放 `packages/plugins/<name>`，分组名不进入包名） | 外部仓库或本地任意路径 | `packages/memory`<br>`packages/session`<br>`packages/plugins/voice` |
| **npm 包名** | 一律扁平单斜杠 `@alpha/<name>`（去掉冗余 `adk-` / `plugin-` 前缀），Profile 组合用 `@alpha/bundle-<name>` | 任意合法 npm 包名（推荐 `alphacode-plugin-<name>` 或 `@<org>/alphacode-plugin-<name>`） | `@alpha/context`<br>`@alpha/session`<br>`@alpha/voice`<br>`@acme/alphacode-plugin-postgres` |
| **Plugin ID** | 直接等于其 npm 包名（零映射心智） | 打包插件直接等于其 npm 包名；单文件本地脚本使用 `local/<name>` | `@alpha/memory`<br>`@acme/alphacode-plugin-postgres`<br>`local/my-helper` |
| **CLI 短别名** | 对官方 `@alpha/<x>` 在无歧义时可直接简写为 `<x>`（如 `alphacode plugin disable memory` 等价于 `@alpha/memory`） | 支持按完整包名或无歧义短名匹配 | `memory` → `@alpha/memory` |

### 4.2 标准包清单（`package.json` 的 `"alphacode"` 字段）

任何标准 ESM 目录或 npm/Git 包，只需在 `package.json` 中声明 `"alphacode"` 字段（并可选声明 `engines.alphacode`），即成为一个可安装的 AlphaCode 插件包。一个包可按需组合多种贡献：

```json
{
  "name": "@acme/alphacode-plugin-postgres",
  "version": "1.2.0",
  "type": "module",
  "keywords": ["alphacode-plugin"],
  "engines": {
    "alphacode": ">=0.2.0 <1.0.0"
  },
  "alphacode": {
    "apiVersion": 1,
    "displayName": "PostgreSQL Toolkit",
    "description": "Read-only schema inspection and SQL query tools for AlphaCode.",
    "capabilities": [
      "agent.tools",
      "agent.instructions",
      "skills",
      "server.routes"
    ],
    "slot": null,
    "provides": ["@acme/alphacode-plugin-postgres#pool"],
    "requires": [],
    "optionalServices": ["@alpha/artifact#store"],
    "contributes": {
      "runtime": "./dist/runtime.js",
      "server": "./dist/server.js",
      "skills": ["./skills"],
      "mcp": "./mcp.json",
      "hooks": "./hooks.json",
      "ui": {
        "panels": [
          {
            "id": "schema-explorer",
            "title": "DB Schema",
            "slot": "workspace.tab",
            "entry": "./dist/ui/panel.html"
          }
        ]
      }
    },
    "configSchema": {
      "type": "object",
      "properties": {
        "defaultSchema": { "type": "string", "default": "public" },
        "maxRows": { "type": "integer", "minimum": 1, "maximum": 1000, "default": 100 }
      },
      "additionalProperties": false
    }
  }
}
```

#### 清单字段约束

| 字段 | 必填 | 校验规则 |
| :--- | :--- | :--- |
| `name`（根级） | 是 | 标准 npm 包名，自动作为该插件的 `id`；`@alpha/*` 作用域保留给官方内置与官方发布包 |
| `alphacode.apiVersion` | 是 | 固定为 `1`；不兼容版本明确报错拒绝加载 |
| `alphacode.capabilities` | 是 | 显式声明能力枚举（用于安装前展示与权限审计）：`agent.tools`、`agent.hooks`、`agent.instructions`、`agent.context`、`agent.boundary`、`agent.provider`、`agent.commands`、`skills`、`mcp`、`shell.hooks`、`server.routes`、`server.service`、`ui.panel`、`ui.toolCard` |
| `alphacode.slot` | 否 | 声明填补的单槽名称，当前允许值：`"kernel.runBoundary"` \| `"kernel.modelContext"` |
| `alphacode.provides` / `requires` / `optionalServices` | 否 | 跨插件服务契约标识（格式 `<packageId>#<serviceName>`）；未声明的服务禁止在运行时注册或获取 |
| `alphacode.contributes.*` | 否 | 相对包根目录的静态路径，严格禁止 `..` 逃逸与符号链接越界 |
| `alphacode.configSchema` | 否 | JSON Schema，用于校验用户在 `config.yaml` 中传入的 `plugins.config[<id>]` |

### 4.3 零配置单文件插件（吸收 Pi 体验）

为降低个人脚本与快速原型门槛，以下两个自动发现目录支持直接放入单个 `.ts` / `.js` 文件或子目录（无需发布 npm 包）：

- 用户级：`~/.alphacode/plugins/local/*.ts`（或子目录 `<dir>/index.ts` / `package.json`）
- 项目级：`<project>/.alphacode/plugins/*.ts`（**默认不加载，需项目显式信任**）

单文件插件默认导出 `defineRuntimePlugin({ id: "local/my-tool", apiVersion: 1, ... })`；未声明合法 `id`（必须匹配 `^local/[a-z0-9][a-z0-9-]*$`）时拒绝加载并输出诊断。

---

## 5. 插件编程契约（`@alpha/plugin-sdk`）

对外暴露独立轻量包 `@alpha/plugin-sdk`，**只依赖 `@alpha/adk/core` 与 `@alpha/provider` 的公开类型**，不引用 App Server 或内部实现。

### 5.1 Runtime Plugin API（会话级，Phase 1）

```ts
import type {
  Awaitable,
  JsonObject,
  ModelContextProvider,
  Plugin,
  RunBoundary,
  Tool,
} from "@alpha/adk/core";
import type { ProviderAdapter } from "@alpha/provider";

export type KernelSingletonSlot = "kernel.runBoundary" | "kernel.modelContext";

export interface PluginServiceMap {
  // 官方标准服务通过类型映射暴露，第三方插件可通过 module augmentation 扩展
  "@alpha/artifact#store": unknown;
  "@alpha/context#events": unknown;
  "@alpha/context#reader": unknown;
  [serviceId: string]: unknown;
}

export interface PluginSlashCommand {
  readonly name: string;
  readonly description: string;
  readonly argumentHint?: string;
  execute(args: string, ctx: SlashCommandContext): Awaitable<SlashCommandResult>;
}

export interface SlashCommandContext {
  readonly sessionId: string;
  readonly workspaceRoot: string;
  readonly signal: AbortSignal;
}

export interface SlashCommandResult {
  readonly text: string;
  readonly isError?: boolean;
}

export interface RuntimePluginContext<Config = JsonObject> {
  readonly pluginId: string;
  readonly sessionId: string;
  readonly namespace: string;
  readonly workspaceRoot: string;
  readonly config: Readonly<Config>;

  /** 返回该插件专属的持久化数据路径（位于 ~/.alphacode/data/plugins/<slug>/ 下）。 */
  storagePath(...segments: string[]): string;

  // --- 内核多槽贡献（最终装配进 @alpha/adk/core）---
  addTool(tool: Tool<any>): void;
  addAdkPlugin(plugin: Plugin<any>): void;
  addInstructions(provider: string | (() => Awaitable<string | undefined>)): void;
  addSlashCommand(command: PluginSlashCommand): void;
  addProviderAdapter(name: string, adapter: ProviderAdapter): void;
  addCommandInterceptor(name: string, interceptor: unknown): void;

  // --- 内核单槽贡献（仅当 manifest 声明对应 slot 且被仲裁激活时可用）---
  provideRunBoundary(boundary: RunBoundary<any>): void;
  provideModelContext(provider: ModelContextProvider): void;

  // --- 跨插件服务协作（受 manifest provides/requires/optionalServices 约束）---
  provideService<K extends keyof PluginServiceMap>(id: K, service: PluginServiceMap[K]): void;
  getService<K extends keyof PluginServiceMap>(id: K): PluginServiceMap[K] | undefined;

  // --- 可逆生命周期回收（类似 DSH ctx.effect）---
  onDispose(cleanup: () => Awaitable<void>): void;
}

export interface RuntimePluginDefinition<Config = JsonObject> {
  readonly id: string;
  readonly apiVersion: 1;
  readonly slot?: KernelSingletonSlot;
  readonly provides?: readonly string[];
  readonly requires?: readonly string[];
  readonly optionalServices?: readonly string[];
  setup(ctx: RuntimePluginContext<Config>): Awaitable<void>;
}

export function defineRuntimePlugin<Config = JsonObject>(
  definition: RuntimePluginDefinition<Config>,
): RuntimePluginDefinition<Config>;
```

**生命周期语义**：
1. 宿主在每次会话 runtime 初始化时，按服务拓扑序调用各已启用插件的 `setup(ctx)`；`setup` 返回后该插件的注册窗口立即关闭（防止异步延迟篡改注册表）。
2. 会话关闭或执行 `/plugin reload` 时，宿主按**激活逆序**执行所有 `onDispose` 回调与 ADK `plugin.dispose()`；单个清理抛错被捕获并记录诊断，不阻塞其余插件释放。
3. 声明的 `capabilities` 与运行时注册方法强一致：未声明 `"agent.tools"` 的插件调用 `ctx.addTool()` 将抛出 `PLUGIN_CAPABILITY_DENIED`。

### 5.2 Server Plugin API（宿主级，Phase 2）

```ts
export interface ServerPluginHost<Config = JsonObject> {
  readonly pluginId: string;
  readonly config: Readonly<Config>;
  storagePath(...segments: string[]): string;

  /** 自动挂载到 /api/p/<pluginSlug>/<path>，继承 127.0.0.1 + Bearer/Origin 校验。 */
  route(
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    path: string,
    handler: (request: Request, ctx: ServerRouteContext) => Awaitable<Response>,
  ): void;

  /** 发布范围化的 SSE 变更通知，topic 自动加上 plugin:<pluginId>: 前缀。 */
  emitChanged(topic?: string): void;

  /** 注册后台常驻服务，参与 App Server 空闲保活判断与关闭等待队列。 */
  registerService(service: {
    start?(signal: AbortSignal): Awaitable<void>;
    dispose?(): Awaitable<void>;
    keepAlive?: () => boolean;
  }): void;

  provideService<K extends keyof PluginServiceMap>(id: K, service: PluginServiceMap[K]): void;
  getService<K extends keyof PluginServiceMap>(id: K): PluginServiceMap[K] | undefined;
  onDispose(cleanup: () => Awaitable<void>): void;
}
```

### 5.3 Web UI 沙箱插槽协议（Phase 3）

借鉴 DSH 的 `dsh-web-shell` 与 AlphaCode 现有的 `html-preview` 沙箱机制：

- 插件声明静态 HTML/JS 入口（`contributes.ui.panels` / `contributes.ui.toolCards`），由 App Server 通过 `/api/p/<pluginSlug>/assets/*` 提供（带严格 CSP：`default-src 'self'; connect-src 'none'`，禁止直连任意外网或访问主站存储）。
- Web Shell 将插件面板渲染在 `<iframe sandbox="allow-scripts">` 中，只开放受控 `postMessage` RPC：
  - `plugin.api(method, path, body)`：宿主代理转发，**仅允许访问 `/api/p/<pluginSlug>/*`**，Bearer Token 永远留在 Electron 主进程/开发代理中。
  - `plugin.subscribe(topic)`：订阅所属插件的 SSE 变更通知。
  - `plugin.theme` / `plugin.locale`：同步宿主深浅主题与语言设置。
  - `plugin.sendPrompt(text)`（可选，需用户显式点击手势触发）：向当前会话填入草稿或发送消息。

---

## 6. 槽位仲裁、服务依赖与官方插件全景

这是让 `session` / `context` / `memory` / `artifact` / `trace` 真正变为“可替换官方插件”的关键设计。

### 6.1 单槽仲裁（Singleton Slot Resolution）

| 单槽名称 | 语义 | 官方默认提供者 | 替换示例 |
| :--- | :--- | :--- | :--- |
| `kernel.runBoundary` | 会话准入、历史恢复、幂等去重、落盘 | `@alpha/session`（SQLite） | 内存会话、JSONL 文件会话、云端同步会话 |
| `kernel.modelContext` | 模型工作集投影、Micro-Prune、摘要检查点 | `@alpha/context` | 滑动窗口、实验性 RAG 压缩、无压缩直通 |

**确定性仲裁规则**：
1. 若某单槽在有效插件集中有 **0 个**提供者：内核按裸 core 语义运行（允许无持久化或直通完整历史，用于极简/嵌入场景）。
2. 若有 **1 个**提供者：自动激活。
3. 若有 **≥ 2 个**提供者：
   - 若配置中显式指定 `plugins.slots["kernel.modelContext"] = "<pluginId>"`，则仅激活该插件的单槽贡献，其余同槽插件跳过单槽注册并输出 info 诊断。
   - 若未显式指定，则**拒绝静默猜测**：回退到官方默认（若官方插件在列）或报告 `PLUGIN_SLOT_CONFLICT` 诊断并提示运行 `alphacode plugin use <slot> <pluginId>`。

### 6.2 跨插件服务拓扑（Typed Service DAG）

Plugin Host 在加载前对所有已启用插件构建依赖图（边由 `requires` 与 `optionalServices` 决定）：

1. **环检测**：发现循环依赖立即拒绝环中所有插件并输出精确环路（`PLUGIN_DEPENDENCY_CYCLE`），不影响无环插件。
2. **强依赖（`requires`）**：若所需服务无任何已启用插件提供（或提供者加载失败），该插件标记为 `skipped (missing dependency)`，不崩溃。
3. **可选依赖（`optionalServices`）**：若提供者存在且健康，排在其后加载并通过 `ctx.getService(id)` 获取；若缺失或禁用，返回 `undefined`，插件自行优雅降级。

### 6.3 现有子系统向「官方插件包」的完整映射

| 官方插件 ID（即 npm 包名） | 物理路径 | 槽位 / 贡献 | 服务依赖 (`provides` / `optionalServices`) | 迁移阶段 |
| :--- | :--- | :--- | :--- | :--- |
| `@alpha/provider` | `packages/provider` | `agent.provider` | 提供 OpenAI / Anthropic / Responses | Phase 1 桥接 |
| `@alpha/session` | `packages/session`（原 `adk-session`） | **单槽** `kernel.runBoundary` | `provides: [@alpha/session#store]` | Phase 0 改名 · Phase 2 接入 |
| `@alpha/artifact` | `packages/artifact`（原 `adk-artifact`） | 基础服务 | `provides: [@alpha/artifact#store]` | Phase 0 改名 · Phase 1 接入 |
| `@alpha/context` | `packages/context`（原 `adk-context`） | **单槽** `kernel.modelContext` | `optionalServices: [@alpha/artifact#store]`<br>`provides: [@alpha/context#events, @alpha/context#reader]` | Phase 0 改名 · Phase 1（首个单槽 Dogfood） |
| `@alpha/memory` | `packages/memory`（原 `adk-memory`） | `agent.tools` + `agent.hooks` + `server.routes` | `optionalServices: [@alpha/context#events]` | Phase 0 改名 · Phase 1（首个可选服务 Dogfood） |
| `@alpha/trace` | `packages/trace`（原 `adk-trace`） | `observe` + `server.routes` | 无 | Phase 0 改名 · Phase 2 接入 |
| `@alpha/coding-agent` | `packages/coding-agent` | `agent.tools` + `agent.hooks` + `skills` / `mcp` / `shell.hooks` | `optionalServices: [@alpha/artifact#store, @alpha/context#reader]` | Phase 2 |
| `@alpha/html-preview` | `packages/plugins/html-preview` | `agent.tools` + `agent.instructions` | `optionalServices: [@alpha/artifact#store]` | Phase 1（首个工具 Dogfood） |
| `@alpha/intelligent-ui` | `packages/plugins/intelligent-ui` | `agent.tools` + `agent.instructions` + `skills` | 无 | Phase 1（首个一包多贡献 Dogfood） |
| `@alpha/loop` | `packages/plugins/loop` | `agent.tools` + `agent.instructions` | `requires: [@alpha/plugin-host#wakeup]` | Phase 2 |
| `@alpha/voice` | `packages/plugins/voice` | `server.routes` + `server.service` + `ui.panel` | 独立 Python sidecar | Phase 2（首个重型拆离） |
| `@alpha/personal` | `packages/plugins/personal` | `server.routes` + `server.service` + `ui.panel` | `optionalServices: [@alpha/memory#service]` | Phase 3 |
| `@alpha/channels` | `packages/plugins/channels` | `server.routes` + `server.service` + `ui.panel` | Raft Channels | Phase 3 |
| `@alpha/teams` | `packages/plugins/teams` | `server.routes` + `server.service` + `ui.panel` | Agent Teams | Phase 3 |

---

## 7. 安装源、目录布局与 Profile 机制（对齐 DSH）

### 7.1 目录布局（全部收敛在 `ALPHACODE_HOME`，默认 `~/.alphacode`）

```text
~/.alphacode/
├── config.yaml                    # 新增 plugins 配置块（disabled / slots / config / trustedPlugins）
├── plugins/                       # 默认全局插件安装环境（独立依赖树，不污染应用安装目录）
│   ├── package.json               # 已安装的 npm / git / local 插件包声明
│   ├── bun.lock                   # Bun 锁定精确版本与 Git commit SHA
│   ├── node_modules/              # 独立依赖树
│   ├── local/                     # 用户手放的单文件 .ts 或本地目录（自动发现）
│   └── lock.json                  # 插件完整性记录（id, source, resolvedRef, integrity, capabilities）
├── profiles/                      # （对齐 ~/.dsh/profiles/<name>/）按场景隔离的 Profile 环境
│   └── <profileName>/
│       ├── profile.yaml           # base: @alpha/bundle-default | @alpha/bundle-minimal; enable/disable/slots
│       ├── package.json           # 该 Profile 专属的 out-of-tree 插件依赖
│       └── bun.lock
└── data/
    └── plugins/<slug>/            # 每个插件隔离的持久化数据目录（如独立 SQLite/缓存）

<project>/
└── .alphacode/
    ├── plugins.json               # 项目推荐/绑定的插件清单（可提交 Git，供团队共享）
    └── plugins/                   # 项目本地散装 .ts 插件（需显式信任）
```

> 注：CLI 现有的 `--profile <name>` 参数（见 `apps/alphacode/src/cli-args.ts`）同时兼容既有 `config.yaml` 中的模型/权限配置 Profile，并无缝扩展承载 `~/.alphacode/profiles/<name>/` 插件组合。

### 7.2 支持的安装源与解析规则

| 源格式 | 示例 | 安装行为 |
| :--- | :--- | :--- |
| **npm** | `npm:@acme/alphacode-plugin-postgres@1.2.0`（或省略 `npm:`） | 通过内置 `bun add --ignore-scripts` 安装到目标环境（默认 `~/.alphacode/plugins/` 或 `--profile <name>`） |
| **Git** | `git:github.com/acme/my-plugin#a1b2c3d` | 通过 `bun add --ignore-scripts` 拉取并记录解析后的完整 commit SHA 至 `lock.json` |
| **本地路径** | `./my-plugin` 或 `/abs/path/to/my-plugin` | 校验路径与 manifest，写入 `file:` 引用（开发期即时生效，配合 `/plugin reload`） |
| **单次临时试用** | `alphacode --plugin ./my-plugin.ts` | 仅对当前会话/命令生效，不修改 `config.yaml` 与 `plugins/package.json`（注：`-p` 已被 `--permission` 占用，因此使用 `--plugin`） |

### 7.3 桌面发行版（Electron）兼容性

`apps/alphacode-app` 打包时已经在 `resources/runtime` 中内置了平台匹配的 `bun` 可执行文件。插件安装器按以下顺序定位 `bun`：

1. 环境变量 `ALPHACODE_BUN`（测试/高级覆盖）；
2. 当前运行进程的 `process.execPath`（当服务端本身运行在 Bun 进程内时，直接指向内置或本机 `bun`）；
3. 回退到 `PATH` 中的 `bun`。

因此，下载桌面安装包的用户无需预先安装 Node.js 或 Bun，即可直接执行插件安装与原生 `.ts` 插件加载。

---

## 8. 安全模型、权限晶格兼容与形式化不变量

插件运行在受信任的同进程 Bun 环境中（与 DSH / Pi / VS Code Extension Host 同级，不是 OS 级沙箱），因此**入口准入、最小能力声明、权限晶格与故障隔离**是核心防线。

### 8.1 安全规则

1. **安装期零隐式执行**：调用 `bun install` / `bun add` 时**默认强制附加 `--ignore-scripts`**，防止第三方包通过 `preinstall`/`postinstall` 执行恶意代码；如确需编译原生依赖，必须用户显式传入 `--allow-scripts` 并确认。
2. **项目级插件双锁信任**：
   - 项目目录中的 `.alphacode/plugins.json` 与 `.alphacode/plugins/*` **默认一律跳过**。
   - 仅当该项目路径已在 `trustedProjects` 中，**且**当前项目插件清单及本地脚本集合的内容 SHA-256 摘要已获用户显式确认时才加载；仓库拉取新提交导致插件代码变更时，摘要变化自动触发重新确认，阻止静默供应链注入。
3. **损坏配置 Fail-Closed**：按 `docs/code-standards.md` 规范，若 `plugins/lock.json`、`.alphacode/plugins.json` 或插件 `package.json` 损坏/无法解析，绝不静默当空列表或默认放行，必须 fail-closed 拒绝该条目并暴露脱敏错误码。
4. **工具命名与权限晶格（`PERM-1..PERM-5`）严格兼容**：
   - 官方核心插件（如 `@alpha/coding-agent`）保留原有标准工具名（`read_file`、`run_command` 等）。
   - 第三方及非核心插件注册的工具在模型侧统一采用可追溯命名 `plugin__<sanitizedId>__<toolName>`（与现有 `mcp__<server>__<tool>` 同构，避免与内置工具冲突），权限规则支持按插件批量匹配（如 `deny: ["plugin:@acme/alphacode-plugin-postgres:*"]`、`allow: ["plugin:@acme/alphacode-plugin-postgres:pg_query"]`）。
   - 严格保持：
     - `PERM-1`：`deny` 规则压倒一切；
     - `PERM-2`：`plan` 模式下任何 `effect !== "read"` 的插件工具一律 `deny`；
     - `PERM-5`：任何未通过可信插件注册的未知自定义工具保持 fail-closed `deny`；已注册的第三方插件 `write` / `unknown` 工具在 `ask` / `auto` 模式下走显式审批，绝不静默自动放行。
5. **故障隔离与脱敏诊断**：单个插件的 manifest 错误、依赖缺失、`setup()` 抛错或超时不会导致 App Server 启动失败或阻断核心对话；错误消息与诊断结构绝不暴露密钥、环境变量或工具原始参数值。

### 8.2 新增形式化验证不变量（接入 `bun run verify:formal`）

按 [docs/formal-verification.md](formal-verification.md) 的要求，Plugin Host 实现时同步在 `scripts/formal/invariants.test.ts` 中加入 L2（BFS 模型检验）与 L3（生产代码属性测试）：

| ID | 形式化不变量 |
| :--- | :--- |
| **PLUG-1 (Trust Gate Dominance)** | 任何 `source === "project"` 的插件，在 `!projectTrusted \|\| digestMismatch` 时永远不可进入 `active` 状态。 |
| **PLUG-2 (Singleton Slot Exclusivity)** | 对于每个单槽 $s \in \{\text{kernel.runBoundary}, \text{kernel.modelContext}\}$，任意解析结果中绑定到 $s$ 的活跃插件数量 $\le 1$；多候选且无显式选择时结果确定且不静默覆盖。 |
| **PLUG-3 (Acyclic Topological Soundness)** | 若插件 $A$ 声明 `requires` 依赖插件 $B$ 的服务，则 $B$ 必严格先于 $A$ 完成 `setup`，且若 $B$ 处于 `failed` / `disabled` / `skipped`，则 $A$ 永远不可进入 `active`；存在依赖环时环中所有节点均不可进入 `active`。 |
| **PLUG-4 (Capability Enforcement)** | 插件调用任意注册 API（`addTool` / `provideModelContext` / `route` 等）时，若其 manifest 未声明对应 capability，调用必被拒绝且不产生部分注册副作用。 |
| **PLUG-5 (Registration Window Closure)** | `setup(ctx)` 返回或抛错后，任何延迟/异步调用 `ctx.add*` / `ctx.provide*` 必抛出 `PLUGIN_REGISTRATION_CLOSED` 且不改变已冻结快照。 |
| **PLUG-6 (Reverse Reversible Disposal)** | 宿主销毁或重载时，所有已成功初始化的插件按激活逆序触发 `dispose`；即使中途某个 `dispose` 抛错，其余插件的 `dispose` 仍全部执行且最终不残留活跃句柄。 |

---

## 9. CLI、Slash 命令、HTTP API 与 Web 管理闭环

### 9.1 CLI 命令（对齐 `dsh plugin`，位于 `apps/alphacode`）

在 `cli-args.ts` 中新增一级子命令 `plugin` 与全局参数 `--plugin <source>`（`--profile` 已有）：

```bash
# 安装 / 卸载 / 更新（对齐 dsh plugin [--profile <name>] add）
alphacode plugin add npm:@acme/alphacode-plugin-postgres@1.2.0
alphacode plugin add git:github.com/acme/my-plugin#a1b2c3d
alphacode plugin add ./my-local-plugin
alphacode plugin add ./my-local-plugin --local             # 写入项目 .alphacode/plugins.json
alphacode plugin --profile minimal add ./my-local-plugin   # 安装到指定 Profile
alphacode plugin remove @acme/alphacode-plugin-postgres
alphacode plugin update [@acme/alphacode-plugin-postgres]

# 查看与控制（官方插件与社区插件统一管理；支持无歧义短别名）
alphacode plugin list                                      # 来源 / 版本 / 状态 / 占用槽位 / 能力 / 诊断
alphacode plugin info @alpha/memory                        # 查看详细贡献、配置 schema 与服务依赖
alphacode plugin enable memory
alphacode plugin disable memory
alphacode plugin use kernel.modelContext @acme/rag-ctx     # 显式切换单槽实现
alphacode plugin trust                                     # 审查并确认当前项目的 .alphacode 插件清单

# 开发者体验
alphacode plugin init my-first-plugin                      # 生成带 package.json + TS 模板 + 测试的插件脚手架
alphacode --plugin ./my-plugin.ts                          # 单次临时试用，不写入任何配置
alphacode --profile minimal                                # 使用极简编码 Profile 启动
```

> 兼容提示：`alphacode plugin install` 可作为 `add` 的别名，降低从 Pi/npm 迁移用户的肌肉记忆成本。

### 9.2 对话内 Slash 命令

- `/plugin`：查看当前会话已加载的插件清单、槽位归属、贡献的工具/命令数量与诊断摘要。
- `/plugin reload`：在空闲态重新扫描并刷新插件（重建会话 runtime 或提示新建会话生效，不中断正在进行的 Run）。

### 9.3 App Server HTTP/SSE API（`apps/alphacode-app-server`）

| 端点 | 用途 |
| :--- | :--- |
| `GET /api/plugins` | 返回完整插件目录（官方 + 全局 + Profile + 项目）、单槽归属、能力声明与诊断（脱敏，不含配置密钥） |
| `POST /api/plugins/add` | 从 npm / git / 本地路径安装插件包（默认 `ignoreScripts: true`） |
| `DELETE /api/plugins/:id` | 卸载用户插件（官方内置插件仅允许 `disable`，不可删除文件） |
| `PATCH /api/plugins/:id` | 启用/禁用插件、更新插件配置（经 `configSchema` 校验） |
| `PUT /api/plugins/slots/:slot` | 切换单槽活跃提供者 |
| `POST /api/plugins/trust` | 显式确认当前项目的插件清单摘要 |
| `ALL /api/p/:pluginSlug/*` | （Phase 2）转发到对应 Server Plugin 注册的命名空间路由 |

SSE 新增独立通知范围 `"plugins"`，避免插件管理变动触发无关会话快照重广播。

### 9.4 Web 管理界面演进

将 `apps/alphacode-web/src/features/skills/` 逐步演进为统一的 **Plugins & Skills 中心**：
- **官方插件**与**已安装插件**分组展示，直观显示每个插件占用的槽位、声明的能力、版本/来源与健康诊断。
- 单槽能力（如 Context 管理、Session 存储）提供下拉切换器。
- Skills 作为轻量贡献继续保留独立筛选视图与一键安装体验，不破坏老用户习惯。

---

## 10. Monorepo 包布局与 Nx 边界约束

保持根目录洁净（遵循 `scripts/check-repo.ts` 允许列表），所有官方插件与底座统一放在 `packages/` 下（`package.json` 的 `workspaces` 增加 `"packages/plugins/*"`）：

```text
packages/
├── adk/                         # @alpha/adk               (layer:adk)       微内核
├── provider/                    # @alpha/provider          (layer:provider)  模型协议
├── plugin-sdk/                  # @alpha/plugin-sdk        (layer:plugin-sdk) 纯契约与 define*
├── plugin-host/                 # @alpha/plugin-host       (layer:plugin-host) 解析/仲裁/安装/宿主
│   └── src/
│       ├── manifest.ts          # package.json "alphacode" 与单文件 .ts 清单解析与校验
│       ├── resolver.ts          # 单槽仲裁、服务依赖图拓扑排序、环检测
│       ├── trust.ts             # 项目插件摘要计算与双锁信任校验
│       ├── installer.ts         # 基于 Bun 的 npm / git / local 安装器与 lock.json 管理
│       ├── runtime-host.ts      # RuntimePluginHost 与可逆生命周期管理器
│       └── server-host.ts       # (Phase 2) ServerPluginHost 路由与服务托管
├── session/                     # @alpha/session           官方基础插件（runBoundary 单槽，原 adk-session）
├── artifact/                    # @alpha/artifact          官方基础插件（artifact 服务，原 adk-artifact）
├── context/                     # @alpha/context           官方基础插件（modelContext 单槽，原 adk-context）
├── memory/                      # @alpha/memory            官方基础插件（长期记忆，原 adk-memory）
├── trace/                       # @alpha/trace             官方基础插件（执行追踪，原 adk-trace）
├── coding-agent/                # @alpha/coding-agent      官方核心编程插件
└── plugins/                     # 官方功能插件目录（目录分组不进入 npm 包名）
    ├── html-preview/            # @alpha/html-preview
    ├── intelligent-ui/          # @alpha/intelligent-ui
    └── ...                      # Phase 2/3: loop / voice / personal / channels / teams
```

**新增 Nx 依赖约束（`eslint.config.js`）**：

```js
{ sourceTag: 'layer:plugin-sdk',  onlyDependOnLibsWithTags: ['layer:plugin-sdk', 'layer:adk', 'layer:provider'] },
{ sourceTag: 'layer:plugin-host', onlyDependOnLibsWithTags: ['layer:plugin-host', 'layer:plugin-sdk', 'layer:adk', 'layer:provider'] },
{ sourceTag: 'layer:plugin',      onlyDependOnLibsWithTags: ['layer:plugin', 'layer:plugin-sdk', 'layer:adk', 'layer:provider', 'layer:artifact', 'layer:coding'] },
```

- `layer:adk`、`layer:provider`、`layer:session`、`layer:context`、`layer:memory`、`layer:trace` **绝不反向依赖** `layer:plugin-host`。
- `layer:app-server` 依赖 `layer:plugin-host`、`layer:plugin-sdk` 与官方内置插件完成装配。
- `layer:alphacode-cli` 保持经由 App Server HTTP API 管理插件（同时支持离线 `plugin init` 与本地安装）。

---

## 11. 分阶段实施路线与可证伪验收

### Phase 0：存量官方包扁平化重命名（独立前置提交，零行为变更）

**范围**：
将 5 个内部私有包一次性收敛为扁平 `@alpha/<name>`（符合“one commit, one goal”规范，与 Phase 1 功能代码解耦）：
- `packages/adk-session` → `packages/session`（`@alpha/session`）
- `packages/adk-artifact` → `packages/artifact`（`@alpha/artifact`）
- `packages/adk-context` → `packages/context`（`@alpha/context`）
- `packages/adk-memory` → `packages/memory`（`@alpha/memory`）
- `packages/adk-trace` → `packages/trace`（`@alpha/trace`）

同步更新全仓 import、`package.json`、`eslint.config.js`、`tsconfig*`、`bun.lock` 与 `docs/subsystems/README.md`。

**验收标准**：`bun run check:repo`、`bun run verify:formal`、`bun run typecheck`、`bun run lint`、`bun run test` 全绿，零功能回归。

### Phase 1：Plugin Host + Runtime 插件闭环 + 首批官方 Dogfooding

**范围**：
1. 新建 `packages/plugin-sdk`（`@alpha/plugin-sdk`）与 `packages/plugin-host`（`@alpha/plugin-host`）：清单解析、能力守卫、单槽仲裁、拓扑服务注入、项目双锁信任校验、Bun 隔离安装器、单文件 `.ts` 加载。
2. 新增形式化验证不变量 `PLUG-1..PLUG-6` 至 `scripts/formal/invariants.test.ts` 与 `docs/formal-verification.md`。
3. 接入 `apps/alphacode-app-server/src/runtime/create-runtime.ts` 与 `global-config.ts`（增加 `plugins` 配置段）。
4. 新增 CLI `alphacode plugin <add|remove|list|info|enable|disable|use|trust|init>`（`install` 别名）与 `--plugin <path>`，以及对话内 `/plugin`。
5. **首批官方插件 Dogfooding 迁移**（覆盖全部核心模式）：
   - `@alpha/artifact`（提供 `@alpha/artifact#store` 服务）
   - `@alpha/context`（**单槽** `kernel.modelContext`，可选消费 `@alpha/artifact#store`，提供 `@alpha/context#events`）
   - `@alpha/memory`（**多槽**，可选消费 `@alpha/context#events`）
   - `@alpha/html-preview` + `@alpha/intelligent-ui`（工具 + 指令 + Skills 一包多贡献）

**可证伪验收标准**：
- 安装一个本地示例插件包（含自定义工具 + Slash 命令 + Skill），无需修改仓库一行代码即可在 CLI 与 Web 会话中调用，且其 `write` 工具自动触发审批流、在 `plan` 模式下被拒绝。
- 执行 `alphacode plugin disable memory` 后，系统正常运行无报错；执行 `alphacode plugin use kernel.modelContext <custom-test-ctx>` 后，无需改核心代码即可完整替换上下文策略。
- 禁用 `@alpha/artifact` 后，`@alpha/context` 自动优雅降级运行。
- 未信任项目中的 `.alphacode/plugins/evil.ts` 绝不被加载执行。
- `bun run check:repo`、`bun run verify:formal`、`bun run typecheck`、`bun run lint`、`bun run test`、`bun run i18n:check` 全部通过。

### Phase 2：Server 宿主插件 + Profile Bundle + 重型内置模块首次瘦身

**范围**：
1. 在 `server.ts` 落地 `ServerPluginHost`（`/api/p/<slug>/*` 路由、SSE 作用域、后台服务保活与优雅关闭）。
2. 落地 `~/.alphacode/profiles/<name>/` 与官方 Bundle（`@alpha/bundle-default`、`@alpha/bundle-minimal`），与现有 `--profile` 融合。
3. 落地 Web 端 Plugins & Skills 管理中心。
4. 将 `@alpha/session`、`@alpha/trace`、`@alpha/coding-agent`、`@alpha/loop` 收敛进官方插件注册表，并将重型模块 **`voice/`** 拆离为可选官方插件 `@alpha/voice`。

**可证伪验收标准**：
- 使用 `--profile minimal` 启动时，仅加载 `@alpha/provider` + `@alpha/session` + `@alpha/coding-agent`，不启动 `voice` / `memory` / `personal` / `teams` / `channels`。
- 卸载/禁用 `@alpha/voice` 后，App Server 与 Web 端完全不暴露 voice 路由且零报错。

### Phase 3：Web UI 沙箱插槽 + 复杂协作模块解耦

**范围**：
1. 在 `apps/alphacode-web` 实现沙箱 iframe + `postMessage` Bridge 的 UI 插件槽（工作区标签、侧边栏入口、自定义工具结果卡片）。
2. 视演进节奏将 `personal/`（Alfi）、`channels/`（Raft Channels）、`teams/`（Agent Teams）逐步抽离为官方一等插件包（`@alpha/personal` / `@alpha/channels` / `@alpha/teams`），完成 `apps/alphacode-app-server` 的彻底瘦身。
