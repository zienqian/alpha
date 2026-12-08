import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { createAgent, type JsonObject, type Plugin, type Tool, type ToolInfo } from "@alpha/adk/core";
import type { CodingAction, CodingContext, CodingDecision } from "@alpha/coding-agent";
import { createProvider, type CreateProviderOptions, type Credential, type LanguageModel } from "@alpha/provider";
import { getProviderApiKey } from "../auth-store";
import type { ChatRuntime, ProviderAdapterKind, ToolRecord } from "../chat/contracts";
import type { AppConfig } from "../config";
import { defaultWorkspacePath, globalConfigDirectory, readGlobalDefaults } from "../global-config";
import type { MemoryService } from "../memory/service";
import { isRedLineCommand } from "../personal/orchestrator";
import {
  allocateTaskWorkspace,
  cleanupTaskWorktree,
  hasWorktreeChanges,
  listWorktreeChangedFiles,
  mergeTaskWorktree,
  runGit,
} from "../personal/worktree";
import { createRuntime } from "../runtime/create-runtime";
import type { RuntimeTrace } from "../runtime/trace-bridge";
import type { createRegistry } from "../server/storage";
import { createAutonomyEngine, type AutonomyPatrolResult } from "./autonomy";
import type {
  TeamAutonomyConfig,
  TeamChannelMode,
  TeamChannelSummary,
  TeamDeliverMeta,
  TeamEmployeeProfileView,
  TeamEmployeeRecord,
  TeamGhLink,
  TeamMessageRecord,
  TeamMessageView,
  TeamRaceCandidateSummary,
  TeamRoomArtifact,
  TeamRoomOrigin,
  TeamRoomRecord,
  TeamRoomView,
  TeamSideChatPreview,
  TeamSidebarGroup,
  TeamsStateView,
  TeamToolPolicy,
} from "./contracts";
import { QA_ACCEPTANCE_INSTRUCTIONS, qaBlockReason, verifiedDocumentArtifacts, type QaEvidence } from "./delivery";
import { createGhBridge, type GhBridge } from "./gh-bridge";
import { createHrService, type HrService } from "./hr";
import { createTeamsStore, type TeamsStore } from "./store";
import { classifyPrReviewComment, distillCultureFromOutcome, distillSkillFromRecovery } from "./taste";

const DEFAULT_PR_POLL_MS = 45_000;
const DEFAULT_PATROL_POLL_MS = 30 * 60_000;
const DEFAULT_IDLE_ARCHIVE_MS = 12 * 60 * 60_000;
const DEFAULT_STALL_TIMEOUT_MS = 180_000;

const FORBIDDEN_TEAM_COMMANDS: readonly RegExp[] = [
  /\bgh\s+pr\s+merge\b/i,
  /\bgit\s+push\b.*\b(?:main|master)\b/i,
  /\bgit\s+push\b.*(?:--force(?!-with-lease)|-f\b)/i,
];

