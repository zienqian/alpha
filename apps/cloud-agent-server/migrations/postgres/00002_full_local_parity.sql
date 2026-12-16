-- +goose Up
-- Full local-agent feature parity schema for PostgreSQL.
-- Every tenant-owned table enforces owner_id isolation.

-- 1. Extend sessions with full local session runtime state.
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS permission_mode   VARCHAR(16) NOT NULL DEFAULT 'ask';
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS interaction_mode  VARCHAR(16) NOT NULL DEFAULT 'default';
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS reasoning_effort  VARCHAR(16) NOT NULL DEFAULT 'off';
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS provider_id       VARCHAR(128) NOT NULL DEFAULT '';
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS model_id          VARCHAR(128) NOT NULL DEFAULT '';
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS title_status      VARCHAR(16) NOT NULL DEFAULT 'ready';
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS plan_json         TEXT NOT NULL DEFAULT '';
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS worktree_json     TEXT NOT NULL DEFAULT '';
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS context_usage_json TEXT NOT NULL DEFAULT '';
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS session_usage_json TEXT NOT NULL DEFAULT '';
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS parent_session_id VARCHAR(36);

-- 2. Queued & steering messages while a session has an active run.
CREATE TABLE IF NOT EXISTS session_queue_items (
    id                  VARCHAR(36) PRIMARY KEY,
    session_id          VARCHAR(36) NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    owner_id            VARCHAR(36) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    request_id          VARCHAR(128) NOT NULL,
    input_text          TEXT NOT NULL DEFAULT '',
    attachment_ids_json TEXT NOT NULL DEFAULT '[]',
    steering            BOOLEAN NOT NULL DEFAULT FALSE,
    position            INTEGER NOT NULL DEFAULT 0,
    status              VARCHAR(24) NOT NULL DEFAULT 'queued',
    created_at          TIMESTAMPTZ NOT NULL,
    updated_at          TIMESTAMPTZ NOT NULL,
    UNIQUE(session_id, request_id)
);
CREATE INDEX IF NOT EXISTS idx_session_queue_session_pos ON session_queue_items(session_id, status, position);

