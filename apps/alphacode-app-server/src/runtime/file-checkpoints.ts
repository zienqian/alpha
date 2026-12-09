import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type {
  CheckpointFileAction,
  CheckpointPreview,
  CheckpointPreviewFile,
  CheckpointTurnSummary,
  FileRestoreResult,
  RewindMode,
  SessionCheckpointsSummary,
} from "../chat/contracts";

export const MAX_CHECKPOINT_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_SESSION_CHECKPOINT_BYTES = 32 * 1024 * 1024;

export interface CheckpointScope {
  readonly namespace: string;
  readonly sessionId: string;
}

export interface RecordFileChangeInput extends CheckpointScope {
  readonly turnIndex: number;
  readonly workspaceRoot: string;
  readonly filePath: string;
  readonly beforeContent: string | null;
  readonly afterContent: string;
  readonly now?: string;
}

export interface FileCheckpointStore {
  recordFileChange(input: RecordFileChangeInput): boolean;
  summarizeSession(scope: CheckpointScope): SessionCheckpointsSummary;
  previewRewind(scope: CheckpointScope, workspaceRoot: string, targetTurnIndex: number): Promise<CheckpointPreview>;
  restoreToBeforeTurn(scope: CheckpointScope, workspaceRoot: string, targetTurnIndex: number): Promise<FileRestoreResult>;
  pruneFromTurn(scope: CheckpointScope, targetTurnIndex: number): void;
  removeSession(scope: CheckpointScope): void;
  close(): void;
}

interface CheckpointRow {
  readonly turn_index: number;
  readonly path: string;
  readonly before_existed: number;
  readonly before_content: string | null;
  readonly before_sha256: string | null;
  readonly after_sha256: string;
  readonly edit_count: number;
  readonly updated_at: string;
}

interface AggregatedFilePlan {
  readonly path: string;
  readonly beforeExisted: boolean;
  readonly beforeContent: string | null;
  readonly beforeSha256: string | null;
  lastAfterSha256: string;
  editCount: number;
}

export function isRewindMode(value: unknown): value is RewindMode {
  return value === "conversation" || value === "code" || value === "both";
}

function sha256Text(text: string): string {
  return createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
}

function sha256Bytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function canonicalFsPath(path: string): string {
  return process.platform === "win32" ? path.toLowerCase() : path;
}

