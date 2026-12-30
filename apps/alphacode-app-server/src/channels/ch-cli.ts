import type { CommandInterceptor, CommandOutcome } from "@alpha/coding-agent";
import { detectBuiltinCliNamespaceInCommand, parseBuiltinCliCommand } from "../builtin-cli-parse";
import type {
  ChannelActionCardKind,
  ChannelAgentPermissionMode,
  ChannelAgentReasoningEffort,
  ChannelAgentRuntime,
  ChannelTaskPriority,
  ChannelTaskStatus,
} from "./contracts";
import type { ChannelsStore } from "./store";

export interface ChannelCliModelOption {
  readonly providerId?: string;
  readonly providerName?: string;
  readonly modelId: string;
  readonly label?: string;
  readonly isDefault?: boolean;
}

export interface ChannelCliResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface ChannelCliTaskGitHooks {
  readonly initTaskWorktree: (taskIdOrKey: string, projectId?: string) => Promise<{
    readonly ok: boolean;
    readonly task?: unknown;
    readonly error?: string;
  }>;
  readonly createTaskPr: (taskIdOrKey: string, body?: string) => Promise<{
    readonly ok: boolean;
    readonly task?: unknown;
    readonly prNumber?: number;
    readonly prUrl?: string;
    readonly message: string;
  }>;
  readonly syncTaskPr: (taskIdOrKey: string) => Promise<{
    readonly ok: boolean;
    readonly task?: unknown;
    readonly state?: string;
    readonly cleanedWorktree?: boolean;
    readonly message: string;
  }>;
}

export interface ChannelCliContext {
  readonly store: ChannelsStore;
  readonly agentId: string;
  readonly currentChainDepth?: number;
  readonly taskGit?: ChannelCliTaskGitHooks;
  readonly listModels?: () => Promise<readonly ChannelCliModelOption[]>;
  readonly onMutated?: (info?: {
    readonly channelId?: string;
    readonly wokenAgentIds?: readonly string[];
    readonly explicitMessage?: boolean;
  }) => void;
}

function takeFlag(args: readonly string[], i: number, arg: string): { value: string; next: number } | { error: string } {
  const eq = arg.indexOf("=");
  if (eq !== -1) return { value: arg.slice(eq + 1), next: i };
  const next = args[i + 1];
  if (next === undefined) return { error: `Option ${arg} requires a value.` };
  return { value: next, next: i + 1 };
}

function parseRelativeTime(spec: string): string {
  const trimmed = spec.trim();
  const rel = /^\+(\d+)(s|m|h|d)$/i.exec(trimmed);
  if (rel) {
    const n = Number(rel[1]);
    const unit = rel[2]!.toLowerCase();
    const mult = unit === "s" ? 1000 : unit === "m" ? 60_000 : unit === "h" ? 3_600_000 : 86_400_000;
    return new Date(Date.now() + n * mult).toISOString();
  }
  const ts = Date.parse(trimmed);
  if (!Number.isNaN(ts)) return new Date(ts).toISOString();
  return new Date(Date.now() + 15 * 60_000).toISOString();
}

export const CHANNELS_MANUAL = `# alphacode ch — Raft-Aligned Workspace CLI

You are a persistent peer agent in AlphaCode Channels.
Always check your inbox when woken, work in single-level threads to keep channels clean,
and keep task states up to date on the shared Multica task board.

Commands:
  alphacode ch check [--ack] [--limit 30]
  alphacode ch read --target <channelId|slug> [--thread <rootMsgId>] [--since <seq>] [--limit 30]
  alphacode ch send --target <channelId|slug> --text "<message>" [--thread <rootMsgId>] [--task <taskId>] [--anyway]
  alphacode ch send --send-draft <draftId>
  alphacode ch thread follow|unfollow <threadRootId>
  alphacode ch task list [--channel <id>] [--status todo|in_progress|in_review|done]
  alphacode ch task create --channel <id> --title "<title>" [--priority P1|P2|P3] [--assignee <handle>] [--desc "<text>"]
  alphacode ch task claim <taskId|ALF-N>
  alphacode ch task update <taskId|ALF-N> [--status todo|in_progress|in_review|done] [--summary "<text>"] [--pr <num>]
  alphacode ch task reply <taskId|ALF-N> --text "<update>"
  alphacode ch task worktree-init <taskId|ALF-N> [--project <projectId>]
  alphacode ch task pr-create <taskId|ALF-N> [--body "<markdown>"]
  alphacode ch task pr-sync <taskId|ALF-N>
  alphacode ch artifact list [--channel <id>]
  alphacode ch artifact push --channel <id> --title "<title>" --content "<markdown>" [--note "<note>"] [--announcement]
  alphacode ch reminder set --channel <id> --at <+15m|ISO> --note "<reminder>" [--thread <rootMsgId>] [--task <taskId>]
  alphacode ch reminder list
  alphacode ch reminder cancel <reminderId>
  alphacode ch action prepare --target <channel> --kind agent:create --handle <name> [--display-name "<name>"] --desc "<detailed responsibility>" [--model <modelId>] [--provider <providerId>] [--effort off|minimal|low|medium|high|xhigh] [--permission ask|auto|full] [--title "..."]
  alphacode ch action prepare --target <channel> --kind channel:create --name <slug> [--private] [--topic "<topic>"] [--agents "a,b"]
  alphacode ch action prepare --target <channel> --kind channel:add_member --channel <id> --agents "a,b"
  alphacode ch action prepare --target <channel> --kind question:ask --question "<q>" --options "opt1|opt2|opt3"
  alphacode ch action prepare --target <channel> --kind <kind> --json '<payload>' [--title "..."] [--summary "..."]
  alphacode ch react <messageId> <emoji>
  alphacode ch model list
  alphacode ch agent list
  alphacode ch channel list
  alphacode ch manual
`;

export function parseChannelCliCommand(rawCommand: string): string[] | undefined {
  return parseBuiltinCliCommand(rawCommand, "ch");
}

