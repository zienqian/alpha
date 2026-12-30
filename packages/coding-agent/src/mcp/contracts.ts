import type { JsonObject, Tool } from '@alpha/adk/core';
import type { CodingContext } from '../contracts';
import type { McpOAuthAuthProvider } from './oauth';

export type McpTransport = 'stdio' | 'http';
export type McpServerScope = 'user' | 'project' | 'plugin';
export type McpServerStatusState = 'connected' | 'disabled' | 'error' | 'untrusted' | 'auth_required';

export interface McpServerBaseConfig {
  readonly name: string;
  readonly transport: McpTransport;
  readonly scope: McpServerScope;
  readonly sourcePath: string;
  readonly pluginId?: string;
  readonly disabled?: boolean;
  readonly timeoutMs?: number;
}

export interface McpStdioServerConfig extends McpServerBaseConfig {
  readonly transport: 'stdio';
  readonly command: string;
  readonly args: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly envKeys: readonly string[];
  readonly cwd?: string;
}

export interface McpHttpServerConfig extends McpServerBaseConfig {
  readonly transport: 'http';
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly headerKeys: readonly string[];
}

export type McpServerConfig = McpStdioServerConfig | McpHttpServerConfig;

export interface McpDiagnostic {
  readonly severity: 'warning' | 'error';
  readonly code: string;
  readonly path: string;
  readonly server?: string;
  readonly detail?: string;
}

export interface McpSourceStatus {
  readonly scope: McpServerScope;
  readonly path: string;
  readonly pluginId?: string;
  readonly exists: boolean;
  readonly trusted: boolean;
  readonly loaded: number;
}

export interface McpConfigLoadResult {
  readonly servers: readonly McpServerConfig[];
  readonly untrustedServers: readonly McpServerConfig[];
  readonly sources: readonly McpSourceStatus[];
  readonly diagnostics: readonly McpDiagnostic[];
}

export interface McpPluginConfigPath {
  readonly pluginId: string;
  readonly path: string;
  readonly trusted?: boolean;
}

export interface LoadMcpConfigOptions {
  readonly userConfigPath?: string;
  readonly projectConfigPaths?: readonly string[];
  readonly pluginConfigPaths?: readonly McpPluginConfigPath[];
  readonly projectTrusted?: boolean;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export interface McpToolAnnotations {
  readonly title?: string;
  readonly readOnlyHint?: boolean;
  readonly destructiveHint?: boolean;
  readonly idempotentHint?: boolean;
  readonly openWorldHint?: boolean;
}

export interface McpToolDefinition {
  readonly name: string;
  readonly qualifiedName: string;
  readonly serverName: string;
  readonly description: string;
  readonly inputSchema: JsonObject;
  readonly annotations?: McpToolAnnotations;
}

export interface McpServerRuntimeStatus {
  readonly name: string;
  readonly transport: McpTransport;
  readonly scope: McpServerScope;
  readonly sourcePath: string;
  readonly pluginId?: string;
  readonly disabled: boolean;
  readonly status: McpServerStatusState;
  readonly tools: readonly McpToolDefinition[];
  readonly serverInfo?: { readonly name?: string; readonly version?: string };
  readonly protocolVersion?: string;
  readonly latencyMs?: number;
  readonly error?: string;
}

export interface McpToolImage {
  readonly mediaType: string;
  readonly data: string;
  readonly bytes: number;
}

export interface StoredMcpToolImage {
  readonly uploadId: string;
  readonly path?: string;
  readonly mediaType: string;
  readonly size: number;
  readonly sha256?: string;
}

export interface McpToolCallResult {
  readonly content: string;
  readonly isError: boolean;
  readonly images?: readonly McpToolImage[];
}

export interface McpConnectOptions {
  readonly cwd?: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly fetchImpl?: typeof fetch;
  readonly authProvider?: McpOAuthAuthProvider;
  readonly onImage?: (
    image: McpToolImage,
    context: { readonly serverName: string; readonly toolName: string },
  ) => Promise<StoredMcpToolImage | undefined>;
}

export interface McpClientHandle {
  readonly server: McpServerConfig;
  readonly status: McpServerRuntimeStatus;
  callTool(toolName: string, args: JsonObject, signal?: AbortSignal): Promise<McpToolCallResult>;
  close(): Promise<void>;
}

export interface McpSessionManager<C = unknown> {
  readonly statuses: readonly McpServerRuntimeStatus[];
  readonly tools: readonly Tool<CodingContext<C>>[];
  readonly toolDefinitions: readonly McpToolDefinition[];
  readonly diagnostics: readonly McpDiagnostic[];
  close(): Promise<void>;
}
