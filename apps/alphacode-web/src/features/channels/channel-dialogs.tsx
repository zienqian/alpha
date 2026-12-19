import { useEffect, useState } from "react";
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
  const [title, setTitle] = useState("");
  const [topic, setTopic] = useState("");
  const [kind, setKind] = useState<"public" | "private">("public");
  const [selectedAgents, setSelectedAgents] = useState<string[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setTitle(initialValues?.title ?? "");
    setTopic(initialValues?.topic ?? "");
    setKind(initialValues?.kind ?? "public");
    setSelectedAgents([...(initialValues?.memberAgentIds ?? [])]);
    setError(null);
  }, [open, initialValues]);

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
        if (!res.createdChannel) throw new Error("创建频道失败");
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
      setError(err instanceof Error ? err.message : "创建频道失败");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={next => { if (!next) onClose(); }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="text-sm font-semibold">新建频道</DialogTitle>
          <DialogDescription className="text-xs">
            按主题或工作流建一个长期频道。公开频道全员可见，私密频道仅受邀成员可见。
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
              <span>公开频道</span>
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
              <span>私密频道</span>
            </button>
          </div>

          <div className="space-y-1">
            <label className="text-[11px] font-medium text-muted-foreground">频道名称</label>
            <input
              autoFocus
              value={title}
              onChange={e => setTitle(e.target.value)}
              onKeyDown={e => { if (e.key === "Enter") void handleSubmit(); }}
              placeholder="例如 frontend、backend、上线排查"
              className="h-8 w-full rounded-md border border-input bg-background px-2.5 text-xs outline-none focus:border-foreground"
            />
          </div>

          <div className="space-y-1">
            <label className="text-[11px] font-medium text-muted-foreground">主题说明（可选）</label>
            <input
              value={topic}
              onChange={e => setTopic(e.target.value)}
              onKeyDown={e => { if (e.key === "Enter") void handleSubmit(); }}
              placeholder="这个频道主要讨论和协作什么内容"
              className="h-8 w-full rounded-md border border-input bg-background px-2.5 text-xs outline-none focus:border-foreground"
            />
          </div>

          {kind === "private" && agents.length > 0 && (
            <div className="space-y-1.5">
              <div className="text-[11px] font-medium text-muted-foreground">邀请 Agent 成员</div>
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
          <Button variant="ghost" size="sm" onClick={onClose}>取消</Button>
          <Button size="sm" disabled={submitting || !title.trim()} onClick={() => void handleSubmit()}>
            {submitting ? "创建中…" : "创建频道"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export const AGENT_PERMISSION_OPTIONS: readonly {
  readonly value: PermissionMode;
  readonly label: string;
  readonly hint: string;
  readonly Icon: typeof ShieldCheck;
}[] = [
  { value: "ask", label: "请求审批", hint: "执行终端命令前，在频道发审批卡片等你点批准", Icon: Hand },
  { value: "auto", label: "自动审批", hint: "常规安全命令自动放行，其余命令和高危操作发卡片等你批准", Icon: ShieldCheck },
  { value: "full", label: "完全访问", hint: "后台全自动执行，不弹审批卡片（全局 deny 规则仍生效）", Icon: ShieldAlert },
];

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
  const [handle, setHandle] = useState("");
  const [description, setDescription] = useState("");
  const [modelId, setModelId] = useState<string | undefined>(undefined);
  const [providerId, setProviderId] = useState<string | undefined>(undefined);
  const [reasoningEffort, setReasoningEffort] = useState<ReasoningEffort>("off");
  const [permissionMode, setPermissionMode] = useState<PermissionMode>("auto");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setHandle(initialValues?.handle ?? "");
    setDescription(initialValues?.description ?? "");
    setModelId(initialValues?.model?.trim() || undefined);
    setProviderId(initialValues?.providerId?.trim() || undefined);
    setReasoningEffort(initialValues?.reasoningEffort ?? "off");
    setPermissionMode(initialValues?.permissionMode ?? "auto");
    setError(null);
  }, [open, initialValues]);

  async function handleSubmit() {
    const cleanHandle = handle.replace(/^@/, "").trim();
    if (!cleanHandle || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      const payload = {
        handle: cleanHandle,
        displayName: initialValues?.displayName?.trim() || cleanHandle,
        description: description.trim() || `${cleanHandle} 专职协作 Agent`,
        runtime: "alphacode" as const,
        permissionMode,
        ...(modelId?.trim() ? { model: modelId.trim() } : {}),
        ...(providerId?.trim() ? { providerId: providerId.trim() } : {}),
        ...(reasoningEffort !== "off" ? { reasoningEffort } : {}),
      };
      if (initialValues?.actionCardId) {
        const res = await commitActionCard(initialValues.actionCardId, payload);
        if (!res.createdAgent) throw new Error("创建 Agent 失败");
        onCreated(res.createdAgent, res.state);
      } else {
        const res = await createOrConnectAgent(payload);
        onCreated(res.agent, res.state);
      }
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "创建 Agent 失败");
    } finally {
      setSubmitting(false);
    }
  }

  const activePermOption = AGENT_PERMISSION_OPTIONS.find(o => o.value === permissionMode) ?? AGENT_PERMISSION_OPTIONS[1]!;

  return (
    <Dialog open={open} onOpenChange={next => { if (!next) onClose(); }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="text-sm font-semibold">创建 Agent</DialogTitle>
          <DialogDescription className="text-xs">
            给 Agent 起个名字、划定负责的领域，并选择模型与审批权限。创建后会自动加入 #all 并拥有独立记忆。
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3 text-xs">
          <div className="space-y-1">
            <label className="text-[11px] font-medium text-muted-foreground">名称（频道内 @ 标识）</label>
            <input
              autoFocus
              value={handle}
              onChange={e => setHandle(e.target.value)}
              onKeyDown={e => { if (e.key === "Enter") void handleSubmit(); }}
              placeholder="例如 frontend、docs、reviewer"
              className="h-8 w-full rounded-md border border-input bg-background px-2.5 font-mono text-xs outline-none focus:border-foreground"
            />
          </div>

          <div className="space-y-1">
            <label className="text-[11px] font-medium text-muted-foreground">职责描述（团队成员和 Agent 自己都会参考这段说明）</label>
            <textarea
              rows={4}
              value={description}
              onChange={e => setDescription(e.target.value)}
              placeholder="例如：负责前端界面组件、交互走查与体验打磨，独立交付并保持代码简洁。"
              className="w-full resize-none rounded-md border border-input bg-background px-2.5 py-1.5 text-xs leading-relaxed outline-none focus:border-foreground"
            />
          </div>

          <div className="space-y-1">
            <label className="text-[11px] font-medium text-muted-foreground">模型</label>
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
            <label className="text-[11px] font-medium text-muted-foreground">执行权限</label>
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
                    <span>{opt.label}</span>
                  </button>
                );
              })}
            </div>
            <p className="text-[11px] leading-relaxed text-muted-foreground">{activePermOption.hint}</p>
          </div>

          {error && (
            <div className="rounded-md border border-status-danger-border bg-status-danger-bg px-2.5 py-1.5 text-xs text-status-danger">
              {error}
            </div>
          )}
        </div>

        <DialogFooter>
          <Button variant="ghost" size="sm" onClick={onClose}>取消</Button>
          <Button size="sm" disabled={submitting || !handle.trim()} onClick={() => void handleSubmit()}>
            {submitting ? "创建中…" : "创建 Agent"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export const ConnectAgentDialog = CreateAgentDialog;
