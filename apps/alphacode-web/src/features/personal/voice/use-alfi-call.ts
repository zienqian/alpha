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
  // When System 2 is asynchronously executing a Fast Brain handoff in the background,
  // keep the call phase in calm "listening" so the user knows they can keep talking freely.
  if (input.backgroundHandoff) return "listening";
  if (input.hasActivityHint && (input.viewBusy || input.viewThinking)) return "thinking";
  if (input.viewBusy || input.viewThinking) {
    return input.delayedThinking ? "thinking" : "responding";
  }
  return "listening";
}

const DELAYED_THINKING_MS = 2200;
const IDLE_ACK_PREFETCH_DELAY_MS = 650;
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
    overrides?: Partial<Pick<VoiceSettings, "ttsModelId" | "speakerId" | "speed" | "instruct">>,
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
  const [pendingAutoStart, setPendingAutoStart] = useState(false);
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

  // Per-call message speech tracking.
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
    if (code === "QWEN3_INSUFFICIENT_VRAM") return t("workspace:alfiVoiceErrorVram");
    if (code === "QWEN3_TTS_TIMEOUT" || code === "PREVIEW_TIMEOUT") return t("workspace:alfiVoiceErrorTimeout");
    if (code === "QWEN3_RUNTIME_NOT_INSTALLED") return t("workspace:alfiVoiceErrorRuntime");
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

  // Proactively pre-warm voice engines in the background shortly after entering Alfi
  // so ASR + fast fallback TTS (and GPU TTS) are already hot before the user clicks Call.
  useEffect(() => {
    if (disabled) return;
    const controller = new AbortController();
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const initial = voiceStateRef.current ?? await fetchVoiceState();
          if (cancelled || controller.signal.aborted) return;
          setVoiceState(initial);
          voiceStateRef.current = initial;
          setVoiceLoaded(true);
          if (!initial.available) return;
          const activeTts = initial.models.find(m => m.id === initial.settings.ttsModelId);
          const activeAsr = initial.models.find(m => m.id === initial.settings.asrModelId);
          if (activeTts?.status !== "installed" || activeAsr?.status !== "installed") return;
          const alreadyHot = initial.activeAsrLoaded === initial.settings.asrModelId
            && initial.activeTtsLoaded === initial.settings.ttsModelId;
          if (alreadyHot) return;
          const warmed = await warmupVoiceEngine({ background: true, signal: controller.signal });
          if (!cancelled && warmed) {
            setVoiceState(warmed);
            voiceStateRef.current = warmed;
          }
        } catch {
          // Best-effort background pre-warm; ignore errors until user explicitly starts a call.
        }
      })();
    }, 500);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [disabled]);

  // Only keep the voice SSE stream open while the setup dialog or call is active.
  useEffect(() => {
    if (!setupOpen && !callActive) return;
    const controller = new AbortController();
    let active = true;

    void (async () => {
      try {
        const initial = await fetchVoiceState();
        if (!active) return;
        setVoiceState(initial);
        setVoiceLoaded(true);
        await subscribeVoiceState(
          next => {
            if (!active) return;
            setVoiceState(next);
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
  }, [setupOpen, callActive]);

  const modelsReady = useMemo(() => {
    if (!voiceState?.available || !Array.isArray(voiceState.models)) return false;
    const activeTts = voiceState.models.find(m => m.id === voiceState.settings?.ttsModelId);
    const activeAsr = voiceState.models.find(m => m.id === voiceState.settings?.asrModelId);
    return activeTts?.status === "installed" && activeAsr?.status === "installed";
  }, [voiceState]);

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
    setPendingAutoStart(false);
  }, [cancelAckPrefetch, clearAwaitingSafetyTimer]);

  // Ensure mic & audio engine are cleaned up on unmount.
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
    // Ignore any remaining tail of currently streaming messages.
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
      // Never compete with an active user turn or live TTS queue.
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
        instruct: s.instruct,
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

  const launchCallEngine = useCallback(async (preUnlockedCtx?: AudioContext | null) => {
    if (disabled) {
      void preUnlockedCtx?.close().catch(() => undefined);
      return;
    }
    stopPreview();
    setCallError(null);
    setConnecting(true);

    // Snapshot existing messages so prior chat history is not read aloud.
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

    // Kick off non-blocking backend warmup (ASR + fast CPU fallback ready immediately,
    // GPU Qwen3-TTS upgrades silently in background so the first turn never blocks!).
    warmupAbortRef.current?.abort();
    cancelAckPrefetch();
    const warmupController = new AbortController();
    warmupAbortRef.current = warmupController;
    const prevVoiceState = voiceStateRef.current;
    const needsAsrWarmup = Boolean(
      prevVoiceState && prevVoiceState.activeAsrLoaded !== prevVoiceState.settings.asrModelId,
    );
    if (needsAsrWarmup) setWarmingUp(true);
    void warmupVoiceEngine({ background: true, signal: warmupController.signal })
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
      onUtterance(wavBytes) {
        cancelAckPrefetch();
        clearAwaitingSafetyTimer();
        setUserSpeaking(false);
        setAwaitingReply(true);
        setDelayedThinking(false);
        setStreamingSubtitle("");
        inFlightAsrCountRef.current += 1;

        // Only reveal a "transcribing" state if local ASR takes longer than 420ms;
        // normal ~140ms SenseVoice turns glide directly into Fast Brain streaming.
        if (transcribingDelayRef.current === null) {
          transcribingDelayRef.current = window.setTimeout(() => {
            transcribingDelayRef.current = null;
            if (inFlightAsrCountRef.current > 0) setTranscribing(true);
          }, 420);
        }

        // Cancel any previous fast voice turn and pre-ignore its assistant bubble so
        // the SSE message mirror never double-speaks audio already streamed by `/api/voice/turn`.
        asrAbortRef.current?.abort();
        const controller = new AbortController();
        asrAbortRef.current = controller;

        const requestId = crypto.randomUUID();
        ignoredMessageIdsRef.current.add(`fast-voice:${requestId}`);
        const currentSettings = voiceStateRef.current?.settings;

        let turnStreamingText = "";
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
          wavBytes,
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
                  // Only stop prior playback once ASR confirms real speech (not a cough/click).
                  ensureExternalPlaybackStarted();
                  setLastUserTranscript(transcript);
                  ackPlayedForTurnRef.current = false;
                }
              } else if (event.type === "text-delta") {
                if (!receivedTranscript) clearTranscribingBadge();
                ensureExternalPlaybackStarted();
                turnStreamingText += event.text;
                setStreamingSubtitle(turnStreamingText);
                setDelayedThinking(false);
              } else if (event.type === "clause") {
                currentClauseText = event.text;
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
        // Tool-safe & Dual-Brain-safe barge-in: stop Fast Brain + TTS immediately, but NEVER
        // abort an in-flight Slow Brain handoff or tool execution so background work always lands.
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
  }, [cancelAckPrefetch, clearAwaitingSafetyTimer, disabled, formatVoiceError, scheduleIdleAckPrefetch, stopPreview]);

  const startCall = useCallback(async () => {
    if (disabled || callActive || connecting) return;
    setCallError(null);

    // Unlock an AudioContext synchronously inside the user's click gesture before any awaits.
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
      setPendingAutoStart(true);
      setSetupOpen(true);
      return;
    }

    await launchCallEngine(preUnlockedCtx);
  }, [callActive, connecting, disabled, formatVoiceError, launchCallEngine]);

  // If the user triggered Call while models were missing, auto-start once downloads complete.
  useEffect(() => {
    if (!pendingAutoStart || !modelsReady || callActive || connecting) return;
    setPendingAutoStart(false);
    setSetupOpen(false);
    void launchCallEngine();
  }, [pendingAutoStart, modelsReady, callActive, connecting, launchCallEngine]);

  // Stream newly arriving assistant messages into local TTS clause-by-clause.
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
        // Polite background notice delivery: if a live turn is in progress, defer
        // speaking this background worker update until the conversation hits a quiet pause.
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
        // Polite Slow Brain handoff delivery: if the user is actively speaking with Fast Brain,
        // wait until Slow Brain finishes and defer speaking its report to the next quiet pause.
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
            instruct: currentSettings?.instruct,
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

    // Clear turn waiting state once backend has finished and no local ASR/TTS is pending.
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
    setVoiceState(res.state);
  }, []);

  const cancelModelDownload = useCallback(async (modelId: string) => {
    const res = await cancelVoiceDownload(modelId);
    setVoiceState(res.state);
  }, []);

  const removeModel = useCallback(async (modelId: string) => {
    const res = await deleteVoiceModel(modelId);
    setVoiceState(res.state);
  }, []);

  const downloadDefaultBundle = useCallback(async () => {
    const current = voiceStateRef.current;
    if (!current) return;
    const targets = [current.settings.ttsModelId, current.settings.asrModelId];
    for (const id of targets) {
      const item = current.models.find(m => m.id === id);
      if (item && item.status !== "installed" && item.status !== "downloading" && item.status !== "extracting") {
        const res = await downloadVoiceModel(id);
        setVoiceState(res.state);
      }
    }
  }, []);

  const saveVoiceSettings = useCallback(async (patch: Partial<VoiceSettings>) => {
    setPreviewError(null);
    cachedAckRef.current = null;
    const next = await updateVoiceSettings(patch);
    voiceStateRef.current = next;
    setVoiceState(next);
  }, []);

  const previewVoice = useCallback(async (
    sampleText: string,
    overrides?: Partial<Pick<VoiceSettings, "ttsModelId" | "speakerId" | "speed" | "instruct">>,
  ) => {
    const current = voiceStateRef.current;
    if (!current) return;

    stopPreview();
    setPreviewError(null);
    const generation = ++previewGenerationRef.current;
    setPreviewing(true);

    // Unlock AudioContext synchronously inside the user's click gesture BEFORE any async fetch.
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
    const targetInstruct = overrides?.instruct ?? current.settings.instruct;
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
          instruct: targetInstruct,
          allowFallback: false,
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
          const startAt = Math.max(now + 0.012, nextStartTime);
          nextStartTime = startAt + audioBuffer.duration;
          lastExpectedEndMs = Math.max(500, Math.ceil((nextStartTime - now) * 1000) + 1500);
          lastSource = source;
          source.start(startAt);
        },
      );

      window.clearTimeout(timeoutId);
      if (generation !== previewGenerationRef.current || controller.signal.aborted) return;

      // Save full stitched preview in LRU memory cache for instant (<5ms) replays.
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

      // Wait until the final scheduled streaming chunk finishes playing.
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

  // Only escalate from calm "responding" to "thinking" if a turn genuinely waits
  // past DELAYED_THINKING_MS with zero text output, zero pending TTS, and no active speech.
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
    if (!waitingWithoutOutput) {
      setDelayedThinking(false);
      return;
    }
    const timer = window.setTimeout(() => {
      setDelayedThinking(true);
    }, DELAYED_THINKING_MS);
    return () => window.clearTimeout(timer);
  }, [waitingWithoutOutput]);

  // Reset ack flag whenever a turn ends; play a subtle pre-cached ack only if Slow Brain is
  // running directly without Fast Brain having already acknowledged the user verbally.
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

  // Drain deferred background worker notices once the live conversation returns to quiet listening.
  useEffect(() => {
    if (!callActive || !engineRef.current) return;
    if (userSpeaking || transcribing || alfiSpeaking || ttsPending || awaitingReply || view?.thinking || view?.busy) return;
    if (deferredNoticesRef.current.length === 0) {
      // Quiet window: lazily pre-cache the short spoken ack if it wasn't cached yet.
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
          instruct: currentSettings?.instruct,
        });
      }
    }, 360);
    return () => window.clearTimeout(timer);
  }, [callActive, userSpeaking, transcribing, alfiSpeaking, ttsPending, awaitingReply, warmingUp, view?.thinking, view?.busy, view?.sequence, scheduleIdleAckPrefetch]);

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
    delayedThinking,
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
    delayedThinking,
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
