import type { JsonObject } from '@alpha/adk/core';
import type {
  AggregateEditMatchStrategy,
  ApplyEditsResult,
  EditMatchStrategy,
  EditNearestMatch,
  EditOperation,
} from '../contracts';
import { byteLength, clip, failure } from '../internal';

interface IndexedLine {
  readonly line: string;
  readonly eol: string;
  readonly start: number;
  readonly end: number;
  readonly fullEnd: number;
  readonly lineNumber: number;
}

interface RangeMatch {
  readonly start: number;
  readonly end: number;
  readonly lineNumber: number;
  readonly matchedBaseIndent?: string;
}

export interface ApplySingleEditResult {
  readonly content: string;
  readonly replacements: number;
  readonly strategy: EditMatchStrategy;
}

export interface UnifiedDiffResult {
  readonly diff: string;
  readonly truncated: boolean;
}

const MAX_REPORTED_LINES = 10;
const MAX_NEAREST_SCAN_LINES = 5000;
const MAX_LCS_CELLS = 250_000;

function lineNumberAt(text: string, offset: number): number {
  let line = 1;
  const limit = Math.min(offset, text.length);
  for (let i = 0; i < limit; i++) {
    if (text.charCodeAt(i) === 10) line++;
  }
  return line;
}

function splitLinesWithEol(text: string): IndexedLine[] {
  const lines: IndexedLine[] = [];
  let start = 0;
  let lineNumber = 1;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    if (ch === 10) {
      const hasCr = i > start && text.charCodeAt(i - 1) === 13;
      const end = hasCr ? i - 1 : i;
      const eol = hasCr ? '\r\n' : '\n';
      lines.push({ line: text.slice(start, end), eol, start, end, fullEnd: i + 1, lineNumber });
      start = i + 1;
      lineNumber++;
    }
  }
  if (start < text.length || lines.length === 0) {
    lines.push({ line: text.slice(start), eol: '', start, end: text.length, fullEnd: text.length, lineNumber });
  }
  return lines;
}

function detectDominantEol(text: string): '\r\n' | '\n' {
  let crlf = 0;
  let lfOnly = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      if (i > 0 && text.charCodeAt(i - 1) === 13) crlf++;
      else lfOnly++;
    }
  }
  return crlf > 0 && crlf >= lfOnly ? '\r\n' : '\n';
}

function normalizeEol(text: string, eol: '\r\n' | '\n'): string {
  const lf = text.replaceAll('\r\n', '\n');
  return eol === '\r\n' ? lf.replaceAll('\n', '\r\n') : lf;
}

function leadingWhitespace(line: string): string {
  let i = 0;
  while (i < line.length && (line.charCodeAt(i) === 32 || line.charCodeAt(i) === 9)) i++;
  return line.slice(0, i);
}

function commonIndentPrefix(lines: readonly string[]): string | undefined {
  let prefix: string | undefined;
  for (const line of lines) {
    if (line.trim().length === 0) continue;
    const indent = leadingWhitespace(line);
    if (prefix === undefined) {
      prefix = indent;
    } else {
      let common = 0;
      const max = Math.min(prefix.length, indent.length);
      while (common < max && prefix.charCodeAt(common) === indent.charCodeAt(common)) common++;
      prefix = prefix.slice(0, common);
    }
    if (prefix.length === 0) return '';
  }
  return prefix;
}

function stripIndentPrefix(line: string, prefix: string): string {
  if (!prefix || line.trim().length === 0) return line.trim().length === 0 ? '' : line;
  return line.startsWith(prefix) ? line.slice(prefix.length) : line;
}

