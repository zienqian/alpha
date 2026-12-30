import { MessageSquare } from "lucide-react";
import { useTranslation } from "@/i18n/react";
import type { ChannelThreadReplyPreview } from "./api";
import { ChannelAvatar } from "./agent-avatar";

function formatShortTime(iso: string): string {
  return new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

/**
 * Raft-style inline thread reply preview surface ("Feishu, no card" form):
 * one clean muted clickable surface showing reply count and up to 3 latest
 * reply previews with mini avatars, sender names, snippets, and timestamps.
 */
export function InlineThreadReplies({
  replyCount,
  latestReplyAt,
  replyPreviews,
  onOpenThread,
}: {
  readonly replyCount: number;
  readonly latestReplyAt?: string;
  readonly replyPreviews?: readonly ChannelThreadReplyPreview[];
  readonly onOpenThread: () => void;
}) {
  const { t } = useTranslation();
  if (replyCount <= 0) return null;

  const previews = (replyPreviews ?? []).slice(0, 3);

  return (
    <button
      type="button"
      onClick={onOpenThread}
      className="group/thread mt-1.5 flex w-full max-w-[560px] flex-col gap-1.5 rounded-lg bg-muted/65 px-3 py-2 text-left transition-colors duration-150 hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/45"
    >
      <div className="flex items-center gap-1.5 text-[12px] font-medium text-muted-foreground tabular-nums">
        <span>{t("channels:thread.replyCount", { count: replyCount })}</span>
        {previews.length === 0 && latestReplyAt && (
          <>
            <span className="opacity-50">·</span>
            <MessageSquare className="size-3" aria-hidden="true" />
            <span className="font-mono text-[11px]">{formatShortTime(latestReplyAt)}</span>
          </>
        )}
      </div>

      {previews.length > 0 && (
        <div className="flex flex-col gap-1">
          {previews.map(reply => (
            <div key={reply.id} className="flex min-w-0 items-center gap-2 text-[12.5px] leading-[1.4]">
              <ChannelAvatar
                kind={reply.authorKind}
                seed={reply.authorId}
                label={reply.authorName}
                size="xs"
              />
              <span className="shrink-0 font-medium text-foreground">{reply.authorName}</span>
              <span className="min-w-0 flex-1 truncate text-muted-foreground">{reply.content}</span>
              <span className="ml-auto shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground/80">
                {formatShortTime(reply.createdAt)}
              </span>
            </div>
          ))}
        </div>
      )}
    </button>
  );
}
