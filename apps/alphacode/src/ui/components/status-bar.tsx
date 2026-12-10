import { useTerminalDimensions } from "@opentui/react";
import type { ContextUsage, InteractionMode, PermissionMode, ReasoningEffort, SessionUsage } from "@alpha/alphacode-app-server/contracts";
import { formatWorkspacePath } from "../workspace-path";
import { computeContextMetrics, formatUsd } from "../context-format";
import { colors } from "../theme";
import { useTranslation } from "../../i18n/react";

export function StatusBar(props: {
  modelId: string;
  providerId?: string;
  workspaceRoot: string;
  sessionTitle: string;
  contextUsage?: ContextUsage;
  sessionUsage?: SessionUsage;
  gitBranch?: string;
  worktreeBranch?: string;
  permissionMode?: PermissionMode;
  interactionMode?: InteractionMode;
  reasoningEffort?: ReasoningEffort;
}) {
  const { t } = useTranslation();
  const dimensions = useTerminalDimensions();
  const workspace = formatWorkspacePath(props.workspaceRoot);
  const activeBranch = props.worktreeBranch ?? props.gitBranch;
  const workspaceLabel = activeBranch && dimensions.width >= 76
    ? props.worktreeBranch
      ? `${workspace} [wt:${props.worktreeBranch}]`
      : `${workspace} (${activeBranch})`
    : workspace;
  const context = computeContextMetrics(props.contextUsage);
  const isPlan = props.interactionMode === "plan";
  const showPlan = isPlan && dimensions.width >= 52;
  const showContext = Boolean(context) && dimensions.width >= 58;
  const showCost = props.sessionUsage?.costUsd !== undefined && props.sessionUsage.costUsd > 0 && dimensions.width >= 90;
  const showMode = props.permissionMode !== undefined && props.permissionMode !== "ask" && dimensions.width >= 72;
  const contextColor = context?.level === "critical" ? colors.error
    : context?.level === "warning" ? colors.warning : colors.muted;
  const modeColor = props.permissionMode === "full" ? colors.warning : colors.accent;
  const modeLabel = props.permissionMode === "full" ? t("permissions:full.short")
    : props.permissionMode === "auto" ? t("permissions:auto.short") : undefined;
  const baseModelLabel = props.providerId ? `${props.providerId}/${props.modelId}` : props.modelId;
  const modelLabel = props.reasoningEffort && props.reasoningEffort !== "off" && dimensions.width >= 68
    ? `${baseModelLabel} (${props.reasoningEffort})`
    : baseModelLabel;
  return (
    <box id="status-bar" flexDirection="row" flexShrink={0} paddingX={1} gap={1} height={1}>
      <text id="model-info" fg={colors.model} maxWidth={dimensions.width < 60 ? "25%" : "28%"} minWidth={0} flexShrink={1}
        height={1} truncate wrapMode="none">{modelLabel}</text>
      {showPlan && (
        <>
          <text fg={colors.muted} flexShrink={0}>·</text>
          <text id="plan-badge" fg={colors.accent} flexShrink={0} height={1} wrapMode="none">{t("chat:plan.badge")}</text>
        </>
      )}
      {showContext && context && (
        <>
          <text fg={colors.muted} flexShrink={0}>·</text>
          <text id="context-info" fg={contextColor} flexShrink={0} height={1} wrapMode="none">
            {t("chat:statusBar.contextLeft", { percent: context.leftPercent })}
          </text>
        </>
      )}
      {showCost && props.sessionUsage?.costUsd !== undefined && (
        <>
          <text fg={colors.muted} flexShrink={0}>·</text>
          <text id="cost-info" fg={colors.muted} flexShrink={0} height={1} wrapMode="none">
            {formatUsd(props.sessionUsage.costUsd)}
          </text>
        </>
      )}
      {showMode && modeLabel && (
        <>
          <text fg={colors.muted} flexShrink={0}>·</text>
          <text id="mode-badge" fg={modeColor} flexShrink={0} height={1} wrapMode="none">{modeLabel}</text>
        </>
      )}
      <text fg={colors.muted} flexShrink={0}>·</text>
      <text id="cwd-info" fg={colors.success} flexGrow={1} flexBasis={0} minWidth={0} maxWidth={Bun.stringWidth(workspaceLabel)}
        height={1} truncate wrapMode="none">{workspaceLabel}</text>
      <text fg={colors.muted} flexShrink={0}>·</text>
      <text id="session-title" fg={colors.muted} flexShrink={1} minWidth={0} maxWidth={dimensions.width < 60 ? "26%" : "24%"}
        height={1} truncate wrapMode="none">{props.sessionTitle.trim() || t("chat:newConversation")}</text>
    </box>
  );
}
