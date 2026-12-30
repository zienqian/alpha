import type { Translate } from "@/i18n/instance";
import type {
  ChannelAgentPresence,
  ChannelSummaryView,
  ChannelTaskPriority,
  ChannelTaskRecord,
  ChannelTaskStatus,
} from "../api";

export type TaskStatusCategory = "unstarted" | "started" | "done" | "closed";

export interface TaskStatusMeta {
  readonly status: ChannelTaskStatus;
  readonly labelKey: `channels:tasks.status.${ChannelTaskStatus}`;
  readonly category: TaskStatusCategory;
  readonly parked?: boolean;
  readonly defaultVisible?: boolean;
}

export const TASK_STATUSES: readonly TaskStatusMeta[] = [
  { status: "backlog", labelKey: "channels:tasks.status.backlog", category: "unstarted", parked: true, defaultVisible: false },
  { status: "todo", labelKey: "channels:tasks.status.todo", category: "unstarted", defaultVisible: true },
  { status: "in_progress", labelKey: "channels:tasks.status.in_progress", category: "started", defaultVisible: true },
  { status: "in_review", labelKey: "channels:tasks.status.in_review", category: "started", defaultVisible: true },
  { status: "blocked", labelKey: "channels:tasks.status.blocked", category: "started", defaultVisible: false },
  { status: "done", labelKey: "channels:tasks.status.done", category: "done", defaultVisible: true },
  { status: "cancelled", labelKey: "channels:tasks.status.cancelled", category: "closed", defaultVisible: false },
];

export const DEFAULT_VISIBLE_STATUSES: readonly ChannelTaskStatus[] = [
  "todo",
  "in_progress",
  "in_review",
  "done",
];

export const TASK_STATUS_LABEL_KEY: Record<ChannelTaskStatus, `channels:tasks.status.${ChannelTaskStatus}`> = {
  backlog: "channels:tasks.status.backlog",
  todo: "channels:tasks.status.todo",
  in_progress: "channels:tasks.status.in_progress",
  in_review: "channels:tasks.status.in_review",
  blocked: "channels:tasks.status.blocked",
  done: "channels:tasks.status.done",
  cancelled: "channels:tasks.status.cancelled",
};

export function isParkedStatus(status: ChannelTaskStatus): boolean {
  return status === "backlog";
}

export function isTerminalStatus(status: ChannelTaskStatus): boolean {
  return status === "done" || status === "cancelled";
}

export interface TaskPriorityMeta {
  readonly priority: ChannelTaskPriority;
  readonly labelKey: `channels:tasks.priority.${ChannelTaskPriority}`;
  readonly shortLabel: string;
}

/** Severity rank for sorting (urgent -> high -> medium -> low -> none). */
export const PRIORITY_SORT_ORDER: readonly ChannelTaskPriority[] = [
  "urgent",
  "P1",
  "P2",
  "P3",
  "none",
];

/** Menu display order (Multica convention: empty value first, then severity descending). */
export const TASK_PRIORITIES: readonly TaskPriorityMeta[] = [
  { priority: "none", labelKey: "channels:tasks.priority.none", shortLabel: "—" },
  { priority: "urgent", labelKey: "channels:tasks.priority.urgent", shortLabel: "P0" },
  { priority: "P1", labelKey: "channels:tasks.priority.P1", shortLabel: "P1" },
  { priority: "P2", labelKey: "channels:tasks.priority.P2", shortLabel: "P2" },
  { priority: "P3", labelKey: "channels:tasks.priority.P3", shortLabel: "P3" },
];

export const TASK_PRIORITY_LABEL_KEY: Record<ChannelTaskPriority, `channels:tasks.priority.${ChannelTaskPriority}`> = {
  urgent: "channels:tasks.priority.urgent",
  P1: "channels:tasks.priority.P1",
  P2: "channels:tasks.priority.P2",
  P3: "channels:tasks.priority.P3",
  none: "channels:tasks.priority.none",
};

export type TaskViewMode = "board" | "list";
export type TaskBoardGrouping = "status" | "assignee" | "channel";
export type TaskSortField = "position" | "priority" | "updated_at" | "created_at" | "title";
export type TaskSortDirection = "asc" | "desc";

export interface TaskCardProperties {
  readonly priority: boolean;
  readonly description: boolean;
  readonly channel: boolean;
  readonly assignee: boolean;
  readonly worktree: boolean;
  readonly pr: boolean;
  readonly updatedAt: boolean;
}

export const DEFAULT_CARD_PROPERTIES: TaskCardProperties = {
  priority: true,
  description: false,
  channel: true,
  assignee: true,
  worktree: true,
  pr: true,
  updatedAt: true,
};

export interface TaskViewPreferences {
  readonly viewMode: TaskViewMode;
  readonly grouping: TaskBoardGrouping;
  readonly sortBy: TaskSortField;
  readonly sortDirection: TaskSortDirection;
  readonly hiddenStatuses: readonly ChannelTaskStatus[];
  readonly cardProperties: TaskCardProperties;
}

export const DEFAULT_VIEW_PREFERENCES: TaskViewPreferences = {
  viewMode: "board",
  grouping: "status",
  sortBy: "position",
  sortDirection: "asc",
  hiddenStatuses: ["backlog", "blocked", "cancelled"],
  cardProperties: DEFAULT_CARD_PROPERTIES,
};

