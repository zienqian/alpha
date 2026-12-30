import { useState } from "react";
import { ChevronDown, ChevronRight, CircleUser, GitPullRequest, Hash, Lock, Plus } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { useTranslation } from "@/i18n/react";
import type {
  ChannelAgentRecord,
  ChannelSummaryView,
  ChannelTaskPriority,
  ChannelTaskRecord,
  ChannelTaskStatus,
} from "../api";
import { TASK_PRIORITY_LABEL_KEY, TASK_STATUSES, formatRelativeTime } from "./task-config";
import { AgentAvatar, PriorityIcon, StatusIcon } from "./task-icons";
import { AssigneePicker, CardControl, PriorityPicker, StatusPicker } from "./task-pickers";
import { TaskContextMenu } from "./task-context-menu";

export function TaskListView({
  tasks,
  agents,
  channels,
  visibleStatuses,
  selectedTaskId,
  onSelectTask,
  onCreateInStatus,
  onStatusChange,
  onPriorityChange,
  onAssigneeChange,
  onOpenChannel,
  onCopyKey,
  onRequestDelete,
}: {
  readonly tasks: readonly ChannelTaskRecord[];
  readonly agents: readonly ChannelAgentRecord[];
  readonly channels: readonly ChannelSummaryView[];
  readonly visibleStatuses: readonly ChannelTaskStatus[];
  readonly selectedTaskId: string | null;
  readonly onSelectTask: (taskId: string) => void;
  readonly onCreateInStatus: (status: ChannelTaskStatus) => void;
  readonly onStatusChange: (taskId: string, status: ChannelTaskStatus) => void;
  readonly onPriorityChange: (taskId: string, priority: ChannelTaskPriority) => void;
  readonly onAssigneeChange: (taskId: string, agentId: string | null) => void;
  readonly onOpenChannel: (task: ChannelTaskRecord) => void;
  readonly onCopyKey: (task: ChannelTaskRecord) => void;
  readonly onRequestDelete: (task: ChannelTaskRecord) => void;
}) {
  const { t, i18n } = useTranslation();
  const [collapsed, setCollapsed] = useState<Partial<Record<ChannelTaskStatus, boolean>>>({});
  const visibleSet = new Set(visibleStatuses);
  const channelById = new Map(channels.map(c => [c.id, c]));
  const agentById = new Map(agents.map(a => [a.id, a]));

  return (
    <div className="min-h-0 flex-1 overflow-y-auto bg-background p-3">
      <div className="mx-auto flex max-w-5xl flex-col gap-3">
        {TASK_STATUSES.filter(g => visibleSet.has(g.status)).map(group => {
          const groupLabel = t(group.labelKey);
          const items = tasks.filter(t => t.status === group.status);
          const isCollapsed = Boolean(collapsed[group.status]);

          return (
            <section key={group.status} data-list-group={group.status}>
              <div className="flex h-9 items-center justify-between rounded-lg bg-muted/50 px-2.5">
                <button
                  type="button"
                  onClick={() => setCollapsed(prev => ({ ...prev, [group.status]: !prev[group.status] }))}
                  className="flex cursor-pointer items-center gap-2 text-xs font-semibold text-foreground"
                >
                  {isCollapsed ? (
                    <ChevronRight className="size-3.5 text-muted-foreground" aria-hidden="true" />
                  ) : (
                    <ChevronDown className="size-3.5 text-muted-foreground" aria-hidden="true" />
                  )}
                  <StatusIcon status={group.status} className="size-3.5" />
                  <span>{groupLabel}</span>
                  <span className="font-normal tabular-nums text-muted-foreground">{items.length}</span>
                </button>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  onClick={() => onCreateInStatus(group.status)}
                  aria-label={t("channels:tasks.board.createInColumnAria", { title: groupLabel })}
                  className="text-muted-foreground hover:text-foreground"
                >
                  <Plus className="size-3.5" aria-hidden="true" />
                </Button>
              </div>

              {!isCollapsed && (
                <div className="mt-0.5 divide-y divide-separator/70">
                  {items.length === 0 ? (
                    <div className="px-4 py-3 text-xs text-muted-foreground/65">{t("channels:tasks.board.noTasks")}</div>
                  ) : (
                    items.map(task => {
                      const assignee = task.assigneeAgentId ? agentById.get(task.assigneeAgentId) : undefined;
                      const channel = channelById.get(task.channelId);
                      const isSelected = selectedTaskId === task.id;
                      return (
                        <TaskContextMenu
                          key={task.id}
                          task={task}
                          agents={agents}
                          onStatusChange={status => onStatusChange(task.id, status)}
                          onPriorityChange={priority => onPriorityChange(task.id, priority)}
                          onAssigneeChange={agentId => onAssigneeChange(task.id, agentId)}
                          onOpenChannel={() => onOpenChannel(task)}
                          onCopyKey={() => onCopyKey(task)}
                          onRequestDelete={() => onRequestDelete(task)}
                        >
                          <div
                            onClick={() => onSelectTask(task.id)}
                            className={cn(
                              "flex h-10 cursor-pointer items-center gap-2.5 rounded-md px-2.5 text-xs transition-colors hover:bg-accent/45",
                              isSelected && "bg-accent/70",
                            )}
                          >
                            <CardControl className="flex shrink-0 items-center">
                              <PriorityPicker
                                value={task.priority}
                                onChange={next => onPriorityChange(task.id, next)}
                                trigger={
                                  <button
                                    type="button"
                                    aria-label={t("channels:tasks.board.priorityAria", { label: t(TASK_PRIORITY_LABEL_KEY[task.priority]) })}
                                    className="inline-flex size-6 cursor-pointer items-center justify-center rounded hover:bg-muted"
                                  >
                                    <PriorityIcon priority={task.priority} className="size-3.5" />
                                  </button>
                                }
                              />
                            </CardControl>

                            <CardControl className="flex shrink-0 items-center">
                              <StatusPicker
                                value={task.status}
                                onChange={next => onStatusChange(task.id, next)}
                                trigger={
                                  <button
                                    type="button"
                                    aria-label={t("channels:tasks.board.statusAria", { label: groupLabel })}
                                    className="inline-flex size-6 cursor-pointer items-center justify-center rounded hover:bg-muted"
                                  >
                                    <StatusIcon status={task.status} className="size-3.5" />
                                  </button>
                                }
                              />
                            </CardControl>

                            <span className="w-14 shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">
                              {task.key}
                            </span>

                            <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-foreground">
                              {task.title}
                            </span>

                            <div className="hidden shrink-0 items-center gap-1.5 sm:flex">
                              {channel && (
                                <span className="inline-flex max-w-[120px] items-center gap-1 rounded-full bg-muted/70 px-1.5 py-0.5 text-[10.5px] text-muted-foreground">
                                  {channel.kind === "private" ? (
                                    <Lock className="size-2.5 shrink-0" aria-hidden="true" />
                                  ) : (
                                    <Hash className="size-2.5 shrink-0" aria-hidden="true" />
                                  )}
                                  <span className="truncate">
                                    {channel.kind === "private" ? channel.title : channel.slug}
                                  </span>
                                </span>
                              )}
                              {task.ghPrNumber && (
                                <span className="inline-flex items-center gap-0.5 rounded-full bg-muted/70 px-1.5 py-0.5 font-mono text-[10px] text-foreground">
                                  <GitPullRequest className="size-2.5 shrink-0" aria-hidden="true" />
                                  <span>#{task.ghPrNumber}</span>
                                </span>
                              )}
                            </div>

                            <CardControl className="flex shrink-0 items-center">
                              <AssigneePicker
                                value={task.assigneeAgentId ?? null}
                                agents={agents}
                                onChange={next => onAssigneeChange(task.id, next)}
                                align="end"
                                trigger={
                                  <button
                                    type="button"
                                    aria-label={assignee ? t("channels:tasks.board.assigneeAria", { handle: assignee.handle }) : t("channels:tasks.board.assignAssigneeAria")}
                                    className="inline-flex h-6 cursor-pointer items-center gap-1.5 rounded-md px-1.5 hover:bg-muted"
                                  >
                                    {assignee ? (
                                      <>
                                        <AgentAvatar agent={assignee} size="xs" />
                                        <span className="hidden max-w-24 truncate font-mono text-[11px] md:inline">
                                          @{assignee.handle}
                                        </span>
                                      </>
                                    ) : (
                                      <CircleUser className="size-3.5 text-muted-foreground/60" aria-hidden="true" />
                                    )}
                                  </button>
                                }
                              />
                            </CardControl>

                            <span className="w-10 shrink-0 text-right text-[11px] tabular-nums text-muted-foreground/80">
                              {formatRelativeTime(task.updatedAt, t, i18n.language)}
                            </span>
                          </div>
                        </TaskContextMenu>
                      );
                    })
                  )}
                </div>
              )}
            </section>
          );
        })}
      </div>
    </div>
  );
}
