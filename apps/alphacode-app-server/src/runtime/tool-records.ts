import { stripVTControlCharacters } from "node:util";
import type { ToolResultMessage } from "@alpha/adk/core";
import { parseMcpQualifiedToolName } from "@alpha/coding-agent";
import type { ToolDiffLine, ToolDiffPreview, ToolRecord, ToolSubagentSummary } from "../chat/contracts";

interface Call { id: string; name: string; arguments: Readonly<Record<string, unknown>> }
const codingTools = new Set(["run_command", "read_file", "edit_file", "create_file", "search", "list_files", "readSkill", "read_context", "update_plan", "delegate_task"]);
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function plain(value: string): string {
  // Only the preview is sanitized; canonical arguments and approval commands are untouched.
  return stripVTControlCharacters(value).replace(/\r\n?/g, "\n")
    // eslint-disable-next-line no-control-regex -- Tool previews must not emit terminal control bytes.
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "");
}

export function displayText(value: unknown, limit = 160): string {
  if (typeof value !== "string") return "";
  const text = plain(value).replace(/\s+/g, " ").trim();
  const characters = Array.from(text);
  return characters.length > limit ? `${characters.slice(0, limit - 1).join("")}…` : text;
}

function clipDiffLine(line: string): string {
  const clean = plain(line).replace(/\t/g, "  ");
  const chars = Array.from(clean);
  return chars.length > 200 ? `${chars.slice(0, 199).join("")}…` : clean;
}

function buildEditDiff(oldText: string, newText: string, maxLines = 16): ToolDiffPreview {
  const oldLines = plain(oldText).split("\n");
  const newLines = plain(newText).split("\n");
  let prefix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < oldLines.length - prefix
    && suffix < newLines.length - prefix
    && oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix++;
  }
  const removedSlice = oldLines.slice(prefix, oldLines.length - suffix);
  const addedSlice = newLines.slice(prefix, newLines.length - suffix);
  const all: ToolDiffLine[] = [];
  if (prefix > 0) {
    const ctx = oldLines[prefix - 1];
    if (ctx !== undefined) all.push({ kind: "context", text: clipDiffLine(ctx) });
  }
  for (const line of removedSlice) all.push({ kind: "remove", text: clipDiffLine(line) });
  for (const line of addedSlice) all.push({ kind: "add", text: clipDiffLine(line) });
  if (suffix > 0) {
    const ctx = oldLines[oldLines.length - suffix];
    if (ctx !== undefined) all.push({ kind: "context", text: clipDiffLine(ctx) });
  }
  return {
    lines: all.slice(0, maxLines),
    added: addedSlice.length,
    removed: removedSlice.length,
    truncated: all.length > maxLines,
  };
}

function buildCreateDiff(content: string, maxLines = 14): ToolDiffPreview {
  const lines = plain(content).split("\n");
  return {
    lines: lines.slice(0, maxLines).map(line => ({ kind: "add" as const, text: clipDiffLine(line) })),
    added: lines.length,
    removed: 0,
    truncated: lines.length > maxLines,
  };
}

export function createToolRecord(assistantId: string, call: Call): ToolRecord {
  const name = displayText(call.name, 80), args = call.arguments;
  const mcpParts = parseMcpQualifiedToolName(call.name);
  const command = call.name === "run_command" ? displayText(args.command, 512) : undefined;
  const path = displayText(args.path, 256) || undefined;
  const target = command
    || (call.name === "search" ? displayText(args.query, 256)
      : call.name === "readSkill" ? displayText(args.name, 64)
      : call.name === "update_plan" ? (Array.isArray(args.plan) ? (args.plan.length === 0 ? "clear" : `${args.plan.length} steps`) : "plan")
      : call.name === "delegate_task" ? (displayText(args.description, 160) || (args.profile === "general" ? "general" : "explore"))
      : mcpParts ? `${mcpParts.server}/${mcpParts.tool}`
      : path)
    || name;
  const subagentProfile = call.name === "delegate_task"
    ? (args.profile === "general" ? "general" : "explore")
    : undefined;
  const fallback = call.name === "run_command" ? `Run command: ${command || name}`
    : call.name === "read_file" ? `Read file: ${path || "file"}`
    : call.name === "readSkill" ? `Read skill: ${target}`
    : call.name === "edit_file" ? `Edit file: ${path || "file"}`
    : call.name === "create_file" ? `Create file: ${path || "file"}`
    : call.name === "search" ? `Search: ${target}`
    : call.name === "list_files" ? `List files: ${path || "."}`
    : call.name === "update_plan" ? "Update task plan"
    : call.name === "delegate_task" ? `Delegate (${subagentProfile}): ${target}`
    : mcpParts ? `MCP (${mcpParts.server}): ${mcpParts.tool}` : `Run tool: ${name}`;
  const description = displayText(args.description);
  const diff = call.name === "edit_file" && typeof args.oldText === "string" && typeof args.newText === "string"
    ? buildEditDiff(args.oldText, args.newText)
    : call.name === "create_file" && typeof args.content === "string"
      ? buildCreateDiff(args.content)
      : undefined;
  return {
    id: `${assistantId}:${call.id}`, assistantId, callId: call.id, name, target,
    description: description || displayText(fallback), descriptionSource: description ? "model" : "fallback",
    command, path, cwd: displayText(args.cwd, 256) || undefined, status: "queued",
    ...(diff ? { diff } : {}),
    ...(subagentProfile ? { subagent: { profile: subagentProfile, modelCalls: 0, toolCalls: 0 } } : {}),
  };
}

