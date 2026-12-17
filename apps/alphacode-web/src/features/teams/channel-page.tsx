import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { useNavigate, useParams } from "react-router";
import {
  AlertTriangle,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  PanelRight,
  Play,
  RefreshCw,
  Reply,
  Square,
  Trash2,
  Wrench,
  X,
} from "lucide-react";
import { useTranslation } from "@/i18n/react";
import { Button } from "@/components/ui/button";
import { Markdown } from "@/components/markdown";
import { cn } from "@/lib/utils";
import {
  cancelTeamChannel,
  deleteTeamChannel,
  fetchTeamChannelArtifact,
  fetchTeamRoom,
  resumeTeamChannel,
  recoverTeamChannel,
  TeamApiError,
  sendTeamRoomMessage,
  settleTeamChannel,
  subscribeTeamRoom,
  syncChannelGh,
  type TeamChannelStage,
  type TeamMessageView,
  type TeamRoomView,
} from "./api";
import {
  applyMentionSelection,
  canResumeChannel,
  classifyChannelTurnTier,
  extractMentionQuery,
  filterMentionMembers,
  formatElapsedCompact,
} from "./channel-helpers";
import { TeamAvatar } from "./team-avatar";
import { ChannelRecovery } from "./channel-recovery";
import { DeleteChannelDialog } from "./delete-channel-dialog";

function formatClock(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", hour12: false }).format(date);
}

