import { realpath } from "node:fs/promises";
import type { Message, ModelContextProvider, Plugin } from "@alpha/adk/core";
import type { ArtifactStore, ContextReader } from "@alpha/artifact";
import { createSqliteArtifactStore } from "@alpha/artifact/sqlite";
import {
  CODING_TOOL_PLUGIN_IDS,
  CODING_TOOL_PLUGIN_MANIFESTS,
  createCodingToolPluginEntries,
  type CodingContext,
} from "@alpha/coding-agent";
import { createContextManager, createContextReader, type ContextBeforeCompactEvent, type ContextEvent } from "@alpha/context";
import { createSqliteContextStore } from "@alpha/context/sqlite";
import { createMemoryPlugin, type MemoryPluginHandle, type MemoryScope, type MemoryWriteMode } from "@alpha/memory";
import {
  PLUGIN_API_VERSION,
  defineRuntimePlugin,
  type HostAgentFactoryService,
  type HostWakeupService,
  type HostWorktreeService,
  type PluginDiagnostic,
  type PluginManifest,
} from "@alpha/plugin-sdk";
import { SWARM_PLUGIN_MANIFEST, createSwarmPlugin } from "@alpha/swarm";
import {
  computeProjectPluginsDigest,
  createRuntimePluginHost,
  defaultPluginDataDir,
  discoverInstalledPlugins,
  type RuntimePluginEntry,
  type RuntimePluginHost,
} from "@alpha/plugin-host";
import type { SessionStore } from "@alpha/session";
import type { LanguageModel } from "@alpha/provider";
import type { AppConfig } from "../config";
import {
  defaultPluginsSettings,
  defaultSkillsSettings,
  globalConfigDirectory,
  readGlobalDefaults,
  type PluginsSettings,
} from "../global-config";
import type { MemoryModelConnection, MemoryService } from "../memory/service";
import type { UploadStore } from "../uploads";
import { fileInputReferences } from "./artifact-context";
import { createUnifiedUiTool, UNIFIED_UI_INSTRUCTIONS } from "./ui-tool";
import { isProjectTrusted } from "./skills";

export interface ContextEventsService {
  onBeforeCompact(listener: (event: ContextBeforeCompactEvent) => void): () => void;
  persist(history: readonly Message[]): Promise<void>;
  load(): Promise<void>;
  setContextWindow(contextWindow: number | undefined): void;
  setMaxOutputTokens(maxOutputTokens: number | undefined): void;
  readonly manager: ReturnType<typeof createContextManager>;
}

export interface MemoryRuntimeOutput {
  handle?: MemoryPluginHandle<CodingContext<undefined>>;
  writeMode: MemoryWriteMode;
  primaryScope?: MemoryScope;
}

const DEFAULT_CODING_TOOL_PLUGIN_IDS = new Set<string>([
  CODING_TOOL_PLUGIN_IDS.read,
  CODING_TOOL_PLUGIN_IDS.search,
  CODING_TOOL_PLUGIN_IDS.edit,
  CODING_TOOL_PLUGIN_IDS.bash,
]);

