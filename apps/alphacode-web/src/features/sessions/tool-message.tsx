import { Link, useInRouterContext } from "react-router";
import { useTranslation } from "@/i18n/react";
import type { Translate } from "@/i18n/instance";
import { presentLocalResult, presentNote, presentStatus, presentToolDescription, presentToolError, presentToolOutput } from "@/i18n/presentation";
import { AlertTriangle, CalendarClock, ChevronRight, FileCode2, Globe } from "lucide-react";
import { ChainOfThought } from "@/components/ai-elements/chain-of-thought";
import { LocalFileLinks } from "@/components/local-file-links";
import { Markdown } from "@/components/markdown";
import { AnimatedIconSwap, AnimatedToolIcon, resolveToolIconKey, TraceSummaryIcon } from "@/components/ui/animated-tool-icon";
import { Badge } from "@/components/ui/badge";
import { CodeBlock, CodeBlockContent } from "@/components/ui/code-block";
import { TraceDescription, TraceIcon, TraceLine, TraceTitle } from "@/components/ui/trace";
import type { SessionMessage } from "@/features/sessions/types";
import type { ToolEditMatchStrategy, ToolSubagentSummary } from "@/features/sessions/api";
import { isInteractiveBrowserCommand } from "@/features/sessions/browser-api";
import { hasActiveTools } from "@/features/sessions/domain/history";
import { useOptionalSharedWorkspace } from "@/features/sessions/workspace-state";

const matchStrategyKeys: Readonly<Record<Exclude<ToolEditMatchStrategy, "exact">, "tools:diff.strategy.crlf" | "tools:diff.strategy.line-trimmed" | "tools:diff.strategy.indent-flexible" | "tools:diff.strategy.mixed">> = {
  crlf: "tools:diff.strategy.crlf",
  "line-trimmed": "tools:diff.strategy.line-trimmed",
  "indent-flexible": "tools:diff.strategy.indent-flexible",
  mixed: "tools:diff.strategy.mixed",
};

function isScheduleCommand(tool?: { readonly name?: string; readonly command?: string }): boolean {
  return tool?.name === "run_command" && /^\s*alphacode\s+schedule(?:\s|$)/.test(tool.command ?? "");
}

export function formatWorkedDuration(t: Translate, ms: number): string {
  if (ms < 1000) return t("tools:workedUnderSecond");
  const totalSeconds = Math.round(ms / 1000);
  if (totalSeconds < 60) return t("tools:workedSeconds", { seconds: totalSeconds });
  if (totalSeconds < 3600) {
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return seconds > 0
      ? t("tools:workedMinutesSeconds", { minutes, seconds })
      : t("tools:workedMinutes", { minutes });
  }
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  return minutes > 0
    ? t("tools:workedHoursMinutes", { hours, minutes })
    : t("tools:workedHours", { hours });
}

