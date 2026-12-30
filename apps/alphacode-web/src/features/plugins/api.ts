import { SessionApiError } from "@/features/sessions/api";
import type { McpServerView, McpTestStatusView } from "@/features/settings/governance-api";

export type PluginConnectionState = "not_installed" | "disabled" | "auth_required" | "ready" | "connected";
export type PluginCategory = "creativity" | "developer" | "productivity" | "extension";
export type PluginIconKey = "figma" | "github" | "linear" | "notion" | "playwright" | "context7" | "sentry";

export interface PluginCredentialFieldView {
  key: string;
  label: string;
  placeholder?: string;
  required?: boolean;
  secret?: boolean;
  target: "header" | "env";
  headerName?: string;
  headerPrefix?: string;
  envVar?: string;
}

export interface PluginAuthView {
  kind: "none" | "oauth" | "credential";
  trigger?: "on_install" | "on_use";
  mcpServerName?: string;
  credentialFields?: PluginCredentialFieldView[];
}

export interface MarketplacePluginSummary {
  id: string;
  version: string;
  displayName: string;
  developerName: string;
  category: PluginCategory;
  iconKey?: PluginIconKey;
  brandColor?: string;
  tagline: string;
  taglineZh: string;
  curated: boolean;
  installed: boolean;
  enabled: boolean;
  source: "curated" | "builtin" | "user" | "profile" | "project" | "ephemeral";
  format?: "alphacode" | "codex";
  authKind: "none" | "oauth" | "credential";
  connectionState: PluginConnectionState;
  hasOAuthToken: boolean;
  hasStoredSecrets: boolean;
  mcpCount: number;
  skillCount: number;
  capabilities: string[];
}

export interface BuiltinPluginSummary {
  id: string;
  version: string;
  source: string;
  displayName?: string;
  description?: string;
  capabilities: string[];
  slot?: string;
  activeSlotOwner?: boolean;
  status: string;
  enabled: boolean;
  reason?: string;
}

export interface PluginsMarketplaceView {
  items: MarketplacePluginSummary[];
  builtins: BuiltinPluginSummary[];
  slotOwners: Record<string, string>;
  diagnostics: Array<{ code: string; severity: string; pluginId?: string; message: string }>;
  installedCount: number;
  connectedCount: number;
}

export interface PluginDetailSkillView {
  name: string;
  title: string;
  description: string;
  descriptionZh?: string;
}

export interface PluginDetailMcpServerView extends McpServerView {
  displayName?: string;
  description?: string;
  descriptionZh?: string;
}

export interface PluginDetailView extends MarketplacePluginSummary {
  longDescription: string;
  longDescriptionZh: string;
  websiteUrl?: string;
  privacyPolicyUrl?: string;
  termsOfServiceUrl?: string;
  defaultPrompts: string[];
  defaultPromptsZh: string[];
  auth?: PluginAuthView;
  mcpServers: PluginDetailMcpServerView[];
  skills: PluginDetailSkillView[];
  slot?: string;
  reason?: string;
}

export interface InstallPluginResponse {
  ok: boolean;
  detail?: PluginDetailView;
  nextAction: "oauth" | "credentials" | "ready";
  requiresNewSession: boolean;
}

export interface StartPluginOAuthResponse {
  ok: boolean;
  flowId: string;
  authorizationUrl: string;
  redirectUri: string;
  serverName: string;
  pluginId?: string;
  message?: string;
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
    const errorBody = await response.json().catch(() => ({})) as { code?: string; message?: string };
    throw new SessionApiError(response.status, errorBody.message ?? errorBody.code ?? `HTTP_${response.status}`);
  }
  if (!response.headers.get("content-type")?.includes("application/json")) {
    throw new SessionApiError(response.status, "API_UNAVAILABLE");
  }
  return await response.json() as T;
}

export const pluginsMarketplaceQueryKey = (projectId?: string) =>
  ["plugins", "marketplace", projectId ?? "global"] as const;

export const pluginDetailQueryKey = (pluginId: string, projectId?: string) =>
  ["plugins", "detail", pluginId, projectId ?? "global"] as const;

export function getPluginsMarketplace(
  signal: AbortSignal,
  projectId?: string,
): Promise<PluginsMarketplaceView> {
  const query = projectId ? `?projectId=${encodeURIComponent(projectId)}` : "";
  return requestJson<PluginsMarketplaceView>(`/api/plugins/marketplace${query}`, signal);
}

export function getPluginDetail(
  pluginId: string,
  signal: AbortSignal,
  projectId?: string,
): Promise<PluginDetailView> {
  const query = projectId ? `?projectId=${encodeURIComponent(projectId)}` : "";
  return requestJson<PluginDetailView>(`/api/plugins/detail/${encodeURIComponent(pluginId)}${query}`, signal);
}

export function installPlugin(input: {
  marketplaceId?: string;
  url?: string;
  source?: string;
}): Promise<InstallPluginResponse> {
  return requestJson<InstallPluginResponse>("/api/plugins/install", AbortSignal.timeout(45_000), input, "POST");
}

export function togglePluginEnabled(pluginId: string, enabled: boolean): Promise<{ ok: boolean }> {
  return requestJson<{ ok: boolean }>(
    `/api/plugins/${encodeURIComponent(pluginId)}`,
    AbortSignal.timeout(15_000),
    { enabled },
    "PATCH",
  );
}

export function uninstallPlugin(pluginId: string): Promise<{ ok: boolean }> {
  return requestJson<{ ok: boolean }>(
    `/api/plugins/${encodeURIComponent(pluginId)}`,
    AbortSignal.timeout(15_000),
    undefined,
    "DELETE",
  );
}

export function startPluginOAuth(pluginId: string, serverName?: string): Promise<StartPluginOAuthResponse> {
  return requestJson<StartPluginOAuthResponse>(
    `/api/plugins/actions/${encodeURIComponent(pluginId)}/oauth/start`,
    AbortSignal.timeout(20_000),
    serverName ? { serverName } : {},
    "POST",
  );
}

export function disconnectPluginOAuth(pluginId: string): Promise<{ ok: boolean; detail?: PluginDetailView }> {
  return requestJson<{ ok: boolean; detail?: PluginDetailView }>(
    `/api/plugins/actions/${encodeURIComponent(pluginId)}/oauth/disconnect`,
    AbortSignal.timeout(15_000),
    {},
    "POST",
  );
}

export function savePluginCredentials(
  pluginId: string,
  values: Record<string, string>,
): Promise<{ ok: boolean; detail?: PluginDetailView }> {
  return requestJson<{ ok: boolean; detail?: PluginDetailView }>(
    `/api/plugins/actions/${encodeURIComponent(pluginId)}/credentials`,
    AbortSignal.timeout(15_000),
    { values },
    "POST",
  );
}

export function testPluginMcp(pluginId: string): Promise<{ ok: boolean; statuses: McpTestStatusView[] }> {
  return requestJson<{ ok: boolean; statuses: McpTestStatusView[] }>(
    `/api/plugins/actions/${encodeURIComponent(pluginId)}/test`,
    AbortSignal.timeout(25_000),
    {},
    "POST",
  );
}
