import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { updateSkillsSettings } from "../src/global-config";
import { startServer } from "../src/server/server";
import type {
  HooksSettingsView,
  PermissionSimulationResult,
  PermissionsSettingsView,
} from "../src/server/governance";

test("Governance settings API: permissions CRUD, policy simulator, project trust, and hooks inspection", async () => {
  const dir = await mkdtemp(join(tmpdir(), "alphacode-governance-"));
  const dbPath = join(dir, "sessions.db");
  const serverDir = join(dir, "server");
  const configDir = join(dir, "config");
  const workspace = join(dir, "workspace");
  await mkdir(join(workspace, ".alphacode"), { recursive: true });
  await mkdir(configDir, { recursive: true });

  // Prepare project-level permissions & hooks (initially untrusted) and a user-level hook.
  await writeFile(
    join(workspace, ".alphacode", "permissions.json"),
    JSON.stringify({
      ask: ["run_command(git commit *)"],
    }),
  );
  await writeFile(
    join(configDir, "hooks.json"),
    JSON.stringify({
      hooks: {
        PreToolUse: [
          {
            matcher: "edit_file|create_file",
            hooks: [{ id: "guard-secrets", type: "command", command: "echo check", failClosed: true, timeout: 10 }],
          },
        ],
        Stop: [
          {
            hooks: [{ id: "notify-stop", type: "command", command: "echo done" }],
          },
        ],
      },
    }),
  );
  await writeFile(
    join(workspace, ".alphacode", "hooks.json"),
    JSON.stringify([
      { id: "proj-fmt", event: "PostToolUse", matcher: "edit_file", command: "echo format" },
    ]),
  );

  const server = await startServer({
    databasePath: dbPath,
    directory: serverDir,
    configDirectory: configDir,
  });

  const headers = {
    Authorization: `Bearer ${server.token}`,
    Origin: server.origin,
    "Content-Type": "application/json",
  };
  const api = (path: string, init?: RequestInit) =>
    fetch(`${server.origin}${path}`, {
      ...init,
      headers: { ...headers, ...(init?.headers ?? {}) },
    });

  try {
    // Register workspace project.
    const createProject = await api("/api/projects", {
      method: "POST",
      body: JSON.stringify({ workspaceRoot: workspace, name: "demo-repo" }),
    });
    expect(createProject.status).toBe(201);
    const { project } = await createProject.json() as { project: { projectId: string } };
    const projectId = project.projectId;

    // 1. GET /api/settings/permissions returns empty user rules and untrusted project status.
    const initialRes = await api(`/api/settings/permissions?projectId=${encodeURIComponent(projectId)}`);
    expect(initialRes.status).toBe(200);
    const initial = await initialRes.json() as PermissionsSettingsView;
    expect(initial.user).toEqual({ allow: [], ask: [], deny: [] });
    expect(initial.project?.exists).toBe(true);
    expect(initial.project?.trusted).toBe(false);
    expect(initial.project?.rules.ask).toEqual([]);
    expect(initial.diagnostics.some(d => d.code === "PERMISSION_UNTRUSTED_PROJECT")).toBe(true);

    // 2. POST /api/settings/permissions/rules normalizes aliases, persists, and deduplicates.
    const addDeny = await api("/api/settings/permissions/rules", {
      method: "POST",
      body: JSON.stringify({ bucket: "deny", rule: "Edit(.env*)", projectId }),
    });
    expect(addDeny.status).toBe(200);
    const denyBody = await addDeny.json() as PermissionsSettingsView & { canonical: string; changed: boolean };
    expect(denyBody.canonical).toBe("edit_file(.env*)");
    expect(denyBody.changed).toBe(true);
    expect(denyBody.user.deny).toEqual(["edit_file(.env*)"]);

    const addDup = await api("/api/settings/permissions/rules", {
      method: "POST",
      body: JSON.stringify({ bucket: "deny", rule: "edit_file(.env*)", projectId }),
    });
    expect(addDup.status).toBe(200);
    expect((await addDup.json() as { changed: boolean }).changed).toBe(false);

    const addAllow = await api("/api/settings/permissions/rules", {
      method: "POST",
      body: JSON.stringify({ bucket: "allow", rule: "Bash(bun test *)", projectId }),
    });
    expect(addAllow.status).toBe(200);
    const allowBody = await addAllow.json() as PermissionsSettingsView & { canonical: string };
    expect(allowBody.canonical).toBe("run_command(bun test *)");
    expect(allowBody.user.allow).toEqual(["run_command(bun test *)"]);

    // Verify persisted in config.yaml.
    const yaml = await readFile(join(configDir, "config.yaml"), "utf8");
    expect(yaml).toContain("edit_file(.env*)");
    expect(yaml).toContain("run_command(bun test *)");

    // Validation errors.
    const badRule = await api("/api/settings/permissions/rules", {
      method: "POST",
      body: JSON.stringify({ bucket: "deny", rule: "edit_file(" }),
    });
    expect(badRule.status).toBe(400);
    expect((await badRule.json() as { code: string }).code).toBe("INVALID_PERMISSION_RULE");

    const badBucket = await api("/api/settings/permissions/rules", {
      method: "POST",
      body: JSON.stringify({ bucket: "block", rule: "edit_file(.env*)" }),
    });
    expect(badBucket.status).toBe(400);
    expect((await badBucket.json() as { code: string }).code).toBe("INVALID_PERMISSION_BUCKET");

    // 3. POST /api/settings/permissions/simulate checks precedence.
    const simDeny = await api("/api/settings/permissions/simulate", {
      method: "POST",
      body: JSON.stringify({ tool: "edit_file", target: ".env.local", mode: "full", projectId }),
    });
    expect(simDeny.status).toBe(200);
    const denyResult = await simDeny.json() as PermissionSimulationResult;
    expect(denyResult.decision).toBe("deny");
    expect(denyResult.source).toBe("deny");
    expect(denyResult.ruleOrigin).toBe("user");
    expect(denyResult.matchedRule).toBe("edit_file(.env*)");

    const simAllow = await api("/api/settings/permissions/simulate", {
      method: "POST",
      body: JSON.stringify({ tool: "run_command", target: "bun test packages/adk", mode: "ask", projectId }),
    });
    expect(simAllow.status).toBe(200);
    const allowResult = await simAllow.json() as PermissionSimulationResult;
    expect(allowResult.decision).toBe("allow");
    expect(allowResult.source).toBe("allow");
    expect(allowResult.matchedRule).toBe("run_command(bun test *)");

    const simPlan = await api("/api/settings/permissions/simulate", {
      method: "POST",
      body: JSON.stringify({ tool: "run_command", target: "bun test", mode: "full", interactionMode: "plan", projectId }),
    });
    expect(simPlan.status).toBe(200);
    const planResult = await simPlan.json() as PermissionSimulationResult;
    expect(planResult.decision).toBe("deny");
    expect(planResult.source).toBe("plan");

    // 4. GET /api/settings/hooks reports user hooks + untrusted project hook diagnostic.
    const hooksUntrustedRes = await api(`/api/settings/hooks?projectId=${encodeURIComponent(projectId)}`);
    expect(hooksUntrustedRes.status).toBe(200);
    const hooksUntrusted = await hooksUntrustedRes.json() as HooksSettingsView;
    expect(hooksUntrusted.hooks.map(h => h.id)).toEqual(["guard-secrets", "notify-stop"]);
    expect(hooksUntrusted.hooks[0]?.failClosed).toBe(true);
    expect(hooksUntrusted.hooks[0]?.timeoutMs).toBe(10_000);
    expect(hooksUntrusted.diagnostics.some(d => d.code === "HOOK_UNTRUSTED_PROJECT")).toBe(true);

    // 5. Trust the project -> both project permissions and project hooks activate!
    await updateSkillsSettings(configDir, { trustedProjects: [workspace] });

    const trustedPermRes = await api(`/api/settings/permissions?projectId=${encodeURIComponent(projectId)}`);
    const trustedPerm = await trustedPermRes.json() as PermissionsSettingsView;
    expect(trustedPerm.project?.trusted).toBe(true);
    expect(trustedPerm.project?.rules.ask).toEqual(["run_command(git commit *)"]);

    const simProjectAsk = await api("/api/settings/permissions/simulate", {
      method: "POST",
      body: JSON.stringify({ tool: "run_command", target: "git commit -m test", mode: "full", projectId }),
    });
    const projectAskResult = await simProjectAsk.json() as PermissionSimulationResult;
    expect(projectAskResult.decision).toBe("ask");
    expect(projectAskResult.source).toBe("ask");
    expect(projectAskResult.ruleOrigin).toBe("project");

    const hooksTrustedRes = await api(`/api/settings/hooks?projectId=${encodeURIComponent(projectId)}`);
    const hooksTrusted = await hooksTrustedRes.json() as HooksSettingsView;
    expect(hooksTrusted.hooks.map(h => h.id)).toEqual(["guard-secrets", "notify-stop", "proj-fmt"]);
    expect(hooksTrusted.diagnostics).toEqual([]);

    // 6. DELETE /api/settings/permissions/rules removes via alias normalization.
    const deleteRes = await api("/api/settings/permissions/rules", {
      method: "DELETE",
      body: JSON.stringify({ bucket: "deny", rule: "Edit(.env*)", projectId }),
    });
    expect(deleteRes.status).toBe(200);
    const deleted = await deleteRes.json() as PermissionsSettingsView & { changed: boolean };
    expect(deleted.changed).toBe(true);
    expect(deleted.user.deny).toEqual([]);
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
});
