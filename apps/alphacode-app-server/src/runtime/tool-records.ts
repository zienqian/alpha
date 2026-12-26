import { stripVTControlCharacters } from "node:util";
import type { ToolResultMessage } from "@alpha/adk/core";
import { parseMcpQualifiedToolName } from "@alpha/coding-agent";
import type { ToolDiffLine, ToolDiffPreview, ToolEditMatchStrategy, ToolHtmlPreview, ToolRecord, ToolSubagentSummary } from "../chat/contracts";

interface Call { id: string; name: string; arguments: Readonly<Record<string, unknown>> }
const codingTools = new Set(["run_command", "monitor", "task_output", "task_stop", "read_file", "edit_file", "create_file", "search", "list_files", "readSkill", "read_context", "update_plan", "delegate_task", "ui", "html_render", "html_preview", "render_html", "preview_html", "ui_check", "ui_component_docs"]);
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

function buildMultiEditDiff(edits: readonly { oldText: string; newText: string }[], maxLines = 20): ToolDiffPreview {
  const combined: ToolDiffLine[] = [];
  let added = 0;
  let removed = 0;
  let truncated = false;

  for (let i = 0; i < edits.length; i++) {
    const entry = edits[i];
    if (!entry) continue;
    const hunk = buildEditDiff(entry.oldText, entry.newText, maxLines);
    added += hunk.added;
    removed += hunk.removed;
    if (hunk.truncated) truncated = true;

    if (combined.length < maxLines) {
      if (i > 0 && combined.length < maxLines) {
        combined.push({ kind: "context", text: "…" });
      }
      const remaining = maxLines - combined.length;
      if (hunk.lines.length > remaining) truncated = true;
      combined.push(...hunk.lines.slice(0, remaining));
    } else if (hunk.lines.length > 0) {
      truncated = true;
    }
  }

  return {
    lines: combined,
    added,
    removed,
    truncated,
    ...(edits.length > 1 ? { edits: edits.length } : {}),
  };
}

function extractEditHunks(args: Readonly<Record<string, unknown>>): { oldText: string; newText: string }[] | undefined {
  if (typeof args.oldText === "string" && typeof args.newText === "string") {
    return [{ oldText: args.oldText, newText: args.newText }];
  }
  if (!Array.isArray(args.edits) || args.edits.length === 0) return undefined;
  const hunks: { oldText: string; newText: string }[] = [];
  for (const item of args.edits) {
    if (!isObject(item) || typeof item.oldText !== "string" || typeof item.newText !== "string") continue;
    hunks.push({ oldText: item.oldText, newText: item.newText });
  }
  return hunks.length > 0 ? hunks : undefined;
}

function isMatchStrategy(value: unknown): value is ToolEditMatchStrategy {
  return value === "exact"
    || value === "crlf"
    || value === "line-trimmed"
    || value === "indent-flexible"
    || value === "mixed";
}

