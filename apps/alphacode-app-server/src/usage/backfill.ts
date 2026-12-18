import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import {
  USAGE_SCOPE_PERSONAL,
  USAGE_SCOPE_TEAM,
  type UsageRecordInput,
  type UsageSource,
} from "./contracts";
import type { UsageStore } from "./store";

interface TraceRunRow {
  trace_id: string;
  namespace: string;
  session_id: string;
  started_at: number;
  body: string;
}

interface SessionRow {
  namespace: string;
  id: string;
  created_at: string;
  updated_at: string;
  body: string;
}

interface TraceSpanLike {
  readonly id?: string;
  readonly kind?: string;
  readonly modelCallId?: string;
  readonly provider?: string;
  readonly modelId?: string;
  readonly startOffsetMs?: number;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
}

interface TraceBodyLike {
  readonly summary?: {
    readonly runId?: string;
    readonly startedAtMs?: number;
    readonly namespace?: string;
    readonly sessionId?: string;
  };
  readonly spans?: readonly TraceSpanLike[];
}

interface SessionTurnLike {
  readonly requestId?: string;
  readonly committedAt?: string;
  readonly run?: {
    readonly runId?: string;
    readonly usage?: {
      readonly inputTokens?: number;
      readonly outputTokens?: number;
      readonly cacheReadTokens?: number;
      readonly cacheWriteTokens?: number;
    };
  };
}

interface SessionBodyLike {
  readonly id?: string;
  readonly agentKey?: string;
  readonly updatedAt?: string;
  readonly metadata?: {
    readonly alphacode?: {
      readonly modelId?: string;
      readonly providerId?: string;
    };
  };
  readonly turns?: readonly SessionTurnLike[];
}

function inferModelFromAgentKey(agentKey: string | undefined): string | undefined {
  if (!agentKey) return undefined;
  const colon = agentKey.indexOf(":");
  if (colon < 0) {
    // Internal agent identifiers without a `:modelId` suffix (e.g. `alphacode-alfi-router-v1`,
    // `alphacode-bot-router-v1`) are router keys, not model IDs.
    return undefined;
  }
  return agentKey.slice(colon + 1).trim() || undefined;
}

function classifyScope(
  namespace: string,
  dbTag: "main" | "teams" | "trace",
): { source: UsageSource; projectId?: string } {
  if (dbTag === "teams") {
    return { source: "team", projectId: namespace || USAGE_SCOPE_TEAM };
  }
  if (
    namespace.startsWith("personal:")
    || namespace === "__alfi__"
    || namespace === USAGE_SCOPE_PERSONAL
  ) {
    return { source: "personal", projectId: USAGE_SCOPE_PERSONAL };
  }
  return { source: "chat", projectId: namespace || undefined };
}

