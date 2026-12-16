import { describe, expect, test } from "vitest";
import {
  downsampleTo16k,
  encodePcm16Wav,
  sanitizeSpeechText,
  splitSpeechClauses,
} from "@/features/personal/voice/speech-chunker";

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

  test("splits first clause aggressively and flushes trailing text", () => {
    const first = splitSpeechClauses("好的，我马上在后台帮你把单测跑一遍。跑完直接口头汇报给你", {
      isFirst: true,
      flush: false,
    });
    expect(first.clauses[0]).toBe("好的，我马上在后台帮你把单测跑一遍。");
    expect(first.remainder).toBe("跑完直接口头汇报给你");

    const second = splitSpeechClauses(first.remainder, { isFirst: false, flush: true });
    expect(second.clauses).toEqual(["跑完直接口头汇报给你"]);
    expect(second.remainder).toBe("");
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
});
