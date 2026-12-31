import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { PluginAuthMetadata, PluginManifest } from "@alpha/plugin-sdk";
import {
  pluginsEnvironmentDir,
  readPackageManifestFromDir,
  registerInstalledBundle,
  type AddPluginResult,
} from "@alpha/plugin-host";
import { unpackSkills } from "./skill-archive";
import { downloadSkill, skillLink } from "./skill-download";
import { fail } from "./security";

export type MarketplaceCategory = "creativity" | "developer" | "productivity";

export interface CuratedSkillSpec {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly descriptionZh: string;
  readonly body: string;
}

export interface CuratedMcpServerSpec {
  readonly name: string;
  readonly displayName: string;
  readonly description: string;
  readonly descriptionZh: string;
  readonly transport: "http" | "stdio";
  readonly url?: string;
  readonly command?: string;
  readonly args?: readonly string[];
}

export interface CuratedPluginSpec {
  readonly id: string;
  readonly version: string;
  readonly displayName: string;
  readonly developerName: string;
  readonly category: MarketplaceCategory;
  readonly iconKey: "figma" | "github" | "linear" | "notion" | "playwright" | "context7" | "sentry";
  readonly brandColor: string;
  readonly tagline: string;
  readonly taglineZh: string;
  readonly longDescription: string;
  readonly longDescriptionZh: string;
  readonly websiteUrl: string;
  readonly privacyPolicyUrl?: string;
  readonly termsOfServiceUrl?: string;
  readonly defaultPrompts: readonly string[];
  readonly defaultPromptsZh: readonly string[];
  readonly auth: PluginAuthMetadata;
  readonly mcpServer: CuratedMcpServerSpec;
  readonly skills: readonly CuratedSkillSpec[];
}

