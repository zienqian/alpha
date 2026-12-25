import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { UsageRecordInput, UsageSource } from "./contracts";

export interface StoredUsageEvent {
  readonly id: string;
  readonly timestampMs: number;
  readonly source: UsageSource;
  readonly projectId: string | null;
  readonly sessionId: string | null;
  readonly runId: string | null;
  readonly providerId: string;
  readonly modelId: string;
  readonly inputTokens: number;
  readonly uncachedInputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
}

export interface UsageStore {
  record(input: UsageRecordInput): void;
  recordBatch(inputs: readonly UsageRecordInput[]): number;
  listEvents(fromMs: number, toMs: number): StoredUsageEvent[];
  listRecordedRunIds(): Set<string>;
  purgeLegacyUnknownBackfill(): number;
  getMeta(key: string): string | undefined;
  setMeta(key: string, value: string): void;
  close(): void;
}

function safeInt(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0;
  return Math.trunc(value);
}

interface NormalizedRow {
  readonly id: string;
  readonly timestampMs: number;
  readonly source: UsageSource;
  readonly projectId: string | null;
  readonly sessionId: string | null;
  readonly runId: string | null;
  readonly providerId: string;
  readonly modelId: string;
  readonly inputTokens: number;
  readonly uncachedInputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
}

function normalizeRecord(input: UsageRecordInput): NormalizedRow | undefined {
  const inputTokens = safeInt(input.inputTokens);
  const outputTokens = safeInt(input.outputTokens);
  const rawCacheRead = safeInt(input.cacheReadTokens);
  const rawCacheWrite = safeInt(input.cacheWriteTokens);
  if (inputTokens === 0 && outputTokens === 0 && rawCacheRead === 0 && rawCacheWrite === 0) {
    return undefined;
  }

  const effectiveInput = inputTokens > 0 ? inputTokens : rawCacheRead + rawCacheWrite;
  const cacheReadTokens = Math.min(rawCacheRead, effectiveInput);
  const remainingAfterRead = Math.max(0, effectiveInput - cacheReadTokens);
  const cacheWriteTokens = Math.min(rawCacheWrite, remainingAfterRead);
  const uncachedInputTokens = Math.max(0, effectiveInput - cacheReadTokens - cacheWriteTokens);
  const totalTokens = effectiveInput + outputTokens;

  const timestampMs = Number.isFinite(input.timestampMs) && input.timestampMs > 0
    ? Math.trunc(input.timestampMs)
    : Date.now();
  const modelId = input.modelId.trim() || "unknown";
  const providerId = (input.providerId ?? "").trim();

  return {
    id: input.id,
    timestampMs,
    source: input.source,
    projectId: input.projectId?.trim() || null,
    sessionId: input.sessionId?.trim() || null,
    runId: input.runId?.trim() || null,
    providerId,
    modelId,
    inputTokens: effectiveInput,
    uncachedInputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    outputTokens,
    totalTokens,
  };
}

interface DbEventRow {
  id: string;
  timestamp_ms: number;
  source: string;
  project_id: string | null;
  session_id: string | null;
  run_id: string | null;
  provider_id: string;
  model_id: string;
  input_tokens: number;
  uncached_input_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  output_tokens: number;
  total_tokens: number;
}

