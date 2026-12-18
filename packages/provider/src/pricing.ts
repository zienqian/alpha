export interface ModelCostRates {
  /** USD per 1,000,000 uncached input tokens. */
  readonly input: number;
  /** USD per 1,000,000 output tokens. */
  readonly output: number;
  /** USD per 1,000,000 prompt-cache read tokens. Defaults to input rate when omitted. */
  readonly cacheRead?: number;
  /** USD per 1,000,000 prompt-cache write/creation tokens. Defaults to input rate when omitted. */
  readonly cacheWrite?: number;
}

export type PricingSource = 'builtin' | 'custom';

export interface ResolvedModelPricing {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly source: PricingSource;
  readonly matchedModel: string;
}

export interface UsageForCost {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
}

export interface UsageCostEstimate {
  readonly totalUsd: number;
  readonly inputUsd: number;
  readonly outputUsd: number;
  readonly cacheReadUsd: number;
  readonly cacheWriteUsd: number;
  readonly cacheSavingsUsd: number;
  readonly uncachedInputTokens: number;
  readonly pricing: ResolvedModelPricing;
}

interface CatalogEntry {
  readonly prefix: string;
  readonly rates: Required<ModelCostRates>;
}

const KNOWN_PROVIDER_PREFIXES = [
  'openrouter/',
  'anthropic/',
  'claude/',
  'openai/',
  'codex/',
  'antigravity/',
  'google/',
  'gemini/',
  'deepseek/',
  'azure/',
  'bedrock/',
  'vertex/',
  'xai/',
  'x-ai/',
  'qwen/',
  'moonshot/',
  'zhipu/',
  'magpie/',
  'copilot/',
  'github-copilot/',
  'cursor/',
] as const;

