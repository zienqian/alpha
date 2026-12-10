import type { Plugin } from "@alpha/adk/core";
import type { CodingContext } from "@alpha/coding-agent";
import {
  estimateUsageCost,
  formatUsd,
  isValidModelCostRates,
  type ModelCostRates,
} from "@alpha/provider";
import type { CostLocalResult, LocalResult, SessionUsage } from "../chat/contracts";
import type { ModelPreset } from "../global-config";

export function extractCustomPricingMap(presets?: readonly ModelPreset[]): Record<string, ModelCostRates> {
  const map: Record<string, ModelCostRates> = {};
  if (!presets) return map;
  for (const preset of presets) {
    if (preset.cost && isValidModelCostRates(preset.cost)) {
      map[preset.id] = preset.cost;
    }
  }
  return map;
}

export function enrichSessionUsageWithCost(
  usage: SessionUsage,
  modelId: string,
  customPricing?: Readonly<Record<string, ModelCostRates>>,
): SessionUsage {
  const estimate = estimateUsageCost(modelId, usage, customPricing);
  if (!estimate) {
    return {
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      totalTokens: usage.totalTokens,
      turns: usage.turns,
      ...(usage.cacheReadTokens !== undefined ? { cacheReadTokens: usage.cacheReadTokens } : {}),
      ...(usage.cacheWriteTokens !== undefined ? { cacheWriteTokens: usage.cacheWriteTokens } : {}),
    };
  }
  return {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    totalTokens: usage.totalTokens,
    turns: usage.turns,
    ...(usage.cacheReadTokens !== undefined ? { cacheReadTokens: usage.cacheReadTokens } : {}),
    ...(usage.cacheWriteTokens !== undefined ? { cacheWriteTokens: usage.cacheWriteTokens } : {}),
    costUsd: estimate.totalUsd,
    ...(estimate.cacheSavingsUsd > 0 ? { cacheSavingsUsd: estimate.cacheSavingsUsd } : {}),
    pricingSource: estimate.pricing.source,
  };
}

function formatCompactTokens(value: number): string {
  if (value >= 1_000_000) return `${Number((value / 1_000_000).toFixed(2))}M`;
  if (value >= 1_000) return `${Number((value / 1_000).toFixed(1))}K`;
  return String(value);
}

export function buildCostLocalResult(
  modelId: string,
  usage: SessionUsage,
  options?: {
    readonly customPricing?: Readonly<Record<string, ModelCostRates>>;
    readonly maxBudgetUsd?: number;
  },
): { localResult: LocalResult; localText: string } {
  const estimate = estimateUsageCost(modelId, usage, options?.customPricing);
  const cost: CostLocalResult = {
    modelId,
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    totalTokens: usage.totalTokens,
    turns: usage.turns,
    ...(usage.cacheReadTokens !== undefined ? { cacheReadTokens: usage.cacheReadTokens } : {}),
    ...(usage.cacheWriteTokens !== undefined ? { cacheWriteTokens: usage.cacheWriteTokens } : {}),
    ...(estimate ? {
      uncachedInputTokens: estimate.uncachedInputTokens,
      totalUsd: estimate.totalUsd,
      inputUsd: estimate.inputUsd,
      outputUsd: estimate.outputUsd,
      cacheReadUsd: estimate.cacheReadUsd,
      cacheWriteUsd: estimate.cacheWriteUsd,
      ...(estimate.cacheSavingsUsd > 0 ? { cacheSavingsUsd: estimate.cacheSavingsUsd } : {}),
      pricingSource: estimate.pricing.source,
    } : {}),
    ...(options?.maxBudgetUsd !== undefined ? { maxBudgetUsd: options.maxBudgetUsd } : {}),
  };

  const lines: string[] = [
    `Session Cost (${modelId})`,
    `Turns: ${usage.turns} · Tokens: ${formatCompactTokens(usage.totalTokens)} (${formatCompactTokens(usage.inputTokens)} in / ${formatCompactTokens(usage.outputTokens)} out)`,
  ];
  if (estimate) {
    lines.push(`Estimated spend: ${formatUsd(estimate.totalUsd)} (${estimate.pricing.source} pricing)`);
    const parts = [
      `input ${formatCompactTokens(estimate.uncachedInputTokens)} (${formatUsd(estimate.inputUsd)})`,
      ...(usage.cacheReadTokens ? [`cache read ${formatCompactTokens(usage.cacheReadTokens)} (${formatUsd(estimate.cacheReadUsd)})`] : []),
      ...(usage.cacheWriteTokens ? [`cache write ${formatCompactTokens(usage.cacheWriteTokens)} (${formatUsd(estimate.cacheWriteUsd)})`] : []),
      `output ${formatCompactTokens(usage.outputTokens)} (${formatUsd(estimate.outputUsd)})`,
    ];
    lines.push(`Breakdown: ${parts.join(" · ")}`);
    if (estimate.cacheSavingsUsd > 0) {
      lines.push(`Prompt cache savings: ${formatUsd(estimate.cacheSavingsUsd)}`);
    }
  } else {
    lines.push("Pricing unavailable for this model. Configure models[].cost in ~/.alphacode/config.yaml to track USD spend.");
  }
  if (options?.maxBudgetUsd !== undefined) {
    lines.push(`Budget cap: ${formatUsd(options.maxBudgetUsd)}`);
  }

  return {
    localResult: { kind: "cost", cost },
    localText: lines.join("\n"),
  };
}

export interface BudgetExceededInfo {
  readonly spentUsd: number;
  readonly maxBudgetUsd: number;
}

export function createBudgetGuardPlugin(options: {
  readonly maxBudgetUsd: number;
  readonly getModelId: () => string;
  readonly getBaseCostUsd: () => number;
  readonly customPricing?: Readonly<Record<string, ModelCostRates>>;
  readonly onBudgetExceeded: (info: BudgetExceededInfo) => void;
}): Plugin<CodingContext<undefined>> {
  let runCostUsd = 0;
  let triggered = false;

  return {
    id: "alphacode/budget-guard",
    apiVersion: 1,
    setup(api) {
      api.observe(event => {
        if (event.type === "run.start") {
          runCostUsd = 0;
          triggered = false;
          return;
        }
        if (event.type === "run.end") {
          runCostUsd = 0;
          triggered = false;
          return;
        }
        if (event.type === "model.end" && event.telemetry?.usage) {
          const callCost = estimateUsageCost(options.getModelId(), event.telemetry.usage, options.customPricing);
          if (callCost) runCostUsd += callCost.totalUsd;
        }
      });
      api.hook("beforeModel", messages => {
        const spentUsd = options.getBaseCostUsd() + runCostUsd;
        if (!triggered && spentUsd >= options.maxBudgetUsd) {
          triggered = true;
          options.onBudgetExceeded({ spentUsd, maxBudgetUsd: options.maxBudgetUsd });
        }
        return messages;
      });
    },
  };
}

export { formatUsd };
