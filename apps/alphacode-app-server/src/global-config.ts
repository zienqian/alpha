export { getProviderApiKey, maskApiKey } from "./auth-store";
export type LanguagePreference = "system" | "en" | "zh-CN";
export const isLanguagePreference = (value: unknown): value is LanguagePreference =>
  value === "system" || value === "en" || value === "zh-CN";
import { mkdir, open, rename, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { parseDocument } from "yaml";
import type { JsonObject } from "@alpha/adk/core";
import { KERNEL_SINGLETON_SLOTS, type KernelSingletonSlot } from "@alpha/plugin-sdk";
import type { InteractionMode, ModelCostRates, PermissionMode, ProviderAdapterKind, ProviderAuthKind, ReasoningEffort } from "./chat/contracts";
import { ConfigurationError } from "./errors";

export interface ModelPreset {
  readonly id: string;
  readonly label?: string;
  readonly reasoningEffort?: ReasoningEffort;
  readonly contextWindow?: number;
  readonly maxOutputTokens?: number;
  readonly cost?: ModelCostRates;
}

export interface CustomProviderConfig {
  readonly id: string;
  readonly name: string;
  readonly adapter: ProviderAdapterKind;
  readonly baseURL: string;
  readonly authKind: ProviderAuthKind;
  readonly apiKeyEnv?: string;
  readonly models: readonly ModelPreset[];
}

export interface ConfigProfile {
  readonly modelId?: string;
  readonly reasoningEffort?: ReasoningEffort;
  readonly contextWindow?: number;
  readonly maxOutputTokens?: number;
  readonly baseURL?: string;
  readonly apiKeyEnv?: string;
  readonly noAuth?: boolean;
  readonly permissionMode?: PermissionMode;
  readonly interactionMode?: InteractionMode;
}

export interface ModelOverrideDefaults {
  modelId?: string;
  reasoningEffort?: ReasoningEffort;
  contextWindow?: number;
  maxOutputTokens?: number;
  baseURL?: string;
  apiKeyEnv?: string;
  noAuth?: boolean;
}

export interface PersonalModelOverride extends ModelOverrideDefaults {
  providerId?: string;
}

export interface PersonalGlobalDefaults {
  routerModel?: PersonalModelOverride;
  workerModel?: PersonalModelOverride;
}

export interface MemoryGlobalDefaults {
  enabled: boolean;
  autoExtract: boolean;
  autoDream: boolean;
  maxIndexLines?: number;
  maxIndexBytes?: number;
  dreamMinIntervalHours?: number;
  dreamMinNewRollouts?: number;
  model?: ModelOverrideDefaults;
}

export interface MemoryGlobalSettingsPatch {
  enabled?: boolean;
  autoExtract?: boolean;
  autoDream?: boolean;
  maxIndexLines?: number | null;
  maxIndexBytes?: number | null;
  dreamMinIntervalHours?: number | null;
  dreamMinNewRollouts?: number | null;
}

export const defaultMemorySettings: MemoryGlobalDefaults = Object.freeze({
  enabled: false,
  autoExtract: true,
  autoDream: true,
});

export interface GlobalDefaults {
  language?: LanguagePreference;
  onboardingDismissed?: boolean;
  skills?: SkillsSettings;
  permissions?: PermissionsSettings;
  plugins?: PluginsSettings;
  memory?: MemoryGlobalDefaults;
  personal?: PersonalGlobalDefaults;
  modelId?: string;
  defaultProviderId?: string;
  reasoningEffort?: ReasoningEffort;
  interactionMode?: InteractionMode;
  models?: readonly ModelPreset[];
  providers?: Readonly<Record<string, CustomProviderConfig>>;
  profiles?: Readonly<Record<string, ConfigProfile>>;
  contextWindow?: number;
  maxOutputTokens?: number;
  autoCompact?: boolean;
  baseURL?: string;
  apiKeyEnv?: string;
  noAuth?: boolean;
  permissionMode?: PermissionMode;
  databasePath?: string;
  defaultWorkspace?: string;
}

export function expandHome(path: string): string {
  return path === "~" ? homedir() : /^~[/\\]/.test(path) ? join(homedir(), path.slice(2)) : path;
}

export function globalConfigDirectory(env = process.env, cwd = process.cwd()): string {
  return resolve(cwd, expandHome(env.ALPHACODE_HOME?.trim() || join(homedir(), ".alphacode")));
}

export function defaultWorkspacePath(directory: string, defaults: GlobalDefaults): string {
  return resolve(directory, expandHome(defaults.defaultWorkspace ?? "workspace"));
}

export function memoryDirectoryPath(directory: string): string {
  return resolve(directory, "memory");
}

export interface SkillsSettings {
  sharedDirectories: boolean;
  claudeDirectories: boolean;
  trustedProjects: readonly string[];
  disabledNames: readonly string[];
}

export interface SkillsSettingsPatch {
  sharedDirectories?: boolean;
  claudeDirectories?: boolean;
  trustedProjects?: readonly string[];
  disabledNames?: readonly string[];
}

export const defaultSkillsSettings: SkillsSettings = Object.freeze({
  sharedDirectories: true, claudeDirectories: false,
  trustedProjects: Object.freeze([]), disabledNames: Object.freeze([]),
});

export interface PermissionsSettings {
  readonly allow: readonly string[];
  readonly ask: readonly string[];
  readonly deny: readonly string[];
}

export interface PermissionsSettingsPatch {
  readonly allow?: readonly string[];
  readonly ask?: readonly string[];
  readonly deny?: readonly string[];
}

export const defaultPermissionsSettings: PermissionsSettings = Object.freeze({
  allow: Object.freeze([]),
  ask: Object.freeze([]),
  deny: Object.freeze([]),
});

export interface PluginsSettings {
  readonly disabled: readonly string[];
  readonly slots: Readonly<Partial<Record<KernelSingletonSlot, string>>>;
  readonly config: Readonly<Record<string, JsonObject>>;
  readonly trustedProjectDigests: Readonly<Record<string, string>>;
}

export interface PluginsSettingsPatch {
  readonly disabled?: readonly string[];
  readonly slots?: Readonly<Partial<Record<KernelSingletonSlot, string | null>>>;
  readonly config?: Readonly<Record<string, JsonObject | null>>;
  readonly trustedProjectDigests?: Readonly<Record<string, string | null>>;
}

export const defaultPluginsSettings: PluginsSettings = Object.freeze({
  disabled: Object.freeze([]),
  slots: Object.freeze({}),
  config: Object.freeze({}),
  trustedProjectDigests: Object.freeze({}),
});

const ALLOWED_SINGLETON_SLOTS = new Set<string>(KERNEL_SINGLETON_SLOTS);

function isSafePermissionRuleString(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 512) return false;
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code < 32 || code === 127) return false;
  }
  const open = trimmed.indexOf("(");
  if (open === -1) return !trimmed.includes(")") && (trimmed === "*" || /^[A-Za-z_][A-Za-z0-9_.-]*$/.test(trimmed));
  if (!trimmed.endsWith(")")) return false;
  const tool = trimmed.slice(0, open).trim();
  const spec = trimmed.slice(open + 1, -1).trim();
  return Boolean(spec) && (tool === "*" || /^[A-Za-z_][A-Za-z0-9_.-]*$/.test(tool));
}

