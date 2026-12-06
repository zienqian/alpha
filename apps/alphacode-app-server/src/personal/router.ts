import { randomUUID } from "node:crypto";
import { mkdir, realpath } from "node:fs/promises";
import { basename, join } from "node:path";
import { createAgent, type Agent, type JsonObject, type Tool, type ToolInfo } from "@alpha/adk/core";
import { createContextManager } from "@alpha/adk-context";
import { createSqliteContextStore } from "@alpha/adk-context/sqlite";
import { createMemoryPlugin } from "@alpha/adk-memory";
import { createSessionManager, createSessionPlugin, type Session, type SessionManager, type SessionStore } from "@alpha/adk-session";
import { createSqliteSessionStore } from "@alpha/adk-session/sqlite";
import { createTracePlugin } from "@alpha/adk-trace";
import { createProvider, type CreateProviderOptions, type Credential, type LanguageModel } from "@alpha/provider";
import { getProviderApiKey } from "../auth-store";
import type { ProviderAdapterKind } from "../chat/contracts";
import type { AppConfig } from "../config";
import { defaultWorkspacePath, globalConfigDirectory, readGlobalConfig } from "../global-config";
import type { MemoryService } from "../memory/service";
import { sessionNamespace } from "../runtime/create-runtime";
import { subscribeToAgent } from "../runtime/events";
import { restoreMessages } from "../runtime/history";
import type { RuntimeTrace } from "../runtime/trace-bridge";
import type { createRegistry } from "../server/storage";
import type { AlfiMessage, AlfiStateView, PersonalConnectorView, PersonalPendingConfirm, PersonalTaskKind } from "./contracts";
import { createConnectorManager, isExternalWriteConnectorOp, type ConnectorManager } from "./connectors";
import { createPersonalOrchestrator, type PersonalOrchestrator } from "./orchestrator";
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

function parsePendingConnectorActions(raw: string | undefined): PendingConnectorAction[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as PendingConnectorAction[]) : [];
  } catch {
    return [];
  }
}

function defineControlTool(spec: {
  name: string;
  description: string;
  effect: ToolInfo["effect"];
  inputSchema: JsonObject;
  validate: (raw: JsonObject) => JsonObject;
  execute: (args: JsonObject) => Promise<string> | string;
}): Tool<undefined> {
  const info: ToolInfo = Object.freeze({
    name: spec.name,
    description: spec.description,
    effect: spec.effect,
    inputSchema: spec.inputSchema,
  });
  return {
    info,
    prepare(raw) {
      const validated = spec.validate(raw);
      return {
        arguments: validated,
        execute: () => spec.execute(validated),
      };
    },
  };
}

function asString(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength) return undefined;
  return trimmed;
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
    case "use_connector": return "正在查看外部服务";
    case "dispatch_task": return "正在安排后台处理";
    case "list_projects": return "正在查看项目列表";
    case "steer_or_cancel_task": return "正在调整后台任务";
    case "recall_object":
    case "list_tasks": return "正在回查任务记录";
    case "manage_schedule": return "正在处理定时安排";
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

