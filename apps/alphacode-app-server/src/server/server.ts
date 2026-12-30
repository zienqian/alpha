import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { basename, join, resolve, sep } from "node:path";
import type { Chat, ApprovalRequest, ChatMessageTrigger, InteractionMode, PendingSessionSettings, PermissionMode, PermissionModeSource, ReasoningEffort } from "../chat/contracts";
import { protocolVersion, type SessionView, type RequestReceipt } from "./protocol";
import { createApplication } from "../application";
import type { AppConfig } from "../config";
import { modelContext } from "../runtime/context-usage";
import { isInteractionMode, isPermissionMode, isReasoningEffort } from "../runtime/session-settings";
import { isValidPermissionRule } from "../runtime/permission-rules";
import { checkpointDatabasePath, createSqliteFileCheckpointStore, isRewindMode } from "../runtime/file-checkpoints";
import { extractPlanFromTurns, serializeSessionPlan } from "../runtime/session-plan";
import { exportSessionTranscript, type SessionExportFormat } from "../runtime/session-export";
import {
  createSessionWorktree,
  inspectSessionWorktree,
  mergeSessionWorktree,
  parseSessionWorktree,
  recoverSessionWorktree,
  removeSessionWorktree,
  serializeSessionWorktree,
  type SessionWorktree,
} from "../runtime/session-worktree";
import { decodeUserInput } from "../input";
import { createSessionSearchIndex, searchSessions } from "./search-index";
import { createRegistry, digest, readJson, writeJson } from "./storage";
import { createSnapshotStreams } from "./snapshot-streams";
import { createSessionCreationStore, type CreationReceipt } from "./session-creation";
import { diagnoseSessionCreation } from "./session-creation-recovery";
import { createSecurity, fail, jsonBody, requiredString, secret } from "./security";
import { createSkillRoutes } from "./skills";
import { createPluginRoutes } from "./plugins";
import { McpOAuthFlowManager } from "../runtime/mcp-auth";
import { createProjectRoutes, ensureDefaultProject } from "./projects";
import { createFilesystemRoutes } from "./filesystem";
import { sessionFile } from "./files";
import { applyWorkspaceGitFileAction, readWorkspaceGitSnapshot } from "./git";
import { searchWorkspaceFiles } from "./workspace-files";
import { artifactDocument, artifactForPath, documentWrites } from './artifacts';
import { documentResponse } from "./document-response";
import { createEphemeralHtmlPreviewStore, HTML_PREVIEW_EMBED_CSP, HTML_PREVIEW_MAX_BYTES, buildHtmlPreviewDocument } from "./html-preview";
import {
  createUploadStore,
  maxRequestUploadBytes,
  parseAttachmentIds,
  parseUploadRequest,
  sessionUploadScope,
  sessionUploadUrl,
  toChatAttachment,
  type StoredUpload,
} from "../uploads";
import { createTraceService, createMemoryTraceStore, type TraceService } from "@alpha/trace";
import { createSqliteTraceStore } from "@alpha/trace/sqlite";
import { createSqliteContextStore } from "@alpha/context/sqlite";
import { createSqliteArtifactStore } from "@alpha/artifact/sqlite";
import { createRuntimeTrace } from "../runtime/trace-bridge";
import { createTraceRoutes } from "./traces";
import { createUsageRoutes } from "./usage";
import { createUsageService } from "../usage/service";
import { createMemoryRoutes } from "./memory";
import { createGovernanceRoutes } from "./governance";
import { createProviderRoutes } from "./providers";
import { BrowserStreamManager, parseBrowserAction, parseBrowserInput } from "./browser-stream";
import { createPersonalRoutes } from "./personal";
import { createDesktopRoutes } from "./desktop";
import { createPersonalService } from "../personal/router";
import { createVoiceRoutes } from "./voice";
import { createVoiceService, type VoiceService } from "../voice/service";
import { createTeamRoutes } from "./teams";
import { createTeamsService } from "../teams/coordinator";
import { createChannelRoutes } from "./channels";
import { createChannelsService } from "../channels/service";
import type { GhBridge } from "../teams/gh-bridge";
import type { CreateProviderOptions } from "@alpha/provider";
import { getProviderApiKey } from "../auth-store";
import { defaultPermissionsSettings, defaultSkillsSettings, globalConfigDirectory, parseGlobalConfig, type GlobalDefaults, type PermissionsSettings } from "../global-config";
import { createMemoryService } from "../memory/service";
import { displayText } from "../runtime/tool-records";
import { loadLoopFile } from "../runtime/loop-file";
import { isProjectTrusted } from "../runtime/skills";
import { createSessionWakeupManager } from "./session-wakeup";
import type { ServerHandoff, SessionHandoff, UpdateStatus } from "./handoff";

interface Entry {
  chat: Chat;
  projectId: string;
  createdAt: string;
  updatedAt: string;
  requestId?: string;
  admission?: Promise<void>;
  queue: QueuedRequest[];
  draining?: Promise<void>;
  activeRun?: Promise<void>;
  approval?: ApprovalRequest;
  approvalId?: string;
  pendingSettings?: PendingSessionSettings;
  pendingPermissionModeSource?: PermissionModeSource;
  applyingPendingSettings?: Promise<void>;
  unsubscribe: () => void;
}

interface Journal extends RequestReceipt { hash: string; instanceId: string }
interface QueuedRequest {
  input: string;
  attachments?: readonly StoredUpload[];
  journal: Journal;
  file: string;
  steering?: boolean;
  priority?: "normal" | "low";
  trigger?: ChatMessageTrigger;
  loopId?: string;
}

export interface ServerOptions {
  databasePath: string;
  directory: string;
  token?: string;
  instanceId?: string;
  idleMs?: number;
  port?: number;
  paused?: boolean;
  revision?: string;
  updateStatus?: () => UpdateStatus;
  onUpdateRequest?: () => void;
  restore?: ServerHandoff;
  assetDirectory?: string;
  createChat?: (config: AppConfig, credential?: string, restore?: SessionHandoff) => Promise<Chat>;
  enableWeb?: () => Promise<string>;
  onIdle?: () => void;
  /** Injectable for hosts/tests; otherwise this daemon owns an independent SQLite Worker. */
  traces?: TraceService;
  /** Optional global config directory override for offline testing. */
  configDirectory?: string;
  /** Optional provider factory override for Personal Agent offline testing. */
  personalProvider?: (config: AppConfig, credential?: string) => CreateProviderOptions | undefined;
  /** Optional fetch override for Personal Agent Connectors offline testing. */
  personalConnectorFetch?: typeof fetch;
  /** Optional gh CLI bridge override for Agent Teams offline testing. */
  teamsGhBridge?: GhBridge;
  /** Optional Voice service override for offline testing. */
  voiceService?: VoiceService;
  browserStreams?: BrowserStreamManager;
}

