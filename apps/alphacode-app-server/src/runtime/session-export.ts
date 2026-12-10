import { basename } from "node:path";
import { formatUsd } from "@alpha/provider";
import type {
  ChatAttachment,
  ChatMessage,
  InteractionMode,
  PermissionMode,
  PlanItemStatus,
  ReasoningEffort,
  SessionPlan,
  SessionUsage,
  SessionWorktree,
  ToolRecord,
} from "../chat/contracts";

export type SessionExportFormat = "markdown" | "json";

export interface SessionExportOptions {
  readonly format?: SessionExportFormat;
  readonly includeTools?: boolean;
  readonly includeToolOutputs?: boolean;
  readonly redactSecrets?: boolean;
  readonly maxToolOutputChars?: number;
  readonly exportedAt?: string;
}

export interface SessionExportSource {
  readonly sessionId: string;
  readonly title: string;
  readonly workspaceRoot?: string;
  readonly modelId?: string;
  readonly updatedAt?: string;
  readonly worktree?: SessionWorktree;
  readonly permissionMode?: PermissionMode;
  readonly interactionMode?: InteractionMode;
  readonly reasoningEffort?: ReasoningEffort;
  readonly sessionUsage?: SessionUsage;
  readonly plan?: SessionPlan;
  readonly messages: readonly ChatMessage[];
}

export interface SessionExportStats {
  readonly userMessages: number;
  readonly assistantMessages: number;
  readonly toolCalls: number;
  readonly redactedCount: number;
  readonly bytes: number;
}

export interface SessionExportResult {
  readonly format: SessionExportFormat;
  readonly filename: string;
  readonly mimeType: "text/markdown; charset=utf-8" | "application/json; charset=utf-8";
  readonly content: string;
  readonly stats: SessionExportStats;
}

const DEFAULT_MAX_TOOL_OUTPUT_CHARS = 4_000;
const MIN_TOOL_OUTPUT_CHARS = 200;
const MAX_TOOL_OUTPUT_CHARS = 50_000;

interface RedactionRule {
  readonly pattern: RegExp;
  readonly replace: (...args: string[]) => string;
}

const REDACTION_RULES: readonly RedactionRule[] = [
  // PEM private key blocks
  {
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replace: () => "[REDACTED_PRIVATE_KEY]",
  },
  // Anthropic API keys
  {
    pattern: /\bsk-ant-[A-Za-z0-9_-]{16,}\b/g,
    replace: () => "[REDACTED_API_KEY]",
  },
  // OpenAI project/service/standard API keys
  {
    pattern: /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}\b/g,
    replace: () => "[REDACTED_API_KEY]",
  },
  // GitHub classic & fine-grained PATs
  {
    pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
    replace: () => "[REDACTED_TOKEN]",
  },
  // AWS access key IDs
  {
    pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    replace: () => "[REDACTED_AWS_KEY]",
  },
  // Slack tokens
  {
    pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
    replace: () => "[REDACTED_TOKEN]",
  },
  // Google API keys
  {
    pattern: /\bAIza[0-9A-Za-z_-]{30,}\b/g,
    replace: () => "[REDACTED_API_KEY]",
  },
  // HuggingFace tokens
  {
    pattern: /\bhf_[A-Za-z0-9]{20,}\b/g,
    replace: () => "[REDACTED_TOKEN]",
  },
  // JWTs (three base64url segments starting with eyJ)
  {
    pattern: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    replace: () => "[REDACTED_JWT]",
  },
  // Authorization Bearer tokens
  {
    pattern: /(\bBearer\s+)([A-Za-z0-9._~+/=-]{16,})/gi,
    replace: (_match, prefix) => `${prefix}[REDACTED]`,
  },
  // URLs with embedded user:password credentials
  {
    pattern: /(\bhttps?:\/\/)([^/\s:@]{1,64}:[^/\s@]{4,128})@/gi,
    replace: (_match, scheme) => `${scheme}[REDACTED]@`,
  },
  // Secret env/config key-value assignments (preserve key name, redact value)
  {
    pattern: /(\b[A-Z0-9_]*(?:API_KEY|SECRET_KEY|ACCESS_TOKEN|AUTH_TOKEN|PRIVATE_KEY|CLIENT_SECRET|REFRESH_TOKEN|PASSWORD)\b\s*[:=]\s*["']?)([^\s"'`,;]{8,})(["']?)/g,
    replace: (_match, prefix, value, suffix) => {
      if (value.startsWith("[REDACTED") || value.startsWith("${") || value.startsWith("$")) return `${prefix}${value}${suffix}`;
      return `${prefix}[REDACTED]${suffix}`;
    },
  },
];