function reindentReplacement(
  newText: string,
  oldBaseIndent: string,
  matchedBaseIndent: string,
  eol: '\r\n' | '\n',
): string {
  const lf = newText.replaceAll('\r\n', '\n');
  const trailingNewline = lf.endsWith('\n');
  const rawLines = trailingNewline ? lf.slice(0, -1).split('\n') : lf.split('\n');
  const nonEmptyNewLines = rawLines.filter(line => line.trim().length > 0);
  const stripPrefix = nonEmptyNewLines.length > 0 && nonEmptyNewLines.every(line => line.startsWith(oldBaseIndent))
    ? oldBaseIndent
    : (commonIndentPrefix(rawLines) ?? '');
  const adjusted = rawLines.map(line => {
    if (line.trim().length === 0) return '';
    const stripped = stripIndentPrefix(line, stripPrefix);
    return `${matchedBaseIndent}${stripped}`;
  });
  const joined = adjusted.join(eol);
  return trailingNewline ? `${joined}${eol}` : joined;
}

function collectSubstringLines(content: string, needle: string): { matchCount: number; lineNumbers: number[] } {
  const lineNumbers: number[] = [];
  let matchCount = 0;
  let pos = 0;
  while (pos <= content.length) {
    const idx = content.indexOf(needle, pos);
    if (idx < 0) break;
    matchCount++;
    if (lineNumbers.length < MAX_REPORTED_LINES) {
      lineNumbers.push(lineNumberAt(content, idx));
    }
    pos = idx + Math.max(1, needle.length);
  }
  return { matchCount, lineNumbers };
}

function uniqueErrorDetail(matchCount: number, lineNumbers: readonly number[]): JsonObject {
  return {
    matchCount,
    lineNumbers: [...lineNumbers],
    hint: 'Include more surrounding lines to make oldText unique, or set replaceAll: true to replace every occurrence.',
  };
}

function applyExactOrCrlf(
  content: string,
  needle: string,
  replacement: string,
  replaceAll: boolean,
  strategy: 'exact' | 'crlf',
): ApplySingleEditResult | undefined {
  const first = content.indexOf(needle);
  if (first < 0) return undefined;
  if (replaceAll) {
    const parts = content.split(needle);
    return {
      content: parts.join(replacement),
      replacements: parts.length - 1,
      strategy,
    };
  }
  if (content.indexOf(needle, first + 1) >= 0) {
    const { matchCount, lineNumbers } = collectSubstringLines(content, needle);
    throw failure('TEXT_NOT_UNIQUE', uniqueErrorDetail(matchCount, lineNumbers));
  }
  return {
    content: content.slice(0, first) + replacement + content.slice(first + needle.length),
    replacements: 1,
    strategy,
  };
}

function findLineTrimmedMatches(
  fileLines: readonly IndexedLine[],
  targetLines: readonly string[],
  hasTrailingNewline: boolean,
): RangeMatch[] {
  const k = targetLines.length;
  const trimmedTargets = targetLines.map(line => line.trimEnd());
  if (!trimmedTargets.some(line => line.trim().length > 0)) return [];
  const matches: RangeMatch[] = [];
  for (let i = 0; i <= fileLines.length - k; i++) {
    let ok = true;
    for (let j = 0; j < k; j++) {
      if (fileLines[i + j].line.trimEnd() !== trimmedTargets[j]) {
        ok = false;
        break;
      }
    }
    if (!ok) continue;
    if (hasTrailingNewline && fileLines[i + k - 1].eol.length === 0) continue;
    matches.push({
      start: fileLines[i].start,
      end: hasTrailingNewline ? fileLines[i + k - 1].fullEnd : fileLines[i + k - 1].end,
      lineNumber: fileLines[i].lineNumber,
    });
    i += k - 1;
  }
  return matches;
}

