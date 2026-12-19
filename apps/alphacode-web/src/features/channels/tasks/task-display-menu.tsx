import { ArrowDown, ArrowUp, Kanban, List, SlidersHorizontal } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import type { ChannelTaskStatus } from "../api";
import {
  GROUPING_LABELS,
  SORT_FIELD_LABELS,
  TASK_STATUSES,
  type TaskBoardGrouping,
  type TaskCardProperties,
  type TaskSortField,
  type TaskViewPreferences,
} from "./task-config";
import { StatusIcon } from "./task-icons";

const CARD_PROP_ITEMS: readonly { readonly key: keyof TaskCardProperties; readonly label: string }[] = [
  { key: "priority", label: "优先级" },
  { key: "description", label: "描述预览" },
  { key: "channel", label: "频道" },
  { key: "assignee", label: "负责人" },
  { key: "worktree", label: "Worktree" },
  { key: "pr", label: "PR" },
  { key: "updatedAt", label: "更新时间" },
];

export function TaskDisplayMenu({
  prefs,
  onChange,
}: {
  readonly prefs: TaskViewPreferences;
  readonly onChange: (next: TaskViewPreferences) => void;
}) {
  function toggleHiddenStatus(status: ChannelTaskStatus) {
    const exists = prefs.hiddenStatuses.includes(status);
    const nextHidden = exists
      ? prefs.hiddenStatuses.filter(s => s !== status)
      : [...prefs.hiddenStatuses, status];
    // Always keep at least 1 status column visible
    if (nextHidden.length >= TASK_STATUSES.length) return;
    onChange({ ...prefs, hiddenStatuses: nextHidden });
  }

  function toggleCardProp(key: keyof TaskCardProperties) {
    onChange({
      ...prefs,
      cardProperties: { ...prefs.cardProperties, [key]: !prefs.cardProperties[key] },
    });
  }

  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          size="sm"
          aria-label="显示设置"
          title="显示设置"
          className="h-7 gap-1.5 px-2 text-xs text-muted-foreground hover:text-foreground"
        >
          <SlidersHorizontal className="size-3.5" aria-hidden="true" />
          <span className="hidden md:inline">显示</span>
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-72 p-3 text-xs">
        <div className="flex flex-col gap-3">
          {/* Layout */}
          <div className="grid grid-cols-2 gap-1.5">
            <button
              type="button"
              onClick={() => onChange({ ...prefs, viewMode: "board" })}
              className={cn(
                "flex h-8 cursor-pointer items-center justify-center gap-1.5 rounded-lg border font-medium transition-colors",
                prefs.viewMode === "board"
                  ? "border-foreground/20 bg-accent text-foreground"
                  : "border-border bg-background text-muted-foreground hover:text-foreground",
              )}
            >
              <Kanban className="size-3.5" aria-hidden="true" />
              <span>看板</span>
            </button>
            <button
              type="button"
              onClick={() => onChange({ ...prefs, viewMode: "list" })}
              className={cn(
                "flex h-8 cursor-pointer items-center justify-center gap-1.5 rounded-lg border font-medium transition-colors",
                prefs.viewMode === "list"
                  ? "border-foreground/20 bg-accent text-foreground"
                  : "border-border bg-background text-muted-foreground hover:text-foreground",
              )}
            >
              <List className="size-3.5" aria-hidden="true" />
              <span>列表</span>
            </button>
          </div>

          {/* Grouping & Sorting */}
          <div className="space-y-2 border-t border-separator pt-2.5">
            {prefs.viewMode === "board" && (
              <div className="flex items-center justify-between gap-2">
                <span className="text-muted-foreground">分组</span>
                <div className="inline-flex rounded-md border border-border bg-muted/40 p-0.5">
                  {(["status", "assignee", "channel"] as const satisfies readonly TaskBoardGrouping[]).map(g => (
                    <button
                      key={g}
                      type="button"
                      onClick={() => onChange({ ...prefs, grouping: g })}
                      className={cn(
                        "h-6 cursor-pointer rounded px-2 text-[11px] font-medium transition-colors",
                        prefs.grouping === g
                          ? "bg-background text-foreground shadow-xs"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      {GROUPING_LABELS[g]}
                    </button>
                  ))}
                </div>
              </div>
            )}

            <div className="flex items-center justify-between gap-2">
              <span className="text-muted-foreground">排序</span>
              <div className="flex items-center gap-1">
                <select
                  aria-label="排序字段"
                  value={prefs.sortBy}
                  onChange={e => onChange({ ...prefs, sortBy: e.target.value as TaskSortField })}
                  className="h-6 rounded-md border border-border bg-background px-1.5 text-[11px] font-medium text-foreground outline-none"
                >
                  {(Object.keys(SORT_FIELD_LABELS) as TaskSortField[]).map(key => (
                    <option key={key} value={key}>
                      {SORT_FIELD_LABELS[key]}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  onClick={() =>
                    onChange({
                      ...prefs,
                      sortDirection: prefs.sortDirection === "asc" ? "desc" : "asc",
                    })
                  }
                  aria-label={prefs.sortDirection === "asc" ? "切换降序" : "切换升序"}
                  title={prefs.sortDirection === "asc" ? "当前升序" : "当前降序"}
                  className="inline-flex size-6 cursor-pointer items-center justify-center rounded-md border border-border bg-background text-muted-foreground hover:text-foreground"
                >
                  {prefs.sortDirection === "asc" ? (
                    <ArrowUp className="size-3" />
                  ) : (
                    <ArrowDown className="size-3" />
                  )}
                </button>
              </div>
            </div>
          </div>

          {/* Card Display Properties */}
          <div className="space-y-1.5 border-t border-separator pt-2.5">
            <div className="text-[11px] font-medium text-muted-foreground">卡片显示属性</div>
            <div className="flex flex-wrap gap-1">
              {CARD_PROP_ITEMS.map(item => {
                const active = prefs.cardProperties[item.key];
                return (
                  <button
                    key={item.key}
                    type="button"
                    aria-pressed={active}
                    onClick={() => toggleCardProp(item.key)}
                    className={cn(
                      "h-6 cursor-pointer rounded-md border px-2 text-[11px] transition-colors",
                      active
                        ? "border-foreground/20 bg-accent font-medium text-foreground"
                        : "border-border/70 bg-background text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {item.label}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Visible Status Columns */}
          {(prefs.viewMode === "list" || prefs.grouping === "status") && (
            <div className="space-y-1.5 border-t border-separator pt-2.5">
              <div className="text-[11px] font-medium text-muted-foreground">显示状态列</div>
              <div className="flex flex-wrap gap-1">
                {TASK_STATUSES.map(st => {
                  const visible = !prefs.hiddenStatuses.includes(st.status);
                  return (
                    <button
                      key={st.status}
                      type="button"
                      aria-pressed={visible}
                      onClick={() => toggleHiddenStatus(st.status)}
                      className={cn(
                        "inline-flex h-6 cursor-pointer items-center gap-1 rounded-md border px-2 text-[11px] transition-colors",
                        visible
                          ? "border-foreground/20 bg-accent font-medium text-foreground"
                          : "border-border/70 bg-background text-muted-foreground hover:text-foreground",
                      )}
                    >
                      <StatusIcon status={st.status} className="size-3" />
                      <span>{st.label}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}
