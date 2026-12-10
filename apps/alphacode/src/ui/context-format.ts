import type { ContextUsage } from "@alpha/alphacode-app-server/contracts";

export function formatTokens(value: number): string {
  if (value >= 1_000_000) return `${Number((value / 1_000_000).toFixed(2))}M`;
  if (value >= 1_000) return `${Number((value / 1_000).toFixed(1))}K`;
  return String(value);
}

export function formatUsd(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return "$0.00";
  if (usd < 0.0001) return "<$0.0001";
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  if (usd < 0.1) return `$${usd.toFixed(3)}`;
  return `$${usd.toFixed(2)}`;
}

export interface ContextMetrics {
  readonly usedTokens: number;
  readonly limitTokens: number;
  readonly usedPercent: number;
  readonly leftPercent: number;
  readonly level: "normal" | "warning" | "critical";
}

export function computeContextMetrics(usage?: ContextUsage): ContextMetrics | undefined {
  const limitTokens = usage?.contextWindow;
  if (!limitTokens || limitTokens <= 0) return undefined;
  const usedTokens = usage?.tokens?.total ?? 0;
  const ratio = Math.max(0, usedTokens / limitTokens);
  const usedPercent = Math.min(100, Math.round(ratio * 100));
  const leftPercent = Math.max(0, 100 - usedPercent);
  const level = ratio >= 0.9 ? "critical" : ratio >= 0.75 ? "warning" : "normal";
  return { usedTokens, limitTokens, usedPercent, leftPercent, level };
}

export function renderContextBar(usedPercent: number, width = 16): string {
  const filled = Math.max(0, Math.min(width, Math.round((usedPercent / 100) * width)));
  return `${"█".repeat(filled)}${"░".repeat(width - filled)}`;
}
