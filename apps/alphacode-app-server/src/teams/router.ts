import type { AppConfig } from "../config";
import type { GlobalDefaults, ModelPreset } from "../global-config";
import type {
  TeamChannelBlackboard,
  TeamEmployeeRecord,
  TeamMessageRecord,
  TeamModelTier,
  TeamRoomRecord,
} from "./contracts";

const FAST_MODEL_RX = /(?:flash|mini|haiku|nano|lite|fast|instant|small)/i;
const REASONING_MODEL_RX = /(?:opus|o1|o3|o4|r1|pro|reason|thinking|max)/i;
const BROADCAST_ALL_RX = /(?:^|\s)@(?:everyone|all|所有人|全员|全体)(?=\s|$|[，。！？,.!?])/i;
const RESUME_LIFECYCLE_RX = /(?:继续推进|重新推进|按这个开干|开始实现|全面推进|重启流程|resume\s+channel|run\s+full\s+pipeline)/i;
const QUICK_QA_RX = /(?:解释一下|介绍一下|查一下|帮我看下|是什么|为什么|怎么用|如何工作|速览|快速回答|quick\s+question|explain\b|how\s+does\b|why\s+is\b|what\s+is\b)/i;
const PROPOSAL_ARTIFACT_RX = /(?:演进方案|技术方案|架构方案|设计文档|调研报告|方案评审|路线图|纯方案|\brfc\b|\bproposal\b|\broadmap\b|design\s+doc)/i;

export type TeamExecutionTopology = "direct_answer" | "parallel_research" | "build_verify" | "tournament_race";

export interface ChannelTopologyPlan {
  readonly topology: TeamExecutionTopology;
  readonly reason: string;
}

/**
 * Dynamically selects the lightest effective execution harness for a channel
 * (inspired by Anthropic's "A harness for every task"):
 * - `tournament_race`: dual isolated worktrees + blind QA judge
 * - `build_verify`: worktree implementation + adversarial QA loop
 * - `parallel_research`: multi-expert parallel fan-out + proposal.md + QA audit
 * - `direct_answer`: instant single/parallel Q&A without heavy spec/issue ceremony
 */
export function planChannelTopology(input: {
  readonly room: Pick<TeamRoomRecord, "title" | "goal" | "mode" | "worktreePath">;
  readonly deliveryKind: "doc" | "code";
  readonly members: readonly TeamEmployeeRecord[];
}): ChannelTopologyPlan {
  const nonHr = input.members.filter(m => !m.isHr);
  if (input.deliveryKind === "code") {
    if (input.room.mode === "race") {
      return { topology: "tournament_race", reason: "race_mode" };
    }
    return { topology: "build_verify", reason: "code_worktree" };
  }
  const text = `${input.room.title}\n${input.room.goal ?? ""}`;
  if (nonHr.length <= 1) {
    return { topology: "direct_answer", reason: "single_member_doc" };
  }
  if (QUICK_QA_RX.test(text) && !PROPOSAL_ARTIFACT_RX.test(text)) {
    return { topology: "direct_answer", reason: "quick_qa" };
  }
  return { topology: "parallel_research", reason: "multi_expert_doc" };
}

export interface TierResolvedConfig {
  readonly config: AppConfig;
  readonly modelKey: string;
}

function pickCatalogModelForTier(
  models: readonly ModelPreset[],
  tier: TeamModelTier,
  defaultModelId: string,
): ModelPreset | undefined {
  if (models.length <= 1) return undefined;
  if (tier === "fast") {
    return models.find(m => FAST_MODEL_RX.test(m.id));
  }
  if (tier === "reasoning") {
    return models.find(m => REASONING_MODEL_RX.test(m.id) && !FAST_MODEL_RX.test(m.id));
  }
  return models.find(m => m.id === defaultModelId);
}

/**
 * Resolves the concrete AppConfig (modelId, reasoningEffort, maxOutputTokens) for an
 * employee's configured modelTier (`fast` | `coding` | `reasoning`), honoring explicit
 * user profiles first, then same-provider catalog presets, and gracefully falling back
 * to reasoningEffort tuning when only a single model is configured.
 */
