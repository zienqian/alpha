import { synthesizeVoiceClause } from "./api";
import { downsampleTo16k, encodePcm16Wav } from "./speech-chunker";

export interface AudioCallEngineCallbacks {
  readonly onCalibratingChange?: (calibrating: boolean) => void;
  readonly onSpeechStart: () => void;
  readonly onSpeechCancel?: () => void;
  readonly onUtterance: (wavBytes: Uint8Array) => void;
  readonly onBargeIn: () => void;
  readonly onPlaybackChange: (speaking: boolean, activeClause?: string) => void;
  readonly onLevels: (inputLevel: number, outputLevel: number) => void;
  readonly onError: (code: string) => void;
}

interface PendingAudioItem {
  readonly text: string;
  readonly promise: Promise<ArrayBuffer | null>;
}

const TARGET_SAMPLE_RATE = 16000;
const PRE_ROLL_MAX_SAMPLES = Math.round(TARGET_SAMPLE_RATE * 0.35);
const MAX_UTTERANCE_SAMPLES = TARGET_SAMPLE_RATE * 18;
const MIN_UTTERANCE_SAMPLES = Math.round(TARGET_SAMPLE_RATE * 0.28);
const FAST_ADAPT_MS = 350;
const SILENCE_HANGOVER_MS = 600;
const SPEECH_START_MIN_MS = 100;
const BARGE_IN_MIN_MS = 220;
const POST_UTTERANCE_COOLDOWN_MS = 140;
const POST_PLAYBACK_ECHO_GUARD_MS = 260;
const STEADY_NOISE_CHECK_MS = 2400;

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

export class AudioCallEngine {
  private readonly callbacks: AudioCallEngineCallbacks;
  private ctx: AudioContext | null = null;
  private stream: MediaStream | null = null;
  private micSource: MediaStreamAudioSourceNode | null = null;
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
  private nextStartTime = 0;
  private isSpeaking = false;
  private activeClauseText: string | undefined;

  // VAD state (silent non-blocking ambient adaptation from millisecond 0)
  private fastAdaptRemainingMs = FAST_ADAPT_MS;
  private cooldownRemainingMs = 0;
  private noiseFloor = 0.015;
  private speechActive = false;
  private speechOnsetMs = 0;
  private bargeInAccumMs = 0;
  private silenceAccumMs = 0;
  private utterancePeakRms = 0;
  private utteranceRmsSum = 0;
  private utteranceFrameCount = 0;
  private utteranceElapsedMs = 0;
  private preRollChunks: Float32Array[] = [];
  private preRollSampleCount = 0;
  private utteranceChunks: Float32Array[] = [];
  private utteranceSampleCount = 0;
  private smoothedInputLevel = 0;

  constructor(callbacks: AudioCallEngineCallbacks) {
    this.callbacks = callbacks;
  }

