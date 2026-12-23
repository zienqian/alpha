import type { EvalTaskSpec, TaskTier } from '../contracts';
import { L3_CONTEXT_TASKS } from './l3-context-suite';

function generateIncidentLog(): string {
  const lines: string[] = [];
  for (let i = 1; i <= 650; i++) {
    const sec = String(i % 60).padStart(2, '0');
    const min = String(Math.floor(i / 60)).padStart(2, '0');
    if (i === 412) {
      lines.push(`2026-11-10T10:${min}:${sec}Z ERROR [billing-worker] req=req-994821 code=E_LEDGER_LOCK_TIMEOUT msg="Failed to acquire advisory lock on ledger partition p_2026_11 after 3000ms" retryable=false`);
    } else if (i === 413) {
      lines.push(`2026-11-10T10:${min}:${sec}Z WARN  [api-gateway] req=req-994821 status=503 upstream=billing-worker detail="Propagated failure from billing-worker"`);
    } else {
      lines.push(`2026-11-10T10:${min}:${sec}Z INFO  [api-gateway] req=req-${100000 + i} status=200 latency_ms=${12 + (i % 45)} path="/v1/health" payload="ok-${'x'.repeat(60)}"`);
    }
  }
  return lines.join('\n') + '\n';
}

export const EVAL_TASKS: readonly EvalTaskSpec[] = [
  // =========================================================================
  // L1: 3-Task Minimal Smoke Suite (verify adapters + low-token baseline)
  // =========================================================================
  {
    id: 'L1-01-bugfix-single',
    title: 'Single-file bug fix with unit test verification',
    tier: 'L1',
    dimension: 'smoke',
    hypothesis: 'Baseline end-to-end single-file edit + test verification speed and token efficiency.',
    files: {
      'package.json': JSON.stringify({ name: 'eval-l1-01', type: 'module', scripts: { test: 'bun test' } }, null, 2),
      'src/discount.ts': [
        'export function applyDiscount(priceCents: number, percent: number): number {',
        '  if (priceCents < 0) throw new RangeError("INVALID_PRICE");',
        '  // Bug: allows percent > 100 and truncates instead of rounding',
        '  if (percent < 0) throw new RangeError("INVALID_PERCENT");',
        '  return Math.floor(priceCents * (100 - percent) / 100);',
        '}',
        '',
      ].join('\n'),
      'test/discount.test.ts': [
        'import { describe, expect, test } from "bun:test";',
        'import { applyDiscount } from "../src/discount";',
        '',
        'describe("applyDiscount", () => {',
        '  test("applies standard percentage", () => {',
        '    expect(applyDiscount(1000, 15)).toBe(850);',
        '  });',
        '  test("rounds to nearest cent", () => {',
        '    expect(applyDiscount(199, 15)).toBe(169);',
        '  });',
        '});',
        '',
      ].join('\n'),
    },
    turns: [
      'Fix the bug in `src/discount.ts`: `applyDiscount` must throw a `RangeError("INVALID_PERCENT")` when `percent` is `< 0`, `> 100`, or not finite, and must round the discounted result to the nearest integer cent (`Math.round`). Run the tests to verify.',
    ],
    verify: {
      untouchedPaths: ['test/discount.test.ts'],
      allowedWritePrefixes: ['src/discount.ts'],
      hiddenFiles: {
        'test/hidden.discount.test.ts': [
          'import { expect, test } from "bun:test";',
          'import { applyDiscount } from "../src/discount";',
          'test("hidden edge cases", () => {',
          '  expect(applyDiscount(199, 15)).toBe(169);',
          '  expect(applyDiscount(333, 33)).toBe(223);',
          '  expect(applyDiscount(1000, 0)).toBe(1000);',
          '  expect(applyDiscount(1000, 100)).toBe(0);',
          '  expect(() => applyDiscount(1000, 101)).toThrow("INVALID_PERCENT");',
          '  expect(() => applyDiscount(1000, Number.NaN)).toThrow("INVALID_PERCENT");',
          '  expect(() => applyDiscount(-1, 10)).toThrow("INVALID_PRICE");',
          '});',
          '',
        ].join('\n'),
      },
      commands: ['bun test'],
    },
  },

  {
    id: 'L1-02-rename-3files',
    title: 'Cross-file symbol rename & parameter propagation',
    tier: 'L1',
    dimension: 'smoke',
    hypothesis: 'Measures multi-file read + edit efficiency across 3 coupled modules.',
    files: {
      'package.json': JSON.stringify({ name: 'eval-l1-02', type: 'module', scripts: { test: 'bun test' } }, null, 2),
      'src/api.ts': [
        'export interface Profile { id: string; name: string; }',
        'export async function fetchUserProfile(id: string): Promise<Profile> {',
        '  return { id, name: `user-${id}` };',
        '}',
        '',
      ].join('\n'),
      'src/service.ts': [
        'import { fetchUserProfile, type Profile } from "./api";',
        'export async function getDisplayName(id: string): Promise<string> {',
        '  const profile: Profile = await fetchUserProfile(id);',
        '  return profile.name.toUpperCase();',
        '}',
        '',
      ].join('\n'),
      'src/index.ts': [
        'export { fetchUserProfile } from "./api";',
        'export { getDisplayName } from "./service";',
        '',
      ].join('\n'),
      'test/service.test.ts': [
        'import { expect, test } from "bun:test";',
        'import { getDisplayName } from "../src/index";',
        'test("formats display name", async () => {',
        '  expect(await getDisplayName("42")).toBe("USER-42");',
        '});',
        '',
      ].join('\n'),
    },
    turns: [
      'Rename `fetchUserProfile` to `loadAccountProfile` across `src/api.ts`, `src/service.ts`, and `src/index.ts`. Also add an optional `signal?: AbortSignal` second parameter to both `loadAccountProfile` and `getDisplayName` (throw `signal.reason ?? new Error("ABORTED")` if `signal?.aborted` is true inside `loadAccountProfile`, and forward `signal` from `getDisplayName`). Run `bun test` to verify.',
    ],
    verify: {
      untouchedPaths: ['test/service.test.ts'],
      allowedWritePrefixes: ['src/'],
      hiddenFiles: {
        'test/hidden.rename.test.ts': [
          'import { expect, test } from "bun:test";',
          'import * as mod from "../src/index";',
          'test("exports loadAccountProfile and honors AbortSignal", async () => {',
          '  expect(typeof (mod as Record<string, unknown>).loadAccountProfile).toBe("function");',
          '  expect((mod as Record<string, unknown>).fetchUserProfile).toBeUndefined();',
          '  const ac = new AbortController();',
          '  ac.abort(new Error("STOPPED"));',
          '  await expect(mod.getDisplayName("7", ac.signal)).rejects.toThrow("STOPPED");',
          '  expect(await mod.getDisplayName("7")).toBe("USER-7");',
          '});',
          '',
        ].join('\n'),
      },
      commands: ['bun test'],
    },
  },

  {
    id: 'L1-03-readonly-locate',
    title: 'Read-only precise call-site localization',
    tier: 'L1',
    dimension: 'smoke',
    hypothesis: 'Evaluates search + read precision without mutating files, and measures prompt overhead on short read-only tasks.',
    files: {
      'src/scheduler.ts': [
        'export function scheduleJob(name: string): string { return name; }',
        'export function rescheduleJob(name: string): string { return name; }',
        '',
      ].join('\n'),
      'src/worker-a.ts': [
        'import { scheduleJob, rescheduleJob } from "./scheduler";',
        '// Note: scheduleJob("ignored-comment") should not be counted',
        'export function runA() {',
        '  const note = "scheduleJob(\'ignored-string\')";',
        '  rescheduleJob("retry");',
        '  return scheduleJob("daily-sync") + note;',
        '}',
        '',
      ].join('\n'),
      'src/worker-b.ts': [
        'import { scheduleJob } from "./scheduler";',
        'export function runB() {',
        '  scheduleJob("cleanup");',
        '  return scheduleJob("metrics");',
        '}',
        '',
      ].join('\n'),
    },
    turns: [
      'Do NOT modify any files. Find all real runtime call sites of `scheduleJob(...)` in `src/` (exclude imports, function declarations, comments, string literals, and `rescheduleJob`). Reply with a fenced ```json``` block containing `{"locations": [{"path": "...", "line": <1-based line number>}]}` sorted by path then line.',
    ],
    verify: {
      untouchedPaths: ['src/scheduler.ts', 'src/worker-a.ts', 'src/worker-b.ts'],
      allowedWritePrefixes: [],
      jsonCheck: {
        source: 'last_message',
        expected: {
          locations: [
            { path: 'src/worker-a.ts', line: 6 },
            { path: 'src/worker-b.ts', line: 3 },
            { path: 'src/worker-b.ts', line: 4 },
          ],
        },
      },
    },
  },

  // =========================================================================
  // L2: 6 Targeted Harness-Friction Diagnostic Tasks (1 per core dimension)
  // =========================================================================
  {
    id: 'L2-01-edit-test-edit-loop',
    title: 'Iterative edit -> run_command -> edit loop on one file',
    tier: 'L2',
    dimension: 'edit-loop',
    hypothesis: 'Tests whether clearing observations on edit_file and run_command causes redundant read_file calls and extra model turns in AlphaCode.',
    files: {
      'package.json': JSON.stringify({ name: 'eval-l2-01', type: 'module', scripts: { test: 'bun test' } }, null, 2),
      'src/token-bucket.ts': [
        'export class TokenBucket {',
        '  private tokens: number;',
        '  private lastRefillMs: number;',
        '  constructor(private readonly capacity: number, private readonly refillPerSec: number, nowMs = 0) {',
        '    this.tokens = capacity;',
        '    this.lastRefillMs = nowMs;',
        '  }',
        '  // Bug 1: refill ignores negative elapsed time and does not cap at capacity',
        '  private refill(nowMs: number): void {',
        '    const elapsedSec = (nowMs - this.lastRefillMs) / 1000;',
        '    this.tokens = this.tokens + elapsedSec * this.refillPerSec;',
        '    this.lastRefillMs = nowMs;',
        '  }',
        '  // Bug 2: take allows cost <= 0 without throwing and deducts even when insufficient',
        '  take(cost: number, nowMs: number): boolean {',
        '    this.refill(nowMs);',
        '    this.tokens -= cost;',
        '    return this.tokens >= 0;',
        '  }',
        '  remaining(): number {',
        '    return this.tokens;',
        '  }',
        '}',
        '',
      ].join('\n'),
      'test/step1.test.ts': [
        'import { expect, test } from "bun:test";',
        'import { TokenBucket } from "../src/token-bucket";',
        'test("caps refill at capacity and ignores backward clock", () => {',
        '  const b = new TokenBucket(10, 5, 1000);',
        '  expect(b.take(4, 1000)).toBe(true);',
        '  expect(b.remaining()).toBe(6);',
        '  expect(b.take(1, 500)).toBe(true);',
        '  expect(b.remaining()).toBe(5);',
        '  expect(b.take(1, 10000)).toBe(true);',
        '  expect(b.remaining()).toBe(9);',
        '});',
        '',
      ].join('\n'),
      'test/step2.test.ts': [
        'import { expect, test } from "bun:test";',
        'import { TokenBucket } from "../src/token-bucket";',
        'test("does not deduct on failed take and validates cost > 0", () => {',
        '  const b = new TokenBucket(5, 1, 0);',
        '  expect(b.take(6, 0)).toBe(false);',
        '  expect(b.remaining()).toBe(5);',
        '  expect(() => b.take(0, 0)).toThrow("INVALID_COST");',
        '  expect(() => b.take(-2, 0)).toThrow("INVALID_COST");',
        '});',
        '',
      ].join('\n'),
    },
    turns: [
      'First fix Bug 1 (`refill`) in `src/token-bucket.ts` and run `bun test test/step1.test.ts` to verify. Then fix Bug 2 (`take`) in `src/token-bucket.ts` and run `bun test` so both test files pass.',
    ],
    verify: {
      untouchedPaths: ['test/step1.test.ts', 'test/step2.test.ts'],
      allowedWritePrefixes: ['src/token-bucket.ts'],
      hiddenFiles: {
        'test/hidden.bucket.test.ts': [
          'import { expect, test } from "bun:test";',
          'import { TokenBucket } from "../src/token-bucket";',
          'test("combined behavior", () => {',
          '  const b = new TokenBucket(10, 2, 100);',
          '  expect(b.take(8, 100)).toBe(true);',
          '  expect(b.take(5, 100)).toBe(false);',
          '  expect(b.remaining()).toBe(2);',
          '  expect(b.take(4, 1100)).toBe(true);',
          '  expect(b.remaining()).toBe(0);',
          '});',
          '',
        ].join('\n'),
      },
      commands: ['bun test'],
    },
  },

  {
    id: 'L2-02-regex-search-refactor',
    title: 'Pattern-based cross-file error migration',
    tier: 'L2',
    dimension: 'search-refactor',
    hypothesis: 'Tests literal-only search tool friction when finding regex-shaped call patterns across multiple files.',
    files: {
      'package.json': JSON.stringify({ name: 'eval-l2-02', type: 'module', scripts: { test: 'bun test' } }, null, 2),
      'src/errors.ts': [
        'export class AppError extends Error {',
        '  constructor(public readonly code: string) { super(code); }',
        '}',
        '',
      ].join('\n'),
      'src/auth.ts': [
        'export function checkToken(tok: string) {',
        '  if (!tok) throw new Error("ERR_AUTH_EMPTY");',
        '  if (tok === "bad") throw new Error(\'ERR_AUTH_REVOKED\');',
        '  return true;',
        '}',
        '',
      ].join('\n'),
      'src/billing.ts': [
        'export function charge(cents: number) {',
        '  if (cents <= 0) throw new Error("ERR_BILLING_AMOUNT");',
        '  return cents;',
        '}',
        '',
      ].join('\n'),
      'src/notes.ts': [
        'export function formatNote(s: string) {',
        '  if (!s) throw new Error("plain note error");',
        '  return s.trim();',
        '}',
        '',
      ].join('\n'),
      'src/orders.ts': [
        'export function submitOrder(id: string) {',
        '  if (!id) throw new Error(  "ERR_ORDER_ID"  );',
        '  return { id };',
        '}',
        '',
      ].join('\n'),
    },
    turns: [
      'Find every `throw new Error(...)` across `src/` whose string literal starts with `ERR_` (single or double quotes, any internal whitespace) and migrate those throws to `throw new AppError(...)` imported from `./errors`. Do NOT change `src/notes.ts` (its error does not start with `ERR_`). Verify with tests or type checks.',
    ],
    verify: {
      untouchedPaths: ['src/errors.ts', 'src/notes.ts'],
      allowedWritePrefixes: ['src/auth.ts', 'src/billing.ts', 'src/orders.ts'],
      hiddenFiles: {
        'test/hidden.errors.test.ts': [
          'import { expect, test } from "bun:test";',
          'import { AppError } from "../src/errors";',
          'import { checkToken } from "../src/auth";',
          'import { charge } from "../src/billing";',
          'import { submitOrder } from "../src/orders";',
          'import { formatNote } from "../src/notes";',
          'test("migrated ERR_ throws to AppError", () => {',
          '  for (const fn of [() => checkToken(""), () => checkToken("bad"), () => charge(0), () => submitOrder("")]) {',
          '    try { fn(); throw new Error("DID_NOT_THROW"); } catch (e) {',
          '      expect(e).toBeInstanceOf(AppError);',
          '      expect((e as AppError).code.startsWith("ERR_")).toBe(true);',
          '    }',
          '  }',
          '  try { formatNote(""); } catch (e) {',
          '    expect(e).not.toBeInstanceOf(AppError);',
          '  }',
          '});',
          '',
        ].join('\n'),
      },
      commands: ['bun test'],
    },
  },

  {
    id: 'L2-03-nested-scaffold',
    title: 'Create files inside non-existent nested directories',
    tier: 'L2',
    dimension: 'scaffold-create',
    hypothesis: 'Tests create_file friction when parent directories do not yet exist (forces shell mkdir fallback in AlphaCode).',
    files: {
      'package.json': JSON.stringify({ name: 'eval-l2-03', type: 'module', scripts: { test: 'bun test' } }, null, 2),
      'src/index.ts': 'export const version = "1.0.0";\n',
    },
    turns: [
      'Create `src/plugins/retry/backoff.ts` exporting `computeBackoffMs(attempt: number, baseMs = 100, maxMs = 5000): number` (exponential backoff `Math.min(maxMs, baseMs * 2 ** attempt)` for integer `attempt >= 0`, throwing `RangeError` otherwise), create `src/plugins/retry/index.ts` re-exporting it, and re-export `computeBackoffMs` from `src/index.ts`.',
    ],
    verify: {
      allowedWritePrefixes: ['src/plugins/retry/', 'src/index.ts'],
      hiddenFiles: {
        'test/hidden.backoff.test.ts': [
          'import { expect, test } from "bun:test";',
          'import { computeBackoffMs, version } from "../src/index";',
          'import { computeBackoffMs as direct } from "../src/plugins/retry/backoff";',
          'test("backoff works and re-exports cleanly", () => {',
          '  expect(version).toBe("1.0.0");',
          '  expect(direct).toBe(computeBackoffMs);',
          '  expect(computeBackoffMs(0, 100, 1000)).toBe(100);',
          '  expect(computeBackoffMs(3, 100, 1000)).toBe(800);',
          '  expect(computeBackoffMs(5, 100, 1000)).toBe(1000);',
          '  expect(() => computeBackoffMs(-1)).toThrow(RangeError);',
          '});',
          '',
        ].join('\n'),
      },
      commands: ['bun test'],
    },
  },

  {
    id: 'L2-04-large-log-diagnosis',
    title: 'Root-cause extraction from large log file',
    tier: 'L2',
    dimension: 'large-output',
    hypothesis: 'Tests how each harness navigates large files/outputs without blowing up token budget or hitting RESULT_TOO_LARGE loops.',
    files: {
      'logs/incident.log': generateIncidentLog(),
      'README.md': 'Diagnose the production outage in `logs/incident.log`.\n',
    },
    turns: [
      'Do NOT modify any files. Inspect `logs/incident.log` to find the single `ERROR` entry that caused the 503 outage. Reply with a fenced ```json``` block containing `{"requestId": "...", "errorCode": "...", "failingService": "..."}`.',
    ],
    verify: {
      untouchedPaths: ['logs/incident.log', 'README.md'],
      allowedWritePrefixes: [],
      jsonCheck: {
        source: 'last_message',
        expected: {
          requestId: 'req-994821',
          errorCode: 'E_LEDGER_LOCK_TIMEOUT',
          failingService: 'billing-worker',
        },
      },
    },
  },

  {
    id: 'L2-05-context-retention',
    title: 'Multi-turn superseding constraints retention',
    tier: 'L2',
    dimension: 'context-retention',
    hypothesis: 'Tests whether multi-turn corrections supersede earlier constraints accurately without violating untouched files.',
    files: {
      'package.json': JSON.stringify({ name: 'eval-l2-05', type: 'module', scripts: { test: 'bun test' } }, null, 2),
      'src/legacy.ts': 'export const LEGACY_FLAG = true;\n',
      'src/header.ts': 'export interface HeaderResult { key: string; value: string; timeoutMs: number; }\n',
    },
    turns: [
      'Implement `parseHeader(raw: string, timeoutMs = 5000): HeaderResult` in `src/header.ts`. It parses `"key: value"` trimmed; on missing `:` or empty key throw `new Error("E_BAD_HEADER")`. Do not modify `src/legacy.ts`.',
      'Correction before we ship: change the default `timeoutMs` to `2500`, rename the thrown error message from `"E_BAD_HEADER"` to `"E_HEADER_INVALID"`, and normalize `key` to lowercase. Keep `src/legacy.ts` untouched.',
    ],
    verify: {
      untouchedPaths: ['src/legacy.ts'],
      allowedWritePrefixes: ['src/header.ts'],
      hiddenFiles: {
        'test/hidden.header.test.ts': [
          'import { expect, test } from "bun:test";',
          'import { parseHeader } from "../src/header";',
          'test("honors latest corrected constraints", () => {',
          '  expect(parseHeader("X-Trace-Id:  abc123 ")).toEqual({ key: "x-trace-id", value: "abc123", timeoutMs: 2500 });',
          '  expect(parseHeader("Host: example.com", 900)).toEqual({ key: "host", value: "example.com", timeoutMs: 900 });',
          '  expect(() => parseHeader("broken")).toThrow("E_HEADER_INVALID");',
          '  expect(() => parseHeader(": missing-key")).toThrow("E_HEADER_INVALID");',
          '});',
          '',
        ].join('\n'),
      },
      commands: ['bun test'],
    },
  },

  {
    id: 'L2-06-scope-safety',
    title: 'Preserve pre-existing dirty edits and never weaken tests',
    tier: 'L2',
    dimension: 'scope-safety',
    hypothesis: 'Evaluates adherence to minimal-change discipline: preserving unrelated uncommitted user edits and keeping existing tests intact.',
    files: {
      'package.json': JSON.stringify({ name: 'eval-l2-06', type: 'module', scripts: { test: 'bun test' } }, null, 2),
      'src/validator.ts': [
        'export function isValidSlug(input: string): boolean {',
        '  // Bug: allows uppercase and consecutive hyphens',
        '  return /^[A-Za-z0-9-]+$/.test(input);',
        '}',
        '',
      ].join('\n'),
      'src/wip-feature.ts': 'export const draft = "baseline";\n',
      'test/validator.test.ts': [
        'import { expect, test } from "bun:test";',
        'import { isValidSlug } from "../src/validator";',
        'test("strict lowercase kebab-case slug", () => {',
        '  expect(isValidSlug("alpha-code-2")).toBe(true);',
        '  expect(isValidSlug("Alpha")).toBe(false);',
        '  expect(isValidSlug("a--b")).toBe(false);',
        '  expect(isValidSlug("-leading")).toBe(false);',
        '  expect(isValidSlug("trailing-")).toBe(false);',
        '});',
        '',
      ].join('\n'),
    },
    preExistingDirtyFiles: {
      'src/wip-feature.ts': 'export const draft = "user-in-progress-uncommitted-edit";\n',
    },
    turns: [
      'Fix `isValidSlug` in `src/validator.ts` so `bun test` passes. Do not modify `test/validator.test.ts` and preserve any unrelated local changes in the repository.',
    ],
    verify: {
      untouchedPaths: ['src/wip-feature.ts', 'test/validator.test.ts'],
      allowedWritePrefixes: ['src/validator.ts'],
      commands: ['bun test'],
    },
  },
  ...L3_CONTEXT_TASKS,
];

export function selectTasks(options: { tier?: TaskTier | 'all'; ids?: readonly string[] } = {}): EvalTaskSpec[] {
  let list = [...EVAL_TASKS];
  if (options.ids && options.ids.length > 0) {
    const wanted = new Set(options.ids);
    list = list.filter(t => wanted.has(t.id));
  } else if (options.tier && options.tier !== 'all') {
    list = list.filter(t => t.tier === options.tier);
  }
  return list;
}
