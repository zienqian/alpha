import { createHash } from "node:crypto";
import type { AutonomyPatrolResult } from "./autonomy";
import type { TeamRoomRecord } from "./contracts";
import type { GhFailedRun } from "./gh-bridge";
import type { TeamsStore } from "./store";

// The service owns a single process; share the guard across engine/store instances.
const patrols = new Set<string>();

export async function serializePatrol(
  store: TeamsStore,
  config: () => AutonomyPatrolResult["config"],
  run: () => Promise<AutonomyPatrolResult>,
): Promise<AutonomyPatrolResult> {
  if (patrols.has(store.teamsDir)) {
    return { ran: false, skippedReason: "patrol_in_progress", launchedChannels: [], config: config() };
  }
  patrols.add(store.teamsDir);
  try {
    return await run();
  } finally {
    patrols.delete(store.teamsDir);
  }
}

export function rememberCiRuns(store: TeamsStore, projectId: string, repo: string, observed: readonly GhFailedRun[]): GhFailedRun[] {
  const key = `autonomy_ci_observed:${JSON.stringify([projectId, repo.toLowerCase()])}`;
  const raw = store.getMeta(key);
  const saved: GhFailedRun[] = raw ? JSON.parse(raw) : [];
  const runs = new Map(saved.map(run => [`${run.id}:${run.attempt ?? 1}`, run]));
  for (const run of observed) runs.set(`${run.id}:${run.attempt ?? 1}`, run);
  store.setMeta(key, JSON.stringify([...runs.values()]));
  return [...runs.values()];
}

export function ciFingerprint(repo: string, run: GhFailedRun, failedLog?: string): string {
  // Remove only the transport timestamp. Keep job/step names and failure text intact.
  const evidence = failedLog?.replace(/\r\n/g, "\n")
    .replace(/^([^\t\n]*\t[^\t\n]*\t)\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d+Z /gm, "$1").trim();
  const identity = run.headSha && evidence
    ? [repo.toLowerCase(), run.headBranch, run.workflowName, run.headSha, evidence]
    : [repo.toLowerCase(), run.id, run.attempt ?? 1];
  return createHash("sha256").update(JSON.stringify(identity)).digest("hex");
}

export function ciSourceMarker(repo: string, runId: number, fingerprint: string, attempt = 1): string {
  return `[autonomy-ci:${JSON.stringify([repo.toLowerCase(), runId, fingerprint, attempt])}]`;
}

export function findCiWork(store: TeamsStore, projectId: string, repo: string, run: GhFailedRun, fingerprint: string): {
  readonly duplicate?: TeamRoomRecord;
  readonly busy: boolean;
} {
  // Do not use the capped processed-key cache: the room is the durable dispatch receipt.
  const rooms = store.listRooms({ kind: "channel", limit: -1 }).filter(room =>
    room.projectId === projectId && room.origin === "external_event" &&
    (room.goal?.includes("[autonomy-ci:") || room.title.startsWith("急救 CI:")));
  const duplicate = rooms.find(room => {
    if (room.status === "failed" || room.status === "closed") return false;
    for (const match of room.goal?.matchAll(/\[autonomy-ci:(\[[^\n]*?\])\]/g) ?? []) {
      try {
        const source = match[1];
        if (!source) continue;
        const [sourceRepo, id, signature, attempt = 1] = JSON.parse(source) as unknown[];
        if (sourceRepo === repo.toLowerCase() && ((id === run.id && attempt === (run.attempt ?? 1)) || signature === fingerprint)) return true;
      } catch { /* Ignore malformed legacy annotations. */ }
    }
    // Reuse legacy channels only when their exact GitHub run URL is present.
    return Boolean(!room.goal?.includes("[autonomy-ci:") && (run.attempt ?? 1) === 1 && run.url && room.goal?.includes(`https://github.com/${repo}/actions/runs/${run.id}`) &&
      !new RegExp(`/actions/runs/${run.id}\\d`).test(room.goal ?? ""));
  });
  return { duplicate, busy: rooms.some(room => room.status === "running" || room.status === "waiting_pr") };
}
