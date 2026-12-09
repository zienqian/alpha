import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runDoctor } from "../src/doctor";
import { matchingCommands } from "../src/ui/commands";

test("CLI slash commands include /instructions", () => {
  const hits = matchingCommands("/inst");
  expect(hits.some(cmd => cmd.name === "/instructions")).toBe(true);
});

test("alphacode doctor reports hierarchical instructions, imports, rules, and diagnostics", async () => {
  const dir = await mkdtemp(join(tmpdir(), "alphacode-doctor-inst-"));
  const configDir = join(dir, "config");
  const workspace = join(dir, "workspace");
  await mkdir(join(workspace, ".alphacode", "rules"), { recursive: true });
  await mkdir(join(workspace, "docs"), { recursive: true });
  await mkdir(configDir, { recursive: true });

  await writeFile(join(configDir, "AGENTS.md"), "Global instructions.\n");
  await writeFile(join(workspace, "AGENTS.md"), "Root.\n@docs/style.md\n");
  await writeFile(join(workspace, "docs", "style.md"), "Style guide.\n");
  await writeFile(join(workspace, ".alphacode", "rules", "tests.md"), "---\npaths: test/**\n---\nRun tests.\n");

  try {
    const okReport = await runDoctor({
      args: ["-C", workspace],
      cwd: workspace,
      env: { ALPHACODE_HOME: configDir, ADK_MODEL: "gpt-5", OPENAI_API_KEY: "test-key" },
      locale: { language: "en", formatLocale: "en-US" },
    });
    const instCheck = okReport.checks.find(c => c.id === "instructions");
    expect(instCheck?.status).toBe("ok");
    expect(instCheck?.detail).toContain("global AGENTS.md");
    expect(instCheck?.detail).toContain("AGENTS.md");
    expect(instCheck?.detail).toContain("1 @import");
    expect(instCheck?.detail).toContain("1 rule");

    // Introduce a broken @import -> doctor surfaces warn status with diagnostic code.
    await writeFile(join(workspace, "AGENTS.md"), "Root.\n@docs/does-not-exist.md\n");
    const warnReport = await runDoctor({
      args: ["-C", workspace],
      cwd: workspace,
      env: { ALPHACODE_HOME: configDir, ADK_MODEL: "gpt-5", OPENAI_API_KEY: "test-key" },
      locale: { language: "en", formatLocale: "en-US" },
    });
    const warnCheck = warnReport.checks.find(c => c.id === "instructions");
    expect(warnCheck?.status).toBe("warn");
    expect(warnCheck?.detail).toContain("IMPORT_NOT_FOUND");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
