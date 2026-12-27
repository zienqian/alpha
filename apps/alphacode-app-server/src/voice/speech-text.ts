/**
 * Markdown-to-speech sanitizer and adaptive clause chunker for low-latency TTS.
 */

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

export function sanitizeForSpeech(input: string): string {
  if (!input) return "";

  let text = input;
  // Collapse fenced code blocks into a brief natural spoken cue.
  text = text.replace(CODE_FENCE_RE, "，代码已经发在聊天里了。");
  text = text.replace(UNCLOSED_CODE_FENCE_RE, "");

  // Collapse Markdown tables.
  text = text.replace(TABLE_BLOCK_RE, "，具体表格发在聊天里了。");

  // Keep link labels, drop raw URLs.
  text = text.replace(MARKDOWN_LINK_RE, "$1");
  text = text.replace(RAW_URL_RE, "");

  // Strip inline code ticks while keeping short readable tokens.
  text = text.replace(INLINE_CODE_RE, (_m, inner: string) => {
    const trimmed = inner.trim();
    if (!trimmed) return "";
    if (trimmed.length > 48 || /[\\/{};<>]/.test(trimmed)) return "";
    return trimmed;
  });

  // Strip structural Markdown markers.
  text = text
    .replace(MARKDOWN_RULE_RE, "。")
    .replace(MARKDOWN_HEADING_RE, "")
    .replace(MARKDOWN_QUOTE_RE, "")
    .replace(MARKDOWN_LIST_RE, "")
    .replace(EMPHASIS_RE, "");

  // Remove stray emojis and pictographs that confuse ONNX phonemizers.
  text = text.replace(/[\p{Extended_Pictographic}\uFE0F]/gu, "");

  // Collapse repeated whitespace and punctuation.
  text = text
    .replace(/\r?\n+/g, "。")
    .replace(/\s+/g, " ")
    .replace(/[。]{2,}/g, "。")
    .replace(/[，,]{2,}/g, "，")
    .replace(/^[，,。.;；:：\s]+/, "")
    .trim();

  return text;
}

const CJK_CHAR_RE = /[\u3400-\u9fff]/;

/**
 * Normalize text for on-device ONNX phonemizers (Kokoro / Matcha):
 * - Replaces "Alfi" inside Chinese utterances with "阿尔菲" so it is not skipped as OOV.
 * - Converts `℃` to "度" / "degrees".
 * - Splits camelCase identifiers (`GitHub` -> `Git Hub`, `iPhone` -> `i Phone`) and
 *   spells out short uppercase acronyms (`API` -> `A P I`, `MLX` -> `M L X`) so
 *   lexicon-based engines never silently drop technical terms.
 */
export function normalizeOnnxSpeechText(input: string): string {
  if (!input) return "";
  const hasCjk = CJK_CHAR_RE.test(input);
  let text = input;
  if (hasCjk) {
    text = text.replace(/\bAlfi\b/gi, "阿尔菲");
    text = text.replace(/℃/g, "度");
  } else {
    text = text.replace(/\s*℃/g, " degrees");
  }
  text = text
    .replace(/(?<=[a-z])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/g, " ")
    .replace(/(?<![A-Za-z])[A-Z]{2,4}(?![A-Za-z])/g, match => match.split("").join(" "));
  return text;
}

const SOFT_BOUNDARY_RE = /[，,、：:\n]/;
const HARD_BOUNDARY_RE = /[。！？!?;；]/;

export interface ClauseSplitResult {
  readonly clauses: readonly string[];
  readonly remainder: string;
}

/**
 * Splits spoken text into TTS-ready clauses with progressive size ramping:
 * - Clause 0 (first): hard boundary >= 2 chars, soft punctuation >= 4 chars, max 12 chars
 *   for sub-500ms Time-To-First-Audio on Kokoro FP32 (~55ms on Matcha).
 * - Clause 1 (second): 10-22 chars so synthesis finishes well inside Clause 0's playback window.
 * - Clause 2+ (subsequent): 14-44 chars on sentence boundaries for natural prosody.
 */
export function splitSpeechClauses(
  buffer: string,
  options: { readonly isFirst?: boolean; readonly clauseIndex?: number; readonly flush?: boolean } = {},
): ClauseSplitResult {
  const clauses: string[] = [];
  let rest = buffer;
  let clauseIndex = options.clauseIndex ?? (options.isFirst ? 0 : 2);

  while (rest.length > 0) {
    const isFirst = clauseIndex === 0;
    const isSecond = clauseIndex === 1;
    const minLen = isFirst ? 2 : isSecond ? 6 : 14;
    const minSoftFirst = 4;
    const maxLen = isFirst ? 12 : isSecond ? 16 : 40;

    if (rest.length < minLen && !options.flush) {
      break;
    }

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
      // Keep Clause 1 compact (6-16 chars on either hard or soft punctuation) so it always
      // finishes synthesizing within Clause 0's playback window (zero inter-clause gap).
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
      // Prefer a hard sentence boundary first once minimum length is reached.
      for (let i = minLen - 1; i < scanLimit; i++) {
        const ch = rest[i] ?? "";
        if (HARD_BOUNDARY_RE.test(ch)) {
          splitAt = i + 1;
          break;
        }
      }

      // Allow soft punctuation boundaries once clause reaches comfortable length.
      if (splitAt < 0 && (isSecond ? rest.length >= 14 : rest.length >= maxLen)) {
        for (let i = minLen - 1; i < scanLimit; i++) {
          const ch = rest[i] ?? "";
          if (SOFT_BOUNDARY_RE.test(ch)) {
            splitAt = i + 1;
            break;
          }
        }
      }

      // Hard cap fallback so very long unpunctuated streams still speak smoothly.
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
        const finalClause = rest.trim();
        if (finalClause) clauses.push(finalClause);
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
