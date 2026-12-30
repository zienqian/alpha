import {
  closeVoiceVadSession,
  createVoiceVadSession,
  feedVoiceVadSession,
  resetVoiceVadSession,
  synthesizeVoiceStream,
} from "./api";
import { downsampleTo16k, encodePcm16Wav } from "./speech-chunker";
import { SpeechPacer } from "./speech-pacer";

export interface AudioCallEngineCallbacks {
  readonly onCalibratingChange?: (calibrating: boolean) => void;
  readonly onSpeechStart: () => void;
  readonly onSpeechCancel?: () => void;
  /** Emitted when server Silero VAD closes a voiced turn (audio already buffered on server). */
  readonly onUtteranceId?: (utteranceId: string) => void;
  /** Fallback when local energy VAD is used (e.g. VAD session unavailable). */
  readonly onUtterance?: (wavBytes: Uint8Array) => void;
  readonly onBargeIn: () => void;
  readonly onPlaybackChange: (speaking: boolean, activeClause?: string) => void;
  readonly onPendingSpeechChange?: (pending: boolean) => void;
  readonly onLevels: (inputLevel: number, outputLevel: number) => void;
  readonly onError: (code: string) => void;
}

interface PendingAudioItem {
  readonly text: string;
  readonly modelId?: string;
  readonly speakerId?: number;
  readonly speed?: number;
}

const TARGET_SAMPLE_RATE = 16000;
/** 2 × 512 samples (64 ms) batched per loopback Silero VAD feed for crisp endpointing & barge-in. */
const VAD_BATCH_SAMPLES = 512 * 2;
const PRE_ROLL_MAX_SAMPLES = Math.round(TARGET_SAMPLE_RATE * 0.48);
const MAX_UTTERANCE_SAMPLES = TARGET_SAMPLE_RATE * 24;
const MIN_UTTERANCE_SAMPLES = Math.round(TARGET_SAMPLE_RATE * 0.22);
const MIN_VOICED_MS = 160;
const SILENCE_HANGOVER_MS = 352;
const SPEECH_START_MIN_MS = 160;
const BARGE_IN_MIN_MS = 640;
const POST_PLAYBACK_ECHO_GUARD_MS = 140;
const WORKLET_MODULE_URL = "/voice-capture-worklet.js";
/** Crisp 20 ms Web Audio scheduling cushion (SpeechPacer handles real synthesis jitter). */
const INITIAL_PLAYBACK_CUSHION_SEC = 0.02;

function computeRms(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < samples.length; i++) {
    const v = samples[i] ?? 0;
    sumSq += v * v;
  }
  return Math.sqrt(sumSq / samples.length);
}

function concatChunks(chunks: readonly Float32Array[]): Float32Array {
  let total = 0;
  for (const chunk of chunks) total += chunk.length;
  const out = new Float32Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function float32ToPcm16Bytes(samples: Float32Array): Uint8Array {
  const out = new Uint8Array(samples.length * 2);
  const view = new DataView(out.buffer);
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i] ?? 0));
    view.setInt16(i * 2, clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff), true);
  }
  return out;
}

export class AudioCallEngine {
  private readonly callbacks: AudioCallEngineCallbacks;
  private ctx: AudioContext | null = null;
  private stream: MediaStream | null = null;
  private micSource: MediaStreamAudioSourceNode | null = null;
  private workletNode: AudioWorkletNode | null = null;
  private processor: ScriptProcessorNode | null = null;
  private silentSink: GainNode | null = null;
  private outputGain: GainNode | null = null;
  private outputAnalyser: AnalyserNode | null = null;
  private analyserBins: Uint8Array<ArrayBuffer> | null = null;
  private levelTimer: number | null = null;

