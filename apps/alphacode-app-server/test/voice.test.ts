import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_ASR_MODEL_ID, DEFAULT_TTS_MODEL_ID, KOKORO_TTS_MODEL_ID, QWEN3_CUSTOM_TTS_MODEL_ID } from "../src/voice/catalog";
import { createVoiceService, filterSenseVoiceTranscript, type VoiceRuntimeAdapter } from "../src/voice/service";
import { sanitizeForSpeech, splitSpeechClauses } from "../src/voice/speech-text";
import { decodeWavToFloat32, encodeWavPcm16, resampleLinear } from "../src/voice/wav";
import { startServer } from "../src/server/server";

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

describe("voice audio utilities", () => {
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
  });

  test("sanitizes Markdown and splits clauses for low-latency TTS", () => {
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
});

describe("voice service & HTTP routes", () => {
  test("synthesizes WAV, transcribes audio, and persists settings over /api/voice/*", async () => {
    const dir = await makeTempDir("alpha-voice-test-");
    const configDir = join(dir, "config");
    const modelsDir = join(configDir, "voice-models");

    // Pre-populate required marker files for Matcha TTS & SenseVoice ASR.
    const matchaDir = join(modelsDir, DEFAULT_TTS_MODEL_ID);
    await mkdir(matchaDir, { recursive: true });
    for (const file of ["model-steps-3.onnx", "vocos-16khz-univ.onnx", "tokens.txt", "lexicon.txt", "lexicon-us-en.txt"]) {
      await writeFile(join(matchaDir, file), "stub");
    }
    const asrDir = join(modelsDir, DEFAULT_ASR_MODEL_ID);
    await mkdir(asrDir, { recursive: true });
    for (const file of ["model.int8.onnx", "tokens.txt"]) {
      await writeFile(join(asrDir, file), "stub");
    }
    const qwenDir = join(modelsDir, QWEN3_CUSTOM_TTS_MODEL_ID);
    await mkdir(join(qwenDir, "speech_tokenizer"), { recursive: true });
    for (const file of ["config.json", "model.safetensors", "speech_tokenizer/config.json", "speech_tokenizer/model.safetensors"]) {
      await writeFile(join(qwenDir, file), "stub");
    }

    const spokenTexts: string[] = [];
    const qwenCalls: Array<{ text: string; speaker: string; instruct?: string }> = [];
    let asrSampleCount = 0;
    const mockRuntime: VoiceRuntimeAdapter = {
      available: true,
      async createTts() {
        return {
          sampleRate: 16000,
          numSpeakers: 1,
          async generateAsync(req) {
            spokenTexts.push(req.text);
            const samples = new Float32Array(1600);
            for (let i = 0; i < samples.length; i++) samples[i] = 0.25 * Math.sin(i / 10);
            return { samples, sampleRate: 16000 };
          },
        };
      },
      async createQwen3Tts() {
        return {
          sampleRate: 24000,
          device: "cuda:0 (Mock RTX 3050)",
          async synthesize(req) {
            qwenCalls.push({ text: req.text, speaker: req.speaker, instruct: req.instruct });
            const samples = new Float32Array(2400);
            for (let i = 0; i < samples.length; i++) samples[i] = 0.25 * Math.sin(i / 10);
            return { samples, sampleRate: 24000 };
          },
          async close() {
            return undefined;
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
            return { text: "帮我重构一下登录模块", lang: "zh" };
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
      // 1. State reports installed models and availability.
      const stateRes = await fetch(`${server.origin}/api/voice/state`, { headers: authHeaders });
      expect(stateRes.status).toBe(200);
      const state = await stateRes.json() as {
        available: boolean;
        settings: { ttsModelId: string; speed: number };
        models: Array<{ id: string; status: string }>;
      };
      expect(state.available).toBe(true);
      expect(state.settings.ttsModelId).toBe(DEFAULT_TTS_MODEL_ID);
      expect(state.models.find(m => m.id === DEFAULT_TTS_MODEL_ID)?.status).toBe("installed");
      expect(state.models.find(m => m.id === DEFAULT_ASR_MODEL_ID)?.status).toBe("installed");
      expect(state.models.find(m => m.id === KOKORO_TTS_MODEL_ID)?.status).toBe("not_installed");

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

      // 3. TTS endpoint synthesizes sanitized Markdown into WAV.
      const ttsRes = await fetch(`${server.origin}/api/voice/tts`, {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ text: "好的，**马上安排**。" }),
      });
      expect(ttsRes.status).toBe(200);
      expect(ttsRes.headers.get("content-type")).toBe("audio/wav");
      const wavBytes = new Uint8Array(await ttsRes.arrayBuffer());
      const decodedWav = decodeWavToFloat32(wavBytes);
      expect(decodedWav.sampleRate).toBe(16000);
      expect(decodedWav.samples.length).toBe(1600);
      expect(spokenTexts).toEqual(["好的，马上安排。"]);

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
      expect(asrJson.language).toBe("zh");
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

      // 6. SenseVoice silence/noise hallucination filter drops Korean/Japanese 1-char artifacts
      //    while preserving real Chinese/English short utterances.
      expect(filterSenseVoiceTranscript({ text: "그.", lang: "<|ko|>", event: "<|Speech|>" })).toBe("");
      expect(filterSenseVoiceTranscript({ text: "ん。", lang: "<|ja|>", event: "<|Speech|>" })).toBe("");
      expect(filterSenseVoiceTranscript({ text: "随便", lang: "<|nospeech|>" })).toBe("");
      expect(filterSenseVoiceTranscript({ text: "好", lang: "<|zh|>", event: "<|Speech|>" })).toBe("好");
      expect(filterSenseVoiceTranscript({ text: "OK", lang: "<|en|>", event: "<|Speech|>" })).toBe("OK");

      // 7. Qwen3-TTS CustomVoice passes speaker voiceKey and style instruct through /api/voice/tts.
      const qwenSettingsRes = await fetch(`${server.origin}/api/voice/settings`, {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({
          ttsModelId: QWEN3_CUSTOM_TTS_MODEL_ID,
          speakerId: 1,
          instruct: "用轻松带笑意的口吻说",
        }),
      });
      expect(qwenSettingsRes.status).toBe(200);
      const qwenTtsRes = await fetch(`${server.origin}/api/voice/tts`, {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ text: "嗨，我是 Alfi，刚才的任务已经搞定啦。" }),
      });
      expect(qwenTtsRes.status).toBe(200);
      const qwenWav = decodeWavToFloat32(new Uint8Array(await qwenTtsRes.arrayBuffer()));
      expect(qwenWav.sampleRate).toBe(24000);
      expect(qwenCalls).toEqual([
        {
          text: "嗨，我是 Alfi，刚才的任务已经搞定啦。",
          speaker: "Vivian",
          instruct: "用轻松带笑意的口吻说",
        },
      ]);

      // 8. Warmup endpoint preloads active GPU TTS and CPU ASR cleanly.
      const warmupRes = await fetch(`${server.origin}/api/voice/warmup`, {
        method: "POST",
        headers: authHeaders,
      });
      expect(warmupRes.status).toBe(200);
      const warmupState = await warmupRes.json() as { activeTtsLoaded: string | null; activeAsrLoaded: string | null };
      expect(warmupState.activeTtsLoaded).toBe(QWEN3_CUSTOM_TTS_MODEL_ID);
      expect(warmupState.activeAsrLoaded).toBe(DEFAULT_ASR_MODEL_ID);
    } finally {
      await server.close();
      await voiceService.close();
    }
  });
});
