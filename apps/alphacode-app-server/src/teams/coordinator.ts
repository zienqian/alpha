import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { createAgent, type JsonObject, type Plugin, type Tool, type ToolInfo } from "@alpha/adk/core";
import type { CodingAction, CodingContext, CodingDecision } from "@alpha/coding-agent";
import { createProvider, type CreateProviderOptions, type Credential, type LanguageModel } from "@alpha/provider";
import { getProviderApiKey } from "../auth-store";
import type { ChatRuntime, ProviderAdapterKind } from "../chat/contracts";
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
  TeamActiveActivity,
  TeamAutonomyConfig,
  TeamChannelMode,
  TeamChannelStage,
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
import { createGhBridge, type GhBridge } from "./gh-bridge";
import { createHrService, type HrService } from "./hr";
import { recoverTeamMerges } from "./merge-recovery";
import { channelRecovery, listRecoveryChannels } from "./recovery-view";
import { cleanupChannelWorktree, recoverTeamClosures } from "./closure-recovery";
import { createTeamsStore, type TeamsStore } from "./store";
import { classifyPrReviewComment, distillCultureFromOutcome, distillSkillFromRecovery } from "./taste";

const DEFAULT_PR_POLL_MS = 45_000;
const DEFAULT_PATROL_POLL_MS = 15 * 60_000;
const DEFAULT_STARTUP_PATROL_DELAY_MS = 20_000;
const DEFAULT_IDLE_ARCHIVE_MS = 12 * 60 * 60_000;
const DEFAULT_STALL_TIMEOUT_MS = 180_000;
const DEFAULT_MAX_TURN_WALL_MS = 12 * 60_000;
const SIDE_CHAT_TIMEOUT_MS = 45_000;

const FORBIDDEN_TEAM_COMMANDS: readonly RegExp[] = [
  /\bgh\s+pr\s+merge\b/i,
  /\bgit\s+push\b.*\b(?:main|master)\b/i,
  /\bgit\s+push\b.*(?:--force(?!-with-lease)|-f\b)/i,
];

