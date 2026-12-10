import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import type { SessionSnapshot, SessionStore } from '../contracts';
import { snapshot, summary, validateKey } from '../internal/codec';
import { Failure, ensure, safe } from '../internal/errors';
import { integer, keys, record, text } from '../internal/json';
import { listOptions, summaryPage, type SummaryRow } from '../internal/pagination';

// Retain only validated summaries, never archive bodies. Titles are bounded by
// the codec (4 KiB), so idle stores cannot retain unbounded conversation history.
const maxCachedSummaries = 1024;

const schema = `CREATE TABLE sessions (
  namespace TEXT NOT NULL, id TEXT NOT NULL, revision INTEGER NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL, body TEXT, PRIMARY KEY(namespace,id)
);
CREATE INDEX sessions_list ON sessions(namespace,deleted,created_at DESC,id DESC);
PRAGMA user_version = 1;`;

export async function createSqliteSessionStore(options: { readonly filename: string }): Promise<SessionStore> {
  let db: Database | undefined;
  try {
    keys(options, ['filename'], 'SESSION_CONFIG_INVALID');
    const filename = options.filename;
    ensure(text(filename) && filename !== ':memory:' && !filename.includes('\0'), 'SESSION_CONFIG_INVALID');
    // Set the busy handler before the first read or schema transaction.
    db = new Database(filename, { create: true, strict: true });
    db.exec('PRAGMA busy_timeout = 5000');
    function versionCheck(connection: Database) {
      const version = connection.query('PRAGMA user_version').values()[0]?.[0];
      ensure(version === 0 || version === 1, 'SESSION_FORMAT_INVALID');
      if (version === 0) ensure((connection.query("SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").all()).length === 0, 'SESSION_FORMAT_INVALID');
      return version;
    }
    versionCheck(db);
    ensure(db.query('PRAGMA journal_mode = WAL').values()[0]?.[0] === 'wal', 'STORE_UNAVAILABLE');
    db.exec('PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON');
    ensure(db.query('PRAGMA synchronous').values()[0]?.[0] === 2 && db.query('PRAGMA foreign_keys').values()[0]?.[0] === 1 && db.query('PRAGMA busy_timeout').values()[0]?.[0] === 5000, 'STORE_UNAVAILABLE');
    const connection = db;
    connection.transaction(() => { if (versionCheck(connection) === 0) connection.exec(schema); }).immediate();
    // query() owns cached statements and finalizes them on close, releasing Windows file handles.
    const columns = connection.query('PRAGMA table_info(sessions)').all() as { name: string }[];
    ensure(['namespace', 'id', 'revision', 'deleted', 'created_at', 'updated_at', 'body'].every(name => columns.some(c => c.name === name)), 'SESSION_FORMAT_INVALID');
    const get = connection.query('SELECT id,revision,body FROM sessions WHERE namespace=? AND id=? AND deleted=0');
    const insert = connection.query('INSERT INTO sessions(namespace,id,revision,created_at,updated_at,body) VALUES(?,?,0,?,?,?)');
    const update = connection.query('UPDATE sessions SET revision=revision+1,body=?,updated_at=? WHERE namespace=? AND id=? AND revision=? AND deleted=0');
    const remove = connection.query('UPDATE sessions SET revision=revision+1,deleted=1,body=NULL WHERE namespace=? AND id=? AND revision=? AND deleted=0');
    const dataVersion = connection.query('PRAGMA data_version');
    const revision = connection.query('SELECT revision FROM sessions WHERE namespace=? AND id=? AND deleted=0');
    const versionScope = randomUUID();
    const summaries = new Map<string, SummaryRow>();
    let cachedDataVersion: unknown;
    const cacheKey = (namespace: string, id: string) => JSON.stringify([namespace, id]);
    let closed = false, closePromise: Promise<void> | undefined;
    const guard = () => ensure(!closed, 'STORE_CLOSED');
    function decode(row: unknown): SessionSnapshot {
      try {
        ensure(record(row) && typeof row.body === 'string' && typeof row.id === 'string', 'SESSION_FORMAT_INVALID');
        return snapshot({ revision: row.revision, data: JSON.parse(row.body) }, row.id);
      } catch { throw new Failure('SESSION_FORMAT_INVALID'); }
    }
    const store: SessionStore = Object.freeze({
      durability: 'transactional',
      async create(key, data) {
        try {
          guard(); validateKey(key); const value = snapshot({ revision: 0, data }, key.id);
          connection.transaction(() => insert.run(key.namespace, key.id, value.data.createdAt, value.data.updatedAt, JSON.stringify(value.data))).immediate();
          return value;
        } catch (cause) {
          if (record(cause) && cause.code === 'SQLITE_CONSTRAINT_PRIMARYKEY') throw new Failure('SESSION_EXISTS');
          throw safe(cause);
        }
      },
      async read(key) { try { guard(); validateKey(key); const row = get.get(key.namespace, key.id); return row === null ? undefined : decode(row); } catch (e) { throw safe(e); } },
      async readConditional(key, previousVersion) {
        try {
          guard(); validateKey(key);
          ensure(previousVersion === undefined || typeof previousVersion === 'string', 'SESSION_INPUT_INVALID');
          return connection.transaction(() => {
            const row = revision.get(key.namespace, key.id) as { revision: number } | null;
            if (!row) return { status: 'missing' as const };
            // Pin token and body to the same read snapshot. External commits
            // invalidate even raw edits that did not advance the row revision.
            const version = JSON.stringify([versionScope, key.namespace, key.id, dataVersion.values()[0]?.[0], row.revision]);
            if (version === previousVersion) return { status: 'unchanged' as const, version };
            return { status: 'found' as const, version, snapshot: decode(get.get(key.namespace, key.id)) };
          })();
        } catch (e) { throw safe(e); }
      },
      async list(namespace, options) {
        try {
          guard(); const { after, limit } = listOptions(namespace, options);
          const query = connection.query('SELECT id,revision,created_at FROM sessions WHERE namespace=? AND deleted=0' +
            (after ? ' AND (created_at < ? OR (created_at = ? AND id < ? COLLATE BINARY))' : '') + ' ORDER BY created_at DESC,id DESC LIMIT ?');
          // A read transaction pins metadata, body reads and data_version to one
          // SQLite snapshot. External commits invalidate even same-revision raw
          // edits; local CAS invalidates its key only after a successful commit.
          return connection.transaction(() => {
            const rows = (after ? query.all(namespace, after.createdAt, after.createdAt, after.id, limit + 1) : query.all(namespace, limit + 1)) as { id: string; revision: number; created_at: string }[];
            const version = dataVersion.values()[0]?.[0];
            if (version !== cachedDataVersion) { summaries.clear(); cachedDataVersion = version; }
            return summaryPage(namespace, rows.map(row => {
              const key = cacheKey(namespace, row.id);
              let cached = summaries.get(key);
              if (!cached || cached.value.revision !== row.revision || cached.createdAt !== row.created_at) {
                const saved = decode(get.get(namespace, row.id));
                cached = { createdAt: saved.data.createdAt, value: summary(saved) };
              }
              summaries.delete(key);
              summaries.set(key, cached);
              if (summaries.size > maxCachedSummaries) {
                const oldest = summaries.keys().next().value;
                if (oldest !== undefined) summaries.delete(oldest);
              }
              return cached;
            }), options);
          })();
        } catch (e) { throw safe(e); }
      },
      async compareAndSet(key, expectedRevision, next) {
        try {
          guard(); validateKey(key); ensure(integer(expectedRevision) && expectedRevision < Number.MAX_SAFE_INTEGER, 'SESSION_INPUT_INVALID');
          const value = next === null ? null : snapshot({ revision: expectedRevision + 1, data: next }, key.id);
          const result = connection.transaction(() => value ? update.run(JSON.stringify(value.data), value.data.updatedAt, key.namespace, key.id, expectedRevision) : remove.run(key.namespace, key.id, expectedRevision)).immediate();
          if (result.changes === 1) summaries.delete(cacheKey(key.namespace, key.id));
          return Object.freeze(result.changes === 1 ? { applied: true, revision: expectedRevision + 1 } : { applied: false });
        } catch (e) { throw safe(e); }
      },
      close() {
        if (!closePromise) {
          closed = true;
          summaries.clear();
          closePromise = Promise.resolve().then(() => { try { connection.close(); } catch (e) { throw safe(e); } });
        }
        return closePromise;
      },
    } satisfies SessionStore);
    return store;
  } catch (cause) {
    try { db?.close(); } catch { /* Preserve initialization failure. */ }
    throw safe(cause);
  }
}
