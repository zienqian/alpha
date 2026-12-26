import type { Plugin, Tool } from "@alpha/adk/core";
import type {
  HostAgentFactoryService,
  HostManagedAgentHandle,
  HostWakeupService,
  HostWorktreeRef,
  HostWorktreeService,
} from "@alpha/plugin-sdk";
import {
  SWARM_TOOL_NAMES,
  isActiveWorkerState,
  type SwarmAgentType,
  type SwarmLeadMode,
  type SwarmMessageKind,
  type SwarmMessageRecord,
  type SwarmProtocolRecord,
  type SwarmRecord,
  type SwarmResult,
  type SwarmTaskRecord,
  type SwarmTaskStatus,
  type SwarmWorkerRecord,
  type SwarmWorkspaceMode,
} from "./contracts";
import { parseSwarmCliCommand } from "./cli";
import type { SwarmStore } from "./store";

export interface SwarmCoordinatorOptions {
  readonly sessionId: string;
  readonly workspaceRoot: string;
  readonly store: SwarmStore;
  readonly wakeup: HostWakeupService;
  readonly agentFactory: HostAgentFactoryService;
  readonly worktree?: HostWorktreeService;
  readonly defaultMaxWorkers?: number;
  readonly buildWorkerTools: (workerName: string) => readonly Tool<unknown>[];
}

export interface StartSwarmInput {
  readonly title: string;
  readonly leadMode?: SwarmLeadMode;
  readonly maxWorkers?: number;
}

export interface SpawnWorkerInput {
  readonly name: string;
  readonly type?: SwarmAgentType;
  readonly role?: string;
  readonly brief: string;
  readonly modelId?: string;
  readonly readOnly?: boolean;
  readonly autoShutdown?: boolean;
  readonly requirePlanApproval?: boolean;
  readonly workspace?: SwarmWorkspaceMode;
  readonly maxModelCalls?: number;
  readonly maxToolCalls?: number;
  readonly timeoutMs?: number;
}

