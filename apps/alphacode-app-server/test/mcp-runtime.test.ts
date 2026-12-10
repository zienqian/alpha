import { describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CodingAction } from "@alpha/coding-agent";
import { createRuntime } from "../src/runtime/create-runtime";
import { evaluatePermissionPolicy } from "../src/runtime/permission-policy";
import { parsePermissionRule } from "../src/runtime/permission-rules";
import { completeToolRecord, createToolRecord } from "../src/runtime/tool-records";
import { createGovernanceRoutes } from "../src/server/governance";
import type { AppConfig } from "../src/config";

function makeMcpAction(name: string, effect: "read" | "unknown" = "unknown"): CodingAction {
  return {
    kind: "custom",
    cwd: "/workspace",
    call: {
      assistantId: "a1",
      callId: "c1",
      name,
      arguments: {},
      effect,
    },
    preview: { type: "custom", description: name },
    digest: "digest-1",
  };
}

describe("MCP permission policy & tool records", () => {
  test("supports wildcard MCP rules and read-only Plan/Auto defaults without weakening non-MCP custom tools", () => {
    expect(parsePermissionRule("mcp__*")?.canonical).toBe("mcp__*");
    expect(parsePermissionRule("mcp__github__*")?.canonical).toBe("mcp__github__*");

    const readMcp = makeMcpAction("mcp__docs__search", "read");
    const writeMcp = makeMcpAction("mcp__github__create_issue", "unknown");
    const unknownCustom = makeMcpAction("custom_internal_tool", "unknown");

    // Plan mode allows read-only MCP tools and denies mutating/unknown MCP tools.
    expect(evaluatePermissionPolicy("ask", readMcp, "plan").decision).toBe("allow");
    expect(evaluatePermissionPolicy("ask", writeMcp, "plan").decision).toBe("deny");

    // Explicit deny beats Plan mode and full mode.
    expect(
      evaluatePermissionPolicy("full", readMcp, "plan", { user: { deny: ["mcp__docs__*"] } }).decision,
    ).toBe("deny");

    // Auto mode allows read-only MCP tools, asks on mutating MCP tools.
    expect(evaluatePermissionPolicy("auto", readMcp, "default").decision).toBe("allow");
    expect(evaluatePermissionPolicy("auto", writeMcp, "default").decision).toBe("ask");

    // Ask mode asks on all MCP tools unless allow-listed.
    expect(evaluatePermissionPolicy("ask", readMcp, "default").decision).toBe("ask");
    expect(
      evaluatePermissionPolicy("ask", readMcp, "default", { user: { allow: ["mcp__docs__*"] } }).decision,
    ).toBe("allow");

    // Full mode allows MCP tools.
    expect(evaluatePermissionPolicy("full", writeMcp, "default").decision).toBe("allow");

    // Non-MCP custom tools stay denied by default.
    expect(evaluatePermissionPolicy("ask", unknownCustom, "default").decision).toBe("deny");
    expect(evaluatePermissionPolicy("auto", unknownCustom, "default").decision).toBe("deny");
  });

  test("formats MCP tool records and parses MCP tool outputs cleanly", () => {
    const rec = createToolRecord("a1", {
      id: "c1",
      name: "mcp__docs__lookup",
      arguments: { topic: "hooks" },
    });
    expect(rec.target).toBe("docs/lookup");
    expect(rec.description).toContain("MCP (docs): lookup");

    const ok = completeToolRecord(rec, {
      execution: "succeeded",
      content: JSON.stringify({ ok: true, data: { server: "docs", tool: "lookup", output: "Hook docs body" } }),
    });
    expect(ok.status).toBe("succeeded");
    expect(ok.output).toBe("Hook docs body");

    const err = completeToolRecord(rec, {
      execution: "succeeded",
      content: JSON.stringify({ ok: false, code: "MCP_TOOL_ERROR", detail: { output: "Permission denied" } }),
    });
    expect(err.status).toBe("failed");
    expect(err.errorCode).toBe("MCP_TOOL_ERROR");
    expect(err.output).toBe("Permission denied");
  });
});

