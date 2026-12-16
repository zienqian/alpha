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

function CallTimer({ active, className }: { readonly active: boolean; readonly className?: string }) {
  const [elapsedSeconds, setElapsedSeconds] = useState(0);

  useEffect(() => {
    if (!active) {
      setElapsedSeconds(0);
      return;
    }
    const startedAt = Date.now();
    const timer = window.setInterval(() => {
      setElapsedSeconds(Math.floor((Date.now() - startedAt) / 1000));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [active]);

  return <span className={className}>{formatDuration(elapsedSeconds)}</span>;
}

function usePhaseLabel(phase: AlfiCallPhase, muted: boolean): string {
  const { t } = useTranslation();
  if (muted && phase !== "speaking" && phase !== "thinking") {
    return t("workspace:alfiVoiceStatusMuted");
  }
  switch (phase) {
    case "connecting": return t("workspace:alfiVoiceStatusConnecting");
    case "calibrating": return t("workspace:alfiVoiceStatusCalibrating");
    case "user_speaking": return t("workspace:alfiVoiceStatusUserSpeaking");
    case "transcribing": return t("workspace:alfiVoiceStatusTranscribing");
    case "thinking": return t("workspace:alfiVoiceStatusThinking");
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
  const phaseLabel = usePhaseLabel(call.phase, call.muted);
  const activeTtsModel = call.voiceState?.models?.find(m => m.id === call.voiceState?.settings?.ttsModelId);
  const runningTasks = activeTasks.filter(task => task.status === "running" || task.status === "queued");
  const isSpeaking = call.phase === "speaking";
  const isUserSpeaking = call.phase === "user_speaking";
  const canInterrupt = call.phase === "speaking" || call.phase === "thinking";

  const innerRingRef = useRef<HTMLSpanElement>(null);
  const outerRingRef = useRef<HTMLSpanElement>(null);
  const phaseRef = useRef(call.phase);
  phaseRef.current = call.phase;

  const { subscribeLevels } = call;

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
          {/* Top call bar */}
          <div className="mx-auto flex w-full max-w-[680px] items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <span className="relative flex size-2.5">
                <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-70" />
                <span className="relative inline-flex size-2.5 rounded-full bg-emerald-500" />
              </span>
              <CallTimer active={call.callActive} className="text-xs font-medium text-foreground tabular-nums" />
              {activeTtsModel && (
                <span className="hidden rounded-full bg-muted px-2.5 py-0.5 text-[11px] text-muted-foreground sm:inline-flex">
                  {activeTtsModel.name} · {t("workspace:alfiVoiceLocalTag")}
                </span>
              )}
            </div>

            <button
              type="button"
              onClick={() => call.setExpanded(false)}
              className="inline-flex items-center gap-1.5 rounded-full border border-border/80 bg-background px-3 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            >
              <Minimize2 className="size-3.5" aria-hidden="true" />
              {t("workspace:alfiVoiceCollapseToChat")}
            </button>
          </div>

          {/* Center voice orb + live captions */}
          <div className="mx-auto flex w-full max-w-[560px] flex-1 flex-col items-center justify-center gap-6 py-4 text-center">
            <div className="relative flex size-44 items-center justify-center">
              <span
                ref={outerRingRef}
                aria-hidden="true"
                className={cn(
                  "pointer-events-none absolute inset-4 rounded-full transition-[transform,background-color] duration-100 ease-out will-change-transform",
                  isSpeaking
                    ? "bg-[#0099f7]/12"
                    : isUserSpeaking
                      ? "bg-emerald-500/14"
                      : "bg-muted/70",
                )}
              />
              <span
                ref={innerRingRef}
                aria-hidden="true"
                className={cn(
                  "pointer-events-none absolute inset-8 rounded-full transition-[transform,background-color] duration-75 ease-out will-change-transform",
                  isSpeaking
                    ? "bg-[#0099f7]/20"
                    : isUserSpeaking
                      ? "bg-emerald-500/22"
                      : "bg-muted",
                )}
              />
              <div className="relative flex size-24 items-center justify-center rounded-full border border-border/60 bg-background shadow-sm">
                <AlfiAvatar
                  active={isSpeaking || call.phase === "thinking" || call.phase === "transcribing"}
                  className="h-[52px] w-[58px]"
                />
              </div>
            </div>

            <div className="space-y-2">
              <div className="inline-flex items-center gap-2 rounded-full bg-muted/75 px-3.5 py-1 text-xs font-medium text-foreground">
                {(call.phase === "thinking" || call.phase === "transcribing" || call.phase === "connecting" || call.phase === "calibrating") && (
                  <LoaderCircle className="size-3.5 animate-spin text-[#0099f7]" aria-hidden="true" />
                )}
                <span>{phaseLabel}</span>
              </div>

              <div className="min-h-[48px] max-w-[460px] px-2">
                {call.liveSubtitle ? (
                  <p className="text-[15px] leading-relaxed font-medium text-foreground">
                    {call.liveSubtitle}
                  </p>
                ) : call.lastUserTranscript ? (
                  <p className="text-sm leading-relaxed text-muted-foreground">
                    “{call.lastUserTranscript}”
                  </p>
                ) : (
                  <p className="text-xs leading-relaxed text-muted-foreground">
                    {t("workspace:alfiVoiceCallHint")}
                  </p>
                )}
              </div>

              {call.callError && (
                <p role="alert" className="text-xs text-destructive">
                  {call.callError}
                </p>
              )}
            </div>

            {runningTasks.length > 0 && (
              <div className="flex flex-wrap items-center justify-center gap-1.5">
                {runningTasks.slice(0, 3).map(task => (
                  <span
                    key={task.id}
                    className="inline-flex items-center gap-1.5 rounded-full border border-border/70 bg-muted/60 px-3 py-1 text-[11.5px] text-muted-foreground"
                  >
                    <Sparkles className="size-3 text-[#0099f7]" aria-hidden="true" />
                    <span className="max-w-[200px] truncate">{task.title}</span>
                  </span>
                ))}
              </div>
            )}
          </div>

          {/* Bottom circular call controls */}
          <div className="mx-auto flex w-full max-w-[420px] items-center justify-center gap-4 pb-1">
            <button
              type="button"
              onClick={call.toggleMute}
              aria-label={call.muted ? t("workspace:alfiVoiceUnmute") : t("workspace:alfiVoiceMute")}
              title={call.muted ? t("workspace:alfiVoiceUnmute") : t("workspace:alfiVoiceMute")}
              className={cn(
                "inline-flex size-12 items-center justify-center rounded-full border transition-[background-color,color,transform] duration-150 enabled:active:scale-[0.95]",
                call.muted
                  ? "border-amber-500/40 bg-amber-500/12 text-amber-700 dark:text-amber-300"
                  : "border-border/80 bg-background text-foreground hover:bg-muted",
              )}
            >
              {call.muted ? <MicOff className="size-5" aria-hidden="true" /> : <Mic className="size-5" aria-hidden="true" />}
            </button>

            <button
              type="button"
              onClick={call.interruptAlfi}
              disabled={!canInterrupt}
              aria-label={t("workspace:alfiVoiceInterrupt")}
              title={t("workspace:alfiVoiceInterrupt")}
              className={cn(
                "inline-flex size-12 items-center justify-center rounded-full border border-border/80 bg-background text-foreground transition-[background-color,color,opacity,transform] duration-150 enabled:hover:bg-muted enabled:active:scale-[0.95] disabled:opacity-35",
              )}
            >
              <Hand className="size-5" aria-hidden="true" />
            </button>

            <button
              type="button"
              onClick={() => call.setSetupOpen(true)}
              aria-label={t("workspace:alfiVoiceSettings")}
              title={t("workspace:alfiVoiceSettings")}
              className="inline-flex size-12 items-center justify-center rounded-full border border-border/80 bg-background text-foreground transition-[background-color,transform] duration-150 hover:bg-muted active:scale-[0.95]"
            >
              <SlidersHorizontal className="size-5" aria-hidden="true" />
            </button>

            <button
              type="button"
              onClick={call.endCall}
              aria-label={t("workspace:alfiVoiceHangUp")}
              title={t("workspace:alfiVoiceHangUp")}
              className="inline-flex size-12 items-center justify-center rounded-full bg-rose-500 text-white shadow-sm transition-[background-color,transform] duration-150 hover:bg-rose-600 active:scale-[0.95]"
            >
              <PhoneOff className="size-5" aria-hidden="true" />
            </button>
          </div>
        </m.div>
      )}
    </AnimatePresence>
  );
}

const MINI_BAR_MULTIPLIERS = [0.55, 1, 0.7] as const;

export function AlfiCallDockedBar({ call }: { readonly call: AlfiCallController }) {
  const { t } = useTranslation();
  const phaseLabel = usePhaseLabel(call.phase, call.muted);
  const canInterrupt = call.phase === "speaking" || call.phase === "thinking";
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
          className="mx-auto mb-2.5 flex w-full max-w-[620px] items-center justify-between gap-2.5 rounded-full border border-[#0099f7]/30 bg-background ps-3.5 pe-2 py-1.5 shadow-sm"
        >
          <button
            type="button"
            onClick={() => call.setExpanded(true)}
            className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
          >
            <span className="relative flex size-2 shrink-0">
              <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-75" />
              <span className="relative inline-flex size-2 rounded-full bg-emerald-500" />
            </span>

            {/* Live mini voice level bars */}
            <span className="flex h-3.5 items-center gap-[2px]" aria-hidden="true">
              {MINI_BAR_MULTIPLIERS.map((_, idx) => (
                <span
                  key={idx}
                  ref={node => { barRefs.current[idx] = node; }}
                  className={cn(
                    "h-1 w-[2.5px] rounded-full transition-[height] duration-75",
                    call.phase === "speaking" ? "bg-[#0099f7]" : "bg-emerald-500",
                  )}
                />
              ))}
            </span>

            <span className="truncate text-xs font-medium text-foreground">{phaseLabel}</span>
            <CallTimer active={call.callActive} className="shrink-0 text-[11px] text-muted-foreground tabular-nums" />
          </button>

          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              onClick={call.toggleMute}
              aria-label={call.muted ? t("workspace:alfiVoiceUnmute") : t("workspace:alfiVoiceMute")}
              title={call.muted ? t("workspace:alfiVoiceUnmute") : t("workspace:alfiVoiceMute")}
              className={cn(
                "inline-flex size-7 items-center justify-center rounded-full transition-colors",
                call.muted
                  ? "bg-amber-500/15 text-amber-700 dark:text-amber-300"
                  : "text-muted-foreground hover:bg-muted hover:text-foreground",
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
                className="inline-flex size-7 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
              >
                <Hand className="size-3.5" aria-hidden="true" />
              </button>
            )}

            <button
              type="button"
              onClick={() => call.setExpanded(true)}
              aria-label={t("workspace:alfiVoiceExpand")}
              title={t("workspace:alfiVoiceExpand")}
              className="inline-flex size-7 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            >
              <Maximize2 className="size-3.5" aria-hidden="true" />
            </button>

            <button
              type="button"
              onClick={call.endCall}
              aria-label={t("workspace:alfiVoiceHangUp")}
              title={t("workspace:alfiVoiceHangUp")}
              className="inline-flex size-7 items-center justify-center rounded-full bg-rose-500 text-white transition-colors hover:bg-rose-600"
            >
              <PhoneOff className="size-3.5" aria-hidden="true" />
            </button>
          </div>
        </m.div>
      )}
    </AnimatePresence>
  );
}
