import type { Message, Plugin, ValidatedCall } from '@alpha/adk/core';
import type { FileAccess, ProjectInstructionsOptions } from './contracts';
import { readFile } from './files';
import {
  ancestorDirectoriesForPath,
  buildInstructionsSnapshot,
  formatDynamicInstructionsMessage,
  formatStaticInstructionsMessage,
  loadProjectInstructions,
  matchesRulePaths,
  normalizePosixPath,
  resolveImportsForEntry,
  ROOT_CANDIDATES,
  type LoadedInstructionEntry,
  type LoadedProjectInstructions,
} from './instructions-loader';
import { byteLength, checkSignal, failure } from './internal';

const PATH_TOOLS = new Set(['read_file', 'edit_file', 'create_file', 'list_files', 'search']);
const MAX_RESULT_SAMPLE_PATHS = 16;

function extractPathsFromToolResult(toolName: string, content: string): string[] {
  if (toolName !== 'list_files' && toolName !== 'search') return [];
  try {
    const parsed = JSON.parse(content) as {
      ok?: unknown;
      data?: { paths?: unknown; matches?: unknown };
    };
    if (parsed?.ok !== true || !parsed.data || typeof parsed.data !== 'object') return [];
    const out: string[] = [];
    if (Array.isArray(parsed.data.paths)) {
      for (const item of parsed.data.paths) {
        if (typeof item === 'string') out.push(item);
        if (out.length >= MAX_RESULT_SAMPLE_PATHS) break;
      }
    } else if (Array.isArray(parsed.data.matches)) {
      for (const item of parsed.data.matches) {
        if (item && typeof item === 'object' && typeof (item as { path?: unknown }).path === 'string') {
          out.push((item as { path: string }).path);
        }
        if (out.length >= MAX_RESULT_SAMPLE_PATHS) break;
      }
    }
    return out;
  } catch {
    return [];
  }
}