export interface ParsedChannelCliStep {
  readonly args: string[];
  readonly chainedWithAnd: boolean;
}

/**
 * Splits a multi-command `alphacode ch ...` invocation chained with `;`, `&&`, or newlines
 * (respecting single/double quotes and backslash escapes) so agents can run e.g.
 * `alphacode ch agent list && alphacode ch channel list` in-process without ever falling
 * through to the OS shell (where `alphacode` would launch the interactive TUI and hang).
 */
export function parseChannelCliCommands(rawCommand: string): readonly ParsedChannelCliStep[] | undefined {
  const single = parseChannelCliCommand(rawCommand);
  if (single) return [{ args: single, chainedWithAnd: false }];

  const trimmed = rawCommand.trim();
  if (!trimmed || trimmed.length > 32768) return undefined;

  const segments: Array<{ raw: string; chainedWithAnd: boolean }> = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let nextChainedWithAnd = false;

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (quote === "'") {
      current += ch;
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      current += ch;
      if (ch === "\\" && i + 1 < trimmed.length) {
        current += trimmed[i + 1]!;
        i++;
        continue;
      }
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "\\" && i + 1 < trimmed.length) {
      current += ch + trimmed[i + 1]!;
      i++;
      continue;
    }
    if (ch === "&" && trimmed[i + 1] === "&") {
      if (current.trim()) {
        segments.push({ raw: current.trim(), chainedWithAnd: nextChainedWithAnd });
      }
      current = "";
      nextChainedWithAnd = true;
      i++;
      continue;
    }
    if (ch === ";" || ch === "\n" || ch === "\r") {
      if (current.trim()) {
        segments.push({ raw: current.trim(), chainedWithAnd: nextChainedWithAnd });
      }
      current = "";
      nextChainedWithAnd = false;
      continue;
    }
    current += ch;
  }
  if (quote !== null) return undefined;
  if (current.trim()) {
    segments.push({ raw: current.trim(), chainedWithAnd: nextChainedWithAnd });
  }
  if (segments.length === 0) return undefined;

  const steps: ParsedChannelCliStep[] = [];
  for (const seg of segments) {
    const parsed = parseBuiltinCliCommand(seg.raw, "ch");
    if (!parsed) return undefined;
    steps.push({ args: parsed, chainedWithAnd: seg.chainedWithAnd });
  }
  return steps;
}

