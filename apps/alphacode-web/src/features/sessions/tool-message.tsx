import { Link, useInRouterContext } from "react-router";
import { useTranslation } from "@/i18n/react";
import type { Translate } from "@/i18n/instance";
import { presentNote, presentStatus, presentToolDescription, presentToolOutput, presentToolError } from "@/i18n/presentation";
import { AlertTriangle, CalendarClock, ChevronRight, Globe } from "lucide-react";
import { ChainOfThought } from "@/components/ai-elements/chain-of-thought";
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

function activityStatus(t: Translate, messages: SessionMessage[]) {
  const statuses = messages.map((message) => message.tool?.status);
  const counts = [
    ["awaiting_approval", "tools:counts.awaiting_approval"], ["running", "tools:counts.running"], ["queued", "tools:counts.queued"],
    ["failed", "tools:counts.failed"], ["denied", "tools:counts.denied"], ["outcome_unknown", "tools:counts.outcome_unknown"], ["not_executed", "tools:counts.not_executed"],
  ] as const;
  const summaries = counts.flatMap(([status, label]) => {
    const count = statuses.filter((value) => value === status).length;
    return count ? [t(label, { count })] : [];
  });
  return summaries.join(" · ") || (statuses.every((status) => status === "succeeded") ? t("tools:status.succeeded") : t("tools:details"));
}

export function ToolActivity({ messages, active = false }: { messages: SessionMessage[]; active?: boolean }) {
  const { t } = useTranslation();
  const running = active && hasActiveTools(messages);
  const awaitingApproval = active && messages.some((message) => message.tool?.status === "awaiting_approval");
  const activeToolMessage = active
    ? ([...messages].reverse().find((message) => message.tool?.status === "running")
      ?? messages.find((message) => message.tool?.status === "queued"))
    : undefined;
  const failed = messages.some((message) => message.tool?.status === "failed" || message.tool?.status === "outcome_unknown");
  const allSucceeded = messages.length > 0 && messages.every((message) => message.tool?.status === "succeeded");
  const toolKinds = Array.from(new Set(messages.map((message) =>
    resolveToolIconKey(message.tool?.name, message.tool?.subagent, message.tool?.command),
  )));
  const activeToolKey = activeToolMessage
    ? resolveToolIconKey(activeToolMessage.tool?.name, activeToolMessage.tool?.subagent, activeToolMessage.tool?.command)
    : undefined;
  const indicatorKey = awaitingApproval
    ? "approval"
    : activeToolKey
      ? `tool:${activeToolKey}`
      : failed
        ? "error"
        : allSucceeded
          ? "completed"
          : "steps";
  const indicatorItems = [
    ...toolKinds.map((kind) => ({
      key: `tool:${kind}`,
      node: <AnimatedToolIcon kind={kind} active={!awaitingApproval && activeToolKey === kind} />,
    })),
    { key: "approval", node: <TraceSummaryIcon variant="approval" /> },
    { key: "completed", node: <TraceSummaryIcon variant="completed" /> },
    { key: "steps", node: <TraceSummaryIcon variant="steps" /> },
    { key: "error", node: <TraceSummaryIcon variant="error" /> },
  ];
  return (
    <ChainOfThought
      label={t("tools:steps", { count: messages.length })}
      description={activityStatus(t, messages)}
      running={running && !awaitingApproval}
      status={running && !awaitingApproval ? "running" : failed ? "error" : undefined}
      indicator={
        <TraceIcon>
          <AnimatedIconSwap activeKey={indicatorKey} items={indicatorItems} />
        </TraceIcon>
      }
    >
      <ul aria-label={t("tools:records")} className="space-y-1">
        {messages.map((message) => <li key={message.id}><ToolMessage message={message} active={active} /></li>)}
      </ul>
    </ChainOfThought>
  );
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
      <summary className="tool-summary flex min-h-8 cursor-pointer list-none items-center gap-1.5 rounded-lg py-0.5 text-muted-foreground transition-colors duration-100 ease-out outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/45 [&::-webkit-details-marker]:hidden">
        <TraceLine className="w-full" status={failed ? "error" : running ? "running" : tool?.status === "queued" ? "pending" : undefined}>
          <TraceIcon>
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
              {diff.added > 0 && <span className="text-emerald-700 dark:text-emerald-400">+{diff.added}</span>}
              {diff.removed > 0 && <span className="text-rose-700 dark:text-rose-400">-{diff.removed}</span>}
            </span>
          )}
          {statusText && <TraceDescription className="tabular-nums">{statusText}</TraceDescription>}
        </TraceLine>
        <ChevronRight className="size-icon shrink-0 transition-transform duration-150 ease-out group-open/tool:rotate-90 rtl:-scale-x-100" aria-hidden="true" />
      </summary>
      <div className="my-1.5 ms-2.5 min-w-0 space-y-2 border-s border-border py-1.5 pe-1 ps-4">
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
