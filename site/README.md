# Alpha Papers (`site/`)

基于 Astro + Tailwind CSS 4 构建的极简静态技术研究站，只包含论文卡片列表（`/`）与文章详情页（`/posts/[slug]`），托管于 GitHub Pages。

## 本地开发

```bash
cd site
bun install
bun run dev
```

常用命令：

- `bun run dev` — 启动本地开发服务器（含 `draft: true` 草稿）
- `bun run check` — 运行 Astro 与 TypeScript 类型检查
- `bun run build` — 构建静态产物到 `site/dist/`
- `bun run preview` — 本地预览构建产物

## 写新文章

在 `site/src/content/blog/` 下新增 `.md` 或 `.mdx` 文件：

```markdown
---
title: '文章标题'
description: '文章摘要，展示在卡片列表与 RSS 中。'
pubDate: 2026-12-20
category: 'Engineering'
author: 'AlphaCode Team'
tags:
  - Agent
  - Architecture
cover: '/images/cover.png'
coverAlt: '封面说明'
draft: false
---

正文内容……
```

## GitHub Pages 部署

推送 `site/**` 到 `main` 分支后，`.github/workflows/site.yml` 会自动构建并发布到 `https://zienqian.github.io/alpha/`。如需绑定自定义域名，在仓库 Actions Variables 中配置 `SITE_URL` 和 `BASE_PATH=/` 即可。
