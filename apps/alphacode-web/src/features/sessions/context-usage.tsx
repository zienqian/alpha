import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { skipToken, useQuery } from "@tanstack/react-query";
import { AlertCircle, AlertTriangle, LoaderCircle, Minimize2, Zap } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Button } from "@/components/ui/button";
import { InputGroupButton } from "@/components/ui/input-group";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { ContextUsage, SessionUsage, SessionView } from "./api";
import { sessionKeys } from "./application/session-cache";
import type { SessionCommandState } from "./application/session-commands";
import { useSharedWorkspace } from "./workspace-state";
import { useTranslation } from "@/i18n/react";
import { cn } from "@/lib/utils";

const categories = [
  { key: "system", color: "bg-foreground/30" },
  { key: "tools", color: "bg-foreground/55" },
  { key: "summary", color: "bg-foreground/75" },
  { key: "messages", color: "bg-foreground" },
] as const;

const emptyCommandState: SessionCommandState = { controlling: false };

export function formatTokens(value: number): string {
  if (value >= 1_000_000) return `${Number((value / 1_000_000).toFixed(2))}M`;
  if (value >= 1_000) return `${Number((value / 1_000).toFixed(1))}K`;
  return String(value);
}

export function formatUsd(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return "$0.00";
  if (usd < 0.0001) return "<$0.0001";
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  if (usd < 0.1) return `$${usd.toFixed(3)}`;
  return `$${usd.toFixed(2)}`;
}

export function getContextUsageMetrics(usage?: ContextUsage) {
  const tokens = usage?.tokens;
  const limit = usage?.contextWindow;
  const ratio = tokens && limit ? tokens.total / limit : undefined;
  const percent = ratio === undefined ? "—" : `${Math.round(ratio * 100)}%`;
  const progress = Math.min(1, ratio ?? 0);
  const critical = ratio !== undefined && ratio >= 0.9;
  const warning = ratio !== undefined && ratio >= 0.75 && !critical;
  return { tokens, limit, ratio, percent, progress, warning, critical };
}

export function ContextUsageRing({
  progress,
  warning,
  critical,
  className = "size-4",
}: {
  progress: number;
  warning: boolean;
  critical: boolean;
  className?: string;
}) {
  if (critical) {
    return <AlertCircle data-context-ring="true" className={cn("size-3.5 shrink-0", className)} aria-hidden="true" />;
  }
  if (warning) {
    return <AlertTriangle data-context-ring="true" className={cn("size-3.5 shrink-0", className)} aria-hidden="true" />;
  }
  return (
    <svg data-context-ring="true" viewBox="0 0 20 20" className={cn("shrink-0", className)} fill="none" aria-hidden="true">
      <circle cx="10" cy="10" r="7.5" stroke="currentColor" strokeWidth="2" className="opacity-25" />
      {progress > 0 && (
        <circle
          cx="10"
          cy="10"
          r="7.5"
          stroke="currentColor"
          strokeWidth="2"
          pathLength="100"
          strokeDasharray={`${progress * 100} 100`}
          strokeLinecap="round"
          transform="rotate(-90 10 10)"
        />
      )}
    </svg>
  );
}

