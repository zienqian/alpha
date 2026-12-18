import type { JsonObject, Tool } from "@alpha/adk/core";
import type { CodingContext } from "@alpha/coding-agent";
import type {
  TeamApprovalActionKind,
  TeamBlackboardTask,
  TeamBlackboardTaskStatus,
  TeamChannelBlackboard,
  TeamChannelMode,
} from "./contracts";

export const NATIVE_TEAM_TOOL_NAMES = new Set<string>([
  "team_blackboard_update",
  "team_handoff",
  "team_ask_colleague",
  "team_invite_colleague",
  "team_publish_artifact",
  "team_request_approval",
  "team_propose_channel",
]);

export interface TeamHandoffRequest {
  readonly targetEmployeeIds: readonly string[];
  readonly brief: string;
  readonly parallel: boolean;
}

export interface NativeTeamToolsHandlers {
  readonly roomKind: "channel" | "dm";
  readonly canPropose: boolean;
  readonly getBlackboard?: () => TeamChannelBlackboard | undefined;
  readonly updateBlackboard?: (patch: {
    readonly summary?: string;
    readonly upsertTasks?: readonly TeamBlackboardTask[];
    readonly addDecisions?: readonly string[];
    readonly addKeyFiles?: readonly string[];
  }) => TeamChannelBlackboard;
  readonly handoff?: (req: TeamHandoffRequest) => Promise<string> | string;
  readonly askColleague?: (employeeId: string, question: string) => Promise<string>;
  readonly inviteColleague?: (employeeId: string) => Promise<string> | string;
  readonly publishArtifact?: (input: {
    readonly title: string;
    readonly content: string;
    readonly summary?: string;
  }) => Promise<string> | string;
  readonly requestApproval?: (input: {
    readonly actionKind: TeamApprovalActionKind;
    readonly title: string;
    readonly detail: string;
    readonly command?: string;
  }, signal: AbortSignal) => Promise<{ readonly approved: boolean; readonly note?: string }>;
  readonly proposeChannel?: (input: {
    readonly title: string;
    readonly goal: string;
    readonly projectId?: string;
    readonly memberIds?: readonly string[];
    readonly mode?: TeamChannelMode;
  }) => Promise<string>;
}

function asStr(value: unknown, maxLen = 4000): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, maxLen) : undefined;
}

function asStringList(value: unknown, maxItems = 12, maxLen = 240): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    const s = asStr(item, maxLen);
    if (s) out.push(s);
    if (out.length >= maxItems) break;
  }
  return out;
}

function normalizeTaskStatus(raw: unknown): TeamBlackboardTaskStatus {
  if (raw === "in_progress" || raw === "done" || raw === "blocked") return raw;
  return "pending";
}

export function mergeBlackboardPatch(
  current: TeamChannelBlackboard | undefined,
  patch: {
    readonly summary?: string;
    readonly upsertTasks?: readonly TeamBlackboardTask[];
    readonly addDecisions?: readonly string[];
    readonly addKeyFiles?: readonly string[];
  },
  nowIso = new Date().toISOString(),
): TeamChannelBlackboard {
  const tasks = new Map<string, TeamBlackboardTask>();
  for (const existing of current?.tasks ?? []) tasks.set(existing.id, existing);
  for (const incoming of patch.upsertTasks ?? []) {
    const prev = tasks.get(incoming.id);
    tasks.set(incoming.id, {
      id: incoming.id,
      title: incoming.title || prev?.title || incoming.id,
      status: incoming.status,
      ...(incoming.ownerId ?? prev?.ownerId ? { ownerId: incoming.ownerId ?? prev?.ownerId } : {}),
      ...(incoming.note ?? prev?.note ? { note: incoming.note ?? prev?.note } : {}),
    });
  }

  const decisions = [...(current?.decisions ?? [])];
  for (const d of patch.addDecisions ?? []) {
    if (!decisions.includes(d)) decisions.push(d);
  }

  const keyFiles = [...(current?.keyFiles ?? [])];
  for (const f of patch.addKeyFiles ?? []) {
    if (!keyFiles.includes(f)) keyFiles.push(f);
  }

  return {
    ...(patch.summary ?? current?.summary ? { summary: patch.summary ?? current?.summary } : {}),
    tasks: [...tasks.values()].slice(0, 20),
    decisions: decisions.slice(-16),
    keyFiles: keyFiles.slice(-24),
    updatedAt: nowIso,
  };
}

