export interface LocalShellResult {
  readonly command: string;
  readonly exitCode: number;
  readonly output: string;
  readonly truncated: boolean;
  readonly durationMs: number;
}

const maxOutputLines = 60;
const maxOutputBytes = 16 * 1024;

function shellInvocation(command: string): string[] {
  if (process.platform === "win32") {
    return ["powershell.exe", "-NoLogo", "-NoProfile", "-Command", command];
  }
  const shell = process.env.SHELL?.trim() || "/bin/sh";
  return [shell, "-lc", command];
}

export async function runLocalShellCommand(
  command: string,
  cwd: string,
  timeoutMs = 60_000,
): Promise<LocalShellResult> {
  const started = performance.now();
  const proc = Bun.spawn(shellInvocation(command), {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try { proc.kill(); } catch { /* ignore */ }
  }, timeoutMs);
  try {
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    const combined = [stdout.trimEnd(), stderr.trimEnd()].filter(Boolean).join("\n");
    let truncated = false;
    let bounded = combined;
    if (Buffer.byteLength(bounded, "utf8") > maxOutputBytes) {
      bounded = bounded.slice(0, maxOutputBytes);
      truncated = true;
    }
    const lines = bounded ? bounded.split(/\r?\n/) : [];
    if (lines.length > maxOutputLines) {
      bounded = lines.slice(0, maxOutputLines).join("\n");
      truncated = true;
    }
    return {
      command,
      exitCode: timedOut ? 124 : code,
      output: bounded,
      truncated,
      durationMs: Math.max(0, Math.round(performance.now() - started)),
    };
  } finally {
    clearTimeout(timer);
  }
}
