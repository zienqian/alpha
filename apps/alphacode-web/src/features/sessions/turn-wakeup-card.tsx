import { useEffect, useState } from "react";
import { ChevronDown, Clock, Pause, Play, Radio, RefreshCw, Repeat, Sparkles, Square, Terminal, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { useTranslation } from "@/i18n/react";
import {
  cancelSessionLoop,
  getBackgroundTaskOutput,
  pauseSessionLoop,
  resumeSessionLoop,
  stopBackgroundTask,
  type BackgroundTaskOutputSnapshot,
  type ChatMessageTrigger,
  type SessionBackgroundTaskView,
  type SessionLoopView,
} from "./api";

function formatElapsed(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

export function WakeupTriggerDivider({
  trigger,
  onInspectTask,
}: {
  trigger: ChatMessageTrigger;
  onInspectTask?: (taskId: string) => void;
}) {
  const { t } = useTranslation();
  const icon = trigger.kind === "loop"
    ? <Repeat className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
    : trigger.kind === "monitor"
      ? <Radio className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
      : trigger.kind === "subagent" || trigger.kind === "swarm"
        ? <Sparkles className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
        : <Terminal className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />;
  const firstTaskId = (trigger.kind === "background_task" || trigger.kind === "monitor")
    ? trigger.sourceIds[0]
    : undefined;

  return (
    <div className="my-2 flex w-full min-w-0 items-center gap-2.5 overflow-hidden" role="note" aria-label={trigger.label}>
      <div className="h-px min-w-3 flex-1 bg-separator" aria-hidden="true" />
      <div className="flex min-w-0 max-w-[calc(100%-2.75rem)] items-center gap-1.5 overflow-hidden px-1 text-xs leading-[1.4] text-muted-foreground">
        {icon}
        <span className="min-w-0 flex-1 truncate" title={trigger.label}>{trigger.label}</span>
        {firstTaskId && onInspectTask && (
          <button
            type="button"
            className="shrink-0 font-medium text-foreground underline decoration-foreground/35 underline-offset-3 transition-colors hover:decoration-foreground"
            onClick={() => onInspectTask(firstTaskId)}
          >
            {t("sessions:wakeup.viewLog")}
          </button>
        )}
      </div>
      <div className="h-px min-w-3 flex-1 bg-separator" aria-hidden="true" />
    </div>
  );
}

export function TurnWakeupCard({
  sessionId,
  backgroundTasks = [],
  loops = [],
  awaitingWakeup = false,
  disabled = false,
  externalInspectTaskId,
  onClearExternalInspect,
}: {
  sessionId: string;
  backgroundTasks?: readonly SessionBackgroundTaskView[];
  loops?: readonly SessionLoopView[];
  awaitingWakeup?: boolean;
  disabled?: boolean;
  externalInspectTaskId?: string | null;
  onClearExternalInspect?: () => void;
}) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(true);
  const [now, setNow] = useState(() => Date.now());
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [logTaskId, setLogTaskId] = useState<string | null>(null);
  const [logOutput, setLogOutput] = useState<BackgroundTaskOutputSnapshot | null>(null);
  const [logLoading, setLogLoading] = useState(false);
  const [logError, setLogError] = useState<string | null>(null);

  const activeLogTaskId = logTaskId ?? externalInspectTaskId ?? null;

  const runningTasks = backgroundTasks.filter(item => item.status === "running");
  const hasTicking = runningTasks.length > 0 || loops.some(item => item.status === "scheduled");

  useEffect(() => {
    if (!hasTicking) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [hasTicking]);

  useEffect(() => {
    if (!activeLogTaskId) {
      setLogOutput(null);
      setLogError(null);
      return;
    }
    const controller = new AbortController();
    setLogLoading(true);
    setLogError(null);
    void getBackgroundTaskOutput(sessionId, activeLogTaskId, true, controller.signal)
      .then(output => {
        if (!controller.signal.aborted) setLogOutput(output);
      })
      .catch(() => {
        if (!controller.signal.aborted) setLogError(t("sessions:wakeup.logLoadFailed"));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLogLoading(false);
      });
    return () => controller.abort();
  }, [sessionId, activeLogTaskId, t]);

  async function refreshLog() {
    if (!activeLogTaskId) return;
    setLogLoading(true);
    setLogError(null);
    try {
      setLogOutput(await getBackgroundTaskOutput(sessionId, activeLogTaskId, true));
    } catch {
      setLogError(t("sessions:wakeup.logLoadFailed"));
    } finally {
      setLogLoading(false);
    }
  }

  function closeLogDialog() {
    setLogTaskId(null);
    onClearExternalInspect?.();
  }

  async function handleStopTask(taskId: string) {
    setPendingId(taskId);
    try {
      await stopBackgroundTask(sessionId, taskId);
      if (activeLogTaskId === taskId) closeLogDialog();
    } finally {
      setPendingId(null);
    }
  }

  async function handleToggleLoop(loop: SessionLoopView) {
    setPendingId(loop.id);
    try {
      if (loop.status === "paused") await resumeSessionLoop(sessionId, loop.id);
      else await pauseSessionLoop(sessionId, loop.id);
    } finally {
      setPendingId(null);
    }
  }

  async function handleCancelLoop(loopId: string) {
    setPendingId(loopId);
    try {
      await cancelSessionLoop(sessionId, loopId);
    } finally {
      setPendingId(null);
    }
  }

  const visibleTasks = runningTasks;
  const totalCount = visibleTasks.length + loops.length;

  const runningMonitorsCount = visibleTasks.filter(item => item.kind === "monitor").length;
  const runningNonDaemonTasksCount = visibleTasks.filter(item => !item.isDaemon && item.kind !== "monitor").length;
  const runningNonDaemonCount = runningMonitorsCount + runningNonDaemonTasksCount;
  const runningDaemonCount = visibleTasks.filter(item => item.isDaemon).length;
  const nextActiveLoop = loops.find(item => item.status === "scheduled");
  const nextLoopCountdown = nextActiveLoop
    ? formatElapsed(Math.max(0, nextActiveLoop.nextFireAt - now))
    : undefined;

  const headline = runningMonitorsCount > 0 && runningNonDaemonTasksCount === 0
    ? t("sessions:wakeup.runningMonitors", { count: runningMonitorsCount })
    : runningNonDaemonCount > 0
      ? t("sessions:wakeup.runningTasks", { count: runningNonDaemonCount })
      : nextActiveLoop && nextLoopCountdown
        ? t("sessions:wakeup.nextWakeupIn", { time: nextLoopCountdown })
        : runningDaemonCount > 0
          ? t("sessions:wakeup.runningDaemons", { count: runningDaemonCount })
          : t("sessions:wakeup.pausedLoops", { count: loops.length });

  return (
    <>
      {totalCount > 0 && (
        <section
          aria-label={t("sessions:wakeup.regionLabel")}
          data-slot="turn-wakeup-card"
          className="overflow-hidden rounded-lg border border-border bg-surface-sunken dark:bg-card"
        >
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => setExpanded(prev => !prev)}
            className="flex min-h-9 w-full items-center gap-2 px-3 py-2 text-start text-[0.8125rem] leading-[1.4] outline-none transition-colors duration-100 hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-inset"
          >
            <span
              className={cn(
                "size-1.5 shrink-0 rounded-full",
                awaitingWakeup
                  ? "bg-status-warning motion-safe:animate-pulse"
                  : runningDaemonCount > 0
                    ? "bg-status-success"
                    : "bg-muted-foreground/60",
              )}
              aria-hidden="true"
            />
            <span className="min-w-0 truncate font-medium text-foreground">{headline}</span>
            {nextActiveLoop && runningNonDaemonCount > 0 && nextLoopCountdown && (
              <span className="inline-flex shrink-0 items-center gap-1 font-mono text-xs text-muted-foreground tabular-nums">
                <Clock className="size-3" aria-hidden="true" />
                {nextLoopCountdown}
              </span>
            )}
            <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
              {awaitingWakeup ? t("sessions:wakeup.autoResumeHint") : ""}
            </span>
            <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
              {t("sessions:wakeup.itemCount", { count: totalCount })}
            </span>
            <ChevronDown
              className={cn(
                "size-3.5 shrink-0 text-muted-foreground motion-safe:transition-transform duration-150 ease-out",
                expanded && "rotate-180",
              )}
              aria-hidden="true"
            />
          </button>

          {expanded && (
            <div className="divide-y divide-separator border-t border-separator">
              {visibleTasks.map(task => {
                const elapsed = formatElapsed(now - task.startedAt);
                const isMonitor = task.kind === "monitor";
                const remainingDeadline = isMonitor && task.expiresAt !== undefined
                  ? formatElapsed(Math.max(0, task.expiresAt - now))
                  : undefined;
                const isBusy = disabled || pendingId === task.taskId;
                return (
                  <div
                    key={task.taskId}
                    className="flex min-w-0 items-center gap-2.5 px-3 py-2 text-[0.8125rem]"
                  >
                    <span
                      className={cn(
                        "size-1.5 shrink-0 rounded-full",
                        task.isDaemon ? "bg-status-success" : "bg-status-warning motion-safe:animate-pulse",
                      )}
                      aria-hidden="true"
                    />
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <span className="min-w-0 truncate font-mono text-xs font-medium text-foreground" title={task.command}>
                          {task.label || task.command}
                        </span>
                        <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[0.6875rem] leading-none text-muted-foreground">
                          {isMonitor
                            ? t("sessions:wakeup.monitorBadge")
                            : task.isDaemon
                              ? t("sessions:wakeup.daemonBadge")
                              : t("sessions:wakeup.autoWakeBadge")}
                        </span>
                      </div>
                      <p className="truncate text-xs leading-[1.4] text-muted-foreground tabular-nums">
                        {t("sessions:wakeup.elapsed", { time: elapsed })}
                        {remainingDeadline ? ` · ${t("sessions:wakeup.expiresIn", { time: remainingDeadline })}` : ""}
                        {isMonitor && task.maxEvents !== undefined
                          ? ` · ${t("sessions:wakeup.monitorEvents", { count: task.eventCount ?? 0, max: task.maxEvents })}`
                          : ""}
                        {` · ${task.taskId}`}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-0.5">
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        className="h-6 px-2 text-xs text-muted-foreground hover:text-foreground"
                        onClick={() => setLogTaskId(task.taskId)}
                      >
                        {t("sessions:wakeup.viewLog")}
                      </Button>
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        disabled={isBusy}
                        className="h-6 px-2 text-xs text-muted-foreground hover:text-status-danger"
                        onClick={() => { void handleStopTask(task.taskId); }}
                      >
                        <Square className="size-2.5" aria-hidden="true" />
                        {t("sessions:wakeup.stop")}
                      </Button>
                    </div>
                  </div>
                );
              })}

              {loops.map(loop => {
                const isPaused = loop.status === "paused";
                const remaining = formatElapsed(Math.max(0, loop.nextFireAt - now));
                const isBusy = disabled || pendingId === loop.id;
                const badgeText = loop.kind === "wakeup"
                  ? t("sessions:wakeup.oneShotBadge")
                  : (loop.expression ?? t("sessions:wakeup.cronBadge"));
                return (
                  <div
                    key={loop.id}
                    className="flex min-w-0 items-center gap-2.5 px-3 py-2 text-[0.8125rem]"
                  >
                    <span
                      className={cn(
                        "size-1.5 shrink-0 rounded-full",
                        isPaused ? "bg-muted-foreground/45" : "bg-status-warning motion-safe:animate-pulse",
                      )}
                      aria-hidden="true"
                    />
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <span className="min-w-0 truncate text-xs font-medium text-foreground" title={loop.prompt}>
                          {loop.reason || loop.prompt}
                        </span>
                        <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-[0.6875rem] leading-none text-muted-foreground">
                          {badgeText}
                        </span>
                      </div>
                      <p className="truncate text-xs leading-[1.4] text-muted-foreground tabular-nums">
                        {isPaused ? t("sessions:wakeup.paused") : t("sessions:wakeup.firesIn", { time: remaining })}
                        {loop.runCount > 0 ? ` · ${t("sessions:wakeup.runCount", { count: loop.runCount })}` : ""}
                        {` · #${loop.id}`}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-0.5">
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        disabled={isBusy}
                        className="h-6 px-2 text-xs text-muted-foreground hover:text-foreground"
                        onClick={() => { void handleToggleLoop(loop); }}
                      >
                        {isPaused ? <Play className="size-2.5" aria-hidden="true" /> : <Pause className="size-2.5" aria-hidden="true" />}
                        {isPaused ? t("sessions:wakeup.resume") : t("sessions:wakeup.pause")}
                      </Button>
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        disabled={isBusy}
                        className="h-6 px-2 text-xs text-muted-foreground hover:text-status-danger"
                        onClick={() => { void handleCancelLoop(loop.id); }}
                      >
                        <X className="size-2.5" aria-hidden="true" />
                        {t("sessions:wakeup.cancel")}
                      </Button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      )}

      <Dialog open={Boolean(activeLogTaskId)} onOpenChange={open => { if (!open) closeLogDialog(); }}>
        <DialogContent className="overflow-hidden sm:max-w-2xl">
          <DialogHeader className="min-w-0 pe-6">
            <DialogTitle className="flex min-w-0 items-center gap-2 font-mono text-sm">
              <Terminal className="size-4 shrink-0" aria-hidden="true" />
              <span className="min-w-0 truncate">{logOutput?.label || logOutput?.command || activeLogTaskId}</span>
            </DialogTitle>
            <DialogDescription className="min-w-0 truncate text-xs">
              {logOutput
                ? `${logOutput.taskId} · ${logOutput.status}${logOutput.exitCode !== undefined && logOutput.exitCode !== null ? ` (exit ${logOutput.exitCode})` : ""}`
                : activeLogTaskId ?? ""}
            </DialogDescription>
          </DialogHeader>
          <div className="max-h-[55vh] min-w-0 overflow-auto rounded-lg border border-border bg-muted/40 p-3 font-mono text-xs leading-relaxed break-words whitespace-pre-wrap">
            {logLoading && !logOutput ? t("sessions:wakeup.loadingLog") : logError ? logError : (
              [logOutput?.stdout, logOutput?.stderr ? `\n[stderr]\n${logOutput.stderr}` : ""].filter(Boolean).join("") || t("sessions:wakeup.emptyLog")
            )}
          </div>
          <div className="flex items-center justify-end gap-2">
            <Button type="button" size="sm" variant="outline" disabled={logLoading} onClick={() => { void refreshLog(); }}>
              <RefreshCw className={cn("me-1.5 size-3.5", logLoading && "animate-spin")} aria-hidden="true" />
              {t("sessions:wakeup.refreshLog")}
            </Button>
            {logOutput?.status === "running" && activeLogTaskId && (
              <Button
                type="button"
                size="sm"
                variant="destructive"
                disabled={pendingId === activeLogTaskId}
                onClick={() => { void handleStopTask(activeLogTaskId); }}
              >
                {t("sessions:wakeup.stop")}
              </Button>
            )}
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
