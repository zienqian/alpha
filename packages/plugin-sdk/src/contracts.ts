/** Public contracts for AlphaCode plugins (zero host runtime dependencies). */
import type {
  Awaitable,
  JsonObject,
  ModelContextProvider,
  Plugin,
  RunBoundary,
  Tool,
} from "@alpha/adk/core";
import type { ProviderAdapter } from "@alpha/provider";

export const PLUGIN_API_VERSION = 1 as const;

export const KERNEL_SINGLETON_SLOTS = [
  "kernel.runBoundary",
  "kernel.modelContext",
] as const;

export type KernelSingletonSlot = (typeof KERNEL_SINGLETON_SLOTS)[number];

export const PLUGIN_CAPABILITIES = [
  "agent.tools",
  "agent.hooks",
  "agent.instructions",
  "agent.context",
  "agent.boundary",
  "agent.provider",
  "agent.commands",
  "agent.services",
  "skills",
  "mcp",
  "shell.hooks",
  "server.routes",
  "server.service",
  "ui.panel",
  "ui.toolCard",
] as const;

export type PluginCapability = (typeof PLUGIN_CAPABILITIES)[number];

export type PluginSourceKind = "builtin" | "user" | "profile" | "project" | "ephemeral";

export type PluginErrorCode =
  | "PLUGIN_INVALID_ID"
  | "PLUGIN_INVALID_MANIFEST"
  | "PLUGIN_INCOMPATIBLE_API"
  | "PLUGIN_UNSAFE_PATH"
  | "PLUGIN_UNTRUSTED_PROJECT"
  | "PLUGIN_DIGEST_MISMATCH"
  | "PLUGIN_SLOT_CONFLICT"
  | "PLUGIN_DEPENDENCY_CYCLE"
  | "PLUGIN_MISSING_DEPENDENCY"
  | "PLUGIN_CAPABILITY_DENIED"
  | "PLUGIN_REGISTRATION_CLOSED"
  | "PLUGIN_SETUP_FAILED"
  | "PLUGIN_DISPOSE_FAILED"
  | "PLUGIN_DUPLICATE_ID"
  | "PLUGIN_DUPLICATE_SERVICE"
  | "PLUGIN_DUPLICATE_TOOL"
  | "PLUGIN_DUPLICATE_COMMAND"
  | "PLUGIN_INSTALL_FAILED"
  | "PLUGIN_NOT_FOUND"
  | "PLUGIN_CORRUPT_STATE";

export class PluginError extends Error {
  readonly code: PluginErrorCode;
  readonly pluginId?: string;
  readonly detail?: string;

  constructor(code: PluginErrorCode, message: string, options?: { pluginId?: string; detail?: string }) {
    super(message);
    this.name = "PluginError";
    this.code = code;
    this.pluginId = options?.pluginId;
    this.detail = options?.detail;
  }
}

export function createPluginError(
  code: PluginErrorCode,
  message: string,
  options?: { pluginId?: string; detail?: string },
): PluginError {
  return new PluginError(code, message, options);
}

export interface PluginUiPanelContribution {
  readonly id: string;
  readonly title: string;
  readonly slot: "workspace.tab" | "workspace.sidebar" | "settings.section";
  readonly entry: string;
}

export interface PluginContributes {
  readonly runtime?: string;
  readonly server?: string;
  readonly skills?: readonly string[];
  readonly mcp?: string;
  readonly hooks?: string;
  readonly ui?: {
    readonly panels?: readonly PluginUiPanelContribution[];
  };
}

export interface PluginManifest {
  readonly id: string;
  readonly version: string;
  readonly apiVersion: typeof PLUGIN_API_VERSION;
  readonly displayName?: string;
  readonly description?: string;
  readonly capabilities: readonly PluginCapability[];
  readonly slot?: KernelSingletonSlot;
  readonly provides: readonly string[];
  readonly requires: readonly string[];
  readonly optionalServices: readonly string[];
  readonly contributes: PluginContributes;
  readonly configSchema?: JsonObject;
  readonly engines?: { readonly alphacode?: string };
}

export interface PluginDiagnostic {
  readonly code: string;
  readonly severity: "info" | "warning" | "error";
  readonly pluginId?: string;
  readonly path?: string;
  readonly message: string;
}

export interface PluginServiceMap {
  "@alpha/artifact#store": unknown;
  "@alpha/context#events": unknown;
  "@alpha/context#reader": unknown;
  "@alpha/session#store": unknown;
  "@alpha/memory#service": unknown;
  [serviceId: string]: unknown;
}

export interface SlashCommandContext {
  readonly sessionId: string;
  readonly workspaceRoot: string;
  readonly signal: AbortSignal;
}