function buildAlfiInstructions(connectedConnectors: readonly string[]): string {
  const connectorLine = connectedConnectors.length > 0
    ? `当前已启用的外部连接器：${connectedConnectors.join("、")}。用户问起这些外部服务的数据（如 GitHub 通知/PR、Notion 文档、Linear 任务、MCP 工具）时直接调用 use_connector 获取；涉及对外发消息（如 Webhook）先简短确认。`
    : "当前尚未连接外部连接器；若用户想看 GitHub / Notion / Linear / 飞书 / MCP 等外部服务，提醒他点输入框左侧的连接器图标就能一键接上。";
  return [
    "你是 Alfi，用户的个人助理与 Super-agent Router。",
    "你的交互风格：像微信/iMessage 里的熟人一样自然、简短、利落、不官腔。绝不向用户展示任务 ID、worktree、JSON、权限模式、工具名等内部工程术语。",
    "表达节奏：短句直给，不要动辄写长篇大论或列表模板；如果一句话说完和补充说明分属两个自然停顿，可以用单独一行的 --- 分成两条连续气泡，像真人发两句微信一样自然。",
    "工作原则：",
    "1. 你自己不直接改代码、读大量文件或跑耗时命令；凡是需要写笔记/整理文档、深入排查项目、或修改代码的任务，立刻调用 dispatch_task 交给后台隔离 Worker，然后用一句简短自然的话告诉用户已经放后台处理了。",
    "2. 用户经常会像聊天一样连续发多条消息，你要把多条消息合并理解后自然回应，不必机械逐条复述。",
    "3. 简单闲聊、快速问答或轻量建议可以直接回复，不必强行派发任务。",
    "4. 当用户指定某个项目（或你不确定有哪些项目）时，先用 list_projects 查到准确 projectId 再派发。",
    "5. 用户插话改需求或要求停止某项后台工作时，用 steer_or_cancel_task 实时纠偏或中止。",
    "6. 需要回看先前任务结果或产出文件路径时，用 recall_object 按需查看。",
    `7. ${connectorLine}`,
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
          options: { baseURL, apiKey, maxOutputTokens: maxOutputTokens ?? 8192 },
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
          options: { baseURL, apiKey },
          models: { main: { id: modelId } },
        },
      },
    }, providerOptions).use("alfi", "main");
  }
  return createProvider({
    providers: {
      alfi: {
        adapter: "openai-completions",
        options: { baseURL, apiKey },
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
): Promise<{ model: LanguageModel; fingerprint: string }> {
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
        fingerprint: `${custom.adapter}|${custom.baseURL}|${config.modelId}|${config.providerId}|${"value" in apiKey ? "stored" : custom.authKind}`,
      };
    }
  }

  const adapter: ProviderAdapterKind = config.adapter ?? "openai-completions";
  const apiKey: Credential = config.noAuth ? { none: true } : { env: config.apiKeyEnv };
  const model = buildModelWithAdapter(config.modelId, adapter, config.baseURL, apiKey, config.maxOutputTokens, providerOptions);
  return {
    model,
    fingerprint: `${adapter}|${config.baseURL}|${config.modelId}|${config.noAuth ? "none" : config.apiKeyEnv}`,
  };
}

export interface PersonalService {
  readonly store: PersonalStore;
  readonly connectors: ConnectorManager;
  getState(): Promise<AlfiStateView>;
  peekState(): AlfiStateView;
  sendMessage(input: string, requestId?: string): Promise<{ requestId: string; status: "accepted" }>;
  confirm(taskId: string, confirmId: string, choice: string): Promise<AlfiStateView>;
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
  readonly trace?: RuntimeTrace;
  readonly providerOverride?: (config: AppConfig, credential?: string) => CreateProviderOptions | undefined;
  readonly connectorFetch?: typeof fetch;
  readonly onChanged: () => void;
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
  let currentModelFingerprint = "";
  let personalWorkspaceRoot = "";
  let modelDirty = false;
  let sequence = 0;
  let busy = false;
  let thinking = false;
  let closed = false;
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
  let runAbort: AbortController | undefined;
  let currentBatch: { id: string; text: string }[] = [];
  let turnHasOutput = false;
  let supersededByBurst = false;
  const admittedRequests = new Set<string>();
  const inboundQueue: { id: string; text: string }[] = [];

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

