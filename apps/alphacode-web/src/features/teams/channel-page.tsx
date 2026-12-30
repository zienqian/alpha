import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { useNavigate, useParams } from "react-router";
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  PanelRight,
  Play,
  RefreshCw,
  Repeat,
  Square,
  Trash2,
  UserPlus,
  X,
} from "lucide-react";
import { useTranslation } from "@/i18n/react";
import { Button } from "@/components/ui/button";
import { Markdown } from "@/components/markdown";
import { cn } from "@/lib/utils";
import {
  addTeamChannelMember,
  cancelTeamChannel,
  createTeamRoutine,
  deleteTeamChannel,
  deleteTeamRoutine,
  fetchTeamChannelArtifact,
  fetchTeamRoom,
  fetchTeamsState,
  isRoomActivityDelta,
  mergeRoomStreamPayload,
  recoverTeamChannel,
  removeTeamChannelMember,
  resolveTeamApproval,
  resumeTeamChannel,
  runTeamRoutine,
  sendTeamRoomMessage,
  settleTeamChannel,
  subscribeTeamRoom,
  syncChannelGh,
  TeamApiError,
  updateTeamRoutine,
  type TeamEmployeeRecord,
  type TeamMessageView,
  type TeamRoomView,
} from "./api";
import {
  applyMentionSelection,
  canResumeChannel,
  classifyChannelTurnTier,
  extractMentionQuery,
  filterMentionMembers,
  matchesEveryoneMention,
} from "./channel-helpers";
import { TeamAvatar } from "./team-avatar";
import { ChannelApprovalCard } from "./channel-approval-card";
import { ChannelBlackboard } from "./channel-blackboard";
import { ChannelLiveStream } from "./channel-live-stream";
import { ChannelMessageRow } from "./channel-message-item";
import { ChannelRecovery } from "./channel-recovery";
import { DeleteChannelDialog } from "./delete-channel-dialog";
import { deleteCachedTeamRoom, getCachedTeamRoom, markTeamRoomRead, setCachedTeamRoom } from "./room-cache";

function createOptimisticTeamMessage(
  roomId: string,
  authorName: string,
  content: string,
  replyToMessageId?: string,
): TeamMessageView {
  return {
    id: `opt-${Date.now()}`,
    roomId,
    authorKind: "user",
    authorId: "user",
    authorName,
    content,
    ...(replyToMessageId ? { replyToMessageId } : {}),
    createdAt: new Date().toISOString(),
  };
}

const EMPTY_MEMBERS: readonly TeamRoomView["members"][number][] = [];

export function ChannelPage() {
  const { roomId: rawRoomId } = useParams<{ roomId: string }>();
  const roomId = rawRoomId ?? "";
  return <ChannelRoom key={roomId} roomId={roomId} />;
}

