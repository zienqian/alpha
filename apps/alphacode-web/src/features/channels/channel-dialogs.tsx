import { useState } from "react";
import { Hand, Hash, Lock, ShieldAlert, ShieldCheck } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import type { PermissionMode, ReasoningEffort } from "@/features/sessions/api";
import { SessionModelPicker } from "@/features/sessions/session-model-picker";
import { useTranslation } from "@/i18n/react";
import {
  commitActionCard,
  createChannelRoom,
  createOrConnectAgent,
  type ChannelAgentRecord,
  type ChannelAgentRuntime,
  type ChannelRecord,
  type ChannelsStateView,
  type DetectedChannelRuntime,
} from "./api";

export interface CreateChannelInitialValues {
  readonly title?: string;
  readonly topic?: string;
  readonly kind?: "public" | "private";
  readonly memberAgentIds?: readonly string[];
  readonly actionCardId?: string;
}

function CreateRaftChannelForm({
  agents,
  initialValues,
  onClose,
  onCreated,
}: {
  readonly agents: readonly ChannelAgentRecord[];
  readonly initialValues?: CreateChannelInitialValues;
  readonly onClose: () => void;
  readonly onCreated: (channel: ChannelRecord, state: ChannelsStateView) => void;
}) {
  const { t } = useTranslation();
  const [title, setTitle] = useState(() => initialValues?.title ?? "");
  const [topic, setTopic] = useState(() => initialValues?.topic ?? "");
  const [kind, setKind] = useState<"public" | "private">(() => initialValues?.kind ?? "public");
  const [selectedAgents, setSelectedAgents] = useState<string[]>(() => [...(initialValues?.memberAgentIds ?? [])]);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit() {
    if (!title.trim() || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      if (initialValues?.actionCardId) {
        const res = await commitActionCard(initialValues.actionCardId, {
          title: title.trim(),
          kind,
          ...(topic.trim() ? { topic: topic.trim() } : {}),
          ...(kind === "private" ? { memberAgentIds: selectedAgents } : {}),
        });
        if (!res.createdChannel) throw new Error(t("channels:dialogs.createChannelFailed"));
        onCreated(res.createdChannel, res.state);
      } else {
        const res = await createChannelRoom({
          kind,
          title: title.trim(),
          ...(topic.trim() ? { topic: topic.trim() } : {}),
          ...(kind === "private" ? { memberAgentIds: selectedAgents } : {}),
        });
        onCreated(res.channel, res.state);
      }
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : t("channels:dialogs.createChannelFailed"));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <>
      <DialogHeader>
        <DialogTitle className="text-sm font-semibold">{t("channels:dialogs.createChannelTitle")}</DialogTitle>
        <DialogDescription className="text-xs">
          {t("channels:dialogs.createChannelDescription")}
        </DialogDescription>
      </DialogHeader>

      <div className="space-y-3 text-xs">
        <div className="grid grid-cols-2 gap-1 rounded-lg bg-muted p-1">
          <button
            type="button"
            onClick={() => setKind("public")}
            className={cn(
              "flex h-7 items-center justify-center gap-1 rounded-md font-medium transition-colors duration-150",
              kind === "public" ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground",
            )}
          >
            <Hash className="size-3" aria-hidden="true" />
            <span>{t("channels:dialogs.channelKindPublic")}</span>
          </button>
          <button
            type="button"
            onClick={() => setKind("private")}
            className={cn(
              "flex h-7 items-center justify-center gap-1 rounded-md font-medium transition-colors duration-150",
              kind === "private" ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground",
            )}
          >
            <Lock className="size-3" aria-hidden="true" />
            <span>{t("channels:dialogs.channelKindPrivate")}</span>
          </button>
        </div>

        <div className="space-y-1">
          <label className="text-[11px] font-medium text-muted-foreground">{t("channels:dialogs.channelNameLabel")}</label>
          <input
            autoFocus
            value={title}
            onChange={e => setTitle(e.target.value)}
            onKeyDown={e => { if (e.key === "Enter") void handleSubmit(); }}
            placeholder={t("channels:dialogs.channelNamePlaceholder")}
            className="h-8 w-full rounded-md border border-input bg-background px-2.5 text-xs outline-none focus:border-foreground"
          />
        </div>

        <div className="space-y-1">
          <label className="text-[11px] font-medium text-muted-foreground">{t("channels:dialogs.channelTopicLabel")}</label>
          <input
            value={topic}
            onChange={e => setTopic(e.target.value)}
            onKeyDown={e => { if (e.key === "Enter") void handleSubmit(); }}
            placeholder={t("channels:dialogs.channelTopicPlaceholder")}
            className="h-8 w-full rounded-md border border-input bg-background px-2.5 text-xs outline-none focus:border-foreground"
          />
        </div>

        {kind === "private" && agents.length > 0 && (
          <div className="space-y-1.5">
            <div className="text-[11px] font-medium text-muted-foreground">{t("channels:dialogs.inviteAgentsLabel")}</div>
            <div className="flex flex-wrap gap-1.5">
              {agents.map(ag => {
                const checked = selectedAgents.includes(ag.id);
                return (
                  <button
                    key={ag.id}
                    type="button"
                    onClick={() => setSelectedAgents(prev => checked ? prev.filter(x => x !== ag.id) : [...prev, ag.id])}
                    className={cn(
                      "rounded-md border px-2 py-1 font-mono text-[11px] transition-colors duration-150",
                      checked ? "border-foreground bg-accent text-foreground" : "border-border text-muted-foreground hover:text-foreground",
                    )}
                  >
                    @{ag.handle}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {error && (
          <div className="rounded-md border border-status-danger-border bg-status-danger-bg px-2.5 py-1.5 text-xs text-status-danger">
            {error}
          </div>
        )}
      </div>

      <DialogFooter>
        <Button variant="ghost" size="sm" onClick={onClose}>{t("channels:dialogs.cancel")}</Button>
        <Button size="sm" disabled={submitting || !title.trim()} onClick={() => void handleSubmit()}>
          {submitting ? t("channels:dialogs.creating") : t("channels:dialogs.createChannelSubmit")}
        </Button>
      </DialogFooter>
    </>
  );
}

export function CreateRaftChannelDialog({
  open,
  agents,
  initialValues,
  onClose,
  onCreated,
}: {
  readonly open: boolean;
  readonly agents: readonly ChannelAgentRecord[];
  readonly initialValues?: CreateChannelInitialValues;
  readonly onClose: () => void;
  readonly onCreated: (channel: ChannelRecord, state: ChannelsStateView) => void;
}) {
  const formKey = initialValues
    ? `${initialValues.actionCardId ?? ""}|${initialValues.title ?? ""}|${initialValues.topic ?? ""}|${initialValues.kind ?? ""}|${(initialValues.memberAgentIds ?? []).join(",")}`
    : "default";

  return (
    <Dialog open={open} onOpenChange={next => { if (!next) onClose(); }}>
      <DialogContent className="sm:max-w-md">
        <CreateRaftChannelForm
          key={formKey}
          agents={agents}
          initialValues={initialValues}
          onClose={onClose}
          onCreated={onCreated}
        />
      </DialogContent>
    </Dialog>
  );
}

export const AGENT_PERMISSION_OPTIONS = [
  {
    value: "ask" as PermissionMode,
    labelKey: "settings:permissions.ask.short" as const,
    hintKey: "channels:dialogs.permissionAskHint" as const,
    Icon: Hand,
  },
  {
    value: "auto" as PermissionMode,
    labelKey: "settings:permissions.auto.short" as const,
    hintKey: "channels:dialogs.permissionAutoHint" as const,
    Icon: ShieldCheck,
  },
  {
    value: "full" as PermissionMode,
    labelKey: "settings:permissions.full.short" as const,
    hintKey: "channels:dialogs.permissionFullHint" as const,
    Icon: ShieldAlert,
  },
] as const;

export interface CreateAgentInitialValues {
  readonly handle?: string;
  readonly displayName?: string;
  readonly description?: string;
  readonly runtime?: ChannelAgentRuntime;
  readonly model?: string;
  readonly providerId?: string;
  readonly reasoningEffort?: ReasoningEffort;
  readonly permissionMode?: PermissionMode;
  readonly actionCardId?: string;
}

function CreateAgentForm({
  initialValues,
  onClose,
  onCreated,
}: {
  readonly initialValues?: CreateAgentInitialValues;
  readonly onClose: () => void;
  readonly onCreated: (agent: ChannelAgentRecord, state: ChannelsStateView) => void;
}) {
  const { t } = useTranslation();
  const [handle, setHandle] = useState(() => initialValues?.handle ?? "");
  const [description, setDescription] = useState(() => initialValues?.description ?? "");
  const [modelId, setModelId] = useState<string | undefined>(() => initialValues?.model?.trim() || undefined);
  const [providerId, setProviderId] = useState<string | undefined>(() => initialValues?.providerId?.trim() || undefined);
  const [reasoningEffort, setReasoningEffort] = useState<ReasoningEffort>(() => initialValues?.reasoningEffort ?? "off");
  const [permissionMode, setPermissionMode] = useState<PermissionMode>(() => initialValues?.permissionMode ?? "auto");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit() {
    const cleanHandle = handle.replace(/^@/, "").trim();
    if (!cleanHandle || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      const payload = {
        handle: cleanHandle,
        displayName: initialValues?.displayName?.trim() || cleanHandle,
        description: description.trim() || t("channels:dialogs.defaultAgentDescription", { handle: cleanHandle }),
        runtime: "alphacode" as const,
        permissionMode,
        ...(modelId?.trim() ? { model: modelId.trim() } : {}),
        ...(providerId?.trim() ? { providerId: providerId.trim() } : {}),
        ...(reasoningEffort !== "off" ? { reasoningEffort } : {}),
      };
      if (initialValues?.actionCardId) {
        const res = await commitActionCard(initialValues.actionCardId, payload);
        if (!res.createdAgent) throw new Error(t("channels:dialogs.createAgentFailed"));
        onCreated(res.createdAgent, res.state);
      } else {
        const res = await createOrConnectAgent(payload);
        onCreated(res.agent, res.state);
      }
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : t("channels:dialogs.createAgentFailed"));
    } finally {
      setSubmitting(false);
    }
  }

  const activePermOption = AGENT_PERMISSION_OPTIONS.find(o => o.value === permissionMode) ?? AGENT_PERMISSION_OPTIONS[1];

  return (
    <>
      <DialogHeader>
        <DialogTitle className="text-sm font-semibold">{t("channels:dialogs.createAgentTitle")}</DialogTitle>
        <DialogDescription className="text-xs">
          {t("channels:dialogs.createAgentDescription")}
        </DialogDescription>
      </DialogHeader>

      <div className="space-y-3 text-xs">
        <div className="space-y-1">
          <label className="text-[11px] font-medium text-muted-foreground">{t("channels:dialogs.agentHandleLabel")}</label>
          <input
            autoFocus
            value={handle}
            onChange={e => setHandle(e.target.value)}
            onKeyDown={e => { if (e.key === "Enter") void handleSubmit(); }}
            placeholder={t("channels:dialogs.agentHandlePlaceholder")}
            className="h-8 w-full rounded-md border border-input bg-background px-2.5 font-mono text-xs outline-none focus:border-foreground"
          />
        </div>

        <div className="space-y-1">
          <label className="text-[11px] font-medium text-muted-foreground">{t("channels:dialogs.agentDescriptionLabel")}</label>
          <textarea
            rows={4}
            value={description}
            onChange={e => setDescription(e.target.value)}
            placeholder={t("channels:dialogs.agentDescriptionPlaceholder")}
            className="w-full resize-none rounded-md border border-input bg-background px-2.5 py-1.5 text-xs leading-relaxed outline-none focus:border-foreground"
          />
        </div>

        <div className="space-y-1">
          <label className="text-[11px] font-medium text-muted-foreground">{t("channels:dialogs.agentModelLabel")}</label>
          <SessionModelPicker
            variant="field"
            popoverSide="bottom"
            popoverAlign="start"
            modelId={modelId}
            providerId={providerId}
            reasoningEffort={reasoningEffort}
            permissionMode={permissionMode}
            onPermissionChange={setPermissionMode}
            disabled={submitting}
            saving={false}
            busy={false}
            onSelectModel={(nextModelId, nextProviderId, presetEffort) => {
              setModelId(nextModelId || undefined);
              setProviderId(nextProviderId || undefined);
              if (presetEffort) setReasoningEffort(presetEffort);
            }}
            onSelectEffort={setReasoningEffort}
          />
        </div>

        <div className="space-y-1.5">
          <label className="text-[11px] font-medium text-muted-foreground">{t("channels:dialogs.agentPermissionLabel")}</label>
          <div className="grid grid-cols-3 gap-1 rounded-lg bg-muted p-1">
            {AGENT_PERMISSION_OPTIONS.map(opt => {
              const OptIcon = opt.Icon;
              const selected = permissionMode === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => setPermissionMode(opt.value)}
                  className={cn(
                    "flex h-7 items-center justify-center gap-1 rounded-md text-[11.5px] font-medium transition-colors duration-150",
                    selected
                      ? "bg-background text-foreground shadow-xs"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  <OptIcon className="size-3 shrink-0" aria-hidden="true" />
                  <span>{t(opt.labelKey)}</span>
                </button>
              );
            })}
          </div>
          <p className="text-[11px] leading-relaxed text-muted-foreground">{t(activePermOption.hintKey)}</p>
        </div>

        {error && (
          <div className="rounded-md border border-status-danger-border bg-status-danger-bg px-2.5 py-1.5 text-xs text-status-danger">
            {error}
          </div>
        )}
      </div>

      <DialogFooter>
        <Button variant="ghost" size="sm" onClick={onClose}>{t("channels:dialogs.cancel")}</Button>
        <Button size="sm" disabled={submitting || !handle.trim()} onClick={() => void handleSubmit()}>
          {submitting ? t("channels:dialogs.creating") : t("channels:dialogs.createAgentSubmit")}
        </Button>
      </DialogFooter>
    </>
  );
}

export function CreateAgentDialog({
  open,
  initialValues,
  onClose,
  onCreated,
}: {
  readonly open: boolean;
  readonly runtimes?: readonly DetectedChannelRuntime[];
  readonly initialValues?: CreateAgentInitialValues;
  readonly onClose: () => void;
  readonly onCreated: (agent: ChannelAgentRecord, state: ChannelsStateView) => void;
}) {
  const formKey = initialValues
    ? `${initialValues.actionCardId ?? ""}|${initialValues.handle ?? ""}|${initialValues.displayName ?? ""}|${initialValues.description ?? ""}|${initialValues.model ?? ""}|${initialValues.providerId ?? ""}|${initialValues.reasoningEffort ?? ""}|${initialValues.permissionMode ?? ""}`
    : "default";

  return (
    <Dialog open={open} onOpenChange={next => { if (!next) onClose(); }}>
      <DialogContent className="sm:max-w-md">
        <CreateAgentForm
          key={formKey}
          initialValues={initialValues}
          onClose={onClose}
          onCreated={onCreated}
        />
      </DialogContent>
    </Dialog>
  );
}

export const ConnectAgentDialog = CreateAgentDialog;
