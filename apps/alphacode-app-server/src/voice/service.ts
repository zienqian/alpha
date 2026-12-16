import { existsSync, readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { cpus } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_ASR_MODEL_ID,
  DEFAULT_TTS_MODEL_ID,
  DEFAULT_VOICE_SETTINGS,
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
      readonly signal?: AbortSignal;
    },
  ): Promise<VoiceSynthesisResult>;
  transcribe(
    audioBytes: Uint8Array,
    options?: {
      readonly contentType?: string;
      readonly sampleRate?: number;
      readonly modelId?: string;
      readonly signal?: AbortSignal;
    },
  ): Promise<VoiceTranscriptionResult>;
  warmup(options?: { readonly tts?: boolean; readonly asr?: boolean }): Promise<VoiceStateView>;
  hasActiveWork(): boolean;
  close(): Promise<void>;
}

const IDLE_UNLOAD_MS = 3 * 60 * 1000;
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

/**
 * Filter known SenseVoice CTC silence/noise hallucinations (e.g. `<|ko|>` `"그."` or `<|nospeech|>`).
 * Preserves short valid Chinese/English utterances such as "好", "可以", "OK", "yes".
 */
export function filterSenseVoiceTranscript(decoded: {
  readonly text?: string;
  readonly lang?: string;
  readonly event?: string;
}): string {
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
  return raw;
}

function defaultNumThreads(): number {
  // Benchmarked on 8-core/16-thread laptop CPUs: 2 threads reaches RTF ~0.07 on Matcha
  // and ~330ms on SenseVoice (faster than 8 threads due to lower ONNX sync overhead)
  // while keeping total system CPU under ~15% so the desktop stays completely responsive.
  return Math.max(1, Math.min(2, Math.floor((cpus().length || 4) / 2)));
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
  let loadedAsr: { modelId: string; instance: SherpaOfflineRecognizerInstance } | undefined;
  // Separate queues for GPU TTS (Qwen3 sidecar) vs CPU ONNX (SenseVoice ASR & Matcha/Kokoro TTS)
  // so local CPU ASR (~200ms) is NEVER blocked behind GPU TTS synthesis or GPU warmup!
  let cpuChain: Promise<unknown> = Promise.resolve();
  let gpuTtsChain: Promise<unknown> = Promise.resolve();
  let idleUnloadTimer: ReturnType<typeof setTimeout> | undefined;
  let activeOps = 0;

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
    await unloadQwen3Tts();
    loadedTts = undefined;
    const instance = await runtime.createTts(spec, manager.modelDir(spec.id));
    loadedTts = { modelId: spec.id, instance };
    options.onChanged();
    return instance;
  }

  async function ensureQwen3TtsHandle(modelId: string): Promise<Qwen3CustomTtsHandle> {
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
    loadedTts = undefined;
    await unloadQwen3Tts();
    const createQwen3 = runtime.createQwen3Tts
      ?? ((_s: VoiceModelSpec, dir: string) => createQwen3CustomTtsHandle({ configDirectory: options.configDirectory, modelDir: dir }));
    const handle = await createQwen3(spec, manager.modelDir(spec.id));
    loadedQwen3Tts = { modelId: spec.id, handle };
    options.onChanged();
    return handle;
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

  function enqueueCpu<T>(work: () => Promise<T>): Promise<T> {
    const next = cpuChain.then(work, work);
    cpuChain = next.catch(() => undefined);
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
      const targetSpec = findVoiceModelSpec(targetModelId);
      const enqueue = targetSpec?.engine === "qwen3-custom" ? enqueueGpuTts : enqueueCpu;

      return enqueue(async () => {
        if (signal?.aborted) {
          throw Object.assign(new Error("VOICE_ABORTED"), { status: 499, code: "VOICE_ABORTED" });
        }
        activeOps++;
        const started = performance.now();
        try {
          if (targetSpec?.engine === "qwen3-custom") {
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
          }

          const tts = await ensureTtsInstance(targetModelId);
          if (signal?.aborted) {
            throw Object.assign(new Error("VOICE_ABORTED"), { status: 499, code: "VOICE_ABORTED" });
          }
          const safeSid = tts.numSpeakers > 0
            ? Math.min(Math.max(0, targetSpeakerId), tts.numSpeakers - 1)
            : 0;
          const generated = await tts.generateAsync({
            text: cleaned,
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
            modelId: targetModelId,
          };
        } finally {
          activeOps = Math.max(0, activeOps - 1);
          scheduleIdleUnload();
        }
      });
    },

    transcribe(audioBytes, asrOptions = {}) {
      const targetModelId = asrOptions.modelId ?? settings.asrModelId;
      const signal = asrOptions.signal;

      return enqueueCpu(async () => {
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
          // Skip ONNX decode completely on near-silence to save CPU and prevent CTC hallucinations.
          if (computeRms(pcm16k) < MIN_ASR_RMS) {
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
          const text = filterSenseVoiceTranscript(decoded);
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
      const tasks: Promise<unknown>[] = [];

      if (wantAsr && manager.isInstalled(settings.asrModelId)) {
        const asrId = settings.asrModelId;
        tasks.push(
          enqueueCpu(async () => {
            activeOps++;
            try {
              await ensureAsrInstance(asrId);
            } finally {
              activeOps = Math.max(0, activeOps - 1);
              scheduleIdleUnload();
            }
          }).catch(() => undefined),
        );
      }

      if (wantTts && manager.isInstalled(settings.ttsModelId)) {
        const ttsId = settings.ttsModelId;
        const ttsSpec = findVoiceModelSpec(ttsId);
        const enqueue = ttsSpec?.engine === "qwen3-custom" ? enqueueGpuTts : enqueueCpu;
        tasks.push(
          enqueue(async () => {
            activeOps++;
            try {
              if (ttsSpec?.engine === "qwen3-custom") {
                await ensureQwen3TtsHandle(ttsId);
              } else {
                await ensureTtsInstance(ttsId);
              }
            } finally {
              activeOps = Math.max(0, activeOps - 1);
              scheduleIdleUnload();
            }
          }).catch(() => undefined),
        );
      }

      await Promise.allSettled(tasks);
      return stateView();
    },

    hasActiveWork() {
      return activeOps > 0 || manager.hasActiveDownloads();
    },

    async close() {
      if (idleUnloadTimer) {
        clearTimeout(idleUnloadTimer);
        idleUnloadTimer = undefined;
      }
      manager.close();
      await Promise.allSettled([cpuChain, gpuTtsChain]);
      await unloadQwen3Tts();
      loadedTts = undefined;
      loadedAsr = undefined;
    },
  };
}
