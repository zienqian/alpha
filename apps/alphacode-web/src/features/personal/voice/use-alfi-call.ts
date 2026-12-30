import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "@/i18n/react";
import { SessionApiError } from "@/features/sessions/api";
import { cancelAlfiRun, type AlfiMessage, type AlfiStateView } from "../api";
import {
  cancelVoiceDownload,
  deleteVoiceModel,
  downloadVoiceModel,
  fetchVoiceState,
  runVoiceTurnStream,
  subscribeVoiceState,
  synthesizeVoiceClause,
  synthesizeVoiceStream,
  updateVoiceSettings,
  warmupVoiceEngine,
  type VoiceSettings,
  type VoiceStateView,
} from "./api";
import { AudioCallEngine } from "./audio-call-engine";
import { sanitizeSpeechText, splitSpeechClauses } from "./speech-chunker";

export type AlfiCallPhase =
  | "idle"
  | "connecting"
  | "calibrating"
  | "listening"
  | "user_speaking"
  | "transcribing"
  | "responding"
  | "thinking"
  | "speaking";

export interface AlfiCallPhaseInput {
  readonly connecting: boolean;
  readonly callActive: boolean;
  readonly alfiSpeaking: boolean;
  readonly userSpeaking: boolean;
  readonly transcribing: boolean;
  readonly ttsPending: boolean;
  readonly awaitingReply: boolean;
  readonly hasStreamingText: boolean;
  readonly viewBusy: boolean;
  readonly viewThinking: boolean;
  readonly hasActivityHint: boolean;
  readonly delayedThinking: boolean;
  /** True while System 2 (Slow Brain) is executing an async handoff in the background. */
  readonly backgroundHandoff?: boolean;
}

export function resolveAlfiCallPhase(input: AlfiCallPhaseInput): AlfiCallPhase {
  if (input.connecting) return "connecting";
  if (!input.callActive) return "idle";
  if (input.alfiSpeaking) return "speaking";
  if (input.userSpeaking) return "user_speaking";
  if (input.transcribing) return "transcribing";
  if (input.hasStreamingText || input.ttsPending) return "responding";
  if (input.awaitingReply) {
    return input.delayedThinking ? "thinking" : "responding";
  }
  if (input.backgroundHandoff) return "listening";
  if (input.hasActivityHint && (input.viewBusy || input.viewThinking)) return "thinking";
  if (input.viewBusy || input.viewThinking) {
    return input.delayedThinking ? "thinking" : "responding";
  }
  return "listening";
}

function areVoiceModelsReady(state: VoiceStateView | null): boolean {
  if (!state?.available || !Array.isArray(state.models)) return false;
  const activeTts = state.models.find(m => m.id === state.settings?.ttsModelId);
  const activeAsr = state.models.find(m => m.id === state.settings?.asrModelId);
  return activeTts?.status === "installed" && activeAsr?.status === "installed";
}

const DELAYED_THINKING_MS = 2200;
const IDLE_ACK_PREFETCH_DELAY_MS = 2500;
const TOOL_ACK_DELAY_MS = 550;

export interface UseAlfiCallOptions {
  readonly view: AlfiStateView | null;
  readonly disabled?: boolean;
  readonly onSendVoiceText: (text: string) => void;
}

export interface AlfiCallController {
  readonly voiceState: VoiceStateView | null;
  readonly voiceLoaded: boolean;
  readonly modelsReady: boolean;
  readonly callActive: boolean;
  readonly expanded: boolean;
  readonly setExpanded: (expanded: boolean) => void;
  readonly phase: AlfiCallPhase;
  readonly warmingUp: boolean;
  readonly activityHint?: string;
  readonly slowBrainGoal?: string;
  readonly muted: boolean;
  readonly subscribeLevels: (listener: (inputLevel: number, outputLevel: number) => void) => () => void;
  readonly liveSubtitle: string;
  readonly streamingSubtitle: string;
  readonly lastUserTranscript: string;
  readonly callError: string | null;
  readonly setupOpen: boolean;
  readonly setSetupOpen: (open: boolean) => void;
  readonly startCall: () => Promise<void>;
  readonly endCall: () => void;
  readonly toggleMute: () => void;
  readonly interruptAlfi: () => void;
  readonly downloadDefaultBundle: () => Promise<void>;
  readonly startModelDownload: (modelId: string) => Promise<void>;
  readonly cancelModelDownload: (modelId: string) => Promise<void>;
  readonly removeModel: (modelId: string) => Promise<void>;
  readonly saveVoiceSettings: (patch: Partial<VoiceSettings>) => Promise<void>;
  readonly previewVoice: (
    sampleText: string,
    overrides?: Partial<Pick<VoiceSettings, "ttsModelId" | "speakerId" | "speed">>,
  ) => Promise<void>;
  readonly stopPreview: () => void;
  readonly previewing: boolean;
  readonly previewError: string | null;
}