export function createProjectInstructionsPlugin<C = undefined>(
  options: ProjectInstructionsOptions & {
    readonly cwd: string;
    readonly fileAccess?: FileAccess;
  },
): Plugin<C> {
  const fileAccess: FileAccess = options.fileAccess ?? 'workspace';
  const discoverNested = options.discoverNested ?? (options.file === undefined);
  const resolveImports = options.resolveImports ?? true;
  const staticId = `coding-instructions:${globalThis.crypto.randomUUID()}`;
  const dynamicId = `coding-scoped-instructions:${globalThis.crypto.randomUUID()}`;

  let loaded: LoadedProjectInstructions | undefined;
  let staticContent = '';
  let dynamicEntries: LoadedInstructionEntry[] = [];
  let dynamicContent = '';
  let used = false;

  const checkedDirs = new Set<string>();
  const budgetWarnedRules = new Set<string>();
  const pendingCalls = new Map<string, { name: string; path?: string }>();
  const keyOf = (p: string) => process.platform === 'win32' ? p.toLowerCase() : p;

  function emitSnapshot() {
    if (!loaded || !options.onSnapshot) return;
    try {
      options.onSnapshot(buildInstructionsSnapshot(loaded, dynamicEntries));
    } catch {
      // Observation callbacks must never break agent execution.
    }
  }

  function usedDynamicBytes(): number {
    return dynamicEntries.reduce((sum, entry) => sum + entry.bytes, 0);
  }

  async function activateForPaths(paths: readonly string[], signal?: AbortSignal): Promise<void> {
    if (!loaded || paths.length === 0) return;
    let changed = false;

    for (const rawPath of paths) {
      checkSignal(signal);
      const normalized = normalizePosixPath(rawPath, options.cwd);
      if (!normalized) continue;

      // 1. Activate matching dormant path-scoped rules.
      for (const rule of loaded.dormantRules) {
        if (rule.active || !rule.paths) continue;
        if (!matchesRulePaths(normalized, rule.paths)) continue;
        if (usedDynamicBytes() + rule.bytes > loaded.maxDynamicBytes) {
          const ruleKey = keyOf(rule.path);
          if (!budgetWarnedRules.has(ruleKey)) {
            budgetWarnedRules.add(ruleKey);
            loaded.diagnostics.push({
              severity: 'warning',
              code: 'RULE_BUDGET_EXCEEDED',
              path: rule.path,
              detail: `Skipped path-scoped rule (${rule.bytes} bytes); dynamic budget (${loaded.maxDynamicBytes} bytes) reached.`,
            });
            changed = true;
          }
          continue;
        }
        rule.active = true;
        rule.activatedBy = normalized;
        dynamicEntries.push(rule);
        changed = true;
        if (resolveImports) {
          await resolveImportsForEntry({
            cwd: options.cwd,
            importerPath: rule.path,
            content: rule.content,
            maxBytes: loaded.maxDynamicBytes,
            getUsedBytes: usedDynamicBytes,
            fileAccess,
            loadedPaths: loaded.loadedPaths,
            stack: new Set([keyOf(rule.path)]),
            depth: 0,
            diagnostics: loaded.diagnostics,
            out: dynamicEntries,
            signal,
          });
        }
      }

      // 2. Discover nested directory-scoped AGENTS.md / CLAUDE.md along ancestor directories.
      if (!discoverNested) continue;
      const dirs = ancestorDirectoriesForPath(normalized);
      for (const dir of dirs) {
        checkSignal(signal);
        const dirKey = keyOf(dir);
        if (checkedDirs.has(dirKey)) continue;
        checkedDirs.add(dirKey);

        for (const candidateName of ROOT_CANDIDATES) {
          const candidatePath = `${dir}/${candidateName}`;
          const candidateKey = keyOf(candidatePath);
          if (loaded.loadedPaths.has(candidateKey)) break;
          let snapshot;
          try {
            snapshot = await readFile(options.cwd, candidatePath, signal, loaded.maxDynamicBytes, 'workspace');
          } catch (error) {
            const code = (error as { code?: string })?.code;
            if (code === 'FILE_TOO_LARGE') {
              loaded.diagnostics.push({
                severity: 'warning',
                code: 'NESTED_BUDGET_EXCEEDED',
                path: candidatePath,
                detail: `Nested instruction file exceeds dynamic budget (${loaded.maxDynamicBytes} bytes).`,
              });
              changed = true;
              break;
            }
            // Directory segment may actually be a file (e.g., leaf file in path); ignore cleanly.
            continue;
          }
          if (!snapshot) continue;
          const trimmed = snapshot.content.trim();
          loaded.loadedPaths.add(candidateKey);
          if (!trimmed) break;
          const bytes = byteLength(trimmed);
          if (usedDynamicBytes() + bytes > loaded.maxDynamicBytes) {
            loaded.diagnostics.push({
              severity: 'warning',
              code: 'NESTED_BUDGET_EXCEEDED',
              path: snapshot.path,
              detail: `Skipped nested instructions (${bytes} bytes); dynamic budget (${loaded.maxDynamicBytes} bytes) reached.`,
            });
            changed = true;
            break;
          }
          const nestedEntry: LoadedInstructionEntry = {
            path: snapshot.path,
            kind: 'nested',
            content: trimmed,
            bytes,
            activatedBy: normalized,
            active: true,
          };
          dynamicEntries.push(nestedEntry);
          changed = true;
          if (resolveImports) {
            await resolveImportsForEntry({
              cwd: options.cwd,
              importerPath: snapshot.path,
              content: trimmed,
              maxBytes: loaded.maxDynamicBytes,
              getUsedBytes: usedDynamicBytes,
              fileAccess,
              loadedPaths: loaded.loadedPaths,
              stack: new Set([candidateKey]),
              depth: 0,
              diagnostics: loaded.diagnostics,
              out: dynamicEntries,
              signal,
            });
          }
          break;
        }
      }
    }

    if (changed) {
      dynamicContent = formatDynamicInstructionsMessage(dynamicEntries);
      emitSnapshot();
    }
  }

  return {
    id: 'coding/project-instructions',
    apiVersion: 1,
    setup(api) {
      if (used) throw failure('PLUGIN_ALREADY_USED');
      used = true;

      api.hook('beforeModel', messages => {
        if (!staticContent && !dynamicContent) return messages;
        const next: Message[] = staticContent
          ? [{ id: staticId, role: 'user', content: staticContent }, ...messages]
          : [...messages];
        if (dynamicContent) {
          next.push({ id: dynamicId, role: 'user', content: dynamicContent });
        }
        return next;
      });

      api.hook('authorizeTool', (call: ValidatedCall) => {
        if (PATH_TOOLS.has(call.name)) {
          const argPath = typeof call.arguments.path === 'string' ? call.arguments.path : undefined;
          pendingCalls.set(`${call.assistantId}:${call.callId}`, { name: call.name, path: argPath });
        }
        return { action: 'allow' as const };
      });

      api.hook('mapToolResult', async (result, ctx) => {
        const key = `${result.assistantId}:${result.callId}`;
        const pending = pendingCalls.get(key);
        pendingCalls.delete(key);
        if (!pending || result.execution !== 'succeeded') return result.content;

        const touched: string[] = [];
        if (pending.path && pending.path !== '.' && !pending.path.startsWith('context://')) touched.push(pending.path);
        for (const discovered of extractPathsFromToolResult(pending.name, result.content)) {
          touched.push(discovered);
        }
        if (touched.length > 0) {
          await activateForPaths(touched, ctx.signal);
        }
        return result.content;
      });

      api.observe(event => {
        if (event.type === 'run.end') pendingCalls.clear();
      });
    },
    async start(signal) {
      loaded = await loadProjectInstructions({
        ...options,
        fileAccess,
        strictRootLimit: true,
        signal,
      });
      staticContent = formatStaticInstructionsMessage(loaded.staticEntries);
      dynamicEntries = [];
      dynamicContent = '';
      checkedDirs.clear();
      budgetWarnedRules.clear();
      pendingCalls.clear();
      emitSnapshot();
    },
    dispose() {
      loaded = undefined;
      staticContent = '';
      dynamicEntries = [];
      dynamicContent = '';
      checkedDirs.clear();
      budgetWarnedRules.clear();
      pendingCalls.clear();
    },
  };
}
