import { mkdir, realpath } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import type { Agent, Plugin, Tool } from "@alpha/adk/core";
import type { ArtifactStore, ContextReader } from "@alpha/artifact";
import type { MemoryPluginHandle, MemoryScope, MemoryWriteMode } from "@alpha/memory";
import { createTracePlugin } from "@alpha/trace";
import type {
  HostAgentFactoryService,
  HostManagedAgentHandle,
  HostWakeupService,
  HostWorktreeRef,
  HostWorktreeService,
  PluginDiagnostic,
} from "@alpha/plugin-sdk";
import type { RuntimePluginHost } from "@alpha/plugin-host";
import type { MemoryModelConnection, MemoryService } from "../memory/service";
import type { RuntimeTrace } from "./trace-bridge";
import { createSessionManager, createSessionPlugin, type Session, type SessionData, type SessionManager, type SessionStore, type SessionTurn } from "@alpha/session";
import { createSqliteSessionStore } from "@alpha/session/sqlite";
import { codingTools, connectMcpServers, createCodingAgent, inspectProjectInstructions, readFileTool, searchTool, type BackgroundCommandManager, type BackgroundCommandSummary, type CodingAction, type CodingContext, type CodingDecision, type CommandInterceptor, type LoadHooksResult, type LoadSkillsResult, type McpConfigLoadResult, type McpSessionManager, type ProjectInstructionsSnapshot, type SkillRoot } from "@alpha/coding-agent";
import { createProvider, type CreateProviderOptions, type Credential, type LanguageModel, type ThinkingLevel } from "@alpha/provider";
import type { AppConfig } from "../config";
import type { ChatEvent, ChatMessage, ChatRuntime, PermissionMode, PermissionModeSource, ProviderAdapterKind, RequestApproval, SessionBackgroundTaskView, SessionPlan, SessionUsage } from "../chat/contracts";
import { errorCode } from "../errors";
import { getProviderApiKey } from "../auth-store";
import { defaultPermissionsSettings, globalConfigDirectory, readGlobalDefaults, updatePermissionsSettings } from "../global-config";
import { subscribeToAgent } from "./events";
import { describeRunNotice } from "./diagnostics";
import { evaluatePermissionPolicy } from "./permission-policy";
import {
  createPermissionSessionStats,
  formatPermissionsStatus,
  loadRuntimePermissionRules,
  normalizePermissionToolName,
  parsePermissionRule,
  recordPermissionEvaluation,
  suggestCommandApprovalRule,
  type LoadedPermissionRules,
  type PermissionRuleBucket,
  type PermissionRuleSource,
  type ScopedPermissionRules,
} from "./permission-rules";
import { restoreMessages } from "./history";
import { globalInstructionsPlugin } from "./global-instructions";
import { hasLocalPermissionOverride, isInteractionMode, isPermissionMode, isReasoningEffort, readSessionSettings, sameSettings, settingsError, type SessionSettings } from "./session-settings";
import { loadRuntimeSkills, prepareSkillInput, skillStatus } from "./skills";
import { createHookSessionStats, formatHooksStatus, loadRuntimeHooks, recordHookExecution } from "./hooks";
import { formatInstructionsStatus, inspectGlobalInstructions } from "./instructions";
import { formatMcpStatus, loadRuntimeMcpConfig } from "./mcp";
import { createMcpOAuthProvider } from "./mcp-auth";
import { parseInput, encodeAttachmentInput, orderAttachmentsByInlineRefs, stripInlineAttachmentRefsForTitle } from "../input";
import { displayText } from "./tool-records";
import { generateSessionTitle, titleTimeoutMs } from "./session-title";
import { modelContext, restoreContext } from "./context-usage";
import { wrapModelWithAttachments } from "./attachments";
import { createUploadStore, defaultUploadsDirectory, detectImageMagic, sessionUploadScope, sessionUploadUrl, type UploadStore } from "../uploads";
import { checkpointDatabasePath, createSqliteFileCheckpointStore, type FileCheckpointStore } from "./file-checkpoints";
import { buildCostLocalResult, createBudgetGuardPlugin, enrichSessionUsageWithCost, extractCustomPricingMap, type BudgetExceededInfo } from "./cost";
import { hasOpenPlanSteps, resolveRestoredSessionPlan, serializeSessionPlan } from "./session-plan";
import {
  createSessionWorktree,
  mergeSessionWorktree,
  parseSessionWorktree,
  removeSessionWorktree,
  serializeSessionWorktree,
  type SessionWorktree,
} from "./session-worktree";
import { createRuntimeBgCommandInterceptor } from "../bg-cli";
import {
  detectBuiltinCliNamespaceInCommand,
  malformedBuiltinCliOutcome,
  VIRTUAL_ONLY_BUILTIN_CLI_NAMESPACES,
} from "../builtin-cli-parse";
import { createRuntimeLoopCommandInterceptor } from "../loop-cli";
import { createRuntimeScheduleCommandInterceptor, type RuntimeScheduleOptions } from "../schedule-cli";
import { createRuntimePlanCommandInterceptor } from "../plan-cli";
import { LOOP_INSTRUCTIONS, type RuntimeLoopBridge } from "./loop-tools";
import { loadLoopFile } from "./loop-file";
import {
  createBuiltinRuntimePlugins,
  createModelContextBridgePlugin,
  formatPluginsStatus,
  loadRuntimePluginHost,
  type ContextEventsService,
} from "./plugins";
import { loadBuiltinSkillDoc } from "../virtual-cli-agent";
import type { SessionWakeupManager } from "../server/session-wakeup";
import type { UsageRecorder, UsageSource } from "../usage/contracts";

export type { RuntimeScheduleOptions } from "../schedule-cli";

function sumSessionUsage(turns: readonly SessionTurn[]): SessionUsage {
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  for (const turn of turns) {
    inputTokens += turn.run.usage?.inputTokens ?? 0;
    outputTokens += turn.run.usage?.outputTokens ?? 0;
    cacheReadTokens += turn.run.usage?.cacheReadTokens ?? 0;
    cacheWriteTokens += turn.run.usage?.cacheWriteTokens ?? 0;
  }
  return {
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    turns: turns.length,
    ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
  };
}

function createPlanModePlugin(isPlanMode: () => boolean): Plugin<CodingContext<undefined>> {
  const id = `alphacode-plan-mode:${randomUUID()}`;
  return {
    id: "alphacode/plan-mode",
    apiVersion: 1,
    setup(api) {
      api.hook("beforeModel", messages => isPlanMode()
        ? [
          {
            id,
            role: "user",
            content: "System directive: Plan mode (read-only) is currently active. Do NOT modify files, create files, or run mutating commands. Explore and inspect the codebase using read-only tools, read the `plan` skill's `SKILL.md` via `read_file` and use `alphacode plan` via `run_command` to maintain a structured checklist when appropriate, analyze trade-offs, and present a clear, actionable step-by-step plan for the user to approve before switching to Build mode.",
          },
          ...messages,
        ]
        : messages);
    },
  };
}

export interface RuntimeMemoryOptions {
  readonly service: MemoryService;
  readonly enabled?: boolean;
  readonly readScopes?: readonly MemoryScope[];
  readonly writeScope?: MemoryScope;
  readonly writableScopes?: readonly MemoryScope[];
  readonly writeMode?: MemoryWriteMode;
}

export interface RuntimeTeamOptions {
  readonly extraSkillRoots?: readonly SkillRoot[];
  readonly allowedSkillNames?: readonly string[];
  readonly builtinSkillNames?: readonly string[];
  readonly extraInstructions?: string;
  readonly policyGuard?: (action: CodingAction) => CodingDecision | undefined;
  readonly commandInterceptor?: CommandInterceptor;
  readonly extraTools?: readonly Tool<CodingContext<undefined>>[];
  readonly extraPlugins?: readonly Plugin<CodingContext<undefined>>[];
}

export interface RuntimeBrowserOptions {
  readonly ensureSessionEnv: (sessionId: string) => Promise<Readonly<Record<string, string>>>;
  readonly notifyCommand: (sessionId: string, command: string) => Promise<void> | void;
}

export interface RuntimeWakeupOptions {
  readonly manager: SessionWakeupManager;
}

const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 120_000;

function isOfficialOpenAiBaseUrl(baseURL: string): boolean {
  try {
    return new URL(baseURL).hostname.toLowerCase() === "api.openai.com";
  } catch {
    return false;
  }
}

function parsePositiveEnvInt(names: readonly string[]): number | undefined {
  for (const name of names) {
    const raw = process.env[name]?.trim();
    if (!raw) continue;
    const parsed = Number(raw);
    if (Number.isSafeInteger(parsed) && parsed > 0 && parsed <= 2_147_483_647) return parsed;
  }
  return undefined;
}

function isEnvFlagEnabled(names: readonly string[]): boolean {
  for (const name of names) {
    const raw = process.env[name]?.trim().toLowerCase();
    if (raw === "1" || raw === "true" || raw === "yes") return true;
  }
  return false;
}

