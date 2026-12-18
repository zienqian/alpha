import { existsSync, readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { cpus } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_ASR_MODEL_ID,
  DEFAULT_TTS_MODEL_ID,
  DEFAULT_VOICE_SETTINGS,
  KOKORO_TTS_MODEL_ID,
  findVoiceModelSpec,
} from "./catalog";
import type {
  VoiceModelSpec,
  VoiceModelView,
  VoiceSettings,
  VoiceStateView,
  VoiceSynthesisResult,
  VoiceTranscriptionResult,
} from "./contracts";
import { createVoiceModelManager, type VoiceFileDownloader } from "./model-manager";
import {
  createQwen3CustomTtsHandle,
  resolveQwen3PythonPath,
  type Qwen3CustomTtsHandle,
} from "./qwen3-sidecar";
import { sanitizeForSpeech } from "./speech-text";
import { decodeWavToFloat32, pcm16BytesToFloat32, resampleLinear } from "./wav";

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

interface SherpaOnnxModule {
  OfflineTts: {
    createAsync(config: Record<string, unknown>): Promise<SherpaOfflineTtsInstance>;
  };
  OfflineRecognizer: {
    createAsync(config: Record<string, unknown>): Promise<SherpaOfflineRecognizerInstance>;
  };
}

export interface VoiceRuntimeAdapter {
  readonly available: boolean;
  readonly unavailableReason?: string;
  createTts(spec: VoiceModelSpec, modelDir: string): Promise<SherpaOfflineTtsInstance>;
  createQwen3Tts?(spec: VoiceModelSpec, modelDir: string): Promise<Qwen3CustomTtsHandle>;
  createAsr(spec: VoiceModelSpec, modelDir: string): Promise<SherpaOfflineRecognizerInstance>;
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
      readonly instruct?: string;
      readonly raw?: boolean;
      readonly allowFallback?: boolean;
      readonly signal?: AbortSignal;
    },
  ): Promise<VoiceSynthesisResult>;
  synthesizeStream(
    text: string,
    options?: {
      readonly modelId?: string;
      readonly speakerId?: number;
      readonly speed?: number;
      readonly instruct?: string;
      readonly raw?: boolean;
      readonly allowFallback?: boolean;
      readonly signal?: AbortSignal;
    },
  ): AsyncIterable<{ readonly samples: Float32Array; readonly sampleRate: number; readonly modelId: string }>;
  transcribe(
    audioBytes: Uint8Array,
    options?: {
      readonly contentType?: string;
      readonly sampleRate?: number;
      readonly modelId?: string;
      readonly signal?: AbortSignal;
    },
  ): Promise<VoiceTranscriptionResult>;
  warmup(options?: { readonly tts?: boolean; readonly asr?: boolean; readonly backgroundGpu?: boolean }): Promise<VoiceStateView>;
  hasActiveWork(): boolean;
  close(): Promise<void>;
}

const IDLE_UNLOAD_MS = 30 * 60 * 1000;
const MIN_ASR_RMS = 0.008;

function computeRms(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < samples.length; i++) {
    const v = samples[i] ?? 0;
    sumSq += v * v;
  }
  return Math.sqrt(sumSq / samples.length);
}

const SENSEVOICE_EN_NOISE_FILLERS = new Set(["the", "a", "uh", "um", "er", "ah", "oh", "hmm", "hm"]);
const SENSEVOICE_LOW_ENERGY_EN_ARTIFACTS = new Set(["yeah", "you", "i", "it", "is"]);