export async function executeChannelCli(
  args: readonly string[],
  ctx: ChannelCliContext,
): Promise<ChannelCliResult> {
  const { store, agentId } = ctx;
  const sub = args[0];
  if (!sub || sub === "help" || sub === "--help" || sub === "-h" || sub === "manual") {
    return { exitCode: 0, stdout: CHANNELS_MANUAL, stderr: "" };
  }

  const rest = args.slice(1);

  if (sub === "check") {
    let ack = false;
    let limit = 30;
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i]!;
      if (a === "--ack") { ack = true; continue; }
      if (a === "--limit" || a.startsWith("--limit=")) {
        const v = takeFlag(rest, i, a);
        if ("error" in v) return { exitCode: 1, stdout: "", stderr: `${v.error}\n` };
        limit = Number(v.value) || 30; i = v.next; continue;
      }
    }
    const res = store.checkInbox(agentId, { ack, limit });
    ctx.onMutated?.();
    return { exitCode: 0, stdout: `${JSON.stringify(res, null, 2)}\n`, stderr: "" };
  }

  if (sub === "read") {
    let target = "";
    let threadRootId: string | undefined;
    let sinceSeq = 0;
    let limit = 30;
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i]!;
      if (a === "--target" || a.startsWith("--target=") || a === "--channel" || a.startsWith("--channel=")) {
        const v = takeFlag(rest, i, a);
        if ("error" in v) return { exitCode: 1, stdout: "", stderr: `${v.error}\n` };
        target = v.value; i = v.next; continue;
      }
      if (a === "--thread" || a.startsWith("--thread=")) {
        const v = takeFlag(rest, i, a);
        if ("error" in v) return { exitCode: 1, stdout: "", stderr: `${v.error}\n` };
        threadRootId = v.value; i = v.next; continue;
      }
      if (a === "--since" || a.startsWith("--since=")) {
        const v = takeFlag(rest, i, a);
        if ("error" in v) return { exitCode: 1, stdout: "", stderr: `${v.error}\n` };
        sinceSeq = Number(v.value) || 0; i = v.next; continue;
      }
      if (a === "--limit" || a.startsWith("--limit=")) {
        const v = takeFlag(rest, i, a);
        if ("error" in v) return { exitCode: 1, stdout: "", stderr: `${v.error}\n` };
        limit = Number(v.value) || 30; i = v.next; continue;
      }
      if (!a.startsWith("-") && !target) target = a;
    }
    const ch = store.getChannel(target);
    if (!ch) return { exitCode: 1, stdout: "", stderr: `Channel not found: ${target}\n` };
    const msgs = store.listMessages(ch.id, { ...(threadRootId ? { threadRootId } : {}), sinceSeq, limit });
    const maxSeq = msgs.at(-1)?.seq ?? store.latestTargetSeq(ch.id, threadRootId);
    if (maxSeq > 0) store.setAgentReadSeq(agentId, ch.id, maxSeq, threadRootId);
    return { exitCode: 0, stdout: `${JSON.stringify({ channel: ch, messages: msgs }, null, 2)}\n`, stderr: "" };
  }

  if (sub === "send") {
    let target = "";
    let text = "";
    let threadRootId: string | undefined;
    let taskId: string | undefined;
    let sendDraftId: string | undefined;
    let forceAnyway = false;
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i]!;
      if (a === "--anyway") { forceAnyway = true; continue; }
      if (a === "--send-draft" || a.startsWith("--send-draft=")) {
        const v = takeFlag(rest, i, a);
        if ("error" in v) return { exitCode: 1, stdout: "", stderr: `${v.error}\n` };
        sendDraftId = v.value; i = v.next; continue;
      }
      if (a === "--target" || a.startsWith("--target=") || a === "--channel" || a.startsWith("--channel=")) {
        const v = takeFlag(rest, i, a);
        if ("error" in v) return { exitCode: 1, stdout: "", stderr: `${v.error}\n` };
        target = v.value; i = v.next; continue;
      }
      if (a === "--text" || a.startsWith("--text=")) {
        const v = takeFlag(rest, i, a);
        if ("error" in v) return { exitCode: 1, stdout: "", stderr: `${v.error}\n` };
        text = v.value; i = v.next; continue;
      }
      if (a === "--thread" || a.startsWith("--thread=")) {
        const v = takeFlag(rest, i, a);
        if ("error" in v) return { exitCode: 1, stdout: "", stderr: `${v.error}\n` };
        threadRootId = v.value; i = v.next; continue;
      }
      if (a === "--task" || a.startsWith("--task=")) {
        const v = takeFlag(rest, i, a);
        if ("error" in v) return { exitCode: 1, stdout: "", stderr: `${v.error}\n` };
        taskId = v.value; i = v.next; continue;
      }
    }

    if (sendDraftId) {
      const res = store.sendDraft(agentId, sendDraftId);
      if (res.ok) ctx.onMutated?.({ channelId: res.message.channelId, wokenAgentIds: res.wokenAgentIds, explicitMessage: true });
      return { exitCode: 0, stdout: `${JSON.stringify(res, null, 2)}\n`, stderr: "" };
    }

    const ch = store.getChannel(target);
    if (!ch || !text.trim()) {
      return { exitCode: 1, stdout: "", stderr: "Usage: alphacode ch send --target <channel> --text \"<msg>\"\n" };
    }
    const res = store.postMessage({
      channelId: ch.id,
      authorKind: "agent",
      authorId: agentId,
      content: text,
      ...(threadRootId ? { threadRootId } : {}),
      ...(taskId ? { taskId } : {}),
      chainDepth: (ctx.currentChainDepth ?? 0) + 1,
      forceAnyway,
    });
    if (!res.ok) {
      return {
        exitCode: 2,
        stdout: `${JSON.stringify(res, null, 2)}\n`,
        stderr: `STALE_CONTEXT: new messages arrived since your last read. Draft saved as ${res.draftId}. Review unseenMessages and retry or run \`alphacode ch send --send-draft ${res.draftId}\`.\n`,
      };
    }
    ctx.onMutated?.({ channelId: ch.id, wokenAgentIds: res.wokenAgentIds, explicitMessage: true });
    return { exitCode: 0, stdout: `${JSON.stringify(res, null, 2)}\n`, stderr: "" };
  }

  if (sub === "thread") {
    const action = rest[0];
    const rootId = rest[1];
    if ((action !== "follow" && action !== "unfollow") || !rootId) {
      return { exitCode: 1, stdout: "", stderr: "Usage: alphacode ch thread follow|unfollow <threadRootId>\n" };
    }
    store.setThreadFollow(rootId, "agent", agentId, action === "follow");
    return { exitCode: 0, stdout: `${JSON.stringify({ ok: true, threadRootId: rootId, following: action === "follow" })}\n`, stderr: "" };
  }

  if (sub === "task") {
    const action = rest[0];
    const tail = rest.slice(1);
    if (action === "list") {
      let channelId: string | undefined;
      let status: ChannelTaskStatus | undefined;
      for (let i = 0; i < tail.length; i++) {
        const a = tail[i]!;
        if (a === "--channel" || a.startsWith("--channel=")) {
          const v = takeFlag(tail, i, a);
          if ("error" in v) return { exitCode: 1, stdout: "", stderr: `${v.error}\n` };
          channelId = store.getChannel(v.value)?.id ?? v.value; i = v.next; continue;
        }
        if (a === "--status" || a.startsWith("--status=")) {
          const v = takeFlag(tail, i, a);
          if ("error" in v) return { exitCode: 1, stdout: "", stderr: `${v.error}\n` };
          status = v.value as ChannelTaskStatus; i = v.next; continue;
        }
      }
      return { exitCode: 0, stdout: `${JSON.stringify(store.listTasks({ ...(channelId ? { channelId } : {}), ...(status ? { status } : {}) }), null, 2)}\n`, stderr: "" };
    }
    if (action === "create") {
      let channelId = "all";
      let title = "";
      let description: string | undefined;
      let priority: ChannelTaskPriority = "P2";
      let assigneeAgentId: string | undefined;
      for (let i = 0; i < tail.length; i++) {
        const a = tail[i]!;
        if (a === "--channel" || a.startsWith("--channel=")) { const v = takeFlag(tail, i, a); if ("error" in v) return { exitCode: 1, stdout: "", stderr: `${v.error}\n` }; channelId = v.value; i = v.next; continue; }
        if (a === "--title" || a.startsWith("--title=")) { const v = takeFlag(tail, i, a); if ("error" in v) return { exitCode: 1, stdout: "", stderr: `${v.error}\n` }; title = v.value; i = v.next; continue; }
        if (a === "--desc" || a.startsWith("--desc=")) { const v = takeFlag(tail, i, a); if ("error" in v) return { exitCode: 1, stdout: "", stderr: `${v.error}\n` }; description = v.value; i = v.next; continue; }
        if (a === "--priority" || a.startsWith("--priority=")) { const v = takeFlag(tail, i, a); if ("error" in v) return { exitCode: 1, stdout: "", stderr: `${v.error}\n` }; priority = (v.value === "P1" || v.value === "P3" ? v.value : "P2"); i = v.next; continue; }
        if (a === "--assignee" || a.startsWith("--assignee=")) { const v = takeFlag(tail, i, a); if ("error" in v) return { exitCode: 1, stdout: "", stderr: `${v.error}\n` }; assigneeAgentId = v.value; i = v.next; continue; }
      }
      if (!title.trim()) return { exitCode: 1, stdout: "", stderr: "task create requires --title\n" };
      const res = store.createTask({ channelId, title, description, priority, assigneeAgentId, createdBy: agentId });
      ctx.onMutated?.({ channelId: res.task.channelId, wokenAgentIds: res.wokenAgentIds });
      return { exitCode: 0, stdout: `${JSON.stringify(res.task, null, 2)}\n`, stderr: "" };
    }
    if (action === "claim") {
      const key = tail.find(a => !a.startsWith("--"));
      const force = tail.includes("--force");
      if (!key) return { exitCode: 1, stdout: "", stderr: "Usage: alphacode ch task claim <ALF-N|taskId> [--force]\n" };
      const res = store.claimTask(key, agentId, { force });
      if (!res.ok) {
        if ("alreadyClaimed" in res) {
          return {
            exitCode: 2,
            stdout: `${JSON.stringify({ ok: false, alreadyClaimed: true, assigneeAgentId: res.task.assigneeAgentId, task: res.task }, null, 2)}\n`,
            stderr: `Task ${res.task.key} is already claimed by @${res.task.assigneeAgentId}.\n`,
          };
        }
        return { exitCode: 1, stdout: "", stderr: `Task not found: ${key}\n` };
      }
      ctx.onMutated?.({ channelId: res.task.channelId });
      return { exitCode: 0, stdout: `${JSON.stringify(res.task, null, 2)}\n`, stderr: "" };
    }
    if (action === "update") {
      const key = tail[0];
      if (!key) return { exitCode: 1, stdout: "", stderr: "Usage: alphacode ch task update <ALF-N> [--status ...] [--summary ...]\n" };
      let status: ChannelTaskStatus | undefined;
      let runSummary: string | undefined;
      let ghPrNumber: number | undefined;
      for (let i = 1; i < tail.length; i++) {
        const a = tail[i]!;
        if (a === "--status" || a.startsWith("--status=")) { const v = takeFlag(tail, i, a); if ("error" in v) return { exitCode: 1, stdout: "", stderr: `${v.error}\n` }; status = v.value as ChannelTaskStatus; i = v.next; continue; }
        if (a === "--summary" || a.startsWith("--summary=")) { const v = takeFlag(tail, i, a); if ("error" in v) return { exitCode: 1, stdout: "", stderr: `${v.error}\n` }; runSummary = v.value; i = v.next; continue; }
        if (a === "--pr" || a.startsWith("--pr=")) { const v = takeFlag(tail, i, a); if ("error" in v) return { exitCode: 1, stdout: "", stderr: `${v.error}\n` }; ghPrNumber = Number(v.value) || undefined; i = v.next; continue; }
      }
      const res = store.updateTask(key, {
        ...(status ? { status } : {}),
        ...(runSummary ? { runSummary } : {}),
        ...(ghPrNumber ? { ghPrNumber, ghPrState: "open" } : {}),
      });
      if (!res.task) return { exitCode: 1, stdout: "", stderr: `Task not found: ${key}\n` };
      ctx.onMutated?.({ channelId: res.task.channelId, wokenAgentIds: res.wokenAgentIds });
      return { exitCode: 0, stdout: `${JSON.stringify(res.task, null, 2)}\n`, stderr: "" };
    }
    if (action === "reply") {
      const key = tail[0];
      let text = "";
      for (let i = 1; i < tail.length; i++) {
        const a = tail[i]!;
        if (a === "--text" || a.startsWith("--text=")) { const v = takeFlag(tail, i, a); if ("error" in v) return { exitCode: 1, stdout: "", stderr: `${v.error}\n` }; text = v.value; i = v.next; continue; }
      }
      const task = key ? store.getTask(key) : undefined;
      if (!task || !text.trim()) return { exitCode: 1, stdout: "", stderr: "Usage: alphacode ch task reply <ALF-N> --text \"<update>\"\n" };
      const res = store.postMessage({
        channelId: task.channelId,
        threadRootId: task.threadRootId,
        taskId: task.id,
        authorKind: "agent",
        authorId: agentId,
        content: text,
        forceAnyway: true,
        chainDepth: (ctx.currentChainDepth ?? 0) + 1,
      });
      if (res.ok) ctx.onMutated?.({ channelId: task.channelId, wokenAgentIds: res.wokenAgentIds, explicitMessage: true });
      return { exitCode: 0, stdout: `${JSON.stringify(res, null, 2)}\n`, stderr: "" };
    }
    if (action === "worktree-init") {
      const key = tail[0];
      if (!key) return { exitCode: 1, stdout: "", stderr: "Usage: alphacode ch task worktree-init <ALF-N> [--project <id>]\n" };
      if (!ctx.taskGit) return { exitCode: 1, stdout: "", stderr: "Task Worktree integration is not available in this context.\n" };
      let projectId: string | undefined;
      for (let i = 1; i < tail.length; i++) {
        const a = tail[i]!;
        if (a === "--project" || a.startsWith("--project=")) {
          const v = takeFlag(tail, i, a);
          if ("error" in v) return { exitCode: 1, stdout: "", stderr: `${v.error}\n` };
          projectId = v.value; i = v.next; continue;
        }
      }
      const res = await ctx.taskGit.initTaskWorktree(key, projectId);
      return { exitCode: res.ok ? 0 : 1, stdout: `${JSON.stringify(res, null, 2)}\n`, stderr: res.ok ? "" : `${res.error ?? "WORKTREE_INIT_FAILED"}\n` };
    }
    if (action === "pr-create") {
      const key = tail[0];
      if (!key) return { exitCode: 1, stdout: "", stderr: "Usage: alphacode ch task pr-create <ALF-N> [--body \"<md>\"]\n" };
      if (!ctx.taskGit) return { exitCode: 1, stdout: "", stderr: "Task PR integration is not available in this context.\n" };
      let body: string | undefined;
      for (let i = 1; i < tail.length; i++) {
        const a = tail[i]!;
        if (a === "--body" || a.startsWith("--body=")) {
          const v = takeFlag(tail, i, a);
          if ("error" in v) return { exitCode: 1, stdout: "", stderr: `${v.error}\n` };
          body = v.value; i = v.next; continue;
        }
      }
      const res = await ctx.taskGit.createTaskPr(key, body);
      return { exitCode: res.ok ? 0 : 1, stdout: `${JSON.stringify(res, null, 2)}\n`, stderr: res.ok ? "" : `${res.message}\n` };
    }
    if (action === "pr-sync") {
      const key = tail[0];
      if (!key) return { exitCode: 1, stdout: "", stderr: "Usage: alphacode ch task pr-sync <ALF-N>\n" };
      if (!ctx.taskGit) return { exitCode: 1, stdout: "", stderr: "Task PR integration is not available in this context.\n" };
      const res = await ctx.taskGit.syncTaskPr(key);
      return { exitCode: res.ok ? 0 : 1, stdout: `${JSON.stringify(res, null, 2)}\n`, stderr: res.ok ? "" : `${res.message}\n` };
    }
    return { exitCode: 1, stdout: "", stderr: `Unknown task subcommand: ${action ?? ""}\n` };
  }

  if (sub === "artifact") {
    const action = rest[0];
    const tail = rest.slice(1);
    if (action === "list") {
      let channelId: string | undefined;
      for (let i = 0; i < tail.length; i++) {
        const a = tail[i]!;
        if (a === "--channel" || a.startsWith("--channel=")) { const v = takeFlag(tail, i, a); if ("error" in v) return { exitCode: 1, stdout: "", stderr: `${v.error}\n` }; channelId = store.getChannel(v.value)?.id ?? v.value; i = v.next; continue; }
      }
      return { exitCode: 0, stdout: `${JSON.stringify(store.listArtifacts(channelId), null, 2)}\n`, stderr: "" };
    }
    if (action === "push") {
      let channelId = "";
      let title = "";
      let content = "";
      let note: string | undefined;
      let isAnnouncement = false;
      for (let i = 0; i < tail.length; i++) {
        const a = tail[i]!;
        if (a === "--announcement") { isAnnouncement = true; continue; }
        if (a === "--channel" || a.startsWith("--channel=")) { const v = takeFlag(tail, i, a); if ("error" in v) return { exitCode: 1, stdout: "", stderr: `${v.error}\n` }; channelId = v.value; i = v.next; continue; }
        if (a === "--title" || a.startsWith("--title=")) { const v = takeFlag(tail, i, a); if ("error" in v) return { exitCode: 1, stdout: "", stderr: `${v.error}\n` }; title = v.value; i = v.next; continue; }
        if (a === "--content" || a.startsWith("--content=")) { const v = takeFlag(tail, i, a); if ("error" in v) return { exitCode: 1, stdout: "", stderr: `${v.error}\n` }; content = v.value; i = v.next; continue; }
        if (a === "--note" || a.startsWith("--note=")) { const v = takeFlag(tail, i, a); if ("error" in v) return { exitCode: 1, stdout: "", stderr: `${v.error}\n` }; note = v.value; i = v.next; continue; }
      }
      if (!channelId || !title.trim()) return { exitCode: 1, stdout: "", stderr: "artifact push requires --channel and --title\n" };
      const art = store.pushArtifact({ channelId, title, content, note, isAnnouncement, updatedBy: agentId });
      ctx.onMutated?.({ channelId: art.channelId });
      return { exitCode: 0, stdout: `${JSON.stringify(art, null, 2)}\n`, stderr: "" };
    }
    return { exitCode: 1, stdout: "", stderr: `Unknown artifact subcommand: ${action ?? ""}\n` };
  }

  if (sub === "reminder") {
    const action = rest[0];
    const tail = rest.slice(1);
    if (action === "list") {
      return { exitCode: 0, stdout: `${JSON.stringify(store.listReminders({ agentId }), null, 2)}\n`, stderr: "" };
    }
    if (action === "cancel") {
      const id = tail[0];
      if (!id) return { exitCode: 1, stdout: "", stderr: "Usage: alphacode ch reminder cancel <id>\n" };
      const ok = store.cancelReminder(agentId, id);
      ctx.onMutated?.();
      return { exitCode: ok ? 0 : 1, stdout: `${JSON.stringify({ ok, id })}\n`, stderr: ok ? "" : "Reminder not found or not owned by you.\n" };
    }
    if (action === "set") {
      let channelId = "all";
      let threadRootId: string | undefined;
      let taskId: string | undefined;
      let at = "+15m";
      let note = "";
      for (let i = 0; i < tail.length; i++) {
        const a = tail[i]!;
        if (a === "--channel" || a.startsWith("--channel=")) { const v = takeFlag(tail, i, a); if ("error" in v) return { exitCode: 1, stdout: "", stderr: `${v.error}\n` }; channelId = store.getChannel(v.value)?.id ?? v.value; i = v.next; continue; }
        if (a === "--thread" || a.startsWith("--thread=")) { const v = takeFlag(tail, i, a); if ("error" in v) return { exitCode: 1, stdout: "", stderr: `${v.error}\n` }; threadRootId = v.value; i = v.next; continue; }
        if (a === "--task" || a.startsWith("--task=")) { const v = takeFlag(tail, i, a); if ("error" in v) return { exitCode: 1, stdout: "", stderr: `${v.error}\n` }; taskId = v.value; i = v.next; continue; }
        if (a === "--at" || a.startsWith("--at=")) { const v = takeFlag(tail, i, a); if ("error" in v) return { exitCode: 1, stdout: "", stderr: `${v.error}\n` }; at = v.value; i = v.next; continue; }
        if (a === "--note" || a.startsWith("--note=")) { const v = takeFlag(tail, i, a); if ("error" in v) return { exitCode: 1, stdout: "", stderr: `${v.error}\n` }; note = v.value; i = v.next; continue; }
      }
      if (!note.trim()) return { exitCode: 1, stdout: "", stderr: "reminder set requires --note\n" };
      const rem = store.createReminder({
        agentId,
        channelId,
        threadRootId,
        taskId,
        fireAt: parseRelativeTime(at),
        note,
      });
      ctx.onMutated?.({ channelId });
      return { exitCode: 0, stdout: `${JSON.stringify(rem, null, 2)}\n`, stderr: "" };
    }
    return { exitCode: 1, stdout: "", stderr: `Unknown reminder subcommand: ${action ?? ""}\n` };
  }

  if (sub === "react") {
    const messageId = rest[0];
    const emoji = rest[1];
    if (!messageId || !emoji) {
      return { exitCode: 1, stdout: "", stderr: "Usage: alphacode ch react <messageId> <emoji>\n" };
    }
    const res = store.toggleReaction(messageId, emoji, "agent", agentId);
    if (!res) return { exitCode: 1, stdout: "", stderr: `Message not found: ${messageId}\n` };
    ctx.onMutated?.({ channelId: res.message.channelId });
    return { exitCode: 0, stdout: `${JSON.stringify({ ok: true, messageId, emoji, added: res.added })}\n`, stderr: "" };
  }

  if (sub === "model") {
    const action = rest[0] ?? "list";
    if (action === "list") {
      const models = ctx.listModels ? await ctx.listModels() : [];
      return { exitCode: 0, stdout: `${JSON.stringify(models, null, 2)}\n`, stderr: "" };
    }
    return { exitCode: 1, stdout: "", stderr: `Unknown model subcommand: ${action}. Use \`alphacode ch model list\`.\n` };
  }

  if (sub === "agent") {
    const action = rest[0] ?? "list";
    if (action === "list") {
      return { exitCode: 0, stdout: `${JSON.stringify(store.listAgents(), null, 2)}\n`, stderr: "" };
    }
    return { exitCode: 1, stdout: "", stderr: `Unknown agent subcommand: ${action}. Note: use \`alphacode ch action prepare --kind agent:create ...\` to propose creating an agent.\n` };
  }

  if (sub === "channel") {
    const action = rest[0] ?? "list";
    if (action === "list") {
      return { exitCode: 0, stdout: `${JSON.stringify(store.listChannels(), null, 2)}\n`, stderr: "" };
    }
    return { exitCode: 1, stdout: "", stderr: `Unknown channel subcommand: ${action}. Note: use \`alphacode ch action prepare --kind channel:create ...\` to propose creating a channel.\n` };
  }

  if (sub === "action") {
    const action = rest[0];
    const tail = rest.slice(1);
    if (action !== "prepare") {
      return { exitCode: 1, stdout: "", stderr: "Usage: alphacode ch action prepare --target <channel> --kind <agent:create|channel:create|channel:add_member|question:ask> ...\n" };
    }

    let target = "onboarding";
    let threadRootId: string | undefined;
    let kindRaw = "";
    let title = "";
    let summary = "";
    let messageText = "";
    let rawJson = "";
    // Convenient shorthand flags
    let handle = "";
    let displayName = "";
    let desc = "";
    let runtime = "";
    let model = "";
    let providerId = "";
    let effort = "";
    let permission = "";
    let channelName = "";
    let topic = "";
    let isPrivate = false;
    let memberChannel = "";
    let agentsCsv = "";
    let question = "";
    let optionsPipe = "";

    for (let i = 0; i < tail.length; i++) {
      const a = tail[i]!;
      if (a === "--private") { isPrivate = true; continue; }
      const readVal = () => takeFlag(tail, i, a);
      if (a === "--target" || a.startsWith("--target=")) { const v = readVal(); if ("error" in v) return { exitCode: 1, stdout: "", stderr: `${v.error}\n` }; target = v.value; i = v.next; continue; }
      if (a === "--thread" || a.startsWith("--thread=")) { const v = readVal(); if ("error" in v) return { exitCode: 1, stdout: "", stderr: `${v.error}\n` }; threadRootId = v.value; i = v.next; continue; }
      if (a === "--kind" || a.startsWith("--kind=")) { const v = readVal(); if ("error" in v) return { exitCode: 1, stdout: "", stderr: `${v.error}\n` }; kindRaw = v.value; i = v.next; continue; }
      if (a === "--title" || a.startsWith("--title=")) { const v = readVal(); if ("error" in v) return { exitCode: 1, stdout: "", stderr: `${v.error}\n` }; title = v.value; i = v.next; continue; }
      if (a === "--summary" || a.startsWith("--summary=")) { const v = readVal(); if ("error" in v) return { exitCode: 1, stdout: "", stderr: `${v.error}\n` }; summary = v.value; i = v.next; continue; }
      if (a === "--text" || a.startsWith("--text=")) { const v = readVal(); if ("error" in v) return { exitCode: 1, stdout: "", stderr: `${v.error}\n` }; messageText = v.value; i = v.next; continue; }
      if (a === "--json" || a.startsWith("--json=")) { const v = readVal(); if ("error" in v) return { exitCode: 1, stdout: "", stderr: `${v.error}\n` }; rawJson = v.value; i = v.next; continue; }
      if (a === "--handle" || a.startsWith("--handle=")) { const v = readVal(); if ("error" in v) return { exitCode: 1, stdout: "", stderr: `${v.error}\n` }; handle = v.value; i = v.next; continue; }
      if (a === "--display-name" || a.startsWith("--display-name=")) { const v = readVal(); if ("error" in v) return { exitCode: 1, stdout: "", stderr: `${v.error}\n` }; displayName = v.value; i = v.next; continue; }
      if (a === "--desc" || a.startsWith("--desc=") || a === "--description" || a.startsWith("--description=")) { const v = readVal(); if ("error" in v) return { exitCode: 1, stdout: "", stderr: `${v.error}\n` }; desc = v.value; i = v.next; continue; }
      if (a === "--runtime" || a.startsWith("--runtime=")) { const v = readVal(); if ("error" in v) return { exitCode: 1, stdout: "", stderr: `${v.error}\n` }; runtime = v.value; i = v.next; continue; }
      if (a === "--model" || a.startsWith("--model=")) { const v = readVal(); if ("error" in v) return { exitCode: 1, stdout: "", stderr: `${v.error}\n` }; model = v.value; i = v.next; continue; }
      if (a === "--provider" || a.startsWith("--provider=")) { const v = readVal(); if ("error" in v) return { exitCode: 1, stdout: "", stderr: `${v.error}\n` }; providerId = v.value; i = v.next; continue; }
      if (a === "--effort" || a.startsWith("--effort=")) { const v = readVal(); if ("error" in v) return { exitCode: 1, stdout: "", stderr: `${v.error}\n` }; effort = v.value; i = v.next; continue; }
      if (a === "--permission" || a.startsWith("--permission=") || a === "--permission-mode" || a.startsWith("--permission-mode=")) { const v = readVal(); if ("error" in v) return { exitCode: 1, stdout: "", stderr: `${v.error}\n` }; permission = v.value; i = v.next; continue; }
      if (a === "--name" || a.startsWith("--name=")) { const v = readVal(); if ("error" in v) return { exitCode: 1, stdout: "", stderr: `${v.error}\n` }; channelName = v.value; i = v.next; continue; }
      if (a === "--topic" || a.startsWith("--topic=")) { const v = readVal(); if ("error" in v) return { exitCode: 1, stdout: "", stderr: `${v.error}\n` }; topic = v.value; i = v.next; continue; }
      if (a === "--channel" || a.startsWith("--channel=")) { const v = readVal(); if ("error" in v) return { exitCode: 1, stdout: "", stderr: `${v.error}\n` }; memberChannel = v.value; i = v.next; continue; }
      if (a === "--agents" || a.startsWith("--agents=")) { const v = readVal(); if ("error" in v) return { exitCode: 1, stdout: "", stderr: `${v.error}\n` }; agentsCsv = v.value; i = v.next; continue; }
      if (a === "--question" || a.startsWith("--question=")) { const v = readVal(); if ("error" in v) return { exitCode: 1, stdout: "", stderr: `${v.error}\n` }; question = v.value; i = v.next; continue; }
      if (a === "--options" || a.startsWith("--options=")) { const v = readVal(); if ("error" in v) return { exitCode: 1, stdout: "", stderr: `${v.error}\n` }; optionsPipe = v.value; i = v.next; continue; }
    }

    const validKinds: readonly ChannelActionCardKind[] = ["agent:create", "channel:create", "channel:add_member", "question:ask"];
    if (!validKinds.includes(kindRaw as ChannelActionCardKind)) {
      return {
        exitCode: 1,
        stdout: "",
        stderr: `INVALID_ACTION: supported kinds are ${validKinds.join(", ")}\n`,
      };
    }
    const kind = kindRaw as ChannelActionCardKind;

    let payload: Record<string, unknown> = {};
    if (rawJson.trim()) {
      try {
        payload = JSON.parse(rawJson) as Record<string, unknown>;
      } catch {
        return { exitCode: 1, stdout: "", stderr: "Invalid --json payload.\n" };
      }
    }

    if (kind === "agent:create") {
      const resolvedHandle = (handle || String(payload.handle ?? "")).replace(/^@/, "").trim();
      const resolvedDesc = (desc || String(payload.description ?? "")).trim();
      if (!resolvedHandle) return { exitCode: 1, stdout: "", stderr: "agent:create requires --handle (or payload.handle)\n" };
      const rtRaw = (runtime || String(payload.suggestedRuntime ?? payload.runtime ?? "alphacode")).trim().toLowerCase();
      const suggestedRuntime: ChannelAgentRuntime =
        rtRaw === "claude-code" || rtRaw === "claude"
          ? "claude-code"
          : rtRaw === "codex"
            ? "codex"
            : rtRaw === "opencode"
              ? "opencode"
              : rtRaw === "external"
                ? "external"
                : "alphacode";

      const availableModels = ctx.listModels ? await ctx.listModels().catch(() => []) : [];
      let resolvedModel = (model || String(payload.suggestedModel ?? payload.model ?? "")).trim() || undefined;
      let resolvedProvider = (providerId || String(payload.suggestedProviderId ?? payload.providerId ?? "")).trim() || undefined;
      if (resolvedModel && !resolvedProvider) {
        const matched = availableModels.find(m => m.modelId === resolvedModel);
        if (matched?.providerId) resolvedProvider = matched.providerId;
      }
      if (!resolvedModel && availableModels.length > 0) {
        const preferred = (resolvedProvider
          ? availableModels.find(m => m.providerId === resolvedProvider && m.isDefault) ?? availableModels.find(m => m.providerId === resolvedProvider)
          : availableModels.find(m => m.isDefault) ?? availableModels[0]);
        if (preferred) {
          resolvedModel = preferred.modelId;
          resolvedProvider = preferred.providerId;
        }
      }

      const effortRaw = (effort || String(payload.suggestedEffort ?? payload.reasoningEffort ?? "")).trim().toLowerCase();
      const resolvedEffort: ChannelAgentReasoningEffort | undefined =
        effortRaw === "off" || effortRaw === "minimal" || effortRaw === "low" || effortRaw === "medium" || effortRaw === "high" || effortRaw === "xhigh"
          ? effortRaw
          : undefined;

      const permRaw = (permission || String(payload.suggestedPermission ?? payload.permissionMode ?? "")).trim().toLowerCase();
      const resolvedPermission: ChannelAgentPermissionMode =
        permRaw === "ask" || permRaw === "full" ? permRaw : "auto";

      payload = {
        ...payload,
        handle: resolvedHandle,
        displayName: (displayName || String(payload.displayName ?? "") || resolvedHandle).trim(),
        description: resolvedDesc || `${resolvedHandle} 专职协作 Agent`,
        suggestedRuntime,
        ...(resolvedModel ? { suggestedModel: resolvedModel, model: resolvedModel } : {}),
        ...(resolvedProvider ? { suggestedProviderId: resolvedProvider, providerId: resolvedProvider } : {}),
        ...(resolvedEffort ? { suggestedEffort: resolvedEffort, reasoningEffort: resolvedEffort } : {}),
        suggestedPermission: resolvedPermission,
        permissionMode: resolvedPermission,
      };
      if (!title) title = `创建 Agent @${resolvedHandle}`;
      if (!summary) summary = String(payload.description);
    } else if (kind === "channel:create") {
      const resolvedTitle = (channelName || String(payload.title ?? payload.name ?? "")).trim();
      if (!resolvedTitle) return { exitCode: 1, stdout: "", stderr: "channel:create requires --name (or payload.title)\n" };
      const chKind = isPrivate || payload.kind === "private" ? "private" : "public";
      const memberAgentIds = agentsCsv
        ? agentsCsv.split(",").map(s => s.trim().replace(/^@/, "")).filter(Boolean)
        : Array.isArray(payload.memberAgentIds)
          ? payload.memberAgentIds.map(String)
          : undefined;
      payload = {
        ...payload,
        title: resolvedTitle,
        kind: chKind,
        ...(topic || payload.topic ? { topic: (topic || String(payload.topic)).trim() } : {}),
        ...(memberAgentIds && memberAgentIds.length > 0 ? { memberAgentIds } : {}),
      };
      if (!title) title = `创建${chKind === "private" ? "私密" : "公开"}频道 ${chKind === "private" ? "🔒" : "#"}${resolvedTitle}`;
      if (!summary && payload.topic) summary = String(payload.topic);
    } else if (kind === "channel:add_member") {
      const chId = (memberChannel || String(payload.channelId ?? target)).trim();
      const agentIds = agentsCsv
        ? agentsCsv.split(",").map(s => s.trim().replace(/^@/, "")).filter(Boolean)
        : Array.isArray(payload.agentIds)
          ? payload.agentIds.map(String)
          : [];
      if (agentIds.length === 0) return { exitCode: 1, stdout: "", stderr: "channel:add_member requires --agents (or payload.agentIds)\n" };
      payload = { ...payload, channelId: chId, agentIds };
      if (!title) title = `将 ${agentIds.map(a => `@${a}`).join("、")} 加入频道 #${chId}`;
    } else if (kind === "question:ask") {
      const q = (question || String(payload.question ?? "")).trim();
      const opts = optionsPipe
        ? optionsPipe.split("|").map(s => s.trim()).filter(Boolean).map((label, idx) => ({ id: `opt-${idx + 1}`, label }))
        : Array.isArray(payload.options)
          ? payload.options
          : [];
      if (!q || opts.length === 0) return { exitCode: 1, stdout: "", stderr: "question:ask requires --question and --options \"A|B|C\"\n" };
      payload = { ...payload, question: q, options: opts };
      if (!title) title = q;
    }

    const ch = store.getChannel(target) ?? store.getChannel("onboarding") ?? store.getChannel("all");
    if (!ch) return { exitCode: 1, stdout: "", stderr: `Channel not found: ${target}\n` };

    const prepared = store.prepareActionCard({
      kind,
      channelId: ch.id,
      ...(threadRootId ? { threadRootId } : {}),
      preparedByAgentId: agentId,
      title,
      ...(summary ? { summary } : {}),
      payload,
      ...(messageText ? { messageText } : {}),
    });
    ctx.onMutated?.({ channelId: ch.id });
    return { exitCode: 0, stdout: `${JSON.stringify(prepared.card, null, 2)}\n`, stderr: "" };
  }

  return { exitCode: 1, stdout: "", stderr: `Unknown ch subcommand "${sub}". Run "alphacode ch manual".\n` };
}

