import { basename } from "node:path";
import { ciFingerprint, ciSourceMarker, findCiWork, rememberCiRuns, serializePatrol } from "./ci-dispatch";
import { runGit } from "../personal/worktree";
import type { TeamAutonomyConfig, TeamRoomOrigin, TeamRoomRecord } from "./contracts";
import type { GhBridge } from "./gh-bridge";
import type { TeamsStore } from "./store";

const META_CONFIG_KEY = "autonomy_config";
const META_PROCESSED_KEYS = "autonomy_processed_external";

interface PersistedAutonomyState {
  enabled: boolean;
  dailyMaxProposals: number;
  quietHoursOnly: boolean;
  proposalDate: string;
  todayProposalCount: number;
  lastPatrolAt?: string;
}

export interface AutonomyPatrolProject {
  readonly projectId: string;
  readonly workspaceRoot: string;
}

export interface AutonomyPatrolResult {
  readonly ran: boolean;
  readonly skippedReason?: string;
  readonly launchedChannels: readonly {
    readonly roomId: string;
    readonly title: string;
    readonly origin: TeamRoomOrigin;
    readonly sourceKey: string;
  }[];
  readonly config: TeamAutonomyConfig;
}

export interface AutonomyEngine {
  getConfig(now?: Date): TeamAutonomyConfig;
  updateConfig(patch: Partial<Pick<TeamAutonomyConfig, "enabled" | "dailyMaxProposals" | "quietHoursOnly">>): TeamAutonomyConfig;
  isQuietHours(now?: Date): boolean;
  hasBudget(now?: Date): { ok: boolean; reason?: string };
  runPatrol(opts?: { readonly force?: boolean; readonly projectId?: string; readonly now?: Date }): Promise<AutonomyPatrolResult>;
}

function dateKey(now: Date): string {
  return now.toISOString().slice(0, 10);
}

