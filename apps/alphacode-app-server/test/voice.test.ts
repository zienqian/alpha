import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_ASR_MODEL_ID,
  DEFAULT_TTS_MODEL_ID,
  DEFAULT_VAD_MODEL_ID,
  KOKORO_TTS_MODEL_ID,
  MATCHA_TTS_MODEL_ID,
} from "../src/voice/catalog";
import { createHandoffTagFilter } from "../src/personal/fast-brain";
import {
  createVoiceService,
  filterSenseVoiceTranscript,
  isFillerUtterance,
  type VoiceRuntimeAdapter,
} from "../src/voice/service";
import { normalizeOnnxSpeechText, sanitizeForSpeech, splitSpeechClauses } from "../src/voice/speech-text";
import { VAD_WINDOW_SAMPLES, VadEndpointing, type VoiceActivityDetector } from "../src/voice/vad-endpointing";
import { decodeWavToFloat32, encodeWavPcm16, resampleLinear, trimSpeechSilence } from "../src/voice/wav";
import { startServer } from "../src/server/server";
import { textResponse, waitFor, type RequestBody } from "./helpers";

const cleanupDirs: string[] = [];

afterEach(async () => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

function makePcm16Windows(windowCount: number, amplitude: number): Uint8Array {
  const sampleCount = windowCount * VAD_WINDOW_SAMPLES;
  const out = new Uint8Array(sampleCount * 2);
  const view = new DataView(out.buffer);
  for (let i = 0; i < sampleCount; i++) {
    const v = Math.sin((2 * Math.PI * 440 * i) / 16000) * amplitude;
    view.setInt16(i * 2, Math.round(v * 32767), true);
  }
  return out;
}

async function seedDefaultModels(modelsDir: string) {
  const kokoroDir = join(modelsDir, KOKORO_TTS_MODEL_ID);
  await mkdir(kokoroDir, { recursive: true });
  for (const file of ["model.onnx", "voices.bin", "tokens.txt", "lexicon-us-en.txt", "lexicon-zh.txt"]) {
    await writeFile(join(kokoroDir, file), "stub");
  }
  const matchaDir = join(modelsDir, MATCHA_TTS_MODEL_ID);
  await mkdir(matchaDir, { recursive: true });
  for (const file of ["model-steps-3.onnx", "vocos-16khz-univ.onnx", "tokens.txt", "lexicon.txt", "lexicon-us-en.txt"]) {
    await writeFile(join(matchaDir, file), "stub");
  }
  const asrDir = join(modelsDir, DEFAULT_ASR_MODEL_ID);
  await mkdir(asrDir, { recursive: true });
  for (const file of ["model.int8.onnx", "tokens.txt"]) {
    await writeFile(join(asrDir, file), "stub");
  }
  const vadDir = join(modelsDir, DEFAULT_VAD_MODEL_ID);
  await mkdir(vadDir, { recursive: true });
  await writeFile(join(vadDir, "silero_vad.onnx"), "stub");
}

describe("voice audio utilities & endpointing", () => {
  test("encodes and decodes 16-bit PCM WAV round-trip and resamples cleanly", () => {
    const sampleRate = 24000;
    const samples = new Float32Array(2400);
    for (let i = 0; i < samples.length; i++) {
      samples[i] = Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 0.5;
    }

    const wav = encodeWavPcm16(samples, sampleRate);
    expect(wav.byteLength).toBe(44 + samples.length * 2);

    const decoded = decodeWavToFloat32(wav);
    expect(decoded.sampleRate).toBe(sampleRate);
    expect(decoded.samples.length).toBe(samples.length);
    for (let i = 0; i < 64; i++) {
      expect(Math.abs((decoded.samples[i] ?? 0) - (samples[i] ?? 0))).toBeLessThan(0.001);
    }

    const resampled = resampleLinear(decoded.samples, 24000, 16000);
    expect(resampled.length).toBe(1600);

    // Silence edge trimming removes excess leading/trailing dead air while preserving onset margin & fade.
    const padded = new Float32Array(24000); // 1.0s at 24kHz
    for (let i = 4800; i < 12000; i++) {
      padded[i] = 0.4 * Math.sin(i / 8);
    }
    const trimmed = trimSpeechSilence(padded, 24000, { keepLeadMs: 15, keepTrailMs: 40, fadeMs: 3 });
    expect(trimmed.length).toBeLessThan(padded.length);
    // 300ms active + 15ms lead + 40ms trail ≈ 355ms (~8520 samples)
    expect(trimmed.length).toBeGreaterThan(8300);
    expect(trimmed.length).toBeLessThan(8800);
    expect(Math.abs(trimmed[0] ?? 1)).toBeLessThan(0.01);
    expect(Math.abs(trimmed[trimmed.length - 1] ?? 1)).toBeLessThan(0.01);
  });

  test("sanitizes Markdown, normalizes Kokoro camelCase/acronyms, and splits clauses cleanly", () => {
    const raw = [
      "### 进展汇报",
      "好的，我已经把 **登录接口** 放到后台处理了，详情看 [auth.ts](context://auth.ts)。",
      "```ts",
      "export const login = () => true;",
      "```",
      "预计两分钟跑完测试，好了我马上告诉你！",
    ].join("\n");

    const cleaned = sanitizeForSpeech(raw);
    expect(cleaned).not.toContain("```");
    expect(cleaned).not.toContain("context://");
    expect(cleaned).not.toContain("**");
    expect(cleaned).toContain("登录接口");
    expect(cleaned).toContain("代码已经发在聊天里了");

    expect(normalizeOnnxSpeechText("Alfi 已经连上 GitHub API，温度 26℃")).toBe("阿尔菲 已经连上 Git Hub A P I，温度 26度");
    expect(normalizeOnnxSpeechText("Check iPhone MLX at 22℃")).toBe("Check i Phone M L X at 22 degrees");

    const firstPass = splitSpeechClauses("好的，我马上帮你查一下这个项目的构建问题。查完我直接给你汇报", {
      isFirst: true,
      flush: false,
    });
    expect(firstPass.clauses.length).toBeGreaterThanOrEqual(1);
    expect(firstPass.clauses[0]?.length).toBeLessThanOrEqual(36);
    expect(firstPass.remainder).toBe("查完我直接给你汇报");

    const flushed = splitSpeechClauses(firstPass.remainder, { isFirst: false, flush: true });
    expect(flushed.clauses).toEqual(["查完我直接给你汇报"]);
    expect(flushed.remainder).toBe("");
  });

  test("VadEndpointing detects speech with pre-roll, silence hangover, and strict barge-in guard", () => {
    const decisions: boolean[] = [];
    const detector: VoiceActivityDetector = {
      accept: () => decisions.shift() ?? false,
      reset: () => undefined,
      dispose: () => undefined,
    };

    const ep = new VadEndpointing(detector, { preRollMs: 96, silenceEndMs: 128, speechPadMs: 32, bargeInMs: 320 });
    expect(ep.engine).toBe("silero-vad");

    // 2 silent windows (pre-roll), 3 voiced windows, 4 silent windows (triggers end).
    decisions.push(false, false, true, true, true, false, false, false, false);
    const events = ep.feed(makePcm16Windows(9, 0.2));
    expect(events.map(e => e.kind)).toEqual(["start", "audio", "audio", "audio", "end"]);
    // Start chunk carries 2 pre-roll windows + 1 initial voiced window = 3 windows.
    expect(events[0]?.pcm?.byteLength).toBe(3 * VAD_WINDOW_SAMPLES * 2);

    // Strict mode (AI speaking): 2 voiced windows (64ms < 320-160=160ms) must NOT trigger barge-in.
    ep.strict = true;
    decisions.push(true, true, false);
    expect(ep.feed(makePcm16Windows(3, 0.2))).toEqual([]);

    // Sustained voiced windows (>= 160ms) trigger start/barge-in in strict mode.
    decisions.push(true, true, true, true, true);
    const bargeEvents = ep.feed(makePcm16Windows(5, 0.2));
    expect(bargeEvents.some(e => e.kind === "start")).toBe(true);
  });

  test("filters interjection fillers while preserving real short replies", () => {
    expect(isFillerUtterance("嗯")).toBe(true);
    expect(isFillerUtterance("啊...")).toBe(true);
    expect(isFillerUtterance("um")).toBe(true);
    expect(isFillerUtterance("好")).toBe(false);
    expect(isFillerUtterance("喂")).toBe(false);
    expect(isFillerUtterance("OK")).toBe(false);
  });
});

describe("voice service & HTTP routes", () => {
  test("migrates legacy qwen3 voice-settings.json cleanly and runs lazy Kokoro FP32 + SenseVoice + Silero VAD", async () => {
    const dir = await makeTempDir("alpha-voice-test-");
    const configDir = join(dir, "config");
    const modelsDir = join(configDir, "voice-models");
    await mkdir(configDir, { recursive: true });
    await seedDefaultModels(modelsDir);

    // Simulate a legacy user config pointing at the removed Qwen3 model.
    await writeFile(
      join(configDir, "voice-settings.json"),
      JSON.stringify({
        ttsModelId: "qwen3-tts-0.6b-custom",
        asrModelId: DEFAULT_ASR_MODEL_ID,
        speakerId: 1,
        speed: 1.25,
        instruct: "old prompt",
        autoSpeakNotices: true,
      }),
      "utf8",
    );

    const spokenTexts: string[] = [];
    let asrSampleCount = 0;
    let vadDisposed = false;
    const mockRuntime: VoiceRuntimeAdapter = {
      available: true,
      async createTts() {
        return {
          sampleRate: 24000,
          numSpeakers: 103,
          async generateAsync(req) {
            spokenTexts.push(req.text);
            const samples = new Float32Array(2400);
            for (let i = 0; i < samples.length; i++) samples[i] = 0.25 * Math.sin(i / 10);
            return { samples, sampleRate: 24000 };
          },
        };
      },
      async createAsr() {
        return {
          createStream() {
            return {
              acceptWaveform(obj) {
                asrSampleCount = obj.samples.length;
              },
            };
          },
          async decodeAsync() {
            return { text: "帮我重构一下登录模块", lang: "<|zh|>", event: "<|Speech|>" };
          },
        };
      },
      async createVad() {
        return {
          accept(window) {
            let sum = 0;
            for (let i = 0; i < window.length; i++) sum += Math.abs(window[i] ?? 0);
            return sum / window.length > 0.05;
          },
          reset: () => undefined,
          dispose: () => {
            vadDisposed = true;
          },
        };
      },
    };

    const voiceService = createVoiceService({
      configDirectory: configDir,
      runtime: mockRuntime,
      onChanged: () => undefined,
    });

    const server = await startServer({
      databasePath: join(dir, "sessions.db"),
      directory: join(dir, "daemon"),
      configDirectory: configDir,
      voiceService,
      idleMs: 60_000,
    });

    const authHeaders = {
      Authorization: `Bearer ${server.token}`,
      Origin: server.origin,
    };

    try {
      // 1. State migrates legacy settings to Kokoro INT8 and starts with ZERO loaded models (no eager warmup).
      const stateRes = await fetch(`${server.origin}/api/voice/state`, { headers: authHeaders });
      expect(stateRes.status).toBe(200);
      const state = await stateRes.json() as {
        available: boolean;
        activeTtsLoaded: string | null;
        activeAsrLoaded: string | null;
        activeVadLoaded: string | null;
        settings: { ttsModelId: string; asrModelId: string; vadModelId: string; speakerId: number; speed: number };
        models: Array<{ id: string; kind: string; status: string }>;
      };
      expect(state.available).toBe(true);
      expect(state.activeTtsLoaded).toBeNull();
      expect(state.activeAsrLoaded).toBeNull();
      expect(state.activeVadLoaded).toBeNull();
      expect(state.settings.ttsModelId).toBe(DEFAULT_TTS_MODEL_ID);
      expect(state.settings.vadModelId).toBe(DEFAULT_VAD_MODEL_ID);
      expect(state.settings.speakerId).toBe(3);
      expect(state.models.find(m => m.id === KOKORO_TTS_MODEL_ID)?.status).toBe("installed");
      expect(state.models.find(m => m.id === DEFAULT_ASR_MODEL_ID)?.status).toBe("installed");
      expect(state.models.find(m => m.id === DEFAULT_VAD_MODEL_ID)?.status).toBe("installed");

      // 2. Settings update persists speed and autoSpeakNotices.
      const settingsRes = await fetch(`${server.origin}/api/voice/settings`, {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ speed: 1.2, autoSpeakNotices: false }),
      });
      expect(settingsRes.status).toBe(200);
      const updated = await settingsRes.json() as { settings: { speed: number; autoSpeakNotices: boolean } };
      expect(updated.settings.speed).toBe(1.2);
      expect(updated.settings.autoSpeakNotices).toBe(false);

      // 3. TTS endpoint synthesizes sanitized + Kokoro-normalized Markdown into WAV.
      const ttsRes = await fetch(`${server.origin}/api/voice/tts`, {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ text: "好的，Alfi 已经连上 **GitHub API**。" }),
      });
      expect(ttsRes.status).toBe(200);
      expect(ttsRes.headers.get("content-type")).toBe("audio/wav");
      const wavBytes = new Uint8Array(await ttsRes.arrayBuffer());
      const decodedWav = decodeWavToFloat32(wavBytes);
      expect(decodedWav.sampleRate).toBe(24000);
      expect(decodedWav.samples.length).toBe(2400);
      expect(spokenTexts).toEqual(["好的，阿尔菲 已经连上 Git Hub A P I。"]);

      // 4. ASR endpoint accepts WAV audio and returns local transcription.
      const speechSamples = new Float32Array(3200);
      for (let i = 0; i < speechSamples.length; i++) {
        speechSamples[i] = Math.sin((2 * Math.PI * 440 * i) / 16000) * 0.2;
      }
      const inputAudio = encodeWavPcm16(speechSamples, 16000);
      const asrRes = await fetch(`${server.origin}/api/voice/asr`, {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "audio/wav" },
        body: Buffer.from(inputAudio),
      });
      expect(asrRes.status).toBe(200);
      const asrJson = await asrRes.json() as { text: string; language?: string; modelId: string };
      expect(asrJson.text).toBe("帮我重构一下登录模块");
      expect(asrJson.language).toBe("<|zh|>");
      expect(asrJson.modelId).toBe(DEFAULT_ASR_MODEL_ID);
      expect(asrSampleCount).toBe(3200);

      // 5. Near-silence WAV short-circuits in 0ms without invoking ONNX ASR.
      const silentAudio = encodeWavPcm16(new Float32Array(3200), 16000);
      const silentRes = await fetch(`${server.origin}/api/voice/asr`, {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "audio/wav" },
        body: Buffer.from(silentAudio),
      });
      expect(silentRes.status).toBe(200);
      const silentJson = await silentRes.json() as { text: string; inferenceMs: number };
      expect(silentJson.text).toBe("");
      expect(silentJson.inferenceMs).toBe(0);

      // 6. SenseVoice silence/noise/filler hallucination filter drops junk while preserving real short replies.
      expect(filterSenseVoiceTranscript({ text: "그.", lang: "<|ko|>", event: "<|Speech|>" })).toBe("");
      expect(filterSenseVoiceTranscript({ text: "ん。", lang: "<|ja|>", event: "<|Speech|>" })).toBe("");
      expect(filterSenseVoiceTranscript({ text: "随便", lang: "<|nospeech|>" })).toBe("");
      expect(filterSenseVoiceTranscript({ text: "嗯。", lang: "<|zh|>", event: "<|Speech|>" })).toBe("");
      expect(filterSenseVoiceTranscript({ text: "The.", lang: "<|en|>", event: "<|Speech|>" })).toBe("");
      expect(filterSenseVoiceTranscript({ text: "Yeah.", lang: "<|en|>", event: "<|Speech|>" }, { durationMs: 800, rms: 0.015 })).toBe("");
      expect(filterSenseVoiceTranscript({ text: "Yeah.", lang: "<|en|>", event: "<|Speech|>" }, { durationMs: 800, rms: 0.08 })).toBe("Yeah.");
      expect(filterSenseVoiceTranscript({ text: "好", lang: "<|zh|>", event: "<|Speech|>" })).toBe("好");
      expect(filterSenseVoiceTranscript({ text: "喂", lang: "<|zh|>", event: "<|Speech|>" })).toBe("喂");
      expect(filterSenseVoiceTranscript({ text: "OK", lang: "<|en|>", event: "<|Speech|>" })).toBe("OK");

      // 7. Streaming endpoint /api/voice/tts/stream emits [u32 sampleRate][u32 len][pcm16] binary frames.
      const streamRes = await fetch(`${server.origin}/api/voice/tts/stream`, {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ text: "流式语音测试。" }),
      });
      expect(streamRes.status).toBe(200);
      const streamBytes = new Uint8Array(await streamRes.arrayBuffer());
      const streamView = new DataView(streamBytes.buffer, streamBytes.byteOffset, streamBytes.byteLength);
      expect(streamView.getUint32(0, true)).toBe(24000);
      const frameLen = streamView.getUint32(4, true);
      expect(frameLen).toBe(2400 * 2);
      expect(streamBytes.byteLength).toBe(8 + frameLen);

      // 8. Silero VAD session lifecycle: create -> feed speech + silence -> produces utteranceId -> delete disposes VAD.
      const vadCreateRes = await fetch(`${server.origin}/api/voice/vad/session`, {
        method: "POST",
        headers: authHeaders,
      });
      expect(vadCreateRes.status).toBe(201);
      const vadSession = await vadCreateRes.json() as { sessionId: string; engine: string };
      expect(vadSession.engine).toBe("silero-vad");

      const voicedBatch = makePcm16Windows(10, 0.3);
      const startFeed = await fetch(`${server.origin}/api/voice/vad/session/${vadSession.sessionId}/feed?strict=0`, {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/octet-stream" },
        body: Buffer.from(voicedBatch),
      });
      expect(startFeed.status).toBe(200);
      const startJson = await startFeed.json() as { speaking: boolean; events: Array<{ kind: string }> };
      expect(startJson.speaking).toBe(true);
      expect(startJson.events.some(e => e.kind === "start")).toBe(true);

      const silentBatch = makePcm16Windows(18, 0.001);
      const endFeed = await fetch(`${server.origin}/api/voice/vad/session/${vadSession.sessionId}/feed?strict=0`, {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/octet-stream" },
        body: Buffer.from(silentBatch),
      });
      expect(endFeed.status).toBe(200);
      const endJson = await endFeed.json() as { speaking: boolean; events: Array<{ kind: string; utteranceId?: string }> };
      expect(endJson.speaking).toBe(false);
      const endEv = endJson.events.find(e => e.kind === "end");
      expect(typeof endEv?.utteranceId).toBe("string");

      const delVadRes = await fetch(`${server.origin}/api/voice/vad/session/${vadSession.sessionId}`, {
        method: "DELETE",
        headers: authHeaders,
      });
      expect(delVadRes.status).toBe(200);
      expect(vadDisposed).toBe(true);

      // 9. Explicit unload releases ONNX models back to zero.
      const unloadRes = await fetch(`${server.origin}/api/voice/unload`, {
        method: "POST",
        headers: authHeaders,
      });
      expect(unloadRes.status).toBe(200);
      const unloaded = await unloadRes.json() as { activeTtsLoaded: string | null; activeAsrLoaded: string | null };
      expect(unloaded.activeTtsLoaded).toBeNull();
      expect(unloaded.activeAsrLoaded).toBeNull();
    } finally {
      await server.close();
      await voiceService.close();
    }
  });

  test("strips split [[HANDOFF:...]] markers cleanly in streaming fast brain filter", () => {
    const filter = createHandoffTagFilter();
    const chunks = ["好呀，", "马上帮你去查[重点]进展。", "[", "[HAND", "OFF:排查登录接口超时问题", "]]"];
    let spoken = "";
    for (const chunk of chunks) {
      spoken += filter.push(chunk);
    }
    const end = filter.finish();
    spoken += end.tail;

    expect(spoken).toBe("好呀，马上帮你去查[重点]进展。");
    expect(end.handoffGoal).toBe("排查登录接口超时问题");

    const plainFilter = createHandoffTagFilter();
    const plain = plainFilter.push("我在呢，今天有什么想聊的？") + plainFilter.finish().tail;
    expect(plain).toBe("我在呢，今天有什么想聊的？");
  });

  test("executes single-roundtrip /api/voice/turn from Silero VAD utteranceId with zero audio re-upload", async () => {
    const dir = await makeTempDir("alpha-voice-dual-brain-");
    const workspaceRoot = join(dir, "workspace");
    const configDir = join(dir, "config");
    const modelsDir = join(configDir, "voice-models");
    await mkdir(workspaceRoot, { recursive: true });
    await seedDefaultModels(modelsDir);

    const spokenClauses: string[] = [];
    const mockRuntime: VoiceRuntimeAdapter = {
      available: true,
      async createTts() {
        return {
          sampleRate: 24000,
          numSpeakers: 103,
          async generateAsync(req) {
            spokenClauses.push(req.text);
            const samples = new Float32Array(1200).fill(0.2);
            return { samples, sampleRate: 24000 };
          },
        };
      },
      async createAsr() {
        return {
          createStream: () => ({ acceptWaveform: () => undefined }),
          decodeAsync: async () => ({ text: "帮我检查一下登录模块的报错", lang: "<|zh|>", event: "<|Speech|>" }),
        };
      },
      async createVad() {
        return {
          accept(window) {
            let sum = 0;
            for (let i = 0; i < window.length; i++) sum += Math.abs(window[i] ?? 0);
            return sum / window.length > 0.05;
          },
          reset: () => undefined,
          dispose: () => undefined,
        };
      },
    };

    const voiceService = createVoiceService({
      configDirectory: configDir,
      runtime: mockRuntime,
      onChanged: () => undefined,
    });

    const llmRequests: RequestBody[] = [];
    const providerFetch = async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as RequestBody;
      llmRequests.push(body);
      if (!body.tools || body.tools.length === 0) {
        return textResponse("好嘞，我马上安排后台帮你排查登录报错。[[HANDOFF:排查登录模块报错并派后台任务]]");
      }
      const encoder = new TextEncoder();
      const silentStream = new ReadableStream<Uint8Array>({
        async start(controller) {
          for (const piece of ["[", "[", "SIL", "ENT", "]", "]"]) {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({
              id: "slow-silent",
              object: "chat.completion.chunk",
              choices: [{ index: 0, delta: { content: piece }, finish_reason: null }],
            })}\n\n`));
            await Bun.sleep(5);
          }
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({
            id: "slow-silent",
            object: "chat.completion.chunk",
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          })}\n\n`));
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          controller.close();
        },
      });
      return new Response(silentStream, { headers: { "Content-Type": "text/event-stream" } });
    };

    const server = await startServer({
      databasePath: join(dir, "sessions.db"),
      directory: join(dir, "daemon"),
      configDirectory: configDir,
      voiceService,
      personalProvider: () => ({ fetch: providerFetch as typeof fetch }),
      idleMs: 60_000,
    });

    const authHeaders = {
      Authorization: `Bearer ${server.token}`,
      Origin: server.origin,
    };

    try {
      const connectRes = await fetch(`${server.origin}/api/connect`, {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({
          config: {
            workspaceRoot,
            databasePath: join(dir, "sessions.db"),
            configDirectory: configDir,
            modelId: "fast-voice-test-model",
            baseURL: "https://offline.invalid/v1",
            apiKeyEnv: "UNUSED",
            noAuth: true,
          },
        }),
      });
      expect(connectRes.status).toBe(200);

      // Drive Silero VAD session to capture utterance on server.
      const vadRes = await fetch(`${server.origin}/api/voice/vad/session`, { method: "POST", headers: authHeaders });
      const { sessionId } = await vadRes.json() as { sessionId: string };
      await fetch(`${server.origin}/api/voice/vad/session/${sessionId}/feed?strict=0`, {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/octet-stream" },
        body: Buffer.from(makePcm16Windows(10, 0.25)),
      });
      const endRes = await fetch(`${server.origin}/api/voice/vad/session/${sessionId}/feed?strict=0`, {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/octet-stream" },
        body: Buffer.from(makePcm16Windows(18, 0.001)),
      });
      const endPayload = await endRes.json() as { events: Array<{ kind: string; utteranceId?: string }> };
      const utteranceId = endPayload.events.find(e => e.kind === "end")?.utteranceId;
      expect(typeof utteranceId).toBe("string");
      if (!utteranceId) throw new Error("Expected utteranceId from VAD end event");

      // Invoke /api/voice/turn with utteranceId and empty body (zero double audio upload).
      const turnRes = await fetch(
        `${server.origin}/api/voice/turn?utteranceId=${encodeURIComponent(utteranceId)}&requestId=turn-1`,
        { method: "POST", headers: authHeaders },
      );
      expect(turnRes.status).toBe(200);

      const raw = new Uint8Array(await turnRes.arrayBuffer());
      const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
      const events: Array<Record<string, unknown>> = [];
      let audioSamples = 0;
      let offset = 0;
      while (offset + 5 <= raw.byteLength) {
        const type = raw[offset];
        const len = view.getUint32(offset + 1, true);
        const payload = raw.subarray(offset + 5, offset + 5 + len);
        offset += 5 + len;
        if (type === 1) {
          events.push(JSON.parse(new TextDecoder().decode(payload)) as Record<string, unknown>);
        } else if (type === 2) {
          const sr = new DataView(payload.buffer, payload.byteOffset, 4).getUint32(0, true);
          expect(sr).toBe(24000);
          audioSamples += (payload.byteLength - 4) / 2;
        }
      }

      expect(events.find(e => e.type === "transcript")?.text).toBe("帮我检查一下登录模块的报错");
      expect(events.some(e => e.type === "text-delta")).toBe(true);
      expect(events.some(e => e.type === "clause-queued")).toBe(true);
      expect(events.some(e => e.type === "clause-done")).toBe(true);
      expect(events.some(e => e.type === "text-done")).toBe(true);
      expect(events.find(e => e.type === "handoff")?.goal).toBe("排查登录模块报错并派后台任务");
      const doneEvent = events.find(e => e.type === "done");
      expect(doneEvent?.handedOff).toBe(true);
      expect(doneEvent?.text).toBe("好嘞，我马上安排后台帮你排查登录报错。");
      expect(doneEvent?.messageId).toBe("fast-voice:turn-1");
      expect(audioSamples).toBeGreaterThan(0);
      expect(spokenClauses.join("")).toContain("好嘞");
      expect(spokenClauses.join("")).not.toContain("HANDOFF");

      expect(llmRequests[0]?.tools).toBeUndefined();

      await waitFor(() => llmRequests.length >= 2, 5000);
      expect(Array.isArray(llmRequests[1]?.tools) && (llmRequests[1]?.tools?.length ?? 0) > 0).toBe(true);

      await waitFor(async () => {
        const stateRes = await fetch(`${server.origin}/api/personal/alfi`, { headers: authHeaders });
        const state = await stateRes.json() as { busy: boolean; messages: Array<{ id: string; role: string; text: string }> };
        return !state.busy && state.messages.some(m => m.id === "fast-voice:turn-1");
      }, 5000);

      const finalStateRes = await fetch(`${server.origin}/api/personal/alfi`, { headers: authHeaders });
      const finalState = await finalStateRes.json() as { messages: Array<{ id: string; role: string; text: string }> };
      const assistantMsgs = finalState.messages.filter(m => m.role === "assistant");
      expect(assistantMsgs).toHaveLength(1);
      expect(assistantMsgs[0]?.text).toBe("好嘞，我马上安排后台帮你排查登录报错。");
    } finally {
      await server.close();
      await voiceService.close();
    }
  });
});
