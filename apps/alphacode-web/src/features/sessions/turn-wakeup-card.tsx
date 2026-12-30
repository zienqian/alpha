import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import {
  CheckCircle2,
  Clock,
  Pause,
  Play,
  Radio,
  RefreshCw,
  Repeat,
  ScrollText,
  Sparkles,
  Square,
  Terminal,
  X,
  XCircle,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import { useTranslation } from "@/i18n/react";
import type { Translate } from "@/i18n/instance";
import {
  cancelSessionLoop,
  getBackgroundTaskOutput,
  pauseSessionLoop,
  resumeSessionLoop,
  stopBackgroundTask,
  type BackgroundTaskOutputSnapshot,
  type ChatMessageTrigger,
  type ChatMessageTriggerStatus,
  type SessionBackgroundTaskView,
  type SessionLoopView,
} from "./api";
import { useOptionalSharedWorkspace } from "./workspace-state";

function formatElapsed(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

type TriggerTone = "neutral" | "success" | "danger" | "warning";

interface ResolvedTriggerMeta {
  readonly title: string;
  readonly status?: ChatMessageTriggerStatus;
  readonly exitCode?: number | null;
  readonly elapsed?: string;
  readonly detail?: string;
  readonly count?: number;
  readonly runNumber?: number;
  readonly isOneShotWakeup?: boolean;
  readonly isBatch?: boolean;
}

function normalizeStatusToken(raw: string, isMonitorExit = false): ChatMessageTriggerStatus | undefined {
  switch (raw.trim().toLowerCase()) {
    case "completed":
    case "已完成":
      return isMonitorExit ? "exited" : "completed";
    case "已退出":
    case "exited":
      return "exited";
    case "failed":
    case "已失败":
    case "error":
      return "failed";
    case "timed_out":
    case "已超时":
      return "timed_out";
    case "killed":
    case "已停止":
      return "killed";
    case "stopped":
    case "已结束":
      return "stopped";
    case "running":
    case "仍在进行":
      return "running";
    case "event":
      return "event";
    default:
      return undefined;
  }
}

function parseTrailingMetaSegments(trailing: string | undefined): {
  exitCode?: number | null;
  elapsed?: string;
  detail?: string;
} {
  if (!trailing) return {};
  const parts = trailing.split(/\s*·\s*/).map(part => part.trim()).filter(Boolean);
  let exitCode: number | null | undefined;
  let elapsed: string | undefined;
  const extras: string[] = [];
  for (const part of parts) {
    const exitMatch = /^exit\s+(-?\d+)$/i.exec(part);
    if (exitMatch?.[1]) {
      exitCode = Number(exitMatch[1]);
      continue;
    }
    if (/^\d+(?:m\d+s|m|s)$/.test(part)) {
      elapsed = part;
      continue;
    }
    if (normalizeStatusToken(part)) {
      continue;
    }
    extras.push(part);
  }
  return {
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(elapsed ? { elapsed } : {}),
    ...(extras.length > 0 ? { detail: extras.join(" · ") } : {}),
  };
}

/**
 * Extracts structured presentation metadata from a `ChatMessageTrigger`,
 * preferring explicit server fields while gracefully parsing legacy `label`-only payloads.
 */
export function resolveWakeupTriggerMeta(trigger: ChatMessageTrigger): ResolvedTriggerMeta {
  const hasStructured = trigger.title !== undefined
    || trigger.status !== undefined
    || trigger.count !== undefined
    || trigger.elapsed !== undefined
    || trigger.exitCode !== undefined
    || trigger.detail !== undefined;

  if (hasStructured) {
    const isOneShotWakeup = trigger.kind === "loop" && /^定时唤醒/.test(trigger.label);
    const isBatch = (trigger.count ?? 0) > 1;
    return {
      title: trigger.title?.trim() || trigger.label,
      ...(trigger.status !== undefined ? { status: trigger.status } : {}),
      ...(trigger.exitCode !== undefined ? { exitCode: trigger.exitCode } : {}),
      ...(trigger.elapsed !== undefined ? { elapsed: trigger.elapsed } : {}),
      ...(trigger.detail !== undefined ? { detail: trigger.detail } : {}),
      ...(trigger.count !== undefined ? { count: trigger.count } : {}),
      ...(trigger.runNumber !== undefined ? { runNumber: trigger.runNumber } : {}),
      ...(isOneShotWakeup ? { isOneShotWakeup: true } : {}),
      ...(isBatch ? { isBatch: true } : {}),
    };
  }

  const label = trigger.label.trim();

  const batchBg = /^(\d+)\s+个后台任务状态更新(?:\s+\([^)]+\))?$/.exec(label);
  if (batchBg?.[1]) {
    return { title: label, count: Number(batchBg[1]), isBatch: true };
  }
  const batchMon = /^(\d+)\s+条监听事件(?:\s+\([^)]+\))?$/.exec(label);
  if (batchMon?.[1]) {
    return { title: label, count: Number(batchMon[1]), status: "event", isBatch: true };
  }
  const batchSwarm = /^(\d+)\s+条 Swarm 事件(?:\s+\([^)]+\))?$/.exec(label);
  if (batchSwarm?.[1]) {
    return { title: label, count: Number(batchSwarm[1]), isBatch: true };
  }

  const bgRunning = /^后台任务\s+(\S+)(?:\s+\((.+)\))?\s+已运行\s+(\S+)\s+仍在进行$/.exec(label);
  if (bgRunning?.[1]) {
    return {
      title: bgRunning[2]?.trim() || bgRunning[1],
      status: "running",
      elapsed: bgRunning[3],
    };
  }

  const bgMatch = /^后台任务\s+(\S+)(?:\s+\((.+)\))?\s+(已完成|已失败|已超时|已停止|completed|failed|killed|timed_out|仍在进行)(?:\s*·\s*(.+))?$/i.exec(label);
  if (bgMatch?.[1] && bgMatch[3]) {
    const status = normalizeStatusToken(bgMatch[3]);
    const trailing = parseTrailingMetaSegments(bgMatch[4]);
    return {
      title: bgMatch[2]?.trim() || bgMatch[1],
      ...(status ? { status } : {}),
      ...trailing,
    };
  }

  const monEvent = /^监听事件\s+(\S+)(?:\s+\((.+)\))?(?:\s*·\s*(.+))?$/.exec(label);
  if (monEvent?.[1]) {
    return {
      title: monEvent[2]?.trim() || monEvent[1],
      status: "event",
      ...(monEvent[3]?.trim() ? { detail: monEvent[3].trim() } : {}),
    };
  }

  const monStopped = /^监听已结束\s+(\S+)(?:\s+\((.+)\))?(?:\s*·\s*(.+))?$/.exec(label);
  if (monStopped?.[1]) {
    return {
      title: monStopped[2]?.trim() || monStopped[1],
      status: "stopped",
      ...(monStopped[3]?.trim() ? { detail: monStopped[3].trim() } : {}),
    };
  }

  const monExited = /^监听进程\s+(\S+)(?:\s+\((.+)\))?\s+(已退出|已完成|已失败|已超时|已停止|completed|failed|killed|timed_out)(?:\s*·\s*(.+))?$/i.exec(label);
  if (monExited?.[1] && monExited[3]) {
    const status = normalizeStatusToken(monExited[3], true);
    const trailing = parseTrailingMetaSegments(monExited[4]);
    return {
      title: monExited[2]?.trim() || monExited[1],
      ...(status ? { status } : {}),
      ...trailing,
    };
  }

  const wakeupMatch = /^定时唤醒(?:\s*·\s*(.+)|\s+#(\S+))?$/.exec(label);
  if (wakeupMatch) {
    return {
      title: wakeupMatch[1]?.trim() || (wakeupMatch[2] ? `#${wakeupMatch[2]}` : label),
      isOneShotWakeup: true,
    };
  }

  const loopMatch = /^自动循环\s+#(\d+)(?:\s*·\s*(.+))?$/.exec(label);
  if (loopMatch?.[1]) {
    const runNumber = Number(loopMatch[1]);
    return {
      title: loopMatch[2]?.trim() || `#${runNumber}`,
      ...(Number.isFinite(runNumber) ? { runNumber } : {}),
    };
  }

  const swarmMatch = /^\[Swarm:([^\]]+)\]\s+(.+)$/.exec(label);
  if (swarmMatch?.[1] && swarmMatch[2]) {
    const worker = swarmMatch[1].trim();
    const rest = swarmMatch[2].trim();
    const status = normalizeStatusToken(rest);
    return {
      title: worker,
      ...(status ? { status } : { detail: rest }),
    };
  }

  return { title: label };
}

