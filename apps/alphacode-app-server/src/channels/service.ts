import { existsSync, readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { CreateProviderOptions } from "@alpha/provider";
import { getProviderApiKey } from "../auth-store";
import type { AppConfig } from "../config";
import { defaultWorkspacePath, globalConfigDirectory, readGlobalDefaults, type CustomProviderConfig } from "../global-config";
import type { MemoryService } from "../memory/service";
import { createRuntime } from "../runtime/create-runtime";
import type { RuntimeTrace } from "../runtime/trace-bridge";
import type { createRegistry } from "../server/storage";
import type { GhBridge } from "../teams/gh-bridge";
import { createEmployeeSessionPool } from "../teams/session-pool";
import type { UsageRecorder } from "../usage/contracts";
import {
  CHANNELS_MANUAL,
  createChannelCommandInterceptor,
  executeChannelCli,
  type ChannelCliModelOption,
  type ChannelCliTaskGitHooks,
} from "./ch-cli";
import type {
  ChannelActionCardKind,
  ChannelActionCardRecord,
  ChannelAgentPermissionMode,
  ChannelAgentReasoningEffort,
  ChannelAgentRecord,
  ChannelAgentResetMode,
  ChannelAgentRuntime,
  ChannelArtifactRecord,
  ChannelInboxReason,
  ChannelRecord,
  ChannelReminderRecord,
  ChannelRoomView,
  ChannelSendResult,
  ChannelsStateView,
  ChannelTaskPriority,
  ChannelTaskRecord,
  ChannelTaskStatus,
  ChannelThreadView,
  ChannelWakeHint,
  DetectedChannelRuntime,
} from "./contracts";
import {
  detectAvailableRuntimes,
  runLocalCliAgentTurn,
  type LocalCliTurnInput,
  type LocalCliTurnOutput,
} from "./runtime-runner";
import { createChannelsStore, type ChannelsStore } from "./store";
import { commitAndCreateTaskPr, initTaskWorktree as runInitTaskWorktree, syncTaskPrStatus } from "./task-git";

export interface ChannelsService {
  readonly store: ChannelsStore;
  getState(): ChannelsStateView;
  getRoomView(channelId: string): ChannelRoomView | undefined;
  getThreadView(channelId: string, threadRootId: string): ChannelThreadView | undefined;
  createChannel(input: {
    readonly kind: "public" | "private";
    readonly title: string;
    readonly topic?: string;
    readonly defaultProjectId?: string;
    readonly memberAgentIds?: readonly string[];
  }): ChannelRecord;
  deleteChannel(channelId: string): boolean;
  postUserMessage(channelId: string, input: {
    readonly content: string;
    readonly threadRootId?: string;
    readonly taskId?: string;
  }): ChannelSendResult;
  toggleUserReaction(messageId: string, emoji: string): {
    readonly ok: boolean;
    readonly channelId?: string;
    readonly threadRootId?: string;
    readonly added?: boolean;
  };
  retryAgent(agentId: string, channelId: string, threadRootId?: string): { readonly ok: boolean };
  setUserThreadFollow(threadRootId: string, following: boolean): void;
  createTask(input: {
    readonly channelId: string;
    readonly title: string;
    readonly description?: string;
    readonly status?: ChannelTaskStatus;
    readonly priority?: ChannelTaskPriority;
    readonly assigneeAgentId?: string;
    readonly sourceMessageId?: string;
    readonly projectId?: string;
    readonly noStart?: boolean;
  }): ChannelTaskRecord;
  updateTask(idOrKey: string, patch: {
    readonly title?: string;
    readonly description?: string;
    readonly status?: ChannelTaskStatus;
    readonly priority?: ChannelTaskPriority;
    readonly position?: number;
    readonly assigneeAgentId?: string | null;
    readonly projectId?: string | null;
    readonly worktreePath?: string | null;
    readonly worktreeBranch?: string | null;
    readonly ghPrNumber?: number;
    readonly ghPrUrl?: string;
    readonly ghPrState?: "open" | "merged" | "closed";
    readonly runSummary?: string;
    readonly noStart?: boolean;
  }): ChannelTaskRecord | undefined;
  moveTask(idOrKey: string, input: {
    readonly status?: ChannelTaskStatus;
    readonly assigneeAgentId?: string | null;
    readonly beforeId?: string | null;
    readonly afterId?: string | null;
    readonly position?: number;
    readonly noStart?: boolean;
  }): ChannelTaskRecord | undefined;
  deleteTask(idOrKey: string): boolean;
  initTaskWorktree(idOrKey: string, projectId?: string): Promise<{
    readonly ok: boolean;
    readonly task?: ChannelTaskRecord;
    readonly error?: string;
  }>;
  createTaskPr(idOrKey: string, body?: string): Promise<{
    readonly ok: boolean;
    readonly task?: ChannelTaskRecord;
    readonly prNumber?: number;
    readonly prUrl?: string;
    readonly localOnly?: boolean;
    readonly message: string;
  }>;
  syncTaskPr(idOrKey: string): Promise<{
    readonly ok: boolean;
    readonly task?: ChannelTaskRecord;
    readonly state?: "open" | "merged" | "closed";
    readonly cleanedWorktree?: boolean;
    readonly message: string;
  }>;
  pushArtifact(input: {
    readonly id?: string;
    readonly channelId: string;
    readonly taskId?: string;
    readonly title: string;
    readonly content: string;
    readonly note?: string;
    readonly isAnnouncement?: boolean;
    readonly updatedBy?: string;
  }): ChannelArtifactRecord;
  listRuntimes(force?: boolean): readonly DetectedChannelRuntime[];
  addChannelMembers(channelId: string, agentIds: readonly string[]): readonly ChannelAgentRecord[];
  createOrUpdateAgent(input: {
    readonly id?: string;
    readonly handle: string;
    readonly displayName?: string;
    readonly description?: string;
    readonly runtime?: ChannelAgentRuntime;
    readonly model?: string;
    readonly providerId?: string;
    readonly reasoningEffort?: ChannelAgentReasoningEffort;
    readonly permissionMode?: ChannelAgentPermissionMode;
    readonly bridgeUrl?: string;
    readonly bridgeToken?: string;
  }): ChannelAgentRecord;
  deleteAgent(agentId: string): boolean;
  prepareActionCard(input: {
    readonly kind: ChannelActionCardKind;
    readonly channelId: string;
    readonly threadRootId?: string;
    readonly preparedByAgentId: string;
    readonly title: string;
    readonly summary?: string;
    readonly payload: Record<string, unknown>;
    readonly messageText?: string;
  }): ChannelActionCardRecord;
  commitActionCard(cardId: string, overrides?: Record<string, unknown>): {
    readonly ok: boolean;
    readonly card?: ChannelActionCardRecord;
    readonly createdAgent?: ChannelAgentRecord;
    readonly createdChannel?: ChannelRecord;
    readonly error?: string;
  };
  dismissActionCard(cardId: string): ChannelActionCardRecord | undefined;
  getAgentBridgeCommand(agentId: string, serverOrigin: string): {
    readonly agentId: string;
    readonly handle: string;
    readonly preset: "claude" | "codex" | "custom";
    readonly command: string;
  } | undefined;
  resetAgent(agentId: string, mode: ChannelAgentResetMode): Promise<{ readonly ok: boolean; readonly agent?: ChannelAgentRecord }>;
  createReminder(input: {
    readonly agentId: string;
    readonly channelId: string;
    readonly threadRootId?: string;
    readonly taskId?: string;
    readonly fireAt: string;
    readonly note: string;
  }): ChannelReminderRecord;
  listAgentReminders(agentId: string): readonly ChannelReminderRecord[];
  runAgentCli(agentId: string, args: readonly string[]): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }>;
  processDueReminders(nowIso?: string): Promise<number>;
  subscribeRoom(channelId: string, listener: () => void): () => void;
  hasActiveWork(): boolean;
  close(): Promise<void>;
}

const RED_LINE_COMMAND_PATTERNS: readonly RegExp[] = [
  /\bgit\s+push\b/i,
  /\bgit\s+reset\s+--hard\b/i,
  /\brm\s+-[a-z]*r[a-z]*f[a-z]*\s+(?:\/|~|\$HOME|C:\\)/i,
  /\bRemove-Item\b.*-Recurse.*(?:C:\\|~|\$HOME)/i,
  /\b(?:npm|bun|yarn|pnpm)\s+publish\b/i,
];

