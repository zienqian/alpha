import { readFile, stat } from 'node:fs/promises';
import type {
  HookDiagnostic,
  HookSourceSummary,
  LifecycleHookEvent,
  LifecycleHookRule,
  LifecycleHookSource,
  LoadHooksOptions,
  LoadHooksResult,
} from './contracts';

const VALID_EVENTS = new Set<LifecycleHookEvent>(['PreToolUse', 'PostToolUse', 'Stop']);
const MAX_COMMAND_BYTES = 16 * 1024;
const MAX_MATCHER_LENGTH = 256;
const MIN_TIMEOUT_MS = 100;
const MAX_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_FILE_BYTES = 128 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function compileRegexMatcher(pattern: string): RegExp | null {
  if (pattern.length < 2 || !pattern.startsWith('/') || !pattern.endsWith('/')) return null;
  const body = pattern.slice(1, -1);
  if (!body) return null;
  try {
    return new RegExp(body);
  } catch {
    return null;
  }
}

export function validateHookMatcher(matcher: string | undefined): string | undefined {
  if (matcher === undefined) return undefined;
  const trimmed = matcher.trim();
  if (!trimmed || trimmed === '*') return undefined;
  if (trimmed.length > MAX_MATCHER_LENGTH) return `Matcher exceeds ${MAX_MATCHER_LENGTH} characters.`;
  if (trimmed.includes('\0')) return 'Matcher must not contain NUL bytes.';
  if (trimmed.startsWith('/') && trimmed.endsWith('/')) {
    if (!compileRegexMatcher(trimmed)) return `Invalid regex matcher "${trimmed}".`;
    return undefined;
  }
  return undefined;
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
}

function matchGlobToken(token: string, toolName: string): boolean {
  if (token === '*') return true;
  if (!token.includes('*')) return token === toolName;
  const regex = new RegExp(`^${token.split('*').map(escapeRegExp).join('.*')}$`);
  return regex.test(toolName);
}

/** Match a hook's optional tool matcher against a tool name (exact, pipe-separated, glob `*`, or `/regex/`). */
export function matchesHookTool(matcher: string | undefined, toolName: string): boolean {
  if (matcher === undefined) return true;
  const trimmed = matcher.trim();
  if (!trimmed || trimmed === '*') return true;
  if (trimmed.startsWith('/') && trimmed.endsWith('/')) {
    const regex = compileRegexMatcher(trimmed);
    return regex ? regex.test(toolName) : false;
  }
  const tokens = trimmed.split('|').map(token => token.trim()).filter(Boolean);
  if (tokens.length === 0) return true;
  return tokens.some(token => matchGlobToken(token, toolName));
}

function parseTimeoutMs(
  entry: Record<string, unknown>,
  filePath: string,
  diagnostics: HookDiagnostic[],
): number | undefined {
  if (entry.timeoutMs !== undefined) {
    if (typeof entry.timeoutMs !== 'number' || !Number.isFinite(entry.timeoutMs)
      || entry.timeoutMs < MIN_TIMEOUT_MS || entry.timeoutMs > MAX_TIMEOUT_MS) {
      diagnostics.push({
        severity: 'warning',
        code: 'HOOK_INVALID_TIMEOUT',
        path: filePath,
        detail: `timeoutMs must be between ${MIN_TIMEOUT_MS} and ${MAX_TIMEOUT_MS}.`,
      });
      return undefined;
    }
    return Math.round(entry.timeoutMs);
  }
  if (entry.timeout !== undefined) {
    // Claude Code settings use `timeout` in seconds.
    if (typeof entry.timeout !== 'number' || !Number.isFinite(entry.timeout)
      || entry.timeout <= 0 || entry.timeout * 1000 > MAX_TIMEOUT_MS) {
      diagnostics.push({
        severity: 'warning',
        code: 'HOOK_INVALID_TIMEOUT',
        path: filePath,
        detail: `timeout (seconds) must be > 0 and <= ${MAX_TIMEOUT_MS / 1000}.`,
      });
      return undefined;
    }
    return Math.max(MIN_TIMEOUT_MS, Math.round(entry.timeout * 1000));
  }
  return undefined;
}

