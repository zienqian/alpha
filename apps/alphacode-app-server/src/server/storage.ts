import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, rename, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { createSqliteSessionStore } from "@alpha/session/sqlite";
import type { SessionInfo } from "./protocol";
import type { AppConfig } from "../config";
import type { GlobalDefaults, GlobalDefaultsConfigPatch } from "../global-config";
import { sessionNamespace } from "../runtime/create-runtime";
import { modelContext } from "../runtime/context-usage";
import type { SessionWorktree } from "../runtime/session-worktree";

export async function serverPaths(databasePath: string) {
  await mkdir(dirname(resolve(databasePath)), { recursive: true });
  const resolved = await realpath(databasePath).catch(() => realpath(dirname(resolve(databasePath))).then(parent => join(parent, basename(databasePath))));
  const database = process.platform === "win32" ? resolved.toLowerCase() : resolved;
  const directory = join(dirname(database), `.${basename(database)}.server`);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  return { database, directory, descriptor: join(directory, "server.json") };
}

export async function writeJson(path: string, data: unknown) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify(data), { mode: 0o600 });
  await rename(temporary, path);
}

export async function readJson<T>(path: string): Promise<T | undefined> {
  try { return JSON.parse(await readFile(path, "utf8")) as T; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
}

export const digest = (value: string) => createHash("sha256").update(value).digest("hex");

export async function createRegistry(databasePath: string, directory: string) {
  const file = join(directory, "projects.json");
  const worktreesFile = join(directory, "worktrees.json");
  const configs = new Map(Object.entries(await readJson<Record<string, AppConfig>>(file) ?? {}));
  const worktrees = new Map(Object.entries(await readJson<Record<string, SessionWorktree>>(worktreesFile) ?? {}));
  const credentials = new Map<string, string | undefined>();
  const store = await createSqliteSessionStore({ filename: databasePath });
  let writing = Promise.resolve();
  return {
    store,
    configs,
    worktrees,
    credentials,
    getWorktree(sessionId: string): SessionWorktree | undefined {
      return worktrees.get(sessionId);
    },
    async setWorktree(sessionId: string, worktree: SessionWorktree) {
      writing = writing.catch(() => undefined).then(async () => {
        await writeJson(worktreesFile, { ...Object.fromEntries(worktrees), [sessionId]: worktree });
        worktrees.set(sessionId, worktree);
      });
      await writing;
    },
    async deleteWorktree(sessionId: string) {
      if (!worktrees.has(sessionId)) return;
      writing = writing.catch(() => undefined).then(async () => {
        worktrees.delete(sessionId);
        await writeJson(worktreesFile, Object.fromEntries(worktrees));
      });
      await writing;
    },
    async register(input: AppConfig, credential?: string) {
      const workspaceRoot = await realpath(input.workspaceRoot);
      if (!(await stat(workspaceRoot)).isDirectory()) throw Object.assign(new Error("INVALID_DIRECTORY"), { status: 400, code: "INVALID_DIRECTORY" });
      const projectId = sessionNamespace(workspaceRoot);
      const config: AppConfig = {
        workspaceRoot, databasePath, configDirectory: input.configDirectory,
        projectName: input.projectName ?? configs.get(projectId)?.projectName,
        modelId: input.modelId, providerId: input.providerId, adapter: input.adapter,
        baseURL: input.baseURL, apiKeyEnv: input.apiKeyEnv, noAuth: input.noAuth,
        reasoningEffort: input.reasoningEffort, interactionMode: input.interactionMode,
        contextWindow: input.contextWindow,
        maxOutputTokens: input.maxOutputTokens, autoCompact: input.autoCompact,
        permissionMode: input.permissionMode, skills: input.skills, permissions: input.permissions, memory: input.memory,
        traceEnabled: input.traceEnabled,
        globalInstructions: input.globalInstructions, globalInstructionsPath: input.globalInstructionsPath,
      };
      writing = writing.catch(() => undefined).then(async () => {
        await writeJson(file, { ...Object.fromEntries(configs), [projectId]: config });
        configs.set(projectId, config);
        credentials.set(projectId, credential);
      });
      await writing;
      return projectId;
    },
    async unregister(projectId: string) {
      writing = writing.catch(() => undefined).then(async () => {
        const next = Object.fromEntries(configs);
        delete next[projectId];
        await writeJson(file, next);
        configs.delete(projectId);
        credentials.delete(projectId);
      });
      await writing;
    },
    async updateSkills(skills: NonNullable<AppConfig["skills"]>) {
      writing = writing.catch(() => undefined).then(async () => {
        for (const [projectId, config] of configs) {
          configs.set(projectId, { ...config, skills });
        }
        await writeJson(file, Object.fromEntries(configs));
      });
      await writing;
    },
    async updatePermissions(permissions: NonNullable<AppConfig["permissions"]>) {
      writing = writing.catch(() => undefined).then(async () => {
        for (const [projectId, config] of configs) {
          configs.set(projectId, { ...config, permissions });
        }
        await writeJson(file, Object.fromEntries(configs));
      });
      await writing;
    },
    async updateDefaultModel(modelId: string, providerId?: string) {
      writing = writing.catch(() => undefined).then(async () => {
        for (const [projectId, config] of configs) {
          const nextConfig: AppConfig = {
            ...config,
            modelId,
            providerId: providerId || undefined,
          };
          configs.set(projectId, nextConfig);
        }
        await writeJson(file, Object.fromEntries(configs));
      });
      await writing;
    },
    async updateGlobalDefaults(patch: GlobalDefaultsConfigPatch) {
      writing = writing.catch(() => undefined).then(async () => {
        for (const [projectId, config] of configs) {
          const nextConfig: AppConfig = {
            ...config,
            ...(patch.modelId !== undefined ? { modelId: patch.modelId } : {}),
            ...(patch.providerId !== undefined ? { providerId: patch.providerId || undefined } : {}),
            ...(patch.reasoningEffort !== undefined
              ? { reasoningEffort: patch.reasoningEffort === "off" ? undefined : patch.reasoningEffort }
              : {}),
            ...(patch.permissionMode !== undefined ? { permissionMode: patch.permissionMode } : {}),
          };
          configs.set(projectId, nextConfig);
        }
        await writeJson(file, Object.fromEntries(configs));
      });
      await writing;
    },
    async clearDeletedProvider(providerId: string) {
      writing = writing.catch(() => undefined).then(async () => {
        let dirty = false;
        for (const [projectId, config] of configs) {
          if (config.providerId === providerId) {
            const nextConfig: AppConfig = { ...config, providerId: undefined };
            configs.set(projectId, nextConfig);
            dirty = true;
          }
        }
        if (dirty) await writeJson(file, Object.fromEntries(configs));
      });
      await writing;
    },
    async syncGlobalDefaults(
      defaults: GlobalDefaults,
      syncOptions?: {
        readonly configDirectory?: string;
        readonly syncPermissionMode?: boolean;
        readonly syncPermissions?: boolean;
        readonly clearRemovedReasoningEffort?: boolean;
      },
    ): Promise<boolean> {
      let changedAny = false;
      writing = writing.catch(() => undefined).then(async () => {
        if (configs.size === 0) return;
        const normalizeDir = (value: string) => {
          const normalized = resolve(value);
          return process.platform === "win32" ? normalized.toLowerCase() : normalized;
        };
        const expectedConfigDir = syncOptions?.configDirectory ? normalizeDir(syncOptions.configDirectory) : undefined;
        const customProvider = defaults.defaultProviderId
          ? defaults.providers?.[defaults.defaultProviderId]
          : undefined;
        const configuredModelId = defaults.modelId?.trim() || undefined;
        const matchedModel = configuredModelId
          ? (customProvider
              ? customProvider.models.find(item => item.id === configuredModelId)
              : defaults.models?.find(item => item.id === configuredModelId))
          : undefined;
        const nextContextWindow = matchedModel?.contextWindow ?? defaults.contextWindow;
        const nextMaxOutputTokens = matchedModel?.maxOutputTokens ?? defaults.maxOutputTokens;

        for (const [projectId, config] of configs) {
          if (expectedConfigDir && config.configDirectory && normalizeDir(config.configDirectory) !== expectedConfigDir) {
            continue;
          }
          const nextConfig: AppConfig = { ...config };

          if (configuredModelId) {
            nextConfig.modelId = configuredModelId;
            if (customProvider) {
              nextConfig.providerId = customProvider.id;
            } else {
              delete nextConfig.providerId;
            }
            if (defaults.baseURL !== undefined) {
              nextConfig.baseURL = defaults.baseURL;
              nextConfig.adapter = "openai-completions";
            }
            if (defaults.apiKeyEnv !== undefined) nextConfig.apiKeyEnv = defaults.apiKeyEnv;
            if (defaults.noAuth !== undefined) nextConfig.noAuth = defaults.noAuth;
            if (nextContextWindow !== undefined) nextConfig.contextWindow = nextContextWindow;
            else delete nextConfig.contextWindow;
            if (nextMaxOutputTokens !== undefined) nextConfig.maxOutputTokens = nextMaxOutputTokens;
            else delete nextConfig.maxOutputTokens;
          } else {
            if (config.providerId && !defaults.providers?.[config.providerId]) {
              delete nextConfig.providerId;
            }
            if (defaults.baseURL !== undefined) nextConfig.baseURL = defaults.baseURL;
            if (defaults.apiKeyEnv !== undefined) nextConfig.apiKeyEnv = defaults.apiKeyEnv;
            if (defaults.noAuth !== undefined) nextConfig.noAuth = defaults.noAuth;
          }

          if (defaults.reasoningEffort !== undefined) {
            if (defaults.reasoningEffort === "off") delete nextConfig.reasoningEffort;
            else nextConfig.reasoningEffort = defaults.reasoningEffort;
          } else if (syncOptions?.clearRemovedReasoningEffort) {
            delete nextConfig.reasoningEffort;
          }

          if (syncOptions?.syncPermissionMode && defaults.permissionMode !== undefined) {
            nextConfig.permissionMode = defaults.permissionMode;
          }

          if (syncOptions?.syncPermissions && defaults.permissions !== undefined) {
            nextConfig.permissions = defaults.permissions;
          }

          if (JSON.stringify(nextConfig) !== JSON.stringify(config)) {
            configs.set(projectId, nextConfig);
            changedAny = true;
          }
        }
        if (changedAny) await writeJson(file, Object.fromEntries(configs));
      });
      await writing;
      return changedAny;
    },
    async list(): Promise<SessionInfo[]> {
      const sessions: SessionInfo[] = [];
      for (const [projectId, config] of configs) {
        let cursor: string | undefined;
        do {
          const page = await store.list(projectId, { cursor, limit: 100 });
          for (const item of page.items) {
            const worktree = worktrees.get(item.id);
            sessions.push({
              id: item.id,
              projectId,
              workspaceRoot: worktree && !worktree.cleanedUpAt ? worktree.path : config.workspaceRoot,
              defaultContext: config.modelId.trim() ? modelContext(config.modelId, config.contextWindow) : undefined,
              title: item.title,
              createdAt: item.createdAt,
              updatedAt: item.updatedAt,
              status: item.status,
              ...(worktree ? { worktree } : {}),
            });
          }
          cursor = page.cursor;
        } while (cursor);
      }
      return sessions.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
    },
    async find(id: string) {
      for (const [projectId, config] of configs) {
        if (await store.read({ namespace: projectId, id })) return { projectId, config };
      }
      return undefined;
    },
    async close() { await writing.catch(() => undefined); await store.close(); },
  };
}
