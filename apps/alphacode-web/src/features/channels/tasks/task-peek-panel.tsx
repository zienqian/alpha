import { useMemo, useState, type ReactNode } from "react";
import {
  ArrowUpRight,
  Check,
  ChevronDown,
  ChevronUp,
  CircleUser,
  Copy,
  GitBranch,
  GitPullRequest,
  Hash,
  Lock,
  RefreshCw,
  Send,
  Trash2,
  X,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { useTranslation } from "@/i18n/react";
import type {
  ChannelAgentRecord,
  ChannelSummaryView,
  ChannelTaskPriority,
  ChannelTaskRecord,
  ChannelTaskStatus,
  ChannelThreadView,
} from "../api";
import {
  TASK_PRIORITY_LABEL_KEY,
  TASK_STATUS_LABEL_KEY,
  formatChannelLabel,
  formatRelativeTime,
} from "./task-config";
import { AgentAvatar, PriorityIcon, StatusIcon } from "./task-icons";
import { AssigneePicker, PriorityPicker, StatusPicker } from "./task-pickers";
import { TaskDescriptionEditor } from "./task-description-editor";

function PropRow({
  label,
  children,
  interactive = true,
}: {
  readonly label: ReactNode;
  readonly children: ReactNode;
  readonly interactive?: boolean;
}) {
  return (
    <div
      className={cn(
        "-mx-2 col-span-2 grid min-h-8 grid-cols-subgrid items-center rounded-md px-2 text-xs",
        interactive && "transition-colors hover:bg-accent/50",
      )}
    >
      <span className="flex min-h-8 items-center text-muted-foreground">{label}</span>
      <div className="flex min-h-8 min-w-0 items-center gap-1.5">{children}</div>
    </div>
  );
}

type ActivityTab = "all" | "comments";

export function TaskPeekPanel({
  task,
  agents,
  channels,
  threadView,
  canPrev,
  canNext,
  gitBusy,
  gitMessage,
  onPrev,
  onNext,
  onClose,
  onOpenChannel,
  onCopyKey,
  onRequestDelete,
  onUpdateTask,
  onInitWorktree,
  onCreatePr,
  onSyncPr,
  onSendReply,
}: {
  readonly task: ChannelTaskRecord;
  readonly agents: readonly ChannelAgentRecord[];
  readonly channels: readonly ChannelSummaryView[];
  readonly threadView: ChannelThreadView | null;
  readonly canPrev: boolean;
  readonly canNext: boolean;
  readonly gitBusy: boolean;
  readonly gitMessage: string | null;
  readonly onPrev: () => void;
  readonly onNext: () => void;
  readonly onClose: () => void;
  readonly onOpenChannel: () => void;
  readonly onCopyKey: () => void;
  readonly onRequestDelete: () => void;
  readonly onUpdateTask: (patch: {
    readonly title?: string;
    readonly description?: string;
    readonly status?: ChannelTaskStatus;
    readonly priority?: ChannelTaskPriority;
    readonly assigneeAgentId?: string | null;
  }) => void;
  readonly onInitWorktree: () => void;
  readonly onCreatePr: () => void;
  readonly onSyncPr: () => void;
  readonly onSendReply: (content: string) => Promise<void>;
}) {
  const { t, i18n } = useTranslation();
  const draftKey = `${task.id}\0${task.title}\0${task.description ?? ""}`;
  const [titleEdit, setTitleEdit] = useState<{ readonly key: string; readonly value: string } | null>(null);
  const [descEdit, setDescEdit] = useState<{ readonly key: string; readonly value: string } | null>(null);
  const [replyText, setReplyText] = useState("");
  const [replyBusy, setReplyBusy] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [activityTab, setActivityTab] = useState<ActivityTab>("all");

  const titleDraft = titleEdit?.key === draftKey ? titleEdit.value : task.title;
  const descDraft = descEdit?.key === draftKey ? descEdit.value : (task.description ?? "");
  const copied = copiedKey === draftKey;

  const assignee = task.assigneeAgentId ? agents.find(a => a.id === task.assigneeAgentId) : undefined;
  const channel = channels.find(c => c.id === task.channelId);

  const visibleReplies = useMemo(() => {
    const replies = threadView?.replies ?? [];
    if (activityTab === "comments") {
      return replies.filter(r => r.authorKind !== "system");
    }
    return replies;
  }, [threadView?.replies, activityTab]);

  function commitTitle() {
    const trimmed = titleDraft.trim();
    if (!trimmed) {
      setTitleEdit(null);
      return;
    }
    if (trimmed !== task.title) {
      onUpdateTask({ title: trimmed });
    }
  }

  function commitDescription() {
    const trimmed = descDraft.trim();
    if (trimmed !== (task.description ?? "")) {
      onUpdateTask({ description: trimmed });
    }
  }

  async function handleSendReply() {
    const content = replyText.trim();
    if (!content || replyBusy) return;
    setReplyBusy(true);
    try {
      await onSendReply(content);
      setReplyText("");
    } finally {
      setReplyBusy(false);
    }
  }

  function handleCopy() {
    onCopyKey();
    const keyAtCopy = draftKey;
    setCopiedKey(keyAtCopy);
    window.setTimeout(() => setCopiedKey(curr => (curr === keyAtCopy ? null : curr)), 1400);
  }

  return (
    <aside
      data-task-peek=""
      aria-label={t("channels:tasks.peek.ariaLabel")}
      className="absolute inset-y-2 right-2 z-30 flex w-[min(460px,calc(100%-1rem))] flex-col overflow-hidden rounded-xl border border-border/80 bg-background shadow-(--shadow-overlay) animate-in fade-in-0 slide-in-from-right-3 duration-180"
    >
      {/* Top Bar */}
      <div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-border px-3">
        <div className="flex min-w-0 items-center gap-1">
          <Button
            variant="ghost"
            size="icon-xs"
            disabled={!canPrev}
            onClick={onPrev}
            aria-label={t("channels:tasks.peek.prevTaskAria")}
            title={t("channels:tasks.peek.prevTaskTitle")}
            className="text-muted-foreground"
          >
            <ChevronUp className="size-3.5" aria-hidden="true" />
          </Button>
          <Button
            variant="ghost"
            size="icon-xs"
            disabled={!canNext}
            onClick={onNext}
            aria-label={t("channels:tasks.peek.nextTaskAria")}
            title={t("channels:tasks.peek.nextTaskTitle")}
            className="text-muted-foreground"
          >
            <ChevronDown className="size-3.5" aria-hidden="true" />
          </Button>
          <button
            type="button"
            onClick={handleCopy}
            title={t("channels:tasks.peek.copyKeyTitle")}
            className="ml-1 inline-flex cursor-pointer items-center gap-1 rounded px-1.5 py-0.5 font-mono text-xs font-medium tabular-nums text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            <span>{task.key}</span>
            {copied ? (
              <Check className="size-3 text-status-success" aria-hidden="true" />
            ) : (
              <Copy className="size-2.5 opacity-65" aria-hidden="true" />
            )}
          </button>
        </div>

        <div className="flex shrink-0 items-center gap-0.5">
          <Button
            variant="ghost"
            size="icon-xs"
            onClick={onOpenChannel}
            aria-label={t("channels:tasks.peek.openChannelAria")}
            title={t("channels:tasks.peek.openChannelTitle")}
            className="text-muted-foreground hover:text-foreground"
          >
            <ArrowUpRight className="size-3.5" aria-hidden="true" />
          </Button>
          <Button
            variant="ghost"
            size="icon-xs"
            onClick={onRequestDelete}
            aria-label={t("channels:tasks.contextMenu.deleteTask")}
            title={t("channels:tasks.contextMenu.deleteTask")}
            className="text-muted-foreground hover:text-status-danger"
          >
            <Trash2 className="size-3.5" aria-hidden="true" />
          </Button>
          <Button
            variant="ghost"
            size="icon-xs"
            onClick={onClose}
            aria-label={t("channels:tasks.peek.closeAria")}
            title={t("channels:tasks.createDialog.closeTitle")}
            className="text-muted-foreground hover:text-foreground"
          >
            <X className="size-3.5" aria-hidden="true" />
          </Button>
        </div>
      </div>

      {/* Scrollable Detail Content */}
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain px-5 py-4">
        {/* Editable Title */}
        <input
          value={titleDraft}
          onChange={e => setTitleEdit({ key: draftKey, value: e.target.value })}
          onBlur={commitTitle}
          onKeyDown={e => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing) {
              e.currentTarget.blur();
            }
          }}
          aria-label={t("channels:tasks.peek.editTitleAria")}
          className="w-full bg-transparent text-base leading-snug font-semibold tracking-[-0.01em] text-foreground outline-none"
        />

        {/* TipTap Markdown Description */}
        <div className="mt-2">
          <TaskDescriptionEditor
            key={`peek-desc-${task.id}`}
            value={descDraft}
            placeholder={t("channels:tasks.peek.descPlaceholder")}
            ariaLabel={t("channels:tasks.peek.editDescAria")}
            minHeightClass="min-h-[56px]"
            onChange={value => setDescEdit({ key: draftKey, value })}
            onBlur={commitDescription}
          />
        </div>

        {/* Properties Grid (Multica PropRow subgrid) */}
        <div className="mt-4 grid grid-cols-[auto_1fr] gap-x-6 gap-y-0.5 border-t border-separator pt-3">
          <PropRow label={t("channels:tasks.contextMenu.status")}>
            <StatusPicker
              value={task.status}
              onChange={status => onUpdateTask({ status })}
              trigger={
                <button
                  type="button"
                  aria-label={t("channels:tasks.peek.changeStatusAria")}
                  className="flex h-7 w-full cursor-pointer items-center gap-1.5 text-left text-xs font-medium text-foreground"
                >
                  <StatusIcon status={task.status} className="size-3.5" />
                  <span>{t(TASK_STATUS_LABEL_KEY[task.status])}</span>
                </button>
              }
            />
          </PropRow>

          <PropRow label={t("channels:tasks.priorityLabel")}>
            <PriorityPicker
              value={task.priority}
              onChange={priority => onUpdateTask({ priority })}
              trigger={
                <button
                  type="button"
                  aria-label={t("channels:tasks.peek.changePriorityAria")}
                  className="flex h-7 w-full cursor-pointer items-center gap-1.5 text-left text-xs font-medium text-foreground"
                >
                  <PriorityIcon priority={task.priority} className="size-3.5" />
                  <span className={cn(task.priority === "none" && "font-normal text-muted-foreground")}>
                    {t(TASK_PRIORITY_LABEL_KEY[task.priority])}
                  </span>
                </button>
              }
            />
          </PropRow>

          <PropRow label={t("channels:tasks.assignee")}>
            <AssigneePicker
              value={task.assigneeAgentId ?? null}
              agents={agents}
              onChange={assigneeAgentId => onUpdateTask({ assigneeAgentId })}
              trigger={
                <button
                  type="button"
                  aria-label={t("channels:tasks.peek.changeAssigneeAria")}
                  className="flex h-7 w-full cursor-pointer items-center gap-1.5 text-left text-xs text-foreground"
                >
                  {assignee ? (
                    <>
                      <AgentAvatar agent={assignee} size="xs" />
                      <span className="truncate font-mono">@{assignee.handle}</span>
                    </>
                  ) : (
                    <>
                      <CircleUser className="size-3.5 text-muted-foreground" aria-hidden="true" />
                      <span className="text-muted-foreground">{t("channels:tasks.unassigned")}</span>
                    </>
                  )}
                </button>
              }
            />
          </PropRow>

          <PropRow label={t("channels:tasks.channel")}>
            <button
              type="button"
              onClick={onOpenChannel}
              className="flex h-7 w-full cursor-pointer items-center gap-1.5 text-left text-xs text-foreground hover:underline"
            >
              {channel?.kind === "private" ? (
                <Lock className="size-3 text-muted-foreground" aria-hidden="true" />
              ) : (
                <Hash className="size-3 text-muted-foreground" aria-hidden="true" />
              )}
              <span className="truncate">
                {channel ? formatChannelLabel(channel) : `#${task.channelId}`}
              </span>
            </button>
          </PropRow>

          <PropRow label={t("channels:tasks.peek.codeLabel")} interactive={false}>
            <div className="flex min-w-0 flex-wrap items-center gap-1.5 py-1">
              {!task.worktreeBranch ? (
                <Button
                  variant="ghost"
                  size="xs"
                  disabled={gitBusy}
                  onClick={onInitWorktree}
                  className="-ml-1.5 h-6 px-1.5 text-xs text-muted-foreground hover:text-foreground"
                >
                  <GitBranch className="size-3" aria-hidden="true" />
                  <span>{t("channels:tasks.peek.initWorktree")}</span>
                </Button>
              ) : (
                <>
                  <span
                    title={task.worktreePath ?? task.worktreeBranch}
                    className="inline-flex max-w-[180px] items-center gap-1 rounded-md bg-muted/70 px-1.5 py-0.5 font-mono text-[11px] text-foreground"
                  >
                    <GitBranch className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
                    <span className="truncate">{task.worktreeBranch}</span>
                  </span>
                  {!task.ghPrNumber ? (
                    <Button
                      variant="outline"
                      size="xs"
                      disabled={gitBusy}
                      onClick={onCreatePr}
                      className="h-6 px-2 text-[11px]"
                    >
                      <GitPullRequest className="size-3" aria-hidden="true" />
                      <span>{t("channels:tasks.peek.createPr")}</span>
                    </Button>
                  ) : (
                    <>
                      {task.ghPrUrl ? (
                        <a
                          href={task.ghPrUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1 rounded-md bg-muted/70 px-1.5 py-0.5 font-mono text-[11px] text-foreground underline-offset-2 hover:underline"
                        >
                          <GitPullRequest className="size-3" aria-hidden="true" />
                          <span>#{task.ghPrNumber}</span>
                        </a>
                      ) : (
                        <span className="inline-flex items-center gap-1 rounded-md bg-muted/70 px-1.5 py-0.5 font-mono text-[11px]">
                          <GitPullRequest className="size-3" aria-hidden="true" />
                          <span>#{task.ghPrNumber}</span>
                        </span>
                      )}
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        disabled={gitBusy}
                        onClick={onSyncPr}
                        aria-label={t("channels:tasks.peek.syncPrAria")}
                        title={t("channels:tasks.peek.syncPrAria")}
                      >
                        <RefreshCw className="size-3" aria-hidden="true" />
                      </Button>
                    </>
                  )}
                </>
              )}
            </div>
          </PropRow>
        </div>

        {gitMessage && (
          <p className="mt-1.5 font-mono text-[11px] text-muted-foreground">{gitMessage}</p>
        )}

        {/* Unified Activity / Comments Timeline */}
        <div className="mt-5 border-t border-separator pt-4">
          <div className="mb-3 flex items-center justify-between gap-2">
            <h3 className="text-xs font-semibold text-foreground">{t("channels:tasks.peek.activityHeading")}</h3>
            <div className="inline-flex rounded-md border border-border bg-muted/40 p-0.5 text-[11px]">
              <button
                type="button"
                onClick={() => setActivityTab("all")}
                className={cn(
                  "h-5 cursor-pointer rounded px-2 transition-colors",
                  activityTab === "all"
                    ? "bg-background font-medium text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {t("channels:tasks.all")}
              </button>
              <button
                type="button"
                onClick={() => setActivityTab("comments")}
                className={cn(
                  "h-5 cursor-pointer rounded px-2 transition-colors",
                  activityTab === "comments"
                    ? "bg-background font-medium text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {t("channels:tasks.peek.commentsOnly")}
              </button>
            </div>
          </div>

          {visibleReplies.length > 0 ? (
            <div className="flex flex-col gap-2.5">
              {visibleReplies.map(rep => (
                <div key={rep.id} className="rounded-lg border border-separator bg-muted/30 px-3 py-2.5 text-xs">
                  <div className="mb-1 flex items-center justify-between gap-2">
                    <span className="font-medium text-foreground">{rep.authorName}</span>
                    <span className="text-[11px] tabular-nums text-muted-foreground">
                      {formatRelativeTime(rep.createdAt, t, i18n.language)}
                    </span>
                  </div>
                  <p className="whitespace-pre-wrap leading-relaxed text-foreground/90">{rep.content}</p>
                </div>
              ))}
            </div>
          ) : (
            <p className="text-xs text-muted-foreground/75">{t("channels:tasks.peek.emptyDiscussion")}</p>
          )}
        </div>
      </div>

      {/* Sticky Comment Composer */}
      {task.threadRootId && (
        <div className="shrink-0 border-t border-border bg-background p-3">
          <div className="flex items-center gap-2 rounded-lg border border-border bg-muted/30 px-2.5 py-1.5 transition-colors focus-within:border-foreground/30 focus-within:bg-background">
            <input
              value={replyText}
              onChange={e => setReplyText(e.target.value)}
              onKeyDown={e => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void handleSendReply();
                }
              }}
              placeholder={t("channels:tasks.peek.replyPlaceholder")}
              className="h-6 min-w-0 flex-1 bg-transparent text-xs text-foreground outline-none placeholder:text-muted-foreground/65"
            />
            <Button
              size="icon-xs"
              disabled={replyBusy || !replyText.trim()}
              onClick={() => void handleSendReply()}
              aria-label={t("channels:tasks.peek.sendReplyAria")}
            >
              <Send className="size-3" aria-hidden="true" />
            </Button>
          </div>
        </div>
      )}
    </aside>
  );
}
