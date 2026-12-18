import { useEffect, useState } from "react";
import { useTerminalDimensions } from "@opentui/react";
import type { ChatState } from "@alpha/alphacode-app-server/contracts";
import { colors } from "../theme";
import { formatDuration } from "../duration";
import { ShimmerText } from "./shimmer-text";
import { Spinner } from "./spinner";
import { useTranslation } from "../../i18n/react";
import type { Translate } from "../../i18n/instance";
import { presentToolDescription, presentNote } from "../../i18n/presentation";

export function composerActivity(t: Translate, state: ChatState, now = Date.now()): { text: string; animated: boolean; color: string } {
  if (state.closing) return { text: t("chat:activity.closing"), animated: true, color: colors.muted };
  if (state.connection === "reconnecting") return { text: t("chat:activity.reconnecting"), animated: true, color: colors.muted };
  if (state.phase === "stopping") return { text: t("chat:activity.stopping"), animated: true, color: colors.muted };
  if (state.approval) return { text: t("chat:activity.approval"), animated: false, color: colors.warning };
  if (!state.busy) return { text: state.lastRunStatus ? presentNote(t, { noteCode: state.lastRunStatus }) : t("chat:outcome.completed"), animated: false, color: state.error ? colors.error : colors.muted };
  if (state.contextUsage?.compaction?.status === 'start') return { text: t('chat:activity.compacting'), animated: true, color: colors.muted };
  if (state.phase === "running") {
    const tool = state.messages.findLast(message => message.tool?.status === "running")?.tool;
    return { text: tool ? presentToolDescription(t, tool) : t("chat:activity.working"), animated: true, color: colors.muted };
  }
  if (state.phase === "saving") return { text: t("chat:activity.saving"), animated: true, color: colors.muted };
  if (state.phase === "queued") return { text: t("chat:activity.queued"), animated: true, color: colors.muted };
  const model = state.modelActivity;
  if (model) {
    if (model.retry) {
      if (model.retry.errorCode === "TOOL_CALL_TRUNCATED") {
        return {
          text: t("chat:activity.retryingToolTruncated", { attempt: model.retry.attempt, max: model.retry.maxAttempts }),
          animated: true,
          color: colors.warning,
        };
      }
      if (model.retry.errorCode === "OUTPUT_TRUNCATED") {
        return {
          text: t("chat:activity.retryingOutputTruncated", { attempt: model.retry.attempt, max: model.retry.maxAttempts }),
          animated: true,
          color: colors.warning,
        };
      }
      const seconds = Math.max(0, Math.ceil((model.retry.nextAttemptAt - now) / 1000));
      const detail = model.retry.status !== undefined ? String(model.retry.status) : model.retry.errorCode;
      return {
        text: detail
          ? t("chat:activity.retryingDetail", { seconds, attempt: model.retry.attempt, max: model.retry.maxAttempts, detail })
          : t("chat:activity.retrying", { seconds, attempt: model.retry.attempt, max: model.retry.maxAttempts }),
        animated: true,
        color: colors.warning,
      };
    }
    const quiet = Math.max(0, Math.floor((now - model.updatedAt) / 1000));
    if (quiet >= 30) return { text: t("chat:activity.modelQuiet", { seconds: quiet }), animated: false, color: colors.muted };
    if (model.kind === "tool-input") {
      const label = ["create_file", "edit_file"].includes(model.toolName ?? "") ? t("chat:activity.generatingFile") : t("chat:activity.generatingTool");
      return { text: model.bytes ? t("chat:activity.generatedSize", { label, size: Math.round(model.bytes / 102.4) / 10 }) : label, animated: true, color: colors.muted };
    }
    if (model.kind === "waiting" || model.kind === "reasoning") return {
      text: model.kind === "waiting" ? t("chat:activity.waitingModel") : t("chat:activity.thinking"), animated: true, color: colors.muted,
    };
  }
  const turnStart = state.messages.findLastIndex(message => message.role === "user");
  const hasResults = state.messages.slice(turnStart + 1).some(message => message.tool?.finishedAt !== undefined);
  return { text: hasResults ? t("chat:activity.reviewing") : t("chat:activity.working"), animated: true, color: colors.muted };
}

export function ComposerStatus(props: { state: ChatState }) {
  const { t } = useTranslation();
  const dimensions = useTerminalDimensions();
  const activity = composerActivity(t, props.state);
  const busy = props.state.busy || props.state.closing;
  const runStartedAt = props.state.activeRunStartedAt;
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  useEffect(() => {
    if (!busy) return;
    const started = runStartedAt ?? performance.now();
    const tick = () => {
      const nextSeconds = Math.floor(Math.max(0, performance.now() - started) / 1000);
      setElapsedSeconds(prev => (prev === nextSeconds ? prev : nextSeconds));
    };
    tick();
    const timer = setInterval(tick, 250);
    return () => clearInterval(timer);
  }, [busy, runStartedAt]);
  if (!busy) return null;
  return (
      <box id="composer-status" flexDirection="row" flexShrink={0} height={1} gap={1} paddingX={1} marginBottom={1}>
        <Spinner active={activity.animated} color={activity.color} />
        <ShimmerText text={activity.text} animated={activity.animated} color={activity.color} />
        <text id="activity-elapsed" fg={colors.muted} flexShrink={0} height={1}>
          ({formatDuration(elapsedSeconds * 1000)}{props.state.busy && dimensions.width >= 48 ? t("chat:interrupt") : ""})
        </text>
      </box>
  );
}