export function createAutonomyEngine(options: {
  readonly store: TeamsStore;
  readonly gh: GhBridge;
  readonly listProjects: () => readonly AutonomyPatrolProject[];
  readonly launchChannel: (input: {
    readonly title: string;
    readonly goal: string;
    readonly projectId?: string;
    readonly origin: TeamRoomOrigin;
    readonly proposerId?: string;
    readonly memberIds?: readonly string[];
  }) => Promise<TeamRoomRecord>;
  readonly evaluateHotspotProposal?: (input: {
    readonly projectName: string;
    readonly hotspots: readonly string[];
    readonly culture: string;
  }) => Promise<{ title: string; goal: string } | undefined>;
  readonly onChanged?: () => void;
}): AutonomyEngine {
  function readState(now = new Date()): PersistedAutonomyState {
    const today = dateKey(now);
    const raw = options.store.getMeta(META_CONFIG_KEY);
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as Partial<PersistedAutonomyState>;
        const sameDay = parsed.proposalDate === today;
        return {
          enabled: parsed.enabled === true,
          dailyMaxProposals: typeof parsed.dailyMaxProposals === "number" && parsed.dailyMaxProposals >= 0
            ? Math.min(5, Math.floor(parsed.dailyMaxProposals))
            : 1,
          quietHoursOnly: parsed.quietHoursOnly === true,
          proposalDate: today,
          todayProposalCount: sameDay && typeof parsed.todayProposalCount === "number" ? parsed.todayProposalCount : 0,
          ...(parsed.lastPatrolAt ? { lastPatrolAt: parsed.lastPatrolAt } : {}),
        };
      } catch {
        // Fall through to defaults.
      }
    }
    return {
      enabled: false,
      dailyMaxProposals: 1,
      quietHoursOnly: false,
      proposalDate: today,
      todayProposalCount: 0,
    };
  }

  function saveState(state: PersistedAutonomyState): void {
    options.store.setMeta(META_CONFIG_KEY, JSON.stringify(state));
    options.onChanged?.();
  }

  function readProcessedKeys(): Set<string> {
    const raw = options.store.getMeta(META_PROCESSED_KEYS);
    if (!raw) return new Set();
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? new Set(parsed.filter((item): item is string => typeof item === "string")) : new Set();
    } catch {
      return new Set();
    }
  }

  function saveProcessedKeys(keys: Set<string>): void {
    const capped = [...keys].slice(-200);
    options.store.setMeta(META_PROCESSED_KEYS, JSON.stringify(capped));
  }

  function toPublicConfig(state: PersistedAutonomyState): TeamAutonomyConfig {
    return {
      enabled: state.enabled,
      dailyMaxProposals: state.dailyMaxProposals,
      quietHoursOnly: state.quietHoursOnly,
      todayProposalCount: state.todayProposalCount,
      ...(state.lastPatrolAt ? { lastPatrolAt: state.lastPatrolAt } : {}),
    };
  }

  function isQuietHours(now = new Date()): boolean {
    const hour = now.getHours();
    return hour >= 22 || hour < 8;
  }

  function hasBudget(now = new Date()): { ok: boolean; reason?: string } {
    const state = readState(now);
    if (!state.enabled) return { ok: false, reason: "autonomy_disabled" };
    if (state.quietHoursOnly && !isQuietHours(now)) return { ok: false, reason: "outside_quiet_hours" };
    if (state.todayProposalCount >= state.dailyMaxProposals) return { ok: false, reason: "daily_quota_reached" };
    return { ok: true };
  }

  async function scanGitHotspots(cwd: string): Promise<string[]> {
    const log = await runGit(cwd, ["log", "-n", "12", "--name-only", "--pretty=format:"]);
    if (log.exitCode !== 0 || !log.stdout.trim()) return [];
    const counts = new Map<string, number>();
    for (const line of log.stdout.split(/\r?\n/)) {
      const file = line.trim();
      if (!file || file.startsWith(".")) continue;
      counts.set(file, (counts.get(file) ?? 0) + 1);
    }
    return [...counts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 6)
      .map(([file, count]) => `${file} (${count} commits)`);
  }

  const engine: AutonomyEngine = {
    getConfig(now) {
      return toPublicConfig(readState(now));
    },

    updateConfig(patch) {
      const current = readState();
      const next: PersistedAutonomyState = {
        ...current,
        ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
        ...(patch.dailyMaxProposals !== undefined
          ? { dailyMaxProposals: Math.max(0, Math.min(5, Math.floor(patch.dailyMaxProposals))) }
          : {}),
        ...(patch.quietHoursOnly !== undefined ? { quietHoursOnly: patch.quietHoursOnly } : {}),
      };
      saveState(next);
      return toPublicConfig(next);
    },

    isQuietHours,
    hasBudget,

    async runPatrol(opts) {
      const now = opts?.now ?? new Date();
      const state = readState(now);
      // Recover quota if a process stopped after creating a room but before saving config.
      const receiptsToday = options.store.listRooms({ kind: "channel", limit: -1 }).filter(room =>
        room.origin !== "user" && room.createdAt.slice(0, 10) === dateKey(now)).length;
      state.todayProposalCount = Math.max(state.todayProposalCount, receiptsToday);
      if (!opts?.force) {
        const budget = state.todayProposalCount >= state.dailyMaxProposals
          ? { ok: false, reason: "daily_quota_reached" }
          : hasBudget(now);
        if (!budget.ok) {
          return {
            ran: false,
            skippedReason: budget.reason,
            launchedChannels: [],
            config: toPublicConfig(state),
          };
        }
      }

      const projects = options.listProjects().filter(p => !opts?.projectId || p.projectId === opts.projectId);
      if (projects.length === 0) {
        return {
          ran: false,
          skippedReason: "no_registered_projects",
          launchedChannels: [],
          config: toPublicConfig(state),
        };
      }

      const processed = readProcessedKeys();
      const launched: { roomId: string; title: string; origin: TeamRoomOrigin; sourceKey: string }[] = [];
      let remaining = opts?.force
        ? Math.max(1, state.dailyMaxProposals - state.todayProposalCount)
        : Math.max(0, state.dailyMaxProposals - state.todayProposalCount);

      function recordLaunch(room: TeamRoomRecord, key: string): void {
        launched.push({ roomId: room.id, title: room.title, origin: room.origin, sourceKey: key });
        remaining--;
        state.todayProposalCount++;
        state.lastPatrolAt = now.toISOString();
        saveProcessedKeys(processed);
        saveState({ ...readState(now), todayProposalCount: state.todayProposalCount, lastPatrolAt: state.lastPatrolAt });
      }

      for (const proj of projects) {
        if (remaining <= 0) break;
        const projName = basename(proj.workspaceRoot);
        const ghReady = await options.gh.isAvailable(proj.workspaceRoot).catch(() => false);
        const repo = ghReady ? await options.gh.detectRepo(proj.workspaceRoot).catch(() => undefined) : undefined;

        // 1) External GitHub Bug Issues -> Auto-rescue channel
        if (ghReady && repo && options.gh.listOpenBugIssues && remaining > 0) {
          const issues = await options.gh.listOpenBugIssues(proj.workspaceRoot, 5).catch(() => []);
          for (const issue of issues) {
            if (remaining <= 0) break;
            const key = `issue:${repo}#${issue.number}`;
            if (processed.has(key)) continue;
            processed.add(key);
            const room = await options.launchChannel({
              title: `修复 Bug #${issue.number}: ${issue.title.slice(0, 48)}`,
              goal: `外部 GitHub Bug Issue #${issue.number}（${issue.url}）：\n${issue.body.slice(0, 1200) || issue.title}\n请先复现定位根因，在隔离分支完成最小修复并补回归测试，提 PR 关联 Closes #${issue.number}。`,
              projectId: proj.projectId,
              origin: "external_event",
              proposerId: "qa",
            });
            recordLaunch(room, key);
          }
        }

        // Keep distinct failures pending while one CI repair occupies this project.
        if (ghReady && repo && options.gh.listFailedCiRuns && remaining > 0) {
          const observed = await options.gh.listFailedCiRuns(proj.workspaceRoot, 3).catch(() => []);
          const runs = rememberCiRuns(options.store, proj.projectId, repo, observed);
          for (const run of runs) {
            if (remaining <= 0) break;
            const key = `ci:${repo}#${run.id}`;
            // Reuse exact-event receipts without fetching old logs again.
            if (findCiWork(options.store, proj.projectId, repo, run, ciFingerprint(repo, run)).duplicate) continue;
            const log = await options.gh.getFailedCiLog?.(proj.workspaceRoot, run.id, run.attempt).catch(() => undefined);
            const fingerprint = ciFingerprint(repo, run, log);
            const work = findCiWork(options.store, proj.projectId, repo, run, fingerprint);
            const marker = ciSourceMarker(repo, run.id, fingerprint, run.attempt);
            if (work.duplicate) {
              if (!work.duplicate.goal?.includes(marker)) {
                options.store.updateRoom(work.duplicate.id, { goal: `${work.duplicate.goal ?? ""}\n${marker}` });
              }
              continue;
            }
            if (work.busy) continue;
            const room = await options.launchChannel({
              title: `急救 CI: ${run.workflowName.slice(0, 40)}`,
              goal: `检测到分支 \`${run.headBranch}\` 的 CI 失败（${run.title}，${run.url}）。请定位失败原因、在隔离分支完成修复并确认本地测试全绿后提交 PR。\n${marker}`,
              projectId: proj.projectId,
              origin: "external_event",
              proposerId: "qa",
            });
            recordLaunch(room, key);
          }
        }

        // 3) Employee Self-Driven Proposal based on recent git hotspots + culture.md filter
        if (remaining > 0 && options.evaluateHotspotProposal) {
          const hotspots = await scanGitHotspots(proj.workspaceRoot);
          if (hotspots.length > 0) {
            const culture = options.store.readCulture();
            const proposal = await options.evaluateHotspotProposal({
              projectName: projName,
              hotspots,
              culture,
            }).catch(() => undefined);
            if (proposal?.title && proposal?.goal) {
              const key = `proposal:${proj.projectId}:${dateKey(now)}:${proposal.title.slice(0, 32)}`;
              if (!processed.has(key)) {
                processed.add(key);
                const room = await options.launchChannel({
                  title: proposal.title.slice(0, 64),
                  goal: proposal.goal,
                  projectId: proj.projectId,
                  origin: "employee_proposal",
                  proposerId: "pm",
                });
                recordLaunch(room, key);
              }
            }
          }
        }
      }

      saveProcessedKeys(processed);
      const nextState: PersistedAutonomyState = {
        ...readState(now),
        todayProposalCount: state.todayProposalCount,
        lastPatrolAt: now.toISOString(),
      };
      saveState(nextState);

      return {
        ran: true,
        launchedChannels: launched,
        config: toPublicConfig(nextState),
      };
    },
  };
  return {
    ...engine,
    runPatrol: opts => serializePatrol(options.store, () => engine.getConfig(opts?.now), () => engine.runPatrol(opts)),
  };
}
