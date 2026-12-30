import type { SessionData } from "@alpha/session";
import type { ChatMessage, ChatMessageTrigger, ChatMessageTriggerStatus } from "../chat/contracts";
import { completeToolRecord, createToolRecord } from "./tool-records";
import { describeAssistantNote, describeRunNotice, type DiagnosticContext } from "./diagnostics";
import { decodeUserInput } from "../input";

function clipLabel(value: string, maxLen = 80): string {
  return value.replace(/\s+/g, " ").trim().slice(0, maxLen);
}

function normalizeTriggerStatus(status: string): ChatMessageTriggerStatus | undefined {
  switch (status) {
    case "completed":
    case "failed":
    case "killed":
    case "timed_out":
    case "running":
    case "stopped":
    case "exited":
    case "event":
      return status;
    default:
      return undefined;
  }
}

function formatTaskStatusLabel(status: string, isMonitorExit = false): string {
  switch (status) {
    case "completed":
      return isMonitorExit ? "已退出" : "已完成";
    case "failed":
      return "已失败";
    case "timed_out":
      return "已超时";
    case "killed":
      return "已停止";
    default:
      return status;
  }
}

function parseSingleWakeupFragment(fragment: string): {
  readonly kind: ChatMessageTrigger["kind"];
  readonly sourceId: string;
  readonly label: string;
  readonly runNumber?: number;
  readonly title?: string;
  readonly status?: ChatMessageTriggerStatus;
  readonly exitCode?: number | null;
  readonly elapsed?: string;
  readonly detail?: string;
} | undefined {
  const trimmed = fragment.trim();
  if (!trimmed.startsWith("[")) return undefined;
  const newline = trimmed.indexOf("\n");
  if (newline === -1) return undefined;
  const header = trimmed.slice(0, newline).trim();
  const rest = trimmed.slice(newline + 1);
  const cmdMatch = /^Command:\s*(.+)$/m.exec(rest);
  const shortCmd = cmdMatch?.[1] ? clipLabel(cmdMatch[1], 72) : "";

  const bgFinished = /^\[Background Task Finished:\s*([^\]\s]+)(?:\s+—\s+([^\]]+))?\]$/.exec(header);
  if (bgFinished?.[1]) {
    const taskId = bgFinished[1];
    const title = clipLabel(bgFinished[2] ?? shortCmd, 120);
    const shortTitle = clipLabel(bgFinished[2] ?? shortCmd, 72);
    const statusMatch = /^Status:\s*([^\s(]+)\s*\(exitCode=([^,]+),\s*elapsed=([^)]+)\)/m.exec(rest);
    const rawStatus = statusMatch?.[1] ?? "finished";
    const status = normalizeTriggerStatus(rawStatus);
    const rawExitCode = statusMatch?.[2];
    const parsedExitCode = rawExitCode && rawExitCode !== "null" && /^-?\d+$/.test(rawExitCode.trim())
      ? Number(rawExitCode.trim())
      : null;
    const elapsed = statusMatch?.[3]?.trim() || undefined;
    const exitLabel = parsedExitCode !== null ? `exit ${parsedExitCode}` : rawStatus;
    const statusText = formatTaskStatusLabel(rawStatus);
    const parts = [
      `后台任务 ${taskId}${shortTitle ? ` (${shortTitle})` : ""} ${statusText}`,
      exitLabel,
      elapsed,
    ].filter(Boolean);
    return {
      kind: "background_task",
      sourceId: taskId,
      label: parts.join(" · "),
      ...(title ? { title } : {}),
      ...(status ? { status } : {}),
      exitCode: parsedExitCode,
      ...(elapsed ? { elapsed } : {}),
    };
  }

  const bgRunning = /^\[Background Task Still Running:\s*([^\]\s]+)(?:\s+—\s+([^\]]+))?\]$/.exec(header);
  if (bgRunning?.[1]) {
    const taskId = bgRunning[1];
    const title = clipLabel(bgRunning[2] ?? shortCmd, 120);
    const shortTitle = clipLabel(bgRunning[2] ?? shortCmd, 72);
    const elapsedMatch = /^Elapsed:\s*([^\s(]+)/m.exec(rest);
    const elapsed = elapsedMatch?.[1]?.trim() || undefined;
    return {
      kind: "background_task",
      sourceId: taskId,
      label: `后台任务 ${taskId}${shortTitle ? ` (${shortTitle})` : ""} 仍在进行`,
      ...(title ? { title } : {}),
      status: "running",
      ...(elapsed ? { elapsed } : {}),
    };
  }

  const monEvent = /^\[Monitor Event:\s*([^\]\s]+)(?:\s+—\s+([^\]]+))?\]$/.exec(header);
  if (monEvent?.[1]) {
    const taskId = monEvent[1];
    const title = clipLabel(monEvent[2] ?? shortCmd, 120);
    const desc = clipLabel(monEvent[2] ?? shortCmd, 72);
    const evtMatch = /\(event\s+(\d+\/\d+)\)/m.exec(rest);
    const detail = evtMatch?.[1];
    const parts = [
      `监听事件 ${taskId}${desc ? ` (${desc})` : ""}`,
      detail,
    ].filter(Boolean);
    return {
      kind: "monitor",
      sourceId: taskId,
      label: parts.join(" · "),
      ...(title ? { title } : {}),
      status: "event",
      ...(detail ? { detail } : {}),
    };
  }

  const monStopped = /^\[Monitor Stopped:\s*([^\]\s]+)(?:\s+—\s+([^\]]+))?\]$/.exec(header);
  if (monStopped?.[1]) {
    const taskId = monStopped[1];
    const title = clipLabel(monStopped[2] ?? shortCmd, 120);
    const desc = clipLabel(monStopped[2] ?? shortCmd, 72);
    return {
      kind: "monitor",
      sourceId: taskId,
      label: `监听已结束 ${taskId}${desc ? ` (${desc})` : ""}`,
      ...(title ? { title } : {}),
      status: "stopped",
    };
  }

  const monExited = /^\[Monitor Process Exited:\s*([^\]\s]+)(?:\s+—\s+([^\]]+))?\]$/.exec(header);
  if (monExited?.[1]) {
    const taskId = monExited[1];
    const title = clipLabel(monExited[2] ?? shortCmd, 120);
    const desc = clipLabel(monExited[2] ?? shortCmd, 72);
    const statusMatch = /^Status:\s*([^\s(]+)\s*\(exitCode=([^,]+),\s*elapsed=([^)]+)\)/m.exec(rest);
    const rawStatus = statusMatch?.[1];
    const status: ChatMessageTriggerStatus = rawStatus === "failed" || rawStatus === "timed_out" || rawStatus === "killed"
      ? rawStatus
      : "exited";
    const rawExitCode = statusMatch?.[2];
    const parsedExitCode = rawExitCode && rawExitCode !== "null" && /^-?\d+$/.test(rawExitCode.trim())
      ? Number(rawExitCode.trim())
      : undefined;
    const elapsed = statusMatch?.[3]?.trim() || undefined;
    return {
      kind: "monitor",
      sourceId: taskId,
      label: `监听进程 ${taskId}${desc ? ` (${desc})` : ""} 已退出`,
      ...(title ? { title } : {}),
      status,
      ...(parsedExitCode !== undefined ? { exitCode: parsedExitCode } : {}),
      ...(elapsed ? { elapsed } : {}),
    };
  }

  const wakeupMatch = /^\[Scheduled Wakeup #([^\]\s]+)(?:\s+—\s+([^\]]+))?\]$/.exec(header);
  if (wakeupMatch?.[1]) {
    const loopId = wakeupMatch[1];
    const detail = clipLabel(wakeupMatch[2] ?? rest.trim(), 72);
    return {
      kind: "loop",
      sourceId: loopId,
      label: detail ? `定时唤醒 · ${detail}` : `定时唤醒 #${loopId}`,
      ...(detail ? { title: detail } : {}),
    };
  }

  const loopMatch = /^\[Session Loop #([^\]\s]+)\s+·\s+Run\s+(\d+)(?:\s+\(([^)]+)\))?\]$/.exec(header);
  if (loopMatch?.[1] && loopMatch[2]) {
    const loopId = loopMatch[1];
    const runNumber = Number(loopMatch[2]);
    const detail = clipLabel(rest.trim(), 72);
    return {
      kind: "loop",
      sourceId: loopId,
      label: detail ? `自动循环 #${runNumber} · ${detail}` : `自动循环 #${runNumber}`,
      ...(detail ? { title: detail } : {}),
      ...(Number.isFinite(runNumber) ? { runNumber } : {}),
    };
  }

  const swarmWorker = /^\[Swarm Worker (Completed|Idle|Failed|Error):\s*([^\]]+)\]$/.exec(header);
  if (swarmWorker?.[1] && swarmWorker[2]) {
    const state = swarmWorker[1].toLowerCase();
    const worker = swarmWorker[2].trim();
    const status: ChatMessageTriggerStatus | undefined = state === "completed"
      ? "completed"
      : state === "failed" || state === "error"
        ? "failed"
        : undefined;
    return {
      kind: "swarm",
      sourceId: worker,
      label: `[Swarm:${worker}] ${state}`,
      title: worker,
      ...(status ? { status } : {}),
    };
  }

  const swarmMsg = /^\[Swarm Message from\s+([^\s(\]]+)\s+\(([^)]+)\)\]$/.exec(header);
  if (swarmMsg?.[1] && swarmMsg[2]) {
    const actor = swarmMsg[1].trim();
    const detail = swarmMsg[2].trim();
    return { kind: "swarm", sourceId: actor, label: `[Swarm:${actor}] ${detail}`, title: actor, detail };
  }

  return undefined;
}

