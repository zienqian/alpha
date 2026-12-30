import { mkdir, realpath, stat } from "node:fs/promises";
import { basename, isAbsolute } from "node:path";
import type { AppConfig } from "../config";
import { defaultWorkspacePath, globalConfigDirectory, readGlobalConfig, readGlobalDefaults } from "../global-config";
import { modelContext } from "../runtime/context-usage";
import { sessionNamespace } from "../runtime/create-runtime";
import type { createRegistry } from "./storage";
import { fail, jsonBody, requiredString } from "./security";

// Public project records never expose provider configuration or credentials.
function projectInfo(projectId: string, config: AppConfig, defaultProjectId?: string) {
  const modelId = config.modelId.trim();
  return { projectId, workspaceRoot: config.workspaceRoot,
    ...(projectId === defaultProjectId ? { isDefaultWorkspace: true } : {}),
    name: config.projectName || basename(config.workspaceRoot) || config.workspaceRoot,
    ...(modelId ? { defaultContext: modelContext(modelId, config.contextWindow) } : {}) };
}

function latestConfiguredProjectId(registry: Awaited<ReturnType<typeof createRegistry>>): string | undefined {
  const entries = [...registry.configs.entries()];
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry && entry[1].modelId.trim()) return entry[0];
  }
  return undefined;
}

async function defaultConfig(
  workspaceRoot: string,
  databasePath: string,
  configDirectory?: string,
  options?: { readonly allowMissingModel?: boolean },
): Promise<AppConfig> {
  const directory = configDirectory ?? globalConfigDirectory();
  const { defaults, instructions, instructionsPath } = await readGlobalConfig(directory);
  const modelId = process.env.ADK_MODEL?.trim() || defaults.modelId?.trim() || "";
  if (!modelId && !options?.allowMissingModel) return fail(409, "MODEL_REQUIRED");
  const auth = process.env.ADK_AUTH;
  if (auth && auth !== "none" && auth !== "api_key") return fail(400, "INVALID_AUTH");
  const customProvider = !process.env.ADK_BASE_URL && defaults.defaultProviderId
    ? defaults.providers?.[defaults.defaultProviderId]
    : undefined;
  const matchedModel = modelId
    ? (customProvider
      ? customProvider.models.find(item => item.id === modelId)
      : defaults.models?.find(item => item.id === modelId))
    : undefined;
  return { workspaceRoot, databasePath, configDirectory: directory, modelId,
    ...(customProvider ? { providerId: customProvider.id, adapter: customProvider.adapter } : {}),
    ...(defaults.reasoningEffort && defaults.reasoningEffort !== "off" ? { reasoningEffort: defaults.reasoningEffort } : {}),
    contextWindow: modelId ? (matchedModel?.contextWindow ?? (modelId === defaults.modelId ? defaults.contextWindow : undefined)) : undefined,
    maxOutputTokens: modelId ? (matchedModel?.maxOutputTokens ?? (modelId === defaults.modelId ? defaults.maxOutputTokens : undefined)) : undefined,
    autoCompact: defaults.autoCompact,
    baseURL: customProvider?.baseURL ?? process.env.ADK_BASE_URL ?? defaults.baseURL ?? "https://api.openai.com/v1",
    apiKeyEnv: customProvider?.apiKeyEnv ?? process.env.ADK_API_KEY_ENV ?? defaults.apiKeyEnv ?? "OPENAI_API_KEY",
    noAuth: customProvider
      ? customProvider.authKind === "none"
      : auth ? auth === "none" : process.env.ADK_API_KEY_ENV !== undefined ? false : defaults.noAuth ?? false,
    permissionMode: defaults.permissionMode ?? "ask", skills: defaults.skills, permissions: defaults.permissions, memory: defaults.memory, traceEnabled: process.env.ALPHACODE_TRACE !== "0",
    globalInstructions: instructions, globalInstructionsPath: instructionsPath };
}