const template = `# AlphaCode global defaults. Environment variables override these settings.
# model:
#   id: your-model-id
#   contextWindow: 500000 # Optional override for your endpoint's actual limit.
#   maxOutputTokens: 8192 # Reserved and sent as the actual output limit.
# context:
#   autoCompact: true
# provider:
#   adapter: openai-completions
#   options:
#     baseURL: https://api.openai.com/v1
#     apiKey:
#       env: OPENAI_API_KEY
#       # For a local endpoint without authentication, use { none: true } instead.
language: system
permissionMode: ask
skills:
  sharedDirectories: true
  claudeDirectories: false
  trustedProjects: []
  disabledNames: []
# databasePath: sessions.db
# Workspace for new chats without a selected project. Relative to this config directory.
# defaultWorkspace: workspace
`;

function invalid(file: string, field: string): never {
  throw new ConfigurationError(`${file}: Invalid ${field} configuration. Check field names, types, and allowed values.`, { code: "INVALID_CONFIG", params: { file, field } });
}

function object(value: unknown, file: string, field: string, allowed: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid(file, field);
  const result = value as Record<string, unknown>;
  if (Object.keys(result).some(key => !allowed.includes(key))) invalid(file, field);
  return result;
}

function string(value: unknown, file: string, field: string): string {
  if (typeof value !== "string" || !value.trim()) invalid(file, field);
  return value.trim();
}

function isReasoningEffortValue(value: unknown): value is ReasoningEffort {
  return value === "off" || value === "minimal" || value === "low" || value === "medium" || value === "high" || value === "xhigh";
}

function isInteractionModeValue(value: unknown): value is InteractionMode {
  return value === "default" || value === "plan";
}

function isProviderAdapterValue(value: unknown): value is ProviderAdapterKind {
  return value === "openai-completions" || value === "openai-responses" || value === "anthropic-messages";
}

function parseCustomProviders(raw: unknown, file: string): Record<string, CustomProviderConfig> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) invalid(file, "providers");
  const providers: Record<string, CustomProviderConfig> = {};
  for (const [rawId, entry] of Object.entries(raw as Record<string, unknown>)) {
    const id = rawId.trim();
    if (!id || id.length > 64 || !/^[A-Za-z0-9._-]+$/.test(id) || id === "default") invalid(file, `providers.${rawId}`);
    const section = object(entry, file, `providers.${id}`, ["name", "adapter", "baseURL", "apiKey", "models"]);
    const name = section.name !== undefined ? string(section.name, file, `providers.${id}.name`) : id;
    const adapter: ProviderAdapterKind = section.adapter !== undefined
      ? (isProviderAdapterValue(section.adapter) ? section.adapter : invalid(file, `providers.${id}.adapter`))
      : "openai-completions";
    const baseURL = string(section.baseURL, file, `providers.${id}.baseURL`);
    try {
      if (!["https:", "http:"].includes(new URL(baseURL).protocol)) invalid(file, `providers.${id}.baseURL`);
    } catch {
      invalid(file, `providers.${id}.baseURL`);
    }
    let authKind: ProviderAuthKind = "none";
    let apiKeyEnv: string | undefined;
    if (section.apiKey !== undefined) {
      const key = object(section.apiKey, file, `providers.${id}.apiKey`, ["env", "stored", "none"]);
      if (Object.keys(key).length !== 1) invalid(file, `providers.${id}.apiKey`);
      if (key.env !== undefined) {
        const envName = string(key.env, file, `providers.${id}.apiKey.env`);
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(envName)) invalid(file, `providers.${id}.apiKey.env`);
        authKind = "env";
        apiKeyEnv = envName;
      } else if (key.stored !== undefined) {
        if (key.stored !== true) invalid(file, `providers.${id}.apiKey.stored`);
        authKind = "stored";
      } else {
        if (key.none !== true) invalid(file, `providers.${id}.apiKey.none`);
        authKind = "none";
      }
    }
    const models = section.models !== undefined ? parseModelPresets(section.models, file) : [];
    providers[id] = {
      id,
      name,
      adapter,
      baseURL,
      authKind,
      ...(apiKeyEnv ? { apiKeyEnv } : {}),
      models,
    };
  }
  return providers;
}

