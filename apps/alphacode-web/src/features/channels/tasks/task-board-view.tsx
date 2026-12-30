import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  DndContext,
  DragOverlay,
  useDroppable,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragOverEvent,
  type DragStartEvent,
} from "@dnd-kit/core";
import {
  SortableContext,
  arrayMove,
  defaultAnimateLayoutChanges,
  useSortable,
  verticalListSortingStrategy,
  type AnimateLayoutChanges,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  CirclePause,
  CircleUser,
  EyeOff,
  GitBranch,
  GitPullRequest,
  Hash,
  Lock,
  MoreHorizontal,
  Plus,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type { Translate } from "@/i18n/instance";
import { useTranslation } from "@/i18n/react";
import type {
  ChannelAgentRecord,
  ChannelSummaryView,
  ChannelTaskPriority,
  ChannelTaskRecord,
  ChannelTaskStatus,
} from "../api";
import {
  SORT_FIELD_LABEL_KEYS,
  TASK_PRIORITY_LABEL_KEY,
  TASK_STATUSES,
  descriptionPreview,
  formatChannelLabel,
  formatRelativeTime,
  meaningfulRunSummary,
  type TaskBoardGrouping,
  type TaskCardProperties,
  type TaskSortField,
} from "./task-config";
import {
  ISSUE_DRAG_OVERLAY_CLASS,
  IssueCardPointerSensor,
  computeMoveAnchors,
  computeOptimisticPosition,
  createIssueDropAnimation,
  findColumnId,
  makeKanbanCollision,
  useBoardDragPan,
  useDragSettle,
} from "./task-dnd";
import { AgentAvatar, PriorityIcon, StatusIcon } from "./task-icons";
import { AssigneePicker, CardControl, PriorityPicker } from "./task-pickers";
import { TaskContextMenu } from "./task-context-menu";

export interface BoardMoveRequest {
  readonly taskId: string;
  readonly status?: ChannelTaskStatus;
  readonly assigneeAgentId?: string | null;
  readonly beforeId: string | null;
  readonly afterId: string | null;
  readonly position: number;
}

interface BoardGroup {
  readonly id: string;
  readonly title: string;
  readonly status?: ChannelTaskStatus;
  readonly parked?: boolean;
  readonly assignee?: ChannelAgentRecord | null;
  readonly channel?: ChannelSummaryView;
}

function buildBoardGroups(
  grouping: TaskBoardGrouping,
  visibleStatuses: readonly ChannelTaskStatus[],
  agents: readonly ChannelAgentRecord[],
  channels: readonly ChannelSummaryView[],
  tasks: readonly ChannelTaskRecord[],
  t: Translate,
): BoardGroup[] {
  if (grouping === "status") {
    const visibleSet = new Set(visibleStatuses);
    return TASK_STATUSES.filter(s => visibleSet.has(s.status)).map(s => ({
      id: `status:${s.status}`,
      title: t(s.labelKey),
      status: s.status,
      parked: s.parked,
    }));
  }
  if (grouping === "assignee") {
    const groups: BoardGroup[] = [
      { id: "assignee:none", title: t("channels:tasks.unassigned"), assignee: null },
      ...agents.map(ag => ({
        id: `assignee:${ag.id}`,
        title: `@${ag.handle}`,
        assignee: ag,
      })),
    ];
    return groups;
  }
  const seen = new Set<string>();
  const groups: BoardGroup[] = [];
  for (const ch of channels) {
    seen.add(ch.id);
    groups.push({ id: `channel:${ch.id}`, title: formatChannelLabel(ch), channel: ch });
  }
  for (const task of tasks) {
    if (!seen.has(task.channelId)) {
      seen.add(task.channelId);
      groups.push({ id: `channel:${task.channelId}`, title: `#${task.channelId}` });
    }
  }
  return groups;
}

function taskGroupId(task: ChannelTaskRecord, grouping: TaskBoardGrouping): string {
  if (grouping === "status") return `status:${task.status}`;
  if (grouping === "assignee") return task.assigneeAgentId ? `assignee:${task.assigneeAgentId}` : "assignee:none";
  return `channel:${task.channelId}`;
}

function buildColumnMap(
  tasks: readonly ChannelTaskRecord[],
  groups: readonly BoardGroup[],
  grouping: TaskBoardGrouping,
): Record<string, string[]> {
  const cols: Record<string, string[]> = {};
  for (const g of groups) cols[g.id] = [];
  for (const task of tasks) {
    const gid = taskGroupId(task, grouping);
    cols[gid]?.push(task.id);
  }
  return cols;
}

const animateLayoutChanges: AnimateLayoutChanges = args => {
  if (args.isSorting || args.wasDragging) return false;
  return defaultAnimateLayoutChanges(args);
};

// ==================== BoardCardContent ====================

const TaskCardContent = memo(function TaskCardContent({
  task,
  assignee,
  channel,
  agents,
  cardProperties,
  grouping,
  isSelected,
  editable = true,
  onPriorityChange,
  onAssigneeChange,
}: {
  readonly task: ChannelTaskRecord;
  readonly assignee?: ChannelAgentRecord;
  readonly channel?: ChannelSummaryView;
  readonly agents: readonly ChannelAgentRecord[];
  readonly cardProperties: TaskCardProperties;
  readonly grouping: TaskBoardGrouping;
  readonly isSelected: boolean;
  readonly editable?: boolean;
  readonly onPriorityChange?: (priority: ChannelTaskPriority) => void;
  readonly onAssigneeChange?: (agentId: string | null) => void;
}) {
  const { t, i18n } = useTranslation();
  const showPriority = cardProperties.priority && task.priority !== "none";
  const descText = cardProperties.description ? descriptionPreview(task.description) : "";
  const showChannel = cardProperties.channel && grouping !== "channel" && Boolean(channel);
  const showWorktree = cardProperties.worktree && Boolean(task.worktreeBranch);
  const showPr = cardProperties.pr && Boolean(task.ghPrNumber);
  const runSummary = meaningfulRunSummary(task.runSummary);
  const showAssignee = cardProperties.assignee && grouping !== "assignee";
  const showMeta = showAssignee || cardProperties.updatedAt;

  return (
    <div
      className={cn(
        "rounded-lg border border-border/75 bg-card px-2.5 py-2.5 shadow-(--surface-shadow) transition-[border-color,background-color,box-shadow] duration-150",
        "group-hover/card:border-foreground/18",
        isSelected && "border-foreground/30 ring-2 ring-foreground/15",
      )}
    >
      {/* Row 1: Priority + Key + Live Working Shimmer */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          {showPriority &&
            (editable && onPriorityChange ? (
              <CardControl className="flex shrink-0">
                <PriorityPicker
                  value={task.priority}
                  onChange={onPriorityChange}
                  trigger={
                    <button
                      type="button"
                      aria-label={t("channels:tasks.board.priorityAria", { label: t(TASK_PRIORITY_LABEL_KEY[task.priority]) })}
                      title={t(TASK_PRIORITY_LABEL_KEY[task.priority])}
                      className="inline-flex size-5 cursor-pointer items-center justify-center rounded transition-colors hover:bg-muted"
                    >
                      <PriorityIcon priority={task.priority} className="size-3.5" />
                    </button>
                  }
                />
              </CardControl>
            ) : (
              <span className="inline-flex size-5 shrink-0 items-center justify-center">
                <PriorityIcon priority={task.priority} className="size-3.5" />
              </span>
            ))}
          <span className="truncate font-mono text-[11px] tabular-nums text-muted-foreground">
            {task.key}
          </span>
        </div>

        {assignee?.presence === "working" && (
          <span
            title={t("channels:tasks.board.agentWorkingTitle", { handle: assignee.handle })}
            className="inline-flex shrink-0 items-center gap-1 text-[10.5px] font-medium text-amber-600 dark:text-amber-400"
          >
            <span className="size-1.5 animate-pulse rounded-full bg-current" />
            <span>{t("channels:tasks.board.workingBadge")}</span>
          </span>
        )}
      </div>

      {/* Row 2: Title */}
      <p className="mt-1 line-clamp-2 text-[13px] leading-snug font-medium text-foreground">
        {task.title}
      </p>

      {/* Optional single-line description preview */}
      {descText && (
        <p className="mt-1 line-clamp-1 text-xs text-muted-foreground">{descText}</p>
      )}

      {/* Row 3: Optional quiet chips */}
      {(showChannel || showWorktree || showPr || runSummary) && (
        <div className="mt-2 flex flex-wrap items-center gap-1">
          {showChannel && channel && (
            <span className="inline-flex max-w-[140px] items-center gap-1 rounded-full bg-muted/70 px-1.5 py-0.5 text-[10.5px] text-muted-foreground">
              {channel.kind === "private" ? (
                <Lock className="size-2.5 shrink-0" aria-hidden="true" />
              ) : (
                <Hash className="size-2.5 shrink-0" aria-hidden="true" />
              )}
              <span className="truncate">{channel.kind === "private" ? channel.title : channel.slug}</span>
            </span>
          )}
          {showWorktree && (
            <span
              title={task.worktreePath ?? task.worktreeBranch}
              className="inline-flex max-w-[148px] items-center gap-1 rounded-full bg-muted/70 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground"
            >
              <GitBranch className="size-2.5 shrink-0" aria-hidden="true" />
              <span className="truncate">{task.worktreeBranch}</span>
            </span>
          )}
          {showPr && (
            <span className="inline-flex items-center gap-0.5 rounded-full bg-muted/70 px-1.5 py-0.5 font-mono text-[10px] text-foreground">
              <GitPullRequest className="size-2.5 shrink-0" aria-hidden="true" />
              <span>#{task.ghPrNumber}</span>
            </span>
          )}
          {runSummary && (
            <span className="max-w-full truncate rounded-full bg-muted/70 px-1.5 py-0.5 text-[10.5px] text-muted-foreground">
              {runSummary}
            </span>
          )}
        </div>
      )}

      {/* Row 4: Meta Footer */}
      {showMeta && (
        <div className="mt-2.5 flex items-center justify-between gap-2">
          {showAssignee ? (
            editable && onAssigneeChange ? (
              <CardControl className="min-w-0">
                <AssigneePicker
                  value={task.assigneeAgentId ?? null}
                  agents={agents}
                  onChange={onAssigneeChange}
                  trigger={
                    <button
                      type="button"
                      aria-label={assignee ? t("channels:tasks.board.assigneeAria", { handle: assignee.handle }) : t("channels:tasks.board.assignAssigneeAria")}
                      className="-ml-1 inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-md px-1 py-0.5 text-xs transition-colors hover:bg-muted/80"
                    >
                      {assignee ? (
                        <>
                          <AgentAvatar agent={assignee} size="xs" />
                          <span className="truncate font-mono text-[11px] text-foreground/90">
                            @{assignee.handle}
                          </span>
                        </>
                      ) : (
                        <>
                          <CircleUser className="size-3.5 text-muted-foreground/60" aria-hidden="true" />
                          <span className="text-[11px] text-muted-foreground/75">{t("channels:tasks.unassigned")}</span>
                        </>
                      )}
                    </button>
                  }
                />
              </CardControl>
            ) : (
              <span className="inline-flex min-w-0 items-center gap-1.5 text-xs">
                {assignee ? (
                  <>
                    <AgentAvatar agent={assignee} size="xs" />
                    <span className="truncate font-mono text-[11px]">@{assignee.handle}</span>
                  </>
                ) : (
                  <span className="text-[11px] text-muted-foreground/75">{t("channels:tasks.unassigned")}</span>
                )}
              </span>
            )
          ) : (
            <span />
          )}

          {cardProperties.updatedAt && (
            <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground/80">
              {formatRelativeTime(task.updatedAt, t, i18n.language)}
            </span>
          )}
        </div>
      )}
    </div>
  );
});

// ==================== SortableBoardCard ====================

const SortableBoardCard = memo(function SortableBoardCard({
  task,
  assignee,
  channel,
  agents,
  cardProperties,
  grouping,
  isSelected,
  disableSorting,
  onSelect,
  onStatusChange,
  onPriorityChange,
  onAssigneeChange,
  onOpenChannel,
  onCopyKey,
  onRequestDelete,
}: {
  readonly task: ChannelTaskRecord;
  readonly assignee?: ChannelAgentRecord;
  readonly channel?: ChannelSummaryView;
  readonly agents: readonly ChannelAgentRecord[];
  readonly cardProperties: TaskCardProperties;
  readonly grouping: TaskBoardGrouping;
  readonly isSelected: boolean;
  readonly disableSorting: boolean;
  readonly onSelect: () => void;
  readonly onStatusChange: (status: ChannelTaskStatus) => void;
  readonly onPriorityChange: (priority: ChannelTaskPriority) => void;
  readonly onAssigneeChange: (agentId: string | null) => void;
  readonly onOpenChannel: () => void;
  readonly onCopyKey: () => void;
  readonly onRequestDelete: () => void;
}) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: task.id,
    data: { status: task.status },
    animateLayoutChanges,
    disabled: disableSorting ? { droppable: true } : undefined,
  });

  const style = {
    transform: CSS.Transform.toString(transform),
    transition,
  };

  return (
    <TaskContextMenu
      task={task}
      agents={agents}
      onStatusChange={onStatusChange}
      onPriorityChange={onPriorityChange}
      onAssigneeChange={onAssigneeChange}
      onOpenChannel={onOpenChannel}
      onCopyKey={onCopyKey}
      onRequestDelete={onRequestDelete}
    >
      <article
        ref={setNodeRef}
        style={style}
        data-board-card=""
        data-task-id={task.id}
        {...attributes}
        {...listeners}
        onClick={onSelect}
        className={cn(
          "group/card cursor-pointer outline-none transition-opacity duration-150 focus-visible:ring-2 focus-visible:ring-ring",
          isDragging && "opacity-30",
        )}
      >
        <TaskCardContent
          task={task}
          assignee={assignee}
          channel={channel}
          agents={agents}
          cardProperties={cardProperties}
          grouping={grouping}
          isSelected={isSelected}
          onPriorityChange={onPriorityChange}
          onAssigneeChange={onAssigneeChange}
        />
      </article>
    </TaskContextMenu>
  );
});

