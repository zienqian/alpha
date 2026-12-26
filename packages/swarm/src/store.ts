import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { Database } from "bun:sqlite";
import {
  SWARM_DEFAULT_MAX_WORKERS,
  SWARM_HARD_MAX_WORKERS,
  isActiveWorkerState,
  isValidWorkerName,
  type SwarmLeadMode,
  type SwarmMessageKind,
  type SwarmMessageRecord,
  type SwarmProtocolKind,
  type SwarmProtocolRecord,
  type SwarmProtocolStatus,
  type SwarmRecord,
  type SwarmResult,
  type SwarmStatus,
  type SwarmTaskRecord,
  type SwarmTaskStatus,
  type SwarmWorkerRecord,
  type SwarmWorkerState,
  type SwarmWorkspaceMode,
} from "./contracts";

interface SwarmRow {
  id: string;
  session_id: string;
  title: string;
  lead_mode: SwarmLeadMode;
  status: SwarmStatus;
  max_workers: number;
  created_at: string;
  updated_at: string;
}

interface WorkerRow {
  id: string;
  swarm_id: string;
  name: string;
  role: string;
  brief: string;
  model_id: string | null;
  read_only: number;
  auto_shutdown: number;
  require_plan_approval: number;
  plan_approved: number;
  workspace_mode: SwarmWorkspaceMode;
  worktree_path: string | null;
  worktree_branch: string | null;
  worktree_base_branch: string | null;
  worktree_base_commit: string | null;
  worktree_repo_root: string | null;
  state: SwarmWorkerState;
  turns_completed: number;
  last_summary: string | null;
  created_at: string;
  updated_at: string;
}

interface TaskRow {
  id: string;
  swarm_id: string;
  title: string;
  description: string;
  status: SwarmTaskStatus;
  owner_worker: string | null;
  blocked_by_json: string;
  result_summary: string | null;
  version: number;
  created_at: string;
  updated_at: string;
}

interface MessageRow {
  id: string;
  swarm_id: string;
  from_actor: string;
  to_actor: string;
  kind: SwarmMessageKind;
  request_id: string | null;
  content: string;
  approved: number | null;
  read_at: string | null;
  created_at: string;
}

interface ProtocolRow {
  request_id: string;
  swarm_id: string;
  kind: SwarmProtocolKind;
  sender: string;
  target: string;
  status: SwarmProtocolStatus;
  payload: string;
  response_note: string | null;
  created_at: string;
  resolved_at: string | null;
}

function nowIso(): string {
  return new Date().toISOString();
}

