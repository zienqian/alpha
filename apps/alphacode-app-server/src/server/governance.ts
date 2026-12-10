import { basename, join } from "node:path";
import {
  testMcpServer,
  type CodingAction,
  type LifecycleHookEvent,
  type McpDiagnostic,
  type McpServerRuntimeStatus,
  type McpSourceStatus,
  type ProjectInstructionDiagnostic,
  type ProjectInstructionSource,
} from "@alpha/coding-agent";
import type { InteractionMode, PermissionMode } from "../chat/contracts";
import type { AppConfig } from "../config";
import {
  defaultPermissionsSettings,
  defaultSkillsSettings,
  globalConfigDirectory,
  readGlobalDefaults,
  updatePermissionsSettings,
  type GlobalDefaults,
  type PermissionsSettings,
} from "../global-config";
import { loadRuntimeHooks } from "../runtime/hooks";
import { loadRuntimeInstructionsInfo, type GlobalInstructionsInfo } from "../runtime/instructions";
import { loadRuntimeMcpConfig, sanitizeMcpServerForView, userMcpConfigPath, type SanitizedMcpServerView } from "../runtime/mcp";
import { evaluatePermissionPolicy } from "../runtime/permission-policy";
import {
  loadRuntimePermissionRules,
  normalizePermissionToolName,
  parsePermissionRule,
  type PermissionRuleBucket,
  type PermissionRuleDiagnostic,
  type PermissionRuleSource,
} from "../runtime/permission-rules";
import { isProjectTrusted } from "../runtime/skills";
import { fail, jsonBody } from "./security";

const MAX_RULES_PER_BUCKET = 256;
const MAX_TARGET_LENGTH = 4096;

export interface GovernanceProjectSummary {
  readonly id: string;
  readonly name: string;
  readonly path: string;
  readonly trusted: boolean;
}

export interface PermissionsSettingsView {
  readonly configPath: string;
  readonly projectId?: string;
  readonly projects: readonly GovernanceProjectSummary[];
  readonly user: {
    readonly allow: readonly string[];
    readonly ask: readonly string[];
    readonly deny: readonly string[];
  };
  readonly project?: {
    readonly id: string;
    readonly name: string;
    readonly workspaceRoot: string;
    readonly path: string;
    readonly exists: boolean;
    readonly trusted: boolean;
    readonly rules: {
      readonly allow: readonly string[];
      readonly ask: readonly string[];
      readonly deny: readonly string[];
    };
  };
  readonly diagnostics: readonly PermissionRuleDiagnostic[];
}

export interface PermissionSimulationResult {
  readonly tool: string;
  readonly target: string;
  readonly mode: PermissionMode;
  readonly interactionMode: InteractionMode;
  readonly decision: "allow" | "ask" | "deny";
  readonly source: "deny" | "ask" | "allow" | "plan" | "mode";
  readonly matchedRule?: string;
  readonly ruleOrigin?: PermissionRuleSource;
  readonly reason?: string;
}

export interface HooksSettingsRule {
  readonly id?: string;
  readonly event: LifecycleHookEvent;
  readonly matcher?: string;
  readonly command: string;
  readonly timeoutMs?: number;
  readonly failClosed?: boolean;
  readonly source: "user" | "project";
}

export interface HooksSettingsSource {
  readonly source: "user" | "project";
  readonly path: string;
  readonly exists: boolean;
  readonly trusted: boolean;
  readonly loaded: number;
}

export interface HooksSettingsDiagnostic {
  readonly severity: "warning" | "error";
  readonly code: string;
  readonly path: string;
  readonly detail?: string;
}

export interface HooksSettingsView {
  readonly projectId?: string;
  readonly projects: readonly GovernanceProjectSummary[];
  readonly hooks: readonly HooksSettingsRule[];
  readonly sources: readonly HooksSettingsSource[];
  readonly diagnostics: readonly HooksSettingsDiagnostic[];
}

