import { randomUUID } from "node:crypto";
import { mkdir, realpath } from "node:fs/promises";
import { basename, join } from "node:path";
import { createAgent, type Agent, type Tool } from "@alpha/adk/core";
import { createContextManager } from "@alpha/context";
import { createSqliteContextStore } from "@alpha/context/sqlite";
import { createMemoryPlugin } from "@alpha/memory";
import { createSessionManager, createSessionPlugin, type Session, type SessionManager, type SessionStore } from "@alpha/session";
import { createSqliteSessionStore } from "@alpha/session/sqlite";
import { createTracePlugin } from "@alpha/trace";
import { createProvider, type CreateProviderOptions, type Credential, type LanguageModel } from "@alpha/provider";
import { getProviderApiKey } from "../auth-store";
import type { ProviderAdapterKind } from "../chat/contracts";
import type { AppConfig } from "../config";
import { defaultWorkspacePath, globalConfigDirectory, readGlobalConfig, type GlobalDefaults, type PersonalModelOverride } from "../global-config";
import type { MemoryService } from "../memory/service";
import { sessionNamespace, type RuntimeBrowserOptions } from "../runtime/create-runtime";
import { subscribeToAgent } from "../runtime/events";
import { restoreMessages } from "../runtime/history";
import type { RuntimeTrace } from "../runtime/trace-bridge";
import type { UploadStore } from "../uploads";
import { USAGE_SCOPE_PERSONAL, type UsageRecorder } from "../usage/contracts";
import type { createRegistry } from "../server/storage";
import {
  describeAlfiCliActivity,
  executeAlfiConnectorCli,
  executeAlfiTaskCli,
} from "../alfi-cli";
import { executeScheduleCli } from "../schedule-cli";
import { createVirtualCliTools, formatBuiltinSkillCatalog } from "../virtual-cli-agent";
import type {
  AlfiMessage,
  AlfiStateView,
  PersonalActiveTaskSummary,
  PersonalConnectorView,
  PersonalPendingConfirm,
  PersonalTaskRecord,
  PersonalTaskSessionView,
} from "./contracts";
import { createConnectorManager, isExternalWriteConnectorOp, type ConnectorManager } from "./connectors";
import { createPersonalDesktopSession, type PersonalDesktopSession } from "./desktop-session";
import { streamFastBrainTurn } from "./fast-brain";
import { createPersonalOrchestrator, type PersonalOrchestrator, type WorkerEventNotice, type WorkerTaskSessionSnapshot } from "./orchestrator";
import { createPersonalScheduler, type PersonalScheduler } from "./scheduler";
import { createPersonalStore, type PersonalStore } from "./store";

export const alfiNamespace = "personal:alfi";
export const alfiAgentKey = "alphacode-alfi-router-v1";

const timelineMetaKey = "timeline_v1";
const pendingContextMetaKey = "pending_context_v1";
const pendingConnectorConfirmsMetaKey = "pending_connector_confirms_v1";
const maxPersistedMessages = 200;

interface PendingConnectorAction {
  readonly confirm: PersonalPendingConfirm;
  readonly connectorId: string;
  readonly connectorName: string;
  readonly operation: string;
  readonly params: Record<string, unknown>;
}

interface PendingWorkerNotice {
  readonly kind: WorkerEventNotice["kind"];
  readonly taskId: string;
  readonly title: string;
  readonly scheduleName?: string;
  readonly outputRef?: string;
  readonly resultSummary?: string;
  readonly message: string;
}

interface InboundTurnItem {
  readonly id: string;
  readonly text: string;
  readonly voiceMode?: boolean;
  readonly slowBrainHandoff?: { readonly goal: string; readonly spokenAck: string };
  readonly workerNotices?: readonly PendingWorkerNotice[];
}

function parsePendingConnectorActions(raw: string | undefined): PendingConnectorAction[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as PendingConnectorAction[]) : [];
  } catch {
    return [];
  }
}

function parsePersistedMessages(raw: string | undefined): AlfiMessage[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: AlfiMessage[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const record = item as Record<string, unknown>;
      if (typeof record.id !== "string" || typeof record.text !== "string") continue;
      if (record.role !== "user" && record.role !== "assistant") continue;
      out.push({
        id: record.id,
        role: record.role,
        text: record.text,
        ...(typeof record.sourceId === "string" ? { sourceId: record.sourceId } : {}),
        ...(typeof record.createdAt === "string" ? { createdAt: record.createdAt } : {}),
      });
    }
    return out;
  } catch {
    return [];
  }
}

function splitAssistantBubbles(text: string, streaming = false): string[] {
  const lines = text.split(/\r?\n/);
  const parts: string[] = [];
  let current: string[] = [];
  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const isLastLine = i === lines.length - 1;
    if (!fenceChar) {
      const openFence = /^\s*(`{3,}|~{3,})/.exec(line);
      if (openFence?.[1]) {
        fenceChar = openFence[1][0] as "`" | "~";
        fenceLen = openFence[1].length;
        current.push(line);
        continue;
      }
      // Hide incomplete trailing "-" / "--" / "---" while streaming so <hr> never flashes before split.
      if (streaming && isLastLine && /^\s*-{1,3}$/.test(line)) {
        continue;
      }
      if (/^\s*---\s*$/.test(line)) {
        const flushed = current.join("\n").trim();
        if (flushed) parts.push(flushed);
        current = [];
        continue;
      }
      current.push(line);
    } else {
      const closePattern = fenceChar === "`"
        ? new RegExp(`^\\s*\`{${fenceLen},}\\s*$`)
        : new RegExp(`^\\s*~{${fenceLen},}\\s*$`);
      if (closePattern.test(line)) {
        fenceChar = null;
        fenceLen = 0;
      }
      current.push(line);
    }
  }

  const tail = current.join("\n").trim();
  if (tail) parts.push(tail);
  return parts;
}

function toolActivityLabel(name: string): string {
  switch (name) {
    case "readSkill": return "正在查阅能力手册";
    case "run_cli": return "正在处理";
    default: return "正在处理";
  }
}

function parsePendingContext(raw: string | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string" && item.trim().length > 0) : [];
  } catch {
    return [];
  }
}

function buildAlfiInstructions(connectedConnectors: readonly string[], skillCatalog: string): string {
  const connectorLine = connectedConnectors.length > 0
    ? `当前已启用的外部连接器：${connectedConnectors.join("、")}。用户问起这些外部服务的数据（如 GitHub / Notion / Linear / MCP）时通过 run_cli 执行 \`alphacode connector call ...\`（参数不明确时先 readSkill("connector")）；涉及对外发消息（如 Webhook）先简短确认。`
    : "当前尚未连接外部连接器；若用户想看 GitHub / Notion / Linear / 飞书 / MCP 等外部服务，提醒他点输入框左侧的连接器图标就能一键接上。";
  return [
    "你是 Alfi，用户的个人助理与 Super-agent Router。",
    "你的交互风格：像微信/iMessage 里的熟人一样自然、简短、利落、不官腔。绝不向用户展示任务 ID、worktree、JSON、权限模式、命令名或工具名等内部工程术语。",
    "表达节奏：短句直给，不要动辄写长篇大论或列表模板；如果一句话说完和补充说明分属两个自然停顿，可以用单独一行的 --- 分成两条连续气泡，像真人发两句微信一样自然。",
    "操作机制：你只拥有 2 个工具——`readSkill`（按需查阅内置命令手册）和 `run_cli`（在进程内执行单条受控 `alphacode <namespace> ...` 命令，无系统 Shell）。",
    "高频快捷命令（可直接调用 run_cli，无需先读手册）：",
    "- 查项目：`alphacode task projects`",
    "- 派新后台 Worker：`alphacode task dispatch --title \"<标题>\" --goal \"<目标>\" [--project <id>]`",
    "- 路由回已有后台会话（排队/运行中自动合并 batch，已结束自动复用原会话与分支续跑）：`alphacode task send <taskId> --goal \"<补充需求或后续指令>\"`",
    "- 执行用户明确确认：`alphacode task confirm <taskId> --choice <merge|keep|allow|deny|send|cancel> [--confirm-id <id>]`",
    ...(skillCatalog ? ["", skillCatalog] : []),
    "",
    "工作原则：",
    "1. 你自己不直接改代码、读大量文件或跑耗时命令；凡是需要写笔记/整理文档、深入排查项目、或修改代码的任务，立刻派给后台隔离 Worker，然后用一句简短自然的话告诉用户已经放后台处理了。",
    "2. **同主题路由复用优先**：如果用户是在追问、补充需求、继续改同一个分支/同一份文档/同一个排查主题，优先用 `alphacode task send <taskId> --goal \"...\"` 路由回对应已有任务（运行中或排队中会自动攒批合并，已结束会接着原会话继续跑），绝不要重复 `dispatch` 新开割裂会话；只有明确是另一件独立事项时才新建任务。",
    "3. 用户经常会像聊天一样连续发多条消息，你要把多条消息合并理解后自然回应，不必机械逐条复述。",
    "4. 简单闲聊、快速问答或轻量建议可以直接回复，不必强行派发任务。",
    "5. 当用户指定某个项目（或你不确定有哪些项目）时，先用 `alphacode task projects` 查到准确 projectId 再派发。",
    "6. 需要立即打断正在运行的后台方向用 `alphacode task steer`，停止或回查用 `cancel|recall|list`。",
    "7. 合并代码分支、执行红线命令、对外发消息等确认全部通过自然对话完成，绝不要让用户去「点按钮」；用户聊完后在消息里同意或拒绝时，直接执行 `alphacode task confirm`。",
    `8. ${connectorLine}`,
    "9. 定时巡检与习惯自动化：使用 `readSkill(\"schedule\")` 和 `alphacode schedule ...` 创建/修改/暂停/恢复/删除/立即执行定时任务，并提醒用户可在左侧边栏的「定时任务」模块管理。",
  ].join("\n");
}

