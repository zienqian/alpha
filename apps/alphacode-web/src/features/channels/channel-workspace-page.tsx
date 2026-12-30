import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router";
import {
  AlertCircle,
  ArrowDown,
  ArrowUpRight,
  AtSign,
  Bell,
  BellOff,
  Check,
  Copy,
  Hash,
  KanbanSquare,
  Lock,
  MessageSquare,
  Paperclip,
  RotateCcw,
  Send,
  SlidersHorizontal,
  SmilePlus,
  Terminal,
  TextQuote,
  X,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Markdown } from "@/components/markdown";
import type { PermissionMode, ReasoningEffort } from "@/features/sessions/api";
import { SessionModelPicker } from "@/features/sessions/session-model-picker";
import { ChannelAvatar } from "./agent-avatar";
import { InlineThreadReplies } from "./inline-thread-replies";
import {
  commitActionCard,
  createChannelReminder,
  createKanbanTask,
  deleteChannelAgent,
  dismissActionCard,
  fetchAgentBridgeCommand,
  fetchAgentReminders,
  fetchChannelRoom,
  fetchChannelRuntimes,
  fetchChannelThread,
  pushChannelArtifact,
  resetChannelAgent,
  retryChannelAgent,
  sendChannelMessage,
  subscribeChannelsState,
  toggleMessageReaction,
  toggleThreadFollow,
  updateChannelAgent,
  type ChannelActionCardRecord,
  type ChannelAgentPresence,
  type ChannelAgentRecord,
  type ChannelAgentResetMode,
  type ChannelAgentRuntime,
  type ChannelMessageReactionView,
  type ChannelMessageView,
  type ChannelReminderRecord,
  type ChannelRoomView,
  type ChannelThreadView,
  type DetectedChannelRuntime,
} from "./api";
import { ChannelActionCard } from "./action-card";
import {
  AGENT_PERMISSION_OPTIONS,
  CreateAgentDialog,
  CreateRaftChannelDialog,
  type CreateAgentInitialValues,
  type CreateChannelInitialValues,
} from "./channel-dialogs";

type DrawerMode = "closed" | "thread" | "tasks" | "artifacts" | "agent";