export interface InstructionsSettingsView {
  readonly projectId?: string;
  readonly projects: readonly GovernanceProjectSummary[];
  readonly global: GlobalInstructionsInfo;
  readonly project?: {
    readonly id: string;
    readonly name: string;
    readonly workspaceRoot: string;
    readonly sources: readonly ProjectInstructionSource[];
    readonly diagnostics: readonly ProjectInstructionDiagnostic[];
    readonly totalActiveBytes: number;
    readonly maxBytes: number;
    readonly maxDynamicBytes: number;
  };
}

export interface McpSettingsView {
  readonly userConfigPath: string;
  readonly projectId?: string;
  readonly projects: readonly GovernanceProjectSummary[];
  readonly servers: readonly SanitizedMcpServerView[];
  readonly sources: readonly McpSourceStatus[];
  readonly diagnostics: readonly McpDiagnostic[];
}

export interface McpTestResponse {
  readonly status: McpServerRuntimeStatus;
}

export interface GovernanceRouteOptions {
  readonly configs: Map<string, AppConfig>;
  readonly configDirectory?: string;
  readonly onChanged?: () => void;
  readonly onPermissionsChanged?: (permissions: PermissionsSettings) => Promise<void> | void;
}

function isBucket(value: unknown): value is PermissionRuleBucket {
  return value === "allow" || value === "ask" || value === "deny";
}

function isPermissionMode(value: unknown): value is PermissionMode {
  return value === "ask" || value === "auto" || value === "full";
}

function isInteractionMode(value: unknown): value is InteractionMode {
  return value === "default" || value === "plan";
}

function buildSyntheticAction(toolName: string, targetArg: string, cwd: string): CodingAction {
  const kind: CodingAction["kind"] = toolName === "run_command"
    ? "command"
    : toolName === "edit_file"
      ? "edit"
      : toolName === "create_file"
        ? "create"
        : toolName === "read_file" || toolName === "list_files" || toolName === "readSkill" || toolName === "read_context" || toolName === "update_plan"
          ? "read"
          : toolName === "search"
            ? "search"
            : "custom";
  const preview: CodingAction["preview"] = toolName === "run_command"
    ? { type: "command", command: targetArg || "echo test", cwd, shell: "shell" }
    : (toolName === "edit_file" || toolName === "create_file" || toolName === "read_file" || toolName === "list_files")
      ? { type: "path", path: targetArg || "." }
      : { type: "custom", description: targetArg || toolName };
  const args: Record<string, string> = toolName === "run_command"
    ? { command: targetArg || "echo test" }
    : toolName === "readSkill" && targetArg
      ? { name: targetArg }
      : targetArg
        ? { path: targetArg }
        : {};
  return {
    kind,
    cwd,
    call: {
      assistantId: "simulate",
      callId: "simulate",
      name: toolName,
      effect: "unknown",
      arguments: args,
    },
    preview,
    digest: "simulate",
  };
}

