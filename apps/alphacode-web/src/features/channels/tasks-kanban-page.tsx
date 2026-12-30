import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router";
import {
  Check,
  CircleUser,
  Filter,
  Hash,
  ListTodo,
  Lock,
  Plus,
  RotateCcw,
  Search,
  X,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Skeleton } from "@/components/ui/skeleton";
import { useTranslation } from "@/i18n/react";
import {
  createKanbanTask,
  createTaskPr,
  deleteKanbanTask,
  fetchChannelThread,
  fetchChannelsState,
  initTaskWorktree,
  moveKanbanTask,
  sendChannelMessage,
  subscribeChannelsState,
  syncTaskPr,
  updateKanbanTask,
  type ChannelAgentRecord,
  type ChannelSummaryView,
  type ChannelTaskPriority,
  type ChannelTaskRecord,
  type ChannelTaskStatus,
  type ChannelThreadView,
  type ChannelsStateView,
} from "./api";
import {
  TASK_PRIORITIES,
  TASK_PRIORITY_LABEL_KEY,
  TASK_STATUSES,
  TASK_STATUS_LABEL_KEY,
  formatChannelLabel,
  isEditableEventTarget,
  loadViewPreferences,
  saveViewPreferences,
  sortTasks,
  type TaskViewPreferences,
} from "./tasks/task-config";
import { AgentAvatar, PriorityIcon } from "./tasks/task-icons";
import { CreateTaskDialog, type CreateTaskPayload } from "./tasks/create-task-dialog";
import { TaskBoardView, type BoardMoveRequest } from "./tasks/task-board-view";
import { TaskListView } from "./tasks/task-list-view";
import { TaskPeekPanel } from "./tasks/task-peek-panel";
import { TaskDisplayMenu } from "./tasks/task-display-menu";
import {
  DeleteTaskDialog,
  RunConfirmDialog,
  resolveRunConfirmIntent,
  type RunConfirmIntent,
} from "./tasks/task-dialogs";

const UNASSIGNED_FILTER = "__unassigned__";
const UNDO_TTL_MS = 8000;
const EMPTY_TASKS: readonly ChannelTaskRecord[] = [];
const EMPTY_AGENTS: readonly ChannelAgentRecord[] = [];
const EMPTY_CHANNELS: readonly ChannelSummaryView[] = [];

interface UndoEntry {
  readonly id: number;
  readonly message: string;
  readonly taskId: string;
  readonly previousPatch: {
    readonly status?: ChannelTaskStatus;
    readonly priority?: ChannelTaskPriority;
    readonly assigneeAgentId?: string | null;
    readonly position?: number;
  };
}

