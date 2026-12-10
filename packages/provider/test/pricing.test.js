import { describe, expect, it } from 'bun:test';
import {
  estimateUsageCost,
  formatUsd,
  isValidModelCostRates,
  normalizeModelIdForPricing,
  resolveModelPricing,
} from '../src/index.ts';

describe('@alpha/provider pricing & cost estimator', () => {
  it('normalizes provider prefixes, dots, gateway suffixes, and snapshot dates', () => {
    expect(normalizeModelIdForPricing('anthropic/claude-sonnet-4.5-20250929')).toBe('claude-sonnet-4-5');
    expect(normalizeModelIdForPricing('openrouter/anthropic/claude-opus-4-6:thinking')).toBe('claude-opus-4-6');
    expect(normalizeModelIdForPricing('codex/gpt-6.1-sol')).toBe('gpt-6-1-sol');
    expect(normalizeModelIdForPricing('openai/gpt-4.1-mini-2025-04-14')).toBe('gpt-4-1-mini');
    expect(normalizeModelIdForPricing('deepseek/deepseek-v3@latest')).toBe('deepseek-v3');
  });

  it('resolves built-in pricing with longest prefix boundary matching', () => {
    const mini = resolveModelPricing('gpt-4.1-mini');
    expect(mini).toMatchObject({ input: 0.4, output: 1.6, cacheRead: 0.1, source: 'builtin', matchedModel: 'gpt-4-1-mini' });

    const base = resolveModelPricing('gpt-4.1');
    expect(base).toMatchObject({ input: 2, output: 8, cacheRead: 0.5, source: 'builtin', matchedModel: 'gpt-4-1' });

    const opus46 = resolveModelPricing('anthropic/claude-opus-4-6');
    expect(opus46).toMatchObject({ input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25, source: 'builtin' });

    const sol = resolveModelPricing('codex/gpt-6.1-sol');
    expect(sol).toMatchObject({ input: 2.5, output: 15, cacheRead: 0.25, source: 'builtin' });

    expect(resolveModelPricing('unknown-local-model-v1')).toBeUndefined();
    expect(resolveModelPricing('   ')).toBeUndefined();
  });

  it('supports direct and mapped custom pricing overrides', () => {
    const direct = resolveModelPricing('my-custom-model', { input: 1.2, output: 4.8, cacheRead: 0.2 });
    expect(direct).toEqual({
      input: 1.2,
      output: 4.8,
      cacheRead: 0.2,
      cacheWrite: 1.2,
      source: 'custom',
      matchedModel: 'my-custom-model',
    });

    const mapped = resolveModelPricing('openai/my-proxy-model', {
      'my-proxy-model': { input: 0.5, output: 1.5 },
    });
    expect(mapped).toMatchObject({
      input: 0.5,
      output: 1.5,
      cacheRead: 0.5,
      cacheWrite: 0.5,
      source: 'custom',
    });
  });

  it('computes exact uncached input, cache read/write, output cost, and cache savings', () => {
    // Claude Sonnet 4.5: input $3/M, output $15/M, cacheRead $0.30/M, cacheWrite $3.75/M
    // Total inputTokens = 1_000_000 (inclusive of 600k cacheRead + 100k cacheWrite -> 300k uncached)
    const estimate = estimateUsageCost('claude-sonnet-4-5-20250929', {
      inputTokens: 1_000_000,
      outputTokens: 100_000,
      cacheReadTokens: 600_000,
      cacheWriteTokens: 100_000,
    });
    expect(estimate).toBeDefined();
    expect(estimate?.uncachedInputTokens).toBe(300_000);
    expect(estimate?.inputUsd).toBeCloseTo(0.9, 6);
    expect(estimate?.cacheReadUsd).toBeCloseTo(0.18, 6);
    expect(estimate?.cacheWriteUsd).toBeCloseTo(0.375, 6);
    expect(estimate?.outputUsd).toBeCloseTo(1.5, 6);
    expect(estimate?.totalUsd).toBeCloseTo(2.955, 6);
    // 600k tokens saved ($3.00 - $0.30) / 1M = $1.62
    expect(estimate?.cacheSavingsUsd).toBeCloseTo(1.62, 6);
  });

  it('guards against inconsistent cache counts exceeding total inputTokens and invalid rates', () => {
    const estimate = estimateUsageCost('gpt-4.1', {
      inputTokens: 100_000,
      outputTokens: 10_000,
      cacheReadTokens: 150_000,
    });
    expect(estimate?.uncachedInputTokens).toBe(0);
    expect(estimate?.cacheReadUsd).toBeCloseTo(0.05, 6);
    expect(estimate?.inputUsd).toBe(0);

    expect(isValidModelCostRates({ input: 1, output: 2 })).toBe(true);
    expect(isValidModelCostRates({ input: -1, output: 2 })).toBe(false);
    expect(isValidModelCostRates({ input: Number.NaN, output: 2 })).toBe(false);
    expect(isValidModelCostRates(null)).toBe(false);
  });

  it('formats USD values cleanly across magnitudes', () => {
    expect(formatUsd(0)).toBe('$0.00');
    expect(formatUsd(-1)).toBe('$0.00');
    expect(formatUsd(0.00004)).toBe('<$0.0001');
    expect(formatUsd(0.0042)).toBe('$0.0042');
    expect(formatUsd(0.045)).toBe('$0.045');
    expect(formatUsd(0.256)).toBe('$0.26');
    expect(formatUsd(12.345)).toBe('$12.35');
  });
});
