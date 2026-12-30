import { useId, useState } from "react";
import { CheckCircle2, ChevronDown, Circle, CircleDot, CircleSlash, LoaderCircle } from "lucide-react";
import { AnimatedIconSwap, AnimatedToolIcon } from "@/components/ui/animated-tool-icon";
import { cn } from "@/lib/utils";
import type { PlanItem, SessionPlan } from "./api";
import type { SessionMessage } from "./types";
import { useTranslation } from "@/i18n/react";

function isPlanMutationToolMessage(message: SessionMessage): boolean {
  if (message.role !== "tool" || !message.tool) return false;
  if (message.tool.name === "update_plan") return true;
  if (message.tool.name === "run_command" && typeof message.tool.command === "string") {
    return /^alphacode\s+plan\s+(set|update|clear)\b/.test(message.tool.command.trim());
  }
  return false;
}

/**
 * Returns whether the session-level task plan should be displayed at the bottom
 * of the current conversation flow.
 * Active plans (with pending or in_progress steps) continue across turns; a
 * finished plan from an earlier turn is hidden once a newer user turn exists
 * without creating or updating a plan.
 */
export function shouldDisplaySessionPlan(
  plan: SessionPlan | undefined,
  messages: readonly SessionMessage[],
): boolean {
  if (!plan || plan.items.length === 0) return false;
  const summary = summarizeSessionPlan(plan.items);
  if (summary.hasActiveSteps) return true;
  let lastUserIndex = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "user") {
      lastUserIndex = i;
      break;
    }
  }
  if (lastUserIndex <= 0) return true;
  let hasPlanBeforeLastUser = false;
  let hasPlanInLastTurn = false;
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    if (!message || !isPlanMutationToolMessage(message)) continue;
    if (i < lastUserIndex) hasPlanBeforeLastUser = true;
    else if (i > lastUserIndex) hasPlanInLastTurn = true;
  }
  return !(hasPlanBeforeLastUser && !hasPlanInLastTurn);
}

export function summarizeSessionPlan(items: readonly PlanItem[]) {
  let completed = 0;
  let inProgress = 0;
  let pending = 0;
  let cancelled = 0;
  let activeItem: PlanItem | undefined;
  for (const item of items) {
    if (item.status === "completed") completed++;
    else if (item.status === "in_progress") {
      inProgress++;
      if (!activeItem) activeItem = item;
    } else if (item.status === "cancelled") cancelled++;
    else pending++;
  }
  const activeTotal = items.length - cancelled;
  const total = activeTotal > 0 ? activeTotal : items.length;
  const hasActiveSteps = inProgress > 0 || pending > 0;
  const allCompleted = items.length > 0 && !hasActiveSteps && completed > 0;
  const percent = total > 0 ? Math.min(100, Math.round((completed / total) * 100)) : 0;
  return { completed, total, inProgress, pending, cancelled, activeItem, hasActiveSteps, allCompleted, percent };
}

