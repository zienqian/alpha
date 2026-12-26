import {
  PLUGIN_API_VERSION,
  defineRuntimePlugin,
  type PluginManifest,
  type RuntimePluginDefinition,
} from "@alpha/plugin-sdk";
import {
  createFileTool,
  delegateTaskTool,
  editFileTool,
  listFilesTool,
  monitorTool,
  readFileTool,
  readSkillTool,
  runCommandTool,
  searchTool,
  taskOutputTool,
  taskStopTool,
} from "./tools/index";

export type CodingToolPluginShortName = "bash" | "read" | "search" | "edit" | "subagent" | "skills";

export const CODING_TOOL_PLUGIN_IDS = Object.freeze({
  bash: "@alpha/tool-bash",
  read: "@alpha/tool-read",
  search: "@alpha/tool-search",
  edit: "@alpha/tool-edit",
  subagent: "@alpha/tool-subagent",
  skills: "@alpha/tool-skills",
} as const);

export type CodingToolsetPreset =
  | "default"
  | "core-4"
  | "bash-only"
  | "bash-read"
  | "bash-edit"
  | "bash-search"
  | "bash-read-search";

export const CODING_TOOL_PLUGIN_MANIFESTS: readonly PluginManifest[] = Object.freeze([
  Object.freeze<PluginManifest>({
    id: CODING_TOOL_PLUGIN_IDS.bash,
    version: "0.1.0",
    apiVersion: PLUGIN_API_VERSION,
    displayName: "Shell Tool (Bash)",
    description: "Shell command execution (run_command) and optional background task management.",
    capabilities: Object.freeze(["agent.tools"] as const),
    provides: Object.freeze([]),
    requires: Object.freeze([]),
    optionalServices: Object.freeze([]),
    contributes: Object.freeze({}),
  }),
  Object.freeze<PluginManifest>({
    id: CODING_TOOL_PLUGIN_IDS.read,
    version: "0.1.0",
    apiVersion: PLUGIN_API_VERSION,
    displayName: "File Read Tool",
    description: "Structured workspace file reading with line ranges and image inspection (read_file).",
    capabilities: Object.freeze(["agent.tools"] as const),
    provides: Object.freeze([]),
    requires: Object.freeze([]),
    optionalServices: Object.freeze([]),
    contributes: Object.freeze({}),
  }),
  Object.freeze<PluginManifest>({
    id: CODING_TOOL_PLUGIN_IDS.search,
    version: "0.1.0",
    apiVersion: PLUGIN_API_VERSION,
    displayName: "Search Tool",
    description: "Fast ripgrep-powered codebase search (search) and optional file listing (list_files).",
    capabilities: Object.freeze(["agent.tools"] as const),
    provides: Object.freeze([]),
    requires: Object.freeze([]),
    optionalServices: Object.freeze([]),
    contributes: Object.freeze({}),
  }),
  Object.freeze<PluginManifest>({
    id: CODING_TOOL_PLUGIN_IDS.edit,
    version: "0.1.0",
    apiVersion: PLUGIN_API_VERSION,
    displayName: "File Edit Tool",
    description: "Targeted file editing with adaptive fuzzy matching (edit_file) and optional create_file.",
    capabilities: Object.freeze(["agent.tools"] as const),
    provides: Object.freeze([]),
    requires: Object.freeze([]),
    optionalServices: Object.freeze([]),
    contributes: Object.freeze({}),
  }),
  Object.freeze<PluginManifest>({
    id: CODING_TOOL_PLUGIN_IDS.subagent,
    version: "0.1.0",
    apiVersion: PLUGIN_API_VERSION,
    displayName: "Subagent Delegation Tool",
    description: "Parallel and scoped child coding subagent execution (delegate_task).",
    capabilities: Object.freeze(["agent.tools"] as const),
    provides: Object.freeze([]),
    requires: Object.freeze([]),
    optionalServices: Object.freeze([]),
    contributes: Object.freeze({}),
  }),
  Object.freeze<PluginManifest>({
    id: CODING_TOOL_PLUGIN_IDS.skills,
    version: "0.1.0",
    apiVersion: PLUGIN_API_VERSION,
    displayName: "Skills Tool",
    description: "On-demand skill document loading (readSkill).",
    capabilities: Object.freeze(["agent.tools"] as const),
    provides: Object.freeze([]),
    requires: Object.freeze([]),
    optionalServices: Object.freeze([]),
    contributes: Object.freeze({}),
  }),
]);

export interface CodingToolPluginEntry {
  readonly source: "builtin";
  readonly manifest: PluginManifest;
  readonly definition: RuntimePluginDefinition;
}

export interface CreateCodingToolPluginsOptions {
  readonly includeBackgroundTasks?: boolean;
  readonly includeMonitor?: boolean;
  readonly includeListFiles?: boolean;
  readonly includeCreateFile?: boolean;
  readonly includeSubagents?: boolean;
  readonly includeSkills?: boolean;
}

/**
 * Returns the 6 official atomic coding-tool plugins so any host (App Server, harness-eval,
 * custom apps) can compose `bash-only`, `bash+edit`, `core-4`, or `default` toolsets through
 * `@alpha/plugin-host` without duplicating tool registration logic.
 */