export const OFFICIAL_BUILTIN_MANIFESTS: readonly PluginManifest[] = Object.freeze([
  ...CODING_TOOL_PLUGIN_MANIFESTS.filter(m => DEFAULT_CODING_TOOL_PLUGIN_IDS.has(m.id)),
  Object.freeze<PluginManifest>({
    id: "@alpha/artifact",
    version: "0.1.0",
    apiVersion: PLUGIN_API_VERSION,
    displayName: "Artifact Store",
    description: "Immutable session-scoped SHA-256 artifact storage for large command logs and file snapshots.",
    capabilities: Object.freeze(["agent.services"] as const),
    provides: Object.freeze(["@alpha/artifact#store"]),
    requires: Object.freeze([]),
    optionalServices: Object.freeze([]),
    contributes: Object.freeze({}),
  }),
  Object.freeze<PluginManifest>({
    id: "@alpha/context",
    version: "0.1.0",
    apiVersion: PLUGIN_API_VERSION,
    displayName: "Context Manager",
    description: "Token budgeting, zero-cost micro-pruning, and structured compaction checkpoints.",
    capabilities: Object.freeze(["agent.context", "agent.services"] as const),
    slot: "kernel.modelContext",
    provides: Object.freeze(["@alpha/context#events", "@alpha/context#reader"]),
    requires: Object.freeze([]),
    optionalServices: Object.freeze(["@alpha/artifact#store"]),
    contributes: Object.freeze({}),
  }),
  Object.freeze<PluginManifest>({
    id: "@alpha/memory",
    version: "0.1.0",
    apiVersion: PLUGIN_API_VERSION,
    displayName: "Long-Term Memory",
    description: "Claude Code style file-based auto-memory index injection and pre-compaction extraction.",
    capabilities: Object.freeze(["agent.hooks", "agent.services"] as const),
    provides: Object.freeze(["@alpha/memory#service"]),
    requires: Object.freeze([]),
    optionalServices: Object.freeze(["@alpha/context#events"]),
    contributes: Object.freeze({}),
  }),
  Object.freeze<PluginManifest>({
    id: "@alpha/ui",
    version: "0.1.0",
    apiVersion: PLUGIN_API_VERSION,
    displayName: "Interactive UI",
    description: "Unified interactive UI tool (IUI component docs/validation and sandboxed HTML preview/render).",
    capabilities: Object.freeze(["agent.tools", "agent.instructions"] as const),
    provides: Object.freeze([]),
    requires: Object.freeze([]),
    optionalServices: Object.freeze(["@alpha/artifact#store"]),
    contributes: Object.freeze({}),
  }),
  Object.freeze<PluginManifest>({
    id: "@alpha/plugin-host",
    version: "0.1.0",
    apiVersion: PLUGIN_API_VERSION,
    displayName: "Host Runtime Services",
    description: "Thin host service bridge exposing reactive wakeup, managed child agent spawning, and git worktrees to plugins.",
    capabilities: Object.freeze(["agent.services"] as const),
    provides: Object.freeze([
      "@alpha/plugin-host#wakeup",
      "@alpha/plugin-host#agentFactory",
      "@alpha/plugin-host#worktree",
    ]),
    requires: Object.freeze([]),
    optionalServices: Object.freeze([]),
    contributes: Object.freeze({}),
  }),
  SWARM_PLUGIN_MANIFEST,
]);

export interface BuiltinPluginsBuildOptions {
  readonly cwd: string;
  readonly namespace: string;
  readonly sessionId: string;
  readonly databasePath: string;
  readonly contextWindow?: number;
  readonly maxOutputTokens?: number;
  readonly autoCompact?: boolean;
  readonly savedSession: boolean;
  readonly getMessages: () => readonly Message[];
  readonly onContextEvent: (event: ContextEvent) => void;
  readonly uploads: UploadStore;
  readonly uploadScope: string;
  readonly sessionStore: SessionStore;
  readonly memory?: {
    readonly service: MemoryService;
    readonly enabled?: boolean;
    readonly readScopes?: readonly MemoryScope[];
    readonly writeScope?: MemoryScope;
    readonly writableScopes?: readonly MemoryScope[];
    readonly writeMode?: MemoryWriteMode;
    readonly getActiveModel: () => LanguageModel | undefined;
    readonly connection: MemoryModelConnection;
  };
  readonly onMemoryReady?: (output: MemoryRuntimeOutput) => void;
  readonly includeHtmlPreviewInstructions?: boolean;
  readonly includeBackgroundTasks?: boolean;
  readonly includeMonitor?: boolean;
  readonly hostServices?: {
    readonly wakeup: HostWakeupService;
    readonly agentFactory: HostAgentFactoryService;
    readonly worktree?: HostWorktreeService;
  };
}