/**
 * Reconstructs `ChatMessageTrigger` metadata for persisted automated wakeup turns
 * so reloaded sessions render compact event dividers instead of raw system prompts.
 */
export function inferWakeupTrigger(text: string): ChatMessageTrigger | undefined {
  const trimmed = text.trim();
  if (!trimmed.startsWith("[")) return undefined;
  const fragments = trimmed.split("\n\n---\n\n");
  const parsed = fragments.map(parseSingleWakeupFragment);
  if (parsed.length === 0 || parsed.some(item => item === undefined)) return undefined;
  const items = parsed.filter((item): item is NonNullable<typeof item> => item !== undefined);
  const first = items[0];
  if (!first) return undefined;
  const sourceIds = Array.from(new Set(items.map(item => item.sourceId)));
  if (items.length === 1) {
    return {
      kind: first.kind,
      sourceIds,
      label: first.label,
      ...(first.runNumber !== undefined ? { runNumber: first.runNumber } : {}),
      ...(first.title !== undefined ? { title: first.title } : {}),
      ...(first.status !== undefined ? { status: first.status } : {}),
      ...(first.exitCode !== undefined ? { exitCode: first.exitCode } : {}),
      ...(first.elapsed !== undefined ? { elapsed: first.elapsed } : {}),
      ...(first.detail !== undefined ? { detail: first.detail } : {}),
    };
  }
  const kind: ChatMessageTrigger["kind"] = items.every(item => item.kind === "swarm")
    ? "swarm"
    : items.every(item => item.kind === "subagent")
      ? "subagent"
      : items.every(item => item.kind === "monitor")
        ? "monitor"
        : "background_task";
  const label = kind === "monitor"
    ? `${items.length} 条监听事件 (${sourceIds.join(", ")})`
    : kind === "swarm"
      ? `${items.length} 条 Swarm 事件 (${sourceIds.join(", ")})`
      : `${items.length} 个后台任务状态更新 (${sourceIds.join(", ")})`;
  const batchStatus: ChatMessageTriggerStatus | undefined = items.some(item => item.status === "failed" || item.status === "timed_out")
    ? "failed"
    : items.every(item => item.status === "completed")
      ? "completed"
      : items.every(item => item.status === "event")
        ? "event"
        : undefined;
  return {
    kind,
    sourceIds,
    label,
    count: items.length,
    ...(batchStatus ? { status: batchStatus } : {}),
  };
}

