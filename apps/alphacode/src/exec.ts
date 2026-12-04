import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { Chat, ChatAttachment, ChatRunStatus, ChatState } from "@alpha/alphacode-app-server/contracts";

export interface ExecOptions {
  readonly json?: boolean;
  readonly outputLastMessage?: string;
  readonly attachments?: readonly ChatAttachment[];
  readonly cwd?: string;
  readonly stdout?: (chunk: string) => void;
  readonly stderr?: (chunk: string) => void;
  readonly installSignals?: boolean;
}

export interface ExecResult {
  readonly exitCode: number;
  readonly status: ChatRunStatus;
  readonly lastMessage: string;
}

export async function readStdinPrompt(): Promise<string> {
  if (process.stdin.isTTY) return "";
  const chunks: Uint8Array[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString("utf8").trim();
}

export async function runExec(chat: Chat, prompt: string, options: ExecOptions = {}): Promise<ExecResult> {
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
  const printedLengths = new Map<string, number>();
  const startedTools = new Set<string>();
  const finishedTools = new Set<string>();
  let sawBusy = false;
  let lastAssistantText = "";
  let wrotePlainText = false;
  let lastDeniedApprovalKey: string | undefined;
  let interrupted = false;

  if (options.json) {
    emitJson({
      type: "session.started",
      sessionId: chat.sessionId,
      modelId: chat.modelId,
      workspaceRoot: chat.workspaceRoot,
      permissionMode: chat.state.permissionMode,
    });
  }

  const processState = (next: ChatState) => {
    if (next.busy) sawBusy = true;

    if (next.approval) {
      const approvalKey = `${next.approval.assistantId ?? ""}:${next.approval.callId ?? next.approval.name}`;
      if (approvalKey !== lastDeniedApprovalKey) {
        lastDeniedApprovalKey = approvalKey;
        if (options.json) {
          emitJson({
            type: "approval.denied",
            tool: next.approval.name,
            preview: next.approval.preview,
            reason: "non_interactive",
          });
        } else {
          writeErr(`[approval denied in exec mode] ${next.approval.name} (use --full-auto or --yolo to allow)\n`);
        }
        chat.answerApproval(false);
      }
    }

    for (const message of next.messages) {
      if (baselineIds.has(message.id)) continue;
      if (message.tool) {
        const tool = message.tool;
        if ((tool.status === "queued" || tool.status === "running") && !startedTools.has(tool.id)) {
          startedTools.add(tool.id);
          if (options.json) {
            emitJson({
              type: "tool.start",
              id: tool.id,
              name: tool.name,
              target: tool.target,
              description: tool.description,
            });
          } else {
            writeErr(`[tool] ${tool.name} ${tool.target}\n`);
          }
        } else if (["succeeded", "failed", "denied", "not_executed", "outcome_unknown"].includes(tool.status) && !finishedTools.has(tool.id)) {
          finishedTools.add(tool.id);
          if (options.json) {
            emitJson({
              type: "tool.end",
              id: tool.id,
              name: tool.name,
              target: tool.target,
              status: tool.status,
              exitCode: tool.exitCode,
              error: tool.error,
            });
          } else {
            const suffix = tool.exitCode !== undefined ? ` (exit ${tool.exitCode})` : "";
            writeErr(`[tool:${tool.status}] ${tool.name} ${tool.target}${suffix}\n`);
          }
        }
      } else if (message.role === "assistant" && message.text) {
        const prevLen = printedLengths.get(message.id) ?? 0;
        if (message.text.length > prevLen) {
          const delta = message.text.slice(prevLen);
          printedLengths.set(message.id, message.text.length);
          lastAssistantText = message.text;
          if (options.json) {
            emitJson({ type: "message.delta", messageId: message.id, delta });
          } else {
            writeOut(delta);
            wrotePlainText = true;
          }
        }
      }
    }
  };

  let resolveDone!: () => void;
  const done = new Promise<void>(resolvePromise => { resolveDone = resolvePromise; });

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

  try {
    await chat.send(prompt, undefined, options.attachments);
    processState(chat.state);
    checkDone(chat.state);
    await done;
  } finally {
    unsubscribe();
    if (options.installSignals !== false) {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
    }
  }

  const finalState = chat.state;
  const status: ChatRunStatus = interrupted
    ? "cancelled"
    : (finalState.lastRunStatus ?? (finalState.error ? "failed" : "completed"));

  if (!options.json && wrotePlainText && !lastAssistantText.endsWith("\n")) {
    writeOut("\n");
  }
  if (!options.json && finalState.error) {
    writeErr(`AlphaCode: ${finalState.error}\n`);
  }

  if (options.outputLastMessage) {
    const outPath = resolve(options.cwd ?? process.cwd(), options.outputLastMessage);
    await mkdir(dirname(outPath), { recursive: true });
    await writeFile(outPath, lastAssistantText, "utf8");
  }

  if (options.json) {
    emitJson({
      type: "turn.completed",
      sessionId: chat.sessionId,
      status,
      lastMessage: lastAssistantText,
      ...(finalState.error ? { error: finalState.error } : {}),
      ...(finalState.contextUsage ? { contextUsage: finalState.contextUsage } : {}),
    });
  }

  const exitCode = status === "completed" ? 0 : status === "cancelled" ? 130 : 1;
  return { exitCode, status, lastMessage: lastAssistantText };
}
