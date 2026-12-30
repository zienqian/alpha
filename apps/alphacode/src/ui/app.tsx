import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { ScrollBoxRenderable } from "@opentui/core";
import { useTerminalDimensions } from "@opentui/react";
import type { Chat, ChatAttachment, InteractionMode, ReasoningEffort, RewindMode, SessionCheckpointsSummary, SessionManager } from "@alpha/alphacode-app-server/contracts";
import { ApprovalPanel, type ApprovalDecision } from "./components/approval-panel";
import { Composer, type ClipboardPasteResult } from "./components/composer";
import { ComposerStatus } from "./components/composer-status";
import { Conversation } from "./components/conversation";
import { ModelPanel, REASONING_EFFORTS, type ModelOption } from "./components/model-panel";
import { PlanStrip } from "./components/plan-strip";
import { WakeupStrip } from "./components/wakeup-strip";
import { ResumePanel } from "./components/resume-panel";
import { RewindPanel, type RewindTurnItem } from "./components/rewind-panel";
import { StatusBar } from "./components/status-bar";
import { copyToClipboard } from "./clipboard";
import { parseExportCommandArgs, writeSessionExportFile, type FormatSessionExport } from "./local-export";
import { readClipboardImage, readClipboardText, type ClipboardImageFile } from "./clipboard-image";
import { parseLocalCommand } from "./commands";
import { openExternalEditor } from "./external-editor";
import { buildInitPrompt, buildReviewPrompt } from "../prompts";
import { readGitBranch } from "./git-branch";
import { useChatKeyboard } from "./keyboard";
import { buildDiffCard, buildHelpCard, buildShellCard, buildShellRunningCard, buildStatusCard } from "./local-cards";
import type { LocalEntry, LocalTone } from "./local-entries";
import { readGitDiffSnapshot } from "./local-git";
import { runLocalShellCommand } from "./local-shell";
import { createPromptHistory } from "./prompt-history";
import { colors } from "./theme";
import { useTranslation } from "../i18n/react";
import { presentNotice } from "../i18n/presentation";

export interface InitialResumeOptions {
  readonly open: boolean;
  readonly all?: boolean;
  readonly query?: string;
}

function formatAttachmentSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${Number((bytes / (1024 * 1024)).toFixed(1))} MB`;
  if (bytes >= 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${bytes} B`;
}

function expandUserPath(workspaceRoot: string, rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) return join(homedir(), trimmed.slice(2));
  return resolve(workspaceRoot, trimmed);
}

function toastColor(tone: LocalTone): string {
  switch (tone) {
    case "accent": return colors.accent;
    case "success": return colors.success;
    case "warning": return colors.warning;
    case "error": return colors.error;
    default: return colors.muted;
  }
}