export function formatProcessTimestamp(timestampMs: number, locale: string, now = new Date()): string | undefined {
  const date = new Date(timestampMs);
  if (Number.isNaN(date.getTime())) return undefined;
  const sameDay = date.getFullYear() === now.getFullYear()
    && date.getMonth() === now.getMonth()
    && date.getDate() === now.getDate();
  try {
    return new Intl.DateTimeFormat(locale, sameDay
      ? { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }
      : { year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(date);
  } catch {
    return undefined;
  }
}

function formatSubagentDuration(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds < 10 ? seconds.toFixed(1) : Math.round(seconds)}s`;
  const minutes = Math.floor(seconds / 60);
  const rem = Math.round(seconds % 60);
  return rem > 0 ? `${minutes}m ${rem}s` : `${minutes}m`;
}

function formatSubagentTokens(count: number): string {
  if (count >= 1_000_000) return `${Number((count / 1_000_000).toFixed(2))}M`;
  if (count >= 1_000) return `${Number((count / 1_000).toFixed(1))}K`;
  return String(count);
}

function presentSubagentHeaderStatus(
  t: Translate,
  subagent: ToolSubagentSummary,
  toolStatus: string,
  running: boolean,
): string {
  if (running) {
    const parts = [
      subagent.currentTool || presentStatus(t, toolStatus),
      subagent.toolCalls > 0 ? t("tools:subagent.tools", { count: subagent.toolCalls }) : undefined,
    ].filter(Boolean);
    return parts.join(" · ");
  }
  if (toolStatus !== "succeeded") return presentStatus(t, toolStatus);
  const parts = [
    subagent.toolCalls > 0 ? t("tools:subagent.tools", { count: subagent.toolCalls }) : undefined,
    subagent.durationMs !== undefined ? formatSubagentDuration(subagent.durationMs) : undefined,
    subagent.status === "limited" ? t("tools:subagent.limited") : undefined,
  ].filter(Boolean);
  return parts.join(" · ") || presentStatus(t, toolStatus);
}

function liveStatus(t: Translate, messages: SessionMessage[]): string | undefined {
  const statuses = messages.map((message) => message.tool?.status);
  const counts = [
    ["awaiting_approval", "tools:counts.awaiting_approval"],
    ["running", "tools:counts.running"],
    ["queued", "tools:counts.queued"],
  ] as const;
  const summaries = counts.flatMap(([status, label]) => {
    const count = statuses.filter((value) => value === status).length;
    return count ? [t(label, { count })] : [];
  });
  return summaries.length > 0 ? summaries.join(" · ") : undefined;
}

function basenameOf(filePath: string): string {
  const normalized = filePath.replace(/\\/g, "/").replace(/\/+$/, "");
  const slash = normalized.lastIndexOf("/");
  return slash >= 0 ? normalized.slice(slash + 1) : normalized;
}

function extractBrowserHost(command?: string): string | undefined {
  if (!command) return undefined;
  const match = command.match(/https?:\/\/[^\s"'`<>]+/i);
  if (!match) return undefined;
  try {
    return new URL(match[0]).host;
  } catch {
    return undefined;
  }
}

export interface EditedFilePreview {
  readonly path: string;
  readonly name: string;
  readonly added: number;
  readonly removed: number;
  readonly created: boolean;
}

export interface ToolActivitySummary {
  readonly label: string;
  readonly description?: string;
  readonly added: number;
  readonly removed: number;
  readonly editedFiles: readonly EditedFilePreview[];
}

export function summarizeToolActivity(
  t: Translate,
  messages: SessionMessage[],
): ToolActivitySummary {
  const statusSummary = liveStatus(t, messages);
  const editedByPath = new Map<string, { path: string; name: string; added: number; removed: number; created: boolean }>();
  const readPaths = new Set<string>();
  let editCount = 0;
  let createCount = 0;
  let commandCount = 0;
  let browserCount = 0;
  let browserHost: string | undefined;
  let readCount = 0;
  let searchCount = 0;
  let subagentCount = 0;
  let mcpCount = 0;
  let skillCount = 0;
  let planCount = 0;
  let previewCount = 0;
  let otherCount = 0;
  let totalAdded = 0;
  let totalRemoved = 0;

  for (const message of messages) {
    const tool = message.tool;
    if (!tool) {
      otherCount += 1;
      continue;
    }
    const kind = resolveToolIconKey(tool.name, tool.subagent, tool.command);
    if (tool.diff) {
      totalAdded += tool.diff.added;
      totalRemoved += tool.diff.removed;
    }
    if (kind === "edit_file" || kind === "create_file") {
      const pathKey = tool.path || tool.target || message.id;
      const existing = editedByPath.get(pathKey);
      if (existing) {
        existing.added += tool.diff?.added ?? 0;
        existing.removed += tool.diff?.removed ?? 0;
      } else {
        editedByPath.set(pathKey, {
          path: pathKey,
          name: basenameOf(pathKey),
          added: tool.diff?.added ?? 0,
          removed: tool.diff?.removed ?? 0,
          created: kind === "create_file",
        });
      }
      if (kind === "create_file") createCount += 1;
      else editCount += 1;
    } else if (kind === "run_command") {
      commandCount += 1;
    } else if (kind === "browser") {
      browserCount += 1;
      browserHost ??= extractBrowserHost(tool.command);
    } else if (kind === "read_file" || kind === "list_files") {
      readCount += 1;
      if (tool.path || tool.target) readPaths.add(tool.path || tool.target || "");
    } else if (kind === "search") {
      searchCount += 1;
    } else if (kind === "compass" || kind === "bot") {
      subagentCount += 1;
    } else if (kind === "mcp") {
      mcpCount += 1;
    } else if (kind === "readSkill") {
      skillCount += 1;
    } else if (kind === "plan") {
      planCount += 1;
    } else if (kind === "preview") {
      previewCount += 1;
    } else {
      otherCount += 1;
    }
  }

  const editedFiles = Array.from(editedByPath.values());
  const uniqueEditedCount = editedFiles.filter(file => !file.created).length;
  const uniqueCreatedCount = editedFiles.filter(file => file.created).length;
  const clauses: string[] = [];
  if (uniqueEditedCount > 0 || editCount > 0) {
    clauses.push(t("tools:summary.edited", { count: Math.max(uniqueEditedCount, editCount > 0 ? 1 : 0) }));
  }
  if (uniqueCreatedCount > 0 || createCount > 0) {
    clauses.push(t("tools:summary.created", { count: Math.max(uniqueCreatedCount, createCount > 0 ? 1 : 0) }));
  }
  if (commandCount > 0) clauses.push(t("tools:summary.command", { count: commandCount }));
  if (browserCount > 0) {
    const browserClause = t("tools:summary.browser", { count: browserCount });
    clauses.push(browserHost && clauses.length === 0 ? `${browserClause} · ${browserHost}` : browserClause);
  }
  if (readCount > 0) clauses.push(t("tools:summary.read", { count: Math.max(readPaths.size, readCount) }));
  if (searchCount > 0) clauses.push(t("tools:summary.search", { count: searchCount }));
  if (subagentCount > 0) clauses.push(t("tools:summary.subagent", { count: subagentCount }));
  if (mcpCount > 0) clauses.push(t("tools:summary.mcp", { count: mcpCount }));
  if (skillCount > 0) clauses.push(t("tools:summary.skill", { count: skillCount }));
  if (planCount > 0) clauses.push(t("tools:summary.plan", { count: planCount }));
  if (previewCount > 0) clauses.push(t("tools:summary.preview", { count: previewCount }));
  if (otherCount > 0 && clauses.length === 0) clauses.push(t("tools:summary.other", { count: otherCount }));

  const label = clauses.length > 0
    ? clauses.slice(0, 2).join(" · ")
    : t("tools:steps", { count: messages.length });

  return {
    label,
    description: statusSummary,
    added: totalAdded,
    removed: totalRemoved,
    editedFiles,
  };
}