export const CURATED_PLUGIN_MARKETPLACE: readonly CuratedPluginSpec[] = Object.freeze([
  {
    id: "figma",
    version: "1.0.0",
    displayName: "Figma",
    developerName: "Figma, Inc.",
    category: "creativity",
    iconKey: "figma",
    brandColor: "#A259FF",
    tagline: "Create designs, inspect layouts, ship pixel-accurate code",
    taglineZh: "直连 Figma 桌面端 MCP，一键提取布局与样式并生成高还原前端代码",
    longDescription:
      "Connect AlphaCode directly to the official Figma Desktop MCP server (http://127.0.0.1:3845/mcp) with no OAuth registration required. Open your file in the Figma desktop app, enable the Desktop MCP server in Dev Mode, and inspect frames, components, variables, and design tokens in real time.",
    longDescriptionZh:
      "通过 Figma 官方桌面端本地 MCP 服务（http://127.0.0.1:3845/mcp）直接打通设计稿与代码开发，免 OAuth 注册。在 Figma 桌面客户端中打开设计文件并开启 Dev Mode 的 Desktop MCP Server，即可实时读取图层结构、组件层级、变量与设计 Token。",
    websiteUrl: "https://www.figma.com",
    privacyPolicyUrl: "https://www.figma.com/legal/privacy/",
    termsOfServiceUrl: "https://www.figma.com/legal/tos/",
    defaultPrompts: [
      "Implement this Figma frame with our project's design tokens and responsive layout: ",
      "Extract design system rules and CSS variables from this Figma file: ",
      "Review my current component against this Figma design link and list visual diffs: ",
    ],
    defaultPromptsZh: [
      "根据这个 Figma 设计稿链接，按项目现有组件体系高还原实现页面：",
      "从这个 Figma 文件提取颜色、字号与间距变量并整理设计规范：",
      "对比当前页面代码与这个 Figma 设计稿的视觉差异并逐项修复：",
    ],
    auth: {
      kind: "none",
      mcpServerName: "figma",
    },
    mcpServer: {
      name: "figma",
      displayName: "Figma Desktop MCP",
      description: "Official Figma Desktop local MCP server (open Figma Desktop and enable Desktop MCP server in Dev Mode).",
      descriptionZh: "Figma 官方桌面端本地 MCP 服务（在 Figma 桌面客户端 Dev Mode 中开启 Desktop MCP Server 即可连接，无需 OAuth）。",
      transport: "http",
      url: "http://127.0.0.1:3845/mcp",
    },
    skills: [
      {
        name: "figma-implement-design",
        title: "Figma Design to Code",
        description: "Translate Figma frames and components into production-ready UI code with exact spacing, typography, and tokens.",
        descriptionZh: "将 Figma 画板与组件高还原转换为生产级前端代码，精准对齐间距、字号与配色。",
        body: `---
name: figma-implement-design
description: Translate Figma frames and components into production-ready UI code using the Figma MCP server.
---

# Figma Design to Code

1. Parse the Figma file key and node ID from the user's Figma URL.
2. Fetch design context, layout hierarchy, and screenshot reference via the connected \`figma\` MCP tools.
3. Inspect the repository's existing component library, CSS tokens, and styling conventions before writing code.
4. Reuse existing UI primitives and semantic tokens instead of hardcoding arbitrary hex colors where design tokens exist.
5. Verify spacing, typography hierarchy, responsive breakpoints, and interactive states against the Figma visual reference.
`,
      },
      {
        name: "figma-code-connect",
        title: "Figma Code Connect",
        description: "Create and maintain Figma Code Connect mappings linking Figma components to repository code snippets.",
        descriptionZh: "创建并维护 Figma Code Connect 映射，将设计组件与代码仓组件一一关联。",
        body: `---
name: figma-code-connect
description: Create and maintain Figma Code Connect mappings between Figma components and local code components.
---

# Figma Code Connect

1. Query component metadata and variant properties from the connected \`figma\` MCP tools.
2. Locate the matching implementation component in the workspace and inspect its props.
3. Generate clean Code Connect mapping definitions aligning Figma variants and boolean properties to component props.
`,
      },
      {
        name: "figma-design-system-rules",
        title: "Figma Design System Rules",
        description: "Extract colors, typography, spacing scales, and component rules from Figma variables into repo guidelines.",
        descriptionZh: "从 Figma Variables 提取色彩、字体、圆角与间距规范并同步到项目设计系统规则。",
        body: `---
name: figma-design-system-rules
description: Extract Figma variables and design tokens into structured repository design-system guidelines.
---

# Figma Design System Rules

1. Read variable definitions and styles from the target Figma file via the \`figma\` MCP server.
2. Cross-reference with existing CSS variables or Tailwind theme tokens in the repository.
3. Produce a clear, deterministic mapping table and highlight any token drift between design and code.
`,
      },
      {
        name: "figma-visual-review",
        title: "Figma Visual QA & Diff",
        description: "Compare implemented UI against a Figma frame to spot alignment, typography, and contrast discrepancies.",
        descriptionZh: "将已实现界面与 Figma 原稿逐项比对，排查排版、间距、圆角与对比度偏差。",
        body: `---
name: figma-visual-review
description: Audit implemented UI components against a Figma reference frame and report actionable visual diffs.
---

# Figma Visual QA & Diff

1. Retrieve the Figma frame specs and screenshot via the \`figma\` MCP tools.
2. Compare layout hierarchy, padding, font weights, colors, and icon sizing against the current code.
3. Output a prioritized fix list and apply exact targeted CSS/JSX corrections when requested.
`,
      },
    ],
  },
  {
    id: "github",
    version: "1.0.0",
    displayName: "GitHub",
    developerName: "GitHub, Inc.",
    category: "developer",
    iconKey: "github",
    brandColor: "#24292F",
    tagline: "Inspect repos, review pull requests, triage issues, and debug CI",
    taglineZh: "直连 GitHub 仓库，自动审查 PR、分诊 Issue 与排查 CI 失败",
    longDescription:
      "Connect AlphaCode to GitHub's official MCP server to inspect repositories, read and review pull requests, search code across orgs, triage issues, and diagnose GitHub Actions workflow failures without leaving your workspace.",
    longDescriptionZh:
      "连接 GitHub 官方远程 MCP 服务，在会话中直接检索跨仓代码、审阅 PR Diff 与评论、管理 Issue 状态以及排查 GitHub Actions CI 失败日志。",
    websiteUrl: "https://github.com",
    privacyPolicyUrl: "https://docs.github.com/site-policy/privacy-policies/github-general-privacy-statement",
    termsOfServiceUrl: "https://docs.github.com/site-policy/github-terms/github-terms-of-service",
    defaultPrompts: [
      "Summarize open pull requests waiting for my review and highlight high-risk diffs",
      "Inspect the latest failed GitHub Actions run on this repo and suggest a fix",
    ],
    defaultPromptsZh: [
      "汇总当前仓库待我 Review 的 PR，并标出高风险改动点",
      "排查当前仓库最近一次 GitHub Actions CI 失败原因并给出修复方案",
    ],
    auth: {
      kind: "credential",
      trigger: "on_install",
      mcpServerName: "github",
      credentialFields: [
        {
          key: "token",
          label: "GitHub Personal Access Token",
          placeholder: "ghp_... or github_pat_...",
          required: true,
          secret: true,
          target: "header",
          headerName: "Authorization",
          headerPrefix: "Bearer ",
        },
      ],
    },
    mcpServer: {
      name: "github",
      displayName: "GitHub MCP",
      description: "Official GitHub remote MCP server for repos, PRs, issues, and Actions (authenticated with a GitHub Personal Access Token).",
      descriptionZh: "GitHub 官方远程 MCP 服务，覆盖仓库、PR、Issue 与 Actions 能力（使用 GitHub Personal Access Token 认证）。",
      transport: "http",
      url: "https://api.githubcopilot.com/mcp/",
    },
    skills: [
      {
        name: "github-pr-review",
        title: "GitHub PR Review",
        description: "Review pull requests with structured checks on correctness, security, edge cases, and test coverage.",
        descriptionZh: "对 GitHub PR 进行结构化代码审查，聚焦正确性、安全性、边界条件与测试覆盖。",
        body: `---
name: github-pr-review
description: Perform a thorough, structured review of a GitHub pull request using the GitHub MCP server.
---

# GitHub PR Review

1. Fetch PR metadata, linked issues, changed files, and existing review comments via the \`github\` MCP server.
2. Identify behavioral regressions, security issues, missing edge cases, and test gaps.
3. Present findings grouped by severity with exact file and line references.
`,
      },
      {
        name: "github-issue-triage",
        title: "GitHub Issue Triage",
        description: "Analyze incoming issues, locate relevant code paths, and draft reproduction or fix plans.",
        descriptionZh: "分析新提交的 Issue，快速定位相关代码路径并拟定复现与修复计划。",
        body: `---
name: github-issue-triage
description: Triage GitHub issues by correlating reports with repository code and proposing clear next steps.
---

# GitHub Issue Triage

1. Read the target issue body, labels, and discussion history via the \`github\` MCP server.
2. Search the local workspace for the referenced modules and symbols.
3. Produce a concise root-cause hypothesis, severity assessment, and actionable fix checklist.
`,
      },
    ],
  },
  {
    id: "linear",
    version: "1.0.0",
    displayName: "Linear",
    developerName: "Linear Orbit, Inc.",
    category: "productivity",
    iconKey: "linear",
    brandColor: "#5E6AD2",
    tagline: "Read specs, track issues, and keep sprints synced with your code",
    taglineZh: "直连 Linear 项目与 Issue，边读需求边开发并自动同步进度",
    longDescription:
      "Integrate Linear directly into AlphaCode via the official Linear MCP server. Fetch issue specs and comments, create follow-up tickets, update statuses, and plan sprint work alongside your codebase.",
    longDescriptionZh:
      "通过 Linear 官方远程 MCP 服务打通任务管理与代码开发。在对话中直接读取需求详情、关联评论与验收标准，创建子任务并同步状态变更。",
    websiteUrl: "https://linear.app",
    privacyPolicyUrl: "https://linear.app/privacy",
    termsOfServiceUrl: "https://linear.app/terms",
    defaultPrompts: [
      "List my active Linear issues for this cycle and propose an execution order",
      "Read Linear issue details and draft a concrete implementation plan for our repo",
    ],
    defaultPromptsZh: [
      "列出我当前周期进行中的 Linear 任务，并按优先级给出推进建议",
      "读取指定 Linear Issue 需求与讨论，结合当前代码库输出实现方案",
    ],
    auth: {
      kind: "oauth",
      trigger: "on_install",
      mcpServerName: "linear",
    },
    mcpServer: {
      name: "linear",
      displayName: "Linear MCP",
      description: "Official Linear remote MCP server for issues, projects, and team workflows.",
      descriptionZh: "Linear 官方远程 MCP 服务，支持检索与更新 Issue、项目和团队周期。",
      transport: "http",
      url: "https://mcp.linear.app/mcp",
    },
    skills: [
      {
        name: "linear-issue-workflow",
        title: "Linear Spec to Implementation",
        description: "Turn a Linear issue and its discussion thread into a scoped engineering plan and PR summary.",
        descriptionZh: "将 Linear Issue 及其评论讨论转化为清晰的技术方案与 PR 交付摘要。",
        body: `---
name: linear-issue-workflow
description: Read a Linear issue and translate requirements into a verified implementation plan.
---

# Linear Spec to Implementation

1. Fetch the target Linear issue, parent epic, and comments using the \`linear\` MCP server.
2. Map acceptance criteria onto affected files in the current workspace.
3. Keep the Linear issue updated only when explicitly requested by the user.
`,
      },
    ],
  },
  {
    id: "notion",
    version: "1.0.0",
    displayName: "Notion",
    developerName: "Notion Labs, Inc.",
    category: "productivity",
    iconKey: "notion",
    brandColor: "#111111",
    tagline: "Search PRDs, read technical docs, and sync notes with code",
    taglineZh: "直连 Notion 知识库，快速检索 PRD、接口文档与技术方案",
    longDescription:
      "Connect AlphaCode to the official Notion MCP server to search workspace pages and databases, pull product specs and architecture docs into context, and draft structured release notes or design docs.",
    longDescriptionZh:
      "通过 Notion 官方远程 MCP 服务在会话中直接检索文档与数据库，将 PRD、架构设计或会议纪要引入编码上下文，并自动生成更新记录与技术文档。",
    websiteUrl: "https://www.notion.so",
    privacyPolicyUrl: "https://www.notion.so/Privacy-Policy-3468d120cf614d4c9014c09f6adc9091",
    defaultPrompts: [
      "Search Notion for the product spec related to this module and summarize requirements",
      "Draft an architecture note from my recent git changes ready for Notion",
    ],
    defaultPromptsZh: [
      "在 Notion 中搜索与当前模块相关的 PRD 文档并提炼核心验收标准",
      "根据最近的 Git 改动整理一份可直接粘贴到 Notion 的技术方案说明",
    ],
    auth: {
      kind: "oauth",
      trigger: "on_install",
      mcpServerName: "notion",
    },
    mcpServer: {
      name: "notion",
      displayName: "Notion MCP",
      description: "Official Notion remote MCP server for searching and reading workspace pages.",
      descriptionZh: "Notion 官方远程 MCP 服务，用于检索、读取与整理工作区文档。",
      transport: "http",
      url: "https://mcp.notion.com/mcp",
    },
    skills: [
      {
        name: "notion-spec-to-code",
        title: "Notion PRD to Code",
        description: "Extract structured requirements and edge cases from Notion pages before implementing changes.",
        descriptionZh: "从 Notion PRD 页面提取结构化需求与边界条件，指导精准编码落地。",
        body: `---
name: notion-spec-to-code
description: Read product and engineering specifications from Notion and align implementation details.
---

# Notion PRD to Code

1. Search and fetch the referenced Notion pages via the \`notion\` MCP tools.
2. Extract concrete user stories, data contracts, and open questions.
3. Highlight any discrepancies between the Notion spec and the current codebase before modifying code.
`,
      },
    ],
  },
  {
    id: "playwright",
    version: "1.0.0",
    displayName: "Playwright",
    developerName: "Microsoft",
    category: "developer",
    iconKey: "playwright",
    brandColor: "#2EAD33",
    tagline: "Automate real browsers, inspect DOM, and verify UI visually",
    taglineZh: "一键启用真实浏览器自动化，完成端到端回归测试与页面截图排查",
    longDescription:
      "Bundle Microsoft's official Playwright MCP server so AlphaCode can launch a real browser, navigate local dev servers, inspect accessibility snapshots and console logs, verify user flows, and capture visual screenshots.",
    longDescriptionZh:
      "内置微软官方 Playwright MCP 服务，无需手动配命令参数即可让 AlphaCode 驱动真实浏览器访问本地页面、检查控制台报错、验证交互流程与截取界面效果图。",
    websiteUrl: "https://playwright.dev",
    defaultPrompts: [
      "Open http://localhost:5173 with Playwright, check console errors, and verify the main flow",
      "Run a responsive layout check at desktop and mobile viewports and report visual issues",
    ],
    defaultPromptsZh: [
      "用 Playwright 打开本地开发页面，排查控制台报错并验证核心交互流程",
      "分别在桌面端和窄屏视口下检查页面布局与样式问题并截图验证",
    ],
    auth: {
      kind: "none",
    },
    mcpServer: {
      name: "playwright",
      displayName: "Playwright MCP",
      description: "Local stdio Playwright MCP server for browser automation and visual verification.",
      descriptionZh: "本地 Playwright MCP 服务（stdio），开箱即用无需登录授权。",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@playwright/mcp@latest"],
    },
    skills: [
      {
        name: "playwright-e2e-verify",
        title: "Playwright E2E Verification",
        description: "Verify live web flows, inspect DOM accessibility trees, and capture screenshots to confirm UI fixes.",
        descriptionZh: "通过 Playwright 实测页面交互、检查 DOM 可访问性树并截图验证 UI 修复效果。",
        body: `---
name: playwright-e2e-verify
description: Drive a real browser via Playwright MCP to verify web UI changes and diagnose runtime issues.
---

# Playwright E2E Verification

1. Navigate to the running local URL using the \`playwright\` MCP server.
2. Inspect console errors, network failures, and accessibility snapshots before and after key user actions.
3. Capture targeted screenshots for visual confirmation and clean up temporary artifacts afterwards.
`,
      },
    ],
  },
  {
    id: "context7",
    version: "1.0.0",
    displayName: "Context7",
    developerName: "Upstash",
    category: "developer",
    iconKey: "context7",
    brandColor: "#10B981",
    tagline: "Pull up-to-date library docs and version-specific code examples",
    taglineZh: "实时检索主流开源框架与 SDK 最新官方文档，避免过时 API 幻觉",
    longDescription:
      "Connect AlphaCode to Context7's remote MCP server to fetch accurate, version-pinned documentation and official code snippets for React, Next.js, Tailwind, Vite, Electron, TypeScript libraries, and more.",
    longDescriptionZh:
      "直连 Context7 官方远程 MCP 服务，按项目依赖版本实时拉取 React、Tailwind、Vite、Electron 等最新官方文档与示例代码，显著降低模型使用过期 API 的概率。",
    websiteUrl: "https://context7.com",
    defaultPrompts: [
      "Look up the latest API docs via Context7 before upgrading our dependency usage",
      "Check official examples for this library's hooks and configuration options",
    ],
    defaultPromptsZh: [
      "先通过 Context7 查询该依赖最新版本的官方 API 文档，再帮我重构调用代码",
      "查一下这个库在当前版本下的官方最佳实践配置示例",
    ],
    auth: {
      kind: "credential",
      trigger: "on_use",
      mcpServerName: "context7",
      credentialFields: [
        {
          key: "apiKey",
          label: "Context7 API Key (Optional for higher rate limits)",
          placeholder: "ctx7sk-...",
          required: false,
          secret: true,
          target: "header",
          headerName: "CONTEXT7_API_KEY",
        },
      ],
    },
    mcpServer: {
      name: "context7",
      displayName: "Context7 MCP",
      description: "Remote MCP server providing version-specific library documentation.",
      descriptionZh: "Context7 远程 MCP 服务，默认免密钥即可使用，也可填写 API 密钥提升限额。",
      transport: "http",
      url: "https://mcp.context7.com/mcp",
    },
    skills: [
      {
        name: "context7-docs-lookup",
        title: "Context7 Live Docs Lookup",
        description: "Resolve exact package versions from package.json and fetch live official docs before coding.",
        descriptionZh: "先读项目 package.json 锁定版本，再通过 Context7 拉取精准文档后编写代码。",
        body: `---
name: context7-docs-lookup
description: Query version-accurate library documentation from Context7 before writing framework-specific code.
---

# Context7 Live Docs Lookup

1. Check \`package.json\` to identify the exact installed major version of the target library.
2. Use \`context7\` MCP tools to resolve the library ID and fetch relevant API docs.
3. Implement code strictly matching the retrieved versioned API signatures.
`,
      },
    ],
  },
  {
    id: "sentry",
    version: "1.0.0",
    displayName: "Sentry",
    developerName: "Functional Software, Inc.",
    category: "developer",
    iconKey: "sentry",
    brandColor: "#362D59",
    tagline: "Inspect production errors, stack traces, and root causes",
    taglineZh: "直连 Sentry 线上异常监控，快速拉取堆栈轨迹并定位根因修复",
    longDescription:
      "Connect AlphaCode to the official Sentry MCP server to query production issues, inspect full stack traces and breadcrumbs, correlate regressions with recent commits, and verify fixes faster.",
    longDescriptionZh:
      "通过 Sentry 官方远程 MCP 服务实时查询线上报错、堆栈轨迹与面包屑上下文，结合本地代码快速定位根因并生成回归测试。",
    websiteUrl: "https://sentry.io",
    privacyPolicyUrl: "https://sentry.io/privacy/",
    termsOfServiceUrl: "https://sentry.io/terms/",
    defaultPrompts: [
      "Fetch the top unresolved Sentry issues from the last 24 hours and locate their root causes",
      "Analyze this Sentry issue stack trace and propose a minimal fix with a regression test",
    ],
    defaultPromptsZh: [
      "拉取最近 24 小时高频未解决的 Sentry 报错，并在当前代码库中定位根因",
      "分析这条 Sentry 报错堆栈，给出最小修复方案并补充回归测试",
    ],
    auth: {
      kind: "oauth",
      trigger: "on_install",
      mcpServerName: "sentry",
    },
    mcpServer: {
      name: "sentry",
      displayName: "Sentry MCP",
      description: "Official Sentry remote MCP server for production errors, traces, and releases.",
      descriptionZh: "Sentry 官方远程 MCP 服务，用于查询线上错误、堆栈和发布版本信息。",
      transport: "http",
      url: "https://mcp.sentry.dev/mcp",
    },
    skills: [
      {
        name: "sentry-error-triage",
        title: "Sentry Error Triage & Fix",
        description: "Pull Sentry stack traces and breadcrumbs, trace the failing code path, and write a regression test.",
        descriptionZh: "拉取 Sentry 异常堆栈与上下文，定位代码缺陷并编写可复现的回归测试。",
        body: `---
name: sentry-error-triage
description: Investigate Sentry production errors and implement tested fixes in the local repository.
---

# Sentry Error Triage & Fix

1. Query the target Sentry issue, stack frames, and release tags using the \`sentry\` MCP server.
2. Map stack frames to workspace files and inspect surrounding state transitions.
3. Write a failing reproduction test first, then apply the minimal root-cause fix.
`,
      },
    ],
  },
]);

