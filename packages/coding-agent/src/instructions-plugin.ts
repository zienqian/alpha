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

  interface AnchoredDynamicChunk {
    readonly id: string;
    readonly afterAssistantId?: string;
    readonly content: string;
  }

  let loaded: LoadedProjectInstructions | undefined;
  let staticContent = '';
  let dynamicEntries: LoadedInstructionEntry[] = [];
  let pendingDynamicEntries: LoadedInstructionEntry[] = [];
  let pendingAfterAssistantId: string | undefined;
  let anchoredChunks: AnchoredDynamicChunk[] = [];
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

  async function activateForPaths(paths: readonly string[], assistantId: string, signal?: AbortSignal): Promise<void> {
    if (!loaded || paths.length === 0) return;
    let changed = false;
    const newlyActivated: LoadedInstructionEntry[] = [];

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
        const startCount = dynamicEntries.length;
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
        for (let idx = startCount; idx < dynamicEntries.length; idx++) {
          newlyActivated.push(dynamicEntries[idx]);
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
          const startCount = dynamicEntries.length;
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
          for (let idx = startCount; idx < dynamicEntries.length; idx++) {
            newlyActivated.push(dynamicEntries[idx]);
          }
          break;
        }
      }
    }

    if (newlyActivated.length > 0) {
      pendingDynamicEntries.push(...newlyActivated);
      pendingAfterAssistantId = assistantId;
    }
    if (changed) {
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
        if (pendingDynamicEntries.length > 0) {
          const content = formatDynamicInstructionsMessage(pendingDynamicEntries);
          if (content) {
            anchoredChunks.push({
              id: `coding-scoped-instructions:${globalThis.crypto.randomUUID()}`,
              afterAssistantId: pendingAfterAssistantId,
              content,
            });
          }
          pendingDynamicEntries = [];
          pendingAfterAssistantId = undefined;
        }
        if (!staticContent && anchoredChunks.length === 0) return messages;

        // Anchor each dynamic chunk immediately after its triggering assistant's final
        // toolResult so tool batches stay contiguous and prior turns remain byte-stable for prompt caching.
        const lastToolResultIndexByAssistant = new Map<string, number>();
        for (let i = 0; i < messages.length; i++) {
          const msg = messages[i];
          if (msg.role === 'toolResult') {
            lastToolResultIndexByAssistant.set(msg.assistantId, i);
          }
        }

        const headChunks: Message[] = [];
        const chunksAfterIndex = new Map<number, Message[]>();
        for (const chunk of anchoredChunks) {
          const anchorIdx = chunk.afterAssistantId !== undefined
            ? lastToolResultIndexByAssistant.get(chunk.afterAssistantId)
            : undefined;
          const message: Message = { id: chunk.id, role: 'user', content: chunk.content };
          if (anchorIdx !== undefined) {
            const list = chunksAfterIndex.get(anchorIdx);
            if (list) list.push(message);
            else chunksAfterIndex.set(anchorIdx, [message]);
          } else {
            headChunks.push(message);
          }
        }

        const next: Message[] = [];
        if (staticContent) {
          next.push({ id: staticId, role: 'user', content: staticContent });
        }
        if (headChunks.length > 0) {
          next.push(...headChunks);
        }
        for (let i = 0; i < messages.length; i++) {
          next.push(messages[i]);
          const anchored = chunksAfterIndex.get(i);
          if (anchored) next.push(...anchored);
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
          await activateForPaths(touched, result.assistantId, ctx.signal);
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
      pendingDynamicEntries = [];
      pendingAfterAssistantId = undefined;
      anchoredChunks = [];
      checkedDirs.clear();
      budgetWarnedRules.clear();
      pendingCalls.clear();
      emitSnapshot();
    },
    dispose() {
      loaded = undefined;
      staticContent = '';
      dynamicEntries = [];
      pendingDynamicEntries = [];
      pendingAfterAssistantId = undefined;
      anchoredChunks = [];
      checkedDirs.clear();
      budgetWarnedRules.clear();
      pendingCalls.clear();
    },
  };
}