export function resolveModelForTier(
  baseConfig: AppConfig,
  tier: TeamModelTier,
  defaults?: GlobalDefaults,
): TierResolvedConfig {
  const profile = defaults?.profiles?.[tier];
  if (profile?.modelId) {
    const next: AppConfig = {
      ...baseConfig,
      modelId: profile.modelId,
      ...(profile.reasoningEffort ? { reasoningEffort: profile.reasoningEffort } : {}),
      ...(profile.maxOutputTokens ? { maxOutputTokens: profile.maxOutputTokens } : {}),
      ...(profile.contextWindow ? { contextWindow: profile.contextWindow } : {}),
      ...(profile.baseURL ? { baseURL: profile.baseURL } : {}),
      ...(profile.apiKeyEnv ? { apiKeyEnv: profile.apiKeyEnv } : {}),
      ...(profile.noAuth !== undefined ? { noAuth: profile.noAuth } : {}),
    };
    return { config: next, modelKey: `${next.providerId ?? "default"}:${next.modelId}:${next.reasoningEffort ?? ""}` };
  }

  const providerCatalog = baseConfig.providerId
    ? defaults?.providers?.[baseConfig.providerId]?.models
    : defaults?.models;
  const catalogMatch = providerCatalog ? pickCatalogModelForTier(providerCatalog, tier, baseConfig.modelId) : undefined;

  const reasoningEffort = catalogMatch?.reasoningEffort
    ?? (tier === "fast"
      ? "low"
      : tier === "reasoning"
        ? "high"
        : baseConfig.reasoningEffort);

  const next: AppConfig = {
    ...baseConfig,
    ...(catalogMatch ? { modelId: catalogMatch.id } : {}),
    ...(catalogMatch?.maxOutputTokens ? { maxOutputTokens: catalogMatch.maxOutputTokens } : {}),
    ...(catalogMatch?.contextWindow ? { contextWindow: catalogMatch.contextWindow } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
  };

  return {
    config: next,
    modelKey: `${next.providerId ?? "default"}:${next.modelId}:${next.reasoningEffort ?? ""}`,
  };
}

export interface ParsedMentionResult {
  readonly broadcastAll: boolean;
  readonly targets: readonly TeamEmployeeRecord[];
  readonly newlyInvited: readonly TeamEmployeeRecord[];
}

export function parseChannelMentions(
  content: string,
  allActiveEmployees: readonly TeamEmployeeRecord[],
  roomMemberIds: readonly string[],
): ParsedMentionResult {
  const nonHrActive = allActiveEmployees.filter(e => !e.isHr && e.status === "active");
  const roomSet = new Set(roomMemberIds);
  const roomNonHr = nonHrActive.filter(e => roomSet.has(e.id));

  if (BROADCAST_ALL_RX.test(content)) {
    return {
      broadcastAll: true,
      targets: roomNonHr,
      newlyInvited: [],
    };
  }

  const lower = content.toLowerCase();
  const matched: TeamEmployeeRecord[] = [];
  const newlyInvited: TeamEmployeeRecord[] = [];
  for (const emp of nonHrActive) {
    const byName = content.includes(`@${emp.name}`);
    const byId = new RegExp(`(?:^|\\s)@${emp.id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=\\s|$|[，。！？,.!?])`, "i").test(lower);
    if (byName || byId) {
      matched.push(emp);
      if (!roomSet.has(emp.id)) newlyInvited.push(emp);
    }
  }

  return {
    broadcastAll: false,
    targets: matched,
    newlyInvited,
  };
}

export interface ChannelRouteDecision {
  readonly mode: "single" | "parallel" | "resume_lifecycle";
  readonly targets: readonly TeamEmployeeRecord[];
  readonly newlyInvited: readonly TeamEmployeeRecord[];
  readonly reason: string;
}

function heuristicRouteTargets(
  content: string,
  members: readonly TeamEmployeeRecord[],
  isDoc: boolean,
): TeamEmployeeRecord[] {
  const lower = content.toLowerCase();
  const scored: { emp: TeamEmployeeRecord; score: number }[] = [];

  for (const emp of members) {
    let score = 0;
    if (emp.id === "qa" && /(?:测试|单测|验收|复测|bug|回归|检查|边界|qa|test|verify)/i.test(lower)) score += 4;
    if (emp.id === "pm" && /(?:需求|方案|产品|交互|文案|拆解|范围|排期|spec|pm|roadmap)/i.test(lower)) score += 4;
    if (emp.id === "coder" && /(?:代码|实现|修复|重构|分支|pr|编译|报错|性能|fix|code|impl|diff)/i.test(lower)) score += 4;
    if (!emp.isCore) {
      const tokens = `${emp.role} ${emp.bio}`.toLowerCase().split(/[\s,，、/（）()·]+/).filter(t => t.length >= 2);
      if (tokens.some(tok => lower.includes(tok))) score += 5;
    }
    if (score > 0) scored.push({ emp, score });
  }

  const top = scored[0];
  if (top) {
    scored.sort((a, b) => b.score - a.score);
    const highest = scored[0]?.score ?? top.score;
    const peers = scored.filter(s => s.score >= highest - 1).slice(0, 3).map(s => s.emp);
    return peers;
  }

  if (isDoc) {
    const specialist = members.find(m => !m.isCore);
    if (specialist) return [specialist];
    const pm = members.find(m => m.id === "pm");
    if (pm) return [pm];
  }
  const coder = members.find(m => m.id === "coder");
  if (coder) return [coder];
  return members[0] ? [members[0]] : [];
}

/**
 * Fast-Brain group chat router (inspired by Grok Bot's Chief of Staff routing):
 * 1) Explicit `@everyone` -> parallel fan-out to all channel members
 * 2) Explicit `@Name` (1 or multiple!) -> direct or parallel fan-out + auto-invite
 * 3) Quoted reply -> target the quoted author
 * 4) Explicit resume phrase -> re-enter adaptive lifecycle
 * 5) Otherwise -> optional fast-model routing (strict timeout) with instant heuristic fallback
 */
export async function routeChannelMessage(input: {
  readonly room: TeamRoomRecord;
  readonly content: string;
  readonly isDoc: boolean;
  readonly quotedEmployee?: TeamEmployeeRecord;
  readonly allActiveEmployees: readonly TeamEmployeeRecord[];
  readonly roomMembers: readonly TeamEmployeeRecord[];
  readonly askFastRouter?: (prompt: string) => Promise<string | undefined>;
}): Promise<ChannelRouteDecision> {
  const nonHrMembers = input.roomMembers.filter(e => !e.isHr);
  const mentions = parseChannelMentions(input.content, input.allActiveEmployees, input.room.memberIds);

  if (mentions.broadcastAll) {
    return {
      mode: nonHrMembers.length > 1 ? "parallel" : "single",
      targets: nonHrMembers,
      newlyInvited: [],
      reason: "broadcast_all",
    };
  }

  if (mentions.targets.length > 0) {
    return {
      mode: mentions.targets.length > 1 ? "parallel" : "single",
      targets: mentions.targets,
      newlyInvited: mentions.newlyInvited,
      reason: "explicit_mention",
    };
  }

  if (input.quotedEmployee && !input.quotedEmployee.isHr) {
    return {
      mode: "single",
      targets: [input.quotedEmployee],
      newlyInvited: [],
      reason: "quoted_reply",
    };
  }

  if (RESUME_LIFECYCLE_RX.test(input.content) && input.room.status !== "running") {
    return {
      mode: "resume_lifecycle",
      targets: nonHrMembers,
      newlyInvited: [],
      reason: "resume_directive",
    };
  }

  if (nonHrMembers.length <= 1) {
    return {
      mode: "single",
      targets: nonHrMembers,
      newlyInvited: [],
      reason: "single_member",
    };
  }

  if (input.askFastRouter) {
    const rosterLines = nonHrMembers.map(m => `- ${m.id}: ${m.name}（${m.role}）— ${m.bio.slice(0, 80)}`).join("\n");
    const routerPrompt = [
      `你是群聊快脑路由器。根据老板在频道「${input.room.title}」发的消息，选择最合适的 1~2 位成员回复（多角度问题可并行）。`,
      `可选成员：\n${rosterLines}`,
      `老板消息：${input.content.slice(0, 600)}`,
      `仅输出一行严格 JSON：{"targets":["employeeId"],"parallel":false}`,
    ].join("\n");
    try {
      const raw = await Promise.race([
        input.askFastRouter(routerPrompt),
        new Promise<undefined>(resolve => setTimeout(() => resolve(undefined), 2500)),
      ]);
      const match = raw ? /\{[\s\S]*\}/.exec(raw) : null;
      if (match?.[0]) {
        const parsed = JSON.parse(match[0]) as { targets?: unknown; parallel?: boolean };
        if (Array.isArray(parsed.targets)) {
          const byId = new Map(nonHrMembers.map(m => [m.id, m]));
          const chosen = parsed.targets
            .filter((id): id is string => typeof id === "string" && byId.has(id))
            .map(id => byId.get(id))
            .filter((emp): emp is TeamEmployeeRecord => Boolean(emp))
            .slice(0, 3);
          if (chosen.length > 0) {
            return {
              mode: chosen.length > 1 && parsed.parallel !== false ? "parallel" : "single",
              targets: chosen,
              newlyInvited: [],
              reason: "fast_brain_router",
            };
          }
        }
      }
    } catch {
      // Fall through to deterministic heuristic routing.
    }
  }

  const heuristic = heuristicRouteTargets(input.content, nonHrMembers, input.isDoc);
  return {
    mode: heuristic.length > 1 ? "parallel" : "single",
    targets: heuristic,
    newlyInvited: [],
    reason: "heuristic",
  };
}

export function formatBlackboardSnapshot(blackboard?: TeamChannelBlackboard): string {
  if (!blackboard) return "";
  const lines: string[] = ["【频道共享黑板】"];
  if (blackboard.summary) lines.push(`共识摘要：${blackboard.summary}`);
  if (blackboard.tasks.length > 0) {
    lines.push("任务清单：");
    for (const t of blackboard.tasks) {
      const icon = t.status === "done" ? "[x]" : t.status === "in_progress" ? "[~]" : t.status === "blocked" ? "[!]" : "[ ]";
      lines.push(`- ${icon} (${t.id}) ${t.title}${t.ownerId ? ` @${t.ownerId}` : ""}${t.note ? ` — ${t.note}` : ""}`);
    }
  }
  if (blackboard.decisions.length > 0) {
    lines.push(`已定决策：${blackboard.decisions.map(d => `「${d}」`).join("；")}`);
  }
  if (blackboard.keyFiles.length > 0) {
    lines.push(`关键文件：${blackboard.keyFiles.join(", ")}`);
  }
  return lines.join("\n");
}

/**
 * Formats incremental delta messages since `lastSeenMessageId` when reusing a warm
 * persistent employee session (maximizing Prompt Cache hits), or falls back to recent
 * room messages on the first cold turn.
 */
export function selectDeltaTranscript(input: {
  readonly messages: readonly TeamMessageRecord[];
  readonly lastSeenMessageId?: string;
  readonly reusedSession: boolean;
  readonly resolveAuthorName: (msg: TeamMessageRecord) => string;
  readonly maxColdMessages?: number;
  readonly maxCharsPerMessage?: number;
}): { readonly transcript: string; readonly latestMessageId?: string } {
  const all = input.messages;
  const latestMessageId = all.at(-1)?.id;
  const maxChars = input.maxCharsPerMessage ?? 800;

  let slice: readonly TeamMessageRecord[];
  if (input.reusedSession && input.lastSeenMessageId) {
    const idx = all.findIndex(m => m.id === input.lastSeenMessageId);
    slice = idx >= 0 ? all.slice(idx + 1) : all.slice(-(input.maxColdMessages ?? 8));
  } else {
    slice = all.slice(-(input.maxColdMessages ?? 12));
  }

  const transcript = slice
    .map(m => `${input.resolveAuthorName(m)}：${m.content.length > maxChars ? `${m.content.slice(0, maxChars)}…` : m.content}`)
    .join("\n\n");

  return { transcript, latestMessageId };
}
