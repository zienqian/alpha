import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export const LOOP_FILE_MAX_BYTES = 25_000;

export interface LoadedLoopFile {
  readonly path: string;
  readonly scope: "project" | "user";
  readonly content: string;
  readonly truncated: boolean;
}

function truncateUtf8(text: string, maxBytes: number): { content: string; truncated: boolean } {
  const bytes = new TextEncoder().encode(text);
  if (bytes.length <= maxBytes) return { content: text, truncated: false };
  let end = maxBytes;
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--;
  return {
    content: new TextDecoder().decode(bytes.subarray(0, end)),
    truncated: true,
  };
}

/**
 * Loads the active `loop.md` maintenance prompt with project -> user precedence.
 * Project-scoped files are only read when `projectTrusted` is true.
 */
export async function loadLoopFile(options: {
  readonly cwd: string;
  readonly configDir?: string;
  readonly projectTrusted: boolean;
}): Promise<LoadedLoopFile | undefined> {
  const candidates: { readonly path: string; readonly scope: "project" | "user" }[] = [];
  if (options.projectTrusted) {
    candidates.push(
      { path: join(options.cwd, ".alphacode", "loop.md"), scope: "project" },
      { path: join(options.cwd, ".claude", "loop.md"), scope: "project" },
    );
  }
  const userConfigDir = options.configDir ?? join(homedir(), ".alphacode");
  candidates.push(
    { path: join(userConfigDir, "loop.md"), scope: "user" },
    { path: join(homedir(), ".claude", "loop.md"), scope: "user" },
  );

  for (const candidate of candidates) {
    try {
      const raw = await readFile(candidate.path, "utf8");
      const trimmed = raw.trim();
      if (!trimmed) continue;
      const { content, truncated } = truncateUtf8(trimmed, LOOP_FILE_MAX_BYTES);
      return {
        path: candidate.path,
        scope: candidate.scope,
        content,
        truncated,
      };
    } catch {
      continue;
    }
  }
  return undefined;
}
