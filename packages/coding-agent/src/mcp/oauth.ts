import { createHash, randomBytes } from 'node:crypto';
import type { McpHttpServerConfig } from './contracts';

export interface McpOAuthProtectedResourceMetadata {
  readonly resource?: string;
  readonly authorization_servers?: readonly string[];
  readonly scopes_supported?: readonly string[];
}

export type McpOAuthTokenEndpointAuthMethod = 'none' | 'client_secret_post' | 'client_secret_basic';

export type McpOAuthErrorCode =
  | 'OAUTH_DCR_UNSUPPORTED'
  | 'OAUTH_DCR_FORBIDDEN'
  | 'OAUTH_DCR_FAILED';

export interface McpOAuthServerMetadata {
  readonly issuer: string;
  readonly authorization_endpoint: string;
  readonly token_endpoint: string;
  readonly registration_endpoint?: string;
  readonly token_endpoint_auth_methods_supported?: readonly string[];
  readonly code_challenge_methods_supported?: readonly string[];
  readonly scopes_supported?: readonly string[];
}

export interface McpOAuthTokens {
  readonly accessToken: string;
  readonly refreshToken?: string;
  readonly tokenType?: string;
  readonly expiresAt?: number;
  readonly scope?: string;
  readonly clientId: string;
  readonly clientSecret?: string;
  readonly tokenEndpointAuthMethod?: McpOAuthTokenEndpointAuthMethod;
  readonly tokenEndpoint: string;
  readonly authorizationServer?: string;
  readonly resource?: string;
}

export interface McpOAuthAuthProvider {
  getAccessToken(server: McpHttpServerConfig): Promise<string | undefined>;
  onUnauthorized?(server: McpHttpServerConfig, wwwAuthenticate?: string): Promise<string | undefined>;
}

export interface WwwAuthenticateChallenge {
  readonly scheme?: string;
  readonly resourceMetadata?: string;
  readonly scope?: string;
  readonly error?: string;
  readonly errorDescription?: string;
}

export interface DiscoveredMcpOAuth {
  readonly resource: string;
  readonly resourceMetadata?: McpOAuthProtectedResourceMetadata;
  readonly authServer: McpOAuthServerMetadata;
  readonly defaultScopes?: readonly string[];
}

export class McpAuthRequiredError extends Error {
  readonly code = 'MCP_AUTH_REQUIRED' as const;
  readonly status = 401;
  readonly wwwAuthenticate?: string;

  constructor(message: string, wwwAuthenticate?: string) {
    super(message);
    this.name = 'McpAuthRequiredError';
    this.wwwAuthenticate = wwwAuthenticate;
  }
}

export function isMcpAuthRequiredError(error: unknown): error is McpAuthRequiredError {
  return error instanceof McpAuthRequiredError
    || (error instanceof Error && (error as { code?: unknown }).code === 'MCP_AUTH_REQUIRED');
}

export class McpOAuthError extends Error {
  readonly code: McpOAuthErrorCode;
  readonly status?: number;

  constructor(code: McpOAuthErrorCode, message: string, status?: number) {
    super(message);
    this.name = 'McpOAuthError';
    this.code = code;
    this.status = status;
  }
}

export function isMcpOAuthError(error: unknown): error is McpOAuthError {
  if (error instanceof McpOAuthError) return true;
  if (!(error instanceof Error)) return false;
  const code = (error as { code?: unknown }).code;
  return code === 'OAUTH_DCR_UNSUPPORTED' || code === 'OAUTH_DCR_FORBIDDEN' || code === 'OAUTH_DCR_FAILED';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toBase64Url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function assertHttpOrHttpsUrl(raw: string, label: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`Invalid ${label} URL.`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`Unsupported ${label} protocol: ${parsed.protocol}`);
  }
  return parsed;
}