// Published list prices (USD per 1M tokens). Ordered longest/most-specific prefix first within families.
const BUILTIN_PRICING_CATALOG: readonly CatalogEntry[] = [
  // Anthropic Claude
  { prefix: 'claude-opus-4-6', rates: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 } },
  { prefix: 'claude-opus-4-5', rates: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 } },
  { prefix: 'claude-opus-4-1', rates: { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 } },
  { prefix: 'claude-opus-4', rates: { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 } },
  { prefix: 'claude-4-opus', rates: { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 } },
  { prefix: 'claude-sonnet-4-6', rates: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } },
  { prefix: 'claude-sonnet-4-5', rates: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } },
  { prefix: 'claude-sonnet-4', rates: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } },
  { prefix: 'claude-4-sonnet', rates: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } },
  { prefix: 'claude-3-7-sonnet', rates: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } },
  { prefix: 'claude-3-5-sonnet', rates: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } },
  { prefix: 'claude-haiku-4-5', rates: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 } },
  { prefix: 'claude-3-5-haiku', rates: { input: 0.8, output: 4, cacheRead: 0.08, cacheWrite: 1 } },

  // OpenAI GPT & reasoning models
  { prefix: 'gpt-6-1-sol', rates: { input: 2.5, output: 15, cacheRead: 0.25, cacheWrite: 2.5 } },
  { prefix: 'gpt-5-4', rates: { input: 1.75, output: 14, cacheRead: 0.175, cacheWrite: 1.75 } },
  { prefix: 'gpt-5-3', rates: { input: 1.75, output: 14, cacheRead: 0.175, cacheWrite: 1.75 } },
  { prefix: 'gpt-5-2', rates: { input: 1.75, output: 14, cacheRead: 0.175, cacheWrite: 1.75 } },
  { prefix: 'gpt-5-pro', rates: { input: 15, output: 120, cacheRead: 1.5, cacheWrite: 15 } },
  { prefix: 'gpt-5-mini', rates: { input: 0.25, output: 2, cacheRead: 0.025, cacheWrite: 0.25 } },
  { prefix: 'gpt-5-nano', rates: { input: 0.05, output: 0.4, cacheRead: 0.005, cacheWrite: 0.05 } },
  { prefix: 'gpt-5-1', rates: { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 1.25 } },
  { prefix: 'gpt-5', rates: { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 1.25 } },
  { prefix: 'gpt-4-1-nano', rates: { input: 0.1, output: 0.4, cacheRead: 0.025, cacheWrite: 0.1 } },
  { prefix: 'gpt-4-1-mini', rates: { input: 0.4, output: 1.6, cacheRead: 0.1, cacheWrite: 0.4 } },
  { prefix: 'gpt-4-1', rates: { input: 2, output: 8, cacheRead: 0.5, cacheWrite: 2 } },
  { prefix: 'gpt-4o-mini', rates: { input: 0.15, output: 0.6, cacheRead: 0.075, cacheWrite: 0.15 } },
  { prefix: 'gpt-4o', rates: { input: 2.5, output: 10, cacheRead: 1.25, cacheWrite: 2.5 } },
  { prefix: 'o4-mini', rates: { input: 1.1, output: 4.4, cacheRead: 0.275, cacheWrite: 1.1 } },
  { prefix: 'o3-mini', rates: { input: 1.1, output: 4.4, cacheRead: 0.55, cacheWrite: 1.1 } },
  { prefix: 'o3', rates: { input: 2, output: 8, cacheRead: 0.5, cacheWrite: 2 } },

  // Google Gemini
  { prefix: 'gemini-3-1-pro', rates: { input: 2, output: 12, cacheRead: 0.2, cacheWrite: 2 } },
  { prefix: 'gemini-3-pro', rates: { input: 2, output: 12, cacheRead: 0.2, cacheWrite: 2 } },
  { prefix: 'gemini-3-flash', rates: { input: 0.3, output: 2.5, cacheRead: 0.03, cacheWrite: 0.3 } },
  { prefix: 'gemini-2-5-flash-lite', rates: { input: 0.1, output: 0.4, cacheRead: 0.01, cacheWrite: 0.1 } },
  { prefix: 'gemini-2-5-flash', rates: { input: 0.3, output: 2.5, cacheRead: 0.03, cacheWrite: 0.3 } },
  { prefix: 'gemini-2-5-pro', rates: { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 1.25 } },

  // DeepSeek, Qwen, Kimi, GLM
  { prefix: 'deepseek-reasoner', rates: { input: 0.55, output: 2.19, cacheRead: 0.14, cacheWrite: 0.55 } },
  { prefix: 'deepseek-r1', rates: { input: 0.55, output: 2.19, cacheRead: 0.14, cacheWrite: 0.55 } },
  { prefix: 'deepseek-chat', rates: { input: 0.27, output: 1.1, cacheRead: 0.07, cacheWrite: 0.27 } },
  { prefix: 'deepseek-v3', rates: { input: 0.27, output: 1.1, cacheRead: 0.07, cacheWrite: 0.27 } },
  { prefix: 'qwen3-coder', rates: { input: 0.3, output: 1.2, cacheRead: 0.06, cacheWrite: 0.3 } },
  { prefix: 'kimi-k2', rates: { input: 0.6, output: 2.5, cacheRead: 0.15, cacheWrite: 0.6 } },
  { prefix: 'glm-4-7', rates: { input: 0.6, output: 2.2, cacheRead: 0.11, cacheWrite: 0.6 } },
  { prefix: 'glm-4-6', rates: { input: 0.6, output: 2.2, cacheRead: 0.11, cacheWrite: 0.6 } },
  { prefix: 'glm-4-5', rates: { input: 0.6, output: 2.2, cacheRead: 0.11, cacheWrite: 0.6 } },
];

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

export function isValidModelCostRates(value: unknown): value is ModelCostRates {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  if (!isNonNegativeFinite(candidate.input) || !isNonNegativeFinite(candidate.output)) return false;
  if (candidate.cacheRead !== undefined && !isNonNegativeFinite(candidate.cacheRead)) return false;
  if (candidate.cacheWrite !== undefined && !isNonNegativeFinite(candidate.cacheWrite)) return false;
  return true;
}

export function normalizeModelIdForPricing(modelId: string): string {
  let value = modelId.trim().toLowerCase();
  if (!value) return '';
  let stripped = true;
  while (stripped) {
    stripped = false;
    for (const prefix of KNOWN_PROVIDER_PREFIXES) {
      if (value.startsWith(prefix)) {
        value = value.slice(prefix.length);
        stripped = true;
        break;
      }
    }
  }
  // Drop gateway suffixes such as ":free", ":thinking", or "@20250514"
  value = value.replace(/[:@][^\s]*$/, '');
  // Normalize dots and underscores to hyphens so "claude-sonnet-4.5" and "claude-sonnet-4-5" match uniformly
  value = value.replace(/[._]/g, '-');
  // Strip trailing dated snapshots (-20250514, -2025-04-14, -latest)
  value = value.replace(/-(?:20\d{6}|20\d{2}-\d{2}-\d{2}|latest)$/, '');
  return value;
}