export function TurnProcess({
  sessionId,
  messages,
  durationMs,
  completedAt,
  active = false,
}: {
  sessionId?: string;
  messages: SessionMessage[];
  durationMs?: number;
  completedAt?: number;
  active?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const toolMessages = messages.filter((message) => message.role === "tool");
  const assistantMessages = messages.filter((message) => message.role === "assistant");
  const running = active && hasActiveTools(toolMessages);
  const awaitingApproval = active && toolMessages.some((message) => message.tool?.status === "awaiting_approval");
  const activeToolMessage = active
    ? ([...toolMessages].reverse().find((message) => message.tool?.status === "running")
      ?? toolMessages.find((message) => message.tool?.status === "queued"))
    : undefined;
  const toolKinds = Array.from(new Set(toolMessages.map((message) =>
    resolveToolIconKey(message.tool?.name, message.tool?.subagent, message.tool?.command),
  )));
  const activeToolKey = activeToolMessage
    ? resolveToolIconKey(activeToolMessage.tool?.name, activeToolMessage.tool?.subagent, activeToolMessage.tool?.command)
    : undefined;
  const indicatorItems = [
    ...toolKinds.map((kind) => ({
      key: `tool:${kind}`,
      node: <AnimatedToolIcon kind={kind} active={!awaitingApproval && activeToolKey === kind} />,
    })),
    { key: "approval", node: <TraceSummaryIcon variant="approval" /> },
  ];
  const summary = toolMessages.length > 0 ? summarizeToolActivity(t, toolMessages) : undefined;
  const isLive = awaitingApproval || running;
  const liveDescription = isLive ? summary?.description : undefined;
  const label = isLive
    ? (summary?.label ?? (awaitingApproval ? t("tools:status.awaiting_approval") : t("tools:steps", { count: messages.length })))
    : durationMs !== undefined
      ? formatWorkedDuration(t, durationMs)
      : (summary?.label
        ?? (assistantMessages.length === 1
          ? t("tools:intermediateSingle")
          : t("tools:intermediateSteps", { count: assistantMessages.length })));
  const tooltip = !isLive && durationMs !== undefined ? summary?.label : undefined;
  const formattedTime = !isLive && completedAt !== undefined
    ? formatProcessTimestamp(completedAt, i18n.language)
    : undefined;
  const trailing = formattedTime && completedAt !== undefined ? (
    <time
      dateTime={new Date(completedAt).toISOString()}
      className="shrink-0 text-xs leading-[1.4] text-muted-foreground/75 tabular-nums opacity-0 transition-opacity duration-150 ease-out group-hover/trace-collapsible-trigger:opacity-100 group-focus-visible/trace-collapsible-trigger:opacity-100 [@media(hover:none)]:opacity-100"
    >
      {formattedTime}
    </time>
  ) : undefined;
  const indicator = awaitingApproval
    ? (
      <TraceIcon className="size-3.5">
        <AnimatedIconSwap activeKey="approval" items={indicatorItems} />
      </TraceIcon>
    )
    : running && activeToolKey
      ? (
        <TraceIcon className="size-3.5">
          <AnimatedIconSwap activeKey={`tool:${activeToolKey}`} items={indicatorItems} />
        </TraceIcon>
      )
      : null;

  return (
    <ChainOfThought
      label={label}
      tooltip={tooltip}
      description={liveDescription}
      trailing={trailing}
      divider
      running={running && !awaitingApproval}
      status={awaitingApproval ? "warning" : running ? "running" : undefined}
      indicator={indicator}
    >
      <ul aria-label={t("tools:records")} className="space-y-1.5">
        {messages.map((message) => {
          if (message.role === "tool") {
            return <li key={message.id}><ToolMessage message={message} active={active} /></li>;
          }
          const text = message.localResult ? presentLocalResult(t, message.localResult) : message.content;
          const prose = text.trim() ? (
            <Markdown className="text-[0.8125rem] leading-[1.55] text-muted-foreground">
              {text}
            </Markdown>
          ) : null;
          return (
            <li key={message.id} className="py-0.5">
              {prose && (sessionId
                ? <LocalFileLinks sessionId={sessionId} replyId={message.sourceId ?? message.id}>{prose}</LocalFileLinks>
                : prose)}
              {message.note && (
                <p className="mt-1 text-xs leading-[1.45] text-muted-foreground/80">
                  {presentNote(t, message)}
                </p>
              )}
            </li>
          );
        })}
      </ul>
    </ChainOfThought>
  );
}

export function ToolActivity({ messages, active = false }: { messages: SessionMessage[]; active?: boolean }) {
  return <TurnProcess messages={messages} active={active} />;
}

// https://ui.shadcn.com/docs/ai-elements/radix/tool — Trace line + CodeBlock output surfaces.
export function ToolMessage({ message, active = false }: { message: SessionMessage; active?: boolean }) {
  const tool = message.tool;
  const { t } = useTranslation();
  const inRouter = useInRouterContext();
  const sharedWorkspace = useOptionalSharedWorkspace();
  const running = active && tool?.status === "running";
  const awaitingApproval = active && tool?.status === "awaiting_approval";
  const failed = tool?.status === "failed" || tool?.status === "outcome_unknown";
  const subagent = tool?.subagent;
  const diff = tool?.diff;
  const hasDiffLines = Boolean(diff && diff.lines.length > 0);
  const iconKey = resolveToolIconKey(tool?.name, subagent, tool?.command);
  const label = (tool ? presentToolDescription(t, tool) : message.content) || t("tools:call");
  const outputText = tool ? presentToolOutput(t, tool) || message.content : message.content;
  const hasExtraOutput = Boolean(tool?.output && tool.output.includes("\n"));
  const showOutputBlock = Boolean(outputText) && (!hasDiffLines || failed || hasExtraOutput);
  const errorText = tool?.error ? presentToolError(t, tool) : undefined;
  const strategyLabel = diff?.matchStrategy && diff.matchStrategy !== "exact"
    ? t(matchStrategyKeys[diff.matchStrategy])
    : undefined;
  const profileLabel = subagent
    ? t(subagent.profile === "general" ? "tools:subagent.general" : "tools:subagent.explore")
    : undefined;
  const statusText = tool
    ? (subagent ? presentSubagentHeaderStatus(t, subagent, tool.status, running) : presentStatus(t, tool.status))
    : undefined;
  return (
    <details className="tool-details group/tool min-w-0 text-xs">
      <summary className="tool-summary flex min-h-6 cursor-pointer list-none items-center gap-1.5 rounded-sm py-0.5 text-muted-foreground transition-colors duration-100 ease-out outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/45 [&::-webkit-details-marker]:hidden">
        <TraceLine className="w-full" status={failed ? "error" : running ? "running" : tool?.status === "queued" ? "pending" : undefined}>
          <TraceIcon className="size-3.5">
            <AnimatedIconSwap
              activeKey={failed ? "error" : awaitingApproval ? "approval" : "tool"}
              items={[
                { key: "tool", node: <AnimatedToolIcon kind={iconKey} active={running} /> },
                { key: "approval", node: <TraceSummaryIcon variant="approval" /> },
                { key: "error", node: <TraceSummaryIcon variant="error" /> },
              ]}
            />
          </TraceIcon>
          {profileLabel && (
            <Badge variant="secondary" className="shrink-0 px-1.5 py-0 text-[0.625rem] font-medium">
              {profileLabel}
            </Badge>
          )}
          <TraceTitle className="flex-1" title={label}>{label}</TraceTitle>
          {diff && (diff.added > 0 || diff.removed > 0) && (
            <span className="inline-flex shrink-0 items-center gap-1 font-mono text-[0.6875rem] tabular-nums" aria-label={`+${diff.added} -${diff.removed}`}>
              {diff.added > 0 && <span className="text-status-success">+{diff.added}</span>}
              {diff.removed > 0 && <span className="text-status-danger">-{diff.removed}</span>}
            </span>
          )}
          {statusText && <TraceDescription className="text-xs tabular-nums">{statusText}</TraceDescription>}
        </TraceLine>
        <ChevronRight className="size-3.5 shrink-0 stroke-[1.75] text-muted-foreground/60 transition-transform duration-150 ease-out group-open/tool:rotate-90 rtl:-scale-x-100" aria-hidden="true" />
      </summary>
      <div className="my-1 ms-[calc(var(--spacing-icon)/2-0.5px)] min-w-0 space-y-1.5 border-s border-border/70 py-1 pe-1 ps-3.5">
        {tool && (
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge variant="secondary" className="font-mono text-[0.6875rem] font-normal tabular-nums">{tool.name}{tool.exitCode !== undefined ? ` · ${t("tools:exit", { code: tool.exitCode })}` : ""}</Badge>
            {diff?.edits && diff.edits > 1 && (
              <Badge variant="outline" className="text-[0.6875rem] font-normal tabular-nums">
                {t("tools:diff.edits", { count: diff.edits })}
              </Badge>
            )}
            {strategyLabel && (
              <Badge variant="outline" className="text-[0.6875rem] font-normal text-muted-foreground">
                {strategyLabel}
              </Badge>
            )}
            {subagent && (
              <>
                <Badge variant="outline" className="text-[0.6875rem] font-normal tabular-nums">
                  {t("tools:subagent.tools", { count: subagent.toolCalls })}
                </Badge>
                {subagent.modelCalls > 0 && (
                  <Badge variant="outline" className="text-[0.6875rem] font-normal tabular-nums">
                    {t("tools:subagent.turns", { count: subagent.modelCalls })}
                  </Badge>
                )}
                {subagent.filesChanged !== undefined && subagent.filesChanged > 0 && (
                  <Badge variant="outline" className="text-[0.6875rem] font-normal tabular-nums">
                    {t("tools:subagent.files", { count: subagent.filesChanged })}
                  </Badge>
                )}
                {subagent.durationMs !== undefined && (
                  <Badge variant="outline" className="font-mono text-[0.6875rem] font-normal tabular-nums">
                    {formatSubagentDuration(subagent.durationMs)}
                  </Badge>
                )}
                {subagent.totalTokens !== undefined && subagent.totalTokens > 0 && (
                  <Badge variant="outline" className="font-mono text-[0.6875rem] font-normal tabular-nums">
                    {t("tools:subagent.tokens", { value: formatSubagentTokens(subagent.totalTokens) })}
                  </Badge>
                )}
                {subagent.status === "limited" && (
                  <Badge variant="outline" className="inline-flex items-center gap-1 border-status-warning-border bg-status-warning-bg text-[0.6875rem] font-normal text-status-warning">
                    <AlertTriangle className="size-3 shrink-0" aria-hidden="true" />
                    {t("tools:subagent.limited")}
                  </Badge>
                )}
              </>
            )}
            {(tool.cwd || tool.path) && <span className="min-w-0 font-mono text-[0.6875rem] break-all text-muted-foreground">{[tool.cwd, tool.path].filter(Boolean).join(" · ")}</span>}
            {(tool.name === "edit_file" || tool.name === "create_file") && tool.path && sharedWorkspace && (
              <button
                type="button"
                title={tool.path}
                onClick={() => {
                  sharedWorkspace.setBrowserSheetOpen(false);
                  sharedWorkspace.setDiffSelectedPath(tool.path ?? null);
                  sharedWorkspace.setDiffSheetOpen(true);
                }}
                className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-border/80 bg-background px-2 py-0.5 text-[0.6875rem] font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <FileCode2 className="size-3 text-muted-foreground" aria-hidden="true" />
                {t("tools:diff.open")}
              </button>
            )}
            {isScheduleCommand(tool) && tool.status === "succeeded" && inRouter && (
              <Link
                to="/schedules"
                className="inline-flex items-center gap-1 rounded-md border border-border/80 bg-background px-2 py-0.5 text-[0.6875rem] font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <CalendarClock className="size-3 text-muted-foreground" aria-hidden="true" />
                {t("workspace:schedulesOpenModule")}
              </Link>
            )}
            {tool.name === "run_command" && isInteractiveBrowserCommand(tool.command) && sharedWorkspace && (
              <button
                type="button"
                onClick={() => {
                  sharedWorkspace.setDiffSheetOpen(false);
                  sharedWorkspace.setBrowserSheetOpen(true);
                }}
                className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-border/80 bg-background px-2 py-0.5 text-[0.6875rem] font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <Globe className="size-3 text-muted-foreground" aria-hidden="true" />
                {t("sessions:browser.title")}
              </button>
            )}
          </div>
        )}
        {tool?.command && (
          <CodeBlock size="sm">
            <CodeBlockContent wrap className="max-h-32 overscroll-contain">{tool.command}</CodeBlockContent>
          </CodeBlock>
        )}
        {hasDiffLines && diff && (
          <div role="region" aria-label={t("tools:diff.label")} className="max-h-64 overflow-auto overscroll-contain rounded-md border border-border/70 bg-muted/25 py-1 font-mono text-[0.75rem] leading-5">
            {diff.lines.map((line, index) => (
              <div
                key={`${message.id}-diff-${index}`}
                className={
                  line.kind === "add"
                    ? "flex whitespace-pre-wrap break-all bg-emerald-500/12 px-2.5 text-emerald-900 dark:bg-emerald-500/15 dark:text-emerald-200"
                    : line.kind === "remove"
                      ? "flex whitespace-pre-wrap break-all bg-rose-500/12 px-2.5 text-rose-900 dark:bg-rose-500/15 dark:text-rose-200"
                      : "flex whitespace-pre-wrap break-all px-2.5 text-muted-foreground"
                }
              >
                <span className="me-2 inline-block w-3 shrink-0 select-none opacity-75" aria-hidden="true">
                  {line.kind === "add" ? "+" : line.kind === "remove" ? "-" : " "}
                </span>
                <span className="min-w-0 flex-1">{line.text || " "}</span>
              </div>
            ))}
          </div>
        )}
        {diff?.truncated && <p className="text-muted-foreground">{t("tools:diff.truncated")}</p>}
        {showOutputBlock && (
          <CodeBlock size="sm" variant={failed ? "destructive" : "default"}>
            <CodeBlockContent wrap className="max-h-64 overscroll-contain">{outputText}</CodeBlockContent>
          </CodeBlock>
        )}
        {errorText && (
          <CodeBlock size="sm" variant="destructive">
            <CodeBlockContent wrap className="max-h-48 overscroll-contain">{errorText}</CodeBlockContent>
          </CodeBlock>
        )}
        {(tool?.truncated || tool?.outputIncomplete || Boolean(tool?.omittedLines)) && <p className="text-muted-foreground">{tool?.omittedLines ? t("tools:omitted", { count: tool.omittedLines }) : t("tools:incomplete")}</p>}
        {message.note && <p className="text-muted-foreground">{presentNote(t, message)}</p>}
      </div>
    </details>
  );
}
