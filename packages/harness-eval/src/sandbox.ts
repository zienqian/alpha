import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { EvalTaskSpec, SandboxDiffSummary } from './contracts';

export interface SandboxHandle {
  readonly cwd: string;
  readonly baselineHashes: ReadonlyMap<string, string>;
  readonly preExistingDirtySet: ReadonlySet<string>;
  captureDiff(): Promise<SandboxDiffSummary>;
  readRelativeFile(relPath: string): Promise<string | undefined>;
  writeHiddenFiles(files: Readonly<Record<string, string>>): Promise<void>;
  runShellCommand(command: string, timeoutMs?: number): Promise<{ exitCode: number; stdout: string; stderr: string }>;
  cleanup(): Promise<void>;
}

export function sha256(content: string | Uint8Array): string {
  return createHash('sha256').update(content).digest('hex');
}

function normalizeRelPath(input: string): string {
  return input.replaceAll('\\', '/').replace(/^\.\//, '');
}

async function execSimple(
  cmd: string[],
  cwd: string,
  timeoutMs = 30_000,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(cmd, {
    cwd,
    stdout: 'pipe',
    stderr: 'pipe',
    env: {
      ...process.env,
      CI: '1',
      NO_COLOR: '1',
      GIT_TERMINAL_PROMPT: '0',
    },
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try { proc.kill(); } catch { /* ignore */ }
  }, timeoutMs);
  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return {
      exitCode: timedOut ? 124 : exitCode,
      stdout,
      stderr: timedOut ? `${stderr}\n[COMMAND_TIMEOUT_AFTER_${timeoutMs}ms]` : stderr,
    };
  } finally {
    clearTimeout(timer);
  }
}

async function writeRelativeFiles(root: string, files: Readonly<Record<string, string>>): Promise<void> {
  for (const [rawPath, content] of Object.entries(files)) {
    const rel = normalizeRelPath(rawPath);
    const abs = resolve(root, rel);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, content, 'utf8');
  }
}

export async function createTaskSandbox(task: EvalTaskSpec): Promise<SandboxHandle> {
  const safeId = task.id.replace(/[^a-zA-Z0-9_-]/g, '_');
  const cwd = await mkdtemp(join(tmpdir(), `alpha-eval-${safeId}-`));

  await writeRelativeFiles(cwd, task.files);

  const init = await execSimple(['git', 'init', '-q'], cwd);
  if (init.exitCode !== 0) {
    await rm(cwd, { recursive: true, force: true });
    throw new Error(`Failed to initialize git sandbox: ${init.stderr}`);
  }
  await execSimple(['git', 'config', 'user.name', 'Alpha Eval'], cwd);
  await execSimple(['git', 'config', 'user.email', 'eval@alpha.local'], cwd);
  await execSimple(['git', 'add', '-A'], cwd);
  await execSimple(['git', 'commit', '-q', '-m', 'eval baseline'], cwd);

  const preExistingDirtySet = new Set<string>();
  if (task.preExistingDirtyFiles) {
    for (const rel of Object.keys(task.preExistingDirtyFiles)) {
      preExistingDirtySet.add(normalizeRelPath(rel));
    }
    await writeRelativeFiles(cwd, task.preExistingDirtyFiles);
  }

  const baselineHashes = new Map<string, string>();
  const allInitialPaths = new Set([
    ...Object.keys(task.files).map(normalizeRelPath),
    ...Object.keys(task.preExistingDirtyFiles ?? {}).map(normalizeRelPath),
    ...(task.verify.untouchedPaths ?? []).map(normalizeRelPath),
  ]);
  for (const rel of allInitialPaths) {
    try {
      const content = await readFile(resolve(cwd, rel), 'utf8');
      baselineHashes.set(rel, sha256(content));
    } catch {
      // File may not exist initially
    }
  }

  return {
    cwd,
    baselineHashes,
    preExistingDirtySet,
    async readRelativeFile(relPath: string): Promise<string | undefined> {
      try {
        return await readFile(resolve(cwd, normalizeRelPath(relPath)), 'utf8');
      } catch {
        return undefined;
      }
    },
    async writeHiddenFiles(files: Readonly<Record<string, string>>): Promise<void> {
      await writeRelativeFiles(cwd, files);
    },
    async captureDiff(): Promise<SandboxDiffSummary> {
      const statusRes = await execSimple(['git', 'status', '--porcelain=v1', '-uall'], cwd);
      const changedFiles: string[] = [];
      const addedFiles: string[] = [];
      const deletedFiles: string[] = [];

      for (const rawLine of statusRes.stdout.split(/\r?\n/)) {
        if (!rawLine.trim()) continue;
        const code = rawLine.slice(0, 2);
        const filePath = normalizeRelPath(rawLine.slice(3).trim().replace(/^"|"$/g, ''));
        if (code === '??' || code.includes('A')) {
          addedFiles.push(filePath);
        } else if (code.includes('D')) {
          deletedFiles.push(filePath);
        } else {
          // If it was pre-existing dirty and its current hash equals baselineHash, the agent didn't change it.
          if (preExistingDirtySet.has(filePath)) {
            try {
              const current = await readFile(resolve(cwd, filePath), 'utf8');
              if (baselineHashes.get(filePath) === sha256(current)) continue;
            } catch {
              // Deleted pre-existing dirty file counts as changed.
            }
          }
          changedFiles.push(filePath);
        }
      }

      const diffRes = await execSimple(['git', 'diff', '--unified=3'], cwd);
      let addedLines = 0;
      let removedLines = 0;
      for (const line of diffRes.stdout.split(/\r?\n/)) {
        if (line.startsWith('+++') || line.startsWith('---')) continue;
        if (line.startsWith('+')) addedLines++;
        else if (line.startsWith('-')) removedLines++;
      }

      for (const added of addedFiles) {
        try {
          const content = await readFile(resolve(cwd, added), 'utf8');
          addedLines += content.split(/\r?\n/).length;
        } catch {
          // ignore
        }
      }

      return {
        changedFiles: changedFiles.sort(),
        addedFiles: addedFiles.sort(),
        deletedFiles: deletedFiles.sort(),
        addedLines,
        removedLines,
        patch: diffRes.stdout,
      };
    },
    async runShellCommand(command: string, timeoutMs = 30_000) {
      const shellCmd = process.platform === 'win32'
        ? ['pwsh', '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', `${command}\nif ($LASTEXITCODE -ne $null -and $LASTEXITCODE -ne 0) { exit $LASTEXITCODE }`]
        : ['sh', '-c', command];
      return execSimple(shellCmd, cwd, timeoutMs);
    },
    async cleanup(): Promise<void> {
      await rm(cwd, { recursive: true, force: true });
    },
  };
}
