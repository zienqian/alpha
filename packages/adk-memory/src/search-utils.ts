/** Shared query tokenization, temporal recency decay, coverage scoring, and snippet extraction. */
import {
  memorySearchKinds,
  memoryTypes,
  type MemorySearchKind,
  type MemorySearchOptions,
  type MemoryType,
} from "./contracts";
import { tokenizeCjkBigrams, tokenizeLexical } from "./frontmatter";
import { sanitizeMemoryText } from "./sanitizer";

export const defaultSearchLimit = 8;
export const defaultRecencyHalfLifeDays = 45;
export const defaultSnippetChars = 240;

const msPerDay = 86_400_000;

export interface NormalizedMemorySearchOptions {
  readonly limit: number;
  readonly types?: readonly MemoryType[];
  readonly kinds: readonly MemorySearchKind[];
  readonly recencyHalfLifeDays: number;
  readonly nowMs: number;
}

export interface MemoryQueryTerms {
  readonly phrase: string;
  readonly rawTerms: readonly string[];
  readonly lexTerms: readonly string[];
  readonly cjkBigrams: readonly string[];
}

export function normalizeMemorySearchOptions(
  limitOrOptions?: number | MemorySearchOptions,
): NormalizedMemorySearchOptions {
  if (typeof limitOrOptions === "number" || limitOrOptions === undefined) {
    const limit = typeof limitOrOptions === "number" && Number.isFinite(limitOrOptions)
      ? Math.min(50, Math.max(1, Math.floor(limitOrOptions)))
      : defaultSearchLimit;
    return {
      limit,
      kinds: memorySearchKinds,
      recencyHalfLifeDays: defaultRecencyHalfLifeDays,
      nowMs: Date.now(),
    };
  }

  const limit = typeof limitOrOptions.limit === "number" && Number.isFinite(limitOrOptions.limit)
    ? Math.min(50, Math.max(1, Math.floor(limitOrOptions.limit)))
    : defaultSearchLimit;

  const validTypes = limitOrOptions.types?.length
    ? [...new Set(limitOrOptions.types.filter(t => memoryTypes.includes(t)))]
    : undefined;

  const validKinds = limitOrOptions.kinds?.length
    ? [...new Set(limitOrOptions.kinds.filter(k => memorySearchKinds.includes(k)))]
    : [...memorySearchKinds];

  const recencyHalfLifeDays = typeof limitOrOptions.recencyHalfLifeDays === "number"
    && Number.isFinite(limitOrOptions.recencyHalfLifeDays)
    ? limitOrOptions.recencyHalfLifeDays
    : defaultRecencyHalfLifeDays;

  const nowMs = typeof limitOrOptions.nowMs === "number" && Number.isFinite(limitOrOptions.nowMs)
    ? limitOrOptions.nowMs
    : Date.now();

  return {
    limit,
    ...(validTypes?.length ? { types: validTypes } : {}),
    kinds: validKinds.length ? validKinds : [...memorySearchKinds],
    recencyHalfLifeDays,
    nowMs,
  };
}

export function tokenizeQueryTerms(rawQuery: string): MemoryQueryTerms {
  const phrase = rawQuery.trim().toLowerCase();
  const rawTerms = [...new Set(phrase.split(/\s+/).filter(Boolean))];
  const lexTerms = [...new Set(
    tokenizeLexical(rawQuery)
      .toLowerCase()
      .split(/\s+/)
      .map(token => token.replace(/[^a-z0-9]/g, ""))
      .filter(token => token.length >= 2),
  )];
  const cjkBigrams = [...new Set(
    tokenizeCjkBigrams(rawQuery)
      .split(/\s+/)
      .filter(Boolean),
  )];
  return { phrase, rawTerms, lexTerms, cjkBigrams };
}

/**
 * Bounded exponential recency multiplier in [0.5, 1.0].
 * - Fresh entries (age = 0) score 1.0
 * - Entries at one half-life score 0.75
 * - Very old entries floor asymptotically at 0.5 so unique durable facts remain retrievable
 *   while newer decisions cleanly outrank stale conflicting entries.
 */
export function computeRecencyMultiplier(
  updatedAt: string | undefined,
  nowMs: number,
  halfLifeDays = defaultRecencyHalfLifeDays,
): number {
  if (!updatedAt || halfLifeDays <= 0) return 1;
  const parsedMs = Date.parse(updatedAt);
  if (!Number.isFinite(parsedMs)) return 1;
  const ageDays = Math.max(0, (nowMs - parsedMs) / msPerDay);
  return 0.5 + 0.5 * Math.exp((-Math.LN2 * ageDays) / halfLifeDays);
}

/**
 * Rewards documents covering multiple distinct query terms and/or matching the full phrase.
 */
export function computeTermCoverageBonus(haystackLower: string, queryTerms: MemoryQueryTerms): number {
  if (!haystackLower || !queryTerms.phrase) return 0;
  let bonus = 0;
  if (queryTerms.phrase.length >= 2 && haystackLower.includes(queryTerms.phrase)) {
    bonus += 0.35;
  }
  const units = queryTerms.lexTerms.length || queryTerms.cjkBigrams.length
    ? [...queryTerms.lexTerms, ...queryTerms.cjkBigrams]
    : queryTerms.rawTerms;
  if (units.length > 1) {
    let matched = 0;
    for (const unit of units) {
      if (haystackLower.includes(unit)) matched++;
    }
    bonus += (matched / units.length) * 0.6;
  }
  return bonus;
}

/**
 * Extract a concise contextual snippet around the best matching term in `body`,
 * falling back to `description` when the match is only in title/description.
 */
export function extractMatchSnippet(
  body: string,
  description: string,
  query: string,
  maxChars = defaultSnippetChars,
): string {
  const flatBody = body.replace(/\s+/g, " ").trim();
  const flatDesc = description.replace(/\s+/g, " ").trim();
  if (!flatBody) {
    return clipCleanSnippet(flatDesc, maxChars);
  }

  const terms = tokenizeQueryTerms(query);
  const bodyLower = flatBody.toLowerCase();

  let matchIndex = -1;
  if (terms.phrase.length >= 2) {
    matchIndex = bodyLower.indexOf(terms.phrase);
  }
  if (matchIndex < 0) {
    const candidates = [...terms.cjkBigrams, ...terms.lexTerms, ...terms.rawTerms]
      .filter(Boolean)
      .sort((a, b) => b.length - a.length);
    for (const candidate of candidates) {
      const idx = bodyLower.indexOf(candidate);
      if (idx >= 0) {
        matchIndex = idx;
        break;
      }
    }
  }

  if (matchIndex < 0) {
    return clipCleanSnippet(flatDesc || flatBody, maxChars);
  }

  const lead = Math.min(72, Math.floor(maxChars * 0.3));
  let start = Math.max(0, matchIndex - lead);
  if (start > 0) {
    const nextSpace = flatBody.indexOf(" ", start);
    if (nextSpace > start && nextSpace - start <= 16 && nextSpace < matchIndex) {
      start = nextSpace + 1;
    }
  }
  const end = Math.min(flatBody.length, start + Math.max(40, maxChars - 2));
  const rawWindow = `${start > 0 ? "…" : ""}${flatBody.slice(start, end).trim()}${end < flatBody.length ? "…" : ""}`;
  return clipCleanSnippet(rawWindow, maxChars);
}

function clipCleanSnippet(text: string, maxChars: number): string {
  const clean = sanitizeMemoryText(text).text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}
