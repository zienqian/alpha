import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createSessionWorktree,
  inspectSessionWorktree,
  mergeSessionWorktree,
  removeSessionWorktree,
  recoverSessionWorktree,
  sanitizeWorktreeSlug,
  WorktreeError,
} from "../src/runtime/session-worktree";
import { startServer } from "../src/server/server";
import { sessionNamespace } from "../src/runtime/create-runtime";

const dirs: string[] = [];

async function makeTempDir(prefix = "alphacode-wt-test-") {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

async function git(cwd: string, args: string[]) {
  const proc = Bun.spawn(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) throw new Error(`git ${args.join(" ")} failed (${code}): ${stderr || stdout}`);
  return stdout.trim();
}

async function createGitRepo(initialFile = "index.ts", initialContent = "export const value = 1;\n") {
  const repo = await makeTempDir("alphacode-wt-repo-");
  await git(repo, ["init", "-b", "main"]);
  await git(repo, ["config", "user.email", "test@alphacode.local"]);
  await git(repo, ["config", "user.name", "AlphaCode Test"]);
  await writeFile(join(repo, initialFile), initialContent, "utf8");
  await git(repo, ["add", initialFile]);
  await git(repo, ["commit", "-m", "initial commit"]);
  return repo;
}

afterEach(async () => {
  await Promise.all(
    dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined)),
  );
});

