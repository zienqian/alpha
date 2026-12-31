import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  buildMcpOAuthAuthorizationUrl,
  createOAuthState,
  createPkcePair,
  discoverMcpOAuthMetadata,
  exchangeMcpOAuthCode,
  isMcpOAuthTokenExpired,
  refreshMcpOAuthToken,
  registerMcpOAuthClient,
  type McpHttpServerConfig,
  type McpOAuthAuthProvider,
  type McpOAuthTokenEndpointAuthMethod,
  type McpOAuthTokens,
  type McpServerConfig,
} from "@alpha/coding-agent";

const MCP_AUTH_FILE = "mcp-auth.json";
const PENDING_FLOW_TTL_MS = 10 * 60 * 1000;
const MAX_PENDING_FLOWS = 32;

export interface StoredMcpOAuthRecord {
  readonly serverKey: string;
  readonly serverName?: string;
  readonly pluginId?: string;
  readonly url: string;
  readonly tokens: McpOAuthTokens;
  readonly updatedAt: string;
}

export interface StoredMcpSecretsRecord {
  readonly headers?: Readonly<Record<string, string>>;
  readonly env?: Readonly<Record<string, string>>;
  readonly updatedAt: string;
}

export interface McpAuthStoreData {
  readonly version: 1;
  readonly oauth: Record<string, StoredMcpOAuthRecord>;
  readonly secrets: Record<string, StoredMcpSecretsRecord>;
}

export function mcpAuthStorePath(configDirectory: string): string {
  return join(configDirectory, MCP_AUTH_FILE);
}

/** Deterministic key identifying an HTTP MCP server's OAuth credentials by canonical URL or name. */
export function mcpOAuthServerKey(url: string): string {
  try {
    const parsed = new URL(url.trim());
    const pathname = parsed.pathname.replace(/\/+$/, "") || "/";
    return `${parsed.origin.toLowerCase()}${pathname}`;
  } catch {
    return url.trim().toLowerCase();
  }
}

export function mcpSecretsKey(serverName: string, pluginId?: string): string {
  return pluginId ? `plugin:${pluginId}:${serverName}` : `server:${serverName}`;
}

export async function readMcpAuthStore(configDirectory: string): Promise<McpAuthStoreData> {
  const path = mcpAuthStorePath(configDirectory);
  try {
    const raw = await readFile(path, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { version: 1, oauth: {}, secrets: {} };
    }
    const obj = parsed as Record<string, unknown>;
    const oauth = obj.oauth && typeof obj.oauth === "object" && !Array.isArray(obj.oauth)
      ? (obj.oauth as Record<string, StoredMcpOAuthRecord>)
      : {};
    const secrets = obj.secrets && typeof obj.secrets === "object" && !Array.isArray(obj.secrets)
      ? (obj.secrets as Record<string, StoredMcpSecretsRecord>)
      : {};
    return { version: 1, oauth: { ...oauth }, secrets: { ...secrets } };
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      return { version: 1, oauth: {}, secrets: {} };
    }
    return { version: 1, oauth: {}, secrets: {} };
  }
}

async function writeMcpAuthStore(configDirectory: string, data: McpAuthStoreData): Promise<void> {
  await mkdir(configDirectory, { recursive: true, mode: 0o700 });
  const path = mcpAuthStorePath(configDirectory);
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, path);
}

export async function getMcpOAuthRecord(
  configDirectory: string,
  url: string,
): Promise<StoredMcpOAuthRecord | undefined> {
  const store = await readMcpAuthStore(configDirectory);
  return store.oauth[mcpOAuthServerKey(url)];
}

export async function setMcpOAuthRecord(
  configDirectory: string,
  record: Omit<StoredMcpOAuthRecord, "serverKey" | "updatedAt">,
): Promise<StoredMcpOAuthRecord> {
  const serverKey = mcpOAuthServerKey(record.url);
  const store = await readMcpAuthStore(configDirectory);
  const saved: StoredMcpOAuthRecord = {
    ...record,
    serverKey,
    updatedAt: new Date().toISOString(),
  };
  store.oauth[serverKey] = saved;
  await writeMcpAuthStore(configDirectory, store);
  return saved;
}

