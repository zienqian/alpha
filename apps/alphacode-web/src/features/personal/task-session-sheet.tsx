import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  Clock,
  FileText,
  GitBranch,
  LoaderCircle,
  RefreshCw,
} from "lucide-react";
import { useTranslation } from "@/i18n/react";
import type { Translate } from "@/i18n/instance";
import { ChatMessage } from "@/components/ai-elements/message";
import { ReplyProgress } from "@/components/ai-elements/chain-of-thought";
import { LocalFileLinks } from "@/components/local-file-links";
import { Button } from "@/components/ui/button";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { TooltipProvider } from "@/components/ui/tooltip";
import { SessionApiError } from "@/features/sessions/api";
import type { ConnectionStatus } from "@/features/sessions/application/session-gateway";
import { buildSessionHistory } from "@/features/sessions/domain/history";
import { formatProcessTimestamp, TurnProcess } from "@/features/sessions/tool-message";
import type { SessionMessage } from "@/features/sessions/types";
import { presentLocalResult, presentNote } from "@/i18n/presentation";
import { cn } from "@/lib/utils";
import {
  alfiDocumentURL,
  fetchAlfiTaskSession,
  subscribeAlfiTaskSession,
  type PersonalActiveTaskSummary,
  type PersonalTaskSessionView,
} from "./api";

export function isActivePersonalTaskStatus(status: string): boolean {
  return status === "queued" || status === "running" || status === "waiting_confirm";
}

export function presentPersonalTaskStatus(t: Translate, status: string): string {
  switch (status) {
    case "queued": return t("workspace:alfiTaskStatusQueued");
    case "running": return t("workspace:alfiTaskStatusRunning");
    case "waiting_confirm": return t("workspace:alfiTaskStatusWaitingConfirm");
    case "completed": return t("workspace:alfiTaskStatusCompleted");
    case "failed": return t("workspace:alfiTaskStatusFailed");
    case "cancelled": return t("workspace:alfiTaskStatusCancelled");
    case "interrupted": return t("workspace:alfiTaskStatusInterrupted");
    default: return status;
  }
}

export function personalTaskStatusDotClass(status: string): string {
  switch (status) {
    case "running": return "bg-status-success motion-safe:animate-pulse";
    case "queued": return "bg-foreground/65 motion-safe:animate-pulse";
    case "waiting_confirm": return "bg-status-warning";
    case "completed": return "bg-status-success/80";
    case "failed":
    case "interrupted":
      return "bg-status-danger";
    default:
      return "bg-muted-foreground/50";
  }
}

function presentPersonalTaskKind(t: Translate, kind: PersonalActiveTaskSummary["kind"]): string {
  switch (kind) {
    case "coding": return t("workspace:alfiTaskKindCoding");
    case "research": return t("workspace:alfiTaskKindResearch");
    case "personal_doc": return t("workspace:alfiTaskKindDocument");
  }
}

function statusPillClass(status: string): string {
  switch (status) {
    case "running":
      return "border-status-success-border bg-status-success-bg text-status-success";
    case "queued":
      return "border-border bg-muted text-foreground";
    case "waiting_confirm":
      return "border-status-warning-border bg-status-warning-bg text-status-warning";
    case "completed":
      return "border-status-success-border bg-status-success-bg text-status-success";
    case "failed":
    case "interrupted":
      return "border-status-danger-border bg-status-danger-bg text-status-danger";
    default:
      return "border-border bg-muted text-muted-foreground";
  }
}

function basenameOf(rawPath: string): string {
  const normalized = rawPath.replace(/\\/g, "/").replace(/\/+$/, "");
  return normalized.split("/").at(-1) || rawPath;
}

export interface AlfiTaskSessionSheetProps {
  readonly task: PersonalActiveTaskSummary | null;
  readonly onOpenChange: (open: boolean) => void;
}

interface TaskSessionLoadState {
  readonly key: string;
  readonly view: PersonalTaskSessionView | null;
  readonly loading: boolean;
  readonly errorCode: string | null;
  readonly connection: ConnectionStatus;
}

