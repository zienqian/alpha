import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "@/i18n/react";
import { cancelAlfiRun, type AlfiMessage, type AlfiStateView } from "../api";
import {
  cancelVoiceDownload,
  deleteVoiceModel,
  downloadVoiceModel,
  fetchVoiceState,
  subscribeVoiceState,
  synthesizeVoiceClause,
  transcribeVoiceAudio,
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
  | "thinking"
  | "speaking";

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
  readonly muted: boolean;
  readonly subscribeLevels: (listener: (inputLevel: number, outputLevel: number) => void) => () => void;
  readonly liveSubtitle: string;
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
  readonly previewVoice: (sampleText: string) => Promise<void>;
  readonly previewing: boolean;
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
  const [liveSubtitle, setLiveSubtitle] = useState("");
  const [lastUserTranscript, setLastUserTranscript] = useState("");
  const [callError, setCallError] = useState<string | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [previewing, setPreviewing] = useState(false);

  const engineRef = useRef<AudioCallEngine | null>(null);
  const levelListenersRef = useRef<Set<(inputLevel: number, outputLevel: number) => void>>(new Set());
  const asrAbortRef = useRef<AbortController | null>(null);
  const warmupAbortRef = useRef<AbortController | null>(null);
  const transcribingDelayRef = useRef<number | null>(null);
  const inFlightAsrCountRef = useRef(0);
  const cachedAckRef = useRef<{ key: string; wav: ArrayBuffer } | null>(null);
  const ackPlayedForTurnRef = useRef(false);
  const deferredNoticesRef = useRef<Array<{ id: string; text: string }>>([]);
  const viewRef = useRef<AlfiStateView | null>(view);
  viewRef.current = view;
  const voiceStateRef = useRef<VoiceStateView | null>(voiceState);
  voiceStateRef.current = voiceState;
  const onSendVoiceTextRef = useRef(onSendVoiceText);
  onSendVoiceTextRef.current = onSendVoiceText;
  const userSpeakingRef = useRef(false);
  userSpeakingRef.current = userSpeaking;
  const alfiSpeakingRef = useRef(false);
  alfiSpeakingRef.current = alfiSpeaking;

  // Per-call message speech tracking.
  const ignoredMessageIdsRef = useRef<Set<string>>(new Set());
  const completedMessageIdsRef = useRef<Set<string>>(new Set());
  const spokenLengthByMsgRef = useRef<Map<string, number>>(new Map());
  const previewCtxRef = useRef<AudioContext | null>(null);

  const subscribeLevels = useCallback((listener: (inputLevel: number, outputLevel: number) => void) => {
    levelListenersRef.current.add(listener);
    return () => {
      levelListenersRef.current.delete(listener);
    };
  }, []);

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

  const endCall = useCallback(() => {
    asrAbortRef.current?.abort();
    asrAbortRef.current = null;
    warmupAbortRef.current?.abort();
    warmupAbortRef.current = null;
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
    setUserSpeaking(false);
    setTranscribing(false);
    setAlfiSpeaking(false);
    setMuted(false);
    for (const listener of levelListenersRef.current) listener(0, 0);
    setLiveSubtitle("");
    setPendingAutoStart(false);
  }, []);

  // Ensure mic & audio engine are cleaned up on unmount.
  useEffect(() => () => {
    asrAbortRef.current?.abort();
    warmupAbortRef.current?.abort();
    if (transcribingDelayRef.current !== null) {
      window.clearTimeout(transcribingDelayRef.current);
      transcribingDelayRef.current = null;
    }
    engineRef.current?.close();
    void previewCtxRef.current?.close().catch(() => undefined);
  }, []);

  const interruptAlfi = useCallback(() => {
    engineRef.current?.stopPlayback();
    // Ignore any remaining tail of currently streaming messages.
    const currentMessages = viewRef.current?.messages ?? [];
    for (const msg of currentMessages) {
      if (msg.role === "assistant" && msg.streaming) {
        completedMessageIdsRef.current.add(msg.id);
      }
    }
    setAlfiSpeaking(false);
    setLiveSubtitle("");
    if (viewRef.current?.busy || viewRef.current?.thinking) {
      void cancelAlfiRun().catch(() => undefined);
    }
  }, []);

  const launchCallEngine = useCallback(async () => {
    if (disabled) return;
    setCallError(null);
    setConnecting(true);

    // Snapshot existing messages so prior chat history is not read aloud.
    const existing = viewRef.current?.messages ?? [];
    ignoredMessageIdsRef.current = new Set(existing.map(m => m.id));
    completedMessageIdsRef.current = new Set();
    spokenLengthByMsgRef.current = new Map();
    deferredNoticesRef.current = [];
    ackPlayedForTurnRef.current = false;

    const engine = new AudioCallEngine({
      onSpeechStart() {
        setUserSpeaking(true);
        setCallError(null);
      },
      onSpeechCancel() {
        setUserSpeaking(false);
      },
      onUtterance(wavBytes) {
        setUserSpeaking(false);
        inFlightAsrCountRef.current += 1;
        // Only reveal a "transcribing" state if local ASR takes longer than 450ms;
        // normal ~200ms SenseVoice turns transition seamlessly without visual jitter.
        if (transcribingDelayRef.current === null) {
          transcribingDelayRef.current = window.setTimeout(() => {
            transcribingDelayRef.current = null;
            if (inFlightAsrCountRef.current > 0) setTranscribing(true);
          }, 450);
        }

        const controller = new AbortController();
        asrAbortRef.current = controller;

        void transcribeVoiceAudio(wavBytes, { sampleRate: 16000, signal: controller.signal })
          .then(result => {
            inFlightAsrCountRef.current = Math.max(0, inFlightAsrCountRef.current - 1);
            if (inFlightAsrCountRef.current === 0) {
              if (transcribingDelayRef.current !== null) {
                window.clearTimeout(transcribingDelayRef.current);
                transcribingDelayRef.current = null;
              }
              setTranscribing(false);
            }
            if (controller.signal.aborted) return;
            const transcript = result.text.trim();
            // Ignore empty or pure-punctuation artifacts.
            const meaningful = transcript.replace(/[\s，,。.！？!?、；;：:…~～'"()（）[\]【】-]+/g, "");
            if (!meaningful) return;
            setLastUserTranscript(transcript);
            ackPlayedForTurnRef.current = false;
            onSendVoiceTextRef.current(transcript);
          })
          .catch(error => {
            inFlightAsrCountRef.current = Math.max(0, inFlightAsrCountRef.current - 1);
            if (inFlightAsrCountRef.current === 0) {
              if (transcribingDelayRef.current !== null) {
                window.clearTimeout(transcribingDelayRef.current);
                transcribingDelayRef.current = null;
              }
              setTranscribing(false);
            }
            if (controller.signal.aborted) return;
            const code = error instanceof Error ? error.message : "ASR_FAILED";
            setCallError(code);
          });
      },
      onBargeIn() {
        const currentMessages = viewRef.current?.messages ?? [];
        for (const msg of currentMessages) {
          if (msg.role === "assistant" && msg.streaming) {
            completedMessageIdsRef.current.add(msg.id);
          }
        }
        setAlfiSpeaking(false);
        setLiveSubtitle("");
        // Tool-safe barge-in: stop speaking immediately, but NEVER abort an in-flight
        // tool call (such as `alphacode task dispatch`) so background work always lands.
        const isRunningTool = Boolean(viewRef.current?.activityHint);
        if (!isRunningTool && (viewRef.current?.busy || viewRef.current?.thinking)) {
          void cancelAlfiRun().catch(() => undefined);
        }
      },
      onPlaybackChange(speaking, activeClause) {
        setAlfiSpeaking(speaking);
        if (speaking && activeClause) {
          setLiveSubtitle(activeClause);
        } else if (!speaking) {
          setLiveSubtitle("");
        }
      },
      onLevels(inLevel, outLevel) {
        for (const listener of levelListenersRef.current) {
          listener(inLevel, outLevel);
        }
      },
      onError(code) {
        setCallError(code);
      },
    });

    try {
      await engine.start();
      engineRef.current = engine;
      setConnecting(false);
      setCallActive(true);
      setExpanded(true);
      setMuted(false);

      // Warm up GPU TTS (Qwen3 + CUDA Graph) and CPU ASR in the background as soon as the call connects,
      // and pre-cache a crisp 2-word spoken ack for instant feedback during tool dispatches.
      warmupAbortRef.current?.abort();
      const warmupController = new AbortController();
      warmupAbortRef.current = warmupController;
      void warmupVoiceEngine(warmupController.signal)
        .then(nextState => {
          if (warmupController.signal.aborted) return;
          if (nextState) setVoiceState(nextState);
          const s = (nextState ?? voiceStateRef.current)?.settings;
          if (!s) return;
          const ackKey = `${s.ttsModelId}:${s.speakerId}`;
          if (cachedAckRef.current?.key === ackKey) return;
          return synthesizeVoiceClause({
            text: t("workspace:alfiVoiceAckCue"),
            modelId: s.ttsModelId,
            speakerId: s.speakerId,
            speed: s.speed,
            instruct: s.instruct,
            signal: warmupController.signal,
          }).then(wav => {
            if (!warmupController.signal.aborted && wav) {
              cachedAckRef.current = { key: ackKey, wav };
            }
          });
        })
        .catch(() => undefined);
    } catch (error) {
      engine.close();
      setConnecting(false);
      const code = error instanceof Error ? error.message : "MIC_PERMISSION_DENIED";
      setCallError(code);
    }
  }, [disabled, t]);

  const startCall = useCallback(async () => {
    if (disabled || callActive || connecting) return;
    setCallError(null);

    let latest = voiceStateRef.current;
    if (!latest) {
      try {
        latest = await fetchVoiceState();
        setVoiceState(latest);
        setVoiceLoaded(true);
      } catch {
        setCallError("VOICE_UNAVAILABLE");
        return;
      }
    }

    if (!latest.available) {
      setSetupOpen(true);
      return;
    }

    const activeTts = latest.models.find(m => m.id === latest.settings.ttsModelId);
    const activeAsr = latest.models.find(m => m.id === latest.settings.asrModelId);
    if (activeTts?.status !== "installed" || activeAsr?.status !== "installed") {
      setPendingAutoStart(true);
      setSetupOpen(true);
      return;
    }

    await launchCallEngine();
  }, [callActive, connecting, disabled, launchCallEngine]);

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

    for (const msg of view.messages as readonly AlfiMessage[]) {
      if (msg.role !== "assistant") continue;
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
  }, [callActive, t, view]);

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
    const next = await updateVoiceSettings(patch);
    setVoiceState(next);
  }, []);

  const previewVoice = useCallback(async (sampleText: string) => {
    const current = voiceStateRef.current;
    if (!current || previewing) return;
    setPreviewing(true);
    try {
      const wavBuffer = await synthesizeVoiceClause({
        text: sampleText,
        modelId: current.settings.ttsModelId,
        speakerId: current.settings.speakerId,
        speed: current.settings.speed,
        instruct: current.settings.instruct,
      });
      if (!wavBuffer) return;
      const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtx) return;
      const ctx = previewCtxRef.current ?? new AudioCtx();
      previewCtxRef.current = ctx;
      if (ctx.state === "suspended") await ctx.resume().catch(() => undefined);
      const audioBuffer = await ctx.decodeAudioData(wavBuffer.slice(0));
      const source = ctx.createBufferSource();
      source.buffer = audioBuffer;
      source.connect(ctx.destination);
      await new Promise<void>(resolve => {
        source.onended = () => resolve();
        source.start();
      });
    } finally {
      setPreviewing(false);
    }
  }, [previewing]);

  // Reset ack flag whenever a turn ends; play a subtle pre-cached ack if Alfi is
  // running a background tool dispatch for >900ms without having spoken yet.
  useEffect(() => {
    if (!callActive || !view?.busy) {
      ackPlayedForTurnRef.current = false;
      return;
    }
    if (!view.activityHint || alfiSpeaking || ackPlayedForTurnRef.current) return;
    const timer = window.setTimeout(() => {
      if (!engineRef.current || alfiSpeakingRef.current || userSpeakingRef.current || ackPlayedForTurnRef.current) return;
      ackPlayedForTurnRef.current = true;
      const s = voiceStateRef.current?.settings;
      const ackKey = s ? `${s.ttsModelId}:${s.speakerId}` : "";
      const wav = cachedAckRef.current?.key === ackKey ? cachedAckRef.current.wav : null;
      void engineRef.current.playCachedAck(wav, t("workspace:alfiVoiceAckCue"));
    }, 900);
    return () => window.clearTimeout(timer);
  }, [callActive, view?.busy, view?.activityHint, alfiSpeaking, t]);

  // Drain deferred background worker notices once the live conversation returns to quiet listening.
  useEffect(() => {
    if (!callActive || !engineRef.current) return;
    if (userSpeaking || transcribing || alfiSpeaking || view?.thinking || view?.busy) return;
    if (deferredNoticesRef.current.length === 0) return;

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
  }, [callActive, userSpeaking, transcribing, alfiSpeaking, view?.thinking, view?.busy, view?.sequence]);

  const phase: AlfiCallPhase = useMemo(() => {
    if (connecting) return "connecting";
    if (!callActive) return "idle";
    if (alfiSpeaking) return "speaking";
    if (transcribing) return "transcribing";
    if (userSpeaking) return "user_speaking";
    if (view?.thinking || view?.busy) return "thinking";
    return "listening";
  }, [connecting, callActive, alfiSpeaking, transcribing, userSpeaking, view?.thinking, view?.busy]);

  return useMemo(() => ({
    voiceState,
    voiceLoaded,
    modelsReady,
    callActive,
    expanded,
    setExpanded,
    phase,
    muted,
    subscribeLevels,
    liveSubtitle,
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
    previewing,
  }), [
    voiceState,
    voiceLoaded,
    modelsReady,
    callActive,
    expanded,
    phase,
    muted,
    subscribeLevels,
    liveSubtitle,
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
    previewing,
  ]);
}