export async function deleteMcpOAuthRecord(
  configDirectory: string,
  urlOrKey: string,
): Promise<boolean> {
  const store = await readMcpAuthStore(configDirectory);
  const key = urlOrKey.startsWith("http://") || urlOrKey.startsWith("https://")
    ? mcpOAuthServerKey(urlOrKey)
    : urlOrKey;
  if (!(key in store.oauth)) return false;
  delete store.oauth[key];
  await writeMcpAuthStore(configDirectory, store);
  return true;
}

export async function deleteMcpOAuthByPlugin(configDirectory: string, pluginId: string): Promise<void> {
  const store = await readMcpAuthStore(configDirectory);
  let mutated = false;
  for (const [k, rec] of Object.entries(store.oauth)) {
    if (rec.pluginId === pluginId) {
      delete store.oauth[k];
      mutated = true;
    }
  }
  for (const key of Object.keys(store.secrets)) {
    if (key.startsWith(`plugin:${pluginId}:`)) {
      delete store.secrets[key];
      mutated = true;
    }
  }
  if (mutated) {
    await writeMcpAuthStore(configDirectory, store);
  }
}

export async function getMcpServerSecrets(
  configDirectory: string,
  serverName: string,
  pluginId?: string,
): Promise<StoredMcpSecretsRecord | undefined> {
  const store = await readMcpAuthStore(configDirectory);
  return store.secrets[mcpSecretsKey(serverName, pluginId)]
    ?? (pluginId ? store.secrets[mcpSecretsKey(serverName)] : undefined);
}

export async function setMcpServerSecrets(
  configDirectory: string,
  serverName: string,
  input: {
    readonly pluginId?: string;
    readonly headers?: Readonly<Record<string, string>>;
    readonly env?: Readonly<Record<string, string>>;
  },
): Promise<void> {
  const store = await readMcpAuthStore(configDirectory);
  const key = mcpSecretsKey(serverName, input.pluginId);
  const existing = store.secrets[key];
  const nextHeaders = input.headers ? { ...(existing?.headers ?? {}), ...input.headers } : existing?.headers;
  const nextEnv = input.env ? { ...(existing?.env ?? {}), ...input.env } : existing?.env;
  store.secrets[key] = {
    ...(nextHeaders && Object.keys(nextHeaders).length > 0 ? { headers: nextHeaders } : {}),
    ...(nextEnv && Object.keys(nextEnv).length > 0 ? { env: nextEnv } : {}),
    updatedAt: new Date().toISOString(),
  };
  await writeMcpAuthStore(configDirectory, store);
}

export async function deleteMcpServerSecrets(
  configDirectory: string,
  serverName: string,
  pluginId?: string,
): Promise<void> {
  const store = await readMcpAuthStore(configDirectory);
  const key = mcpSecretsKey(serverName, pluginId);
  if (key in store.secrets) {
    delete store.secrets[key];
    await writeMcpAuthStore(configDirectory, store);
  }
}

/** Merges stored encrypted/private headers or env vars into a runtime MCP server config without modifying mcp.json. */
export async function applyStoredSecretsToMcpServer(
  configDirectory: string,
  server: McpServerConfig,
): Promise<McpServerConfig> {
  const stored = await getMcpServerSecrets(configDirectory, server.name, server.pluginId);
  if (!stored) return server;
  if (server.transport === "http") {
    if (!stored.headers || Object.keys(stored.headers).length === 0) return server;
    const mergedHeaders = { ...(server.headers ?? {}), ...stored.headers };
    const headerKeys = Array.from(new Set([...server.headerKeys, ...Object.keys(stored.headers)]));
    return Object.freeze({
      ...server,
      headers: Object.freeze(mergedHeaders),
      headerKeys: Object.freeze(headerKeys),
    });
  }
  if (!stored.env || Object.keys(stored.env).length === 0) return server;
  const mergedEnv = { ...(server.env ?? {}), ...stored.env };
  const envKeys = Array.from(new Set([...server.envKeys, ...Object.keys(stored.env)]));
  return Object.freeze({
    ...server,
    env: Object.freeze(mergedEnv),
    envKeys: Object.freeze(envKeys),
  });
}