describe("session-worktree lifecycle", () => {
  test("recovery requires registered path, repository, branch, and original ancestry without changing Git", async () => {
    const repo = await createGitRepo();
    const other = await createGitRepo();
    const base = await makeTempDir("alphacode 恢复 with spaces-");
    const worktree = await createSessionWorktree({ workspaceRoot: repo, worktreeBaseDir: base,
      projectId: "recover", sessionId: "recover", name: "recover" });
    expect(await recoverSessionWorktree(worktree, repo)).toEqual(worktree);
    expect(await recoverSessionWorktree(worktree, other)).toBeUndefined();
    expect(await recoverSessionWorktree({ ...worktree, path: other }, repo)).toBeUndefined();
    await git(repo, ["worktree", "lock", "--reason", "user maintenance", worktree.path]);
    expect(await recoverSessionWorktree(worktree, repo)).toBeUndefined();
    await git(repo, ["worktree", "unlock", worktree.path]);
    await git(worktree.path, ["checkout", "--detach"]);
    expect(await recoverSessionWorktree(worktree, repo)).toBeUndefined();
    await git(worktree.path, ["switch", worktree.branch]);
    expect(await recoverSessionWorktree(worktree, repo)).toEqual(worktree);
    // A recreated branch with the same name must retain the original base ancestry.
    await git(worktree.path, ["checkout", "--orphan", "unrelated"]);
    await git(worktree.path, ["commit", "-m", "unrelated root"]);
    await git(worktree.path, ["branch", "-D", worktree.branch]);
    await git(worktree.path, ["branch", "-m", worktree.branch]);
    const before = await git(repo, ["worktree", "list", "--porcelain"]);
    expect(await recoverSessionWorktree(worktree, repo)).toBeUndefined();
    expect(await git(repo, ["worktree", "list", "--porcelain"])).toBe(before);
    await removeSessionWorktree(worktree);
    expect(await recoverSessionWorktree(worktree, repo)).toBeUndefined();
  });

  test("preparation must finish before Git starts and cannot silently continue after a write error", async () => {
    const repo = await createGitRepo();
    const base = await makeTempDir();
    let prepared = false;
    await expect(createSessionWorktree({ workspaceRoot: repo, worktreeBaseDir: base,
      projectId: "prepare", sessionId: "prepare", name: "prepare",
      onPrepared: async worktree => {
        prepared = true;
        expect(existsSync(worktree.path)).toBe(false);
        expect(await git(repo, ["branch", "--list", worktree.branch])).toBe("");
        throw new Error("durable write failed");
      },
    })).rejects.toThrow("durable write failed");
    expect(prepared).toBe(true);
    expect(await git(repo, ["branch", "--list", "alphacode/*"])).toBe("");
    expect((await git(repo, ["worktree", "list", "--porcelain"])).match(/^worktree /gm)).toHaveLength(1);
  });

  test("sanitizeWorktreeSlug normalizes valid names and rejects unsafe slugs", () => {
    const auto = sanitizeWorktreeSlug();
    expect(auto.explicit).toBe(false);
    expect(auto.slug.startsWith("wt-")).toBe(true);

    const custom = sanitizeWorktreeSlug("alphacode/Fix Auth Flow");
    expect(custom.explicit).toBe(true);
    expect(custom.slug).toBe("fix-auth-flow");

    for (const bad of ["../escape", "feat/sub", "bad..name", "foo.lock", "-leading"]) {
      expect(() => sanitizeWorktreeSlug(bad)).toThrow(WorktreeError);
    }
  });

  test("rejects non-git directories and empty git repos without commits", async () => {
    const plain = await makeTempDir();
    const base = await makeTempDir("alphacode-wt-base-");
    await expect(createSessionWorktree({
      workspaceRoot: plain,
      worktreeBaseDir: base,
      projectId: "proj1",
      sessionId: "sess1",
    })).rejects.toMatchObject({ code: "NOT_A_GIT_REPO", status: 400 });

    const emptyGit = await makeTempDir();
    await git(emptyGit, ["init", "-b", "main"]);
    await expect(createSessionWorktree({
      workspaceRoot: emptyGit,
      worktreeBaseDir: base,
      projectId: "proj1",
      sessionId: "sess2",
    })).rejects.toMatchObject({ code: "WORKTREE_NO_COMMITS", status: 400 });
  });

  test("creates, inspects, protects dirty main checkout, merges, and cleans up worktrees", async () => {
    const repo = await createGitRepo();
    const base = await makeTempDir("alphacode-wt-base-");

    const wt = await createSessionWorktree({
      workspaceRoot: repo,
      worktreeBaseDir: base,
      projectId: "proj-alpha",
      sessionId: "sess-1234",
      name: "feature-login",
    });

    expect(wt.branch).toBe("alphacode/feature-login");
    expect(wt.baseBranch).toBe("main");
    expect(existsSync(wt.path)).toBe(true);

    // Explicit duplicate branch name is rejected
    await expect(createSessionWorktree({
      workspaceRoot: repo,
      worktreeBaseDir: base,
      projectId: "proj-alpha",
      sessionId: "sess-5678",
      name: "feature-login",
    })).rejects.toMatchObject({ code: "WORKTREE_BRANCH_EXISTS", status: 409 });

    // Edit inside isolated worktree; main repo remains clean
    await writeFile(join(wt.path, "auth.ts"), "export const login = () => true;\n", "utf8");
    const status = await inspectSessionWorktree(wt);
    expect(status.exists).toBe(true);
    expect(status.dirtyFiles).toBe(1);
    expect(status.aheadCount).toBe(0);
    expect(status.merged).toBe(false);
    expect(existsSync(join(repo, "auth.ts"))).toBe(false);

    // Dirty primary checkout blocks merge cleanly
    await writeFile(join(repo, "index.ts"), "export const value = 999;\n", "utf8");
    await expect(mergeSessionWorktree(wt)).rejects.toMatchObject({ code: "WORKTREE_TARGET_DIRTY", status: 409 });
    await git(repo, ["checkout", "--", "index.ts"]);

    // Merge auto-commits worktree edits, merges into main, and cleans up
    const merged = await mergeSessionWorktree(wt, { cleanup: true });
    expect(merged.merged).toBe(true);
    expect(merged.autoCommitted).toBe(true);
    expect(merged.alreadyUpToDate).toBe(false);
    expect(merged.cleanedUp).toBe(true);
    expect(merged.targetBranch).toBe("main");
    expect(existsSync(wt.path)).toBe(false);
    expect(await readFile(join(repo, "auth.ts"), "utf8")).toContain("login");
  });

  test("aborts cleanly on merge conflict without leaving main checkout broken", async () => {
    const repo = await createGitRepo("shared.ts", "line1\n");
    const base = await makeTempDir("alphacode-wt-base-");
    const wt = await createSessionWorktree({
      workspaceRoot: repo,
      worktreeBaseDir: base,
      projectId: "proj-conflict",
      sessionId: "sess-conflict",
      name: "conflict-branch",
    });

    await writeFile(join(repo, "shared.ts"), "main-edit\n", "utf8");
    await git(repo, ["add", "shared.ts"]);
    await git(repo, ["commit", "-m", "main edit"]);

    await writeFile(join(wt.path, "shared.ts"), "worktree-edit\n", "utf8");

    await expect(mergeSessionWorktree(wt)).rejects.toMatchObject({ code: "WORKTREE_MERGE_CONFLICT", status: 409 });
    expect((await readFile(join(repo, "shared.ts"), "utf8")).replace(/\r\n/g, "\n")).toBe("main-edit\n");
    expect(await git(repo, ["status", "--porcelain"])).toBe("");

    await removeSessionWorktree(wt, { deleteBranch: true });
    expect(existsSync(wt.path)).toBe(false);
  });
});

