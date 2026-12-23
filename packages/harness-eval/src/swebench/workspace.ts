import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { SandboxDiffSummary } from '../contracts';
import type { SweBenchInstance } from './pool';

export interface SweBenchWorkspace {
  readonly cwd: string;
  captureModelPatch(): Promise<{ patch: string; diff: SandboxDiffSummary }>;
  applyPatch(patch: string): Promise<{ ok: boolean; stderr: string }>;
  cleanup(): Promise<void>;
}

export function extractPatchFiles(patch: string): string[] {
  const files = new Set<string>();
  for (const match of patch.matchAll(/^diff --git a\/(\S+) b\/(\S+)/gm)) {
    const path = match[2] ?? match[1];
    if (path && path !== '/dev/null') files.add(path.replaceAll('\\', '/'));
  }
  return [...files].sort();
}

async function execGit(
  args: readonly string[],
  cwd: string,
  timeoutMs = 120_000,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(['git', ...args], {
    cwd,
    stdout: 'pipe',
    stderr: 'pipe',
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      CI: '1',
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
      stderr: timedOut ? `${stderr}\n[GIT_TIMEOUT]` : stderr,
    };
  } finally {
    clearTimeout(timer);
  }
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

const repoInitLocks = new Map<string, Promise<void>>();

async function withRepoLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = repoInitLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const tail = prev.then(() => gate, () => gate);
  repoInitLocks.set(key, tail);
  await prev.catch(() => undefined);
  try {
    return await fn();
  } finally {
    release();
    if (repoInitLocks.get(key) === tail) repoInitLocks.delete(key);
  }
}

/**
 * Ensures a shared bare clone of `owner/repo` exists under `<cacheRoot>/repos`
 * and contains `baseCommit`, then checks out an isolated detached worktree in temp storage.
 */
export async function createSweBenchWorkspace(
  instance: SweBenchInstance,
  cacheRoot: string,
  onProgress?: (line: string) => void,
): Promise<SweBenchWorkspace> {
  const reposDir = resolve(cacheRoot, 'repos');
  await mkdir(reposDir, { recursive: true });
  const repoSlug = instance.repo.replace('/', '__');
  const bareDir = join(reposDir, `${repoSlug}.git`);
  const remoteUrl = `https://github.com/${instance.repo}.git`;

  await withRepoLock(bareDir, async () => {
    if (!(await pathExists(bareDir))) {
      let cloned = false;
      let lastErr = '';
      for (let attempt = 1; attempt <= 3; attempt++) {
        onProgress?.(`[git] bare cloning ${instance.repo} (blobless, attempt ${attempt}/3)...`);
        const sslArgs = process.platform === 'win32' ? ['-c', 'http.sslBackend=schannel'] : [];
        const clone = await execGit([...sslArgs, '-c', 'http.version=HTTP/1.1', 'clone', '--filter=blob:none', '--bare', remoteUrl, bareDir], reposDir, 180_000);
        if (clone.exitCode === 0) {
          cloned = true;
          break;
        }
        lastErr = clone.stderr.trim();
        await rm(bareDir, { recursive: true, force: true });
        if (attempt < 3) await new Promise(r => setTimeout(r, 1500 * attempt));
      }
      if (!cloned) {
        throw new Error(`Failed to clone ${remoteUrl}: ${lastErr}`);
      }
    }

    // Verify baseCommit exists locally; fetch if needed
    const hasCommit = await execGit(['cat-file', '-e', `${instance.baseCommit}^{commit}`], bareDir, 15_000);
    if (hasCommit.exitCode !== 0) {
      let fetchedOk = false;
      let lastErr = '';
      for (let attempt = 1; attempt <= 3; attempt++) {
        onProgress?.(`[git] fetching commit ${instance.baseCommit.slice(0, 10)} for ${instance.repo} (attempt ${attempt}/3)...`);
        const sslArgs = process.platform === 'win32' ? ['-c', 'http.sslBackend=schannel'] : [];
        const fetched = await execGit([...sslArgs, '-c', 'http.version=HTTP/1.1', 'fetch', 'origin', instance.baseCommit], bareDir, 120_000);
        if (fetched.exitCode === 0) {
          fetchedOk = true;
          break;
        }
        lastErr = fetched.stderr.trim();
        if (attempt < 3) await new Promise(r => setTimeout(r, 1500 * attempt));
      }
      if (!fetchedOk) {
        throw new Error(`Failed to fetch ${instance.baseCommit} from ${remoteUrl}: ${lastErr}`);
      }
    }
  });

  const safeId = instance.instanceId.replace(/[^a-zA-Z0-9_-]/g, '_');
  const worktreeDir = await mkdtemp(join(tmpdir(), `alpha-swebench-${safeId}-`));
  await rm(worktreeDir, { recursive: true, force: true });

  const add = await withRepoLock(bareDir, () =>
    execGit(['worktree', 'add', '--detach', '--force', worktreeDir, instance.baseCommit], bareDir, 120_000),
  );
  if (add.exitCode !== 0) {
    throw new Error(`Failed to create worktree for ${instance.instanceId}: ${add.stderr.trim()}`);
  }

  return {
    cwd: worktreeDir,
    async captureModelPatch(): Promise<{ patch: string; diff: SandboxDiffSummary }> {
      // Include untracked new files via intent-to-add so `git diff HEAD` produces a complete SWE-bench patch
      const status = await execGit(['status', '--porcelain=v1', '-uall'], worktreeDir);
      const changedFiles: string[] = [];
      const addedFiles: string[] = [];
      const deletedFiles: string[] = [];

      for (const rawLine of status.stdout.split(/\r?\n/)) {
        if (!rawLine.trim()) continue;
        const code = rawLine.slice(0, 2);
        const rel = rawLine.slice(3).trim().replace(/^"|"$/g, '').replaceAll('\\', '/');
        if (code === '??') {
          addedFiles.push(rel);
          await execGit(['add', '-N', '--', rel], worktreeDir);
        } else if (code.includes('A')) {
          addedFiles.push(rel);
        } else if (code.includes('D')) {
          deletedFiles.push(rel);
        } else {
          changedFiles.push(rel);
        }
      }

      const diffRes = await execGit(['diff', '--no-ext-diff', 'HEAD'], worktreeDir);
      let addedLines = 0;
      let removedLines = 0;
      for (const line of diffRes.stdout.split(/\r?\n/)) {
        if (line.startsWith('+++') || line.startsWith('---')) continue;
        if (line.startsWith('+')) addedLines++;
        else if (line.startsWith('-')) removedLines++;
      }

      return {
        patch: diffRes.stdout,
        diff: {
          changedFiles: changedFiles.sort(),
          addedFiles: addedFiles.sort(),
          deletedFiles: deletedFiles.sort(),
          addedLines,
          removedLines,
          patch: diffRes.stdout,
        },
      };
    },
    async applyPatch(patch: string): Promise<{ ok: boolean; stderr: string }> {
      if (!patch.trim()) return { ok: true, stderr: '' };
      const patchFile = join(worktreeDir, '.alpha-eval-test.patch');
      await writeFile(patchFile, patch, 'utf8');
      try {
        const res = await execGit(['apply', '--whitespace=nowarn', patchFile], worktreeDir);
        return { ok: res.exitCode === 0, stderr: res.stderr };
      } finally {
        await rm(patchFile, { force: true });
      }
    },
    async cleanup(): Promise<void> {
      await withRepoLock(bareDir, () => execGit(['worktree', 'remove', '--force', worktreeDir], bareDir, 30_000));
      await rm(worktreeDir, { recursive: true, force: true });
    },
  };
}