function extractDiagnosticContext(data: SessionData): DiagnosticContext {
  const ctxMeta = data.metadata?.alphacodeContext as { maxOutputTokens?: unknown; modelId?: unknown } | undefined;
  const appMeta = data.metadata?.alphacode as { modelId?: unknown } | undefined;
  const maxOutputTokens = typeof ctxMeta?.maxOutputTokens === "number" && Number.isSafeInteger(ctxMeta.maxOutputTokens) && ctxMeta.maxOutputTokens > 0
    ? ctxMeta.maxOutputTokens
    : undefined;
  const modelId = typeof appMeta?.modelId === "string" && appMeta.modelId.trim()
    ? appMeta.modelId.trim()
    : typeof ctxMeta?.modelId === "string" && ctxMeta.modelId.trim()
      ? ctxMeta.modelId.trim()
      : undefined;
  return { ...(maxOutputTokens ? { maxOutputTokens } : {}), ...(modelId ? { modelId } : {}) };
}

export function restoreMessages(data: SessionData, urlForAttachment?: (id: string) => string): ChatMessage[] {
  const messages: ChatMessage[] = [];
  const indices = new Map<string, number>();
  const diagnosticContext = extractDiagnosticContext(data);
  for (const turn of data.turns) {
    const latest = turn === data.turns.at(-1);
    const turnStart = messages.length;
    for (const message of turn.messages) {
      if (message.role === "user") {
        const decoded = decodeUserInput(message.content, urlForAttachment);
        const trigger = !decoded.attachments?.length ? inferWakeupTrigger(decoded.text) : undefined;
        messages.push({
          id: message.id,
          role: "user",
          text: decoded.text,
          ...(decoded.attachments?.length ? { attachments: decoded.attachments } : {}),
          ...(trigger ? { trigger } : {}),
          rawText: message.content,
        });
      }
      else if (message.role === "assistant") {
        const descriptor = describeAssistantNote(message, diagnosticContext);
        messages.push({
          id: message.id, role: "assistant", text: message.text,
          ...(descriptor ? {
            note: descriptor.note,
            noteCode: descriptor.noteCode,
            ...(descriptor.noteParams ? { noteParams: descriptor.noteParams } : {}),
          } : {}),
        });
        for (const call of message.toolCalls) {
          const tool = createToolRecord(message.id, call);
          indices.set(tool.id, messages.length);
          // A historical call without a corresponding result is not still running.
          messages.push({ id: tool.id, role: "tool", text: tool.name, note: "outcome_unknown", noteCode: "outcome_unknown", tool: { ...tool, status: "outcome_unknown" } });
        }
      }
      else if (message.role === "toolResult") {
        const assistant = turn.messages.find(item => item.id === message.assistantId);
        const call = assistant?.role === "assistant" ? assistant.toolCalls.find(call => call.id === message.callId) : undefined;
        const tool = completeToolRecord(createToolRecord(message.assistantId, call ?? { id: message.callId, name: "Tool call", arguments: {} }), message);
        const restored: ChatMessage = { id: tool.id, role: "tool", text: tool.name, note: tool.status === "succeeded" ? "Completed" : tool.status, noteCode: tool.status, tool };
        const index = indices.get(tool.id);
        if (index !== undefined) messages[index] = restored;
        else { indices.set(tool.id, messages.length); messages.push(restored); }
      }
    }
    if (turn.run.status === "failed" || turn.run.status === "limited") {
      const lastAssistant = turn.messages.findLast(item => item.role === "assistant");
      const notice = describeRunNotice(turn.run, {
        ...diagnosticContext,
        ...(lastAssistant?.role === "assistant" ? { lastAssistant } : {}),
      });
      if (notice) {
        const fallbackNote = turn.run.status === "failed"
          ? (turn.run.error.details?.join("; ") || turn.run.error.code)
          : (turn.run.reason || "Run limit reached");
        messages.push({
          id: `${turn.run.runId}:error`,
          role: "assistant",
          text: "",
          note: fallbackNote,
          noteCode: notice.code,
          ...(notice.params ? { noteParams: notice.params } : {}),
        });
      }
    }
    const last = messages.at(-1);
    if (messages.length > turnStart && last && turn.durationMs !== undefined) {
      const completedAt = Date.parse(turn.committedAt);
      messages[messages.length - 1] = {
        ...last,
        turnDurationMs: turn.durationMs,
        ...(Number.isFinite(completedAt) ? { turnCompletedAt: completedAt } : {}),
        ...(latest ? {
          completion: {
            durationMs: turn.durationMs, completedAt, status: turn.run.status,
          },
        } : {}),
      };
    }
  }
  return messages;
}