  private closed = false;
  private muted = false;
  private inputPaused = false;
  private playbackGeneration = 0;
  private activeSources = new Set<AudioBufferSourceNode>();
  private activeFetches = new Set<AbortController>();
  private pendingQueue: PendingAudioItem[] = [];
  private drainingQueue = false;
  private externalStreamCount = 0;
  private nextStartTime = 0;
  private isSpeaking = false;
  private pendingSpeechNotified = false;
  private activeClauseText: string | undefined;
  private smoothedInputLevel = 0;
  private echoGuardUntilMs = 0;
  private sourceSafetyTimers = new Map<AudioBufferSourceNode, number>();
  private externalPacer: SpeechPacer | null = null;
  private externalPacerGeneration: number | null = null;
  private priorTtsRho: number | undefined;
  private scheduleChain: Promise<void> = Promise.resolve();

  // Server-side Silero VAD session state
  private vadSessionId: string | null = null;
  private vadBatchChunks: Float32Array[] = [];
  private vadBatchSamples = 0;
  private vadFeedInFlight = false;
  private vadPendingBatches: Uint8Array[] = [];
  private vadFeedAbort: AbortController | null = null;

  // Fallback local energy VAD state (only active if server VAD session failed to initialize)
  private noiseFloor = 0.015;
  private speechActive = false;
  private speechOnsetMs = 0;
  private bargeInAccumMs = 0;
  private silenceAccumMs = 0;
  private utterancePeakRms = 0;
  private utteranceVoicedMs = 0;
  private preRollChunks: Float32Array[] = [];
  private preRollSampleCount = 0;
  private utteranceChunks: Float32Array[] = [];
  private utteranceSampleCount = 0;

  constructor(callbacks: AudioCallEngineCallbacks) {
    this.callbacks = callbacks;
  }