function parseRuleEntry(
  event: LifecycleHookEvent,
  entry: Record<string, unknown>,
  inheritedMatcher: string | undefined,
  filePath: string,
  source: LifecycleHookSource,
  index: number,
  diagnostics: HookDiagnostic[],
): LifecycleHookRule | undefined {
  if (entry.type !== undefined && entry.type !== 'command') {
    diagnostics.push({
      severity: 'warning',
      code: 'HOOK_UNSUPPORTED_TYPE',
      path: filePath,
      detail: `Unsupported hook type "${String(entry.type)}" for ${event}. Only "command" hooks are supported.`,
    });
    return undefined;
  }
  const command = typeof entry.command === 'string' ? entry.command.trim() : '';
  if (!command || command.includes('\0') || Buffer.byteLength(command, 'utf8') > MAX_COMMAND_BYTES) {
    diagnostics.push({
      severity: 'error',
      code: 'HOOK_INVALID_COMMAND',
      path: filePath,
      detail: `${event} hook #${index + 1} has an empty or invalid command.`,
    });
    return undefined;
  }
  const rawMatcher = entry.matcher !== undefined ? entry.matcher : inheritedMatcher;
  if (rawMatcher !== undefined && typeof rawMatcher !== 'string') {
    diagnostics.push({
      severity: 'error',
      code: 'HOOK_INVALID_MATCHER',
      path: filePath,
      detail: `${event} hook #${index + 1} matcher must be a string.`,
    });
    return undefined;
  }
  const matcherError = validateHookMatcher(rawMatcher);
  if (matcherError) {
    diagnostics.push({
      severity: 'error',
      code: 'HOOK_INVALID_MATCHER',
      path: filePath,
      detail: `${event} hook #${index + 1}: ${matcherError}`,
    });
    return undefined;
  }
  const timeoutMs = parseTimeoutMs(entry, filePath, diagnostics);
  const id = typeof entry.id === 'string' && entry.id.trim() ? entry.id.trim().slice(0, 64) : undefined;
  const failClosed = typeof entry.failClosed === 'boolean' ? entry.failClosed : undefined;
  const matcher = rawMatcher?.trim() || undefined;
  return Object.freeze({
    ...(id ? { id } : {}),
    event,
    ...(matcher && event !== 'Stop' ? { matcher } : {}),
    command,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(failClosed !== undefined ? { failClosed } : {}),
    source,
  });
}

function isLifecycleHookEvent(value: unknown): value is LifecycleHookEvent {
  return typeof value === 'string' && VALID_EVENTS.has(value as LifecycleHookEvent);
}

/**
 * Parse a hooks configuration object. Supports both:
 * 1) Claude Code grouped format: `{ hooks: { PreToolUse: [{ matcher?, hooks: [{ type: "command", command }] }] } }`
 * 2) Direct event map or flat array: `{ hooks: { PostToolUse: [{ matcher?, command }] } }` or `{ hooks: [{ event, command }] }`
 */
export function parseHooksConfig(
  raw: unknown,
  filePath: string,
  source: LifecycleHookSource = 'user',
): { readonly hooks: readonly LifecycleHookRule[]; readonly diagnostics: readonly HookDiagnostic[] } {
  const hooks: LifecycleHookRule[] = [];
  const diagnostics: HookDiagnostic[] = [];

  const root = Array.isArray(raw)
    ? raw
    : isRecord(raw) && raw.hooks !== undefined
      ? raw.hooks
      : isRecord(raw) && (raw.PreToolUse !== undefined || raw.PostToolUse !== undefined || raw.Stop !== undefined)
        ? raw
        : undefined;

  if (root === undefined) {
    diagnostics.push({
      severity: 'error',
      code: 'HOOK_INVALID_SCHEMA',
      path: filePath,
      detail: 'Expected an object with a "hooks" map or array.',
    });
    return { hooks, diagnostics };
  }

  if (Array.isArray(root)) {
    root.forEach((item, index) => {
      if (!isRecord(item) || !isLifecycleHookEvent(item.event)) {
        diagnostics.push({
          severity: 'error',
          code: 'HOOK_INVALID_EVENT',
          path: filePath,
          detail: `Hook entry #${index + 1} must specify event PreToolUse, PostToolUse, or Stop.`,
        });
        return;
      }
      const rule = parseRuleEntry(item.event, item, undefined, filePath, source, index, diagnostics);
      if (rule) hooks.push(rule);
    });
    return { hooks, diagnostics };
  }

  if (!isRecord(root)) {
    diagnostics.push({
      severity: 'error',
      code: 'HOOK_INVALID_SCHEMA',
      path: filePath,
      detail: '"hooks" must be an object keyed by event name or an array of hook rules.',
    });
    return { hooks, diagnostics };
  }

  for (const [eventKey, entries] of Object.entries(root)) {
    if (!isLifecycleHookEvent(eventKey)) {
      diagnostics.push({
        severity: 'warning',
        code: 'HOOK_UNKNOWN_EVENT',
        path: filePath,
        detail: `Ignored unsupported hook event "${eventKey}". Supported events: PreToolUse, PostToolUse, Stop.`,
      });
      continue;
    }
    if (!Array.isArray(entries)) {
      diagnostics.push({
        severity: 'error',
        code: 'HOOK_INVALID_SCHEMA',
        path: filePath,
        detail: `Event "${eventKey}" must be an array of hook definitions.`,
      });
      continue;
    }
    entries.forEach((entry, index) => {
      if (!isRecord(entry)) {
        diagnostics.push({
          severity: 'error',
          code: 'HOOK_INVALID_SCHEMA',
          path: filePath,
          detail: `${eventKey} entry #${index + 1} must be an object.`,
        });
        return;
      }
      if (Array.isArray(entry.hooks)) {
        const groupMatcher = typeof entry.matcher === 'string' ? entry.matcher : undefined;
        if (entry.matcher !== undefined && typeof entry.matcher !== 'string') {
          diagnostics.push({
            severity: 'error',
            code: 'HOOK_INVALID_MATCHER',
            path: filePath,
            detail: `${eventKey} group #${index + 1} matcher must be a string.`,
          });
          return;
        }
        entry.hooks.forEach((nested, nestedIndex) => {
          if (!isRecord(nested)) {
            diagnostics.push({
              severity: 'error',
              code: 'HOOK_INVALID_SCHEMA',
              path: filePath,
              detail: `${eventKey} group #${index + 1} hook #${nestedIndex + 1} must be an object.`,
            });
            return;
          }
          const rule = parseRuleEntry(eventKey, nested, groupMatcher, filePath, source, nestedIndex, diagnostics);
          if (rule) hooks.push(rule);
        });
        return;
      }
      const rule = parseRuleEntry(eventKey, entry, undefined, filePath, source, index, diagnostics);
      if (rule) hooks.push(rule);
    });
  }

  return { hooks, diagnostics };
}

