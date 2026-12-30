import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { useNavigate } from "react-router";
import { AnimatePresence, useReducedMotion } from "motion/react";
import * as m from "motion/react-m";
import {
  ArrowDown,
  ArrowUp,
  CalendarClock,
  Check,
  ChevronRight,
  Copy,
  MoreHorizontal,
  PanelRight,
  Phone,
  Plug,
  Settings,
  SlidersHorizontal,
  Volume2,
} from "lucide-react";
import { useTranslation } from "@/i18n/react";
import { LocalFileLinks } from "@/components/local-file-links";
import { Markdown } from "@/components/markdown";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { SessionApiError } from "@/features/sessions/api";
import { exitTransition, swapSpring } from "@/lib/motion";
import { cn } from "@/lib/utils";
import { AlfiAvatar } from "./alfi-avatar";
import { AlfiOverviewCard } from "./alfi-overview-card";
import { AlfiConnectorsDialog } from "./connectors-dialog";
import { AlfiSchedulesDialog } from "./schedules-dialog";
import { AlfiMergeRecovery } from "./merge-recovery";
import { AlfiToolConfirmBar } from "./tool-confirm-bar";
import { AlfiTaskSessionSheet } from "./task-session-sheet";
import { AlfiCallDockedBar, AlfiCallExpandedOverlay } from "./voice/alfi-call-panel";
import { useAlfiCall } from "./voice/use-alfi-call";
import { AlfiVoiceSetupDialog } from "./voice/voice-setup-dialog";
import {
  alfiDocumentURL,
  fetchAlfiState,
  sendAlfiMessage,
  subscribeAlfiState,
  type AlfiMessage,
  type AlfiStateView,
  type PersonalActiveTaskSummary,
} from "./api";

const TIME_DIVIDER_GAP_MS = 5 * 60 * 1000;

function formatTimeDivider(iso: string, locale: string): string | null {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  const now = new Date();
  const sameDay = date.getFullYear() === now.getFullYear()
    && date.getMonth() === now.getMonth()
    && date.getDate() === now.getDate();
  try {
    return new Intl.DateTimeFormat(locale, sameDay
      ? { hour: "2-digit", minute: "2-digit", hour12: false }
      : { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false }).format(date);
  } catch {
    return null;
  }
}

function needsTimeDivider(prev?: AlfiMessage, curr?: AlfiMessage): boolean {
  if (!curr?.createdAt) return false;
  if (!prev?.createdAt) return false;
  const prevMs = Date.parse(prev.createdAt);
  const currMs = Date.parse(curr.createdAt);
  if (Number.isNaN(prevMs) || Number.isNaN(currMs)) return false;
  return currMs - prevMs >= TIME_DIVIDER_GAP_MS;
}

function bubbleRadius(role: "user" | "assistant", sameAsPrev: boolean, sameAsNext: boolean): string {
  if (!sameAsPrev && !sameAsNext) return "rounded-[19px]";
  if (role === "user") {
    if (!sameAsPrev && sameAsNext) return "rounded-[19px] rounded-br-[6px]";
    if (sameAsPrev && sameAsNext) return "rounded-[19px] rounded-r-[6px]";
    return "rounded-[19px] rounded-tr-[6px]";
  }
  if (!sameAsPrev && sameAsNext) return "rounded-[19px] rounded-bl-[6px]";
  if (sameAsPrev && sameAsNext) return "rounded-[19px] rounded-l-[6px]";
  return "rounded-[19px] rounded-tl-[6px]";
}

function AssistantCopyButton({ text }: { text: string }) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      // Clipboard unavailable in restricted contexts.
    }
  }

  return (
    <button
      type="button"
      onClick={() => void handleCopy()}
      aria-label={copied ? t("workspace:alfiCopied") : t("workspace:alfiCopyMessage")}
      title={copied ? t("workspace:alfiCopied") : t("workspace:alfiCopyMessage")}
      className="mb-1 inline-flex size-6 shrink-0 items-center justify-center rounded-full text-muted-foreground/70 opacity-0 transition-[opacity,color,background-color,transform] duration-150 ease-out group-hover/bubble:opacity-100 hover:bg-muted hover:text-foreground focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring enabled:active:scale-[0.96]"
    >
      {copied
        ? <Check className="size-3 text-status-success" aria-hidden="true" />
        : <Copy className="size-3" aria-hidden="true" />}
    </button>
  );
}