  async start(): Promise<void> {
    if (this.closed) return;
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error("MIC_UNSUPPORTED");
    }

    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
        channelCount: 1,
      },
      video: false,
    });
    if (this.closed) {
      stream.getTracks().forEach(track => track.stop());
      return;
    }

    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) {
      stream.getTracks().forEach(track => track.stop());
      throw new Error("AUDIO_CONTEXT_UNSUPPORTED");
    }

    const ctx = new AudioCtx();
    if (ctx.state === "suspended") {
      await ctx.resume().catch(() => undefined);
    }

    const outputGain = ctx.createGain();
    const outputAnalyser = ctx.createAnalyser();
    outputAnalyser.fftSize = 256;
    outputGain.connect(outputAnalyser);
    outputAnalyser.connect(ctx.destination);

    const micSource = ctx.createMediaStreamSource(stream);
    const processor = ctx.createScriptProcessor(4096, 1, 1);
    const silentSink = ctx.createGain();
    silentSink.gain.value = 0;

    processor.onaudioprocess = event => {
      if (this.closed) return;
      const input = event.inputBuffer.getChannelData(0);
      const pcm16k = downsampleTo16k(input, ctx.sampleRate);
      this.handleMicFrame(pcm16k);
    };

    micSource.connect(processor);
    processor.connect(silentSink);
    silentSink.connect(ctx.destination);

    this.stream = stream;
    this.ctx = ctx;
    this.micSource = micSource;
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
      this.resetVadCapture();
      this.smoothedInputLevel = 0;
    }
  }

  /** Pause mic utterance dispatch while an ASR request is already in flight. */
  setInputPaused(paused: boolean) {
    this.inputPaused = paused;
    if (paused) {
      this.resetVadCapture();
    } else {
      this.cooldownRemainingMs = POST_UTTERANCE_COOLDOWN_MS;
    }
  }

  enqueueClause(
    text: string,
    options: { readonly modelId?: string; readonly speakerId?: number; readonly speed?: number; readonly instruct?: string } = {},
  ) {
    if (this.closed) return;
    const trimmed = text.trim();
    if (!trimmed) return;

    const controller = new AbortController();
    this.activeFetches.add(controller);
    const promise = synthesizeVoiceClause({
      text: trimmed,
      modelId: options.modelId,
      speakerId: options.speakerId,
      speed: options.speed,
      instruct: options.instruct,
      signal: controller.signal,
    }).finally(() => {
      this.activeFetches.delete(controller);
    });

    this.pendingQueue.push({ text: trimmed, promise });
    if (!this.drainingQueue) {
      void this.drainPlaybackQueue(this.playbackGeneration);
    }
  }

  /** Play a pre-cached WAV clip (or subtle soft tone fallback) immediately without blocking TTS queue. */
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
        const startAt = Math.max(now + 0.01, this.nextStartTime);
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

    // Subtle soft two-note acknowledgment chime (very low volume, zero jarring beep).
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
    for (const controller of this.activeFetches) {
      controller.abort();
    }
    this.activeFetches.clear();
    this.pendingQueue = [];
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
    if (this.isSpeaking) {
      this.isSpeaking = false;
      this.callbacks.onPlaybackChange(false);
    }
  }

  /** Force-flush any buffered speech immediately (useful if user clicks "Send now"). */
  flushUtterance() {
    if (!this.speechActive || this.utteranceSampleCount < MIN_UTTERANCE_SAMPLES) return;
    this.emitUtterance();
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.stopPlayback();
    if (this.levelTimer !== null) {
      window.clearInterval(this.levelTimer);
      this.levelTimer = null;
    }
    try {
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

  private async drainPlaybackQueue(generation: number): Promise<void> {
    if (this.drainingQueue) return;
    this.drainingQueue = true;
    try {
      while (!this.closed && generation === this.playbackGeneration && this.pendingQueue.length > 0) {
        const nextItem = this.pendingQueue.shift();
        if (!nextItem) break;
        let wavBuffer: ArrayBuffer | null = null;
        try {
          wavBuffer = await nextItem.promise;
        } catch (error) {
          if (generation !== this.playbackGeneration || this.closed) break;
          const message = error instanceof Error ? error.message : String(error);
          if (!message.includes("Abort")) {
            this.callbacks.onError(message);
          }
          continue;
        }

        if (generation !== this.playbackGeneration || this.closed || !wavBuffer || wavBuffer.byteLength === 0) {
          continue;
        }

        const ctx = this.ctx;
        const outputGain = this.outputGain;
        if (!ctx || !outputGain) break;
        if (ctx.state === "suspended") {
          await ctx.resume().catch(() => undefined);
        }

        let audioBuffer: AudioBuffer;
        try {
          audioBuffer = await ctx.decodeAudioData(wavBuffer.slice(0));
        } catch {
          continue;
        }
        if (generation !== this.playbackGeneration || this.closed) break;

        const source = ctx.createBufferSource();
        source.buffer = audioBuffer;
        source.connect(outputGain);

        const now = ctx.currentTime;
        const startAt = Math.max(now + 0.015, this.nextStartTime);
        this.nextStartTime = startAt + audioBuffer.duration;
        this.activeSources.add(source);
        this.activeClauseText = nextItem.text;
        if (!this.isSpeaking) {
          this.isSpeaking = true;
        }
        this.callbacks.onPlaybackChange(true, this.activeClauseText);

        source.onended = () => {
          this.activeSources.delete(source);
          if (
            generation === this.playbackGeneration
            && this.activeSources.size === 0
            && this.pendingQueue.length === 0
            && !this.drainingQueue
          ) {
            this.finishPlayback();
          }
        };

        source.start(startAt);
      }
    } finally {
      this.drainingQueue = false;
      if (
        generation === this.playbackGeneration
        && this.activeSources.size === 0
        && this.pendingQueue.length === 0
        && this.isSpeaking
      ) {
        this.finishPlayback();
      }
    }
  }

  private finishPlayback() {
    this.isSpeaking = false;
    this.activeClauseText = undefined;
    // Guard against speaker output buffer & room reverb leaking back into the mic.
    this.cooldownRemainingMs = Math.max(this.cooldownRemainingMs, POST_PLAYBACK_ECHO_GUARD_MS);
    this.preRollChunks = [];
    this.preRollSampleCount = 0;
    this.callbacks.onPlaybackChange(false);
  }

  private handleMicFrame(pcm16k: Float32Array) {
    if (this.muted || this.inputPaused) return;

    const frameMs = (pcm16k.length / TARGET_SAMPLE_RATE) * 1000;
    const rms = computeRms(pcm16k);
    const normalizedLevel = Math.min(1, rms * 5.2);
    this.smoothedInputLevel = this.smoothedInputLevel * 0.55 + normalizedLevel * 0.45;

    // Silently adapt ambient noise floor during the first ~350ms without ever blocking speech.
    if (this.fastAdaptRemainingMs > 0) {
      this.fastAdaptRemainingMs = Math.max(0, this.fastAdaptRemainingMs - frameMs);
      if (rms < 0.042) {
        this.noiseFloor = Math.max(0.01, Math.min(0.08, this.noiseFloor * 0.72 + rms * 0.28));
      }
    }

    if (this.cooldownRemainingMs > 0) {
      this.cooldownRemainingMs -= frameMs;
      this.noiseFloor = this.noiseFloor * 0.95 + Math.min(rms, 0.08) * 0.05;
      return;
    }

    // Maintain a short pre-roll ring buffer so speech onset is never clipped.
    this.preRollChunks.push(pcm16k);
    this.preRollSampleCount += pcm16k.length;
    while (this.preRollSampleCount > PRE_ROLL_MAX_SAMPLES && this.preRollChunks.length > 1) {
      const removed = this.preRollChunks.shift();
      if (removed) this.preRollSampleCount -= removed.length;
    }

    // If Alfi is speaking, require a higher sustained threshold to trigger natural barge-in
    // so speaker playback bleed doesn't cause false interruptions.
    if (this.isSpeaking) {
      const bargeThreshold = Math.max(0.06, this.noiseFloor * 5.0);
      if (rms >= bargeThreshold) {
        this.bargeInAccumMs += frameMs;
        if (this.bargeInAccumMs >= BARGE_IN_MIN_MS) {
          this.bargeInAccumMs = 0;
          this.stopPlayback();
          this.callbacks.onBargeIn();
          this.beginSpeechCapture(rms);
        }
      } else {
        this.bargeInAccumMs = Math.max(0, this.bargeInAccumMs - frameMs * 0.6);
      }
      return;
    }

    const startThreshold = Math.max(0.032, this.noiseFloor * 3.4);
    const continueThreshold = Math.max(0.018, this.noiseFloor * 2.2);

    if (!this.speechActive) {
      if (rms >= startThreshold) {
        this.speechOnsetMs += frameMs;
        if (this.speechOnsetMs >= SPEECH_START_MIN_MS) {
          this.beginSpeechCapture(rms);
        }
      } else {
        this.speechOnsetMs = Math.max(0, this.speechOnsetMs - frameMs);
        // Adapt ambient noise floor continuously when silent (handles laptop fan spin-up).
        this.noiseFloor = this.noiseFloor * 0.95 + Math.min(rms, 0.08) * 0.05;
      }
      return;
    }

    // Currently capturing an active utterance.
    this.utteranceChunks.push(pcm16k);
    this.utteranceSampleCount += pcm16k.length;
    this.utteranceRmsSum += rms;
    this.utteranceFrameCount += 1;
    this.utteranceElapsedMs += frameMs;
    if (rms > this.utterancePeakRms) this.utterancePeakRms = rms;

    // Escape steady-state noise (e.g. laptop fan ramp-up): human speech has strong crest factor,
    // whereas steady fan/AC hum has flat RMS (peak/avg < 1.38).
    if (this.utteranceElapsedMs >= STEADY_NOISE_CHECK_MS && this.utteranceFrameCount > 10) {
      const avgRms = this.utteranceRmsSum / this.utteranceFrameCount;
      if (avgRms > 0 && this.utterancePeakRms / avgRms < 1.38) {
        this.noiseFloor = Math.max(this.noiseFloor, Math.min(0.09, avgRms * 1.15));
        this.resetVadCapture();
        this.callbacks.onSpeechCancel?.();
        return;
      }
    }

    if (rms >= continueThreshold) {
      this.silenceAccumMs = 0;
    } else {
      this.silenceAccumMs += frameMs;
    }

    if (this.silenceAccumMs >= SILENCE_HANGOVER_MS || this.utteranceSampleCount >= MAX_UTTERANCE_SAMPLES) {
      this.emitUtterance();
    }
  }

  private beginSpeechCapture(initialRms: number) {
    this.speechActive = true;
    this.speechOnsetMs = 0;
    this.silenceAccumMs = 0;
    this.utterancePeakRms = initialRms;
    this.utteranceRmsSum = initialRms;
    this.utteranceFrameCount = 1;
    this.utteranceElapsedMs = 0;
    this.utteranceChunks = [...this.preRollChunks];
    this.utteranceSampleCount = this.preRollSampleCount;
    this.callbacks.onSpeechStart();
  }

  private emitUtterance() {
    const chunks = this.utteranceChunks;
    const totalSamples = this.utteranceSampleCount;
    const peakRms = this.utterancePeakRms;
    this.resetVadCapture();

    // Reject weak ambient noise spikes before ever hitting local ASR.
    const minPeak = Math.max(0.038, this.noiseFloor * 3.6);
    if (totalSamples < MIN_UTTERANCE_SAMPLES || peakRms < minPeak) {
      this.noiseFloor = this.noiseFloor * 0.9 + Math.min(peakRms, 0.08) * 0.1;
      this.callbacks.onSpeechCancel?.();
      return;
    }

    this.cooldownRemainingMs = POST_UTTERANCE_COOLDOWN_MS;
    const combined = concatChunks(chunks);
    // Trim excessive trailing silence while keeping ~240ms tail for natural ASR punctuation.
    const trimTail = Math.min(combined.length, Math.max(MIN_UTTERANCE_SAMPLES, combined.length - Math.round(TARGET_SAMPLE_RATE * 0.32)));
    const trimmed = combined.subarray(0, trimTail);
    const wavBytes = encodePcm16Wav(trimmed, TARGET_SAMPLE_RATE);
    this.callbacks.onUtterance(wavBytes);
  }

  private resetVadCapture() {
    this.speechActive = false;
    this.speechOnsetMs = 0;
    this.bargeInAccumMs = 0;
    this.silenceAccumMs = 0;
    this.utterancePeakRms = 0;
    this.utteranceRmsSum = 0;
    this.utteranceFrameCount = 0;
    this.utteranceElapsedMs = 0;
    this.utteranceChunks = [];
    this.utteranceSampleCount = 0;
  }
}