/**
 * Load lifecycle hooks from explicit trusted source files.
 * Untrusted project hook files are detected and reported as warnings without being loaded.
 */
export async function loadHooks(options: LoadHooksOptions): Promise<LoadHooksResult> {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_FILE_BYTES;
  const hooks: LifecycleHookRule[] = [];
  const diagnostics: HookDiagnostic[] = [];
  const sources: HookSourceSummary[] = [];

  for (const root of options.roots) {
    let fileStat;
    try {
      fileStat = await stat(root.path);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        sources.push({ path: root.path, source: root.source, trusted: root.trusted, exists: false, loaded: 0 });
        continue;
      }
      diagnostics.push({
        severity: 'error',
        code: 'HOOK_READ_FAILED',
        path: root.path,
        detail: error instanceof Error ? error.message : String(error),
      });
      sources.push({ path: root.path, source: root.source, trusted: root.trusted, exists: false, loaded: 0 });
      continue;
    }

    if (!fileStat.isFile()) {
      sources.push({ path: root.path, source: root.source, trusted: root.trusted, exists: false, loaded: 0 });
      continue;
    }

    if (!root.trusted) {
      diagnostics.push({
        severity: 'warning',
        code: 'HOOK_UNTRUSTED_PROJECT',
        path: root.path,
        detail: 'Project hooks require an exact trustedProjects entry in ~/.alphacode/config.yaml.',
      });
      sources.push({ path: root.path, source: root.source, trusted: false, exists: true, loaded: 0 });
      continue;
    }

    if (fileStat.size > maxBytes) {
      diagnostics.push({
        severity: 'error',
        code: 'HOOK_FILE_TOO_LARGE',
        path: root.path,
        detail: `Hook configuration exceeds ${maxBytes} bytes.`,
      });
      sources.push({ path: root.path, source: root.source, trusted: true, exists: true, loaded: 0 });
      continue;
    }

    let rawText: string;
    try {
      rawText = await readFile(root.path, 'utf8');
    } catch (error) {
      diagnostics.push({
        severity: 'error',
        code: 'HOOK_READ_FAILED',
        path: root.path,
        detail: error instanceof Error ? error.message : String(error),
      });
      sources.push({ path: root.path, source: root.source, trusted: true, exists: true, loaded: 0 });
      continue;
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawText);
    } catch (error) {
      diagnostics.push({
        severity: 'error',
        code: 'HOOK_INVALID_JSON',
        path: root.path,
        detail: error instanceof Error ? error.message : 'Invalid JSON.',
      });
      sources.push({ path: root.path, source: root.source, trusted: true, exists: true, loaded: 0 });
      continue;
    }

    const parsed = parseHooksConfig(parsedJson, root.path, root.source);
    hooks.push(...parsed.hooks);
    diagnostics.push(...parsed.diagnostics);
    sources.push({
      path: root.path,
      source: root.source,
      trusted: true,
      exists: true,
      loaded: parsed.hooks.length,
    });
  }

  return { hooks, diagnostics, sources };
}
