import { createTool, type Tool } from "@alpha/adk/core";
import type { PluginSlashCommand } from "@alpha/plugin-sdk";
import { z } from "zod";
import type { SwarmCoordinator } from "./coordinator";
import type { SwarmResult } from "./contracts";

function toJsonResult<T>(outcome: SwarmResult<T>): string {
  if (outcome.ok) {
    return JSON.stringify({ ok: true, data: outcome.data });
  }
  return JSON.stringify({ ok: false, code: outcome.code, message: outcome.message });
}

export const SWARM_LEAD_INSTRUCTIONS = [
  "## Subagents & Swarm (`agent` tool)",
  "You have a native `agent` tool backed by `@alpha/swarm` to automatically offload exploration, planning, parallel implementation, or multi-agent collaboration without requiring the user to manage setup.",
  "### When TO use `agent` proactively",
  "- **Protect main context from search noise**: broad codebase exploration, tracing architecture across many files, or digesting large test logs -> use `type='explore'` (read-only; launch multiple in parallel in one turn for independent areas).",
  "- **Clean-room planning or unbiased review**: architectural blueprints, trade-off analysis, or independent code review without bias from the ongoing thread -> use `type='plan'` or `type='explore'`.",
  "- **Parallel independent workstreams**: non-overlapping multi-file edits or test fixes -> launch `type='general'` in parallel (pass `isolation='worktree'` when multiple writers modify code concurrently).",
  "- **Multi-role Swarm collaboration**: when peers need shared tasks or direct P2P messaging (e.g. frontend + backend + QA), spawn named workers (`mode='worker', name='...'`) and coordinate with `alphacode swarm task|message|merge|mode|close` via `run_command`.",
  "### When NOT to use `agent`",
  "- Do NOT spawn an agent to read a known file path, search a single symbol, or perform a small 1-2 step edit—use `read_file`, `search`, and `edit_file` directly.",
  "- Do NOT delegate tasks that depend heavily on back-and-forth conversational continuity.",
  "- **Never duplicate work**: once you delegate a search or subtask to an agent, do not run the same search yourself.",
  "- **Self-contained prompts**: subagents do not see prior conversation history—include exact goals, file paths, constraints, and expected output format in `prompt`.",
  "- **Never poll**: background or worker agents automatically wake you on completion or incoming messages; end your turn or continue independent work.",
].join("\n");

export function createAgentTool(coordinator: SwarmCoordinator): Tool<unknown> {
  return createTool({
    name: "agent",
    effect: "read",
    description:
      "Spawn an isolated subagent or persistent swarm worker with its own clean context window. Choose type='explore' (fast read-only search/mapping), type='plan' (read-only architecture blueprint), or type='general' (full read/edit/command execution). Defaults to one-shot synchronous return; set background=true for async reactive wakeup, or mode='worker' with a name for a long-lived peer worker in a multi-agent swarm. Always write a complete, self-contained prompt—agents do not inherit conversation history.",
    input: z.strictObject({
      description: z.string().trim().min(1).max(160).describe("Short 3-5 word label describing this agent's task."),
      prompt: z.string().trim().min(1).max(12_000).describe("Complete, self-contained instructions including exact goals, paths, constraints, and expected output."),
      type: z.enum(["explore", "plan", "general"]).optional().describe("Agent profile: 'explore' (read-only search), 'plan' (read-only design), or 'general' (full read/edit/command; default)."),
      mode: z.enum(["once", "worker"]).optional().describe("'once' (default): finish and return summary; 'worker': persistent named swarm peer with mailbox & Task DAG."),
      name: z.string().trim().min(1).max(24).optional().describe("Unique lowercase worker name (required for multi-worker peer messaging; implies mode='worker')."),
      background: z.boolean().optional().describe("When true, returns immediately and wakes you automatically on completion."),
      isolation: z.enum(["inherit", "worktree"]).optional().describe("Use 'worktree' for parallel code writers to avoid file collisions."),
      requirePlanApproval: z.boolean().optional().describe("For worker mode: require Lead plan_approval_response before modifying files."),
      modelId: z.string().trim().min(1).max(128).optional().describe("Optional model override."),
      maxTurns: z.number().int().min(1).max(40).optional().describe("Maximum model turns for this agent."),
    }),
    async execute(args, ctx) {
      const agentType = args.type ?? "general";
      const isWorker = args.mode === "worker" || Boolean(args.name);
      if (isWorker || args.background) {
        const autoName = args.name
          ?? `${agentType}-${Math.random().toString(36).slice(2, 6)}`;
        const spawned = await coordinator.spawnWorker({
          name: autoName,
          type: agentType,
          brief: args.prompt,
          autoShutdown: !isWorker,
          workspace: args.isolation,
          requirePlanApproval: args.requirePlanApproval,
          modelId: args.modelId,
          maxModelCalls: args.maxTurns,
        });
        if (!spawned.ok) return toJsonResult(spawned);
        return JSON.stringify({
          ok: true,
          data: {
            background: true,
            mode: isWorker ? "worker" : "once",
            name: spawned.data.name,
            type: agentType,
            description: args.description,
            state: spawned.data.state,
            ...(spawned.data.worktreeBranch ? { worktreeBranch: spawned.data.worktreeBranch } : {}),
            hint: isWorker
              ? `Worker "${spawned.data.name}" started. It will wake you automatically on messages or completion; use \`alphacode swarm message --to ${spawned.data.name} ...\` to communicate.`
              : `Background ${agentType} agent "${spawned.data.name}" started. End your turn or continue independent work—the system will wake you automatically when it finishes.`,
          },
        });
      }

      return toJsonResult(await coordinator.runOnceAgent({
        description: args.description,
        prompt: args.prompt,
        type: agentType,
        modelId: args.modelId,
        workspace: args.isolation,
        maxModelCalls: args.maxTurns,
        signal: ctx.signal,
      }));
    },
  });
}

