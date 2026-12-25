import type { Translate } from "./instance";

export interface Notice { code: string; params?: Record<string, string | number> }
export interface CostLocalResult {
  modelId: string;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  turns: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  uncachedInputTokens?: number;
  totalUsd?: number;
  inputUsd?: number;
  outputUsd?: number;
  cacheReadUsd?: number;
  cacheWriteUsd?: number;
  cacheSavingsUsd?: number;
  pricingSource?: "builtin" | "custom";
  maxBudgetUsd?: number;
}

export interface LocalResult {
  kind: "skills" | "permission" | "compact" | "cost";
  compact?: {
    status: "end" | "skip";
    before?: number;
    after?: number;
    focus?: string;
  };
  cost?: CostLocalResult;
  skills?: readonly { name: string; description: string; argumentHint?: string; userInvocable: boolean; disableModelInvocation?: boolean }[];
  diagnostics?: readonly { severity: string; code: string; path: string; field?: string }[];
}
const outcomes = {
  completed: "chat:outcome.completed", refused: "chat:outcome.refused", incomplete: "chat:outcome.incomplete",
  unknown: "chat:outcome.unknown", limited: "chat:outcome.limited", cancelled: "chat:outcome.cancelled", failed: "chat:outcome.failed",
} as const;
const statuses = {
  queued: "tools:status.queued", running: "tools:status.running", awaiting_approval: "tools:status.awaiting_approval",
  succeeded: "tools:status.succeeded", failed: "tools:status.failed", denied: "tools:status.denied",
  not_executed: "tools:status.not_executed", outcome_unknown: "tools:status.outcome_unknown",
} as const;
export function presentStatus(t: Translate, code: string) {
  return Object.hasOwn(statuses, code) ? t(statuses[code as keyof typeof statuses]) : code;
}
function formatLimit(value: string | number | undefined): string {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value.toLocaleString("en-US");
  if (typeof value === "string" && value.trim()) return value.trim();
  return "";
}

export function presentNote(t: Translate, message: { note?: string; noteCode?: string; noteParams?: Record<string, string | number>; tool?: { status: string } }) {
  if (message.tool) return presentStatus(t, message.tool.status);
  const params = message.noteParams;
  if (message.noteCode === "INCOMPLETE_PREVIEW") return t("chat:note.preview");
  if (message.noteCode === "RESPONSE_STEERED") return t("chat:note.steered");
  if (message.noteCode === "RESPONSE_TRUNCATED_TOOL") {
    const tool = typeof params?.tool === "string" ? params.tool.trim() : "";
    const limit = formatLimit(params?.limit);
    if (tool && limit) return t("chat:note.truncatedTool", { tool, limit });
    if (limit) return t("chat:note.truncatedToolNoTool", { limit });
    if (tool) return t("chat:note.truncatedToolNoLimit", { tool });
    return t("chat:note.truncatedToolGeneric");
  }
  if (message.noteCode === "RESPONSE_TRUNCATED_LENGTH") {
    const limit = formatLimit(params?.limit);
    return limit ? t("chat:note.truncatedLength", { limit }) : t("chat:note.truncatedLengthNoLimit");
  }
  if (message.noteCode === "RESPONSE_TRUNCATED_CONTEXT") return t("chat:note.truncatedContext");
  if (message.noteCode === "RESPONSE_INCOMPLETE") {
    const reason = typeof params?.reason === "string" ? params.reason.trim() : "";
    return reason ? t("chat:note.incompleteReason", { reason }) : t("chat:note.incomplete");
  }
  if (message.noteCode === "refused") {
    const detail = typeof params?.detail === "string" ? params.detail.trim() : "";
    return detail ? t("chat:note.refusedDetail", { detail }) : t("chat:outcome.refused");
  }
  if (message.noteCode === "unknown") {
    const reason = typeof params?.reason === "string" ? params.reason.trim() : "";
    return reason ? t("chat:note.unknownReason", { reason }) : t("chat:outcome.unknown");
  }
  if (message.noteCode && Object.hasOwn(outcomes, message.noteCode)) return t(outcomes[message.noteCode as keyof typeof outcomes]);
  return message.note ?? "";
}
export function presentNotice(t: Translate, notice?: Notice, fallback = "") {
  if (!notice) return fallback;
  switch (notice.code) {
    case "SESSION_UNSAVED": return t("errors:unsaved");
    case "EXECUTION_UNCONFIRMED": return t("errors:blocked");
    case "PERMISSION_SAVE_FAILED": return t("errors:permissionSave", { code: notice.params?.cause ?? "UNEXPECTED_ERROR" });
    case "EXIT_FAILED": return t("errors:exit");
    case "OPEN_BROWSER": return t("errors:openBrowser", { url: notice.params?.url ?? "" });
    case "SERVER_DISCONNECTED": case "SERVER_UNAVAILABLE": return t("errors:disconnected");
    case "BUDGET_EXCEEDED": return t("errors:budgetExceeded");
    case "TOOL_INPUT_INVALID": return notice.params?.detail
      ? t("errors:toolInput", { detail: String(notice.params.detail) })
      : t("errors:generic", { code: notice.code });
    default: return t("errors:generic", { code: notice.code });
  }
}