describe("server worktree session routes", () => {
  test("creates isolated worktree sessions, serves worktree git diff, merges/cleans up, and removes worktrees on delete", async () => {
    const repo = await createGitRepo();
    const stateDir = await makeTempDir("alphacode-wt-srv-");
    const dbPath = join(stateDir, "sessions.db");
    const serverDir = join(stateDir, ".server");

    const server = await startServer({
      databasePath: dbPath,
      directory: serverDir,
      configDirectory: stateDir,
      idleMs: 60_000,
    });

    const headers = {
      Authorization: `Bearer ${server.token}`,
      "Content-Type": "application/json",
    };

    try {
      // Connect workspace first to register project
      const connectRes = await fetch(`${server.origin}/api/connect`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          config: {
            workspaceRoot: repo,
            databasePath: dbPath,
            modelId: "test-model",
            baseURL: "http://127.0.0.1:9999/v1",
            apiKeyEnv: "OPENAI_API_KEY",
            noAuth: true,
            traceEnabled: false,
          },
        }),
      });
      expect(connectRes.status).toBe(200);
      const baseView = await connectRes.json() as { session: { id: string; projectId: string; workspaceRoot: string } };
      const projectId = baseView.session.projectId;
      expect(projectId).toBe(sessionNamespace(await realpath(repo)));

      // 1. Create a named worktree session via POST /api/sessions
      const createRes = await fetch(`${server.origin}/api/sessions`, {
        method: "POST",
        headers,
        body: JSON.stringify({ projectId, worktree: { name: "isolated-ui" } }),
      });
      expect(createRes.status).toBe(201);
      const wtView = await createRes.json() as {
        session: {
          id: string;
          projectId: string;
          workspaceRoot: string;
          worktree?: { path: string; branch: string; baseBranch?: string; repoRoot: string; mergedAt?: string; cleanedUpAt?: string };
        };
      };
      expect(wtView.session.projectId).toBe(projectId);
      expect(wtView.session.worktree?.branch).toBe("alphacode/isolated-ui");
      expect(wtView.session.worktree?.path).toBeTruthy();
      expect(wtView.session.workspaceRoot).toBe(wtView.session.worktree?.path ?? "");
      expect(wtView.session.workspaceRoot).not.toBe(await realpath(repo));

      // Edit file inside worktree and verify session git diff sees it while project git stays clean
      await writeFile(join(wtView.session.workspaceRoot, "feature.ts"), "export const ok = true;\n", "utf8");
      const wtGitRes = await fetch(`${server.origin}/api/sessions/${wtView.session.id}/git`, { headers });
      expect(wtGitRes.status).toBe(200);
      const wtGit = await wtGitRes.json() as { clean: boolean; branch?: string; files: { path: string }[] };
      expect(wtGit.clean).toBe(false);
      expect(wtGit.branch).toBe("alphacode/isolated-ui");
      expect(wtGit.files.some(f => f.path === "feature.ts")).toBe(true);

      const projGitRes = await fetch(`${server.origin}/api/projects/${projectId}/git`, { headers });
      const projGit = await projGitRes.json() as { clean: boolean };
      expect(projGit.clean).toBe(true);

      // Inspect worktree status
      const statusRes = await fetch(`${server.origin}/api/sessions/${wtView.session.id}/worktree`, { headers });
      expect(statusRes.status).toBe(200);
      const statusData = await statusRes.json() as { status: { dirtyFiles: number; exists: boolean; branch: string } };
      expect(statusData.status.exists).toBe(true);
      expect(statusData.status.dirtyFiles).toBe(1);

      // Merge and cleanup
      const mergeRes = await fetch(`${server.origin}/api/sessions/${wtView.session.id}/worktree/merge`, {
        method: "POST",
        headers,
        body: JSON.stringify({ cleanup: true }),
      });
      expect(mergeRes.status).toBe(200);
      const mergedData = await mergeRes.json() as {
        result: { merged: boolean; cleanedUp: boolean; autoCommitted: boolean };
        worktree: { mergedAt?: string; cleanedUpAt?: string; path: string };
        view: { session: { id: string; workspaceRoot: string } };
      };
      expect(mergedData.result.merged).toBe(true);
      expect(mergedData.result.cleanedUp).toBe(true);
      expect(mergedData.worktree.mergedAt).toBeTruthy();
      expect(mergedData.worktree.cleanedUpAt).toBeTruthy();
      expect(mergedData.view.session.id).toBe(wtView.session.id);
      expect(mergedData.view.session.workspaceRoot).toBe(await realpath(repo));
      expect(existsSync(mergedData.worktree.path)).toBe(false);
      expect(await readFile(join(repo, "feature.ts"), "utf8")).toContain("ok = true");

      // 2. Create a worktree session via POST /api/connect and delete it -> removes worktree on disk
      const cliConnect = await fetch(`${server.origin}/api/connect`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          config: {
            workspaceRoot: repo,
            databasePath: dbPath,
            modelId: "test-model",
            baseURL: "http://127.0.0.1:9999/v1",
            apiKeyEnv: "OPENAI_API_KEY",
            noAuth: true,
            traceEnabled: false,
          },
          worktree: { name: "cli-temp" },
        }),
      });
      expect(cliConnect.status).toBe(200);
      const cliView = await cliConnect.json() as { session: { id: string; worktree?: { path: string; branch: string } } };
      expect(cliView.session.worktree?.branch).toBe("alphacode/cli-temp");
      const cliWtPath = cliView.session.worktree?.path ?? "";
      expect(cliWtPath.length).toBeGreaterThan(0);
      expect(existsSync(cliWtPath)).toBe(true);

      const delRes = await fetch(`${server.origin}/api/sessions/${cliView.session.id}`, {
        method: "DELETE",
        headers,
      });
      expect(delRes.status).toBe(200);
      expect(existsSync(cliWtPath)).toBe(false);
    } finally {
      await server.close();
    }
  });
});