export interface SlashCommandResult {
  readonly text: string;
  readonly isError?: boolean;
}

export interface PluginSlashCommand {
  readonly name: string;
  readonly description: string;
  readonly argumentHint?: string;
  execute(args: string, ctx: SlashCommandContext): Awaitable<SlashCommandResult>;
}

export interface RuntimePluginContext<Config = JsonObject> {
  readonly pluginId: string;
  readonly sessionId: string;
  readonly namespace: string;
  readonly workspaceRoot: string;
  readonly config: Readonly<Config>;

  /** Returns an isolated data path under ~/.alphacode/data/plugins/<slug>/... */
  storagePath(...segments: string[]): string;

  addTool(tool: Tool<any>): void;
  addAdkPlugin(plugin: Plugin<any>): void;
  addInstructions(provider: string | (() => Awaitable<string | undefined>)): void;
  addSlashCommand(command: PluginSlashCommand): void;
  addProviderAdapter(name: string, adapter: ProviderAdapter): void;
  addCommandInterceptor(name: string, interceptor: unknown): void;

  provideRunBoundary(boundary: RunBoundary<any>): void;
  provideModelContext(provider: ModelContextProvider): void;

  provideService<K extends keyof PluginServiceMap>(id: K, service: PluginServiceMap[K]): void;
  getService<K extends keyof PluginServiceMap>(id: K): PluginServiceMap[K] | undefined;

  onDispose(cleanup: () => Awaitable<void>): void;
}

export interface RuntimePluginDefinition<Config = JsonObject> {
  readonly id: string;
  readonly apiVersion: typeof PLUGIN_API_VERSION;
  readonly displayName?: string;
  readonly description?: string;
  readonly capabilities?: readonly PluginCapability[];
  readonly slot?: KernelSingletonSlot;
  readonly provides?: readonly string[];
  readonly requires?: readonly string[];
  readonly optionalServices?: readonly string[];
  setup(ctx: RuntimePluginContext<Config>): Awaitable<void>;
}

export interface ServerRouteContext {
  readonly pluginId: string;
  readonly params: Readonly<Record<string, string>>;
  readonly signal: AbortSignal;
}

export interface ServerPluginHost<Config = JsonObject> {
  readonly pluginId: string;
  readonly config: Readonly<Config>;
  storagePath(...segments: string[]): string;
  route(
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    path: string,
    handler: (request: Request, ctx: ServerRouteContext) => Awaitable<Response>,
  ): void;
  emitChanged(topic?: string): void;
  registerService(service: {
    start?(signal: AbortSignal): Awaitable<void>;
    dispose?(): Awaitable<void>;
    keepAlive?: () => boolean;
  }): void;
  provideService<K extends keyof PluginServiceMap>(id: K, service: PluginServiceMap[K]): void;
  getService<K extends keyof PluginServiceMap>(id: K): PluginServiceMap[K] | undefined;
  onDispose(cleanup: () => Awaitable<void>): void;
}

export interface ServerPluginDefinition<Config = JsonObject> {
  readonly id: string;
  readonly apiVersion: typeof PLUGIN_API_VERSION;
  readonly capabilities?: readonly PluginCapability[];
  readonly provides?: readonly string[];
  readonly requires?: readonly string[];
  readonly optionalServices?: readonly string[];
  setup(host: ServerPluginHost<Config>): Awaitable<void>;
}

export type PluginActivationStatus =
  | "active"
  | "disabled"
  | "untrusted"
  | "skipped"
  | "conflict"
  | "failed";

/** Sanitizes a plugin ID into a deterministic identifier segment safe for tool names & paths. */
export function sanitizePluginSegment(raw: string): string {
  const normalized = raw
    .trim()
    .toLowerCase()
    .replace(/^@/, "")
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48);
  return normalized || "plugin";
}

/** Qualifies a third-party plugin tool name to match `plugin__<slug>__<tool>` (analogous to `mcp__`). */
export function formatPluginQualifiedToolName(pluginId: string, toolName: string): string {
  const slug = sanitizePluginSegment(pluginId);
  const cleanTool = toolName.trim().replace(/[^A-Za-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "");
  return `plugin__${slug}__${cleanTool || "tool"}`;
}

export function parsePluginQualifiedToolName(
  qualifiedName: string,
): { readonly pluginSlug: string; readonly toolName: string } | undefined {
  if (!qualifiedName.startsWith("plugin__")) return undefined;
  const rest = qualifiedName.slice("plugin__".length);
  const sep = rest.indexOf("__");
  if (sep <= 0 || sep + 2 >= rest.length) return undefined;
  return {
    pluginSlug: rest.slice(0, sep),
    toolName: rest.slice(sep + 2),
  };
}