function formatEditFailureDetail(detail: Record<string, unknown>): string | undefined {
  const parts: string[] = [];
  if (typeof detail.editIndex === "number" && Number.isInteger(detail.editIndex)) {
    const total = typeof detail.editsTotal === "number" && Number.isInteger(detail.editsTotal)
      ? `/${detail.editsTotal}`
      : "";
    parts.push(`Edit #${detail.editIndex + 1}${total}`);
  }
  if (typeof detail.matchCount === "number" && Number.isInteger(detail.matchCount)) {
    const lineNums = Array.isArray(detail.lineNumbers)
      ? detail.lineNumbers.filter((n): n is number => typeof n === "number" && Number.isInteger(n))
      : [];
    const linesSuffix = lineNums.length > 0 ? ` (lines ${lineNums.join(", ")})` : "";
    parts.push(`Matched ${detail.matchCount} times${linesSuffix}`);
  }
  if (Array.isArray(detail.nearestMatches) && detail.nearestMatches.length > 0) {
    const previews = detail.nearestMatches
      .filter(isObject)
      .slice(0, 2)
      .map(match => {
        const start = typeof match.startLine === "number" ? match.startLine : undefined;
        const end = typeof match.endLine === "number" ? match.endLine : undefined;
        const pct = typeof match.score === "number" ? ` (${Math.round(match.score * 100)}%)` : "";
        const text = typeof match.preview === "string" ? `: ${displayText(match.preview, 80)}` : "";
        const range = start !== undefined ? (end !== undefined && end !== start ? `lines ${start}-${end}` : `line ${start}`) : "match";
        return `Nearest ${range}${pct}${text}`;
      });
    if (previews.length > 0) parts.push(previews.join("\n"));
  }
  if (typeof detail.hint === "string" && detail.hint.trim().length > 0) {
    parts.push(displayText(detail.hint, 240));
  }
  return parts.length > 0 ? parts.join("\n") : undefined;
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
  const command = (call.name === "run_command" || call.name === "monitor") ? displayText(args.command, 512) : undefined;
  const path = displayText(args.path, 256) || undefined;
  const target = (call.name === "monitor" ? (displayText(args.description, 160) || command) : command)
    || (call.name === "search" ? (displayText(args.query, 256) || path || ".")
      : call.name === "readSkill" ? displayText(args.name, 64)
      : call.name === "update_plan" ? (Array.isArray(args.plan) ? (args.plan.length === 0 ? "clear" : `${args.plan.length} steps`) : "plan")
      : call.name === "delegate_task" ? (displayText(args.description, 160) || (args.profile === "general" ? "general" : "explore"))
      : call.name === "task_output" ? (displayText(args.taskId, 64) || "all tasks")
      : call.name === "task_stop" ? (displayText(args.taskId, 64) || "task")
      : call.name === "ui" ? (
        args.action === "docs" ? (displayText(args.name, 80) || "UI component")
          : args.action === "check" ? "IUI markup"
          : (displayText(args.title, 160) || path || "HTML preview")
      )
      : call.name === "html_render" || call.name === "html_preview" || call.name === "render_html" || call.name === "preview_html" ? (displayText(args.title, 160) || path || "HTML preview")
      : call.name === "ui_component_docs" ? (displayText(args.name, 80) || "UI component")
      : call.name === "ui_check" ? "IUI markup"
      : mcpParts ? `${mcpParts.server}/${mcpParts.tool}`
      : path)
    || name;
  const subagentProfile = call.name === "delegate_task"
    ? (args.profile === "general" ? "general" : "explore")
    : undefined;
  const isCreateEdit = call.name === "edit_file" && typeof args.content === "string";
  const isListSearch = call.name === "search" && args.query === undefined;
  const fallback = call.name === "run_command" ? `Run command: ${command || name}`
    : call.name === "monitor" ? `Monitor: ${target}`
    : call.name === "read_file" ? `Read file: ${path || "file"}`
    : call.name === "readSkill" ? `Read skill: ${target}`
    : isCreateEdit || call.name === "create_file" ? `Create file: ${path || "file"}`
    : call.name === "edit_file" ? `Edit file: ${path || "file"}`
    : isListSearch || call.name === "list_files" ? `List files: ${path || "."}`
    : call.name === "search" ? `Search: ${target}`
    : call.name === "update_plan" ? "Update task plan"
    : call.name === "delegate_task" ? `Delegate (${subagentProfile}): ${target}`
    : call.name === "task_output" ? `Check background task: ${target}`
    : call.name === "task_stop" ? `Stop background task: ${target}`
    : call.name === "ui" ? (
      args.action === "render" ? `Render preview: ${target}`
        : args.action === "preview" ? `Inspect preview: ${target}`
        : args.action === "docs" ? `Look up UI component: ${target}`
        : "Validate Intelligent UI markup"
    )
    : call.name === "html_render" || call.name === "render_html" ? `Render preview: ${target}`
    : call.name === "html_preview" || call.name === "preview_html" ? `Inspect preview: ${target}`
    : call.name === "ui_component_docs" ? `Look up UI component: ${target}`
    : call.name === "ui_check" ? "Validate Intelligent UI markup"
    : mcpParts ? `MCP (${mcpParts.server}): ${mcpParts.tool}` : `Run tool: ${name}`;
  const description = displayText(args.description);
  const editHunks = call.name === "edit_file" ? extractEditHunks(args) : undefined;
  const firstEditHunk = editHunks?.length === 1 ? editHunks[0] : undefined;
  const diff = firstEditHunk
    ? buildEditDiff(firstEditHunk.oldText, firstEditHunk.newText)
    : editHunks && editHunks.length > 1
      ? buildMultiEditDiff(editHunks)
      : (isCreateEdit || call.name === "create_file") && typeof args.content === "string"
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

function formatPlanDataOutput(data: Record<string, unknown>): string {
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

function codingOutput(name: string, data: Record<string, unknown>): string {
  if (name === "run_command") {
    const stdout = typeof data.stdout === "string" ? data.stdout.trimEnd() : "";
    const stderr = typeof data.stderr === "string" && data.stderr ? `stderr:\n${data.stderr.trimEnd()}` : "";
    if (data.background === true) {
      const taskId = typeof data.taskId === "string" ? data.taskId : "background";
      const header = data.autoBackgrounded === true
        ? `Moved to background (${taskId})${typeof data.timeoutMs === "number" ? ` after ${Math.round(data.timeoutMs / 1000)}s` : ""}`
        : `Running in background (${taskId})`;
      const logLine = typeof data.outputPath === "string" && data.outputPath ? `log: ${data.outputPath}` : "";
      return [header, logLine, stdout, stderr].filter(Boolean).join("\n");
    }
    if (!stderr && stdout.startsWith("{") && stdout.includes("\"cleared\"") && stdout.includes("\"items\"")) {
      try {
        const parsed = JSON.parse(stdout) as unknown;
        if (isObject(parsed) && parsed.ok === true && (typeof parsed.cleared === "boolean" || Array.isArray(parsed.items))) {
          return formatPlanDataOutput(parsed);
        }
      } catch {
        // Fall through to raw stdout display.
      }
    }
    return [stdout, stderr].filter(Boolean).join("\n");
  }
  if (name === "monitor") {
    const taskId = typeof data.taskId === "string" ? data.taskId : "monitor";
    const description = typeof data.description === "string" && data.description ? `: ${displayText(data.description, 160)}` : "";
    const timeoutLabel = typeof data.timeoutMs === "number" ? ` (deadline ${Math.round(data.timeoutMs / 1000)}s)` : "";
    const header = `Monitoring (${taskId})${description}${timeoutLabel}`;
    const logLine = typeof data.outputPath === "string" && data.outputPath ? `log: ${data.outputPath}` : "";
    return [header, logLine].filter(Boolean).join("\n");
  }
  if (name === "task_output") {
    if (Array.isArray(data.tasks)) {
      if (data.tasks.length === 0) return "No background tasks.";
      return data.tasks
        .filter(isObject)
        .map(task => {
          const id = typeof task.taskId === "string" ? task.taskId : "?";
          const status = typeof task.status === "string" ? task.status : "unknown";
          const cmd = typeof task.command === "string" ? displayText(task.command, 100) : "";
          const exit = typeof task.exitCode === "number" ? ` exit=${task.exitCode}` : "";
          return `${id} [${status}${exit}] ${cmd}`.trim();
        })
        .join("\n");
    }
    const taskId = typeof data.taskId === "string" ? data.taskId : "task";
    const status = typeof data.status === "string" ? data.status : "unknown";
    const exit = typeof data.exitCode === "number" ? `, exitCode=${data.exitCode}` : "";
    const header = `${taskId}: ${status}${exit}`;
    const stdout = typeof data.stdout === "string" ? data.stdout.trimEnd() : "";
    const stderr = typeof data.stderr === "string" && data.stderr ? `stderr:\n${data.stderr.trimEnd()}` : "";
    return [header, stdout, stderr].filter(Boolean).join("\n");
  }
  if (name === "task_stop") {
    const taskId = typeof data.taskId === "string" ? data.taskId : "task";
    const status = typeof data.status === "string" ? data.status : "killed";
    const header = data.alreadyExited === true ? `${taskId}: already exited (${status})` : `${taskId}: stopped (${status})`;
    const stdout = typeof data.stdout === "string" ? data.stdout.trimEnd() : "";
    const stderr = typeof data.stderr === "string" && data.stderr ? `stderr:\n${data.stderr.trimEnd()}` : "";
    return [header, stdout, stderr].filter(Boolean).join("\n");
  }
  if (name === "read_file" && data.kind === "image") {
    const mediaType = typeof data.mediaType === "string" ? data.mediaType : "image/*";
    const size = typeof data.size === "number" && Number.isFinite(data.size)
      ? (data.size < 1024 ? `${data.size} B` : data.size < 1024 * 1024 ? `${(data.size / 1024).toFixed(1)} KB` : `${(data.size / (1024 * 1024)).toFixed(1)} MB`)
      : "";
    const path = typeof data.path === "string" ? data.path : "";
    return `Image (${[mediaType, size].filter(Boolean).join(", ")})${path ? `: ${path}` : ""}`;
  }
  if ((name === "read_file" || name === "read_context" || name === "readSkill") && typeof data.content === "string") return data.content;
  if (name === "edit_file") {
    if (data.created === true) return "File created.";
    if (data.changed === true) {
      const editsApplied = typeof data.editsApplied === "number" && data.editsApplied > 1 ? data.editsApplied : undefined;
      const strategy = isMatchStrategy(data.matchStrategy) && data.matchStrategy !== "exact" ? data.matchStrategy : undefined;
      if (editsApplied && strategy) return `File updated (${editsApplied} edits, ${strategy}).`;
      if (editsApplied) return `File updated (${editsApplied} edits).`;
      if (strategy) return `File updated (${strategy}).`;
      return "File updated.";
    }
    const failureText = formatEditFailureDetail(data);
    if (failureText) return failureText;
  }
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
  if (name === "html_render" || name === "render_html") {
    const title = typeof data.title === "string" ? displayText(data.title, 160) : "HTML preview";
    const height = typeof data.height === "number" && Number.isFinite(data.height) ? `${Math.round(data.height)}px` : "";
    const sourcePath = typeof data.sourcePath === "string" ? displayText(data.sourcePath, 160) : "";
    return [title, sourcePath, height].filter(Boolean).join(" · ");
  }
  if (name === "html_preview" || name === "preview_html") {
    const height = typeof data.contentHeight === "number" && Number.isFinite(data.contentHeight) ? `height: ${Math.round(data.contentHeight)}px` : "";
    const mode = data.headlessAvailable === true ? "headless verified" : "static check";
    const errs = typeof data.errors === "string" && data.errors.trim() ? `errors: ${displayText(data.errors, 200)}` : "";
    return [mode, height, errs].filter(Boolean).join(" · ");
  }
  if (name === "ui_check") {
    const valid = data.valid === true;
    const errs = typeof data.errors === "number" ? data.errors : 0;
    const warns = typeof data.warnings === "number" ? data.warnings : 0;
    return valid
      ? (warns > 0 ? `valid (${warns} warning${warns === 1 ? "" : "s"})` : "valid")
      : `${errs} error${errs === 1 ? "" : "s"}${warns > 0 ? `, ${warns} warning${warns === 1 ? "" : "s"}` : ""}`;
  }
  if (name === "ui_component_docs" && typeof data.docs === "string") {
    return data.docs;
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

function parseHtmlPreview(data: Record<string, unknown>, fallbackTitle?: string): ToolHtmlPreview | undefined {
  const artifactRef = typeof data.artifactRef === "string" && data.artifactRef.startsWith("context://")
    ? data.artifactRef
    : undefined;
  if (!artifactRef) return undefined;
  const title = typeof data.title === "string" && data.title.trim()
    ? displayText(data.title, 200)
    : displayText(fallbackTitle ?? "HTML preview", 200) || "HTML preview";
  const height = typeof data.height === "number" && Number.isFinite(data.height)
    ? Math.max(80, Math.min(2000, Math.round(data.height)))
    : undefined;
  const sourcePath = typeof data.sourcePath === "string" && data.sourcePath.trim()
    ? displayText(data.sourcePath, 256)
    : undefined;
  return {
    artifactRef,
    title,
    ...(height !== undefined ? { height } : {}),
    ...(sourcePath ? { sourcePath } : {}),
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
        if (value.ok && tool.name === "readSkill" && !record.path && typeof data.filePath === "string") {
          record.path = displayText(data.filePath, 256) || undefined;
        }
        if (tool.name === "delegate_task") {
          const parsed = parseSubagentSummary(data, tool.subagent?.profile);
          if (parsed) record.subagent = parsed;
        }
        if (value.ok && (tool.name === "html_render" || tool.name === "render_html" || tool.name === "ui")) {
          const parsed = parseHtmlPreview(data, tool.target);
          if (parsed) record.preview = parsed;
        }
        if (value.ok && tool.name === "edit_file" && data.changed === true) {
          record.summaryCode = "FILE_UPDATED";
          if (record.diff) {
            const editsApplied = typeof data.editsApplied === "number" && Number.isInteger(data.editsApplied) && data.editsApplied > 1
              ? data.editsApplied
              : record.diff.edits;
            const matchStrategy = isMatchStrategy(data.matchStrategy) && data.matchStrategy !== "exact"
              ? data.matchStrategy
              : record.diff.matchStrategy;
            if (editsApplied !== record.diff.edits || matchStrategy !== record.diff.matchStrategy) {
              record.diff = {
                ...record.diff,
                ...(editsApplied !== undefined ? { edits: editsApplied } : {}),
                ...(matchStrategy !== undefined ? { matchStrategy } : {}),
              };
            }
          }
        }
        if (value.ok && (tool.name === "create_file" || tool.name === "edit_file") && data.created === true) record.summaryCode = "FILE_CREATED";
        record.truncated = data.truncated === true || ((tool.name === "read_context" || tool.name === "read_file") && data.hasMore === true);
        record.outputIncomplete = data.outputIncomplete === true || ((tool.name === "read_context" || tool.name === "read_file") && data.complete === false);
        if (typeof data.exitCode === "number" && Number.isInteger(data.exitCode)) {
          record.exitCode = data.exitCode;
          if (data.exitCode !== 0) record.status = "failed";
        }
      } else output = record.error || "";
      const isBackgroundCommand = tool.name === "run_command" && isObject(data) && data.background === true;
      if (tool.name === "run_command" && value.ok && record.exitCode === undefined && !isBackgroundCommand) {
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