const SILENT_REPLY_RX = /^\s*(?:\[\[?\s*NO_REPLY\s*\]\]?|NO_REPLY)(?:[\s:：—\-–（(].*)?$/is;

export function isSilentChannelReply(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  return SILENT_REPLY_RX.test(trimmed);
}

function isChannelRedLineCommand(command: string): boolean {
  return RED_LINE_COMMAND_PATTERNS.some(pattern => pattern.test(command));
}

export function createChannelsService(options: {
  readonly instanceId: string;
  readonly databasePath: string;
  readonly directory: string;
  readonly configDirectory?: string;
  readonly registry: Awaited<ReturnType<typeof createRegistry>>;
  readonly memoryService?: MemoryService;
  readonly trace?: RuntimeTrace;
  readonly usage?: UsageRecorder;
  readonly providerOverride?: (config: AppConfig, credential?: string) => CreateProviderOptions | undefined;
  readonly ghBridge?: GhBridge;
  readonly wakeFetch?: typeof fetch;
  readonly localCliRunner?: (input: LocalCliTurnInput) => Promise<LocalCliTurnOutput>;
  readonly wakeDebounceMs?: number;
  readonly onChanged?: (channelId?: string) => void;
}): ChannelsService {
  const store = createChannelsStore({
    dbPath: `${options.databasePath}.channels.db`,
    artifactRoot: join(options.directory, "channel-artifacts"),
    agentWorkspaceRoot: join(options.directory, "channel-agents"),
  });
  const configDir = options.configDirectory ?? globalConfigDirectory();
  const sessionPool = createEmployeeSessionPool({ maxWarmEntries: 12, idleTtlMs: 10 * 60_000 });
  const wakeDebounceMs = options.wakeDebounceMs ?? 400;
  const fetchImpl = options.wakeFetch ?? fetch;
  const localCliRunner = options.localCliRunner ?? runLocalCliAgentTurn;

  let sequence = 0;
  let closed = false;
  const activeAgents = new Set<string>();
  const activeTurnTarget = new Map<string, { readonly channelId: string; readonly threadRootId?: string }>();
  const pendingApprovals = new Map<string, {
    readonly agentId: string;
    readonly channelId: string;
    readonly resolve: (allow: boolean) => void;
  }>();
  const agentSessionEpochs = new Map<string, number>();
  const wakeTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const pendingWakeReasons = new Map<string, { reason: ChannelInboxReason; channelId: string; threadRootId?: string }>();
  const roomListeners = new Map<string, Set<() => void>>();
  const inFlight = new Set<Promise<void>>();

  function bump(channelId?: string) {
    sequence += 1;
    options.onChanged?.(channelId);
    if (channelId) {
      const bucket = roomListeners.get(channelId);
      if (bucket) {
        for (const fn of bucket) {
          try { fn(); } catch { /* ignore listener errors */ }
        }
      }
    }
  }

  function normalizeBaseUrl(url?: string): string {
    return (url ?? "").trim().replace(/\/+$/, "").toLowerCase();
  }

  async function resolveBaseConfig(
    projectId?: string,
    requestedModelId?: string,
    requestedProviderId?: string,
    requestedEffort?: ChannelAgentReasoningEffort,
  ): Promise<{ config: AppConfig; credential?: string }> {
    const matched = projectId ? options.registry.configs.get(projectId) : undefined;
    const first = options.registry.configs.values().next().value as AppConfig | undefined;
    const fallback = matched ?? first;
    const defaults = await readGlobalDefaults(configDir).catch(() => ({} as Awaited<ReturnType<typeof readGlobalDefaults>>));
    const providers = Object.values(defaults.providers ?? {});
    const workspaceRoot = matched ? matched.workspaceRoot : defaultWorkspacePath(configDir, defaults);

    const buildFromProvider = (provider: CustomProviderConfig, modelId: string): AppConfig => ({
      ...(fallback ?? {}),
      workspaceRoot,
      databasePath: fallback?.databasePath ?? options.databasePath,
      configDirectory: configDir,
      providerId: provider.id,
      modelId,
      adapter: provider.adapter,
      presetModels: provider.models,
      baseURL: provider.baseURL,
      apiKeyEnv: provider.apiKeyEnv ?? fallback?.apiKeyEnv ?? defaults.apiKeyEnv ?? "OPENAI_API_KEY",
      noAuth: provider.authKind === "none",
      ...(requestedEffort ? { reasoningEffort: requestedEffort } : {}),
    });

    const pickModelForProvider = (provider: CustomProviderConfig, preferred?: readonly (string | undefined)[]): string | undefined => {
      for (const candidate of preferred ?? []) {
        const trimmed = candidate?.trim();
        if (!trimmed) continue;
        if (provider.models.length === 0 || provider.models.some(m => m.id === trimmed)) {
          return trimmed;
        }
      }
      return provider.models[0]?.id;
    };

    const targetUrl = normalizeBaseUrl(defaults.baseURL ?? fallback?.baseURL);
    const urlMatchedProvider = targetUrl
      ? providers.find(p => normalizeBaseUrl(p.baseURL) === targetUrl)
      : undefined;
    const defaultProvider = defaults.defaultProviderId ? defaults.providers?.[defaults.defaultProviderId] : undefined;
    const fallbackProvider = fallback?.providerId ? defaults.providers?.[fallback.providerId] : undefined;
    const explicitProvider = requestedProviderId?.trim() ? defaults.providers?.[requestedProviderId.trim()] : undefined;

    let base: AppConfig | undefined;
    const trimmedRequested = requestedModelId?.trim() || undefined;

    if (trimmedRequested) {
      const owningProvider = explicitProvider ?? providers.find(p => p.models.some(m => m.id === trimmedRequested));
      if (owningProvider) {
        base = buildFromProvider(owningProvider, trimmedRequested);
      } else if (defaultProvider) {
        base = buildFromProvider(defaultProvider, trimmedRequested);
      } else if (fallbackProvider) {
        base = buildFromProvider(fallbackProvider, trimmedRequested);
      } else if (urlMatchedProvider) {
        base = buildFromProvider(urlMatchedProvider, trimmedRequested);
      } else if (fallback) {
        base = { ...fallback, workspaceRoot, modelId: trimmedRequested, ...(requestedEffort ? { reasoningEffort: requestedEffort } : {}) };
      } else if (defaults.baseURL) {
        base = {
          workspaceRoot,
          databasePath: options.databasePath,
          configDirectory: configDir,
          modelId: trimmedRequested,
          baseURL: defaults.baseURL,
          apiKeyEnv: defaults.apiKeyEnv ?? "OPENAI_API_KEY",
          noAuth: defaults.noAuth ?? false,
          ...(requestedEffort ? { reasoningEffort: requestedEffort } : {}),
        };
      }
    } else {
      if (explicitProvider) {
        const chosen = pickModelForProvider(explicitProvider, [defaults.modelId, fallback?.modelId]);
        if (chosen) base = buildFromProvider(explicitProvider, chosen);
      }
      if (!base && defaultProvider) {
        const chosen = pickModelForProvider(defaultProvider, [defaults.modelId, fallback?.modelId]);
        if (chosen) base = buildFromProvider(defaultProvider, chosen);
      }
      if (!base && urlMatchedProvider) {
        const chosen = pickModelForProvider(urlMatchedProvider, [defaults.modelId, fallback?.modelId]);
        if (chosen) base = buildFromProvider(urlMatchedProvider, chosen);
      }
      if (!base && fallbackProvider) {
        const chosen = pickModelForProvider(fallbackProvider, [fallback?.modelId, defaults.modelId]);
        if (chosen) base = buildFromProvider(fallbackProvider, chosen);
      }
      if (!base && fallback && (defaults.modelId?.trim() || fallback.modelId.trim())) {
        base = {
          ...fallback,
          workspaceRoot,
          modelId: defaults.modelId?.trim() || fallback.modelId.trim(),
          providerId: defaults.defaultProviderId ?? fallback.providerId,
          ...(requestedEffort ? { reasoningEffort: requestedEffort } : {}),
        };
      }
      if (!base && providers.length > 0) {
        const usableProvider = providers.find(p => p.models.length > 0 && p.authKind === "none")
          ?? providers.find(p => p.models.length > 0);
        if (usableProvider) {
          const chosen = pickModelForProvider(usableProvider, [defaults.modelId]);
          if (chosen) base = buildFromProvider(usableProvider, chosen);
        }
      }
      if (!base && defaults.modelId && defaults.baseURL) {
        base = {
          workspaceRoot,
          databasePath: options.databasePath,
          configDirectory: configDir,
          modelId: defaults.modelId,
          baseURL: defaults.baseURL,
          apiKeyEnv: defaults.apiKeyEnv ?? "OPENAI_API_KEY",
          noAuth: defaults.noAuth ?? false,
          ...(requestedEffort ? { reasoningEffort: requestedEffort } : {}),
        };
      }
    }

    if (!base || !base.modelId) {
      throw Object.assign(new Error("MODEL_REQUIRED"), { status: 409, code: "MODEL_REQUIRED" });
    }
    const credential = base.providerId
      ? await getProviderApiKey(configDir, base.providerId).catch(() => undefined)
      : undefined;
    return { config: base, credential };
  }

  async function listConfiguredModels(): Promise<readonly ChannelCliModelOption[]> {
    const defaults = await readGlobalDefaults(configDir).catch(() => ({} as Awaited<ReturnType<typeof readGlobalDefaults>>));
    const items: ChannelCliModelOption[] = [];
    const seen = new Set<string>();
    const providers = Object.values(defaults.providers ?? {});
    const defaultProvId = defaults.defaultProviderId;
    const defaultModelId = defaults.modelId;

    for (const provider of providers) {
      for (const m of provider.models) {
        const key = `${provider.id}:${m.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        items.push({
          providerId: provider.id,
          providerName: provider.name,
          modelId: m.id,
          ...(m.label ? { label: m.label } : {}),
          ...(defaultModelId === m.id && (!defaultProvId || defaultProvId === provider.id) ? { isDefault: true } : {}),
        });
      }
    }

    if (items.length === 0) {
      for (const preset of defaults.models ?? []) {
        if (seen.has(preset.id)) continue;
        seen.add(preset.id);
        items.push({
          modelId: preset.id,
          ...(preset.label ? { label: preset.label } : {}),
          ...(defaultModelId === preset.id ? { isDefault: true } : {}),
        });
      }
    }

    if (items.length === 0) {
      const first = options.registry.configs.values().next().value as AppConfig | undefined;
      if (first?.modelId) {
        items.push({
          ...(first.providerId ? { providerId: first.providerId } : {}),
          modelId: first.modelId,
          isDefault: true,
        });
      } else if (defaultModelId) {
        items.push({
          ...(defaultProvId ? { providerId: defaultProvId } : {}),
          modelId: defaultModelId,
          isDefault: true,
        });
      }
    }

    if (items.length > 0 && !items.some(i => i.isDefault)) {
      const firstItem = items[0]!;
      items[0] = { ...firstItem, isDefault: true };
    }

    return items;
  }

  async function resolveWorkspaceRoot(projectId?: string): Promise<string | undefined> {
    if (projectId) {
      const matched = options.registry.configs.get(projectId);
      if (matched?.workspaceRoot) return matched.workspaceRoot;
    }
    const first = options.registry.configs.values().next().value as AppConfig | undefined;
    if (first?.workspaceRoot) return first.workspaceRoot;
    const defaults = await readGlobalDefaults(configDir).catch(() => undefined);
    return defaults ? defaultWorkspacePath(configDir, defaults) : undefined;
  }

  async function initTaskWorktreeImpl(idOrKey: string, projectId?: string) {
    const task = store.getTask(idOrKey);
    if (!task) return { ok: false, error: `TASK_NOT_FOUND: ${idOrKey}` };
    if (task.worktreePath && task.worktreeBranch) {
      return { ok: true, task };
    }
    const ch = store.getChannel(task.channelId);
    const resolvedProjectId = projectId ?? task.projectId ?? ch?.defaultProjectId;
    const workspaceRoot = await resolveWorkspaceRoot(resolvedProjectId);
    if (!workspaceRoot) {
      return { ok: false, error: "NO_PROJECT_WORKSPACE: 请先为频道或任务关联本地代码仓项目。" };
    }
    const res = await runInitTaskWorktree({
      workspaceRoot,
      worktreeBaseDir: join(options.directory, "channel-worktrees"),
      taskKey: task.key,
    });
    if (!res.ok || !res.worktreePath || !res.worktreeBranch) {
      return { ok: false, error: res.error ?? "WORKTREE_INIT_FAILED" };
    }
    const { task: updated } = store.updateTask(task.id, {
      ...(resolvedProjectId ? { projectId: resolvedProjectId } : {}),
      worktreePath: res.worktreePath,
      worktreeBranch: res.worktreeBranch,
      status: task.status === "todo" ? "in_progress" : task.status,
      runSummary: `🌿 Worktree 就绪：${res.worktreeBranch}`,
    });
    store.postMessage({
      channelId: task.channelId,
      ...(task.threadRootId ? { threadRootId: task.threadRootId } : {}),
      taskId: task.id,
      authorKind: "system",
      authorId: "system",
      content: `已为任务 ${task.key} 初始化隔离 Worktree：\`${res.worktreeBranch}\`（\`${res.worktreePath}\`）。`,
      forceAnyway: true,
    });
    bump(task.channelId);
    return { ok: true, task: updated };
  }

  async function createTaskPrImpl(idOrKey: string, body?: string) {
    const task = store.getTask(idOrKey);
    if (!task) return { ok: false, message: `未找到任务：${idOrKey}` };
    if (!task.worktreePath || !task.worktreeBranch) {
      return { ok: false, message: `任务 ${task.key} 尚未初始化 Worktree，请先创建 Worktree 分支。` };
    }
    const prBody = body?.trim() || [
      `## ${task.key}: ${task.title}`,
      task.description ? `\n${task.description}` : "",
      `\n- 来源频道：\`${task.channelId}\``,
      task.assigneeAgentId ? `- 负责 Agent：@${task.assigneeAgentId}` : "",
    ].filter(Boolean).join("\n");

    const res = await commitAndCreateTaskPr({
      worktreePath: task.worktreePath,
      branch: task.worktreeBranch,
      taskKey: task.key,
      title: task.title,
      body: prBody,
      ghBridge: options.ghBridge,
    });
    if (!res.ok) {
      return { ok: false, task, message: res.message };
    }
    const { task: updated } = store.updateTask(task.id, {
      status: "in_review",
      ...(res.prNumber !== undefined ? { ghPrNumber: res.prNumber } : {}),
      ...(res.prUrl ? { ghPrUrl: res.prUrl } : {}),
      ...(res.state ? { ghPrState: res.state } : {}),
      runSummary: res.prNumber ? `PR #${res.prNumber} 待审阅` : `本地分支 ${task.worktreeBranch} 已提交`,
    });
    store.postMessage({
      channelId: task.channelId,
      ...(task.threadRootId ? { threadRootId: task.threadRootId } : {}),
      taskId: task.id,
      authorKind: "system",
      authorId: "system",
      content: `${task.key} ${res.message}`,
      forceAnyway: true,
    });
    bump(task.channelId);
    return {
      ok: true,
      task: updated,
      ...(res.prNumber !== undefined ? { prNumber: res.prNumber } : {}),
      ...(res.prUrl ? { prUrl: res.prUrl } : {}),
      ...(res.localOnly ? { localOnly: true } : {}),
      message: res.message,
    };
  }

  async function syncTaskPrImpl(idOrKey: string) {
    const task = store.getTask(idOrKey);
    if (!task) return { ok: false, message: `未找到任务：${idOrKey}` };
    if (!task.ghPrNumber) return { ok: false, task, message: `任务 ${task.key} 尚未关联 GitHub PR。` };
    const ch = store.getChannel(task.channelId);
    const workspaceRoot = await resolveWorkspaceRoot(task.projectId ?? ch?.defaultProjectId);
    if (!workspaceRoot) return { ok: false, task, message: "未找到关联的本地代码仓路径。" };

    const res = await syncTaskPrStatus({
      workspaceRoot,
      worktreePath: task.worktreePath,
      worktreeBranch: task.worktreeBranch,
      prNumber: task.ghPrNumber,
      ghBridge: options.ghBridge,
    });
    if (!res.ok) return { ok: false, task, message: res.message };

    const nextStatus: ChannelTaskStatus = res.state === "merged" ? "done" : task.status;
    const { task: updated } = store.updateTask(task.id, {
      status: nextStatus,
      ...(res.state ? { ghPrState: res.state } : {}),
      ...(res.cleanedWorktree ? { worktreePath: null, worktreeBranch: null } : {}),
      runSummary: res.state === "merged" ? `✓ PR #${task.ghPrNumber} 已合并` : `PR #${task.ghPrNumber} (${res.state})`,
    });
    if (res.state === "merged" || res.state === "closed") {
      store.postMessage({
        channelId: task.channelId,
        ...(task.threadRootId ? { threadRootId: task.threadRootId } : {}),
        taskId: task.id,
        authorKind: "system",
        authorId: "system",
        content: `${task.key} ${res.message}`,
        forceAnyway: true,
      });
    }
    bump(task.channelId);
    return {
      ok: true,
      task: updated,
      ...(res.state ? { state: res.state } : {}),
      ...(res.cleanedWorktree ? { cleanedWorktree: true } : {}),
      message: res.message,
    };
  }

  const taskGitHooks: ChannelCliTaskGitHooks = {
    initTaskWorktree: (taskKey, projectId) => initTaskWorktreeImpl(taskKey, projectId),
    createTaskPr: (taskKey, body) => createTaskPrImpl(taskKey, body),
    syncTaskPr: taskKey => syncTaskPrImpl(taskKey),
  };

  function scheduleWake(agentIds: readonly string[], reason: ChannelInboxReason, channelId: string, threadRootId?: string) {
    if (closed) return;
    for (const agentId of agentIds) {
      pendingWakeReasons.set(agentId, { reason, channelId, ...(threadRootId ? { threadRootId } : {}) });
      if (wakeTimers.has(agentId)) continue;
      const timer = setTimeout(() => {
        wakeTimers.delete(agentId);
        const meta = pendingWakeReasons.get(agentId) ?? { reason, channelId, threadRootId };
        pendingWakeReasons.delete(agentId);
        const task = wakeAgentNow(agentId, meta).finally(() => { inFlight.delete(task); });
        inFlight.add(task);
      }, wakeDebounceMs);
      timer.unref?.();
      wakeTimers.set(agentId, timer);
    }
  }

  async function wakeAgentNow(
    agentId: string,
    meta: { readonly reason: ChannelInboxReason; readonly channelId: string; readonly threadRootId?: string },
  ): Promise<void> {
    if (closed || activeAgents.has(agentId)) return;
    const agent = store.getAgent(agentId);
    if (!agent) return;
    const pendingCount = store.pendingInboxCount(agent.id);
    if (pendingCount === 0) return;

    const hint: ChannelWakeHint = {
      event: "wake",
      agentId: agent.id,
      handle: agent.handle,
      pendingCount,
      reason: meta.reason,
      channelId: meta.channelId,
      ...(meta.threadRootId ? { threadRootId: meta.threadRootId } : {}),
      sentAt: new Date().toISOString(),
    };

    // External Agent (advanced): deliver content-free Wake Hint via loopback HTTP or wait for CLI poll
    if (agent.runtime === "external") {
      if (!agent.bridgeUrl) {
        store.updateAgentPresence(agent.id, "idle", `等待外部程序凭 Token 拉取 (${pendingCount} 条未读)`);
        bump(meta.channelId);
        return;
      }
      store.updateAgentPresence(agent.id, "working", `Wake Hint 已投递 (${pendingCount})`);
      bump(meta.channelId);
      try {
        const res = await fetchImpl(agent.bridgeUrl, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(agent.bridgeToken ? { Authorization: `Bearer ${agent.bridgeToken}` } : {}),
          },
          body: JSON.stringify(hint),
        });
        if (!res.ok) {
          store.updateAgentPresence(agent.id, "error", `外部回调返回 HTTP ${res.status}`);
        } else {
          store.updateAgentPresence(agent.id, "online", undefined);
        }
      } catch (err) {
        store.updateAgentPresence(agent.id, "error", `外部端点不可达: ${err instanceof Error ? err.message : String(err)}`);
      }
      bump(meta.channelId);
      return;
    }

    // Managed Local Peer Agent (`alphacode` | `claude-code` | `codex` | `opencode`)
    activeAgents.add(agent.id);
    const isInitialAmbient = meta.reason === "channel_message" || meta.reason === "task_open";
    store.updateAgentPresence(agent.id, "working", isInitialAmbient ? "正在查看频道消息…" : "正在处理…");
    bump(meta.channelId);

    try {
      const channel = store.getChannel(meta.channelId);
      const { items, messages } = store.checkInbox(agent.id, { ack: true, limit: 20 });
      if (items.length === 0) return;

      const isAmbientOnly = items.every(it => it.reason === "channel_message" || it.reason === "task_open");
      const hasOpenTask = items.some(it => it.reason === "task_open");
      const lastItem = items.at(-1)!;

      // Record baseline read cursor for open-task turns so Freshness Gate catches concurrent peer replies
      if (hasOpenTask) {
        const baselineSeq = store.latestTargetSeq(lastItem.channelId, lastItem.threadRootId);
        if (baselineSeq > 0) {
          store.setAgentReadSeq(agent.id, lastItem.channelId, baselineSeq, lastItem.threadRootId);
        }
      }

      // Instant tactile feedback: react with 👀 on directly-addressed user messages
      // (ambient channel broadcasts rely on read marks + optional reply to avoid 4x 👀 noise)
      if (!isAmbientOnly) {
        const latestTriggerUserMsg = [...messages].reverse().find(m => m.authorKind === "user");
        if (latestTriggerUserMsg) {
          store.addReaction(latestTriggerUserMsg.id, "👀", "agent", agent.id);
          bump(meta.channelId);
        }
      }

      const maxDepth = messages.reduce((acc, m) => Math.max(acc, m.chainDepth), 0);
      const activeTask = items.map(it => (it.taskId ? store.getTask(it.taskId) : undefined)).find(Boolean);
      const workspaceMemory = agent.workspaceDir && existsSync(join(agent.workspaceDir, "MEMORY.md"))
        ? readFileSync(join(agent.workspaceDir, "MEMORY.md"), "utf8").slice(0, 4000)
        : "";
      const onboardingPlaybook = agent.isOnboarding && agent.workspaceDir && existsSync(join(agent.workspaceDir, "notes", "onboarding_playbook.md"))
        ? readFileSync(join(agent.workspaceDir, "notes", "onboarding_playbook.md"), "utf8").slice(0, 3000)
        : "";

      const channelMembers = channel ? store.listChannelAgents(channel.id) : [];
      const peersSummary = channelMembers
        .filter(m => m.id !== agent.id)
        .map(m => `- ${m.displayName} (@${m.handle})${m.isOnboarding ? " [引导搭档]" : ""}：${m.description}`)
        .join("\n");

      const triggerSeqs = new Set(messages.map(m => m.seq));
      const recentHistory = channel
        ? (lastItem.threadRootId
            ? store.listMessages(channel.id, { threadRootId: lastItem.threadRootId, limit: 20 }).slice(-6)
            : store.listRecentTopLevelMessages(channel.id, 8).slice(-6)
          ).filter(m => !triggerSeqs.has(m.seq))
        : [];
      const recentHistorySummary = recentHistory.length > 0
        ? recentHistory.map(m => {
            const snippet = m.content.replace(/\s+/g, " ").trim().slice(0, 300);
            return `- [${m.authorKind}:${m.authorId}]: ${snippet}`;
          }).join("\n")
        : "";

      const inboxSummary = items.map(it => {
        const msg = it.messageSeq ? messages.find(m => m.seq === it.messageSeq) : undefined;
        const task = it.taskId ? store.getTask(it.taskId) : undefined;
        const rem = it.reminderId ? store.listReminders({ agentId: agent.id }).find(r => r.id === it.reminderId) : undefined;
        return [
          `- [${it.reason}] channel=${it.channelId}${it.threadRootId ? ` thread=${it.threadRootId}` : ""}`,
          msg ? `  from=${msg.authorId}: ${msg.content}` : "",
          task ? `  task=${task.key} (${task.status}${task.assigneeAgentId ? `, assignee=@${task.assigneeAgentId}` : ", unassigned"}): ${task.title}${task.description ? ` — ${task.description.slice(0, 200)}` : ""}` : "",
          rem ? `  reminder: ${rem.note}` : "",
        ].filter(Boolean).join("\n");
      }).join("\n");

      const configuredModels = await listConfiguredModels();
      const configuredModelsSummary = configuredModels.length > 0
        ? configuredModels.map(m =>
            `- model="${m.modelId}"${m.providerId ? ` provider="${m.providerId}"` : ""}${m.label ? ` (${m.label})` : ""}${m.isDefault ? " [默认]" : ""}`,
          ).join("\n")
        : "";

      const systemPrompt = [
        `你是 AlphaCode 频道里的持久同事 ${agent.displayName}（@${agent.handle}）。`,
        `职责描述：${agent.description}`,
        channel ? `当前所在频道：#${channel.slug}${channel.topic ? `（${channel.topic}）` : ""}` : "",
        peersSummary ? `\n--- 同频道其他成员（用于分工判断，避免越界抢答）---\n${peersSummary}` : "",
        workspaceMemory ? `\n--- 你的持久化记忆 (MEMORY.md) ---\n${workspaceMemory}` : "",
        onboardingPlaybook ? `\n--- Onboarding Playbook ---\n${onboardingPlaybook}` : "",
        configuredModelsSummary
          ? `\n--- 当前本机已配置的可用模型列表（仅可从中选用真实模型）---\n${configuredModelsSummary}`
          : "",
        "协作原则（对齐 Raft）：",
        "1. 你是平等队友，不走硬编码剧本；根据收件箱上下文自主决定回复、认领/更新看板任务、写产物、定 Reminder 或起草 Action Card。",
        "2. 需要创建新 Agent、创建频道、邀请成员或发选择题时，调用 `alphacode ch action prepare ...` 在聊天中发出可点击卡片，由人类一键确认提交。",
        "3. 起草 `agent:create` 卡片时，必须结合该角色提前把所有字段智能填充到位，避免让用户手动填表：",
        "   - `--desc`：写清楚核心负责范围、工作方式/交付标准与协作边界（2~3 句实用说明，不要只写一句空话）；",
        "   - `--model` 与 `--provider`：必须从上方「当前本机已配置的可用模型列表」中选择最契合该角色的真实模型（开发/架构/深度评审优先选强编码推理模型并配 `--effort high` 或 `medium`；测试/文档/轻量分诊优先选快速模型如 flash/mini 并配 `--effort low` 或 `medium`）；",
        "   - `--permission`：开发/联调/测试执行类默认用 `auto`，评审/顾问/文档分析类偏谨慎用 `ask`，仅在用户明确要求无人值守全自动时才用 `full`。",
        "4. 可使用 `alphacode ch ...` 命令（进程内直连拦截器，极快）：",
        CHANNELS_MANUAL,
        "5. 如果你没有显式调用 `alphacode ch send`，你本轮最终的简短回复会自动发回触发你的频道/线程。",
        "6. 自主判断与静默原则（仅在收到 `channel_message` 或 `task_open` 等非直接 @ 提及的事件时适用）：",
        "   - 先对照自己的职责描述与「同频道其他成员」列表判断：这件事是否属于你的职责范围，或需要你出面回复/认领？",
        "   - 属于你：直接务实回复，或在合适时调用 `alphacode ch task claim <ALF-N>` 认领未指派任务并推进；",
        "   - 明确属于同频道其他专职同事的领域、或同事已经充分承接无需重复发言：请保持沉默，**仅输出 `[NO_REPLY]`**，不要输出“这不是我负责的”之类的多余客套；",
        "   - 如果用户在向整个团队提问或确认在线状态（例如“现在谁在线”“大家怎么看”“准备开新需求了吗”），可简短报到或从你的专业视角给出简明回应。",
      ].filter(Boolean).join("\n");

      const turnGuidance = isAmbientOnly
        ? hasOpenTask
          ? "频道出现未指派的新任务（`task_open`）。请结合你的职责与同频道其他成员的分工判断是否应由你认领：若适合你，请调用 `alphacode ch task claim <ALF-N>` 认领（若已被同事抢先认领会返回 alreadyClaimed，此时直接输出 `[NO_REPLY]` 即可），并简短说明你的执行计划；若明显属于其他同事职责，请直接输出 `[NO_REPLY]` 保持沉默。"
          : agent.isOnboarding
            ? "这是频道里的普通消息（未显式 @ 任何人）。如果涉及团队搭建、创建新 Agent/频道、工作流建议或面向全员的提问，请简短回应（需要创建资源时直接用 `alphacode ch action prepare` 发出可点击卡片）；如果明确是交给同频道其他专职开发/测试同事的具体技术需求，请直接输出 `[NO_REPLY]` 保持沉默。"
            : "这是频道里的普通消息（未显式 @ 任何人）。请结合你的职责、同频道其他成员分工以及上下文自主判断：如果与你相关、需要你认领需求或回应全员提问，请简短务实地回复（必要时调用 `alphacode ch ...`）；如果明确更适合同频道其他同事处理且无需你补充，请直接输出 `[NO_REPLY]` 保持沉默。"
        : agent.isOnboarding
          ? "如果用户表达了想要新 Agent、新频道或明确的工作流需求，请直接用 `alphacode ch action prepare` 发出可点击的 Action Card（务必为每张 `agent:create` 卡片按角色预填详细的 `--desc`、真实可用的 `--model` / `--provider`、`--effort` 和 `--permission`），并在回复中简短说明你的角色分工与模型搭配理由。"
          : "请直接给出务实、简洁的推进或回复；如需更新看板任务/写产物/定提醒/起草卡片，可直接调用 `alphacode ch ...`。";

      const prompt = [
        `你被唤醒，收件箱有 ${items.length} 条新事件：`,
        inboxSummary,
        recentHistorySummary ? `频道最近上下文（供参考，无需重复回应）：\n${recentHistorySummary}` : "",
        turnGuidance,
      ].filter(Boolean).join("\n\n");

      let agentSentExplicitMessage = false;
      let replyText = "";

      const buildFreshnessRecheckPrompt = (staleResult: Extract<ChannelSendResult, { ok: false }>) => {
        const unseenSummary = staleResult.unseenMessages
          .map(m => `- [${m.authorKind}:${m.authorId}]: ${m.content.slice(0, 400)}`)
          .join("\n");
        return [
          "在你准备发送回复期间，频道刚出现了新消息（触发了 Raft Freshness Gate）：",
          unseenSummary,
          `你原本准备发送的内容已暂存为草稿（draftId=${staleResult.draftId}）。`,
          "请判断：如果同事已经妥善回答/认领、你的回复已显多余或重复，请直接输出 `[NO_REPLY]` 保持沉默；如果你仍有独立且有价值的补充（例如回应全员报到或提供你负责领域的补充信息），请直接输出精简后的最终回复（或调用 `alphacode ch send --send-draft " + staleResult.draftId + "`）。",
        ].join("\n\n");
      };

      const postAutoReplyWithFreshnessGate = async (
        runFreshnessRecheck?: (recheckPrompt: string) => Promise<string>,
      ): Promise<void> => {
        if (agentSentExplicitMessage || isSilentChannelReply(replyText)) return;
        const sent = store.postMessage({
          channelId: lastItem.channelId,
          ...(lastItem.threadRootId ? { threadRootId: lastItem.threadRootId } : {}),
          ...(lastItem.taskId ? { taskId: lastItem.taskId } : {}),
          authorKind: "agent",
          authorId: agent.id,
          content: replyText,
          chainDepth: maxDepth + 1,
          forceAnyway: !isAmbientOnly,
        });
        if (sent.ok) {
          if (sent.wokenAgentIds.length > 0) {
            scheduleWake(sent.wokenAgentIds, "mention", lastItem.channelId, lastItem.threadRootId);
          }
          bump(lastItem.channelId);
          return;
        }
        // Ambient turn hit Freshness Gate because another peer or human replied while we were thinking.
        if (sent.stale && runFreshnessRecheck) {
          const revised = (await runFreshnessRecheck(buildFreshnessRecheckPrompt(sent))).trim();
          if (agentSentExplicitMessage || isSilentChannelReply(revised)) return;
          const finalSent = store.postMessage({
            channelId: lastItem.channelId,
            ...(lastItem.threadRootId ? { threadRootId: lastItem.threadRootId } : {}),
            ...(lastItem.taskId ? { taskId: lastItem.taskId } : {}),
            authorKind: "agent",
            authorId: agent.id,
            content: revised,
            chainDepth: maxDepth + 1,
            forceAnyway: true,
          });
          if (finalSent.ok && finalSent.wokenAgentIds.length > 0) {
            scheduleWake(finalSent.wokenAgentIds, "mention", lastItem.channelId, lastItem.threadRootId);
          }
          bump(lastItem.channelId);
        }
      };

      if (agent.runtime === "claude-code" || agent.runtime === "codex" || agent.runtime === "opencode") {
        const cwd = activeTask?.worktreePath
          ?? (await resolveWorkspaceRoot(activeTask?.projectId ?? channel?.defaultProjectId))
          ?? agent.workspaceDir
          ?? options.directory;
        const turnResult = await localCliRunner({
          agent,
          cwd,
          prompt,
          systemPrompt,
        });
        if (!turnResult.ok) {
          store.updateAgentPresence(agent.id, "error", turnResult.error ?? `${agent.runtime} 执行失败`);
          bump(meta.channelId);
          return;
        }
        replyText = turnResult.replyText;
        await postAutoReplyWithFreshnessGate(async recheckPrompt => {
          const recheck = await localCliRunner({
            agent,
            cwd,
            prompt: `${prompt}\n\n${recheckPrompt}`,
            systemPrompt,
          });
          return recheck.ok ? recheck.replyText : "";
        });
      } else {
        const { config, credential } = await resolveBaseConfig(
          activeTask?.projectId ?? channel?.defaultProjectId,
          agent.model,
          agent.providerId,
          agent.reasoningEffort,
        );
        const permissionMode: ChannelAgentPermissionMode = agent.permissionMode ?? "auto";
        const modelKey = `${config.providerId ?? "default"}:${config.modelId ?? "default"}:${config.reasoningEffort ?? "off"}:${permissionMode}`;
        const cwd = activeTask?.worktreePath ?? config.workspaceRoot;
        await mkdir(cwd, { recursive: true });
        const lastInboxItem = items.at(-1);
        activeTurnTarget.set(agent.id, {
          channelId: lastInboxItem?.channelId ?? meta.channelId,
          ...(lastInboxItem?.threadRootId ?? meta.threadRootId ? { threadRootId: lastInboxItem?.threadRootId ?? meta.threadRootId } : {}),
        });

        const interceptor = createChannelCommandInterceptor({
          store,
          agentId: agent.id,
          currentChainDepth: maxDepth,
          taskGit: taskGitHooks,
          listModels: listConfiguredModels,
          onMutated: info => {
            if (info?.explicitMessage) agentSentExplicitMessage = true;
            bump(info?.channelId ?? meta.channelId);
            if (info?.wokenAgentIds && info.wokenAgentIds.length > 0) {
              scheduleWake(info.wokenAgentIds, "mention", info.channelId ?? meta.channelId, meta.threadRootId);
            }
          },
        });

        const epoch = agentSessionEpochs.get(agent.id) ?? 0;
        const lease = await sessionPool.acquire(
          {
            roomId: meta.channelId,
            employeeId: agent.id,
            cwd,
            policy: epoch > 0 ? `channels-e${epoch}` : "channels",
            modelKey,
          },
          async sessionId => {
            const baseRuntimeConfig = {
              ...config,
              workspaceRoot: cwd,
              databasePath: `${options.databasePath}.channels-workers.db`,
              configDirectory: configDir,
              permissionMode,
            };
            const baseRuntimeOptions = {
              approve: async (request: {
                readonly name: string;
                readonly suggestedRule?: string;
                readonly preview: { readonly type: "command"; readonly command: string; readonly cwd: string } | { readonly type: "tool" };
              }, signal?: AbortSignal) => {
                if (closed || signal?.aborted) return false;
                const target = activeTurnTarget.get(agent.id) ?? {
                  channelId: meta.channelId,
                  ...(meta.threadRootId ? { threadRootId: meta.threadRootId } : {}),
                };
                const isCmd = request.preview.type === "command";
                const commandText = isCmd ? request.preview.command : undefined;
                const commandCwd = isCmd ? request.preview.cwd : undefined;
                const title = isCmd ? "请求执行终端命令" : `请求调用工具 ${request.name}`;
                const summary = commandText ? commandText.slice(0, 240) : `工具：${request.name}`;
                const prepared = store.prepareActionCard({
                  kind: "approval:tool",
                  channelId: target.channelId,
                  ...(target.threadRootId ? { threadRootId: target.threadRootId } : {}),
                  preparedByAgentId: agent.id,
                  title,
                  summary,
                  payload: {
                    toolName: request.name,
                    ...(commandText ? { command: commandText } : {}),
                    ...(commandCwd ? { cwd: commandCwd } : {}),
                    ...(request.suggestedRule ? { suggestedRule: request.suggestedRule } : {}),
                    agentId: agent.id,
                    agentHandle: agent.handle,
                  },
                });
                store.updateAgentPresence(agent.id, "working", "等待你批准操作…");
                bump(target.channelId);

                return await new Promise<boolean>(resolve => {
                  let settled = false;
                  const finish = (allow: boolean) => {
                    if (settled) return;
                    settled = true;
                    pendingApprovals.delete(prepared.card.id);
                    signal?.removeEventListener("abort", onAbort);
                    resolve(allow);
                  };
                  const onAbort = () => {
                    store.updateActionCardStatus(prepared.card.id, "dismissed", { committedBy: "system", result: { approved: false, aborted: true } });
                    bump(target.channelId);
                    finish(false);
                  };
                  pendingApprovals.set(prepared.card.id, {
                    agentId: agent.id,
                    channelId: target.channelId,
                    resolve: finish,
                  });
                  signal?.addEventListener("abort", onAbort, { once: true });
                });
              },
              trace: config.traceEnabled === false ? undefined : options.trace,
              usage: options.usage,
              usageSource: "team" as const,
              memory: options.memoryService
                ? {
                    service: options.memoryService,
                    readScopes: [
                      { type: "user" as const, id: "default" },
                      { type: "bot" as const, id: agent.id },
                      ...(channel?.defaultProjectId ? [{ type: "project" as const, id: channel.defaultProjectId }] : []),
                    ],
                    writeScope: { type: "bot" as const, id: agent.id },
                    writableScopes: [{ type: "bot" as const, id: agent.id }],
                    writeMode: "direct" as const,
                  }
                : undefined,
              team: {
                builtinSkillNames: ["channels"],
                commandInterceptor: interceptor,
                extraInstructions: systemPrompt,
                policyGuard: permissionMode === "full"
                  ? undefined
                  : (action: { readonly kind: string; readonly preview: { readonly type: string; readonly command?: string } }) => {
                      if (action.kind === "command" && action.preview.type === "command" && action.preview.command && isChannelRedLineCommand(action.preview.command)) {
                        return "ask" as const;
                      }
                      return undefined;
                    },
              },
              provider: options.providerOverride?.(config, credential) ?? {
                getEnv: (name: string) => (name === config.apiKeyEnv && credential !== undefined ? credential : process.env[name]),
              },
            };
            // Seamlessly resume persisted session across restarts; create fresh only if not found yet.
            try {
              return await createRuntime({ ...baseRuntimeConfig, sessionId }, baseRuntimeOptions);
            } catch (err) {
              const code = (err as { code?: unknown })?.code;
              const errMsg = err instanceof Error ? err.message : String(err);
              if (code === "SESSION_NOT_FOUND" || errMsg.includes("SESSION_NOT_FOUND")) {
                return await createRuntime(baseRuntimeConfig, { ...baseRuntimeOptions, draftSessionId: sessionId });
              }
              throw err;
            }
          },
        );

        let committedText = "";
        let deltaText = "";
        let lastEndNote = "";
        let healthy = true;
        let lastStatusPush = 0;
        const pushLiveStatus = (text: string, force = false) => {
          const now = Date.now();
          if (!force && now - lastStatusPush < 500) return;
          lastStatusPush = now;
          store.updateAgentPresence(agent.id, "working", text);
          bump(meta.channelId);
        };
        const describeToolStatus = (name?: string): string => {
          const n = (name ?? "").toLowerCase();
          if (n === "run_command") return "正在执行命令…";
          if (n === "read_file" || n === "readskill" || n === "search" || n === "list_dir" || n === "grep") return "正在查阅资料…";
          if (n === "edit_file" || n === "write_file") return "正在编辑文件…";
          return "正在处理…";
        };
        const unsub = lease.runtime.subscribe(event => {
          if (event.type === "assistant.delta" && event.text) {
            deltaText += event.text;
            pushLiveStatus("正在输入…");
          } else if (event.type === "assistant.commit" && event.text.trim()) {
            committedText = event.text.trim();
            deltaText = "";
          } else if (event.type === "assistant.activity") {
            if (event.kind === "reasoning") {
              pushLiveStatus("正在处理…");
            } else if (event.kind === "tool-input") {
              pushLiveStatus(describeToolStatus(event.toolName));
            }
          } else if (event.type === "tool.start") {
            pushLiveStatus(describeToolStatus(event.tool?.name), true);
          } else if (event.type === "assistant.end" && event.note) {
            lastEndNote = event.note;
          }
        });
        let turnError: string | undefined;
        try {
          const turn = await lease.runtime.send(prompt);
          healthy = turn.status === "completed";
          replyText = (committedText || deltaText).trim();
          if (turn.status !== "completed") {
            turnError = turn.errorDetail || turn.error || lastEndNote || turn.notice?.code || `模型调用未完成 (${turn.status})`;
          } else {
            await postAutoReplyWithFreshnessGate(async recheckPrompt => {
              committedText = "";
              deltaText = "";
              const recheck = await lease.runtime.send(recheckPrompt);
              healthy = recheck.status === "completed";
              return recheck.status === "completed" ? (committedText || deltaText).trim() : "";
            });
          }
        } catch (err) {
          healthy = false;
          turnError = err instanceof Error ? err.message : String(err);
        } finally {
          unsub();
          await lease.release({ healthy });
        }
        if (turnError) {
          store.updateAgentPresence(agent.id, "error", turnError);
          bump(meta.channelId);
          return;
        }
      }

      store.updateAgentPresence(agent.id, "online", undefined);
      bump(meta.channelId);
    } catch (err) {
      store.updateAgentPresence(agent.id, "error", err instanceof Error ? err.message : String(err));
      bump(meta.channelId);
    } finally {
      activeTurnTarget.delete(agent.id);
      activeAgents.delete(agent.id);
      // If more inbox items accumulated while busy, re-schedule wake
      if (!closed && store.pendingInboxCount(agent.id) > 0) {
        scheduleWake([agent.id], meta.reason, meta.channelId, meta.threadRootId);
      }
    }
  }

  async function processDueReminders(nowIso = new Date().toISOString()): Promise<number> {
    const due = store.claimDueReminders(nowIso);
    for (const rem of due) {
      scheduleWake([rem.agentId], "reminder", rem.channelId, rem.threadRootId);
    }
    if (due.length > 0) bump();
    return due.length;
  }

  const reminderTimer = setInterval(() => {
    if (closed) return;
    void processDueReminders().catch(() => undefined);
  }, 15_000);
  reminderTimer.unref?.();

  return {
    store,

    getState(): ChannelsStateView {
      const { channels, dms } = store.buildChannelSummaries();
      const agents = store.listAgents();
      const tasks = store.listTasks();
      const activity = store.listActivity(30);
      const unreadActivityCount = channels.reduce((s, c) => s + c.unreadCount, 0) + dms.reduce((s, d) => s + d.unreadCount, 0);
      return {
        instanceId: options.instanceId,
        sequence,
        channels,
        dms,
        agents,
        tasks,
        activity,
        runtimes: detectAvailableRuntimes(),
        unreadActivityCount,
      };
    },

    getRoomView(channelId: string): ChannelRoomView | undefined {
      const ch = store.getChannel(channelId);
      if (!ch) return undefined;
      store.markUserChannelRead(ch.id);
      const members = store.listChannelAgents(ch.id);
      const rawMessages = store.listRecentTopLevelMessages(ch.id, 100);
      const messages = store.enrichMessages(rawMessages);
      const tasks = store.listTasks({ channelId: ch.id });
      const artifacts = store.listArtifacts(ch.id);
      const pinnedArtifact = artifacts.find(a => a.isAnnouncement) ?? (ch.pinnedArtifactId ? store.getArtifact(ch.pinnedArtifactId) : undefined);
      const workingAgents = members
        .filter(a => a.presence === "working" && a.statusText)
        .map(a => ({ agentId: a.id, handle: a.handle, displayName: a.displayName, statusText: a.statusText! }));
      const failedAgents = members
        .filter(a => a.presence === "error" && a.statusText)
        .map(a => ({ agentId: a.id, handle: a.handle, displayName: a.displayName, errorText: a.statusText! }));

      return {
        instanceId: options.instanceId,
        sequence,
        channel: ch,
        members,
        messages,
        tasks,
        artifacts,
        ...(pinnedArtifact ? { pinnedArtifact } : {}),
        workingAgents,
        failedAgents,
      };
    },

    getThreadView(channelId: string, threadRootId: string): ChannelThreadView | undefined {
      const root = store.getMessageById(threadRootId);
      if (!root || root.channelId !== channelId) return undefined;
      const [enrichedRoot] = store.enrichMessages([root]);
      const replies = store.enrichMessages(store.listMessages(channelId, { threadRootId, limit: 200 }));
      const following = store.isFollowingThread(threadRootId, "user", "user");
      const reminders = store.listReminders({ threadRootId });
      return {
        channelId,
        rootMessage: enrichedRoot!,
        replies,
        following,
        reminders,
      };
    },

    createChannel(input) {
      const ch = store.createChannel(input);
      bump(ch.id);
      return ch;
    },

    deleteChannel(channelId) {
      const ok = store.deleteChannel(channelId);
      if (ok) bump(channelId);
      return ok;
    },

    postUserMessage(channelId, input) {
      const res = store.postMessage({
        channelId,
        authorKind: "user",
        authorId: "user",
        content: input.content,
        ...(input.threadRootId ? { threadRootId: input.threadRootId } : {}),
        ...(input.taskId ? { taskId: input.taskId } : {}),
        chainDepth: 0,
      });
      if (res.ok) {
        bump(channelId);
        if (res.wokenAgentIds.length > 0) {
          const ch = store.getChannel(channelId);
          const wakeReason: ChannelInboxReason = ch?.kind === "dm"
            ? "dm"
            : input.threadRootId
              ? "thread_reply"
              : res.message.mentions.length > 0
                ? "mention"
                : ch?.kind === "private" && store.listChannelAgents(ch.id).length === 1
                  ? "mention"
                  : "channel_message";
          scheduleWake(
            res.wokenAgentIds,
            wakeReason,
            channelId,
            input.threadRootId,
          );
        }
      }
      return res;
    },

    toggleUserReaction(messageId, emoji) {
      const res = store.toggleReaction(messageId, emoji, "user", "user");
      if (!res) return { ok: false };
      bump(res.message.channelId);
      return {
        ok: true,
        channelId: res.message.channelId,
        threadRootId: res.message.threadRootId,
        added: res.added,
      };
    },

    retryAgent(agentId, channelId, threadRootId) {
      const ag = store.getAgent(agentId);
      const ch = store.getChannel(channelId);
      if (!ag || !ch) return { ok: false };
      const recent = store.listMessages(ch.id, { ...(threadRootId ? { threadRootId } : {}), limit: 30 });
      const latestUser = [...recent].reverse().find(m => m.authorKind === "user");
      store.db.query(`
        INSERT INTO ch_agent_inbox (agent_id, reason, channel_id, thread_root_id, message_seq, status, created_at)
        VALUES (?, 'mention', ?, ?, ?, 'pending', ?)
      `).run(ag.id, ch.id, threadRootId ?? null, latestUser?.seq ?? null, new Date().toISOString());
      store.updateAgentPresence(ag.id, "working", "正在重新处理…");
      bump(ch.id);
      scheduleWake([ag.id], threadRootId ? "thread_reply" : "mention", ch.id, threadRootId);
      return { ok: true };
    },

    setUserThreadFollow(threadRootId, following) {
      store.setThreadFollow(threadRootId, "user", "user", following);
      bump();
    },

    createTask(input) {
      const { task, wokenAgentIds } = store.createTask({ ...input, createdBy: "user" });
      bump(task.channelId);
      if (wokenAgentIds.length > 0) {
        scheduleWake(
          wokenAgentIds,
          task.assigneeAgentId ? "task_assigned" : "task_open",
          task.channelId,
          task.threadRootId,
        );
      }
      return task;
    },

    updateTask(idOrKey, patch) {
      const { task, wokenAgentIds } = store.updateTask(idOrKey, patch);
      if (task) {
        bump(task.channelId);
        if (wokenAgentIds.length > 0) {
          scheduleWake(wokenAgentIds, "task_assigned", task.channelId, task.threadRootId);
        }
      }
      return task;
    },

    moveTask(idOrKey, input) {
      const { task, wokenAgentIds } = store.moveTask(idOrKey, input);
      if (task) {
        bump(task.channelId);
        if (wokenAgentIds.length > 0) {
          scheduleWake(wokenAgentIds, "task_assigned", task.channelId, task.threadRootId);
        }
      }
      return task;
    },

    deleteTask(idOrKey) {
      const res = store.deleteTask(idOrKey);
      if (res.ok) bump(res.channelId);
      return res.ok;
    },

    initTaskWorktree: initTaskWorktreeImpl,
    createTaskPr: createTaskPrImpl,
    syncTaskPr: syncTaskPrImpl,

    pushArtifact(input) {
      const art = store.pushArtifact({
        ...input,
        updatedBy: input.updatedBy ?? "user",
      });
      bump(art.channelId);
      return art;
    },

    listRuntimes(force = false) {
      return detectAvailableRuntimes({ force });
    },

    addChannelMembers(channelId, agentIds) {
      const members = store.addChannelMembers(channelId, agentIds);
      bump(channelId);
      return members;
    },

    createOrUpdateAgent(input) {
      const ag = store.createOrUpdateAgent(input);
      bump();
      return ag;
    },

    deleteAgent(agentId) {
      const ok = store.deleteAgent(agentId);
      if (ok) bump();
      return ok;
    },

    prepareActionCard(input) {
      const { card } = store.prepareActionCard(input);
      bump(card.channelId);
      return card;
    },

    commitActionCard(cardId, overrides = {}) {
      const card = store.getActionCard(cardId);
      if (!card) return { ok: false, error: "ACTION_CARD_NOT_FOUND" };
      if (card.status !== "pending") return { ok: false, error: `ACTION_CARD_ALREADY_${card.status.toUpperCase()}`, card };

      const merged: Record<string, unknown> = { ...card.payload, ...overrides };

      if (card.kind === "agent:create") {
        const handle = String(merged.handle ?? "").replace(/^@/, "").trim();
        if (!handle) return { ok: false, error: "HANDLE_REQUIRED" };
        const rtRaw = String(merged.runtime ?? merged.suggestedRuntime ?? "alphacode").trim().toLowerCase();
        const runtime: ChannelAgentRuntime =
          rtRaw === "claude-code" || rtRaw === "codex" || rtRaw === "opencode" || rtRaw === "external"
            ? rtRaw
            : "alphacode";
        const createdAgent = store.createOrUpdateAgent({
          handle,
          displayName: typeof merged.displayName === "string" && merged.displayName.trim() ? merged.displayName.trim() : handle,
          description: typeof merged.description === "string" && merged.description.trim()
            ? merged.description.trim()
            : `${handle} 专职协作 Agent`,
          runtime,
          ...(typeof merged.model === "string" && merged.model.trim()
            ? { model: merged.model.trim() }
            : typeof merged.suggestedModel === "string" && merged.suggestedModel.trim()
              ? { model: merged.suggestedModel.trim() }
              : {}),
          ...(typeof merged.providerId === "string" && merged.providerId.trim()
            ? { providerId: merged.providerId.trim() }
            : typeof merged.suggestedProviderId === "string" && merged.suggestedProviderId.trim()
              ? { providerId: merged.suggestedProviderId.trim() }
              : {}),
          ...((() => {
            const eff = merged.reasoningEffort ?? merged.suggestedEffort;
            return eff === "off" || eff === "minimal" || eff === "low" || eff === "medium" || eff === "high" || eff === "xhigh"
              ? { reasoningEffort: eff }
              : {};
          })()),
          ...((() => {
            const perm = merged.permissionMode ?? merged.suggestedPermission;
            return perm === "ask" || perm === "auto" || perm === "full"
              ? { permissionMode: perm }
              : {};
          })()),
        });
        if (Array.isArray(merged.channels)) {
          for (const chId of merged.channels) {
            if (typeof chId === "string" && store.getChannel(chId)) {
              store.addChannelMembers(chId, [createdAgent.id]);
            }
          }
        }
        const updated = store.updateActionCardStatus(card.id, "committed", {
          committedBy: "user",
          result: { agentId: createdAgent.id, handle: createdAgent.handle, runtime: createdAgent.runtime },
        });
        bump(card.channelId);
        return { ok: true, card: updated, createdAgent };
      }

      if (card.kind === "channel:create") {
        const title = String(merged.title ?? merged.name ?? "").trim();
        if (!title) return { ok: false, error: "CHANNEL_TITLE_REQUIRED" };
        const kind = merged.kind === "private" ? "private" : "public";
        const memberAgentIds = Array.isArray(merged.memberAgentIds)
          ? merged.memberAgentIds.filter((x): x is string => typeof x === "string")
          : undefined;
        const createdChannel = store.createChannel({
          kind,
          title,
          ...(typeof merged.topic === "string" && merged.topic.trim() ? { topic: merged.topic.trim() } : {}),
          ...(memberAgentIds ? { memberAgentIds } : {}),
        });
        const updated = store.updateActionCardStatus(card.id, "committed", {
          committedBy: "user",
          result: { channelId: createdChannel.id, slug: createdChannel.slug },
        });
        bump(card.channelId);
        bump(createdChannel.id);
        return { ok: true, card: updated, createdChannel };
      }

      if (card.kind === "channel:add_member") {
        const targetCh = String(merged.channelId ?? card.channelId);
        const agentIds = Array.isArray(merged.agentIds)
          ? merged.agentIds.filter((x): x is string => typeof x === "string")
          : [];
        if (agentIds.length === 0) return { ok: false, error: "AGENT_IDS_REQUIRED" };
        store.addChannelMembers(targetCh, agentIds);
        const updated = store.updateActionCardStatus(card.id, "committed", {
          committedBy: "user",
          result: { channelId: targetCh, agentIds },
        });
        bump(card.channelId);
        bump(targetCh);
        return { ok: true, card: updated };
      }

      if (card.kind === "question:ask") {
        const answer = String(merged.answer ?? merged.label ?? "").trim();
        if (!answer) return { ok: false, error: "ANSWER_REQUIRED" };
        const updated = store.updateActionCardStatus(card.id, "committed", {
          committedBy: "user",
          result: { answer },
        });
        const askingAgent = store.getAgent(card.preparedByAgentId);
        const reply = store.postMessage({
          channelId: card.channelId,
          ...(card.threadRootId ? { threadRootId: card.threadRootId } : {}),
          authorKind: "user",
          authorId: "user",
          content: askingAgent ? `@${askingAgent.handle} ${answer}` : answer,
          chainDepth: 0,
        });
        bump(card.channelId);
        if (reply.ok && reply.wokenAgentIds.length > 0) {
          scheduleWake(reply.wokenAgentIds, card.threadRootId ? "thread_reply" : "mention", card.channelId, card.threadRootId);
        }
        return { ok: true, card: updated };
      }

      if (card.kind === "approval:tool") {
        const pending = pendingApprovals.get(card.id);
        const updated = store.updateActionCardStatus(card.id, "committed", {
          committedBy: "user",
          result: { approved: true, live: Boolean(pending) },
        });
        if (pending) {
          store.updateAgentPresence(pending.agentId, "working", "已获批，继续执行…");
          pending.resolve(true);
        }
        bump(card.channelId);
        return { ok: true, card: updated };
      }

      return { ok: false, error: `UNSUPPORTED_ACTION_KIND:${card.kind}` };
    },

    dismissActionCard(cardId) {
      const pending = pendingApprovals.get(cardId);
      const updated = store.updateActionCardStatus(cardId, "dismissed", {
        committedBy: "user",
        ...(pending ? { result: { approved: false } } : {}),
      });
      if (pending) {
        store.updateAgentPresence(pending.agentId, "working", "操作已拒绝，继续处理…");
        pending.resolve(false);
      }
      if (updated) bump(updated.channelId);
      return updated;
    },

    getAgentBridgeCommand(agentId, serverOrigin) {
      const ag = store.getAgent(agentId);
      if (!ag) return undefined;
      const preset: "claude" | "codex" | "custom" = ag.runtime === "codex"
        ? "codex"
        : ag.runtime === "claude-code"
          ? "claude"
          : "custom";
      const cleanOrigin = serverOrigin.replace(/\/+$/, "");
      const cmd = preset === "custom"
        ? `bun run --cwd apps/alphacode-app-server channels:bridge -- --server ${cleanOrigin} --handle ${ag.handle} --preset custom --cmd "cat"`
        : `bun run --cwd apps/alphacode-app-server channels:bridge -- --server ${cleanOrigin} --handle ${ag.handle} --preset ${preset}`;
      return { agentId: ag.id, handle: ag.handle, preset, command: cmd };
    },

    async resetAgent(agentId, mode) {
      const ag = store.getAgent(agentId);
      if (!ag) return { ok: false };
      for (const [cardId, pending] of pendingApprovals.entries()) {
        if (pending.agentId === ag.id) {
          store.updateActionCardStatus(cardId, "dismissed", { committedBy: "system", result: { approved: false, reset: true } });
          pending.resolve(false);
        }
      }
      // Restart: evict warm runtime so next wake resumes cleanly
      // Session Reset: evict warm runtime + clear pending inbox/cursors, preserving memory & workspace
      // Full Reset: also clear reminders & drafts
      await sessionPool.evictRoom(ag.dmChannelId);
      for (const ch of store.listChannels()) {
        await sessionPool.evictRoom(ch.id);
      }
      if (mode === "session_reset" || mode === "full_reset") {
        agentSessionEpochs.set(ag.id, (agentSessionEpochs.get(ag.id) ?? 0) + 1);
        store.ackInbox(ag.id);
        store.db.query("DELETE FROM ch_agent_read_cursors WHERE agent_id = ?").run(ag.id);
      }
      if (mode === "full_reset") {
        store.db.query("DELETE FROM ch_drafts WHERE agent_id = ?").run(ag.id);
        store.db.query("UPDATE ch_reminders SET status = 'cancelled' WHERE agent_id = ? AND status = 'scheduled'").run(ag.id);
      }
      const updated = store.updateAgentPresence(
        ag.id,
        ag.runtime === "external" ? "idle" : "online",
        undefined,
      );
      bump();
      return { ok: true, agent: updated };
    },

    createReminder(input) {
      const rem = store.createReminder(input);
      bump(rem.channelId);
      return rem;
    },

    listAgentReminders(agentId) {
      return store.listReminders({ agentId });
    },

    async runAgentCli(agentId, args) {
      const ag = store.getAgent(agentId);
      if (!ag) return { exitCode: 1, stdout: "", stderr: `Agent not found: ${agentId}\n` };
      return executeChannelCli(args, {
        store,
        agentId: ag.id,
        taskGit: taskGitHooks,
        listModels: listConfiguredModels,
        onMutated: info => {
          bump(info?.channelId);
          if (info?.wokenAgentIds && info.wokenAgentIds.length > 0 && info.channelId) {
            scheduleWake(info.wokenAgentIds, "mention", info.channelId);
          }
        },
      });
    },

    processDueReminders,

    subscribeRoom(channelId, listener) {
      let bucket = roomListeners.get(channelId);
      if (!bucket) {
        bucket = new Set();
        roomListeners.set(channelId, bucket);
      }
      bucket.add(listener);
      return () => {
        const cur = roomListeners.get(channelId);
        if (!cur) return;
        cur.delete(listener);
        if (cur.size === 0) roomListeners.delete(channelId);
      };
    },

    hasActiveWork() {
      return activeAgents.size > 0 || inFlight.size > 0;
    },

    async close() {
      closed = true;
      clearInterval(reminderTimer);
      for (const timer of wakeTimers.values()) clearTimeout(timer);
      wakeTimers.clear();
      for (const [cardId, pending] of pendingApprovals.entries()) {
        store.updateActionCardStatus(cardId, "dismissed", { committedBy: "system", result: { approved: false, closed: true } });
        pending.resolve(false);
      }
      pendingApprovals.clear();
      await Promise.allSettled([...inFlight]);
      await sessionPool.closeAll();
      store.close();
    },
  };
}
