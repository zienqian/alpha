import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runDoctor } from "../src/doctor";
import { matchingCommands } from "../src/ui/commands";

test("matchingCommands exposes /hooks built-in command", () => {
  const matches = matchingCommands("/hoo");
  expect(matches.some(item => item.name === "/hooks")).toBe(true);
});

test("runDoctor checks lifecycle hooks configuration and warns on untrusted project hooks", async () => {
  const root = await mkdtemp(join(tmpdir(), "alpha-doctor-hooks-"));
  const home = join(root, "home");
  const workspace = join(root, "workspace");
  try {
    await mkdir(home, { recursive: true });
    await mkdir(join(workspace, ".alphacode"), { recursive: true });
    await writeFile(join(home, "config.yaml"), "model:\n  id: gpt-test\n");

    const env = {
      ALPHACODE_HOME: home,
      ALPHACODE_WORKSPACE: workspace,
      OPENAI_API_KEY: "test-key",
    };

    const emptyReport = await runDoctor({ env, cwd: workspace });
    const emptyHooks = emptyReport.checks.find(check => check.id === "hooks");
    expect(emptyHooks?.status).toBe("ok");
    expect(emptyHooks?.detail).toContain("None configured");

    await writeFile(join(home, "hooks.json"), JSON.stringify({
      hooks: {
        PreToolUse: [{ matcher: "run_command", command: "echo check" }],
        Stop: [{ command: "echo done" }],
      },
    }));

    const activeReport = await runDoctor({ env, cwd: workspace });
    const activeHooks = activeReport.checks.find(check => check.id === "hooks");
    expect(activeHooks?.status).toBe("ok");
    expect(activeHooks?.detail).toContain("2 active");
    expect(activeHooks?.detail).toContain("PreToolUse: 1");
    expect(activeHooks?.detail).toContain("Stop: 1");

    await writeFile(join(workspace, ".alphacode", "hooks.json"), JSON.stringify({
      hooks: {
        PostToolUse: [{ matcher: "edit_file", command: "echo fmt" }],
      },
    }));

    const warnReport = await runDoctor({ env, cwd: workspace });
    const warnHooks = warnReport.checks.find(check => check.id === "hooks");
    expect(warnHooks?.status).toBe("warn");
    expect(warnHooks?.detail).toContain("HOOK_UNTRUSTED_PROJECT");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