function parseModelSection(raw: unknown, file: string, prefix: string): Pick<ModelOverrideDefaults, "modelId" | "reasoningEffort" | "contextWindow" | "maxOutputTokens"> & { defaultProviderId?: string } {
  const model = object(raw, file, prefix, ["id", "provider", "reasoningEffort", "contextWindow", "maxOutputTokens"]);
  const result: Pick<ModelOverrideDefaults, "modelId" | "reasoningEffort" | "contextWindow" | "maxOutputTokens"> & { defaultProviderId?: string } = {};
  if (model.id !== undefined) result.modelId = string(model.id, file, `${prefix}.id`);
  if (model.provider !== undefined) {
    const providerId = string(model.provider, file, `${prefix}.provider`);
    if (!/^[A-Za-z0-9._-]+$/.test(providerId)) invalid(file, `${prefix}.provider`);
    result.defaultProviderId = providerId;
  }
  if (model.reasoningEffort !== undefined) {
    if (!isReasoningEffortValue(model.reasoningEffort)) invalid(file, `${prefix}.reasoningEffort (off / minimal / low / medium / high / xhigh)`);
    result.reasoningEffort = model.reasoningEffort;
  }
  if (model.contextWindow !== undefined) {
    if (typeof model.contextWindow !== "number" || !Number.isSafeInteger(model.contextWindow) || model.contextWindow <= 0) invalid(file, `${prefix}.contextWindow`);
    result.contextWindow = model.contextWindow;
  }
  if (model.maxOutputTokens !== undefined) {
    if (typeof model.maxOutputTokens !== "number" || !Number.isSafeInteger(model.maxOutputTokens) || model.maxOutputTokens <= 0) invalid(file, `${prefix}.maxOutputTokens`);
    result.maxOutputTokens = model.maxOutputTokens;
  }
  return result;
}

function parseModelPresets(raw: unknown, file: string): ModelPreset[] {
  if (!Array.isArray(raw)) invalid(file, "models");
  const presets: ModelPreset[] = [];
  for (let i = 0; i < raw.length; i++) {
    const entry = raw[i];
    if (typeof entry === "string") {
      presets.push({ id: string(entry, file, `models[${i}]`) });
      continue;
    }
    const item = object(entry, file, `models[${i}]`, ["id", "label", "reasoningEffort", "contextWindow", "maxOutputTokens", "cost"]);
    const id = string(item.id, file, `models[${i}].id`);
    const preset: {
      id: string;
      label?: string;
      reasoningEffort?: ReasoningEffort;
      contextWindow?: number;
      maxOutputTokens?: number;
      cost?: ModelCostRates;
    } = { id };
    if (item.label !== undefined) preset.label = string(item.label, file, `models[${i}].label`);
    if (item.reasoningEffort !== undefined) {
      if (!isReasoningEffortValue(item.reasoningEffort)) invalid(file, `models[${i}].reasoningEffort`);
      preset.reasoningEffort = item.reasoningEffort;
    }
    if (item.contextWindow !== undefined) {
      if (typeof item.contextWindow !== "number" || !Number.isSafeInteger(item.contextWindow) || item.contextWindow <= 0) invalid(file, `models[${i}].contextWindow`);
      preset.contextWindow = item.contextWindow;
    }
    if (item.maxOutputTokens !== undefined) {
      if (typeof item.maxOutputTokens !== "number" || !Number.isSafeInteger(item.maxOutputTokens) || item.maxOutputTokens <= 0) invalid(file, `models[${i}].maxOutputTokens`);
      preset.maxOutputTokens = item.maxOutputTokens;
    }
    if (item.cost !== undefined) {
      const costObj = object(item.cost, file, `models[${i}].cost`, ["input", "output", "cacheRead", "cacheWrite"]);
      if (typeof costObj.input !== "number" || !Number.isFinite(costObj.input) || costObj.input < 0) invalid(file, `models[${i}].cost.input`);
      if (typeof costObj.output !== "number" || !Number.isFinite(costObj.output) || costObj.output < 0) invalid(file, `models[${i}].cost.output`);
      if (costObj.cacheRead !== undefined && (typeof costObj.cacheRead !== "number" || !Number.isFinite(costObj.cacheRead) || costObj.cacheRead < 0)) invalid(file, `models[${i}].cost.cacheRead`);
      if (costObj.cacheWrite !== undefined && (typeof costObj.cacheWrite !== "number" || !Number.isFinite(costObj.cacheWrite) || costObj.cacheWrite < 0)) invalid(file, `models[${i}].cost.cacheWrite`);
      preset.cost = {
        input: costObj.input,
        output: costObj.output,
        ...(costObj.cacheRead !== undefined ? { cacheRead: costObj.cacheRead } : {}),
        ...(costObj.cacheWrite !== undefined ? { cacheWrite: costObj.cacheWrite } : {}),
      };
    }
    presets.push(preset);
  }
  return presets;
}

function parseProfiles(raw: unknown, file: string): Record<string, ConfigProfile> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) invalid(file, "profiles");
  const profiles: Record<string, ConfigProfile> = {};
  for (const [name, entry] of Object.entries(raw as Record<string, unknown>)) {
    const key = name.trim();
    if (!key || !/^[A-Za-z0-9._-]+$/.test(key)) invalid(file, `profiles.${name}`);
    const section = object(entry, file, `profiles.${key}`, ["model", "provider", "permissionMode", "interactionMode"]);
    const profile: {
      modelId?: string;
      reasoningEffort?: ReasoningEffort;
      contextWindow?: number;
      maxOutputTokens?: number;
      baseURL?: string;
      apiKeyEnv?: string;
      noAuth?: boolean;
      permissionMode?: PermissionMode;
      interactionMode?: InteractionMode;
    } = {};
    if (section.model !== undefined) Object.assign(profile, parseModelSection(section.model, file, `profiles.${key}.model`));
    if (section.provider !== undefined) Object.assign(profile, parseProviderSection(section.provider, file, `profiles.${key}.provider`));
    if (section.permissionMode !== undefined) {
      if (section.permissionMode !== "ask" && section.permissionMode !== "auto" && section.permissionMode !== "full") {
        invalid(file, `profiles.${key}.permissionMode`);
      }
      profile.permissionMode = section.permissionMode;
    }
    if (section.interactionMode !== undefined) {
      if (!isInteractionModeValue(section.interactionMode)) invalid(file, `profiles.${key}.interactionMode`);
      profile.interactionMode = section.interactionMode;
    }
    profiles[key] = profile;
  }
  return profiles;
}

