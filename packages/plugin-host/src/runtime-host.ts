import { join, resolve } from "node:path";
import type {
  Awaitable,
  JsonObject,
  ModelContextProvider,
  Plugin,
  RunBoundary,
  Tool,
} from "@alpha/adk/core";
import type { ProviderAdapter } from "@alpha/provider";
import {
  createPluginError,
  formatPluginQualifiedToolName,
  sanitizePluginSegment,
  type KernelSingletonSlot,
  type PluginActivationStatus,
  type PluginCapability,
  type PluginDiagnostic,
  type PluginManifest,
  type PluginServiceMap,
  type PluginSlashCommand,
  type PluginSourceKind,
  type RuntimePluginContext,
  type RuntimePluginDefinition,
} from "@alpha/plugin-sdk";
import {
  diagnosticFromError,
  importRuntimePluginModule,
  resolveSafePluginPath,
} from "./manifest";
import {
  resolvePluginPlan,
  type PluginCandidate,
  type ResolvePluginPlanOptions,
} from "./resolver";

export interface RuntimePluginEntry extends PluginCandidate {
  /** Direct in-memory definition (used by official builtin plugins or tests). */
  readonly definition?: RuntimePluginDefinition<any>;
}

export interface PluginSkillContribution {
  readonly pluginId: string;
  readonly path: string;
  readonly source: PluginSourceKind;
}

export interface PluginRuntimeRecord {
  readonly id: string;
  readonly version: string;
  readonly source: PluginSourceKind;
  readonly displayName?: string;
  readonly description?: string;
  readonly slot?: KernelSingletonSlot;
  readonly activeSlotOwner: boolean;
  readonly capabilities: readonly PluginCapability[];
  readonly status: PluginActivationStatus;
  readonly reason?: string;
  readonly tools: readonly string[];
  readonly slashCommands: readonly string[];
  readonly servicesProvided: readonly string[];
}

export interface RuntimePluginHostOptions extends ResolvePluginPlanOptions {
  readonly sessionId: string;
  readonly namespace: string;
  readonly workspaceRoot: string;
  readonly dataDirectory: string;
  readonly pluginConfigs?: Readonly<Record<string, JsonObject>>;
  readonly entries: readonly RuntimePluginEntry[];
  readonly cacheBust?: string;
}

export interface RuntimePluginHost {
  readonly tools: readonly Tool<any>[];
  readonly adkPlugins: readonly Plugin<any>[];
  readonly instructions: readonly string[];
  readonly slashCommands: ReadonlyMap<string, { readonly pluginId: string; readonly command: PluginSlashCommand }>;
  readonly providerAdapters: Readonly<Record<string, ProviderAdapter>>;
  readonly commandInterceptors: readonly { readonly pluginId: string; readonly name: string; readonly interceptor: unknown }[];
  readonly skillRoots: readonly PluginSkillContribution[];
  readonly mcpPaths: readonly { readonly pluginId: string; readonly path: string }[];
  readonly hookPaths: readonly { readonly pluginId: string; readonly path: string }[];
  readonly runBoundary?: RunBoundary<any>;
  readonly modelContext?: ModelContextProvider;
  readonly slotOwners: Readonly<Partial<Record<KernelSingletonSlot, string>>>;
  readonly plugins: readonly PluginRuntimeRecord[];
  readonly diagnostics: readonly PluginDiagnostic[];
  getService<K extends keyof PluginServiceMap>(id: K): PluginServiceMap[K] | undefined;
  dispose(): Promise<readonly PluginDiagnostic[]>;
}

function wrapQualifiedTool(tool: Tool<any>, qualifiedName: string): Tool<any> {
  if (tool.info.name === qualifiedName) return tool;
  const info = Object.freeze({ ...tool.info, name: qualifiedName });
  return Object.freeze({
    info,
    prepare: (raw: JsonObject, signal: AbortSignal) => tool.prepare(raw, signal),
  });
}

/**
 * Activates resolved runtime plugins in topological order and enforces:
 * - PLUG-4: Manifest capability guard (zero partial side-effects on violation)
 * - PLUG-5: Registration window closure immediately after setup() finishes/throws
 * - PLUG-6: Reverse-order reversible disposal even when individual disposers throw
 * - Per-plugin transactional rollback on setup() error (fault isolation)
 */