function getTriggerTone(status?: ChatMessageTriggerStatus, exitCode?: number | null): TriggerTone {
  if (status === "failed" || status === "timed_out") return "danger";
  if (exitCode !== undefined && exitCode !== null && exitCode !== 0) return "danger";
  if (status === "completed") return "success";
  if (status === "running" || status === "killed") return "warning";
  return "neutral";
}

function translateTriggerStatus(t: Translate, status?: ChatMessageTriggerStatus): string | undefined {
  switch (status) {
    case "completed":
      return t("sessions:wakeup.statusCompleted");
    case "failed":
      return t("sessions:wakeup.statusFailed");
    case "timed_out":
      return t("sessions:wakeup.statusTimedOut");
    case "killed":
      return t("sessions:wakeup.statusKilled");
    case "running":
      return t("sessions:wakeup.statusRunning");
    case "stopped":
      return t("sessions:wakeup.statusStopped");
    case "exited":
      return t("sessions:wakeup.statusExited");
    case "event":
      return t("sessions:wakeup.statusEvent");
    default:
      return undefined;
  }
}

function translateTriggerKind(t: Translate, kind: ChatMessageTrigger["kind"], isOneShotWakeup?: boolean): string {
  switch (kind) {
    case "monitor":
      return t("sessions:wakeup.triggerKindMonitor");
    case "loop":
      return isOneShotWakeup ? t("sessions:wakeup.triggerKindWakeup") : t("sessions:wakeup.triggerKindLoop");
    case "subagent":
      return t("sessions:wakeup.triggerKindSubagent");
    case "swarm":
      return t("sessions:wakeup.triggerKindSwarm");
    default:
      return t("sessions:wakeup.triggerKindBackgroundTask");
  }
}

