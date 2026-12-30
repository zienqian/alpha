import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listDirectories } from "../src/server/filesystem";
import { startServer } from "../src/server/server";

async function createTempTree() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "alphacode-fs-test-")));
  const home = join(root, "home");
  await mkdir(join(home, "Desktop"), { recursive: true });
  await mkdir(join(home, "work", "zeta"), { recursive: true });
  await mkdir(join(home, "work", "alpha", ".git"), { recursive: true });
  await mkdir(join(home, "work", "beta"), { recursive: true });
  await writeFile(join(home, "work", "beta", ".git"), "gitdir: /tmp/worktree\n");
  await mkdir(join(home, "work", ".hidden-dir"), { recursive: true });
  await writeFile(join(home, "work", "readme.txt"), "not a directory\n");
  return { root, home };
}

test("listDirectories lists sorted subdirectories, marks git repos, and respects showHidden", async () => {
  const { root, home } = await createTempTree();
  try {
    const work = join(home, "work");
    const visible = await listDirectories({
      path: work,
      homedir: () => home,
      listDrives: async () => ["C:\\"],
    });
    expect(visible.path).toBe(work);
    expect(visible.parent).toBe(home);
    expect(visible.home).toBe(home);
    expect(visible.truncated).toBe(false);
    expect(visible.entries).toEqual([
      { name: "alpha", path: join(work, "alpha"), isGitRepo: true },
      { name: "beta", path: join(work, "beta"), isGitRepo: true },
      { name: "zeta", path: join(work, "zeta") },
    ]);
    expect(visible.roots.some(item => item.kind === "home" && item.path === home)).toBe(true);
    expect(visible.roots.some(item => item.kind === "desktop" && item.path === join(home, "Desktop"))).toBe(true);

    const withHidden = await listDirectories({
      path: work,
      showHidden: true,
      homedir: () => home,
      listDrives: async () => ["C:\\"],
    });
    expect(withHidden.entries.map(entry => entry.name)).toEqual([".hidden-dir", "alpha", "beta", "zeta"]);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
  }
});

test("listDirectories defaults to home, expands tilde paths, and rejects invalid targets", async () => {
  const { root, home } = await createTempTree();
  try {
    const defaultListing = await listDirectories({
      homedir: () => home,
      listDrives: async () => ["C:\\"],
    });
    expect(defaultListing.path).toBe(home);
    expect(defaultListing.entries.map(entry => entry.name)).toEqual(["Desktop", "work"]);

    const tildeListing = await listDirectories({
      path: "~/work",
      homedir: () => home,
      listDrives: async () => ["C:\\"],
    });
    expect(tildeListing.path).toBe(join(home, "work"));

    await expect(listDirectories({ path: "relative/path", homedir: () => home })).rejects.toMatchObject({
      status: 400,
      code: "INVALID_DIRECTORY",
    });
    await expect(listDirectories({ path: `${home}\0bad`, homedir: () => home })).rejects.toMatchObject({
      status: 400,
      code: "INVALID_DIRECTORY",
    });
    await expect(listDirectories({ path: join(home, "does-not-exist"), homedir: () => home })).rejects.toMatchObject({
      status: 404,
      code: "DIRECTORY_NOT_FOUND",
    });
    await expect(listDirectories({ path: join(home, "work", "readme.txt"), homedir: () => home })).rejects.toMatchObject({
      status: 400,
      code: "INVALID_DIRECTORY",
    });
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
  }
});

test("GET /api/filesystem/directories serves local listings and enforces method and cross-site guards", async () => {
  const { root, home } = await createTempTree();
  const work = join(home, "work");
  const server = await startServer({
    databasePath: join(root, "sessions.db"),
    directory: join(root, "server"),
    configDirectory: join(root, "config"),
  });
  try {
    const res = await fetch(`${server.origin}/api/filesystem/directories?path=${encodeURIComponent(work)}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = await res.json() as { path: string; entries: Array<{ name: string; isGitRepo?: boolean }> };
    expect(body.path).toBe(work);
    expect(body.entries.map(entry => entry.name)).toEqual(["alpha", "beta", "zeta"]);
    expect(body.entries[0]?.isGitRepo).toBe(true);

    const hiddenRes = await fetch(`${server.origin}/api/filesystem/directories?path=${encodeURIComponent(work)}&showHidden=1`);
    expect(hiddenRes.status).toBe(200);
    const hiddenBody = await hiddenRes.json() as { entries: Array<{ name: string }> };
    expect(hiddenBody.entries.map(entry => entry.name)).toContain(".hidden-dir");

    const postRes = await fetch(`${server.origin}/api/filesystem/directories`, {
      method: "POST",
      headers: { Origin: server.origin, "Content-Type": "application/json" },
      body: "{}",
    });
    expect(postRes.status).toBe(405);

    const crossSite = await fetch(`${server.origin}/api/filesystem/directories`, {
      headers: { "sec-fetch-site": "cross-site" },
    });
    expect(crossSite.status).toBe(403);
  } finally {
    await server.close();
    await rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
  }
});