export function ChannelPage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { roomId: rawRoomId } = useParams<{ roomId: string }>();
  const roomId = rawRoomId ? decodeURIComponent(rawRoomId) : "";

  const [view, setView] = useState<TeamRoomView | null>(null);
  const [loading, setLoading] = useState(true);
  const [notFound, setNotFound] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawerTab, setDrawerTab] = useState<"artifacts" | "github">("artifacts");
  const [replyToId, setReplyToId] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [mentionIndex, setMentionIndex] = useState(0);
  const [mentionDismissed, setMentionDismissed] = useState(false);
  const [expandedSideChats, setExpandedSideChats] = useState<Record<string, boolean>>({});
  const [flashedMsgId, setFlashedMsgId] = useState<string | null>(null);
  const [copiedCmd, setCopiedCmd] = useState<string | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [settling, setSettling] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [resuming, setResuming] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [recovering, setRecovering] = useState(false);
  const [statusAnnouncement, setStatusAnnouncement] = useState("");
  const [expandedArtifacts, setExpandedArtifacts] = useState<Record<string, string>>({});
  const [artifactErrors, setArtifactErrors] = useState<Record<string, boolean>>({});
  const [loadingArtifactId, setLoadingArtifactId] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const pendingAction = useRef(false);
  const activeRoom = useRef<string | undefined>(roomId);
  const actionBusy = syncing || settling || cancelling || resuming || deleting || recovering;

  useEffect(() => {
    if (!roomId) return;
    let active = true;
    activeRoom.current = roomId;
    setLoading(true);
    setNotFound(false);
    setReplyToId(null);
    setMentionIndex(0);
    setMentionDismissed(false);
    setConfirmDelete(false);
    setActionError(null);
    setStatusAnnouncement("");
    setExpandedArtifacts({});
    setArtifactErrors({});

    void fetchTeamRoom(roomId)
      .then(data => {
        if (!active) return;
        setView(data);
        setLoading(false);
      })
      .catch(() => {
        if (!active) return;
        setNotFound(true);
        setLoading(false);
      });

    const unsub = subscribeTeamRoom(roomId, snapshot => {
      if (!active) return;
      if (!snapshot) {
        setView(null);
        setNotFound(true);
        setLoading(false);
        return;
      }
      setView(snapshot);
      setLoading(false);
      setNotFound(false);
    });

    return () => {
      active = false;
      activeRoom.current = undefined;
      unsub();
    };
  }, [roomId]);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [view?.messages.length]);

  useEffect(() => {
    if (!view?.busy || !view.activeActivity?.startedAt) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [view?.busy, view?.activeActivity?.startedAt]);

  const membersList = view?.members ?? [];
  const mentionQuery = useMemo(() => extractMentionQuery(draft), [draft]);
  const mentionCandidates = useMemo(
    () => (mentionQuery === null ? [] : filterMentionMembers(membersList, mentionQuery)),
    [membersList, mentionQuery],
  );
  const mentionOpen = mentionQuery !== null && !mentionDismissed && mentionCandidates.length > 0;
  const activeMentionIndex = mentionCandidates.length > 0 ? Math.min(mentionIndex, mentionCandidates.length - 1) : 0;

  function renderStageLabel(stage?: TeamChannelStage): string | undefined {
    switch (stage) {
      case "survey": return t("workspace:teamsStageSurvey");
      case "discuss": return t("workspace:teamsStageDiscuss");
      case "implement": return t("workspace:teamsStageImplement");
      case "qa": return t("workspace:teamsStageQa");
      case "fix": return t("workspace:teamsStageFix");
      case "race": return t("workspace:teamsStageRace");
      case "deliver": return t("workspace:teamsStageDeliver");
      case "reply": return t("workspace:teamsStageReply");
      case "conflict_fix": return t("workspace:teamsStageConflictFix");
      case "pr_review": return t("workspace:teamsStagePrReview");
      default: return undefined;
    }
  }

  const replyTarget = replyToId ? view?.messages.find(m => m.id === replyToId) : undefined;

  function jumpToMessage(targetId: string) {
    const el = document.getElementById(`team-msg-${targetId}`);
    if (!el) return;
    el.scrollIntoView({ behavior: "smooth", block: "center" });
    setFlashedMsgId(targetId);
    window.setTimeout(() => setFlashedMsgId(prev => (prev === targetId ? null : prev)), 950);
  }

  function startReply(messageId: string) {
    setReplyToId(messageId);
    window.setTimeout(() => inputRef.current?.focus(), 10);
  }

  async function handleCopyCmd(cmd: string) {
    try {
      await navigator.clipboard.writeText(cmd);
      setCopiedCmd(cmd);
      window.setTimeout(() => setCopiedCmd(prev => (prev === cmd ? null : prev)), 1500);
    } catch {
      // Clipboard unavailable.
    }
  }

  async function handleSyncGh() {
    if (!roomId || pendingAction.current) return;
    setSyncing(true);
    try {
      await runAction(async () => { await syncChannelGh(roomId); return {}; });
    } finally {
      setSyncing(false);
    }
  }

  async function handleSettleLocal(outcome: "merged" | "closed") {
    if (!roomId || pendingAction.current) return;
    setSettling(true);
    try {
      await runAction(() => settleTeamChannel(roomId, outcome));
    } finally {
      setSettling(false);
    }
  }

  async function handleStopRun() {
    if (!roomId || pendingAction.current) return;
    setCancelling(true);
    try {
      await runAction(async () => {
        const res = await cancelTeamChannel(roomId);
        if (activeRoom.current === roomId && res.room) setView(res.room);
        return { ...res, message: t("workspace:teamsChannelStopped") };
      }, false);
    } finally {
      setCancelling(false);
    }
  }

  async function handleResumeRun() {
    if (!roomId || pendingAction.current) return;
    setResuming(true);
    try {
      await runAction(async () => {
        const res = await resumeTeamChannel(roomId);
        if (activeRoom.current === roomId && res.room) setView(res.room);
        return { ...res, message: t("workspace:teamsChannelResumed") };
      }, false);
    } finally {
      setResuming(false);
    }
  }

  async function handleDeleteChannel() {
    if (!roomId || pendingAction.current) throw new Error("CHANNEL_BUSY");
    pendingAction.current = true;
    setDeleting(true);
    try {
      await deleteTeamChannel(roomId);
      if (activeRoom.current === roomId) void navigate("/alfi");
    } catch (error) {
      await refreshRoom();
      throw error;
    } finally {
      pendingAction.current = false;
      setDeleting(false);
    }
  }

  async function refreshRoom() {
    try {
      const latest = await fetchTeamRoom(roomId);
      if (activeRoom.current === roomId) setView(latest);
    } catch {
      // Preserve the last known evidence; SSE or the next explicit action can refresh it.
    }
  }

  async function runAction(operation: () => Promise<{ message?: string }>, refresh = true) {
    pendingAction.current = true;
    setActionError(null);
    setStatusAnnouncement("");
    try {
      const result = await operation();
      if (activeRoom.current === roomId) setStatusAnnouncement(result.message ?? t("workspace:teamsActionCompleted"));
    } catch (error) {
      if (activeRoom.current === roomId) setActionError(error instanceof TeamApiError
        ? error.detail ?? error.code : t("workspace:teamsActionNetworkError"));
      refresh = true;
    } finally {
      if (refresh) await refreshRoom();
      pendingAction.current = false;
    }
  }

  async function handleRecover() {
    if (!roomId || pendingAction.current) return;
    setRecovering(true);
    try { await runAction(async () => {
      const result = await recoverTeamChannel(roomId);
      const message = result.outcome === "merged" ? t("workspace:teamsRecoveryResultMerged")
        : result.outcome === "retry" ? t("workspace:teamsRecoveryResultRetry")
          : result.outcome === "unresolved" ? t("workspace:teamsRecoveryResultUnresolved")
            : t("workspace:teamsActionCompleted");
      return { message };
    }); }
    finally { setRecovering(false); }
  }

  function selectMention(memberName: string) {
    setDraft(prev => applyMentionSelection(prev, memberName));
    setMentionIndex(0);
    setMentionDismissed(false);
    inputRef.current?.focus();
  }

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    const content = draft.trim();
    if (!content || !roomId || sending || pendingAction.current || view?.recovery) return;
    setSending(true);
    setSendError(null);
    setDraft("");
    setMentionIndex(0);
    setMentionDismissed(false);
    const currentReply = replyToId ?? undefined;
    setReplyToId(null);
    try {
      const res = await sendTeamRoomMessage(roomId, content, currentReply);
      setView(res.room);
    } catch {
      setDraft(content);
      if (currentReply) setReplyToId(currentReply);
      setSendError(t("workspace:teamsSendFailed"));
    } finally {
      setSending(false);
    }
  }

  if (loading) {
    return (
      <div id="channel-content" className="flex flex-1 items-center justify-center text-xs text-muted-foreground">
        {t("workspace:teamsChannelLoading")}
      </div>
    );
  }

  if (notFound || !view) {
    return (
      <div id="channel-content" className="flex flex-1 items-center justify-center text-xs text-muted-foreground">
        {t("workspace:teamsChannelNotFound")}
      </div>
    );
  }

  const { room, members, messages, artifacts, ghLinks } = view;
  const hasAssets = artifacts.length > 0 || ghLinks.length > 0 || Boolean(room.worktreeBranch);
  const proposer = room.proposerId ? members.find(m => m.id === room.proposerId) : undefined;
  const activeActorId = view.activeActivity?.employeeId ?? view.activeActorId;
  const activeActor = activeActorId ? members.find(m => m.id === activeActorId) : undefined;
  const turnTier = classifyChannelTurnTier(room.turnsUsed, room.maxTurns);
  const hasTurnCounter = typeof room.turnsUsed === "number" && typeof room.maxTurns === "number" && room.maxTurns > 0;
  const showResumeAction = canResumeChannel(view);
  const stageText = renderStageLabel(view.activeActivity?.stage);
  const elapsedText = view.activeActivity?.startedAt ? formatElapsedCompact(view.activeActivity.startedAt, nowMs) : "";

  function renderQuoteChip(msg: TeamMessageView, onSky: boolean) {
    if (!msg.replyToMessageId) return null;
    const target = messages.find(item => item.id === msg.replyToMessageId);
    if (!target) return null;
    return (
      <button
        type="button"
        onClick={() => jumpToMessage(target.id)}
        title={t("workspace:teamsChannelJumpSource")}
        className={cn(
          "mb-1.5 flex w-full items-center gap-1.5 overflow-hidden rounded-[10px] px-2.5 py-1 text-left text-[11.5px] leading-snug transition-colors",
          onSky
            ? "bg-white/16 text-white/90 hover:bg-white/24"
            : "bg-background text-muted-foreground hover:bg-muted/80",
        )}
      >
        <span className={cn("w-0.5 self-stretch rounded-full shrink-0", onSky ? "bg-white/80" : "bg-muted-foreground/60")} />
        <span className="min-w-0 truncate">
          <span className={cn("mr-1 font-semibold", onSky ? "text-white" : "text-foreground")}>{target.authorName}</span>
          {target.content.replace(/`/g, "")}
        </span>
      </button>
    );
  }

  return (
    <div id="channel-content" tabIndex={-1} className="flex min-h-0 flex-1 overflow-hidden bg-background">
      {confirmDelete && <DeleteChannelDialog title={room.title} onDelete={handleDeleteChannel} onClose={() => setConfirmDelete(false)} />}
      <div role="status" aria-live="polite" className="sr-only">
        {statusAnnouncement}
      </div>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {/* Clean Single-Line Channel Header (NO PR links cluttering header!) */}
        <header className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-border/70 px-4">
          <div className="flex min-w-0 items-center gap-2">
            <span className="font-semibold text-muted-foreground">#</span>
            <h1 className="truncate text-[13.5px] font-semibold tracking-[-0.01em] text-foreground">{room.title}</h1>
            {proposer && (
              <span className="shrink-0 text-xs text-muted-foreground">
                · {t("workspace:teamsSelfProposal", { name: proposer.name })}
              </span>
            )}
            {hasTurnCounter && (
              <span
                title={turnTier === "exhausted"
                  ? t("workspace:teamsChannelTurnsExhausted", { used: room.turnsUsed ?? 0, max: room.maxTurns ?? 0 })
                  : t("workspace:teamsChannelTurns", { used: room.turnsUsed ?? 0, max: room.maxTurns ?? 0 })}
                className={cn(
                  "inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 font-mono text-[10.5px] tabular-nums",
                  turnTier === "exhausted"
                    ? "border-status-danger-border bg-status-danger-bg text-status-danger"
                    : turnTier === "warning"
                      ? "border-status-warning-border bg-status-warning-bg text-status-warning"
                      : "border-transparent bg-muted/70 text-muted-foreground",
                )}
              >
                {turnTier !== "normal" && <AlertTriangle className="size-2.5 shrink-0" aria-hidden="true" />}
                <span>{t("workspace:teamsChannelTurns", { used: room.turnsUsed ?? 0, max: room.maxTurns ?? 0 })}</span>
              </span>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <div className="flex items-center -space-x-1.5">
              {members.slice(0, 4).map(member => (
                <button
                  key={member.id}
                  type="button"
                  onClick={() => void navigate(`/teams/employees/${encodeURIComponent(member.id)}`)}
                  title={`${member.name} · ${member.role}`}
                  className="rounded-full ring-[1.5px] ring-background transition-transform hover:z-10 hover:scale-105 focus-visible:z-10 focus-visible:outline-2 focus-visible:outline-ring"
                >
                  <TeamAvatar initial={member.initial} tone={member.avatarTone} size="xs" />
                </button>
              ))}
            </div>
            {view.busy && (
              <Button
                variant="outline"
                size="sm"
                disabled={actionBusy || Boolean(view.recovery)}
                onClick={() => void handleStopRun()}
                className="h-7 gap-1 px-2 text-[11.5px]"
              >
                <Square className="size-3 fill-current" aria-hidden="true" />
                <span>{cancelling ? t("workspace:teamsChannelStopping") : t("workspace:teamsChannelStop")}</span>
              </Button>
            )}
            {showResumeAction && (
              <Button
                variant="outline"
                size="sm"
                disabled={actionBusy}
                onClick={() => void handleResumeRun()}
                className="h-7 gap-1 px-2 text-[11.5px]"
              >
                <Play className="size-3 fill-current" aria-hidden="true" />
                <span>{resuming ? t("workspace:teamsChannelResuming") : t("workspace:teamsChannelResume")}</span>
              </Button>
            )}
            <Button variant="ghost" size="icon-sm" disabled={actionBusy || view.recovery?.action === "merge"}
              className="text-muted-foreground hover:text-destructive"
              aria-label={t("workspace:teamsChannelDelete")} onClick={() => setConfirmDelete(true)}>
              <Trash2 className="size-3.5" aria-hidden="true" />
            </Button>
            <Button
              variant="ghost"
              size="icon-sm"
              className={cn("relative text-muted-foreground hover:text-foreground", drawerOpen && "bg-muted text-foreground")}
              aria-label={t("workspace:teamsChannelToggleAssets")}
              aria-expanded={drawerOpen}
              onClick={() => setDrawerOpen(prev => !prev)}
            >
              <PanelRight className="size-4" aria-hidden="true" />
              {!drawerOpen && hasAssets && (
                <span aria-hidden="true" className="absolute end-1.5 top-1.5 size-1.5 rounded-full bg-status-success" />
              )}
            </Button>
          </div>
        </header>

        {view.recovery && <ChannelRecovery recovery={view.recovery} busy={actionBusy || view.busy}
          onRecover={() => void handleRecover()} onClose={() => void handleSettleLocal("closed")}
          onDelete={() => setConfirmDelete(true)} />}
        {actionError && <div role="alert" className="border-b border-border px-4 py-2 text-xs text-status-danger">
          <p>{t("workspace:teamsActionFailed")}</p><p className="break-all">{actionError}</p>
        </div>}
        {statusAnnouncement && <p className="border-b border-border px-4 py-2 text-xs text-muted-foreground">{statusAnnouncement}</p>}
        {/* Alfi-Native Bubble Group Chat Stream */}
        <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-5">
          <div className="mx-auto flex w-full max-w-[580px] flex-col gap-3">
            {(room.origin !== "user" || room.mode === "race") && (
              <div className="flex flex-wrap items-center justify-center gap-1.5 text-[11px] text-muted-foreground">
                {room.origin === "employee_proposal" && (
                  <span className="rounded-full bg-muted/70 px-2.5 py-0.5">
                    {t("workspace:teamsSelfProposal", { name: proposer?.name ?? members[0]?.name ?? "PM" })}
                  </span>
                )}
                {room.origin === "external_event" && (
                  <span className="rounded-full border border-status-warning-border bg-status-warning-bg px-2.5 py-0.5 text-status-warning">
                    {t("workspace:teamsExternalAlert")}
                  </span>
                )}
                {room.mode === "race" && (
                  <span className="rounded-full border border-border bg-muted px-2.5 py-0.5 font-medium text-foreground">
                    {t("workspace:teamsModeRace")}
                  </span>
                )}
              </div>
            )}
            {messages.map(msg => {
              const flashed = flashedMsgId === msg.id;

              if (msg.authorKind === "system") {
                const isFailure = /失败|错误|异常|已停止|failed|error/i.test(msg.content);
                return (
                  <div key={msg.id} id={`team-msg-${msg.id}`} className="my-0.5 flex justify-center">
                    <div
                      className={cn(
                        "max-w-[90%] rounded-full px-3 py-1 text-center text-[11.5px] leading-relaxed",
                        isFailure ? "bg-destructive/10 text-destructive" : "bg-muted/55 text-muted-foreground",
                      )}
                    >
                      {msg.content}
                    </div>
                  </div>
                );
              }

              if (msg.authorKind === "user") {
                return (
                  <div
                    key={msg.id}
                    id={`team-msg-${msg.id}`}
                    onDoubleClick={() => startReply(msg.id)}
                    className={cn(
                      "group/msg flex max-w-[78%] flex-col items-end self-end rounded-xl transition-colors",
                      flashed && "bg-accent ring-4 ring-accent",
                    )}
                  >
                    <div className="flex max-w-full flex-row-reverse items-center gap-1.5">
                      <div className="min-w-0 max-w-full rounded-[18px] rounded-br-[6px] bg-primary px-3.5 py-2 text-[13px] leading-[1.52] text-primary-foreground">
                        {renderQuoteChip(msg, true)}
                        <div className="break-words whitespace-pre-wrap">{msg.content}</div>
                      </div>
                      <button
                        type="button"
                        onClick={() => startReply(msg.id)}
                        aria-label={t("workspace:teamsChannelQuoteAction")}
                        className="inline-flex size-6 shrink-0 items-center justify-center rounded-full text-muted-foreground opacity-0 transition-opacity hover:bg-muted hover:text-foreground group-hover/msg:opacity-100 focus-visible:opacity-100"
                      >
                        <Reply className="size-3.5" aria-hidden="true" />
                      </button>
                    </div>
                  </div>
                );
              }

              const sideOpen = Boolean(expandedSideChats[msg.id]);

              return (
                <div key={msg.id} className="flex flex-col gap-2">
                  {msg.sideChat && (
                    <div className="my-0.5 flex flex-col items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => setExpandedSideChats(prev => ({ ...prev, [msg.id]: !prev[msg.id] }))}
                        className="rounded-full px-2.5 py-0.5 text-[11.5px] text-muted-foreground transition-colors hover:bg-muted/70 hover:text-foreground"
                      >
                        {sideOpen ? "▾" : "▸"} {msg.sideChat.label} · {sideOpen ? t("workspace:teamsChannelSideChatCollapse") : t("workspace:teamsChannelSideChatListen")}
                      </button>
                      {sideOpen && (
                        <div className="w-full max-w-[470px] space-y-1.5 rounded-xl border border-border/70 bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
                          {msg.sideChat.messages.map((sm, idx) => (
                            <div key={idx} className="flex gap-1.5 leading-relaxed">
                              <span className="shrink-0 font-semibold text-foreground">{sm.authorName}</span>
                              <span>{sm.content}</span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}

                  <div
                    id={`team-msg-${msg.id}`}
                    onDoubleClick={() => startReply(msg.id)}
                    className={cn(
                      "group/msg flex items-end gap-2.5 rounded-xl transition-colors",
                      flashed && "bg-accent ring-4 ring-accent",
                    )}
                  >
                    <button
                      type="button"
                      onClick={() => msg.authorKind === "employee" && void navigate(`/teams/employees/${encodeURIComponent(msg.authorId)}`)}
                      className="shrink-0"
                    >
                      <TeamAvatar
                        initial={msg.authorInitial ?? msg.authorName.slice(0, 1)}
                        tone={msg.authorTone ?? "sky"}
                        size="md"
                      />
                    </button>

                    <div className="flex min-w-0 max-w-[82%] flex-col items-start gap-1">
                      <div className="flex flex-wrap items-baseline gap-1.5 pl-1">
                        <span className="text-[11.5px] font-medium text-foreground/85">{msg.authorName}</span>
                        {msg.authorRole && <span className="text-[10.5px] text-muted-foreground/80">{msg.authorRole}</span>}
                        <span className="text-[10px] tabular-nums text-muted-foreground/70">{formatClock(msg.createdAt)}</span>
                        {msg.traceSummary && (
                          <span className="rounded bg-muted/70 px-1.5 py-px font-mono text-[10px] tabular-nums text-muted-foreground/80">
                            {msg.traceSummary}
                          </span>
                        )}
                      </div>

                      <div className="flex max-w-full items-center gap-1.5">
                        <div
                          className={cn(
                            "relative min-w-0 max-w-full rounded-[18px] rounded-bl-[6px] bg-muted/75 px-3.5 py-2.5 text-[13px] leading-[1.56] text-foreground dark:bg-muted/60",
                            msg.kind === "bug" && "pl-4 before:absolute before:bottom-2.5 before:left-1.5 before:top-2.5 before:w-[2.5px] before:rounded-full before:bg-status-warning/70",
                          )}
                        >
                          {renderQuoteChip(msg, false)}
                          <div className="prose-sm break-words">
                            <Markdown>{msg.content}</Markdown>
                          </div>
                          {msg.deliverMeta && (
                            <div className="mt-2 space-y-1.5">
                              <button
                                type="button"
                                onClick={() => {
                                  const isPrCard = msg.deliverMeta?.title.startsWith("PR #") || (ghLinks.length > 0 && !msg.deliverMeta?.raceCandidates && msg.deliverMeta?.tag !== "方案交付");
                                  setDrawerTab(isPrCard ? "github" : "artifacts");
                                  setDrawerOpen(true);
                                }}
                                className="flex w-full items-center justify-between gap-2.5 rounded-[10px] border border-border/80 bg-background px-2.5 py-1.5 text-left text-xs transition-colors hover:border-input"
                              >
                                <span className="flex min-w-0 items-center gap-1.5">
                                  <span className="size-1.5 shrink-0 rounded-full bg-status-success" />
                                  <span className="truncate font-medium text-foreground">{msg.deliverMeta.title}</span>
                                  <span className="truncate font-mono text-[11px] tabular-nums text-muted-foreground">{msg.deliverMeta.meta}</span>
                                </span>
                                <span className="shrink-0 rounded-md border border-status-success-border bg-status-success-bg px-1.5 py-0.5 font-mono text-[10.5px] text-status-success">
                                  {msg.deliverMeta.tag}
                                </span>
                              </button>
                              {msg.deliverMeta.raceCandidates && msg.deliverMeta.raceCandidates.length > 0 && (
                                <div className="grid grid-cols-2 gap-1.5">
                                  {msg.deliverMeta.raceCandidates.map(cand => (
                                    <div
                                      key={cand.label}
                                      className={cn(
                                        "rounded-[10px] border px-2.5 py-1.5 text-[11px]",
                                        cand.winner
                                          ? "border-status-success-border bg-status-success-bg text-foreground"
                                          : "border-border/70 bg-background/70 text-muted-foreground",
                                      )}
                                    >
                                      <div className="flex items-center justify-between gap-1 font-medium">
                                        <span>{cand.label} · {cand.employeeName}</span>
                                        <span className="font-mono tabular-nums">
                                          {t("workspace:teamsRaceScore", { score: cand.score })}
                                          {cand.winner ? ` · ${t("workspace:teamsRaceWinner")}` : ""}
                                        </span>
                                      </div>
                                      <p className="mt-0.5 line-clamp-2 text-[10.5px] opacity-85">{cand.summary}</p>
                                    </div>
                                  ))}
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                        <button
                          type="button"
                          onClick={() => startReply(msg.id)}
                          aria-label={t("workspace:teamsChannelQuoteAction")}
                          className="inline-flex size-6 shrink-0 items-center justify-center rounded-full text-muted-foreground opacity-0 transition-opacity hover:bg-muted hover:text-foreground group-hover/msg:opacity-100 focus-visible:opacity-100"
                        >
                          <Reply className="size-3.5" aria-hidden="true" />
                        </button>
                      </div>
                    </div>
                  </div>
                </div>
              );
            })}
            {view.busy && (
              <div role="status" className="flex flex-wrap items-center gap-2 rounded-xl border border-border/70 bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
                {activeActor && (
                  <TeamAvatar initial={activeActor.initial} tone={activeActor.avatarTone} size="xs" />
                )}
                <span className="size-1.5 shrink-0 rounded-full bg-foreground/70 motion-safe:animate-pulse" aria-hidden="true" />
                <span className="font-medium text-foreground/90">
                  {t("workspace:teamsChannelActorWorking", { name: activeActor?.name ?? members[0]?.name ?? "Team" })}
                </span>
                {stageText && (
                  <span className="rounded-md bg-background px-1.5 py-0.5 text-[10.5px] font-medium text-foreground/80 ring-1 ring-border/70">
                    {stageText}
                  </span>
                )}
                {view.activeActivity?.toolName && (
                  <span className="inline-flex min-w-0 max-w-full items-center gap-1 rounded-md border border-border/80 bg-background px-1.5 py-0.5 font-mono text-[10.5px] text-foreground">
                    <Wrench className="size-2.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                    <span className="truncate">
                      {view.activeActivity.toolName}
                      {view.activeActivity.toolDetail ? `: ${view.activeActivity.toolDetail}` : ""}
                    </span>
                  </span>
                )}
                {view.activeActivity && view.activeActivity.toolCount > 0 && (
                  <span className="font-mono text-[10.5px] tabular-nums text-muted-foreground">
                    {t("workspace:teamsChannelToolCount", { count: view.activeActivity.toolCount })}
                  </span>
                )}
                {elapsedText && (
                  <span className="ml-auto font-mono text-[10.5px] tabular-nums text-muted-foreground">
                    {elapsedText}
                  </span>
                )}
              </div>
            )}
          </div>
        </div>

        {/* Full-Pill Composer with Quote Bar & @mention Palette */}
        <div className="shrink-0 bg-background px-5 pb-4 pt-1.5">
          <div className="relative mx-auto w-full max-w-[580px]">
            {mentionOpen && (
              <div
                id="team-mention-listbox"
                role="listbox"
                aria-label={t("workspace:teamsChannelMentionLabel")}
                className="absolute bottom-12 left-2 z-20 flex w-56 flex-col gap-0.5 rounded-xl border border-border/80 bg-popover p-1 shadow-lg"
              >
                {mentionCandidates.map((member, idx) => {
                  const selected = idx === activeMentionIndex;
                  return (
                    <button
                      key={member.id}
                      id={`team-mention-option-${member.id}`}
                      type="button"
                      role="option"
                      aria-selected={selected}
                      onMouseEnter={() => setMentionIndex(idx)}
                      onClick={() => selectMention(member.name)}
                      className={cn(
                        "flex items-center justify-between rounded-lg px-2 py-1.5 text-xs text-popover-foreground transition-colors",
                        selected ? "bg-muted font-medium" : "hover:bg-muted/70",
                      )}
                    >
                      <span className="flex items-center gap-2">
                        <TeamAvatar initial={member.initial} tone={member.avatarTone} size="xs" />
                        <span>{member.name}</span>
                      </span>
                      <span className="text-[11px] text-muted-foreground">{member.role}</span>
                    </button>
                  );
                })}
              </div>
            )}

            {replyTarget && (
              <div className="mb-1.5 flex items-center justify-between gap-2 rounded-xl border border-border/80 bg-muted/40 py-1.5 ps-3 pe-2 text-xs text-muted-foreground">
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  <span className="h-4 w-0.5 shrink-0 rounded-full bg-foreground/70" />
                  <span className="truncate">
                    <strong className="font-medium text-foreground">{t("workspace:teamsChannelReplyTo", { name: replyTarget.authorName })}</strong>
                    {replyTarget.content.replace(/`/g, "")}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => setReplyToId(null)}
                  aria-label={t("workspace:teamsChannelCancelReply")}
                  className="inline-flex size-5 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
                >
                  <X className="size-3.5" aria-hidden="true" />
                </button>
              </div>
            )}

            {sendError && (
              <p role="alert" className="mb-1.5 px-3 text-xs text-status-danger">{sendError}</p>
            )}

            <form
              onSubmit={e => void handleSubmit(e)}
              className="flex h-10 items-center gap-1.5 rounded-full border border-border bg-background ps-3.5 pe-1.5 shadow-(--shadow-composer) transition-[border-color,box-shadow] duration-150 ease-out focus-within:border-input focus-within:shadow-(--shadow-composer-focus)"
            >
              <input
                disabled={actionBusy || Boolean(view.recovery)}
                ref={inputRef}
                type="text"
                value={draft}
                role={mentionOpen ? "combobox" : undefined}
                aria-autocomplete={mentionOpen ? "list" : undefined}
                aria-expanded={mentionOpen ? true : undefined}
                aria-controls={mentionOpen ? "team-mention-listbox" : undefined}
                aria-activedescendant={mentionOpen && mentionCandidates[activeMentionIndex]
                  ? `team-mention-option-${mentionCandidates[activeMentionIndex].id}`
                  : undefined}
                onChange={event => {
                  const val = event.target.value;
                  setDraft(val);
                  setMentionIndex(0);
                  setMentionDismissed(false);
                }}
                onKeyDown={event => {
                  if (event.nativeEvent.isComposing || event.keyCode === 229) {
                    if (event.key === "Enter") event.preventDefault();
                    return;
                  }
                  if (mentionOpen) {
                    if (event.key === "ArrowDown") {
                      event.preventDefault();
                      setMentionIndex(prev => (prev + 1) % mentionCandidates.length);
                      return;
                    }
                    if (event.key === "ArrowUp") {
                      event.preventDefault();
                      setMentionIndex(prev => (prev - 1 + mentionCandidates.length) % mentionCandidates.length);
                      return;
                    }
                    if (event.key === "Enter" || event.key === "Tab") {
                      const chosen = mentionCandidates[activeMentionIndex];
                      if (chosen) {
                        event.preventDefault();
                        selectMention(chosen.name);
                        return;
                      }
                    }
                    if (event.key === "Escape") {
                      event.preventDefault();
                      setMentionDismissed(true);
                      return;
                    }
                  } else if (event.key === "Escape" && replyToId) {
                    event.preventDefault();
                    setReplyToId(null);
                  }
                }}
                placeholder={t("workspace:teamsChannelPlaceholder")}
                className="min-w-0 flex-1 bg-transparent text-[13px] text-foreground outline-none placeholder:text-muted-foreground/80"
              />
              <button
                type="submit"
                disabled={!draft.trim() || sending || actionBusy || Boolean(view.recovery)}
                aria-label={t("workspace:alfiSend")}
                className={cn(
                  "inline-flex size-7.5 shrink-0 items-center justify-center rounded-full transition-[background-color,color,transform] duration-150 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring enabled:active:scale-[0.96]",
                  draft.trim() && !sending && !actionBusy && !view.recovery
                    ? "bg-primary text-primary-foreground hover:bg-primary-hover"
                    : "bg-muted text-muted-foreground",
                )}
              >
                <ArrowUp className="size-3.5" aria-hidden="true" />
              </button>
            </form>
          </div>
        </div>
      </div>

      {/* Right Toggleable Channel Assets Sidebar (Artifacts | GitHub Tabs) */}
      {drawerOpen && (
        <aside className="flex w-64 shrink-0 flex-col border-l border-border/70 bg-sidebar">
          <div className="flex h-12 shrink-0 items-center justify-between border-b border-border/70 bg-background px-3.5">
            <span className="text-xs font-semibold text-foreground">{t("workspace:teamsChannelAssets")}</span>
            <Button variant="ghost" size="icon-sm" onClick={() => setDrawerOpen(false)} aria-label={t("workspace:closeSidebar")}>
              <X className="size-3.5" aria-hidden="true" />
            </Button>
          </div>

          <div className="mx-2.5 mt-2.5 grid shrink-0 grid-cols-2 gap-0.5 rounded-[9px] bg-muted p-0.5" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={drawerTab === "artifacts"}
              onClick={() => setDrawerTab("artifacts")}
              className={cn(
                "h-6.5 rounded-[7px] text-[11.5px] font-medium transition-colors",
                drawerTab === "artifacts" ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground",
              )}
            >
              {t("workspace:teamsChannelArtifactsTab")} ({artifacts.length})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={drawerTab === "github"}
              onClick={() => setDrawerTab("github")}
              className={cn(
                "h-6.5 rounded-[7px] text-[11.5px] font-medium transition-colors",
                drawerTab === "github" ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground",
              )}
            >
              {t("workspace:teamsChannelGithubTab")}{ghLinks.length > 0 ? ` (${ghLinks.length})` : ""}
            </button>
          </div>

          <div className="min-h-0 flex-1 space-y-2.5 overflow-y-auto overscroll-contain p-2.5">
            {drawerTab === "artifacts" ? (
              <>
                {artifacts.length === 0 ? (
                  <p className="px-1 py-2 text-xs text-muted-foreground">{t("workspace:teamsChannelArtifactsEmpty")}</p>
                ) : (
                  artifacts.map(artifact => {
                    const readable = (artifact.kind === "doc" || artifact.kind === "skill" || artifact.kind === "preview") && Boolean(artifact.path);
                    const preview = expandedArtifacts[artifact.id];
                    const isOpen = preview !== undefined;
                    const loadFailed = Boolean(artifactErrors[artifact.id]);
                    return (
                      <div key={artifact.id} className="space-y-1.5 rounded-[10px] border border-border/80 bg-background p-2.5">
                        <button
                          type="button"
                          disabled={!readable || loadingArtifactId === artifact.id}
                          aria-expanded={readable ? isOpen : undefined}
                          onClick={async () => {
                            if (!readable || !roomId) return;
                            if (isOpen) {
                              setExpandedArtifacts(prev => {
                                const next = { ...prev };
                                delete next[artifact.id];
                                return next;
                              });
                              return;
                            }
                            setLoadingArtifactId(artifact.id);
                            setArtifactErrors(prev => ({ ...prev, [artifact.id]: false }));
                            try {
                              const loaded = await fetchTeamChannelArtifact(roomId, artifact.id);
                              setExpandedArtifacts(prev => ({ ...prev, [artifact.id]: loaded.content }));
                            } catch {
                              setArtifactErrors(prev => ({ ...prev, [artifact.id]: true }));
                            } finally {
                              setLoadingArtifactId(null);
                            }
                          }}
                          className={cn("w-full space-y-1 rounded-md text-left focus-visible:outline-2 focus-visible:outline-ring", readable && "cursor-pointer")}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="flex min-w-0 items-center gap-1">
                              {readable && (isOpen
                                ? <ChevronDown className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
                                : <ChevronRight className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />)}
                              <span className="truncate text-xs font-semibold text-foreground">{artifact.title}</span>
                            </span>
                            <span
                              className={cn(
                                "shrink-0 rounded-md border px-1.5 py-0.5 font-mono text-[10.5px]",
                                artifact.kind === "skill"
                                  ? "border-status-success-border bg-status-success-bg text-status-success"
                                  : artifact.kind === "preview"
                                    ? "border-border bg-muted text-foreground"
                                    : "border-transparent bg-muted text-muted-foreground",
                              )}
                            >
                              {artifact.kind === "skill"
                                ? t("workspace:teamsArtifactSkill")
                                : artifact.kind === "preview"
                                  ? t("workspace:teamsArtifactPreview")
                                  : t("workspace:teamsArtifactDoc")}
                            </span>
                          </div>
                          <p className="text-[11px] text-muted-foreground">{artifact.meta}</p>
                        </button>
                        {loadFailed && (
                          <p role="alert" className="text-[11px] text-destructive">
                            {t("workspace:teamsChannelArtifactLoadFailed")}
                          </p>
                        )}
                        {isOpen && (
                          <div className="max-h-72 overflow-y-auto overscroll-contain rounded-lg border border-border/70 bg-muted/35 p-2 text-[11.5px] leading-relaxed text-foreground">
                            <Markdown>{preview}</Markdown>
                          </div>
                        )}
                      </div>
                    );
                  })
                )}

                <div className="pt-1">
                  <div className="mb-1.5 px-1 text-[11px] font-semibold text-muted-foreground">{t("workspace:teamsChannelMembers")}</div>
                  <div className="space-y-1 rounded-[10px] border border-border/80 bg-background p-2">
                    {members.map(member => (
                      <button
                        key={member.id}
                        type="button"
                        onClick={() => void navigate(`/teams/employees/${encodeURIComponent(member.id)}`)}
                        className="flex w-full items-center justify-between rounded-md px-1 py-1 text-left text-xs transition-colors hover:bg-muted/70 focus-visible:outline-2 focus-visible:outline-ring"
                      >
                        <span className="flex items-center gap-2">
                          <TeamAvatar initial={member.initial} tone={member.avatarTone} size="xs" />
                          <span className="font-medium text-foreground">{member.name}</span>
                          {room.writeLockOwner === member.id && (
                            <span className="rounded border border-border bg-muted px-1 py-px text-[10px] font-medium text-foreground">
                              {t("workspace:teamsChannelWriteLock")}
                            </span>
                          )}
                        </span>
                        <span className="text-[11px] text-muted-foreground">{member.role}</span>
                      </button>
                    ))}
                  </div>
                </div>
              </>
            ) : (
              <>
                <div className="flex items-center justify-between px-1">
                  <span className="text-[11px] font-semibold text-muted-foreground">
                    {room.ghRepo ?? "GitHub"}
                  </span>
                  {room.ghPrNumber && (
                    <button
                      type="button"
                      disabled={actionBusy || Boolean(view.recovery)}
                      onClick={() => void handleSyncGh()}
                      aria-label={t("workspace:teamsChannelSyncGh")}
                      className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-muted-foreground hover:bg-muted hover:text-foreground"
                    >
                      <RefreshCw className={cn("size-3", syncing && "animate-spin")} aria-hidden="true" />
                    </button>
                  )}
                </div>

                {view.lastMergeable === "CONFLICTING" && (
                  <div className="rounded-[10px] border border-status-warning-border bg-status-warning-bg px-2.5 py-1.5 text-[11px] text-status-warning">
                    {t("workspace:teamsChannelConflictAutoRebase")}
                  </div>
                )}

                {ghLinks.length === 0 ? (
                  room.worktreeBranch ? (
                    <div className="space-y-2 rounded-[10px] border border-border/80 bg-background p-2.5 text-xs">
                      <div className="font-mono text-[11px] font-medium text-foreground">{room.worktreeBranch}</div>
                      <p className="text-[11px] text-muted-foreground">{t("workspace:teamsChannelLocalBranch")}</p>
                      {(room.status === "waiting_pr" || room.status === "failed") && (
                        <div className="flex items-center gap-1.5 pt-0.5">
                          {room.status === "waiting_pr" && (
                            <Button
                              variant="secondary"
                              size="sm"
                              disabled={actionBusy || Boolean(view.recovery)}
                              onClick={() => void handleSettleLocal("merged")}
                              className="h-7 flex-1 text-[11.5px]"
                            >
                              {t("workspace:teamsChannelLocalMerge")}
                            </Button>
                          )}
                          <Button
                            variant="ghost"
                            size="sm"
                            disabled={actionBusy || Boolean(view.recovery)}
                            onClick={() => void handleSettleLocal("closed")}
                            className="h-7 flex-1 text-[11.5px] text-muted-foreground hover:text-foreground"
                          >
                            {t("workspace:teamsChannelLocalClose")}
                          </Button>
                        </div>
                      )}
                    </div>
                  ) : (
                    <p className="px-1 py-2 text-xs text-muted-foreground">{t("workspace:teamsChannelGithubEmpty")}</p>
                  )
                ) : (
                  ghLinks.map(link => (
                    <div key={`${link.kind}-${link.number}`} className="space-y-1.5 rounded-[10px] border border-border/80 bg-background p-2.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="flex items-center gap-1.5 font-mono text-xs font-semibold tabular-nums text-foreground">
                          <span className={cn(
                            "size-1.5 rounded-full",
                            link.state === "open" ? "bg-status-success" : link.state === "merged" ? "bg-foreground" : "bg-muted-foreground",
                          )} />
                          {link.kind === "pr" ? "PR" : "Issue"} #{link.number}
                        </span>
                        {link.url && (
                          <a
                            href={link.url}
                            target="_blank"
                            rel="noreferrer"
                            className="text-[11px] font-medium text-foreground underline decoration-foreground/35 underline-offset-2 hover:decoration-foreground"
                          >
                            {t("workspace:teamsChannelOpenGithub")}
                          </a>
                        )}
                      </div>
                      <p className="text-xs text-foreground/90">{link.title}</p>
                      {link.meta && <p className="text-[11px] text-muted-foreground">{link.meta}</p>}
                      <div className="flex items-center justify-between gap-1.5 rounded-md bg-muted/70 px-2 py-1 font-mono text-[11px] text-foreground">
                        <span className="truncate">{link.command}</span>
                        <button
                          type="button"
                          onClick={() => void handleCopyCmd(link.command)}
                          className="inline-flex shrink-0 items-center gap-0.5 text-[11px] text-muted-foreground transition-colors hover:text-foreground"
                        >
                          {copiedCmd === link.command ? <Check className="size-3" /> : <Copy className="size-3" />}
                          <span>{copiedCmd === link.command ? t("workspace:alfiCopied") : t("workspace:teamsChannelCopyCmd")}</span>
                        </button>
                      </div>
                    </div>
                  ))
                )}
              </>
            )}
          </div>
        </aside>
      )}
    </div>
  );
}
