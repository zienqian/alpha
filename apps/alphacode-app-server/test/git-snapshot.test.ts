import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readWorkspaceGitSnapshot } from "../src/server/git";

const dirs: string[] = [];

async function makeTempDir() {
  const dir = await mkdtemp(join(tmpdir(), "alphacode-git-test-"));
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
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

describe("readWorkspaceGitSnapshot", () => {
  test("returns isGitRepo=false for a plain non-git directory", async () => {
    const dir = await makeTempDir();
    const snap = await readWorkspaceGitSnapshot(dir);
    expect(snap.isGitRepo).toBe(false);
    expect(snap.clean).toBe(true);
    expect(snap.files).toEqual([]);
  });

  test("reports branch, staged, modified, and untracked files with accurate stats and unified diff", async () => {
    const dir = await makeTempDir();
    await git(dir, ["init", "-b", "main"]);
    await git(dir, ["config", "user.email", "test@alphacode.dev"]);
    await git(dir, ["config", "user.name", "AlphaCode Test"]);

    await writeFile(join(dir, "app.ts"), "const a = 1;\nconst b = 2;\n");
    await git(dir, ["add", "app.ts"]);
    await git(dir, ["commit", "-m", "initial"]);

    const cleanSnap = await readWorkspaceGitSnapshot(dir);
    expect(cleanSnap.isGitRepo).toBe(true);
    expect(cleanSnap.branch).toBe("main");
    expect(cleanSnap.clean).toBe(true);
    expect(cleanSnap.files).toEqual([]);

    // Modify tracked file and add an untracked file
    await writeFile(join(dir, "app.ts"), "const a = 1;\nconst b = 42;\nconst c = 3;\n");
    await writeFile(join(dir, "notes.md"), "# Hello\nWorld\n");

    const dirtySnap = await readWorkspaceGitSnapshot(dir);
    expect(dirtySnap.isGitRepo).toBe(true);
    expect(dirtySnap.branch).toBe("main");
    expect(dirtySnap.clean).toBe(false);
    expect(dirtySnap.files.length).toBe(2);

    const appFile = dirtySnap.files.find(file => file.path === "app.ts");
    expect(appFile).toBeTruthy();
    expect(appFile?.status).toBe("modified");
    expect(appFile?.additions).toBe(2);
    expect(appFile?.deletions).toBe(1);
    expect(appFile?.diff).toContain("-const b = 2;");
    expect(appFile?.diff).toContain("+const b = 42;");

    const notesFile = dirtySnap.files.find(file => file.path === "notes.md");
    expect(notesFile).toBeTruthy();
    expect(notesFile?.status).toBe("untracked");
    expect(notesFile?.additions).toBe(2);
    expect(notesFile?.deletions).toBe(0);
    expect(notesFile?.diff).toContain("+# Hello");
    expect(dirtySnap.totalAdditions).toBe(4);
    expect(dirtySnap.totalDeletions).toBe(1);
  });
});
