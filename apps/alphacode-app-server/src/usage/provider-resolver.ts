const KNOWN_VENDOR_NAMES: Readonly<Record<string, string>> = {
  antigravity: "Antigravity",
  codex: "Codex",
  anthropic: "Anthropic",
  claude: "Claude",
  openai: "OpenAI",
  google: "Google",
  gemini: "Gemini",
  copilot: "Copilot",
  "github-copilot": "GitHub Copilot",
  cursor: "Cursor",
  deepseek: "DeepSeek",
  qwen: "Qwen",
  moonshot: "Moonshot",
  zhipu: "Zhipu",
  xai: "xAI",
  "x-ai": "xAI",
  openrouter: "OpenRouter",
  magpie: "Magpie",
  bedrock: "Bedrock",
  vertex: "Vertex",
  azure: "Azure",
};

const GENERIC_PROVIDER_IDS = new Set([
  "",
  "main",
  "default",
  "magpie",
  "openrouter",
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
]);

function titleCaseId(id: string): string {
  const known = KNOWN_VENDOR_NAMES[id.toLowerCase()];
  if (known) return known;
  return id
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map(part => part[0] ? part[0].toUpperCase() + part.slice(1) : "")
    .join(" ") || id;
}

function inferVendorFromModelPrefix(modelId: string): { id: string; name: string } | undefined {
  const lower = modelId.trim().toLowerCase();
  if (lower.startsWith("claude-")) return { id: "anthropic", name: "Anthropic" };
  if (lower.startsWith("gpt-") || lower.startsWith("o1") || lower.startsWith("o3") || lower.startsWith("o4")) {
    return { id: "openai", name: "OpenAI" };
  }
  if (lower.startsWith("gemini-")) return { id: "google", name: "Google" };
  if (lower.startsWith("deepseek-")) return { id: "deepseek", name: "DeepSeek" };
  if (lower.startsWith("qwen")) return { id: "qwen", name: "Qwen" };
  if (lower.startsWith("kimi-")) return { id: "moonshot", name: "Moonshot" };
  if (lower.startsWith("glm-")) return { id: "zhipu", name: "Zhipu" };
  if (lower.startsWith("grok-")) return { id: "xai", name: "xAI" };
  return undefined;
}

export interface ResolvedUsageProvider {
  readonly id: string;
  readonly name: string;
  readonly displayModelId: string;
}

/**
 * Resolves a human-meaningful provider bucket and display model name.
 *
 * When a model runs through a multi-vendor gateway (e.g., Magpie or OpenRouter)
 * or uses an explicit `vendor/model` prefix like `antigravity/gemini-4-neon` or
 * `codex/gpt-5.4`, attributes usage to the upstream vendor while keeping custom
 * named providers intact for unprefixed models.
 */
export function resolveUsageProvider(
  rawProviderId: string | undefined,
  rawModelId: string,
  configuredProviderNames?: ReadonlyMap<string, string>,
): ResolvedUsageProvider {
  const trimmedModel = rawModelId.trim() || "unknown";
  const trimmedProvider = (rawProviderId ?? "").trim();
  const normalizedProvider = trimmedProvider.toLowerCase();
  const slashIndex = trimmedModel.indexOf("/");

  if (slashIndex > 0) {
    const prefix = trimmedModel.slice(0, slashIndex).trim();
    const rest = trimmedModel.slice(slashIndex + 1).trim();
    const prefixKey = prefix.toLowerCase();
    if (
      rest
      && (GENERIC_PROVIDER_IDS.has(normalizedProvider)
        || normalizedProvider.includes("magpie")
        || normalizedProvider.includes("openrouter")
        || prefixKey in KNOWN_VENDOR_NAMES)
    ) {
      return {
        id: prefixKey,
        name: titleCaseId(prefixKey),
        displayModelId: rest,
      };
    }
  }

  if (trimmedProvider && !GENERIC_PROVIDER_IDS.has(normalizedProvider)) {
    const customName = configuredProviderNames?.get(trimmedProvider);
    return {
      id: normalizedProvider,
      name: customName?.trim() || titleCaseId(trimmedProvider),
      displayModelId: trimmedModel,
    };
  }

  const inferred = inferVendorFromModelPrefix(trimmedModel);
  if (inferred) {
    return {
      id: inferred.id,
      name: inferred.name,
      displayModelId: trimmedModel,
    };
  }

  if (trimmedProvider) {
    const customName = configuredProviderNames?.get(trimmedProvider);
    return {
      id: normalizedProvider,
      name: customName?.trim() || titleCaseId(trimmedProvider),
      displayModelId: trimmedModel,
    };
  }

  return {
    id: "other",
    name: "Other",
    displayModelId: trimmedModel,
  };
}
