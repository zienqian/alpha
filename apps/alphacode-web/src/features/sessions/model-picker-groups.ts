import type { ReasoningEffort } from "@/features/sessions/api";
import type { CustomProviderSummary, ProviderCatalog } from "@/features/settings/providers-api";

export const MODEL_PICKER_FAVORITES_STORAGE_KEY = "alphacode-model-picker-favorites";

export type ModelPickerRailTab = "all" | "favorites" | (string & {});

export interface PickerModelItem {
  readonly key: string;
  readonly id: string;
  readonly providerId?: string;
  readonly groupKey: string;
  readonly groupLabel: string;
  readonly sourceLabel?: string;
  readonly iconHint: string;
  readonly label?: string;
  readonly reasoningEffort?: ReasoningEffort;
  readonly isDefault: boolean;
}

export interface PickerProviderGroup {
  readonly key: string;
  readonly label: string;
  readonly sourceLabel?: string;
  readonly providerId?: string;
  readonly iconHint: string;
  readonly items: readonly PickerModelItem[];
}

const KNOWN_UPSTREAM_LABELS: Readonly<Record<string, string>> = {
  openai: "OpenAI",
  codex: "Codex",
  chatgpt: "OpenAI",
  anthropic: "Anthropic",
  claude: "Claude",
  google: "Google",
  gemini: "Gemini",
  vertex: "Vertex AI",
  antigravity: "Antigravity",
  deepseek: "DeepSeek",
  xai: "xAI",
  grok: "Grok",
  mistral: "Mistral",
  mistralai: "Mistral",
  meta: "Meta",
  "meta-llama": "Meta",
  qwen: "Qwen",
  alibaba: "Alibaba",
  moonshot: "Moonshot",
  moonshotai: "Moonshot",
  kimi: "Kimi",
  zhipu: "Zhipu",
  glm: "GLM",
  zai: "Z.ai",
  zcode: "ZCode",
  minimax: "MiniMax",
  hunyuan: "Hunyuan",
  tencent: "Tencent",
  tencentcloud: "Tencent Cloud",
  cloudbase: "CloudBase",
  doubao: "Doubao",
  volcengine: "Volcengine",
  stepfun: "StepFun",
  cohere: "Cohere",
  groq: "Groq",
  perplexity: "Perplexity",
  openrouter: "OpenRouter",
  ollama: "Ollama",
  magpie: "Magpie",
  bedrock: "Bedrock",
  azure: "Azure",
  copilot: "Copilot",
  cursor: "Cursor",
  huggingface: "Hugging Face",
  siliconcloud: "SiliconFlow",
  siliconflow: "SiliconFlow",
};

