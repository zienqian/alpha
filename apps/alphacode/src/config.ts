import { resolveCliLocale } from "./i18n/preferences";
import { parseCliArgs, parseMaxBudgetUsd, parseMaxTurns, resolveInitialPrompt, type ParsedCliArgs } from "./cli-args";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { ConfigurationError } from "@alpha/alphacode-app-server/errors";
import { readGlobalConfig, type GlobalDefaults } from "@alpha/alphacode-app-server/settings";

export { ConfigurationError } from "@alpha/alphacode-app-server/errors";
export type { AppConfig } from "@alpha/alphacode-app-server/config";
import type { AppConfig } from "@alpha/alphacode-app-server/config";

function expandHome(path: string): string {
  return path === "~" ? homedir() : /^~[/\\]/.test(path) ? join(homedir(), path.slice(2)) : path;
}

function configDirectory(env: Record<string, string | undefined>, cwd: string): string {
  return resolve(cwd, expandHome(env.ALPHACODE_HOME?.trim() || join(homedir(), ".alphacode")));
}

export interface CliLaunchContext {
  readonly config: AppConfig;
  readonly parsed: ParsedCliArgs;
  readonly initialPrompt?: string;
}

function buildConfig(
  env: Record<string, string | undefined>,
  parsed: ParsedCliArgs,
  workspaceArg: string | undefined,
  cwd: string,
  defaults: GlobalDefaults,
  rawArgs: readonly string[],
): AppConfig {
  const locale = resolveCliLocale(env, rawArgs, defaults.language);
  const directory = configDirectory(env, cwd);
  const profileName = parsed.profile ?? (env.ALPHACODE_PROFILE?.trim() || undefined);
  const selectedProfile = profileName ? defaults.profiles?.[profileName] : undefined;
  if (profileName && !selectedProfile) {
    throw new ConfigurationError(`Unknown profile "${profileName}" in ${join(directory, "config.yaml")}.`, {
      code: "PROFILE_NOT_FOUND",
      params: { profile: profileName, file: join(directory, "config.yaml") },
    });
  }
  const defaultProvider = !parsed.baseURL && !env.ADK_BASE_URL && !selectedProfile && defaults.defaultProviderId
    ? defaults.providers?.[defaults.defaultProviderId]
    : undefined;
  const effectiveDefaultModelId = selectedProfile?.modelId ?? defaults.modelId;
  const effectiveContextWindow = selectedProfile?.contextWindow ?? defaults.contextWindow;
  const effectiveMaxOutputTokens = selectedProfile?.maxOutputTokens ?? defaults.maxOutputTokens;
  const modelId = parsed.model ?? (env.ADK_MODEL !== undefined ? env.ADK_MODEL.trim() : effectiveDefaultModelId);
  if (!modelId) throw new ConfigurationError(`Set ADK_MODEL or model.id in ${join(directory, "config.yaml")}.`, { code: "MODEL_REQUIRED", params: { file: join(directory, "config.yaml") } });
  if (env.ADK_AUTH && env.ADK_AUTH !== "none" && env.ADK_AUTH !== "api_key") {
    throw new ConfigurationError("ADK_AUTH must be none or api_key. Set the API key in the environment variable named by ADK_API_KEY_ENV.", { code: "INVALID_AUTH" });
  }
  const permissionMode = parsed.permission ?? env.ALPHACODE_PERMISSION ?? selectedProfile?.permissionMode ?? defaults.permissionMode ?? "ask";
  if (permissionMode !== "ask" && permissionMode !== "auto" && permissionMode !== "full") {
    throw new ConfigurationError("ALPHACODE_PERMISSION must be ask, auto, or full.", { code: "INVALID_PERMISSION" });
  }
  const envEffort = env.ALPHACODE_EFFORT?.trim().toLowerCase();
  if (envEffort && !["off", "minimal", "low", "medium", "high", "xhigh"].includes(envEffort)) {
    throw new ConfigurationError("ALPHACODE_EFFORT must be off, minimal, low, medium, high, or xhigh.", { code: "INVALID_REASONING_EFFORT" });
  }
  const reasoningEffort = parsed.reasoningEffort
    ?? (envEffort as AppConfig["reasoningEffort"])
    ?? selectedProfile?.reasoningEffort
    ?? defaults.reasoningEffort;
  const interactionMode = parsed.plan
    ? "plan"
    : parsed.command === "review" && permissionMode !== "full"
      ? "plan"
      : (selectedProfile?.interactionMode ?? defaults.interactionMode);
  const envMaxTurnsRaw = env.ALPHACODE_MAX_TURNS?.trim();
  const maxModelCalls = parsed.maxTurns ?? (envMaxTurnsRaw ? parseMaxTurns(envMaxTurnsRaw) : undefined);
  const envMaxBudgetRaw = env.ALPHACODE_MAX_BUDGET_USD?.trim();
  const maxBudgetUsd = parsed.maxBudgetUsd ?? (envMaxBudgetRaw ? parseMaxBudgetUsd(envMaxBudgetRaw) : undefined);
  const noAuth = env.ADK_AUTH ? env.ADK_AUTH === "none"
    : env.ADK_API_KEY_ENV !== undefined ? false
      : selectedProfile?.noAuth ?? (defaultProvider ? defaultProvider.authKind === "none" : (defaults.noAuth ?? false));
  const matchesConfiguredModel = effectiveDefaultModelId !== undefined && modelId === effectiveDefaultModelId;
  const matchedPreset = defaultProvider?.models.find(item => item.id === modelId)
    ?? defaults.models?.find(item => item.id === modelId);
  const sessionId = parsed.sessionId ?? (env.ALPHACODE_SESSION?.trim() || undefined);
  return {
    language: locale.preference,
    workspaceRoot: resolve(cwd, expandHome(workspaceArg ?? env.ALPHACODE_WORKSPACE ?? cwd)),
    databasePath: env.ALPHACODE_DB !== undefined ? resolve(cwd, expandHome(env.ALPHACODE_DB))
      : resolve(directory, expandHome(defaults.databasePath ?? "sessions.db")),
    modelId,
    ...(defaultProvider ? { providerId: defaultProvider.id, adapter: defaultProvider.adapter } : {}),
    ...(defaults.models?.length ? { presetModels: defaults.models } : {}),
    ...(reasoningEffort && reasoningEffort !== "off" ? { reasoningEffort } : {}),
    ...(interactionMode && interactionMode !== "default" ? { interactionMode } : {}),
    contextWindow: matchesConfiguredModel ? effectiveContextWindow : matchedPreset?.contextWindow,
    maxOutputTokens: matchesConfiguredModel ? effectiveMaxOutputTokens : matchedPreset?.maxOutputTokens,
    ...(maxModelCalls !== undefined ? { maxModelCalls } : {}),
    ...(maxBudgetUsd !== undefined ? { maxBudgetUsd } : {}),
    autoCompact: defaults.autoCompact,
    baseURL: parsed.baseURL ?? env.ADK_BASE_URL ?? selectedProfile?.baseURL ?? defaultProvider?.baseURL ?? defaults.baseURL ?? "https://api.openai.com/v1",
    apiKeyEnv: env.ADK_API_KEY_ENV ?? selectedProfile?.apiKeyEnv ?? defaultProvider?.apiKeyEnv ?? defaults.apiKeyEnv ?? "OPENAI_API_KEY",
    noAuth,
    traceEnabled: env.ALPHACODE_TRACE !== "0",
    permissionMode,
    skills: defaults.skills,
    permissions: defaults.permissions,
    plugins: defaults.plugins,
    ...(profileName ? { profile: profileName } : {}),
    ...(parsed.ephemeralPlugins.length > 0 ? { ephemeralPlugins: parsed.ephemeralPlugins } : {}),
    memory: defaults.memory,
    configDirectory: directory,
    ...(sessionId ? { sessionId } : {}),
  };
}

