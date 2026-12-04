import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

function resolveEditorCommand(env: Record<string, string | undefined>): string[] {
  const configured = env.VISUAL?.trim() || env.EDITOR?.trim();
  if (configured) {
    // Support simple commands with flags such as "code --wait" or "vim -f".
    const parts = configured.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? [configured];
    return parts.map(part => part.replace(/^["']|["']$/g, ""));
  }
  return process.platform === "win32" ? ["notepad.exe"] : ["vi"];
}

export async function openExternalEditor(
  initialText: string,
  options: {
    env?: Record<string, string | undefined>;
    suspend?: () => Promise<void> | void;
    resume?: () => Promise<void> | void;
  } = {},
): Promise<string | undefined> {
  const dir = await mkdtemp(join(tmpdir(), "alphacode-editor-"));
  const filePath = join(dir, "prompt.md");
  try {
    await writeFile(filePath, initialText, "utf8");
    const cmd = [...resolveEditorCommand(options.env ?? process.env), filePath];
    await options.suspend?.();
    try {
      const result = Bun.spawnSync(cmd, { stdin: "inherit", stdout: "inherit", stderr: "inherit" });
      if (result.exitCode !== 0) return undefined;
    } finally {
      await options.resume?.();
    }
    return (await readFile(filePath, "utf8")).replace(/\r\n/g, "\n").trimEnd();
  } catch {
    return undefined;
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}
