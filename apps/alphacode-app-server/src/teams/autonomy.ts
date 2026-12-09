import { basename } from "node:path";
import { runGit } from "../personal/worktree";
import type { TeamAutonomyConfig, TeamChannelMode, TeamEmployeeRecord, TeamRoomOrigin, TeamRoomRecord } from "./contracts";
import type { GhBridge } from "./gh-bridge";
import type { TeamsStore } from "./store";

const META_CONFIG_KEY = "autonomy_config";
const META_PROCESSED_KEYS = "autonomy_processed_external";
const META_SCOUT_INDEX = "autonomy_scout_index";

interface PersistedAutonomyState {
  enabled: boolean;
  dailyMaxProposals: number;
  quietHoursOnly: boolean;
  projectIds?: string[];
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
    readonly proposerId?: string;
    readonly proposerName?: string;
  }[];
  readonly config: TeamAutonomyConfig;
}

export interface AutonomyEngine {
  getConfig(now?: Date): TeamAutonomyConfig;
  updateConfig(patch: Partial<Pick<TeamAutonomyConfig, "enabled" | "dailyMaxProposals" | "quietHoursOnly" | "projectIds">>): TeamAutonomyConfig;
  isQuietHours(now?: Date): boolean;
  hasBudget(now?: Date): { ok: boolean; reason?: string };
  runPatrol(opts?: {
    readonly force?: boolean;
    readonly projectId?: string;
    readonly preferIdea?: boolean;
    readonly now?: Date;
  }): Promise<AutonomyPatrolResult>;
}

function dateKey(now: Date): string {
  return now.toISOString().slice(0, 10);
}