function parseTimestampMs(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function readTraceRecords(tracesPath: string): { records: UsageRecordInput[]; coveredRuns: Set<string> } {
  const records: UsageRecordInput[] = [];
  const coveredRuns = new Set<string>();
  if (!existsSync(tracesPath)) return { records, coveredRuns };

  let db: Database | undefined;
  try {
    db = new Database(tracesPath, { readonly: true });
    db.exec("PRAGMA busy_timeout = 2000;");
    const rows = db.query<TraceRunRow, []>(
      "SELECT trace_id, namespace, session_id, started_at, body FROM trace_runs",
    ).all();

    for (const row of rows) {
      let body: TraceBodyLike;
      try {
        body = JSON.parse(row.body) as TraceBodyLike;
      } catch {
        continue;
      }
      const runId = body.summary?.runId?.trim();
      const baseMs = typeof body.summary?.startedAtMs === "number" && Number.isFinite(body.summary.startedAtMs)
        ? body.summary.startedAtMs
        : row.started_at;
      const spans = Array.isArray(body.spans) ? body.spans : [];
      const scope = classifyScope(row.namespace, "trace");
      let recordedForRun = false;

      for (const span of spans) {
        if (span.kind !== "model") continue;
        const inputTokens = span.inputTokens ?? 0;
        const outputTokens = span.outputTokens ?? 0;
        const cacheReadTokens = span.cacheReadTokens ?? 0;
        const cacheWriteTokens = span.cacheWriteTokens ?? 0;
        if (inputTokens <= 0 && outputTokens <= 0 && cacheReadTokens <= 0 && cacheWriteTokens <= 0) {
          continue;
        }
        const offset = typeof span.startOffsetMs === "number" && Number.isFinite(span.startOffsetMs)
          ? span.startOffsetMs
          : 0;
        const deterministicId = runId && span.modelCallId
          ? `call:${runId}:${span.modelCallId}`
          : `trace:${row.trace_id}:${span.id ?? records.length}`;
        records.push({
          id: deterministicId,
          timestampMs: Math.max(0, Math.trunc(baseMs + offset)),
          source: scope.source,
          projectId: scope.projectId,
          sessionId: row.session_id || body.summary?.sessionId || undefined,
          runId: runId || undefined,
          providerId: span.provider ?? "",
          modelId: span.modelId || "unknown",
          inputTokens,
          outputTokens,
          cacheReadTokens,
          cacheWriteTokens,
        });
        recordedForRun = true;
      }

      if (recordedForRun && runId) {
        coveredRuns.add(runId);
      }
    }
  } catch {
    // Best-effort backfill: ignore missing tables or locked trace DB.
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }

  return { records, coveredRuns };
}

function readSessionRecords(
  databasePath: string,
  dbTag: "main" | "teams",
  coveredRuns: ReadonlySet<string>,
): UsageRecordInput[] {
  const records: UsageRecordInput[] = [];
  if (!existsSync(databasePath)) return records;

  let db: Database | undefined;
  try {
    db = new Database(databasePath, { readonly: true });
    db.exec("PRAGMA busy_timeout = 2000;");
    const rows = db.query<SessionRow, []>(
      "SELECT namespace, id, created_at, updated_at, body FROM sessions WHERE deleted = 0 AND body IS NOT NULL",
    ).all();

    for (const row of rows) {
      let body: SessionBodyLike;
      try {
        body = JSON.parse(row.body) as SessionBodyLike;
      } catch {
        continue;
      }
      const turns = Array.isArray(body.turns) ? body.turns : [];
      if (turns.length === 0) continue;

      const modelId = body.metadata?.alphacode?.modelId?.trim() || inferModelFromAgentKey(body.agentKey);
      if (!modelId) continue;
      const providerId = body.metadata?.alphacode?.providerId?.trim() ?? "";
      const scope = classifyScope(row.namespace, dbTag);
      const fallbackMs = parseTimestampMs(body.updatedAt ?? row.updated_at ?? row.created_at, Date.now());

      for (let idx = 0; idx < turns.length; idx++) {
        const turn = turns[idx];
        const usage = turn?.run?.usage;
        if (!usage) continue;
        const runId = turn.run?.runId?.trim();
        if (runId && coveredRuns.has(runId)) continue;

        const inputTokens = usage.inputTokens ?? 0;
        const outputTokens = usage.outputTokens ?? 0;
        const cacheReadTokens = usage.cacheReadTokens ?? 0;
        const cacheWriteTokens = usage.cacheWriteTokens ?? 0;
        if (inputTokens <= 0 && outputTokens <= 0 && cacheReadTokens <= 0 && cacheWriteTokens <= 0) {
          continue;
        }

        const turnKey = turn.requestId?.trim() || runId || String(idx);
        records.push({
          id: `session:${dbTag}:${row.namespace}:${row.id}:${turnKey}`,
          timestampMs: parseTimestampMs(turn.committedAt, fallbackMs),
          source: scope.source,
          projectId: scope.projectId,
          sessionId: row.id,
          runId: runId || undefined,
          providerId,
          modelId,
          inputTokens,
          outputTokens,
          cacheReadTokens,
          cacheWriteTokens,
        });
      }
    }
  } catch {
    // Best-effort backfill: ignore missing tables or locked session DB.
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }

  return records;
}

export function backfillUsageStore(options: {
  readonly store: UsageStore;
  readonly databasePath: string;
  readonly tracesPath?: string;
}): { inserted: number } {
  options.store.purgeLegacyUnknownBackfill();
  const coveredRuns = options.store.listRecordedRunIds();
  let inserted = 0;

  if (options.tracesPath) {
    const traceData = readTraceRecords(options.tracesPath);
    if (traceData.records.length > 0) {
      inserted += options.store.recordBatch(traceData.records);
    }
    for (const runId of traceData.coveredRuns) {
      coveredRuns.add(runId);
    }
  }

  const mainRecords = readSessionRecords(options.databasePath, "main", coveredRuns);
  if (mainRecords.length > 0) {
    inserted += options.store.recordBatch(mainRecords);
  }

  const teamsDbPath = `${options.databasePath}.teams-workers.db`;
  const teamRecords = readSessionRecords(teamsDbPath, "teams", coveredRuns);
  if (teamRecords.length > 0) {
    inserted += options.store.recordBatch(teamRecords);
  }

  return { inserted };
}
