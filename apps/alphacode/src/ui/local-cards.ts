import type { Chat, ChatState } from "@alpha/alphacode-app-server/contracts";
import type { Translate } from "../i18n/instance";
import { commands } from "./commands";
import { computeContextMetrics, formatTokens, formatUsd, renderContextBar } from "./context-format";
import { formatDuration } from "./duration";
import type { LocalCardLine, LocalCardRow, LocalEntry, LocalTone } from "./local-entries";
import type { GitDiffSnapshot } from "./local-git";
import type { LocalShellResult } from "./local-shell";
import { formatWorkspacePath } from "./workspace-path";

export function buildStatusCard(
  id: string,
  t: Translate,
  chat: Chat,
  state: ChatState,
  gitBranch?: string,
): LocalEntry {
  const workspace = formatWorkspacePath(chat.workspaceRoot);
  const workspaceValue = gitBranch ? `${workspace} (${gitBranch})` : workspace;
  const permissionName = t(`permissions:${state.permissionMode}.name`);
  const metrics = computeContextMetrics(state.contextUsage);
  const contextValue = metrics
    ? `${renderContextBar(metrics.usedPercent)} ${t("chat:status.contextSummary", {
      used: formatTokens(metrics.usedTokens),
      limit: formatTokens(metrics.limitTokens),
      usedPercent: metrics.usedPercent,
      leftPercent: metrics.leftPercent,
    })}`
    : t("chat:status.contextUnknown");
  const contextTone = metrics?.level === "critical" ? "error"
    : metrics?.level === "warning" ? "warning" : "default";

  const isPlan = state.interactionMode === "plan";
  const modelDisplay = state.providerId ? `${state.providerId}/${chat.modelId}` : chat.modelId;
  const rows: LocalCardRow[] = [
    { label: t("chat:status.model"), value: modelDisplay, tone: "accent" },
    ...(state.reasoningEffort && state.reasoningEffort !== "off"
      ? [{ label: t("chat:status.reasoning"), value: state.reasoningEffort, tone: "accent" as const }]
      : []),
    { label: t("chat:status.mode"), value: isPlan ? t("chat:status.modePlan") : t("chat:status.modeBuild"), tone: isPlan ? "accent" : "default" },
    { label: t("chat:status.permission"), value: permissionName, tone: state.permissionMode === "full" ? "warning" : "default" },
    { label: t("chat:status.workspace"), value: workspaceValue, tone: "success" },
    ...(chat.worktree
      ? [{
        label: t("chat:status.worktree"),
        value: chat.worktree.cleanedUpAt
          ? t("chat:status.worktreeCleaned", { branch: chat.worktree.branch })
          : chat.worktree.baseBranch
            ? `${chat.worktree.branch} ← ${chat.worktree.baseBranch}`
            : chat.worktree.branch,
        tone: (chat.worktree.cleanedUpAt ? "muted" : "accent") as LocalTone,
      }]
      : []),
    { label: t("chat:status.session"), value: `${state.sessionTitle.trim() || t("chat:newConversation")} (${chat.sessionId})`, tone: "default" },
    { label: t("chat:status.context"), value: contextValue, tone: contextTone },
  ];

  const tokens = state.contextUsage?.tokens;
  if (tokens) {
    const parts = [
      t("chat:status.breakdownSystem", { tokens: formatTokens(tokens.system) }),
      t("chat:status.breakdownTools", { tokens: formatTokens(tokens.tools) }),
      tokens.summary ? t("chat:status.breakdownSummary", { tokens: formatTokens(tokens.summary) }) : undefined,
      t("chat:status.breakdownMessages", { tokens: formatTokens(tokens.messages) }),
    ].filter(Boolean).join(" · ");
    rows.push({ label: t("chat:status.breakdown"), value: parts, tone: "muted" });
  }

  const micro = state.contextUsage?.microcompaction;
  if (micro && micro.prunedCount > 0) {
    rows.push({
      label: t("chat:status.microcompaction"),
      value: t("chat:status.microcompactedSummary", {
        count: micro.prunedCount,
        saved: formatTokens(micro.savedTokens),
      }),
      tone: "muted",
    });
  }

  const compaction = state.contextUsage?.compaction;
  if (compaction?.status === "end" && compaction.before !== undefined && compaction.after !== undefined) {
    const percent = compaction.before > 0
      ? Math.max(0, Math.round(((compaction.before - compaction.after) / compaction.before) * 100))
      : 0;
    rows.push({
      label: t("chat:status.compaction"),
      value: t("chat:status.compactedDelta", {
        before: formatTokens(compaction.before),
        after: formatTokens(compaction.after),
        percent,
      }),
      tone: "muted",
    });
  }

  const usage = state.sessionUsage;
  if (usage && (usage.totalTokens > 0 || usage.turns > 0)) {
    rows.push({
      label: t("chat:status.usage"),
      value: t("chat:status.usageSummary", {
        input: formatTokens(usage.inputTokens),
        output: formatTokens(usage.outputTokens),
        total: formatTokens(usage.totalTokens),
        turns: usage.turns,
      }),
      tone: "muted",
    });
    if (usage.costUsd !== undefined) {
      const amount = formatUsd(usage.costUsd);
      rows.push({
        label: t("chat:status.cost"),
        value: usage.cacheSavingsUsd && usage.cacheSavingsUsd > 0
          ? t("chat:status.costWithSavings", { amount, saved: formatUsd(usage.cacheSavingsUsd) })
          : amount,
        tone: "accent",
      });
    }
  }

  if (state.connection) {
    rows.push({
      label: t("chat:status.connection"),
      value: state.connection === "connected" ? t("chat:status.connected") : t("chat:status.reconnecting"),
      tone: state.connection === "connected" ? "success" : "warning",
    });
  }

  return {
    id,
    kind: "card",
    title: t("chat:status.title"),
    rows,
  };
}