function translateBatchTitle(t: Translate, kind: ChatMessageTrigger["kind"], count: number): string {
  switch (kind) {
    case "monitor":
      return t("sessions:wakeup.triggerBatchMonitors", { count });
    case "swarm":
      return t("sessions:wakeup.triggerBatchSwarm", { count });
    default:
      return t("sessions:wakeup.triggerBatchBackgroundTasks", { count });
  }
}

export function formatWakeupTriggerSummary(t: Translate, trigger: ChatMessageTrigger): string {
  const meta = resolveWakeupTriggerMeta(trigger);
  const title = meta.isBatch && meta.count !== undefined
    ? translateBatchTitle(t, trigger.kind, meta.count)
    : meta.title;
  const statusText = translateTriggerStatus(t, meta.status);
  return [title, statusText, meta.elapsed].filter(Boolean).join(" · ") || trigger.label;
}

function renderStatusBadge(t: Translate, status: ChatMessageTriggerStatus | undefined, tone: TriggerTone): ReactNode {
  const text = translateTriggerStatus(t, status);
  if (!text) return null;
  if (tone === "success") {
    return (
      <span className="inline-flex items-center gap-1 font-medium text-status-success">
        <CheckCircle2 className="size-3 shrink-0" aria-hidden="true" />
        <span>{text}</span>
      </span>
    );
  }
  if (tone === "danger") {
    return (
      <span className="inline-flex items-center gap-1 font-medium text-status-danger">
        {status === "timed_out"
          ? <Clock className="size-3 shrink-0" aria-hidden="true" />
          : <XCircle className="size-3 shrink-0" aria-hidden="true" />}
        <span>{text}</span>
      </span>
    );
  }
  if (tone === "warning") {
    return (
      <span className="inline-flex items-center gap-1 font-medium text-status-warning">
        {status === "running"
          ? <span className="size-1.5 shrink-0 rounded-full bg-status-warning motion-safe:animate-pulse" aria-hidden="true" />
          : <Square className="size-2.5 shrink-0" aria-hidden="true" />}
        <span>{text}</span>
      </span>
    );
  }
  return <span className="font-medium text-foreground/80">{text}</span>;
}

