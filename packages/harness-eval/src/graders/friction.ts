import type { FrictionMetrics, NormalizedToolEvent } from '../contracts';

function normalizePath(path?: string): string | undefined {
  if (!path) return undefined;
  return path.replaceAll('\\', '/').replace(/^\.\//, '').toLowerCase();
}

function classifyShellFallback(command: string): 'search' | 'mkdir' | 'read' | 'edit' | undefined {
  const cmd = command.trim();
  if (!cmd) return undefined;
  // Ignore standard build/test/git commands
  if (/^(bun|npm|pnpm|yarn|node|tsc|git|pytest|cargo|go)\b/i.test(cmd)) return undefined;
  if (/(^|[;&|]\s*)(rg|grep|egrep|fgrep|findstr|Select-String)\b/i.test(cmd)) return 'search';
  if (/(^|[;&|]\s*)(mkdir|md|New-Item\s+.*Directory)\b/i.test(cmd)) return 'mkdir';
  if (/(^|[;&|]\s*)(sed\s+-i|perl\s+-pi|Set-Content|Out-File)\b/i.test(cmd)) return 'edit';
  if (/(^|[;&|]\s*)(cat|head|tail|Get-Content|type)\s+/i.test(cmd)) return 'read';
  return undefined;
}

export function analyzeFriction(events: readonly NormalizedToolEvent[]): FrictionMetrics {
  let readCalls = 0;
  let editCalls = 0;
  let createCalls = 0;
  let searchCalls = 0;
  let commandCalls = 0;
  let contextCalls = 0;
  let redundantReads = 0;
  let postCommandRereads = 0;
  let toolErrors = 0;
  let loopGuardBlocks = 0;
  let repeatedFailingCalls = 0;
  let errorRecoveryTurns = 0;
  const errorCodeCounts: Record<string, number> = {};
  const shellFallbacks: { category: 'search' | 'mkdir' | 'read' | 'edit'; command: string }[] = [];

  // Track previously read ranges per file so reading disjoint line slices (pagination) is not miscounted as redundant.
  const seenFiles = new Map<string, { state: 'fresh' | 'self_edited' | 'after_command'; ranges: { startLine: number; endLine: number }[] }>();
  let previousErrored = false;
  let lastFailedSignature: string | undefined;

  const overlaps = (
    existing: readonly { startLine: number; endLine: number }[],
    next?: { startLine: number; endLine: number },
  ): boolean => {
    if (!next || existing.length === 0) return true;
    return existing.some(r => r.startLine <= next.endLine && next.startLine <= r.endLine);
  };

  for (const event of events) {
    const pathKey = normalizePath(event.targetPath);
    const callSignature = `${event.kind}:${pathKey ?? ''}:${(event.command ?? '').trim()}`;

    if (event.status === 'error' || event.status === 'denied') {
      toolErrors++;
      const code = event.errorCode ?? (event.status === 'denied' ? 'DENIED' : 'UNKNOWN_ERROR');
      errorCodeCounts[code] = (errorCodeCounts[code] ?? 0) + 1;
      if (code === 'LOOP_GUARD_BLOCKED') loopGuardBlocks++;
      if (lastFailedSignature === callSignature) {
        repeatedFailingCalls++;
      } else {
        lastFailedSignature = callSignature;
      }
      if (!previousErrored) errorRecoveryTurns++;
      previousErrored = true;
    } else {
      previousErrored = false;
      lastFailedSignature = undefined;
    }

    switch (event.kind) {
      case 'read': {
        readCalls++;
        if (pathKey && event.status === 'ok') {
          const prev = seenFiles.get(pathKey);
          if (prev && overlaps(prev.ranges, event.readRange)) {
            if (prev.state === 'fresh' || prev.state === 'self_edited') {
              redundantReads++;
            } else if (prev.state === 'after_command') {
              redundantReads++;
              postCommandRereads++;
            }
          }
          const ranges = prev ? [...prev.ranges] : [];
          if (event.readRange) ranges.push(event.readRange);
          seenFiles.set(pathKey, { state: 'fresh', ranges });
        }
        break;
      }
      case 'edit': {
        editCalls++;
        if (pathKey && event.status === 'ok') {
          const prev = seenFiles.get(pathKey);
          seenFiles.set(pathKey, { state: 'self_edited', ranges: prev?.ranges ?? [] });
        }
        break;
      }
      case 'create': {
        createCalls++;
        if (pathKey && event.status === 'ok') {
          seenFiles.set(pathKey, { state: 'self_edited', ranges: [] });
        }
        break;
      }
      case 'search':
      case 'list': {
        searchCalls++;
        break;
      }
      case 'context': {
        contextCalls++;
        break;
      }
      case 'command': {
        commandCalls++;
        if (event.command) {
          const fallback = classifyShellFallback(event.command);
          if (fallback) shellFallbacks.push({ category: fallback, command: event.command });
        }
        for (const [file, info] of seenFiles) {
          seenFiles.set(file, { state: 'after_command', ranges: info.ranges });
        }
        break;
      }
      default:
        break;
    }
  }

  return {
    totalToolCalls: events.length,
    readCalls,
    editCalls,
    createCalls,
    searchCalls,
    commandCalls,
    contextCalls,
    redundantReads,
    postCommandRereads,
    toolErrors,
    loopGuardBlocks,
    repeatedFailingCalls,
    errorCodeCounts,
    shellFallbacks,
    errorRecoveryTurns,
  };
}