export async function ensureDefaultProject(
  registry: Awaited<ReturnType<typeof createRegistry>>,
  databasePath: string,
  configDirectory?: string,
  options?: { readonly allowMissingModel?: boolean },
) {
  const directory = configDirectory ?? globalConfigDirectory();
  const { defaults } = await readGlobalConfig(directory);
  const path = defaultWorkspacePath(directory, defaults);
  const existingRoot = await realpath(path).catch(() => undefined);
  if (existingRoot) {
    const existingId = sessionNamespace(existingRoot);
    if (registry.configs.has(existingId)) return existingId;
  }
  const hasGlobalModel = Boolean(process.env.ADK_MODEL?.trim() || defaults.modelId?.trim());
  const sourceId = hasGlobalModel ? undefined : latestConfiguredProjectId(registry);
  const source = sourceId ? registry.configs.get(sourceId) : undefined;
  if (!source && !hasGlobalModel && !options?.allowMissingModel) return fail(409, "MODEL_REQUIRED");
  await mkdir(path, { recursive: true }).catch(() => fail(400, "DIRECTORY_UNAVAILABLE"));
  const workspaceRoot = await realpath(path).catch(() => fail(400, "DIRECTORY_UNAVAILABLE"));
  const id = sessionNamespace(workspaceRoot);
  if (registry.configs.has(id)) return id;
  const config = source ?? await defaultConfig(workspaceRoot, databasePath, directory, options);
  return registry.register({
    ...config,
    workspaceRoot,
    projectName: undefined,
    permissionMode: defaults.permissionMode ?? "ask",
    reasoningEffort: defaults.reasoningEffort && defaults.reasoningEffort !== "off" ? defaults.reasoningEffort : undefined,
  }, sourceId ? registry.credentials.get(sourceId) : undefined);
}

export function createProjectRoutes(
  registry: Awaited<ReturnType<typeof createRegistry>>,
  databasePath: string,
  changed: () => void,
  configDirectory?: string,
) {
  return async (request: Request) => {
    const directory = configDirectory ?? globalConfigDirectory();
    if (request.method === "GET") {
      const path = defaultWorkspacePath(directory, await readGlobalDefaults(directory).catch(() => ({})));
      const defaultProjectId = sessionNamespace(await realpath(path).catch(() => path));
      return Response.json({ projects: [...registry.configs].map(([id, config]) => projectInfo(id, config, defaultProjectId)) });
    }
    if (request.method !== "POST") return fail(405, "METHOD_NOT_ALLOWED");
    const body = await jsonBody(request);
    const name = requiredString(body, "name", 100).trim();
    const path = requiredString(body, "workspaceRoot", 4096).trim();
    if (!isAbsolute(path) || path.includes("\0")) return fail(400, "INVALID_DIRECTORY");
    const workspaceRoot = await realpath(path).catch(() => fail(400, "DIRECTORY_UNAVAILABLE"));
    if (!(await stat(workspaceRoot).catch(() => fail(400, "DIRECTORY_UNAVAILABLE"))).isDirectory()) return fail(400, "INVALID_DIRECTORY");
    const id = sessionNamespace(workspaceRoot);
    const existing = registry.configs.get(id);
    if (existing) return Response.json({ project: projectInfo(id, existing) });
    const defaults = await readGlobalDefaults(directory);
    const explicitSourceId = body.sourceProjectId === undefined ? undefined : requiredString(body, "sourceProjectId", 100);
    if (explicitSourceId && !registry.configs.has(explicitSourceId)) return fail(404, "PROJECT_NOT_FOUND");
    const hasGlobalModel = Boolean(process.env.ADK_MODEL?.trim() || defaults.modelId?.trim());
    const explicitSource = explicitSourceId ? registry.configs.get(explicitSourceId) : undefined;
    const sourceId = explicitSource?.modelId.trim()
      ? explicitSourceId
      : (hasGlobalModel ? undefined : latestConfiguredProjectId(registry));
    const source = sourceId ? registry.configs.get(sourceId) : undefined;
    const config = source ?? await defaultConfig(workspaceRoot, databasePath, directory, { allowMissingModel: true });
    const registered: AppConfig = {
      ...config,
      workspaceRoot,
      projectName: name,
      permissionMode: defaults.permissionMode ?? "ask",
      reasoningEffort: defaults.reasoningEffort && defaults.reasoningEffort !== "off" ? defaults.reasoningEffort : undefined,
    };
    const projectId = await registry.register(registered, sourceId ? registry.credentials.get(sourceId) : undefined);
    changed();
    return Response.json({ project: projectInfo(projectId, registered) }, { status: 201 });
  };
}
