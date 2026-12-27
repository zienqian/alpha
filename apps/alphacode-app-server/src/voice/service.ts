import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { cpus } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_ASR_MODEL_ID,
  DEFAULT_TTS_MODEL_ID,
  DEFAULT_VAD_MODEL_ID,
  DEFAULT_VOICE_SETTINGS,
  findVoiceModelSpec,
} from "./catalog";
import type {
  VadFeedEvent,
  VadFeedResult,
  VoiceModelSpec,
  VoiceModelView,
  VoiceSettings,
  VoiceStateView,
  VoiceSynthesisResult,
  VoiceTranscriptionResult,
} from "./contracts";
import { createVoiceModelManager, type VoiceFileDownloader } from "./model-manager";
import { normalizeOnnxSpeechText, sanitizeForSpeech } from "./speech-text";
import {
  VAD_SAMPLE_RATE,
  VAD_WINDOW_SAMPLES,
  VadEndpointing,
  type VoiceActivityDetector,
} from "./vad-endpointing";
import { decodeWavToFloat32, pcm16BytesToFloat32, resampleLinear, trimSpeechSilence } from "./wav";

interface SherpaGeneratedAudio {
  samples: Float32Array;
  sampleRate: number;
}

interface SherpaOfflineTtsInstance {
  sampleRate: number;
  numSpeakers: number;
  generateAsync(request: {
    text: string;
    sid?: number;
    speed?: number;
    onProgress?: (info: { samples: Float32Array; progress: number }) => number | boolean | void;
  }): Promise<SherpaGeneratedAudio>;
}

interface SherpaOfflineStream {
  acceptWaveform(obj: { samples: Float32Array; sampleRate: number }): void;
}

interface SherpaOfflineRecognizerInstance {
  createStream(): SherpaOfflineStream;
  decodeAsync(stream: SherpaOfflineStream): Promise<{
    text?: string;
    lang?: string;
    event?: string;
  }>;
}

interface SherpaVadInstance {
  acceptWaveform(samples: Float32Array): void;
  isEmpty(): boolean;
  isDetected(): boolean;
  pop(): void;
  clear(): void;
  reset(): void;
}

interface SherpaOnnxModule {
  OfflineTts: {
    createAsync(config: Record<string, unknown>): Promise<SherpaOfflineTtsInstance>;
  };
  OfflineRecognizer: {
    createAsync(config: Record<string, unknown>): Promise<SherpaOfflineRecognizerInstance>;
  };
  Vad: new (config: Record<string, unknown>, bufferSizeInSeconds: number) => SherpaVadInstance;
}

export interface VoiceRuntimeAdapter {
  readonly available: boolean;
  readonly unavailableReason?: string;
  createTts(spec: VoiceModelSpec, modelDir: string): Promise<SherpaOfflineTtsInstance>;
  createAsr(spec: VoiceModelSpec, modelDir: string): Promise<SherpaOfflineRecognizerInstance>;
  createVad?(spec: VoiceModelSpec, modelDir: string): Promise<VoiceActivityDetector>;
}

export interface VoiceService {
  getState(): VoiceStateView;
  updateSettings(patch: Partial<VoiceSettings>): Promise<VoiceStateView>;
  startDownload(modelId: string): Promise<VoiceModelView>;
  cancelDownload(modelId: string): boolean;
  deleteModel(modelId: string): Promise<boolean>;
  synthesize(
    text: string,
    options?: {
      readonly modelId?: string;
      readonly speakerId?: number;
      readonly speed?: number;
      readonly raw?: boolean;
      readonly signal?: AbortSignal;
    },
  ): Promise<VoiceSynthesisResult>;
  synthesizeStream(
    text: string,
    options?: {
      readonly modelId?: string;
      readonly speakerId?: number;
      readonly speed?: number;
      readonly raw?: boolean;
      readonly signal?: AbortSignal;
    },
  ): AsyncIterable<{
    readonly samples: Float32Array;
    readonly sampleRate: number;
    readonly modelId: string;
    readonly inferenceMs: number;
    readonly durationMs: number;
  }>;
  transcribe(
    audioBytes: Uint8Array,
    options?: {
      readonly contentType?: string;
      readonly sampleRate?: number;
      readonly modelId?: string;
      readonly signal?: AbortSignal;
    },
  ): Promise<VoiceTranscriptionResult>;
  createVadSession(): Promise<{ readonly sessionId: string; readonly engine: "silero-vad" | "energy-fallback" }>;
  feedVadSession(sessionId: string, pcm16: Uint8Array, strict: boolean): VadFeedResult;
  resetVadSession(sessionId: string): boolean;
  closeVadSession(sessionId: string): boolean;
  consumeVadUtterance(utteranceId: string): Uint8Array | undefined;
  /** Consume a closed VAD utterance, reusing its speculative background ASR decode when ready. */
  transcribeVadUtterance(
    utteranceId: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<VoiceTranscriptionResult | undefined>;
  warmup(options?: { readonly tts?: boolean; readonly asr?: boolean }): Promise<VoiceStateView>;
  unload(): void;
  hasActiveWork(): boolean;
  close(): Promise<void>;
}

/** Release idle ONNX models after 2 minutes so background RAM returns to zero. */
const IDLE_UNLOAD_MS = 2 * 60 * 1000;
const MIN_ASR_RMS = 0.008;
const MAX_VAD_SESSIONS = 8;
const MAX_STORED_UTTERANCES = 16;
const UTTERANCE_TTL_MS = 30_000;
const MAX_UTTERANCE_BYTES = VAD_SAMPLE_RATE * 2 * 30; // 30s at 16kHz PCM16
/** Small in-memory LRU for short conversational openers & repeated previews (cleared on unload). */
const MAX_TTS_CACHE_ENTRIES = 32;
const MAX_TTS_CACHE_CHARS = 18;

/**
 * Resolve optimal ONNX CPU threads for TTS/ASR on the current host.
 * Benchmarked on 8C/16T desktop CPUs (Ryzen 7 5800H): 6 threads is the exact
 * sweet spot (Kokoro FP32 RTF 0.35, Matcha RTF 0.03, SenseVoice ~80ms) while
 * avoiding SMT/L3 contention at 8+ threads and leaving cores free for UI.
 */
function resolveSherpaNumThreads(): number {
  const logical = cpus().length || 4;
  return Math.max(2, Math.min(6, Math.floor(logical / 2)));
}

function computeRms(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < samples.length; i++) {
    const v = samples[i] ?? 0;
    sumSq += v * v;
  }
  return Math.sqrt(sumSq / samples.length);
}