function findIndentFlexibleMatches(
  fileLines: readonly IndexedLine[],
  targetLines: readonly string[],
  hasTrailingNewline: boolean,
): { matches: RangeMatch[]; oldBaseIndent: string } {
  const k = targetLines.length;
  const oldBaseIndent = commonIndentPrefix(targetLines);
  if (oldBaseIndent === undefined) return { matches: [], oldBaseIndent: '' };
  const normalizedTargets = targetLines.map(line => {
    if (line.trim().length === 0) return '';
    return stripIndentPrefix(line, oldBaseIndent).trimEnd();
  });
  const matches: RangeMatch[] = [];
  for (let i = 0; i <= fileLines.length - k; i++) {
    const windowLines = fileLines.slice(i, i + k).map(entry => entry.line);
    const windowBaseIndent = commonIndentPrefix(windowLines);
    if (windowBaseIndent === undefined) continue;
    let ok = true;
    for (let j = 0; j < k; j++) {
      const candidate = windowLines[j].trim().length === 0
        ? ''
        : stripIndentPrefix(windowLines[j], windowBaseIndent).trimEnd();
      if (candidate !== normalizedTargets[j]) {
        ok = false;
        break;
      }
    }
    if (!ok) continue;
    if (hasTrailingNewline && fileLines[i + k - 1].eol.length === 0) continue;
    matches.push({
      start: fileLines[i].start,
      end: hasTrailingNewline ? fileLines[i + k - 1].fullEnd : fileLines[i + k - 1].end,
      lineNumber: fileLines[i].lineNumber,
      matchedBaseIndent: windowBaseIndent,
    });
    i += k - 1;
  }
  return { matches, oldBaseIndent };
}

function applyRangeMatches(
  content: string,
  matches: readonly RangeMatch[],
  replaceAll: boolean,
  buildReplacement: (match: RangeMatch) => string,
  strategy: 'line-trimmed' | 'indent-flexible',
): ApplySingleEditResult | undefined {
  if (matches.length === 0) return undefined;
  if (!replaceAll && matches.length > 1) {
    throw failure('TEXT_NOT_UNIQUE', uniqueErrorDetail(
      matches.length,
      matches.slice(0, MAX_REPORTED_LINES).map(match => match.lineNumber),
    ));
  }
  const targets = replaceAll ? matches : [matches[0]];
  let next = content;
  for (let i = targets.length - 1; i >= 0; i--) {
    const match = targets[i];
    next = next.slice(0, match.start) + buildReplacement(match) + next.slice(match.end);
  }
  return {
    content: next,
    replacements: targets.length,
    strategy,
  };
}

function tokenizeLine(line: string): string[] {
  return line.toLowerCase().match(/[a-z0-9_]{2,}/g) ?? [];
}

/**
 * Finds the closest approximate line windows in `content` for a failed `oldText`,
 * giving models actionable line numbers to re-read instead of retrying blindly.
 */
export function findNearestEditMatches(
  content: string,
  oldText: string,
  maxMatches = 2,
): EditNearestMatch[] {
  if (!oldText.trim()) return [];
  const fileLines = splitLinesWithEol(content);
  if (fileLines.length === 0 || fileLines.length > MAX_NEAREST_SCAN_LINES) return [];

  const rawOldLines = oldText.replaceAll('\r\n', '\n').split('\n');
  const trimmedOld = rawOldLines.map(line => line.trim()).filter(line => line.length > 0);
  if (trimmedOld.length === 0) return [];

  const oldLineSet = new Set(trimmedOld.map(line => line.toLowerCase()));
  const oldTokens = new Set<string>();
  for (const line of trimmedOld) {
    for (const token of tokenizeLine(line)) oldTokens.add(token);
  }
  if (oldTokens.size === 0 && oldLineSet.size === 0) return [];

  const windowSize = Math.max(1, Math.min(rawOldLines.length, 40, fileLines.length));
  const candidates: EditNearestMatch[] = [];
  const lowerFileLines = fileLines.map(entry => entry.line.trim().toLowerCase());
  const fileLineTokens = fileLines.map(entry => tokenizeLine(entry.line));

  for (let i = 0; i <= fileLines.length - windowSize; i++) {
    let matchedLines = 0;
    const windowTokens = new Set<string>();
    let preview = '';
    for (let j = 0; j < windowSize; j++) {
      const idx = i + j;
      const trimmed = lowerFileLines[idx];
      if (!preview && trimmed.length > 0) {
        preview = clip(fileLines[idx].line.trim(), 120);
      }
      if (trimmed.length > 0 && oldLineSet.has(trimmed)) {
        matchedLines++;
      }
      for (const token of fileLineTokens[idx]) windowTokens.add(token);
    }
    if (!preview) continue;
    let sharedTokens = 0;
    for (const token of oldTokens) {
      if (windowTokens.has(token)) sharedTokens++;
    }
    const tokenRecall = oldTokens.size > 0 ? sharedTokens / oldTokens.size : 0;
    const unionSize = oldTokens.size + windowTokens.size - sharedTokens;
    const tokenJaccard = unionSize > 0 ? sharedTokens / unionSize : 0;
    const lineScore = matchedLines / oldLineSet.size;
    const score = Math.min(1, lineScore * 0.55 + tokenRecall * 0.3 + tokenJaccard * 0.15);
    if (score >= 0.35) {
      candidates.push({
        startLine: fileLines[i].lineNumber,
        endLine: fileLines[i + windowSize - 1].lineNumber,
        score: Math.round(score * 100) / 100,
        preview,
      });
    }
  }

  candidates.sort((a, b) => b.score - a.score || a.startLine - b.startLine);
  const selected: EditNearestMatch[] = [];
  for (const candidate of candidates) {
    if (selected.some(existing => candidate.startLine <= existing.endLine && existing.startLine <= candidate.endLine)) {
      continue;
    }
    selected.push(candidate);
    if (selected.length >= maxMatches) break;
  }
  return selected;
}