function isInsideRoot(root: string, candidate: string): boolean {
  const rel = relative(canonicalFsPath(root), canonicalFsPath(candidate));
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function errorCode(error: unknown): string | undefined {
  return (error as { code?: string } | null)?.code;
}

/**
 * Normalizes a file path to a workspace-relative POSIX path for checkpoint storage.
 * Returns null if the path escapes workspaceRoot, targets `.git`, or contains unsafe characters.
 */
export function normalizeCheckpointPath(workspaceRoot: string, filePath: string): string | null {
  if (!workspaceRoot || !filePath || filePath.includes("\0") || filePath.includes("\r") || filePath.includes("\n")) {
    return null;
  }
  const resolvedRoot = resolve(workspaceRoot);
  const resolvedTarget = resolve(resolvedRoot, filePath);
  const rel = relative(canonicalFsPath(resolvedRoot), canonicalFsPath(resolvedTarget));
  if (!rel || rel === "." || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    return null;
  }
  // Preserve original casing from resolvedTarget relative to resolvedRoot when on Windows.
  const exactRel = relative(resolvedRoot, resolvedTarget);
  if (!exactRel || exactRel === "." || exactRel === ".." || exactRel.startsWith(`..${sep}`) || isAbsolute(exactRel)) {
    return null;
  }
  const posix = exactRel.replaceAll("\\", "/");
  const segments = posix.split("/");
  if (segments.some(segment => !segment || segment === "." || segment === "..")) return null;
  if (segments[0]?.toLowerCase() === ".git") return null;
  return posix;
}

type SafeFileResolution =
  | { readonly ok: true; readonly target: string; readonly exists: boolean }
  | { readonly ok: false; readonly reason: string };

async function resolveSafeWorkspaceFile(workspaceRoot: string, relPath: string): Promise<SafeFileResolution> {
  if (!relPath || relPath.includes("\0") || relPath.includes("\\")) {
    return { ok: false, reason: "INVALID_PATH" };
  }
  const segments = relPath.split("/");
  if (segments.some(segment => !segment || segment === "." || segment === "..")) {
    return { ok: false, reason: "INVALID_PATH" };
  }
  if (segments[0]?.toLowerCase() === ".git") {
    return { ok: false, reason: "PROTECTED_PATH" };
  }
  let root: string;
  try {
    root = await realpath(workspaceRoot);
  } catch {
    return { ok: false, reason: "WORKSPACE_MISSING" };
  }

  let current = root;
  for (let i = 0; i < segments.length; i++) {
    current = join(current, segments[i]!);
    const isLeaf = i === segments.length - 1;
    try {
      const stat = await lstat(current);
      if (stat.isSymbolicLink()) return { ok: false, reason: "SYMLINK_NOT_ALLOWED" };
      const resolved = await realpath(current);
      if (!isInsideRoot(root, resolved)) return { ok: false, reason: "PATH_OUTSIDE_WORKSPACE" };
      if (!isLeaf && !stat.isDirectory()) return { ok: false, reason: "PARENT_NOT_DIRECTORY" };
      if (isLeaf && !stat.isFile()) return { ok: false, reason: "NOT_A_FILE" };
      current = resolved;
    } catch (error) {
      if (errorCode(error) === "ENOENT") {
        const remaining = segments.slice(i + 1);
        const fullTarget = remaining.length > 0 ? join(current, ...remaining) : current;
        if (!isInsideRoot(root, fullTarget)) return { ok: false, reason: "PATH_OUTSIDE_WORKSPACE" };
        return { ok: true, target: fullTarget, exists: false };
      }
      return { ok: false, reason: errorCode(error) ?? "STAT_FAILED" };
    }
  }
  return { ok: true, target: current, exists: true };
}

function aggregateRows(rows: readonly CheckpointRow[]): AggregatedFilePlan[] {
  const byPath = new Map<string, AggregatedFilePlan>();
  for (const row of rows) {
    const existing = byPath.get(row.path);
    if (!existing) {
      byPath.set(row.path, {
        path: row.path,
        beforeExisted: row.before_existed === 1,
        beforeContent: row.before_content,
        beforeSha256: row.before_sha256,
        lastAfterSha256: row.after_sha256,
        editCount: Math.max(1, row.edit_count),
      });
    } else {
      existing.lastAfterSha256 = row.after_sha256;
      existing.editCount += Math.max(1, row.edit_count);
    }
  }
  return [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path));
}

async function writeFileAtomically(target: string, content: string): Promise<void> {
  const dir = dirname(target);
  await mkdir(dir, { recursive: true });
  const tempPath = join(dir, `.alphacode-rewind-${randomUUID()}.tmp`);
  try {
    await writeFile(tempPath, content, "utf8");
    await rename(tempPath, target);
  } catch (error) {
    try { await unlink(tempPath); } catch { /* Ignore temp cleanup errors. */ }
    throw error;
  }
}

export function checkpointDatabasePath(databasePath: string): string {
  return `${databasePath}.checkpoints.db`;
}