function parseProviderSection(raw: unknown, file: string, prefix: string): Pick<ModelOverrideDefaults, "baseURL" | "apiKeyEnv" | "noAuth"> {
  const provider = object(raw, file, prefix, ["adapter", "options"]);
  const result: Pick<ModelOverrideDefaults, "baseURL" | "apiKeyEnv" | "noAuth"> = {};
  if (provider.adapter !== undefined && provider.adapter !== "openai-completions") invalid(file, `${prefix}.adapter (supported: openai-completions)`);
  if (provider.options !== undefined) {
    const options = object(provider.options, file, `${prefix}.options`, ["baseURL", "apiKey"]);
    if (options.baseURL !== undefined) {
      const baseURL = string(options.baseURL, file, `${prefix}.options.baseURL`);
      try { if (!["https:", "http:"].includes(new URL(baseURL).protocol)) invalid(file, `${prefix}.options.baseURL`); }
      catch { invalid(file, `${prefix}.options.baseURL`); }
      result.baseURL = baseURL;
    }
    if (options.apiKey !== undefined) {
      const key = object(options.apiKey, file, `${prefix}.options.apiKey`, ["env", "none"]);
      if (Object.keys(key).length !== 1) invalid(file, `${prefix}.options.apiKey`);
      if (key.env !== undefined) {
        const name = string(key.env, file, `${prefix}.options.apiKey.env`);
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) invalid(file, `${prefix}.options.apiKey.env`);
        result.apiKeyEnv = name;
        result.noAuth = false;
      } else {
        if (key.none !== true) invalid(file, `${prefix}.options.apiKey.none`);
        result.noAuth = true;
      }
    }
  }
  return result;
}