export function findCuratedPlugin(id: string): CuratedPluginSpec | undefined {
  const normalized = id.trim().toLowerCase();
  return CURATED_PLUGIN_MARKETPLACE.find(item => item.id === normalized);
}

/**
 * Materializes a curated marketplace plugin into `~/.alphacode/plugins/bundles/<id>/`
 * using the portable Codex-compatible declarative bundle layout (`.codex-plugin/plugin.json`
 * + `.mcp.json` + `skills/`), then registers it in `lock.json`.
 */
export async function installCuratedMarketplacePlugin(options: {
  readonly homeDir: string;
  readonly pluginId: string;
  readonly profile?: string;
}): Promise<AddPluginResult> {
  const spec = findCuratedPlugin(options.pluginId);
  if (!spec) {
    return fail(404, "PLUGIN_NOT_FOUND");
  }

  const envDir = pluginsEnvironmentDir(options.homeDir, options.profile);
  const bundleDir = join(envDir, "bundles", spec.id);
  await rm(bundleDir, { recursive: true, force: true }).catch(() => undefined);
  await mkdir(join(bundleDir, ".codex-plugin"), { recursive: true });

  const codexManifest = {
    name: spec.id,
    version: spec.version,
    description: spec.tagline,
    author: { name: spec.developerName },
    skills: "./skills",
    mcpServers: "./.mcp.json",
    auth: spec.auth,
    interface: {
      displayName: spec.displayName,
      shortDescription: spec.tagline,
      longDescription: spec.longDescription,
      developerName: spec.developerName,
      category: spec.category,
      brandColor: spec.brandColor,
      websiteUrl: spec.websiteUrl,
      ...(spec.privacyPolicyUrl ? { privacyPolicyUrl: spec.privacyPolicyUrl } : {}),
      ...(spec.termsOfServiceUrl ? { termsOfServiceUrl: spec.termsOfServiceUrl } : {}),
      defaultPrompts: spec.defaultPrompts,
    },
  };

  const mcpEntry = spec.mcpServer.transport === "http"
    ? { type: "http", url: spec.mcpServer.url }
    : { type: "stdio", command: spec.mcpServer.command, args: spec.mcpServer.args ?? [] };
  const mcpJson = {
    mcpServers: {
      [spec.mcpServer.name]: mcpEntry,
    },
  };

  await writeFile(
    join(bundleDir, ".codex-plugin", "plugin.json"),
    `${JSON.stringify(codexManifest, null, 2)}\n`,
    "utf8",
  );
  await writeFile(
    join(bundleDir, ".mcp.json"),
    `${JSON.stringify(mcpJson, null, 2)}\n`,
    "utf8",
  );

  for (const skill of spec.skills) {
    const skillDir = join(bundleDir, "skills", skill.name);
    await mkdir(skillDir, { recursive: true });
    await writeFile(join(skillDir, "SKILL.md"), skill.body, "utf8");
  }

  return registerInstalledBundle({
    homeDir: options.homeDir,
    bundleDir,
    sourceSpec: `marketplace:${spec.id}`,
    profile: options.profile,
  });
}

