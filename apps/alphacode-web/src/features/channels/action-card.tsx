import { ArrowUpRight, Bot, Check, Hash, HelpCircle, Lock, ShieldAlert, UserPlus, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useTranslation } from "@/i18n/react";
import { cn } from "@/lib/utils";
import type { ChannelActionCardRecord } from "./api";

export function ChannelActionCard({
  card,
  busy,
  onOpenCreateAgent,
  onOpenCreateChannel,
  onCommitDirect,
  onDismiss,
  onNavigate,
}: {
  readonly card: ChannelActionCardRecord;
  readonly busy?: boolean;
  readonly onOpenCreateAgent: (card: ChannelActionCardRecord) => void;
  readonly onOpenCreateChannel: (card: ChannelActionCardRecord) => void;
  readonly onCommitDirect: (card: ChannelActionCardRecord, overrides?: Record<string, unknown>) => void;
  readonly onDismiss: (card: ChannelActionCardRecord) => void;
  readonly onNavigate: (path: string) => void;
}) {
  const { t } = useTranslation();
  const isPending = card.status === "pending";
  const isCommitted = card.status === "committed";
  const isDismissed = card.status === "dismissed";

  const payload = card.payload;
  const result = card.result ?? {};

  const badgeLabel = card.kind === "agent:create"
    ? t("channels:actionCard.badgeAgentCreate")
    : card.kind === "channel:create"
      ? t("channels:actionCard.badgeChannelCreate")
      : card.kind === "channel:add_member"
        ? t("channels:actionCard.badgeChannelAddMember")
        : card.kind === "approval:tool"
          ? t("channels:actionCard.badgeApprovalTool")
          : t("channels:actionCard.badgeQuestionAsk");

  const Icon = card.kind === "agent:create"
    ? Bot
    : card.kind === "channel:create"
      ? (payload.kind === "private" ? Lock : Hash)
      : card.kind === "channel:add_member"
        ? UserPlus
        : card.kind === "approval:tool"
          ? ShieldAlert
          : HelpCircle;

  const questionOptions = card.kind === "question:ask" && Array.isArray(payload.options)
    ? payload.options.map((opt, idx) => {
        if (typeof opt === "string") return { id: `opt-${idx}`, label: opt };
        const obj = opt as Record<string, unknown>;
        return {
          id: String(obj.id ?? `opt-${idx}`),
          label: String(obj.label ?? ""),
          description: typeof obj.description === "string" ? obj.description : undefined,
        };
      }).filter(o => o.label)
    : [];

  return (
    <div
      className={cn(
        "mt-2 max-w-md rounded-xl border p-3 transition-colors",
        isCommitted
          ? "border-border/80 bg-surface-sunken/70"
          : isDismissed
            ? "border-border/60 bg-surface-sunken/40 opacity-65"
            : "border-border bg-card shadow-xs",
      )}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
          <Icon className="size-3.5 shrink-0 text-foreground/80" aria-hidden="true" />
          <span>{badgeLabel}</span>
        </div>
        {isCommitted && (
          <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-status-success/15 px-2 py-0.5 font-mono text-[10px] font-medium text-status-success">
            <Check className="size-3" aria-hidden="true" />
            {card.kind === "approval:tool"
              ? t("channels:actionCard.statusApproved")
              : t("channels:actionCard.statusCompleted")}
          </span>
        )}
        {isDismissed && (
          <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
            {card.kind === "approval:tool"
              ? t("channels:actionCard.statusDenied")
              : t("channels:actionCard.statusDismissed")}
          </span>
        )}
      </div>

      <div className="mt-1.5 text-[13px] font-semibold text-foreground">{card.title}</div>

      {card.kind === "agent:create" && typeof payload.description === "string" && (
        <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{payload.description}</p>
      )}
      {card.kind === "agent:create" && (() => {
        const suggestedModel = typeof payload.model === "string" && payload.model.trim()
          ? payload.model.trim()
          : typeof payload.suggestedModel === "string" && payload.suggestedModel.trim()
            ? payload.suggestedModel.trim()
            : undefined;
        const suggestedEffort = typeof payload.reasoningEffort === "string"
          ? payload.reasoningEffort
          : typeof payload.suggestedEffort === "string"
            ? payload.suggestedEffort
            : undefined;
        const suggestedPerm = typeof payload.permissionMode === "string"
          ? payload.permissionMode
          : typeof payload.suggestedPermission === "string"
            ? payload.suggestedPermission
            : undefined;
        const permLabel = suggestedPerm === "ask"
          ? t("settings:permissions.ask.short")
          : suggestedPerm === "full"
            ? t("settings:permissions.full.short")
            : suggestedPerm === "auto"
              ? t("settings:permissions.auto.short")
              : undefined;
        if (!suggestedModel && !permLabel) return null;
        return (
          <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[10.5px]">
            {suggestedModel && (
              <span className="rounded-md border border-border bg-surface-sunken px-1.5 py-0.5 font-mono text-foreground/85">
                {suggestedModel}
                {suggestedEffort && suggestedEffort !== "off" ? ` · ${suggestedEffort}` : ""}
              </span>
            )}
            {permLabel && (
              <span className="rounded-md border border-border bg-surface-sunken px-1.5 py-0.5 text-muted-foreground">
                {permLabel}
              </span>
            )}
          </div>
        );
      })()}
      {card.kind === "channel:create" && typeof payload.topic === "string" && (
        <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{payload.topic}</p>
      )}
      {card.kind === "channel:add_member" && Array.isArray(payload.agentIds) && (
        <div className="mt-1.5 flex flex-wrap gap-1">
          {payload.agentIds.map(id => (
            <span key={String(id)} className="rounded border border-border bg-surface-sunken px-1.5 py-0.5 font-mono text-[11px]">
              @{String(id)}
            </span>
          ))}
        </div>
      )}
      {card.kind === "approval:tool" && (
        <div className="mt-2 space-y-1">
          {typeof payload.command === "string" ? (
            <pre className="overflow-x-auto rounded-lg border border-border/80 bg-surface-sunken px-2.5 py-2 font-mono text-[11.5px] leading-relaxed text-foreground">
              {payload.command}
            </pre>
          ) : typeof payload.toolName === "string" ? (
            <div className="rounded-lg border border-border/80 bg-surface-sunken px-2.5 py-1.5 font-mono text-[11.5px] text-foreground">
              {payload.toolName}
            </div>
          ) : null}
          {typeof payload.cwd === "string" && (
            <div className="truncate font-mono text-[10.5px] text-muted-foreground">
              {t("channels:actionCard.directoryLabel", { cwd: payload.cwd })}
            </div>
          )}
        </div>
      )}

      {/* Pending controls */}
      {isPending && card.kind === "question:ask" && questionOptions.length > 0 && (
        <div className="mt-2.5 flex flex-wrap gap-1.5">
          {questionOptions.map(opt => (
            <Button
              key={opt.id}
              size="sm"
              variant="outline"
              disabled={busy}
              className="h-7 text-xs"
              onClick={() => onCommitDirect(card, { answer: opt.label })}
            >
              {opt.label}
            </Button>
          ))}
        </div>
      )}

      {isPending && card.kind !== "question:ask" && (
        <div className="mt-2.5 flex items-center gap-1.5">
          {card.kind === "agent:create" && (
            <Button size="sm" disabled={busy} className="h-7 text-xs" onClick={() => onOpenCreateAgent(card)}>
              {t("channels:actionCard.createAgent")}
            </Button>
          )}
          {card.kind === "channel:create" && (
            <Button size="sm" disabled={busy} className="h-7 text-xs" onClick={() => onOpenCreateChannel(card)}>
              {t("channels:actionCard.createChannel")}
            </Button>
          )}
          {card.kind === "channel:add_member" && (
            <Button size="sm" disabled={busy} className="h-7 text-xs" onClick={() => onCommitDirect(card)}>
              {t("channels:actionCard.confirmJoin")}
            </Button>
          )}
          {card.kind === "approval:tool" && (
            <Button size="sm" disabled={busy} className="h-7 text-xs" onClick={() => onCommitDirect(card)}>
              {t("channels:actionCard.approveExecution")}
            </Button>
          )}
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            className="h-7 gap-1 px-2 text-xs text-muted-foreground"
            onClick={() => onDismiss(card)}
          >
            <X className="size-3" aria-hidden="true" />
            <span>
              {card.kind === "approval:tool"
                ? t("channels:actionCard.deny")
                : t("channels:actionCard.notNow")}
            </span>
          </Button>
        </div>
      )}

      {/* Committed receipts & quick jump */}
      {isCommitted && card.kind === "agent:create" && typeof result.agentId === "string" && (
        <div className="mt-2 flex items-center justify-between gap-2 text-xs text-muted-foreground">
          <span className="font-mono">
            {t("channels:actionCard.agentJoined", { handle: String(result.handle ?? result.agentId) })}
          </span>
          <button
            type="button"
            onClick={() => onNavigate(`/channels/rooms/${encodeURIComponent(`dm:${result.agentId}`)}`)}
            className="inline-flex items-center gap-0.5 font-medium text-foreground hover:underline"
          >
            <span>{t("channels:actionCard.openDm")}</span>
            <ArrowUpRight className="size-3" aria-hidden="true" />
          </button>
        </div>
      )}

      {isCommitted && card.kind === "channel:create" && typeof result.channelId === "string" && (
        <div className="mt-2 flex items-center justify-between gap-2 text-xs text-muted-foreground">
          <span className="font-mono">
            {t("channels:actionCard.channelReady", { slug: String(result.slug ?? result.channelId) })}
          </span>
          <button
            type="button"
            onClick={() => onNavigate(`/channels/rooms/${encodeURIComponent(String(result.channelId))}`)}
            className="inline-flex items-center gap-0.5 font-medium text-foreground hover:underline"
          >
            <span>{t("channels:actionCard.openChannel")}</span>
            <ArrowUpRight className="size-3" aria-hidden="true" />
          </button>
        </div>
      )}

      {isCommitted && card.kind === "question:ask" && typeof result.answer === "string" && (
        <div className="mt-2 text-xs text-muted-foreground">
          {t("channels:actionCard.selectedAnswer")}{" "}
          <span className="font-medium text-foreground">{result.answer}</span>
        </div>
      )}
    </div>
  );
}