export function redactSensitiveText(input: string): { readonly text: string; readonly count: number } {
  if (!input) return { text: input, count: 0 };
  let text = input;
  let count = 0;
  for (const rule of REDACTION_RULES) {
    text = text.replace(rule.pattern, (...args: string[]) => {
      const original = args[0] ?? "";
      const replaced = rule.replace(...args);
      if (replaced !== original) count += 1;
      return replaced;
    });
  }
  return { text, count };
}

export function suggestExportFilename(
  title: string,
  sessionId: string,
  format: SessionExportFormat,
  dateIso?: string,
): string {
  const ext = format === "json" ? "json" : "md";
  const datePart = (dateIso ?? new Date().toISOString()).slice(0, 10);
  const safeDate = /^\d{4}-\d{2}-\d{2}$/.test(datePart) ? datePart : "export";
  const slug = title
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/, "");
  const shortId = sessionId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 8) || "session";
  const base = slug || `session-${shortId}`;
  return `${base}-${safeDate}.${ext}`;
}

function clampToolOutputChars(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_MAX_TOOL_OUTPUT_CHARS;
  return Math.max(MIN_TOOL_OUTPUT_CHARS, Math.min(MAX_TOOL_OUTPUT_CHARS, Math.floor(value)));
}

function markdownFence(body: string, language = ""): string {
  let maxRun = 0;
  for (const match of body.matchAll(/`+/g)) {
    if (match[0].length > maxRun) maxRun = match[0].length;
  }
  const fence = "`".repeat(Math.max(3, maxRun + 1));
  const normalized = body.endsWith("\n") ? body : `${body}\n`;
  return `${fence}${language}\n${normalized}${fence}`;
}

function escapeHtmlSummary(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\r?\n+/g, " ")
    .trim();
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatDurationMs(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const minutes = Math.floor(seconds / 60);
  const rem = Math.round(seconds % 60);
  return `${minutes}m ${rem}s`;
}

function planCheckbox(status: PlanItemStatus): string {
  switch (status) {
    case "completed": return "[x]";
    case "in_progress": return "[>]";
    case "cancelled": return "[-]";
    default: return "[ ]";
  }
}

function formatAttachmentList(attachments: readonly ChatAttachment[]): string {
  return attachments
    .map(item => `\`${item.name}\` (${item.mediaType}, ${formatByteSize(item.size)})`)
    .join(", ");
}

function truncateText(text: string, maxChars: number): { readonly text: string; readonly truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  return {
    text: `${text.slice(0, maxChars)}\n… (truncated ${text.length - maxChars} chars)`,
    truncated: true,
  };
}

function formatToolDiff(tool: ToolRecord): string | undefined {
  if (!tool.diff?.lines.length) return undefined;
  const lines = tool.diff.lines.map(line => {
    const prefix = line.kind === "add" ? "+" : line.kind === "remove" ? "-" : " ";
    return `${prefix}${line.text}`;
  });
  if (tool.diff.truncated) lines.push("… (diff preview truncated)");
  return lines.join("\n");
}

function sanitizeAttachmentForJson(attachment: ChatAttachment) {
  return {
    id: attachment.id,
    name: attachment.name,
    mediaType: attachment.mediaType,
    size: attachment.size,
  };
}

export function exportSessionTranscript(
  source: SessionExportSource,
  options: SessionExportOptions = {},
): SessionExportResult {
  const format: SessionExportFormat = options.format === "json" ? "json" : "markdown";
  const includeTools = options.includeTools ?? true;
  const includeToolOutputs = includeTools && (options.includeToolOutputs ?? true);
  const redactSecrets = options.redactSecrets ?? true;
  const maxToolOutputChars = clampToolOutputChars(options.maxToolOutputChars);
  const exportedAt = options.exportedAt ?? new Date().toISOString();

  let redactedCount = 0;
  const scrub = (value: string): string => {
    if (!redactSecrets || !value) return value;
    const result = redactSensitiveText(value);
    redactedCount += result.count;
    return result.text;
  };

  let userMessages = 0;
  let assistantMessages = 0;
  let toolCalls = 0;

  const title = scrub(source.title.trim() || "Untitled session");
  const workspaceLabel = source.workspaceRoot ? basename(source.workspaceRoot) || source.workspaceRoot : undefined;
  const filename = suggestExportFilename(title, source.sessionId, format, exportedAt);

  if (format === "json") {
    const exportedMessages: unknown[] = [];
    for (const message of source.messages) {
      if (message.role === "tool") {
        if (!includeTools || !message.tool) continue;
        toolCalls += 1;
        const tool = message.tool;
        const rawOutput = includeToolOutputs
          ? (tool.output ?? (tool.outputLines?.length ? tool.outputLines.join("\n") : undefined))
          : undefined;
        const truncatedOutput = rawOutput !== undefined ? truncateText(scrub(rawOutput), maxToolOutputChars) : undefined;
        const diffText = formatToolDiff(tool);
        exportedMessages.push({
          id: message.id,
          role: "tool",
          tool: {
            name: tool.name,
            description: scrub(tool.description),
            status: tool.status,
            ...(tool.target ? { target: scrub(tool.target) } : {}),
            ...(tool.command ? { command: scrub(tool.command) } : {}),
            ...(tool.path ? { path: scrub(tool.path) } : {}),
            ...(tool.exitCode !== undefined ? { exitCode: tool.exitCode } : {}),
            ...(tool.error ? { error: scrub(tool.error) } : {}),
            ...(tool.errorCode ? { errorCode: tool.errorCode } : {}),
            ...(tool.subagent ? { subagent: tool.subagent } : {}),
            ...(diffText ? { diff: scrub(diffText) } : {}),
            ...(truncatedOutput ? { output: truncatedOutput.text, outputTruncated: truncatedOutput.truncated || Boolean(tool.truncated) } : {}),
          },
        });
        continue;
      }

      const text = scrub(message.text);
      if (message.role === "user") {
        userMessages += 1;
        exportedMessages.push({
          id: message.id,
          role: "user",
          text,
          ...(message.attachments?.length ? { attachments: message.attachments.map(sanitizeAttachmentForJson) } : {}),
        });
      } else {
        if (!text.trim() && !message.note && !message.localResult) continue;
        assistantMessages += 1;
        exportedMessages.push({
          id: message.id,
          role: "assistant",
          text,
          ...(message.note ? { note: scrub(message.note) } : {}),
          ...(message.completion ? { completion: message.completion } : {}),
        });
      }
    }

    const plan = source.plan?.items.length
      ? {
          ...(source.plan.explanation ? { explanation: scrub(source.plan.explanation) } : {}),
          updatedAt: source.plan.updatedAt,
          items: source.plan.items.map(item => ({
            id: item.id,
            step: scrub(item.step),
            status: item.status,
          })),
        }
      : undefined;

    const payload = {
      schemaVersion: 1,
      exportedAt,
      session: {
        id: source.sessionId,
        title,
        ...(workspaceLabel ? { workspace: workspaceLabel } : {}),
        ...(source.modelId ? { modelId: source.modelId } : {}),
        ...(source.updatedAt ? { updatedAt: source.updatedAt } : {}),
        ...(source.permissionMode ? { permissionMode: source.permissionMode } : {}),
        ...(source.interactionMode ? { interactionMode: source.interactionMode } : {}),
        ...(source.reasoningEffort ? { reasoningEffort: source.reasoningEffort } : {}),
        ...(source.worktree ? {
          worktree: {
            branch: source.worktree.branch,
            ...(source.worktree.baseBranch ? { baseBranch: source.worktree.baseBranch } : {}),
            ...(source.worktree.mergedAt ? { mergedAt: source.worktree.mergedAt } : {}),
            ...(source.worktree.cleanedUpAt ? { cleanedUpAt: source.worktree.cleanedUpAt } : {}),
          },
        } : {}),
      },
      ...(source.sessionUsage ? { usage: source.sessionUsage } : {}),
      ...(plan ? { plan } : {}),
      options: {
        includeTools,
        includeToolOutputs,
        redactSecrets,
      },
      stats: {
        userMessages,
        assistantMessages,
        toolCalls,
        redactedCount,
      },
      messages: exportedMessages,
    };

    const content = `${JSON.stringify(payload, null, 2)}\n`;
    return {
      format: "json",
      filename,
      mimeType: "application/json; charset=utf-8",
      content,
      stats: {
        userMessages,
        assistantMessages,
        toolCalls,
        redactedCount,
        bytes: Buffer.byteLength(content, "utf8"),
      },
    };
  }

  // Markdown format
  const sections: string[] = [];
  sections.push(`# ${title}`);

  const metaLines: string[] = [];
  metaLines.push(`- **Session ID:** \`${source.sessionId}\``);
  metaLines.push(`- **Exported:** ${exportedAt}`);
  if (source.modelId) metaLines.push(`- **Model:** \`${source.modelId}\``);
  if (workspaceLabel) metaLines.push(`- **Workspace:** \`${workspaceLabel}\``);
  if (source.worktree) {
    const wtSuffix = source.worktree.baseBranch ? ` (base: \`${source.worktree.baseBranch}\`)` : "";
    metaLines.push(`- **Worktree:** \`${source.worktree.branch}\`${wtSuffix}`);
  }
  if (source.sessionUsage && source.sessionUsage.totalTokens > 0) {
    const usage = source.sessionUsage;
    const parts: string[] = [
      `${usage.totalTokens.toLocaleString("en-US")} tokens (${usage.inputTokens.toLocaleString("en-US")} in / ${usage.outputTokens.toLocaleString("en-US")} out)`,
    ];
    if (usage.cacheReadTokens && usage.inputTokens > 0) {
      const hitPct = Math.round((usage.cacheReadTokens / usage.inputTokens) * 100);
      parts.push(`${hitPct}% cache hit`);
    }
    if (usage.costUsd !== undefined) {
      let costText = formatUsd(usage.costUsd);
      if (usage.cacheSavingsUsd && usage.cacheSavingsUsd > 0) {
        costText += ` (saved ${formatUsd(usage.cacheSavingsUsd)} via cache)`;
      }
      parts.push(costText);
    }
    metaLines.push(`- **Usage:** ${parts.join(" · ")}`);
  }
  sections.push(metaLines.join("\n"));

  if (source.plan?.items.length) {
    const planLines: string[] = ["## Task Plan"];
    if (source.plan.explanation) {
      planLines.push("", scrub(source.plan.explanation));
    }
    planLines.push("");
    for (const item of source.plan.items) {
      planLines.push(`- ${planCheckbox(item.status)} ${scrub(item.step)}`);
    }
    sections.push(planLines.join("\n"));
  }

  const bodyBlocks: string[] = [];
  for (const message of source.messages) {
    if (message.role === "user") {
      userMessages += 1;
      const lines: string[] = ["### User", ""];
      const text = scrub(message.text).trim();
      if (text) lines.push(text);
      if (message.attachments?.length) {
        if (text) lines.push("");
        lines.push(`> Attachments: ${formatAttachmentList(message.attachments)}`);
      }
      bodyBlocks.push(lines.join("\n"));
      continue;
    }

    if (message.role === "assistant") {
      const text = scrub(message.text).trim();
      if (!text && !message.note) continue;
      assistantMessages += 1;
      const headerParts: string[] = ["### Assistant"];
      if (message.completion?.durationMs !== undefined) {
        headerParts.push(`*(${formatDurationMs(message.completion.durationMs)})*`);
      }
      const lines: string[] = [headerParts.join(" "), ""];
      if (text) lines.push(text);
      if (message.note) {
        if (text) lines.push("");
        lines.push(`> Note: ${scrub(message.note)}`);
      }
      bodyBlocks.push(lines.join("\n"));
      continue;
    }

    if (message.role === "tool" && includeTools && message.tool) {
      toolCalls += 1;
      const tool = message.tool;
      const label = scrub(tool.description || tool.name);
      const targetText = tool.target ? ` — ${scrub(tool.target)}` : "";
      const summary = escapeHtmlSummary(`Tool: ${tool.name} (${tool.status})${label && label !== tool.name ? ` · ${label}` : ""}${targetText}`);
      const detailParts: string[] = [];

      if (tool.command) {
        detailParts.push(markdownFence(scrub(tool.command), "sh"));
      }
      if (tool.subagent) {
        const sub = tool.subagent;
        const subMetrics: string[] = [
          `profile: ${sub.profile}`,
          `${sub.toolCalls} tool calls`,
          `${sub.modelCalls} turns`,
        ];
        if (sub.filesChanged) subMetrics.push(`${sub.filesChanged} files changed`);
        if (sub.durationMs !== undefined) subMetrics.push(formatDurationMs(sub.durationMs));
        if (sub.totalTokens) subMetrics.push(`${sub.totalTokens.toLocaleString("en-US")} tokens`);
        detailParts.push(`Subagent: ${subMetrics.join(" · ")}`);
      }
      const diffText = formatToolDiff(tool);
      if (diffText) {
        detailParts.push(markdownFence(scrub(diffText), "diff"));
      }
      if (tool.error) {
        detailParts.push(`**Error:** ${scrub(tool.error)}`);
      }
      if (includeToolOutputs) {
        const rawOutput = tool.output ?? (tool.outputLines?.length ? tool.outputLines.join("\n") : undefined);
        if (rawOutput && rawOutput.trim()) {
          const { text } = truncateText(scrub(rawOutput.trimEnd()), maxToolOutputChars);
          detailParts.push(markdownFence(text, "text"));
        }
      }

      if (detailParts.length > 0) {
        bodyBlocks.push(`<details>\n<summary>${summary}</summary>\n\n${detailParts.join("\n\n")}\n\n</details>`);
      } else {
        bodyBlocks.push(`- ${summary}`);
      }
    }
  }

  sections.push(`## Conversation\n\n${bodyBlocks.length ? bodyBlocks.join("\n\n---\n\n") : "_No messages in this session._"}`);
  const content = `${sections.join("\n\n")}\n`;

  return {
    format: "markdown",
    filename,
    mimeType: "text/markdown; charset=utf-8",
    content,
    stats: {
      userMessages,
      assistantMessages,
      toolCalls,
      redactedCount,
      bytes: Buffer.byteLength(content, "utf8"),
    },
  };
}
