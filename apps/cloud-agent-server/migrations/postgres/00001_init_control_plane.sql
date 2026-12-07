-- +goose Up
-- Initial control plane schema for PostgreSQL (production).

CREATE TABLE IF NOT EXISTS users (
    id            VARCHAR(36) PRIMARY KEY,
    email         VARCHAR(255) NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    display_name  VARCHAR(128) NOT NULL DEFAULT '',
    created_at    TIMESTAMPTZ NOT NULL,
    updated_at    TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS api_keys (
    id           VARCHAR(36) PRIMARY KEY,
    user_id      VARCHAR(36) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name         VARCHAR(128) NOT NULL,
    prefix       VARCHAR(16) NOT NULL,
    key_hash     VARCHAR(64) NOT NULL UNIQUE,
    last_used_at TIMESTAMPTZ,
    expires_at   TIMESTAMPTZ,
    revoked_at   TIMESTAMPTZ,
    created_at   TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_api_keys_user_id ON api_keys(user_id);

CREATE TABLE IF NOT EXISTS nodes (
    id                VARCHAR(36) PRIMARY KEY,
    owner_id          VARCHAR(36) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name              VARCHAR(128) NOT NULL,
    kind              VARCHAR(32) NOT NULL DEFAULT 'local',
    os                VARCHAR(32) NOT NULL DEFAULT '',
    arch              VARCHAR(32) NOT NULL DEFAULT '',
    version           VARCHAR(64) NOT NULL DEFAULT '',
    token_hash        VARCHAR(64) NOT NULL UNIQUE,
    status            VARCHAR(32) NOT NULL DEFAULT 'offline',
    capabilities_json TEXT NOT NULL DEFAULT '{}',
    last_seen_at      TIMESTAMPTZ,
    created_at        TIMESTAMPTZ NOT NULL,
    updated_at        TIMESTAMPTZ NOT NULL,
    deleted_at        TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_nodes_owner_id ON nodes(owner_id);
CREATE INDEX IF NOT EXISTS idx_nodes_status ON nodes(status);
CREATE INDEX IF NOT EXISTS idx_nodes_deleted_at ON nodes(deleted_at);

CREATE TABLE IF NOT EXISTS node_pairings (
    id               VARCHAR(36) PRIMARY KEY,
    device_code_hash VARCHAR(64) NOT NULL UNIQUE,
    user_code        VARCHAR(16) NOT NULL UNIQUE,
    hostname         VARCHAR(255) NOT NULL DEFAULT '',
    os               VARCHAR(32) NOT NULL DEFAULT '',
    arch             VARCHAR(32) NOT NULL DEFAULT '',
    workspaces_json  TEXT NOT NULL DEFAULT '[]',
    status           VARCHAR(32) NOT NULL DEFAULT 'pending',
    approved_user_id VARCHAR(36),
    node_id          VARCHAR(36),
    issued_token     TEXT NOT NULL DEFAULT '',
    expires_at       TIMESTAMPTZ NOT NULL,
    created_at       TIMESTAMPTZ NOT NULL,
    updated_at       TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_node_pairings_status ON node_pairings(status);
CREATE INDEX IF NOT EXISTS idx_node_pairings_expires_at ON node_pairings(expires_at);

CREATE TABLE IF NOT EXISTS workspaces (
    id              VARCHAR(36) PRIMARY KEY,
    owner_id        VARCHAR(36) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    node_id         VARCHAR(36) NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
    alias           VARCHAR(128) NOT NULL,
    remote_id       VARCHAR(128) NOT NULL,
    read_only       BOOLEAN NOT NULL DEFAULT FALSE,
    permission_mode VARCHAR(16) NOT NULL DEFAULT 'ask',
    created_at      TIMESTAMPTZ NOT NULL,
    updated_at      TIMESTAMPTZ NOT NULL,
    UNIQUE(node_id, remote_id)
);
CREATE INDEX IF NOT EXISTS idx_workspaces_owner_id ON workspaces(owner_id);
CREATE INDEX IF NOT EXISTS idx_workspaces_node_id ON workspaces(node_id);

CREATE TABLE IF NOT EXISTS agents (
    id               VARCHAR(36) PRIMARY KEY,
    owner_id         VARCHAR(36) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name             VARCHAR(128) NOT NULL,
    description      TEXT NOT NULL DEFAULT '',
    model            VARCHAR(128) NOT NULL,
    system_prompt    TEXT NOT NULL DEFAULT '',
    max_steps        INTEGER NOT NULL DEFAULT 24,
    tool_policy_json TEXT NOT NULL DEFAULT '{}',
    status           VARCHAR(32) NOT NULL DEFAULT 'idle',
    created_at       TIMESTAMPTZ NOT NULL,
    updated_at       TIMESTAMPTZ NOT NULL,
    deleted_at       TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_agents_owner_id ON agents(owner_id);
CREATE INDEX IF NOT EXISTS idx_agents_name ON agents(name);
CREATE INDEX IF NOT EXISTS idx_agents_status ON agents(status);
CREATE INDEX IF NOT EXISTS idx_agents_deleted_at ON agents(deleted_at);

CREATE TABLE IF NOT EXISTS sessions (
    id           VARCHAR(36) PRIMARY KEY,
    owner_id     VARCHAR(36) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    agent_id     VARCHAR(36) NOT NULL REFERENCES agents(id),
    workspace_id VARCHAR(36) REFERENCES workspaces(id) ON DELETE SET NULL,
    title        VARCHAR(255) NOT NULL DEFAULT '',
    status       VARCHAR(32) NOT NULL DEFAULT 'active',
    created_at   TIMESTAMPTZ NOT NULL,
    updated_at   TIMESTAMPTZ NOT NULL,
    deleted_at   TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_sessions_owner_id ON sessions(owner_id);
CREATE INDEX IF NOT EXISTS idx_sessions_agent_id ON sessions(agent_id);
CREATE INDEX IF NOT EXISTS idx_sessions_deleted_at ON sessions(deleted_at);

CREATE TABLE IF NOT EXISTS runs (
    id            VARCHAR(36) PRIMARY KEY,
    session_id    VARCHAR(36) NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    owner_id      VARCHAR(36) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    request_id    VARCHAR(128) NOT NULL,
    status        VARCHAR(32) NOT NULL DEFAULT 'queued',
    input_text    TEXT NOT NULL DEFAULT '',
    step_count    INTEGER NOT NULL DEFAULT 0,
    input_tokens  INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    error_code    VARCHAR(64) NOT NULL DEFAULT '',
    error_message TEXT NOT NULL DEFAULT '',
    started_at    TIMESTAMPTZ,
    finished_at   TIMESTAMPTZ,
    created_at    TIMESTAMPTZ NOT NULL,
    updated_at    TIMESTAMPTZ NOT NULL,
    UNIQUE(session_id, request_id)
);
CREATE INDEX IF NOT EXISTS idx_runs_session_id ON runs(session_id);
CREATE INDEX IF NOT EXISTS idx_runs_owner_id ON runs(owner_id);
CREATE INDEX IF NOT EXISTS idx_runs_status ON runs(status);

CREATE TABLE IF NOT EXISTS messages (
    id           VARCHAR(36) PRIMARY KEY,
    session_id   VARCHAR(36) NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    run_id       VARCHAR(36) REFERENCES runs(id) ON DELETE SET NULL,
    seq          INTEGER NOT NULL,
    role         VARCHAR(32) NOT NULL,
    content_json TEXT NOT NULL DEFAULT '{}',
    created_at   TIMESTAMPTZ NOT NULL,
    UNIQUE(session_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_messages_session_id ON messages(session_id);
CREATE INDEX IF NOT EXISTS idx_messages_run_id ON messages(run_id);

CREATE TABLE IF NOT EXISTS tool_approvals (
    id           VARCHAR(36) PRIMARY KEY,
    run_id       VARCHAR(36) NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    call_id      VARCHAR(128) NOT NULL UNIQUE,
    tool_name    VARCHAR(128) NOT NULL,
    digest       VARCHAR(64) NOT NULL,
    preview_json TEXT NOT NULL DEFAULT '{}',
    status       VARCHAR(32) NOT NULL DEFAULT 'pending',
    decided_at   TIMESTAMPTZ,
    created_at   TIMESTAMPTZ NOT NULL,
    updated_at   TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tool_approvals_run_id ON tool_approvals(run_id);
CREATE INDEX IF NOT EXISTS idx_tool_approvals_status ON tool_approvals(status);

CREATE TABLE IF NOT EXISTS run_events (
    id           BIGSERIAL PRIMARY KEY,
    run_id       VARCHAR(36) NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    session_id   VARCHAR(36) NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    type         VARCHAR(64) NOT NULL,
    payload_json TEXT NOT NULL DEFAULT '{}',
    created_at   TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_run_events_run_id_id ON run_events(run_id, id);
CREATE INDEX IF NOT EXISTS idx_run_events_session_id_id ON run_events(session_id, id);

-- +goose Down
DROP TABLE IF EXISTS run_events;
DROP TABLE IF EXISTS tool_approvals;
DROP TABLE IF EXISTS messages;
DROP TABLE IF EXISTS runs;
DROP TABLE IF EXISTS sessions;
DROP TABLE IF EXISTS agents;
DROP TABLE IF EXISTS workspaces;
DROP TABLE IF EXISTS node_pairings;
DROP TABLE IF EXISTS nodes;
DROP TABLE IF EXISTS api_keys;
DROP TABLE IF EXISTS users;