export async function loadCliContext(
  env: Record<string, string | undefined> = process.env,
  args: readonly string[] = process.argv.slice(2),
  cwd = process.cwd(),
): Promise<CliLaunchContext> {
  const parsed = parseCliArgs(args);
  const { workspaceArg, initialPrompt } = resolveInitialPrompt(parsed, cwd);
  const directory = configDirectory(env, cwd);
  const global = await readGlobalConfig(directory);
  return {
    parsed,
    initialPrompt,
    config: {
      ...buildConfig(env, parsed, workspaceArg, cwd, global.defaults, args),
      globalInstructions: global.instructions,
      globalInstructionsPath: global.instructionsPath,
    },
  };
}

export async function loadConfig(
  env: Record<string, string | undefined> = process.env,
  args: readonly string[] = process.argv.slice(2),
  cwd = process.cwd(),
): Promise<AppConfig> {
  const directory = configDirectory(env, cwd);
  const global = await readGlobalConfig(directory);
  return {
    ...readConfig(env, args, cwd, global.defaults),
    globalInstructions: global.instructions,
    globalInstructionsPath: global.instructionsPath,
  };
}

export function readConfig(
  env: Record<string, string | undefined> = process.env,
  args: readonly string[] = process.argv.slice(2),
  cwd = process.cwd(),
  defaults: GlobalDefaults = {},
): AppConfig {
  const parsed = parseCliArgs(args);
  let workspaceArg = parsed.cd;
  if (!workspaceArg && parsed.command === "chat") {
    if (parsed.positional.length > 1) {
      throw new ConfigurationError("Usage: alphacode [options] [prompt | workspace]", { code: "CLI_USAGE" });
    }
    workspaceArg = parsed.positional[0];
  }
  return buildConfig(env, parsed, workspaceArg, cwd, defaults, args);
}
