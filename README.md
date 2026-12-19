<div align="center">

<br />

<img src="docs/brand/alphacode-icon-v1/alfi-icon-transparent.png" alt="AlphaCode" width="96" />

<h1>AlphaCode</h1>

<p>
  <strong>你的本地 AI 编程工作台</strong>
</p>

<p>
  桌面端、浏览器、终端与编辑器随时切换，任务在后台持续推进，数据完全留在你自己的电脑上。
</p>

<p>
  <a href="https://github.com/zienqian/alpha/releases"><img src="https://img.shields.io/github/v/release/zienqian/alpha?display_name=tag&style=flat-square&label=release&labelColor=18181b&color=2563eb" alt="Release" /></a>
  <a href="https://github.com/zienqian/alpha/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/zienqian/alpha/ci.yml?branch=main&style=flat-square&label=ci&labelColor=18181b&color=16a34a" alt="CI" /></a>
  <a href="https://zienqian.github.io/alpha/"><img src="https://img.shields.io/badge/blog-Alpha%20Notes-2563eb?style=flat-square&labelColor=18181b" alt="Alpha Notes" /></a>
</p>

<p>
  <a href="https://github.com/zienqian/alpha/releases"><strong>下载应用</strong></a>
  &nbsp;&nbsp;·&nbsp;&nbsp;
  <a href="#为什么选择-alphacode">产品亮点</a>
  &nbsp;&nbsp;·&nbsp;&nbsp;
  <a href="#开始使用">开始使用</a>
  &nbsp;&nbsp;·&nbsp;&nbsp;
  <a href="docs/development.md">开发者指南</a>
</p>

</div>

<br />

> 写代码不该被锁死在一个终端窗口里，也不该因为关掉页面就前功尽弃。  
> **AlphaCode** 把你常用的工作方式连在一起——打开桌面端、浏览器、终端或 VS Code，看到的始终是同一个正在推进的对话。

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

### 越用越顺手，数据完全归你
内置 Skills 市场与常用工具扩展，支持通过指令和长期记忆记住你的项目规范与偏好。所有历史对话、记忆与配置都以本地文件保存，随时可读、可改、可带走，开箱支持中英双语与深浅主题。

### 权限透明，自带模型
每一次关键操作和命令执行都支持按档位审批，随时查看上下文消耗与费用；直接接入你自己的模型服务即可使用，没有账号绑定，也没有额外抽成。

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
- **[Alpha Notes](https://zienqian.github.io/alpha/)** — 产品背后的设计与工程笔记
- **[GitHub Releases](https://github.com/zienqian/alpha/releases)** — 历史版本下载与更新记录

<br />

---

<div align="center">
  <sub>AlphaCode · Local-first AI coding workspace</sub>
</div>