const VIEW_PREFS_KEY = "alphacode:tasks:view-prefs:v1";

export function loadViewPreferences(): TaskViewPreferences {
  try {
    const raw = window.localStorage.getItem(VIEW_PREFS_KEY);
    if (!raw) return DEFAULT_VIEW_PREFERENCES;
    const parsed = JSON.parse(raw) as Partial<TaskViewPreferences>;
    return {
      viewMode: parsed.viewMode === "list" ? "list" : "board",
      grouping:
        parsed.grouping === "assignee" || parsed.grouping === "channel" ? parsed.grouping : "status",
      sortBy:
        parsed.sortBy === "priority"
        || parsed.sortBy === "updated_at"
        || parsed.sortBy === "created_at"
        || parsed.sortBy === "title"
          ? parsed.sortBy
          : "position",
      sortDirection: parsed.sortDirection === "desc" ? "desc" : "asc",
      hiddenStatuses: Array.isArray(parsed.hiddenStatuses)
        ? parsed.hiddenStatuses.filter((s): s is ChannelTaskStatus => s in TASK_STATUS_LABEL_KEY)
        : DEFAULT_VIEW_PREFERENCES.hiddenStatuses,
      cardProperties: {
        ...DEFAULT_CARD_PROPERTIES,
        ...(parsed.cardProperties && typeof parsed.cardProperties === "object" ? parsed.cardProperties : {}),
      },
    };
  } catch {
    return DEFAULT_VIEW_PREFERENCES;
  }
}

export function saveViewPreferences(prefs: TaskViewPreferences): void {
  try {
    window.localStorage.setItem(VIEW_PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // ignore quota errors
  }
}

export function sortTasks(
  tasks: readonly ChannelTaskRecord[],
  sortBy: TaskSortField,
  direction: TaskSortDirection,
): ChannelTaskRecord[] {
  const factor = direction === "desc" ? -1 : 1;
  return [...tasks].sort((a, b) => {
    if (sortBy === "position") {
      const pa = a.position ?? 0;
      const pb = b.position ?? 0;
      if (pa !== pb) return (pa - pb) * factor;
      return a.createdAt.localeCompare(b.createdAt);
    }
    if (sortBy === "priority") {
      const ra = PRIORITY_SORT_ORDER.indexOf(a.priority);
      const rb = PRIORITY_SORT_ORDER.indexOf(b.priority);
      if (ra !== rb) return (ra - rb) * factor;
      return (a.position ?? 0) - (b.position ?? 0);
    }
    if (sortBy === "updated_at") {
      return a.updatedAt.localeCompare(b.updatedAt) * factor;
    }
    if (sortBy === "created_at") {
      return a.createdAt.localeCompare(b.createdAt) * factor;
    }
    return a.title.localeCompare(b.title) * factor;
  });
}

export function agentInitials(handle: string): string {
  return handle.replace(/^@/, "").slice(0, 2).toUpperCase();
}

export function presenceDotClass(presence: ChannelAgentPresence): string {
  if (presence === "online") return "bg-status-success";
  if (presence === "working") return "bg-status-warning";
  if (presence === "error") return "bg-status-danger";
  return "bg-muted-foreground/45";
}

export function formatChannelLabel(channel: Pick<ChannelSummaryView, "kind" | "slug" | "title">): string {
  return channel.kind === "private" ? channel.title : `#${channel.slug}`;
}

export function formatRelativeTime(iso: string, t: Translate, language?: string): string {
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return t("channels:relativeTime.justNow");
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return t("channels:relativeTime.minutesShort", { count: diffMin });
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return t("channels:relativeTime.hoursShort", { count: diffHour });
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 30) return t("channels:relativeTime.daysShort", { count: diffDay });
  return new Date(ts).toLocaleDateString(language, { month: "short", day: "numeric" });
}

/** Strip markdown noise for single-line description previews on cards. */
export function descriptionPreview(markdown?: string): string {
  if (!markdown) return "";
  return markdown
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!\[[^\]]*\]\([^)]+\)/g, " ")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/^[#>*\-\s]+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Hide boilerplate default runSummary values seeded by backend. */
export function meaningfulRunSummary(summary?: string): string | undefined {
  const trimmed = summary?.trim();
  if (!trimmed) return undefined;
  if (/^(?:待认领|已指派\s+@\S+)$/.test(trimmed)) return undefined;
  return trimmed;
}

export function isEditableEventTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  if (target.closest("[contenteditable='true']")) return true;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

export const SORT_FIELD_LABEL_KEYS: Record<TaskSortField, `channels:tasks.sortField.${TaskSortField}`> = {
  position: "channels:tasks.sortField.position",
  priority: "channels:tasks.sortField.priority",
  updated_at: "channels:tasks.sortField.updated_at",
  created_at: "channels:tasks.sortField.created_at",
  title: "channels:tasks.sortField.title",
};

export const GROUPING_LABEL_KEYS: Record<TaskBoardGrouping, `channels:tasks.grouping.${TaskBoardGrouping}`> = {
  status: "channels:tasks.grouping.status",
  assignee: "channels:tasks.grouping.assignee",
  channel: "channels:tasks.grouping.channel",
};