/**
 * Applies a single edit using a 4-stage cascading replacer ladder:
 * 1. exact substring match
 * 2. CRLF fallback (LF oldText against CRLF file)
 * 3. line-trimmed match (trailing whitespace tolerance, exact leading indentation)
 * 4. indent-flexible block match (common indentation tolerance with preserved file indent)
 */
export function applySingleEdit(content: string, operation: EditOperation): ApplySingleEditResult {
  const rawOld = operation.oldText;
  const rawNew = operation.newText;
  const replaceAll = operation.replaceAll === true;

  // Stage 1: Exact substring match
  const exact = applyExactOrCrlf(content, rawOld, rawNew, replaceAll, 'exact');
  if (exact) return exact;

  // Stage 2: CRLF fallback for LF model inputs on Windows/CRLF files
  if (content.includes('\r\n') && !rawOld.includes('\r\n') && rawOld.includes('\n')) {
    const crlfOld = rawOld.replaceAll('\n', '\r\n');
    const crlfNew = rawNew.replaceAll('\r\n', '\n').replaceAll('\n', '\r\n');
    const crlf = applyExactOrCrlf(content, crlfOld, crlfNew, replaceAll, 'crlf');
    if (crlf) return crlf;
  }

  // Stages 3 & 4: Line-based tolerant matching (never used for whitespace-only needles)
  if (rawOld.trim().length > 0) {
    const normalizedOld = rawOld.replaceAll('\r\n', '\n');
    const hasTrailingNewline = normalizedOld.endsWith('\n');
    const oldLines = hasTrailingNewline
      ? normalizedOld.slice(0, -1).split('\n')
      : normalizedOld.split('\n');
    if (oldLines.length > 0) {
      const fileLines = splitLinesWithEol(content);
      const fileEol = detectDominantEol(content);
      const normalizedNew = normalizeEol(rawNew, fileEol);

      // Stage 3: Trailing whitespace tolerance (exact leading indentation)
      const trimmedMatches = findLineTrimmedMatches(fileLines, oldLines, hasTrailingNewline);
      const trimmedApplied = applyRangeMatches(
        content,
        trimmedMatches,
        replaceAll,
        () => normalizedNew,
        'line-trimmed',
      );
      if (trimmedApplied) return trimmedApplied;

      // Stage 4: Indentation-flexible match (preserves the file's actual base indentation)
      const { matches: indentMatches, oldBaseIndent } = findIndentFlexibleMatches(fileLines, oldLines, hasTrailingNewline);
      const indentApplied = applyRangeMatches(
        content,
        indentMatches,
        replaceAll,
        match => reindentReplacement(rawNew, oldBaseIndent, match.matchedBaseIndent ?? '', fileEol),
        'indent-flexible',
      );
      if (indentApplied) return indentApplied;
    }
  }

  const nearestMatches = findNearestEditMatches(content, rawOld);
  throw failure('TEXT_NOT_FOUND', {
    ...(nearestMatches.length > 0
      ? {
        nearestMatches: nearestMatches.map(match => ({
          startLine: match.startLine,
          endLine: match.endLine,
          score: match.score,
          preview: match.preview,
        })),
      }
      : {}),
    hint: nearestMatches.length > 0
      ? `Re-read around line ${nearestMatches[0].startLine} with read_file to inspect exact text before editing.`
      : 'Re-read the file with read_file to inspect exact current lines before editing.',
  });
}

