import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { appendFileSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import type { MergeCheckpoint } from "../personal/worktree";
import type {
  TeamActorToolStep,
  TeamChannelBlackboard,
  TeamChannelMode,
  TeamDeliverMeta,
  TeamEmployeeRecord,
  TeamEmployeeSkill,
  TeamEmployeeStatus,
  TeamGhPrState,
  TeamMessageRecord,
  TeamModelTier,
  TeamPrSyncState,
  TeamRoomArtifact,
  TeamRoomKind,
  TeamRoomOrigin,
  TeamRoomRecord,
  TeamRoomStatus,
  TeamRoutineRecord,
  TeamToolPolicy,
  TeamWorklogEntry,
} from "./contracts";

interface EmployeeRow {
  id: string;
  name: string;
  initial: string;
  role: string;
  avatar_tone: string;
  bio: string;
  is_hr: number;
  is_core: number;
  status: string;
  model_tier: string;
  tool_policy: string;
  mounted_skills_json: string;
  dm_room_id: string;
  last_active_at: string;
  created_at: string;
}

interface RoomRow {
  id: string;
  kind: string;
  parent_room_id: string | null;
  title: string;
  goal: string | null;
  mode?: string | null;
  origin: string;
  proposer_id: string | null;
  project_id: string | null;
  project_name: string | null;
  workspace_root: string | null;
  worktree_path: string | null;
  worktree_branch: string | null;
  base_commit: string | null;
  gh_repo: string | null;
  gh_issue_number: number | null;
  gh_issue_url: string | null;
  gh_pr_number: number | null;
  gh_pr_url: string | null;
  gh_pr_state: string | null;
  status: string;
  member_ids_json: string;
  artifacts_json: string;
  blackboard_json?: string | null;
  write_lock_owner: string | null;
  turns_used: number;
  max_turns: number;
  created_at: string;
  updated_at: string;
}

interface MessageRow {
  id: string;
  room_id: string;
  author_kind: string;
  author_id: string;
  content: string;
  kind: string | null;
  reply_to_message_id: string | null;
  side_chat_room_id: string | null;
  deliver_meta_json: string | null;
  trace_summary: string | null;
  trace_steps_json?: string | null;
  handoff_to_json?: string | null;
  created_at: string;
}

interface RoutineRow {
  id: string;
  name: string;
  goal: string;
  project_id: string | null;
  mode: string;
  member_ids_json: string;
  schedule: string;
  enabled: number;
  source_room_id: string | null;
  last_run_at: string | null;
  last_room_id: string | null;
  created_at: string;
  updated_at: string;
}

interface PrSyncRow {
  room_id: string;
  last_head_sha: string | null;
  last_mergeable: string | null;
  processed_comment_ids: string;
  last_synced_at: string;
}

function parseJson<T>(raw: string | null, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function toEmployee(row: EmployeeRow): TeamEmployeeRecord {
  return {
    id: row.id,
    name: row.name,
    initial: row.initial,
    role: row.role,
    avatarTone: row.avatar_tone as TeamEmployeeRecord["avatarTone"],
    bio: row.bio,
    isHr: row.is_hr !== 0,
    isCore: row.is_core !== 0,
    status: row.status as TeamEmployeeStatus,
    modelTier: row.model_tier as TeamModelTier,
    toolPolicy: row.tool_policy as TeamToolPolicy,
    mountedSkills: parseJson<string[]>(row.mounted_skills_json, []),
    dmRoomId: row.dm_room_id,
    lastActiveAt: row.last_active_at,
    createdAt: row.created_at,
  };
}

function toRoom(row: RoomRow): TeamRoomRecord {
  return {
    id: row.id,
    kind: row.kind as TeamRoomKind,
    ...(row.parent_room_id ? { parentRoomId: row.parent_room_id } : {}),
    title: row.title,
    ...(row.goal ? { goal: row.goal } : {}),
    ...(row.mode === "race" || row.mode === "standard" ? { mode: row.mode as TeamChannelMode } : {}),
    origin: row.origin as TeamRoomOrigin,
    ...(row.proposer_id ? { proposerId: row.proposer_id } : {}),
    ...(row.project_id ? { projectId: row.project_id } : {}),
    ...(row.project_name ? { projectName: row.project_name } : {}),
    ...(row.workspace_root ? { workspaceRoot: row.workspace_root } : {}),
    ...(row.worktree_path ? { worktreePath: row.worktree_path } : {}),
    ...(row.worktree_branch ? { worktreeBranch: row.worktree_branch } : {}),
    ...(row.base_commit ? { baseCommit: row.base_commit } : {}),
    ...(row.gh_repo ? { ghRepo: row.gh_repo } : {}),
    ...(row.gh_issue_number !== null ? { ghIssueNumber: row.gh_issue_number } : {}),
    ...(row.gh_issue_url ? { ghIssueUrl: row.gh_issue_url } : {}),
    ...(row.gh_pr_number !== null ? { ghPrNumber: row.gh_pr_number } : {}),
    ...(row.gh_pr_url ? { ghPrUrl: row.gh_pr_url } : {}),
    ...(row.gh_pr_state ? { ghPrState: row.gh_pr_state as TeamGhPrState } : {}),
    status: row.status as TeamRoomStatus,
    memberIds: parseJson<string[]>(row.member_ids_json, []),
    artifacts: parseJson<TeamRoomArtifact[]>(row.artifacts_json, []),
    ...(row.blackboard_json ? { blackboard: parseJson<TeamChannelBlackboard | undefined>(row.blackboard_json, undefined) } : {}),
    ...(row.write_lock_owner ? { writeLockOwner: row.write_lock_owner } : {}),
    turnsUsed: row.turns_used,
    maxTurns: row.max_turns,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toMessage(row: MessageRow): TeamMessageRecord {
  const traceSteps = row.trace_steps_json ? parseJson<TeamActorToolStep[] | undefined>(row.trace_steps_json, undefined) : undefined;
  const handoffTo = row.handoff_to_json ? parseJson<string[] | undefined>(row.handoff_to_json, undefined) : undefined;
  return {
    id: row.id,
    roomId: row.room_id,
    authorKind: row.author_kind as TeamMessageRecord["authorKind"],
    authorId: row.author_id,
    content: row.content,
    ...(row.kind === "bug" ? { kind: "bug" as const } : {}),
    ...(row.reply_to_message_id ? { replyToMessageId: row.reply_to_message_id } : {}),
    ...(row.side_chat_room_id ? { sideChatRoomId: row.side_chat_room_id } : {}),
    ...(row.deliver_meta_json ? { deliverMeta: parseJson<TeamDeliverMeta | undefined>(row.deliver_meta_json, undefined) } : {}),
    ...(row.trace_summary ? { traceSummary: row.trace_summary } : {}),
    ...(traceSteps && traceSteps.length > 0 ? { traceSteps } : {}),
    ...(handoffTo && handoffTo.length > 0 ? { handoffTo } : {}),
    createdAt: row.created_at,
  };
}

function toRoutine(row: RoutineRow): TeamRoutineRecord {
  return {
    id: row.id,
    name: row.name,
    goal: row.goal,
    ...(row.project_id ? { projectId: row.project_id } : {}),
    mode: row.mode === "race" ? "race" : "standard",
    memberIds: parseJson<string[]>(row.member_ids_json, []),
    schedule: row.schedule || "manual",
    enabled: row.enabled !== 0,
    ...(row.source_room_id ? { sourceRoomId: row.source_room_id } : {}),
    ...(row.last_run_at ? { lastRunAt: row.last_run_at } : {}),
    ...(row.last_room_id ? { lastRoomId: row.last_room_id } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

const DEFAULT_CULTURE = [
  "# AlphaCode 团队品味宪章（culture.md）",
  "",
  "- 极致做减法：不为小功能新增独立设置页、开关或重型后台。",
  "- 优先复用既有模块与设计语言，非必要不引入新依赖。",
  "- 过程全自动推进，不卡在半路打扰老板；终审通过 GitHub Issue + PR 交付。",
  "- 禁止自行合并主分支或强推 main，最终合入/关闭权 100% 归用户。",
].join("\n");

const SEED_EMPLOYEES: readonly Omit<TeamEmployeeRecord, "dmRoomId" | "lastActiveAt" | "createdAt">[] = [
  {
    id: "hr",
    name: "HR",
    initial: "HR",
    role: "人才官",
    avatarTone: "hr",
    bio: "0 号创始员工，专管按需招人、find-skills 装配技能、内部技能培训以及休眠人才库管理。",
    isHr: true,
    isCore: true,
    status: "active",
    modelTier: "fast",
    toolPolicy: "hr_admin",
    mountedSkills: [],
  },
  {
    id: "pm",
    name: "林策",
    initial: "策",
    role: "产品",
    avatarTone: "violet",
    bio: "擅长只读快速勘察仓库、收敛最小可行方案与验收清单，并建立清晰的 GitHub Issue。",
    isHr: false,
    isCore: true,
    status: "active",
    modelTier: "fast",
    toolPolicy: "readonly_doc",
    mountedSkills: ["better-writing"],
  },
  {
    id: "coder",
    name: "陈墨",
    initial: "墨",
    role: "研发",
    avatarTone: "sky",
    bio: "在独立 git worktree 编写简洁、强类型且经单测验证的代码，绝不污染主分支。",
    isHr: false,
    isCore: true,
    status: "active",
    modelTier: "coding",
    toolPolicy: "coding_worktree",
    mountedSkills: ["better-ui"],
  },
  {
    id: "qa",
    name: "苏柠",
    initial: "柠",
    role: "QA",
    avatarTone: "emerald",
    bio: "独立审阅原始需求与真实 Git Diff，专注边界条件与回归对抗验收，全绿才放行提 PR。",
    isHr: false,
    isCore: true,
    status: "active",
    modelTier: "reasoning",
    toolPolicy: "qa_verify",
    mountedSkills: ["better-accessibility"],
  },
];

export interface TeamClosureJournal {
  readonly roomId: string;
  readonly action: "closed" | "delete";
  readonly phase: "prepared" | "cleaned";
}

export interface TeamPendingWorklog {
  readonly roomId: string;
  readonly employeeId: string;
  readonly entry: TeamWorklogEntry;
}

export interface TeamCultureOutcome {
  readonly roomId: string;
  readonly outcome: "merged" | "closed";
  readonly room: TeamRoomRecord;
  readonly feedback: string;
  readonly phase: "pending" | "generating" | "ready";
  readonly rule: string | null;
}

export interface TeamsStore {
  readonly teamsDir: string;
  readonly culturePath: string;
  employeeDir(employeeId: string): string;
  employeeSkillsDir(employeeId: string): string;
  readCulture(): string;
  writeCulture(markdown: string): void;
  prepareCultureOutcome(room: TeamRoomRecord, outcome: "merged" | "closed", feedback?: string): void;
  listPendingCulture(roomId?: string): TeamCultureOutcome[];
  claimCultureGeneration(roomId: string): boolean;
  saveCultureRule(roomId: string, rule: string | null): void;
  completeCulture(roomId: string): void;
  listEmployees(options?: { readonly includeDormant?: boolean }): TeamEmployeeRecord[];
  getEmployee(id: string): TeamEmployeeRecord | undefined;
  upsertEmployee(employee: TeamEmployeeRecord): TeamEmployeeRecord;
  updateEmployee(id: string, patch: Partial<Omit<TeamEmployeeRecord, "id" | "createdAt">>): TeamEmployeeRecord | undefined;
  listEmployeeDistilledSkills(employeeId: string): TeamEmployeeSkill[];
  writeEmployeeDistilledSkill(employeeId: string, skill: { readonly name: string; readonly description: string; readonly body: string }): string;
  appendWorklog(employeeId: string, entry: TeamWorklogEntry): void;
  readWorklog(employeeId: string, limit?: number): TeamWorklogEntry[];
  removeWorklogByRoom(roomId: string): void;
  listPendingWorklogs(roomId?: string): TeamPendingWorklog[];
  completeWorklog(roomId: string, employeeId: string): void;

  createRoom(room: TeamRoomRecord): TeamRoomRecord;
  getRoom(id: string): TeamRoomRecord | undefined;
  listRooms(options?: { readonly kind?: TeamRoomKind; readonly activeOnly?: boolean; readonly limit?: number }): TeamRoomRecord[];
  updateRoom(id: string, patch: Partial<Omit<TeamRoomRecord, "id" | "createdAt">>): TeamRoomRecord | undefined;
  deleteRoom(id: string): boolean;
  findChannelByPr(prNumber: number): TeamRoomRecord | undefined;
  listMergeJournals(): { roomId: string; checkpoint: MergeCheckpoint }[];
  saveMergeJournal(roomId: string, checkpoint: MergeCheckpoint): void;
  clearMergeJournal(roomId: string): void;
  settleMergeJournal(roomId: string, patch: Parameters<TeamsStore["updateRoom"]>[1], message: TeamMessageRecord): TeamRoomRecord;

  listClosureJournals(): TeamClosureJournal[];
  saveClosureJournal(entry: TeamClosureJournal, feedback?: string): void;
  settleClosureJournal(roomId: string, patch: Parameters<TeamsStore["updateRoom"]>[1], message: TeamMessageRecord, cleaned: boolean): TeamRoomRecord;
  finishDeletion(roomId: string): void;

  appendMessage(message: TeamMessageRecord): TeamMessageRecord;
  listMessages(roomId: string, limit?: number): TeamMessageRecord[];
  getLatestMessage(roomId: string): TeamMessageRecord | undefined;
  getMessage(messageId: string): TeamMessageRecord | undefined;

  getPrSyncState(roomId: string): TeamPrSyncState | undefined;
  upsertPrSyncState(state: TeamPrSyncState): void;
  listRoutines(): TeamRoutineRecord[];
  getRoutine(id: string): TeamRoutineRecord | undefined;
  upsertRoutine(routine: TeamRoutineRecord): TeamRoutineRecord;
  deleteRoutine(id: string): boolean;
  getMeta(key: string): string | undefined;
  setMeta(key: string, value: string): void;
  close(): void;
}

export function createTeamsStore(options: {
  readonly databasePath: string;
  readonly configDirectory: string;
}): TeamsStore {
  const dbPath = `${options.databasePath}.teams.db`;
  const teamsDir = join(options.configDirectory, "teams");
  const culturePath = join(teamsDir, "culture.md");
  mkdirSync(dirname(dbPath), { recursive: true });
  mkdirSync(join(teamsDir, "employees"), { recursive: true });

  if (!existsSync(culturePath)) {
    writeFileSync(culturePath, `${DEFAULT_CULTURE}\n`, "utf8");
  }

  const db = new Database(dbPath, { create: true });
  db.run("PRAGMA journal_mode = WAL");
  db.run("PRAGMA synchronous = FULL");
  db.run("PRAGMA busy_timeout = 5000");
  db.run(`
    CREATE TABLE IF NOT EXISTS team_culture_outbox (
      room_id TEXT PRIMARY KEY,
      outcome TEXT NOT NULL CHECK(outcome IN ('merged', 'closed')),
      payload_json TEXT NOT NULL,
      phase TEXT NOT NULL CHECK(phase IN ('pending', 'generating', 'ready', 'done')),
      rule TEXT
    );
    CREATE TABLE IF NOT EXISTS team_worklog_outbox (
      room_id TEXT NOT NULL,
      employee_id TEXT NOT NULL,
      entry_json TEXT NOT NULL,
      PRIMARY KEY (room_id, employee_id)
    );
    CREATE TABLE IF NOT EXISTS team_closure_journal (
      room_id TEXT PRIMARY KEY,
      action TEXT NOT NULL CHECK(action IN ('closed', 'delete')),
      phase TEXT NOT NULL CHECK(phase IN ('prepared', 'cleaned'))
    );
    CREATE TABLE IF NOT EXISTS team_merge_journal (
      room_id TEXT PRIMARY KEY,
      checkpoint_json TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS team_employees (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      initial TEXT NOT NULL,
      role TEXT NOT NULL,
      avatar_tone TEXT NOT NULL,
      bio TEXT NOT NULL,
      is_hr INTEGER NOT NULL DEFAULT 0,
      is_core INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL,
      model_tier TEXT NOT NULL,
      tool_policy TEXT NOT NULL,
      mounted_skills_json TEXT NOT NULL DEFAULT '[]',
      dm_room_id TEXT NOT NULL,
      last_active_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS team_rooms (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      parent_room_id TEXT,
      title TEXT NOT NULL,
      goal TEXT,
      origin TEXT NOT NULL DEFAULT 'user',
      proposer_id TEXT,
      project_id TEXT,
      project_name TEXT,
      workspace_root TEXT,
      worktree_path TEXT,
      worktree_branch TEXT,
      base_commit TEXT,
      gh_repo TEXT,
      gh_issue_number INTEGER,
      gh_issue_url TEXT,
      gh_pr_number INTEGER,
      gh_pr_url TEXT,
      gh_pr_state TEXT,
      status TEXT NOT NULL,
      member_ids_json TEXT NOT NULL DEFAULT '[]',
      artifacts_json TEXT NOT NULL DEFAULT '[]',
      write_lock_owner TEXT,
      turns_used INTEGER NOT NULL DEFAULT 0,
      max_turns INTEGER NOT NULL DEFAULT 16,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_team_rooms_kind_updated ON team_rooms(kind, updated_at DESC);

    CREATE TABLE IF NOT EXISTS team_messages (
      id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL,
      author_kind TEXT NOT NULL,
      author_id TEXT NOT NULL,
      content TEXT NOT NULL,
      kind TEXT,
      reply_to_message_id TEXT,
      side_chat_room_id TEXT,
      deliver_meta_json TEXT,
      trace_summary TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_team_messages_room_created ON team_messages(room_id, created_at ASC);

    CREATE TABLE IF NOT EXISTS team_pr_sync_state (
      room_id TEXT PRIMARY KEY,
      last_head_sha TEXT,
      last_mergeable TEXT,
      processed_comment_ids TEXT NOT NULL DEFAULT '[]',
      last_synced_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS team_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS team_routines (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      goal TEXT NOT NULL,
      project_id TEXT,
      mode TEXT NOT NULL DEFAULT 'standard',
      member_ids_json TEXT NOT NULL DEFAULT '[]',
      schedule TEXT NOT NULL DEFAULT 'manual',
      enabled INTEGER NOT NULL DEFAULT 1,
      source_room_id TEXT,
      last_run_at TEXT,
      last_room_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);

  // Backward-compatible schema migrations for existing teams.db files.
  for (const ddl of [
    "ALTER TABLE team_rooms ADD COLUMN mode TEXT NOT NULL DEFAULT 'standard'",
    "ALTER TABLE team_rooms ADD COLUMN blackboard_json TEXT",
    "ALTER TABLE team_messages ADD COLUMN trace_steps_json TEXT",
    "ALTER TABLE team_messages ADD COLUMN handoff_to_json TEXT",
  ]) {
    try {
      db.run(ddl);
    } catch {
      // Column already exists.
    }
  }

  function employeeDir(employeeId: string): string {
    return join(teamsDir, "employees", employeeId);
  }

  function employeeSkillsDir(employeeId: string): string {
    return join(employeeDir(employeeId), "skills");
  }

  function syncEmployeeProfileFile(emp: TeamEmployeeRecord): void {
    const dir = employeeDir(emp.id);
    mkdirSync(join(dir, "skills"), { recursive: true });
    const yaml = stringifyYaml({
      id: emp.id,
      name: emp.name,
      initial: emp.initial,
      role: emp.role,
      avatarTone: emp.avatarTone,
      bio: emp.bio,
      isHr: emp.isHr,
      isCore: emp.isCore,
      status: emp.status,
      modelTier: emp.modelTier,
      toolPolicy: emp.toolPolicy,
      mountedSkills: [...emp.mountedSkills],
    });
    writeFileSync(join(dir, "profile.yaml"), yaml, "utf8");
  }

  function upsertEmployee(emp: TeamEmployeeRecord): TeamEmployeeRecord {
    db.run(
      `INSERT INTO team_employees (
        id, name, initial, role, avatar_tone, bio, is_hr, is_core,
        status, model_tier, tool_policy, mounted_skills_json, dm_room_id, last_active_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        initial = excluded.initial,
        role = excluded.role,
        avatar_tone = excluded.avatar_tone,
        bio = excluded.bio,
        is_hr = excluded.is_hr,
        is_core = excluded.is_core,
        status = excluded.status,
        model_tier = excluded.model_tier,
        tool_policy = excluded.tool_policy,
        mounted_skills_json = excluded.mounted_skills_json,
        dm_room_id = excluded.dm_room_id,
        last_active_at = excluded.last_active_at`,
      [
        emp.id,
        emp.name,
        emp.initial,
        emp.role,
        emp.avatarTone,
        emp.bio,
        emp.isHr ? 1 : 0,
        emp.isCore ? 1 : 0,
        emp.status,
        emp.modelTier,
        emp.toolPolicy,
        JSON.stringify(emp.mountedSkills),
        emp.dmRoomId,
        emp.lastActiveAt,
        emp.createdAt,
      ],
    );
    syncEmployeeProfileFile(emp);
    return emp;
  }

  function createRoom(room: TeamRoomRecord): TeamRoomRecord {
    db.run(
      `INSERT OR IGNORE INTO team_rooms (
        id, kind, parent_room_id, title, goal, mode, origin, proposer_id,
        project_id, project_name, workspace_root, worktree_path, worktree_branch, base_commit,
        gh_repo, gh_issue_number, gh_issue_url, gh_pr_number, gh_pr_url, gh_pr_state,
        status, member_ids_json, artifacts_json, blackboard_json, write_lock_owner, turns_used, max_turns, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        room.id,
        room.kind,
        room.parentRoomId ?? null,
        room.title,
        room.goal ?? null,
        room.mode ?? "standard",
        room.origin,
        room.proposerId ?? null,
        room.projectId ?? null,
        room.projectName ?? null,
        room.workspaceRoot ?? null,
        room.worktreePath ?? null,
        room.worktreeBranch ?? null,
        room.baseCommit ?? null,
        room.ghRepo ?? null,
        room.ghIssueNumber ?? null,
        room.ghIssueUrl ?? null,
        room.ghPrNumber ?? null,
        room.ghPrUrl ?? null,
        room.ghPrState ?? null,
        room.status,
        JSON.stringify(room.memberIds),
        JSON.stringify(room.artifacts),
        room.blackboard ? JSON.stringify(room.blackboard) : null,
        room.writeLockOwner ?? null,
        room.turnsUsed,
        room.maxTurns,
        room.createdAt,
        room.updatedAt,
      ],
    );
    return getRoom(room.id) ?? room;
  }

  function getRoom(id: string): TeamRoomRecord | undefined {
    const row = db.query<RoomRow, [string]>("SELECT * FROM team_rooms WHERE id = ?").get(id);
    return row ? toRoom(row) : undefined;
  }

  function appendMessage(message: TeamMessageRecord): TeamMessageRecord {
    db.run(
      `INSERT INTO team_messages (
        id, room_id, author_kind, author_id, content, kind,
        reply_to_message_id, side_chat_room_id, deliver_meta_json, trace_summary, trace_steps_json, handoff_to_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        message.id,
        message.roomId,
        message.authorKind,
        message.authorId,
        message.content,
        message.kind ?? null,
        message.replyToMessageId ?? null,
        message.sideChatRoomId ?? null,
        message.deliverMeta ? JSON.stringify(message.deliverMeta) : null,
        message.traceSummary ?? null,
        message.traceSteps && message.traceSteps.length > 0 ? JSON.stringify(message.traceSteps) : null,
        message.handoffTo && message.handoffTo.length > 0 ? JSON.stringify(message.handoffTo) : null,
        message.createdAt,
      ],
    );
    db.run("UPDATE team_rooms SET updated_at = ? WHERE id = ?", [message.createdAt, message.roomId]);
    return message;
  }

  // Seed founding employees on first launch.
  const existingCount = db.query<{ count: number }, []>("SELECT COUNT(*) as count FROM team_employees").get()?.count ?? 0;
  if (existingCount === 0) {
    const now = new Date().toISOString();
    for (const seed of SEED_EMPLOYEES) {
      const dmRoomId = `dm:${seed.id}`;
      upsertEmployee({
        ...seed,
        dmRoomId,
        lastActiveAt: now,
        createdAt: now,
      });
      createRoom({
        id: dmRoomId,
        kind: "dm",
        title: seed.name,
        origin: "user",
        status: "running",
        memberIds: [seed.id],
        artifacts: [],
        turnsUsed: 0,
        maxTurns: 999,
        createdAt: now,
        updatedAt: now,
      });
      appendMessage({
        id: `welcome-${seed.id}`,
        roomId: dmRoomId,
        authorKind: "employee",
        authorId: seed.id,
        content: seed.isHr
          ? "你好，我是 0 号员工 HR。需要招人、通过 find-skills 配技能、做内部技能培训，或者把闲置专家转入休眠人才库，直接跟我说就行。"
          : `你好，我是${seed.name}（${seed.role}）。随时可以 1v1 私聊我，或在 Alfi 里提需求让我和同事自动开频道推进。`,
        createdAt: now,
      });
    }
  }

  // Mark any leftover running channels interrupted only if needed? Keep running status resumable cleanly.

  const store: TeamsStore = {
    teamsDir,
    culturePath,
    employeeDir,
    employeeSkillsDir,

    readCulture() {
      try {
        return readFileSync(culturePath, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        return DEFAULT_CULTURE;
      }
    },

    writeCulture(markdown) {
      const lines = markdown.trim().split(/\r?\n/).slice(0, 80);
      const temporary = `${culturePath}.${randomUUID()}.tmp`;
      try {
        const fd = openSync(temporary, "wx");
        try {
          writeFileSync(fd, `${lines.join("\n")}\n`, "utf8");
          fsyncSync(fd);
        } finally { closeSync(fd); }
        renameSync(temporary, culturePath);
      } finally { rmSync(temporary, { force: true }); }
    },

    prepareCultureOutcome(room, outcome, feedback) {
      if (!feedback?.trim()) return;
      // Keep the accepted feedback immutable across cleanup/reconciliation retries.
      // A rejected merge may later be explicitly closed with different feedback.
      db.query(`INSERT INTO team_culture_outbox VALUES (?, ?, ?, 'pending', NULL)
        ON CONFLICT(room_id) DO UPDATE SET outcome = excluded.outcome, payload_json = excluded.payload_json
        WHERE team_culture_outbox.phase = 'pending' AND team_culture_outbox.outcome != excluded.outcome`)
        .run(room.id, outcome, JSON.stringify({ room, feedback: feedback.trim() }));
    },

    listPendingCulture(roomId) {
      const rows = roomId === undefined
        ? db.query<{ room_id: string; outcome: TeamCultureOutcome["outcome"]; payload_json: string; phase: TeamCultureOutcome["phase"]; rule: string | null }, []>(
          "SELECT * FROM team_culture_outbox WHERE phase != 'done' ORDER BY room_id").all()
        : db.query<{ room_id: string; outcome: TeamCultureOutcome["outcome"]; payload_json: string; phase: TeamCultureOutcome["phase"]; rule: string | null }, [string]>(
          "SELECT * FROM team_culture_outbox WHERE phase != 'done' AND room_id = ?").all(roomId);
      return rows.map(row => ({ ...JSON.parse(row.payload_json) as Pick<TeamCultureOutcome, "room" | "feedback">,
        roomId: row.room_id, outcome: row.outcome, phase: row.phase, rule: row.rule }));
    },

    claimCultureGeneration(roomId) {
      return db.query("UPDATE team_culture_outbox SET phase = 'generating' WHERE room_id = ? AND phase = 'pending'").run(roomId).changes === 1;
    },

    saveCultureRule(roomId, rule) {
      db.query("UPDATE team_culture_outbox SET phase = 'ready', rule = ? WHERE room_id = ? AND phase IN ('pending', 'generating')")
        .run(rule, roomId);
    },

    completeCulture(roomId) {
      db.transaction(() => {
        const pending = store.listPendingCulture(roomId)[0];
        if (pending?.phase !== "ready") return;
        const id = `culture-complete:${roomId}`;
        if (!store.getMessage(id)) store.appendMessage({ id, roomId, authorKind: "system", authorId: "system",
          content: pending.rule ? `品味宪章 culture.md 已保存（已有相同规则时不重复追加）：${pending.rule}` : "本次反馈已归档，未新增团队品味规则。",
          createdAt: new Date().toISOString() });
        db.query("UPDATE team_culture_outbox SET phase = 'done' WHERE room_id = ?").run(roomId);
      })();
    },

    listEmployees(opts) {
      const rows = opts?.includeDormant
        ? db.query<EmployeeRow, []>("SELECT * FROM team_employees ORDER BY is_hr DESC, is_core DESC, last_active_at DESC").all()
        : db.query<EmployeeRow, []>("SELECT * FROM team_employees WHERE status = 'active' ORDER BY is_hr DESC, is_core DESC, last_active_at DESC").all();
      return rows.map(toEmployee);
    },

    getEmployee(id) {
      const row = db.query<EmployeeRow, [string]>("SELECT * FROM team_employees WHERE id = ?").get(id);
      return row ? toEmployee(row) : undefined;
    },

    upsertEmployee,

    updateEmployee(id, patch) {
      const current = db.query<EmployeeRow, [string]>("SELECT * FROM team_employees WHERE id = ?").get(id);
      if (!current) return undefined;
      const merged: TeamEmployeeRecord = {
        ...toEmployee(current),
        ...patch,
        id,
      };
      return upsertEmployee(merged);
    },

    listEmployeeDistilledSkills(employeeId) {
      const dir = employeeSkillsDir(employeeId);
      if (!existsSync(dir)) return [];
      const out: TeamEmployeeSkill[] = [];
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const skillFile = join(dir, entry.name, "SKILL.md");
        if (!existsSync(skillFile)) continue;
        let description: string | undefined;
        let source: TeamEmployeeSkill["source"] = "learned";
        try {
          const text = readFileSync(skillFile, "utf8");
          const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
          if (fm?.[1]) {
            const parsed = parseYaml(fm[1]) as Record<string, unknown> | null;
            if (typeof parsed?.description === "string") description = parsed.description;
            if (parsed?.source === "find_skills" || (typeof parsed?.source === "string" && parsed.source.includes("skills.sh"))) {
              source = "find_skills";
            }
          }
        } catch {
          // Keep minimal skill metadata.
        }
        out.push({ name: entry.name, source, ...(description ? { description } : {}) });
      }
      return out.sort((a, b) => a.name.localeCompare(b.name));
    },

    writeEmployeeDistilledSkill(employeeId, skill) {
      const safeName = skill.name.trim().toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "team-skill";
      const targetDir = join(employeeSkillsDir(employeeId), safeName);
      mkdirSync(targetDir, { recursive: true });
      const filePath = join(targetDir, "SKILL.md");
      const content = [
        "---",
        `name: ${safeName}`,
        `description: ${JSON.stringify(skill.description.trim())}`,
        "source: learned",
        "---",
        "",
        skill.body.trim(),
        "",
      ].join("\n");
      writeFileSync(filePath, content, "utf8");
      return filePath;
    },

    appendWorklog(employeeId, entry) {
      const dir = employeeDir(employeeId);
      mkdirSync(dir, { recursive: true });
      const file = join(dir, "worklog.jsonl");
      if (!entry.roomId || entry.outcome !== "merged") {
        appendFileSync(file, `${JSON.stringify(entry)}\n`, "utf8");
        return;
      }
      // The file may have been written before an outbox acknowledgement was
      // committed. Inspect all history (not the profile's last 20 entries).
      let current = "";
      try { current = readFileSync(file, "utf8"); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      const alreadyWritten = current.split(/\r?\n/).some(line => {
        try {
          const saved = JSON.parse(line) as TeamWorklogEntry | null;
          return saved?.roomId === entry.roomId && saved?.outcome === "merged";
        } catch { return false; }
      });
      if (alreadyWritten) return;
      // Replace instead of appending: a process crash cannot leave half a JSON
      // record attached to the previous line. Keep legacy/malformed lines intact.
      const temporary = `${file}.${randomUUID()}.tmp`;
      try {
        const fd = openSync(temporary, "wx");
        try {
          writeFileSync(fd, `${current}${current && !current.endsWith("\n") ? "\n" : ""}${JSON.stringify(entry)}\n`, "utf8");
          fsyncSync(fd);
        } finally { closeSync(fd); }
        renameSync(temporary, file);
      } finally { rmSync(temporary, { force: true }); }
    },

    listPendingWorklogs(roomId) {
      const rows = roomId === undefined
        ? db.query<{ room_id: string; employee_id: string; entry_json: string }, []>("SELECT * FROM team_worklog_outbox ORDER BY room_id, employee_id").all()
        : db.query<{ room_id: string; employee_id: string; entry_json: string }, [string]>("SELECT * FROM team_worklog_outbox WHERE room_id = ? ORDER BY employee_id").all(roomId);
      return rows.map(row => ({ roomId: row.room_id, employeeId: row.employee_id, entry: JSON.parse(row.entry_json) as TeamWorklogEntry }));
    },

    completeWorklog(roomId, employeeId) {
      db.transaction(() => {
        db.query("DELETE FROM team_worklog_outbox WHERE room_id = ? AND employee_id = ?").run(roomId, employeeId);
        const id = `worklog-recovered:${roomId}`;
        if (!db.query("SELECT 1 FROM team_worklog_outbox WHERE room_id = ? LIMIT 1").get(roomId)
          && !store.getMessage(id)
          && db.query("SELECT 1 FROM team_messages WHERE room_id = ? AND id GLOB 'worklog-pending:*' LIMIT 1").get(roomId)) {
          store.appendMessage({ id, roomId, authorKind: "system", authorId: "system",
            content: "成员履历已全部补记完成。", createdAt: new Date().toISOString() });
        }
      })();
    },

    readWorklog(employeeId, limit = 20) {
      const file = join(employeeDir(employeeId), "worklog.jsonl");
      if (!existsSync(file)) return [];
      try {
        const lines = readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean);
        const parsed: TeamWorklogEntry[] = [];
        for (const line of lines.slice(-limit)) {
          try {
            parsed.push(JSON.parse(line) as TeamWorklogEntry);
          } catch {
            // Skip malformed line.
          }
        }
        return parsed.reverse();
      } catch {
        return [];
      }
    },

    removeWorklogByRoom(roomId) {
      const empsDir = join(teamsDir, "employees");
      if (!existsSync(empsDir)) return;
      for (const entry of readdirSync(empsDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const file = join(empsDir, entry.name, "worklog.jsonl");
        if (!existsSync(file)) continue;
        try {
          const lines = readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean);
          const kept = lines.filter(line => {
            try {
              const parsed = JSON.parse(line) as { roomId?: string };
              return parsed.roomId !== roomId;
            } catch {
              return true;
            }
          });
          if (kept.length !== lines.length) {
            const temporary = `${file}.${process.pid}.tmp`;
            writeFileSync(temporary, kept.length > 0 ? `${kept.join("\n")}\n` : "", "utf8");
            renameSync(temporary, file);
          }
        } catch {
          throw new Error(`WORKLOG_CLEANUP_FAILED: ${file}`);
        }
      }
    },

    createRoom,
    getRoom,

    listClosureJournals() {
      return db.query<{ room_id: string; action: TeamClosureJournal["action"]; phase: TeamClosureJournal["phase"] }, []>(
        "SELECT * FROM team_closure_journal").all().map(row => ({ roomId: row.room_id, action: row.action, phase: row.phase }));
    },
    saveClosureJournal(entry, feedback) {
      db.transaction(() => {
        db.query("INSERT INTO team_closure_journal VALUES (?1, ?2, ?3) ON CONFLICT(room_id) DO UPDATE SET action = excluded.action, phase = excluded.phase")
          .run(entry.roomId, entry.action, entry.phase);
        const room = store.getRoom(entry.roomId);
        if (entry.action === "closed" && room) store.prepareCultureOutcome(room, "closed", feedback);
      })();
    },
    settleClosureJournal(roomId, patch, message, cleaned) {
      return db.transaction(() => {
        const next = store.updateRoom(roomId, patch);
        if (!next) throw new Error("TEAM_ROOM_NOT_FOUND");
        if (!store.getMessage(message.id)) store.appendMessage(message);
        if (cleaned) db.query("DELETE FROM team_closure_journal WHERE room_id = ?1").run(roomId);
        return next;
      })();
    },
    finishDeletion(roomId) {
      db.transaction(() => {
        const entry = store.listClosureJournals().find(entry => entry.roomId === roomId);
        if (entry?.action !== "delete" || entry.phase !== "cleaned") throw new Error("CHANNEL_CLEANUP_REQUIRED");
        db.query("DELETE FROM team_closure_journal WHERE room_id = ?1").run(roomId);
        store.deleteRoom(roomId);
      })();
    },

    listMergeJournals() {
      return db.query<{ room_id: string; checkpoint_json: string }, []>("SELECT * FROM team_merge_journal").all()
        .map(row => ({ roomId: row.room_id, checkpoint: parseJson<MergeCheckpoint | null>(row.checkpoint_json, null) ?? {} as MergeCheckpoint }));
    },
    saveMergeJournal(roomId, checkpoint) {
      db.query("INSERT INTO team_merge_journal VALUES (?1, ?2) ON CONFLICT(room_id) DO UPDATE SET checkpoint_json = excluded.checkpoint_json")
        .run(roomId, JSON.stringify(checkpoint));
    },
    clearMergeJournal(roomId) {
      db.query("DELETE FROM team_merge_journal WHERE room_id = ?1").run(roomId);
    },
    settleMergeJournal(roomId, patch, message) {
      return db.transaction(() => {
        const next = store.updateRoom(roomId, patch);
        if (!next) throw new Error("TEAM_ROOM_NOT_FOUND");
        store.appendMessage(message);
        if (next.status === "merged") {
          const entry: TeamWorklogEntry = { timestamp: message.createdAt, title: next.title, roomId,
            projectId: next.projectId, prNumber: next.ghPrNumber, outcome: "merged", summary: message.content };
          for (const employeeId of next.memberIds) {
            db.query("INSERT OR IGNORE INTO team_worklog_outbox (room_id, employee_id, entry_json) VALUES (?, ?, ?)")
              .run(roomId, employeeId, JSON.stringify(entry));
          }
        }
        store.clearMergeJournal(roomId);
        return next;
      })();
    },

    listRooms(opts) {
      const clauses: string[] = [];
      const params: (string | number)[] = [];
      if (opts?.kind) {
        clauses.push("kind = ?");
        params.push(opts.kind);
      }
      if (opts?.activeOnly) {
        clauses.push("status NOT IN ('merged', 'closed')");
      }
      const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
      const limit = opts?.limit ?? 100;
      const rows = db.query<RoomRow, (string | number)[]>(
        `SELECT * FROM team_rooms ${where} ORDER BY updated_at DESC LIMIT ?`,
      ).all(...params, limit);
      return rows.map(toRoom);
    },

    updateRoom(id, patch) {
      const existing = getRoom(id);
      if (!existing) return undefined;
      const next: TeamRoomRecord = {
        ...existing,
        ...patch,
        id,
        updatedAt: patch.updatedAt ?? new Date().toISOString(),
      };
      db.run(
        `UPDATE team_rooms SET
          title = ?, goal = ?, mode = ?, project_id = ?, project_name = ?,
          workspace_root = ?, worktree_path = ?, worktree_branch = ?, base_commit = ?,
          gh_repo = ?, gh_issue_number = ?, gh_issue_url = ?,
          gh_pr_number = ?, gh_pr_url = ?, gh_pr_state = ?,
          status = ?, member_ids_json = ?, artifacts_json = ?, blackboard_json = ?,
          write_lock_owner = ?, turns_used = ?, max_turns = ?, updated_at = ?
        WHERE id = ?`,
        [
          next.title,
          next.goal ?? null,
          next.mode ?? "standard",
          next.projectId ?? null,
          next.projectName ?? null,
          next.workspaceRoot ?? null,
          next.worktreePath ?? null,
          next.worktreeBranch ?? null,
          next.baseCommit ?? null,
          next.ghRepo ?? null,
          next.ghIssueNumber ?? null,
          next.ghIssueUrl ?? null,
          next.ghPrNumber ?? null,
          next.ghPrUrl ?? null,
          next.ghPrState ?? null,
          next.status,
          JSON.stringify(next.memberIds),
          JSON.stringify(next.artifacts),
          next.blackboard ? JSON.stringify(next.blackboard) : null,
          next.writeLockOwner ?? null,
          next.turnsUsed,
          next.maxTurns,
          next.updatedAt,
          id,
        ],
      );
      return next;
    },

    deleteRoom(id) {
      if (store.listClosureJournals().some(entry => entry.roomId === id)) throw new Error("CHANNEL_CLEANUP_REQUIRED");
      if (store.listMergeJournals().some(entry => entry.roomId === id)) throw new Error("MERGE_RECOVERY_REQUIRED");
      const existing = getRoom(id);
      if (!existing) return false;
      return db.transaction(() => {
        const children = db.query<{ id: string }, [string]>("SELECT id FROM team_rooms WHERE parent_room_id = ?").all(id);
        for (const roomId of [...children.map(child => child.id), id]) {
          if (store.listMergeJournals().some(entry => entry.roomId === roomId)
            || store.listClosureJournals().some(entry => entry.roomId === roomId)) throw new Error("CHANNEL_RECOVERY_REQUIRED");
          db.run("DELETE FROM team_messages WHERE room_id = ?", [roomId]);
          db.run("DELETE FROM team_pr_sync_state WHERE room_id = ?", [roomId]);
          db.run("DELETE FROM team_worklog_outbox WHERE room_id = ?", [roomId]);
          db.run("DELETE FROM team_culture_outbox WHERE room_id = ?", [roomId]);
          db.run("DELETE FROM team_rooms WHERE id = ?", [roomId]);
        }
        return true;
      })();
    },

    findChannelByPr(prNumber) {
      const row = db.query<RoomRow, [number, number]>(
        "SELECT * FROM team_rooms WHERE kind = 'channel' AND (gh_pr_number = ? OR gh_issue_number = ?) ORDER BY updated_at DESC LIMIT 1",
      ).get(prNumber, prNumber);
      return row ? toRoom(row) : undefined;
    },

    appendMessage,

    listMessages(roomId, limit = 200) {
      const rows = db.query<MessageRow, [string, number]>(
        "SELECT * FROM team_messages WHERE room_id = ? ORDER BY created_at ASC, rowid ASC LIMIT ?",
      ).all(roomId, limit);
      return rows.map(toMessage);
    },

    getLatestMessage(roomId) {
      const row = db.query<MessageRow, [string]>(
        "SELECT * FROM team_messages WHERE room_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1",
      ).get(roomId);
      return row ? toMessage(row) : undefined;
    },

    getMessage(messageId) {
      const row = db.query<MessageRow, [string]>("SELECT * FROM team_messages WHERE id = ?").get(messageId);
      return row ? toMessage(row) : undefined;
    },

    getPrSyncState(roomId) {
      const row = db.query<PrSyncRow, [string]>("SELECT * FROM team_pr_sync_state WHERE room_id = ?").get(roomId);
      if (!row) return undefined;
      return {
        roomId: row.room_id,
        ...(row.last_head_sha ? { lastHeadSha: row.last_head_sha } : {}),
        ...(row.last_mergeable ? { lastMergeable: row.last_mergeable } : {}),
        processedCommentIds: parseJson<string[]>(row.processed_comment_ids, []),
        lastSyncedAt: row.last_synced_at,
      };
    },

    upsertPrSyncState(sync) {
      db.run(
        `INSERT INTO team_pr_sync_state (room_id, last_head_sha, last_mergeable, processed_comment_ids, last_synced_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(room_id) DO UPDATE SET
           last_head_sha = excluded.last_head_sha,
           last_mergeable = excluded.last_mergeable,
           processed_comment_ids = excluded.processed_comment_ids,
           last_synced_at = excluded.last_synced_at`,
        [
          sync.roomId,
          sync.lastHeadSha ?? null,
          sync.lastMergeable ?? null,
          JSON.stringify(sync.processedCommentIds),
          sync.lastSyncedAt,
        ],
      );
    },

    listRoutines() {
      const rows = db.query<RoutineRow, []>("SELECT * FROM team_routines ORDER BY updated_at DESC").all();
      return rows.map(toRoutine);
    },

    getRoutine(id) {
      const row = db.query<RoutineRow, [string]>("SELECT * FROM team_routines WHERE id = ?").get(id);
      return row ? toRoutine(row) : undefined;
    },

    upsertRoutine(routine) {
      db.run(
        `INSERT INTO team_routines (
          id, name, goal, project_id, mode, member_ids_json, schedule, enabled,
          source_room_id, last_run_at, last_room_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          goal = excluded.goal,
          project_id = excluded.project_id,
          mode = excluded.mode,
          member_ids_json = excluded.member_ids_json,
          schedule = excluded.schedule,
          enabled = excluded.enabled,
          source_room_id = excluded.source_room_id,
          last_run_at = excluded.last_run_at,
          last_room_id = excluded.last_room_id,
          updated_at = excluded.updated_at`,
        [
          routine.id,
          routine.name,
          routine.goal,
          routine.projectId ?? null,
          routine.mode,
          JSON.stringify(routine.memberIds),
          routine.schedule,
          routine.enabled ? 1 : 0,
          routine.sourceRoomId ?? null,
          routine.lastRunAt ?? null,
          routine.lastRoomId ?? null,
          routine.createdAt,
          routine.updatedAt,
        ],
      );
      return routine;
    },

    deleteRoutine(id) {
      return db.query("DELETE FROM team_routines WHERE id = ?").run(id).changes > 0;
    },

    getMeta(key) {
      const row = db.query<{ value: string }, [string]>("SELECT value FROM team_meta WHERE key = ?").get(key);
      return row?.value;
    },

    setMeta(key, value) {
      db.run(
        "INSERT INTO team_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        [key, value],
      );
    },

    close() {
      db.close(true);
    },
  };
  return store;
}