export interface TurnErrorPresentation {
  title: string;
  description: string;
}

const blockingNoteCodes = new Set([
  "RESPONSE_TRUNCATED_TOOL",
  "RESPONSE_TRUNCATED_LENGTH",
  "RESPONSE_TRUNCATED_CONTEXT",
  "RESPONSE_INCOMPLETE",
  "incomplete",
  "RESPONSE_REFUSED",
  "refused",
  "RESPONSE_UNKNOWN",
  "unknown",
  "RUN_LIMIT_MODEL_CALLS",
  "RUN_LIMIT_TOOL_CALLS",
  "RUN_LIMIT_HISTORY",
  "RUN_LIMITED",
  "limited",
  "MODEL_FAILED",
  "REQUEST_FAILED",
  "RESPONSE_FAILED",
  "MODEL_PROTOCOL",
  "MODEL_OUTPUT_TOO_LARGE",
  "MODEL_TOOL_BATCH_TOO_LARGE",
  "CONTEXT_LIMIT",
  "CONTEXT_LENGTH_EXCEEDED",
  "BUDGET_EXCEEDED",
  "PROVIDER_NOT_FOUND",
  "MODEL_NOT_FOUND",
  "SECRET_MISSING",
  "CONFIG_INVALID",
  "TOOL_INPUT_INVALID",
  "failed",
]);

export function isBlockingNoteCode(code?: string): boolean {
  return Boolean(code && blockingNoteCodes.has(code));
}