/** Creates an MCP OAuth 2.1 auth provider backed by `~/.alphacode/mcp-auth.json` with silent token refresh. */
export function createMcpOAuthProvider(
  configDirectory: string,
  options: { readonly fetchImpl?: typeof fetch } = {},
): McpOAuthAuthProvider {
  const refreshing = new Map<string, Promise<string | undefined>>();

  async function refreshStored(record: StoredMcpOAuthRecord): Promise<string | undefined> {
    if (!record.tokens.refreshToken) return undefined;
    const existing = refreshing.get(record.serverKey);
    if (existing) return existing;
    const work = (async () => {
      try {
        const refreshed = await refreshMcpOAuthToken(record.tokens, { fetchImpl: options.fetchImpl });
        await setMcpOAuthRecord(configDirectory, {
          url: record.url,
          serverName: record.serverName,
          pluginId: record.pluginId,
          tokens: refreshed,
        });
        return refreshed.accessToken;
      } catch {
        return undefined;
      } finally {
        refreshing.delete(record.serverKey);
      }
    })();
    refreshing.set(record.serverKey, work);
    return work;
  }

  return {
    async getAccessToken(server: McpHttpServerConfig): Promise<string | undefined> {
      const record = await getMcpOAuthRecord(configDirectory, server.url);
      if (!record) return undefined;
      if (!isMcpOAuthTokenExpired(record.tokens)) {
        return record.tokens.accessToken;
      }
      const refreshed = await refreshStored(record);
      return refreshed ?? record.tokens.accessToken;
    },
    async onUnauthorized(server: McpHttpServerConfig): Promise<string | undefined> {
      const record = await getMcpOAuthRecord(configDirectory, server.url);
      if (!record) return undefined;
      return refreshStored(record);
    },
  };
}

interface PendingOAuthFlow {
  readonly flowId: string;
  readonly state: string;
  readonly codeVerifier: string;
  readonly clientId: string;
  readonly clientSecret?: string;
  readonly tokenEndpointAuthMethod?: McpOAuthTokenEndpointAuthMethod;
  readonly tokenEndpoint: string;
  readonly authorizationServer: string;
  readonly resource: string;
  readonly redirectUri: string;
  readonly url: string;
  readonly serverName: string;
  readonly pluginId?: string;
  readonly createdAt: number;
}

export interface StartedOAuthFlow {
  readonly flowId: string;
  readonly authorizationUrl: string;
  readonly redirectUri: string;
  readonly serverName: string;
  readonly pluginId?: string;
}

export interface CompletedOAuthFlow {
  readonly ok: boolean;
  readonly serverName?: string;
  readonly pluginId?: string;
  readonly url?: string;
  readonly error?: string;
}

export class McpOAuthFlowManager {
  private readonly pending = new Map<string, PendingOAuthFlow>();
  private readonly dcrCache = new Map<string, {
    clientId: string;
    clientSecret?: string;
    tokenEndpointAuthMethod?: McpOAuthTokenEndpointAuthMethod;
    redirectUri: string;
  }>();

  private pruneExpired(): void {
    const cutoff = Date.now() - PENDING_FLOW_TTL_MS;
    for (const [state, flow] of this.pending) {
      if (flow.createdAt < cutoff) this.pending.delete(state);
    }
  }