  async start(preUnlockedCtx?: AudioContext | null): Promise<void> {
    if (this.closed) return;
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error("MIC_UNSUPPORTED");
    }

    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) {
      throw new Error("AUDIO_CONTEXT_UNSUPPORTED");
    }

    const ctx = preUnlockedCtx && preUnlockedCtx.state !== "closed" ? preUnlockedCtx : new AudioCtx();
    if (ctx.state === "suspended") {
      // Kick off resume without blocking getUserMedia — Chromium may keep resume() pending
      // until audio capture is granted or a user gesture occurs.
      void ctx.resume().catch(() => undefined);
    }

    // Create server-side Silero VAD session concurrently with mic permission acquisition.
    const vadSessionPromise = createVoiceVadSession().catch(() => null);

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1,
        },
        video: false,
      });
    } catch (error) {
      void vadSessionPromise.then(info => {
        if (info?.sessionId) void closeVoiceVadSession(info.sessionId).catch(() => undefined);
      });
      if (!preUnlockedCtx) void ctx.close().catch(() => undefined);
      throw error;
    }

    const vadInfo = await vadSessionPromise;
    if (this.closed) {
      if (vadInfo?.sessionId) void closeVoiceVadSession(vadInfo.sessionId).catch(() => undefined);
      stream.getTracks().forEach(track => track.stop());
      if (!preUnlockedCtx) void ctx.close().catch(() => undefined);
      return;
    }

    this.vadSessionId = vadInfo?.sessionId ?? null;

    if (ctx.state === "suspended") {
      await Promise.race([
        ctx.resume().catch(() => undefined),
        new Promise<void>(resolve => window.setTimeout(resolve, 400)),
      ]);
    }

    const outputGain = ctx.createGain();
    outputGain.gain.value = 1;
    const outputAnalyser = ctx.createAnalyser();
    outputAnalyser.fftSize = 256;
    outputGain.connect(outputAnalyser);
    outputAnalyser.connect(ctx.destination);

    const micSource = ctx.createMediaStreamSource(stream);
    const silentSink = ctx.createGain();
    silentSink.gain.value = 0;

    let workletNode: AudioWorkletNode | null = null;
    let processor: ScriptProcessorNode | null = null;
    if (ctx.audioWorklet && typeof AudioWorkletNode !== "undefined") {
      try {
        await ctx.audioWorklet.addModule(WORKLET_MODULE_URL);
        if (this.closed) {
          if (this.vadSessionId) {
            void closeVoiceVadSession(this.vadSessionId).catch(() => undefined);
            this.vadSessionId = null;
          }
          stream.getTracks().forEach(track => track.stop());
          if (!preUnlockedCtx) void ctx.close().catch(() => undefined);
          return;
        }
        workletNode = new AudioWorkletNode(ctx, "voice-capture-processor", {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          channelCount: 1,
        });
        workletNode.port.onmessage = event => {
          if (this.closed) return;
          const pcm16k = event.data;
          if (pcm16k instanceof Float32Array) {
            this.handleMicFrame(pcm16k);
          }
        };
        micSource.connect(workletNode);
        workletNode.connect(silentSink);
        silentSink.connect(ctx.destination);
      } catch {
        workletNode = null;
      }
    }

    if (!workletNode) {
      processor = ctx.createScriptProcessor(1024, 1, 1);
      processor.onaudioprocess = event => {
        if (this.closed) return;
        const input = event.inputBuffer.getChannelData(0);
        const pcm16k = downsampleTo16k(input, ctx.sampleRate);
        this.handleMicFrame(pcm16k);
      };
      micSource.connect(processor);
      processor.connect(silentSink);
      silentSink.connect(ctx.destination);
    }

    this.stream = stream;
    this.ctx = ctx;
    this.micSource = micSource;
    this.workletNode = workletNode;
    this.processor = processor;
    this.silentSink = silentSink;
    this.outputGain = outputGain;
    this.outputAnalyser = outputAnalyser;
    this.analyserBins = new Uint8Array(new ArrayBuffer(outputAnalyser.frequencyBinCount));

    this.levelTimer = window.setInterval(() => {
      if (this.closed) return;
      const outLevel = this.readOutputLevel();
      this.callbacks.onLevels(this.muted || this.inputPaused ? 0 : this.smoothedInputLevel, outLevel);
    }, 85);
  }

  setMuted(muted: boolean) {
    this.muted = muted;
    if (muted) {
      this.resetVadState();
      this.smoothedInputLevel = 0;
    }
  }

  setInputPaused(paused: boolean) {
    this.inputPaused = paused;
    if (paused) {
      this.resetVadState();
    } else {
      this.echoGuardUntilMs = performance.now() + 60;
    }
  }

  enqueueClause(
    text: string,
    options: { readonly modelId?: string; readonly speakerId?: number; readonly speed?: number } = {},
  ) {
    if (this.closed) return;
    const trimmed = text.trim();
    if (!trimmed) return;

    this.pendingQueue.push({
      text: trimmed,
      modelId: options.modelId,
      speakerId: options.speakerId,
      speed: options.speed,
    });
    this.notifyPendingSpeech();
    if (!this.drainingQueue) {
      void this.drainPlaybackQueue(this.playbackGeneration);
    }
  }

  hasPendingSpeech(): boolean {
    return this.isSpeaking || this.pendingQueue.length > 0 || this.activeSources.size > 0 || this.drainingQueue || this.externalStreamCount > 0;
  }

  getPlaybackGeneration(): number {
    return this.playbackGeneration;
  }

  beginExternalStream(): number {
    this.externalStreamCount += 1;
    const gen = this.playbackGeneration;
    this.externalPacer?.dispose();
    this.externalPacerGeneration = gen;
    this.externalPacer = new SpeechPacer(
      chunk => {
        this.enqueueSchedule(chunk.samples, chunk.sampleRate, chunk.clauseText, chunk.generation);
      },
      { prior: this.priorTtsRho },
    );
    this.notifyPendingSpeech();
    return gen;
  }

  notifyExternalClauseQueued(text: string, generation: number) {
    if (generation !== this.playbackGeneration || generation !== this.externalPacerGeneration) return;
    this.externalPacer?.queued(text);
  }

  notifyExternalClauseBegin(generation: number) {
    if (generation !== this.playbackGeneration || generation !== this.externalPacerGeneration) return;
    this.externalPacer?.begin();
  }

  notifyExternalClauseEnd(text: string, generation: number, inferenceMs?: number) {
    if (generation !== this.playbackGeneration || generation !== this.externalPacerGeneration) return;
    this.externalPacer?.end(text, inferenceMs);
    const measured = this.externalPacer?.rho;
    if (measured !== undefined && Number.isFinite(measured)) {
      this.priorTtsRho = measured;
    }
  }

  notifyExternalTextDone(generation: number) {
    if (generation !== this.playbackGeneration || generation !== this.externalPacerGeneration) return;
    this.externalPacer?.textDone();
  }

  endExternalStream(generation: number) {
    if (generation !== this.playbackGeneration) return;
    if (generation === this.externalPacerGeneration && this.externalPacer) {
      this.externalPacer.textDone();
      this.externalPacer.flush();
      const measured = this.externalPacer.rho;
      if (measured !== undefined && Number.isFinite(measured)) {
        this.priorTtsRho = measured;
      }
      this.externalPacer.dispose();
      this.externalPacer = null;
      this.externalPacerGeneration = null;
    }
    this.externalStreamCount = Math.max(0, this.externalStreamCount - 1);
    this.notifyPendingSpeech();
    if (
      this.activeSources.size === 0
      && this.pendingQueue.length === 0
      && !this.drainingQueue
      && this.externalStreamCount === 0
      && this.isSpeaking
    ) {
      this.finishPlayback();
    }
  }

  async playStreamedPcmChunk(
    samples: Float32Array,
    sampleRate: number,
    clauseText: string,
    generation: number,
  ): Promise<void> {
    if (generation !== this.playbackGeneration || this.closed || samples.length === 0) return;
    if (this.externalPacer && generation === this.externalPacerGeneration) {
      this.externalPacer.add({ samples, sampleRate, clauseText, generation });
      return;
    }
    await this.schedulePcmChunk(samples, sampleRate, clauseText, generation);
  }

  private enqueueSchedule(
    samples: Float32Array,
    sampleRate: number,
    clauseText: string,
    generation: number,
  ) {
    const ctx = this.ctx;
    if (ctx && ctx.state === "running") {
      this.schedulePcmChunkSync(ctx, samples, sampleRate, clauseText, generation);
      return;
    }
    this.scheduleChain = this.scheduleChain
      .then(() => this.schedulePcmChunk(samples, sampleRate, clauseText, generation))
      .catch(() => undefined);
  }

  private notifyPendingSpeech() {
    const next = this.pendingQueue.length > 0 || this.drainingQueue || this.externalStreamCount > 0;
    if (next !== this.pendingSpeechNotified) {
      this.pendingSpeechNotified = next;
      this.callbacks.onPendingSpeechChange?.(next);
    }
  }

  async playCachedAck(wavBuffer: ArrayBuffer | null, label?: string): Promise<void> {
    if (this.closed || this.isSpeaking || this.pendingQueue.length > 0) return;
    const ctx = this.ctx;
    const outputGain = this.outputGain;
    if (!ctx || !outputGain) return;
    if (ctx.state === "suspended") {
      await ctx.resume().catch(() => undefined);
    }
    if (this.closed || this.isSpeaking || this.pendingQueue.length > 0) return;

    if (wavBuffer && wavBuffer.byteLength > 44) {
      try {
        const audioBuffer = await ctx.decodeAudioData(wavBuffer.slice(0));
        if (this.closed || this.isSpeaking || this.pendingQueue.length > 0) return;
        const source = ctx.createBufferSource();
        source.buffer = audioBuffer;
        source.connect(outputGain);
        const now = ctx.currentTime;
        const startAt = Math.max(now + 0.015, this.nextStartTime);
        this.nextStartTime = startAt + audioBuffer.duration;
        this.activeSources.add(source);
        this.activeClauseText = label;
        this.isSpeaking = true;
        this.callbacks.onPlaybackChange(true, label);
        const gen = this.playbackGeneration;
        source.onended = () => {
          this.activeSources.delete(source);
          if (gen === this.playbackGeneration && this.activeSources.size === 0 && this.pendingQueue.length === 0 && !this.drainingQueue) {
            this.finishPlayback();
          }
        };
        source.start(startAt);
        return;
      } catch {
        // Fall through to subtle tone cue.
      }
    }

    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "sine";
    osc.frequency.setValueAtTime(520, now);
    osc.frequency.exponentialRampToValueAtTime(660, now + 0.09);
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(0.045, now + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.16);
    osc.connect(gain);
    gain.connect(outputGain);
    osc.start(now);
    osc.stop(now + 0.17);
  }

  stopPlayback() {
    this.playbackGeneration++;
    this.externalStreamCount = 0;
    this.externalPacer?.dispose();
    this.externalPacer = null;
    this.externalPacerGeneration = null;
    for (const controller of this.activeFetches) {
      controller.abort();
    }
    this.activeFetches.clear();
    this.pendingQueue = [];
    for (const timer of this.sourceSafetyTimers.values()) {
      window.clearTimeout(timer);
    }
    this.sourceSafetyTimers.clear();
    for (const source of this.activeSources) {
      try {
        source.onended = null;
        source.stop();
        source.disconnect();
      } catch {
        // Source already stopped.
      }
    }
    this.activeSources.clear();
    this.nextStartTime = 0;
    this.activeClauseText = undefined;
    if (this.pendingSpeechNotified) {
      this.pendingSpeechNotified = false;
      this.callbacks.onPendingSpeechChange?.(false);
    }
    if (this.isSpeaking) {
      this.isSpeaking = false;
      this.callbacks.onPlaybackChange(false);
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.stopPlayback();
    this.vadFeedAbort?.abort();
    this.vadFeedAbort = null;
    this.vadBatchChunks = [];
    this.vadBatchSamples = 0;
    this.vadPendingBatches = [];
    if (this.vadSessionId) {
      const sid = this.vadSessionId;
      this.vadSessionId = null;
      void closeVoiceVadSession(sid).catch(() => undefined);
    }
    if (this.levelTimer !== null) {
      window.clearInterval(this.levelTimer);
      this.levelTimer = null;
    }
    try {
      if (this.workletNode) {
        this.workletNode.port.onmessage = null;
        this.workletNode.disconnect();
      }
      if (this.processor) {
        this.processor.onaudioprocess = null;
        this.processor.disconnect();
      }
      this.micSource?.disconnect();
      this.silentSink?.disconnect();
      this.outputGain?.disconnect();
      this.outputAnalyser?.disconnect();
    } catch {
      // Ignore Web Audio teardown errors.
    }
    this.stream?.getTracks().forEach(track => track.stop());
    void this.ctx?.close().catch(() => undefined);
    this.workletNode = null;
    this.processor = null;
    this.micSource = null;
    this.silentSink = null;
    this.outputGain = null;
    this.outputAnalyser = null;
    this.stream = null;
    this.ctx = null;
  }

  private readOutputLevel(): number {
    if (!this.outputAnalyser || !this.analyserBins || !this.isSpeaking) return 0;
    this.outputAnalyser.getByteTimeDomainData(this.analyserBins);
    let sumSq = 0;
    for (let i = 0; i < this.analyserBins.length; i++) {
      const normalized = ((this.analyserBins[i] ?? 128) - 128) / 128;
      sumSq += normalized * normalized;
    }
    const rms = Math.sqrt(sumSq / this.analyserBins.length);
    return Math.min(1, rms * 3.8);
  }

  private async schedulePcmChunk(
    samples: Float32Array,
    sampleRate: number,
    clauseText: string,
    generation: number,
  ): Promise<void> {
    if (generation !== this.playbackGeneration || this.closed || samples.length === 0) return;
    const ctx = this.ctx;
    if (!ctx || !this.outputGain) return;
    if (ctx.state === "suspended") {
      await ctx.resume().catch(() => undefined);
    }
    if (generation !== this.playbackGeneration || this.closed) return;
    this.schedulePcmChunkSync(ctx, samples, sampleRate, clauseText, generation);
  }

  private schedulePcmChunkSync(
    ctx: AudioContext,
    samples: Float32Array,
    sampleRate: number,
    clauseText: string,
    generation: number,
  ): void {
    if (generation !== this.playbackGeneration || this.closed || samples.length === 0) return;
    const outputGain = this.outputGain;
    if (!outputGain) return;

    const audioBuffer = ctx.createBuffer(1, samples.length, sampleRate);
    audioBuffer.getChannelData(0).set(samples);

    const source = ctx.createBufferSource();
    source.buffer = audioBuffer;
    source.connect(outputGain);

    const now = ctx.currentTime;
    // Give fresh speech a small jitter cushion so consecutive on-device CPU clauses play gaplessly.
    const startAt = this.nextStartTime > now + 0.004
      ? this.nextStartTime
      : now + INITIAL_PLAYBACK_CUSHION_SEC;
    this.nextStartTime = startAt + audioBuffer.duration;
    this.activeSources.add(source);
    const wasSpeaking = this.isSpeaking;
    const clauseChanged = this.activeClauseText !== clauseText;
    this.activeClauseText = clauseText;
    if (!wasSpeaking) {
      this.isSpeaking = true;
    }
    if (!wasSpeaking || clauseChanged) {
      this.callbacks.onPlaybackChange(true, this.activeClauseText);
    }

    const finishSource = () => {
      const safetyTimer = this.sourceSafetyTimers.get(source);
      if (safetyTimer !== undefined) {
        window.clearTimeout(safetyTimer);
        this.sourceSafetyTimers.delete(source);
      }
      if (!this.activeSources.delete(source)) return;
      if (
        generation === this.playbackGeneration
        && this.activeSources.size === 0
        && this.pendingQueue.length === 0
        && !this.drainingQueue
        && this.externalStreamCount === 0
      ) {
        this.finishPlayback();
      }
    };
    source.onended = finishSource;
    const expectedEndMs = Math.max(500, Math.ceil((startAt - now + audioBuffer.duration) * 1000) + 1500);
    this.sourceSafetyTimers.set(source, window.setTimeout(finishSource, expectedEndMs));

    source.start(startAt);
  }

  private prefetchClauseStream(item: PendingAudioItem) {
    const controller = new AbortController();
    this.activeFetches.add(controller);
    const chunks: Array<{ readonly samples: Float32Array; readonly sampleRate: number }> = [];
    let finished = false;
    let streamError: unknown;
    let wake: (() => void) | null = null;
    const notify = () => {
      const fn = wake;
      wake = null;
      fn?.();
    };

    void synthesizeVoiceStream(
      {
        text: item.text,
        modelId: item.modelId,
        speakerId: item.speakerId,
        speed: item.speed,
        signal: controller.signal,
      },
      chunk => {
        chunks.push(chunk);
        notify();
      },
    )
      .catch(error => {
        streamError = error;
      })
      .finally(() => {
        this.activeFetches.delete(controller);
        finished = true;
        notify();
      });

    return {
      text: item.text,
      async *iterate(): AsyncIterable<{ readonly samples: Float32Array; readonly sampleRate: number }> {
        for (;;) {
          while (chunks.length > 0) {
            const next = chunks.shift();
            if (next) yield next;
          }
          if (streamError) throw streamError;
          if (finished) break;
          await new Promise<void>(resolve => {
            wake = resolve;
          });
        }
      },
    };
  }

  private async drainPlaybackQueue(generation: number): Promise<void> {
    if (this.drainingQueue) return;
    this.drainingQueue = true;
    try {
      let prefetched: ReturnType<AudioCallEngine["prefetchClauseStream"]> | null = null;

      while (!this.closed && generation === this.playbackGeneration && (prefetched || this.pendingQueue.length > 0)) {
        const current = prefetched ?? (() => {
          const item = this.pendingQueue.shift();
          return item ? this.prefetchClauseStream(item) : null;
        })();
        prefetched = null;
        if (!current) break;

        if (!prefetched && this.pendingQueue.length > 0) {
          const lookaheadItem = this.pendingQueue.shift();
          if (lookaheadItem) {
            prefetched = this.prefetchClauseStream(lookaheadItem);
          }
        }

        try {
          for await (const chunk of current.iterate()) {
            if (generation !== this.playbackGeneration || this.closed) break;
            if (!prefetched && this.pendingQueue.length > 0) {
              const lookaheadItem = this.pendingQueue.shift();
              if (lookaheadItem) {
                prefetched = this.prefetchClauseStream(lookaheadItem);
              }
            }
            await this.schedulePcmChunk(chunk.samples, chunk.sampleRate, current.text, generation);
          }
        } catch (error) {
          if (generation !== this.playbackGeneration || this.closed) break;
          const message = error instanceof Error ? error.message : String(error);
          if (!message.includes("Abort")) {
            this.callbacks.onError(message);
          }
        }
      }
    } finally {
      this.drainingQueue = false;
      this.notifyPendingSpeech();
      if (
        generation === this.playbackGeneration
        && this.activeSources.size === 0
        && this.pendingQueue.length === 0
        && this.externalStreamCount === 0
        && this.isSpeaking
      ) {
        this.finishPlayback();
      }
    }
  }

  private finishPlayback() {
    this.isSpeaking = false;
    this.activeClauseText = undefined;
    this.echoGuardUntilMs = performance.now() + POST_PLAYBACK_ECHO_GUARD_MS;
    this.resetVadState();
    this.callbacks.onPlaybackChange(false);
  }

  private resetVadState() {
    this.vadBatchChunks = [];
    this.vadBatchSamples = 0;
    this.vadPendingBatches = [];
    if (this.vadSessionId) {
      void resetVoiceVadSession(this.vadSessionId).catch(() => undefined);
    }
    this.resetFallbackVad();
  }

  private handleMicFrame(pcm16k: Float32Array) {
    if (this.muted || this.inputPaused) return;

    const rms = computeRms(pcm16k);
    const normalizedLevel = Math.min(1, rms * 5.2);
    this.smoothedInputLevel = this.smoothedInputLevel * 0.55 + normalizedLevel * 0.45;

    if (performance.now() < this.echoGuardUntilMs) {
      return;
    }

    if (this.vadSessionId) {
      this.pushServerVadFrame(pcm16k);
      return;
    }

    this.handleFallbackEnergyFrame(pcm16k, rms);
  }

  private pushServerVadFrame(pcm16k: Float32Array) {
    this.vadBatchChunks.push(pcm16k);
    this.vadBatchSamples += pcm16k.length;
    if (this.vadBatchSamples < VAD_BATCH_SAMPLES) return;

    const merged = concatChunks(this.vadBatchChunks);
    this.vadBatchChunks = [];
    this.vadBatchSamples = 0;

    // Bound pending queue to avoid unbounded backlog if loopback stalls briefly.
    if (this.vadPendingBatches.length >= 6) {
      this.vadPendingBatches.shift();
    }
    this.vadPendingBatches.push(float32ToPcm16Bytes(merged));
    if (!this.vadFeedInFlight) {
      void this.drainServerVadQueue();
    }
  }

  private async drainServerVadQueue(): Promise<void> {
    if (this.vadFeedInFlight) return;
    this.vadFeedInFlight = true;
    try {
      while (!this.closed && this.vadSessionId && this.vadPendingBatches.length > 0) {
        const sid = this.vadSessionId;
        const batch = this.vadPendingBatches.shift();
        if (!batch) continue;
        const controller = new AbortController();
        this.vadFeedAbort = controller;
        try {
          const result = await feedVoiceVadSession(sid, batch, this.isSpeaking, controller.signal);
          if (this.closed || this.muted || this.inputPaused) continue;
          for (const event of result.events) {
            if (event.kind === "barge_in") {
              this.stopPlayback();
              this.callbacks.onBargeIn();
              this.callbacks.onSpeechStart();
            } else if (event.kind === "start") {
              this.callbacks.onSpeechStart();
            } else if (event.kind === "end" && event.utteranceId) {
              this.callbacks.onUtteranceId?.(event.utteranceId);
            } else if (event.kind === "cancel") {
              this.callbacks.onSpeechCancel?.();
            }
          }
        } catch {
          if (this.closed) break;
          // If server VAD session vanished (e.g. daemon hot-reload), fall back cleanly.
          this.vadSessionId = null;
          this.vadPendingBatches = [];
          break;
        } finally {
          if (this.vadFeedAbort === controller) {
            this.vadFeedAbort = null;
          }
        }
      }
    } finally {
      this.vadFeedInFlight = false;
    }
  }

  private handleFallbackEnergyFrame(pcm16k: Float32Array, rms: number) {
    const frameMs = (pcm16k.length / TARGET_SAMPLE_RATE) * 1000;
    this.preRollChunks.push(pcm16k);
    this.preRollSampleCount += pcm16k.length;
    while (this.preRollSampleCount > PRE_ROLL_MAX_SAMPLES && this.preRollChunks.length > 1) {
      const removed = this.preRollChunks.shift();
      if (removed) this.preRollSampleCount -= removed.length;
    }

    if (this.isSpeaking) {
      const bargeThreshold = Math.max(0.06, this.noiseFloor * 5.0);
      if (rms >= bargeThreshold) {
        this.bargeInAccumMs += frameMs;
        if (this.bargeInAccumMs >= BARGE_IN_MIN_MS) {
          this.bargeInAccumMs = 0;
          this.stopPlayback();
          this.callbacks.onBargeIn();
          this.beginFallbackCapture(rms);
        }
      } else {
        this.bargeInAccumMs = Math.max(0, this.bargeInAccumMs - frameMs * 0.6);
      }
      return;
    }

    const startThreshold = Math.max(0.035, this.noiseFloor * 3.4);
    const continueThreshold = Math.max(0.02, this.noiseFloor * 2.2);

    if (!this.speechActive) {
      if (rms >= startThreshold) {
        this.speechOnsetMs += frameMs;
        if (this.speechOnsetMs >= SPEECH_START_MIN_MS) {
          this.beginFallbackCapture(rms);
        }
      } else {
        this.speechOnsetMs = Math.max(0, this.speechOnsetMs - frameMs);
        this.noiseFloor = this.noiseFloor * 0.95 + Math.min(rms, 0.08) * 0.05;
      }
      return;
    }

    this.utteranceChunks.push(pcm16k);
    this.utteranceSampleCount += pcm16k.length;
    if (rms > this.utterancePeakRms) this.utterancePeakRms = rms;
    if (rms >= continueThreshold) {
      this.silenceAccumMs = 0;
      this.utteranceVoicedMs += frameMs;
    } else {
      this.silenceAccumMs += frameMs;
    }

    if (this.silenceAccumMs >= SILENCE_HANGOVER_MS || this.utteranceSampleCount >= MAX_UTTERANCE_SAMPLES) {
      const chunks = this.utteranceChunks;
      const totalSamples = this.utteranceSampleCount;
      const voicedMs = this.utteranceVoicedMs;
      const peakRms = this.utterancePeakRms;
      this.resetFallbackVad();
      if (totalSamples < MIN_UTTERANCE_SAMPLES || voicedMs < MIN_VOICED_MS || peakRms < Math.max(0.038, this.noiseFloor * 3.6)) {
        this.callbacks.onSpeechCancel?.();
        return;
      }
      const combined = concatChunks(chunks);
      const wavBytes = encodePcm16Wav(combined, TARGET_SAMPLE_RATE);
      this.callbacks.onUtterance?.(wavBytes);
    }
  }

  private beginFallbackCapture(initialRms: number) {
    this.speechActive = true;
    this.speechOnsetMs = 0;
    this.silenceAccumMs = 0;
    this.utterancePeakRms = initialRms;
    this.utteranceVoicedMs = SPEECH_START_MIN_MS;
    this.utteranceChunks = [...this.preRollChunks];
    this.utteranceSampleCount = this.preRollSampleCount;
    this.callbacks.onSpeechStart();
  }

  private resetFallbackVad() {
    this.speechActive = false;
    this.speechOnsetMs = 0;
    this.bargeInAccumMs = 0;
    this.silenceAccumMs = 0;
    this.utterancePeakRms = 0;
    this.utteranceVoicedMs = 0;
    this.utteranceChunks = [];
    this.utteranceSampleCount = 0;
    this.preRollChunks = [];
    this.preRollSampleCount = 0;
  }
}
