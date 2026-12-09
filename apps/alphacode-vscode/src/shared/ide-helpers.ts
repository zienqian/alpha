import type {
  ContextUsage,
  DiagnosticItem,
  IdeContextState,
  SnippetAttachment,
} from "./protocol";

export const MAX_PROMPT_DIAGNOSTICS = 20;

export type ContextFillTier = "normal" | "warning" | "critical";

export interface ContextMeterSummary {
  readonly percent?: number;
  readonly tier: ContextFillTier;
  readonly usedLabel?: string;
  readonly windowLabel?: string;
  readonly compactionDelta?: string;
}

export type SlashCommandAction =
  | { readonly kind: "send"; readonly input: string }
  | { readonly kind: "fill"; readonly value: string }
  | { readonly kind: "fork" }
  | { readonly kind: "mode"; readonly mode: "plan" | "default" }
  | { readonly kind: "newChat" };

export interface SlashCommandDefinition {
  readonly name: string;
  readonly usage?: string;
  readonly description: string;
  readonly tabFill: string;
  readonly requiresSession?: boolean;
  readonly action: SlashCommandAction;
}

export const SLASH_COMMANDS: readonly SlashCommandDefinition[] = [
  {
    name: "compact",
    usage: "[focus]",
    description: "Compact conversation history, optionally focusing on a topic",
    tabFill: "/compact ",
    requiresSession: true,
    action: { kind: "send", input: "/compact" },
  },
  {
    name: "fork",
    description: "Branch this thread into a new independent session",
    tabFill: "/fork",
    requiresSession: true,
    action: { kind: "fork" },
  },
  {
    name: "plan",
    description: "Switch to read-only Plan mode before editing",
    tabFill: "/plan",
    action: { kind: "mode", mode: "plan" },
  },
  {
    name: "build",
    description: "Return to standard Build mode",
    tabFill: "/build",
    action: { kind: "mode", mode: "default" },
  },
  {
    name: "memory",
    usage: "[list|search|pending]",
    description: "Inspect persistent memory or review pending proposals",
    tabFill: "/memory ",
    requiresSession: true,
    action: { kind: "fill", value: "/memory " },
  },
  {
    name: "status",
    description: "Show session status, model, and token usage",
    tabFill: "/status",
    requiresSession: true,
    action: { kind: "send", input: "/status" },
  },
  {
    name: "clear",
    description: "Start a fresh thread in this workspace",
    tabFill: "/clear",
    action: { kind: "newChat" },
  },
];

export function sortAndCapDiagnostics(
  items: readonly DiagnosticItem[],
  limit = MAX_PROMPT_DIAGNOSTICS,
): readonly DiagnosticItem[] {
  const sorted = [...items].sort((a, b) => {
    if (a.severity !== b.severity) {
      return a.severity === "error" ? -1 : 1;
    }
    if (a.relativePath !== b.relativePath) {
      return a.relativePath.localeCompare(b.relativePath);
    }
    if (a.line !== b.line) return a.line - b.line;
    return a.column - b.column;
  });
  return sorted.slice(0, Math.max(0, limit));
}

export function formatDiagnosticsPromptBlock(
  diagnostics: readonly DiagnosticItem[],
  limit = MAX_PROMPT_DIAGNOSTICS,
): string | undefined {
  if (diagnostics.length === 0) return undefined;
  const sorted = sortAndCapDiagnostics(diagnostics, limit);
  const lines = sorted.map(item => {
    const tagParts = [item.source, item.code].filter(Boolean);
    const tag = tagParts.length > 0 ? ` [${tagParts.join(" ")}]` : "";
    const msg = item.message.replace(/\s+/g, " ").trim();
    return `- ${item.severity.toUpperCase()} \`${item.relativePath}:${item.line}:${item.column}\`${tag}: ${msg}`;
  });
  if (diagnostics.length > sorted.length) {
    lines.push(`- …(${diagnostics.length - sorted.length} more diagnostics omitted)`);
  }
  return `Editor diagnostics:\n${lines.join("\n")}`;
}

