import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { parseSessionWorktree, type SessionWorktree } from "../runtime/session-worktree";

export interface CreationReceipt {
  requestId: string;
  hash: string;
  projectId: string;
  sessionId: string;
  createdAt: string;
  status: "pending" | "ready" | "deleted";
}

// Only identities, resource plans and payload hashes, never credentials or draft text.
// Keep tombstones: expiring a key could turn a delayed retry into a new session.
export function createSessionCreationStore(filename: string) {
  const db = new Database(filename, { create: true });
  db.exec(`PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;
    CREATE TABLE IF NOT EXISTS session_creations (
      requestId TEXT PRIMARY KEY, hash TEXT NOT NULL, projectId TEXT NOT NULL,
      sessionId TEXT NOT NULL UNIQUE, createdAt TEXT NOT NULL, status TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS session_creations_project ON session_creations(projectId);
    CREATE INDEX IF NOT EXISTS session_creations_pending ON session_creations(requestId) WHERE status = 'pending';
    CREATE TABLE IF NOT EXISTS session_creation_worktrees (
      requestId TEXT PRIMARY KEY, worktree TEXT NOT NULL
    );`);
  return {
    get(requestId: string) {
      return db.query<CreationReceipt, [string]>("SELECT * FROM session_creations WHERE requestId = ?").get(requestId) ?? undefined;
    },
    listPending(after: string, limit: number) {
      return db.query<Omit<CreationReceipt, "hash">, [string, number]>(`SELECT requestId, projectId, sessionId, createdAt, status
        FROM session_creations WHERE status = 'pending' AND requestId > ? ORDER BY requestId LIMIT ?`).all(after, limit);
    },
    reserve(requestId: string, hash: string, projectId: string): CreationReceipt {
      const receipt: CreationReceipt = { requestId, hash, projectId, sessionId: randomUUID(), createdAt: new Date().toISOString(), status: "pending" };
      db.query("INSERT INTO session_creations VALUES (?, ?, ?, ?, ?, ?)")
        .run(requestId, hash, projectId, receipt.sessionId, receipt.createdAt, receipt.status);
      return receipt;
    },
    prepareWorktree(requestId: string, worktree: SessionWorktree) {
      const result = db.query(`INSERT INTO session_creation_worktrees (requestId, worktree)
        SELECT requestId, ? FROM session_creations WHERE requestId = ? AND status = 'pending'`)
        .run(JSON.stringify(worktree), requestId);
      if (result.changes !== 1) throw new Error("Missing pending session creation");
    },
    getWorktree(requestId: string): SessionWorktree | undefined {
      const row = db.query<{ worktree: string }, [string]>(
        "SELECT worktree FROM session_creation_worktrees WHERE requestId = ?",
      ).get(requestId);
      return row ? parseSessionWorktree(JSON.parse(row.worktree)) : undefined;
    },
    complete(requestId: string) {
      db.query("UPDATE session_creations SET status = 'ready' WHERE requestId = ? AND status = 'pending'").run(requestId);
    },
    forgetUnstarted(requestId: string) {
      db.query(`DELETE FROM session_creations WHERE requestId = ? AND status = 'pending'
        AND NOT EXISTS (SELECT 1 FROM session_creation_worktrees WHERE requestId = session_creations.requestId)`).run(requestId);
    },
    deleteSession(sessionId: string) {
      db.query("UPDATE session_creations SET status = 'deleted' WHERE sessionId = ?").run(sessionId);
    },
    deleteProject(projectId: string) {
      db.query("UPDATE session_creations SET status = 'deleted' WHERE projectId = ?").run(projectId);
    },
    close() { db.close(); },
  };
}