const CJK_FILLER_CHARS = new Set([..."嗯啊哦噢唉哎呃额诶欸呀哈嘿唔呣恩哼"]);
const EN_FILLER_RE = /^(?:u+m+|u+h+|h+m+|m+|a+h+|o+h+|e+r+|e+h+)$/;
const SENSEVOICE_EN_NOISE_FILLERS = new Set(["the", "a", "uh", "um", "er", "ah", "oh", "hmm", "hm"]);
const SENSEVOICE_LOW_ENERGY_EN_ARTIFACTS = new Set(["yeah", "you", "i", "it", "is"]);

/**
 * Returns true when text consists purely of vocal fillers / breaths (`嗯`, `啊`, `uh`, `um`…),
 * matching NearSide's `isFillerUtterance`. Preserves "喂" and meaningful 1-char replies like "好".
 */
export function isFillerUtterance(text: string): boolean {
  const bare = text.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
  if (!bare) return true;
  const chars = [...bare];
  if (chars.length <= 4 && chars.every(ch => CJK_FILLER_CHARS.has(ch))) {
    return true;
  }
  return EN_FILLER_RE.test(bare);
}

/**
 * Filter known SenseVoice CTC silence/noise hallucinations and filler breaths.
 * Preserves short valid Chinese/English utterances such as "好", "可以", "OK", "yes", "喂".
 */
