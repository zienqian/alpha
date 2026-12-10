import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type {
  Chat,
  ChatAttachment,
  ChatRunStatus,
  ChatState,
  ContextUsage,
  SessionUsage,
  ToolRecord,
} from "@alpha/alphacode-app-server/contracts";
import type { ExecOutputFormat } from "./cli-args";

export type { ExecOutputFormat } from "./cli-args";

export interface ExecOptions {
  readonly json?: boolean;
  readonly outputFormat?: ExecOutputFormat;
  readonly timeoutMs?: number;
  readonly quiet?: boolean;
  readonly outputLastMessage?: string;
  readonly attachments?: readonly ChatAttachment[];
  readonly cwd?: string;
  readonly stdout?: (chunk: string) => void;
  readonly stderr?: (chunk: string) => void;
  readonly installSignals?: boolean;
  readonly timeoutGraceMs?: number;
}

export interface ExecToolSummary {
  readonly id: string;
  readonly name: string;
  readonly target: string;
  readonly status: ToolRecord["status"];
  readonly exitCode?: number;
  readonly error?: string;
  readonly durationMs?: number;
}

export interface ExecToolCounts {
  readonly total: number;
  readonly succeeded: number;
  readonly failed: number;
  readonly denied: number;
}

export interface ExecWorktreeInfo {
  readonly branch: string;
  readonly path: string;
  readonly baseBranch?: string;
}

export interface ExecJsonReport {
  readonly version: 1;
  readonly sessionId: string;
  readonly modelId: string;
  readonly workspaceRoot: string;
  readonly worktree?: ExecWorktreeInfo;
  readonly permissionMode: ChatState["permissionMode"];
  readonly interactionMode: NonNullable<ChatState["interactionMode"]>;
  readonly status: ChatRunStatus;
  readonly exitCode: number;
  readonly timedOut: boolean;
  readonly budgetExceeded: boolean;
  readonly durationMs: number;
  readonly lastMessage: string;
  readonly error?: string;
  readonly costUsd?: number;
  readonly usage?: SessionUsage;
  readonly contextUsage?: ContextUsage;
  readonly toolSummary: ExecToolCounts;
  readonly tools: readonly ExecToolSummary[];
  readonly approvalsDenied: number;
}

export interface ExecResult {
  readonly exitCode: number;
  readonly status: ChatRunStatus;
  readonly timedOut: boolean;
  readonly budgetExceeded: boolean;
  readonly durationMs: number;
  readonly lastMessage: string;
  readonly sessionId: string;
  readonly modelId: string;
  readonly worktree?: ExecWorktreeInfo;
  readonly tools: readonly ExecToolSummary[];
  readonly toolSummary: ExecToolCounts;
  readonly approvalsDenied: number;
  readonly costUsd?: number;
  readonly usage?: SessionUsage;
  readonly contextUsage?: ContextUsage;
}

const TERMINAL_TOOL_STATUSES = new Set<ToolRecord["status"]>([
  "succeeded",
  "failed",
  "denied",
  "not_executed",
  "outcome_unknown",
]);

export function resolveExecOutputFormat(options: Pick<ExecOptions, "json" | "outputFormat">): ExecOutputFormat {
  return options.outputFormat ?? (options.json ? "stream-json" : "text");
}

export function composeExecPrompt(promptArg: string | undefined, stdinText: string | undefined): string {
  const cleanArg = promptArg?.trim() ?? "";
  const cleanStdin = stdinText?.trim() ?? "";
  if (!cleanArg || cleanArg === "-") return cleanStdin;
  if (!cleanStdin) return cleanArg;
  return `${cleanArg}\n\n<stdin>\n${cleanStdin}\n</stdin>`;
}

