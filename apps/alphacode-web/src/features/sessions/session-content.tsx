import { useTranslation } from "@/i18n/react";
import { memo, useMemo, useRef } from "react";
import { MessageSquare } from "lucide-react";
import { ChatMessage } from "@/components/ai-elements/message";
import { ReplyProgress } from "@/components/ai-elements/chain-of-thought";
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import {
  MessageScroller, MessageScrollerButton, MessageScrollerContent,
  MessageScrollerItem, MessageScrollerProvider, MessageScrollerViewport,
} from "@/components/ui/message-scroller";
import type { Session } from "@/features/sessions/types";
import { presentNote, presentLocalResult } from "@/i18n/presentation";
import { ToolActivity } from "@/features/sessions/tool-message";
import { buildSessionHistory } from "@/features/sessions/domain/history";
import { buildSessionOutline } from "@/features/sessions/domain/outline";
import { SessionOutline } from "@/features/sessions/session-outline";
import { TraceLauncher } from "@/features/traces/trace-launcher";
import type { ModelActivity } from "./api";
import { LocalFileLinks } from "@/components/local-file-links";

// https://ui.shadcn.com/docs/ai-elements/radix/chat
export const SessionContent = memo(function SessionContent({ session, busy = false, phase, connected = true, modelActivity }: {
  session: Session;
  busy?: boolean;
  phase?: string;
  connected?: boolean;
  modelActivity?: ModelActivity;
}) {
  const { t } = useTranslation();
  const viewportRef = useRef<HTMLDivElement>(null);
  const { items, finalReplyIds, last, streamingReply, showProgress, empty } = useMemo(
    () => buildSessionHistory(session.messages, busy, phase, connected),
    [session.messages, busy, phase, connected],
  );
  const outlineEntries = useMemo(
    () => buildSessionOutline(items, finalReplyIds, {
      messageText: message => message.localResult ? presentLocalResult(t, message.localResult) : message.content,
      userFallback: t("sessions:userMessage"),
      assistantFallback: t("sessions:assistantMessage"),
      attachmentSummary: count => t("sessions:attachmentCount", { count }),
    }),
    [items, finalReplyIds, t],
  );
  if (empty) {
    return (
      <Empty role="status">
        <EmptyHeader>
          <EmptyMedia variant="icon" className="size-10 rounded-xl"><MessageSquare aria-hidden="true" /></EmptyMedia>
          <EmptyTitle><h2>{t("sessions:empty.title")}</h2></EmptyTitle>
        </EmptyHeader>
      </Empty>
    );
  }
  return (
    <MessageScrollerProvider autoScroll>
      <MessageScroller>
        <MessageScrollerViewport ref={viewportRef} tabIndex={0} aria-label={t("sessions:history")} className="scroll-pt-4">
          <MessageScrollerContent role="list" aria-label={t("sessions:messages")} className="mx-auto w-full max-w-[744px] gap-6 px-5 py-7 sm:px-8">
            {items.map((item) => (
              <MessageScrollerItem key={item.id} messageId={item.id} role="listitem">
                <article aria-label={item.type === "tools" ? t("tools:activity") : item.message.role === "user" ? t("sessions:userMessage") : t("sessions:assistantMessage")}>
                  {item.type === "tools" ? <ToolActivity messages={item.messages} active={busy && connected && phase !== "stopping" && item === last} /> : <>
                    <LocalFileLinks sessionId={session.id} replyId={item.message.role === "assistant" ? item.message.sourceId ?? item.id : undefined}><ChatMessage role={item.message.role} content={item.message.localResult ? presentLocalResult(t, item.message.localResult) : item.message.content} attachments={item.message.attachments} streaming={busy && item.message.streaming}
                      actions={item.message.role === "assistant" && finalReplyIds.has(item.id) && !item.message.localResult && !session.local ? <TraceLauncher sessionId={session.id} replyId={item.id} /> : undefined}
                      showCopy={item.message.role === "user" || finalReplyIds.has(item.id)} /></LocalFileLinks>
                    {item.message.note && <p className="mt-2 text-xs leading-[1.45] text-muted-foreground">{presentNote(t, item.message)}</p>}
                  </>}
                </article>
              </MessageScrollerItem>
            ))}
            {/* Keep every reply phase in the same trailing row, after prose and notes. */}
            {showProgress && <MessageScrollerItem key="reply-progress" messageId={`${session.id}-progress`} role="listitem">
              <ReplyProgress hasContent={streamingReply} phase={phase} connected={connected} activity={modelActivity} />
            </MessageScrollerItem>}
          </MessageScrollerContent>
        </MessageScrollerViewport>
        <SessionOutline sessionId={session.id} entries={outlineEntries} viewportRef={viewportRef} />
        <MessageScrollerButton generating={busy && connected && phase !== "stopping" && phase !== "saving"} aria-label={t("sessions:scrollBottom")} className="size-8 rounded-full border border-border bg-background text-foreground shadow-sm hover:bg-muted dark:bg-card" />
      </MessageScroller>
    </MessageScrollerProvider>
  );
});