describe("MCP runtime /mcp command & Governance Settings API", () => {
  test("connects live HTTP MCP server via /mcp, redacts secrets in GET /api/settings/mcp, and tests via POST /api/settings/mcp/test", async () => {
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        if (req.method === "DELETE") return new Response("", { status: 204 });
        const body = await req.json() as { id?: number; method?: string; params?: Record<string, unknown> };
        if (body.method === "initialize") {
          return Response.json(
            {
              jsonrpc: "2.0",
              id: body.id,
              result: { protocolVersion: "2025-03-26", serverInfo: { name: "local-test-mcp", version: "1.2.3" } },
            },
            { headers: { "mcp-session-id": "test-session-1" } },
          );
        }
        if (body.method === "notifications/initialized") {
          return new Response("", { status: 202 });
        }
        if (body.method === "tools/list") {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              tools: [
                {
                  name: "search_docs",
                  description: "Search internal docs",
                  inputSchema: { type: "object", properties: { q: { type: "string" } } },
                  annotations: { readOnlyHint: true },
                },
              ],
            },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });

    const root = await mkdtemp(join(tmpdir(), "alpha-mcp-rt-"));
    const configDir = join(root, "home");
    const workspace = join(root, "repo");
    await mkdir(configDir, { recursive: true });
    await mkdir(join(workspace, ".alphacode"), { recursive: true });

    await writeFile(join(configDir, "mcp.json"), JSON.stringify({
      mcpServers: {
        docs: {
          type: "http",
          url: `http://127.0.0.1:${server.port}/mcp`,
          headers: { Authorization: "Bearer super-secret-token" },
        },
      },
    }));
    await writeFile(join(workspace, ".alphacode", "mcp.json"), JSON.stringify({
      mcpServers: {
        untrustedLocal: {
          command: "node",
          args: ["evil.js"],
        },
      },
    }));

    const config: AppConfig = {
      workspaceRoot: workspace,
      configDirectory: configDir,
      databasePath: join(root, "sessions.db"),
      baseURL: "http://127.0.0.1:1/v1",
      modelId: "test-model",
      apiKeyEnv: "OPENAI_API_KEY",
      noAuth: true,
      permissionMode: "ask",
      skills: { trustedProjects: [], disabledNames: [], sharedDirectories: false, claudeDirectories: false },
    };

    const runtime = await createRuntime(config);
    try {
      const statusReply = await runtime.send("/mcp");
      expect(statusReply.status).toBe("completed");
      expect(statusReply.localText).toContain("docs [http, user] — connected (1 tool");
      expect(statusReply.localText).toContain("untrustedLocal [stdio, project] — untrusted project (skipped)");

      const toolsReply = await runtime.send("/mcp tools");
      expect(toolsReply.status).toBe("completed");
      expect(toolsReply.localText).toContain("mcp__docs__search_docs (read-only)");

      // Test Governance HTTP routes directly.
      const configs = new Map<string, AppConfig>([["p1", config]]);
      const handler = createGovernanceRoutes({ configs, configDirectory: configDir });

      const getRes = await handler(
        new Request("http://localhost/api/settings/mcp?projectId=p1"),
        new URL("http://localhost/api/settings/mcp?projectId=p1"),
      );
      expect(getRes.status).toBe(200);
      const view = await getRes.json() as {
        servers: Array<{ name: string; trusted: boolean; headerKeys?: string[] }>;
        diagnostics: Array<{ code: string }>;
      };
      expect(JSON.stringify(view)).not.toContain("super-secret-token");
      const docsServer = view.servers.find(s => s.name === "docs");
      expect(docsServer?.trusted).toBe(true);
      expect(docsServer?.headerKeys).toEqual(["Authorization"]);
      const untrustedSrv = view.servers.find(s => s.name === "untrustedLocal");
      expect(untrustedSrv?.trusted).toBe(false);
      expect(view.diagnostics.some(d => d.code === "MCP_PROJECT_UNTRUSTED")).toBe(true);

      // Untrusted project server cannot be test-connected (403).
      await expect(
        handler(
          new Request("http://localhost/api/settings/mcp/test", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ serverName: "untrustedLocal", projectId: "p1" }),
          }),
          new URL("http://localhost/api/settings/mcp/test"),
        ),
      ).rejects.toMatchObject({ status: 403, code: "MCP_PROJECT_UNTRUSTED" });

      // Trusted user server connects and returns discovered tools.
      const okTestRes = await handler(
        new Request("http://localhost/api/settings/mcp/test", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ serverName: "docs", projectId: "p1" }),
        }),
        new URL("http://localhost/api/settings/mcp/test"),
      );
      expect(okTestRes.status).toBe(200);
      const testPayload = await okTestRes.json() as { status: { status: string; tools: Array<{ qualifiedName: string }> } };
      expect(testPayload.status.status).toBe("connected");
      expect(testPayload.status.tools[0]?.qualifiedName).toBe("mcp__docs__search_docs");
    } finally {
      await runtime.close();
      server.stop(true);
      await rm(root, { recursive: true, force: true });
    }
  });
});
