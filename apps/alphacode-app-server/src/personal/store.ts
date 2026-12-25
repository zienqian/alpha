import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { MergeCheckpoint } from "./worktree";
import type {
  PersonalConnectorRecord,
  PersonalConnectorStatus,
  PersonalConnectorType,
  PersonalIsolationMode,
  PersonalLinkRecord,
  PersonalPendingConfirm,
  PersonalScheduleRecord,
  PersonalTaskKind,
  PersonalTaskRecord,
  PersonalTaskStatus,
} from "./contracts";

interface TaskRow {
  id: string;
  short_id: string;
  title: string;
  goal: string;
  kind: string;
  project_id: string | null;
  workspace_root: string;
  isolation_mode: string;
  worktree_path: string | null;
  worktree_branch: string | null;
  base_commit: string | null;
  worker_session_id: string;
  status: string;
  pending_confirm: string | null;
  result_summary: string | null;
  output_ref: string | null;
  last_activity_at: string;
  created_at: string;
  updated_at: string;
}

interface ScheduleRow {
  id: string;
  name: string;
  prompt: string;
  project_id: string | null;
  schedule_json: string;
  auto_archive_noop: number;
  enabled: number;
  last_run_at: string | null;
  next_run_at: string | null;
  created_at: string;
  updated_at: string;
}

interface LinkRow {
  from_id: string;
  to_id: string;
  relation: string;
  created_at: string;
}

interface ConnectorRow {
  id: string;
  type: string;
  name: string;
  enabled: number;
  config_json: string;
  status: string;
  status_message: string | null;
  last_checked_at: string | null;
  created_at: string;
  updated_at: string;
}