export async function createRuntime(config: AppConfig, options: {
  approve?: RequestApproval;
  policyGuard?: (action: CodingAction) => CodingDecision | undefined;
  provider?: CreateProviderOptions;
  draftSessionId?: string;
  trace?: RuntimeTrace;
  usage?: UsageRecorder;
  usageSource?: UsageSource;
  memory?: RuntimeMemoryOptions;
  uploads?: UploadStore;
  team?: RuntimeTeamOptions;
  schedules?: RuntimeScheduleOptions;
  browser?: RuntimeBrowserOptions;
  wakeup?: RuntimeWakeupOptions;
  permissionModeSource?: PermissionModeSource;
} = {}): Promise<ChatRuntime> {
  const cwd = await realpath(config.workspaceRoot);
  let store: SessionStore | undefined;
  let manager: SessionManager | undefined;
  let session: Session | undefined;
  let agent: Agent | undefined;
  let detachTrace: (() => void) | undefined;
  let pluginHost: RuntimePluginHost | undefined;
  let pluginDiscoveryDiagnostics: readonly PluginDiagnostic[] = [];
  let contextEvents: ContextEventsService | undefined;
  let checkpointStore: FileCheckpointStore | undefined;
  let activeTurnIndex = 0;
  let memoryHandle: MemoryPluginHandle<CodingContext<undefined>> | undefined;
  let memoryWriteMode: MemoryWriteMode = "readonly";
  let memoryPrimaryScope: MemoryScope | undefined;
  let activeModel: LanguageModel | undefined;
  let backgroundManager: BackgroundCommandManager | undefined;
  let backgroundTasks: readonly SessionBackgroundTaskView[] = [];
  const loopsEnabled = Boolean(options.wakeup?.manager) && !isEnvFlagEnabled(["ALPHACODE_DISABLE_LOOP", "CLAUDE_CODE_DISABLE_CRON"]);
  const toBackgroundTaskView = (task: BackgroundCommandSummary): SessionBackgroundTaskView => ({
    taskId: task.taskId,
    ...(task.kind ? { kind: task.kind } : {}),
    command: task.command,
    ...(task.label ? { label: task.label } : {}),
    cwd: task.cwd,
    status: task.status,
    isDaemon: Boolean(task.isDaemon),
    startedAt: task.startedAt,
    ...(task.endedAt !== undefined ? { endedAt: task.endedAt } : {}),
    ...(task.expiresAt !== undefined ? { expiresAt: task.expiresAt } : {}),
    ...(task.exitCode !== undefined ? { exitCode: task.exitCode } : {}),
    ...(task.outputPath ? { outputPath: task.outputPath } : {}),
    ...(task.notificationTimeoutSeconds !== undefined ? { notificationTimeoutSeconds: task.notificationTimeoutSeconds } : {}),
    ...(task.eventCount !== undefined ? { eventCount: task.eventCount } : {}),
    ...(task.maxEvents !== undefined ? { maxEvents: task.maxEvents } : {}),
  });
  const wakeupManager = loopsEnabled ? options.wakeup?.manager : undefined;
  const loopBridge: RuntimeLoopBridge | undefined = wakeupManager ? {
    createWakeup: input => wakeupManager.createWakeup(sessionId, input),
    createCron: input => wakeupManager.createCron(sessionId, input),
    listLoops: () => wakeupManager.listLoops(sessionId),
    pauseLoop: loopId => wakeupManager.pauseLoop(sessionId, loopId),
    resumeLoop: loopId => wakeupManager.resumeLoop(sessionId, loopId),
    cancelLoop: loopId => wakeupManager.cancelLoop(sessionId, loopId),
    cancelAllLoops: () => wakeupManager.cancelAllLoops(sessionId),
  } : undefined;
  const configDir = config.configDirectory ?? globalConfigDirectory();
  const sessionId = config.sessionId ?? options.draftSessionId ?? randomUUID();
  const sessionPromptCacheKey = `alphacode:${sessionId}`;
  const buildModelWithAdapter = (
    modelId: string,
    adapter: ProviderAdapterKind,
    baseURL: string,
    apiKey: Credential,
    maxOutputTokens?: number,
  ): LanguageModel => {
    const defaultHeaders = { "User-Agent": "AlphaCode" } as const;
    if (adapter === "anthropic-messages") {
      if ("none" in apiKey) throw settingsError("CREDENTIAL_REQUIRED");
      return createProvider({
        providers: {
          main: {
            adapter: "anthropic-messages",
            options: {
              baseURL,
              apiKey,
              headers: defaultHeaders,
              maxOutputTokens: maxOutputTokens ?? config.maxOutputTokens ?? 8192,
              streamIdleTimeoutMs: DEFAULT_STREAM_IDLE_TIMEOUT_MS,
            },
            models: { chat: { id: modelId } },
          },
        },
      }, options.provider).use("main", "chat");
    }
    if (adapter === "openai-responses") {
      return createProvider({
        providers: {
          main: {
            adapter: "openai-responses",
            options: {
              baseURL,
              apiKey,
              headers: defaultHeaders,
              promptCacheKey: sessionPromptCacheKey,
              streamIdleTimeoutMs: DEFAULT_STREAM_IDLE_TIMEOUT_MS,
            },
            models: { chat: { id: modelId } },
          },
        },
      }, options.provider).use("main", "chat");
    }
    return createProvider({
      providers: {
        main: {
          adapter: "openai-completions",
          options: {
            baseURL,
            apiKey,
            headers: defaultHeaders,
            ...(isOfficialOpenAiBaseUrl(baseURL) ? { promptCacheKey: sessionPromptCacheKey } : {}),
            streamIdleTimeoutMs: DEFAULT_STREAM_IDLE_TIMEOUT_MS,
          },
          models: { chat: { id: modelId } },
        },
      },
    }, options.provider).use("main", "chat");
  };
  const buildModel = async (modelId: string, providerId?: string): Promise<LanguageModel> => {
    if (providerId) {
      const defaults = await readGlobalDefaults(configDir);
      const custom = defaults.providers?.[providerId];
      if (!custom) throw settingsError("PROVIDER_NOT_FOUND");
      const matchedModel = custom.models.find(item => item.id === modelId);
      let apiKey: Credential;
      if (custom.authKind === "none") {
        apiKey = { none: true };
      } else if (custom.authKind === "stored") {
        const storedKey = await getProviderApiKey(configDir, providerId);
        if (!storedKey) throw settingsError("CREDENTIAL_REQUIRED");
        apiKey = { value: storedKey };
      } else {
        const envName = custom.apiKeyEnv ?? config.apiKeyEnv;
        apiKey = { env: envName };
      }
      return buildModelWithAdapter(modelId, custom.adapter, custom.baseURL, apiKey, matchedModel?.maxOutputTokens);
    }
    const defaultAdapter: ProviderAdapterKind = config.adapter ?? "openai-completions";
    const defaultCredential: Credential = config.noAuth ? { none: true } : { env: config.apiKeyEnv };
    return buildModelWithAdapter(modelId, defaultAdapter, config.baseURL, defaultCredential, config.maxOutputTokens);
  };
  const uploads = options.uploads ?? createUploadStore(defaultUploadsDirectory(config.databasePath));
  const uploadScope = sessionUploadScope(sessionId);
  const urlForAttachment = (id: string) => sessionUploadUrl(sessionId, id);
  const getDiagnosticContext = () => ({ maxOutputTokens: contextUsage.maxOutputTokens, modelId: settings.modelId });
  const subscriptions = new Map<(event: ChatEvent) => void, (() => void) | undefined>();
  let initialize: (input?: string) => Promise<{ agent: Agent; session: Session }>;
  let messages: ChatMessage[] = [];
  // An absent title stays empty in storage; each client localizes its fallback.
  let title = "";
  let titleInput: string | undefined;
  let initialTitle: string | undefined;
  let titleStarted = false;
  let titleManual = false;
  let titleVersion = 0;
  let titleDirty = false;
  let titleAbort: AbortController | undefined;
  let titleWork: Promise<void> | undefined;
  let titleSaving: Promise<void> | undefined;
  let loadedSkills: LoadSkillsResult = { skills: [], diagnostics: [] };
  let loadedHooks: LoadHooksResult = { hooks: [], diagnostics: [], sources: [] };
  let loadedMcpConfig: McpConfigLoadResult = { servers: [], untrustedServers: [], sources: [], diagnostics: [] };
  let mcpSession: McpSessionManager<undefined> | undefined;
  let instructionsSnapshot: ProjectInstructionsSnapshot | undefined;
  let loadedPermissions: LoadedPermissionRules = {
    user: defaultPermissionsSettings,
    project: defaultPermissionsSettings,
    projectExists: false,
    projectTrusted: false,
    diagnostics: [],
  };
  const hookStats = createHookSessionStats();
  const permissionStats = createPermissionSessionStats();
  const sessionPermissions: { allow: string[]; ask: string[]; deny: string[] } = { allow: [], ask: [], deny: [] };
  const policyDenials = new Map<string, { code: string; rule?: string; origin?: PermissionRuleSource; reason: string }>();
  const resolvedPolicyGuard = options.policyGuard ?? options.team?.policyGuard;
  const activePermissionRules = (): ScopedPermissionRules => ({
    user: loadedPermissions.user,
    project: loadedPermissions.project,
    session: sessionPermissions,
  });
  let settings: SessionSettings = {
    version: 1,
    modelId: config.modelId,
    ...(config.providerId ? { providerId: config.providerId } : {}),
    permissionMode: config.permissionMode ?? "ask",
    ...(config.interactionMode && config.interactionMode !== "default" ? { interactionMode: config.interactionMode } : {}),
    ...(config.reasoningEffort && config.reasoningEffort !== "off" ? { reasoningEffort: config.reasoningEffort } : {}),
  };
  let permissionModeSource: PermissionModeSource = options.permissionModeSource ?? "global";
  const matchesPersistedSettings = (data: SessionData): boolean =>
    sameSettings(readSessionSettings(data), settings)
    && (hasLocalPermissionOverride(data) ? "local" : "global") === permissionModeSource;
  let contextUsage = modelContext(config.modelId, config.contextWindow);
  let sessionUsage: SessionUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0, turns: 0 };
  const customPricing = extractCustomPricingMap(config.presetModels);
  let activeBudgetExceeded: BudgetExceededInfo | undefined;
  let sessionPlan: SessionPlan | undefined;
  let planDirty = false;
  const namespace = config.sessionNamespace ?? sessionNamespace(cwd);
  let sessionWorktree: SessionWorktree | undefined = config.worktree;
  const resolveModelLimits = async (modelId: string, providerId?: string): Promise<{ contextWindow?: number; maxOutputTokens?: number }> => {
    let contextWindow: number | undefined;
    let maxOutputTokens: number | undefined;
    if (providerId) {
      const defaults = await readGlobalDefaults(configDir).catch(() => undefined);
      const providerModel = defaults?.providers?.[providerId]?.models.find(item => item.id === modelId);
      if (providerModel?.contextWindow) contextWindow = providerModel.contextWindow;
      if (providerModel?.maxOutputTokens) maxOutputTokens = providerModel.maxOutputTokens;
    } else {
      const preset = config.presetModels?.find(item => item.id === modelId);
      if (preset?.contextWindow) contextWindow = preset.contextWindow;
      if (preset?.maxOutputTokens) maxOutputTokens = preset.maxOutputTokens;
    }
    if (contextWindow === undefined && modelId === config.modelId && config.contextWindow !== undefined) {
      contextWindow = config.contextWindow;
    }
    if (maxOutputTokens === undefined && modelId === config.modelId && config.maxOutputTokens !== undefined) {
      maxOutputTokens = config.maxOutputTokens;
    }
    return { contextWindow, maxOutputTokens };
  };
  const deriveEffectiveMaxOutputTokens = (explicit?: number, contextWindow?: number): number | undefined =>
    explicit ?? (contextWindow && contextWindow >= 128_000 ? 16_384 : undefined);
  try {
    await mkdir(dirname(config.databasePath), { recursive: true });
    store = await createSqliteSessionStore({ filename: config.databasePath });
    const sessionStore = store;
    const memoryConnection: MemoryModelConnection = {
      baseURL: config.baseURL,
      apiKeyEnv: config.apiKeyEnv,
      noAuth: config.noAuth,
      providerOptions: options.provider,
    };
    if (config.databasePath !== ":memory:") {
      try { checkpointStore = createSqliteFileCheckpointStore(checkpointDatabasePath(config.databasePath)); } catch { /* Best-effort file checkpoints must never block session startup. */ }
    }
    let saved = config.sessionId ? await store.read({ namespace, id: config.sessionId }) : undefined;
    if (config.sessionId && !saved) throw settingsError("SESSION_NOT_FOUND");
    // Self-heal an orphaned pending turn or blocked outcome_unknown history left behind by a prior crash/kill.
    if (saved) {
      const hasBlockedTurn = saved.data.turns.some(turn => turn.historyStatus === "blocked");
      if (saved.data.pending || hasBlockedTurn) {
        const healedTurns = hasBlockedTurn
          ? saved.data.turns.map(turn => turn.historyStatus !== "blocked" ? turn : {
              ...turn,
              historyStatus: "ready" as const,
              messages: turn.messages.map(message => message.role === "toolResult" && message.execution === "outcome_unknown"
                ? { ...message, execution: "failed" as const, content: "[Previous tool outcome could not be confirmed after interruption; verify workspace state before retrying.]" }
                : message),
            })
          : saved.data.turns;
        const cas = await store.compareAndSet(
          { namespace, id: saved.data.id },
          saved.revision,
          { ...saved.data, pending: null, turns: healedTurns, updatedAt: new Date().toISOString() },
        ).catch(() => ({ applied: false as const }));
        if (cas.applied) {
          saved = await store.read({ namespace, id: saved.data.id });
        }
      }
    }
    sessionWorktree = config.worktree ?? parseSessionWorktree(saved?.data.metadata.alphacodeWorktree);
    if (saved) {
      settings = readSessionSettings(saved.data);
      permissionModeSource = hasLocalPermissionOverride(saved.data) ? "local" : "global";
    }
    const initialLimits = await resolveModelLimits(settings.modelId, settings.providerId);
    contextUsage = restoreContext(saved?.data.metadata.alphacodeContext,
      modelContext(settings.modelId, initialLimits.contextWindow));
    sessionPlan = resolveRestoredSessionPlan(saved?.data.metadata.alphacodePlan, saved?.data.turns);
    if (saved?.data.metadata.alphacodePlan !== undefined && !sessionPlan) {
      planDirty = true;
    }
    const effectiveMaxOutputTokens = deriveEffectiveMaxOutputTokens(initialLimits.maxOutputTokens, contextUsage.contextWindow);
    if (effectiveMaxOutputTokens !== undefined && contextUsage.maxOutputTokens === undefined) {
      contextUsage = { ...contextUsage, maxOutputTokens: effectiveMaxOutputTokens };
    }
    const backgroundCommandsEnabled = config.backgroundCommands !== undefined
      ? config.backgroundCommands
      : !isEnvFlagEnabled(["ALPHACODE_DISABLE_BACKGROUND_TASKS", "CLAUDE_CODE_DISABLE_BACKGROUND_TASKS"]);
    const monitorCommandsEnabled = backgroundCommandsEnabled && (
      config.monitorCommands !== undefined
        ? config.monitorCommands
        : !isEnvFlagEnabled(["ALPHACODE_DISABLE_MONITOR", "CLAUDE_CODE_DISABLE_MONITOR"])
    );
    let childApprovalQueue: Promise<unknown> = Promise.resolve();
    let childWorktreeMergeQueue: Promise<unknown> = Promise.resolve();

    const hostWakeupService: HostWakeupService = {
      enqueueWakeup(event) {
        options.wakeup?.manager.notifyPluginEvent(sessionId, event);
      },
    };

    const hostAgentFactoryService: HostAgentFactoryService = {
      async spawnAgent(spawnOpts): Promise<HostManagedAgentHandle> {
        const chosenModel = spawnOpts.modelId && spawnOpts.modelId !== settings.modelId
          ? await buildModel(spawnOpts.modelId, settings.providerId).catch(() => activeModel)
          : activeModel;
        if (!chosenModel) {
          throw new Error("No active model is configured for this session.");
        }
        const childTools = spawnOpts.readOnly
          ? [readFileTool, searchTool]
          : [...codingTools];
        const parentApprove = options.approve;
        const childApprove = parentApprove
          ? (action: CodingAction, callCtx: { readonly callId: string; readonly assistantId: string; readonly runId: string; readonly signal: AbortSignal }): Promise<"allow" | "deny"> => {
            const run = async (): Promise<"allow" | "deny"> => {
              const suggestedRule = action.preview.type === "command"
                ? suggestCommandApprovalRule(action.preview.command)
                : (action.call.name.startsWith("mcp__") || action.call.name.startsWith("plugin__"))
                  ? action.call.name
                  : undefined;
              const allowed = await parentApprove({
                name: action.call.name,
                assistantId: callCtx.assistantId,
                callId: callCtx.callId,
                ...(suggestedRule ? { suggestedRule } : {}),
                preview: action.preview.type === "command"
                  ? action.preview
                  : { type: "tool" },
              }, callCtx.signal);
              return allowed ? "allow" : "deny";
            };
            const queued = childApprovalQueue.then(run, run);
            childApprovalQueue = queued.then(() => undefined, () => undefined);
            return queued;
          }
          : undefined;

        let modelCalls = 0;
        let toolCalls = 0;
        let filesChanged = 0;

        const extraToolNames = new Set((spawnOpts.extraTools ?? []).map(t => t.info.name));
        const child = await createCodingAgent({
          model: chosenModel,
          cwd: spawnOpts.cwd,
          shell: spawnOpts.readOnly ? false : undefined,
          fileAccess: "host",
          backgroundCommands: false,
          commandEnv: { ALPHACODE_SUBPROCESS: "1" },
          commandInterceptor: async cmdInput => {
            const leakedBuiltinNs = detectBuiltinCliNamespaceInCommand(cmdInput.command, VIRTUAL_ONLY_BUILTIN_CLI_NAMESPACES);
            if (leakedBuiltinNs) return malformedBuiltinCliOutcome(leakedBuiltinNs);
            return undefined;
          },
          tools: childTools,
          extraTools: spawnOpts.extraTools,
          plugins: spawnOpts.extraAdkPlugins ?? [],
          instructions: spawnOpts.instructions,
          limits: {
            maxModelCalls: spawnOpts.maxModelCalls ?? 24,
            maxToolCalls: spawnOpts.maxToolCalls ?? 64,
            ...(spawnOpts.timeoutMs !== undefined ? { timeoutMs: spawnOpts.timeoutMs } : { timeoutMs: undefined }),
          },
          policy: {
            decide(action) {
              const evaluation = evaluatePermissionPolicy(
                settings.permissionMode,
                action,
                settings.interactionMode ?? "default",
                activePermissionRules(),
              );
              // PERM-1: explicit deny rules always dominate any runtime guard.
              if (evaluation.decision === "deny" && evaluation.source === "deny") return "deny";
              const guarded = resolvedPolicyGuard?.(action);
              if (guarded === "deny") return "deny";
              if (guarded === "ask" && evaluation.source !== "allow") return "ask";
              if (guarded === "allow") return "allow";
              if (evaluation.decision === "deny") return "deny";
              if (spawnOpts.readOnly && action.kind !== "read" && action.kind !== "search" && !extraToolNames.has(action.call.name)) {
                return "deny";
              }
              return evaluation.decision;
            },
          },
          approve: spawnOpts.readOnly ? undefined : childApprove,
          onEvent(event) {
            if (event.type === "file.changed") {
              filesChanged++;
              spawnOpts.onEvent?.({ type: "file.changed", path: event.path });
            }
          },
        });

        const unsub = child.subscribe(event => {
          if (event.type === "model.start") {
            modelCalls++;
            spawnOpts.onEvent?.({ type: "model.start" });
          } else if (event.type === "tool.start") {
            toolCalls++;
            spawnOpts.onEvent?.({ type: "tool.start", toolName: event.name });
          } else if (event.type === "tool.end") {
            spawnOpts.onEvent?.({ type: "tool.end" });
          }
        });

        return {
          async prompt(promptInput, promptOpts) {
            const startedAt = Date.now();
            const startModelCalls = modelCalls;
            const startToolCalls = toolCalls;
            const startFilesChanged = filesChanged;
            const runResult = await child.prompt(promptInput, promptOpts);
            const durationMs = Math.max(0, Date.now() - startedAt);
            const rawUsage = runResult.usage;
            if (options.usage && rawUsage) {
              options.usage.record({
                id: `swarm:${sessionId}:${spawnOpts.name}:${randomUUID().slice(0, 8)}`,
                timestampMs: Date.now(),
                source: "swarm",
                projectId: namespace,
                sessionId,
                providerId: settings.providerId,
                modelId: spawnOpts.modelId ?? settings.modelId,
                inputTokens: rawUsage.inputTokens ?? 0,
                outputTokens: rawUsage.outputTokens ?? 0,
                cacheReadTokens: rawUsage.cacheReadTokens,
                cacheWriteTokens: rawUsage.cacheWriteTokens,
              });
            }
            let fallbackText = "";
            for (let i = child.state.messages.length - 1; i >= 0; i--) {
              const message = child.state.messages[i];
              if (message?.role === "assistant" && message.text.trim()) {
                fallbackText = message.text.trim();
                break;
              }
            }
            const text = runResult.text.trim() || fallbackText;
            const inputTokens = rawUsage?.inputTokens ?? 0;
            const outputTokens = rawUsage?.outputTokens ?? 0;
            return {
              status: runResult.status,
              text,
              modelCalls: Math.max(0, modelCalls - startModelCalls),
              toolCalls: Math.max(0, toolCalls - startToolCalls),
              filesChanged: Math.max(0, filesChanged - startFilesChanged),
              durationMs,
              ...(rawUsage ? {
                usage: {
                  inputTokens,
                  outputTokens,
                  totalTokens: inputTokens + outputTokens,
                  ...(rawUsage.cacheReadTokens !== undefined ? { cacheReadTokens: rawUsage.cacheReadTokens } : {}),
                  ...(rawUsage.cacheWriteTokens !== undefined ? { cacheWriteTokens: rawUsage.cacheWriteTokens } : {}),
                },
              } : {}),
            };
          },
          steer(steerInput) {
            void child.steer(steerInput).catch(() => undefined);
          },
          async close() {
            unsub();
            await child.close();
          },
        };
      },
    };

    const hostWorktreeService: HostWorktreeService = {
      async allocate(allocOpts): Promise<HostWorktreeRef> {
        const wt = await createSessionWorktree({
          workspaceRoot: cwd,
          worktreeBaseDir: join(dirname(config.databasePath), "worktrees"),
          projectId: namespace,
          sessionId,
          name: allocOpts?.name,
        });
        return {
          path: wt.path,
          branch: wt.branch,
          ...(wt.baseBranch ? { baseBranch: wt.baseBranch } : {}),
          baseCommit: wt.baseCommit,
          repoRoot: wt.repoRoot,
        };
      },
      merge(ref, mergeOpts) {
        const run = () => mergeSessionWorktree(
          {
            path: ref.path,
            branch: ref.branch,
            ...(ref.baseBranch ? { baseBranch: ref.baseBranch } : {}),
            baseCommit: ref.baseCommit,
            repoRoot: ref.repoRoot,
            createdAt: new Date().toISOString(),
          },
          mergeOpts,
        );
        const queued = childWorktreeMergeQueue.then(run, run);
        childWorktreeMergeQueue = queued.then(() => undefined, () => undefined);
        return queued;
      },
      async cleanup(ref) {
        await removeSessionWorktree(
          { repoRoot: ref.repoRoot, path: ref.path, branch: ref.branch },
          { deleteBranch: true },
        );
        return { cleanedUp: true };
      },
    };

    const builtinPlugins = createBuiltinRuntimePlugins({
      cwd,
      namespace,
      sessionId,
      databasePath: config.databasePath,
      contextWindow: contextUsage.contextWindow,
      maxOutputTokens: effectiveMaxOutputTokens,
      autoCompact: config.autoCompact,
      savedSession: Boolean(saved),
      includeMonitor: monitorCommandsEnabled,
      hostServices: {
        wakeup: hostWakeupService,
        agentFactory: hostAgentFactoryService,
        worktree: hostWorktreeService,
      },
      getMessages: () => agent?.state.messages ?? [],
      onContextEvent(event) {
        if (event.type === 'usage') {
          const micro = contextUsage.microcompaction && event.prunedCount !== undefined
            ? { ...contextUsage.microcompaction, prunedCount: event.prunedCount }
            : contextUsage.microcompaction;
          contextUsage = {
            ...contextUsage,
            tokens: event.tokens,
            inputBudget: event.inputBudget,
            maxOutputTokens: event.maxOutputTokens,
            automatic: event.automatic,
            ...(micro ? { microcompaction: micro } : {}),
          };
        } else if (event.type === 'microcompact') {
          const savedDelta = Math.max(0, (event.before ?? 0) - (event.after ?? 0));
          contextUsage = {
            ...contextUsage,
            microcompaction: {
              prunedCount: event.prunedCount ?? 0,
              savedTokens: (contextUsage.microcompaction?.savedTokens ?? 0) + savedDelta,
              ...(event.before !== undefined ? { before: event.before } : {}),
              ...(event.after !== undefined ? { after: event.after } : {}),
            },
          };
        } else if (event.type !== 'skip') {
          contextUsage = {
            ...contextUsage,
            compaction: {
              status: event.type,
              ...(event.before !== undefined ? { before: event.before } : {}),
              ...(event.after !== undefined ? { after: event.after } : {}),
              ...(event.reason ? { reason: event.reason } : {}),
            },
          };
        }
        for (const listener of subscriptions.keys()) listener({ type: 'context.usage', usage: contextUsage });
      },
      uploads,
      uploadScope,
      sessionStore,
      ...(options.memory ? {
        memory: {
          ...options.memory,
          getActiveModel: () => activeModel,
          connection: memoryConnection,
        },
      } : {}),
      onMemoryReady(output) {
        memoryHandle = output.handle;
        memoryWriteMode = output.writeMode;
        memoryPrimaryScope = output.primaryScope;
      },
    });
    const loadedPlugins = await loadRuntimePluginHost({
      config,
      cwd,
      sessionId,
      namespace,
      builtins: builtinPlugins,
    });
    pluginHost = loadedPlugins.host;
    pluginDiscoveryDiagnostics = loadedPlugins.discoveryDiagnostics;
    const artifacts = pluginHost.getService("@alpha/artifact#store") as ArtifactStore | undefined;
    contextEvents = pluginHost.getService("@alpha/context#events") as ContextEventsService | undefined;
    const readContext = pluginHost.getService("@alpha/context#reader") as ContextReader | undefined;
    const agentKey = saved?.data.agentKey && (saved.data.agentKey.startsWith("alphacode-v1:") || saved.data.agentKey.startsWith("alphacode-v2:"))
      ? saved.data.agentKey : `alphacode-v2:${settings.modelId}`;
    const uiPluginActive = pluginHost.plugins.some(p => p.id === "@alpha/ui" && p.status === "active");
    const swarmPluginActive = pluginHost.plugins.some(p => p.id === "@alpha/swarm" && p.status === "active");
    const builtinSkillNames = Array.from(new Set([
      "plan",
      "browser-use",
      ...(uiPluginActive ? ["intelligent-ui"] : []),
      ...(swarmPluginActive ? ["swarm"] : []),
      ...(options.schedules ? ["schedule"] : []),
      ...(options.team?.builtinSkillNames ?? []),
    ]));
    const pluginExtraSkillRoots: SkillRoot[] = pluginHost.skillRoots.map(sr => ({
      path: sr.path,
      source: sr.source === "project" ? "project" : "user",
      trusted: true,
    }));
    const combinedExtraSkillRoots: SkillRoot[] = [
      ...(options.team?.extraSkillRoots ?? []),
      ...pluginExtraSkillRoots,
    ];
    [loadedSkills, loadedHooks, loadedPermissions, loadedMcpConfig] = await Promise.all([
      loadRuntimeSkills(config, cwd, {
        ...(combinedExtraSkillRoots.length > 0 ? { extraRoots: combinedExtraSkillRoots } : {}),
        ...(options.team?.allowedSkillNames ? { allowedNames: options.team.allowedSkillNames } : {}),
        ...(builtinSkillNames.length > 0 ? { builtinNames: builtinSkillNames } : {}),
      }),
      loadRuntimeHooks(config, cwd),
      loadRuntimePermissionRules(config, cwd),
      loadRuntimeMcpConfig(config, cwd, undefined, {
        pluginConfigPaths: pluginHost.mcpPaths.map(item => ({
          pluginId: item.pluginId,
          path: item.path,
          trusted: true,
        })),
      }),
    ]);
    manager = createSessionManager({ store, namespace, agentKey });
    if (saved) {
      session = await manager.openSession(sessionId);
      const globalPermissionMode = config.permissionMode;
      const shouldAdoptGlobalPermission = permissionModeSource === "global"
        && globalPermissionMode !== undefined
        && settings.permissionMode !== globalPermissionMode;
      if (shouldAdoptGlobalPermission) {
        settings = { ...settings, permissionMode: globalPermissionMode };
      }
      if (saved.data.metadata.alphacode === undefined || shouldAdoptGlobalPermission) {
        await manager.updateSession(session.id, { metadata: { ...saved.data.metadata, alphacode: { ...settings } } }, { expectedRevision: saved.revision });
      }
      const snapshot = await session.getSnapshot();
      messages = restoreMessages(snapshot.data, urlForAttachment);
      sessionUsage = enrichSessionUsageWithCost(sumSessionUsage(snapshot.data.turns), settings.modelId, customPricing);
      title = displayText(snapshot.data.title, 200);
    }
    let initialModel: LanguageModel;
    try {
      initialModel = await buildModel(settings.modelId, settings.providerId);
    } catch (error) {
      // Allow reopening archived sessions even if their historical custom provider was later deleted.
      if (!saved || !settings.providerId) throw error;
      settings = {
        version: 1,
        modelId: config.modelId,
        ...(config.providerId ? { providerId: config.providerId } : {}),
        permissionMode: settings.permissionMode,
        ...(settings.interactionMode ? { interactionMode: settings.interactionMode } : {}),
        ...(settings.reasoningEffort ? { reasoningEffort: settings.reasoningEffort } : {}),
      };
      initialModel = await buildModel(settings.modelId, settings.providerId);
      if (session) {
        const latest = await session.getSnapshot();
        if (!latest.data.pending) {
          await manager.updateSession(session.id, {
            metadata: { ...latest.data.metadata, alphacode: { ...settings } },
          }, { expectedRevision: latest.revision });
        }
      }
    }
    activeModel = initialModel;
    const withEffort = <T extends { thinkingLevel?: ThinkingLevel }>(input: T): T => {
      const effort = settings.reasoningEffort;
      if (!effort || effort === "off" || input.thinkingLevel !== undefined) return input;
      return { ...input, thinkingLevel: effort };
    };
    const model: LanguageModel = {
      get provider() { return (activeModel ?? initialModel).provider; },
      get modelId() { return (activeModel ?? initialModel).modelId; },
      get metadata() { return (activeModel ?? initialModel).metadata; },
      generate: input => (activeModel ?? initialModel).generate(withEffort(input)),
      stream: input => (activeModel ?? initialModel).stream(withEffort(input)),
    };
    const activeManager = manager;
    initialize = async (input) => {
      // A new CLI/Web session is only a draft until a valid prompt reaches here.
      if (!session) {
        const createdTitle = title;
        session = await activeManager.createSession({ id: sessionId,
          title: createdTitle,
          metadata: {
            alphacode: { ...settings },
            ...(permissionModeSource === "local" ? { alphacodePermissionOverride: true } : {}),
            ...(sessionWorktree ? { alphacodeWorktree: serializeSessionWorktree(sessionWorktree) } : {}),
          },
        });
        initialTitle = createdTitle;
        if (title !== createdTitle) titleDirty = true;
        titleInput = input;
        emitTitle("ready");
      }
      if (agent) return { agent, session };
      const approve = options.approve;
      const policySession = session;
      if (!mcpSession && (loadedMcpConfig.servers.length > 0 || loadedMcpConfig.untrustedServers.length > 0)) {
        mcpSession = await connectMcpServers<undefined>(loadedMcpConfig.servers, {
          cwd,
          authProvider: createMcpOAuthProvider(config.configDirectory ?? globalConfigDirectory()),
          untrustedServers: loadedMcpConfig.untrustedServers,
          onImage: async (image, context) => {
            const bytes = Buffer.from(image.data, "base64");
            const mediaType = detectImageMagic(bytes);
            if (!mediaType) return undefined;
            const ext = mediaType === "image/jpeg" ? "jpg"
              : mediaType === "image/gif" ? "gif"
              : mediaType === "image/webp" ? "webp"
              : "png";
            const stored = await uploads.save(uploadScope, {
              name: `${context.serverName}-${context.toolName}.${ext}`,
              mediaType,
              bytes,
            });
            return {
              uploadId: stored.id,
              path: stored.path,
              mediaType: stored.mediaType,
              size: stored.size,
              sha256: stored.sha256,
            };
          },
        });
      }
      const interceptors: CommandInterceptor[] = [
        createRuntimePlanCommandInterceptor({
          getPlan: () => sessionPlan,
          setPlan: nextPlan => {
            sessionPlan = nextPlan && nextPlan.items.length > 0 ? nextPlan : undefined;
            planDirty = true;
            for (const listener of subscriptions.keys()) listener({ type: "plan.updated", plan: sessionPlan });
          },
        }),
        createRuntimeBgCommandInterceptor({
          getManager: () => backgroundManager,
        }),
        ...(loopBridge
          ? [createRuntimeLoopCommandInterceptor({ bridge: loopBridge })]
          : []),
        ...(options.schedules
          ? [createRuntimeScheduleCommandInterceptor({
            schedules: options.schedules,
            sessionId,
            getSessionTitle: () => title || undefined,
          })]
          : []),
        ...(pluginHost?.commandInterceptors.map(item => item.interceptor as CommandInterceptor) ?? []),
        ...(options.team?.commandInterceptor ? [options.team.commandInterceptor] : []),
      ];
      const browserCommandEnv = options.browser
        ? await options.browser.ensureSessionEnv(sessionId).catch(() => undefined)
        : undefined;
      const commandInterceptor: CommandInterceptor | undefined = interceptors.length > 0 || options.browser
        ? async (cmdInput, cmdOptions) => {
          for (const intercept of interceptors) {
            const outcome = await intercept(cmdInput, cmdOptions);
            if (outcome) return outcome;
          }
          const leakedBuiltinNs = detectBuiltinCliNamespaceInCommand(cmdInput.command, VIRTUAL_ONLY_BUILTIN_CLI_NAMESPACES);
          if (leakedBuiltinNs) {
            return malformedBuiltinCliOutcome(leakedBuiltinNs);
          }
          if (options.browser) {
            void Promise.resolve(options.browser.notifyCommand(sessionId, cmdInput.command)).catch(() => undefined);
          }
          return undefined;
        }
        : undefined;
      const runtimeCommandEnv: Record<string, string> = {
        ALPHACODE_SUBPROCESS: "1",
        ...(browserCommandEnv ?? {}),
      };
      const pluginTools = [...(pluginHost?.tools ?? [])];
      const mergedExtraTools = [
        ...(mcpSession ? mcpSession.tools : []),
        ...(options.team?.extraTools ?? []),
      ];
      agent = await createCodingAgent({
        // The first model call happens after the Session plugin has persisted
        // admission. Title generation must not run for rejected/local prompts.
        model: wrapModelWithAttachments(model, {
          uploads,
          scopeId: uploadScope,
          onStreamStart: () => startTitle(model),
        }), cwd,
        tools: pluginTools,
        skills: loadedSkills.skills,
        ...(mergedExtraTools.length > 0 ? { extraTools: mergedExtraTools } : {}),
        ...(commandInterceptor ? { commandInterceptor } : {}),
        commandEnv: runtimeCommandEnv,
        projectInstructions: {
          onSnapshot: snapshot => {
            instructionsSnapshot = snapshot;
          },
        },
        lifecycleHooks: loadedHooks.hooks.length > 0
          ? {
            hooks: loadedHooks.hooks,
            onHookEvent: execution => recordHookExecution(hookStats, execution),
          }
          : undefined,
        ...(artifacts ? { artifacts: { store: artifacts, scope: { namespace, sessionId } } } : {}),
        ...(readContext ? { readContext } : {}),
        initialPlan: sessionPlan ?? null,
        fileAccess: "host",
        commandTimeoutMs: config.commandTimeoutMs !== undefined
          ? config.commandTimeoutMs
          : (parsePositiveEnvInt(["ALPHACODE_BASH_DEFAULT_TIMEOUT_MS", "BASH_DEFAULT_TIMEOUT_MS"]) ?? 120_000),
        commandMaxTimeoutMs: config.commandMaxTimeoutMs !== undefined
          ? config.commandMaxTimeoutMs
          : (parsePositiveEnvInt(["ALPHACODE_BASH_MAX_TIMEOUT_MS", "BASH_MAX_TIMEOUT_MS"]) ?? 600_000),
        backgroundCommands: backgroundCommandsEnabled
          ? {
            ...(config.monitorMaxTimeoutMs !== undefined ? { monitorMaxTimeoutMs: config.monitorMaxTimeoutMs } : {}),
            onReady: mgr => { backgroundManager = mgr; },
          }
          : false,
        onEvent: event => {
          if (event.type === "background.changed") {
            backgroundTasks = event.tasks.map(toBackgroundTaskView);
            for (const listener of subscriptions.keys()) listener({ type: "background.tasks", tasks: backgroundTasks });
            return;
          }
          if (event.type === "background.event") {
            options.wakeup?.manager.notifyBackgroundEvent(sessionId, event.event);
            return;
          }
          if (event.type === "plan.updated") {
            sessionPlan = event.plan.items.length > 0 ? event.plan : undefined;
            planDirty = true;
            for (const listener of subscriptions.keys()) listener({ type: "plan.updated", plan: sessionPlan });
            return;
          }
          if (event.type === "file.changed" && checkpointStore && event.afterContent !== undefined) {
            try {
              checkpointStore.recordFileChange({
                namespace,
                sessionId,
                turnIndex: activeTurnIndex,
                workspaceRoot: cwd,
                filePath: event.path,
                beforeContent: event.beforeContent ?? null,
                afterContent: event.afterContent,
              });
            } catch {
              // File checkpoint capture is best-effort and must never interfere with tool execution.
            }
          }
        },
        limits: {
          timeoutMs: undefined,
          maxModelCalls: config.maxModelCalls ?? 80,
          maxToolCalls: null,
          maxHistoryMessages: null, maxHistoryBytes: null,
        },
        policy: { decide: async (action, ctx) => {
          // A second process may have changed metadata before this run's admission.
          if (!matchesPersistedSettings((await policySession.getSnapshot()).data)) return "deny";
          const evaluation = evaluatePermissionPolicy(
            settings.permissionMode,
            action,
            settings.interactionMode ?? "default",
            activePermissionRules(),
          );
          recordPermissionEvaluation(permissionStats, action, evaluation);
          const key = `${ctx.assistantId}:${ctx.callId}`;
          // PERM-1: explicit deny rules always dominate any runtime guard.
          if (evaluation.decision === "deny" && evaluation.source === "deny" && evaluation.matchedRule) {
            policyDenials.set(key, {
              code: "PERMISSION_RULE_DENIED",
              rule: evaluation.matchedRule,
              origin: evaluation.ruleOrigin,
              reason: evaluation.reason ?? `Blocked by deny rule "${evaluation.matchedRule}".`,
            });
            return "deny";
          }
          const guarded = resolvedPolicyGuard?.(action);
          if (guarded === "deny") {
            policyDenials.set(key, {
              code: "POLICY_GUARD_DENIED",
              reason: "Blocked by runtime safety policy.",
            });
            return "deny";
          }
          if (guarded === "ask" && evaluation.source !== "allow") {
            return "ask";
          }
          if (guarded === "allow") {
            return "allow";
          }
          if (evaluation.decision === "deny" && evaluation.source === "plan") {
            policyDenials.set(key, {
              code: "PLAN_MODE_READ_ONLY",
              reason: evaluation.reason ?? "Plan mode is read-only.",
            });
          }
          return evaluation.decision;
        } },
        approve: approve ? async (action, ctx) => {
          const scope = { namespace, sessionId };
          options.trace?.service.recordApproval(scope, ctx.runId, action.call.assistantId, action.call.callId, 'start');
          let allowed: boolean | undefined;
          try {
            const suggestedRule = action.preview.type === "command"
              ? suggestCommandApprovalRule(action.preview.command)
              : (action.call.name.startsWith("mcp__") || action.call.name.startsWith("plugin__"))
                ? action.call.name
                : undefined;
            allowed = await approve({
              name: action.call.name,
              assistantId: action.call.assistantId, callId: action.call.callId,
              ...(suggestedRule ? { suggestedRule } : {}),
              preview: action.preview.type === "command" ? action.preview : { type: "tool" },
            }, ctx.signal);
            if (!allowed) {
              policyDenials.set(`${action.call.assistantId}:${action.call.callId}`, {
                code: "APPROVAL_DENIED",
                reason: "Action was not approved by the user.",
              });
            }
            return allowed ? "allow" : "deny";
          } finally {
            options.trace?.service.recordApproval(scope, ctx.runId, action.call.assistantId, action.call.callId, 'end', allowed);
          }
        } : undefined,
        instructions: [
          "You are AlphaCode. Respond in the user's language. Use Markdown for explanations and fenced blocks for code. Keep answers concise.",
          ...(pluginHost?.instructions ?? []),
          ...(loopsEnabled ? [LOOP_INSTRUCTIONS] : []),
          ...(options.team?.extraInstructions ? [options.team.extraInstructions] : []),
        ].join("\n\n"),
        plugins: [
          ...(config.globalInstructions ? [globalInstructionsPlugin<CodingContext<undefined>>(config.globalInstructions, config.globalInstructionsPath ?? "~/.alphacode/AGENTS.md")] : []),
          {
            id: "alphacode/permission-denials",
            apiVersion: 1,
            setup(api) {
              api.hook("mapToolResult", result => {
                if (result.execution !== "denied") return result.content;
                const key = `${result.assistantId}:${result.callId}`;
                const denial = policyDenials.get(key);
                if (!denial) return result.content;
                policyDenials.delete(key);
                return JSON.stringify({
                  ok: false,
                  code: denial.code,
                  detail: {
                    ...(denial.rule ? { rule: denial.rule } : {}),
                    ...(denial.origin ? { origin: denial.origin } : {}),
                    reason: denial.reason,
                  },
                });
              });
              api.observe(event => {
                if (event.type === "run.end") policyDenials.clear();
              });
            },
          },
          createPlanModePlugin(() => (settings.interactionMode ?? "default") === "plan"),
          ...(config.maxBudgetUsd !== undefined ? [createBudgetGuardPlugin({
            maxBudgetUsd: config.maxBudgetUsd,
            getModelId: () => settings.modelId,
            getBaseCostUsd: () => sessionUsage.costUsd ?? 0,
            customPricing,
            onBudgetExceeded: info => {
              activeBudgetExceeded = info;
              options.wakeup?.manager.onBudgetExceeded(sessionId);
              preparation?.abort();
              agent?.abort();
            },
          })] : []),
          ...(pluginHost?.adkPlugins ?? []),
          createSessionPlugin({ session }),
          ...(pluginHost?.modelContext ? [createModelContextBridgePlugin<CodingContext<undefined>>(pluginHost.modelContext, pluginHost.slotOwners["kernel.modelContext"] ?? "custom")] : []),
          ...(options.team?.extraPlugins ?? []),
          ...(options.usage ? [options.usage.createPlugin<CodingContext<undefined>>({
            source: options.usageSource ?? (options.team ? "team" : "chat"),
            projectId: namespace,
            sessionId,
            getProviderId: () => settings.providerId,
            getModelId: () => settings.modelId,
          })] : []),
          ...(options.trace ? [createTracePlugin<CodingContext<undefined>>({ service: options.trace.service, scope: { namespace, sessionId } })] : []),
        ],
      });
      detachTrace = options.trace?.bind({ namespace, sessionId }, agent, session);
      for (const listener of subscriptions.keys()) subscriptions.set(listener, subscribeToAgent(agent, listener, urlForAttachment, getDiagnosticContext));
      return { agent, session };
    };
    if (saved) await initialize();
  } catch (error) {
    await pluginHost?.dispose().catch(() => undefined);
    checkpointStore?.close();
    detachTrace?.();
    // Startup has not accepted a prompt; release only resources created here.
    for (const resource of [agent, session, manager, store]) {
      try { await resource?.close(); } catch { /* Keep the original initialization error. */ }
    }
    throw error;
  }

  const activeStore = store, activeManager = manager;
  let changing: Promise<void> | undefined;
  let running = false;
  let cancelled = false;
  let closing: Promise<void> | undefined;
  let preparation: AbortController | undefined;
  let draining = Promise.resolve();

  function emitTitle(status: "pending" | "ready") {
    for (const listener of subscriptions.keys()) listener({ type: "session.title", title, status });
  }

  function startTitle(model: Parameters<typeof generateSessionTitle>[0]) {
    if (titleStarted || !titleInput || closing) return;
    titleStarted = true;
    titleAbort = new AbortController();
    const abort = titleAbort;
    const timeout = setTimeout(() => abort.abort(), titleTimeoutMs);
    emitTitle("pending");
    // Race the abort as well as passing its signal, so a stalled transport
    // cannot leave the sidebar loading or prevent shutdown indefinitely.
    const aborted = new Promise<undefined>(resolve => abort.signal.addEventListener("abort", () => resolve(undefined), { once: true }));
    titleWork = Promise.race([
      generateSessionTitle(model, titleInput, abort.signal, usage => {
        options.usage?.record({
          id: `title:${sessionId}`,
          timestampMs: Date.now(),
          source: "title",
          projectId: namespace,
          sessionId,
          providerId: settings.providerId,
          modelId: settings.modelId,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          cacheReadTokens: usage.cacheReadTokens,
          cacheWriteTokens: usage.cacheWriteTokens,
        });
      }).catch(() => undefined),
      aborted,
    ])
      .then(generated => {
        if (generated && !abort.signal.aborted && !titleManual) { title = generated; titleDirty = title !== initialTitle; }
        emitTitle("ready");
      }).finally(() => {
        clearTimeout(timeout);
        titleAbort = undefined;
        if (!abort.signal.aborted) void persistTitle();
      });
  }

  function persistTitle(): Promise<void> {
    if (titleSaving) return titleSaving;
    if (!session || !titleDirty || running || changing || session.state.persistence?.status === "pending") return Promise.resolve();
    const target = session;
    const version = titleVersion;
    const savingTitle = title;
    const savingManual = titleManual;
    titleSaving = (async () => {
      const snapshot = await target.getSnapshot();
      if (snapshot.data.pending) return;
      // Preserve a title changed by another writer while auto-generation was running.
      if (!savingManual && snapshot.data.title !== initialTitle) {
        if (titleVersion === version) titleDirty = false;
        return;
      }
      if (snapshot.data.title !== savingTitle) {
        await activeManager.updateSession(target.id, { title: savingTitle }, { expectedRevision: snapshot.revision });
      }
      initialTitle = savingTitle;
      if (titleVersion === version) titleDirty = false;
    })().catch(() => { /* Optional naming must never block conversation persistence. */ })
      .finally(() => {
        titleSaving = undefined;
        if (titleDirty && titleVersion !== version) void persistTitle();
      });
    return titleSaving;
  }

  async function waitForTitleSaving(): Promise<void> {
    while (titleSaving) await titleSaving;
  }

  async function applyPermissionMode(mode: PermissionMode, nextSource: PermissionModeSource = "local"): Promise<void> {
    if (!isPermissionMode(mode)) throw settingsError("SESSION_SETTINGS_INVALID");
    await waitForTitleSaving();
    if (!session) {
      settings = { ...settings, permissionMode: mode };
      permissionModeSource = nextSource;
      return;
    }
    const snapshot = await session.getSnapshot();
    if (!matchesPersistedSettings(snapshot.data)) throw settingsError("SESSION_CONFLICT");
    const next: SessionSettings = { ...settings, permissionMode: mode };
    if (sameSettings(next, settings) && nextSource === permissionModeSource) return;
    const restMetadata: Record<string, unknown> = { ...snapshot.data.metadata };
    delete restMetadata.alphacodePermissionOverride;
    const nextMetadata = {
      ...restMetadata,
      alphacode: { ...next },
      ...(nextSource === "local" ? { alphacodePermissionOverride: true } : {}),
    } as SessionData["metadata"];
    try {
      await activeManager.updateSession(session.id, {
        metadata: nextMetadata,
      }, { expectedRevision: snapshot.revision });
    } catch (error) {
      // A lost acknowledgement must not leave persisted and active permissions different.
      const found = await session.getSnapshot();
      const foundSource: PermissionModeSource = hasLocalPermissionOverride(found.data) ? "local" : "global";
      if (found.revision !== snapshot.revision + 1 || found.data.pending || !sameSettings(readSessionSettings(found.data), next) || foundSource !== nextSource) throw error;
    }
    settings = next;
    permissionModeSource = nextSource;
  }

  function parsePermissionModeCommand(
    name: string,
    rawArgs: string,
  ): { readonly mode?: PermissionMode; readonly invalidMode?: boolean } | undefined {
    const trimmed = rawArgs.trim();
    if (!trimmed) return undefined;
    const parts = trimmed.split(/\s+/);
    const first = (parts[0] ?? "").toLowerCase();
    if (name === "permission") {
      if (first === "mode") {
        const second = (parts[1] ?? "").toLowerCase();
        if (parts.length === 2 && isPermissionMode(second)) return { mode: second };
        return { invalidMode: true };
      }
      if (parts.length === 1 && isPermissionMode(first)) return { mode: first };
      return { invalidMode: true };
    }
    if (name === "permissions") {
      if (first === "mode") {
        const second = (parts[1] ?? "").toLowerCase();
        if (parts.length === 2 && isPermissionMode(second)) return { mode: second };
        return { invalidMode: true };
      }
      // Only treat bare `/permissions ask|auto|full` (single token, no rule argument) as a mode switch.
      // `/permissions ask <rule>` continues to add an `ask` rule.
      if (parts.length === 1 && isPermissionMode(first)) return { mode: first };
    }
    return undefined;
  }

  return {
    get contextUsage() { return contextUsage; },
    get sessionUsage() { return sessionUsage; },
    get plan() { return sessionPlan; },
    get backgroundTasks() { return backgroundTasks; },
    async getBackgroundTaskOutput(taskId, opts) {
      if (!backgroundManager) return undefined;
      const out = await backgroundManager.getOutput(taskId, { block: false, fromStart: opts?.fromStart ?? true });
      if (!out) return undefined;
      return {
        taskId: out.taskId,
        command: out.command,
        cwd: out.cwd,
        ...(out.label ? { label: out.label } : {}),
        status: out.status,
        isDaemon: Boolean(out.isDaemon),
        ...(out.exitCode !== undefined ? { exitCode: out.exitCode } : {}),
        stdout: out.stdout,
        stderr: out.stderr,
        truncated: out.truncated,
        ...(out.outputPath ? { outputPath: out.outputPath } : {}),
      };
    },
    async stopBackgroundTask(taskId) {
      if (!backgroundManager) return false;
      const res = await backgroundManager.stop(taskId);
      return Boolean(res);
    },
    isBackgroundEventPending(taskId, seq) {
      return backgroundManager?.isEventPending(taskId, seq) ?? false;
    },
    markBackgroundTaskNotified(taskId, seq) {
      return backgroundManager?.markNotified(taskId, seq) ?? false;
    },
    skills: Object.freeze(loadedSkills.skills.map(({ name, description, argumentHint, userInvocable }) => Object.freeze({ name, description: displayText(description, 1024), argumentHint: argumentHint === undefined ? undefined : displayText(argumentHint, 256), userInvocable }))),
    get modelId() { return settings.modelId; },
    get providerId() { return settings.providerId; },
    workspaceRoot: cwd,
    sessionId,
    ...(sessionWorktree ? { worktree: sessionWorktree } : {}),
    get sessionTitle() { return title; },
    setTitle(value) {
      const next = value.trim();
      if (!next || next.length > 200 || displayText(next, 200) !== next) return Promise.reject(settingsError("INVALID_TITLE"));
      if (closing) return Promise.reject(settingsError("SESSION_BUSY"));
      // Stop the first-message generator before taking ownership of the title.
      titleStarted = true;
      titleAbort?.abort();
      const applyDeferred = () => {
        titleVersion += 1;
        titleManual = true;
        title = next;
        titleDirty = true;
        emitTitle("ready");
      };
      // If the session is actively running, mutating settings, or has an unsaved turn,
      // apply the title metadata immediately and persist it once the session store is idle.
      if (running || changing || session?.state.persistence?.status === "pending") {
        applyDeferred();
        return Promise.resolve();
      }
      const previousTitleSaving = titleSaving;
      const work = (async () => {
        await titleWork;
        await previousTitleSaving;
        if (closing) throw settingsError("SESSION_BUSY");
        if (running || changing || session?.state.persistence?.status === "pending") {
          applyDeferred();
          return;
        }
        if (session) {
          const saved = await session.getSnapshot();
          if (saved.data.pending) {
            applyDeferred();
            return;
          }
          await activeManager.updateSession(session.id, { title: next }, { expectedRevision: saved.revision });
        }
        titleVersion += 1;
        titleManual = true;
        titleDirty = false;
        title = initialTitle = next;
        emitTitle("ready");
      })();
      const settled = work.then(() => undefined, () => undefined);
      titleSaving = settled;
      void settled.finally(() => { if (titleSaving === settled) titleSaving = undefined; });
      return work;
    },
    messages,
    get permissionMode() { return settings.permissionMode; },
    get permissionModeSource() { return permissionModeSource; },
    get interactionMode() { return settings.interactionMode ?? "default"; },
    get reasoningEffort() { return settings.reasoningEffort ?? "off"; },
    get canSteer() { return !closing && !cancelled && Boolean(agent?.state.canSteer); },
    async steer(input, attachments) {
      if (closing || cancelled || !agent?.state.canSteer) return false;
      const hasAttachments = Boolean(attachments?.length);
      if (!input.trim() && !hasAttachments) return false;
      let prepared = "";
      if (input.trim()) {
        const command = parseInput(input);
        if (command.kind === "command" && (["skills", "permission", "permissions", "compact", "remember", "memory", "hooks", "instructions", "mcp", "cost", "plugin", "plugins"].includes(command.name) || pluginHost?.slashCommands.has(command.name))) return false;
        prepared = await prepareSkillInput(input, loadedSkills.skills, preparation?.signal ?? new AbortController().signal);
      }
      const orderedAttachments = hasAttachments && attachments ? orderAttachmentsByInlineRefs(attachments, prepared) : attachments;
      const payload = hasAttachments && orderedAttachments ? encodeAttachmentInput(prepared, orderedAttachments) : prepared;
      return !closing && !cancelled && agent.state.canSteer ? agent.steer(payload) : false;
    },
    setPermissionMode(mode, setOptions) {
      if (!isPermissionMode(mode)) return Promise.reject(settingsError("SESSION_SETTINGS_INVALID"));
      const nextSource: PermissionModeSource = setOptions?.source ?? "local";
      if (closing || running || changing || session?.state.persistence?.status === "pending") return Promise.reject(settingsError("SESSION_BUSY"));
      const work = applyPermissionMode(mode, nextSource);
      changing = work.finally(() => { changing = undefined; void persistTitle(); });
      return changing;
    },
    setInteractionMode(mode) {
      if (!isInteractionMode(mode)) return Promise.reject(settingsError("SESSION_SETTINGS_INVALID"));
      if (closing || running || changing || session?.state.persistence?.status === "pending") return Promise.reject(settingsError("SESSION_BUSY"));
      const work = (async () => {
        await waitForTitleSaving();
        const next: SessionSettings = {
          version: 1,
          modelId: settings.modelId,
          ...(settings.providerId ? { providerId: settings.providerId } : {}),
          permissionMode: settings.permissionMode,
          ...(mode !== "default" ? { interactionMode: mode } : {}),
          ...(settings.reasoningEffort && settings.reasoningEffort !== "off" ? { reasoningEffort: settings.reasoningEffort } : {}),
        };
        if (sameSettings(next, settings)) return;
        if (session) {
          const snapshot = await session.getSnapshot();
          if (!matchesPersistedSettings(snapshot.data)) throw settingsError("SESSION_CONFLICT");
          try {
            await activeManager.updateSession(session.id, {
              metadata: { ...snapshot.data.metadata, alphacode: { ...next } },
            }, { expectedRevision: snapshot.revision });
          } catch (error) {
            const found = await session.getSnapshot();
            if (found.revision !== snapshot.revision + 1 || found.data.pending || !sameSettings(readSessionSettings(found.data), next)) throw error;
          }
        }
        settings = next;
      })();
      changing = work.finally(() => { changing = undefined; void persistTitle(); });
      return changing;
    },
    setReasoningEffort(effort) {
      if (!isReasoningEffort(effort)) return Promise.reject(settingsError("SESSION_SETTINGS_INVALID"));
      if (closing || running || changing || session?.state.persistence?.status === "pending") return Promise.reject(settingsError("SESSION_BUSY"));
      const work = (async () => {
        await waitForTitleSaving();
        const next: SessionSettings = {
          version: 1,
          modelId: settings.modelId,
          ...(settings.providerId ? { providerId: settings.providerId } : {}),
          permissionMode: settings.permissionMode,
          ...(settings.interactionMode && settings.interactionMode !== "default" ? { interactionMode: settings.interactionMode } : {}),
          ...(effort !== "off" ? { reasoningEffort: effort } : {}),
        };
        if (sameSettings(next, settings)) return;
        if (session) {
          const snapshot = await session.getSnapshot();
          if (!matchesPersistedSettings(snapshot.data)) throw settingsError("SESSION_CONFLICT");
          try {
            await activeManager.updateSession(session.id, {
              metadata: { ...snapshot.data.metadata, alphacode: { ...next } },
            }, { expectedRevision: snapshot.revision });
          } catch (error) {
            const found = await session.getSnapshot();
            if (found.revision !== snapshot.revision + 1 || found.data.pending || !sameSettings(readSessionSettings(found.data), next)) throw error;
          }
        }
        settings = next;
      })();
      changing = work.finally(() => { changing = undefined; void persistTitle(); });
      return changing;
    },
    setModelId(nextModelId, nextProviderId) {
      const cleaned = nextModelId.trim();
      if (!cleaned || cleaned.length > 200 || cleaned.includes("\r") || cleaned.includes("\n") || cleaned.includes("\0")) {
        return Promise.reject(settingsError("SESSION_SETTINGS_INVALID"));
      }
      let resolvedProviderId: string | undefined;
      if (nextProviderId === undefined) {
        resolvedProviderId = settings.providerId;
      } else {
        const trimmedProvider = nextProviderId.trim();
        if (!trimmedProvider || trimmedProvider === "default") {
          resolvedProviderId = undefined;
        } else if (trimmedProvider.length > 64 || !/^[A-Za-z0-9._-]+$/.test(trimmedProvider)) {
          return Promise.reject(settingsError("SESSION_SETTINGS_INVALID"));
        } else {
          resolvedProviderId = trimmedProvider;
        }
      }
      if (closing || running || changing || session?.state.persistence?.status === "pending") return Promise.reject(settingsError("SESSION_BUSY"));
      const work = (async () => {
        await waitForTitleSaving();
        const next: SessionSettings = {
          version: 1,
          modelId: cleaned,
          ...(resolvedProviderId ? { providerId: resolvedProviderId } : {}),
          permissionMode: settings.permissionMode,
          ...(settings.interactionMode && settings.interactionMode !== "default" ? { interactionMode: settings.interactionMode } : {}),
          ...(settings.reasoningEffort && settings.reasoningEffort !== "off" ? { reasoningEffort: settings.reasoningEffort } : {}),
        };
        const rebuilt = await buildModel(cleaned, resolvedProviderId);
        if (!sameSettings(next, settings) && session) {
          const snapshot = await session.getSnapshot();
          if (!matchesPersistedSettings(snapshot.data)) throw settingsError("SESSION_CONFLICT");
          try {
            await activeManager.updateSession(session.id, {
              metadata: { ...snapshot.data.metadata, alphacode: { ...next } },
            }, { expectedRevision: snapshot.revision });
          } catch (error) {
            const found = await session.getSnapshot();
            if (found.revision !== snapshot.revision + 1 || found.data.pending || !sameSettings(readSessionSettings(found.data), next)) throw error;
          }
        }
        settings = next;
        activeModel = rebuilt;
        sessionUsage = enrichSessionUsageWithCost(sessionUsage, settings.modelId, customPricing);
        for (const listener of subscriptions.keys()) listener({ type: "session.usage", usage: sessionUsage });
        const nextLimits = await resolveModelLimits(cleaned, resolvedProviderId);
        const updatedBase = modelContext(cleaned, nextLimits.contextWindow);
        const nextMaxOutputTokens = deriveEffectiveMaxOutputTokens(nextLimits.maxOutputTokens, updatedBase.contextWindow);
        contextEvents?.setContextWindow(updatedBase.contextWindow);
        contextEvents?.setMaxOutputTokens(nextMaxOutputTokens);
        const windowChanged = updatedBase.contextWindow !== contextUsage.contextWindow;
        contextUsage = {
          ...updatedBase,
          tokens: contextUsage.tokens,
          ...(windowChanged ? {} : { inputBudget: contextUsage.inputBudget }),
          maxOutputTokens: nextMaxOutputTokens ?? 8192,
          automatic: contextUsage.automatic,
        };
        for (const listener of subscriptions.keys()) listener({ type: "context.usage", usage: contextUsage });
      })();
      changing = work.finally(() => { changing = undefined; void persistTitle(); });
      return changing;
    },
    setUserPermissionRules(permissions) {
      loadedPermissions = {
        ...loadedPermissions,
        user: {
          allow: [...permissions.allow],
          ask: [...permissions.ask],
          deny: [...permissions.deny],
        },
      };
    },
    async rememberApprovalRule(rule, scope) {
      const parsed = parsePermissionRule(rule);
      if (!parsed) return;
      if (!sessionPermissions.allow.includes(parsed.canonical)) {
        sessionPermissions.allow.push(parsed.canonical);
      }
      if (scope === "always") {
        const updated = await updatePermissionsSettings(configDir, {
          allow: [...loadedPermissions.user.allow, parsed.canonical],
        });
        loadedPermissions = { ...loadedPermissions, user: updated };
      }
    },
    get unsaved() { return session?.state.persistence?.status === "pending"; },
    get blocked() {
      if (!session) return false;
      const { historyStatus, persistence } = session.state;
      return historyStatus === "blocked" || (historyStatus === "pending" && persistence?.status !== "pending")
        || agent?.state.historyStatus === "blocked" || agent?.state.boundaryStatus === "failed";
    },
    subscribe(listener) {
      const forward = (event: ChatEvent) => listener(event);
      subscriptions.set(forward, agent ? subscribeToAgent(agent, forward, urlForAttachment, getDiagnosticContext) : undefined);
      return () => { subscriptions.get(forward)?.(); subscriptions.delete(forward); };
    },
    async send(input, requestId, attachments) {
      if (closing || running || changing) throw settingsError("SESSION_BUSY");
      running = true;
      cancelled = false;
      preparation = new AbortController();
      let finishRun!: () => void;
      draining = new Promise<void>(resolve => { finishRun = resolve; });
      try {
        await waitForTitleSaving();
        const hasAttachments = Boolean(attachments?.length);
        const command = parseInput(input);
        if (!hasAttachments && command.kind === "command" && command.name === "compact") {
          const focus = command.arguments.trim() || undefined;
          if (!session || !agent) throw settingsError('CONTEXT_NOTHING_TO_COMPACT');
          const saved = await session.getSnapshot();
          if (saved.data.pending || session.state.historyStatus !== 'ready') throw settingsError('HISTORY_BLOCKED');
          const history = saved.data.turns.flatMap(turn => [...turn.messages]);
          await agent.compact({ messages: history, focus, signal: preparation.signal });
          await contextEvents?.persist(history);
          try {
            const nextMetadata: Record<string, unknown> = {
              ...saved.data.metadata,
              alphacodeContext: JSON.parse(JSON.stringify(contextUsage)),
            };
            const serializedPlan = serializeSessionPlan(sessionPlan);
            if (serializedPlan) nextMetadata.alphacodePlan = serializedPlan;
            else if (planDirty) delete nextMetadata.alphacodePlan;
            await activeManager.updateSession(session.id, { metadata: nextMetadata as typeof saved.data.metadata }, { expectedRevision: saved.revision });
            planDirty = false;
          } catch { /* Optional display counts must not affect the checkpoint. */ }
          const before = contextUsage.compaction?.status === 'end' ? contextUsage.compaction.before : undefined;
          const after = contextUsage.compaction?.status === 'end' ? contextUsage.compaction.after : undefined;
          const deltaText = before !== undefined && after !== undefined
            ? ` (${before} → ${after} tokens${before > 0 ? `, -${Math.max(0, Math.round(((before - after) / before) * 100))}%` : ""})`
            : "";
          const focusText = focus ? ` Focus: ${focus}` : "";
          return {
            status: 'completed',
            localText: `Context compacted${deltaText}. Full conversation history is preserved.${focusText}`,
            localResult: {
              kind: 'compact',
              compact: {
                status: 'end',
                ...(before !== undefined ? { before } : {}),
                ...(after !== undefined ? { after } : {}),
                ...(focus ? { focus } : {}),
              },
            },
          };
        }
        if (!hasAttachments && command.kind === "command" && command.name === "skills" && !command.arguments.trim()) {
          return { status: "completed", localText: skillStatus(loadedSkills), localResult: { kind: "skills",
            skills: loadedSkills.skills.map(skill => ({ name: skill.name, description: displayText(skill.description, 1024),
              argumentHint: displayText(skill.argumentHint, 256), userInvocable: skill.userInvocable, disableModelInvocation: skill.disableModelInvocation })),
            diagnostics: loadedSkills.diagnostics.map(d => ({ severity: d.severity, code: d.code, path: displayText(d.path, 1024), field: displayText(d.field) })) } };
        }
        if (!hasAttachments && command.kind === "command" && (command.name === "plugin" || command.name === "plugins")) {
          return {
            status: "completed",
            localText: pluginHost
              ? formatPluginsStatus(pluginHost, pluginDiscoveryDiagnostics)
              : "Plugin host not initialized.",
          };
        }
        if (!hasAttachments && command.kind === "command" && pluginHost?.slashCommands.has(command.name)) {
          const entry = pluginHost.slashCommands.get(command.name);
          if (entry) {
            const cmdResult = await entry.command.execute(command.arguments.trim(), {
              sessionId,
              workspaceRoot: cwd,
              signal: preparation.signal,
            });
            if (!cmdResult.passthrough) {
              return {
                status: cmdResult.isError ? "failed" : "completed",
                localText: cmdResult.text,
              };
            }
          }
        }
        if (!hasAttachments && command.kind === "command" && command.name === "hooks" && !command.arguments.trim()) {
          return { status: "completed", localText: formatHooksStatus(loadedHooks, hookStats) };
        }
        if (!hasAttachments && command.kind === "command" && command.name === "mcp") {
          const arg = command.arguments.trim().toLowerCase();
          if (arg && arg !== "tools" && arg !== "status") {
            return {
              status: "completed",
              localText: "Usage: /mcp [tools]",
            };
          }
          if (!mcpSession && (loadedMcpConfig.servers.length > 0 || loadedMcpConfig.untrustedServers.length > 0)) {
            mcpSession = await connectMcpServers<undefined>(loadedMcpConfig.servers, {
              cwd,
              authProvider: createMcpOAuthProvider(config.configDirectory ?? globalConfigDirectory()),
              untrustedServers: loadedMcpConfig.untrustedServers,
              signal: preparation.signal,
            });
          }
          return {
            status: "completed",
            localText: formatMcpStatus({
              statuses: mcpSession?.statuses ?? [],
              sources: loadedMcpConfig.sources,
              diagnostics: [...loadedMcpConfig.diagnostics, ...(mcpSession?.diagnostics ?? [])],
              tools: mcpSession?.toolDefinitions ?? [],
              showTools: arg === "tools",
            }),
          };
        }
        if (!hasAttachments && command.kind === "command" && command.name === "instructions" && !command.arguments.trim()) {
          const snapshot = instructionsSnapshot ?? await inspectProjectInstructions({ cwd });
          const globalInfo = config.globalInstructionsPath
            ? {
                path: config.globalInstructionsPath,
                exists: Boolean(config.globalInstructions !== undefined),
                bytes: config.globalInstructions ? Buffer.byteLength(config.globalInstructions, "utf8") : 0,
              }
            : await inspectGlobalInstructions(configDir);
          return {
            status: "completed",
            localText: formatInstructionsStatus({
              globalPath: globalInfo.path,
              globalBytes: globalInfo.bytes,
              globalExists: globalInfo.exists,
              snapshot,
            }),
          };
        }
        if (!hasAttachments && command.kind === "command" && (command.name === "permissions" || command.name === "permission")) {
          const rawArgs = command.arguments.trim();
          const modeCommand = parsePermissionModeCommand(command.name, rawArgs);
          if (modeCommand?.invalidMode) {
            return {
              status: "completed",
              localText: `Invalid permission mode. Usage: \`/${command.name} <ask|auto|full>\``,
            };
          }
          if (modeCommand?.mode) {
            if (session?.state.persistence?.status === "pending") {
              return {
                status: "failed",
                error: "Could not save permissions: SESSION_BUSY. Previous permissions remain active.",
                notice: { code: "PERMISSION_SAVE_FAILED", params: { cause: "SESSION_BUSY" } },
              };
            }
            const previousMode = settings.permissionMode;
            try {
              await applyPermissionMode(modeCommand.mode);
            } catch (error) {
              const cause = errorCode(error);
              return {
                status: "failed",
                error: `Could not save permissions: ${cause}. Previous permissions remain active.`,
                notice: { code: "PERMISSION_SAVE_FAILED", params: { cause } },
              };
            }
            return {
              status: "completed",
              localText: previousMode === modeCommand.mode
                ? `Permission mode is already \`${modeCommand.mode}\`.`
                : `Permission mode switched from \`${previousMode}\` to \`${modeCommand.mode}\`.`,
            };
          }
          if (command.name === "permission") {
            return { status: "completed", localText: "Use the /permission picker to change session permissions.", localResult: { kind: "permission" } };
          }
          if (!rawArgs) {
            return {
              status: "completed",
              localText: formatPermissionsStatus({
                permissionMode: settings.permissionMode,
                permissionModeSource,
                interactionMode: settings.interactionMode ?? "default",
                loaded: loadedPermissions,
                session: sessionPermissions,
                stats: permissionStats,
              }),
            };
          }
          const [subRaw = ""] = rawArgs.split(/\s+/);
          const sub = subRaw.toLowerCase();
          const restRaw = rawArgs.slice(subRaw.length).trim();

          if (sub === "clear") {
            const count = sessionPermissions.allow.length + sessionPermissions.ask.length + sessionPermissions.deny.length;
            sessionPermissions.allow.length = 0;
            sessionPermissions.ask.length = 0;
            sessionPermissions.deny.length = 0;
            return {
              status: "completed",
              localText: count > 0
                ? `Cleared ${count} session permission rule(s). User and trusted project rules remain active.`
                : "No session permission rules to clear.",
            };
          }

          if (sub === "allow" || sub === "ask" || sub === "deny") {
            const isGlobal = /(?:^|\s)--global(?:\s|$)/.test(restRaw);
            const ruleArg = restRaw.replace(/(?:^|\s)--global(?=\s|$)/g, " ").trim();
            const parsed = parsePermissionRule(ruleArg);
            if (!parsed) {
              return {
                status: "completed",
                localText: `Invalid permission rule. Usage: \`/permissions ${sub} <rule> [--global]\` (e.g. \`run_command(bun test *)\`, \`write(.env*)\`)`,
              };
            }
            const bucket: PermissionRuleBucket = sub;
            if (isGlobal) {
              const updated = await updatePermissionsSettings(configDir, {
                [bucket]: [...loadedPermissions.user[bucket], parsed.canonical],
              });
              loadedPermissions = { ...loadedPermissions, user: updated };
              return {
                status: "completed",
                localText: `Saved user ${bucket} rule "${parsed.canonical}" to ~/.alphacode/config.yaml.`,
              };
            }
            if (!sessionPermissions[bucket].includes(parsed.canonical)) {
              sessionPermissions[bucket].push(parsed.canonical);
            }
            return {
              status: "completed",
              localText: `Added session ${bucket} rule "${parsed.canonical}".`,
            };
          }

          if (sub === "remove" || sub === "rm") {
            const isGlobal = /(?:^|\s)--global(?:\s|$)/.test(restRaw);
            const ruleArg = restRaw.replace(/(?:^|\s)--global(?=\s|$)/g, " ").trim();
            const parsed = parsePermissionRule(ruleArg);
            if (!parsed) {
              return {
                status: "completed",
                localText: "Usage: `/permissions remove <rule> [--global]`",
              };
            }
            let removedSession = 0;
            for (const bucket of ["allow", "ask", "deny"] as const) {
              const before = sessionPermissions[bucket].length;
              sessionPermissions[bucket] = sessionPermissions[bucket].filter(entry => {
                const entryParsed = parsePermissionRule(entry);
                return (entryParsed?.canonical ?? entry) !== parsed.canonical;
              });
              removedSession += before - sessionPermissions[bucket].length;
            }
            let removedGlobal = 0;
            if (isGlobal) {
              const nextAllow = loadedPermissions.user.allow.filter(entry => (parsePermissionRule(entry)?.canonical ?? entry) !== parsed.canonical);
              const nextAsk = loadedPermissions.user.ask.filter(entry => (parsePermissionRule(entry)?.canonical ?? entry) !== parsed.canonical);
              const nextDeny = loadedPermissions.user.deny.filter(entry => (parsePermissionRule(entry)?.canonical ?? entry) !== parsed.canonical);
              removedGlobal = (loadedPermissions.user.allow.length - nextAllow.length)
                + (loadedPermissions.user.ask.length - nextAsk.length)
                + (loadedPermissions.user.deny.length - nextDeny.length);
              if (removedGlobal > 0) {
                const updated = await updatePermissionsSettings(configDir, {
                  allow: nextAllow,
                  ask: nextAsk,
                  deny: nextDeny,
                });
                loadedPermissions = { ...loadedPermissions, user: updated };
              }
            }
            const totalRemoved = removedSession + removedGlobal;
            return {
              status: "completed",
              localText: totalRemoved > 0
                ? `Removed rule "${parsed.canonical}" (${removedSession} session, ${removedGlobal} user).`
                : `No matching rule found for "${parsed.canonical}".`,
            };
          }

          if (sub === "test") {
            const [toolRaw = ""] = restRaw.split(/\s+/);
            const targetArg = restRaw.slice(toolRaw.length).trim();
            const normalizedTool = normalizePermissionToolName(toolRaw);
            if (!normalizedTool || normalizedTool === "*") {
              return {
                status: "completed",
                localText: "Usage: `/permissions test <tool> [command-or-path]` (e.g. `/permissions test run_command bun test`, `/permissions test edit_file .env`)",
              };
            }
            const toolName = normalizedTool === "write" ? "edit_file" : normalizedTool;
            const syntheticKind: CodingAction["kind"] = toolName === "run_command"
              ? "command"
              : toolName === "edit_file"
                ? "edit"
                : toolName === "create_file"
                  ? "create"
                  : toolName === "read_file" || toolName === "list_files" || toolName === "readSkill" || toolName === "read_context"
                    ? "read"
                    : toolName === "search"
                      ? "search"
                      : "custom";
            const syntheticPreview: CodingAction["preview"] = toolName === "run_command"
              ? { type: "command", command: targetArg || "echo test", cwd, shell: "shell" }
              : (toolName === "edit_file" || toolName === "create_file" || toolName === "read_file" || toolName === "list_files")
                ? { type: "path", path: targetArg || "." }
                : { type: "custom", description: targetArg || toolName };
            const syntheticAction: CodingAction = {
              kind: syntheticKind,
              cwd,
              call: {
                assistantId: "test",
                callId: "test",
                name: toolName,
                effect: "unknown",
                arguments: toolName === "run_command"
                  ? { command: targetArg || "echo test" }
                  : targetArg ? { path: targetArg } : {},
              },
              preview: syntheticPreview,
              digest: "test",
            };
            const evaluation = evaluatePermissionPolicy(
              settings.permissionMode,
              syntheticAction,
              settings.interactionMode ?? "default",
              activePermissionRules(),
            );
            const lines = [
              `Permission test: ${toolName}${targetArg ? ` ${displayText(targetArg, 160)}` : ""}`,
              `Decision: ${evaluation.decision} (source: ${evaluation.source}${evaluation.ruleOrigin ? `/${evaluation.ruleOrigin}` : ""})`,
              ...(evaluation.matchedRule ? [`Matched rule: ${evaluation.matchedRule}`] : []),
              ...(evaluation.reason ? [`Reason: ${evaluation.reason}`] : []),
            ];
            return { status: "completed", localText: lines.join("\n") };
          }

          return {
            status: "completed",
            localText: "Usage: `/permissions [mode <ask|auto|full> | ask|auto|full | allow|ask|deny <rule> [--global] | remove <rule> [--global] | clear | test <tool> [arg]]`",
          };
        }
        if (!hasAttachments && command.kind === "command" && command.name === "cost") {
          const { localResult, localText } = buildCostLocalResult(settings.modelId, sessionUsage, {
            customPricing,
            maxBudgetUsd: config.maxBudgetUsd,
          });
          return { status: "completed", localText, localResult };
        }
        if (!hasAttachments && command.kind === "command" && command.name === "remember") {
          const memorySvc = options.memory?.service;
          if (!memorySvc || !(await memorySvc.isEnabled())) {
            return { status: "completed", localText: "Memory is currently disabled. Enable Auto Memory in Settings or set memory.enabled: true in ~/.alphacode/config.yaml." };
          }
          const rawArg = command.arguments.trim();
          if (!rawArg) {
            return { status: "completed", localText: "Usage: /remember <note> (prefix with 'global:' to save to user scope)" };
          }
          const isUserScope = /^global:\s*/i.test(rawArg);
          const content = rawArg.replace(/^global:\s*/i, "").trim();
          if (!content) {
            return { status: "completed", localText: "Usage: /remember <note>" };
          }
          const targetScope: MemoryScope = isUserScope
            ? { type: "user", id: "default" }
            : (options.memory?.writeScope ?? { type: "project", id: namespace });
          const savedTopic = await memorySvc.rememberExplicit(targetScope, content, isUserScope ? "user" : "feedback");
          return { status: "completed", localText: `Remembered (${targetScope.type}): ${savedTopic.path}` };
        }
        if (!hasAttachments && command.kind === "command" && command.name === "memory") {
          const memorySvc = options.memory?.service;
          if (!memorySvc) {
            return { status: "completed", localText: "Memory service is not configured for this runtime." };
          }
          const memSettings = await memorySvc.getSettings();
          const userScope: MemoryScope = { type: "user", id: "default" };
          const projectScope: MemoryScope = options.memory?.writeScope ?? { type: "project", id: namespace };
          const rawArgs = command.arguments.trim();
          const [subRaw = ""] = rawArgs.split(/\s+/);
          const sub = subRaw.toLowerCase();
          const rest = rawArgs.slice(subRaw.length).trim();

          if (sub === "dream") {
            if (!memSettings.enabled) {
              return { status: "completed", localText: "Memory is disabled. Enable it in Settings before running /memory dream." };
            }
            if (!activeModel) {
              return { status: "completed", localText: "Model is not initialized yet." };
            }
            const report = await memorySvc.runDream(projectScope, activeModel, {
              force: true,
              connection: {
                baseURL: config.baseURL,
                apiKeyEnv: config.apiKeyEnv,
                noAuth: config.noAuth,
                providerOptions: options.provider,
              },
            });
            return {
              status: "completed",
              localText: report.status === "completed"
                ? `Auto-Dream completed (${projectScope.type}): consolidated ${report.sessionsConsolidated} session(s), updated ${report.upsertedTopics.length} topic(s), deleted ${report.deletedTopics.length}.`
                : `Auto-Dream ${report.status}: ${report.reason ?? "unknown"}.`,
            };
          }

          if (sub === "list") {
            const filterScope = rest.toLowerCase();
            if (filterScope && filterScope !== "user" && filterScope !== "project") {
              return { status: "completed", localText: "Usage: /memory list [user|project]" };
            }
            const lines: string[] = [];
            if (!filterScope || filterScope === "user") {
              const userTopics = await memorySvc.store.listTopics(userScope);
              lines.push(`User topics (${userTopics.length}):`);
              if (!userTopics.length) lines.push("  (none)");
              for (const topic of userTopics) {
                lines.push(`  - [${topic.type}] ${topic.slug} (${topic.updatedAt}) — ${topic.description}`);
              }
            }
            if (!filterScope || filterScope === "project") {
              const projectTopics = await memorySvc.store.listTopics(projectScope);
              if (lines.length) lines.push("");
              lines.push(`Project topics (${projectTopics.length}):`);
              if (!projectTopics.length) lines.push("  (none)");
              for (const topic of projectTopics) {
                lines.push(`  - [${topic.type}] ${topic.slug} (${topic.updatedAt}) — ${topic.description}`);
              }
            }
            return { status: "completed", localText: lines.join("\n") };
          }

          if (sub) {
            return {
              status: "completed",
              localText: "Usage: /memory [list [user|project] | dream]",
            };
          }

          const userTopics = await memorySvc.store.listTopics(userScope);
          const projectTopics = await memorySvc.store.listTopics(projectScope);
          return {
            status: "completed",
            localText: [
              `Memory: ${memSettings.enabled ? "enabled" : "disabled"}`,
              `Directory: ${memSettings.memoryDir}`,
              `Topics: ${userTopics.length} user, ${projectTopics.length} project`,
              "Tip: use /remember <note>, /memory list, or /memory dream.",
            ].join("\n"),
          };
        }
        let loopPromptOverride: string | undefined;
        if (!hasAttachments && command.kind === "command" && command.name === "loop") {
          if (!loopBridge) {
            return {
              status: "completed",
              localText: "Session loops are disabled in this runtime (check ALPHACODE_DISABLE_LOOP / CLAUDE_CODE_DISABLE_CRON).",
            };
          }
          const rawArgs = command.arguments.trim();
          const [subRaw = ""] = rawArgs.split(/\s+/);
          const sub = subRaw.toLowerCase();
          const rest = rawArgs.slice(subRaw.length).trim();

          if (sub === "list" || sub === "status") {
            const loops = loopBridge.listLoops();
            if (!loops.length) {
              return { status: "completed", localText: "No active session loops or wakeups." };
            }
            const lines = [`Session loops (${loops.length}):`];
            for (const item of loops) {
              const cadence = item.kind === "wakeup" ? `wakeup (${item.delaySeconds}s)` : (item.expression ?? "cron");
              const nextIso = new Date(item.nextFireAt).toISOString();
              lines.push(`- #${item.id} [${item.status}] ${cadence} · runs=${item.runCount}${item.maxRuns ? `/${item.maxRuns}` : ""} · next=${nextIso} — ${item.reason ?? item.prompt.slice(0, 80)}`);
            }
            return { status: "completed", localText: lines.join("\n") };
          }
          if (sub === "stop" || sub === "cancel") {
            if (!rest || rest.toLowerCase() === "all") {
              const removed = loopBridge.cancelAllLoops();
              return { status: "completed", localText: removed > 0 ? `Cancelled ${removed} session loop(s).` : "No active session loops to cancel." };
            }
            const removed = loopBridge.cancelLoop(rest);
            return { status: "completed", localText: removed ? `Cancelled session loop #${rest}.` : `No session loop found with id "${rest}".` };
          }
          if (sub === "pause") {
            if (!rest) return { status: "completed", localText: "Usage: /loop pause <id>" };
            const paused = loopBridge.pauseLoop(rest);
            return { status: "completed", localText: paused ? `Paused session loop #${rest}.` : `No session loop found with id "${rest}".` };
          }
          if (sub === "resume") {
            if (!rest) return { status: "completed", localText: "Usage: /loop resume <id>" };
            const resumed = loopBridge.resumeLoop(rest);
            return { status: "completed", localText: resumed ? `Resumed session loop #${rest}.` : `No session loop found with id "${rest}".` };
          }

          const skillDoc = await loadBuiltinSkillDoc("loop");
          const loopFile = !rawArgs
            ? await loadLoopFile({ cwd, configDir, projectTrusted: loadedPermissions.projectTrusted })
            : undefined;
          const parts = [
            skillDoc ? `[Built-in Skill: loop]\n${skillDoc.body}` : "",
            loopFile
              ? `[Loaded loop.md (${loopFile.scope}: ${loopFile.path})${loopFile.truncated ? " — truncated at 25,000 bytes" : ""}]\n${loopFile.content}`
              : "",
            rawArgs ? `User /loop request: ${rawArgs}` : "User invoked bare /loop.",
          ].filter(Boolean);
          loopPromptOverride = parts.join("\n\n");
        }
        const preparedText = loopPromptOverride !== undefined
          ? loopPromptOverride
          : input.trim() ? await prepareSkillInput(input, loadedSkills.skills, preparation.signal) : "";
        if (!preparedText.trim() && !hasAttachments) throw settingsError("SESSION_INPUT_INVALID");
        if (cancelled || closing) return { status: "cancelled" };
        // A finished task plan belongs to the previous turn; clear it when the
        // next model turn begins so it does not attach beneath the new turn.
        if (sessionPlan && !hasOpenPlanSteps(sessionPlan)) {
          sessionPlan = undefined;
          planDirty = true;
          for (const listener of subscriptions.keys()) listener({ type: "plan.updated", plan: undefined });
        }
        const orderedAttachments = hasAttachments && attachments ? orderAttachmentsByInlineRefs(attachments, preparedText) : attachments;
        const promptInput = hasAttachments && orderedAttachments ? encodeAttachmentInput(preparedText, orderedAttachments) : preparedText;
        const cleanedTitleText = stripInlineAttachmentRefsForTitle(input);
        const titleSeed = cleanedTitleText || (orderedAttachments?.length ? `Uploaded files: ${orderedAttachments.map(item => item.name).join(", ")}` : "");
        const { agent: activeAgent, session: activeSession } = await initialize(titleSeed);
        const snapshot = await activeSession.getSnapshot();
        if (cancelled || closing) return { status: "cancelled" };
        if (!sameSettings(readSessionSettings(snapshot.data), settings)) throw settingsError("SESSION_CONFLICT");
        if (config.maxBudgetUsd !== undefined && (sessionUsage.costUsd ?? 0) >= config.maxBudgetUsd) {
          return { status: "limited", error: "BUDGET_EXCEEDED" };
        }
        activeBudgetExceeded = undefined;
        activeTurnIndex = snapshot.data.turns.length;
        const result = await activeAgent.prompt(promptInput, { requestId: requestId ?? randomUUID(), signal: preparation.signal });
        let completion: ChatMessage["completion"];
        if (activeSession.state.persistence?.status === "saved") {
          try {
            const saved = await activeSession.getSnapshot();
            sessionUsage = enrichSessionUsageWithCost(sumSessionUsage(saved.data.turns), settings.modelId, customPricing);
            for (const listener of subscriptions.keys()) listener({ type: "session.usage", usage: sessionUsage });
            await contextEvents?.persist(saved.data.turns.flatMap(turn => [...turn.messages]));
            const turn = saved.data.turns.findLast(turn => turn.run.runId === result.runId);
            if (turn?.durationMs !== undefined) completion = {
              durationMs: turn.durationMs, completedAt: Date.parse(turn.committedAt), status: turn.run.status,
            };
            // Store only aggregate counts and active plan so reopen/restart retains indicators.
            // Optional display metadata must never affect a successful turn.
            if (!saved.data.pending && (contextUsage.tokens || planDirty)) {
              const nextMetadata: Record<string, unknown> = { ...saved.data.metadata };
              if (contextUsage.tokens) nextMetadata.alphacodeContext = JSON.parse(JSON.stringify(contextUsage));
              const serializedPlan = serializeSessionPlan(sessionPlan);
              if (serializedPlan) nextMetadata.alphacodePlan = serializedPlan;
              else if (planDirty) delete nextMetadata.alphacodePlan;
              await activeManager.updateSession(activeSession.id, {
                metadata: nextMetadata as typeof saved.data.metadata,
              }, { expectedRevision: saved.revision });
              planDirty = false;
            }
            if (options.memory?.service && memoryHandle && memoryWriteMode === "direct" && memoryPrimaryScope && activeModel && result.status === "completed") {
              const allMessages = saved.data.turns.flatMap(t => [...t.messages]);
              options.memory.service.scheduleExtract({
                scope: memoryPrimaryScope,
                sessionKey: `${namespace}:${activeSession.id}`,
                sessionRevision: saved.revision,
                messages: allMessages,
                alreadyWroteInRun: memoryHandle.wroteInLastRun(),
                model: activeModel,
                connection: {
                  baseURL: config.baseURL,
                  apiKeyEnv: config.apiKeyEnv,
                  noAuth: config.noAuth,
                  providerOptions: options.provider,
                },
              });
            }
          } catch { /* Optional display timing must not change a completed run's outcome. */ }
        }
        if (activeBudgetExceeded) {
          return { status: "limited", error: "BUDGET_EXCEEDED", completion };
        }
        const lastAssistant = activeAgent.state.messages.findLast(message => message.role === "assistant");
        const notice = describeRunNotice(result, {
          ...getDiagnosticContext(),
          ...(lastAssistant?.role === "assistant" ? { lastAssistant } : {}),
        });
        return { status: result.status, completion,
          ...(notice ? { notice } : {}),
          ...(result.status === "failed" ? { error: result.error.code,
            ...(result.error.details?.length ? { errorDetail: result.error.details.join("; ").slice(0, 200) } : {}) } : {}) };
      } catch (error) {
        if (activeBudgetExceeded) return { status: "limited", error: "BUDGET_EXCEEDED" };
        if (cancelled || closing) return { status: "cancelled" };
        throw error;
      } finally { activeBudgetExceeded = undefined; running = false; preparation = undefined; await persistTitle(); finishRun(); }
    },
    cancel() { cancelled = true; preparation?.abort(); agent?.abort(); },
    close() {
      cancelled = true;
      preparation?.abort();
      agent?.abort();
      titleAbort?.abort();
      if (!closing) closing = (async () => {
        await draining;
        await titleWork;
        await changing?.catch(() => { /* A failed settings change retains the previous mode. */ });
        try {
          await agent?.close();
        } catch (error) {
          // The Session plugin unbinds even if its final save failed. Retry the
          // captured commit only; never rerun the model or tools on shutdown.
          if (session?.state.persistence?.status !== "pending") throw error;
          const saved = await session.flush();
          if (saved.status === "pending") throw Object.assign(new Error(), { code: saved.code });
        }
        await persistTitle();
        if (session && session.state.persistence?.status === 'saved') {
          try { await contextEvents?.persist((await session.getSnapshot()).data.turns.flatMap(turn => [...turn.messages])); }
          catch { /* Derived checkpoints never prevent closing a saved session. */ }
        }
        for (const unsubscribe of subscriptions.values()) unsubscribe?.();
        subscriptions.clear();
        detachTrace?.();
        await session?.close();
        await mcpSession?.close().catch(() => undefined);
        mcpSession = undefined;
        await activeManager.close();
        await activeStore.close();
        await pluginHost?.dispose().catch(() => undefined);
        checkpointStore?.close();
      })().catch(error => {
        closing = undefined;
        throw error;
      });
      return closing;
    },
  };
}

// Preserve the existing local:<sha256> namespace so saved Windows sessions remain visible.
export function sessionNamespace(cwd: string, platform = process.platform): string {
  return `local:${createHash("sha256").update(platform === "win32" ? cwd.toLowerCase() : cwd).digest("hex")}`;
}
