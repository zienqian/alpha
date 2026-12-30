import type { ReasoningEffort } from "@/features/sessions/api";
import type { CustomProviderSummary, ProviderCatalog, ProviderModelSummary } from "@/features/settings/providers-api";

export const MODEL_PICKER_FAVORITES_STORAGE_KEY = "alphacode-model-picker-favorites";

export type ModelPickerRailTab = "all" | "favorites" | (string & {});

export interface ProviderModelGroupItem {
  readonly model: ProviderModelSummary;
  readonly shortName: string;
  readonly displayName?: string;
  readonly sourceTag?: string;
  readonly iconHint: string;
}

export interface ProviderModelGroup {
  readonly key: string;
  readonly prefix?: string;
  readonly label: string;
  readonly iconHint: string;
  readonly items: readonly ProviderModelGroupItem[];
}

export interface PickerModelItem {
  readonly key: string;
  readonly id: string;
  readonly shortName: string;
  readonly primaryLabel: string;
  readonly secondaryLabel?: string;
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
  ark: "Ark",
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

const BRIDGE_UPSTREAM_PREFIXES = new Set([
  "ark",
  "cloudbase",
  "openrouter",
  "siliconcloud",
  "siliconflow",
  "bedrock",
  "azure",
  "vertex",
  "volcengine",
  "groq",
]);

const REDUNDANT_SOURCE_ALIASES: Readonly<Record<string, readonly string[]>> = {
  ark: ["ark", "volcengine", "doubao"],
  codex: ["codex", "chatgpt", "openai"],
  openai: ["openai", "chatgpt"],
  chatgpt: ["chatgpt", "openai"],
  anthropic: ["anthropic", "claude"],
  claude: ["claude", "anthropic"],
  cloudbase: ["cloudbase", "tencent"],
  google: ["google", "gemini"],
  gemini: ["gemini", "google"],
  deepseek: ["deepseek"],
  qwen: ["qwen", "alibaba", "dashscope"],
  kimi: ["kimi", "moonshot"],
  moonshot: ["moonshot", "kimi"],
  volcengine: ["volcengine", "ark", "doubao"],
  zhipu: ["zhipu", "glm", "bigmodel"],
  zcode: ["zcode", "z.ai", "zai"],
  xai: ["xai", "grok"],
  grok: ["grok", "xai"],
};

export function formatUpstreamLabel(prefix: string): string {
  const lower = prefix.toLowerCase();
  const known = KNOWN_UPSTREAM_LABELS[lower];
  if (known) return known;
  return prefix
    .split(/[-_]+/)
    .filter(Boolean)
    .map(part => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ") || prefix;
}

export function extractModelPrefix(modelId: string): string | undefined {
  const slash = modelId.indexOf("/");
  if (slash <= 0 || slash === modelId.length - 1) return undefined;
  const prefix = modelId.slice(0, slash).trim();
  if (!prefix || prefix.includes(":")) return undefined;
  return prefix.toLowerCase();
}

export function isAggregatorProvider(provider: CustomProviderSummary): boolean {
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

function shouldSplitProviderModels(provider: CustomProviderSummary): boolean {
  if (isAggregatorProvider(provider)) return true;
  const id = provider.id.toLowerCase();
  const baseURL = provider.baseURL.toLowerCase();
  if (id === "ollama" || baseURL.includes(":11434")) return false;
  const prefixes = new Set<string>();
  for (const model of provider.models) {
    const prefix = extractModelPrefix(model.id);
    if (prefix && !prefix.includes(".")) {
      prefixes.add(prefix);
    }
  }
  return prefixes.size >= 2;
}

function matchesSourceAlias(normalized: string, alias: string): boolean {
  return normalized === alias
    || normalized.startsWith(`${alias} `)
    || normalized.startsWith(`${alias}(`)
    || normalized.startsWith(`${alias}（`);
}

function isRedundantSourceTag(sourceTag: string, groupLabel: string, prefix?: string): boolean {
  const normalized = sourceTag.trim().toLowerCase();
  if (!normalized) return true;
  const groupLower = groupLabel.trim().toLowerCase();
  if (matchesSourceAlias(normalized, groupLower)) return true;
  if (prefix) {
    const prefixLower = prefix.toLowerCase();
    if (matchesSourceAlias(normalized, prefixLower)) return true;
    const aliases = REDUNDANT_SOURCE_ALIASES[prefixLower];
    if (aliases?.some(alias => matchesSourceAlias(normalized, alias))) {
      return true;
    }
  }
  return false;
}

function normalizeModelToken(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function isShortNameCoveredByDisplayName(shortName: string, displayName: string): boolean {
  const normalizedShort = normalizeModelToken(shortName);
  const normalizedDisplay = normalizeModelToken(displayName);
  if (!normalizedShort || !normalizedDisplay) return true;
  if (normalizedDisplay === normalizedShort) return true;

  // Strip trailing rate/multiplier (e.g. "28.6x") or parenthetical tag (e.g. "(Fast)")
  // before checking equivalence so "GPT-6.2 Astra 28.6x" still covers "gpt-6.2-astra".
  const baseDisplay = displayName
    .trim()
    .replace(/(?:\s+\d+(?:\.\d+)?x|\s*\([^)]+\)|\s*（[^）]+）)+$/i, "")
    .trim();
  if (baseDisplay && normalizeModelToken(baseDisplay) === normalizedShort) {
    return true;
  }

  const lowerShort = shortName.trim().toLowerCase();
  const lowerDisplay = displayName.trim().toLowerCase();
  if (lowerDisplay.startsWith(lowerShort)) {
    const nextChar = lowerDisplay.charAt(lowerShort.length);
    if (!nextChar || /[\s([·（]/.test(nextChar)) {
      return true;
    }
  }
  return false;
}

export function formatPickerModelDisplay({
  id,
  shortName,
  label,
  groupLabel,
  prefix,
}: {
  readonly id: string;
  readonly shortName: string;
  readonly label?: string;
  readonly groupLabel: string;
  readonly prefix?: string;
}): {
  readonly primaryLabel: string;
  readonly secondaryLabel?: string;
} {
  const parsed = parseProviderModelLabel(label, groupLabel, prefix);
  const rawDisplayName = parsed.displayName;
  const cleanDisplayName = rawDisplayName && rawDisplayName.toLowerCase() === id.toLowerCase()
    ? shortName
    : rawDisplayName;

  const primaryLabel = cleanDisplayName || shortName;
  const secondaryParts: string[] = [];

  if (cleanDisplayName && !isShortNameCoveredByDisplayName(shortName, cleanDisplayName)) {
    secondaryParts.push(shortName);
  }
  if (parsed.sourceTag) {
    secondaryParts.push(parsed.sourceTag);
  }

  return {
    primaryLabel,
    ...(secondaryParts.length > 0 ? { secondaryLabel: secondaryParts.join(" · ") } : {}),
  };
}

export function parseProviderModelLabel(
  label: string | undefined,
  groupLabel: string,
  prefix?: string,
): { readonly displayName?: string; readonly sourceTag?: string } {
  const trimmed = label?.trim();
  if (!trimmed) return {};
  const parts = trimmed.split(/\s+·\s+/).map(part => part.trim()).filter(Boolean);
  if (parts.length <= 1) {
    return { displayName: trimmed };
  }
  const displayName = parts[0];
  const trailing = parts.slice(1).filter(part => !isRedundantSourceTag(part, groupLabel, prefix));
  return {
    displayName,
    ...(trailing.length > 0 ? { sourceTag: trailing.join(" · ") } : {}),
  };
}

export function groupProviderModels(provider: CustomProviderSummary): readonly ProviderModelGroup[] {
  const providerLabel = provider.name || provider.id;
  const providerIconHint = inferModelIconHint("", provider);
  const splitByPrefix = shouldSplitProviderModels(provider);

  if (!splitByPrefix) {
    return [
      {
        key: "__provider__",
        label: providerLabel,
        iconHint: providerIconHint,
        items: provider.models.map(model => {
          const parsed = parseProviderModelLabel(model.label, providerLabel);
          return {
            model,
            shortName: model.id,
            ...parsed,
            iconHint: providerIconHint === "default" ? inferModelIconHint(model.id, provider) : providerIconHint,
          };
        }),
      },
    ];
  }

  const groupMap = new Map<string, {
    key: string;
    prefix?: string;
    label: string;
    iconHint: string;
    items: ProviderModelGroupItem[];
  }>();

  for (const model of provider.models) {
    const prefix = extractModelPrefix(model.id);
    const shortName = prefix ? formatShortModelName(model.id) : model.id;
    const groupKey = prefix ?? "__other__";
    const groupLabel = prefix ? formatUpstreamLabel(prefix) : providerLabel;
    const groupIconHint = prefix ?? providerIconHint;
    const inferredFromSlug = shortName !== model.id ? inferModelIconHint(shortName) : "default";
    const itemIconHint = prefix
      ? (BRIDGE_UPSTREAM_PREFIXES.has(prefix) && inferredFromSlug !== "default" ? inferredFromSlug : prefix)
      : (providerIconHint === "default" ? inferModelIconHint(model.id, provider) : providerIconHint);
    const parsed = parseProviderModelLabel(model.label, groupLabel, prefix);

    let group = groupMap.get(groupKey);
    if (!group) {
      group = {
        key: groupKey,
        ...(prefix ? { prefix } : {}),
        label: groupLabel,
        iconHint: groupIconHint,
        items: [],
      };
      groupMap.set(groupKey, group);
    }
    group.items.push({
      model,
      shortName,
      ...parsed,
      iconHint: itemIconHint,
    });
  }

  return [...groupMap.values()];
}

export function groupModelIdsByUpstream(
  modelIds: readonly string[],
  fallbackLabel: string,
  fallbackIconHint: string,
): readonly { readonly key: string; readonly label: string; readonly iconHint: string; readonly ids: readonly string[] }[] {
  const prefixes = new Set<string>();
  for (const id of modelIds) {
    const prefix = extractModelPrefix(id);
    if (prefix && !prefix.includes(".")) prefixes.add(prefix);
  }
  if (prefixes.size < 2) {
    return modelIds.length > 0
      ? [{ key: "__all__", label: fallbackLabel, iconHint: fallbackIconHint, ids: modelIds }]
      : [];
  }

  const map = new Map<string, { key: string; label: string; iconHint: string; ids: string[] }>();
  for (const id of modelIds) {
    const prefix = extractModelPrefix(id);
    const key = prefix && !prefix.includes(".") ? prefix : "__other__";
    const label = key === "__other__" ? fallbackLabel : formatUpstreamLabel(key);
    const iconHint = key === "__other__" ? fallbackIconHint : key;
    let bucket = map.get(key);
    if (!bucket) {
      bucket = { key, label, iconHint, ids: [] };
      map.set(key, bucket);
    }
    bucket.ids.push(id);
  }
  return [...map.values()];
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
  ): {
    groupKey: string;
    groupLabel: string;
    prefix?: string;
    shortName: string;
    sourceLabel?: string;
    groupIconHint: string;
    itemIconHint: string;
  } => {
    const prefix = splitByPrefix ? extractModelPrefix(modelId) : undefined;
    const shortName = prefix ? formatShortModelName(modelId) : modelId;
    const inferredFromSlug = shortName !== modelId ? inferModelIconHint(shortName) : "default";
    if (prefix) {
      const isBridgePrefix = BRIDGE_UPSTREAM_PREFIXES.has(prefix);
      return {
        groupKey: `provider:${provider.id}:${prefix}`,
        groupLabel: formatUpstreamLabel(prefix),
        prefix,
        shortName,
        sourceLabel: provider.name,
        groupIconHint: prefix,
        itemIconHint: isBridgePrefix && inferredFromSlug !== "default" ? inferredFromSlug : prefix,
      };
    }
    const providerIconHint = inferModelIconHint("", provider);
    return {
      groupKey: `provider:${provider.id}`,
      groupLabel: provider.name || provider.id,
      shortName: modelId,
      groupIconHint: providerIconHint,
      itemIconHint: providerIconHint === "default" ? inferModelIconHint(modelId, provider) : providerIconHint,
    };
  };

  const groupIconHints = new Map<string, string>();

  for (const provider of catalog?.providers ?? []) {
    const splitByPrefix = shouldSplitProviderModels(provider);
    for (const model of provider.models) {
      const meta = resolveProviderGroupMeta(provider, model.id, splitByPrefix);
      if (!groupIconHints.has(meta.groupKey)) groupIconHints.set(meta.groupKey, meta.groupIconHint);
      const display = formatPickerModelDisplay({
        id: model.id,
        shortName: meta.shortName,
        label: model.label,
        groupLabel: meta.groupLabel,
        prefix: meta.prefix,
      });
      push({
        id: model.id,
        shortName: meta.shortName,
        primaryLabel: display.primaryLabel,
        ...(display.secondaryLabel ? { secondaryLabel: display.secondaryLabel } : {}),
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
    const display = formatPickerModelDisplay({
      id: preset.id,
      shortName: preset.id,
      label: preset.label,
      groupLabel: defaultGroupLabel,
    });
    push({
      id: preset.id,
      shortName: preset.id,
      primaryLabel: display.primaryLabel,
      ...(display.secondaryLabel ? { secondaryLabel: display.secondaryLabel } : {}),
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
      const meta = resolveProviderGroupMeta(activeProvider, effectiveModelId, shouldSplitProviderModels(activeProvider));
      if (!groupIconHints.has(meta.groupKey)) groupIconHints.set(meta.groupKey, meta.groupIconHint);
      push({
        id: effectiveModelId,
        shortName: meta.shortName,
        primaryLabel: meta.shortName,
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
        shortName: effectiveModelId,
        primaryLabel: effectiveModelId,
        providerId: effectiveProviderId,
        groupKey: `provider:${effectiveProviderId}`,
        groupLabel: formatUpstreamLabel(effectiveProviderId),
        iconHint: effectiveProviderId.toLowerCase(),
        isDefault: (catalog?.defaultProviderId ?? "") === effectiveProviderId && catalog?.defaultModelId === effectiveModelId,
      });
    } else {
      push({
        id: effectiveModelId,
        shortName: effectiveModelId,
        primaryLabel: effectiveModelId,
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
          item.shortName,
          item.primaryLabel,
          item.secondaryLabel ?? "",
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