export interface RunOnceAgentInput {
  readonly description: string;
  readonly prompt: string;
  readonly type?: SwarmAgentType;
  readonly modelId?: string;
  readonly workspace?: SwarmWorkspaceMode;
  readonly maxModelCalls?: number;
  readonly maxToolCalls?: number;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface RunOnceAgentOutput {
  readonly type: SwarmAgentType;
  readonly description: string;
  readonly status: "completed" | "limited" | "cancelled" | "failed" | "refused" | "incomplete" | "unknown";
  readonly summary: string;
  readonly modelCalls: number;
  readonly toolCalls: number;
  readonly filesChanged: number;
  readonly durationMs: number;
  readonly worktreePath?: string;
  readonly worktreeBranch?: string;
}

export interface SendSwarmMessageInput {
  readonly fromActor: string;
  readonly toActor: string;
  readonly kind?: SwarmMessageKind;
  readonly content: string;
  readonly requestId?: string;
  readonly approved?: boolean;
}

export interface SwarmStatusSnapshot {
  readonly swarm: SwarmRecord;
  readonly workers: readonly SwarmWorkerRecord[];
  readonly tasks: readonly SwarmTaskRecord[];
  readonly pendingProtocols: readonly SwarmProtocolRecord[];
}

interface LiveWorker {
  readonly name: string;
  readonly controller: AbortController;
  readonly maxModelCalls?: number;
  readonly maxToolCalls?: number;
  readonly timeoutMs?: number;
  handle?: HostManagedAgentHandle;
  running: boolean;
  shutdownApproved: boolean;
  closed: boolean;
  activePromise?: Promise<void>;
}

/**
 * Pure guard predicate for SWARM-5 (Lead Delegate Confinement).
 */
export function shouldDenyLeadToolCall(
  leadMode: SwarmLeadMode | undefined,
  swarmActive: boolean,
  toolName: string,
  effect: "read" | "write" | "unknown",
  commandText?: string,
): boolean {
  if (!swarmActive || leadMode !== "delegate") return false;
  if (SWARM_TOOL_NAMES.has(toolName)) return false;
  if (toolName === "run_command" && commandText && parseSwarmCliCommand(commandText) !== undefined) {
    return false;
  }
  return effect !== "read";
}

/**
 * Pure guard predicate for SWARM-4 (Plan Gate Confinement).
 */
export function shouldDenyWorkerToolCall(
  requirePlanApproval: boolean,
  planApproved: boolean,
  readOnly: boolean,
  toolName: string,
  effect: "read" | "write" | "unknown",
): boolean {
  if (SWARM_TOOL_NAMES.has(toolName)) return false;
  if (readOnly && effect !== "read") return true;
  if (requirePlanApproval && !planApproved && effect !== "read") return true;
  return false;
}

export function createLeadDelegateGuardPlugin(
  getState: () => { readonly active: boolean; readonly leadMode?: SwarmLeadMode },
): Plugin<unknown> {
  return {
    id: "@alpha/swarm:lead-delegate-guard",
    apiVersion: 1,
    setup(api) {
      api.hook("authorizeTool", call => {
        const state = getState();
        const cmdText = typeof call.arguments?.command === "string" ? call.arguments.command : undefined;
        if (shouldDenyLeadToolCall(state.leadMode, state.active, call.name, call.effect, cmdText)) {
          return {
            action: "deny",
            reason: "SWARM_DELEGATE_MODE_ACTIVE: Lead delegate mode is active; delegate file edits and mutating commands to swarm workers or switch mode via `alphacode swarm mode normal`.",
          };
        }
        return { action: "allow" };
      });
    },
  };
}

export function createWorkerPlanGatePlugin(
  getWorkerState: () => { readonly requirePlanApproval: boolean; readonly planApproved: boolean; readonly readOnly: boolean },
): Plugin<unknown> {
  return {
    id: "@alpha/swarm:worker-plan-gate",
    apiVersion: 1,
    setup(api) {
      api.hook("authorizeTool", call => {
        const state = getWorkerState();
        if (shouldDenyWorkerToolCall(state.requirePlanApproval, state.planApproved, state.readOnly, call.name, call.effect)) {
          return {
            action: "deny",
            reason: state.readOnly
              ? "Worker is read-only; mutating tool calls are denied."
              : "SWARM_PLAN_APPROVAL_REQUIRED: Submit a plan via swarm_message(to='lead', kind='plan_approval_request', content=...) and wait for approval before modifying files or running mutating commands.",
          };
        }
        return { action: "allow" };
      });
    },
  };
}

function buildOnceAgentInstructions(type: SwarmAgentType): string {
  if (type === "explore") {
    return [
      "You are a fast, read-only Explore subagent running in an isolated context window.",
      "Your parent agent cannot see your intermediate tool calls—only your final response.",
      "Investigate thoroughly using read-only tools, verify every claim against actual files, and return a concise, structured summary with exact file paths, symbol names, and line numbers.",
      "Do not suggest unverified edits; report gaps clearly.",
    ].join("\n");
  }
  if (type === "plan") {
    return [
      "You are a read-only Plan subagent running in an isolated context window.",
      "Map dependencies, evaluate trade-offs, verify existing conventions directly against the codebase, and return a concrete, step-by-step implementation blueprint with exact file paths and verification steps.",
      "Do not modify files or run mutating commands.",
    ].join("\n");
  }
  return [
    "You are an autonomous general-purpose subagent running in an isolated context window.",
    "Your parent agent cannot see your intermediate tool calls—only your final response.",
    "Complete the assigned subtask cleanly within the requested scope, run targeted verification, and return a concise summary listing files modified, checks run (passed/failed/skipped), and any remaining caveats.",
  ].join("\n");
}

function buildWorkerSystemInstructions(worker: SwarmWorkerRecord): string {
  const lines = [
    `You are swarm worker "${worker.name}" (role: ${worker.role}).`,
    "You run in your own isolated context window as part of a multi-agent swarm.",
    "Use swarm_task to inspect, claim, and update shared tasks (respecting blockedBy dependencies).",
    "Use swarm_message to collaborate directly with peer workers (by name) or report concisely to 'lead'.",
  ];
  if (worker.readOnly) {
    lines.push("You are strictly READ-ONLY. Investigate, verify against files, and return structured evidence without modifying files.");
  }
  if (worker.requirePlanApproval && !worker.planApproved) {
    lines.push(
      "Plan approval gate is active: before making any file edits or running mutating commands, send your concrete plan via swarm_message(to='lead', kind='plan_approval_request', content=...) and end your turn to wait for plan_approval_response.",
    );
  }
  if (worker.autoShutdown) {
    lines.push("Auto-shutdown mode is enabled: complete your brief in a focused pass and return a concise final summary; you will automatically shut down when your turn completes.");
  } else {
    lines.push("When you have finished your current work, summarize what you did and end your turn to sleep at zero token cost until woken by new messages or unblocked tasks. If you receive a shutdown_request, finish cleanup and respond with swarm_message(to='lead', kind='shutdown_response', requestId=..., approved=true).");
  }
  return lines.join("\n");
}

function formatIncomingMessages(messages: readonly SwarmMessageRecord[]): string {
  return messages.map(msg => {
    const attrs = [
      `from="${msg.fromActor}"`,
      `kind="${msg.kind}"`,
      ...(msg.requestId ? [`requestId="${msg.requestId}"`] : []),
      ...(msg.approved !== undefined ? [`approved="${msg.approved}"`] : []),
    ].join(" ");
    return `<swarm-message ${attrs}>\n${msg.content}\n</swarm-message>`;
  }).join("\n\n");
}

function clipText(raw: string, maxChars = 4000): string {
  const trimmed = raw.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars)}\n... [truncated]`;
}

export class SwarmCoordinator {
  private readonly sessionId: string;
  private readonly workspaceRoot: string;
  private readonly store: SwarmStore;
  private readonly wakeup: HostWakeupService;
  private readonly agentFactory: HostAgentFactoryService;
  private readonly worktree?: HostWorktreeService;
  private readonly defaultMaxWorkers?: number;
  private readonly buildWorkerTools: (workerName: string) => readonly Tool<unknown>[];

  private activeSwarmId?: string;
  private readonly liveWorkers = new Map<string, LiveWorker>();
  private disposed = false;

  constructor(options: SwarmCoordinatorOptions) {
    this.sessionId = options.sessionId;
    this.workspaceRoot = options.workspaceRoot;
    this.store = options.store;
    this.wakeup = options.wakeup;
    this.agentFactory = options.agentFactory;
    this.worktree = options.worktree;
    this.defaultMaxWorkers = options.defaultMaxWorkers;
    this.buildWorkerTools = options.buildWorkerTools;

    const existing = this.store.getActiveSwarmForSession(this.sessionId);
    if (existing) {
      this.activeSwarmId = existing.id;
    }
  }

  getActiveSwarm(): SwarmRecord | undefined {
    if (!this.activeSwarmId) return undefined;
    const swarm = this.store.getSwarm(this.activeSwarmId);
    if (!swarm || swarm.status === "completed" || swarm.status === "aborted") {
      this.activeSwarmId = undefined;
      return undefined;
    }
    return swarm;
  }

  getLeadGuardState(): { readonly active: boolean; readonly leadMode?: SwarmLeadMode } {
    const swarm = this.getActiveSwarm();
    return {
      active: Boolean(swarm && swarm.status === "active"),
      leadMode: swarm?.leadMode,
    };
  }

  liveWorkerCount(): number {
    return this.liveWorkers.size;
  }

  startSwarm(input: StartSwarmInput): SwarmResult<SwarmRecord> {
    if (this.disposed) {
      return { ok: false, code: "SWARM_CLOSED", message: "Swarm coordinator has been disposed." };
    }
    const existing = this.getActiveSwarm();
    if (existing && existing.status === "active") {
      const updated = input.leadMode && input.leadMode !== existing.leadMode
        ? (this.store.setLeadMode(existing.id, input.leadMode) ?? existing)
        : existing;
      return { ok: true, data: updated };
    }
    const created = this.store.createSwarm({
      sessionId: this.sessionId,
      title: input.title,
      leadMode: input.leadMode,
      maxWorkers: input.maxWorkers ?? this.defaultMaxWorkers,
    });
    this.activeSwarmId = created.id;
    return { ok: true, data: created };
  }

  setLeadMode(leadMode: SwarmLeadMode): SwarmResult<SwarmRecord> {
    const swarm = this.getActiveSwarm();
    if (!swarm || swarm.status !== "active") {
      return { ok: false, code: "SWARM_NOT_ACTIVE", message: "No active swarm in this session." };
    }
    const updated = this.store.setLeadMode(swarm.id, leadMode);
    if (!updated) {
      return { ok: false, code: "SWARM_NOT_ACTIVE", message: "Active swarm no longer exists." };
    }
    return { ok: true, data: updated };
  }

  getStatus(): SwarmResult<SwarmStatusSnapshot> {
    const swarm = this.getActiveSwarm();
    if (!swarm) {
      return { ok: false, code: "SWARM_NOT_ACTIVE", message: "No active swarm in this session." };
    }
    return {
      ok: true,
      data: Object.freeze({
        swarm,
        workers: this.store.listWorkers(swarm.id),
        tasks: this.store.listTasks(swarm.id),
        pendingProtocols: Object.freeze(this.store.listProtocols(swarm.id).filter(p => p.status === "pending")),
      }),
    };
  }

  async runOnceAgent(input: RunOnceAgentInput): Promise<SwarmResult<RunOnceAgentOutput>> {
    if (this.disposed) {
      return { ok: false, code: "SWARM_CLOSED", message: "Swarm coordinator has been disposed." };
    }
    const agentType: SwarmAgentType = input.type ?? "general";
    const readOnly = agentType === "explore" || agentType === "plan";
    const workspaceMode: SwarmWorkspaceMode = readOnly ? "inherit" : (input.workspace ?? "inherit");
    const maxWorkers = this.getActiveSwarm()?.maxWorkers ?? this.defaultMaxWorkers ?? 6;
    if (this.liveWorkers.size >= maxWorkers) {
      return {
        ok: false,
        code: "SWARM_MAX_WORKERS_REACHED",
        message: `Maximum concurrent agents (${maxWorkers}) reached. Wait for active agents to finish before spawning more.`,
      };
    }

    let worktreeRef: HostWorktreeRef | undefined;
    if (workspaceMode === "worktree") {
      if (!this.worktree) {
        return {
          ok: false,
          code: "SWARM_WORKTREE_UNAVAILABLE",
          message: "Worktree isolation was requested, but the host does not provide @alpha/plugin-host#worktree.",
        };
      }
      try {
        const slug = input.description.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 20) || "agent";
        worktreeRef = await this.worktree.allocate({ name: `agent-${slug}` });
      } catch (error) {
        return {
          ok: false,
          code: "SWARM_WORKTREE_UNAVAILABLE",
          message: error instanceof Error ? error.message : "Failed to allocate git worktree.",
        };
      }
    }

    const ephemeralKey = `__once_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const controller = new AbortController();
    const live: LiveWorker = {
      name: ephemeralKey,
      controller,
      maxModelCalls: input.maxModelCalls,
      maxToolCalls: input.maxToolCalls,
      timeoutMs: input.timeoutMs,
      running: true,
      shutdownApproved: true,
      closed: false,
    };
    this.liveWorkers.set(ephemeralKey, live);

    try {
      const handle = await this.agentFactory.spawnAgent({
        name: ephemeralKey,
        cwd: worktreeRef?.path ?? this.workspaceRoot,
        instructions: buildOnceAgentInstructions(agentType),
        modelId: input.modelId,
        readOnly,
        maxModelCalls: input.maxModelCalls ?? (agentType === "explore" ? 10 : agentType === "plan" ? 12 : 20),
        maxToolCalls: input.maxToolCalls ?? 64,
        timeoutMs: input.timeoutMs,
      });
      live.handle = handle;
      const combinedSignal = input.signal
        ? AbortSignal.any([controller.signal, input.signal])
        : controller.signal;
      const outcome = await handle.prompt(input.prompt, { signal: combinedSignal });
      return {
        ok: true,
        data: Object.freeze({
          type: agentType,
          description: input.description,
          status: outcome.status,
          summary: clipText(outcome.text || `Agent "${input.description}" finished (${outcome.status}).`, 8000),
          modelCalls: outcome.modelCalls,
          toolCalls: outcome.toolCalls,
          filesChanged: outcome.filesChanged,
          durationMs: outcome.durationMs,
          ...(worktreeRef ? { worktreePath: worktreeRef.path, worktreeBranch: worktreeRef.branch } : {}),
        }),
      };
    } catch (error) {
      return {
        ok: false,
        code: "SWARM_NOT_ACTIVE",
        message: error instanceof Error ? error.message : String(error),
      };
    } finally {
      live.closed = true;
      live.running = false;
      const handle = live.handle;
      live.handle = undefined;
      this.liveWorkers.delete(ephemeralKey);
      if (handle) {
        await handle.close().catch(() => undefined);
      }
    }
  }

  async spawnWorker(input: SpawnWorkerInput): Promise<SwarmResult<SwarmWorkerRecord>> {
    if (this.disposed) {
      return { ok: false, code: "SWARM_CLOSED", message: "Swarm coordinator has been disposed." };
    }
    let swarm = this.getActiveSwarm();
    if (!swarm) {
      const started = this.startSwarm({ title: "Session Swarm" });
      if (!started.ok) return started;
      swarm = started.data;
    }
    if (swarm.status !== "active") {
      return { ok: false, code: "SWARM_CLOSED", message: `Swarm "${swarm.id}" is ${swarm.status}.` };
    }

    const agentType: SwarmAgentType | undefined = input.type;
    const effectiveReadOnly = input.readOnly ?? (agentType === "explore" || agentType === "plan");
    const effectiveRole = input.role ?? agentType ?? (effectiveReadOnly ? "explorer" : "worker");
    const workspaceMode: SwarmWorkspaceMode = effectiveReadOnly ? "inherit" : (input.workspace ?? "inherit");
    let worktreeRef: HostWorktreeRef | undefined;
    if (workspaceMode === "worktree") {
      if (!this.worktree) {
        return {
          ok: false,
          code: "SWARM_WORKTREE_UNAVAILABLE",
          message: "Worktree isolation was requested, but the host does not provide @alpha/plugin-host#worktree.",
        };
      }
      try {
        worktreeRef = await this.worktree.allocate({ name: `swarm-${input.name.trim()}` });
      } catch (error) {
        return {
          ok: false,
          code: "SWARM_WORKTREE_UNAVAILABLE",
          message: error instanceof Error ? error.message : "Failed to allocate git worktree.",
        };
      }
    }

    const reg = this.store.registerWorker({
      swarmId: swarm.id,
      name: input.name,
      role: effectiveRole,
      brief: input.brief,
      modelId: input.modelId,
      readOnly: effectiveReadOnly,
      autoShutdown: input.autoShutdown,
      requirePlanApproval: input.requirePlanApproval,
      workspaceMode,
      worktreePath: worktreeRef?.path,
      worktreeBranch: worktreeRef?.branch,
      worktreeBaseBranch: worktreeRef?.baseBranch,
      worktreeBaseCommit: worktreeRef?.baseCommit,
      worktreeRepoRoot: worktreeRef?.repoRoot,
    });

    if (!reg.ok) {
      if (worktreeRef && this.worktree) {
        await this.worktree.cleanup(worktreeRef).catch(() => undefined);
      }
      return reg;
    }

    const worker = reg.data;
    const live: LiveWorker = {
      name: worker.name,
      controller: new AbortController(),
      maxModelCalls: input.maxModelCalls,
      maxToolCalls: input.maxToolCalls,
      timeoutMs: input.timeoutMs,
      running: false,
      shutdownApproved: false,
      closed: false,
    };
    this.liveWorkers.set(worker.name, live);

    // Seed initial brief into the worker's mailbox so the reactive Actor loop processes it cleanly.
    this.store.appendMessage({
      swarmId: swarm.id,
      fromActor: "lead",
      toActor: worker.name,
      kind: "message",
      content: worker.brief,
    });

    this.scheduleWorkerRun(swarm.id, worker.name);
    return { ok: true, data: worker };
  }

  createTask(input: {
    readonly id?: string;
    readonly title: string;
    readonly description?: string;
    readonly blockedBy?: readonly string[];
  }): SwarmResult<SwarmTaskRecord> {
    const swarm = this.getActiveSwarm();
    if (!swarm || swarm.status !== "active") {
      return { ok: false, code: "SWARM_NOT_ACTIVE", message: "No active swarm in this session." };
    }
    return this.store.createTask({ swarmId: swarm.id, ...input });
  }

  listTasks(): SwarmResult<readonly SwarmTaskRecord[]> {
    const swarm = this.getActiveSwarm();
    if (!swarm) {
      return { ok: false, code: "SWARM_NOT_ACTIVE", message: "No active swarm in this session." };
    }
    return { ok: true, data: this.store.listTasks(swarm.id) };
  }

  getTask(taskId: string): SwarmResult<SwarmTaskRecord> {
    const swarm = this.getActiveSwarm();
    if (!swarm) {
      return { ok: false, code: "SWARM_NOT_ACTIVE", message: "No active swarm in this session." };
    }
    const task = this.store.getTask(swarm.id, taskId);
    if (!task) {
      return { ok: false, code: "SWARM_TASK_NOT_FOUND", message: `Task "${taskId}" not found.` };
    }
    return { ok: true, data: task };
  }

  claimTask(workerName: string, taskId?: string): SwarmResult<SwarmTaskRecord> {
    const swarm = this.getActiveSwarm();
    if (!swarm || swarm.status !== "active") {
      return { ok: false, code: "SWARM_NOT_ACTIVE", message: "No active swarm in this session." };
    }
    return this.store.claimTask(swarm.id, workerName, taskId);
  }

  updateTask(input: {
    readonly taskId: string;
    readonly status?: SwarmTaskStatus;
    readonly resultSummary?: string;
    readonly blockedBy?: readonly string[];
  }): SwarmResult<{ readonly task: SwarmTaskRecord; readonly unblockedTaskIds: readonly string[] }> {
    const swarm = this.getActiveSwarm();
    if (!swarm) {
      return { ok: false, code: "SWARM_NOT_ACTIVE", message: "No active swarm in this session." };
    }
    const updated = this.store.updateTask({ swarmId: swarm.id, ...input });
    if (!updated.ok) return updated;

    // Wake idle workers when upstream completion unblocks downstream DAG tasks.
    if (updated.data.unblockedTaskIds.length > 0 && swarm.status === "active") {
      const waitingWorkers = this.store
        .listWorkers(swarm.id)
        .filter(w => w.state === "waiting" && !w.autoShutdown);
      for (const worker of waitingWorkers) {
        this.store.appendMessage({
          swarmId: swarm.id,
          fromActor: "lead",
          toActor: worker.name,
          kind: "message",
          content: `Task(s) newly unblocked and ready to claim: ${updated.data.unblockedTaskIds.join(", ")}. Call swarm_task(action="claim") if appropriate.`,
        });
        this.scheduleWorkerRun(swarm.id, worker.name);
      }
    }
    return updated;
  }

  sendMessage(input: SendSwarmMessageInput): SwarmResult<{
    readonly deliveredTo: readonly string[];
    readonly requestId?: string;
    readonly protocol?: SwarmProtocolRecord;
  }> {
    const swarm = this.getActiveSwarm();
    if (!swarm) {
      return { ok: false, code: "SWARM_NOT_ACTIVE", message: "No active swarm in this session." };
    }

    const kind: SwarmMessageKind = input.kind ?? (input.toActor === "*" ? "broadcast" : "message");

    // 1. Handle protocol request creation (shutdown_request / plan_approval_request).
    let protocol: SwarmProtocolRecord | undefined;
    let requestId = input.requestId;

    if (kind === "shutdown_request" || kind === "plan_approval_request") {
      const target = kind === "plan_approval_request" ? "lead" : input.toActor;
      if (kind === "shutdown_request" && !this.store.getWorker(swarm.id, target)) {
        return { ok: false, code: "SWARM_WORKER_NOT_FOUND", message: `Worker "${target}" not found.` };
      }
      const created = this.store.createProtocolRequest({
        swarmId: swarm.id,
        kind,
        sender: input.fromActor,
        target,
        payload: input.content,
        requestId,
      });
      if (!created.ok) return created;
      protocol = created.data;
      requestId = protocol.requestId;
      if (kind === "shutdown_request") {
        this.store.updateWorker(swarm.id, target, { state: "shutting_down" });
      }
    }

    // 2. Handle protocol settlement (shutdown_response / plan_approval_response) (SWARM-3).
    if (kind === "shutdown_response" || kind === "plan_approval_response") {
      if (!requestId) {
        return {
          ok: false,
          code: "SWARM_PROTOCOL_NOT_FOUND",
          message: `${kind} requires requestId matching the original request.`,
        };
      }
      const decision = input.approved === false ? "rejected" : "approved";
      const settled = this.store.resolveProtocolRequest(swarm.id, requestId, input.fromActor, decision, input.content);
      if (!settled.ok) return settled;
      protocol = settled.data;

      if (kind === "plan_approval_response" && decision === "approved") {
        this.store.updateWorker(swarm.id, protocol.sender, { planApproved: true });
      }
      if (kind === "shutdown_response") {
        const live = this.liveWorkers.get(input.fromActor);
        if (decision === "approved") {
          if (live) live.shutdownApproved = true;
          this.store.updateWorker(swarm.id, input.fromActor, { state: "stopped" });
        } else {
          // Worker declined shutdown (e.g. still finishing critical work); keep it active.
          this.store.updateWorker(swarm.id, input.fromActor, { state: "working" });
        }
      }
    }

    // 3. Resolve recipients and append messages + reactive wakeups.
    const recipients: string[] = [];
    if (input.toActor === "*") {
      for (const worker of this.store.listWorkers(swarm.id)) {
        if (worker.name === input.fromActor) continue;
        if (isActiveWorkerState(worker.state)) recipients.push(worker.name);
      }
    } else if (input.toActor === "lead") {
      recipients.push("lead");
    } else {
      const targetWorker = this.store.getWorker(swarm.id, input.toActor);
      if (!targetWorker) {
        return { ok: false, code: "SWARM_WORKER_NOT_FOUND", message: `Worker "${input.toActor}" not found.` };
      }
      recipients.push(targetWorker.name);
    }

    for (const recipient of recipients) {
      this.store.appendMessage({
        swarmId: swarm.id,
        fromActor: input.fromActor,
        toActor: recipient,
        kind,
        requestId,
        content: input.content,
        approved: input.approved,
      });

      if (recipient === "lead") {
        this.wakeup.enqueueWakeup({
          sourceId: `swarm:${swarm.id}:${input.fromActor}`,
          kind: "swarm",
          label: `[Swarm:${input.fromActor}] ${kind}${requestId ? ` (${requestId})` : ""}`,
          promptFragment: [
            `[Swarm Message from ${input.fromActor} (${kind}${requestId ? `, requestId=${requestId}` : ""})]`,
            clipText(input.content, 3000),
          ].join("\n"),
        });
      } else {
        this.scheduleWorkerRun(swarm.id, recipient);
      }
    }

    return {
      ok: true,
      data: Object.freeze({
        deliveredTo: Object.freeze(recipients),
        ...(requestId ? { requestId } : {}),
        ...(protocol ? { protocol } : {}),
      }),
    };
  }

  async requestShutdown(target?: string, reason = "Lead requested graceful shutdown."): Promise<SwarmResult<{ readonly requested: readonly string[] }>> {
    const swarm = this.getActiveSwarm();
    if (!swarm) {
      return { ok: false, code: "SWARM_NOT_ACTIVE", message: "No active swarm in this session." };
    }
    const targets = target && target !== "all"
      ? [target]
      : this.store.listWorkers(swarm.id).filter(w => isActiveWorkerState(w.state)).map(w => w.name);

    const requested: string[] = [];
    for (const name of targets) {
      const sent = this.sendMessage({
        fromActor: "lead",
        toActor: name,
        kind: "shutdown_request",
        content: reason,
      });
      if (!sent.ok && target && target !== "all") return sent;
      if (sent.ok) requested.push(name);
    }
    return { ok: true, data: Object.freeze({ requested: Object.freeze(requested) }) };
  }

  async killWorker(name: string): Promise<SwarmResult<SwarmWorkerRecord>> {
    const swarm = this.getActiveSwarm();
    if (!swarm) {
      return { ok: false, code: "SWARM_NOT_ACTIVE", message: "No active swarm in this session." };
    }
    const worker = this.store.getWorker(swarm.id, name);
    if (!worker) {
      return { ok: false, code: "SWARM_WORKER_NOT_FOUND", message: `Worker "${name}" not found.` };
    }
    await this.terminateLiveWorker(swarm.id, name);
    const updated = this.store.getWorker(swarm.id, name) ?? worker;
    return { ok: true, data: updated };
  }

  async mergeWorkerWorktree(
    name: string,
    options?: { readonly cleanup?: boolean; readonly commitMessage?: string },
  ): Promise<SwarmResult<{ readonly merged: boolean; readonly alreadyUpToDate: boolean; readonly cleanedUp: boolean; readonly mergeCommit?: string }>> {
    const swarm = this.getActiveSwarm();
    if (!swarm) {
      return { ok: false, code: "SWARM_NOT_ACTIVE", message: "No active swarm in this session." };
    }
    const worker = this.store.getWorker(swarm.id, name);
    if (!worker) {
      return { ok: false, code: "SWARM_WORKER_NOT_FOUND", message: `Worker "${name}" not found.` };
    }
    if (worker.state === "working" || worker.state === "starting") {
      return {
        ok: false,
        code: "SWARM_WORKER_BUSY",
        message: `Worker "${name}" is currently ${worker.state}. Wait for it to become idle or stop it before merging.`,
      };
    }
    if (!worker.worktreePath || !worker.worktreeBranch || !worker.worktreeBaseCommit || !worker.worktreeRepoRoot) {
      return {
        ok: false,
        code: "SWARM_WORKTREE_NOT_ATTACHED",
        message: `Worker "${name}" does not have an isolated worktree attached.`,
      };
    }
    if (!this.worktree) {
      return {
        ok: false,
        code: "SWARM_WORKTREE_UNAVAILABLE",
        message: "Host worktree service is unavailable.",
      };
    }
    const ref: HostWorktreeRef = {
      path: worker.worktreePath,
      branch: worker.worktreeBranch,
      baseBranch: worker.worktreeBaseBranch,
      baseCommit: worker.worktreeBaseCommit,
      repoRoot: worker.worktreeRepoRoot,
    };
    const merged = await this.worktree.merge(ref, options);
    if (merged.cleanedUp) {
      this.store.updateWorker(swarm.id, name, { clearWorktree: true });
    }
    return {
      ok: true,
      data: Object.freeze({
        merged: merged.merged,
        alreadyUpToDate: merged.alreadyUpToDate,
        cleanedUp: merged.cleanedUp,
        ...(merged.mergeCommit ? { mergeCommit: merged.mergeCommit } : {}),
      }),
    };
  }

  async closeSwarm(aborted = false): Promise<SwarmResult<SwarmRecord>> {
    const swarm = this.getActiveSwarm();
    if (!swarm) {
      return { ok: false, code: "SWARM_NOT_ACTIVE", message: "No active swarm in this session." };
    }
    const terminalStatus = aborted ? "aborted" : "completed";
    this.store.setSwarmStatus(swarm.id, "shutting_down");
    this.store.cancelPendingProtocols(swarm.id, `Swarm ${terminalStatus}`);

    const names = [...new Set([
      ...this.liveWorkers.keys(),
      ...this.store.listWorkers(swarm.id).filter(w => isActiveWorkerState(w.state)).map(w => w.name),
    ])];
    await Promise.allSettled(names.map(name => this.terminateLiveWorker(swarm.id, name)));

    const closed = this.store.setSwarmStatus(swarm.id, terminalStatus) ?? swarm;
    this.activeSwarmId = undefined;
    return { ok: true, data: closed };
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    const swarm = this.getActiveSwarm();
    if (swarm) {
      await this.closeSwarm(true).catch(() => undefined);
    } else {
      const liveNames = [...this.liveWorkers.keys()];
      await Promise.allSettled(liveNames.map(async name => {
        const live = this.liveWorkers.get(name);
        if (!live) return;
        live.closed = true;
        live.controller.abort();
        await live.activePromise?.catch(() => undefined);
        await live.handle?.close().catch(() => undefined);
        this.liveWorkers.delete(name);
      }));
    }
  }

  /**
   * Waits for all currently executing worker turns to settle (helper for deterministic tests).
   */
  async waitForIdle(timeoutMs = 10_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const busy = [...this.liveWorkers.values()].filter(w => w.running && w.activePromise);
      if (busy.length === 0) return;
      await Promise.race([
        Promise.allSettled(busy.map(w => w.activePromise)),
        new Promise(resolve => setTimeout(resolve, 25)),
      ]);
    }
  }

  private async terminateLiveWorker(swarmId: string, name: string): Promise<void> {
    const live = this.liveWorkers.get(name);
    if (live) {
      live.closed = true;
      live.controller.abort();
      await live.activePromise?.catch(() => undefined);
      const handle = live.handle;
      live.handle = undefined;
      this.liveWorkers.delete(name);
      if (handle) {
        await handle.close().catch(() => undefined);
      }
    }
    const record = this.store.getWorker(swarmId, name);
    if (record && isActiveWorkerState(record.state)) {
      this.store.updateWorker(swarmId, name, { state: "stopped" });
    }
  }

  private scheduleWorkerRun(swarmId: string, workerName: string): void {
    const live = this.liveWorkers.get(workerName);
    if (!live || live.closed || live.running || this.disposed) return;
    const worker = this.store.getWorker(swarmId, workerName);
    if (!worker || !isActiveWorkerState(worker.state)) return;

    live.running = true;
    const runPromise = this.driveWorker(swarmId, live).finally(() => {
      live.running = false;
      live.activePromise = undefined;
    });
    live.activePromise = runPromise;
  }

  private async driveWorker(swarmId: string, live: LiveWorker): Promise<void> {
    try {
      while (!live.closed && !this.disposed && !live.controller.signal.aborted) {
        const worker = this.store.getWorker(swarmId, live.name);
        const swarm = this.store.getSwarm(swarmId);
        if (!worker || !swarm || swarm.status !== "active" || !isActiveWorkerState(worker.state)) {
          break;
        }

        const unread = this.store.consumeUnreadMessages(swarmId, live.name);
        if (unread.length === 0) {
          break;
        }

        if (!live.handle) {
          live.handle = await this.agentFactory.spawnAgent({
            name: worker.name,
            cwd: worker.worktreePath ?? this.workspaceRoot,
            instructions: buildWorkerSystemInstructions(worker),
            modelId: worker.modelId,
            readOnly: worker.readOnly,
            extraTools: this.buildWorkerTools(worker.name),
            extraAdkPlugins: [
              createWorkerPlanGatePlugin(() => {
                const latest = this.store.getWorker(swarmId, live.name);
                return {
                  requirePlanApproval: latest?.requirePlanApproval ?? worker.requirePlanApproval,
                  planApproved: latest?.planApproved ?? worker.planApproved,
                  readOnly: latest?.readOnly ?? worker.readOnly,
                };
              }),
            ],
            maxModelCalls: live.maxModelCalls,
            maxToolCalls: live.maxToolCalls,
            timeoutMs: live.timeoutMs,
          });
        }

        this.store.updateWorker(swarmId, live.name, { state: "working" });
        const promptInput = formatIncomingMessages(unread);
        const result = await live.handle.prompt(promptInput, { signal: live.controller.signal });
        const summary = clipText(result.text || `Worker "${live.name}" finished turn (${result.status}).`, 2000);

        if (live.closed || live.controller.signal.aborted) {
          this.store.updateWorker(swarmId, live.name, {
            state: "stopped",
            incrementTurns: true,
            lastSummary: summary,
          });
          break;
        }

        if (result.status === "failed") {
          this.store.updateWorker(swarmId, live.name, {
            state: "failed",
            incrementTurns: true,
            lastSummary: summary,
          });
          this.wakeup.enqueueWakeup({
            sourceId: `swarm:${swarmId}:${live.name}:failed`,
            kind: "swarm",
            label: `[Swarm:${live.name}] failed`,
            promptFragment: `[Swarm Worker Failed: ${live.name}]\nStatus: ${result.status}\nSummary:\n${summary}`,
          });
          await this.closeHandleOnly(live);
          break;
        }

        const refreshed = this.store.getWorker(swarmId, live.name);
        if (live.shutdownApproved || refreshed?.state === "stopped" || refreshed?.autoShutdown) {
          this.store.updateWorker(swarmId, live.name, {
            state: "stopped",
            incrementTurns: true,
            lastSummary: summary,
          });
          this.store.appendMessage({
            swarmId,
            fromActor: live.name,
            toActor: "lead",
            kind: "idle_notification",
            content: summary,
          });
          this.wakeup.enqueueWakeup({
            sourceId: `swarm:${swarmId}:${live.name}:stopped`,
            kind: "swarm",
            label: `[Swarm:${live.name}] completed`,
            promptFragment: [
              `[Swarm Worker Completed: ${live.name}]`,
              `Role: ${refreshed?.role ?? worker.role} | Turns: ${(refreshed?.turnsCompleted ?? 0) + 1} | Status: ${result.status}`,
              `Summary:\n${summary}`,
            ].join("\n"),
          });
          await this.closeHandleOnly(live);
          break;
        }

        // Check if new messages arrived during this turn before going to zero-token sleep.
        const moreUnread = this.store.listMessages(swarmId).some(
          m => m.toActor === live.name && m.readAt === undefined,
        );
        if (moreUnread) {
          this.store.updateWorker(swarmId, live.name, {
            incrementTurns: true,
            lastSummary: summary,
          });
          continue;
        }

        this.store.updateWorker(swarmId, live.name, {
          state: "waiting",
          incrementTurns: true,
          lastSummary: summary,
        });
        this.store.appendMessage({
          swarmId,
          fromActor: live.name,
          toActor: "lead",
          kind: "idle_notification",
          content: summary,
        });
        this.wakeup.enqueueWakeup({
          sourceId: `swarm:${swarmId}:${live.name}:idle`,
          kind: "swarm",
          label: `[Swarm:${live.name}] waiting`,
          promptFragment: [
            `[Swarm Worker Idle: ${live.name}]`,
            `Role: ${refreshed?.role ?? worker.role} | Turns: ${(refreshed?.turnsCompleted ?? 0) + 1} | State: waiting (0-token sleep)`,
            `Summary:\n${summary}`,
          ].join("\n"),
        });
        break;
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      if (!live.closed && !live.controller.signal.aborted) {
        this.store.updateWorker(swarmId, live.name, {
          state: "failed",
          lastSummary: clipText(detail, 1000),
        });
        this.wakeup.enqueueWakeup({
          sourceId: `swarm:${swarmId}:${live.name}:error`,
          kind: "swarm",
          label: `[Swarm:${live.name}] error`,
          promptFragment: `[Swarm Worker Error: ${live.name}]\n${clipText(detail, 1000)}`,
        });
      } else {
        this.store.updateWorker(swarmId, live.name, { state: "stopped" });
      }
      await this.closeHandleOnly(live);
    }
  }

  private async closeHandleOnly(live: LiveWorker): Promise<void> {
    live.closed = true;
    const handle = live.handle;
    live.handle = undefined;
    this.liveWorkers.delete(live.name);
    if (handle) {
      await handle.close().catch(() => undefined);
    }
  }
}