/**
 * First-class structured collaboration tools for Team employees.
 * Designed around Anthropic's "Seeing like an agent" principles:
 * single responsibility, crisp schemas, zero shell-escaping friction,
 * and recoverable structured outputs.
 */
export function createNativeTeamTools(
  handlers: NativeTeamToolsHandlers,
): readonly Tool<CodingContext<undefined>>[] {
  const tools: Tool<CodingContext<undefined>>[] = [];

  if (handlers.roomKind === "channel" && handlers.updateBlackboard) {
    const updateBlackboard = handlers.updateBlackboard;
    tools.push({
      info: {
        name: "team_blackboard_update",
        description: "更新当前频道的共享黑板（任务清单、核心决策、关键文件路径与共识摘要），让所有同事实时共享状态，避免重复翻代码。",
        effect: "write",
        inputSchema: {
          type: "object",
          properties: {
            summary: { type: "string", description: "当前阶段一句话共识摘要" },
            tasks: {
              type: "array",
              description: "新增或按 id 更新的任务项",
              items: {
                type: "object",
                properties: {
                  id: { type: "string", description: "简短任务标识，如 t1、spec、impl、qa" },
                  title: { type: "string", description: "任务标题" },
                  ownerId: { type: "string", description: "负责人 employeeId（可选）" },
                  status: { type: "string", enum: ["pending", "in_progress", "done", "blocked"] },
                  note: { type: "string", description: "简短进展或阻塞说明（可选）" },
                },
                required: ["id", "title", "status"],
                additionalProperties: false,
              },
            },
            decisions: {
              type: "array",
              items: { type: "string" },
              description: "追加的关键技术/产品决策",
            },
            keyFiles: {
              type: "array",
              items: { type: "string" },
              description: "追加的关键真实文件路径",
            },
          },
          additionalProperties: false,
        },
      },
      prepare(raw) {
        const args = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as JsonObject;
        const summary = asStr(args.summary, 400);
        const rawTasks = Array.isArray(args.tasks) ? args.tasks : [];
        const upsertTasks: TeamBlackboardTask[] = [];
        for (const item of rawTasks) {
          if (!item || typeof item !== "object" || Array.isArray(item)) continue;
          const rec = item as JsonObject;
          const id = asStr(rec.id, 48);
          const title = asStr(rec.title, 160);
          if (!id || !title) continue;
          const ownerId = asStr(rec.ownerId, 64);
          const note = asStr(rec.note, 240);
          upsertTasks.push({
            id,
            title,
            status: normalizeTaskStatus(rec.status),
            ...(ownerId ? { ownerId } : {}),
            ...(note ? { note } : {}),
          });
        }
        const addDecisions = asStringList(args.decisions, 8, 240);
        const addKeyFiles = asStringList(args.keyFiles, 12, 240);
        return {
          arguments: args,
          async execute() {
            const next = updateBlackboard({
              ...(summary ? { summary } : {}),
              ...(upsertTasks.length > 0 ? { upsertTasks } : {}),
              ...(addDecisions.length > 0 ? { addDecisions } : {}),
              ...(addKeyFiles.length > 0 ? { addKeyFiles } : {}),
            });
            return JSON.stringify({ ok: true, blackboard: next });
          },
        };
      },
    });
  }

  if (handlers.roomKind === "channel" && handlers.handoff) {
    const handoff = handlers.handoff;
    tools.push({
      info: {
        name: "team_handoff",
        description: "将下一阶段工作正式交接给 1 位或多位同事（可并行），附带清晰的交接简报与验收期望。调度器会在你本轮结束后自动唤醒接棒同事。",
        effect: "write",
        inputSchema: {
          type: "object",
          properties: {
            targetEmployeeIds: {
              type: "array",
              items: { type: "string" },
              description: "接棒同事的 employeeId 列表（如 [\"coder\"] 或 [\"coder\", \"qa\"]）",
            },
            brief: { type: "string", description: "清晰具体的交接说明、边界约束或期望产出" },
            parallel: { type: "boolean", description: "有多位接棒同事时是否并行执行（默认 true）" },
          },
          required: ["targetEmployeeIds", "brief"],
          additionalProperties: false,
        },
      },
      prepare(raw) {
        const args = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as JsonObject;
        const targetEmployeeIds = asStringList(args.targetEmployeeIds, 6, 64);
        const brief = asStr(args.brief, 2000);
        const parallel = args.parallel !== false;
        return {
          arguments: args,
          async execute() {
            if (targetEmployeeIds.length === 0 || !brief) {
              return JSON.stringify({ ok: false, error: "需要提供非空的 targetEmployeeIds 和 brief。" });
            }
            const message = await handoff({ targetEmployeeIds, brief, parallel });
            return JSON.stringify({ ok: true, message, targetEmployeeIds, parallel });
          },
        };
      },
    });
  }

  if (handlers.roomKind === "channel" && handlers.askColleague) {
    const askColleague = handlers.askColleague;
    tools.push({
      info: {
        name: "team_ask_colleague",
        description: "向团队内某位同事快速核实 1 个具体问题（会在频道折叠为私下小窗记录，不打断主对话流）。",
        effect: "read",
        inputSchema: {
          type: "object",
          properties: {
            employeeId: { type: "string", description: "同事的 employeeId，如 pm、coder、qa" },
            question: { type: "string", description: "具体、有上下文的问题" },
          },
          required: ["employeeId", "question"],
          additionalProperties: false,
        },
      },
      prepare(raw) {
        const args = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as JsonObject;
        const employeeId = asStr(args.employeeId, 64);
        const question = asStr(args.question, 1000);
        return {
          arguments: args,
          async execute() {
            if (!employeeId || !question) {
              return JSON.stringify({ ok: false, error: "缺少 employeeId 或 question。" });
            }
            const reply = await askColleague(employeeId, question);
            return reply;
          },
        };
      },
    });
  }

  if (handlers.roomKind === "channel" && handlers.inviteColleague) {
    const inviteColleague = handlers.inviteColleague;
    tools.push({
      info: {
        name: "team_invite_colleague",
        description: "邀请团队花名册里的某位专家加入当前频道共同协作。",
        effect: "write",
        inputSchema: {
          type: "object",
          properties: {
            employeeId: { type: "string", description: "要邀请的同事 employeeId" },
          },
          required: ["employeeId"],
          additionalProperties: false,
        },
      },
      prepare(raw) {
        const args = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as JsonObject;
        const employeeId = asStr(args.employeeId, 64);
        return {
          arguments: args,
          async execute() {
            if (!employeeId) return JSON.stringify({ ok: false, error: "缺少 employeeId。" });
            const message = await inviteColleague(employeeId);
            return JSON.stringify({ ok: true, message });
          },
        };
      },
    });
  }

  if (handlers.roomKind === "channel" && handlers.publishArtifact) {
    const publishArtifact = handlers.publishArtifact;
    tools.push({
      info: {
        name: "team_publish_artifact",
        description: "将结构化文档（设计方案、调研报告、评审清单等）发布到频道右侧「产物」栏，方便老板随时展开阅读。",
        effect: "write",
        inputSchema: {
          type: "object",
          properties: {
            title: { type: "string", description: "产物文件名，如 architecture-rfc.md" },
            content: { type: "string", description: "Markdown 正文内容" },
            summary: { type: "string", description: "简短摘要（显示在产物卡片副标题）" },
          },
          required: ["title", "content"],
          additionalProperties: false,
        },
      },
      prepare(raw) {
        const args = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as JsonObject;
        const title = asStr(args.title, 120);
        const content = asStr(args.content, 60_000);
        const summary = asStr(args.summary, 160);
        return {
          arguments: args,
          async execute() {
            if (!title || !content) return JSON.stringify({ ok: false, error: "缺少 title 或 content。" });
            const message = await publishArtifact({ title, content, ...(summary ? { summary } : {}) });
            return JSON.stringify({ ok: true, message });
          },
        };
      },
    });
  }

  if (handlers.roomKind === "channel" && handlers.requestApproval) {
    const requestApproval = handlers.requestApproval;
    tools.push({
      info: {
        name: "team_request_approval",
        description: "在执行不可逆或高风险外部动作（如生产变更、破坏性重构、外部发布、重大方向拍板）前，在频道中弹出内联审批卡片等待老板确认。",
        effect: "write",
        inputSchema: {
          type: "object",
          properties: {
            actionKind: { type: "string", enum: ["command", "git_push", "pr_merge", "external", "decision"] },
            title: { type: "string", description: "简短明确的审批标题" },
            detail: { type: "string", description: "影响范围、风险说明与推荐选项" },
            command: { type: "string", description: "待执行命令（如适用）" },
          },
          required: ["title", "detail"],
          additionalProperties: false,
        },
      },
      prepare(raw) {
        const args = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as JsonObject;
        const title = asStr(args.title, 160);
        const detail = asStr(args.detail, 2000);
        const command = asStr(args.command, 500);
        const rawKind = args.actionKind;
        const actionKind: TeamApprovalActionKind =
          rawKind === "command" || rawKind === "git_push" || rawKind === "pr_merge" || rawKind === "external"
            ? rawKind
            : "decision";
        return {
          arguments: args,
          async execute(ctx) {
            if (!title || !detail) return JSON.stringify({ ok: false, error: "缺少 title 或 detail。" });
            const res = await requestApproval({ actionKind, title, detail, ...(command ? { command } : {}) }, ctx.signal);
            return JSON.stringify({ ok: true, approved: res.approved, ...(res.note ? { note: res.note } : {}) });
          },
        };
      },
    });
  }

  if (handlers.roomKind === "dm" && handlers.canPropose && handlers.proposeChannel) {
    const proposeChannel = handlers.proposeChannel;
    tools.push({
      info: {
        name: "team_propose_channel",
        description: "正式拉起一个新的项目协作频道并召集相关同事立即推进。",
        effect: "write",
        inputSchema: {
          type: "object",
          properties: {
            title: { type: "string", description: "简短频道标题（6~30字）" },
            goal: { type: "string", description: "清晰目标、现状证据与验收标准" },
            projectId: { type: "string", description: "关联项目 projectId（可选）" },
            memberIds: { type: "array", items: { type: "string" }, description: "拉入频道的同事 id 列表（可选）" },
            mode: { type: "string", enum: ["standard", "race"], description: "协作模式：standard 或双路径赛马 race" },
          },
          required: ["title", "goal"],
          additionalProperties: false,
        },
      },
      prepare(raw) {
        const args = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as JsonObject;
        const title = asStr(args.title, 120);
        const goal = asStr(args.goal, 4000);
        const projectId = asStr(args.projectId, 160);
        const memberIds = asStringList(args.memberIds, 8, 64);
        const mode: TeamChannelMode = args.mode === "race" ? "race" : "standard";
        return {
          arguments: args,
          async execute() {
            if (!title || !goal) return JSON.stringify({ ok: false, error: "缺少 title 或 goal。" });
            return proposeChannel({
              title,
              goal,
              ...(projectId ? { projectId } : {}),
              ...(memberIds.length > 0 ? { memberIds } : {}),
              mode,
            });
          },
        };
      },
    });
  }

  return tools;
}
