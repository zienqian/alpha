import { SessionApiError } from "@/features/sessions/api";

export type UsageRange = "24h" | "7d" | "30d" | "90d";

export const USAGE_SCOPE_PERSONAL = "__personal__";
export const USAGE_SCOPE_TEAM = "__team__";
export const USAGE_SCOPE_SYSTEM = "__system__";

export interface UsageDimensionOption {
  readonly id: string;
  readonly name: string;
}

export interface UsageTotals {
  readonly sessions: number;
  readonly calls: number;
  readonly totalTokens: number;
  readonly inputTokens: number;
  readonly uncachedInputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly outputTokens: number;
  readonly totalUsd: number;
  readonly inputUsd: number;
  readonly cacheReadUsd: number;
  readonly cacheWriteUsd: number;
  readonly outputUsd: number;
  readonly cacheSavingsUsd: number;
  readonly unpricedTokens: number;
  readonly unpricedCalls: number;
}

export interface UsageProviderBreakdown {
  readonly id: string;
  readonly name: string;
  readonly sessions: number;
  readonly calls: number;
  readonly totalTokens: number;
  readonly inputTokens: number;
  readonly uncachedInputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly outputTokens: number;
  readonly totalUsd: number;
  readonly cacheSavingsUsd: number;
  readonly shareOfCost: number;
  readonly shareOfTokens: number;
}

export interface UsageTimeBucketProviderValue {
  readonly usd: number;
  readonly tokens: number;
}

export interface UsageTimeBucket {
  readonly key: string;
  readonly startMs: number;
  readonly totalUsd: number;
  readonly totalTokens: number;
  readonly inputTokens: number;
  readonly uncachedInputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly outputTokens: number;
  readonly cacheSavingsUsd: number;
  readonly sessions: number;
  readonly calls: number;
  readonly byProvider: Readonly<Record<string, UsageTimeBucketProviderValue>>;
}

export interface UsageModelBreakdown {
  readonly modelId: string;
  readonly rawModelId: string;
  readonly providerId: string;
  readonly providerName: string;
  readonly sessions: number;
  readonly calls: number;
  readonly totalTokens: number;
  readonly inputTokens: number;
  readonly uncachedInputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly outputTokens: number;
  readonly totalUsd: number;
  readonly cacheSavingsUsd: number;
  readonly shareOfCost: number;
  readonly shareOfTokens: number;
  readonly pricingSource: "builtin" | "custom" | null;
}

export interface UsageDayBreakdown {
  readonly key: string;
  readonly startMs: number;
  readonly sessions: number;
  readonly calls: number;
  readonly totalTokens: number;
  readonly inputTokens: number;
  readonly uncachedInputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly outputTokens: number;
  readonly totalUsd: number;
  readonly cacheSavingsUsd: number;
  readonly shareOfCost: number;
  readonly shareOfTokens: number;
}

export interface UsageSummaryResponse {
  readonly range: UsageRange;
  readonly bucketKind: "hour" | "day";
  readonly fromMs: number;
  readonly toMs: number;
  readonly generatedAt: string;
  readonly filters: {
    readonly projectId?: string;
    readonly providerId?: string;
  };
  readonly availableProjects: readonly UsageDimensionOption[];
  readonly availableProviders: readonly UsageDimensionOption[];
  readonly totals: UsageTotals;
  readonly providers: readonly UsageProviderBreakdown[];
  readonly series: readonly UsageTimeBucket[];
  readonly models: readonly UsageModelBreakdown[];
  readonly days: readonly UsageDayBreakdown[];
}

export interface UsageQueryParams {
  readonly range: UsageRange;
  readonly projectId?: string;
  readonly providerId?: string;
  readonly refresh?: boolean;
}

export function usageSummaryQueryKey(params: Omit<UsageQueryParams, "refresh">) {
  return ["usage", "summary", params.range, params.projectId ?? "", params.providerId ?? ""] as const;
}

export async function getUsageSummary(
  params: UsageQueryParams,
  signal: AbortSignal,
): Promise<UsageSummaryResponse> {
  const search = new URLSearchParams();
  search.set("range", params.range);
  search.set("tzOffsetMinutes", String(new Date().getTimezoneOffset()));
  if (params.projectId) search.set("projectId", params.projectId);
  if (params.providerId) search.set("providerId", params.providerId);
  if (params.refresh) search.set("refresh", "1");

  const response = await fetch(`/api/usage?${search.toString()}`, {
    method: "GET",
    signal,
    credentials: "omit",
    redirect: "error",
    cache: "no-store",
    headers: { Accept: "application/json" },
  });
  if (!response.ok) {
    const errorBody = await response.json().catch(() => ({})) as { code?: string };
    throw new SessionApiError(response.status, errorBody.code ?? `HTTP_${response.status}`);
  }
  if (!response.headers.get("content-type")?.includes("application/json")) {
    throw new SessionApiError(response.status, "API_UNAVAILABLE");
  }
  return await response.json() as UsageSummaryResponse;
}

export function formatCompactTokens(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "0";
  if (value >= 1_000_000_000) return `${Number((value / 1_000_000_000).toFixed(2))}B`;
  if (value >= 1_000_000) return `${Number((value / 1_000_000).toFixed(value >= 100_000_000 ? 0 : value >= 10_000_000 ? 1 : 2))}M`;
  if (value >= 1_000) return `${Number((value / 1_000).toFixed(value >= 100_000 ? 0 : 1))}K`;
  return String(Math.round(value));
}

export function formatUsageUsd(value: number, language: string): string {
  const safe = Number.isFinite(value) && value > 0 ? value : 0;
  const isZh = language.toLowerCase().startsWith("zh");
  const prefix = isZh ? "US$" : "$";
  if (safe > 0 && safe < 0.01) {
    return `${prefix}${safe.toFixed(safe < 0.001 ? 4 : 3)}`;
  }
  const formatted = new Intl.NumberFormat(isZh ? "zh-CN" : "en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(safe);
  return `${prefix}${formatted}`;
}

export function formatSharePercent(share: number): string {
  if (!Number.isFinite(share) || share <= 0) return "0%";
  const pct = share * 100;
  if (pct < 0.1) return "<0.1%";
  return `${pct.toFixed(1)}%`;
}

export function formatBucketShortDate(startMs: number, bucketKind: "hour" | "day", language: string): string {
  if (!Number.isFinite(startMs)) return "--";
  const date = new Date(startMs);
  if (Number.isNaN(date.getTime())) return "--";
  try {
    if (bucketKind === "hour") {
      return new Intl.DateTimeFormat(language, { hour: "2-digit", minute: "2-digit", hour12: false }).format(date);
    }
    return new Intl.DateTimeFormat(language, { month: "short", day: "numeric" }).format(date);
  } catch {
    return "--";
  }
}

export function formatBucketTableDate(startMs: number, bucketKind: "hour" | "day", language: string): string {
  if (!Number.isFinite(startMs)) return "--";
  const date = new Date(startMs);
  if (Number.isNaN(date.getTime())) return "--";
  try {
    if (bucketKind === "hour") {
      return new Intl.DateTimeFormat(language, {
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      }).format(date);
    }
    return new Intl.DateTimeFormat(language, {
      year: "numeric",
      month: "short",
      day: "numeric",
    }).format(date);
  } catch {
    return "--";
  }
}