export function formatPromptWithContext(
  prompt: string,
  ideContext: IdeContextState,
  options: {
    readonly includeActiveEditor: boolean;
    readonly includeDiagnostics?: boolean;
    readonly snippets: readonly SnippetAttachment[];
  },
): string {
  const blocks: string[] = [];

  if (options.includeActiveEditor && ideContext.activeEditor) {
    const ed = ideContext.activeEditor;
    if (ed.selectedText && ed.selectionStartLine && ed.selectionEndLine) {
      blocks.push(
        `Context from \`${ed.relativePath}:${ed.selectionStartLine}-${ed.selectionEndLine}\`:\n\`\`\`${ed.languageId || ""}\n${ed.selectedText}\n\`\`\``,
      );
    } else {
      blocks.push(`Active file: \`${ed.relativePath}\``);
    }
  }

  if (options.includeDiagnostics && ideContext.diagnostics?.activeFile.length) {
    const diagBlock = formatDiagnosticsPromptBlock(ideContext.diagnostics.activeFile);
    if (diagBlock) blocks.push(diagBlock);
  }

  for (const snippet of options.snippets) {
    if (snippet.text && snippet.startLine && snippet.endLine) {
      blocks.push(
        `Context from \`${snippet.relativePath}:${snippet.startLine}-${snippet.endLine}\`:\n\`\`\`${snippet.languageId || ""}\n${snippet.text}\n\`\`\``,
      );
    } else {
      blocks.push(`Referenced file: \`${snippet.relativePath}\``);
    }
  }

  if (blocks.length === 0) return prompt;
  return `${blocks.join("\n\n")}\n\n${prompt}`;
}

export function formatCompactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens < 0) return "0";
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(tokens >= 100_000 ? 0 : 1)}k`;
  return String(Math.round(tokens));
}

export function classifyContextTier(usage?: ContextUsage): ContextMeterSummary {
  const total = usage?.tokens?.total;
  const windowSize = usage?.contextWindow;
  const percent = total !== undefined && windowSize && windowSize > 0
    ? Math.min(100, Math.round((total / windowSize) * 100))
    : undefined;

  let tier: ContextFillTier = "normal";
  if (percent !== undefined) {
    if (percent >= 90) tier = "critical";
    else if (percent >= 75) tier = "warning";
  }

  let compactionDelta: string | undefined;
  const compaction = usage?.compaction;
  if (
    compaction?.status === "compacted"
    && typeof compaction.before === "number"
    && typeof compaction.after === "number"
    && compaction.before > 0
  ) {
    const savedPct = Math.max(0, Math.round(((compaction.before - compaction.after) / compaction.before) * 100));
    compactionDelta = `${formatCompactTokens(compaction.before)} → ${formatCompactTokens(compaction.after)} (-${savedPct}%)`;
  }

  return {
    percent,
    tier,
    usedLabel: total !== undefined ? formatCompactTokens(total) : undefined,
    windowLabel: windowSize && windowSize > 0 ? formatCompactTokens(windowSize) : undefined,
    compactionDelta,
  };
}

export function filterSlashCommands(
  draft: string,
  hasActiveSession: boolean,
): readonly SlashCommandDefinition[] {
  if (!draft.startsWith("/")) return [];
  // Close palette once user starts typing arguments after a space
  if (/\s/.test(draft)) return [];
  const query = draft.slice(1).toLowerCase();
  return SLASH_COMMANDS.filter(cmd => {
    if (cmd.requiresSession && !hasActiveSession) return false;
    return cmd.name.startsWith(query);
  });
}

export function formatDiagnosticChipLabel(errors: number, warnings: number): string {
  const parts: string[] = [];
  if (errors > 0) parts.push(`${errors} ${errors === 1 ? "error" : "errors"}`);
  if (warnings > 0) parts.push(`${warnings} ${warnings === 1 ? "warning" : "warnings"}`);
  return parts.join(", ");
}
