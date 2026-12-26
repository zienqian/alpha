import { useEffect, useState } from "react";
import { ChevronDown, Clock, Pause, Play, Radio, RefreshCw, Repeat, Sparkles, Square, Terminal, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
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
      : trigger.kind === "subagent"
        ? <Sparkles className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
        : <Terminal className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />;
  const firstTaskId = (trigger.kind === "background_task" || trigger.kind === "monitor")
    ? trigger.sourceIds[0]
    : undefined;

  return (
    <div className="my-2 flex items-center gap-2.5" role="note" aria-label={trigger.label}>
      <div className="h-px flex-1 bg-border/80" aria-hidden="true" />
      <div className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-border/80 bg-muted/45 px-2.5 py-0.5 text-[0.6875rem] leading-5 text-muted-foreground dark:bg-card">
        {icon}
        <span className="min-w-0 truncate text-foreground/85">{trigger.label}</span>
        {firstTaskId && onInspectTask && (
          <button
            type="button"
            className="shrink-0 font-medium text-primary hover:underline"
            onClick={() => onInspectTask(firstTaskId)}
          >
            {t("sessions:wakeup.viewLog")}
          </button>
        )}
      </div>
      <div className="h-px flex-1 bg-border/80" aria-hidden="true" />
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
          className="mt-2.5 overflow-hidden rounded-2xl border border-border bg-background dark:bg-card"
        >
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => setExpanded(prev => !prev)}
            className="flex min-h-10 w-full items-center gap-2 px-3 py-2 text-start text-xs outline-none transition-colors duration-100 hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-inset"
          >
            <span
              className={cn(
                "size-2 shrink-0 rounded-full",
                awaitingWakeup
                  ? "bg-status-warning motion-safe:animate-pulse"
                  : runningDaemonCount > 0
                    ? "bg-status-success/80"
                    : "bg-muted-foreground/50",
              )}
              aria-hidden="true"
            />
            <span className="font-medium text-foreground">{headline}</span>
            {nextActiveLoop && runningNonDaemonCount > 0 && nextLoopCountdown && (
              <Badge variant="secondary" className="shrink-0 gap-1 px-1.5 py-0 font-mono text-[0.6875rem] font-normal tabular-nums">
                <Clock className="size-3" aria-hidden="true" />
                {nextLoopCountdown}
              </Badge>
            )}
            <span className="min-w-0 flex-1 truncate text-muted-foreground">
              {awaitingWakeup ? t("sessions:wakeup.autoResumeHint") : ""}
            </span>
            <span className="shrink-0 text-[0.6875rem] text-muted-foreground tabular-nums">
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
            <div className="space-y-1.5 border-t border-border/70 bg-muted/20 px-2.5 py-2">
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
                    className="flex items-center gap-2 rounded-xl border border-border/70 bg-background px-2.5 py-1.5 text-xs dark:bg-card"
                  >
                    <span
                      className={cn(
                        "size-1.5 shrink-0 rounded-full",
                        task.isDaemon ? "bg-status-success/80" : "bg-status-warning motion-safe:animate-pulse",
                      )}
                      aria-hidden="true"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="min-w-0 truncate font-mono text-[0.75rem] font-medium text-foreground" title={task.command}>
                          {task.label || task.command}
                        </span>
                        <Badge
                          variant="secondary"
                          className={cn(
                            "shrink-0 px-1.5 py-0 text-[0.625rem] font-normal",
                            !task.isDaemon && "bg-status-warning-bg text-status-warning",
                          )}
                        >
                          {isMonitor
                            ? t("sessions:wakeup.monitorBadge")
                            : task.isDaemon
                              ? t("sessions:wakeup.daemonBadge")
                              : t("sessions:wakeup.autoWakeBadge")}
                        </Badge>
                      </div>
                      <p className="truncate text-[0.6875rem] text-muted-foreground tabular-nums">
                        {t("sessions:wakeup.elapsed", { time: elapsed })}
                        {remainingDeadline ? ` · ${t("sessions:wakeup.expiresIn", { time: remainingDeadline })}` : ""}
                        {isMonitor && task.maxEvents !== undefined
                          ? ` · ${t("sessions:wakeup.monitorEvents", { count: task.eventCount ?? 0, max: task.maxEvents })}`
                          : ""}
                        {` · ${task.taskId}`}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="h-6 px-2 text-[0.6875rem]"
                        onClick={() => setLogTaskId(task.taskId)}
                      >
                        {t("sessions:wakeup.viewLog")}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={isBusy}
                        className="h-6 px-2 text-[0.6875rem] text-status-danger hover:text-status-danger"
                        onClick={() => { void handleStopTask(task.taskId); }}
                      >
                        <Square className="me-1 size-2.5" aria-hidden="true" />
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
                    className="flex items-center gap-2 rounded-xl border border-border/70 bg-background px-2.5 py-1.5 text-xs dark:bg-card"
                  >
                    <span
                      className={cn(
                        "size-1.5 shrink-0 rounded-full",
                        isPaused ? "bg-muted-foreground/45" : "bg-status-warning motion-safe:animate-pulse",
                      )}
                      aria-hidden="true"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="min-w-0 truncate text-[0.75rem] font-medium text-foreground" title={loop.prompt}>
                          {loop.reason || loop.prompt}
                        </span>
                        <Badge variant="secondary" className="shrink-0 bg-status-warning-bg px-1.5 py-0 text-[0.625rem] font-normal text-status-warning">
                          {badgeText}
                        </Badge>
                      </div>
                      <p className="truncate text-[0.6875rem] text-muted-foreground tabular-nums">
                        {isPaused ? t("sessions:wakeup.paused") : t("sessions:wakeup.firesIn", { time: remaining })}
                        {loop.runCount > 0 ? ` · ${t("sessions:wakeup.runCount", { count: loop.runCount })}` : ""}
                        {` · #${loop.id}`}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={isBusy}
                        className="h-6 px-2 text-[0.6875rem]"
                        onClick={() => { void handleToggleLoop(loop); }}
                      >
                        {isPaused ? <Play className="me-1 size-2.5" aria-hidden="true" /> : <Pause className="me-1 size-2.5" aria-hidden="true" />}
                        {isPaused ? t("sessions:wakeup.resume") : t("sessions:wakeup.pause")}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={isBusy}
                        className="h-6 px-2 text-[0.6875rem] text-status-danger hover:text-status-danger"
                        onClick={() => { void handleCancelLoop(loop.id); }}
                      >
                        <X className="me-1 size-2.5" aria-hidden="true" />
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
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 font-mono text-sm">
              <Terminal className="size-4 shrink-0" aria-hidden="true" />
              <span className="truncate">{logOutput?.label || logOutput?.command || activeLogTaskId}</span>
            </DialogTitle>
            <DialogDescription className="text-xs">
              {logOutput
                ? `${logOutput.taskId} · ${logOutput.status}${logOutput.exitCode !== undefined && logOutput.exitCode !== null ? ` (exit ${logOutput.exitCode})` : ""}`
                : activeLogTaskId ?? ""}
            </DialogDescription>
          </DialogHeader>
          <div className="max-h-[55vh] overflow-auto rounded-lg border border-border bg-muted/40 p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap">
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