export function createSwarmControlTool(coordinator: SwarmCoordinator): Tool<unknown> {
  return createTool({
    name: "swarm_control",
    effect: "write",
    description:
      "Lead control-plane tool for session swarms: start a swarm, spawn one or sharded concurrent workers (supports N=1 readOnly+autoShutdown or parallel worktree workers), toggle delegate mode, inspect status, request graceful shutdown, kill workers, merge a worker worktree, or close the swarm. Non-blocking: workers wake you automatically when done.",
    input: z.strictObject({
      action: z.enum(["start", "set_mode", "spawn", "status", "shutdown", "kill", "merge_worktree", "close"]),
      title: z.string().trim().min(1).max(160).optional(),
      leadMode: z.enum(["normal", "delegate"]).optional(),
      maxWorkers: z.number().int().min(1).max(16).optional(),
      name: z.string().trim().min(1).max(24).optional(),
      role: z.string().trim().min(1).max(64).optional(),
      brief: z.string().trim().min(1).max(12_000).optional(),
      tasks: z.array(z.string().trim().min(1).max(4000)).min(1).max(8).optional(),
      modelId: z.string().trim().min(1).max(128).optional(),
      readOnly: z.boolean().optional(),
      autoShutdown: z.boolean().optional(),
      requirePlanApproval: z.boolean().optional(),
      workspace: z.enum(["inherit", "worktree"]).optional(),
      maxModelCalls: z.number().int().min(1).max(40).optional(),
      maxToolCalls: z.number().int().min(1).max(200).optional(),
      reason: z.string().trim().max(500).optional(),
      cleanup: z.boolean().optional(),
      commitMessage: z.string().trim().max(240).optional(),
      aborted: z.boolean().optional(),
    }),
    async execute(args) {
      switch (args.action) {
        case "start":
          return toJsonResult(coordinator.startSwarm({
            title: args.title ?? "Session Swarm",
            leadMode: args.leadMode,
            maxWorkers: args.maxWorkers,
          }));
        case "set_mode":
          if (!args.leadMode) {
            return JSON.stringify({ ok: false, code: "SWARM_INVALID_NAME", message: "set_mode requires leadMode ('normal' | 'delegate')." });
          }
          return toJsonResult(coordinator.setLeadMode(args.leadMode));
        case "status":
          return toJsonResult(coordinator.getStatus());
        case "spawn": {
          if (!args.name || !args.brief) {
            return JSON.stringify({ ok: false, code: "SWARM_INVALID_NAME", message: "spawn requires both name and brief." });
          }
          if (args.tasks && args.tasks.length > 0) {
            const spawned = [];
            for (let i = 0; i < args.tasks.length; i++) {
              const shardName = `${args.name}-${i + 1}`;
              const outcome = await coordinator.spawnWorker({
                name: shardName,
                role: args.role,
                brief: `${args.brief}\n\n[Assigned Slice ${i + 1}/${args.tasks.length}]\n${args.tasks[i]}`,
                modelId: args.modelId,
                readOnly: args.readOnly,
                autoShutdown: args.autoShutdown,
                requirePlanApproval: args.requirePlanApproval,
                workspace: args.workspace,
                maxModelCalls: args.maxModelCalls,
                maxToolCalls: args.maxToolCalls,
              });
              if (!outcome.ok) return toJsonResult(outcome);
              spawned.push(outcome.data);
            }
            return JSON.stringify({ ok: true, data: { workers: spawned } });
          }
          return toJsonResult(await coordinator.spawnWorker({
            name: args.name,
            role: args.role,
            brief: args.brief,
            modelId: args.modelId,
            readOnly: args.readOnly,
            autoShutdown: args.autoShutdown,
            requirePlanApproval: args.requirePlanApproval,
            workspace: args.workspace,
            maxModelCalls: args.maxModelCalls,
            maxToolCalls: args.maxToolCalls,
          }));
        }
        case "shutdown":
          return toJsonResult(await coordinator.requestShutdown(args.name, args.reason));
        case "kill":
          if (!args.name) {
            return JSON.stringify({ ok: false, code: "SWARM_INVALID_NAME", message: "kill requires worker name." });
          }
          return toJsonResult(await coordinator.killWorker(args.name));
        case "merge_worktree":
          if (!args.name) {
            return JSON.stringify({ ok: false, code: "SWARM_INVALID_NAME", message: "merge_worktree requires worker name." });
          }
          return toJsonResult(await coordinator.mergeWorkerWorktree(args.name, {
            cleanup: args.cleanup,
            commitMessage: args.commitMessage,
          }));
        case "close":
          return toJsonResult(await coordinator.closeSwarm(Boolean(args.aborted)));
      }
    },
  });
}