export function WakeupTriggerDivider({
  trigger,
  onInspectTask,
}: {
  trigger: ChatMessageTrigger;
  onInspectTask?: (taskId: string) => void;
}) {
  const { t } = useTranslation();
  const meta = resolveWakeupTriggerMeta(trigger);
  const tone = getTriggerTone(meta.status, meta.exitCode);

  const primaryTitle = meta.isBatch && meta.count !== undefined
    ? translateBatchTitle(t, trigger.kind, meta.count)
    : meta.title;

  const firstTaskId = (trigger.kind === "background_task" || trigger.kind === "monitor")
    ? trigger.sourceIds[0]
    : undefined;

  const kindIcon = trigger.kind === "loop"
    ? <Repeat className="size-3.5 shrink-0" aria-hidden="true" />
    : trigger.kind === "monitor"
      ? <Radio className="size-3.5 shrink-0" aria-hidden="true" />
      : trigger.kind === "subagent" || trigger.kind === "swarm"
        ? <Sparkles className="size-3.5 shrink-0" aria-hidden="true" />
        : <Terminal className="size-3.5 shrink-0" aria-hidden="true" />;

  const showExitCode = meta.exitCode !== undefined && meta.exitCode !== null && meta.exitCode !== 0;
  const runNumber = meta.runNumber ?? trigger.runNumber;
  const sourceIdsText = trigger.sourceIds.length > 0 && (trigger.kind === "background_task" || trigger.kind === "monitor")
    ? trigger.sourceIds.join(", ")
    : undefined;

  const metaParts: Array<{ key: string; node: ReactNode }> = [];
  if (!meta.isBatch) {
    metaParts.push({
      key: "kind",
      node: <span>{translateTriggerKind(t, trigger.kind, meta.isOneShotWakeup)}</span>,
    });
  }
  const statusNode = renderStatusBadge(t, meta.status, tone);
  if (statusNode) {
    metaParts.push({ key: "status", node: statusNode });
  }
  if (showExitCode) {
    metaParts.push({
      key: "exit",
      node: (
        <span className={cn("tabular-nums", tone === "danger" && "text-status-danger/90")}>
          {t("sessions:wakeup.exitCode", { code: meta.exitCode })}
        </span>
      ),
    });
  }
  if (meta.elapsed) {
    metaParts.push({ key: "elapsed", node: <span>{meta.elapsed}</span> });
  }
  if (trigger.kind === "loop" && runNumber !== undefined && !meta.isOneShotWakeup) {
    metaParts.push({
      key: "run",
      node: <span>{t("sessions:wakeup.triggerLoopRun", { number: runNumber })}</span>,
    });
  }
  if (meta.detail) {
    metaParts.push({
      key: "detail",
      node: <span className="truncate">{meta.detail}</span>,
    });
  }
  if (sourceIdsText && sourceIdsText !== primaryTitle) {
    metaParts.push({
      key: "source",
      node: <span className="font-mono text-[0.6875rem] text-muted-foreground/75">{sourceIdsText}</span>,
    });
  }

  return (
    <div
      role="note"
      aria-label={trigger.label}
      data-slot="wakeup-trigger"
      data-kind={trigger.kind}
      data-tone={tone}
      className="flex w-full min-w-0 items-center gap-3 overflow-hidden rounded-lg border border-border bg-surface-sunken px-3 py-2.5 dark:bg-card"
    >
      <span
        aria-hidden="true"
        className={cn(
          "flex size-7 shrink-0 items-center justify-center rounded-md border",
          tone === "danger"
            ? "border-status-danger-border/75 bg-status-danger-bg text-status-danger"
            : tone === "warning"
              ? "border-status-warning-border/75 bg-status-warning-bg text-status-warning"
              : "border-border/80 bg-background text-muted-foreground dark:bg-muted/40",
        )}
      >
        {kindIcon}
      </span>
      <div className="min-w-0 flex-1 space-y-0.5">
        <p
          className="min-w-0 truncate text-[0.8125rem] leading-[1.4] font-medium text-foreground"
          title={primaryTitle}
        >
          {primaryTitle}
        </p>
        {metaParts.length > 0 && (
          <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs leading-[1.4] text-muted-foreground tabular-nums">
            {metaParts.map((part, index) => (
              <Fragment key={part.key}>
                {index > 0 && <span aria-hidden="true" className="select-none text-muted-foreground/45">·</span>}
                {part.node}
              </Fragment>
            ))}
          </div>
        )}
      </div>
      {firstTaskId && onInspectTask && (
        <Button
          type="button"
          size="xs"
          variant="outline"
          className="h-7 shrink-0 gap-1.5 rounded-md border-border/80 bg-background px-2.5 text-xs font-medium text-foreground shadow-none hover:bg-muted dark:bg-card/80"
          onClick={() => onInspectTask(firstTaskId)}
        >
          <ScrollText className="size-3.5 text-muted-foreground" aria-hidden="true" />
          {t("sessions:wakeup.viewLog")}
        </Button>
      )}
    </div>
  );
}