export function createBuiltinRuntimePlugins(options: BuiltinPluginsBuildOptions): readonly RuntimePluginEntry[] {
  const manifestById = new Map(OFFICIAL_BUILTIN_MANIFESTS.map(m => [m.id, m]));
  const getManifest = (id: string): PluginManifest => {
    const found = manifestById.get(id);
    if (!found) throw new Error(`Missing builtin manifest: ${id}`);
    return found;
  };

  const artifactEntry: RuntimePluginEntry = {
    source: "builtin",
    manifest: getManifest("@alpha/artifact"),
    definition: defineRuntimePlugin({
      id: "@alpha/artifact",
      apiVersion: PLUGIN_API_VERSION,
      setup(ctx) {
        const store = createSqliteArtifactStore(`${options.databasePath}.artifacts.db`);
        ctx.provideService("@alpha/artifact#store", store);
        ctx.onDispose(() => {
          store.close();
        });
      },
    }),
  };

  const contextEntry: RuntimePluginEntry = {
    source: "builtin",
    manifest: getManifest("@alpha/context"),
    definition: defineRuntimePlugin({
      id: "@alpha/context",
      apiVersion: PLUGIN_API_VERSION,
      slot: "kernel.modelContext",
      async setup(ctx) {
        const artifacts = ctx.getService("@alpha/artifact#store") as ArtifactStore | undefined;
        let contextStore: ReturnType<typeof createSqliteContextStore> | undefined;
        try {
          contextStore = createSqliteContextStore(`${options.databasePath}.context.db`);
        } catch {
          // Derived checkpoints may remain in memory.
        }
        const beforeCompactListeners = new Set<(event: ContextBeforeCompactEvent) => void>();
        const manager = createContextManager({
          namespace: options.namespace,
          sessionId: options.sessionId,
          contextWindow: options.contextWindow,
          maxOutputTokens: options.maxOutputTokens,
          auto: options.autoCompact,
          store: contextStore,
          ...(artifacts ? { toolInputReferences: fileInputReferences(artifacts, { namespace: options.namespace, sessionId: options.sessionId }) } : {}),
          onBeforeCompact(event) {
            for (const listener of beforeCompactListeners) {
              try { listener(event); } catch { /* Best-effort pre-compaction observers never block compaction. */ }
            }
          },
          onEvent: options.onContextEvent,
        });
        if (options.savedSession) {
          await manager.load();
        }
        const eventsService: ContextEventsService = {
          onBeforeCompact(listener) {
            beforeCompactListeners.add(listener);
            return () => { beforeCompactListeners.delete(listener); };
          },
          persist: history => manager.persist(history),
          load: () => manager.load(),
          setContextWindow: contextWindow => manager.setContextWindow(contextWindow),
          setMaxOutputTokens: maxOutputTokens => manager.setMaxOutputTokens(maxOutputTokens),
          manager,
        };
        ctx.provideService("@alpha/context#events", eventsService);
        if (artifacts) {
          const reader: ContextReader = createContextReader({
            scope: { namespace: options.namespace, sessionId: options.sessionId },
            artifacts,
            messages: options.getMessages,
          });
          ctx.provideService("@alpha/context#reader", reader);
        }
        // Only register on the singleton slot if this plugin is the active slot owner.
        // If another plugin owns kernel.modelContext, provideModelContext throws PLUGIN_SLOT_CONFLICT;
        // detect cleanly by catching only slot conflict when shadowed.
        try {
          const adkPlugin = manager.plugin<CodingContext<undefined>>();
          let provider: ModelContextProvider | undefined;
          const noop = () => undefined;
          adkPlugin.setup({
            provideModel: noop,
            provideRunBoundary: noop,
            provideModelContext(p) { provider = p; },
            addTool: noop,
            hook: noop,
            observe: noop,
          });
          if (provider) {
            ctx.provideModelContext(provider);
          }
        } catch (error) {
          if (!(error instanceof Error && "code" in error && (error as { code?: string }).code === "PLUGIN_SLOT_CONFLICT")) {
            throw error;
          }
        }
        ctx.onDispose(() => {
          beforeCompactListeners.clear();
          contextStore?.close();
        });
      },
    }),
  };

  const memoryEntry: RuntimePluginEntry = {
    source: "builtin",
    manifest: getManifest("@alpha/memory"),
    definition: defineRuntimePlugin({
      id: "@alpha/memory",
      apiVersion: PLUGIN_API_VERSION,
      async setup(ctx) {
        const memoryCfg = options.memory;
        const memoryActive = Boolean(
          memoryCfg
          && memoryCfg.enabled !== false
          && (memoryCfg.enabled === true || await memoryCfg.service.isEnabled()),
        );
        if (!memoryActive || !memoryCfg) return;

        const memSettings = await memoryCfg.service.getSettings();
        const projectScope: MemoryScope = { type: "project", id: options.namespace };
        const userScope: MemoryScope = { type: "user", id: "default" };
        const readScopes = memoryCfg.readScopes ?? [userScope, projectScope];
        const writableScopes = memoryCfg.writableScopes ?? [projectScope, userScope];
        const writeMode: MemoryWriteMode = memoryCfg.writeMode ?? "direct";
        const primaryScope = memoryCfg.writeScope ?? projectScope;
        const handle = createMemoryPlugin<CodingContext<undefined>>({
          store: memoryCfg.service.store,
          readScopes,
          writeScope: primaryScope,
          writableScopes,
          writeMode,
          maxIndexLines: memSettings.maxIndexLines,
          maxIndexBytes: memSettings.maxIndexBytes,
        });

        ctx.addAdkPlugin(handle.plugin);
        ctx.provideService("@alpha/memory#service", { handle, writeMode, primaryScope });
        options.onMemoryReady?.({ handle, writeMode, primaryScope });

        // Optionally subscribe to @alpha/context pre-compaction events for background extraction.
        const contextEvents = ctx.getService("@alpha/context#events") as ContextEventsService | undefined;
        if (contextEvents) {
          const unsub = contextEvents.onBeforeCompact(event => {
            const activeModel = memoryCfg.getActiveModel();
            if (writeMode === "direct" && activeModel) {
              memoryCfg.service.scheduleExtract({
                scope: primaryScope,
                sessionKey: `${options.namespace}:${options.sessionId}:compact:${event.cutoff}`,
                sessionRevision: event.cutoff,
                messages: event.messages,
                alreadyWroteInRun: false,
                model: activeModel,
                connection: memoryCfg.connection,
              });
            }
          });
          ctx.onDispose(unsub);
        }
      },
    }),
  };

  const uiEntry: RuntimePluginEntry = {
    source: "builtin",
    manifest: getManifest("@alpha/ui"),
    definition: defineRuntimePlugin({
      id: "@alpha/ui",
      apiVersion: PLUGIN_API_VERSION,
      setup(ctx) {
        const artifacts = ctx.getService("@alpha/artifact#store") as ArtifactStore | undefined;
        const tool = createUnifiedUiTool({
          ...(artifacts
            ? {
              htmlPreview: {
                cwd: options.cwd,
                artifactStore: artifacts,
                scope: { namespace: options.namespace, sessionId: options.sessionId },
                uploads: options.uploads,
                uploadScope: options.uploadScope,
              },
            }
            : {}),
        });
        ctx.addTool(tool);
        ctx.addInstructions(UNIFIED_UI_INSTRUCTIONS);
      },
    }),
  };

  const codingToolEntries = createCodingToolPluginEntries({
    includeBackgroundTasks: options.includeBackgroundTasks === true,
    includeMonitor: options.includeMonitor === true,
    includeSkills: false,
  }).filter(entry => DEFAULT_CODING_TOOL_PLUGIN_IDS.has(entry.manifest.id));

  const hostServices = options.hostServices;
  const hostServicesEntry: RuntimePluginEntry | undefined = hostServices
    ? {
      source: "builtin",
      manifest: getManifest("@alpha/plugin-host"),
      definition: defineRuntimePlugin({
        id: "@alpha/plugin-host",
        apiVersion: PLUGIN_API_VERSION,
        capabilities: ["agent.services"],
        provides: [
          "@alpha/plugin-host#wakeup",
          "@alpha/plugin-host#agentFactory",
          ...(hostServices.worktree ? ["@alpha/plugin-host#worktree"] : []),
        ],
        setup(ctx) {
          ctx.provideService("@alpha/plugin-host#wakeup", hostServices.wakeup);
          ctx.provideService("@alpha/plugin-host#agentFactory", hostServices.agentFactory);
          if (hostServices.worktree) {
            ctx.provideService("@alpha/plugin-host#worktree", hostServices.worktree);
          }
        },
      }),
    }
    : undefined;

  const swarmEntry: RuntimePluginEntry | undefined = options.hostServices
    ? {
      source: "builtin",
      manifest: SWARM_PLUGIN_MANIFEST,
      definition: createSwarmPlugin(),
    }
    : undefined;

  return Object.freeze([
    ...codingToolEntries,
    artifactEntry,
    contextEntry,
    memoryEntry,
    uiEntry,
    ...(hostServicesEntry ? [hostServicesEntry] : []),
    ...(swarmEntry ? [swarmEntry] : []),
  ]);
}

