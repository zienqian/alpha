import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeftRight,
  ChevronRight,
  CirclePause,
  Maximize2,
  Minimize2,
  Sparkles,
  X,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Switch } from "@/components/ui/switch";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { useTranslation } from "@/i18n/react";
import type {
  ChannelAgentRecord,
  ChannelSummaryView,
  ChannelTaskPriority,
  ChannelTaskStatus,
} from "../api";
import { isParkedStatus, isTerminalStatus } from "./task-config";
import { AgentAvatar } from "./task-icons";
import { AssigneePicker, ChannelPicker, PriorityPicker, StatusPicker } from "./task-pickers";
import { TaskDescriptionEditor, type TaskDescriptionEditorRef } from "./task-description-editor";

export interface CreateTaskPayload {
  readonly channelId: string;
  readonly title: string;
  readonly description?: string;
  readonly status: ChannelTaskStatus;
  readonly priority: ChannelTaskPriority;
  readonly assigneeAgentId?: string;
  readonly noStart?: boolean;
}

type CreateMode = "manual" | "agent";

interface PersistedDraft {
  readonly activeMode: CreateMode;
  readonly expanded: boolean;
  readonly lastAssigneeId: string | null;
  readonly agentUseCounts: Record<string, number>;
  readonly shared: {
    readonly priority: ChannelTaskPriority;
    readonly channelId: string;
  };
  readonly manual: {
    readonly title: string;
    readonly description: string;
    readonly status: ChannelTaskStatus;
    readonly assigneeAgentId: string | null;
  };
  readonly agent: {
    readonly prompt: string;
    readonly agentId: string | null;
  };
}

const DRAFT_STORAGE_KEY = "alphacode:tasks:create-draft:v1";

function emptyDraft(defaultChannelId = "general"): PersistedDraft {
  return {
    activeMode: "manual",
    expanded: false,
    lastAssigneeId: null,
    agentUseCounts: {},
    shared: {
      priority: "none",
      channelId: defaultChannelId,
    },
    manual: {
      title: "",
      description: "",
      status: "todo",
      assigneeAgentId: null,
    },
    agent: {
      prompt: "",
      agentId: null,
    },
  };
}

function loadDraft(defaultChannelId: string): PersistedDraft {
  try {
    const raw = window.localStorage.getItem(DRAFT_STORAGE_KEY);
    if (!raw) return emptyDraft(defaultChannelId);
    const parsed = JSON.parse(raw) as Partial<PersistedDraft>;
    const base = emptyDraft(defaultChannelId);
    return {
      activeMode: parsed.activeMode === "agent" ? "agent" : "manual",
      expanded: parsed.expanded === true,
      lastAssigneeId: typeof parsed.lastAssigneeId === "string" ? parsed.lastAssigneeId : null,
      agentUseCounts:
        parsed.agentUseCounts && typeof parsed.agentUseCounts === "object"
          ? parsed.agentUseCounts
          : {},
      shared: { ...base.shared, ...(parsed.shared ?? {}) },
      manual: { ...base.manual, ...(parsed.manual ?? {}) },
      agent: { ...base.agent, ...(parsed.agent ?? {}) },
    };
  } catch {
    return emptyDraft(defaultChannelId);
  }
}

function saveDraft(draft: PersistedDraft): void {
  try {
    window.localStorage.setItem(DRAFT_STORAGE_KEY, JSON.stringify(draft));
  } catch {
    // ignore storage errors
  }
}

