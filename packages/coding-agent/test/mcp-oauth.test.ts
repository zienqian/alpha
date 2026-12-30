import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  McpAuthRequiredError,
  buildMcpOAuthAuthorizationUrl,
  connectMcpServer,
  createPkcePair,
  discoverMcpOAuthMetadata,
  exchangeMcpOAuthCode,
  loadMcpConfig,
  parseWwwAuthenticateHeader,
  refreshMcpOAuthToken,
  registerMcpOAuthClient,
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
});