function buildModelWithAdapter(
  modelId: string,
  adapter: ProviderAdapterKind,
  baseURL: string,
  apiKey: Credential,
  maxOutputTokens: number | undefined,
  providerOptions: CreateProviderOptions,
): LanguageModel {
  if (adapter === "anthropic-messages") {
    if ("none" in apiKey) throw Object.assign(new Error("CREDENTIAL_REQUIRED"), { status: 409, code: "CREDENTIAL_REQUIRED" });
    return createProvider({
      providers: {
        alfi: {
          adapter: "anthropic-messages",
          options: { baseURL, apiKey, maxOutputTokens: maxOutputTokens ?? 8192, streamIdleTimeoutMs: 120_000 },
          models: { main: { id: modelId } },
        },
      },
    }, providerOptions).use("alfi", "main");
  }
  if (adapter === "openai-responses") {
    return createProvider({
      providers: {
        alfi: {
          adapter: "openai-responses",
          options: { baseURL, apiKey, streamIdleTimeoutMs: 120_000 },
          models: { main: { id: modelId } },
        },
      },
    }, providerOptions).use("alfi", "main");
  }
  return createProvider({
    providers: {
      alfi: {
        adapter: "openai-completions",
        options: { baseURL, apiKey, streamIdleTimeoutMs: 120_000 },
        models: { main: { id: modelId } },
      },
    },
  }, providerOptions).use("alfi", "main");
}

async function buildModel(
  config: AppConfig,
  credential: string | undefined,
  configDir: string,
  override?: CreateProviderOptions,
): Promise<{ model: LanguageModel; adapter: ProviderAdapterKind; fingerprint: string }> {
  const providerOptions: CreateProviderOptions = override ?? {
    getEnv: name => name === config.apiKeyEnv && credential !== undefined ? credential : process.env[name],
  };

  if (config.providerId) {
    const { defaults } = await readGlobalConfig(configDir);
    const custom = defaults.providers?.[config.providerId];
    if (custom) {
      const matched = custom.models.find(item => item.id === config.modelId);
      let apiKey: Credential;
      if (custom.authKind === "none") {
        apiKey = { none: true };
      } else if (custom.authKind === "stored") {
        const storedKey = await getProviderApiKey(configDir, config.providerId);
        if (!storedKey) throw Object.assign(new Error("CREDENTIAL_REQUIRED"), { status: 409, code: "CREDENTIAL_REQUIRED" });
        apiKey = { value: storedKey };
      } else {
        apiKey = { env: custom.apiKeyEnv ?? config.apiKeyEnv };
      }
      const model = buildModelWithAdapter(
        config.modelId,
        custom.adapter,
        custom.baseURL,
        apiKey,
        matched?.maxOutputTokens ?? config.maxOutputTokens,
        providerOptions,
      );
      return {
        model,
        adapter: custom.adapter,
        fingerprint: `${custom.adapter}|${custom.baseURL}|${config.modelId}|${config.providerId}|${"value" in apiKey ? "stored" : custom.authKind}`,
      };
    }
  }

  const adapter: ProviderAdapterKind = config.adapter ?? "openai-completions";
  const apiKey: Credential = config.noAuth ? { none: true } : { env: config.apiKeyEnv };
  const model = buildModelWithAdapter(config.modelId, adapter, config.baseURL, apiKey, config.maxOutputTokens, providerOptions);
  return {
    model,
    adapter,
    fingerprint: `${adapter}|${config.baseURL}|${config.modelId}|${config.noAuth ? "none" : config.apiKeyEnv}`,
  };
}

export type FastVoiceTurnEvent =
  | { readonly type: "text-delta"; readonly text: string }
  | { readonly type: "handoff"; readonly goal: string }
  | { readonly type: "done"; readonly messageId: string; readonly text: string; readonly handedOff: boolean };

export interface PersonalService {
  readonly store: PersonalStore;
  readonly connectors: ConnectorManager;
  readonly scheduler: PersonalScheduler;
  readonly desktop: PersonalDesktopSession;
  listProjects(): readonly { readonly id: string; readonly name: string }[];
  getState(): Promise<AlfiStateView>;
  peekState(): AlfiStateView;
  sendMessage(input: string, requestId?: string, opts?: { readonly voiceMode?: boolean }): Promise<{ requestId: string; status: "accepted" }>;
  streamFastVoiceTurn(
    input: string,
    opts?: { readonly requestId?: string; readonly signal?: AbortSignal },
  ): AsyncIterable<FastVoiceTurnEvent>;
  warmupFastBrain?(): Promise<void>;
  confirm(taskId: string, confirmId: string, choice: string): Promise<AlfiStateView>;
  reconcileMerge(taskId: string): Promise<{ outcome: "completed" | "retry" | "unresolved" | "unchanged"; state: AlfiStateView }>;
  getTaskSession(taskId: string): Promise<PersonalTaskSessionView | undefined>;
  peekTaskSession(taskId: string): PersonalTaskSessionView | undefined;
  refreshTaskSessionMetadata(previous: PersonalTaskSessionView): PersonalTaskSessionView;
  pushNotice(text: string, contextSummary?: string): void;
  cancel(): void;
  invalidateModel(): void;
  hasActiveWork(): boolean;
  resolveWorkspaceRoots(): string[];
  close(): Promise<void>;
}

