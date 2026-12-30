import { useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router";
import { AtSign, Bell, KanbanSquare, MessageSquare, Sparkles } from "lucide-react";
import { cn } from "@/lib/utils";
import { Skeleton } from "@/components/ui/skeleton";
import type { Translate } from "@/i18n/instance";
import { useTranslation } from "@/i18n/react";
import {
  fetchChannelsState,
  subscribeChannelsState,
  type ChannelActivityItem,
  type ChannelsStateView,
} from "./api";

type ActivityFilter = "all" | ChannelActivityItem["kind"];
const EMPTY_ACTIVITY: readonly ChannelActivityItem[] = [];

function relativeTime(iso: string, t: Translate, language: string): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  if (diffSec < 60) return t("channels:relativeTime.justNow");
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return t("channels:relativeTime.minutesAgo", { count: diffMin });
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return t("channels:relativeTime.hoursAgo", { count: diffHr });
  return new Date(iso).toLocaleDateString(language, { month: "numeric", day: "numeric" });
}

function kindMeta(kind: ChannelActivityItem["kind"], t: Translate) {
  if (kind === "action_card") return { label: t("channels:activity.kindActionCard"), Icon: Sparkles };
  if (kind === "thread_reply") return { label: t("channels:activity.kindThreadReply"), Icon: MessageSquare };
  if (kind === "task") return { label: t("channels:activity.kindTask"), Icon: KanbanSquare };
  if (kind === "reminder") return { label: t("channels:activity.kindReminder"), Icon: Bell };
  return { label: t("channels:activity.kindMention"), Icon: AtSign };
}

export function ChannelsActivityPage() {
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  const [state, setState] = useState<ChannelsStateView | null>(null);
  const [filter, setFilter] = useState<ActivityFilter>("all");

  useEffect(() => {
    let active = true;
    void fetchChannelsState().then(data => { if (active) setState(data); }).catch(() => undefined);
    const unsub = subscribeChannelsState(next => { if (active) setState(next); });
    return () => { active = false; unsub(); };
  }, []);

  const items = state?.activity ?? EMPTY_ACTIVITY;
  const filtered = useMemo(
    () => (filter === "all" ? items : items.filter(i => i.kind === filter)),
    [items, filter],
  );

  return (
    <div id="channels-activity-content" className="flex h-full min-h-0 flex-1 flex-col bg-background text-foreground">
      <header className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-border px-4">
        <div className="flex min-w-0 items-baseline gap-2.5">
          <h1 className="truncate text-sm font-semibold">{t("channels:activity.title")}</h1>
          <span className="hidden truncate text-xs text-muted-foreground sm:inline">
            {t("channels:activity.subtitle")}
          </span>
        </div>
        <div className="flex items-center gap-1 rounded-lg border border-border bg-surface-sunken p-0.5">
          {([
            { id: "all", label: t("channels:activity.filterAll") },
            { id: "mention", label: t("channels:activity.filterMention") },
            { id: "thread_reply", label: t("channels:activity.filterThreadReply") },
            { id: "task", label: t("channels:activity.filterTask") },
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
              {t("channels:activity.empty")}
            </div>
          ) : filtered.map(item => {
            const { label, Icon } = kindMeta(item.kind, t);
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
                      {relativeTime(item.createdAt, t, i18n.language)}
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