export function createGovernanceRoutes(options: GovernanceRouteOptions) {
  let saving = Promise.resolve();

  function resolveConfigDirectory(): string {
    if (options.configDirectory) return options.configDirectory;
    const first = options.configs.values().next().value;
    return first?.configDirectory ?? globalConfigDirectory();
  }

  async function resolveContext(requestedProjectId: string | null) {
    const configDirectory = resolveConfigDirectory();
    const defaults: GlobalDefaults = await readGlobalDefaults(configDirectory).catch(() => ({}));
    const skillsSettings = defaults.skills ?? options.configs.values().next().value?.skills ?? defaultSkillsSettings;
    const permissionsSettings = defaults.permissions ?? defaultPermissionsSettings;

    let projectId: string | undefined;
    let projectConfig: AppConfig | undefined;
    if (requestedProjectId) {
      const found = options.configs.get(requestedProjectId);
      if (!found) fail(404, "PROJECT_NOT_FOUND");
      projectId = requestedProjectId;
      projectConfig = found;
    } else {
      const firstId = options.configs.keys().next().value;
      if (firstId) {
        projectId = firstId;
        projectConfig = options.configs.get(firstId);
      }
    }

    const projects: GovernanceProjectSummary[] = await Promise.all(
      [...options.configs].map(async ([id, entry]) => ({
        id,
        name: entry.projectName || basename(entry.workspaceRoot) || entry.workspaceRoot,
        path: entry.workspaceRoot,
        trusted: await isProjectTrusted(skillsSettings, entry.workspaceRoot),
      })),
    );

    return {
      configDirectory,
      skillsSettings,
      permissionsSettings,
      projectId,
      projectConfig,
      projects,
    };
  }

  async function buildPermissionsView(requestedProjectId: string | null): Promise<PermissionsSettingsView> {
    const ctx = await resolveContext(requestedProjectId);
    const loaded = await loadRuntimePermissionRules(
      { permissions: ctx.permissionsSettings, skills: ctx.skillsSettings },
      ctx.projectConfig?.workspaceRoot,
    );
    const selectedProject = ctx.projectId && ctx.projectConfig
      ? ctx.projects.find(item => item.id === ctx.projectId)
      : undefined;

    return {
      configPath: join(ctx.configDirectory, "config.yaml"),
      ...(ctx.projectId ? { projectId: ctx.projectId } : {}),
      projects: ctx.projects,
      user: {
        allow: [...loaded.user.allow],
        ask: [...loaded.user.ask],
        deny: [...loaded.user.deny],
      },
      ...(selectedProject && ctx.projectConfig && loaded.projectPath
        ? {
            project: {
              id: selectedProject.id,
              name: selectedProject.name,
              workspaceRoot: ctx.projectConfig.workspaceRoot,
              path: loaded.projectPath,
              exists: loaded.projectExists,
              trusted: loaded.projectTrusted,
              rules: {
                allow: [...loaded.project.allow],
                ask: [...loaded.project.ask],
                deny: [...loaded.project.deny],
              },
            },
          }
        : {}),
      diagnostics: loaded.diagnostics,
    };
  }

  async function buildHooksView(requestedProjectId: string | null): Promise<HooksSettingsView> {
    const ctx = await resolveContext(requestedProjectId);
    const loaded = await loadRuntimeHooks(
      { configDirectory: ctx.configDirectory, skills: ctx.skillsSettings },
      ctx.projectConfig?.workspaceRoot,
    );
    return {
      ...(ctx.projectId ? { projectId: ctx.projectId } : {}),
      projects: ctx.projects,
      hooks: loaded.hooks.map(rule => ({
        ...(rule.id ? { id: rule.id } : {}),
        event: rule.event,
        ...(rule.matcher ? { matcher: rule.matcher } : {}),
        command: rule.command,
        ...(rule.timeoutMs !== undefined ? { timeoutMs: rule.timeoutMs } : {}),
        ...(rule.failClosed !== undefined ? { failClosed: rule.failClosed } : {}),
        source: rule.source ?? "user",
      })),
      sources: loaded.sources.map(source => ({
        source: source.source,
        path: source.path,
        exists: source.exists,
        trusted: source.trusted,
        loaded: source.loaded,
      })),
      diagnostics: loaded.diagnostics.map(diagnostic => ({
        severity: diagnostic.severity,
        code: diagnostic.code,
        path: diagnostic.path,
        ...(diagnostic.detail ? { detail: diagnostic.detail } : {}),
      })),
    };
  }

  async function buildInstructionsView(requestedProjectId: string | null): Promise<InstructionsSettingsView> {
    const ctx = await resolveContext(requestedProjectId);
    const info = await loadRuntimeInstructionsInfo(
      { configDirectory: ctx.configDirectory },
      ctx.projectConfig?.workspaceRoot,
    );
    const selectedProject = ctx.projectId && ctx.projectConfig
      ? ctx.projects.find(item => item.id === ctx.projectId)
      : undefined;
    return {
      ...(ctx.projectId ? { projectId: ctx.projectId } : {}),
      projects: ctx.projects,
      global: info.global,
      ...(selectedProject && ctx.projectConfig && info.project
        ? {
            project: {
              id: selectedProject.id,
              name: selectedProject.name,
              workspaceRoot: ctx.projectConfig.workspaceRoot,
              sources: info.project.sources,
              diagnostics: info.project.diagnostics,
              totalActiveBytes: info.project.totalActiveBytes,
              maxBytes: info.project.maxBytes,
              maxDynamicBytes: info.project.maxDynamicBytes,
            },
          }
        : {}),
    };
  }

  async function buildMcpView(requestedProjectId: string | null): Promise<McpSettingsView> {
    const ctx = await resolveContext(requestedProjectId);
    const loaded = await loadRuntimeMcpConfig(
      { configDirectory: ctx.configDirectory, skills: ctx.skillsSettings },
      ctx.projectConfig?.workspaceRoot,
    );
    const servers: SanitizedMcpServerView[] = [
      ...loaded.servers.map(server => sanitizeMcpServerForView(server, true)),
      ...loaded.untrustedServers.map(server => sanitizeMcpServerForView(server, false)),
    ];
    return {
      userConfigPath: userMcpConfigPath(ctx.configDirectory),
      ...(ctx.projectId ? { projectId: ctx.projectId } : {}),
      projects: ctx.projects,
      servers,
      sources: loaded.sources,
      diagnostics: loaded.diagnostics,
    };
  }

  return async (request: Request, url: URL): Promise<Response> => {
    const path = url.pathname;
    const requestedProjectId = url.searchParams.get("projectId");

    if (path === "/api/settings/permissions") {
      if (request.method !== "GET") return fail(405, "METHOD_NOT_ALLOWED");
      return Response.json(await buildPermissionsView(requestedProjectId));
    }

    if (path === "/api/settings/permissions/rules") {
      if (request.method !== "POST" && request.method !== "DELETE") {
        return fail(405, "METHOD_NOT_ALLOWED");
      }
      const body = await jsonBody(request);
      if (!isBucket(body.bucket)) return fail(400, "INVALID_PERMISSION_BUCKET");
      if (typeof body.rule !== "string" || !body.rule.trim()) return fail(400, "INVALID_PERMISSION_RULE");
      const rawRule = body.rule.trim();
      const parsed = parsePermissionRule(rawRule);
      if (!parsed) return fail(400, "INVALID_PERMISSION_RULE");
      const bucket = body.bucket;
      const bodyProjectId = typeof body.projectId === "string" && body.projectId.trim()
        ? body.projectId.trim()
        : requestedProjectId;

      const work = saving.catch(() => undefined).then(async () => {
        const configDirectory = resolveConfigDirectory();
        const defaults = await readGlobalDefaults(configDirectory).catch((): GlobalDefaults => ({}));
        const current = defaults.permissions ?? defaultPermissionsSettings;
        const list = [...current[bucket]];

        let changed = false;
        let nextList: string[];
        if (request.method === "POST") {
          const alreadyPresent = list.some(entry => {
            const existing = parsePermissionRule(entry);
            return existing ? existing.canonical === parsed.canonical : entry.trim() === parsed.canonical;
          });
          if (alreadyPresent) {
            nextList = list;
          } else {
            if (list.length >= MAX_RULES_PER_BUCKET) fail(400, "PERMISSION_RULE_LIMIT_EXCEEDED");
            nextList = [...list, parsed.canonical];
            changed = true;
          }
        } else {
          nextList = list.filter(entry => {
            const existing = parsePermissionRule(entry);
            const matches = existing
              ? existing.canonical === parsed.canonical
              : entry.trim() === rawRule || entry.trim() === parsed.canonical;
            if (matches) changed = true;
            return !matches;
          });
        }

        if (changed) {
          const updated = await updatePermissionsSettings(configDirectory, { [bucket]: nextList });
          await options.onPermissionsChanged?.(updated);
          options.onChanged?.();
        }
        const view = await buildPermissionsView(bodyProjectId);
        return {
          ...view,
          canonical: parsed.canonical,
          changed,
        };
      });
      saving = work.then(() => undefined, () => undefined);
      return Response.json(await work);
    }

    if (path === "/api/settings/permissions/simulate") {
      if (request.method !== "POST") return fail(405, "METHOD_NOT_ALLOWED");
      const body = await jsonBody(request);
      const rawTool = typeof body.tool === "string" ? body.tool.trim() : "";
      const normalized = normalizePermissionToolName(rawTool);
      if (!normalized || normalized === "*") return fail(400, "INVALID_TOOL");
      const toolName = normalized === "write" ? "edit_file" : normalized;

      const target = typeof body.target === "string" ? body.target.trim() : "";
      if (target.length > MAX_TARGET_LENGTH || target.includes("\0")) return fail(400, "INVALID_TARGET");

      const mode: PermissionMode = body.mode === undefined
        ? "ask"
        : isPermissionMode(body.mode)
          ? body.mode
          : fail(400, "INVALID_PERMISSION_MODE");
      const interactionMode: InteractionMode = body.interactionMode === undefined
        ? "default"
        : isInteractionMode(body.interactionMode)
          ? body.interactionMode
          : fail(400, "INVALID_INTERACTION_MODE");
      const bodyProjectId = typeof body.projectId === "string" && body.projectId.trim()
        ? body.projectId.trim()
        : requestedProjectId;

      const ctx = await resolveContext(bodyProjectId);
      const cwd = ctx.projectConfig?.workspaceRoot ?? process.cwd();
      const loaded = await loadRuntimePermissionRules(
        { permissions: ctx.permissionsSettings, skills: ctx.skillsSettings },
        ctx.projectConfig?.workspaceRoot,
      );
      const syntheticAction = buildSyntheticAction(toolName, target, cwd);
      const evaluation = evaluatePermissionPolicy(
        mode,
        syntheticAction,
        interactionMode,
        {
          user: loaded.user,
          project: loaded.project,
        },
      );
      const result: PermissionSimulationResult = {
        tool: toolName,
        target: target || (toolName === "run_command" ? "echo test" : "."),
        mode,
        interactionMode,
        decision: evaluation.decision,
        source: evaluation.source,
        ...(evaluation.matchedRule ? { matchedRule: evaluation.matchedRule } : {}),
        ...(evaluation.ruleOrigin ? { ruleOrigin: evaluation.ruleOrigin } : {}),
        ...(evaluation.reason ? { reason: evaluation.reason } : {}),
      };
      return Response.json(result);
    }

    if (path === "/api/settings/hooks") {
      if (request.method !== "GET") return fail(405, "METHOD_NOT_ALLOWED");
      return Response.json(await buildHooksView(requestedProjectId));
    }

    if (path === "/api/settings/instructions") {
      if (request.method !== "GET") return fail(405, "METHOD_NOT_ALLOWED");
      return Response.json(await buildInstructionsView(requestedProjectId));
    }

    if (path === "/api/settings/mcp") {
      if (request.method !== "GET") return fail(405, "METHOD_NOT_ALLOWED");
      return Response.json(await buildMcpView(requestedProjectId));
    }

    if (path === "/api/settings/mcp/test") {
      if (request.method !== "POST") return fail(405, "METHOD_NOT_ALLOWED");
      const body = await jsonBody(request);
      const serverName = typeof body.serverName === "string" ? body.serverName.trim() : "";
      if (!serverName || serverName.length > 64) return fail(400, "INVALID_MCP_SERVER");
      const bodyProjectId = typeof body.projectId === "string" && body.projectId.trim()
        ? body.projectId.trim()
        : requestedProjectId;
      const ctx = await resolveContext(bodyProjectId);
      const loaded = await loadRuntimeMcpConfig(
        { configDirectory: ctx.configDirectory, skills: ctx.skillsSettings },
        ctx.projectConfig?.workspaceRoot,
      );
      const untrusted = loaded.untrustedServers.find(s => s.name === serverName);
      if (untrusted && !loaded.servers.some(s => s.name === serverName)) {
        return fail(403, "MCP_PROJECT_UNTRUSTED");
      }
      const target = loaded.servers.find(s => s.name === serverName);
      if (!target) return fail(404, "MCP_SERVER_NOT_FOUND");
      const status = await testMcpServer(target, {
        cwd: ctx.projectConfig?.workspaceRoot,
        timeoutMs: Math.min(target.timeoutMs ?? 15_000, 15_000),
        signal: request.signal,
      });
      const response: McpTestResponse = { status };
      return Response.json(response);
    }

    return fail(404, "NOT_FOUND");
  };
}
