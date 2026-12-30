import { SessionApiError } from "@/features/sessions/api";

export type PermissionRuleBucket = "allow" | "ask" | "deny";
export type PermissionRuleSource = "user" | "project" | "session";
export type LifecycleHookEvent = "PreToolUse" | "PostToolUse" | "Stop";

export interface GovernanceProjectSummary {
  id: string;
  name: string;
  path: string;
  trusted: boolean;
}

export interface PermissionRuleDiagnostic {
  severity: "warning" | "error";
  code: string;
  path: string;
  detail?: string;
}

export interface PermissionsSettingsView {
  configPath: string;
  projectId?: string;
  projects: GovernanceProjectSummary[];
  user: {
    allow: string[];
    ask: string[];
    deny: string[];
  };
  project?: {
    id: string;
    name: string;
    workspaceRoot: string;
    path: string;
    exists: boolean;
    trusted: boolean;
    rules: {
      allow: string[];
      ask: string[];
      deny: string[];
    };
  };
  diagnostics: PermissionRuleDiagnostic[];
}

export interface PermissionRuleMutationResponse extends PermissionsSettingsView {
  canonical: string;
  changed: boolean;
}

export interface PermissionSimulationInput {
  tool: string;
  target?: string;
  mode?: "ask" | "auto" | "full";
  interactionMode?: "default" | "plan";
  projectId?: string;
  scope?: "global";
}

export interface PermissionSimulationResult {
  tool: string;
  target: string;
  mode: "ask" | "auto" | "full";
  interactionMode: "default" | "plan";
  decision: "allow" | "ask" | "deny";
  source: "deny" | "ask" | "allow" | "plan" | "mode";
  matchedRule?: string;
  ruleOrigin?: PermissionRuleSource;
  reason?: string;
}

export interface HooksSettingsRule {
  id?: string;
  event: LifecycleHookEvent;
  matcher?: string;
  command: string;
  timeoutMs?: number;
  failClosed?: boolean;
  source: "user" | "project";
}

export interface HooksSettingsSource {
  source: "user" | "project";
  path: string;
  exists: boolean;
  trusted: boolean;
  loaded: number;
}

export interface HooksSettingsDiagnostic {
  severity: "warning" | "error";
  code: string;
  path: string;
  detail?: string;
}

export interface HooksSettingsView {
  projectId?: string;
  projects: GovernanceProjectSummary[];
  hooks: HooksSettingsRule[];
  sources: HooksSettingsSource[];
  diagnostics: HooksSettingsDiagnostic[];
}

export type ProjectInstructionLayerKind = "root" | "local" | "import" | "rule" | "nested";

export interface ProjectInstructionSourceView {
  path: string;
  kind: ProjectInstructionLayerKind;
  bytes: number;
  active: boolean;
  paths?: string[];
  description?: string;
  importedFrom?: string;
  activatedBy?: string;
}

export interface ProjectInstructionDiagnosticView {
  severity: "warning" | "error";
  code: string;
  path: string;
  detail?: string;
}

export interface InstructionsSettingsView {
  projectId?: string;
  projects: GovernanceProjectSummary[];
  global: {
    path: string;
    exists: boolean;
    bytes: number;
    content?: string;
  };
  project?: {
    id: string;
    name: string;
    workspaceRoot: string;
    sources: ProjectInstructionSourceView[];
    diagnostics: ProjectInstructionDiagnosticView[];
    totalActiveBytes: number;
    maxBytes: number;
    maxDynamicBytes: number;
  };
}

export interface McpServerView {
  name: string;
  transport: "stdio" | "http";
  scope: "user" | "project" | "plugin";
  sourcePath: string;
  pluginId?: string;
  disabled: boolean;
  trusted: boolean;
  hasOAuthToken?: boolean;
  hasStoredSecrets?: boolean;
  timeoutMs?: number;
  command?: string;
  args?: string[];
  cwd?: string;
  envKeys?: string[];
  url?: string;
  headerKeys?: string[];
}

