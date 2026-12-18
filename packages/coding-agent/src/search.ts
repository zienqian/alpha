import { lstat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, relative } from 'node:path';
import { minimatch } from 'minimatch';
import { checkSignal, failure, positive } from './internal';
import { resolvePath } from './files';
import { runProcess } from './process/run-command';
import type { CodingExecutionOptions, SearchFilesInput, SearchFilesMatch, SearchFilesOutcome } from './contracts';

function locateRipgrep(): string {
  const path = Bun.which('rg', { PATH: process.env.PATH ?? process.env.Path ?? '' });
  if (!path) throw failure('RIPGREP_NOT_FOUND');
  return path;
}
async function capture(executable: string, args: string[], cwd: string, signal?: AbortSignal, timeoutMs?: number | null) {
  const result = await runProcess(executable, args, { cwd, signal, timeoutMs, maxOutputBytes: 4 * 1024 * 1024 });
  checkSignal(signal);
  if (result.status !== 'exited') throw failure(result.status === 'backgrounded' ? 'COMMAND_BACKGROUNDED' : result.code);
  if (result.outputIncomplete) throw failure('SEARCH_OUTPUT_INCOMPLETE');
  return { text: result.stdout, exitCode: result.exitCode, truncated: result.truncated };
}

const rgOptions = (glob?: string) => {
  if (glob !== undefined && (!glob || glob.length > 1024 || glob.includes('\0') || isAbsolute(glob) || glob.replaceAll('\\', '/').split('/').includes('..'))) throw failure('INVALID_GLOB');
  // Positive rg --glob would override .gitignore. Filter the already-ignored results instead.
  return ['--no-config', '--hidden', '--glob', '!.git/**'];
};
const normalize = (path: string) => process.platform === 'win32' ? path.replaceAll('\\', '/').replace(/^\.\//, '') : path.replace(/^\.\//, '');
const compareText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export async function listFiles(root: string, input: { path?: string; glob?: string; limit?: number }, signal?: AbortSignal, options: CodingExecutionOptions = {}) {
  const rg = locateRipgrep();
  const limit = positive(input.limit ?? 200, 'LIST_LIMIT', 1000);
  const directory = await resolvePath(root, input.path ?? '.', false, true, options.fileAccess);
  // Run ripgrep multi-threaded without --sort, then restore deterministic order in JS.
  const result = await capture(rg, [...rgOptions(input.glob), ...(options.fileAccess === 'host' ? ['--follow'] : []), '--files', '.'], directory, signal, options.commandTimeoutMs);
  if (!result.truncated && ![0, 1].includes(result.exitCode)) throw failure('LIST_FAILED');
  const lines = result.text.split(/\r?\n/); if (result.truncated) lines.pop();
  const paths: string[] = [];
  for (const line of lines.filter(Boolean)) {
    const path = normalize(line);
    if (input.glob && !minimatch(path, input.glob.replaceAll('\\', '/'), { dot: true, matchBase: true })) continue;
    try { const resolved = await resolvePath(directory, path, false, false, options.fileAccess); paths.push(normalize(options.fileAccess === 'host' ? resolved : relative(root, resolved))); } catch { /* Exclude unavailable paths. */ }
  }
  paths.sort(compareText);
  return { paths: paths.slice(0, limit), truncated: result.truncated || paths.length > limit };
}

export async function searchFiles(root: string, input: SearchFilesInput, signal?: AbortSignal, options: CodingExecutionOptions = {}): Promise<SearchFilesOutcome> {
  const rg = locateRipgrep();
  if (!input.query || input.query.length > 4096 || /[\0\r\n]/.test(input.query)) throw failure('INVALID_QUERY');
  const limit = positive(input.limit ?? 100, 'SEARCH_LIMIT', 1000);
  const contextLines = input.contextLines ?? 0;
  if (!Number.isSafeInteger(contextLines) || contextLines < 0 || contextLines > 10) throw failure('INVALID_CONTEXT_LINES');
  const rawTarget = input.path ?? '.';
  const resolvedTarget = await resolvePath(root, rawTarget, false, rawTarget === '.', options.fileAccess);
  const targetStat = await lstat(resolvedTarget);
  if (!targetStat.isDirectory() && !targetStat.isFile()) throw failure('INVALID_PATH');
  const directory = targetStat.isFile() ? dirname(resolvedTarget) : resolvedTarget;
  const rgTarget = targetStat.isFile() ? basename(resolvedTarget) : '.';
  const commonFlags = [
    ...rgOptions(input.glob),
    ...(options.fileAccess === 'host' ? ['--follow'] : []),
    ...(input.regex ? [] : ['--fixed-strings']),
    '--max-filesize', String(1048576),
  ];

  if (input.filesOnly) {
    const result = await capture(rg, [...commonFlags, '--files-with-matches', '--', input.query, rgTarget], directory, signal, options.commandTimeoutMs);
    if (!result.truncated && ![0, 1].includes(result.exitCode)) {
      throw failure(input.regex && result.exitCode === 2 ? 'INVALID_REGEX' : 'SEARCH_FAILED');
    }
    const lines = result.text.split(/\r?\n/); if (result.truncated) lines.pop();
    const paths: string[] = [];
    for (const line of lines.filter(Boolean)) {
      const path = normalize(line);
      if (input.glob && !minimatch(path, input.glob.replaceAll('\\', '/'), { dot: true, matchBase: true })) continue;
      try {
        const resolved = await resolvePath(directory, path, false, false, options.fileAccess);
        paths.push(normalize(options.fileAccess === 'host' ? resolved : relative(root, resolved)));
      } catch { /* Exclude unavailable paths. */ }
    }
    paths.sort(compareText);
    return { matches: [], paths: paths.slice(0, limit), truncated: result.truncated || paths.length > limit };
  }

  const rgArgs = [
    ...commonFlags,
    '--json',
    ...(contextLines > 0 ? ['-C', String(contextLines)] : []),
    '--', input.query, rgTarget,
  ];
  const result = await capture(rg, rgArgs, directory, signal, options.commandTimeoutMs);
  if (!result.truncated && ![0, 1].includes(result.exitCode)) {
    throw failure(input.regex && result.exitCode === 2 ? 'INVALID_REGEX' : 'SEARCH_FAILED');
  }

  const resolvedCache = new Map<string, string | null>();
  const resolveDisplayPath = async (rawPath: string): Promise<string | null> => {
    const normalized = normalize(rawPath);
    const cached = resolvedCache.get(normalized);
    if (cached !== undefined) return cached;
    if (input.glob && !minimatch(normalized, input.glob.replaceAll('\\', '/'), { dot: true, matchBase: true })) {
      resolvedCache.set(normalized, null);
      return null;
    }
    try {
      const resolved = await resolvePath(directory, normalized, false, false, options.fileAccess);
      const display = normalize(options.fileAccess === 'host' ? resolved : relative(root, resolved));
      resolvedCache.set(normalized, display);
      return display;
    } catch {
      resolvedCache.set(normalized, null);
      return null;
    }
  };

  const rawMatches: { path: string; line: number; text: string }[] = [];
  const lineStore = contextLines > 0 ? new Map<string, Map<number, string>>() : undefined;
  const lines = result.text.split('\n'); if (result.truncated) lines.pop();
  for (const line of lines.filter(Boolean)) {
    let event: { type: string; data?: { path?: { text?: string }; lines?: { text?: string }; line_number?: number } };
    try { event = JSON.parse(line); } catch { continue; }
    if ((event.type !== 'match' && event.type !== 'context') || !event.data?.path?.text || event.data.lines?.text === undefined) continue;
    if (!Number.isSafeInteger(event.data.line_number)) continue;
    const displayPath = await resolveDisplayPath(event.data.path.text);
    if (!displayPath) continue;
    const lineNo = event.data.line_number as number;
    const text = event.data.lines.text.replace(/\r?\n$/, '');
    if (lineStore) {
      let fileLines = lineStore.get(displayPath);
      if (!fileLines) { fileLines = new Map(); lineStore.set(displayPath, fileLines); }
      fileLines.set(lineNo, text);
    }
    if (event.type === 'match') {
      rawMatches.push({ path: displayPath, line: lineNo, text });
    }
  }

  rawMatches.sort((a, b) => compareText(a.path, b.path) || a.line - b.line);
  const sliced = rawMatches.slice(0, limit);
  const matches: SearchFilesMatch[] = contextLines > 0 && lineStore
    ? sliced.map(m => {
      const fileLines = lineStore.get(m.path);
      const before: string[] = [];
      const after: string[] = [];
      for (let ln = m.line - contextLines; ln < m.line; ln++) {
        const t = fileLines?.get(ln);
        if (t !== undefined) before.push(t);
      }
      for (let ln = m.line + 1; ln <= m.line + contextLines; ln++) {
        const t = fileLines?.get(ln);
        if (t !== undefined) after.push(t);
      }
      return {
        path: m.path,
        line: m.line,
        text: m.text,
        ...(before.length ? { before } : {}),
        ...(after.length ? { after } : {}),
      };
    })
    : sliced;

  return { matches, truncated: result.truncated || rawMatches.length > limit };
}
