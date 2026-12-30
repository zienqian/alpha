import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CodingAction } from "@alpha/coding-agent";
import { parseGlobalConfig, readGlobalDefaults, updatePermissionsSettings } from "../src/global-config";
import { evaluatePermissionPolicy, permissionDecision } from "../src/runtime/permission-policy";
import {
  formatRulePatternForDisplay,
  isSimpleShellCommand,
  loadRuntimePermissionRules,
  parsePermissionRule,
  suggestCommandApprovalRule,
} from "../src/runtime/permission-rules";
import { fixture, textResponse, toolResponse, waitFor } from "./helpers";

function commandAction(command: string, cwd = "/project"): CodingAction {
  return {
    kind: "command",
    cwd,
    digest: "test",
    call: { name: "run_command", arguments: { command }, effect: "unknown", callId: "call-1", assistantId: "asst-1" },
    preview: { type: "command", command, cwd, shell: "sh" },
  };
}

function fileAction(
  name: "read_file" | "edit_file" | "create_file",
  path: string,
  cwd = "/project",
): CodingAction {
  const kind = name === "read_file" ? "read" : name === "edit_file" ? "edit" : "create";
  return {
    kind,
    cwd,
    digest: "test",
    call: { name, arguments: { path }, effect: "unknown", callId: "call-2", assistantId: "asst-1" },
    preview: { type: "path", path },
  };
}

test("parsePermissionRule normalizes aliases and rejects malformed rules", () => {
  expect(parsePermissionRule("Bash(bun test *)")).toEqual({
    raw: "Bash(bun test *)",
    canonical: "run_command(bun test *)",
    tool: "run_command",
    specifier: "bun test *",
  });
  expect(parsePermissionRule("edit(src/**)")?.canonical).toBe("edit_file(src/**)");
  expect(parsePermissionRule("write(.env*)")?.canonical).toBe("write(.env*)");
  expect(parsePermissionRule("run_command")?.canonical).toBe("run_command");
  expect(formatRulePatternForDisplay("run_command(bun test *)")).toBe("bun test *");

  for (const invalid of ["", "   ", "run_command()", "(bun test)", "run_command(bun test", "bad tool(x)", "run_command(a\nb)"]) {
    expect(parsePermissionRule(invalid)).toBeUndefined();
  }
});

test("evaluatePermissionPolicy enforces precedence: deny > plan > ask > allow > mode", () => {
  const rules = {
    user: {
      deny: ["run_command(rm -rf *)", "write(.env*)", "read_file(**/*.pem)"],
      ask: ["run_command(git push *)", "edit_file(package.json)"],
      allow: ["run_command(bun test *)", "run_command(git diff *)"],
    },
  };

  // Deny overrides full mode and catches chained shell commands.
  const rmDirect = evaluatePermissionPolicy("full", commandAction("rm -rf /tmp/x"), "default", rules);
  expect(rmDirect.decision).toBe("deny");
  expect(rmDirect.source).toBe("deny");
  expect(rmDirect.matchedRule).toBe("run_command(rm -rf *)");

  const rmChained = evaluatePermissionPolicy("full", commandAction("echo ok && rm -rf /tmp/x"), "default", rules);
  expect(rmChained.decision).toBe("deny");
  expect(rmChained.matchedRule).toBe("run_command(rm -rf *)");

  // Deny overrides even plan mode reads and writes to protected files at any depth.
  expect(permissionDecision("full", fileAction("edit_file", ".env.local"), "default", rules)).toBe("deny");
  expect(permissionDecision("full", fileAction("create_file", "apps/web/.env.production"), "default", rules)).toBe("deny");
  expect(permissionDecision("auto", fileAction("read_file", "certs/server.pem"), "plan", rules)).toBe("deny");
  expect(permissionDecision("full", fileAction("edit_file", "src/app.ts"), "default", rules)).toBe("allow");

  // Ask overrides full mode and allow rules.
  const askPush = evaluatePermissionPolicy("full", commandAction("git push origin main"), "default", rules);
  expect(askPush.decision).toBe("ask");
  expect(askPush.source).toBe("ask");
  expect(askPush.matchedRule).toBe("run_command(git push *)");
  expect(permissionDecision("full", fileAction("edit_file", "package.json"), "default", rules)).toBe("ask");

  // Allow prefix rules allow simple commands but reject shell chaining/expansion/redirection.
  const allowTest = evaluatePermissionPolicy("ask", commandAction("bun test packages/adk"), "default", rules);
  expect(allowTest.decision).toBe("allow");
  expect(allowTest.source).toBe("allow");
  expect(allowTest.matchedRule).toBe("run_command(bun test *)");

  // Compound command containing a denied segment is strictly denied, never allowed.
  expect(permissionDecision("ask", commandAction("bun test && rm -rf tmp"), "default", rules)).toBe("deny");

  for (const unsafe of [
    "bun test && echo done",
    "bun test; echo hi",
    "bun test | sh",
    "bun test > out.txt",
    "bun test $(whoami)",
    "bun test `whoami`",
    "bun test\necho hi",
  ]) {
    expect(isSimpleShellCommand(unsafe)).toBe(false);
    expect(permissionDecision("ask", commandAction(unsafe), "default", rules)).toBe("ask");
  }

  // Quoted literal pipes in single quotes stay simple, while double-quoted $() is rejected.
  expect(isSimpleShellCommand("rg 'foo|bar' src")).toBe(true);
  expect(isSimpleShellCommand('echo "$(whoami)"')).toBe(false);

  // Plan mode still blocks allow-listed non-routine commands.
  expect(permissionDecision("ask", commandAction("bun test packages/adk"), "plan", rules)).toBe("deny");
});