export function parseGlobalConfig(source: string, file: string): GlobalDefaults {
  let value: unknown;
  try {
    const document = parseDocument(source, { prettyErrors: false, uniqueKeys: true, stringKeys: true, merge: false });
    if (document.errors.length || document.warnings.length) throw new Error();
    value = document.toJS({ maxAliasCount: 0 });
  } catch {
    // Parser diagnostics may contain credentials or source excerpts.
    throw new ConfigurationError(`${file}: Invalid YAML. Check indentation, duplicate keys, or unsupported tags and aliases.`, { code: "INVALID_YAML", params: { file } });
  }
  if (value === null) return {};
  const root = object(value, file, "root", ["provider", "providers", "model", "models", "profiles", "context", "permissionMode", "permissions", "plugins", "interactionMode", "databasePath", "defaultWorkspace", "skills", "language", "memory", "personal", "onboardingDismissed"]);
  const defaults: GlobalDefaults = {};
  if (root.onboardingDismissed !== undefined) {
    if (typeof root.onboardingDismissed !== "boolean") invalid(file, "onboardingDismissed");
    defaults.onboardingDismissed = root.onboardingDismissed;
  }
  if (root.context !== undefined) {
    const context = object(root.context, file, "context", ["autoCompact"]);
    if (context.autoCompact !== undefined) {
      if (typeof context.autoCompact !== "boolean") invalid(file, "context.autoCompact");
      defaults.autoCompact = context.autoCompact;
    }
  }
  if (root.language !== undefined) {
    if (!isLanguagePreference(root.language)) invalid(file, "language (system / en / zh-CN)");
    defaults.language = root.language;
  }
  if (root.skills !== undefined) {
    const skills = object(root.skills, file, "skills", ["sharedDirectories", "claudeDirectories", "trustedProjects", "disabledNames"]);
    const settings = { ...defaultSkillsSettings };
    for (const field of ["sharedDirectories", "claudeDirectories"] as const) {
      if (skills[field] === undefined) continue;
      if (typeof skills[field] !== "boolean") invalid(file, `skills.${field}`);
      settings[field] = skills[field];
    }
    for (const field of ["trustedProjects", "disabledNames"] as const) {
      const entries = skills[field];
      if (entries === undefined) continue;
      if (!Array.isArray(entries) || entries.some(entry => typeof entry !== "string" || (field === "trustedProjects"
        ? !isAbsolute(entry) || entry.includes("\0") : entry.length > 64 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(entry)))) invalid(file, `skills.${field}`);
      settings[field] = [...entries];
    }
    defaults.skills = settings;
  }
  if (root.permissions !== undefined) {
    const permissions = object(root.permissions, file, "permissions", ["allow", "ask", "deny"]);
    const settings: { allow: string[]; ask: string[]; deny: string[] } = { allow: [], ask: [], deny: [] };
    for (const field of ["allow", "ask", "deny"] as const) {
      const entries = permissions[field];
      if (entries === undefined) continue;
      if (!Array.isArray(entries) || entries.length > 256 || entries.some(entry => !isSafePermissionRuleString(entry))) {
        invalid(file, `permissions.${field}`);
      }
      settings[field] = [...new Set(entries.map(entry => (entry as string).trim()))];
    }
    defaults.permissions = settings;
  }
  if (root.plugins !== undefined) {
    const rawPlugins = object(root.plugins, file, "plugins", ["disabled", "slots", "config", "trustedProjectDigests"]);
    const disabled: string[] = [];
    if (rawPlugins.disabled !== undefined) {
      if (!Array.isArray(rawPlugins.disabled) || rawPlugins.disabled.some(entry => typeof entry !== "string" || !entry.trim() || entry.length > 128 || entry.includes("\0"))) {
        invalid(file, "plugins.disabled");
      }
      disabled.push(...new Set(rawPlugins.disabled.map(entry => (entry as string).trim())));
    } else {
      disabled.push(...defaultPluginsSettings.disabled);
    }
    const slots: Partial<Record<KernelSingletonSlot, string>> = {};
    if (rawPlugins.slots !== undefined) {
      if (!rawPlugins.slots || typeof rawPlugins.slots !== "object" || Array.isArray(rawPlugins.slots)) {
        invalid(file, "plugins.slots");
      }
      for (const [slotKey, pluginId] of Object.entries(rawPlugins.slots as Record<string, unknown>)) {
        if (!ALLOWED_SINGLETON_SLOTS.has(slotKey) || typeof pluginId !== "string" || !pluginId.trim() || pluginId.length > 128) {
          invalid(file, `plugins.slots.${slotKey}`);
        }
        slots[slotKey as KernelSingletonSlot] = pluginId.trim();
      }
    }
    const pluginConfigMap: Record<string, JsonObject> = {};
    if (rawPlugins.config !== undefined) {
      if (!rawPlugins.config || typeof rawPlugins.config !== "object" || Array.isArray(rawPlugins.config)) {
        invalid(file, "plugins.config");
      }
      for (const [pluginId, cfg] of Object.entries(rawPlugins.config as Record<string, unknown>)) {
        if (!pluginId.trim() || !cfg || typeof cfg !== "object" || Array.isArray(cfg)) {
          invalid(file, `plugins.config.${pluginId}`);
        }
        pluginConfigMap[pluginId.trim()] = cfg as JsonObject;
      }
    }
    const trustedProjectDigests: Record<string, string> = {};
    if (rawPlugins.trustedProjectDigests !== undefined) {
      if (!rawPlugins.trustedProjectDigests || typeof rawPlugins.trustedProjectDigests !== "object" || Array.isArray(rawPlugins.trustedProjectDigests)) {
        invalid(file, "plugins.trustedProjectDigests");
      }
      for (const [projectPath, digest] of Object.entries(rawPlugins.trustedProjectDigests as Record<string, unknown>)) {
        if (!isAbsolute(projectPath) || projectPath.includes("\0") || typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest)) {
          invalid(file, `plugins.trustedProjectDigests.${projectPath}`);
        }
        trustedProjectDigests[projectPath] = digest;
      }
    }
    defaults.plugins = Object.freeze({
      disabled: Object.freeze(disabled),
      slots: Object.freeze(slots),
      config: Object.freeze(pluginConfigMap),
      trustedProjectDigests: Object.freeze(trustedProjectDigests),
    });
  }
  if (root.model !== undefined) Object.assign(defaults, parseModelSection(root.model, file, "model"));
  if (root.models !== undefined) defaults.models = parseModelPresets(root.models, file);
  if (root.providers !== undefined) defaults.providers = parseCustomProviders(root.providers, file);
  if (root.profiles !== undefined) defaults.profiles = parseProfiles(root.profiles, file);
  if (root.provider !== undefined) Object.assign(defaults, parseProviderSection(root.provider, file, "provider"));
  if (root.permissionMode !== undefined) {
    if (root.permissionMode !== "ask" && root.permissionMode !== "auto" && root.permissionMode !== "full") invalid(file, "permissionMode (ask / auto / full)");
    defaults.permissionMode = root.permissionMode;
  }
  if (root.interactionMode !== undefined) {
    if (!isInteractionModeValue(root.interactionMode)) invalid(file, "interactionMode (default / plan)");
    defaults.interactionMode = root.interactionMode;
  }
  if (root.databasePath !== undefined) defaults.databasePath = string(root.databasePath, file, "databasePath");
  if (root.defaultWorkspace !== undefined) {
    defaults.defaultWorkspace = string(root.defaultWorkspace, file, "defaultWorkspace");
    if (defaults.defaultWorkspace.includes("\0") || defaults.defaultWorkspace.length > 4096) invalid(file, "defaultWorkspace");
  }
  if (root.memory !== undefined) {
    const rawMemory = object(root.memory, file, "memory", ["enabled", "autoExtract", "autoDream", "maxIndexLines", "maxIndexBytes", "dream", "model", "provider"]);
    const memory: MemoryGlobalDefaults = { ...defaultMemorySettings };
    for (const field of ["enabled", "autoExtract", "autoDream"] as const) {
      if (rawMemory[field] === undefined) continue;
      if (typeof rawMemory[field] !== "boolean") invalid(file, `memory.${field}`);
      memory[field] = rawMemory[field];
    }
    if (rawMemory.maxIndexLines !== undefined) {
      if (typeof rawMemory.maxIndexLines !== "number" || !Number.isSafeInteger(rawMemory.maxIndexLines) || rawMemory.maxIndexLines < 20 || rawMemory.maxIndexLines > 2000) {
        invalid(file, "memory.maxIndexLines (20..2000)");
      }
      memory.maxIndexLines = rawMemory.maxIndexLines;
    }
    if (rawMemory.maxIndexBytes !== undefined) {
      if (typeof rawMemory.maxIndexBytes !== "number" || !Number.isSafeInteger(rawMemory.maxIndexBytes) || rawMemory.maxIndexBytes < 1024 || rawMemory.maxIndexBytes > 131072) {
        invalid(file, "memory.maxIndexBytes (1024..131072)");
      }
      memory.maxIndexBytes = rawMemory.maxIndexBytes;
    }
    if (rawMemory.dream !== undefined) {
      const dream = object(rawMemory.dream, file, "memory.dream", ["minIntervalHours", "minNewRollouts"]);
      if (dream.minIntervalHours !== undefined) {
        if (typeof dream.minIntervalHours !== "number" || !Number.isSafeInteger(dream.minIntervalHours) || dream.minIntervalHours < 1 || dream.minIntervalHours > 720) {
          invalid(file, "memory.dream.minIntervalHours (1..720)");
        }
        memory.dreamMinIntervalHours = dream.minIntervalHours;
      }
      if (dream.minNewRollouts !== undefined) {
        if (typeof dream.minNewRollouts !== "number" || !Number.isSafeInteger(dream.minNewRollouts) || dream.minNewRollouts < 1 || dream.minNewRollouts > 100) {
          invalid(file, "memory.dream.minNewRollouts (1..100)");
        }
        memory.dreamMinNewRollouts = dream.minNewRollouts;
      }
    }
    if (rawMemory.model !== undefined || rawMemory.provider !== undefined) {
      const modelCfg: ModelOverrideDefaults = {};
      if (rawMemory.model !== undefined) Object.assign(modelCfg, parseModelSection(rawMemory.model, file, "memory.model"));
      if (rawMemory.provider !== undefined) Object.assign(modelCfg, parseProviderSection(rawMemory.provider, file, "memory.provider"));
      memory.model = modelCfg;
    }
    defaults.memory = memory;
  }
  if (root.personal !== undefined) {
    const rawPersonal = object(root.personal, file, "personal", ["routerModel", "workerModel", "routerProvider", "workerProvider"]);
    const personal: PersonalGlobalDefaults = {};
    const parsePersonalRole = (
      modelRaw: unknown,
      providerRaw: unknown,
      modelPrefix: string,
      providerPrefix: string,
    ): PersonalModelOverride | undefined => {
      if (modelRaw === undefined && providerRaw === undefined) return undefined;
      const override: PersonalModelOverride = {};
      if (modelRaw !== undefined) {
        const parsed = parseModelSection(modelRaw, file, modelPrefix);
        if (parsed.modelId !== undefined) override.modelId = parsed.modelId;
        if (parsed.defaultProviderId !== undefined) override.providerId = parsed.defaultProviderId;
        if (parsed.reasoningEffort !== undefined) override.reasoningEffort = parsed.reasoningEffort;
        if (parsed.contextWindow !== undefined) override.contextWindow = parsed.contextWindow;
        if (parsed.maxOutputTokens !== undefined) override.maxOutputTokens = parsed.maxOutputTokens;
      }
      if (providerRaw !== undefined) {
        Object.assign(override, parseProviderSection(providerRaw, file, providerPrefix));
      }
      return override;
    };
    const routerModel = parsePersonalRole(rawPersonal.routerModel, rawPersonal.routerProvider, "personal.routerModel", "personal.routerProvider");
    const workerModel = parsePersonalRole(rawPersonal.workerModel, rawPersonal.workerProvider, "personal.workerModel", "personal.workerProvider");
    if (routerModel) personal.routerModel = routerModel;
    if (workerModel) personal.workerModel = workerModel;
    if (personal.routerModel || personal.workerModel) {
      defaults.personal = personal;
    }
  }
  return defaults;
}

