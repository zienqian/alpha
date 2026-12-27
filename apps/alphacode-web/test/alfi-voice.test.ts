import { describe, expect, test } from "vitest";
import { createVoiceTurnFrameDecoder, type VoiceTurnJsonEvent } from "@/features/personal/voice/api";
import { AudioCallEngine } from "@/features/personal/voice/audio-call-engine";
import {
  downsampleTo16k,
  encodePcm16Wav,
  sanitizeSpeechText,
  splitSpeechClauses,
} from "@/features/personal/voice/speech-chunker";
import { estimateSpeechMs, SpeechPacer, type PacedAudioChunk } from "@/features/personal/voice/speech-pacer";
import { resolveAlfiCallPhase } from "@/features/personal/voice/use-alfi-call";

describe("alfi voice speech chunker & audio helpers", () => {
  test("sanitizes Markdown, code blocks, links, and tables into clean speech", () => {
    const input = [
      "## 登录重构进度",
      "已经改好 **auth.ts**，详见 [提交详情](context://diff/1)。",
      "```ts",
      "export function verify() { return true; }",
      "```",
      "| 项目 | 状态 |",
      "| --- | --- |",
      "| 测试 | 通过 |",
      "要不要直接合回 main？",
    ].join("\n");

    const cleaned = sanitizeSpeechText(input, {
      codeCue: "，代码已经发在聊天里了。",
      tableCue: "，表格已经发在聊天里了。",
    });
    expect(cleaned).not.toContain("```");
    expect(cleaned).not.toContain("context://");
    expect(cleaned).not.toContain("**");
    expect(cleaned).toContain("登录重构进度");
    expect(cleaned).toContain("代码已经发在聊天里了");
    expect(cleaned).toContain("表格已经发在聊天里了");
    expect(cleaned).toContain("要不要直接合回 main？");
  });

  test("splits clauses with progressive size ramping (4-12 -> 8-22 -> 14-44) for sub-500ms TTFA", () => {
    const shortHard = splitSpeechClauses("好的。我马上处理", { isFirst: true, flush: false });
    expect(shortHard.clauses).toEqual(["好的。"]);
    expect(shortHard.remainder).toBe("我马上处理");

    const first = splitSpeechClauses("我在呢，马上在后台帮你把单测跑一遍。跑完直接口头汇报给你", {
      isFirst: true,
      flush: false,
    });
    expect(first.clauses).toEqual(["我在呢，", "马上在后台帮你把单测跑一遍。"]);
    expect(first.remainder).toBe("跑完直接口头汇报给你");

    const second = splitSpeechClauses(first.remainder, { isFirst: false, flush: true });
    expect(second.clauses).toEqual(["跑完直接口头汇报给你"]);
    expect(second.remainder).toBe("");
  });

  test("splits long unpunctuated first clause quickly instead of stalling for 40 chars", () => {
    const result = splitSpeechClauses("我刚才看了一下你这个项目里边最近的提交记录和构建日志", {
      isFirst: true,
      flush: false,
    });
    expect(result.clauses.length).toBeGreaterThanOrEqual(1);
    expect(result.clauses[0]?.length).toBeLessThanOrEqual(12);
  });

  test("resolves realtime call phases without flashing thinking at turn onset", () => {
    const base = {
      connecting: false,
      callActive: true,
      alfiSpeaking: false,
      userSpeaking: false,
      transcribing: false,
      ttsPending: false,
      awaitingReply: false,
      hasStreamingText: false,
      viewBusy: false,
      viewThinking: false,
      hasActivityHint: false,
      delayedThinking: false,
    };

    expect(resolveAlfiCallPhase(base)).toBe("listening");
    // Turn onset after user stops speaking glides straight to responding (not listening or thinking).
    expect(resolveAlfiCallPhase({ ...base, awaitingReply: true })).toBe("responding");
    expect(resolveAlfiCallPhase({ ...base, awaitingReply: true, viewBusy: true, viewThinking: true })).toBe("responding");
    // Streaming text or queued TTS stays in responding even if delayedThinking was true.
    expect(resolveAlfiCallPhase({ ...base, viewBusy: true, hasStreamingText: true, delayedThinking: true })).toBe("responding");
    expect(resolveAlfiCallPhase({ ...base, ttsPending: true, delayedThinking: true })).toBe("responding");
    // Only escalates to thinking on explicit tool activity or prolonged zero-output stall.
    expect(resolveAlfiCallPhase({ ...base, viewBusy: true, hasActivityHint: true })).toBe("thinking");
    expect(resolveAlfiCallPhase({ ...base, viewBusy: true, viewThinking: true, delayedThinking: true })).toBe("thinking");
    // Active audio always wins as speaking.
    expect(resolveAlfiCallPhase({ ...base, alfiSpeaking: true, viewBusy: true, hasActivityHint: true })).toBe("speaking");
    // Background Slow Brain handoff keeps call phase in listening so the user can keep talking.
    expect(resolveAlfiCallPhase({ ...base, viewBusy: true, hasActivityHint: true, backgroundHandoff: true })).toBe("listening");
  });

  test("decodes fragmented /api/voice/turn JSON + PCM16 audio frames cleanly", async () => {
    const encoder = new TextEncoder();
    const makeJsonFrame = (obj: Record<string, unknown>) => {
      const payload = encoder.encode(JSON.stringify(obj));
      const frame = new Uint8Array(5 + payload.byteLength);
      frame[0] = 1;
      new DataView(frame.buffer).setUint32(1, payload.byteLength, true);
      frame.set(payload, 5);
      return frame;
    };
    const makeAudioFrame = (sampleRate: number, pcm16: number[]) => {
      const payloadLen = 4 + pcm16.length * 2;
      const frame = new Uint8Array(5 + payloadLen);
      const view = new DataView(frame.buffer);
      frame[0] = 2;
      view.setUint32(1, payloadLen, true);
      view.setUint32(5, sampleRate, true);
      pcm16.forEach((v, idx) => view.setInt16(9 + idx * 2, v, true));
      return frame;
    };

    const parts = [
      makeJsonFrame({ type: "transcript", text: "你好呀", durationMs: 420, inferenceMs: 110 }),
      makeJsonFrame({ type: "text-delta", text: "嗨，我在呢！" }),
      makeAudioFrame(24000, [0, 16384, -16384]),
      makeJsonFrame({ type: "done", messageId: "fast-voice:1", text: "嗨，我在呢！", handedOff: false, asrMs: 110, ttftMs: 180, ttfaMs: 260 }),
    ];
    const total = parts.reduce((sum, p) => sum + p.byteLength, 0);
    const merged = new Uint8Array(total);
    let pos = 0;
    for (const p of parts) {
      merged.set(p, pos);
      pos += p.byteLength;
    }

    const receivedEvents: VoiceTurnJsonEvent[] = [];
    const receivedAudio: Array<{ sampleRate: number; length: number }> = [];
    const decoder = createVoiceTurnFrameDecoder({
      onEvent: ev => receivedEvents.push(ev),
      onAudio: chunk => {
        receivedAudio.push({ sampleRate: chunk.sampleRate, length: chunk.samples.length });
      },
    });

    // Feed arbitrary 7-byte slices to verify boundary reassembly.
    for (let i = 0; i < merged.byteLength; i += 7) {
      await decoder.push(merged.subarray(i, Math.min(merged.byteLength, i + 7)));
    }

    expect(receivedEvents.map(e => e.type)).toEqual(["transcript", "text-delta", "done"]);
    expect(receivedAudio).toEqual([{ sampleRate: 24000, length: 3 }]);
  });

  test("downsamples 48kHz audio to 16kHz and encodes valid RIFF WAV header", () => {
    const input48k = new Float32Array(4800);
    for (let i = 0; i < input48k.length; i++) {
      input48k[i] = Math.sin((2 * Math.PI * 300 * i) / 48000) * 0.4;
    }

    const down16k = downsampleTo16k(input48k, 48000);
    expect(down16k.length).toBe(1600);

    const wav = encodePcm16Wav(down16k, 16000);
    expect(wav.byteLength).toBe(44 + 1600 * 2);
    expect(new TextDecoder().decode(wav.subarray(0, 4))).toBe("RIFF");
    expect(new TextDecoder().decode(wav.subarray(8, 12))).toBe("WAVE");
  });

  test("tracks external /api/voice/turn stream lifecycle so playback never drops mid-sentence", () => {
    const pendingChanges: boolean[] = [];
    const engine = new AudioCallEngine({
      onSpeechStart: () => undefined,
      onUtterance: () => undefined,
      onBargeIn: () => undefined,
      onPlaybackChange: () => undefined,
      onPendingSpeechChange: pending => pendingChanges.push(pending),
      onLevels: () => undefined,
      onError: () => undefined,
    });

    expect(engine.hasPendingSpeech()).toBe(false);
    const gen = engine.beginExternalStream();
    expect(engine.hasPendingSpeech()).toBe(true);
    engine.endExternalStream(gen);
    expect(engine.hasPendingSpeech()).toBe(false);

    // Barge-in stopPlayback invalidates generation and clears pending external stream immediately.
    const gen2 = engine.beginExternalStream();
    expect(engine.hasPendingSpeech()).toBe(true);
    engine.stopPlayback();
    expect(engine.hasPendingSpeech()).toBe(false);
    engine.endExternalStream(gen2);
    expect(engine.hasPendingSpeech()).toBe(false);
    expect(pendingChanges).toEqual([true, false, true, false]);
  });

  test("SpeechPacer releases immediately for fast TTS (RTF <= 0.5) and buffers smoothly for slow TTS (RTF > 1.0)", () => {
    expect(estimateSpeechMs("你好，world 12")).toBeGreaterThan(1000);

    const makeChunk = (durationMs: number, clauseText: string): PacedAudioChunk => ({
      samples: new Float32Array(Math.round((16000 * durationMs) / 1000)),
      sampleRate: 16000,
      clauseText,
      generation: 1,
    });

    // 1. Fast TTS (e.g. Matcha RTF ~0.04): releases immediately on first clause with zero hold.
    let now = 0;
    const fastEmitted: string[] = [];
    const fastPacer = new SpeechPacer(chunk => fastEmitted.push(chunk.clauseText), {
      nowMs: () => now,
      maxHoldMs: 2600,
    });
    fastPacer.queued("你好呀，");
    fastPacer.queued("今天过得怎么样？");
    fastPacer.begin();
    now += 40;
    fastPacer.add(makeChunk(1000, "你好呀，"));
    fastPacer.end("你好呀，", 40);
    expect(fastEmitted).toEqual(["你好呀，"]);
    expect(fastPacer.rho).toBeCloseTo(0.04, 2);
    fastPacer.dispose();

    // 2. Slow TTS (RTF ~1.4): holds initial clause until buffer covers deficit or maxHoldMs fires.
    let slowNow = 0;
    const timers: Array<{ cb: () => void; at: number; cancelled: boolean }> = [];
    const slowEmitted: string[] = [];
    const slowPacer = new SpeechPacer(chunk => slowEmitted.push(chunk.clauseText), {
      nowMs: () => slowNow,
      setTimer: (cb, ms) => {
        const entry = { cb, at: slowNow + ms, cancelled: false };
        timers.push(entry);
        return entry as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimer: id => {
        (id as unknown as { cancelled: boolean }).cancelled = true;
      },
      maxHoldMs: 2500,
      maxBufferMs: 6000,
    });
    slowPacer.queued("第一句测试语音");
    slowPacer.queued("第二句更长的测试语音内容");
    slowPacer.begin();
    slowNow += 1400;
    slowPacer.add(makeChunk(1000, "第一句测试语音"));
    slowPacer.end("第一句测试语音", 1400);
    // Held back instead of stuttering immediately after 1s.
    expect(slowEmitted).toEqual([]);
    // Finishing remaining text flushes everything smoothly.
    slowPacer.textDone();
    slowPacer.begin();
    slowNow += 1400;
    slowPacer.add(makeChunk(1000, "第二句更长的测试语音内容"));
    slowPacer.end("第二句更长的测试语音内容", 1400);
    expect(slowEmitted).toEqual(["第一句测试语音", "第二句更长的测试语音内容"]);
    slowPacer.dispose();
  });
});
