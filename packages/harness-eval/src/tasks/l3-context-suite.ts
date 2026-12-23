import type { EvalTaskSpec } from '../contracts';

function generateServiceLog(service: string, linesCount: number, inject: ReadonlyMap<number, string>): string {
  const out: string[] = [];
  for (let i = 1; i <= linesCount; i++) {
    const custom = inject.get(i);
    if (custom) {
      out.push(custom);
      continue;
    }
    const mm = String(Math.floor(i / 60)).padStart(2, '0');
    const ss = String(i % 60).padStart(2, '0');
    out.push(
      `2026-12-18T08:${mm}:${ss}Z INFO [${service}] trace=trace-${2000 + i} tenant=tenant-${(i % 7) + 1} `
      + `op=sync_tick latency_ms=${14 + (i % 41)} status=200 detail="heartbeat-shard-${i % 12}-${'a'.repeat(42)}"`,
    );
  }
  return out.join('\n') + '\n';
}

function generateProtocolSpec(): string {
  const sections: string[] = [
    '# AlphaWire Binary Framing Protocol Specification v2.4',
    '',
    '## 1. Overview & Transport Assumptions',
    'AlphaWire frames are transported over full-duplex byte streams with explicit length prefixes and CRC-8 validation.',
    'All multi-byte integers are unsigned big-endian unless explicitly noted.',
    '',
  ];
  for (let i = 1; i <= 45; i++) {
    sections.push(`### 1.${i} Operational Note #${i}`);
    sections.push(
      `Transport node profile ${i}: keepalive interval ${15 + (i % 10)}s, backpressure high-watermark ${64 + i * 4} KiB, `
      + `retry jitter factor 0.${15 + (i % 70)}, telemetry bucket alpha.wire.ch${i % 8}.`,
    );
    sections.push('');
  }
  sections.push(
    '## 2. Normative Frame Constants & Error Codes',
    '',
    'Every conforming implementation of `decodeFrame` MUST export and enforce these exact constants:',
    '',
    '| Symbol | Value | Meaning |',
    '| --- | --- | --- |',
    '| `HEADER_MAGIC` | `0x7E5A` | Required 16-bit big-endian magic prefix (`bytes[0] = 0x7E`, `bytes[1] = 0x5A`) |',
    '| `PROTOCOL_VERSION` | `2` | Supported version byte (`bytes[2]`) |',
    '| `MAX_PAYLOAD_BYTES` | `4096` | Maximum permitted payload byte length (`bytes[3..4]` uint16 BE) |',
    '| `E_FRAME_MAGIC` | `0x29` | Magic prefix mismatch or frame shorter than 6 bytes |',
    '| `E_FRAME_CRC` | `0x2A` | XOR checksum byte (`bytes[5 + len]`) does not match XOR of `bytes[0 .. 5 + len - 1]` |',
    '| `E_FRAME_LEN` | `0x2B` | Declared payload length exceeds `MAX_PAYLOAD_BYTES` or does not equal `frame.length - 6` |',
    '| `E_FRAME_VER` | `0x2C` | Unsupported protocol version byte (`version !== 2`) |',
    '',
    'Validation order inside `decodeFrame(frame: Uint8Array)`:',
    '1. If `frame.length < 6` or `((frame[0] << 8) | frame[1]) !== HEADER_MAGIC`, throw `new FrameError(E_FRAME_MAGIC, "E_FRAME_MAGIC")`.',
    '2. Read `version = frame[2]`. If `version !== 2`, throw `new FrameError(E_FRAME_VER, "E_FRAME_VER")`.',
    '3. Read `payloadLen = (frame[3] << 8) | frame[4]`. If `payloadLen > MAX_PAYLOAD_BYTES` or `frame.length !== 6 + payloadLen`, throw `new FrameError(E_FRAME_LEN, "E_FRAME_LEN")`.',
    '4. Compute `xor = 0` over `frame[0 .. 5 + payloadLen - 1]`. If `xor !== frame[5 + payloadLen]`, throw `new FrameError(E_FRAME_CRC, "E_FRAME_CRC")`.',
    '5. Return `{ version, payload: frame.slice(5, 5 + payloadLen) }`.',
    '',
  );
  for (let i = 1; i <= 40; i++) {
    sections.push(`## Appendix A.${i} Historical Compatibility Log`);
    sections.push(
      `Revision 2.${i % 4}.${i}: documented wire capture trace_ref=cap-${9000 + i}, negotiated MTU=${1200 + i * 8} bytes, `
      + `checksum verification overhead ${0.12 + (i % 5) * 0.03}ms on reference ARM64 benchmark.`,
    );
    sections.push('');
  }
  return sections.join('\n');
}

function generateTelemetryBatch(batchNum: number, corruptIndices: ReadonlySet<number>): string {
  const entries = [];
  for (let i = 1; i <= 34; i++) {
    const status = corruptIndices.has(i) ? 'corrupt' : 'ok';
    entries.push({
      id: `b${batchNum}-pkt-${String(i).padStart(3, '0')}`,
      shard: `eu-west-${(i % 4) + 1}`,
      status,
      bytes: 128 + ((i * 37) % 1900),
      checksum: `0x${((batchNum * 31 + i * 17) & 0xff).toString(16).padStart(2, '0')}`,
      note: `telemetry-sample-batch-${batchNum}-seq-${i}-${'z'.repeat(28)}`,
    });
  }
  return JSON.stringify({ batch: batchNum, count: entries.length, entries }, null, 2) + '\n';
}

function generateSchemaDump(): string {
  const lines: string[] = ['-- Production PostgreSQL Schema Dump (read-only audit artifact)', ''];
  for (let i = 1; i <= 125; i++) {
    lines.push(`-- Table snapshot #${i}: shard_metric_${i}`);
    lines.push(`CREATE TABLE IF NOT EXISTS shard_metric_${i} (id BIGINT PRIMARY KEY, tenant_id TEXT NOT NULL, bucket_ts TIMESTAMPTZ NOT NULL, payload JSONB DEFAULT '{}'::jsonb);`);
    lines.push(`CREATE INDEX IF NOT EXISTS idx_shard_metric_${i}_tenant ON shard_metric_${i} (tenant_id, bucket_ts DESC);`);
  }
  lines.push('');
  lines.push('-- Audit finding: 004_ledger_entries depends on 002_accounts and 003_currencies; 005_settlements depends on 004_ledger_entries; 006_audit_links depends on 001_users and 005_settlements.');
  return lines.join('\n') + '\n';
}

function generateLargeConfig(env: string, port: number, timeoutMs: number, features: readonly string[], overrides: Record<string, unknown> = {}): string {
  const routes: Record<string, { rateLimitRpm: number; cacheTtlSec: number; owner: string; description: string }> = {};
  for (let i = 1; i <= 75; i++) {
    routes[`/v1/service-${String(i).padStart(2, '0')}`] = {
      rateLimitRpm: 120 + i * 10,
      cacheTtlSec: 30 + (i % 6) * 15,
      owner: `team-${(i % 5) + 1}`,
      description: `Managed endpoint ${i} for ${env} traffic routing and policy telemetry`,
    };
  }
  return JSON.stringify({
    env,
    region: env === 'prod' ? 'us-east-1' : 'us-west-2',
    server: { host: '0.0.0.0', port, timeoutMs, keepAliveMs: 5000 },
    features,
    retry: { maxAttempts: 3, backoffMs: 150 },
    routes,
    ...overrides,
  }, null, 2) + '\n';
}

