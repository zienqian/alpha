import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHookSessionStats, formatHooksStatus, loadRuntimeHooks, recordHookExecution } from "../src/runtime/hooks";
import { completeToolRecord, createToolRecord } from "../src/runtime/tool-records";
import { createRuntime } from "../src/runtime/create-runtime";
import { defaultSkillsSettings } from "../src/global-config";

test("loadRuntimeHooks loads user hooks and gates project hooks on trustedProjects", async () => {
  const root = await mkdtemp(join(tmpdir(), "alpha-hooks-runtime-"));
  const configDirectory = join(root, "home");
  const workspace = join(root, "workspace");
  try {
    await mkdir(configDirectory, { recursive: true });
    await mkdir(join(workspace, ".alphacode"), { recursive: true });
    await writeFile(join(configDirectory, "hooks.json"), JSON.stringify({
      hooks: {
        PreToolUse: [{ id: "user-guard", matcher: "run_command", command: "echo ok" }],
      },
    }));
    await writeFile(join(workspace, ".alphacode", "hooks.json"), JSON.stringify({
      hooks: {
        PostToolUse: [{ id: "project-fmt", matcher: "edit_file", command: "echo fmt" }],
      },
    }));

    const untrusted = await loadRuntimeHooks({ configDirectory, skills: defaultSkillsSettings }, workspace);
    expect(untrusted.hooks).toHaveLength(1);
    expect(untrusted.hooks[0]?.id).toBe("user-guard");
    expect(untrusted.diagnostics.map(d => d.code)).toEqual(["HOOK_UNTRUSTED_PROJECT"]);
    expect(formatHooksStatus(untrusted)).toContain("skipped (untrusted project)");

    const trusted = await loadRuntimeHooks({
      configDirectory,
      skills: { ...defaultSkillsSettings, trustedProjects: [workspace] },
    }, workspace);
    expect(trusted.hooks).toHaveLength(2);
    expect(trusted.diagnostics).toHaveLength(0);

    const stats = createHookSessionStats();
    recordHookExecution(stats, {
      event: "PreToolUse",
      hookId: "user-guard",
      command: "echo ok",
      source: "user",
      runId: "r1",
      toolName: "run_command",
      durationMs: 12,
      outcome: "block",
      exitCode: 2,
      reason: "Blocked dangerous command",
    });
    const statusText = formatHooksStatus(trusted, stats);
    expect(statusText).toContain("PreToolUse (1):");
    expect(statusText).toContain("PostToolUse (1):");
    expect(statusText).toContain("Session activity: 1 run(s) · 1 blocked");
    expect(statusText).toContain("Blocked dangerous command");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("completeToolRecord surfaces HOOK_BLOCKED on denied calls and hookFeedback on succeeded calls", () => {
  const edit = createToolRecord("a1", { id: "c1", name: "edit_file", arguments: { path: ".env" } });
  const denied = completeToolRecord(edit, {
    execution: "denied",
    content: JSON.stringify({
      ok: false,
      code: "HOOK_BLOCKED",
      detail: { tool: "edit_file", hookId: "protect-env", reason: "Editing .env is forbidden" },
    }),
  });
  expect(denied.status).toBe("denied");
  expect(denied.errorCode).toBe("HOOK_BLOCKED");
  expect(denied.error).toBe("HOOK_BLOCKED: Editing .env is forbidden");
  expect(denied.output).toBe("Editing .env is forbidden");

  const succeeded = completeToolRecord(edit, {
    execution: "succeeded",
    content: JSON.stringify({
      ok: true,
      data: { changed: true },
      hookFeedback: ["[prettier] Formatted .env"],
    }),
  });
  expect(succeeded.status).toBe("succeeded");
  expect(succeeded.output).toContain("File updated.");
  expect(succeeded.output).toContain("hook: [prettier] Formatted .env");
});

test("/hooks local command reports loaded hooks without invoking the model", async () => {
  const root = await mkdtemp(join(tmpdir(), "alpha-hooks-cmd-"));
  const configDirectory = join(root, "home");
  const workspaceRoot = join(root, "workspace");
  try {
    await mkdir(configDirectory, { recursive: true });
    await mkdir(workspaceRoot, { recursive: true });
    await writeFile(join(configDirectory, "hooks.json"), JSON.stringify({
      hooks: {
        PreToolUse: [{ id: "no-rm", matcher: "run_command", command: "echo check" }],
      },
    }));

    const runtime = await createRuntime({
      workspaceRoot,
      configDirectory,
      databasePath: join(root, "sessions.db"),
      modelId: "test-model",
      baseURL: "http://127.0.0.1:1/v1",
      apiKeyEnv: "OPENAI_API_KEY",
      noAuth: true,
      permissionMode: "ask",
    });
    try {
      const result = await runtime.send("/hooks");
      expect(result.status).toBe("completed");
      expect(result.localText).toContain("Lifecycle hooks");
      expect(result.localText).toContain("PreToolUse (1):");
      expect(result.localText).toContain("no-rm");
    } finally {
      await runtime.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
