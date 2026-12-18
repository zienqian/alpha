import { memo } from "react";
import { useTranslation } from "../../i18n/react";
import type { Translate } from "../../i18n/instance";
import { presentStatus, presentToolDescription, presentToolOutput, presentToolError } from "../../i18n/presentation";
import { bold, fg, StyledText } from "@opentui/core";
import type { ToolEditMatchStrategy, ToolRecord } from "@alpha/alphacode-app-server/contracts";
import { colors } from "../theme";
import { formatDuration } from "../duration";

const matchStrategyKeys: Readonly<Record<Exclude<ToolEditMatchStrategy, "exact">, "tools:diff.strategy.crlf" | "tools:diff.strategy.line-trimmed" | "tools:diff.strategy.indent-flexible" | "tools:diff.strategy.mixed">> = {
  crlf: "tools:diff.strategy.crlf",
  "line-trimmed": "tools:diff.strategy.line-trimmed",
  "indent-flexible": "tools:diff.strategy.indent-flexible",
  mixed: "tools:diff.strategy.mixed",
};

export function toolVerb(t: Translate, tool: ToolRecord): string {
  switch (tool.status) {
    case "queued": return presentStatus(t, tool.status);
    case "running": return presentStatus(t, tool.status);
    case "awaiting_approval": return presentStatus(t, tool.status);
    case "failed": return tool.exitCode !== undefined ? t("tools:failedExit", { code: tool.exitCode }) : presentStatus(t, tool.status);
    case "denied": return presentStatus(t, tool.status);
    case "not_executed": return presentStatus(t, tool.status);
    case "outcome_unknown": return presentStatus(t, tool.status);
    case "succeeded": {
      const verbs = { run_command: "tools:verb.run_command", task_output: "tools:verb.task_output", task_stop: "tools:verb.task_stop", read_file: "tools:verb.read_file", edit_file: "tools:verb.edit_file", create_file: "tools:verb.create_file", search: "tools:verb.search", list_files: "tools:verb.list_files", update_plan: "tools:verb.update_plan", delegate_task: "tools:verb.delegate_task" } as const;
      return t(Object.hasOwn(verbs, tool.name) ? verbs[tool.name as keyof typeof verbs] : "tools:verb.other");
    }
  }
}