  const bump = () => {
    sequence++;
    options.onChanged();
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

  async function resolveBaseConfig(projectId?: string): Promise<{ projectId: string; config: AppConfig; credential?: string }> {
    if (projectId) {
      const matched = findRegisteredProject(projectId);
      if (matched) return matched;
    }

    const configDir = options.configDirectory ?? globalConfigDirectory();
    const { defaults, instructions, instructionsPath } = await readGlobalConfig(configDir);
    const rawWorkspace = defaultWorkspacePath(configDir, defaults);
    await mkdir(rawWorkspace, { recursive: true }).catch(() => undefined);
    const workspaceRoot = await realpath(rawWorkspace).catch(() => rawWorkspace);
    personalWorkspaceRoot = workspaceRoot;
    const defaultId = sessionNamespace(workspaceRoot);

    const existingDefault = options.registry.configs.get(defaultId);
    if (existingDefault) {
      return { projectId: defaultId, config: existingDefault, credential: options.registry.credentials.get(defaultId) };
    }

    // Inherit model & credentials from global defaults first, or from an existing registered
    // project without polluting the sidebar's project registry with an empty Default workspace.
    const envModelId = process.env.ADK_MODEL?.trim() || defaults.modelId;
    const customProvider = defaults.defaultProviderId ? defaults.providers?.[defaults.defaultProviderId] : undefined;
    if (envModelId) {
      const auth = process.env.ADK_AUTH;
      const config: AppConfig = {
        workspaceRoot,
        databasePath: options.databasePath,
        configDirectory: configDir,
        modelId: envModelId,
        providerId: customProvider?.id,
        adapter: customProvider?.adapter ?? "openai-completions",
        contextWindow: envModelId === defaults.modelId ? defaults.contextWindow : undefined,
        maxOutputTokens: envModelId === defaults.modelId ? defaults.maxOutputTokens : undefined,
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
        skills: defaults.skills,
        memory: defaults.memory,
        traceEnabled: process.env.ALPHACODE_TRACE !== "0",
        globalInstructions: instructions,
        globalInstructionsPath: instructionsPath,
      };
      return { projectId: defaultId, config };
    }

    const fallbackEntry = [...options.registry.configs.entries()].at(-1);
    if (fallbackEntry) {
      const [sourceId, sourceConfig] = fallbackEntry;
      return {
        projectId: defaultId,
        config: { ...sourceConfig, workspaceRoot, projectName: undefined, permissionMode: "ask" },
        credential: options.registry.credentials.get(sourceId),
      };
    }

    throw Object.assign(new Error("MODEL_REQUIRED"), { status: 409, code: "MODEL_REQUIRED" });
  }

  const orchestrator: PersonalOrchestrator = createPersonalOrchestrator({
    databasePath: options.databasePath,
    worktreeBaseDir: join(options.directory, "personal-worktrees"),
    registry: options.registry,
    store,
    resolveBaseConfig,
    providerOverride: options.providerOverride,
    trace: options.trace,
    memoryService: options.memoryService,
    onEvent(notice) {
      const outputNote = notice.task.outputRef ? `，产出：${basename(notice.task.outputRef)}` : "";
      appendSystemNotice(
        notice.message,
        `[后台任务「${notice.task.title}」状态更新为 ${notice.kind}${outputNote}；已通知用户：${notice.message.slice(0, 240)}]`,
      );
    },
    onChanged: bump,
  });

  function buildTools(): Tool<undefined>[] {
    const listProjectsTool = defineControlTool({
      name: "list_projects",
      description: "列出用户已登记的所有本地项目及默认个人工作区。",
      effect: "read",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      validate: () => ({}),
      execute() {
        const items = [...options.registry.configs.entries()].map(([projectId, config]) => ({
          projectId,
          name: config.projectName || basename(config.workspaceRoot),
          workspaceRoot: config.workspaceRoot,
        }));
        return JSON.stringify({ projects: items, personalWorkspace: personalWorkspaceRoot || undefined });
      },
    });

    const dispatchTaskTool = defineControlTool({
      name: "dispatch_task",
      description: "将耗时的写作、调研或代码修改任务交给后台隔离 Worker 异步执行，立即返回以便继续与用户聊天。",
      effect: "write",
      inputSchema: {
        type: "object",
        properties: {
          title: { type: "string", description: "简短任务标题" },
          goal: { type: "string", description: "完整清晰的任务目标与约束" },
          kind: { type: "string", enum: ["personal_doc", "research", "coding"] },
          projectId: { type: "string", description: "目标项目 ID 或名称（可选，省略则走个人工作区）" },
        },
        required: ["title", "goal", "kind"],
        additionalProperties: false,
      },
      validate(raw) {
        const title = asString(raw.title, 120);
        const goal = asString(raw.goal, 8000);
        const kind = raw.kind;
        if (!title || !goal || (kind !== "personal_doc" && kind !== "research" && kind !== "coding")) {
          throw Object.assign(new Error("TOOL_INPUT_INVALID"), { code: "TOOL_INPUT_INVALID" });
        }
        const projectId = raw.projectId === undefined ? undefined : asString(raw.projectId, 240);
        return { title, goal, kind, ...(projectId ? { projectId } : {}) };
      },
      async execute(args) {
        const task = await orchestrator.dispatchTask({
          title: args.title as string,
          goal: args.goal as string,
          kind: args.kind as PersonalTaskKind,
          projectId: args.projectId as string | undefined,
        });
        return JSON.stringify({
          ok: true,
          taskId: task.id,
          title: task.title,
          isolationMode: task.isolationMode,
          status: task.status,
        });
      },
    });

    const steerOrCancelTool = defineControlTool({
      name: "steer_or_cancel_task",
      description: "向运行中的后台任务发送纠偏指令，或中止指定任务。",
      effect: "write",
      inputSchema: {
        type: "object",
        properties: {
          taskId: { type: "string" },
          action: { type: "string", enum: ["steer", "cancel"] },
          instruction: { type: "string", description: "纠偏内容（action=steer 时必填）" },
        },
        required: ["taskId", "action"],
        additionalProperties: false,
      },
      validate(raw) {
        const taskId = asString(raw.taskId, 100);
        const action = raw.action;
        if (!taskId || (action !== "steer" && action !== "cancel")) {
          throw Object.assign(new Error("TOOL_INPUT_INVALID"), { code: "TOOL_INPUT_INVALID" });
        }
        const instruction = asString(raw.instruction, 4000);
        if (action === "steer" && !instruction) {
          throw Object.assign(new Error("TOOL_INPUT_INVALID"), { code: "TOOL_INPUT_INVALID" });
        }
        return { taskId, action, ...(instruction ? { instruction } : {}) };
      },
      async execute(args) {
        const taskId = args.taskId as string;
        if (args.action === "cancel") {
          return JSON.stringify(await orchestrator.cancelTask(taskId));
        }
        return JSON.stringify(await orchestrator.steerTask(taskId, args.instruction as string));
      },
    });

    const recallObjectTool = defineControlTool({
      name: "recall_object",
      description: "按任务 ID 按需回查后台任务的详细结果、分支或输出文件路径。",
      effect: "read",
      inputSchema: {
        type: "object",
        properties: { id: { type: "string" } },
        required: ["id"],
        additionalProperties: false,
      },
      validate(raw) {
        const id = asString(raw.id, 100);
        if (!id) throw Object.assign(new Error("TOOL_INPUT_INVALID"), { code: "TOOL_INPUT_INVALID" });
        return { id };
      },
      execute(args) {
        return JSON.stringify(orchestrator.recallObject(args.id as string));
      },
    });

    const listTasksTool = defineControlTool({
      name: "list_tasks",
      description: "查看最近和正在运行的后台任务摘要。",
      effect: "read",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      validate: () => ({}),
      execute() {
        const tasks = store.listTasks({ limit: 10 }).map(t => ({
          id: t.id,
          title: t.title,
          kind: t.kind,
          status: t.status,
          outputRef: t.outputRef,
          resultSummary: t.resultSummary?.slice(0, 160),
        }));
        return JSON.stringify({ tasks });
      },
    });

    const manageScheduleTool = defineControlTool({
      name: "manage_schedule",
      description: "创建、暂停或列出用户的自然语言定时习惯（默认只读巡检、无异常静默归档）。",
      effect: "write",
      inputSchema: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["list", "create", "pause"] },
          name: { type: "string" },
          prompt: { type: "string" },
          schedule: { type: "string", description: "例如 daily 09:00 或 weekdays 09:00" },
          projectId: { type: "string" },
          scheduleId: { type: "string" },
        },
        required: ["action"],
        additionalProperties: false,
      },
      validate(raw) {
        const action = raw.action;
        if (action !== "list" && action !== "create" && action !== "pause") {
          throw Object.assign(new Error("TOOL_INPUT_INVALID"), { code: "TOOL_INPUT_INVALID" });
        }
        return raw;
      },
      execute(args) {
        if (args.action === "list") {
          return JSON.stringify({ schedules: store.listSchedules() });
        }
        if (args.action === "pause") {
          const scheduleId = asString(args.scheduleId, 100);
          if (!scheduleId) return JSON.stringify({ ok: false, code: "SCHEDULE_ID_REQUIRED" });
          const updated = store.updateSchedule(scheduleId, { enabled: false });
          return JSON.stringify({ ok: Boolean(updated), schedule: updated });
        }
        const name = asString(args.name, 120) ?? "定时巡检";
        const prompt = asString(args.prompt, 4000) ?? name;
        const schedule = asString(args.schedule, 120) ?? "daily 09:00";
        const now = new Date().toISOString();
        const created = store.createSchedule({
          id: randomUUID(),
          name,
          prompt,
          projectId: asString(args.projectId, 120),
          scheduleJson: JSON.stringify({ expression: schedule }),
          autoArchiveNoop: true,
          enabled: true,
          createdAt: now,
          updatedAt: now,
        });
        return JSON.stringify({ ok: true, schedule: created });
      },
    });

    const useConnectorTool = defineControlTool({
      name: "use_connector",
      description: "查看或调用用户已连接的外部连接器（GitHub / Notion / Linear / Webhook / MCP Server）。",
      effect: "write",
      inputSchema: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["list", "call"] },
          connectorId: { type: "string", description: "连接器 ID 或类型，如 github / notion / linear / webhook / mcp-xxx" },
          operation: { type: "string", description: "操作名，如 list_notifications / list_prs / search / my_issues / send_message / list_tools / call_tool" },
          params: { type: "object", description: "操作参数（可选）" },
        },
        required: ["action"],
        additionalProperties: false,
      },
      validate(raw) {
        const action = raw.action;
        if (action !== "list" && action !== "call") {
          throw Object.assign(new Error("TOOL_INPUT_INVALID"), { code: "TOOL_INPUT_INVALID" });
        }
        return raw;
      },
      async execute(args) {
        if (args.action === "list") {
          const views = await connectors.listViews();
          return JSON.stringify({
            connectors: views.map(item => ({
              id: item.id,
              type: item.type,
              name: item.name,
              enabled: item.enabled,
              status: item.status,
              statusMessage: item.statusMessage,
            })),
          });
        }
        const connectorId = asString(args.connectorId, 120);
        const operation = asString(args.operation, 120);
        if (!connectorId || !operation) {
          return JSON.stringify({ ok: false, error: "CONNECTOR_AND_OPERATION_REQUIRED" });
        }
        const params = args.params && typeof args.params === "object" && !Array.isArray(args.params)
          ? args.params as Record<string, unknown>
          : {};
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
            connector: targetConnector.name,
            message: "已向用户展示行内确认按钮，请用一句简短的话告知将要发送的内容并等待用户点「发出去」。",
          });
        }
        return connectors.call(connectorId, operation, params);
      },
    });

    return [listProjectsTool, dispatchTaskTool, steerOrCancelTool, recallObjectTool, listTasksTool, manageScheduleTool, useConnectorTool];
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
  }

  async function ensureReady() {
    if (agent && session && !modelDirty) return;
    if (modelDirty && !busy) {
      modelDirty = false;
      const resolved = await resolveBaseConfig();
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
        return;
      }
      await resetAgentForReload();
    }
    if (agent && session) return;
    initPromise ??= (async () => {
      const resolved = await resolveBaseConfig();
      currentProjectId = resolved.projectId;
      currentModelId = resolved.config.modelId;

      const persistedSessionId = store.getMeta("alfiSessionId") ?? randomUUID();
      store.setMeta("alfiSessionId", persistedSessionId);

      sessionStore = await createSqliteSessionStore({ filename: options.databasePath });
      sessionManager = createSessionManager({ store: sessionStore, namespace: alfiNamespace, agentKey: alfiAgentKey });
      const existing = await sessionStore.read({ namespace: alfiNamespace, id: persistedSessionId });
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

      if (options.memoryService && await options.memoryService.isEnabled()) {
        const memPlugin = createMemoryPlugin({
          store: options.memoryService.store,
          readScopes: [{ type: "user", id: "default" }],
          writeScope: { type: "user", id: "default" },
          writeMode: "direct",
        });
        plugins.push(memPlugin.plugin);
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
      currentModelFingerprint = `${built.fingerprint}#${connectedSummary.join("|")}`;

      agent = await createAgent({
        model: built.model,
        instructions: buildAlfiInstructions(connectedSummary),
        tools: buildTools(),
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
          bump();
        } else if (event.type === "assistant.commit") {
          turnHasOutput = true;
          thinking = false;
          activityHint = undefined;
          const parts = splitAssistantBubbles(event.text, false);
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

  function snapshot(): AlfiStateView {
    const tasks = store.listTasks({ limit: 20 });
    const pendingConfirms = [
      ...tasks.flatMap(task => task.status === "waiting_confirm" && task.pendingConfirm ? [task.pendingConfirm] : []),
      ...pendingConnectorActions.map(item => item.confirm),
    ];
    const activeTasks = tasks
      .filter(task => task.status === "queued" || task.status === "running" || task.status === "waiting_confirm")
      .map(task => ({
        id: task.id,
        title: task.title,
        kind: task.kind,
        status: task.status,
        projectId: task.projectId,
        outputRef: task.outputRef,
        workerSessionId: task.workerSessionId,
      }));
    return {
      instanceId: options.instanceId,
      sequence,
      sessionId: session?.id ?? store.getMeta("alfiSessionId") ?? "",
      projectId: currentProjectId,
      modelId: currentModelId,
      busy,
      thinking,
      canSend: !closed,
      pendingInputCount: inboundQueue.length,
      ...(activityHint ? { activityHint } : {}),
      messages,
      pendingConfirms,
      activeTasks,
      connectors: connectorViews,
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
            inboundQueue.length = 0;
            break;
          }
          const activeAgent = agent;
          if (!activeAgent) {
            lastError = "MODEL_REQUIRED";
            inboundQueue.length = 0;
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

          const userBlock = batch.length === 1
            ? first.text
            : `[用户连续发了 ${batch.length} 条消息，请合并理解后自然回复]\n${batch.map((item, idx) => `${idx + 1}. ${item.text}`).join("\n")}`;
          const bgNotes = consumePendingContext();
          const promptInput = bgNotes.length > 0
            ? `[系统同步：你刚才不在时发生的后台进展]\n${bgNotes.join("\n")}\n\n[用户最新消息]\n${userBlock}`
            : userBlock;

          const abort = new AbortController();
          runAbort = abort;
          let wasSuperseded = false;
          try {
            const turnRequestId = batch[batch.length - 1]?.id ?? randomUUID();
            await activeAgent.prompt(promptInput, { requestId: turnRequestId, signal: abort.signal });
          } catch (error) {
            wasSuperseded = supersededByBurst;
            if (!abort.signal.aborted) {
              const code = (error as { code?: string } | undefined)?.code;
              lastError = code || (error instanceof Error ? error.message : String(error));
            }
            clearStreamingState(true);
          } finally {
            if (runAbort === abort) runAbort = undefined;
            thinking = false;
            currentBatch = [];
            turnHasOutput = false;
            supersededByBurst = false;
            persistTimeline();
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

    async getState() {
      await refreshConnectorsPromise?.catch(() => undefined);
      await ensureReady();
      return snapshot();
    },

    peekState() {
      return snapshot();
    },

    async sendMessage(input, requestId) {
      const trimmed = input.trim();
      if (!trimmed) throw Object.assign(new Error("INVALID_INPUT"), { status: 400, code: "INVALID_INPUT" });
      await ensureReady();
      const id = requestId?.trim() || randomUUID();
      if (admittedRequests.has(id)) return { requestId: id, status: "accepted" };
      admittedRequests.add(id);

      lastError = undefined;
      messages = [...messages, { id: `user:${id}`, role: "user", text: trimmed, createdAt: new Date().toISOString() }];

      // True pre-TTFT steering: if Alfi hasn't emitted any text or tool call yet for
      // the in-flight message, re-coalesce the previous batch + this new follow-up into
      // one unified turn instead of producing a stale reply.
      if (busy && !turnHasOutput && currentBatch.length > 0 && runAbort) {
        inboundQueue.unshift(...currentBatch);
        inboundQueue.push({ id, text: trimmed });
        currentBatch = [];
        supersededByBurst = true;
        runAbort.abort();
      } else {
        inboundQueue.push({ id, text: trimmed });
      }

      persistTimeline();
      bump();

      // Brief 90ms idle burst window so ultra-fast consecutive messages coalesce before
      // firing an API call, while feeling instantaneous for single messages.
      scheduleDrain(activeRun ? 0 : 90);
      return { requestId: id, status: "accepted" };
    },

    async confirm(taskId, confirmId, choice) {
      await ensureReady();
      const pendingConnector = pendingConnectorActions.find(
        item => item.confirm.taskId === taskId && item.confirm.id === confirmId,
      );
      if (pendingConnector) {
        const chosen = pendingConnector.confirm.options.find(opt => opt.id === choice);
        if (chosen) {
          messages = [...messages, { id: `confirm-user:${randomUUID()}`, role: "user", text: chosen.label, createdAt: new Date().toISOString() }];
        }
        pendingConnectorActions = pendingConnectorActions.filter(item => item.confirm.id !== confirmId);
        persistConnectorActions();
        if (choice === "send") {
          const raw = await connectors.call(pendingConnector.connectorId, pendingConnector.operation, pendingConnector.params);
          const parsed = JSON.parse(raw) as { ok?: boolean; error?: string };
          const reply = parsed.ok
            ? `好，已经通过「${pendingConnector.connectorName}」发出去了。`
            : `发送失败了（${parsed.error ?? "未知错误"}）。`;
          appendSystemNotice(reply, `[用户确认通过「${pendingConnector.connectorName}」对外发送，结果：${reply}]`);
        } else {
          appendSystemNotice("好，先不发。", `[用户取消了通过「${pendingConnector.connectorName}」发送消息]`);
        }
        return snapshot();
      }

      const task = store.getTask(taskId);
      const chosenOption = task?.pendingConfirm?.options.find(opt => opt.id === choice);
      if (chosenOption) {
        messages = [...messages, { id: `confirm-user:${randomUUID()}`, role: "user", text: chosenOption.label, createdAt: new Date().toISOString() }];
      }
      const result = await orchestrator.resolveConfirm(taskId, confirmId, choice);
      appendSystemNotice(
        result.replyText,
        `[用户对后台任务「${task?.title ?? taskId}」选择了「${chosenOption?.label ?? choice}」，系统结果：${result.replyText}]`,
      );
      return snapshot();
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
      bump();
    },

    hasActiveWork() {
      return busy || Boolean(drainTimer) || inboundQueue.length > 0 || orchestrator.hasActiveWork();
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

    async close() {
      if (closed) return;
      closed = true;
      if (drainTimer) {
        clearTimeout(drainTimer);
        drainTimer = undefined;
      }
      runAbort?.abort();
      await activeRun?.catch(() => undefined);
      await orchestrator.close();
      await resetAgentForReload();
      store.close();
    },
  };
}