async function readBounded(file: string, limit: number, missingIsEmpty = false): Promise<string> {
  try {
    const handle = await open(file, "r");
    try {
      if (!(await handle.stat()).isFile()) throw new ConfigurationError(`${file}: Expected a regular file.`, { code: "CONFIG_NOT_FILE", params: { file } });
      const buffer = Buffer.alloc(limit + 1);
      let size = 0;
      while (size < buffer.length) {
        const { bytesRead } = await handle.read(buffer, size, buffer.length - size, null);
        if (!bytesRead) break;
        size += bytesRead;
      }
      if (size > limit) throw new ConfigurationError(`${file}: File exceeds the ${limit / 1024} KiB limit.`, { code: "CONFIG_TOO_LARGE", params: { file, limit: limit / 1024 } });
      return new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, size));
    } finally { await handle.close(); }
  } catch (error) {
    if (missingIsEmpty && (error as NodeJS.ErrnoException).code === "ENOENT") return "";
    if (error instanceof ConfigurationError) throw error;
    throw new ConfigurationError(`${file}: Could not read file. Check file permissions and UTF-8 encoding.`, { code: "CONFIG_READ_FAILED", params: { file } });
  }
}

// Read display metadata without initializing files during an index request.
export async function readGlobalDefaults(directory: string): Promise<GlobalDefaults> {
  const file = join(directory, "config.yaml");
  return parseGlobalConfig(await readBounded(file, 64 * 1024, true), file);
}

