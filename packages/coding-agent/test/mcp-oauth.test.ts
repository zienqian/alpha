import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  McpAuthRequiredError,
  McpOAuthError,
  buildMcpOAuthAuthorizationUrl,
  connectMcpServer,
  createPkcePair,
  discoverMcpOAuthMetadata,
  exchangeMcpOAuthCode,
  isMcpOAuthError,
  loadMcpConfig,
  parseWwwAuthenticateHeader,
  refreshMcpOAuthToken,
  registerMcpOAuthClient,
  selectMcpOAuthTokenEndpointAuthMethod,
  testMcpServer,
  type McpHttpServerConfig,
} from '../src/index';

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe('MCP OAuth 2.1 client & plugin MCP config', () => {
  test('parses WWW-Authenticate Bearer challenge with resource_metadata and scope', () => {
    const parsed = parseWwwAuthenticateHeader(
      'Bearer realm="figma", resource_metadata="https://mcp.figma.com/.well-known/oauth-protected-resource", scope="files:read"',
    );
    expect(parsed.scheme).toBe('Bearer');
    expect(parsed.resourceMetadata).toBe('https://mcp.figma.com/.well-known/oauth-protected-resource');
    expect(parsed.scope).toBe('files:read');
  });

  test('discovers RFC 9728 Protected Resource Metadata, registers via DCR, exchanges and refreshes tokens', async () => {
    const requests: Array<{ url: string; method: string; body?: string }> = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? init.body : undefined;
      requests.push({ url, method, body });

      if (url === 'https://mcp.example.test/.well-known/oauth-protected-resource/mcp') {
        return Response.json({
          resource: 'https://mcp.example.test/mcp',
          authorization_servers: ['https://auth.example.test'],
          scopes_supported: ['read:files'],
        });
      }
      if (url === 'https://auth.example.test/.well-known/oauth-authorization-server') {
        return Response.json({
          issuer: 'https://auth.example.test',
          authorization_endpoint: 'https://auth.example.test/oauth/authorize',
          token_endpoint: 'https://auth.example.test/oauth/token',
          registration_endpoint: 'https://auth.example.test/oauth/register',
          code_challenge_methods_supported: ['S256'],
        });
      }
      if (url === 'https://auth.example.test/oauth/register' && method === 'POST') {
        return Response.json({ client_id: 'dyn-client-123' }, { status: 201 });
      }
      if (url === 'https://auth.example.test/oauth/token' && method === 'POST') {
        const params = new URLSearchParams(body ?? '');
        if (params.get('grant_type') === 'authorization_code') {
          expect(params.get('code')).toBe('auth-code-xyz');
          expect(params.get('client_id')).toBe('dyn-client-123');
          expect(params.get('resource')).toBe('https://mcp.example.test/mcp');
          return Response.json({
            access_token: 'access-1',
            refresh_token: 'refresh-1',
            token_type: 'Bearer',
            expires_in: 3600,
          });
        }
        if (params.get('grant_type') === 'refresh_token') {
          expect(params.get('refresh_token')).toBe('refresh-1');
          return Response.json({
            access_token: 'access-2',
            refresh_token: 'refresh-2',
            token_type: 'Bearer',
            expires_in: 3600,
          });
        }
      }
      return new Response('Not Found', { status: 404 });
    }) as typeof fetch;

    const discovered = await discoverMcpOAuthMetadata('https://mcp.example.test/mcp', { fetchImpl });
    expect(discovered.resource).toBe('https://mcp.example.test/mcp');
    expect(discovered.authServer.issuer).toBe('https://auth.example.test');

    const reg = await registerMcpOAuthClient(discovered.authServer, {
      redirectUri: 'http://127.0.0.1:4321/api/mcp/oauth/callback',
      fetchImpl,
    });
    expect(reg.clientId).toBe('dyn-client-123');

    const pkce = createPkcePair();
    expect(pkce.codeChallengeMethod).toBe('S256');
    expect(pkce.codeVerifier.length).toBeGreaterThan(20);

    const authUrl = new URL(buildMcpOAuthAuthorizationUrl({
      authServer: discovered.authServer,
      clientId: reg.clientId,
      redirectUri: 'http://127.0.0.1:4321/api/mcp/oauth/callback',
      state: 'state-1',
      codeChallenge: pkce.codeChallenge,
      resource: discovered.resource,
      scope: 'read:files',
    }));
    expect(authUrl.searchParams.get('code_challenge_method')).toBe('S256');
    expect(authUrl.searchParams.get('resource')).toBe('https://mcp.example.test/mcp');
    expect(authUrl.searchParams.get('state')).toBe('state-1');

    const tokens = await exchangeMcpOAuthCode({
      tokenEndpoint: discovered.authServer.token_endpoint,
      authorizationServer: discovered.authServer.issuer,
      clientId: reg.clientId,
      code: 'auth-code-xyz',
      redirectUri: 'http://127.0.0.1:4321/api/mcp/oauth/callback',
      codeVerifier: pkce.codeVerifier,
      resource: discovered.resource,
      fetchImpl,
    });
    expect(tokens.accessToken).toBe('access-1');
    expect(tokens.refreshToken).toBe('refresh-1');

    const refreshed = await refreshMcpOAuthToken(tokens, { fetchImpl });
    expect(refreshed.accessToken).toBe('access-2');
    expect(refreshed.refreshToken).toBe('refresh-2');
  });

  test('reports auth_required on 401 and retries once when authProvider refreshes token', async () => {
    const server: McpHttpServerConfig = {
      name: 'figma',
      transport: 'http',
      scope: 'plugin',
      pluginId: 'figma',
      sourcePath: '/tmp/plugin/.mcp.json',
      url: 'https://mcp.figma.test/mcp',
      headerKeys: [],
    };

    const unauthFetch = (async () => new Response('Unauthorized', {
      status: 401,
      headers: { 'WWW-Authenticate': 'Bearer resource_metadata="https://mcp.figma.test/.well-known/oauth-protected-resource"' },
    })) as typeof fetch;

    await expect(connectMcpServer(server, { fetchImpl: unauthFetch })).rejects.toBeInstanceOf(McpAuthRequiredError);
    const unauthStatus = await testMcpServer(server, { fetchImpl: unauthFetch });
    expect(unauthStatus.status).toBe('auth_required');
    expect(unauthStatus.pluginId).toBe('figma');

    let currentToken = 'stale-token';
    const seenAuthHeaders: string[] = [];
    const retryFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      const auth = headers.get('authorization') ?? '';
      seenAuthHeaders.push(auth);
      if (auth !== 'Bearer fresh-token') {
        return new Response('Expired', { status: 401, headers: { 'WWW-Authenticate': 'Bearer error="invalid_token"' } });
      }
      const rpc = JSON.parse(String(init?.body)) as { id?: number; method: string };
      if (rpc.method === 'initialize') {
        return Response.json({
          jsonrpc: '2.0',
          id: rpc.id,
          result: { protocolVersion: '2025-03-26', serverInfo: { name: 'figma-mcp', version: '1.0' } },
        });
      }
      if (rpc.method === 'tools/list') {
        return Response.json({
          jsonrpc: '2.0',
          id: rpc.id,
          result: { tools: [{ name: 'get_design_context', description: 'Inspect frame', inputSchema: { type: 'object' } }] },
        });
      }
      return Response.json({ jsonrpc: '2.0', id: rpc.id, result: {} });
    }) as typeof fetch;

    const status = await testMcpServer(server, {
      fetchImpl: retryFetch,
      authProvider: {
        getAccessToken: async () => currentToken,
        onUnauthorized: async () => {
          currentToken = 'fresh-token';
          return currentToken;
        },
      },
    });
    expect(status.status).toBe('connected');
    expect(status.tools.map(t => t.name)).toEqual(['get_design_context']);
    expect(seenAuthHeaders[0]).toBe('Bearer stale-token');
    expect(seenAuthHeaders[1]).toBe('Bearer fresh-token');
  });

  test('loads pluginConfigPaths with plugin scope and allows user mcp.json override', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'alpha-mcp-plugin-'));
    tempDirs.push(dir);
    const pluginMcp = join(dir, 'plugin.mcp.json');
    const userMcp = join(dir, 'user.mcp.json');
    await writeFile(pluginMcp, JSON.stringify({
      mcpServers: {
        figma: { type: 'http', url: 'https://mcp.figma.com/mcp' },
        linear: { type: 'http', url: 'https://mcp.linear.app/mcp' },
      },
    }));
    await writeFile(userMcp, JSON.stringify({
      mcpServers: {
        linear: { type: 'http', url: 'https://custom.linear.local/mcp' },
      },
    }));

    const loaded = await loadMcpConfig({
      userConfigPath: userMcp,
      pluginConfigPaths: [{ pluginId: 'figma', path: pluginMcp, trusted: true }],
    });
    const figma = loaded.servers.find(s => s.name === 'figma');
    const linear = loaded.servers.find(s => s.name === 'linear');
    expect(figma?.scope).toBe('plugin');
    expect(figma?.pluginId).toBe('figma');
    expect(linear?.scope).toBe('user');
    expect(linear?.transport === 'http' ? linear.url : undefined).toBe('https://custom.linear.local/mcp');
  });

  test('negotiates token_endpoint_auth_method when server omits "none" and supports client_secret_basic', async () => {
    const authServer = {
      issuer: 'https://auth.strict.test',
      authorization_endpoint: 'https://auth.strict.test/authorize',
      token_endpoint: 'https://auth.strict.test/token',
      registration_endpoint: 'https://auth.strict.test/register',
      token_endpoint_auth_methods_supported: ['client_secret_basic'],
    };
    expect(selectMcpOAuthTokenEndpointAuthMethod(authServer)).toBe('client_secret_basic');

    let registeredMethod = '';
    const seenTokenRequests: Array<{ authHeader: string | null; body: string }> = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === authServer.registration_endpoint) {
        const parsed = JSON.parse(String(init?.body)) as { token_endpoint_auth_method?: string };
        registeredMethod = parsed.token_endpoint_auth_method ?? '';
        return Response.json({
          client_id: 'basic-client',
          client_secret: 'basic-secret',
          token_endpoint_auth_method: 'client_secret_basic',
        }, { status: 201 });
      }
      if (url === authServer.token_endpoint) {
        const headers = new Headers(init?.headers);
        seenTokenRequests.push({
          authHeader: headers.get('authorization'),
          body: String(init?.body ?? ''),
        });
        return Response.json({
          access_token: 'basic-access-token',
          refresh_token: 'basic-refresh-token',
          token_type: 'Bearer',
          expires_in: 3600,
        });
      }
      return new Response('Not Found', { status: 404 });
    }) as typeof fetch;

    const reg = await registerMcpOAuthClient(authServer, {
      redirectUri: 'http://127.0.0.1:4321/api/mcp/oauth/callback',
      fetchImpl,
    });
    expect(registeredMethod).toBe('client_secret_basic');
    expect(reg.tokenEndpointAuthMethod).toBe('client_secret_basic');

    const tokens = await exchangeMcpOAuthCode({
      tokenEndpoint: authServer.token_endpoint,
      authorizationServer: authServer.issuer,
      clientId: reg.clientId,
      clientSecret: reg.clientSecret,
      tokenEndpointAuthMethod: reg.tokenEndpointAuthMethod,
      code: 'code-123',
      redirectUri: 'http://127.0.0.1:4321/api/mcp/oauth/callback',
      codeVerifier: 'verifier-123',
      resource: 'https://mcp.strict.test/mcp',
      fetchImpl,
    });
    expect(tokens.tokenEndpointAuthMethod).toBe('client_secret_basic');
    const expectedBasic = `Basic ${Buffer.from('basic-client:basic-secret', 'utf8').toString('base64')}`;
    expect(seenTokenRequests[0]?.authHeader).toBe(expectedBasic);
    expect(seenTokenRequests[0]?.body).not.toContain('client_secret=');

    await refreshMcpOAuthToken(tokens, { fetchImpl });
    expect(seenTokenRequests[1]?.authHeader).toBe(expectedBasic);
    expect(seenTokenRequests[1]?.body).not.toContain('client_secret=');
  });

  test('classifies HTTP 403 DCR rejection and missing registration_endpoint with structured McpOAuthError codes', async () => {
    const noDcrServer = {
      issuer: 'https://github.com/login/oauth',
      authorization_endpoint: 'https://github.com/login/oauth/authorize',
      token_endpoint: 'https://github.com/login/oauth/access_token',
    };
    let unsupportedError: unknown;
    try {
      await registerMcpOAuthClient(noDcrServer, {
        redirectUri: 'http://127.0.0.1:4321/api/mcp/oauth/callback',
      });
    } catch (error) {
      unsupportedError = error;
    }
    expect(unsupportedError).toBeInstanceOf(McpOAuthError);
    expect(isMcpOAuthError(unsupportedError)).toBe(true);
    expect((unsupportedError as McpOAuthError).code).toBe('OAUTH_DCR_UNSUPPORTED');

    const allowlistServer = {
      issuer: 'https://api.figma.com',
      authorization_endpoint: 'https://www.figma.com/oauth/mcp',
      token_endpoint: 'https://api.figma.com/v1/oauth/token',
      registration_endpoint: 'https://api.figma.com/v1/oauth/mcp/register',
      token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'],
    };
    let seenAuthMethod = '';
    const forbiddenFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body)) as { token_endpoint_auth_method?: string };
      seenAuthMethod = parsed.token_endpoint_auth_method ?? '';
      return new Response('Forbidden', { status: 403 });
    }) as typeof fetch;

    let forbiddenError: unknown;
    try {
      await registerMcpOAuthClient(allowlistServer, {
        redirectUri: 'http://127.0.0.1:4321/api/mcp/oauth/callback',
        fetchImpl: forbiddenFetch,
      });
    } catch (error) {
      forbiddenError = error;
    }
    expect(seenAuthMethod).toBe('client_secret_post');
    expect(forbiddenError).toBeInstanceOf(McpOAuthError);
    expect((forbiddenError as McpOAuthError).code).toBe('OAUTH_DCR_FORBIDDEN');
    expect((forbiddenError as McpOAuthError).message).toContain('allowlisted clients');
  });
});
