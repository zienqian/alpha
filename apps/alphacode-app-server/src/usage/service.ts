import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import type { Plugin } from "@alpha/adk/core";
import {
  estimateUsageCost,
  isValidModelCostRates,
  type ModelCostRates,
  type PricingSource,
} from "@alpha/provider";
import type { AppConfig } from "../config";
import { globalConfigDirectory, readGlobalDefaults, type GlobalDefaults } from "../global-config";
import { backfillUsageStore } from "./backfill";
import {
  USAGE_SCOPE_PERSONAL,
  USAGE_SCOPE_SYSTEM,
  USAGE_SCOPE_TEAM,
  type UsageDayBreakdown,
  type UsageDimensionOption,
  type UsageModelBreakdown,
  type UsagePluginContext,
  type UsageProviderBreakdown,
  type UsageRange,
  type UsageRecordInput,
  type UsageRecorder,
  type UsageSummaryQuery,
  type UsageSummaryResponse,
  type UsageTimeBucket,
  type UsageTotals,
} from "./contracts";
import { resolveUsageProvider } from "./provider-resolver";
import { createUsageStore, type UsageStore } from "./store";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

export interface UsageService extends UsageRecorder {
  backfill(): { inserted: number };
  getSummary(query?: UsageSummaryQuery): Promise<UsageSummaryResponse>;
  close(): void;
}

export interface UsageServiceOptions {
  readonly usageDatabasePath: string;
  readonly databasePath: string;
  readonly tracesPath?: string;
  readonly configDirectory?: string;
  readonly configs?: ReadonlyMap<string, AppConfig>;
  readonly now?: () => number;
}

function normalizeRange(value?: string): UsageRange {
  if (value === "24h" || value === "7d" || value === "30d" || value === "90d") return value;
  return "30d";
}

