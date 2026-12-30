import { join } from "node:path";
import {
  loadMcpConfig,
  type McpConfigLoadResult,
  type McpDiagnostic,
  type McpPluginConfigPath,
  type McpServerConfig,
  type McpServerRuntimeStatus,
  type McpSourceStatus,
  type McpToolDefinition,
} from "@alpha/coding-agent";
import type { AppConfig } from "../config";
import { defaultSkillsSettings, globalConfigDirectory } from "../global-config";
import { applyStoredSecretsToMcpServer } from "./mcp-auth";
import { isProjectTrusted } from "./skills";

export function userMcpConfigPath(configDirectory?: string): string {
  return join(configDirectory ?? globalConfigDirectory(), "mcp.json");
}

export function projectMcpConfigPaths(projectRoot: string): readonly string[] {
  return [
    join(projectRoot, ".alphacode", "mcp.json"),
    join(projectRoot, ".mcp.json"),
  ];
}

export async function loadRuntimeMcpConfig(
  config: Pick<AppConfig, "configDirectory" | "skills" | "projectRoot">,
  cwd?: string,
  env?: Readonly<Record<string, string | undefined>>,
  options?: { readonly pluginConfigPaths?: readonly McpPluginConfigPath[] },
): Promise<McpConfigLoadResult> {
  const settings = config.skills ?? defaultSkillsSettings;
  const projectRoot = config.projectRoot ?? cwd;
  const projectTrusted = projectRoot ? await isProjectTrusted(settings, projectRoot) : false;
  const configDir = config.configDirectory ?? globalConfigDirectory();
  const loaded = await loadMcpConfig({
    userConfigPath: userMcpConfigPath(configDir),
    ...(projectRoot ? { projectConfigPaths: projectMcpConfigPaths(projectRoot) } : {}),
    ...(options?.pluginConfigPaths?.length ? { pluginConfigPaths: options.pluginConfigPaths } : {}),
    projectTrusted,
    ...(env ? { env } : {}),
  });
  if (loaded.servers.length === 0) return loaded;
  const hydratedServers = await Promise.all(
    loaded.servers.map(server => applyStoredSecretsToMcpServer(configDir, server)),
  );
  return Object.freeze({
    ...loaded,
    servers: Object.freeze(hydratedServers),
  });
}

export interface SanitizedMcpServerView {
  readonly name: string;
  readonly transport: "stdio" | "http";
  readonly scope: "user" | "project" | "plugin";
  readonly sourcePath: string;
  readonly pluginId?: string;
  readonly disabled: boolean;
  readonly trusted: boolean;
  readonly hasOAuthToken?: boolean;
  readonly hasStoredSecrets?: boolean;
  readonly timeoutMs?: number;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly cwd?: string;
  readonly envKeys?: readonly string[];
  readonly url?: string;
  readonly headerKeys?: readonly string[];
}

/** Strips resolved env/header secret values so API responses never expose credentials. */
export function sanitizeMcpServerForView(
  server: McpServerConfig,
  trusted: boolean,
  authMeta?: { readonly hasOAuthToken?: boolean; readonly hasStoredSecrets?: boolean },
): SanitizedMcpServerView {
  if (server.transport === "stdio") {
    return {
      name: server.name,
      transport: "stdio",
      scope: server.scope,
      sourcePath: server.sourcePath,
      ...(server.pluginId ? { pluginId: server.pluginId } : {}),
      disabled: Boolean(server.disabled),
      trusted,
      ...(authMeta?.hasStoredSecrets ? { hasStoredSecrets: true } : {}),
      ...(server.timeoutMs !== undefined ? { timeoutMs: server.timeoutMs } : {}),
      command: server.command,
      args: server.args,
      ...(server.cwd ? { cwd: server.cwd } : {}),
      ...(server.envKeys.length > 0 ? { envKeys: server.envKeys } : {}),
    };
  }
  return {
    name: server.name,
    transport: "http",
    scope: server.scope,
    sourcePath: server.sourcePath,
    ...(server.pluginId ? { pluginId: server.pluginId } : {}),
    disabled: Boolean(server.disabled),
    trusted,
    ...(authMeta?.hasOAuthToken ? { hasOAuthToken: true } : {}),
    ...(authMeta?.hasStoredSecrets ? { hasStoredSecrets: true } : {}),
    ...(server.timeoutMs !== undefined ? { timeoutMs: server.timeoutMs } : {}),
    url: server.url,
    ...(server.headerKeys.length > 0 ? { headerKeys: server.headerKeys } : {}),
  };
}

export interface FormatMcpStatusOptions {
  readonly statuses: readonly McpServerRuntimeStatus[];
  readonly sources: readonly McpSourceStatus[];
  readonly diagnostics: readonly McpDiagnostic[];
  readonly tools: readonly McpToolDefinition[];
  readonly showTools?: boolean;
}

export function formatMcpStatus(options: FormatMcpStatusOptions): string {
  const { statuses, sources, diagnostics, tools, showTools = false } = options;
  const connected = statuses.filter(s => s.status === "connected");
  const lines: string[] = [];

  lines.push(`MCP Servers (${connected.length}/${statuses.length} connected, ${tools.length} tool${tools.length === 1 ? "" : "s"})`);

  if (statuses.length === 0) {
    lines.push("No MCP servers configured.");
    const userSource = sources.find(s => s.scope === "user");
    const projectSource = sources.find(s => s.scope === "project");
    if (userSource) lines.push(`- User config: ${userSource.path}`);
    if (projectSource) lines.push(`- Project config: ${projectSource.path} (or .mcp.json)`);
  } else {
    for (const server of statuses) {
      const stateLabel = server.status === "connected"
        ? `connected (${server.tools.length} tool${server.tools.length === 1 ? "" : "s"}${server.latencyMs !== undefined ? `, ${server.latencyMs}ms` : ""})`
        : server.status === "disabled"
          ? "disabled"
          : server.status === "untrusted"
            ? "untrusted project (skipped)"
            : server.status === "auth_required"
              ? "authentication required (connect in Plugins)"
              : `error: ${server.error ?? "connection failed"}`;
      lines.push(`- ${server.name} [${server.transport}, ${server.scope}] — ${stateLabel}`);
      if (showTools && server.tools.length > 0) {
        for (const tool of server.tools) {
          const modeTag = tool.annotations?.readOnlyHint ? "read-only" : "mutating/ask";
          lines.push(`  • ${tool.qualifiedName} (${modeTag}) — ${tool.description}`);
        }
      }
    }
    if (!showTools && tools.length > 0) {
      lines.push("Tip: run `/mcp tools` to inspect discovered tool names and annotations.");
    }
  }

  if (diagnostics.length > 0) {
    lines.push("Diagnostics:");
    for (const d of diagnostics) {
      const target = d.server ? `${d.server}: ` : "";
      lines.push(`- [${d.severity}] ${d.code}: ${target}${d.detail ?? d.path}`);
    }
  }

  return lines.join("\n");
}
