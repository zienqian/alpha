import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_ASR_MODEL_ID, DEFAULT_TTS_MODEL_ID, KOKORO_TTS_MODEL_ID, QWEN3_CUSTOM_TTS_MODEL_ID } from "../src/voice/catalog";
import { createHandoffTagFilter } from "../src/personal/fast-brain";
import { createVoiceService, filterSenseVoiceTranscript, type VoiceRuntimeAdapter } from "../src/voice/service";
import { sanitizeForSpeech, splitSpeechClauses } from "../src/voice/speech-text";
import { decodeWavToFloat32, encodeWavPcm16, resampleLinear } from "../src/voice/wav";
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
      //    and ambient English noise fillers while preserving real Chinese/English short utterances.
      expect(filterSenseVoiceTranscript({ text: "그.", lang: "<|ko|>", event: "<|Speech|>" })).toBe("");
      expect(filterSenseVoiceTranscript({ text: "ん。", lang: "<|ja|>", event: "<|Speech|>" })).toBe("");
      expect(filterSenseVoiceTranscript({ text: "随便", lang: "<|nospeech|>" })).toBe("");
      expect(filterSenseVoiceTranscript({ text: "The.", lang: "<|en|>", event: "<|Speech|>" })).toBe("");
      expect(filterSenseVoiceTranscript({ text: "Yeah.", lang: "<|en|>", event: "<|Speech|>" }, { durationMs: 800, rms: 0.015 })).toBe("");
      expect(filterSenseVoiceTranscript({ text: "Yeah.", lang: "<|en|>", event: "<|Speech|>" }, { durationMs: 800, rms: 0.08 })).toBe("Yeah.");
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

      // 9. Streaming endpoint /api/voice/tts/stream emits [u32 sampleRate][u32 len][pcm16] binary frames.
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
    } finally {
      await server.close();
      await voiceService.close();
    }
  });

  test("returns 503 QWEN3_INSUFFICIENT_VRAM on strict preview and falls back to CPU TTS when allowFallback is true", async () => {
    const dir = await makeTempDir("alpha-voice-vram-fallback-");
    const configDir = join(dir, "config");
    const modelsDir = join(configDir, "voice-models");

    const matchaDir = join(modelsDir, DEFAULT_TTS_MODEL_ID);
    await mkdir(matchaDir, { recursive: true });
    for (const file of ["model-steps-3.onnx", "vocos-16khz-univ.onnx", "tokens.txt", "lexicon.txt", "lexicon-us-en.txt"]) {
      await writeFile(join(matchaDir, file), "stub");
    }
    const qwenDir = join(modelsDir, QWEN3_CUSTOM_TTS_MODEL_ID);
    await mkdir(join(qwenDir, "speech_tokenizer"), { recursive: true });
    for (const file of ["config.json", "model.safetensors", "speech_tokenizer/config.json", "speech_tokenizer/model.safetensors"]) {
      await writeFile(join(qwenDir, file), "stub");
    }

    let fallbackCalls = 0;
    const mockRuntime: VoiceRuntimeAdapter = {
      available: true,
      async createTts() {
        return {
          sampleRate: 16000,
          numSpeakers: 1,
          async generateAsync() {
            fallbackCalls += 1;
            const samples = new Float32Array(1600).fill(0.15);
            return { samples, sampleRate: 16000 };
          },
        };
      },
      async createQwen3Tts() {
        throw Object.assign(new Error("QWEN3_INSUFFICIENT_VRAM"), { status: 503, code: "QWEN3_INSUFFICIENT_VRAM" });
      },
      async createAsr() {
        return {
          createStream: () => ({ acceptWaveform: () => undefined }),
          decodeAsync: async () => ({ text: "" }),
        };
      },
    };

    const voiceService = createVoiceService({
      configDirectory: configDir,
      runtime: mockRuntime,
      onChanged: () => undefined,
    });
    await voiceService.updateSettings({ ttsModelId: QWEN3_CUSTOM_TTS_MODEL_ID });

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
      "Content-Type": "application/json",
    };

    try {
      // Strict preview surfaces actionable 503 error code without falling back silently.
      const strictRes = await fetch(`${server.origin}/api/voice/tts`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ text: "测试试听", allowFallback: false }),
      });
      expect(strictRes.status).toBe(503);
      const strictBody = await strictRes.json() as { code: string };
      expect(strictBody.code).toBe("QWEN3_INSUFFICIENT_VRAM");
      expect(fallbackCalls).toBe(0);

      // Live call playback falls back transparently to installed CPU TTS so audio still plays.
      const fallbackRes = await fetch(`${server.origin}/api/voice/tts`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ text: "通话自动兜底", allowFallback: true }),
      });
      expect(fallbackRes.status).toBe(200);
      expect(fallbackRes.headers.get("content-type")).toBe("audio/wav");
      expect(fallbackCalls).toBe(1);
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

  test("executes single-roundtrip /api/voice/turn with Fast Brain streaming TTS and async Slow Brain handoff", async () => {
    const dir = await makeTempDir("alpha-voice-dual-brain-");
    const workspaceRoot = join(dir, "workspace");
    const configDir = join(dir, "config");
    const modelsDir = join(configDir, "voice-models");
    await mkdir(workspaceRoot, { recursive: true });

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

    const spokenClauses: string[] = [];
    const mockRuntime: VoiceRuntimeAdapter = {
      available: true,
      async createTts() {
        return {
          sampleRate: 16000,
          numSpeakers: 1,
          async generateAsync(req) {
            spokenClauses.push(req.text);
            const samples = new Float32Array(1200).fill(0.2);
            return { samples, sampleRate: 16000 };
          },
        };
      },
      async createAsr() {
        return {
          createStream: () => ({ acceptWaveform: () => undefined }),
          decodeAsync: async () => ({ text: "帮我检查一下登录模块的报错", lang: "<|zh|>", event: "<|Speech|>" }),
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
        // System 1 (Fast Brain): zero tools, fast spoken reply + inline handoff tag.
        return textResponse("好嘞，我马上安排后台帮你排查登录报错。[[HANDOFF:排查登录模块报错并派后台任务]]");
      }
      // System 2 (Slow Brain): drip `[[SILENT]]` token-by-token to verify zero partial-prefix leak.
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
      // Register a project so Alfi has an active model config.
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

      // Stream a WAV utterance directly into /api/voice/turn.
      const speech = new Float32Array(3200);
      for (let i = 0; i < speech.length; i++) speech[i] = Math.sin((2 * Math.PI * 360 * i) / 16000) * 0.25;
      const wav = encodeWavPcm16(speech, 16000);

      const turnRes = await fetch(`${server.origin}/api/voice/turn?sampleRate=16000&requestId=turn-1`, {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "audio/wav" },
        body: Buffer.from(wav),
      });
      expect(turnRes.status).toBe(200);

      // Decode framed binary stream: [u8 type][u32 len LE][payload]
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
          expect(sr).toBe(16000);
          audioSamples += (payload.byteLength - 4) / 2;
        }
      }

      expect(events.find(e => e.type === "transcript")?.text).toBe("帮我检查一下登录模块的报错");
      expect(events.some(e => e.type === "text-delta")).toBe(true);
      expect(events.find(e => e.type === "handoff")?.goal).toBe("排查登录模块报错并派后台任务");
      const doneEvent = events.find(e => e.type === "done");
      expect(doneEvent?.handedOff).toBe(true);
      expect(doneEvent?.text).toBe("好嘞，我马上安排后台帮你排查登录报错。");
      expect(doneEvent?.messageId).toBe("fast-voice:turn-1");
      expect(audioSamples).toBeGreaterThan(0);
      expect(spokenClauses.join("")).toContain("好嘞");
      expect(spokenClauses.join("")).not.toContain("HANDOFF");

      // Fast Brain call had zero tool definitions (minimal prefill latency).
      expect(llmRequests[0]?.tools).toBeUndefined();

      // Wait for async Slow Brain handoff to run in the background (with tools attached)
      // and verify [[SILENT]] does not duplicate an assistant bubble in the timeline.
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

  test("serves first live TTS turn immediately via CPU fallback while Qwen3 GPU warms up in background, then auto-upgrades", async () => {
    const dir = await makeTempDir("alpha-voice-zero-wait-warmup-");
    const configDir = join(dir, "config");
    const modelsDir = join(configDir, "voice-models");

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

    let releaseQwenInit!: () => void;
    const qwenInitGate = new Promise<void>(resolve => { releaseQwenInit = resolve; });
    const usedEngines: string[] = [];

    const mockRuntime: VoiceRuntimeAdapter = {
      available: true,
      async createTts() {
        return {
          sampleRate: 16000,
          numSpeakers: 1,
          async generateAsync() {
            usedEngines.push("cpu");
            return { samples: new Float32Array(800).fill(0.1), sampleRate: 16000 };
          },
        };
      },
      async createQwen3Tts() {
        await qwenInitGate;
        return {
          sampleRate: 24000,
          device: "cuda:0 (Slow Cold GPU)",
          async synthesize() {
            usedEngines.push("qwen3");
            return { samples: new Float32Array(1200).fill(0.2), sampleRate: 24000 };
          },
          async close() {
            return undefined;
          },
        };
      },
      async createAsr() {
        return {
          createStream: () => ({ acceptWaveform: () => undefined }),
          decodeAsync: async () => ({ text: "" }),
        };
      },
    };

    const voiceService = createVoiceService({
      configDirectory: configDir,
      runtime: mockRuntime,
      onChanged: () => undefined,
    });
    await voiceService.updateSettings({ ttsModelId: QWEN3_CUSTOM_TTS_MODEL_ID });

    try {
      // Background warmup returns immediately once ASR + CPU fallback are ready without waiting for GPU gate.
      const warmState = await voiceService.warmup({ asr: true, tts: true, backgroundGpu: true });
      expect(warmState.activeAsrLoaded).toBe(DEFAULT_ASR_MODEL_ID);
      expect(warmState.activeTtsLoaded).toBe(DEFAULT_TTS_MODEL_ID);

      // Turn 1 while GPU is still blocked on qwenInitGate speaks immediately via CPU fallback!
      const chunks1: string[] = [];
      for await (const c of voiceService.synthesizeStream("马上回复你。", { allowFallback: true })) {
        chunks1.push(c.modelId);
      }
      expect(chunks1).toEqual([DEFAULT_TTS_MODEL_ID]);

      // Release GPU init -> Turn 2 seamlessly upgrades to Qwen3 GPU!
      releaseQwenInit();
      await waitFor(() => voiceService.getState().activeTtsLoaded === QWEN3_CUSTOM_TTS_MODEL_ID, 3000);

      const chunks2: string[] = [];
      for await (const c of voiceService.synthesizeStream("现在切到高清音色了。", { allowFallback: true })) {
        chunks2.push(c.modelId);
      }
      expect(chunks2).toEqual([QWEN3_CUSTOM_TTS_MODEL_ID]);
      expect(usedEngines).toEqual(["cpu", "qwen3"]);
    } finally {
      releaseQwenInit();
      await voiceService.close();
    }
  });
});