/** Derive a concise task title from a natural-language prompt in Agent mode. */
function deriveTitleFromPrompt(prompt: string, fallbackTitle: string): { title: string; description?: string } {
  const cleaned = prompt.trim();
  const lines = cleaned.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const firstLine = (lines[0] ?? cleaned).replace(/^[#*\-\s]+/, "").trim();
  const sentenceEnd = firstLine.search(/[。！？.!?\n]/);
  let title = sentenceEnd > 4 && sentenceEnd <= 72 ? firstLine.slice(0, sentenceEnd) : firstLine;
  if (title.length > 72) title = `${title.slice(0, 72).trimEnd()}…`;
  const description = lines.length > 1 || cleaned.length > title.length ? cleaned : undefined;
  return { title: title || fallbackTitle, description };
}

function CreateRunHint({
  agent,
  status,
  onSwitchToTodo,
}: {
  readonly agent?: ChannelAgentRecord;
  readonly status: ChannelTaskStatus;
  readonly onSwitchToTodo: () => void;
}) {
  const { t } = useTranslation();
  const visible = Boolean(agent);
  const parked = isParkedStatus(status);
  const terminal = isTerminalStatus(status);

  return (
    <div
      className={cn(
        "grid shrink-0 transition-[grid-template-rows,opacity] duration-200 ease-out",
        visible ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0",
      )}
      aria-hidden={!visible}
    >
      <div className="overflow-hidden">
        {agent && (
          <div
            aria-live="polite"
            className={cn(
              parked
                ? "mx-4 mb-1.5 flex items-center justify-between gap-2 rounded-md border border-status-warning-border bg-status-warning-bg px-2.5 py-1.5 text-xs text-foreground"
                : "flex items-center gap-1.5 px-5 pt-0.5 pb-1 text-[11px] text-muted-foreground",
            )}
          >
            <div className="flex min-w-0 items-center gap-1.5">
              {parked ? (
                <CirclePause className="size-3.5 shrink-0 text-status-warning" aria-hidden="true" />
              ) : (
                <AgentAvatar agent={agent} size="xs" showPresence={false} />
              )}
              <span className="truncate">
                {parked
                  ? t("channels:tasks.createDialog.hintParked", { handle: agent.handle })
                  : terminal
                    ? t("channels:tasks.createDialog.hintTerminal", { handle: agent.handle })
                    : t("channels:tasks.createDialog.hintAutoWake", { handle: agent.handle })}
              </span>
            </div>
            {parked && (
              <button
                type="button"
                onClick={onSwitchToTodo}
                className="shrink-0 cursor-pointer rounded px-1.5 py-0.5 text-xs font-medium text-foreground underline-offset-2 hover:bg-background/60 hover:underline"
              >
                {t("channels:tasks.createDialog.moveToTodo")}
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function hydrateDraftForOpen(
  prev: PersistedDraft,
  defaultChannelId: string,
  channels: readonly ChannelSummaryView[],
  agents: readonly ChannelAgentRecord[],
  initialStatus?: ChannelTaskStatus,
): PersistedDraft {
  const validChannel = channels.some(c => c.id === prev.shared.channelId)
    ? prev.shared.channelId
    : defaultChannelId;
  const validManualAssignee =
    prev.manual.assigneeAgentId && agents.some(a => a.id === prev.manual.assigneeAgentId)
      ? prev.manual.assigneeAgentId
      : !prev.manual.title && !prev.manual.description && prev.lastAssigneeId && agents.some(a => a.id === prev.lastAssigneeId)
        ? prev.lastAssigneeId
        : null;
  const validAgentId =
    prev.agent.agentId && agents.some(a => a.id === prev.agent.agentId)
      ? prev.agent.agentId
      : prev.lastAssigneeId && agents.some(a => a.id === prev.lastAssigneeId)
        ? prev.lastAssigneeId
        : agents[0]?.id ?? null;

  return {
    ...prev,
    shared: { ...prev.shared, channelId: validChannel },
    manual: {
      ...prev.manual,
      ...(initialStatus ? { status: initialStatus } : {}),
      assigneeAgentId: validManualAssignee,
    },
    agent: {
      ...prev.agent,
      agentId: validAgentId,
    },
  };
}

function CreateTaskDialogBody({
  initialStatus,
  channels,
  agents,
  keepOpen,
  onKeepOpenChange,
  onOpenChange,
  onSubmit,
}: {
  readonly initialStatus?: ChannelTaskStatus;
  readonly channels: readonly ChannelSummaryView[];
  readonly agents: readonly ChannelAgentRecord[];
  readonly keepOpen: boolean;
  readonly onKeepOpenChange: (keepOpen: boolean) => void;
  readonly onOpenChange: (open: boolean) => void;
  readonly onSubmit: (payload: CreateTaskPayload) => Promise<void>;
}) {
  const { t } = useTranslation();
  const defaultChannelId = useMemo(
    () => channels.find(c => c.id === "general")?.id ?? channels[0]?.id ?? "all",
    [channels],
  );

  const [draft, setDraftState] = useState<PersistedDraft>(() =>
    hydrateDraftForOpen(loadDraft(defaultChannelId), defaultChannelId, channels, agents, initialStatus),
  );
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [editorResetKey, setEditorResetKey] = useState(0);

  const titleRef = useRef<HTMLInputElement>(null);
  const descEditorRef = useRef<TaskDescriptionEditorRef>(null);
  const agentPromptRef = useRef<HTMLTextAreaElement>(null);
  const initialModeRef = useRef<CreateMode>(draft.activeMode);

  const setDraft = useCallback((updater: (prev: PersistedDraft) => PersistedDraft) => {
    setDraftState(prev => {
      const next = updater(prev);
      if (next !== prev) saveDraft(next);
      return next;
    });
  }, []);

  // Persist hydrated draft cleanly to localStorage
  useEffect(() => {
    saveDraft(draft);
  }, [draft]);

  // Focus active mode input after dialog opens
  useEffect(() => {
    const timer = window.setTimeout(() => {
      if (initialModeRef.current === "agent") {
        agentPromptRef.current?.focus();
      } else {
        titleRef.current?.focus();
      }
    }, 25);
    return () => window.clearTimeout(timer);
  }, []);

  // Top 3 frequent agents for Agent Mode Alt+1..3 quick-switch chips
  const frequentAgents = useMemo(() => {
    return [...agents]
      .sort((a, b) => (draft.agentUseCounts[b.id] ?? 0) - (draft.agentUseCounts[a.id] ?? 0))
      .slice(0, 3);
  }, [agents, draft.agentUseCounts]);

  // Capture-phase Alt+1..3 shortcut in Agent mode (prevents macOS Option+1 inserting "¡")
  useEffect(() => {
    if (draft.activeMode !== "agent" || frequentAgents.length === 0) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (!e.altKey || e.metaKey || e.ctrlKey || e.shiftKey) return;
      const idx = e.key === "1" ? 0 : e.key === "2" ? 1 : e.key === "3" ? 2 : -1;
      if (idx === -1) return;
      const target = frequentAgents[idx];
      if (!target) return;
      e.preventDefault();
      e.stopPropagation();
      setDraft(prev => ({ ...prev, agent: { ...prev.agent, agentId: target.id } }));
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [draft.activeMode, frequentAgents, setDraft]);

  const switchMode = useCallback((next: CreateMode) => {
    setError(null);
    setDraft(prev => {
      if (prev.activeMode === next) return prev;
      if (next === "agent") {
        // Carry manual text into agent prompt only if agent prompt is empty
        const carriedPrompt = prev.agent.prompt.trim()
          ? prev.agent.prompt
          : [prev.manual.title, prev.manual.description].filter(Boolean).join("\n\n");
        return {
          ...prev,
          activeMode: "agent",
          agent: {
            prompt: carriedPrompt,
            agentId: prev.agent.agentId ?? prev.manual.assigneeAgentId ?? agents[0]?.id ?? null,
          },
        };
      }
      // Switching to manual: seed manual fields only if empty
      const seed = !prev.manual.title && !prev.manual.description && prev.agent.prompt.trim()
        ? deriveTitleFromPrompt(prev.agent.prompt, t("channels:tasks.createDialog.defaultDerivedTitle"))
        : null;
      return {
        ...prev,
        activeMode: "manual",
        manual: {
          ...prev.manual,
          ...(seed ? { title: seed.title, description: seed.description ?? "" } : {}),
          assigneeAgentId: prev.manual.assigneeAgentId ?? prev.agent.agentId,
        },
      };
    });
    window.setTimeout(() => {
      if (next === "agent") agentPromptRef.current?.focus();
      else titleRef.current?.focus();
    }, 25);
  }, [agents, setDraft, t]);

  const manualAssignee = useMemo(
    () => (draft.manual.assigneeAgentId ? agents.find(a => a.id === draft.manual.assigneeAgentId) : undefined),
    [agents, draft.manual.assigneeAgentId],
  );
  const agentCreator = useMemo(
    () => (draft.agent.agentId ? agents.find(a => a.id === draft.agent.agentId) : undefined),
    [agents, draft.agent.agentId],
  );

  const isManual = draft.activeMode === "manual";
  const hasManualTitle = draft.manual.title.trim().length > 0;
  const hasAgentPrompt = draft.agent.prompt.trim().length > 0;
  const isReady = isManual ? hasManualTitle : hasAgentPrompt && Boolean(agentCreator);

  const handleSubmit = useCallback(async () => {
    if (submitting) return;
    if (isManual) {
      if (!draft.manual.title.trim()) {
        titleRef.current?.focus();
        return;
      }
    } else if (!draft.agent.prompt.trim()) {
      agentPromptRef.current?.focus();
      return;
    }

    setSubmitting(true);
    setError(null);
    try {
      let payload: CreateTaskPayload;
      let usedAgentId: string | null = null;
      if (isManual) {
        usedAgentId = draft.manual.assigneeAgentId;
        payload = {
          channelId: draft.shared.channelId || defaultChannelId,
          title: draft.manual.title.trim(),
          ...(draft.manual.description.trim() ? { description: draft.manual.description.trim() } : {}),
          status: draft.manual.status,
          priority: draft.shared.priority,
          ...(draft.manual.assigneeAgentId ? { assigneeAgentId: draft.manual.assigneeAgentId } : {}),
        };
      } else {
        const derived = deriveTitleFromPrompt(draft.agent.prompt, t("channels:tasks.createDialog.defaultDerivedTitle"));
        usedAgentId = draft.agent.agentId;
        payload = {
          channelId: draft.shared.channelId || defaultChannelId,
          title: derived.title,
          ...(derived.description ? { description: derived.description } : {}),
          status: "todo",
          priority: draft.shared.priority,
          ...(draft.agent.agentId ? { assigneeAgentId: draft.agent.agentId } : {}),
        };
      }

      await onSubmit(payload);

      // Reset draft cleanly while preserving lastAssigneeId and agent frequency ranking
      setDraft(prev => {
        const nextCounts = { ...prev.agentUseCounts };
        if (usedAgentId) nextCounts[usedAgentId] = (nextCounts[usedAgentId] ?? 0) + 1;
        return {
          ...prev,
          lastAssigneeId: usedAgentId ?? prev.lastAssigneeId,
          agentUseCounts: nextCounts,
          shared: {
            priority: keepOpen ? prev.shared.priority : "none",
            channelId: prev.shared.channelId,
          },
          manual: {
            title: "",
            description: "",
            status: keepOpen ? prev.manual.status : "todo",
            assigneeAgentId: usedAgentId ?? prev.lastAssigneeId,
          },
          agent: {
            prompt: "",
            agentId: usedAgentId ?? prev.agent.agentId,
          },
        };
      });
      setEditorResetKey(k => k + 1);

      if (keepOpen) {
        window.setTimeout(() => {
          if (isManual) titleRef.current?.focus();
          else agentPromptRef.current?.focus();
        }, 25);
      } else {
        onOpenChange(false);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : t("channels:tasks.createDialog.createFailed"));
    } finally {
      setSubmitting(false);
    }
  }, [submitting, isManual, draft, defaultChannelId, onSubmit, keepOpen, onOpenChange, setDraft, t]);

  function handleDialogKeyDown(e: React.KeyboardEvent) {
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
      e.preventDefault();
      void handleSubmit();
    }
  }

  const submitButton = (
    <Button
      size="sm"
      disabled={submitting}
      aria-disabled={!isReady || undefined}
      onClick={() => void handleSubmit()}
      className={cn(
        "h-7 gap-1.5 px-3 text-xs",
        !isReady && "cursor-not-allowed opacity-50 active:scale-100",
      )}
    >
      <span>
        {submitting
          ? t("channels:dialogs.creating")
          : isManual
            ? t("channels:tasks.createDialog.submitManual")
            : t("channels:tasks.createDialog.submitAgent")}
      </span>
      <kbd aria-hidden="true" className="hidden rounded bg-primary-foreground/15 px-1 py-px font-mono text-[10px] sm:inline">
        {t("channels:tasks.createDialog.submitShortcut")}
      </kbd>
    </Button>
  );

  return (
    <DialogContent
      showCloseButton={false}
      onKeyDown={handleDialogKeyDown}
      className={cn(
        "flex flex-col gap-0 overflow-hidden border border-border/80 bg-card p-0 text-card-foreground",
        "transition-[width,max-width,height] duration-200 ease-out",
        draft.expanded
          ? "h-[82vh] sm:max-w-4xl"
          : isManual
            ? "h-[410px] sm:max-w-2xl"
            : "h-[330px] sm:max-w-xl",
      )}
    >
      <DialogTitle className="sr-only">
        {isManual ? t("channels:tasks.createDialog.srTitleManual") : t("channels:tasks.createDialog.srTitleAgent")}
      </DialogTitle>
      <DialogDescription className="sr-only">
        {t("channels:tasks.createDialog.srDescription")}
      </DialogDescription>

      {/* Top Breadcrumb Bar */}
      <div className="flex shrink-0 items-center justify-between px-5 pt-3.5 pb-2">
        <div className="flex items-center gap-1.5 text-xs">
          <span className="text-muted-foreground">{t("channels:tasks.pageTitle")}</span>
          <ChevronRight className="size-3 text-muted-foreground/60" aria-hidden="true" />
          <span className="inline-flex items-center gap-1 font-medium text-foreground">
            {!isManual && <Sparkles className="size-3 text-amber-500" aria-hidden="true" />}
            <span>
              {isManual ? t("channels:tasks.newTask") : t("channels:tasks.createDialog.breadcrumbAgent")}
            </span>
          </span>
        </div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => setDraft(prev => ({ ...prev, expanded: !prev.expanded }))}
            aria-label={draft.expanded ? t("channels:tasks.createDialog.restoreSize") : t("channels:tasks.createDialog.expandSize")}
            title={draft.expanded ? t("channels:tasks.createDialog.restoreSize") : t("channels:tasks.createDialog.expandSize")}
            className="inline-flex size-7 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            {draft.expanded ? <Minimize2 className="size-3.5" /> : <Maximize2 className="size-3.5" />}
          </button>
          <button
            type="button"
            onClick={() => onOpenChange(false)}
            aria-label={t("channels:tasks.createDialog.closeDialogAria")}
            title={t("channels:tasks.createDialog.closeTitle")}
            className="inline-flex size-7 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            <X className="size-4" />
          </button>
        </div>
      </div>

      {/* Mode Body (swapped cleanly inside the single DialogContent shell) */}
      {isManual ? (
        <>
          <div className="shrink-0 px-5 pb-1.5">
            <input
              ref={titleRef}
              value={draft.manual.title}
              onChange={e =>
                setDraft(prev => ({
                  ...prev,
                  manual: { ...prev.manual, title: e.target.value },
                }))
              }
              onKeyDown={e => {
                if (e.key === "Enter" && !e.metaKey && !e.ctrlKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  descEditorRef.current?.focus();
                }
              }}
              placeholder={t("channels:tasks.createDialog.titlePlaceholder")}
              aria-label={t("channels:tasks.createDialog.titlePlaceholder")}
              maxLength={200}
              className="w-full bg-transparent text-base font-semibold tracking-[-0.01em] text-foreground outline-none placeholder:text-muted-foreground/55"
            />
          </div>

          <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-5 py-1">
            <TaskDescriptionEditor
              key={`create-desc-${editorResetKey}`}
              ref={descEditorRef}
              value={draft.manual.description}
              placeholder={t("channels:tasks.editor.placeholder")}
              ariaLabel={t("channels:tasks.editor.ariaLabel")}
              minHeightClass="min-h-[110px]"
              onChange={md =>
                setDraft(prev => ({
                  ...prev,
                  manual: { ...prev.manual, description: md },
                }))
              }
              onSubmitShortcut={() => void handleSubmit()}
            />
          </div>

          {/* Pre-trigger Run Hint (Multica CreateRunHint) */}
          <CreateRunHint
            agent={manualAssignee}
            status={draft.manual.status}
            onSwitchToTodo={() =>
              setDraft(prev => ({ ...prev, manual: { ...prev.manual, status: "todo" } }))
            }
          />

          {/* Property Pill Toolbar */}
          <div className="flex shrink-0 flex-wrap items-center gap-1.5 px-4 py-2.5">
            <StatusPicker
              value={draft.manual.status}
              onChange={status =>
                setDraft(prev => ({ ...prev, manual: { ...prev.manual, status } }))
              }
            />
            <PriorityPicker
              value={draft.shared.priority}
              onChange={priority =>
                setDraft(prev => ({ ...prev, shared: { ...prev.shared, priority } }))
              }
            />
            <AssigneePicker
              value={draft.manual.assigneeAgentId}
              agents={agents}
              onChange={assigneeAgentId =>
                setDraft(prev => ({ ...prev, manual: { ...prev.manual, assigneeAgentId } }))
              }
              clearable
            />
            {channels.length > 0 && (
              <ChannelPicker
                value={draft.shared.channelId}
                channels={channels}
                onChange={channelId =>
                  setDraft(prev => ({ ...prev, shared: { ...prev.shared, channelId } }))
                }
              />
            )}
          </div>
        </>
      ) : (
        <>
          {/* Quick-Create Agent Mode */}
          <div className="flex min-h-0 flex-1 flex-col px-5 py-1">
            <textarea
              ref={agentPromptRef}
              value={draft.agent.prompt}
              onChange={e =>
                setDraft(prev => ({
                  ...prev,
                  agent: { ...prev.agent, prompt: e.target.value },
                }))
              }
              placeholder={t("channels:tasks.createDialog.agentPromptPlaceholder")}
              aria-label={t("channels:tasks.createDialog.agentPromptAria")}
              maxLength={10000}
              className="min-h-0 w-full flex-1 resize-none bg-transparent text-sm leading-relaxed text-foreground outline-none placeholder:text-muted-foreground/55"
            />
          </div>

          {/* Frequent Agent Quick Chips (Alt+1..3) + Shared Pills */}
          <div className="flex shrink-0 flex-wrap items-center gap-1.5 px-4 py-2.5">
            <AssigneePicker
              value={draft.agent.agentId}
              agents={agents}
              onChange={agentId =>
                setDraft(prev => ({ ...prev, agent: { ...prev.agent, agentId } }))
              }
            />
            {frequentAgents.map((ag, idx) => {
              const active = draft.agent.agentId === ag.id;
              return (
                <button
                  key={ag.id}
                  type="button"
                  onClick={() => setDraft(prev => ({ ...prev, agent: { ...prev.agent, agentId: ag.id } }))}
                  className={cn(
                    "inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md border px-2 text-xs transition-colors",
                    active
                      ? "border-foreground/25 bg-accent text-foreground"
                      : "border-border/70 bg-background text-muted-foreground hover:bg-accent/60 hover:text-foreground",
                  )}
                >
                  <AgentAvatar agent={ag} size="xs" showPresence={false} />
                  <span className="font-mono">@{ag.handle}</span>
                  <kbd aria-hidden="true" className="hidden rounded bg-muted px-1 font-mono text-[9.5px] text-muted-foreground sm:inline">
                    {`Alt+${idx + 1}`}
                  </kbd>
                </button>
              );
            })}
            <PriorityPicker
              value={draft.shared.priority}
              onChange={priority =>
                setDraft(prev => ({ ...prev, shared: { ...prev.shared, priority } }))
              }
            />
            {channels.length > 0 && (
              <ChannelPicker
                value={draft.shared.channelId}
                channels={channels}
                onChange={channelId =>
                  setDraft(prev => ({ ...prev, shared: { ...prev.shared, channelId } }))
                }
              />
            )}
          </div>
        </>
      )}

      {error && (
        <p role="alert" className="shrink-0 px-5 pb-2 text-xs text-status-danger">
          {error}
        </p>
      )}

      {/* Footer */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-border px-4 py-3">
        {agents.length > 0 ? (
          <button
            type="button"
            onClick={() => switchMode(isManual ? "agent" : "manual")}
            className="group inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md bg-muted/65 px-2 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            <ArrowLeftRight
              className="size-3.5 transition-transform duration-300 group-hover:rotate-180"
              aria-hidden="true"
            />
            <span>
              {isManual
                ? t("channels:tasks.createDialog.switchToAgent")
                : t("channels:tasks.createDialog.switchToManual")}
            </span>
          </button>
        ) : (
          <span />
        )}

        <div className="ml-auto flex items-center gap-3">
          <label className="flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground select-none">
            <Switch size="sm" checked={keepOpen} onCheckedChange={onKeepOpenChange} />
            <span>{t("channels:tasks.createDialog.keepOpen")}</span>
          </label>
          {!isReady ? (
            <TooltipProvider>
              <Tooltip>
                <TooltipTrigger asChild>{submitButton}</TooltipTrigger>
                <TooltipContent side="top">
                  {isManual
                    ? t("channels:tasks.createDialog.tooltipTitleRequired")
                    : t("channels:tasks.createDialog.tooltipAgentRequired")}
                </TooltipContent>
              </Tooltip>
            </TooltipProvider>
          ) : (
            submitButton
          )}
        </div>
      </div>
    </DialogContent>
  );
}

export function CreateTaskDialog({
  open,
  initialStatus,
  channels,
  agents,
  onOpenChange,
  onSubmit,
}: {
  readonly open: boolean;
  readonly initialStatus?: ChannelTaskStatus;
  readonly channels: readonly ChannelSummaryView[];
  readonly agents: readonly ChannelAgentRecord[];
  readonly onOpenChange: (open: boolean) => void;
  readonly onSubmit: (payload: CreateTaskPayload) => Promise<void>;
}) {
  const [keepOpen, setKeepOpen] = useState(false);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {open && (
        <CreateTaskDialogBody
          key={initialStatus ?? "__default__"}
          initialStatus={initialStatus}
          channels={channels}
          agents={agents}
          keepOpen={keepOpen}
          onKeepOpenChange={setKeepOpen}
          onOpenChange={onOpenChange}
          onSubmit={onSubmit}
        />
      )}
    </Dialog>
  );
}
