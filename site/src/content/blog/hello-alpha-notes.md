---
title: '开始使用 Alpha Notes：静态技术博客写作指南'
description: '记录本站基于 Astro 与 GitHub Pages 的搭建方式，以及日常写文章、管理草稿与自动发布的标准工作流。'
pubDate: 2026-12-12
tags:
  - Engineering
  - Astro
  - Blog
featured: true
---

欢迎来到 **Alpha Notes**。这个静态站点存放在仓库的 `site/` 目录中，专门用来沉淀技术博客、架构复盘与工程笔记。

## 为什么选择 Astro + GitHub Pages

选择这套组合的核心目标是**极简维护、专注写作、零运行时成本**：

- **纯 Markdown / MDX 写作**：文章即代码，直接用 Git 管理历史与评审。
- **与主仓库解耦**：`site/` 使用独立的 `package.json` 与 `bun.lock`，不会触碰根目录发版流程。
- **自动构建部署**：推送到 `main` 分支后，GitHub Actions 会仅在 `site/**` 变更时触发构建并发布到 GitHub Pages。

## 如何新增一篇文章

在 `site/src/content/blog/` 目录下新建一个 `.md` 或 `.mdx` 文件，顶部按如下格式填写 Frontmatter：

```markdown
---
title: '文章标题'
description: '一句话摘要，会显示在列表卡片与 SEO 描述中。'
pubDate: 2026-12-12
updatedDate: 2026-12-13
tags:
  - Agent
  - Architecture
draft: false
featured: false
---

正文内容……
```

### 字段说明

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `title` | 是 | 文章标题 |
| `description` | 是 | 文章摘要，用于首页卡片、RSS 与 OpenGraph 描述 |
| `pubDate` | 是 | 发布日期（`YYYY-MM-DD`），用于排序与年份归档 |
| `updatedDate` | 否 | 最后更新日期 |
| `tags` | 否 | 标签数组，自动生成 `/tags` 索引页 |
| `draft` | 否 | 设为 `true` 时仅在本地 `bun run dev` 可见，线上构建自动隐藏 |
| `featured` | 否 | 设为 `true` 时在列表卡片上显示“精选”徽章 |

## 本地预览与检查

在 `site/` 目录下执行：

```bash
bun install
bun run dev
```

构建生产静态产物与类型检查：

```bash
bun run check
bun run build
```

> 当你准备好发布时，直接 `git commit` 并推送到 `main` 分支，GitHub Pages 工作流会在一分钟内自动更新线上站点。