function lookupTrustedDigest(
  digests: Readonly<Record<string, string>>,
  canonicalProjectRoot: string,
): string | undefined {
  if (digests[canonicalProjectRoot]) return digests[canonicalProjectRoot];
  if (process.platform === "win32") {
    const lower = canonicalProjectRoot.toLowerCase();
    for (const [k, v] of Object.entries(digests)) {
      if (k.toLowerCase() === lower) return v;
    }
  }
  return undefined;
}

export async function resolvePluginsSettings(
  config: Pick<AppConfig, "configDirectory" | "plugins">,
): Promise<PluginsSettings> {
  if (config.plugins) return config.plugins;
  const configDir = config.configDirectory ?? globalConfigDirectory();
  const defaults = await readGlobalDefaults(configDir).catch(() => undefined);
  return defaults?.plugins ?? defaultPluginsSettings;
}

export async function loadRuntimePluginHost(options: {
  readonly config: AppConfig;
  readonly cwd: string;
  readonly sessionId: string;
  readonly namespace: string;
  readonly builtins: readonly RuntimePluginEntry[];
  readonly cacheBust?: string;
}): Promise<{ readonly host: RuntimePluginHost; readonly discoveryDiagnostics: readonly PluginDiagnostic[] }> {
  const configDir = options.config.configDirectory ?? globalConfigDirectory();
  const skillsSettings = options.config.skills ?? defaultSkillsSettings;
  const trustTarget = options.config.projectRoot ?? options.cwd;
  const [pluginSettings, canonicalProject] = await Promise.all([
    resolvePluginsSettings(options.config),
    realpath(trustTarget).catch(() => trustTarget),
  ]);
  const [projectTrustedFlag, digestResult] = await Promise.all([
    isProjectTrusted(skillsSettings, canonicalProject),
    computeProjectPluginsDigest(canonicalProject),
  ]);
  const expectedDigest = lookupTrustedDigest(pluginSettings.trustedProjectDigests, canonicalProject);

  const discoveryDiagnostics: PluginDiagnostic[] = [];
  if (digestResult.error) {
    discoveryDiagnostics.push(Object.freeze({
      code: digestResult.error.code,
      severity: "error",
      path: canonicalProject,
      message: digestResult.error.message,
    }));
  }

  const projectCanLoad = projectTrustedFlag
    && Boolean(digestResult.digest)
    && Boolean(expectedDigest)
    && expectedDigest === digestResult.digest;

  if (digestResult.hasProjectPlugins && !digestResult.error && !projectCanLoad) {
    discoveryDiagnostics.push(Object.freeze({
      code: expectedDigest && digestResult.digest && expectedDigest !== digestResult.digest
        ? "PLUGIN_DIGEST_MISMATCH"
        : "PLUGIN_UNTRUSTED_PROJECT",
      severity: "warning",
      path: canonicalProject,
      message: !projectTrustedFlag
        ? "Project plugins skipped (project is not in trustedProjects). Run `alphacode plugin trust` to inspect and trust."
        : "Project plugins skipped (content digest not approved or changed). Run `alphacode plugin trust` to re-approve.",
    }));
  }

  const discovered = await discoverInstalledPlugins({
    homeDir: configDir,
    profile: options.config.profile,
    projectRoot: canonicalProject,
    projectTrusted: projectCanLoad,
    ephemeralPaths: options.config.ephemeralPlugins,
    cwd: options.cwd,
  });
  discoveryDiagnostics.push(...discovered.diagnostics);

  const host = await createRuntimePluginHost({
    sessionId: options.sessionId,
    namespace: options.namespace,
    workspaceRoot: options.cwd,
    dataDirectory: defaultPluginDataDir(configDir),
    disabledIds: pluginSettings.disabled,
    slots: pluginSettings.slots,
    pluginConfigs: pluginSettings.config,
    projectTrust: {
      projectTrusted: projectTrustedFlag,
      expectedDigest,
      currentDigest: digestResult.digest,
    },
    entries: [...options.builtins, ...discovered.entries],
    cacheBust: options.cacheBust,
  });

  return {
    host,
    discoveryDiagnostics: Object.freeze(discoveryDiagnostics),
  };
}

