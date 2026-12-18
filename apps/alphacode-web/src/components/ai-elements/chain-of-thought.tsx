import { useTranslation } from "@/i18n/react";
import { useEffect, useState, type ReactNode } from "react";
import type { ModelActivity } from "@/features/sessions/api";
import type { LucideIcon } from "lucide-react";
import {
  AnimatedIconSwap,
  ReplyPhaseIcon,
  resolveToolIconKey,
  TraceSummaryIcon,
  type ReplyPhaseIconVariant,
} from "@/components/ui/animated-tool-icon";
import {
  Trace, TraceCollapsible, TraceCollapsibleContent, TraceCollapsibleTrigger,
  TraceDescription, TraceIcon, TraceLine, TraceTitle, type TraceStatus,
} from "@/components/ui/trace";

const replyPhaseVariants: readonly ReplyPhaseIconVariant[] = [
  "thinking",
  "generatingFile",
  "generatingTool",
  "replying",
  "waiting",
  "paused",
];

// https://ui.shadcn.com/docs/ai-elements/radix/chain-of-thought
export function ChainOfThought({ label, description, running = false, status, icon: Icon, indicator, children }: {
  label: string;
  description?: string;
  running?: boolean;
  status?: TraceStatus;
  icon?: LucideIcon;
  indicator?: ReactNode;
  children?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const leading = indicator ?? <TraceIcon>{Icon ? <Icon /> : <TraceSummaryIcon variant="steps" />}</TraceIcon>;
  const line = <TraceLine status={status ?? (running ? "running" : undefined)}>
    {leading}
    <TraceTitle className="shrink-0 font-medium">{label}</TraceTitle>
    {description && <TraceDescription className="min-w-0 shrink truncate" title={description}>{description}</TraceDescription>}
  </TraceLine>;
  return <Trace>
    {children ? <TraceCollapsible open={open} onOpenChange={setOpen}>
      <TraceCollapsibleTrigger>{line}</TraceCollapsibleTrigger>
      <TraceCollapsibleContent><Trace>{children}</Trace></TraceCollapsibleContent>
    </TraceCollapsible> : <div role="status" aria-live="polite" className="flex min-h-6 items-center py-0.5">{line}</div>}
  </Trace>;
}

export function ReplyProgress({ hasContent = false, phase, connected = true, activity }: {
  hasContent?: boolean;
  phase?: string;
  connected?: boolean;
  activity?: ModelActivity;
}) {
  const { t, i18n } = useTranslation();
  const [now, setNow] = useState(Date.now);
  const active = connected && phase !== "stopping" && phase !== "saving";
  const activityId = active ? activity?.id : undefined;
  useEffect(() => {
    if (!activityId) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [activityId]);
  const quietSeconds = activity ? Math.max(0, Math.floor((now - activity.updatedAt) / 1000)) : 0;
  const fileInput = activity?.kind === "tool-input" && ["create_file", "edit_file"].includes(activity.toolName ?? "");
  const label = !connected ? t("sessions:awaitConnection") : phase === "stopping" ? t("sessions:stoppingShort")
    : phase === "saving" ? t("sessions:saving") : activity?.kind === "tool-input"
      ? fileInput ? t("sessions:generatingFile") : t("sessions:generatingTool")
    : activity?.kind === "reasoning" ? t("sessions:thinking")
    : activity?.kind === "waiting" ? t("sessions:waitingModel") : hasContent ? t("sessions:replying") : t("sessions:thinking");
  const phaseKey: ReplyPhaseIconVariant = !active
    ? "paused"
    : activity?.kind === "tool-input"
      ? fileInput ? "generatingFile" : "generatingTool"
      : activity?.kind === "reasoning"
        ? "thinking"
        : activity?.kind === "waiting"
          ? "waiting"
          : hasContent ? "replying" : "thinking";
  const amount = activity?.kind === "tool-input" && activity.bytes > 0
    ? t("sessions:generatedSize", { size: new Intl.NumberFormat(i18n.language, { maximumFractionDigits: 1 }).format(activity.bytes / 1024) }) : undefined;
  const detail = active && activity ? [
    amount,
    t("sessions:elapsedSeconds", { seconds: Math.max(0, Math.floor((now - activity.startedAt) / 1000)) }),
  ].filter(Boolean).join(" · ") : undefined;
  const toolKind = activity?.kind === "tool-input" && activity.toolName
    ? resolveToolIconKey(activity.toolName)
    : undefined;
  const indicator = (
    <TraceIcon className="h-4 w-5">
      <AnimatedIconSwap
        activeKey={phaseKey}
        items={replyPhaseVariants.map((variant) => ({
          key: variant,
          node: <ReplyPhaseIcon variant={variant} toolKind={variant === "generatingTool" ? toolKind : undefined} active={active && phaseKey === variant} />,
        }))}
      />
    </TraceIcon>
  );
  return <div className="min-w-0">
    <ChainOfThought label={label} running={active} indicator={indicator} />
    {detail && <p className="mt-0.5 break-words text-xs leading-[1.4] text-muted-foreground tabular-nums" aria-live="off">{detail}</p>}
    {active && activity && quietSeconds >= 30 && <p className="mt-0.5 text-xs leading-[1.4] text-muted-foreground tabular-nums">
      {t("sessions:modelQuiet", { seconds: quietSeconds })}
    </p>}
  </div>;
}
