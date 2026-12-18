// Magpie agent plugin for AlphaCode.
// Runs inside Magpie's embedded moejs runtime (no Node.js APIs or external imports).

const ALPHACODE_ICON =
  "data:image/png;base64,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";

export const agent = {
  id: "alphacode",
  name: "AlphaCode",
  bin: "alphacode",
  dir: "~/.alphacode",
  config: "~/.alphacode/config.yaml",
  format: "yaml",
  model: "model.id",
  ua: ["alphacode"],
  icon: ALPHACODE_ICON,
  notice:
    "New AlphaCode sessions use the updated model immediately; switch active sessions with /models or the model picker.",
  description: "AlphaCode coding agent (CLI, web, and desktop).",
  descriptions: {
    zh: "AlphaCode 编程助手（CLI、Web 与桌面端）。",
  },
  library: {
    instructions: "~/.alphacode/AGENTS.md",
    mcp: "~/.alphacode/mcp.json",
    mcpFormat: "claude",
    skills: "~/.alphacode/skills",
  },
};

function nonEmptyString(value) {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function positiveInt(value) {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return undefined;
  }
  const integer = Math.floor(value);
  return Number.isSafeInteger(integer) && integer > 0 ? integer : undefined;
}

function usdPerMillionFromTokenPrice(raw) {
  const text = typeof raw === "number" ? String(raw) : nonEmptyString(raw);
  if (!text) return undefined;
  const perToken = Number(text);
  if (!Number.isFinite(perToken) || perToken < 0) return undefined;
  // Round to 6 decimal places to prevent binary floating-point drift (e.g. 3.0000000000000004).
  return Math.round(perToken * 1_000_000 * 1_000_000) / 1_000_000;
}

function mapPricing(pricing) {
  if (!pricing || typeof pricing !== "object" || Array.isArray(pricing)) {
    return undefined;
  }
  const input = usdPerMillionFromTokenPrice(pricing.prompt);
  const output = usdPerMillionFromTokenPrice(pricing.completion);
  if (input === undefined || output === undefined) return undefined;

  const cost = { input, output };
  const cacheRead = usdPerMillionFromTokenPrice(pricing.input_cache_read);
  const cacheWrite = usdPerMillionFromTokenPrice(pricing.input_cache_write);
  if (cacheRead !== undefined) cost.cacheRead = cacheRead;
  if (cacheWrite !== undefined) cost.cacheWrite = cacheWrite;
  return cost;
}

function toAlphaCodeModelPreset(entry) {
  if (!entry || typeof entry !== "object") return undefined;
  const id = nonEmptyString(entry.id);
  if (!id) return undefined;

  const preset = { id };
  const name = nonEmptyString(entry.name);
  if (name && name !== id) {
    preset.label = name.slice(0, 80);
  }
  const contextWindow = positiveInt(entry.context);
  if (contextWindow !== undefined) {
    preset.contextWindow = contextWindow;
  }
  const maxOutputTokens = positiveInt(entry.output);
  if (maxOutputTokens !== undefined) {
    preset.maxOutputTokens = maxOutputTokens;
  }
  const cost = mapPricing(entry.pricing);
  if (cost !== undefined) {
    preset.cost = cost;
  }
  return preset;
}

function normalizeGatewayV1(gateway) {
  const v1 = nonEmptyString(gateway?.v1);
  if (v1) return v1.replace(/\/+$/, "");
  const url = nonEmptyString(gateway?.url);
  if (url) {
    const trimmed = url.replace(/\/+$/, "");
    return trimmed.endsWith("/v1") ? trimmed : `${trimmed}/v1`;
  }
  return "http://127.0.0.1:3425/v1";
}

export function connect({ gateway, model, models } = {}) {
  const seen = new Set();
  const catalogModels = [];

  const pushEntry = (entry) => {
    const preset = toAlphaCodeModelPreset(entry);
    if (!preset || seen.has(preset.id)) return;
    seen.add(preset.id);
    catalogModels.push(preset);
  };

  if (Array.isArray(models)) {
    for (const item of models) pushEntry(item);
  }
  if (model) {
    pushEntry(model);
  }

  const selectedContext = positiveInt(model?.context);
  const selectedOutput = positiveInt(model?.output);

  return {
    "model.provider": "magpie",
    ...(selectedContext !== undefined ? { "model.contextWindow": selectedContext } : {}),
    ...(selectedOutput !== undefined ? { "model.maxOutputTokens": selectedOutput } : {}),
    "providers.magpie": {
      name: "Magpie",
      adapter: "openai-completions",
      baseURL: normalizeGatewayV1(gateway),
      apiKey: { none: true },
      models: catalogModels,
    },
  };
}

function inferDirectVendor(providerId, providerEntry) {
  const name = nonEmptyString(providerEntry?.name);
  if (name) return name;
  const id = nonEmptyString(providerId);
  if (!id) return undefined;
  const lower = id.toLowerCase();
  if (lower.includes("openai")) return "OpenAI";
  if (lower.includes("anthropic") || lower.includes("claude")) return "Anthropic";
  if (lower.includes("google") || lower.includes("gemini")) return "Google";
  return id;
}

export function own({ config, model } = {}) {
  const seen = new Set();
  const result = [];

  const pushOwn = (value, label, direct) => {
    const id = nonEmptyString(value);
    if (!id || seen.has(id)) return;
    seen.add(id);
    result.push({
      value: id,
      model: nonEmptyString(label) ?? id,
      ...(direct ? { direct } : {}),
    });
  };

  const providers =
    config && typeof config === "object" && !Array.isArray(config) && config.providers && typeof config.providers === "object"
      ? config.providers
      : undefined;

  if (providers) {
    for (const [providerId, entry] of Object.entries(providers)) {
      if (providerId === "magpie" || !entry || typeof entry !== "object") continue;
      const direct = inferDirectVendor(providerId, entry);
      if (Array.isArray(entry.models)) {
        for (const item of entry.models) {
          if (typeof item === "string") {
            pushOwn(item, item, direct);
          } else if (item && typeof item === "object") {
            pushOwn(item.id, item.label ?? item.id, direct);
          }
        }
      }
    }
  }

  if (Array.isArray(config?.models)) {
    for (const item of config.models) {
      if (typeof item === "string") {
        pushOwn(item, item, undefined);
      } else if (item && typeof item === "object") {
        pushOwn(item.id, item.label ?? item.id, undefined);
      }
    }
  }

  const activeProvider = nonEmptyString(config?.model?.provider);
  const activeModel = nonEmptyString(config?.model?.id) ?? nonEmptyString(model);
  if (activeModel && activeProvider !== "magpie") {
    const activeProviderEntry = activeProvider && providers ? providers[activeProvider] : undefined;
    pushOwn(activeModel, activeModel, inferDirectVendor(activeProvider, activeProviderEntry));
  }

  return result;
}
