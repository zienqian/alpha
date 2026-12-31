import { useTranslation } from "@/i18n/react";
import { useState, type ReactNode } from "react";
import type { ModelActivity } from "@/features/sessions/api";
import { Brain, type LucideIcon } from "lucide-react";
import {
  Trace, TraceCollapsible, TraceCollapsibleContent, TraceCollapsibleTrigger,
  TraceDescription, TraceIcon, TraceLine, TraceTitle, type TraceStatus,
} from "@/components/ui/trace";

// https://ui.shadcn.com/docs/ai-elements/radix/chain-of-thought
export function ChainOfThought({
  label,
  tooltip,
  description,
  meta,
  headerAccessory,
  afterHeader,
  trailing,
  divider = false,
  running = false,
  defaultOpen = false,
  status,
  icon: Icon,
  indicator,
  children,
}: {
  label: string;
  tooltip?: string;
  description?: string;
  meta?: ReactNode;
  headerAccessory?: ReactNode;
  afterHeader?: ReactNode;
  trailing?: ReactNode;
  divider?: boolean;
  running?: boolean;
  defaultOpen?: boolean;
  status?: TraceStatus;
  icon?: LucideIcon;
  indicator?: ReactNode;
  children?: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const leading = indicator !== undefined ? indicator : Icon ? <TraceIcon><Icon /></TraceIcon> : null;
  const line = (
    <TraceLine status={status ?? (running ? "running" : undefined)} className={divider || headerAccessory ? "text-inherit" : undefined}>
      {leading}
      <TraceTitle className="min-w-0 truncate font-normal" title={tooltip ?? label}>{label}</TraceTitle>
      {meta}
      {description && (
        <>
          <span aria-hidden="true" className="shrink-0 text-muted-foreground/45">·</span>
          <TraceDescription className="min-w-0 shrink truncate" title={description}>{description}</TraceDescription>
        </>
      )}
    </TraceLine>
  );
  return (
    <Trace data-surface="inline">
      {children ? (
        <TraceCollapsible open={open} onOpenChange={setOpen}>
          <TraceCollapsibleTrigger divider={divider} accessory={headerAccessory} trailing={trailing}>{line}</TraceCollapsibleTrigger>
          <TraceCollapsibleContent><Trace>{children}</Trace></TraceCollapsibleContent>
        </TraceCollapsible>
      ) : (
        <div role="status" aria-live="polite" className="flex min-h-6 items-center py-0.5">{line}</div>
      )}
      {afterHeader}
    </Trace>
  );
}

export function ReplyProgress({ hasContent = false, phase, connected = true, activity }: {
  hasContent?: boolean;
  phase?: string;
  connected?: boolean;
  activity?: ModelActivity;
}) {
  const { t } = useTranslation();
  const retry = activity?.retry;
  const retryLabel = retry
    ? retry.errorCode === "TOOL_CALL_TRUNCATED"
      ? t("sessions:retryingToolTruncated", { attempt: retry.attempt, max: retry.maxAttempts })
      : retry.errorCode === "OUTPUT_TRUNCATED"
        ? t("sessions:retryingOutputTruncated", { attempt: retry.attempt, max: retry.maxAttempts })
        : (retry.status !== undefined || retry.errorCode)
          ? t("sessions:retryingModel", { attempt: retry.attempt, max: retry.maxAttempts, detail: retry.status !== undefined ? `HTTP ${retry.status}` : retry.errorCode })
          : t("sessions:retryingModelSimple", { attempt: retry.attempt, max: retry.maxAttempts })
    : undefined;

  if (!connected) {
    return <ChainOfThought label={t("sessions:awaitConnection")} running={false} indicator={null} />;
  }
  if (phase === "stopping") {
    return <ChainOfThought label={t("sessions:stoppingShort")} running={false} indicator={null} />;
  }
  if (phase === "saving") {
    return <ChainOfThought label={t("sessions:saving")} running={false} indicator={null} />;
  }
  if (retryLabel) {
    return <ChainOfThought label={retryLabel} running indicator={null} />;
  }
  if (hasContent) {
    return null;
  }

  return (
    <ChainOfThought
      label={t("sessions:thinking")}
      running
      indicator={(
        <TraceIcon className="size-3.5 text-muted-foreground/75">
          <Brain className="size-3.5 stroke-[1.75]" aria-hidden="true" />
        </TraceIcon>
      )}
    />
  );
}
