import { Database } from "bun:sqlite";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type {
  ChannelActionCardKind,
  ChannelActionCardRecord,
  ChannelActionCardStatus,
  ChannelActivityItem,
  ChannelActorKind,
  ChannelAgentPermissionMode,
  ChannelAgentPresence,
  ChannelAgentReasoningEffort,
  ChannelAgentRecord,
  ChannelAgentRuntime,
  ChannelArtifactRecord,
  ChannelDraftRecord,
  ChannelInboxItem,
  ChannelInboxReason,
  ChannelInboxStatus,
  ChannelKind,
  ChannelMemberRecord,
  ChannelMessageReactionView,
  ChannelMessageRecord,
  ChannelMessageView,
  ChannelRecord,
  ChannelReminderRecord,
  ChannelReminderStatus,
  ChannelSendResult,
  ChannelSummaryView,
  ChannelTaskPriority,
  ChannelTaskRecord,
  ChannelTaskStatus,
} from "./contracts";
import {
  CINDY_AGENT_ID,
  CINDY_DESCRIPTION,
  CINDY_WELCOME_MESSAGES,
  ensureAgentWorkspaceSeeded,
  ONBOARDING_CHANNEL_ID,
} from "./onboarding";

export const DEFAULT_MAX_CHAIN_DEPTH = 6;

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function targetCursorKey(channelId: string, threadRootId?: string): string {
  return threadRootId ? `${channelId}::thread:${threadRootId}` : channelId;
}