/** Wraps a singleton ModelContextProvider contributed by the plugin host into an ADK Plugin. */
export function createModelContextBridgePlugin<C>(
  provider: ModelContextProvider,
  ownerId: string,
): Plugin<C> {
  return {
    id: `plugin-slot/modelContext:${ownerId}`,
    apiVersion: 1,
    setup(api) {
      api.provideModelContext(provider);
    },
  };
}

export function formatPluginsStatus(
  host: RuntimePluginHost,
  extraDiagnostics: readonly PluginDiagnostic[] = [],
): string {
  const lines: string[] = [];
  const active = host.plugins.filter(p => p.status === "active");
  lines.push(`Plugins (${active.length}/${host.plugins.length} active)`);

  for (const plugin of host.plugins) {
    const slotTag = plugin.slot
      ? plugin.activeSlotOwner
        ? ` [slot: ${plugin.slot} ★]`
        : ` [slot: ${plugin.slot} (shadowed)]`
      : "";
    const extras: string[] = [];
    if (plugin.tools.length > 0) extras.push(`${plugin.tools.length} tool${plugin.tools.length === 1 ? "" : "s"}`);
    if (plugin.slashCommands.length > 0) extras.push(`/${plugin.slashCommands.join(", /")}`);
    const extraText = extras.length > 0 ? ` — ${extras.join(", ")}` : "";
    const reasonText = plugin.status !== "active" && plugin.reason ? ` (${plugin.reason})` : "";
    lines.push(`- ${plugin.id} [${plugin.source}, ${plugin.status}]${slotTag}${extraText}${reasonText}`);
  }

  const slots = Object.entries(host.slotOwners);
  if (slots.length > 0) {
    lines.push("");
    lines.push("Singleton Slots:");
    for (const [slot, owner] of slots) {
      lines.push(`  • ${slot} → ${owner}`);
    }
  }

  const allDiags = [...extraDiagnostics, ...host.diagnostics];
  if (allDiags.length > 0) {
    lines.push("");
    lines.push("Diagnostics:");
    for (const d of allDiags) {
      const target = d.pluginId ? `${d.pluginId}: ` : "";
      lines.push(`  - [${d.severity}] ${d.code}: ${target}${d.message}`);
    }
  }

  return lines.join("\n");
}