export function useAlfiCall({ view, disabled, onSendVoiceText }: UseAlfiCallOptions): AlfiCallController {
  const { t } = useTranslation();
  const [voiceState, setVoiceState] = useState<VoiceStateView | null>(null);
  const [voiceLoaded, setVoiceLoaded] = useState(false);
  const [callActive, setCallActive] = useState(false);
  const [expanded, setExpanded] = useState(true);
  const [setupOpen, setSetupOpen] = useState(false);
  const [muted, setMuted] = useState(false);
  const [userSpeaking, setUserSpeaking] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const [alfiSpeaking, setAlfiSpeaking] = useState(false);
  const [ttsPending, setTtsPending] = useState(false);
  const [awaitingReply, setAwaitingReply] = useState(false);
  const [delayedThinking, setDelayedThinking] = useState(false);
  const [warmingUp, setWarmingUp] = useState(false);
  const [liveSubtitle, setLiveSubtitle] = useState("");
  const [streamingSubtitle, setStreamingSubtitle] = useState("");
  const [lastUserTranscript, setLastUserTranscript] = useState("");
  const [slowBrainGoal, setSlowBrainGoal] = useState<string | undefined>(undefined);
  const [callError, setCallError] = useState<string | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [previewing, setPreviewing] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);

  const engineRef = useRef<AudioCallEngine | null>(null);
  const levelListenersRef = useRef<Set<(inputLevel: number, outputLevel: number) => void>>(new Set());
  const asrAbortRef = useRef<AbortController | null>(null);
  const warmupAbortRef = useRef<AbortController | null>(null);
  const ackSynthAbortRef = useRef<AbortController | null>(null);
  const ackPrefetchTimerRef = useRef<number | null>(null);
  const transcribingDelayRef = useRef<number | null>(null);
  const awaitingSafetyTimerRef = useRef<number | null>(null);
  const inFlightAsrCountRef = useRef(0);
  const cachedAckRef = useRef<{ key: string; wav: ArrayBuffer } | null>(null);
  const ackPlayedForTurnRef = useRef(false);
  const deferredNoticesRef = useRef<Array<{ id: string; text: string }>>([]);
  const viewRef = useRef<AlfiStateView | null>(view);
  viewRef.current = view;
  const voiceStateRef = useRef<VoiceStateView | null>(voiceState);
  voiceStateRef.current = voiceState;
  void onSendVoiceText;
  const userSpeakingRef = useRef(false);
  userSpeakingRef.current = userSpeaking;
  const alfiSpeakingRef = useRef(false);
  alfiSpeakingRef.current = alfiSpeaking;
  const awaitingReplyRef = useRef(false);
  awaitingReplyRef.current = awaitingReply;
  const slowBrainGoalRef = useRef<string | undefined>(undefined);
  slowBrainGoalRef.current = slowBrainGoal;
  const slowBrainHandoffAtRef = useRef(0);
  const pendingAutoStartRef = useRef(false);
  const callActiveRef = useRef(false);
  callActiveRef.current = callActive;
  const connectingRef = useRef(false);
  connectingRef.current = connecting;

  const ignoredMessageIdsRef = useRef<Set<string>>(new Set());
  const completedMessageIdsRef = useRef<Set<string>>(new Set());
  const spokenLengthByMsgRef = useRef<Map<string, number>>(new Map());
  const previewCtxRef = useRef<AudioContext | null>(null);
  const previewAbortRef = useRef<AbortController | null>(null);
  const previewSourcesRef = useRef<Set<AudioBufferSourceNode>>(new Set());
  const previewTimerRef = useRef<number | null>(null);
  const previewGenerationRef = useRef(0);
  const previewCacheRef = useRef<Map<string, { readonly samples: Float32Array; readonly sampleRate: number }>>(new Map());

  const formatVoiceError = useCallback((error: unknown): string => {
    const code = error instanceof SessionApiError
      ? error.code
      : error instanceof Error
        ? (error.message || error.name)
        : String(error || "VOICE_ERROR");
    if (code === "PREVIEW_TIMEOUT") return t("workspace:alfiVoiceErrorTimeout");
    if (code === "VOICE_MODEL_NOT_INSTALLED" || code === "VOICE_MODEL_NOT_FOUND") return t("workspace:alfiVoiceErrorModelMissing");
    if (code === "MIC_UNSUPPORTED" || code === "MIC_PERMISSION_DENIED" || code === "NotAllowedError" || code === "NotFoundError") {
      return t("workspace:alfiVoiceErrorMic");
    }
    if (code === "AUDIO_CONTEXT_SUSPENDED" || code === "AUDIO_CONTEXT_UNSUPPORTED") {
      return t("workspace:alfiVoiceErrorAudioBlocked");
    }
    return t("workspace:alfiVoiceErrorGeneric", { code });
  }, [t]);

  const stopPreview = useCallback(() => {
    previewGenerationRef.current += 1;
    previewAbortRef.current?.abort();
    previewAbortRef.current = null;
    if (previewTimerRef.current !== null) {
      window.clearTimeout(previewTimerRef.current);
      previewTimerRef.current = null;
    }
    for (const src of previewSourcesRef.current) {
      try {
        src.onended = null;
        src.stop();
        src.disconnect();
      } catch {
        // Already stopped.
      }
    }
    previewSourcesRef.current.clear();
    setPreviewing(false);
  }, []);

  const subscribeLevels = useCallback((listener: (inputLevel: number, outputLevel: number) => void) => {
    levelListenersRef.current.add(listener);
    return () => {
      levelListenersRef.current.delete(listener);
    };
  }, []);

  // Only fetch lightweight voice metadata on mount (zero ONNX models loaded until a call starts).
  useEffect(() => {
    if (disabled) return;
    let cancelled = false;
    void fetchVoiceState()
      .then(initial => {
        if (cancelled) return;
        setVoiceState(initial);
        voiceStateRef.current = initial;
        setVoiceLoaded(true);
      })
      .catch(() => {
        if (!cancelled) setVoiceLoaded(true);
      });
    return () => {
      cancelled = true;
    };
  }, [disabled]);

  const modelsReady = useMemo(() => areVoiceModelsReady(voiceState), [voiceState]);

  const cancelAckPrefetch = useCallback(() => {
    if (ackPrefetchTimerRef.current !== null) {
      window.clearTimeout(ackPrefetchTimerRef.current);
      ackPrefetchTimerRef.current = null;
    }
    ackSynthAbortRef.current?.abort();
    ackSynthAbortRef.current = null;
  }, []);

  const clearAwaitingSafetyTimer = useCallback(() => {
    if (awaitingSafetyTimerRef.current !== null) {
      window.clearTimeout(awaitingSafetyTimerRef.current);
      awaitingSafetyTimerRef.current = null;
    }
  }, []);

  const endCall = useCallback(() => {
    asrAbortRef.current?.abort();
    asrAbortRef.current = null;
    warmupAbortRef.current?.abort();
    warmupAbortRef.current = null;
    cancelAckPrefetch();
    clearAwaitingSafetyTimer();
    if (transcribingDelayRef.current !== null) {
      window.clearTimeout(transcribingDelayRef.current);
      transcribingDelayRef.current = null;
    }
    inFlightAsrCountRef.current = 0;
    deferredNoticesRef.current = [];
    ackPlayedForTurnRef.current = false;
    engineRef.current?.close();
    engineRef.current = null;
    setCallActive(false);
    setConnecting(false);
    setWarmingUp(false);
    setUserSpeaking(false);
    setTranscribing(false);
    setAlfiSpeaking(false);
    setTtsPending(false);
    setAwaitingReply(false);
    setDelayedThinking(false);
    setMuted(false);
    for (const listener of levelListenersRef.current) listener(0, 0);
    setLiveSubtitle("");
    setStreamingSubtitle("");
    setSlowBrainGoal(undefined);
    pendingAutoStartRef.current = false;
  }, [cancelAckPrefetch, clearAwaitingSafetyTimer]);

  useEffect(() => () => {
    asrAbortRef.current?.abort();
    warmupAbortRef.current?.abort();
    stopPreview();
    cancelAckPrefetch();
    clearAwaitingSafetyTimer();
    if (transcribingDelayRef.current !== null) {
      window.clearTimeout(transcribingDelayRef.current);
      transcribingDelayRef.current = null;
    }
    engineRef.current?.close();
    void previewCtxRef.current?.close().catch(() => undefined);
  }, [cancelAckPrefetch, clearAwaitingSafetyTimer, stopPreview]);

  const interruptAlfi = useCallback(() => {
    asrAbortRef.current?.abort();
    asrAbortRef.current = null;
    engineRef.current?.stopPlayback();
    clearAwaitingSafetyTimer();
    const currentMessages = viewRef.current?.messages ?? [];
    for (const msg of currentMessages) {
      if (msg.role === "assistant" && msg.streaming) {
        completedMessageIdsRef.current.add(msg.id);
      }
    }
    setAlfiSpeaking(false);
    setTtsPending(false);
    setAwaitingReply(false);
    setDelayedThinking(false);
    setLiveSubtitle("");
    setStreamingSubtitle("");
    if (viewRef.current?.busy || viewRef.current?.thinking) {
      void cancelAlfiRun().catch(() => undefined);
    }
  }, [clearAwaitingSafetyTimer]);

  const scheduleIdleAckPrefetch = useCallback((state: VoiceStateView | null) => {
    cancelAckPrefetch();
    const s = state?.settings;
    if (!s) return;
    const ackKey = `${s.ttsModelId}:${s.speakerId}`;
    if (cachedAckRef.current?.key === ackKey) return;

    ackPrefetchTimerRef.current = window.setTimeout(() => {
      ackPrefetchTimerRef.current = null;
      if (
        !engineRef.current
        || userSpeakingRef.current
        || alfiSpeakingRef.current
        || awaitingReplyRef.current
        || inFlightAsrCountRef.current > 0
        || engineRef.current.hasPendingSpeech()
        || viewRef.current?.busy
        || viewRef.current?.thinking
      ) {
        return;
      }
      const controller = new AbortController();
      ackSynthAbortRef.current = controller;
      void synthesizeVoiceClause({
        text: t("workspace:alfiVoiceAckCue"),
        modelId: s.ttsModelId,
        speakerId: s.speakerId,
        speed: s.speed,
        signal: controller.signal,
      })
        .then(wav => {
          if (!controller.signal.aborted && wav) {
            cachedAckRef.current = { key: ackKey, wav };
          }
        })
        .catch(() => undefined)
        .finally(() => {
          if (ackSynthAbortRef.current === controller) {
            ackSynthAbortRef.current = null;
          }
        });
    }, IDLE_ACK_PREFETCH_DELAY_MS);
  }, [cancelAckPrefetch, t]);

  const dispatchVoiceTurn = useCallback((
    input: { readonly utteranceId: string } | { readonly wavBytes: Uint8Array },
  ) => {
    cancelAckPrefetch();
    clearAwaitingSafetyTimer();
    setUserSpeaking(false);
    setAwaitingReply(true);
    setDelayedThinking(false);
    setStreamingSubtitle("");
    inFlightAsrCountRef.current += 1;

    if (transcribingDelayRef.current === null) {
      transcribingDelayRef.current = window.setTimeout(() => {
        transcribingDelayRef.current = null;
        if (inFlightAsrCountRef.current > 0) setTranscribing(true);
      }, 420);
    }

    asrAbortRef.current?.abort();
    const controller = new AbortController();
    asrAbortRef.current = controller;

    const requestId = crypto.randomUUID();
    ignoredMessageIdsRef.current.add(`fast-voice:${requestId}`);
    const currentSettings = voiceStateRef.current?.settings;

    let turnStreamingText = "";
    let subtitleRafId: number | null = null;
    const scheduleSubtitleUpdate = () => {
      if (subtitleRafId !== null) return;
      subtitleRafId = window.requestAnimationFrame(() => {
        subtitleRafId = null;
        if (!controller.signal.aborted) {
          setStreamingSubtitle(turnStreamingText);
        }
      });
    };
    let currentClauseText = "";
    let receivedAudio = false;
    let receivedTranscript = false;
    let playbackGen: number | null = null;
    let externalStreamStarted = false;

    const ensureExternalPlaybackStarted = () => {
      if (externalStreamStarted) return;
      const liveEngine = engineRef.current;
      if (!liveEngine) return;
      liveEngine.stopPlayback();
      playbackGen = liveEngine.beginExternalStream();
      externalStreamStarted = true;
    };

    const clearTranscribingBadge = () => {
      if (transcribingDelayRef.current !== null) {
        window.clearTimeout(transcribingDelayRef.current);
        transcribingDelayRef.current = null;
      }
      setTranscribing(false);
    };

    void runVoiceTurnStream(
      input,
      {
        requestId,
        sampleRate: 16000,
        modelId: currentSettings?.ttsModelId,
        speakerId: currentSettings?.speakerId,
        speed: currentSettings?.speed,
        signal: controller.signal,
      },
      {
        onEvent(event) {
          if (controller.signal.aborted) return;
          if (event.type === "transcript") {
            receivedTranscript = true;
            clearTranscribingBadge();
            const transcript = event.text.trim();
            const meaningful = transcript.replace(/[\s，,。.！？!?、；;：:…~～'"()（）[\]【】-]+/g, "");
            if (meaningful) {
              ensureExternalPlaybackStarted();
              setLastUserTranscript(transcript);
              ackPlayedForTurnRef.current = false;
            }
          } else if (event.type === "text-delta") {
            if (!receivedTranscript) clearTranscribingBadge();
            ensureExternalPlaybackStarted();
            turnStreamingText += event.text;
            scheduleSubtitleUpdate();
            setDelayedThinking(false);
          } else if (event.type === "clause-queued") {
            ensureExternalPlaybackStarted();
            if (playbackGen !== null) {
              engineRef.current?.notifyExternalClauseQueued(event.text, playbackGen);
            }
          } else if (event.type === "clause") {
            ensureExternalPlaybackStarted();
            currentClauseText = event.text;
            if (playbackGen !== null) {
              engineRef.current?.notifyExternalClauseBegin(playbackGen);
            }
          } else if (event.type === "clause-done") {
            if (playbackGen !== null) {
              engineRef.current?.notifyExternalClauseEnd(event.text, playbackGen, event.inferenceMs);
            }
          } else if (event.type === "text-done") {
            if (playbackGen !== null) {
              engineRef.current?.notifyExternalTextDone(playbackGen);
            }
          } else if (event.type === "handoff") {
            slowBrainHandoffAtRef.current = Date.now();
            setSlowBrainGoal(event.goal);
          } else if (event.type === "done") {
            if (event.messageId) {
              ignoredMessageIdsRef.current.add(event.messageId);
            }
            if (!event.text && !receivedAudio) {
              setAwaitingReply(false);
            }
          } else if (event.type === "error") {
            if (event.code !== "VOICE_ABORTED") {
              setCallError(formatVoiceError(new Error(event.code)));
            }
          }
        },
        async onAudio(chunk) {
          if (controller.signal.aborted) return;
          const liveEngine = engineRef.current;
          if (!liveEngine) return;
          ensureExternalPlaybackStarted();
          receivedAudio = true;
          await liveEngine.playStreamedPcmChunk(
            chunk.samples,
            chunk.sampleRate,
            currentClauseText || turnStreamingText,
            playbackGen ?? liveEngine.getPlaybackGeneration(),
          );
        },
      },
    )
      .catch(error => {
        if (controller.signal.aborted) return;
        setCallError(formatVoiceError(error));
      })
      .finally(() => {
        if (subtitleRafId !== null) {
          window.cancelAnimationFrame(subtitleRafId);
          subtitleRafId = null;
        }
        if (externalStreamStarted && playbackGen !== null) {
          engineRef.current?.endExternalStream(playbackGen);
        }
        inFlightAsrCountRef.current = Math.max(0, inFlightAsrCountRef.current - 1);
        if (inFlightAsrCountRef.current === 0) {
          clearTranscribingBadge();
          if (!alfiSpeakingRef.current && !engineRef.current?.hasPendingSpeech()) {
            setAwaitingReply(false);
            setStreamingSubtitle("");
          }
        }
      });
  }, [cancelAckPrefetch, clearAwaitingSafetyTimer, formatVoiceError]);

  const launchCallEngine = useCallback(async (preUnlockedCtx?: AudioContext | null) => {
    if (disabled) {
      void preUnlockedCtx?.close().catch(() => undefined);
      return;
    }
    stopPreview();
    setCallError(null);
    setConnecting(true);

    const existing = viewRef.current?.messages ?? [];
    ignoredMessageIdsRef.current = new Set(existing.map(m => m.id));
    completedMessageIdsRef.current = new Set();
    spokenLengthByMsgRef.current = new Map();
    deferredNoticesRef.current = [];
    ackPlayedForTurnRef.current = false;
    setStreamingSubtitle("");
    setAwaitingReply(false);
    setDelayedThinking(false);
    setTtsPending(false);

    // Lazily load lightweight on-device ONNX ASR & TTS only when the user actually starts a call.
    warmupAbortRef.current?.abort();
    cancelAckPrefetch();
    const warmupController = new AbortController();
    warmupAbortRef.current = warmupController;
    const prevVoiceState = voiceStateRef.current;
    const needsWarmup = Boolean(
      prevVoiceState && (
        prevVoiceState.activeAsrLoaded !== prevVoiceState.settings.asrModelId
        || prevVoiceState.activeTtsLoaded !== prevVoiceState.settings.ttsModelId
      ),
    );
    if (needsWarmup) setWarmingUp(true);
    void warmupVoiceEngine(warmupController.signal)
      .then(nextState => {
        if (warmupController.signal.aborted) return;
        setWarmingUp(false);
        if (nextState) setVoiceState(nextState);
        scheduleIdleAckPrefetch(nextState ?? voiceStateRef.current);
      })
      .catch(() => {
        if (!warmupController.signal.aborted) setWarmingUp(false);
      });

    const engine = new AudioCallEngine({
      onSpeechStart() {
        cancelAckPrefetch();
        clearAwaitingSafetyTimer();
        setUserSpeaking(true);
        setAwaitingReply(false);
        setDelayedThinking(false);
        setStreamingSubtitle("");
        setCallError(null);
      },
      onSpeechCancel() {
        setUserSpeaking(false);
      },
      onUtteranceId(utteranceId) {
        dispatchVoiceTurn({ utteranceId });
      },
      onUtterance(wavBytes) {
        dispatchVoiceTurn({ wavBytes });
      },
      onBargeIn() {
        asrAbortRef.current?.abort();
        asrAbortRef.current = null;
        cancelAckPrefetch();
        clearAwaitingSafetyTimer();
        const currentMessages = viewRef.current?.messages ?? [];
        for (const msg of currentMessages) {
          if (msg.role === "assistant" && msg.streaming) {
            completedMessageIdsRef.current.add(msg.id);
          }
        }
        setAlfiSpeaking(false);
        setTtsPending(false);
        setAwaitingReply(false);
        setDelayedThinking(false);
        setLiveSubtitle("");
        setStreamingSubtitle("");
        const isRunningBackgroundWork = Boolean(viewRef.current?.activityHint) || Boolean(slowBrainGoalRef.current);
        if (!isRunningBackgroundWork && (viewRef.current?.busy || viewRef.current?.thinking)) {
          void cancelAlfiRun().catch(() => undefined);
        }
      },
      onPlaybackChange(speaking, activeClause) {
        setAlfiSpeaking(speaking);
        if (speaking) {
          clearAwaitingSafetyTimer();
          setAwaitingReply(false);
          setDelayedThinking(false);
          setStreamingSubtitle("");
          if (activeClause) setLiveSubtitle(activeClause);
        } else {
          setLiveSubtitle("");
        }
      },
      onPendingSpeechChange(pending) {
        setTtsPending(pending);
      },
      onLevels(inLevel, outLevel) {
        for (const listener of levelListenersRef.current) {
          listener(inLevel, outLevel);
        }
      },
      onError(code) {
        setCallError(formatVoiceError(new Error(code)));
      },
    });

    try {
      await engine.start(preUnlockedCtx);
      engineRef.current = engine;
      setConnecting(false);
      setCallActive(true);
      setExpanded(true);
      setMuted(false);
    } catch (error) {
      warmupController.abort();
      cancelAckPrefetch();
      setWarmingUp(false);
      engine.close();
      void preUnlockedCtx?.close().catch(() => undefined);
      setConnecting(false);
      setCallError(formatVoiceError(error));
    }
  }, [cancelAckPrefetch, clearAwaitingSafetyTimer, disabled, dispatchVoiceTurn, formatVoiceError, scheduleIdleAckPrefetch, stopPreview]);

  const applyVoiceState = useCallback((next: VoiceStateView) => {
    voiceStateRef.current = next;
    setVoiceState(next);
    if (
      pendingAutoStartRef.current
      && areVoiceModelsReady(next)
      && !callActiveRef.current
      && !connectingRef.current
    ) {
      pendingAutoStartRef.current = false;
      setSetupOpen(false);
      void launchCallEngine();
    }
  }, [launchCallEngine]);

  // Only keep the voice SSE stream open while the setup dialog or call is active.
  useEffect(() => {
    if (!setupOpen && !callActive) return;
    const controller = new AbortController();
    let active = true;

    void (async () => {
      try {
        const initial = await fetchVoiceState();
        if (!active) return;
        applyVoiceState(initial);
        setVoiceLoaded(true);
        await subscribeVoiceState(
          next => {
            if (!active) return;
            applyVoiceState(next);
            setVoiceLoaded(true);
          },
          controller.signal,
        );
      } catch {
        if (!active || controller.signal.aborted) return;
        setVoiceLoaded(true);
      }
    })();

    return () => {
      active = false;
      controller.abort();
    };
  }, [setupOpen, callActive, applyVoiceState]);

  const startCall = useCallback(async () => {
    if (disabled || callActive || connecting) return;
    setCallError(null);

    let preUnlockedCtx: AudioContext | null = null;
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

    let latest = voiceStateRef.current;
    if (!latest) {
      try {
        latest = await fetchVoiceState();
        setVoiceState(latest);
        voiceStateRef.current = latest;
        setVoiceLoaded(true);
      } catch {
        void preUnlockedCtx?.close().catch(() => undefined);
        setCallError(formatVoiceError(new Error("VOICE_UNAVAILABLE")));
        return;
      }
    }

    if (!latest.available) {
      void preUnlockedCtx?.close().catch(() => undefined);
      setSetupOpen(true);
      return;
    }

    const activeTts = latest.models.find(m => m.id === latest.settings.ttsModelId);
    const activeAsr = latest.models.find(m => m.id === latest.settings.asrModelId);
    if (activeTts?.status !== "installed" || activeAsr?.status !== "installed") {
      void preUnlockedCtx?.close().catch(() => undefined);
      pendingAutoStartRef.current = true;
      setSetupOpen(true);
      return;
    }

    await launchCallEngine(preUnlockedCtx);
  }, [callActive, connecting, disabled, formatVoiceError, launchCallEngine]);

  useEffect(() => {
    if (!callActive || !engineRef.current || !view) return;
    const currentSettings = voiceStateRef.current?.settings;
    const autoSpeakNotices = currentSettings?.autoSpeakNotices ?? true;
    let latestIncomingText = "";

    for (const msg of view.messages as readonly AlfiMessage[]) {
      if (msg.role !== "assistant") continue;
      if (msg.id.startsWith("fast-voice:")) {
        ignoredMessageIdsRef.current.add(msg.id);
        continue;
      }
      if (ignoredMessageIdsRef.current.has(msg.id) || completedMessageIdsRef.current.has(msg.id)) continue;

      if (msg.id.startsWith("alfi-notice:")) {
        if (!autoSpeakNotices) {
          ignoredMessageIdsRef.current.add(msg.id);
          continue;
        }
        const conversationBusy = userSpeakingRef.current
          || alfiSpeakingRef.current
          || inFlightAsrCountRef.current > 0
          || Boolean(view.thinking || view.busy);
        if (conversationBusy) {
          const noticeText = sanitizeSpeechText(msg.text, {
            codeCue: t("workspace:alfiVoiceCodeCue"),
            tableCue: t("workspace:alfiVoiceTableCue"),
          });
          completedMessageIdsRef.current.add(msg.id);
          if (noticeText) {
            deferredNoticesRef.current.push({ id: msg.id, text: noticeText });
          }
          continue;
        }
      } else if (userSpeakingRef.current || inFlightAsrCountRef.current > 0) {
        if (!msg.streaming) {
          const followUpText = sanitizeSpeechText(msg.text, {
            codeCue: t("workspace:alfiVoiceCodeCue"),
            tableCue: t("workspace:alfiVoiceTableCue"),
          });
          completedMessageIdsRef.current.add(msg.id);
          if (followUpText) {
            deferredNoticesRef.current.push({ id: msg.id, text: followUpText });
          }
        }
        continue;
      }

      const cleaned = sanitizeSpeechText(msg.text, {
        codeCue: t("workspace:alfiVoiceCodeCue"),
        tableCue: t("workspace:alfiVoiceTableCue"),
      });
      const consumed = spokenLengthByMsgRef.current.get(msg.id) ?? 0;

      if (!cleaned) {
        if (!msg.streaming) completedMessageIdsRef.current.add(msg.id);
        continue;
      }

      latestIncomingText = cleaned;

      const unspoken = cleaned.length > consumed ? cleaned.slice(consumed) : "";
      if (!unspoken) {
        if (!msg.streaming) completedMessageIdsRef.current.add(msg.id);
        continue;
      }

      const { clauses, remainder } = splitSpeechClauses(unspoken, {
        isFirst: consumed === 0,
        flush: !msg.streaming,
      });

      if (clauses.length > 0) {
        const advanced = unspoken.length - remainder.length;
        spokenLengthByMsgRef.current.set(msg.id, consumed + advanced);
        for (const clause of clauses) {
          engineRef.current.enqueueClause(clause, {
            modelId: currentSettings?.ttsModelId,
            speakerId: currentSettings?.speakerId,
            speed: currentSettings?.speed,
          });
        }
      }

      if (!msg.streaming) {
        completedMessageIdsRef.current.add(msg.id);
      }
    }

    if (latestIncomingText && !alfiSpeakingRef.current) {
      setStreamingSubtitle(latestIncomingText);
      setDelayedThinking(false);
    }

    if (
      !view.busy
      && !view.thinking
      && (view.pendingInputCount ?? 0) === 0
      && Date.now() - slowBrainHandoffAtRef.current > 600
    ) {
      setSlowBrainGoal(undefined);
    }

    if (
      !view.busy
      && !view.thinking
      && inFlightAsrCountRef.current === 0
      && !alfiSpeakingRef.current
      && !engineRef.current.hasPendingSpeech()
    ) {
      clearAwaitingSafetyTimer();
      setAwaitingReply(false);
      setDelayedThinking(false);
      setStreamingSubtitle("");
    }
  }, [callActive, clearAwaitingSafetyTimer, t, view]);

  const toggleMute = useCallback(() => {
    setMuted(prev => {
      const next = !prev;
      engineRef.current?.setMuted(next);
      if (next) setUserSpeaking(false);
      return next;
    });
  }, []);

  const startModelDownload = useCallback(async (modelId: string) => {
    const res = await downloadVoiceModel(modelId);
    applyVoiceState(res.state);
  }, [applyVoiceState]);

  const cancelModelDownload = useCallback(async (modelId: string) => {
    const res = await cancelVoiceDownload(modelId);
    applyVoiceState(res.state);
  }, [applyVoiceState]);

  const removeModel = useCallback(async (modelId: string) => {
    const res = await deleteVoiceModel(modelId);
    applyVoiceState(res.state);
  }, [applyVoiceState]);

  const downloadDefaultBundle = useCallback(async () => {
    const current = voiceStateRef.current;
    if (!current) return;
    const targets = [
      current.settings.vadModelId,
      current.settings.ttsModelId,
      current.settings.asrModelId,
    ].filter((id): id is string => Boolean(id));
    for (const id of targets) {
      const item = current.models.find(m => m.id === id);
      if (item && item.status !== "installed" && item.status !== "downloading" && item.status !== "extracting") {
        const res = await downloadVoiceModel(id);
        applyVoiceState(res.state);
      }
    }
  }, [applyVoiceState]);

  const saveVoiceSettings = useCallback(async (patch: Partial<VoiceSettings>) => {
    setPreviewError(null);
    cachedAckRef.current = null;
    const next = await updateVoiceSettings(patch);
    applyVoiceState(next);
  }, [applyVoiceState]);

  const previewVoice = useCallback(async (
    sampleText: string,
    overrides?: Partial<Pick<VoiceSettings, "ttsModelId" | "speakerId" | "speed">>,
  ) => {
    const current = voiceStateRef.current;
    if (!current) return;

    stopPreview();
    setPreviewError(null);
    const generation = ++previewGenerationRef.current;
    setPreviewing(true);

    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) {
      setPreviewError(formatVoiceError(new Error("AUDIO_CONTEXT_UNSUPPORTED")));
      setPreviewing(false);
      return;
    }
    let ctx = previewCtxRef.current;
    if (!ctx || ctx.state === "closed") {
      ctx = new AudioCtx();
      previewCtxRef.current = ctx;
    }
    if (ctx.state === "suspended") {
      void ctx.resume().catch(() => undefined);
    }

    const targetModelId = overrides?.ttsModelId ?? current.settings.ttsModelId;
    const targetSpeakerId = overrides?.speakerId ?? current.settings.speakerId;
    const targetSpeed = overrides?.speed ?? current.settings.speed;
    const cacheKey = `${targetModelId}:${targetSpeakerId}:${targetSpeed}:${sampleText}`;

    const playSingleBuffer = async (samples: Float32Array, sampleRate: number) => {
      if (ctx.state === "suspended") await ctx.resume().catch(() => undefined);
      if (ctx.state !== "running") throw new Error("AUDIO_CONTEXT_SUSPENDED");
      if (generation !== previewGenerationRef.current) return;
      const audioBuffer = ctx.createBuffer(1, samples.length, sampleRate);
      audioBuffer.getChannelData(0).set(samples);
      const source = ctx.createBufferSource();
      source.buffer = audioBuffer;
      source.connect(ctx.destination);
      previewSourcesRef.current.add(source);
      await new Promise<void>(resolve => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          if (previewTimerRef.current !== null) {
            window.clearTimeout(previewTimerRef.current);
            previewTimerRef.current = null;
          }
          previewSourcesRef.current.delete(source);
          resolve();
        };
        source.onended = done;
        previewTimerRef.current = window.setTimeout(
          done,
          Math.max(1000, Math.ceil(audioBuffer.duration * 1000) + 1500),
        );
        source.start();
      });
    };

    const cached = previewCacheRef.current.get(cacheKey);
    if (cached) {
      try {
        await playSingleBuffer(cached.samples, cached.sampleRate);
      } catch (error) {
        if (generation === previewGenerationRef.current) {
          setPreviewError(formatVoiceError(error));
        }
      } finally {
        if (generation === previewGenerationRef.current) setPreviewing(false);
      }
      return;
    }

    const controller = new AbortController();
    previewAbortRef.current = controller;
    let timedOut = false;
    const timeoutId = window.setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, 30_000);

    try {
      let nextStartTime = 0;
      let streamSampleRate = 0;
      const collectedChunks: Float32Array[] = [];
      let totalSamples = 0;
      let lastSource: AudioBufferSourceNode | null = null;
      let lastExpectedEndMs = 0;

      await synthesizeVoiceStream(
        {
          text: sampleText,
          modelId: targetModelId,
          speakerId: targetSpeakerId,
          speed: targetSpeed,
          signal: controller.signal,
        },
        async chunk => {
          if (generation !== previewGenerationRef.current || controller.signal.aborted) return;
          if (ctx.state === "suspended") await ctx.resume().catch(() => undefined);
          if (ctx.state !== "running") throw new Error("AUDIO_CONTEXT_SUSPENDED");

          streamSampleRate = chunk.sampleRate;
          collectedChunks.push(chunk.samples);
          totalSamples += chunk.samples.length;

          const audioBuffer = ctx.createBuffer(1, chunk.samples.length, chunk.sampleRate);
          audioBuffer.getChannelData(0).set(chunk.samples);
          const source = ctx.createBufferSource();
          source.buffer = audioBuffer;
          source.connect(ctx.destination);
          previewSourcesRef.current.add(source);
          source.onended = () => {
            previewSourcesRef.current.delete(source);
          };

          const now = ctx.currentTime;
          const startAt = Math.max(now + 0.015, nextStartTime);
          nextStartTime = startAt + audioBuffer.duration;
          lastExpectedEndMs = Math.max(500, Math.ceil((nextStartTime - now) * 1000) + 1500);
          lastSource = source;
          source.start(startAt);
        },
      );

      window.clearTimeout(timeoutId);
      if (generation !== previewGenerationRef.current || controller.signal.aborted) return;

      if (totalSamples > 0 && streamSampleRate > 0) {
        const merged = new Float32Array(totalSamples);
        let offset = 0;
        for (const piece of collectedChunks) {
          merged.set(piece, offset);
          offset += piece.length;
        }
        if (previewCacheRef.current.size >= 16) {
          const oldestKey = previewCacheRef.current.keys().next().value;
          if (oldestKey) previewCacheRef.current.delete(oldestKey);
        }
        previewCacheRef.current.set(cacheKey, { samples: merged, sampleRate: streamSampleRate });
      }

      const tail = lastSource as AudioBufferSourceNode | null;
      if (tail && previewSourcesRef.current.has(tail)) {
        await new Promise<void>(resolve => {
          let settled = false;
          const done = () => {
            if (settled) return;
            settled = true;
            if (previewTimerRef.current !== null) {
              window.clearTimeout(previewTimerRef.current);
              previewTimerRef.current = null;
            }
            previewSourcesRef.current.delete(tail);
            resolve();
          };
          tail.onended = done;
          previewTimerRef.current = window.setTimeout(done, lastExpectedEndMs);
        });
      }
    } catch (error) {
      window.clearTimeout(timeoutId);
      if (generation !== previewGenerationRef.current) return;
      if (controller.signal.aborted && !timedOut) return;
      setPreviewError(formatVoiceError(timedOut ? new Error("PREVIEW_TIMEOUT") : error));
    } finally {
      window.clearTimeout(timeoutId);
      if (previewAbortRef.current === controller) {
        previewAbortRef.current = null;
      }
      if (generation === previewGenerationRef.current) {
        setPreviewing(false);
      }
    }
  }, [formatVoiceError, stopPreview]);

  const waitingWithoutOutput = Boolean(
    callActive
    && !alfiSpeaking
    && !userSpeaking
    && !transcribing
    && !ttsPending
    && !streamingSubtitle
    && !view?.activityHint
    && !slowBrainGoal
    && (awaitingReply || view?.thinking || view?.busy),
  );

  useEffect(() => {
    if (!waitingWithoutOutput) return;
    const timer = window.setTimeout(() => {
      setDelayedThinking(true);
    }, DELAYED_THINKING_MS);
    return () => {
      window.clearTimeout(timer);
      setDelayedThinking(false);
    };
  }, [waitingWithoutOutput]);

  useEffect(() => {
    if (!callActive || !view?.busy) {
      ackPlayedForTurnRef.current = false;
      return;
    }
    if (!view.activityHint || alfiSpeaking || slowBrainGoal || ackPlayedForTurnRef.current) return;
    const timer = window.setTimeout(() => {
      if (!engineRef.current || alfiSpeakingRef.current || userSpeakingRef.current || ackPlayedForTurnRef.current) return;
      ackPlayedForTurnRef.current = true;
      const s = voiceStateRef.current?.settings;
      const ackKey = s ? `${s.ttsModelId}:${s.speakerId}` : "";
      const wav = cachedAckRef.current?.key === ackKey ? cachedAckRef.current.wav : null;
      void engineRef.current.playCachedAck(wav, t("workspace:alfiVoiceAckCue"));
    }, TOOL_ACK_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [callActive, view?.busy, view?.activityHint, alfiSpeaking, slowBrainGoal, t]);

  useEffect(() => {
    if (!callActive || !engineRef.current) return;
    if (userSpeaking || transcribing || alfiSpeaking || ttsPending || awaitingReply || view?.thinking || view?.busy) return;
    if (deferredNoticesRef.current.length === 0) {
      if (!warmingUp) {
        scheduleIdleAckPrefetch(voiceStateRef.current);
      }
      return;
    }

    const timer = window.setTimeout(() => {
      const engine = engineRef.current;
      if (!engine || userSpeakingRef.current || alfiSpeakingRef.current || inFlightAsrCountRef.current > 0) return;
      const next = deferredNoticesRef.current.shift();
      if (!next) return;
      const currentSettings = voiceStateRef.current?.settings;
      const { clauses } = splitSpeechClauses(next.text, { isFirst: true, flush: true });
      for (const clause of clauses) {
        engine.enqueueClause(clause, {
          modelId: currentSettings?.ttsModelId,
          speakerId: currentSettings?.speakerId,
          speed: currentSettings?.speed,
        });
      }
    }, 360);
    return () => window.clearTimeout(timer);
  }, [callActive, userSpeaking, transcribing, alfiSpeaking, ttsPending, awaitingReply, warmingUp, view?.thinking, view?.busy, view?.sequence, scheduleIdleAckPrefetch]);

  const effectiveDelayedThinking = waitingWithoutOutput && delayedThinking;

  const phase: AlfiCallPhase = useMemo(() => resolveAlfiCallPhase({
    connecting,
    callActive,
    alfiSpeaking,
    userSpeaking,
    transcribing,
    ttsPending,
    awaitingReply,
    hasStreamingText: Boolean(streamingSubtitle),
    viewBusy: Boolean(view?.busy),
    viewThinking: Boolean(view?.thinking),
    hasActivityHint: Boolean(view?.activityHint),
    delayedThinking: effectiveDelayedThinking,
    backgroundHandoff: Boolean(slowBrainGoal),
  }), [
    connecting,
    callActive,
    alfiSpeaking,
    userSpeaking,
    transcribing,
    ttsPending,
    awaitingReply,
    streamingSubtitle,
    view?.busy,
    view?.thinking,
    view?.activityHint,
    effectiveDelayedThinking,
    slowBrainGoal,
  ]);

  return useMemo(() => ({
    voiceState,
    voiceLoaded,
    modelsReady,
    callActive,
    expanded,
    setExpanded,
    phase,
    warmingUp,
    activityHint: view?.activityHint,
    slowBrainGoal,
    muted,
    subscribeLevels,
    liveSubtitle,
    streamingSubtitle,
    lastUserTranscript,
    callError,
    setupOpen,
    setSetupOpen,
    startCall,
    endCall,
    toggleMute,
    interruptAlfi,
    downloadDefaultBundle,
    startModelDownload,
    cancelModelDownload,
    removeModel,
    saveVoiceSettings,
    previewVoice,
    stopPreview,
    previewing,
    previewError,
  }), [
    voiceState,
    voiceLoaded,
    modelsReady,
    callActive,
    expanded,
    phase,
    warmingUp,
    view?.activityHint,
    slowBrainGoal,
    muted,
    subscribeLevels,
    liveSubtitle,
    streamingSubtitle,
    lastUserTranscript,
    callError,
    setupOpen,
    startCall,
    endCall,
    toggleMute,
    interruptAlfi,
    downloadDefaultBundle,
    startModelDownload,
    cancelModelDownload,
    removeModel,
    saveVoiceSettings,
    previewVoice,
    stopPreview,
    previewing,
    previewError,
  ]);
}
