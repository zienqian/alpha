import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { createAgent, type Tool } from "@alpha/adk/core";
import type { CodingAction, CodingDecision, CommandInterceptor } from "@alpha/coding-agent";
import { createProvider, type CreateProviderOptions, type Credential, type LanguageModel } from "@alpha/provider";
import { getProviderApiKey } from "../auth-store";
import type { ChatRuntime, ProviderAdapterKind } from "../chat/contracts";
import type { AppConfig } from "../config";
import { defaultWorkspacePath, globalConfigDirectory, readGlobalDefaults } from "../global-config";
import type { MemoryService } from "../memory/service";
import { isRedLineCommand } from "../personal/orchestrator";
import { executeHrCli } from "../hr-cli";
import { parsePlanCliCommand } from "../plan-cli";
import { createTeamEmployeeCommandInterceptor, parseTeamCliCommand } from "../team-cli";
import { createVirtualCliTools } from "../virtual-cli-agent";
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
import { USAGE_SCOPE_TEAM, type UsageRecorder } from "../usage/contracts";
import type { createRegistry } from "../server/storage";
import { createAutonomyEngine, type AutonomyPatrolResult } from "./autonomy";
import type {
  TeamActiveActivity,
  TeamActorPhase,
  TeamActorToolStep,
  TeamApprovalActionKind,
  TeamApprovalRequest,
  TeamAutonomyConfig,
  TeamBlackboardTask,
  TeamChannelBlackboard,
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
  TeamRoomActivityDelta,
  TeamRoomOrigin,
  TeamRoomRecord,
  TeamRoomView,
  TeamRoutineRecord,
  TeamSideChatPreview,
  TeamSidebarGroup,
  TeamsStateView,
  TeamToolPolicy,
} from "./contracts";
import { createGhBridge, type GhBridge } from "./gh-bridge";
import { createHrService, type HrService } from "./hr";
import { recoverTeamMerges } from "./merge-recovery";
import { recoverTeamWorklogs } from "./worklog-recovery";
import { createTeamCultureRecovery } from "./culture-recovery";
import { channelRecovery, listRecoveryChannels } from "./recovery-view";
import { cleanupChannelWorktree, recoverTeamClosures } from "./closure-recovery";
import { createTeamsStore, type TeamsStore } from "./store";
import { classifyPrReviewComment, distillSkillFromRecovery } from "./taste";
import { createEmployeeSessionPool } from "./session-pool";
import { createNativeTeamTools, mergeBlackboardPatch, NATIVE_TEAM_TOOL_NAMES, type TeamHandoffRequest } from "./native-tools";
import { formatBlackboardSnapshot, planChannelTopology, resolveModelForTier, routeChannelMessage, selectDeltaTranscript } from "./router";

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
const DOC_INTENT_RX = /演进方案|技术方案|架构方案|设计文档|调研报告|方案评审|路线图|可行性分析|方案规划|头脑风暴|代码审[查看]|安全审计|分析一下|评估一下|讨论一下|写文案|写公告|总结一下|\brfc\b|\bproposal\b|\broadmap\b|design\s+doc|\breview\b|\baudit\b|\bbrainstorm\b/i;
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