const SHELL_CHAIN_OR_REDIRECT = /[;&|`><]|\$\(/;

const SAFE_READONLY_COMMAND_PREFIX = /^(?:git\s+(?:status|diff|log|show|branch|rev-parse|ls-files)|rg\b|grep\b|find\b|ls\b|dir\b|cat\b|head\b|tail\b|wc\b|pwd\b|Get-Content\b|Get-ChildItem\b|Select-String\b)/i;

export function isSafeReadOnlyTeamCommand(command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed || SHELL_CHAIN_OR_REDIRECT.test(trimmed)) return false;
  return SAFE_READONLY_COMMAND_PREFIX.test(trimmed);
}

const TEAM_COLLAB_TOOL_NAMES = new Set(["ask_colleague", "invite_colleague", "propose_channel"]);

export function createTeamPolicyGuard(policy: TeamToolPolicy): (action: CodingAction) => CodingDecision | undefined {
  return (action: CodingAction) => {
    if (action.kind === "custom" && TEAM_COLLAB_TOOL_NAMES.has(action.call.name)) {
      return "allow";
    }
    if (action.kind === "command" && action.preview.type === "command") {
      const cmd = action.preview.command;
      if (isRedLineCommand(cmd) || FORBIDDEN_TEAM_COMMANDS.some(rx => rx.test(cmd))) {
        return "deny";
      }
    }
    if (policy === "hr_admin" || policy === "readonly_doc") {
      if (action.kind === "read" || action.kind === "search") return "allow";
      if (action.kind === "command" && action.preview.type === "command") {
        return isSafeReadOnlyTeamCommand(action.preview.command) ? "allow" : "deny";
      }
      return "deny";
    }
    if (policy === "qa_verify") {
      if (action.kind === "read" || action.kind === "search") return "allow";
      if (action.kind === "command" && action.preview.type === "command") {
        if (/\bgit\s+push\b/i.test(action.preview.command)) return "deny";
        return "allow";
      }
      return "deny";
    }
    // coding_worktree: allow worktree edits & local test commands without modal blocking.
    if (action.kind === "command" && action.preview.type === "command") {
      if (/\bgit\s+push\b/i.test(action.preview.command)) return "deny";
      return "allow";
    }
    return "allow";
  };
}

function defineTool(spec: {
  name: string;
  description: string;
  effect: ToolInfo["effect"];
  inputSchema: JsonObject;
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
      return {
        arguments: raw,
        execute: () => spec.execute(raw),
      };
    },
  };
}

function asString(value: unknown, maxLength = 4000): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength) return undefined;
  return trimmed;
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
        team: {
          adapter: "anthropic-messages",
          options: { baseURL, apiKey, maxOutputTokens: maxOutputTokens ?? 4096 },
          models: { main: { id: modelId } },
        },
      },
    }, providerOptions).use("team", "main");
  }
  if (adapter === "openai-responses") {
    return createProvider({
      providers: {
        team: {
          adapter: "openai-responses",
          options: { baseURL, apiKey },
          models: { main: { id: modelId } },
        },
      },
    }, providerOptions).use("team", "main");
  }
  return createProvider({
    providers: {
      team: {
        adapter: "openai-completions",
        options: { baseURL, apiKey },
        models: { main: { id: modelId } },
      },
    },
  }, providerOptions).use("team", "main");
}

export interface LaunchChannelInput {
  readonly title: string;
  readonly goal: string;
  readonly projectId?: string;
  readonly mode?: TeamChannelMode;
  readonly origin?: TeamRoomOrigin;
  readonly proposerId?: string;
  readonly memberIds?: readonly string[];
}

export interface TeamChannelNotice {
  readonly kind: "pr_opened" | "pr_merged" | "pr_closed" | "completed" | "failed";
  readonly room: TeamRoomRecord;
  readonly message: string;
}

export interface TeamsService {
  readonly store: TeamsStore;
  readonly hr: HrService;
  readonly gh: GhBridge;
  getState(): Promise<TeamsStateView>;
  peekState(): TeamsStateView;
  getRoomView(roomId: string): TeamRoomView | undefined;
  getEmployeeProfile(employeeId: string): Promise<TeamEmployeeProfileView | undefined>;
  launchChannel(input: LaunchChannelInput): Promise<TeamRoomRecord>;
  sendRoomMessage(roomId: string, input: { readonly content: string; readonly replyToMessageId?: string }): Promise<{
    readonly message: TeamMessageRecord;
    readonly room: TeamRoomView;
  }>;
  askHrDirect(request: string): Promise<string>;
  syncChannelGh(roomId: string): Promise<TeamRoomRecord | undefined>;
  settleChannel(roomId: string, outcome: "merged" | "closed", reason?: string): Promise<{
    readonly ok: boolean;
    readonly message: string;
    readonly room?: TeamRoomRecord;
  }>;
  managePr(prNumber: number, action: "merge" | "close" | "status", reason?: string): Promise<{
    readonly ok: boolean;
    readonly message: string;
    readonly room?: TeamRoomRecord;
  }>;
  getAutonomyConfig(): TeamAutonomyConfig;
  updateAutonomyConfig(patch: Partial<Pick<TeamAutonomyConfig, "enabled" | "dailyMaxProposals" | "quietHoursOnly">>): TeamAutonomyConfig;
  runAutonomyPatrol(opts?: { readonly force?: boolean; readonly projectId?: string }): Promise<AutonomyPatrolResult>;
  hasActiveWork(): boolean;
  close(): Promise<void>;
}

export function createTeamsService(options: {
  readonly instanceId: string;
  readonly databasePath: string;
  readonly directory: string;
  readonly configDirectory?: string;
  readonly registry: Awaited<ReturnType<typeof createRegistry>>;
  readonly memoryService?: MemoryService;
  readonly trace?: RuntimeTrace;
  readonly providerOverride?: (config: AppConfig, credential?: string) => CreateProviderOptions | undefined;
  readonly ghBridge?: GhBridge;
  readonly prPollIntervalMs?: number;
  readonly patrolIntervalMs?: number;
  readonly onChannelNotice?: (notice: TeamChannelNotice) => void;
  readonly onChanged?: () => void;
}): TeamsService {
  const configDir = options.configDirectory ?? globalConfigDirectory();
  const worktreeBaseDir = join(options.directory, "team-worktrees");
  const store = createTeamsStore({ databasePath: options.databasePath, configDirectory: configDir });
  const gh = options.ghBridge ?? createGhBridge();

  let sequence = 0;
  let ghAvailableCached = false;
  let closed = false;
  const activeRuntimes = new Map<string, { employeeId: string; runtime?: ChatRuntime; startedAt: number }>();
  const inFlight = new Set<Promise<void>>();

  const notify = () => {
    sequence++;
    options.onChanged?.();
  };

  function listRegisteredProjects() {
    return [...options.registry.configs.entries()].map(([projectId, cfg]) => ({
      projectId,
      name: basename(cfg.workspaceRoot),
      workspaceRoot: cfg.workspaceRoot,
    }));
  }

  async function resolveBaseConfig(
    projectId?: string,
    opts?: { readonly preferRegisteredProject?: boolean },
  ): Promise<{ projectId?: string; projectName?: string; config: AppConfig; credential?: string }> {
    const matched = projectId ? options.registry.configs.get(projectId) : undefined;
    const firstEntry = options.registry.configs.entries().next().value as [string, AppConfig] | undefined;
    const fallback = matched ?? firstEntry?.[1];
    if (fallback) {
      const defaults = await readGlobalDefaults(configDir).catch(() => ({} as Awaited<ReturnType<typeof readGlobalDefaults>>));
      const useRegisteredWorkspace = Boolean(matched) || Boolean(opts?.preferRegisteredProject && firstEntry);
      const effectiveProjectId = matched ? projectId : opts?.preferRegisteredProject ? firstEntry?.[0] : undefined;
      const base: AppConfig = useRegisteredWorkspace
        ? {
          ...fallback,
          modelId: defaults.modelId ?? fallback.modelId,
          providerId: defaults.defaultProviderId ?? fallback.providerId,
        }
        : {
          ...fallback,
          workspaceRoot: defaultWorkspacePath(configDir, defaults),
          modelId: defaults.modelId ?? fallback.modelId,
          providerId: defaults.defaultProviderId ?? fallback.providerId,
        };
      const credential = base.providerId ? await getProviderApiKey(configDir, base.providerId).catch(() => undefined) : undefined;
      return {
        ...(effectiveProjectId ? { projectId: effectiveProjectId, projectName: basename(base.workspaceRoot) } : {}),
        config: base,
        credential,
      };
    }
    throw Object.assign(new Error("MODEL_REQUIRED"), { status: 409, code: "MODEL_REQUIRED" });
  }

  const hr = createHrService({
    store,
    configDirectory: configDir,
    getBaseConfig: () => {
      const anyCfg = options.registry.configs.values().next().value;
      return { configDirectory: configDir, skills: anyCfg?.skills };
    },
    onChanged: notify,
  });

  async function resolveLanguageModel(config: AppConfig, credential?: string): Promise<LanguageModel> {
    const providerOptions: CreateProviderOptions = options.providerOverride?.(config, credential) ?? {
      getEnv: name => name === config.apiKeyEnv && credential !== undefined ? credential : process.env[name],
    };
    if (config.providerId) {
      const defaults = await readGlobalDefaults(configDir).catch(() => ({} as Awaited<ReturnType<typeof readGlobalDefaults>>));
      const custom = defaults.providers?.[config.providerId];
      if (custom) {
        let apiKey: Credential;
        if (custom.authKind === "none") apiKey = { none: true };
        else if (custom.authKind === "stored") {
          const stored = await getProviderApiKey(configDir, config.providerId);
          apiKey = stored ? { value: stored } : { env: custom.apiKeyEnv ?? config.apiKeyEnv };
        } else {
          apiKey = { env: custom.apiKeyEnv ?? config.apiKeyEnv };
        }
        return buildModelWithAdapter(config.modelId, custom.adapter, custom.baseURL, apiKey, config.maxOutputTokens, providerOptions);
      }
    }
    const adapter: ProviderAdapterKind = config.adapter ?? "openai-completions";
    const apiKey: Credential = config.noAuth ? { none: true } : { env: config.apiKeyEnv };
    return buildModelWithAdapter(config.modelId, adapter, config.baseURL, apiKey, config.maxOutputTokens, providerOptions);
  }

  function formatEmployeeSystemPrompt(emp: TeamEmployeeRecord, room: TeamRoomRecord): string {
    const culture = store.readCulture();
    const peers = store.listEmployees()
      .filter(e => e.id !== emp.id)
      .map(e => `- ${e.name}（id: ${e.id}，角色：${e.role}）`)
      .join("\n");
    const projects = listRegisteredProjects()
      .map(p => `- ${p.name}（projectId: ${p.projectId}，路径：${p.workspaceRoot}）`)
      .join("\n");
    return [
      `你是 AlphaCode AI 团队中的成员：${emp.name}（角色：${emp.role}）。`,
      `人设与职责：${emp.bio}`,
      "",
      "团队品味宪章（culture.md，必须严格遵守）：",
      culture,
      "",
      "当前同事花名册：",
      peers || "（暂无其他同事）",
      "",
      "已注册项目：",
      projects || "（暂无已注册代码项目）",
      "",
      room.kind === "channel"
        ? `你正在需求频道「# ${room.title}」中自动协作。请用简短自然的中文人话汇报你的具体结论或行动，绝不客套废话；如果发现真实 Bug 需要打回修复，请在开头加上 [REJECT]。需要其他同事加入时可调用 invite_colleague，私下核对细节可调用 ask_colleague。`
        : emp.isHr
          ? `你正在与老板进行 1v1 私聊。回复简短、自然、专业；涉及招人、装备/培训/自沉淀技能、休眠归档或配置自驱巡检时直接调用工具执行。`
          : `你正在与老板进行 1v1 私聊。你可以直接读取已注册项目代码来分析问题；一旦老板让你牵头立项、自主规划或拉同事一起干活，不要只口头答应——请直接调用 propose_channel 工具真正创建频道并拉上相关同事立刻开干！`,
    ].join("\n");
  }

  async function askQuickText(prompt: string, projectId?: string): Promise<string | undefined> {
    try {
      const { config, credential } = await resolveBaseConfig(projectId, { preferRegisteredProject: true });
      const model = await resolveLanguageModel(config, credential);
      const agent = await createAgent({
        model,
        instructions: "你是精炼准确的内部辅助模型。严格按要求格式回答，不要额外寒暄。",
        tools: [],
        limits: { maxModelCalls: 1, maxToolCalls: 0 },
      });
      let text = "";
      const unsub = agent.subscribe(event => {
        if (event.type === "model.delta") text += event.text;
      });
      try {
        await agent.prompt(prompt);
        const lastAssistant = [...agent.state.messages].reverse().find(m => m.role === "assistant");
        if (lastAssistant && lastAssistant.role === "assistant" && lastAssistant.text.trim()) {
          text = lastAssistant.text.trim();
        }
      } finally {
        unsub();
        await agent.close();
      }
      return text.trim() || undefined;
    } catch {
      return undefined;
    }
  }

  async function runOneShotTextModel(
    emp: TeamEmployeeRecord,
    room: TeamRoomRecord,
    prompt: string,
    tools: readonly Tool<undefined>[] = [],
  ): Promise<string> {
    const { config, credential } = await resolveBaseConfig(room.projectId, { preferRegisteredProject: true });
    const model = await resolveLanguageModel(config, credential);
    const agent = await createAgent({
      model,
      instructions: formatEmployeeSystemPrompt(emp, room),
      tools,
      limits: { maxModelCalls: 6, maxToolCalls: 10 },
    });
    let text = "";
    const trackRoom = room.kind === "dm";
    if (trackRoom) {
      activeRuntimes.set(room.id, { employeeId: emp.id, startedAt: Date.now() });
      notify();
    }
    const unsub = agent.subscribe(event => {
      if (event.type === "model.delta") text += event.text;
    });
    try {
      await agent.prompt(prompt);
      const lastAssistant = [...agent.state.messages].reverse().find(m => m.role === "assistant");
      if (lastAssistant && lastAssistant.role === "assistant" && lastAssistant.text.trim()) {
        text = lastAssistant.text.trim();
      }
    } finally {
      unsub();
      if (trackRoom) {
        activeRuntimes.delete(room.id);
        notify();
      }
      await agent.close();
    }
    return text || "已处理完成。";
  }

  async function runSideChat(
    parentRoom: TeamRoomRecord,
    fromEmp: TeamEmployeeRecord,
    toEmp: TeamEmployeeRecord,
    question: string,
  ): Promise<{ sideRoomId: string; answer: string }> {
    const now = new Date().toISOString();
    const sideRoomId = `side:${randomUUID().slice(0, 8)}`;
    const sideRoom = store.createRoom({
      id: sideRoomId,
      kind: "side_chat",
      parentRoomId: parentRoom.id,
      title: `${fromEmp.name}与${toEmp.name}私下对齐了 1 处细节`,
      origin: "employee_proposal",
      projectId: parentRoom.projectId,
      projectName: parentRoom.projectName,
      status: "running",
      memberIds: [fromEmp.id, toEmp.id],
      artifacts: [],
      turnsUsed: 0,
      maxTurns: 3,
      createdAt: now,
      updatedAt: now,
    });
    store.appendMessage({
      id: randomUUID(),
      roomId: sideRoomId,
      authorKind: "employee",
      authorId: fromEmp.id,
      content: question,
      createdAt: now,
    });
    const answer = await runOneShotTextModel(
      toEmp,
      sideRoom,
      `同事 ${fromEmp.name}（${fromEmp.role}）在频道「${parentRoom.title}」执行过程中私下问你：\n${question}\n请用 1~3 句极简人话直接拍板回答。`,
    ).catch(() => "按最小改动原则处理即可，不要引入多余配置。");
    store.appendMessage({
      id: randomUUID(),
      roomId: sideRoomId,
      authorKind: "employee",
      authorId: toEmp.id,
      content: answer,
      createdAt: new Date().toISOString(),
    });
    store.updateRoom(sideRoomId, { status: "merged", turnsUsed: 2 });
    return { sideRoomId, answer };
  }

  function matchActiveSpecialists(title: string, goal: string): string[] {
    const haystack = `${title} ${goal}`.toLowerCase();
    const matched: string[] = [];
    for (const emp of store.listEmployees()) {
      if (emp.isHr || emp.isCore) continue;
      const keywords = `${emp.role} ${emp.bio}`.toLowerCase()
        .split(/[\s,，、/（）()·]+/)
        .filter(tok => tok.length >= 2);
      if (keywords.some(tok => haystack.includes(tok))) {
        matched.push(emp.id);
      }
      if (matched.length >= 1) break;
    }
    return matched;
  }

  function createEmployeeCollabPlugin(
    room: TeamRoomRecord,
    caller: TeamEmployeeRecord,
    callbacks: {
      readonly onSideChatCreated: (id: string) => void;
      readonly onChannelProposed: (created: { id: string; title: string; mode: TeamChannelMode }) => void;
    },
  ): Plugin<CodingContext<undefined>> {
    let sideChatUsed = 0;
    let proposedUsed = 0;
    const tools: Tool<undefined>[] = [];

    if (room.kind === "channel") {
      tools.push(defineTool({
        name: "ask_colleague",
        description: "私下小窗向另一位同事快速对齐一个细节（最多 2 次，不会在主群刷屏）。",
        effect: "read",
        inputSchema: {
          type: "object",
          properties: {
            employeeId: { type: "string", description: "同事 ID，如 pm / coder / qa / hr 或新招专家 ID" },
            question: { type: "string", description: "要私下对齐的具体问题" },
          },
          required: ["employeeId", "question"],
        },
        execute: async args => {
          if (sideChatUsed >= 2) return "已达到本轮私下小窗次数上限，请直接基于现有信息决策推进。";
          const targetId = asString(args.employeeId, 64);
          const question = asString(args.question, 1000);
          if (!targetId || !question) return "参数不完整。";
          const target = store.getEmployee(targetId);
          if (!target || target.id === caller.id) return `未找到同事 ${targetId}。`;
          sideChatUsed++;
          const { sideRoomId, answer } = await runSideChat(room, caller, target, question);
          callbacks.onSideChatCreated(sideRoomId);
          return `${target.name}（${target.role}）私下回复：${answer}`;
        },
      }));

      tools.push(defineTool({
        name: "invite_colleague",
        description: "把团队花名册中的另一位同事（如专项专家）拉进当前频道共同协作。",
        effect: "write",
        inputSchema: {
          type: "object",
          properties: {
            employeeId: { type: "string", description: "同事 ID" },
          },
          required: ["employeeId"],
        },
        execute: args => {
          const targetId = asString(args.employeeId, 64);
          if (!targetId) return "缺少 employeeId。";
          const target = store.getEmployee(targetId);
          if (!target) return `未找到同事 ${targetId}。`;
          const latest = store.getRoom(room.id);
          if (!latest) return "当前频道不存在。";
          if (latest.memberIds.includes(target.id)) return `${target.name} 已在当前频道中。`;
          store.updateRoom(room.id, { memberIds: [...latest.memberIds, target.id] });
          store.appendMessage({
            id: randomUUID(),
            roomId: room.id,
            authorKind: "system",
            authorId: "system",
            content: `${caller.name} 邀请了 ${target.name}（${target.role}）加入频道。`,
            createdAt: new Date().toISOString(),
          });
          notify();
          return `已将 ${target.name}（${target.role}）拉入当前频道。`;
        },
      }));
    }

    if (room.kind === "dm" && !caller.isHr) {
      tools.push(defineTool({
        name: "propose_channel",
        description: "真正创建一个项目需求频道并拉上相关同事立刻进入隔离分支自动协作（适用于老板让你牵头立项、规划落地或自驱优化时）。",
        effect: "write",
        inputSchema: {
          type: "object",
          properties: {
            title: { type: "string", description: "简短清晰的频道标题（<= 40 字）" },
            goal: { type: "string", description: "具体目标、问题证据、改动边界与验收标准" },
            projectId: { type: "string", description: "目标项目 projectId（可省略，默认选主项目）" },
            memberIds: { type: "array", items: { type: "string" }, description: "可选：需要拉入的同事 ID 列表" },
            mode: { type: "string", enum: ["standard", "race"], description: "standard 普通闭环；race 双路径赛马盲评" },
          },
          required: ["title", "goal"],
        },
        execute: async args => {
          if (proposedUsed >= 1) return "本轮已拉起 1 个频道，请先聚焦推进当前频道。";
          const title = asString(args.title, 120);
          const goal = asString(args.goal, 4000);
          if (!title || !goal) return "缺少 title 或 goal。";
          const requestedProject = asString(args.projectId, 160);
          const defaultProjectId = listRegisteredProjects()[0]?.projectId;
          const rawMembers = Array.isArray(args.memberIds)
            ? args.memberIds.filter((id): id is string => typeof id === "string" && Boolean(store.getEmployee(id)))
            : [];
          const baseDefault = ["pm", "coder", "qa"].filter(id => Boolean(store.getEmployee(id)));
          const memberSet = new Set<string>([...baseDefault, caller.id, ...rawMembers]);
          const mode: TeamChannelMode = args.mode === "race" ? "race" : "standard";
          proposedUsed++;
          const created = await launchChannelInternal({
            title,
            goal,
            projectId: requestedProject ?? defaultProjectId,
            origin: "employee_proposal",
            proposerId: caller.id,
            memberIds: [...memberSet],
            mode,
          });
          callbacks.onChannelProposed({ id: created.id, title: created.title, mode });
          return JSON.stringify({
            ok: true,
            roomId: created.id,
            title: created.title,
            mode,
            members: created.memberIds,
          });
        },
      }));
    }

    return {
      id: `alphacode/team-collab:${caller.id}`,
      apiVersion: 1,
      setup(api) {
        for (const tool of tools) {
          api.addTool(tool as unknown as Tool<CodingContext<undefined>>);
        }
      },
    };
  }

  async function runEmployeeTurn(
    room: TeamRoomRecord,
    emp: TeamEmployeeRecord,
    prompt: string,
    opts?: { readonly cwd?: string; readonly trackRoomActive?: boolean },
  ): Promise<{
    text: string;
    evidence: QaEvidence;
    sideChatRoomId?: string;
    launchedChannel?: { id: string; title: string; mode: TeamChannelMode };
  }> {
    const { config, credential } = await resolveBaseConfig(room.projectId, {
      preferRegisteredProject: room.kind === "dm",
    });
    const executionCwd = opts?.cwd ?? room.worktreePath ?? room.workspaceRoot ?? config.workspaceRoot;
    await mkdir(executionCwd, { recursive: true });

    let capturedSideChatId: string | undefined;
    let capturedLaunchedChannel: { id: string; title: string; mode: TeamChannelMode } | undefined;
    const employeeSkillRoot = {
      path: store.employeeSkillsDir(emp.id),
      source: "user" as const,
      trusted: true,
    };

    const projectScopeId = room.projectId ?? "general";
    const collabPlugin = createEmployeeCollabPlugin(room, emp, {
      onSideChatCreated: id => { capturedSideChatId = id; },
      onChannelProposed: info => { capturedLaunchedChannel = info; },
    });
    const runtime = await createRuntime(
      {
        ...config,
        workspaceRoot: executionCwd,
        databasePath: `${options.databasePath}.teams-workers.db`,
        configDirectory: configDir,
        permissionMode: "full",
      },
      {
        approve: async () => true,
        provider: options.providerOverride?.(config, credential) ?? {
          getEnv: name => name === config.apiKeyEnv && credential !== undefined ? credential : process.env[name],
        },
        trace: options.trace,
        memory: options.memoryService ? {
          service: options.memoryService,
          readScopes: [
            { type: "user", id: "default" },
            { type: "bot", id: emp.id },
            ...(room.projectId ? [{ type: "project" as const, id: projectScopeId }] : []),
          ],
          writeScope: { type: "bot", id: emp.id },
          writableScopes: [{ type: "bot", id: emp.id }],
          writeMode: "direct",
        } : undefined,
        team: {
          extraSkillRoots: [employeeSkillRoot],
          allowedSkillNames: emp.mountedSkills,
          extraInstructions: formatEmployeeSystemPrompt(emp, room),
          policyGuard: createTeamPolicyGuard(emp.toolPolicy),
          extraPlugins: [collabPlugin],
        },
      },
    );

    const trackActive = opts?.trackRoomActive !== false;
    if (trackActive) {
      activeRuntimes.set(room.id, { employeeId: emp.id, runtime, startedAt: Date.now() });
    }
    store.updateEmployee(emp.id, { lastActiveAt: new Date().toISOString() });
    notify();

    let latestText = "";
    const checks: ToolRecord[] = [];
    let runStatus: QaEvidence["status"];
    const timer = setTimeout(() => {
      runtime.cancel();
    }, DEFAULT_STALL_TIMEOUT_MS);

    const unsub = runtime.subscribe(event => {
      if (event.type === "assistant.delta") {
        latestText += event.text;
      } else if (event.type === "assistant.commit" && event.text) {
        latestText = event.text;
      } else if (event.type === "tool.end") {
        checks.push(event.tool);
      }
    });

    try {
      const result = await runtime.send(prompt);
      runStatus = result.status;
      if (result.status !== "completed") throw new Error(`员工 ${emp.name} 执行未完成：${result.status}${result.error ? `（${result.error}）` : ""}`);
    } finally {
      clearTimeout(timer);
      unsub();
      if (trackActive) {
        activeRuntimes.delete(room.id);
      }
      await runtime.close().catch(() => {});
      notify();
    }

    return {
      text: latestText.trim(),
      evidence: { text: latestText.trim(), status: runStatus, checks },
      ...(capturedSideChatId ? { sideChatRoomId: capturedSideChatId } : {}),
      ...(capturedLaunchedChannel ? { launchedChannel: capturedLaunchedChannel } : {}),
    };
  }

  const autonomy = createAutonomyEngine({
    store,
    gh,
    listProjects: () => listRegisteredProjects().map(p => ({ projectId: p.projectId, workspaceRoot: p.workspaceRoot })),
    launchChannel: input => launchChannelInternal(input),
    evaluateHotspotProposal: async input => {
      const prompt = [
        `项目：${input.projectName}`,
        `近期高频改动文件：\n${input.hotspots.map(h => `- ${h}`).join("\n")}`,
        `团队品味宪章：\n${input.culture}`,
        "",
        '请判断是否存在 1 个高价值、边界清晰、符合品味宪章的小型优化提案。如果有，严格输出 JSON：{"title":"简短标题","goal":"具体目标与验收标准"}；如果没必要折腾，输出 NONE。',
      ].join("\n");
      const raw = await askQuickText(prompt);
      if (!raw || /^NONE\b/i.test(raw)) return undefined;
      const jsonMatch = /\{[\s\S]*\}/.exec(raw);
      if (!jsonMatch?.[0]) return undefined;
      try {
        const parsed = JSON.parse(jsonMatch[0]) as { title?: string; goal?: string };
        if (typeof parsed.title === "string" && typeof parsed.goal === "string" && parsed.title.trim() && parsed.goal.trim()) {
          return { title: parsed.title.trim(), goal: parsed.goal.trim() };
        }
      } catch {
        // Ignore malformed proposal.
      }
      return undefined;
    },
    onChanged: notify,
  });

  function buildHrTools(workspaceRoot?: string): readonly Tool<undefined>[] {
    return [
      defineTool({
        name: "search_skills",
        description: "按关键词检索可用技能（优先内部老员工沉淀技能，其次本地技能库）。",
        effect: "read",
        inputSchema: {
          type: "object",
          properties: { query: { type: "string" } },
          required: ["query"],
        },
        execute: async args => {
          const matches = await hr.searchSkills(asString(args.query, 200) ?? "", workspaceRoot);
          return JSON.stringify(matches);
        },
      }),
      defineTool({
        name: "hire_or_recall_employee",
        description: "招聘新员工（自动装备匹配技能）或 0 秒返聘休眠人才库老员工。",
        effect: "write",
        inputSchema: {
          type: "object",
          properties: {
            name: { type: "string", description: "员工中文名，如 阿染" },
            role: { type: "string", description: "岗位角色，如 视觉配色 / 性能专家 / 调研员" },
            bio: { type: "string", description: "一句话职责描述" },
            skillQuery: { type: "string", description: "用来匹配技能包的关键词" },
            toolPolicy: { type: "string", enum: ["readonly_doc", "coding_worktree", "qa_verify"] },
          },
          required: ["name", "role"],
        },
        execute: async args => {
          const res = await hr.hireOrRecallEmployee({
            name: asString(args.name, 40) ?? "新专家",
            role: asString(args.role, 40) ?? "专家",
            bio: asString(args.bio, 400) ?? "",
            skillQuery: asString(args.skillQuery, 200),
            toolPolicy: (asString(args.toolPolicy, 32) as TeamToolPolicy | undefined) ?? "readonly_doc",
          }, workspaceRoot);
          return JSON.stringify({
            employeeId: res.employee.id,
            name: res.employee.name,
            role: res.employee.role,
            recalled: res.recalled,
            equippedSkills: res.equippedSkills,
          });
        },
      }),
      defineTool({
        name: "equip_skill",
        description: "为指定员工装备本地技能、同事沉淀技能或 skills.sh / GitHub 技能链接。",
        effect: "write",
        inputSchema: {
          type: "object",
          properties: {
            employeeId: { type: "string" },
            name: { type: "string" },
            url: { type: "string" },
            fromEmployeeId: { type: "string" },
          },
          required: ["employeeId"],
        },
        execute: async args => {
          const res = await hr.equipSkill(asString(args.employeeId, 64) ?? "", {
            name: asString(args.name, 80),
            url: asString(args.url, 500),
            fromEmployeeId: asString(args.fromEmployeeId, 64),
          });
          return JSON.stringify(res);
        },
      }),
      defineTool({
        name: "share_skill",
        description: "内部培训（L&D）：将一位老员工沉淀或拥有的技能共享/复制到另一位同事。",
        effect: "write",
        inputSchema: {
          type: "object",
          properties: {
            fromEmployeeId: { type: "string" },
            toEmployeeId: { type: "string" },
            skillName: { type: "string" },
          },
          required: ["fromEmployeeId", "toEmployeeId", "skillName"],
        },
        execute: args => {
          const res = hr.shareSkill(
            asString(args.fromEmployeeId, 64) ?? "",
            asString(args.toEmployeeId, 64) ?? "",
            asString(args.skillName, 80) ?? "",
          );
          return JSON.stringify(res);
        },
      }),
      defineTool({
        name: "distill_skill",
        description: "为指定员工编写并落盘一个专属定制的 SKILL.md（直接写入该员工技能目录并自动挂载）。",
        effect: "write",
        inputSchema: {
          type: "object",
          properties: {
            employeeId: { type: "string" },
            name: { type: "string", description: "英文 kebab-case 技能名，如 alpha-session-debugging" },
            description: { type: "string", description: "一句话触发场景描述" },
            body: { type: "string", description: "Markdown 格式的详细实战步骤、清单与防坑指南" },
          },
          required: ["employeeId", "name", "description", "body"],
        },
        execute: args => {
          const empId = asString(args.employeeId, 64);
          const name = asString(args.name, 80);
          const description = asString(args.description, 300);
          const body = asString(args.body, 8000);
          if (!empId || !name || !description || !body) return "参数不完整。";
          const res = hr.distillSkill(empId, { name, description, body });
          return JSON.stringify(res);
        },
      }),
      defineTool({
        name: "archive_idle_employees",
        description: "把长期闲置的非常驻专家转入休眠人才库（保留所有记忆和技能，侧栏隐身）。",
        effect: "write",
        inputSchema: {
          type: "object",
          properties: { idleDays: { type: "number" } },
        },
        execute: args => {
          const days = typeof args.idleDays === "number" ? args.idleDays : 14;
          const archived = hr.archiveIdleEmployees(days);
          return JSON.stringify({ archived: archived.map(e => ({ id: e.id, name: e.name, role: e.role })) });
        },
      }),
      defineTool({
        name: "update_culture",
        description: "把一条老板明确表达的团队品味原则写入 culture.md。",
        effect: "write",
        inputSchema: {
          type: "object",
          properties: { note: { type: "string" } },
          required: ["note"],
        },
        execute: args => {
          const note = asString(args.note, 300);
          if (!note) return "空原则未写入。";
          hr.updateCulture(note);
          return "已写入 culture.md。";
        },
      }),
      defineTool({
        name: "configure_autonomy",
        description: "配置团队自驱巡检开关、每日最大自驱提案配额（0~5）及是否仅在夜间静默时段巡检。",
        effect: "write",
        inputSchema: {
          type: "object",
          properties: {
            enabled: { type: "boolean" },
            dailyMaxProposals: { type: "number" },
            quietHoursOnly: { type: "boolean" },
          },
        },
        execute: args => {
          const updated = autonomy.updateConfig({
            ...(typeof args.enabled === "boolean" ? { enabled: args.enabled } : {}),
            ...(typeof args.dailyMaxProposals === "number" ? { dailyMaxProposals: args.dailyMaxProposals } : {}),
            ...(typeof args.quietHoursOnly === "boolean" ? { quietHoursOnly: args.quietHoursOnly } : {}),
          });
          return JSON.stringify(updated);
        },
      }),
      defineTool({
        name: "trigger_patrol",
        description: "立即触发一次团队自驱与外部 Issue/CI 急救巡检。",
        effect: "write",
        inputSchema: {
          type: "object",
          properties: {
            projectId: { type: "string" },
          },
        },
        execute: async args => {
          const result = await autonomy.runPatrol({
            force: true,
            projectId: asString(args.projectId, 160),
          });
          return JSON.stringify(result);
        },
      }),
    ];
  }

  async function settleChannelPr(
    room: TeamRoomRecord,
    outcome: "merged" | "closed",
    closeReason?: string,
    opts?: { readonly skipWorktreeCleanup?: boolean },
  ): Promise<TeamRoomRecord> {
    if (!opts?.skipWorktreeCleanup && room.worktreePath && room.workspaceRoot && room.worktreeBranch) {
      await cleanupTaskWorktree({
        workspaceRoot: room.workspaceRoot,
        worktreePath: room.worktreePath,
        worktreeBranch: room.worktreeBranch,
      }).catch(() => {});
    }
    const next = store.updateRoom(room.id, {
      status: outcome,
      ...(room.ghPrNumber ? { ghPrState: outcome } : {}),
      writeLockOwner: undefined,
    }) ?? room;

    const now = new Date().toISOString();
    const refLabel = room.ghPrNumber ? `PR #${room.ghPrNumber}` : `本地分支 ${room.worktreeBranch ?? room.title}`;
    const summary = outcome === "merged"
      ? `${refLabel} 已合并上线，隔离分支已清理归档。`
      : `${refLabel} 已关闭（项目终止），隔离分支已销毁，主仓库零污染。`;

    store.appendMessage({
      id: randomUUID(),
      roomId: room.id,
      authorKind: "system",
      authorId: "system",
      content: summary,
      createdAt: now,
    });

    for (const memberId of room.memberIds) {
      store.appendWorklog(memberId, {
        timestamp: now,
        title: room.title,
        roomId: room.id,
        projectId: room.projectId,
        prNumber: room.ghPrNumber,
        outcome,
        summary,
      });
    }

    // Phase 2: Taste distillation into culture.md (deduplicated & capped at 80 lines).
    const distilled = await distillCultureFromOutcome({
      store,
      outcome,
      room: next,
      feedback: closeReason,
      askModel: closeReason ? prompt => askQuickText(prompt, room.projectId) : undefined,
    });
    if (distilled.updated && distilled.rule) {
      store.appendMessage({
        id: randomUUID(),
        roomId: room.id,
        authorKind: "system",
        authorId: "system",
        content: `品味宪章 culture.md 已更新：${distilled.rule}`,
        createdAt: new Date().toISOString(),
      });
    }

    notify();
    options.onChannelNotice?.({
      kind: outcome === "merged" ? "pr_merged" : "pr_closed",
      room: next,
      message: outcome === "merged"
        ? `看到 ${refLabel}（「${room.title}」）已合入，我已清理临时分支并把频道和成员履历归档好了。`
        : `看到 ${refLabel}（「${room.title}」）已关闭，隔离分支和频道已清理干净。`,
    });
    return next;
  }

  async function finalizeDelivery(input: {
    room: TeamRoomRecord;
    qa: TeamEmployeeRecord;
    qaEvidence: QaEvidence;
    ghReady: boolean;
    ghRepo?: string;
    raceCandidates?: readonly TeamRaceCandidateSummary[];
  }): Promise<TeamRoomRecord> {
    let room = input.room;
    const finalWtPath = room.worktreePath;
    const wtBranch = room.worktreeBranch;
    const changed = finalWtPath ? await hasWorktreeChanges(finalWtPath, room.baseCommit) : false;

    const filesBeforeDelivery = finalWtPath ? await listWorktreeChangedFiles(finalWtPath, room.baseCommit) : [];
    const documentsOnly = filesBeforeDelivery.length > 0 && filesBeforeDelivery.every(file => /\.(?:md|txt|svg|html)$/i.test(file));
    const qaBlock = qaBlockReason(input.qaEvidence, changed && !documentsOnly);
    if (qaBlock) throw new Error(`交付被阻塞：${qaBlock}`);
    if (!changed) {
      const documents = !finalWtPath ? await verifiedDocumentArtifacts(room.artifacts) : [];
      if (!documents.length) throw new Error("交付被阻塞：没有符合当前任务的实际改动或已验收文档产物，不能以阶段承诺或 PM 草案代替交付");
    }

    if (changed && finalWtPath && wtBranch) {
      const added = await runGit(finalWtPath, ["add", "-A"]);
      if (added.exitCode !== 0) throw new Error(`无法暂存交付：${added.stderr}`);
      const staged = await runGit(finalWtPath, ["diff", "--cached", "--quiet"]);
      if (staged.exitCode === 1) {
        const committed = await runGit(finalWtPath, ["commit", "-m", `feat: ${room.title}`]);
        if (committed.exitCode !== 0) throw new Error(`无法提交交付：${committed.stderr}`);
      } else if (staged.exitCode !== 0) {
        throw new Error(`无法检查交付暂存区：${staged.stderr}`);
      }
      const files = await listWorktreeChangedFiles(finalWtPath, room.baseCommit);

      const diffArtifact: TeamRoomArtifact = {
        id: `diff-${randomUUID().slice(0, 6)}`,
        kind: "preview",
        title: `${wtBranch}`,
        meta: `${files.length || 1} files · ${files.slice(0, 3).join(", ") || "ready"}`,
        path: finalWtPath,
        createdAt: new Date().toISOString(),
      };
      room = store.updateRoom(room.id, {
        artifacts: [...room.artifacts, diffArtifact],
      }) ?? room;

      if (input.ghReady && input.ghRepo) {
        const prBody = [
          room.ghIssueNumber ? `Closes #${room.ghIssueNumber}` : "",
          "",
          `## 摘要`,
          room.goal ?? room.title,
          "",
          `## QA 验收`,
          `已由 ${input.qa.name} 独立验收通过。\n${input.qaEvidence.text}`,
        ].filter(Boolean).join("\n");
        const labels = room.origin === "employee_proposal"
          ? ["agent-team", "proposal"]
          : room.origin === "external_event"
            ? ["agent-team", "auto-rescue"]
            : ["agent-team"];
        const pr = await gh.pushAndCreatePr({
          cwd: finalWtPath,
          branch: wtBranch,
          title: room.title,
          body: prBody,
          labels,
        });
        if (pr) {
          const deliverMeta: TeamDeliverMeta = {
            title: `PR #${pr.number} · ${room.worktreeBranch}`,
            meta: `${files.length || 1} files · QA passed`,
            tag: room.ghIssueNumber ? `Closes #${room.ghIssueNumber}` : "Open PR",
            ...(input.raceCandidates ? { raceCandidates: input.raceCandidates } : {}),
          };
          room = store.updateRoom(room.id, {
            ghPrNumber: pr.number,
            ghPrUrl: pr.url,
            ghPrState: "open",
            status: "waiting_pr",
          }) ?? room;
          store.appendMessage({
            id: randomUUID(),
            roomId: room.id,
            authorKind: "employee",
            authorId: input.qa.id,
            content: `PR #${pr.number} 已提交，你可以直接去 GitHub 或用 \`gh pr checkout ${pr.number}\` 审阅——合入后我会自动收尾，关闭则会销毁隔离分支。`,
            deliverMeta,
            createdAt: new Date().toISOString(),
          });
          notify();
          options.onChannelNotice?.({
            kind: "pr_opened",
            room,
            message: `「${room.title}」已全自动跑完验收并提了 PR #${pr.number}${room.ghIssueNumber ? `（关联 Issue #${room.ghIssueNumber}）` : ""}，直接去 GitHub 或 gh 看就行——合了我自动收尾，关了我顺手清分支。`,
          });
          return room;
        }
      }

      // Offline / no-remote clean local worktree delivery fallback.
      const localDeliverMeta: TeamDeliverMeta = {
        title: `分支 ${room.worktreeBranch}`,
        meta: `${files.length || 1} files · QA passed`,
        tag: "本地待审",
        ...(input.raceCandidates ? { raceCandidates: input.raceCandidates } : {}),
      };
      room = store.updateRoom(room.id, { status: "waiting_pr" }) ?? room;
      store.appendMessage({
        id: randomUUID(),
        roomId: room.id,
        authorKind: "employee",
        authorId: input.qa.id,
        content: `已完成本地独立分支 \`${room.worktreeBranch}\` 验收（当前未检测到可用 GitHub 远端/gh 登录）。产物已挂在右侧「产物」栏，你可以直接在 Alfi 或右侧栏决定合并或放弃。`,
        deliverMeta: localDeliverMeta,
        createdAt: new Date().toISOString(),
      });
      notify();
      options.onChannelNotice?.({
        kind: "completed",
        room,
        message: `「${room.title}」已在独立分支 \`${room.worktreeBranch}\` 跑完验收，产物整理在频道右侧「产物」栏里。`,
      });
      return room;
    }

    room = store.updateRoom(room.id, { status: "waiting_pr" }) ?? room;
    notify();
    options.onChannelNotice?.({
      kind: "completed",
      room,
      message: `「${room.title}」已经跑完了，产物整理在频道右侧「产物」栏里。`,
    });
    return room;
  }

  async function runRaceLifecycle(
    initialRoom: TeamRoomRecord,
    specText: string,
    ghReady: boolean,
    ghRepo?: string,
  ): Promise<void> {
    let room = initialRoom;
    const coder = store.getEmployee("coder");
    const qa = store.getEmployee("qa") ?? store.getEmployee("pm");
    if (!coder || !qa || !room.workspaceRoot) return;

    // Pick a second coding specialist if available, else have coder run an alternative strategy in branch B.
    const specialist = room.memberIds
      .map(id => store.getEmployee(id))
      .find((e): e is TeamEmployeeRecord => Boolean(e && e.id !== coder.id && !e.isHr && e.toolPolicy === "coding_worktree"));
    const candidateA = coder;
    const candidateB = specialist ?? coder;

    const shortBase = room.id.replace(/[^a-z0-9]/gi, "").slice(-6) || randomUUID().slice(0, 6);
    const allocA = await allocateTaskWorkspace({
      kind: "coding",
      workspaceRoot: room.workspaceRoot,
      projectId: room.projectId,
      shortId: `${shortBase}a`,
      worktreeBaseDir,
    });
    const allocB = await allocateTaskWorkspace({
      kind: "coding",
      workspaceRoot: room.workspaceRoot,
      projectId: room.projectId,
      shortId: `${shortBase}b`,
      worktreeBaseDir,
    });

    if (!allocA.worktreePath || !allocA.worktreeBranch || !allocB.worktreePath || !allocB.worktreeBranch) {
      return;
    }

    store.appendMessage({
      id: randomUUID(),
      roomId: room.id,
      authorKind: "system",
      authorId: "system",
      content: `启动双路径赛马：方案 A（${candidateA.name} · 极简稳健路线）与方案 B（${candidateB.name} · 架构优化路线）正在两个独立 Worktree 并行实现，完成后将由 ${qa.name} 盲评淘汰落选分支。`,
      createdAt: new Date().toISOString(),
    });
    notify();

    const [resA, resB] = await Promise.all([
      runEmployeeTurn(
        room,
        candidateA,
        `【双路径赛马 · 方案 A（最小侵入、稳健优先）】\n标题：${room.title}\n目标：${room.goal ?? room.title}\nPM 方案：${specText}\n请在当前隔离 Worktree 实现方案 A 并跑相关测试，简短总结改动与验证结果。`,
        { cwd: allocA.worktreePath, trackRoomActive: false },
      ),
      runEmployeeTurn(
        room,
        candidateB,
        `【双路径赛马 · 方案 B（更佳扩展性/交互体验的替代方案）】\n标题：${room.title}\n目标：${room.goal ?? room.title}\nPM 方案：${specText}\n请在当前隔离 Worktree 实现与常规不同的替代方案 B 并跑相关测试，简短总结改动与验证结果。`,
        { cwd: allocB.worktreePath, trackRoomActive: false },
      ),
    ]);

    const filesA = await listWorktreeChangedFiles(allocA.worktreePath, allocA.baseCommit);
    const filesB = await listWorktreeChangedFiles(allocB.worktreePath, allocB.baseCommit);
    const diffStatA = (await runGit(allocA.worktreePath, ["diff", "--stat"])).stdout.trim();
    const diffStatB = (await runGit(allocB.worktreePath, ["diff", "--stat"])).stdout.trim();

    // Blind QA evaluation: hide author names, judge purely by goal fit, diff simplicity, and test evidence.
    const judgePrompt = [
      "你是双路径赛马的盲评裁判。以下两份实现已隐去作者，请仅基于需求匹配度、改动简洁度与测试证据打分（0-100）并选出胜者。",
      `需求：${room.goal ?? room.title}`,
      "",
      `## 匿名方案 A`,
      `改动文件：${filesA.join(", ") || "（无改动）"}`,
      diffStatA ? `Diff Stat:\n${diffStatA}` : "",
      `实现与自测说明：${resA.text.slice(0, 800)}`,
      "",
      `## 匿名方案 B`,
      `改动文件：${filesB.join(", ") || "（无改动）"}`,
      diffStatB ? `Diff Stat:\n${diffStatB}` : "",
      `实现与自测说明：${resB.text.slice(0, 800)}`,
      "",
      '请严格输出 JSON：{"winner":"A"|"B","scoreA":88,"scoreB":76,"reason":"一句话盲评结论"}',
    ].filter(Boolean).join("\n");

    const judgeRaw = await askQuickText(judgePrompt, room.projectId);
    let winner: "A" | "B" = filesB.length > 0 && filesA.length === 0 ? "B" : "A";
    let scoreA = filesA.length > 0 ? 84 : 50;
    let scoreB = filesB.length > 0 ? 80 : 50;
    let reason = winner === "A" ? "方案 A 改动更收敛、边界清晰，盲评胜出。" : "方案 B 结构更清晰、体验更优，盲评胜出。";

    if (judgeRaw) {
      const jsonMatch = /\{[\s\S]*\}/.exec(judgeRaw);
      if (jsonMatch?.[0]) {
        try {
          const parsed = JSON.parse(jsonMatch[0]) as { winner?: string; scoreA?: number; scoreB?: number; reason?: string };
          if (parsed.winner === "A" || parsed.winner === "B") winner = parsed.winner;
          if (typeof parsed.scoreA === "number") scoreA = Math.max(0, Math.min(100, Math.round(parsed.scoreA)));
          if (typeof parsed.scoreB === "number") scoreB = Math.max(0, Math.min(100, Math.round(parsed.scoreB)));
          if (typeof parsed.reason === "string" && parsed.reason.trim()) reason = parsed.reason.trim();
        } catch {
          // Keep deterministic winner.
        }
      }
    }

    const winAlloc = winner === "A" ? allocA : allocB;
    const loseAlloc = winner === "A" ? allocB : allocA;

    // Destroy losing worktree cleanly (zero repo pollution!).
    await cleanupTaskWorktree({
      workspaceRoot: room.workspaceRoot,
      worktreePath: loseAlloc.worktreePath,
      worktreeBranch: loseAlloc.worktreeBranch,
    }).catch(() => {});

    // Also clean any initial single worktree allocated on channel creation if different.
    if (room.worktreePath && room.worktreePath !== winAlloc.worktreePath) {
      await cleanupTaskWorktree({
        workspaceRoot: room.workspaceRoot,
        worktreePath: room.worktreePath,
        worktreeBranch: room.worktreeBranch,
      }).catch(() => {});
    }

    room = store.updateRoom(room.id, {
      worktreePath: winAlloc.worktreePath,
      worktreeBranch: winAlloc.worktreeBranch,
      baseCommit: winAlloc.baseCommit,
      turnsUsed: room.turnsUsed + 3,
    }) ?? room;

    const raceCandidates: TeamRaceCandidateSummary[] = [
      {
        label: "A",
        employeeId: candidateA.id,
        employeeName: candidateA.name,
        branch: allocA.worktreeBranch,
        score: scoreA,
        summary: resA.text.slice(0, 140),
        winner: winner === "A",
      },
      {
        label: "B",
        employeeId: candidateB.id,
        employeeName: candidateB.name,
        branch: allocB.worktreeBranch,
        score: scoreB,
        summary: resB.text.slice(0, 140),
        winner: winner === "B",
      },
    ];

    store.appendMessage({
      id: randomUUID(),
      roomId: room.id,
      authorKind: "employee",
      authorId: qa.id,
      content: `双路径盲评完成：**方案 ${winner}** 胜出（A: ${scoreA} 分 vs B: ${scoreB} 分）。${reason} 落选分支已自动销毁。`,
      deliverMeta: {
        title: `盲评胜出 · 方案 ${winner}`,
        meta: `A ${scoreA} 分 vs B ${scoreB} 分 · 落选分支已清理`,
        tag: "Race",
        raceCandidates,
      },
      createdAt: new Date().toISOString(),
    });
    notify();

    const winnerQa = await runEmployeeTurn(room, qa,
      `请独立验收胜出方案。原始需求：${room.goal ?? room.title}\n${QA_ACCEPTANCE_INSTRUCTIONS}`,
      { cwd: winAlloc.worktreePath });
    store.appendMessage({ id: randomUUID(), roomId: room.id, authorKind: "employee", authorId: qa.id,
      content: winnerQa.text, createdAt: new Date().toISOString() });
    await finalizeDelivery({
      room,
      qa,
      qaEvidence: winnerQa.evidence,
      ghReady,
      ghRepo,
      raceCandidates,
    });
  }

  async function runChannelLifecycle(initialRoom: TeamRoomRecord): Promise<void> {
    let room = initialRoom;
    const pm = store.getEmployee("pm");
    const coder = store.getEmployee("coder");
    const qa = store.getEmployee("qa");

    try {
      const ghReady = room.workspaceRoot ? await gh.isAvailable(room.workspaceRoot) : false;
      ghAvailableCached = ghReady;
      const ghRepo = room.workspaceRoot && ghReady ? await gh.detectRepo(room.workspaceRoot) : undefined;
      if (ghRepo) {
        room = store.updateRoom(room.id, { ghRepo }) ?? room;
      }

      // 1) PM quick read-only survey & spec + GitHub Issue.
      let specText = room.goal ?? room.title;
      if (pm) {
        const pmRes = await runEmployeeTurn(
          room,
          pm,
          `需求标题：${room.title}\n需求目标：${room.goal ?? room.title}\n请先只读快速勘察相关代码（如适用），给出极简方案与验收清单（不超过 200 字），方便研发直接开工。`,
          { cwd: room.workspaceRoot },
        );
        specText = pmRes.text;

        let issueNumber: number | undefined;
        let issueUrl: string | undefined;
        if (ghReady && ghRepo && room.workspaceRoot) {
          const labels = room.origin === "employee_proposal"
            ? ["agent-team", "proposal"]
            : room.origin === "external_event"
              ? ["agent-team", "auto-rescue"]
              : ["agent-team"];
          const created = await gh.createIssue({
            cwd: room.workspaceRoot,
            title: room.title,
            body: `## 需求目标\n${room.goal ?? room.title}\n\n## 方案与验收（${pm.name}）\n${specText}`,
            labels,
          });
          if (created) {
            issueNumber = created.number;
            issueUrl = created.url;
          }
        }

        const safeRoomDir = room.id.replace(/[^a-zA-Z0-9_-]/g, "-");
        const specArtifactDir = join(options.directory, "team-artifacts", safeRoomDir);
        await mkdir(specArtifactDir, { recursive: true });
        const specPath = join(specArtifactDir, "spec.md");
        await writeFile(specPath, `# ${room.title}\n\n${specText}\n`, "utf8");
        const specArtifact: TeamRoomArtifact = {
          id: `doc-${randomUUID().slice(0, 6)}`,
          kind: "doc",
          title: `${room.title.slice(0, 18)}-spec.md`,
          meta: `${pm.name} · 方案与验收清单`,
          path: specPath,
          createdAt: new Date().toISOString(),
        };

        room = store.updateRoom(room.id, {
          ...(issueNumber ? { ghIssueNumber: issueNumber, ghIssueUrl: issueUrl } : {}),
          artifacts: [...room.artifacts, specArtifact],
          turnsUsed: room.turnsUsed + 1,
        }) ?? room;

        store.appendMessage({
          id: randomUUID(),
          roomId: room.id,
          authorKind: "employee",
          authorId: pm.id,
          content: issueNumber
            ? `已建好 Issue #${issueNumber}，方案如下，交 @${coder?.name ?? "研发"} 在独立分支推进：\n${specText}`
            : `${specText}${coder ? `\n交 @${coder.name} 继续推进。` : ""}`,
          ...(pmRes.sideChatRoomId ? { sideChatRoomId: pmRes.sideChatRoomId } : {}),
          createdAt: new Date().toISOString(),
        });
        notify();
      }

      // Phase 3: Dual-path race mode branches here into parallel worktrees + blind QA judge!
      if (room.mode === "race" && room.workspaceRoot && coder) {
        await runRaceLifecycle(room, specText, ghReady, ghRepo);
        return;
      }

      // 2) Standard Coder implementation inside isolated worktree (if coding repo).
      if (coder && room.worktreePath) {
        room = store.updateRoom(room.id, { writeLockOwner: coder.id }) ?? room;
        const coderRes = await runEmployeeTurn(
          room,
          coder,
          `请严格按照下面方案在当前隔离 Worktree 中完成最小、干净的代码实现，并运行相关测试验证：\n\n标题：${room.title}\n目标：${room.goal ?? room.title}\nPM 方案：${specText}\n\n注意：不要执行 git push 或 gh pr merge；改完后简短说明改了哪些文件与测试结果。`,
          { cwd: room.worktreePath },
        );
        room = store.updateRoom(room.id, { writeLockOwner: undefined, turnsUsed: room.turnsUsed + 1 }) ?? room;
        store.appendMessage({
          id: randomUUID(),
          roomId: room.id,
          authorKind: "employee",
          authorId: coder.id,
          content: `${coderRes.text}${qa ? `\n@${qa.name} 请独立验收。` : ""}`,
          ...(coderRes.sideChatRoomId ? { sideChatRoomId: coderRes.sideChatRoomId } : {}),
          createdAt: new Date().toISOString(),
        });
        notify();

        // 3) QA independent adversarial verification (+ 1 automatic fix loop if [REJECT] + Phase 2 Skill Distillation!).
        if (qa) {
          let qaApproved = false;
          let qaEvidence: QaEvidence = { text: "", status: "unknown", checks: [] };
          let lastQaMsgId: string | undefined;
          let rejectionNoteForSkill: string | undefined;
          let fixSummaryForSkill: string | undefined;

          for (let attempt = 0; attempt < 2; attempt++) {
            const wtPath = room.worktreePath;
            if (!wtPath) break;
            const diffFiles = await listWorktreeChangedFiles(wtPath, room.baseCommit);
            const qaRes = await runEmployeeTurn(
              room,
              qa,
              `请独立对抗验收当前 Worktree 改动。\n原始需求：${room.goal ?? room.title}\n改动文件：${diffFiles.join(", ") || "（请用 git status / diff 核查）"}\n请检查边界条件并跑相关单测。${QA_ACCEPTANCE_INSTRUCTIONS}`,
              { cwd: wtPath },
            );
            qaEvidence = qaRes.evidence;
            const documentsOnly = diffFiles.length > 0 && diffFiles.every(file => /\.(?:md|txt|svg|html)$/i.test(file));
            const rejected = qaBlockReason(qaEvidence, !documentsOnly) !== undefined;
            const cleanQaText = qaRes.text.replace(/^\s*\[REJECT\]\s*/i, "").trim();
            const qaMsg = store.appendMessage({
              id: randomUUID(),
              roomId: room.id,
              authorKind: "employee",
              authorId: qa.id,
              content: cleanQaText,
              ...(rejected ? { kind: "bug" as const } : {}),
              createdAt: new Date().toISOString(),
            });
            lastQaMsgId = qaMsg.id;
            room = store.updateRoom(room.id, { turnsUsed: room.turnsUsed + 1 }) ?? room;
            notify();

            if (!rejected || attempt === 1) {
              qaApproved = !rejected;
              break;
            }

            // Coder fixes QA's rejected issue (quoting QA's message!).
            rejectionNoteForSkill = cleanQaText;
            room = store.updateRoom(room.id, { writeLockOwner: coder.id }) ?? room;
            const fixRes = await runEmployeeTurn(
              room,
              coder,
              `QA ${qa.name} 发现了以下问题并打回：\n${cleanQaText}\n请在当前 Worktree 中直接修复并重新跑绿测试。`,
              { cwd: wtPath },
            );
            fixSummaryForSkill = fixRes.text;
            room = store.updateRoom(room.id, { writeLockOwner: undefined, turnsUsed: room.turnsUsed + 1 }) ?? room;
            store.appendMessage({
              id: randomUUID(),
              roomId: room.id,
              authorKind: "employee",
              authorId: coder.id,
              content: `${fixRes.text}\n@${qa.name} 已修复，请复测。`,
              replyToMessageId: lastQaMsgId,
              createdAt: new Date().toISOString(),
            });
            notify();
          }

          // Phase 2: Auto-distill a reusable SKILL.md when Coder recovers from a real QA rejection!
          if (qaApproved && rejectionNoteForSkill && fixSummaryForSkill) {
            const distilled = await distillSkillFromRecovery({
              hr,
              employeeId: coder.id,
              room,
              rejectionNote: rejectionNoteForSkill,
              fixSummary: fixSummaryForSkill,
              askModel: prompt => askQuickText(prompt, room.projectId),
            });
            room = store.updateRoom(room.id, {
              artifacts: [...room.artifacts, distilled.artifact],
            }) ?? room;
            store.appendMessage({
              id: randomUUID(),
              roomId: room.id,
              authorKind: "system",
              authorId: "system",
              content: `已将本次踩坑修复沉淀为 ${coder.name} 的专属技能 \`${distilled.skillName}\`（可在右侧「产物」栏或员工档案查看）。`,
              createdAt: new Date().toISOString(),
            });
            notify();
          }

          await finalizeDelivery({
            room,
            qa,
            qaEvidence,
            ghReady,
            ghRepo,
          });
          return;
        }
      }

      // Document-only tasks still require a readable deliverable and independent acceptance.
      if (room.worktreePath) throw new Error("交付被阻塞：缺少研发或 QA 实际执行与验收结果");
      if (!qa) throw new Error("交付被阻塞：缺少独立 QA 验收成员");
      const documents = await verifiedDocumentArtifacts(room.artifacts);
      if (!documents.length) throw new Error("交付被阻塞：没有可读取的文档产物");
      const docQa = await runEmployeeTurn(room, qa,
        `请按原始需求验收文档产物，不能将后续研发计划当作已经完成的实现。\n原始需求：${room.goal ?? room.title}\n产物：${documents.map(doc => doc.path).join(", ")}\n${QA_ACCEPTANCE_INSTRUCTIONS}`,
        { cwd: room.workspaceRoot });
      store.appendMessage({ id: randomUUID(), roomId: room.id, authorKind: "employee", authorId: qa.id,
        content: docQa.text, createdAt: new Date().toISOString() });
      await finalizeDelivery({ room, qa, qaEvidence: docQa.evidence, ghReady, ghRepo });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      room = store.updateRoom(room.id, { status: "failed", writeLockOwner: undefined }) ?? room;
      store.appendMessage({
        id: randomUUID(),
        roomId: room.id,
        authorKind: "system",
        authorId: "system",
        content: `自动推进遇到异常已停止：${msg}`,
        createdAt: new Date().toISOString(),
      });
      notify();
      options.onChannelNotice?.({
        kind: "failed",
        room,
        message: `「${room.title}」推进时出了点状况（${msg}），详情留在频道里了。`,
      });
    }
  }

  async function syncChannelGh(roomId: string): Promise<TeamRoomRecord | undefined> {
    const room = store.getRoom(roomId);
    if (!room || room.kind !== "channel" || !room.ghPrNumber || !room.workspaceRoot) return room;
    if (room.ghPrState === "merged" || room.ghPrState === "closed") return room;

    const inspected = await gh.inspectPr(room.workspaceRoot, room.ghPrNumber);
    if (!inspected) return room;

    const prevSync = store.getPrSyncState(room.id);
    const processed = new Set(prevSync?.processedCommentIds ?? []);

    if (inspected.state === "MERGED") {
      const lastComment = inspected.comments.at(-1)?.body;
      return settleChannelPr(room, "merged", lastComment);
    }
    if (inspected.state === "CLOSED") {
      const lastComment = inspected.comments.at(-1)?.body;
      return settleChannelPr(room, "closed", lastComment);
    }

    // Phase 2: Auto-rebase when PR becomes CONFLICTING!
    if (
      inspected.mergeable === "CONFLICTING"
      && prevSync?.lastMergeable !== "CONFLICTING"
      && room.worktreePath
      && room.worktreeBranch
      && !activeRuntimes.has(room.id)
    ) {
      const wtPath = room.worktreePath;
      const wtBranch = room.worktreeBranch;
      const prNum = room.ghPrNumber;
      const task = (async () => {
        const baseBranch = gh.detectDefaultBranch ? await gh.detectDefaultBranch(room.workspaceRoot!) : "main";
        const rebaseResult = gh.rebaseAndPush
          ? await gh.rebaseAndPush({ cwd: wtPath, branch: wtBranch, baseBranch })
          : { ok: false, detail: "rebase_unsupported" };

        if (rebaseResult.ok) {
          store.appendMessage({
            id: randomUUID(),
            roomId: room.id,
            authorKind: "system",
            authorId: "system",
            content: `检测到 PR #${prNum} 与 \`${baseBranch}\` 产生冲突，已自动完成 Rebase 并推送更新（\`--force-with-lease\`）。`,
            createdAt: new Date().toISOString(),
          });
          await gh.commentOnPr(wtPath, prNum, `已自动 Rebase 到最新 \`${baseBranch}\` 并推送更新，PR 恢复可合并状态。`).catch(() => {});
          notify();
          return;
        }

        // If automatic rebase hit code conflicts, wake Coder to resolve and test cleanly.
        const coder = store.getEmployee("coder");
        if (coder) {
          const res = await runEmployeeTurn(
            room,
            coder,
            `GitHub PR #${prNum} 与目标分支 \`${baseBranch}\` 存在合并冲突（${rebaseResult.detail}）。请在当前 Worktree 同步最新 \`origin/${baseBranch}\`、解决冲突并跑绿测试。`,
            { cwd: wtPath },
          );
          if (await hasWorktreeChanges(wtPath)) {
            await runGit(wtPath, ["add", "-A"]);
            await runGit(wtPath, ["commit", "-m", `chore: resolve conflicts with ${baseBranch}`]);
            await runGit(wtPath, ["push", "--force-with-lease", "origin", wtBranch]);
          }
          store.appendMessage({
            id: randomUUID(),
            roomId: room.id,
            authorKind: "employee",
            authorId: coder.id,
            content: `已处理 PR #${prNum} 冲突：${res.text}`,
            createdAt: new Date().toISOString(),
          });
          await gh.commentOnPr(wtPath, prNum, `已解决与 \`${baseBranch}\` 的冲突并更新分支：${res.text.slice(0, 260)}`).catch(() => {});
          notify();
        }
      })().finally(() => { inFlight.delete(task); });
      inFlight.add(task);
    }

    // Phase 2: Smart PR Review Comment Routing (PM for product/spec comments, Coder for code/bug comments).
    const newComments = inspected.comments.filter(c => !processed.has(c.id));
    for (const c of newComments) {
      processed.add(c.id);
      store.appendMessage({
        id: randomUUID(),
        roomId: room.id,
        authorKind: "user",
        authorId: "user",
        content: `[GitHub PR #${room.ghPrNumber} 评论] ${c.body}`,
        createdAt: c.createdAt,
      });
    }

    store.upsertPrSyncState({
      roomId: room.id,
      lastHeadSha: inspected.headSha,
      lastMergeable: inspected.mergeable,
      processedCommentIds: [...processed],
      lastSyncedAt: new Date().toISOString(),
    });

    if (newComments.length > 0 && !activeRuntimes.has(room.id)) {
      const combinedComment = newComments.map(c => c.body).join("\n");
      const targetRole = classifyPrReviewComment(combinedComment);
      const responder = store.getEmployee(targetRole) ?? store.getEmployee("coder");
      if (responder) {
        const task = (async () => {
          const res = await runEmployeeTurn(
            room,
            responder,
            targetRole === "pm"
              ? `老板在 GitHub PR #${room.ghPrNumber} 留了产品/方案评论：\n${newComments.map(c => `- ${c.body}`).join("\n")}\n请先给出清晰的产品结论或范围调整建议；如需研发改代码请明确说明改动点。`
              : `老板在 GitHub PR #${room.ghPrNumber} 留了新评论：\n${newComments.map(c => `- ${c.body}`).join("\n")}\n请在当前 Worktree 修复并跑绿测试。`,
            { cwd: targetRole === "pm" ? room.workspaceRoot : room.worktreePath },
          );
          if (targetRole === "coder" && room.worktreePath && room.worktreeBranch && await hasWorktreeChanges(room.worktreePath)) {
            await runGit(room.worktreePath, ["add", "-A"]);
            await runGit(room.worktreePath, ["commit", "-m", `fix: address review comments on #${room.ghPrNumber}`]);
            await runGit(room.worktreePath, ["push", "origin", room.worktreeBranch]);
            await gh.commentOnPr(room.worktreePath, room.ghPrNumber!, `已按评论修改并推送更新：${res.text.slice(0, 300)}`);
          } else if (targetRole === "pm" && room.workspaceRoot) {
            await gh.commentOnPr(room.workspaceRoot, room.ghPrNumber!, `${responder.name}（${responder.role}）回复：${res.text.slice(0, 300)}`);
          }
          store.appendMessage({
            id: randomUUID(),
            roomId: room.id,
            authorKind: "employee",
            authorId: responder.id,
            content: res.text,
            createdAt: new Date().toISOString(),
          });
          notify();
        })().finally(() => { inFlight.delete(task); });
        inFlight.add(task);
      }
    }

    notify();
    return store.getRoom(room.id);
  }

  async function launchChannelInternal(input: LaunchChannelInput): Promise<TeamRoomRecord> {
    const now = new Date().toISOString();
    const shortId = randomUUID().replace(/-/g, "").slice(0, 8);
    const roomId = `ch-${shortId}`;

    const defaults = await readGlobalDefaults(configDir).catch(() => ({} as Awaited<ReturnType<typeof readGlobalDefaults>>));
    const matchedProject = input.projectId ? options.registry.configs.get(input.projectId) : undefined;
    const workspaceRoot = matchedProject?.workspaceRoot ?? defaultWorkspacePath(configDir, defaults);
    const projectName = matchedProject ? basename(matchedProject.workspaceRoot) : undefined;
    const mode: TeamChannelMode = input.mode === "race" ? "race" : "standard";

    let worktreePath: string | undefined;
    let worktreeBranch: string | undefined;
    let baseCommit: string | undefined;

    if (matchedProject && mode === "standard") {
      const alloc = await allocateTaskWorkspace({
        kind: "coding",
        workspaceRoot: matchedProject.workspaceRoot,
        projectId: input.projectId,
        shortId,
        worktreeBaseDir,
      });
      worktreePath = alloc.worktreePath;
      worktreeBranch = alloc.worktreeBranch;
      baseCommit = alloc.baseCommit;
    }

    const defaultMembers = ["pm", "coder", "qa"].filter(id => Boolean(store.getEmployee(id)));
    const matchedSpecialists = input.memberIds ? [] : matchActiveSpecialists(input.title, input.goal);
    const memberIds = [...new Set([...(input.memberIds ?? [...defaultMembers, ...matchedSpecialists])])];

    const room = store.createRoom({
      id: roomId,
      kind: "channel",
      title: input.title.trim(),
      goal: input.goal.trim(),
      mode,
      origin: input.origin ?? "user",
      ...(input.proposerId ? { proposerId: input.proposerId } : {}),
      ...(matchedProject && input.projectId ? { projectId: input.projectId, projectName } : {}),
      workspaceRoot,
      ...(worktreePath ? { worktreePath, worktreeBranch, baseCommit } : {}),
      status: "running",
      memberIds,
      artifacts: [],
      turnsUsed: 0,
      maxTurns: 16,
      createdAt: now,
      updatedAt: now,
    });

    notify();

    const task = runChannelLifecycle(room).finally(() => { inFlight.delete(task); });
    inFlight.add(task);
    return room;
  }

  // Background lightweight PR watcher (runs only when there are open PR channels).
  const prPollMs = options.prPollIntervalMs ?? DEFAULT_PR_POLL_MS;
  const prTimer = setInterval(() => {
    if (closed) return;
    const openChannels = store.listRooms({ kind: "channel", activeOnly: true }).filter(c => c.ghPrNumber && c.ghPrState === "open");
    if (openChannels.length === 0) return;
    const job = (async () => {
      for (const ch of openChannels) {
        if (closed) break;
        await syncChannelGh(ch.id).catch(() => {});
      }
    })().finally(() => { inFlight.delete(job); });
    inFlight.add(job);
  }, prPollMs);
  prTimer.unref?.();

  // Recover channels left in "running" state across a server restart so they never spin forever.
  for (const ch of store.listRooms({ kind: "channel", activeOnly: true })) {
    if (ch.status !== "running") continue;
    store.updateRoom(ch.id, { status: "failed", writeLockOwner: undefined });
    store.appendMessage({
      id: randomUUID(),
      roomId: ch.id,
      authorKind: "system",
      authorId: "system",
      content: ch.worktreeBranch
        ? `上次自动推进因服务重启中断，隔离分支 \`${ch.worktreeBranch}\` 仍完整保留——你可以随时发消息继续推进（例如 @苏柠 复测），或在右侧栏直接结项。`
        : "上次自动推进因服务重启中断，你可以随时发消息继续推进。",
      createdAt: new Date().toISOString(),
    });
  }

  // Phase 2: Periodic idle specialist archiving (startup + every 12h).
  hr.archiveIdleEmployees(14);
  const idleTimer = setInterval(() => {
    if (closed) return;
    hr.archiveIdleEmployees(14);
  }, DEFAULT_IDLE_ARCHIVE_MS);
  idleTimer.unref?.();

  // Phase 3: Budget-guarded autonomy & external Bug/CI patrol timer.
  const patrolMs = options.patrolIntervalMs ?? DEFAULT_PATROL_POLL_MS;
  const patrolTimer = setInterval(() => {
    if (closed) return;
    if (!autonomy.hasBudget().ok) return;
    const job = autonomy.runPatrol().then(() => undefined).catch(() => undefined).finally(() => { inFlight.delete(job); });
    inFlight.add(job);
  }, patrolMs);
  patrolTimer.unref?.();

  function buildStateView(): TeamsStateView {
    const allChannels = store.listRooms({ kind: "channel", limit: 100 });
    const activeChannels = allChannels.filter(c => c.status !== "merged" && c.status !== "closed");
    const archivedChannelCount = allChannels.length - activeChannels.length;

    const groupsMap = new Map<string, { name: string; projectId?: string; channels: TeamChannelSummary[] }>();
    for (const ch of activeChannels) {
      const groupName = ch.projectName ?? "通用 · 跨项目";
      const key = ch.projectId ?? "__general__";
      let bucket = groupsMap.get(key);
      if (!bucket) {
        bucket = { name: groupName, ...(ch.projectId ? { projectId: ch.projectId } : {}), channels: [] };
        groupsMap.set(key, bucket);
      }
      const proposer = ch.proposerId ? store.getEmployee(ch.proposerId) : undefined;
      bucket.channels.push({
        id: ch.id,
        title: ch.title,
        group: groupName,
        ...(ch.projectId ? { projectId: ch.projectId } : {}),
        origin: ch.origin,
        ...(proposer ? { proposerName: proposer.name } : {}),
        status: ch.status,
        ...(ch.ghIssueNumber ? { ghIssueNumber: ch.ghIssueNumber } : {}),
        ...(ch.ghPrNumber ? { ghPrNumber: ch.ghPrNumber } : {}),
        ...(ch.ghPrState ? { ghPrState: ch.ghPrState } : {}),
        updatedAt: ch.updatedAt,
      });
    }

    const channelGroups: TeamSidebarGroup[] = [...groupsMap.values()];
    const allEmployees = store.listEmployees({ includeDormant: true });
    const activeEmployees = allEmployees.filter(e => e.status === "active");
    const dormantCount = allEmployees.length - activeEmployees.length;
    const openPrCount = activeChannels.filter(c => c.ghPrState === "open").length;

    return {
      instanceId: options.instanceId,
      sequence,
      ghAvailable: ghAvailableCached,
      openPrCount,
      channelGroups,
      archivedChannelCount,
      employees: activeEmployees,
      dormantCount,
      autonomy: autonomy.getConfig(),
    };
  }

  function buildRoomView(roomId: string): TeamRoomView | undefined {
    const room = store.getRoom(roomId);
    if (!room) return undefined;
    const members = room.memberIds
      .map(id => store.getEmployee(id))
      .filter((emp): emp is TeamEmployeeRecord => Boolean(emp));

    const rawMessages = store.listMessages(room.id, 120);
    const messages: TeamMessageView[] = rawMessages.map(msg => {
      const emp = msg.authorKind === "employee" ? store.getEmployee(msg.authorId) : undefined;
      let sideChat: TeamSideChatPreview | undefined;
      if (msg.sideChatRoomId) {
        const scRoom = store.getRoom(msg.sideChatRoomId);
        const scMsgs = store.listMessages(msg.sideChatRoomId, 12);
        if (scRoom) {
          sideChat = {
            roomId: scRoom.id,
            label: scRoom.title,
            messages: scMsgs.map(sm => ({
              authorName: store.getEmployee(sm.authorId)?.name ?? sm.authorId,
              content: sm.content,
            })),
          };
        }
      }
      return {
        ...msg,
        authorName: msg.authorKind === "user"
          ? "我"
          : msg.authorKind === "alfi"
            ? "Alfi"
            : msg.authorKind === "system"
              ? "系统"
              : (emp?.name ?? msg.authorId),
        ...(emp ? { authorRole: emp.role, authorInitial: emp.initial, authorTone: emp.avatarTone } : {}),
        ...(sideChat ? { sideChat } : {}),
      };
    });

    const ghLinks: TeamGhLink[] = [];
    if (room.ghIssueNumber) {
      ghLinks.push({
        kind: "issue",
        number: room.ghIssueNumber,
        state: room.status === "merged" || room.status === "closed" ? "closed" : "open",
        title: room.title,
        ...(room.ghIssueUrl ? { url: room.ghIssueUrl } : {}),
        meta: room.ghRepo,
        command: `gh issue view ${room.ghIssueNumber}`,
      });
    }
    if (room.ghPrNumber) {
      ghLinks.push({
        kind: "pr",
        number: room.ghPrNumber,
        state: room.ghPrState ?? "open",
        title: room.title,
        ...(room.ghPrUrl ? { url: room.ghPrUrl } : {}),
        meta: room.worktreeBranch,
        command: `gh pr checkout ${room.ghPrNumber}`,
      });
    }

    const active = activeRuntimes.get(room.id);
    const syncState = store.getPrSyncState(room.id);
    return {
      instanceId: options.instanceId,
      sequence,
      room,
      members,
      messages,
      artifacts: room.artifacts,
      ghLinks,
      busy: Boolean(active),
      ...(active ? { activeActorId: active.employeeId } : {}),
      ...(syncState?.lastMergeable ? { lastMergeable: syncState.lastMergeable } : {}),
    };
  }

  return {
    store,
    hr,
    gh,

    async getState() {
      const anyProject = options.registry.configs.values().next().value;
      ghAvailableCached = await gh.isAvailable(anyProject?.workspaceRoot).catch(() => false);
      return buildStateView();
    },

    peekState: buildStateView,
    getRoomView: buildRoomView,

    async getEmployeeProfile(employeeId) {
      const emp = store.getEmployee(employeeId);
      if (!emp) return undefined;
      const anyProject = options.registry.configs.values().next().value;
      const skills = await hr.getEmployeeSkills(employeeId, anyProject?.workspaceRoot);
      const worklog = store.readWorklog(employeeId, 20);
      const memoryHighlights: string[] = [];
      if (options.memoryService) {
        const indexMd = await options.memoryService.store.readIndex({ type: "bot", id: employeeId }).catch(() => undefined);
        if (indexMd) {
          for (const line of indexMd.split(/\r?\n/)) {
            const trimmed = line.trim();
            if (trimmed.startsWith("- ")) memoryHighlights.push(trimmed.slice(2));
          }
        }
      }
      const dormant = emp.isHr
        ? store.listEmployees({ includeDormant: true })
          .filter(e => e.status === "dormant")
          .map(e => ({ id: e.id, name: e.name, role: e.role, lastActiveAt: e.lastActiveAt }))
        : undefined;

      return {
        employee: emp,
        skills,
        worklog,
        memoryHighlights: memoryHighlights.slice(0, 10),
        ...(emp.isHr ? {
          cultureMarkdown: store.readCulture(),
          dormantEmployees: dormant,
          autonomy: autonomy.getConfig(),
        } : {}),
      };
    },

    launchChannel: launchChannelInternal,

    async sendRoomMessage(roomId, input) {
      const room = store.getRoom(roomId);
      if (!room) throw Object.assign(new Error("ROOM_NOT_FOUND"), { status: 404, code: "ROOM_NOT_FOUND" });
      const content = input.content.trim();
      if (!content) throw Object.assign(new Error("EMPTY_MESSAGE"), { status: 400, code: "EMPTY_MESSAGE" });

      const userMsg = store.appendMessage({
        id: randomUUID(),
        roomId: room.id,
        authorKind: "user",
        authorId: "user",
        content,
        ...(input.replyToMessageId ? { replyToMessageId: input.replyToMessageId } : {}),
        createdAt: new Date().toISOString(),
      });
      notify();

      // If an agent is actively running in this room, steer it non-blockingly!
      const live = activeRuntimes.get(room.id);
      if (live?.runtime) {
        const quoted = input.replyToMessageId ? store.getMessage(input.replyToMessageId) : undefined;
        const steerText = quoted
          ? `老板引用了之前的消息（「${quoted.content.slice(0, 120)}」）并插话：${content}`
          : `老板插话：${content}`;
        void live.runtime.steer?.(steerText)?.catch(() => {});
        return { message: userMsg, room: buildRoomView(room.id)! };
      }

      // Otherwise schedule a background response from the right employee.
      const task = (async () => {
        try {
          if (room.kind === "dm") {
            const empId = room.memberIds[0];
            const emp = empId ? store.getEmployee(empId) : undefined;
            if (!emp) return;
            const history = store.listMessages(room.id, 16)
              .map(m => `${m.authorKind === "user" ? "老板" : emp.name}：${m.content}`)
              .join("\n");
            let reply: string;
            let deliverMeta: TeamDeliverMeta | undefined;
            if (emp.isHr) {
              const anyProject = options.registry.configs.values().next().value;
              reply = await runOneShotTextModel(
                emp,
                room,
                `以下是近期私聊记录：\n${history}\n\n请直接回复老板最后一句，需要操作员工、技能、培训、自驱配置或巡检时调用对应工具。`,
                buildHrTools(anyProject?.workspaceRoot),
              );
            } else {
              const res = await runEmployeeTurn(room, emp, `以下是近期 1v1 私聊记录：\n${history}\n\n请自然简洁地回复老板；如老板让你牵头立项、规划落地或拉同事开干，请立即调用 propose_channel 工具创建频道。`);
              reply = res.text;
              if (res.launchedChannel) {
                deliverMeta = {
                  title: `# ${res.launchedChannel.title}`,
                  meta: res.launchedChannel.mode === "race" ? "双路径赛马频道 · 自动推进中" : "已拉起需求频道 · 自动推进中",
                  tag: "进入频道",
                  channelId: res.launchedChannel.id,
                };
              }
            }
            store.appendMessage({
              id: randomUUID(),
              roomId: room.id,
              authorKind: "employee",
              authorId: emp.id,
              content: reply,
              ...(deliverMeta ? { deliverMeta } : {}),
              createdAt: new Date().toISOString(),
            });
            notify();
          } else if (room.kind === "channel") {
            // Auto-invite any active employee explicitly @mentioned in the channel!
            const allActive = store.listEmployees();
            let currentRoom = room;
            for (const candidate of allActive) {
              if (!candidate.isHr && content.includes(`@${candidate.name}`) && !currentRoom.memberIds.includes(candidate.id)) {
                currentRoom = store.updateRoom(currentRoom.id, {
                  memberIds: [...currentRoom.memberIds, candidate.id],
                }) ?? currentRoom;
              }
            }

            // Pick responder: explicit @mention > author of quoted message > coder > first member.
            const members = currentRoom.memberIds
              .map(id => store.getEmployee(id))
              .filter((e): e is TeamEmployeeRecord => Boolean(e));
            const mentioned = members.find(m => content.includes(`@${m.name}`));
            const quotedMsg = input.replyToMessageId ? store.getMessage(input.replyToMessageId) : undefined;
            const quotedEmp = quotedMsg && quotedMsg.authorKind === "employee" ? store.getEmployee(quotedMsg.authorId) : undefined;
            const target = mentioned ?? quotedEmp ?? store.getEmployee("coder") ?? members[0];
            if (!target) return;

            const recent = store.listMessages(currentRoom.id, 12)
              .map(m => `${m.authorKind === "user" ? "老板" : (store.getEmployee(m.authorId)?.name ?? m.authorId)}：${m.content}`)
              .join("\n");
            const prompt = [
              `频道「${currentRoom.title}」近期对话：\n${recent}`,
              quotedMsg ? `老板特别引用了这条消息：「${quotedMsg.content}」` : "",
              `请针对老板刚发的插话直接处理并简短回复（如修改了代码，请跑相关测试）。`,
            ].filter(Boolean).join("\n\n");

            const res = await runEmployeeTurn(currentRoom, target, prompt, { cwd: currentRoom.worktreePath ?? currentRoom.workspaceRoot });

            if (currentRoom.worktreePath && currentRoom.worktreeBranch && await hasWorktreeChanges(currentRoom.worktreePath)) {
              await runGit(currentRoom.worktreePath, ["add", "-A"]);
              await runGit(currentRoom.worktreePath, ["commit", "-m", `fix: follow up in channel #${currentRoom.title}`]);
              if (currentRoom.ghPrNumber) {
                await runGit(currentRoom.worktreePath, ["push", "origin", currentRoom.worktreeBranch]);
              }
            }

            store.appendMessage({
              id: randomUUID(),
              roomId: currentRoom.id,
              authorKind: "employee",
              authorId: target.id,
              content: res.text,
              replyToMessageId: userMsg.id,
              ...(res.sideChatRoomId ? { sideChatRoomId: res.sideChatRoomId } : {}),
              createdAt: new Date().toISOString(),
            });
            notify();
          }
        } catch (error) {
          store.appendMessage({
            id: randomUUID(),
            roomId: room.id,
            authorKind: "system",
            authorId: "system",
            content: `回复失败：${error instanceof Error ? error.message : String(error)}`,
            createdAt: new Date().toISOString(),
          });
          notify();
        }
      })().finally(() => { inFlight.delete(task); });
      inFlight.add(task);

      return { message: userMsg, room: buildRoomView(room.id)! };
    },

    async askHrDirect(request) {
      const hrEmp = store.getEmployee("hr");
      const hrRoom = hrEmp ? store.getRoom(hrEmp.dmRoomId) : undefined;
      if (!hrEmp || !hrRoom) return "未找到 0 号员工 HR。";
      const anyProject = options.registry.configs.values().next().value;
      const reply = await runOneShotTextModel(
        hrEmp,
        hrRoom,
        `Alfi 转达了一项团队人事请求：\n${request}\n请按需调用工具处理，并用 1~2 句简短中文返回结果。`,
        buildHrTools(anyProject?.workspaceRoot),
      );
      store.appendMessage({
        id: randomUUID(),
        roomId: hrRoom.id,
        authorKind: "employee",
        authorId: hrEmp.id,
        content: `[来自 Alfi 协查] ${reply}`,
        createdAt: new Date().toISOString(),
      });
      notify();
      return reply;
    },

    syncChannelGh,

    async settleChannel(roomId, outcome, reason) {
      const room = store.getRoom(roomId);
      if (!room || room.kind !== "channel") {
        return { ok: false, message: `未找到频道 ${roomId}。` };
      }
      if (room.ghPrNumber && room.workspaceRoot) {
        return this.managePr(room.ghPrNumber, outcome === "merged" ? "merge" : "close", reason);
      }
      if (outcome === "merged" && room.worktreePath && room.workspaceRoot && room.worktreeBranch) {
        const merged = await mergeTaskWorktree({
          workspaceRoot: room.workspaceRoot,
          worktreePath: room.worktreePath,
          worktreeBranch: room.worktreeBranch,
          commitMessage: `feat: ${room.title}`,
        });
        if (!merged.ok) {
          return { ok: false, room, message: `本地合并失败：${merged.error ?? "merge_failed"}` };
        }
        const settled = await settleChannelPr(room, "merged", reason, { skipWorktreeCleanup: true });
        return { ok: true, room: settled, message: `已将本地分支合入主分支并归档频道「${room.title}」。` };
      }
      const settled = await settleChannelPr(room, outcome, reason);
      return {
        ok: true,
        room: settled,
        message: outcome === "merged"
          ? `已归档频道「${room.title}」。`
          : `已关闭频道「${room.title}」并清理临时分支。`,
      };
    },

    async managePr(prNumber, action, reason) {
      const room = store.findChannelByPr(prNumber);
      if (!room || !room.workspaceRoot || !room.ghPrNumber) {
        return { ok: false, message: `未找到关联 PR #${prNumber} 的活跃频道。` };
      }
      if (action === "status") {
        const synced = await syncChannelGh(room.id);
        return {
          ok: true,
          room: synced,
          message: `PR #${room.ghPrNumber}（${room.title}）当前状态：${synced?.ghPrState ?? "unknown"}。`,
        };
      }
      if (action === "merge") {
        const res = await gh.mergePr(room.workspaceRoot, room.ghPrNumber);
        if (!res.ok) return { ok: false, room, message: `合并 PR #${room.ghPrNumber} 失败：${res.detail}` };
        const settled = await settleChannelPr(room, "merged", reason);
        return { ok: true, room: settled, message: `已通过 gh 合并 PR #${room.ghPrNumber} 并清理临时分支。` };
      }
      const res = await gh.closePr(room.workspaceRoot, room.ghPrNumber, reason);
      if (!res.ok) return { ok: false, room, message: `关闭 PR #${room.ghPrNumber} 失败：${res.detail}` };
      const settled = await settleChannelPr(room, "closed", reason);
      return { ok: true, room: settled, message: `已通过 gh 关闭 PR #${room.ghPrNumber}，临时分支和频道已清理。` };
    },

    getAutonomyConfig: () => autonomy.getConfig(),
    updateAutonomyConfig: patch => autonomy.updateConfig(patch),
    runAutonomyPatrol: opts => autonomy.runPatrol(opts),

    hasActiveWork() {
      return activeRuntimes.size > 0 || inFlight.size > 0;
    },

    async close() {
      closed = true;
      clearInterval(prTimer);
      clearInterval(idleTimer);
      clearInterval(patrolTimer);
      for (const entry of activeRuntimes.values()) {
        entry.runtime?.cancel();
      }
      await Promise.allSettled([...inFlight]);
      store.close();
    },
  };
}
