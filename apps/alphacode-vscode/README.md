# AlphaCode VS Code Extension

独立极简的 VS Code 侧边栏插件（Codex 风格界面），直接连接本地共享的 `apps/alphacode-app-server`，与 CLI、Web 与 Electron 桌面端共享同一套会话与状态流。

## 特性

- **双侧边栏自适应**：VS Code `>= 1.106`（非 Cursor）默认注册到右侧辅助侧边栏（Secondary Sidebar），旧版或 Cursor 自动回退到左侧 Activity Bar。
- **Codex 风格极简 UI**：深度适配 VS Code 原生主题变量（深浅色无缝跟随）、38px 极简顶部线程切换器、平铺 Markdown 回复、可折叠工具与内联 Diff 视图、悬浮圆角输入框与单色发送/停止按钮。
- **实时多端同步与凭证隔离**：Extension Host 通过 `alphacode-app-server --ensure` 自动发现或启动共享本地服务，原生 bearer token 仅保留在 Extension Host 内，Webview 通过 `postMessage` RPC 与 SSE 推送通信。
- **IDE 上下文联动**：
  - 自动识别当前打开的 Workspace 并绑定/登记项目；
  - 实时感知当前激活文件与代码选区（输入框内一键挂载/取消）；
  - 编辑器右键菜单 **Add Selection to AlphaCode Chat** / 标签页右键 **Add File to AlphaCode Chat**；
  - 对话中的文件路径点击直接跳转到 VS Code 编辑器对应行号；
  - 支持在独立编辑器标签页中打开（`Open AlphaCode in Editor Tab`）。

## 构建与本地调试

在仓库根目录执行：

```powershell
# 1. 构建 Extension Host (dist/extension.cjs) 与 Webview SPA (dist/webview)
bun run --cwd apps/alphacode-vscode build

# 2. 类型检查、Lint 与单元测试
bun run --cwd apps/alphacode-vscode typecheck
bun run --cwd apps/alphacode-vscode lint
bun run --cwd apps/alphacode-vscode test
```

### 在 VS Code 中直接启动调试

方式 A（命令行）：

```powershell
code --extensionDevelopmentPath="C:\Users\ziyang\project\alpha\apps\alphacode-vscode"
```

方式 B（VS Code `F5`）：
在 VS Code 中打开 `apps/alphacode-vscode` 目录，直接按 `F5` 启动 Extension Development Host 窗口。

### 前端 HMR 热更新开发（可选）

```powershell
# 终端 1：启动 Webview Vite Dev Server (127.0.0.1:5178)
bun run --cwd apps/alphacode-vscode dev:webview

# 终端 2：带环境变量启动 VS Code 调试窗口
$env:ALPHACODE_VSCODE_WEBVIEW_DEV_URL = "http://127.0.0.1:5178"
code --extensionDevelopmentPath="C:\Users\ziyang\project\alpha\apps\alphacode-vscode"
```

## 打包为 `.vsix` 安装包

```powershell
bun run --cwd apps/alphacode-vscode build
bunx @vscode/vsce package --cwd apps/alphacode-vscode --no-dependencies
```