function normalizeArchivePath(raw: string): string {
  return raw.replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+$/, "");
}

/**
 * Installs a Codex-compatible declarative plugin bundle directly from a GitHub URL
 * (e.g. `https://github.com/openai/plugins/tree/main/plugins/figma` or repo root)
 * without running any build/install scripts.
 */
export async function installCodexBundleFromUrl(options: {
  readonly homeDir: string;
  readonly url: string;
  readonly profile?: string;
  readonly signal?: AbortSignal;
}): Promise<AddPluginResult> {
  const link = skillLink(options.url.trim());
  const archiveBytes = await downloadSkill(link.url, options.signal ?? AbortSignal.timeout(30_000));
  const files = await unpackSkills(archiveBytes);
  if (files.length === 0) {
    return fail(400, "PLUGIN_ARCHIVE_EMPTY");
  }

  // Strip the top-level GitHub archive prefix (e.g. `plugins-main/`)
  const stripped = files
    .map(file => {
      const norm = normalizeArchivePath(file.path);
      const slash = norm.indexOf("/");
      const rel = slash >= 0 ? norm.slice(slash + 1) : norm;
      return { rel, bytes: file.bytes };
    })
    .filter(item => item.rel.length > 0);

  const folderPrefix = link.folder ? `${normalizeArchivePath(link.folder)}/` : "";
  const scoped = folderPrefix
    ? stripped
      .filter(item => item.rel.startsWith(folderPrefix))
      .map(item => ({ rel: item.rel.slice(folderPrefix.length), bytes: item.bytes }))
      .filter(item => item.rel.length > 0)
    : stripped;

  const hasManifest = scoped.some(
    item => item.rel === ".codex-plugin/plugin.json" || item.rel === "plugin.json" || item.rel === "package.json",
  );
  if (!hasManifest) {
    return fail(400, "PLUGIN_INVALID_MANIFEST");
  }

  // Stage to a temporary folder inside bundles/ to validate manifest & resolve canonical plugin id.
  const envDir = pluginsEnvironmentDir(options.homeDir, options.profile);
  const stagingDir = join(envDir, "bundles", `.staging-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  await mkdir(stagingDir, { recursive: true });
  try {
    for (const file of scoped) {
      if (file.rel.includes("..") || file.rel.includes("\0")) continue;
      const dest = resolve(stagingDir, file.rel);
      if (!dest.startsWith(resolve(stagingDir) + "/") && !dest.startsWith(resolve(stagingDir) + "\\")) continue;
      await mkdir(dirname(dest), { recursive: true });
      await writeFile(dest, file.bytes);
    }

    const validated = await readPackageManifestFromDir(stagingDir, options.profile ? "profile" : "user");
    const manifest: PluginManifest = validated.manifest;
    const safeSlug = manifest.id.replace(/[^a-zA-Z0-9._-]+/g, "_");
    const finalDir = join(envDir, "bundles", safeSlug);
    await rm(finalDir, { recursive: true, force: true }).catch(() => undefined);
    await mkdir(dirname(finalDir), { recursive: true });
    // Copy via rename on same filesystem
    const { rename } = await import("node:fs/promises");
    await rename(stagingDir, finalDir);

    return await registerInstalledBundle({
      homeDir: options.homeDir,
      bundleDir: finalDir,
      sourceSpec: options.url.trim(),
      profile: options.profile,
    });
  } catch (error) {
    await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}