const QUICK_EMOJIS = ["👍", "❤️", "🎉", "👀", "😄", "🔥", "🚀", "✅"] as const;
const MENTION_SPLIT_RX = /(@[a-zA-Z0-9_-]+)/g;
const MARKDOWN_HINT_RX = /(^|\n)\s*(```|#{1,6}\s|[-*+]\s|\d+\.\s|>\s|\|.+\|)|(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\([^)]+\))/;

function presenceLabel(p: ChannelAgentPresence): string {
  if (p === "online") return "在线 Online";
  if (p === "working") return "工作中 Working";
  if (p === "error") return "需介入 Error";
  if (p === "idle") return "休眠 Idle";
  return "离线 Offline";
}

function formatDayLabel(iso: string): string {
  const date = new Date(iso);
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const target = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const diffDays = Math.round((today - target) / 86_400_000);
  if (diffDays === 0) return "今天";
  if (diffDays === 1) return "昨天";
  return date.toLocaleDateString("zh-CN", { month: "numeric", day: "numeric", weekday: "short" });
}

function formatShortTime(iso: string): string {
  return new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function isSameDay(a: string, b: string): boolean {
  const da = new Date(a);
  const db = new Date(b);
  return da.getFullYear() === db.getFullYear() && da.getMonth() === db.getMonth() && da.getDate() === db.getDate();
}

function isGroupedWithPrevious(prev: ChannelMessageView | undefined, curr: ChannelMessageView): boolean {
  if (!prev) return false;
  if (prev.authorKind !== curr.authorKind || prev.authorId !== curr.authorId) return false;
  if (prev.task || curr.task) return false;
  if (!isSameDay(prev.createdAt, curr.createdAt)) return false;
  const gapMs = new Date(curr.createdAt).getTime() - new Date(prev.createdAt).getTime();
  return gapMs >= 0 && gapMs <= 5 * 60_000;
}

interface MentionOption {
  readonly id: string;
  readonly handle: string;
  readonly label: string;
  readonly description: string;
  readonly runtime: string;
  readonly presence?: ChannelAgentPresence;
}

function detectMentionQuery(text: string, caret: number): { readonly start: number; readonly query: string } | null {
  const before = text.slice(0, caret);
  const match = /(?:^|[\s([{"'，。！？,;:])@([a-zA-Z0-9_-]*)$/.exec(before);
  if (!match) return null;
  const query = match[1] ?? "";
  const start = caret - query.length - 1;
  return { start, query: query.toLowerCase() };
}

function renderMessageBody(
  content: string,
  onClickHandle: (handle: string) => void,
): ReactNode {
  if (MARKDOWN_HINT_RX.test(content)) {
    return <Markdown className="max-w-[68ch] text-[14px] leading-[1.6] text-pretty">{content}</Markdown>;
  }
  const parts = content.split(MENTION_SPLIT_RX);
  return (
    <div className="max-w-[68ch] whitespace-pre-wrap break-words text-[14px] leading-[1.6] text-pretty text-foreground">
      {parts.map((part, idx) =>
        part.startsWith("@") && part.length > 1 ? (
          <button
            key={idx}
            type="button"
            onClick={() => onClickHandle(part.slice(1))}
            className="mx-0.5 inline-block cursor-pointer rounded-md bg-muted/90 px-1.5 py-px font-mono text-[12.5px] font-medium text-foreground transition-colors duration-150 hover:bg-accent"
          >
            {part}
          </button>
        ) : (
          part
        ),
      )}
    </div>
  );
}

function ChannelSkeleton() {
  return (
    <div className="flex h-full min-h-0 flex-1 flex-col bg-background">
      <div className="flex h-12 shrink-0 items-center justify-between border-b border-border px-4">
        <div className="flex items-center gap-2.5">
          <Skeleton className="size-4 rounded" />
          <Skeleton className="h-4 w-28" />
          <Skeleton className="hidden h-3 w-44 md:block" />
        </div>
        <div className="flex items-center gap-2">
          <Skeleton className="h-6 w-16 rounded-md" />
          <Skeleton className="h-6 w-16 rounded-md" />
        </div>
      </div>
      <div className="flex-1 space-y-5 p-5">
        {[0, 1, 2].map(i => (
          <div key={i} className="flex items-start gap-3">
            <Skeleton className="size-8 shrink-0 rounded-lg" />
            <div className="flex-1 space-y-2">
              <div className="flex items-center gap-2">
                <Skeleton className="h-3.5 w-20" />
                <Skeleton className="h-3 w-12" />
              </div>
              <Skeleton className="h-3.5 w-3/4" />
              <Skeleton className="h-3.5 w-1/2" />
            </div>
          </div>
        ))}
      </div>
      <div className="border-t border-separator p-4">
        <Skeleton className="h-20 w-full rounded-xl" />
      </div>
    </div>
  );
}

export function ChannelWorkspacePage() {
  const { channelId: rawChannelId } = useParams();
  const [searchParams, setSearchParams] = useSearchParams();
  const channelId = rawChannelId ? decodeURIComponent(rawChannelId) : "onboarding";
  const navigate = useNavigate();

  const [roomView, setRoomView] = useState<ChannelRoomView | null>(null);
  const [runtimes, setRuntimes] = useState<readonly DetectedChannelRuntime[]>([]);
  const [optimisticMessages, setOptimisticMessages] = useState<readonly ChannelMessageView[]>([]);
  const [drawer, setDrawer] = useState<DrawerMode>("closed");
  const [inspectedAgentId, setInspectedAgentId] = useState<string | null>(null);
  const [activeThreadRootId, setActiveThreadRootId] = useState<string | null>(null);
  const [threadView, setThreadView] = useState<ChannelThreadView | null>(null);
  const [agentReminders, setAgentReminders] = useState<readonly ChannelReminderRecord[]>([]);
  const [draft, setDraft] = useState("");
  const [asTask, setAsTask] = useState(false);
  const [quotedMsg, setQuotedMsg] = useState<{ readonly authorName: string; readonly snippet: string } | null>(null);
  const [caretPos, setCaretPos] = useState(0);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [threadDraft, setThreadDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [reactionPickerMsgId, setReactionPickerMsgId] = useState<string | null>(null);
  const [retryingAgentId, setRetryingAgentId] = useState<string | null>(null);
  const [statusNote, setStatusNote] = useState<{ readonly text: string; readonly tone: "info" | "error" } | null>(null);
  const [newArtifactOpen, setNewArtifactOpen] = useState(false);
  const [artTitle, setArtTitle] = useState("");
  const [artContent, setArtContent] = useState("");
  const [artPin, setArtPin] = useState(false);
  const [rawArtifactIds, setRawArtifactIds] = useState<Record<string, boolean>>({});
  const [bridgeCommand, setBridgeCommand] = useState<string | null>(null);
  const [confirmFullReset, setConfirmFullReset] = useState(false);
  const [confirmDeleteAgent, setConfirmDeleteAgent] = useState(false);
  const [editingAgent, setEditingAgent] = useState(false);
  const [editDesc, setEditDesc] = useState("");
  const [editModel, setEditModel] = useState<string | undefined>(undefined);
  const [editProviderId, setEditProviderId] = useState<string | undefined>(undefined);
  const [editEffort, setEditEffort] = useState<ReasoningEffort>("off");
  const [editPermissionMode, setEditPermissionMode] = useState<PermissionMode>("auto");
  const [cardBusyId, setCardBusyId] = useState<string | null>(null);
  const [pendingAgentCard, setPendingAgentCard] = useState<CreateAgentInitialValues | null>(null);
  const [pendingChannelCard, setPendingChannelCard] = useState<CreateChannelInitialValues | null>(null);
  const [newReminderOpen, setNewReminderOpen] = useState(false);
  const [remAgentId, setRemAgentId] = useState("");
  const [remAt, setRemAt] = useState("+15m");
  const [remNote, setRemNote] = useState("");
  const [showJumpBottom, setShowJumpBottom] = useState(false);

  const feedScrollRef = useRef<HTMLDivElement>(null);
  const feedEndRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const threadInputRef = useRef<HTMLInputElement>(null);
  const nearBottomRef = useRef(true);

  const isDm = roomView?.channel.kind === "dm";
  const dmAgent = useMemo(
    () => (isDm && roomView?.channel.dmAgentId ? roomView.members.find(m => m.id === roomView.channel.dmAgentId) : undefined),
    [isDm, roomView],
  );
  const inspectedAgent: ChannelAgentRecord | undefined = useMemo(() => {
    if (!roomView) return undefined;
    if (inspectedAgentId) {
      const found = roomView.members.find(m => m.id === inspectedAgentId || m.handle === inspectedAgentId);
      if (found) return found;
    }
    return dmAgent;
  }, [roomView, inspectedAgentId, dmAgent]);

  const mentionMatch = useMemo(() => detectMentionQuery(draft, caretPos), [draft, caretPos]);
  const mentionOptions: readonly MentionOption[] = useMemo(() => {
    if (!mentionMatch || !roomView) return [];
    const base: MentionOption[] = [
      ...(!isDm
        ? [{
            id: "__all__",
            handle: "all",
            label: "@all",
            description: "唤醒本频道所有成员",
            runtime: "broadcast",
          }]
        : []),
      ...roomView.members.map(ag => ({
        id: ag.id,
        handle: ag.handle,
        label: `@${ag.handle}`,
        description: ag.description,
        runtime: ag.runtime,
        presence: ag.presence,
      })),
    ];
    if (!mentionMatch.query) return base;
    return base.filter(
      opt => opt.handle.toLowerCase().includes(mentionMatch.query) || opt.description.toLowerCase().includes(mentionMatch.query),
    );
  }, [mentionMatch, roomView, isDm]);

  useEffect(() => {
    setMentionIndex(0);
  }, [mentionMatch?.query]);

  // Auto-grow composer textarea smoothly up to 160px
  useEffect(() => {
    const el = composerRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }, [draft]);

  useEffect(() => {
    let active = true;
    const load = () => {
      void fetchChannelRoom(channelId).then(v => {
        if (!active) return;
        setRoomView(v);
        setOptimisticMessages([]);
      }).catch(() => {
        if (active && channelId !== "all") {
          void navigate("/channels/rooms/all", { replace: true });
        }
      });
    };
    load();
    void fetchChannelRuntimes().then(items => { if (active) setRuntimes(items); }).catch(() => undefined);
    const unsub = subscribeChannelsState(st => {
      if (active && st.runtimes) setRuntimes(st.runtimes);
      load();
    });
    return () => { active = false; unsub(); };
  }, [channelId]);

  // Handle deep-link ?thread=<rootMsgId> or channel switch
  const urlThreadParam = searchParams.get("thread");
  useEffect(() => {
    if (urlThreadParam) {
      setActiveThreadRootId(urlThreadParam);
      setDrawer("thread");
      return;
    }
    setActiveThreadRootId(null);
    setThreadView(null);
    setInspectedAgentId(null);
    setConfirmFullReset(false);
    setDrawer(isDm ? "agent" : "closed");
  }, [channelId, isDm, urlThreadParam]);

  useEffect(() => {
    if (!activeThreadRootId) return;
    let active = true;
    void fetchChannelThread(channelId, activeThreadRootId)
      .then(v => { if (active) setThreadView(v); })
      .catch(() => undefined);
    return () => { active = false; };
  }, [channelId, activeThreadRootId, roomView?.sequence]);

  useEffect(() => {
    if (drawer === "thread") {
      setTimeout(() => threadInputRef.current?.focus(), 40);
    }
  }, [drawer, activeThreadRootId]);

  useEffect(() => {
    if (!inspectedAgent) {
      setAgentReminders([]);
      setBridgeCommand(null);
      setEditingAgent(false);
      setConfirmDeleteAgent(false);
      return;
    }
    setEditDesc(inspectedAgent.description);
    setEditModel(inspectedAgent.model ?? undefined);
    setEditProviderId(inspectedAgent.providerId ?? undefined);
    setEditEffort(inspectedAgent.reasoningEffort ?? "off");
    setEditPermissionMode(inspectedAgent.permissionMode ?? "auto");
    let active = true;
    void fetchAgentReminders(inspectedAgent.id).then(r => { if (active) setAgentReminders(r); }).catch(() => undefined);
    if (inspectedAgent.runtime === "external") {
      void fetchAgentBridgeCommand(inspectedAgent.id)
        .then(info => { if (active) setBridgeCommand(info.command); })
        .catch(() => { if (active) setBridgeCommand(null); });
    } else {
      setBridgeCommand(null);
    }
    return () => { active = false; };
  }, [inspectedAgent?.id, inspectedAgent?.runtime, roomView?.sequence]);

  // Esc closes popover or contextual drawer cleanly
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (drawer !== "closed") {
        setDrawer("closed");
        if (urlThreadParam) {
          const next = new URLSearchParams(searchParams);
          next.delete("thread");
          setSearchParams(next, { replace: true });
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [drawer, urlThreadParam, searchParams, setSearchParams]);

  // Smart auto-scroll when new messages arrive and user is near bottom
  const mergedMessages = useMemo(() => {
    const base = roomView?.messages ?? [];
    if (optimisticMessages.length === 0) return base;
    return [...base, ...optimisticMessages];
  }, [roomView?.messages, optimisticMessages]);

  useEffect(() => {
    if (nearBottomRef.current) {
      feedEndRef.current?.scrollIntoView({ behavior: "smooth" });
    }
  }, [mergedMessages.length]);

  function flash(text: string, tone: "info" | "error" = "info") {
    setStatusNote({ text, tone });
    setTimeout(() => setStatusNote(prev => (prev?.text === text ? null : prev)), 2800);
  }

  function openAgentProfile(handleOrId: string) {
    if (!roomView) return;
    const found = roomView.members.find(m => m.id === handleOrId || m.handle.toLowerCase() === handleOrId.toLowerCase());
    if (!found) return;
    setInspectedAgentId(found.id);
    setConfirmFullReset(false);
    setDrawer("agent");
  }

  function openThread(rootId: string) {
    setActiveThreadRootId(rootId);
    setDrawer("thread");
  }

  function closeDrawer() {
    setDrawer("closed");
    setConfirmFullReset(false);
    if (urlThreadParam) {
      const next = new URLSearchParams(searchParams);
      next.delete("thread");
      setSearchParams(next, { replace: true });
    }
  }

  function insertMention(handle: string) {
    if (!mentionMatch) {
      setDraft(prev => `${prev ? `${prev} ` : ""}@${handle} `);
      composerRef.current?.focus();
      return;
    }
    const before = draft.slice(0, mentionMatch.start);
    const after = draft.slice(caretPos);
    const inserted = `@${handle} `;
    const nextText = `${before}${inserted}${after}`;
    const nextCaret = before.length + inserted.length;
    setDraft(nextText);
    setCaretPos(nextCaret);
    requestAnimationFrame(() => {
      const el = composerRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(nextCaret, nextCaret);
      }
    });
  }

  async function handleCopyText(id: string, text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      setTimeout(() => setCopiedId(prev => (prev === id ? null : prev)), 1600);
    } catch {
      flash("无法访问剪贴板，请手动复制", "error");
    }
  }

  async function handleSend() {
    const raw = draft.trim();
    if (!raw || sending) return;
    const content = quotedMsg
      ? `> ${quotedMsg.authorName}: ${quotedMsg.snippet}\n\n${raw}`
      : raw;
    setSending(true);
    setDraft("");
    setCaretPos(0);
    setQuotedMsg(null);
    nearBottomRef.current = true;

    // Raft "作为任务" mode: creating a task right from the composer
    if (asTask && !isDm) {
      setAsTask(false);
      try {
        const mentionMatchFirst = /@([a-zA-Z0-9_-]+)/.exec(raw);
        const matchedAgent = mentionMatchFirst
          ? roomView?.members.find(m => m.handle.toLowerCase() === mentionMatchFirst[1]!.toLowerCase())
          : undefined;
        const lines = raw.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
        const title = (lines[0] ?? raw).slice(0, 80);
        const description = lines.length > 1 ? lines.slice(1).join("\n") : undefined;
        const res = await createKanbanTask({
          channelId,
          title,
          ...(description ? { description } : {}),
          ...(matchedAgent ? { assigneeAgentId: matchedAgent.id } : {}),
        });
        flash(`已作为任务创建 ${res.task.key}，并已同步到任务看板`);
        const refreshed = await fetchChannelRoom(channelId).catch(() => undefined);
        if (refreshed) setRoomView(refreshed);
      } catch {
        setDraft(raw);
        setAsTask(true);
        flash("创建任务失败，请重试", "error");
      } finally {
        setSending(false);
      }
      return;
    }

    const tempId = `opt-${Date.now()}`;
    const optimistic: ChannelMessageView = {
      seq: (roomView?.messages.at(-1)?.seq ?? 0) + 1,
      id: tempId,
      channelId,
      authorKind: "user",
      authorId: "user",
      authorName: "你",
      content,
      mentions: [],
      readBy: [],
      replyCount: 0,
      createdAt: new Date().toISOString(),
    };
    setOptimisticMessages(prev => [...prev, optimistic]);
    try {
      const res = await sendChannelMessage(channelId, { content });
      if (res.room) setRoomView(res.room);
      setOptimisticMessages([]);
    } catch {
      setOptimisticMessages(prev => prev.filter(m => m.id !== tempId));
      setDraft(raw);
      flash("消息发送失败，请重试", "error");
    } finally {
      setSending(false);
    }
  }

  async function handleSendThread() {
    const content = threadDraft.trim();
    if (!content || !activeThreadRootId || sending) return;
    setSending(true);
    setThreadDraft("");
    try {
      const res = await sendChannelMessage(channelId, { content, threadRootId: activeThreadRootId });
      if (res.room) setRoomView(res.room);
      if (res.thread) setThreadView(res.thread);
    } catch {
      setThreadDraft(content);
      flash("线程回复发送失败", "error");
    } finally {
      setSending(false);
    }
  }

  async function handleDeriveTask(messageId: string, snippet: string) {
    const title = snippet.replace(/\s+/g, " ").slice(0, 64);
    try {
      const res = await createKanbanTask({ channelId, title, sourceMessageId: messageId });
      flash(`已派生看板任务 ${res.task.key}，可在任务看板追踪`);
      void fetchChannelRoom(channelId).then(setRoomView).catch(() => undefined);
    } catch {
      flash("派生任务失败", "error");
    }
  }

  async function handleResetAgent(mode: ChannelAgentResetMode) {
    if (!inspectedAgent) return;
    if (mode === "full_reset" && !confirmFullReset) {
      setConfirmFullReset(true);
      return;
    }
    setConfirmFullReset(false);
    try {
      await resetChannelAgent(inspectedAgent.id, mode);
      const labels: Record<ChannelAgentResetMode, string> = {
        restart: "Restart：已重启运行时并续接会话",
        session_reset: "Session Reset：已清空对话上下文，保留记忆与工作区",
        full_reset: "Full Reset：已清空会话、草稿与提醒",
      };
      flash(labels[mode]);
      void fetchChannelRoom(channelId).then(setRoomView).catch(() => undefined);
    } catch {
      flash("Agent 重置失败", "error");
    }
  }

  async function handlePushArtifact() {
    if (!artTitle.trim() || !artContent.trim()) return;
    try {
      const res = await pushChannelArtifact({
        channelId,
        title: artTitle.trim(),
        content: artContent.trim(),
        isAnnouncement: artPin,
      });
      if (res.room) setRoomView(res.room);
      setArtTitle("");
      setArtContent("");
      setArtPin(false);
      setNewArtifactOpen(false);
      flash(`已发布产物 ${res.artifact.title} v${res.artifact.version}`);
    } catch {
      flash("发布产物失败", "error");
    }
  }

  async function handleCreateThreadReminder() {
    if (!activeThreadRootId || !remNote.trim()) return;
    const targetAgent = remAgentId || roomView?.members[0]?.id;
    if (!targetAgent) return;
    try {
      await createChannelReminder({
        agentId: targetAgent,
        channelId,
        threadRootId: activeThreadRootId,
        at: remAt.trim() || "+15m",
        note: remNote.trim(),
      });
      setRemNote("");
      setNewReminderOpen(false);
      flash(`已为 @${targetAgent} 创建定时提醒 (${remAt})`);
      void fetchChannelThread(channelId, activeThreadRootId).then(setThreadView).catch(() => undefined);
    } catch {
      flash("创建定时提醒失败", "error");
    }
  }

  function handleOpenCreateAgentCard(card: ChannelActionCardRecord) {
    const p = card.payload;
    const model = typeof p.model === "string" && p.model.trim()
      ? p.model.trim()
      : typeof p.suggestedModel === "string" && p.suggestedModel.trim()
        ? p.suggestedModel.trim()
        : undefined;
    const providerId = typeof p.providerId === "string" && p.providerId.trim()
      ? p.providerId.trim()
      : typeof p.suggestedProviderId === "string" && p.suggestedProviderId.trim()
        ? p.suggestedProviderId.trim()
        : undefined;
    const rawEffort = p.reasoningEffort ?? p.suggestedEffort;
    const reasoningEffort: ReasoningEffort | undefined =
      rawEffort === "off" || rawEffort === "minimal" || rawEffort === "low" || rawEffort === "medium" || rawEffort === "high" || rawEffort === "xhigh"
        ? rawEffort
        : undefined;
    const rawPerm = p.permissionMode ?? p.suggestedPermission;
    const permissionMode: PermissionMode | undefined =
      rawPerm === "ask" || rawPerm === "auto" || rawPerm === "full"
        ? rawPerm
        : undefined;
    setPendingAgentCard({
      actionCardId: card.id,
      handle: typeof p.handle === "string" ? p.handle : "",
      displayName: typeof p.displayName === "string" ? p.displayName : undefined,
      description: typeof p.description === "string" ? p.description : "",
      runtime: "alphacode",
      ...(model ? { model } : {}),
      ...(providerId ? { providerId } : {}),
      ...(reasoningEffort ? { reasoningEffort } : {}),
      ...(permissionMode ? { permissionMode } : {}),
    });
  }

  function handleOpenCreateChannelCard(card: ChannelActionCardRecord) {
    const p = card.payload;
    setPendingChannelCard({
      actionCardId: card.id,
      title: typeof p.title === "string" ? p.title : typeof p.name === "string" ? p.name : "",
      topic: typeof p.topic === "string" ? p.topic : "",
      kind: p.kind === "private" ? "private" : "public",
      memberAgentIds: Array.isArray(p.memberAgentIds) ? p.memberAgentIds.map(String) : undefined,
    });
  }

  async function handleCommitCardDirect(card: ChannelActionCardRecord, overrides?: Record<string, unknown>) {
    setCardBusyId(card.id);
    try {
      const res = await commitActionCard(card.id, overrides);
      if (res.room) setRoomView(res.room);
      else void fetchChannelRoom(channelId).then(setRoomView).catch(() => undefined);
      if (activeThreadRootId) {
        void fetchChannelThread(channelId, activeThreadRootId).then(setThreadView).catch(() => undefined);
      }
      flash(
        card.kind === "question:ask"
          ? "已回复选项"
          : card.kind === "approval:tool"
            ? "已批准执行，Agent 继续推进"
            : "操作已完成",
      );
    } catch {
      flash("提交操作失败，请重试", "error");
    } finally {
      setCardBusyId(null);
    }
  }

  async function handleDismissCard(card: ChannelActionCardRecord) {
    setCardBusyId(card.id);
    try {
      const res = await dismissActionCard(card.id);
      if (res.room) setRoomView(res.room);
      if (activeThreadRootId) {
        void fetchChannelThread(channelId, activeThreadRootId).then(setThreadView).catch(() => undefined);
      }
      if (card.kind === "approval:tool") {
        flash("已拒绝该操作");
      }
    } catch {
      flash("操作失败", "error");
    } finally {
      setCardBusyId(null);
    }
  }

  async function handleSaveAgentProfile() {
    if (!inspectedAgent) return;
    try {
      await updateChannelAgent(inspectedAgent.id, {
        description: editDesc.trim() || inspectedAgent.description,
        runtime: "alphacode",
        model: editModel?.trim() ?? "",
        providerId: editProviderId?.trim() ?? "",
        reasoningEffort: editEffort,
        permissionMode: editPermissionMode,
      });
      setEditingAgent(false);
      flash(`已更新 @${inspectedAgent.handle} 配置`);
      void fetchChannelRoom(channelId).then(setRoomView).catch(() => undefined);
    } catch {
      flash("保存配置失败", "error");
    }
  }

  async function handleDeleteAgent() {
    if (!inspectedAgent) return;
    try {
      await deleteChannelAgent(inspectedAgent.id);
      setConfirmDeleteAgent(false);
      flash(`已移除 @${inspectedAgent.handle}`);
      if (isDm) {
        void navigate("/channels/rooms/all");
      } else {
        closeDrawer();
        void fetchChannelRoom(channelId).then(setRoomView).catch(() => undefined);
      }
    } catch {
      flash("移除 Agent 失败", "error");
    }
  }

  const memberById = useMemo(
    () => new Map((roomView?.members ?? []).map(m => [m.id, m])),
    [roomView?.members],
  );

  async function handleToggleReaction(messageId: string, emoji: string) {
    setReactionPickerMsgId(null);
    try {
      const res = await toggleMessageReaction(messageId, emoji);
      if (res.room) setRoomView(res.room);
      if (res.thread && activeThreadRootId) setThreadView(res.thread);
    } catch {
      flash("贴表情失败", "error");
    }
  }

  async function handleRetryAgent(agentId: string) {
    if (retryingAgentId) return;
    setRetryingAgentId(agentId);
    try {
      const res = await retryChannelAgent(agentId, channelId);
      if (res.room) setRoomView(res.room);
    } catch {
      flash("重试唤醒失败", "error");
    } finally {
      setRetryingAgentId(null);
    }
  }

  function renderReactionChips(messageId: string, reactions?: readonly ChannelMessageReactionView[]) {
    if (!reactions || reactions.length === 0) return null;
    return (
      <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
        {reactions.map(r => (
          <button
            key={r.emoji}
            type="button"
            title={`${r.actors.join("、")} 贴了 ${r.emoji}`}
            onClick={() => void handleToggleReaction(messageId, r.emoji)}
            className={cn(
              "inline-flex h-6 items-center gap-1 rounded-full border px-2 text-xs tabular-nums transition-colors duration-150 active:scale-[0.96]",
              r.reactedByUser
                ? "border-foreground/45 bg-accent font-medium text-foreground"
                : "border-border/80 bg-surface-sunken text-muted-foreground hover:border-foreground/30 hover:text-foreground",
            )}
          >
            <span className="text-[13px] leading-none">{r.emoji}</span>
            <span className="font-mono text-[11px]">{r.count}</span>
          </button>
        ))}
        <button
          type="button"
          aria-label="添加表情"
          title="添加表情"
          onClick={() => setReactionPickerMsgId(prev => (prev === messageId ? null : messageId))}
          className="inline-flex size-6 items-center justify-center rounded-full border border-transparent text-muted-foreground transition-colors hover:border-border hover:bg-muted hover:text-foreground"
        >
          <SmilePlus className="size-3.5" aria-hidden="true" />
        </button>
      </div>
    );
  }

  if (!roomView) {
    return <ChannelSkeleton />;
  }

  const { channel, members, tasks, artifacts, pinnedArtifact } = roomView;
  const failedAgents = roomView.failedAgents ?? [];

  return (
    <div id="channel-workspace-content" className="flex h-full min-h-0 flex-1 overflow-hidden bg-background text-foreground">
      {/* Main Channel Stream */}
      <div className="relative flex min-w-0 flex-1 flex-col">
        {/* Clean Minimal Raft-Style Header (icon-only right actions, airy title + topic) */}
        <header className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-border/80 px-5">
          <div className="flex min-w-0 items-center gap-2.5">
            {channel.kind === "dm" && dmAgent ? (
              <ChannelAvatar kind="agent" seed={dmAgent.handle} label={dmAgent.displayName} presence={dmAgent.presence} size="sm" />
            ) : (
              <span className="inline-flex size-6 shrink-0 items-center justify-center rounded-md border border-border/80 bg-muted/75 text-foreground/80">
                {channel.kind === "private" ? (
                  <Lock className="size-3.5" aria-hidden="true" />
                ) : (
                  <Hash className="size-3.5" aria-hidden="true" />
                )}
              </span>
            )}
            <h1 className="truncate text-[14px] font-semibold tracking-[-0.01em]">
              {channel.kind === "dm" ? dmAgent?.displayName ?? channel.title : channel.title}
            </h1>
            {channel.topic && (
              <span className="hidden truncate text-[12.5px] text-muted-foreground/85 md:inline">{channel.topic}</span>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {!isDm && members.length > 0 && (
              <div className="mr-1.5 hidden items-center -space-x-1 sm:flex" aria-label="频道成员">
                {members.slice(0, 5).map(ag => (
                  <button
                    key={ag.id}
                    type="button"
                    title={`@${ag.handle} · ${ag.description}（点击查看档案）`}
                    onClick={() => openAgentProfile(ag.id)}
                    className={cn(
                      "rounded-[6px] transition-transform duration-150 hover:z-10 hover:-translate-y-px focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/45",
                      drawer === "agent" && inspectedAgent?.id === ag.id && "z-10 ring-1 ring-foreground",
                    )}
                  >
                    <ChannelAvatar kind="agent" seed={ag.handle} label={ag.displayName} presence={ag.presence} size="sm" />
                  </button>
                ))}
              </div>
            )}
            {isDm ? (
              <Button
                variant={drawer === "agent" ? "secondary" : "ghost"}
                size="icon-sm"
                className="size-8 text-muted-foreground hover:text-foreground"
                title="Agent 档案与设置"
                aria-label="Agent 档案"
                onClick={() => setDrawer(d => (d === "agent" ? "closed" : "agent"))}
              >
                <SlidersHorizontal className="size-4" aria-hidden="true" />
              </Button>
            ) : (
              <>
                <Button
                  variant={drawer === "tasks" ? "secondary" : "ghost"}
                  size="icon-sm"
                  className="relative size-8 text-muted-foreground hover:text-foreground"
                  title={`本频道任务 (${tasks.length})`}
                  aria-label={`任务 (${tasks.length})`}
                  onClick={() => setDrawer(d => (d === "tasks" ? "closed" : "tasks"))}
                >
                  <KanbanSquare className="size-4" aria-hidden="true" />
                  {tasks.length > 0 && (
                    <span className="absolute right-0.5 top-0.5 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-foreground px-1 font-mono text-[9px] font-semibold tabular-nums text-background">
                      {tasks.length}
                    </span>
                  )}
                </Button>
                <Button
                  variant={drawer === "artifacts" ? "secondary" : "ghost"}
                  size="icon-sm"
                  className="relative size-8 text-muted-foreground hover:text-foreground"
                  title={`产物与附件 (${artifacts.length})`}
                  aria-label={`产物 (${artifacts.length})`}
                  onClick={() => setDrawer(d => (d === "artifacts" ? "closed" : "artifacts"))}
                >
                  <Paperclip className="size-4" aria-hidden="true" />
                  {artifacts.length > 0 && (
                    <span className="absolute right-0.5 top-0.5 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-muted-foreground/20 px-1 font-mono text-[9px] font-semibold tabular-nums text-foreground">
                      {artifacts.length}
                    </span>
                  )}
                </Button>
              </>
            )}
          </div>
        </header>

        {/* Pinned Announcement Artifact */}
        {pinnedArtifact && (
          <button
            type="button"
            onClick={() => setDrawer("artifacts")}
            className="flex shrink-0 items-center justify-between gap-2 border-b border-separator bg-surface-sunken/80 px-5 py-1.5 text-left text-xs text-muted-foreground transition-colors duration-150 hover:bg-muted"
          >
            <span className="flex min-w-0 items-center gap-2">
              <span className="shrink-0 rounded bg-accent px-1.5 py-px font-mono text-[10px] font-semibold text-foreground">
                公告
              </span>
              <span className="truncate font-medium text-foreground">
                {pinnedArtifact.title} v{pinnedArtifact.version}
              </span>
              {pinnedArtifact.lastNote && <span className="hidden truncate sm:inline">· {pinnedArtifact.lastNote}</span>}
            </span>
            <span className="shrink-0 text-[11px] font-medium text-foreground">查看 →</span>
          </button>
        )}

        {/* Bottom-Anchored Messages Stream (Raft ergonomics: messages sit right above composer) */}
        <div
          ref={feedScrollRef}
          onScroll={e => {
            const el = e.currentTarget;
            const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
            nearBottomRef.current = distFromBottom < 96;
            setShowJumpBottom(distFromBottom > 220);
          }}
          className="flex-1 overflow-y-auto overscroll-contain px-5 py-4"
        >
          {mergedMessages.length === 0 ? (
            <div className="mx-auto flex min-h-full w-full max-w-4xl flex-col justify-end pb-3">
              <div className="space-y-2.5">
                {channel.kind === "dm" && dmAgent ? (
                  <>
                    <div className="flex items-center gap-3">
                      <ChannelAvatar
                        kind="agent"
                        seed={dmAgent.handle}
                        label={dmAgent.displayName}
                        presence={dmAgent.presence}
                        size="lg"
                      />
                      <div className="min-w-0">
                        <div className="flex items-baseline gap-2">
                          <h2 className="text-[16px] font-semibold text-foreground">{dmAgent.displayName}</h2>
                          <span className="font-mono text-xs text-muted-foreground">
                            {dmAgent.model ?? dmAgent.runtime}
                          </span>
                        </div>
                        <p className="font-mono text-xs text-muted-foreground/80">@{dmAgent.handle}</p>
                      </div>
                    </div>
                    <p className="max-w-[58ch] text-[13.5px] leading-[1.6] text-pretty text-muted-foreground">
                      {dmAgent.description}
                    </p>
                  </>
                ) : (
                  <>
                    <div className="flex items-center gap-2.5">
                      <span className="inline-flex size-10 items-center justify-center rounded-xl border border-border/80 bg-muted/70 text-foreground/85">
                        {channel.kind === "private" ? <Lock className="size-4.5" aria-hidden="true" /> : <Hash className="size-4.5" aria-hidden="true" />}
                      </span>
                      <h2 className="text-[16px] font-semibold text-foreground">{channel.title}</h2>
                    </div>
                    <p className="max-w-[58ch] text-[13.5px] leading-[1.6] text-pretty text-muted-foreground">
                      {channel.topic ?? `这是 #${channel.slug} 的起点。`}
                    </p>
                  </>
                )}
              </div>
            </div>
          ) : (
            <div className="mx-auto flex min-h-full w-full max-w-4xl flex-col justify-end">
              <div className="pb-2 pt-8 text-center font-mono text-[11px] text-muted-foreground/70">
                消息的开头
              </div>

              {mergedMessages.map((msg, idx) => {
                const prev = mergedMessages[idx - 1];
                const showDayDivider = !prev || !isSameDay(prev.createdAt, msg.createdAt);
                const compact = !showDayDivider && isGroupedWithPrevious(prev, msg) && !msg.actionCard && !prev?.actionCard && !prev?.replyCount;
                const isOptimistic = msg.id.startsWith("opt-");
                const isCopied = copiedId === msg.id;
                const authorAgent = msg.authorKind === "agent" ? memberById.get(msg.authorId) : undefined;
                const modelOrRuntime = msg.authorModel ?? authorAgent?.model ?? msg.authorRuntime;

                return (
                  <div key={msg.id}>
                    {showDayDivider && (
                      <div className="my-3.5 flex items-center gap-3" role="separator">
                        <span className="h-px flex-1 bg-separator/70" />
                        <span className="font-mono text-[11px] text-muted-foreground/75">
                          {formatDayLabel(msg.createdAt)}
                        </span>
                        <span className="h-px flex-1 bg-separator/70" />
                      </div>
                    )}

                    <article
                      className={cn(
                        "group relative -mx-3 flex items-start gap-3 rounded-xl px-3 transition-colors duration-150 hover:bg-muted/45",
                        compact ? "mt-0.5 py-1" : "mt-3 py-1.5",
                        isOptimistic && "opacity-70",
                      )}
                    >
                      {/* Left Pixel Avatar or Compact Hover Timestamp */}
                      {compact ? (
                        <div className="w-8 shrink-0 pt-1 text-right font-mono text-[10.5px] tabular-nums text-muted-foreground opacity-0 transition-opacity duration-150 group-hover:opacity-100">
                          {formatShortTime(msg.createdAt)}
                        </div>
                      ) : (
                        <button
                          type="button"
                          disabled={msg.authorKind !== "agent"}
                          onClick={() => { if (msg.authorKind === "agent") openAgentProfile(msg.authorId); }}
                          className={cn(
                            "mt-0.5 shrink-0 rounded-[8px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/45",
                            msg.authorKind === "agent" ? "cursor-pointer" : "cursor-default",
                          )}
                        >
                          <ChannelAvatar
                            kind={msg.authorKind}
                            seed={msg.authorKind === "agent" ? (authorAgent?.handle ?? msg.authorId) : msg.authorName}
                            label={msg.authorName}
                            presence={authorAgent?.presence}
                            size="md"
                          />
                        </button>
                      )}

                      {/* Message Body */}
                      <div className="min-w-0 flex-1 space-y-1">
                        {!compact && (
                          <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                            <button
                              type="button"
                              disabled={msg.authorKind !== "agent"}
                              onClick={() => { if (msg.authorKind === "agent") openAgentProfile(msg.authorId); }}
                              className={cn(
                                "text-[13.5px] font-semibold text-foreground",
                                msg.authorKind === "agent" ? "cursor-pointer hover:underline underline-offset-2" : "cursor-default",
                              )}
                            >
                              {msg.authorName}
                            </button>
                            {modelOrRuntime && (
                              <span className="font-mono text-[11.5px] text-muted-foreground/80">
                                {modelOrRuntime}
                              </span>
                            )}
                            {msg.authorLabel && (
                              <span className="hidden text-[11.5px] text-muted-foreground/75 sm:inline">
                                {msg.authorLabel}
                              </span>
                            )}
                            <span className="font-mono text-[11px] tabular-nums text-muted-foreground/75">
                              {isOptimistic ? "发送中…" : formatShortTime(msg.createdAt)}
                            </span>
                            {msg.readBy.length > 0 && (
                              <span
                                className="inline-flex items-center gap-0.5 font-mono text-[10.5px] text-status-success"
                                title={`已读：${msg.readBy.map(id => `@${id}`).join("、")}`}
                              >
                                <Check className="size-3" aria-hidden="true" />
                                <span>{msg.readBy.join(",")}</span>
                              </span>
                            )}
                          </div>
                        )}

                        {(!msg.actionCard
                          || (msg.content.trim() !== msg.actionCard.title.trim()
                            && msg.content.trim() !== (msg.actionCard.summary ?? "").trim()))
                          && renderMessageBody(msg.content, openAgentProfile)}

                        {msg.actionCard && (
                          <ChannelActionCard
                            card={msg.actionCard}
                            busy={cardBusyId === msg.actionCard.id}
                            onOpenCreateAgent={handleOpenCreateAgentCard}
                            onOpenCreateChannel={handleOpenCreateChannelCard}
                            onCommitDirect={(c, ov) => void handleCommitCardDirect(c, ov)}
                            onDismiss={c => void handleDismissCard(c)}
                            onNavigate={path => void navigate(path)}
                          />
                        )}

                        {msg.task && (
                          <button
                            type="button"
                            onClick={() => void navigate("/channels/tasks")}
                            className="mt-1.5 flex w-full max-w-md flex-col gap-1 rounded-lg border border-border bg-card px-3 py-2 text-left transition-colors duration-150 hover:border-foreground/40 hover:bg-surface-sunken"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span className="truncate text-xs font-medium">
                                <span className="mr-1.5 font-mono text-[11px] text-muted-foreground">{msg.task.key}</span>
                                {msg.task.title}
                              </span>
                              <span className="shrink-0 rounded bg-muted px-1.5 py-px font-mono text-[10px] text-muted-foreground">
                                {msg.task.status}
                              </span>
                            </div>
                            <span className="font-mono text-[10.5px] text-muted-foreground">
                              {msg.task.assigneeAgentId ? `@${msg.task.assigneeAgentId}` : "待认领"} · 在任务看板打开 →
                            </span>
                          </button>
                        )}

                        {renderReactionChips(msg.id, msg.reactions)}

                        <InlineThreadReplies
                          replyCount={msg.replyCount}
                          latestReplyAt={msg.latestReplyAt}
                          replyPreviews={msg.replyPreviews}
                          onOpenThread={() => openThread(msg.id)}
                        />
                      </div>

                      {/* Raft "骑线按钮组" Floating Hover Toolbar (36px frame, 28px icon buttons, concentric radius 10px = 6px + 4px) */}
                      {!isOptimistic && (
                        <div
                          className={cn(
                            "absolute -top-4 right-3 z-10 flex h-9 items-center gap-1 rounded-[10px] border border-border bg-card p-1 shadow-md transition-opacity duration-150",
                            reactionPickerMsgId === msg.id
                              ? "pointer-events-auto opacity-100"
                              : "pointer-events-none opacity-0 group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100",
                          )}
                        >
                          {reactionPickerMsgId === msg.id && (
                            <div
                              role="toolbar"
                              aria-label="快捷贴表情"
                              className="absolute bottom-full right-0 mb-1.5 flex items-center gap-0.5 rounded-xl border border-border bg-popover p-1 shadow-lg"
                            >
                              {QUICK_EMOJIS.map(emoji => (
                                <button
                                  key={emoji}
                                  type="button"
                                  aria-label={`贴表情 ${emoji}`}
                                  onClick={() => void handleToggleReaction(msg.id, emoji)}
                                  className="inline-flex size-7 items-center justify-center rounded-lg text-[15px] transition-transform duration-100 hover:scale-110 hover:bg-accent"
                                >
                                  {emoji}
                                </button>
                              ))}
                            </div>
                          )}
                          <button
                            type="button"
                            onClick={() => void handleToggleReaction(msg.id, "👍")}
                            title="快捷点赞 👍"
                            aria-label="快捷点赞"
                            className="inline-flex size-7 items-center justify-center rounded-[6px] text-[14px] transition-colors duration-150 hover:bg-accent"
                          >
                            👍
                          </button>
                          <button
                            type="button"
                            onClick={() => setReactionPickerMsgId(prev => (prev === msg.id ? null : msg.id))}
                            title="贴表情"
                            aria-label="贴表情"
                            aria-expanded={reactionPickerMsgId === msg.id}
                            className={cn(
                              "inline-flex size-7 items-center justify-center rounded-[6px] text-muted-foreground transition-colors duration-150 hover:bg-accent hover:text-foreground",
                              reactionPickerMsgId === msg.id && "bg-accent text-foreground",
                            )}
                          >
                            <SmilePlus className="size-3.5" aria-hidden="true" />
                          </button>
                          <button
                            type="button"
                            onClick={() => openThread(msg.id)}
                            title="在消息列回复"
                            aria-label="在消息列回复"
                            className="inline-flex size-7 items-center justify-center rounded-[6px] text-muted-foreground transition-colors duration-150 hover:bg-accent hover:text-foreground"
                          >
                            <MessageSquare className="size-3.5" aria-hidden="true" />
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setQuotedMsg({
                                authorName: msg.authorName,
                                snippet: msg.content.replace(/\s+/g, " ").trim().slice(0, 90),
                              });
                              composerRef.current?.focus();
                            }}
                            title="引用回复"
                            aria-label="引用回复"
                            className="inline-flex size-7 items-center justify-center rounded-[6px] text-muted-foreground transition-colors duration-150 hover:bg-accent hover:text-foreground"
                          >
                            <TextQuote className="size-3.5" aria-hidden="true" />
                          </button>
                          {!isDm && !msg.task && (
                            <button
                              type="button"
                              onClick={() => void handleDeriveTask(msg.id, msg.content)}
                              title="转为看板任务"
                              aria-label="转为看板任务"
                              className="inline-flex size-7 items-center justify-center rounded-[6px] text-muted-foreground transition-colors duration-150 hover:bg-accent hover:text-foreground"
                            >
                              <KanbanSquare className="size-3.5" aria-hidden="true" />
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => void handleCopyText(msg.id, msg.content)}
                            title="复制消息"
                            aria-label="复制消息"
                            className="inline-flex size-7 items-center justify-center rounded-[6px] text-muted-foreground transition-colors duration-150 hover:bg-accent hover:text-foreground"
                          >
                            {isCopied ? <Check className="size-3.5 text-status-success" /> : <Copy className="size-3.5" />}
                          </button>
                        </div>
                      )}
                    </article>
                  </div>
                );
              })}
            </div>
          )}
          <div ref={feedEndRef} />
        </div>

        {/* Floating Jump-to-Bottom Pill */}
        {showJumpBottom && (
          <button
            type="button"
            onClick={() => {
              nearBottomRef.current = true;
              setShowJumpBottom(false);
              feedEndRef.current?.scrollIntoView({ behavior: "smooth" });
            }}
            className="absolute bottom-32 left-1/2 z-10 inline-flex -translate-x-1/2 items-center gap-1.5 rounded-full border border-border bg-card px-3 py-1 text-xs font-medium text-foreground shadow-md transition-[transform,background-color] duration-150 hover:bg-accent active:scale-[0.96]"
          >
            <ArrowDown className="size-3" aria-hidden="true" />
            <span>回到底部</span>
          </button>
        )}

        {/* Inline Failed Agent Recovery Strip (Raft AgentFailedTurnLine: never fail silently) */}
        {failedAgents.length > 0 && (
          <div className="mx-auto mb-1.5 w-full max-w-4xl px-5">
            <div className="space-y-1.5">
              {failedAgents.map(ag => (
                <div
                  key={ag.agentId}
                  role="alert"
                  className="flex items-center justify-between gap-3 rounded-lg border border-border bg-surface-sunken px-3 py-2 text-[0.8125rem] leading-[1.45] text-foreground dark:bg-card"
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <AlertCircle className="size-3.5 shrink-0 text-status-danger" aria-hidden="true" />
                    <span className="truncate">
                      <strong className="font-medium">{ag.displayName ?? ag.handle}</strong>
                      <span className="text-muted-foreground"> 执行遇到问题：{ag.errorText}</span>
                    </span>
                  </span>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={retryingAgentId === ag.agentId}
                    onClick={() => void handleRetryAgent(ag.agentId)}
                  >
                    {retryingAgentId === ag.agentId ? "重试中…" : "重试"}
                  </Button>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Crisp Status / Feedback Banner */}
        {statusNote && (
          <div
            role="status"
            aria-live="polite"
            className="mx-4 mb-1.5 flex items-center justify-between gap-2 rounded-lg border border-border bg-surface-sunken px-3 py-1.5 text-xs text-foreground dark:bg-card"
          >
            <span className="flex min-w-0 items-center gap-2">
              {statusNote.tone === "error" && (
                <AlertCircle className="size-3.5 shrink-0 text-status-danger" aria-hidden="true" />
              )}
              <span className="min-w-0 truncate">{statusNote.text}</span>
            </span>
            <button type="button" onClick={() => setStatusNote(null)} aria-label="关闭提示" className="text-muted-foreground transition-colors hover:text-foreground">
              <X className="size-3" />
            </button>
          </div>
        )}

        {/* Composer with Live @mention Autocomplete & Raft "作为任务" toggle */}
        <div className="relative shrink-0 px-5 pb-4 pt-2">
          {mentionOptions.length > 0 && (
            <div
              role="listbox"
              aria-label="提及成员"
              className="absolute bottom-full left-5 right-5 z-20 mb-2 max-h-56 max-w-sm overflow-y-auto overscroll-contain rounded-xl border border-border bg-popover p-1 shadow-lg"
            >
              <div className="px-2.5 py-1 text-[10.5px] font-medium text-muted-foreground">
                选择成员（↑↓ 切换 · Enter / Tab 插入）
              </div>
              {mentionOptions.map((opt, idx) => (
                <button
                  key={opt.id}
                  type="button"
                  role="option"
                  aria-selected={idx === mentionIndex}
                  onMouseDown={e => {
                    e.preventDefault();
                    insertMention(opt.handle);
                  }}
                  onMouseEnter={() => setMentionIndex(idx)}
                  className={cn(
                    "flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors duration-100",
                    idx === mentionIndex ? "bg-accent text-foreground" : "text-foreground/90 hover:bg-accent/60",
                  )}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    {opt.id === "__all__" ? (
                      <span className="inline-flex size-5.5 shrink-0 items-center justify-center rounded-[6px] border border-border bg-muted font-mono text-[10px] font-semibold">
                        @
                      </span>
                    ) : (
                      <ChannelAvatar kind="agent" seed={opt.handle} label={opt.handle} presence={opt.presence} size="sm" />
                    )}
                    <span className="font-mono font-medium">{opt.label}</span>
                    <span className="truncate text-[11px] text-muted-foreground">{opt.description}</span>
                  </span>
                  <span className="shrink-0 font-mono text-[10px] text-muted-foreground">{opt.runtime}</span>
                </button>
              ))}
            </div>
          )}

          <div
            className={cn(
              "mx-auto max-w-4xl rounded-xl border bg-background px-3 py-2.5 transition-[border-color,box-shadow] duration-150 focus-within:border-foreground/55 focus-within:ring-2 focus-within:ring-ring/15",
              asTask ? "border-foreground/50" : "border-input",
            )}
          >
            {quotedMsg && (
              <div className="mb-2 flex items-center justify-between gap-2 rounded-lg bg-muted/65 px-2.5 py-1.5 text-xs text-muted-foreground">
                <span className="flex min-w-0 items-center gap-1.5">
                  <TextQuote className="size-3.5 shrink-0" aria-hidden="true" />
                  <span className="shrink-0 font-medium text-foreground">{quotedMsg.authorName}</span>
                  <span className="truncate">{quotedMsg.snippet}</span>
                </span>
                <button
                  type="button"
                  onClick={() => setQuotedMsg(null)}
                  aria-label="取消引用"
                  className="shrink-0 rounded p-0.5 hover:bg-accent hover:text-foreground"
                >
                  <X className="size-3" />
                </button>
              </div>
            )}

            <textarea
              ref={composerRef}
              rows={1}
              value={draft}
              onChange={e => {
                setDraft(e.target.value);
                setCaretPos(e.target.selectionStart ?? e.target.value.length);
              }}
              onClick={e => setCaretPos(e.currentTarget.selectionStart ?? draft.length)}
              onKeyUp={e => setCaretPos(e.currentTarget.selectionStart ?? draft.length)}
              onKeyDown={e => {
                if (mentionOptions.length > 0) {
                  if (e.key === "ArrowDown") {
                    e.preventDefault();
                    setMentionIndex(i => (i + 1) % mentionOptions.length);
                    return;
                  }
                  if (e.key === "ArrowUp") {
                    e.preventDefault();
                    setMentionIndex(i => (i - 1 + mentionOptions.length) % mentionOptions.length);
                    return;
                  }
                  if (e.key === "Enter" || e.key === "Tab") {
                    e.preventDefault();
                    const picked = mentionOptions[mentionIndex];
                    if (picked) insertMention(picked.handle);
                    return;
                  }
                  if (e.key === "Escape") {
                    e.preventDefault();
                    setCaretPos(0);
                    return;
                  }
                }
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void handleSend();
                }
              }}
              placeholder={
                asTask
                  ? `输入任务标题（第一行）和说明，发送后直接同步至任务看板…`
                  : channel.kind === "dm"
                    ? `发送消息至 ${dmAgent?.displayName ?? channel.title}`
                    : channel.id === "all"
                      ? `发送消息至 #${channel.slug}（输入 @ 提及成员或 @all 唤醒所有人）`
                      : `发送消息至 #${channel.slug}`
              }
              className="max-h-40 min-h-[26px] w-full resize-none bg-transparent text-[14px] leading-[1.55] outline-none placeholder:text-muted-foreground/75"
            />
            <div className="mt-2 flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-1">
                <button
                  type="button"
                  title="提及成员 (@)"
                  aria-label="提及成员"
                  onClick={() => {
                    const next = `${draft}${draft && !draft.endsWith(" ") ? " " : ""}@`;
                    setDraft(next);
                    setCaretPos(next.length);
                    requestAnimationFrame(() => {
                      const el = composerRef.current;
                      if (el) {
                        el.focus();
                        el.setSelectionRange(next.length, next.length);
                      }
                    });
                  }}
                  className="inline-flex size-7 items-center justify-center rounded-lg text-muted-foreground transition-colors duration-150 hover:bg-muted hover:text-foreground"
                >
                  <AtSign className="size-4" aria-hidden="true" />
                </button>
              </div>
              <div className="flex items-center gap-3">
                {!isDm && (
                  <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground transition-colors hover:text-foreground">
                    <input
                      type="checkbox"
                      checked={asTask}
                      onChange={e => setAsTask(e.target.checked)}
                      className="size-3.5 rounded border-input accent-foreground"
                    />
                    <span>作为任务</span>
                  </label>
                )}
                <Button
                  size="icon-sm"
                  disabled={sending || !draft.trim()}
                  onClick={() => void handleSend()}
                  aria-label={asTask ? "创建并发送任务" : "发送消息"}
                  title={asTask ? "作为任务发送 (Enter)" : "发送 (Enter)"}
                  className="size-7 rounded-lg"
                >
                  <Send className="size-3.5" aria-hidden="true" />
                </Button>
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Right Split Contextual Pane (消息列 / 任务 / 产物 / Agent 档案) */}
      {drawer !== "closed" && (
        <aside className="flex w-[380px] max-w-[44vw] shrink-0 flex-col border-l border-border/80 bg-background">
          {drawer === "thread" && threadView && (
            <>
              <div className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-border/80 px-4">
                <div className="min-w-0">
                  <div className="text-[13.5px] font-semibold leading-tight text-foreground">消息列</div>
                  <div className="truncate font-mono text-[11px] text-muted-foreground tabular-nums">
                    #{channel.slug} · {threadView.replies.length} 条回复
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-0.5">
                  <Button
                    variant={threadView.following ? "secondary" : "ghost"}
                    size="icon-sm"
                    className="size-7 text-muted-foreground hover:text-foreground"
                    title={threadView.following ? "已关注消息列（点击取消）" : "关注消息列"}
                    aria-label={threadView.following ? "取消关注消息列" : "关注消息列"}
                    onClick={() => {
                      const next = !threadView.following;
                      void toggleThreadFollow(threadView.rootMessage.id, next).then(() => {
                        setThreadView(prev => (prev ? { ...prev, following: next } : prev));
                      });
                    }}
                  >
                    {threadView.following ? <Bell className="size-3.5" /> : <BellOff className="size-3.5" />}
                  </Button>
                  <Button variant="ghost" size="icon-sm" className="size-7" onClick={closeDrawer} aria-label="关闭消息列">
                    <X className="size-3.5" />
                  </Button>
                </div>
              </div>

              <div className="flex-1 overflow-y-auto overscroll-contain px-4 py-4">
                {/* Root Message */}
                <div className="flex items-start gap-2.5">
                  <ChannelAvatar
                    kind={threadView.rootMessage.authorKind}
                    seed={threadView.rootMessage.authorId}
                    label={threadView.rootMessage.authorName}
                    presence={memberById.get(threadView.rootMessage.authorId)?.presence}
                    size="md"
                  />
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-baseline gap-x-2">
                      <span className="text-[13px] font-semibold text-foreground">{threadView.rootMessage.authorName}</span>
                      {(threadView.rootMessage.authorModel ?? threadView.rootMessage.authorRuntime) && (
                        <span className="font-mono text-[11px] text-muted-foreground/80">
                          {threadView.rootMessage.authorModel ?? threadView.rootMessage.authorRuntime}
                        </span>
                      )}
                      <span className="font-mono text-[11px] tabular-nums text-muted-foreground/75">
                        {formatShortTime(threadView.rootMessage.createdAt)}
                      </span>
                    </div>
                    {renderMessageBody(threadView.rootMessage.content, openAgentProfile)}
                  </div>
                </div>

                {/* Hairline Divider: 回复的开头 */}
                <div className="my-4 flex items-center gap-3" role="separator">
                  <span className="h-px flex-1 bg-separator/70" />
                  <span className="font-mono text-[11px] text-muted-foreground/75">回复的开头</span>
                  <span className="h-px flex-1 bg-separator/70" />
                </div>

                {/* Thread Replies */}
                <div className="space-y-4">
                  {threadView.replies.length === 0 ? (
                    <p className="py-4 text-center text-xs text-muted-foreground">
                      还没有回复，在下方输入第一条讨论。
                    </p>
                  ) : threadView.replies.map(rep => (
                    <div key={rep.id} className="group flex items-start gap-2.5">
                      <ChannelAvatar
                        kind={rep.authorKind}
                        seed={rep.authorId}
                        label={rep.authorName}
                        presence={memberById.get(rep.authorId)?.presence}
                        size="md"
                      />
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-baseline gap-x-2">
                          <span className="text-[13px] font-semibold text-foreground">{rep.authorName}</span>
                          {(rep.authorModel ?? rep.authorRuntime) && (
                            <span className="font-mono text-[11px] text-muted-foreground/80">
                              {rep.authorModel ?? rep.authorRuntime}
                            </span>
                          )}
                          <span className="font-mono text-[11px] tabular-nums text-muted-foreground/75">
                            {formatShortTime(rep.createdAt)}
                          </span>
                        </div>
                        {(!rep.actionCard
                          || (rep.content.trim() !== rep.actionCard.title.trim()
                            && rep.content.trim() !== (rep.actionCard.summary ?? "").trim()))
                          && renderMessageBody(rep.content, openAgentProfile)}
                        {rep.actionCard && (
                          <ChannelActionCard
                            card={rep.actionCard}
                            busy={cardBusyId === rep.actionCard.id}
                            onOpenCreateAgent={handleOpenCreateAgentCard}
                            onOpenCreateChannel={handleOpenCreateChannelCard}
                            onCommitDirect={(c, ov) => void handleCommitCardDirect(c, ov)}
                            onDismiss={c => void handleDismissCard(c)}
                            onNavigate={path => void navigate(path)}
                          />
                        )}
                        {renderReactionChips(rep.id, rep.reactions)}
                      </div>
                    </div>
                  ))}
                </div>

                {/* Thread Reminders (subtle footer section) */}
                <div className="mt-6 space-y-1.5 border-t border-separator/70 pt-3">
                  <div className="flex items-center justify-between">
                    <span className="text-[11px] font-medium text-muted-foreground">
                      定时提醒 ({threadView.reminders.length})
                    </span>
                    <button
                      type="button"
                      onClick={() => setNewReminderOpen(v => !v)}
                      className="rounded px-1.5 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                    >
                      + 提醒
                    </button>
                  </div>
                  {newReminderOpen && (
                    <div className="space-y-1.5 rounded-lg border border-border bg-surface-sunken p-2">
                      <div className="flex gap-1.5">
                        <select
                          value={remAgentId || members[0]?.id || ""}
                          onChange={e => setRemAgentId(e.target.value)}
                          className="h-7 flex-1 rounded border border-input bg-background px-1.5 font-mono text-[11px]"
                        >
                          {members.map(m => <option key={m.id} value={m.id}>@{m.handle}</option>)}
                        </select>
                        <input
                          value={remAt}
                          onChange={e => setRemAt(e.target.value)}
                          placeholder="+15m"
                          className="h-7 w-20 rounded border border-input bg-background px-1.5 font-mono text-[11px]"
                        />
                      </div>
                      <input
                        value={remNote}
                        onChange={e => setRemNote(e.target.value)}
                        onKeyDown={e => { if (e.key === "Enter") void handleCreateThreadReminder(); }}
                        placeholder="到点提醒内容…"
                        className="h-7 w-full rounded border border-input bg-background px-2 text-xs"
                      />
                      <Button size="sm" onClick={() => void handleCreateThreadReminder()} className="h-6 w-full text-[11px]">
                        保存定时提醒
                      </Button>
                    </div>
                  )}
                  {threadView.reminders.map(rem => (
                    <div key={rem.id} className="flex items-start gap-2 rounded-lg bg-surface-sunken px-2.5 py-2 font-mono text-[11px] text-muted-foreground">
                      <Bell className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                      <span>@{rem.agentId}: {rem.note}（{rem.status}）</span>
                    </div>
                  ))}
                </div>
              </div>

              {/* Raft-style Thread Composer */}
              <div className="shrink-0 px-3.5 pb-3.5 pt-2">
                <div className="flex items-center gap-2 rounded-xl border border-input bg-background px-3 py-2 focus-within:border-foreground/55 focus-within:ring-2 focus-within:ring-ring/15">
                  <input
                    ref={threadInputRef}
                    value={threadDraft}
                    onChange={e => setThreadDraft(e.target.value)}
                    onKeyDown={e => { if (e.key === "Enter") void handleSendThread(); }}
                    placeholder="发送消息至消息列"
                    className="h-6 flex-1 bg-transparent text-[13.5px] outline-none placeholder:text-muted-foreground/75"
                  />
                  <Button
                    size="icon-sm"
                    disabled={!threadDraft.trim() || sending}
                    onClick={() => void handleSendThread()}
                    aria-label="发送消息列回复"
                    className="size-7 shrink-0 rounded-lg"
                  >
                    <Send className="size-3.5" aria-hidden="true" />
                  </Button>
                </div>
              </div>
            </>
          )}

          {drawer === "tasks" && (
            <>
              <div className="flex h-12 shrink-0 items-center justify-between border-b border-border px-3.5">
                <span className="text-xs font-semibold">本频道任务 ({tasks.length})</span>
                <div className="flex items-center gap-1">
                  <Button variant="ghost" size="sm" className="h-6 gap-1 px-2 text-[11px]" onClick={() => void navigate("/channels/tasks")}>
                    <span>打开看板</span>
                    <ArrowUpRight className="size-3" />
                  </Button>
                  <Button variant="ghost" size="icon-sm" onClick={closeDrawer} aria-label="关闭任务抽屉"><X className="size-3.5" /></Button>
                </div>
              </div>
              <div className="flex-1 space-y-2 overflow-y-auto overscroll-contain p-3.5">
                {tasks.length === 0 ? (
                  <p className="py-8 text-center text-xs text-muted-foreground">
                    暂无任务。发消息时勾选「作为任务」，或悬停消息点击转为任务。
                  </p>
                ) : tasks.map(t => (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => void navigate("/channels/tasks")}
                    className="w-full rounded-lg border border-border bg-surface-sunken p-2.5 text-left transition-colors duration-150 hover:border-foreground/40 hover:bg-muted"
                  >
                    <div className="mb-1 flex items-center justify-between font-mono text-[10.5px] text-muted-foreground">
                      <span>{t.key} · {t.priority}</span>
                      <span>{t.status}</span>
                    </div>
                    <div className="text-xs font-medium text-foreground">{t.title}</div>
                    {t.worktreeBranch && (
                      <div className="mt-1 truncate font-mono text-[10px] text-muted-foreground">🌿 {t.worktreeBranch}</div>
                    )}
                  </button>
                ))}
              </div>
            </>
          )}

          {drawer === "artifacts" && (
            <>
              <div className="flex h-12 shrink-0 items-center justify-between border-b border-border px-3.5">
                <span className="text-xs font-semibold">产物 · Artifacts ({artifacts.length})</span>
                <div className="flex items-center gap-1">
                  <Button variant="ghost" size="sm" className="h-6 px-2 text-[11px]" onClick={() => setNewArtifactOpen(v => !v)}>
                    + 发布
                  </Button>
                  <Button variant="ghost" size="icon-sm" onClick={closeDrawer} aria-label="关闭产物抽屉"><X className="size-3.5" /></Button>
                </div>
              </div>
              <div className="flex-1 space-y-3 overflow-y-auto overscroll-contain p-3.5">
                {newArtifactOpen && (
                  <div className="space-y-2 rounded-lg border border-border bg-surface-sunken p-2.5">
                    <input
                      value={artTitle}
                      onChange={e => setArtTitle(e.target.value)}
                      placeholder="产物标题（同名自动递增版本）"
                      className="h-7 w-full rounded border border-input bg-background px-2 text-xs"
                    />
                    <textarea
                      rows={4}
                      value={artContent}
                      onChange={e => setArtContent(e.target.value)}
                      placeholder="Markdown 内容…"
                      className="w-full rounded border border-input bg-background p-2 font-mono text-xs"
                    />
                    <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
                      <input type="checkbox" checked={artPin} onChange={e => setArtPin(e.target.checked)} />
                      <span>置顶为频道公告</span>
                    </label>
                    <Button size="sm" onClick={() => void handlePushArtifact()} className="h-7 w-full text-xs">
                      推送版本
                    </Button>
                  </div>
                )}
                {artifacts.length === 0 ? (
                  <p className="py-8 text-center text-xs text-muted-foreground">
                    暂无产物。Agent 可用 <code className="font-mono text-foreground">alphacode ch artifact push</code> 发布。
                  </p>
                ) : artifacts.map(art => {
                  const showRaw = Boolean(rawArtifactIds[art.id]);
                  const artCopied = copiedId === `art-${art.id}`;
                  return (
                    <div key={art.id} className="space-y-2 rounded-lg border border-border bg-card p-3">
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate text-xs font-semibold">{art.title}</span>
                        <div className="flex shrink-0 items-center gap-1">
                          <span className="rounded border border-border bg-surface-sunken px-1.5 py-px font-mono text-[10px]">
                            v{art.version}{art.isAnnouncement ? " · 公告" : ""}
                          </span>
                          <button
                            type="button"
                            onClick={() => setRawArtifactIds(prev => ({ ...prev, [art.id]: !prev[art.id] }))}
                            className="rounded border border-border px-1.5 py-px font-mono text-[10px] text-muted-foreground hover:text-foreground"
                          >
                            {showRaw ? "预览" : "源码"}
                          </button>
                          <button
                            type="button"
                            aria-label="复制产物"
                            onClick={() => void handleCopyText(`art-${art.id}`, art.content)}
                            className="inline-flex size-5 items-center justify-center rounded border border-border text-muted-foreground hover:text-foreground"
                          >
                            {artCopied ? <Check className="size-3 text-status-success" /> : <Copy className="size-3" />}
                          </button>
                        </div>
                      </div>
                      {showRaw ? (
                        <pre className="max-h-56 overflow-auto whitespace-pre-wrap rounded bg-surface-sunken p-2 font-mono text-[11px] text-muted-foreground">
                          {art.content}
                        </pre>
                      ) : (
                        <div className="max-h-56 overflow-auto rounded bg-surface-sunken p-2.5">
                          <Markdown className="text-xs leading-relaxed">{art.content}</Markdown>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </>
          )}

          {drawer === "agent" && inspectedAgent && (
            <>
              <div className="flex h-12 shrink-0 items-center justify-between border-b border-border px-3.5">
                <span className="truncate text-xs font-semibold">Agent · @{inspectedAgent.handle}</span>
                <Button variant="ghost" size="icon-sm" onClick={closeDrawer} aria-label="关闭 Agent 档案"><X className="size-3.5" /></Button>
              </div>
              <div className="flex-1 space-y-3 overflow-y-auto overscroll-contain p-3.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2.5">
                    <ChannelAvatar
                      kind="agent"
                      seed={inspectedAgent.handle}
                      label={inspectedAgent.displayName}
                      presence={inspectedAgent.presence}
                      size="lg"
                    />
                    <div>
                      <div className="text-sm font-semibold">{inspectedAgent.displayName}</div>
                      <div className="font-mono text-[11px] text-muted-foreground">{presenceLabel(inspectedAgent.presence)}</div>
                    </div>
                  </div>
                  {!isDm && (
                    <Button
                      variant="outline"
                      size="sm"
                      className="h-7 px-2 text-xs"
                      onClick={() => void navigate(`/channels/rooms/${encodeURIComponent(inspectedAgent.dmChannelId)}`)}
                    >
                      发私聊
                    </Button>
                  )}
                </div>

                {editingAgent ? (
                  <div className="space-y-2 rounded-lg border border-border bg-surface-sunken p-2.5 text-xs">
                    <div className="space-y-1">
                      <label className="text-[11px] font-medium text-muted-foreground">职责描述</label>
                      <textarea
                        rows={3}
                        value={editDesc}
                        onChange={e => setEditDesc(e.target.value)}
                        className="w-full resize-none rounded border border-input bg-background p-2 text-xs outline-none focus:border-foreground"
                      />
                    </div>
                    <div className="space-y-1">
                      <label className="text-[11px] font-medium text-muted-foreground">模型</label>
                      <SessionModelPicker
                        variant="field"
                        popoverSide="bottom"
                        popoverAlign="end"
                        modelId={editModel}
                        providerId={editProviderId}
                        reasoningEffort={editEffort}
                        permissionMode={editPermissionMode}
                        onPermissionChange={setEditPermissionMode}
                        disabled={false}
                        saving={false}
                        busy={false}
                        onSelectModel={(nextModelId, nextProviderId, presetEffort) => {
                          setEditModel(nextModelId || undefined);
                          setEditProviderId(nextProviderId || undefined);
                          if (presetEffort) setEditEffort(presetEffort);
                        }}
                        onSelectEffort={setEditEffort}
                      />
                    </div>
                    <div className="space-y-1">
                      <label className="text-[11px] font-medium text-muted-foreground">执行权限</label>
                      <div className="grid grid-cols-3 gap-1 rounded-md bg-muted p-0.5">
                        {AGENT_PERMISSION_OPTIONS.map(opt => {
                          const selected = editPermissionMode === opt.value;
                          return (
                            <button
                              key={opt.value}
                              type="button"
                              onClick={() => setEditPermissionMode(opt.value)}
                              className={cn(
                                "h-6 rounded text-[11px] font-medium transition-colors",
                                selected ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground",
                              )}
                            >
                              {opt.label}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                    <div className="flex justify-end gap-1.5 pt-1">
                      <Button size="sm" variant="ghost" className="h-6 px-2 text-[11px]" onClick={() => setEditingAgent(false)}>
                        取消
                      </Button>
                      <Button size="sm" className="h-6 px-2.5 text-[11px]" onClick={() => void handleSaveAgentProfile()}>
                        保存
                      </Button>
                    </div>
                  </div>
                ) : (
                  <>
                    <p className="text-xs leading-relaxed text-muted-foreground">{inspectedAgent.description}</p>
                    <div className="divide-y divide-separator rounded-lg border border-border bg-surface-sunken px-3 text-xs">
                      <div className="flex justify-between gap-2 py-2">
                        <span className="text-muted-foreground">模型</span>
                        <span className="truncate font-mono text-[11px]">
                          {inspectedAgent.model ?? "跟随默认模型"}
                          {inspectedAgent.reasoningEffort && inspectedAgent.reasoningEffort !== "off" ? ` · ${inspectedAgent.reasoningEffort}` : ""}
                        </span>
                      </div>
                      <div className="flex justify-between gap-2 py-2">
                        <span className="text-muted-foreground">执行权限</span>
                        <span className="font-mono text-[11px]">
                          {(AGENT_PERMISSION_OPTIONS.find(o => o.value === (inspectedAgent.permissionMode ?? "auto")) ?? AGENT_PERMISSION_OPTIONS[1]!).label}
                        </span>
                      </div>
                      <div className="flex justify-between py-2"><span className="text-muted-foreground">记忆</span><span className="font-mono text-[11px]">MEMORY.md + adk-memory</span></div>
                    </div>
                    <Button variant="outline" size="sm" className="h-7 w-full text-xs" onClick={() => setEditingAgent(true)}>
                      编辑描述、模型与权限
                    </Button>
                  </>
                )}

                {bridgeCommand && (
                  <div className="space-y-1.5 rounded-lg border border-border bg-card p-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-muted-foreground">
                        <Terminal className="size-3" aria-hidden="true" />
                        <span>Wake Bridge 接入命令</span>
                      </span>
                      <button
                        type="button"
                        onClick={() => void handleCopyText("bridge-cmd", bridgeCommand)}
                        className="inline-flex items-center gap-1 rounded border border-border bg-surface-sunken px-1.5 py-0.5 text-[10.5px] text-muted-foreground transition-colors duration-150 hover:text-foreground"
                      >
                        {copiedId === "bridge-cmd" ? <Check className="size-3 text-status-success" /> : <Copy className="size-3" />}
                        <span>{copiedId === "bridge-cmd" ? "已复制" : "一键复制"}</span>
                      </button>
                    </div>
                    <pre className="overflow-x-auto whitespace-pre-wrap break-all rounded bg-surface-sunken p-2 font-mono text-[10.5px] text-foreground/90">
                      {bridgeCommand}
                    </pre>
                  </div>
                )}

                <div className="space-y-1.5">
                  <div className="text-[11px] font-semibold text-muted-foreground">自建 Reminders ({agentReminders.length})</div>
                  {agentReminders.length === 0 ? (
                    <p className="text-xs text-muted-foreground">暂无待触发提醒</p>
                  ) : agentReminders.map(rem => (
                    <div key={rem.id} className="rounded-lg border border-border bg-surface-sunken p-2 font-mono text-[11px] text-muted-foreground">
                      ⏰ {rem.note} ({rem.status})
                    </div>
                  ))}
                </div>

                <div className="space-y-1.5 pt-1">
                  <div className="text-[11px] font-semibold text-muted-foreground">Session 生命周期运维（对齐 Raft）</div>
                  <Button variant="outline" size="sm" className="w-full justify-between text-xs" onClick={() => void handleResetAgent("restart")}>
                    <span className="inline-flex items-center gap-1.5"><RotateCcw className="size-3" />Restart</span>
                    <span className="font-mono text-[10px] text-muted-foreground">续接上下文</span>
                  </Button>
                  <Button variant="outline" size="sm" className="w-full justify-between text-xs" onClick={() => void handleResetAgent("session_reset")}>
                    <span>Session Reset</span>
                    <span className="font-mono text-[10px] text-muted-foreground">清对话留记忆</span>
                  </Button>
                  {confirmFullReset ? (
                    <div className="space-y-1.5 rounded-lg border border-status-danger-border bg-status-danger-bg p-2.5 text-xs text-status-danger">
                      <p className="font-medium">确认执行 Full Reset？将清空该 Agent 的草稿与未触发提醒。</p>
                      <div className="flex gap-1.5">
                        <Button size="sm" variant="destructive" className="h-6 flex-1 text-[11px]" onClick={() => void handleResetAgent("full_reset")}>
                          确认清空
                        </Button>
                        <Button size="sm" variant="ghost" className="h-6 px-2 text-[11px]" onClick={() => setConfirmFullReset(false)}>
                          取消
                        </Button>
                      </div>
                    </div>
                  ) : (
                    <Button
                      variant="outline"
                      size="sm"
                      className="w-full justify-between border-status-danger-border bg-status-danger-bg text-xs text-status-danger hover:bg-status-danger-bg/80"
                      onClick={() => void handleResetAgent("full_reset")}
                    >
                      <span>Full Reset</span>
                      <span className="font-mono text-[10px]">清空草稿与提醒</span>
                    </Button>
                  )}

                  {confirmDeleteAgent ? (
                    <div className="space-y-1.5 rounded-lg border border-status-danger-border bg-status-danger-bg p-2.5 text-xs text-status-danger">
                      <p className="font-medium">确认移除 @{inspectedAgent.handle}？（历史消息仍会保留）</p>
                      <div className="flex gap-1.5">
                        <Button size="sm" variant="destructive" className="h-6 flex-1 text-[11px]" onClick={() => void handleDeleteAgent()}>
                          确认移除
                        </Button>
                        <Button size="sm" variant="ghost" className="h-6 px-2 text-[11px]" onClick={() => setConfirmDeleteAgent(false)}>
                          取消
                        </Button>
                      </div>
                    </div>
                  ) : (
                    <Button
                      variant="ghost"
                      size="sm"
                      className="w-full justify-center text-xs text-muted-foreground hover:text-status-danger"
                      onClick={() => setConfirmDeleteAgent(true)}
                    >
                      移除该 Agent
                    </Button>
                  )}
                </div>
              </div>
            </>
          )}
        </aside>
      )}

      {/* Action Card Prefilled Commit Dialogs */}
      <CreateAgentDialog
        open={Boolean(pendingAgentCard)}
        runtimes={runtimes}
        initialValues={pendingAgentCard ?? undefined}
        onClose={() => setPendingAgentCard(null)}
        onCreated={ag => {
          flash(`已创建 Agent @${ag.handle}`);
          void fetchChannelRoom(channelId).then(setRoomView).catch(() => undefined);
        }}
      />
      <CreateRaftChannelDialog
        open={Boolean(pendingChannelCard)}
        agents={members}
        initialValues={pendingChannelCard ?? undefined}
        onClose={() => setPendingChannelCard(null)}
        onCreated={ch => {
          flash(`已创建频道 ${ch.kind === "private" ? "🔒" : "#"}${ch.title}`);
          void fetchChannelRoom(channelId).then(setRoomView).catch(() => undefined);
        }}
      />
    </div>
  );
}