export interface McpSourceView {
  scope: "user" | "project" | "plugin";
  path: string;
  pluginId?: string;
  exists: boolean;
  trusted: boolean;
  loaded: number;
}

export interface McpDiagnosticView {
  severity: "warning" | "error";
  code: string;
  path: string;
  server?: string;
  detail?: string;
}

export interface McpSettingsView {
  userConfigPath: string;
  projectId?: string;
  projects: GovernanceProjectSummary[];
  servers: McpServerView[];
  sources: McpSourceView[];
  diagnostics: McpDiagnosticView[];
}

export interface McpDiscoveredToolView {
  name: string;
  qualifiedName: string;
  serverName: string;
  description: string;
  annotations?: {
    title?: string;
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
}

export interface McpTestStatusView {
  name: string;
  transport: "stdio" | "http";
  scope: "user" | "project" | "plugin";
  sourcePath: string;
  pluginId?: string;
  disabled: boolean;
  status: "connected" | "disabled" | "error" | "untrusted" | "auth_required";
  tools: McpDiscoveredToolView[];
  serverInfo?: { name?: string; version?: string };
  protocolVersion?: string;
  latencyMs?: number;
  error?: string;
}

export interface McpTestResponse {
  status: McpTestStatusView;
}

async function requestJson<T>(
  path: string,
  signal: AbortSignal,
  body?: unknown,
  method = body === undefined ? "GET" : "POST",
): Promise<T> {
  const response = await fetch(path, {
    method,
    signal,
    credentials: "omit",
    redirect: "error",
    cache: "no-store",
    headers: {
      Accept: "application/json",
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) {
    const errorBody = await response.json().catch(() => ({})) as { code?: string };
    throw new SessionApiError(response.status, errorBody.code ?? `HTTP_${response.status}`);
  }
  if (!response.headers.get("content-type")?.includes("application/json")) {
    throw new SessionApiError(response.status, "API_UNAVAILABLE");
  }
  return await response.json() as T;
}

function governanceScopeQuery(projectId?: string): string {
  return projectId
    ? `?projectId=${encodeURIComponent(projectId)}`
    : "?scope=global";
}

export const permissionsSettingsQueryKey = (projectId?: string) =>
  ["settings", "permissions", projectId ?? "global"] as const;

export const hooksSettingsQueryKey = (projectId?: string) =>
  ["settings", "hooks", projectId ?? "global"] as const;

export const instructionsSettingsQueryKey = (projectId?: string) =>
  ["settings", "instructions", projectId ?? "global"] as const;

export const mcpSettingsQueryKey = (projectId?: string) =>
  ["settings", "mcp", projectId ?? "global"] as const;

export function getPermissionsSettings(
  signal: AbortSignal,
  projectId?: string,
): Promise<PermissionsSettingsView> {
  return requestJson<PermissionsSettingsView>(`/api/settings/permissions${governanceScopeQuery(projectId)}`, signal);
}

export function addPermissionRule(input: {
  bucket: PermissionRuleBucket;
  rule: string;
  projectId?: string;
  scope?: "global";
}): Promise<PermissionRuleMutationResponse> {
  return requestJson<PermissionRuleMutationResponse>(
    "/api/settings/permissions/rules",
    AbortSignal.timeout(15_000),
    input.projectId ? input : { ...input, scope: input.scope ?? "global" },
    "POST",
  );
}

export function removePermissionRule(input: {
  bucket: PermissionRuleBucket;
  rule: string;
  projectId?: string;
  scope?: "global";
}): Promise<PermissionRuleMutationResponse> {
  return requestJson<PermissionRuleMutationResponse>(
    "/api/settings/permissions/rules",
    AbortSignal.timeout(15_000),
    input.projectId ? input : { ...input, scope: input.scope ?? "global" },
    "DELETE",
  );
}

export function simulatePermissionRule(
  input: PermissionSimulationInput,
): Promise<PermissionSimulationResult> {
  return requestJson<PermissionSimulationResult>(
    "/api/settings/permissions/simulate",
    AbortSignal.timeout(15_000),
    input.projectId ? input : { ...input, scope: input.scope ?? "global" },
    "POST",
  );
}

export function getHooksSettings(
  signal: AbortSignal,
  projectId?: string,
): Promise<HooksSettingsView> {
  return requestJson<HooksSettingsView>(`/api/settings/hooks${governanceScopeQuery(projectId)}`, signal);
}

export function addUserHook(input: {
  event: LifecycleHookEvent;
  matcher?: string;
  command: string;
  failClosed?: boolean;
}): Promise<HooksSettingsView> {
  return requestJson<HooksSettingsView>(
    "/api/settings/hooks",
    AbortSignal.timeout(15_000),
    { ...input, scope: "global" },
    "POST",
  );
}

export function removeUserHook(input: {
  event: LifecycleHookEvent;
  matcher?: string;
  command: string;
}): Promise<HooksSettingsView> {
  return requestJson<HooksSettingsView>(
    "/api/settings/hooks",
    AbortSignal.timeout(15_000),
    { ...input, scope: "global" },
    "DELETE",
  );
}

export function getInstructionsSettings(
  signal: AbortSignal,
  projectId?: string,
): Promise<InstructionsSettingsView> {
  return requestJson<InstructionsSettingsView>(`/api/settings/instructions${governanceScopeQuery(projectId)}`, signal);
}

export function saveGlobalInstructions(content: string): Promise<InstructionsSettingsView> {
  return requestJson<InstructionsSettingsView>(
    "/api/settings/instructions",
    AbortSignal.timeout(15_000),
    { content, scope: "global" },
    "PUT",
  );
}

export function getMcpSettings(
  signal: AbortSignal,
  projectId?: string,
): Promise<McpSettingsView> {
  return requestJson<McpSettingsView>(`/api/settings/mcp${governanceScopeQuery(projectId)}`, signal);
}

export function saveUserMcpServer(input: {
  name: string;
  transport: "http" | "stdio";
  url?: string;
  headers?: Record<string, string>;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  disabled?: boolean;
}): Promise<McpSettingsView> {
  return requestJson<McpSettingsView>(
    "/api/settings/mcp/servers",
    AbortSignal.timeout(15_000),
    { ...input, scope: "global" },
    "POST",
  );
}

export function startMcpServerOAuth(input: {
  serverName: string;
  projectId?: string;
  scope?: "global";
}): Promise<{ ok: boolean; flowId: string; authorizationUrl: string; serverName: string }> {
  return requestJson(
    "/api/settings/mcp/oauth/start",
    AbortSignal.timeout(20_000),
    input.projectId ? input : { ...input, scope: input.scope ?? "global" },
    "POST",
  );
}

export function disconnectMcpServerOAuth(input: {
  serverName: string;
  projectId?: string;
  scope?: "global";
}): Promise<McpSettingsView> {
  return requestJson<McpSettingsView>(
    "/api/settings/mcp/oauth/disconnect",
    AbortSignal.timeout(15_000),
    input.projectId ? input : { ...input, scope: input.scope ?? "global" },
    "POST",
  );
}

export function toggleUserMcpServer(input: {
  name: string;
  disabled: boolean;
}): Promise<McpSettingsView> {
  return requestJson<McpSettingsView>(
    "/api/settings/mcp/servers",
    AbortSignal.timeout(15_000),
    { ...input, scope: "global" },
    "PATCH",
  );
}

export function removeUserMcpServer(name: string): Promise<McpSettingsView> {
  return requestJson<McpSettingsView>(
    "/api/settings/mcp/servers",
    AbortSignal.timeout(15_000),
    { name, scope: "global" },
    "DELETE",
  );
}

export function testMcpServerConnection(input: {
  serverName: string;
  projectId?: string;
  scope?: "global";
}): Promise<McpTestResponse> {
  return requestJson<McpTestResponse>(
    "/api/settings/mcp/test",
    AbortSignal.timeout(20_000),
    input.projectId ? input : { ...input, scope: input.scope ?? "global" },
    "POST",
  );
}