function normalizeIdeaTitle(title: string): string {
  return title.toLowerCase().replace(/[\s\-_—:：,，.。!?！？'"`~()（）[\]【】]+/g, "");
}

export function createAutonomyEngine(options: {
  readonly store: TeamsStore;
  readonly gh: GhBridge;
  readonly listProjects: () => readonly AutonomyPatrolProject[];
  readonly launchChannel: (input: {
    readonly title: string;
    readonly goal: string;
    readonly projectId?: string;
    readonly mode?: TeamChannelMode;
    readonly origin: TeamRoomOrigin;
    readonly proposerId?: string;
    readonly memberIds?: readonly string[];
  }) => Promise<TeamRoomRecord>;
  readonly evaluateHotspotProposal?: (input: {
    readonly projectId: string;
    readonly projectName: string;
    readonly workspaceRoot: string;
    readonly scout: TeamEmployeeRecord;
    readonly hotspots: readonly string[];
    readonly recentCommits: readonly string[];
    readonly existingChannelTitles: readonly string[];
    readonly culture: string;
  }) => Promise<{ title: string; goal: string; mode?: TeamChannelMode; memberIds?: readonly string[] } | undefined>;
  readonly onProactiveChannelLaunched?: (input: { readonly room: TeamRoomRecord; readonly scout: TeamEmployeeRecord }) => void;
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
            : 2,
          quietHoursOnly: parsed.quietHoursOnly === true,
          ...(Array.isArray(parsed.projectIds)
            ? { projectIds: parsed.projectIds.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map(s => s.trim()) }
            : {}),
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
      dailyMaxProposals: 2,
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
      ...(state.projectIds && state.projectIds.length > 0 ? { projectIds: state.projectIds } : {}),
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
    const log = await runGit(cwd, ["log", "-n", "20", "--name-only", "--pretty=format:"]);
    if (log.exitCode !== 0 || !log.stdout.trim()) return [];
    const counts = new Map<string, number>();
    for (const line of log.stdout.split(/\r?\n/)) {
      const file = line.trim();
      if (!file || file.startsWith(".")) continue;
      counts.set(file, (counts.get(file) ?? 0) + 1);
    }
    return [...counts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8)
      .map(([file, count]) => `${file} (${count} commits)`);
  }

  async function scanRecentCommits(cwd: string): Promise<string[]> {
    const log = await runGit(cwd, ["log", "-n", "10", "--pretty=format:%s"]);
    if (log.exitCode !== 0 || !log.stdout.trim()) return [];
    return log.stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean).slice(0, 10);
  }

  function pickNextScout(): TeamEmployeeRecord | undefined {
    const eligible = options.store.listEmployees().filter(e => !e.isHr && e.status === "active");
    if (eligible.length === 0) return undefined;
    const rawIdx = Number(options.store.getMeta(META_SCOUT_INDEX) ?? "0");
    const idx = Number.isFinite(rawIdx) && rawIdx >= 0 ? Math.floor(rawIdx) % eligible.length : 0;
    const chosen = eligible[idx];
    options.store.setMeta(META_SCOUT_INDEX, String((idx + 1) % eligible.length));
    return chosen;
  }

  return {
    getConfig(now) {
      return toPublicConfig(readState(now));
    },

    updateConfig(patch) {
      const current = readState();
      const nextProjectIds = patch.projectIds !== undefined
        ? patch.projectIds.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map(s => s.trim())
        : current.projectIds;
      const next: PersistedAutonomyState = {
        ...current,
        ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
        ...(patch.dailyMaxProposals !== undefined
          ? { dailyMaxProposals: Math.max(0, Math.min(5, Math.floor(patch.dailyMaxProposals))) }
          : {}),
        ...(patch.quietHoursOnly !== undefined ? { quietHoursOnly: patch.quietHoursOnly } : {}),
        ...(nextProjectIds && nextProjectIds.length > 0 ? { projectIds: nextProjectIds } : { projectIds: undefined }),
      };
      saveState(next);
      return toPublicConfig(next);
    },

    isQuietHours,
    hasBudget,

    async runPatrol(opts) {
      const now = opts?.now ?? new Date();
      const state = readState(now);
      if (!opts?.force) {
        const budget = hasBudget(now);
        if (!budget.ok) {
          return {
            ran: false,
            skippedReason: budget.reason,
            launchedChannels: [],
            config: toPublicConfig(state),
          };
        }
      }

      const allowList = state.projectIds && state.projectIds.length > 0
        ? new Set(state.projectIds.map(s => s.toLowerCase()))
        : undefined;
      const projects = options.listProjects().filter(p => {
        if (opts?.projectId) {
          return p.projectId === opts.projectId || basename(p.workspaceRoot).toLowerCase() === opts.projectId.toLowerCase();
        }
        if (allowList) {
          return allowList.has(p.projectId.toLowerCase()) || allowList.has(basename(p.workspaceRoot).toLowerCase());
        }
        return true;
      });
      if (projects.length === 0) {
        return {
          ran: false,
          skippedReason: "no_registered_projects",
          launchedChannels: [],
          config: toPublicConfig(state),
        };
      }

      const processed = readProcessedKeys();
      const launched: {
        roomId: string;
        title: string;
        origin: TeamRoomOrigin;
        sourceKey: string;
        proposerId?: string;
        proposerName?: string;
      }[] = [];
      let remaining = opts?.force
        ? Math.max(1, state.dailyMaxProposals - state.todayProposalCount)
        : Math.max(0, state.dailyMaxProposals - state.todayProposalCount);

      for (const proj of projects) {
        if (remaining <= 0) break;
        const projName = basename(proj.workspaceRoot);
        const ghReady = opts?.preferIdea ? false : await options.gh.isAvailable(proj.workspaceRoot).catch(() => false);
        const repo = ghReady ? await options.gh.detectRepo(proj.workspaceRoot).catch(() => undefined) : undefined;
        let externalBudget = remaining >= 2 ? remaining - 1 : remaining;

        // 1) External GitHub Bug Issues -> Auto-rescue channel (skip if already active or preferIdea)
        if (!opts?.preferIdea && ghReady && repo && options.gh.listOpenBugIssues && externalBudget > 0 && remaining > 0) {
          const issues = await options.gh.listOpenBugIssues(proj.workspaceRoot, 5).catch(() => []);
          const activeChannels = options.store.listRooms({ kind: "channel", activeOnly: true });
          for (const issue of issues) {
            if (externalBudget <= 0 || remaining <= 0) break;
            const key = `issue:${repo}#${issue.number}`;
            const alreadyActive = activeChannels.some(
              ch => ch.projectId === proj.projectId && (ch.ghIssueNumber === issue.number || ch.title.includes(`#${issue.number}:`)),
            );
            if (processed.has(key) || alreadyActive) continue;
            processed.add(key);
            const room = await options.launchChannel({
              title: `修复 Bug #${issue.number}: ${issue.title.slice(0, 48)}`,
              goal: `外部 GitHub Bug Issue #${issue.number}（${issue.url}）：\n${issue.body.slice(0, 1200) || issue.title}\n请先复现定位根因，在隔离分支完成最小修复并补回归测试，提 PR 关联 Closes #${issue.number}。`,
              projectId: proj.projectId,
              origin: "external_event",
              proposerId: "qa",
            });
            launched.push({ roomId: room.id, title: room.title, origin: "external_event", sourceKey: key, proposerId: "qa" });
            remaining--;
            externalBudget--;
          }
        }

        // 2) External GitHub Failed CI Runs -> Root-cause grouped auto-rescue channel
        if (!opts?.preferIdea && ghReady && repo && options.gh.listFailedCiRuns && externalBudget > 0 && remaining > 0) {
          const runs = await options.gh.listFailedCiRuns(proj.workspaceRoot, 5).catch(() => []);
          const activeChannels = options.store.listRooms({ kind: "channel", activeOnly: true });
          const seenRootsThisPatrol = new Map<string, string>(); // rootKey -> roomId
          for (const run of runs) {
            if (externalBudget <= 0 || remaining <= 0) break;
            const rootKey = `ci-root:${repo}:${run.workflowName.trim().toLowerCase()}:${run.headBranch.trim().toLowerCase()}`;
            const rootDayKey = `${rootKey}:${dateKey(now)}`;
            const runKey = `ci:${repo}#${run.id}`;

            if (seenRootsThisPatrol.has(rootKey)) {
              processed.add(runKey);
              continue;
            }

            // If an active channel for the same project + workflow/branch is already open, append signal instead of creating duplicate channels!
            const expectedTitle = `急救 CI: ${run.workflowName.slice(0, 40)}`;
            const existingActive = activeChannels.find(
              ch => ch.projectId === proj.projectId
                && (ch.title === expectedTitle || ch.goal?.includes(`分支 \`${run.headBranch}\` 的 CI 失败`)),
            );
            if (existingActive) {
              seenRootsThisPatrol.set(rootKey, existingActive.id);
              if (!processed.has(runKey)) {
                processed.add(runKey);
                options.store.appendMessage({
                  id: `${existingActive.id}-ci-${run.id}`,
                  roomId: existingActive.id,
                  authorKind: "system",
                  authorId: "system",
                  content: `归并同根因 CI 失败信号：\`${run.workflowName}\`（分支 \`${run.headBranch}\`，Run #${run.id}），已并入当前频道避免重复立项。`,
                  createdAt: new Date().toISOString(),
                });
                options.onChanged?.();
              }
              continue;
            }

            if (processed.has(rootDayKey) || processed.has(runKey)) continue;
            processed.add(rootDayKey);
            processed.add(runKey);
            const room = await options.launchChannel({
              title: expectedTitle,
              goal: `检测到分支 \`${run.headBranch}\` 的 CI 失败（${run.title}，${run.url}，Run #${run.id}）。请先用 \`gh run view ${run.id} --log-failed\` 定位真实报错，在隔离分支完成最小修复并确认本地测试全绿后提交 PR。`,
              projectId: proj.projectId,
              origin: "external_event",
              proposerId: "qa",
            });
            seenRootsThisPatrol.set(rootKey, room.id);
            launched.push({ roomId: room.id, title: room.title, origin: "external_event", sourceKey: rootKey, proposerId: "qa" });
            remaining--;
            externalBudget--;
          }
        }

        // 3) Employee Self-Driven Proactive Idea Discovery (rotates across PM / Coder / QA / Specialists!)
        if (remaining > 0 && options.evaluateHotspotProposal) {
          const scout = pickNextScout();
          if (scout) {
            const [hotspots, recentCommits] = await Promise.all([
              scanGitHotspots(proj.workspaceRoot),
              scanRecentCommits(proj.workspaceRoot),
            ]);
            const existingRooms = options.store.listRooms({ kind: "channel", limit: 30 });
            const existingChannelTitles = existingRooms.map(r => r.title);
            const normalizedExisting = new Set(existingChannelTitles.map(normalizeIdeaTitle).filter(Boolean));
            const culture = options.store.readCulture();

            const proposal = await options.evaluateHotspotProposal({
              projectId: proj.projectId,
              projectName: projName,
              workspaceRoot: proj.workspaceRoot,
              scout,
              hotspots,
              recentCommits,
              existingChannelTitles,
              culture,
            }).catch(() => undefined);

            if (proposal?.title && proposal?.goal) {
              const cleanTitle = proposal.title.trim().slice(0, 64);
              const normTitle = normalizeIdeaTitle(cleanTitle);
              const key = `proposal:${proj.projectId}:${dateKey(now)}:${normTitle.slice(0, 32)}`;
              const isDuplicate = !normTitle || processed.has(key) || normalizedExisting.has(normTitle);
              if (!isDuplicate) {
                processed.add(key);
                const defaultMembers = ["pm", "coder", "qa"].filter(id => Boolean(options.store.getEmployee(id)));
                const memberIds = [...new Set([...(proposal.memberIds ?? defaultMembers), scout.id])];
                const room = await options.launchChannel({
                  title: cleanTitle,
                  goal: proposal.goal.trim(),
                  projectId: proj.projectId,
                  ...(proposal.mode ? { mode: proposal.mode } : {}),
                  origin: "employee_proposal",
                  proposerId: scout.id,
                  memberIds,
                });
                options.onProactiveChannelLaunched?.({ room, scout });
                launched.push({
                  roomId: room.id,
                  title: room.title,
                  origin: "employee_proposal",
                  sourceKey: key,
                  proposerId: scout.id,
                  proposerName: scout.name,
                });
                remaining--;
              }
            }
          }
        }
      }

      saveProcessedKeys(processed);
      const nextState: PersistedAutonomyState = {
        ...state,
        todayProposalCount: state.todayProposalCount + launched.length,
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
}
