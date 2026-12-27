const CODE_FENCE_RE = /```[\s\S]*?```/g;
const UNCLOSED_CODE_FENCE_RE = /```[\s\S]*$/;
const MARKDOWN_LINK_RE = /\[([^\]]+)\]\(([^)]+)\)/g;
const RAW_URL_RE = /\b(?:https?|file|context):\/\/\S+/gi;
const INLINE_CODE_RE = /`([^`]+)`/g;
const MARKDOWN_HEADING_RE = /^\s{0,3}#{1,6}\s+/gm;
const MARKDOWN_QUOTE_RE = /^\s{0,3}>\s?/gm;
const MARKDOWN_LIST_RE = /^\s*[-*+]\s+/gm;
const MARKDOWN_RULE_RE = /^\s*(?:[-*_]\s*){3,}$/gm;
const EMPHASIS_RE = /(\*\*|__|~~|\*|_)/g;
const TABLE_BLOCK_RE = /(?:^\|.*\|$\n?){2,}/gm;

export function sanitizeSpeechText(
  input: string,
  options: { readonly codeCue?: string; readonly tableCue?: string } = {},
): string {
  if (!input) return "";

  let text = input;
  text = text.replace(CODE_FENCE_RE, options.codeCue ?? " ");
  text = text.replace(UNCLOSED_CODE_FENCE_RE, "");
  text = text.replace(TABLE_BLOCK_RE, options.tableCue ?? " ");
  text = text.replace(MARKDOWN_LINK_RE, "$1");
  text = text.replace(RAW_URL_RE, "");
  text = text.replace(INLINE_CODE_RE, (_m, inner: string) => {
    const trimmed = inner.trim();
    if (!trimmed || trimmed.length > 48 || /[\\/{};<>]/.test(trimmed)) return "";
    return trimmed;
  });
  text = text
    .replace(MARKDOWN_RULE_RE, "。")
    .replace(MARKDOWN_HEADING_RE, "")
    .replace(MARKDOWN_QUOTE_RE, "")
    .replace(MARKDOWN_LIST_RE, "")
    .replace(EMPHASIS_RE, "")
    .replace(/[\p{Extended_Pictographic}\uFE0F]/gu, "")
    .replace(/\r?\n+/g, "。")
    .replace(/\s+/g, " ")
    .replace(/[。]{2,}/g, "。")
    .replace(/[，,]{2,}/g, "，")
    .replace(/^[，,。.;；:：\s]+/, "")
    .trim();

  return text;
}

const SOFT_BOUNDARY_RE = /[，,、：:\n]/;
const HARD_BOUNDARY_RE = /[。！？!?;；]/;

export function splitSpeechClauses(
  buffer: string,
  options: { readonly isFirst?: boolean; readonly clauseIndex?: number; readonly flush?: boolean } = {},
): { readonly clauses: readonly string[]; readonly remainder: string } {
  const clauses: string[] = [];
  let rest = buffer;
  let clauseIndex = options.clauseIndex ?? (options.isFirst ? 0 : 2);

  while (rest.length > 0) {
    const isFirst = clauseIndex === 0;
    const isSecond = clauseIndex === 1;
    const minLen = isFirst ? 2 : isSecond ? 6 : 14;
    const minSoftFirst = 4;
    const maxLen = isFirst ? 12 : isSecond ? 16 : 40;

    if (rest.length < minLen && !options.flush) break;

    let splitAt = -1;
    const scanLimit = Math.min(rest.length, maxLen);

    if (isFirst) {
      for (let i = minLen - 1; i < scanLimit; i++) {
        const ch = rest[i] ?? "";
        if (HARD_BOUNDARY_RE.test(ch) || (i + 1 >= minSoftFirst && SOFT_BOUNDARY_RE.test(ch))) {
          splitAt = i + 1;
          break;
        }
      }
      if (splitAt < 0 && rest.length >= maxLen + 2) {
        const spaceIdx = rest.lastIndexOf(" ", maxLen);
        splitAt = spaceIdx >= minSoftFirst ? spaceIdx + 1 : maxLen;
        while (splitAt < rest.length && (HARD_BOUNDARY_RE.test(rest[splitAt] ?? "") || SOFT_BOUNDARY_RE.test(rest[splitAt] ?? ""))) {
          splitAt += 1;
        }
      }
    } else if (isSecond) {
      for (let i = minLen - 1; i < scanLimit; i++) {
        const ch = rest[i] ?? "";
        if (HARD_BOUNDARY_RE.test(ch) || SOFT_BOUNDARY_RE.test(ch)) {
          splitAt = i + 1;
          break;
        }
      }
      if (splitAt < 0 && rest.length >= maxLen + 6) {
        const spaceIdx = rest.lastIndexOf(" ", maxLen);
        splitAt = spaceIdx >= minLen ? spaceIdx + 1 : maxLen;
        while (splitAt < rest.length && (HARD_BOUNDARY_RE.test(rest[splitAt] ?? "") || SOFT_BOUNDARY_RE.test(rest[splitAt] ?? ""))) {
          splitAt += 1;
        }
      }
    } else {
      for (let i = minLen - 1; i < scanLimit; i++) {
        if (HARD_BOUNDARY_RE.test(rest[i] ?? "")) {
          splitAt = i + 1;
          break;
        }
      }

      if (splitAt < 0 && (isSecond ? rest.length >= 14 : rest.length >= maxLen)) {
        for (let i = minLen - 1; i < scanLimit; i++) {
          if (SOFT_BOUNDARY_RE.test(rest[i] ?? "")) {
            splitAt = i + 1;
            break;
          }
        }
      }

      if (splitAt < 0 && rest.length >= maxLen + 10) {
        const spaceIdx = rest.lastIndexOf(" ", maxLen);
        splitAt = spaceIdx >= minLen ? spaceIdx + 1 : maxLen;
        while (splitAt < rest.length && (HARD_BOUNDARY_RE.test(rest[splitAt] ?? "") || SOFT_BOUNDARY_RE.test(rest[splitAt] ?? ""))) {
          splitAt += 1;
        }
      }
    }

    if (splitAt < 0) {
      if (options.flush) {
        const tail = rest.trim();
        if (tail) clauses.push(tail);
        rest = "";
      }
      break;
    }

    const piece = rest.slice(0, splitAt).trim();
    rest = rest.slice(splitAt).trimStart();
    if (piece) {
      clauses.push(piece);
      clauseIndex += 1;
    }
  }

  return { clauses, remainder: rest };
}

export function encodePcm16Wav(samples: Float32Array, sampleRate: number): Uint8Array {
  const dataSize = samples.length * 2;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  const writeStr = (offset: number, value: string) => {
    for (let i = 0; i < value.length; i++) view.setUint8(offset + i, value.charCodeAt(i));
  };

  writeStr(0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, "data");
  view.setUint32(40, dataSize, true);

  let offset = 44;
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i] ?? 0));
    view.setInt16(offset, clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff), true);
    offset += 2;
  }
  return new Uint8Array(buffer);
}

export function downsampleTo16k(input: Float32Array, inputSampleRate: number): Float32Array {
  if (inputSampleRate === 16000 || input.length === 0) return input;
  const ratio = inputSampleRate / 16000;
  const outLen = Math.max(1, Math.round(input.length / ratio));
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.min(input.length, Math.max(start + 1, Math.floor((i + 1) * ratio)));
    let sum = 0;
    for (let j = start; j < end; j++) {
      sum += input[j] ?? 0;
    }
    out[i] = sum / (end - start);
  }
  return out;
}
