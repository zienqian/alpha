import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPluginRoutes } from "../src/server/plugins";
import { McpOAuthFlowManager, createMcpOAuthProvider, getMcpOAuthRecord } from "../src/runtime/mcp-auth";
import { startServer } from "../src/server/server";

const cleanupDirs: string[] = [];

async function makeTemp(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => undefined);
  }
});

describe("Plugins Marketplace & MCP OAuth 2.1 App Server Routes", () => {
  test("installs Figma Desktop MCP plugin ready-to-use without OAuth registration and connects locally", async () => {
    const configDirectory = await makeTemp("alpha-market-figma-");
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "http://127.0.0.1:3845/mcp") {
        const rpc = JSON.parse(String(init?.body)) as { id?: number; method: string };
        if (rpc.method === "initialize") {
          return Response.json({
            jsonrpc: "2.0",
            id: rpc.id,
            result: { protocolVersion: "2025-03-26", serverInfo: { name: "figma-desktop", version: "1.0" } },
          });
        }
        if (rpc.method === "tools/list") {
          return Response.json({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              tools: [
                {
                  name: "get_design_context",
                  description: "Inspect Figma frame",
                  inputSchema: { type: "object" },
                  annotations: { readOnlyHint: true },
                },
              ],
            },
          });
        }
        return Response.json({ jsonrpc: "2.0", id: rpc.id, result: {} });
      }
      return new Response("Not Found", { status: 404 });
    }) as typeof fetch;

    const handler = createPluginRoutes({
      configs: new Map(),
      configDirectory,
      fetchImpl: mockFetch,
    });

    const installRes = await handler(
      new Request("http://127.0.0.1:4567/api/plugins/install", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ marketplaceId: "figma" }),
      }),
      new URL("http://127.0.0.1:4567/api/plugins/install"),
    );
    expect(installRes.status).toBe(201);
    const installed = await installRes.json() as {
      ok: boolean;
      nextAction: string;
      detail: {
        installed: boolean;
        authKind: string;
        connectionState: string;
        skills: unknown[];
        mcpServers: Array<{ url?: string }>;
      };
    };
    expect(installed.ok).toBe(true);
    expect(installed.nextAction).toBe("ready");
    expect(installed.detail.installed).toBe(true);
    expect(installed.detail.authKind).toBe("none");
    expect(installed.detail.connectionState).toBe("ready");
    expect(installed.detail.skills.length).toBeGreaterThanOrEqual(4);
    expect(installed.detail.mcpServers[0]?.url).toBe("http://127.0.0.1:3845/mcp");

    const mcpRaw = await readFile(join(configDirectory, "plugins", "bundles", "figma", ".mcp.json"), "utf8");
    expect(JSON.parse(mcpRaw).mcpServers.figma.url).toBe("http://127.0.0.1:3845/mcp");

    const testRes = await handler(
      new Request("http://127.0.0.1:4567/api/plugins/actions/figma/test", { method: "POST" }),
      new URL("http://127.0.0.1:4567/api/plugins/actions/figma/test"),
    );
    expect(testRes.status).toBe(200);
    const testBody = await testRes.json() as { statuses: Array<{ status: string; tools: Array<{ name: string }> }> };
    expect(testBody.statuses[0]?.status).toBe("connected");
    expect(testBody.statuses[0]?.tools[0]?.name).toBe("get_design_context");
  });

  test("installs GitHub plugin with PAT credential flow instead of unsupported OAuth DCR", async () => {
    const configDirectory = await makeTemp("alpha-market-github-");
    let seenAuthHeader = "";
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://api.githubcopilot.com/mcp/") {
        const headers = new Headers(init?.headers);
        seenAuthHeader = headers.get("authorization") ?? "";
        const rpc = JSON.parse(String(init?.body)) as { id?: number; method: string };
        if (rpc.method === "initialize") {
          return Response.json({
            jsonrpc: "2.0",
            id: rpc.id,
            result: { protocolVersion: "2025-03-26", serverInfo: { name: "github", version: "1.0" } },
          });
        }
        if (rpc.method === "tools/list") {
          return Response.json({
            jsonrpc: "2.0",
            id: rpc.id,
            result: { tools: [{ name: "list_pull_requests", inputSchema: { type: "object" } }] },
          });
        }
        return Response.json({ jsonrpc: "2.0", id: rpc.id, result: {} });
      }
      return new Response("Not Found", { status: 404 });
    }) as typeof fetch;

    const handler = createPluginRoutes({
      configs: new Map(),
      configDirectory,
      fetchImpl: mockFetch,
    });

    const installRes = await handler(
      new Request("http://127.0.0.1:4567/api/plugins/install", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ marketplaceId: "github" }),
      }),
      new URL("http://127.0.0.1:4567/api/plugins/install"),
    );
    expect(installRes.status).toBe(201);
    const installed = await installRes.json() as {
      ok: boolean;
      nextAction: string;
      detail: { authKind: string; connectionState: string };
    };
    expect(installed.ok).toBe(true);
    expect(installed.nextAction).toBe("credentials");
    expect(installed.detail.authKind).toBe("credential");
    expect(installed.detail.connectionState).toBe("auth_required");

    // Missing required PAT fails cleanly with 400
    let missingError: unknown;
    try {
      await handler(
        new Request("http://127.0.0.1:4567/api/plugins/actions/github/credentials", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ values: { token: "   " } }),
        }),
        new URL("http://127.0.0.1:4567/api/plugins/actions/github/credentials"),
      );
    } catch (error) {
      missingError = error;
    }
    expect((missingError as { status?: number; code?: string })?.status).toBe(400);
    expect((missingError as { status?: number; code?: string })?.code).toBe("PLUGIN_CREDENTIALS_REQUIRED");

    const credRes = await handler(
      new Request("http://127.0.0.1:4567/api/plugins/actions/github/credentials", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ values: { token: "ghp_secret_pat_token" } }),
      }),
      new URL("http://127.0.0.1:4567/api/plugins/actions/github/credentials"),
    );
    expect(credRes.status).toBe(200);
    const credText = await credRes.text();
    expect(credText).not.toContain("ghp_secret_pat_token");
    const credBody = JSON.parse(credText) as { detail: { connectionState: string; hasStoredSecrets: boolean } };
    expect(credBody.detail.connectionState).toBe("connected");
    expect(credBody.detail.hasStoredSecrets).toBe(true);

    const testRes = await handler(
      new Request("http://127.0.0.1:4567/api/plugins/actions/github/test", { method: "POST" }),
      new URL("http://127.0.0.1:4567/api/plugins/actions/github/test"),
    );
    const testBody = await testRes.json() as { statuses: Array<{ status: string; tools: Array<{ name: string }> }> };
    expect(testBody.statuses[0]?.status).toBe("connected");
    expect(seenAuthHeader).toBe("Bearer ghp_secret_pat_token");
  });

  test("lists curated marketplace, installs Linear Codex bundle, completes OAuth 2.1 flow, and uninstalls cleanly", async () => {
    const configDirectory = await makeTemp("alpha-market-config-");
    const oauthFlows = new McpOAuthFlowManager();

    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://mcp.linear.app/mcp") {
        const headers = new Headers(init?.headers);
        if (headers.get("authorization") !== "Bearer linear-live-token") {
          return new Response("Unauthorized", {
            status: 401,
            headers: {
              "WWW-Authenticate": 'Bearer resource_metadata="https://mcp.linear.app/.well-known/oauth-protected-resource"',
            },
          });
        }
        const rpc = JSON.parse(String(init?.body)) as { id?: number; method: string };
        if (rpc.method === "initialize") {
          return Response.json({
            jsonrpc: "2.0",
            id: rpc.id,
            result: { protocolVersion: "2025-03-26", serverInfo: { name: "linear", version: "1.0" } },
          });
        }
        if (rpc.method === "tools/list") {
          return Response.json({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              tools: [
                {
                  name: "list_issues",
                  description: "List Linear issues",
                  inputSchema: { type: "object" },
                  annotations: { readOnlyHint: true },
                },
              ],
            },
          });
        }
        return Response.json({ jsonrpc: "2.0", id: rpc.id, result: {} });
      }
      if (url === "https://mcp.linear.app/.well-known/oauth-protected-resource") {
        return Response.json({
          resource: "https://mcp.linear.app/mcp",
          authorization_servers: ["https://mcp.linear.app"],
          scopes_supported: ["read", "write"],
        });
      }
      if (url === "https://mcp.linear.app/.well-known/oauth-authorization-server") {
        return Response.json({
          issuer: "https://mcp.linear.app",
          authorization_endpoint: "https://mcp.linear.app/authorize",
          token_endpoint: "https://mcp.linear.app/token",
          registration_endpoint: "https://mcp.linear.app/register",
        });
      }
      if (url === "https://mcp.linear.app/register") {
        return Response.json({ client_id: "linear-dcr-client" }, { status: 201 });
      }
      if (url === "https://mcp.linear.app/token") {
        return Response.json({
          access_token: "linear-live-token",
          refresh_token: "linear-refresh-token",
          token_type: "Bearer",
          expires_in: 3600,
        });
      }
      return new Response("Not Found", { status: 404 });
    }) as typeof fetch;

    const handler = createPluginRoutes({
      configs: new Map(),
      configDirectory,
      oauthFlows,
      origin: () => "http://127.0.0.1:4567",
      fetchImpl: mockFetch,
    });

    // 1. Marketplace lists all 7 curated plugins
    const marketRes = await handler(
      new Request("http://127.0.0.1:4567/api/plugins/marketplace"),
      new URL("http://127.0.0.1:4567/api/plugins/marketplace"),
    );
    expect(marketRes.status).toBe(200);
    const market = await marketRes.json() as { items: Array<{ id: string; installed: boolean; connectionState: string }> };
    expect(market.items.map(i => i.id)).toEqual([
      "figma", "github", "linear", "notion", "playwright", "context7", "sentry",
    ]);
    expect(market.items[0]?.installed).toBe(false);

    // 2. One-click install Linear bundle
    const installRes = await handler(
      new Request("http://127.0.0.1:4567/api/plugins/install", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ marketplaceId: "linear" }),
      }),
      new URL("http://127.0.0.1:4567/api/plugins/install"),
    );
    expect(installRes.status).toBe(201);
    const installed = await installRes.json() as { ok: boolean; nextAction: string; detail: { installed: boolean; connectionState: string; skills: unknown[] } };
    expect(installed.ok).toBe(true);
    expect(installed.nextAction).toBe("oauth");
    expect(installed.detail.installed).toBe(true);
    expect(installed.detail.connectionState).toBe("auth_required");
    expect(installed.detail.skills.length).toBeGreaterThanOrEqual(1);

    // Verify materialized Codex bundle on disk
    const manifestRaw = await readFile(join(configDirectory, "plugins", "bundles", "linear", ".codex-plugin", "plugin.json"), "utf8");
    expect(JSON.parse(manifestRaw).name).toBe("linear");

    // 3. Start OAuth flow
    const startRes = await handler(
      new Request("http://127.0.0.1:4567/api/plugins/actions/linear/oauth/start", { method: "POST" }),
      new URL("http://127.0.0.1:4567/api/plugins/actions/linear/oauth/start"),
    );
    expect(startRes.status).toBe(200);
    const started = await startRes.json() as { ok: boolean; authorizationUrl: string };
    expect(started.ok).toBe(true);
    const authUrl = new URL(started.authorizationUrl);
    const state = authUrl.searchParams.get("state");
    expect(state).toBeTruthy();

    // 4. Complete callback & verify single-use state rejection on replay
    const completed = await oauthFlows.completeCallback({
      configDirectory,
      state,
      code: "linear-auth-code",
      fetchImpl: mockFetch,
    });
    expect(completed.ok).toBe(true);

    const replay = await oauthFlows.completeCallback({
      configDirectory,
      state,
      code: "linear-auth-code",
      fetchImpl: mockFetch,
    });
    expect(replay.ok).toBe(false);

    // 5. Verify detail now reports connected & test discovers tools
    const detailRes = await handler(
      new Request("http://127.0.0.1:4567/api/plugins/detail/linear"),
      new URL("http://127.0.0.1:4567/api/plugins/detail/linear"),
    );
    const detail = await detailRes.json() as { connectionState: string; hasOAuthToken: boolean };
    expect(detail.connectionState).toBe("connected");
    expect(detail.hasOAuthToken).toBe(true);

    const testRes = await handler(
      new Request("http://127.0.0.1:4567/api/plugins/actions/linear/test", { method: "POST" }),
      new URL("http://127.0.0.1:4567/api/plugins/actions/linear/test"),
    );
    const testBody = await testRes.json() as { statuses: Array<{ status: string; tools: Array<{ name: string }> }> };
    expect(testBody.statuses[0]?.status).toBe("connected");
    expect(testBody.statuses[0]?.tools[0]?.name).toBe("list_issues");

    // Verify OAuth provider reads persisted token
    const provider = createMcpOAuthProvider(configDirectory, { fetchImpl: mockFetch });
    expect(await provider.getAccessToken({
      name: "linear",
      transport: "http",
      scope: "plugin",
      sourcePath: "x",
      url: "https://mcp.linear.app/mcp",
      headerKeys: [],
    })).toBe("linear-live-token");

    // 6. Uninstall cascades OAuth token cleanup
    const delRes = await handler(
      new Request("http://127.0.0.1:4567/api/plugins/linear", { method: "DELETE" }),
      new URL("http://127.0.0.1:4567/api/plugins/linear"),
    );
    expect(delRes.status).toBe(200);
    expect(await getMcpOAuthRecord(configDirectory, "https://mcp.linear.app/mcp")).toBeUndefined();
  });

  test("returns structured OAUTH_DCR_FORBIDDEN error code when remote OAuth server rejects DCR with 403", async () => {
    const configDirectory = await makeTemp("alpha-market-403-");
    const oauthFlows = new McpOAuthFlowManager();
    const mockFetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://mcp.linear.app/mcp") {
        return new Response("Unauthorized", {
          status: 401,
          headers: { "WWW-Authenticate": 'Bearer resource_metadata="https://mcp.linear.app/.well-known/oauth-protected-resource"' },
        });
      }
      if (url === "https://mcp.linear.app/.well-known/oauth-protected-resource") {
        return Response.json({
          resource: "https://mcp.linear.app/mcp",
          authorization_servers: ["https://mcp.linear.app"],
        });
      }
      if (url === "https://mcp.linear.app/.well-known/oauth-authorization-server") {
        return Response.json({
          issuer: "https://mcp.linear.app",
          authorization_endpoint: "https://mcp.linear.app/authorize",
          token_endpoint: "https://mcp.linear.app/token",
          registration_endpoint: "https://mcp.linear.app/register",
        });
      }
      if (url === "https://mcp.linear.app/register") {
        return new Response("Forbidden", { status: 403 });
      }
      return new Response("Not Found", { status: 404 });
    }) as typeof fetch;

    const handler = createPluginRoutes({
      configs: new Map(),
      configDirectory,
      oauthFlows,
      origin: () => "http://127.0.0.1:4567",
      fetchImpl: mockFetch,
    });

    const startRes = await handler(
      new Request("http://127.0.0.1:4567/api/plugins/actions/linear/oauth/start", { method: "POST" }),
      new URL("http://127.0.0.1:4567/api/plugins/actions/linear/oauth/start"),
    );
    expect(startRes.status).toBe(502);
    const body = await startRes.json() as { ok: boolean; code: string; message: string };
    expect(body.ok).toBe(false);
    expect(body.code).toBe("OAUTH_DCR_FORBIDDEN");
    expect(body.message).toContain("HTTP 403");
  });

  test("saves plugin credentials privately without exposing plaintext in detail API", async () => {
    const configDirectory = await makeTemp("alpha-market-cred-");
    const handler = createPluginRoutes({
      configs: new Map(),
      configDirectory,
    });

    await handler(
      new Request("http://127.0.0.1:4567/api/plugins/install", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ marketplaceId: "context7" }),
      }),
      new URL("http://127.0.0.1:4567/api/plugins/install"),
    );

    const credRes = await handler(
      new Request("http://127.0.0.1:4567/api/plugins/actions/context7/credentials", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ values: { apiKey: "ctx7sk-super-secret-value" } }),
      }),
      new URL("http://127.0.0.1:4567/api/plugins/actions/context7/credentials"),
    );
    expect(credRes.status).toBe(200);
    const bodyText = await credRes.text();
    expect(bodyText).not.toContain("ctx7sk-super-secret-value");
    const parsed = JSON.parse(bodyText) as { detail: { hasStoredSecrets: boolean; connectionState: string } };
    expect(parsed.detail.hasStoredSecrets).toBe(true);
    expect(parsed.detail.connectionState).toBe("connected");
  });

  test("loopback /api/mcp/oauth/callback rejects invalid state without Bearer token and returns strict CSP HTML", async () => {
    const root = await makeTemp("alpha-oauth-http-");
    const server = await startServer({
      directory: join(root, "runtime"),
      configDirectory: join(root, "config"),
      databasePath: join(root, "sessions.db"),
      port: 0,
      host: "127.0.0.1",
      noAuth: false,
      configs: [],
    });
    try {
      const res = await fetch(`${server.origin}/api/mcp/oauth/callback?state=invalid-state&code=abc`, {
        headers: { "Sec-Fetch-Site": "cross-site" },
      });
      expect(res.status).toBe(400);
      expect(res.headers.get("content-type")).toContain("text/html");
      expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");
    } finally {
      await server.close();
    }
  });
});
