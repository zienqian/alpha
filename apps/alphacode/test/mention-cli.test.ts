import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  extractMentionQuery,
  formatMentionToken,
  listWorkspaceGitStatuses,
  rankWorkspaceFiles,
  type WorkspaceGitFileStatus,
} from "../src/ui/workspace-files";

const dirs: string[] = [];

async function makeTempDir() {
  const dir = await mkdtemp(join(tmpdir(), "alphacode-cli-mention-"));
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

describe("CLI workspace @file mention enhancements", () => {
  test("extracts mentions after CJK punctuation and quotes paths containing whitespace", () => {
    expect(extractMentionQuery("查看（@src/app")).toEqual({ start: 3, end: 11, query: "src/app" });
    expect(extractMentionQuery("user@example.com")).toBeUndefined();
    expect(formatMentionToken("src/app.ts")).toBe("@src/app.ts");
    expect(formatMentionToken("docs/design notes.md")).toBe('@"docs/design notes.md"');
  });

  test("prioritizes git-modified files on empty query and boosts them during fuzzy matching", () => {
    const files = ["README.md", "src/a/target.ts", "src/deep/nested/target.ts"];
    const gitStatuses = new Map<string, WorkspaceGitFileStatus>([
      ["src/deep/nested/target.ts", "modified"],
    ]);

    expect(rankWorkspaceFiles(files, "", 10, gitStatuses)[0]).toBe("src/deep/nested/target.ts");
    expect(rankWorkspaceFiles(files, "target", 10, gitStatuses)[0]).toBe("src/deep/nested/target.ts");
  });

  test("reads git status metadata cleanly for modified and untracked files", async () => {
    const dir = await makeTempDir();
    await git(dir, ["init", "-b", "main"]);
    await git(dir, ["config", "user.email", "test@alphacode.dev"]);
    await git(dir, ["config", "user.name", "AlphaCode Test"]);

    await mkdir(join(dir, "src"), { recursive: true });
    await writeFile(join(dir, "src/index.ts"), "export const a = 1;\n");
    await git(dir, ["add", "."]);
    await git(dir, ["commit", "-m", "init"]);

    await writeFile(join(dir, "src/index.ts"), "export const a = 2;\n");
    await writeFile(join(dir, "src/new.ts"), "export const b = 3;\n");

    const statuses = await listWorkspaceGitStatuses(dir);
    expect(statuses.get("src/index.ts")).toBe("modified");
    expect(statuses.get("src/new.ts")).toBe("untracked");
  });
});