/**
 * Applies one or more edit operations atomically in sequence against `content`.
 * If any operation fails, throws a structured coding error annotated with `editIndex`.
 */
export function applyEditOperations(
  content: string,
  operations: readonly EditOperation[],
): ApplyEditsResult {
  if (operations.length === 0) {
    throw failure('INVALID_EDIT', { hint: 'Provide either oldText/newText or a non-empty edits array.' });
  }
  let current = content;
  let totalReplacements = 0;
  const strategies: EditMatchStrategy[] = [];

  for (let i = 0; i < operations.length; i++) {
    try {
      const applied = applySingleEdit(current, operations[i]);
      current = applied.content;
      totalReplacements += applied.replacements;
      strategies.push(applied.strategy);
    } catch (cause) {
      if (operations.length > 1 && cause instanceof Error) {
        const err = cause as Error & { code?: string; detail?: JsonObject };
        const existingDetail = err.detail && typeof err.detail === 'object' ? err.detail : {};
        throw failure(err.code ?? 'EDIT_FAILED', {
          ...existingDetail,
          editIndex: i,
          editsTotal: operations.length,
        });
      }
      throw cause;
    }
  }

  const firstStrategy = strategies[0];
  const strategy: AggregateEditMatchStrategy = strategies.every(item => item === firstStrategy)
    ? firstStrategy
    : 'mixed';

  return {
    content: current,
    editsApplied: operations.length,
    totalReplacements,
    strategy,
    strategies,
  };
}

interface DiffOp {
  readonly kind: 'equal' | 'delete' | 'insert';
  readonly oldLine?: number;
  readonly newLine?: number;
  readonly text: string;
}

