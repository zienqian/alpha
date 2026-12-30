import type { SessionData } from "@alpha/session";
import type { ChatMessage, ChatMessageTrigger } from "../chat/contracts";
import { completeToolRecord, createToolRecord } from "./tool-records";
import { describeAssistantNote, describeRunNotice, type DiagnosticContext } from "./diagnostics";
import { decodeUserInput } from "../input";

function clipLabel(value: string, maxLen = 80): string {
  return value.replace(/\s+/g, " ").trim().slice(0, maxLen);
}

function parseSingleWakeupFragment(fragment: string): {
  readonly kind: ChatMessageTrigger["kind"];
  readonly sourceId: string;
  readonly label: string;
  readonly runNumber?: number;
} | undefined {
  const trimmed = fragment.trim();
  if (!trimmed.startsWith("[")) return undefined;
  const newline = trimmed.indexOf("\n");
  if (newline === -1) return undefined;
  const header = trimmed.slice(0, newline).trim();
  const rest = trimmed.slice(newline + 1);
  const cmdMatch = /^Command:\s*(.+)$/m.exec(rest);
  const shortCmd = cmdMatch?.[1] ? clipLabel(cmdMatch[1], 72) : "";

  const bgFinished = /^\[Background Task Finished:\s*([^\]\s]+)\]$/.exec(header);
  if (bgFinished?.[1]) {
    const taskId = bgFinished[1];
    const statusMatch = /^Status:\s*([^\s(]+)\s*\(exitCode=([^,]+),\s*elapsed=([^)]+)\)/m.exec(rest);
    const status = statusMatch?.[1] ?? "finished";
    const exitCode = statusMatch?.[2];
    const elapsed = statusMatch?.[3];
    const exitLabel = exitCode && exitCode !== "null" ? `exit ${exitCode}` : status;
    const statusText = status === "completed" ? "已完成" : status;
    const parts = [
      `后台任务 ${taskId}${shortCmd ? ` (${shortCmd})` : ""} ${statusText}`,
      exitLabel,
      elapsed,
    ].filter(Boolean);
    return { kind: "background_task", sourceId: taskId, label: parts.join(" · ") };
  }

  const bgRunning = /^\[Background Task Still Running:\s*([^\]\s]+)\]$/.exec(header);
  if (bgRunning?.[1]) {
    const taskId = bgRunning[1];
    return {
      kind: "background_task",
      sourceId: taskId,
      label: `后台任务 ${taskId}${shortCmd ? ` (${shortCmd})` : ""} 仍在进行`,
    };
  }

  const monEvent = /^\[Monitor Event:\s*([^\]\s]+)(?:\s+—\s+([^\]]+))?\]$/.exec(header);
  if (monEvent?.[1]) {
    const taskId = monEvent[1];
    const desc = clipLabel(monEvent[2] ?? shortCmd, 72);
    const evtMatch = /\(event\s+(\d+\/\d+)\)/m.exec(rest);
    const parts = [
      `监听事件 ${taskId}${desc ? ` (${desc})` : ""}`,
      evtMatch?.[1],
    ].filter(Boolean);
    return { kind: "monitor", sourceId: taskId, label: parts.join(" · ") };
  }

  const monStopped = /^\[Monitor Stopped:\s*([^\]\s]+)(?:\s+—\s+([^\]]+))?\]$/.exec(header);
  if (monStopped?.[1]) {
    const taskId = monStopped[1];
    const desc = clipLabel(monStopped[2] ?? shortCmd, 72);
    return { kind: "monitor", sourceId: taskId, label: `监听已结束 ${taskId}${desc ? ` (${desc})` : ""}` };
  }

  const monExited = /^\[Monitor Process Exited:\s*([^\]\s]+)(?:\s+—\s+([^\]]+))?\]$/.exec(header);
  if (monExited?.[1]) {
    const taskId = monExited[1];
    const desc = clipLabel(monExited[2] ?? shortCmd, 72);
    return { kind: "monitor", sourceId: taskId, label: `监听进程 ${taskId}${desc ? ` (${desc})` : ""} 已退出` };
  }

  const wakeupMatch = /^\[Scheduled Wakeup #([^\]\s]+)(?:\s+—\s+([^\]]+))?\]$/.exec(header);
  if (wakeupMatch?.[1]) {
    const loopId = wakeupMatch[1];
    const detail = clipLabel(wakeupMatch[2] ?? rest.trim(), 72);
    return { kind: "loop", sourceId: loopId, label: detail ? `定时唤醒 · ${detail}` : `定时唤醒 #${loopId}` };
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
      ...(Number.isFinite(runNumber) ? { runNumber } : {}),
    };
  }

  const swarmWorker = /^\[Swarm Worker (Completed|Idle|Failed|Error):\s*([^\]]+)\]$/.exec(header);
  if (swarmWorker?.[1] && swarmWorker[2]) {
    const state = swarmWorker[1].toLowerCase();
    const worker = swarmWorker[2].trim();
    return { kind: "swarm", sourceId: worker, label: `[Swarm:${worker}] ${state}` };
  }

  const swarmMsg = /^\[Swarm Message from\s+([^\s(\]]+)\s+\(([^)]+)\)\]$/.exec(header);
  if (swarmMsg?.[1] && swarmMsg[2]) {
    const actor = swarmMsg[1].trim();
    return { kind: "swarm", sourceId: actor, label: `[Swarm:${actor}] ${swarmMsg[2].trim()}` };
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
  return { kind, sourceIds, label };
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