export function SessionPlanBar({ plan, busy = false }: {
  plan: SessionPlan | undefined;
  busy?: boolean;
}) {
  const { t } = useTranslation();
  const listId = useId();
  const [userExpanded, setUserExpanded] = useState<boolean | undefined>(undefined);

  const items = plan?.items ?? [];
  const summary = summarizeSessionPlan(items);
  const announcement = items.length === 0
    ? ""
    : busy && summary.activeItem
      ? t("sessions:taskPlan.announcementActive", { completed: summary.completed, total: summary.total, step: summary.activeItem.step })
      : t("sessions:taskPlan.announcement", { completed: summary.completed, total: summary.total });

  if (items.length === 0) {
    return <p role="status" className="sr-only">{announcement}</p>;
  }

  const expanded = userExpanded ?? (busy && summary.hasActiveSteps);
  const headerPreview = summary.activeItem
    ? busy
      ? summary.activeItem.step
      : t("sessions:taskPlan.pausedPreview", { step: summary.activeItem.step })
    : summary.allCompleted
      ? t("sessions:taskPlan.allCompleted")
      : undefined;

  return (
    <section
      aria-label={t("sessions:taskPlan.regionLabel")}
      data-slot="session-plan"
      className="overflow-hidden rounded-lg border border-border bg-surface-sunken dark:bg-card"
    >
      <p role="status" className="sr-only">{announcement}</p>
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={listId}
        title={t(expanded ? "sessions:taskPlan.collapse" : "sessions:taskPlan.expand")}
        onClick={() => setUserExpanded(!expanded)}
        className="flex min-h-9 w-full items-center gap-2 px-3 py-2 text-start text-[0.8125rem] leading-[1.4] outline-none transition-colors duration-100 hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-inset"
      >
        <span className="flex shrink-0 items-center gap-1.5 font-medium text-foreground">
          <AnimatedIconSwap
            activeKey={summary.allCompleted ? "completed" : "active"}
            items={[
              { key: "completed", node: <CheckCircle2 className="size-3.5 text-status-success" /> },
              { key: "active", node: <AnimatedToolIcon kind="plan" active={busy && summary.hasActiveSteps} className="size-3.5 text-muted-foreground" /> },
            ]}
          />
          <span>{t("sessions:taskPlan.title")}</span>
        </span>
        <span
          className={cn(
            "shrink-0 font-mono text-xs tabular-nums",
            summary.allCompleted ? "text-status-success" : "text-muted-foreground",
          )}
        >
          {t("sessions:taskPlan.progress", { completed: summary.completed, total: summary.total })}
        </span>
        {headerPreview && (
          <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground" title={headerPreview}>
            {headerPreview}
          </span>
        )}
        {!headerPreview && <span className="flex-1" />}
        <ChevronDown
          className={cn(
            "size-3.5 shrink-0 text-muted-foreground motion-safe:transition-transform duration-150 ease-out",
            expanded && "rotate-180",
          )}
          aria-hidden="true"
        />
      </button>
      <div
        role="progressbar"
        aria-label={t("sessions:taskPlan.progressLabel", { completed: summary.completed, total: summary.total })}
        aria-valuemin={0}
        aria-valuemax={summary.total}
        aria-valuenow={summary.completed}
        className="h-[2px] w-full bg-separator"
      >
        <div
          className={cn(
            "h-full motion-safe:transition-[width] duration-200 ease-out",
            summary.allCompleted ? "bg-status-success" : "bg-primary",
          )}
          style={{ width: `${summary.percent}%` }}
        />
      </div>
      {expanded && (
        <div id={listId} className="max-h-56 overflow-y-auto overscroll-contain px-3 py-2">
          {plan?.explanation && (
            <p className="mb-1.5 text-xs leading-[1.5] text-muted-foreground">{plan.explanation}</p>
          )}
          <ol className="space-y-0.5">
            {items.map(item => {
              const isRunningStep = item.status === "in_progress" && busy;
              const isPausedStep = item.status === "in_progress" && !busy;
              const statusLabel = isPausedStep
                ? t("sessions:taskPlan.status.paused")
                : t(`sessions:taskPlan.status.${item.status}`);
              return (
                <li
                  key={item.id}
                  className={cn(
                    "flex min-w-0 items-start gap-2 rounded-md px-1.5 py-1 text-[0.8125rem] leading-[1.45]",
                    isRunningStep && "bg-muted/60 font-medium text-foreground",
                    isPausedStep && "text-foreground/90",
                    item.status === "completed" && "text-muted-foreground",
                    item.status === "cancelled" && "text-muted-foreground/80",
                    item.status === "pending" && "text-foreground/90",
                  )}
                >
                  <span className="mt-[0.1875rem] flex shrink-0 items-center" aria-hidden="true">
                    <AnimatedIconSwap
                      activeKey={
                        item.status === "in_progress"
                          ? busy ? "in_progress_busy" : "in_progress_idle"
                          : item.status
                      }
                      items={[
                        { key: "completed", node: <CheckCircle2 className="size-3.5 text-status-success" /> },
                        { key: "in_progress_busy", node: <LoaderCircle className="size-3.5 text-primary motion-safe:animate-spin" /> },
                        { key: "in_progress_idle", node: <CircleDot className="size-3.5 text-muted-foreground" /> },
                        { key: "cancelled", node: <CircleSlash className="size-3.5 text-muted-foreground/70" /> },
                        { key: "pending", node: <Circle className="size-3.5 text-muted-foreground/70" /> },
                      ]}
                    />
                  </span>
                  <span className="sr-only">{statusLabel}: </span>
                  <span
                    className={cn(
                      "min-w-0 flex-1 wrap-break-word motion-reduce:shimmer-none",
                      isRunningStep && "shimmer",
                      (item.status === "completed" || item.status === "cancelled") && "line-through decoration-muted-foreground/50",
                    )}
                  >
                    {item.step}
                  </span>
                  {(isRunningStep || isPausedStep || item.status === "cancelled") && (
                    <span className="shrink-0 text-xs font-normal text-muted-foreground">
                      {statusLabel}
                    </span>
                  )}
                </li>
              );
            })}
          </ol>
        </div>
      )}
    </section>
  );
}