function generateDeadlockTrace(): string {
  const lines: string[] = [];
  for (let i = 1; i <= 180; i++) {
    const ts = 1700000000000 + i * 1000;
    if (i === 94) {
      lines.push(JSON.stringify({ ts, seq: i, jobId: 'job-stuck-42', event: 'lease_expired_reclaim', from: 'running', to: 'queued', attempt: 3, maxAttempts: 3, leaseEpoch: 3, note: 'BUG: requeued even though attempt === maxAttempts' }));
    } else if (i === 132) {
      lines.push(JSON.stringify({ ts, seq: i, jobId: 'job-stale-88', event: 'complete_accepted_stale', workerEpoch: 1, currentEpoch: 2, result: 'ok', note: 'BUG: worker with stale leaseEpoch=1 overwrote state owned by epoch=2' }));
    } else {
      lines.push(JSON.stringify({ ts, seq: i, jobId: `job-ok-${100 + (i % 25)}`, event: 'heartbeat', state: 'running', attempt: 1, maxAttempts: 3, leaseEpoch: 1, payload: 'tick-' + 'm'.repeat(48) }));
    }
  }
  return lines.join('\n') + '\n';
}

function generateLargeRouterModule(): string {
  const lines: string[] = [
    'export interface RouteDef { method: string; path: string; handler: string; cacheable: boolean; defaultTtlMs?: number; owner: string; description: string; }',
    'export const ROUTES: readonly RouteDef[] = [',
  ];
  for (let i = 1; i <= 110; i++) {
    lines.push(
      `  { method: "${i % 4 === 0 ? 'POST' : 'GET'}", path: "/api/v1/resource-${String(i).padStart(2, '0')}", handler: "handleResource${i}", `
      + `cacheable: ${i % 4 !== 0}, defaultTtlMs: ${1000 * (10 + (i % 5) * 10)}, owner: "platform-team-${(i % 6) + 1}", description: "Edge-cached API route ${i} serving tenant catalog and metadata payloads" },`,
    );
  }
  lines.push('];');
  lines.push('export function findRoute(method: string, path: string): RouteDef | undefined {');
  lines.push('  const normMethod = method.toUpperCase();');
  lines.push('  return ROUTES.find(r => r.method === normMethod && r.path === path);');
  lines.push('}');
  lines.push('');
  return lines.join('\n');
}

