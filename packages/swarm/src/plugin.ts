import {
  PLUGIN_API_VERSION,
  defineRuntimePlugin,
  type HostAgentFactoryService,
  type HostWakeupService,
  type HostWorktreeService,
  type PluginManifest,
  type RuntimePluginDefinition,
} from "@alpha/plugin-sdk";
import { createSwarmCommandInterceptor } from "./cli";
import { SwarmCoordinator, createLeadDelegateGuardPlugin } from "./coordinator";
import { SwarmStore } from "./store";
import {
  SWARM_LEAD_INSTRUCTIONS,
  createAgentTool,
  createSwarmControlTool,
  createSwarmMessageTool,
  createSwarmSlashCommand,
  createSwarmTaskTool,
} from "./tools";

export const SWARM_PLUGIN_ID = "@alpha/swarm" as const;

export const SWARM_PLUGIN_MANIFEST: PluginManifest = Object.freeze({
  id: SWARM_PLUGIN_ID,
  version: "0.1.0",
  apiVersion: PLUGIN_API_VERSION,
  displayName: "Swarm Orchestrator",
  description:
    "Unified session-scoped multi-agent Swarm plugin (N=1 lightweight exploration to concurrent Actor + Mailbox + Task DAG collaboration).",
  capabilities: Object.freeze([
    "agent.tools",
    "agent.hooks",
    "agent.instructions",
    "agent.commands",
    "agent.services",
  ] as const),
  provides: Object.freeze(["@alpha/swarm#runtime"]),
  requires: Object.freeze([
    "@alpha/plugin-host#wakeup",
    "@alpha/plugin-host#agentFactory",
  ]),
  optionalServices: Object.freeze([
    "@alpha/plugin-host#worktree",
    "@alpha/artifact#store",
  ]),
  contributes: Object.freeze({}),
});

export interface SwarmPluginConfig {
  readonly maxWorkers?: number;
  readonly databasePath?: string;
  /** Optional: also register direct swarm_* tools on the Lead agent (default: false; uses `alphacode swarm` command interceptor to keep the default tool surface lean). */
  readonly registerLeadTools?: boolean;
}

export function createSwarmPlugin(options: {
  readonly databasePath?: string;
  readonly registerLeadTools?: boolean;
} = {}): RuntimePluginDefinition<SwarmPluginConfig> {
  return defineRuntimePlugin<SwarmPluginConfig>({
    id: SWARM_PLUGIN_ID,
    apiVersion: PLUGIN_API_VERSION,
    displayName: SWARM_PLUGIN_MANIFEST.displayName,
    description: SWARM_PLUGIN_MANIFEST.description,
    capabilities: SWARM_PLUGIN_MANIFEST.capabilities,
    provides: SWARM_PLUGIN_MANIFEST.provides,
    requires: SWARM_PLUGIN_MANIFEST.requires,
    optionalServices: SWARM_PLUGIN_MANIFEST.optionalServices,
    setup(ctx) {
      const wakeup = ctx.getService("@alpha/plugin-host#wakeup") as HostWakeupService | undefined;
      const agentFactory = ctx.getService("@alpha/plugin-host#agentFactory") as HostAgentFactoryService | undefined;
      const worktree = ctx.getService("@alpha/plugin-host#worktree") as HostWorktreeService | undefined;
      if (!wakeup || !agentFactory) {
        throw new Error("Missing required host services (@alpha/plugin-host#wakeup and @alpha/plugin-host#agentFactory).");
      }

      const dbPath = options.databasePath
        ?? (typeof ctx.config.databasePath === "string" && ctx.config.databasePath.trim()
          ? ctx.config.databasePath
          : ctx.storagePath("swarms.db"));
      const store = new SwarmStore(dbPath);
      const coordinator = new SwarmCoordinator({
        sessionId: ctx.sessionId,
        workspaceRoot: ctx.workspaceRoot,
        store,
        wakeup,
        agentFactory,
        worktree,
        defaultMaxWorkers: typeof ctx.config.maxWorkers === "number" ? ctx.config.maxWorkers : undefined,
        buildWorkerTools(workerName) {
          return [
            createSwarmTaskTool(coordinator, workerName),
            createSwarmMessageTool(coordinator, workerName),
          ];
        },
      });

      ctx.addTool(createAgentTool(coordinator));
      ctx.addCommandInterceptor("swarm", createSwarmCommandInterceptor(coordinator));
      if (options.registerLeadTools || ctx.config.registerLeadTools === true) {
        ctx.addTool(createSwarmControlTool(coordinator));
        ctx.addTool(createSwarmTaskTool(coordinator, "lead"));
        ctx.addTool(createSwarmMessageTool(coordinator, "lead"));
      }
      ctx.addSlashCommand(createSwarmSlashCommand(coordinator));
      ctx.addInstructions(SWARM_LEAD_INSTRUCTIONS);
      ctx.addAdkPlugin(createLeadDelegateGuardPlugin(() => coordinator.getLeadGuardState()));
      ctx.provideService("@alpha/swarm#runtime", coordinator);

      ctx.onDispose(async () => {
        try {
          await coordinator.dispose();
        } finally {
          store.close();
        }
      });
    },
  });
}