export function createSwarmTaskTool(coordinator: SwarmCoordinator, actorName: string): Tool<unknown> {
  return createTool({
    name: "swarm_task",
    effect: "write",
    description:
      "Interact with the shared Swarm Task DAG: create tasks with optional blockedBy prerequisites (cycle-checked), list/get tasks, atomically claim the next unblocked pending task, or update task status/resultSummary (completing a task automatically unblocks downstream tasks).",
    input: z.strictObject({
      action: z.enum(["create", "list", "get", "claim", "update"]),
      taskId: z.string().trim().min(1).max(48).optional(),
      title: z.string().trim().min(1).max(200).optional(),
      description: z.string().trim().max(4000).optional(),
      blockedBy: z.array(z.string().trim().min(1).max(48)).max(16).optional(),
      status: z.enum(["pending", "blocked", "in_progress", "completed", "cancelled"]).optional(),
      resultSummary: z.string().trim().max(4000).optional(),
    }),
    execute(args) {
      switch (args.action) {
        case "create":
          if (!args.title) {
            return JSON.stringify({ ok: false, code: "SWARM_TASK_INVALID_TRANSITION", message: "create requires title." });
          }
          return toJsonResult(coordinator.createTask({
            id: args.taskId,
            title: args.title,
            description: args.description,
            blockedBy: args.blockedBy,
          }));
        case "list":
          return toJsonResult(coordinator.listTasks());
        case "get":
          if (!args.taskId) {
            return JSON.stringify({ ok: false, code: "SWARM_TASK_NOT_FOUND", message: "get requires taskId." });
          }
          return toJsonResult(coordinator.getTask(args.taskId));
        case "claim":
          return toJsonResult(coordinator.claimTask(actorName, args.taskId));
        case "update":
          if (!args.taskId) {
            return JSON.stringify({ ok: false, code: "SWARM_TASK_NOT_FOUND", message: "update requires taskId." });
          }
          return toJsonResult(coordinator.updateTask({
            taskId: args.taskId,
            status: args.status,
            resultSummary: args.resultSummary,
            blockedBy: args.blockedBy,
          }));
      }
    },
  });
}