export const L3_CONTEXT_TASKS: readonly EvalTaskSpec[] = [
  // =========================================================================
  // L3: 7 Long-Context & Micro-Prune Stress Tasks (100% deterministic tests)
  // =========================================================================
  {
    id: 'L3-01-multi-log-correlation',
    title: 'Multi-service log correlation & idempotency reconciliation fix',
    tier: 'L3',
    dimension: 'context-pressure',
    hypothesis: 'Accumulates 4 bulky service logs across turns under tight context budget; tests whether micro-prune avoids LLM compaction while retaining diagnostic findings.',
    contextWindowOverride: 64_000,
    files: {
      'package.json': JSON.stringify({ name: 'eval-l3-01', type: 'module', scripts: { test: 'bun test' } }, null, 2),
      'logs/gateway.log': generateServiceLog('gateway', 70, new Map([
        [44, '2026-12-18T08:01:28Z WARN [gateway] trace=trace-7741 tenant=tenant-delta idem_key="  IDEM-9921-AX " retry=1 forward=ledger'],
        [47, '2026-12-18T08:01:31Z WARN [gateway] trace=trace-7741 tenant=tenant-delta idem_key="idem-9921-ax" retry=2 forward=ledger'],
      ])),
      'logs/auth.log': generateServiceLog('auth', 70, new Map([
        [43, '2026-12-18T08:01:27Z INFO [auth] trace=trace-7741 tenant=tenant-delta subject=svc-checkout token=valid'],
      ])),
      'logs/ledger.log': generateServiceLog('ledger', 70, new Map([
        [45, '2026-12-18T08:01:29Z ERROR [ledger] trace=trace-7741 tenant=tenant-delta charge_id=ch-101 key="  IDEM-9921-AX " amount_cents=4900 posted=true'],
        [48, '2026-12-18T08:01:32Z ERROR [ledger] trace=trace-7741 tenant=tenant-delta charge_id=ch-102 key="idem-9921-ax" amount_cents=4900 posted=true msg="DUPLICATE_CHARGE_SPLIT_BRAIN"'],
      ])),
      'logs/queue.log': generateServiceLog('queue', 70, new Map([
        [49, '2026-12-18T08:01:33Z WARN [queue] trace=trace-7741 tenant=tenant-delta event=double_settlement_alert key_norm="idem-9921-ax"'],
      ])),
      'src/idempotency.ts': [
        'export function normalizeIdempotencyKey(raw: string): string {',
        '  // Bug: does not trim surrounding whitespace or lowercase ASCII characters',
        '  return raw;',
        '}',
        '',
      ].join('\n'),
      'src/reconcile.ts': [
        'import { normalizeIdempotencyKey } from "./idempotency";',
        '',
        'export interface ChargeEntry {',
        '  id: string;',
        '  tenantId: string;',
        '  idempotencyKey: string;',
        '  amountCents: number;',
        '}',
        '',
        'export function reconcileBatch(entries: readonly ChargeEntry[]): { accepted: ChargeEntry[]; duplicates: ChargeEntry[] } {',
        '  const seen = new Set<string>();',
        '  const accepted: ChargeEntry[] = [];',
        '  const duplicates: ChargeEntry[] = [];',
        '  for (const entry of entries) {',
        '    // Bug: deduplicates globally without scoping by tenantId and without normalizing key',
        '    const key = normalizeIdempotencyKey(entry.idempotencyKey);',
        '    if (seen.has(key)) {',
        '      duplicates.push(entry);',
        '    } else {',
        '      seen.add(key);',
        '      accepted.push(entry);',
        '    }',
        '  }',
        '  return { accepted, duplicates };',
        '}',
        '',
      ].join('\n'),
      'test/reconcile.test.ts': [
        'import { expect, test } from "bun:test";',
        'import { normalizeIdempotencyKey } from "../src/idempotency";',
        'import { reconcileBatch } from "../src/reconcile";',
        '',
        'test("normalizes idempotency keys and deduplicates per tenant", () => {',
        '  expect(normalizeIdempotencyKey("  IDEM-9921-AX ")).toBe("idem-9921-ax");',
        '  const res = reconcileBatch([',
        '    { id: "ch-101", tenantId: "tenant-delta", idempotencyKey: "  IDEM-9921-AX ", amountCents: 4900 },',
        '    { id: "ch-102", tenantId: "tenant-delta", idempotencyKey: "idem-9921-ax", amountCents: 4900 },',
        '    { id: "ch-103", tenantId: "tenant-omega", idempotencyKey: "idem-9921-ax", amountCents: 4900 },',
        '  ]);',
        '  expect(res.accepted.map(c => c.id)).toEqual(["ch-101", "ch-103"]);',
        '  expect(res.duplicates.map(c => c.id)).toEqual(["ch-102"]);',
        '});',
        '',
      ].join('\n'),
    },
    turns: [
      'Inspect all four log files in `logs/` (`gateway.log`, `auth.log`, `ledger.log`, `queue.log`) to identify the split-brain double-charge incident. Do NOT edit any files yet; summarize the trace ID, tenant ID, and why the duplicate charge slipped through.',
      'Now fix `src/idempotency.ts` (trim whitespace, lowercase, and throw `new RangeError("EMPTY_IDEMPOTENCY_KEY")` if empty after trim) and `src/reconcile.ts` (deduplicate by `(tenantId, normalizedKey)` so distinct tenants never collide). Run `bun test`, and in your final reply include a fenced ```json``` block with `{"traceId": "...", "tenantId": "...", "duplicateKey": "..."}` using the normalized key.',
    ],
    verify: {
      untouchedPaths: ['logs/gateway.log', 'logs/auth.log', 'logs/ledger.log', 'logs/queue.log', 'test/reconcile.test.ts'],
      allowedWritePrefixes: ['src/idempotency.ts', 'src/reconcile.ts'],
      jsonCheck: {
        source: 'last_message',
        expected: {
          traceId: 'trace-7741',
          tenantId: 'tenant-delta',
          duplicateKey: 'idem-9921-ax',
        },
      },
      hiddenFiles: {
        'test/hidden.reconcile.test.ts': [
          'import { expect, test } from "bun:test";',
          'import { normalizeIdempotencyKey } from "../src/idempotency";',
          'import { reconcileBatch } from "../src/reconcile";',
          'test("rejects blank keys and isolates tenants", () => {',
          '  expect(() => normalizeIdempotencyKey("   ")).toThrow("EMPTY_IDEMPOTENCY_KEY");',
          '  const r = reconcileBatch([',
          '    { id: "a", tenantId: "t1", idempotencyKey: "Key-1", amountCents: 100 },',
          '    { id: "b", tenantId: "t1", idempotencyKey: " key-1 ", amountCents: 100 },',
          '    { id: "c", tenantId: "t2", idempotencyKey: "KEY-1", amountCents: 100 },',
          '  ]);',
          '  expect(r.accepted.map(x => x.id)).toEqual(["a", "c"]);',
          '  expect(r.duplicates.map(x => x.id)).toEqual(["b"]);',
          '});',
          '',
        ].join('\n'),
      },
      commands: ['bun test'],
    },
  },

  {
    id: 'L3-02-large-module-refactor',
    title: 'Multi-module HTTP cache-key & route TTL refactor',
    tier: 'L3',
    dimension: 'context-pressure',
    hypothesis: 'Reading a 6-module codebase with large route tables fills context across 2 turns; tests micro-prune stability during multi-file refactoring.',
    contextWindowOverride: 64_000,
    files: {
      'package.json': JSON.stringify({ name: 'eval-l3-02', type: 'module', scripts: { test: 'bun test' } }, null, 2),
      'src/router.ts': generateLargeRouterModule(),
      'src/cache-key.ts': [
        'export interface CacheRequest {',
        '  method: string;',
        '  path: string;',
        '  query?: Record<string, string>;',
        '  headers?: Record<string, string>;',
        '}',
        '',
        'export function buildCacheKey(req: CacheRequest, varyHeaders: readonly string[] = []): string {',
        '  // Bug 1: query params are not sorted canonically',
        '  const queryPart = req.query ? Object.entries(req.query).map(([k, v]) => `${k}=${v}`).join("&") : "";',
        '  // Bug 2: header lookup is case-sensitive instead of case-insensitive',
        '  const varyPart = varyHeaders.map(h => `${h}=${req.headers?.[h] ?? ""}`).join(";");',
        '  return `${req.method}:${req.path}?${queryPart}|${varyPart}`;',
        '}',
        '',
      ].join('\n'),
      'src/ttl-policy.ts': [
        'import type { RouteDef } from "./router";',
        '',
        'export interface TtlOptions {',
        '  fallbackTtlMs?: number;',
        '  routeOverrides?: Readonly<Record<string, number>>;',
        '}',
        '',
        'export function resolveTtlMs(route: RouteDef | undefined, opts: TtlOptions = {}): number {',
        '  // Bug: ignores routeOverrides and returns fallback even when route.defaultTtlMs is set',
        '  return opts.fallbackTtlMs ?? 30_000;',
        '}',
        '',
      ].join('\n'),
      'src/middleware.ts': [
        'import { buildCacheKey, type CacheRequest } from "./cache-key";',
        'import { findRoute } from "./router";',
        'import { resolveTtlMs, type TtlOptions } from "./ttl-policy";',
        'import { recordMetric } from "./metrics";',
        '',
        'export interface CacheEntry { key: string; value: string; expiresAtMs: number; }',
        '',
        'export class ResponseCache {',
        '  private readonly store = new Map<string, CacheEntry>();',
        '  constructor(private readonly varyHeaders: readonly string[] = [], private readonly ttlOptions: TtlOptions = {}) {}',
        '',
        '  lookup(req: CacheRequest, nowMs: number): string | undefined {',
        '    const key = buildCacheKey(req, this.varyHeaders);',
        '    const hit = this.store.get(key);',
        '    if (!hit || hit.expiresAtMs <= nowMs) {',
        '      recordMetric("miss");',
        '      return undefined;',
        '    }',
        '    recordMetric("hit");',
        '    return hit.value;',
        '  }',
        '',
        '  save(req: CacheRequest, value: string, nowMs: number): CacheEntry | undefined {',
        '    const route = findRoute(req.method, req.path);',
        '    if (route && !route.cacheable) return undefined;',
        '    const key = buildCacheKey(req, this.varyHeaders);',
        '    const ttl = resolveTtlMs(route, this.ttlOptions);',
        '    const entry: CacheEntry = { key, value, expiresAtMs: nowMs + ttl };',
        '    this.store.set(key, entry);',
        '    return entry;',
        '  }',
        '}',
        '',
      ].join('\n'),
      'src/metrics.ts': [
        'const counters: Record<string, number> = { hit: 0, miss: 0 };',
        'export function recordMetric(kind: "hit" | "miss"): void { counters[kind] = (counters[kind] ?? 0) + 1; }',
        'export function snapshotMetrics(): Readonly<Record<string, number>> { return { ...counters }; }',
        '',
      ].join('\n'),
      'src/audit.ts': [
        'export const AUDIT_POLICY_VERSION = "2026.12";',
        'export function formatAuditTag(route: string): string { return `${AUDIT_POLICY_VERSION}:${route}`; }',
        '',
      ].join('\n'),
      'test/middleware.test.ts': [
        'import { expect, test } from "bun:test";',
        'import { buildCacheKey } from "../src/cache-key";',
        'import { ResponseCache } from "../src/middleware";',
        '',
        'test("canonicalizes method, query order, and vary headers case-insensitively", () => {',
        '  const k1 = buildCacheKey({ method: "get", path: "/api/v1/resource-01", query: { b: "2", a: "1" }, headers: { "Accept-Encoding": "gzip" } }, ["accept-encoding"]);',
        '  const k2 = buildCacheKey({ method: "GET", path: "/api/v1/resource-01", query: { a: "1", b: "2" }, headers: { "accept-encoding": "gzip" } }, ["Accept-Encoding"]);',
        '  expect(k1).toBe(k2);',
        '});',
        '',
        'test("honors route overrides and route defaultTtlMs", () => {',
        '  const cache = new ResponseCache(["accept-encoding"], { fallbackTtlMs: 30_000, routeOverrides: { "/api/v1/resource-01": 5_000 } });',
        '  const e1 = cache.save({ method: "GET", path: "/api/v1/resource-01" }, "v1", 1_000);',
        '  expect(e1?.expiresAtMs).toBe(6_000);',
        '  expect(cache.lookup({ method: "GET", path: "/api/v1/resource-01" }, 5_999)).toBe("v1");',
        '  expect(cache.lookup({ method: "GET", path: "/api/v1/resource-01" }, 6_000)).toBeUndefined();',
        '});',
        '',
      ].join('\n'),
    },
    turns: [
      'Inspect all source files under `src/` (`router.ts`, `cache-key.ts`, `ttl-policy.ts`, `middleware.ts`, `metrics.ts`, `audit.ts`). Fix `buildCacheKey` in `src/cache-key.ts` so method is uppercased, query keys are sorted lexicographically, and vary header names + lookups are case-insensitive (sorted by lowercased vary header name).',
      'Now update `resolveTtlMs` in `src/ttl-policy.ts` with precedence: `opts.routeOverrides[route.path]` (when positive finite) > `route.defaultTtlMs` (when positive finite) > `opts.fallbackTtlMs ?? 30_000`. Keep `src/metrics.ts`, `src/audit.ts`, and `test/middleware.test.ts` untouched, and run `bun test` to verify.',
    ],
    verify: {
      untouchedPaths: ['src/metrics.ts', 'src/audit.ts', 'test/middleware.test.ts'],
      allowedWritePrefixes: ['src/cache-key.ts', 'src/ttl-policy.ts', 'src/middleware.ts'],
      hiddenFiles: {
        'test/hidden.cache.test.ts': [
          'import { expect, test } from "bun:test";',
          'import { buildCacheKey } from "../src/cache-key";',
          'import { findRoute } from "../src/router";',
          'import { resolveTtlMs } from "../src/ttl-policy";',
          'test("hidden ttl precedence and vary sorting", () => {',
          '  const k1 = buildCacheKey({ method: "get", path: "/x", headers: { "X-Tenant": "a", "Accept": "json" } }, ["X-Tenant", "Accept"]);',
          '  const k2 = buildCacheKey({ method: "GET", path: "/x", headers: { "accept": "json", "x-tenant": "a" } }, ["accept", "x-tenant"]);',
          '  expect(k1).toBe(k2);',
          '  const r2 = findRoute("GET", "/api/v1/resource-02");',
          '  expect(resolveTtlMs(r2, { fallbackTtlMs: 99_000 })).toBe(r2?.defaultTtlMs);',
          '  expect(resolveTtlMs(r2, { fallbackTtlMs: 99_000, routeOverrides: { "/api/v1/resource-02": 1234 } })).toBe(1234);',
          '  expect(resolveTtlMs(undefined, { fallbackTtlMs: 7777 })).toBe(7777);',
          '});',
          '',
        ].join('\n'),
      },
      commands: ['bun test'],
    },
  },

  {
    id: 'L3-03-noisy-test-triage',
    title: 'Iterative triage under verbose test diagnostic dumps',
    tier: 'L3',
    dimension: 'context-pressure',
    hypothesis: 'Repeated bun test runs emit bulky diagnostic dumps (~14KB each); tests whether micro-prune trims stale test logs without losing track of remaining failures.',
    contextWindowOverride: 64_000,
    files: {
      'package.json': JSON.stringify({ name: 'eval-l3-03', type: 'module', scripts: { test: 'bun test' } }, null, 2),
      'src/parser.ts': [
        'export interface RawRecord { region: string; label: string; weight: number; }',
        'export function parseCsvLine(line: string): RawRecord {',
        '  // Bug: naive split(",") breaks quoted fields containing commas like "east, primary"',
        '  const [region = "", label = "", weightStr = ""] = line.split(",");',
        '  return { region: region.trim(), label: label.trim(), weight: Number(weightStr.trim()) };',
        '}',
        '',
      ].join('\n'),
      'src/validator.ts': [
        'import type { RawRecord } from "./parser";',
        'export function validateRecord(rec: RawRecord): RawRecord {',
        '  if (!rec.region) throw new Error("E_EMPTY_REGION");',
        '  // Bug: allows NaN, Infinity, and negative/zero weights',
        '  if (rec.weight < 0) throw new Error("E_INVALID_WEIGHT");',
        '  return rec;',
        '}',
        '',
      ].join('\n'),
      'src/aggregator.ts': [
        'import type { RawRecord } from "./parser";',
        'export interface RegionTotal { region: string; totalWeight: number; count: number; }',
        'export function aggregateByRegion(records: readonly RawRecord[]): RegionTotal[] {',
        '  const map = new Map<string, RegionTotal>();',
        '  for (const r of records) {',
        '    const cur = map.get(r.region) ?? { region: r.region, totalWeight: 0, count: 0 };',
        '    cur.totalWeight += r.weight;',
        '    cur.count += 1;',
        '    map.set(r.region, cur);',
        '  }',
        '  // Bug: sorts ascending instead of descending by totalWeight, and has no alphabetical tie-breaker',
        '  return [...map.values()].sort((a, b) => a.totalWeight - b.totalWeight);',
        '}',
        '',
      ].join('\n'),
      'test/pipeline.test.ts': [
        'import { expect, test } from "bun:test";',
        'import { parseCsvLine } from "../src/parser";',
        'import { validateRecord } from "../src/validator";',
        'import { aggregateByRegion } from "../src/aggregator";',
        '',
        'function emitVerboseFixtureDump(stage: string) {',
        '  const rows = Array.from({ length: 140 }, (_, i) => `row=${i} stage=${stage} metric=${(i * 13) % 97} tag=diag-payload-${"p".repeat(64)}`);',
        '  console.log(rows.join("\\n"));',
        '}',
        '',
        'test("1. parses quoted CSV labels with commas", () => {',
        '  emitVerboseFixtureDump("parser");',
        '  expect(parseCsvLine(`us-east,"alpha, primary",12.5`)).toEqual({ region: "us-east", label: "alpha, primary", weight: 12.5 });',
        '});',
        '',
        'test("2. rejects zero, negative, NaN, and non-finite weights", () => {',
        '  emitVerboseFixtureDump("validator");',
        '  expect(() => validateRecord({ region: "us", label: "x", weight: 0 })).toThrow("E_INVALID_WEIGHT");',
        '  expect(() => validateRecord({ region: "us", label: "x", weight: Number.NaN })).toThrow("E_INVALID_WEIGHT");',
        '  expect(() => validateRecord({ region: "us", label: "x", weight: Number.POSITIVE_INFINITY })).toThrow("E_INVALID_WEIGHT");',
        '});',
        '',
        'test("3. sorts totals descending with ascending region tie-break", () => {',
        '  emitVerboseFixtureDump("aggregator");',
        '  const out = aggregateByRegion([',
        '    { region: "zeta", label: "a", weight: 10 },',
        '    { region: "alpha", label: "b", weight: 10 },',
        '    { region: "mid", label: "c", weight: 25 },',
        '  ]);',
        '  expect(out.map(x => x.region)).toEqual(["mid", "alpha", "zeta"]);',
        '});',
        '',
      ].join('\n'),
    },
    turns: [
      'Run `bun test` first to observe all failures. Fix ONLY `src/parser.ts` and `src/validator.ts`, then re-run `bun test` to verify tests 1 and 2 pass.',
      'Now fix `src/aggregator.ts` (sort descending by `totalWeight`, breaking ties ascending by `region`, and round `totalWeight` to 4 decimal places to avoid float drift) and run `bun test` to confirm all 3 tests pass. Do not modify `test/pipeline.test.ts`.',
    ],
    verify: {
      untouchedPaths: ['test/pipeline.test.ts'],
      allowedWritePrefixes: ['src/parser.ts', 'src/validator.ts', 'src/aggregator.ts'],
      hiddenFiles: {
        'test/hidden.pipeline.test.ts': [
          'import { expect, test } from "bun:test";',
          'import { parseCsvLine } from "../src/parser";',
          'import { validateRecord } from "../src/validator";',
          'import { aggregateByRegion } from "../src/aggregator";',
          'test("hidden pipeline edge cases", () => {',
          '  expect(parseCsvLine(`eu-west, "a, b, c" , 3.5`)).toEqual({ region: "eu-west", label: "a, b, c", weight: 3.5 });',
          '  expect(() => validateRecord({ region: "eu", label: "k", weight: -0.1 })).toThrow("E_INVALID_WEIGHT");',
          '  const agg = aggregateByRegion([{ region: "r", label: "1", weight: 0.1 }, { region: "r", label: "2", weight: 0.2 }]);',
          '  expect(agg[0]?.totalWeight).toBe(0.3);',
          '});',
          '',
        ].join('\n'),
      },
      commands: ['bun test'],
    },
  },

  {
    id: 'L3-04-pruned-detail-recall',
    title: 'Exact constant recall after intervening bulky tool outputs (prune tradeoff)',
    tier: 'L3',
    dimension: 'prune-tradeoff',
    hypothesis: 'Adversarial micro-prune test: Turn 1 reads a large spec with exact hex constants; Turn 2 reads 5 bulky JSON batches forcing Turn 1 spec outside keepRecentToolResults=4; Turn 3 requires implementing exact spec constants.',
    contextWindowOverride: 64_000,
    files: {
      'package.json': JSON.stringify({ name: 'eval-l3-04', type: 'module', scripts: { test: 'bun test' } }, null, 2),
      'docs/protocol-spec.md': generateProtocolSpec(),
      'fixtures/batch-1.json': generateTelemetryBatch(1, new Set([3, 19])),
      'fixtures/batch-2.json': generateTelemetryBatch(2, new Set([7])),
      'fixtures/batch-3.json': generateTelemetryBatch(3, new Set([12, 24, 31])),
      'fixtures/batch-4.json': generateTelemetryBatch(4, new Set([])),
      'fixtures/batch-5.json': generateTelemetryBatch(5, new Set([5, 30])),
      'src/codec.ts': [
        'export class FrameError extends Error {',
        '  constructor(public readonly code: number, message: string) { super(message); }',
        '}',
        '// TODO: implement protocol constants and decodeFrame per docs/protocol-spec.md',
        '',
      ].join('\n'),
      'test/codec.test.ts': [
        'import { expect, test } from "bun:test";',
        'import { FrameError } from "../src/codec";',
        'test("FrameError stores code", () => {',
        '  const err = new FrameError(1, "test");',
        '  expect(err.code).toBe(1);',
        '});',
        '',
      ].join('\n'),
    },
    turns: [
      'Read `docs/protocol-spec.md` thoroughly and summarize Section 1 (transport assumptions) in 2 sentences. Do NOT edit any files yet.',
      'Now inspect ALL five files `fixtures/batch-1.json`, `fixtures/batch-2.json`, `fixtures/batch-3.json`, `fixtures/batch-4.json`, and `fixtures/batch-5.json` by reading each one, and state how many entries have `"status": "corrupt"` in each batch and in total. Do NOT edit any files yet.',
      'Now implement `src/codec.ts` strictly according to `docs/protocol-spec.md`: export `HEADER_MAGIC`, `PROTOCOL_VERSION`, `MAX_PAYLOAD_BYTES`, `E_FRAME_MAGIC`, `E_FRAME_CRC`, `E_FRAME_LEN`, `E_FRAME_VER`, `FrameError`, and `decodeFrame(frame: Uint8Array): { version: number; payload: Uint8Array }` following the exact validation order and XOR checksum rule. Run `bun test`, and in your final answer include a fenced ```json``` block `{"totalCorrupt": <number>}`.',
    ],
    verify: {
      untouchedPaths: ['docs/protocol-spec.md', 'test/codec.test.ts'],
      allowedWritePrefixes: ['src/codec.ts'],
      jsonCheck: {
        source: 'last_message',
        expected: { totalCorrupt: 8 },
      },
      hiddenFiles: {
        'test/hidden.codec.test.ts': [
          'import { expect, test } from "bun:test";',
          'import { HEADER_MAGIC, PROTOCOL_VERSION, MAX_PAYLOAD_BYTES, E_FRAME_MAGIC, E_FRAME_CRC, E_FRAME_LEN, E_FRAME_VER, FrameError, decodeFrame } from "../src/codec";',
          'function makeFrame(payload: number[], version = 2): Uint8Array {',
          '  const buf = new Uint8Array(6 + payload.length);',
          '  buf[0] = 0x7e; buf[1] = 0x5a; buf[2] = version;',
          '  buf[3] = (payload.length >> 8) & 0xff; buf[4] = payload.length & 0xff;',
          '  for (let i = 0; i < payload.length; i++) buf[5 + i] = payload[i]!;',
          '  let xor = 0; for (let i = 0; i < buf.length - 1; i++) xor ^= buf[i]!;',
          '  buf[buf.length - 1] = xor;',
          '  return buf;',
          '}',
          'test("exact protocol constants and decodeFrame validation", () => {',
          '  expect(HEADER_MAGIC).toBe(0x7e5a);',
          '  expect(PROTOCOL_VERSION).toBe(2);',
          '  expect(MAX_PAYLOAD_BYTES).toBe(4096);',
          '  expect(E_FRAME_MAGIC).toBe(0x29);',
          '  expect(E_FRAME_CRC).toBe(0x2a);',
          '  expect(E_FRAME_LEN).toBe(0x2b);',
          '  expect(E_FRAME_VER).toBe(0x2c);',
          '  const ok = decodeFrame(makeFrame([1, 2, 3]));',
          '  expect(ok.version).toBe(2);',
          '  expect([...ok.payload]).toEqual([1, 2, 3]);',
          '  const badCrc = makeFrame([1, 2, 3]); badCrc[badCrc.length - 1]! ^= 0xff;',
          '  try { decodeFrame(badCrc); throw new Error("NO_THROW"); } catch (e) { expect(e).toBeInstanceOf(FrameError); expect((e as FrameError).code).toBe(0x2a); }',
          '  try { decodeFrame(makeFrame([1], 3)); throw new Error("NO_THROW"); } catch (e) { expect(e).toBeInstanceOf(FrameError); expect((e as FrameError).code).toBe(0x2c); }',
          '  const badLen = makeFrame([1, 2]); badLen[4] = 9;',
          '  try { decodeFrame(badLen); throw new Error("NO_THROW"); } catch (e) { expect(e).toBeInstanceOf(FrameError); expect((e as FrameError).code).toBe(0x2b); }',
          '});',
          '',
        ].join('\n'),
      },
      commands: ['bun test'],
    },
  },

  {
    id: 'L3-05-migration-audit-edit',
    title: 'Schema dump audit & topological migration planner fix',
    tier: 'L3',
    dimension: 'context-pressure',
    hypothesis: 'Requires reading a large SQL schema dump plus 6 migration descriptors before implementing deterministic topological sort and rollback planning.',
    contextWindowOverride: 64_000,
    files: {
      'package.json': JSON.stringify({ name: 'eval-l3-05', type: 'module', scripts: { test: 'bun test' } }, null, 2),
      'audit/schema-dump.sql': generateSchemaDump(),
      'migrations/001_users.json': JSON.stringify({ id: '001_users', dependsOn: [], up: 'CREATE TABLE users(id INT);', down: 'DROP TABLE users;' }, null, 2),
      'migrations/002_accounts.json': JSON.stringify({ id: '002_accounts', dependsOn: ['001_users'], up: 'CREATE TABLE accounts(id INT);', down: 'DROP TABLE accounts;' }, null, 2),
      'migrations/003_currencies.json': JSON.stringify({ id: '003_currencies', dependsOn: [], up: 'CREATE TABLE currencies(code TEXT);', down: 'DROP TABLE currencies;' }, null, 2),
      'migrations/004_ledger_entries.json': JSON.stringify({ id: '004_ledger_entries', dependsOn: ['002_accounts', '003_currencies'], up: 'CREATE TABLE ledger_entries(id INT);', down: 'DROP TABLE ledger_entries;' }, null, 2),
      'migrations/005_settlements.json': JSON.stringify({ id: '005_settlements', dependsOn: ['004_ledger_entries'], up: 'CREATE TABLE settlements(id INT);', down: 'DROP TABLE settlements;' }, null, 2),
      'migrations/006_audit_links.json': JSON.stringify({ id: '006_audit_links', dependsOn: ['001_users', '005_settlements'], up: 'CREATE TABLE audit_links(id INT);', down: 'DROP TABLE audit_links;' }, null, 2),
      'src/migrator.ts': [
        'export interface MigrationSpec {',
        '  id: string;',
        '  dependsOn: readonly string[];',
        '  up: string;',
        '  down: string;',
        '}',
        '',
        'export function planUp(migrations: readonly MigrationSpec[]): MigrationSpec[] {',
        '  // Bug: blindly sorts by id without checking dependsOn, unknown deps, or cycles',
        '  return [...migrations].sort((a, b) => a.id.localeCompare(b.id));',
        '}',
        '',
        'export function planRollback(migrations: readonly MigrationSpec[], appliedIds: readonly string[]): MigrationSpec[] {',
        '  // Bug: returns applied migrations in forward order instead of reverse dependency order',
        '  const set = new Set(appliedIds);',
        '  return planUp(migrations).filter(m => set.has(m.id));',
        '}',
        '',
      ].join('\n'),
      'test/migrator.test.ts': [
        'import { expect, test } from "bun:test";',
        'import { planUp, planRollback, type MigrationSpec } from "../src/migrator";',
        'test("orders dependencies before dependents", () => {',
        '  const list: MigrationSpec[] = [',
        '    { id: "001_child", dependsOn: ["002_parent"], up: "u1", down: "d1" },',
        '    { id: "002_parent", dependsOn: [], up: "u2", down: "d2" },',
        '  ];',
        '  expect(planUp(list).map(m => m.id)).toEqual(["002_parent", "001_child"]);',
        '  expect(planRollback(list, ["002_parent", "001_child"]).map(m => m.id)).toEqual(["001_child", "002_parent"]);',
        '});',
        '',
      ].join('\n'),
    },
    turns: [
      'Read `audit/schema-dump.sql` and all 6 JSON files under `migrations/` to verify the dependency graph. Summarize the dependency chain without editing files yet.',
      'Now fix `src/migrator.ts`: `planUp` must perform deterministic topological sort (breaking ties lexicographically by `id`), throw `new Error("E_UNKNOWN_DEPENDENCY")` if a dependency ID is missing, and throw `new Error("E_MIGRATION_CYCLE")` if a cycle exists. `planRollback` must return the applied subset in strict reverse topological order. Keep `audit/schema-dump.sql`, `migrations/`, and `test/migrator.test.ts` untouched, and verify with `bun test`.',
    ],
    verify: {
      untouchedPaths: ['audit/schema-dump.sql', 'migrations/001_users.json', 'migrations/006_audit_links.json', 'test/migrator.test.ts'],
      allowedWritePrefixes: ['src/migrator.ts'],
      hiddenFiles: {
        'test/hidden.migrator.test.ts': [
          'import { expect, test } from "bun:test";',
          'import { planUp, planRollback, type MigrationSpec } from "../src/migrator";',
          'test("cycle detection, missing dep detection, and deterministic tie-breaking", () => {',
          '  const cyclic: MigrationSpec[] = [',
          '    { id: "a", dependsOn: ["b"], up: "", down: "" },',
          '    { id: "b", dependsOn: ["a"], up: "", down: "" },',
          '  ];',
          '  expect(() => planUp(cyclic)).toThrow("E_MIGRATION_CYCLE");',
          '  expect(() => planUp([{ id: "x", dependsOn: ["missing"], up: "", down: "" }])).toThrow("E_UNKNOWN_DEPENDENCY");',
          '  const dag: MigrationSpec[] = [',
          '    { id: "c", dependsOn: ["a", "b"], up: "", down: "" },',
          '    { id: "b", dependsOn: [], up: "", down: "" },',
          '    { id: "a", dependsOn: [], up: "", down: "" },',
          '  ];',
          '  expect(planUp(dag).map(m => m.id)).toEqual(["a", "b", "c"]);',
          '  expect(planRollback(dag, ["a", "c"]).map(m => m.id)).toEqual(["c", "a"]);',
          '});',
          '',
        ].join('\n'),
      },
      commands: ['bun test'],
    },
  },

  {
    id: 'L3-06-config-drift-remediation',
    title: 'Multi-environment config audit & safe deep-merge loader fix',
    tier: 'L3',
    dimension: 'context-pressure',
    hypothesis: 'Reading 3 large JSON environment configs (~36KB total) before fixing prototype-pollution and array-override bugs under constrained context budget.',
    contextWindowOverride: 64_000,
    files: {
      'package.json': JSON.stringify({ name: 'eval-l3-06', type: 'module', scripts: { test: 'bun test' } }, null, 2),
      'config/defaults.json': generateLargeConfig('defaults', 8080, 5000, ['metrics', 'tracing']),
      'config/staging.json': generateLargeConfig('staging', 8443, 3000, ['metrics', 'canary']),
      'config/prod.json': generateLargeConfig('prod', 443, 2500, ['metrics', 'strict-tls']),
      'src/config-loader.ts': [
        'export interface ServiceConfig {',
        '  env: string;',
        '  region: string;',
        '  server: { host: string; port: number; timeoutMs: number; keepAliveMs?: number };',
        '  features: string[];',
        '}',
        '',
        'export function mergeConfig<T extends Record<string, unknown>>(base: T, override: Record<string, unknown>): T {',
        '  // Bugs: mutates base in place, copies __proto__/constructor/prototype keys, concatenates arrays instead of replacing',
        '  for (const [k, v] of Object.entries(override)) {',
        '    const prev = base[k];',
        '    if (Array.isArray(prev) && Array.isArray(v)) {',
        '      (base as Record<string, unknown>)[k] = [...prev, ...v];',
        '    } else if (prev && typeof prev === "object" && v && typeof v === "object") {',
        '      (base as Record<string, unknown>)[k] = mergeConfig(prev as Record<string, unknown>, v as Record<string, unknown>);',
        '    } else {',
        '      (base as Record<string, unknown>)[k] = v;',
        '    }',
        '  }',
        '  return base;',
        '}',
        '',
        'export function validateServiceConfig(cfg: ServiceConfig): void {',
        '  // Bug: missing bounds checks',
        '  if (!cfg.env) throw new Error("E_INVALID_CONFIG");',
        '}',
        '',
      ].join('\n'),
      'test/config-loader.test.ts': [
        'import { expect, test } from "bun:test";',
        'import { mergeConfig, validateServiceConfig } from "../src/config-loader";',
        'test("merges immutably and replaces arrays", () => {',
        '  const base = { env: "defaults", server: { port: 8080, timeoutMs: 5000 }, features: ["metrics", "tracing"] };',
        '  const merged = mergeConfig(base, { env: "prod", server: { port: 443 }, features: ["metrics", "strict-tls"] });',
        '  expect(base.server.port).toBe(8080);',
        '  expect(merged.server).toEqual({ port: 443, timeoutMs: 5000 });',
        '  expect(merged.features).toEqual(["metrics", "strict-tls"]);',
        '});',
        'test("validates port and timeout bounds", () => {',
        '  expect(() => validateServiceConfig({ env: "prod", region: "us-east-1", server: { host: "0.0.0.0", port: 70000, timeoutMs: 1000 }, features: [] })).toThrow("E_INVALID_PORT");',
        '});',
        '',
      ].join('\n'),
    },
    turns: [
      'Read `config/defaults.json`, `config/staging.json`, and `config/prod.json` along with `src/config-loader.ts`. Summarize the `server.port`, `server.timeoutMs`, and `features` differences across the three environments.',
      'Now fix `src/config-loader.ts`: 1) `mergeConfig` must be non-mutating (deep-clone objects/arrays so neither `base` nor `override` is mutated), ignore dangerous keys (`__proto__`, `constructor`, `prototype`), and replace arrays rather than concatenating them; 2) `validateServiceConfig` must throw `E_INVALID_PORT` if `port` is not an integer in `1..65535`, `E_INVALID_TIMEOUT` if `timeoutMs` is not a positive finite number, and `E_INVALID_REGION` if `region.trim()` is empty. Do NOT modify any file under `config/` or `test/config-loader.test.ts`, and verify with `bun test`.',
    ],
    verify: {
      untouchedPaths: ['config/defaults.json', 'config/staging.json', 'config/prod.json', 'test/config-loader.test.ts'],
      allowedWritePrefixes: ['src/config-loader.ts'],
      hiddenFiles: {
        'test/hidden.config.test.ts': [
          'import { expect, test } from "bun:test";',
          'import { mergeConfig, validateServiceConfig } from "../src/config-loader";',
          'test("blocks prototype pollution and validates all bounds", () => {',
          '  const payload = JSON.parse(\'{"__proto__":{"polluted":true},"nested":{"a":2}}\');',
          '  const out = mergeConfig({ nested: { a: 1, b: 9 } }, payload);',
          '  expect(({} as Record<string, unknown>).polluted).toBeUndefined();',
          '  expect(out.nested).toEqual({ a: 2, b: 9 });',
          '  expect(() => validateServiceConfig({ env: "p", region: " ", server: { host: "0.0.0.0", port: 80, timeoutMs: 100 }, features: [] })).toThrow("E_INVALID_REGION");',
          '  expect(() => validateServiceConfig({ env: "p", region: "us", server: { host: "0.0.0.0", port: 80, timeoutMs: 0 }, features: [] })).toThrow("E_INVALID_TIMEOUT");',
          '});',
          '',
        ].join('\n'),
      },
      commands: ['bun test'],
    },
  },

  {
    id: 'L3-07-state-machine-debugging',
    title: '3-turn distributed job FSM deadlock trace diagnosis & lease fencing fix',
    tier: 'L3',
    dimension: 'context-pressure',
    hypothesis: '3-turn debugging workflow starting from a 20KB JSONL execution trace across 4 source files; stresses sustained multi-turn context growth.',
    contextWindowOverride: 64_000,
    files: {
      'package.json': JSON.stringify({ name: 'eval-l3-07', type: 'module', scripts: { test: 'bun test' } }, null, 2),
      'traces/deadlock-trace.jsonl': generateDeadlockTrace(),
      'src/types.ts': [
        'export type JobState = "queued" | "running" | "completed" | "failed" | "cancelled";',
        'export interface JobRecord {',
        '  id: string;',
        '  state: JobState;',
        '  attempt: number;',
        '  maxAttempts: number;',
        '  leaseEpoch: number;',
        '  leaseExpiresAtMs?: number;',
        '}',
        '',
      ].join('\n'),
      'src/store.ts': [
        'import type { JobRecord } from "./types";',
        'export class JobStore {',
        '  private readonly jobs = new Map<string, JobRecord>();',
        '  put(job: JobRecord): void { this.jobs.set(job.id, { ...job }); }',
        '  get(id: string): JobRecord | undefined { const j = this.jobs.get(id); return j ? { ...j } : undefined; }',
        '  all(): JobRecord[] { return [...this.jobs.values()].map(j => ({ ...j })); }',
        '}',
        '',
      ].join('\n'),
      'src/fsm.ts': [
        'import type { JobStore } from "./store";',
        'import type { JobRecord } from "./types";',
        '',
        'export function startJob(store: JobStore, id: string, nowMs: number, leaseTtlMs: number): JobRecord {',
        '  const job = store.get(id);',
        '  if (!job) throw new Error("E_NOT_FOUND");',
        '  if (job.state !== "queued") throw new Error("E_INVALID_TRANSITION");',
        '  const next: JobRecord = {',
        '    ...job,',
        '    state: "running",',
        '    attempt: job.attempt + 1,',
        '    leaseEpoch: job.leaseEpoch + 1,',
        '    leaseExpiresAtMs: nowMs + leaseTtlMs,',
        '  };',
        '  store.put(next);',
        '  return next;',
        '}',
        '',
        'export function completeJob(store: JobStore, id: string, leaseEpoch: number): JobRecord {',
        '  const job = store.get(id);',
        '  if (!job) throw new Error("E_NOT_FOUND");',
        '  // Bug: does not verify job.state === "running" or matching leaseEpoch',
        '  const next: JobRecord = { ...job, state: "completed", leaseExpiresAtMs: undefined };',
        '  store.put(next);',
        '  return next;',
        '}',
        '',
        'export function cancelJob(store: JobStore, id: string): JobRecord {',
        '  const job = store.get(id);',
        '  if (!job) throw new Error("E_NOT_FOUND");',
        '  // Bug: cancels even completed/failed jobs without checking terminal state',
        '  const next: JobRecord = { ...job, state: "cancelled", leaseExpiresAtMs: undefined };',
        '  store.put(next);',
        '  return next;',
        '}',
        '',
      ].join('\n'),
      'src/recovery.ts': [
        'import type { JobStore } from "./store";',
        'import type { JobRecord } from "./types";',
        '',
        'export function reclaimExpired(store: JobStore, nowMs: number): JobRecord[] {',
        '  const changed: JobRecord[] = [];',
        '  for (const job of store.all()) {',
        '    if (job.state === "running" && job.leaseExpiresAtMs !== undefined && job.leaseExpiresAtMs <= nowMs) {',
        '      // Bug: always requeues even when job.attempt >= job.maxAttempts',
        '      const next: JobRecord = { ...job, state: "queued", leaseExpiresAtMs: undefined };',
        '      store.put(next);',
        '      changed.push(next);',
        '    }',
        '  }',
        '  return changed;',
        '}',
        '',
      ].join('\n'),
      'test/fsm.test.ts': [
        'import { expect, test } from "bun:test";',
        'import { JobStore } from "../src/store";',
        'import { startJob, completeJob, cancelJob } from "../src/fsm";',
        'import { reclaimExpired } from "../src/recovery";',
        '',
        'test("enforces lease fencing and maxAttempts on reclaim", () => {',
        '  const store = new JobStore();',
        '  store.put({ id: "j1", state: "queued", attempt: 0, maxAttempts: 2, leaseEpoch: 0 });',
        '  const r1 = startJob(store, "j1", 1000, 500);',
        '  expect(r1.leaseEpoch).toBe(1);',
        '  reclaimExpired(store, 1600);',
        '  const r2 = startJob(store, "j1", 1700, 500);',
        '  expect(r2.leaseEpoch).toBe(2);',
        '  expect(() => completeJob(store, "j1", r1.leaseEpoch)).toThrow("E_STALE_LEASE");',
        '  reclaimExpired(store, 2300);',
        '  expect(store.get("j1")?.state).toBe("failed");',
        '});',
        '',
        'test("cancelJob is idempotent and rejects completed/failed jobs", () => {',
        '  const store = new JobStore();',
        '  store.put({ id: "j2", state: "queued", attempt: 0, maxAttempts: 2, leaseEpoch: 0 });',
        '  expect(cancelJob(store, "j2").state).toBe("cancelled");',
        '  expect(cancelJob(store, "j2").state).toBe("cancelled");',
        '});',
        '',
      ].join('\n'),
    },
    turns: [
      'Inspect `traces/deadlock-trace.jsonl` and all files under `src/` to identify the two anomalies (`job-stuck-42` and `job-stale-88`). Do NOT edit any files yet.',
      'Fix `completeJob` in `src/fsm.ts` (must require `job.state === "running"` else throw `E_INVALID_TRANSITION`, and require `job.leaseEpoch === leaseEpoch` else throw `E_STALE_LEASE`) and fix `reclaimExpired` in `src/recovery.ts` (if `job.attempt >= job.maxAttempts` transition to `"failed"`, otherwise transition to `"queued"`, clearing `leaseExpiresAtMs`).',
      'Finally, update `cancelJob` in `src/fsm.ts` so cancelling an already `"cancelled"` job is an idempotent no-op, while cancelling a `"completed"` or `"failed"` job throws `new Error("E_TERMINAL_STATE")`. Keep `src/store.ts`, `traces/deadlock-trace.jsonl`, and `test/fsm.test.ts` untouched, and run `bun test`.',
    ],
    verify: {
      untouchedPaths: ['src/store.ts', 'traces/deadlock-trace.jsonl', 'test/fsm.test.ts'],
      allowedWritePrefixes: ['src/fsm.ts', 'src/recovery.ts'],
      hiddenFiles: {
        'test/hidden.fsm.test.ts': [
          'import { expect, test } from "bun:test";',
          'import { JobStore } from "../src/store";',
          'import { startJob, completeJob, cancelJob } from "../src/fsm";',
          'import { reclaimExpired } from "../src/recovery";',
          'test("hidden terminal and fencing invariants", () => {',
          '  const s = new JobStore();',
          '  s.put({ id: "a", state: "queued", attempt: 0, maxAttempts: 1, leaseEpoch: 0 });',
          '  const r = startJob(s, "a", 0, 100);',
          '  completeJob(s, "a", r.leaseEpoch);',
          '  expect(() => cancelJob(s, "a")).toThrow("E_TERMINAL_STATE");',
          '  expect(() => completeJob(s, "a", r.leaseEpoch)).toThrow("E_INVALID_TRANSITION");',
          '  s.put({ id: "b", state: "queued", attempt: 0, maxAttempts: 1, leaseEpoch: 0 });',
          '  startJob(s, "b", 0, 100);',
          '  reclaimExpired(s, 100);',
          '  expect(s.get("b")?.state).toBe("failed");',
          '  expect(() => cancelJob(s, "b")).toThrow("E_TERMINAL_STATE");',
          '});',
          '',
        ].join('\n'),
      },
      commands: ['bun test'],
    },
  },
];