export function createPersonalService(options: {
  readonly instanceId: string;
  readonly databasePath: string;
  readonly directory: string;
  readonly configDirectory?: string;
  readonly registry: Awaited<ReturnType<typeof createRegistry>>;
  readonly memoryService?: MemoryService;
  readonly uploads?: UploadStore;
  readonly browser?: RuntimeBrowserOptions;
  readonly trace?: RuntimeTrace;
  readonly usage?: UsageRecorder;
  readonly providerOverride?: (config: AppConfig, credential?: string) => CreateProviderOptions | undefined;
  readonly connectorFetch?: typeof fetch;
  readonly workerNoticeBatchMs?: number;
  readonly onChanged: () => void;
  readonly onTaskChanged?: (taskId: string) => void;
}): PersonalService {
  const store = createPersonalStore(`${options.databasePath}.personal.db`);
  store.recoverInterrupted();

  let sessionStore: SessionStore | undefined;
  let sessionManager: SessionManager | undefined;
  let session: Session | undefined;
  let contextStore: ReturnType<typeof createSqliteContextStore> | undefined;
  let agent: Agent | undefined;
  let unsubscribeAgent: (() => void) | undefined;
  let initPromise: Promise<void> | undefined;
  let currentProjectId = "";
  let currentModelId = "";
  let currentWorkerModelId = "";
  let currentModelFingerprint = "";
  let personalWorkspaceRoot = "";
  let modelDirty = false;
  let fastModelDirty = false;
  let sequence = 0;
  let taskSequence = 0;
  let busy = false;
  let thinking = false;
  let closed = false;
  let closing: Promise<void> | undefined;
  const confirmations = new Map<string, Promise<AlfiStateView>>();
  const reconciliations = new Map<string, ReturnType<PersonalService["reconcileMerge"]>>();
  let lastError: string | undefined;
  let messages: AlfiMessage[] = parsePersistedMessages(store.getMeta(timelineMetaKey));
  let pendingContext: string[] = parsePendingContext(store.getMeta(pendingContextMetaKey));
  let pendingConnectorActions: PendingConnectorAction[] = parsePendingConnectorActions(store.getMeta(pendingConnectorConfirmsMetaKey));
  let connectorViews: PersonalConnectorView[] = [];
  let streamingBaseId: string | undefined;
  let streamingBubbleIds: string[] = [];
  let streamingRawText = "";
  let activityHint: string | undefined;
  let activeRun: Promise<void> | undefined;
  let drainTimer: ReturnType<typeof setTimeout> | undefined;
  let workerNoticeTimer: ReturnType<typeof setTimeout> | undefined;
  let runAbort: AbortController | undefined;
  let currentBatch: InboundTurnItem[] = [];
  let turnHasOutput = false;
  let supersededByBurst = false;
  let fastVoiceRuns = 0;
  let fastBrainCache: { readonly model: LanguageModel; readonly adapter: ProviderAdapterKind; readonly fingerprint: string } | undefined;
  let cachedTasksSnapshot: ReturnType<PersonalStore["listTasks"]> | undefined;
  let cachedTasksAt = 0;
  let deltaBumpTimer: ReturnType<typeof setTimeout> | undefined;
  let lastDeltaBumpAt = 0;
  const workerNoticeBatchMs = Math.max(0, options.workerNoticeBatchMs ?? 250);
  const pendingWorkerNotices: PendingWorkerNotice[] = [];
  const admittedRequests = new Set<string>();
  const inboundQueue: InboundTurnItem[] = [];

  function readCachedTasks(): ReturnType<PersonalStore["listTasks"]> {
    const now = Date.now();
    if (!cachedTasksSnapshot || now - cachedTasksAt > 1500) {
      cachedTasksSnapshot = store.listTasks({ limit: 20 });
      cachedTasksAt = now;
    }
    return cachedTasksSnapshot;
  }

  function invalidateTasksCache() {
    cachedTasksSnapshot = undefined;
    cachedTasksAt = 0;
  }

  function persistConnectorActions() {
    store.setMeta(pendingConnectorConfirmsMetaKey, JSON.stringify(pendingConnectorActions));
  }

  function clearStreamingState(removeMounted: boolean) {
    if (removeMounted && streamingBubbleIds.length > 0) {
      const idSet = new Set(streamingBubbleIds);
      messages = messages.filter(m => !idSet.has(m.id));
    }
    streamingBaseId = undefined;
    streamingBubbleIds = [];
    streamingRawText = "";
  }

  /** Replace currently mounted streaming bubbles in-place so mid-stream user follow-ups stay in chronological order. */
  function spliceStreamingBubbles(nextBubbles: AlfiMessage[]) {
    if (streamingBubbleIds.length === 0) {
      if (nextBubbles.length > 0) {
        messages = [...messages, ...nextBubbles];
      }
      return;
    }
    const idSet = new Set(streamingBubbleIds);
    const firstIndex = messages.findIndex(m => idSet.has(m.id));
    if (firstIndex < 0) {
      if (nextBubbles.length > 0) {
        messages = [...messages, ...nextBubbles];
      }
      return;
    }
    const before = messages.slice(0, firstIndex);
    const after = messages.slice(firstIndex).filter(m => !idSet.has(m.id));
    messages = [...before, ...nextBubbles, ...after];
  }

  const bump = (optionsForBump?: { readonly invalidateTasks?: boolean }) => {
    if (optionsForBump?.invalidateTasks !== false) {
      invalidateTasksCache();
    }
    if (deltaBumpTimer) {
      clearTimeout(deltaBumpTimer);
      deltaBumpTimer = undefined;
    }
    lastDeltaBumpAt = Date.now();
    sequence++;
    options.onChanged();
  };

  /** Coalesce rapid token-delta broadcasts so SSE doesn't re-serialize full history 50x/sec. */
  const bumpDelta = () => {
    const now = Date.now();
    if (now - lastDeltaBumpAt >= 60) {
      bump({ invalidateTasks: false });
      return;
    }
    if (deltaBumpTimer) return;
    deltaBumpTimer = setTimeout(() => {
      deltaBumpTimer = undefined;
      bump({ invalidateTasks: false });
    }, 60);
    deltaBumpTimer.unref?.();
  };

  const resolveConfigDir = () => options.configDirectory ?? globalConfigDirectory();

  let refreshConnectorsPromise: Promise<void> | undefined;
  function refreshConnectorViews() {
    refreshConnectorsPromise = connectors.listViews().then(views => {
      connectorViews = views;
      if (pendingConnectorActions.length > 0) {
        const activeIds = new Set(views.map(v => v.id));
        const filtered = pendingConnectorActions.filter(item => activeIds.has(item.connectorId));
        if (filtered.length !== pendingConnectorActions.length) {
          pendingConnectorActions = filtered;
          persistConnectorActions();
        }
      }
      bump();
    }).catch(() => undefined);
  }

  const connectors: ConnectorManager = createConnectorManager({
    store,
    configDirectory: resolveConfigDir,
    fetchImpl: options.connectorFetch,
    onChanged() {
      modelDirty = true;
      refreshConnectorViews();
    },
  });
  refreshConnectorViews();

  function persistTimeline() {
    const stable = messages
      .filter(msg => !msg.streaming && (msg.role === "user" || msg.role === "assistant") && msg.text.trim().length > 0)
      .slice(-maxPersistedMessages)
      .map(msg => ({
        id: msg.id,
        role: msg.role,
        text: msg.text,
        ...(msg.sourceId ? { sourceId: msg.sourceId } : {}),
        ...(msg.createdAt ? { createdAt: msg.createdAt } : {}),
      }));
    store.setMeta(timelineMetaKey, JSON.stringify(stable));
  }

  function pushPendingContext(note: string) {
    const cleaned = note.trim();
    if (!cleaned) return;
    pendingContext = [...pendingContext.slice(-9), cleaned];
    store.setMeta(pendingContextMetaKey, JSON.stringify(pendingContext));
  }

  function consumePendingContext(): string[] {
    if (pendingContext.length === 0) return [];
    const items = pendingContext;
    pendingContext = [];
    store.setMeta(pendingContextMetaKey, "[]");
    return items;
  }

  function appendSystemNotice(text: string, contextSummary?: string) {
    messages = [
      ...messages,
      {
        id: `alfi-notice:${randomUUID()}`,
        role: "assistant",
        text,
        createdAt: new Date().toISOString(),
      },
    ];
    persistTimeline();
    if (contextSummary) pushPendingContext(contextSummary);
    bump();
  }

  function findRegisteredProject(query: string): { projectId: string; config: AppConfig; credential?: string } | undefined {
    const exact = options.registry.configs.get(query);
    if (exact) {
      return { projectId: query, config: exact, credential: options.registry.credentials.get(query) };
    }
    const lower = query.trim().toLowerCase();
    for (const [id, config] of options.registry.configs.entries()) {
      const name = (config.projectName || basename(config.workspaceRoot)).toLowerCase();
      if (name === lower || config.workspaceRoot.toLowerCase() === lower) {
        return { projectId: id, config, credential: options.registry.credentials.get(id) };
      }
    }
    return undefined;
  }

  function applyPersonalModelOverride(
    base: AppConfig,
    override: PersonalModelOverride | undefined,
    envModelId: string | undefined,
    defaults: GlobalDefaults,
  ): AppConfig {
    const trimmedEnvModel = envModelId?.trim() || undefined;
    if (!override && !trimmedEnvModel) return base;

    const modelId = trimmedEnvModel ?? override?.modelId ?? base.modelId;
    const modelChanged = modelId !== base.modelId;
    const customProvider = override?.providerId ? defaults.providers?.[override.providerId] : undefined;
    const providerChanged = Boolean(customProvider && customProvider.id !== base.providerId);
    const preset = customProvider
      ? customProvider.models.find(item => item.id === modelId)
      : defaults.models?.find(item => item.id === modelId);

    const next: AppConfig = {
      ...base,
      modelId,
      ...(customProvider ? {
        providerId: customProvider.id,
        adapter: customProvider.adapter,
        baseURL: customProvider.baseURL,
        apiKeyEnv: customProvider.apiKeyEnv ?? base.apiKeyEnv,
        noAuth: customProvider.authKind === "none",
      } : {}),
    };

    if (override?.baseURL !== undefined) next.baseURL = override.baseURL;
    if (override?.apiKeyEnv !== undefined) next.apiKeyEnv = override.apiKeyEnv;
    if (override?.noAuth !== undefined) next.noAuth = override.noAuth;

    if (override?.reasoningEffort !== undefined) {
      next.reasoningEffort = override.reasoningEffort;
    } else if (preset?.reasoningEffort !== undefined) {
      next.reasoningEffort = preset.reasoningEffort;
    } else if (modelChanged) {
      delete next.reasoningEffort;
    }

    if (override?.contextWindow !== undefined) {
      next.contextWindow = override.contextWindow;
    } else if (preset?.contextWindow !== undefined) {
      next.contextWindow = preset.contextWindow;
    } else if (modelChanged || providerChanged) {
      delete next.contextWindow;
    }

    if (override?.maxOutputTokens !== undefined) {
      next.maxOutputTokens = override.maxOutputTokens;
    } else if (preset?.maxOutputTokens !== undefined) {
      next.maxOutputTokens = preset.maxOutputTokens;
    } else if (modelChanged || providerChanged) {
      delete next.maxOutputTokens;
    }

    return next;
  }

  async function resolveBaseConfig(
    projectId?: string,
    role?: "router" | "worker",
  ): Promise<{ projectId: string; config: AppConfig; credential?: string }> {
    const configDir = options.configDirectory ?? globalConfigDirectory();
    const { defaults, instructions, instructionsPath } = await readGlobalConfig(configDir);

    const finalize = (resolved: { projectId: string; config: AppConfig; credential?: string }) => {
      const hydrated: AppConfig = {
        ...resolved.config,
        ...(defaults.permissions ? { permissions: defaults.permissions } : {}),
        ...(defaults.plugins ? { plugins: defaults.plugins } : {}),
        ...(defaults.skills ? { skills: defaults.skills } : {}),
        ...(defaults.language ? { language: defaults.language } : {}),
        ...(instructions !== undefined ? { globalInstructions: instructions, globalInstructionsPath: instructionsPath } : {}),
      };
      if (!role) return { ...resolved, config: hydrated };
      const override = role === "router" ? defaults.personal?.routerModel : defaults.personal?.workerModel;
      const envModel = role === "router" ? process.env.ALPHACODE_ALFI_ROUTER_MODEL : process.env.ALPHACODE_ALFI_WORKER_MODEL;
      const config = applyPersonalModelOverride(hydrated, override, envModel, defaults);
      const endpointChanged = config.providerId !== hydrated.providerId
        || config.baseURL !== hydrated.baseURL
        || config.apiKeyEnv !== hydrated.apiKeyEnv
        || config.noAuth !== hydrated.noAuth;
      const result = {
        projectId: resolved.projectId,
        config,
        credential: endpointChanged ? undefined : resolved.credential,
      };
      if (!result.config.modelId.trim()) {
        throw Object.assign(new Error("MODEL_REQUIRED"), { status: 409, code: "MODEL_REQUIRED" });
      }
      return result;
    };

    const roleModelId = role === "router"
      ? (process.env.ALPHACODE_ALFI_ROUTER_MODEL?.trim() || defaults.personal?.routerModel?.modelId?.trim())
      : role === "worker"
        ? (process.env.ALPHACODE_ALFI_WORKER_MODEL?.trim() || defaults.personal?.workerModel?.modelId?.trim())
        : undefined;
    const latestConfiguredEntry = () => {
      const entries = [...options.registry.configs.entries()];
      for (let index = entries.length - 1; index >= 0; index -= 1) {
        const entry = entries[index];
        if (entry && entry[1].modelId.trim()) return entry;
      }
      return undefined;
    };

    if (projectId) {
      const matched = findRegisteredProject(projectId);
      if (matched) {
        if (matched.config.modelId.trim() || roleModelId) return finalize(matched);
        const envModelId = process.env.ADK_MODEL?.trim() || defaults.modelId?.trim();
        if (envModelId) {
          const customProvider = defaults.defaultProviderId ? defaults.providers?.[defaults.defaultProviderId] : undefined;
          return finalize({
            ...matched,
            config: {
              ...matched.config,
              modelId: envModelId,
              ...(customProvider ? { providerId: customProvider.id, adapter: customProvider.adapter, baseURL: customProvider.baseURL, noAuth: customProvider.authKind === "none" } : {}),
            },
          });
        }
        const fallbackEntry = latestConfiguredEntry();
        if (fallbackEntry) {
          const [sourceId, sourceConfig] = fallbackEntry;
          return finalize({
            projectId: matched.projectId,
            config: { ...sourceConfig, workspaceRoot: matched.config.workspaceRoot, projectName: matched.config.projectName },
            credential: options.registry.credentials.get(sourceId),
          });
        }
        throw Object.assign(new Error("MODEL_REQUIRED"), { status: 409, code: "MODEL_REQUIRED" });
      }
    }

    const rawWorkspace = defaultWorkspacePath(configDir, defaults);
    await mkdir(rawWorkspace, { recursive: true }).catch(() => undefined);
    const workspaceRoot = await realpath(rawWorkspace).catch(() => rawWorkspace);
    personalWorkspaceRoot = workspaceRoot;
    const defaultId = sessionNamespace(workspaceRoot);

    const existingDefault = options.registry.configs.get(defaultId);
    if (existingDefault && (existingDefault.modelId.trim() || roleModelId)) {
      return finalize({ projectId: defaultId, config: existingDefault, credential: options.registry.credentials.get(defaultId) });
    }

    const buildFromGlobalDefaults = (modelId: string): AppConfig => {
      const customProvider = defaults.defaultProviderId ? defaults.providers?.[defaults.defaultProviderId] : undefined;
      const auth = process.env.ADK_AUTH;
      return {
        workspaceRoot,
        databasePath: options.databasePath,
        configDirectory: configDir,
        modelId,
        providerId: customProvider?.id,
        adapter: customProvider?.adapter ?? "openai-completions",
        contextWindow: modelId === defaults.modelId ? defaults.contextWindow : undefined,
        maxOutputTokens: modelId === defaults.modelId ? defaults.maxOutputTokens : undefined,
        autoCompact: defaults.autoCompact,
        baseURL: customProvider?.baseURL ?? process.env.ADK_BASE_URL ?? defaults.baseURL ?? "https://api.openai.com/v1",
        apiKeyEnv: customProvider?.apiKeyEnv ?? process.env.ADK_API_KEY_ENV ?? defaults.apiKeyEnv ?? "OPENAI_API_KEY",
        noAuth: customProvider
          ? customProvider.authKind === "none"
          : auth
            ? auth === "none"
            : process.env.ADK_API_KEY_ENV !== undefined
              ? false
              : defaults.noAuth ?? false,
        permissionMode: "ask",
        permissions: defaults.permissions,
        plugins: defaults.plugins,
        skills: defaults.skills,
        language: defaults.language,
        memory: defaults.memory,
        traceEnabled: process.env.ALPHACODE_TRACE !== "0",
        globalInstructions: instructions,
        globalInstructionsPath: instructionsPath,
      };
    };

    // Inherit model & credentials from global defaults first, or from an existing registered
    // project without polluting the sidebar's project registry with an empty Default workspace.
    const envModelId = process.env.ADK_MODEL?.trim() || defaults.modelId?.trim();
    if (envModelId) {
      return finalize({ projectId: defaultId, config: buildFromGlobalDefaults(envModelId) });
    }

    const fallbackEntry = latestConfiguredEntry();
    if (fallbackEntry) {
      const [sourceId, sourceConfig] = fallbackEntry;
      return finalize({
        projectId: defaultId,
        config: { ...sourceConfig, workspaceRoot, projectName: undefined, permissionMode: "ask" },
        credential: options.registry.credentials.get(sourceId),
      });
    }

    if (roleModelId) {
      return finalize({ projectId: defaultId, config: buildFromGlobalDefaults(roleModelId) });
    }

    throw Object.assign(new Error("MODEL_REQUIRED"), { status: 409, code: "MODEL_REQUIRED" });
  }

  function fallbackAppendWorkerNotices(notices: readonly PendingWorkerNotice[]) {
    for (const item of notices) {
      const outputNote = item.outputRef ? `，产出：${basename(item.outputRef)}` : "";
      const summaryNote = item.resultSummary ? `\n任务总结：${item.resultSummary.slice(0, 800)}` : "";
      const messageText = item.scheduleName
        ? `定时巡检「${item.scheduleName}」：\n${item.message}`
        : item.message;
      appendSystemNotice(
        messageText,
        `[后台任务「${item.title}」状态更新为 ${item.kind}${outputNote}；已通知用户：${messageText.slice(0, 400)}${summaryNote}]`,
      );
    }
  }

  function flushWorkerNotices() {
    if (workerNoticeTimer) {
      clearTimeout(workerNoticeTimer);
      workerNoticeTimer = undefined;
    }
    if (pendingWorkerNotices.length === 0) return;
    const notices = pendingWorkerNotices.splice(0, pendingWorkerNotices.length);
    if (closed) {
      fallbackAppendWorkerNotices(notices);
      return;
    }
    inboundQueue.push({
      id: `worker-wakeup:${randomUUID()}`,
      text: "",
      workerNotices: notices,
    });
    bump();
    scheduleDrain(0);
  }

  function enqueueWorkerNotice(notice: PendingWorkerNotice) {
    if (closed) {
      fallbackAppendWorkerNotices([notice]);
      return;
    }
    pendingWorkerNotices.push(notice);
    if (notice.kind === "waiting_confirm" || workerNoticeBatchMs === 0) {
      flushWorkerNotices();
      return;
    }
    if (workerNoticeTimer) return;
    workerNoticeTimer = setTimeout(() => {
      workerNoticeTimer = undefined;
      flushWorkerNotices();
    }, workerNoticeBatchMs);
    workerNoticeTimer.unref?.();
    bump();
  }

  const schedulerRef: { current?: PersonalScheduler } = {};
  const orchestrator: PersonalOrchestrator = createPersonalOrchestrator({
    databasePath: options.databasePath,
    worktreeBaseDir: join(options.directory, "personal-worktrees"),
    registry: options.registry,
    store,
    resolveBaseConfig: (projectId?: string) => resolveBaseConfig(projectId, "worker"),
    providerOverride: options.providerOverride,
    trace: options.trace,
    usage: options.usage,
    memoryService: options.memoryService,
    uploads: options.uploads,
    browser: options.browser,
    resolveSchedules(projectId) {
      const currentScheduler = schedulerRef.current;
      if (!currentScheduler) return undefined;
      return {
        scheduler: currentScheduler,
        ...(projectId ? { projectId } : {}),
        listProjects: () => [...options.registry.configs.entries()].map(([id, cfg]) => ({
          id,
          name: cfg.projectName || basename(cfg.workspaceRoot),
        })),
        resolveProject: (query: string) => findRegisteredProject(query)?.projectId,
      };
    },
    onEvent(notice) {
      const scheduleOutcome = schedulerRef.current?.handleTaskEvent(notice);
      if (scheduleOutcome?.suppressNotice) {
        pushPendingContext(`[定时巡检「${scheduleOutcome.scheduleName ?? notice.task.title}」已完成，无新异常，已静默归档]`);
        bump();
        return;
      }
      enqueueWorkerNotice({
        kind: notice.kind,
        taskId: notice.task.id,
        title: notice.task.title,
        ...(scheduleOutcome?.matched ? { scheduleName: scheduleOutcome.scheduleName ?? notice.task.title } : {}),
        ...(notice.task.outputRef ? { outputRef: notice.task.outputRef } : {}),
        ...(notice.task.resultSummary ? { resultSummary: notice.task.resultSummary } : {}),
        message: notice.message,
      });
    },
    onChanged: bump,
    onTaskChanged(taskId) {
      taskSequence++;
      options.onTaskChanged?.(taskId);
    },
  });

  const scheduler = createPersonalScheduler({
    store,
    orchestrator,
    resolveProjectName(projectId) {
      if (!projectId) return undefined;
      const cfg = options.registry.configs.get(projectId);
      return cfg ? (cfg.projectName || basename(cfg.workspaceRoot)) : undefined;
    },
    onChanged: bump,
  });
  schedulerRef.current = scheduler;

  const desktopSession: PersonalDesktopSession = createPersonalDesktopSession({
    warmup: true,
    async resolveModel() {
      const resolved = await resolveBaseConfig(undefined, "router");
      const configDir = options.configDirectory ?? resolved.config.configDirectory ?? globalConfigDirectory();
      const built = await buildModel(
        resolved.config,
        resolved.credential,
        configDir,
        options.providerOverride?.(resolved.config, resolved.credential),
      );
      return { model: built.model, adapter: built.adapter, fingerprint: built.fingerprint };
    },
    async resolveCwd() {
      if (personalWorkspaceRoot) return personalWorkspaceRoot;
      const resolved = await resolveBaseConfig(undefined, "router");
      return resolved.config.workspaceRoot;
    },
    onUsage(usage) {
      options.usage?.record({
        id: `desktop:${randomUUID()}`,
        timestampMs: Date.now(),
        source: "personal",
        projectId: USAGE_SCOPE_PERSONAL,
        providerId: usage.providerId,
        modelId: usage.modelId,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        cacheReadTokens: usage.cacheReadTokens,
        cacheWriteTokens: usage.cacheWriteTokens,
      });
    },
    onStateChange() {
      // Desktop mode maintains its own independent state outside Alfi's chat timeline.
    },
  });

  function buildTools(): readonly Tool<undefined>[] {
    const allowedSkills = [
      "task",
      "schedule",
      "connector",
    ];
    return createVirtualCliTools({
      allowedSkills,
      onCommandStart: command => {
        activityHint = describeAlfiCliActivity(command);
        bump();
      },
      handlers: {
        task: args => executeAlfiTaskCli(args, {
          listProjects: () => ({
            projects: [...options.registry.configs.entries()].map(([projectId, config]) => ({
              projectId,
              name: config.projectName || basename(config.workspaceRoot),
              workspaceRoot: config.workspaceRoot,
            })),
            personalWorkspace: personalWorkspaceRoot || undefined,
          }),
          hasRegisteredProject: query => Boolean(findRegisteredProject(query)),
          dispatchTask: input => orchestrator.dispatchTask(input),
          routeToTask: (taskId, instruction) => orchestrator.routeToTask(taskId, instruction),
          listTasks: () => store.listTasks({ limit: 10 }).map(t => ({
            id: t.id,
            title: t.title,
            kind: t.kind,
            status: t.status,
            outputRef: t.outputRef,
            resultSummary: t.resultSummary?.slice(0, 160),
          })),
          steerTask: (taskId, instruction) => orchestrator.steerTask(taskId, instruction),
          cancelTask: taskId => orchestrator.cancelTask(taskId),
          recallObject: (id, recallOpts) => orchestrator.recallTaskDetail
            ? orchestrator.recallTaskDetail(id, recallOpts)
            : orchestrator.recallObject(id),
          listPendingConfirms: () => collectPendingConfirms(),
          resolvePendingConfirm: async (taskId, choice, explicitConfirmId) => {
            const pending = collectPendingConfirms();
            const matched = pending.find(item => item.taskId === taskId && (!explicitConfirmId || item.id === explicitConfirmId));
            if (!matched) return { ok: false, error: "PENDING_ACTION_NOT_FOUND", pending };
            return executePendingAction(matched.taskId, matched.id, choice);
          },
        }),
        schedule: args => executeScheduleCli(
          args,
          {
            list: async () => ({
              schedules: scheduler.listViews(),
              projects: [...options.registry.configs.entries()].map(([id, cfg]) => ({
                id,
                name: cfg.projectName || basename(cfg.workspaceRoot),
              })),
            }),
            create: async input => scheduler.create(input),
            update: async (id, patch) => scheduler.update(id, patch),
            remove: async id => scheduler.remove(id),
            runNow: async id => {
              const res = await scheduler.runNow(id);
              return {
                ok: res.ok,
                ...(res.code ? { code: res.code } : {}),
                ...(res.task ? { taskId: res.task.id } : {}),
                ...(res.schedule ? { schedule: res.schedule } : {}),
              };
            },
            resolveProject: async query => findRegisteredProject(query)?.projectId,
          },
          { sourceSessionId: "alfi", sourceSessionTitle: "Alfi" },
        ),
        connector: args => executeAlfiConnectorCli(args, {
          listConnectors: async () => {
            const views = await connectors.listViews();
            return {
              connectors: views.map(item => ({
                id: item.id,
                type: item.type,
                name: item.name,
                enabled: item.enabled,
                status: item.status,
                statusMessage: item.statusMessage,
              })),
            };
          },
          callConnector: async (connectorId, operation, params) => {
            const targetConnector = connectors.find(connectorId);
            if (targetConnector && targetConnector.enabled && isExternalWriteConnectorOp(targetConnector.type, operation)) {
              const confirmId = randomUUID();
              const taskId = `connector:${confirmId}`;
              const preview = typeof params.text === "string" ? params.text.trim().slice(0, 120) : "";
              const confirm: PersonalPendingConfirm = {
                id: confirmId,
                taskId,
                kind: "connector_confirm",
                prompt: preview
                  ? `准备通过「${targetConnector.name}」发送：「${preview}」，要发出去吗？`
                  : `准备通过「${targetConnector.name}」对外发送消息，确认要继续吗？`,
                options: [
                  { id: "send", label: "发出去", style: "primary" },
                  { id: "cancel", label: "先不发", style: "neutral" },
                ],
                createdAt: new Date().toISOString(),
              };
              pendingConnectorActions = [
                ...pendingConnectorActions,
                { confirm, connectorId: targetConnector.id, connectorName: targetConnector.name, operation, params },
              ];
              persistConnectorActions();
              bump();
              return JSON.stringify({
                ok: true,
                pendingConfirm: true,
                taskId,
                confirmId,
                connector: targetConnector.name,
                options: ["send", "cancel"],
                message: `已暂存待发内容，请直接在对话里简短询问用户是否发出去；用户同意后执行 \`alphacode task confirm ${taskId} --choice send --confirm-id ${confirmId}\`，不同意则传 --choice cancel。`,
              });
            }
            return connectors.call(connectorId, operation, params);
          },
        }),
      },
    });
  }

  async function resetAgentForReload() {
    unsubscribeAgent?.();
    unsubscribeAgent = undefined;
    await agent?.close().catch(() => undefined);
    agent = undefined;
    await session?.close().catch(() => undefined);
    session = undefined;
    await sessionManager?.close().catch(() => undefined);
    sessionManager = undefined;
    await sessionStore?.close().catch(() => undefined);
    sessionStore = undefined;
    contextStore?.close();
    contextStore = undefined;
    initPromise = undefined;
    currentModelFingerprint = "";
    fastBrainCache = undefined;
  }

  async function ensureFastBrainModel(): Promise<{
    readonly model: LanguageModel;
    readonly adapter: ProviderAdapterKind;
  }> {
    if (fastBrainCache && !fastModelDirty) {
      return { model: fastBrainCache.model, adapter: fastBrainCache.adapter };
    }
    const resolved = await resolveBaseConfig(undefined, "router");
    const workerResolved = await resolveBaseConfig(undefined, "worker").catch(() => undefined);
    currentProjectId = resolved.projectId;
    currentModelId = resolved.config.modelId;
    currentWorkerModelId = workerResolved?.config.modelId ?? resolved.config.modelId;
    const configDir = options.configDirectory ?? resolved.config.configDirectory ?? globalConfigDirectory();
    const built = await buildModel(
      resolved.config,
      resolved.credential,
      configDir,
      options.providerOverride?.(resolved.config, resolved.credential),
    );
    fastBrainCache = built;
    fastModelDirty = false;
    return { model: built.model, adapter: built.adapter };
  }

  async function ensureReady() {
    await orchestrator.ready();
    if (agent && session && !modelDirty) return;
    if (modelDirty && !busy) {
      modelDirty = false;
      const resolved = await resolveBaseConfig(undefined, "router");
      const workerResolved = await resolveBaseConfig(undefined, "worker").catch(() => undefined);
      const configDir = options.configDirectory ?? resolved.config.configDirectory ?? globalConfigDirectory();
      const built = await buildModel(
        resolved.config,
        resolved.credential,
        configDir,
        options.providerOverride?.(resolved.config, resolved.credential),
      );
      const connectorSig = connectors.getConnectedSummary().join("|");
      const nextFingerprint = `${built.fingerprint}#${connectorSig}`;
      if (agent && session && nextFingerprint === currentModelFingerprint) {
        currentModelId = resolved.config.modelId;
        currentWorkerModelId = workerResolved?.config.modelId ?? resolved.config.modelId;
        return;
      }
      await resetAgentForReload();
    }
    if (agent && session) return;
    initPromise ??= (async () => {
      const resolved = await resolveBaseConfig(undefined, "router");
      const workerResolved = await resolveBaseConfig(undefined, "worker").catch(() => undefined);
      currentProjectId = resolved.projectId;
      currentModelId = resolved.config.modelId;
      currentWorkerModelId = workerResolved?.config.modelId ?? resolved.config.modelId;

      let persistedSessionId = store.getMeta("alfiSessionId") ?? randomUUID();
      store.setMeta("alfiSessionId", persistedSessionId);

      sessionStore = await createSqliteSessionStore({ filename: options.databasePath });
      sessionManager = createSessionManager({ store: sessionStore, namespace: alfiNamespace, agentKey: alfiAgentKey });
      let existing = await sessionStore.read({ namespace: alfiNamespace, id: persistedSessionId }).catch(() => {
        persistedSessionId = randomUUID();
        store.setMeta("alfiSessionId", persistedSessionId);
        return undefined;
      });

      // Self-heal Alfi's persistent session if a prior crash/restart left `pending` or `blocked` history
      // (otherwise adk-session permanently rejects all future turns with RECOVERY_REQUIRED / HISTORY_BLOCKED).
      if (existing) {
        const isBlocked = existing.data.turns.some(turn => turn.historyStatus === "blocked");
        if (isBlocked) {
          persistedSessionId = randomUUID();
          store.setMeta("alfiSessionId", persistedSessionId);
          existing = undefined;
        } else if (existing.data.pending) {
          const casResult = await sessionStore.compareAndSet(
            { namespace: alfiNamespace, id: persistedSessionId },
            existing.revision,
            {
              ...existing.data,
              pending: null,
              updatedAt: new Date().toISOString(),
            },
          ).catch(() => ({ applied: false as const }));
          if (casResult.applied) {
            existing = await sessionStore.read({ namespace: alfiNamespace, id: persistedSessionId });
          } else {
            persistedSessionId = randomUUID();
            store.setMeta("alfiSessionId", persistedSessionId);
            existing = undefined;
          }
        }
      }

      session = existing
        ? await sessionManager.openSession(persistedSessionId)
        : await sessionManager.createSession({ id: persistedSessionId, title: "Alfi" });

      contextStore = createSqliteContextStore(`${options.databasePath}.context.db`);
      const contextManager = createContextManager({
        namespace: alfiNamespace,
        sessionId: session.id,
        store: contextStore,
        auto: true,
      });
      if (existing) await contextManager.load();

      const plugins = [
        createSessionPlugin({ session }),
        contextManager.plugin(),
      ];

      const memoryEnabled = Boolean(options.memoryService && await options.memoryService.isEnabled());
      if (memoryEnabled && options.memoryService) {
        const memPlugin = createMemoryPlugin({
          store: options.memoryService.store,
          readScopes: [{ type: "user", id: "default" }],
          writeMode: "readonly",
        });
        plugins.push(memPlugin.plugin);
      }

      if (options.usage) {
        plugins.push(options.usage.createPlugin({
          source: "personal",
          projectId: USAGE_SCOPE_PERSONAL,
          sessionId: session.id,
          getProviderId: () => resolved.config.providerId,
          getModelId: () => resolved.config.modelId,
        }));
      }

      if (options.trace) {
        plugins.push(createTracePlugin({
          service: options.trace.service,
          scope: { namespace: alfiNamespace, sessionId: session.id },
        }));
      }

      const configDir = options.configDirectory ?? resolved.config.configDirectory ?? globalConfigDirectory();
      const built = await buildModel(
        resolved.config,
        resolved.credential,
        configDir,
        options.providerOverride?.(resolved.config, resolved.credential),
      );
      const connectedSummary = connectors.getConnectedSummary();
      fastBrainCache = built;
      currentModelFingerprint = `${built.fingerprint}#${connectedSummary.join("|")}`;
      const skillCatalog = await formatBuiltinSkillCatalog([
        "task",
        "schedule",
        "connector",
      ]);

      agent = await createAgent({
        model: built.model,
        instructions: buildAlfiInstructions(connectedSummary, skillCatalog),
        tools: [...buildTools()],
        plugins,
        limits: { maxModelCalls: 12, maxToolCalls: 24 },
      });

      if (messages.length === 0) {
        const snapshotData = await session.getSnapshot();
        messages = restoreMessages(snapshotData.data).filter(msg => msg.role !== "tool");
        if (messages.length > 0) persistTimeline();
      }

      unsubscribeAgent = subscribeToAgent(agent, event => {
        if (event.type === "tool.start") {
          turnHasOutput = true;
          thinking = true;
          activityHint = toolActivityLabel(event.tool.name);
          bump();
        } else if (event.type === "tool.end") {
          thinking = true;
          activityHint = undefined;
          bump();
        } else if (event.type === "assistant.delta") {
          turnHasOutput = true;
          thinking = false;
          activityHint = undefined;
          streamingRawText += event.text;
          // Suppress Slow Brain silent acknowledgements (`[[SILENT]]`) token-by-token from the very first `[`
          // so partial prefixes like `[[SIL` never flash in UI or get spoken aloud by TTS.
          const trimmedUpper = streamingRawText.trimStart().toUpperCase();
          if (trimmedUpper.length > 0 && ("[[SILENT]]".startsWith(trimmedUpper) || /^\[\[SILENT\]\]\s*$/.test(trimmedUpper))) {
            return;
          }
          const parts = splitAssistantBubbles(streamingRawText, true);
          if (parts.length === 0) return;
          if (!streamingBaseId) {
            streamingBaseId = `stream:${randomUUID()}`;
          }
          const baseId = streamingBaseId;
          const existingById = new Map(messages.map(m => [m.id, m]));
          const now = new Date().toISOString();
          const nextBubbles: AlfiMessage[] = parts.map((part, idx) => {
            const id = idx === 0 ? baseId : `${baseId}:${idx}`;
            const prev = existingById.get(id);
            return {
              id,
              role: "assistant",
              text: part,
              streaming: idx === parts.length - 1,
              createdAt: prev?.createdAt ?? now,
            };
          });
          spliceStreamingBubbles(nextBubbles);
          streamingBubbleIds = nextBubbles.map(b => b.id);
          bumpDelta();
        } else if (event.type === "assistant.commit") {
          turnHasOutput = true;
          thinking = false;
          activityHint = undefined;
          const strippedSilent = event.text.replace(/\[\[SILENT\]\]/gi, "").trim();
          if (!strippedSilent) {
            clearStreamingState(true);
            bump();
            return;
          }
          const parts = splitAssistantBubbles(strippedSilent, false);
          const now = new Date().toISOString();
          if (streamingBubbleIds.length > 0 && streamingBaseId) {
            const baseId = streamingBaseId;
            const existingById = new Map(messages.map(m => [m.id, m]));
            const nextBubbles: AlfiMessage[] = parts.map((part, idx) => {
              const id = idx === 0 ? baseId : `${baseId}:${idx}`;
              const prev = existingById.get(id);
              return {
                id,
                sourceId: event.sourceId,
                role: "assistant",
                text: part,
                streaming: false,
                createdAt: prev?.createdAt ?? now,
              };
            });
            spliceStreamingBubbles(nextBubbles);
            clearStreamingState(false);
          } else {
            clearStreamingState(false);
            if (parts.length > 0) {
              const baseId = event.sourceId || `msg:${randomUUID()}`;
              messages = [
                ...messages,
                ...parts.map((part, idx) => ({
                  id: idx === 0 ? baseId : `${baseId}:${idx}`,
                  sourceId: event.sourceId,
                  role: "assistant" as const,
                  text: part,
                  streaming: false,
                  createdAt: now,
                })),
              ];
            }
          }
          persistTimeline();
          bump();
        }
      });
    })().catch(error => {
      initPromise = undefined;
      throw error;
    });
    await initPromise;
  }

  function collectPendingConfirms(): PersonalPendingConfirm[] {
    const tasks = store.listTasks({ limit: 20 });
    return [
      ...tasks.flatMap(task => task.status === "waiting_confirm" && task.pendingConfirm ? [task.pendingConfirm] : []),
      ...pendingConnectorActions.map(item => item.confirm),
    ];
  }

  async function executePendingAction(taskId: string, confirmId: string, choice: string): Promise<{ ok: boolean; replyText: string }> {
    const pendingConnector = pendingConnectorActions.find(
      item => item.confirm.taskId === taskId && item.confirm.id === confirmId,
    );
    if (pendingConnector) {
      pendingConnectorActions = pendingConnectorActions.filter(item => item.confirm.id !== confirmId);
      persistConnectorActions();
      bump();
      if (choice === "send") {
        const raw = await connectors.call(pendingConnector.connectorId, pendingConnector.operation, pendingConnector.params);
        const parsed = JSON.parse(raw) as { ok?: boolean; error?: string };
        const reply = parsed.ok
          ? `好，已经通过「${pendingConnector.connectorName}」发出去了。`
          : `发送失败了（${parsed.error ?? "未知错误"}）。`;
        return { ok: Boolean(parsed.ok), replyText: reply };
      }
      return { ok: true, replyText: "好，先不发。" };
    }

    const result = await orchestrator.resolveConfirm(taskId, confirmId, choice);
    if (result.ok && result.task?.status === "completed") scheduler.reconcileTask(result.task);
    bump();
    return { ok: result.ok, replyText: result.replyText };
  }

  function toTaskSummary(task: PersonalTaskRecord): PersonalActiveTaskSummary {
    const pendingInputCount = orchestrator.getPendingInputCount(task.id);
    return {
      id: task.id,
      title: task.title,
      kind: task.kind,
      status: task.status,
      ...(task.projectId ? { projectId: task.projectId } : {}),
      ...(task.outputRef ? { outputRef: task.outputRef } : {}),
      workerSessionId: task.workerSessionId,
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
      ...(task.resultSummary ? { resultSummary: task.resultSummary } : {}),
      ...(pendingInputCount > 0 ? { pendingInputCount } : {}),
    };
  }

  function toTaskSessionView(source: WorkerTaskSessionSnapshot): PersonalTaskSessionView {
    const { task } = source;
    return {
      instanceId: options.instanceId,
      sequence: taskSequence,
      task: {
        id: task.id,
        shortId: task.shortId,
        title: task.title,
        goal: task.goal,
        kind: task.kind,
        status: task.status,
        isolationMode: task.isolationMode,
        ...(task.projectId ? { projectId: task.projectId } : {}),
        workspaceRoot: task.workspaceRoot,
        ...(task.worktreePath ? { worktreePath: task.worktreePath } : {}),
        ...(task.worktreeBranch ? { worktreeBranch: task.worktreeBranch } : {}),
        workerSessionId: task.workerSessionId,
        ...(task.outputRef ? { outputRef: task.outputRef } : {}),
        ...(task.resultSummary ? { resultSummary: task.resultSummary } : {}),
        createdAt: task.createdAt,
        updatedAt: task.updatedAt,
        lastActivityAt: task.lastActivityAt,
      },
      busy: source.busy,
      phase: source.phase,
      status: source.status,
      ...(source.modelId ? { modelId: source.modelId } : {}),
      ...(source.modelActivity ? { modelActivity: source.modelActivity } : {}),
      ...(source.activeRunStartedAt !== undefined ? { activeRunStartedAt: source.activeRunStartedAt } : {}),
      messages: source.messages,
      ...(source.pendingInputCount > 0 ? { pendingInputCount: source.pendingInputCount } : {}),
      archived: source.archived,
      ...(source.error ? { error: source.error } : {}),
    };
  }

  function snapshot(): AlfiStateView {
    const tasks = readCachedTasks();
    const pendingConfirms = [
      ...tasks.flatMap(task => task.status === "waiting_confirm" && task.pendingConfirm ? [task.pendingConfirm] : []),
      ...pendingConnectorActions.map(item => item.confirm),
    ];
    const isActiveStatus = (status: PersonalTaskRecord["status"]) => (
      status === "queued" || status === "running" || status === "waiting_confirm"
    );
    const activeTasks = tasks
      .filter(task => isActiveStatus(task.status))
      .map(toTaskSummary);
    const finishedTasks = tasks
      .filter(task => !isActiveStatus(task.status))
      .map(toTaskSummary);
    const recentTasks = [...activeTasks, ...finishedTasks].slice(0, 12);
    return {
      instanceId: options.instanceId,
      sequence,
      sessionId: session?.id ?? store.getMeta("alfiSessionId") ?? "",
      projectId: currentProjectId,
      modelId: currentModelId,
      ...(currentWorkerModelId ? { workerModelId: currentWorkerModelId } : {}),
      busy,
      thinking,
      canSend: !closed,
      pendingInputCount: inboundQueue.length,
      ...(activityHint ? { activityHint } : {}),
      messages,
      pendingConfirms,
      activeTasks,
      recentTasks,
      mergeRecoveries: orchestrator.listMergeRecoveries(),
      connectors: connectorViews,
      schedules: scheduler.listViews(),
      ...(lastError ? { error: lastError } : {}),
    };
  }

  function scheduleDrain(delayMs = 0) {
    if (activeRun || closed) return;
    if (delayMs <= 0) {
      if (drainTimer) {
        clearTimeout(drainTimer);
        drainTimer = undefined;
      }
      startDrain();
      return;
    }
    if (drainTimer) clearTimeout(drainTimer);
    drainTimer = setTimeout(() => {
      drainTimer = undefined;
      startDrain();
    }, delayMs);
    drainTimer.unref?.();
  }

  function startDrain() {
    if (activeRun || closed) return;
    if (drainTimer) {
      clearTimeout(drainTimer);
      drainTimer = undefined;
    }
    const run = (async () => {
      try {
        while (!closed && inboundQueue.length > 0) {
          try {
            await ensureReady();
          } catch (error) {
            const code = (error as { code?: string } | undefined)?.code;
            lastError = code || (error instanceof Error ? error.message : String(error));
            const droppedNotices = inboundQueue.flatMap(item => item.workerNotices ?? []);
            inboundQueue.length = 0;
            if (droppedNotices.length > 0) fallbackAppendWorkerNotices(droppedNotices);
            break;
          }
          const activeAgent = agent;
          if (!activeAgent) {
            lastError = "MODEL_REQUIRED";
            const droppedNotices = inboundQueue.flatMap(item => item.workerNotices ?? []);
            inboundQueue.length = 0;
            if (droppedNotices.length > 0) fallbackAppendWorkerNotices(droppedNotices);
            break;
          }
          const batch = inboundQueue.splice(0, inboundQueue.length);
          const first = batch[0];
          if (!first) break;

          busy = true;
          thinking = true;
          currentBatch = batch;
          turnHasOutput = false;
          supersededByBurst = false;
          lastError = undefined;
          clearStreamingState(false);
          bump();

          const isVoiceBatch = batch.some(item => item.voiceMode);
          const handoffItems = batch.filter(item => item.slowBrainHandoff);
          const userItems = batch.filter(item => !item.workerNotices?.length);
          const wakeupNotices = batch.flatMap(item => item.workerNotices ?? []);
          const userBlock = userItems.length === 0
            ? ""
            : userItems.length === 1
              ? (userItems[0]?.text ?? "")
              : `[用户连续发了 ${userItems.length} 条消息，请合并理解后自然回复]\n${userItems.map((item, idx) => `${idx + 1}. ${item.text}`).join("\n")}`;
          const bgNotes = consumePendingContext();
          const openConfirms = collectPendingConfirms();
          const sections: string[] = [];
          if (handoffItems.length > 0) {
            const projects = [...options.registry.configs.entries()]
              .map(([id, cfg]) => `${cfg.projectName || basename(cfg.workspaceRoot)} (projectId=${id})`)
              .slice(0, 12);
            const activeBgTasks = readCachedTasks()
              .filter(task => task.status === "queued" || task.status === "running" || task.status === "waiting_confirm")
              .slice(0, 10)
              .map(task => `${task.title} [status=${task.status}, id=${task.id}]`);
            const handoffLines = handoffItems.map(item =>
              `- 执行目标：${item.slowBrainHandoff?.goal ?? item.text}（快脑已口头回复用户：「${item.slowBrainHandoff?.spokenAck ?? ""}」）`,
            );
            const slowVoiceLines = [
              "[慢脑后台协作模式（System 2）：实时语音快脑已经第一时间用口语安抚并接住了用户，现在请你静默执行实际操作（派后台 Worker、查连接器、查项目、处理确认、管定时任务/团队频道/记忆等）。]",
              ...handoffLines,
              "输出规则：",
              "1. 需要工具执行的立刻一步到位调用 `run_cli`（可用下方已给的 projectId 直接派单，省去多余查询）。",
              "2. 如果本次只是顺利派出了后台任务且快脑已经告诉用户已开始、没有新的实质结果要补充，请只输出 `[[SILENT]]`，避免重复开口打扰用户。",
              "3. 如果拿到了具体查询结果、需要用户确认、或执行遇到问题，请直接用 1-2 句极简口语中文汇报新结果（无 Markdown/代码/术语），开头前 3-10 字尽快断句。",
            ];
            if (projects.length > 0) {
              slowVoiceLines.push(`[当前可用项目] ${projects.join("；")}`);
            }
            if (activeBgTasks.length > 0) {
              slowVoiceLines.push(`[当前后台进行中任务] ${activeBgTasks.join("；")}`);
            }
            sections.push(slowVoiceLines.join("\n"));
          } else if (isVoiceBatch) {
            const projects = [...options.registry.configs.entries()]
              .map(([id, cfg]) => `${cfg.projectName || basename(cfg.workspaceRoot)} (projectId=${id})`)
              .slice(0, 12);
            const activeBgTasks = readCachedTasks()
              .filter(task => task.status === "queued" || task.status === "running" || task.status === "waiting_confirm")
              .slice(0, 10)
              .map(task => `${task.title} [status=${task.status}, id=${task.id}]`);
            const voiceLines = [
              "[实时语音通话模式：你正在和用户通电话。请直接脱口而出、极自然简短地用口语中文回复（1-3 句为主），开头第一个短句尽量控制在 3-10 字并尽快用逗号或句号断句（如“好呀，…”“我在呢，…”“明白，…”），以便语音第一时间出声；不要输出 Markdown、表格、代码块、列表或 URL；需要改代码/深入排查/写文档时，直接用下方已给的 projectId 一步调用 `alphacode task dispatch` 放到后台隔离 Worker，无需先查项目列表，派完立刻用一句轻松口语告知用户已开始，继续和用户聊天。]",
            ];
            if (projects.length > 0) {
              voiceLines.push(`[当前可用项目（派单可直接引用 projectId，省去查项目工具调用）] ${projects.join("；")}`);
            }
            if (activeBgTasks.length > 0) {
              voiceLines.push(`[当前后台进行中任务] ${activeBgTasks.join("；")}`);
            }
            sections.push(voiceLines.join("\n"));
          }
          if (wakeupNotices.length > 0) {
            const noticeLines = wakeupNotices.map((item, idx) => {
              const titleLabel = item.scheduleName ? `定时巡检「${item.scheduleName}」` : `「${item.title}」`;
              const outputPart = item.outputRef ? `，产出文件：[${basename(item.outputRef)}](${item.outputRef})` : "";
              const summaryPart = item.resultSummary ? `\n  详细结论：${item.resultSummary.slice(0, 800)}` : "";
              return `${idx + 1}. ${titleLabel} [kind=${item.kind}, taskId=${item.taskId}]${outputPart}\n  汇报内容：${item.message.slice(0, 800)}${summaryPart}`;
            });
            sections.push([
              `[后台任务进展汇报：共有 ${wakeupNotices.length} 项后台任务刚产生新进展，请你作为 Alfi 用自然简短的人话合并汇总告知用户]`,
              ...noticeLines,
              "汇报规则：",
              "1. 多项任务同时完成时合并成一条清晰的自然汇报，不要刷屏，不要暴露 taskId / JSON / 内部命令。",
              "2. 若有产出文件链接，保留可点击的 Markdown 链接；若包含 waiting_confirm，顺带用自然口语向用户确认是否执行（如合并分支/继续命令）。",
              "3. 若全部进展都无需打扰用户，只输出 `[[SILENT]]`。",
            ].join("\n"));
          }
          if (bgNotes.length > 0) {
            sections.push(`[系统同步：你刚才不在时发生的后台进展]\n${bgNotes.join("\n")}`);
          }
          if (handoffItems.length === 0 && !isVoiceBatch) {
            const recentForRouting = readCachedTasks().slice(0, 8);
            if (recentForRouting.length > 0) {
              const taskLines = recentForRouting.map(task => {
                const pending = orchestrator.getPendingInputCount(task.id);
                const pendingTag = pending > 0 ? `, pendingBatch=${pending}` : "";
                return `- id=${task.id}, title="${task.title}", kind=${task.kind}, status=${task.status}${pendingTag}`;
              });
              sections.push(`[近期后台会话（若用户本条消息属于同一主题的补充/追问/续改，请优先用 alphacode task send <taskId> --goal "..." 路由回对应会话做 batch 或续跑，不要另开新会话）]\n${taskLines.join("\n")}`);
            }
          }
          if (openConfirms.length > 0) {
            const lines = openConfirms.map(item =>
              `- kind=${item.kind}, taskId=${item.taskId}, confirmId=${item.id}, options=[${item.options.map(o => `${o.id}:${o.label}`).join(", ")}], prompt="${item.prompt}"`,
            );
            sections.push(`[当前待用户对话确认事项（若用户本条消息表达了同意/拒绝，直接通过 run_cli 执行 \`alphacode task confirm <taskId> --choice <optionId> --confirm-id <confirmId>\`；若用户只是追问细节，先如实回答并保留待确认）]\n${lines.join("\n")}`);
          }
          const promptInput = userBlock
            ? (sections.length > 0 ? `${sections.join("\n\n")}\n\n[用户最新消息]\n${userBlock}` : userBlock)
            : sections.join("\n\n");

          const abort = new AbortController();
          runAbort = abort;
          let wasSuperseded = false;
          let promptFailed = false;
          try {
            const turnRequestId = batch[batch.length - 1]?.id ?? randomUUID();
            const runResult = await activeAgent.prompt(promptInput, { requestId: turnRequestId, signal: abort.signal });
            if (!abort.signal.aborted && runResult.status !== "completed") {
              promptFailed = true;
            }
          } catch (error) {
            wasSuperseded = supersededByBurst;
            const code = (error as { code?: string } | undefined)?.code;
            if (!abort.signal.aborted && (code === "RECOVERY_REQUIRED" || code === "HISTORY_BLOCKED")) {
              // Self-heal quarantined/pending session on the fly and retry once cleanly.
              clearStreamingState(true);
              await resetAgentForReload();
              try {
                await ensureReady();
                const retryAgent = agent;
                if (retryAgent && !abort.signal.aborted) {
                  const retryResult = await retryAgent.prompt(promptInput, { requestId: randomUUID(), signal: abort.signal });
                  if (!abort.signal.aborted && retryResult.status !== "completed") {
                    promptFailed = true;
                  }
                } else {
                  promptFailed = true;
                }
              } catch (retryError) {
                promptFailed = true;
                if (!abort.signal.aborted) {
                  const retryCode = (retryError as { code?: string } | undefined)?.code;
                  lastError = retryCode || (retryError instanceof Error ? retryError.message : String(retryError));
                }
                clearStreamingState(true);
              }
            } else {
              promptFailed = !wasSuperseded;
              if (!abort.signal.aborted) {
                lastError = code || (error instanceof Error ? error.message : String(error));
              }
              clearStreamingState(true);
            }
          } finally {
            if (runAbort === abort) runAbort = undefined;
            thinking = false;
            currentBatch = [];
            turnHasOutput = false;
            supersededByBurst = false;
            persistTimeline();
          }
          if (promptFailed && wakeupNotices.length > 0 && !wasSuperseded) {
            fallbackAppendWorkerNotices(wakeupNotices);
          }
          if (abort.signal.aborted && !wasSuperseded) break;
        }
      } finally {
        busy = false;
        thinking = false;
        activityHint = undefined;
        currentBatch = [];
        turnHasOutput = false;
        supersededByBurst = false;
        clearStreamingState(true);
        persistTimeline();
        bump();
      }
    })();
    activeRun = run;
    void run.finally(() => {
      if (activeRun === run) activeRun = undefined;
      if (!closed && inboundQueue.length > 0) {
        scheduleDrain(0);
      }
    });
  }

  return {
    store,
    connectors,
    scheduler,
    desktop: desktopSession,

    listProjects() {
      return [...options.registry.configs.entries()].map(([id, config]) => ({
        id,
        name: config.projectName || basename(config.workspaceRoot),
      }));
    },

    async getState() {
      await refreshConnectorsPromise?.catch(() => undefined);
      await ensureReady();
      return snapshot();
    },

    peekState() {
      return snapshot();
    },

    async sendMessage(input, requestId, sendOpts) {
      const trimmed = input.trim();
      if (!trimmed) throw Object.assign(new Error("INVALID_INPUT"), { status: 400, code: "INVALID_INPUT" });
      await ensureReady();
      const id = requestId?.trim() || randomUUID();
      if (admittedRequests.has(id)) return { requestId: id, status: "accepted" };
      admittedRequests.add(id);

      lastError = undefined;
      messages = [...messages, { id: `user:${id}`, role: "user", text: trimmed, createdAt: new Date().toISOString() }];
      const voiceMode = Boolean(sendOpts?.voiceMode);

      // True pre-TTFT steering: if Alfi hasn't emitted any text or tool call yet for
      // the in-flight message, re-coalesce the previous batch + this new follow-up into
      // one unified turn instead of producing a stale reply.
      if (busy && !turnHasOutput && currentBatch.length > 0 && runAbort) {
        inboundQueue.unshift(...currentBatch);
        inboundQueue.push({ id, text: trimmed, ...(voiceMode ? { voiceMode: true } : {}) });
        currentBatch = [];
        supersededByBurst = true;
        runAbort.abort();
      } else {
        inboundQueue.push({ id, text: trimmed, ...(voiceMode ? { voiceMode: true } : {}) });
      }

      persistTimeline();
      bump();

      // Voice turns dispatch with zero debounce so speech-to-reply feels immediate;
      // typed chat keeps a brief 90ms burst window to coalesce rapid consecutive bubbles.
      scheduleDrain(activeRun || voiceMode ? 0 : 90);
      return { requestId: id, status: "accepted" };
    },

    async warmupFastBrain() {
      if (closed) return;
      await ensureFastBrainModel().catch(() => undefined);
    },

    async *streamFastVoiceTurn(input, turnOpts = {}) {
      const trimmed = input.trim();
      if (!trimmed) throw Object.assign(new Error("INVALID_INPUT"), { status: 400, code: "INVALID_INPUT" });
      if (closed) throw Object.assign(new Error("PERSONAL_SERVICE_CLOSED"), { status: 503, code: "PERSONAL_SERVICE_CLOSED" });

      const requestId = turnOpts.requestId?.trim() || randomUUID();
      const assistantMessageId = `fast-voice:${requestId}`;
      const signal = turnOpts.signal;

      // Capture compact live context snapshot BEFORE appending the new user bubble so history stays clean.
      const priorMessages = messages.slice(-10);
      const liveTasks = readCachedTasks()
        .filter(task => task.status === "queued" || task.status === "running" || task.status === "waiting_confirm")
        .slice(0, 6)
        .map(task => ({ id: task.id, title: task.title, status: task.status }));
      const openConfirms = collectPendingConfirms();
      const projects = [...options.registry.configs.entries()].map(([id, cfg]) => ({
        id,
        name: cfg.projectName || basename(cfg.workspaceRoot),
      }));
      const connectedConnectors = connectors.getConnectedSummary();

      const { model, adapter } = await ensureFastBrainModel();
      if (signal?.aborted) {
        throw Object.assign(new Error("VOICE_ABORTED"), { status: 499, code: "VOICE_ABORTED" });
      }

      lastError = undefined;
      admittedRequests.add(requestId);
      const userCreatedAt = new Date().toISOString();
      messages = [...messages, { id: `user:${requestId}`, role: "user", text: trimmed, createdAt: userCreatedAt }];
      // Lightweight state bump for chat log without stalling the fast brain stream.
      bump({ invalidateTasks: false });

      fastVoiceRuns++;
      let spokenText = "";
      let handoffGoal: string | undefined;
      try {
        for await (const event of streamFastBrainTurn({
          model,
          adapter,
          userText: trimmed,
          onUsage: usage => {
            options.usage?.record({
              id: `voice:${randomUUID()}`,
              timestampMs: Date.now(),
              source: "voice",
              projectId: USAGE_SCOPE_PERSONAL,
              sessionId: session?.id,
              providerId: model.provider,
              modelId: model.modelId,
              inputTokens: usage.inputTokens,
              outputTokens: usage.outputTokens,
              cacheReadTokens: usage.cacheReadTokens,
              cacheWriteTokens: usage.cacheWriteTokens,
            });
          },
          context: {
            recentMessages: priorMessages,
            projects,
            activeTasks: liveTasks,
            pendingConfirms: openConfirms,
            connectedConnectors,
          },
          signal,
        })) {
          if (event.type === "text-delta") {
            spokenText += event.text;
            yield event;
          } else if (event.type === "done") {
            spokenText = event.spokenText || spokenText.trim();
            handoffGoal = event.handoffGoal;
          }
        }
      } finally {
        fastVoiceRuns = Math.max(0, fastVoiceRuns - 1);
      }

      const finalSpoken = spokenText.trim();
      if (finalSpoken) {
        messages = [
          ...messages,
          {
            id: assistantMessageId,
            role: "assistant",
            text: finalSpoken,
            streaming: false,
            createdAt: new Date().toISOString(),
          },
        ];
      }

      if (handoffGoal) {
        yield { type: "handoff", goal: handoffGoal };
        // Hand off actual tool/agent execution asynchronously to System 2 (Slow Brain)
        // without blocking the live voice call or forcing the user to wait in silence.
        inboundQueue.push({
          id: `handoff:${requestId}`,
          text: trimmed,
          voiceMode: true,
          slowBrainHandoff: { goal: handoffGoal, spokenAck: finalSpoken },
        });
        scheduleDrain(0);
      } else if (finalSpoken) {
        // Keep Slow Brain aware of pure Fast Brain voice exchanges for seamless continuity.
        pushPendingContext(`[语音快脑对话] 用户说：「${trimmed.slice(0, 160)}」；你已口头回复：「${finalSpoken.slice(0, 160)}」`);
      }

      persistTimeline();
      bump({ invalidateTasks: false });

      yield {
        type: "done",
        messageId: assistantMessageId,
        text: finalSpoken,
        handedOff: Boolean(handoffGoal),
      };
    },

    confirm(taskId, confirmId, choice) {
      if (closed) return Promise.reject(new Error("PERSONAL_SERVICE_CLOSED"));
      const key = JSON.stringify([taskId, confirmId, choice]);
      const existing = confirmations.get(key);
      if (existing) return existing;
      const pending = (async () => {
        await ensureReady();
        if (closed) throw new Error("PERSONAL_SERVICE_CLOSED");
        const matched = collectPendingConfirms().find(item => item.taskId === taskId && item.id === confirmId);
        const chosen = matched?.options.find(opt => opt.id === choice);
        if (chosen) {
          messages = [...messages, { id: `confirm-user:${randomUUID()}`, role: "user", text: chosen.label, createdAt: new Date().toISOString() }];
        }
        const outcome = await executePendingAction(taskId, confirmId, choice);
        appendSystemNotice(
          outcome.replyText,
          `[用户对确认项 ${taskId} 选择了「${chosen?.label ?? choice}」，结果：${outcome.replyText}]`,
        );
        return snapshot();
      })().finally(() => { confirmations.delete(key); });
      confirmations.set(key, pending);
      return pending;
    },

    reconcileMerge(taskId) {
      if (closed) return Promise.reject(Object.assign(new Error("PERSONAL_SERVICE_CLOSED"), { status: 503, code: "PERSONAL_SERVICE_CLOSED" }));
      const existing = reconciliations.get(taskId);
      if (existing) return existing;
      const hadJournal = store.listMergeJournals().some(entry => entry.taskId === taskId);
      const pending = orchestrator.reconcileMerge(taskId).then(task => {
        const unresolved = store.listMergeJournals().some(entry => entry.taskId === taskId);
        const outcome: Awaited<ReturnType<PersonalService["reconcileMerge"]>>["outcome"] = !hadJournal ? "unchanged" : unresolved ? "unresolved" : task.status === "completed" ? "completed" : "retry";
        if (hadJournal) {
          scheduler.reconcileTask(task);
          const retained = task.worktreePath ? `\n保留工作区：${task.worktreePath}${task.worktreeBranch ? `\n任务分支：${task.worktreeBranch}` : ""}` : "";
          appendSystemNotice(`「${task.title}」合并重新对账：${task.resultSummary ?? task.status}${retained}`);
        }
        return { outcome, state: snapshot() };
      }).finally(() => { reconciliations.delete(taskId); });
      reconciliations.set(taskId, pending);
      return pending;
    },

    async getTaskSession(taskId) {
      await orchestrator.ready();
      const found = await orchestrator.getTaskSession(taskId);
      return found ? toTaskSessionView(found) : undefined;
    },

    peekTaskSession(taskId) {
      const found = orchestrator.peekTaskSession(taskId);
      return found ? toTaskSessionView(found) : undefined;
    },

    refreshTaskSessionMetadata(previous) {
      const latest = store.getTask(previous.task.id);
      if (!latest) return previous;
      return toTaskSessionView({
        task: latest,
        busy: false,
        phase: "idle",
        status: latest.status,
        modelId: previous.modelId,
        messages: previous.messages,
        pendingInputCount: orchestrator.getPendingInputCount(latest.id),
        archived: previous.archived,
        error: previous.error,
      });
    },

    pushNotice(text: string, contextSummary?: string) {
      appendSystemNotice(text, contextSummary);
    },

    cancel() {
      if (drainTimer) {
        clearTimeout(drainTimer);
        drainTimer = undefined;
      }
      inboundQueue.length = 0;
      thinking = false;
      activityHint = undefined;
      runAbort?.abort();
      bump();
    },

    invalidateModel() {
      modelDirty = true;
      fastModelDirty = true;
      fastBrainCache = undefined;
      desktopSession.invalidateModel();
      bump();
    },

    hasActiveWork() {
      return busy || desktopSession.isBusy() || fastVoiceRuns > 0 || Boolean(drainTimer) || Boolean(workerNoticeTimer) || pendingWorkerNotices.length > 0 || inboundQueue.length > 0 || confirmations.size > 0 || reconciliations.size > 0 || scheduler.hasRunningSchedules() || orchestrator.hasActiveWork();
    },

    resolveWorkspaceRoots() {
      const roots = new Set<string>();
      for (const config of options.registry.configs.values()) {
        roots.add(config.workspaceRoot);
      }
      if (personalWorkspaceRoot) roots.add(personalWorkspaceRoot);
      for (const task of store.listTasks({ limit: 20 })) {
        if (task.worktreePath) roots.add(task.worktreePath);
        if (task.workspaceRoot) roots.add(task.workspaceRoot);
      }
      return [...roots];
    },

    close() {
      if (closing) return closing;
      closed = true;
      if (drainTimer) {
        clearTimeout(drainTimer);
        drainTimer = undefined;
      }
      if (workerNoticeTimer) {
        clearTimeout(workerNoticeTimer);
        workerNoticeTimer = undefined;
      }
      if (deltaBumpTimer) {
        clearTimeout(deltaBumpTimer);
        deltaBumpTimer = undefined;
      }
      const leftoverNotices = [
        ...pendingWorkerNotices.splice(0, pendingWorkerNotices.length),
        ...inboundQueue.flatMap(item => item.workerNotices ?? []),
      ];
      inboundQueue.length = 0;
      if (leftoverNotices.length > 0) {
        fallbackAppendWorkerNotices(leftoverNotices);
      }
      runAbort?.abort();
      closing = (async () => {
        await scheduler.close();
        await desktopSession.close();
        await activeRun?.catch(() => undefined);
        await orchestrator.close();
        // Include the HTTP confirmation's timeline writes and snapshot, not
        // only the underlying Git operation, before closing SQLite.
        await Promise.allSettled([...confirmations.values()]);
        await Promise.allSettled([...reconciliations.values()]);
        await resetAgentForReload();
        store.close();
      })();
      return closing;
    },
  };
}
