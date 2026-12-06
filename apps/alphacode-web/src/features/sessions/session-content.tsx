import { useTranslation } from "@/i18n/react";
import { memo, useMemo, useRef, useState } from "react";
import { GitFork, MessageSquare, RotateCcw } from "lucide-react";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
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
export const SessionContent = memo(function SessionContent({ session, busy = false, phase, connected = true, modelActivity, canMutateHistory = false, onForkAtMessage, onRewindAtMessage }: {
  session: Session;
  busy?: boolean;
  phase?: string;
  connected?: boolean;
  modelActivity?: ModelActivity;
  canMutateHistory?: boolean;
  onForkAtMessage?: (messageId: string, turnIndex: number) => Promise<void>;
  onRewindAtMessage?: (messageId: string, turnIndex: number) => Promise<void>;
}) {
  const { t } = useTranslation();
  const viewportRef = useRef<HTMLDivElement>(null);
  const [rewindTarget, setRewindTarget] = useState<{ messageId: string; turnIndex: number } | null>(null);
  const [mutating, setMutating] = useState(false);
  const [mutateError, setMutateError] = useState<string | null>(null);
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
  const userTurnIndexById = new Map<string, number>();
  let nextTurnIndex = 0;
  for (const item of items) {
    if (item.type === "message" && item.message.role === "user") {
      userTurnIndexById.set(item.message.id, nextTurnIndex++);
    }
  }
  const totalUserTurns = nextTurnIndex;

  async function runFork(messageId: string, turnIndex: number) {
    if (!onForkAtMessage || mutating) return;
    setMutating(true);
    setMutateError(null);
    try {
      await onForkAtMessage(messageId, turnIndex);
    } catch {
      setMutateError(t("sessions:forkFailed"));
    } finally {
      setMutating(false);
    }
  }

  async function confirmRewind() {
    if (!onRewindAtMessage || !rewindTarget || mutating) return;
    setMutating(true);
    setMutateError(null);
    try {
      await onRewindAtMessage(rewindTarget.messageId, rewindTarget.turnIndex);
      setRewindTarget(null);
    } catch {
      setMutateError(t("sessions:rewindFailed"));
    } finally {
      setMutating(false);
    }
  }

  return (
    <>
    <MessageScrollerProvider autoScroll>
      <MessageScroller>
        <MessageScrollerViewport ref={viewportRef} tabIndex={0} aria-label={t("sessions:history")} className="scroll-pt-4">
          <MessageScrollerContent role="list" aria-label={t("sessions:messages")} className="mx-auto w-full max-w-[744px] gap-6 px-5 py-7 sm:px-8">
            {items.map((item) => {
              const userTurnIndex = item.type === "message" && item.message.role === "user"
                ? userTurnIndexById.get(item.message.id)
                : undefined;
              const userMessageId = item.type === "message" ? (item.message.sourceId ?? item.message.id) : "";
              const messageActions = item.type === "message" && item.message.role === "assistant" && finalReplyIds.has(item.id) && !item.message.localResult && !session.local
                ? <TraceLauncher sessionId={session.id} replyId={item.id} />
                : item.type === "message" && item.message.role === "user" && !session.local && userTurnIndex !== undefined && (onForkAtMessage || onRewindAtMessage)
                  ? <>
                    {onForkAtMessage && (
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-xs"
                            className="shrink-0 text-muted-foreground hover:text-foreground"
                            disabled={!canMutateHistory || mutating}
                            aria-label={t("sessions:forkFromHere")}
                            onClick={() => { void runFork(userMessageId, userTurnIndex); }}
                          >
                            <GitFork aria-hidden="true" />
                          </Button>
                        </TooltipTrigger>
                        <TooltipContent>{t("sessions:forkFromHere")}</TooltipContent>
                      </Tooltip>
                    )}
                    {onRewindAtMessage && (
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-xs"
                            className="shrink-0 text-muted-foreground hover:text-foreground"
                            disabled={!canMutateHistory || mutating}
                            aria-label={t("sessions:rewindToHere")}
                            onClick={() => { setMutateError(null); setRewindTarget({ messageId: userMessageId, turnIndex: userTurnIndex }); }}
                          >
                            <RotateCcw aria-hidden="true" />
                          </Button>
                        </TooltipTrigger>
                        <TooltipContent>{t("sessions:rewindToHere")}</TooltipContent>
                      </Tooltip>
                    )}
                  </>
                  : undefined;

              return (
                <MessageScrollerItem key={item.id} messageId={item.id} role="listitem">
                  <article aria-label={item.type === "tools" ? t("tools:activity") : item.message.role === "user" ? t("sessions:userMessage") : t("sessions:assistantMessage")}>
                    {item.type === "tools" ? <ToolActivity messages={item.messages} active={busy && connected && phase !== "stopping" && item === last} /> : <>
                      <LocalFileLinks sessionId={session.id} replyId={item.message.role === "assistant" ? item.message.sourceId ?? item.id : undefined}><ChatMessage role={item.message.role} content={item.message.localResult ? presentLocalResult(t, item.message.localResult) : item.message.content} attachments={item.message.attachments} streaming={busy && item.message.streaming}
                        actions={messageActions}
                        showCopy={item.message.role === "user" || finalReplyIds.has(item.id)} /></LocalFileLinks>
                      {item.message.note && <p className="mt-2 text-xs leading-[1.45] text-muted-foreground">{presentNote(t, item.message)}</p>}
                    </>}
                  </article>
                </MessageScrollerItem>
              );
            })}
            {/* Keep every reply phase in the same trailing row, after prose and notes. */}
            {showProgress && <MessageScrollerItem key="reply-progress" messageId={`${session.id}-progress`} role="listitem">
              <ReplyProgress hasContent={streamingReply} phase={phase} connected={connected} activity={modelActivity} />
            </MessageScrollerItem>}
            {mutateError && !rewindTarget && (
              <div role="alert" className="rounded-xl border border-status-danger-border bg-status-danger-bg px-3.5 py-2 text-xs text-status-danger">
                {mutateError}
              </div>
            )}
          </MessageScrollerContent>
        </MessageScrollerViewport>
        <SessionOutline sessionId={session.id} entries={outlineEntries} viewportRef={viewportRef} />
        <MessageScrollerButton generating={busy && connected && phase !== "stopping" && phase !== "saving"} aria-label={t("sessions:scrollBottom")} className="size-8 rounded-full border border-border bg-background text-foreground shadow-sm hover:bg-muted dark:bg-card" />
      </MessageScroller>
    </MessageScrollerProvider>

    <AlertDialog open={Boolean(rewindTarget)} onOpenChange={open => { if (!mutating && !open) { setRewindTarget(null); setMutateError(null); } }}>
      <AlertDialogContent size="sm" className="block space-y-4 p-5">
        <AlertDialogTitle className="text-base leading-[1.35] font-semibold tracking-[-0.015em]">
          {t("sessions:rewindTitle")}
        </AlertDialogTitle>
        <AlertDialogDescription className="text-[0.8125rem] leading-[1.55] text-muted-foreground">
          {t("sessions:rewindDescription", { count: rewindTarget ? Math.max(1, totalUserTurns - rewindTarget.turnIndex) : 1 })}
        </AlertDialogDescription>
        {mutateError && <p role="alert" className="text-xs leading-[1.45] text-status-danger">{mutateError}</p>}
        <div className="flex justify-end gap-2 pt-1">
          <AlertDialogCancel size="sm" disabled={mutating}>{t("sessions:cancelEdit")}</AlertDialogCancel>
          <Button variant="destructive" size="sm" disabled={mutating} onClick={() => { void confirmRewind(); }}>
            {t(mutating ? "sessions:rewinding" : "sessions:rewindConfirm")}
          </Button>
        </div>
      </AlertDialogContent>
    </AlertDialog>
    </>
  );
});