function BoardSkeleton() {
  return (
    <div className="flex min-h-0 flex-1 gap-3 overflow-hidden bg-background p-3">
      {[3, 2, 2, 1].map((cards, colIdx) => (
        <div
          key={colIdx}
          className="flex min-w-[272px] flex-1 flex-col rounded-xl bg-muted/45 p-2"
        >
          <div className="mb-2 flex h-6 items-center gap-2 px-1.5">
            <Skeleton className="size-3.5 rounded-full" />
            <Skeleton className="h-3.5 w-20" />
          </div>
          <div className="flex flex-col gap-2 px-0.5">
            {Array.from({ length: cards }).map((_, cardIdx) => (
              <div
                key={cardIdx}
                className="rounded-lg border border-border/75 bg-card px-2.5 py-3"
              >
                <Skeleton className="h-3 w-14" />
                <Skeleton className="mt-2 h-4 w-4/5" />
                <div className="mt-3 flex items-center justify-between">
                  <Skeleton className="h-4 w-16" />
                  <Skeleton className="h-3 w-8" />
                </div>
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

export function TasksKanbanPage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [state, setState] = useState<ChannelsStateView | null>(null);
  const [prefs, setPrefs] = useState<TaskViewPreferences>(() => loadViewPreferences());
  const [assigneeFilter, setAssigneeFilter] = useState<string>("all");
  const [priorityFilter, setPriorityFilter] = useState<ChannelTaskPriority | "all">("all");
  const [channelFilter, setChannelFilter] = useState<string>("all");
  const [workingOnly, setWorkingOnly] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [filterOpen, setFilterOpen] = useState(false);

  const [createOpen, setCreateOpen] = useState(false);
  const [createInitialStatus, setCreateInitialStatus] = useState<ChannelTaskStatus | undefined>(undefined);

  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [threadState, setThreadState] = useState<{
    readonly key: string;
    readonly view: ChannelThreadView | null;
  } | null>(null);
  const [gitBusy, setGitBusy] = useState(false);
  const [gitMessage, setGitMessage] = useState<string | null>(null);

  const [runConfirm, setRunConfirm] = useState<RunConfirmIntent | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<ChannelTaskRecord | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);

  const [undoEntry, setUndoEntry] = useState<UndoEntry | null>(null);
  const undoTimerRef = useRef<number | null>(null);
  const undoSeqRef = useRef(0);
  const hoveredCardIdRef = useRef<string | null>(null);

  useEffect(() => {
    saveViewPreferences(prefs);
  }, [prefs]);

  useEffect(() => {
    let active = true;
    void fetchChannelsState()
      .then(data => { if (active) setState(data); })
      .catch(() => undefined);
    const unsub = subscribeChannelsState(next => {
      if (active) setState(next);
    });
    return () => {
      active = false;
      unsub();
    };
  }, []);

  useEffect(() => {
    return () => {
      if (undoTimerRef.current !== null) window.clearTimeout(undoTimerRef.current);
    };
  }, []);

  const tasks = state?.tasks ?? EMPTY_TASKS;
  const agents = state?.agents ?? EMPTY_AGENTS;
  const channels = state?.channels ?? EMPTY_CHANNELS;
  const workingAgentIds = useMemo(
    () => new Set(agents.filter(a => a.presence === "working").map(a => a.id)),
    [agents],
  );

  const visibleStatuses = useMemo(() => {
    const hidden = new Set(prefs.hiddenStatuses);
    return TASK_STATUSES.map(s => s.status).filter(st => !hidden.has(st));
  }, [prefs.hiddenStatuses]);

  const filteredTasks = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const matched = tasks.filter(task => {
      if (assigneeFilter === UNASSIGNED_FILTER) {
        if (task.assigneeAgentId) return false;
      } else if (assigneeFilter !== "all" && task.assigneeAgentId !== assigneeFilter) {
        return false;
      }
      if (priorityFilter !== "all" && task.priority !== priorityFilter) return false;
      if (channelFilter !== "all" && task.channelId !== channelFilter) return false;
      if (workingOnly && (!task.assigneeAgentId || !workingAgentIds.has(task.assigneeAgentId))) {
        return false;
      }
      if (
        q
        && !task.title.toLowerCase().includes(q)
        && !task.key.toLowerCase().includes(q)
        && !(task.description ?? "").toLowerCase().includes(q)
      ) {
        return false;
      }
      return true;
    });
    return sortTasks(matched, prefs.sortBy, prefs.sortDirection);
  }, [tasks, assigneeFilter, priorityFilter, channelFilter, workingOnly, workingAgentIds, searchQuery, prefs.sortBy, prefs.sortDirection]);

  const orderedTaskIds = useMemo(() => {
    const ids: string[] = [];
    for (const status of visibleStatuses) {
      for (const task of filteredTasks) {
        if (task.status === status) ids.push(task.id);
      }
    }
    return ids;
  }, [filteredTasks, visibleStatuses]);

  const selectedIndex = selectedTaskId ? orderedTaskIds.indexOf(selectedTaskId) : -1;
  const selectedTask: ChannelTaskRecord | undefined = useMemo(
    () => (selectedTaskId ? tasks.find(t => t.id === selectedTaskId) : undefined),
    [tasks, selectedTaskId],
  );

  const selectedTaskChannelId = selectedTask?.channelId;
  const selectedTaskThreadRootId = selectedTask?.threadRootId;
  const threadKey =
    selectedTask && selectedTaskChannelId && selectedTaskThreadRootId
      ? `${selectedTask.id}:${selectedTaskChannelId}:${selectedTaskThreadRootId}`
      : null;
  const threadView = threadKey && threadState?.key === threadKey ? threadState.view : null;

  useEffect(() => {
    if (!threadKey || !selectedTaskChannelId || !selectedTaskThreadRootId) return;
    let active = true;
    void fetchChannelThread(selectedTaskChannelId, selectedTaskThreadRootId)
      .then(view => { if (active) setThreadState({ key: threadKey, view }); })
      .catch(() => { if (active) setThreadState({ key: threadKey, view: null }); });
    return () => { active = false; };
  }, [threadKey, selectedTaskChannelId, selectedTaskThreadRootId, state?.sequence]);

  const pushUndo = useCallback((entry: Omit<UndoEntry, "id">) => {
    if (undoTimerRef.current !== null) window.clearTimeout(undoTimerRef.current);
    const id = ++undoSeqRef.current;
    setUndoEntry({ ...entry, id });
    undoTimerRef.current = window.setTimeout(() => {
      setUndoEntry(curr => (curr?.id === id ? null : curr));
    }, UNDO_TTL_MS);
  }, []);

  const applyUpdateDirect = useCallback(
    async (
      taskId: string,
      patch: {
        readonly status?: ChannelTaskStatus;
        readonly priority?: ChannelTaskPriority;
        readonly position?: number;
        readonly assigneeAgentId?: string | null;
        readonly title?: string;
        readonly description?: string;
        readonly noStart?: boolean;
      },
      undoLabel?: string,
    ) => {
      const prevState = state;
      const existing = prevState?.tasks.find(t => t.id === taskId);
      if (prevState) {
        setState({
          ...prevState,
          tasks: prevState.tasks.map(t => {
            if (t.id !== taskId) return t;
            const nextAssignee =
              patch.assigneeAgentId === undefined
                ? t.assigneeAgentId
                : patch.assigneeAgentId === null
                  ? undefined
                  : patch.assigneeAgentId;
            return {
              ...t,
              ...(patch.status !== undefined ? { status: patch.status } : {}),
              ...(patch.priority !== undefined ? { priority: patch.priority } : {}),
              ...(patch.position !== undefined ? { position: patch.position } : {}),
              ...(patch.title !== undefined ? { title: patch.title } : {}),
              ...(patch.description !== undefined ? { description: patch.description } : {}),
              assigneeAgentId: nextAssignee,
            };
          }),
        });
      }
      try {
        const res = await updateKanbanTask(taskId, patch);
        setState(res.state);
        if (undoLabel && existing) {
          pushUndo({
            message: undoLabel,
            taskId,
            previousPatch: {
              ...(patch.status !== undefined ? { status: existing.status } : {}),
              ...(patch.priority !== undefined ? { priority: existing.priority } : {}),
              ...(patch.assigneeAgentId !== undefined
                ? { assigneeAgentId: existing.assigneeAgentId ?? null }
                : {}),
              ...(patch.position !== undefined ? { position: existing.position } : {}),
            },
          });
        }
      } catch {
        if (prevState) setState(prevState);
      }
    },
    [state, pushUndo],
  );

  const performUndo = useCallback(async () => {
    if (!undoEntry) return;
    const target = undoEntry;
    setUndoEntry(null);
    if (undoTimerRef.current !== null) {
      window.clearTimeout(undoTimerRef.current);
      undoTimerRef.current = null;
    }
    // Multica rule: undo NEVER triggers an agent run (noStart: true)
    await applyUpdateDirect(target.taskId, { ...target.previousPatch, noStart: true });
  }, [undoEntry, applyUpdateDirect]);

  const requestTaskUpdate = useCallback(
    (
      taskId: string,
      patch: {
        readonly status?: ChannelTaskStatus;
        readonly priority?: ChannelTaskPriority;
        readonly assigneeAgentId?: string | null;
        readonly title?: string;
        readonly description?: string;
      },
    ) => {
      const existing = tasks.find(t => t.id === taskId);
      if (existing) {
        const intent = resolveRunConfirmIntent(existing, patch, agents);
        if (intent) {
          setRunConfirm(intent);
          return;
        }
      }
      const label =
        patch.status && existing
          ? t("channels:tasks.undoMovedStatus", {
              key: existing.key,
              status: t(TASK_STATUS_LABEL_KEY[patch.status]),
            })
          : patch.priority && existing
            ? t("channels:tasks.undoUpdatedPriority", { key: existing.key })
            : patch.assigneeAgentId !== undefined && existing
              ? t("channels:tasks.undoUpdatedAssignee", { key: existing.key })
              : undefined;
      void applyUpdateDirect(taskId, patch, label);
    },
    [tasks, agents, applyUpdateDirect, t],
  );

  const applyMoveDirect = useCallback(
    async (req: BoardMoveRequest, onSettled: () => void, noStart?: boolean) => {
      const prevState = state;
      const existing = prevState?.tasks.find(t => t.id === req.taskId);
      if (prevState) {
        setState({
          ...prevState,
          tasks: prevState.tasks.map(t => {
            if (t.id !== req.taskId) return t;
            const nextAssignee =
              req.assigneeAgentId === undefined
                ? t.assigneeAgentId
                : req.assigneeAgentId === null
                  ? undefined
                  : req.assigneeAgentId;
            return {
              ...t,
              ...(req.status !== undefined ? { status: req.status } : {}),
              assigneeAgentId: nextAssignee,
              position: req.position,
            };
          }),
        });
      }
      try {
        const res = await moveKanbanTask(req.taskId, {
          ...(req.status !== undefined ? { status: req.status } : {}),
          ...(req.assigneeAgentId !== undefined ? { assigneeAgentId: req.assigneeAgentId } : {}),
          beforeId: req.beforeId,
          afterId: req.afterId,
          position: req.position,
          ...(noStart ? { noStart: true } : {}),
        });
        setState(res.state);
        if (existing) {
          const msg = req.status
            ? t("channels:tasks.undoMovedStatus", {
                key: existing.key,
                status: t(TASK_STATUS_LABEL_KEY[req.status]),
              })
            : t("channels:tasks.undoReordered", { key: existing.key });
          pushUndo({
            message: msg,
            taskId: req.taskId,
            previousPatch: {
              ...(req.status !== undefined ? { status: existing.status } : {}),
              ...(req.assigneeAgentId !== undefined
                ? { assigneeAgentId: existing.assigneeAgentId ?? null }
                : {}),
              position: existing.position,
            },
          });
        }
      } catch {
        if (prevState) setState(prevState);
      } finally {
        onSettled();
      }
    },
    [state, pushUndo, t],
  );

  const handleBoardMove = useCallback(
    (req: BoardMoveRequest, onSettled: () => void) => {
      const existing = tasks.find(t => t.id === req.taskId);
      if (existing) {
        const intent = resolveRunConfirmIntent(
          existing,
          {
            status: req.status,
            assigneeAgentId: req.assigneeAgentId,
            moveAnchors: {
              beforeId: req.beforeId,
              afterId: req.afterId,
              position: req.position,
            },
          },
          agents,
        );
        if (intent) {
          onSettled();
          setRunConfirm(intent);
          return;
        }
      }
      void applyMoveDirect(req, onSettled);
    },
    [tasks, agents, applyMoveDirect],
  );

  const handleRunConfirmDecision = useCallback(
    (decision: { readonly start: boolean; readonly moveToTodo?: boolean }) => {
      const current = runConfirm;
      setRunConfirm(null);
      if (!current) return;

      if (current.mode === "assign") {
        void applyUpdateDirect(
          current.task.id,
          {
            assigneeAgentId: current.agent.id,
            ...(current.targetStatus ? { status: current.targetStatus } : {}),
            ...(decision.start ? {} : { noStart: true }),
          },
          t("channels:tasks.undoAssigned", {
            key: current.task.key,
            handle: current.agent.handle,
          }),
        );
      } else if (current.mode === "assign-parked") {
        void applyUpdateDirect(
          current.task.id,
          {
            assigneeAgentId: current.agent.id,
            ...(decision.moveToTodo ? { status: "todo" } : {}),
            ...(decision.start ? {} : { noStart: true }),
          },
          decision.moveToTodo
            ? t("channels:tasks.undoMovedToTodoAndAssigned", {
                key: current.task.key,
                handle: current.agent.handle,
              })
            : t("channels:tasks.undoAssigned", {
                key: current.task.key,
                handle: current.agent.handle,
              }),
        );
      } else if (current.mode === "promote") {
        if (current.moveAnchors) {
          void applyMoveDirect(
            {
              taskId: current.task.id,
              status: current.targetStatus,
              beforeId: current.moveAnchors.beforeId,
              afterId: current.moveAnchors.afterId,
              position: current.moveAnchors.position,
            },
            () => undefined,
            !decision.start,
          );
        } else {
          void applyUpdateDirect(
            current.task.id,
            {
              status: current.targetStatus,
              ...(decision.start ? {} : { noStart: true }),
            },
            t("channels:tasks.undoMovedStatus", {
              key: current.task.key,
              status: t(TASK_STATUS_LABEL_KEY[current.targetStatus]),
            }),
          );
        }
      }
    },
    [runConfirm, applyUpdateDirect, applyMoveDirect, t],
  );

  const openCreateModal = useCallback((status?: ChannelTaskStatus) => {
    setCreateInitialStatus(status);
    setCreateOpen(true);
  }, []);

  // Global Multica shortcuts: C create, Esc close peek, Space hover-to-peek, J/K step, Cmd/Ctrl+Z undo
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing) return;
      if (createOpen || runConfirm || deleteTarget) return;

      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "z") {
        if (!isEditableEventTarget(e.target) && undoEntry) {
          e.preventDefault();
          void performUndo();
        }
        return;
      }

      if (e.metaKey || e.ctrlKey || e.altKey) return;

      if (e.key === "Escape") {
        if (selectedTaskId && !isEditableEventTarget(e.target)) {
          e.preventDefault();
          setSelectedTaskId(null);
        }
        return;
      }

      if (isEditableEventTarget(e.target)) return;

      if (e.key === "c" || e.key === "C") {
        e.preventDefault();
        openCreateModal("todo");
        return;
      }

      if (e.key === " " && hoveredCardIdRef.current) {
        const targetEl = e.target as HTMLElement | null;
        if (!targetEl?.closest("button, a, [role='button']")) {
          e.preventDefault();
          const hovered = hoveredCardIdRef.current;
          setSelectedTaskId(curr => (curr === hovered ? null : hovered));
          setGitMessage(null);
          return;
        }
      }

      if (selectedTaskId && selectedIndex !== -1) {
        if (e.key === "j" || e.key === "J") {
          const next = orderedTaskIds[selectedIndex + 1];
          if (next) {
            e.preventDefault();
            setSelectedTaskId(next);
            setGitMessage(null);
          }
        } else if (e.key === "k" || e.key === "K") {
          const prev = orderedTaskIds[selectedIndex - 1];
          if (prev) {
            e.preventDefault();
            setSelectedTaskId(prev);
            setGitMessage(null);
          }
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    createOpen,
    runConfirm,
    deleteTarget,
    undoEntry,
    performUndo,
    selectedTaskId,
    selectedIndex,
    orderedTaskIds,
    openCreateModal,
  ]);

  const activeFilterCount =
    (assigneeFilter !== "all" ? 1 : 0)
    + (priorityFilter !== "all" ? 1 : 0)
    + (channelFilter !== "all" ? 1 : 0)
    + (workingOnly ? 1 : 0);

  function clearFilters() {
    setAssigneeFilter("all");
    setPriorityFilter("all");
    setChannelFilter("all");
    setWorkingOnly(false);
    setSearchQuery("");
  }

  async function handleCreateTask(payload: CreateTaskPayload) {
    const res = await createKanbanTask(payload);
    setState(res.state);
    // Automatically unhide the status column if user created a task into a hidden column (e.g. Backlog)
    if (prefs.hiddenStatuses.includes(payload.status)) {
      setPrefs(prev => ({
        ...prev,
        hiddenStatuses: prev.hiddenStatuses.filter(s => s !== payload.status),
      }));
    }
  }

  async function handleConfirmDelete() {
    if (!deleteTarget || deleteBusy) return;
    setDeleteBusy(true);
    try {
      const res = await deleteKanbanTask(deleteTarget.id);
      setState(res.state);
      if (selectedTaskId === deleteTarget.id) {
        setSelectedTaskId(null);
      }
      setDeleteTarget(null);
    } finally {
      setDeleteBusy(false);
    }
  }

  async function handleInitWorktree(taskId: string) {
    if (gitBusy) return;
    setGitBusy(true);
    setGitMessage(null);
    try {
      const res = await initTaskWorktree(taskId);
      if (res.state) setState(res.state);
      setGitMessage(
        res.ok
          ? t("channels:tasks.worktreeInitialized", { branch: res.task?.worktreeBranch ?? "" })
          : (res.error ?? t("channels:tasks.worktreeInitFailed")),
      );
    } finally {
      setGitBusy(false);
    }
  }

  async function handleCreatePr(taskId: string) {
    if (gitBusy) return;
    setGitBusy(true);
    setGitMessage(null);
    try {
      const res = await createTaskPr(taskId);
      if (res.state) setState(res.state);
      setGitMessage(res.message);
    } finally {
      setGitBusy(false);
    }
  }

  async function handleSyncPr(taskId: string) {
    if (gitBusy) return;
    setGitBusy(true);
    setGitMessage(null);
    try {
      const res = await syncTaskPr(taskId);
      if (res.state) setState(res.state);
      setGitMessage(res.message);
    } finally {
      setGitBusy(false);
    }
  }

  async function handleTaskThreadReply(task: ChannelTaskRecord, content: string) {
    if (!task.threadRootId) return;
    const res = await sendChannelMessage(task.channelId, {
      content,
      threadRootId: task.threadRootId,
      taskId: task.id,
    });
    if (res.thread) {
      setThreadState({
        key: `${task.id}:${task.channelId}:${task.threadRootId}`,
        view: res.thread,
      });
    }
  }

  function handleOpenChannel(task: ChannelTaskRecord) {
    const base = `/channels/rooms/${encodeURIComponent(task.channelId)}`;
    const url = task.threadRootId
      ? `${base}?thread=${encodeURIComponent(task.threadRootId)}`
      : base;
    void navigate(url);
  }

  function handleCopyKey(task: ChannelTaskRecord) {
    void navigator.clipboard?.writeText(task.key).catch(() => undefined);
  }

  const activeAssigneeObj =
    assigneeFilter !== "all" && assigneeFilter !== UNASSIGNED_FILTER
      ? agents.find(a => a.id === assigneeFilter)
      : undefined;
  const activeChannelObj =
    channelFilter !== "all" ? channels.find(c => c.id === channelFilter) : undefined;
  const workingTaskCount = useMemo(
    () => tasks.filter(t => t.assigneeAgentId && workingAgentIds.has(t.assigneeAgentId)).length,
    [tasks, workingAgentIds],
  );

  return (
    <div
      id="channels-tasks-content"
      onPointerOver={e => {
        const card = (e.target as Element).closest<HTMLElement>("[data-task-id]");
        hoveredCardIdRef.current = card?.dataset.taskId ?? null;
      }}
      onPointerLeave={() => {
        hoveredCardIdRef.current = null;
      }}
      className="flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-background text-foreground"
    >
      {/* Single-Row Multica Page Header */}
      <header className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-border px-4">
        <div className="flex min-w-0 items-center gap-2">
          <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
            <ListTodo className="size-4 text-muted-foreground" aria-hidden="true" />
            <h1 className="truncate">{t("channels:tasks.pageTitle")}</h1>
          </div>

          {/* Filter Popover */}
          <Popover open={filterOpen} onOpenChange={setFilterOpen}>
            <PopoverTrigger asChild>
              <Button
                variant="ghost"
                size="sm"
                aria-label={activeFilterCount > 0 ? t("channels:tasks.filterAriaCount", { count: activeFilterCount }) : t("channels:tasks.filterAria")}
                className={cn(
                  "h-7 gap-1.5 px-2 text-xs text-muted-foreground hover:text-foreground",
                  activeFilterCount > 0 && "bg-accent/60 text-foreground",
                )}
              >
                <Filter className="size-3.5" aria-hidden="true" />
                <span>{t("channels:tasks.filter")}</span>
                {activeFilterCount > 0 && (
                  <span className="rounded bg-foreground/10 px-1 text-[10.5px] font-semibold tabular-nums text-foreground">
                    {activeFilterCount}
                  </span>
                )}
              </Button>
            </PopoverTrigger>
            <PopoverContent align="start" className="w-60 p-2">
              <div className="flex flex-col gap-3 text-xs">
                {/* Assignee */}
                <div>
                  <div className="mb-1 px-1.5 text-[11px] font-medium text-muted-foreground">{t("channels:tasks.assignee")}</div>
                  <div className="flex flex-col gap-0.5">
                    <button
                      type="button"
                      onClick={() => setAssigneeFilter("all")}
                      className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-accent"
                    >
                      <span className="flex-1">{t("channels:tasks.all")}</span>
                      {assigneeFilter === "all" && <Check className="size-3.5 text-muted-foreground" />}
                    </button>
                    <button
                      type="button"
                      onClick={() => setAssigneeFilter(UNASSIGNED_FILTER)}
                      className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-accent"
                    >
                      <CircleUser className="size-3.5 text-muted-foreground" aria-hidden="true" />
                      <span className="flex-1 text-muted-foreground">{t("channels:tasks.unassigned")}</span>
                      {assigneeFilter === UNASSIGNED_FILTER && <Check className="size-3.5 text-muted-foreground" />}
                    </button>
                    {agents.map(ag => (
                      <button
                        key={ag.id}
                        type="button"
                        onClick={() => setAssigneeFilter(ag.id)}
                        className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-accent"
                      >
                        <AgentAvatar agent={ag} size="xs" />
                        <span className="flex-1 truncate font-mono">@{ag.handle}</span>
                        {assigneeFilter === ag.id && <Check className="size-3.5 text-muted-foreground" />}
                      </button>
                    ))}
                  </div>
                </div>

                {/* Priority */}
                <div className="border-t border-separator pt-2">
                  <div className="mb-1 px-1.5 text-[11px] font-medium text-muted-foreground">{t("channels:tasks.priorityLabel")}</div>
                  <div className="flex flex-col gap-0.5">
                    <button
                      type="button"
                      onClick={() => setPriorityFilter("all")}
                      className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-accent"
                    >
                      <span className="flex-1">{t("channels:tasks.all")}</span>
                      {priorityFilter === "all" && <Check className="size-3.5 text-muted-foreground" />}
                    </button>
                    {TASK_PRIORITIES.map(p => (
                      <button
                        key={p.priority}
                        type="button"
                        onClick={() => setPriorityFilter(p.priority)}
                        className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-accent"
                      >
                        <PriorityIcon priority={p.priority} className="size-3.5" />
                        <span className="flex-1">{t(p.labelKey)}</span>
                        <span className="font-mono text-[10.5px] text-muted-foreground">{p.shortLabel}</span>
                        {priorityFilter === p.priority && <Check className="size-3.5 text-muted-foreground" />}
                      </button>
                    ))}
                  </div>
                </div>

                {/* Channel */}
                {channels.length > 0 && (
                  <div className="border-t border-separator pt-2">
                    <div className="mb-1 px-1.5 text-[11px] font-medium text-muted-foreground">{t("channels:tasks.channel")}</div>
                    <div className="flex max-h-36 flex-col gap-0.5 overflow-y-auto">
                      <button
                        type="button"
                        onClick={() => setChannelFilter("all")}
                        className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-accent"
                      >
                        <span className="flex-1">{t("channels:tasks.allChannels")}</span>
                        {channelFilter === "all" && <Check className="size-3.5 text-muted-foreground" />}
                      </button>
                      {channels.map(ch => (
                        <button
                          key={ch.id}
                          type="button"
                          onClick={() => setChannelFilter(ch.id)}
                          className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-accent"
                        >
                          {ch.kind === "private" ? (
                            <Lock className="size-3 text-muted-foreground" aria-hidden="true" />
                          ) : (
                            <Hash className="size-3 text-muted-foreground" aria-hidden="true" />
                          )}
                          <span className="flex-1 truncate">{formatChannelLabel(ch)}</span>
                          {channelFilter === ch.id && <Check className="size-3.5 text-muted-foreground" />}
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {activeFilterCount > 0 && (
                  <div className="border-t border-separator pt-2">
                    <Button
                      variant="ghost"
                      size="xs"
                      onClick={clearFilters}
                      className="w-full justify-center text-muted-foreground"
                    >
                      {t("channels:tasks.resetFilters")}
                    </Button>
                  </div>
                )}
              </div>
            </PopoverContent>
          </Popover>

          {/* Working Agents Chip (Multica WorkspaceAgentWorkingChip) */}
          {workingTaskCount > 0 && (
            <button
              type="button"
              aria-pressed={workingOnly}
              onClick={() => setWorkingOnly(v => !v)}
              className={cn(
                "hidden h-7 cursor-pointer items-center gap-1.5 rounded-md border px-2 text-xs transition-colors md:inline-flex",
                workingOnly
                  ? "border-amber-500/35 bg-amber-500/10 font-medium text-amber-700 dark:text-amber-300"
                  : "border-border bg-background text-muted-foreground hover:text-foreground",
              )}
            >
              <span className="size-1.5 animate-pulse rounded-full bg-amber-500" />
              <span className="tabular-nums">{t("channels:tasks.workingCount", { count: workingTaskCount })}</span>
            </button>
          )}
        </div>

        {/* Right Controls: Search + Display Menu + New Task */}
        <div className="flex shrink-0 items-center gap-1.5">
          <div className="relative hidden sm:block">
            <Search
              className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-muted-foreground/75"
              aria-hidden="true"
            />
            <input
              value={searchQuery}
              onChange={e => setSearchQuery(e.target.value)}
              placeholder={t("channels:tasks.searchPlaceholder")}
              aria-label={t("channels:tasks.searchAria")}
              className="h-7 w-44 rounded-md border border-border bg-muted/35 pr-6 pl-7 text-xs text-foreground outline-none transition-[border-color,background-color] duration-150 placeholder:text-muted-foreground/65 focus:border-foreground/30 focus:bg-background"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery("")}
                aria-label={t("channels:tasks.clearSearchAria")}
                className="absolute top-1/2 right-1.5 -translate-y-1/2 cursor-pointer rounded p-0.5 text-muted-foreground hover:text-foreground"
              >
                <X className="size-3" aria-hidden="true" />
              </button>
            )}
          </div>

          <TaskDisplayMenu prefs={prefs} onChange={setPrefs} />

          <Button
            size="sm"
            onClick={() => openCreateModal("todo")}
            className="h-7 gap-1 px-2.5 text-xs"
          >
            <Plus className="size-3.5" aria-hidden="true" />
            <span>{t("channels:tasks.newTask")}</span>
          </Button>
        </div>
      </header>

      {/* Active Filter Chips Bar */}
      {activeFilterCount > 0 && (
        <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-separator bg-background px-4 py-1.5 text-xs">
          {assigneeFilter !== "all" && (
            <span className="inline-flex h-6 items-center gap-1.5 rounded-md border border-border bg-muted/40 px-2">
              <span className="text-muted-foreground">{t("channels:tasks.assignee")}</span>
              <span className="font-mono font-medium">
                {assigneeFilter === UNASSIGNED_FILTER
                  ? t("channels:tasks.unassigned")
                  : activeAssigneeObj
                    ? `@${activeAssigneeObj.handle}`
                    : assigneeFilter}
              </span>
              <button
                type="button"
                onClick={() => setAssigneeFilter("all")}
                aria-label={t("channels:tasks.clearAssigneeFilterAria")}
                className="cursor-pointer text-muted-foreground hover:text-foreground"
              >
                <X className="size-3" />
              </button>
            </span>
          )}
          {priorityFilter !== "all" && (
            <span className="inline-flex h-6 items-center gap-1.5 rounded-md border border-border bg-muted/40 px-2">
              <span className="text-muted-foreground">{t("channels:tasks.priorityLabel")}</span>
              <PriorityIcon priority={priorityFilter} className="size-3" />
              <span className="font-medium">{t(TASK_PRIORITY_LABEL_KEY[priorityFilter])}</span>
              <button
                type="button"
                onClick={() => setPriorityFilter("all")}
                aria-label={t("channels:tasks.clearPriorityFilterAria")}
                className="cursor-pointer text-muted-foreground hover:text-foreground"
              >
                <X className="size-3" />
              </button>
            </span>
          )}
          {channelFilter !== "all" && (
            <span className="inline-flex h-6 items-center gap-1.5 rounded-md border border-border bg-muted/40 px-2">
              <span className="text-muted-foreground">{t("channels:tasks.channel")}</span>
              <span className="font-medium">
                {activeChannelObj ? formatChannelLabel(activeChannelObj) : channelFilter}
              </span>
              <button
                type="button"
                onClick={() => setChannelFilter("all")}
                aria-label={t("channels:tasks.clearChannelFilterAria")}
                className="cursor-pointer text-muted-foreground hover:text-foreground"
              >
                <X className="size-3" />
              </button>
            </span>
          )}
          {workingOnly && (
            <span className="inline-flex h-6 items-center gap-1.5 rounded-md border border-border bg-muted/40 px-2">
              <span className="font-medium">{t("channels:tasks.workingOnlyChip")}</span>
              <button
                type="button"
                onClick={() => setWorkingOnly(false)}
                aria-label={t("channels:tasks.clearWorkingFilterAria")}
                className="cursor-pointer text-muted-foreground hover:text-foreground"
              >
                <X className="size-3" />
              </button>
            </span>
          )}
          <button
            type="button"
            onClick={clearFilters}
            className="ml-1 cursor-pointer text-xs text-muted-foreground hover:text-foreground"
          >
            {t("channels:tasks.clearAllFilters")}
          </button>
        </div>
      )}

      {/* Surface + Floating Side Peek Host + Undo Toast */}
      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
        {!state ? (
          <BoardSkeleton />
        ) : tasks.length === 0 ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
            <div className="flex size-10 items-center justify-center rounded-xl border border-border bg-muted/40 text-muted-foreground">
              <ListTodo className="size-5" aria-hidden="true" />
            </div>
            <div className="space-y-1">
              <p className="text-sm font-medium text-foreground">{t("channels:tasks.emptyTitle")}</p>
              <p className="text-xs text-muted-foreground">{t("channels:tasks.emptyDescription")}</p>
            </div>
            <Button size="sm" onClick={() => openCreateModal("todo")} className="mt-1 h-8 gap-1.5 text-xs">
              <Plus className="size-3.5" aria-hidden="true" />
              <span>{t("channels:tasks.newTask")}</span>
            </Button>
          </div>
        ) : filteredTasks.length === 0 && (activeFilterCount > 0 || searchQuery.trim()) ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
            <p className="text-sm font-medium text-foreground">{t("channels:tasks.noMatchesTitle")}</p>
            <Button variant="outline" size="sm" onClick={clearFilters} className="h-7 text-xs">
              {t("channels:tasks.clearFiltersButton")}
            </Button>
          </div>
        ) : prefs.viewMode === "board" ? (
          <TaskBoardView
            tasks={filteredTasks}
            agents={agents}
            channels={channels}
            visibleStatuses={visibleStatuses}
            grouping={prefs.grouping}
            sortBy={prefs.sortBy}
            cardProperties={prefs.cardProperties}
            selectedTaskId={selectedTaskId}
            peekOpen={Boolean(selectedTask)}
            onSelectTask={taskId => {
              setSelectedTaskId(taskId);
              setGitMessage(null);
            }}
            onCreateInStatus={openCreateModal}
            onMoveTask={handleBoardMove}
            onStatusChange={(taskId, status) => requestTaskUpdate(taskId, { status })}
            onPriorityChange={(taskId, priority) => requestTaskUpdate(taskId, { priority })}
            onAssigneeChange={(taskId, assigneeAgentId) => requestTaskUpdate(taskId, { assigneeAgentId })}
            onHideStatus={status =>
              setPrefs(prev =>
                prev.hiddenStatuses.includes(status)
                  ? prev
                  : { ...prev, hiddenStatuses: [...prev.hiddenStatuses, status] },
              )
            }
            onOpenChannel={handleOpenChannel}
            onCopyKey={handleCopyKey}
            onRequestDelete={setDeleteTarget}
          />
        ) : (
          <TaskListView
            tasks={filteredTasks}
            agents={agents}
            channels={channels}
            visibleStatuses={visibleStatuses}
            selectedTaskId={selectedTaskId}
            onSelectTask={taskId => {
              setSelectedTaskId(taskId);
              setGitMessage(null);
            }}
            onCreateInStatus={openCreateModal}
            onStatusChange={(taskId, status) => requestTaskUpdate(taskId, { status })}
            onPriorityChange={(taskId, priority) => requestTaskUpdate(taskId, { priority })}
            onAssigneeChange={(taskId, assigneeAgentId) => requestTaskUpdate(taskId, { assigneeAgentId })}
            onOpenChannel={handleOpenChannel}
            onCopyKey={handleCopyKey}
            onRequestDelete={setDeleteTarget}
          />
        )}

        {/* Floating Side Peek Panel */}
        {selectedTask && (
          <TaskPeekPanel
            task={selectedTask}
            agents={agents}
            channels={channels}
            threadView={threadView}
            canPrev={selectedIndex > 0}
            canNext={selectedIndex !== -1 && selectedIndex < orderedTaskIds.length - 1}
            gitBusy={gitBusy}
            gitMessage={gitMessage}
            onPrev={() => {
              const prev = orderedTaskIds[selectedIndex - 1];
              if (prev) {
                setSelectedTaskId(prev);
                setGitMessage(null);
              }
            }}
            onNext={() => {
              const next = orderedTaskIds[selectedIndex + 1];
              if (next) {
                setSelectedTaskId(next);
                setGitMessage(null);
              }
            }}
            onClose={() => setSelectedTaskId(null)}
            onOpenChannel={() => handleOpenChannel(selectedTask)}
            onCopyKey={() => handleCopyKey(selectedTask)}
            onRequestDelete={() => setDeleteTarget(selectedTask)}
            onUpdateTask={patch => requestTaskUpdate(selectedTask.id, patch)}
            onInitWorktree={() => void handleInitWorktree(selectedTask.id)}
            onCreatePr={() => void handleCreatePr(selectedTask.id)}
            onSyncPr={() => void handleSyncPr(selectedTask.id)}
            onSendReply={content => handleTaskThreadReply(selectedTask, content)}
          />
        )}

        {/* 8-Second Multica Undo Toast (Cmd/Ctrl + Z) */}
        {undoEntry && (
          <div
            role="status"
            aria-live="polite"
            className="pointer-events-auto absolute bottom-4 left-1/2 z-40 flex -translate-x-1/2 items-center gap-3 rounded-lg border border-border bg-popover px-3 py-2 text-xs text-popover-foreground shadow-(--shadow-overlay) animate-in fade-in-0 slide-in-from-bottom-2 duration-150"
          >
            <span>{undoEntry.message}</span>
            <Button
              variant="outline"
              size="xs"
              onClick={() => void performUndo()}
              className="h-6 gap-1 px-2 text-[11px]"
            >
              <RotateCcw className="size-3" aria-hidden="true" />
              <span>{t("channels:tasks.undoButton")}</span>
              <kbd aria-hidden="true" className="hidden rounded bg-muted px-1 font-mono text-[9.5px] text-muted-foreground sm:inline">
                {t("channels:tasks.undoShortcut")}
              </kbd>
            </Button>
            <button
              type="button"
              aria-label={t("channels:tasks.closeToastAria")}
              onClick={() => setUndoEntry(null)}
              className="cursor-pointer text-muted-foreground hover:text-foreground"
            >
              <X className="size-3" />
            </button>
          </div>
        )}
      </div>

      {/* Dual-Mode Create Task Modal */}
      <CreateTaskDialog
        open={createOpen}
        initialStatus={createInitialStatus}
        channels={channels}
        agents={agents}
        onOpenChange={setCreateOpen}
        onSubmit={handleCreateTask}
      />

      {/* Agent Run Confirmation Gate */}
      <RunConfirmDialog
        intent={runConfirm}
        onCancel={() => setRunConfirm(null)}
        onConfirm={handleRunConfirmDecision}
      />

      {/* Delete Task Confirmation */}
      <DeleteTaskDialog
        task={deleteTarget}
        busy={deleteBusy}
        onCancel={() => setDeleteTarget(null)}
        onConfirm={() => void handleConfirmDelete()}
      />
    </div>
  );
}