export function slugifyChannelName(input: string): string {
  const cleaned = input
    .trim()
    .toLowerCase()
    .replace(/^#+/, "")
    .replace(/[\s_]+/g, "-")
    .replace(/[^a-z0-9\u4e00-\u9fa5-]/g, "")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  return cleaned || `ch-${randomUUID().slice(0, 6)}`;
}

export function parseMentions(content: string, knownHandles: readonly string[]): string[] {
  const found = new Set<string>();
  const lowerContent = content.toLowerCase();
  if (/(?:^|\s)@(?:all|everyone)(?=\s|$|[，。！？,.!?:;])/i.test(lowerContent)) {
    found.add("all");
  }
  for (const handle of knownHandles) {
    const escaped = handle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const rx = new RegExp(`(?:^|[\\s(\\[{"'‘“，。！？,;:])@${escaped}(?=$|[\\s)\\]}"'’”，。！？,;:✓])`, "i");
    if (rx.test(content)) found.add(handle);
  }
  return [...found];
}

interface AgentRow {
  id: string;
  handle: string;
  display_name: string;
  description: string | null;
  role?: string | null;
  bio?: string | null;
  runtime: string | null;
  runtime_kind?: string | null;
  runtime_label?: string | null;
  model: string | null;
  provider_id?: string | null;
  reasoning_effort?: string | null;
  permission_mode?: string | null;
  is_onboarding: number | null;
  bridge_url: string | null;
  bridge_token: string | null;
  workspace_dir: string | null;
  capability_scopes_json: string;
  presence: string;
  status_text: string | null;
  dm_channel_id: string;
  last_seen_at: string;
  created_at: string;
}

interface ActionCardRow {
  id: string;
  kind: string;
  channel_id: string;
  thread_root_id: string | null;
  message_id: string;
  prepared_by_agent_id: string;
  status: string;
  title: string;
  summary: string | null;
  payload_json: string;
  result_json: string | null;
  committed_by: string | null;
  committed_at: string | null;
  created_at: string;
}

interface ChannelRow {
  id: string;
  kind: string;
  slug: string;
  title: string;
  topic: string | null;
  default_project_id: string | null;
  dm_agent_id: string | null;
  pinned_artifact_id: string | null;
  archived: number;
  created_at: string;
  updated_at: string;
}

interface MemberRow {
  channel_id: string;
  actor_kind: string;
  actor_id: string;
  role: string;
  muted: number;
  last_read_seq: number;
  joined_at: string;
}

interface MessageRow {
  seq: number;
  id: string;
  channel_id: string;
  thread_root_id: string | null;
  task_id: string | null;
  artifact_id: string | null;
  action_card_id: string | null;
  author_kind: string;
  author_id: string;
  content: string;
  mentions_json: string;
  read_by_json: string;
  trace_summary: string | null;
  chain_depth: number;
  created_at: string;
}

interface TaskRow {
  id: string;
  key: string;
  channel_id: string;
  thread_root_id: string | null;
  source_message_id: string | null;
  title: string;
  description: string | null;
  status: string;
  priority: string;
  position: number;
  assignee_agent_id: string | null;
  project_id: string | null;
  worktree_path: string | null;
  worktree_branch: string | null;
  gh_pr_number: number | null;
  gh_pr_url: string | null;
  gh_pr_state: string | null;
  run_summary: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
}

interface ArtifactRow {
  id: string;
  channel_id: string;
  task_id: string | null;
  title: string;
  version: number;
  content: string;
  storage_path: string | null;
  is_announcement: number;
  last_note: string | null;
  updated_by: string;
  updated_at: string;
}

interface ReminderRow {
  id: string;
  agent_id: string;
  channel_id: string;
  thread_root_id: string | null;
  task_id: string | null;
  fire_at: string;
  note: string;
  status: string;
  created_at: string;
}

interface InboxRow {
  id: number;
  agent_id: string;
  reason: string;
  channel_id: string;
  thread_root_id: string | null;
  message_seq: number | null;
  task_id: string | null;
  reminder_id: string | null;
  status: string;
  created_at: string;
  acked_at: string | null;
}

interface DraftRow {
  id: string;
  agent_id: string;
  channel_id: string;
  thread_root_id: string | null;
  content: string;
  base_seq: number;
  created_at: string;
}

function normalizeRuntime(raw: string | null | undefined, legacyKind?: string | null, legacyLabel?: string | null): ChannelAgentRuntime {
  const candidate = (raw || legacyLabel || "").trim().toLowerCase();
  if (candidate === "claude-code" || candidate === "claude") return "claude-code";
  if (candidate === "codex") return "codex";
  if (candidate === "opencode") return "opencode";
  if (candidate === "external" || legacyKind === "external_bridge" || legacyKind === "remote_node") return "external";
  return "alphacode";
}

function normalizePermissionMode(raw: string | null | undefined): ChannelAgentPermissionMode {
  if (raw === "ask" || raw === "full") return raw;
  return "auto";
}

function toAgent(row: AgentRow): ChannelAgentRecord {
  const description = (row.description ?? "").trim()
    || [row.role, row.bio].filter(Boolean).join(" — ").trim()
    || "专职协作 Agent";
  const runtime = normalizeRuntime(row.runtime, row.runtime_kind, row.runtime_label);
  return {
    id: row.id,
    handle: row.handle,
    displayName: row.display_name,
    description,
    runtime,
    ...(row.model ? { model: row.model } : {}),
    ...(row.provider_id ? { providerId: row.provider_id } : {}),
    ...(row.reasoning_effort ? { reasoningEffort: row.reasoning_effort as ChannelAgentReasoningEffort } : {}),
    permissionMode: normalizePermissionMode(row.permission_mode),
    ...(row.is_onboarding ? { isOnboarding: true } : {}),
    ...(row.bridge_url ? { bridgeUrl: row.bridge_url } : {}),
    ...(row.bridge_token ? { bridgeToken: row.bridge_token } : {}),
    ...(row.workspace_dir ? { workspaceDir: row.workspace_dir } : {}),
    capabilityScopes: parseJson<string[]>(row.capability_scopes_json, []),
    presence: row.presence as ChannelAgentPresence,
    ...(row.status_text ? { statusText: row.status_text } : {}),
    dmChannelId: row.dm_channel_id,
    lastSeenAt: row.last_seen_at,
    createdAt: row.created_at,
  };
}

function toActionCard(row: ActionCardRow): ChannelActionCardRecord {
  return {
    id: row.id,
    kind: row.kind as ChannelActionCardKind,
    channelId: row.channel_id,
    ...(row.thread_root_id ? { threadRootId: row.thread_root_id } : {}),
    messageId: row.message_id,
    preparedByAgentId: row.prepared_by_agent_id,
    status: row.status as ChannelActionCardStatus,
    title: row.title,
    ...(row.summary ? { summary: row.summary } : {}),
    payload: parseJson<Record<string, unknown>>(row.payload_json, {}),
    ...(row.result_json ? { result: parseJson<Record<string, unknown>>(row.result_json, {}) } : {}),
    ...(row.committed_by ? { committedBy: row.committed_by } : {}),
    ...(row.committed_at ? { committedAt: row.committed_at } : {}),
    createdAt: row.created_at,
  };
}

function toChannel(row: ChannelRow): ChannelRecord {
  return {
    id: row.id,
    kind: row.kind as ChannelKind,
    slug: row.slug,
    title: row.title,
    ...(row.topic ? { topic: row.topic } : {}),
    ...(row.default_project_id ? { defaultProjectId: row.default_project_id } : {}),
    ...(row.dm_agent_id ? { dmAgentId: row.dm_agent_id } : {}),
    ...(row.pinned_artifact_id ? { pinnedArtifactId: row.pinned_artifact_id } : {}),
    archived: row.archived !== 0,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toMember(row: MemberRow): ChannelMemberRecord {
  return {
    channelId: row.channel_id,
    actorKind: row.actor_kind === "agent" ? "agent" : "user",
    actorId: row.actor_id,
    role: row.role === "admin" ? "admin" : "member",
    muted: row.muted !== 0,
    lastReadSeq: row.last_read_seq,
    joinedAt: row.joined_at,
  };
}

function toMessage(row: MessageRow): ChannelMessageRecord {
  return {
    seq: row.seq,
    id: row.id,
    channelId: row.channel_id,
    ...(row.thread_root_id ? { threadRootId: row.thread_root_id } : {}),
    ...(row.task_id ? { taskId: row.task_id } : {}),
    ...(row.artifact_id ? { artifactId: row.artifact_id } : {}),
    ...(row.action_card_id ? { actionCardId: row.action_card_id } : {}),
    authorKind: row.author_kind as ChannelActorKind,
    authorId: row.author_id,
    content: row.content,
    mentions: parseJson<string[]>(row.mentions_json, []),
    readBy: parseJson<string[]>(row.read_by_json, []),
    ...(row.trace_summary ? { traceSummary: row.trace_summary } : {}),
    chainDepth: row.chain_depth,
    createdAt: row.created_at,
  };
}

const VALID_TASK_STATUSES = new Set<ChannelTaskStatus>([
  "backlog",
  "todo",
  "in_progress",
  "in_review",
  "blocked",
  "done",
  "cancelled",
]);

const VALID_TASK_PRIORITIES = new Set<ChannelTaskPriority>([
  "urgent",
  "P1",
  "P2",
  "P3",
  "none",
]);

function normalizeTaskStatus(raw: string | undefined): ChannelTaskStatus {
  return raw && VALID_TASK_STATUSES.has(raw as ChannelTaskStatus)
    ? (raw as ChannelTaskStatus)
    : "todo";
}

function normalizeTaskPriority(raw: string | undefined): ChannelTaskPriority {
  return raw && VALID_TASK_PRIORITIES.has(raw as ChannelTaskPriority)
    ? (raw as ChannelTaskPriority)
    : "none";
}

function isParkedTaskStatus(status: ChannelTaskStatus): boolean {
  return status === "backlog";
}

function isTerminalTaskStatus(status: ChannelTaskStatus): boolean {
  return status === "done" || status === "cancelled";
}

function toTask(row: TaskRow): ChannelTaskRecord {
  return {
    id: row.id,
    key: row.key,
    channelId: row.channel_id,
    ...(row.thread_root_id ? { threadRootId: row.thread_root_id } : {}),
    ...(row.source_message_id ? { sourceMessageId: row.source_message_id } : {}),
    title: row.title,
    ...(row.description ? { description: row.description } : {}),
    status: normalizeTaskStatus(row.status),
    priority: normalizeTaskPriority(row.priority),
    position: typeof row.position === "number" && Number.isFinite(row.position) ? row.position : 0,
    ...(row.assignee_agent_id ? { assigneeAgentId: row.assignee_agent_id } : {}),
    ...(row.project_id ? { projectId: row.project_id } : {}),
    ...(row.worktree_path ? { worktreePath: row.worktree_path } : {}),
    ...(row.worktree_branch ? { worktreeBranch: row.worktree_branch } : {}),
    ...(row.gh_pr_number !== null ? { ghPrNumber: row.gh_pr_number } : {}),
    ...(row.gh_pr_url ? { ghPrUrl: row.gh_pr_url } : {}),
    ...(row.gh_pr_state ? { ghPrState: row.gh_pr_state as ChannelTaskRecord["ghPrState"] } : {}),
    ...(row.run_summary ? { runSummary: row.run_summary } : {}),
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toArtifact(row: ArtifactRow): ChannelArtifactRecord {
  return {
    id: row.id,
    channelId: row.channel_id,
    ...(row.task_id ? { taskId: row.task_id } : {}),
    title: row.title,
    version: row.version,
    content: row.content,
    ...(row.storage_path ? { storagePath: row.storage_path } : {}),
    isAnnouncement: row.is_announcement !== 0,
    ...(row.last_note ? { lastNote: row.last_note } : {}),
    updatedBy: row.updated_by,
    updatedAt: row.updated_at,
  };
}

function toReminder(row: ReminderRow): ChannelReminderRecord {
  return {
    id: row.id,
    agentId: row.agent_id,
    channelId: row.channel_id,
    ...(row.thread_root_id ? { threadRootId: row.thread_root_id } : {}),
    ...(row.task_id ? { taskId: row.task_id } : {}),
    fireAt: row.fire_at,
    note: row.note,
    status: row.status as ChannelReminderStatus,
    createdAt: row.created_at,
  };
}

function toInbox(row: InboxRow): ChannelInboxItem {
  return {
    id: row.id,
    agentId: row.agent_id,
    reason: row.reason as ChannelInboxReason,
    channelId: row.channel_id,
    ...(row.thread_root_id ? { threadRootId: row.thread_root_id } : {}),
    ...(row.message_seq !== null ? { messageSeq: row.message_seq } : {}),
    ...(row.task_id ? { taskId: row.task_id } : {}),
    ...(row.reminder_id ? { reminderId: row.reminder_id } : {}),
    status: row.status as ChannelInboxStatus,
    createdAt: row.created_at,
    ...(row.acked_at ? { ackedAt: row.acked_at } : {}),
  };
}

function toDraft(row: DraftRow): ChannelDraftRecord {
  return {
    id: row.id,
    agentId: row.agent_id,
    channelId: row.channel_id,
    ...(row.thread_root_id ? { threadRootId: row.thread_root_id } : {}),
    content: row.content,
    baseSeq: row.base_seq,
    createdAt: row.created_at,
  };
}

export function createChannelsStore(options: {
  readonly dbPath: string;
  readonly artifactRoot?: string;
  readonly agentWorkspaceRoot?: string;
}) {
  mkdirSync(dirname(options.dbPath), { recursive: true });
  const artifactRoot = options.artifactRoot ?? join(dirname(options.dbPath), "channel-artifacts");
  const agentWorkspaceRoot = options.agentWorkspaceRoot ?? join(dirname(options.dbPath), "channel-agents");
  mkdirSync(artifactRoot, { recursive: true });
  mkdirSync(agentWorkspaceRoot, { recursive: true });

  const db = new Database(options.dbPath);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA busy_timeout = 5000;");

  db.exec(`
    CREATE TABLE IF NOT EXISTS ch_agents (
      id TEXT PRIMARY KEY,
      handle TEXT NOT NULL UNIQUE,
      display_name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      runtime TEXT NOT NULL DEFAULT 'alphacode',
      model TEXT,
      provider_id TEXT,
      reasoning_effort TEXT,
      permission_mode TEXT NOT NULL DEFAULT 'auto',
      is_onboarding INTEGER NOT NULL DEFAULT 0,
      bridge_url TEXT,
      bridge_token TEXT,
      workspace_dir TEXT,
      capability_scopes_json TEXT NOT NULL DEFAULT '["channel:read","message:send","task:manage","artifact:push","reminder:manage","action:prepare"]',
      presence TEXT NOT NULL DEFAULT 'online',
      status_text TEXT,
      dm_channel_id TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS ch_channels (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      slug TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL,
      topic TEXT,
      default_project_id TEXT,
      dm_agent_id TEXT,
      pinned_artifact_id TEXT,
      archived INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS ch_channel_members (
      channel_id TEXT NOT NULL,
      actor_kind TEXT NOT NULL,
      actor_id TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'member',
      muted INTEGER NOT NULL DEFAULT 0,
      last_read_seq INTEGER NOT NULL DEFAULT 0,
      joined_at TEXT NOT NULL,
      PRIMARY KEY (channel_id, actor_kind, actor_id)
    );

    CREATE TABLE IF NOT EXISTS ch_messages (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      channel_id TEXT NOT NULL,
      thread_root_id TEXT,
      task_id TEXT,
      artifact_id TEXT,
      action_card_id TEXT,
      author_kind TEXT NOT NULL,
      author_id TEXT NOT NULL,
      content TEXT NOT NULL,
      mentions_json TEXT NOT NULL DEFAULT '[]',
      read_by_json TEXT NOT NULL DEFAULT '[]',
      trace_summary TEXT,
      chain_depth INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_ch_messages_channel_seq ON ch_messages(channel_id, seq);
    CREATE INDEX IF NOT EXISTS idx_ch_messages_thread ON ch_messages(thread_root_id, seq);

    CREATE TABLE IF NOT EXISTS ch_action_cards (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      channel_id TEXT NOT NULL,
      thread_root_id TEXT,
      message_id TEXT NOT NULL,
      prepared_by_agent_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      title TEXT NOT NULL,
      summary TEXT,
      payload_json TEXT NOT NULL DEFAULT '{}',
      result_json TEXT,
      committed_by TEXT,
      committed_at TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_ch_action_cards_channel ON ch_action_cards(channel_id, created_at);

    CREATE TABLE IF NOT EXISTS ch_thread_follows (
      thread_root_id TEXT NOT NULL,
      actor_kind TEXT NOT NULL,
      actor_id TEXT NOT NULL,
      following INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (thread_root_id, actor_kind, actor_id)
    );

    CREATE TABLE IF NOT EXISTS ch_tasks (
      id TEXT PRIMARY KEY,
      key TEXT NOT NULL UNIQUE,
      channel_id TEXT NOT NULL,
      thread_root_id TEXT,
      source_message_id TEXT,
      title TEXT NOT NULL,
      description TEXT,
      status TEXT NOT NULL DEFAULT 'todo',
      priority TEXT NOT NULL DEFAULT 'P2',
      position REAL NOT NULL DEFAULT 0,
      assignee_agent_id TEXT,
      project_id TEXT,
      worktree_path TEXT,
      worktree_branch TEXT,
      gh_pr_number INTEGER,
      gh_pr_url TEXT,
      gh_pr_state TEXT,
      run_summary TEXT,
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_ch_tasks_status ON ch_tasks(status, updated_at);

    CREATE TABLE IF NOT EXISTS ch_artifacts (
      id TEXT PRIMARY KEY,
      channel_id TEXT NOT NULL,
      task_id TEXT,
      title TEXT NOT NULL,
      version INTEGER NOT NULL DEFAULT 1,
      content TEXT NOT NULL,
      storage_path TEXT,
      is_announcement INTEGER NOT NULL DEFAULT 0,
      last_note TEXT,
      updated_by TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS ch_reminders (
      id TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL,
      channel_id TEXT NOT NULL,
      thread_root_id TEXT,
      task_id TEXT,
      fire_at TEXT NOT NULL,
      note TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'scheduled',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_ch_reminders_due ON ch_reminders(status, fire_at);

    CREATE TABLE IF NOT EXISTS ch_agent_inbox (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agent_id TEXT NOT NULL,
      reason TEXT NOT NULL,
      channel_id TEXT NOT NULL,
      thread_root_id TEXT,
      message_seq INTEGER,
      task_id TEXT,
      reminder_id TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT NOT NULL,
      acked_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_ch_inbox_agent_status ON ch_agent_inbox(agent_id, status, id);

    CREATE TABLE IF NOT EXISTS ch_agent_read_cursors (
      agent_id TEXT NOT NULL,
      target_key TEXT NOT NULL,
      last_read_seq INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (agent_id, target_key)
    );

    CREATE TABLE IF NOT EXISTS ch_drafts (
      id TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL,
      channel_id TEXT NOT NULL,
      thread_root_id TEXT,
      content TEXT NOT NULL,
      base_seq INTEGER NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS ch_counters (
      name TEXT PRIMARY KEY,
      value INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS ch_message_reactions (
      message_id TEXT NOT NULL,
      emoji TEXT NOT NULL,
      actor_kind TEXT NOT NULL,
      actor_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (message_id, emoji, actor_kind, actor_id)
    );
    CREATE INDEX IF NOT EXISTS idx_ch_reactions_msg ON ch_message_reactions(message_id);
  `);

  // Safe schema evolution for existing DBs
  const taskCols = db.query<{ name: string }, []>("PRAGMA table_info(ch_tasks)").all().map(c => c.name);
  if (!taskCols.includes("gh_pr_url")) {
    db.exec("ALTER TABLE ch_tasks ADD COLUMN gh_pr_url TEXT;");
  }
  if (!taskCols.includes("position")) {
    db.exec("ALTER TABLE ch_tasks ADD COLUMN position REAL NOT NULL DEFAULT 0;");
    const existingRows = db.query<{ id: string }, []>(
      "SELECT id FROM ch_tasks ORDER BY created_at ASC, id ASC",
    ).all();
    db.transaction(() => {
      existingRows.forEach((row, index) => {
        db.query("UPDATE ch_tasks SET position = ? WHERE id = ?").run((index + 1) * 1000, row.id);
      });
    })();
  }
  const msgCols = db.query<{ name: string }, []>("PRAGMA table_info(ch_messages)").all().map(c => c.name);
  if (!msgCols.includes("action_card_id")) {
    db.exec("ALTER TABLE ch_messages ADD COLUMN action_card_id TEXT;");
  }
  const agentCols = db.query<{ name: string }, []>("PRAGMA table_info(ch_agents)").all().map(c => c.name);
  if (!agentCols.includes("description")) {
    db.exec("ALTER TABLE ch_agents ADD COLUMN description TEXT NOT NULL DEFAULT '';");
  }
  if (!agentCols.includes("runtime")) {
    db.exec("ALTER TABLE ch_agents ADD COLUMN runtime TEXT NOT NULL DEFAULT 'alphacode';");
  }
  if (!agentCols.includes("model")) {
    db.exec("ALTER TABLE ch_agents ADD COLUMN model TEXT;");
  }
  if (!agentCols.includes("provider_id")) {
    db.exec("ALTER TABLE ch_agents ADD COLUMN provider_id TEXT;");
  }
  if (!agentCols.includes("reasoning_effort")) {
    db.exec("ALTER TABLE ch_agents ADD COLUMN reasoning_effort TEXT;");
  }
  if (!agentCols.includes("permission_mode")) {
    db.exec("ALTER TABLE ch_agents ADD COLUMN permission_mode TEXT NOT NULL DEFAULT 'auto';");
  }
  if (!agentCols.includes("is_onboarding")) {
    db.exec("ALTER TABLE ch_agents ADD COLUMN is_onboarding INTEGER NOT NULL DEFAULT 0;");
  }
  if (!agentCols.includes("workspace_dir")) {
    db.exec("ALTER TABLE ch_agents ADD COLUMN workspace_dir TEXT;");
  }

  function nextCounter(name: string): number {
    db.query("INSERT INTO ch_counters (name, value) VALUES (?, 0) ON CONFLICT(name) DO NOTHING").run(name);
    db.query("UPDATE ch_counters SET value = value + 1 WHERE name = ?").run(name);
    const row = db.query<{ value: number }, [string]>("SELECT value FROM ch_counters WHERE name = ?").get(name);
    return row?.value ?? 1;
  }

  function latestTargetSeq(channelId: string, threadRootId?: string): number {
    if (threadRootId) {
      const row = db.query<{ m: number | null }, [string, string, string]>(
        "SELECT MAX(seq) AS m FROM ch_messages WHERE channel_id = ? AND (id = ? OR thread_root_id = ?)",
      ).get(channelId, threadRootId, threadRootId);
      return row?.m ?? 0;
    }
    const row = db.query<{ m: number | null }, [string]>(
      "SELECT MAX(seq) AS m FROM ch_messages WHERE channel_id = ? AND thread_root_id IS NULL",
    ).get(channelId);
    return row?.m ?? 0;
  }

  function getAgentReadSeq(agentId: string, channelId: string, threadRootId?: string): number {
    const row = db.query<{ last_read_seq: number }, [string, string]>(
      "SELECT last_read_seq FROM ch_agent_read_cursors WHERE agent_id = ? AND target_key = ?",
    ).get(agentId, targetCursorKey(channelId, threadRootId));
    return row?.last_read_seq ?? 0;
  }

  function setAgentReadSeq(agentId: string, channelId: string, seq: number, threadRootId?: string): void {
    const now = new Date().toISOString();
    const key = targetCursorKey(channelId, threadRootId);
    db.query(`
      INSERT INTO ch_agent_read_cursors (agent_id, target_key, last_read_seq, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(agent_id, target_key) DO UPDATE SET
        last_read_seq = MAX(last_read_seq, excluded.last_read_seq),
        updated_at = excluded.updated_at
    `).run(agentId, key, seq, now);
  }

  function addMemberInternal(
    channelId: string,
    actorKind: "user" | "agent",
    actorId: string,
    role: "admin" | "member" = "member",
  ): void {
    db.query(`
      INSERT INTO ch_channel_members (channel_id, actor_kind, actor_id, role, muted, last_read_seq, joined_at)
      VALUES (?, ?, ?, ?, 0, 0, ?)
      ON CONFLICT(channel_id, actor_kind, actor_id) DO NOTHING
    `).run(channelId, actorKind, actorId, role, new Date().toISOString());
  }

  function listAgents(): ChannelAgentRecord[] {
    return db.query<AgentRow, []>("SELECT * FROM ch_agents ORDER BY created_at ASC").all().map(toAgent);
  }

  function getAgent(idOrHandle: string): ChannelAgentRecord | undefined {
    const clean = idOrHandle.replace(/^@/, "").trim();
    if (!clean) return undefined;
    const row = db.query<AgentRow, [string, string]>(
      "SELECT * FROM ch_agents WHERE id = ? OR lower(handle) = lower(?) LIMIT 1",
    ).get(clean, clean);
    return row ? toAgent(row) : undefined;
  }

  function createOrUpdateAgent(input: {
    readonly id?: string;
    readonly handle: string;
    readonly displayName?: string;
    readonly description?: string;
    readonly runtime?: ChannelAgentRuntime;
    readonly model?: string;
    readonly providerId?: string;
    readonly reasoningEffort?: ChannelAgentReasoningEffort;
    readonly permissionMode?: ChannelAgentPermissionMode;
    readonly isOnboarding?: boolean;
    readonly bridgeUrl?: string;
    readonly bridgeToken?: string;
    readonly capabilityScopes?: readonly string[];
    readonly presence?: ChannelAgentPresence;
  }): ChannelAgentRecord {
    const handle = slugifyChannelName(input.handle.replace(/^@/, ""));
    const existing = getAgent(input.id ?? handle);
    const now = new Date().toISOString();
    const id = existing?.id ?? input.id ?? handle;
    const dmChannelId = existing?.dmChannelId ?? `dm:${id}`;
    const displayName = (input.displayName ?? existing?.displayName ?? handle).trim() || handle;
    const description = (input.description ?? existing?.description ?? "专职协作 Agent").trim() || "专职协作 Agent";
    const runtime: ChannelAgentRuntime = input.runtime ?? existing?.runtime ?? "alphacode";
    const model = input.model !== undefined ? (input.model.trim() || undefined) : existing?.model;
    const providerId = input.providerId !== undefined ? (input.providerId.trim() || undefined) : existing?.providerId;
    const reasoningEffort = input.reasoningEffort !== undefined ? input.reasoningEffort : existing?.reasoningEffort;
    const permissionMode: ChannelAgentPermissionMode = input.permissionMode ?? existing?.permissionMode ?? "auto";
    const isOnboarding = input.isOnboarding ?? existing?.isOnboarding ?? false;
    const bridgeToken = input.bridgeToken ?? existing?.bridgeToken ?? (runtime === "external" ? `agt_${randomBytes(16).toString("hex")}` : undefined);
    const workspaceDir = existing?.workspaceDir ?? join(agentWorkspaceRoot, id);
    const scopes = input.capabilityScopes ?? existing?.capabilityScopes ?? [
      "channel:read",
      "message:send",
      "task:manage",
      "artifact:push",
      "reminder:manage",
      "action:prepare",
    ];

    ensureAgentWorkspaceSeeded(workspaceDir, {
      handle,
      displayName,
      description,
      isOnboarding,
    });

    const hasLegacyRoleCol = agentCols.includes("role");

    db.transaction(() => {
      if (hasLegacyRoleCol) {
        db.query(`
          INSERT INTO ch_agents (
            id, handle, display_name, role, bio, description, runtime, runtime_kind, runtime_label, model, provider_id, reasoning_effort, permission_mode, is_onboarding,
            bridge_url, bridge_token, workspace_dir, capability_scopes_json, presence, status_text, dm_channel_id, last_seen_at, created_at
          ) VALUES (?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            display_name = excluded.display_name,
            role = excluded.role,
            description = excluded.description,
            runtime = excluded.runtime,
            runtime_kind = excluded.runtime_kind,
            runtime_label = excluded.runtime_label,
            model = excluded.model,
            provider_id = excluded.provider_id,
            reasoning_effort = excluded.reasoning_effort,
            permission_mode = excluded.permission_mode,
            is_onboarding = excluded.is_onboarding,
            bridge_url = COALESCE(excluded.bridge_url, ch_agents.bridge_url),
            bridge_token = COALESCE(excluded.bridge_token, ch_agents.bridge_token),
            workspace_dir = COALESCE(excluded.workspace_dir, ch_agents.workspace_dir),
            capability_scopes_json = excluded.capability_scopes_json,
            presence = excluded.presence,
            last_seen_at = excluded.last_seen_at
        `).run(
          id,
          handle,
          displayName,
          description.slice(0, 80),
          description,
          runtime,
          runtime === "external" ? "external_bridge" : "builtin",
          runtime,
          model ?? null,
          providerId ?? null,
          reasoningEffort ?? null,
          permissionMode,
          isOnboarding ? 1 : 0,
          input.bridgeUrl ?? null,
          bridgeToken ?? null,
          workspaceDir,
          JSON.stringify(scopes),
          input.presence ?? existing?.presence ?? (runtime === "external" ? "idle" : "online"),
          existing?.statusText ?? null,
          dmChannelId,
          now,
          existing?.createdAt ?? now,
        );
      } else {
        db.query(`
          INSERT INTO ch_agents (
            id, handle, display_name, description, runtime, model, provider_id, reasoning_effort, permission_mode, is_onboarding,
            bridge_url, bridge_token, workspace_dir, capability_scopes_json, presence, status_text, dm_channel_id, last_seen_at, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            display_name = excluded.display_name,
            description = excluded.description,
            runtime = excluded.runtime,
            model = excluded.model,
            provider_id = excluded.provider_id,
            reasoning_effort = excluded.reasoning_effort,
            permission_mode = excluded.permission_mode,
            is_onboarding = excluded.is_onboarding,
            bridge_url = COALESCE(excluded.bridge_url, ch_agents.bridge_url),
            bridge_token = COALESCE(excluded.bridge_token, ch_agents.bridge_token),
            workspace_dir = COALESCE(excluded.workspace_dir, ch_agents.workspace_dir),
            capability_scopes_json = excluded.capability_scopes_json,
            presence = excluded.presence,
            last_seen_at = excluded.last_seen_at
        `).run(
          id,
          handle,
          displayName,
          description,
          runtime,
          model ?? null,
          providerId ?? null,
          reasoningEffort ?? null,
          permissionMode,
          isOnboarding ? 1 : 0,
          input.bridgeUrl ?? null,
          bridgeToken ?? null,
          workspaceDir,
          JSON.stringify(scopes),
          input.presence ?? existing?.presence ?? (runtime === "external" ? "idle" : "online"),
          existing?.statusText ?? null,
          dmChannelId,
          now,
          existing?.createdAt ?? now,
        );
      }

      // Ensure 1v1 DM channel exists for this agent
      db.query(`
        INSERT INTO ch_channels (id, kind, slug, title, topic, dm_agent_id, archived, created_at, updated_at)
        VALUES (?, 'dm', ?, ?, ?, ?, 0, ?, ?)
        ON CONFLICT(id) DO UPDATE SET title = excluded.title, topic = excluded.topic
      `).run(
        dmChannelId,
        `dm-${handle}`,
        displayName,
        description.slice(0, 140),
        id,
        now,
        now,
      );
      addMemberInternal(dmChannelId, "user", "user", "admin");
      addMemberInternal(dmChannelId, "agent", id, "member");

      // Automatically join #all and all existing public channels
      const publics = db.query<{ id: string }, []>("SELECT id FROM ch_channels WHERE kind = 'public' AND archived = 0").all();
      for (const ch of publics) {
        addMemberInternal(ch.id, "agent", id, "member");
      }
    })();

    return getAgent(id)!;
  }

  function deleteAgent(agentId: string): boolean {
    const ag = getAgent(agentId);
    if (!ag) return false;
    db.transaction(() => {
      db.query("DELETE FROM ch_channel_members WHERE actor_kind = 'agent' AND actor_id = ?").run(ag.id);
      db.query("DELETE FROM ch_agent_inbox WHERE agent_id = ?").run(ag.id);
      db.query("DELETE FROM ch_agent_read_cursors WHERE agent_id = ?").run(ag.id);
      db.query("DELETE FROM ch_drafts WHERE agent_id = ?").run(ag.id);
      db.query("DELETE FROM ch_reminders WHERE agent_id = ?").run(ag.id);
      db.query("DELETE FROM ch_thread_follows WHERE actor_kind = 'agent' AND actor_id = ?").run(ag.id);
      db.query("DELETE FROM ch_channels WHERE id = ?").run(ag.dmChannelId);
      db.query("DELETE FROM ch_channel_members WHERE channel_id = ?").run(ag.dmChannelId);
      db.query("DELETE FROM ch_agents WHERE id = ?").run(ag.id);
    })();
    return true;
  }

  function addChannelMembers(channelId: string, agentIds: readonly string[]): ChannelAgentRecord[] {
    const ch = getChannel(channelId);
    if (!ch) throw new Error(`CHANNEL_NOT_FOUND:${channelId}`);
    db.transaction(() => {
      for (const rawId of agentIds) {
        const ag = getAgent(rawId);
        if (ag) addMemberInternal(ch.id, "agent", ag.id, "member");
      }
    })();
    return listChannelAgents(ch.id);
  }

  function updateAgentPresence(agentId: string, presence: ChannelAgentPresence, statusText?: string): ChannelAgentRecord | undefined {
    const now = new Date().toISOString();
    db.query("UPDATE ch_agents SET presence = ?, status_text = ?, last_seen_at = ? WHERE id = ?")
      .run(presence, statusText ?? null, now, agentId);
    return getAgent(agentId);
  }

  function getChannel(idOrSlug: string): ChannelRecord | undefined {
    const clean = idOrSlug.replace(/^#/, "").trim();
    const row = db.query<ChannelRow, [string, string]>(
      "SELECT * FROM ch_channels WHERE id = ? OR slug = ? LIMIT 1",
    ).get(clean, clean);
    return row ? toChannel(row) : undefined;
  }

  function listChannels(opts?: { readonly kind?: ChannelKind; readonly includeArchived?: boolean }): ChannelRecord[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (opts?.kind) {
      clauses.push("kind = ?");
      params.push(opts.kind);
    }
    if (!opts?.includeArchived) {
      clauses.push("archived = 0");
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    return db.query<ChannelRow, string[]>(
      `SELECT * FROM ch_channels ${where} ORDER BY CASE WHEN id = 'all' THEN 0 ELSE 1 END, created_at ASC`,
    ).all(...params).map(toChannel);
  }

  function createChannel(input: {
    readonly id?: string;
    readonly kind: "public" | "private";
    readonly title: string;
    readonly topic?: string;
    readonly defaultProjectId?: string;
    readonly memberAgentIds?: readonly string[];
  }): ChannelRecord {
    const now = new Date().toISOString();
    const baseSlug = slugifyChannelName(input.title);
    let slug = baseSlug;
    let suffix = 1;
    while (db.query<{ id: string }, [string]>("SELECT id FROM ch_channels WHERE slug = ?").get(slug)) {
      suffix++;
      slug = `${baseSlug}-${suffix}`;
    }
    const id = input.id ?? `ch:${slug}`;
    db.transaction(() => {
      db.query(`
        INSERT INTO ch_channels (id, kind, slug, title, topic, default_project_id, archived, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)
      `).run(id, input.kind, slug, input.title.trim(), input.topic?.trim() ?? null, input.defaultProjectId ?? null, now, now);

      addMemberInternal(id, "user", "user", "admin");
      const agentIds = input.kind === "public"
        ? listAgents().map(a => a.id)
        : [...new Set(input.memberAgentIds ?? [])];
      for (const agentId of agentIds) {
        if (getAgent(agentId)) addMemberInternal(id, "agent", agentId, "member");
      }
    })();
    return getChannel(id)!;
  }

  function deleteChannel(channelId: string): boolean {
    if (channelId === "all") return false;
    const ch = getChannel(channelId);
    if (!ch || ch.kind === "dm") return false;
    db.transaction(() => {
      db.query("DELETE FROM ch_channel_members WHERE channel_id = ?").run(ch.id);
      db.query("DELETE FROM ch_messages WHERE channel_id = ?").run(ch.id);
      db.query("DELETE FROM ch_agent_inbox WHERE channel_id = ?").run(ch.id);
      db.query("DELETE FROM ch_reminders WHERE channel_id = ?").run(ch.id);
      db.query("DELETE FROM ch_artifacts WHERE channel_id = ?").run(ch.id);
      db.query("DELETE FROM ch_tasks WHERE channel_id = ?").run(ch.id);
      db.query("DELETE FROM ch_channels WHERE id = ?").run(ch.id);
    })();
    return true;
  }

  function listChannelMembers(channelId: string): ChannelMemberRecord[] {
    return db.query<MemberRow, [string]>("SELECT * FROM ch_channel_members WHERE channel_id = ?").all(channelId).map(toMember);
  }

  function listChannelAgents(channelId: string): ChannelAgentRecord[] {
    const ch = getChannel(channelId);
    if (!ch) return [];
    // Unified rule: #all and public channels include all active agents + explicit members (never misses #all!)
    if (ch.id === "all" || ch.kind === "public") {
      return listAgents();
    }
    if (ch.kind === "dm" && ch.dmAgentId) {
      const ag = getAgent(ch.dmAgentId);
      return ag ? [ag] : [];
    }
    return db.query<AgentRow, [string]>(`
      SELECT a.* FROM ch_agents a
      INNER JOIN ch_channel_members m ON m.actor_kind = 'agent' AND m.actor_id = a.id
      WHERE m.channel_id = ?
      ORDER BY a.created_at ASC
    `).all(ch.id).map(toAgent);
  }

  function markUserChannelRead(channelId: string): void {
    const maxSeq = latestTargetSeq(channelId);
    db.query(`
      INSERT INTO ch_channel_members (channel_id, actor_kind, actor_id, role, muted, last_read_seq, joined_at)
      VALUES (?, 'user', 'user', 'admin', 0, ?, ?)
      ON CONFLICT(channel_id, actor_kind, actor_id) DO UPDATE SET last_read_seq = MAX(last_read_seq, excluded.last_read_seq)
    `).run(channelId, maxSeq, new Date().toISOString());
  }

  function setThreadFollow(threadRootId: string, actorKind: "user" | "agent", actorId: string, following: boolean): void {
    db.query(`
      INSERT INTO ch_thread_follows (thread_root_id, actor_kind, actor_id, following, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(thread_root_id, actor_kind, actor_id) DO UPDATE SET
        following = excluded.following,
        updated_at = excluded.updated_at
    `).run(threadRootId, actorKind, actorId, following ? 1 : 0, new Date().toISOString());
  }

  function isFollowingThread(threadRootId: string, actorKind: "user" | "agent", actorId: string): boolean {
    const row = db.query<{ following: number }, [string, string, string]>(
      "SELECT following FROM ch_thread_follows WHERE thread_root_id = ? AND actor_kind = ? AND actor_id = ?",
    ).get(threadRootId, actorKind, actorId);
    return row ? row.following !== 0 : false;
  }

  function listThreadFollowerAgents(threadRootId: string): string[] {
    return db.query<{ actor_id: string }, [string]>(
      "SELECT actor_id FROM ch_thread_follows WHERE thread_root_id = ? AND actor_kind = 'agent' AND following = 1",
    ).all(threadRootId).map(r => r.actor_id);
  }

  function getMessageById(id: string): ChannelMessageRecord | undefined {
    const row = db.query<MessageRow, [string]>("SELECT * FROM ch_messages WHERE id = ?").get(id);
    return row ? toMessage(row) : undefined;
  }

  function listMessages(channelId: string, opts?: { readonly threadRootId?: string; readonly sinceSeq?: number; readonly limit?: number }): ChannelMessageRecord[] {
    const limit = Math.max(1, Math.min(opts?.limit ?? 100, 300));
    const sinceSeq = opts?.sinceSeq ?? 0;
    if (opts?.threadRootId) {
      return db.query<MessageRow, [string, string, number, number]>(
        "SELECT * FROM ch_messages WHERE channel_id = ? AND thread_root_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?",
      ).all(channelId, opts.threadRootId, sinceSeq, limit).map(toMessage);
    }
    return db.query<MessageRow, [string, number, number]>(
      "SELECT * FROM ch_messages WHERE channel_id = ? AND thread_root_id IS NULL AND seq > ? ORDER BY seq ASC LIMIT ?",
    ).all(channelId, sinceSeq, limit).map(toMessage);
  }

  function listRecentTopLevelMessages(channelId: string, limit = 80): ChannelMessageRecord[] {
    const safeLimit = Math.max(1, Math.min(limit, 300));
    const rows = db.query<MessageRow, [string, number]>(
      "SELECT * FROM ch_messages WHERE channel_id = ? AND thread_root_id IS NULL ORDER BY seq DESC LIMIT ?",
    ).all(channelId, safeLimit);
    return rows.reverse().map(toMessage);
  }

  /**
   * Atomically posts a message, enforces single-level threads, optionally applies
   * Raft's Freshness Gate for agents, updates thread follows, and fans out
   * durable `ch_agent_inbox` rows (including unified #all resolution!).
   */
  function postMessage(input: {
    readonly channelId: string;
    readonly authorKind: ChannelActorKind;
    readonly authorId: string;
    readonly content: string;
    readonly threadRootId?: string;
    readonly taskId?: string;
    readonly artifactId?: string;
    readonly actionCardId?: string;
    readonly traceSummary?: string;
    readonly chainDepth?: number;
    readonly forceAnyway?: boolean;
    readonly maxChainDepth?: number;
  }): ChannelSendResult {
    const channel = getChannel(input.channelId);
    if (!channel) throw new Error(`CHANNEL_NOT_FOUND:${input.channelId}`);

    // Enforce single-level threading (Raft rule: no nested threads inside threads!)
    let resolvedThreadRootId = input.threadRootId;
    if (resolvedThreadRootId) {
      const parent = getMessageById(resolvedThreadRootId);
      if (parent?.threadRootId) {
        resolvedThreadRootId = parent.threadRootId;
      }
    }

    const content = input.content.trim();
    if (!content) throw new Error("EMPTY_MESSAGE");

    // Raft Freshness Gate for agents: if new messages arrived after agent's last read,
    // hold as draft and return unseen messages unless `--anyway` is set.
    if (input.authorKind === "agent" && !input.forceAnyway) {
      const latestSeq = latestTargetSeq(channel.id, resolvedThreadRootId);
      const agentReadSeq = getAgentReadSeq(input.authorId, channel.id, resolvedThreadRootId);
      if (latestSeq > agentReadSeq && agentReadSeq > 0) {
        const unseen = listMessages(channel.id, {
          ...(resolvedThreadRootId ? { threadRootId: resolvedThreadRootId } : {}),
          sinceSeq: agentReadSeq,
          limit: 20,
        }).filter(m => !(m.authorKind === "agent" && m.authorId === input.authorId));
        if (unseen.length > 0) {
          const draftId = `draft-${randomUUID().slice(0, 8)}`;
          db.query(`
            INSERT INTO ch_drafts (id, agent_id, channel_id, thread_root_id, content, base_seq, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
          `).run(draftId, input.authorId, channel.id, resolvedThreadRootId ?? null, content, latestSeq, new Date().toISOString());
          setAgentReadSeq(input.authorId, channel.id, latestSeq, resolvedThreadRootId);
          return { ok: false, stale: true, draftId, latestSeq, unseenMessages: unseen };
        }
      }
    }

    const allAgents = listAgents();
    const mentions = parseMentions(content, allAgents.map(a => a.handle));
    const maxChain = input.maxChainDepth ?? DEFAULT_MAX_CHAIN_DEPTH;
    const chainDepth = input.authorKind === "user" ? 0 : (input.chainDepth ?? 1);
    const now = new Date().toISOString();
    const id = randomUUID();

    const wokenSet = new Set<string>();
    let createdMsg!: ChannelMessageRecord;

    db.transaction(() => {
      db.query(`
        INSERT INTO ch_messages (
          id, channel_id, thread_root_id, task_id, artifact_id, action_card_id, author_kind, author_id,
          content, mentions_json, read_by_json, trace_summary, chain_depth, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?, ?)
      `).run(
        id,
        channel.id,
        resolvedThreadRootId ?? null,
        input.taskId ?? null,
        input.artifactId ?? null,
        input.actionCardId ?? null,
        input.authorKind,
        input.authorId,
        content,
        JSON.stringify(mentions),
        input.traceSummary ?? null,
        chainDepth,
        now,
      );
      const inserted = getMessageById(id)!;
      createdMsg = inserted;

      db.query("UPDATE ch_channels SET updated_at = ? WHERE id = ?").run(now, channel.id);

      // Update author read cursor
      if (input.authorKind === "user") {
        markUserChannelRead(channel.id);
      } else if (input.authorKind === "agent") {
        setAgentReadSeq(input.authorId, channel.id, inserted.seq, resolvedThreadRootId);
      }

      // Auto-follow thread for author
      if (resolvedThreadRootId && (input.authorKind === "user" || input.authorKind === "agent")) {
        setThreadFollow(resolvedThreadRootId, input.authorKind, input.authorId, true);
      }

      // Guard against infinite agent-to-agent loops via chainDepth circuit breaker
      if (input.authorKind === "agent" && chainDepth >= maxChain) {
        return;
      }

      const eligibleAgents = listChannelAgents(channel.id);
      const eligibleIds = new Set(eligibleAgents.map(a => a.id));

      const enqueueInbox = (agentId: string, reason: ChannelInboxReason) => {
        if (input.authorKind === "agent" && agentId === input.authorId) return;
        if (wokenSet.has(agentId)) return;
        wokenSet.add(agentId);
        db.query(`
          INSERT INTO ch_agent_inbox (
            agent_id, reason, channel_id, thread_root_id, message_seq, task_id, status, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)
        `).run(agentId, reason, channel.id, resolvedThreadRootId ?? null, inserted.seq, input.taskId ?? null, now);
      };

      // 1) DM always wakes the DM agent
      if (channel.kind === "dm" && channel.dmAgentId) {
        enqueueInbox(channel.dmAgentId, "dm");
      }

      // 2) Explicit @mentions (and @all)
      if (mentions.includes("all")) {
        for (const ag of eligibleAgents) {
          enqueueInbox(ag.id, "mention");
          if (resolvedThreadRootId) setThreadFollow(resolvedThreadRootId, "agent", ag.id, true);
        }
      } else {
        for (const handle of mentions) {
          const target = getAgent(handle);
          if (!target) continue;
          // Auto-add mentioned agent to private channel if user explicitly mentioned them
          if (!eligibleIds.has(target.id) && input.authorKind === "user" && channel.kind === "private") {
            addMemberInternal(channel.id, "agent", target.id, "member");
            eligibleIds.add(target.id);
          }
          if (eligibleIds.has(target.id) || channel.id === "all" || channel.kind === "public") {
            enqueueInbox(target.id, "mention");
            if (resolvedThreadRootId) setThreadFollow(resolvedThreadRootId, "agent", target.id, true);
          }
        }
      }

      // 3) Thread followers (single-level thread reply wakes following agents)
      if (resolvedThreadRootId) {
        for (const followerId of listThreadFollowerAgents(resolvedThreadRootId)) {
          if (eligibleIds.has(followerId) || channel.id === "all" || channel.kind === "public") {
            enqueueInbox(followerId, "thread_reply");
          }
        }
      }

      // 4) Raft-style natural conversation in topic channels:
      // - In a 1-agent private room (e.g. #onboarding with Cindy): directly wake as "mention".
      // - In any topic channel (public or private, excluding server-wide #all): when a human posts a
      //   top-level message without explicit @mentions, deliver as "channel_message" to non-muted
      //   channel agents so each specialist can autonomously decide to reply, claim work, or stay quiet.
      if (
        input.authorKind === "user" &&
        !resolvedThreadRootId &&
        mentions.length === 0 &&
        wokenSet.size === 0
      ) {
        if (channel.kind === "private" && eligibleAgents.length === 1) {
          enqueueInbox(eligibleAgents[0]!.id, "mention");
        } else if ((channel.kind === "public" || channel.kind === "private") && channel.id !== "all") {
          const mutedIds = new Set(
            db.query<{ actor_id: string }, [string]>(
              "SELECT actor_id FROM ch_channel_members WHERE channel_id = ? AND actor_kind = 'agent' AND muted != 0",
            ).all(channel.id).map(r => r.actor_id),
          );
          for (const ag of eligibleAgents) {
            if (!mutedIds.has(ag.id)) {
              enqueueInbox(ag.id, "channel_message");
            }
          }
        }
      }
    })();

    return { ok: true, message: createdMsg, wokenAgentIds: [...wokenSet] };
  }

  function getDraft(draftId: string): ChannelDraftRecord | undefined {
    const row = db.query<DraftRow, [string]>("SELECT * FROM ch_drafts WHERE id = ?").get(draftId);
    return row ? toDraft(row) : undefined;
  }

  function sendDraft(agentId: string, draftId: string): ChannelSendResult {
    const draft = getDraft(draftId);
    if (!draft || draft.agentId !== agentId) throw new Error(`DRAFT_NOT_FOUND:${draftId}`);
    db.query("DELETE FROM ch_drafts WHERE id = ?").run(draftId);
    return postMessage({
      channelId: draft.channelId,
      authorKind: "agent",
      authorId: agentId,
      content: draft.content,
      ...(draft.threadRootId ? { threadRootId: draft.threadRootId } : {}),
      forceAnyway: true,
    });
  }

  /**
   * Idempotent pull-based inbox check (solves Raft Issue #20 re-delivery bug!).
   * Marks messages read (adding green read checkmarks) and optionally acks in one transaction.
   */
  function checkInbox(agentId: string, opts?: { readonly ack?: boolean; readonly limit?: number }): {
    readonly items: readonly ChannelInboxItem[];
    readonly messages: readonly ChannelMessageRecord[];
  } {
    const limit = Math.max(1, Math.min(opts?.limit ?? 30, 100));
    const items = db.query<InboxRow, [string, number]>(
      "SELECT * FROM ch_agent_inbox WHERE agent_id = ? AND status != 'acked' ORDER BY id ASC LIMIT ?",
    ).all(agentId, limit).map(toInbox);

    const messages: ChannelMessageRecord[] = [];
    const seenSeq = new Set<number>();
    const now = new Date().toISOString();

    db.transaction(() => {
      for (const item of items) {
        if (item.messageSeq !== undefined && !seenSeq.has(item.messageSeq)) {
          seenSeq.add(item.messageSeq);
          const row = db.query<MessageRow, [number]>("SELECT * FROM ch_messages WHERE seq = ?").get(item.messageSeq);
          if (row) {
            const msg = toMessage(row);
            // Record read mark for agent so UI can show `@handle ✓`
            if (!msg.readBy.includes(agentId)) {
              const nextReadBy = [...msg.readBy, agentId];
              db.query("UPDATE ch_messages SET read_by_json = ? WHERE seq = ?")
                .run(JSON.stringify(nextReadBy), msg.seq);
              messages.push({ ...msg, readBy: nextReadBy });
            } else {
              messages.push(msg);
            }
            setAgentReadSeq(agentId, msg.channelId, msg.seq, msg.threadRootId);
          }
        }
        if (opts?.ack) {
          db.query("UPDATE ch_agent_inbox SET status = 'acked', acked_at = ? WHERE id = ?").run(now, item.id);
        } else if (item.status === "pending") {
          db.query("UPDATE ch_agent_inbox SET status = 'delivered' WHERE id = ?").run(item.id);
        }
      }
    })();

    return { items, messages };
  }

  function ackInbox(agentId: string, itemIds?: readonly number[]): number {
    const now = new Date().toISOString();
    if (!itemIds || itemIds.length === 0) {
      const res = db.query("UPDATE ch_agent_inbox SET status = 'acked', acked_at = ? WHERE agent_id = ? AND status != 'acked'")
        .run(now, agentId);
      return res.changes;
    }
    let count = 0;
    db.transaction(() => {
      for (const id of itemIds) {
        const res = db.query("UPDATE ch_agent_inbox SET status = 'acked', acked_at = ? WHERE id = ? AND agent_id = ? AND status != 'acked'")
          .run(now, id, agentId);
        count += res.changes;
      }
    })();
    return count;
  }

  function pendingInboxCount(agentId: string): number {
    const row = db.query<{ c: number }, [string]>(
      "SELECT COUNT(*) AS c FROM ch_agent_inbox WHERE agent_id = ? AND status != 'acked'",
    ).get(agentId);
    return row?.c ?? 0;
  }

  // ==================== MULTICA TASKS ====================

  function listTasks(opts?: { readonly channelId?: string; readonly status?: ChannelTaskStatus; readonly assigneeAgentId?: string }): ChannelTaskRecord[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (opts?.channelId) { clauses.push("channel_id = ?"); params.push(opts.channelId); }
    if (opts?.status) { clauses.push("status = ?"); params.push(opts.status); }
    if (opts?.assigneeAgentId) { clauses.push("assignee_agent_id = ?"); params.push(opts.assigneeAgentId); }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    return db.query<TaskRow, string[]>(
      `SELECT * FROM ch_tasks ${where} ORDER BY position ASC, created_at ASC`,
    ).all(...params).map(toTask);
  }

  function nextTaskPosition(): number {
    const row = db.query<{ max_pos: number | null }, []>("SELECT MAX(position) AS max_pos FROM ch_tasks").get();
    return (row?.max_pos ?? 0) + 1000;
  }

  function rebalanceTaskPositions(): void {
    const rows = db.query<{ id: string }, []>(
      "SELECT id FROM ch_tasks ORDER BY position ASC, created_at ASC, id ASC",
    ).all();
    rows.forEach((row, index) => {
      db.query("UPDATE ch_tasks SET position = ? WHERE id = ?").run((index + 1) * 1000, row.id);
    });
  }

  function getTask(idOrKey: string): ChannelTaskRecord | undefined {
    const row = db.query<TaskRow, [string, string]>(
      "SELECT * FROM ch_tasks WHERE id = ? OR upper(key) = upper(?) LIMIT 1",
    ).get(idOrKey, idOrKey);
    return row ? toTask(row) : undefined;
  }

  function createTask(input: {
    readonly channelId: string;
    readonly title: string;
    readonly description?: string;
    readonly status?: ChannelTaskStatus;
    readonly priority?: ChannelTaskPriority;
    readonly assigneeAgentId?: string;
    readonly sourceMessageId?: string;
    readonly projectId?: string;
    readonly createdBy?: string;
    readonly noStart?: boolean;
  }): { readonly task: ChannelTaskRecord; readonly wokenAgentIds: readonly string[] } {
    const ch = getChannel(input.channelId) ?? getChannel("all")!;
    const num = nextCounter("task_key");
    const key = `ALF-${num}`;
    const id = `task-${randomUUID().slice(0, 8)}`;
    const now = new Date().toISOString();
    const status = normalizeTaskStatus(input.status);
    const priority = input.priority ? normalizeTaskPriority(input.priority) : "none";
    const position = nextTaskPosition();
    const assignee = input.assigneeAgentId ? getAgent(input.assigneeAgentId) : undefined;
    const woken: string[] = [];

    let threadRootId = input.sourceMessageId;
    if (threadRootId) {
      const existing = getMessageById(threadRootId);
      if (existing?.threadRootId) threadRootId = existing.threadRootId;
    }

    db.transaction(() => {
      // Anchor a top-level message in the channel if no sourceMessageId was given
      if (!threadRootId) {
        const anchorId = randomUUID();
        db.query(`
          INSERT INTO ch_messages (
            id, channel_id, task_id, author_kind, author_id, content, mentions_json, read_by_json, chain_depth, created_at
          ) VALUES (?, ?, ?, 'system', ?, ?, ?, '[]', 0, ?)
        `).run(
          anchorId,
          ch.id,
          id,
          input.createdBy ?? "user",
          `创建任务 ${key}：${input.title.trim()}${assignee ? `（负责人 @${assignee.handle}）` : ""}`,
          JSON.stringify(assignee ? [assignee.handle] : []),
          now,
        );
        threadRootId = anchorId;
      } else {
        db.query("UPDATE ch_messages SET task_id = COALESCE(task_id, ?) WHERE id = ?").run(id, threadRootId);
      }

      db.query(`
        INSERT INTO ch_tasks (
          id, key, channel_id, thread_root_id, source_message_id, title, description,
          status, priority, position, assignee_agent_id, project_id, run_summary, created_by, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id,
        key,
        ch.id,
        threadRootId ?? null,
        input.sourceMessageId ?? null,
        input.title.trim(),
        input.description?.trim() ?? null,
        status,
        priority,
        position,
        assignee?.id ?? null,
        input.projectId ?? ch.defaultProjectId ?? null,
        assignee ? `已指派 @${assignee.handle}` : "待认领",
        input.createdBy ?? "user",
        now,
        now,
      );

      // Multica trigger semantics: parked (backlog) and terminal (done/cancelled)
      // statuses do not auto-start an agent run, nor does explicit noStart.
      const isActionableTask = !input.noStart && !isParkedTaskStatus(status) && !isTerminalTaskStatus(status);
      if (isActionableTask && assignee) {
        if (threadRootId) setThreadFollow(threadRootId, "agent", assignee.id, true);
        db.query(`
          INSERT INTO ch_agent_inbox (agent_id, reason, channel_id, thread_root_id, task_id, status, created_at)
          VALUES (?, 'task_assigned', ?, ?, ?, 'pending', ?)
        `).run(assignee.id, ch.id, threadRootId ?? null, id, now);
        woken.push(assignee.id);
      } else if (
        isActionableTask
        && !assignee
        && ch.id !== "all"
        && (ch.kind === "public" || ch.kind === "private")
        && (input.createdBy ?? "user") === "user"
      ) {
        // Raft-style open task in a topic channel: notify non-muted members so the right specialist can self-claim.
        const mutedIds = new Set(
          db.query<{ actor_id: string }, [string]>(
            "SELECT actor_id FROM ch_channel_members WHERE channel_id = ? AND actor_kind = 'agent' AND muted != 0",
          ).all(ch.id).map(r => r.actor_id),
        );
        for (const ag of listChannelAgents(ch.id)) {
          if (mutedIds.has(ag.id)) continue;
          db.query(`
            INSERT INTO ch_agent_inbox (agent_id, reason, channel_id, thread_root_id, task_id, status, created_at)
            VALUES (?, 'task_open', ?, ?, ?, 'pending', ?)
          `).run(ag.id, ch.id, threadRootId ?? null, id, now);
          woken.push(ag.id);
        }
      }
      db.query("UPDATE ch_channels SET updated_at = ? WHERE id = ?").run(now, ch.id);
    })();

    return { task: getTask(id)!, wokenAgentIds: woken };
  }

  function updateTask(
    idOrKey: string,
    patch: {
      readonly title?: string;
      readonly description?: string;
      readonly status?: ChannelTaskStatus;
      readonly priority?: ChannelTaskPriority;
      readonly position?: number;
      readonly assigneeAgentId?: string | null;
      readonly projectId?: string | null;
      readonly worktreePath?: string | null;
      readonly worktreeBranch?: string | null;
      readonly ghPrNumber?: number;
      readonly ghPrUrl?: string;
      readonly ghPrState?: "open" | "merged" | "closed";
      readonly runSummary?: string;
      readonly noStart?: boolean;
    },
  ): { readonly task: ChannelTaskRecord | undefined; readonly wokenAgentIds: readonly string[] } {
    const existing = getTask(idOrKey);
    if (!existing) return { task: undefined, wokenAgentIds: [] };
    const now = new Date().toISOString();
    const nextStatus = patch.status ? normalizeTaskStatus(patch.status) : existing.status;
    const nextPriority = patch.priority ? normalizeTaskPriority(patch.priority) : existing.priority;
    const nextPosition =
      typeof patch.position === "number" && Number.isFinite(patch.position)
        ? patch.position
        : existing.position;
    const nextAssignee = patch.assigneeAgentId === undefined
      ? existing.assigneeAgentId
      : patch.assigneeAgentId === null
        ? undefined
        : getAgent(patch.assigneeAgentId)?.id;
    const nextProjectId = patch.projectId === undefined ? existing.projectId : (patch.projectId ?? undefined);
    const nextWorktreePath = patch.worktreePath === undefined ? existing.worktreePath : (patch.worktreePath ?? undefined);
    const nextWorktreeBranch = patch.worktreeBranch === undefined ? existing.worktreeBranch : (patch.worktreeBranch ?? undefined);
    const woken: string[] = [];

    db.transaction(() => {
      db.query(`
        UPDATE ch_tasks SET
          title = ?, description = ?, status = ?, priority = ?, position = ?, assignee_agent_id = ?, project_id = ?,
          worktree_path = ?, worktree_branch = ?, gh_pr_number = ?, gh_pr_url = ?, gh_pr_state = ?,
          run_summary = ?, updated_at = ?
        WHERE id = ?
      `).run(
        patch.title ?? existing.title,
        patch.description ?? existing.description ?? null,
        nextStatus,
        nextPriority,
        nextPosition,
        nextAssignee ?? null,
        nextProjectId ?? null,
        nextWorktreePath ?? null,
        nextWorktreeBranch ?? null,
        patch.ghPrNumber ?? existing.ghPrNumber ?? null,
        patch.ghPrUrl ?? existing.ghPrUrl ?? null,
        patch.ghPrState ?? existing.ghPrState ?? null,
        patch.runSummary ?? existing.runSummary ?? null,
        now,
        existing.id,
      );

      // Multica trigger semantics:
      // - Never wake when noStart is set, or target status is parked (backlog) or terminal (done/cancelled).
      // - Wake on assignee change, promotion out of parked status, or explicit move into in_progress.
      const assigneeChanged = nextAssignee !== existing.assigneeAgentId;
      const promotedFromParked = isParkedTaskStatus(existing.status) && !isParkedTaskStatus(nextStatus);
      const enteredInProgress = nextStatus === "in_progress" && existing.status !== "in_progress";
      const shouldWake = Boolean(
        nextAssignee
        && !patch.noStart
        && !isParkedTaskStatus(nextStatus)
        && !isTerminalTaskStatus(nextStatus)
        && (assigneeChanged || promotedFromParked || enteredInProgress),
      );
      if (shouldWake && nextAssignee) {
        if (existing.threadRootId) setThreadFollow(existing.threadRootId, "agent", nextAssignee, true);
        db.query(`
          INSERT INTO ch_agent_inbox (agent_id, reason, channel_id, thread_root_id, task_id, status, created_at)
          VALUES (?, 'task_assigned', ?, ?, ?, 'pending', ?)
        `).run(nextAssignee, existing.channelId, existing.threadRootId ?? null, existing.id, now);
        woken.push(nextAssignee);
      }
    })();

    return { task: getTask(existing.id), wokenAgentIds: woken };
  }

  function claimTask(
    idOrKey: string,
    agentId: string,
    opts?: { readonly force?: boolean },
  ):
    | { readonly ok: true; readonly task: ChannelTaskRecord }
    | { readonly ok: false; readonly notFound: true }
    | { readonly ok: false; readonly alreadyClaimed: true; readonly task: ChannelTaskRecord } {
    const ag = getAgent(agentId);
    const resolvedAgentId = ag?.id ?? agentId;
    let outcome:
      | { readonly ok: true; readonly task: ChannelTaskRecord }
      | { readonly ok: false; readonly notFound: true }
      | { readonly ok: false; readonly alreadyClaimed: true; readonly task: ChannelTaskRecord } = {
        ok: false,
        notFound: true,
      };
    db.transaction(() => {
      const existing = getTask(idOrKey);
      if (!existing) {
        outcome = { ok: false, notFound: true };
        return;
      }
      if (existing.assigneeAgentId && existing.assigneeAgentId !== resolvedAgentId && !opts?.force) {
        outcome = { ok: false, alreadyClaimed: true, task: existing };
        return;
      }
      const now = new Date().toISOString();
      const nextStatus: ChannelTaskStatus =
        existing.status === "todo" || existing.status === "backlog" ? "in_progress" : existing.status;
      const label = ag?.handle ?? resolvedAgentId;
      db.query(`
        UPDATE ch_tasks SET assignee_agent_id = ?, status = ?, run_summary = ?, updated_at = ?
        WHERE id = ?
      `).run(resolvedAgentId, nextStatus, `● @${label} 已认领`, now, existing.id);
      if (existing.threadRootId) {
        setThreadFollow(existing.threadRootId, "agent", resolvedAgentId, true);
      }
      db.query("UPDATE ch_channels SET updated_at = ? WHERE id = ?").run(now, existing.channelId);
      outcome = { ok: true, task: getTask(existing.id)! };
    })();
    return outcome;
  }

  function moveTask(
    idOrKey: string,
    input: {
      readonly status?: ChannelTaskStatus;
      readonly assigneeAgentId?: string | null;
      readonly beforeId?: string | null;
      readonly afterId?: string | null;
      readonly position?: number;
      readonly noStart?: boolean;
    },
  ): { readonly task: ChannelTaskRecord | undefined; readonly wokenAgentIds: readonly string[] } {
    const existing = getTask(idOrKey);
    if (!existing) return { task: undefined, wokenAgentIds: [] };

    const computeAnchoredPosition = (): number => {
      if (typeof input.position === "number" && Number.isFinite(input.position)) {
        return input.position;
      }
      const before = input.beforeId && input.beforeId !== existing.id ? getTask(input.beforeId) : undefined;
      const after = input.afterId && input.afterId !== existing.id ? getTask(input.afterId) : undefined;
      if (before && after) {
        if (before.position < after.position) {
          const mid = before.position + (after.position - before.position) / 2;
          if (mid > before.position && mid < after.position && Number.isFinite(mid)) {
            return mid;
          }
        }
        // Gap exhausted or stale ordering — rebalance cleanly and recompute once
        rebalanceTaskPositions();
        const b2 = getTask(before.id);
        const a2 = getTask(after.id);
        if (b2 && a2 && b2.position < a2.position) {
          return b2.position + (a2.position - b2.position) / 2;
        }
        return nextTaskPosition();
      }
      if (before) return before.position + 1000;
      if (after) return after.position - 1000;
      return existing.position;
    };

    const nextPosition = computeAnchoredPosition();
    return updateTask(existing.id, {
      ...(input.status !== undefined && input.status !== existing.status ? { status: input.status } : {}),
      ...(input.assigneeAgentId !== undefined ? { assigneeAgentId: input.assigneeAgentId } : {}),
      position: nextPosition,
      ...(input.noStart ? { noStart: true } : {}),
    });
  }

  function deleteTask(idOrKey: string): { readonly ok: boolean; readonly channelId?: string } {
    const existing = getTask(idOrKey);
    if (!existing) return { ok: false };
    db.transaction(() => {
      db.query("DELETE FROM ch_agent_inbox WHERE task_id = ?").run(existing.id);
      db.query("DELETE FROM ch_reminders WHERE task_id = ?").run(existing.id);
      db.query("UPDATE ch_messages SET task_id = NULL WHERE task_id = ?").run(existing.id);
      db.query("DELETE FROM ch_tasks WHERE id = ?").run(existing.id);
    })();
    return { ok: true, channelId: existing.channelId };
  }

  // ==================== ARTIFACTS ====================

  function listArtifacts(channelId?: string): ChannelArtifactRecord[] {
    if (channelId) {
      return db.query<ArtifactRow, [string]>(
        "SELECT * FROM ch_artifacts WHERE channel_id = ? ORDER BY is_announcement DESC, updated_at DESC",
      ).all(channelId).map(toArtifact);
    }
    return db.query<ArtifactRow, []>("SELECT * FROM ch_artifacts ORDER BY updated_at DESC").all().map(toArtifact);
  }

  function getArtifact(id: string): ChannelArtifactRecord | undefined {
    const row = db.query<ArtifactRow, [string]>("SELECT * FROM ch_artifacts WHERE id = ?").get(id);
    return row ? toArtifact(row) : undefined;
  }

  function pushArtifact(input: {
    readonly id?: string;
    readonly channelId: string;
    readonly taskId?: string;
    readonly title: string;
    readonly content: string;
    readonly note?: string;
    readonly isAnnouncement?: boolean;
    readonly updatedBy: string;
  }): ChannelArtifactRecord {
    const ch = getChannel(input.channelId);
    if (!ch) throw new Error(`CHANNEL_NOT_FOUND:${input.channelId}`);
    const now = new Date().toISOString();
    const existing = input.id
      ? getArtifact(input.id)
      : db.query<ArtifactRow, [string, string]>(
          "SELECT * FROM ch_artifacts WHERE channel_id = ? AND lower(title) = lower(?) LIMIT 1",
        ).get(ch.id, input.title.trim());

    const id = existing?.id ?? `art-${randomUUID().slice(0, 8)}`;
    const nextVersion = existing ? existing.version + 1 : 1;
    const safeFile = `${id}-v${nextVersion}.md`;
    const storagePath = join(artifactRoot, safeFile);
    writeFileSync(storagePath, input.content, "utf8");

    const announce = input.isAnnouncement ?? (existing ? (existing as ArtifactRow).is_announcement !== 0 : false);

    db.transaction(() => {
      if (announce) {
        db.query("UPDATE ch_artifacts SET is_announcement = 0 WHERE channel_id = ?").run(ch.id);
      }
      db.query(`
        INSERT INTO ch_artifacts (
          id, channel_id, task_id, title, version, content, storage_path, is_announcement, last_note, updated_by, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          title = excluded.title,
          version = excluded.version,
          content = excluded.content,
          storage_path = excluded.storage_path,
          is_announcement = excluded.is_announcement,
          last_note = excluded.last_note,
          updated_by = excluded.updated_by,
          updated_at = excluded.updated_at
      `).run(
        id,
        ch.id,
        input.taskId ?? null,
        input.title.trim(),
        nextVersion,
        input.content,
        storagePath,
        announce ? 1 : 0,
        input.note ?? null,
        input.updatedBy,
        now,
      );
      if (announce) {
        db.query("UPDATE ch_channels SET pinned_artifact_id = ?, updated_at = ? WHERE id = ?").run(id, now, ch.id);
      }
    })();

    return getArtifact(id)!;
  }

  // ==================== REMINDERS (Self-scoped for all agents!) ====================

  function createReminder(input: {
    readonly agentId: string;
    readonly channelId: string;
    readonly threadRootId?: string;
    readonly taskId?: string;
    readonly fireAt: string;
    readonly note: string;
  }): ChannelReminderRecord {
    const id = `rem-${randomUUID().slice(0, 8)}`;
    const now = new Date().toISOString();
    db.query(`
      INSERT INTO ch_reminders (id, agent_id, channel_id, thread_root_id, task_id, fire_at, note, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'scheduled', ?)
    `).run(id, input.agentId, input.channelId, input.threadRootId ?? null, input.taskId ?? null, input.fireAt, input.note.trim(), now);
    const row = db.query<ReminderRow, [string]>("SELECT * FROM ch_reminders WHERE id = ?").get(id)!;
    return toReminder(row);
  }

  function listReminders(opts?: { readonly agentId?: string; readonly threadRootId?: string; readonly status?: ChannelReminderStatus }): ChannelReminderRecord[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (opts?.agentId) { clauses.push("agent_id = ?"); params.push(opts.agentId); }
    if (opts?.threadRootId) { clauses.push("thread_root_id = ?"); params.push(opts.threadRootId); }
    if (opts?.status) { clauses.push("status = ?"); params.push(opts.status); }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    return db.query<ReminderRow, string[]>(`SELECT * FROM ch_reminders ${where} ORDER BY fire_at ASC`).all(...params).map(toReminder);
  }

  function cancelReminder(agentId: string, reminderId: string): boolean {
    const res = db.query("UPDATE ch_reminders SET status = 'cancelled' WHERE id = ? AND agent_id = ? AND status = 'scheduled'")
      .run(reminderId, agentId);
    return res.changes > 0;
  }

  function claimDueReminders(nowIso = new Date().toISOString()): ChannelReminderRecord[] {
    const due = db.query<ReminderRow, [string]>(
      "SELECT * FROM ch_reminders WHERE status = 'scheduled' AND fire_at <= ? ORDER BY fire_at ASC LIMIT 20",
    ).all(nowIso).map(toReminder);
    if (due.length === 0) return [];
    db.transaction(() => {
      for (const rem of due) {
        db.query("UPDATE ch_reminders SET status = 'fired' WHERE id = ?").run(rem.id);
        db.query(`
          INSERT INTO ch_agent_inbox (agent_id, reason, channel_id, thread_root_id, task_id, reminder_id, status, created_at)
          VALUES (?, 'reminder', ?, ?, ?, ?, 'pending', ?)
        `).run(rem.agentId, rem.channelId, rem.threadRootId ?? null, rem.taskId ?? null, rem.id, nowIso);
      }
    })();
    return due;
  }

  // ==================== ACTION CARDS (Agent-Draft + Human-Commit) ====================

  function getActionCard(id: string): ChannelActionCardRecord | undefined {
    const row = db.query<ActionCardRow, [string]>("SELECT * FROM ch_action_cards WHERE id = ?").get(id);
    return row ? toActionCard(row) : undefined;
  }

  function listActionCards(channelId?: string): ChannelActionCardRecord[] {
    if (channelId) {
      return db.query<ActionCardRow, [string]>(
        "SELECT * FROM ch_action_cards WHERE channel_id = ? ORDER BY created_at DESC",
      ).all(channelId).map(toActionCard);
    }
    return db.query<ActionCardRow, []>("SELECT * FROM ch_action_cards ORDER BY created_at DESC").all().map(toActionCard);
  }

  function prepareActionCard(input: {
    readonly kind: ChannelActionCardKind;
    readonly channelId: string;
    readonly threadRootId?: string;
    readonly preparedByAgentId: string;
    readonly title: string;
    readonly summary?: string;
    readonly payload: Record<string, unknown>;
    readonly messageText?: string;
  }): { readonly card: ChannelActionCardRecord; readonly message: ChannelMessageRecord } {
    const ch = getChannel(input.channelId);
    if (!ch) throw new Error(`CHANNEL_NOT_FOUND:${input.channelId}`);
    const cardId = `act-${randomUUID().slice(0, 8)}`;
    const now = new Date().toISOString();
    const content = (input.messageText ?? input.summary ?? input.title).trim() || input.title;

    let card!: ChannelActionCardRecord;
    let message!: ChannelMessageRecord;

    db.transaction(() => {
      const sent = postMessage({
        channelId: ch.id,
        ...(input.threadRootId ? { threadRootId: input.threadRootId } : {}),
        actionCardId: cardId,
        authorKind: "agent",
        authorId: input.preparedByAgentId,
        content,
        forceAnyway: true,
      });
      if (!sent.ok) throw new Error("ACTION_CARD_POST_FAILED");
      message = sent.message;
      db.query(`
        INSERT INTO ch_action_cards (
          id, kind, channel_id, thread_root_id, message_id, prepared_by_agent_id,
          status, title, summary, payload_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)
      `).run(
        cardId,
        input.kind,
        ch.id,
        message.threadRootId ?? null,
        message.id,
        input.preparedByAgentId,
        input.title.trim(),
        input.summary?.trim() ?? null,
        JSON.stringify(input.payload),
        now,
      );
      card = getActionCard(cardId)!;
    })();

    return { card, message };
  }

  function updateActionCardStatus(
    cardId: string,
    status: ChannelActionCardStatus,
    opts?: { readonly committedBy?: string; readonly result?: Record<string, unknown> },
  ): ChannelActionCardRecord | undefined {
    const existing = getActionCard(cardId);
    if (!existing) return undefined;
    const now = new Date().toISOString();
    db.query(`
      UPDATE ch_action_cards
      SET status = ?, result_json = COALESCE(?, result_json), committed_by = COALESCE(?, committed_by), committed_at = ?
      WHERE id = ?
    `).run(
      status,
      opts?.result ? JSON.stringify(opts.result) : null,
      opts?.committedBy ?? null,
      now,
      cardId,
    );
    return getActionCard(cardId);
  }

  // ==================== REACTIONS ====================

  function addReaction(messageId: string, emoji: string, actorKind: "user" | "agent", actorId: string): ChannelMessageRecord | undefined {
    const msg = getMessageById(messageId);
    if (!msg) return undefined;
    const cleanEmoji = emoji.trim().slice(0, 16);
    if (!cleanEmoji) return undefined;
    db.query(`
      INSERT INTO ch_message_reactions (message_id, emoji, actor_kind, actor_id, created_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(message_id, emoji, actor_kind, actor_id) DO NOTHING
    `).run(messageId, cleanEmoji, actorKind, actorId, new Date().toISOString());
    return msg;
  }

  function toggleReaction(
    messageId: string,
    emoji: string,
    actorKind: "user" | "agent",
    actorId: string,
  ): { readonly message: ChannelMessageRecord; readonly added: boolean } | undefined {
    const msg = getMessageById(messageId);
    if (!msg) return undefined;
    const cleanEmoji = emoji.trim().slice(0, 16);
    if (!cleanEmoji) return undefined;
    const existing = db.query<{ c: number }, [string, string, string, string]>(
      "SELECT COUNT(*) AS c FROM ch_message_reactions WHERE message_id = ? AND emoji = ? AND actor_kind = ? AND actor_id = ?",
    ).get(messageId, cleanEmoji, actorKind, actorId);
    if ((existing?.c ?? 0) > 0) {
      db.query(
        "DELETE FROM ch_message_reactions WHERE message_id = ? AND emoji = ? AND actor_kind = ? AND actor_id = ?",
      ).run(messageId, cleanEmoji, actorKind, actorId);
      return { message: msg, added: false };
    }
    db.query(`
      INSERT INTO ch_message_reactions (message_id, emoji, actor_kind, actor_id, created_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(messageId, cleanEmoji, actorKind, actorId, new Date().toISOString());
    return { message: msg, added: true };
  }

  function listReactionsForMessage(
    messageId: string,
    agentById: ReadonlyMap<string, ChannelAgentRecord>,
  ): ChannelMessageReactionView[] {
    const rows = db.query<{ emoji: string; actor_kind: string; actor_id: string }, [string]>(
      "SELECT emoji, actor_kind, actor_id FROM ch_message_reactions WHERE message_id = ? ORDER BY created_at ASC",
    ).all(messageId);
    if (rows.length === 0) return [];
    const map = new Map<string, { actors: string[]; reactedByUser: boolean }>();
    for (const r of rows) {
      let bucket = map.get(r.emoji);
      if (!bucket) {
        bucket = { actors: [], reactedByUser: false };
        map.set(r.emoji, bucket);
      }
      if (r.actor_kind === "user") {
        bucket.actors.push("你");
        bucket.reactedByUser = true;
      } else {
        const ag = agentById.get(r.actor_id);
        bucket.actors.push(ag?.displayName ?? r.actor_id);
      }
    }
    return [...map.entries()].map(([emoji, b]) => ({
      emoji,
      count: b.actors.length,
      actors: b.actors,
      reactedByUser: b.reactedByUser,
    }));
  }

  // ==================== VIEWS & SUMMARIES ====================

  function buildChannelSummaries(): { readonly channels: ChannelSummaryView[]; readonly dms: ChannelSummaryView[] } {
    const all = listChannels();
    const channels: ChannelSummaryView[] = [];
    const dms: ChannelSummaryView[] = [];
    for (const ch of all) {
      const userMember = db.query<{ last_read_seq: number }, [string]>(
        "SELECT last_read_seq FROM ch_channel_members WHERE channel_id = ? AND actor_kind = 'user' AND actor_id = 'user'",
      ).get(ch.id);
      const lastRead = userMember?.last_read_seq ?? 0;
      const latestSeq = latestTargetSeq(ch.id);
      const unreadRow = db.query<{ c: number }, [string, number]>(
        "SELECT COUNT(*) AS c FROM ch_messages WHERE channel_id = ? AND thread_root_id IS NULL AND seq > ? AND author_kind != 'user'",
      ).get(ch.id, lastRead);
      const summary: ChannelSummaryView = {
        id: ch.id,
        kind: ch.kind,
        slug: ch.slug,
        title: ch.title,
        ...(ch.topic ? { topic: ch.topic } : {}),
        ...(ch.dmAgentId ? { dmAgentId: ch.dmAgentId } : {}),
        ...(ch.defaultProjectId ? { defaultProjectId: ch.defaultProjectId } : {}),
        unreadCount: unreadRow?.c ?? 0,
        mentionCount: 0,
        latestSeq,
        updatedAt: ch.updatedAt,
      };
      if (ch.kind === "dm") dms.push(summary);
      else channels.push(summary);
    }
    return { channels, dms };
  }

  function enrichMessages(messages: readonly ChannelMessageRecord[]): ChannelMessageView[] {
    const agentById = new Map(listAgents().map(a => [a.id, a]));
    return messages.map(m => {
      const ag = m.authorKind === "agent" ? agentById.get(m.authorId) : undefined;
      const replyStats = m.threadRootId
        ? { c: 0, last: null as string | null }
        : (db.query<{ c: number; last: string | null }, [string]>(
            "SELECT COUNT(*) AS c, MAX(created_at) AS last FROM ch_messages WHERE thread_root_id = ?",
          ).get(m.id) ?? { c: 0, last: null });
      const replyPreviews = !m.threadRootId && replyStats.c > 0
        ? db.query<MessageRow, [string]>(
            "SELECT * FROM ch_messages WHERE thread_root_id = ? AND author_kind != 'system' ORDER BY seq DESC LIMIT 3",
          ).all(m.id).reverse().map(row => {
            const replyAgent = row.author_kind === "agent" ? agentById.get(row.author_id) : undefined;
            return {
              id: row.id,
              authorKind: row.author_kind as ChannelActorKind,
              authorId: row.author_id,
              authorName: row.author_kind === "user" ? "你" : (replyAgent?.displayName ?? row.author_id),
              ...(replyAgent ? { authorHandle: `@${replyAgent.handle}` } : {}),
              content: row.content.replace(/\s+/g, " ").trim().slice(0, 120),
              createdAt: row.created_at,
            };
          })
        : undefined;
      const task = m.taskId ? getTask(m.taskId) : undefined;
      const artifact = m.artifactId ? getArtifact(m.artifactId) : undefined;
      const actionCard = m.actionCardId ? getActionCard(m.actionCardId) : undefined;
      const reactions = listReactionsForMessage(m.id, agentById);
      const authorLabel = ag
        ? (ag.isOnboarding ? "引导搭档" : ag.description.split(/[。！？\n—]/)[0]?.trim().slice(0, 22))
        : undefined;
      return {
        ...m,
        authorName: m.authorKind === "user" ? "你" : m.authorKind === "system" ? "系统" : (ag?.displayName ?? m.authorId),
        ...(ag ? { authorHandle: `@${ag.handle}`, authorRuntime: ag.runtime } : {}),
        ...(ag?.model ? { authorModel: ag.model } : {}),
        ...(authorLabel ? { authorLabel } : {}),
        replyCount: replyStats.c,
        ...(replyStats.last ? { latestReplyAt: replyStats.last } : {}),
        ...(replyPreviews && replyPreviews.length > 0 ? { replyPreviews } : {}),
        ...(reactions.length > 0 ? { reactions } : {}),
        ...(task ? { task } : {}),
        ...(artifact ? { artifact } : {}),
        ...(actionCard ? { actionCard } : {}),
      };
    });
  }

  function listActivity(limit = 30): ChannelActivityItem[] {
    const rows = db.query<MessageRow, [number]>(
      "SELECT * FROM ch_messages WHERE author_kind != 'user' ORDER BY seq DESC LIMIT ?",
    ).all(limit).map(toMessage);
    const agentById = new Map(listAgents().map(a => [a.id, a]));
    const chById = new Map(listChannels({ includeArchived: true }).map(c => [c.id, c]));
    return rows.map(m => {
      const ch = chById.get(m.channelId);
      const ag = m.authorKind === "agent" ? agentById.get(m.authorId) : undefined;
      return {
        id: `act-${m.seq}`,
        kind: m.actionCardId ? "action_card" : m.threadRootId ? "thread_reply" : m.taskId ? "task" : "mention",
        channelId: m.channelId,
        channelTitle: ch ? (ch.kind === "dm" ? `@${ch.title}` : ch.kind === "private" ? `🔒 ${ch.title}` : `#${ch.slug}`) : m.channelId,
        ...(m.threadRootId ? { threadRootId: m.threadRootId } : {}),
        ...(m.taskId ? { taskId: m.taskId } : {}),
        actorName: ag?.displayName ?? m.authorId,
        summary: m.content.slice(0, 140),
        createdAt: m.createdAt,
      };
    });
  }

  function ensureSeeded(): void {
    const now = new Date().toISOString();
    // 1) Undeletable #all channel (Raft invariant)
    if (!getChannel("all")) {
      db.query(`
        INSERT INTO ch_channels (id, kind, slug, title, topic, archived, created_at, updated_at)
        VALUES ('all', 'public', 'all', 'all', '全员默认广播频道（所有人与所有 Agent 均在其中）', 0, ?, ?)
      `).run(now, now);
      addMemberInternal("all", "user", "user", "admin");
    }

    // 2) Seed ONLY Cindy (Raft-style onboarding partner) when workspace has no agents yet
    if (listAgents().length === 0) {
      createOrUpdateAgent({
        id: CINDY_AGENT_ID,
        handle: CINDY_AGENT_ID,
        displayName: "Cindy",
        description: CINDY_DESCRIPTION,
        runtime: "alphacode",
        isOnboarding: true,
        presence: "online",
      });
    }

    // 3) Private #onboarding room with Cindy (like Raft's #onboarding-owner)
    if (!getChannel(ONBOARDING_CHANNEL_ID) && getAgent(CINDY_AGENT_ID)) {
      createChannel({
        id: ONBOARDING_CHANNEL_ID,
        kind: "private",
        title: "onboarding",
        topic: "与 Cindy 对话，按你的真实工作流搭建 Agent 团队与频道",
        memberAgentIds: [CINDY_AGENT_ID],
      });
    }

    // 4) Cindy's natural 3-message opener + 1 real pre-seeded Thread example (Raft style)
    const onboarding = getChannel(ONBOARDING_CHANNEL_ID);
    if (onboarding && getAgent(CINDY_AGENT_ID) && latestTargetSeq(onboarding.id) === 0) {
      postMessage({
        channelId: onboarding.id,
        authorKind: "agent",
        authorId: CINDY_AGENT_ID,
        content: CINDY_WELCOME_MESSAGES.intro,
        forceAnyway: true,
      });
      const hostRes = postMessage({
        channelId: onboarding.id,
        authorKind: "agent",
        authorId: CINDY_AGENT_ID,
        content: CINDY_WELCOME_MESSAGES.threadHost,
        forceAnyway: true,
      });
      if (hostRes.ok) {
        postMessage({
          channelId: onboarding.id,
          threadRootId: hostRes.message.id,
          authorKind: "agent",
          authorId: CINDY_AGENT_ID,
          content: CINDY_WELCOME_MESSAGES.threadExampleReply,
          forceAnyway: true,
        });
      }
      postMessage({
        channelId: onboarding.id,
        authorKind: "agent",
        authorId: CINDY_AGENT_ID,
        content: CINDY_WELCOME_MESSAGES.outro,
        forceAnyway: true,
      });
    }
  }

  ensureSeeded();

  return {
    db,
    artifactRoot,
    agentWorkspaceRoot,
    listAgents,
    getAgent,
    createOrUpdateAgent,
    deleteAgent,
    updateAgentPresence,
    getChannel,
    listChannels,
    createChannel,
    deleteChannel,
    addChannelMembers,
    listChannelMembers,
    listChannelAgents,
    markUserChannelRead,
    setThreadFollow,
    isFollowingThread,
    listThreadFollowerAgents,
    getMessageById,
    listMessages,
    listRecentTopLevelMessages,
    latestTargetSeq,
    getAgentReadSeq,
    setAgentReadSeq,
    postMessage,
    getDraft,
    sendDraft,
    checkInbox,
    ackInbox,
    pendingInboxCount,
    listTasks,
    getTask,
    createTask,
    claimTask,
    updateTask,
    moveTask,
    deleteTask,
    listArtifacts,
    getArtifact,
    pushArtifact,
    createReminder,
    listReminders,
    cancelReminder,
    claimDueReminders,
    getActionCard,
    listActionCards,
    prepareActionCard,
    updateActionCardStatus,
    addReaction,
    toggleReaction,
    buildChannelSummaries,
    enrichMessages,
    listActivity,
    close() {
      db.close(true);
    },
  };
}

export type ChannelsStore = ReturnType<typeof createChannelsStore>;