-- 3. Session file/image uploads (attachments stored in PostgreSQL).
CREATE TABLE IF NOT EXISTS session_uploads (
    id         VARCHAR(36) PRIMARY KEY,
    session_id VARCHAR(36) NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    owner_id   VARCHAR(36) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name       VARCHAR(255) NOT NULL,
    media_type VARCHAR(128) NOT NULL DEFAULT 'application/octet-stream',
    size       BIGINT NOT NULL DEFAULT 0,
    sha256     VARCHAR(64) NOT NULL DEFAULT '',
    data       BYTEA NOT NULL,
    created_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_session_uploads_session ON session_uploads(session_id);

-- 4. Turn-level file checkpoints for safe code/conversation rewind.
CREATE TABLE IF NOT EXISTS file_checkpoints (
    id             VARCHAR(36) PRIMARY KEY,
    session_id     VARCHAR(36) NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    owner_id       VARCHAR(36) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    turn_index     INTEGER NOT NULL,
    path           TEXT NOT NULL,
    before_existed BOOLEAN NOT NULL DEFAULT FALSE,
    before_content BYTEA,
    before_sha256  VARCHAR(64) NOT NULL DEFAULT '',
    after_sha256   VARCHAR(64) NOT NULL DEFAULT '',
    edit_count     INTEGER NOT NULL DEFAULT 1,
    bytes          BIGINT NOT NULL DEFAULT 0,
    created_at     TIMESTAMPTZ NOT NULL,
    updated_at     TIMESTAMPTZ NOT NULL,
    UNIQUE(session_id, turn_index, path)
);
CREATE INDEX IF NOT EXISTS idx_file_checkpoints_session_turn ON file_checkpoints(session_id, turn_index);

-- 5. Context compaction checkpoints (@alpha/adk-context).
CREATE TABLE IF NOT EXISTS context_checkpoints (
    id           VARCHAR(36) PRIMARY KEY,
    session_id   VARCHAR(36) NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    owner_id     VARCHAR(36) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    payload_json TEXT NOT NULL DEFAULT '{}',
    created_at   TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_context_checkpoints_session ON context_checkpoints(session_id, created_at DESC);

-- 6. Immutable content-addressed session artifacts.
CREATE TABLE IF NOT EXISTS session_artifacts (
    id            VARCHAR(128) PRIMARY KEY,
    session_id    VARCHAR(36) NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    owner_id      VARCHAR(36) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    reply_id      VARCHAR(128) NOT NULL DEFAULT '',
    path          TEXT NOT NULL DEFAULT '',
    sha256        VARCHAR(64) NOT NULL DEFAULT '',
    bytes         BIGINT NOT NULL DEFAULT 0,
    metadata_json TEXT NOT NULL DEFAULT '{}',
    content       BYTEA NOT NULL,
    created_at    TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_session_artifacts_session ON session_artifacts(session_id);
CREATE INDEX IF NOT EXISTS idx_session_artifacts_reply ON session_artifacts(session_id, reply_id);

-- 7. Execution trace runs (@alpha/adk-trace).
CREATE TABLE IF NOT EXISTS trace_runs (
    trace_id     VARCHAR(64) PRIMARY KEY,
    owner_id     VARCHAR(36) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    session_id   VARCHAR(36) NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    run_id       VARCHAR(36) NOT NULL DEFAULT '',
    reply_id     VARCHAR(128) NOT NULL DEFAULT '',
    status       VARCHAR(32) NOT NULL DEFAULT 'running',
    revision     INTEGER NOT NULL DEFAULT 1,
    started_at   TIMESTAMPTZ NOT NULL,
    summary_json TEXT NOT NULL DEFAULT '{}',
    body_json    TEXT NOT NULL DEFAULT '{}',
    spans_json   TEXT NOT NULL DEFAULT '[]',
    bytes        BIGINT NOT NULL DEFAULT 0,
    updated_at   TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_trace_runs_session_started ON trace_runs(session_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_trace_runs_reply ON trace_runs(session_id, reply_id);

-- 8. Per-user global settings (replaces ~/.alphacode/config.yaml + AGENTS.md + voice-settings.json).
CREATE TABLE IF NOT EXISTS user_settings (
    owner_id             VARCHAR(36) PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    language             VARCHAR(16) NOT NULL DEFAULT 'zh-CN',
    default_model_id     VARCHAR(128) NOT NULL DEFAULT '',
    default_provider_id  VARCHAR(128) NOT NULL DEFAULT '',
    onboarding_dismissed BOOLEAN NOT NULL DEFAULT FALSE,
    global_instructions  TEXT NOT NULL DEFAULT '',
    memory_settings_json TEXT NOT NULL DEFAULT '{"enabled":true,"autoExtract":true,"autoDream":true}',
    skills_settings_json TEXT NOT NULL DEFAULT '{"sharedDirectories":true,"claudeDirectories":true,"disabledNames":[],"trustedProjects":[]}',
    voice_settings_json  TEXT NOT NULL DEFAULT '{"ttsModelId":"cloud-tts","asrModelId":"cloud-asr","speakerId":"alloy","speed":1.0,"autoSpeakNotices":false}',
    updated_at           TIMESTAMPTZ NOT NULL
);

-- 9. Per-user custom LLM providers (replaces ~/.alphacode/config.yaml providers + auth.json).
CREATE TABLE IF NOT EXISTS user_providers (
    id                VARCHAR(128) NOT NULL,
    owner_id          VARCHAR(36) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name              VARCHAR(128) NOT NULL,
    adapter           VARCHAR(32) NOT NULL DEFAULT 'openai-completions',
    base_url          TEXT NOT NULL,
    auth_kind         VARCHAR(16) NOT NULL DEFAULT 'stored',
    api_key_env       VARCHAR(128) NOT NULL DEFAULT '',
    stored_api_key    TEXT NOT NULL DEFAULT '',
    models_json       TEXT NOT NULL DEFAULT '[]',
    created_at        TIMESTAMPTZ NOT NULL,
    updated_at        TIMESTAMPTZ NOT NULL,
    PRIMARY KEY(owner_id, id)
);

-- 10. Governance: permission rules, lifecycle hooks, MCP servers.
CREATE TABLE IF NOT EXISTS permission_rules (
    id           VARCHAR(36) PRIMARY KEY,
    owner_id     VARCHAR(36) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    workspace_id VARCHAR(36) REFERENCES workspaces(id) ON DELETE CASCADE,
    bucket       VARCHAR(16) NOT NULL,
    rule         TEXT NOT NULL,
    created_at   TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_permission_rules_owner ON permission_rules(owner_id, workspace_id, bucket);

CREATE TABLE IF NOT EXISTS lifecycle_hooks (
    id           VARCHAR(36) PRIMARY KEY,
    owner_id     VARCHAR(36) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    workspace_id VARCHAR(36) REFERENCES workspaces(id) ON DELETE CASCADE,
    event        VARCHAR(32) NOT NULL,
    matcher      TEXT NOT NULL DEFAULT '*',
    command      TEXT NOT NULL,
    timeout_ms   INTEGER NOT NULL DEFAULT 10000,
    fail_closed  BOOLEAN NOT NULL DEFAULT FALSE,
    enabled      BOOLEAN NOT NULL DEFAULT TRUE,
    created_at   TIMESTAMPTZ NOT NULL,
    updated_at   TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_lifecycle_hooks_owner ON lifecycle_hooks(owner_id, workspace_id);

CREATE TABLE IF NOT EXISTS mcp_servers (
    id           VARCHAR(36) PRIMARY KEY,
    owner_id     VARCHAR(36) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    workspace_id VARCHAR(36) REFERENCES workspaces(id) ON DELETE CASCADE,
    name         VARCHAR(128) NOT NULL,
    transport    VARCHAR(16) NOT NULL DEFAULT 'http',
    url          TEXT NOT NULL DEFAULT '',
    command      TEXT NOT NULL DEFAULT '',
    args_json    TEXT NOT NULL DEFAULT '[]',
    headers_json TEXT NOT NULL DEFAULT '{}',
    env_json     TEXT NOT NULL DEFAULT '{}',
    enabled      BOOLEAN NOT NULL DEFAULT TRUE,
    created_at   TIMESTAMPTZ NOT NULL,
    updated_at   TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_mcp_servers_owner ON mcp_servers(owner_id, workspace_id);

-- 11. Skills store (user-installed and custom cloud skills).
CREATE TABLE IF NOT EXISTS user_skills (
    id                       VARCHAR(36) PRIMARY KEY,
    owner_id                 VARCHAR(36) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    workspace_id             VARCHAR(36) REFERENCES workspaces(id) ON DELETE CASCADE,
    name                     VARCHAR(128) NOT NULL,
    description              TEXT NOT NULL DEFAULT '',
    argument_hint            VARCHAR(255) NOT NULL DEFAULT '',
    user_invocable           BOOLEAN NOT NULL DEFAULT TRUE,
    disable_model_invocation BOOLEAN NOT NULL DEFAULT FALSE,
    content                  TEXT NOT NULL DEFAULT '',
    files_json               TEXT NOT NULL DEFAULT '{}',
    source                   VARCHAR(64) NOT NULL DEFAULT 'user-cloud',
    enabled                  BOOLEAN NOT NULL DEFAULT TRUE,
    created_at               TIMESTAMPTZ NOT NULL,
    updated_at               TIMESTAMPTZ NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_user_skills_unique ON user_skills(owner_id, COALESCE(workspace_id, ''), name);

-- 12. Long-term memory & Auto-Dream rollouts.
CREATE TABLE IF NOT EXISTS memory_entries (
    id             VARCHAR(36) PRIMARY KEY,
    owner_id       VARCHAR(36) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    scope_type     VARCHAR(16) NOT NULL DEFAULT 'user',
    scope_id       VARCHAR(128) NOT NULL DEFAULT 'default',
    slug           VARCHAR(128) NOT NULL,
    kind           VARCHAR(32) NOT NULL DEFAULT 'topic',
    mem_type       VARCHAR(32) NOT NULL DEFAULT 'reference',
    name           VARCHAR(255) NOT NULL DEFAULT '',
    description    TEXT NOT NULL DEFAULT '',
    body           TEXT NOT NULL DEFAULT '',
    locked_by_user BOOLEAN NOT NULL DEFAULT FALSE,
    status         VARCHAR(16) NOT NULL DEFAULT 'active',
    proposed_by    VARCHAR(64) NOT NULL DEFAULT '',
    content_sha256 VARCHAR(64) NOT NULL DEFAULT '',
    created_at     TIMESTAMPTZ NOT NULL,
    updated_at     TIMESTAMPTZ NOT NULL,
    UNIQUE(owner_id, scope_type, scope_id, slug)
);
CREATE INDEX IF NOT EXISTS idx_memory_entries_owner_scope ON memory_entries(owner_id, scope_type, scope_id, status);

CREATE TABLE IF NOT EXISTS memory_rollouts (
    id                   VARCHAR(36) PRIMARY KEY,
    owner_id             VARCHAR(36) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    scope_key            VARCHAR(160) NOT NULL,
    session_id           VARCHAR(36) NOT NULL DEFAULT '',
    raw_takeaways        TEXT NOT NULL DEFAULT '',
    consumed_by_dream_at TIMESTAMPTZ,
    created_at           TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memory_rollouts_owner_scope ON memory_rollouts(owner_id, scope_key, consumed_by_dream_at);

-- 13. Personal Agent / Alfi (timeline, tasks, connectors, schedules).
CREATE TABLE IF NOT EXISTS personal_messages (
    id            VARCHAR(36) PRIMARY KEY,
    owner_id      VARCHAR(36) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role          VARCHAR(16) NOT NULL,
    content       TEXT NOT NULL DEFAULT '',
    kind          VARCHAR(32) NOT NULL DEFAULT 'text',
    metadata_json TEXT NOT NULL DEFAULT '{}',
    created_at    TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_personal_messages_owner ON personal_messages(owner_id, created_at ASC);

CREATE TABLE IF NOT EXISTS personal_tasks (
    id                   VARCHAR(36) PRIMARY KEY,
    owner_id             VARCHAR(36) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    short_id             VARCHAR(16) NOT NULL,
    title                VARCHAR(255) NOT NULL,
    goal                 TEXT NOT NULL DEFAULT '',
    kind                 VARCHAR(32) NOT NULL DEFAULT 'research',
    workspace_id         VARCHAR(36) REFERENCES workspaces(id) ON DELETE SET NULL,
    session_id           VARCHAR(36) REFERENCES sessions(id) ON DELETE SET NULL,
    run_id               VARCHAR(36),
    status               VARCHAR(32) NOT NULL DEFAULT 'queued',
    pending_confirm_json TEXT NOT NULL DEFAULT '',
    result_summary       TEXT NOT NULL DEFAULT '',
    output_ref           TEXT NOT NULL DEFAULT '',
    last_activity_at     TIMESTAMPTZ NOT NULL,
    created_at           TIMESTAMPTZ NOT NULL,
    updated_at           TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_personal_tasks_owner ON personal_tasks(owner_id, created_at DESC);

CREATE TABLE IF NOT EXISTS personal_connectors (
    id              VARCHAR(36) PRIMARY KEY,
    owner_id        VARCHAR(36) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    type            VARCHAR(32) NOT NULL,
    name            VARCHAR(128) NOT NULL,
    enabled         BOOLEAN NOT NULL DEFAULT TRUE,
    config_json     TEXT NOT NULL DEFAULT '{}',
    secret_value    TEXT NOT NULL DEFAULT '',
    status          VARCHAR(32) NOT NULL DEFAULT 'configured',
    status_message  TEXT NOT NULL DEFAULT '',
    last_checked_at TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL,
    updated_at      TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_personal_connectors_owner ON personal_connectors(owner_id);

CREATE TABLE IF NOT EXISTS personal_schedules (
    id                   VARCHAR(36) PRIMARY KEY,
    owner_id             VARCHAR(36) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name                 VARCHAR(128) NOT NULL,
    prompt               TEXT NOT NULL,
    workspace_id         VARCHAR(36) REFERENCES workspaces(id) ON DELETE SET NULL,
    expression           VARCHAR(128) NOT NULL,
    auto_archive_noop    BOOLEAN NOT NULL DEFAULT FALSE,
    enabled              BOOLEAN NOT NULL DEFAULT TRUE,
    source_session_id    VARCHAR(36) NOT NULL DEFAULT '',
    source_session_title VARCHAR(255) NOT NULL DEFAULT '',
    last_run_at          TIMESTAMPTZ,
    last_run_status      VARCHAR(32) NOT NULL DEFAULT '',
    next_run_at          TIMESTAMPTZ,
    created_at           TIMESTAMPTZ NOT NULL,
    updated_at           TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_personal_schedules_due ON personal_schedules(enabled, next_run_at);
CREATE INDEX IF NOT EXISTS idx_personal_schedules_owner ON personal_schedules(owner_id);

CREATE TABLE IF NOT EXISTS personal_schedule_runs (
    id          VARCHAR(36) PRIMARY KEY,
    schedule_id VARCHAR(36) NOT NULL REFERENCES personal_schedules(id) ON DELETE CASCADE,
    owner_id    VARCHAR(36) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    task_id     VARCHAR(36) NOT NULL DEFAULT '',
    status      VARCHAR(32) NOT NULL DEFAULT 'running',
    summary     TEXT NOT NULL DEFAULT '',
    noop        BOOLEAN NOT NULL DEFAULT FALSE,
    started_at  TIMESTAMPTZ NOT NULL,
    finished_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_personal_schedule_runs_sched ON personal_schedule_runs(schedule_id, started_at DESC);

-- 14. Agent Teams (employees, channels/DMs, messages, culture, autonomy).
CREATE TABLE IF NOT EXISTS team_employees (
    id                  VARCHAR(64) PRIMARY KEY,
    owner_id            VARCHAR(36) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    slug                VARCHAR(64) NOT NULL,
    name                VARCHAR(128) NOT NULL,
    initial             VARCHAR(8) NOT NULL DEFAULT 'A',
    role                VARCHAR(128) NOT NULL DEFAULT '',
    avatar_tone         VARCHAR(32) NOT NULL DEFAULT 'indigo',
    bio                 TEXT NOT NULL DEFAULT '',
    is_hr               BOOLEAN NOT NULL DEFAULT FALSE,
    is_core             BOOLEAN NOT NULL DEFAULT FALSE,
    status              VARCHAR(24) NOT NULL DEFAULT 'active',
    model_tier          VARCHAR(32) NOT NULL DEFAULT 'coding',
    tool_policy         VARCHAR(32) NOT NULL DEFAULT 'coding_worktree',
    mounted_skills_json TEXT NOT NULL DEFAULT '[]',
    dm_room_id          VARCHAR(36) NOT NULL DEFAULT '',
    worklog_json        TEXT NOT NULL DEFAULT '[]',
    last_active_at      TIMESTAMPTZ,
    created_at          TIMESTAMPTZ NOT NULL,
    UNIQUE(owner_id, slug)
);
CREATE INDEX IF NOT EXISTS idx_team_employees_owner ON team_employees(owner_id);

CREATE TABLE IF NOT EXISTS team_rooms (
    id               VARCHAR(36) PRIMARY KEY,
    owner_id         VARCHAR(36) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind             VARCHAR(24) NOT NULL DEFAULT 'channel',
    parent_room_id   VARCHAR(36),
    title            VARCHAR(255) NOT NULL,
    goal             TEXT NOT NULL DEFAULT '',
    mode             VARCHAR(24) NOT NULL DEFAULT 'standard',
    origin           VARCHAR(32) NOT NULL DEFAULT 'user',
    proposer_id      VARCHAR(64) NOT NULL DEFAULT '',
    workspace_id     VARCHAR(36) REFERENCES workspaces(id) ON DELETE SET NULL,
    project_name     VARCHAR(128) NOT NULL DEFAULT '',
    worktree_json    TEXT NOT NULL DEFAULT '',
    gh_repo          VARCHAR(255) NOT NULL DEFAULT '',
    gh_issue_number  INTEGER NOT NULL DEFAULT 0,
    gh_issue_url     TEXT NOT NULL DEFAULT '',
    gh_pr_number     INTEGER NOT NULL DEFAULT 0,
    gh_pr_url        TEXT NOT NULL DEFAULT '',
    gh_pr_state      VARCHAR(32) NOT NULL DEFAULT '',
    status           VARCHAR(32) NOT NULL DEFAULT 'active',
    member_ids_json  TEXT NOT NULL DEFAULT '[]',
    artifacts_json   TEXT NOT NULL DEFAULT '[]',
    write_lock_owner VARCHAR(64) NOT NULL DEFAULT '',
    turns_used       INTEGER NOT NULL DEFAULT 0,
    max_turns        INTEGER NOT NULL DEFAULT 24,
    created_at       TIMESTAMPTZ NOT NULL,
    updated_at       TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_team_rooms_owner ON team_rooms(owner_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS team_messages (
    id                  VARCHAR(36) PRIMARY KEY,
    room_id             VARCHAR(36) NOT NULL REFERENCES team_rooms(id) ON DELETE CASCADE,
    owner_id            VARCHAR(36) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    author_kind         VARCHAR(24) NOT NULL DEFAULT 'user',
    author_id           VARCHAR(64) NOT NULL DEFAULT '',
    content             TEXT NOT NULL DEFAULT '',
    kind                VARCHAR(32) NOT NULL DEFAULT 'message',
    reply_to_message_id VARCHAR(36) NOT NULL DEFAULT '',
    side_chat_room_id   VARCHAR(36) NOT NULL DEFAULT '',
    deliver_meta_json   TEXT NOT NULL DEFAULT '',
    trace_summary       TEXT NOT NULL DEFAULT '',
    created_at          TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_team_messages_room ON team_messages(room_id, created_at ASC);

CREATE TABLE IF NOT EXISTS team_culture_rules (
    id             VARCHAR(36) PRIMARY KEY,
    owner_id       VARCHAR(36) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    rule           TEXT NOT NULL,
    source_room_id VARCHAR(36) NOT NULL DEFAULT '',
    created_at     TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_team_culture_owner ON team_culture_rules(owner_id, created_at DESC);

CREATE TABLE IF NOT EXISTS team_autonomy_configs (
    owner_id            VARCHAR(36) PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    enabled             BOOLEAN NOT NULL DEFAULT FALSE,
    daily_max_proposals INTEGER NOT NULL DEFAULT 3,
    quiet_hours_only    BOOLEAN NOT NULL DEFAULT FALSE,
    workspace_ids_json  TEXT NOT NULL DEFAULT '[]',
    proposals_today     INTEGER NOT NULL DEFAULT 0,
    proposals_date_utc  VARCHAR(16) NOT NULL DEFAULT '',
    last_patrol_at      TIMESTAMPTZ,
    updated_at          TIMESTAMPTZ NOT NULL
);

-- +goose Down
DROP TABLE IF EXISTS team_autonomy_configs;
DROP TABLE IF EXISTS team_culture_rules;
DROP TABLE IF EXISTS team_messages;
DROP TABLE IF EXISTS team_rooms;
DROP TABLE IF EXISTS team_employees;
DROP TABLE IF EXISTS personal_schedule_runs;
DROP TABLE IF EXISTS personal_schedules;
DROP TABLE IF EXISTS personal_connectors;
DROP TABLE IF EXISTS personal_tasks;
DROP TABLE IF EXISTS personal_messages;
DROP TABLE IF EXISTS memory_rollouts;
DROP TABLE IF EXISTS memory_entries;
DROP TABLE IF EXISTS user_skills;
DROP TABLE IF EXISTS mcp_servers;
DROP TABLE IF EXISTS lifecycle_hooks;
DROP TABLE IF EXISTS permission_rules;
DROP TABLE IF EXISTS user_providers;
DROP TABLE IF EXISTS user_settings;
DROP TABLE IF EXISTS trace_runs;
DROP TABLE IF EXISTS session_artifacts;
DROP TABLE IF EXISTS context_checkpoints;
DROP TABLE IF EXISTS file_checkpoints;
DROP TABLE IF EXISTS session_uploads;
DROP TABLE IF EXISTS session_queue_items;
ALTER TABLE sessions DROP COLUMN IF EXISTS parent_session_id;
ALTER TABLE sessions DROP COLUMN IF EXISTS session_usage_json;
ALTER TABLE sessions DROP COLUMN IF EXISTS context_usage_json;
ALTER TABLE sessions DROP COLUMN IF EXISTS worktree_json;
ALTER TABLE sessions DROP COLUMN IF EXISTS plan_json;
ALTER TABLE sessions DROP COLUMN IF EXISTS title_status;
ALTER TABLE sessions DROP COLUMN IF EXISTS model_id;
ALTER TABLE sessions DROP COLUMN IF EXISTS provider_id;
ALTER TABLE sessions DROP COLUMN IF EXISTS reasoning_effort;
ALTER TABLE sessions DROP COLUMN IF EXISTS interaction_mode;
ALTER TABLE sessions DROP COLUMN IF EXISTS permission_mode;