/** Parses RFC 6750 / RFC 9728 WWW-Authenticate Bearer parameters. */
export function parseWwwAuthenticateHeader(header: string | null | undefined): WwwAuthenticateChallenge {
  if (!header || !header.trim()) return {};
  const trimmed = header.trim();
  const spaceIdx = trimmed.indexOf(' ');
  const scheme = spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx);
  const rest = spaceIdx === -1 ? '' : trimmed.slice(spaceIdx + 1);
  const params: Record<string, string> = {};
  const regex = /([a-zA-Z0-9_-]+)=(?:"((?:\\.|[^"\\])*)"|([^,\s]+))/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(rest)) !== null) {
    const key = match[1]?.toLowerCase();
    const rawVal = match[2] !== undefined ? match[2].replace(/\\(.)/g, '$1') : (match[3] ?? '');
    if (key) params[key] = rawVal;
  }
  return {
    scheme,
    ...(params.resource_metadata ? { resourceMetadata: params.resource_metadata } : {}),
    ...(params.scope ? { scope: params.scope } : {}),
    ...(params.error ? { error: params.error } : {}),
    ...(params.error_description ? { errorDescription: params.error_description } : {}),
  };
}

export function createPkcePair(): {
  readonly codeVerifier: string;
  readonly codeChallenge: string;
  readonly codeChallengeMethod: 'S256';
} {
  const codeVerifier = toBase64Url(randomBytes(32));
  const codeChallenge = toBase64Url(createHash('sha256').update(codeVerifier).digest());
  return Object.freeze({
    codeVerifier,
    codeChallenge,
    codeChallengeMethod: 'S256',
  });
}

export function createOAuthState(): string {
  return toBase64Url(randomBytes(24));
}

export function isMcpOAuthTokenExpired(tokens: McpOAuthTokens, skewMs = 60_000): boolean {
  if (tokens.expiresAt === undefined) return false;
  return Date.now() + skewMs >= tokens.expiresAt;
}

