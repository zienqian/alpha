import { lstat, readdir } from 'node:fs/promises';
import { isAbsolute, join, posix, relative, sep } from 'node:path';
import { minimatch } from 'minimatch';
import { isMap, isScalar, parseDocument, visit } from 'yaml';
import type {
  FileAccess,
  ProjectInstructionDiagnostic,
  ProjectInstructionLayerKind,
  ProjectInstructionSource,
  ProjectInstructionsOptions,
  ProjectInstructionsSnapshot,
} from './contracts';
import { readFile } from './files';
import { byteLength, checkSignal, failure, positive, relativePath } from './internal';

export const DEFAULT_INSTRUCTIONS_MAX_BYTES = 32768;
export const DEFAULT_DYNAMIC_INSTRUCTIONS_MAX_BYTES = 24576;
const MAX_ALLOWED_INSTRUCTIONS_BYTES = 1048576;
const MAX_IMPORT_DEPTH = 3;
const MAX_RULE_FILES = 64;
const MAX_RULE_DIR_DEPTH = 4;
const MAX_RULE_FRONTMATTER_BYTES = 8192;
const MAX_DESCRIPTION_CHARS = 512;

const ROOT_CANDIDATES = ['AGENTS.md', 'CLAUDE.md'] as const;
const LOCAL_CANDIDATES = ['AGENTS.local.md', 'CLAUDE.local.md'] as const;
const RULE_DIRECTORIES = ['.alphacode/rules', '.agents/rules'] as const;

