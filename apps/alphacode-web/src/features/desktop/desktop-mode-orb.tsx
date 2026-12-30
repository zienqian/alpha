import { useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import { ArrowUp, Mic, MicOff, Square } from "lucide-react";
import { useTranslation } from "@/i18n/react";
import { SessionApiError } from "@/features/sessions/api";
import { fetchVoiceState, runVoiceTurnStream, type VoiceSettings } from "@/features/personal/voice/api";
import { AudioCallEngine } from "@/features/personal/voice/audio-call-engine";
import {
  cancelDesktopTurn,
  resetDesktopSession,
  steerDesktopTurn,
  streamDesktopTurn,
} from "./api";
import { LiquidOrbCanvas, type LiquidOrbPhase } from "./liquid-orb-canvas";
import "./desktop-mode-orb.css";

export interface DesktopModeOrbProps {
  readonly open: boolean;
  readonly onClose: () => void;
  /** True when rendered inside the dedicated transparent Electron overlay window (/desktop-widget). */
  readonly standalone?: boolean;
}

type VisualMode = "orb" | "command" | "working" | "voice" | "reply";

const AUTO_COLLAPSE_MS = 420;
const ORB_SIZE = 48;
const VIEWPORT_MARGIN = 16;

function clampBrowserOffset(dx: number, dy: number): { x: number; y: number } {
  if (typeof window === "undefined") return { x: dx, y: dy };
  const halfWidth = Math.max(0, window.innerWidth / 2 - ORB_SIZE / 2 - VIEWPORT_MARGIN);
  const maxDown = Math.max(0, window.innerHeight - ORB_SIZE - VIEWPORT_MARGIN * 2);
  return {
    x: Math.min(halfWidth, Math.max(-halfWidth, dx)),
    y: Math.min(maxDown, Math.max(0, dy)),
  };
}

export function DesktopModeOrb({ open, onClose, standalone = false }: DesktopModeOrbProps) {
  if (!open) return null;
  return <DesktopModeOrbSession onClose={onClose} standalone={standalone} />;
}

function DesktopModeOrbSession({
  onClose,
  standalone,
}: {
  readonly onClose: () => void;
  readonly standalone: boolean;
}) {
  const { t } = useTranslation();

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

  // Browser fallback drag offset relative to top-center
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
  const voiceActiveRef = useRef(false);
  const voiceStartingRef = useRef(false);
  const voiceSessionTokenRef = useRef(0);
  const manualVoiceRequestedRef = useRef(false);
  const userToggledExpandedRef = useRef(false);
  const startVoiceLoopRef = useRef<(options?: { readonly auto?: boolean }) => Promise<void>>(async () => undefined);
  const audioLevelRef = useRef(0);
  const autoCollapseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastInteractiveRef = useRef<boolean | null>(null);
  const busyRef = useRef(false);
  busyRef.current = busy;
  const draftRef = useRef("");
  draftRef.current = draft;
  const deepThinkingRef = useRef(false);
  deepThinkingRef.current = deepThinking;

  const clearAutoCollapseTimer = useCallback(() => {
    if (autoCollapseTimerRef.current !== null) {
      clearTimeout(autoCollapseTimerRef.current);
      autoCollapseTimerRef.current = null;
    }
  }, []);

  const stopVoiceLoop = useCallback(() => {
    voiceSessionTokenRef.current += 1;
    voiceStartingRef.current = false;
    voiceActiveRef.current = false;
    manualVoiceRequestedRef.current = false;
    voiceEngineRef.current?.close();
    voiceEngineRef.current = null;
    audioLevelRef.current = 0;
    setVoiceActive(false);
    setVoiceSpeaking(false);
    setUserSpeaking(false);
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
    clearAutoCollapseTimer();
    turnAbortRef.current?.abort();
    turnAbortRef.current = null;
    voiceEngineRef.current?.stopPlayback();
    setBusy(false);
    setActivityHint(null);
    void cancelDesktopTurn().catch(() => undefined);
  }, [clearAutoCollapseTimer]);

  const handleReset = useCallback(() => {
    clearAutoCollapseTimer();
    turnAbortRef.current?.abort();
    turnAbortRef.current = null;
    voiceEngineRef.current?.stopPlayback();
    setBusy(false);
    setActivityHint(null);
    setLastPrompt("");
    setReplyText("");
    setErrorText(null);
    void resetDesktopSession().catch(() => undefined);
  }, [clearAutoCollapseTimer]);

  const cleanupRuntime = useCallback(() => {
    clearAutoCollapseTimer();
    stopVoiceLoop();
    turnAbortRef.current?.abort();
    turnAbortRef.current = null;
    setBusy(false);
    setActivityHint(null);
    setErrorText(null);
  }, [clearAutoCollapseTimer, stopVoiceLoop]);

  const handleExit = useCallback(() => {
    cleanupRuntime();
    setLastPrompt("");
    setReplyText("");
    void resetDesktopSession().catch(() => undefined);
    onClose();
  }, [cleanupRuntime, onClose]);

  // Determine the single morphing visual mode for the Liquid Glass shell.
  const hasDrawerContent = Boolean(replyText || errorText);
  const visualMode: VisualMode = expanded
    ? (hasDrawerContent ? "reply" : "command")
    : busy
      ? "working"
      : voiceActive
        ? "voice"
        : "orb";

  const orbPhase: LiquidOrbPhase = busy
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

  // Sync Electron standalone window focusability: only focusable when accepting text input.
  useEffect(() => {
    if (!standalone) return;
    const wantsFocus = visualMode === "command" || visualMode === "reply";
    window.alphacodeDesktop?.setWidgetFocusable?.(wantsFocus);
    if (wantsFocus) {
      const raf = requestAnimationFrame(() => inputRef.current?.focus());
      return () => cancelAnimationFrame(raf);
    }
    return undefined;
  }, [standalone, visualMode]);

  // Sync Electron standalone transparent click-through so empty canvas clicks pass through.
  useEffect(() => {
    if (!standalone) return;
    const desktop = window.alphacodeDesktop;
    if (!desktop?.setWidgetInteractive) return;

    const setInteractive = (next: boolean) => {
      if (lastInteractiveRef.current === next) return;
      lastInteractiveRef.current = next;
      desktop.setWidgetInteractive?.(next);
    };

    const onPointerMove = (event: PointerEvent) => {
      if (dragRef.current) {
        setInteractive(true);
        return;
      }
      const target = document.elementFromPoint(event.clientX, event.clientY);
      const hit = Boolean(target?.closest("[data-widget-interactive='true']"));
      setInteractive(hit);
    };

    const onPointerLeave = () => {
      if (!dragRef.current) setInteractive(false);
    };

    // Start interactive when freshly opened in command mode; transparent regions release on first move.
    setInteractive(true);
    window.addEventListener("pointermove", onPointerMove);
    document.documentElement.addEventListener("pointerleave", onPointerLeave);
    return () => {
      window.removeEventListener("pointermove", onPointerMove);
      document.documentElement.removeEventListener("pointerleave", onPointerLeave);
      lastInteractiveRef.current = null;
    };
  }, [standalone]);

  // Listen to Electron host lifecycle events (global shortcut toggle, tray activate/deactivate).
  useEffect(() => {
    if (!standalone) return;
    const unsubscribe = window.alphacodeDesktop?.onWidgetEvent?.(event => {
      if (event === "activate") {
        userToggledExpandedRef.current = false;
        if (voiceActiveRef.current) {
          setExpanded(false);
        } else {
          setExpanded(true);
          requestAnimationFrame(() => inputRef.current?.focus());
          void startVoiceLoopRef.current({ auto: true });
        }
      } else if (event === "toggle") {
        userToggledExpandedRef.current = true;
        setExpanded(prev => !prev);
      } else if (event === "deactivate") {
        cleanupRuntime();
      }
    });
    return () => { unsubscribe?.(); };
  }, [cleanupRuntime, standalone]);

  // Auto-start voice listening when opened and clean up everything when closed/unmounted.
  useEffect(() => {
    userToggledExpandedRef.current = false;
    const raf = requestAnimationFrame(() => inputRef.current?.focus());
    void startVoiceLoopRef.current({ auto: true });
    return () => {
      cancelAnimationFrame(raf);
      clearAutoCollapseTimer();
      voiceSessionTokenRef.current += 1;
      voiceStartingRef.current = false;
      voiceActiveRef.current = false;
      voiceEngineRef.current?.close();
      voiceEngineRef.current = null;
      turnAbortRef.current?.abort();
    };
  }, [clearAutoCollapseTimer]);

  // Re-clamp browser fallback drag position on resize.
  useEffect(() => {
    if (standalone) return;
    const onResize = () => setOffset(prev => clampBrowserOffset(prev.x, prev.y));
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [standalone]);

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
        setExpanded(true);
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

    // Auto-collapse smoothly into the compact working shimmer pill so the desktop stays unobstructed.
    clearAutoCollapseTimer();
    autoCollapseTimerRef.current = setTimeout(() => {
      autoCollapseTimerRef.current = null;
      if (!controller.signal.aborted && busyRef.current) {
        setExpanded(false);
      }
    }, AUTO_COLLAPSE_MS);

    let receivedReply = "";
    let receivedError = false;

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
            receivedReply += event.text;
            setReplyText(prev => prev + event.text);
          } else if (event.type === "done") {
            if (event.text) {
              receivedReply = event.text;
              setReplyText(event.text);
            }
            setActivityHint(null);
          } else if (event.type === "error") {
            receivedError = true;
            setErrorText(event.message || t("workspace:desktopModeError", { code: event.code }));
            setExpanded(true);
          }
        },
      );
    } catch (error) {
      if (!controller.signal.aborted) {
        receivedError = true;
        setErrorText(formatDesktopError(error));
        setExpanded(true);
      }
    } finally {
      clearAutoCollapseTimer();
      if (turnAbortRef.current === controller) {
        turnAbortRef.current = null;
      }
      setBusy(false);
      setActivityHint(null);
      if (!controller.signal.aborted && (receivedReply.trim() || receivedError)) {
        setExpanded(true);
      }
    }
  }, [clearAutoCollapseTimer, formatDesktopError, t]);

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
            setExpanded(true);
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
        setExpanded(true);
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

  const startVoiceLoop = useCallback(async ({ auto = false }: { readonly auto?: boolean } = {}) => {
    if (voiceActiveRef.current || voiceStartingRef.current) return;

    const token = ++voiceSessionTokenRef.current;
    voiceStartingRef.current = true;
    manualVoiceRequestedRef.current = !auto;
    if (!auto) {
      setErrorText(null);
    }

    let preUnlockedCtx: AudioContext | null = null;
    try {
      const voiceState = await fetchVoiceState();
      if (voiceSessionTokenRef.current !== token) return;
      voiceSettingsRef.current = voiceState.settings;
      const hasInstalledAsr = voiceState.available
        && voiceState.models.some(model => model.kind === "asr" && model.status === "installed");
      if (!hasInstalledAsr) {
        if (!auto || manualVoiceRequestedRef.current) {
          setErrorText(t("workspace:alfiVoiceErrorModelMissing"));
          setExpanded(true);
        }
        return;
      }

      const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (AudioCtx) {
        try {
          preUnlockedCtx = new AudioCtx();
          if (preUnlockedCtx.state === "suspended") {
            void preUnlockedCtx.resume().catch(() => undefined);
          }
        } catch {
          preUnlockedCtx = null;
        }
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
          audioLevelRef.current = Math.max(inputLevel, outputLevel);
        },
        onError(code) {
          setErrorText(t("workspace:desktopModeError", { code }));
          setExpanded(true);
        },
      });

      if (voiceSessionTokenRef.current !== token) {
        void preUnlockedCtx?.close().catch(() => undefined);
        return;
      }

      voiceEngineRef.current = engine;
      await engine.start(preUnlockedCtx);
      if (voiceSessionTokenRef.current !== token) {
        engine.close();
        if (voiceEngineRef.current === engine) {
          voiceEngineRef.current = null;
        }
        void preUnlockedCtx?.close().catch(() => undefined);
        return;
      }

      voiceActiveRef.current = true;
      setVoiceActive(true);
      // Collapse into the compact voice fluid pill so the user can speak while watching the desktop.
      if (!auto || manualVoiceRequestedRef.current || (!userToggledExpandedRef.current && !draftRef.current.trim() && !busyRef.current)) {
        setExpanded(false);
      }
    } catch (error) {
      void preUnlockedCtx?.close().catch(() => undefined);
      if (voiceSessionTokenRef.current === token) {
        const shouldShowError = !auto || manualVoiceRequestedRef.current;
        stopVoiceLoop();
        if (shouldShowError) {
          setErrorText(formatDesktopError(error));
          setExpanded(true);
        }
      }
    } finally {
      if (voiceSessionTokenRef.current === token) {
        voiceStartingRef.current = false;
        manualVoiceRequestedRef.current = false;
      }
    }
  }, [dispatchVoiceUtterance, formatDesktopError, stopVoiceLoop, t]);

  startVoiceLoopRef.current = startVoiceLoop;

  const toggleVoiceLoop = useCallback(async () => {
    if (voiceActiveRef.current) {
      stopVoiceLoop();
      return;
    }
    if (voiceStartingRef.current) {
      manualVoiceRequestedRef.current = true;
      return;
    }
    await startVoiceLoop({ auto: false });
  }, [startVoiceLoop, stopVoiceLoop]);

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
      userToggledExpandedRef.current = true;
      setExpanded(false);
    }
  }

  const suppressNextClickRef = useRef(false);

  function handleOrbPointerDown(event: ReactPointerEvent<HTMLButtonElement>) {
    if (event.button !== 0) return;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originX: offset.x,
      originY: offset.y,
      moved: false,
    };
    if (standalone) {
      window.alphacodeDesktop?.startWidgetDrag?.();
    }
  }

  function handleOrbPointerMove(event: ReactPointerEvent<HTMLButtonElement>) {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    if (!drag.moved && Math.hypot(dx, dy) > 4) {
      drag.moved = true;
    }
    if (!drag.moved) return;
    if (standalone) {
      window.alphacodeDesktop?.moveWidgetDrag?.();
    } else {
      setOffset(clampBrowserOffset(drag.originX + dx, drag.originY + dy));
    }
  }

  function handleOrbPointerUp(event: ReactPointerEvent<HTMLButtonElement>) {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    dragRef.current = null;
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture?.(event.pointerId);
    }
    if (standalone) {
      window.alphacodeDesktop?.endWidgetDrag?.();
    }
    if (drag.moved) {
      suppressNextClickRef.current = true;
    }
  }

  function handleOrbClick() {
    if (suppressNextClickRef.current) {
      suppressNextClickRef.current = false;
      return;
    }
    userToggledExpandedRef.current = true;
    setExpanded(prev => !prev);
  }

  const showInputBar = visualMode === "command" || visualMode === "reply";
  const showLiveStatus = visualMode === "working" || visualMode === "voice";

  const content = (
    <div
      className="sky-widget-anchor"
      data-widget-interactive="true"
    >
      {/* Single Continuous Morphing Liquid Glass Shell */}
      <div
        role={showInputBar ? "dialog" : "region"}
        aria-label={t("workspace:desktopModeTitle")}
        data-visual={visualMode}
        data-widget-interactive="true"
        className="sky-glass-shell"
      >
        <div className="sky-glass-bar">
          {/* Living Fluid Sky Orb — click toggles morph, drag moves window */}
          <button
            type="button"
            onPointerDown={handleOrbPointerDown}
            onPointerMove={handleOrbPointerMove}
            onPointerUp={handleOrbPointerUp}
            onClick={handleOrbClick}
            aria-expanded={expanded}
            aria-label={expanded ? t("workspace:desktopModeMinimize") : t("workspace:desktopModeExpand")}
            title={t("workspace:desktopModeOrbHint")}
            data-phase={orbPhase}
            className="sky-orb-trigger"
          >
            <LiquidOrbCanvas
              phase={orbPhase}
              audioLevelRef={audioLevelRef}
              size={38}
              className="sky-orb-canvas"
            />
          </button>

          {/* Fluid Center Slot: Input OR Shimmering Live Status / Voice Wave */}
          <div className="sky-glass-mid">
            {showInputBar ? (
              <form onSubmit={handleSubmit} className="flex w-full items-center">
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
                  className="sky-glass-input"
                />
              </form>
            ) : showLiveStatus ? (
              <button
                type="button"
                onClick={() => {
                  userToggledExpandedRef.current = true;
                  setExpanded(true);
                }}
                aria-label={t("workspace:desktopModeExpand")}
                className="sky-live-status"
              >
                {visualMode === "voice" && (
                  <span className="sky-fluid-wave" aria-hidden="true">
                    <span />
                    <span />
                    <span />
                    <span />
                    <span />
                  </span>
                )}
                <span className="sky-shimmer-label">{statusText}</span>
              </button>
            ) : null}
          </div>

          {/* Minimal Right Controls */}
          <div className="sky-glass-right">
            {showInputBar ? (
              <>
                <button
                  type="button"
                  aria-pressed={voiceActive}
                  onClick={() => void toggleVoiceLoop()}
                  title={voiceActive ? t("workspace:desktopModeVoiceStop") : t("workspace:desktopModeVoiceStart")}
                  aria-label={voiceActive ? t("workspace:desktopModeVoiceStop") : t("workspace:desktopModeVoiceStart")}
                  data-variant={voiceActive ? "voice-live" : undefined}
                  className="sky-glass-btn"
                >
                  {voiceActive ? <Mic className="size-3.5" aria-hidden="true" /> : <MicOff className="size-3.5" aria-hidden="true" />}
                </button>

                {busy && !draft.trim() ? (
                  <button
                    type="button"
                    onClick={stopCurrentTurn}
                    title={t("workspace:desktopModeStop")}
                    aria-label={t("workspace:desktopModeStop")}
                    data-variant="stop"
                    className="sky-glass-btn"
                  >
                    <Square className="size-3 fill-current" aria-hidden="true" />
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={!draft.trim()}
                    onClick={() => {
                      const text = draft.trim();
                      if (!text) return;
                      setDraft("");
                      void runTextTurn(text);
                    }}
                    aria-label={t("workspace:desktopModeSend")}
                    title={t("workspace:desktopModeSend")}
                    data-variant="solid"
                    className="sky-glass-btn"
                  >
                    <ArrowUp className="size-3.5" strokeWidth={2.2} aria-hidden="true" />
                  </button>
                )}
              </>
            ) : showLiveStatus ? (
              <button
                type="button"
                onClick={busy ? stopCurrentTurn : stopVoiceLoop}
                title={busy ? t("workspace:desktopModeStop") : t("workspace:desktopModeVoiceStop")}
                aria-label={busy ? t("workspace:desktopModeStop") : t("workspace:desktopModeVoiceStop")}
                data-variant="stop"
                className="sky-glass-btn"
              >
                <Square className="size-2.5 fill-current" aria-hidden="true" />
              </button>
            ) : null}
          </div>
        </div>

        {/* Ephemeral Reply / Error Drawer — seamlessly unfurls from the same Liquid Glass shell */}
        <div className="sky-glass-drawer" aria-live="polite">
          {hasDrawerContent && (
            <>
              <div className="sky-drawer-sep" />
              <div className="sky-drawer-scroll space-y-1.5 text-xs">
                {lastPrompt && (
                  <p className="truncate text-[11px] text-white/55">
                    “{lastPrompt}”
                  </p>
                )}
                {replyText && (
                  <p className="whitespace-pre-wrap leading-relaxed text-white/92">
                    {replyText}
                  </p>
                )}
                {errorText && (
                  <p role="alert" className="text-[11.5px] text-rose-300">
                    {errorText}
                  </p>
                )}
              </div>
            </>
          )}
        </div>
      </div>

      {/* Whisper-quiet Hover Micro-Bar — stays invisible until hovered so the pill stays 100% pure */}
      <div className="sky-hover-bridge" data-widget-interactive="true">
        <div className="sky-hover-ghost" data-widget-interactive="true">
          <button
            type="button"
            aria-pressed={deepThinking}
            onClick={() => setDeepThinking(prev => !prev)}
            title={deepThinking ? t("workspace:desktopModeDeepThinkingDisable") : t("workspace:desktopModeDeepThinkingEnable")}
            className="sky-ghost-action"
          >
            {t("workspace:desktopModeDeepThinkingShort")}
          </button>

          {(lastPrompt || replyText || errorText) && (
            <button
              type="button"
              onClick={handleReset}
              title={t("workspace:desktopModeReset")}
              className="sky-ghost-action"
            >
              {t("workspace:desktopModeResetShort")}
            </button>
          )}

          <button
            type="button"
            onClick={() => {
              userToggledExpandedRef.current = true;
              setExpanded(prev => !prev);
            }}
            title={expanded ? t("workspace:desktopModeMinimize") : t("workspace:desktopModeExpand")}
            className="sky-ghost-action"
          >
            {expanded ? t("workspace:desktopModeCollapseOrb") : t("workspace:desktopModeExpandShort")}
          </button>

          <button
            type="button"
            onClick={handleExit}
            title={standalone ? t("workspace:desktopModeReturnMain") : t("workspace:desktopModeExit")}
            className="sky-ghost-action"
          >
            {standalone ? t("workspace:desktopModeReturnMain") : t("workspace:desktopModeExitShort")}
          </button>
        </div>
      </div>
    </div>
  );

  if (standalone) {
    return (
      <div className="sky-widget-root" data-standalone="true">
        {content}
      </div>
    );
  }

  return (
    <div
      style={{ transform: `translate3d(calc(-50% + ${offset.x}px), ${offset.y}px, 0)` }}
      className="sky-widget-root pointer-events-none fixed top-4 left-1/2 z-50"
    >
      {content}
    </div>
  );
}