async function fetchJsonOrUndefined(
  url: string,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<Record<string, unknown> | undefined> {
  try {
    const response = await fetchImpl(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: signal ?? AbortSignal.timeout(12_000),
    });
    if (!response.ok) return undefined;
    const parsed = await response.json() as unknown;
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function parseServerMetadata(raw: Record<string, unknown>): McpOAuthServerMetadata | undefined {
  const authorizationEndpoint = typeof raw.authorization_endpoint === 'string' ? raw.authorization_endpoint.trim() : '';
  const tokenEndpoint = typeof raw.token_endpoint === 'string' ? raw.token_endpoint.trim() : '';
  if (!authorizationEndpoint || !tokenEndpoint) return undefined;
  try {
    assertHttpOrHttpsUrl(authorizationEndpoint, 'authorization_endpoint');
    assertHttpOrHttpsUrl(tokenEndpoint, 'token_endpoint');
    if (typeof raw.registration_endpoint === 'string' && raw.registration_endpoint.trim()) {
      assertHttpOrHttpsUrl(raw.registration_endpoint.trim(), 'registration_endpoint');
    }
  } catch {
    return undefined;
  }
  const issuer = typeof raw.issuer === 'string' && raw.issuer.trim() ? raw.issuer.trim() : new URL(authorizationEndpoint).origin;
  const registrationEndpoint = typeof raw.registration_endpoint === 'string' && raw.registration_endpoint.trim()
    ? raw.registration_endpoint.trim()
    : undefined;
  const tokenEndpointAuthMethods = Array.isArray(raw.token_endpoint_auth_methods_supported)
    ? raw.token_endpoint_auth_methods_supported.filter((m): m is string => typeof m === 'string' && m.trim().length > 0)
    : undefined;
  const codeChallengeMethods = Array.isArray(raw.code_challenge_methods_supported)
    ? raw.code_challenge_methods_supported.filter((m): m is string => typeof m === 'string')
    : undefined;
  const scopesSupported = Array.isArray(raw.scopes_supported)
    ? raw.scopes_supported.filter((s): s is string => typeof s === 'string')
    : undefined;
  return Object.freeze({
    issuer,
    authorization_endpoint: authorizationEndpoint,
    token_endpoint: tokenEndpoint,
    ...(registrationEndpoint ? { registration_endpoint: registrationEndpoint } : {}),
    ...(tokenEndpointAuthMethods?.length
      ? { token_endpoint_auth_methods_supported: Object.freeze(tokenEndpointAuthMethods) }
      : {}),
    ...(codeChallengeMethods?.length ? { code_challenge_methods_supported: Object.freeze(codeChallengeMethods) } : {}),
    ...(scopesSupported?.length ? { scopes_supported: Object.freeze(scopesSupported) } : {}),
  });
}

async function discoverAuthorizationServer(
  issuerBase: string,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<McpOAuthServerMetadata | undefined> {
  const baseUrl = assertHttpOrHttpsUrl(issuerBase, 'authorization server');
  const cleanPath = baseUrl.pathname.replace(/\/+$/, '');
  const candidates: string[] = [];
  if (cleanPath && cleanPath !== '/') {
    candidates.push(`${baseUrl.origin}/.well-known/oauth-authorization-server${cleanPath}`);
    candidates.push(`${baseUrl.origin}/.well-known/openid-configuration${cleanPath}`);
    candidates.push(`${baseUrl.origin}${cleanPath}/.well-known/openid-configuration`);
  } else {
    candidates.push(`${baseUrl.origin}/.well-known/oauth-authorization-server`);
    candidates.push(`${baseUrl.origin}/.well-known/openid-configuration`);
  }
  for (const candidate of candidates) {
    const raw = await fetchJsonOrUndefined(candidate, fetchImpl, signal);
    if (!raw) continue;
    const parsed = parseServerMetadata(raw);
    if (parsed) return parsed;
  }
  return undefined;
}

/**
 * Discovers MCP OAuth 2.1 authorization metadata using RFC 9728 Protected Resource Metadata
 * (2025-06-18 spec) with fallback to direct Authorization Server discovery (2025-03-26 spec).
 */
export async function discoverMcpOAuthMetadata(
  mcpUrl: string,
  options: {
    readonly fetchImpl?: typeof fetch;
    readonly wwwAuthenticate?: string;
    readonly signal?: AbortSignal;
  } = {},
): Promise<DiscoveredMcpOAuth> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const parsedMcp = assertHttpOrHttpsUrl(mcpUrl, 'MCP server');
  const challenge = parseWwwAuthenticateHeader(options.wwwAuthenticate);

  // Step 1: Try Protected Resource Metadata (RFC 9728)
  const resourceMetadataCandidates: string[] = [];
  if (challenge.resourceMetadata) {
    try {
      resourceMetadataCandidates.push(assertHttpOrHttpsUrl(challenge.resourceMetadata, 'resource_metadata').toString());
    } catch {
      // Ignore malformed challenge hint.
    }
  }
  const mcpPath = parsedMcp.pathname.replace(/\/+$/, '');
  if (mcpPath && mcpPath !== '/') {
    resourceMetadataCandidates.push(`${parsedMcp.origin}/.well-known/oauth-protected-resource${mcpPath}`);
  }
  resourceMetadataCandidates.push(`${parsedMcp.origin}/.well-known/oauth-protected-resource`);

  let resourceMetadata: McpOAuthProtectedResourceMetadata | undefined;
  for (const candidate of resourceMetadataCandidates) {
    const raw = await fetchJsonOrUndefined(candidate, fetchImpl, options.signal);
    if (!raw) continue;
    const servers = Array.isArray(raw.authorization_servers)
      ? raw.authorization_servers.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
      : undefined;
    const scopes = Array.isArray(raw.scopes_supported)
      ? raw.scopes_supported.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
      : undefined;
    if (servers?.length || typeof raw.resource === 'string') {
      resourceMetadata = Object.freeze({
        ...(typeof raw.resource === 'string' ? { resource: raw.resource } : {}),
        ...(servers?.length ? { authorization_servers: Object.freeze(servers) } : {}),
        ...(scopes?.length ? { scopes_supported: Object.freeze(scopes) } : {}),
      });
      break;
    }
  }

  // Step 2: Resolve Authorization Server Metadata
  const authServerCandidates = resourceMetadata?.authorization_servers?.length
    ? [...resourceMetadata.authorization_servers]
    : [parsedMcp.origin];

  let authServer: McpOAuthServerMetadata | undefined;
  for (const candidate of authServerCandidates) {
    authServer = await discoverAuthorizationServer(candidate, fetchImpl, options.signal);
    if (authServer) break;
  }

  // Step 3: Legacy MCP fallback endpoints on the MCP origin if well-known metadata is absent
  if (!authServer) {
    throw new Error(`Unable to discover OAuth 2.1 authorization server metadata for ${parsedMcp.origin}.`);
  }

  const canonicalResource = resourceMetadata?.resource ?? `${parsedMcp.origin}${parsedMcp.pathname}`;
  const defaultScopes = challenge.scope
    ? challenge.scope.split(/\s+/).filter(Boolean)
    : resourceMetadata?.scopes_supported ?? authServer.scopes_supported;

  return Object.freeze({
    resource: canonicalResource,
    ...(resourceMetadata ? { resourceMetadata } : {}),
    authServer,
    ...(defaultScopes?.length ? { defaultScopes: Object.freeze([...defaultScopes]) } : {}),
  });
}

function isTokenEndpointAuthMethod(value: unknown): value is McpOAuthTokenEndpointAuthMethod {
  return value === 'none' || value === 'client_secret_post' || value === 'client_secret_basic';
}

/** Selects the best supported token endpoint auth method, preferring PKCE public clients (`none`). */
export function selectMcpOAuthTokenEndpointAuthMethod(
  authServer: McpOAuthServerMetadata,
): McpOAuthTokenEndpointAuthMethod {
  const supported = authServer.token_endpoint_auth_methods_supported;
  if (!supported || supported.length === 0 || supported.includes('none')) {
    return 'none';
  }
  if (supported.includes('client_secret_post')) {
    return 'client_secret_post';
  }
  if (supported.includes('client_secret_basic')) {
    return 'client_secret_basic';
  }
  return 'none';
}

/** Performs RFC 7591 Dynamic Client Registration for a native/loopback MCP client. */
export async function registerMcpOAuthClient(
  authServer: McpOAuthServerMetadata,
  options: {
    readonly redirectUri: string;
    readonly clientName?: string;
    readonly fetchImpl?: typeof fetch;
    readonly signal?: AbortSignal;
  },
): Promise<{
  readonly clientId: string;
  readonly clientSecret?: string;
  readonly tokenEndpointAuthMethod: McpOAuthTokenEndpointAuthMethod;
}> {
  if (!authServer.registration_endpoint) {
    throw new McpOAuthError(
      'OAUTH_DCR_UNSUPPORTED',
      `Authorization server "${authServer.issuer}" does not expose a Dynamic Client Registration endpoint. Configure a Personal Access Token or pre-registered credentials instead.`,
    );
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const requestedAuthMethod = selectMcpOAuthTokenEndpointAuthMethod(authServer);
  const response = await fetchImpl(authServer.registration_endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({
      client_name: options.clientName ?? 'AlphaCode',
      redirect_uris: [options.redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: requestedAuthMethod,
    }),
    signal: options.signal ?? AbortSignal.timeout(15_000),
  });
  const text = await response.text();
  if (response.status === 403) {
    throw new McpOAuthError(
      'OAUTH_DCR_FORBIDDEN',
      `Authorization server "${authServer.issuer}" rejected Dynamic Client Registration (HTTP 403). This remote MCP server likely restricts OAuth registration to allowlisted clients; use its local/desktop MCP server or token-based credentials instead.`,
      403,
    );
  }
  if (!response.ok) {
    throw new McpOAuthError(
      'OAUTH_DCR_FAILED',
      `OAuth client registration failed (HTTP ${response.status}): ${text.slice(0, 200)}`,
      response.status,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('OAuth client registration returned invalid JSON.');
  }
  if (!isRecord(parsed) || typeof parsed.client_id !== 'string' || !parsed.client_id.trim()) {
    throw new Error('OAuth client registration response is missing client_id.');
  }
  const clientSecret = typeof parsed.client_secret === 'string' && parsed.client_secret.trim()
    ? parsed.client_secret.trim()
    : undefined;
  const tokenEndpointAuthMethod = isTokenEndpointAuthMethod(parsed.token_endpoint_auth_method)
    ? parsed.token_endpoint_auth_method
    : requestedAuthMethod;
  return Object.freeze({
    clientId: parsed.client_id.trim(),
    ...(clientSecret ? { clientSecret } : {}),
    tokenEndpointAuthMethod,
  });
}

export function buildMcpOAuthAuthorizationUrl(params: {
  readonly authServer: McpOAuthServerMetadata;
  readonly clientId: string;
  readonly redirectUri: string;
  readonly state: string;
  readonly codeChallenge: string;
  readonly resource: string;
  readonly scope?: string;
}): string {
  const url = assertHttpOrHttpsUrl(params.authServer.authorization_endpoint, 'authorization_endpoint');
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', params.clientId);
  url.searchParams.set('redirect_uri', params.redirectUri);
  url.searchParams.set('state', params.state);
  url.searchParams.set('code_challenge', params.codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('resource', params.resource);
  if (params.scope && params.scope.trim()) {
    url.searchParams.set('scope', params.scope.trim());
  }
  return url.toString();
}

function parseTokenResponse(
  raw: Record<string, unknown>,
  meta: {
    readonly clientId: string;
    readonly clientSecret?: string;
    readonly tokenEndpointAuthMethod?: McpOAuthTokenEndpointAuthMethod;
    readonly tokenEndpoint: string;
    readonly authorizationServer?: string;
    readonly resource?: string;
    readonly previousRefreshToken?: string;
  },
): McpOAuthTokens {
  const accessToken = typeof raw.access_token === 'string' ? raw.access_token.trim() : '';
  if (!accessToken) {
    throw new Error('OAuth token response is missing access_token.');
  }
  const refreshToken = typeof raw.refresh_token === 'string' && raw.refresh_token.trim()
    ? raw.refresh_token.trim()
    : meta.previousRefreshToken;
  const expiresIn = typeof raw.expires_in === 'number' && Number.isFinite(raw.expires_in) && raw.expires_in > 0
    ? raw.expires_in
    : undefined;
  const expiresAt = expiresIn !== undefined ? Date.now() + expiresIn * 1000 : undefined;
  const tokenType = typeof raw.token_type === 'string' && raw.token_type.trim() ? raw.token_type.trim() : 'Bearer';
  const scope = typeof raw.scope === 'string' && raw.scope.trim() ? raw.scope.trim() : undefined;

  return Object.freeze({
    accessToken,
    ...(refreshToken ? { refreshToken } : {}),
    tokenType,
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(scope ? { scope } : {}),
    clientId: meta.clientId,
    ...(meta.clientSecret ? { clientSecret: meta.clientSecret } : {}),
    ...(meta.tokenEndpointAuthMethod ? { tokenEndpointAuthMethod: meta.tokenEndpointAuthMethod } : {}),
    tokenEndpoint: meta.tokenEndpoint,
    ...(meta.authorizationServer ? { authorizationServer: meta.authorizationServer } : {}),
    ...(meta.resource ? { resource: meta.resource } : {}),
  });
}

function applyTokenClientAuth(
  form: URLSearchParams,
  headers: Record<string, string>,
  params: {
    readonly clientId: string;
    readonly clientSecret?: string;
    readonly tokenEndpointAuthMethod?: McpOAuthTokenEndpointAuthMethod;
  },
): void {
  if (params.tokenEndpointAuthMethod === 'client_secret_basic' && params.clientSecret) {
    const basic = Buffer.from(
      `${encodeURIComponent(params.clientId)}:${encodeURIComponent(params.clientSecret)}`,
      'utf8',
    ).toString('base64');
    headers.Authorization = `Basic ${basic}`;
    return;
  }
  form.set('client_id', params.clientId);
  if (params.clientSecret) {
    form.set('client_secret', params.clientSecret);
  }
}

export async function exchangeMcpOAuthCode(params: {
  readonly tokenEndpoint: string;
  readonly authorizationServer?: string;
  readonly clientId: string;
  readonly clientSecret?: string;
  readonly tokenEndpointAuthMethod?: McpOAuthTokenEndpointAuthMethod;
  readonly code: string;
  readonly redirectUri: string;
  readonly codeVerifier: string;
  readonly resource: string;
  readonly fetchImpl?: typeof fetch;
  readonly signal?: AbortSignal;
}): Promise<McpOAuthTokens> {
  const fetchImpl = params.fetchImpl ?? fetch;
  const form = new URLSearchParams({
    grant_type: 'authorization_code',
    code: params.code,
    redirect_uri: params.redirectUri,
    code_verifier: params.codeVerifier,
    resource: params.resource,
  });
  const headers: Record<string, string> = {
    'Content-Type': 'application/x-www-form-urlencoded',
    Accept: 'application/json',
  };
  applyTokenClientAuth(form, headers, params);
  const response = await fetchImpl(params.tokenEndpoint, {
    method: 'POST',
    headers,
    body: form.toString(),
    signal: params.signal ?? AbortSignal.timeout(15_000),
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`OAuth token exchange failed (HTTP ${response.status}): ${text.slice(0, 200)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('OAuth token endpoint returned invalid JSON.');
  }
  if (!isRecord(parsed)) {
    throw new Error('OAuth token endpoint returned an invalid payload.');
  }
  return parseTokenResponse(parsed, {
    clientId: params.clientId,
    clientSecret: params.clientSecret,
    tokenEndpointAuthMethod: params.tokenEndpointAuthMethod,
    tokenEndpoint: params.tokenEndpoint,
    authorizationServer: params.authorizationServer,
    resource: params.resource,
  });
}

export async function refreshMcpOAuthToken(
  tokens: McpOAuthTokens,
  options: { readonly fetchImpl?: typeof fetch; readonly signal?: AbortSignal } = {},
): Promise<McpOAuthTokens> {
  if (!tokens.refreshToken) {
    throw new Error('OAuth refresh token is unavailable.');
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const form = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: tokens.refreshToken,
  });
  if (tokens.resource) {
    form.set('resource', tokens.resource);
  }
  const headers: Record<string, string> = {
    'Content-Type': 'application/x-www-form-urlencoded',
    Accept: 'application/json',
  };
  applyTokenClientAuth(form, headers, tokens);
  const response = await fetchImpl(tokens.tokenEndpoint, {
    method: 'POST',
    headers,
    body: form.toString(),
    signal: options.signal ?? AbortSignal.timeout(15_000),
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`OAuth token refresh failed (HTTP ${response.status}): ${text.slice(0, 200)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('OAuth token refresh returned invalid JSON.');
  }
  if (!isRecord(parsed)) {
    throw new Error('OAuth token refresh returned an invalid payload.');
  }
  return parseTokenResponse(parsed, {
    clientId: tokens.clientId,
    clientSecret: tokens.clientSecret,
    tokenEndpointAuthMethod: tokens.tokenEndpointAuthMethod,
    tokenEndpoint: tokens.tokenEndpoint,
    authorizationServer: tokens.authorizationServer,
    resource: tokens.resource,
    previousRefreshToken: tokens.refreshToken,
  });
}