/** Standalone `@path/to/file.md` import line (strictly doc extensions to avoid @scope/pkg false positives). */
const IMPORT_LINE_PATTERN = /^\s*@((?:\.{1,2}\/)?[A-Za-z0-9._/-]+\.(?:md|mdx|txt))\s*$/;
const FENCE_PATTERN = /^\s*(`{3,}|~{3,})/;

export interface LoadedInstructionEntry {
  readonly path: string;
  readonly kind: ProjectInstructionLayerKind;
  readonly content: string;
  readonly bytes: number;
  readonly paths?: readonly string[];
  readonly description?: string;
  readonly importedFrom?: string;
  activatedBy?: string;
  active: boolean;
}

export interface LoadedProjectInstructions {
  readonly cwd: string;
  readonly maxBytes: number;
  readonly maxDynamicBytes: number;
  readonly staticEntries: LoadedInstructionEntry[];
  readonly dormantRules: LoadedInstructionEntry[];
  readonly diagnostics: ProjectInstructionDiagnostic[];
  readonly loadedPaths: Set<string>;
}

export function normalizePosixPath(value: string, cwd?: string): string | undefined {
  const trimmed = value.trim();
  if (!trimmed || trimmed === '.') return undefined;
  let candidate = trimmed;
  if (cwd && (isAbsolute(trimmed) || /^[A-Za-z]:[\\/]/.test(trimmed))) {
    const rel = relative(cwd, trimmed);
    if (!rel || rel === '.' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      return undefined;
    }
    candidate = rel;
  }
  const replaced = candidate.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '');
  if (!replaced || replaced === '.' || /^[A-Za-z]:/.test(replaced)) return undefined;
  const normalized = posix.normalize(replaced);
  if (!normalized || normalized === '.' || normalized === '..' || normalized.startsWith('../') || normalized.startsWith('/')) {
    return undefined;
  }
  return normalized;
}

export function extractImportTargets(content: string): string[] {
  const targets: string[] = [];
  const lines = content.split(/\r?\n/);
  let fenceChar: string | null = null;
  let fenceLen = 0;

  for (const line of lines) {
    const fence = FENCE_PATTERN.exec(line);
    if (fence?.[1]) {
      const marker = fence[1];
      const char = marker[0];
      if (!fenceChar) {
        fenceChar = char;
        fenceLen = marker.length;
      } else if (char === fenceChar && marker.length >= fenceLen) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }
    if (fenceChar) continue;
    const match = IMPORT_LINE_PATTERN.exec(line);
    if (match?.[1]) targets.push(match[1]);
  }
  return targets;
}

export function parseRuleMarkdown(text: string): {
  readonly ok: true;
  readonly content: string;
  readonly paths?: readonly string[];
  readonly description?: string;
  readonly alwaysApply?: boolean;
} | {
  readonly ok: false;
  readonly detail: string;
} {
  const source = text.replace(/^\uFEFF/, '');
  const opening = /^---\r?\n/.exec(source);
  if (!opening) {
    return { ok: true, content: source.trim() };
  }
  const rest = source.slice(opening[0].length);
  const closing = /^---\r?$(?:\n|$)/m.exec(rest);
  if (!closing) {
    return { ok: false, detail: 'Unterminated YAML frontmatter block.' };
  }
  const header = rest.slice(0, closing.index);
  if (byteLength(header) > MAX_RULE_FRONTMATTER_BYTES) {
    return { ok: false, detail: 'Frontmatter exceeds 8 KiB limit.' };
  }
  const body = rest.slice(closing.index + closing[0].length).trim();
  const doc = parseDocument(header, { prettyErrors: false, uniqueKeys: true, stringKeys: true, merge: false });
  if (doc.errors.length || doc.warnings.length || !isMap(doc.contents)) {
    return { ok: false, detail: 'Frontmatter must be a valid YAML mapping.' };
  }
  try {
    visit(doc, {
      Alias() { throw new Error('YAML aliases are not allowed in rule frontmatter.'); },
      Node(_key, node) { if (node.tag) throw new Error('Custom YAML tags are not allowed in rule frontmatter.'); },
      Pair(_key, pair) { if (isScalar(pair.key) && pair.key.value === '<<') throw new Error('YAML merge keys are not allowed.'); },
    });
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : 'Invalid YAML frontmatter.' };
  }
  const raw = doc.toJS({ maxAliasCount: 0 }) as Record<string, unknown>;

  let description: string | undefined;
  if (raw.description !== undefined) {
    if (typeof raw.description !== 'string' || [...raw.description.trim()].length > MAX_DESCRIPTION_CHARS) {
      return { ok: false, detail: 'description must be a string up to 512 characters.' };
    }
    const trimmed = raw.description.trim();
    if (trimmed) description = trimmed;
  }

  let alwaysApply: boolean | undefined;
  if (raw.alwaysApply !== undefined) {
    if (typeof raw.alwaysApply !== 'boolean') {
      return { ok: false, detail: 'alwaysApply must be a boolean.' };
    }
    alwaysApply = raw.alwaysApply;
  }

  const rawPaths = raw.paths ?? raw.globs;
  let paths: string[] | undefined;
  if (rawPaths !== undefined) {
    const items = typeof rawPaths === 'string'
      ? [rawPaths]
      : Array.isArray(rawPaths)
        ? rawPaths
        : null;
    if (!items || items.some(item => typeof item !== 'string' || !item.trim())) {
      return { ok: false, detail: 'paths/globs must be a non-empty string or array of strings.' };
    }
    paths = items.map(item => item.trim().replaceAll('\\', '/')).filter(Boolean);
    if (paths.length === 0) paths = undefined;
  }

  return {
    ok: true,
    content: body,
    ...(paths ? { paths } : {}),
    ...(description ? { description } : {}),
    ...(alwaysApply !== undefined ? { alwaysApply } : {}),
  };
}

export function matchesRulePaths(targetPath: string, patterns: readonly string[]): boolean {
  const normalized = normalizePosixPath(targetPath);
  if (!normalized) return false;
  for (const rawPattern of patterns) {
    const pattern = rawPattern.trim().replaceAll('\\', '/').replace(/^\.\//, '');
    if (!pattern) continue;
    const matchBase = !pattern.includes('/');
    if (minimatch(normalized, pattern, { dot: true, matchBase })) {
      return true;
    }
    // Also support directory prefix globs written as `apps/web/` without trailing `**`.
    if (pattern.endsWith('/') && minimatch(normalized, `${pattern}**`, { dot: true })) {
      return true;
    }
  }
  return false;
}

export function ancestorDirectoriesForPath(targetPath: string): string[] {
  const normalized = normalizePosixPath(targetPath);
  if (!normalized) return [];
  const parts = normalized.split('/');
  // Include all subdirectories along the path (excluding root itself and leaf file if it has an extension or is the last segment of a file path).
  // When targetPath is a directory (e.g. from list_files), checking the full path too is harmless because readFile only reads `<dir>/AGENTS.md`.
  const dirs: string[] = [];
  for (let i = 1; i <= parts.length; i++) {
    dirs.push(parts.slice(0, i).join('/'));
  }
  return dirs;
}

async function discoverMarkdownFiles(
  cwd: string,
  rootRelDir: string,
  fileAccess: FileAccess,
  signal?: AbortSignal,
): Promise<string[]> {
  const found: string[] = [];

  async function walk(relDir: string, depth: number): Promise<void> {
    checkSignal(signal);
    if (depth > MAX_RULE_DIR_DEPTH || found.length >= MAX_RULE_FILES) return;
    const absDir = join(cwd, ...relDir.split('/'));
    let entries;
    try {
      const dirStat = await lstat(absDir);
      if (fileAccess !== 'host' && dirStat.isSymbolicLink()) return;
      if (!dirStat.isDirectory()) return;
      entries = await readdir(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (found.length >= MAX_RULE_FILES) break;
      if (entry.name.startsWith('.')) continue;
      if (fileAccess !== 'host' && entry.isSymbolicLink()) continue;
      const childRel = `${relDir}/${entry.name}`;
      if (entry.isDirectory()) {
        await walk(childRel, depth + 1);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
        found.push(childRel);
      }
    }
  }

  await walk(rootRelDir, 0);
  return found;
}

async function readInstructionFile(
  cwd: string,
  path: string,
  maxBytes: number,
  fileAccess: FileAccess,
  signal?: AbortSignal,
): Promise<{ content: string; path: string } | undefined> {
  const snapshot = await readFile(cwd, path, signal, maxBytes, fileAccess);
  if (!snapshot) return undefined;
  const displayPath = normalizePosixPath(snapshot.path, cwd) ?? snapshot.path;
  return { content: snapshot.content, path: displayPath };
}

export async function resolveImportsForEntry(options: {
  readonly cwd: string;
  readonly importerPath: string;
  readonly content: string;
  readonly maxBytes: number;
  readonly getUsedBytes: () => number;
  readonly fileAccess: FileAccess;
  readonly loadedPaths: Set<string>;
  readonly stack: Set<string>;
  readonly depth: number;
  readonly diagnostics: ProjectInstructionDiagnostic[];
  readonly out: LoadedInstructionEntry[];
  readonly signal?: AbortSignal;
}): Promise<void> {
  const targets = extractImportTargets(options.content);
  if (targets.length === 0) return;

  const importerDir = posix.dirname(options.importerPath.replaceAll('\\', '/'));

  for (const rawTarget of targets) {
    checkSignal(options.signal);
    const joined = importerDir === '.' ? rawTarget : posix.join(importerDir, rawTarget);
    const normalized = posix.normalize(joined);

    // Always keep @import targets confined to the workspace root, even under host fileAccess.
    if (!normalized || normalized === '.' || normalized === '..' || normalized.startsWith('../') || normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) {
      options.diagnostics.push({
        severity: 'warning',
        code: 'IMPORT_OUTSIDE_WORKSPACE',
        path: rawTarget,
        detail: `Referenced from ${options.importerPath}.`,
      });
      continue;
    }

    const canonicalKey = process.platform === 'win32' ? normalized.toLowerCase() : normalized;
    if (options.stack.has(canonicalKey)) {
      options.diagnostics.push({
        severity: 'warning',
        code: 'IMPORT_CYCLE',
        path: normalized,
        detail: `Circular @import referenced from ${options.importerPath}.`,
      });
      continue;
    }
    if (options.loadedPaths.has(canonicalKey)) {
      continue;
    }
    if (options.depth >= MAX_IMPORT_DEPTH) {
      options.diagnostics.push({
        severity: 'warning',
        code: 'IMPORT_DEPTH_EXCEEDED',
        path: normalized,
        detail: `Max @import depth (${MAX_IMPORT_DEPTH}) exceeded from ${options.importerPath}.`,
      });
      continue;
    }

    let snapshot: { content: string; path: string } | undefined;
    try {
      snapshot = await readInstructionFile(options.cwd, normalized, options.maxBytes, 'workspace', options.signal);
    } catch (error) {
      const code = (error as { code?: string })?.code;
      if (code === 'FILE_TOO_LARGE') {
        options.diagnostics.push({
          severity: 'warning',
          code: 'IMPORT_BUDGET_EXCEEDED',
          path: normalized,
          detail: `File exceeds instruction budget (${options.maxBytes} bytes).`,
        });
      } else if (code === 'PATH_OUTSIDE_CWD' || code === 'LINK_NOT_ALLOWED' || code === 'INVALID_PATH') {
        options.diagnostics.push({
          severity: 'warning',
          code: 'IMPORT_OUTSIDE_WORKSPACE',
          path: normalized,
          detail: `Blocked by workspace boundary (${code}).`,
        });
      } else {
        options.diagnostics.push({
          severity: 'warning',
          code: 'IMPORT_NOT_FOUND',
          path: normalized,
          detail: `Unable to read imported file (${code ?? 'READ_ERROR'}).`,
        });
      }
      continue;
    }

    if (!snapshot) {
      options.diagnostics.push({
        severity: 'warning',
        code: 'IMPORT_NOT_FOUND',
        path: normalized,
        detail: `Referenced from ${options.importerPath}.`,
      });
      continue;
    }

    const trimmed = snapshot.content.trim();
    if (!trimmed) {
      options.loadedPaths.add(canonicalKey);
      continue;
    }

    const bytes = byteLength(trimmed);
    if (options.getUsedBytes() + bytes > options.maxBytes) {
      options.diagnostics.push({
        severity: 'warning',
        code: 'IMPORT_BUDGET_EXCEEDED',
        path: snapshot.path,
        detail: `Skipped (${bytes} bytes) because instruction budget (${options.maxBytes} bytes) would be exceeded.`,
      });
      continue;
    }

    options.loadedPaths.add(canonicalKey);
    const entry: LoadedInstructionEntry = {
      path: snapshot.path,
      kind: 'import',
      content: trimmed,
      bytes,
      importedFrom: options.importerPath,
      active: true,
    };
    options.out.push(entry);

    options.stack.add(canonicalKey);
    await resolveImportsForEntry({
      ...options,
      importerPath: snapshot.path,
      content: trimmed,
      depth: options.depth + 1,
    });
    options.stack.delete(canonicalKey);
  }
}

export async function loadProjectInstructions(
  options: ProjectInstructionsOptions & {
    readonly cwd: string;
    readonly fileAccess?: FileAccess;
    readonly strictRootLimit?: boolean;
    readonly signal?: AbortSignal;
  },
): Promise<LoadedProjectInstructions> {
  const fileAccess: FileAccess = options.fileAccess ?? 'workspace';
  const maxBytes = positive(options.maxBytes ?? DEFAULT_INSTRUCTIONS_MAX_BYTES, 'INSTRUCTION_LIMIT', MAX_ALLOWED_INSTRUCTIONS_BYTES);
  const maxDynamicBytes = positive(
    options.maxDynamicBytes ?? DEFAULT_DYNAMIC_INSTRUCTIONS_MAX_BYTES,
    'DYNAMIC_INSTRUCTION_LIMIT',
    MAX_ALLOWED_INSTRUCTIONS_BYTES,
  );
  const explicitFile = options.file !== undefined
    ? (fileAccess === 'host' ? options.file : relativePath(options.file))
    : undefined;
  const discoverLocal = options.discoverLocal ?? (explicitFile === undefined);
  const discoverRules = options.discoverRules ?? (explicitFile === undefined);
  const resolveImports = options.resolveImports ?? true;
  const strictRootLimit = options.strictRootLimit ?? false;

  const staticEntries: LoadedInstructionEntry[] = [];
  const dormantRules: LoadedInstructionEntry[] = [];
  const diagnostics: ProjectInstructionDiagnostic[] = [];
  const loadedPaths = new Set<string>();
  const keyOf = (p: string) => process.platform === 'win32' ? p.toLowerCase() : p;
  const usedStaticBytes = () => staticEntries.reduce((sum, entry) => sum + entry.bytes, 0);

  // 1. Primary root instruction file (`AGENTS.md`, fallback `CLAUDE.md`, or explicit `options.file`).
  const rootCandidates = explicitFile ? [explicitFile] : [...ROOT_CANDIDATES];
  for (const candidate of rootCandidates) {
    checkSignal(options.signal);
    let snapshot: { content: string; path: string } | undefined;
    try {
      // Read up to MAX_ALLOWED_INSTRUCTIONS_BYTES when strict so we throw PROJECT_INSTRUCTIONS_TOO_LARGE accurately.
      snapshot = await readInstructionFile(
        options.cwd,
        candidate,
        strictRootLimit ? MAX_ALLOWED_INSTRUCTIONS_BYTES : maxBytes,
        fileAccess,
        options.signal,
      );
    } catch (error) {
      const code = (error as { code?: string })?.code;
      if (code === 'FILE_TOO_LARGE') {
        if (strictRootLimit) throw failure('PROJECT_INSTRUCTIONS_TOO_LARGE');
        diagnostics.push({
          severity: 'error',
          code: 'RULE_BUDGET_EXCEEDED',
          path: candidate,
          detail: `Root instruction file exceeds ${maxBytes} bytes.`,
        });
        break;
      }
      throw error;
    }
    if (!snapshot) continue;
    const rawBytes = byteLength(snapshot.content);
    if (rawBytes > maxBytes) {
      if (strictRootLimit) throw failure('PROJECT_INSTRUCTIONS_TOO_LARGE');
      diagnostics.push({
        severity: 'error',
        code: 'RULE_BUDGET_EXCEEDED',
        path: snapshot.path,
        detail: `Root instruction file (${rawBytes} bytes) exceeds ${maxBytes} bytes.`,
      });
      break;
    }
    loadedPaths.add(keyOf(snapshot.path));
    if (snapshot.content.length > 0) {
      const entry: LoadedInstructionEntry = {
        path: snapshot.path,
        kind: 'root',
        content: snapshot.content,
        bytes: rawBytes,
        active: true,
      };
      staticEntries.push(entry);
      if (resolveImports) {
        await resolveImportsForEntry({
          cwd: options.cwd,
          importerPath: snapshot.path,
          content: snapshot.content,
          maxBytes,
          getUsedBytes: usedStaticBytes,
          fileAccess,
          loadedPaths,
          stack: new Set([keyOf(snapshot.path)]),
          depth: 0,
          diagnostics,
          out: staticEntries,
          signal: options.signal,
        });
      }
    }
    break;
  }

  // 2. Local override file (`AGENTS.local.md`, fallback `CLAUDE.local.md`).
  if (discoverLocal) {
    for (const candidate of LOCAL_CANDIDATES) {
      checkSignal(options.signal);
      let snapshot: { content: string; path: string } | undefined;
      try {
        snapshot = await readInstructionFile(options.cwd, candidate, maxBytes, fileAccess, options.signal);
      } catch (error) {
        const code = (error as { code?: string })?.code;
        if (code === 'FILE_TOO_LARGE') {
          diagnostics.push({
            severity: 'warning',
            code: 'RULE_BUDGET_EXCEEDED',
            path: candidate,
            detail: `Local instruction file exceeds ${maxBytes} bytes.`,
          });
          break;
        }
        continue;
      }
      if (!snapshot) continue;
      const trimmed = snapshot.content.trim();
      if (!trimmed) break;
      const bytes = byteLength(trimmed);
      if (usedStaticBytes() + bytes > maxBytes) {
        diagnostics.push({
          severity: 'warning',
          code: 'RULE_BUDGET_EXCEEDED',
          path: snapshot.path,
          detail: `Skipped (${bytes} bytes) because instruction budget (${maxBytes} bytes) would be exceeded.`,
        });
        break;
      }
      loadedPaths.add(keyOf(snapshot.path));
      staticEntries.push({
        path: snapshot.path,
        kind: 'local',
        content: trimmed,
        bytes,
        active: true,
      });
      if (resolveImports) {
        await resolveImportsForEntry({
          cwd: options.cwd,
          importerPath: snapshot.path,
          content: trimmed,
          maxBytes,
          getUsedBytes: usedStaticBytes,
          fileAccess,
          loadedPaths,
          stack: new Set([keyOf(snapshot.path)]),
          depth: 0,
          diagnostics,
          out: staticEntries,
          signal: options.signal,
        });
      }
      break;
    }
  }

  // 3. Modular rules (`.alphacode/rules/**/*.md`, `.agents/rules/**/*.md`).
  if (discoverRules) {
    for (const ruleDir of RULE_DIRECTORIES) {
      const files = await discoverMarkdownFiles(options.cwd, ruleDir, fileAccess, options.signal);
      for (const relFile of files) {
        checkSignal(options.signal);
        if (loadedPaths.has(keyOf(relFile))) continue;
        let snapshot: { content: string; path: string } | undefined;
        try {
          snapshot = await readInstructionFile(options.cwd, relFile, maxBytes, fileAccess, options.signal);
        } catch (error) {
          const code = (error as { code?: string })?.code;
          if (code === 'FILE_TOO_LARGE') {
            diagnostics.push({
              severity: 'warning',
              code: 'RULE_BUDGET_EXCEEDED',
              path: relFile,
              detail: `Rule file exceeds ${maxBytes} bytes.`,
            });
          }
          continue;
        }
        if (!snapshot) continue;
        const parsed = parseRuleMarkdown(snapshot.content);
        if (!parsed.ok) {
          diagnostics.push({
            severity: 'warning',
            code: 'RULE_INVALID_FRONTMATTER',
            path: snapshot.path,
            detail: parsed.detail,
          });
          continue;
        }
        if (!parsed.content) continue;
        const bytes = byteLength(parsed.content);
        const isPathScoped = Boolean(parsed.paths && parsed.paths.length > 0) && parsed.alwaysApply !== true;

        if (isPathScoped) {
          loadedPaths.add(keyOf(snapshot.path));
          dormantRules.push({
            path: snapshot.path,
            kind: 'rule',
            content: parsed.content,
            bytes,
            paths: parsed.paths,
            ...(parsed.description ? { description: parsed.description } : {}),
            active: false,
          });
        } else {
          if (usedStaticBytes() + bytes > maxBytes) {
            diagnostics.push({
              severity: 'warning',
              code: 'RULE_BUDGET_EXCEEDED',
              path: snapshot.path,
              detail: `Skipped always-active rule (${bytes} bytes); instruction budget (${maxBytes} bytes) would be exceeded.`,
            });
            continue;
          }
          loadedPaths.add(keyOf(snapshot.path));
          staticEntries.push({
            path: snapshot.path,
            kind: 'rule',
            content: parsed.content,
            bytes,
            ...(parsed.description ? { description: parsed.description } : {}),
            active: true,
          });
          if (resolveImports) {
            await resolveImportsForEntry({
              cwd: options.cwd,
              importerPath: snapshot.path,
              content: parsed.content,
              maxBytes,
              getUsedBytes: usedStaticBytes,
              fileAccess,
              loadedPaths,
              stack: new Set([keyOf(snapshot.path)]),
              depth: 0,
              diagnostics,
              out: staticEntries,
              signal: options.signal,
            });
          }
        }
      }
    }
  }

  return {
    cwd: options.cwd,
    maxBytes,
    maxDynamicBytes,
    staticEntries,
    dormantRules,
    diagnostics,
    loadedPaths,
  };
}

export function formatStaticInstructionsMessage(entries: readonly LoadedInstructionEntry[]): string {
  if (entries.length === 0) return '';
  if (entries.length === 1 && entries[0].kind === 'root') {
    return `Project instructions from ${entries[0].path}:\n${entries[0].content}`;
  }
  const sections: string[] = [];
  for (const entry of entries) {
    if (entry.kind === 'root') {
      sections.push(`Project instructions from ${entry.path}:\n${entry.content}`);
    } else if (entry.kind === 'local') {
      sections.push(`Local override instructions from ${entry.path} (higher priority than shared project defaults):\n${entry.content}`);
    } else if (entry.kind === 'import') {
      sections.push(`Imported instructions from ${entry.path}${entry.importedFrom ? ` (imported by ${entry.importedFrom})` : ''}:\n${entry.content}`);
    } else {
      const desc = entry.description ? ` — ${entry.description}` : '';
      sections.push(`Project rule from ${entry.path}${desc}:\n${entry.content}`);
    }
  }
  return sections.join('\n\n---\n\n');
}

export function formatDynamicInstructionsMessage(entries: readonly LoadedInstructionEntry[]): string {
  if (entries.length === 0) return '';
  const sections = entries.map(entry => {
    if (entry.kind === 'nested') {
      return `Directory-scoped instructions from ${entry.path}${entry.activatedBy ? ` (activated for ${entry.activatedBy})` : ''}:\n${entry.content}`;
    }
    if (entry.kind === 'import') {
      return `Imported scoped instructions from ${entry.path}${entry.importedFrom ? ` (imported by ${entry.importedFrom})` : ''}:\n${entry.content}`;
    }
    const scope = entry.paths?.length ? ` [paths: ${entry.paths.join(', ')}]` : '';
    const desc = entry.description ? ` — ${entry.description}` : '';
    return `Path-scoped rule from ${entry.path}${scope}${desc}${entry.activatedBy ? ` (activated for ${entry.activatedBy})` : ''}:\n${entry.content}`;
  });
  return [
    '[Scoped project instructions activated for touched workspace paths. More specific directory/path rules take precedence over root defaults:]',
    ...sections,
  ].join('\n\n---\n\n');
}

export function buildInstructionsSnapshot(
  loaded: LoadedProjectInstructions,
  dynamicEntries: readonly LoadedInstructionEntry[] = [],
): ProjectInstructionsSnapshot {
  const allEntries: LoadedInstructionEntry[] = [
    ...loaded.staticEntries,
    ...dynamicEntries,
    ...loaded.dormantRules.filter(rule => !rule.active),
  ];
  const sources: ProjectInstructionSource[] = allEntries.map(entry => ({
    path: entry.path,
    kind: entry.kind,
    bytes: entry.bytes,
    active: entry.active,
    ...(entry.paths ? { paths: [...entry.paths] } : {}),
    ...(entry.description ? { description: entry.description } : {}),
    ...(entry.importedFrom ? { importedFrom: entry.importedFrom } : {}),
    ...(entry.activatedBy ? { activatedBy: entry.activatedBy } : {}),
  }));
  const totalActiveBytes = allEntries
    .filter(entry => entry.active)
    .reduce((sum, entry) => sum + entry.bytes, 0);
  return {
    cwd: loaded.cwd,
    sources,
    diagnostics: [...loaded.diagnostics],
    totalActiveBytes,
    maxBytes: loaded.maxBytes,
    maxDynamicBytes: loaded.maxDynamicBytes,
  };
}

export async function inspectProjectInstructions(
  options: ProjectInstructionsOptions & {
    readonly cwd: string;
    readonly fileAccess?: FileAccess;
    readonly signal?: AbortSignal;
  },
): Promise<ProjectInstructionsSnapshot> {
  const loaded = await loadProjectInstructions({
    ...options,
    strictRootLimit: false,
  });
  return buildInstructionsSnapshot(loaded);
}

export { ROOT_CANDIDATES };
