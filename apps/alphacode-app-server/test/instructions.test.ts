import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Fetch } from "@alpha/provider";
import type { AppConfig } from "../src/config";
import { createRuntime } from "../src/runtime/create-runtime";
import { startServer } from "../src/server/server";
import type { InstructionsSettingsView } from "../src/server/governance";
import { textResponse, toolResponse } from "./helpers";

test("/instructions reports global, root, @imports, rules, and dynamically activated nested instructions", async () => {
  const dir = await mkdtemp(join(tmpdir(), "alphacode-instructions-rt-"));
  const workspace = join(dir, "workspace");
  const configDir = join(dir, "config");
  await mkdir(join(workspace, "docs"), { recursive: true });
  await mkdir(join(workspace, ".alphacode", "rules"), { recursive: true });
  await mkdir(join(workspace, "apps", "web"), { recursive: true });
  await mkdir(configDir, { recursive: true });

  await writeFile(join(configDir, "AGENTS.md"), "Global default rule: write concise answers.\n");
  await writeFile(join(workspace, "AGENTS.md"), "Root project rule.\n@docs/guide.md\n");
  await writeFile(join(workspace, "docs", "guide.md"), "Imported guide instructions.\n");
  await writeFile(
    join(workspace, ".alphacode", "rules", "web.md"),
    "---\ndescription: Web rules\npaths:\n  - apps/web/**\n---\nUse semantic buttons.\n",
  );
  await writeFile(join(workspace, "apps", "web", "AGENTS.md"), "Nested web directory rule.\n");
  await writeFile(join(workspace, "apps", "web", "app.tsx"), "export const App = () => null;\n");

  let callCount = 0;
  const fetch: Fetch = async (_url, init) => {
    init?.signal?.throwIfAborted();
    const body = JSON.parse(String(init?.body)) as { stream?: boolean };
    if (!body.stream) {
      return Response.json({ choices: [{ message: { content: "Instructions test" }, finish_reason: "stop" }] });
    }
    callCount++;
    if (callCount === 1) return toolResponse("read_file", { path: "apps/web/app.tsx" });
    return textResponse("Checked app.tsx.");
  };

  const config: AppConfig = {
    configDirectory: configDir,
    skills: { sharedDirectories: false, claudeDirectories: false, trustedProjects: [], disabledNames: [] },
    workspaceRoot: workspace,
    databasePath: join(dir, "sessions.db"),
    modelId: "test-model",
    baseURL: "https://offline.invalid/v1",
    apiKeyEnv: "UNUSED_KEY",
    noAuth: true,
    globalInstructions: "Global default rule: write concise answers.\n",
    globalInstructionsPath: join(configDir, "AGENTS.md"),
  };
  const runtime = await createRuntime(config, { provider: { fetch } });

  try {
    // 1. Before any model turn, /instructions still works via read-only inspection.
    const before = await runtime.send("/instructions");
    expect(before.status).toBe("completed");
    expect(before.localText).toContain("Project instructions & rules");
    expect(before.localText).toContain("AGENTS.md [root");
    expect(before.localText).toContain("docs/guide.md");
    expect(before.localText).toContain(".alphacode/rules/web.md [on-demand");

    // 2. Run a turn that reads apps/web/app.tsx -> activates both path-scoped rule & nested AGENTS.md.
    const turn = await runtime.send("Check apps/web/app.tsx");
    expect(turn.status).toBe("completed");

    // 3. /instructions now reflects dynamically activated path-scoped rule & nested directory instructions.
    const after = await runtime.send("/instructions");
    expect(after.status).toBe("completed");
    expect(after.localText).toContain(".alphacode/rules/web.md [active via apps/web/app.tsx");
    expect(after.localText).toContain("apps/web/AGENTS.md");
  } finally {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("GET /api/settings/instructions returns global status, project layers, rules, and diagnostics", async () => {
  const dir = await mkdtemp(join(tmpdir(), "alphacode-instructions-api-"));
  const dbPath = join(dir, "sessions.db");
  const serverDir = join(dir, "server");
  const configDir = join(dir, "config");
  const workspace = join(dir, "workspace");
  await mkdir(join(workspace, ".alphacode", "rules"), { recursive: true });
  await mkdir(join(workspace, "docs"), { recursive: true });
  await mkdir(configDir, { recursive: true });

  await writeFile(join(configDir, "AGENTS.md"), "Global instructions.\n");
  await writeFile(join(workspace, "AGENTS.md"), "Project root.\n@docs/a.md\n@docs/missing.md\n");
  await writeFile(join(workspace, "AGENTS.local.md"), "Local override.\n");
  await writeFile(join(workspace, "docs", "a.md"), "Imported doc.\n");
  await writeFile(
    join(workspace, ".alphacode", "rules", "api.md"),
    "---\ndescription: Server API rule\npaths:\n  - src/server/**\n---\nValidate inputs.\n",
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
    fetch(`${server.origin}${path}`, { ...init, headers: { ...headers, ...(init?.headers ?? {}) } });

  try {
    const createRes = await api("/api/projects", {
      method: "POST",
      body: JSON.stringify({ workspaceRoot: workspace, name: "demo-inst" }),
    });
    expect(createRes.status).toBe(201);
    const { project } = await createRes.json() as { project: { projectId: string } };

    const res = await api(`/api/settings/instructions?projectId=${encodeURIComponent(project.projectId)}`);
    expect(res.status).toBe(200);
    const view = await res.json() as InstructionsSettingsView;
    expect(view.global.exists).toBe(true);
    expect(view.global.bytes).toBeGreaterThan(0);
    expect(view.project?.name).toBe("demo-inst");
    expect(view.project?.sources.map(s => `${s.kind}:${s.path}`)).toEqual([
      "root:AGENTS.md",
      "import:docs/a.md",
      "local:AGENTS.local.md",
      "rule:.alphacode/rules/api.md",
    ]);
    const apiRule = view.project?.sources.find(s => s.path === ".alphacode/rules/api.md");
    expect(apiRule?.paths).toEqual(["src/server/**"]);
    expect(apiRule?.description).toBe("Server API rule");
    expect(apiRule?.active).toBe(false);
    expect(view.project?.diagnostics.some(d => d.code === "IMPORT_NOT_FOUND")).toBe(true);
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
});
