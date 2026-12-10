import { useEffect, useId, useRef, useState } from "react";
import { AlertCircle, AlertTriangle, LoaderCircle, Minimize2, Zap } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Button } from "@/components/ui/button";
import { InputGroupButton } from "@/components/ui/input-group";
import type { ContextUsage, SessionUsage } from "./api";
import { useTranslation } from "@/i18n/react";
import { cn } from "@/lib/utils";

const categories = [
  { key: "system", color: "bg-foreground/30" },
  { key: "tools", color: "bg-foreground/55" },
  { key: "summary", color: "bg-foreground/75" },
  { key: "messages", color: "bg-foreground" },
] as const;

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
  const tokens = usage?.tokens;
  const limit = usage?.contextWindow;
  const ratio = tokens && limit ? tokens.total / limit : undefined;
  const percent = ratio === undefined ? "—" : `${Math.round(ratio * 100)}%`;
  const progress = Math.min(1, ratio ?? 0);
  const critical = ratio !== undefined && ratio >= 0.9;
  const warning = ratio !== undefined && ratio >= 0.75 && !critical;
  const compaction = usage?.compaction;
  const microcompaction = usage?.microcompaction;
  const hasMicrocompaction = Boolean(microcompaction && microcompaction.prunedCount > 0);
  const isCompacting = compaction?.status === "start";
  const hasCompactionDelta = compaction?.status === "end"
    && compaction.before !== undefined
    && compaction.after !== undefined;
  const savedPercent = hasCompactionDelta && compaction.before! > 0
    ? Math.max(0, Math.round(((compaction.before! - compaction.after!) / compaction.before!) * 100))
    : 0;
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
      <InputGroupButton ref={trigger} size="sm" className={cn("h-7.5 shrink-0 gap-1.5 rounded-full px-2.5 text-xs font-normal text-muted-foreground tabular-nums hover:text-foreground",
        open && "bg-accent text-foreground",
        warning && "bg-status-warning-bg text-status-warning hover:text-status-warning",
        critical && "bg-status-danger-bg text-status-danger hover:text-status-danger")}
        aria-label={t("sessions:context.open", { percent })} aria-haspopup="dialog" aria-expanded={open}
        onPointerEnter={event => { if (event.pointerType === "mouse") enter(); }} onPointerLeave={leave}
        onClick={event => { event.preventDefault(); if (open && pinned.current) changeOpen(false); else changeOpen(true); }}>
        {critical ? <AlertCircle className="size-3.5 shrink-0" aria-hidden="true" /> : warning ? <AlertTriangle className="size-3.5 shrink-0" aria-hidden="true" /> : (
          <svg viewBox="0 0 20 20" className="size-4 shrink-0" fill="none" aria-hidden="true">
            <circle cx="10" cy="10" r="7.5" stroke="currentColor" strokeWidth="2" className="opacity-20" />
            <circle cx="10" cy="10" r="7.5" stroke="currentColor" strokeWidth="2" pathLength="100"
              strokeDasharray={`${progress * 100} 100`} strokeLinecap="round" transform="rotate(-90 10 10)" />
          </svg>
        )}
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
        <div className="flex items-baseline justify-between gap-3 text-[0.8125rem]">
          <h2 id={headingId} className="flex flex-wrap items-baseline gap-1.5 font-medium text-foreground">
            <span>{t("sessions:context.used")}</span>
            <span className="font-normal text-muted-foreground tabular-nums">{percent}</span>
            {critical && <span className="rounded-md bg-status-danger-bg px-1.5 py-0.5 text-[0.6875rem] leading-none font-medium text-status-danger">{t("sessions:context.tierCritical")}</span>}
            {warning && <span className="rounded-md bg-status-warning-bg px-1.5 py-0.5 text-[0.6875rem] leading-none font-medium text-status-warning">{t("sessions:context.tierWarning")}</span>}
          </h2>
          <span className="shrink-0 font-mono text-xs text-muted-foreground tabular-nums">{tokens ? `~${formatTokens(tokens.total)}` : "—"} / {limit ? formatTokens(limit) : "—"}</span>
        </div>
        <div className="my-3 flex h-1.5 overflow-hidden rounded-full bg-muted" role={ratio === undefined ? undefined : "progressbar"}
          aria-label={t("sessions:context.used")} aria-valuemin={0} aria-valuemax={100}
          aria-valuenow={ratio === undefined ? undefined : Math.round(progress * 100)} aria-valuetext={percent}>
          {tokens && limit && categories.map(({ key, color }) => <span key={key} className={cn("h-full shrink-0", color)}
            style={{ width: `${(tokens[key] ?? 0) / Math.max(limit, tokens.total) * 100}%` }} />)}
        </div>
        <dl className="space-y-1.5 text-xs">
          {categories.map(({ key, color }) => <div key={key} className="flex items-center justify-between gap-4">
            <dt className="flex items-center gap-2 text-muted-foreground"><span className={cn("size-2 shrink-0 rounded-[2px]", color)} aria-hidden="true" />{t(`sessions:context.${key}`)}</dt>
            <dd className="font-mono text-xs text-foreground tabular-nums">{tokens ? `~${formatTokens(tokens[key] ?? 0)}` : "—"}</dd>
          </div>)}
        </dl>
        {sessionUsage && (sessionUsage.totalTokens > 0 || sessionUsage.turns > 0) && (
          <div className="mt-3 space-y-1 border-t border-separator pt-2.5 text-xs">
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
        {(isCompacting || hasCompactionDelta || hasMicrocompaction || compaction?.status === "failed" || usage?.inputBudget !== undefined || onCompact) && (
          <div className="mt-3 space-y-1.5 border-t border-separator pt-2.5 text-xs leading-[1.45] text-muted-foreground">
            {isCompacting && <p role="status">{t("sessions:context.compacting")}</p>}
            {hasMicrocompaction && (
              <p className="font-mono tabular-nums">
                {t("sessions:context.microcompacted", {
                  count: microcompaction!.prunedCount,
                  saved: formatTokens(microcompaction!.savedTokens),
                })}
              </p>
            )}
            {hasCompactionDelta && (
              <p className="font-mono tabular-nums">
                {t("sessions:context.compactedDelta", {
                  before: formatTokens(compaction.before!),
                  after: formatTokens(compaction.after!),
                  percent: savedPercent,
                })}
              </p>
            )}
            {compaction?.status === "failed" && (
              <p role="status" className="text-status-danger">{t("sessions:context.compactionFailed")}</p>
            )}
            {usage?.inputBudget !== undefined && <p className="tabular-nums">
              {t("sessions:context.budget", { input: formatTokens(usage.inputBudget), output: formatTokens(usage.maxOutputTokens ?? 0) })}
            </p>}
            {onCompact && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="mt-1 h-7.5 w-full justify-center gap-1.5 rounded-lg text-xs font-medium"
                disabled={!canCompact || isCompacting || limit === undefined}
                onClick={() => {
                  changeOpen(false);
                  onCompact();
                }}
              >
                {isCompacting
                  ? <LoaderCircle className="size-3.5 shrink-0 motion-safe:animate-spin" aria-hidden="true" />
                  : <Minimize2 className="size-3.5 shrink-0" aria-hidden="true" />}
                {isCompacting ? t("sessions:context.compactingAction") : t("sessions:context.compactAction")}
              </Button>
            )}
          </div>
        )}
      </PopoverContent>
  </Popover>;
}
