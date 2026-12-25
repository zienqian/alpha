import type { Message, ModelContextRequest, ModelToolResultReference, ToolResultMessage } from '@alpha/adk/core';

export interface MicroPruneOptions {
  /** Enable zero-cost historical tool-result microcompaction. Defaults to true unless auto is false. */
  readonly enabled?: boolean;
  /** Start pruning old large tool results when projected tokens reach this ratio of inputBudget. Default: 0.6. */
  readonly triggerRatio?: number;
  /** Stop pruning once projected tokens reach or fall below this ratio of inputBudget. Default: 0.5. */
  readonly targetRatio?: number;
  /** Minimum UTF-8 byte length of a toolResult before it can be pruned. Default: 1024. */
  readonly minBytes?: number;
  /** Keep the most recent N tool results verbatim in normal auto mode. Default: 4. */
  readonly keepRecentToolResults?: number;
  /** Maximum single-line preview label length (16..512). Default: 180. */
  readonly maxPreviewChars?: number;
}

export interface ResolvedMicroPruneConfig {
  readonly enabled: boolean;
  readonly triggerRatio: number;
  readonly targetRatio: number;
  readonly minBytes: number;
  readonly keepRecentToolResults: number;
  readonly maxPreviewChars: number;
}

export interface StickyPrunedEntry {
  readonly content: string;
  readonly ref: ModelToolResultReference;
}

export interface MicroPruneSelection {
  readonly references: readonly ModelToolResultReference[];
  readonly nextSticky: ReadonlyMap<string, StickyPrunedEntry>;
  readonly newlyPrunedCount: number;
  readonly beforeTokens: number;
  readonly afterTokens: number;
}

const encoder = new TextEncoder();
const fail = (code: string): never => { throw Object.assign(new Error(code), { code }); };

function estimatePlaceholderBytes(reference: string, preview?: string): number {
  return utf8Bytes(preview
    ? `[Cleared tool result (${preview}). Use read_context with ${reference} to inspect exact content.]`
    : `[Cleared tool result: ${reference}]`);
}

function utf8Bytes(text: string): number {
  return encoder.encode(text).length;
}

function formatByteSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

function sanitizeInline(text: string, maxChars: number): string {
  const cleaned = text.replace(/[\p{Cc}\p{Cs}]+/gu, ' ').replace(/\s+/g, ' ').trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

export function resolveMicroPruneConfig(
  option: boolean | MicroPruneOptions | undefined,
  auto: boolean | undefined,
): ResolvedMicroPruneConfig {
  if (option === false) {
    return { enabled: false, triggerRatio: 0.6, targetRatio: 0.5, minBytes: 1024, keepRecentToolResults: 4, maxPreviewChars: 180 };
  }
  const obj = typeof option === 'object' && option !== null ? option : {};
  const enabled = obj.enabled ?? (option === true ? true : auto !== false);
  const triggerRatio = obj.triggerRatio ?? 0.6;
  const targetRatio = obj.targetRatio ?? Math.min(0.5, triggerRatio);
  const minBytes = obj.minBytes ?? 1024;
  const keepRecentToolResults = obj.keepRecentToolResults ?? 4;
  const maxPreviewChars = obj.maxPreviewChars ?? 180;

  if (
    typeof enabled !== 'boolean'
    || typeof triggerRatio !== 'number' || !Number.isFinite(triggerRatio) || triggerRatio <= 0 || triggerRatio > 1
    || typeof targetRatio !== 'number' || !Number.isFinite(targetRatio) || targetRatio <= 0 || targetRatio > triggerRatio
    || !Number.isSafeInteger(minBytes) || minBytes <= 0
    || !Number.isSafeInteger(keepRecentToolResults) || keepRecentToolResults < 0
    || !Number.isSafeInteger(maxPreviewChars) || maxPreviewChars < 16 || maxPreviewChars > 512
  ) {
    return fail('CONTEXT_CONFIG_INVALID');
  }

  return { enabled, triggerRatio, targetRatio, minBytes, keepRecentToolResults, maxPreviewChars };
}

export function buildToolNameIndex(messages: readonly Message[]): ReadonlyMap<string, string> {
  const index = new Map<string, string>();
  for (const message of messages) {
    if (message.role !== 'assistant') continue;
    for (const call of message.toolCalls) {
      index.set(`${message.id}:${call.id}`, call.name);
    }
  }
  return index;
}

export function summarizeToolResultPreview(
  message: ToolResultMessage,
  toolName: string | undefined,
  maxChars = 180,
): string {
  const bytes = utf8Bytes(message.content);
  const sizeLabel = formatByteSize(bytes);
  const label = toolName ? sanitizeInline(toolName, 48) : 'tool';

  try {
    const parsed = JSON.parse(message.content) as Record<string, unknown>;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      if (parsed.ok === false && parsed.error && typeof parsed.error === 'object') {
        const code = typeof (parsed.error as Record<string, unknown>).code === 'string'
          ? (parsed.error as Record<string, unknown>).code as string
          : message.execution;
        return sanitizeInline(`${label} error=${code}, ${sizeLabel}`, maxChars);
      }
      if (parsed.ok === true && parsed.data && typeof parsed.data === 'object' && !Array.isArray(parsed.data)) {
        const data = parsed.data as Record<string, unknown>;
        const parts: string[] = [label];
        if (typeof data.path === 'string' && data.path.trim()) {
          parts.push(sanitizeInline(data.path, 64));
        }
        if (typeof data.exitCode === 'number' && Number.isFinite(data.exitCode)) {
          parts.push(`exit=${data.exitCode}`);
        }
        if (Array.isArray(data.matches)) {
          parts.push(`${data.matches.length} matches`);
        } else if (Array.isArray(data.files)) {
          parts.push(`${data.files.length} files`);
        } else if (Array.isArray(data.entries)) {
          parts.push(`${data.entries.length} entries`);
        }
        parts.push(sizeLabel);
        if (
          (data.artifact && typeof data.artifact === 'object')
          || (data.artifacts && typeof data.artifacts === 'object')
        ) {
          parts.push('artifact saved');
        }
        return sanitizeInline(parts.join(', '), maxChars);
      }
    }
  } catch {
    // Plain-text or non-envelope tool output falls back to byte/line metadata.
  }

  const lineCount = message.content.length === 0 ? 0 : message.content.split('\n').length;
  const statusPart = message.execution === 'succeeded' ? '' : ` ${message.execution}`;
  const linePart = lineCount > 1 ? `, ${lineCount} lines` : '';
  return sanitizeInline(`${label}${statusPart}, ${sizeLabel}${linePart}`, maxChars);
}