export function ContextUsageDetails({
  usage,
  sessionUsage,
  onCompact,
  canCompact = false,
  headingId,
}: {
  usage?: ContextUsage;
  sessionUsage?: SessionUsage;
  onCompact?: () => void;
  canCompact?: boolean;
  headingId?: string;
}) {
  const { t } = useTranslation();
  const { tokens, limit, ratio, percent, progress, warning, critical } = getContextUsageMetrics(usage);
  const compaction = usage?.compaction;
  const microcompaction = usage?.microcompaction;
  const activeMicrocompaction = microcompaction && microcompaction.prunedCount > 0 ? microcompaction : undefined;
  const isCompacting = compaction?.status === "start";
  const compactionDelta = compaction?.status === "end"
    && compaction.before !== undefined
    && compaction.after !== undefined
    ? { before: compaction.before, after: compaction.after }
    : undefined;
  const savedPercent = compactionDelta && compactionDelta.before > 0
    ? Math.max(0, Math.round(((compactionDelta.before - compactionDelta.after) / compactionDelta.before) * 100))
    : 0;

  return (
    <div>
      <div className="flex items-baseline justify-between gap-3 text-[0.8125rem]">
        <h2 id={headingId} className="flex flex-wrap items-baseline gap-1.5 font-medium text-foreground">
          <span>{t("sessions:context.used")}</span>
          <span className="font-normal text-muted-foreground tabular-nums">{percent}</span>
          {critical && <span className="rounded-md bg-status-danger-bg px-1.5 py-0.5 text-[0.6875rem] leading-none font-medium text-status-danger">{t("sessions:context.tierCritical")}</span>}
          {warning && <span className="rounded-md bg-status-warning-bg px-1.5 py-0.5 text-[0.6875rem] leading-none font-medium text-status-warning">{t("sessions:context.tierWarning")}</span>}
        </h2>
        <span className="shrink-0 font-mono text-xs text-muted-foreground tabular-nums">{tokens ? `~${formatTokens(tokens.total)}` : "—"} / {limit ? formatTokens(limit) : "—"}</span>
      </div>
      <div
        className="my-2.5 flex h-1.5 overflow-hidden rounded-full bg-muted"
        role={ratio === undefined ? undefined : "progressbar"}
        aria-label={t("sessions:context.used")}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={ratio === undefined ? undefined : Math.round(progress * 100)}
        aria-valuetext={percent}
      >
        {tokens && limit && categories.map(({ key, color }) => (
          <span
            key={key}
            className={cn("h-full shrink-0", color)}
            style={{ width: `${(tokens[key] ?? 0) / Math.max(limit, tokens.total) * 100}%` }}
          />
        ))}
      </div>
      <dl className="space-y-1.5 text-xs">
        {categories.map(({ key, color }) => (
          <div key={key} className="flex items-center justify-between gap-4">
            <dt className="flex items-center gap-2 text-muted-foreground">
              <span className={cn("size-2 shrink-0 rounded-[2px]", color)} aria-hidden="true" />
              {t(`sessions:context.${key}`)}
            </dt>
            <dd className="font-mono text-xs text-foreground tabular-nums">{tokens ? `~${formatTokens(tokens[key] ?? 0)}` : "—"}</dd>
          </div>
        ))}
      </dl>
      {sessionUsage && (sessionUsage.totalTokens > 0 || sessionUsage.turns > 0) && (
        <div className="mt-2.5 space-y-1 border-t border-separator pt-2 text-xs">
          <div className="flex items-center justify-between gap-3">
            <span className="font-medium text-foreground">{t("sessions:context.sessionUsage")}</span>
            <span className="flex items-baseline gap-2 font-mono text-muted-foreground tabular-nums">
              {sessionUsage.costUsd !== undefined && (
                <span className="font-medium text-foreground">{formatUsd(sessionUsage.costUsd)}</span>
              )}
              <span>{t("sessions:context.sessionTurns", { count: sessionUsage.turns })}</span>
            </span>
          </div>
          <p className="font-mono text-muted-foreground tabular-nums">
            {t("sessions:context.sessionTokens", {
              input: formatTokens(sessionUsage.inputTokens),
              output: formatTokens(sessionUsage.outputTokens),
              total: formatTokens(sessionUsage.totalTokens),
            })}
          </p>
          {sessionUsage.cacheSavingsUsd !== undefined && sessionUsage.cacheSavingsUsd > 0 && (
            <p className="flex items-center gap-1.5 font-mono text-[0.75rem] text-muted-foreground tabular-nums">
              <Zap className="size-3 shrink-0 text-status-success" aria-hidden="true" />
              <span>{t("sessions:context.cacheSavings", { saved: formatUsd(sessionUsage.cacheSavingsUsd) })}</span>
            </p>
          )}
        </div>
      )}
      {(isCompacting || compactionDelta || activeMicrocompaction || compaction?.status === "failed" || usage?.inputBudget !== undefined || onCompact) && (
        <div className="mt-2.5 space-y-1.5 border-t border-separator pt-2 text-xs leading-[1.45] text-muted-foreground">
          {isCompacting && <p role="status">{t("sessions:context.compacting")}</p>}
          {activeMicrocompaction && (
            <p className="font-mono tabular-nums">
              {t("sessions:context.microcompacted", {
                count: activeMicrocompaction.prunedCount,
                saved: formatTokens(activeMicrocompaction.savedTokens),
              })}
            </p>
          )}
          {compactionDelta && (
            <p className="font-mono tabular-nums">
              {t("sessions:context.compactedDelta", {
                before: formatTokens(compactionDelta.before),
                after: formatTokens(compactionDelta.after),
                percent: savedPercent,
              })}
            </p>
          )}
          {compaction?.status === "failed" && (
            <p role="status" className="text-status-danger">{t("sessions:context.compactionFailed")}</p>
          )}
          {usage?.inputBudget !== undefined && (
            <p className="tabular-nums">
              {t("sessions:context.budget", { input: formatTokens(usage.inputBudget), output: formatTokens(usage.maxOutputTokens ?? 0) })}
            </p>
          )}
          {onCompact && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="mt-1 h-7.5 w-full justify-center gap-1.5 rounded-lg text-xs font-medium"
              disabled={!canCompact || isCompacting || limit === undefined}
              onClick={onCompact}
            >
              {isCompacting
                ? <LoaderCircle className="size-3.5 shrink-0 motion-safe:animate-spin" aria-hidden="true" />
                : <Minimize2 className="size-3.5 shrink-0" aria-hidden="true" />}
              {isCompacting ? t("sessions:context.compactingAction") : t("sessions:context.compactAction")}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * Top-right session pane context-window button with circular progress ring,
 * crisp percentage label, and breakdown popover.
 */
export function WorkspaceContextControl({ sessionId }: { sessionId?: string }) {
  const { t } = useTranslation();
  const shared = useSharedWorkspace();
  const headingId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [tooltipOpen, setTooltipOpen] = useState(false);

  const activeSessionId = sessionId ?? shared.selectedSessionId;
  const localSession = shared.localSessions.find(item => item.id === activeSessionId);
  const sessionViewQuery = useQuery<SessionView | undefined>({
    queryKey: sessionKeys.detail(localSession ? undefined : activeSessionId),
    queryFn: skipToken,
    enabled: false,
  });
  const sessionView = localSession ? undefined : sessionViewQuery.data;
  const commandState = useSyncExternalStore(
    shared.commands.subscribe,
    () => (activeSessionId ? shared.commands.getState(activeSessionId) : emptyCommandState),
  );
  const hasMessages = Boolean(sessionView?.state.messages.length);

  if (!hasMessages || !activeSessionId || localSession) return null;

  const usage = sessionView?.state.contextUsage;
  const sessionUsage = sessionView?.state.sessionUsage;
  const { percent, progress, warning, critical } = getContextUsageMetrics(usage);
  const canCompact = Boolean(
    !sessionView?.state.busy
    && !sessionView?.state.closing
    && !sessionView?.state.settingsSaving
    && sessionView?.state.canSend
    && !commandState.pending
    && !commandState.controlling,
  );
  const label = t("sessions:context.open", { percent });

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tooltip open={!open && tooltipOpen} onOpenChange={setTooltipOpen}>
        <TooltipTrigger asChild>
          <PopoverTrigger asChild>
            <Button
              ref={triggerRef}
              type="button"
              variant="ghost"
              size="sm"
              data-context-control="true"
              aria-label={label}
              aria-haspopup="dialog"
              aria-expanded={open}
              className={cn(
                "h-7 cursor-pointer gap-1.5 rounded-md pe-2 ps-1.5 text-xs font-medium text-muted-foreground tabular-nums hover:text-foreground has-[>svg:first-child]:ps-1.5",
                open && "bg-background text-foreground shadow-2xs",
                warning && "bg-status-warning-bg text-status-warning hover:bg-status-warning-bg hover:text-status-warning",
                critical && "bg-status-danger-bg text-status-danger hover:bg-status-danger-bg hover:text-status-danger",
              )}
            >
              <ContextUsageRing progress={progress} warning={warning} critical={critical} />
              <span data-context-percent="true" className="leading-none">{percent}</span>
            </Button>
          </PopoverTrigger>
        </TooltipTrigger>
        <TooltipContent>{label}</TooltipContent>
      </Tooltip>
      <PopoverContent
        side="bottom"
        align="end"
        sideOffset={8}
        collisionPadding={12}
        aria-labelledby={headingId}
        onOpenAutoFocus={event => event.preventDefault()}
        onEscapeKeyDown={() => triggerRef.current?.focus()}
        className="w-76 max-w-[calc(100vw-24px)] rounded-2xl p-4"
      >
        <ContextUsageDetails
          usage={usage}
          sessionUsage={sessionUsage}
          canCompact={canCompact}
          headingId={headingId}
          onCompact={() => {
            setOpen(false);
            void shared.commands.send(activeSessionId, "/compact");
          }}
        />
      </PopoverContent>
    </Popover>
  );
}

// https://ui.shadcn.com/docs/ai-elements/radix/context
export function ContextUsageIndicator({
  usage,
  sessionUsage,
  onCompact,
  canCompact = false,
}: {
  usage?: ContextUsage;
  sessionUsage?: SessionUsage;
  onCompact?: () => void;
  canCompact?: boolean;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const pinned = useRef(false);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const headingId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => () => clearTimeout(closeTimer.current), []);
  const { percent, progress, warning, critical } = getContextUsageMetrics(usage);
  const enter = () => { clearTimeout(closeTimer.current); setOpen(true); };
  const leave = () => {
    clearTimeout(closeTimer.current);
    if (!pinned.current) closeTimer.current = setTimeout(() => setOpen(false), 180);
  };
  const changeOpen = (value: boolean) => {
    clearTimeout(closeTimer.current);
    pinned.current = value;
    setOpen(value);
  };
  return <Popover open={open} onOpenChange={changeOpen}>
    <PopoverTrigger asChild>
      <InputGroupButton ref={trigger} size="sm" className={cn("h-7 shrink-0 gap-1.5 rounded-full px-2 text-xs font-normal text-muted-foreground tabular-nums hover:text-foreground",
        open && "bg-accent text-foreground",
        warning && "bg-status-warning-bg text-status-warning hover:text-status-warning",
        critical && "bg-status-danger-bg text-status-danger hover:text-status-danger")}
        aria-label={t("sessions:context.open", { percent })} aria-haspopup="dialog" aria-expanded={open}
        onPointerEnter={event => { if (event.pointerType === "mouse") enter(); }} onPointerLeave={leave}
        onClick={event => { event.preventDefault(); if (open && pinned.current) changeOpen(false); else changeOpen(true); }}>
        <ContextUsageRing progress={progress} warning={warning} critical={critical} />
        {percent}
      </InputGroupButton>
    </PopoverTrigger>
      <PopoverContent side="top" align="end" sideOffset={8} collisionPadding={12}
        aria-labelledby={headingId}
        onPointerEnter={enter} onPointerLeave={leave}
        onOpenAutoFocus={event => event.preventDefault()}
        onCloseAutoFocus={event => { event.preventDefault(); if (pinned.current) trigger.current?.focus(); }}
        onEscapeKeyDown={() => { pinned.current = false; trigger.current?.focus(); }}
        className="w-76 max-w-[calc(100vw-24px)] rounded-2xl p-4">
        <ContextUsageDetails
          usage={usage}
          sessionUsage={sessionUsage}
          canCompact={canCompact}
          headingId={headingId}
          onCompact={onCompact ? () => {
            changeOpen(false);
            onCompact();
          } : undefined}
        />
      </PopoverContent>
  </Popover>;
}
