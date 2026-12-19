import { useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router";
import { AtSign, Bell, KanbanSquare, MessageSquare, Sparkles } from "lucide-react";
import { cn } from "@/lib/utils";
import { Skeleton } from "@/components/ui/skeleton";
import {
  fetchChannelsState,
  subscribeChannelsState,
  type ChannelActivityItem,
  type ChannelsStateView,
} from "./api";

type ActivityFilter = "all" | ChannelActivityItem["kind"];

function relativeTime(iso: string): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  if (diffSec < 60) return "刚刚";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr} 小时前`;
  return new Date(iso).toLocaleDateString("zh-CN", { month: "numeric", day: "numeric" });
}

function kindMeta(kind: ChannelActivityItem["kind"]) {
  if (kind === "action_card") return { label: "行动卡片", Icon: Sparkles };
  if (kind === "thread_reply") return { label: "线程回复", Icon: MessageSquare };
  if (kind === "task") return { label: "任务动态", Icon: KanbanSquare };
  if (kind === "reminder") return { label: "定时提醒", Icon: Bell };
  return { label: "频道消息", Icon: AtSign };
}

export function ChannelsActivityPage() {
  const navigate = useNavigate();
  const [state, setState] = useState<ChannelsStateView | null>(null);
  const [filter, setFilter] = useState<ActivityFilter>("all");

  useEffect(() => {
    let active = true;
    void fetchChannelsState().then(data => { if (active) setState(data); }).catch(() => undefined);
    const unsub = subscribeChannelsState(next => { if (active) setState(next); });
    return () => { active = false; unsub(); };
  }, []);

  const items = state?.activity ?? [];
  const filtered = useMemo(
    () => (filter === "all" ? items : items.filter(i => i.kind === filter)),
    [items, filter],
  );

  return (
    <div id="channels-activity-content" className="flex h-full min-h-0 flex-1 flex-col bg-background text-foreground">
      <header className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-border px-4">
        <div className="flex min-w-0 items-baseline gap-2.5">
          <h1 className="truncate text-sm font-semibold">动态</h1>
          <span className="hidden truncate text-xs text-muted-foreground sm:inline">
            聚合频道消息、单层线程回复与看板任务动态 · 点击直达上下文
          </span>
        </div>
        <div className="flex items-center gap-1 rounded-lg border border-border bg-surface-sunken p-0.5">
          {([
            { id: "all", label: "全部" },
            { id: "mention", label: "消息" },
            { id: "thread_reply", label: "线程" },
            { id: "task", label: "任务" },
          ] as const).map(tab => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setFilter(tab.id)}
              className={cn(
                "h-6 rounded-md px-2 text-xs transition-colors duration-150",
                filter === tab.id ? "bg-background font-medium text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground",
              )}
            >
              {tab.label}
            </button>
          ))}
        </div>
      </header>

      <div className="flex-1 overflow-y-auto overscroll-contain p-4">
        <div className="mx-auto max-w-3xl space-y-2">
          {!state ? (
            [0, 1, 2, 3].map(i => <Skeleton key={i} className="h-18 w-full rounded-xl" />)
          ) : filtered.length === 0 ? (
            <div className="py-16 text-center text-xs text-muted-foreground">
              暂无动态。
            </div>
          ) : filtered.map(item => {
            const { label, Icon } = kindMeta(item.kind);
            const targetUrl = item.taskId && !item.threadRootId
              ? "/channels/tasks"
              : item.threadRootId
                ? `/channels/rooms/${encodeURIComponent(item.channelId)}?thread=${encodeURIComponent(item.threadRootId)}`
                : `/channels/rooms/${encodeURIComponent(item.channelId)}`;

            return (
              <button
                key={item.id}
                type="button"
                onClick={() => void navigate(targetUrl)}
                className="flex w-full items-start gap-3 rounded-xl border border-border bg-card p-3 text-left transition-[border-color,background-color] duration-150 hover:border-foreground/40 hover:bg-surface-sunken"
              >
                <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg border border-border bg-muted font-mono text-[10.5px] font-semibold text-foreground">
                  {item.actorName.slice(0, 2).toUpperCase()}
                </span>
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="flex min-w-0 items-center gap-2 text-xs font-semibold">
                      <span className="truncate">{item.actorName}</span>
                      <span className="truncate font-mono text-[11px] font-normal text-muted-foreground">{item.channelTitle}</span>
                      <span className="inline-flex shrink-0 items-center gap-1 rounded border border-separator bg-surface-sunken px-1.5 py-px font-mono text-[10px] font-normal text-muted-foreground">
                        <Icon className="size-2.5" aria-hidden="true" />
                        <span>{label}</span>
                      </span>
                    </span>
                    <span className="shrink-0 font-mono text-[10.5px] tabular-nums text-muted-foreground">
                      {relativeTime(item.createdAt)}
                    </span>
                  </div>
                  <p className="line-clamp-2 text-xs leading-relaxed text-muted-foreground">{item.summary}</p>
                </div>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