export function createTeamPolicyGuard(policy: TeamToolPolicy): (action: CodingAction) => CodingDecision | undefined {
  return (action: CodingAction) => {
    if (NATIVE_TEAM_TOOL_NAMES.has(action.call.name)) {
      return "allow";
    }
    if (action.kind === "command" && action.preview.type === "command") {
      const cmd = action.preview.command;
      if (parseTeamCliCommand(cmd) || parsePlanCliCommand(cmd)) {
        return "allow";
      }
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
  getRoomActivitySnapshot(roomId: string): TeamRoomActivityDelta;
  subscribeRoomEvents(roomId: string, listener: (kind: "snapshot" | "activity") => void): () => void;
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
    readonly blackboard?: TeamChannelBlackboard;
    readonly pendingApprovals?: readonly TeamApprovalRequest[];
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
  resolveApproval(roomId: string, approvalId: string, decision: "approve" | "deny", note?: string): {
    readonly ok: boolean;
    readonly message: string;
    readonly room?: TeamRoomView;
  };
  updateBlackboard(roomId: string, patch: {
    readonly summary?: string;
    readonly upsertTasks?: readonly TeamBlackboardTask[];
    readonly addDecisions?: readonly string[];
    readonly addKeyFiles?: readonly string[];
  }): TeamChannelBlackboard | undefined;
  addChannelMember(roomId: string, employeeId: string): {
    readonly ok: boolean;
    readonly message: string;
    readonly room?: TeamRoomView;
  };
  removeChannelMember(roomId: string, employeeId: string): {
    readonly ok: boolean;
    readonly message: string;
    readonly room?: TeamRoomView;
  };
  listRoutines(): readonly TeamRoutineRecord[];
  createRoutine(input: {
    readonly name: string;
    readonly goal: string;
    readonly projectId?: string;
    readonly mode?: TeamChannelMode;
    readonly memberIds?: readonly string[];
    readonly schedule?: string;
    readonly enabled?: boolean;
    readonly sourceRoomId?: string;
  }): TeamRoutineRecord;
  updateRoutine(id: string, patch: Partial<Pick<TeamRoutineRecord, "name" | "goal" | "schedule" | "enabled" | "mode" | "memberIds">>): TeamRoutineRecord | undefined;
  deleteRoutine(id: string): boolean;
  runRoutine(id: string): Promise<{ readonly ok: boolean; readonly message: string; readonly room?: TeamRoomRecord }>;
  hasActiveWork(): boolean;
  close(): Promise<void>;
}

export interface TeamsChangeScope {
  readonly roomId?: string;
  readonly stateChanged?: boolean;
  readonly activityOnly?: boolean;
}

export function createTeamsService(options: {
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
  readonly prPollIntervalMs?: number;
  readonly patrolIntervalMs?: number;
  readonly onChannelNotice?: (notice: TeamChannelNotice) => void;
  readonly onChanged?: (scope?: TeamsChangeScope) => void;
}): TeamsService {
  const configDir = options.configDirectory ?? globalConfigDirectory();
  const worktreeBaseDir = join(options.directory, "team-worktrees");
  const store = createTeamsStore({ databasePath: options.databasePath, configDirectory: configDir });
  const gh = options.ghBridge ?? createGhBridge();
  const sessionPool = createEmployeeSessionPool();

  let sequence = 0;
  let ghAvailableCached = false;
  let closed = false;

  interface ActiveActorRun {
    readonly runId: string;
    readonly roomId: string;
    readonly employeeId: string;
    readonly runtime?: ChatRuntime;
    stage?: TeamChannelStage;
    phase: TeamActorPhase;
    streamText: string;
    thinkingText: string;
    thinkingBytes?: number;
    toolName?: string;
    toolDetail?: string;
    toolCount: number;
    recentTools: TeamActorToolStep[];
    retryInfo?: { attempt: number; maxAttempts: number; errorCode: string };
    lastSteerNote?: string;
    startedAt: number;
  }

  interface PendingApprovalEntry {
    request: TeamApprovalRequest;
    resolve: (result: { approved: boolean; note?: string }) => void;
  }

  interface TurnHookBag {
    onSideChatCreated?: (id: string) => void;
    onChannelProposed?: (info: { id: string; title: string; mode: TeamChannelMode }) => void;
    onHandoff?: (req: TeamHandoffRequest) => void;
    onPhaseChange?: (phase: TeamActorPhase) => void;
  }

  const slotTurnHooks = new Map<string, TurnHookBag>();
  const activeRuns = new Map<string, Map<string, ActiveActorRun>>();
  const pendingApprovals = new Map<string, PendingApprovalEntry>();
  const roomEventListeners = new Map<string, Set<(kind: "snapshot" | "activity") => void>>();
  const streamThrottleTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const channelAborts = new Map<string, AbortController>();
  const inFlight = new Set<Promise<void>>();
  const roomWork = new Map<string, Set<Promise<void>>>();
  type Settlement = Awaited<ReturnType<TeamsService["settleChannel"]>>;
  const settlements = new Map<string, { action: string; promise: Promise<Settlement> }>();
  let recovering = true;
  let closePromise: Promise<void> | undefined;

  function getRoomActiveRuns(roomId: string): ActiveActorRun[] {
    const bucket = activeRuns.get(roomId);
    return bucket ? [...bucket.values()] : [];
  }

  function hasActiveRuns(roomId: string): boolean {
    const bucket = activeRuns.get(roomId);
    return Boolean(bucket && bucket.size > 0);
  }

  function getPrimaryActiveRun(roomId: string): ActiveActorRun | undefined {
    const bucket = activeRuns.get(roomId);
    if (!bucket || bucket.size === 0) return undefined;
    return bucket.values().next().value;
  }

  function registerActiveRun(entry: ActiveActorRun): void {
    let bucket = activeRuns.get(entry.roomId);
    if (!bucket) {
      bucket = new Map();
      activeRuns.set(entry.roomId, bucket);
    }
    bucket.set(entry.runId, entry);
  }

  function unregisterActiveRun(roomId: string, runId: string): void {
    const bucket = activeRuns.get(roomId);
    if (!bucket) return;
    bucket.delete(runId);
    if (bucket.size === 0) activeRuns.delete(roomId);
  }

  function listRoomPendingApprovals(roomId: string): TeamApprovalRequest[] {
    const out: TeamApprovalRequest[] = [];
    for (const entry of pendingApprovals.values()) {
      if (entry.request.roomId === roomId && entry.request.status === "pending") {
        out.push(entry.request);
      }
    }
    return out;
  }

  function trackRoomWork(roomId: string, task: Promise<void>) {
    const jobs = roomWork.get(roomId) ?? new Set<Promise<void>>();
    jobs.add(task);
    roomWork.set(roomId, jobs);
    inFlight.add(task);
    void task.finally(() => {
      jobs.delete(task);
      if (jobs.size === 0) roomWork.delete(roomId);
      notify(roomId);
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
    const busy = roomWork.has(roomId) || hasActiveRuns(roomId) || channelAborts.has(roomId);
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
      notify(roomId);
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
    const bucket = activeRuns.get(roomId);
    if (bucket) {
      activeRuns.delete(roomId);
      for (const live of bucket.values()) {
        live.runtime?.cancel();
      }
    }
    for (const [id, entry] of pendingApprovals.entries()) {
      if (entry.request.roomId === roomId) {
        pendingApprovals.delete(id);
        entry.resolve({ approved: false, note: "CHANNEL_ABORTED" });
      }
    }
    void sessionPool.evictRoom(roomId).catch(() => undefined);
  }

  function isRoomTerminated(roomId: string, signal?: AbortSignal): boolean {
    if (closed || signal?.aborted) return true;
    const latest = store.getRoom(roomId);
    return !latest || latest.status === "closed" || latest.status === "merged";
  }

  const emitRoomEvent = (roomId: string | undefined, kind: "snapshot" | "activity") => {
    if (roomId) {
      for (const listener of roomEventListeners.get(roomId) ?? []) listener(kind);
      return;
    }
    for (const listeners of roomEventListeners.values()) {
      for (const listener of listeners) listener(kind);
    }
  };

  const notify = (roomId?: string) => {
    sequence++;
    emitRoomEvent(roomId, "snapshot");
    options.onChanged?.(roomId ? { roomId, stateChanged: true } : { stateChanged: true });
  };

  const notifyRoom = (roomId: string) => {
    sequence++;
    emitRoomEvent(roomId, "snapshot");
    options.onChanged?.({ roomId, stateChanged: false });
  };

  const notifyActivity = (roomId: string) => {
    sequence++;
    emitRoomEvent(roomId, "activity");
    options.onChanged?.({ roomId, stateChanged: false, activityOnly: true });
  };

  const scheduleStreamNotify = (roomId: string) => {
    if (closed || streamThrottleTimers.has(roomId)) return;
    const timer = setTimeout(() => {
      streamThrottleTimers.delete(roomId);
      if (!closed) notifyActivity(roomId);
    }, 55);
    timer.unref?.();
    streamThrottleTimers.set(roomId, timer);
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
    const allEntries = [...options.registry.configs.entries()];
    const firstConfigured = allEntries.find(([, cfg]) => Boolean(cfg.modelId.trim()));
    const firstEntry = firstConfigured ?? allEntries[0];
    const fallback = matched ?? firstEntry?.[1];
    if (fallback) {
      const defaults = await readGlobalDefaults(configDir).catch(() => ({} as Awaited<ReturnType<typeof readGlobalDefaults>>));
      const useRegisteredWorkspace = Boolean(matched) || Boolean(opts?.preferRegisteredProject && firstEntry);
      const effectiveProjectId = matched ? projectId : opts?.preferRegisteredProject ? firstEntry?.[0] : undefined;
      const modelSource = fallback.modelId.trim() ? fallback : firstConfigured?.[1];
      const modelId = defaults.modelId?.trim() || process.env.ADK_MODEL?.trim() || modelSource?.modelId.trim() || "";
      if (!modelId) {
        throw Object.assign(new Error("MODEL_REQUIRED"), { status: 409, code: "MODEL_REQUIRED" });
      }
      const base: AppConfig = useRegisteredWorkspace
        ? {
          ...(modelSource ?? fallback),
          workspaceRoot: fallback.workspaceRoot,
          projectName: fallback.projectName,
          modelId,
          providerId: defaults.defaultProviderId ?? modelSource?.providerId,
        }
        : {
          ...(modelSource ?? fallback),
          workspaceRoot: defaultWorkspacePath(configDir, defaults),
          modelId,
          providerId: defaults.defaultProviderId ?? modelSource?.providerId,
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
          ? `你正在需求频道「# ${room.title}」中担任独立验收。请用简短自然的中文人话汇报真实核验结果，绝不客套废话；如果发现真实 Bug 或证据不足必须打回修复，请在回复最开头加上 [REJECT]。协作时可直接调用原生工具：team_blackboard_update（更新共享黑板）、team_ask_colleague（向同事核实）、team_handoff（正式交棒给同事）、team_invite_colleague（拉专家进群）、team_publish_artifact（发布产物文档）、team_request_approval（高风险动作请示老板）。`
          : `你正在需求频道「# ${room.title}」中协作。请用简短自然的中文人话汇报你的具体结论、代码证据或产出，绝不客套废话（不要在回复开头写 [REJECT]，该标记仅保留给 QA 验收）。协作时可直接调用原生工具：team_blackboard_update（维护共享黑板任务与共识）、team_ask_colleague（向同事核实细节）、team_handoff（把下一棒交接给 1 位或多位同事并行推进）、team_invite_colleague（拉专家进群）、team_publish_artifact（发布方案/报告到产物栏）、team_request_approval（高风险动作弹出审批卡请示老板）。`
        : room.kind === "side_chat"
          ? `你正在与同事私下小窗快速对齐 1 处具体技术/产品细节。如有需要可直接只读查代码核实路径，再用 1~3 句极简中文直接给确定结论。`
        : emp.isHr
          ? `你正在与老板进行 1v1 私聊。回复简短、自然、专业；涉及招人、返聘、装备/共享/沉淀技能、归档员工、更新品味宪章或配置/触发自驱巡检时，使用 readSkill("hr") 查阅命令手册并通过 run_cli 执行 \`alphacode hr ...\`。`
          : `你正在与老板进行 1v1 私聊。你可以直接读取已注册项目代码来分析问题；一旦老板让你牵头立项、自主规划或拉同事一起干活，不要只口头答应——请直接调用 team_propose_channel 工具（或通过 run_command 执行 \`alphacode team propose --title "<标题>" --goal "<目标>"\`）真正创建频道并拉上相关同事立刻开干！`,
    ].join("\n");
  }

  async function askQuickText(prompt: string, projectId?: string): Promise<string | undefined> {
    try {
      const { config: baseConfig, credential } = await resolveBaseConfig(projectId, { preferRegisteredProject: true });
      const defaults = await readGlobalDefaults(configDir).catch(() => undefined);
      const { config } = resolveModelForTier(baseConfig, "fast", defaults);
      const model = await resolveLanguageModel(config, credential);
      const agent = await createAgent({
        model,
        instructions: "你是精炼准确的内部辅助模型。严格按要求格式回答，不要额外寒暄。",
        tools: [],
        ...(options.usage ? {
          plugins: [options.usage.createPlugin({
            source: "team",
            projectId: projectId ?? USAGE_SCOPE_TEAM,
            getProviderId: () => config.providerId,
            getModelId: () => config.modelId,
          })],
        } : {}),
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
      ...(options.usage ? {
        plugins: [options.usage.createPlugin({
          source: "team",
          projectId: room.projectId ?? USAGE_SCOPE_TEAM,
          sessionId: room.id,
          getProviderId: () => config.providerId,
          getModelId: () => config.modelId,
        })],
      } : {}),
      limits: { maxModelCalls: 6, maxToolCalls: 10 },
    });
    let text = "";
    const executedTools: string[] = [];
    const trackRoom = room.kind === "dm";
    const runId = randomUUID();
    const activeEntry: ActiveActorRun = {
      runId,
      roomId: room.id,
      employeeId: emp.id,
      stage: "reply",
      phase: "thinking",
      streamText: "",
      thinkingText: "",
      toolCount: 0,
      recentTools: [],
      startedAt: Date.now(),
    };
    if (trackRoom) {
      registerActiveRun(activeEntry);
      notify(room.id);
    }
    const unsub = agent.subscribe(event => {
      if (event.type === "model.delta") {
        text += event.text;
        if (trackRoom) {
          activeEntry.phase = "streaming";
          activeEntry.streamText = text;
          scheduleStreamNotify(room.id);
        }
      }
      if (event.type === "tool.start") {
        executedTools.push(event.name);
        if (trackRoom) {
          activeEntry.phase = "tool";
          activeEntry.toolName = event.name;
          activeEntry.toolCount += 1;
          activeEntry.recentTools = [
            ...activeEntry.recentTools.slice(-11),
            { id: `${runId}-${activeEntry.toolCount}`, name: event.name, status: "running", startedAt: new Date().toISOString() },
          ];
          notifyRoom(room.id);
        }
      }
      if (event.type === "tool.end" && trackRoom) {
        if (activeEntry.toolName) activeEntry.toolName = undefined;
        const lastIdx = activeEntry.recentTools.length - 1;
        const prevStep = lastIdx >= 0 ? activeEntry.recentTools[lastIdx] : undefined;
        if (prevStep?.status === "running") {
          const finishedAt = new Date().toISOString();
          activeEntry.recentTools = [
            ...activeEntry.recentTools.slice(0, lastIdx),
            { ...prevStep, status: "succeeded", finishedAt, durationMs: Math.max(0, Date.now() - Date.parse(prevStep.startedAt)) },
          ];
        }
        activeEntry.phase = text ? "streaming" : "thinking";
        notifyRoom(room.id);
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
        unregisterActiveRun(room.id, runId);
        notify(room.id);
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
        trackRoomActive: true,
        trackRoomId: parentRoom.id,
        stage: "discuss",
        persistSession: false,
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

  function createEmployeeCollabInterceptor(
    room: TeamRoomRecord,
    caller: TeamEmployeeRecord,
    callbacks: {
      readonly onSideChatCreated: (id: string) => void;
      readonly onChannelProposed: (created: { id: string; title: string; mode: TeamChannelMode }) => void;
    },
  ): CommandInterceptor {
    let sideChatUsed = 0;
    let proposedUsed = 0;

    return createTeamEmployeeCommandInterceptor({
      roomKind: room.kind === "dm" ? "dm" : "channel",
      canPropose: room.kind === "dm" && !caller.isHr,
      askColleague: async (rawTargetId, rawQuestion) => {
        if (sideChatUsed >= 2) return "已达到本轮私下小窗次数上限，请直接基于现有信息决策推进。";
        const targetId = asString(rawTargetId, 64);
        const question = asString(rawQuestion, 1000);
        if (!targetId || !question) return "参数不完整。";
        const target = store.getEmployee(targetId);
        if (!target || target.id === caller.id) return `未找到同事 ${targetId}。`;
        sideChatUsed++;
        const { sideRoomId, answer } = await runSideChat(room, caller, target, question);
        callbacks.onSideChatCreated(sideRoomId);
        return `${target.name}（${target.role}）私下回复：${answer}`;
      },
      inviteColleague: rawTargetId => {
        const targetId = asString(rawTargetId, 64);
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
      proposeChannel: async input => {
        if (proposedUsed >= 1) return "本轮已拉起 1 个频道，请先聚焦推进当前频道。";
        const title = asString(input.title, 120);
        const goal = asString(input.goal, 4000);
        if (!title || !goal) return "缺少 title 或 goal。";
        const requestedProject = asString(input.projectId, 160);
        const defaultProjectId = listRegisteredProjects()[0]?.projectId;
        const rawMembers = Array.isArray(input.memberIds)
          ? input.memberIds.filter((id): id is string => typeof id === "string" && Boolean(store.getEmployee(id)))
          : [];
        const baseDefault = ["pm", "coder", "qa"].filter(id => Boolean(store.getEmployee(id)));
        const memberSet = new Set<string>([...baseDefault, caller.id, ...rawMembers]);
        const mode: TeamChannelMode = input.mode === "race" ? "race" : "standard";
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
    });
  }

  function updateRoomBlackboard(
    roomId: string,
    patch: {
      readonly summary?: string;
      readonly upsertTasks?: readonly TeamBlackboardTask[];
      readonly addDecisions?: readonly string[];
      readonly addKeyFiles?: readonly string[];
    },
  ): TeamChannelBlackboard | undefined {
    const latest = store.getRoom(roomId);
    if (!latest) return undefined;
    const next = mergeBlackboardPatch(latest.blackboard, patch);
    store.updateRoom(roomId, { blackboard: next });
    notifyRoom(roomId);
    return next;
  }

  function requestChannelApproval(
    roomId: string,
    emp: TeamEmployeeRecord,
    input: {
      readonly actionKind: TeamApprovalActionKind;
      readonly title: string;
      readonly detail: string;
      readonly command?: string;
    },
    signal: AbortSignal,
    onPhaseChange?: (phase: TeamActorPhase) => void,
  ): Promise<{ readonly approved: boolean; readonly note?: string }> {
    if (closed || signal.aborted) {
      return Promise.resolve({ approved: false, note: "ABORTED" });
    }
    const id = `appr-${randomUUID().slice(0, 8)}`;
    const request: TeamApprovalRequest = {
      id,
      roomId,
      employeeId: emp.id,
      employeeName: emp.name,
      actionKind: input.actionKind,
      title: input.title,
      detail: input.detail,
      ...(input.command ? { command: input.command } : {}),
      status: "pending",
      createdAt: new Date().toISOString(),
    };
    onPhaseChange?.("waiting_approval");
    return new Promise(resolve => {
      const onAbort = () => {
        if (pendingApprovals.delete(id)) {
          onPhaseChange?.("thinking");
          notify(roomId);
          resolve({ approved: false, note: "ABORTED" });
        }
      };
      signal.addEventListener("abort", onAbort, { once: true });
      pendingApprovals.set(id, {
        request,
        resolve: result => {
          signal.removeEventListener("abort", onAbort);
          onPhaseChange?.("thinking");
          notify(roomId);
          resolve(result);
        },
      });
      notify(roomId);
    });
  }

  async function runEmployeeTurn(
    room: TeamRoomRecord,
    emp: TeamEmployeeRecord,
    prompt: string,
    opts?: {
      readonly cwd?: string;
      readonly trackRoomActive?: boolean;
      readonly trackRoomId?: string;
      readonly stage?: TeamChannelStage;
      readonly signal?: AbortSignal;
      readonly policyOverride?: TeamToolPolicy;
      readonly inactivityTimeoutMs?: number;
      readonly maxWallMs?: number;
      readonly maxRetries?: number;
      readonly persistSession?: boolean;
    },
  ): Promise<{
    ok: boolean;
    aborted?: boolean;
    error?: string;
    text: string;
    traceSummary?: string;
    traceSteps?: readonly TeamActorToolStep[];
    toolCount?: number;
    sideChatRoomId?: string;
    launchedChannel?: { id: string; title: string; mode: TeamChannelMode };
    handoffs?: readonly TeamHandoffRequest[];
    sessionReused?: boolean;
  }> {
    const signal = opts?.signal;
    if (closed || signal?.aborted) {
      return { ok: false, aborted: true, text: "" };
    }

    const { config: baseConfig, credential } = await resolveBaseConfig(room.projectId, {
      preferRegisteredProject: room.kind === "dm",
    });
    const defaults = await readGlobalDefaults(configDir).catch(() => undefined);
    const { config, modelKey: baseModelKey } = resolveModelForTier(baseConfig, emp.modelTier, defaults);
    const skillsSignature = [...emp.mountedSkills].sort().join(",");
    const modelKey = skillsSignature ? `${baseModelKey}#skills:${skillsSignature}` : baseModelKey;
    const executionCwd = opts?.cwd ?? room.worktreePath ?? room.workspaceRoot ?? config.workspaceRoot;
    await mkdir(executionCwd, { recursive: true });

    const maxRetries = opts?.maxRetries ?? 1;
    const inactivityMs = opts?.inactivityTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS;
    const maxWallMs = opts?.maxWallMs ?? DEFAULT_MAX_TURN_WALL_MS;
    const effectivePolicy = opts?.policyOverride ?? emp.toolPolicy;
    const shouldPersistSession = opts?.persistSession ?? (room.kind !== "side_chat" && !room.id.startsWith("scout:"));
    const trackedRoomId = opts?.trackRoomId ?? room.id;

    let lastError: string | undefined;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (closed || signal?.aborted) {
        return { ok: false, aborted: true, text: "" };
      }

      let capturedSideChatId: string | undefined;
      let capturedLaunchedChannel: { id: string; title: string; mode: TeamChannelMode } | undefined;
      let nativeSideChatUsed = 0;
      const capturedHandoffs: TeamHandoffRequest[] = [];
      const liveEntryBox: { current?: ActiveActorRun } = {};
      const employeeSkillRoot = {
        path: store.employeeSkillsDir(emp.id),
        source: "user" as const,
        trusted: true,
      };

      const projectScopeId = room.projectId ?? "general";
      const hookSlotKey = `${room.id}::${emp.id}::${executionCwd}::${effectivePolicy}::${modelKey}`;
      const turnHooks: TurnHookBag = {
        onSideChatCreated: id => { capturedSideChatId = id; },
        onChannelProposed: info => { capturedLaunchedChannel = info; },
        onHandoff: req => { capturedHandoffs.push(req); },
        onPhaseChange: nextPhase => {
          if (liveEntryBox.current) {
            liveEntryBox.current.phase = nextPhase;
            notify(trackedRoomId);
          }
        },
      };
      const readHooks = (): TurnHookBag => slotTurnHooks.get(hookSlotKey) ?? turnHooks;

      const collabInterceptor = room.kind === "side_chat"
        ? undefined
        : createEmployeeCollabInterceptor(room, emp, {
            onSideChatCreated: id => { readHooks().onSideChatCreated?.(id); },
            onChannelProposed: info => { readHooks().onChannelProposed?.(info); },
          });

      const nativeTools = room.kind === "side_chat"
        ? []
        : createNativeTeamTools({
            roomKind: room.kind === "dm" ? "dm" : "channel",
            canPropose: room.kind === "dm" && !emp.isHr,
            getBlackboard: () => store.getRoom(room.id)?.blackboard,
            updateBlackboard: patch => updateRoomBlackboard(room.id, patch) ?? mergeBlackboardPatch(undefined, patch),
            handoff: req => {
              const valid = req.targetEmployeeIds
                .map(id => store.getEmployee(id))
                .filter((e): e is TeamEmployeeRecord => Boolean(e && !e.isHr && e.id !== emp.id));
              if (valid.length === 0) return "未找到有效的接棒同事，请检查 employeeId。";
              const latest = store.getRoom(room.id);
              if (latest) {
                const nextIds = new Set(latest.memberIds);
                for (const target of valid) nextIds.add(target.id);
                if (nextIds.size !== latest.memberIds.length) {
                  store.updateRoom(room.id, { memberIds: [...nextIds] });
                }
              }
              readHooks().onHandoff?.({
                targetEmployeeIds: valid.map(v => v.id),
                brief: req.brief,
                parallel: req.parallel,
              });
              return `已登记交棒给 ${valid.map(v => `${v.name}(${v.id})`).join("、")}（${req.parallel && valid.length > 1 ? "并行" : "顺序"}），将在本轮结束后自动触发。`;
            },
            askColleague: async (targetId, question) => {
              if (nativeSideChatUsed >= 2) return "已达到本轮私下小窗次数上限，请直接基于现有信息决策推进。";
              const target = store.getEmployee(targetId);
              if (!target || target.id === emp.id) return `未找到同事 ${targetId}。`;
              nativeSideChatUsed++;
              const { sideRoomId, answer } = await runSideChat(room, emp, target, question);
              readHooks().onSideChatCreated?.(sideRoomId);
              return `${target.name}（${target.role}）私下回复：${answer}`;
            },
            inviteColleague: targetId => {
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
                content: `${emp.name} 邀请了 ${target.name}（${target.role}）加入频道。`,
                createdAt: new Date().toISOString(),
              });
              notify(room.id);
              return `已将 ${target.name}（${target.role}）拉入当前频道。`;
            },
            publishArtifact: async input => {
              const safeRoomDir = room.id.replace(/[^a-zA-Z0-9_-]/g, "-");
              const artifactDir = join(options.directory, "team-artifacts", safeRoomDir);
              await mkdir(artifactDir, { recursive: true });
              const safeName = input.title.replace(/[^a-zA-Z0-9._\u4e00-\u9fa5-]/g, "-").slice(0, 80) || "artifact.md";
              const filePath = join(artifactDir, safeName.endsWith(".md") ? safeName : `${safeName}.md`);
              await writeFile(filePath, input.content, "utf8");
              const artifact: TeamRoomArtifact = {
                id: `doc-${randomUUID().slice(0, 6)}`,
                kind: "doc",
                title: input.title,
                meta: input.summary ?? `${emp.name} · 频道产物`,
                path: filePath,
                createdAt: new Date().toISOString(),
              };
              const latest = store.getRoom(room.id) ?? room;
              store.updateRoom(room.id, {
                artifacts: [...latest.artifacts.filter(a => a.title !== input.title), artifact],
              });
              notifyRoom(room.id);
              return `已发布产物「${input.title}」到右侧产物栏。`;
            },
            requestApproval: (input, reqSignal) => requestChannelApproval(room.id, emp, input, reqSignal, nextPhase => {
              readHooks().onPhaseChange?.(nextPhase);
            }),
            proposeChannel: async input => {
              const requestedProject = input.projectId;
              const defaultProjectId = listRegisteredProjects()[0]?.projectId;
              const rawMembers = (input.memberIds ?? []).filter(id => Boolean(store.getEmployee(id)));
              const baseDefault = ["pm", "coder", "qa"].filter(id => Boolean(store.getEmployee(id)));
              const memberSet = new Set<string>([...baseDefault, emp.id, ...rawMembers]);
              const mode: TeamChannelMode = input.mode === "race" ? "race" : "standard";
              const created = await launchChannelInternal({
                title: input.title,
                goal: input.goal,
                projectId: requestedProject ?? defaultProjectId,
                origin: "employee_proposal",
                proposerId: emp.id,
                memberIds: [...memberSet],
                mode,
              });
              readHooks().onChannelProposed?.({ id: created.id, title: created.title, mode });
              return JSON.stringify({
                ok: true,
                roomId: created.id,
                title: created.title,
                mode,
                members: created.memberIds,
              });
            },
          });

      slotTurnHooks.set(hookSlotKey, turnHooks);

      const buildRuntime = (sessionId?: string) => createRuntime(
        {
          ...config,
          workspaceRoot: executionCwd,
          databasePath: `${options.databasePath}.teams-workers.db`,
          configDirectory: configDir,
          permissionMode: "full",
        },
        {
          ...(sessionId ? { draftSessionId: sessionId } : {}),
          approve: async () => true,
          provider: options.providerOverride?.(config, credential) ?? {
            getEnv: name => name === config.apiKeyEnv && credential !== undefined ? credential : process.env[name],
          },
          trace: options.trace,
          usage: options.usage,
          usageSource: "team",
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
            ...(collabInterceptor ? { builtinSkillNames: ["team"], commandInterceptor: collabInterceptor } : {}),
            ...(nativeTools.length > 0 ? { extraTools: nativeTools } : {}),
            extraInstructions: formatEmployeeSystemPrompt(emp, room),
            policyGuard: createTeamPolicyGuard(effectivePolicy),
          },
        },
      );

      let lease: Awaited<ReturnType<typeof sessionPool.acquire>> | undefined;
      let runtime: ChatRuntime;
      let sessionReused = false;
      if (shouldPersistSession) {
        lease = await sessionPool.acquire(
          { roomId: room.id, employeeId: emp.id, cwd: executionCwd, policy: effectivePolicy, modelKey },
          sessionId => buildRuntime(sessionId),
        );
        runtime = lease.runtime;
        sessionReused = lease.reused;
      } else {
        runtime = await buildRuntime();
      }

      const trackActive = opts?.trackRoomActive !== false;
      const attemptStartedAt = Date.now();
      const runId = randomUUID();
      let toolCount = 0;
      const traceSteps: TeamActorToolStep[] = [];
      const activeEntry: ActiveActorRun = {
        runId,
        roomId: trackedRoomId,
        employeeId: emp.id,
        runtime,
        ...(opts?.stage ? { stage: opts.stage } : {}),
        phase: "thinking",
        streamText: "",
        thinkingText: "",
        toolName: undefined,
        toolDetail: undefined,
        toolCount: 0,
        recentTools: [],
        startedAt: attemptStartedAt,
      };
      liveEntryBox.current = activeEntry;
      if (trackActive) {
        registerActiveRun(activeEntry);
      }
      store.updateEmployee(emp.id, { lastActiveAt: new Date().toISOString() });
      notify(trackedRoomId);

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
          activeEntry.phase = "streaming";
          activeEntry.retryInfo = undefined;
          activeEntry.streamText = streamDeltaText;
          if (trackActive) scheduleStreamNotify(trackedRoomId);
        } else if (event.type === "assistant.retry") {
          activeEntry.retryInfo = {
            attempt: event.retry.attempt,
            maxAttempts: event.retry.maxAttempts,
            errorCode: event.retry.errorCode,
          };
          if (trackActive) notifyActivity(trackedRoomId);
        } else if (event.type === "assistant.commit") {
          if (event.text.trim()) committedText = event.text.trim();
          streamDeltaText = "";
          activeEntry.streamText = committedText;
          if (trackActive) notifyActivity(trackedRoomId);
        } else if (event.type === "assistant.activity") {
          if (event.kind === "reasoning") {
            activeEntry.phase = "thinking";
            activeEntry.thinkingBytes = (activeEntry.thinkingBytes ?? 0) + Math.max(0, event.bytes || 0);
            if (trackActive) scheduleStreamNotify(trackedRoomId);
          } else if (event.kind === "tool-input" && event.toolName) {
            activeEntry.phase = "tool";
            activeEntry.toolName = event.toolName;
            if (trackActive) scheduleStreamNotify(trackedRoomId);
          }
        } else if (event.type === "tool.start") {
          toolCount += 1;
          const detail = summarizeToolDetail(event.tool);
          const step: TeamActorToolStep = {
            id: event.tool.id || `${runId}-t${toolCount}`,
            name: event.tool.name,
            ...(detail ? { detail } : {}),
            status: "running",
            startedAt: new Date().toISOString(),
          };
          traceSteps.push(step);
          activeEntry.phase = "tool";
          activeEntry.toolCount = toolCount;
          activeEntry.toolName = event.tool.name;
          activeEntry.toolDetail = detail;
          activeEntry.recentTools = traceSteps.slice(-12);
          if (trackActive) notifyActivity(trackedRoomId);
        } else if (event.type === "tool.end") {
          const finishedAt = new Date().toISOString();
          const idx = traceSteps.findIndex(s => s.id === event.tool.id) >= 0
            ? traceSteps.findIndex(s => s.id === event.tool.id)
            : traceSteps.length - 1;
          const prev = idx >= 0 ? traceSteps[idx] : undefined;
          if (prev) {
            const status = event.tool.status === "failed" || event.tool.status === "denied" ? "failed" : "succeeded";
            traceSteps[idx] = {
              ...prev,
              status,
              finishedAt,
              durationMs: Math.max(0, Date.now() - Date.parse(prev.startedAt)),
            };
            activeEntry.recentTools = traceSteps.slice(-12);
          }
          if (activeEntry.toolName === event.tool.name) {
            activeEntry.toolName = undefined;
            activeEntry.toolDetail = undefined;
          }
          activeEntry.phase = streamDeltaText ? "streaming" : "thinking";
          if (trackActive) notifyActivity(trackedRoomId);
        }
      });

      const latestBeforeSend = store.getLatestMessage(room.id)?.id;
      const blackboardHeader = room.kind === "channel" ? formatBlackboardSnapshot(store.getRoom(room.id)?.blackboard) : "";
      const fullPrompt = blackboardHeader && !prompt.includes("【频道共享黑板】")
        ? `${blackboardHeader}\n\n${prompt}`
        : prompt;

      let sendResult: { status: string; error?: string };
      let healthy = false;
      try {
        sendResult = await runtime.send(fullPrompt);
        healthy = sendResult.status === "completed" && !timedOut && !signal?.aborted && !closed;
      } catch (err) {
        sendResult = { status: "failed", error: err instanceof Error ? err.message : String(err) };
      } finally {
        if (inactivityTimer) clearTimeout(inactivityTimer);
        clearTimeout(wallTimer);
        signal?.removeEventListener("abort", onAbort);
        unsub();
        if (trackActive) {
          unregisterActiveRun(trackedRoomId, runId);
          const pendingThrottle = streamThrottleTimers.get(trackedRoomId);
          if (pendingThrottle && !hasActiveRuns(trackedRoomId)) {
            clearTimeout(pendingThrottle);
            streamThrottleTimers.delete(trackedRoomId);
          }
        }
        if (slotTurnHooks.get(hookSlotKey) === turnHooks) {
          slotTurnHooks.delete(hookSlotKey);
        }
        if (lease) {
          await lease.release({
            healthy,
            ...(healthy && latestBeforeSend ? { lastSeenMessageId: latestBeforeSend } : {}),
          }).catch(() => undefined);
        } else {
          await runtime.close().catch(() => undefined);
        }
        notify(trackedRoomId);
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
          ...(traceSteps.length > 0 ? { traceSteps } : {}),
          toolCount,
          ...(capturedSideChatId ? { sideChatRoomId: capturedSideChatId } : {}),
          ...(capturedLaunchedChannel ? { launchedChannel: capturedLaunchedChannel } : {}),
          ...(capturedHandoffs.length > 0 ? { handoffs: capturedHandoffs } : {}),
          sessionReused,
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
    return createVirtualCliTools({
      allowedSkills: ["hr"],
      handlers: {
        hr: args => executeHrCli(args, {
          workspaceRoot,
          searchSkills: (q, root) => hr.searchSkills(q, root),
          hireOrRecallEmployee: (input, root) => hr.hireOrRecallEmployee(input, root),
          equipSkill: (empId, input) => hr.equipSkill(empId, input),
          shareSkill: (fromId, toId, skillName) => hr.shareSkill(fromId, toId, skillName),
          distillSkill: (empId, input) => hr.distillSkill(empId, input),
          archiveEmployee: query => {
            const target = store.getEmployee(query)
              ?? store.listEmployees().find(e => e.name === query || e.id === query);
            if (!target) return { ok: false, error: `未找到在岗员工 ${query}。` };
            if (target.isHr) return { ok: false, error: "0 号员工 HR 不可归档。" };
            store.updateEmployee(target.id, { status: "dormant" });
            notify();
            return { ok: true, archived: { id: target.id, name: target.name, role: target.role } };
          },
          archiveIdleEmployees: days => hr.archiveIdleEmployees(days),
          updateCulture: note => hr.updateCulture(note),
          updateAutonomy: patch => autonomy.updateConfig(patch),
          runPatrol: input => autonomy.runPatrol({ force: true, ...input }),
        }),
      },
    });
  }

  async function settleChannelPr(
    room: TeamRoomRecord,
    outcome: "merged" | "closed",
    closeReason?: string,
    opts?: { readonly skipWorktreeCleanup?: boolean; readonly cleanupError?: string },
  ): Promise<TeamRoomRecord> {
    // Admission already verified that workers have finished; clear stale cancellation state.
    abortChannel(room.id);

    const closing = outcome === "closed";
    const closure = store.listClosureJournals().find(entry => entry.roomId === room.id);
    if (closing && !closure) store.saveClosureJournal({ roomId: room.id, action: "closed", phase: "prepared" }, closeReason);
    if (!closing) store.prepareCultureOutcome(room, outcome, closeReason);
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
    const next = outcome === "merged"
      ? store.settleMergeJournal(room.id, patch, message)
      : store.settleClosureJournal(room.id, patch, message, !cleanupError);
    // Retrying cleanup may finish a pending file projection, never regenerate it.
    if (closing && room.status === "closed") { cultureRecovery.recover(room.id); notify(); return next; }

    if (outcome === "merged") recoverTeamWorklogs(store, room.id);

    await cultureRecovery.distill(room.id);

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
      const latestForDiff = store.getRoom(room.id) ?? room;
      room = store.updateRoom(room.id, {
        artifacts: [...latestForDiff.artifacts.filter(a => a.kind !== "preview"), diffArtifact],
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
        { cwd: allocA.worktreePath, trackRoomActive: true, stage: "race", persistSession: false, signal },
      ),
      runEmployeeTurn(
        room,
        candidateB,
        `【双路径赛马 · 方案 B（更佳扩展性/交互体验的替代方案）】\n标题：${room.title}\n目标：${room.goal ?? room.title}\nPM 方案：${specText}\n请在当前隔离 Worktree 实现与常规不同的替代方案 B 并跑相关测试，简短总结改动与验证结果。`,
        { cwd: allocB.worktreePath, trackRoomActive: true, stage: "race", persistSession: false, signal },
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

    // Respect room.memberIds strictly so user-configured member rosters are never bypassed.
    const resolveRoomRole = (id: string): TeamEmployeeRecord | undefined => {
      const latest = store.getRoom(room.id) ?? room;
      if (latest.memberIds.length > 0 && !latest.memberIds.includes(id)) return undefined;
      return store.getEmployee(id);
    };
    const pm = resolveRoomRole("pm");
    const coder = resolveRoomRole("coder");
    const qa = resolveRoomRole("qa");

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

      // Adaptive Execution Topology (Anthropic "A harness for every task"):
      // Lightweight single-member or quick Q&A channels skip heavy spec/issue/QA ceremony!
      const initialMembers = getRoomMembers();
      const topologyPlan = planChannelTopology({ room, deliveryKind, members: initialMembers });
      if (topologyPlan.topology === "direct_answer" && initialMembers.length > 0) {
        const directTargets = initialMembers.slice(0, 3);
        const triggerText = opts?.resumeDirective
          ? `${room.goal ?? room.title}\n补充指示：${opts.resumeDirective}`
          : (room.goal ?? room.title);
        await dispatchChannelResponders({
          room,
          targets: directTargets,
          parallel: directTargets.length > 1,
          triggerContent: triggerText,
          stage: "reply",
          senderLabel: "老板",
          signal,
        });
        if (abortIfTerminated()) return;
        room = store.updateRoom(room.id, { status: "waiting_pr", writeLockOwner: undefined }) ?? room;
        notify(room.id);
        options.onChannelNotice?.({
          kind: "completed",
          room,
          message: `「${room.title}」已快速回复完毕，你可以直接在频道继续追问或结项。`,
        });
        return;
      }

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
        const initialTasks: TeamBlackboardTask[] = deliveryKind === "doc"
          ? [
            { id: "survey", title: "现状勘察与议题拆解", ownerId: pm.id, status: "done" },
            { id: "research", title: "多专家并行方案研讨", status: "in_progress" },
            ...(qa ? [{ id: "audit", title: "独立证据审校", ownerId: qa.id, status: "pending" as const }] : []),
          ]
          : [
            { id: "survey", title: "方案与验收清单", ownerId: pm.id, status: "done" },
            ...(coder ? [{ id: "implement", title: "隔离分支代码实现", ownerId: coder.id, status: "in_progress" as const }] : []),
            ...(qa ? [{ id: "qa", title: "独立对抗验收", ownerId: qa.id, status: "pending" as const }] : []),
          ];
        const nextBlackboard = mergeBlackboardPatch(latestBeforeUpdate.blackboard, {
          summary: specText.split(/\r?\n/).find(l => l.trim())?.slice(0, 140),
          upsertTasks: initialTasks,
        });
        room = store.updateRoom(room.id, {
          ...(issueNumber ? { ghIssueNumber: issueNumber, ghIssueUrl: issueUrl } : {}),
          artifacts: [...latestBeforeUpdate.artifacts, specArtifact],
          blackboard: nextBlackboard,
          turnsUsed: latestBeforeUpdate.turnsUsed + 1,
        }) ?? room;

        const firstSpecialist = getRoomMembers().find(e => !e.isCore && e.id !== pm.id);
        const handoffTarget = deliveryKind === "doc"
          ? (firstSpecialist ?? coder)
          : coder;
        const pmMsg = store.appendMessage({
          id: randomUUID(),
          roomId: room.id,
          authorKind: "employee",
          authorId: pm.id,
          content: issueNumber
            ? `已建好 Issue #${issueNumber}，方案如下，交 @${handoffTarget?.name ?? "研发"} 在独立分支推进：\n${specText}`
            : `${specText}${handoffTarget ? `\n交 @${handoffTarget.name} 继续推进。` : ""}`,
          ...(pmRes.sideChatRoomId ? { sideChatRoomId: pmRes.sideChatRoomId } : {}),
          ...(pmRes.traceSummary ? { traceSummary: pmRes.traceSummary } : {}),
          ...(pmRes.traceSteps ? { traceSteps: pmRes.traceSteps } : {}),
          ...(handoffTarget ? { handoffTo: [handoffTarget.id] } : {}),
          createdAt: new Date().toISOString(),
        });
        sessionPool.setCursor(room.id, pm.id, pmMsg.id);
        notify(room.id);
      }

      if (abortIfTerminated()) return;

      // 2) Dual-path race mode (coding channels only).
      if (room.mode === "race" && deliveryKind === "code" && room.workspaceRoot && coder) {
        if (pauseOnTurnBudget()) return;
        await runRaceLifecycle(room, specText, ghReady, ghRepo, signal);
        return;
      }

      // 3) Doc / Architecture / Research Parallel Fan-Out Multi-Agent Loop!
      if (deliveryKind === "doc") {
        const spokenIds = new Set<string>(pm && !opts?.resumeDirective ? [pm.id] : []);
        const contributions: { emp: TeamEmployeeRecord; text: string }[] = [];

        const allMembers = getRoomMembers();
        const specialists = allMembers.filter(e => !e.isCore && e.toolPolicy !== "qa_verify" && !spokenIds.has(e.id));
        const unspokenCoder = coder && allMembers.some(e => e.id === coder.id) && !spokenIds.has(coder.id) ? coder : undefined;
        const unspokenOthers = allMembers.filter(
          e => e.id !== pm?.id && e.id !== qa?.id && !spokenIds.has(e.id) && !specialists.some(s => s.id === e.id) && e.id !== unspokenCoder?.id,
        );
        const fanoutMembers: { emp: TeamEmployeeRecord; directive: string }[] = [
          ...specialists.map(emp => ({
            emp,
            directive: `请结合你的专业方向（${emp.role}）深入查阅项目真实代码，给出具体架构/技术设计、关键路径与落地风险评估。`,
          })),
          ...(unspokenCoder ? [{
            emp: unspokenCoder,
            directive: "请结合项目现有代码结构，核验方案的工程可行性、具体受影响模块路径与最小演进里程碑（只读勘察，不要修改业务代码）。",
          }] : []),
          ...unspokenOthers.map(emp => ({
            emp,
            directive: `请从「${emp.role}」视角补充关键遗漏点与可验证标准。`,
          })),
        ].slice(0, 5);

        if (fanoutMembers.length > 0) {
          if (abortIfTerminated() || pauseOnTurnBudget()) return;
          const recentTranscript = store.listMessages(room.id, 10)
            .map(m => `${m.authorKind === "user" ? "老板" : m.authorKind === "alfi" ? "Alfi" : (store.getEmployee(m.authorId)?.name ?? m.authorId)}：${m.content.slice(0, 600)}`)
            .join("\n\n");

          const results = await Promise.all(fanoutMembers.map(async ({ emp, directive }) => {
            if (abortIfTerminated()) return { emp, ok: false as const, aborted: true as const, text: "" };
            const turnPrompt = [
              `需求标题：${room.title}`,
              `需求目标：${room.goal ?? room.title}`,
              opts?.resumeDirective ? `最新追加指令：${opts.resumeDirective}` : "",
              `已有讨论摘要：\n${recentTranscript}`,
              `你的本轮任务：${directive}`,
              "要求：只读查阅仓库真实文件作为依据，不修改业务代码；输出结构清晰、具体到文件路径与取舍的干货结论；可用 team_blackboard_update 同步关键文件与决策。",
            ].filter(Boolean).join("\n\n");

            const res = await runEmployeeTurn(room, emp, turnPrompt, {
              cwd: room.workspaceRoot,
              policyOverride: "readonly_doc",
              stage: "discuss",
              signal,
            });
            if (res.aborted || abortIfTerminated()) return { emp, ...res };
            if (res.ok) {
              spokenIds.add(emp.id);
              const latestRoom = store.getRoom(room.id) ?? room;
              room = store.updateRoom(room.id, { turnsUsed: latestRoom.turnsUsed + 1 }) ?? room;
              const empMsg = store.appendMessage({
                id: randomUUID(),
                roomId: room.id,
                authorKind: "employee",
                authorId: emp.id,
                content: res.text,
                ...(res.sideChatRoomId ? { sideChatRoomId: res.sideChatRoomId } : {}),
                ...(res.traceSummary ? { traceSummary: res.traceSummary } : {}),
                ...(res.traceSteps ? { traceSteps: res.traceSteps } : {}),
                createdAt: new Date().toISOString(),
              });
              sessionPool.setCursor(room.id, emp.id, empMsg.id);
              notify(room.id);
            }
            return { emp, ...res };
          }));

          if (abortIfTerminated()) return;
          const firstFailure = results.find(r => !r.ok && !r.aborted);
          for (const item of results) {
            if (item.ok) contributions.push({ emp: item.emp, text: item.text });
          }
          if (contributions.length === 0 && firstFailure) {
            failChannel(`${firstFailure.emp.name} 研讨阶段执行失败：${firstFailure.error ?? "未知错误"}`);
            return;
          }
          updateRoomBlackboard(room.id, {
            upsertTasks: [
              { id: "research", title: "多专家并行方案研讨", status: "done" },
              ...(qa ? [{ id: "audit", title: "独立证据审校", ownerId: qa.id, status: "in_progress" as const }] : []),
            ],
          });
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
            ...(qaRes.traceSteps ? { traceSteps: qaRes.traceSteps } : {}),
            createdAt: new Date().toISOString(),
          });
          const latestAfterQa = store.getRoom(room.id) ?? room;
          room = store.updateRoom(room.id, { turnsUsed: latestAfterQa.turnsUsed + 1 }) ?? room;
          updateRoomBlackboard(room.id, {
            upsertTasks: [{ id: "audit", title: "独立证据审校", ownerId: qa.id, status: rejected ? "blocked" : "done" }],
          });
          notify(room.id);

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

      // 4) Standard Code Implementation Loop inside isolated worktree (advisory specialists run in parallel!).
      const membersForCode = getRoomMembers();
      const advisorySpecialists = membersForCode.filter(e => !e.isCore && e.toolPolicy === "readonly_doc");
      const specialistNotes: string[] = [];
      if (advisorySpecialists.length > 0) {
        if (abortIfTerminated() || pauseOnTurnBudget()) return;
        const adviceResults = await Promise.all(advisorySpecialists.map(async specEmp => {
          const adviceRes = await runEmployeeTurn(
            room,
            specEmp,
            `需求标题：${room.title}\n需求目标：${room.goal ?? room.title}\nPM 方案：${specText}\n请先从「${specEmp.role}」角度只读核查相关代码，给研发一条简短关键的实现建议或避坑约束（不超过 200 字）。`,
            { cwd: room.workspaceRoot, policyOverride: "readonly_doc", stage: "discuss", signal },
          );
          if (!adviceRes.aborted && !abortIfTerminated() && adviceRes.ok) {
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
              ...(adviceRes.traceSteps ? { traceSteps: adviceRes.traceSteps } : {}),
              createdAt: new Date().toISOString(),
            });
            notify(room.id);
          }
          return { specEmp, adviceRes };
        }));
        if (abortIfTerminated()) return;
        const failedAdvice = adviceResults.find(r => !r.adviceRes.ok && !r.adviceRes.aborted);
        for (const item of adviceResults) {
          if (item.adviceRes.ok) {
            specialistNotes.push(`${item.specEmp.name}（${item.specEmp.role}）：${item.adviceRes.text}`);
          }
        }
        if (specialistNotes.length === 0 && failedAdvice) {
          failChannel(`${failedAdvice.specEmp.name} 顾问建议阶段执行失败：${failedAdvice.adviceRes.error ?? "未知错误"}`);
          return;
        }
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

        const implMsg = store.appendMessage({
          id: randomUUID(),
          roomId: room.id,
          authorKind: "employee",
          authorId: implementer.id,
          content: hasChanges && qa ? `${coderRes.text}\n@${qa.name} 请独立验收。` : coderRes.text,
          ...(coderRes.sideChatRoomId ? { sideChatRoomId: coderRes.sideChatRoomId } : {}),
          ...(coderRes.traceSummary ? { traceSummary: coderRes.traceSummary } : {}),
          ...(coderRes.traceSteps ? { traceSteps: coderRes.traceSteps } : {}),
          ...(hasChanges && qa ? { handoffTo: [qa.id] } : {}),
          createdAt: new Date().toISOString(),
        });
        sessionPool.setCursor(room.id, implementer.id, implMsg.id);
        if (hasChanges) {
          updateRoomBlackboard(room.id, {
            upsertTasks: [
              { id: "implement", title: "隔离分支代码实现", ownerId: implementer.id, status: "done" },
              ...(qa ? [{ id: "qa", title: "独立对抗验收", ownerId: qa.id, status: "in_progress" as const }] : []),
            ],
          });
        }
        notify(room.id);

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
              ...(qaRes.traceSteps ? { traceSteps: qaRes.traceSteps } : {}),
              ...(rejected ? { handoffTo: [implementer.id] } : {}),
              createdAt: new Date().toISOString(),
            });
            lastQaMsgId = qaMsg.id;
            const latestAfterQa = store.getRoom(room.id) ?? room;
            room = store.updateRoom(room.id, { turnsUsed: latestAfterQa.turnsUsed + 1 }) ?? room;
            updateRoomBlackboard(room.id, {
              upsertTasks: [
                { id: "qa", title: "独立对抗验收", ownerId: qa.id, status: rejected ? "blocked" : "done" },
              ],
            });
            notify(room.id);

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
              ...(fixRes.traceSteps ? { traceSteps: fixRes.traceSteps } : {}),
              handoffTo: [qa.id],
              createdAt: new Date().toISOString(),
            });
            notify(room.id);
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

        // If QA is not a member of this channel, finalize delivery cleanly under implementer.
        await finalizeDelivery({
          room,
          qa: implementer,
          qaApproved: true,
          ghReady,
          ghRepo,
        });
        return;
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
      && !hasActiveRuns(room.id)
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

    if (newComments.length > 0 && !hasActiveRuns(room.id) && !isRoomTerminated(room.id)) {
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

  const cultureRecovery = createTeamCultureRecovery(store, askQuickText);
  const recovery = recoverTeamMerges(store).then(() => {
    recoverTeamClosures(store);
    recoverTeamWorklogs(store);
    cultureRecovery.recover();
  }).finally(() => {
    recovering = false;
    notify();
  });

  // Retry committed file projections even when all PR channels are archived.
  const prPollMs = options.prPollIntervalMs ?? DEFAULT_PR_POLL_MS;
  const prTimer = setInterval(() => {
    if (closed || recovering) return;
    if (store.listPendingCulture().length > 0) {
      cultureRecovery.recover();
      notify();
    }
    if (store.listPendingWorklogs().length > 0) {
      recoverTeamWorklogs(store);
      notify();
    }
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

  // Phase 3: Budget-guarded autonomy & external Bug/CI patrol timer (+ due routines check).
  const isRoutineDue = (routine: TeamRoutineRecord, nowMs: number): boolean => {
    if (!routine.enabled || !routine.schedule || routine.schedule === "manual") return false;
    const lastMs = routine.lastRunAt ? Date.parse(routine.lastRunAt) : 0;
    const elapsedMs = Number.isFinite(lastMs) && lastMs > 0 ? nowMs - lastMs : Number.POSITIVE_INFINITY;
    if (routine.schedule === "hourly") return elapsedMs >= 60 * 60_000;
    if (routine.schedule === "daily") return elapsedMs >= 24 * 60 * 60_000;
    if (routine.schedule === "weekly") return elapsedMs >= 7 * 24 * 60 * 60_000;
    return false;
  };

  const triggerScheduledPatrol = () => {
    if (closed) return;
    if (activeRuns.size > 0) return;
    const nowMs = Date.now();
    for (const routine of store.listRoutines()) {
      if (isRoutineDue(routine, nowMs)) {
        const job = runRoutineInternal(routine.id).then(() => undefined).catch(() => undefined).finally(() => { inFlight.delete(job); });
        inFlight.add(job);
        return;
      }
    }
    if (!autonomy.hasBudget().ok) return;
    const job = autonomy.runPatrol().then(() => undefined).catch(() => undefined).finally(() => { inFlight.delete(job); });
    inFlight.add(job);
  };
  const startupPatrolTimer = setTimeout(triggerScheduledPatrol, DEFAULT_STARTUP_PATROL_DELAY_MS);
  startupPatrolTimer.unref?.();
  const patrolMs = options.patrolIntervalMs ?? DEFAULT_PATROL_POLL_MS;
  const patrolTimer = setInterval(triggerScheduledPatrol, patrolMs);
  patrolTimer.unref?.();

  async function runRoutineInternal(id: string): Promise<{ readonly ok: boolean; readonly message: string; readonly room?: TeamRoomRecord }> {
    const routine = store.getRoutine(id);
    if (!routine) return { ok: false, message: `未找到 Routine ${id}。` };
    const created = await launchChannelInternal({
      title: routine.name,
      goal: routine.goal,
      ...(routine.projectId ? { projectId: routine.projectId } : {}),
      mode: routine.mode,
      origin: "user",
      ...(routine.memberIds.length > 0 ? { memberIds: routine.memberIds } : {}),
    });
    const now = new Date().toISOString();
    store.upsertRoutine({
      ...routine,
      lastRunAt: now,
      lastRoomId: created.id,
      updatedAt: now,
    });
    notify();
    return { ok: true, message: `已按 Routine「${routine.name}」启动频道「${created.title}」。`, room: created };
  }

  function buildStateView(): TeamsStateView {
    const { rooms: allChannels, pending } = listRecoveryChannels(store);
    const activeChannels = allChannels.filter(c => pending.has(c.id) || (c.status !== "merged" && c.status !== "closed"));
    const archivedChannelCount = allChannels.length - activeChannels.length;

    const busyEmpSet = new Set<string>();
    for (const bucket of activeRuns.values()) {
      for (const run of bucket.values()) busyEmpSet.add(run.employeeId);
    }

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
      const liveRuns = getRoomActiveRuns(ch.id);
      const liveNames = [...new Set(liveRuns.map(r => store.getEmployee(r.employeeId)?.name ?? r.employeeId))];
      const pendingApprovalCount = listRoomPendingApprovals(ch.id).length;
      const lastMsg = store.getLatestMessage(ch.id);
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
        ...(liveRuns.length > 0 ? { activeActorCount: liveRuns.length, activeActorNames: liveNames } : {}),
        ...(pendingApprovalCount > 0 ? { pendingApprovalCount } : {}),
        ...(lastMsg ? { lastMessagePreview: lastMsg.content.slice(0, 80) } : {}),
        updatedAt: ch.updatedAt,
      });
    }

    const channelGroups: TeamSidebarGroup[] = [...groupsMap.values()];
    const allEmployees = store.listEmployees({ includeDormant: true });
    const activeEmployees = allEmployees.filter(e => e.status === "active");
    const dormantCount = allEmployees.length - activeEmployees.length;
    const openPrCount = activeChannels.filter(c => c.ghPrState === "open").length;
    const routines = store.listRoutines();

    return {
      instanceId: options.instanceId,
      sequence,
      ghAvailable: ghAvailableCached,
      openPrCount,
      channelGroups,
      archivedChannelCount,
      employees: activeEmployees,
      ...(busyEmpSet.size > 0 ? { busyEmployeeIds: [...busyEmpSet] } : {}),
      dormantCount,
      autonomy: autonomy.getConfig(),
      ...(routines.length > 0 ? { routines } : {}),
    };
  }

  function toActiveActivity(run: ActiveActorRun): TeamActiveActivity {
    const emp = store.getEmployee(run.employeeId);
    return {
      runId: run.runId,
      employeeId: run.employeeId,
      ...(emp ? {
        employeeName: emp.name,
        employeeRole: emp.role,
        employeeInitial: emp.initial,
        employeeTone: emp.avatarTone,
      } : {}),
      ...(run.stage ? { stage: run.stage } : {}),
      phase: run.phase,
      ...(run.streamText ? { streamText: run.streamText } : {}),
      ...(run.thinkingText ? { thinkingText: run.thinkingText } : {}),
      ...(run.thinkingBytes ? { thinkingBytes: run.thinkingBytes } : {}),
      ...(run.toolName ? { toolName: run.toolName } : {}),
      ...(run.toolDetail ? { toolDetail: run.toolDetail } : {}),
      toolCount: run.toolCount,
      ...(run.recentTools.length > 0 ? { recentTools: run.recentTools } : {}),
      ...(run.retryInfo ? { retryInfo: run.retryInfo } : {}),
      ...(run.lastSteerNote ? { lastSteerNote: run.lastSteerNote } : {}),
      startedAt: new Date(run.startedAt).toISOString(),
    };
  }

  function buildRoomActivityDelta(roomId: string): TeamRoomActivityDelta {
    const liveRuns = getRoomActiveRuns(roomId);
    const activeActivities = liveRuns.map(toActiveActivity);
    const primaryActivity = activeActivities[0];
    return {
      kind: "activity",
      roomId,
      instanceId: options.instanceId,
      sequence,
      busy: activeActivities.length > 0 || roomWork.has(roomId) || settlements.has(roomId),
      ...(primaryActivity ? { activeActorId: primaryActivity.employeeId, activeActivity: primaryActivity } : {}),
      ...(activeActivities.length > 0 ? { activeActivities } : {}),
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

    const liveRuns = getRoomActiveRuns(room.id);
    const activeActivities = liveRuns.map(toActiveActivity);
    const primaryActivity = activeActivities[0];
    const roomApprovals = listRoomPendingApprovals(room.id);
    const roomRoutines = room.kind === "channel"
      ? store.listRoutines().filter(r => r.sourceRoomId === room.id || r.lastRoomId === room.id)
      : [];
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
      ...(room.blackboard ? { blackboard: room.blackboard } : {}),
      ...(roomApprovals.length > 0 ? { pendingApprovals: roomApprovals } : {}),
      ...(roomRoutines.length > 0 ? { routines: roomRoutines } : {}),
      busy: activeActivities.length > 0 || roomWork.has(room.id) || settlements.has(room.id),
      ...(primaryActivity ? { activeActorId: primaryActivity.employeeId, activeActivity: primaryActivity } : {}),
      ...(activeActivities.length > 0 ? { activeActivities } : {}),
      ...(syncState?.lastMergeable ? { lastMergeable: syncState.lastMergeable } : {}),
    };
  }

  async function dispatchChannelResponders(input: {
    readonly room: TeamRoomRecord;
    readonly targets: readonly TeamEmployeeRecord[];
    readonly parallel: boolean;
    readonly triggerContent: string;
    readonly replyToMessageId?: string;
    readonly quotedMsg?: TeamMessageRecord;
    readonly stage?: TeamChannelStage;
    readonly senderLabel: string;
    readonly signal: AbortSignal;
    readonly depth?: number;
  }): Promise<void> {
    const depth = input.depth ?? 0;
    if (depth > 3 || input.targets.length === 0 || isRoomTerminated(input.room.id, input.signal)) return;
    const currentRoom = store.getRoom(input.room.id) ?? input.room;
    const isDoc = classifyChannelIntent(currentRoom) === "doc";

    const resolveAuthorName = (m: TeamMessageRecord) =>
      m.authorKind === "user"
        ? "老板"
        : m.authorKind === "alfi"
          ? "Alfi"
          : m.authorKind === "system"
            ? "系统"
            : (store.getEmployee(m.authorId)?.name ?? m.authorId);

    const runOne = async (target: TeamEmployeeRecord): Promise<TeamHandoffRequest[]> => {
      if (isRoomTerminated(currentRoom.id, input.signal)) return [];
      const latestRoom = store.getRoom(currentRoom.id) ?? currentRoom;
      if (!hasTurnBudget(latestRoom)) return [];
      const allMsgs = store.listMessages(currentRoom.id, 60);
      const cursor = sessionPool.getCursor(currentRoom.id, target.id);
      const { transcript } = selectDeltaTranscript({
        messages: allMsgs,
        lastSeenMessageId: cursor,
        reusedSession: Boolean(cursor),
        resolveAuthorName,
        maxColdMessages: 12,
      });
      const prompt = [
        cursor
          ? `频道「${currentRoom.title}」最新增量消息：\n${transcript || input.triggerContent}`
          : `频道「${currentRoom.title}」近期对话：\n${transcript || input.triggerContent}`,
        input.quotedMsg ? `老板特别引用了这条消息：「${input.quotedMsg.content}」` : "",
        depth > 0
          ? `同事交棒给你的任务说明：「${input.triggerContent}」`
          : `${input.senderLabel}发送了新消息：「${input.triggerContent}」`,
        isDoc
          ? "请只读查阅相关代码直接回应并在方案层面推进（不要修改业务代码）；若需要其他同事接棒，可调用 team_handoff。"
          : "请直接落实处理并简短回复（如修改了代码，请跑相关测试）；若需交棒给同事（如请 QA 验收或请专家评审），可调用 team_handoff。",
      ].filter(Boolean).join("\n\n");

      const res = await runEmployeeTurn(currentRoom, target, prompt, {
        cwd: isDoc ? currentRoom.workspaceRoot : (currentRoom.worktreePath ?? currentRoom.workspaceRoot),
        ...(isDoc ? { policyOverride: "readonly_doc" as const } : {}),
        stage: input.stage ?? (depth > 0 ? "handoff" : "reply"),
        signal: input.signal,
      });
      if (res.aborted || isRoomTerminated(currentRoom.id, input.signal)) return [];
      if (!res.ok) {
        store.appendMessage({
          id: randomUUID(),
          roomId: currentRoom.id,
          authorKind: "system",
          authorId: "system",
          content: `${target.name} 回复失败：${res.error ?? "未知错误"}`,
          createdAt: new Date().toISOString(),
        });
        notify(currentRoom.id);
        return [];
      }

      if (!isDoc && currentRoom.worktreePath && currentRoom.worktreeBranch && await hasWorktreeChanges(currentRoom.worktreePath)) {
        await runGit(currentRoom.worktreePath, ["add", "-A"]);
        await runGit(currentRoom.worktreePath, ["commit", "-m", `fix: follow up in channel #${currentRoom.title}`]);
        if (currentRoom.ghPrNumber) {
          await runGit(currentRoom.worktreePath, ["push", "origin", currentRoom.worktreeBranch]);
        }
        const files = await listWorktreeChangedFiles(currentRoom.worktreePath, currentRoom.baseCommit);
        const latestRoomForDiff = store.getRoom(currentRoom.id) ?? currentRoom;
        const refreshedDiff: TeamRoomArtifact = {
          id: `diff-${randomUUID().slice(0, 6)}`,
          kind: "preview",
          title: currentRoom.worktreeBranch,
          meta: `${files.length || 1} files · ${files.slice(0, 3).join(", ") || "updated"}`,
          path: currentRoom.worktreePath,
          createdAt: new Date().toISOString(),
        };
        store.updateRoom(currentRoom.id, {
          artifacts: [...latestRoomForDiff.artifacts.filter(a => a.kind !== "preview"), refreshedDiff],
        });
      }

      const handoffTargets = res.handoffs?.flatMap(h => h.targetEmployeeIds) ?? [];
      const roomNow = store.getRoom(currentRoom.id) ?? currentRoom;
      store.updateRoom(currentRoom.id, { turnsUsed: roomNow.turnsUsed + 1 });
      const replyMsg = store.appendMessage({
        id: randomUUID(),
        roomId: currentRoom.id,
        authorKind: "employee",
        authorId: target.id,
        content: res.text,
        ...(input.replyToMessageId ? { replyToMessageId: input.replyToMessageId } : {}),
        ...(res.sideChatRoomId ? { sideChatRoomId: res.sideChatRoomId } : {}),
        ...(res.traceSummary ? { traceSummary: res.traceSummary } : {}),
        ...(res.traceSteps ? { traceSteps: res.traceSteps } : {}),
        ...(handoffTargets.length > 0 ? { handoffTo: [...new Set(handoffTargets)] } : {}),
        createdAt: new Date().toISOString(),
      });
      sessionPool.setCursor(currentRoom.id, target.id, replyMsg.id);
      notify(currentRoom.id);
      return [...(res.handoffs ?? [])];
    };

    const collectedHandoffs: TeamHandoffRequest[] = [];
    if (input.parallel && input.targets.length > 1) {
      const batch = await Promise.all(input.targets.map(runOne));
      for (const h of batch) collectedHandoffs.push(...h);
    } else {
      for (const target of input.targets) {
        if (isRoomTerminated(currentRoom.id, input.signal)) break;
        const h = await runOne(target);
        collectedHandoffs.push(...h);
      }
    }

    // Automatically chain any explicit team_handoff calls (bounded by depth & maxTurns).
    for (const handoff of collectedHandoffs) {
      if (isRoomTerminated(currentRoom.id, input.signal)) break;
      const nextTargets = handoff.targetEmployeeIds
        .map(id => store.getEmployee(id))
        .filter((e): e is TeamEmployeeRecord => Boolean(e && !e.isHr));
      if (nextTargets.length === 0) continue;
      await dispatchChannelResponders({
        room: store.getRoom(currentRoom.id) ?? currentRoom,
        targets: nextTargets,
        parallel: handoff.parallel,
        triggerContent: handoff.brief,
        stage: "handoff",
        senderLabel: "同事",
        signal: input.signal,
        depth: depth + 1,
      });
    }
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
    getRoomActivitySnapshot: buildRoomActivityDelta,
    subscribeRoomEvents(roomId, listener) {
      let bucket = roomEventListeners.get(roomId);
      if (!bucket) {
        bucket = new Set();
        roomEventListeners.set(roomId, bucket);
      }
      bucket.add(listener);
      return () => {
        const current = roomEventListeners.get(roomId);
        if (!current) return;
        current.delete(listener);
        if (current.size === 0) roomEventListeners.delete(roomId);
      };
    },

    listChannels(opts) {
      const { rooms: all, pending } = listRecoveryChannels(store);
      const filtered = opts?.includeArchived
        ? all
        : all.filter(c => pending.has(c.id) || (c.status !== "merged" && c.status !== "closed"));
      return filtered.map(ch => {
        const last = store.getLatestMessage(ch.id);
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
          busy: hasActiveRuns(ch.id) || roomWork.has(ch.id) || settlements.has(ch.id),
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
        busy: hasActiveRuns(room.id) || roomWork.has(room.id) || settlements.has(room.id),
        members,
        artifacts: room.artifacts,
        ...(room.blackboard ? { blackboard: room.blackboard } : {}),
        ...(listRoomPendingApprovals(room.id).length > 0 ? { pendingApprovals: listRoomPendingApprovals(room.id) } : {}),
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
      const primaryLive = getPrimaryActiveRun(roomId);
      if (roomWork.has(roomId) && !primaryLive?.runtime) return { ok: false, message: "CHANNEL_BUSY" };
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
      notify(room.id);

      // If an agent is actively running in this room, steer it non-blockingly.
      if (primaryLive?.runtime) {
        void primaryLive.runtime.steer?.(`Alfi 转达老板指令：${content}`)?.catch(() => undefined);
        return {
          ok: true,
          message: `已将指令实时转达给频道「${room.title}」中正在执行的成员。`,
          room: buildRoomView(room.id),
        };
      }

      // Option A: Resume full adaptive lifecycle loop!
      if (input.resume) {
        const resumedRoom = store.updateRoom(room.id, { status: "running", writeLockOwner: undefined }) ?? room;
        notify(room.id);
        const task = runChannelLifecycle(resumedRoom, { resumeDirective: content }).finally(() => { inFlight.delete(task); });
        trackRoomWork(room.id, task);
        return {
          ok: true,
          message: `已把指令发入频道「${room.title}」并重新启动团队协作推进。`,
          room: buildRoomView(room.id),
        };
      }

      // Option B: Fast-Brain routed response (supports single or multi-actor parallel fan-out + handoffs!).
      const members = room.memberIds
        .map(id => store.getEmployee(id))
        .filter((e): e is TeamEmployeeRecord => Boolean(e && !e.isHr));
      const explicitTarget = input.targetEmployeeId ? store.getEmployee(input.targetEmployeeId) : undefined;
      const decision = explicitTarget
        ? { mode: "single" as const, targets: [explicitTarget], newlyInvited: [] as TeamEmployeeRecord[], reason: "explicit_target" }
        : await routeChannelMessage({
            room,
            content,
            isDoc: classifyChannelIntent(room) === "doc",
            allActiveEmployees: allActive,
            roomMembers: members,
          });
      if (decision.targets.length === 0) {
        return { ok: false, message: `频道「${room.title}」当前没有可响应的成员。`, room: buildRoomView(room.id) };
      }

      const currentRoom = room;
      const task = (async () => {
        const controller = new AbortController();
        channelAborts.set(currentRoom.id, controller);
        try {
          await dispatchChannelResponders({
            room: currentRoom,
            targets: decision.targets,
            parallel: decision.mode === "parallel",
            triggerContent: content,
            replyToMessageId: directiveMsg.id,
            senderLabel: "Alfi 转达老板",
            signal: controller.signal,
          });
        } finally {
          if (channelAborts.get(currentRoom.id) === controller) channelAborts.delete(currentRoom.id);
        }
      })().finally(() => { inFlight.delete(task); });
      trackRoomWork(room.id, task);

      return {
        ok: true,
        message: `已将指令发入频道「${room.title}」并指派 ${decision.targets.map(t => `${t.name}（${t.role}）`).join("、")} 响应。`,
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
      const primaryLive = getPrimaryActiveRun(roomId);
      const blocked = mutationBlock(roomId)
        ?? (roomWork.has(roomId) && !primaryLive?.runtime ? "CHANNEL_BUSY" : undefined);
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
      notify(room.id);

      // If an agent is actively running in this room:
      // - If user explicitly @mentions other idle colleague(s), dispatch them concurrently!
      // - Otherwise, steer the currently active runtime non-blockingly.
      const liveRuns = getRoomActiveRuns(room.id);
      if (liveRuns.length > 0) {
        const quoted = input.replyToMessageId ? store.getMessage(input.replyToMessageId) : undefined;
        if (room.kind === "channel") {
          const allActive = store.listEmployees();
          const activeEmpIds = new Set(liveRuns.map(r => r.employeeId));
          const members = room.memberIds
            .map(id => store.getEmployee(id))
            .filter((e): e is TeamEmployeeRecord => Boolean(e));
          const route = await routeChannelMessage({
            room,
            content,
            isDoc: classifyChannelIntent(room) === "doc",
            allActiveEmployees: allActive,
            roomMembers: members,
          });
          if (route.reason === "explicit_mention" || route.reason === "broadcast_all") {
            let currentRoom = room;
            if (route.newlyInvited.length > 0) {
              currentRoom = store.updateRoom(currentRoom.id, {
                memberIds: [...new Set([...currentRoom.memberIds, ...route.newlyInvited.map(e => e.id)])],
              }) ?? currentRoom;
            }
            const idleTargets = route.targets.filter(t => !activeEmpIds.has(t.id));
            const busyTargets = liveRuns.filter(r => route.targets.some(t => t.id === r.employeeId));
            for (const live of busyTargets) {
              void live.runtime?.steer?.(`老板插话：${content}`)?.catch(() => undefined);
            }
            if (idleTargets.length > 0) {
              const controller = channelAborts.get(currentRoom.id) ?? new AbortController();
              if (!channelAborts.has(currentRoom.id)) channelAborts.set(currentRoom.id, controller);
              const extraTask = dispatchChannelResponders({
                room: currentRoom,
                targets: idleTargets,
                parallel: idleTargets.length > 1,
                triggerContent: content,
                replyToMessageId: userMsg.id,
                quotedMsg: quoted,
                senderLabel: "老板",
                signal: controller.signal,
              }).finally(() => { inFlight.delete(extraTask); });
              trackRoomWork(currentRoom.id, extraTask);
            }
            return { message: userMsg, room: buildRoomView(room.id)! };
          }
        }
        const live = primaryLive ?? liveRuns[0];
        if (live?.runtime) {
          const steerText = quoted
            ? `老板引用了之前的消息（「${quoted.content.slice(0, 120)}」）并插话：${content}`
            : `老板插话：${content}`;
          live.lastSteerNote = content.slice(0, 60);
          notifyActivity(room.id);
          void live.runtime.steer?.(steerText)?.catch(() => undefined);
        }
        return { message: userMsg, room: buildRoomView(room.id)! };
      }

      // Otherwise schedule a background response from the right employee(s).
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
            let traceSummary: string | undefined;
            let traceSteps: readonly TeamActorToolStep[] | undefined;
            if (emp.isHr) {
              const anyProject = options.registry.configs.values().next().value;
              reply = await runOneShotTextModel(
                emp,
                room,
                `以下是近期私聊记录：\n${history}\n\n请直接回复老板最后一句，需要操作员工、技能、培训、自驱配置或巡检时使用 readSkill("hr") 查看手册并通过 run_cli 执行 \`alphacode hr ...\`。`,
                buildHrTools(anyProject?.workspaceRoot),
              );
            } else {
              const cursor = sessionPool.getCursor(room.id, emp.id);
              const { transcript } = selectDeltaTranscript({
                messages: store.listMessages(room.id, 40),
                lastSeenMessageId: cursor,
                reusedSession: Boolean(cursor),
                resolveAuthorName: m => m.authorKind === "user" ? "老板" : emp.name,
                maxColdMessages: 16,
              });
              const res = await runEmployeeTurn(
                room,
                emp,
                `${cursor ? "最新私聊消息" : "以下是近期 1v1 私聊记录"}：\n${transcript || history}\n\n请自然简洁地回复老板；如老板让你牵头立项、规划落地或拉同事开干，请立即调用 team_propose_channel 工具（或通过 run_command 执行 \`alphacode team propose --title "<标题>" --goal "<目标>"\`）创建频道。`,
                { stage: "reply" },
              );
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
                notify(room.id);
                return;
              }
              reply = res.text;
              traceSummary = res.traceSummary;
              traceSteps = res.traceSteps;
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
              ...(traceSummary ? { traceSummary } : {}),
              ...(traceSteps ? { traceSteps } : {}),
              createdAt: new Date().toISOString(),
            });
            notify(room.id);
          } else if (room.kind === "channel") {
            if (isRoomTerminated(room.id)) return;
            const allActive = store.listEmployees();
            let currentRoom = room;
            const members = currentRoom.memberIds
              .map(id => store.getEmployee(id))
              .filter((e): e is TeamEmployeeRecord => Boolean(e));
            const quotedMsg = input.replyToMessageId ? store.getMessage(input.replyToMessageId) : undefined;
            const quotedEmp = quotedMsg && quotedMsg.authorKind === "employee" ? store.getEmployee(quotedMsg.authorId) : undefined;
            const isDoc = classifyChannelIntent(currentRoom) === "doc";

            const decision = await routeChannelMessage({
              room: currentRoom,
              content,
              isDoc,
              quotedEmployee: quotedEmp,
              allActiveEmployees: allActive,
              roomMembers: members,
              ...(!options.providerOverride ? { askFastRouter: p => askQuickText(p, currentRoom.projectId) } : {}),
            });

            if (decision.newlyInvited.length > 0) {
              currentRoom = store.updateRoom(currentRoom.id, {
                memberIds: [...new Set([...currentRoom.memberIds, ...decision.newlyInvited.map(e => e.id)])],
              }) ?? currentRoom;
              notify(currentRoom.id);
            }

            if (decision.mode === "resume_lifecycle") {
              const resumed = store.updateRoom(currentRoom.id, { status: "running", writeLockOwner: undefined }) ?? currentRoom;
              notify(currentRoom.id);
              await runChannelLifecycle(resumed, { resumeDirective: content });
              return;
            }

            if (decision.targets.length === 0) return;

            const controller = new AbortController();
            channelAborts.set(currentRoom.id, controller);
            try {
              await dispatchChannelResponders({
                room: currentRoom,
                targets: decision.targets,
                parallel: decision.mode === "parallel",
                triggerContent: content,
                replyToMessageId: userMsg.id,
                quotedMsg,
                senderLabel: "老板",
                signal: controller.signal,
              });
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
          notify(room.id);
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
        `Alfi 转达了一项团队人事请求：\n${request}\n请按需使用 readSkill("hr") 与 run_cli（\`alphacode hr ...\`）处理，并用 1~2 句简短中文返回结果。`,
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
      const wasActive = hasActiveRuns(room.id) || channelAborts.has(room.id) || room.status === "running";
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
      notify(room.id);
      return {
        ok: true,
        message: wasActive ? `已暂停频道「${room.title}」的当前执行。` : `频道「${room.title}」当前未在执行。`,
        room: buildRoomView(room.id),
      };
    },

    async resumeChannel(roomId, directive) {
      // Pause acknowledges cancellation immediately; resume waits for its tools
      // and runtime to relinquish the old worktree before starting a new turn.
      if (!hasActiveRuns(roomId) && !channelAborts.has(roomId)) {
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
      if (roomWork.has(room.id) || hasActiveRuns(room.id) || channelAborts.has(room.id)) {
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
        recoverTeamWorklogs(store, roomId);
        cultureRecovery.recover(roomId);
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
          recoverTeamWorklogs(store, roomId);
          cultureRecovery.recover(roomId);
          return { ok: room.status === outcome, room, message: `频道已归档（${room.status}）。` };
        }
        if (outcome === "merged" && room.worktreePath && room.workspaceRoot && room.worktreeBranch) {
          store.prepareCultureOutcome(room, outcome, reason);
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
          const settled = await settleChannelPr(room, "merged", reason, { skipWorktreeCleanup: true, cleanupError: merged.cleanupError });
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
          recoverTeamWorklogs(store, room.id);
          cultureRecovery.recover(room.id);
          return { ok: room.status === (action === "merge" ? "merged" : "closed"), room, message: `频道已归档（${room.status}）。` };
        }
        store.prepareCultureOutcome(room, action === "merge" ? "merged" : "closed", reason);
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

    resolveApproval(roomId, approvalId, decision, note) {
      const entry = pendingApprovals.get(approvalId);
      if (!entry || entry.request.roomId !== roomId) {
        return { ok: false, message: "未找到待处理的审批请求。", room: buildRoomView(roomId) };
      }
      pendingApprovals.delete(approvalId);
      const approved = decision === "approve";
      store.appendMessage({
        id: randomUUID(),
        roomId,
        authorKind: "system",
        authorId: "system",
        content: `老板已${approved ? "批准" : "拒绝"} ${entry.request.employeeName} 的请求「${entry.request.title}」${note ? `（${note}）` : ""}。`,
        createdAt: new Date().toISOString(),
      });
      entry.resolve({ approved, ...(note ? { note } : {}) });
      notify(roomId);
      return {
        ok: true,
        message: approved ? "已批准继续执行。" : "已拒绝该操作。",
        room: buildRoomView(roomId),
      };
    },

    updateBlackboard: updateRoomBlackboard,

    addChannelMember(roomId, employeeId) {
      const room = store.getRoom(roomId);
      if (!room || room.kind !== "channel") {
        return { ok: false, message: `未找到频道 ${roomId}。` };
      }
      const emp = store.getEmployee(employeeId);
      if (!emp || emp.isHr || emp.status !== "active") {
        return { ok: false, message: `未找到可邀请的在岗成员 ${employeeId}。`, room: buildRoomView(roomId) };
      }
      if (room.memberIds.includes(emp.id)) {
        return { ok: true, message: `${emp.name} 已在频道中。`, room: buildRoomView(roomId) };
      }
      store.updateRoom(room.id, { memberIds: [...room.memberIds, emp.id] });
      store.appendMessage({
        id: randomUUID(),
        roomId: room.id,
        authorKind: "system",
        authorId: "system",
        content: `已邀请 ${emp.name}（${emp.role}）加入频道。`,
        createdAt: new Date().toISOString(),
      });
      notify(room.id);
      return { ok: true, message: `已将 ${emp.name} 加入频道。`, room: buildRoomView(room.id) };
    },

    removeChannelMember(roomId, employeeId) {
      const room = store.getRoom(roomId);
      if (!room || room.kind !== "channel") {
        return { ok: false, message: `未找到频道 ${roomId}。` };
      }
      if (!room.memberIds.includes(employeeId)) {
        return { ok: false, message: "该成员不在频道中。", room: buildRoomView(roomId) };
      }
      if (room.memberIds.length <= 1) {
        return { ok: false, message: "频道至少保留 1 位成员。", room: buildRoomView(roomId) };
      }
      const emp = store.getEmployee(employeeId);
      store.updateRoom(room.id, { memberIds: room.memberIds.filter(id => id !== employeeId) });
      store.appendMessage({
        id: randomUUID(),
        roomId: room.id,
        authorKind: "system",
        authorId: "system",
        content: `已将 ${emp?.name ?? employeeId} 移出频道。`,
        createdAt: new Date().toISOString(),
      });
      notify(room.id);
      return { ok: true, message: `已移出 ${emp?.name ?? employeeId}。`, room: buildRoomView(room.id) };
    },

    listRoutines: () => store.listRoutines(),

    createRoutine(input) {
      const now = new Date().toISOString();
      const routine: TeamRoutineRecord = {
        id: `rt-${randomUUID().slice(0, 8)}`,
        name: input.name.trim(),
        goal: input.goal.trim(),
        ...(input.projectId ? { projectId: input.projectId } : {}),
        mode: input.mode === "race" ? "race" : "standard",
        memberIds: input.memberIds && input.memberIds.length > 0 ? [...input.memberIds] : ["pm", "coder", "qa"],
        schedule: input.schedule?.trim() || "manual",
        enabled: input.enabled !== false,
        ...(input.sourceRoomId ? { sourceRoomId: input.sourceRoomId } : {}),
        createdAt: now,
        updatedAt: now,
      };
      store.upsertRoutine(routine);
      notify(input.sourceRoomId);
      return routine;
    },

    updateRoutine(id, patch) {
      const existing = store.getRoutine(id);
      if (!existing) return undefined;
      const updated: TeamRoutineRecord = {
        ...existing,
        ...(patch.name !== undefined ? { name: patch.name.trim() } : {}),
        ...(patch.goal !== undefined ? { goal: patch.goal.trim() } : {}),
        ...(patch.schedule !== undefined ? { schedule: patch.schedule.trim() || "manual" } : {}),
        ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
        ...(patch.mode !== undefined ? { mode: patch.mode } : {}),
        ...(patch.memberIds !== undefined ? { memberIds: [...patch.memberIds] } : {}),
        updatedAt: new Date().toISOString(),
      };
      store.upsertRoutine(updated);
      notify(updated.sourceRoomId);
      return updated;
    },

    deleteRoutine(id) {
      const existing = store.getRoutine(id);
      const removed = store.deleteRoutine(id);
      if (removed) notify(existing?.sourceRoomId);
      return removed;
    },

    runRoutine: runRoutineInternal,

    hasActiveWork() {
      return recovering || settlements.size > 0 || activeRuns.size > 0 || inFlight.size > 0;
    },

    close() {
      if (closePromise) return closePromise;
      closed = true;
      closePromise = (async () => {
        clearTimeout(startupPatrolTimer);
        clearInterval(prTimer);
        clearInterval(idleTimer);
        clearInterval(patrolTimer);
        for (const timer of streamThrottleTimers.values()) clearTimeout(timer);
        streamThrottleTimers.clear();
        roomEventListeners.clear();
        for (const controller of channelAborts.values()) {
          if (!controller.signal.aborted) controller.abort();
        }
        channelAborts.clear();
        for (const bucket of activeRuns.values()) {
          for (const entry of bucket.values()) entry.runtime?.cancel();
        }
        activeRuns.clear();
        for (const entry of pendingApprovals.values()) {
          entry.resolve({ approved: false, note: "TEAMS_CLOSED" });
        }
        pendingApprovals.clear();
        await recovery;
        while (inFlight.size > 0 || settlements.size > 0) {
          await Promise.allSettled([...inFlight, ...[...settlements.values()].map(entry => entry.promise)]);
        }
        await sessionPool.closeAll();
        store.close();
      })();
      return closePromise;
    },
  };
}