function clampTzOffset(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return Math.max(-840, Math.min(840, Math.trunc(value)));
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

function formatBucketKey(shiftedUtcMs: number, bucketKind: "hour" | "day"): string {
  const date = new Date(shiftedUtcMs);
  const year = date.getUTCFullYear();
  const month = pad2(date.getUTCMonth() + 1);
  const day = pad2(date.getUTCDate());
  if (bucketKind === "day") return `${year}-${month}-${day}`;
  return `${year}-${month}-${day}T${pad2(date.getUTCHours())}:00`;
}

function buildBuckets(
  nowMs: number,
  range: UsageRange,
  tzOffsetMinutes: number,
): {
  bucketKind: "hour" | "day";
  fromMs: number;
  toMs: number;
  buckets: { key: string; startMs: number }[];
} {
  const shiftMs = tzOffsetMinutes * 60_000;
  const shiftedNow = nowMs - shiftMs;
  const bucketKind: "hour" | "day" = range === "24h" ? "hour" : "day";

  if (bucketKind === "hour") {
    const currentHourShifted = Math.floor(shiftedNow / HOUR_MS) * HOUR_MS;
    const count = 24;
    const firstShifted = currentHourShifted - (count - 1) * HOUR_MS;
    const buckets: { key: string; startMs: number }[] = [];
    for (let i = 0; i < count; i++) {
      const shiftedStart = firstShifted + i * HOUR_MS;
      buckets.push({
        key: formatBucketKey(shiftedStart, "hour"),
        startMs: shiftedStart + shiftMs,
      });
    }
    return {
      bucketKind,
      fromMs: firstShifted + shiftMs,
      toMs: nowMs,
      buckets,
    };
  }

  const daysCount = range === "7d" ? 7 : range === "30d" ? 30 : 90;
  const currentDayShifted = Math.floor(shiftedNow / DAY_MS) * DAY_MS;
  const firstShifted = currentDayShifted - (daysCount - 1) * DAY_MS;
  const buckets: { key: string; startMs: number }[] = [];
  for (let i = 0; i < daysCount; i++) {
    const shiftedStart = firstShifted + i * DAY_MS;
    buckets.push({
      key: formatBucketKey(shiftedStart, "day"),
      startMs: shiftedStart + shiftMs,
    });
  }
  return {
    bucketKind,
    fromMs: firstShifted + shiftMs,
    toMs: nowMs,
    buckets,
  };
}

function extractAllCustomPricing(defaults: GlobalDefaults): Record<string, ModelCostRates> {
  const map: Record<string, ModelCostRates> = {};
  for (const preset of defaults.models ?? []) {
    if (preset.cost && isValidModelCostRates(preset.cost)) {
      map[preset.id] = preset.cost;
    }
  }
  for (const provider of Object.values(defaults.providers ?? {})) {
    for (const model of provider.models ?? []) {
      if (model.cost && isValidModelCostRates(model.cost)) {
        map[model.id] = model.cost;
      }
    }
  }
  return map;
}

function extractProviderNames(defaults: GlobalDefaults): Map<string, string> {
  const map = new Map<string, string>();
  for (const [id, provider] of Object.entries(defaults.providers ?? {})) {
    if (provider.name?.trim()) map.set(id, provider.name.trim());
  }
  return map;
}

interface MutableAggregate {
  sessions: Set<string>;
  calls: number;
  totalTokens: number;
  inputTokens: number;
  uncachedInputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  totalUsd: number;
  inputUsd: number;
  cacheReadUsd: number;
  cacheWriteUsd: number;
  outputUsd: number;
  cacheSavingsUsd: number;
  unpricedTokens: number;
  unpricedCalls: number;
}

function createMutableAggregate(): MutableAggregate {
  return {
    sessions: new Set<string>(),
    calls: 0,
    totalTokens: 0,
    inputTokens: 0,
    uncachedInputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    totalUsd: 0,
    inputUsd: 0,
    cacheReadUsd: 0,
    cacheWriteUsd: 0,
    outputUsd: 0,
    cacheSavingsUsd: 0,
    unpricedTokens: 0,
    unpricedCalls: 0,
  };
}

function resolveProjectScopeKey(projectId: string | null, source: string): string {
  if (projectId && projectId.trim()) return projectId.trim();
  if (source === "personal" || source === "voice") return USAGE_SCOPE_PERSONAL;
  if (source === "team") return USAGE_SCOPE_TEAM;
  return USAGE_SCOPE_SYSTEM;
}

function projectDisplayName(
  scopeId: string,
  configs?: ReadonlyMap<string, AppConfig>,
): string {
  const config = configs?.get(scopeId);
  if (config) {
    return config.projectName?.trim() || basename(config.workspaceRoot) || config.workspaceRoot;
  }
  if (scopeId === USAGE_SCOPE_PERSONAL) return "Alfi";
  if (scopeId === USAGE_SCOPE_TEAM) return "Teams";
  if (scopeId === USAGE_SCOPE_SYSTEM) return "System";
  return scopeId.length > 16 ? `${scopeId.slice(0, 12)}…` : scopeId;
}

export function createUsageService(options: UsageServiceOptions): UsageService {
  const store: UsageStore = createUsageStore(options.usageDatabasePath);
  const configDir = options.configDirectory ?? globalConfigDirectory();
  const now = options.now ?? (() => Date.now());

  const record = (input: UsageRecordInput): void => {
    try {
      store.record(input);
    } catch {
      // Usage recording is strictly best-effort and must never disrupt execution.
    }
  };

  const createPlugin = <C,>(context: UsagePluginContext): Plugin<C> => ({
    id: `alphacode/usage-ledger:${context.source}`,
    apiVersion: 1,
    setup(api) {
      api.observe(event => {
        if (event.type !== "model.end") return;
        const usage = event.telemetry?.usage;
        if (!usage) return;
        const modelId = context.getModelId?.() || event.telemetry?.modelId || "unknown";
        const providerId = context.getProviderId?.() ?? event.telemetry?.provider ?? "";
        const id = event.runId && event.modelCallId
          ? `call:${event.runId}:${event.modelCallId}`
          : `call:${randomUUID()}`;
        record({
          id,
          timestampMs: event.telemetry?.timestampMs ?? now(),
          source: context.source,
          projectId: context.projectId,
          sessionId: context.sessionId,
          runId: event.runId,
          providerId,
          modelId,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          cacheReadTokens: usage.cacheReadTokens,
          cacheWriteTokens: usage.cacheWriteTokens,
        });
      });
    },
  });

  let backfilled = false;
  const backfill = (): { inserted: number } => {
    backfilled = true;
    return backfillUsageStore({
      store,
      databasePath: options.databasePath,
      tracesPath: options.tracesPath,
    });
  };

  const getSummary = async (query: UsageSummaryQuery = {}): Promise<UsageSummaryResponse> => {
    if (query.refresh || !backfilled) {
      try {
        backfill();
      } catch {
        // Ignore backfill errors on manual refresh or lazy startup catch-up.
      }
    }

    const range = normalizeRange(query.range);
    const tzOffsetMinutes = clampTzOffset(query.tzOffsetMinutes);
    const nowMs = now();
    const { bucketKind, fromMs, toMs, buckets } = buildBuckets(nowMs, range, tzOffsetMinutes);
    const shiftMs = tzOffsetMinutes * 60_000;

    const defaults = await readGlobalDefaults(configDir).catch(() => ({} as GlobalDefaults));
    const customPricing = extractAllCustomPricing(defaults);
    const providerNames = extractProviderNames(defaults);

    const events = store.listEvents(fromMs, toMs);

    const projectSet = new Map<string, string>();
    for (const [id] of options.configs ?? []) {
      projectSet.set(id, projectDisplayName(id, options.configs));
    }
    const providerSet = new Map<string, string>();

    const filterProject = query.projectId?.trim() || undefined;
    const filterProvider = query.providerId?.trim().toLowerCase() || undefined;

    const totals = createMutableAggregate();
    const byProvider = new Map<string, { id: string; name: string; agg: MutableAggregate }>();
    const byModel = new Map<string, {
      modelId: string;
      rawModelId: string;
      providerId: string;
      providerName: string;
      pricingSource: PricingSource | null;
      agg: MutableAggregate;
    }>();
    const bucketMap = new Map<string, {
      key: string;
      startMs: number;
      agg: MutableAggregate;
      byProvider: Map<string, { usd: number; tokens: number }>;
    }>();

    for (const bucket of buckets) {
      bucketMap.set(bucket.key, {
        key: bucket.key,
        startMs: bucket.startMs,
        agg: createMutableAggregate(),
        byProvider: new Map(),
      });
    }

    const costCache = new Map<string, ReturnType<typeof estimateUsageCost>>();

    for (const event of events) {
      const scopeId = resolveProjectScopeKey(event.projectId, event.source);
      if (!projectSet.has(scopeId)) {
        projectSet.set(scopeId, projectDisplayName(scopeId, options.configs));
      }

      const resolvedProvider = resolveUsageProvider(event.providerId, event.modelId, providerNames);
      if (!providerSet.has(resolvedProvider.id)) {
        providerSet.set(resolvedProvider.id, resolvedProvider.name);
      }

      if (filterProject && scopeId !== filterProject) continue;
      if (filterProvider && resolvedProvider.id !== filterProvider) continue;

      let costEstimate = costCache.get(event.modelId);
      if (costEstimate === undefined && !costCache.has(event.modelId)) {
        costEstimate = estimateUsageCost(event.modelId, { inputTokens: 1_000_000 }, customPricing);
        costCache.set(event.modelId, costEstimate);
      }

      const pricing = costEstimate?.pricing;
      const perMillion = 1_000_000;
      const inputUsd = pricing ? (event.uncachedInputTokens / perMillion) * pricing.input : 0;
      const cacheReadUsd = pricing ? (event.cacheReadTokens / perMillion) * pricing.cacheRead : 0;
      const cacheWriteUsd = pricing ? (event.cacheWriteTokens / perMillion) * pricing.cacheWrite : 0;
      const outputUsd = pricing ? (event.outputTokens / perMillion) * pricing.output : 0;
      const totalUsd = inputUsd + cacheReadUsd + cacheWriteUsd + outputUsd;
      const cacheSavingsUsd = pricing
        ? Math.max(0, (event.cacheReadTokens / perMillion) * (pricing.input - pricing.cacheRead))
        : 0;
      const sessionKey = event.sessionId || event.runId || event.id;

      const applyTo = (agg: MutableAggregate) => {
        agg.sessions.add(sessionKey);
        agg.calls += 1;
        agg.totalTokens += event.totalTokens;
        agg.inputTokens += event.inputTokens;
        agg.uncachedInputTokens += event.uncachedInputTokens;
        agg.cacheReadTokens += event.cacheReadTokens;
        agg.cacheWriteTokens += event.cacheWriteTokens;
        agg.outputTokens += event.outputTokens;
        agg.totalUsd += totalUsd;
        agg.inputUsd += inputUsd;
        agg.cacheReadUsd += cacheReadUsd;
        agg.cacheWriteUsd += cacheWriteUsd;
        agg.outputUsd += outputUsd;
        agg.cacheSavingsUsd += cacheSavingsUsd;
        if (!pricing) {
          agg.unpricedTokens += event.totalTokens;
          agg.unpricedCalls += 1;
        }
      };

      applyTo(totals);

      let providerEntry = byProvider.get(resolvedProvider.id);
      if (!providerEntry) {
        providerEntry = {
          id: resolvedProvider.id,
          name: resolvedProvider.name,
          agg: createMutableAggregate(),
        };
        byProvider.set(resolvedProvider.id, providerEntry);
      }
      applyTo(providerEntry.agg);

      const modelKey = `${resolvedProvider.id}::${resolvedProvider.displayModelId}`;
      let modelEntry = byModel.get(modelKey);
      if (!modelEntry) {
        modelEntry = {
          modelId: resolvedProvider.displayModelId,
          rawModelId: event.modelId,
          providerId: resolvedProvider.id,
          providerName: resolvedProvider.name,
          pricingSource: pricing?.source ?? null,
          agg: createMutableAggregate(),
        };
        byModel.set(modelKey, modelEntry);
      }
      applyTo(modelEntry.agg);

      const bucketKey = formatBucketKey(event.timestampMs - shiftMs, bucketKind);
      const bucket = bucketMap.get(bucketKey);
      if (bucket) {
        applyTo(bucket.agg);
        const existingProv = bucket.byProvider.get(resolvedProvider.id);
        if (existingProv) {
          existingProv.usd += totalUsd;
          existingProv.tokens += event.totalTokens;
        } else {
          bucket.byProvider.set(resolvedProvider.id, { usd: totalUsd, tokens: event.totalTokens });
        }
      }
    }

    const totalCostDenom = totals.totalUsd > 0 ? totals.totalUsd : 0;
    const totalTokenDenom = totals.totalTokens > 0 ? totals.totalTokens : 0;

    const providers: UsageProviderBreakdown[] = [...byProvider.values()]
      .sort((a, b) => (b.agg.totalUsd - a.agg.totalUsd) || (b.agg.totalTokens - a.agg.totalTokens))
      .map(entry => ({
        id: entry.id,
        name: entry.name,
        sessions: entry.agg.sessions.size,
        calls: entry.agg.calls,
        totalTokens: entry.agg.totalTokens,
        inputTokens: entry.agg.inputTokens,
        uncachedInputTokens: entry.agg.uncachedInputTokens,
        cacheReadTokens: entry.agg.cacheReadTokens,
        cacheWriteTokens: entry.agg.cacheWriteTokens,
        outputTokens: entry.agg.outputTokens,
        totalUsd: entry.agg.totalUsd,
        cacheSavingsUsd: entry.agg.cacheSavingsUsd,
        shareOfCost: totalCostDenom > 0 ? entry.agg.totalUsd / totalCostDenom : 0,
        shareOfTokens: totalTokenDenom > 0 ? entry.agg.totalTokens / totalTokenDenom : 0,
      }));

    const models: UsageModelBreakdown[] = [...byModel.values()]
      .sort((a, b) => (b.agg.totalUsd - a.agg.totalUsd) || (b.agg.totalTokens - a.agg.totalTokens))
      .map(entry => ({
        modelId: entry.modelId,
        rawModelId: entry.rawModelId,
        providerId: entry.providerId,
        providerName: entry.providerName,
        sessions: entry.agg.sessions.size,
        calls: entry.agg.calls,
        totalTokens: entry.agg.totalTokens,
        inputTokens: entry.agg.inputTokens,
        uncachedInputTokens: entry.agg.uncachedInputTokens,
        cacheReadTokens: entry.agg.cacheReadTokens,
        cacheWriteTokens: entry.agg.cacheWriteTokens,
        outputTokens: entry.agg.outputTokens,
        totalUsd: entry.agg.totalUsd,
        cacheSavingsUsd: entry.agg.cacheSavingsUsd,
        shareOfCost: totalCostDenom > 0 ? entry.agg.totalUsd / totalCostDenom : 0,
        shareOfTokens: totalTokenDenom > 0 ? entry.agg.totalTokens / totalTokenDenom : 0,
        pricingSource: entry.pricingSource,
      }));

    const series: UsageTimeBucket[] = buckets.map(b => {
      const bucket = bucketMap.get(b.key);
      if (!bucket) {
        return {
          key: b.key,
          startMs: b.startMs,
          totalUsd: 0,
          totalTokens: 0,
          inputTokens: 0,
          uncachedInputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          outputTokens: 0,
          cacheSavingsUsd: 0,
          sessions: 0,
          calls: 0,
          byProvider: {},
        };
      }
      const byProviderRecord: Record<string, { usd: number; tokens: number }> = {};
      for (const [provId, val] of bucket.byProvider) {
        byProviderRecord[provId] = val;
      }
      return {
        key: bucket.key,
        startMs: bucket.startMs,
        totalUsd: bucket.agg.totalUsd,
        totalTokens: bucket.agg.totalTokens,
        inputTokens: bucket.agg.inputTokens,
        uncachedInputTokens: bucket.agg.uncachedInputTokens,
        cacheReadTokens: bucket.agg.cacheReadTokens,
        cacheWriteTokens: bucket.agg.cacheWriteTokens,
        outputTokens: bucket.agg.outputTokens,
        cacheSavingsUsd: bucket.agg.cacheSavingsUsd,
        sessions: bucket.agg.sessions.size,
        calls: bucket.agg.calls,
        byProvider: byProviderRecord,
      };
    });

    const days: UsageDayBreakdown[] = [...series]
      .filter(bucket => bucket.totalTokens > 0 || bucket.totalUsd > 0)
      .reverse()
      .map(bucket => ({
        key: bucket.key,
        startMs: bucket.startMs,
        sessions: bucket.sessions,
        calls: bucket.calls,
        totalTokens: bucket.totalTokens,
        inputTokens: bucket.inputTokens,
        uncachedInputTokens: bucket.uncachedInputTokens,
        cacheReadTokens: bucket.cacheReadTokens,
        cacheWriteTokens: bucket.cacheWriteTokens,
        outputTokens: bucket.outputTokens,
        totalUsd: bucket.totalUsd,
        cacheSavingsUsd: bucket.cacheSavingsUsd,
        shareOfCost: totalCostDenom > 0 ? bucket.totalUsd / totalCostDenom : 0,
        shareOfTokens: totalTokenDenom > 0 ? bucket.totalTokens / totalTokenDenom : 0,
      }));

    const availableProjects: UsageDimensionOption[] = [...projectSet.entries()]
      .map(([id, name]) => ({ id, name }))
      .sort((a, b) => a.name.localeCompare(b.name));

    const availableProviders: UsageDimensionOption[] = [...providerSet.entries()]
      .map(([id, name]) => ({ id, name }))
      .sort((a, b) => a.name.localeCompare(b.name));

    const summaryTotals: UsageTotals = {
      sessions: totals.sessions.size,
      calls: totals.calls,
      totalTokens: totals.totalTokens,
      inputTokens: totals.inputTokens,
      uncachedInputTokens: totals.uncachedInputTokens,
      cacheReadTokens: totals.cacheReadTokens,
      cacheWriteTokens: totals.cacheWriteTokens,
      outputTokens: totals.outputTokens,
      totalUsd: totals.totalUsd,
      inputUsd: totals.inputUsd,
      cacheReadUsd: totals.cacheReadUsd,
      cacheWriteUsd: totals.cacheWriteUsd,
      outputUsd: totals.outputUsd,
      cacheSavingsUsd: totals.cacheSavingsUsd,
      unpricedTokens: totals.unpricedTokens,
      unpricedCalls: totals.unpricedCalls,
    };

    return {
      range,
      bucketKind,
      fromMs,
      toMs,
      generatedAt: new Date(nowMs).toISOString(),
      filters: {
        ...(filterProject ? { projectId: filterProject } : {}),
        ...(filterProvider ? { providerId: filterProvider } : {}),
      },
      availableProjects,
      availableProviders,
      totals: summaryTotals,
      providers,
      series,
      models,
      days,
    };
  };

  return {
    record,
    createPlugin,
    backfill,
    getSummary,
    close: () => store.close(),
  };
}
