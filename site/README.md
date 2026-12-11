# Alpha Notes (`site/`)

基于 Astro + Tailwind CSS 4 构建的静态技术博客站点，托管于 GitHub Pages，与主仓库 Monorepo 依赖完全隔离（使用独立的 `site/package.json` 与 `site/bun.lock`，不触发 AlphaCode 产品发版流程）。

## 本地开发

```bash
cd site
bun install
bun run dev
```

常用命令：

- `bun run dev` — 启动本地开发服务器（支持热更新，包含 `draft: true` 的草稿文章）
- `bun run check` — 运行 Astro 与 TypeScript 类型检查
- `bun run build` — 生成静态站点到 `site/dist/`
- `bun run preview` — 本地预览构建产物

## 写新文章

在 `site/src/content/blog/` 下新增 `.md` 或 `.mdx` 文件即可，例如 `site/src/content/blog/my-first-post.md`：

```markdown
---
title: '你的文章标题'
description: '简短摘要'
pubDate: 2026-12-12
tags:
  - Agent
  - TypeScript
draft: false
---

正文内容...
```

## GitHub Pages 部署与自定义域名

1. 推送本目录和 `.github/workflows/site.yml` 到 `main` 分支。
2. 在 GitHub 仓库打开 **Settings → Pages → Build and deployment → Source**，选择 **GitHub Actions**。
3. 之后每次修改 `site/**` 并推送到 `main`，都会自动构建并发布到 `https://zienqian.github.io/alpha/`。
4. 如后续绑定自定义域名（例如 `blog.example.com`）：
   - 在仓库 **Settings → Pages** 中配置自定义域名；
   - 在仓库 **Settings → Secrets and variables → Actions → Variables** 中新增：
     - `SITE_URL=https://blog.example.com`
     - `BASE_PATH=/`
   - 无需改任何页面链接，所有站内路径会自动适配根路径。