const SHELL_CHAIN_OR_REDIRECT = /[;&|`><]|\$\(/;

const SAFE_READONLY_COMMAND_PREFIX = /^(?:git\s+(?:status|diff|log|show|branch|rev-parse|ls-files)|gh\s+(?:run\s+(?:view|list)|issue\s+(?:view|list)|pr\s+(?:view|list|diff|checks)|status|repo\s+view)\b|rg\b|grep\b|find\b|ls\b|dir\b|cat\b|head\b|tail\b|wc\b|pwd\b|Get-Content\b|Get-ChildItem\b|Select-String\b)/i;

const DOC_ONLY_EXPLICIT_RX = /不修改业务代码|不改业务代码|不改代码|纯方案|纯文档|只出方案|先讨论方案|不要改代码|无需改代码|do not modify code|doc[- ]only|proposal[- ]only/i;
const DOC_INTENT_RX = /演进方案|技术方案|架构方案|设计文档|调研报告|方案评审|路线图|可行性分析|方案规划|\brfc\b|\bproposal\b|\broadmap\b|design\s+doc/i;
const CODE_INTENT_RX = /修复|实现|新增功能|开发|重构|急救|\bci\b|\bbug\b|\bfix\b|\bimplement\b|\brefactor\b|\bpatch\b|跑绿|提\s*pr|写单测/i;

export function classifyChannelIntent(room: Pick<TeamRoomRecord, "title" | "goal" | "worktreePath" | "mode">): "doc" | "code" {
  const text = `${room.title}\n${room.goal ?? ""}`;
  if (DOC_ONLY_EXPLICIT_RX.test(text)) return "doc";
  if (!room.worktreePath && room.mode !== "race") return "doc";
  if (DOC_INTENT_RX.test(text) && !CODE_INTENT_RX.test(text)) return "doc";
  return "code";
}

export function isSafeReadOnlyTeamCommand(command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed || SHELL_CHAIN_OR_REDIRECT.test(trimmed)) return false;
  return SAFE_READONLY_COMMAND_PREFIX.test(trimmed);
}

export function hasTurnBudget(room: Pick<TeamRoomRecord, "turnsUsed" | "maxTurns">): boolean {
  return room.maxTurns <= 0 || room.turnsUsed < room.maxTurns;
}

export function formatTraceSummary(toolCount: number, durationMs: number): string {
  const safeDurationMs = Number.isFinite(durationMs) && durationMs > 0 ? durationMs : 100;
  const secs = Math.max(0.1, safeDurationMs / 1000);
  const timeStr = secs >= 60
    ? `${Math.floor(secs / 60)}m${Math.round(secs % 60)}s`
    : `${secs.toFixed(1)}s`;
  const count = Math.max(0, Math.floor(toolCount));
  return count > 0 ? `${count} ${count === 1 ? "tool" : "tools"} · ${timeStr}` : timeStr;
}

export function summarizeToolDetail(tool: {
  readonly path?: string;
  readonly command?: string;
  readonly target?: string;
}): string | undefined {
  const raw = (tool.path || tool.command || tool.target || "").replace(/\s+/g, " ").trim();
  if (!raw) return undefined;
  return raw.length > 64 ? `${raw.slice(0, 61)}…` : raw;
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
  readonly kind: "proactive_started" | "pr_opened" | "pr_merged" | "pr_closed" | "completed" | "failed";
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
  listChannels(opts?: { readonly includeArchived?: boolean }): readonly {
    readonly id: string;
    readonly title: string;
    readonly status: TeamRoomRecord["status"];
    readonly mode: TeamChannelMode;
    readonly origin: TeamRoomOrigin;
    readonly projectId?: string;
    readonly projectName?: string;
    readonly worktreeBranch?: string;
    readonly ghIssueNumber?: number;
    readonly ghPrNumber?: number;
    readonly ghPrState?: TeamRoomRecord["ghPrState"];
    readonly members: readonly string[];
    readonly artifactCount: number;
    readonly busy: boolean;
    readonly lastMessagePreview?: string;
    readonly updatedAt: string;
  }[];
  readChannel(roomId: string, limit?: number): {
    readonly id: string;
    readonly title: string;
    readonly goal?: string;
    readonly status: TeamRoomRecord["status"];
    readonly mode: TeamChannelMode;
    readonly projectId?: string;
    readonly projectName?: string;
    readonly worktreeBranch?: string;
    readonly ghIssueNumber?: number;
    readonly ghPrNumber?: number;
    readonly ghPrState?: TeamRoomRecord["ghPrState"];
    readonly busy: boolean;
    readonly members: readonly { readonly id: string; readonly name: string; readonly role: string }[];
    readonly artifacts: readonly TeamRoomArtifact[];
    readonly messages: readonly { readonly id: string; readonly authorName: string; readonly authorId: string; readonly content: string; readonly createdAt: string }[];
  } | undefined;
  sendChannelDirective(roomId: string, input: {
    readonly content: string;
    readonly targetEmployeeId?: string;
    readonly resume?: boolean;
  }): Promise<{ readonly ok: boolean; readonly message: string; readonly room?: TeamRoomView }>;
  getEmployeeProfile(employeeId: string): Promise<TeamEmployeeProfileView | undefined>;
  launchChannel(input: LaunchChannelInput): Promise<TeamRoomRecord>;
  sendRoomMessage(roomId: string, input: { readonly content: string; readonly replyToMessageId?: string }): Promise<{
    readonly message: TeamMessageRecord;
    readonly room: TeamRoomView;
  }>;
  askHrDirect(request: string): Promise<string>;
  syncChannelGh(roomId: string): Promise<TeamRoomRecord | undefined>;
  cancelChannel(roomId: string): {
    readonly ok: boolean;
    readonly message: string;
    readonly room?: TeamRoomView;
  };
  resumeChannel(roomId: string, directive?: string): Promise<{
    readonly ok: boolean;
    readonly message: string;
    readonly room?: TeamRoomView;
  }>;
  recoverChannel(roomId: string): Promise<{ readonly ok: boolean; readonly message: string; readonly room?: TeamRoomRecord; readonly outcome?: "merged" | "retry" | "unresolved" | "unchanged" }>;
  settleChannel(roomId: string, outcome: "merged" | "closed", reason?: string): Promise<{
    readonly ok: boolean;
    readonly message: string;
    readonly room?: TeamRoomRecord;
  }>;
  deleteChannel(roomId: string): Promise<{
    readonly ok: boolean;
    readonly message: string;
  }>;
  readChannelArtifact(roomId: string, artifactId: string): Promise<{
    readonly artifact: TeamRoomArtifact;
    readonly content: string;
  } | undefined>;
  managePr(prNumber: number, action: "merge" | "close" | "status", reason?: string): Promise<{
    readonly ok: boolean;
    readonly message: string;
    readonly room?: TeamRoomRecord;
  }>;
  getAutonomyConfig(): TeamAutonomyConfig;
  updateAutonomyConfig(patch: Partial<Pick<TeamAutonomyConfig, "enabled" | "dailyMaxProposals" | "quietHoursOnly" | "projectIds">>): TeamAutonomyConfig;
  runAutonomyPatrol(opts?: { readonly force?: boolean; readonly projectId?: string; readonly preferIdea?: boolean }): Promise<AutonomyPatrolResult>;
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
  const activeRuntimes = new Map<string, {
    employeeId: string;
    runtime?: ChatRuntime;
    stage?: TeamChannelStage;
    toolName?: string;
    toolDetail?: string;
    toolCount: number;
    startedAt: number;
  }>();
  const channelAborts = new Map<string, AbortController>();
  const inFlight = new Set<Promise<void>>();
  const roomWork = new Map<string, Set<Promise<void>>>();
  type Settlement = Awaited<ReturnType<TeamsService["settleChannel"]>>;
  const settlements = new Map<string, { action: string; promise: Promise<Settlement> }>();
  let recovering = true;
  let closePromise: Promise<void> | undefined;

  function trackRoomWork(roomId: string, task: Promise<void>) {
    const jobs = roomWork.get(roomId) ?? new Set<Promise<void>>();
    jobs.add(task);
    roomWork.set(roomId, jobs);
    inFlight.add(task);
    void task.finally(() => {
      jobs.delete(task);
      if (jobs.size === 0) roomWork.delete(roomId);
      notify();
    }).catch(() => undefined);
  }

  function mutationBlock(roomId: string, settlementAction?: string): string | undefined {
    if (closed) return "TEAMS_CLOSED";
    if (recovering) return "MERGE_RECOVERY_RUNNING";
    if (settlements.has(roomId)) return "CHANNEL_SETTLEMENT_RUNNING";
    if (settlementAction !== "recover" && store.listMergeJournals().some(entry => entry.roomId === roomId)) return "MERGE_RECOVERY_REQUIRED";
    const closure = store.listClosureJournals().find(entry => entry.roomId === roomId);
    if (closure && settlementAction !== closure.action && !(closure.action === "closed" && settlementAction === "delete")) {
      return "CHANNEL_CLEANUP_REQUIRED：请重试原关闭/删除操作以继续清理。";
    }
    return undefined;
  }

  function runSettlement(roomId: string, action: string, operation: () => Promise<Settlement>): Promise<Settlement> {
    if (closed) return Promise.resolve({ ok: false, message: "TEAMS_CLOSED" });
    const existing = settlements.get(roomId);
    if (existing?.action === action) return existing.promise;
    const blocked = mutationBlock(roomId, action);
    if (blocked) return Promise.resolve({ ok: false, message: blocked });
    const busy = roomWork.has(roomId) || activeRuntimes.has(roomId) || channelAborts.has(roomId);
    const stopBeforeSettling = action === "closed" || action === "delete";
    if (busy && !stopBeforeSettling) {
      return Promise.resolve({ ok: false, message: "CHANNEL_BUSY：请等待当前执行或暂停收尾完成后再结项。" });
    }
    // Reserve synchronously, before any asynchronous Git or database work.
    const promise = Promise.resolve().then(async () => {
      if (stopBeforeSettling) {
        abortChannel(roomId);
        await Promise.allSettled([...(roomWork.get(roomId) ?? [])]);
      }
      return operation();
    }).catch(error => ({ ok: false,
      message: error instanceof Error ? error.message : String(error) })).finally(() => {
      settlements.delete(roomId);
      notify();
    });
    settlements.set(roomId, { action, promise });
    return promise;
  }

  function abortChannel(roomId: string) {
    const controller = channelAborts.get(roomId);
    if (controller && !controller.signal.aborted) {
      controller.abort();
    }
    channelAborts.delete(roomId);
    const live = activeRuntimes.get(roomId);
    if (live) {
      activeRuntimes.delete(roomId);
      live.runtime?.cancel();
    }
  }

  function isRoomTerminated(roomId: string, signal?: AbortSignal): boolean {
    if (closed || signal?.aborted) return true;
    const latest = store.getRoom(roomId);
    return !latest || latest.status === "closed" || latest.status === "merged";
  }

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
        ? emp.toolPolicy === "qa_verify"
          ? `你正在需求频道「# ${room.title}」中担任独立验收。请用简短自然的中文人话汇报真实核验结果，绝不客套废话；如果发现真实 Bug 或证据不足必须打回修复，请在回复最开头加上 [REJECT]。需要其他同事加入时可调用 invite_colleague，私下核对细节可调用 ask_colleague。`
          : `你正在需求频道「# ${room.title}」中协作。请用简短自然的中文人话汇报你的具体结论、代码证据或产出，绝不客套废话（不要在回复开头写 [REJECT]，该标记仅保留给 QA 验收）。需要其他同事加入时可调用 invite_colleague，私下核对细节可调用 ask_colleague。`
        : room.kind === "side_chat"
          ? `你正在与同事私下小窗快速对齐 1 处具体技术/产品细节。如有需要可直接只读查代码核实路径，再用 1~3 句极简中文直接给确定结论。`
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
        const runResult = await agent.prompt(prompt);
        if (runResult.status !== "completed") return undefined;
        if (runResult.text.trim()) {
          text = runResult.text.trim();
        } else {
          const lastAssistant = [...agent.state.messages].reverse().find(m => m.role === "assistant");
          if (lastAssistant && lastAssistant.role === "assistant" && lastAssistant.text.trim()) {
            text = lastAssistant.text.trim();
          }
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
    const executedTools: string[] = [];
    const trackRoom = room.kind === "dm";
    if (trackRoom) {
      activeRuntimes.set(room.id, { employeeId: emp.id, stage: "reply", toolCount: 0, startedAt: Date.now() });
      notify();
    }
    const unsub = agent.subscribe(event => {
      if (event.type === "model.delta") text += event.text;
      if (event.type === "tool.start") {
        executedTools.push(event.name);
        if (trackRoom) {
          const live = activeRuntimes.get(room.id);
          if (live) {
            live.toolName = event.name;
            live.toolCount += 1;
            notify();
          }
        }
      }
      if (event.type === "tool.end" && trackRoom) {
        const live = activeRuntimes.get(room.id);
        if (live && live.toolName) {
          live.toolName = undefined;
          notify();
        }
      }
    });
    try {
      const runResult = await agent.prompt(prompt);
      if (runResult.status === "failed") {
        const detail = runResult.error.message || runResult.error.code || "MODEL_FAILED";
        throw new Error(detail);
      }
      if (runResult.status !== "completed") {
        throw new Error(`模型未正常完成回复（${runResult.status}${runResult.reason ? `: ${runResult.reason}` : ""}）`);
      }
      if (runResult.text.trim()) {
        text = runResult.text.trim();
      } else {
        const lastAssistant = [...agent.state.messages].reverse().find(m => m.role === "assistant");
        if (lastAssistant && lastAssistant.role === "assistant" && lastAssistant.text.trim()) {
          text = lastAssistant.text.trim();
        }
      }
    } finally {
      unsub();
      if (trackRoom) {
        activeRuntimes.delete(room.id);
        notify();
      }
      await agent.close();
    }
    const trimmed = text.trim();
    if (trimmed) return trimmed;
    if (executedTools.length > 0) {
      return `已执行操作（${[...new Set(executedTools)].join("、")}），但模型未输出文字总结。`;
    }
    throw new Error("模型返回了空内容（未执行任何操作）");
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
    const sidePrompt = `同事 ${fromEmp.name}（${fromEmp.role}）在频道「${parentRoom.title}」执行过程中私下问你：\n${question}\n如有需要请直接只读查阅代码核实路径和现状，然后用 1~3 句极简人话直接拍板回答。`;
    const sideCwd = parentRoom.worktreePath ?? parentRoom.workspaceRoot;
    let answer: string;
    if (sideCwd) {
      const sideRes = await runEmployeeTurn(sideRoom, toEmp, sidePrompt, {
        cwd: sideCwd,
        trackRoomActive: false,
        policyOverride: "readonly_doc",
        inactivityTimeoutMs: SIDE_CHAT_TIMEOUT_MS,
        maxWallMs: SIDE_CHAT_TIMEOUT_MS * 2,
        maxRetries: 0,
      }).catch(() => ({ ok: false as const, text: "" }));
      answer = sideRes.ok && sideRes.text
        ? sideRes.text
        : await runOneShotTextModel(toEmp, sideRoom, sidePrompt).catch(() => "按最小改动原则处理即可，不要引入多余配置。");
    } else {
      answer = await runOneShotTextModel(toEmp, sideRoom, sidePrompt).catch(() => "按最小改动原则处理即可，不要引入多余配置。");
    }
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
    opts?: {
      readonly cwd?: string;
      readonly trackRoomActive?: boolean;
      readonly stage?: TeamChannelStage;
      readonly signal?: AbortSignal;
      readonly policyOverride?: TeamToolPolicy;
      readonly inactivityTimeoutMs?: number;
      readonly maxWallMs?: number;
      readonly maxRetries?: number;
    },
  ): Promise<{
    ok: boolean;
    aborted?: boolean;
    error?: string;
    text: string;
    traceSummary?: string;
    toolCount?: number;
    sideChatRoomId?: string;
    launchedChannel?: { id: string; title: string; mode: TeamChannelMode };
  }> {
    const signal = opts?.signal;
    if (closed || signal?.aborted) {
      return { ok: false, aborted: true, text: "" };
    }

    const { config, credential } = await resolveBaseConfig(room.projectId, {
      preferRegisteredProject: room.kind === "dm",
    });
    const executionCwd = opts?.cwd ?? room.worktreePath ?? room.workspaceRoot ?? config.workspaceRoot;
    await mkdir(executionCwd, { recursive: true });

    const maxRetries = opts?.maxRetries ?? 1;
    const inactivityMs = opts?.inactivityTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS;
    const maxWallMs = opts?.maxWallMs ?? DEFAULT_MAX_TURN_WALL_MS;
    const effectivePolicy = opts?.policyOverride ?? emp.toolPolicy;

    let lastError: string | undefined;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (closed || signal?.aborted) {
        return { ok: false, aborted: true, text: "" };
      }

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
            policyGuard: createTeamPolicyGuard(effectivePolicy),
            extraPlugins: room.kind === "side_chat" ? [] : [collabPlugin],
          },
        },
      );

      const trackActive = opts?.trackRoomActive !== false;
      const attemptStartedAt = Date.now();
      let toolCount = 0;
      const activeEntry = {
        employeeId: emp.id,
        runtime,
        ...(opts?.stage ? { stage: opts.stage } : {}),
        toolName: undefined as string | undefined,
        toolDetail: undefined as string | undefined,
        toolCount: 0,
        startedAt: attemptStartedAt,
      };
      if (trackActive) {
        activeRuntimes.set(room.id, activeEntry);
      }
      store.updateEmployee(emp.id, { lastActiveAt: new Date().toISOString() });
      notify();

      let committedText = "";
      let streamDeltaText = "";
      let timedOut = false;

      let inactivityTimer: ReturnType<typeof setTimeout> | undefined;
      const resetInactivity = () => {
        if (inactivityTimer) clearTimeout(inactivityTimer);
        inactivityTimer = setTimeout(() => {
          timedOut = true;
          runtime.cancel();
        }, inactivityMs);
      };
      resetInactivity();

      const wallTimer = setTimeout(() => {
        timedOut = true;
        runtime.cancel();
      }, maxWallMs);

      const onAbort = () => {
        runtime.cancel();
      };
      signal?.addEventListener("abort", onAbort, { once: true });

      const unsub = runtime.subscribe(event => {
        resetInactivity();
        if (event.type === "assistant.delta") {
          streamDeltaText += event.text;
        } else if (event.type === "assistant.commit") {
          if (event.text.trim()) committedText = event.text.trim();
          streamDeltaText = "";
        } else if (event.type === "tool.start") {
          toolCount += 1;
          activeEntry.toolCount = toolCount;
          activeEntry.toolName = event.tool.name;
          activeEntry.toolDetail = summarizeToolDetail(event.tool);
          if (trackActive) notify();
        } else if (event.type === "tool.end") {
          if (activeEntry.toolName === event.tool.name) {
            activeEntry.toolName = undefined;
            activeEntry.toolDetail = undefined;
            if (trackActive) notify();
          }
        }
      });

      let sendResult: { status: string; error?: string };
      try {
        sendResult = await runtime.send(prompt);
      } catch (err) {
        sendResult = { status: "failed", error: err instanceof Error ? err.message : String(err) };
      } finally {
        if (inactivityTimer) clearTimeout(inactivityTimer);
        clearTimeout(wallTimer);
        signal?.removeEventListener("abort", onAbort);
        unsub();
        if (trackActive && activeRuntimes.get(room.id) === activeEntry) {
          activeRuntimes.delete(room.id);
        }
        await runtime.close().catch(() => undefined);
        notify();
      }

      if (closed || signal?.aborted) {
        return { ok: false, aborted: true, text: "" };
      }

      if (sendResult.status === "completed") {
        const finalText = committedText || streamDeltaText.trim();
        const traceSummary = formatTraceSummary(toolCount, Date.now() - attemptStartedAt);
        return {
          ok: true,
          text: finalText || "已完成本阶段检查与处理。",
          traceSummary,
          toolCount,
          ...(capturedSideChatId ? { sideChatRoomId: capturedSideChatId } : {}),
          ...(capturedLaunchedChannel ? { launchedChannel: capturedLaunchedChannel } : {}),
        };
      }

      lastError = timedOut
        ? `执行超时（超过 ${Math.round(inactivityMs / 1000)}s 无响应或达到单轮上限）`
        : (sendResult.error || sendResult.status);

      // Retry once only on fast transient failures (<15s); avoid doubling a 45s+ upstream retry storm.
      const elapsedMs = Date.now() - attemptStartedAt;
      if (sendResult.status === "failed" && !timedOut && elapsedMs < 15_000 && attempt < maxRetries) {
        await Bun.sleep(1200);
        continue;
      }

      return {
        ok: false,
        error: lastError,
        text: "",
      };
    }

    return { ok: false, error: lastError ?? "TURN_FAILED", text: "" };
  }

  const autonomy = createAutonomyEngine({
    store,
    gh,
    listProjects: () => listRegisteredProjects().map(p => ({ projectId: p.projectId, workspaceRoot: p.workspaceRoot })),
    launchChannel: input => launchChannelInternal(input),
    evaluateHotspotProposal: async input => {
      const scout = input.scout;
      const roleLens = scout.id === "pm"
        ? "从产品体验视角出发：重点阅读文档、UI 交互和主流程代码，发现 1 个最影响用户爽感或明显缺失的高价值产品能力/体验优化点。"
        : scout.id === "coder"
          ? "从架构与工程视角出发：重点查阅高频改动模块、错误处理、并发/状态同步与未完成 TODO，发现 1 个高杠杆、最小侵入的代码改进点。"
          : scout.id === "qa"
            ? "从质量与可靠性视角出发：重点查阅核心逻辑边界条件、异常恢复路径与测试覆盖缺口，发现 1 个最能防回归的加固或补测提案。"
            : `从你的专项岗位「${scout.role}」视角（${scout.bio}）出发：深入阅读相关源码，发现 1 个最能发挥你专长的高价值演进或实战改进点。`;

      const prompt = [
        `【主动巡检 · 自主发掘 Idea】`,
        `巡检项目：${input.projectName}`,
        `你的角色视角：${roleLens}`,
        `近期高频改动文件：\n${input.hotspots.length > 0 ? input.hotspots.map(h => `- ${h}`).join("\n") : "（请直接浏览仓库目录与关键源码）"}`,
        `近期提交记录：\n${input.recentCommits.length > 0 ? input.recentCommits.map(c => `- ${c}`).join("\n") : "（无）"}`,
        `已有/历史频道标题（严禁重复提案）：\n${input.existingChannelTitles.length > 0 ? input.existingChannelTitles.slice(0, 15).map(t => `- ${t}`).join("\n") : "（暂无）"}`,
        `团队品味宪章（必须遵守）：\n${input.culture}`,
        "",
        "请先用只读工具实际翻看 2~4 个真实文件定位具体机会（不要凭空编造），然后判断是否值得拉起 1 个高价值、边界清晰、可验证落地的小型改进任务。",
        '如果值得做，最后仅输出一行严格 JSON：{"title":"简短标题(6~20字)","goal":"具体问题证据（附真实文件路径）、改动边界与验收标准","mode":"standard"}（如果分歧大适合双方案对比可将 mode 设为 "race"）；如果确实没有值得做的事，输出 NONE。',
      ].join("\n");

      const nowIso = new Date().toISOString();
      const ephemeralRoom: TeamRoomRecord = {
        id: `scout:${randomUUID().slice(0, 8)}`,
        kind: "side_chat",
        title: `主动巡检 · ${input.projectName}`,
        origin: "employee_proposal",
        projectId: input.projectId,
        projectName: input.projectName,
        workspaceRoot: input.workspaceRoot,
        status: "running",
        memberIds: [scout.id],
        artifacts: [],
        turnsUsed: 0,
        maxTurns: 4,
        createdAt: nowIso,
        updatedAt: nowIso,
      };

      const scoutRes = await runEmployeeTurn(ephemeralRoom, scout, prompt, {
        cwd: input.workspaceRoot,
        trackRoomActive: false,
        policyOverride: "readonly_doc",
        inactivityTimeoutMs: 60_000,
        maxWallMs: 120_000,
        maxRetries: 0,
      }).catch(() => ({ ok: false as const, text: "" }));

      const raw = scoutRes.ok && scoutRes.text.trim()
        ? scoutRes.text.trim()
        : await askQuickText(prompt, input.projectId);
      if (!raw || /^NONE\b/i.test(raw)) return undefined;
      const jsonMatch = /\{[\s\S]*\}/.exec(raw);
      if (!jsonMatch?.[0]) return undefined;
      try {
        const parsed = JSON.parse(jsonMatch[0]) as { title?: string; goal?: string; mode?: string };
        if (typeof parsed.title === "string" && typeof parsed.goal === "string" && parsed.title.trim() && parsed.goal.trim()) {
          return {
            title: parsed.title.trim(),
            goal: parsed.goal.trim(),
            ...(parsed.mode === "race" ? { mode: "race" as const } : {}),
          };
        }
      } catch {
        // Ignore malformed proposal.
      }
      return undefined;
    },
    onProactiveChannelLaunched: ({ room, scout }) => {
      options.onChannelNotice?.({
        kind: "proactive_started",
        room,
        message: `${scout.name}（${scout.role}）主动巡检${room.projectName ? `「${room.projectName}」` : "项目"}后发现了一个改进点，已自己拉起频道「${room.title}」开始推进，有进展会自动汇报。`,
      });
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
        name: "archive_employee",
        description: "按老板明确指令将指定员工（除 HR 外）立即移入休眠人才库（侧栏隐身，保留所有记忆和技能，随时可 0 秒返聘）。",
        effect: "write",
        inputSchema: {
          type: "object",
          properties: {
            employeeId: { type: "string", description: "员工 ID（如 agent-165cf3、pm、coder、qa）或员工姓名" },
          },
          required: ["employeeId"],
        },
        execute: args => {
          const query = asString(args.employeeId, 64);
          if (!query) return "缺少 employeeId。";
          const target = store.getEmployee(query)
            ?? store.listEmployees().find(e => e.name === query || e.id === query);
          if (!target) return `未找到在岗员工 ${query}。`;
          if (target.isHr) return "0 号员工 HR 不可归档。";
          store.updateEmployee(target.id, { status: "dormant" });
          notify();
          return JSON.stringify({ ok: true, archived: { id: target.id, name: target.name, role: target.role } });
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
        description: "配置团队自驱巡检开关、每日最大自驱提案配额（0~5）、夜间静默时段，以及限定只巡检哪些项目（projectIds，传项目名或 projectId 数组，空数组表示全部项目）。",
        effect: "write",
        inputSchema: {
          type: "object",
          properties: {
            enabled: { type: "boolean" },
            dailyMaxProposals: { type: "number" },
            quietHoursOnly: { type: "boolean" },
            projectIds: { type: "array", items: { type: "string" } },
          },
        },
        execute: args => {
          const projectIds = Array.isArray(args.projectIds)
            ? args.projectIds.filter((item): item is string => typeof item === "string")
            : undefined;
          const updated = autonomy.updateConfig({
            ...(typeof args.enabled === "boolean" ? { enabled: args.enabled } : {}),
            ...(typeof args.dailyMaxProposals === "number" ? { dailyMaxProposals: args.dailyMaxProposals } : {}),
            ...(typeof args.quietHoursOnly === "boolean" ? { quietHoursOnly: args.quietHoursOnly } : {}),
            ...(projectIds !== undefined ? { projectIds } : {}),
          });
          return JSON.stringify(updated);
        },
      }),
      defineTool({
        name: "trigger_patrol",
        description: "立即触发一次团队自驱巡检（preferIdea=true 时直接派员工阅读仓库主动发掘新 Idea 并拉起频道开干）。",
        effect: "write",
        inputSchema: {
          type: "object",
          properties: {
            projectId: { type: "string" },
            preferIdea: { type: "boolean" },
          },
        },
        execute: async args => {
          const result = await autonomy.runPatrol({
            force: true,
            projectId: asString(args.projectId, 160),
            preferIdea: args.preferIdea === true,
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
    opts?: { readonly skipWorktreeCleanup?: boolean; readonly cleanupError?: string; readonly localMerge?: boolean },
  ): Promise<TeamRoomRecord> {
    // Admission already verified that workers have finished; clear stale cancellation state.
    abortChannel(room.id);

    const closing = outcome === "closed";
    const closure = store.listClosureJournals().find(entry => entry.roomId === room.id);
    if (closing && !closure) store.saveClosureJournal({ roomId: room.id, action: "closed", phase: "prepared" });
    let cleanupError = opts?.cleanupError;
    if (closing && closure?.phase !== "cleaned") {
      await cleanupChannelWorktree(room).catch(error => { cleanupError = error instanceof Error ? error.message : String(error); });
      if (!cleanupError) store.saveClosureJournal({ roomId: room.id, action: "closed", phase: "cleaned" });
    }
    if (!closing && !opts?.skipWorktreeCleanup && room.worktreePath && room.workspaceRoot && room.worktreeBranch) {
      await cleanupTaskWorktree({
        workspaceRoot: room.workspaceRoot,
        worktreePath: room.worktreePath,
        worktreeBranch: room.worktreeBranch,
      }).catch(error => { cleanupError = error instanceof Error ? error.message : String(error); });
    }

    const now = new Date().toISOString();
    const refLabel = room.ghPrNumber ? `PR #${room.ghPrNumber}` : `本地分支 ${room.worktreeBranch ?? room.title}`;
    const summary = `${refLabel} 已${outcome === "merged" ? "合并" : "关闭"}，${cleanupError
      ? `临时工作区清理失败（${cleanupError}），已保留工作区记录供检查：${room.worktreePath}`
      : "隔离分支已清理归档。"}`;
    const patch = {
      status: outcome,
      ...(room.ghPrNumber ? { ghPrState: outcome } : {}),
      writeLockOwner: undefined,
      ...(!cleanupError ? { worktreePath: undefined, worktreeBranch: undefined } : {}),
    };
    const message: TeamMessageRecord = {
      id: closing ? `closure:${room.id}:${cleanupError ? "pending" : "complete"}` : randomUUID(),
      roomId: room.id,
      authorKind: "system",
      authorId: "system",
      content: summary,
      createdAt: now,
    };
    const next = opts?.localMerge
      ? store.settleMergeJournal(room.id, patch, message)
      : closing ? store.settleClosureJournal(room.id, patch, message, !cleanupError)
        : (store.updateRoom(room.id, patch) ?? room);
    if (!opts?.localMerge && !closing) store.appendMessage(message);
    // Retrying cleanup must not repeat taste distillation or external notices.
    if (closing && room.status === "closed") { notify(); return next; }

    if (outcome === "merged") {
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
      message: summary,
    });
    return next;
  }

  async function finalizeDelivery(input: {
    room: TeamRoomRecord;
    qa: TeamEmployeeRecord;
    qaApproved: boolean;
    ghReady: boolean;
    ghRepo?: string;
    raceCandidates?: readonly TeamRaceCandidateSummary[];
  }): Promise<TeamRoomRecord> {
    let room = input.room;
    const finalWtPath = room.worktreePath;
    const wtBranch = room.worktreeBranch;
    const changed = finalWtPath ? await hasWorktreeChanges(finalWtPath, room.baseCommit) : false;

    if (changed && finalWtPath && wtBranch) {
      await runGit(finalWtPath, ["add", "-A"]);
      await runGit(finalWtPath, ["commit", "-m", `feat: ${room.title}`]);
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
          input.qaApproved ? `已由 ${input.qa.name} 独立复测通过。` : `已由 ${input.qa.name} 完成检查，请审阅细节。`,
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
            meta: `${files.length || 1} files · ${input.qaApproved ? "QA passed" : "ready for review"}`,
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
        meta: `${files.length || 1} files · ${input.qaApproved ? "QA passed" : "local ready"}`,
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
    ghRepo: string | undefined,
    signal: AbortSignal,
  ): Promise<void> {
    let room = initialRoom;
    const coder = store.getEmployee("coder");
    const qa = store.getEmployee("qa") ?? store.getEmployee("pm");
    if (!coder || !qa || !room.workspaceRoot || isRoomTerminated(room.id, signal)) return;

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

    const cleanupBoth = async () => {
      if (room.workspaceRoot && allocA.worktreePath) {
        await cleanupTaskWorktree({
          workspaceRoot: room.workspaceRoot,
          worktreePath: allocA.worktreePath,
          worktreeBranch: allocA.worktreeBranch,
        }).catch(() => undefined);
      }
      if (room.workspaceRoot && allocB.worktreePath) {
        await cleanupTaskWorktree({
          workspaceRoot: room.workspaceRoot,
          worktreePath: allocB.worktreePath,
          worktreeBranch: allocB.worktreeBranch,
        }).catch(() => undefined);
      }
    };

    if (!allocA.worktreePath || !allocA.worktreeBranch || !allocB.worktreePath || !allocB.worktreeBranch) {
      await cleanupBoth();
      return;
    }

    if (isRoomTerminated(room.id, signal)) {
      await cleanupBoth();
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
        { cwd: allocA.worktreePath, trackRoomActive: false, signal },
      ),
      runEmployeeTurn(
        room,
        candidateB,
        `【双路径赛马 · 方案 B（更佳扩展性/交互体验的替代方案）】\n标题：${room.title}\n目标：${room.goal ?? room.title}\nPM 方案：${specText}\n请在当前隔离 Worktree 实现与常规不同的替代方案 B 并跑相关测试，简短总结改动与验证结果。`,
        { cwd: allocB.worktreePath, trackRoomActive: false, signal },
      ),
    ]);

    if (isRoomTerminated(room.id, signal)) {
      await cleanupBoth();
      return;
    }

    if (!resA.ok && !resB.ok) {
      await cleanupBoth();
      const reason = `双路径赛马两条路线均执行失败（A: ${resA.error ?? "失败"}；B: ${resB.error ?? "失败"}）`;
      room = store.updateRoom(room.id, { status: "failed", writeLockOwner: undefined }) ?? room;
      store.appendMessage({
        id: randomUUID(),
        roomId: room.id,
        authorKind: "system",
        authorId: "system",
        content: reason,
        createdAt: new Date().toISOString(),
      });
      notify();
      options.onChannelNotice?.({
        kind: "failed",
        room,
        message: `「${room.title}」${reason}，详情留在频道里了。`,
      });
      return;
    }

    const filesA = resA.ok ? await listWorktreeChangedFiles(allocA.worktreePath, allocA.baseCommit) : [];
    const filesB = resB.ok ? await listWorktreeChangedFiles(allocB.worktreePath, allocB.baseCommit) : [];
    const diffStatA = resA.ok ? (await runGit(allocA.worktreePath, ["diff", "--stat"])).stdout.trim() : "";
    const diffStatB = resB.ok ? (await runGit(allocB.worktreePath, ["diff", "--stat"])).stdout.trim() : "";

    // Blind QA evaluation: hide author names, judge purely by goal fit, diff simplicity, and test evidence.
    let winner: "A" | "B" = (!resA.ok && resB.ok) || (filesB.length > 0 && filesA.length === 0) ? "B" : "A";
    let scoreA = resA.ok ? (filesA.length > 0 ? 84 : 50) : 0;
    let scoreB = resB.ok ? (filesB.length > 0 ? 80 : 50) : 0;
    let reason = !resA.ok
      ? `方案 A 执行失败（${resA.error ?? "异常"}），方案 B 自动胜出。`
      : !resB.ok
        ? `方案 B 执行失败（${resB.error ?? "异常"}），方案 A 自动胜出。`
        : winner === "A"
          ? "方案 A 改动更收敛、边界清晰，盲评胜出。"
          : "方案 B 结构更清晰、体验更优，盲评胜出。";

    if (resA.ok && resB.ok) {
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
      if (isRoomTerminated(room.id, signal)) {
        await cleanupBoth();
        return;
      }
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
    }

    const winAlloc = winner === "A" ? allocA : allocB;
    const loseAlloc = winner === "A" ? allocB : allocA;

    // Destroy losing worktree cleanly (zero repo pollution!).
    await cleanupTaskWorktree({
      workspaceRoot: room.workspaceRoot,
      worktreePath: loseAlloc.worktreePath,
      worktreeBranch: loseAlloc.worktreeBranch,
    }).catch(() => undefined);

    // Also clean any initial single worktree allocated on channel creation if different.
    if (room.worktreePath && room.worktreePath !== winAlloc.worktreePath) {
      await cleanupTaskWorktree({
        workspaceRoot: room.workspaceRoot,
        worktreePath: room.worktreePath,
        worktreeBranch: room.worktreeBranch,
      }).catch(() => undefined);
    }

    if (isRoomTerminated(room.id, signal)) return;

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
        summary: (resA.ok ? resA.text : `执行失败：${resA.error ?? "异常"}`).slice(0, 140),
        winner: winner === "A",
      },
      {
        label: "B",
        employeeId: candidateB.id,
        employeeName: candidateB.name,
        branch: allocB.worktreeBranch,
        score: scoreB,
        summary: (resB.ok ? resB.text : `执行失败：${resB.error ?? "异常"}`).slice(0, 140),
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

    await finalizeDelivery({
      room,
      qa,
      qaApproved: true,
      ghReady,
      ghRepo,
      raceCandidates,
    });
  }

  async function runChannelLifecycle(
    initialRoom: TeamRoomRecord,
    opts?: { readonly resumeDirective?: string },
  ): Promise<void> {
    let room = store.getRoom(initialRoom.id) ?? initialRoom;
    const prevController = channelAborts.get(room.id);
    if (prevController && !prevController.signal.aborted) {
      prevController.abort();
    }
    const controller = new AbortController();
    const signal = controller.signal;
    channelAborts.set(room.id, controller);

    const abortIfTerminated = () => isRoomTerminated(room.id, signal);
    const pauseOnTurnBudget = (): boolean => {
      const latest = store.getRoom(room.id) ?? room;
      room = latest;
      if (hasTurnBudget(room)) return false;
      room = store.updateRoom(room.id, { status: "waiting_pr", writeLockOwner: undefined }) ?? room;
      store.appendMessage({
        id: randomUUID(),
        roomId: room.id,
        authorKind: "system",
        authorId: "system",
        content: `已达到频道步数上限（${room.turnsUsed}/${room.maxTurns}），已暂停自动推进等待确认。你可以发送补充指示或点击继续推进以自动扩容并恢复。`,
        createdAt: new Date().toISOString(),
      });
      notify();
      return true;
    };
    const failChannel = (reason: string) => {
      if (abortIfTerminated()) return;
      room = store.updateRoom(room.id, { status: "failed", writeLockOwner: undefined }) ?? room;
      store.appendMessage({
        id: randomUUID(),
        roomId: room.id,
        authorKind: "system",
        authorId: "system",
        content: `自动推进已停止：${reason}`,
        createdAt: new Date().toISOString(),
      });
      notify();
      options.onChannelNotice?.({
        kind: "failed",
        room,
        message: `「${room.title}」推进失败（${reason}），详情留在频道里了。`,
      });
    };

    const pm = store.getEmployee("pm");
    const coder = store.getEmployee("coder");
    const qa = store.getEmployee("qa");

    try {
      if (abortIfTerminated()) return;
      if (room.status !== "running") {
        room = store.updateRoom(room.id, { status: "running", writeLockOwner: undefined }) ?? room;
        notify();
      }

      const deliveryKind = classifyChannelIntent(room);
      const ghReady = room.workspaceRoot ? await gh.isAvailable(room.workspaceRoot) : false;
      ghAvailableCached = ghReady;
      const ghRepo = room.workspaceRoot && ghReady ? await gh.detectRepo(room.workspaceRoot) : undefined;
      if (abortIfTerminated()) return;
      if (ghRepo && room.ghRepo !== ghRepo) {
        room = store.updateRoom(room.id, { ghRepo }) ?? room;
      }

      const safeRoomDir = room.id.replace(/[^a-zA-Z0-9_-]/g, "-");
      const artifactDir = join(options.directory, "team-artifacts", safeRoomDir);
      await mkdir(artifactDir, { recursive: true });

      // Helper to resolve active members dynamically (picks up newly invited colleagues!).
      const getRoomMembers = (): TeamEmployeeRecord[] => {
        const latest = store.getRoom(room.id);
        if (latest) room = latest;
        return room.memberIds
          .map(id => store.getEmployee(id))
          .filter((e): e is TeamEmployeeRecord => Boolean(e && !e.isHr));
      };

      // 1) PM quick read-only survey & spec (+ GitHub Issue for code channels only).
      let specText = room.goal ?? room.title;
      const hasExistingSpec = Boolean(opts?.resumeDirective && room.artifacts.some(a => a.kind === "doc" && a.title.endsWith("-spec.md")));
      if (pm && !hasExistingSpec) {
        if (pauseOnTurnBudget()) return;
        const membersNow = getRoomMembers().filter(e => e.id !== pm.id);
        const memberSummary = membersNow.map(e => `${e.name}（${e.role}）`).join("、");
        const pmPrompt = deliveryKind === "doc"
          ? `需求标题：${room.title}\n需求目标：${room.goal ?? room.title}\n当前频道成员：${memberSummary || "无"}\n这是一个方案/架构/调研类频道（不修改业务代码）。请先只读快速勘察相关代码现状，明确核心问题、拆解讨论议题与产出标准（不超过 260 字），方便各位专家接力补全方案。`
          : `需求标题：${room.title}\n需求目标：${room.goal ?? room.title}\n请先只读快速勘察相关代码（如适用），给出极简方案与验收清单（不超过 200 字），方便研发直接开工。`;
        const pmRes = await runEmployeeTurn(room, pm, pmPrompt, {
          cwd: room.workspaceRoot,
          stage: "survey",
          signal,
        });
        if (pmRes.aborted || abortIfTerminated()) return;
        if (!pmRes.ok) {
          failChannel(`${pm.name} 勘察阶段执行失败：${pmRes.error ?? "未知错误"}`);
          return;
        }
        specText = pmRes.text;

        let issueNumber = room.ghIssueNumber;
        let issueUrl = room.ghIssueUrl;
        if (deliveryKind === "code" && !issueNumber && ghReady && ghRepo && room.workspaceRoot) {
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
        if (abortIfTerminated()) return;

        const specPath = join(artifactDir, "spec.md");
        await writeFile(specPath, `# ${room.title}\n\n${specText}\n`, "utf8");
        const specArtifact: TeamRoomArtifact = {
          id: `doc-${randomUUID().slice(0, 6)}`,
          kind: "doc",
          title: `${room.title.slice(0, 18)}-spec.md`,
          meta: `${pm.name} · 方案与验收清单`,
          path: specPath,
          createdAt: new Date().toISOString(),
        };

        const latestBeforeUpdate = store.getRoom(room.id) ?? room;
        room = store.updateRoom(room.id, {
          ...(issueNumber ? { ghIssueNumber: issueNumber, ghIssueUrl: issueUrl } : {}),
          artifacts: [...latestBeforeUpdate.artifacts, specArtifact],
          turnsUsed: latestBeforeUpdate.turnsUsed + 1,
        }) ?? room;

        const firstSpecialist = getRoomMembers().find(e => !e.isCore && e.id !== pm.id);
        const handoffTarget = deliveryKind === "doc"
          ? (firstSpecialist ?? coder)
          : coder;
        store.appendMessage({
          id: randomUUID(),
          roomId: room.id,
          authorKind: "employee",
          authorId: pm.id,
          content: issueNumber
            ? `已建好 Issue #${issueNumber}，方案如下，交 @${handoffTarget?.name ?? "研发"} 在独立分支推进：\n${specText}`
            : `${specText}${handoffTarget ? `\n交 @${handoffTarget.name} 继续推进。` : ""}`,
          ...(pmRes.sideChatRoomId ? { sideChatRoomId: pmRes.sideChatRoomId } : {}),
          ...(pmRes.traceSummary ? { traceSummary: pmRes.traceSummary } : {}),
          createdAt: new Date().toISOString(),
        });
        notify();
      }

      if (abortIfTerminated()) return;

      // 2) Dual-path race mode (coding channels only).
      if (room.mode === "race" && deliveryKind === "code" && room.workspaceRoot && coder) {
        if (pauseOnTurnBudget()) return;
        await runRaceLifecycle(room, specText, ghReady, ghRepo, signal);
        return;
      }

      // 3) Doc / Architecture / Research Adaptive Multi-Agent Loop!
      if (deliveryKind === "doc") {
        const spokenIds = new Set<string>(pm && !opts?.resumeDirective ? [pm.id] : []);
        const contributions: { emp: TeamEmployeeRecord; text: string }[] = [];
        const maxDocSteps = 5;

        for (let step = 0; step < maxDocSteps; step++) {
          if (abortIfTerminated() || pauseOnTurnBudget()) return;
          const allMembers = getRoomMembers();
          const specialists = allMembers.filter(e => !e.isCore && e.toolPolicy !== "qa_verify");
          const unspokenSpecialists = specialists.filter(e => !spokenIds.has(e.id));
          const unspokenCoder = coder && allMembers.some(e => e.id === coder.id) && !spokenIds.has(coder.id) ? coder : undefined;
          const unspokenOthers = allMembers.filter(e => e.id !== pm?.id && e.id !== qa?.id && !spokenIds.has(e.id));

          let nextEmp: TeamEmployeeRecord | undefined;
          let directive: string | undefined;

          if (unspokenSpecialists[0]) {
            nextEmp = unspokenSpecialists[0];
            directive = `请结合你的专业方向（${nextEmp.role}）深入查阅项目真实代码，给出具体架构/技术设计、关键路径与落地风险评估。`;
          } else if (unspokenCoder) {
            nextEmp = unspokenCoder;
            directive = "请结合项目现有代码结构，核验前面方案的工程可行性、具体受影响模块路径与最小演进里程碑（只读勘察，不要修改业务代码）。";
          } else if (unspokenOthers[0]) {
            nextEmp = unspokenOthers[0];
            directive = `请从「${nextEmp.role}」视角补充关键遗漏点与可验证标准。`;
          } else {
            break;
          }

          if (!nextEmp) break;
          const recentTranscript = store.listMessages(room.id, 10)
            .map(m => `${m.authorKind === "user" ? "老板" : m.authorKind === "alfi" ? "Alfi" : (store.getEmployee(m.authorId)?.name ?? m.authorId)}：${m.content.slice(0, 600)}`)
            .join("\n\n");

          const turnPrompt = [
            `需求标题：${room.title}`,
            `需求目标：${room.goal ?? room.title}`,
            opts?.resumeDirective ? `最新追加指令：${opts.resumeDirective}` : "",
            `已有讨论摘要：\n${recentTranscript}`,
            `你的本轮任务：${directive}`,
            "要求：只读查阅仓库真实文件作为依据，不修改业务代码；输出结构清晰、具体到文件路径与取舍的干货结论。",
          ].filter(Boolean).join("\n\n");

          const res = await runEmployeeTurn(room, nextEmp, turnPrompt, {
            cwd: room.workspaceRoot,
            policyOverride: "readonly_doc",
            stage: "discuss",
            signal,
          });
          if (res.aborted || abortIfTerminated()) return;
          if (!res.ok) {
            failChannel(`${nextEmp.name} 研讨阶段执行失败：${res.error ?? "未知错误"}`);
            return;
          }

          spokenIds.add(nextEmp.id);
          contributions.push({ emp: nextEmp, text: res.text });
          const latestRoom = store.getRoom(room.id) ?? room;
          room = store.updateRoom(room.id, { turnsUsed: latestRoom.turnsUsed + 1 }) ?? room;
          store.appendMessage({
            id: randomUUID(),
            roomId: room.id,
            authorKind: "employee",
            authorId: nextEmp.id,
            content: res.text,
            ...(res.sideChatRoomId ? { sideChatRoomId: res.sideChatRoomId } : {}),
            ...(res.traceSummary ? { traceSummary: res.traceSummary } : {}),
            createdAt: new Date().toISOString(),
          });
          notify();
        }

        if (abortIfTerminated()) return;

        // Write consolidated proposal.md artifact combining all team perspectives.
        const proposalLines = [
          `# ${room.title}`,
          "",
          "## 目标与边界",
          room.goal ?? room.title,
          "",
          `## 初步框架（${pm?.name ?? "PM"}）`,
          specText,
          "",
          ...contributions.flatMap(c => [
            `## ${c.emp.name}（${c.emp.role}）`,
            c.text,
            "",
          ]),
        ];
        const proposalPath = join(artifactDir, "proposal.md");
        await writeFile(proposalPath, proposalLines.join("\n"), "utf8");
        const proposalArtifact: TeamRoomArtifact = {
          id: `proposal-${randomUUID().slice(0, 6)}`,
          kind: "doc",
          title: `${room.title.slice(0, 18)}-proposal.md`,
          meta: `完整方案 · ${contributions.length + (pm ? 1 : 0)} 位成员共创`,
          path: proposalPath,
          createdAt: new Date().toISOString(),
        };
        const beforeProposal = store.getRoom(room.id) ?? room;
        room = store.updateRoom(room.id, {
          artifacts: [
            ...beforeProposal.artifacts.filter(a => !a.title.endsWith("-proposal.md")),
            proposalArtifact,
          ],
        }) ?? room;
        notify();

        // Independent QA document & evidence audit (never demands git diff on a doc channel!).
        let qaApproved = true;
        if (qa && !abortIfTerminated()) {
          if (pauseOnTurnBudget()) return;
          const qaPrompt = [
            `请独立审校这份纯方案/架构交付文档（注意：本频道明确为方案研讨，**不修改业务代码，请勿要求 git diff**）。`,
            `方案标题：${room.title}`,
            `方案目标：${room.goal ?? room.title}`,
            `汇总方案内容：\n${proposalLines.join("\n").slice(0, 6000)}`,
            `请对照仓库真实代码路径核验：1) 引用的文件/模块是否真实存在；2) 关键边界、风险与可验证指标是否闭环。如有严重事实错误或逻辑漏洞，在回复最开头写 [REJECT] 指出；否则给出简短评审结论。`,
          ].join("\n\n");
          const qaRes = await runEmployeeTurn(room, qa, qaPrompt, {
            cwd: room.workspaceRoot,
            policyOverride: "readonly_doc",
            stage: "qa",
            signal,
          });
          if (qaRes.aborted || abortIfTerminated()) return;
          if (!qaRes.ok) {
            failChannel(`${qa.name} 方案评审失败：${qaRes.error ?? "未知错误"}`);
            return;
          }
          const rejected = /^\s*\[REJECT\]/i.test(qaRes.text);
          const cleanQaText = qaRes.text.replace(/^\s*\[REJECT\]\s*/i, "").trim();
          qaApproved = !rejected;
          const qaMsg = store.appendMessage({
            id: randomUUID(),
            roomId: room.id,
            authorKind: "employee",
            authorId: qa.id,
            content: cleanQaText,
            ...(rejected ? { kind: "bug" as const } : {}),
            ...(qaRes.traceSummary ? { traceSummary: qaRes.traceSummary } : {}),
            createdAt: new Date().toISOString(),
          });
          const latestAfterQa = store.getRoom(room.id) ?? room;
          room = store.updateRoom(room.id, { turnsUsed: latestAfterQa.turnsUsed + 1 }) ?? room;
          notify();

          // One revision pass if QA found concrete gaps in the proposal.
          if (rejected && !abortIfTerminated() && !pauseOnTurnBudget()) {
            const reviser = contributions[0]?.emp ?? pm;
            if (reviser) {
              const revRes = await runEmployeeTurn(
                room,
                reviser,
                `评审 ${qa.name} 指出了方案中的以下问题：\n${cleanQaText}\n请针对性地补充修订方案（只读核查代码，不改业务代码）。`,
                { cwd: room.workspaceRoot, policyOverride: "readonly_doc", stage: "fix", signal },
              );
              if (revRes.aborted || abortIfTerminated()) return;
              if (revRes.ok) {
                await writeFile(
                  proposalPath,
                  `${proposalLines.join("\n")}\n## 评审修订（${reviser.name}）\n${revRes.text}\n`,
                  "utf8",
                );
                store.appendMessage({
                  id: randomUUID(),
                  roomId: room.id,
                  authorKind: "employee",
                  authorId: reviser.id,
                  content: revRes.text,
                  replyToMessageId: qaMsg.id,
                  ...(revRes.traceSummary ? { traceSummary: revRes.traceSummary } : {}),
                  createdAt: new Date().toISOString(),
                });
                const latestAfterRev = store.getRoom(room.id) ?? room;
                room = store.updateRoom(room.id, { turnsUsed: latestAfterRev.turnsUsed + 1 }) ?? room;
                notify();
              }
            }
          }
        }

        if (abortIfTerminated()) return;

        room = store.updateRoom(room.id, { status: "waiting_pr", writeLockOwner: undefined }) ?? room;
        store.appendMessage({
          id: randomUUID(),
          roomId: room.id,
          authorKind: "employee",
          authorId: (qa ?? pm ?? coder)?.id ?? "pm",
          content: `方案研讨与独立审校已完成，完整方案已整理至右侧「产物」栏（\`${proposalArtifact.title}\`）。你可以审阅后继续追问，或在右侧直接结项归档。`,
          deliverMeta: {
            title: proposalArtifact.title,
            meta: `${contributions.length + (pm ? 1 : 0)} 位成员共创 · ${qaApproved ? "评审通过" : "已按评审修订"}`,
            tag: "方案交付",
          },
          createdAt: new Date().toISOString(),
        });
        notify();
        options.onChannelNotice?.({
          kind: "completed",
          room,
          message: `「${room.title}」方案研讨与评审已完成，完整方案（${proposalArtifact.title}）整理在频道右侧「产物」栏里。`,
        });
        return;
      }

      // 4) Standard Code Implementation Loop inside isolated worktree.
      const membersForCode = getRoomMembers();
      const advisorySpecialists = membersForCode.filter(e => !e.isCore && e.toolPolicy === "readonly_doc");
      const specialistNotes: string[] = [];
      for (const specEmp of advisorySpecialists) {
        if (abortIfTerminated() || pauseOnTurnBudget()) return;
        const adviceRes = await runEmployeeTurn(
          room,
          specEmp,
          `需求标题：${room.title}\n需求目标：${room.goal ?? room.title}\nPM 方案：${specText}\n请先从「${specEmp.role}」角度只读核查相关代码，给研发一条简短关键的实现建议或避坑约束（不超过 200 字）。`,
          { cwd: room.workspaceRoot, policyOverride: "readonly_doc", stage: "discuss", signal },
        );
        if (adviceRes.aborted || abortIfTerminated()) return;
        if (!adviceRes.ok) {
          failChannel(`${specEmp.name} 顾问建议阶段执行失败：${adviceRes.error ?? "未知错误"}`);
          return;
        }
        specialistNotes.push(`${specEmp.name}（${specEmp.role}）：${adviceRes.text}`);
        const latestRoom = store.getRoom(room.id) ?? room;
        room = store.updateRoom(room.id, { turnsUsed: latestRoom.turnsUsed + 1 }) ?? room;
        store.appendMessage({
          id: randomUUID(),
          roomId: room.id,
          authorKind: "employee",
          authorId: specEmp.id,
          content: adviceRes.text,
          ...(adviceRes.sideChatRoomId ? { sideChatRoomId: adviceRes.sideChatRoomId } : {}),
          ...(adviceRes.traceSummary ? { traceSummary: adviceRes.traceSummary } : {}),
          createdAt: new Date().toISOString(),
        });
        notify();
      }

      const codingSpecialist = membersForCode.find(e => !e.isCore && e.toolPolicy === "coding_worktree");
      const implementer = codingSpecialist ?? coder;

      if (implementer && room.worktreePath) {
        const implWorktreePath = room.worktreePath;
        if (abortIfTerminated() || pauseOnTurnBudget()) return;
        room = store.updateRoom(room.id, { writeLockOwner: implementer.id }) ?? room;
        const adviceSection = specialistNotes.length > 0 ? `\n专家建议：\n${specialistNotes.join("\n")}\n` : "";
        const resumeSection = opts?.resumeDirective ? `\n最新追加指令：${opts.resumeDirective}\n` : "";
        const coderRes = await runEmployeeTurn(
          room,
          implementer,
          `请严格按照下面方案在当前隔离 Worktree 中完成最小、干净的代码实现，并运行相关测试验证：\n\n标题：${room.title}\n目标：${room.goal ?? room.title}\nPM 方案：${specText}${adviceSection}${resumeSection}\n注意：不要执行 git push 或 gh pr merge；改完后简短说明改了哪些文件与测试结果。`,
          { cwd: implWorktreePath, stage: "implement", signal },
        );
        if (coderRes.aborted || abortIfTerminated()) return;
        const latestAfterCoder = store.getRoom(room.id) ?? room;
        room = store.updateRoom(room.id, { writeLockOwner: undefined, turnsUsed: latestAfterCoder.turnsUsed + 1 }) ?? room;

        if (!coderRes.ok) {
          failChannel(`${implementer.name} 实现阶段执行失败：${coderRes.error ?? "未知错误"}`);
          return;
        }

        const hasChanges = await hasWorktreeChanges(implWorktreePath, room.baseCommit);
        if (abortIfTerminated()) return;

        store.appendMessage({
          id: randomUUID(),
          roomId: room.id,
          authorKind: "employee",
          authorId: implementer.id,
          content: hasChanges && qa ? `${coderRes.text}\n@${qa.name} 请独立验收。` : coderRes.text,
          ...(coderRes.sideChatRoomId ? { sideChatRoomId: coderRes.sideChatRoomId } : {}),
          ...(coderRes.traceSummary ? { traceSummary: coderRes.traceSummary } : {}),
          createdAt: new Date().toISOString(),
        });
        notify();

        if (!hasChanges) {
          failChannel(`${implementer.name} 本轮未在隔离分支产生任何代码改动，已停止推进并跳过 QA 验收（你可以在频道发消息补充指示或让 Alfi 调整为纯方案讨论）。`);
          return;
        }

        // 5) QA independent adversarial verification (+ 1 automatic fix loop if [REJECT] + Phase 2 Skill Distillation!).
        if (qa) {
          let qaApproved = false;
          let lastQaMsgId: string | undefined;
          let rejectionNoteForSkill: string | undefined;
          let fixSummaryForSkill: string | undefined;

          for (let attempt = 0; attempt < 2; attempt++) {
            if (abortIfTerminated() || pauseOnTurnBudget()) return;
            const wtPath = room.worktreePath;
            if (!wtPath) break;
            const diffFiles = await listWorktreeChangedFiles(wtPath, room.baseCommit);
            const qaRes = await runEmployeeTurn(
              room,
              qa,
              `请独立对抗验收当前 Worktree 改动。\n原始需求：${room.goal ?? room.title}\n改动文件：${diffFiles.join(", ") || "（请用 git status / diff 核查）"}\n请检查边界条件并跑相关单测。若发现真实 Bug 必须修复，请在回复最开头写 [REJECT] 并指出具体复现和位置；若确认通过，请简短给出验收结论。`,
              { cwd: wtPath, stage: "qa", signal },
            );
            if (qaRes.aborted || abortIfTerminated()) return;
            if (!qaRes.ok) {
              failChannel(`${qa.name} 验收阶段执行失败：${qaRes.error ?? "未知错误"}`);
              return;
            }
            const rejected = /^\s*\[REJECT\]/i.test(qaRes.text);
            const cleanQaText = qaRes.text.replace(/^\s*\[REJECT\]\s*/i, "").trim();
            const qaMsg = store.appendMessage({
              id: randomUUID(),
              roomId: room.id,
              authorKind: "employee",
              authorId: qa.id,
              content: cleanQaText,
              ...(rejected ? { kind: "bug" as const } : {}),
              ...(qaRes.traceSummary ? { traceSummary: qaRes.traceSummary } : {}),
              createdAt: new Date().toISOString(),
            });
            lastQaMsgId = qaMsg.id;
            const latestAfterQa = store.getRoom(room.id) ?? room;
            room = store.updateRoom(room.id, { turnsUsed: latestAfterQa.turnsUsed + 1 }) ?? room;
            notify();

            if (!rejected || attempt === 1) {
              qaApproved = !rejected;
              break;
            }

            if (abortIfTerminated() || pauseOnTurnBudget()) return;

            // Implementer fixes QA's rejected issue (quoting QA's message!).
            rejectionNoteForSkill = cleanQaText;
            room = store.updateRoom(room.id, { writeLockOwner: implementer.id }) ?? room;
            const fixRes = await runEmployeeTurn(
              room,
              implementer,
              `QA ${qa.name} 发现了以下问题并打回：\n${cleanQaText}\n请在当前 Worktree 中直接修复并重新跑绿测试。`,
              { cwd: wtPath, stage: "fix", signal },
            );
            if (fixRes.aborted || abortIfTerminated()) return;
            const latestAfterFix = store.getRoom(room.id) ?? room;
            room = store.updateRoom(room.id, { writeLockOwner: undefined, turnsUsed: latestAfterFix.turnsUsed + 1 }) ?? room;
            if (!fixRes.ok) {
              failChannel(`${implementer.name} 修复阶段执行失败：${fixRes.error ?? "未知错误"}`);
              return;
            }
            fixSummaryForSkill = fixRes.text;
            store.appendMessage({
              id: randomUUID(),
              roomId: room.id,
              authorKind: "employee",
              authorId: implementer.id,
              content: `${fixRes.text}\n@${qa.name} 已修复，请复测。`,
              replyToMessageId: lastQaMsgId,
              ...(fixRes.traceSummary ? { traceSummary: fixRes.traceSummary } : {}),
              createdAt: new Date().toISOString(),
            });
            notify();
          }

          if (abortIfTerminated()) return;

          // Phase 2: Auto-distill a reusable SKILL.md when implementer recovers from a real QA rejection!
          if (qaApproved && rejectionNoteForSkill && fixSummaryForSkill) {
            const distilled = await distillSkillFromRecovery({
              hr,
              employeeId: implementer.id,
              room,
              rejectionNote: rejectionNoteForSkill,
              fixSummary: fixSummaryForSkill,
              askModel: prompt => askQuickText(prompt, room.projectId),
            });
            if (abortIfTerminated()) return;
            const latestBeforeSkill = store.getRoom(room.id) ?? room;
            room = store.updateRoom(room.id, {
              artifacts: [...latestBeforeSkill.artifacts, distilled.artifact],
            }) ?? room;
            store.appendMessage({
              id: randomUUID(),
              roomId: room.id,
              authorKind: "system",
              authorId: "system",
              content: `已将本次踩坑修复沉淀为 ${implementer.name} 的专属技能 \`${distilled.skillName}\`（可在右侧「产物」栏或员工档案查看）。`,
              createdAt: new Date().toISOString(),
            });
            notify();
          }

          if (abortIfTerminated()) return;

          await finalizeDelivery({
            room,
            qa,
            qaApproved,
            ghReady,
            ghRepo,
          });
          return;
        }
      }

      if (abortIfTerminated()) return;

      // Fallback completion (when no coder/worktree).
      room = store.updateRoom(room.id, { status: "waiting_pr" }) ?? room;
      notify();
      options.onChannelNotice?.({
        kind: "completed",
        room,
        message: `「${room.title}」已经跑完了，产物整理在频道右侧「产物」栏里。`,
      });
    } catch (error) {
      if (abortIfTerminated()) return;
      const msg = error instanceof Error ? error.message : String(error);
      failChannel(msg);
    } finally {
      if (channelAborts.get(room.id) === controller) {
        channelAborts.delete(room.id);
      }
    }
  }

  async function syncChannelGh(roomId: string): Promise<TeamRoomRecord | undefined> {
    if (closed) return undefined;
    const result = await runSettlement(roomId, "sync", async () => ({ ok: true, message: "", room: await syncChannelGhInternal(roomId) }));
    return result.room ?? store.getRoom(roomId);
  }

  async function syncChannelGhInternal(roomId: string): Promise<TeamRoomRecord | undefined> {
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
          await gh.commentOnPr(wtPath, prNum, `已自动 Rebase 到最新 \`${baseBranch}\` 并推送更新，PR 恢复可合并状态。`).catch(() => undefined);
          notify();
          return;
        }

        // If automatic rebase hit code conflicts, wake Coder to resolve and test cleanly.
        const coder = store.getEmployee("coder");
        if (coder && !isRoomTerminated(room.id)) {
          const controller = new AbortController();
          channelAborts.set(room.id, controller);
          try {
            const res = await runEmployeeTurn(
              room,
              coder,
              `GitHub PR #${prNum} 与目标分支 \`${baseBranch}\` 存在合并冲突（${rebaseResult.detail}）。请在当前 Worktree 同步最新 \`origin/${baseBranch}\`、解决冲突并跑绿测试。`,
              { cwd: wtPath, stage: "conflict_fix", signal: controller.signal },
            );
            if (res.aborted || isRoomTerminated(room.id, controller.signal)) return;
            if (!res.ok) {
              store.appendMessage({
                id: randomUUID(),
                roomId: room.id,
                authorKind: "system",
                authorId: "system",
                content: `PR #${prNum} 冲突自动修复失败：${res.error ?? "未知错误"}`,
                createdAt: new Date().toISOString(),
              });
              notify();
              return;
            }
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
              ...(res.traceSummary ? { traceSummary: res.traceSummary } : {}),
              createdAt: new Date().toISOString(),
            });
            await gh.commentOnPr(wtPath, prNum, `已解决与 \`${baseBranch}\` 的冲突并更新分支：${res.text.slice(0, 260)}`).catch(() => undefined);
            notify();
          } finally {
            if (channelAborts.get(room.id) === controller) channelAborts.delete(room.id);
          }
        }
      })().finally(() => { inFlight.delete(task); });
      trackRoomWork(room.id, task);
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

    if (newComments.length > 0 && !activeRuntimes.has(room.id) && !isRoomTerminated(room.id)) {
      const combinedComment = newComments.map(c => c.body).join("\n");
      const targetRole = classifyPrReviewComment(combinedComment);
      const responder = store.getEmployee(targetRole) ?? store.getEmployee("coder");
      if (responder) {
        const task = (async () => {
          const controller = new AbortController();
          channelAborts.set(room.id, controller);
          try {
            const res = await runEmployeeTurn(
              room,
              responder,
              targetRole === "pm"
                ? `老板在 GitHub PR #${room.ghPrNumber} 留了产品/方案评论：\n${newComments.map(c => `- ${c.body}`).join("\n")}\n请先给出清晰的产品结论或范围调整建议；如需研发改代码请明确说明改动点。`
                : `老板在 GitHub PR #${room.ghPrNumber} 留了新评论：\n${newComments.map(c => `- ${c.body}`).join("\n")}\n请在当前 Worktree 修复并跑绿测试。`,
              { cwd: targetRole === "pm" ? room.workspaceRoot : room.worktreePath, stage: "pr_review", signal: controller.signal },
            );
            if (res.aborted || isRoomTerminated(room.id, controller.signal)) return;
            if (!res.ok) {
              store.appendMessage({
                id: randomUUID(),
                roomId: room.id,
                authorKind: "system",
                authorId: "system",
                content: `${responder.name} 处理 PR #${room.ghPrNumber} 评论失败：${res.error ?? "未知错误"}`,
                createdAt: new Date().toISOString(),
              });
              notify();
              return;
            }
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
              ...(res.traceSummary ? { traceSummary: res.traceSummary } : {}),
              createdAt: new Date().toISOString(),
            });
            notify();
          } finally {
            if (channelAborts.get(room.id) === controller) channelAborts.delete(room.id);
          }
        })().finally(() => { inFlight.delete(task); });
        trackRoomWork(room.id, task);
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

    const preliminaryIntent = classifyChannelIntent({
      title: input.title.trim(),
      goal: input.goal.trim(),
      worktreePath: matchedProject ? "__pending__" : undefined,
      mode,
    });

    let worktreePath: string | undefined;
    let worktreeBranch: string | undefined;
    let baseCommit: string | undefined;

    if (matchedProject && mode === "standard" && preliminaryIntent === "code") {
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
    trackRoomWork(room.id, task);
    return room;
  }

  const recovery = recoverTeamMerges(store).then(() => recoverTeamClosures(store)).finally(() => {
    recovering = false;
    notify();
  });

  // Background lightweight PR watcher (runs only when there are open PR channels).
  const prPollMs = options.prPollIntervalMs ?? DEFAULT_PR_POLL_MS;
  const prTimer = setInterval(() => {
    if (closed) return;
    const openChannels = store.listRooms({ kind: "channel", activeOnly: true }).filter(c => c.ghPrNumber && c.ghPrState === "open");
    if (openChannels.length === 0) return;
    const job = (async () => {
      for (const ch of openChannels) {
        if (closed) break;
        await syncChannelGh(ch.id).catch(() => undefined);
      }
    })().finally(() => { inFlight.delete(job); });
    inFlight.add(job);
  }, prPollMs);
  prTimer.unref?.();

  // Recover channels left in "running" state across a server restart so they never spin forever.
  for (const ch of store.listRooms({ kind: "channel", activeOnly: true })) {
    if (ch.status !== "running" || store.listMergeJournals().some(entry => entry.roomId === ch.id)
      || store.listClosureJournals().some(entry => entry.roomId === ch.id)) continue;
    store.updateRoom(ch.id, { status: "waiting_pr", writeLockOwner: undefined });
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

  // Phase 3: Budget-guarded autonomy & external Bug/CI patrol timer (+ quick startup proactive check).
  const triggerScheduledPatrol = () => {
    if (closed) return;
    if (activeRuntimes.size > 0) return;
    if (!autonomy.hasBudget().ok) return;
    const job = autonomy.runPatrol().then(() => undefined).catch(() => undefined).finally(() => { inFlight.delete(job); });
    inFlight.add(job);
  };
  const startupPatrolTimer = setTimeout(triggerScheduledPatrol, DEFAULT_STARTUP_PATROL_DELAY_MS);
  startupPatrolTimer.unref?.();
  const patrolMs = options.patrolIntervalMs ?? DEFAULT_PATROL_POLL_MS;
  const patrolTimer = setInterval(triggerScheduledPatrol, patrolMs);
  patrolTimer.unref?.();

  function buildStateView(): TeamsStateView {
    const { rooms: allChannels, pending } = listRecoveryChannels(store);
    const activeChannels = allChannels.filter(c => pending.has(c.id) || (c.status !== "merged" && c.status !== "closed"));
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
        ...(pending.has(ch.id) ? { recoveryRequired: true } : {}),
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
    const activeActivity: TeamActiveActivity | undefined = active
      ? {
        employeeId: active.employeeId,
        ...(active.stage ? { stage: active.stage } : {}),
        ...(active.toolName ? { toolName: active.toolName } : {}),
        ...(active.toolDetail ? { toolDetail: active.toolDetail } : {}),
        toolCount: active.toolCount,
        startedAt: new Date(active.startedAt).toISOString(),
      }
      : undefined;
    const syncState = store.getPrSyncState(room.id);
    const pendingRecovery = channelRecovery(store, room);
    return {
      ...(pendingRecovery ? { recovery: pendingRecovery } : {}),
      instanceId: options.instanceId,
      sequence,
      room,
      members,
      messages,
      artifacts: room.artifacts,
      ghLinks,
      busy: Boolean(active) || roomWork.has(room.id) || settlements.has(room.id),
      ...(active ? { activeActorId: active.employeeId } : {}),
      ...(activeActivity ? { activeActivity } : {}),
      ...(syncState?.lastMergeable ? { lastMergeable: syncState.lastMergeable } : {}),
    };
  }

  return {
    store,
    hr,
    gh,

    async getState() {
      await recovery;
      const anyProject = options.registry.configs.values().next().value;
      ghAvailableCached = await gh.isAvailable(anyProject?.workspaceRoot).catch(() => false);
      return buildStateView();
    },

    peekState: buildStateView,
    getRoomView: buildRoomView,

    listChannels(opts) {
      const { rooms: all, pending } = listRecoveryChannels(store);
      const filtered = opts?.includeArchived
        ? all
        : all.filter(c => pending.has(c.id) || (c.status !== "merged" && c.status !== "closed"));
      return filtered.map(ch => {
        const msgs = store.listMessages(ch.id, 1);
        const last = msgs.at(-1);
        const memberLabels = ch.memberIds.map(id => {
          const emp = store.getEmployee(id);
          return emp ? `${emp.name}(${emp.id})` : id;
        });
        return {
          id: ch.id,
          title: ch.title,
          status: ch.status,
          mode: ch.mode ?? "standard",
          origin: ch.origin,
          ...(ch.projectId ? { projectId: ch.projectId } : {}),
          ...(ch.projectName ? { projectName: ch.projectName } : {}),
          ...(ch.worktreeBranch ? { worktreeBranch: ch.worktreeBranch } : {}),
          ...(ch.ghIssueNumber ? { ghIssueNumber: ch.ghIssueNumber } : {}),
          ...(ch.ghPrNumber ? { ghPrNumber: ch.ghPrNumber } : {}),
          ...(ch.ghPrState ? { ghPrState: ch.ghPrState } : {}),
          members: memberLabels,
          artifactCount: ch.artifacts.length,
          busy: activeRuntimes.has(ch.id) || roomWork.has(ch.id) || settlements.has(ch.id),
          ...(last ? { lastMessagePreview: last.content.slice(0, 120) } : {}),
          updatedAt: ch.updatedAt,
        };
      });
    },

    readChannel(roomId, limit = 20) {
      const room = store.getRoom(roomId);
      if (!room || room.kind !== "channel") return undefined;
      const safeLimit = Math.max(1, Math.min(limit, 50));
      const allMessages = store.listMessages(room.id, 120);
      const recent = allMessages.slice(-safeLimit);
      const members = room.memberIds
        .map(id => store.getEmployee(id))
        .filter((e): e is TeamEmployeeRecord => Boolean(e))
        .map(e => ({ id: e.id, name: e.name, role: e.role }));
      return {
        id: room.id,
        title: room.title,
        ...(room.goal ? { goal: room.goal } : {}),
        status: room.status,
        mode: room.mode ?? "standard",
        ...(room.projectId ? { projectId: room.projectId } : {}),
        ...(room.projectName ? { projectName: room.projectName } : {}),
        ...(room.worktreeBranch ? { worktreeBranch: room.worktreeBranch } : {}),
        ...(room.ghIssueNumber ? { ghIssueNumber: room.ghIssueNumber } : {}),
        ...(room.ghPrNumber ? { ghPrNumber: room.ghPrNumber } : {}),
        ...(room.ghPrState ? { ghPrState: room.ghPrState } : {}),
        busy: activeRuntimes.has(room.id) || roomWork.has(room.id) || settlements.has(room.id),
        members,
        artifacts: room.artifacts,
        messages: recent.map(m => ({
          id: m.id,
          authorName: m.authorKind === "user"
            ? "我"
            : m.authorKind === "alfi"
              ? "Alfi"
              : m.authorKind === "system"
                ? "系统"
                : (store.getEmployee(m.authorId)?.name ?? m.authorId),
          authorId: m.authorId,
          content: m.content,
          createdAt: m.createdAt,
        })),
      };
    },

    async sendChannelDirective(roomId, input) {
      const blocked = mutationBlock(roomId);
      if (blocked) return { ok: false, message: blocked };
      if (roomWork.has(roomId) && !activeRuntimes.get(roomId)?.runtime) return { ok: false, message: "CHANNEL_BUSY" };
      let room = store.getRoom(roomId);
      if (!room || room.kind !== "channel") {
        return { ok: false, message: `未找到频道 ${roomId}。` };
      }
      if (room.status === "closed" || room.status === "merged") {
        return { ok: false, message: `频道「${room.title}」已归档（${room.status}），无法继续发送指令。` };
      }
      const content = input.content.trim();
      if (!content) {
        return { ok: false, message: "指令内容不能为空。" };
      }

      // Auto-invite explicitly specified or @mentioned active colleagues.
      const allActive = store.listEmployees();
      const nextMemberIds = new Set(room.memberIds);
      if (input.targetEmployeeId) {
        const target = store.getEmployee(input.targetEmployeeId);
        if (target && !target.isHr) nextMemberIds.add(target.id);
      }
      for (const candidate of allActive) {
        if (!candidate.isHr && content.includes(`@${candidate.name}`)) {
          nextMemberIds.add(candidate.id);
        }
      }
      if (nextMemberIds.size !== room.memberIds.length) {
        room = store.updateRoom(room.id, { memberIds: [...nextMemberIds] }) ?? room;
      }

      const directiveMsg = store.appendMessage({
        id: randomUUID(),
        roomId: room.id,
        authorKind: "alfi",
        authorId: "alfi",
        content,
        createdAt: new Date().toISOString(),
      });
      notify();

      // If an agent is actively running in this room, steer it non-blockingly.
      const live = activeRuntimes.get(room.id);
      if (live?.runtime) {
        void live.runtime.steer?.(`Alfi 转达老板指令：${content}`)?.catch(() => undefined);
        return {
          ok: true,
          message: `已将指令实时转达给频道「${room.title}」中正在执行的成员。`,
          room: buildRoomView(room.id),
        };
      }

      // Option A: Resume full adaptive lifecycle loop!
      if (input.resume) {
        const resumedRoom = store.updateRoom(room.id, { status: "running", writeLockOwner: undefined }) ?? room;
        notify();
        const task = runChannelLifecycle(resumedRoom, { resumeDirective: content }).finally(() => { inFlight.delete(task); });
        trackRoomWork(room.id, task);
        return {
          ok: true,
          message: `已把指令发入频道「${room.title}」并重新启动团队协作推进。`,
          room: buildRoomView(room.id),
        };
      }

      // Option B: Direct single-turn response from the right channel member.
      const members = room.memberIds
        .map(id => store.getEmployee(id))
        .filter((e): e is TeamEmployeeRecord => Boolean(e && !e.isHr));
      const explicitTarget = input.targetEmployeeId ? store.getEmployee(input.targetEmployeeId) : undefined;
      const mentioned = members.find(m => content.includes(`@${m.name}`));
      const docSpecialist = classifyChannelIntent(room) === "doc"
        ? members.find(m => !m.isCore)
        : undefined;
      const target = explicitTarget ?? mentioned ?? docSpecialist ?? store.getEmployee("coder") ?? members[0];
      if (!target) {
        return { ok: false, message: `频道「${room.title}」当前没有可响应的成员。`, room: buildRoomView(room.id) };
      }

      const currentRoom = room;
      const task = (async () => {
        const controller = new AbortController();
        channelAborts.set(currentRoom.id, controller);
        try {
          const isDoc = classifyChannelIntent(currentRoom) === "doc";
          const recent = store.listMessages(currentRoom.id, 12)
            .map(m => `${m.authorKind === "user" ? "老板" : m.authorKind === "alfi" ? "Alfi" : (store.getEmployee(m.authorId)?.name ?? m.authorId)}：${m.content}`)
            .join("\n");
          const prompt = [
            `频道「${currentRoom.title}」近期对话：\n${recent}`,
            `Alfi 转达了老板的新指令：「${content}」`,
            isDoc
              ? "请只读查阅相关代码直接回应并在方案层面推进（不要修改业务代码）。"
              : "请直接落实处理并简短回复（如修改了代码，请跑相关测试）。",
          ].join("\n\n");
          const res = await runEmployeeTurn(currentRoom, target, prompt, {
            cwd: isDoc ? currentRoom.workspaceRoot : (currentRoom.worktreePath ?? currentRoom.workspaceRoot),
            ...(isDoc ? { policyOverride: "readonly_doc" as const } : {}),
            stage: "reply",
            signal: controller.signal,
          });
          if (res.aborted || isRoomTerminated(currentRoom.id, controller.signal)) return;
          if (!res.ok) {
            store.appendMessage({
              id: randomUUID(),
              roomId: currentRoom.id,
              authorKind: "system",
              authorId: "system",
              content: `${target.name} 响应指令失败：${res.error ?? "未知错误"}`,
              createdAt: new Date().toISOString(),
            });
            notify();
            return;
          }
          if (!isDoc && currentRoom.worktreePath && currentRoom.worktreeBranch && await hasWorktreeChanges(currentRoom.worktreePath)) {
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
            replyToMessageId: directiveMsg.id,
            ...(res.sideChatRoomId ? { sideChatRoomId: res.sideChatRoomId } : {}),
            ...(res.traceSummary ? { traceSummary: res.traceSummary } : {}),
            createdAt: new Date().toISOString(),
          });
          notify();
        } finally {
          if (channelAborts.get(currentRoom.id) === controller) channelAborts.delete(currentRoom.id);
        }
      })().finally(() => { inFlight.delete(task); });
      trackRoomWork(room.id, task);

      return {
        ok: true,
        message: `已将指令发入频道「${room.title}」并指派 ${target.name}（${target.role}）响应。`,
        room: buildRoomView(room.id),
      };
    },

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
      const blocked = mutationBlock(roomId)
        ?? (roomWork.has(roomId) && !activeRuntimes.get(roomId)?.runtime ? "CHANNEL_BUSY" : undefined);
      if (blocked) throw Object.assign(new Error(blocked), { status: 409, code: blocked });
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

      // If an agent is actively running in this room, steer it non-blockingly (or avoid duplicate overlapping HR turns).
      const live = activeRuntimes.get(room.id);
      if (live) {
        if (live.runtime) {
          const quoted = input.replyToMessageId ? store.getMessage(input.replyToMessageId) : undefined;
          const steerText = quoted
            ? `老板引用了之前的消息（「${quoted.content.slice(0, 120)}」）并插话：${content}`
            : `老板插话：${content}`;
          void live.runtime.steer?.(steerText)?.catch(() => undefined);
        }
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
              if (res.aborted) return;
              if (!res.ok) {
                store.appendMessage({
                  id: randomUUID(),
                  roomId: room.id,
                  authorKind: "system",
                  authorId: "system",
                  content: `${emp.name} 本轮执行失败：${res.error ?? "未知错误"}`,
                  createdAt: new Date().toISOString(),
                });
                notify();
                return;
              }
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
            if (isRoomTerminated(room.id)) return;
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

            // Pick responder: explicit @mention > author of quoted message > doc specialist / coder > first member.
            const members = currentRoom.memberIds
              .map(id => store.getEmployee(id))
              .filter((e): e is TeamEmployeeRecord => Boolean(e));
            const mentioned = members.find(m => content.includes(`@${m.name}`));
            const quotedMsg = input.replyToMessageId ? store.getMessage(input.replyToMessageId) : undefined;
            const quotedEmp = quotedMsg && quotedMsg.authorKind === "employee" ? store.getEmployee(quotedMsg.authorId) : undefined;
            const isDoc = classifyChannelIntent(currentRoom) === "doc";
            const docSpecialist = isDoc ? members.find(m => !m.isCore && !m.isHr) : undefined;
            const target = mentioned ?? quotedEmp ?? docSpecialist ?? store.getEmployee("coder") ?? members[0];
            if (!target) return;

            const recent = store.listMessages(currentRoom.id, 12)
              .map(m => `${m.authorKind === "user" ? "老板" : m.authorKind === "alfi" ? "Alfi" : (store.getEmployee(m.authorId)?.name ?? m.authorId)}：${m.content}`)
              .join("\n");
            const prompt = [
              `频道「${currentRoom.title}」近期对话：\n${recent}`,
              quotedMsg ? `老板特别引用了这条消息：「${quotedMsg.content}」` : "",
              isDoc
                ? "请针对老板刚发的插话只读查阅代码并在方案层面直接回复（不要修改业务代码）。"
                : "请针对老板刚发的插话直接处理并简短回复（如修改了代码，请跑相关测试）。",
            ].filter(Boolean).join("\n\n");

            const controller = new AbortController();
            channelAborts.set(currentRoom.id, controller);
            try {
              const res = await runEmployeeTurn(currentRoom, target, prompt, {
                cwd: isDoc ? currentRoom.workspaceRoot : (currentRoom.worktreePath ?? currentRoom.workspaceRoot),
                ...(isDoc ? { policyOverride: "readonly_doc" as const } : {}),
                stage: "reply",
                signal: controller.signal,
              });
              if (res.aborted || isRoomTerminated(currentRoom.id, controller.signal)) return;
              if (!res.ok) {
                store.appendMessage({
                  id: randomUUID(),
                  roomId: currentRoom.id,
                  authorKind: "system",
                  authorId: "system",
                  content: `${target.name} 回复失败：${res.error ?? "未知错误"}`,
                  createdAt: new Date().toISOString(),
                });
                notify();
                return;
              }

              if (!isDoc && currentRoom.worktreePath && currentRoom.worktreeBranch && await hasWorktreeChanges(currentRoom.worktreePath)) {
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
                ...(res.traceSummary ? { traceSummary: res.traceSummary } : {}),
                createdAt: new Date().toISOString(),
              });
              notify();
            } finally {
              if (channelAborts.get(currentRoom.id) === controller) channelAborts.delete(currentRoom.id);
            }
          }
        } catch (error) {
          if (isRoomTerminated(room.id)) return;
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
      trackRoomWork(room.id, task);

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

    cancelChannel(roomId) {
      const blocked = mutationBlock(roomId);
      if (blocked) return { ok: false, message: blocked };
      const room = store.getRoom(roomId);
      if (!room || room.kind !== "channel") {
        return { ok: false, message: `未找到频道 ${roomId}。` };
      }
      if (room.status === "merged" || room.status === "closed") {
        return { ok: false, message: `频道「${room.title}」已归档（${room.status}），无需暂停。`, room: buildRoomView(room.id) };
      }
      const wasActive = activeRuntimes.has(room.id) || channelAborts.has(room.id) || room.status === "running";
      abortChannel(room.id);
      store.updateRoom(room.id, { status: "waiting_pr", writeLockOwner: undefined });
      if (wasActive) {
        store.appendMessage({
          id: randomUUID(),
          roomId: room.id,
          authorKind: "system",
          authorId: "system",
          content: room.worktreeBranch
            ? `已手动暂停自动推进，隔离分支 \`${room.worktreeBranch}\` 仍完整保留——你可以随时补充指示或点击继续推进。`
            : "已手动暂停自动推进，你可以随时补充指示或点击继续推进。",
          createdAt: new Date().toISOString(),
        });
      }
      notify();
      return {
        ok: true,
        message: wasActive ? `已暂停频道「${room.title}」的当前执行。` : `频道「${room.title}」当前未在执行。`,
        room: buildRoomView(room.id),
      };
    },

    async resumeChannel(roomId, directive) {
      // Pause acknowledges cancellation immediately; resume waits for its tools
      // and runtime to relinquish the old worktree before starting a new turn.
      if (!activeRuntimes.has(roomId) && !channelAborts.has(roomId)) {
        await Promise.allSettled([...(roomWork.get(roomId) ?? [])]);
      }
      const blocked = mutationBlock(roomId);
      if (blocked) return { ok: false, message: blocked };
      const room = store.getRoom(roomId);
      if (!room || room.kind !== "channel") {
        return { ok: false, message: `未找到频道 ${roomId}。` };
      }
      if (room.status === "merged" || room.status === "closed") {
        return { ok: false, message: `频道「${room.title}」已归档（${room.status}），无法恢复。`, room: buildRoomView(room.id) };
      }
      if (roomWork.has(room.id) || activeRuntimes.has(room.id) || channelAborts.has(room.id)) {
        return { ok: false, message: `频道「${room.title}」正在执行中。`, room: buildRoomView(room.id) };
      }
      const trimmed = directive?.trim();
      if (trimmed) {
        store.appendMessage({
          id: randomUUID(),
          roomId: room.id,
          authorKind: "user",
          authorId: "user",
          content: trimmed,
          createdAt: new Date().toISOString(),
        });
      } else {
        store.appendMessage({
          id: randomUUID(),
          roomId: room.id,
          authorKind: "system",
          authorId: "system",
          content: "已重新启动团队协作推进。",
          createdAt: new Date().toISOString(),
        });
      }
      const bumpedMaxTurns = !hasTurnBudget(room) ? room.turnsUsed + 8 : undefined;
      const resumed = store.updateRoom(room.id, {
        status: "running",
        writeLockOwner: undefined,
        ...(bumpedMaxTurns ? { maxTurns: bumpedMaxTurns } : {}),
      }) ?? room;
      notify();
      const task = runChannelLifecycle(resumed, {
        ...(trimmed ? { resumeDirective: trimmed } : { resumeDirective: "继续推进未完成的任务与验收。" }),
      }).finally(() => { inFlight.delete(task); });
      trackRoomWork(room.id, task);
      return {
        ok: true,
        message: `已恢复频道「${room.title}」的自动推进。`,
        room: buildRoomView(room.id),
      };
    },

    recoverChannel(roomId) {
      return runSettlement(roomId, "recover", async () => {
        const room = store.getRoom(roomId);
        if (!room || room.kind !== "channel") return { ok: false, message: "ROOM_NOT_FOUND" };
        const hadJournal = store.listMergeJournals().some(entry => entry.roomId === roomId);
        await recoverTeamMerges(store, roomId);
        const updated = store.getRoom(roomId);
        const unresolved = store.listMergeJournals().some(entry => entry.roomId === roomId);
        const outcome = unresolved ? "unresolved" : !hadJournal ? "unchanged" : updated?.status === "merged" ? "merged" : "retry";
        return { ok: true, room: updated, outcome, message: unresolved
          ? "仍无法确认合并结果；日志和工作区已保留，请检查恢复证据并处理 Git 现场后重试。"
          : !hadJournal ? "当前已无待恢复合并记录，频道状态已刷新。"
            : updated?.status === "merged" ? "已确认合并完成，频道已归档。"
              : "原目标分支未变化，已恢复为待确认，可以重新结项。" };
      });
    },

    settleChannel(roomId, outcome, reason) {
      if (closed) return Promise.resolve({ ok: false, message: "TEAMS_CLOSED" });
      const existingRoom = store.getRoom(roomId);
      const pendingClose = store.listClosureJournals().some(entry => entry.roomId === roomId && entry.action === "closed");
      if (existingRoom?.ghPrNumber && existingRoom.workspaceRoot && !(outcome === "closed" && pendingClose)) {
        return this.managePr(existingRoom.ghPrNumber, outcome === "merged" ? "merge" : "close", reason);
      }
      return runSettlement(roomId, outcome, async () => {
        const room = store.getRoom(roomId);
        if (!room || room.kind !== "channel") {
          return { ok: false, message: `未找到频道 ${roomId}。` };
        }
        if ((room.status === "merged" || room.status === "closed") && !(pendingClose && outcome === "closed")) {
          return { ok: room.status === outcome, room, message: `频道已归档（${room.status}）。` };
        }
        if (outcome === "merged" && room.worktreePath && room.workspaceRoot && room.worktreeBranch) {
          const merged = await mergeTaskWorktree({
            workspaceRoot: room.workspaceRoot,
            worktreePath: room.worktreePath,
            worktreeBranch: room.worktreeBranch,
            commitMessage: `feat: ${room.title}`,
            checkpoint: checkpoint => store.saveMergeJournal(room.id, checkpoint),
          });
          if (!merged.ok) {
            // A normal Git rejection (including a successfully aborted conflict)
            // is a known failure. Exceptions and failed aborts retain evidence.
            if (!merged.error?.startsWith("MERGE_ABORT_FAILED")) store.clearMergeJournal(room.id);
            return { ok: false, room, message: `本地合并失败：${merged.error ?? "merge_failed"}` };
          }
          const settled = await settleChannelPr(room, "merged", reason, { skipWorktreeCleanup: true, cleanupError: merged.cleanupError, localMerge: true });
          return { ok: true, room: settled, message: merged.cleanupError
            ? `本地分支已合并并归档频道「${room.title}」，但临时工作区清理失败：${merged.cleanupError}`
            : `已将本地分支合入主分支并归档频道「${room.title}」。` };
        }
        const settled = await settleChannelPr(room, outcome, reason);
        return {
          ok: true,
          room: settled,
          message: outcome === "merged"
            ? `已归档频道「${room.title}」。`
            : `已关闭频道「${room.title}」，请查看结项消息中的清理结果。`,
        };
      });
    },

    deleteChannel(roomId) {
      return runSettlement(roomId, "delete", async () => {
        const room = store.getRoom(roomId);
        if (!room || room.kind !== "channel") {
          return { ok: false, message: `未找到频道 ${roomId}。` };
        }
        abortChannel(room.id);
        const existing = store.listClosureJournals().find(entry => entry.roomId === roomId);
        if (existing?.action !== "delete") store.saveClosureJournal({ roomId, action: "delete", phase: "prepared" });
        if (existing?.action !== "delete" || existing.phase !== "cleaned") {
          try {
            await cleanupChannelWorktree(room);
            const safeRoomDir = room.id.replace(/[^a-zA-Z0-9_-]/g, "-");
            await rm(join(options.directory, "team-artifacts", safeRoomDir), { recursive: true, force: true });
            store.removeWorklogByRoom(room.id);
          } catch (error) {
            // Persist a non-runnable state even when only part of cleanup finished.
            recoverTeamClosures(store, room.id);
            throw error;
          }
          store.saveClosureJournal({ roomId, action: "delete", phase: "cleaned" });
        }
        store.finishDeletion(room.id);
        notify();
        return { ok: true, message: `已删除频道「${room.title}」并清理关联临时分支与产物。` };
      });
    },

    async readChannelArtifact(roomId, artifactId) {
      const room = store.getRoom(roomId);
      if (!room || room.kind !== "channel") return undefined;
      const artifact = room.artifacts.find(a => a.id === artifactId);
      if (!artifact?.path) return undefined;
      if (artifact.kind === "preview") {
        if (!room.worktreePath || artifact.path !== room.worktreePath) return undefined;
        const baseRef = room.baseCommit || "HEAD~1";
        const [statRes, diffRes, statusRes] = await Promise.all([
          runGit(room.worktreePath, ["diff", "--stat", baseRef]).catch(() => ({ exitCode: 1, stdout: "", stderr: "" })),
          runGit(room.worktreePath, ["diff", "--no-color", baseRef]).catch(() => ({ exitCode: 1, stdout: "", stderr: "" })),
          runGit(room.worktreePath, ["status", "--short"]).catch(() => ({ exitCode: 1, stdout: "", stderr: "" })),
        ]);
        if (statRes.exitCode !== 0 && diffRes.exitCode !== 0) {
          return {
            artifact,
            content: `隔离分支 \`${room.worktreeBranch ?? artifact.title}\` 已归档或清理，暂无法读取工作区 Diff。`,
          };
        }
        const statText = statRes.stdout.trim();
        const statusText = statusRes.stdout.trim();
        const rawDiff = diffRes.stdout.trim();
        const MAX_DIFF_CHARS = 48_000;
        const clippedDiff = rawDiff.length > MAX_DIFF_CHARS
          ? `${rawDiff.slice(0, MAX_DIFF_CHARS)}\n\n... (diff truncated at ${MAX_DIFF_CHARS} chars)`
          : rawDiff;
        const sections = [
          `### ${room.worktreeBranch ?? artifact.title}`,
          statText ? `\`\`\`text\n${statText}\n\`\`\`` : "",
          statusText ? `**Working tree**\n\`\`\`text\n${statusText}\n\`\`\`` : "",
          clippedDiff ? `\`\`\`diff\n${clippedDiff}\n\`\`\`` : "_No diff against base commit._",
        ].filter(Boolean);
        return { artifact, content: sections.join("\n\n").slice(0, 64_000) };
      }
      if (artifact.kind !== "doc" && artifact.kind !== "skill") return undefined;
      try {
        const content = await readFile(artifact.path, "utf8");
        return { artifact, content: content.slice(0, 64_000) };
      } catch {
        return undefined;
      }
    },

    managePr(prNumber, action, reason) {
      if (closed) return Promise.resolve({ ok: false, message: "TEAMS_CLOSED" });
      const candidate = store.findChannelByPr(prNumber);
      if (!candidate) return Promise.resolve({ ok: false, message: `未找到关联 PR #${prNumber} 的频道。` });
      if (action === "status") return syncChannelGh(candidate.id).then(room => ({ ok: true, room,
        message: `PR #${prNumber} 当前状态：${room?.ghPrState ?? "unknown"}。` }));
      return runSettlement(candidate.id, action === "merge" ? "merged" : "closed", async () => {
        const room = store.findChannelByPr(prNumber);
        if (!room || !room.workspaceRoot || !room.ghPrNumber) {
          return { ok: false, message: `未找到关联 PR #${prNumber} 的活跃频道。` };
        }
        if (action === "close" && store.listClosureJournals().some(entry => entry.roomId === room.id && entry.action === "closed")) {
          const settled = await settleChannelPr(room, "closed", reason);
          return { ok: true, room: settled, message: "已继续关闭频道，请查看结项消息中的清理结果。" };
        }
        if (room.status === "merged" || room.status === "closed") {
          return { ok: room.status === (action === "merge" ? "merged" : "closed"), room, message: `频道已归档（${room.status}）。` };
        }
        if (action === "merge") {
          const res = await gh.mergePr(room.workspaceRoot, room.ghPrNumber);
          if (!res.ok) return { ok: false, room, message: `合并 PR #${room.ghPrNumber} 失败：${res.detail}` };
          const settled = await settleChannelPr(room, "merged", reason);
          return { ok: true, room: settled, message: `已通过 gh 合并 PR #${room.ghPrNumber} 并归档频道，请查看结项消息中的清理结果。` };
        }
        const res = await gh.closePr(room.workspaceRoot, room.ghPrNumber, reason);
        if (!res.ok) return { ok: false, room, message: `关闭 PR #${room.ghPrNumber} 失败：${res.detail}` };
        const settled = await settleChannelPr(room, "closed", reason);
        return { ok: true, room: settled, message: `已通过 gh 关闭 PR #${room.ghPrNumber}，频道已归档。` };
      });
    },

    getAutonomyConfig: () => autonomy.getConfig(),
    updateAutonomyConfig: patch => autonomy.updateConfig(patch),
    runAutonomyPatrol: opts => autonomy.runPatrol(opts),

    hasActiveWork() {
      return recovering || settlements.size > 0 || activeRuntimes.size > 0 || inFlight.size > 0;
    },

    close() {
      if (closePromise) return closePromise;
      closed = true;
      closePromise = (async () => {
        clearTimeout(startupPatrolTimer);
        clearInterval(prTimer);
        clearInterval(idleTimer);
        clearInterval(patrolTimer);
        for (const controller of channelAborts.values()) {
          if (!controller.signal.aborted) controller.abort();
        }
        channelAborts.clear();
        for (const entry of activeRuntimes.values()) {
          entry.runtime?.cancel();
        }
        await recovery;
        while (inFlight.size > 0 || settlements.size > 0) {
          await Promise.allSettled([...inFlight, ...[...settlements.values()].map(entry => entry.promise)]);
        }
        store.close();
      })();
      return closePromise;
    },
  };
}