export function createUsageStore(filename: string): UsageStore {
  if (filename !== ":memory:") {
    mkdirSync(dirname(filename), { recursive: true });
  }
  const db = new Database(filename, { create: true });
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    PRAGMA synchronous = NORMAL;

    CREATE TABLE IF NOT EXISTS usage_events (
      id TEXT PRIMARY KEY,
      timestamp_ms INTEGER NOT NULL,
      source TEXT NOT NULL,
      project_id TEXT,
      session_id TEXT,
      run_id TEXT,
      provider_id TEXT NOT NULL,
      model_id TEXT NOT NULL,
      input_tokens INTEGER NOT NULL,
      uncached_input_tokens INTEGER NOT NULL,
      cache_read_tokens INTEGER NOT NULL,
      cache_write_tokens INTEGER NOT NULL,
      output_tokens INTEGER NOT NULL,
      total_tokens INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_usage_events_ts ON usage_events(timestamp_ms DESC);
    CREATE INDEX IF NOT EXISTS idx_usage_events_project_ts ON usage_events(project_id, timestamp_ms DESC);
    CREATE INDEX IF NOT EXISTS idx_usage_events_provider_ts ON usage_events(provider_id, timestamp_ms DESC);

    CREATE TABLE IF NOT EXISTS usage_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);

  const insertStmt = db.prepare(`
    INSERT OR IGNORE INTO usage_events (
      id,
      timestamp_ms,
      source,
      project_id,
      session_id,
      run_id,
      provider_id,
      model_id,
      input_tokens,
      uncached_input_tokens,
      cache_read_tokens,
      cache_write_tokens,
      output_tokens,
      total_tokens
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const listStmt = db.prepare<DbEventRow, [number, number]>(`
    SELECT
      id,
      timestamp_ms,
      source,
      project_id,
      session_id,
      run_id,
      provider_id,
      model_id,
      input_tokens,
      uncached_input_tokens,
      cache_read_tokens,
      cache_write_tokens,
      output_tokens,
      total_tokens
    FROM usage_events
    WHERE timestamp_ms >= ? AND timestamp_ms <= ?
    ORDER BY timestamp_ms ASC
  `);

  const getMetaStmt = db.prepare<{ value: string }, [string]>(`
    SELECT value FROM usage_meta WHERE key = ?
  `);

  const setMetaStmt = db.prepare(`
    INSERT INTO usage_meta (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `);

  const listRunIdsStmt = db.prepare<{ run_id: string }, []>(`
    SELECT DISTINCT run_id FROM usage_events WHERE run_id IS NOT NULL AND run_id != ''
  `);

  const purgeLegacyUnknownBackfillStmt = db.prepare(`
    DELETE FROM usage_events
    WHERE id LIKE 'session:%'
      AND (
        model_id = 'unknown'
        OR (model_id LIKE 'alphacode-%-v%' AND model_id NOT LIKE '%:%')
      )
  `);

  let closed = false;

  const insertRow = (row: NormalizedRow): number => {
    const result = insertStmt.run(
      row.id,
      row.timestampMs,
      row.source,
      row.projectId,
      row.sessionId,
      row.runId,
      row.providerId,
      row.modelId,
      row.inputTokens,
      row.uncachedInputTokens,
      row.cacheReadTokens,
      row.cacheWriteTokens,
      row.outputTokens,
      row.totalTokens,
    );
    return result.changes;
  };

  const insertBatchTx = db.transaction((rows: readonly NormalizedRow[]) => {
    let inserted = 0;
    for (const row of rows) {
      inserted += insertRow(row);
    }
    return inserted;
  });

  return {
    record(input) {
      if (closed) return;
      const row = normalizeRecord(input);
      if (!row) return;
      insertRow(row);
    },

    recordBatch(inputs) {
      if (closed || inputs.length === 0) return 0;
      const rows: NormalizedRow[] = [];
      for (const input of inputs) {
        const row = normalizeRecord(input);
        if (row) rows.push(row);
      }
      if (rows.length === 0) return 0;
      return insertBatchTx(rows);
    },

    listEvents(fromMs, toMs) {
      if (closed) return [];
      const rows = listStmt.all(Math.trunc(fromMs), Math.trunc(toMs));
      return rows.map(row => ({
        id: row.id,
        timestampMs: row.timestamp_ms,
        source: row.source as UsageSource,
        projectId: row.project_id,
        sessionId: row.session_id,
        runId: row.run_id,
        providerId: row.provider_id,
        modelId: row.model_id,
        inputTokens: row.input_tokens,
        uncachedInputTokens: row.uncached_input_tokens,
        cacheReadTokens: row.cache_read_tokens,
        cacheWriteTokens: row.cache_write_tokens,
        outputTokens: row.output_tokens,
        totalTokens: row.total_tokens,
      }));
    },

    listRecordedRunIds() {
      if (closed) return new Set<string>();
      const rows = listRunIdsStmt.all();
      const set = new Set<string>();
      for (const row of rows) {
        if (row.run_id) set.add(row.run_id);
      }
      return set;
    },

    purgeLegacyUnknownBackfill() {
      if (closed) return 0;
      return purgeLegacyUnknownBackfillStmt.run().changes;
    },

    getMeta(key) {
      if (closed) return undefined;
      return getMetaStmt.get(key)?.value;
    },

    setMeta(key, value) {
      if (closed) return;
      setMetaStmt.run(key, value);
    },

    close() {
      if (closed) return;
      closed = true;
      insertStmt.finalize();
      listStmt.finalize();
      getMetaStmt.finalize();
      setMetaStmt.finalize();
      listRunIdsStmt.finalize();
      purgeLegacyUnknownBackfillStmt.finalize();
      db.close();
    },
  };
}
