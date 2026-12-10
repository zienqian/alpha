import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";

export interface CreationReceipt {
  requestId: string;
  hash: string;
  projectId: string;
  sessionId: string;
  createdAt: string;
  status: "pending" | "ready" | "deleted";
}

// Only identities and payload hashes live here, never credentials or draft text.
// Keep tombstones: expiring a key could turn a delayed retry into a new session.
export function createSessionCreationStore(filename: string) {
  const db = new Database(filename, { create: true });
  db.exec(`PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;
    CREATE TABLE IF NOT EXISTS session_creations (
      requestId TEXT PRIMARY KEY, hash TEXT NOT NULL, projectId TEXT NOT NULL,
      sessionId TEXT NOT NULL UNIQUE, createdAt TEXT NOT NULL, status TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS session_creations_project ON session_creations(projectId);`);
  return {
    get(requestId: string) {
      return db.query<CreationReceipt, [string]>("SELECT * FROM session_creations WHERE requestId = ?").get(requestId) ?? undefined;
    },
    reserve(requestId: string, hash: string, projectId: string): CreationReceipt {
      const receipt: CreationReceipt = { requestId, hash, projectId, sessionId: randomUUID(), createdAt: new Date().toISOString(), status: "pending" };
      db.query("INSERT INTO session_creations VALUES (?, ?, ?, ?, ?, ?)")
        .run(requestId, hash, projectId, receipt.sessionId, receipt.createdAt, receipt.status);
      return receipt;
    },
    complete(requestId: string) {
      db.query("UPDATE session_creations SET status = 'ready' WHERE requestId = ? AND status = 'pending'").run(requestId);
    },
    forgetUnstarted(requestId: string) {
      db.query("DELETE FROM session_creations WHERE requestId = ? AND status = 'pending'").run(requestId);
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