export function presentTurnError(t: Translate, notice?: Notice, fallback = ""): TurnErrorPresentation {
  const code = notice?.code;
  const detail = notice?.params?.detail ? String(notice.params.detail).trim() : "";
  switch (code) {
    case "MODEL_FAILED":
    case "REQUEST_FAILED":
    case "RESPONSE_FAILED":
    case "MODEL_PROTOCOL":
    case "MODEL_OUTPUT_TOO_LARGE":
    case "MODEL_TOOL_BATCH_TOO_LARGE":
    case "failed":
      return {
        title: t("errors:turn.modelTitle"),
        description: detail || t("errors:turn.modelDescription"),
      };
    case "CONTEXT_LIMIT":
    case "CONTEXT_LENGTH_EXCEEDED":
    case "RESPONSE_TRUNCATED_CONTEXT":
      return {
        title: t("errors:turn.contextTitle"),
        description: detail || t("errors:turn.contextDescription"),
      };
    case "BUDGET_EXCEEDED":
      return {
        title: t("errors:turn.budgetTitle"),
        description: t("errors:budgetExceeded"),
      };
    case "PROVIDER_NOT_FOUND":
    case "MODEL_NOT_FOUND":
    case "SECRET_MISSING":
    case "CONFIG_INVALID":
      return {
        title: t("errors:turn.configTitle"),
        description: detail || t("errors:turn.configDescription", { code }),
      };
    case "TOOL_INPUT_INVALID":
      return {
        title: t("errors:turn.toolInputTitle"),
        description: presentNotice(t, notice, fallback),
      };
    case "SESSION_UNSAVED":
      return {
        title: t("errors:turn.unsavedTitle"),
        description: t("errors:unsaved"),
      };
    case "EXECUTION_UNCONFIRMED":
      return {
        title: t("errors:turn.blockedTitle"),
        description: t("errors:blocked"),
      };
    case "PERMISSION_SAVE_FAILED":
      return {
        title: t("errors:turn.permissionTitle"),
        description: presentNotice(t, notice, fallback),
      };
    case "SERVER_DISCONNECTED":
    case "SERVER_UNAVAILABLE":
      return {
        title: t("errors:turn.disconnectedTitle"),
        description: t("errors:disconnected"),
      };
    case "RESPONSE_TRUNCATED_TOOL": {
      const tool = typeof notice?.params?.tool === "string" ? notice.params.tool.trim() : "";
      const limit = formatLimit(notice?.params?.limit);
      return {
        title: t("errors:turn.truncatedToolTitle"),
        description: tool && limit
          ? t("errors:turn.truncatedToolDescription", { tool, limit })
          : limit
            ? t("errors:turn.truncatedToolNoToolDescription", { limit })
            : tool
              ? t("errors:turn.truncatedToolNoLimitDescription", { tool })
              : t("errors:turn.truncatedToolGenericDescription"),
      };
    }
    case "RESPONSE_TRUNCATED_LENGTH": {
      const limit = formatLimit(notice?.params?.limit);
      return {
        title: t("errors:turn.truncatedTitle"),
        description: limit
          ? t("errors:turn.truncatedLengthDescription", { limit })
          : t("errors:turn.truncatedLengthNoLimitDescription"),
      };
    }
    case "RESPONSE_INCOMPLETE":
    case "incomplete": {
      const reason = typeof notice?.params?.reason === "string" ? notice.params.reason.trim() : "";
      return {
        title: t("errors:turn.incompleteTitle"),
        description: reason
          ? t("errors:turn.incompleteDescription", { reason })
          : t("errors:turn.incompleteGenericDescription"),
      };
    }
    case "RUN_LIMIT_MODEL_CALLS":
      return {
        title: t("errors:turn.limitedTitle"),
        description: t("errors:turn.limitedModelCalls"),
      };
    case "RUN_LIMIT_TOOL_CALLS":
      return {
        title: t("errors:turn.limitedTitle"),
        description: t("errors:turn.limitedToolCalls"),
      };
    case "RUN_LIMIT_HISTORY":
      return {
        title: t("errors:turn.limitedTitle"),
        description: t("errors:turn.limitedHistory"),
      };
    case "RUN_LIMITED":
    case "limited": {
      const reason = typeof notice?.params?.reason === "string" ? notice.params.reason.trim() : "";
      return {
        title: t("errors:turn.limitedTitle"),
        description: reason ? t("errors:turn.limitedGeneric", { reason }) : t("errors:turn.limitedGenericNoReason"),
      };
    }
    case "RESPONSE_REFUSED":
    case "refused":
      return {
        title: t("errors:turn.refusedTitle"),
        description: detail || t("errors:turn.refusedDescription"),
      };
    case "RESPONSE_UNKNOWN":
    case "unknown": {
      const reason = typeof notice?.params?.reason === "string" ? notice.params.reason.trim() : "";
      return {
        title: t("errors:turn.unknownTitle"),
        description: reason
          ? t("errors:turn.unknownDescription", { reason })
          : t("errors:turn.unknownGenericDescription"),
      };
    }
    default:
      return {
        title: t("errors:turn.defaultTitle"),
        description: detail || presentNotice(t, notice, fallback),
      };
  }
}
interface DisplayTool {
  name: string; description: string; descriptionSource?: string; target?: string; path?: string; command?: string;
  output?: string; summaryCode?: string; outputLines?: readonly string[]; omittedLines?: number;
  error?: string; errorCode?: string;
}
const descriptions = {
  run_command: "tools:description.command", read_file: "tools:description.read", edit_file: "tools:description.edit",
  create_file: "tools:description.create", search: "tools:description.search", list_files: "tools:description.list",
  readSkill: "tools:description.skill", update_plan: "tools:description.plan", delegate_task: "tools:description.subagent",
  task_output: "tools:description.taskOutput", task_stop: "tools:description.taskStop",
  ui: "tools:description.renderHtml",
  html_render: "tools:description.renderHtml", html_preview: "tools:description.previewHtml",
  render_html: "tools:description.renderHtml", preview_html: "tools:description.previewHtml",
  ui_check: "tools:description.checkUi", ui_component_docs: "tools:description.uiDocs",
} as const;
export function presentToolDescription(t: Translate, tool: DisplayTool) {
  if (tool.descriptionSource !== "fallback") return tool.description || tool.name;
  const key = Object.hasOwn(descriptions, tool.name) ? descriptions[tool.name as keyof typeof descriptions] : "tools:description.other";
  return t(key, { target: tool.target || tool.command || tool.path || tool.name });
}
export function presentToolOutput(t: Translate, tool: DisplayTool) {
  if (tool.summaryCode === "FILE_UPDATED") return t("tools:result.updated");
  if (tool.summaryCode === "FILE_CREATED") return t("tools:result.created");
  if (!tool.outputLines) return tool.output ?? "";
  const lines = [...tool.outputLines];
  if (tool.omittedLines) lines.splice(4, 0, t("tools:omission", { count: tool.omittedLines }));
  return lines.join("\n");
}
export function presentToolError(t: Translate, tool: DisplayTool) {
  switch (tool.errorCode) {
    case "INVALID_TOOL_RESULT": return t("tools:invalidResult");
    case "COMMAND_EXIT_UNAVAILABLE": return t("tools:missingExit");
    case "TOOL_FAILED": return t("tools:reportedFailure");
    default: return tool.error ?? "";
  }
}
function formatCompactTokens(value: number): string {
  if (value >= 1_000_000) return `${Number((value / 1_000_000).toFixed(2))}M`;
  if (value >= 1_000) return `${Number((value / 1_000).toFixed(1))}K`;
  return String(value);
}
function formatCompactUsd(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return "$0.00";
  if (usd < 0.0001) return "<$0.0001";
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  if (usd < 0.1) return `$${usd.toFixed(3)}`;
  return `$${usd.toFixed(2)}`;
}
export function presentLocalResult(t: Translate, result: LocalResult) {
  if (result.kind === "cost" && result.cost) {
    const c = result.cost;
    const lines: string[] = [
      t("skills:cost.title", { model: c.modelId }),
      t("skills:cost.tokens", {
        turns: c.turns,
        total: formatCompactTokens(c.totalTokens),
        input: formatCompactTokens(c.inputTokens),
        output: formatCompactTokens(c.outputTokens),
      }),
    ];
    if (c.totalUsd !== undefined) {
      const sourceLabel = c.pricingSource === "custom" ? t("skills:cost.sourceCustom") : t("skills:cost.sourceBuiltin");
      lines.push(t("skills:cost.spend", { amount: formatCompactUsd(c.totalUsd), source: sourceLabel }));
      const parts: string[] = [
        t("skills:cost.partInput", { tokens: formatCompactTokens(c.uncachedInputTokens ?? c.inputTokens), amount: formatCompactUsd(c.inputUsd ?? 0) }),
        ...(c.cacheReadTokens ? [t("skills:cost.partCacheRead", { tokens: formatCompactTokens(c.cacheReadTokens), amount: formatCompactUsd(c.cacheReadUsd ?? 0) })] : []),
        ...(c.cacheWriteTokens ? [t("skills:cost.partCacheWrite", { tokens: formatCompactTokens(c.cacheWriteTokens), amount: formatCompactUsd(c.cacheWriteUsd ?? 0) })] : []),
        t("skills:cost.partOutput", { tokens: formatCompactTokens(c.outputTokens), amount: formatCompactUsd(c.outputUsd ?? 0) }),
      ];
      lines.push(t("skills:cost.breakdown", { detail: parts.join(" · ") }));
      if (c.cacheSavingsUsd !== undefined && c.cacheSavingsUsd > 0) {
        lines.push(t("skills:cost.cacheSavings", { saved: formatCompactUsd(c.cacheSavingsUsd) }));
      }
    } else {
      lines.push(t("skills:cost.unavailable"));
    }
    if (c.maxBudgetUsd !== undefined) {
      lines.push(t("skills:cost.budgetCap", { limit: formatCompactUsd(c.maxBudgetUsd) }));
    }
    return lines.join("\n");
  }
  if (result.kind === "compact") {
    const info = result.compact;
    if (info?.before !== undefined && info?.after !== undefined) {
      const savedPercent = info.before > 0 ? Math.max(0, Math.round(((info.before - info.after) / info.before) * 100)) : 0;
      const params = { before: formatCompactTokens(info.before), after: formatCompactTokens(info.after), savedPercent };
      return info.focus
        ? t("skills:compactResultWithDeltaAndFocus", { ...params, focus: info.focus })
        : t("skills:compactResultWithDelta", params);
    }
    if (info?.focus) return t("skills:compactResultWithFocus", { focus: info.focus });
    return t("skills:compactResult");
  }
  if (result.kind === "permission") return t("skills:permissionHint");
  return [t("skills:title"), ...(result.skills ?? []).map(skill =>
    `/${skill.name}${skill.argumentHint ? ` ${skill.argumentHint}` : ""} — ${skill.description}${!skill.userInvocable ? ` (${t("skills:modelOnly")})` : skill.disableModelInvocation ? ` (${t("skills:manualOnly")})` : ""}`),
    ...(!result.skills?.length ? [t("skills:none")] : []),
    ...(result.diagnostics ?? []).map(d => `${d.severity}: ${d.code} — ${d.path}${d.field ? ` (${d.field})` : ""}`),
    t("skills:configure")].join("\n");
}