function finalizeRates(rates: ModelCostRates, source: PricingSource, matchedModel: string): ResolvedModelPricing {
  return {
    input: rates.input,
    output: rates.output,
    cacheRead: rates.cacheRead ?? rates.input,
    cacheWrite: rates.cacheWrite ?? rates.input,
    source,
    matchedModel,
  };
}

function matchesPrefixBoundary(normalized: string, prefix: string): boolean {
  return normalized === prefix || normalized.startsWith(`${prefix}-`);
}

export function resolveModelPricing(
  modelId: string,
  customPricing?: ModelCostRates | Readonly<Record<string, ModelCostRates>>,
): ResolvedModelPricing | undefined {
  const trimmed = modelId.trim();
  if (!trimmed) return undefined;

  if (customPricing) {
    if (isValidModelCostRates(customPricing)) {
      return finalizeRates(customPricing, 'custom', trimmed);
    }
    const map = customPricing as Readonly<Record<string, ModelCostRates>>;
    const exact = map[trimmed];
    if (isValidModelCostRates(exact)) {
      return finalizeRates(exact, 'custom', trimmed);
    }
    const normalizedTarget = normalizeModelIdForPricing(trimmed);
    for (const [key, rates] of Object.entries(map)) {
      if (!isValidModelCostRates(rates)) continue;
      if (normalizeModelIdForPricing(key) === normalizedTarget) {
        return finalizeRates(rates, 'custom', key);
      }
    }
  }

  const normalized = normalizeModelIdForPricing(trimmed);
  if (!normalized) return undefined;

  let best: CatalogEntry | undefined;
  for (const entry of BUILTIN_PRICING_CATALOG) {
    if (!matchesPrefixBoundary(normalized, entry.prefix)) continue;
    if (!best || entry.prefix.length > best.prefix.length) {
      best = entry;
    }
  }
  return best ? finalizeRates(best.rates, 'builtin', best.prefix) : undefined;
}

function safeTokenCount(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * Estimates USD cost for normalized provider usage where `inputTokens` includes
 * `cacheReadTokens` and `cacheWriteTokens` (the unified contract across all @alpha/provider protocols).
 */
export function estimateUsageCost(
  modelId: string,
  usage: UsageForCost,
  customPricing?: ModelCostRates | Readonly<Record<string, ModelCostRates>>,
): UsageCostEstimate | undefined {
  const pricing = resolveModelPricing(modelId, customPricing);
  if (!pricing) return undefined;

  const inputTokens = safeTokenCount(usage.inputTokens);
  const outputTokens = safeTokenCount(usage.outputTokens);
  const rawCacheRead = safeTokenCount(usage.cacheReadTokens);
  const rawCacheWrite = safeTokenCount(usage.cacheWriteTokens);

  // Guard against providers reporting inconsistent totals where cache counts exceed inputTokens.
  const cacheReadTokens = inputTokens > 0 ? Math.min(rawCacheRead, inputTokens) : rawCacheRead;
  const remainingAfterRead = Math.max(0, inputTokens - cacheReadTokens);
  const cacheWriteTokens = inputTokens > 0 ? Math.min(rawCacheWrite, remainingAfterRead) : rawCacheWrite;
  const uncachedInputTokens = Math.max(0, inputTokens - cacheReadTokens - cacheWriteTokens);

  const perMillion = 1_000_000;
  const inputUsd = (uncachedInputTokens / perMillion) * pricing.input;
  const outputUsd = (outputTokens / perMillion) * pricing.output;
  const cacheReadUsd = (cacheReadTokens / perMillion) * pricing.cacheRead;
  const cacheWriteUsd = (cacheWriteTokens / perMillion) * pricing.cacheWrite;
  const totalUsd = inputUsd + outputUsd + cacheReadUsd + cacheWriteUsd;
  const cacheSavingsUsd = Math.max(0, (cacheReadTokens / perMillion) * (pricing.input - pricing.cacheRead));

  return {
    totalUsd,
    inputUsd,
    outputUsd,
    cacheReadUsd,
    cacheWriteUsd,
    cacheSavingsUsd,
    uncachedInputTokens,
    pricing,
  };
}

export function formatUsd(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return '$0.00';
  if (usd < 0.0001) return '<$0.0001';
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  if (usd < 0.1) return `$${usd.toFixed(3)}`;
  return `$${usd.toFixed(2)}`;
}