export async function createRuntimePluginHost(options: RuntimePluginHostOptions): Promise<RuntimePluginHost> {
  const entryById = new Map<string, RuntimePluginEntry>();
  const candidates: PluginCandidate[] = [];
  for (const entry of options.entries) {
    if (!entryById.has(entry.manifest.id)) {
      entryById.set(entry.manifest.id, entry);
    }
    candidates.push(entry);
  }

  const plan = resolvePluginPlan(candidates, {
    disabledIds: options.disabledIds,
    slots: options.slots,
    projectTrust: options.projectTrust,
  });

  const diagnostics: PluginDiagnostic[] = [...plan.diagnostics];
  const services = new Map<string, unknown>();
  const tools: Tool<any>[] = [];
  const toolNames = new Set<string>();
  const adkPlugins: Plugin<any>[] = [];
  const instructions: string[] = [];
  const slashCommands = new Map<string, { readonly pluginId: string; readonly command: PluginSlashCommand }>();
  const providerAdapters: Record<string, ProviderAdapter> = {};
  const commandInterceptors: Array<{ readonly pluginId: string; readonly name: string; readonly interceptor: unknown }> = [];
  const skillRoots: PluginSkillContribution[] = [];
  const mcpPaths: Array<{ readonly pluginId: string; readonly path: string }> = [];
  const hookPaths: Array<{ readonly pluginId: string; readonly path: string }> = [];
  let runBoundary: RunBoundary<any> | undefined;
  let modelContext: ModelContextProvider | undefined;
  const finalSlotOwners: Partial<Record<KernelSingletonSlot, string>> = { ...plan.slotOwners };

  // Activation disposers in activation order; disposed in strict reverse order (PLUG-6).
  const activatedDisposers: Array<{ readonly pluginId: string; readonly disposers: Array<() => Awaitable<void>> }> = [];

  const runtimeRecords = new Map<string, {
    id: string;
    version: string;
    source: PluginSourceKind;
    displayName?: string;
    description?: string;
    slot?: KernelSingletonSlot;
    activeSlotOwner: boolean;
    capabilities: readonly PluginCapability[];
    status: PluginActivationStatus;
    reason?: string;
    tools: string[];
    slashCommands: string[];
    servicesProvided: string[];
  }>();

  for (const rec of plan.records) {
    runtimeRecords.set(rec.candidate.manifest.id, {
      id: rec.candidate.manifest.id,
      version: rec.candidate.manifest.version,
      source: rec.candidate.source,
      ...(rec.candidate.manifest.displayName ? { displayName: rec.candidate.manifest.displayName } : {}),
      ...(rec.candidate.manifest.description ? { description: rec.candidate.manifest.description } : {}),
      ...(rec.candidate.manifest.slot ? { slot: rec.candidate.manifest.slot } : {}),
      activeSlotOwner: rec.activeSlotOwner,
      capabilities: rec.candidate.manifest.capabilities,
      status: rec.status,
      ...(rec.reason ? { reason: rec.reason } : {}),
      tools: [],
      slashCommands: [],
      servicesProvided: [],
    });
  }

  for (const planned of plan.loadOrder) {
    const manifest: PluginManifest = planned.candidate.manifest;
    const pluginId = manifest.id;
    const entry = entryById.get(pluginId);
    const record = runtimeRecords.get(pluginId);
    if (!entry || !record) continue;

    // If a required upstream service provider failed during setup, skip this downstream plugin (PLUG-3).
    const missingRequired = manifest.requires.find(req => !services.has(req));
    if (missingRequired) {
      record.status = "skipped";
      record.activeSlotOwner = false;
      record.reason = `missing_dependency:${missingRequired}`;
      if (manifest.slot && finalSlotOwners[manifest.slot] === pluginId) {
        delete finalSlotOwners[manifest.slot];
      }
      diagnostics.push(Object.freeze({
        code: "PLUGIN_MISSING_DEPENDENCY",
        severity: "warning",
        pluginId,
        message: `Plugin "${pluginId}" skipped because required service "${missingRequired}" failed to initialize.`,
      }));
      continue;
    }

    // Collect declarative static contributions (skills / mcp / hooks) if package has rootDir.
    const stagedSkills: PluginSkillContribution[] = [];
    const stagedMcp: Array<{ readonly pluginId: string; readonly path: string }> = [];
    const stagedHooks: Array<{ readonly pluginId: string; readonly path: string }> = [];

    // Transactional staging buffers for this plugin's setup().
    const stagedTools: Tool<any>[] = [];
    const stagedToolNames = new Set<string>();
    const stagedAdkPlugins: Plugin<any>[] = [];
    const stagedInstructionProviders: Array<string | (() => Awaitable<string | undefined>)> = [];
    const stagedCommands = new Map<string, PluginSlashCommand>();
    const stagedAdapters: Record<string, ProviderAdapter> = {};
    const stagedInterceptors: Array<{ readonly pluginId: string; readonly name: string; readonly interceptor: unknown }> = [];
    const stagedServices = new Map<string, unknown>();
    const stagedDisposers: Array<() => Awaitable<void>> = [];
    let stagedRunBoundary: RunBoundary<any> | undefined;
    let stagedModelContext: ModelContextProvider | undefined;

    const capSet = new Set<PluginCapability>(manifest.capabilities);
    const providesSet = new Set<string>(manifest.provides);
    const allowedConsumeSet = new Set<string>([...manifest.requires, ...manifest.optionalServices]);

    let windowOpen = true;
    const assertOpen = () => {
      if (!windowOpen) {
        throw createPluginError("PLUGIN_REGISTRATION_CLOSED", `Plugin "${pluginId}" registration window is closed.`, { pluginId });
      }
    };
    const assertCap = (cap: PluginCapability) => {
      if (!capSet.has(cap)) {
        throw createPluginError(
          "PLUGIN_CAPABILITY_DENIED",
          `Plugin "${pluginId}" lacks declared capability "${cap}".`,
          { pluginId, detail: cap },
        );
      }
    };

    const pluginDataRoot = resolve(options.dataDirectory, "plugins", sanitizePluginSegment(pluginId));
    const pluginConfig = Object.freeze({ ...(options.pluginConfigs?.[pluginId] ?? {}) });

    const ctx: RuntimePluginContext<JsonObject> = Object.freeze({
      pluginId,
      sessionId: options.sessionId,
      namespace: options.namespace,
      workspaceRoot: options.workspaceRoot,
      config: pluginConfig,
      storagePath(...segments: string[]): string {
        const target = resolve(pluginDataRoot, ...segments);
        if (!target.startsWith(pluginDataRoot)) {
          throw createPluginError("PLUGIN_UNSAFE_PATH", `Storage path escapes plugin data directory for "${pluginId}".`, { pluginId });
        }
        return target;
      },
      addTool(tool: Tool<any>) {
        assertOpen();
        assertCap("agent.tools");
        if (!tool || typeof tool !== "object" || !tool.info?.name || typeof tool.prepare !== "function") {
          throw createPluginError("PLUGIN_SETUP_FAILED", `Invalid tool registered by "${pluginId}".`, { pluginId });
        }
        const finalName = entry.source === "builtin" || tool.info.name.startsWith("plugin__")
          ? tool.info.name
          : formatPluginQualifiedToolName(pluginId, tool.info.name);
        if (toolNames.has(finalName) || stagedToolNames.has(finalName)) {
          throw createPluginError("PLUGIN_DUPLICATE_TOOL", `Duplicate tool name "${finalName}".`, { pluginId });
        }
        stagedToolNames.add(finalName);
        stagedTools.push(wrapQualifiedTool(tool, finalName));
      },
      addAdkPlugin(plugin: Plugin<any>) {
        assertOpen();
        assertCap("agent.hooks");
        stagedAdkPlugins.push(plugin);
      },
      addInstructions(provider: string | (() => Awaitable<string | undefined>)) {
        assertOpen();
        assertCap("agent.instructions");
        stagedInstructionProviders.push(provider);
      },
      addSlashCommand(command: PluginSlashCommand) {
        assertOpen();
        assertCap("agent.commands");
        const name = command.name.trim().replace(/^\/+/, "").toLowerCase();
        if (!name || !/^[a-z0-9][a-z0-9_-]*$/.test(name)) {
          throw createPluginError("PLUGIN_SETUP_FAILED", `Invalid slash command name "${command.name}".`, { pluginId });
        }
        if (slashCommands.has(name) || stagedCommands.has(name)) {
          throw createPluginError("PLUGIN_DUPLICATE_COMMAND", `Duplicate slash command "/${name}".`, { pluginId });
        }
        stagedCommands.set(name, Object.freeze({ ...command, name }));
      },
      addProviderAdapter(name: string, adapter: ProviderAdapter) {
        assertOpen();
        assertCap("agent.provider");
        const clean = name.trim();
        if (!clean || providerAdapters[clean] || stagedAdapters[clean]) {
          throw createPluginError("PLUGIN_SETUP_FAILED", `Invalid or duplicate provider adapter "${name}".`, { pluginId });
        }
        stagedAdapters[clean] = adapter;
      },
      addCommandInterceptor(name: string, interceptor: unknown) {
        assertOpen();
        assertCap("agent.tools");
        stagedInterceptors.push(Object.freeze({ pluginId, name, interceptor }));
      },
      provideRunBoundary(boundary: RunBoundary<any>) {
        assertOpen();
        assertCap("agent.boundary");
        if (!planned.activeSlotOwner || manifest.slot !== "kernel.runBoundary") {
          throw createPluginError("PLUGIN_SLOT_CONFLICT", `Plugin "${pluginId}" is not the active owner of slot "kernel.runBoundary".`, { pluginId });
        }
        if (stagedRunBoundary || runBoundary) {
          throw createPluginError("PLUGIN_SLOT_CONFLICT", "Duplicate runBoundary registration.", { pluginId });
        }
        stagedRunBoundary = boundary;
      },
      provideModelContext(provider: ModelContextProvider) {
        assertOpen();
        assertCap("agent.context");
        if (!planned.activeSlotOwner || manifest.slot !== "kernel.modelContext") {
          throw createPluginError("PLUGIN_SLOT_CONFLICT", `Plugin "${pluginId}" is not the active owner of slot "kernel.modelContext".`, { pluginId });
        }
        if (stagedModelContext || modelContext) {
          throw createPluginError("PLUGIN_SLOT_CONFLICT", "Duplicate modelContext registration.", { pluginId });
        }
        stagedModelContext = provider;
      },
      provideService<K extends keyof PluginServiceMap>(id: K, service: PluginServiceMap[K]) {
        assertOpen();
        if (!providesSet.has(id as string)) {
          throw createPluginError("PLUGIN_CAPABILITY_DENIED", `Plugin "${pluginId}" did not declare provides for "${String(id)}".`, { pluginId });
        }
        if (services.has(id as string) || stagedServices.has(id as string)) {
          throw createPluginError("PLUGIN_DUPLICATE_SERVICE", `Service "${String(id)}" already registered.`, { pluginId });
        }
        stagedServices.set(id as string, service);
      },
      getService<K extends keyof PluginServiceMap>(id: K): PluginServiceMap[K] | undefined {
        if (!allowedConsumeSet.has(id as string) && !providesSet.has(id as string)) {
          throw createPluginError("PLUGIN_CAPABILITY_DENIED", `Plugin "${pluginId}" did not declare dependency on service "${String(id)}".`, { pluginId });
        }
        return (stagedServices.get(id as string) ?? services.get(id as string)) as PluginServiceMap[K] | undefined;
      },
      onDispose(cleanup: () => Awaitable<void>) {
        assertOpen();
        if (typeof cleanup !== "function") {
          throw createPluginError("PLUGIN_SETUP_FAILED", "onDispose requires a function.", { pluginId });
        }
        stagedDisposers.push(cleanup);
      },
    });

    try {
      // Static package contributions
      if (entry.rootDir) {
        for (const relSkill of manifest.contributes.skills ?? []) {
          if (!capSet.has("skills")) {
            throw createPluginError("PLUGIN_CAPABILITY_DENIED", `Plugin "${pluginId}" contributes skills without "skills" capability.`, { pluginId });
          }
          const resolvedSkill = await resolveSafePluginPath(entry.rootDir, relSkill, pluginId);
          stagedSkills.push(Object.freeze({ pluginId, path: resolvedSkill, source: entry.source }));
        }
        if (manifest.contributes.mcp) {
          if (!capSet.has("mcp")) {
            throw createPluginError("PLUGIN_CAPABILITY_DENIED", `Plugin "${pluginId}" contributes mcp without "mcp" capability.`, { pluginId });
          }
          const resolvedMcp = await resolveSafePluginPath(entry.rootDir, manifest.contributes.mcp, pluginId);
          stagedMcp.push(Object.freeze({ pluginId, path: resolvedMcp }));
        }
        if (manifest.contributes.hooks) {
          if (!capSet.has("shell.hooks")) {
            throw createPluginError("PLUGIN_CAPABILITY_DENIED", `Plugin "${pluginId}" contributes hooks without "shell.hooks" capability.`, { pluginId });
          }
          const resolvedHooks = await resolveSafePluginPath(entry.rootDir, manifest.contributes.hooks, pluginId);
          stagedHooks.push(Object.freeze({ pluginId, path: resolvedHooks }));
        }
      }

      // Dynamic runtime module setup
      let definition = entry.definition;
      if (!definition && entry.entryPath) {
        definition = await importRuntimePluginModule(entry.entryPath, options.cacheBust);
      } else if (!definition && entry.rootDir && manifest.contributes.runtime) {
        const runtimeEntry = await resolveSafePluginPath(entry.rootDir, manifest.contributes.runtime, pluginId);
        definition = await importRuntimePluginModule(runtimeEntry, options.cacheBust);
      }

      if (definition) {
        await definition.setup(ctx);
      }

      // Close window before resolving lazy instruction providers so setup() cannot leak open registration handles (PLUG-5).
      windowOpen = false;

      const resolvedInstructions: string[] = [];
      for (const provider of stagedInstructionProviders) {
        const text = typeof provider === "function" ? await provider() : provider;
        if (typeof text === "string" && text.trim()) {
          resolvedInstructions.push(text.trim());
        }
      }

      // Commit staged contributions atomically on success.
      for (const tool of stagedTools) {
        tools.push(tool);
        toolNames.add(tool.info.name);
        record.tools.push(tool.info.name);
      }
      adkPlugins.push(...stagedAdkPlugins);
      instructions.push(...resolvedInstructions);
      for (const [cmdName, cmd] of stagedCommands) {
        slashCommands.set(cmdName, Object.freeze({ pluginId, command: cmd }));
        record.slashCommands.push(cmdName);
      }
      Object.assign(providerAdapters, stagedAdapters);
      commandInterceptors.push(...stagedInterceptors);
      skillRoots.push(...stagedSkills);
      mcpPaths.push(...stagedMcp);
      hookPaths.push(...stagedHooks);
      if (stagedRunBoundary) runBoundary = stagedRunBoundary;
      if (stagedModelContext) modelContext = stagedModelContext;
      for (const [svcId, svc] of stagedServices) {
        services.set(svcId, svc);
        record.servicesProvided.push(svcId);
      }
      activatedDisposers.push({ pluginId, disposers: stagedDisposers });
    } catch (error) {
      // Ensure window is closed immediately (PLUG-5) and rollback any partial disposers.
      windowOpen = false;
      for (let i = stagedDisposers.length - 1; i >= 0; i--) {
        const fn = stagedDisposers[i];
        try { await fn?.(); } catch { /* Best-effort rollback on failed setup. */ }
      }
      record.status = "failed";
      record.activeSlotOwner = false;
      record.reason = error instanceof Error ? error.message : "setup_failed";
      if (manifest.slot && finalSlotOwners[manifest.slot] === pluginId) {
        delete finalSlotOwners[manifest.slot];
      }
      diagnostics.push(diagnosticFromError(error, entry.entryPath ?? entry.rootDir, pluginId));
    }
  }

  let disposed = false;
  async function dispose(): Promise<readonly PluginDiagnostic[]> {
    if (disposed) return Object.freeze([]);
    disposed = true;
    const disposeDiagnostics: PluginDiagnostic[] = [];
    // PLUG-6: Strict reverse activation order; errors never abort remaining disposers.
    for (let i = activatedDisposers.length - 1; i >= 0; i--) {
      const group = activatedDisposers[i];
      if (!group) continue;
      for (let j = group.disposers.length - 1; j >= 0; j--) {
        const fn = group.disposers[j];
        if (!fn) continue;
        try {
          await fn();
        } catch (error) {
          disposeDiagnostics.push(Object.freeze({
            code: "PLUGIN_DISPOSE_FAILED",
            severity: "error",
            pluginId: group.pluginId,
            message: error instanceof Error ? error.message : "Plugin dispose failed",
          }));
        }
      }
    }
    activatedDisposers.length = 0;
    services.clear();
    return Object.freeze(disposeDiagnostics);
  }

  const frozenRecords = Object.freeze(
    Array.from(runtimeRecords.values()).map(r => Object.freeze({
      ...r,
      tools: Object.freeze([...r.tools]),
      slashCommands: Object.freeze([...r.slashCommands]),
      servicesProvided: Object.freeze([...r.servicesProvided]),
    })),
  );

  return Object.freeze({
    tools: Object.freeze(tools),
    adkPlugins: Object.freeze(adkPlugins),
    instructions: Object.freeze(instructions),
    slashCommands,
    providerAdapters: Object.freeze(providerAdapters),
    commandInterceptors: Object.freeze(commandInterceptors),
    skillRoots: Object.freeze(skillRoots),
    mcpPaths: Object.freeze(mcpPaths),
    hookPaths: Object.freeze(hookPaths),
    ...(runBoundary ? { runBoundary } : {}),
    ...(modelContext ? { modelContext } : {}),
    slotOwners: Object.freeze(finalSlotOwners),
    plugins: frozenRecords,
    diagnostics: Object.freeze(diagnostics),
    getService<K extends keyof PluginServiceMap>(id: K): PluginServiceMap[K] | undefined {
      return services.get(id as string) as PluginServiceMap[K] | undefined;
    },
    dispose,
  });
}

export function defaultPluginDataDir(homeDir: string): string {
  return join(homeDir, "data");
}