export function buildHelpCard(id: string, t: Translate): LocalEntry {
  const rows: LocalCardRow[] = commands.map(command => {
    const hint = "argumentHintKey" in command ? t(command.argumentHintKey) : undefined;
    return {
      label: hint ? `${command.name} ${hint}` : command.name,
      value: t(command.description),
      tone: "default",
    };
  });
  rows.push({ label: t("chat:help.shellSyntax"), value: t("chat:help.shellDescription"), tone: "default" });
  rows.push({ label: t("chat:help.mentionSyntax"), value: t("chat:help.mentionDescription"), tone: "default" });
  return {
    id,
    kind: "card",
    title: t("chat:help.title"),
    rows,
    footer: t("chat:help.shortcuts"),
  };
}

function diffLineTone(kind: GitDiffSnapshot["diffLines"][number]["kind"]): LocalTone {
  switch (kind) {
    case "add": return "success";
    case "remove": return "error";
    case "hunk": return "accent";
    case "header": return "warning";
    default: return "muted";
  }
}

export function buildDiffCard(id: string, t: Translate, snapshot: GitDiffSnapshot): LocalEntry {
  if (!snapshot.isGitRepo) {
    return { id, kind: "notice", text: t("chat:diff.notGitRepo"), tone: "warning" };
  }
  if (snapshot.clean) {
    return { id, kind: "notice", text: t("chat:diff.clean"), tone: "success" };
  }
  const lines: LocalCardLine[] = [];
  if (snapshot.statusLines.length > 0) {
    lines.push({ text: t("chat:diff.statusHeading"), tone: "accent" });
    for (const line of snapshot.statusLines) {
      lines.push({ text: `  ${line}`, tone: "default" });
    }
  }
  if (snapshot.diffLines.length > 0) {
    lines.push({ text: t("chat:diff.changesHeading"), tone: "accent" });
    for (const line of snapshot.diffLines) {
      lines.push({ text: line.text, tone: diffLineTone(line.kind) });
    }
  }
  const footerParts = [
    snapshot.totalChangedFiles > 0 ? t("chat:diff.fileCount", { count: snapshot.totalChangedFiles }) : undefined,
    snapshot.truncated ? t("chat:diff.truncated") : undefined,
  ].filter(Boolean).join(" · ");
  return {
    id,
    kind: "card",
    title: t("chat:diff.title"),
    lines,
    footer: footerParts || undefined,
  };
}

export function buildShellRunningCard(id: string, t: Translate, command: string): LocalEntry {
  return {
    id,
    kind: "card",
    title: `! ${command}`,
    text: t("chat:shell.running"),
    tone: "muted",
  };
}

export function buildShellCard(id: string, t: Translate, result: LocalShellResult): LocalEntry {
  const outputLines: LocalCardLine[] = result.output
    ? result.output.split(/\r?\n/).map(line => ({
      text: line,
      tone: result.exitCode === 0 ? "default" : "error",
    }))
    : [{ text: t("chat:shell.noOutput"), tone: "muted" }];
  const footerParts = [
    t("chat:shell.exit", { code: result.exitCode }),
    formatDuration(result.durationMs),
    result.truncated ? t("chat:shell.truncated") : undefined,
  ].filter(Boolean).join(" · ");
  return {
    id,
    kind: "card",
    title: `! ${result.command}`,
    lines: outputLines,
    footer: footerParts,
  };
}