export function filterSenseVoiceTranscript(
  decoded: {
    readonly text?: string;
    readonly lang?: string;
    readonly event?: string;
  },
  audioStats?: {
    readonly durationMs?: number;
    readonly rms?: number;
  },
): string {
  const raw = (decoded.text ?? "").trim();
  if (!raw) return "";
  if (decoded.lang === "<|nospeech|>") return "";

  const meaningful = raw.replace(/[\s，,。.！？!?、；;：:…~～'"()（）[\]【】-]+/g, "");
  if (!meaningful) return "";
  if (isFillerUtterance(raw)) return "";

  const nonSpeechEvent = decoded.event && decoded.event !== "<|Speech|>" && decoded.event !== "<|Event_UNK|>";
  if (nonSpeechEvent && meaningful.length <= 2) return "";

  // SenseVoice auto-language decodes pure silence & white noise as 1-char Korean "그." or Japanese filler.
  if ((decoded.lang === "<|ko|>" || decoded.lang === "<|ja|>") && meaningful.length <= 2) {
    return "";
  }

  const lower = meaningful.toLowerCase();
  if (decoded.lang === "<|en|>" || /^[a-z]+$/i.test(meaningful)) {
    if (SENSEVOICE_EN_NOISE_FILLERS.has(lower)) {
      return "";
    }
    if (
      SENSEVOICE_LOW_ENERGY_EN_ARTIFACTS.has(lower)
      && audioStats?.rms !== undefined
      && audioStats.rms < 0.028
      && (audioStats.durationMs ?? 0) < 1400
    ) {
      return "";
    }
  }
  return raw;
}

function existingPaths(dir: string, files: readonly string[]): string {
  return files
    .map(name => join(dir, name))
    .filter(full => existsSync(full))
    .join(",");
}

function buildSherpaTtsConfig(spec: VoiceModelSpec, modelDir: string): Record<string, unknown> {
  const numThreads = resolveSherpaNumThreads();
  const ruleFsts = existingPaths(modelDir, [
    "phone.fst",
    "date.fst",
    "number.fst",
    "phone-zh.fst",
    "date-zh.fst",
    "number-zh.fst",
  ]);

  if (spec.engine === "matcha") {
    const acousticModel = existsSync(join(modelDir, "model-steps-3.onnx"))
      ? join(modelDir, "model-steps-3.onnx")
      : join(modelDir, "model.onnx");
    const matchaLexicon = existingPaths(modelDir, ["lexicon.txt", "lexicon-us-en.txt"]);
    return {
      model: {
        matcha: {
          acousticModel,
          vocoder: join(modelDir, "vocos-16khz-univ.onnx"),
          lexicon: matchaLexicon || join(modelDir, "lexicon.txt"),
          tokens: join(modelDir, "tokens.txt"),
        },
        numThreads,
        debug: 0,
        provider: "cpu",
      },
      ...(ruleFsts ? { ruleFsts } : {}),
      maxNumSentences: 1,
    };
  }

  // Prefer FP32 model.onnx (3.5-5x faster than emulated INT8 on x86-64 CPUs without AVX-512 VNNI);
  // fall back to model.int8.onnx only if FP32 weights are absent.
  const kokoroModel = existsSync(join(modelDir, "model.onnx"))
    ? join(modelDir, "model.onnx")
    : join(modelDir, "model.int8.onnx");
  const lexicon = existingPaths(modelDir, ["lexicon-us-en.txt", "lexicon-zh.txt"]);
  return {
    model: {
      kokoro: {
        model: kokoroModel,
        voices: join(modelDir, "voices.bin"),
        tokens: join(modelDir, "tokens.txt"),
        ...(lexicon ? { lexicon } : {}),
        lang: "",
      },
      numThreads,
      debug: 0,
      provider: "cpu",
    },
    ...(ruleFsts ? { ruleFsts } : {}),
    maxNumSentences: 1,
  };
}

function buildSherpaAsrConfig(modelDir: string): Record<string, unknown> {
  const numThreads = resolveSherpaNumThreads();
  const modelFile = existsSync(join(modelDir, "model.int8.onnx"))
    ? join(modelDir, "model.int8.onnx")
    : join(modelDir, "model.onnx");
  return {
    featConfig: {
      sampleRate: VAD_SAMPLE_RATE,
      featureDim: 80,
    },
    modelConfig: {
      senseVoice: {
        model: modelFile,
        language: "auto",
        useInverseTextNormalization: 1,
      },
      tokens: join(modelDir, "tokens.txt"),
      numThreads,
      debug: 0,
      provider: "cpu",
    },
  };
}

function buildSherpaVadConfig(modelDir: string): Record<string, unknown> {
  return {
    sileroVad: {
      model: join(modelDir, "silero_vad.onnx"),
      threshold: 0.5,
      minSpeechDuration: 0.16,
      // Keep Silero internal silence debounce to 1 window (40ms) so VadEndpointing owns the
      // exact 352ms turn-end timer without double-counting silence (~120ms faster turn handoff).
      minSilenceDuration: 0.04,
      windowSize: VAD_WINDOW_SAMPLES,
      maxSpeechDuration: 60,
    },
    sampleRate: VAD_SAMPLE_RATE,
    numThreads: 1,
    debug: 0,
    provider: "cpu",
  };
}

function createSherpaRuntimeAdapter(): VoiceRuntimeAdapter {
  let loadedModule: SherpaOnnxModule | undefined;
  let loadError: string | undefined;

  try {
    const req = createRequire(import.meta.url);
    loadedModule = req("sherpa-onnx-node") as SherpaOnnxModule;
  } catch (error) {
    loadError = error instanceof Error ? error.message : String(error);
  }

  return {
    available: Boolean(loadedModule),
    ...(loadError ? { unavailableReason: loadError } : {}),

    async createTts(spec, modelDir) {
      if (!loadedModule) {
        throw Object.assign(new Error(loadError ?? "VOICE_ENGINE_UNAVAILABLE"), {
          status: 503,
          code: "VOICE_ENGINE_UNAVAILABLE",
        });
      }
      return loadedModule.OfflineTts.createAsync(buildSherpaTtsConfig(spec, modelDir));
    },

    async createAsr(_spec, modelDir) {
      if (!loadedModule) {
        throw Object.assign(new Error(loadError ?? "VOICE_ENGINE_UNAVAILABLE"), {
          status: 503,
          code: "VOICE_ENGINE_UNAVAILABLE",
        });
      }
      return loadedModule.OfflineRecognizer.createAsync(buildSherpaAsrConfig(modelDir));
    },

    async createVad(_spec, modelDir) {
      if (!loadedModule?.Vad) {
        throw Object.assign(new Error(loadError ?? "VOICE_ENGINE_UNAVAILABLE"), {
          status: 503,
          code: "VOICE_ENGINE_UNAVAILABLE",
        });
      }
      const vad = new loadedModule.Vad(buildSherpaVadConfig(modelDir), 70);
      let disposed = false;
      return {
        accept(window: Float32Array): boolean {
          if (disposed) return false;
          vad.acceptWaveform(window);
          // Only live speech detection is used; pop closed segments so they never pile up.
          while (!vad.isEmpty()) {
            vad.pop();
          }
          return vad.isDetected();
        },
        reset() {
          if (!disposed) vad.reset();
        },
        dispose() {
          if (disposed) return;
          disposed = true;
          try { vad.clear(); } catch { /* ignore */ }
        },
      };
    },
  };
}

function clampSpeed(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_VOICE_SETTINGS.speed;
  return Math.round(Math.max(0.7, Math.min(1.5, value)) * 100) / 100;
}

function loadSettingsFromDisk(settingsPath: string): VoiceSettings {
  if (!existsSync(settingsPath)) return DEFAULT_VOICE_SETTINGS;
  try {
    const raw = JSON.parse(readFileSync(settingsPath, "utf8")) as Partial<VoiceSettings>;
    const ttsSpec = typeof raw.ttsModelId === "string" ? findVoiceModelSpec(raw.ttsModelId) : undefined;
    const asrSpec = typeof raw.asrModelId === "string" ? findVoiceModelSpec(raw.asrModelId) : undefined;
    const vadSpec = typeof raw.vadModelId === "string" ? findVoiceModelSpec(raw.vadModelId) : undefined;
    const resolvedTts = ttsSpec?.kind === "tts" ? ttsSpec : findVoiceModelSpec(DEFAULT_TTS_MODEL_ID);
    const speakerMatchesModel = ttsSpec?.kind === "tts";
    return {
      ttsModelId: resolvedTts?.id ?? DEFAULT_TTS_MODEL_ID,
      asrModelId: asrSpec?.kind === "asr" ? asrSpec.id : DEFAULT_ASR_MODEL_ID,
      vadModelId: vadSpec?.kind === "vad" ? vadSpec.id : DEFAULT_VAD_MODEL_ID,
      speakerId: speakerMatchesModel && typeof raw.speakerId === "number" && Number.isInteger(raw.speakerId) && raw.speakerId >= 0
        ? raw.speakerId
        : (resolvedTts?.defaultSpeakerId ?? DEFAULT_VOICE_SETTINGS.speakerId),
      speed: typeof raw.speed === "number" ? clampSpeed(raw.speed) : DEFAULT_VOICE_SETTINGS.speed,
      autoSpeakNotices: typeof raw.autoSpeakNotices === "boolean"
        ? raw.autoSpeakNotices
        : DEFAULT_VOICE_SETTINGS.autoSpeakNotices,
    };
  } catch {
    return DEFAULT_VOICE_SETTINGS;
  }
}

interface VadSessionEntry {
  readonly id: string;
  readonly endpointing: VadEndpointing;
  readonly chunks: Uint8Array[];
  bytes: number;
  voicedBytes: number;
  strictAtStart: boolean;
  bargeInSent: boolean;
  lastTouchedAt: number;
}

interface StoredUtterance {
  readonly pcm16: Uint8Array;
  readonly createdAt: number;
  readonly abortController?: AbortController;
  readonly preDecode?: Promise<VoiceTranscriptionResult | undefined>;
}

interface CachedTtsAudio {
  readonly samples: Float32Array;
  readonly sampleRate: number;
  readonly durationMs: number;
}

function concatUint8Arrays(chunks: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const chunk of chunks) total += chunk.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export function createVoiceService(options: {
  readonly configDirectory: string;
  readonly runtime?: VoiceRuntimeAdapter;
  readonly downloader?: VoiceFileDownloader;
  readonly onChanged: () => void;
}): VoiceService {
  const modelsDir = join(options.configDirectory, "voice-models");
  const settingsPath = join(options.configDirectory, "voice-settings.json");
  const runtime = options.runtime ?? createSherpaRuntimeAdapter();
  const manager = createVoiceModelManager({
    modelsDir,
    downloader: options.downloader,
    onChanged: options.onChanged,
  });

  let settings: VoiceSettings = loadSettingsFromDisk(settingsPath);
  let loadedTts: { modelId: string; instance: SherpaOfflineTtsInstance; warmed: boolean } | undefined;
  let loadedAsr: { modelId: string; instance: SherpaOfflineRecognizerInstance; warmed: boolean } | undefined;
  // Separate queues so fast ASR (~80ms) never waits behind ongoing TTS synthesis.
  let asrChain: Promise<unknown> = Promise.resolve();
  let ttsChain: Promise<unknown> = Promise.resolve();
  let idleUnloadTimer: ReturnType<typeof setTimeout> | undefined;
  let activeOps = 0;
  let closed = false;

  const vadSessions = new Map<string, VadSessionEntry>();
  const storedUtterances = new Map<string, StoredUtterance>();
  const shortTtsCache = new Map<string, CachedTtsAudio>();

  function getCachedTts(key: string): CachedTtsAudio | undefined {
    const hit = shortTtsCache.get(key);
    if (!hit) return undefined;
    // Refresh LRU order.
    shortTtsCache.delete(key);
    shortTtsCache.set(key, hit);
    return hit;
  }

  function putCachedTts(key: string, value: CachedTtsAudio) {
    if (shortTtsCache.has(key)) shortTtsCache.delete(key);
    shortTtsCache.set(key, value);
    while (shortTtsCache.size > MAX_TTS_CACHE_ENTRIES) {
      const oldest = shortTtsCache.keys().next().value;
      if (!oldest) break;
      shortTtsCache.delete(oldest);
    }
  }

  function pruneStaleUtterances(now = Date.now()) {
    for (const [id, item] of storedUtterances.entries()) {
      if (now - item.createdAt > UTTERANCE_TTL_MS) {
        item.abortController?.abort();
        storedUtterances.delete(id);
      }
    }
    while (storedUtterances.size > MAX_STORED_UTTERANCES) {
      const oldest = storedUtterances.keys().next().value;
      if (!oldest) break;
      storedUtterances.get(oldest)?.abortController?.abort();
      storedUtterances.delete(oldest);
    }
  }

  function unloadLoadedModels() {
    shortTtsCache.clear();
    if (!loadedTts && !loadedAsr) return;
    loadedTts = undefined;
    loadedAsr = undefined;
    options.onChanged();
  }

  function scheduleIdleUnload(delayMs = IDLE_UNLOAD_MS) {
    if (idleUnloadTimer) clearTimeout(idleUnloadTimer);
    idleUnloadTimer = setTimeout(() => {
      idleUnloadTimer = undefined;
      if (activeOps > 0 || vadSessions.size > 0) return;
      unloadLoadedModels();
    }, delayMs);
    idleUnloadTimer.unref?.();
  }

  async function saveSettings(next: VoiceSettings) {
    await mkdir(options.configDirectory, { recursive: true });
    await writeFile(settingsPath, JSON.stringify(next, null, 2), "utf8");
  }

  async function ensureTtsInstance(modelId: string): Promise<SherpaOfflineTtsInstance> {
    const spec = findVoiceModelSpec(modelId);
    if (!spec || spec.kind !== "tts") {
      throw Object.assign(new Error("VOICE_MODEL_NOT_FOUND"), { status: 404, code: "VOICE_MODEL_NOT_FOUND" });
    }
    if (!manager.isInstalled(spec.id)) {
      throw Object.assign(new Error("VOICE_MODEL_NOT_INSTALLED"), { status: 409, code: "VOICE_MODEL_NOT_INSTALLED" });
    }
    if (loadedTts && loadedTts.modelId === spec.id) {
      return loadedTts.instance;
    }
    loadedTts = undefined;
    const instance = await runtime.createTts(spec, manager.modelDir(spec.id));
    loadedTts = { modelId: spec.id, instance, warmed: false };
    options.onChanged();
    return instance;
  }

  async function ensureAsrInstance(modelId: string): Promise<SherpaOfflineRecognizerInstance> {
    const spec = findVoiceModelSpec(modelId);
    if (!spec || spec.kind !== "asr") {
      throw Object.assign(new Error("VOICE_MODEL_NOT_FOUND"), { status: 404, code: "VOICE_MODEL_NOT_FOUND" });
    }
    if (!manager.isInstalled(spec.id)) {
      throw Object.assign(new Error("VOICE_MODEL_NOT_INSTALLED"), { status: 409, code: "VOICE_MODEL_NOT_INSTALLED" });
    }
    if (loadedAsr && loadedAsr.modelId === spec.id) {
      return loadedAsr.instance;
    }
    loadedAsr = undefined;
    const instance = await runtime.createAsr(spec, manager.modelDir(spec.id));
    loadedAsr = { modelId: spec.id, instance, warmed: false };
    options.onChanged();
    return instance;
  }

  function enqueueAsr<T>(work: () => Promise<T>): Promise<T> {
    const next = asrChain.then(work, work);
    asrChain = next.catch(() => undefined);
    return next;
  }

  function enqueueTts<T>(work: () => Promise<T>): Promise<T> {
    const next = ttsChain.then(work, work);
    ttsChain = next.catch(() => undefined);
    return next;
  }

  function hasActiveSileroVad(): boolean {
    for (const session of vadSessions.values()) {
      if (session.endpointing.engine === "silero-vad") return true;
    }
    return false;
  }

  function stateView(): VoiceStateView {
    return {
      available: runtime.available,
      ...(runtime.unavailableReason ? { unavailableReason: runtime.unavailableReason } : {}),
      ...(loadedTts ? { activeTtsDevice: "cpu" } : {}),
      modelsDir,
      activeTtsLoaded: loadedTts?.modelId ?? null,
      activeAsrLoaded: loadedAsr?.modelId ?? null,
      activeVadLoaded: hasActiveSileroVad() ? settings.vadModelId : null,
      settings,
      models: manager.listModels(),
    };
  }

  return {
    getState: stateView,

    async updateSettings(patch) {
      let ttsModelId = settings.ttsModelId;
      let asrModelId = settings.asrModelId;
      let vadModelId = settings.vadModelId;
      let speakerId = settings.speakerId;

      if (patch.ttsModelId !== undefined) {
        const spec = findVoiceModelSpec(patch.ttsModelId);
        if (!spec || spec.kind !== "tts") {
          throw Object.assign(new Error("INVALID_TTS_MODEL"), { status: 400, code: "INVALID_TTS_MODEL" });
        }
        if (spec.id !== ttsModelId) {
          ttsModelId = spec.id;
          if (patch.speakerId === undefined) {
            speakerId = spec.defaultSpeakerId;
          }
          if (loadedTts?.modelId !== spec.id) {
            loadedTts = undefined;
          }
        }
      }

      if (patch.asrModelId !== undefined) {
        const spec = findVoiceModelSpec(patch.asrModelId);
        if (!spec || spec.kind !== "asr") {
          throw Object.assign(new Error("INVALID_ASR_MODEL"), { status: 400, code: "INVALID_ASR_MODEL" });
        }
        asrModelId = spec.id;
        if (loadedAsr?.modelId !== spec.id) {
          loadedAsr = undefined;
        }
      }

      if (patch.vadModelId !== undefined) {
        const spec = findVoiceModelSpec(patch.vadModelId);
        if (!spec || spec.kind !== "vad") {
          throw Object.assign(new Error("INVALID_VAD_MODEL"), { status: 400, code: "INVALID_VAD_MODEL" });
        }
        vadModelId = spec.id;
      }

      if (patch.speakerId !== undefined) {
        if (!Number.isInteger(patch.speakerId) || patch.speakerId < 0 || patch.speakerId > 512) {
          throw Object.assign(new Error("INVALID_SPEAKER_ID"), { status: 400, code: "INVALID_SPEAKER_ID" });
        }
        speakerId = patch.speakerId;
      }

      const speed = patch.speed !== undefined ? clampSpeed(patch.speed) : settings.speed;
      const autoSpeakNotices = patch.autoSpeakNotices !== undefined
        ? Boolean(patch.autoSpeakNotices)
        : settings.autoSpeakNotices;

      settings = { ttsModelId, asrModelId, vadModelId, speakerId, speed, autoSpeakNotices };
      await saveSettings(settings);
      options.onChanged();
      return stateView();
    },

    startDownload: modelId => manager.startDownload(modelId),

    cancelDownload: modelId => manager.cancelDownload(modelId),

    async deleteModel(modelId) {
      if (loadedTts?.modelId === modelId) loadedTts = undefined;
      if (loadedAsr?.modelId === modelId) loadedAsr = undefined;
      shortTtsCache.clear();
      return manager.deleteModel(modelId);
    },

    synthesize(text, synthOptions = {}) {
      const cleaned = synthOptions.raw ? text.trim() : sanitizeForSpeech(text);
      if (!cleaned) {
        return Promise.resolve({
          samples: new Float32Array(0),
          sampleRate: 24000,
          durationMs: 0,
          inferenceMs: 0,
          modelId: synthOptions.modelId ?? settings.ttsModelId,
        });
      }

      const targetModelId = synthOptions.modelId ?? settings.ttsModelId;
      const targetSpeakerId = synthOptions.speakerId ?? settings.speakerId;
      const targetSpeed = clampSpeed(synthOptions.speed ?? settings.speed);
      const signal = synthOptions.signal;
      const onnxText = normalizeOnnxSpeechText(cleaned);
      const cacheKey = onnxText.length <= MAX_TTS_CACHE_CHARS
        ? `${targetModelId}:${targetSpeakerId}:${targetSpeed}:${onnxText}`
        : undefined;

      if (cacheKey) {
        const cached = getCachedTts(cacheKey);
        if (cached && manager.isInstalled(targetModelId)) {
          scheduleIdleUnload();
          return Promise.resolve({
            samples: cached.samples,
            sampleRate: cached.sampleRate,
            durationMs: cached.durationMs,
            inferenceMs: 0,
            modelId: targetModelId,
          });
        }
      }

      return enqueueTts(async () => {
        if (signal?.aborted) {
          throw Object.assign(new Error("VOICE_ABORTED"), { status: 499, code: "VOICE_ABORTED" });
        }
        activeOps++;
        try {
          const tts = await ensureTtsInstance(targetModelId);
          if (signal?.aborted) {
            throw Object.assign(new Error("VOICE_ABORTED"), { status: 499, code: "VOICE_ABORTED" });
          }
          const synthStarted = performance.now();
          const safeSid = tts.numSpeakers > 0
            ? Math.min(Math.max(0, targetSpeakerId), tts.numSpeakers - 1)
            : 0;
          const generated = await tts.generateAsync({
            text: onnxText,
            sid: safeSid,
            speed: targetSpeed,
            onProgress: () => (signal?.aborted ? 0 : 1),
          });
          if (loadedTts?.instance === tts) {
            loadedTts.warmed = true;
          }
          if (signal?.aborted) {
            throw Object.assign(new Error("VOICE_ABORTED"), { status: 499, code: "VOICE_ABORTED" });
          }
          const sampleRate = generated.sampleRate || tts.sampleRate || 24000;
          const rawSamples = generated.samples instanceof Float32Array
            ? generated.samples
            : new Float32Array(generated.samples);
          const samples = trimSpeechSilence(rawSamples, sampleRate);
          const durationMs = Math.round((samples.length / sampleRate) * 1000);
          if (cacheKey && samples.length > 0) {
            putCachedTts(cacheKey, { samples, sampleRate, durationMs });
          }
          return {
            samples,
            sampleRate,
            durationMs,
            inferenceMs: Math.round(performance.now() - synthStarted),
            modelId: targetModelId,
          };
        } finally {
          activeOps = Math.max(0, activeOps - 1);
          scheduleIdleUnload();
        }
      });
    },

    async *synthesizeStream(text, synthOptions = {}) {
      const res = await this.synthesize(text, synthOptions);
      if (res.samples.length > 0) {
        yield {
          samples: res.samples,
          sampleRate: res.sampleRate,
          modelId: res.modelId,
          inferenceMs: res.inferenceMs,
          durationMs: res.durationMs,
        };
      }
    },

    transcribe(audioBytes, asrOptions = {}) {
      const targetModelId = asrOptions.modelId ?? settings.asrModelId;
      const signal = asrOptions.signal;

      return enqueueAsr(async () => {
        if (signal?.aborted) {
          throw Object.assign(new Error("VOICE_ABORTED"), { status: 499, code: "VOICE_ABORTED" });
        }
        activeOps++;
        const started = performance.now();
        try {
          let samples: Float32Array;
          let sampleRate = asrOptions.sampleRate ?? VAD_SAMPLE_RATE;
          const ct = (asrOptions.contentType ?? "").toLowerCase();
          const looksLikeWav = ct.includes("wav")
            || (audioBytes.byteLength >= 12
              && audioBytes[0] === 0x52 && audioBytes[1] === 0x49
              && audioBytes[2] === 0x46 && audioBytes[3] === 0x46);

          if (looksLikeWav) {
            const decoded = decodeWavToFloat32(audioBytes);
            samples = decoded.samples;
            sampleRate = decoded.sampleRate;
          } else if (ct.includes("float32")) {
            const aligned = audioBytes.byteOffset % 4 === 0
              ? new Float32Array(audioBytes.buffer, audioBytes.byteOffset, Math.floor(audioBytes.byteLength / 4))
              : new Float32Array(audioBytes.slice().buffer);
            samples = aligned;
          } else {
            samples = pcm16BytesToFloat32(audioBytes);
          }

          if (samples.length < 1600) {
            return {
              text: "",
              durationMs: Math.round((samples.length / Math.max(1, sampleRate)) * 1000),
              inferenceMs: 0,
              modelId: targetModelId,
            };
          }

          const pcm16k = sampleRate === VAD_SAMPLE_RATE ? samples : resampleLinear(samples, sampleRate, VAD_SAMPLE_RATE);
          const durationMs = Math.round((pcm16k.length / VAD_SAMPLE_RATE) * 1000);
          const rms = computeRms(pcm16k);
          // Skip ONNX decode completely on near-silence to save CPU and prevent CTC hallucinations.
          if (rms < MIN_ASR_RMS) {
            return {
              text: "",
              durationMs,
              inferenceMs: 0,
              modelId: targetModelId,
            };
          }

          const recognizer = await ensureAsrInstance(targetModelId);
          if (signal?.aborted) {
            throw Object.assign(new Error("VOICE_ABORTED"), { status: 499, code: "VOICE_ABORTED" });
          }

          const stream = recognizer.createStream();
          stream.acceptWaveform({ samples: pcm16k, sampleRate: VAD_SAMPLE_RATE });
          const decoded = await recognizer.decodeAsync(stream);
          const text = filterSenseVoiceTranscript(decoded, { durationMs, rms });
          return {
            text,
            ...(decoded.lang ? { language: decoded.lang } : {}),
            durationMs,
            inferenceMs: Math.round(performance.now() - started),
            modelId: targetModelId,
          };
        } finally {
          activeOps = Math.max(0, activeOps - 1);
          scheduleIdleUnload();
        }
      });
    },

    async createVadSession() {
      if (closed) {
        throw Object.assign(new Error("VOICE_CLOSED"), { status: 503, code: "VOICE_CLOSED" });
      }
      // Reclaim oldest session if caller leaked previous sessions.
      while (vadSessions.size >= MAX_VAD_SESSIONS) {
        const oldestKey = vadSessions.keys().next().value;
        if (!oldestKey) break;
        const old = vadSessions.get(oldestKey);
        vadSessions.delete(oldestKey);
        old?.endpointing.dispose();
      }

      let detector: VoiceActivityDetector | null = null;
      const vadSpec = findVoiceModelSpec(settings.vadModelId);
      if (vadSpec?.kind === "vad" && manager.isInstalled(vadSpec.id) && runtime.createVad) {
        try {
          detector = await runtime.createVad(vadSpec, manager.modelDir(vadSpec.id));
        } catch {
          detector = null;
        }
      }

      const sessionId = randomUUID();
      const endpointing = new VadEndpointing(detector);
      vadSessions.set(sessionId, {
        id: sessionId,
        endpointing,
        chunks: [],
        bytes: 0,
        voicedBytes: 0,
        strictAtStart: false,
        bargeInSent: false,
        lastTouchedAt: Date.now(),
      });
      if (detector) {
        options.onChanged();
      }
      return { sessionId, engine: endpointing.engine };
    },

    feedVadSession(sessionId, pcm16, strict) {
      const session = vadSessions.get(sessionId);
      if (!session) {
        throw Object.assign(new Error("VAD_SESSION_NOT_FOUND"), { status: 404, code: "VAD_SESSION_NOT_FOUND" });
      }
      session.lastTouchedAt = Date.now();
      session.endpointing.strict = strict;
      const rawEvents = session.endpointing.feed(pcm16);
      const outEvents: VadFeedEvent[] = [];

      for (const ev of rawEvents) {
        if (ev.kind === "start") {
          session.chunks.length = 0;
          session.bytes = 0;
          session.voicedBytes = 0;
          session.strictAtStart = strict;
          session.bargeInSent = strict;
          if (ev.pcm && ev.pcm.byteLength > 0) {
            session.chunks.push(ev.pcm);
            session.bytes += ev.pcm.byteLength;
          }
          session.voicedBytes += ev.voicedBytes ?? 0;
          outEvents.push(strict ? { kind: "barge_in" } : { kind: "start" });
        } else if (ev.kind === "audio") {
          if (ev.pcm && ev.pcm.byteLength > 0 && session.bytes + ev.pcm.byteLength <= MAX_UTTERANCE_BYTES) {
            session.chunks.push(ev.pcm);
            session.bytes += ev.pcm.byteLength;
          }
          session.voicedBytes += ev.voicedBytes ?? 0;
          // If playback started mid-utterance or sustained voice crosses 640ms, ensure barge-in fires.
          if (strict && !session.bargeInSent && session.voicedBytes >= 640 * 32) {
            session.bargeInSent = true;
            outEvents.push({ kind: "barge_in" });
          }
        } else if (ev.kind === "end") {
          const voicedMs = Math.round(session.voicedBytes / 32);
          const merged = concatUint8Arrays(session.chunks);
          session.chunks.length = 0;
          session.bytes = 0;
          session.voicedBytes = 0;
          session.strictAtStart = false;
          session.bargeInSent = false;

          if (merged.byteLength >= 3200 && voicedMs >= 128) {
            pruneStaleUtterances();
            const utteranceId = randomUUID();
            // Speculatively kick off SenseVoice ASR on the server the instant VAD closes the turn,
            // overlapping ASR with the HTTP/React roundtrip back to `/api/voice/turn`.
            let preDecode: Promise<VoiceTranscriptionResult | undefined> | undefined;
            let abortController: AbortController | undefined;
            if (!closed && manager.isInstalled(settings.asrModelId)) {
              abortController = new AbortController();
              preDecode = this.transcribe(merged, {
                contentType: "audio/pcm",
                sampleRate: VAD_SAMPLE_RATE,
                signal: abortController.signal,
              }).catch(() => undefined);
            }
            storedUtterances.set(utteranceId, {
              pcm16: merged,
              createdAt: Date.now(),
              abortController,
              preDecode,
            });
            outEvents.push({ kind: "end", utteranceId, voicedMs });
          } else {
            outEvents.push({ kind: "cancel", voicedMs });
          }
        }
      }

      return {
        engine: session.endpointing.engine,
        speaking: session.endpointing.speaking,
        events: outEvents,
      };
    },

    resetVadSession(sessionId) {
      const session = vadSessions.get(sessionId);
      if (!session) return false;
      session.chunks.length = 0;
      session.bytes = 0;
      session.voicedBytes = 0;
      session.strictAtStart = false;
      session.bargeInSent = false;
      session.endpointing.reset();
      return true;
    },

    closeVadSession(sessionId) {
      const session = vadSessions.get(sessionId);
      if (!session) return false;
      vadSessions.delete(sessionId);
      session.endpointing.dispose();
      options.onChanged();
      scheduleIdleUnload();
      return true;
    },

    consumeVadUtterance(utteranceId) {
      pruneStaleUtterances();
      const entry = storedUtterances.get(utteranceId);
      if (!entry) return undefined;
      storedUtterances.delete(utteranceId);
      entry.abortController?.abort();
      return entry.pcm16;
    },

    async transcribeVadUtterance(utteranceId, transcribeOptions = {}) {
      pruneStaleUtterances();
      const entry = storedUtterances.get(utteranceId);
      if (!entry) return undefined;
      storedUtterances.delete(utteranceId);
      const signal = transcribeOptions.signal;
      if (signal?.aborted) {
        entry.abortController?.abort();
        throw Object.assign(new Error("VOICE_ABORTED"), { status: 499, code: "VOICE_ABORTED" });
      }
      if (entry.preDecode) {
        const onAbort = () => entry.abortController?.abort();
        signal?.addEventListener("abort", onAbort, { once: true });
        try {
          const decoded = await entry.preDecode;
          if (signal?.aborted) {
            throw Object.assign(new Error("VOICE_ABORTED"), { status: 499, code: "VOICE_ABORTED" });
          }
          if (decoded) return decoded;
        } finally {
          signal?.removeEventListener("abort", onAbort);
        }
      }
      return this.transcribe(entry.pcm16, {
        contentType: "audio/pcm",
        sampleRate: VAD_SAMPLE_RATE,
        signal,
      });
    },

    async warmup(warmupOptions = {}) {
      const wantTts = warmupOptions.tts !== false;
      const wantAsr = warmupOptions.asr !== false;
      const tasks: Promise<unknown>[] = [];

      if (wantAsr && manager.isInstalled(settings.asrModelId)) {
        const asrId = settings.asrModelId;
        tasks.push(
          enqueueAsr(async () => {
            try {
              const recognizer = await ensureAsrInstance(asrId);
              if (loadedAsr?.instance === recognizer && !loadedAsr.warmed) {
                // Prime ONNX Runtime memory arena & CPU caches once before the user speaks.
                const stream = recognizer.createStream();
                stream.acceptWaveform({ samples: new Float32Array(3200), sampleRate: VAD_SAMPLE_RATE });
                await recognizer.decodeAsync(stream);
                loadedAsr.warmed = true;
              }
            } finally {
              scheduleIdleUnload();
            }
          }).catch(() => undefined),
        );
      }

      if (wantTts && manager.isInstalled(settings.ttsModelId)) {
        const ttsId = settings.ttsModelId;
        tasks.push(
          enqueueTts(async () => {
            try {
              const tts = await ensureTtsInstance(ttsId);
              if (loadedTts?.instance === tts && !loadedTts.warmed) {
                const safeSid = tts.numSpeakers > 0
                  ? Math.min(Math.max(0, settings.speakerId), tts.numSpeakers - 1)
                  : 0;
                await tts.generateAsync({ text: "好", sid: safeSid, speed: settings.speed });
                loadedTts.warmed = true;
              }
            } finally {
              scheduleIdleUnload();
            }
          }).catch(() => undefined),
        );
      }

      await Promise.allSettled(tasks);
      return stateView();
    },

    unload() {
      if (idleUnloadTimer) {
        clearTimeout(idleUnloadTimer);
        idleUnloadTimer = undefined;
      }
      if (activeOps === 0 && vadSessions.size === 0) {
        unloadLoadedModels();
      }
    },

    hasActiveWork() {
      return activeOps > 0 || vadSessions.size > 0 || manager.hasActiveDownloads();
    },

    async close() {
      closed = true;
      if (idleUnloadTimer) {
        clearTimeout(idleUnloadTimer);
        idleUnloadTimer = undefined;
      }
      for (const session of vadSessions.values()) {
        session.endpointing.dispose();
      }
      vadSessions.clear();
      for (const item of storedUtterances.values()) {
        item.abortController?.abort();
      }
      storedUtterances.clear();
      shortTtsCache.clear();
      manager.close();
      await Promise.allSettled([asrChain, ttsChain]);
      loadedTts = undefined;
      loadedAsr = undefined;
    },
  };
}
