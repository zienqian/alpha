import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  Check,
  Copy,
  List,
  Maximize2,
  Minimize2,
  RefreshCw,
  Square,
  SquareTerminal,
  Terminal,
  X,
  XCircle,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useTranslation } from "@/i18n/react";
import { cn } from "@/lib/utils";
import {
  getBackgroundTaskOutput,
  stopBackgroundTask,
  type BackgroundTaskOutputSnapshot,
  type SessionBackgroundTaskView,
  type SessionView,
} from "./api";
import { sessionKeys } from "./application/session-cache";
import { useSharedWorkspace } from "./workspace-state";

function sortBackgroundTasks(tasks: readonly SessionBackgroundTaskView[]): SessionBackgroundTaskView[] {
  return [...tasks].sort((a, b) => {
    const aRunning = a.status === "running" ? 1 : 0;
    const bRunning = b.status === "running" ? 1 : 0;
    if (aRunning !== bRunning) return bRunning - aRunning;
    return b.startedAt - a.startedAt;
  });
}

function TaskStatusGlyph({ status }: { status: SessionBackgroundTaskView["status"] }) {
  if (status === "running") {
    return <Terminal className="size-3.5 shrink-0 text-foreground" aria-hidden="true" />;
  }
  if (status === "failed" || status === "timed_out") {
    return <XCircle className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />;
  }
  return <SquareTerminal className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />;
}

interface OutputLine {
  readonly lineNumber: number;
  readonly text: string;
  readonly isError?: boolean;
}

function buildOutputLines(output: BackgroundTaskOutputSnapshot | null): OutputLine[] {
  if (!output) return [];
  const lines: OutputLine[] = [];
  let lineNumber = 1;
  const pushChunk = (raw: string | undefined, isError = false) => {
    if (!raw) return;
    const normalized = raw.replace(/\r\n/g, "\n");
    const split = normalized.endsWith("\n") ? normalized.slice(0, -1).split("\n") : normalized.split("\n");
    for (const text of split) {
      lines.push({ lineNumber: lineNumber++, text, ...(isError ? { isError: true } : {}) });
    }
  };
  pushChunk(output.stdout, false);
  if (output.stderr) {
    if (lines.length > 0) {
      lines.push({ lineNumber: lineNumber++, text: "", isError: false });
    }
    pushChunk(output.stderr, true);
  }
  return lines;
}

export function WorkspaceBackgroundTasksControl({ sessionId }: { sessionId?: string }) {
  const { t } = useTranslation();
  const shared = useSharedWorkspace();
  const activeSessionId = sessionId ?? shared.selectedSessionId;
  const isLocal = shared.localSessions.some(item => item.id === activeSessionId);
  const { data: cachedView } = useQuery<SessionView | undefined>({
    queryKey: sessionKeys.detail(isLocal ? undefined : activeSessionId),
    queryFn: () => undefined,
    enabled: false,
  });

  const tasks = cachedView?.state.backgroundTasks ?? [];
  if (!activeSessionId || isLocal || tasks.length === 0) return null;

  const runningCount = tasks.filter(task => task.status === "running").length;
  const isOpen = shared.backgroundTasksSheetOpen;

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-pressed={isOpen}
          aria-label={t("sessions:wakeup.toggleSidebar")}
          onClick={() => shared.setBackgroundTasksSheetOpen(previous => {
            const next = !previous;
            if (next) {
              shared.setDiffSheetOpen(false);
              shared.setBrowserSheetOpen(false);
            }
            return next;
          })}
          className={cn(
            "relative text-muted-foreground hover:text-foreground",
            isOpen && "bg-accent text-foreground",
          )}
        >
          <SquareTerminal className="size-icon" aria-hidden="true" />
          {runningCount > 0 && (
            <span
              aria-hidden="true"
              className="absolute end-1 top-1 size-1.5 rounded-full bg-status-warning motion-safe:animate-pulse"
            />
          )}
        </Button>
      </TooltipTrigger>
      <TooltipContent>{t("sessions:wakeup.toggleSidebar")}</TooltipContent>
    </Tooltip>
  );
}

