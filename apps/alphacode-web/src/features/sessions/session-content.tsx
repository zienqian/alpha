import { useTranslation } from "@/i18n/react";
import { Fragment, memo, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { AlertTriangle, Check, FileMinus2, GitFork, MessageSquare, RotateCcw } from "lucide-react";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { ChatMessage } from "@/components/ai-elements/message";
import { ReplyProgress } from "@/components/ai-elements/chain-of-thought";
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";
import {
  MessageScroller, MessageScrollerButton, MessageScrollerContent,
  MessageScrollerItem, MessageScrollerProvider, MessageScrollerViewport,
} from "@/components/ui/message-scroller";
import type { Session } from "@/features/sessions/types";
import { isBlockingNoteCode, presentLocalResult, presentNote, presentTurnError, type Notice } from "@/i18n/presentation";
import { formatProcessTimestamp, TurnProcess } from "@/features/sessions/tool-message";
import { buildSessionHistory, type HistoryItem } from "@/features/sessions/domain/history";
import { buildSessionOutline } from "@/features/sessions/domain/outline";
import { SessionOutline } from "@/features/sessions/session-outline";
import { TraceLauncher } from "@/features/traces/trace-launcher";
import type {
  ApprovalAnswerOptions,
  CheckpointPreview,
  ModelActivity,
  RewindMode,
  RewindSessionResult,
  SessionBackgroundTaskView,
  SessionCheckpointsSummary,
  SessionLoopView,
  SessionPlan,
  SessionView,
} from "./api";
import { LocalFileLinks } from "@/components/local-file-links";
import { InlineHtmlPreview } from "@/components/inline-html-preview";
import { IntelligentUiHostProvider } from "@/components/intelligent-ui/intelligent-ui-context";
import { SessionApproval } from "./session-approval";
import { SessionInlineAlert } from "./session-inline-alert";
import { SessionPlanBar, shouldDisplaySessionPlan } from "./session-plan";
import { SessionRetry } from "./session-retry";
import { formatWakeupTriggerSummary, TurnWakeupCard, WakeupTriggerDivider } from "./turn-wakeup-card";
import { useOptionalSharedWorkspace } from "./workspace-state";

function TurnErrorBlock({
  title,
  description,
  time,
  completedAt,
  className,
}: {
  title: string;
  description?: string;
  time?: string;
  completedAt?: number;
  className?: string;
}) {
  return (
    <SessionInlineAlert
      slot="turn-error"
      title={title}
      description={description}
      time={time}
      completedAt={completedAt}
      className={className}
    />
  );
}

function getHistoryItemSpacing(
  current: HistoryItem,
  previous: HistoryItem | undefined,
  prevHasFooter: boolean,
): string | undefined {
  if (!previous) return undefined;
  const currentIsTrigger = current.type === "message" && current.message.role === "user" && Boolean(current.message.trigger);
  const prevIsTrigger = previous.type === "message" && previous.message.role === "user" && Boolean(previous.message.trigger);
  if (currentIsTrigger) {
    if (prevIsTrigger) return "mt-2";
    return prevHasFooter ? "mt-3.5" : "mt-4";
  }
  if (prevIsTrigger) return "mt-3";
  const currentIsUser = current.type === "message" && current.message.role === "user";
  const prevIsUser = previous.type === "message" && previous.message.role === "user";
  if (currentIsUser) {
    if (prevIsUser) return prevHasFooter ? "mt-1" : "mt-2.5";
    return prevHasFooter ? "mt-3" : "mt-5";
  }
  if (prevIsUser) return prevHasFooter ? "mt-2" : "mt-4";
  if (current.type === "preview" && previous.type === "preview") return "mt-3";
  if (current.type === "preview") return "mt-2.5";
  if (previous.type === "preview") return "mt-3";
  if (current.type === "process" && previous.type === "process") return "mt-1";
  if (previous.type === "process") return "mt-3";
  if (current.type === "process") return "mt-1.5";
  return prevHasFooter ? "mt-1.5" : "mt-2";
}

function useBusyStartedAt(busy: boolean): number | undefined {
  const stateRef = useRef<{ busy: boolean; startedAt: number | undefined }>({ busy: false, startedAt: undefined });
  const subscribe = useCallback((listener: () => void) => {
    if (!busy) {
      if (stateRef.current.busy || stateRef.current.startedAt !== undefined) {
        stateRef.current = { busy: false, startedAt: undefined };
        listener();
      }
      return () => undefined;
    }
    if (!stateRef.current.busy) {
      stateRef.current = { busy: true, startedAt: Date.now() };
      listener();
    }
    return () => undefined;
  }, [busy]);
  const getSnapshot = useCallback(
    () => (busy ? stateRef.current.startedAt : undefined),
    [busy],
  );
  return useSyncExternalStore(subscribe, getSnapshot, () => undefined);
}

// https://ui.shadcn.com/docs/ai-elements/radix/chat
export const SessionContent = memo(function SessionContent({
  session,
  busy = false,
  phase,
  connected = true,
  modelActivity,
  runStartedAt,
  error,
  notice,
  plan,
  approval,
  approvalDisabled = false,
  onAnswerApproval,
  onAllowAuto,
  retryDisabled = false,
  onCancelRetry,
  backgroundTasks,
  loops,
  awaitingWakeup = false,
  wakeupDisabled = false,
  canMutateHistory = false,
  onForkAtMessage,
  onLoadRewindPreview,
  onRewindAtMessage,
  onSendMessage,
  onPrefillMessage,
}: {
  session: Session;
  busy?: boolean;
  phase?: string;
  connected?: boolean;
  modelActivity?: ModelActivity;
  runStartedAt?: number;
  error?: string;
  notice?: Notice;
  plan?: SessionPlan;
  approval?: SessionView["state"]["approval"];
  approvalDisabled?: boolean;
  onAnswerApproval?: (allow: boolean, options?: ApprovalAnswerOptions) => void;
  onAllowAuto?: () => void;
  retryDisabled?: boolean;
  onCancelRetry?: () => void;
  backgroundTasks?: readonly SessionBackgroundTaskView[];
  loops?: readonly SessionLoopView[];
  awaitingWakeup?: boolean;
  wakeupDisabled?: boolean;
  canMutateHistory?: boolean;
  onForkAtMessage?: (messageId: string, turnIndex: number) => Promise<void>;
  onLoadRewindPreview?: (messageId: string, turnIndex: number, signal: AbortSignal) => Promise<SessionCheckpointsSummary | undefined>;
  onRewindAtMessage?: (messageId: string, turnIndex: number, mode?: RewindMode) => Promise<RewindSessionResult | void | undefined>;
  onSendMessage?: (text: string) => void | Promise<void>;
  onPrefillMessage?: (text: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const sharedWorkspace = useOptionalSharedWorkspace();
  const viewportRef = useRef<HTMLDivElement>(null);
  const rewindAbortRef = useRef<AbortController | null>(null);
  const localRunStartedAt = useBusyStartedAt(busy);
  const [rewindTarget, setRewindTarget] = useState<{ messageId: string; turnIndex: number } | null>(null);
  const [rewindMode, setRewindMode] = useState<RewindMode>("conversation");
  const [rewindPreview, setRewindPreview] = useState<CheckpointPreview | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [statusAnnouncement, setStatusAnnouncement] = useState("");
  const [mutating, setMutating] = useState(false);
  const [mutateError, setMutateError] = useState<string | null>(null);
  const [inspectBgTaskId, setInspectBgTaskId] = useState<string | null>(null);
  const [planExpandedState, setPlanExpandedState] = useState<{ sessionId: string; expanded: boolean } | undefined>(undefined);
  const effectiveRunStartedAt = runStartedAt ?? localRunStartedAt;
  const planExpandedOverride = planExpandedState?.sessionId === session.id ? planExpandedState.expanded : undefined;
  const handlePlanExpandedChange = useCallback((expanded: boolean) => {
    setPlanExpandedState({ sessionId: session.id, expanded });
  }, [session.id]);

  useEffect(() => () => {
    rewindAbortRef.current?.abort();
  }, []);

  function openRewindDialog(messageId: string, turnIndex: number) {
    rewindAbortRef.current?.abort();
    rewindAbortRef.current = null;
    setMutateError(null);
    setRewindTarget({ messageId, turnIndex });
    setRewindMode("conversation");
    setRewindPreview(null);
    if (!onLoadRewindPreview) {
      setPreviewLoading(false);
      return;
    }
    const controller = new AbortController();
    rewindAbortRef.current = controller;
    setPreviewLoading(true);
    void onLoadRewindPreview(messageId, turnIndex, controller.signal)
      .then(summary => {
        if (controller.signal.aborted) return;
        const preview = summary?.preview ?? null;
        setRewindPreview(preview);
        if (preview && preview.totalFiles > 0) {
          setRewindMode("both");
        }
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        setRewindPreview(null);
      })
      .finally(() => {
        if (!controller.signal.aborted) setPreviewLoading(false);
      });
  }

  function closeRewindDialog() {
    rewindAbortRef.current?.abort();
    rewindAbortRef.current = null;
    setRewindTarget(null);
    setRewindPreview(null);
    setPreviewLoading(false);
    setMutateError(null);
  }
  const { items, finalReplyIds, last, lastTurnProcessId, hasCurrentTurnReply, streamingReply, empty } = useMemo(
    () => buildSessionHistory(session.messages, busy, phase, connected),
    [session.messages, busy, phase, connected],
  );
  // Finished background task wakeups live in the Background Tasks Output side panel
  // rather than cluttering the conversation body.
  const visibleItems = useMemo(
    () => items.filter(item => !(item.type === "message" && item.message.role === "user" && item.message.trigger?.kind === "background_task")),
    [items],
  );
  const outlineEntries = useMemo(
    () => buildSessionOutline(visibleItems, finalReplyIds, {
      messageText: message => message.trigger
        ? formatWakeupTriggerSummary(t, message.trigger)
        : message.localResult
          ? presentLocalResult(t, message.localResult)
          : message.content,
      userFallback: t("sessions:userMessage"),
      assistantFallback: t("sessions:assistantMessage"),
      attachmentSummary: count => t("sessions:attachmentCount", { count }),
    }),
    [visibleItems, finalReplyIds, t],
  );
  const handleInspectBackgroundTask = (taskId: string) => {
    if (sharedWorkspace) {
      sharedWorkspace.setDiffSheetOpen(false);
      sharedWorkspace.setBrowserSheetOpen(false);
      sharedWorkspace.setSelectedBackgroundTaskId(taskId);
      sharedWorkspace.setBackgroundTasksSheetOpen(true);
      return;
    }
    setInspectBgTaskId(taskId);
  };

  const affectedFiles = rewindPreview?.files ?? [];
  const hasFileCheckpoints = affectedFiles.length > 0;
  const externallyModifiedCount = rewindPreview?.externallyModifiedCount ?? 0;

  const turnError = !busy && (error || notice) ? presentTurnError(t, notice, error) : undefined;
  let errorCompletedAt: number | undefined;
  for (let i = session.messages.length - 1; i >= 0; i -= 1) {
    const msg = session.messages[i];
    const ts = msg?.turnCompletedAt ?? msg?.completion?.completedAt;
    if (ts !== undefined) {
      errorCompletedAt = ts;
      break;
    }
    if (msg?.role === "user") break;
  }
  const errorTime = turnError && errorCompletedAt !== undefined
    ? formatProcessTimestamp(errorCompletedAt, i18n.language)
    : undefined;

  if (empty && !turnError) {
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
    const modeToUse: RewindMode = !hasFileCheckpoints && rewindMode !== "conversation" ? "conversation" : rewindMode;
    setMutating(true);
    setMutateError(null);
    try {
      const result = await onRewindAtMessage(rewindTarget.messageId, rewindTarget.turnIndex, modeToUse);
      const restore = result?.fileRestore;
      if (restore) {
        const changed = restore.restored.length + restore.deleted.length;
        setStatusAnnouncement(changed > 0
          ? t("sessions:rewind.restoredStatus", {
            restored: restore.restored.length,
            deleted: restore.deleted.length,
          })
          : t("sessions:rewind.unchangedStatus"));
      } else {
        setStatusAnnouncement(t("sessions:rewind.conversationStatus"));
      }
      closeRewindDialog();
    } catch {
      setMutateError(t("sessions:rewindFailed"));
    } finally {
      setMutating(false);
    }
  }

  const hasFooterByItemId = new Map<string, boolean>();
  for (const item of items) {
    if (item.type !== "message" || (busy && item.message.streaming) || (item.message.role === "user" && item.message.trigger)) {
      hasFooterByItemId.set(item.id, false);
      continue;
    }
    const text = item.message.localResult ? presentLocalResult(t, item.message.localResult) : item.message.content;
    const hasContent = Boolean(text.trim() || item.message.attachments?.length);
    const isAssistantFinal = item.message.role === "assistant" && finalReplyIds.has(item.id);
    const hasActions = isAssistantFinal
      ? !item.message.localResult && !session.local
      : item.message.role === "user" && !session.local && userTurnIndexById.has(item.message.id) && Boolean(onForkAtMessage || onRewindAtMessage);
    const showCopy = item.message.role === "user" || isAssistantFinal;
    hasFooterByItemId.set(item.id, showCopy && (hasContent || hasActions));
  }
  const hasSpecialStatus = !connected || phase === "stopping" || phase === "saving" || Boolean(modelActivity?.retry);
  const lastHasFooter = last ? Boolean(hasFooterByItemId.get(last.id)) : false;
  const displayPlan = plan && shouldDisplaySessionPlan(plan, session.messages) ? plan : undefined;
  const hasLiveTurnProcess = busy && !lastTurnProcessId && !hasCurrentTurnReply;
  const planAttachedToTurnProcess = Boolean(displayPlan && (lastTurnProcessId || hasLiveTurnProcess));
  const standalonePlanBeforeItemId = displayPlan && !planAttachedToTurnProcess && hasCurrentTurnReply
    ? visibleItems.at(-1)?.id
    : undefined;

  return (
    <>
    <MessageScrollerProvider autoScroll>
      <MessageScroller>
        <MessageScrollerViewport ref={viewportRef} tabIndex={0} aria-label={t("sessions:history")} className="scroll-pt-4">
          <MessageScrollerContent role="list" aria-label={t("sessions:messages")} className="mx-auto w-full max-w-[744px] gap-0 px-4 py-4 sm:px-8 sm:py-5">
            {visibleItems.map((item, index) => {
              const previous = index > 0 ? visibleItems[index - 1] : undefined;
              const spacingClass = getHistoryItemSpacing(
                item,
                previous,
                previous ? Boolean(hasFooterByItemId.get(previous.id)) : false,
              );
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
                            <GitFork className="size-3.5" aria-hidden="true" />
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
                            onClick={() => openRewindDialog(userMessageId, userTurnIndex)}
                          >
                            <RotateCcw className="size-3.5" aria-hidden="true" />
                          </Button>
                        </TooltipTrigger>
                        <TooltipContent>{t("sessions:rewindToHere")}</TooltipContent>
                      </Tooltip>
                    )}
                  </>
                  : undefined;

              const insertStandalonePlanBefore = Boolean(displayPlan && standalonePlanBeforeItemId === item.id);
              const itemSpacingClass = insertStandalonePlanBefore ? "mt-3" : spacingClass;

              return (
                <Fragment key={item.id}>
                {insertStandalonePlanBefore && displayPlan && (
                  <MessageScrollerItem key="in-turn-plan" messageId={`${session.id}-plan`} role="listitem" className={spacingClass}>
                    <SessionPlanBar
                      key={`plan-${session.id}`}
                      plan={displayPlan}
                      busy={busy}
                      expanded={planExpandedOverride}
                      onExpandedChange={handlePlanExpandedChange}
                    />
                  </MessageScrollerItem>
                )}
                <MessageScrollerItem messageId={item.id} role="listitem" className={itemSpacingClass}>
                  <article className="min-w-0" aria-label={item.type === "process" ? t("tools:activity") : item.type === "preview" ? item.preview.title : item.message.role === "user" ? t("sessions:userMessage") : t("sessions:assistantMessage")}>
                    {item.type === "process" ? (
                      <TurnProcess
                        sessionId={session.id}
                        messages={item.messages}
                        durationMs={item.durationMs}
                        completedAt={item.completedAt}
                        active={busy && item.id === lastTurnProcessId}
                        toolsActive={busy && connected && phase !== "stopping" && phase !== "saving" && item.id === lastTurnProcessId}
                        live={busy && !hasCurrentTurnReply && item.id === lastTurnProcessId}
                        startedAt={busy && item.id === lastTurnProcessId ? effectiveRunStartedAt : undefined}
                        plan={item.id === lastTurnProcessId ? displayPlan : undefined}
                        planBusy={busy}
                        planExpanded={item.id === lastTurnProcessId ? planExpandedOverride : undefined}
                        onPlanExpandedChange={item.id === lastTurnProcessId ? handlePlanExpandedChange : undefined}
                        trailingActivity={busy && !hasCurrentTurnReply && hasSpecialStatus && item.id === lastTurnProcessId
                          ? <ReplyProgress hasContent={false} phase={phase} connected={connected} activity={modelActivity} />
                          : undefined}
                      />
                    ) : item.type === "preview" ? (
                      <InlineHtmlPreview
                        sessionId={session.id}
                        artifactRef={item.preview.artifactRef}
                        title={item.preview.title}
                        initialHeight={item.preview.height}
                      />
                    ) : (() => {
                      const blockingNote = item.message.role === "assistant" && isBlockingNoteCode(item.message.noteCode);
                      if (item.message.role === "user" && item.message.trigger) {
                        return (
                          <WakeupTriggerDivider
                            trigger={item.message.trigger}
                            onInspectTask={handleInspectBackgroundTask}
                          />
                        );
                      }
                      const hasVisibleBody = Boolean(
                        item.message.content.trim()
                        || item.message.attachments?.length
                        || item.message.localResult
                        || (busy && item.message.streaming),
                      );
                      const coveredByActiveTurnError = Boolean(turnError && item === last && (
                        item.message.noteCode === "INCOMPLETE_PREVIEW"
                        || blockingNote
                      ));
                      const messageCompletedAt = item.message.turnCompletedAt ?? item.message.completion?.completedAt;
                      const messageTime = messageCompletedAt !== undefined ? formatProcessTimestamp(messageCompletedAt, i18n.language) : undefined;
                      const historicalError = blockingNote && !coveredByActiveTurnError
                        ? presentTurnError(t, { code: item.message.noteCode!, ...(item.message.noteParams ? { params: item.message.noteParams } : {}) }, item.message.note)
                        : undefined;
                      return (
                        <>
                          {hasVisibleBody && (
                            <IntelligentUiHostProvider
                              sessionId={session.id}
                              messageId={item.message.role === "assistant" ? item.message.sourceId ?? item.id : undefined}
                              busy={busy}
                              onSendMessage={onSendMessage}
                              onPrefillMessage={onPrefillMessage}
                            >
                              <LocalFileLinks sessionId={session.id} replyId={item.message.role === "assistant" ? item.message.sourceId ?? item.id : undefined}><ChatMessage role={item.message.role} content={item.message.localResult ? presentLocalResult(t, item.message.localResult) : item.message.content} attachments={item.message.attachments} streaming={busy && item.message.streaming}
                                actions={messageActions}
                                showCopy={item.message.role === "user" || finalReplyIds.has(item.id)} /></LocalFileLinks>
                            </IntelligentUiHostProvider>
                          )}
                          {historicalError ? (
                            <TurnErrorBlock
                              title={historicalError.title}
                              description={historicalError.description}
                              time={messageTime}
                              completedAt={messageCompletedAt}
                              className={hasVisibleBody ? "mt-2.5" : undefined}
                            />
                          ) : item.message.note && !coveredByActiveTurnError ? (
                            <p className="mt-1.5 text-xs leading-[1.45] text-muted-foreground">{presentNote(t, item.message)}</p>
                          ) : null}
                        </>
                      );
                    })()}
                  </article>
                </MessageScrollerItem>
                </Fragment>
              );
            })}
            {/* Render a unified live process block before tools or final prose arrive. */}
            {hasLiveTurnProcess && (
              <MessageScrollerItem key="live-turn-process" messageId={`${session.id}-progress`} role="listitem" className={items.length === 0 ? undefined : lastHasFooter ? "mt-2" : "mt-4"}>
                <article aria-label={t("tools:activity")}>
                  <TurnProcess
                    sessionId={session.id}
                    messages={[]}
                    active
                    toolsActive={connected && phase !== "stopping" && phase !== "saving"}
                    live
                    startedAt={effectiveRunStartedAt}
                    plan={displayPlan}
                    planBusy={busy}
                    planExpanded={planExpandedOverride}
                    onPlanExpandedChange={handlePlanExpandedChange}
                    trailingActivity={<ReplyProgress hasContent={false} phase={phase} connected={connected} activity={modelActivity} />}
                  />
                </article>
              </MessageScrollerItem>
            )}
            {/* Only render trailing status beneath prose for exceptional states (reconnecting, stopping, saving, retry). */}
            {busy && hasSpecialStatus && hasCurrentTurnReply && <MessageScrollerItem key="reply-progress" messageId={`${session.id}-progress`} role="listitem" className={items.length === 0 ? undefined : lastHasFooter ? "mt-1" : "mt-1.5"}>
              <ReplyProgress hasContent={streamingReply} phase={phase} connected={connected} activity={modelActivity} />
            </MessageScrollerItem>}
            {turnError && (
              <MessageScrollerItem
                key="turn-error"
                messageId={`${session.id}-error`}
                role="listitem"
                className={items.length === 0 ? undefined : last?.type === "process" ? "mt-3" : lastHasFooter ? "mt-2" : "mt-3.5"}
              >
                <TurnErrorBlock
                  title={turnError.title}
                  description={turnError.description}
                  time={errorTime}
                  completedAt={errorCompletedAt}
                />
              </MessageScrollerItem>
            )}
            {mutateError && !rewindTarget && (
              <SessionInlineAlert title={mutateError} className="mt-3" />
            )}
            {/* Standalone fallback when the latest turn has a plan without a TurnProcess or assistant reply. */}
            {displayPlan && !planAttachedToTurnProcess && !standalonePlanBeforeItemId && (
              <MessageScrollerItem key="in-turn-plan" messageId={`${session.id}-plan`} role="listitem" className="mt-3">
                <SessionPlanBar
                  key={`plan-${session.id}`}
                  plan={displayPlan}
                  busy={busy}
                  expanded={planExpandedOverride}
                  onExpandedChange={handlePlanExpandedChange}
                />
              </MessageScrollerItem>
            )}
            {approval && onAnswerApproval && (
              <MessageScrollerItem key="in-turn-approval" messageId={`${session.id}-approval`} role="listitem" className="mt-3">
                <SessionApproval
                  approval={approval}
                  disabled={approvalDisabled}
                  onAnswer={onAnswerApproval}
                  onAllowAuto={onAllowAuto}
                />
              </MessageScrollerItem>
            )}
            {busy && modelActivity?.retry && onCancelRetry && (
              <MessageScrollerItem key="in-turn-retry" messageId={`${session.id}-retry`} role="listitem" className="mt-3">
                <SessionRetry
                  retry={modelActivity.retry}
                  disabled={retryDisabled}
                  onCancel={onCancelRetry}
                />
              </MessageScrollerItem>
            )}
            {((backgroundTasks && backgroundTasks.some(task => task.status === "running")) || (loops && loops.length > 0) || Boolean(inspectBgTaskId)) && (
              <MessageScrollerItem key="in-turn-wakeup" messageId={`${session.id}-wakeup`} role="listitem" className="mt-2.5">
                <TurnWakeupCard
                  sessionId={session.id}
                  backgroundTasks={backgroundTasks}
                  loops={loops}
                  awaitingWakeup={awaitingWakeup}
                  disabled={wakeupDisabled}
                  onInspectTask={handleInspectBackgroundTask}
                  externalInspectTaskId={inspectBgTaskId}
                  onClearExternalInspect={() => setInspectBgTaskId(null)}
                />
              </MessageScrollerItem>
            )}
          </MessageScrollerContent>
        </MessageScrollerViewport>
        <SessionOutline sessionId={session.id} entries={outlineEntries} viewportRef={viewportRef} />
        <MessageScrollerButton generating={busy && connected && phase !== "stopping" && phase !== "saving"} aria-label={t("sessions:scrollBottom")} className="size-8 rounded-full border border-border bg-background text-foreground shadow-sm hover:bg-muted dark:bg-card" />
      </MessageScroller>
    </MessageScrollerProvider>

    <div role="status" aria-live="polite" className="sr-only">{statusAnnouncement}</div>

    <AlertDialog open={Boolean(rewindTarget)} onOpenChange={open => { if (!mutating && !open) closeRewindDialog(); }}>
      <AlertDialogContent size="default" className="block max-w-md space-y-4 p-5">
        <AlertDialogTitle className="text-base leading-[1.35] font-semibold tracking-[-0.015em]">
          {t("sessions:rewindTitle")}
        </AlertDialogTitle>
        <AlertDialogDescription className="text-[0.8125rem] leading-[1.55] text-muted-foreground">
          {rewindMode === "code"
            ? t("sessions:rewind.codeOnlyDescription", { count: affectedFiles.length })
            : t("sessions:rewindDescription", { count: rewindTarget ? Math.max(1, totalUserTurns - rewindTarget.turnIndex) : 1 })}
        </AlertDialogDescription>

        <fieldset className="space-y-2" disabled={mutating}>
          <legend className="text-xs font-medium text-foreground">{t("sessions:rewind.modeLegend")}</legend>
          {(["both", "conversation", "code"] as const).map(option => {
            const unavailable = option !== "conversation" && !hasFileCheckpoints;
            const checked = rewindMode === option;
            const labelKey = option === "both"
              ? "sessions:rewind.modeBoth"
              : option === "code"
                ? "sessions:rewind.modeCode"
                : "sessions:rewind.modeConversation";
            const hintKey = option === "both"
              ? "sessions:rewind.modeBothHint"
              : option === "code"
                ? "sessions:rewind.modeCodeHint"
                : "sessions:rewind.modeConversationHint";
            return (
              <label
                key={option}
                className={cn(
                  "flex cursor-pointer items-start gap-2.5 rounded-lg border px-3 py-2.5 text-left transition-colors has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring has-[:focus-visible]:ring-offset-1",
                  checked ? "border-foreground/40 bg-muted/60" : "border-border/80 bg-background hover:bg-muted/30",
                  unavailable && "cursor-not-allowed opacity-55",
                )}
              >
                <input
                  type="radio"
                  name="rewind-mode"
                  value={option}
                  checked={checked}
                  disabled={mutating || unavailable}
                  onChange={() => setRewindMode(option)}
                  className="sr-only"
                />
                <span
                  aria-hidden="true"
                  className={cn(
                    "mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border",
                    checked ? "border-foreground bg-foreground text-background" : "border-muted-foreground/50",
                  )}
                >
                  {checked && <Check className="size-2.5 stroke-[2.5]" />}
                </span>
                <span className="min-w-0 flex-1 space-y-0.5">
                  <span className="block text-xs leading-[1.4] font-medium text-foreground">{t(labelKey)}</span>
                  <span className="block text-[0.75rem] leading-[1.45] text-muted-foreground">{t(hintKey)}</span>
                </span>
              </label>
            );
          })}
        </fieldset>

        {previewLoading ? (
          <p className="text-xs text-muted-foreground">{t("sessions:rewind.loadingCheckpoints")}</p>
        ) : hasFileCheckpoints ? (
          <div className="space-y-2 rounded-lg border border-border/80 bg-muted/25 p-3">
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="font-medium text-foreground">
                {t("sessions:rewind.filesHeading", { count: affectedFiles.length })}
              </span>
              {externallyModifiedCount > 0 && (
                <span className="inline-flex items-center gap-1 text-[0.75rem] font-medium text-status-warning">
                  <AlertTriangle className="size-3.5 shrink-0" aria-hidden="true" />
                  {t("sessions:rewind.externalWarningCount", { count: externallyModifiedCount })}
                </span>
              )}
            </div>
            <ul className="max-h-40 space-y-1.5 overflow-y-auto overscroll-contain" aria-label={t("sessions:rewind.filesListLabel")}>
              {affectedFiles.map(file => (
                <li key={file.path} className="flex items-center justify-between gap-2 text-xs">
                  <span className="min-w-0 flex-1 truncate font-mono text-[0.75rem] text-foreground" title={file.path}>
                    {file.path}
                  </span>
                  <span className="flex shrink-0 items-center gap-1.5">
                    {file.externallyModified && (
                      <span className="inline-flex items-center gap-1 rounded bg-status-warning-bg px-1.5 py-0.5 text-[0.6875rem] font-medium text-status-warning">
                        <AlertTriangle className="size-3" aria-hidden="true" />
                        {t("sessions:rewind.externalBadge")}
                      </span>
                    )}
                    {file.alreadyAtTarget ? (
                      <span className="rounded bg-muted px-1.5 py-0.5 text-[0.6875rem] text-muted-foreground">
                        {t("sessions:rewind.unchangedBadge")}
                      </span>
                    ) : file.action === "delete" ? (
                      <span className="inline-flex items-center gap-1 rounded bg-status-danger-bg px-1.5 py-0.5 text-[0.6875rem] font-medium text-status-danger">
                        <FileMinus2 className="size-3" aria-hidden="true" />
                        {t("sessions:rewind.deleteBadge")}
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-[0.6875rem] font-medium text-foreground">
                        <RotateCcw className="size-3" aria-hidden="true" />
                        {t("sessions:rewind.restoreBadge")}
                      </span>
                    )}
                  </span>
                </li>
              ))}
            </ul>
            <p className="text-[0.72rem] leading-[1.45] text-muted-foreground">
              {t("sessions:rewind.scopeNote")}
            </p>
          </div>
        ) : onLoadRewindPreview ? (
          <p className="rounded-lg border border-border/60 bg-muted/20 px-3 py-2 text-xs leading-[1.45] text-muted-foreground">
            {t("sessions:rewind.noFileChanges")}
          </p>
        ) : null}

        {mutateError && <p role="alert" className="text-xs leading-[1.45] text-status-danger">{mutateError}</p>}
        <div className="flex justify-end gap-2 pt-1">
          <AlertDialogCancel size="sm" disabled={mutating}>{t("sessions:cancelEdit")}</AlertDialogCancel>
          <Button variant="destructive" size="sm" disabled={mutating} onClick={() => { void confirmRewind(); }}>
            {mutating
              ? t("sessions:rewinding")
              : rewindMode === "both" && hasFileCheckpoints
                ? t("sessions:rewind.confirmBoth")
                : rewindMode === "code" && hasFileCheckpoints
                  ? t("sessions:rewind.confirmCode")
                  : t("sessions:rewindConfirm")}
          </Button>
        </div>
      </AlertDialogContent>
    </AlertDialog>
    </>
  );
});