export async function startServer(options: ServerOptions) {
  const token = options.token ?? secret();
  const instanceId = options.instanceId ?? randomUUID();
  const registry = await createRegistry(options.databasePath, options.directory);
  const searchIndex = createSessionSearchIndex(registry.store);
  const traces = options.traces ?? createTraceService({ store: await createSqliteTraceStore({ filename: join(options.directory, 'traces.db') }).catch(() => createMemoryTraceStore()) });
  const trace = createRuntimeTrace(traces);
  const usageService = createUsageService({
    usageDatabasePath: join(options.directory, "usage.db"),
    databasePath: options.databasePath,
    tracesPath: join(options.directory, "traces.db"),
    configDirectory: options.configDirectory,
    configs: registry.configs,
  });
  const usageRoutes = createUsageRoutes(usageService);
  const ephemeralHtmlPreviews = createEphemeralHtmlPreviewStore();
  const receipts = join(options.directory, "requests");
  await mkdir(receipts, { recursive: true, mode: 0o700 });
  const creations = createSessionCreationStore(join(options.directory, "session-creations.db"));
  const creatingRequests = new Map<string, { hash: string; work: Promise<Entry> }>();
  const entries = new Map<string, Entry>();
  const opening = new Map<string, Promise<Entry>>();
  const managing = new Set<string>();
  const rewinding = new Set<string>();
  const removingProjects = new Set<string>();
  const creatingProjects = new Map<string, number>();
  const running = new Set<Promise<void>>();
  let sequence = 0;
  let operations = 0;
  let lastActivity = Date.now();
  let closed = false;
  let stopping: Promise<void> | undefined;
  let webDirectory: Promise<string> | undefined;
  let updating = options.paused ?? false;
  const streams = createSnapshotStreams({
    eventId: () => `${instanceId}:${sequence}`,
    onDisconnect: () => { lastActivity = Date.now(); },
  });
  const stream = streams.stream;
  const changed = (scope?: string) => { sequence++; lastActivity = Date.now(); streams.changed(scope); };
  const skillRoutes = createSkillRoutes(registry.configs, {
    onChanged: changed,
    onSkillsSettingsChanged: registry.updateSkills,
  });
  const mcpOAuthFlows = new McpOAuthFlowManager();
  const pluginRoutes = createPluginRoutes({
    configs: registry.configs,
    configDirectory: options.configDirectory,
    onChanged: changed,
    oauthFlows: mcpOAuthFlows,
    origin: () => origin,
  });
  const projectRoutes = createProjectRoutes(registry, options.databasePath, changed, options.configDirectory);
  const filesystemRoutes = createFilesystemRoutes();
  const security = createSecurity(token, () => origin);
  const memoryService = createMemoryService({
    instanceId,
    databasePath: options.databasePath,
    configDirectory: options.configDirectory,
    usage: usageService,
  });
  const uploads = createUploadStore(join(options.directory, "uploads"));
  const browserStreams = options.browserStreams ?? new BrowserStreamManager();
  const ownsBrowserStreams = !options.browserStreams;
  const detachTrace = traces.subscribe(() => changed("traces"));
  const memoryRoutes = createMemoryRoutes({
    service: memoryService,
    onChanged: changed,
  });
  const governanceRoutes = createGovernanceRoutes({
    configs: registry.configs,
    configDirectory: options.configDirectory,
    onChanged: changed,
    oauthFlows: mcpOAuthFlows,
    origin: () => origin,
    onPermissionsChanged: async permissions => {
      await registry.updatePermissions(permissions);
      applyGlobalPermissionRulesToLiveSessions(permissions);
    },
  });
  const personalService = createPersonalService({
    instanceId,
    databasePath: options.databasePath,
    directory: options.directory,
    configDirectory: options.configDirectory,
    registry,
    memoryService,
    uploads,
    browser: browserStreams,
    trace,
    usage: usageService,
    providerOverride: options.personalProvider,
    connectorFetch: options.personalConnectorFetch,
    onChanged: () => changed("personal"),
    onTaskChanged: taskId => changed(`personal-task:${taskId}`),
  });
  const resolveScheduleProject = (query: string): string | undefined => {
    if (registry.configs.has(query)) return query;
    const lower = query.trim().toLowerCase();
    for (const [id, cfg] of registry.configs.entries()) {
      const name = (cfg.projectName || basename(cfg.workspaceRoot)).toLowerCase();
      if (name === lower || cfg.workspaceRoot.toLowerCase() === lower) return id;
    }
    return undefined;
  };
  const sessionWakeups = createSessionWakeupManager({
    onDeliverWakeup(sessionId, wakeup) {
      const entry = entries.get(sessionId);
      if (!entry || !canAccept(entry)) return false;
      if (wakeup.loopId && entry.queue.some(item => item.loopId === wakeup.loopId)) {
        return false;
      }
      const requestId = `wakeup_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
      const journal: Journal = {
        requestId,
        hash: digest(wakeup.input),
        status: "accepted",
        instanceId,
      };
      entry.queue.push({
        input: wakeup.input,
        journal,
        file: "",
        priority: "low",
        trigger: wakeup.trigger,
        ...(wakeup.loopId ? { loopId: wakeup.loopId } : {}),
      });
      drain(entry);
      changed(`session:${sessionId}`);
      return true;
    },
    onChanged(sessionId) {
      changed(`session:${sessionId}`);
      changed();
    },
    async resolveLoopFile(sessionId) {
      const entry = entries.get(sessionId);
      if (!entry) return undefined;
      const cfg = registry.configs.get(entry.projectId);
      const trusted = cfg
        ? await isProjectTrusted(cfg.skills ?? defaultSkillsSettings, cfg.projectRoot ?? entry.chat.workspaceRoot)
        : false;
      const loaded = await loadLoopFile({
        cwd: entry.chat.workspaceRoot,
        configDir: options.configDirectory ?? globalConfigDirectory(),
        projectTrusted: trusted,
      });
      return loaded?.content;
    },
    isBackgroundEventPending(sessionId, taskId, seq) {
      return entries.get(sessionId)?.chat.isBackgroundEventPending?.(taskId, seq) ?? true;
    },
    markBackgroundTaskNotified(sessionId, taskId, seq) {
      return entries.get(sessionId)?.chat.markBackgroundTaskNotified?.(taskId, seq) ?? false;
    },
  });
  const factory = options.createChat ?? ((config, credential, restore) => createApplication(config, {
    restore, trace: config.traceEnabled === false ? undefined : trace,
    usage: usageService,
    memory: { service: memoryService },
    uploads,
    browser: browserStreams,
    wakeup: { manager: sessionWakeups },
    schedules: {
      scheduler: personalService.scheduler,
      projectId: config.sessionNamespace ?? resolveScheduleProject(config.projectRoot ?? config.workspaceRoot),
      listProjects: () => personalService.listProjects(),
      resolveProject: resolveScheduleProject,
    },
    provider: { getEnv: name => name === config.apiKeyEnv && credential !== undefined ? credential : process.env[name] },
  }));
  const openTeamRoomClosers = new Set<() => void>();
  const teamsService = createTeamsService({
    instanceId,
    databasePath: options.databasePath,
    directory: options.directory,
    configDirectory: options.configDirectory,
    registry,
    memoryService,
    trace,
    usage: usageService,
    providerOverride: options.personalProvider,
    ghBridge: options.teamsGhBridge,
    onChanged: scope => {
      if (scope?.activityOnly) {
        lastActivity = Date.now();
        return;
      }
      if (scope?.roomId) {
        if (scope.stateChanged !== false) changed("teams:state");
        return;
      }
      changed("teams:state");
    },
  });
  const teamRoutes = createTeamRoutes({
    service: teamsService,
    onActivity: () => { lastActivity = Date.now(); },
    registerRoomStream: close => {
      openTeamRoomClosers.add(close);
      lastActivity = Date.now();
      return () => {
        openTeamRoomClosers.delete(close);
        lastActivity = Date.now();
      };
    },
    stream: (read, signal, scope) => stream(read, signal, undefined, scope ?? "teams:state"),
  });
  const channelsService = createChannelsService({
    instanceId,
    databasePath: options.databasePath,
    directory: options.directory,
    configDirectory: options.configDirectory,
    registry,
    memoryService,
    trace,
    usage: usageService,
    providerOverride: options.personalProvider,
    ghBridge: options.teamsGhBridge,
    onChanged: () => changed("channels:state"),
  });
  const channelRoutes = createChannelRoutes({
    service: channelsService,
    stream: (read, signal, scope) => stream(read, signal, undefined, scope ?? "channels:state"),
  });
  const effectiveConfigDir = options.configDirectory ?? globalConfigDirectory();
  const globalConfigPath = join(effectiveConfigDir, "config.yaml");
  let lastGlobalConfigRaw: string | null | undefined = undefined;
  let lastGlobalDefaults: GlobalDefaults | undefined = undefined;
  let syncingGlobalConfig: Promise<boolean> | undefined;

  async function readGlobalConfigRaw(): Promise<string | null> {
    try {
      return await readFile(globalConfigPath, "utf8");
    } catch {
      return null;
    }
  }

  async function recordGlobalConfigSnapshot(): Promise<void> {
    const raw = await readGlobalConfigRaw();
    lastGlobalConfigRaw = raw;
    if (raw !== null) {
      try {
        lastGlobalDefaults = parseGlobalConfig(raw, globalConfigPath);
      } catch {
        // Ignore invalid YAML snapshots.
      }
    } else {
      lastGlobalDefaults = undefined;
    }
  }

  function applyGlobalPermissionRulesToLiveSessions(permissions: PermissionsSettings): void {
    for (const entry of entries.values()) {
      if (stopping || removingProjects.has(entry.projectId) || entry.chat.state.closing) continue;
      entry.chat.setUserPermissionRules?.(permissions);
    }
  }

  async function applyGlobalPermissionModeToLiveSessions(mode: PermissionMode): Promise<void> {
    const tasks: Promise<unknown>[] = [];
    for (const entry of entries.values()) {
      const id = entry.chat.sessionId;
      if (stopping || removingProjects.has(entry.projectId) || managing.has(id) || entry.chat.state.closing) {
        continue;
      }
      // Preserve explicit per-session local overrides (active or staged).
      if (entry.pendingPermissionModeSource === "local") {
        continue;
      }
      if (entry.chat.state.permissionModeSource === "local" && entry.pendingPermissionModeSource !== "global") {
        continue;
      }
      if (entry.chat.state.permissionMode === mode && entry.chat.state.permissionModeSource !== "local") {
        if (entry.pendingSettings?.permissionMode !== undefined) {
          stagePendingSettings(entry, { permissionMode: mode }, "global");
        }
        continue;
      }
      if (canMutateSettingsNow(entry) && !entry.chat.state.approval) {
        if (entry.pendingSettings?.permissionMode !== undefined) {
          stagePendingSettings(
            entry,
            { permissionMode: entry.chat.state.permissionMode },
            entry.chat.state.permissionModeSource ?? "global",
          );
        }
        tasks.push(
          entry.chat.setPermissionMode(mode, { source: "global" }).then(ok => {
            if (!ok && (canStageSettings(entry) || entry.chat.state.settingsSaving)) {
              stagePendingSettings(entry, { permissionMode: mode }, "global");
            }
          }).catch(() => undefined),
        );
        continue;
      }
      if (canStageSettings(entry) || entry.chat.state.settingsSaving) {
        stagePendingSettings(entry, { permissionMode: mode }, "global");
      }
    }
    if (tasks.length > 0) {
      await Promise.allSettled(tasks);
    }
  }

  async function syncGlobalConfig(opts?: { readonly force?: boolean; readonly notify?: boolean }): Promise<boolean> {
    const run = async (): Promise<boolean> => {
      const raw = await readGlobalConfigRaw();
      if (!opts?.force && raw === lastGlobalConfigRaw) return false;
      const previousDefaults = lastGlobalDefaults;
      lastGlobalConfigRaw = raw;
      if (raw === null) {
        lastGlobalDefaults = undefined;
        return false;
      }
      let defaults: GlobalDefaults;
      try {
        defaults = parseGlobalConfig(raw, globalConfigPath);
      } catch {
        // External writer may still be flushing or file may be temporarily invalid; keep existing configs intact.
        return false;
      }
      lastGlobalDefaults = defaults;
      const isExternalUpdate = previousDefaults !== undefined && !opts?.force;
      const permissionChanged = isExternalUpdate
        && defaults.permissionMode !== undefined
        && defaults.permissionMode !== previousDefaults.permissionMode;
      const permissionsRulesChanged = isExternalUpdate
        && JSON.stringify(defaults.permissions ?? defaultPermissionsSettings)
          !== JSON.stringify(previousDefaults.permissions ?? defaultPermissionsSettings);
      const reasoningRemoved = isExternalUpdate
        && previousDefaults.reasoningEffort !== undefined
        && defaults.reasoningEffort === undefined;
      const updated = await registry.syncGlobalDefaults(defaults, {
        configDirectory: effectiveConfigDir,
        syncPermissionMode: defaults.permissionMode !== undefined && (Boolean(opts?.force) || permissionChanged),
        syncPermissions: Boolean(opts?.force) || permissionsRulesChanged,
        clearRemovedReasoningEffort: reasoningRemoved,
      });
      if (permissionChanged && defaults.permissionMode !== undefined) {
        await applyGlobalPermissionModeToLiveSessions(defaults.permissionMode);
      }
      if (permissionsRulesChanged) {
        applyGlobalPermissionRulesToLiveSessions(defaults.permissions ?? defaultPermissionsSettings);
      }
      if (updated || permissionChanged || permissionsRulesChanged) {
        personalService.invalidateModel();
        if (opts?.notify !== false) changed();
      }
      return updated || permissionChanged || permissionsRulesChanged;
    };
    const next = (syncingGlobalConfig ?? Promise.resolve(false)).then(run, run);
    syncingGlobalConfig = next;
    return next;
  }

  // Reconcile persisted projects.json with external config.yaml edits (e.g. Magpie or CLI) on startup.
  await syncGlobalConfig({ force: true, notify: false });

  const providerRoutes = createProviderRoutes({
    configDirectory: options.configDirectory,
    onChanged: changed,
    onDefaultModelChanged: async (...args) => {
      await registry.updateDefaultModel(...args);
      await syncGlobalConfig({ force: true, notify: false });
      personalService.invalidateModel();
    },
    onDefaultsChanged: async patch => {
      await registry.updateGlobalDefaults(patch);
      if (patch.permissionMode !== undefined) {
        await applyGlobalPermissionModeToLiveSessions(patch.permissionMode);
      }
      if (patch.modelId !== undefined || patch.providerId !== undefined) {
        await syncGlobalConfig({ force: true, notify: false });
      } else {
        await recordGlobalConfigSnapshot();
      }
      if (patch.modelId !== undefined || patch.providerId !== undefined || patch.reasoningEffort !== undefined) {
        personalService.invalidateModel();
      }
    },
    onProviderDeleted: async (...args) => {
      await registry.clearDeletedProvider(...args);
      await recordGlobalConfigSnapshot();
      personalService.invalidateModel();
    },
  });
  const personalRoutes = createPersonalRoutes({
    service: personalService,
    stream: (read, signal, scope) => stream(read, signal, undefined, scope ?? "personal"),
  });
  const desktopRoutes = createDesktopRoutes({
    desktop: personalService.desktop,
  });
  const ownsVoiceService = !options.voiceService;
  const voiceService = options.voiceService ?? createVoiceService({
    configDirectory: options.configDirectory ?? globalConfigDirectory(),
    onChanged: () => changed("voice"),
  });
  const voiceRoutes = createVoiceRoutes({
    service: voiceService,
    personal: personalService,
    desktop: personalService.desktop,
    stream: (read, signal) => stream(read, signal, undefined, "voice"),
  });
  const traceRoutes = createTraceRoutes({ service: traces,
    async session(id) {
      const entry = entries.get(id), saved = entry ? undefined : await registry.find(id);
      const projectId = entry?.projectId ?? saved?.projectId;
      if (!projectId) return;
      const config = registry.configs.get(projectId); if (!config) return;
      const scope = { namespace: projectId, sessionId: id };
      return { scope, workspace: config.workspaceRoot, async messages(snapshot) {
        const live = trace.messages(scope);
        const archive = await registry.store.read({ namespace: projectId, id });
        const turn = archive?.data.turns.find(turn => turn.run.runId === snapshot.summary.runId);
        // A finalized turn is immutable. While running/unsaved, use the owning runtime.
        return turn?.messages ?? live ?? [];
      } };
    },
    stream(request) { return stream(() => ({ instanceId, revision: sequence, health: traces.health }), request.signal, undefined, "traces"); },
  });

  interface SessionRuntimeOverrides {
    readonly maxModelCalls?: number;
    readonly maxBudgetUsd?: number;
    readonly worktree?: SessionWorktree;
    readonly modelId?: string;
    readonly providerId?: string;
    readonly permissionMode?: PermissionMode;
    readonly interactionMode?: InteractionMode;
    readonly reasoningEffort?: ReasoningEffort;
    readonly title?: string;
    readonly skipGlobalSync?: boolean;
  }

  function resolveEffectiveModel(
    config: AppConfig,
    override?: Pick<SessionRuntimeOverrides, "modelId" | "providerId">,
  ): { readonly modelId: string; readonly providerId?: string } {
    if (override?.modelId) {
      return {
        modelId: override.modelId,
        ...(override.providerId !== undefined
          ? (override.providerId ? { providerId: override.providerId } : {})
          : (config.providerId ? { providerId: config.providerId } : {})),
      };
    }
    const existingModel = config.modelId.trim();
    if (existingModel) {
      return {
        modelId: existingModel,
        ...(config.providerId ? { providerId: config.providerId } : {}),
      };
    }
    const envModel = process.env.ADK_MODEL?.trim() ?? "";
    return {
      modelId: envModel,
      ...(config.providerId ? { providerId: config.providerId } : {}),
    };
  }

  async function createEntry(
    projectId: string,
    sessionId?: string,
    restore?: SessionHandoff,
    runtimeOverrides?: SessionRuntimeOverrides,
  ): Promise<Entry> {
    if (removingProjects.has(projectId)) return fail(409, "PROJECT_BUSY");
    creatingProjects.set(projectId, (creatingProjects.get(projectId) ?? 0) + 1);
    try { return await initializeEntry(projectId, sessionId, restore, runtimeOverrides); }
    finally {
      const remaining = (creatingProjects.get(projectId) ?? 1) - 1;
      if (remaining) creatingProjects.set(projectId, remaining);
      else creatingProjects.delete(projectId);
    }
  }

  async function initializeEntry(
    projectId: string,
    sessionId?: string,
    restore?: SessionHandoff,
    runtimeOverrides?: SessionRuntimeOverrides,
  ): Promise<Entry> {
    if (!sessionId && !runtimeOverrides?.skipGlobalSync) await syncGlobalConfig();
    const config = registry.configs.get(projectId);
    if (!config) return fail(404, "PROJECT_NOT_FOUND");
    const saved = sessionId ? await registry.store.read({ namespace: projectId, id: sessionId }) : undefined;
    const resolvedModel = resolveEffectiveModel(config, runtimeOverrides);
    if (!saved && !resolvedModel.modelId) return fail(409, "MODEL_REQUIRED");
    const savedWorktree = runtimeOverrides?.worktree
      ?? (sessionId ? registry.getWorktree(sessionId) : undefined)
      ?? parseSessionWorktree(saved?.data.metadata.alphacodeWorktree);
    if (sessionId && savedWorktree && !registry.getWorktree(sessionId)) {
      await registry.setWorktree(sessionId, savedWorktree);
    }
    const useWorktreeCwd = Boolean(savedWorktree && !savedWorktree.cleanedUpAt && existsSync(savedWorktree.path));
    const effectiveWorkspaceRoot = useWorktreeCwd && savedWorktree ? savedWorktree.path : config.workspaceRoot;
    const chat = await factory({ ...config, sessionId,
      modelId: resolvedModel.modelId,
      providerId: resolvedModel.providerId,
      workspaceRoot: effectiveWorkspaceRoot,
      ...(savedWorktree ? { projectRoot: config.workspaceRoot, sessionNamespace: projectId, worktree: savedWorktree } : {}),
      ...(options.configDirectory && !config.configDirectory ? { configDirectory: options.configDirectory } : {}),
      ...(runtimeOverrides?.maxModelCalls !== undefined ? { maxModelCalls: runtimeOverrides.maxModelCalls } : {}),
      ...(runtimeOverrides?.maxBudgetUsd !== undefined ? { maxBudgetUsd: runtimeOverrides.maxBudgetUsd } : {}),
      ...(runtimeOverrides?.interactionMode !== undefined ? { interactionMode: runtimeOverrides.interactionMode } : {}),
      ...(runtimeOverrides?.reasoningEffort !== undefined ? { reasoningEffort: runtimeOverrides.reasoningEffort } : {}),
      permissionMode: restore?.state.permissionMode ?? runtimeOverrides?.permissionMode ?? config.permissionMode }, registry.credentials.get(projectId), restore);
    if (!saved) {
      if (!restore && runtimeOverrides?.permissionMode !== undefined) {
        await chat.setPermissionMode(runtimeOverrides.permissionMode, { source: "local" }).catch(() => undefined);
      }
      if (runtimeOverrides?.title) {
        await chat.setTitle?.(runtimeOverrides.title);
      }
    }
    // Reading history or restoring a worker is not new conversation activity.
    const nowIso = new Date().toISOString();
    const entry: Entry = { chat, projectId, queue: [],
      createdAt: restore?.createdAt ?? saved?.data.createdAt ?? nowIso,
      updatedAt: restore?.updatedAt ?? saved?.data.updatedAt ?? nowIso, unsubscribe: () => undefined };
    entry.unsubscribe = chat.subscribe(() => {
      if (entry.approval !== chat.state.approval) {
        entry.approval = chat.state.approval;
        entry.approvalId = entry.approval ? randomUUID() : undefined;
      }
      entry.updatedAt = new Date().toISOString();
      changed(`session:${entry.chat.sessionId}`);
      if (entry.pendingSettings && !entry.draining && !entry.admission && !entry.applyingPendingSettings
        && !chat.state.busy && !chat.state.closing && !chat.state.settingsSaving && !chat.state.approval) {
        if (chat.state.canSend) {
          void flushPendingSettings(entry);
        } else {
          entry.pendingSettings = undefined;
          entry.pendingPermissionModeSource = undefined;
          changed(`session:${entry.chat.sessionId}`);
        }
      }
    });
    entries.set(chat.sessionId, entry);
    changed(`session:${entry.chat.sessionId}`);
    return entry;
  }

  async function open(id: string, runtimeOverrides?: { readonly maxModelCalls?: number; readonly maxBudgetUsd?: number }): Promise<Entry> {
    if (managing.has(id)) return fail(409, "SESSION_BUSY");
    const existing = entries.get(id);
    if (existing) return existing;
    const pending = opening.get(id);
    if (pending) return pending;
    const work = (async () => {
      const saved = await registry.find(id);
      if (!saved) return fail(404, "SESSION_NOT_FOUND");
      return createEntry(saved.projectId, id, undefined, runtimeOverrides);
    })();
    opening.set(id, work);
    try { return await work; } finally { opening.delete(id); }
  }

  function snapshot(entry: Entry): SessionView {
    const { chat } = entry;
    const state = chat.state;
    const config = registry.configs.get(entry.projectId);
    const worktree = registry.getWorktree(chat.sessionId) ?? chat.worktree;
    const loops = sessionWakeups.listLoops(chat.sessionId);
    const backgroundTasks = state.backgroundTasks;
    const hasRunningNonDaemon = Boolean(backgroundTasks?.some(t => !t.isDaemon && t.status === "running"));
    const hasRunningDaemon = Boolean(backgroundTasks?.some(t => t.isDaemon && t.status === "running"));
    const awaitingWakeup = hasRunningNonDaemon || sessionWakeups.hasAwaitingWakeup(chat.sessionId);
    return {
      instanceId, sequence, modelId: chat.modelId, skills: chat.skills ?? [],
      session: { id: chat.sessionId, projectId: entry.projectId, workspaceRoot: chat.workspaceRoot,
        defaultContext: config?.modelId.trim() ? modelContext(config.modelId, config.contextWindow) : undefined,
        title: state.sessionTitle, titleStatus: state.titleStatus, status: state.busy ? "running" : state.canSend ? "ready" : "blocked", createdAt: entry.createdAt, updatedAt: entry.updatedAt,
        ...(awaitingWakeup ? { awaitingWakeup: true } : {}),
        ...(hasRunningDaemon ? { hasRunningDaemon: true } : {}),
        ...(worktree ? { worktree } : {}) },
      state: { ...state,
        ...(loops.length > 0 ? { loops } : { loops: undefined }),
        ...(awaitingWakeup ? { awaitingWakeup: true } : { awaitingWakeup: undefined }),
        ...(entry.pendingSettings ? { pendingSettings: { ...entry.pendingSettings } } : {}),
        canQueue: canAccept(entry),
        canSteer: canAccept(entry) && Boolean(chat.canSteer),
        queuedRequests: entry.queue.filter(item => !item.trigger).map(({ journal, input, attachments, steering }) => ({
          requestId: journal.requestId,
          input,
          ...(attachments?.length ? { attachments: attachments.map(item => toChatAttachment(item, sessionUploadUrl(chat.sessionId, item.id))) } : {}),
          ...(steering ? { steering } : {}),
        })),
        messages: state.messages.map(message => !message.tool ? message : { ...message, tool: { ...message.tool,
          startedAt: message.tool.startedAt === undefined ? undefined : performance.timeOrigin + message.tool.startedAt,
          finishedAt: message.tool.finishedAt === undefined ? undefined : performance.timeOrigin + message.tool.finishedAt,
        } }),
        activeRunStartedAt: state.activeRunStartedAt === undefined ? undefined : performance.timeOrigin + state.activeRunStartedAt },
      requestId: entry.requestId, approvalId: entry.approvalId,
    };
  }

  function canAccept(entry: Entry) {
    const state = entry.chat.state;
    return entries.get(entry.chat.sessionId) === entry && !removingProjects.has(entry.projectId)
      && !managing.has(entry.chat.sessionId) && !stopping && !state.closing && !state.settingsSaving && state.phase !== "stopping"
      && (state.canSend || state.busy);
  }

  function canMutateSettingsNow(entry: Entry) {
    const state = entry.chat.state;
    return !entry.admission && !entry.queue.length && !entry.draining && !entry.activeRun && !entry.applyingPendingSettings
      && !state.busy && !state.settingsSaving && !state.closing && state.canSend;
  }

  async function settleIdleDrain(entry: Entry) {
    while (!entry.chat.state.busy && !entry.queue.length && entry.draining) {
      await entry.draining;
    }
  }

  function canStageSettings(entry: Entry) {
    const state = entry.chat.state;
    const activeTurnOrQueue = Boolean(
      entry.admission || entry.queue.length || entry.draining || entry.activeRun
      || entry.applyingPendingSettings || state.busy || state.settingsSaving,
    );
    return activeTurnOrQueue && !stopping && !removingProjects.has(entry.projectId) && !managing.has(entry.chat.sessionId)
      && !state.closing && (state.busy || state.canSend || Boolean(entry.applyingPendingSettings) || state.settingsSaving);
  }

  function stagePendingSettings(
    entry: Entry,
    patch: Partial<PendingSessionSettings>,
    permissionSource?: PermissionModeSource,
  ) {
    const next: PendingSessionSettings = { ...entry.pendingSettings };
    if ("modelId" in patch && patch.modelId !== undefined) {
      const normalizedProvider = patch.providerId === undefined
        ? (entry.pendingSettings?.modelId !== undefined ? (entry.pendingSettings.providerId ?? "") : (entry.chat.state.providerId ?? ""))
        : (patch.providerId === "default" ? "" : patch.providerId);
      const activeProvider = entry.chat.state.providerId ?? "";
      if (patch.modelId === entry.chat.modelId && normalizedProvider === activeProvider) {
        delete next.modelId;
        delete next.providerId;
      } else {
        next.modelId = patch.modelId;
        next.providerId = normalizedProvider;
      }
    }
    if ("reasoningEffort" in patch && patch.reasoningEffort !== undefined) {
      if (patch.reasoningEffort === (entry.chat.state.reasoningEffort ?? "off")) {
        delete next.reasoningEffort;
      } else {
        next.reasoningEffort = patch.reasoningEffort;
      }
    }
    if ("interactionMode" in patch && patch.interactionMode !== undefined) {
      if (patch.interactionMode === (entry.chat.state.interactionMode ?? "default")) {
        delete next.interactionMode;
      } else {
        next.interactionMode = patch.interactionMode;
      }
    }
    if ("permissionMode" in patch && patch.permissionMode !== undefined) {
      const currentSource: PermissionModeSource = entry.chat.state.permissionModeSource ?? "global";
      const nextSource: PermissionModeSource = permissionSource ?? "local";
      if (patch.permissionMode === entry.chat.state.permissionMode && nextSource === currentSource) {
        delete next.permissionMode;
        entry.pendingPermissionModeSource = undefined;
      } else {
        next.permissionMode = patch.permissionMode;
        entry.pendingPermissionModeSource = nextSource;
      }
    }
    entry.pendingSettings = Object.keys(next).length > 0 ? next : undefined;
    if (!entry.pendingSettings?.permissionMode) entry.pendingPermissionModeSource = undefined;
    changed(`session:${entry.chat.sessionId}`);
  }

  function flushPendingSettings(entry: Entry): Promise<void> {
    if (entry.applyingPendingSettings) return entry.applyingPendingSettings;
    if (!entry.pendingSettings || stopping || entry.chat.state.busy || entry.chat.state.closing || entry.chat.state.settingsSaving || entry.chat.state.approval) {
      return Promise.resolve();
    }
    if (!entry.chat.state.canSend) {
      entry.pendingSettings = undefined;
      entry.pendingPermissionModeSource = undefined;
      changed(`session:${entry.chat.sessionId}`);
      return Promise.resolve();
    }
    const work = (async () => {
      const clearField = <K extends keyof PendingSessionSettings>(key: K, expected: PendingSessionSettings[K]) => {
        if (!entry.pendingSettings || entry.pendingSettings[key] !== expected) return;
        const next = { ...entry.pendingSettings };
        delete next[key];
        if (key === "modelId") delete next.providerId;
        if (key === "permissionMode") entry.pendingPermissionModeSource = undefined;
        entry.pendingSettings = Object.keys(next).length > 0 ? next : undefined;
        changed(`session:${entry.chat.sessionId}`);
      };
      while (entry.pendingSettings && !stopping && !entry.chat.state.busy && !entry.chat.state.closing && entry.chat.state.canSend && !entry.chat.state.approval) {
        const pending = entry.pendingSettings;
        if (pending.modelId !== undefined) {
          const targetModel = pending.modelId;
          const targetProvider = pending.providerId ?? "";
          const ok = entry.chat.setModelId ? await entry.chat.setModelId(targetModel, targetProvider) : false;
          if (!ok) {
            entry.pendingSettings = undefined;
            entry.pendingPermissionModeSource = undefined;
            changed(`session:${entry.chat.sessionId}`);
            break;
          }
          if (entry.pendingSettings?.modelId === targetModel && (entry.pendingSettings.providerId ?? "") === targetProvider) {
            clearField("modelId", targetModel);
          }
          continue;
        }
        if (pending.reasoningEffort !== undefined) {
          const targetEffort = pending.reasoningEffort;
          const ok = entry.chat.setReasoningEffort ? await entry.chat.setReasoningEffort(targetEffort) : false;
          if (!ok) {
            entry.pendingSettings = undefined;
            entry.pendingPermissionModeSource = undefined;
            changed(`session:${entry.chat.sessionId}`);
            break;
          }
          clearField("reasoningEffort", targetEffort);
          continue;
        }
        if (pending.interactionMode !== undefined) {
          const targetMode = pending.interactionMode;
          const ok = entry.chat.setInteractionMode ? await entry.chat.setInteractionMode(targetMode) : false;
          if (!ok) {
            entry.pendingSettings = undefined;
            entry.pendingPermissionModeSource = undefined;
            changed(`session:${entry.chat.sessionId}`);
            break;
          }
          clearField("interactionMode", targetMode);
          continue;
        }
        if (pending.permissionMode !== undefined) {
          const targetPermission = pending.permissionMode;
          const targetSource = entry.pendingPermissionModeSource ?? "local";
          const ok = await entry.chat.setPermissionMode(targetPermission, { source: targetSource });
          if (!ok) {
            entry.pendingSettings = undefined;
            entry.pendingPermissionModeSource = undefined;
            changed(`session:${entry.chat.sessionId}`);
            break;
          }
          clearField("permissionMode", targetPermission);
          continue;
        }
        entry.pendingSettings = undefined;
        entry.pendingPermissionModeSource = undefined;
        changed(`session:${entry.chat.sessionId}`);
        break;
      }
    })().catch(() => {
      entry.pendingSettings = undefined;
      entry.pendingPermissionModeSource = undefined;
    }).finally(() => {
      entry.applyingPendingSettings = undefined;
      running.delete(work);
      changed(`session:${entry.chat.sessionId}`);
      drain(entry);
    });
    entry.applyingPendingSettings = work;
    running.add(work);
    return work;
  }

  function drain(entry: Entry, drainOptions?: { readonly immediate?: boolean }) {
    if (entry.draining || entry.applyingPendingSettings || stopping || !entry.queue.length || entry.queue[0]?.steering || !entry.chat.state.canSend || entry.chat.state.closing) return;
    const run = async () => {
      while (!stopping && entry.queue.length && !entry.queue[0]?.steering && entry.chat.state.canSend && !entry.chat.state.closing) {
        if (entry.pendingSettings) {
          await flushPendingSettings(entry);
          if (stopping || !entry.queue.length || entry.queue[0]?.steering || !entry.chat.state.canSend || entry.chat.state.closing) break;
        }
        const next = entry.queue.shift();
        if (!next) break;
        entry.requestId = next.journal.requestId;
        const seqBefore = sequence;
        try {
          // send resolves only after the runtime has finished saving this turn.
          const visibleAttachments = next.attachments?.map(item => toChatAttachment(item, sessionUploadUrl(entry.chat.sessionId, item.id)));
          entry.activeRun = entry.chat.send(next.input, next.journal.requestId, visibleAttachments, next.trigger ? { trigger: next.trigger } : undefined);
          if (sequence === seqBefore) changed(`session:${entry.chat.sessionId}`);
          await entry.activeRun;
          if (next.file) await writeJson(next.file, { ...next.journal, status: "settled" });
        } finally {
          entry.requestId = undefined;
          entry.activeRun = undefined;
          if (next.trigger) {
            sessionWakeups.onWakeupTurnSettled(entry.chat.sessionId, next.trigger, entry.chat.state.lastRunStatus ?? "completed");
          }
          changed(`session:${entry.chat.sessionId}`);
        }
        if (entry.pendingSettings) {
          await flushPendingSettings(entry);
        }
      }
    };
    const work = (drainOptions?.immediate ? run() : Promise.resolve().then(run))
      .catch(() => { console.error("REQUEST_FINALIZATION_FAILED"); })
      .finally(() => {
        entry.draining = undefined;
        running.delete(work);
        changed(`session:${entry.chat.sessionId}`);
        if (entry.pendingSettings && !entry.queue.length) void flushPendingSettings(entry);
        else drain(entry);
      });
    entry.draining = work;
    running.add(work);
  }

  async function interruptQueued(entry: Entry, requestId: string, closing = false) {
    const index = entry.queue.findIndex(item => item.journal.requestId === requestId);
    if (index < 0) return false;
    if (!closing && entry.queue[index]?.steering) fail(409, "SESSION_BUSY");
    const [queued] = entry.queue.splice(index, 1);
    if (!queued) return false;
    changed(`session:${entry.chat.sessionId}`);
    if (queued.file) await writeJson(queued.file, { ...queued.journal, status: "interrupted" });
    return true;
  }

  function updateQueue(entry: Entry, body: Record<string, unknown>) {
    const requestId = requiredString(body, "requestId", 100);
    const queued = entry.queue.find(item => item.journal.requestId === requestId);
    if (!queued) return fail(409, "STALE_REQUEST");
    if (body.action === "steer" && queued.steering) return Response.json(snapshot(entry));
    if (queued.steering || entry.chat.state.closing || stopping) return fail(409, "SESSION_BUSY");
    if (body.action === "edit") {
      const hasAttachments = Boolean(queued.attachments?.length);
      const rawInput = body.input;
      if (typeof rawInput !== "string" || rawInput.length > 100000 || (!rawInput.trim() && !hasAttachments)) return fail(400, "INVALID_INPUT");
      const rawExpected = body.expectedInput;
      if (typeof rawExpected !== "string" || rawExpected.length > 100000 || (!rawExpected.trim() && !hasAttachments)) return fail(400, "INVALID_EXPECTEDINPUT");
      if (queued.input !== rawExpected && queued.input !== rawInput) return fail(409, "QUEUE_CONFLICT");
      // Admission hashes keep the original submission identity for retries.
      // Only the still-pending payload changes; executed history is immutable.
      queued.input = rawInput;
    } else if (body.action === "move") {
      const before = body.beforeRequestId;
      if (before !== null && typeof before !== "string") return fail(400, "INVALID_REQUESTID");
      if (before === requestId) return Response.json(snapshot(entry));
      if (before !== null && !entry.queue.some(item => item.journal.requestId === before)) return fail(409, "STALE_REQUEST");
      entry.queue.splice(entry.queue.indexOf(queued), 1);
      entry.queue.splice(before === null ? entry.queue.length : entry.queue.findIndex(item => item.journal.requestId === before), 0, queued);
    } else if (body.action === "steer") {
      const active = entry.activeRun;
      if (!active || !canAccept(entry) || !entry.chat.canSteer || !entry.chat.steer) return fail(409, "STALE_REQUEST");
      sessionWakeups.onUserInteraction(entry.chat.sessionId);
      queued.steering = true;
      const visibleAttachments = queued.attachments?.map(item => toChatAttachment(item, sessionUploadUrl(entry.chat.sessionId, item.id)));
      const work = entry.chat.steer(queued.input, visibleAttachments).then(async consumed => {
        if (!consumed) return;
        const index = entry.queue.indexOf(queued);
        if (index >= 0) entry.queue.splice(index, 1);
        changed(`session:${entry.chat.sessionId}`);
        // The steering message is part of the current persisted turn.
        await active;
        await writeJson(queued.file, { ...queued.journal, status: "settled" });
      }).catch(() => { console.error("QUEUE_STEERING_FAILED"); }).finally(() => {
        queued.steering = false;
        running.delete(work);
        changed(`session:${entry.chat.sessionId}`);
        drain(entry);
      });
      running.add(work);
    } else return fail(400, "INVALID_QUEUE_ACTION");
    changed(`session:${entry.chat.sessionId}`);
    return Response.json(snapshot(entry));
  }

  async function send(entry: Entry, body: Record<string, unknown>) {
    const requestId = requiredString(body, "requestId", 100);
    const attachmentIds = parseAttachmentIds(body.attachmentIds);
    const rawInput = body.input === undefined ? "" : body.input;
    if (typeof rawInput !== "string" || rawInput.length > 100000 || (!rawInput.trim() && attachmentIds.length === 0)) {
      fail(400, "INVALID_INPUT");
    }
    const input = rawInput as string;
    if (!/^[a-zA-Z0-9_-]+$/.test(requestId)) fail(400, "INVALID_REQUESTID");
    const attachments = attachmentIds.length
      ? await uploads.resolveMany(sessionUploadScope(entry.chat.sessionId), attachmentIds)
      : undefined;
    // Serialize admissions from all clients, including duplicate retries. Model
    // execution runs separately so admitting a message never waits for a reply.
    const previousAdmission = entry.admission;
    let release!: () => void;
    const admission = new Promise<void>(resolve => { release = resolve; });
    entry.admission = admission;
    await previousAdmission;
    try {
      const file = join(receipts, `${digest(`${entry.chat.sessionId}:${requestId}`)}.json`);
      const hash = attachmentIds.length ? digest(JSON.stringify([input, attachmentIds])) : digest(input);
      const previous = await readJson<Journal>(file);
      if (previous) {
        if (previous.hash !== hash) fail(409, "REQUEST_ID_CONFLICT");
        const status = previous.status === "accepted" && previous.instanceId !== instanceId ? "interrupted" : previous.status;
        return Response.json({
          requestId,
          status,
          ...(status !== "interrupted" ? { view: snapshot(entry) } : {}),
        });
      }
      if (!canAccept(entry)) fail(409, "SESSION_BUSY");
      const journal: Journal = { requestId, hash, status: "accepted", instanceId };
      await writeJson(file, journal);
      sessionWakeups.onUserInteraction(entry.chat.sessionId);
      // User messages preempt low-priority automated wakeups while preserving user FIFO order.
      const seqBefore = sequence;
      const lowIndex = entry.queue.findIndex(item => item.priority === "low");
      const userReq: QueuedRequest = { input, ...(attachments?.length ? { attachments } : {}), journal, file, priority: "normal" };
      if (lowIndex >= 0) entry.queue.splice(lowIndex, 0, userReq);
      else entry.queue.push(userReq);
      drain(entry, { immediate: true });
      if (sequence === seqBefore) changed(`session:${entry.chat.sessionId}`);
      return Response.json({ requestId, status: "accepted", view: snapshot(entry) }, { status: 202 });
    } finally {
      release();
      if (entry.admission === admission) entry.admission = undefined;
      if (entry.pendingSettings && canMutateSettingsNow(entry)) void flushPendingSettings(entry);
    }
  }

  async function route(request: Request, server: Bun.Server<undefined>): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    const isOAuthCallback = path === "/api/mcp/oauth/callback" && request.method === "GET";
    security.checkHost(request, { allowCrossSiteGet: isOAuthCallback });
    if (stopping) fail(503, "SERVER_STOPPING");
    if (updating) fail(503, "SERVER_UPDATING");
    if (path.startsWith("/api/")) {
      security.checkAccess(request, path === "/api/connect" || path === "/api/web");
      if (isOAuthCallback) {
        const result = await mcpOAuthFlows.completeCallback({
          configDirectory: options.configDirectory ?? globalConfigDirectory(),
          state: url.searchParams.get("state"),
          code: url.searchParams.get("code"),
          error: url.searchParams.get("error"),
          errorDescription: url.searchParams.get("error_description"),
          signal: request.signal,
        });
        if (result.ok) {
          changed("plugins");
        }
        const safeTitle = result.ok ? "Connected to AlphaCode" : "Authorization Failed";
        const safeBody = result.ok
          ? "Your account is connected. You can close this window and return to AlphaCode."
          : "Authorization could not be completed. Please return to AlphaCode and try again.";
        const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${safeTitle}</title><style>body{font-family:system-ui,-apple-system,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0;background:#0f1115;color:#eef1f6}main{max-width:420px;padding:32px;border-radius:16px;background:#171a21;border:1px solid #2a303c;text-align:center}h1{font-size:18px;margin:0 0 10px}p{font-size:14px;line-height:1.6;color:#9aa4b2;margin:0}</style></head><body><main><h1>${safeTitle}</h1><p>${safeBody}</p></main></body></html>`;
        return new Response(html, {
          status: result.ok ? 200 : 400,
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'",
            "Cache-Control": "no-store",
          },
        });
      }
      if (path === "/api/projects") {
        await syncGlobalConfig();
        return projectRoutes(request);
      }
      if (path === "/api/filesystem/directories") {
        return filesystemRoutes(request);
      }
      const browserMatch = /^\/api\/sessions\/([^/]+)\/browser(?:\/(stream|input|action))?$/.exec(path);
      if (browserMatch?.[1]) {
        const id = decodeURIComponent(browserMatch[1]);
        const sub = browserMatch[2];
        const entry = entries.get(id), saved = entry ? undefined : await registry.find(id);
        const projectId = entry?.projectId ?? saved?.projectId;
        if (!projectId) return fail(404, "SESSION_NOT_FOUND");
        if (!sub) {
          if (request.method !== "GET") return fail(405, "METHOD_NOT_ALLOWED");
          return Response.json(await browserStreams.getStatus(id));
        }
        if (sub === "stream") {
          if (request.method !== "GET") return fail(405, "METHOD_NOT_ALLOWED");
          server.timeout(request, 0);
          return browserStreams.subscribe(id, request.signal);
        }
        if (sub === "input") {
          if (request.method !== "POST") return fail(405, "METHOD_NOT_ALLOWED");
          const payload = parseBrowserInput(await jsonBody(request));
          if (!payload) return fail(400, "INVALID_BROWSER_INPUT");
          const result = browserStreams.sendInput(id, payload);
          if (!result.ok) return fail(409, result.code);
          return Response.json({ ok: true });
        }
        if (sub === "action") {
          if (request.method !== "POST") return fail(405, "METHOD_NOT_ALLOWED");
          const payload = parseBrowserAction(await jsonBody(request));
          if (!payload) return fail(400, "INVALID_BROWSER_ACTION");
          const workspaceRoot = entry?.chat.workspaceRoot ?? registry.configs.get(projectId)?.workspaceRoot;
          return Response.json(await browserStreams.runAction(id, payload, workspaceRoot));
        }
      }
      const uploadMatch = /^\/api\/sessions\/([^/]+)\/uploads(?:\/([^/]+))?$/.exec(path);
      if (uploadMatch?.[1]) {
        const id = decodeURIComponent(uploadMatch[1]);
        const uploadId = uploadMatch[2] ? decodeURIComponent(uploadMatch[2]) : undefined;
        const entry = entries.get(id), saved = entry ? undefined : await registry.find(id);
        const projectId = entry?.projectId ?? saved?.projectId;
        if (!projectId) return fail(404, "SESSION_NOT_FOUND");
        if (!uploadId) {
          if (request.method !== "POST") return fail(405, "METHOD_NOT_ALLOWED");
          if (managing.has(id)) return fail(409, "SESSION_BUSY");
          if (removingProjects.has(projectId)) return fail(409, "PROJECT_BUSY");
          const files = await parseUploadRequest(request);
          const stored = [];
          for (const file of files) {
            stored.push(await uploads.save(sessionUploadScope(id), file));
          }
          return Response.json({
            attachments: stored.map(item => toChatAttachment(item, sessionUploadUrl(id, item.id))),
          }, { status: 201 });
        }
        if (request.method === "GET") {
          const found = await uploads.readBytes(sessionUploadScope(id), uploadId);
          if (!found) return fail(404, "ATTACHMENT_NOT_FOUND");
          return documentResponse({
            path: found.upload.name,
            name: found.upload.name,
            size: found.upload.size,
            mediaType: found.upload.mediaType,
            body: new Blob([found.bytes]),
            createdAt: found.upload.createdAt,
          }, url);
        }
        if (request.method === "DELETE") {
          if (managing.has(id)) return fail(409, "SESSION_BUSY");
          if (removingProjects.has(projectId)) return fail(409, "PROJECT_BUSY");
          await uploads.remove(sessionUploadScope(id), uploadId);
          return Response.json({ ok: true });
        }
        return fail(405, "METHOD_NOT_ALLOWED");
      }
      if (path === "/api/html-preview") {
        if (request.method !== "POST") return fail(405, "METHOD_NOT_ALLOWED");
        if (request.headers.get("content-type")?.split(";")[0] !== "application/json") return fail(415, "JSON_REQUIRED");
        const bytes = new Uint8Array(await request.arrayBuffer());
        if (bytes.length > HTML_PREVIEW_MAX_BYTES + 16_384) return fail(413, "BODY_TOO_LARGE");
        let parsed: unknown;
        try { parsed = JSON.parse(new TextDecoder().decode(bytes)); } catch { return fail(400, "INVALID_JSON"); }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return fail(400, "INVALID_BODY");
        const rawHtml = (parsed as Record<string, unknown>).html;
        if (typeof rawHtml !== "string" || !rawHtml.trim() || Buffer.byteLength(rawHtml, "utf8") > HTML_PREVIEW_MAX_BYTES) {
          return fail(400, "INVALID_HTML");
        }
        const previewId = ephemeralHtmlPreviews.put(rawHtml);
        return Response.json({ id: previewId, url: `/api/html-preview/${previewId}` });
      }
      const htmlPreviewMatch = /^\/api\/html-preview\/([A-Za-z0-9_-]{8,128})$/.exec(path);
      if (htmlPreviewMatch?.[1]) {
        if (request.method !== "GET") return fail(405, "METHOD_NOT_ALLOWED");
        const rawHtml = ephemeralHtmlPreviews.get(htmlPreviewMatch[1]);
        if (!rawHtml) return fail(404, "PREVIEW_NOT_FOUND");
        const theme = url.searchParams.get("theme") === "dark" ? "dark" : "light";
        const frameId = url.searchParams.get("frameId") ?? undefined;
        const wrapped = buildHtmlPreviewDocument(rawHtml, { theme, frameId });
        return new Response(wrapped, {
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            "Content-Security-Policy": HTML_PREVIEW_EMBED_CSP,
            "X-Content-Type-Options": "nosniff",
            "Referrer-Policy": "no-referrer",
          },
        });
      }
      const fileMatch = /^\/api\/sessions\/([^/]+)\/(files|artifacts)$/.exec(path);
      if (fileMatch?.[1]) {
        if (request.method !== "GET") return fail(405, "METHOD_NOT_ALLOWED");
        const id = decodeURIComponent(fileMatch[1]);
        const entry = entries.get(id), saved = entry ? undefined : await registry.find(id);
        const projectId = entry?.projectId ?? saved?.projectId;
        if (!projectId) return fail(404, "SESSION_NOT_FOUND");
        const config = registry.configs.get(projectId);
        if (!config) return fail(404, "PROJECT_NOT_FOUND");
        const savedWorktree = registry.getWorktree(id);
        const sessionWorkspaceRoot = entry?.chat.workspaceRoot
          ?? (savedWorktree && !savedWorktree.cleanedUpAt && existsSync(savedWorktree.path) ? savedWorktree.path : config.workspaceRoot);
        const scope = { namespace: projectId, sessionId: id };
        const filename = `${options.databasePath}.artifacts.db`;
        if (fileMatch[2] === 'artifacts') {
          if (!await Bun.file(filename).exists()) return fail(404, 'CONTEXT_NOT_FOUND');
          const artifacts = createSqliteArtifactStore(filename);
          try { return await artifactDocument(artifacts, scope, url.searchParams.get('reference') ?? '', url); }
          finally { artifacts.close(); }
        }
        const replyId = url.searchParams.get('replyId');
        if (replyId && await Bun.file(filename).exists()) {
          const archive = await registry.store.read({ namespace: projectId, id });
          const messages = archive?.data.turns.flatMap(turn => turn.messages) ?? [];
          const index = messages.findIndex(message => message.id === replyId);
          // Live replies retain their canonical sourceId. Before persistence,
          // use completed tool records visible before the clicked reply.
          const live = entry?.chat.state.messages ?? [], liveIndex = live.findIndex(message => message.id === replyId || message.sourceId === replyId);
          const writes = index >= 0 ? documentWrites(messages.slice(0, index))
            : liveIndex >= 0 ? live.slice(0, liveIndex).flatMap(({ tool }) => tool?.status === 'succeeded' && tool.path && ['create_file', 'edit_file'].includes(tool.name)
              ? [{ assistantId: tool.assistantId, callId: tool.callId, path: tool.path }] : []) : [];
          if (writes.length) {
            const artifacts = createSqliteArtifactStore(filename);
            try {
              const reference = await artifactForPath(artifacts, scope, sessionWorkspaceRoot, url.searchParams.get('path') ?? '', writes);
              if (reference) return await artifactDocument(artifacts, scope, reference, url);
            } finally { artifacts.close(); }
          }
        }
        return sessionFile(sessionWorkspaceRoot, url);
      }
      const projectFilesSearchMatch = /^\/api\/projects\/([^/]+)\/files\/search$/.exec(path);
      if (projectFilesSearchMatch?.[1]) {
        if (request.method !== "GET") return fail(405, "METHOD_NOT_ALLOWED");
        const projectId = decodeURIComponent(projectFilesSearchMatch[1]);
        if (removingProjects.has(projectId)) return fail(409, "PROJECT_BUSY");
        const config = registry.configs.get(projectId);
        if (!config) return fail(404, "PROJECT_NOT_FOUND");
        const rawLimit = Number(url.searchParams.get("limit") ?? "");
        const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.trunc(rawLimit) : undefined;
        return Response.json(await searchWorkspaceFiles(config.workspaceRoot, {
          query: url.searchParams.get("q") ?? "",
          limit,
          refresh: url.searchParams.get("refresh") === "1" || url.searchParams.get("refresh") === "true",
        }));
      }
      const sessionFilesSearchMatch = /^\/api\/sessions\/([^/]+)\/files\/search$/.exec(path);
      if (sessionFilesSearchMatch?.[1]) {
        if (request.method !== "GET") return fail(405, "METHOD_NOT_ALLOWED");
        const id = decodeURIComponent(sessionFilesSearchMatch[1]);
        const entry = entries.get(id), saved = entry ? undefined : await registry.find(id);
        const projectId = entry?.projectId ?? saved?.projectId;
        const savedWorktree = registry.getWorktree(id);
        const workspaceRoot = entry?.chat.workspaceRoot
          ?? (savedWorktree && !savedWorktree.cleanedUpAt && existsSync(savedWorktree.path) ? savedWorktree.path : saved?.config.workspaceRoot);
        if (!projectId || !workspaceRoot) return fail(404, "SESSION_NOT_FOUND");
        if (removingProjects.has(projectId)) return fail(409, "PROJECT_BUSY");
        const rawLimit = Number(url.searchParams.get("limit") ?? "");
        const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.trunc(rawLimit) : undefined;
        return Response.json(await searchWorkspaceFiles(workspaceRoot, {
          query: url.searchParams.get("q") ?? "",
          limit,
          refresh: url.searchParams.get("refresh") === "1" || url.searchParams.get("refresh") === "true",
        }));
      }
      const projectGitMatch = /^\/api\/projects\/([^/]+)\/git(?:\/(action))?$/.exec(path);
      if (projectGitMatch?.[1]) {
        const projectId = decodeURIComponent(projectGitMatch[1]);
        const gitAction = projectGitMatch[2];
        if (removingProjects.has(projectId)) return fail(409, "PROJECT_BUSY");
        const config = registry.configs.get(projectId);
        if (!config) return fail(404, "PROJECT_NOT_FOUND");
        if (!gitAction) {
          if (request.method !== "GET") return fail(405, "METHOD_NOT_ALLOWED");
          return Response.json(await readWorkspaceGitSnapshot(config.workspaceRoot));
        }
        if (request.method !== "POST") return fail(405, "METHOD_NOT_ALLOWED");
        const body = await jsonBody(request);
        return Response.json(await applyWorkspaceGitFileAction(config.workspaceRoot, {
          action: body.action,
          path: body.path,
        }));
      }
      const sessionGitMatch = /^\/api\/sessions\/([^/]+)\/git(?:\/(action))?$/.exec(path);
      if (sessionGitMatch?.[1]) {
        const id = decodeURIComponent(sessionGitMatch[1]);
        const gitAction = sessionGitMatch[2];
        const entry = entries.get(id), saved = entry ? undefined : await registry.find(id);
        const projectId = entry?.projectId ?? saved?.projectId;
        const savedWorktree = registry.getWorktree(id);
        const workspaceRoot = entry?.chat.workspaceRoot
          ?? (savedWorktree && !savedWorktree.cleanedUpAt && existsSync(savedWorktree.path) ? savedWorktree.path : saved?.config.workspaceRoot);
        if (!projectId || !workspaceRoot) return fail(404, "SESSION_NOT_FOUND");
        if (removingProjects.has(projectId)) return fail(409, "PROJECT_BUSY");
        if (!gitAction) {
          if (request.method !== "GET") return fail(405, "METHOD_NOT_ALLOWED");
          return Response.json(await readWorkspaceGitSnapshot(workspaceRoot));
        }
        if (request.method !== "POST") return fail(405, "METHOD_NOT_ALLOWED");
        const body = await jsonBody(request);
        return Response.json(await applyWorkspaceGitFileAction(workspaceRoot, {
          action: body.action,
          path: body.path,
        }));
      }
      const projectMatch = /^\/api\/projects\/([^/]+)$/.exec(path);
      if (projectMatch?.[1]) {
        if (request.method !== "DELETE") return fail(405, "METHOD_NOT_ALLOWED");
        return removeProject(decodeURIComponent(projectMatch[1]));
      }
      if (/^\/api\/sessions\/[^/]+\/traces(?:\/|$)/.test(path)) {
        if (path.endsWith('/traces/events')) server.timeout(request, 0);
        return await traceRoutes(request, url) ?? fail(404, 'NOT_FOUND');
      }
      if (path === "/api/usage") return await usageRoutes(request, url) ?? fail(404, "NOT_FOUND");
      if (path === "/api/skills" || path.startsWith("/api/skills/")) {
        const res = await skillRoutes(request, url);
        if (request.method !== "GET") await recordGlobalConfigSnapshot();
        return res;
      }
      if (path === "/api/plugins" || path.startsWith("/api/plugins/")) {
        const res = await pluginRoutes(request, url);
        if (request.method !== "GET") await recordGlobalConfigSnapshot();
        return res;
      }
      if (path === "/api/settings/memory" || path.startsWith("/api/settings/memory/")) {
        const res = await memoryRoutes(request, url);
        if (request.method !== "GET") await recordGlobalConfigSnapshot();
        return res;
      }
      if (
        path === "/api/settings/permissions"
        || path.startsWith("/api/settings/permissions/")
        || path === "/api/settings/hooks"
        || path === "/api/settings/instructions"
        || path === "/api/settings/mcp"
        || path.startsWith("/api/settings/mcp/")
      ) {
        const res = await governanceRoutes(request, url);
        if (request.method !== "GET") await recordGlobalConfigSnapshot();
        return res;
      }
      if (
        path === "/api/settings/defaults"
        || path === "/api/settings/default-model"
        || path === "/api/settings/onboarding/dismiss"
        || path === "/api/settings/providers"
        || path.startsWith("/api/settings/providers/")
      ) {
        if (request.method === "GET") await syncGlobalConfig();
        const res = await providerRoutes(request, url);
        if (request.method !== "GET") await recordGlobalConfigSnapshot();
        return res;
      }
      if (path.startsWith("/api/personal/")) {
        if (path.endsWith("/events")) server.timeout(request, 0);
        else await syncGlobalConfig();
        return personalRoutes(request, url);
      }
      if (path.startsWith("/api/desktop/")) {
        if (path === "/api/desktop/turn") server.timeout(request, 0);
        await syncGlobalConfig();
        return desktopRoutes(request, url);
      }
      if (path.startsWith("/api/voice/")) {
        if (
          path.endsWith("/events")
          || path === "/api/voice/warmup"
          || path === "/api/voice/tts"
          || path === "/api/voice/tts/stream"
          || path === "/api/voice/asr"
          || path === "/api/voice/turn"
        ) {
          server.timeout(request, 0);
        }
        return voiceRoutes(request, url);
      }
      if (path.startsWith("/api/teams/")) {
        if (path.endsWith("/events")) server.timeout(request, 0);
        else await syncGlobalConfig();
        return teamRoutes(request, url);
      }
      if (path.startsWith("/api/channels/")) {
        if (path.endsWith("/events")) server.timeout(request, 0);
        else await syncGlobalConfig();
        return channelRoutes(request, url);
      }
      if (path === "/api/info" && request.method === "GET") return Response.json({ protocolVersion, instanceId, databasePath: options.databasePath,
        revision: options.revision, managed: Boolean(options.updateStatus), updateStatus: options.updateStatus?.() });
      if (path === "/api/server/update" && request.method === "POST" && options.onUpdateRequest) {
        options.onUpdateRequest();
        return Response.json({ ok: true }, { status: 202 });
      }
      if (path === "/api/events" && request.method === "GET") { server.timeout(request, 0); return stream(() => ({ instanceId, sequence }), request.signal); }
      if (path === "/api/session-creations") {
        if (request.method !== "GET") return fail(405, "METHOD_NOT_ALLOWED");
        const after = url.searchParams.get("after") ?? "";
        const rawLimit = url.searchParams.get("limit") ?? "50";
        if ((after && !/^[a-zA-Z0-9_-]{1,128}$/.test(after)) || !/^\d+$/.test(rawLimit)) return fail(400, "INVALID_QUERY");
        const limit = Number(rawLimit);
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) return fail(400, "INVALID_QUERY");
        const rows = creations.listPending(after, limit + 1);
        return Response.json({ creations: rows.slice(0, limit), nextCursor: rows.length > limit ? rows[limit - 1]?.requestId ?? null : null });
      }
      const creationMatch = /^\/api\/session-creations\/([^/]+)(\/recover)?$/.exec(path);
      if (creationMatch?.[1]) {
        const requestId = decodeURIComponent(creationMatch[1]);
        if (!/^[a-zA-Z0-9_-]{1,128}$/.test(requestId)) return fail(400, "INVALID_REQUESTID");
        if (request.method !== (creationMatch[2] ? "POST" : "GET")) return fail(405, "METHOD_NOT_ALLOWED");
        if (creationMatch[2]) {
          const body = await jsonBody(request);
          if (Object.keys(body).length) return fail(400, "INVALID_BODY");
          const receipt = creations.get(requestId);
          if (!receipt) return fail(404, "SESSION_CREATION_NOT_FOUND");
          if (receipt.status === "deleted") return fail(410, "SESSION_CREATE_DELETED");
          // No new resource creation and no caller-supplied path, branch or project.
          if (!creations.getWorktree(requestId)) return fail(409, "SESSION_CREATE_INTERRUPTED");
          const entry = await initializeRequestedSession(requestId, receipt.hash, receipt.projectId, { enabled: true }, receipt);
          return Response.json(snapshot(entry));
        }
        const receipt = creations.get(requestId);
        if (!receipt) return fail(404, "SESSION_CREATION_NOT_FOUND");
        return Response.json(await diagnoseSessionCreation({ receipt, worktree: creations.getWorktree(requestId),
          workspaceRoot: registry.configs.get(receipt.projectId)?.workspaceRoot,
          busy: creatingRequests.has(requestId) || opening.has(receipt.sessionId) || managing.has(receipt.sessionId)
            || removingProjects.has(receipt.projectId),
        }));
      }
      if (path === "/api/sessions" && request.method === "GET") {
        await syncGlobalConfig();
        const sessions = await registry.list();
        return Response.json({ sessions: sessions.map(item => { const entry = entries.get(item.id); return entry ? snapshot(entry).session : item; })
          .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt)) });
      }
      if (path === "/api/sessions/search" && request.method === "GET") {
        const query = (url.searchParams.get("q") ?? "").trim();
        if (query.length > 500) fail(400, "INVALID_QUERY");
        if (!query) return Response.json({ results: [] });
        const sessions = await registry.list();
        const results = await searchSessions(searchIndex, sessions, query, request.signal, info => {
          const entry = entries.get(info.id);
          return entry ? { session: snapshot(entry).session, messages: entry.chat.state.messages } : undefined;
        });
        return Response.json({ results });
      }
      if (path === "/api/connect" && request.method === "POST") {
        const body = await jsonBody(request);
        const config = body.config as AppConfig | undefined;
        if (!config || typeof config.workspaceRoot !== "string" || typeof config.modelId !== "string" || typeof config.baseURL !== "string" || typeof config.apiKeyEnv !== "string" || typeof config.noAuth !== "boolean" || config.databasePath !== options.databasePath) return fail(400, "INVALID_CONFIG");
        if (config.contextWindow !== undefined && (!Number.isSafeInteger(config.contextWindow) || config.contextWindow <= 0)) return fail(400, "INVALID_CONFIG");
        if (config.maxOutputTokens !== undefined && (!Number.isSafeInteger(config.maxOutputTokens) || config.maxOutputTokens <= 0)) return fail(400, "INVALID_CONFIG");
        if (config.maxModelCalls !== undefined && (!Number.isSafeInteger(config.maxModelCalls) || config.maxModelCalls <= 0 || config.maxModelCalls > 1000)) return fail(400, "INVALID_CONFIG");
        if (config.maxBudgetUsd !== undefined && (typeof config.maxBudgetUsd !== "number" || !Number.isFinite(config.maxBudgetUsd) || config.maxBudgetUsd <= 0 || config.maxBudgetUsd > 10_000)) return fail(400, "INVALID_CONFIG");
        if (config.autoCompact !== undefined && typeof config.autoCompact !== 'boolean') return fail(400, "INVALID_CONFIG");
        if (body.credential !== undefined && typeof body.credential !== "string") fail(400, "INVALID_CREDENTIAL");
        const hasStoredProviderKey = Boolean(
          config.providerId
          && await getProviderApiKey(config.configDirectory ?? options.configDirectory ?? globalConfigDirectory(), config.providerId),
        );
        if (!config.noAuth && !hasStoredProviderKey && (typeof body.credential !== "string" || !body.credential)) fail(400, "CREDENTIAL_REQUIRED");
        const worktreeReq = parseWorktreeRequest(body.worktree);
        if (config.sessionId && worktreeReq.enabled) fail(400, "INVALID_CONFIG");
        const projectId = await registry.register(config, body.credential as string | undefined);
        // Native connect can replace shared project configuration used by other snapshots.
        changed();
        const runtimeOverrides = (config.maxModelCalls !== undefined || config.maxBudgetUsd !== undefined)
          ? {
            ...(config.maxModelCalls !== undefined ? { maxModelCalls: config.maxModelCalls } : {}),
            ...(config.maxBudgetUsd !== undefined ? { maxBudgetUsd: config.maxBudgetUsd } : {}),
          }
          : undefined;
        let entry: Entry;
        if (config.sessionId) {
          entry = await open(config.sessionId, runtimeOverrides);
        } else if (worktreeReq.enabled) {
          entry = await createWorktreeSessionEntry(projectId, worktreeReq.name, runtimeOverrides);
        } else {
          entry = await createEntry(projectId, undefined, undefined, runtimeOverrides);
        }
        if (entry.projectId !== projectId) fail(409, "SESSION_PROJECT_MISMATCH");
        return Response.json(snapshot(entry));
      }
      if (path === "/api/sessions" && request.method === "POST") {
        await syncGlobalConfig();
        const body = await jsonBody(request);
        const createOverrides = { ...parseSessionCreateOverrides(body), skipGlobalSync: true };
        if (body.requestId !== undefined) {
          const entry = await createRequestedSession(body, createOverrides);
          return Response.json(snapshot(entry), { status: 201 });
        }
        const projectId = body.projectId === undefined
          ? await ensureDefaultProject(registry, options.databasePath, options.configDirectory, { allowMissingModel: Boolean(createOverrides.modelId) })
          : requiredString(body, "projectId", 100);
        const worktreeReq = parseWorktreeRequest(body.worktree);
        const entry = worktreeReq.enabled
          ? await createWorktreeSessionEntry(projectId, worktreeReq.name, createOverrides)
          : await createEntry(projectId, undefined, undefined, createOverrides);
        return Response.json(snapshot(entry), { status: 201 });
      }
      const worktreeMatch = /^\/api\/sessions\/([^/]+)\/worktree(?:\/(merge|cleanup))?$/.exec(path);
      if (worktreeMatch?.[1]) {
        const id = decodeURIComponent(worktreeMatch[1]);
        const wtAction = worktreeMatch[2];
        if (!wtAction) {
          if (request.method !== "GET") return fail(405, "METHOD_NOT_ALLOWED");
          return sessionWorktreeStatus(id);
        }
        if (request.method !== "POST") return fail(405, "METHOD_NOT_ALLOWED");
        const body = await jsonBody(request);
        if (wtAction === "merge") return mergeSessionWorktreeEntry(id, body);
        return cleanupSessionWorktreeEntry(id, body);
      }
      if (path === "/api/web" && request.method === "POST") {
        const body = await jsonBody(request);
        const entry = await open(requiredString(body, "sessionId", 100));
        if (!options.enableWeb) return fail(503, "WEB_UNAVAILABLE");
        webDirectory ??= options.enableWeb().catch(error => { webDirectory = undefined; throw error; });
        await webDirectory;
        return Response.json({ url: `${origin}/?session=${encodeURIComponent(entry.chat.sessionId)}` });
      }
      const bgTaskMatch = /^\/api\/sessions\/([^/]+)\/background-tasks\/([^/]+)\/(output|stop)$/.exec(path);
      if (bgTaskMatch?.[1] && bgTaskMatch[2] && bgTaskMatch[3]) {
        const id = decodeURIComponent(bgTaskMatch[1]);
        const taskId = decodeURIComponent(bgTaskMatch[2]);
        const op = bgTaskMatch[3];
        const entry = entries.get(id);
        if (!entry) return fail(404, "SESSION_NOT_FOUND");
        if (op === "output") {
          if (request.method !== "GET") return fail(405, "METHOD_NOT_ALLOWED");
          const fromStart = url.searchParams.get("fromStart") !== "false";
          const output = await entry.chat.getBackgroundTaskOutput?.(taskId, { fromStart });
          if (!output) return fail(404, "TASK_NOT_FOUND");
          return Response.json(output);
        }
        if (request.method !== "POST") return fail(405, "METHOD_NOT_ALLOWED");
        const stopped = await entry.chat.stopBackgroundTask?.(taskId);
        if (!stopped) return fail(404, "TASK_NOT_FOUND");
        changed(`session:${id}`);
        return Response.json(snapshot(entry));
      }
      const loopMatch = /^\/api\/sessions\/([^/]+)\/loops(?:\/([^/]+)(?:\/(pause|resume))?)?$/.exec(path);
      if (loopMatch?.[1]) {
        const id = decodeURIComponent(loopMatch[1]);
        const loopId = loopMatch[2] ? decodeURIComponent(loopMatch[2]) : undefined;
        const loopOp = loopMatch[3];
        const entry = entries.get(id);
        if (!entry) return fail(404, "SESSION_NOT_FOUND");
        if (!loopId) {
          if (request.method === "GET") {
            return Response.json({ loops: sessionWakeups.listLoops(id), backgroundTasks: entry.chat.state.backgroundTasks ?? [] });
          }
          if (request.method === "DELETE") {
            sessionWakeups.cancelAllLoops(id);
            return Response.json(snapshot(entry));
          }
          return fail(405, "METHOD_NOT_ALLOWED");
        }
        if (!loopOp) {
          if (request.method !== "DELETE") return fail(405, "METHOD_NOT_ALLOWED");
          if (!sessionWakeups.cancelLoop(id, loopId)) return fail(404, "LOOP_NOT_FOUND");
          return Response.json(snapshot(entry));
        }
        if (request.method !== "POST") return fail(405, "METHOD_NOT_ALLOWED");
        const updated = loopOp === "pause"
          ? sessionWakeups.pauseLoop(id, loopId)
          : sessionWakeups.resumeLoop(id, loopId);
        if (!updated) return fail(404, "LOOP_NOT_FOUND");
        return Response.json(snapshot(entry));
      }
      if (/^\/api\/sessions\/([^/]+)\/wakeups$/.test(path)) {
        if (request.method !== "GET") return fail(405, "METHOD_NOT_ALLOWED");
        const id = decodeURIComponent(path.split("/")[3] ?? "");
        const entry = entries.get(id);
        if (!entry) return fail(404, "SESSION_NOT_FOUND");
        return Response.json({
          backgroundTasks: entry.chat.state.backgroundTasks ?? [],
          loops: sessionWakeups.listLoops(id),
          awaitingWakeup: Boolean(snapshot(entry).state.awaitingWakeup),
        });
      }
      const match = /^\/api\/sessions\/([^/]+)(?:\/(events|requests|cancel|approval|permission|interaction-mode|reasoning|model|fork|rewind|checkpoints|queue|export))?$/.exec(path);
      if (match?.[1]) {
        const id = decodeURIComponent(match[1]);
        const action = match[2];
        if (!action && request.method === "PATCH") return renameSession(id, request);
        if (!action && request.method === "DELETE") return deleteSession(id);
        const entry = await open(id);
        if (managing.has(id)) fail(409, "SESSION_BUSY");
        if (removingProjects.has(entry.projectId)) fail(409, "PROJECT_BUSY");
        if (request.method === "GET" && !action) return Response.json(snapshot(entry));
        if (request.method === "GET" && action === "checkpoints") {
          return sessionCheckpointsEntry(entry, url.searchParams);
        }
        if (request.method === "GET" && action === "export") {
          return exportSessionEntry(entry, url.searchParams);
        }
        if (request.method === "GET" && action === "events") {
          server.timeout(request, 0);
          return stream(
            () => snapshot(entries.get(id) ?? entry),
            request.signal,
            () => entries.has(id) || rewinding.has(id),
            `session:${id}`,
            "session-view",
          );
        }
        if (request.method !== "POST") fail(405, "METHOD_NOT_ALLOWED");
        const body = await jsonBody(request);
        if (removingProjects.has(entry.projectId) || entries.get(id) !== entry) fail(409, "PROJECT_BUSY");
        if (action === "requests") return send(entry, body);
        if (action === "queue") return updateQueue(entry, body);
        if (action === "cancel" || action === "approval") {
          const requestId = requiredString(body, "requestId", 100);
          if (action === "cancel" && await interruptQueued(entry, requestId)) return Response.json({ ok: true });
          if (action === "cancel" && body.queuedOnly === true) fail(409, "STALE_REQUEST");
          if (requestId !== entry.requestId || !entry.chat.state.busy) fail(409, "STALE_REQUEST");
          if (action === "cancel") entry.chat.cancel();
          else {
            if (!entry.approvalId || body.approvalId !== entry.approvalId || typeof body.allow !== "boolean") fail(409, "STALE_APPROVAL");
            const rawScope = body.scope;
            if (rawScope !== undefined && rawScope !== "once" && rawScope !== "session" && rawScope !== "always") fail(400, "INVALID_CONFIG");
            const rawRule = body.rule;
            if (rawRule !== undefined && (typeof rawRule !== "string" || !isValidPermissionRule(rawRule))) fail(400, "INVALID_CONFIG");
            const scope = rawScope as "once" | "session" | "always" | undefined;
            const rule = rawRule as string | undefined;
            entry.approvalId = undefined;
            entry.chat.answerApproval(body.allow as boolean, scope !== undefined || rule !== undefined ? { scope, rule } : undefined);
          }
          return Response.json({ ok: true });
        }
        if (action === "permission") {
          const resetToGlobal = body.mode === "global";
          if (!resetToGlobal && !isPermissionMode(body.mode)) return fail(400, "INVALID_PERMISSION");
          await settleIdleDrain(entry);
          if (removingProjects.has(entry.projectId) || entries.get(id) !== entry) return fail(409, "PROJECT_BUSY");
          if (entry.chat.state.approval) return fail(409, "SESSION_BUSY");
          const targetMode: PermissionMode = resetToGlobal
            ? (registry.configs.get(entry.projectId)?.permissionMode ?? "ask")
            : (body.mode as PermissionMode);
          const targetSource: PermissionModeSource = resetToGlobal ? "global" : "local";
          if (canMutateSettingsNow(entry)) {
            if (!await entry.chat.setPermissionMode(targetMode, { source: targetSource })) return fail(409, "SESSION_BUSY");
            return Response.json(snapshot(entry));
          }
          if (!canStageSettings(entry)) return fail(409, "SESSION_BUSY");
          stagePendingSettings(entry, { permissionMode: targetMode }, targetSource);
          return Response.json(snapshot(entry));
        }
        if (action === "interaction-mode") {
          if (!isInteractionMode(body.mode)) return fail(400, "INVALID_CONFIG");
          if (!entry.chat.setInteractionMode) return fail(409, "SESSION_BUSY");
          await settleIdleDrain(entry);
          if (removingProjects.has(entry.projectId) || entries.get(id) !== entry) return fail(409, "PROJECT_BUSY");
          if (canMutateSettingsNow(entry)) {
            if (!await entry.chat.setInteractionMode(body.mode)) return fail(409, "SESSION_BUSY");
            return Response.json(snapshot(entry));
          }
          if (!canStageSettings(entry)) return fail(409, "SESSION_BUSY");
          stagePendingSettings(entry, { interactionMode: body.mode });
          return Response.json(snapshot(entry));
        }
        if (action === "reasoning") {
          if (!isReasoningEffort(body.effort)) return fail(400, "INVALID_CONFIG");
          if (!entry.chat.setReasoningEffort) return fail(409, "SESSION_BUSY");
          await settleIdleDrain(entry);
          if (removingProjects.has(entry.projectId) || entries.get(id) !== entry) return fail(409, "PROJECT_BUSY");
          if (canMutateSettingsNow(entry)) {
            if (!await entry.chat.setReasoningEffort(body.effort)) return fail(409, "SESSION_BUSY");
            return Response.json(snapshot(entry));
          }
          if (!canStageSettings(entry)) return fail(409, "SESSION_BUSY");
          stagePendingSettings(entry, { reasoningEffort: body.effort });
          return Response.json(snapshot(entry));
        }
        if (action === "model") {
          const modelId = requiredString(body, "modelId", 200).trim();
          if (!modelId || modelId.includes("\r") || modelId.includes("\n") || modelId.includes("\0")) return fail(400, "INVALID_CONFIG");
          let providerId: string | undefined;
          if (body.providerId !== undefined) {
            if (typeof body.providerId !== "string") return fail(400, "INVALID_CONFIG");
            const trimmedProvider = body.providerId.trim();
            if (trimmedProvider && (trimmedProvider.length > 64 || !/^[A-Za-z0-9._-]+$/.test(trimmedProvider))) {
              return fail(400, "INVALID_CONFIG");
            }
            providerId = trimmedProvider;
          }
          if (!entry.chat.setModelId) return fail(409, "SESSION_BUSY");
          await settleIdleDrain(entry);
          if (removingProjects.has(entry.projectId) || entries.get(id) !== entry) return fail(409, "PROJECT_BUSY");
          if (canMutateSettingsNow(entry)) {
            if (!await entry.chat.setModelId(modelId, providerId)) return fail(409, "SESSION_BUSY");
            return Response.json(snapshot(entry));
          }
          if (!canStageSettings(entry)) return fail(409, "SESSION_BUSY");
          stagePendingSettings(entry, { modelId, ...(providerId !== undefined ? { providerId } : {}) });
          return Response.json(snapshot(entry));
        }
        if (action === "fork") {
          return forkSessionEntry(entry, body);
        }
        if (action === "rewind") {
          return rewindSessionEntry(entry, body);
        }
      }
      return fail(404, "NOT_FOUND");
    }
    if (request.method !== "GET" || !webDirectory) return fail(404, "WEB_NOT_STARTED");
    const directory = resolve(await webDirectory);
    const decodedPath = decodeURIComponent(path);
    const appRoute = /^\/(?:alfi\/?|schedules\/?|settings\/?|skills\/?|plugins(?:\/[^/]+)?\/?|projects\/[^/]+\/settings\/?|channels(?:\/[^/]+(?:\/[^/]+)?)?\/?|teams(?:\/(?:channels|employees)\/[^/]+)?\/?)?$/.test(decodedPath);
    const filePath = resolve(directory, appRoute ? "index.html" : `.${decodedPath}`);
    if (!filePath.startsWith(`${directory}${sep}`)) fail(404, "NOT_FOUND");
    let file = Bun.file(filePath);
    // Already open pages may still request a lazy chunk from the previous build.
    if (!await file.exists() && options.assetDirectory && /^\/assets\/[a-zA-Z0-9_.-]+$/.test(path)) file = Bun.file(join(options.assetDirectory, path.slice("/assets/".length)));
    if (!await file.exists()) fail(404, "NOT_FOUND");
    if (appRoute && options.revision) return new Response((await file.text()).replace("<head>", `<head><meta name="alphacode-revision" content="${options.revision}">`), { headers: { "Content-Type": "text/html; charset=utf-8" } });
    return new Response(file);
  }

  function parseBoolQuery(params: URLSearchParams, key: string, defaultValue: boolean): boolean {
    const raw = params.get(key);
    if (raw === null || raw === "") return defaultValue;
    const lower = raw.toLowerCase();
    if (lower === "1" || lower === "true") return true;
    if (lower === "0" || lower === "false") return false;
    return fail(400, "INVALID_CONFIG");
  }

  function exportSessionEntry(entry: Entry, params: URLSearchParams): Response {
    const rawFormat = (params.get("format") ?? "markdown").toLowerCase();
    if (rawFormat !== "markdown" && rawFormat !== "json") return fail(400, "INVALID_CONFIG");
    const format: SessionExportFormat = rawFormat;
    const includeTools = parseBoolQuery(params, "includeTools", true);
    const includeToolOutputs = parseBoolQuery(params, "includeToolOutputs", true);
    const redactSecrets = parseBoolQuery(params, "redactSecrets", true);
    const download = parseBoolQuery(params, "download", false);
    const view = snapshot(entry);
    const exported = exportSessionTranscript({
      sessionId: view.session.id,
      title: view.session.title,
      workspaceRoot: view.session.workspaceRoot,
      modelId: view.modelId,
      updatedAt: view.session.updatedAt,
      worktree: view.session.worktree,
      permissionMode: view.state.permissionMode,
      interactionMode: view.state.interactionMode,
      reasoningEffort: view.state.reasoningEffort,
      sessionUsage: view.state.sessionUsage,
      plan: view.state.plan,
      messages: view.state.messages,
    }, {
      format,
      includeTools,
      includeToolOutputs,
      redactSecrets,
    });
    const headers: Record<string, string> = {
      "Content-Type": exported.mimeType,
      "Cache-Control": "no-store",
      "X-Export-Filename": exported.filename,
      "X-Export-Redacted": String(exported.stats.redactedCount),
      "X-Export-User-Messages": String(exported.stats.userMessages),
      "X-Export-Assistant-Messages": String(exported.stats.assistantMessages),
      "X-Export-Tool-Calls": String(exported.stats.toolCalls),
    };
    if (download) {
      headers["Content-Disposition"] = `attachment; filename="${exported.filename}"`;
    }
    return new Response(exported.content, { status: 200, headers });
  }

  function parseWorktreeRequest(raw: unknown): { readonly enabled: boolean; readonly name?: string } {
    if (raw === undefined || raw === false) return { enabled: false };
    if (raw === true) return { enabled: true };
    if (typeof raw === "string") {
      if (raw.length > 100) return fail(400, "INVALID_WORKTREE_NAME");
      return { enabled: true, name: raw };
    }
    if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
      const record = raw as Record<string, unknown>;
      if (record.name !== undefined && (typeof record.name !== "string" || record.name.length > 100)) {
        return fail(400, "INVALID_WORKTREE_NAME");
      }
      return { enabled: true, name: record.name as string | undefined };
    }
    return fail(400, "INVALID_CONFIG");
  }

  type SessionCreateOverrides = Pick<
    SessionRuntimeOverrides,
    "modelId" | "providerId" | "permissionMode" | "interactionMode" | "reasoningEffort" | "title" | "skipGlobalSync"
  >;

  function parseSessionCreateOverrides(body: Record<string, unknown>): SessionCreateOverrides {
    let modelId: string | undefined;
    if (body.modelId !== undefined) {
      if (typeof body.modelId !== "string") return fail(400, "INVALID_CONFIG");
      const trimmed = body.modelId.trim();
      if (!trimmed || trimmed.length > 200 || trimmed.includes("\r") || trimmed.includes("\n") || trimmed.includes("\0")) {
        return fail(400, "INVALID_CONFIG");
      }
      modelId = trimmed;
    }
    let providerId: string | undefined;
    if (body.providerId !== undefined) {
      if (typeof body.providerId !== "string") return fail(400, "INVALID_CONFIG");
      const trimmed = body.providerId.trim();
      if (trimmed && (trimmed.length > 64 || !/^[A-Za-z0-9._-]+$/.test(trimmed))) {
        return fail(400, "INVALID_CONFIG");
      }
      providerId = trimmed === "default" ? "" : trimmed;
    }
    let permissionMode: PermissionMode | undefined;
    if (body.permissionMode !== undefined) {
      if (!isPermissionMode(body.permissionMode)) return fail(400, "INVALID_PERMISSION");
      permissionMode = body.permissionMode;
    }
    let interactionMode: InteractionMode | undefined;
    if (body.interactionMode !== undefined) {
      if (!isInteractionMode(body.interactionMode)) return fail(400, "INVALID_CONFIG");
      interactionMode = body.interactionMode;
    }
    let reasoningEffort: ReasoningEffort | undefined;
    if (body.reasoningEffort !== undefined) {
      if (!isReasoningEffort(body.reasoningEffort)) return fail(400, "INVALID_CONFIG");
      reasoningEffort = body.reasoningEffort;
    }
    let title: string | undefined;
    if (body.title !== undefined) {
      if (typeof body.title !== "string") return fail(400, "INVALID_TITLE");
      const trimmed = body.title.trim();
      if (!trimmed || trimmed.length > 200 || displayText(trimmed, 200) !== trimmed) return fail(400, "INVALID_TITLE");
      title = trimmed;
    }
    return {
      ...(modelId !== undefined ? { modelId } : {}),
      ...(providerId !== undefined ? { providerId } : {}),
      ...(permissionMode !== undefined ? { permissionMode } : {}),
      ...(interactionMode !== undefined ? { interactionMode } : {}),
      ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
      ...(title !== undefined ? { title } : {}),
    };
  }

  async function createRequestedSession(
    body: Record<string, unknown>,
    createOverrides?: SessionCreateOverrides,
  ): Promise<Entry> {
    const requestId = requiredString(body, "requestId", 128);
    if (!/^[a-zA-Z0-9_-]+$/.test(requestId)) return fail(400, "INVALID_REQUESTID");
    const requestedProject = body.projectId === undefined ? undefined : requiredString(body, "projectId", 100);
    const worktreeReq = parseWorktreeRequest(body.worktree);
    const hash = digest(JSON.stringify([requestedProject ?? null, worktreeReq.enabled, worktreeReq.name ?? null]));
    const existing = creations.get(requestId);
    return initializeRequestedSession(requestId, hash, requestedProject, worktreeReq, existing, createOverrides);
  }

  async function initializeRequestedSession(
    requestId: string,
    hash: string,
    requestedProject: string | undefined,
    worktreeReq: { readonly enabled: boolean; readonly name?: string },
    existing: CreationReceipt | undefined,
    createOverrides?: SessionCreateOverrides,
  ): Promise<Entry> {
    const pending = creatingRequests.get(requestId);
    if ((existing && existing.hash !== hash) || (pending && pending.hash !== hash)) return fail(409, "SESSION_CREATE_CONFLICT");
    if (existing?.status === "deleted") return fail(410, "SESSION_CREATE_DELETED");
    if (pending) return pending.work;
    const work = (async () => {
      const projectId = existing?.projectId
        ?? requestedProject
        ?? await ensureDefaultProject(registry, options.databasePath, options.configDirectory, { allowMissingModel: Boolean(createOverrides?.modelId) });
      if (removingProjects.has(projectId)) return fail(409, "PROJECT_BUSY");
      const config = registry.configs.get(projectId);
      if (!config) return fail(404, "PROJECT_NOT_FOUND");
      const resolvedModel = resolveEffectiveModel(config, createOverrides);
      if (!resolvedModel.modelId) {
        const savedExisting = existing ? await registry.store.read({ namespace: projectId, id: existing.sessionId }) : undefined;
        if (!savedExisting) return fail(409, "MODEL_REQUIRED");
      }
      const receipt = existing ?? creations.reserve(requestId, hash, projectId);
      if (managing.has(receipt.sessionId)) return fail(409, "SESSION_BUSY");
      const live = entries.get(receipt.sessionId);
      if (live && receipt.status === "ready") return live;
      const alreadyOpening = opening.get(receipt.sessionId);
      if (alreadyOpening) return alreadyOpening;
      creatingProjects.set(projectId, (creatingProjects.get(projectId) ?? 0) + 1);
      const initialize = (async () => {
        let worktree = registry.getWorktree(receipt.sessionId);
        if (worktreeReq.enabled && existing && receipt.status === "pending") {
          const prepared = creations.getWorktree(requestId);
          if (prepared) {
            const recovered = await recoverSessionWorktree(prepared, config.workspaceRoot);
            if (!recovered) return fail(409, "SESSION_CREATE_INTERRUPTED");
            await registry.setWorktree(receipt.sessionId, recovered);
            worktree = recovered;
          }
        }
        if (worktree && !worktree.cleanedUpAt && !existsSync(worktree.path)) return fail(409, "WORKTREE_NOT_FOUND");
        // Initialization may have succeeded while the final receipt write failed.
        // A pending receipt still needs reconciliation even if its Chat is alive.
        if (live) { creations.complete(requestId); return live; }
        let entry: Entry;
        if (worktreeReq.enabled && !worktree) {
          // Git may have finished before the registry write. Never repeat an
          // ambiguous external side effect after a crash or an I/O failure.
          if (existing) return fail(409, "SESSION_CREATE_INTERRUPTED");
          try {
            entry = await createWorktreeSessionEntry(projectId, worktreeReq.name, createOverrides, receipt.sessionId,
              prepared => creations.prepareWorktree(requestId, prepared));
          }
          catch (error) {
            const code = (error as { code?: string }).code;
            if (["NOT_A_GIT_REPO", "WORKTREE_NO_COMMITS", "INVALID_WORKTREE_NAME", "WORKTREE_BRANCH_EXISTS"].includes(code ?? "")) {
              creations.forgetUnstarted(requestId);
            }
            throw error;
          }
        } else {
          const saved = await registry.store.read({ namespace: projectId, id: receipt.sessionId });
          entry = await createEntry(projectId, saved ? receipt.sessionId : undefined, saved ? undefined : {
            projectId, sessionId: receipt.sessionId, persisted: false, updatedAt: receipt.createdAt,
            state: {
              messages: [],
              permissionMode: createOverrides?.permissionMode ?? config.permissionMode ?? "ask",
              ...(createOverrides?.permissionMode !== undefined ? { permissionModeSource: "local" as const } : {}),
            },
          }, {
            ...(createOverrides ?? {}),
            ...(worktree ? { worktree } : {}),
          });
        }
        creations.complete(requestId);
        return entry;
      })();
      opening.set(receipt.sessionId, initialize);
      try { return await initialize; }
      finally {
        opening.delete(receipt.sessionId);
        const remaining = (creatingProjects.get(projectId) ?? 1) - 1;
        if (remaining) creatingProjects.set(projectId, remaining);
        else creatingProjects.delete(projectId);
      }
    })();
    creatingRequests.set(requestId, { hash, work });
    try { return await work; } finally { creatingRequests.delete(requestId); }
  }

  async function createWorktreeSessionEntry(
    projectId: string,
    name?: string,
    runtimeOverrides?: SessionRuntimeOverrides,
    draftSessionId?: string,
    onPrepared?: (worktree: SessionWorktree) => void,
  ): Promise<Entry> {
    if (removingProjects.has(projectId)) return fail(409, "PROJECT_BUSY");
    const config = registry.configs.get(projectId);
    if (!config) return fail(404, "PROJECT_NOT_FOUND");
    if (!resolveEffectiveModel(config, runtimeOverrides).modelId) return fail(409, "MODEL_REQUIRED");
    const worktree = await createSessionWorktree({
      workspaceRoot: config.workspaceRoot,
      worktreeBaseDir: join(options.directory, "worktrees"),
      projectId,
      sessionId: draftSessionId ?? randomUUID(),
      name,
      onPrepared,
    });
    try {
      if (draftSessionId) await registry.setWorktree(draftSessionId, worktree);
      const entry = await createEntry(projectId, undefined, draftSessionId ? {
        projectId, sessionId: draftSessionId, persisted: false,
        state: {
          messages: [],
          permissionMode: runtimeOverrides?.permissionMode ?? config.permissionMode ?? "ask",
          ...(runtimeOverrides?.permissionMode !== undefined ? { permissionModeSource: "local" as const } : {}),
        },
      } : undefined, { ...runtimeOverrides, worktree });
      await registry.setWorktree(entry.chat.sessionId, worktree);
      changed(`session:${entry.chat.sessionId}`);
      return entry;
    } catch (error) {
      if (!draftSessionId) await removeSessionWorktree(worktree, { deleteBranch: true }).catch(() => undefined);
      throw error;
    }
  }

  async function resolveSessionWorktree(id: string): Promise<{
    readonly entry?: Entry;
    readonly projectId: string;
    readonly worktree?: SessionWorktree;
  } | undefined> {
    const entry = entries.get(id);
    const saved = entry ? undefined : await registry.find(id);
    const projectId = entry?.projectId ?? saved?.projectId;
    if (!projectId) return undefined;
    let worktree = registry.getWorktree(id) ?? entry?.chat.worktree;
    if (!worktree) {
      const archive = await registry.store.read({ namespace: projectId, id });
      worktree = parseSessionWorktree(archive?.data.metadata.alphacodeWorktree);
      if (worktree) await registry.setWorktree(id, worktree);
    }
    return { entry, projectId, worktree };
  }

  async function persistWorktreeUpdate(projectId: string, id: string, updated: SessionWorktree): Promise<void> {
    await registry.setWorktree(id, updated);
    const key = { namespace: projectId, id };
    const archive = await registry.store.read(key);
    if (archive && !archive.data.pending) {
      const nextMetadata = {
        ...archive.data.metadata,
        alphacodeWorktree: serializeSessionWorktree(updated),
      };
      await registry.store.compareAndSet(key, archive.revision, {
        ...archive.data,
        metadata: nextMetadata,
        updatedAt: new Date().toISOString(),
      }).catch(() => undefined);
    }
  }

  async function sessionWorktreeStatus(id: string): Promise<Response> {
    const resolved = await resolveSessionWorktree(id);
    if (!resolved) return fail(404, "SESSION_NOT_FOUND");
    if (!resolved.worktree) return fail(404, "WORKTREE_NOT_FOUND");
    const status = await inspectSessionWorktree(resolved.worktree);
    return Response.json({ worktree: resolved.worktree, status });
  }

  async function mergeSessionWorktreeEntry(id: string, body: Record<string, unknown>): Promise<Response> {
    if (managing.has(id)) return fail(409, "SESSION_BUSY");
    const entry = await open(id);
    if (removingProjects.has(entry.projectId)) return fail(409, "PROJECT_BUSY");
    if (entry.admission || entry.queue.length || entry.applyingPendingSettings || entry.chat.state.busy || entry.chat.state.settingsSaving || entry.chat.state.approval) {
      return fail(409, "SESSION_BUSY");
    }
    const resolved = await resolveSessionWorktree(id);
    const worktree = resolved?.worktree;
    if (!worktree) return fail(404, "WORKTREE_NOT_FOUND");
    if (body.commitMessage !== undefined && (typeof body.commitMessage !== "string" || body.commitMessage.length > 200)) {
      return fail(400, "INVALID_CONFIG");
    }
    if (body.cleanup !== undefined && typeof body.cleanup !== "boolean") {
      return fail(400, "INVALID_CONFIG");
    }
    const cleanupRequested = body.cleanup === true;
    const commitMessage = typeof body.commitMessage === "string" ? body.commitMessage : undefined;
    managing.add(id);
    changed(`session:${id}`);
    if (cleanupRequested) rewinding.add(id);
    try {
      const mergeResult = await mergeSessionWorktree(worktree, { commitMessage, cleanup: false });
      const now = new Date().toISOString();
      const priorState = snapshot(entry).state;
      let cleanedUp = false;
      let activeEntry = entry;
      if (cleanupRequested) {
        await entry.chat.close();
        entry.unsubscribe();
        entries.delete(id);
        sessionWakeups.clearSession(id);
        await removeSessionWorktree(worktree, { deleteBranch: true });
        cleanedUp = true;
      }
      const updated: SessionWorktree = {
        ...worktree,
        mergedAt: now,
        ...(cleanedUp ? { cleanedUpAt: now } : {}),
      };
      await persistWorktreeUpdate(entry.projectId, id, updated);
      if (cleanedUp) {
        const archive = await registry.store.read({ namespace: entry.projectId, id });
        if (archive) {
          activeEntry = await createEntry(entry.projectId, id);
        } else {
          activeEntry = await createEntry(entry.projectId, undefined, {
            projectId: entry.projectId,
            sessionId: id,
            updatedAt: entry.updatedAt,
            persisted: false,
            state: {
              messages: priorState.messages,
              permissionMode: priorState.permissionMode,
              lastRunStatus: priorState.lastRunStatus,
              notice: priorState.notice,
              error: priorState.error,
            },
          }, { worktree: updated });
        }
      }
      rewinding.delete(id);
      changed(`session:${id}`);
      const status = await inspectSessionWorktree(updated);
      return Response.json({
        worktree: updated,
        status,
        result: { ...mergeResult, cleanedUp },
        view: snapshot(activeEntry),
      });
    } finally {
      rewinding.delete(id);
      managing.delete(id);
      changed(`session:${id}`);
    }
  }

  async function cleanupSessionWorktreeEntry(id: string, body: Record<string, unknown>): Promise<Response> {
    if (managing.has(id)) return fail(409, "SESSION_BUSY");
    const entry = await open(id);
    if (removingProjects.has(entry.projectId)) return fail(409, "PROJECT_BUSY");
    if (entry.admission || entry.queue.length || entry.applyingPendingSettings || entry.chat.state.busy || entry.chat.state.settingsSaving || entry.chat.state.approval) {
      return fail(409, "SESSION_BUSY");
    }
    const resolved = await resolveSessionWorktree(id);
    const worktree = resolved?.worktree;
    if (!worktree) return fail(404, "WORKTREE_NOT_FOUND");
    if (body.deleteBranch !== undefined && typeof body.deleteBranch !== "boolean") {
      return fail(400, "INVALID_CONFIG");
    }
    const deleteBranch = body.deleteBranch !== false;
    managing.add(id);
    changed(`session:${id}`);
    rewinding.add(id);
    try {
      const priorState = snapshot(entry).state;
      await entry.chat.close();
      entry.unsubscribe();
      entries.delete(id);
      sessionWakeups.clearSession(id);
      await removeSessionWorktree(worktree, { deleteBranch });
      const updated: SessionWorktree = {
        ...worktree,
        cleanedUpAt: new Date().toISOString(),
      };
      await persistWorktreeUpdate(entry.projectId, id, updated);
      const archive = await registry.store.read({ namespace: entry.projectId, id });
      const reopened = archive
        ? await createEntry(entry.projectId, id)
        : await createEntry(entry.projectId, undefined, {
          projectId: entry.projectId,
          sessionId: id,
          updatedAt: entry.updatedAt,
          persisted: false,
          state: {
            messages: priorState.messages,
            permissionMode: priorState.permissionMode,
            lastRunStatus: priorState.lastRunStatus,
            notice: priorState.notice,
            error: priorState.error,
          },
        }, { worktree: updated });
      rewinding.delete(id);
      changed(`session:${id}`);
      const status = await inspectSessionWorktree(updated);
      return Response.json({
        worktree: updated,
        status,
        view: snapshot(reopened),
      });
    } finally {
      rewinding.delete(id);
      managing.delete(id);
      changed(`session:${id}`);
    }
  }

  async function clearContextCheckpoints(id: string, namespace: string) {
    const filename = `${options.databasePath}.context.db`;
    if (await Bun.file(filename).exists()) {
      const cache = createSqliteContextStore(filename);
      try { cache.remove(namespace, id); }
      finally { cache.close(); }
    }
  }

  async function forkSessionEntry(entry: Entry, body: Record<string, unknown>) {
    const id = entry.chat.sessionId;
    if (entry.admission || entry.queue.length || entry.applyingPendingSettings || entry.chat.state.busy || entry.chat.state.settingsSaving) {
      return fail(409, "SESSION_BUSY");
    }
    const projectId = entry.projectId;
    const saved = await registry.store.read({ namespace: projectId, id });
    if (!saved) {
      const fresh = await createEntry(projectId);
      return Response.json(snapshot(fresh), { status: 201 });
    }
    if (saved.data.pending) return fail(409, "SESSION_BUSY");
    let turns = [...saved.data.turns];
    if (typeof body.upToUserMessageId === "string" && body.upToUserMessageId.trim()) {
      const targetId = body.upToUserMessageId.trim();
      const idx = saved.data.turns.findIndex(turn => turn.messages.some(m => m.role === "user" && m.id === targetId));
      if (idx >= 0) turns = saved.data.turns.slice(0, idx + 1);
      else if (typeof body.turnCount === "number" && Number.isSafeInteger(body.turnCount) && body.turnCount >= 0) {
        turns = saved.data.turns.slice(0, Math.min(body.turnCount, saved.data.turns.length));
      }
    } else if (typeof body.turnCount === "number" && Number.isSafeInteger(body.turnCount) && body.turnCount >= 0) {
      turns = saved.data.turns.slice(0, Math.min(body.turnCount, saved.data.turns.length));
    }
    const newId = randomUUID();
    const now = new Date().toISOString();
    const customTitle = typeof body.title === "string" ? body.title.trim() : "";
    const forkTitle = customTitle
      ? displayText(customTitle, 200)
      : (saved.data.title ? displayText(`${saved.data.title} (fork)`, 200) : "");
    const nextMetadata = { ...saved.data.metadata };
    delete nextMetadata.alphacodeContext;
    delete nextMetadata.alphacodeWorktree;
    const forkedPlan = serializeSessionPlan(extractPlanFromTurns(turns));
    if (forkedPlan) nextMetadata.alphacodePlan = forkedPlan;
    else delete nextMetadata.alphacodePlan;
    const key = { namespace: projectId, id: newId };
    const baseData = {
      ...saved.data,
      id: newId,
      title: forkTitle,
      metadata: nextMetadata,
      createdAt: now,
      updatedAt: now,
      turns: [] as typeof turns,
      pending: null,
    };
    const created = await registry.store.create(key, baseData);
    let rev = created.revision;
    let currentTurns: typeof turns = [];
    for (const turn of turns) {
      // Advance 2 revisions per turn to satisfy adk-session's strict committedRevision >= prev + 2 invariant.
      const step1 = await registry.store.compareAndSet(key, rev, {
        ...baseData,
        turns: currentTurns,
      });
      if (!step1.applied) return fail(409, "SESSION_CONFLICT");
      rev = step1.revision;
      const committedRevision = rev + 1;
      currentTurns = [...currentTurns, { ...turn, committedRevision }];
      const step2 = await registry.store.compareAndSet(key, rev, {
        ...baseData,
        turns: currentTurns,
      });
      if (!step2.applied) return fail(409, "SESSION_CONFLICT");
      rev = step2.revision;
    }
    const forked = await createEntry(projectId, newId);
    return Response.json(snapshot(forked), { status: 201 });
  }

  async function sessionCheckpointsEntry(entry: Entry, searchParams: URLSearchParams) {
    const id = entry.chat.sessionId;
    const projectId = entry.projectId;
    const scope = { namespace: projectId, sessionId: id };
    const filename = checkpointDatabasePath(options.databasePath);
    const hasTurnParam = searchParams.has("turnIndex") || searchParams.has("beforeUserMessageId");
    let targetTurnIndex: number | undefined;
    if (hasTurnParam) {
      const saved = await registry.store.read({ namespace: projectId, id });
      if (!saved || saved.data.turns.length === 0) return fail(400, "NOTHING_TO_REWIND");
      const rawMessageId = searchParams.get("beforeUserMessageId")?.trim();
      const rawTurnIndex = searchParams.get("turnIndex")?.trim();
      let resolved = -1;
      if (rawMessageId) {
        resolved = saved.data.turns.findIndex(turn => turn.messages.some(m => m.role === "user" && m.id === rawMessageId));
      }
      if (resolved < 0 && rawTurnIndex !== undefined && /^\d+$/.test(rawTurnIndex)) {
        const parsed = Number.parseInt(rawTurnIndex, 10);
        if (Number.isSafeInteger(parsed) && parsed >= 0 && parsed < saved.data.turns.length) {
          resolved = parsed;
        }
      }
      if (resolved < 0) return fail(404, "MESSAGE_NOT_FOUND");
      targetTurnIndex = resolved;
    }

    if (!await Bun.file(filename).exists()) {
      return Response.json({
        turns: [],
        totalCheckpointedFiles: 0,
        ...(targetTurnIndex !== undefined
          ? { preview: { targetTurnIndex, files: [], totalFiles: 0, externallyModifiedCount: 0 } }
          : {}),
      });
    }

    const store = createSqliteFileCheckpointStore(filename);
    try {
      const summary = store.summarizeSession(scope);
      const preview = targetTurnIndex !== undefined
        ? await store.previewRewind(scope, entry.chat.workspaceRoot, targetTurnIndex)
        : undefined;
      return Response.json({ ...summary, ...(preview ? { preview } : {}) });
    } finally {
      store.close();
    }
  }

  async function rewindSessionEntry(entry: Entry, body: Record<string, unknown>) {
    const id = entry.chat.sessionId;
    if (managing.has(id) || entry.admission || entry.queue.length || entry.applyingPendingSettings || entry.chat.state.busy || entry.chat.state.settingsSaving) {
      return fail(409, "SESSION_BUSY");
    }
    const rawMode = body.mode;
    if (rawMode !== undefined && !isRewindMode(rawMode)) {
      return fail(400, "INVALID_CONFIG");
    }
    const mode = rawMode ?? "conversation";
    managing.add(id);
    changed(`session:${id}`);
    rewinding.add(id);
    try {
      const projectId = entry.projectId;
      const key = { namespace: projectId, id };
      const saved = await registry.store.read(key);
      if (!saved || saved.data.turns.length === 0) return fail(400, "NOTHING_TO_REWIND");
      if (saved.data.pending) return fail(409, "SESSION_BUSY");
      let targetTurnIndex = -1;
      if (typeof body.beforeUserMessageId === "string" && body.beforeUserMessageId.trim()) {
        const targetId = body.beforeUserMessageId.trim();
        targetTurnIndex = saved.data.turns.findIndex(turn => turn.messages.some(m => m.role === "user" && m.id === targetId));
      }
      if (targetTurnIndex < 0 && typeof body.turnIndex === "number" && Number.isSafeInteger(body.turnIndex)
        && body.turnIndex >= 0 && body.turnIndex < saved.data.turns.length) {
        targetTurnIndex = body.turnIndex;
      }
      if (targetTurnIndex < 0) return fail(404, "MESSAGE_NOT_FOUND");
      const targetTurn = saved.data.turns[targetTurnIndex];
      const firstUser = targetTurn?.messages.find(m => m.role === "user");
      const rewoundPrompt = mode === "code"
        ? ""
        : (firstUser?.role === "user" ? decodeUserInput(firstUser.content).text : "");
      const workspaceRoot = entry.chat.workspaceRoot;

      await entry.chat.close();
      entry.unsubscribe();
      entries.delete(id);

      if (mode === "conversation" || mode === "both") {
        const retainedTurns = saved.data.turns.slice(0, targetTurnIndex);
        const nextMetadata = { ...saved.data.metadata };
        delete nextMetadata.alphacodeContext;
        const rewoundPlan = serializeSessionPlan(extractPlanFromTurns(retainedTurns));
        if (rewoundPlan) nextMetadata.alphacodePlan = rewoundPlan;
        else delete nextMetadata.alphacodePlan;
        const updatedAt = new Date().toISOString();
        const cas = await registry.store.compareAndSet(key, saved.revision, {
          ...saved.data,
          metadata: nextMetadata,
          turns: retainedTurns,
          pending: null,
          updatedAt,
        });
        if (!cas.applied) return fail(409, "SESSION_CONFLICT");
        await clearContextCheckpoints(id, projectId);
      }

      let fileRestore: {
        readonly restored: readonly string[];
        readonly deleted: readonly string[];
        readonly unchanged: readonly string[];
        readonly skipped: readonly { readonly path: string; readonly reason: string }[];
      } | undefined;
      const checkpointFile = checkpointDatabasePath(options.databasePath);
      const checkpointScope = { namespace: projectId, sessionId: id };

      if (mode === "code" || mode === "both") {
        if (await Bun.file(checkpointFile).exists()) {
          const checkpoints = createSqliteFileCheckpointStore(checkpointFile);
          try {
            fileRestore = await checkpoints.restoreToBeforeTurn(checkpointScope, workspaceRoot, targetTurnIndex);
            checkpoints.pruneFromTurn(checkpointScope, targetTurnIndex);
          } finally {
            checkpoints.close();
          }
        } else {
          fileRestore = { restored: [], deleted: [], unchanged: [], skipped: [] };
        }
      } else if (await Bun.file(checkpointFile).exists()) {
        // Conversation-only rewind drops truncated future turn checkpoints so future turns do not collide.
        const checkpoints = createSqliteFileCheckpointStore(checkpointFile);
        try {
          checkpoints.pruneFromTurn(checkpointScope, targetTurnIndex);
        } finally {
          checkpoints.close();
        }
      }

      const reopened = await createEntry(projectId, id);
      rewinding.delete(id);
      changed(`session:${id}`);
      return Response.json({
        view: snapshot(reopened),
        rewoundPrompt,
        mode,
        ...(fileRestore ? { fileRestore } : {}),
      });
    } finally {
      rewinding.delete(id);
      managing.delete(id);
      changed(`session:${id}`);
    }
  }

  async function removeContext(id: string, namespace?: string) {
    const filename = `${options.databasePath}.context.db`;
    const scopes = namespace ? [namespace] : [...registry.configs.keys()];
    if (await Bun.file(filename).exists()) {
      const cache = createSqliteContextStore(filename);
      try { for (const scope of scopes) cache.remove(scope, id); }
      finally { cache.close(); }
    }
    const artifactFile = `${options.databasePath}.artifacts.db`;
    if (await Bun.file(artifactFile).exists()) {
      const artifacts = createSqliteArtifactStore(artifactFile);
      try { for (const scope of scopes) await artifacts.remove({ namespace: scope, sessionId: id }); }
      finally { artifacts.close(); }
    }
    const checkpointFile = checkpointDatabasePath(options.databasePath);
    if (await Bun.file(checkpointFile).exists()) {
      const checkpoints = createSqliteFileCheckpointStore(checkpointFile);
      try { for (const scope of scopes) checkpoints.removeSession({ namespace: scope, sessionId: id }); }
      finally { checkpoints.close(); }
    }
    await uploads.removeScope(sessionUploadScope(id));
  }

  async function removeProject(projectId: string) {
    if (removingProjects.has(projectId) || creatingProjects.has(projectId) || managing.size) return fail(409, "PROJECT_BUSY");
    const live = [...entries.values()].filter(entry => entry.projectId === projectId);
    if (live.some(entry => entry.admission || entry.queue.length || entry.requestId || entry.draining || entry.applyingPendingSettings
      || entry.chat.state.busy || entry.chat.state.closing || entry.chat.state.settingsSaving || entry.chat.state.approval)) return fail(409, "PROJECT_BUSY");
    removingProjects.add(projectId);
    try {
      creations.deleteProject(projectId);
      for (const entry of live) {
        await entry.chat.close();
        entry.unsubscribe();
        entries.delete(entry.chat.sessionId);
        sessionWakeups.clearSession(entry.chat.sessionId);
        changed(`session:${entry.chat.sessionId}`);
      }
      // Unregister only: local files, saved conversations and traces remain recoverable.
      await registry.unregister(projectId);
      changed();
      return Response.json({ ok: true });
    } finally {
      removingProjects.delete(projectId);
      // A failed removal can leave live sessions whose admission must be restored.
      for (const entry of entries.values()) if (entry.projectId === projectId) changed(`session:${entry.chat.sessionId}`);
    }
  }

  async function renameSession(id: string, request: Request) {
    const title = requiredString(await jsonBody(request), "title", 200).trim();
    if (displayText(title, 200) !== title) fail(400, "INVALID_TITLE");
    if (managing.has(id)) return fail(409, "SESSION_BUSY");
    await opening.get(id);
    if (managing.has(id)) return fail(409, "SESSION_BUSY");
    const entry = entries.get(id);
    if (entry) {
      if (removingProjects.has(entry.projectId)) fail(409, "PROJECT_BUSY");
      if (entry.chat.state.closing) return fail(409, "SESSION_BUSY");
      const setTitle = entry.chat.setTitle;
      if (!setTitle) return fail(409, "SESSION_BUSY");
      await setTitle.call(entry.chat, title);
      return Response.json({ session: snapshot(entry).session });
    }
    managing.add(id);
    try {
      await opening.get(id);
      const reopened = entries.get(id);
      if (reopened) {
        if (removingProjects.has(reopened.projectId)) fail(409, "PROJECT_BUSY");
        if (reopened.chat.state.closing) return fail(409, "SESSION_BUSY");
        const setTitle = reopened.chat.setTitle;
        if (!setTitle) return fail(409, "SESSION_BUSY");
        await setTitle.call(reopened.chat, title);
        return Response.json({ session: snapshot(reopened).session });
      }
      const found = await registry.find(id);
      if (!found) return fail(404, "SESSION_NOT_FOUND");
      if (removingProjects.has(found.projectId)) fail(409, "PROJECT_BUSY");
      const key = { namespace: found.projectId, id };
      const saved = await registry.store.read(key);
      if (!saved) return fail(404, "SESSION_NOT_FOUND");
      const updatedAt = new Date().toISOString();
      const result = await registry.store.compareAndSet(key, saved.revision, { ...saved.data, title, updatedAt });
      if (!result.applied) fail(409, "SESSION_CONFLICT");
      changed(`session:${id}`);
      const config = registry.configs.get(found.projectId);
      if (!config) return fail(404, "PROJECT_NOT_FOUND");
      return Response.json({ session: { id, projectId: found.projectId, workspaceRoot: config.workspaceRoot, title, titleStatus: "ready", createdAt: saved.data.createdAt, updatedAt,
        status: saved.data.turns.at(-1)?.historyStatus === "blocked" ? "blocked" : "ready", defaultContext: config.modelId.trim() ? modelContext(config.modelId, config.contextWindow) : undefined } });
    } finally { managing.delete(id); }
  }

  async function deleteSession(id: string) {
    if (managing.has(id)) return fail(409, "SESSION_BUSY");
    managing.add(id);
    changed(`session:${id}`);
    try {
      await opening.get(id);
      const entry = entries.get(id);
      const state = entry?.chat.state;
      if (entry && (entry.admission || entry.queue.length || entry.requestId || entry.draining || entry.applyingPendingSettings || state?.busy || state?.closing || state?.settingsSaving || state?.approval)) fail(409, "SESSION_BUSY");
      const found = await registry.find(id);
      const owner = entry?.projectId ?? found?.projectId;
      if (owner && removingProjects.has(owner)) fail(409, "PROJECT_BUSY");
      creations.deleteSession(id);
      if (!entry && !found) {
        await removeContext(id);
        return Response.json({ ok: true }); // Safe retry after a lost delete acknowledgement.
      }
      const projectId = entry?.projectId ?? found?.projectId;
      if (!projectId) return fail(404, "SESSION_NOT_FOUND");
      const key = { namespace: projectId, id };
      const worktreeToClean = registry.getWorktree(id) ?? entry?.chat.worktree;
      if (entry) {
        // Closing drains optional title writes before tombstoning the archive.
        await entry.chat.close();
        entry.unsubscribe();
        entries.delete(id);
        sessionWakeups.clearSession(id);
        changed(`session:${id}`);
      }
      const saved = await registry.store.read(key);
      if (!saved) {
        await removeContext(id, projectId);
        if (worktreeToClean) {
          await removeSessionWorktree(worktreeToClean, { deleteBranch: true }).catch(() => undefined);
          await registry.deleteWorktree(id);
        }
        return Response.json({ ok: true });
      }
      // Active runtimes were already rejected above via `entry` busy checks and closed if idle.
      // Any remaining `saved.data.pending` marker on disk is an orphaned crash/interruption marker
      // (the same state create-runtime self-heals on open) and must not trap the user from deleting
      // the session; revision CAS still guards against unexpected concurrent writes.
      const archiveWorktree = worktreeToClean ?? parseSessionWorktree(saved.data.metadata.alphacodeWorktree);
      const result = await registry.store.compareAndSet(key, saved.revision, null);
      if (!result.applied) fail(409, "SESSION_CONFLICT");
      changed(`session:${id}`);
      await removeContext(id, projectId);
      if (archiveWorktree) {
        await removeSessionWorktree(archiveWorktree, { deleteBranch: true }).catch(() => undefined);
        await registry.deleteWorktree(id);
      }
      return Response.json({ ok: true });
    } finally { managing.delete(id); changed(`session:${id}`); }
  }

  try {
    for (const [id, credential] of options.restore?.credentials ?? []) registry.credentials.set(id, credential);
    for (const saved of options.restore?.sessions ?? []) {
      const restore = { ...saved, state: { ...saved.state, messages: saved.state.messages.map(message => !message.tool ? message : { ...message, tool: { ...message.tool,
        startedAt: message.tool.startedAt === undefined ? undefined : message.tool.startedAt - performance.timeOrigin,
        finishedAt: message.tool.finishedAt === undefined ? undefined : message.tool.finishedAt - performance.timeOrigin,
      } }) } };
      const restoredEntry = await createEntry(saved.projectId, saved.persisted ? saved.sessionId : undefined, restore);
      if (saved.loops?.length) {
        sessionWakeups.restoreSessionLoops(restoredEntry.chat.sessionId, saved.loops);
      }
    }
    if (options.restore?.webEnabled && options.enableWeb) webDirectory = Promise.resolve(await options.enableWeb());
  } catch (error) {
    detachTrace();
    for (const entry of entries.values()) { entry.unsubscribe(); await entry.chat.close(); }
    await teamsService.close();
    await channelsService.close();
    await personalService.close();
    if (ownsVoiceService) await voiceService.close();
    await memoryService.close();
    searchIndex.clear();
    await registry.close();
    creations.close();
    if (!options.traces) await traces.close();
    throw error;
  }
  const server = Bun.serve({
    hostname: "127.0.0.1", port: options.port ?? 0, maxRequestBodySize: Math.max(maxRequestUploadBytes, 85 * 1024 * 1024),
    async fetch(request, serving) {
      operations++; lastActivity = Date.now();
      try {
        const response = await route(request, serving);
        response.headers.set("Cache-Control", "no-store");
        response.headers.set("X-Content-Type-Options", "nosniff");
        response.headers.set("Referrer-Policy", "no-referrer");
        if (!response.headers.has("Content-Security-Policy")) response.headers.set("Content-Security-Policy", "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data: blob:; frame-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
        return response;
      } catch (error) {
        const known = error as { status?: number; code?: string };
        if (!known.status) {
          console.error(`[server] ${request.method} ${new URL(request.url).pathname}`, error);
        }
        return Response.json({ code: known.status ? known.code : "SERVER_ERROR" }, { status: known.status ?? 500 });
      } finally { operations--; lastActivity = Date.now(); }
    },
  });
  const origin = `http://127.0.0.1:${server.port}`;
  const idleMs = options.idleMs ?? 60000;
  let usageBackfillTimer: ReturnType<typeof setTimeout> | undefined;
  let usageBackfillScheduled = false;
  const scheduleUsageBackfill = () => {
    if (usageBackfillScheduled) return;
    usageBackfillScheduled = true;
    usageBackfillTimer = setTimeout(() => {
      usageBackfillTimer = undefined;
      if (closed || stopping || updating) return;
      try { usageService.backfill(); } catch { /* Best-effort historical usage backfill. */ }
    }, 150);
    usageBackfillTimer.unref?.();
  };
  if (!updating) {
    scheduleUsageBackfill();
  }
  const settled = () => !operations && !opening.size && !running.size && !personalService.hasActiveWork() && !voiceService.hasActiveWork() && !teamsService.hasActiveWork() && !channelsService.hasActiveWork() && [...entries.values()].every(entry => {
    const state = entry.chat.state;
    const hasRunningBg = Boolean(state.backgroundTasks?.some(t => t.status === "running"));
    return !hasRunningBg && !entry.admission && !entry.queue.length && !entry.requestId && !entry.pendingSettings && !entry.applyingPendingSettings && !state.busy && !state.closing && !state.settingsSaving && !state.approval && state.titleStatus !== "pending" && state.canSend;
  });
  const idle = setInterval(() => {
    if (!closed && !stopping && !updating && !streams.size && !openTeamRoomClosers.size && settled() && !personalService.scheduler.hasPendingSchedules() && !sessionWakeups.hasPendingWork() && Date.now() - lastActivity >= idleMs) {
      void close().then(() => options.onIdle?.()).catch(() => { console.error("SERVER_IDLE_CLOSE_FAILED"); });
    }
  }, Math.min(idleMs, 1000));
  async function close() {
    if (closed) return;
    if (usageBackfillTimer) {
      clearTimeout(usageBackfillTimer);
      usageBackfillTimer = undefined;
    }
    personalService.scheduler.setSuspended(true);
    sessionWakeups.close();
    stopping ??= (async () => {
      while (operations > 0) await Bun.sleep(10);
      await Promise.all([...opening.values()].map(work => work.catch(() => undefined)));
      for (const entry of entries.values()) {
        entry.pendingSettings = undefined;
        for (const queued of [...entry.queue]) await interruptQueued(entry, queued.journal.requestId, true);
        await entry.chat.close();
      }
      await Promise.all([...running]);
      await teamsService.close();
    await channelsService.close();
      await personalService.close();
      if (ownsVoiceService) await voiceService.close();
      await memoryService.close();
      if (ownsBrowserStreams) browserStreams.closeAll();
      for (const entry of entries.values()) entry.unsubscribe();
      detachTrace();
      if (!options.traces) await traces.close();
      searchIndex.clear();
      await registry.close();
      usageService.close();
      creations.close();
      clearInterval(idle);
      for (const closeRoomStream of [...openTeamRoomClosers]) closeRoomStream();
      openTeamRoomClosers.clear();
      streams.close();
      await server.stop(true);
      closed = true;
    })().catch(error => { stopping = undefined; throw error; });
    return stopping;
  }
  async function prepareReload(): Promise<ServerHandoff | undefined> {
    if (closed || stopping || updating || !settled()) return undefined;
    // Freeze admission synchronously, before the first await. SSE connections
    // do not block this handoff; their clients reconnect to the same address.
    updating = true;
    personalService.scheduler.setSuspended(true);
    sessionWakeups.setSuspended(true);
    try {
      const sessions: SessionHandoff[] = [];
      for (const entry of entries.values()) {
        const state = snapshot(entry).state;
        const loops = sessionWakeups.exportSessionLoops(entry.chat.sessionId);
        sessions.push({ projectId: entry.projectId, sessionId: entry.chat.sessionId,
          createdAt: entry.createdAt,
          updatedAt: entry.updatedAt,
          persisted: Boolean(await registry.find(entry.chat.sessionId)),
          state: {
            messages: state.messages,
            permissionMode: state.permissionMode,
            ...(state.permissionModeSource ? { permissionModeSource: state.permissionModeSource } : {}),
            lastRunStatus: state.lastRunStatus,
            notice: state.notice,
            error: state.error,
          },
          ...(loops.length > 0 ? { loops } : {}) });
      }
      return { credentials: [...registry.credentials], sessions, webEnabled: Boolean(webDirectory) };
    } catch (error) { updating = false; personalService.scheduler.setSuspended(false); sessionWakeups.setSuspended(false); throw error; }
  }
  return { origin, token, instanceId, close, prepareReload,
    canReload: () => !closed && !stopping && !updating && settled(), resume: () => {
      updating = false;
      personalService.scheduler.setSuspended(false);
      sessionWakeups.setSuspended(false);
      scheduleUsageBackfill();
    } };
}
