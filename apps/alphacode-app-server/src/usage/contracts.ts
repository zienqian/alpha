import type { Plugin } from "@alpha/adk/core";
import type { PricingSource } from "@alpha/provider";

export type UsageRange = "24h" | "7d" | "30d" | "90d";

export type UsageSource =
  | "chat"
  | "subagent"
  | "swarm"
  | "personal"
  | "team"
  | "memory"
  | "title"
  | "voice"
  | "compaction";

export const USAGE_SCOPE_PERSONAL = "__personal__";
export const USAGE_SCOPE_TEAM = "__team__";
export const USAGE_SCOPE_SYSTEM = "__system__";

export interface UsageRecordInput {
  readonly id: string;
  readonly timestampMs: number;
  readonly source: UsageSource;
  readonly projectId?: string;
  readonly sessionId?: string;
  readonly runId?: string;
  readonly providerId?: string;
  readonly modelId: string;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
}

export interface UsagePluginContext {
  readonly source: UsageSource;
  readonly projectId?: string;
  readonly sessionId?: string;
  readonly getProviderId?: () => string | undefined;
  readonly getModelId?: () => string | undefined;
}

export interface UsageRecorder {
  record(input: UsageRecordInput): void;
  createPlugin<C>(context: UsagePluginContext): Plugin<C>;
}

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
  readonly pricingSource: PricingSource | null;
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

export interface UsageSummaryQuery {
  readonly range?: UsageRange;
  readonly projectId?: string;
  readonly providerId?: string;
  readonly tzOffsetMinutes?: number;
  readonly refresh?: boolean;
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