function ChannelRoom({ roomId }: { readonly roomId: string }) {
  const { t } = useTranslation();
  const navigate = useNavigate();

  const [view, setView] = useState<TeamRoomView | null>(() => (roomId ? getCachedTeamRoom(roomId) ?? null : null));
  const [loading, setLoading] = useState(() => !(roomId && getCachedTeamRoom(roomId)));
  const [notFound, setNotFound] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawerTab, setDrawerTab] = useState<"artifacts" | "github">("artifacts");
  const [replyToId, setReplyToId] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [mentionIndex, setMentionIndex] = useState(0);
  const [mentionDismissed, setMentionDismissed] = useState(false);
  const [slashIndex, setSlashIndex] = useState(0);
  const [slashDismissed, setSlashDismissed] = useState(false);
  const [optimisticMsg, setOptimisticMsg] = useState<TeamMessageView | null>(null);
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
  const [savingRoutine, setSavingRoutine] = useState(false);
  const [runningRoutineId, setRunningRoutineId] = useState<string | null>(null);
  const [routineSchedule, setRoutineSchedule] = useState<"manual" | "hourly" | "daily" | "weekly">("manual");
  const [inviteOpen, setInviteOpen] = useState(false);
  const [rosterCandidates, setRosterCandidates] = useState<readonly TeamEmployeeRecord[]>([]);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [pinnedToBottom, setPinnedToBottom] = useState(true);

  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const pendingAction = useRef(false);
  const activeRoom = useRef<string | undefined>(roomId);
  const pinnedRef = useRef(true);
  const actionBusy = syncing || settling || cancelling || resuming || deleting || recovering;

  const applySnapshot = useCallback((next: TeamRoomView) => {
    setCachedTeamRoom(next.room.id, next);
    markTeamRoomRead(next.room.id, next.room.updatedAt);
    setView(prev => mergeRoomStreamPayload(prev, next));
  }, []);

  useEffect(() => {
    if (!roomId) return;
    let active = true;
    activeRoom.current = roomId;
    const cached = getCachedTeamRoom(roomId);

    void fetchTeamRoom(roomId)
      .then(data => {
        if (!active) return;
        applySnapshot(data);
        setLoading(false);
      })
      .catch(() => {
        if (!active) return;
        if (!cached) {
          setNotFound(true);
          setLoading(false);
        }
      });

    const unsub = subscribeTeamRoom(roomId, payload => {
      if (!active) return;
      if (!payload) {
        deleteCachedTeamRoom(roomId);
        setView(null);
        setNotFound(true);
        setLoading(false);
        return;
      }
      if (isRoomActivityDelta(payload)) {
        setView(prev => {
          const merged = mergeRoomStreamPayload(prev, payload);
          if (merged && merged !== prev) setCachedTeamRoom(merged.room.id, merged);
          return merged;
        });
        return;
      }
      applySnapshot(payload);
      setLoading(false);
      setNotFound(false);
    });

    return () => {
      active = false;
      activeRoom.current = undefined;
      unsub();
    };
  }, [roomId, applySnapshot]);

  const mentionQuery = useMemo(() => extractMentionQuery(draft), [draft]);
  const hasMentionQuery = mentionQuery !== null;

  useEffect(() => {
    if (!inviteOpen && !hasMentionQuery) return;
    let active = true;
    void fetchTeamsState()
      .then(state => {
        if (active) setRosterCandidates(state.employees.filter(e => !e.isHr && e.status === "active"));
      })
      .catch(() => undefined);
    return () => { active = false; };
  }, [inviteOpen, hasMentionQuery]);

  // Auto-resize multi-line composer textarea cleanly up to 160px.
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }, [draft]);

  const streamFingerprint = view?.activeActivities?.map(a => `${a.runId ?? a.employeeId}:${a.streamText?.length ?? 0}:${a.toolCount}`).join("|")
    ?? (view?.activeActivity ? `${view.activeActivity.employeeId}:${view.activeActivity.streamText?.length ?? 0}:${view.activeActivity.toolCount}` : "");

  useEffect(() => {
    const el = scrollRef.current;
    if (el && pinnedRef.current) el.scrollTop = el.scrollHeight;
  }, [view?.messages.length, optimisticMsg?.id, streamFingerprint, view?.pendingApprovals?.length]);

  useEffect(() => {
    const hasRunning = Boolean(view?.busy && (view.activeActivities?.length || view.activeActivity?.startedAt));
    if (!hasRunning) return;
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [view?.busy, view?.activeActivities?.length, view?.activeActivity?.startedAt]);

  const membersList = view?.members ?? EMPTY_MEMBERS;
  const mentionCandidates = useMemo(() => {
    if (mentionQuery === null) return [];
    const memberIds = new Set(membersList.map(m => m.id));
    const matched = filterMentionMembers(membersList, mentionQuery).map(m => ({
      id: m.id,
      name: m.name,
      role: m.role,
      initial: m.initial,
      tone: m.avatarTone,
      isEveryone: false,
      autoInvite: false,
    }));
    const nonMembers = rosterCandidates.filter(e => !memberIds.has(e.id));
    for (const m of filterMentionMembers(nonMembers, mentionQuery)) {
      matched.push({
        id: m.id,
        name: m.name,
        role: m.role,
        initial: m.initial,
        tone: m.avatarTone,
        isEveryone: false,
        autoInvite: true,
      });
    }
    const matchesEveryone = membersList.length > 1 && matchesEveryoneMention(mentionQuery);
    if (matchesEveryone) {
      matched.push({
        id: "__everyone__",
        name: "everyone",
        role: t("workspace:teamsChannelMentionEveryoneDesc"),
        initial: "@",
        tone: "violet",
        isEveryone: true,
        autoInvite: false,
      });
    }
    return matched;
  }, [membersList, rosterCandidates, mentionQuery, t]);
  const mentionOpen = mentionQuery !== null && !mentionDismissed && mentionCandidates.length > 0;
  const activeMentionIndex = mentionCandidates.length > 0 ? Math.min(mentionIndex, mentionCandidates.length - 1) : 0;

  const slashQuery = useMemo(() => {
    if (!draft.startsWith("/") || /\s/.test(draft)) return null;
    return draft.slice(1).toLowerCase();
  }, [draft]);

  const slashCommands = useMemo(() => {
    if (slashQuery === null) return [];
    const items = [
      { id: "everyone", cmd: "/everyone", desc: t("workspace:teamsSlashEveryone") },
      { id: "assets", cmd: "/assets", desc: t("workspace:teamsSlashAssets") },
      { id: "routine", cmd: "/routine", desc: t("workspace:teamsSlashRoutine") },
      ...(view?.busy ? [{ id: "pause", cmd: "/pause", desc: t("workspace:teamsSlashPause") }] : []),
      ...(view && canResumeChannel(view) ? [{ id: "resume", cmd: "/resume", desc: t("workspace:teamsSlashResume") }] : []),
      ...(view?.room.ghPrNumber ? [{ id: "sync", cmd: "/sync", desc: t("workspace:teamsSlashSync") }] : []),
    ];
    return items.filter(item => item.id.includes(slashQuery) || item.cmd.includes(`/${slashQuery}`));
  }, [slashQuery, t, view]);
  const slashOpen = slashQuery !== null && !slashDismissed && slashCommands.length > 0 && !mentionOpen;
  const activeSlashIndex = slashCommands.length > 0 ? Math.min(slashIndex, slashCommands.length - 1) : 0;

  function handleScrollFeed() {
    const el = scrollRef.current;
    if (!el) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    pinnedRef.current = nearBottom;
    setPinnedToBottom(nearBottom);
  }

  function scrollToBottom() {
    const el = scrollRef.current;
    if (!el) return;
    pinnedRef.current = true;
    setPinnedToBottom(true);
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  }

  const replyTarget = replyToId ? view?.messages.find(m => m.id === replyToId) : undefined;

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
        if (activeRoom.current === roomId && res.room) applySnapshot(res.room);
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
      deleteCachedTeamRoom(roomId);
      if (activeRoom.current === roomId) void navigate("/channels/tasks");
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
      if (activeRoom.current === roomId) applySnapshot(latest);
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

  async function handleResolveApproval(approvalId: string, decision: "approve" | "deny", note?: string) {
    if (!roomId) return;
    await runAction(async () => {
      const res = await resolveTeamApproval(roomId, approvalId, decision, note);
      if (activeRoom.current === roomId && res.room) applySnapshot(res.room);
      return { message: res.message };
    }, false);
  }

  async function handleSaveRoutine() {
    if (!view || savingRoutine) return;
    setSavingRoutine(true);
    try {
      await runAction(async () => {
        await createTeamRoutine({
          name: view.room.title,
          goal: view.room.goal ?? view.room.title,
          ...(view.room.projectId ? { projectId: view.room.projectId } : {}),
          mode: view.room.mode ?? "standard",
          memberIds: view.room.memberIds,
          schedule: routineSchedule,
          sourceRoomId: view.room.id,
        });
        return { message: t("workspace:teamsRoutineSaved") };
      });
    } finally {
      setSavingRoutine(false);
    }
  }

  async function handleRunRoutine(routineId: string) {
    if (runningRoutineId) return;
    setRunningRoutineId(routineId);
    try {
      const res = await runTeamRoutine(routineId);
      if (res.room) void navigate(`/teams/channels/${encodeURIComponent(res.room.id)}`);
    } finally {
      setRunningRoutineId(null);
    }
  }

  async function handleAddMember(employeeId: string) {
    if (!roomId) return;
    setInviteOpen(false);
    await runAction(async () => {
      const res = await addTeamChannelMember(roomId, employeeId);
      if (activeRoom.current === roomId && res.room) applySnapshot(res.room);
      return { message: res.message };
    }, false);
  }

  async function handleRemoveMember(employeeId: string) {
    if (!roomId) return;
    await runAction(async () => {
      const res = await removeTeamChannelMember(roomId, employeeId);
      if (activeRoom.current === roomId && res.room) applySnapshot(res.room);
      return { message: res.message };
    }, false);
  }

  async function executeSlashCommand(id: string) {
    setDraft("");
    setSlashIndex(0);
    setSlashDismissed(false);
    if (id === "everyone") {
      setDraft("@everyone ");
      window.setTimeout(() => inputRef.current?.focus(), 10);
      return;
    }
    if (id === "assets") {
      setDrawerOpen(prev => !prev);
      return;
    }
    if (id === "routine") {
      setDrawerTab("artifacts");
      setDrawerOpen(true);
      await handleSaveRoutine();
      return;
    }
    if (id === "pause") {
      await handleStopRun();
      return;
    }
    if (id === "resume") {
      await handleResumeRun();
      return;
    }
    if (id === "sync") {
      await handleSyncGh();
    }
  }

  function selectMention(memberName: string) {
    setDraft(prev => applyMentionSelection(prev, memberName));
    setMentionIndex(0);
    setMentionDismissed(false);
    inputRef.current?.focus();
  }

  async function submitDraft() {
    const content = draft.trim();
    if (!content || !roomId || sending || pendingAction.current || view?.recovery) return;
    if (content.startsWith("/") && !content.includes("\n") && !content.includes(" ")) {
      const cmdId = content.slice(1).toLowerCase();
      const matched = slashCommands.find(c => c.id === cmdId);
      if (matched) {
        await executeSlashCommand(matched.id);
        return;
      }
    }
    setSending(true);
    setSendError(null);
    setDraft("");
    setMentionIndex(0);
    setMentionDismissed(false);
    setSlashIndex(0);
    setSlashDismissed(false);
    const currentReply = replyToId ?? undefined;
    setReplyToId(null);
    pinnedRef.current = true;
    setPinnedToBottom(true);
    setOptimisticMsg(
      createOptimisticTeamMessage(
        roomId,
        t("workspace:teamsAuthorYou"),
        content,
        currentReply,
      ),
    );
    try {
      const res = await sendTeamRoomMessage(roomId, content, currentReply);
      setOptimisticMsg(null);
      applySnapshot(res.room);
    } catch {
      setOptimisticMsg(null);
      setDraft(content);
      if (currentReply) setReplyToId(currentReply);
      setSendError(t("workspace:teamsSendFailed"));
    } finally {
      setSending(false);
    }
  }

  function handleSubmit(event: FormEvent) {
    event.preventDefault();
    void submitDraft();
  }

  const handleJumpToMessage = useCallback((targetId: string) => {
    const el = document.getElementById(`team-msg-${targetId}`);
    if (!el) return;
    el.scrollIntoView({ behavior: "smooth", block: "center" });
    setFlashedMsgId(targetId);
    window.setTimeout(() => setFlashedMsgId(prev => (prev === targetId ? null : prev)), 950);
  }, []);

  const handleStartReply = useCallback((messageId: string) => {
    setReplyToId(messageId);
    window.setTimeout(() => inputRef.current?.focus(), 10);
  }, []);

  const handleOpenEmployee = useCallback((employeeId: string) => {
    void navigate(`/teams/employees/${encodeURIComponent(employeeId)}`);
  }, [navigate]);

  const handleOpenDeliverDrawer = useCallback((tab: "artifacts" | "github") => {
    setDrawerTab(tab);
    setDrawerOpen(true);
  }, []);

  const messageById = useMemo(() => {
    const map = new Map<string, TeamMessageView>();
    for (const item of view?.messages ?? []) map.set(item.id, item);
    return map;
  }, [view?.messages]);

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
  const blackboard = view.blackboard ?? room.blackboard;
  const pendingApprovals = view.pendingApprovals ?? [];
  const roomRoutines = view.routines ?? [];
  const liveActivities = view.activeActivities && view.activeActivities.length > 0
    ? view.activeActivities
    : view.activeActivity
      ? [view.activeActivity]
      : [];
  const hasAssets = artifacts.length > 0 || ghLinks.length > 0 || Boolean(room.worktreeBranch) || roomRoutines.length > 0;
  const proposer = room.proposerId ? members.find(m => m.id === room.proposerId) : undefined;
  const activeActorId = liveActivities[0]?.employeeId ?? view.activeActorId;
  const activeActor = activeActorId ? members.find(m => m.id === activeActorId) : undefined;
  const turnTier = classifyChannelTurnTier(room.turnsUsed, room.maxTurns);
  const hasTurnCounter = typeof room.turnsUsed === "number" && typeof room.maxTurns === "number" && room.maxTurns > 0;
  const showResumeAction = canResumeChannel(view);
  const showOptimistic = Boolean(
    optimisticMsg
    && !messages.some(m => m.authorKind === "user" && m.content === optimisticMsg.content && Date.parse(m.createdAt) >= Date.parse(optimisticMsg.createdAt) - 5000),
  );
  const invitableRoster = rosterCandidates.filter(emp => !members.some(m => m.id === emp.id));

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
              {members.slice(0, 4).map(member => {
                const isWorking = liveActivities.some(a => a.employeeId === member.id);
                return (
                  <button
                    key={member.id}
                    type="button"
                    onClick={() => void navigate(`/teams/employees/${encodeURIComponent(member.id)}`)}
                    title={`${member.name} · ${member.role}`}
                    className={cn(
                      "rounded-full ring-[1.5px] transition-transform hover:z-10 hover:scale-105 focus-visible:z-10 focus-visible:outline-2 focus-visible:outline-ring",
                      isWorking ? "ring-status-success" : "ring-background",
                    )}
                  >
                    <TeamAvatar initial={member.initial} tone={member.avatarTone} size="xs" />
                  </button>
                );
              })}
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

        {blackboard && <ChannelBlackboard blackboard={blackboard} members={members} />}
        {view.recovery && <ChannelRecovery recovery={view.recovery} busy={actionBusy || view.busy}
          onRecover={() => void handleRecover()} onClose={() => void handleSettleLocal("closed")}
          onDelete={() => setConfirmDelete(true)} />}
        {actionError && <div role="alert" className="border-b border-border px-4 py-2 text-xs text-status-danger">
          <p>{t("workspace:teamsActionFailed")}</p><p className="break-all">{actionError}</p>
        </div>}
        {statusAnnouncement && <p className="border-b border-border px-4 py-2 text-xs text-muted-foreground">{statusAnnouncement}</p>}
        {/* Alfi-Native Bubble Group Chat Stream */}
        <div className="relative flex min-h-0 flex-1 flex-col">
        <div ref={scrollRef} onScroll={handleScrollFeed} className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-5">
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
            {messages.map(msg => (
              <ChannelMessageRow
                key={msg.id}
                msg={msg}
                quotedTarget={msg.replyToMessageId ? messageById.get(msg.replyToMessageId) : undefined}
                members={members}
                ghLinksCount={ghLinks.length}
                flashed={flashedMsgId === msg.id}
                onReply={handleStartReply}
                onJumpToMessage={handleJumpToMessage}
                onOpenEmployee={handleOpenEmployee}
                onOpenDeliverDrawer={handleOpenDeliverDrawer}
              />
            ))}
            {showOptimistic && optimisticMsg && (
              <ChannelMessageRow
                msg={optimisticMsg}
                quotedTarget={optimisticMsg.replyToMessageId ? messageById.get(optimisticMsg.replyToMessageId) : undefined}
                members={members}
                ghLinksCount={ghLinks.length}
                flashed={false}
                optimistic
                onReply={handleStartReply}
                onJumpToMessage={handleJumpToMessage}
                onOpenEmployee={handleOpenEmployee}
                onOpenDeliverDrawer={handleOpenDeliverDrawer}
              />
            )}
            {pendingApprovals.map(approval => (
              <ChannelApprovalCard
                key={approval.id}
                approval={approval}
                onResolve={handleResolveApproval}
              />
            ))}
            {liveActivities.length > 0 ? (
              <ChannelLiveStream
                activities={liveActivities}
                members={members}
                nowMs={nowMs}
                onOpenEmployee={handleOpenEmployee}
              />
            ) : (view.busy || showOptimistic) ? (
              <div role="status" className="flex flex-wrap items-center gap-2 rounded-xl border border-border/70 bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
                {activeActor && (
                  <TeamAvatar initial={activeActor.initial} tone={activeActor.avatarTone} size="xs" />
                )}
                <span className="size-1.5 shrink-0 rounded-full bg-foreground/70 motion-safe:animate-pulse" aria-hidden="true" />
                <span className="font-medium text-foreground/90">
                  {t("workspace:teamsChannelActorWorking", { name: activeActor?.name ?? members[0]?.name ?? "Team" })}
                </span>
              </div>
            ) : null}
          </div>
        </div>
        {!pinnedToBottom && (
          <button
            type="button"
            onClick={scrollToBottom}
            aria-label={t("workspace:teamsChannelJumpLatest")}
            className="absolute bottom-3 left-1/2 z-10 inline-flex -translate-x-1/2 items-center gap-1 rounded-full border border-border bg-background/95 px-3 py-1 text-[11.5px] font-medium text-foreground shadow-md backdrop-blur-xs transition-colors hover:bg-muted"
          >
            <ArrowDown className="size-3" aria-hidden="true" />
            <span>{t("workspace:teamsChannelJumpLatest")}</span>
          </button>
        )}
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
                        <TeamAvatar initial={member.initial} tone={member.tone} size="xs" />
                        <span>{member.isEveryone ? t("workspace:teamsChannelMentionEveryone") : member.name}</span>
                        {member.autoInvite && (
                          <span className="rounded bg-muted px-1 py-px text-[9.5px] text-muted-foreground">
                            {t("workspace:teamsChannelMentionInviteBadge")}
                          </span>
                        )}
                      </span>
                      <span className="text-[11px] text-muted-foreground">{member.role}</span>
                    </button>
                  );
                })}
              </div>
            )}

            {slashOpen && (
              <div
                id="team-slash-listbox"
                role="listbox"
                aria-label={t("workspace:teamsSlashLabel")}
                className="absolute bottom-full left-2 z-20 mb-2 flex w-64 flex-col gap-0.5 rounded-xl border border-border/80 bg-popover p-1 shadow-lg"
              >
                {slashCommands.map((item, idx) => {
                  const selected = idx === activeSlashIndex;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      role="option"
                      aria-selected={selected}
                      onMouseEnter={() => setSlashIndex(idx)}
                      onClick={() => void executeSlashCommand(item.id)}
                      className={cn(
                        "flex items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-popover-foreground transition-colors",
                        selected ? "bg-muted font-medium" : "hover:bg-muted/70",
                      )}
                    >
                      <span className="font-mono font-semibold text-foreground">{item.cmd}</span>
                      <span className="truncate text-[11px] text-muted-foreground">{item.desc}</span>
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
              onSubmit={handleSubmit}
              className="flex min-h-10 items-end gap-1.5 rounded-[22px] border border-border bg-background py-1.5 ps-3.5 pe-1.5 shadow-(--shadow-composer) transition-[border-color,box-shadow] duration-150 ease-out focus-within:border-input focus-within:shadow-(--shadow-composer-focus)"
            >
              <textarea
                rows={1}
                disabled={actionBusy || Boolean(view.recovery)}
                ref={inputRef}
                value={draft}
                role={mentionOpen || slashOpen ? "combobox" : undefined}
                aria-autocomplete={mentionOpen || slashOpen ? "list" : undefined}
                aria-expanded={mentionOpen || slashOpen ? true : undefined}
                aria-controls={mentionOpen ? "team-mention-listbox" : slashOpen ? "team-slash-listbox" : undefined}
                aria-activedescendant={mentionOpen && mentionCandidates[activeMentionIndex]
                  ? `team-mention-option-${mentionCandidates[activeMentionIndex].id}`
                  : undefined}
                onChange={event => {
                  const val = event.target.value;
                  setDraft(val);
                  setMentionIndex(0);
                  setMentionDismissed(false);
                  setSlashIndex(0);
                  setSlashDismissed(false);
                }}
                onKeyDown={event => {
                  if (event.nativeEvent.isComposing || event.keyCode === 229) {
                    if (event.key === "Enter" && !event.shiftKey) event.preventDefault();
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
                  } else if (slashOpen) {
                    if (event.key === "ArrowDown") {
                      event.preventDefault();
                      setSlashIndex(prev => (prev + 1) % slashCommands.length);
                      return;
                    }
                    if (event.key === "ArrowUp") {
                      event.preventDefault();
                      setSlashIndex(prev => (prev - 1 + slashCommands.length) % slashCommands.length);
                      return;
                    }
                    if (event.key === "Enter" || event.key === "Tab") {
                      const chosen = slashCommands[activeSlashIndex];
                      if (chosen) {
                        event.preventDefault();
                        void executeSlashCommand(chosen.id);
                        return;
                      }
                    }
                    if (event.key === "Escape") {
                      event.preventDefault();
                      setSlashDismissed(true);
                      return;
                    }
                  } else if (event.key === "Enter" && !event.shiftKey) {
                    event.preventDefault();
                    void submitDraft();
                    return;
                  } else if (event.key === "Escape" && replyToId) {
                    event.preventDefault();
                    setReplyToId(null);
                  }
                }}
                placeholder={t("workspace:teamsChannelPlaceholder")}
                className="max-h-40 min-w-0 flex-1 resize-none bg-transparent py-1 text-[13px] leading-[1.45] text-foreground outline-none placeholder:text-muted-foreground/80"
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
                          <div className="space-y-1">
                            {artifact.kind === "preview" && (
                              <div className="flex justify-end">
                                <button
                                  type="button"
                                  disabled={loadingArtifactId === artifact.id}
                                  onClick={async () => {
                                    setLoadingArtifactId(artifact.id);
                                    try {
                                      const refreshed = await fetchTeamChannelArtifact(roomId, artifact.id);
                                      setExpandedArtifacts(prev => ({ ...prev, [artifact.id]: refreshed.content }));
                                    } finally {
                                      setLoadingArtifactId(null);
                                    }
                                  }}
                                  className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] text-muted-foreground hover:bg-muted hover:text-foreground"
                                >
                                  <RefreshCw className={cn("size-2.5", loadingArtifactId === artifact.id && "animate-spin")} aria-hidden="true" />
                                  <span>{t("workspace:teamsArtifactRefresh")}</span>
                                </button>
                              </div>
                            )}
                            <div className="max-h-72 overflow-y-auto overscroll-contain rounded-lg border border-border/70 bg-muted/35 p-2 text-[11.5px] leading-relaxed text-foreground">
                              <Markdown>{preview}</Markdown>
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })
                )}

                <div className="pt-1">
                  <div className="mb-1.5 flex items-center justify-between px-1">
                    <span className="text-[11px] font-semibold text-muted-foreground">{t("workspace:teamsChannelMembers")}</span>
                    <button
                      type="button"
                      onClick={() => setInviteOpen(prev => !prev)}
                      aria-expanded={inviteOpen}
                      className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10.5px] font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                    >
                      <UserPlus className="size-3" aria-hidden="true" />
                      <span>{t("workspace:teamsChannelInviteMember")}</span>
                    </button>
                  </div>
                  {inviteOpen && (
                    <div className="mb-1.5 space-y-1 rounded-[10px] border border-border/80 bg-background p-2 text-xs">
                      {invitableRoster.length === 0 ? (
                        <p className="px-1 py-0.5 text-[11px] text-muted-foreground">{t("workspace:teamsChannelNoMoreMembers")}</p>
                      ) : (
                        invitableRoster.map(candidate => (
                          <button
                            key={candidate.id}
                            type="button"
                            onClick={() => void handleAddMember(candidate.id)}
                            className="flex w-full items-center justify-between rounded-md px-1.5 py-1 text-left transition-colors hover:bg-muted"
                          >
                            <span className="flex items-center gap-2">
                              <TeamAvatar initial={candidate.initial} tone={candidate.avatarTone} size="xs" />
                              <span className="font-medium text-foreground">{candidate.name}</span>
                            </span>
                            <span className="text-[10.5px] text-muted-foreground">{candidate.role}</span>
                          </button>
                        ))
                      )}
                    </div>
                  )}
                  <div className="space-y-1 rounded-[10px] border border-border/80 bg-background p-2">
                    {members.map(member => (
                      <div key={member.id} className="group/member flex items-center justify-between gap-1 rounded-md px-1 py-1 hover:bg-muted/70">
                        <button
                          type="button"
                          onClick={() => handleOpenEmployee(member.id)}
                          className="flex min-w-0 flex-1 items-center justify-between text-left text-xs focus-visible:outline-2 focus-visible:outline-ring"
                        >
                          <span className="flex min-w-0 items-center gap-2">
                            <TeamAvatar initial={member.initial} tone={member.avatarTone} size="xs" />
                            <span className="truncate font-medium text-foreground">{member.name}</span>
                            {room.writeLockOwner === member.id && (
                              <span className="rounded border border-border bg-muted px-1 py-px text-[10px] font-medium text-foreground">
                                {t("workspace:teamsChannelWriteLock")}
                              </span>
                            )}
                          </span>
                          <span className="shrink-0 text-[11px] text-muted-foreground">{member.role}</span>
                        </button>
                        {members.length > 1 && (
                          <button
                            type="button"
                            aria-label={`${t("workspace:teamsChannelRemoveMember")} ${member.name}`}
                            onClick={() => void handleRemoveMember(member.id)}
                            className="inline-flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground opacity-0 transition-opacity hover:bg-background hover:text-destructive group-hover/member:opacity-100 focus-visible:opacity-100"
                          >
                            <X className="size-3" aria-hidden="true" />
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                </div>

                <div className="pt-1">
                  <div className="mb-1.5 flex items-center justify-between px-1 text-[11px] font-semibold text-muted-foreground">
                    <span>{t("workspace:teamsRoutineSection")}</span>
                  </div>
                  <div className="space-y-2 rounded-[10px] border border-border/80 bg-background p-2.5 text-xs">
                    {roomRoutines.length > 0 && (
                      <div className="space-y-1.5">
                        {roomRoutines.map(rt => (
                          <div key={rt.id} className="flex items-center justify-between gap-2 rounded-md bg-muted/50 px-2 py-1.5">
                            <div className="min-w-0">
                              <div className="truncate font-medium text-foreground">{rt.name}</div>
                              <div className="flex items-center gap-1.5 font-mono text-[10px] text-muted-foreground">
                                <span>{rt.schedule}</span>
                                {rt.schedule !== "manual" && (
                                  <button
                                    type="button"
                                    aria-label={t("workspace:teamsRoutineToggleEnabled")}
                                    onClick={() => void runAction(async () => {
                                      await updateTeamRoutine(rt.id, { enabled: !rt.enabled });
                                      return {};
                                    })}
                                    className={cn(
                                      "rounded px-1 py-px text-[9.5px] transition-colors",
                                      rt.enabled
                                        ? "bg-status-success-bg text-status-success"
                                        : "bg-muted text-muted-foreground",
                                    )}
                                  >
                                    {rt.enabled ? "ON" : t("workspace:teamsRoutinePaused")}
                                  </button>
                                )}
                              </div>
                            </div>
                            <div className="flex shrink-0 items-center gap-1">
                              <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                disabled={runningRoutineId === rt.id}
                                onClick={() => void handleRunRoutine(rt.id)}
                                className="h-6 gap-1 px-2 text-[10.5px]"
                              >
                                <Play className="size-2.5 fill-current" aria-hidden="true" />
                                <span>{t("workspace:teamsRoutineRunNow")}</span>
                              </Button>
                              <button
                                type="button"
                                aria-label={t("workspace:teamsChannelDelete")}
                                onClick={() => void runAction(async () => {
                                  await deleteTeamRoutine(rt.id);
                                  return {};
                                })}
                                className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-destructive"
                              >
                                <Trash2 className="size-3" aria-hidden="true" />
                              </button>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                    <div className="flex items-center gap-1.5">
                      <select
                        aria-label={t("workspace:teamsRoutineSchedule")}
                        value={routineSchedule}
                        onChange={e => setRoutineSchedule(e.target.value as "manual" | "hourly" | "daily" | "weekly")}
                        className="h-7 flex-1 rounded-md border border-input bg-background px-2 text-[11px] text-foreground outline-none"
                      >
                        <option value="manual">{t("workspace:teamsRoutineManual")}</option>
                        <option value="hourly">{t("workspace:teamsRoutineHourly")}</option>
                        <option value="daily">{t("workspace:teamsRoutineDaily")}</option>
                        <option value="weekly">{t("workspace:teamsRoutineWeekly")}</option>
                      </select>
                      <Button
                        type="button"
                        size="sm"
                        variant="secondary"
                        disabled={savingRoutine}
                        onClick={() => void handleSaveRoutine()}
                        className="h-7 shrink-0 gap-1 px-2 text-[11px]"
                      >
                        <Repeat className="size-3" aria-hidden="true" />
                        <span>{t("workspace:teamsRoutineSave")}</span>
                      </Button>
                    </div>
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
