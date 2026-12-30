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
  test("lists curated marketplace, installs Figma Codex bundle, completes OAuth 2.1 flow, and uninstalls cleanly", async () => {
    const configDirectory = await makeTemp("alpha-market-config-");
    const oauthFlows = new McpOAuthFlowManager();

    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://mcp.figma.com/mcp") {
        const headers = new Headers(init?.headers);
        if (headers.get("authorization") !== "Bearer figma-live-token") {
          return new Response("Unauthorized", {
            status: 401,
            headers: {
              "WWW-Authenticate": 'Bearer resource_metadata="https://mcp.figma.com/.well-known/oauth-protected-resource"',
            },
          });
        }
        const rpc = JSON.parse(String(init?.body)) as { id?: number; method: string };
        if (rpc.method === "initialize") {
          return Response.json({
            jsonrpc: "2.0",
            id: rpc.id,
            result: { protocolVersion: "2025-03-26", serverInfo: { name: "figma", version: "1.0" } },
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
      if (url === "https://mcp.figma.com/.well-known/oauth-protected-resource") {
        return Response.json({
          resource: "https://mcp.figma.com/mcp",
          authorization_servers: ["https://www.figma.com"],
          scopes_supported: ["mcp:connect"],
        });
      }
      if (url === "https://www.figma.com/.well-known/oauth-authorization-server") {
        return Response.json({
          issuer: "https://www.figma.com",
          authorization_endpoint: "https://www.figma.com/oauth",
          token_endpoint: "https://api.figma.com/v1/oauth/token",
          registration_endpoint: "https://api.figma.com/v1/oauth/register",
        });
      }
      if (url === "https://api.figma.com/v1/oauth/register") {
        return Response.json({ client_id: "figma-dcr-client" }, { status: 201 });
      }
      if (url === "https://api.figma.com/v1/oauth/token") {
        return Response.json({
          access_token: "figma-live-token",
          refresh_token: "figma-refresh-token",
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

    // 2. One-click install Figma bundle
    const installRes = await handler(
      new Request("http://127.0.0.1:4567/api/plugins/install", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ marketplaceId: "figma" }),
      }),
      new URL("http://127.0.0.1:4567/api/plugins/install"),
    );
    expect(installRes.status).toBe(201);
    const installed = await installRes.json() as { ok: boolean; nextAction: string; detail: { installed: boolean; connectionState: string; skills: unknown[] } };
    expect(installed.ok).toBe(true);
    expect(installed.nextAction).toBe("oauth");
    expect(installed.detail.installed).toBe(true);
    expect(installed.detail.connectionState).toBe("auth_required");
    expect(installed.detail.skills.length).toBeGreaterThanOrEqual(4);

    // Verify materialized Codex bundle on disk
    const manifestRaw = await readFile(join(configDirectory, "plugins", "bundles", "figma", ".codex-plugin", "plugin.json"), "utf8");
    expect(JSON.parse(manifestRaw).name).toBe("figma");

    // 3. Start OAuth flow
    const startRes = await handler(
      new Request("http://127.0.0.1:4567/api/plugins/actions/figma/oauth/start", { method: "POST" }),
      new URL("http://127.0.0.1:4567/api/plugins/actions/figma/oauth/start"),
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
      code: "figma-auth-code",
      fetchImpl: mockFetch,
    });
    expect(completed.ok).toBe(true);

    const replay = await oauthFlows.completeCallback({
      configDirectory,
      state,
      code: "figma-auth-code",
      fetchImpl: mockFetch,
    });
    expect(replay.ok).toBe(false);

    // 5. Verify detail now reports connected & test discovers tools
    const detailRes = await handler(
      new Request("http://127.0.0.1:4567/api/plugins/detail/figma"),
      new URL("http://127.0.0.1:4567/api/plugins/detail/figma"),
    );
    const detail = await detailRes.json() as { connectionState: string; hasOAuthToken: boolean };
    expect(detail.connectionState).toBe("connected");
    expect(detail.hasOAuthToken).toBe(true);

    const testRes = await handler(
      new Request("http://127.0.0.1:4567/api/plugins/actions/figma/test", { method: "POST" }),
      new URL("http://127.0.0.1:4567/api/plugins/actions/figma/test"),
    );
    const testBody = await testRes.json() as { statuses: Array<{ status: string; tools: Array<{ name: string }> }> };
    expect(testBody.statuses[0]?.status).toBe("connected");
    expect(testBody.statuses[0]?.tools[0]?.name).toBe("get_design_context");

    // Verify OAuth provider reads persisted token
    const provider = createMcpOAuthProvider(configDirectory, { fetchImpl: mockFetch });
    expect(await provider.getAccessToken({
      name: "figma",
      transport: "http",
      scope: "plugin",
      sourcePath: "x",
      url: "https://mcp.figma.com/mcp",
      headerKeys: [],
    })).toBe("figma-live-token");

    // 6. Uninstall cascades OAuth token cleanup
    const delRes = await handler(
      new Request("http://127.0.0.1:4567/api/plugins/figma", { method: "DELETE" }),
      new URL("http://127.0.0.1:4567/api/plugins/figma"),
    );
    expect(delRes.status).toBe(200);
    expect(await getMcpOAuthRecord(configDirectory, "https://mcp.figma.com/mcp")).toBeUndefined();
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