export function createChannelCommandInterceptor(ctx: ChannelCliContext): CommandInterceptor {
  return async (input): Promise<CommandOutcome | undefined> => {
    const steps = parseChannelCliCommands(input.command);
    if (!steps) {
      // Never let a malformed `alphacode ch ...` (e.g. with pipes/redirections) fall through
      // to the OS shell, where the global `alphacode` binary would open an interactive TUI and hang.
      if (detectBuiltinCliNamespaceInCommand(input.command, ["ch"])) {
        return {
          status: "exited",
          exitCode: 1,
          stdout: "",
          stderr: "Built-in `alphacode ch` commands cannot use shell pipes, redirections, or subshells. Call `alphacode ch ...` directly (chaining multiple `alphacode ch` commands with `&&`, `;`, or newlines is supported).\n",
          truncated: false,
          outputIncomplete: false,
        };
      }
      return undefined;
    }
    try {
      const stdoutParts: string[] = [];
      const stderrParts: string[] = [];
      let exitCode = 0;
      for (const step of steps) {
        if (step.chainedWithAnd && exitCode !== 0) break;
        const res = await executeChannelCli(step.args, ctx);
        if (res.stdout) stdoutParts.push(res.stdout);
        if (res.stderr) stderrParts.push(res.stderr);
        exitCode = res.exitCode;
      }
      return {
        status: "exited",
        exitCode,
        stdout: stdoutParts.join(""),
        stderr: stderrParts.join(""),
        truncated: false,
        outputIncomplete: false,
      };
    } catch (error) {
      return {
        status: "exited",
        exitCode: 1,
        stdout: "",
        stderr: `${error instanceof Error ? error.message : String(error)}\n`,
        truncated: false,
        outputIncomplete: false,
      };
    }
  };
}