export async function readGlobalConfig(directory: string): Promise<{
  defaults: GlobalDefaults; instructions: string; instructionsPath: string;
}> {
  const configPath = join(directory, "config.yaml");
  const instructionsPath = join(directory, "AGENTS.md");
  try {
    await mkdir(directory, { recursive: true });
    for (const [file, content] of [[configPath, template], [instructionsPath, ""]] as const) {
      try { await writeFile(file, content, { flag: "wx" }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    }
  } catch { throw new ConfigurationError(`${directory}: Could not initialize the global configuration directory. Check directory permissions.`, { code: "CONFIG_INIT_FAILED", params: { file: directory } }); }
  const defaults = parseGlobalConfig(await readBounded(configPath, 64 * 1024), configPath);
  const instructions = (await readBounded(instructionsPath, 32 * 1024)).trim();
  return { defaults, instructions, instructionsPath };
}

export async function updateSkillsSettings(directory: string, patch: SkillsSettingsPatch): Promise<SkillsSettings> {
  const configPath = join(directory, "config.yaml");
  await mkdir(directory, { recursive: true });
  try { await writeFile(configPath, template, { flag: "wx" }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  const source = await readBounded(configPath, 64 * 1024);
  const current = parseGlobalConfig(source, configPath).skills ?? defaultSkillsSettings;
  const next: SkillsSettings = {
    sharedDirectories: patch.sharedDirectories ?? current.sharedDirectories,
    claudeDirectories: patch.claudeDirectories ?? current.claudeDirectories,
    trustedProjects: [...new Set(patch.trustedProjects ?? current.trustedProjects)],
    disabledNames: [...new Set(patch.disabledNames ?? current.disabledNames)],
  };
  const doc = parseDocument(source || template, { prettyErrors: false, uniqueKeys: true, stringKeys: true, merge: false });
  if (doc.errors.length || doc.warnings.length) {
    throw new ConfigurationError(`${configPath}: Invalid YAML. Check indentation, duplicate keys, or unsupported tags and aliases.`, { code: "INVALID_YAML", params: { file: configPath } });
  }
  if (!doc.contents) doc.contents = parseDocument("{}").contents;
  doc.setIn(["skills", "sharedDirectories"], next.sharedDirectories);
  doc.setIn(["skills", "claudeDirectories"], next.claudeDirectories);
  doc.setIn(["skills", "trustedProjects"], [...next.trustedProjects]);
  doc.setIn(["skills", "disabledNames"], [...next.disabledNames]);
  const updated = doc.toString();
  // Validate the serialized output before touching config.yaml.
  const verified = parseGlobalConfig(updated, configPath).skills ?? defaultSkillsSettings;
  const temporary = `${configPath}.${randomUUID()}.tmp`;
  await writeFile(temporary, updated, { mode: 0o600 });
  await rename(temporary, configPath);
  return verified;
}

export async function updatePermissionsSettings(directory: string, patch: PermissionsSettingsPatch): Promise<PermissionsSettings> {
  const configPath = join(directory, "config.yaml");
  await mkdir(directory, { recursive: true });
  try { await writeFile(configPath, template, { flag: "wx" }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  const source = await readBounded(configPath, 64 * 1024);
  const current = parseGlobalConfig(source, configPath).permissions ?? defaultPermissionsSettings;
  const next: PermissionsSettings = {
    allow: [...new Set((patch.allow ?? current.allow).map(entry => entry.trim()).filter(Boolean))],
    ask: [...new Set((patch.ask ?? current.ask).map(entry => entry.trim()).filter(Boolean))],
    deny: [...new Set((patch.deny ?? current.deny).map(entry => entry.trim()).filter(Boolean))],
  };
  const doc = parseDocument(source || template, { prettyErrors: false, uniqueKeys: true, stringKeys: true, merge: false });
  if (doc.errors.length || doc.warnings.length) {
    throw new ConfigurationError(`${configPath}: Invalid YAML. Check indentation, duplicate keys, or unsupported tags and aliases.`, { code: "INVALID_YAML", params: { file: configPath } });
  }
  if (!doc.contents) doc.contents = parseDocument("{}").contents;
  doc.setIn(["permissions", "allow"], [...next.allow]);
  doc.setIn(["permissions", "ask"], [...next.ask]);
  doc.setIn(["permissions", "deny"], [...next.deny]);
  const updated = doc.toString();
  const verified = parseGlobalConfig(updated, configPath).permissions ?? defaultPermissionsSettings;
  const temporary = `${configPath}.${randomUUID()}.tmp`;
  await writeFile(temporary, updated, { mode: 0o600 });
  await rename(temporary, configPath);
  return verified;
}

export async function updateMemorySettings(directory: string, patch: MemoryGlobalSettingsPatch): Promise<MemoryGlobalDefaults> {
  const configPath = join(directory, "config.yaml");
  await mkdir(directory, { recursive: true });
  try { await writeFile(configPath, template, { flag: "wx" }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  const source = await readBounded(configPath, 64 * 1024);
  const current = parseGlobalConfig(source, configPath).memory ?? defaultMemorySettings;
  const doc = parseDocument(source || template, { prettyErrors: false, uniqueKeys: true, stringKeys: true, merge: false });
  if (doc.errors.length || doc.warnings.length) {
    throw new ConfigurationError(`${configPath}: Invalid YAML. Check indentation, duplicate keys, or unsupported tags and aliases.`, { code: "INVALID_YAML", params: { file: configPath } });
  }
  if (!doc.contents) doc.contents = parseDocument("{}").contents;
  doc.setIn(["memory", "enabled"], patch.enabled ?? current.enabled);
  if (patch.autoExtract !== undefined) doc.setIn(["memory", "autoExtract"], patch.autoExtract);
  if (patch.autoDream !== undefined) doc.setIn(["memory", "autoDream"], patch.autoDream);
  if (patch.maxIndexLines !== undefined) {
    if (patch.maxIndexLines === null) doc.deleteIn(["memory", "maxIndexLines"]);
    else doc.setIn(["memory", "maxIndexLines"], patch.maxIndexLines);
  }
  if (patch.maxIndexBytes !== undefined) {
    if (patch.maxIndexBytes === null) doc.deleteIn(["memory", "maxIndexBytes"]);
    else doc.setIn(["memory", "maxIndexBytes"], patch.maxIndexBytes);
  }
  if (patch.dreamMinIntervalHours !== undefined) {
    if (patch.dreamMinIntervalHours === null) doc.deleteIn(["memory", "dream", "minIntervalHours"]);
    else doc.setIn(["memory", "dream", "minIntervalHours"], patch.dreamMinIntervalHours);
  }
  if (patch.dreamMinNewRollouts !== undefined) {
    if (patch.dreamMinNewRollouts === null) doc.deleteIn(["memory", "dream", "minNewRollouts"]);
    else doc.setIn(["memory", "dream", "minNewRollouts"], patch.dreamMinNewRollouts);
  }
  const updated = doc.toString();
  const verified = parseGlobalConfig(updated, configPath).memory ?? defaultMemorySettings;
  const temporary = `${configPath}.${randomUUID()}.tmp`;
  await writeFile(temporary, updated, { mode: 0o600 });
  await rename(temporary, configPath);
  return verified;
}

function serializeModelPreset(preset: ModelPreset): Record<string, unknown> {
  return {
    id: preset.id,
    ...(preset.label ? { label: preset.label } : {}),
    ...(preset.reasoningEffort && preset.reasoningEffort !== "off" ? { reasoningEffort: preset.reasoningEffort } : {}),
    ...(preset.contextWindow ? { contextWindow: preset.contextWindow } : {}),
    ...(preset.maxOutputTokens ? { maxOutputTokens: preset.maxOutputTokens } : {}),
    ...(preset.cost ? { cost: preset.cost } : {}),
  };
}

function serializeCustomProvider(provider: CustomProviderConfig): Record<string, unknown> {
  const apiKey = provider.authKind === "env" && provider.apiKeyEnv
    ? { env: provider.apiKeyEnv }
    : provider.authKind === "stored"
      ? { stored: true }
      : { none: true };
  return {
    name: provider.name,
    adapter: provider.adapter,
    baseURL: provider.baseURL,
    apiKey,
    models: provider.models.map(serializeModelPreset),
  };
}

async function mutateGlobalConfig(
  directory: string,
  mutate: (doc: ReturnType<typeof parseDocument>, current: GlobalDefaults) => void,
): Promise<GlobalDefaults> {
  const configPath = join(directory, "config.yaml");
  await mkdir(directory, { recursive: true });
  try { await writeFile(configPath, template, { flag: "wx" }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  const source = await readBounded(configPath, 64 * 1024);
  const current = parseGlobalConfig(source, configPath);
  const doc = parseDocument(source || template, { prettyErrors: false, uniqueKeys: true, stringKeys: true, merge: false });
  if (doc.errors.length || doc.warnings.length) {
    throw new ConfigurationError(`${configPath}: Invalid YAML. Check indentation, duplicate keys, or unsupported tags and aliases.`, { code: "INVALID_YAML", params: { file: configPath } });
  }
  if (!doc.contents) doc.contents = parseDocument("{}").contents;
  mutate(doc, current);
  const updated = doc.toString();
  const verified = parseGlobalConfig(updated, configPath);
  const temporary = `${configPath}.${randomUUID()}.tmp`;
  await writeFile(temporary, updated, { mode: 0o600 });
  await rename(temporary, configPath);
  return verified;
}

export async function upsertCustomProviderConfig(
  directory: string,
  provider: CustomProviderConfig,
  setDefaultModelId?: string,
): Promise<GlobalDefaults> {
  return mutateGlobalConfig(directory, doc => {
    doc.setIn(["providers", provider.id], serializeCustomProvider(provider));
    if (setDefaultModelId) {
      doc.setIn(["model", "id"], setDefaultModelId);
      doc.setIn(["model", "provider"], provider.id);
    }
  });
}

export async function deleteCustomProviderConfig(directory: string, providerId: string): Promise<GlobalDefaults> {
  return mutateGlobalConfig(directory, (doc, current) => {
    doc.deleteIn(["providers", providerId]);
    if (current.defaultProviderId === providerId) {
      doc.deleteIn(["model", "provider"]);
    }
  });
}

export async function upsertProviderModelConfig(
  directory: string,
  providerId: string,
  model: ModelPreset,
): Promise<GlobalDefaults> {
  return mutateGlobalConfig(directory, (doc, current) => {
    if (providerId === "default") {
      const existing = current.models ?? [];
      const next = [...existing.filter(item => item.id !== model.id), model];
      doc.setIn(["models"], next.map(serializeModelPreset));
      return;
    }
    const provider = current.providers?.[providerId];
    if (!provider) {
      throw new ConfigurationError(`Unknown provider "${providerId}".`, { code: "PROVIDER_NOT_FOUND" });
    }
    const nextModels = [...provider.models.filter(item => item.id !== model.id), model];
    doc.setIn(["providers", providerId, "models"], nextModels.map(serializeModelPreset));
  });
}

export async function removeProviderModelConfig(
  directory: string,
  providerId: string,
  modelId: string,
): Promise<GlobalDefaults> {
  return mutateGlobalConfig(directory, (doc, current) => {
    if (providerId === "default") {
      const next = (current.models ?? []).filter(item => item.id !== modelId);
      doc.setIn(["models"], next.map(serializeModelPreset));
      return;
    }
    const provider = current.providers?.[providerId];
    if (!provider) {
      throw new ConfigurationError(`Unknown provider "${providerId}".`, { code: "PROVIDER_NOT_FOUND" });
    }
    const nextModels = provider.models.filter(item => item.id !== modelId);
    doc.setIn(["providers", providerId, "models"], nextModels.map(serializeModelPreset));
  });
}

export async function setDefaultModelConfig(
  directory: string,
  modelId: string,
  providerId?: string,
): Promise<GlobalDefaults> {
  return updateGlobalDefaultsConfig(directory, { modelId, providerId: providerId ?? null });
}

export interface GlobalDefaultsConfigPatch {
  readonly modelId?: string;
  readonly providerId?: string | null;
  readonly reasoningEffort?: ReasoningEffort;
  readonly permissionMode?: PermissionMode;
}

export async function updateGlobalDefaultsConfig(
  directory: string,
  patch: GlobalDefaultsConfigPatch,
): Promise<GlobalDefaults> {
  return mutateGlobalConfig(directory, doc => {
    if (patch.modelId !== undefined) {
      doc.setIn(["model", "id"], patch.modelId);
    }
    if (patch.providerId !== undefined) {
      if (patch.providerId && patch.providerId !== "default") {
        doc.setIn(["model", "provider"], patch.providerId);
      } else {
        doc.deleteIn(["model", "provider"]);
      }
    }
    if (patch.reasoningEffort !== undefined) {
      if (patch.reasoningEffort === "off") {
        doc.deleteIn(["model", "reasoningEffort"]);
        const modelNode = doc.getIn(["model"]);
        if (
          modelNode
          && typeof modelNode === "object"
          && "items" in modelNode
          && Array.isArray((modelNode as { items: unknown[] }).items)
          && (modelNode as { items: unknown[] }).items.length === 0
        ) {
          doc.deleteIn(["model"]);
        }
      } else {
        doc.setIn(["model", "reasoningEffort"], patch.reasoningEffort);
      }
    }
    if (patch.permissionMode !== undefined) {
      doc.setIn(["permissionMode"], patch.permissionMode);
    }
  });
}

export async function setOnboardingDismissed(directory: string, dismissed: boolean): Promise<GlobalDefaults> {
  return mutateGlobalConfig(directory, doc => {
    if (dismissed) {
      doc.setIn(["onboardingDismissed"], true);
    } else {
      doc.deleteIn(["onboardingDismissed"]);
    }
  });
}

export async function updatePluginsSettings(directory: string, patch: PluginsSettingsPatch): Promise<PluginsSettings> {
  const verified = await mutateGlobalConfig(directory, (doc, current) => {
    const base = current.plugins ?? defaultPluginsSettings;
    if (patch.disabled !== undefined) {
      const nextDisabled = [...new Set(patch.disabled.map(entry => entry.trim()).filter(Boolean))];
      doc.setIn(["plugins", "disabled"], nextDisabled);
    }
    if (patch.slots !== undefined) {
      const nextSlots: Record<string, string> = { ...base.slots };
      for (const [slot, pluginId] of Object.entries(patch.slots)) {
        if (pluginId === null || pluginId === undefined || !pluginId.trim()) {
          delete nextSlots[slot];
        } else {
          nextSlots[slot] = pluginId.trim();
        }
      }
      doc.setIn(["plugins", "slots"], nextSlots);
    }
    if (patch.config !== undefined) {
      const nextConfig: Record<string, JsonObject> = { ...base.config };
      for (const [pluginId, cfg] of Object.entries(patch.config)) {
        if (cfg === null || cfg === undefined) {
          delete nextConfig[pluginId];
        } else {
          nextConfig[pluginId] = cfg;
        }
      }
      doc.setIn(["plugins", "config"], nextConfig);
    }
    if (patch.trustedProjectDigests !== undefined) {
      const nextDigests: Record<string, string> = { ...base.trustedProjectDigests };
      for (const [projectPath, digest] of Object.entries(patch.trustedProjectDigests)) {
        if (digest === null || digest === undefined) {
          delete nextDigests[projectPath];
        } else {
          nextDigests[projectPath] = digest;
        }
      }
      doc.setIn(["plugins", "trustedProjectDigests"], nextDigests);
    }
  });
  return verified.plugins ?? defaultPluginsSettings;
}