// ==================== BoardColumn ====================

const BoardColumn = memo(function BoardColumn({
  group,
  issueIds,
  taskMap,
  agentById,
  channelById,
  agents,
  cardProperties,
  grouping,
  selectedTaskId,
  sortLockedLabel,
  canHideColumn,
  onHideColumn,
  onCreateInStatus,
  onSelectTask,
  onStatusChange,
  onPriorityChange,
  onAssigneeChange,
  onOpenChannel,
  onCopyKey,
  onRequestDelete,
}: {
  readonly group: BoardGroup;
  readonly issueIds: readonly string[];
  readonly taskMap: ReadonlyMap<string, ChannelTaskRecord>;
  readonly agentById: ReadonlyMap<string, ChannelAgentRecord>;
  readonly channelById: ReadonlyMap<string, ChannelSummaryView>;
  readonly agents: readonly ChannelAgentRecord[];
  readonly cardProperties: TaskCardProperties;
  readonly grouping: TaskBoardGrouping;
  readonly selectedTaskId: string | null;
  readonly sortLockedLabel: string | null;
  readonly canHideColumn: boolean;
  readonly onHideColumn?: () => void;
  readonly onCreateInStatus: (status: ChannelTaskStatus) => void;
  readonly onSelectTask: (taskId: string) => void;
  readonly onStatusChange: (taskId: string, status: ChannelTaskStatus) => void;
  readonly onPriorityChange: (taskId: string, priority: ChannelTaskPriority) => void;
  readonly onAssigneeChange: (taskId: string, agentId: string | null) => void;
  readonly onOpenChannel: (task: ChannelTaskRecord) => void;
  readonly onCopyKey: (task: ChannelTaskRecord) => void;
  readonly onRequestDelete: (task: ChannelTaskRecord) => void;
}) {
  const { t } = useTranslation();
  const { setNodeRef, isOver } = useDroppable({ id: group.id });
  const items = useMemo(
    () => issueIds.flatMap(id => {
      const t = taskMap.get(id);
      return t ? [t] : [];
    }),
    [issueIds, taskMap],
  );

  return (
    <section
      data-kanban-col={group.status ?? group.id}
      className="flex min-h-0 w-[280px] shrink-0 flex-col rounded-xl bg-muted/45 p-2 md:min-w-[272px] md:flex-1 md:max-w-[360px]"
    >
      {/* Column Header */}
      <div className="mb-2 flex shrink-0 items-center justify-between gap-2 px-1.5 pt-0.5">
        <div className="flex min-w-0 items-center gap-2">
          <span className="inline-flex min-w-0 items-center gap-1.5 text-xs font-semibold text-foreground">
            {group.status ? (
              <StatusIcon status={group.status} className="size-3.5" />
            ) : group.assignee ? (
              <AgentAvatar agent={group.assignee} size="xs" />
            ) : group.assignee === null ? (
              <CircleUser className="size-3.5 text-muted-foreground" aria-hidden="true" />
            ) : group.channel?.kind === "private" ? (
              <Lock className="size-3.5 text-muted-foreground" aria-hidden="true" />
            ) : (
              <Hash className="size-3.5 text-muted-foreground" aria-hidden="true" />
            )}
            <span className="truncate">{group.title}</span>
            {group.parked && (
              <span title={t("channels:tasks.board.parkedTooltip")}>
                <CirclePause className="size-3 shrink-0 text-muted-foreground/70" aria-hidden="true" />
              </span>
            )}
          </span>
          <span className="text-xs tabular-nums text-muted-foreground">{items.length}</span>
        </div>

        <div className="flex shrink-0 items-center gap-0.5">
          {group.status && canHideColumn && onHideColumn && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label={t("channels:tasks.board.columnMoreAria", { title: group.title })}
                  className="text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100 hover:text-foreground focus-visible:opacity-100 data-[state=open]:opacity-100"
                >
                  <MoreHorizontal className="size-3.5" aria-hidden="true" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem onSelect={onHideColumn}>
                  <EyeOff className="size-3.5" aria-hidden="true" />
                  <span>{t("channels:tasks.board.hideColumn")}</span>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          )}
          {group.status && (
            <Button
              variant="ghost"
              size="icon-xs"
              onClick={() => {
                if (group.status) onCreateInStatus(group.status);
              }}
              aria-label={t("channels:tasks.board.createInColumnAria", { title: group.title })}
              title={t("channels:tasks.board.createInColumnAria", { title: group.title })}
              className="text-muted-foreground hover:text-foreground"
            >
              <Plus className="size-3.5" aria-hidden="true" />
            </Button>
          )}
        </div>
      </div>

      {/* Droppable Scroll Area */}
      <div className="relative flex min-h-[160px] flex-1 flex-col">
        {isOver && sortLockedLabel && (
          <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center rounded-lg bg-background/45">
            <span className="rounded-md border border-border bg-popover px-2.5 py-1 text-xs font-medium text-popover-foreground shadow-(--surface-shadow)">
              {t("channels:tasks.board.autoSortedBy", { label: sortLockedLabel })}
            </span>
          </div>
        )}
        <div
          ref={setNodeRef}
          className={cn(
            "flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto overscroll-contain rounded-lg p-1 transition-colors duration-150",
            isOver && "bg-accent/65",
          )}
        >
          {items.length === 0 ? (
            <p className="py-8 text-center text-xs text-muted-foreground/65 select-none">
              {t("channels:tasks.board.noTasks")}
            </p>
          ) : (
            <SortableContext items={[...issueIds]} strategy={verticalListSortingStrategy}>
              {items.map(task => (
                <SortableBoardCard
                  key={task.id}
                  task={task}
                  assignee={task.assigneeAgentId ? agentById.get(task.assigneeAgentId) : undefined}
                  channel={channelById.get(task.channelId)}
                  agents={agents}
                  cardProperties={cardProperties}
                  grouping={grouping}
                  isSelected={selectedTaskId === task.id}
                  disableSorting={Boolean(sortLockedLabel)}
                  onSelect={() => onSelectTask(task.id)}
                  onStatusChange={status => onStatusChange(task.id, status)}
                  onPriorityChange={priority => onPriorityChange(task.id, priority)}
                  onAssigneeChange={agentId => onAssigneeChange(task.id, agentId)}
                  onOpenChannel={() => onOpenChannel(task)}
                  onCopyKey={() => onCopyKey(task)}
                  onRequestDelete={() => onRequestDelete(task)}
                />
              ))}
            </SortableContext>
          )}
        </div>
      </div>
    </section>
  );
});

