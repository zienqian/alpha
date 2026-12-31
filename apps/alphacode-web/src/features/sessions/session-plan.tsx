import { useId, useState } from "react";
import { CheckCircle2, Circle, CircleSlash, LoaderCircle, Pause } from "lucide-react";
import { AnimatedIconSwap } from "@/components/ui/animated-tool-icon";
import { cn } from "@/lib/utils";
import type { PlanItem, SessionPlan } from "./api";
import type { SessionMessage } from "./types";
import { useTranslation } from "@/i18n/react";

const RING_RADIUS = 5.5;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

function isPlanMutationToolMessage(message: SessionMessage): boolean {
  if (message.role !== "tool" || !message.tool) return false;
  if (message.tool.name === "update_plan") return true;
  if (message.tool.name === "run_command" && typeof message.tool.command === "string") {
    return /^alphacode\s+plan\s+(set|update|clear)\b/.test(message.tool.command.trim());
  }
  return false;
}

/**
 * Returns whether the session-level task plan should be displayed in the
 * current conversation flow.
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

function PlanProgressRing({
  completed,
  total,
  allCompleted,
}: {
  completed: number;
  total: number;
  allCompleted: boolean;
}) {
  const ratio = total > 0 ? Math.max(0, Math.min(1, completed / total)) : 0;
  const dashOffset = RING_CIRCUMFERENCE * (1 - ratio);

  return (
    <svg
      viewBox="0 0 16 16"
      aria-hidden="true"
      data-slot="session-plan-ring"
      className="size-3.5 shrink-0"
    >
      <circle
        cx="8"
        cy="8"
        r={RING_RADIUS}
        fill="none"
        stroke="currentColor"
        strokeWidth="2.1"
        className="text-foreground/18 dark:text-foreground/22"
      />
      {ratio > 0 && (
        <circle
          cx="8"
          cy="8"
          r={RING_RADIUS}
          fill="none"
          stroke="currentColor"
          strokeWidth="2.1"
          strokeDasharray={RING_CIRCUMFERENCE}
          strokeDashoffset={dashOffset}
          strokeLinecap="round"
          transform="rotate(-90 8 8)"
          className={cn(
            "motion-safe:transition-[stroke-dashoffset] duration-200 ease-out",
            allCompleted ? "text-status-success" : "text-foreground/85",
          )}
        />
      )}
    </svg>
  );
}

export function SessionPlanTrigger({
  plan,
  busy = false,
  expanded,
  controlsId,
  onToggle,
  className,
}: {
  plan: SessionPlan;
  busy?: boolean;
  expanded: boolean;
  controlsId: string;
  onToggle: () => void;
  className?: string;
}) {
  const { t } = useTranslation();
  const summary = summarizeSessionPlan(plan.items);
  const announcement = busy && summary.activeItem
    ? t("sessions:taskPlan.announcementActive", { completed: summary.completed, total: summary.total, step: summary.activeItem.step })
    : t("sessions:taskPlan.announcement", { completed: summary.completed, total: summary.total });

  return (
    <span
      data-slot="session-plan"
      aria-label={t("sessions:taskPlan.regionLabel")}
      className="inline-flex max-w-full shrink-0 items-center"
    >
      <p role="status" className="sr-only">{announcement}</p>
      <span
        role="progressbar"
        aria-label={t("sessions:taskPlan.progressLabel", { completed: summary.completed, total: summary.total })}
        aria-valuemin={0}
        aria-valuemax={summary.total}
        aria-valuenow={summary.completed}
        className="sr-only"
      />
      <button
        type="button"
        data-slot="session-plan-trigger"
        aria-expanded={expanded}
        aria-controls={controlsId}
        title={t(expanded ? "sessions:taskPlan.collapse" : "sessions:taskPlan.expand")}
        onClick={onToggle}
        className={cn(
          "inline-flex h-7 max-w-full shrink-0 cursor-pointer items-center gap-1.5 rounded-lg bg-accent/85 px-2.5 text-[0.8125rem] leading-none font-medium text-foreground/90 tabular-nums transition-colors duration-150 ease-out outline-none hover:bg-border/65 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 dark:bg-muted/85 dark:hover:bg-accent",
          expanded && "bg-border/55 text-foreground dark:bg-accent",
          className,
        )}
      >
        <PlanProgressRing completed={summary.completed} total={summary.total} allCompleted={summary.allCompleted} />
        <span className="truncate">
          {t("sessions:taskPlan.stepsProgress", {
            count: summary.total,
            completed: summary.completed,
            total: summary.total,
          })}
        </span>
      </button>
    </span>
  );
}

export function SessionPlanCard({
  plan,
  busy = false,
  id,
  className,
}: {
  plan: SessionPlan;
  busy?: boolean;
  id: string;
  className?: string;
}) {
  const { t } = useTranslation();

  return (
    <div
      id={id}
      data-slot="session-plan-card"
      className={cn(
        "overflow-hidden rounded-lg border border-border bg-background dark:bg-card",
        className,
      )}
    >
      <div className="max-h-60 overflow-y-auto overscroll-contain px-3.5 py-2.5">
        {plan.explanation && (
          <p className="mb-2 text-xs leading-[1.5] text-muted-foreground">{plan.explanation}</p>
        )}
        <ol className="space-y-1.5">
          {plan.items.map(item => {
            const isRunningStep = item.status === "in_progress" && busy;
            const isPausedStep = item.status === "in_progress" && !busy;
            const stepState = isRunningStep
              ? "running"
              : isPausedStep
                ? "paused"
                : item.status;
            const statusLabel = isPausedStep
              ? t("sessions:taskPlan.status.paused")
              : t(`sessions:taskPlan.status.${item.status}`);
            return (
              <li
                key={item.id}
                data-step-status={stepState}
                className={cn(
                  "flex min-w-0 items-start gap-2.5 py-0.5 text-[0.8125rem] leading-[1.45]",
                  (isRunningStep || isPausedStep) && "font-medium text-foreground",
                  item.status === "completed" && "text-muted-foreground",
                  item.status === "cancelled" && "text-muted-foreground/70",
                  item.status === "pending" && "text-foreground/85",
                )}
              >
                <span
                  className="mt-[0.1875rem] flex shrink-0 items-center"
                  aria-hidden="true"
                  title={statusLabel}
                >
                  <AnimatedIconSwap
                    activeKey={
                      item.status === "in_progress"
                        ? busy ? "in_progress_busy" : "in_progress_idle"
                        : item.status
                    }
                    items={[
                      { key: "completed", node: <CheckCircle2 className="size-3.5 stroke-[1.75] text-muted-foreground/85" /> },
                      { key: "in_progress_busy", node: <LoaderCircle className="size-3.5 stroke-[1.75] text-foreground motion-safe:animate-spin" /> },
                      { key: "in_progress_idle", node: <Pause className="size-3.5 stroke-[1.75] text-muted-foreground" /> },
                      { key: "cancelled", node: <CircleSlash className="size-3.5 stroke-[1.75] text-muted-foreground/55" /> },
                      { key: "pending", node: <Circle className="size-3.5 stroke-[1.75] text-muted-foreground/55" /> },
                    ]}
                  />
                </span>
                <span className="sr-only">{statusLabel}</span>
                <span
                  className={cn(
                    "min-w-0 flex-1 wrap-break-word motion-reduce:shimmer-none",
                    isRunningStep && "shimmer",
                    item.status === "cancelled" && "line-through decoration-muted-foreground/45",
                  )}
                >
                  {item.step}
                </span>
              </li>
            );
          })}
        </ol>
      </div>
    </div>
  );
}

export function SessionPlanBar({
  plan,
  busy = false,
  expanded: controlledExpanded,
  onExpandedChange,
}: {
  plan: SessionPlan | undefined;
  busy?: boolean;
  expanded?: boolean;
  onExpandedChange?: (expanded: boolean) => void;
}) {
  const { t } = useTranslation();
  const listId = useId();
  const [userExpanded, setUserExpanded] = useState<boolean | undefined>(undefined);

  const items = plan?.items ?? [];
  const summary = summarizeSessionPlan(items);

  if (!plan || items.length === 0) {
    return <p role="status" className="sr-only" />;
  }

  const expanded = controlledExpanded ?? userExpanded ?? (busy && summary.hasActiveSteps);
  const toggleExpanded = () => {
    const next = !expanded;
    if (onExpandedChange) onExpandedChange(next);
    else setUserExpanded(next);
  };

  return (
    <section
      aria-label={t("sessions:taskPlan.regionLabel")}
      className="flex min-w-0 flex-col gap-2"
    >
      <div className="flex items-center">
        <SessionPlanTrigger
          plan={plan}
          busy={busy}
          expanded={expanded}
          controlsId={listId}
          onToggle={toggleExpanded}
        />
      </div>
      {expanded && <SessionPlanCard id={listId} plan={plan} busy={busy} />}
    </section>
  );
}
