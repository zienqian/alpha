import { describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runDoctor } from "../src/doctor";
import { matchingCommands } from "../src/ui/commands";

describe("CLI MCP integration & doctor diagnostics", () => {
  test("includes /mcp in slash command completions", () => {
    const matches = matchingCommands("/mcp");
    expect(matches.some(item => item.name === "/mcp")).toBe(true);
  });

  test("doctor reports configured MCP servers and warns on untrusted project MCP config", async () => {
    const root = await mkdtemp(join(tmpdir(), "alpha-cli-mcp-doc-"));
    const home = join(root, "home");
    const repo = join(root, "repo");
    await mkdir(home, { recursive: true });
    await mkdir(join(repo, ".alphacode"), { recursive: true });
    await writeFile(join(home, "config.yaml"), "model: test-model\nnoAuth: true\n");
    await writeFile(join(home, "mcp.json"), JSON.stringify({
      mcpServers: {
        docs: { type: "http", url: "https://mcp.example.com/mcp" },
      },
    }));

    try {
      const cleanReport = await runDoctor({
        args: [],
        cwd: repo,
        env: { ALPHACODE_HOME: home },
        locale: { language: "en", formatLocale: "en-US" },
      });
      const mcpCheck = cleanReport.checks.find(c => c.id === "mcp");
      expect(mcpCheck?.status).toBe("ok");
      expect(mcpCheck?.detail).toContain("1 configured");
      expect(mcpCheck?.detail).toContain("http: 1");

      // Add an untrusted project MCP server -> doctor reports warn with diagnostic.
      await writeFile(join(repo, ".alphacode", "mcp.json"), JSON.stringify({
        mcpServers: {
          local: { command: "node", args: ["mcp.js"] },
        },
      }));
      const warnReport = await runDoctor({
        args: [],
        cwd: repo,
        env: { ALPHACODE_HOME: home },
        locale: { language: "en", formatLocale: "en-US" },
      });
      const warnCheck = warnReport.checks.find(c => c.id === "mcp");
      expect(warnCheck?.status).toBe("warn");
      expect(warnCheck?.detail).toContain("MCP_PROJECT_UNTRUSTED");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