function preview(text: string): Pick<ToolRecord, "output" | "outputLines" | "omittedLines" | "truncated"> {
  const lines = plain(text).trimEnd().split("\n");
  const omittedLines = lines.length > 8 ? lines.length - 7 : 0;
  const selected = omittedLines ? [...lines.slice(0, 4), `… ${omittedLines} lines omitted …`, ...lines.slice(-3)] : lines;
  let clipped = false;
  const output = selected.map(line => {
    const chars = Array.from(line.replace(/\t/g, "  "));
    if (chars.length <= 240) return chars.join("");
    clipped = true;
    return `${chars.slice(0, 239).join("")}…`;
  }).join("\n");
  const outputLines = output.split("\n");
  if (omittedLines) outputLines.splice(4, 1);
  return { output, outputLines, omittedLines, truncated: clipped };
}

function codingOutput(name: string, data: Record<string, unknown>): string {
  if (name === "run_command") return [
    typeof data.stdout === "string" ? data.stdout.trimEnd() : "",
    typeof data.stderr === "string" && data.stderr ? `stderr:\n${data.stderr.trimEnd()}` : "",
  ].filter(Boolean).join("\n");
  if ((name === "read_file" || name === "read_context") && typeof data.content === "string") return data.content;
  if (name === "edit_file" && data.changed === true) return "File updated.";
  if (name === "create_file" && data.created === true) return "File created.";
  if (name === "update_plan") {
    if (data.cleared === true) return "Plan cleared.";
    const summary = typeof data.summary === "string" ? data.summary : "";
    const items = Array.isArray(data.items)
      ? data.items.flatMap(entry => {
        if (!isObject(entry) || typeof entry.step !== "string" || typeof entry.status !== "string") return [];
        const marker = entry.status === "completed" ? "[x]"
          : entry.status === "in_progress" ? "[>]"
          : entry.status === "cancelled" ? "[-]"
          : "[ ]";
        return [`${marker} ${displayText(entry.step, 160)}`];
      })
      : [];
    return [summary, ...items].filter(Boolean).join("\n");
  }
  if (name === "delegate_task") {
    const summary = typeof data.summary === "string" ? data.summary.trim() : "";
    const warning = typeof data.warning === "string" ? data.warning.trim() : "";
    return [summary, warning ? `Note: ${warning}` : ""].filter(Boolean).join("\n\n");
  }
  if (name.startsWith("mcp__")) {
    if (typeof data.output === "string") return data.output;
    if (typeof data.message === "string") return data.message;
  }
  return JSON.stringify(data, null, 2);
}