export function AlfiTaskSessionSheet({ task, onOpenChange }: AlfiTaskSessionSheetProps) {
  const { t, i18n } = useTranslation();
  const [loadState, setLoadState] = useState<TaskSessionLoadState | null>(null);
  const [reloadToken, setReloadToken] = useState(0);

  const scrollRef = useRef<HTMLDivElement>(null);
  const stickToBottomRef = useRef(true);
  const taskId = task?.id ?? null;
  const requestKey = taskId ? `${taskId}:${reloadToken}` : null;

  const matched = requestKey && loadState?.key === requestKey ? loadState : null;
  const view = matched?.view ?? null;
  const loading = requestKey ? (matched ? matched.loading : true) : false;
  const errorCode = matched?.errorCode ?? null;
  const connection: ConnectionStatus = matched?.connection ?? "connected";

  useEffect(() => {
    if (!taskId || !requestKey) return;

    const controller = new AbortController();
    let streamController: AbortController | null = null;
    let active = true;
    stickToBottomRef.current = true;

    void (async () => {
      try {
        const initial = await fetchAlfiTaskSession(taskId, controller.signal);
        if (!active || controller.signal.aborted) return;
        setLoadState({
          key: requestKey,
          view: initial,
          loading: false,
          errorCode: null,
          connection: "connected",
        });

        const shouldStream = initial.busy || isActivePersonalTaskStatus(initial.task.status);
        if (!shouldStream) return;

        streamController = new AbortController();
        const abortStream = () => streamController?.abort();
        controller.signal.addEventListener("abort", abortStream, { once: true });

        await subscribeAlfiTaskSession(
          taskId,
          next => {
            if (!active) return;
            setLoadState(prev => {
              const prevView = prev?.key === requestKey ? prev.view : null;
              const nextView =
                prevView && prevView.instanceId === next.instanceId && prevView.sequence > next.sequence
                  ? prevView
                  : next;
              return {
                key: requestKey,
                view: nextView,
                loading: false,
                errorCode: null,
                connection: prev?.key === requestKey ? prev.connection : "connected",
              };
            });
            if (!next.busy && !isActivePersonalTaskStatus(next.task.status)) {
              streamController?.abort();
            }
          },
          streamController.signal,
          status => {
            if (!active) return;
            setLoadState(prev => (
              prev && prev.key === requestKey
                ? { ...prev, connection: status }
                : prev
            ));
          },
        );
      } catch (error) {
        if (!active || controller.signal.aborted) return;
        const code = error instanceof SessionApiError ? error.code : "SERVER_UNAVAILABLE";
        setLoadState({
          key: requestKey,
          view: null,
          loading: false,
          errorCode: code,
          connection: "connected",
        });
      }
    })();

    return () => {
      active = false;
      controller.abort();
      streamController?.abort();
    };
  }, [taskId, requestKey]);

  const sessionMessages: SessionMessage[] = useMemo(
    () => (view?.messages ?? []).map(({ text, ...message }) => ({ ...message, content: text ?? "" })),
    [view?.messages],
  );

  const isConnected = connection === "connected";
  const busy = Boolean(view?.busy);
  const phase = view?.phase ?? "idle";

  const { items, finalReplyIds, lastTurnProcessId, hasCurrentTurnReply, streamingReply } = useMemo(
    () => buildSessionHistory(sessionMessages, busy, phase, isConnected),
    [sessionMessages, busy, phase, isConnected],
  );

  const lastMessageContent = sessionMessages.at(-1)?.content ?? "";
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !view || !stickToBottomRef.current) return;
    if (view.busy) {
      el.scrollTop = el.scrollHeight;
    }
  }, [view, sessionMessages.length, lastMessageContent]);

  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    stickToBottomRef.current = distance < 80;
  }, []);

  const displayTitle = view?.task.title ?? task?.title ?? t("workspace:alfiTaskSessionTitle");
  const displayStatus = view?.task.status ?? task?.status ?? "completed";
  const displayKind = view?.task.kind ?? task?.kind ?? "research";
  const displayOutputRef = view?.task.outputRef ?? task?.outputRef;
  const displayUpdatedAt = view?.task.updatedAt ?? task?.updatedAt;
  const formattedTime = useMemo(() => {
    if (!displayUpdatedAt) return undefined;
    const ms = Date.parse(displayUpdatedAt);
    return Number.isFinite(ms) ? formatProcessTimestamp(ms, i18n.language) : undefined;
  }, [displayUpdatedAt, i18n.language]);

  const isLive = busy || isActivePersonalTaskStatus(displayStatus);
  const hasAssistantReply = sessionMessages.some(msg => msg.role === "assistant" && msg.content.trim().length > 0);
  const showSummaryCallout = Boolean(
    view?.task.resultSummary
    && (displayStatus === "failed" || displayStatus === "interrupted" || displayStatus === "cancelled" || !hasAssistantReply),
  );
  const hasSpecialStatus = !isConnected || phase === "stopping" || phase === "saving" || Boolean(view?.modelActivity?.retry);

  return (
    <Sheet open={Boolean(task)} onOpenChange={onOpenChange}>
      <SheetContent
        side="right"
        className="flex h-full w-[92vw] max-w-none flex-col gap-0 p-0 sm:max-w-[680px]"
      >
        <SheetHeader className="shrink-0 gap-2 border-b border-border/80 px-5 py-4 pe-12">
          <div className="flex items-center gap-2.5">
            <SheetTitle className="min-w-0 flex-1 truncate text-[15px] leading-snug tracking-[-0.015em]">
              {displayTitle}
            </SheetTitle>
            <span
              className={cn(
                "inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium",
                statusPillClass(displayStatus),
              )}
            >
              <span className={cn("size-1.5 rounded-full", personalTaskStatusDotClass(displayStatus))} aria-hidden="true" />
              <span>{presentPersonalTaskStatus(t, displayStatus)}</span>
            </span>
          </div>

          <SheetDescription asChild>
            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-muted-foreground">
              <span>{presentPersonalTaskKind(t, displayKind)}</span>
              {view?.modelId && (
                <>
                  <span aria-hidden="true" className="text-muted-foreground/40">·</span>
                  <span className="max-w-[200px] truncate font-mono text-[11px] text-foreground/80" title={view.modelId}>
                    {view.modelId}
                  </span>
                </>
              )}
              {view?.task.worktreeBranch && (
                <>
                  <span aria-hidden="true" className="text-muted-foreground/40">·</span>
                  <span className="inline-flex max-w-[200px] items-center gap-1 truncate font-mono text-[11px]" title={view.task.worktreeBranch}>
                    <GitBranch className="size-3 shrink-0" aria-hidden="true" />
                    <span className="truncate">{view.task.worktreeBranch}</span>
                  </span>
                </>
              )}
              {isLive ? (
                <>
                  <span aria-hidden="true" className="text-muted-foreground/40">·</span>
                  <span className="inline-flex items-center gap-1 text-foreground/80">
                    {connection === "reconnecting"
                      ? t("workspace:alfiTaskSessionReconnecting")
                      : t("workspace:alfiTaskSessionLive")}
                  </span>
                  {(view?.pendingInputCount ?? 0) > 0 && (
                    <>
                      <span aria-hidden="true" className="text-muted-foreground/40">·</span>
                      <span className="tabular-nums text-foreground/85">
                        {t("workspace:alfiTaskSessionPendingBatch", { count: view?.pendingInputCount ?? 0 })}
                      </span>
                    </>
                  )}
                </>
              ) : formattedTime ? (
                <>
                  <span aria-hidden="true" className="text-muted-foreground/40">·</span>
                  <span className="inline-flex items-center gap-1 tabular-nums">
                    <Clock className="size-3 shrink-0" aria-hidden="true" />
                    <span>{formattedTime}</span>
                  </span>
                </>
              ) : null}
              {displayOutputRef && (
                <>
                  <span aria-hidden="true" className="text-muted-foreground/40">·</span>
                  <a
                    href={alfiDocumentURL(displayOutputRef)}
                    target="_blank"
                    rel="noreferrer noopener"
                    className="inline-flex max-w-[180px] items-center gap-1 truncate font-medium text-foreground/85 underline decoration-foreground/30 underline-offset-2 transition-colors hover:text-foreground hover:decoration-foreground"
                    title={displayOutputRef}
                  >
                    <FileText className="size-3 shrink-0" aria-hidden="true" />
                    <span className="truncate">{basenameOf(displayOutputRef)}</span>
                  </a>
                </>
              )}
            </div>
          </SheetDescription>
        </SheetHeader>

        <div
          ref={scrollRef}
          onScroll={handleScroll}
          className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-4 [scrollbar-width:thin]"
        >
          {loading && !view && (
            <div role="status" className="flex items-center gap-2 py-8 text-xs text-muted-foreground">
              <LoaderCircle className="size-4 shrink-0 motion-safe:animate-spin" aria-hidden="true" />
              <span>{t("workspace:alfiTaskSessionLoading")}</span>
            </div>
          )}

          {errorCode && !view && (
            <div role="alert" className="flex flex-col items-start gap-3 rounded-xl border border-border bg-muted/35 p-4 text-xs">
              <div className="flex items-center gap-2 font-medium text-foreground">
                <AlertCircle className="size-4 shrink-0 text-status-danger" aria-hidden="true" />
                <span>
                  {errorCode === "TASK_NOT_FOUND"
                    ? t("workspace:alfiTaskSessionNotFound")
                    : t("workspace:alfiTaskSessionLoadFailed")}
                </span>
              </div>
              {errorCode !== "TASK_NOT_FOUND" && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setReloadToken(prev => prev + 1)}
                  className="h-7 gap-1.5 text-xs"
                >
                  <RefreshCw className="size-3" aria-hidden="true" />
                  <span>{t("workspace:alfiRetry")}</span>
                </Button>
              )}
            </div>
          )}

          {view && (
            <TooltipProvider>
            <LocalFileLinks sessionId={view.task.workerSessionId} resolveUrl={alfiDocumentURL}>
              <div className="space-y-3.5">
                {view.task.goal && items.length === 0 && (
                  <div className="rounded-xl border border-border/80 bg-muted/30 px-3.5 py-2.5 text-xs">
                    <div className="font-medium text-muted-foreground">{t("workspace:alfiTaskSessionGoal")}</div>
                    <p className="mt-1 whitespace-pre-wrap break-words leading-relaxed text-foreground">
                      {view.task.goal}
                    </p>
                  </div>
                )}

                {items.length === 0 && !busy && (
                  <p role="status" className="py-2 text-xs text-muted-foreground">
                    {t("workspace:alfiTaskSessionEmpty")}
                  </p>
                )}

                {items.length === 0 && busy && (
                  <div role="status" className="flex items-center gap-2 py-2 text-xs text-muted-foreground">
                    <LoaderCircle className="size-3.5 shrink-0 motion-safe:animate-spin" aria-hidden="true" />
                    <span>
                      {displayStatus === "queued"
                        ? t("workspace:alfiTaskSessionQueuedHint")
                        : t("workspace:alfiTaskSessionStartingHint")}
                    </span>
                  </div>
                )}

                {items.map(item => {
                  if (item.type === "process") {
                    const isLastProcess = item.id === lastTurnProcessId;
                    return (
                      <article key={item.id} aria-label={t("tools:activity")}>
                        <TurnProcess
                          messages={item.messages}
                          durationMs={item.durationMs}
                          completedAt={item.completedAt}
                          active={busy && isLastProcess}
                          toolsActive={busy && isConnected && phase !== "stopping" && phase !== "saving" && isLastProcess}
                          live={busy && !hasCurrentTurnReply && isLastProcess}
                          defaultOpen
                          startedAt={busy && isLastProcess ? view.activeRunStartedAt : undefined}
                          trailingActivity={busy && !hasCurrentTurnReply && hasSpecialStatus && isLastProcess
                            ? <ReplyProgress hasContent={false} phase={phase} connected={isConnected} activity={view.modelActivity} />
                            : undefined}
                        />
                      </article>
                    );
                  }
                  if (item.type === "preview") {
                    return null;
                  }
                  const text = item.message.localResult
                    ? presentLocalResult(t, item.message.localResult)
                    : item.message.content;
                  const hasBody = Boolean(text.trim() || (busy && item.message.streaming));
                  return (
                    <article
                      key={item.id}
                      aria-label={item.message.role === "user" ? t("sessions:userMessage") : t("sessions:assistantMessage")}
                    >
                      {hasBody && (
                        <ChatMessage
                          role={item.message.role}
                          content={text}
                          streaming={busy && item.message.streaming}
                          showCopy={item.message.role === "user" || finalReplyIds.has(item.id)}
                        />
                      )}
                      {item.message.note && (
                        <p className="mt-1.5 text-xs leading-[1.45] text-muted-foreground">
                          {presentNote(t, item.message)}
                        </p>
                      )}
                    </article>
                  );
                })}

                {busy && items.length > 0 && !lastTurnProcessId && !hasCurrentTurnReply && (
                  <article aria-label={t("tools:activity")}>
                    <TurnProcess
                      messages={[]}
                      active
                      toolsActive={isConnected && phase !== "stopping" && phase !== "saving"}
                      live
                      defaultOpen
                      startedAt={view.activeRunStartedAt}
                      trailingActivity={<ReplyProgress hasContent={false} phase={phase} connected={isConnected} activity={view.modelActivity} />}
                    />
                  </article>
                )}

                {busy && hasSpecialStatus && hasCurrentTurnReply && (
                  <ReplyProgress hasContent={streamingReply} phase={phase} connected={isConnected} activity={view.modelActivity} />
                )}

                {showSummaryCallout && view.task.resultSummary && (
                  <div
                    role={displayStatus === "failed" || displayStatus === "interrupted" ? "alert" : "status"}
                    className={cn(
                      "rounded-xl border px-3.5 py-2.5 text-xs leading-relaxed",
                      displayStatus === "failed" || displayStatus === "interrupted"
                        ? "border-status-danger-border bg-status-danger-bg/60 text-status-danger"
                        : "border-border/80 bg-muted/35 text-foreground",
                    )}
                  >
                    <div className="font-medium">{t("workspace:alfiTaskSessionSummary")}</div>
                    <p className="mt-1 whitespace-pre-wrap break-words">{view.task.resultSummary}</p>
                  </div>
                )}
              </div>
            </LocalFileLinks>
            </TooltipProvider>
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}