export function AlfiPage() {
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  const reducedMotion = useReducedMotion();
  const [view, setView] = useState<AlfiStateView | null>(null);
  const [loading, setLoading] = useState(true);
  const [fatalErrorCode, setFatalErrorCode] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [retryToken, setRetryToken] = useState(0);
  const [draft, setDraft] = useState("");
  const [isMultiline, setIsMultiline] = useState(false);
  const [optimisticMessages, setOptimisticMessages] = useState<AlfiMessage[]>([]);
  const [connectorsOpen, setConnectorsOpen] = useState(false);
  const [schedulesOpen, setSchedulesOpen] = useState(false);
  const [configOpen, setConfigOpen] = useState(false);
  const [cardOpen, setCardOpen] = useState(false);
  const [inspectedTask, setInspectedTask] = useState<PersonalActiveTaskSummary | null>(null);
  const [scrolledUp, setScrolledUp] = useState(false);
  const [hasUnreadBelow, setHasUnreadBelow] = useState(false);

  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const avatarTriggerRef = useRef<HTMLButtonElement>(null);
  const panelTriggerRef = useRef<HTMLButtonElement>(null);
  const cardTriggerRefs = useMemo(() => [avatarTriggerRef, panelTriggerRef], []);
  const stickToBottomRef = useRef(true);
  const didInitialScrollRef = useRef(false);
  const initialHistoryIdsRef = useRef<Set<string>>(new Set());
  const prevMessageCountRef = useRef(0);
  const sendChainRef = useRef<Promise<void>>(Promise.resolve());

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    didInitialScrollRef.current = false;

    void (async () => {
      try {
        const initial = await fetchAlfiState();
        if (!active) return;
        initialHistoryIdsRef.current = new Set(initial.messages.map(msg => msg.id));
        prevMessageCountRef.current = initial.messages.length;
        setView(initial);
        setFatalErrorCode(null);
        setLoading(false);
        requestAnimationFrame(() => inputRef.current?.focus());
        await subscribeAlfiState(
          next => {
            if (!active) return;
            setView(next);
            setFatalErrorCode(null);
            const knownIds = new Set(next.messages.map(m => m.id));
            setOptimisticMessages(prev => prev.filter(item => !knownIds.has(item.id)));
          },
          controller.signal,
        );
      } catch (error) {
        if (!active || controller.signal.aborted) return;
        setLoading(false);
        const code = error instanceof SessionApiError ? error.code : "SERVER_UNAVAILABLE";
        setFatalErrorCode(code);
      }
    })();

    return () => {
      active = false;
      controller.abort();
    };
  }, [retryToken]);

  const displayedMessages = useMemo(() => {
    const serverMessages = view?.messages ?? [];
    if (optimisticMessages.length === 0) return serverMessages;
    const knownIds = new Set(serverMessages.map(m => m.id));
    const pending = optimisticMessages.filter(item => !knownIds.has(item.id));
    return pending.length > 0 ? [...serverMessages, ...pending] : serverMessages;
  }, [view?.messages, optimisticMessages]);

  const messageCount = displayedMessages.length;
  const latestText = displayedMessages.at(-1)?.text ?? "";
  const isStreaming = displayedMessages.some(m => m.streaming);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || loading) return;

    if (!didInitialScrollRef.current) {
      didInitialScrollRef.current = true;
      el.scrollTop = el.scrollHeight;
      prevMessageCountRef.current = messageCount;
      return;
    }

    const addedBubble = messageCount > prevMessageCountRef.current;
    prevMessageCountRef.current = messageCount;

    if (stickToBottomRef.current) {
      if (addedBubble && !isStreaming && !reducedMotion && typeof el.scrollTo === "function") {
        el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
      } else {
        el.scrollTop = el.scrollHeight;
      }
    } else if (addedBubble) {
      setHasUnreadBelow(true);
    }
  }, [loading, messageCount, latestText, isStreaming, reducedMotion]);

  useLayoutEffect(() => {
    const textarea = inputRef.current;
    if (!textarea) return;
    textarea.style.height = "0px";
    const nextHeight = Math.min(Math.max(textarea.scrollHeight, 24), 136);
    textarea.style.height = `${nextHeight}px`;
    setIsMultiline(nextHeight > 32 || draft.includes("\n"));
  }, [draft]);

  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const nearBottom = distanceFromBottom < 80;
    stickToBottomRef.current = nearBottom;
    setScrolledUp(distanceFromBottom > 140);
    if (nearBottom) setHasUnreadBelow(false);
  }, []);

  const jumpToBottom = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    stickToBottomRef.current = true;
    setScrolledUp(false);
    setHasUnreadBelow(false);
    if (!reducedMotion && typeof el.scrollTo === "function") {
      el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    } else {
      el.scrollTop = el.scrollHeight;
    }
  }, [reducedMotion]);

  const dispatchAlfiText = useCallback((rawText: string, options?: { readonly voiceMode?: boolean; readonly clearDraft?: boolean }) => {
    const text = rawText.trim();
    if (!text || fatalErrorCode) return;
    const requestId = crypto.randomUUID();
    const optimisticId = `user:${requestId}`;
    setActionError(null);
    if (options?.clearDraft) setDraft("");
    stickToBottomRef.current = true;
    setScrolledUp(false);
    setHasUnreadBelow(false);
    setOptimisticMessages(prev => [
      ...prev,
      { id: optimisticId, role: "user", text, createdAt: new Date().toISOString() },
    ]);
    if (options?.clearDraft) {
      requestAnimationFrame(() => inputRef.current?.focus());
    }

    // Serialize rapid burst POSTs in strict FIFO order so messages never reorder on the server.
    sendChainRef.current = sendChainRef.current.then(async () => {
      try {
        await sendAlfiMessage(text, requestId, options?.voiceMode ? { voiceMode: true } : undefined);
      } catch (error) {
        setOptimisticMessages(prev => prev.filter(item => item.id !== optimisticId));
        if (options?.clearDraft) setDraft(prev => prev || text);
        if (error instanceof SessionApiError && error.code === "MODEL_REQUIRED") {
          setFatalErrorCode("MODEL_REQUIRED");
        } else {
          setActionError(t("workspace:alfiActionFailed"));
        }
      }
    });
  }, [fatalErrorCode, t]);

  const submitDraft = useCallback(() => {
    dispatchAlfiText(draft, { clearDraft: true });
  }, [dispatchAlfiText, draft]);

  const handleVoiceUtterance = useCallback((transcript: string) => {
    dispatchAlfiText(transcript, { voiceMode: true });
  }, [dispatchAlfiText]);

  const call = useAlfiCall({
    view,
    disabled: Boolean(fatalErrorCode),
    onSendVoiceText: handleVoiceUtterance,
  });

  // Global "just start typing" focus so users can type immediately without clicking the pill.
  useEffect(() => {
    const onWindowKeyDown = (event: globalThis.KeyboardEvent) => {
      if (connectorsOpen || schedulesOpen || configOpen || Boolean(inspectedTask) || call.setupOpen || (call.callActive && call.expanded) || fatalErrorCode) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target instanceof HTMLElement ? event.target : null;
      const inEditable = target && (
        target.tagName === "INPUT"
        || target.tagName === "TEXTAREA"
        || target.isContentEditable
        || Boolean(target.closest("[role='dialog'], [role='menu'], [data-slot='popover-content']"))
        || Boolean(target.closest("button, a, summary"))
      );
      if (!inEditable && event.key.length === 1 && !event.repeat) {
        inputRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onWindowKeyDown);
    return () => window.removeEventListener("keydown", onWindowKeyDown);
  }, [connectorsOpen, schedulesOpen, configOpen, inspectedTask, call.setupOpen, call.callActive, call.expanded, fatalErrorCode]);

  function handleSubmit(event: FormEvent) {
    event.preventDefault();
    submitDraft();
  }

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key !== "Enter" || event.shiftKey) return;
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    submitDraft();
  }

  const runningTask = view?.activeTasks?.find(task => task.status === "running" || task.status === "queued");
  const connectedCount = view?.connectors?.filter(c => c.enabled && c.status === "connected").length ?? 0;
  const activeScheduleCount = view?.schedules?.filter(s => s.enabled).length ?? 0;
  const hasDraft = Boolean(draft.trim());
  const canSubmit = hasDraft && !fatalErrorCode;
  const isWaitingReply = Boolean(view?.thinking ?? view?.busy) || (view?.pendingInputCount ?? 0) > 0 || optimisticMessages.length > 0;
  const showThinking = isWaitingReply && !isStreaming;
  const mascotActive = Boolean(view?.busy) || Boolean(runningTask) || optimisticMessages.length > 0 || call.callActive;

  const formattedViewError = view?.error === "MODEL_REQUIRED"
    ? t("workspace:alfiModelRequired")
    : view?.error === "CREDENTIAL_REQUIRED"
      ? t("workspace:alfiCredentialRequired")
      : view?.error;
  const visibleError = actionError ?? formattedViewError;

  const topCaption = call.callActive
    ? `${t("workspace:alfiMascotLabel")} · ${t("workspace:alfiStatusInCall")}`
    : view?.activityHint
      ? `${t("workspace:alfiMascotLabel")} · ${view.activityHint}`
      : runningTask
        ? `${t("workspace:alfiMascotLabel")} · ${t("workspace:alfiWorking", { title: runningTask.title })}`
        : t("workspace:alfiMascotLabel");

  const cardStatus: { kind: "idle" | "thinking" | "working" | "in_call" | "attention"; text: string } = call.callActive
    ? { kind: "in_call", text: t("workspace:alfiStatusInCall") }
    : fatalErrorCode
      ? { kind: "attention", text: t("workspace:alfiStatusAttention") }
      : view?.activityHint
        ? { kind: "working", text: view.activityHint }
        : runningTask
          ? { kind: "working", text: t("workspace:alfiStatusWorking") }
          : isWaitingReply
            ? { kind: "thinking", text: t("workspace:alfiStatusThinking") }
            : { kind: "idle", text: t("workspace:alfiStatusIdle") };

  const connectorsSummary = connectedCount > 0
    ? t("workspace:alfiConnectorsConnectedCount", { count: connectedCount })
    : t("workspace:alfiConnectorsNone");

  const schedulesSummary = activeScheduleCount > 0
    ? t("workspace:alfiSchedulesActiveCount", { count: activeScheduleCount })
    : t("workspace:alfiSchedulesNone");

  const voiceSummary = call.callActive
    ? t("workspace:alfiVoiceStatusActive")
    : call.modelsReady
      ? t("workspace:alfiVoiceStatusReady")
      : t("workspace:alfiVoiceStatusSetup");

  const handleConnectorsChange = useCallback((nextConnectors: NonNullable<AlfiStateView["connectors"]>) => {
    setView(prev => prev ? { ...prev, connectors: nextConnectors } : prev);
  }, []);

  const handleSchedulesChange = useCallback((nextSchedules: NonNullable<AlfiStateView["schedules"]>) => {
    setView(prev => prev ? { ...prev, schedules: nextSchedules } : prev);
  }, []);

  const handleCloseCard = useCallback(() => {
    setCardOpen(false);
  }, []);

  const openConnectorsModal = useCallback(() => {
    setConfigOpen(false);
    setConnectorsOpen(true);
  }, []);

  const openSchedulesModal = useCallback(() => {
    setConfigOpen(false);
    setSchedulesOpen(true);
  }, []);

  const openVoiceSetupModal = useCallback(() => {
    setConfigOpen(false);
    call.setSetupOpen(true);
  }, [call]);

  const handleSelectTask = useCallback((task: PersonalActiveTaskSummary) => {
    setCardOpen(false);
    setInspectedTask(task);
  }, []);

  const bubbleEnterTransition = reducedMotion
    ? { duration: 0.14, ease: "easeOut" as const }
    : swapSpring;

  return (
    <section
      id="alfi-content"
      aria-label={t("workspace:alfi")}
      tabIndex={-1}
      className="relative flex min-h-0 flex-1 flex-col overflow-hidden bg-background outline-none"
    >
      {/* Floating centered interactive mascot + top-right Codex Dot utility bar */}
      <div className="pointer-events-none absolute inset-x-0 top-0 z-10 flex h-22 items-start justify-center bg-gradient-to-b from-background from-58% via-background/92 via-78% to-transparent pt-2">
        <button
          ref={avatarTriggerRef}
          type="button"
          onClick={() => setCardOpen(prev => !prev)}
          aria-expanded={cardOpen}
          aria-label={t("workspace:alfiAvatarAriaLabel")}
          title={t("workspace:alfiAvatarAriaLabel")}
          className={cn(
            "flex flex-col items-center rounded-2xl px-3.5 py-1 transition-[background-color,opacity,transform] duration-180 ease-out hover:bg-muted/70 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring active:scale-[0.97]",
            cardOpen ? "pointer-events-none scale-95 opacity-0" : "pointer-events-auto opacity-100",
          )}
        >
          <AlfiAvatar active={mascotActive} />
          <span className="mt-0.5 max-w-[240px] truncate text-xs font-medium text-muted-foreground">
            {topCaption}
          </span>
        </button>
      </div>

      {/* Top-right utility cluster (More · Voice Call · Configure · Overview Card) */}
      <div className="absolute top-3 end-3.5 z-20 flex items-center gap-0.5 sm:end-5">
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label={t("workspace:alfiMoreActions")}
              title={t("workspace:alfiMoreActions")}
              className="inline-flex size-8 items-center justify-center rounded-full text-muted-foreground transition-[background-color,color,transform] duration-150 ease-out hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring active:scale-[0.95]"
            >
              <MoreHorizontal className="size-4" aria-hidden="true" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-48">
            <DropdownMenuItem onSelect={() => openVoiceSetupModal()}>
              <Volume2 className="size-4" aria-hidden="true" />
              <span>{t("workspace:alfiVoiceSettings")}</span>
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => void navigate("/schedules")}>
              <CalendarClock className="size-4" aria-hidden="true" />
              <span>{t("workspace:alfiOpenSchedulesPage")}</span>
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => void navigate("/settings")}>
              <Settings className="size-4" aria-hidden="true" />
              <span>{t("workspace:alfiOpenSettings")}</span>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>

        <button
          type="button"
          disabled={Boolean(fatalErrorCode)}
          onClick={() => {
            if (call.callActive) {
              call.setExpanded(!call.expanded);
            } else {
              void call.startCall();
            }
          }}
          aria-label={call.callActive ? t("workspace:alfiVoiceExpand") : t("workspace:alfiVoiceStartCall")}
          title={call.callActive ? t("workspace:alfiVoiceExpand") : t("workspace:alfiVoiceStartCall")}
          className={cn(
            "relative inline-flex h-8 shrink-0 items-center justify-center rounded-full transition-[background-color,color,transform,padding] duration-150 ease-out focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring enabled:active:scale-[0.95] disabled:opacity-40",
            call.callActive
              ? "gap-1.5 bg-status-success-bg px-2.5 text-xs font-medium text-status-success hover:bg-status-success-bg/85"
              : "w-8 text-muted-foreground hover:bg-muted hover:text-foreground",
          )}
        >
          {call.callActive && (
            <span className="relative flex size-1.5 shrink-0" aria-hidden="true">
              <span className="absolute inline-flex h-full w-full rounded-full bg-status-success opacity-70 motion-safe:animate-ping" />
              <span className="relative inline-flex size-1.5 rounded-full bg-status-success" />
            </span>
          )}
          <Phone className="size-4" aria-hidden="true" />
          {call.callActive && (
            <span className="hidden sm:inline">{t("workspace:alfiVoiceStatusActive")}</span>
          )}
        </button>

        <Popover open={configOpen} onOpenChange={setConfigOpen}>
          <PopoverTrigger asChild>
            <button
              type="button"
              aria-label={t("workspace:alfiConfig")}
              title={t("workspace:alfiConfig")}
              className={cn(
                "relative inline-flex size-8 items-center justify-center rounded-full transition-[background-color,color,transform] duration-150 ease-out focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring active:scale-[0.95]",
                configOpen
                  ? "bg-muted text-foreground"
                  : "text-muted-foreground hover:bg-muted hover:text-foreground",
              )}
            >
              <SlidersHorizontal className="size-4" aria-hidden="true" />
            </button>
          </PopoverTrigger>
          <PopoverContent align="end" sideOffset={6} className="w-[272px] p-1.5">
            <div className="px-2.5 pt-1.5 pb-1 text-[11px] font-medium text-muted-foreground">
              {t("workspace:alfiConfigTitle")}
            </div>
            <div className="space-y-0.5">
              <button
                type="button"
                onClick={openConnectorsModal}
                className="group flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-start transition-colors hover:bg-accent focus-visible:outline-2 focus-visible:outline-offset-[-1px] focus-visible:outline-ring"
              >
                <Plug className="size-4 shrink-0 text-muted-foreground group-hover:text-foreground" aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-foreground">
                  {t("workspace:alfiConnectors")}
                </span>
                <span className="flex shrink-0 items-center gap-1.5 text-[11.5px] text-muted-foreground">
                  {connectedCount > 0 && (
                    <span className="size-1.5 rounded-full bg-status-success" aria-hidden="true" />
                  )}
                  <span>{connectorsSummary}</span>
                  <ChevronRight className="size-3.5 text-muted-foreground/60" aria-hidden="true" />
                </span>
              </button>

              <button
                type="button"
                onClick={openSchedulesModal}
                className="group flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-start transition-colors hover:bg-accent focus-visible:outline-2 focus-visible:outline-offset-[-1px] focus-visible:outline-ring"
              >
                <CalendarClock className="size-4 shrink-0 text-muted-foreground group-hover:text-foreground" aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-foreground">
                  {t("workspace:alfiSchedules")}
                </span>
                <span className="flex shrink-0 items-center gap-1.5 text-[11.5px] text-muted-foreground">
                  {activeScheduleCount > 0 && (
                    <span className="size-1.5 rounded-full bg-foreground/65" aria-hidden="true" />
                  )}
                  <span>{schedulesSummary}</span>
                  <ChevronRight className="size-3.5 text-muted-foreground/60" aria-hidden="true" />
                </span>
              </button>

              <button
                type="button"
                onClick={openVoiceSetupModal}
                className="group flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-start transition-colors hover:bg-accent focus-visible:outline-2 focus-visible:outline-offset-[-1px] focus-visible:outline-ring"
              >
                <Volume2 className="size-4 shrink-0 text-muted-foreground group-hover:text-foreground" aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-foreground">
                  {t("workspace:alfiVoiceSettings")}
                </span>
                <span className="flex shrink-0 items-center gap-1.5 text-[11.5px] text-muted-foreground">
                  {call.callActive && (
                    <span className="size-1.5 rounded-full bg-status-success motion-safe:animate-pulse" aria-hidden="true" />
                  )}
                  <span>{voiceSummary}</span>
                  <ChevronRight className="size-3.5 text-muted-foreground/60" aria-hidden="true" />
                </span>
              </button>
            </div>
          </PopoverContent>
        </Popover>

        <button
          ref={panelTriggerRef}
          type="button"
          onClick={() => setCardOpen(prev => !prev)}
          aria-expanded={cardOpen}
          aria-label={t("workspace:alfiPanelToggle")}
          title={t("workspace:alfiPanelToggle")}
          className={cn(
            "inline-flex size-8 items-center justify-center rounded-full transition-[background-color,color,transform] duration-150 ease-out focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring active:scale-[0.95]",
            cardOpen
              ? "bg-muted text-foreground"
              : "text-muted-foreground hover:bg-muted hover:text-foreground",
          )}
        >
          <PanelRight className="size-4" aria-hidden="true" />
        </button>
      </div>

      <AlfiOverviewCard
        open={cardOpen}
        onClose={handleCloseCard}
        mascotActive={mascotActive}
        statusKind={cardStatus.kind}
        statusText={cardStatus.text}
        connectedCount={connectedCount}
        activeScheduleCount={activeScheduleCount}
        voiceActive={call.callActive}
        voiceReady={call.modelsReady}
        activeTasks={view?.activeTasks ?? []}
        recentTasks={view?.recentTasks}
        messages={displayedMessages}
        hasOpenModal={connectorsOpen || schedulesOpen || Boolean(inspectedTask) || call.setupOpen || (call.callActive && call.expanded)}
        triggerRefs={cardTriggerRefs}
        onOpenConnectors={openConnectorsModal}
        onOpenSchedules={openSchedulesModal}
        onOpenVoiceSetup={openVoiceSetupModal}
        onSelectTask={handleSelectTask}
      />

      {/* Pure centered chat stream */}
      <div
        ref={scrollRef}
        onScroll={handleScroll}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain scroll-pt-22 px-3.5 pt-22 pb-6 [scrollbar-width:thin] sm:px-7"
      >
        <div className="mx-auto flex w-full max-w-[620px] flex-col">
          {loading && (
            <div role="status" className="self-start rounded-[19px] bg-muted px-4 py-2.5 text-[13.5px] text-muted-foreground">
              {t("workspace:alfiLoading")}
            </div>
          )}

          {!loading && fatalErrorCode === "MODEL_REQUIRED" && (
            <div role="alert" className="flex max-w-[86%] flex-col items-start gap-2.5 sm:max-w-[80%]">
              <div className="rounded-[19px] bg-muted px-4 py-2.5 text-[13.5px] leading-[1.56] text-foreground">
                {t("workspace:alfiModelRequired")}
              </div>
              <button
                type="button"
                onClick={() => void navigate("/settings")}
                className="inline-flex h-[30px] items-center rounded-full border border-border bg-background px-4 text-xs font-medium text-foreground transition-[background-color,transform] duration-150 ease-out hover:bg-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring enabled:active:scale-[0.96]"
              >
                {t("workspace:alfiOpenSettings")}
              </button>
            </div>
          )}

          {!loading && fatalErrorCode && fatalErrorCode !== "MODEL_REQUIRED" && (
            <div role="alert" className="flex max-w-[86%] flex-col items-start gap-2.5 sm:max-w-[80%]">
              <div className="rounded-[19px] bg-muted px-4 py-2.5 text-[13.5px] text-foreground">
                {t("workspace:alfiUnavailable")}
              </div>
              <button
                type="button"
                onClick={() => {
                  setLoading(true);
                  setFatalErrorCode(null);
                  didInitialScrollRef.current = false;
                  setRetryToken(prev => prev + 1);
                }}
                className="inline-flex h-[30px] items-center rounded-full border border-border bg-background px-4 text-xs font-medium text-foreground transition-[background-color,transform] duration-150 ease-out hover:bg-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring enabled:active:scale-[0.96]"
              >
                {t("workspace:alfiRetry")}
              </button>
            </div>
          )}

          {!loading && !fatalErrorCode && view && displayedMessages.length === 0 && (
            <div className="flex max-w-[86%] flex-col items-start gap-1.5 sm:max-w-[78%]">
              <div className="rounded-[19px] bg-muted px-4 py-2.5 text-[13.5px] leading-[1.56] text-foreground">
                {t("workspace:alfiGreeting")}
              </div>
            </div>
          )}

          {view && (
            <LocalFileLinks sessionId={view.sessionId} resolveUrl={alfiDocumentURL}>
              {displayedMessages.map((message, index) => {
                const prev = index > 0 ? displayedMessages[index - 1] : undefined;
                const next = index < displayedMessages.length - 1 ? displayedMessages[index + 1] : undefined;
                const showDivider = needsTimeDivider(prev, message);
                const dividerLabel = showDivider && message.createdAt ? formatTimeDivider(message.createdAt, i18n.language) : null;
                const sameAsPrev = !showDivider && prev?.role === message.role;
                const sameAsNext = next ? (!needsTimeDivider(message, next) && next.role === message.role) : false;
                const spacing = index === 0 ? "" : showDivider ? "mt-2" : sameAsPrev ? "mt-[3px]" : "mt-3.5";
                const animateEnter = !initialHistoryIdsRef.current.has(message.id);

                if (message.role === "user") {
                  return (
                    <div key={message.id} className="flex flex-col">
                      {dividerLabel && (
                        <div className="my-3.5 select-none text-center text-[11px] font-normal text-muted-foreground/70">
                          {dividerLabel}
                        </div>
                      )}
                      <m.div
                        initial={animateEnter ? (reducedMotion ? { opacity: 0 } : { opacity: 0, y: 8, scale: 0.97 }) : false}
                        animate={{ opacity: 1, y: 0, scale: 1 }}
                        transition={bubbleEnterTransition}
                        className={cn("flex max-w-[82%] origin-bottom-right flex-col items-end self-end sm:max-w-[74%]", spacing)}
                      >
                        <div
                          className={cn(
                            "max-w-full bg-primary px-4 py-2.5 text-[13.5px] leading-[1.52] break-words whitespace-pre-wrap text-primary-foreground [overflow-wrap:anywhere]",
                            bubbleRadius("user", sameAsPrev, sameAsNext),
                          )}
                        >
                          {message.text}
                        </div>
                      </m.div>
                    </div>
                  );
                }

                if (message.role === "assistant" && (message.text ?? "").trim()) {
                  return (
                    <div key={message.id} className="flex flex-col">
                      {dividerLabel && (
                        <div className="my-3.5 select-none text-center text-[11px] font-normal text-muted-foreground/70">
                          {dividerLabel}
                        </div>
                      )}
                      <m.div
                        initial={animateEnter ? (reducedMotion ? { opacity: 0 } : { opacity: 0, y: 8, scale: 0.97 }) : false}
                        animate={{ opacity: 1, y: 0, scale: 1 }}
                        transition={bubbleEnterTransition}
                        className={cn("group/bubble flex max-w-[88%] origin-bottom-left items-end gap-1.5 self-start sm:max-w-[80%]", spacing)}
                      >
                        <div
                          className={cn(
                            "min-w-0 bg-muted px-4 py-2.5 text-[13.5px] leading-[1.56] text-foreground",
                            bubbleRadius("assistant", sameAsPrev, sameAsNext),
                          )}
                        >
                          <Markdown className="text-[13.5px] leading-[1.56] [&>*:first-child]:mt-0 [&>*:last-child]:mb-0 [&>p]:my-0 [&>p+p]:mt-2 [&_a]:font-medium [&_a]:text-foreground [&_a]:underline [&_a]:decoration-foreground/35 [&_a]:underline-offset-3 hover:[&_a]:decoration-foreground">
                            {message.text}
                          </Markdown>
                        </div>
                        {!message.streaming && <AssistantCopyButton text={message.text} />}
                      </m.div>
                    </div>
                  );
                }
                return null;
              })}
            </LocalFileLinks>
          )}

          <AnimatePresence initial={false}>
            {showThinking && (
              <m.div
                key="alfi-thinking"
                role="status"
                aria-label={t("workspace:alfiThinking")}
                initial={reducedMotion ? { opacity: 0 } : { opacity: 0, y: 6, scale: 0.96 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={{ opacity: 0, scale: 0.96, transition: exitTransition }}
                transition={bubbleEnterTransition}
                className="mt-3 flex origin-bottom-left items-center gap-1.5 self-start rounded-[19px] bg-muted px-3.5 py-3"
              >
                <span className="size-1.5 rounded-full bg-muted-foreground/55 motion-safe:animate-pulse" />
                <span className="size-1.5 rounded-full bg-muted-foreground/55 motion-safe:animate-pulse [animation-delay:150ms]" />
                <span className="size-1.5 rounded-full bg-muted-foreground/55 motion-safe:animate-pulse [animation-delay:300ms]" />
              </m.div>
            )}
          </AnimatePresence>

          {visibleError && (
            <div role="alert" className="mt-2 self-start px-1 text-xs text-destructive">
              {visibleError}
            </div>
          )}
          <AlfiMergeRecovery
            items={view?.mergeRecoveries ?? []}
            onState={next => setView(previous => previous && previous.instanceId === next.instanceId && previous.sequence > next.sequence ? previous : next)}
          />
        </div>
      </div>

      {/* Bottom centered full-pill composer */}
      <div className="relative shrink-0 bg-background px-3.5 pt-1.5 pb-4 sm:px-7 sm:pb-5">
        <AlfiCallDockedBar call={call} />
        <AlfiToolConfirmBar
          items={view?.pendingConfirms ?? []}
          onState={next => setView(previous => previous && previous.instanceId === next.instanceId && previous.sequence > next.sequence ? previous : next)}
        />

        {/* Floating jump-to-bottom button anchored dynamically above composer */}
        <AnimatePresence initial={false}>
          {scrolledUp && (
            <m.button
              key="scroll-bottom"
              type="button"
              onClick={jumpToBottom}
              aria-label={t("workspace:alfiScrollToBottom")}
              title={t("workspace:alfiScrollToBottom")}
              initial={reducedMotion ? { opacity: 0 } : { opacity: 0, y: 8, scale: 0.94 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: 6, scale: 0.94, transition: exitTransition }}
              transition={{ duration: 0.16, ease: "easeOut" }}
              className="absolute bottom-full left-1/2 z-20 mb-2.5 inline-flex size-8 -translate-x-1/2 items-center justify-center rounded-full border border-border/80 bg-background/95 text-muted-foreground shadow-sm backdrop-blur-sm transition-[color,background-color,transform] duration-150 ease-out hover:bg-muted hover:text-foreground enabled:active:scale-[0.96]"
            >
              <ArrowDown className="size-4" aria-hidden="true" />
              {hasUnreadBelow && (
                <span
                  aria-hidden="true"
                  className="absolute -top-0.5 -end-0.5 size-2 rounded-full bg-foreground ring-2 ring-background"
                />
              )}
            </m.button>
          )}
        </AnimatePresence>
        <form
          onSubmit={handleSubmit}
          className={cn(
            "mx-auto flex w-full max-w-[620px] items-end gap-2 border border-border bg-background ps-4 pe-1.5 py-1.5 shadow-(--shadow-composer) transition-[border-color,box-shadow,border-radius] duration-150 ease-out focus-within:border-input focus-within:shadow-(--shadow-composer-focus)",
            isMultiline ? "rounded-[22px]" : "rounded-full",
          )}
        >
          <textarea
            ref={inputRef}
            rows={1}
            value={draft}
            onChange={event => {
              setDraft(event.target.value);
              if (actionError) setActionError(null);
            }}
            onKeyDown={handleKeyDown}
            placeholder={t("workspace:alfiPlaceholder")}
            disabled={Boolean(fatalErrorCode)}
            aria-label={t("workspace:alfiPlaceholder")}
            className="max-h-[136px] min-h-[24px] min-w-0 flex-1 resize-none self-center bg-transparent py-1 text-[13.5px] leading-[1.45] text-foreground outline-none placeholder:text-muted-foreground/75 disabled:opacity-50"
          />

          <button
            type="submit"
            disabled={!canSubmit}
            aria-label={t("workspace:alfiSend")}
            className={cn(
              "inline-flex size-8 shrink-0 items-center justify-center rounded-full transition-[background-color,color,transform] duration-150 ease-out focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring enabled:active:scale-[0.96]",
              canSubmit
                ? "bg-primary text-primary-foreground hover:bg-primary-hover"
                : "bg-muted text-muted-foreground",
            )}
          >
            <ArrowUp className="size-4" strokeWidth={2.2} aria-hidden="true" />
          </button>
        </form>
      </div>

      <AlfiCallExpandedOverlay
        call={call}
        activeTasks={view?.activeTasks ?? []}
      />

      <AlfiVoiceSetupDialog call={call} />

      <AlfiConnectorsDialog
        open={connectorsOpen}
        onOpenChange={setConnectorsOpen}
        initialConnectors={view?.connectors}
        onConnectorsChange={handleConnectorsChange}
      />

      <AlfiSchedulesDialog
        open={schedulesOpen}
        onOpenChange={setSchedulesOpen}
        initialSchedules={view?.schedules}
        onSchedulesChange={handleSchedulesChange}
      />

      <AlfiTaskSessionSheet
        task={inspectedTask}
        onOpenChange={open => {
          if (!open) setInspectedTask(null);
        }}
      />
    </section>
  );
}