function parseSubagentSummary(data: Record<string, unknown>, fallbackProfile?: "explore" | "general"): ToolSubagentSummary | undefined {
  const profile = data.profile === "general" ? "general" : data.profile === "explore" ? "explore" : fallbackProfile;
  if (!profile) return undefined;
  const stats = isObject(data.stats) ? data.stats : undefined;
  const usage = stats && isObject(stats.usage) ? stats.usage : undefined;
  const modelCalls = typeof stats?.modelCalls === "number" && Number.isFinite(stats.modelCalls) ? Math.max(0, Math.floor(stats.modelCalls)) : 0;
  const toolCalls = typeof stats?.toolCalls === "number" && Number.isFinite(stats.toolCalls) ? Math.max(0, Math.floor(stats.toolCalls)) : 0;
  const filesChanged = typeof stats?.filesChanged === "number" && Number.isFinite(stats.filesChanged) ? Math.max(0, Math.floor(stats.filesChanged)) : undefined;
  const durationMs = typeof stats?.durationMs === "number" && Number.isFinite(stats.durationMs) ? Math.max(0, Math.round(stats.durationMs)) : undefined;
  const totalTokens = typeof usage?.totalTokens === "number" && Number.isFinite(usage.totalTokens) ? Math.max(0, Math.floor(usage.totalTokens)) : undefined;
  const status = typeof data.status === "string" ? displayText(data.status, 32) : undefined;
  return {
    profile,
    ...(status ? { status } : {}),
    modelCalls,
    toolCalls,
    ...(filesChanged !== undefined && filesChanged > 0 ? { filesChanged } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(totalTokens !== undefined && totalTokens > 0 ? { totalTokens } : {}),
  };
}

export function completeToolRecord(tool: ToolRecord, result: Pick<ToolResultMessage, "content" | "execution">): ToolRecord {
  const record: ToolRecord = { ...tool, status: result.execution };
  let output = result.content;
  if (result.execution === "denied") {
    let value: unknown;
    try { value = JSON.parse(result.content); } catch { /* Non-JSON denial reason. */ }
    if (isObject(value) && value.ok === false && typeof value.code === "string") {
      const code = displayText(value.code, 64);
      const detail = isObject(value.detail) ? value.detail : undefined;
      const reason = typeof detail?.reason === "string"
        ? displayText(detail.reason, 240)
        : typeof detail?.guidance === "string"
          ? displayText(detail.guidance, 240)
          : undefined;
      record.errorCode = code;
      record.error = reason ? `${code}: ${reason}` : code;
      output = reason || code;
    }
  }
  if ((codingTools.has(tool.name) || tool.name.startsWith("mcp__")) && result.execution === "succeeded") {
    let value: unknown;
    try { value = JSON.parse(result.content); } catch { /* Invalid known-tool results cannot imply success. */ }
    if (!isObject(value) || typeof value.ok !== "boolean") {
      record.status = "outcome_unknown";
      record.error = "Invalid tool result";
      record.errorCode = "INVALID_TOOL_RESULT";
    } else {
      const data = value.ok ? value.data : value.detail;
      record.status = value.ok ? "succeeded" : "failed";
      if (!value.ok) { record.error = displayText(value.code) || "Tool reported failure"; record.errorCode = displayText(value.code) || "TOOL_FAILED"; }
      if (isObject(data)) {
        output = codingOutput(tool.name, data);
        if (tool.name === "delegate_task") {
          const parsed = parseSubagentSummary(data, tool.subagent?.profile);
          if (parsed) record.subagent = parsed;
        }
        if (value.ok && tool.name === "edit_file" && data.changed === true) record.summaryCode = "FILE_UPDATED";
        if (value.ok && tool.name === "create_file" && data.created === true) record.summaryCode = "FILE_CREATED";
        record.truncated = data.truncated === true || (tool.name === "read_context" && data.hasMore === true);
        record.outputIncomplete = data.outputIncomplete === true || (tool.name === "read_context" && data.complete === false);
        if (typeof data.exitCode === "number" && Number.isInteger(data.exitCode)) {
          record.exitCode = data.exitCode;
          if (data.exitCode !== 0) record.status = "failed";
        }
      } else output = record.error || "";
      if (tool.name === "run_command" && value.ok && record.exitCode === undefined) {
        record.status = "outcome_unknown";
        record.error = "Command exit code unavailable";
        record.errorCode = "COMMAND_EXIT_UNAVAILABLE";
      }
      if (Array.isArray(value.hookFeedback)) {
        const feedbackLines = value.hookFeedback
          .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
          .map(item => `hook: ${displayText(item, 240)}`);
        if (feedbackLines.length > 0) {
          output = output ? `${output}\n${feedbackLines.join("\n")}` : feedbackLines.join("\n");
        }
      }
    }
  }
  const limited = preview(output);
  return { ...record, ...limited, truncated: record.truncated || limited.truncated };
}