export function App(props: {
  chat: Chat;
  manager?: SessionManager;
  historyPath?: string;
  presetModels?: readonly ModelOption[];
  initialPrompt?: string;
  initialAttachments?: readonly ChatAttachment[];
  initialResume?: InitialResumeOptions;
  initialBanner?: string;
  onChatChange?: (next: Chat) => void;
  onCopyText?: (text: string) => Promise<boolean>;
  onExportSession?: FormatSessionExport;
  onEditExternal?: (draft: string) => Promise<string | undefined>;
  onReadClipboardImage?: () => Promise<ClipboardImageFile | undefined>;
  onReadClipboardText?: () => Promise<string | undefined>;
  onExit: () => void;
}) {
  const { t } = useTranslation();
  const [switched, setSwitched] = useState<{ from: Chat; to: Chat } | undefined>(undefined);
  const chat = switched?.from === props.chat ? switched.to : props.chat;
  const chatStore = useMemo(() => {
    let snapshot = chat.state;
    return {
      getSnapshot: () => snapshot,
      subscribe(notify: () => void) {
        const unsubscribe = chat.subscribe(next => { snapshot = next; notify(); });
        snapshot = chat.state;
        return unsubscribe;
      },
    };
  }, [chat]);
  const state = useSyncExternalStore(chatStore.subscribe, chatStore.getSnapshot);
  const queuedRequests = useMemo(() => state.queuedRequests ?? [], [state.queuedRequests]);
  const dimensions = useTerminalDimensions();
  const scrollRef = useRef<ScrollBoxRenderable | null>(null);
  const commandOpen = useRef(false);
  const [resumePanel, setResumePanel] = useState<{ query: string; all: boolean } | undefined>(
    props.initialResume?.open ? { query: props.initialResume.query ?? "", all: Boolean(props.initialResume.all) } : undefined,
  );
  const [modelPanelTab, setModelPanelTab] = useState<"models" | "providers" | undefined>(undefined);
  const [modelSaving, setModelSaving] = useState(false);
  const [rewindPanelOpen, setRewindPanelOpen] = useState(false);
  const [rewindWorking, setRewindWorking] = useState(false);
  const [rewindCheckpointsState, setRewindCheckpointsState] = useState<{
    readonly sessionId: string;
    readonly summary: SessionCheckpointsSummary | undefined;
  } | undefined>(undefined);
  const rewindCheckpoints = rewindPanelOpen && rewindCheckpointsState?.sessionId === chat.sessionId
    ? rewindCheckpointsState.summary
    : undefined;
  const draftEmptyRef = useRef(true);
  const [recentModels, setRecentModels] = useState<readonly string[]>(() => (chat.modelId ? [chat.modelId] : []));
  const [localEntries, setLocalEntries] = useState<readonly LocalEntry[]>([]);
  const [toast, setToast] = useState<{ readonly id: number; readonly text: string; readonly tone: LocalTone } | undefined>(() =>
    props.initialBanner ? { id: 0, text: props.initialBanner, tone: "muted" } : undefined,
  );
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [compactTools, setCompactTools] = useState(false);
  const [pendingAttachments, setPendingAttachments] = useState<readonly ChatAttachment[]>(() => props.initialAttachments ?? []);
  const pendingAutoPermissionRef = useRef(false);
  const [gitBranch, setGitBranch] = useState<string | undefined>(undefined);
  const [externalDraft, setExternalDraft] = useState<{ text: string; nonce: number; replace?: boolean } | undefined>(undefined);
  const historyStore = useMemo(() => createPromptHistory(props.historyPath), [props.historyPath]);
  const [historyEntries, setHistoryEntries] = useState<readonly string[]>(() => historyStore.entries);
  const nextLocalId = useRef(1);
  const sentInitialPrompt = useRef(false);

  const showToast = useCallback((text: string, tone: LocalTone = "muted", durationMs = 4000) => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    const id = nextLocalId.current++;
    setToast({ id, text, tone });
    toastTimerRef.current = setTimeout(() => {
      setToast(current => (current?.id === id ? undefined : current));
      toastTimerRef.current = undefined;
    }, durationMs);
  }, []);

  useEffect(() => () => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
  }, []);

  const appendLocal = useCallback((entry: Omit<LocalEntry, "id">) => {
    if (entry.kind === "notice" && entry.text) {
      showToast(entry.text, entry.tone ?? "muted");
      return `toast-${nextLocalId.current}`;
    }
    const id = `entry-${nextLocalId.current++}`;
    setLocalEntries(prev => [...prev, { ...entry, id }]);
    return id;
  }, [showToast]);

  const replaceLocal = useCallback((id: string, next: LocalEntry) => {
    setLocalEntries(prev => prev.map(item => (item.id === id ? next : item)));
  }, []);

  useEffect(() => {
    if (localEntries.length === 0) return;
    const box = scrollRef.current;
    if (!box) return;
    box.scrollTo(box.scrollHeight);
    box.afterLayout(() => {
      const current = scrollRef.current;
      if (current) current.scrollTo(current.scrollHeight);
    });
  }, [localEntries]);

  useEffect(() => {
    let active = true;
    void historyStore.load().then(entries => {
      if (active) setHistoryEntries([...entries]);
    });
    return () => { active = false; };
  }, [historyStore]);

  useEffect(() => {
    let active = true;
    void readGitBranch(chat.workspaceRoot).then(branch => {
      if (active) setGitBranch(branch);
    });
    return () => { active = false; };
  }, [chat.workspaceRoot]);

  const effectiveRecentModels = useMemo(() => {
    if (!chat.modelId || recentModels.includes(chat.modelId)) return recentModels;
    return [chat.modelId, ...recentModels.slice(0, 7)];
  }, [chat.modelId, recentModels]);

  // Apply deferred switch to Auto approval once the active turn settles.
  useEffect(() => {
    if (!pendingAutoPermissionRef.current || state.busy || !state.canSend || state.closing || state.settingsSaving) return;
    pendingAutoPermissionRef.current = false;
    if (state.permissionMode === "ask") {
      void chat.setPermissionMode("auto").then(ok => {
        if (ok) appendLocal({ kind: "notice", text: t("permissions:switchedToAuto"), tone: "success" });
      });
    }
  }, [state.busy, state.canSend, state.closing, state.settingsSaving, state.permissionMode, chat, appendLocal, t]);

  useEffect(() => {
    const prompt = props.initialPrompt?.trim();
    if (!prompt || sentInitialPrompt.current || resumePanel) return;
    if (!state.canSend || state.closing) return;
    sentInitialPrompt.current = true;
    const staged = pendingAttachments;
    historyStore.push(prompt);
    void chat.send(prompt, undefined, staged.length ? staged : undefined);
    queueMicrotask(() => {
      if (staged.length > 0) setPendingAttachments([]);
      setHistoryEntries([...historyStore.entries]);
    });
  }, [props.initialPrompt, resumePanel, state.canSend, state.closing, chat, historyStore, pendingAttachments]);

  const handleScroll = useCallback((delta: "pageUp" | "pageDown" | "lineUp" | "lineDown" | "top" | "bottom") => {
    const box = scrollRef.current;
    if (!box) return;
    const page = Math.max(4, Math.floor((dimensions.height - 8) * 0.75));
    if (delta === "pageUp") box.scrollBy(-page);
    else if (delta === "pageDown") box.scrollBy(page);
    else if (delta === "lineUp") box.scrollBy(-2);
    else if (delta === "lineDown") box.scrollBy(2);
    else if (delta === "top") box.scrollTo(0);
    else if (delta === "bottom") box.scrollTo(box.scrollHeight);
  }, [dimensions.height]);

  const handlePopQueued = useCallback(() => {
    const last = queuedRequests.at(-1);
    if (!last || !chat.cancelQueued) return;
    void chat.cancelQueued(last.requestId).then(ok => {
      if (ok) setExternalDraft(prev => ({ text: last.input, nonce: (prev?.nonce ?? 0) + 1 }));
    });
  }, [queuedRequests, chat]);

  const handleSteerFirstQueued = useCallback(() => {
    const first = queuedRequests[0];
    if (!first || !chat.steerQueued) return;
    void chat.steerQueued(first.requestId);
  }, [queuedRequests, chat]);

  const handleToggleCompactTools = useCallback(() => {
    setCompactTools(prev => {
      const next = !prev;
      appendLocal({ kind: "notice", text: t(next ? "chat:toolsView.compact" : "chat:toolsView.expanded"), tone: "muted" });
      return next;
    });
  }, [appendLocal, t]);

  const handleApprovalDecide = useCallback((decision: ApprovalDecision) => {
    if (decision === "allow-session") {
      const rule = state.approval?.suggestedRule;
      chat.answerApproval(true, rule ? { scope: "session", rule } : { scope: "session" });
      if (rule) appendLocal({ kind: "notice", text: t("permissions:allowedForSession", { rule }), tone: "success" });
    } else if (decision === "allow-auto") {
      pendingAutoPermissionRef.current = true;
      chat.answerApproval(true);
    } else {
      chat.answerApproval(decision === "allow");
    }
  }, [appendLocal, chat, state.approval?.suggestedRule, t]);

  const handleOpenEditor = useCallback((currentDraft: string) => {
    const editFn = props.onEditExternal ?? (draft => openExternalEditor(draft));
    void editFn(currentDraft).then(updated => {
      if (updated !== undefined) {
        setExternalDraft(prev => ({ text: updated, nonce: (prev?.nonce ?? 0) + 1, replace: true }));
      }
    });
  }, [props.onEditExternal]);

  const setCommandOpen = useCallback((open: boolean) => { commandOpen.current = open; }, []);
  const handleDraftEmptyChange = useCallback((empty: boolean) => { draftEmptyRef.current = empty; }, []);
  const handleClearDraft = useCallback(() => {
    setExternalDraft(prev => ({ text: "", nonce: (prev?.nonce ?? 0) + 1, replace: true }));
    showToast(t("chat:composer.clearedDraft"), "muted");
  }, [showToast, t]);
  useChatKeyboard(chat, props.onExit, {
    commandOpen: () => commandOpen.current || Boolean(resumePanel) || Boolean(modelPanelTab) || rewindPanelOpen,
    hasDraft: () => !draftEmptyRef.current,
    onClearDraft: handleClearDraft,
    canDoubleEscape: () => draftEmptyRef.current && state.messages.some(message => message.role === "user"),
    onDoubleEscape: () => {
      setResumePanel(undefined);
      setModelPanelTab(undefined);
      setRewindCheckpointsState(undefined);
      setRewindPanelOpen(true);
    },
    onScroll: handleScroll,
    onClearLocal: () => {
      setLocalEntries([]);
      setToast(undefined);
    },
    onToggleCompactTools: handleToggleCompactTools,
    onPopQueued: handlePopQueued,
    onSteerFirstQueued: handleSteerFirstQueued,
  });

  const switchToChat = useCallback((nextChat: Chat, noticeText?: string) => {
    const previous = chat;
    setResumePanel(undefined);
    setModelPanelTab(undefined);
    setRewindPanelOpen(false);
    setPendingAttachments([]);
    setLocalEntries([]);
    if (nextChat.modelId) {
      setRecentModels(prev => (prev.includes(nextChat.modelId) ? prev : [nextChat.modelId, ...prev.slice(0, 7)]));
    }
    if (noticeText) showToast(noticeText, "success");
    else setToast(undefined);
    setSwitched({ from: props.chat, to: nextChat });
    props.onChatChange?.(nextChat);
    if (previous !== nextChat) void previous.close();
  }, [chat, props, showToast]);

  const applyInteractionMode = useCallback((mode: InteractionMode) => {
    if (!chat.setInteractionMode) {
      appendLocal({ kind: "notice", text: t("chat:plan.unavailable"), tone: "warning" });
      return;
    }
    if (state.busy || state.settingsSaving) {
      appendLocal({ kind: "notice", text: t("chat:plan.busy"), tone: "warning" });
      return;
    }
    if ((state.interactionMode ?? "default") === mode) return;
    void chat.setInteractionMode(mode).then(
      ok => appendLocal(ok
        ? { kind: "notice", text: t(mode === "plan" ? "chat:plan.enabled" : "chat:plan.disabled"), tone: mode === "plan" ? "accent" : "success" }
        : { kind: "notice", text: t("chat:plan.failed"), tone: "error" }),
      () => appendLocal({ kind: "notice", text: t("chat:plan.failed"), tone: "error" }),
    );
  }, [chat, state.busy, state.settingsSaving, state.interactionMode, appendLocal, t]);

  const handleTogglePlanMode = useCallback(() => {
    const next: InteractionMode = (state.interactionMode ?? "default") === "plan" ? "default" : "plan";
    applyInteractionMode(next);
  }, [state.interactionMode, applyInteractionMode]);

  const applyReasoningEffort = useCallback((effort: ReasoningEffort, silent = false) => {
    if (!chat.setReasoningEffort) {
      if (!silent) appendLocal({ kind: "notice", text: t("chat:effort.unavailable"), tone: "warning" });
      return;
    }
    if (state.busy || state.settingsSaving) {
      if (!silent) appendLocal({ kind: "notice", text: t("chat:effort.busy"), tone: "warning" });
      return;
    }
    void chat.setReasoningEffort(effort).then(
      ok => {
        if (!silent) {
          appendLocal(ok
            ? { kind: "notice", text: t("chat:effort.switched", { effort }), tone: "success" }
            : { kind: "notice", text: t("chat:effort.failed"), tone: "error" });
        }
      },
      () => {
        if (!silent) appendLocal({ kind: "notice", text: t("chat:effort.failed"), tone: "error" });
      },
    );
  }, [chat, state.busy, state.settingsSaving, appendLocal, t]);

  const switchModel = useCallback((nextModelId: string, providerId?: string, presetEffort?: ReasoningEffort, forceReload = false) => {
    const trimmed = nextModelId.trim();
    if (!trimmed) return;
    const normalizedProvider = providerId === undefined ? state.providerId : (providerId.trim() || undefined);
    const sameTarget = trimmed === chat.modelId && normalizedProvider === state.providerId && !forceReload;
    if (sameTarget) {
      setModelPanelTab(undefined);
      if (presetEffort && presetEffort !== (state.reasoningEffort ?? "off")) {
        applyReasoningEffort(presetEffort);
      }
      return;
    }
    if (!chat.setModelId) {
      setModelPanelTab(undefined);
      appendLocal({ kind: "notice", text: t("chat:model.unavailable"), tone: "warning" });
      return;
    }
    setModelSaving(true);
    const call = providerId !== undefined ? chat.setModelId(trimmed, providerId) : chat.setModelId(trimmed);
    void call.then(
      async ok => {
        if (ok && presetEffort && chat.setReasoningEffort) {
          await chat.setReasoningEffort(presetEffort).catch(() => false);
        }
        setModelSaving(false);
        setModelPanelTab(undefined);
        if (ok) {
          setRecentModels(prev => [trimmed, ...prev.filter(item => item !== trimmed)].slice(0, 8));
          const displayId = normalizedProvider ? `${normalizedProvider}/${trimmed}` : trimmed;
          appendLocal({ kind: "notice", text: t("chat:model.switched", { modelId: displayId }), tone: "success" });
        } else {
          appendLocal({ kind: "notice", text: t("chat:model.failed"), tone: "error" });
        }
      },
      () => {
        setModelSaving(false);
        setModelPanelTab(undefined);
        appendLocal({ kind: "notice", text: t("chat:model.failed"), tone: "error" });
      },
    );
  }, [chat, state.providerId, state.reasoningEffort, applyReasoningEffort, appendLocal, t]);

  const handleForkSession = useCallback((turn?: RewindTurnItem) => {
    if (!props.manager?.forkSession) {
      setRewindPanelOpen(false);
      appendLocal({ kind: "notice", text: t("chat:fork.unavailable"), tone: "warning" });
      return;
    }
    if (state.busy) {
      appendLocal({ kind: "notice", text: t("chat:fork.busy"), tone: "warning" });
      return;
    }
    setRewindWorking(true);
    const options = turn ? { upToUserMessageId: turn.sourceId ?? turn.messageId, turnCount: turn.turnIndex + 1 } : undefined;
    void props.manager.forkSession(chat.sessionId, options).then(
      forked => {
        setRewindWorking(false);
        switchToChat(forked, t("chat:fork.success"));
      },
      () => {
        setRewindWorking(false);
        setRewindPanelOpen(false);
        appendLocal({ kind: "notice", text: t("chat:fork.failed"), tone: "error" });
      },
    );
  }, [props.manager, chat.sessionId, state.busy, switchToChat, appendLocal, t]);

  useEffect(() => {
    if (!rewindPanelOpen || !props.manager?.getSessionCheckpoints) return;
    let cancelled = false;
    const sessionId = chat.sessionId;
    void props.manager.getSessionCheckpoints(sessionId).then(
      summary => { if (!cancelled) setRewindCheckpointsState({ sessionId, summary }); },
      () => { if (!cancelled) setRewindCheckpointsState({ sessionId, summary: undefined }); },
    );
    return () => { cancelled = true; };
  }, [rewindPanelOpen, props.manager, chat.sessionId]);

  const handleRewindSession = useCallback((turn: RewindTurnItem, mode: RewindMode = "conversation") => {
    if (!props.manager?.rewindSession) {
      setRewindPanelOpen(false);
      appendLocal({ kind: "notice", text: t("chat:rewind.unavailable"), tone: "warning" });
      return;
    }
    if (state.busy) return;
    setRewindWorking(true);
    void props.manager.rewindSession(chat.sessionId, {
      beforeUserMessageId: turn.sourceId ?? turn.messageId,
      turnIndex: turn.turnIndex,
      mode,
    }).then(
      ({ chat: rewoundChat, rewoundPrompt, fileRestore }) => {
        setRewindWorking(false);
        const restored = fileRestore?.restored.length ?? 0;
        const deleted = fileRestore?.deleted.length ?? 0;
        const notice = mode === "code"
          ? t("chat:rewind.successCode", { turn: turn.turnIndex + 1, restored, deleted })
          : mode === "both"
            ? t("chat:rewind.successBoth", { turn: turn.turnIndex + 1, restored, deleted })
            : t("chat:rewind.success", { turn: turn.turnIndex + 1 });
        switchToChat(rewoundChat, notice);
        if (mode !== "code" && rewoundPrompt) {
          setExternalDraft(prev => ({ text: rewoundPrompt, nonce: (prev?.nonce ?? 0) + 1, replace: true }));
        }
      },
      () => {
        setRewindWorking(false);
        setRewindPanelOpen(false);
        appendLocal({ kind: "notice", text: t("chat:rewind.failed"), tone: "error" });
      },
    );
  }, [props.manager, chat.sessionId, state.busy, switchToChat, appendLocal, t]);

  const handlePasteClipboard = useCallback(async (): Promise<ClipboardPasteResult> => {
    const readImg = props.onReadClipboardImage ?? readClipboardImage;
    const image = await readImg().catch(() => undefined);
    if (image) {
      try {
        if (!chat.uploadFiles) {
          appendLocal({ kind: "notice", text: t("chat:attach.unavailable"), tone: "warning" });
          return { kind: "none" };
        }
        const uploaded = await chat.uploadFiles([image.path]);
        if (uploaded.length) {
          setPendingAttachments(prev => [...prev, ...uploaded]);
          appendLocal({
            kind: "notice",
            text: t("chat:attach.added", { name: uploaded.map(item => item.name).join(", ") }),
            tone: "success",
          });
          return { kind: "image" };
        }
      } catch {
        appendLocal({ kind: "notice", text: t("chat:attach.clipboardFailed"), tone: "error" });
        return { kind: "none" };
      } finally {
        await image.cleanup();
      }
    }
    const readText = props.onReadClipboardText ?? readClipboardText;
    const text = await readText().catch(() => undefined);
    return text ? { kind: "text", text } : { kind: "none" };
  }, [props.onReadClipboardImage, props.onReadClipboardText, chat, appendLocal, t]);

  const handleOpenSession = useCallback(async (sessionId: string) => {
    if (!props.manager) return;
    if (sessionId === chat.sessionId) {
      setResumePanel(undefined);
      return;
    }
    try {
      const nextChat = await props.manager.openSession(sessionId);
      switchToChat(nextChat);
    } catch {
      setResumePanel(undefined);
      appendLocal({ kind: "notice", text: t("chat:resume.openFailed"), tone: "error" });
    }
  }, [props.manager, chat.sessionId, switchToChat, appendLocal, t]);

  const recordHistory = useCallback((text: string) => {
    historyStore.push(text);
    setHistoryEntries([...historyStore.entries]);
  }, [historyStore]);

  const handleSteer = useCallback((text: string) => {
    if (!chat.steer) return;
    const staged = pendingAttachments;
    if (staged.length > 0) setPendingAttachments([]);
    recordHistory(text);
    void chat.steer(text, staged.length ? staged : undefined);
  }, [chat, pendingAttachments, recordHistory]);

  const handleSubmit = useCallback((text: string) => {
    const local = parseLocalCommand(text);
    if (!local) {
      const staged = pendingAttachments;
      if (staged.length > 0) setPendingAttachments([]);
      if (text.trim()) recordHistory(text);
      void chat.send(text, undefined, staged.length ? staged : undefined);
      return;
    }
    switch (local.kind) {
      case "exit":
        props.onExit();
        return;
      case "help":
        appendLocal(buildHelpCard(`help-${nextLocalId.current}`, t));
        return;
      case "status":
        appendLocal(buildStatusCard(`status-${nextLocalId.current}`, t, chat, state, gitBranch));
        return;
      case "diff":
        void readGitDiffSnapshot(chat.workspaceRoot, local.full ? 200 : 50).then(
          snapshot => appendLocal(buildDiffCard(`diff-${nextLocalId.current}`, t, snapshot)),
          () => appendLocal({ kind: "notice", text: t("chat:diff.failed"), tone: "error" }),
        );
        return;
      case "init":
        recordHistory(text);
        void chat.send(buildInitPrompt());
        return;
      case "review":
        recordHistory(text);
        if (chat.skills?.some(skill => skill.userInvocable && skill.name.toLowerCase() === "review")) {
          void chat.send(text);
        } else {
          void chat.send(buildReviewPrompt(local.scope ? { scope: local.scope } : {}));
        }
        return;
      case "attachClear":
        setPendingAttachments([]);
        appendLocal({ kind: "notice", text: t("chat:attach.cleared"), tone: "muted" });
        return;
      case "attach": {
        if (!local.path) {
          appendLocal({ kind: "notice", text: t("chat:attach.usage"), tone: "warning" });
          return;
        }
        if (!chat.uploadFiles) {
          appendLocal({ kind: "notice", text: t("chat:attach.unavailable"), tone: "warning" });
          return;
        }
        const resolvedPath = expandUserPath(chat.workspaceRoot, local.path);
        void chat.uploadFiles([resolvedPath]).then(
          uploaded => {
            if (uploaded.length) {
              setPendingAttachments(prev => [...prev, ...uploaded]);
              appendLocal({
                kind: "notice",
                text: t("chat:attach.added", { name: uploaded.map(item => item.name).join(", ") }),
                tone: "success",
              });
            }
          },
          () => appendLocal({ kind: "notice", text: t("chat:attach.failed", { path: local.path }), tone: "error" }),
        );
        return;
      }
      case "model": {
        if (!local.modelId) {
          setResumePanel(undefined);
          setRewindPanelOpen(false);
          setModelPanelTab("models");
          return;
        }
        const slashIdx = local.modelId.indexOf("/");
        if (slashIdx > 0 && props.manager?.getProviderCatalog) {
          const maybeProvider = local.modelId.slice(0, slashIdx);
          const restModel = local.modelId.slice(slashIdx + 1).trim();
          void props.manager.getProviderCatalog().then(
            catalog => {
              if (restModel && (maybeProvider === "default" || catalog.providers.some(item => item.id === maybeProvider))) {
                switchModel(restModel, maybeProvider === "default" ? "" : maybeProvider);
              } else {
                switchModel(local.modelId);
              }
            },
            () => switchModel(local.modelId),
          );
          return;
        }
        switchModel(local.modelId);
        return;
      }
      case "providers":
        setResumePanel(undefined);
        setRewindPanelOpen(false);
        setModelPanelTab("providers");
        return;
      case "plan": {
        const nextMode: InteractionMode = local.mode ?? ((state.interactionMode ?? "default") === "plan" ? "default" : "plan");
        applyInteractionMode(nextMode);
        return;
      }
      case "effort": {
        if (!local.effort) {
          setResumePanel(undefined);
          setRewindPanelOpen(false);
          setModelPanelTab("models");
          return;
        }
        if (!(REASONING_EFFORTS as readonly string[]).includes(local.effort)) {
          appendLocal({ kind: "notice", text: t("chat:effort.usage"), tone: "warning" });
          return;
        }
        applyReasoningEffort(local.effort as ReasoningEffort);
        return;
      }
      case "fork":
        handleForkSession();
        return;
      case "rewind":
        setResumePanel(undefined);
        setModelPanelTab(undefined);
        setRewindCheckpointsState(undefined);
        setRewindPanelOpen(true);
        return;
      case "memoryToggle": {
        if (!props.manager?.updateMemorySettings) {
          appendLocal({ kind: "notice", text: t("chat:memory.unavailable"), tone: "warning" });
          return;
        }
        void props.manager.updateMemorySettings({ enabled: local.enabled }).then(
          updated => appendLocal({
            kind: "notice",
            text: updated.enabled ? t("chat:memory.enabled") : t("chat:memory.disabled"),
            tone: "success",
          }),
          () => appendLocal({ kind: "notice", text: t("chat:memory.failed"), tone: "error" }),
        );
        return;
      }
      case "copy": {
        const latest = [...state.messages].reverse().find(message => message.role === "assistant" && message.text.trim());
        if (!latest) {
          appendLocal({ kind: "notice", text: t("chat:copy.empty"), tone: "warning" });
          return;
        }
        const copyFn = props.onCopyText ?? copyToClipboard;
        void copyFn(latest.text).then(ok => {
          appendLocal(ok
            ? { kind: "notice", text: t("chat:copy.success", { count: latest.text.length }), tone: "success" }
            : { kind: "notice", text: t("chat:copy.failed"), tone: "error" });
        });
        return;
      }
      case "export": {
        if (state.messages.length === 0) {
          appendLocal({ kind: "notice", text: t("chat:export.empty"), tone: "warning" });
          return;
        }
        const parsedArgs = parseExportCommandArgs(local.arg);
        if (!parsedArgs.ok) {
          appendLocal({
            kind: "notice",
            text: parsedArgs.reason === "unknownFlag"
              ? t("chat:export.unknownFlag", { flag: parsedArgs.flag })
              : t("chat:export.tooManyPaths"),
            tone: "error",
          });
          return;
        }
        if (!props.onExportSession) {
          appendLocal({ kind: "notice", text: t("chat:export.empty"), tone: "warning" });
          return;
        }
        const exported = props.onExportSession(chat, state, parsedArgs.value);
        const sizeKb = Math.max(1, Math.round(exported.stats.bytes / 1024));
        if (parsedArgs.value.path) {
          const targetPath = parsedArgs.value.path;
          void writeSessionExportFile(chat.workspaceRoot, targetPath, exported.content).then(
            written => {
              appendLocal({
                kind: "notice",
                text: exported.stats.redactedCount > 0
                  ? t("chat:export.savedRedacted", {
                      path: written.displayPath,
                      sizeKb,
                      count: exported.stats.redactedCount,
                    })
                  : t("chat:export.saved", { path: written.displayPath, sizeKb }),
                tone: "success",
              });
            },
            error => {
              appendLocal({
                kind: "notice",
                text: t("chat:export.writeFailed", {
                  path: targetPath,
                  detail: error instanceof Error ? error.message : String(error),
                }),
                tone: "error",
              });
            },
          );
          return;
        }
        const copyFn = props.onCopyText ?? copyToClipboard;
        void copyFn(exported.content).then(ok => {
          appendLocal(ok
            ? {
                kind: "notice",
                text: exported.stats.redactedCount > 0
                  ? t("chat:export.copiedRedacted", {
                      sizeKb,
                      count: exported.stats.redactedCount,
                      filename: exported.filename,
                    })
                  : t("chat:export.copied", { sizeKb, filename: exported.filename }),
                tone: "success",
              }
            : { kind: "notice", text: t("chat:copy.failed"), tone: "error" });
        });
        return;
      }
      case "shell": {
        recordHistory(text);
        const entryId = appendLocal(buildShellRunningCard("pending", t, local.command));
        void runLocalShellCommand(local.command, chat.workspaceRoot).then(
          result => replaceLocal(entryId, buildShellCard(entryId, t, result)),
          () => replaceLocal(entryId, { id: entryId, kind: "notice", text: t("chat:shell.failed"), tone: "error" }),
        );
        return;
      }
      case "new":
        if (!props.manager) {
          appendLocal({ kind: "notice", text: t("chat:session.unavailable"), tone: "warning" });
          return;
        }
        void props.manager.createSession().then(
          nextChat => switchToChat(nextChat, t("chat:session.startedNew")),
          () => appendLocal({ kind: "notice", text: t("chat:session.createFailed"), tone: "error" }),
        );
        return;
      case "resume":
        if (!props.manager) {
          appendLocal({ kind: "notice", text: t("chat:session.unavailable"), tone: "warning" });
          return;
        }
        setModelPanelTab(undefined);
        setRewindPanelOpen(false);
        setResumePanel({ query: local.query, all: local.all });
        return;
      case "rename": {
        if (!local.title) {
          appendLocal({ kind: "notice", text: t("chat:rename.usage"), tone: "warning" });
          return;
        }
        if (!chat.setTitle) {
          appendLocal({ kind: "notice", text: t("chat:rename.unavailable"), tone: "warning" });
          return;
        }
        void chat.setTitle(local.title).then(
          () => appendLocal({ kind: "notice", text: t("chat:rename.success", { title: local.title }), tone: "success" }),
          () => appendLocal({ kind: "notice", text: t("chat:rename.failed"), tone: "error" }),
        );
        return;
      }
    }
  }, [chat, state, gitBranch, pendingAttachments, props, appendLocal, replaceLocal, switchToChat, switchModel, applyInteractionMode, applyReasoningEffort, handleForkSession, recordHistory, t]);

  const queueHint = [
    chat.cancelQueued ? t("chat:composer.queuePopHint") : undefined,
    state.canSteer && chat.steerQueued ? t("chat:composer.queueSteerHint") : undefined,
  ].filter(Boolean).join(" · ");

  return (
    <box flexDirection="column" width="100%" height="100%" paddingX={1} paddingTop={1}
      backgroundColor={colors.background} overflow="hidden">
      <Conversation messages={state.messages} localEntries={localEntries} compactTools={compactTools} scrollRef={scrollRef} />
      <box id="composer-dock" flexDirection="column" width="100%" flexShrink={0} paddingTop={1}>
        {resumePanel && props.manager && (
          <ResumePanel
            manager={props.manager}
            currentSessionId={chat.sessionId}
            initialQuery={resumePanel.query}
            initialAll={resumePanel.all}
            onSelect={id => { void handleOpenSession(id); }}
            onClose={() => setResumePanel(undefined)}
          />
        )}
        {modelPanelTab && (
          <ModelPanel
            key={modelPanelTab}
            currentModelId={chat.modelId}
            currentProviderId={state.providerId}
            initialTab={modelPanelTab}
            manager={props.manager}
            recentModels={effectiveRecentModels}
            presetModels={props.presetModels}
            reasoningEffort={state.reasoningEffort}
            busy={state.busy}
            saving={modelSaving}
            onSelect={switchModel}
            onEffortChange={chat.setReasoningEffort ? effort => applyReasoningEffort(effort, true) : undefined}
            onNotify={(text, tone) => showToast(text, tone ?? "muted")}
            onReadClipboardText={props.onReadClipboardText ?? readClipboardText}
            onClose={() => setModelPanelTab(undefined)}
          />
        )}
        {rewindPanelOpen && (
          <RewindPanel
            messages={state.messages}
            checkpoints={rewindCheckpoints}
            busy={state.busy}
            working={rewindWorking}
            onRewind={handleRewindSession}
            onFork={props.manager?.forkSession ? handleForkSession : undefined}
            onClose={() => setRewindPanelOpen(false)}
          />
        )}
        {state.approval && (
          <ApprovalPanel
            request={state.approval}
            maxHeight={Math.max(4, Math.min(11, dimensions.height - 12))}
            onDecide={handleApprovalDecide}
          />
        )}
        {state.error && <text fg={colors.error} flexShrink={0} maxHeight={2} paddingX={1}>{presentNotice(t, state.notice, state.error)}</text>}
        {toast && !state.error && (
          <text id="dock-toast" fg={toastColor(toast.tone)} flexShrink={0} height={1} paddingX={1} truncate wrapMode="none">
            • {toast.text}
          </text>
        )}
        <ComposerStatus state={state} />
        <PlanStrip plan={state.plan} />
        <WakeupStrip backgroundTasks={state.backgroundTasks} loops={state.loops} awaitingWakeup={state.awaitingWakeup} />
        {queuedRequests.length > 0 && <box flexDirection="column" flexShrink={0} paddingX={1}>
          <text fg={colors.muted} height={1} truncate wrapMode="none">
            {t("chat:composer.queueCount", { count: queuedRequests.length })}{queueHint && dimensions.width >= 60 ? ` · ${queueHint}` : ""}
          </text>
          {queuedRequests.slice(0, 3).map((request, index) => <text key={request.requestId} fg={colors.muted} maxHeight={1}>
            {index + 1}. {request.input.replace(/\s+/g, " ")}
          </text>)}
        </box>}
        {pendingAttachments.length > 0 && (
          <text id="pending-attachments" fg={colors.accent} flexShrink={0} height={1} paddingX={1} truncate wrapMode="none">
            {t("chat:attach.staged", {
              items: pendingAttachments.map(item => `${item.name} (${formatAttachmentSize(item.size)})`).join(", "),
            })}
          </text>
        )}
        <Composer
          skills={chat.skills}
          workspaceRoot={chat.workspaceRoot}
          history={historyEntries}
          externalDraft={externalDraft}
          hasAttachments={pendingAttachments.length > 0}
          busy={state.busy} canSend={state.canSend} canQueue={state.canQueue} canSteer={state.canSteer && Boolean(chat.steer)}
          focused={!state.approval && !state.closing && !resumePanel && !modelPanelTab && !rewindPanelOpen}
          permissionMode={state.permissionMode}
          interactionMode={state.interactionMode}
          settingsSaving={state.settingsSaving}
          onPermissionChange={mode => chat.setPermissionMode(mode)}
          onTogglePlanMode={chat.setInteractionMode ? handleTogglePlanMode : undefined}
          onPasteClipboard={handlePasteClipboard}
          onDraftEmptyChange={handleDraftEmptyChange}
          onCommandOpenChange={setCommandOpen}
          onSubmit={handleSubmit}
          onSteer={handleSteer}
          onOpenEditor={handleOpenEditor}
        />
        <StatusBar
          modelId={chat.modelId}
          providerId={state.providerId}
          workspaceRoot={chat.workspaceRoot}
          sessionTitle={state.sessionTitle}
          contextUsage={state.contextUsage}
          sessionUsage={state.sessionUsage}
          gitBranch={gitBranch}
          worktreeBranch={chat.worktree && !chat.worktree.cleanedUpAt ? chat.worktree.branch : undefined}
          permissionMode={state.permissionMode}
          interactionMode={state.interactionMode}
          reasoningEffort={state.reasoningEffort}
        />
      </box>
    </box>
  );
}