export function createSqliteFileCheckpointStore(filename: string): FileCheckpointStore {
  const db = new Database(filename, { create: true });
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS file_checkpoints (
      namespace TEXT NOT NULL,
      session_id TEXT NOT NULL,
      turn_index INTEGER NOT NULL,
      path TEXT NOT NULL,
      before_existed INTEGER NOT NULL,
      before_content TEXT,
      before_sha256 TEXT,
      after_sha256 TEXT NOT NULL,
      edit_count INTEGER NOT NULL DEFAULT 1,
      bytes INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY(namespace, session_id, turn_index, path)
    );
    CREATE INDEX IF NOT EXISTS idx_file_checkpoints_session
      ON file_checkpoints(namespace, session_id, turn_index);`);

  function queryFromTurn(scope: CheckpointScope, targetTurnIndex: number): CheckpointRow[] {
    return db.query(`
      SELECT turn_index, path, before_existed, before_content, before_sha256, after_sha256, edit_count, updated_at
      FROM file_checkpoints
      WHERE namespace = ? AND session_id = ? AND turn_index >= ?
      ORDER BY turn_index ASC, path ASC
    `).all(scope.namespace, scope.sessionId, targetTurnIndex) as CheckpointRow[];
  }

  return {
    recordFileChange(input) {
      if (!Number.isSafeInteger(input.turnIndex) || input.turnIndex < 0) return false;
      const relPath = normalizeCheckpointPath(input.workspaceRoot, input.filePath);
      if (!relPath) return false;
      const beforeBytes = input.beforeContent !== null ? Buffer.byteLength(input.beforeContent, "utf8") : 0;
      if (beforeBytes > MAX_CHECKPOINT_FILE_BYTES) return false;

      const afterSha = sha256Text(input.afterContent);
      const beforeSha = input.beforeContent !== null ? sha256Text(input.beforeContent) : null;
      const now = input.now ?? new Date().toISOString();

      let recorded = false;
      db.transaction(() => {
        const existing = db.query(`
          SELECT edit_count FROM file_checkpoints
          WHERE namespace = ? AND session_id = ? AND turn_index = ? AND path = ?
        `).get(input.namespace, input.sessionId, input.turnIndex, relPath) as { edit_count: number } | null;

        if (existing) {
          // Keep the original pre-turn snapshot intact; only advance after_sha256 and edit_count.
          db.query(`
            UPDATE file_checkpoints
            SET after_sha256 = ?, edit_count = edit_count + 1, updated_at = ?
            WHERE namespace = ? AND session_id = ? AND turn_index = ? AND path = ?
          `).run(afterSha, now, input.namespace, input.sessionId, input.turnIndex, relPath);
          recorded = true;
          return;
        }

        const usage = db.query(`
          SELECT COALESCE(SUM(bytes), 0) AS total_bytes
          FROM file_checkpoints
          WHERE namespace = ? AND session_id = ?
        `).get(input.namespace, input.sessionId) as { total_bytes: number };

        if (usage.total_bytes + beforeBytes > MAX_SESSION_CHECKPOINT_BYTES) {
          recorded = false;
          return;
        }

        db.query(`
          INSERT INTO file_checkpoints (
            namespace, session_id, turn_index, path,
            before_existed, before_content, before_sha256,
            after_sha256, edit_count, bytes, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)
        `).run(
          input.namespace,
          input.sessionId,
          input.turnIndex,
          relPath,
          input.beforeContent !== null ? 1 : 0,
          input.beforeContent,
          beforeSha,
          afterSha,
          beforeBytes,
          now,
          now,
        );
        recorded = true;
      }).immediate();

      return recorded;
    },

    summarizeSession(scope) {
      const rows = db.query(`
        SELECT turn_index, path, edit_count, updated_at
        FROM file_checkpoints
        WHERE namespace = ? AND session_id = ?
        ORDER BY turn_index ASC, path ASC
      `).all(scope.namespace, scope.sessionId) as Array<{
        turn_index: number;
        path: string;
        edit_count: number;
        updated_at: string;
      }>;

      const byTurn = new Map<number, { files: string[]; editCount: number; updatedAt: string }>();
      const uniqueFiles = new Set<string>();
      for (const row of rows) {
        uniqueFiles.add(row.path);
        const existing = byTurn.get(row.turn_index);
        if (!existing) {
          byTurn.set(row.turn_index, {
            files: [row.path],
            editCount: Math.max(1, row.edit_count),
            updatedAt: row.updated_at,
          });
        } else {
          existing.files.push(row.path);
          existing.editCount += Math.max(1, row.edit_count);
          if (row.updated_at > existing.updatedAt) existing.updatedAt = row.updated_at;
        }
      }

      const turns: CheckpointTurnSummary[] = [...byTurn.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([turnIndex, item]) => ({
          turnIndex,
          files: item.files,
          fileCount: item.files.length,
          editCount: item.editCount,
          updatedAt: item.updatedAt,
        }));

      return {
        turns,
        totalCheckpointedFiles: uniqueFiles.size,
      };
    },

    async previewRewind(scope, workspaceRoot, targetTurnIndex) {
      const plans = aggregateRows(queryFromTurn(scope, targetTurnIndex));
      const files: CheckpointPreviewFile[] = [];
      let externallyModifiedCount = 0;

      for (const plan of plans) {
        const action: CheckpointFileAction = plan.beforeExisted ? "restore" : "delete";
        const resolved = await resolveSafeWorkspaceFile(workspaceRoot, plan.path);
        if (!resolved.ok) {
          files.push({
            path: plan.path,
            action,
            editCount: plan.editCount,
            externallyModified: false,
            alreadyAtTarget: false,
            unsafeReason: resolved.reason,
          });
          continue;
        }

        let currentSha: string | null = null;
        if (resolved.exists) {
          try {
            currentSha = sha256Bytes(await readFile(resolved.target));
          } catch {
            currentSha = null;
          }
        }

        const alreadyAtTarget = plan.beforeExisted
          ? currentSha !== null && currentSha === plan.beforeSha256
          : currentSha === null;
        const externallyModified = !alreadyAtTarget && currentSha !== plan.lastAfterSha256;
        if (externallyModified) externallyModifiedCount++;

        files.push({
          path: plan.path,
          action,
          editCount: plan.editCount,
          externallyModified,
          alreadyAtTarget,
        });
      }

      return {
        targetTurnIndex,
        files,
        totalFiles: files.length,
        externallyModifiedCount,
      };
    },

    async restoreToBeforeTurn(scope, workspaceRoot, targetTurnIndex) {
      const plans = aggregateRows(queryFromTurn(scope, targetTurnIndex));
      const restored: string[] = [];
      const deleted: string[] = [];
      const unchanged: string[] = [];
      const skipped: Array<{ readonly path: string; readonly reason: string }> = [];

      for (const plan of plans) {
        const resolved = await resolveSafeWorkspaceFile(workspaceRoot, plan.path);
        if (!resolved.ok) {
          skipped.push({ path: plan.path, reason: resolved.reason });
          continue;
        }

        try {
          if (plan.beforeExisted) {
            const targetContent = plan.beforeContent ?? "";
            let currentSha: string | null = null;
            if (resolved.exists) {
              currentSha = sha256Bytes(await readFile(resolved.target));
            }
            if (currentSha !== null && currentSha === plan.beforeSha256) {
              unchanged.push(plan.path);
              continue;
            }
            await writeFileAtomically(resolved.target, targetContent);
            restored.push(plan.path);
          } else {
            if (!resolved.exists) {
              unchanged.push(plan.path);
              continue;
            }
            // Re-check lstat right before unlink so we never follow a symlink.
            const stat = await lstat(resolved.target);
            if (stat.isSymbolicLink() || !stat.isFile()) {
              skipped.push({ path: plan.path, reason: "NOT_A_REGULAR_FILE" });
              continue;
            }
            await unlink(resolved.target);
            deleted.push(plan.path);
          }
        } catch (error) {
          skipped.push({ path: plan.path, reason: errorCode(error) ?? "RESTORE_FAILED" });
        }
      }

      return { restored, deleted, unchanged, skipped };
    },

    pruneFromTurn(scope, targetTurnIndex) {
      db.query(`
        DELETE FROM file_checkpoints
        WHERE namespace = ? AND session_id = ? AND turn_index >= ?
      `).run(scope.namespace, scope.sessionId, targetTurnIndex);
    },

    removeSession(scope) {
      db.query(`
        DELETE FROM file_checkpoints
        WHERE namespace = ? AND session_id = ?
      `).run(scope.namespace, scope.sessionId);
    },

    close() {
      db.close();
    },
  };
}