// ==================== TaskBoardView ====================

export function TaskBoardView({
  tasks,
  agents,
  channels,
  visibleStatuses,
  grouping,
  sortBy,
  cardProperties,
  selectedTaskId,
  peekOpen,
  onSelectTask,
  onCreateInStatus,
  onMoveTask,
  onStatusChange,
  onPriorityChange,
  onAssigneeChange,
  onHideStatus,
  onOpenChannel,
  onCopyKey,
  onRequestDelete,
}: {
  readonly tasks: readonly ChannelTaskRecord[];
  readonly agents: readonly ChannelAgentRecord[];
  readonly channels: readonly ChannelSummaryView[];
  readonly visibleStatuses: readonly ChannelTaskStatus[];
  readonly grouping: TaskBoardGrouping;
  readonly sortBy: TaskSortField;
  readonly cardProperties: TaskCardProperties;
  readonly selectedTaskId: string | null;
  readonly peekOpen: boolean;
  readonly onSelectTask: (taskId: string) => void;
  readonly onCreateInStatus: (status: ChannelTaskStatus) => void;
  readonly onMoveTask: (req: BoardMoveRequest, onSettled: () => void) => void;
  readonly onStatusChange: (taskId: string, status: ChannelTaskStatus) => void;
  readonly onPriorityChange: (taskId: string, priority: ChannelTaskPriority) => void;
  readonly onAssigneeChange: (taskId: string, agentId: string | null) => void;
  readonly onHideStatus: (status: ChannelTaskStatus) => void;
  readonly onOpenChannel: (task: ChannelTaskRecord) => void;
  readonly onCopyKey: (task: ChannelTaskRecord) => void;
  readonly onRequestDelete: (task: ChannelTaskRecord) => void;
}) {
  const { t } = useTranslation();
  const groups = useMemo(
    () => buildBoardGroups(grouping, visibleStatuses, agents, channels, tasks, t),
    [grouping, visibleStatuses, agents, channels, tasks, t],
  );
  const groupIds = useMemo(() => new Set(groups.map(g => g.id)), [groups]);
  const groupById = useMemo(() => new Map(groups.map(g => [g.id, g])), [groups]);
  const taskMap = useMemo(() => new Map(tasks.map(t => [t.id, t])), [tasks]);
  const agentById = useMemo(() => new Map(agents.map(a => [a.id, a])), [agents]);
  const channelById = useMemo(() => new Map(channels.map(c => [c.id, c])), [channels]);

  const {
    columns,
    setColumns,
    columnsRef,
    isDraggingRef,
    isSettlingRef,
    recentlyMovedRef,
    settleVersion,
    beginSettle,
  } = useDragSettle(() => buildColumnMap(tasks, groups, grouping));

  useEffect(() => {
    if (isDraggingRef.current || isSettlingRef.current) return;
    setColumns(buildColumnMap(tasks, groups, grouping));
  }, [tasks, groups, grouping, settleVersion, setColumns, isDraggingRef, isSettlingRef]);

  const [activeTaskId, setActiveTaskId] = useState<string | null>(null);
  const skipDropAnimationRef = useRef(false);
  const dropAnimation = useMemo(() => createIssueDropAnimation(skipDropAnimationRef), []);

  const sensors = useSensors(
    useSensor(IssueCardPointerSensor, {
      activationConstraint: { distance: 5 },
    }),
  );
  const collisionDetection = useMemo(() => makeKanbanCollision(groupIds), [groupIds]);
  const pan = useBoardDragPan<HTMLDivElement>();

  const sortLockedLabel = sortBy !== "position" ? t(SORT_FIELD_LABEL_KEYS[sortBy]) : null;
  const activeTask = activeTaskId ? taskMap.get(activeTaskId) : undefined;

  const handleDragStart = useCallback(
    (event: DragStartEvent) => {
      skipDropAnimationRef.current = false;
      isDraggingRef.current = true;
      setActiveTaskId(String(event.active.id));
    },
    [isDraggingRef],
  );

  const handleDragOver = useCallback(
    (event: DragOverEvent) => {
      if (sortBy !== "position" || grouping === "channel") return;
      const { active, over } = event;
      if (!over || recentlyMovedRef.current) return;

      const activeId = String(active.id);
      const overId = String(over.id);
      const cols = columnsRef.current;
      const activeCol = findColumnId(cols, activeId, groupIds);
      const overCol = findColumnId(cols, overId, groupIds);
      if (!activeCol || !overCol || activeCol === overCol) return;

      recentlyMovedRef.current = true;
      setColumns(prev => {
        const fromIds = (prev[activeCol] ?? []).filter(id => id !== activeId);
        const toIds = [...(prev[overCol] ?? []).filter(id => id !== activeId)];
        const overIndex = toIds.indexOf(overId);
        if (overIndex === -1) {
          toIds.push(activeId);
        } else {
          toIds.splice(overIndex, 0, activeId);
        }
        return { ...prev, [activeCol]: fromIds, [overCol]: toIds };
      });
    },
    [sortBy, grouping, groupIds, columnsRef, recentlyMovedRef, setColumns],
  );

  const handleDragEnd = useCallback(
    (event: DragEndEvent) => {
      const { active, over } = event;
      isDraggingRef.current = false;
      setActiveTaskId(null);

      if (!over || grouping === "channel") {
        skipDropAnimationRef.current = true;
        setColumns(buildColumnMap(tasks, groups, grouping));
        return;
      }

      const activeId = String(active.id);
      const overId = String(over.id);
      const currentTask = taskMap.get(activeId);
      if (!currentTask) return;

      const cols = columnsRef.current;
      const activeCol = findColumnId(cols, activeId, groupIds);
      const overCol = findColumnId(cols, overId, groupIds);
      if (!activeCol || !overCol) {
        skipDropAnimationRef.current = true;
        setColumns(buildColumnMap(tasks, groups, grouping));
        return;
      }

      const targetGroup = groupById.get(overCol);
      if (!targetGroup) return;

      // Cross-column move when sortBy !== "position"
      if (sortBy !== "position") {
        const unchanged =
          (targetGroup.status !== undefined && currentTask.status === targetGroup.status)
          || (targetGroup.assignee !== undefined
            && (currentTask.assigneeAgentId ?? null) === (targetGroup.assignee?.id ?? null));
        if (unchanged) {
          skipDropAnimationRef.current = true;
          setColumns(buildColumnMap(tasks, groups, grouping));
          return;
        }
        const targetIds = [...(cols[overCol] ?? []).filter(id => id !== activeId), activeId];
        setColumns(prev => ({
          ...prev,
          [activeCol]: (prev[activeCol] ?? []).filter(id => id !== activeId),
          [overCol]: targetIds,
        }));
        onMoveTask(
          {
            taskId: activeId,
            ...(targetGroup.status ? { status: targetGroup.status } : {}),
            ...(targetGroup.assignee !== undefined
              ? { assigneeAgentId: targetGroup.assignee?.id ?? null }
              : {}),
            beforeId: null,
            afterId: null,
            position: currentTask.position ?? 0,
          },
          beginSettle(),
        );
        return;
      }

      // Manual sort: compute final intra-column or cross-column order
      let finalIds = [...(cols[overCol] ?? [])];
      if (activeCol === overCol) {
        const oldIdx = finalIds.indexOf(activeId);
        const newIdx = finalIds.indexOf(overId);
        if (oldIdx !== -1 && newIdx !== -1 && oldIdx !== newIdx) {
          finalIds = arrayMove(finalIds, oldIdx, newIdx);
          setColumns(prev => ({ ...prev, [overCol]: finalIds }));
        }
      } else {
        const fromIds = (cols[activeCol] ?? []).filter(id => id !== activeId);
        finalIds = finalIds.filter(id => id !== activeId);
        const overIdx = finalIds.indexOf(overId);
        if (overIdx === -1) finalIds.push(activeId);
        else finalIds.splice(overIdx, 0, activeId);
        setColumns(prev => ({ ...prev, [activeCol]: fromIds, [overCol]: finalIds }));
      }

      const anchors = computeMoveAnchors(finalIds, activeId);
      const nextPos = computeOptimisticPosition(finalIds, activeId, taskMap);
      const groupChanged =
        (targetGroup.status !== undefined && currentTask.status !== targetGroup.status)
        || (targetGroup.assignee !== undefined
          && (currentTask.assigneeAgentId ?? null) !== (targetGroup.assignee?.id ?? null));

      if (!groupChanged && activeId === overId) {
        return;
      }

      onMoveTask(
        {
          taskId: activeId,
          ...(targetGroup.status && targetGroup.status !== currentTask.status
            ? { status: targetGroup.status }
            : {}),
          ...(targetGroup.assignee !== undefined
            && (currentTask.assigneeAgentId ?? null) !== (targetGroup.assignee?.id ?? null)
            ? { assigneeAgentId: targetGroup.assignee?.id ?? null }
            : {}),
          beforeId: anchors.beforeId,
          afterId: anchors.afterId,
          position: nextPos,
        },
        beginSettle(),
      );
    },
    [
      isDraggingRef,
      grouping,
      tasks,
      groups,
      taskMap,
      columnsRef,
      groupIds,
      groupById,
      sortBy,
      setColumns,
      onMoveTask,
      beginSettle,
    ],
  );

  const handleDragCancel = useCallback(() => {
    skipDropAnimationRef.current = true;
    isDraggingRef.current = false;
    setActiveTaskId(null);
    setColumns(buildColumnMap(tasks, groups, grouping));
  }, [isDraggingRef, setColumns, tasks, groups, grouping]);

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={collisionDetection}
      onDragStart={handleDragStart}
      onDragOver={handleDragOver}
      onDragEnd={handleDragEnd}
      onDragCancel={handleDragCancel}
    >
      <div
        ref={pan.ref}
        onPointerDown={pan.onPointerDown}
        onPointerMove={pan.onPointerMove}
        onPointerUp={pan.onPointerUp}
        onPointerCancel={pan.onPointerCancel}
        onLostPointerCapture={pan.onLostPointerCapture}
        data-board-scroller=""
        className={cn(
          "flex min-h-0 flex-1 gap-3 overflow-x-auto bg-background p-3",
          // Multica trailing spacer when side peek is open so the rightmost column scrolls clear of the floating panel
          peekOpen && "after:w-[468px] after:shrink-0 after:content-['']",
        )}
      >
        {groups.map(group => (
          <BoardColumn
            key={group.id}
            group={group}
            issueIds={columns[group.id] ?? []}
            taskMap={taskMap}
            agentById={agentById}
            channelById={channelById}
            agents={agents}
            cardProperties={cardProperties}
            grouping={grouping}
            selectedTaskId={selectedTaskId}
            sortLockedLabel={sortLockedLabel}
            canHideColumn={visibleStatuses.length > 1}
            onHideColumn={group.status ? () => { if (group.status) onHideStatus(group.status); } : undefined}
            onCreateInStatus={onCreateInStatus}
            onSelectTask={onSelectTask}
            onStatusChange={onStatusChange}
            onPriorityChange={onPriorityChange}
            onAssigneeChange={onAssigneeChange}
            onOpenChannel={onOpenChannel}
            onCopyKey={onCopyKey}
            onRequestDelete={onRequestDelete}
          />
        ))}
      </div>

      <DragOverlay dropAnimation={dropAnimation}>
        {activeTask ? (
          <div className={cn("w-[264px]", ISSUE_DRAG_OVERLAY_CLASS)}>
            <TaskCardContent
              task={activeTask}
              assignee={
                activeTask.assigneeAgentId ? agentById.get(activeTask.assigneeAgentId) : undefined
              }
              channel={channelById.get(activeTask.channelId)}
              agents={agents}
              cardProperties={cardProperties}
              grouping={grouping}
              isSelected={selectedTaskId === activeTask.id}
              editable={false}
            />
          </div>
        ) : null}
      </DragOverlay>
    </DndContext>
  );
}
