import { createHash } from "node:crypto";
import type { ChatRuntime } from "../chat/contracts";

export interface TeamSessionSlotKey {
  readonly roomId: string;
  readonly employeeId: string;
  readonly cwd: string;
  readonly policy: string;
  readonly modelKey: string;
}

export interface TeamSessionLease {
  readonly sessionId: string;
  readonly runtime: ChatRuntime;
  readonly reused: boolean;
  readonly lastSeenMessageId?: string;
  release(opts?: { readonly healthy?: boolean; readonly lastSeenMessageId?: string }): Promise<void>;
}

interface PoolEntry {
  readonly slotKey: string;
  readonly roomId: string;
  readonly employeeId: string;
  readonly sessionId: string;
  readonly runtime: ChatRuntime;
  inUse: boolean;
  evicted?: boolean;
  lastUsedAt: number;
  lastSeenMessageId?: string;
}

export function deterministicTeamSessionId(key: TeamSessionSlotKey): string {
  const digest = createHash("sha256")
    .update(`${key.roomId}|${key.employeeId}|${key.cwd}|${key.policy}|${key.modelKey}`)
    .digest("hex")
    .slice(0, 24);
  return `team-${digest}`;
}

function serializeSlotKey(key: TeamSessionSlotKey): string {
  return `${key.roomId}::${key.employeeId}::${key.cwd}::${key.policy}::${key.modelKey}`;
}

/**
 * Persistent per-(room, employee) ChatRuntime pool that preserves stable
 * session IDs and promptCacheKeys across turns (Claude Code "Prompt Caching
 * is Everything") while tracking delta cursors so subsequent turns only append
 * unseen room messages and blackboard diffs.
 */
export function createEmployeeSessionPool(options: {
  readonly maxWarmEntries?: number;
  readonly idleTtlMs?: number;
} = {}) {
  const maxWarm = Math.max(2, options.maxWarmEntries ?? 16);
  const idleTtlMs = Math.max(30_000, options.idleTtlMs ?? 10 * 60_000);
  const entries = new Map<string, PoolEntry>();
  const cursors = new Map<string, string>();
  const generations = new Map<string, number>();
  let closed = false;

  const nextGenerationId = (slotKey: string, baseId: string): string => {
    const gen = (generations.get(slotKey) ?? 0) + 1;
    generations.set(slotKey, gen);
    return gen === 1 ? baseId : `${baseId}-g${gen}`;
  };

  const sweepTimer = setInterval(() => {
    if (closed) return;
    const cutoff = Date.now() - idleTtlMs;
    for (const [key, entry] of entries.entries()) {
      if (!entry.inUse && entry.lastUsedAt < cutoff) {
        entries.delete(key);
        void entry.runtime.close().catch(() => undefined);
      }
    }
  }, 60_000);
  sweepTimer.unref?.();

  async function evictOverflow(): Promise<void> {
    if (entries.size < maxWarm) return;
    const idle = [...entries.values()]
      .filter(entry => !entry.inUse)
      .sort((a, b) => a.lastUsedAt - b.lastUsedAt);
    while (entries.size >= maxWarm) {
      const victim = idle.shift();
      if (!victim) break;
      entries.delete(victim.slotKey);
      await victim.runtime.close().catch(() => undefined);
    }
  }

  return {
    async acquire(
      key: TeamSessionSlotKey,
      factory: (sessionId: string) => Promise<ChatRuntime>,
    ): Promise<TeamSessionLease> {
      const slotKey = serializeSlotKey(key);
      const cursorKey = `${key.roomId}::${key.employeeId}`;
      const sessionId = deterministicTeamSessionId(key);
      const existing = entries.get(slotKey);

      if (!closed && existing && !existing.inUse) {
        existing.inUse = true;
        existing.lastUsedAt = Date.now();
        return {
          sessionId: existing.sessionId,
          runtime: existing.runtime,
          reused: true,
          lastSeenMessageId: existing.lastSeenMessageId ?? cursors.get(cursorKey),
          async release(opts) {
            existing.inUse = false;
            existing.lastUsedAt = Date.now();
            if (opts?.lastSeenMessageId) {
              existing.lastSeenMessageId = opts.lastSeenMessageId;
              cursors.set(cursorKey, opts.lastSeenMessageId);
            }
            if (closed || existing.evicted || opts?.healthy === false) {
              if (entries.get(slotKey) === existing) entries.delete(slotKey);
              await existing.runtime.close().catch(() => undefined);
            }
          },
        };
      }

      // If the same (room, employee) already has an active turn or doesn't exist yet,
      // spin a fresh isolated runtime (only cache it if slot is free on release).
      const isolated = Boolean(existing && existing.inUse);
      const effectiveSessionId = isolated
        ? `${sessionId}-iso-${Date.now().toString(36)}`
        : nextGenerationId(slotKey, sessionId);
      await evictOverflow();
      const runtime = await factory(effectiveSessionId);

      if (isolated || closed) {
        return {
          sessionId: effectiveSessionId,
          runtime,
          reused: false,
          lastSeenMessageId: undefined,
          async release(opts) {
            if (opts?.lastSeenMessageId) cursors.set(cursorKey, opts.lastSeenMessageId);
            await runtime.close().catch(() => undefined);
          },
        };
      }

      const entry: PoolEntry = {
        slotKey,
        roomId: key.roomId,
        employeeId: key.employeeId,
        sessionId: effectiveSessionId,
        runtime,
        inUse: true,
        lastUsedAt: Date.now(),
        lastSeenMessageId: cursors.get(cursorKey),
      };
      entries.set(slotKey, entry);

      return {
        sessionId: entry.sessionId,
        runtime: entry.runtime,
        reused: false,
        lastSeenMessageId: entry.lastSeenMessageId,
        async release(opts) {
          entry.inUse = false;
          entry.lastUsedAt = Date.now();
          if (opts?.lastSeenMessageId) {
            entry.lastSeenMessageId = opts.lastSeenMessageId;
            cursors.set(cursorKey, opts.lastSeenMessageId);
          }
          if (closed || entry.evicted || opts?.healthy === false) {
            if (entries.get(slotKey) === entry) entries.delete(slotKey);
            await entry.runtime.close().catch(() => undefined);
          }
        },
      };
    },

    getCursor(roomId: string, employeeId: string): string | undefined {
      return cursors.get(`${roomId}::${employeeId}`);
    },

    setCursor(roomId: string, employeeId: string, messageId: string): void {
      cursors.set(`${roomId}::${employeeId}`, messageId);
    },

    async evictRoom(roomId: string): Promise<void> {
      const idleVictims: PoolEntry[] = [];
      for (const [key, entry] of entries.entries()) {
        if (entry.roomId === roomId) {
          entries.delete(key);
          if (entry.inUse) {
            entry.evicted = true;
          } else {
            idleVictims.push(entry);
          }
        }
      }
      for (const key of cursors.keys()) {
        if (key.startsWith(`${roomId}::`)) cursors.delete(key);
      }
      await Promise.allSettled(idleVictims.map(v => v.runtime.close()));
    },

    size(): number {
      return entries.size;
    },

    async closeAll(): Promise<void> {
      closed = true;
      clearInterval(sweepTimer);
      const all = [...entries.values()];
      entries.clear();
      cursors.clear();
      await Promise.allSettled(all.map(v => v.runtime.close()));
    },
  };
}

export type EmployeeSessionPool = ReturnType<typeof createEmployeeSessionPool>;