  async startFlow(params: {
    readonly configDirectory: string;
    readonly mcpUrl: string;
    readonly serverName: string;
    readonly pluginId?: string;
    readonly redirectUri: string;
    readonly scope?: string;
    readonly fetchImpl?: typeof fetch;
    readonly signal?: AbortSignal;
  }): Promise<StartedOAuthFlow> {
    this.pruneExpired();
    if (this.pending.size >= MAX_PENDING_FLOWS) {
      const oldest = this.pending.keys().next().value;
      if (oldest) this.pending.delete(oldest);
    }

    const fetchImpl = params.fetchImpl ?? fetch;
    // Probe the MCP server first to capture any RFC 9728 WWW-Authenticate header hint.
    let wwwAuthenticate: string | undefined;
    try {
      const probe = await fetchImpl(params.mcpUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "alphacode", version: "1.0.0" },
          },
        }),
        signal: params.signal ?? AbortSignal.timeout(10_000),
      });
      wwwAuthenticate = probe.headers.get("www-authenticate") ?? undefined;
    } catch {
      // Proceed to direct well-known discovery if initial probe fails.
    }

    const discovered = await discoverMcpOAuthMetadata(params.mcpUrl, {
      fetchImpl,
      wwwAuthenticate,
      signal: params.signal,
    });

    const dcrKey = `${discovered.authServer.issuer}|${params.redirectUri}`;
    let client = this.dcrCache.get(dcrKey);
    if (!client) {
      // Also reuse a previously persisted clientId for the same authorization server if still matching.
      const existing = await getMcpOAuthRecord(params.configDirectory, params.mcpUrl);
      if (
        existing?.tokens.clientId
        && existing.tokens.authorizationServer === discovered.authServer.issuer
        && !discovered.authServer.registration_endpoint
      ) {
        client = {
          clientId: existing.tokens.clientId,
          clientSecret: existing.tokens.clientSecret,
          tokenEndpointAuthMethod: existing.tokens.tokenEndpointAuthMethod,
          redirectUri: params.redirectUri,
        };
      } else {
        const registered = await registerMcpOAuthClient(discovered.authServer, {
          redirectUri: params.redirectUri,
          clientName: "AlphaCode",
          fetchImpl,
          signal: params.signal,
        });
        client = { ...registered, redirectUri: params.redirectUri };
        this.dcrCache.set(dcrKey, client);
      }
    }

    const pkce = createPkcePair();
    const state = createOAuthState();
    const flowId = randomUUID();
    const scope = params.scope ?? discovered.defaultScopes?.join(" ");
    const authorizationUrl = buildMcpOAuthAuthorizationUrl({
      authServer: discovered.authServer,
      clientId: client.clientId,
      redirectUri: params.redirectUri,
      state,
      codeChallenge: pkce.codeChallenge,
      resource: discovered.resource,
      scope,
    });

    this.pending.set(state, {
      flowId,
      state,
      codeVerifier: pkce.codeVerifier,
      clientId: client.clientId,
      clientSecret: client.clientSecret,
      tokenEndpointAuthMethod: client.tokenEndpointAuthMethod,
      tokenEndpoint: discovered.authServer.token_endpoint,
      authorizationServer: discovered.authServer.issuer,
      resource: discovered.resource,
      redirectUri: params.redirectUri,
      url: params.mcpUrl,
      serverName: params.serverName,
      pluginId: params.pluginId,
      createdAt: Date.now(),
    });

    return {
      flowId,
      authorizationUrl,
      redirectUri: params.redirectUri,
      serverName: params.serverName,
      pluginId: params.pluginId,
    };
  }

  async completeCallback(params: {
    readonly configDirectory: string;
    readonly state: string | null;
    readonly code: string | null;
    readonly error?: string | null;
    readonly errorDescription?: string | null;
    readonly fetchImpl?: typeof fetch;
    readonly signal?: AbortSignal;
  }): Promise<CompletedOAuthFlow> {
    this.pruneExpired();
    if (!params.state) {
      return { ok: false, error: "Missing OAuth state parameter." };
    }
    const flow = this.pending.get(params.state);
    if (!flow) {
      return { ok: false, error: "OAuth session expired or invalid state. Please start connecting again." };
    }
    // Single-use state consumption.
    this.pending.delete(params.state);

    if (params.error) {
      return {
        ok: false,
        serverName: flow.serverName,
        pluginId: flow.pluginId,
        url: flow.url,
        error: params.errorDescription || params.error,
      };
    }
    if (!params.code) {
      return {
        ok: false,
        serverName: flow.serverName,
        pluginId: flow.pluginId,
        url: flow.url,
        error: "Missing authorization code.",
      };
    }

    try {
      const tokens = await exchangeMcpOAuthCode({
        tokenEndpoint: flow.tokenEndpoint,
        authorizationServer: flow.authorizationServer,
        clientId: flow.clientId,
        clientSecret: flow.clientSecret,
        tokenEndpointAuthMethod: flow.tokenEndpointAuthMethod,
        code: params.code,
        redirectUri: flow.redirectUri,
        codeVerifier: flow.codeVerifier,
        resource: flow.resource,
        fetchImpl: params.fetchImpl,
        signal: params.signal,
      });
      await setMcpOAuthRecord(params.configDirectory, {
        url: flow.url,
        serverName: flow.serverName,
        pluginId: flow.pluginId,
        tokens,
      });
      return {
        ok: true,
        serverName: flow.serverName,
        pluginId: flow.pluginId,
        url: flow.url,
      };
    } catch (error) {
      return {
        ok: false,
        serverName: flow.serverName,
        pluginId: flow.pluginId,
        url: flow.url,
        error: error instanceof Error ? error.message : "Failed to complete OAuth token exchange.",
      };
    }
  }
}