function formatUpstreamLabel(prefix: string): string {
  const lower = prefix.toLowerCase();
  const known = KNOWN_UPSTREAM_LABELS[lower];
  if (known) return known;
  return prefix
    .split(/[-_]+/)
    .filter(Boolean)
    .map(part => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ") || prefix;
}

function extractModelPrefix(modelId: string): string | undefined {
  const slash = modelId.indexOf("/");
  if (slash <= 0 || slash === modelId.length - 1) return undefined;
  const prefix = modelId.slice(0, slash).trim();
  if (!prefix || prefix.includes(":")) return undefined;
  return prefix.toLowerCase();
}

function isAggregatorProvider(provider: CustomProviderSummary): boolean {
  const id = provider.id.toLowerCase();
  const baseURL = provider.baseURL.toLowerCase();
  if (id === "magpie" || id === "openrouter" || baseURL.includes("openrouter.ai")) {
    return true;
  }
  if (id === "ollama" || baseURL.includes(":11434")) {
    return false;
  }
  const knownPrefixes = new Set<string>();
  for (const model of provider.models) {
    const prefix = extractModelPrefix(model.id);
    if (prefix && KNOWN_UPSTREAM_LABELS[prefix]) {
      knownPrefixes.add(prefix);
    }
  }
  return knownPrefixes.size >= 2;
}

export function inferModelIconHint(
  modelId: string,
  provider?: Pick<CustomProviderSummary, "id" | "name" | "baseURL" | "adapter">,
): string {
  const prefix = extractModelPrefix(modelId);
  if (prefix) return prefix;

  if (provider) {
    const id = provider.id.toLowerCase();
    if (id && id !== "custom") return id;
    const baseURL = provider.baseURL.toLowerCase();
    if (baseURL.includes("anthropic.com")) return "anthropic";
    if (baseURL.includes("openai.com")) return "openai";
    if (baseURL.includes("deepseek.com")) return "deepseek";
    if (baseURL.includes("generativelanguage.googleapis.com")) return "gemini";
    if (baseURL.includes("openrouter.ai")) return "openrouter";
    if (provider.adapter === "anthropic-messages") return "anthropic";
    if (provider.name.trim()) return provider.name.trim().toLowerCase();
  }

  const lowerModel = modelId.toLowerCase();
  if (lowerModel.startsWith("claude")) return "claude";
  if (lowerModel.includes("codex")) return "codex";
  if (lowerModel.startsWith("gpt-") || /^o[134](?:-|$)/.test(lowerModel)) return "openai";
  if (lowerModel.startsWith("gemini")) return "gemini";
  if (lowerModel.startsWith("deepseek")) return "deepseek";
  if (lowerModel.startsWith("qwen")) return "qwen";
  if (lowerModel.startsWith("hy") || lowerModel.startsWith("hunyuan")) return "hunyuan";
  if (lowerModel.startsWith("kimi")) return "kimi";
  if (lowerModel.startsWith("glm")) return "zhipu";
  if (lowerModel.startsWith("minimax")) return "minimax";
  if (lowerModel.startsWith("grok")) return "grok";
  if (lowerModel.startsWith("llama")) return "meta";
  if (lowerModel.startsWith("mistral") || lowerModel.startsWith("codestral")) return "mistral";
  if (lowerModel.startsWith("doubao")) return "doubao";
  if (lowerModel.startsWith("step-")) return "stepfun";
  return "default";
}

export function formatShortModelName(modelId: string): string {
  const slash = modelId.indexOf("/");
  if (slash > 0 && slash < modelId.length - 1) {
    return modelId.slice(slash + 1);
  }
  return modelId;
}

export function buildPickerProviderGroups({
  catalog,
  effectiveModelId,
  effectiveProviderId,
  defaultGroupLabel,
}: {
  readonly catalog?: ProviderCatalog;
  readonly effectiveModelId?: string;
  readonly effectiveProviderId?: string;
  readonly defaultGroupLabel: string;
}): readonly PickerProviderGroup[] {
  const items: PickerModelItem[] = [];
  const seen = new Set<string>();

  const push = (item: Omit<PickerModelItem, "key">) => {
    const key = `${item.providerId ?? ""}::${item.id}`;
    if (!item.id || seen.has(key)) return;
    seen.add(key);
    items.push({ ...item, key });
  };

  const resolveProviderGroupMeta = (
    provider: CustomProviderSummary,
    modelId: string,
    splitByPrefix: boolean,
  ): { groupKey: string; groupLabel: string; sourceLabel?: string; groupIconHint: string; itemIconHint: string } => {
    const prefix = splitByPrefix ? extractModelPrefix(modelId) : undefined;
    const shortName = formatShortModelName(modelId);
    const inferredFromSlug = shortName !== modelId ? inferModelIconHint(shortName) : "default";
    if (prefix) {
      const isBridgePrefix = prefix === "cloudbase" || prefix === "openrouter" || prefix === "siliconcloud" || prefix === "siliconflow" || prefix === "bedrock" || prefix === "azure" || prefix === "vertex" || prefix === "volcengine" || prefix === "groq";
      return {
        groupKey: `provider:${provider.id}:${prefix}`,
        groupLabel: formatUpstreamLabel(prefix),
        sourceLabel: provider.name,
        groupIconHint: prefix,
        itemIconHint: isBridgePrefix && inferredFromSlug !== "default" ? inferredFromSlug : prefix,
      };
    }
    const providerIconHint = inferModelIconHint("", provider);
    return {
      groupKey: `provider:${provider.id}`,
      groupLabel: provider.name || provider.id,
      groupIconHint: providerIconHint,
      itemIconHint: providerIconHint === "default" ? inferModelIconHint(modelId, provider) : providerIconHint,
    };
  };

  const groupIconHints = new Map<string, string>();

  for (const provider of catalog?.providers ?? []) {
    const splitByPrefix = isAggregatorProvider(provider);
    for (const model of provider.models) {
      const meta = resolveProviderGroupMeta(provider, model.id, splitByPrefix);
      if (!groupIconHints.has(meta.groupKey)) groupIconHints.set(meta.groupKey, meta.groupIconHint);
      push({
        id: model.id,
        providerId: provider.id,
        groupKey: meta.groupKey,
        groupLabel: meta.groupLabel,
        ...(meta.sourceLabel ? { sourceLabel: meta.sourceLabel } : {}),
        iconHint: meta.itemIconHint,
        label: model.label,
        reasoningEffort: model.reasoningEffort,
        isDefault: catalog?.defaultProviderId === provider.id && catalog?.defaultModelId === model.id,
      });
    }
  }

  for (const preset of catalog?.presetModels ?? []) {
    push({
      id: preset.id,
      providerId: undefined,
      groupKey: "default",
      groupLabel: defaultGroupLabel,
      iconHint: "default",
      label: preset.label,
      reasoningEffort: preset.reasoningEffort,
      isDefault: !catalog?.defaultProviderId && catalog?.defaultModelId === preset.id,
    });
  }

  if (effectiveModelId) {
    const activeProvider = effectiveProviderId
      ? catalog?.providers.find(item => item.id === effectiveProviderId)
      : undefined;
    if (activeProvider) {
      const meta = resolveProviderGroupMeta(activeProvider, effectiveModelId, isAggregatorProvider(activeProvider));
      if (!groupIconHints.has(meta.groupKey)) groupIconHints.set(meta.groupKey, meta.groupIconHint);
      push({
        id: effectiveModelId,
        providerId: effectiveProviderId,
        groupKey: meta.groupKey,
        groupLabel: meta.groupLabel,
        ...(meta.sourceLabel ? { sourceLabel: meta.sourceLabel } : {}),
        iconHint: meta.itemIconHint,
        isDefault: (catalog?.defaultProviderId ?? "") === (effectiveProviderId ?? "") && catalog?.defaultModelId === effectiveModelId,
      });
    } else if (effectiveProviderId) {
      push({
        id: effectiveModelId,
        providerId: effectiveProviderId,
        groupKey: `provider:${effectiveProviderId}`,
        groupLabel: formatUpstreamLabel(effectiveProviderId),
        iconHint: effectiveProviderId.toLowerCase(),
        isDefault: (catalog?.defaultProviderId ?? "") === effectiveProviderId && catalog?.defaultModelId === effectiveModelId,
      });
    } else {
      push({
        id: effectiveModelId,
        providerId: undefined,
        groupKey: "default",
        groupLabel: defaultGroupLabel,
        iconHint: "default",
        isDefault: !catalog?.defaultProviderId && catalog?.defaultModelId === effectiveModelId,
      });
    }
  }

  const groupMap = new Map<string, {
    key: string;
    label: string;
    sourceLabel?: string;
    providerId?: string;
    iconHint: string;
    items: PickerModelItem[];
  }>();

  for (const item of items) {
    let group = groupMap.get(item.groupKey);
    if (!group) {
      group = {
        key: item.groupKey,
        label: item.groupLabel,
        ...(item.sourceLabel ? { sourceLabel: item.sourceLabel } : {}),
        ...(item.providerId ? { providerId: item.providerId } : {}),
        iconHint: groupIconHints.get(item.groupKey) ?? item.iconHint,
        items: [],
      };
      groupMap.set(item.groupKey, group);
    }
    group.items.push(item);
  }

  return [...groupMap.values()];
}

export function filterPickerProviderGroups({
  groups,
  activeTab,
  searchQuery,
  favoriteKeys,
}: {
  readonly groups: readonly PickerProviderGroup[];
  readonly activeTab: ModelPickerRailTab;
  readonly searchQuery: string;
  readonly favoriteKeys: ReadonlySet<string>;
}): readonly PickerProviderGroup[] {
  const tokens = searchQuery.trim().toLowerCase().split(/\s+/).filter(Boolean);

  if (tokens.length > 0) {
    const matched: PickerProviderGroup[] = [];
    for (const group of groups) {
      const items = group.items.filter(item => {
        const haystack = [
          item.id,
          item.label ?? "",
          item.groupLabel,
          item.sourceLabel ?? "",
          item.providerId ?? "",
        ].join(" ").toLowerCase();
        return tokens.every(token => haystack.includes(token));
      });
      if (items.length > 0) {
        matched.push({ ...group, items });
      }
    }
    return matched;
  }

  if (activeTab === "all") {
    return groups;
  }

  if (activeTab === "favorites") {
    const matched: PickerProviderGroup[] = [];
    for (const group of groups) {
      const items = group.items.filter(item => favoriteKeys.has(item.key));
      if (items.length > 0) {
        matched.push({ ...group, items });
      }
    }
    return matched;
  }

  return groups.filter(group => group.key === activeTab);
}

export function loadFavoriteModelKeys(): readonly string[] {
  try {
    const raw = window.localStorage.getItem(MODEL_PICKER_FAVORITES_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === "string" && item.length > 0);
  } catch {
    return [];
  }
}

export function saveFavoriteModelKeys(keys: readonly string[]): void {
  try {
    window.localStorage.setItem(MODEL_PICKER_FAVORITES_STORAGE_KEY, JSON.stringify(keys));
  } catch {
    // Ignore restricted storage environments.
  }
}