function parseStringRecord(raw: string | null): Record<string, string> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "string") out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function toConnectorRecord(row: ConnectorRow): PersonalConnectorRecord {
  return {
    id: row.id,
    type: row.type as PersonalConnectorType,
    name: row.name,
    enabled: row.enabled !== 0,
    config: parseStringRecord(row.config_json),
    status: row.status as PersonalConnectorStatus,
    ...(row.status_message ? { statusMessage: row.status_message } : {}),
    ...(row.last_checked_at ? { lastCheckedAt: row.last_checked_at } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function parseConfirm(raw: string | null): PersonalPendingConfirm | undefined {
  if (!raw) return undefined;
  try {
    return JSON.parse(raw) as PersonalPendingConfirm;
  } catch {
    return undefined;
  }
}

function toTaskRecord(row: TaskRow): PersonalTaskRecord {
  return {
    id: row.id,
    shortId: row.short_id,
    title: row.title,
    goal: row.goal,
    kind: row.kind as PersonalTaskKind,
    ...(row.project_id ? { projectId: row.project_id } : {}),
    workspaceRoot: row.workspace_root,
    isolationMode: row.isolation_mode as PersonalIsolationMode,
    ...(row.worktree_path ? { worktreePath: row.worktree_path } : {}),
    ...(row.worktree_branch ? { worktreeBranch: row.worktree_branch } : {}),
    ...(row.base_commit ? { baseCommit: row.base_commit } : {}),
    workerSessionId: row.worker_session_id,
    status: row.status as PersonalTaskStatus,
    ...(row.pending_confirm ? { pendingConfirm: parseConfirm(row.pending_confirm) } : {}),
    ...(row.result_summary ? { resultSummary: row.result_summary } : {}),
    ...(row.output_ref ? { outputRef: row.output_ref } : {}),
    lastActivityAt: row.last_activity_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toScheduleRecord(row: ScheduleRow): PersonalScheduleRecord {
  return {
    id: row.id,
    name: row.name,
    prompt: row.prompt,
    ...(row.project_id ? { projectId: row.project_id } : {}),
    scheduleJson: row.schedule_json,
    autoArchiveNoop: row.auto_archive_noop !== 0,
    enabled: row.enabled !== 0,
    ...(row.last_run_at ? { lastRunAt: row.last_run_at } : {}),
    ...(row.next_run_at ? { nextRunAt: row.next_run_at } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export interface PersonalStore {
  listMergeJournals(): { taskId: string; checkpoint: MergeCheckpoint }[];
  saveMergeJournal(taskId: string, checkpoint: MergeCheckpoint): void;
  clearMergeJournal(taskId: string): void;
  settleMergeJournal(taskId: string, patch: Parameters<PersonalStore["updateTask"]>[1]): void;
  getMeta(key: string): string | undefined;
  setMeta(key: string, value: string): void;
  createTask(task: PersonalTaskRecord): PersonalTaskRecord;
  getTask(id: string): PersonalTaskRecord | undefined;
  listTasks(options?: { limit?: number; statuses?: readonly PersonalTaskStatus[] }): PersonalTaskRecord[];
  updateTask(id: string, patch: {
    status?: PersonalTaskStatus;
    pendingConfirm?: PersonalPendingConfirm | null;
    resultSummary?: string | null;
    outputRef?: string | null;
    worktreePath?: string | null;
    worktreeBranch?: string | null;
    baseCommit?: string | null;
    lastActivityAt?: string;
    updatedAt?: string;
  }): PersonalTaskRecord | undefined;
  recoverInterrupted(): number;
  upsertLink(link: PersonalLinkRecord): void;
  listLinks(fromId: string): PersonalLinkRecord[];
  createSchedule(schedule: PersonalScheduleRecord): PersonalScheduleRecord;
  getSchedule(id: string): PersonalScheduleRecord | undefined;
  listSchedules(): PersonalScheduleRecord[];
  updateSchedule(id: string, patch: {
    name?: string;
    prompt?: string;
    projectId?: string | null;
    scheduleJson?: string;
    autoArchiveNoop?: boolean;
    enabled?: boolean;
    lastRunAt?: string | null;
    nextRunAt?: string | null;
    updatedAt?: string;
  }): PersonalScheduleRecord | undefined;
  deleteSchedule(id: string): boolean;
  upsertConnector(connector: PersonalConnectorRecord): PersonalConnectorRecord;
  getConnector(id: string): PersonalConnectorRecord | undefined;
  listConnectors(): PersonalConnectorRecord[];
  deleteConnector(id: string): boolean;
  close(): void;
}

export function createPersonalStore(filename: string): PersonalStore {
  mkdirSync(dirname(filename), { recursive: true });
  const db = new Database(filename, { create: true, strict: true });
  db.exec("PRAGMA journal_mode = WAL;");
  // Merge intent must reach durable storage before Git or worktree cleanup.
  db.exec("PRAGMA synchronous = FULL;");
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS personal_merge_journal (
      task_id TEXT PRIMARY KEY,
      checkpoint_json TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS personal_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS personal_tasks (
      id TEXT PRIMARY KEY,
      short_id TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL,
      goal TEXT NOT NULL,
      kind TEXT NOT NULL,
      project_id TEXT,
      workspace_root TEXT NOT NULL,
      isolation_mode TEXT NOT NULL,
      worktree_path TEXT,
      worktree_branch TEXT,
      base_commit TEXT,
      worker_session_id TEXT NOT NULL,
      status TEXT NOT NULL,
      pending_confirm TEXT,
      result_summary TEXT,
      output_ref TEXT,
      last_activity_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_personal_tasks_status
      ON personal_tasks(status, updated_at DESC);

    CREATE TABLE IF NOT EXISTS personal_schedules (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      prompt TEXT NOT NULL,
      project_id TEXT,
      schedule_json TEXT NOT NULL,
      auto_archive_noop INTEGER NOT NULL DEFAULT 1,
      enabled INTEGER NOT NULL DEFAULT 1,
      last_run_at TEXT,
      next_run_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS personal_links (
      from_id TEXT NOT NULL,
      to_id TEXT NOT NULL,
      relation TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (from_id, to_id, relation)
    );

    CREATE TABLE IF NOT EXISTS personal_connectors (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL,
      name TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      config_json TEXT NOT NULL DEFAULT '{}',
      status TEXT NOT NULL DEFAULT 'disconnected',
      status_message TEXT,
      last_checked_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);

  const qGetMeta = db.query<{ value: string }, [string]>("SELECT value FROM personal_meta WHERE key = ?1");
  const qSetMeta = db.query("INSERT INTO personal_meta(key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value");
  const qGetTask = db.query<TaskRow, [string]>("SELECT * FROM personal_tasks WHERE id = ?1 OR short_id = ?1 LIMIT 1");
  const qInsertTask = db.query(`
    INSERT INTO personal_tasks (
      id, short_id, title, goal, kind, project_id, workspace_root, isolation_mode,
      worktree_path, worktree_branch, base_commit, worker_session_id, status,
      pending_confirm, result_summary, output_ref, last_activity_at, created_at, updated_at
    ) VALUES (
      ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8,
      ?9, ?10, ?11, ?12, ?13,
      ?14, ?15, ?16, ?17, ?18, ?19
    )
  `);
  const qListAllTasks = db.query<TaskRow, [number]>("SELECT * FROM personal_tasks ORDER BY updated_at DESC LIMIT ?1");
  const qUpsertLink = db.query(`
    INSERT OR IGNORE INTO personal_links (from_id, to_id, relation, created_at)
    VALUES (?1, ?2, ?3, ?4)
  `);
  const qListLinks = db.query<LinkRow, [string]>("SELECT * FROM personal_links WHERE from_id = ?1 ORDER BY created_at DESC");
  const qInsertSchedule = db.query(`
    INSERT INTO personal_schedules (
      id, name, prompt, project_id, schedule_json, auto_archive_noop, enabled,
      last_run_at, next_run_at, created_at, updated_at
    ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
  `);
  const qListSchedules = db.query<ScheduleRow, []>("SELECT * FROM personal_schedules ORDER BY updated_at DESC");
  const qGetSchedule = db.query<ScheduleRow, [string]>("SELECT * FROM personal_schedules WHERE id = ?1");
  const qDeleteSchedule = db.query("DELETE FROM personal_schedules WHERE id = ?1");

  const store: PersonalStore = {
    listMergeJournals() {
      return db.query<{ task_id: string; checkpoint_json: string }, []>("SELECT * FROM personal_merge_journal").all()
        .map(row => ({ taskId: row.task_id, checkpoint: JSON.parse(row.checkpoint_json) as MergeCheckpoint }));
    },
    saveMergeJournal(taskId, checkpoint) {
      db.query("INSERT INTO personal_merge_journal VALUES (?1, ?2) ON CONFLICT(task_id) DO UPDATE SET checkpoint_json = excluded.checkpoint_json")
        .run(taskId, JSON.stringify(checkpoint));
    },
    clearMergeJournal(taskId) {
      db.query("DELETE FROM personal_merge_journal WHERE task_id = ?1").run(taskId);
    },
    settleMergeJournal(taskId, patch) {
      db.transaction(() => {
        store.updateTask(taskId, patch);
        store.clearMergeJournal(taskId);
      })();
    },
    getMeta(key) {
      return qGetMeta.get(key)?.value;
    },

    setMeta(key, value) {
      qSetMeta.run(key, value);
    },

    createTask(task) {
      qInsertTask.run(
        task.id,
        task.shortId,
        task.title,
        task.goal,
        task.kind,
        task.projectId ?? null,
        task.workspaceRoot,
        task.isolationMode,
        task.worktreePath ?? null,
        task.worktreeBranch ?? null,
        task.baseCommit ?? null,
        task.workerSessionId,
        task.status,
        task.pendingConfirm ? JSON.stringify(task.pendingConfirm) : null,
        task.resultSummary ?? null,
        task.outputRef ?? null,
        task.lastActivityAt,
        task.createdAt,
        task.updatedAt,
      );
      return task;
    },

    getTask(id) {
      const row = qGetTask.get(id);
      return row ? toTaskRecord(row) : undefined;
    },

    listTasks(options = {}) {
      const limit = options.limit ?? 50;
      const all = qListAllTasks.all(limit).map(toTaskRecord);
      if (!options.statuses?.length) return all;
      const allowed = new Set(options.statuses);
      return all.filter(task => allowed.has(task.status));
    },

    updateTask(id, patch) {
      const existing = qGetTask.get(id);
      if (!existing) return undefined;
      const now = patch.updatedAt ?? new Date().toISOString();
      const nextStatus = patch.status ?? existing.status;
      const nextConfirm = patch.pendingConfirm === undefined
        ? existing.pending_confirm
        : patch.pendingConfirm === null ? null : JSON.stringify(patch.pendingConfirm);
      const nextSummary = patch.resultSummary === undefined ? existing.result_summary : patch.resultSummary;
      const nextOutputRef = patch.outputRef === undefined ? existing.output_ref : patch.outputRef;
      const nextWorktreePath = patch.worktreePath === undefined ? existing.worktree_path : patch.worktreePath;
      const nextWorktreeBranch = patch.worktreeBranch === undefined ? existing.worktree_branch : patch.worktreeBranch;
      const nextBaseCommit = patch.baseCommit === undefined ? existing.base_commit : patch.baseCommit;
      const nextActivity = patch.lastActivityAt ?? now;
      db.query(`
        UPDATE personal_tasks
        SET status = ?1, pending_confirm = ?2, result_summary = ?3, output_ref = ?4,
            worktree_path = ?5, worktree_branch = ?6, base_commit = ?7, last_activity_at = ?8, updated_at = ?9
        WHERE id = ?10
      `).run(
        nextStatus,
        nextConfirm,
        nextSummary,
        nextOutputRef,
        nextWorktreePath,
        nextWorktreeBranch,
        nextBaseCommit,
        nextActivity,
        now,
        existing.id,
      );
      const updated = qGetTask.get(existing.id);
      return updated ? toTaskRecord(updated) : undefined;
    },

    recoverInterrupted() {
      const now = new Date().toISOString();
      const res = db.query(`
        UPDATE personal_tasks
        SET status = 'interrupted', pending_confirm = NULL, updated_at = ?1
        WHERE status IN ('queued', 'running', 'waiting_confirm')
          AND NOT (status = 'waiting_confirm' AND COALESCE(json_extract(pending_confirm, '$.kind'), '') = 'merge_worktree')
      `).run(now);
      return res.changes;
    },

    upsertLink(link) {
      qUpsertLink.run(link.fromId, link.toId, link.relation, link.createdAt);
    },

    listLinks(fromId) {
      return qListLinks.all(fromId).map(row => ({
        fromId: row.from_id,
        toId: row.to_id,
        relation: row.relation,
        createdAt: row.created_at,
      }));
    },

    createSchedule(schedule) {
      qInsertSchedule.run(
        schedule.id,
        schedule.name,
        schedule.prompt,
        schedule.projectId ?? null,
        schedule.scheduleJson,
        schedule.autoArchiveNoop ? 1 : 0,
        schedule.enabled ? 1 : 0,
        schedule.lastRunAt ?? null,
        schedule.nextRunAt ?? null,
        schedule.createdAt,
        schedule.updatedAt,
      );
      return schedule;
    },

    getSchedule(id) {
      const row = qGetSchedule.get(id);
      return row ? toScheduleRecord(row) : undefined;
    },

    listSchedules() {
      return qListSchedules.all().map(toScheduleRecord);
    },

    updateSchedule(id, patch) {
      const existing = qGetSchedule.get(id);
      if (!existing) return undefined;
      const now = patch.updatedAt ?? new Date().toISOString();
      db.query(`
        UPDATE personal_schedules
        SET name = ?1,
            prompt = ?2,
            project_id = ?3,
            schedule_json = ?4,
            auto_archive_noop = ?5,
            enabled = ?6,
            last_run_at = ?7,
            next_run_at = ?8,
            updated_at = ?9
        WHERE id = ?10
      `).run(
        patch.name ?? existing.name,
        patch.prompt ?? existing.prompt,
        patch.projectId === undefined ? existing.project_id : patch.projectId,
        patch.scheduleJson ?? existing.schedule_json,
        patch.autoArchiveNoop === undefined ? existing.auto_archive_noop : patch.autoArchiveNoop ? 1 : 0,
        patch.enabled === undefined ? existing.enabled : patch.enabled ? 1 : 0,
        patch.lastRunAt === undefined ? existing.last_run_at : patch.lastRunAt,
        patch.nextRunAt === undefined ? existing.next_run_at : patch.nextRunAt,
        now,
        id,
      );
      const updated = qGetSchedule.get(id);
      return updated ? toScheduleRecord(updated) : undefined;
    },

    deleteSchedule(id) {
      return qDeleteSchedule.run(id).changes > 0;
    },

    upsertConnector(connector) {
      db.query(`
        INSERT INTO personal_connectors (
          id, type, name, enabled, config_json, status, status_message, last_checked_at, created_at, updated_at
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
        ON CONFLICT(id) DO UPDATE SET
          type = excluded.type,
          name = excluded.name,
          enabled = excluded.enabled,
          config_json = excluded.config_json,
          status = excluded.status,
          status_message = excluded.status_message,
          last_checked_at = excluded.last_checked_at,
          updated_at = excluded.updated_at
      `).run(
        connector.id,
        connector.type,
        connector.name,
        connector.enabled ? 1 : 0,
        JSON.stringify(connector.config),
        connector.status,
        connector.statusMessage ?? null,
        connector.lastCheckedAt ?? null,
        connector.createdAt,
        connector.updatedAt,
      );
      const saved = db.query<ConnectorRow, [string]>("SELECT * FROM personal_connectors WHERE id = ?1").get(connector.id);
      return saved ? toConnectorRecord(saved) : connector;
    },

    getConnector(id) {
      const row = db.query<ConnectorRow, [string]>("SELECT * FROM personal_connectors WHERE id = ?1").get(id);
      return row ? toConnectorRecord(row) : undefined;
    },

    listConnectors() {
      return db.query<ConnectorRow, []>("SELECT * FROM personal_connectors ORDER BY created_at ASC").all().map(toConnectorRecord);
    },

    deleteConnector(id) {
      return db.query("DELETE FROM personal_connectors WHERE id = ?1").run(id).changes > 0;
    },

    close() {
      db.close();
    },
  };
  return store;
}