export function createCodingToolPluginEntries(
  options: CreateCodingToolPluginsOptions = {},
): readonly CodingToolPluginEntry[] {
  const manifestById = new Map(CODING_TOOL_PLUGIN_MANIFESTS.map(m => [m.id, m]));
  const manifest = (id: string): PluginManifest => {
    const found = manifestById.get(id);
    if (!found) throw new Error(`Unknown coding tool plugin: ${id}`);
    return found;
  };

  return Object.freeze([
    {
      source: "builtin" as const,
      manifest: manifest(CODING_TOOL_PLUGIN_IDS.read),
      definition: defineRuntimePlugin({
        id: CODING_TOOL_PLUGIN_IDS.read,
        apiVersion: PLUGIN_API_VERSION,
        capabilities: ["agent.tools"],
        setup(ctx) {
          ctx.addTool(readFileTool);
        },
      }),
    },
    {
      source: "builtin" as const,
      manifest: manifest(CODING_TOOL_PLUGIN_IDS.search),
      definition: defineRuntimePlugin({
        id: CODING_TOOL_PLUGIN_IDS.search,
        apiVersion: PLUGIN_API_VERSION,
        capabilities: ["agent.tools"],
        setup(ctx) {
          ctx.addTool(searchTool);
          if (options.includeListFiles) {
            ctx.addTool(listFilesTool);
          }
        },
      }),
    },
    {
      source: "builtin" as const,
      manifest: manifest(CODING_TOOL_PLUGIN_IDS.edit),
      definition: defineRuntimePlugin({
        id: CODING_TOOL_PLUGIN_IDS.edit,
        apiVersion: PLUGIN_API_VERSION,
        capabilities: ["agent.tools"],
        setup(ctx) {
          ctx.addTool(editFileTool);
          if (options.includeCreateFile) {
            ctx.addTool(createFileTool);
          }
        },
      }),
    },
    {
      source: "builtin" as const,
      manifest: manifest(CODING_TOOL_PLUGIN_IDS.bash),
      definition: defineRuntimePlugin({
        id: CODING_TOOL_PLUGIN_IDS.bash,
        apiVersion: PLUGIN_API_VERSION,
        capabilities: ["agent.tools"],
        setup(ctx) {
          ctx.addTool(runCommandTool);
          if (options.includeMonitor) {
            ctx.addTool(monitorTool);
          }
          if (options.includeBackgroundTasks) {
            ctx.addTool(taskOutputTool);
            ctx.addTool(taskStopTool);
          }
        },
      }),
    },
    {
      source: "builtin" as const,
      manifest: manifest(CODING_TOOL_PLUGIN_IDS.subagent),
      definition: defineRuntimePlugin({
        id: CODING_TOOL_PLUGIN_IDS.subagent,
        apiVersion: PLUGIN_API_VERSION,
        capabilities: ["agent.tools"],
        setup(ctx) {
          if (options.includeSubagents === true) {
            ctx.addTool(delegateTaskTool);
          }
        },
      }),
    },
    {
      source: "builtin" as const,
      manifest: manifest(CODING_TOOL_PLUGIN_IDS.skills),
      definition: defineRuntimePlugin({
        id: CODING_TOOL_PLUGIN_IDS.skills,
        apiVersion: PLUGIN_API_VERSION,
        capabilities: ["agent.tools"],
        setup(ctx) {
          if (options.includeSkills === true) {
            ctx.addTool(readSkillTool);
          }
        },
      }),
    },
  ]);
}

const ALL_SHORT_NAMES: readonly CodingToolPluginShortName[] = [
  "bash",
  "read",
  "search",
  "edit",
  "subagent",
  "skills",
];

/** Converts an explicit allowlist of short tool plugin names (e.g. `["bash", "edit"]`) into disabled plugin IDs. */
export function disabledCodingToolPluginsForSelection(
  enabled: readonly CodingToolPluginShortName[],
): readonly string[] {
  const allow = new Set<CodingToolPluginShortName>(enabled);
  return Object.freeze(
    ALL_SHORT_NAMES
      .filter(name => !allow.has(name))
      .map(name => CODING_TOOL_PLUGIN_IDS[name]),
  );
}

/** Maps named toolset presets to the exact disabled official coding-tool plugin IDs. */
export function disabledCodingToolPluginsForPreset(preset: CodingToolsetPreset): readonly string[] {
  switch (preset) {
    case "bash-only":
      return disabledCodingToolPluginsForSelection(["bash"]);
    case "bash-read":
      return disabledCodingToolPluginsForSelection(["bash", "read"]);
    case "bash-edit":
      return disabledCodingToolPluginsForSelection(["bash", "read", "edit"]);
    case "bash-search":
      return disabledCodingToolPluginsForSelection(["bash", "search"]);
    case "bash-read-search":
      return disabledCodingToolPluginsForSelection(["bash", "read", "search"]);
    case "core-4":
      return disabledCodingToolPluginsForSelection(["bash", "read", "search", "edit"]);
    case "default":
    default:
      return Object.freeze([]);
  }
}

export function parseCodingToolSelectionSpec(spec: string): readonly CodingToolPluginShortName[] | undefined {
  const parts = spec.trim().toLowerCase().split(/[+,]/).map(s => s.trim()).filter(Boolean);
  if (parts.length === 0) return undefined;
  const allowed = new Set<string>(ALL_SHORT_NAMES);
  if (parts.some(p => !allowed.has(p))) return undefined;
  return Object.freeze([...new Set(parts)] as CodingToolPluginShortName[]);
}