export async function readStdinPrompt(): Promise<string> {
  if (process.stdin.isTTY) return "";
  const chunks: Uint8Array[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString("utf8").trim();
}

function computeUsageDelta(baseline: SessionUsage | undefined, final: SessionUsage | undefined): SessionUsage | undefined {
  if (!final) return undefined;
  if (!baseline) return final;
  const inputTokens = Math.max(0, final.inputTokens - baseline.inputTokens);
  const outputTokens = Math.max(0, final.outputTokens - baseline.outputTokens);
  const totalTokens = Math.max(0, final.totalTokens - baseline.totalTokens);
  const turns = Math.max(0, final.turns - baseline.turns);
  const cacheReadTokens = final.cacheReadTokens !== undefined
    ? Math.max(0, final.cacheReadTokens - (baseline.cacheReadTokens ?? 0))
    : undefined;
  const cacheWriteTokens = final.cacheWriteTokens !== undefined
    ? Math.max(0, final.cacheWriteTokens - (baseline.cacheWriteTokens ?? 0))
    : undefined;
  const costUsd = final.costUsd !== undefined
    ? Math.max(0, final.costUsd - (baseline.costUsd ?? 0))
    : undefined;
  const cacheSavingsUsd = final.cacheSavingsUsd !== undefined
    ? Math.max(0, final.cacheSavingsUsd - (baseline.cacheSavingsUsd ?? 0))
    : undefined;
  return {
    inputTokens,
    outputTokens,
    totalTokens,
    turns,
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
    ...(cacheSavingsUsd !== undefined && cacheSavingsUsd > 0 ? { cacheSavingsUsd } : {}),
    ...(final.pricingSource !== undefined ? { pricingSource: final.pricingSource } : {}),
  };
}

function toolDurationMs(tool: ToolRecord): number | undefined {
  if (
    typeof tool.startedAt === "number"
    && typeof tool.finishedAt === "number"
    && Number.isFinite(tool.startedAt)
    && Number.isFinite(tool.finishedAt)
    && tool.finishedAt >= tool.startedAt
  ) {
    return Math.round(tool.finishedAt - tool.startedAt);
  }
  return undefined;
}

function summarizeTools(tools: readonly ExecToolSummary[]): ExecToolCounts {
  let succeeded = 0;
  let failed = 0;
  let denied = 0;
  for (const tool of tools) {
    if (tool.status === "succeeded") succeeded++;
    else if (tool.status === "denied") denied++;
    else if (tool.status === "failed" || tool.status === "outcome_unknown") failed++;
  }
  return {
    total: tools.length,
    succeeded,
    failed,
    denied,
  };
}

export async function runExec(chat: Chat, prompt: string, options: ExecOptions = {}): Promise<ExecResult> {
  const startedAt = Date.now();
  const outputFormat = resolveExecOutputFormat(options);
  const isStreamJson = outputFormat === "stream-json";
  const isSingleJson = outputFormat === "json";
  const isText = outputFormat === "text";
  const writeOut = options.stdout ?? ((chunk: string) => { process.stdout.write(chunk); });
  const writeErr = options.stderr ?? ((chunk: string) => { process.stderr.write(chunk); });
  const emitJson = (event: Record<string, unknown>) => {
    writeOut(`${JSON.stringify(event)}\n`);
  };

  // Wait until remoteChat SSE is connected (or immediately ready for local mocks).
  if (!chat.state.canSend && chat.state.connection === "reconnecting") {
    await new Promise<void>((resolveReady, rejectReady) => {
      const timer = setTimeout(() => {
        unsubscribe();
        rejectReady(new Error("SERVER_DISCONNECTED"));
      }, 15_000);
      const unsubscribe = chat.subscribe(next => {
        if (next.canSend || next.connection === "connected") {
          clearTimeout(timer);
          unsubscribe();
          resolveReady();
        }
      });
    });
  }

  const baselineIds = new Set(chat.state.messages.map(message => message.id));
  const baselineError = chat.state.error;
  const baselineUsage = chat.state.sessionUsage;
  const printedLengths = new Map<string, number>();
  const startedTools = new Set<string>();
  const finishedTools = new Set<string>();
  const toolOrder: string[] = [];
  const toolRecords = new Map<string, ExecToolSummary>();
  let sawBusy = false;
  let lastAssistantText = "";
  let wrotePlainText = false;
  let lastPrintedMessageId: string | undefined;
  let lastPrintedTextTail = "";
  let lastDeniedApprovalKey: string | undefined;
  let approvalsDenied = 0;
  let interrupted = false;
  let timedOut = false;

  if (isStreamJson) {
    emitJson({
      type: "session.started",
      sessionId: chat.sessionId,
      modelId: chat.modelId,
      workspaceRoot: chat.workspaceRoot,
      permissionMode: chat.state.permissionMode,
      interactionMode: chat.state.interactionMode ?? "default",
    });
  }

  const recordTool = (tool: ToolRecord) => {
    const durationMs = toolDurationMs(tool);
    toolRecords.set(tool.id, {
      id: tool.id,
      name: tool.name,
      target: tool.target,
      status: tool.status,
      ...(tool.exitCode !== undefined ? { exitCode: tool.exitCode } : {}),
      ...(tool.error !== undefined ? { error: tool.error } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
    });
  };

  const processState = (next: ChatState) => {
    if (next.busy) sawBusy = true;

    if (next.approval) {
      const approvalKey = `${next.approval.assistantId ?? ""}:${next.approval.callId ?? next.approval.name}`;
      if (approvalKey !== lastDeniedApprovalKey) {
        lastDeniedApprovalKey = approvalKey;
        approvalsDenied += 1;
        if (isStreamJson) {
          emitJson({
            type: "approval.denied",
            tool: next.approval.name,
            preview: next.approval.preview,
            reason: "non_interactive",
          });
        } else if (isText) {
          writeErr(`[approval denied in exec mode] ${next.approval.name} (use --full-auto or --yolo to allow)\n`);
        }
        chat.answerApproval(false);
      }
    }

    for (const message of next.messages) {
      if (baselineIds.has(message.id)) continue;
      if (message.tool) {
        const tool = message.tool;
        const isTerminal = TERMINAL_TOOL_STATUSES.has(tool.status);
        if (!startedTools.has(tool.id) && (tool.status === "queued" || tool.status === "running" || isTerminal)) {
          startedTools.add(tool.id);
          toolOrder.push(tool.id);
          recordTool(tool);
          if (isStreamJson) {
            emitJson({
              type: "tool.start",
              id: tool.id,
              name: tool.name,
              target: tool.target,
              description: tool.description,
            });
          } else if (isText && !options.quiet) {
            writeErr(`[tool] ${tool.name} ${tool.target}\n`);
          }
        }
        if (isTerminal && !finishedTools.has(tool.id)) {
          finishedTools.add(tool.id);
          recordTool(tool);
          const durationMs = toolDurationMs(tool);
          if (isStreamJson) {
            emitJson({
              type: "tool.end",
              id: tool.id,
              name: tool.name,
              target: tool.target,
              status: tool.status,
              exitCode: tool.exitCode,
              error: tool.error,
              ...(durationMs !== undefined ? { durationMs } : {}),
            });
          } else if (isText && !options.quiet) {
            const suffix = tool.exitCode !== undefined ? ` (exit ${tool.exitCode})` : "";
            writeErr(`[tool:${tool.status}] ${tool.name} ${tool.target}${suffix}\n`);
          }
        } else if (startedTools.has(tool.id)) {
          recordTool(tool);
        }
      } else if (message.role === "assistant" && message.text) {
        const prevLen = printedLengths.get(message.id) ?? 0;
        if (message.text.length > prevLen) {
          const delta = message.text.slice(prevLen);
          printedLengths.set(message.id, message.text.length);
          lastAssistantText = message.text;
          if (isStreamJson) {
            emitJson({ type: "message.delta", messageId: message.id, delta });
          } else if (isText) {
            if (wrotePlainText && lastPrintedMessageId !== undefined && lastPrintedMessageId !== message.id) {
              const separator = lastPrintedTextTail.endsWith("\n\n")
                ? ""
                : lastPrintedTextTail.endsWith("\n")
                  ? "\n"
                  : "\n\n";
              if (separator) writeOut(separator);
            }
            writeOut(delta);
            wrotePlainText = true;
            lastPrintedMessageId = message.id;
            lastPrintedTextTail = message.text.slice(-2);
          }
        }
      }
    }
  };

  let resolveDone!: () => void;
  let settled = false;
  const done = new Promise<void>(resolvePromise => {
    resolveDone = () => {
      if (settled) return;
      settled = true;
      resolvePromise();
    };
  });

  const checkDone = (next: ChatState) => {
    const hasNewCompletion = next.messages.some(m => !baselineIds.has(m.id) && Boolean(m.completion));
    const hasNewError = Boolean(next.error) && next.error !== baselineError;
    if (!next.busy && (sawBusy || hasNewCompletion || hasNewError)) {
      resolveDone();
    }
  };

  const unsubscribe = chat.subscribe(next => {
    processState(next);
    checkDone(next);
  });

  const onSignal = () => {
    interrupted = true;
    chat.cancel();
  };
  if (options.installSignals !== false) {
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
  }

  let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
  let graceTimer: ReturnType<typeof setTimeout> | undefined;
  if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
    const timeoutMs = options.timeoutMs;
    timeoutTimer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      if (isStreamJson) {
        emitJson({
          type: "turn.timeout",
          sessionId: chat.sessionId,
          timeoutMs,
        });
      } else if (isText) {
        writeErr(`[timeout] Execution exceeded ${timeoutMs}ms; cancelling.\n`);
      }
      chat.cancel();
      const graceMs = options.timeoutGraceMs ?? 1000;
      graceTimer = setTimeout(() => {
        resolveDone();
      }, graceMs);
    }, timeoutMs);
  }

  try {
    await chat.send(prompt, undefined, options.attachments);
    processState(chat.state);
    checkDone(chat.state);
    await done;
  } finally {
    if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
    if (graceTimer !== undefined) clearTimeout(graceTimer);
    unsubscribe();
    if (options.installSignals !== false) {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
    }
  }

  const durationMs = Math.max(0, Date.now() - startedAt);
  const finalState = chat.state;
  const status: ChatRunStatus = timedOut || interrupted
    ? "cancelled"
    : (finalState.lastRunStatus ?? (finalState.error ? "failed" : "completed"));
  const errorMessage = timedOut
    ? `Execution timed out after ${options.timeoutMs}ms`
    : finalState.error;
  const tools: ExecToolSummary[] = toolOrder
    .map(id => toolRecords.get(id))
    .filter((entry): entry is ExecToolSummary => entry !== undefined);
  const toolSummary = summarizeTools(tools);
  const usage = computeUsageDelta(baselineUsage, finalState.sessionUsage);
  const budgetExceeded = !timedOut && finalState.error === "BUDGET_EXCEEDED";
  const costUsd = usage?.costUsd;
  const exitCode = timedOut
    ? 124
    : interrupted
      ? 130
      : status === "completed"
        ? 0
        : 1;

  if (isText && wrotePlainText && !lastAssistantText.endsWith("\n")) {
    writeOut("\n");
  }
  if (isText && finalState.error && !timedOut) {
    writeErr(`AlphaCode: ${finalState.error}\n`);
  }

  if (options.outputLastMessage) {
    const outPath = resolve(options.cwd ?? process.cwd(), options.outputLastMessage);
    await mkdir(dirname(outPath), { recursive: true });
    await writeFile(outPath, lastAssistantText, "utf8");
  }

  const worktreeInfo: ExecWorktreeInfo | undefined = chat.worktree
    ? {
      branch: chat.worktree.branch,
      path: chat.worktree.path,
      ...(chat.worktree.baseBranch ? { baseBranch: chat.worktree.baseBranch } : {}),
    }
    : undefined;

  if (isStreamJson) {
    emitJson({
      type: "turn.completed",
      sessionId: chat.sessionId,
      modelId: chat.modelId,
      ...(worktreeInfo ? { worktree: worktreeInfo } : {}),
      status,
      exitCode,
      timedOut,
      budgetExceeded,
      durationMs,
      lastMessage: lastAssistantText,
      toolSummary,
      approvalsDenied,
      ...(errorMessage ? { error: errorMessage } : {}),
      ...(costUsd !== undefined ? { costUsd } : {}),
      ...(usage ? { usage } : {}),
      ...(finalState.contextUsage ? { contextUsage: finalState.contextUsage } : {}),
    });
  } else if (isSingleJson) {
    const report: ExecJsonReport = {
      version: 1,
      sessionId: chat.sessionId,
      modelId: chat.modelId,
      workspaceRoot: chat.workspaceRoot,
      ...(worktreeInfo ? { worktree: worktreeInfo } : {}),
      permissionMode: finalState.permissionMode,
      interactionMode: finalState.interactionMode ?? "default",
      status,
      exitCode,
      timedOut,
      budgetExceeded,
      durationMs,
      lastMessage: lastAssistantText,
      ...(errorMessage ? { error: errorMessage } : {}),
      ...(costUsd !== undefined ? { costUsd } : {}),
      ...(usage ? { usage } : {}),
      ...(finalState.contextUsage ? { contextUsage: finalState.contextUsage } : {}),
      toolSummary,
      tools,
      approvalsDenied,
    };
    writeOut(`${JSON.stringify(report, null, 2)}\n`);
  }

  return {
    exitCode,
    status,
    timedOut,
    budgetExceeded,
    durationMs,
    lastMessage: lastAssistantText,
    sessionId: chat.sessionId,
    modelId: chat.modelId,
    ...(worktreeInfo ? { worktree: worktreeInfo } : {}),
    tools,
    toolSummary,
    approvalsDenied,
    ...(costUsd !== undefined ? { costUsd } : {}),
    ...(usage ? { usage } : {}),
    ...(finalState.contextUsage ? { contextUsage: finalState.contextUsage } : {}),
  };
}
