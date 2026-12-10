import type { TeamCultureOutcome, TeamsStore } from "./store";
import { applyCultureRule, fallbackCultureRule, generateCultureRule } from "./taste";

/** One instance per Teams service. Recovery never calls a model: a request may
 * have completed remotely before a crash, so interrupted generation falls back
 * to the accepted feedback. Persisted results are reused without regeneration. */
export function createTeamCultureRecovery(store: TeamsStore, askModel: (prompt: string, projectId?: string) => Promise<string | undefined>) {
  const active = new Set<string>();

  function eligible(entry: TeamCultureOutcome): boolean {
    return store.getRoom(entry.roomId)?.status === entry.outcome
      && !store.listClosureJournals().some(journal => journal.roomId === entry.roomId && journal.action === "delete");
  }

  function report(roomId: string, error: unknown): void {
    const id = `culture-pending:${roomId}`;
    if (!store.getMessage(id)) store.appendMessage({ id, roomId, authorKind: "system", authorId: "system",
      content: `CULTURE_RECOVERY_PENDING：结项已完成，团队品味反馈尚未保存；服务将自动重试。请检查 culture.md 权限与磁盘空间。\n${String(error).slice(0, 500)}`,
      createdAt: new Date().toISOString() });
  }

  function recover(onlyRoomId?: string): void {
    for (const entry of store.listPendingCulture(onlyRoomId)) {
      if (active.has(entry.roomId) || !eligible(entry)) continue;
      try {
        const rule = entry.phase === "ready" ? entry.rule : fallbackCultureRule(entry) ?? null;
        if (entry.phase !== "ready") store.saveCultureRule(entry.roomId, rule);
        if (rule) applyCultureRule(store, rule);
        store.completeCulture(entry.roomId);
      } catch (error) { report(entry.roomId, error); }
    }
  }

  async function distill(roomId: string): Promise<void> {
    if (active.has(roomId)) return;
    const entry = store.listPendingCulture(roomId)[0];
    if (!entry || !eligible(entry)) return;
    active.add(roomId);
    try {
      if (entry.phase === "pending" && store.claimCultureGeneration(roomId)) {
        const rule = await generateCultureRule({ store, ...entry,
          askModel: prompt => askModel(prompt, entry.room.projectId) });
        store.saveCultureRule(roomId, rule ?? null);
      }
    } catch (error) { report(roomId, error); }
    finally { active.delete(roomId); }
    recover(roomId);
  }

  return { recover, distill };
}