export function BackgroundTaskOutputPanel({
  tasks,
  selectedTaskId,
  onSelectTask,
  output,
  loading = false,
  error = null,
  stopping = false,
  expanded = false,
  onToggleExpand,
  onRefresh,
  onStopTask,
  onClose,
}: {
  tasks: readonly SessionBackgroundTaskView[];
  selectedTaskId: string | null;
  onSelectTask: (taskId: string) => void;
  output: BackgroundTaskOutputSnapshot | null;
  loading?: boolean;
  error?: string | null;
  stopping?: boolean;
  expanded?: boolean;
  onToggleExpand?: () => void;
  onRefresh?: () => void;
  onStopTask?: (taskId: string) => void;
  onClose?: () => void;
}) {
  const { t } = useTranslation();
  const [listOpen, setListOpen] = useState(true);
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<number | undefined>(undefined);

  useEffect(() => () => {
    if (copyTimerRef.current !== undefined) window.clearTimeout(copyTimerRef.current);
  }, []);

  const orderedTasks = useMemo(() => sortBackgroundTasks(tasks), [tasks]);
  const activeTask = orderedTasks.find(item => item.taskId === selectedTaskId) ?? orderedTasks[0];
  const activeTitle = activeTask?.label || output?.label || activeTask?.command || output?.command || t("sessions:wakeup.backgroundTasksTitle");
  const activeCommand = output?.command || activeTask?.command || "";
  const isRunning = (output?.status ?? activeTask?.status) === "running";
  const outputLines = useMemo(() => buildOutputLines(output), [output]);

  async function handleCopyCommand() {
    if (!activeCommand || !navigator.clipboard?.writeText) return;
    try {
      await navigator.clipboard.writeText(activeCommand);
      setCopied(true);
      if (copyTimerRef.current !== undefined) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard unavailable.
    }
  }

  return (
    <aside
      aria-label={t("sessions:wakeup.backgroundOutputTitle")}
      data-slot="background-tasks-sidebar"
      className={cn(
        "fixed inset-y-0 end-0 z-40 flex h-full w-full flex-col border-s border-separator bg-background shadow-(--shadow-overlay) md:static md:z-auto md:shrink-0 md:shadow-none",
        expanded
          ? "max-w-4xl md:w-[760px] xl:w-[880px]"
          : listOpen
            ? "max-w-2xl md:w-[580px] xl:w-[680px]"
            : "max-w-lg md:w-[460px] xl:w-[520px]",
      )}
    >
      {/* Top tab bar aligned with SessionCanvas header (40px) */}
      <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-separator px-2.5">
        <div className="inline-flex h-7 max-w-[300px] min-w-0 items-center gap-1.5 rounded-lg bg-muted/80 px-2.5 text-[13px] font-medium text-foreground">
          {activeTask ? <TaskStatusGlyph status={activeTask.status} /> : <SquareTerminal className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />}
          <span className="min-w-0 truncate" title={activeTitle}>{activeTitle}</span>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {onToggleExpand && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  className="size-7 text-muted-foreground hover:text-foreground"
                  aria-label={expanded ? t("sessions:wakeup.restorePanel") : t("sessions:wakeup.expandPanel")}
                  onClick={onToggleExpand}
                >
                  {expanded
                    ? <Minimize2 className="size-3.5" aria-hidden="true" />
                    : <Maximize2 className="size-3.5" aria-hidden="true" />}
                </Button>
              </TooltipTrigger>
              <TooltipContent>{expanded ? t("sessions:wakeup.restorePanel") : t("sessions:wakeup.expandPanel")}</TooltipContent>
            </Tooltip>
          )}
          {onClose && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  className="size-7 text-muted-foreground hover:text-foreground"
                  aria-label={t("common:close")}
                  onClick={onClose}
                >
                  <X className="size-3.5" aria-hidden="true" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>{t("common:close")}</TooltipContent>
            </Tooltip>
          )}
        </div>
      </div>

      {/* Sub-header: title + running controls + right task-list toggle */}
      <div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-separator px-4">
        <h2 className="min-w-0 truncate text-sm font-medium text-foreground">
          {t("sessions:wakeup.backgroundOutputTitle")}
        </h2>
        <div className="flex shrink-0 items-center gap-1.5">
          {isRunning && activeTask && onStopTask && (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={stopping}
              className="h-7 gap-1 px-2 text-xs text-muted-foreground hover:text-status-danger"
              onClick={() => onStopTask(activeTask.taskId)}
            >
              <Square className="size-2.5" aria-hidden="true" />
              {t("sessions:wakeup.stop")}
            </Button>
          )}
          {onRefresh && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  disabled={loading}
                  className="size-7 text-muted-foreground hover:text-foreground"
                  aria-label={t("sessions:wakeup.refreshLog")}
                  onClick={onRefresh}
                >
                  <RefreshCw className={cn("size-3.5", loading && "motion-safe:animate-spin")} aria-hidden="true" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>{t("sessions:wakeup.refreshLog")}</TooltipContent>
            </Tooltip>
          )}
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                type="button"
                variant="outline"
                size="icon-sm"
                aria-pressed={listOpen}
                aria-label={t("sessions:wakeup.toggleTaskList")}
                onClick={() => setListOpen(prev => !prev)}
                className={cn(
                  "size-7 rounded-full border-border/80 bg-background text-muted-foreground shadow-none hover:bg-muted hover:text-foreground",
                  listOpen && "bg-muted/70 text-foreground",
                )}
              >
                <List className="size-3.5" aria-hidden="true" />
              </Button>
            </TooltipTrigger>
            <TooltipContent>{t("sessions:wakeup.toggleTaskList")}</TooltipContent>
          </Tooltip>
        </div>
      </div>

      {/* Split body: output viewer on the left, toggleable task list on the right */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        <div className="flex min-w-0 flex-1 flex-col overflow-hidden bg-background">
          {activeCommand && (
            <div className="flex shrink-0 items-center gap-2 border-b border-separator px-4 py-2.5">
              <code
                className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap font-mono text-[0.8125rem] leading-[1.4] font-medium text-foreground"
                title={activeCommand}
              >
                {activeCommand}
              </code>
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    className="size-7 shrink-0 text-muted-foreground hover:text-foreground"
                    aria-label={copied ? t("sessions:wakeup.copiedCommand") : t("sessions:wakeup.copyCommand")}
                    onClick={() => { void handleCopyCommand(); }}
                  >
                    {copied
                      ? <Check className="size-3.5 text-status-success" aria-hidden="true" />
                      : <Copy className="size-3.5" aria-hidden="true" />}
                  </Button>
                </TooltipTrigger>
                <TooltipContent>{copied ? t("sessions:wakeup.copiedCommand") : t("sessions:wakeup.copyCommand")}</TooltipContent>
              </Tooltip>
            </div>
          )}

          <div
            data-slot="background-task-output-lines"
            className="min-h-0 flex-1 overflow-auto overscroll-contain py-2.5 font-mono text-xs leading-[1.65]"
          >
            {orderedTasks.length === 0 ? (
              <p className="px-4 py-6 text-center font-sans text-xs text-muted-foreground">
                {t("sessions:wakeup.noTasks")}
              </p>
            ) : loading && !output ? (
              <p className="px-4 py-3 font-sans text-xs text-muted-foreground">
                {t("sessions:wakeup.loadingLog")}
              </p>
            ) : error ? (
              <p role="alert" className="px-4 py-3 font-sans text-xs text-status-danger">
                {error}
              </p>
            ) : outputLines.length === 0 ? (
              <p className="px-4 py-3 font-sans text-xs text-muted-foreground">
                {t("sessions:wakeup.emptyLog")}
              </p>
            ) : (
              <div className="min-w-0">
                {outputLines.map(line => (
                  <div
                    key={line.lineNumber}
                    className="flex min-w-0 items-baseline px-1 hover:bg-muted/35"
                  >
                    <span
                      aria-hidden="true"
                      className="w-11 shrink-0 select-none pe-3 text-right text-[0.75rem] text-muted-foreground/45 tabular-nums"
                    >
                      {line.lineNumber}
                    </span>
                    <span
                      className={cn(
                        "min-w-0 flex-1 whitespace-pre-wrap break-words pe-4",
                        line.isError ? "text-status-danger" : "text-foreground/90",
                      )}
                    >
                      {line.text || " "}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>

        {listOpen && (
          <div
            data-slot="background-task-list-rail"
            className="flex w-52 shrink-0 flex-col overflow-hidden border-s border-separator bg-background sm:w-56"
          >
            <div className="shrink-0 px-3 pt-3 pb-2 text-xs font-medium text-muted-foreground">
              {t("sessions:wakeup.backgroundTasksTitle")}
            </div>
            <div className="min-h-0 flex-1 space-y-0.5 overflow-y-auto overscroll-contain px-2 pb-3">
              {orderedTasks.map(task => {
                const selected = task.taskId === activeTask?.taskId;
                const label = task.label || task.command;
                return (
                  <button
                    key={task.taskId}
                    type="button"
                    aria-current={selected ? "true" : undefined}
                    onClick={() => onSelectTask(task.taskId)}
                    title={label}
                    className={cn(
                      "flex w-full min-w-0 items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[0.8125rem] leading-[1.4] transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
                      selected
                        ? "bg-accent font-medium text-foreground"
                        : "text-foreground/80 hover:bg-muted/60 hover:text-foreground",
                    )}
                  >
                    <TaskStatusGlyph status={task.status} />
                    <span className="min-w-0 flex-1 truncate">{label}</span>
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </div>
    </aside>
  );
}

export function WorkspaceBackgroundTasksSidebar({
  open,
  onClose,
  sessionId,
  tasks = [],
  selectedTaskId,
  onSelectTask,
}: {
  open: boolean;
  onClose: () => void;
  sessionId?: string;
  tasks?: readonly SessionBackgroundTaskView[];
  selectedTaskId: string | null;
  onSelectTask: (taskId: string | null) => void;
}) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const [outputState, setOutputState] = useState<{
    key: string;
    output: BackgroundTaskOutputSnapshot | null;
    loading: boolean;
    error: string | null;
  } | null>(null);
  const [stopping, setStopping] = useState(false);

  const orderedTasks = useMemo(() => sortBackgroundTasks(tasks), [tasks]);
  const activeTask = orderedTasks.find(item => item.taskId === selectedTaskId) ?? orderedTasks[0];
  const activeTaskId = activeTask?.taskId ?? null;
  const activeIsRunning = activeTask?.status === "running";
  const requestKey = open && sessionId && activeTaskId ? `${sessionId}:${activeTaskId}` : null;
  const output = requestKey && outputState?.key === requestKey ? outputState.output : null;
  const loading = Boolean(requestKey && (outputState?.key !== requestKey || outputState.loading));
  const error = requestKey && outputState?.key === requestKey ? outputState.error : null;

  useEffect(() => {
    if (!open || !sessionId || !activeTaskId || !requestKey) return;
    const controller = new AbortController();
    void getBackgroundTaskOutput(sessionId, activeTaskId, true, controller.signal)
      .then(snapshot => {
        if (!controller.signal.aborted) {
          setOutputState({ key: requestKey, output: snapshot, loading: false, error: null });
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setOutputState({ key: requestKey, output: null, loading: false, error: t("sessions:wakeup.logLoadFailed") });
        }
      });
    return () => controller.abort();
  }, [open, sessionId, activeTaskId, requestKey, t]);

  // Poll gently while the panel is open and viewing a running task.
  useEffect(() => {
    if (!open || !sessionId || !activeTaskId || !activeIsRunning || !requestKey) return;
    const timer = window.setInterval(() => {
      void getBackgroundTaskOutput(sessionId, activeTaskId, true)
        .then(snapshot => setOutputState({ key: requestKey, output: snapshot, loading: false, error: null }))
        .catch(() => undefined);
    }, 2500);
    return () => window.clearInterval(timer);
  }, [open, sessionId, activeTaskId, activeIsRunning, requestKey]);

  async function refreshOutput() {
    if (!sessionId || !activeTaskId || !requestKey) return;
    const currentKey = requestKey;
    setOutputState(previous => ({
      key: currentKey,
      output: previous?.key === currentKey ? previous.output : null,
      loading: true,
      error: null,
    }));
    try {
      const snapshot = await getBackgroundTaskOutput(sessionId, activeTaskId, true);
      setOutputState({ key: currentKey, output: snapshot, loading: false, error: null });
    } catch {
      setOutputState(previous => ({
        key: currentKey,
        output: previous?.key === currentKey ? previous.output : null,
        loading: false,
        error: t("sessions:wakeup.logLoadFailed"),
      }));
    }
  }

  async function handleStop(taskId: string) {
    if (!sessionId) return;
    setStopping(true);
    try {
      await stopBackgroundTask(sessionId, taskId);
      await refreshOutput();
    } finally {
      setStopping(false);
    }
  }

  if (!open) return null;

  return (
    <BackgroundTaskOutputPanel
      tasks={orderedTasks}
      selectedTaskId={activeTaskId}
      onSelectTask={taskId => onSelectTask(taskId)}
      output={output}
      loading={loading}
      error={error}
      stopping={stopping}
      expanded={expanded}
      onToggleExpand={() => setExpanded(prev => !prev)}
      onRefresh={() => { void refreshOutput(); }}
      onStopTask={taskId => { void handleStop(taskId); }}
      onClose={onClose}
    />
  );
}
