import { useEffect, useRef, useState } from "react";
import { AnimatePresence, useReducedMotion } from "motion/react";
import * as m from "motion/react-m";
import {
  Hand,
  LoaderCircle,
  Maximize2,
  Mic,
  MicOff,
  Minimize2,
  PhoneOff,
  SlidersHorizontal,
  Sparkles,
} from "lucide-react";
import { useTranslation } from "@/i18n/react";
import { exitTransition } from "@/lib/motion";
import { cn } from "@/lib/utils";
import { AlfiAvatar } from "../alfi-avatar";
import type { PersonalActiveTaskSummary } from "../api";
import type { AlfiCallController, AlfiCallPhase } from "./use-alfi-call";

function formatDuration(seconds: number): string {
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

function ActiveCallTimer({ className }: { readonly className?: string }) {
  const [elapsedSeconds, setElapsedSeconds] = useState(0);

  useEffect(() => {
    const startedAt = Date.now();
    const timer = window.setInterval(() => {
      setElapsedSeconds(Math.floor((Date.now() - startedAt) / 1000));
    }, 1000);
    return () => window.clearInterval(timer);
  }, []);

  return <span className={className}>{formatDuration(elapsedSeconds)}</span>;
}

function CallTimer({ active, className }: { readonly active: boolean; readonly className?: string }) {
  if (!active) return <span className={className}>{formatDuration(0)}</span>;
  return <ActiveCallTimer className={className} />;
}

function usePhaseLabel(
  phase: AlfiCallPhase,
  muted: boolean,
  activityHint?: string,
  hasStreamingText?: boolean,
): string {
  const { t } = useTranslation();
  if (muted && phase !== "speaking" && phase !== "responding" && phase !== "thinking") {
    return t("workspace:alfiVoiceStatusMuted");
  }
  switch (phase) {
    case "connecting": return t("workspace:alfiVoiceStatusConnecting");
    case "calibrating": return t("workspace:alfiVoiceStatusCalibrating");
    case "user_speaking": return t("workspace:alfiVoiceStatusUserSpeaking");
    case "transcribing": return t("workspace:alfiVoiceStatusTranscribing");
    case "responding": return hasStreamingText ? t("workspace:alfiVoiceStatusSpeaking") : t("workspace:alfiVoiceStatusResponding");
    case "thinking": return activityHint || t("workspace:alfiVoiceStatusThinking");
    case "speaking": return t("workspace:alfiVoiceStatusSpeaking");
    default: return t("workspace:alfiVoiceStatusListening");
  }
}

export function AlfiCallExpandedOverlay({
  call,
  activeTasks,
}: {
  readonly call: AlfiCallController;
  readonly activeTasks: readonly PersonalActiveTaskSummary[];
}) {
  const { t } = useTranslation();
  const reducedMotion = useReducedMotion();
  const hasStreamingText = Boolean(call.streamingSubtitle);
  const phaseLabel = usePhaseLabel(call.phase, call.muted, call.activityHint, hasStreamingText);
  const activeTtsModel = call.voiceState?.models?.find(m => m.id === call.voiceState?.settings?.ttsModelId);
  const runningTasks = activeTasks.filter(task => task.status === "running" || task.status === "queued");
  const isSpeaking = call.phase === "speaking";
  const isResponding = call.phase === "responding";
  const isUserSpeaking = call.phase === "user_speaking";
  const canInterrupt = isSpeaking || isResponding || call.phase === "thinking";

  const innerRingRef = useRef<HTMLSpanElement>(null);
  const outerRingRef = useRef<HTMLSpanElement>(null);
  const phaseRef = useRef(call.phase);
  phaseRef.current = call.phase;

  const { subscribeLevels, setExpanded } = call;

  // Allow Escape to smoothly collapse the call overlay back to chat without hanging up.
  useEffect(() => {
    if (!call.callActive || !call.expanded || call.setupOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setExpanded(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [call.callActive, call.expanded, call.setupOpen, setExpanded]);

  // Mutate ring scale directly on the DOM so live audio levels never re-render AlfiPage.
  useEffect(() => {
    if (!call.callActive || !call.expanded || reducedMotion) return;
    return subscribeLevels((inLevel, outLevel) => {
      const energy = phaseRef.current === "speaking" ? outLevel : inLevel;
      const innerScale = 1 + Math.min(0.42, energy * 0.52);
      const outerScale = 1.14 + Math.min(0.5, energy * 0.68);
      if (innerRingRef.current) innerRingRef.current.style.transform = `scale(${innerScale.toFixed(3)})`;
      if (outerRingRef.current) outerRingRef.current.style.transform = `scale(${outerScale.toFixed(3)})`;
    });
  }, [subscribeLevels, call.callActive, call.expanded, reducedMotion]);

  return (
    <AnimatePresence>
      {call.callActive && call.expanded && (
        <m.div
          key="alfi-call-expanded"
          role="region"
          aria-label={t("workspace:alfiVoiceCallRegion")}
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0, transition: exitTransition }}
          transition={{ duration: 0.16, ease: "easeOut" }}
          className="absolute inset-0 z-30 flex flex-col justify-between bg-background px-5 py-4 sm:px-8 sm:py-6"
        >
          {/* Top call bar — clean & unobtrusive */}
          <div className="mx-auto flex w-full max-w-[720px] items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-2.5 text-xs">
              <span className="relative flex size-2 shrink-0">
                <span className="absolute inline-flex h-full w-full rounded-full bg-status-success opacity-60 motion-safe:animate-ping" />
                <span className="relative inline-flex size-2 rounded-full bg-status-success" />
              </span>
              <CallTimer active={call.callActive} className="font-medium text-foreground tabular-nums" />
              {call.warmingUp ? (
                <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                  <span aria-hidden="true">·</span>
                  <LoaderCircle className="size-3 motion-safe:animate-spin" aria-hidden="true" />
                  <span>{t("workspace:alfiVoiceWarmingUp")}</span>
                </span>
              ) : activeTtsModel ? (
                <span className="hidden truncate text-muted-foreground sm:inline">
                  · {t("workspace:alfiVoiceLocalTag")}
                </span>
              ) : null}
            </div>

            <button
              type="button"
              onClick={() => call.setExpanded(false)}
              className="inline-flex shrink-0 items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
            >
              <Minimize2 className="size-3.5" aria-hidden="true" />
              <span>{t("workspace:alfiVoiceCollapseToChat")}</span>
            </button>
          </div>

          {/* Center voice orb + clean open typography */}
          <div className="mx-auto flex w-full max-w-[520px] flex-1 flex-col items-center justify-center gap-7 py-6 text-center">
            <div className="relative flex size-48 items-center justify-center">
              <span
                ref={outerRingRef}
                aria-hidden="true"
                className={cn(
                  "pointer-events-none absolute inset-2 rounded-full blur-xl transition-[transform,background-color] duration-120 ease-out will-change-transform",
                  isSpeaking
                    ? "bg-foreground/12"
                    : isResponding
                      ? "bg-foreground/9 motion-safe:animate-pulse"
                      : isUserSpeaking
                        ? "bg-status-success/18"
                        : "bg-foreground/[0.045]",
                )}
              />
              <span
                ref={innerRingRef}
                aria-hidden="true"
                className={cn(
                  "pointer-events-none absolute inset-7 rounded-full border transition-[transform,background-color,border-color] duration-75 ease-out will-change-transform",
                  isSpeaking
                    ? "border-foreground/15 bg-foreground/[0.08]"
                    : isResponding
                      ? "border-foreground/12 bg-foreground/[0.06] motion-safe:animate-pulse"
                      : isUserSpeaking
                        ? "border-status-success/30 bg-status-success/12"
                        : "border-border/80 bg-muted/45",
                )}
              />
              <div className="relative flex size-24 items-center justify-center rounded-full border border-border bg-card shadow-[0_8px_28px_-8px_oklch(0_0_0/0.18)] dark:shadow-[0_8px_32px_-8px_oklch(0_0_0/0.55)]">
                <AlfiAvatar
                  active={isSpeaking || isResponding || call.phase === "thinking" || call.phase === "transcribing"}
                  className="h-[52px] w-[58px]"
                />
              </div>
            </div>

            <div className="space-y-2.5">
              <div className="inline-flex items-center justify-center gap-2 text-[0.9375rem] font-medium tracking-[-0.015em] text-foreground">
                {(call.phase === "transcribing" || call.phase === "connecting" || call.phase === "calibrating") && (
                  <LoaderCircle className="size-4 text-muted-foreground motion-safe:animate-spin" aria-hidden="true" />
                )}
                <span>{phaseLabel}</span>
              </div>

              <div className="min-h-[44px] max-w-[420px] px-2">
                {call.liveSubtitle ? (
                  <p className="text-[15px] leading-relaxed font-normal text-foreground">
                    {call.liveSubtitle}
                  </p>
                ) : call.streamingSubtitle ? (
                  <p className="text-[15px] leading-relaxed font-normal text-foreground/85">
                    {call.streamingSubtitle}
                  </p>
                ) : call.lastUserTranscript ? (
                  <p className="text-sm leading-relaxed text-muted-foreground">
                    “{call.lastUserTranscript}”
                  </p>
                ) : (
                  <p className="text-xs leading-[1.6] text-muted-foreground">
                    {t("workspace:alfiVoiceCallHint")}
                  </p>
                )}
              </div>

              {call.callError && (
                <p role="alert" className="text-xs text-status-danger">
                  {call.callError}
                </p>
              )}
            </div>

            {(call.slowBrainGoal || runningTasks.length > 0) && (
              <div className="flex flex-wrap items-center justify-center gap-1.5">
                {call.slowBrainGoal && (
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-border/80 bg-muted/55 px-3 py-1 text-xs text-foreground/85">
                    <span className="size-1.5 rounded-full bg-emerald-500 motion-safe:animate-pulse" aria-hidden="true" />
                    <span className="max-w-[240px] truncate">{call.activityHint || call.slowBrainGoal}</span>
                  </span>
                )}
                {runningTasks.slice(0, 3).map(task => (
                  <span
                    key={task.id}
                    className="inline-flex items-center gap-1.5 rounded-full border border-border/80 bg-muted/40 px-3 py-1 text-xs text-muted-foreground"
                  >
                    <Sparkles className="size-3 text-foreground/75" aria-hidden="true" />
                    <span className="max-w-[200px] truncate">{task.title}</span>
                  </span>
                ))}
              </div>
            )}
          </div>

          {/* Bottom labeled circular call controls */}
          <div className="mx-auto flex w-full max-w-[460px] items-start justify-center gap-5 pb-2">
            <div className="flex flex-col items-center gap-2">
              <button
                type="button"
                onClick={call.toggleMute}
                aria-label={call.muted ? t("workspace:alfiVoiceUnmute") : t("workspace:alfiVoiceMute")}
                className={cn(
                  "inline-flex size-12 items-center justify-center rounded-full border transition-[background-color,color,transform] duration-150 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring enabled:active:scale-[0.95]",
                  call.muted
                    ? "border-status-warning-border bg-status-warning-bg text-status-warning"
                    : "border-border bg-card text-foreground hover:bg-accent",
                )}
              >
                {call.muted ? <MicOff className="size-5" aria-hidden="true" /> : <Mic className="size-5" aria-hidden="true" />}
              </button>
              <span className="text-[0.6875rem] text-muted-foreground">
                {call.muted ? t("workspace:alfiVoiceUnmute") : t("workspace:alfiVoiceMute")}
              </span>
            </div>

            <div className="flex flex-col items-center gap-2">
              <button
                type="button"
                onClick={call.interruptAlfi}
                disabled={!canInterrupt}
                aria-label={t("workspace:alfiVoiceInterrupt")}
                className="inline-flex size-12 items-center justify-center rounded-full border border-border bg-card text-foreground transition-[background-color,color,opacity,transform] duration-150 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring enabled:hover:bg-accent enabled:active:scale-[0.95] disabled:opacity-35"
              >
                <Hand className="size-5" aria-hidden="true" />
              </button>
              <span className={cn("text-[0.6875rem] text-muted-foreground", !canInterrupt && "opacity-45")}>
                {t("workspace:alfiVoiceActionInterrupt")}
              </span>
            </div>

            <div className="flex flex-col items-center gap-2">
              <button
                type="button"
                onClick={() => call.setSetupOpen(true)}
                aria-label={t("workspace:alfiVoiceSettings")}
                className="inline-flex size-12 items-center justify-center rounded-full border border-border bg-card text-foreground transition-[background-color,transform] duration-150 hover:bg-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring active:scale-[0.95]"
              >
                <SlidersHorizontal className="size-5" aria-hidden="true" />
              </button>
              <span className="text-[0.6875rem] text-muted-foreground">
                {t("workspace:alfiVoiceActionSettings")}
              </span>
            </div>

            <div className="flex flex-col items-center gap-2">
              <button
                type="button"
                onClick={call.endCall}
                aria-label={t("workspace:alfiVoiceHangUp")}
                className="inline-flex size-12 items-center justify-center rounded-full bg-destructive text-destructive-foreground shadow-xs transition-[background-color,transform] duration-150 hover:bg-destructive/90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring active:scale-[0.95]"
              >
                <PhoneOff className="size-5" aria-hidden="true" />
              </button>
              <span className="text-[0.6875rem] text-muted-foreground">
                {t("workspace:alfiVoiceActionHangUp")}
              </span>
            </div>
          </div>
        </m.div>
      )}
    </AnimatePresence>
  );
}

const MINI_BAR_MULTIPLIERS = [0.55, 1, 0.7] as const;

export function AlfiCallDockedBar({ call }: { readonly call: AlfiCallController }) {
  const { t } = useTranslation();
  const phaseLabel = usePhaseLabel(call.phase, call.muted, call.activityHint, Boolean(call.streamingSubtitle));
  const dockedText = call.liveSubtitle || call.streamingSubtitle || phaseLabel;
  const canInterrupt = call.phase === "speaking" || call.phase === "responding" || call.phase === "thinking";
  const barRefs = useRef<Array<HTMLSpanElement | null>>([]);
  const phaseRef = useRef(call.phase);
  phaseRef.current = call.phase;

  const { subscribeLevels } = call;

  useEffect(() => {
    if (!call.callActive || call.expanded) return;
    return subscribeLevels((inLevel, outLevel) => {
      const energy = phaseRef.current === "speaking" ? outLevel : inLevel;
      MINI_BAR_MULTIPLIERS.forEach((mult, idx) => {
        const el = barRefs.current[idx];
        if (el) el.style.height = `${Math.max(4, Math.min(14, Math.round(4 + energy * 11 * mult)))}px`;
      });
    });
  }, [subscribeLevels, call.callActive, call.expanded]);

  return (
    <AnimatePresence>
      {call.callActive && !call.expanded && (
        <m.div
          key="alfi-call-docked"
          initial={{ opacity: 0, y: 8, scale: 0.98 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          exit={{ opacity: 0, y: 6, scale: 0.98, transition: exitTransition }}
          transition={{ duration: 0.16, ease: "easeOut" }}
          className="mx-auto mb-2.5 flex w-full max-w-[620px] items-center justify-between gap-2.5 rounded-full border border-border/80 bg-popover/96 ps-3.5 pe-2 py-1.5 shadow-(--shadow-overlay) backdrop-blur-md"
        >
          <button
            type="button"
            onClick={() => call.setExpanded(true)}
            className="flex min-w-0 flex-1 items-center gap-2.5 rounded-full text-start focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          >
            <span className="relative flex size-2 shrink-0">
              <span className="absolute inline-flex h-full w-full rounded-full bg-status-success opacity-65 motion-safe:animate-ping" />
              <span className="relative inline-flex size-2 rounded-full bg-status-success" />
            </span>

            {/* Live mini voice level bars */}
            <span className="flex h-3.5 items-center gap-[2px]" aria-hidden="true">
              {MINI_BAR_MULTIPLIERS.map((_, idx) => (
                <span
                  key={idx}
                  ref={node => { barRefs.current[idx] = node; }}
                  className={cn(
                    "h-1 w-[2.5px] rounded-full transition-[height] duration-75",
                    call.phase === "speaking" || call.phase === "responding" ? "bg-foreground" : "bg-status-success",
                  )}
                />
              ))}
            </span>

            <span className="truncate text-xs font-medium text-foreground">{dockedText}</span>
            <CallTimer active={call.callActive} className="shrink-0 text-[0.6875rem] text-muted-foreground tabular-nums" />
          </button>

          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              onClick={call.toggleMute}
              aria-label={call.muted ? t("workspace:alfiVoiceUnmute") : t("workspace:alfiVoiceMute")}
              title={call.muted ? t("workspace:alfiVoiceUnmute") : t("workspace:alfiVoiceMute")}
              className={cn(
                "inline-flex size-7 items-center justify-center rounded-full transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring",
                call.muted
                  ? "bg-status-warning-bg text-status-warning"
                  : "text-muted-foreground hover:bg-accent hover:text-foreground",
              )}
            >
              {call.muted ? <MicOff className="size-3.5" aria-hidden="true" /> : <Mic className="size-3.5" aria-hidden="true" />}
            </button>

            {canInterrupt && (
              <button
                type="button"
                onClick={call.interruptAlfi}
                aria-label={t("workspace:alfiVoiceInterrupt")}
                title={t("workspace:alfiVoiceInterrupt")}
                className="inline-flex size-7 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring"
              >
                <Hand className="size-3.5" aria-hidden="true" />
              </button>
            )}

            <button
              type="button"
              onClick={() => call.setExpanded(true)}
              aria-label={t("workspace:alfiVoiceExpand")}
              title={t("workspace:alfiVoiceExpand")}
              className="inline-flex size-7 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring"
            >
              <Maximize2 className="size-3.5" aria-hidden="true" />
            </button>

            <button
              type="button"
              onClick={call.endCall}
              aria-label={t("workspace:alfiVoiceHangUp")}
              title={t("workspace:alfiVoiceHangUp")}
              className="inline-flex size-7 items-center justify-center rounded-full bg-destructive text-destructive-foreground transition-colors hover:bg-destructive/90 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring"
            >
              <PhoneOff className="size-3.5" aria-hidden="true" />
            </button>
          </div>
        </m.div>
      )}
    </AnimatePresence>
  );
}