function splitDiffLines(text: string): string[] {
  if (text.length === 0) return [];
  const lf = text.replaceAll('\r\n', '\n');
  const lines = lf.split('\n');
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function computeDiffOps(beforeLines: readonly string[], afterLines: readonly string[]): DiffOp[] {
  let prefix = 0;
  while (prefix < beforeLines.length && prefix < afterLines.length && beforeLines[prefix] === afterLines[prefix]) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < beforeLines.length - prefix
    && suffix < afterLines.length - prefix
    && beforeLines[beforeLines.length - 1 - suffix] === afterLines[afterLines.length - 1 - suffix]
  ) {
    suffix++;
  }

  const ops: DiffOp[] = [];
  for (let i = 0; i < prefix; i++) {
    ops.push({ kind: 'equal', oldLine: i + 1, newLine: i + 1, text: beforeLines[i] });
  }

  const midBefore = beforeLines.slice(prefix, beforeLines.length - suffix);
  const midAfter = afterLines.slice(prefix, afterLines.length - suffix);
  const m = midBefore.length;
  const n = midAfter.length;

  if (m === 0 && n === 0) {
    // No changes.
  } else if (m * n <= MAX_LCS_CELLS) {
    const width = n + 1;
    const dp = new Int32Array((m + 1) * width);
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        if (midBefore[i] === midAfter[j]) {
          dp[i * width + j] = dp[(i + 1) * width + (j + 1)] + 1;
        } else {
          const down = dp[(i + 1) * width + j];
          const right = dp[i * width + (j + 1)];
          dp[i * width + j] = down >= right ? down : right;
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midBefore[i] === midAfter[j]) {
        ops.push({ kind: 'equal', oldLine: prefix + i + 1, newLine: prefix + j + 1, text: midBefore[i] });
        i++;
        j++;
      } else if (dp[(i + 1) * width + j] >= dp[i * width + (j + 1)]) {
        ops.push({ kind: 'delete', oldLine: prefix + i + 1, text: midBefore[i] });
        i++;
      } else {
        ops.push({ kind: 'insert', newLine: prefix + j + 1, text: midAfter[j] });
        j++;
      }
    }
    while (i < m) {
      ops.push({ kind: 'delete', oldLine: prefix + i + 1, text: midBefore[i] });
      i++;
    }
    while (j < n) {
      ops.push({ kind: 'insert', newLine: prefix + j + 1, text: midAfter[j] });
      j++;
    }
  } else {
    for (let i = 0; i < m; i++) {
      ops.push({ kind: 'delete', oldLine: prefix + i + 1, text: midBefore[i] });
    }
    for (let j = 0; j < n; j++) {
      ops.push({ kind: 'insert', newLine: prefix + j + 1, text: midAfter[j] });
    }
  }

  const suffixBeforeStart = beforeLines.length - suffix;
  const suffixAfterStart = afterLines.length - suffix;
  for (let i = 0; i < suffix; i++) {
    ops.push({
      kind: 'equal',
      oldLine: suffixBeforeStart + i + 1,
      newLine: suffixAfterStart + i + 1,
      text: beforeLines[suffixBeforeStart + i],
    });
  }

  return ops;
}

/**
 * Generates a standard line-numbered unified diff (`--- a/<path>` / `+++ b/<path>` / `@@ ... @@`).
 */
export function formatUnifiedDiff(
  path: string,
  before: string,
  after: string,
  contextLines = 2,
  maxBytes = 16384,
): UnifiedDiffResult {
  const beforeLines = splitDiffLines(before);
  const afterLines = splitDiffLines(after);
  const ops = computeDiffOps(beforeLines, afterLines);
  const changeIndices: number[] = [];
  for (let i = 0; i < ops.length; i++) {
    if (ops[i].kind !== 'equal') changeIndices.push(i);
  }
  const header = [`--- a/${path}`, `+++ b/${path}`];
  if (changeIndices.length === 0) {
    const diff = header.join('\n');
    return { diff: clip(diff, maxBytes), truncated: byteLength(diff) > maxBytes };
  }

  const ranges: { start: number; end: number }[] = [];
  for (const idx of changeIndices) {
    const start = Math.max(0, idx - contextLines);
    const end = Math.min(ops.length - 1, idx + contextLines);
    const last = ranges[ranges.length - 1];
    if (last && start <= last.end + 1) {
      last.end = Math.max(last.end, end);
    } else {
      ranges.push({ start, end });
    }
  }

  const outputLines = [...header];
  for (const range of ranges) {
    const slice = ops.slice(range.start, range.end + 1);
    const oldLines = slice.filter(op => op.kind !== 'insert');
    const newLines = slice.filter(op => op.kind !== 'delete');
    const oldStart = oldLines[0]?.oldLine ?? 1;
    const newStart = newLines[0]?.newLine ?? 1;
    outputLines.push(`@@ -${oldStart},${oldLines.length} +${newStart},${newLines.length} @@`);
    for (const op of slice) {
      const prefix = op.kind === 'delete' ? '-' : op.kind === 'insert' ? '+' : ' ';
      outputLines.push(`${prefix}${op.text}`);
    }
  }

  const full = outputLines.join('\n');
  return {
    diff: clip(full, maxBytes),
    truncated: byteLength(full) > maxBytes,
  };
}