function mapSwarm(row: SwarmRow): SwarmRecord {
  return Object.freeze({
    id: row.id,
    sessionId: row.session_id,
    title: row.title,
    leadMode: row.lead_mode,
    status: row.status,
    maxWorkers: row.max_workers,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
}

function mapWorker(row: WorkerRow): SwarmWorkerRecord {
  return Object.freeze({
    id: row.id,
    swarmId: row.swarm_id,
    name: row.name,
    role: row.role,
    brief: row.brief,
    ...(row.model_id ? { modelId: row.model_id } : {}),
    readOnly: row.read_only !== 0,
    autoShutdown: row.auto_shutdown !== 0,
    requirePlanApproval: row.require_plan_approval !== 0,
    planApproved: row.plan_approved !== 0,
    workspaceMode: row.workspace_mode,
    ...(row.worktree_path ? { worktreePath: row.worktree_path } : {}),
    ...(row.worktree_branch ? { worktreeBranch: row.worktree_branch } : {}),
    ...(row.worktree_base_branch ? { worktreeBaseBranch: row.worktree_base_branch } : {}),
    ...(row.worktree_base_commit ? { worktreeBaseCommit: row.worktree_base_commit } : {}),
    ...(row.worktree_repo_root ? { worktreeRepoRoot: row.worktree_repo_root } : {}),
    state: row.state,
    turnsCompleted: row.turns_completed,
    ...(row.last_summary ? { lastSummary: row.last_summary } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
}

function parseBlockedBy(raw: string): readonly string[] {
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return Object.freeze([]);
    return Object.freeze(parsed.filter((item): item is string => typeof item === "string" && item.length > 0));
  } catch {
    return Object.freeze([]);
  }
}

function mapTask(row: TaskRow): SwarmTaskRecord {
  return Object.freeze({
    id: row.id,
    swarmId: row.swarm_id,
    title: row.title,
    description: row.description,
    status: row.status,
    ...(row.owner_worker ? { ownerWorker: row.owner_worker } : {}),
    blockedBy: parseBlockedBy(row.blocked_by_json),
    ...(row.result_summary ? { resultSummary: row.result_summary } : {}),
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
}

function mapMessage(row: MessageRow): SwarmMessageRecord {
  return Object.freeze({
    id: row.id,
    swarmId: row.swarm_id,
    fromActor: row.from_actor,
    toActor: row.to_actor,
    kind: row.kind,
    ...(row.request_id ? { requestId: row.request_id } : {}),
    content: row.content,
    ...(row.approved !== null ? { approved: row.approved !== 0 } : {}),
    ...(row.read_at ? { readAt: row.read_at } : {}),
    createdAt: row.created_at,
  });
}

function mapProtocol(row: ProtocolRow): SwarmProtocolRecord {
  return Object.freeze({
    requestId: row.request_id,
    swarmId: row.swarm_id,
    kind: row.kind,
    sender: row.sender,
    target: row.target,
    status: row.status,
    payload: row.payload,
    ...(row.response_note ? { responseNote: row.response_note } : {}),
    createdAt: row.created_at,
    ...(row.resolved_at ? { resolvedAt: row.resolved_at } : {}),
  });
}

/**
 * Checks whether adding edges `taskId -> dep` for each `dep` in `proposedBlockedBy`
 * introduces a cycle in the task dependency graph (SWARM-1).
 */
export function wouldCreateTaskCycle(
  existingDeps: ReadonlyMap<string, readonly string[]>,
  taskId: string,
  proposedBlockedBy: readonly string[],
): boolean {
  for (const dep of proposedBlockedBy) {
    if (dep === taskId) return true;
  }
  const visited = new Set<string>();
  const stack = [...proposedBlockedBy];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined) continue;
    if (current === taskId) return true;
    if (visited.has(current)) continue;
    visited.add(current);
    const upstream = existingDeps.get(current);
    if (upstream) {
      for (const next of upstream) stack.push(next);
    }
  }
  return false;
}

export interface CreateSwarmInput {
  readonly sessionId: string;
  readonly title: string;
  readonly leadMode?: SwarmLeadMode;
  readonly maxWorkers?: number;
}

export interface RegisterWorkerInput {
  readonly swarmId: string;
  readonly name: string;
  readonly role: string;
  readonly brief: string;
  readonly modelId?: string;
  readonly readOnly?: boolean;
  readonly autoShutdown?: boolean;
  readonly requirePlanApproval?: boolean;
  readonly workspaceMode?: SwarmWorkspaceMode;
  readonly worktreePath?: string;
  readonly worktreeBranch?: string;
  readonly worktreeBaseBranch?: string;
  readonly worktreeBaseCommit?: string;
  readonly worktreeRepoRoot?: string;
}

export interface CreateTaskInput {
  readonly swarmId: string;
  readonly id?: string;
  readonly title: string;
  readonly description?: string;
  readonly blockedBy?: readonly string[];
}

export interface UpdateTaskInput {
  readonly swarmId: string;
  readonly taskId: string;
  readonly status?: SwarmTaskStatus;
  readonly resultSummary?: string;
  readonly blockedBy?: readonly string[];
}

export interface UpdateTaskOutput {
  readonly task: SwarmTaskRecord;
  readonly unblockedTaskIds: readonly string[];
}

export interface AppendMessageInput {
  readonly swarmId: string;
  readonly fromActor: string;
  readonly toActor: string;
  readonly kind: SwarmMessageKind;
  readonly requestId?: string;
  readonly content: string;
  readonly approved?: boolean;
}

export interface CreateProtocolInput {
  readonly swarmId: string;
  readonly kind: SwarmProtocolKind;
  readonly sender: string;
  readonly target: string;
  readonly payload: string;
  readonly requestId?: string;
}

export class SwarmStore {
  private readonly db: Database;
  private closed = false;

  constructor(databasePath: string) {
    if (databasePath !== ":memory:") {
      mkdirSync(dirname(databasePath), { recursive: true });
    }
    this.db = new Database(databasePath, { create: true });
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA synchronous = FULL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS swarms (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        title TEXT NOT NULL,
        lead_mode TEXT NOT NULL DEFAULT 'normal',
        status TEXT NOT NULL DEFAULT 'active',
        max_workers INTEGER NOT NULL DEFAULT ${SWARM_DEFAULT_MAX_WORKERS},
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_swarms_session ON swarms(session_id, status);

      CREATE TABLE IF NOT EXISTS swarm_workers (
        id TEXT PRIMARY KEY,
        swarm_id TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        role TEXT NOT NULL,
        brief TEXT NOT NULL,
        model_id TEXT,
        read_only INTEGER NOT NULL DEFAULT 0,
        auto_shutdown INTEGER NOT NULL DEFAULT 0,
        require_plan_approval INTEGER NOT NULL DEFAULT 0,
        plan_approved INTEGER NOT NULL DEFAULT 0,
        workspace_mode TEXT NOT NULL DEFAULT 'inherit',
        worktree_path TEXT,
        worktree_branch TEXT,
        worktree_base_branch TEXT,
        worktree_base_commit TEXT,
        worktree_repo_root TEXT,
        state TEXT NOT NULL DEFAULT 'starting',
        turns_completed INTEGER NOT NULL DEFAULT 0,
        last_summary TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(swarm_id, name)
      );

      CREATE TABLE IF NOT EXISTS swarm_tasks (
        id TEXT PRIMARY KEY,
        swarm_id TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'pending',
        owner_worker TEXT,
        blocked_by_json TEXT NOT NULL DEFAULT '[]',
        result_summary TEXT,
        version INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_swarm_tasks_swarm ON swarm_tasks(swarm_id, status);

      CREATE TABLE IF NOT EXISTS swarm_messages (
        id TEXT PRIMARY KEY,
        swarm_id TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE,
        from_actor TEXT NOT NULL,
        to_actor TEXT NOT NULL,
        kind TEXT NOT NULL,
        request_id TEXT,
        content TEXT NOT NULL,
        approved INTEGER,
        read_at TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_swarm_messages_inbox ON swarm_messages(swarm_id, to_actor, read_at);

      CREATE TABLE IF NOT EXISTS swarm_protocols (
        request_id TEXT PRIMARY KEY,
        swarm_id TEXT NOT NULL REFERENCES swarms(id) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        sender TEXT NOT NULL,
        target TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        payload TEXT NOT NULL,
        response_note TEXT,
        created_at TEXT NOT NULL,
        resolved_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_swarm_protocols_swarm ON swarm_protocols(swarm_id, status);
    `);
  }

  private runImmediate<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const value = fn();
      this.db.exec("COMMIT;");
      return value;
    } catch (error) {
      try { this.db.exec("ROLLBACK;"); } catch { /* ignore */ }
      throw error;
    }
  }

  createSwarm(input: CreateSwarmInput): SwarmRecord {
    const id = `swm_${randomUUID().slice(0, 8)}`;
    const ts = nowIso();
    const maxWorkers = Math.max(1, Math.min(SWARM_HARD_MAX_WORKERS, Math.floor(input.maxWorkers ?? SWARM_DEFAULT_MAX_WORKERS)));
    const leadMode: SwarmLeadMode = input.leadMode === "delegate" ? "delegate" : "normal";
    this.db.query(`
      INSERT INTO swarms (id, session_id, title, lead_mode, status, max_workers, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'active', ?, ?, ?)
    `).run(id, input.sessionId, input.title.trim() || "Swarm", leadMode, maxWorkers, ts, ts);
    const created = this.getSwarm(id);
    if (!created) throw new Error(`Failed to read created swarm "${id}".`);
    return created;
  }

  getSwarm(swarmId: string): SwarmRecord | undefined {
    const row = this.db.query("SELECT * FROM swarms WHERE id = ?").get(swarmId) as SwarmRow | null;
    return row ? mapSwarm(row) : undefined;
  }

  getActiveSwarmForSession(sessionId: string): SwarmRecord | undefined {
    const row = this.db.query(
      "SELECT * FROM swarms WHERE session_id = ? AND status IN ('active', 'shutting_down') ORDER BY created_at DESC LIMIT 1",
    ).get(sessionId) as SwarmRow | null;
    return row ? mapSwarm(row) : undefined;
  }

  setLeadMode(swarmId: string, leadMode: SwarmLeadMode): SwarmRecord | undefined {
    const ts = nowIso();
    this.db.query("UPDATE swarms SET lead_mode = ?, updated_at = ? WHERE id = ?").run(leadMode, ts, swarmId);
    return this.getSwarm(swarmId);
  }

  setSwarmStatus(swarmId: string, status: SwarmStatus): SwarmRecord | undefined {
    const ts = nowIso();
    this.db.query("UPDATE swarms SET status = ?, updated_at = ? WHERE id = ?").run(status, ts, swarmId);
    return this.getSwarm(swarmId);
  }

  registerWorker(input: RegisterWorkerInput): SwarmResult<SwarmWorkerRecord> {
    const name = input.name.trim();
    if (!isValidWorkerName(name)) {
      return {
        ok: false,
        code: "SWARM_INVALID_NAME",
        message: `Invalid worker name "${input.name}". Use 1-24 lowercase letters, digits, '-' or '_'; reserved names are disallowed.`,
      };
    }

    return this.runImmediate<SwarmResult<SwarmWorkerRecord>>(() => {
      const swarmRow = this.db.query("SELECT * FROM swarms WHERE id = ?").get(input.swarmId) as SwarmRow | null;
      if (!swarmRow) {
        return { ok: false, code: "SWARM_NOT_ACTIVE", message: `Swarm "${input.swarmId}" does not exist.` };
      }
      if (swarmRow.status !== "active") {
        return { ok: false, code: "SWARM_CLOSED", message: `Swarm "${input.swarmId}" is ${swarmRow.status} and cannot spawn new workers.` };
      }

      const existing = this.db.query(
        "SELECT id FROM swarm_workers WHERE swarm_id = ? AND name = ?",
      ).get(input.swarmId, name) as { id: string } | null;
      if (existing) {
        return { ok: false, code: "SWARM_DUPLICATE_WORKER", message: `Worker "${name}" already exists in swarm "${input.swarmId}".` };
      }

      const activeRow = this.db.query(
        "SELECT COUNT(*) AS count FROM swarm_workers WHERE swarm_id = ? AND state IN ('starting', 'working', 'waiting', 'shutting_down')",
      ).get(input.swarmId) as { count: number };
      if (activeRow.count >= swarmRow.max_workers) {
        return {
          ok: false,
          code: "SWARM_MAX_WORKERS_REACHED",
          message: `Swarm "${input.swarmId}" reached its concurrency limit (${swarmRow.max_workers} active workers).`,
        };
      }

      const id = `wrk_${randomUUID().slice(0, 8)}`;
      const ts = nowIso();
      const requirePlanApproval = Boolean(input.requirePlanApproval);
      this.db.query(`
        INSERT INTO swarm_workers (
          id, swarm_id, name, role, brief, model_id,
          read_only, auto_shutdown, require_plan_approval, plan_approved,
          workspace_mode, worktree_path, worktree_branch, worktree_base_branch, worktree_base_commit, worktree_repo_root,
          state, turns_completed, last_summary, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'starting', 0, NULL, ?, ?)
      `).run(
        id,
        input.swarmId,
        name,
        input.role.trim() || "worker",
        input.brief.trim(),
        input.modelId ?? null,
        input.readOnly ? 1 : 0,
        input.autoShutdown ? 1 : 0,
        requirePlanApproval ? 1 : 0,
        requirePlanApproval ? 0 : 1,
        input.workspaceMode ?? "inherit",
        input.worktreePath ?? null,
        input.worktreeBranch ?? null,
        input.worktreeBaseBranch ?? null,
        input.worktreeBaseCommit ?? null,
        input.worktreeRepoRoot ?? null,
        ts,
        ts,
      );
      const row = this.db.query("SELECT * FROM swarm_workers WHERE id = ?").get(id) as WorkerRow;
      return { ok: true, data: mapWorker(row) };
    });
  }

  getWorker(swarmId: string, name: string): SwarmWorkerRecord | undefined {
    const row = this.db.query("SELECT * FROM swarm_workers WHERE swarm_id = ? AND name = ?").get(swarmId, name) as WorkerRow | null;
    return row ? mapWorker(row) : undefined;
  }

  listWorkers(swarmId: string): readonly SwarmWorkerRecord[] {
    const rows = this.db.query("SELECT * FROM swarm_workers WHERE swarm_id = ? ORDER BY created_at ASC").all(swarmId) as WorkerRow[];
    return Object.freeze(rows.map(mapWorker));
  }

  countActiveWorkers(swarmId: string): number {
    return this.listWorkers(swarmId).filter(worker => isActiveWorkerState(worker.state)).length;
  }

  updateWorker(
    swarmId: string,
    name: string,
    patch: {
      readonly state?: SwarmWorkerState;
      readonly planApproved?: boolean;
      readonly incrementTurns?: boolean;
      readonly lastSummary?: string;
      readonly clearWorktree?: boolean;
    },
  ): SwarmWorkerRecord | undefined {
    return this.runImmediate(() => {
      const current = this.db.query(
        "SELECT * FROM swarm_workers WHERE swarm_id = ? AND name = ?",
      ).get(swarmId, name) as WorkerRow | null;
      if (!current) return undefined;
      const ts = nowIso();
      const nextState = patch.state ?? current.state;
      const nextPlanApproved = patch.planApproved !== undefined ? (patch.planApproved ? 1 : 0) : current.plan_approved;
      const nextTurns = current.turns_completed + (patch.incrementTurns ? 1 : 0);
      const nextSummary = patch.lastSummary !== undefined ? patch.lastSummary : current.last_summary;
      const wtPath = patch.clearWorktree ? null : current.worktree_path;
      const wtBranch = patch.clearWorktree ? null : current.worktree_branch;
      const wtBaseBranch = patch.clearWorktree ? null : current.worktree_base_branch;
      const wtBaseCommit = patch.clearWorktree ? null : current.worktree_base_commit;
      const wtRepoRoot = patch.clearWorktree ? null : current.worktree_repo_root;

      this.db.query(`
        UPDATE swarm_workers
        SET state = ?, plan_approved = ?, turns_completed = ?, last_summary = ?,
            worktree_path = ?, worktree_branch = ?, worktree_base_branch = ?, worktree_base_commit = ?, worktree_repo_root = ?,
            updated_at = ?
        WHERE id = ?
      `).run(nextState, nextPlanApproved, nextTurns, nextSummary, wtPath, wtBranch, wtBaseBranch, wtBaseCommit, wtRepoRoot, ts, current.id);
      const updated = this.db.query("SELECT * FROM swarm_workers WHERE id = ?").get(current.id) as WorkerRow;
      return mapWorker(updated);
    });
  }

  createTask(input: CreateTaskInput): SwarmResult<SwarmTaskRecord> {
    return this.runImmediate<SwarmResult<SwarmTaskRecord>>(() => {
      const swarmRow = this.db.query("SELECT status FROM swarms WHERE id = ?").get(input.swarmId) as { status: SwarmStatus } | null;
      if (!swarmRow) {
        return { ok: false, code: "SWARM_NOT_ACTIVE", message: `Swarm "${input.swarmId}" does not exist.` };
      }
      if (swarmRow.status !== "active") {
        return { ok: false, code: "SWARM_CLOSED", message: `Swarm "${input.swarmId}" is ${swarmRow.status}.` };
      }

      const existingRows = this.db.query("SELECT * FROM swarm_tasks WHERE swarm_id = ?").all(input.swarmId) as TaskRow[];
      const taskMap = new Map<string, TaskRow>();
      const depMap = new Map<string, readonly string[]>();
      for (const row of existingRows) {
        taskMap.set(row.id, row);
        depMap.set(row.id, parseBlockedBy(row.blocked_by_json));
      }

      const id = (input.id?.trim() || `t_${existingRows.length + 1}_${randomUUID().slice(0, 4)}`).slice(0, 48);
      if (taskMap.has(id)) {
        return { ok: false, code: "SWARM_TASK_INVALID_TRANSITION", message: `Task "${id}" already exists.` };
      }

      const blockedBy = [...new Set((input.blockedBy ?? []).map(s => s.trim()).filter(Boolean))];
      for (const depId of blockedBy) {
        if (depId === id) {
          return { ok: false, code: "SWARM_TASK_CYCLE", message: `Task "${id}" cannot depend on itself.` };
        }
        if (!taskMap.has(depId)) {
          return { ok: false, code: "SWARM_TASK_NOT_FOUND", message: `Blocking prerequisite task "${depId}" does not exist.` };
        }
      }
      if (wouldCreateTaskCycle(depMap, id, blockedBy)) {
        return { ok: false, code: "SWARM_TASK_CYCLE", message: `Dependency edges for task "${id}" would introduce a cycle.` };
      }

      const hasUnfinishedDep = blockedBy.some(depId => taskMap.get(depId)?.status !== "completed");
      const initialStatus: SwarmTaskStatus = hasUnfinishedDep ? "blocked" : "pending";
      const ts = nowIso();
      this.db.query(`
        INSERT INTO swarm_tasks (
          id, swarm_id, title, description, status, owner_worker, blocked_by_json, result_summary, version, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, NULL, ?, NULL, 1, ?, ?)
      `).run(id, input.swarmId, input.title.trim(), (input.description ?? "").trim(), initialStatus, JSON.stringify(blockedBy), ts, ts);

      const inserted = this.db.query("SELECT * FROM swarm_tasks WHERE id = ?").get(id) as TaskRow;
      return { ok: true, data: mapTask(inserted) };
    });
  }

  getTask(swarmId: string, taskId: string): SwarmTaskRecord | undefined {
    const row = this.db.query("SELECT * FROM swarm_tasks WHERE swarm_id = ? AND id = ?").get(swarmId, taskId) as TaskRow | null;
    return row ? mapTask(row) : undefined;
  }

  listTasks(swarmId: string): readonly SwarmTaskRecord[] {
    const rows = this.db.query("SELECT * FROM swarm_tasks WHERE swarm_id = ? ORDER BY created_at ASC, id ASC").all(swarmId) as TaskRow[];
    return Object.freeze(rows.map(mapTask));
  }

  /**
   * Atomically claims a specific task or the first unblocked pending task (SWARM-1 & SWARM-2).
   */
  claimTask(swarmId: string, workerName: string, taskId?: string): SwarmResult<SwarmTaskRecord> {
    return this.runImmediate<SwarmResult<SwarmTaskRecord>>(() => {
      const swarmRow = this.db.query("SELECT status FROM swarms WHERE id = ?").get(swarmId) as { status: SwarmStatus } | null;
      if (!swarmRow || swarmRow.status !== "active") {
        return { ok: false, code: "SWARM_CLOSED", message: `Swarm "${swarmId}" is not active.` };
      }

      const allRows = this.db.query("SELECT * FROM swarm_tasks WHERE swarm_id = ? ORDER BY created_at ASC, id ASC").all(swarmId) as TaskRow[];
      const statusById = new Map(allRows.map(r => [r.id, r.status]));

      const target = taskId
        ? allRows.find(r => r.id === taskId)
        : allRows.find(r => {
          if (r.status !== "pending" || r.owner_worker !== null) return false;
          const deps = parseBlockedBy(r.blocked_by_json);
          return deps.every(depId => statusById.get(depId) === "completed");
        });

      if (!target) {
        return {
          ok: false,
          code: "SWARM_TASK_NOT_FOUND",
          message: taskId ? `Task "${taskId}" not found.` : "No claimable pending tasks available.",
        };
      }

      const deps = parseBlockedBy(target.blocked_by_json);
      const unfinished = deps.filter(depId => statusById.get(depId) !== "completed");
      if (unfinished.length > 0 || target.status === "blocked") {
        return {
          ok: false,
          code: "SWARM_TASK_BLOCKED",
          message: `Task "${target.id}" is blocked by incomplete prerequisites: ${unfinished.join(", ") || "upstream"}.`,
        };
      }

      if (target.status !== "pending" || target.owner_worker !== null) {
        return {
          ok: false,
          code: "SWARM_TASK_ALREADY_CLAIMED",
          message: `Task "${target.id}" is already ${target.status}${target.owner_worker ? ` (owner: ${target.owner_worker})` : ""}.`,
        };
      }

      const ts = nowIso();
      const res = this.db.query(`
        UPDATE swarm_tasks
        SET status = 'in_progress', owner_worker = ?, version = version + 1, updated_at = ?
        WHERE id = ? AND swarm_id = ? AND status = 'pending' AND owner_worker IS NULL AND version = ?
      `).run(workerName, ts, target.id, swarmId, target.version);

      if (res.changes !== 1) {
        return {
          ok: false,
          code: "SWARM_TASK_ALREADY_CLAIMED",
          message: `Task "${target.id}" was concurrently claimed by another worker.`,
        };
      }

      const updated = this.db.query("SELECT * FROM swarm_tasks WHERE id = ?").get(target.id) as TaskRow;
      return { ok: true, data: mapTask(updated) };
    });
  }

  updateTask(input: UpdateTaskInput): SwarmResult<UpdateTaskOutput> {
    return this.runImmediate<SwarmResult<UpdateTaskOutput>>(() => {
      const allRows = this.db.query("SELECT * FROM swarm_tasks WHERE swarm_id = ?").all(input.swarmId) as TaskRow[];
      const rowById = new Map(allRows.map(r => [r.id, r]));
      const depMap = new Map<string, readonly string[]>(allRows.map(r => [r.id, parseBlockedBy(r.blocked_by_json)]));
      const target = rowById.get(input.taskId);
      if (!target) {
        return { ok: false, code: "SWARM_TASK_NOT_FOUND", message: `Task "${input.taskId}" not found.` };
      }

      let nextBlockedBy = parseBlockedBy(target.blocked_by_json);
      if (input.blockedBy !== undefined) {
        const proposed = [...new Set(input.blockedBy.map(s => s.trim()).filter(Boolean))];
        for (const depId of proposed) {
          if (!rowById.has(depId)) {
            return { ok: false, code: "SWARM_TASK_NOT_FOUND", message: `Blocking prerequisite task "${depId}" not found.` };
          }
        }
        if (wouldCreateTaskCycle(depMap, target.id, proposed)) {
          return { ok: false, code: "SWARM_TASK_CYCLE", message: `Updating blockedBy on "${target.id}" would introduce a cycle.` };
        }
        nextBlockedBy = Object.freeze(proposed);
      }

      const unfinishedDeps = nextBlockedBy.filter(depId => rowById.get(depId)?.status !== "completed");
      let nextStatus: SwarmTaskStatus = input.status ?? target.status;

      if ((nextStatus === "in_progress" || nextStatus === "completed") && unfinishedDeps.length > 0) {
        return {
          ok: false,
          code: "SWARM_TASK_BLOCKED",
          message: `Task "${target.id}" cannot transition to "${nextStatus}" while prerequisites remain incomplete: ${unfinishedDeps.join(", ")}.`,
        };
      }

      if (nextStatus === "pending" && unfinishedDeps.length > 0) {
        nextStatus = "blocked";
      }

      const ts = nowIso();
      const nextSummary = input.resultSummary !== undefined ? input.resultSummary : target.result_summary;
      const nextOwner = nextStatus === "pending" || nextStatus === "blocked" ? null : target.owner_worker;
      this.db.query(`
        UPDATE swarm_tasks
        SET status = ?, owner_worker = ?, blocked_by_json = ?, result_summary = ?, version = version + 1, updated_at = ?
        WHERE id = ? AND swarm_id = ?
      `).run(nextStatus, nextOwner, JSON.stringify(nextBlockedBy), nextSummary, ts, target.id, input.swarmId);

      // Update in-memory status view for automatic unblocking pass.
      rowById.set(target.id, { ...target, status: nextStatus, blocked_by_json: JSON.stringify(nextBlockedBy) });

      const unblockedTaskIds: string[] = [];
      if (nextStatus === "completed") {
        for (const candidate of allRows) {
          if (candidate.id === target.id || candidate.status !== "blocked") continue;
          const cDeps = parseBlockedBy(candidate.blocked_by_json);
          if (cDeps.length > 0 && cDeps.every(depId => rowById.get(depId)?.status === "completed")) {
            this.db.query(`
              UPDATE swarm_tasks SET status = 'pending', version = version + 1, updated_at = ?
              WHERE id = ? AND swarm_id = ? AND status = 'blocked'
            `).run(ts, candidate.id, input.swarmId);
            unblockedTaskIds.push(candidate.id);
          }
        }
      }

      const updated = this.db.query("SELECT * FROM swarm_tasks WHERE id = ?").get(target.id) as TaskRow;
      return {
        ok: true,
        data: Object.freeze({
          task: mapTask(updated),
          unblockedTaskIds: Object.freeze(unblockedTaskIds),
        }),
      };
    });
  }

  appendMessage(input: AppendMessageInput): SwarmMessageRecord {
    const id = `msg_${randomUUID().slice(0, 10)}`;
    const ts = nowIso();
    this.db.query(`
      INSERT INTO swarm_messages (
        id, swarm_id, from_actor, to_actor, kind, request_id, content, approved, read_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
    `).run(
      id,
      input.swarmId,
      input.fromActor,
      input.toActor,
      input.kind,
      input.requestId ?? null,
      input.content,
      input.approved === undefined ? null : (input.approved ? 1 : 0),
      ts,
    );
    const row = this.db.query("SELECT * FROM swarm_messages WHERE id = ?").get(id) as MessageRow;
    return mapMessage(row);
  }

  consumeUnreadMessages(swarmId: string, actor: string): readonly SwarmMessageRecord[] {
    return this.runImmediate(() => {
      const rows = this.db.query(`
        SELECT * FROM swarm_messages
        WHERE swarm_id = ? AND to_actor = ? AND read_at IS NULL
        ORDER BY created_at ASC, id ASC
      `).all(swarmId, actor) as MessageRow[];
      if (rows.length === 0) return Object.freeze([]);
      const ts = nowIso();
      for (const row of rows) {
        this.db.query("UPDATE swarm_messages SET read_at = ? WHERE id = ?").run(ts, row.id);
      }
      return Object.freeze(rows.map(row => mapMessage({ ...row, read_at: ts })));
    });
  }

  listMessages(swarmId: string, limit = 100): readonly SwarmMessageRecord[] {
    const rows = this.db.query(`
      SELECT * FROM swarm_messages WHERE swarm_id = ? ORDER BY created_at ASC, id ASC LIMIT ?
    `).all(swarmId, Math.max(1, Math.min(500, limit))) as MessageRow[];
    return Object.freeze(rows.map(mapMessage));
  }

  createProtocolRequest(input: CreateProtocolInput): SwarmResult<SwarmProtocolRecord> {
    return this.runImmediate<SwarmResult<SwarmProtocolRecord>>(() => {
      const requestId = input.requestId?.trim() || `req_${randomUUID().slice(0, 8)}`;
      const existing = this.db.query("SELECT request_id FROM swarm_protocols WHERE request_id = ?").get(requestId) as { request_id: string } | null;
      if (existing) {
        return { ok: false, code: "SWARM_PROTOCOL_ALREADY_SETTLED", message: `Protocol request "${requestId}" already exists.` };
      }
      const ts = nowIso();
      this.db.query(`
        INSERT INTO swarm_protocols (request_id, swarm_id, kind, sender, target, status, payload, response_note, created_at, resolved_at)
        VALUES (?, ?, ?, ?, ?, 'pending', ?, NULL, ?, NULL)
      `).run(requestId, input.swarmId, input.kind, input.sender, input.target, input.payload, ts);
      const row = this.db.query("SELECT * FROM swarm_protocols WHERE request_id = ?").get(requestId) as ProtocolRow;
      return { ok: true, data: mapProtocol(row) };
    });
  }

  /**
   * Single-settlement protocol resolution (SWARM-3).
   */
  resolveProtocolRequest(
    swarmId: string,
    requestId: string,
    responder: string,
    decision: Exclude<SwarmProtocolStatus, "pending">,
    note?: string,
  ): SwarmResult<SwarmProtocolRecord> {
    return this.runImmediate<SwarmResult<SwarmProtocolRecord>>(() => {
      const row = this.db.query(
        "SELECT * FROM swarm_protocols WHERE swarm_id = ? AND request_id = ?",
      ).get(swarmId, requestId) as ProtocolRow | null;
      if (!row) {
        return { ok: false, code: "SWARM_PROTOCOL_NOT_FOUND", message: `Protocol request "${requestId}" not found.` };
      }
      if (row.status !== "pending") {
        return {
          ok: false,
          code: "SWARM_PROTOCOL_ALREADY_SETTLED",
          message: `Protocol request "${requestId}" is already settled (${row.status}).`,
        };
      }
      if (decision !== "cancelled") {
        if (row.kind === "plan_approval_request" && responder !== "lead") {
          return {
            ok: false,
            code: "SWARM_PROTOCOL_UNAUTHORIZED",
            message: `Only the swarm lead can approve or reject plan_approval_request "${requestId}".`,
          };
        }
        if (row.kind === "shutdown_request" && responder !== row.target) {
          return {
            ok: false,
            code: "SWARM_PROTOCOL_UNAUTHORIZED",
            message: `Only target worker "${row.target}" can respond to shutdown_request "${requestId}".`,
          };
        }
      }

      const ts = nowIso();
      const res = this.db.query(`
        UPDATE swarm_protocols
        SET status = ?, response_note = ?, resolved_at = ?
        WHERE swarm_id = ? AND request_id = ? AND status = 'pending'
      `).run(decision, note ?? null, ts, swarmId, requestId);

      if (res.changes !== 1) {
        return {
          ok: false,
          code: "SWARM_PROTOCOL_ALREADY_SETTLED",
          message: `Protocol request "${requestId}" was concurrently settled.`,
        };
      }

      const updated = this.db.query("SELECT * FROM swarm_protocols WHERE request_id = ?").get(requestId) as ProtocolRow;
      return { ok: true, data: mapProtocol(updated) };
    });
  }

  cancelPendingProtocols(swarmId: string, note = "Swarm closed"): number {
    return this.runImmediate(() => {
      const ts = nowIso();
      const res = this.db.query(`
        UPDATE swarm_protocols
        SET status = 'cancelled', response_note = ?, resolved_at = ?
        WHERE swarm_id = ? AND status = 'pending'
      `).run(note, ts, swarmId);
      return res.changes;
    });
  }

  listProtocols(swarmId: string): readonly SwarmProtocolRecord[] {
    const rows = this.db.query("SELECT * FROM swarm_protocols WHERE swarm_id = ? ORDER BY created_at ASC").all(swarmId) as ProtocolRow[];
    return Object.freeze(rows.map(mapProtocol));
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}
