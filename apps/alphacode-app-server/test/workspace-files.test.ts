import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApplication } from "../src/application";
import type { AppConfig } from "../src/config";
import { startServer } from "../src/server/server";
import { serverPaths } from "../src/server/storage";
import {
  clearWorkspaceFileCache,
  parseGitPorcelainZ,
  rankWorkspaceFiles,
  scoreWorkspaceFileMatch,
  searchWorkspaceFiles,
  type WorkspaceFileSearchResult,
} from "../src/server/workspace-files";
import { textResponse } from "./helpers";

const dirs: string[] = [];

async function makeTempDir() {
  const dir = await mkdtemp(join(tmpdir(), "alphacode-ws-files-"));
  dirs.push(dir);
  return dir;
}

async function git(cwd: string, args: string[]) {
  const proc = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) throw new Error(`git ${args.join(" ")} failed (${code}): ${stderr || stdout}`);
  return stdout;
}

afterEach(async () => {
  clearWorkspaceFileCache();
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

describe("scoreWorkspaceFileMatch & rankWorkspaceFiles", () => {
  test("ranks exact basename > prefix > substring > fuzzy subsequence and returns accurate matchIndices", () => {
    const files = [
      "packages/adk/src/core/create-agent.ts",
      "apps/alphacode-web/src/features/sessions/session-pane.tsx",
      "apps/alphacode-web/src/features/sessions/slash-command-palette.tsx",
      "apps/alphacode-web/src/app.tsx",
      "README.md",
      "src/pane.ts",
    ];

    const exact = rankWorkspaceFiles(files, "app.tsx");
    expect(exact[0]?.path).toBe("apps/alphacode-web/src/app.tsx");
    expect(exact[0]?.matchIndices).toEqual([23, 24, 25, 26, 27, 28, 29]);

    const fuzzy = rankWorkspaceFiles(files, "scp");
    expect(fuzzy[0]?.path).toBe("apps/alphacode-web/src/features/sessions/slash-command-palette.tsx");
    const matchedChars = (fuzzy[0]?.matchIndices ?? []).map(idx => fuzzy[0]!.path[idx]?.toLowerCase()).join("");
    expect(matchedChars).toBe("scp");

    const pathQuery = rankWorkspaceFiles(files, "web/sess");
    expect(pathQuery.length).toBeGreaterThanOrEqual(2);
    expect(pathQuery[0]?.path).toContain("alphacode-web");
    expect(pathQuery[0]?.path).toContain("sessions");
  });

  test("boosts git-modified files on empty query and breaks ties in fuzzy search", () => {
    const files = [
      "README.md",
      "package.json",
      "apps/web/src/features/deep/target.ts",
      "apps/cli/src/target.ts",
    ];
    const gitStatuses = new Map([
      ["apps/web/src/features/deep/target.ts", { status: "modified" as const, staged: false }],
    ]);

    const emptyRank = rankWorkspaceFiles(files, "", { gitStatuses });
    expect(emptyRank[0]).toEqual({
      path: "apps/web/src/features/deep/target.ts",
      gitStatus: "modified",
      staged: false,
    });

    const queryRank = rankWorkspaceFiles(files, "target.ts", { gitStatuses });
    expect(queryRank[0]?.path).toBe("apps/web/src/features/deep/target.ts");
    expect(queryRank[0]?.gitStatus).toBe("modified");
  });

  test("returns null for non-matching queries", () => {
    expect(scoreWorkspaceFileMatch("src/app.tsx", "zzz")).toBeNull();
  });
});

describe("parseGitPorcelainZ", () => {
  test("parses modified, added, renamed, untracked, and deleted entries cleanly", () => {
    const raw = [
      " M src/modified.ts",
      "A  src/staged-new.ts",
      "R  src/renamed-new.ts",
      "src/renamed-old.ts",
      "?? src/untracked.ts",
      " D src/deleted.ts",
      "",
    ].join("\0");
    const parsed = parseGitPorcelainZ(raw);
    expect(parsed.statuses.get("src/modified.ts")).toEqual({ status: "modified", staged: false });
    expect(parsed.statuses.get("src/staged-new.ts")).toEqual({ status: "added", staged: true });
    expect(parsed.statuses.get("src/renamed-new.ts")).toEqual({ status: "renamed", staged: true });
    expect(parsed.statuses.get("src/untracked.ts")).toEqual({ status: "untracked", staged: false });
    expect(parsed.statuses.has("src/renamed-old.ts")).toBe(false);
    expect(parsed.deleted.has("src/deleted.ts")).toBe(true);
  });
});

describe("searchWorkspaceFiles", () => {
  test("lists plain non-git workspace files, ignores node_modules, and supports refresh", async () => {
    const dir = await makeTempDir();
    await mkdir(join(dir, "src"), { recursive: true });
    await mkdir(join(dir, "node_modules/pkg"), { recursive: true });
    await writeFile(join(dir, "README.md"), "# Test\n");
    await writeFile(join(dir, "src/index.ts"), "export const x = 1;\n");
    await writeFile(join(dir, "node_modules/pkg/ignored.js"), "module.exports = 1;\n");

    const first = await searchWorkspaceFiles(dir, { query: "" });
    expect(first.isGitRepo).toBe(false);
    expect(first.files.map(f => f.path)).toContain("README.md");
    expect(first.files.map(f => f.path)).toContain("src/index.ts");
    expect(first.files.some(f => f.path.includes("node_modules"))).toBe(false);

    // Add a new file and refresh cache
    await writeFile(join(dir, "src/helper.ts"), "export const y = 2;\n");
    const refreshed = await searchWorkspaceFiles(dir, { query: "helper", refresh: true });
    expect(refreshed.files[0]?.path).toBe("src/helper.ts");
  });

  test("surfaces git status metadata and prioritizes modified/untracked files", async () => {
    const dir = await makeTempDir();
    await git(dir, ["init", "-b", "main"]);
    await git(dir, ["config", "user.email", "test@alphacode.dev"]);
    await git(dir, ["config", "user.name", "AlphaCode Test"]);

    await mkdir(join(dir, "src/deep/nested"), { recursive: true });
    await writeFile(join(dir, "README.md"), "# Repo\n");
    await writeFile(join(dir, "src/deep/nested/feature.ts"), "export const v = 1;\n");
    await writeFile(join(dir, "src/obsolete.ts"), "export const old = true;\n");
    await git(dir, ["add", "."]);
    await git(dir, ["commit", "-m", "initial"]);

    // Modify deep file, add untracked file, delete obsolete file
    await writeFile(join(dir, "src/deep/nested/feature.ts"), "export const v = 2;\n");
    await writeFile(join(dir, "src/draft.ts"), "export const draft = true;\n");
    await rm(join(dir, "src/obsolete.ts"));

    const res = await searchWorkspaceFiles(dir, { query: "", refresh: true });
    expect(res.isGitRepo).toBe(true);
    expect(res.files[0]?.path).toBe("src/deep/nested/feature.ts");
    expect(res.files[0]?.gitStatus).toBe("modified");
    expect(res.files.some(f => f.path === "src/draft.ts" && f.gitStatus === "untracked")).toBe(true);
    expect(res.files.some(f => f.path === "src/obsolete.ts")).toBe(false);
  });
});

describe("HTTP /files/search routes", () => {
  test("serves project and session workspace file search endpoints", async () => {
    const dir = await makeTempDir();
    const workspace = join(dir, "workspace");
    await mkdir(join(workspace, "src/features"), { recursive: true });
    await writeFile(join(workspace, "README.md"), "# Demo\n");
    await writeFile(join(workspace, "src/features/mention.ts"), "export const ok = true;\n");

    const paths = await serverPaths(join(dir, "sessions.db"));
    const server = await startServer({
      port: 0,
      directory: paths.directory,
      databasePath: paths.database,
      configDirectory: join(dir, "config"),
      createChat: async (config: AppConfig) => createApplication(config, {
        provider: {
          fetch: async () => textResponse("Done"),
        },
      }),
    });

    try {
      const auth = { Authorization: `Bearer ${server.token}` };
      const connected = await fetch(`${server.origin}/api/connect`, {
        method: "POST",
        headers: { ...auth, "Content-Type": "application/json" },
        body: JSON.stringify({
          config: {
            workspaceRoot: workspace,
            databasePath: paths.database,
            configDirectory: join(dir, "config"),
            modelId: "gpt-4o",
            baseURL: "https://offline.invalid/v1",
            apiKeyEnv: "UNUSED",
            noAuth: true,
          },
        }),
      });
      expect(connected.status).toBe(200);
      const view = await connected.json() as { session: { id: string; projectId: string } };

      const projectRes = await fetch(
        `${server.origin}/api/projects/${encodeURIComponent(view.session.projectId)}/files/search?q=ment&limit=10`,
        { headers: auth },
      );
      expect(projectRes.status).toBe(200);
      const projectData = await projectRes.json() as WorkspaceFileSearchResult;
      expect(projectData.files[0]?.path).toBe("src/features/mention.ts");
      expect(projectData.files[0]?.matchIndices?.length).toBe(4);

      const sessionRes = await fetch(
        `${server.origin}/api/sessions/${encodeURIComponent(view.session.id)}/files/search?q=readme`,
        { headers: auth },
      );
      expect(sessionRes.status).toBe(200);
      const sessionData = await sessionRes.json() as WorkspaceFileSearchResult;
      expect(sessionData.files[0]?.path).toBe("README.md");

      const badMethod = await fetch(
        `${server.origin}/api/sessions/${encodeURIComponent(view.session.id)}/files/search`,
        { method: "POST", headers: auth },
      );
      expect(badMethod.status).toBe(405);

      const missingSession = await fetch(
        `${server.origin}/api/sessions/nonexistent-id/files/search`,
        { headers: auth },
      );
      expect(missingSession.status).toBe(404);
    } finally {
      await server.close();
    }
  });
});