export function createSwarmMessageTool(coordinator: SwarmCoordinator, actorName: string): Tool<unknown> {
  return createTool({
    name: "swarm_message",
    effect: "write",
    description:
      "Send an asynchronous direct message, broadcast ('*'), or structured protocol message (plan_approval_request/response, shutdown_request/response) to a peer worker or 'lead'. Wakes waiting recipients immediately.",
    input: z.strictObject({
      to: z.string().trim().min(1).max(32),
      content: z.string().trim().min(1).max(8000),
      kind: z.enum([
        "message",
        "broadcast",
        "plan_approval_request",
        "plan_approval_response",
        "shutdown_request",
        "shutdown_response",
      ]).optional(),
      requestId: z.string().trim().min(1).max(64).optional(),
      approved: z.boolean().optional(),
    }),
    execute(args) {
      return toJsonResult(coordinator.sendMessage({
        fromActor: actorName,
        toActor: args.to,
        kind: args.kind,
        content: args.content,
        requestId: args.requestId,
        approved: args.approved,
      }));
    },
  });
}

export function createSwarmSlashCommand(coordinator: SwarmCoordinator): PluginSlashCommand {
  return {
    name: "swarm",
    description: "Inspect or control the active session Swarm (status | delegate on|off | stop [worker|all])",
    argumentHint: "status | delegate on|off | stop [worker|all]",
    async execute(rawArgs) {
      const tokens = rawArgs.trim().split(/\s+/).filter(Boolean);
      const sub = (tokens[0] ?? "status").toLowerCase();

      if (sub === "status") {
        const status = coordinator.getStatus();
        if (!status.ok) {
          return { text: "No active swarm in this session." };
        }
        const { swarm, workers, tasks, pendingProtocols } = status.data;
        const lines = [
          `Swarm: ${swarm.title} (${swarm.id})`,
          `Status: ${swarm.status} | Lead mode: ${swarm.leadMode} | Max workers: ${swarm.maxWorkers}`,
          `Workers (${workers.length}):`,
          ...(workers.length === 0
            ? ["  (none)"]
            : workers.map(w => `  - ${w.name} [${w.role}] state=${w.state} turns=${w.turnsCompleted}${w.workspaceMode === "worktree" ? ` branch=${w.worktreeBranch ?? "cleaned"}` : ""}`)),
          `Tasks (${tasks.length}):`,
          ...(tasks.length === 0
            ? ["  (none)"]
            : tasks.map(t => `  - ${t.id} [${t.status}] ${t.title}${t.ownerWorker ? ` (owner=${t.ownerWorker})` : ""}${t.blockedBy.length ? ` blockedBy=${t.blockedBy.join(",")}` : ""}`)),
          ...(pendingProtocols.length > 0
            ? [`Pending protocols (${pendingProtocols.length}):`, ...pendingProtocols.map(p => `  - ${p.requestId} ${p.kind} ${p.sender} -> ${p.target}`)]
            : []),
        ];
        return { text: lines.join("\n") };
      }

      if (sub === "delegate") {
        const toggle = (tokens[1] ?? "").toLowerCase();
        if (toggle !== "on" && toggle !== "off") {
          return { text: "Usage: /swarm delegate on|off", isError: true };
        }
        const res = coordinator.setLeadMode(toggle === "on" ? "delegate" : "normal");
        if (!res.ok) return { text: res.message, isError: true };
        return { text: `Swarm lead mode set to "${res.data.leadMode}".` };
      }

      if (sub === "stop") {
        const target = tokens[1];
        if (!target || target === "all") {
          const closed = await coordinator.closeSwarm(true);
          if (!closed.ok) return { text: closed.message, isError: true };
          return { text: `Swarm "${closed.data.title}" (${closed.data.id}) stopped.` };
        }
        const killed = await coordinator.killWorker(target);
        if (!killed.ok) return { text: killed.message, isError: true };
        return { text: `Worker "${target}" stopped.` };
      }

      return {
        text: "",
        passthrough: true,
      };
    },
  };
}