export const ToolRecordView = memo(function ToolRecordView(props: { tool: ToolRecord; compact?: boolean }) {
  const { t } = useTranslation();
  const diff = props.tool.diff;
  const subagent = props.tool.subagent;
  const duration = subagent?.durationMs !== undefined
    ? formatDuration(subagent.durationMs)
    : props.tool.startedAt !== undefined && props.tool.finishedAt !== undefined
      ? formatDuration(props.tool.finishedAt - props.tool.startedAt) : undefined;
  const diffSummary = diff
    ? [
      diff.edits && diff.edits > 1 ? t("tools:diff.edits", { count: diff.edits }) : undefined,
      `+${diff.added} -${diff.removed}`,
    ].filter(Boolean).join(" · ")
    : undefined;
  const strategyLabel = diff?.matchStrategy && diff.matchStrategy !== "exact"
    ? t(matchStrategyKeys[diff.matchStrategy])
    : undefined;
  const profileLabel = subagent
    ? t(subagent.profile === "general" ? "tools:subagent.general" : "tools:subagent.explore")
    : undefined;
  const formatTokens = (count: number) => count >= 1_000_000 ? `${Number((count / 1_000_000).toFixed(2))}M`
    : count >= 1_000 ? `${Number((count / 1_000).toFixed(1))}K` : String(count);
  const subagentLive = subagent && props.tool.status === "running"
    ? [subagent.currentTool, subagent.toolCalls > 0 ? t("tools:subagent.tools", { count: subagent.toolCalls }) : undefined].filter(Boolean).join(" · ")
    : undefined;
  const headerChunks = [
    bold(toolVerb(t, props.tool)),
    ...(profileLabel ? [fg(colors.muted)(` [${profileLabel}]`)] : []),
    fg(colors.accent)(` ${props.tool.target}`),
    ...(diffSummary ? [fg(colors.muted)(` (${diffSummary})`)] : []),
    ...(subagentLive ? [fg(colors.muted)(` · ${subagentLive}`)] : []),
    ...(props.compact && duration ? [fg(colors.muted)(` · ${duration}`)] : []),
  ];
  const header = new StyledText(headerChunks);
  const color = () => props.tool.status === "succeeded" ? colors.success : props.tool.status === "failed" ? colors.error
    : props.tool.status === "outcome_unknown" || props.tool.status === "awaiting_approval" || props.tool.status === "denied" ? colors.warning
    : props.tool.status === "running" ? colors.accent : colors.muted;
  const footer = () => [
    props.tool.exitCode !== undefined ? t("tools:exit", { code: props.tool.exitCode }) : undefined,
    subagent && subagent.toolCalls > 0 ? t("tools:subagent.tools", { count: subagent.toolCalls }) : undefined,
    subagent && subagent.modelCalls > 0 ? t("tools:subagent.turns", { count: subagent.modelCalls }) : undefined,
    subagent && subagent.filesChanged ? t("tools:subagent.files", { count: subagent.filesChanged }) : undefined,
    subagent && subagent.totalTokens ? t("tools:subagent.tokens", { value: formatTokens(subagent.totalTokens) }) : undefined,
    subagent && subagent.status === "limited" ? t("tools:subagent.limited") : undefined,
    strategyLabel,
    duration,
    props.tool.output && !diff && !subagent ? t("tools:preview") : undefined,
    props.tool.truncated || diff?.truncated ? t("tools:truncated") : undefined,
    props.tool.outputIncomplete ? t("tools:incomplete") : undefined,
  ].filter(Boolean).join(" · ");

  if (props.compact) {
    return (
      <box id={`tool-${props.tool.id}`} flexDirection="row" flexShrink={0} paddingLeft={1}>
        <text fg={color()} width={2} flexShrink={0}>•</text>
        <box flexDirection="column" flexGrow={1} minWidth={0}>
          <text content={header} height={1} truncate wrapMode="none" fg={colors.foreground} />
          {props.tool.error && (
            <text fg={colors.error} paddingLeft={2} maxHeight={1} truncate wrapMode="none">{presentToolError(t, props.tool)}</text>
          )}
        </box>
      </box>
    );
  }

  return (
    <box id={`tool-${props.tool.id}`} flexDirection="row" flexShrink={0} paddingLeft={1} marginBottom={1}>
      <text fg={color()} width={2} flexShrink={0}>•</text>
      <box flexDirection="column" flexGrow={1} minWidth={0}>
        <text content={header} height={1} truncate wrapMode="none" fg={colors.foreground} />
        <text fg={colors.muted} maxHeight={2} truncate>└ {presentToolDescription(t, props.tool)}</text>
        {props.tool.cwd && (
          <text fg={colors.muted} paddingLeft={2} height={1} truncate wrapMode="none">{t("tools:cwd", { path: props.tool.cwd })}</text>
        )}
        {props.tool.error && (
          <text fg={colors.error} paddingLeft={2} maxHeight={2} truncate>{presentToolError(t, props.tool)}</text>
        )}
        {diff && diff.lines.length > 0 && (
          <box flexDirection="column" paddingLeft={2} flexShrink={0}>
            {diff.lines.map((line, index) => (
              <text key={`${props.tool.id}-diff-${index}`} height={1} truncate wrapMode="none"
                fg={line.kind === "add" ? colors.success : line.kind === "remove" ? colors.error : colors.muted}>
                {line.kind === "add" ? "+" : line.kind === "remove" ? "-" : " "} {line.text}
              </text>
            ))}
          </box>
        )}
        {props.tool.output && (!diff || props.tool.status === "failed") && (
          <text fg={props.tool.status === "failed" ? colors.error : colors.muted} paddingLeft={2} maxHeight={8} truncate>{presentToolOutput(t, props.tool)}</text>
        )}
        {footer() && <text fg={colors.muted} paddingLeft={2} height={1} truncate wrapMode="none">{footer()}</text>}
      </box>
    </box>
  );
});