/**
 * Filter known SenseVoice CTC silence/noise hallucinations (e.g. `<|ko|>` `"그."`, `<|nospeech|>`,
 * or short ambient English filler hallucinations like `"The."` / low-energy `"Yeah."`).
 * Preserves short valid Chinese/English utterances such as "好", "可以", "OK", "yes".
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

  const nonSpeechEvent = decoded.event && decoded.event !== "<|Speech|>" && decoded.event !== "<|Event_UNK|>";
  if (nonSpeechEvent && meaningful.length <= 2) return "";

  // SenseVoice auto-language decodes pure silence & white noise as 1-char Korean "그." or Japanese filler.
  if ((decoded.lang === "<|ko|>" || decoded.lang === "<|ja|>") && meaningful.length <= 2) {
    return "";
  }

  // SenseVoice auto-language frequently decodes laptop fan/breath/click bursts as single English filler words.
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

function defaultNumThreads(): number {
  // Benchmarked on 8-core/16-thread laptop CPUs: 6 threads pushes Kokoro to ~0.50 RTF
  // (2x faster than real-time) and SenseVoice ASR to ~120ms while keeping desktop UI silky.
  return Math.max(2, Math.min(6, Math.floor((cpus().length || 4) / 2)));
}

function normalizeOnnxSpeechText(text: string): string {
  // Avoid sherpa-onnx lexicon OOV skips for "Alfi" inside Chinese utterances.
  if (/[\u4e00-\u9fff]/.test(text)) {
    return text.replace(/\bAlfi\b/gi, "阿尔菲");
  }
  return text;
}

function existingPaths(dir: string, files: readonly string[]): string {
  return files
    .map(name => join(dir, name))
    .filter(full => existsSync(full))
    .join(",");
}

function buildSherpaTtsConfig(spec: VoiceModelSpec, modelDir: string): Record<string, unknown> {
  const numThreads = defaultNumThreads();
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

  // Kokoro multi-lang v1.1
  const lexicon = existingPaths(modelDir, ["lexicon-us-en.txt", "lexicon-zh.txt"]);
  return {
    model: {
      kokoro: {
        model: join(modelDir, "model.onnx"),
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
  const modelFile = existsSync(join(modelDir, "model.int8.onnx"))
    ? join(modelDir, "model.int8.onnx")
    : join(modelDir, "model.onnx");
  return {
    featConfig: {
      sampleRate: 16000,
      featureDim: 80,
    },
    modelConfig: {
      senseVoice: {
        model: modelFile,
        language: "auto",
        useInverseTextNormalization: 1,
      },
      tokens: join(modelDir, "tokens.txt"),
      numThreads: defaultNumThreads(),
      debug: 0,
      provider: "cpu",
    },
  };
}

function createSherpaRuntimeAdapter(configDirectory: string): VoiceRuntimeAdapter {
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

    async createQwen3Tts(_spec, modelDir) {
      return createQwen3CustomTtsHandle({ configDirectory, modelDir });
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
    return {
      ttsModelId: ttsSpec?.kind === "tts" ? ttsSpec.id : DEFAULT_TTS_MODEL_ID,
      asrModelId: asrSpec?.kind === "asr" ? asrSpec.id : DEFAULT_ASR_MODEL_ID,
      speakerId: typeof raw.speakerId === "number" && Number.isInteger(raw.speakerId) && raw.speakerId >= 0
        ? raw.speakerId
        : (ttsSpec?.defaultSpeakerId ?? DEFAULT_VOICE_SETTINGS.speakerId),
      speed: typeof raw.speed === "number" ? clampSpeed(raw.speed) : DEFAULT_VOICE_SETTINGS.speed,
      instruct: typeof raw.instruct === "string" ? raw.instruct.slice(0, 240) : DEFAULT_VOICE_SETTINGS.instruct,
      autoSpeakNotices: typeof raw.autoSpeakNotices === "boolean"
        ? raw.autoSpeakNotices
        : DEFAULT_VOICE_SETTINGS.autoSpeakNotices,
    };
  } catch {
    return DEFAULT_VOICE_SETTINGS;
  }
}

export function createVoiceService(options: {
  readonly configDirectory: string;
  readonly runtime?: VoiceRuntimeAdapter;
  readonly downloader?: VoiceFileDownloader;
  readonly onChanged: () => void;
}): VoiceService {
  const modelsDir = join(options.configDirectory, "voice-models");
  const settingsPath = join(options.configDirectory, "voice-settings.json");
  const runtime = options.runtime ?? createSherpaRuntimeAdapter(options.configDirectory);
  const manager = createVoiceModelManager({
    modelsDir,
    downloader: options.downloader,
    onChanged: options.onChanged,
  });

  let settings: VoiceSettings = loadSettingsFromDisk(settingsPath);
  let loadedTts: { modelId: string; instance: SherpaOfflineTtsInstance } | undefined;
  let loadedQwen3Tts: { modelId: string; handle: Qwen3CustomTtsHandle } | undefined;
  let qwen3Loading: { modelId: string; promise: Promise<Qwen3CustomTtsHandle> } | undefined;
  let loadedAsr: { modelId: string; instance: SherpaOfflineRecognizerInstance } | undefined;
  // Independent queues for ASR, CPU TTS, and GPU TTS so user barge-in ASR (~140ms)
  // NEVER waits behind ongoing CPU Matcha/Kokoro TTS synthesis or GPU warmup!
  let asrChain: Promise<unknown> = Promise.resolve();
  let cpuTtsChain: Promise<unknown> = Promise.resolve();
  let gpuTtsChain: Promise<unknown> = Promise.resolve();
  let idleUnloadTimer: ReturnType<typeof setTimeout> | undefined;
  let activeOps = 0;
  let closed = false;

  async function unloadQwen3Tts() {
    if (!loadedQwen3Tts) return;
    const prev = loadedQwen3Tts;
    loadedQwen3Tts = undefined;
    await prev.handle.close().catch(() => undefined);
  }

  function scheduleIdleUnload() {
    if (idleUnloadTimer) clearTimeout(idleUnloadTimer);
    idleUnloadTimer = setTimeout(() => {
      idleUnloadTimer = undefined;
      if (activeOps > 0) return;
      if (loadedTts || loadedAsr || loadedQwen3Tts) {
        loadedTts = undefined;
        loadedAsr = undefined;
        void unloadQwen3Tts().finally(() => options.onChanged());
      }
    }, IDLE_UNLOAD_MS);
    idleUnloadTimer.unref?.();
  }

  async function saveSettings(next: VoiceSettings) {
    await mkdir(options.configDirectory, { recursive: true });
    await writeFile(settingsPath, JSON.stringify(next, null, 2), "utf8");
  }

  async function ensureTtsInstance(
    modelId: string,
    opts?: { readonly keepQwen3?: boolean },
  ): Promise<SherpaOfflineTtsInstance> {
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
    if (!opts?.keepQwen3) {
      await unloadQwen3Tts();
    }
    loadedTts = undefined;
    const instance = await runtime.createTts(spec, manager.modelDir(spec.id));
    loadedTts = { modelId: spec.id, instance };
    options.onChanged();
    return instance;
  }

  async function ensureQwen3TtsHandle(modelId: string, opts?: { readonly background?: boolean }): Promise<Qwen3CustomTtsHandle> {
    const spec = findVoiceModelSpec(modelId);
    if (!spec || spec.kind !== "tts" || spec.engine !== "qwen3-custom") {
      throw Object.assign(new Error("VOICE_MODEL_NOT_FOUND"), { status: 404, code: "VOICE_MODEL_NOT_FOUND" });
    }
    if (!manager.isInstalled(spec.id)) {
      throw Object.assign(new Error("VOICE_MODEL_NOT_INSTALLED"), { status: 409, code: "VOICE_MODEL_NOT_INSTALLED" });
    }
    if (loadedQwen3Tts && loadedQwen3Tts.modelId === spec.id) {
      return loadedQwen3Tts.handle;
    }
    if (qwen3Loading && qwen3Loading.modelId === spec.id) {
      return qwen3Loading.promise;
    }
    await unloadQwen3Tts();
    const createQwen3 = runtime.createQwen3Tts
      ?? ((_s: VoiceModelSpec, dir: string) => createQwen3CustomTtsHandle({ configDirectory: options.configDirectory, modelDir: dir }));
    const trackOp = !opts?.background;
    let loadingPromise: Promise<Qwen3CustomTtsHandle> | undefined;
    loadingPromise = (async () => {
      if (trackOp) activeOps++;
      try {
        const handle = await createQwen3(spec, manager.modelDir(spec.id));
        if (closed) {
          await handle.close().catch(() => undefined);
          throw Object.assign(new Error("VOICE_CLOSED"), { status: 503, code: "VOICE_CLOSED" });
        }
        loadedQwen3Tts = { modelId: spec.id, handle };
        options.onChanged();
        return handle;
      } finally {
        if (trackOp) activeOps = Math.max(0, activeOps - 1);
        scheduleIdleUnload();
        if (qwen3Loading?.promise === loadingPromise) {
          qwen3Loading = undefined;
        }
      }
    })();
    qwen3Loading = { modelId: spec.id, promise: loadingPromise };
    return loadingPromise;
  }

  function kickOffQwen3Warmup(modelId: string) {
    if (closed || loadedQwen3Tts?.modelId === modelId || qwen3Loading?.modelId === modelId) return;
    if (!manager.isInstalled(modelId)) return;
    void ensureQwen3TtsHandle(modelId, { background: true }).catch(() => undefined);
  }

  function findCpuFallbackModelId(): string | undefined {
    // Prefer natural multi-voice Kokoro v1.1-zh over robotic Matcha whenever installed
    // so even 0-second fallback turns during Qwen3 cold boot sound warm and human-like.
    if (manager.isInstalled(KOKORO_TTS_MODEL_ID)) return KOKORO_TTS_MODEL_ID;
    if (manager.isInstalled(DEFAULT_TTS_MODEL_ID)) return DEFAULT_TTS_MODEL_ID;
    return undefined;
  }

  function resolveFallbackSpeakerId(
    fallbackId: string,
    targetSpec: VoiceModelSpec | undefined,
    targetSpeakerId: number,
  ): number {
    const fallbackSpec = findVoiceModelSpec(fallbackId);
    if (!fallbackSpec) return 0;
    const requestedSpeaker = targetSpec?.speakers.find(item => item.id === targetSpeakerId);
    if (requestedSpeaker?.gender) {
      const matchedGender = fallbackSpec.speakers.find(
        item => item.gender === requestedSpeaker.gender && item.lang.includes("zh"),
      );
      if (matchedGender) return matchedGender.id;
    }
    return fallbackSpec.defaultSpeakerId;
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
    loadedAsr = { modelId: spec.id, instance };
    options.onChanged();
    return instance;
  }

  function enqueueAsr<T>(work: () => Promise<T>): Promise<T> {
    const next = asrChain.then(work, work);
    asrChain = next.catch(() => undefined);
    return next;
  }

  function enqueueCpuTts<T>(work: () => Promise<T>): Promise<T> {
    const next = cpuTtsChain.then(work, work);
    cpuTtsChain = next.catch(() => undefined);
    return next;
  }

  function enqueueGpuTts<T>(work: () => Promise<T>): Promise<T> {
    const next = gpuTtsChain.then(work, work);
    gpuTtsChain = next.catch(() => undefined);
    return next;
  }

  function stateView(): VoiceStateView {
    const activeTtsLoaded = loadedQwen3Tts?.modelId ?? loadedTts?.modelId ?? null;
    const activeTtsDevice = loadedQwen3Tts?.handle.device ?? (loadedTts ? "cpu" : undefined);
    return {
      available: runtime.available,
      ...(runtime.unavailableReason ? { unavailableReason: runtime.unavailableReason } : {}),
      qwen3RuntimeReady: Boolean(resolveQwen3PythonPath(options.configDirectory)),
      ...(activeTtsDevice ? { activeTtsDevice } : {}),
      modelsDir,
      activeTtsLoaded,
      activeAsrLoaded: loadedAsr?.modelId ?? null,
      settings,
      models: manager.listModels(),
    };
  }

  return {
    getState: stateView,

    async updateSettings(patch) {
      let ttsModelId = settings.ttsModelId;
      let asrModelId = settings.asrModelId;
      let speakerId = settings.speakerId;

      if (patch.ttsModelId !== undefined) {
        const spec = findVoiceModelSpec(patch.ttsModelId);
        if (!spec || spec.kind !== "tts") {
          throw Object.assign(new Error("INVALID_TTS_MODEL"), { status: 400, code: "INVALID_TTS_MODEL" });
        }
        if (spec.id !== ttsModelId) {
          ttsModelId = spec.id;
          // Reset speaker to new model's default unless explicitly specified.
          if (patch.speakerId === undefined) {
            speakerId = spec.defaultSpeakerId;
          }
          if (loadedTts?.modelId !== spec.id) {
            loadedTts = undefined;
          }
          if (loadedQwen3Tts?.modelId !== spec.id) {
            await unloadQwen3Tts();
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

      if (patch.speakerId !== undefined) {
        if (!Number.isInteger(patch.speakerId) || patch.speakerId < 0 || patch.speakerId > 512) {
          throw Object.assign(new Error("INVALID_SPEAKER_ID"), { status: 400, code: "INVALID_SPEAKER_ID" });
        }
        speakerId = patch.speakerId;
      }

      const speed = patch.speed !== undefined ? clampSpeed(patch.speed) : settings.speed;
      const instruct = patch.instruct !== undefined ? patch.instruct.trim().slice(0, 240) : settings.instruct;
      const autoSpeakNotices = patch.autoSpeakNotices !== undefined
        ? Boolean(patch.autoSpeakNotices)
        : settings.autoSpeakNotices;

      settings = { ttsModelId, asrModelId, speakerId, speed, instruct, autoSpeakNotices };
      await saveSettings(settings);
      options.onChanged();
      return stateView();
    },

    startDownload: modelId => manager.startDownload(modelId),

    cancelDownload: modelId => manager.cancelDownload(modelId),

    async deleteModel(modelId) {
      if (loadedTts?.modelId === modelId) loadedTts = undefined;
      if (loadedQwen3Tts?.modelId === modelId) await unloadQwen3Tts();
      if (loadedAsr?.modelId === modelId) loadedAsr = undefined;
      return manager.deleteModel(modelId);
    },

    synthesize(text, synthOptions = {}) {
      const cleaned = synthOptions.raw ? text.trim() : sanitizeForSpeech(text);
      if (!cleaned) {
        return Promise.resolve({
          samples: new Float32Array(0),
          sampleRate: 16000,
          durationMs: 0,
          inferenceMs: 0,
          modelId: synthOptions.modelId ?? settings.ttsModelId,
        });
      }

      const targetModelId = synthOptions.modelId ?? settings.ttsModelId;
      const targetSpeakerId = synthOptions.speakerId ?? settings.speakerId;
      const targetSpeed = clampSpeed(synthOptions.speed ?? settings.speed);
      const targetInstruct = synthOptions.instruct !== undefined ? synthOptions.instruct : settings.instruct;
      const signal = synthOptions.signal;
      const allowFallback = Boolean(synthOptions.allowFallback);
      const targetSpec = findVoiceModelSpec(targetModelId);

      const synthesizeWithCpuTts = async (
        cpuModelId: string,
        speakerId: number,
        started: number,
        keepQwen3 = false,
      ): Promise<VoiceSynthesisResult> => {
        const tts = await ensureTtsInstance(cpuModelId, { keepQwen3 });
        if (signal?.aborted) {
          throw Object.assign(new Error("VOICE_ABORTED"), { status: 499, code: "VOICE_ABORTED" });
        }
        const safeSid = tts.numSpeakers > 0
          ? Math.min(Math.max(0, speakerId), tts.numSpeakers - 1)
          : 0;
        const onnxText = normalizeOnnxSpeechText(cleaned);
        const generated = await tts.generateAsync({
          text: onnxText,
          sid: safeSid,
          speed: targetSpeed,
          onProgress: () => (signal?.aborted ? 0 : 1),
        });
        if (signal?.aborted) {
          throw Object.assign(new Error("VOICE_ABORTED"), { status: 499, code: "VOICE_ABORTED" });
        }
        const sampleRate = generated.sampleRate || tts.sampleRate || 16000;
        const samples = generated.samples instanceof Float32Array
          ? generated.samples
          : new Float32Array(generated.samples);
        const durationMs = Math.round((samples.length / sampleRate) * 1000);
        return {
          samples,
          sampleRate,
          durationMs,
          inferenceMs: Math.round(performance.now() - started),
          modelId: cpuModelId,
        };
      };

      // Zero-wait instant fallback during Qwen3 GPU cold start: if Qwen3 is not loaded yet and
      // caller permits fallback (live voice call), kick off Qwen3 in background and speak immediately
      // with fast CPU TTS (~150ms) so the very first turn never stalls waiting for GPU warmup!
      if (
        targetSpec?.engine === "qwen3-custom"
        && allowFallback
        && !(loadedQwen3Tts && loadedQwen3Tts.modelId === targetModelId)
      ) {
        const fallbackId = findCpuFallbackModelId();
        if (fallbackId) {
          kickOffQwen3Warmup(targetModelId);
          const fallbackSid = resolveFallbackSpeakerId(fallbackId, targetSpec, targetSpeakerId);
          return enqueueCpuTts(async () => {
            if (signal?.aborted) {
              throw Object.assign(new Error("VOICE_ABORTED"), { status: 499, code: "VOICE_ABORTED" });
            }
            activeOps++;
            const started = performance.now();
            try {
              return await synthesizeWithCpuTts(fallbackId, fallbackSid, started, true);
            } finally {
              activeOps = Math.max(0, activeOps - 1);
              scheduleIdleUnload();
            }
          });
        }
      }

      const enqueue = targetSpec?.engine === "qwen3-custom" ? enqueueGpuTts : enqueueCpuTts;

      return enqueue(async () => {
        if (signal?.aborted) {
          throw Object.assign(new Error("VOICE_ABORTED"), { status: 499, code: "VOICE_ABORTED" });
        }
        activeOps++;
        const started = performance.now();
        try {
          if (targetSpec?.engine === "qwen3-custom") {
            try {
              const handle = await ensureQwen3TtsHandle(targetModelId);
              if (signal?.aborted) {
                throw Object.assign(new Error("VOICE_ABORTED"), { status: 499, code: "VOICE_ABORTED" });
              }
              const speakerOption = targetSpec.speakers.find(item => item.id === targetSpeakerId)
                ?? targetSpec.speakers[0];
              const speakerKey = speakerOption?.voiceKey ?? "Serena";
              const generated = await handle.synthesize({
                text: cleaned,
                speaker: speakerKey,
                instruct: targetInstruct,
                signal,
              });
              const durationMs = Math.round((generated.samples.length / generated.sampleRate) * 1000);
              return {
                samples: generated.samples,
                sampleRate: generated.sampleRate,
                durationMs,
                inferenceMs: Math.round(performance.now() - started),
                modelId: targetModelId,
              };
            } catch (error) {
              const code = (error as { code?: string } | undefined)?.code
                ?? (error instanceof Error ? error.message : "");
              if (code === "VOICE_ABORTED" || signal?.aborted) throw error;
              // Tear down failed/hung Qwen3 sidecar immediately so future calls never wedge behind it.
              await unloadQwen3Tts();
              options.onChanged();
              if (allowFallback) {
                const fallbackId = findCpuFallbackModelId();
                if (fallbackId) {
                  const fallbackSid = resolveFallbackSpeakerId(fallbackId, targetSpec, targetSpeakerId);
                  return await enqueueCpuTts(() =>
                    synthesizeWithCpuTts(fallbackId, fallbackSid, started),
                  );
                }
              }
              throw error;
            }
          }

          return await synthesizeWithCpuTts(targetModelId, targetSpeakerId, started);
        } finally {
          activeOps = Math.max(0, activeOps - 1);
          scheduleIdleUnload();
        }
      });
    },

    async *synthesizeStream(text, synthOptions = {}) {
      const cleaned = synthOptions.raw ? text.trim() : sanitizeForSpeech(text);
      if (!cleaned) return;

      const targetModelId = synthOptions.modelId ?? settings.ttsModelId;
      const targetSpeakerId = synthOptions.speakerId ?? settings.speakerId;
      const targetSpeed = clampSpeed(synthOptions.speed ?? settings.speed);
      const targetInstruct = synthOptions.instruct !== undefined ? synthOptions.instruct : settings.instruct;
      const signal = synthOptions.signal;
      const allowFallback = Boolean(synthOptions.allowFallback);
      const targetSpec = findVoiceModelSpec(targetModelId);

      // For CPU ONNX models (Matcha / Kokoro), synthesize is already single-shot fast; emit one chunk.
      if (targetSpec?.engine !== "qwen3-custom") {
        const res = await this.synthesize(cleaned, { ...synthOptions, raw: true });
        if (res.samples.length > 0) {
          yield { samples: res.samples, sampleRate: res.sampleRate, modelId: res.modelId };
        }
        return;
      }

      // Zero-wait instant fallback during Qwen3 GPU warmup: never block live voice turns
      // for 15-30s waiting on GPU initialization when fast CPU TTS is installed.
      if (allowFallback && !(loadedQwen3Tts && loadedQwen3Tts.modelId === targetModelId)) {
        const fallbackId = findCpuFallbackModelId();
        if (fallbackId) {
          kickOffQwen3Warmup(targetModelId);
          const fallbackSid = resolveFallbackSpeakerId(fallbackId, targetSpec, targetSpeakerId);
          const res = await enqueueCpuTts(async () => {
            if (signal?.aborted) {
              throw Object.assign(new Error("VOICE_ABORTED"), { status: 499, code: "VOICE_ABORTED" });
            }
            activeOps++;
            const started = performance.now();
            try {
              const tts = await ensureTtsInstance(fallbackId, { keepQwen3: true });
              if (signal?.aborted) {
                throw Object.assign(new Error("VOICE_ABORTED"), { status: 499, code: "VOICE_ABORTED" });
              }
              const safeSid = tts.numSpeakers > 0
                ? Math.min(Math.max(0, fallbackSid), tts.numSpeakers - 1)
                : 0;
              const generated = await tts.generateAsync({
                text: normalizeOnnxSpeechText(cleaned),
                sid: safeSid,
                speed: targetSpeed,
                onProgress: () => (signal?.aborted ? 0 : 1),
              });
              const sampleRate = generated.sampleRate || tts.sampleRate || 16000;
              const samples = generated.samples instanceof Float32Array
                ? generated.samples
                : new Float32Array(generated.samples);
              return {
                samples,
                sampleRate,
                durationMs: Math.round((samples.length / sampleRate) * 1000),
                inferenceMs: Math.round(performance.now() - started),
                modelId: fallbackId,
              };
            } finally {
              activeOps = Math.max(0, activeOps - 1);
              scheduleIdleUnload();
            }
          });
          if (res.samples.length > 0) {
            yield { samples: res.samples, sampleRate: res.sampleRate, modelId: res.modelId };
          }
          return;
        }
      }

      // Serialize GPU streaming work on gpuTtsChain while yielding live chunks back to the HTTP stream.
      const prevGpu = gpuTtsChain;
      let releaseGpu!: () => void;
      gpuTtsChain = new Promise<void>(resolve => {
        releaseGpu = resolve;
      });

      await prevGpu;
      if (signal?.aborted) {
        releaseGpu();
        throw Object.assign(new Error("VOICE_ABORTED"), { status: 499, code: "VOICE_ABORTED" });
      }

      activeOps++;
      let yieldedAny = false;
      try {
        try {
          const handle = await ensureQwen3TtsHandle(targetModelId);
          if (signal?.aborted) {
            throw Object.assign(new Error("VOICE_ABORTED"), { status: 499, code: "VOICE_ABORTED" });
          }
          const speakerOption = targetSpec.speakers.find(item => item.id === targetSpeakerId)
            ?? targetSpec.speakers[0];
          const speakerKey = speakerOption?.voiceKey ?? "Serena";

          if (handle.synthesizeStream) {
            for await (const chunk of handle.synthesizeStream({
              text: cleaned,
              speaker: speakerKey,
              instruct: targetInstruct,
              signal,
            })) {
              if (signal?.aborted) {
                throw Object.assign(new Error("VOICE_ABORTED"), { status: 499, code: "VOICE_ABORTED" });
              }
              if (chunk.samples.length > 0) {
                yieldedAny = true;
                yield { samples: chunk.samples, sampleRate: chunk.sampleRate, modelId: targetModelId };
              }
            }
          } else {
            const generated = await handle.synthesize({
              text: cleaned,
              speaker: speakerKey,
              instruct: targetInstruct,
              signal,
            });
            if (generated.samples.length > 0) {
              yieldedAny = true;
              yield { samples: generated.samples, sampleRate: generated.sampleRate, modelId: targetModelId };
            }
          }
        } catch (error) {
          const code = (error as { code?: string } | undefined)?.code
            ?? (error instanceof Error ? error.message : "");
          if (code === "VOICE_ABORTED" || signal?.aborted) throw error;
          await unloadQwen3Tts();
          options.onChanged();
          if (allowFallback && !yieldedAny) {
            const fallbackId = findCpuFallbackModelId();
            if (fallbackId) {
              const fallbackSid = resolveFallbackSpeakerId(fallbackId, targetSpec, targetSpeakerId);
              const fallback = await this.synthesize(cleaned, {
                modelId: fallbackId,
                speakerId: fallbackSid,
                speed: targetSpeed,
                raw: true,
                signal,
              });
              if (fallback.samples.length > 0) {
                yield { samples: fallback.samples, sampleRate: fallback.sampleRate, modelId: fallback.modelId };
              }
              return;
            }
          }
          throw error;
        }
      } finally {
        activeOps = Math.max(0, activeOps - 1);
        scheduleIdleUnload();
        releaseGpu();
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
          let sampleRate = asrOptions.sampleRate ?? 16000;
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

          const pcm16k = sampleRate === 16000 ? samples : resampleLinear(samples, sampleRate, 16000);
          const durationMs = Math.round((pcm16k.length / 16000) * 1000);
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
          stream.acceptWaveform({ samples: pcm16k, sampleRate: 16000 });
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

    async warmup(warmupOptions = {}) {
      const wantTts = warmupOptions.tts !== false;
      const wantAsr = warmupOptions.asr !== false;
      const backgroundGpu = Boolean(warmupOptions.backgroundGpu);
      const tasks: Promise<unknown>[] = [];

      if (wantAsr && manager.isInstalled(settings.asrModelId)) {
        const asrId = settings.asrModelId;
        tasks.push(
          enqueueAsr(async () => {
            try {
              await ensureAsrInstance(asrId);
            } finally {
              scheduleIdleUnload();
            }
          }).catch(() => undefined),
        );
      }

      if (wantTts && manager.isInstalled(settings.ttsModelId)) {
        const ttsId = settings.ttsModelId;
        const ttsSpec = findVoiceModelSpec(ttsId);
        if (ttsSpec?.engine === "qwen3-custom") {
          if (backgroundGpu) {
            // Warm fast CPU fallback TTS in parallel with ASR (~0.4s) so the user can speak
            // immediately with zero delay while Qwen3 GPU finishes loading in the background.
            const fallbackId = findCpuFallbackModelId();
            if (fallbackId) {
              tasks.push(
                enqueueCpuTts(async () => {
                  try {
                    await ensureTtsInstance(fallbackId, { keepQwen3: true });
                  } finally {
                    scheduleIdleUnload();
                  }
                }).catch(() => undefined),
              );
            }
            kickOffQwen3Warmup(ttsId);
          } else {
            tasks.push(ensureQwen3TtsHandle(ttsId).catch(() => undefined));
          }
        } else {
          tasks.push(
            enqueueCpuTts(async () => {
              try {
                await ensureTtsInstance(ttsId);
              } finally {
                scheduleIdleUnload();
              }
            }).catch(() => undefined),
          );
        }
      }

      await Promise.allSettled(tasks);
      return stateView();
    },

    hasActiveWork() {
      return activeOps > 0 || manager.hasActiveDownloads();
    },

    async close() {
      closed = true;
      if (idleUnloadTimer) {
        clearTimeout(idleUnloadTimer);
        idleUnloadTimer = undefined;
      }
      manager.close();
      await Promise.allSettled([
        asrChain,
        cpuTtsChain,
        gpuTtsChain,
      ]);
      await unloadQwen3Tts();
      loadedTts = undefined;
      loadedAsr = undefined;
    },
  };
}
