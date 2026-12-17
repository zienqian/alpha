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

const SOFT_BOUNDARY_RE = /[，,、：:\n]/;
const HARD_BOUNDARY_RE = /[。！？!?;；]/;

export interface ClauseSplitResult {
  readonly clauses: readonly string[];
  readonly remainder: string;
}

/**
 * Splits spoken text into TTS-ready clauses.
 * - First clause splits aggressively (>= 2 chars on earliest punctuation) for minimum TTFA.
 * - Subsequent clauses batch 14-48 chars on hard sentence boundaries for natural prosody.
 */
export function splitSpeechClauses(
  buffer: string,
  options: { readonly isFirst?: boolean; readonly flush?: boolean } = {},
): ClauseSplitResult {
  const clauses: string[] = [];
  let rest = buffer;
  let isFirst = Boolean(options.isFirst);

  while (rest.length > 0) {
    const minLen = isFirst ? 2 : 14;
    const maxLen = isFirst ? 14 : 48;

    if (rest.length < minLen && !options.flush) {
      break;
    }

    let splitAt = -1;
    const scanLimit = Math.min(rest.length, maxLen);

    if (isFirst) {
      for (let i = minLen - 1; i < scanLimit; i++) {
        const ch = rest[i] ?? "";
        if (HARD_BOUNDARY_RE.test(ch) || SOFT_BOUNDARY_RE.test(ch)) {
          splitAt = i + 1;
          break;
        }
      }
      if (splitAt < 0 && rest.length >= maxLen + 2) {
        const spaceIdx = rest.lastIndexOf(" ", maxLen);
        splitAt = spaceIdx >= minLen ? spaceIdx + 1 : maxLen;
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

      // For long sentences, allow soft punctuation boundaries.
      if (splitAt < 0 && rest.length >= maxLen) {
        for (let i = minLen - 1; i < scanLimit; i++) {
          const ch = rest[i] ?? "";
          if (SOFT_BOUNDARY_RE.test(ch)) {
            splitAt = i + 1;
            break;
          }
        }
      }

      // Hard cap fallback so very long unpunctuated streams still speak smoothly.
      if (splitAt < 0 && rest.length >= maxLen + 12) {
        const spaceIdx = rest.lastIndexOf(" ", maxLen);
        splitAt = spaceIdx >= minLen ? spaceIdx + 1 : maxLen;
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
      isFirst = false;
    }
  }

  return { clauses, remainder: rest };
}