/**
 * Minimal in-chat indicator shown ONLY while background tasks or scheduled loops are active.
 * Hovering or clicking opens a lightweight popover listing running tasks; clicking a task
 * opens the docked Background Task Output side panel. Once all tasks finish, renders nothing
 * in the conversation body.
 */
export function TurnWakeupCard({
  sessionId,
  backgroundTasks = [],
  loops = [],
  awaitingWakeup = false,
  disabled = false,
  onInspectTask,
  externalInspectTaskId,
  onClearExternalInspect,
}: {
  sessionId: string;
  backgroundTasks?: readonly SessionBackgroundTaskView[];
  loops?: readonly SessionLoopView[];
  awaitingWakeup?: boolean;
  disabled?: boolean;
  onInspectTask?: (taskId: string) => void;
  externalInspectTaskId?: string | null;
  onClearExternalInspect?: () => void;
}) {
  const { t } = useTranslation();
  const sharedWorkspace = useOptionalSharedWorkspace();
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [logTaskId, setLogTaskId] = useState<string | null>(null);
  const [logState, setLogState] = useState<{
    key: string;
    output: BackgroundTaskOutputSnapshot | null;
    loading: boolean;
    error: string | null;
  } | null>(null);
  const hoverTimerRef = useRef<number | undefined>(undefined);

  useEffect(() => () => {
    if (hoverTimerRef.current !== undefined) window.clearTimeout(hoverTimerRef.current);
  }, []);

  const activeLogTaskId = logTaskId ?? externalInspectTaskId ?? null;
  const logKey = activeLogTaskId ? `${sessionId}:${activeLogTaskId}` : null;
  const logOutput = logKey && logState?.key === logKey ? logState.output : null;
  const logLoading = Boolean(logKey && (logState?.key !== logKey || logState.loading));
  const logError = logKey && logState?.key === logKey ? logState.error : null;

  const runningTasks = backgroundTasks.filter(item => item.status === "running");
  const hasTicking = runningTasks.length > 0 || loops.some(item => item.status === "scheduled");

  useEffect(() => {
    if (!hasTicking) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [hasTicking]);

  useEffect(() => {
    if (!activeLogTaskId || !logKey) return;
    const controller = new AbortController();
    void getBackgroundTaskOutput(sessionId, activeLogTaskId, true, controller.signal)
      .then(output => {
        if (!controller.signal.aborted) {
          setLogState({ key: logKey, output, loading: false, error: null });
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setLogState({ key: logKey, output: null, loading: false, error: t("sessions:wakeup.logLoadFailed") });
        }
      });
    return () => controller.abort();
  }, [sessionId, activeLogTaskId, logKey, t]);

  function openHoverPopover() {
    if (hoverTimerRef.current !== undefined) {
      window.clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = undefined;
    }
    setPopoverOpen(true);
  }

  function scheduleCloseHoverPopover() {
    if (hoverTimerRef.current !== undefined) window.clearTimeout(hoverTimerRef.current);
    hoverTimerRef.current = window.setTimeout(() => {
      setPopoverOpen(false);
      hoverTimerRef.current = undefined;
    }, 140);
  }

  function handleInspectTask(taskId: string) {
    setPopoverOpen(false);
    if (onInspectTask) {
      onInspectTask(taskId);
      return;
    }
    if (sharedWorkspace) {
      sharedWorkspace.setDiffSheetOpen(false);
      sharedWorkspace.setBrowserSheetOpen(false);
      sharedWorkspace.setSelectedBackgroundTaskId(taskId);
      sharedWorkspace.setBackgroundTasksSheetOpen(true);
      return;
    }
    setLogTaskId(taskId);
  }

  async function refreshLog() {
    if (!activeLogTaskId || !logKey) return;
    const currentKey = logKey;
    setLogState(previous => ({
      key: currentKey,
      output: previous?.key === currentKey ? previous.output : null,
      loading: true,
      error: null,
    }));
    try {
      const output = await getBackgroundTaskOutput(sessionId, activeLogTaskId, true);
      setLogState({ key: currentKey, output, loading: false, error: null });
    } catch {
      setLogState(previous => ({
        key: currentKey,
        output: previous?.key === currentKey ? previous.output : null,
        loading: false,
        error: t("sessions:wakeup.logLoadFailed"),
      }));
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

  const totalCount = runningTasks.length + loops.length;

  const runningMonitorsCount = runningTasks.filter(item => item.kind === "monitor").length;
  const runningNonDaemonTasksCount = runningTasks.filter(item => !item.isDaemon && item.kind !== "monitor").length;
  const runningNonDaemonCount = runningMonitorsCount + runningNonDaemonTasksCount;
  const runningDaemonCount = runningTasks.filter(item => item.isDaemon).length;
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

  const logTone = logOutput ? getTriggerTone(logOutput.status, logOutput.exitCode) : "neutral";
  const logHasSeparateCommand = Boolean(logOutput?.label && logOutput.command && logOutput.label !== logOutput.command);

  if (totalCount === 0 && !activeLogTaskId) return null;

  return (
    <>
      {totalCount > 0 && (
        <div
          aria-label={t("sessions:wakeup.regionLabel")}
          data-slot="turn-wakeup-card"
          className="inline-flex max-w-full items-center"
        >
          <Popover open={popoverOpen} onOpenChange={setPopoverOpen}>
            <PopoverTrigger asChild>
              <button
                type="button"
                onMouseEnter={openHoverPopover}
                onMouseLeave={scheduleCloseHoverPopover}
                className={cn(
                  "inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-sm py-0.5 text-start text-[0.8125rem] leading-[1.4] text-muted-foreground transition-colors outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50",
                  awaitingWakeup && "shimmer motion-reduce:shimmer-none",
                )}
              >
                <span className="truncate">{headline}</span>
              </button>
            </PopoverTrigger>
            <PopoverContent
              side="top"
              align="start"
              sideOffset={8}
              onMouseEnter={openHoverPopover}
              onMouseLeave={scheduleCloseHoverPopover}
              onOpenAutoFocus={event => event.preventDefault()}
              className="w-80 max-w-[min(22rem,calc(100vw-2rem))] rounded-xl border border-border bg-popover p-1.5 shadow-(--shadow-overlay)"
            >
              {runningTasks.length > 0 && (
                <div>
                  <div className="px-2.5 pt-1 pb-1 text-xs font-medium text-muted-foreground">
                    {t("sessions:wakeup.backgroundTasksTitle")}
                  </div>
                  <div className="space-y-0.5">
                    {runningTasks.map(task => {
                      const isMonitor = task.kind === "monitor";
                      const remainingDeadline = isMonitor && task.expiresAt !== undefined
                        ? formatElapsed(Math.max(0, task.expiresAt - now))
                        : undefined;
                      const label = task.label || task.command;
                      return (
                        <button
                          key={task.taskId}
                          type="button"
                          onClick={() => handleInspectTask(task.taskId)}
                          title={task.command}
                          className="flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[0.8125rem] leading-[1.4] text-foreground transition-colors outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring/50"
                        >
                          {isMonitor
                            ? <Radio className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                            : <Terminal className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />}
                          <span className="min-w-0 flex-1 truncate">{label}</span>
                          {isMonitor && (
                            <span className="shrink-0 text-[0.6875rem] text-muted-foreground tabular-nums">
                              {[
                                task.maxEvents !== undefined ? `${task.eventCount ?? 0}/${task.maxEvents}` : undefined,
                                remainingDeadline,
                              ].filter(Boolean).join(" · ")}
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {loops.length > 0 && (
                <div className={cn(runningTasks.length > 0 && "mt-1 border-t border-separator pt-1")}>
                  <div className="px-2.5 pt-1 pb-1 text-xs font-medium text-muted-foreground">
                    {t("sessions:wakeup.triggerKindLoop")}
                  </div>
                  <div className="space-y-0.5">
                    {loops.map(loop => {
                      const isPaused = loop.status === "paused";
                      const remaining = formatElapsed(Math.max(0, loop.nextFireAt - now));
                      const isBusy = disabled || pendingId === loop.id;
                      return (
                        <div
                          key={loop.id}
                          className="flex min-w-0 items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs"
                        >
                          <Repeat className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                          <div className="min-w-0 flex-1">
                            <p className="truncate font-medium text-foreground" title={loop.prompt}>
                              {loop.reason || loop.prompt}
                            </p>
                            <p className="truncate text-[0.6875rem] text-muted-foreground tabular-nums">
                              {isPaused ? t("sessions:wakeup.paused") : t("sessions:wakeup.firesIn", { time: remaining })}
                            </p>
                          </div>
                          <div className="flex shrink-0 items-center gap-0.5">
                            <Button
                              type="button"
                              size="icon-xs"
                              variant="ghost"
                              disabled={isBusy}
                              aria-label={isPaused ? t("sessions:wakeup.resume") : t("sessions:wakeup.pause")}
                              className="size-6 text-muted-foreground hover:text-foreground"
                              onClick={() => { void handleToggleLoop(loop); }}
                            >
                              {isPaused ? <Play className="size-3" aria-hidden="true" /> : <Pause className="size-3" aria-hidden="true" />}
                            </Button>
                            <Button
                              type="button"
                              size="icon-xs"
                              variant="ghost"
                              disabled={isBusy}
                              aria-label={t("sessions:wakeup.cancel")}
                              className="size-6 text-muted-foreground hover:text-status-danger"
                              onClick={() => { void handleCancelLoop(loop.id); }}
                            >
                              <X className="size-3" aria-hidden="true" />
                            </Button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </PopoverContent>
          </Popover>
        </div>
      )}

      <Dialog open={Boolean(activeLogTaskId)} onOpenChange={open => { if (!open) closeLogDialog(); }}>
        <DialogContent className="overflow-hidden sm:max-w-2xl">
          <DialogHeader className="min-w-0 pe-6">
            <DialogTitle className="flex min-w-0 items-center gap-2 text-sm font-medium">
              <Terminal className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              <span className={cn("min-w-0 truncate", !logOutput?.label && "font-mono")}>
                {logOutput?.label || logOutput?.command || activeLogTaskId}
              </span>
            </DialogTitle>
            <DialogDescription className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs tabular-nums">
              {logOutput ? (
                <>
                  {renderStatusBadge(t, logOutput.status, logTone)}
                  {logOutput.exitCode !== undefined && logOutput.exitCode !== null && logOutput.exitCode !== 0 && (
                    <>
                      <span aria-hidden="true" className="text-muted-foreground/45">·</span>
                      <span className="tabular-nums">{t("sessions:wakeup.exitCode", { code: logOutput.exitCode })}</span>
                    </>
                  )}
                  <span aria-hidden="true" className="text-muted-foreground/45">·</span>
                  <span className="font-mono text-muted-foreground/80">{logOutput.taskId}</span>
                </>
              ) : (
                <span className="font-mono">{activeLogTaskId ?? ""}</span>
              )}
            </DialogDescription>
          </DialogHeader>
          {logHasSeparateCommand && logOutput && (
            <div className="min-w-0 truncate rounded-md border border-border/80 bg-surface-sunken px-2.5 py-1.5 font-mono text-xs text-muted-foreground dark:bg-card" title={logOutput.command}>
              $ {logOutput.command}
            </div>
          )}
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