export async function selectMicroPrunedToolResults(params: {
  readonly history: readonly Message[];
  readonly covered: number;
  readonly protectedIds: ReadonlySet<string>;
  readonly stickyPruned: ReadonlyMap<string, StickyPrunedEntry>;
  readonly config: ResolvedMicroPruneConfig;
  readonly mode: ModelContextRequest['mode'];
  readonly inputBudget: number;
  readonly estimateWith: (references: readonly ModelToolResultReference[]) => number;
  readonly referenceFor: (message: ToolResultMessage) => Promise<string>;
  readonly signal: AbortSignal;
}): Promise<MicroPruneSelection> {
  const { history, covered, protectedIds, stickyPruned, config, mode, inputBudget, estimateWith, referenceFor, signal } = params;
  signal.throwIfAborted();

  const retained = history.slice(covered);
  const toolResults = retained.filter((message): message is ToolResultMessage => message.role === 'toolResult');
  const toolNames = buildToolNameIndex(retained);
  const recentStart = Math.max(0, toolResults.length - config.keepRecentToolResults);
  const recentIds = new Set(toolResults.slice(recentStart).map(message => message.id));

  const nextSticky = new Map<string, StickyPrunedEntry>();
  const selected: ModelToolResultReference[] = [];
  const selectedIds = new Set<string>();

  // Preserve previously micro-pruned results monotonically for prompt-cache prefix stability.
  for (const message of toolResults) {
    if (protectedIds.has(message.id)) continue;
    const existing = stickyPruned.get(message.id);
    if (!existing || existing.content !== message.content) continue;
    if (mode !== 'emergency' && recentIds.has(message.id)) continue;
    nextSticky.set(message.id, existing);
    selected.push(existing.ref);
    selectedIds.add(message.id);
  }

  const beforeTokens = estimateWith(selected);
  if (!config.enabled || mode === 'manual') {
    return { references: selected, nextSticky, newlyPrunedCount: 0, beforeTokens, afterTokens: beforeTokens };
  }

  const triggerTokens = mode === 'emergency' ? 0 : inputBudget * config.triggerRatio;
  if (beforeTokens < triggerTokens) {
    return { references: selected, nextSticky, newlyPrunedCount: 0, beforeTokens, afterTokens: beforeTokens };
  }

  // In emergency mode the provider already rejected the payload as too long even if our local
  // estimate looks below inputBudget, so target a meaningful reduction relative to beforeTokens.
  const targetTokens = mode === 'emergency'
    ? Math.min(inputBudget * 0.5, Math.floor(beforeTokens * 0.65))
    : inputBudget * config.targetRatio;
  let afterTokens = beforeTokens;
  let newlyPrunedCount = 0;

  async function tryPruneCandidates(candidates: readonly ToolResultMessage[], stopAtTokens: number): Promise<void> {
    for (const message of candidates) {
      if (afterTokens <= stopAtTokens) break;
      signal.throwIfAborted();
      if (protectedIds.has(message.id) || selectedIds.has(message.id)) continue;
      const originalBytes = utf8Bytes(message.content);
      if (originalBytes < config.minBytes) continue;

      const reference = await referenceFor(message);
      signal.throwIfAborted();
      const toolName = toolNames.get(`${message.assistantId}:${message.callId}`);
      const preview = summarizeToolResultPreview(message, toolName, config.maxPreviewChars);
      const placeholderBytes = estimatePlaceholderBytes(reference, preview);
      if (placeholderBytes >= originalBytes) continue;

      const ref: ModelToolResultReference = { messageId: message.id, reference, preview };
      selected.push(ref);
      selectedIds.add(message.id);
      nextSticky.set(message.id, { content: message.content, ref });
      newlyPrunedCount++;
      afterTokens = estimateWith(selected);
    }
  }

  // Pass 1: oldest-first outside the recent verbatim window.
  const olderCandidates = toolResults.filter(message => !recentIds.has(message.id));
  await tryPruneCandidates(olderCandidates, targetTokens);

  // Pass 2 (emergency only): if still over target or no reduction yet, relax the soft recent window
  // while still strictly honoring kernel protectedIds (which pins the latest complete tool batch).
  if (mode === 'emergency' && (afterTokens > inputBudget || newlyPrunedCount === 0)) {
    const recentCandidates = toolResults.filter(message => recentIds.has(message.id));
    await tryPruneCandidates(recentCandidates, Math.min(targetTokens, inputBudget));
  }

  return { references: selected, nextSticky, newlyPrunedCount, beforeTokens, afterTokens };
}
