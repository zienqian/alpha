import { useState } from "react";
import { Brain, Check, ChevronDown, ChevronRight, CornerDownRight, LoaderCircle, RefreshCw, ShieldAlert, Wrench, XCircle } from "lucide-react";
import { Markdown } from "@/components/markdown";
import { useTranslation } from "@/i18n/react";
import { cn } from "@/lib/utils";
import type { TeamActiveActivity, TeamActorToolStep, TeamChannelStage, TeamEmployeeRecord } from "./api";
import { formatElapsedCompact } from "./channel-helpers";
import { TeamAvatar } from "./team-avatar";

function formatStepDuration(ms?: number): string {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return "";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

export function ToolStepList({ steps }: { readonly steps: readonly TeamActorToolStep[] }) {
  if (steps.length === 0) return null;
  return (
    <ul className="mt-1.5 space-y-1 border-t border-border/60 pt-1.5 font-mono text-[11px] text-muted-foreground">
      {steps.map(step => (
        <li key={step.id} className="flex items-center gap-1.5">
          {step.status === "running" ? (
            <LoaderCircle className="size-3 shrink-0 text-foreground/75 motion-safe:animate-spin" aria-hidden="true" />
          ) : step.status === "failed" ? (
            <XCircle className="size-3 shrink-0 text-status-danger" aria-hidden="true" />
          ) : (
            <Check className="size-3 shrink-0 text-status-success" aria-hidden="true" />
          )}
          <span className="shrink-0 font-medium text-foreground/85">{step.name}</span>
          {step.detail && (
            <span className="min-w-0 flex-1 truncate text-muted-foreground/85">{step.detail}</span>
          )}
          {step.durationMs !== undefined && step.status !== "running" && (
            <span className="ml-auto shrink-0 tabular-nums text-[10px] text-muted-foreground/70">
              {formatStepDuration(step.durationMs)}
            </span>
          )}
        </li>
      ))}
    </ul>
  );
}

function resolveStageLabel(t: (key: string) => string, stage?: TeamChannelStage): string | undefined {
  switch (stage) {
    case "survey": return t("workspace:teamsStageSurvey");
    case "discuss": return t("workspace:teamsStageDiscuss");
    case "implement": return t("workspace:teamsStageImplement");
    case "qa": return t("workspace:teamsStageQa");
    case "fix": return t("workspace:teamsStageFix");
    case "race": return t("workspace:teamsStageRace");
    case "deliver": return t("workspace:teamsStageDeliver");
    case "reply": return t("workspace:teamsStageReply");
    case "conflict_fix": return t("workspace:teamsStageConflictFix");
    case "pr_review": return t("workspace:teamsStagePrReview");
    case "route": return t("workspace:teamsStageRoute");
    case "handoff": return t("workspace:teamsStageHandoff");
    default: return undefined;
  }
}

export function ChannelLiveStream({
  activities,
  members,
  nowMs,
  onOpenEmployee,
  compact = false,
}: {
  readonly activities: readonly TeamActiveActivity[];
  readonly members: readonly TeamEmployeeRecord[];
  readonly nowMs: number;
  readonly onOpenEmployee?: (employeeId: string) => void;
  readonly compact?: boolean;
}) {
  const { t } = useTranslation();
  const [expandedTools, setExpandedTools] = useState<Record<string, boolean>>({});

  if (activities.length === 0) return null;

  const isParallel = activities.length > 1;

  return (
    <div className="space-y-2.5" role="status" aria-live="polite">
      {isParallel && (
        <div className="flex items-center justify-center">
          <div className="inline-flex items-center gap-2 rounded-full border border-border/80 bg-muted/50 px-3 py-1 text-[11px] text-muted-foreground">
            <span className="flex items-center -space-x-1">
              {activities.slice(0, 4).map((act, idx) => {
                const emp = members.find(m => m.id === act.employeeId);
                return (
                  <span key={act.runId ?? `${act.employeeId}-${idx}`} className="rounded-full ring-1 ring-background">
                    <TeamAvatar
                      initial={act.employeeInitial ?? emp?.initial ?? act.employeeId.slice(0, 1)}
                      tone={act.employeeTone ?? emp?.avatarTone ?? "sky"}
                      size="xs"
                    />
                  </span>
                );
              })}
            </span>
            <span className="size-1.5 rounded-full bg-status-success motion-safe:animate-pulse" aria-hidden="true" />
            <span className="font-medium text-foreground/85">
              {t("workspace:teamsChannelParallelWorking", { count: activities.length })}
            </span>
          </div>
        </div>
      )}

      {activities.map((activity, idx) => {
        const emp = members.find(m => m.id === activity.employeeId);
        const key = activity.runId ?? `${activity.employeeId}-${idx}`;
        const name = activity.employeeName ?? emp?.name ?? activity.employeeId;
        const role = activity.employeeRole ?? emp?.role;
        const initial = activity.employeeInitial ?? emp?.initial ?? name.slice(0, 1);
        const tone = activity.employeeTone ?? emp?.avatarTone ?? "sky";
        const stageText = resolveStageLabel(t, activity.stage);
        const elapsedText = activity.startedAt ? formatElapsedCompact(activity.startedAt, nowMs) : "";
        const hasTools = (activity.recentTools?.length ?? 0) > 0;
        const toolsOpen = Boolean(expandedTools[key]);
        const hasStreamText = Boolean(activity.streamText?.trim());
        const waitingApproval = activity.phase === "waiting_approval";

        return (
          <div key={key} className={cn("flex items-end gap-2.5", compact && "items-start")}>
            {!compact && (
              <button
                type="button"
                onClick={() => onOpenEmployee?.(activity.employeeId)}
                className="relative shrink-0"
              >
                <TeamAvatar initial={initial} tone={tone} size="md" />
                <span
                  aria-hidden="true"
                  className={cn(
                    "absolute -bottom-0.5 -right-0.5 size-2.5 rounded-full ring-2 ring-background",
                    waitingApproval ? "bg-status-warning" : "bg-status-success motion-safe:animate-pulse",
                  )}
                />
              </button>
            )}

            <div className={cn("flex min-w-0 flex-col items-start gap-1", compact ? "max-w-[88%]" : "max-w-[82%]")}>
              {!compact && (
                <div className="flex flex-wrap items-center gap-1.5 pl-1">
                  <span className="text-[11.5px] font-medium text-foreground/90">{name}</span>
                  {role && <span className="text-[10.5px] text-muted-foreground/80">{role}</span>}
                  {stageText && (
                    <span className="rounded-md bg-muted px-1.5 py-px text-[10px] font-medium text-foreground/80">
                      {stageText}
                    </span>
                  )}
                  {elapsedText && (
                    <span className="font-mono text-[10px] tabular-nums text-muted-foreground/75">
                      {elapsedText}
                    </span>
                  )}
                </div>
              )}

              <div className="min-w-[200px] max-w-full rounded-[18px] rounded-bl-[6px] border border-border/75 bg-muted/55 px-3.5 py-2.5 text-[13px] leading-[1.56] text-foreground dark:bg-muted/45">
                {hasStreamText ? (
                  <div className="prose-sm break-words">
                    <Markdown>{activity.streamText ?? ""}</Markdown>
                    <span
                      aria-hidden="true"
                      className="ml-0.5 inline-block h-3.5 w-1.5 align-middle rounded-xs bg-foreground/65 motion-safe:animate-pulse"
                    />
                  </div>
                ) : (
                  <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                    {waitingApproval ? (
                      <>
                        <ShieldAlert className="size-3.5 shrink-0 text-status-warning" aria-hidden="true" />
                        <span className="font-medium text-status-warning">
                          {t("workspace:teamsChannelWaitingApproval", { name })}
                        </span>
                      </>
                    ) : activity.phase === "thinking" && (activity.thinkingBytes ?? 0) > 0 ? (
                      <>
                        <Brain className="size-3.5 shrink-0 text-foreground/75 motion-safe:animate-pulse" aria-hidden="true" />
                        <span className="font-medium text-foreground/85">
                          {t("workspace:teamsChannelThinkingBytes", {
                            kb: Math.max(0.1, (activity.thinkingBytes ?? 0) / 1024).toFixed(1),
                          })}
                        </span>
                      </>
                    ) : (
                      <>
                        <span className="size-1.5 shrink-0 rounded-full bg-foreground/70 motion-safe:animate-pulse" aria-hidden="true" />
                        <span className="font-medium text-foreground/85">
                          {t("workspace:teamsChannelActorWorking", { name })}
                        </span>
                      </>
                    )}
                    {compact && elapsedText && (
                      <span className="ml-auto font-mono text-[10.5px] tabular-nums text-muted-foreground">
                        {elapsedText}
                      </span>
                    )}
                  </div>
                )}

                {activity.retryInfo && (
                  <div className="mt-1.5 inline-flex items-center gap-1.5 rounded-md border border-status-warning-border bg-status-warning-bg/70 px-2 py-0.5 font-mono text-[10.5px] text-status-warning">
                    <RefreshCw className="size-2.5 shrink-0 motion-safe:animate-spin" aria-hidden="true" />
                    <span>
                      {t("workspace:teamsChannelRetryStatus", {
                        attempt: activity.retryInfo.attempt,
                        max: activity.retryInfo.maxAttempts,
                        code: activity.retryInfo.errorCode,
                      })}
                    </span>
                  </div>
                )}

                {activity.lastSteerNote && (
                  <div className="mt-1.5 flex items-center gap-1.5 rounded-md bg-background/80 px-2 py-0.5 text-[11px] text-muted-foreground">
                    <CornerDownRight className="size-2.5 shrink-0 text-foreground/70" aria-hidden="true" />
                    <span className="truncate">
                      {t("workspace:teamsChannelSteerReceived", { note: activity.lastSteerNote })}
                    </span>
                  </div>
                )}

                {(activity.toolName || activity.toolCount > 0) && (
                  <div className="mt-2 flex flex-wrap items-center gap-1.5">
                    {activity.toolName && (
                      <span className="inline-flex min-w-0 max-w-full items-center gap-1 rounded-md border border-border/80 bg-background px-1.5 py-0.5 font-mono text-[10.5px] text-foreground">
                        <Wrench className="size-2.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                        <span className="truncate">
                          {activity.toolName}
                          {activity.toolDetail ? `: ${activity.toolDetail}` : ""}
                        </span>
                      </span>
                    )}
                    {activity.toolCount > 0 && (
                      <button
                        type="button"
                        disabled={!hasTools}
                        onClick={() => hasTools && setExpandedTools(prev => ({ ...prev, [key]: !prev[key] }))}
                        className={cn(
                          "inline-flex items-center gap-0.5 rounded-md bg-background/70 px-1.5 py-0.5 font-mono text-[10.5px] tabular-nums text-muted-foreground transition-colors",
                          hasTools && "hover:bg-background hover:text-foreground",
                        )}
                      >
                        {hasTools && (toolsOpen
                          ? <ChevronDown className="size-2.5 shrink-0" aria-hidden="true" />
                          : <ChevronRight className="size-2.5 shrink-0" aria-hidden="true" />)}
                        <span>{t("workspace:teamsChannelToolCount", { count: activity.toolCount })}</span>
                      </button>
                    )}
                  </div>
                )}

                {toolsOpen && activity.recentTools && <ToolStepList steps={activity.recentTools} />}
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}
