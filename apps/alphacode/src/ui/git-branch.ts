import { readFile, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

async function resolveGitDir(startDir: string): Promise<string | undefined> {
  let current = resolve(startDir);
  for (let depth = 0; depth < 32; depth++) {
    const candidate = join(current, ".git");
    try {
      const info = await stat(candidate);
      if (info.isDirectory()) return candidate;
      if (info.isFile()) {
        const content = (await readFile(candidate, "utf8")).trim();
        const match = /^gitdir:\s*(.+)$/i.exec(content);
        if (match?.[1]) return resolve(current, match[1].trim());
      }
    } catch {
      // Continue walking up to parent directory.
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return undefined;
}

export async function readGitBranch(workspaceRoot: string): Promise<string | undefined> {
  const gitDir = await resolveGitDir(workspaceRoot);
  if (!gitDir) return undefined;
  try {
    const head = (await readFile(join(gitDir, "HEAD"), "utf8")).trim();
    if (!head) return undefined;
    const refPrefix = "ref: ";
    if (head.startsWith(refPrefix)) {
      const ref = head.slice(refPrefix.length).trim();
      if (ref.startsWith("refs/heads/")) return ref.slice("refs/heads/".length);
      return ref;
    }
    return /^[0-9a-f]{7,40}$/i.test(head) ? head.slice(0, 7) : head;
  } catch {
    return undefined;
  }
}