test("suggestCommandApprovalRule derives safe prefixes and refuses unsafe or compound commands", () => {
  expect(suggestCommandApprovalRule("bun test packages/adk")).toBe("run_command(bun test *)");
  expect(suggestCommandApprovalRule("bun --bun run nx run @alpha/adk:test")).toBe("run_command(bun --bun run nx *)");
  expect(suggestCommandApprovalRule("npm run lint")).toBe("run_command(npm run lint *)");
  expect(suggestCommandApprovalRule("git diff --stat")).toBe("run_command(git diff *)");
  expect(suggestCommandApprovalRule("vitest run test/a.test.ts")).toBe("run_command(vitest *)");
  expect(suggestCommandApprovalRule("echo hello world")).toBe("run_command(echo *)");

  for (const unsafe of [
    "bun test && echo done",
    "bun test | head -n 5",
    "bash -c 'echo hi'",
    "pwsh -Command ls",
    "rm -rf dist",
    "git push origin main",
    "git reset --hard HEAD~1",
    "npm publish",
    "curl https://example.com",
    "node -e 'console.log(1)'",
    "./scripts/deploy.sh",
  ]) {
    expect(suggestCommandApprovalRule(unsafe)).toBeUndefined();
  }
});

test("global config YAML parses and atomically updates permissions rules", async () => {
  const dir = await mkdtemp(join(tmpdir(), "alphacode-perm-cfg-"));
  try {
    const parsed = parseGlobalConfig(
      [
        "permissions:",
        "  allow:",
        "    - run_command(bun test *)",
        "  ask:",
        "    - run_command(git push *)",
        "  deny:",
        "    - write(.env*)",
      ].join("\n"),
      "config.yaml",
    );
    expect(parsed.permissions).toEqual({
      allow: ["run_command(bun test *)"],
      ask: ["run_command(git push *)"],
      deny: ["write(.env*)"],
    });

    expect(() => parseGlobalConfig("permissions:\n  deny:\n    - run_command()\n", "config.yaml")).toThrow();

    const saved = await updatePermissionsSettings(dir, {
      allow: ["run_command(bun test *)", "run_command(bun test *)"],
      deny: ["write(.env*)"],
    });
    expect(saved.allow).toEqual(["run_command(bun test *)"]);
    expect(saved.deny).toEqual(["write(.env*)"]);

    const reloaded = await readGlobalDefaults(dir);
    expect(reloaded.permissions).toEqual({
      allow: ["run_command(bun test *)"],
      ask: [],
      deny: ["write(.env*)"],
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("project .alphacode/permissions.json requires explicit trustedProjects opt-in", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "alphacode-perm-proj-"));
  try {
    await mkdir(join(workspace, ".alphacode"), { recursive: true });
    await writeFile(
      join(workspace, ".alphacode", "permissions.json"),
      JSON.stringify({
        allow: ["Bash(bun test *)"],
        deny: ["write(.env*)"],
      }),
    );

    const untrusted = await loadRuntimePermissionRules({}, workspace);
    expect(untrusted.projectExists).toBe(true);
    expect(untrusted.projectTrusted).toBe(false);
    expect(untrusted.project.allow).toEqual([]);
    expect(untrusted.diagnostics.some(diag => diag.code === "PERMISSION_UNTRUSTED_PROJECT")).toBe(true);

    const trusted = await loadRuntimePermissionRules(
      {
        skills: {
          sharedDirectories: true,
          claudeDirectories: false,
          trustedProjects: [workspace],
          disabledNames: [],
        },
      },
      workspace,
    );
    expect(trusted.projectTrusted).toBe(true);
    expect(trusted.project.allow).toEqual(["run_command(bun test *)"]);
    expect(trusted.project.deny).toEqual(["write(.env*)"]);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("session prefix approval, deny-rule tool telemetry, and /permissions commands work end-to-end", async () => {
  let command = "echo first-run";
  const app = await fixture((_body, index) => index % 2 === 1
    ? toolResponse("run_command", { command })
    : textResponse("done"));
  try {
    // First command prompts and suggests `run_command(echo *)`.
    const firstTurn = app.chat.send("run echo");
    await waitFor(() => Boolean(app.chat.state.approval));
    expect(app.chat.state.approval?.suggestedRule).toBe("run_command(echo *)");

    // Approve for this session -> auto-approves subsequent matching commands.
    app.chat.answerApproval(true, { scope: "session" });
    await firstTurn;
    expect(JSON.stringify(app.requests[1])).toContain("first-run");

    command = "echo second-run";
    await app.chat.send("run echo again");
    expect(app.chat.state.approval).toBeUndefined();
    expect(JSON.stringify(app.requests[3])).toContain("second-run");

    // Inspect /permissions status and test dry-run.
    await app.chat.send("/permissions");
    const statusMsg = app.chat.state.messages.at(-1)?.text ?? "";
    expect(statusMsg).toContain("run_command(echo *)");
    expect(statusMsg).toContain("Session rule hits: 1 allowed");

    await app.chat.send("/permissions deny run_command(echo secret*)");
    expect(app.chat.state.messages.at(-1)?.text).toContain('Added session deny rule "run_command(echo secret*)"');

    await app.chat.send("/permissions test run_command echo secret-token");
    const testMsg = app.chat.state.messages.at(-1)?.text ?? "";
    expect(testMsg).toContain("Decision: deny (source: deny/session)");
    expect(testMsg).toContain("Matched rule: run_command(echo secret*)");

    // Deny rule blocks even in full mode and surfaces PERMISSION_RULE_DENIED on the tool record.
    expect(await app.chat.setPermissionMode("full")).toBe(true);
    command = "echo secret-value";
    await app.chat.send("try denied echo");
    const deniedTool = app.chat.state.messages.findLast(message => message.role === "tool")?.tool;
    expect(deniedTool?.status).toBe("denied");
    expect(deniedTool?.errorCode).toBe("PERMISSION_RULE_DENIED");
    expect(deniedTool?.output).toContain("run_command(echo secret*)");

    await app.chat.send("/permissions remove run_command(echo secret*)");
    expect(app.chat.state.messages.at(-1)?.text).toContain('Removed rule "run_command(echo secret*)"');

    await app.chat.send("/permissions clear");
    expect(app.chat.state.messages.at(-1)?.text).toContain("Cleared 1 session permission rule(s)");
  } finally {
    await app.dispose();
  }
});

test("/permission and /permissions slash commands switch permission mode, preserve rule commands, and format markdown safely", async () => {
  const app = await fixture((_body, index) => index % 2 === 1
    ? toolResponse("run_command", { command: "echo mode-check" })
    : textResponse("done"));
  try {
    expect(app.chat.state.permissionMode).toBe("ask");

    // Status output escapes angle brackets and globs in backticks for markdown rendering.
    await app.chat.send("/permissions");
    const statusMsg = app.chat.state.messages.at(-1)?.text ?? "";
    expect(statusMsg).toContain("`/permission <ask|auto|full>`");
    expect(statusMsg).toContain("`/permissions allow|ask|deny <rule> [--global]`");
    expect(statusMsg).toContain("`write(.env*)`");
    expect(statusMsg).toContain("`run_command(rm -rf *)`");

    // Direct mode switches via /permission and /permissions update ChatState and persist.
    await app.chat.send("/permission full");
    expect(app.chat.state.permissionMode).toBe("full");
    expect(app.chat.state.error).toBeUndefined();
    expect(app.chat.state.messages.at(-1)?.text).toContain("Permission mode switched from `ask` to `full`.");

    // Running a command in full mode executes without prompting for approval.
    await app.chat.send("run echo in full mode");
    expect(app.chat.state.approval).toBeUndefined();
    expect(JSON.stringify(app.requests[1])).toContain("mode-check");

    await app.chat.send("/permissions auto");
    expect(app.chat.state.permissionMode).toBe("auto");
    expect(app.chat.state.messages.at(-1)?.text).toContain("Permission mode switched from `full` to `auto`.");

    await app.chat.send("/permissions mode ask");
    expect(app.chat.state.permissionMode).toBe("ask");
    expect(app.chat.state.messages.at(-1)?.text).toContain("Permission mode switched from `auto` to `ask`.");

    await app.chat.send("/permission mode full");
    expect(app.chat.state.permissionMode).toBe("full");
    expect(app.chat.state.messages.at(-1)?.text).toContain("Permission mode switched from `ask` to `full`.");

    // Same mode reports cleanly without error.
    await app.chat.send("/permission full");
    expect(app.chat.state.permissionMode).toBe("full");
    expect(app.chat.state.messages.at(-1)?.text).toContain("Permission mode is already `full`.");

    // Invalid mode reports usage without changing active permission mode.
    await app.chat.send("/permission bogus");
    expect(app.chat.state.permissionMode).toBe("full");
    expect(app.chat.state.messages.at(-1)?.text).toContain("Invalid permission mode. Usage: `/permission <ask|auto|full>`");

    await app.chat.send("/permissions mode bogus");
    expect(app.chat.state.permissionMode).toBe("full");
    expect(app.chat.state.messages.at(-1)?.text).toContain("Invalid permission mode. Usage: `/permissions <ask|auto|full>`");

    // `/permissions ask <rule>` continues to add an ask rule rather than switching mode.
    await app.chat.send("/permissions ask run_command(git push *)");
    expect(app.chat.state.permissionMode).toBe("full");
    expect(app.chat.state.messages.at(-1)?.text).toContain('Added session ask rule "run_command(git push *)"');
  } finally {
    await app.dispose();
  }
});
