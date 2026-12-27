import { useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import { AnimatePresence, useReducedMotion } from "motion/react";
import * as m from "motion/react-m";
import {
  ArrowUp,
  Brain,
  Mic,
  MicOff,
  Minimize2,
  Monitor,
  RotateCcw,
  Square,
  X,
} from "lucide-react";
import { useTranslation } from "@/i18n/react";
import { SessionApiError } from "@/features/sessions/api";
import { fetchVoiceState, runVoiceTurnStream, type VoiceSettings } from "@/features/personal/voice/api";
import { AudioCallEngine } from "@/features/personal/voice/audio-call-engine";
import { cn } from "@/lib/utils";
import {
  cancelDesktopTurn,
  resetDesktopSession,
  steerDesktopTurn,
  streamDesktopTurn,
} from "./api";

export interface DesktopModeOrbProps {
  readonly open: boolean;
  readonly onClose: () => void;
}

type OrbPhase = "idle" | "listening" | "working" | "speaking";

const ORB_SIZE = 52;
const VIEWPORT_MARGIN = 16;

function clampOffset(dx: number, dy: number): { x: number; y: number } {
  if (typeof window === "undefined") return { x: dx, y: dy };
  const maxLeft = -(window.innerWidth - ORB_SIZE - VIEWPORT_MARGIN * 2);
  const maxUp = -(window.innerHeight - ORB_SIZE - VIEWPORT_MARGIN * 2);
  return {
    x: Math.min(0, Math.max(maxLeft, dx)),
    y: Math.min(0, Math.max(maxUp, dy)),
  };
}

export function DesktopModeOrb({ open, onClose }: DesktopModeOrbProps) {
  const { t } = useTranslation();
  const reducedMotion = useReducedMotion();

  const [expanded, setExpanded] = useState(true);
  const [deepThinking, setDeepThinking] = useState(false);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [activityHint, setActivityHint] = useState<string | null>(null);
  const [lastPrompt, setLastPrompt] = useState("");
  const [replyText, setReplyText] = useState("");
  const [errorText, setErrorText] = useState<string | null>(null);

  // Voice loop state (reuses local SenseVoice ASR + Kokoro/Matcha TTS via /api/voice/turn?desktopMode=1)
  const [voiceActive, setVoiceActive] = useState(false);
  const [voiceSpeaking, setVoiceSpeaking] = useState(false);
  const [userSpeaking, setUserSpeaking] = useState(false);

  // Draggable offset relative to bottom-6 right-6
  const [offset, setOffset] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
    moved: boolean;
  } | null>(null);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const turnAbortRef = useRef<AbortController | null>(null);
  const voiceEngineRef = useRef<AudioCallEngine | null>(null);
  const voiceSettingsRef = useRef<VoiceSettings | null>(null);
  const voiceRingRef = useRef<HTMLDivElement | null>(null);
  const busyRef = useRef(false);
  busyRef.current = busy;
  const deepThinkingRef = useRef(false);
  deepThinkingRef.current = deepThinking;

  const stopVoiceLoop = useCallback(() => {
    voiceEngineRef.current?.close();
    voiceEngineRef.current = null;
    setVoiceActive(false);
    setVoiceSpeaking(false);
    setUserSpeaking(false);
    if (voiceRingRef.current) {
      voiceRingRef.current.style.transform = "scale(1)";
    }
  }, []);

  const formatDesktopError = useCallback((error: unknown): string => {
    if (error instanceof SessionApiError) {
      if (error.code === "MODEL_REQUIRED") return t("workspace:alfiModelRequired");
      if (error.code === "CREDENTIAL_REQUIRED") return t("workspace:alfiCredentialRequired");
      if (error.code === "VOICE_MODEL_NOT_INSTALLED" || error.code === "VOICE_NOT_READY") {
        return t("workspace:alfiVoiceErrorModelMissing");
      }
      return t("workspace:desktopModeError", { code: error.code });
    }
    if (error instanceof Error) {
      if (error.name === "NotAllowedError" || error.name === "NotFoundError" || error.message === "MIC_UNSUPPORTED") {
        return t("workspace:alfiVoiceErrorMic");
      }
      return error.message || t("workspace:desktopModeErrorGeneric");
    }
    return t("workspace:desktopModeErrorGeneric");
  }, [t]);

  const stopCurrentTurn = useCallback(() => {
    turnAbortRef.current?.abort();
    turnAbortRef.current = null;
    voiceEngineRef.current?.stopPlayback();
    setBusy(false);
    setActivityHint(null);
    void cancelDesktopTurn().catch(() => undefined);
  }, []);

  const handleReset = useCallback(() => {
    turnAbortRef.current?.abort();
    turnAbortRef.current = null;
    voiceEngineRef.current?.stopPlayback();
    setBusy(false);
    setActivityHint(null);
    setLastPrompt("");
    setReplyText("");
    setErrorText(null);
    void resetDesktopSession().catch(() => undefined);
  }, []);

  const handleExit = useCallback(() => {
    stopVoiceLoop();
    turnAbortRef.current?.abort();
    turnAbortRef.current = null;
    setBusy(false);
    setActivityHint(null);
    setLastPrompt("");
    setReplyText("");
    setErrorText(null);
    void resetDesktopSession().catch(() => undefined);
    onClose();
  }, [onClose, stopVoiceLoop]);

  // Clean up everything when closed or unmounted.
  useEffect(() => {
    if (!open) {
      stopVoiceLoop();
      turnAbortRef.current?.abort();
      turnAbortRef.current = null;
      setBusy(false);
      setActivityHint(null);
      setErrorText(null);
      return;
    }
    setExpanded(true);
    const raf = requestAnimationFrame(() => inputRef.current?.focus());
    return () => cancelAnimationFrame(raf);
  }, [open, stopVoiceLoop]);

  useEffect(() => () => {
    voiceEngineRef.current?.close();
    voiceEngineRef.current = null;
    turnAbortRef.current?.abort();
  }, []);

  // Re-clamp drag position on window resize.
  useEffect(() => {
    const onResize = () => setOffset(prev => clampOffset(prev.x, prev.y));
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const runTextTurn = useCallback(async (rawInput: string) => {
    const text = rawInput.trim();
    if (!text) return;
    setErrorText(null);

    if (busyRef.current) {
      setLastPrompt(text);
      try {
        await steerDesktopTurn(text);
      } catch (error) {
        setErrorText(formatDesktopError(error));
      }
      return;
    }

    turnAbortRef.current?.abort();
    const controller = new AbortController();
    turnAbortRef.current = controller;
    setBusy(true);
    setLastPrompt(text);
    setReplyText("");
    setActivityHint(t("workspace:desktopModeWorking"));

    try {
      await streamDesktopTurn(
        text,
        {
          deepThinking: deepThinkingRef.current,
          signal: controller.signal,
        },
        event => {
          if (controller.signal.aborted) return;
          if (event.type === "activity") {
            setActivityHint(event.text);
          } else if (event.type === "text-delta") {
            setReplyText(prev => prev + event.text);
          } else if (event.type === "done") {
            if (event.text) setReplyText(event.text);
            setActivityHint(null);
          } else if (event.type === "error") {
            setErrorText(event.message || t("workspace:desktopModeError", { code: event.code }));
          }
        },
      );
    } catch (error) {
      if (!controller.signal.aborted) {
        setErrorText(formatDesktopError(error));
      }
    } finally {
      if (turnAbortRef.current === controller) {
        turnAbortRef.current = null;
      }
      setBusy(false);
      setActivityHint(null);
    }
  }, [formatDesktopError, t]);

  const dispatchVoiceUtterance = useCallback((input: { readonly utteranceId: string } | { readonly wavBytes: Uint8Array }) => {
    const engine = voiceEngineRef.current;
    if (!engine) return;

    turnAbortRef.current?.abort();
    const controller = new AbortController();
    turnAbortRef.current = controller;
    engine.stopPlayback();

    const settings = voiceSettingsRef.current;
    setBusy(true);
    setErrorText(null);
    setActivityHint(t("workspace:desktopModeWorking"));

    let playbackGen: number | null = null;
    let activeClause = "";
    const ensureExternalStream = () => {
      if (playbackGen === null) {
        playbackGen = engine.beginExternalStream();
      }
      return playbackGen;
    };

    void runVoiceTurnStream(
      input,
      {
        sampleRate: 16000,
        modelId: settings?.ttsModelId,
        speakerId: settings?.speakerId,
        speed: settings?.speed,
        desktopMode: true,
        deepThinking: deepThinkingRef.current,
        signal: controller.signal,
      },
      {
        onEvent(event) {
          if (controller.signal.aborted) return;
          if (event.type === "transcript") {
            const cleaned = event.text.trim();
            if (cleaned) {
              setLastPrompt(cleaned);
              setReplyText("");
              ensureExternalStream();
            }
          } else if (event.type === "activity") {
            setActivityHint(event.text);
          } else if (event.type === "text-delta") {
            setReplyText(prev => prev + event.text);
          } else if (event.type === "clause-queued") {
            const gen = ensureExternalStream();
            engine.notifyExternalClauseQueued(event.text, gen);
          } else if (event.type === "clause") {
            activeClause = event.text;
            const gen = ensureExternalStream();
            engine.notifyExternalClauseBegin(gen);
          } else if (event.type === "clause-done") {
            if (playbackGen !== null) {
              engine.notifyExternalClauseEnd(event.text, playbackGen, event.inferenceMs);
            }
          } else if (event.type === "text-done") {
            if (playbackGen !== null) {
              engine.notifyExternalTextDone(playbackGen);
            }
          } else if (event.type === "done") {
            if (event.text) setReplyText(event.text);
            setActivityHint(null);
          } else if (event.type === "error") {
            setErrorText(t("workspace:desktopModeError", { code: event.code }));
          }
        },
        async onAudio(chunk) {
          if (controller.signal.aborted) return;
          const gen = ensureExternalStream();
          await engine.playStreamedPcmChunk(chunk.samples, chunk.sampleRate, activeClause, gen);
        },
      },
    ).catch(error => {
      if (!controller.signal.aborted) {
        setErrorText(formatDesktopError(error));
      }
    }).finally(() => {
      if (playbackGen !== null) {
        engine.endExternalStream(playbackGen);
      }
      if (turnAbortRef.current === controller) {
        turnAbortRef.current = null;
      }
      setBusy(false);
      setActivityHint(null);
    });
  }, [formatDesktopError, t]);

  const toggleVoiceLoop = useCallback(async () => {
    if (voiceActive) {
      stopVoiceLoop();
      return;
    }

    setErrorText(null);
    try {
      const voiceState = await fetchVoiceState();
      voiceSettingsRef.current = voiceState.settings;
      const hasInstalledAsr = voiceState.available
        && voiceState.models.some(model => model.kind === "asr" && model.status === "installed");
      if (!hasInstalledAsr) {
        setErrorText(t("workspace:alfiVoiceErrorModelMissing"));
        return;
      }

      const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      const preUnlockedCtx = AudioCtx ? new AudioCtx() : null;
      if (preUnlockedCtx?.state === "suspended") {
        void preUnlockedCtx.resume().catch(() => undefined);
      }

      const engine = new AudioCallEngine({
        onSpeechStart() {
          setUserSpeaking(true);
        },
        onSpeechCancel() {
          setUserSpeaking(false);
        },
        onUtteranceId(utteranceId) {
          setUserSpeaking(false);
          dispatchVoiceUtterance({ utteranceId });
        },
        onUtterance(wavBytes) {
          setUserSpeaking(false);
          dispatchVoiceUtterance({ wavBytes });
        },
        onBargeIn() {
          setUserSpeaking(true);
          turnAbortRef.current?.abort();
          void cancelDesktopTurn().catch(() => undefined);
        },
        onPlaybackChange(speaking) {
          setVoiceSpeaking(speaking);
        },
        onLevels(inputLevel, outputLevel) {
          if (!voiceRingRef.current || reducedMotion) return;
          const level = Math.max(inputLevel, outputLevel);
          const scale = 1 + Math.min(0.18, level * 0.45);
          voiceRingRef.current.style.transform = `scale(${scale.toFixed(3)})`;
        },
        onError(code) {
          setErrorText(t("workspace:desktopModeError", { code }));
        },
      });
      voiceEngineRef.current = engine;
      await engine.start(preUnlockedCtx);
      setVoiceActive(true);
    } catch (error) {
      stopVoiceLoop();
      setErrorText(formatDesktopError(error));
    }
  }, [dispatchVoiceUtterance, formatDesktopError, reducedMotion, stopVoiceLoop, t, voiceActive]);

  function handleSubmit(event: FormEvent) {
    event.preventDefault();
    const text = draft.trim();
    if (!text) return;
    setDraft("");
    void runTextTurn(text);
  }

  function handleInputKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === "Escape") {
      event.preventDefault();
      setExpanded(false);
    }
  }

  function handleOrbPointerDown(event: ReactPointerEvent<HTMLButtonElement>) {
    if (event.button !== 0) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originX: offset.x,
      originY: offset.y,
      moved: false,
    };
  }

  function handleOrbPointerMove(event: ReactPointerEvent<HTMLButtonElement>) {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    if (!drag.moved && Math.hypot(dx, dy) > 5) {
      drag.moved = true;
    }
    if (drag.moved) {
      setOffset(clampOffset(drag.originX + dx, drag.originY + dy));
    }
  }

  function handleOrbPointerUp(event: ReactPointerEvent<HTMLButtonElement>) {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    dragRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    if (!drag.moved) {
      setExpanded(prev => !prev);
    }
  }

  const phase: OrbPhase = busy
    ? "working"
    : voiceSpeaking
      ? "speaking"
      : voiceActive
        ? "listening"
        : "idle";

  const statusText = busy
    ? (activityHint || t("workspace:desktopModeWorking"))
    : voiceSpeaking
      ? t("workspace:desktopModeSpeaking")
      : userSpeaking
        ? t("workspace:desktopModeListeningUser")
        : voiceActive
          ? t("workspace:desktopModeListening")
          : t("workspace:desktopModeReady");

  return (
    <AnimatePresence>
      {open && (
        <div
          role="region"
          aria-label={t("workspace:desktopModeTitle")}
          style={{ transform: `translate3d(${offset.x}px, ${offset.y}px, 0)` }}
          className="pointer-events-none fixed right-6 bottom-6 z-50 flex flex-col items-end gap-2.5 select-none"
        >
          <AnimatePresence>
            {expanded && (
              <m.div
                initial={reducedMotion ? { opacity: 0 } : { opacity: 0, y: 10, scale: 0.96 }}
                animate={reducedMotion ? { opacity: 1 } : { opacity: 1, y: 0, scale: 1 }}
                exit={reducedMotion ? { opacity: 0 } : { opacity: 0, y: 8, scale: 0.96 }}
                transition={{ duration: 0.16, ease: [0.22, 1, 0.36, 1] }}
                className="pointer-events-auto w-[328px] max-w-[calc(100vw-2rem)] overflow-hidden rounded-2xl border border-border/80 bg-card/95 text-card-foreground shadow-[0_18px_48px_rgba(0,0,0,0.22)] backdrop-blur-xl"
              >
                {/* Header */}
                <div className="flex items-center gap-2 border-b border-border/60 px-3 py-2">
                  <span
                    className={cn(
                      "inline-flex size-2 shrink-0 rounded-full",
                      phase === "working"
                        ? "bg-foreground motion-safe:animate-pulse"
                        : phase === "listening" || phase === "speaking"
                          ? "bg-emerald-500 motion-safe:animate-pulse"
                          : "bg-muted-foreground/60",
                    )}
                    aria-hidden="true"
                  />
                  <span className="text-xs font-medium text-foreground">
                    {t("workspace:desktopModeTitle")}
                  </span>
                  <span className="min-w-0 flex-1 truncate text-[11px] text-muted-foreground">
                    {statusText}
                  </span>
                  <div className="flex items-center gap-0.5">
                    <button
                      type="button"
                      aria-pressed={deepThinking}
                      onClick={() => setDeepThinking(prev => !prev)}
                      title={deepThinking ? t("workspace:desktopModeDeepThinkingDisable") : t("workspace:desktopModeDeepThinkingEnable")}
                      aria-label={deepThinking ? t("workspace:desktopModeDeepThinkingDisable") : t("workspace:desktopModeDeepThinkingEnable")}
                      className={cn(
                        "inline-flex size-6 items-center justify-center rounded-md transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                        deepThinking
                          ? "bg-foreground/10 text-foreground hover:bg-foreground/15"
                          : "text-muted-foreground hover:bg-muted hover:text-foreground",
                      )}
                    >
                      <Brain className="size-3.5" aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      onClick={handleReset}
                      title={t("workspace:desktopModeReset")}
                      aria-label={t("workspace:desktopModeReset")}
                      className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <RotateCcw className="size-3.5" aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      onClick={() => setExpanded(false)}
                      title={t("workspace:desktopModeMinimize")}
                      aria-label={t("workspace:desktopModeMinimize")}
                      className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <Minimize2 className="size-3.5" aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      onClick={handleExit}
                      title={t("workspace:desktopModeExit")}
                      aria-label={t("workspace:desktopModeExit")}
                      className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <X className="size-3.5" aria-hidden="true" />
                    </button>
                  </div>
                </div>

                {/* Live single-turn output (ephemeral — no history list) */}
                {(lastPrompt || replyText || errorText) && (
                  <div className="max-h-36 space-y-1.5 overflow-y-auto px-3 py-2.5 text-xs select-text">
                    {lastPrompt && (
                      <p className="truncate text-[11px] text-muted-foreground">
                        “{lastPrompt}”
                      </p>
                    )}
                    {replyText && (
                      <p className="whitespace-pre-wrap leading-relaxed text-foreground">
                        {replyText}
                      </p>
                    )}
                    {errorText && (
                      <p role="alert" className="text-[11px] text-status-danger">
                        {errorText}
                      </p>
                    )}
                  </div>
                )}

                {/* Input bar */}
                <form
                  onSubmit={handleSubmit}
                  className="flex items-center gap-1.5 border-t border-border/50 px-2.5 py-2"
                >
                  <button
                    type="button"
                    aria-pressed={voiceActive}
                    onClick={() => void toggleVoiceLoop()}
                    title={voiceActive ? t("workspace:desktopModeVoiceStop") : t("workspace:desktopModeVoiceStart")}
                    aria-label={voiceActive ? t("workspace:desktopModeVoiceStop") : t("workspace:desktopModeVoiceStart")}
                    className={cn(
                      "inline-flex size-7 shrink-0 items-center justify-center rounded-full transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                      voiceActive
                        ? "bg-emerald-500/15 text-emerald-600 hover:bg-emerald-500/25 dark:text-emerald-400"
                        : "text-muted-foreground hover:bg-muted hover:text-foreground",
                    )}
                  >
                    {voiceActive ? <Mic className="size-3.5" aria-hidden="true" /> : <MicOff className="size-3.5" aria-hidden="true" />}
                  </button>

                  <input
                    ref={inputRef}
                    type="text"
                    value={draft}
                    onChange={event => {
                      setDraft(event.target.value);
                      if (errorText) setErrorText(null);
                    }}
                    onKeyDown={handleInputKeyDown}
                    placeholder={busy ? t("workspace:desktopModeSteerPlaceholder") : t("workspace:desktopModePlaceholder")}
                    aria-label={t("workspace:desktopModePlaceholder")}
                    className="min-w-0 flex-1 bg-transparent px-1 py-1 text-xs text-foreground outline-none placeholder:text-muted-foreground/75"
                  />

                  {busy && !draft.trim() ? (
                    <button
                      type="button"
                      onClick={stopCurrentTurn}
                      title={t("workspace:desktopModeStop")}
                      aria-label={t("workspace:desktopModeStop")}
                      className="inline-flex size-7 shrink-0 items-center justify-center rounded-full bg-foreground text-background transition-transform hover:bg-foreground/90 active:scale-[0.95] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <Square className="size-3 fill-current" aria-hidden="true" />
                    </button>
                  ) : (
                    <button
                      type="submit"
                      disabled={!draft.trim()}
                      aria-label={t("workspace:desktopModeSend")}
                      className={cn(
                        "inline-flex size-7 shrink-0 items-center justify-center rounded-full transition-[background-color,color,transform] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring enabled:active:scale-[0.95]",
                        draft.trim()
                          ? "bg-primary text-primary-foreground hover:bg-primary-hover"
                          : "bg-muted text-muted-foreground",
                      )}
                    >
                      <ArrowUp className="size-3.5" strokeWidth={2.2} aria-hidden="true" />
                    </button>
                  )}
                </form>
              </m.div>
            )}
          </AnimatePresence>

          {/* Compact floating pill when collapsed & active + Codex-style spinning orb */}
          <div className="pointer-events-auto flex items-center gap-2">
            {!expanded && (busy || voiceActive) && (
              <button
                type="button"
                onClick={() => setExpanded(true)}
                className="max-w-[200px] truncate rounded-full border border-border/80 bg-card/95 px-3 py-1.5 text-xs text-foreground shadow-lg backdrop-blur-md transition-colors hover:bg-accent"
              >
                {statusText}
              </button>
            )}

            <m.button
              type="button"
              initial={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.7 }}
              animate={reducedMotion ? { opacity: 1 } : { opacity: 1, scale: 1 }}
              exit={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.7 }}
              transition={{ duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
              onPointerDown={handleOrbPointerDown}
              onPointerMove={handleOrbPointerMove}
              onPointerUp={handleOrbPointerUp}
              aria-expanded={expanded}
              aria-label={expanded ? t("workspace:desktopModeMinimize") : t("workspace:desktopModeExpand")}
              title={t("workspace:desktopModeOrbHint")}
              className="group relative inline-flex size-[52px] cursor-grab items-center justify-center rounded-full border border-border/80 bg-card/95 text-foreground shadow-[0_10px_28px_rgba(0,0,0,0.22)] backdrop-blur-xl transition-shadow hover:shadow-[0_14px_34px_rgba(0,0,0,0.28)] active:cursor-grabbing focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {/* Audio-reactive outer halo when voice is active */}
              <div
                ref={voiceRingRef}
                aria-hidden="true"
                className={cn(
                  "pointer-events-none absolute -inset-1 rounded-full transition-opacity duration-200",
                  voiceActive ? "bg-emerald-500/18 opacity-100" : "opacity-0",
                )}
              />

              {/* Codex-style spinning orbital arc ring */}
              <svg
                viewBox="0 0 52 52"
                aria-hidden="true"
                className={cn(
                  "pointer-events-none absolute inset-0 size-full",
                  phase === "working"
                    ? "motion-safe:animate-[spin_1.1s_linear_infinite] text-foreground"
                    : phase === "listening" || phase === "speaking"
                      ? "motion-safe:animate-[spin_2.4s_linear_infinite] text-emerald-500"
                      : "motion-safe:animate-[spin_7s_linear_infinite] text-foreground/45",
                )}
              >
                <circle
                  cx="26"
                  cy="26"
                  r="22.5"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.75"
                  strokeOpacity="0.16"
                />
                <circle
                  cx="26"
                  cy="26"
                  r="22.5"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.2"
                  strokeLinecap="round"
                  strokeDasharray={phase === "working" ? "44 98" : "28 114"}
                />
              </svg>

              {/* Inner spinning counter-ring when actively operating desktop */}
              {phase === "working" && (
                <svg
                  viewBox="0 0 52 52"
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-0 size-full text-foreground/35 motion-safe:animate-[spin_2.2s_linear_infinite_reverse]"
                >
                  <circle
                    cx="26"
                    cy="26"
                    r="17"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.4"
                    strokeLinecap="round"
                    strokeDasharray="18 90"
                  />
                </svg>
              )}

              {/* Center emblem */}
              <Monitor
                className={cn(
                  "relative size-[18px] transition-transform duration-200 group-hover:scale-105",
                  phase === "listening" || phase === "speaking" ? "text-emerald-600 dark:text-emerald-400" : "text-foreground",
                )}
                aria-hidden="true"
              />

              {/* Subtle status dot */}
              {voiceActive && (
                <span
                  aria-hidden="true"
                  className="absolute right-1.5 bottom-1.5 size-2 rounded-full border border-card bg-emerald-500"
                />
              )}
            </m.button>
          </div>
        </div>
      )}
    </AnimatePresence>
  );
}
