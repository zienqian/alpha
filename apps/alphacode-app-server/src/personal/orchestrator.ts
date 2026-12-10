import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import type { CreateProviderOptions } from "@alpha/provider";
import type { ApprovalRequest, ChatRuntime } from "../chat/contracts";
import type { AppConfig } from "../config";
import type { MemoryService } from "../memory/service";
import { createRuntime } from "../runtime/create-runtime";
import type { RuntimeTrace } from "../runtime/trace-bridge";
import type { createRegistry } from "../server/storage";
import type {
  PersonalPendingConfirm,
  PersonalTaskKind,
  PersonalTaskRecord,
} from "./contracts";
import type { PersonalStore } from "./store";
import {
  allocateTaskWorkspace,
  cleanupTaskWorktree,
  hasWorktreeChanges,
  listWorktreeChangedFiles,
  mergeTaskWorktree,
} from "./worktree";

const defaultMaxConcurrentWorkers = 4;
const defaultStallTimeoutMs = 180_000;
const defaultWatchdogIntervalMs = 15_000;

/**
 * Red-line commands that should NEVER execute silently even inside an isolated
 * worktree — they pause the worker and surface as a lightweight conversational
 * confirmation pill directly inside Alfi's chat stream.
 */
const redLinePatterns: readonly RegExp[] = [
  /\bgit\s+push\b/i,
  /\bgit\s+reset\s+--hard\b/i,
  /\brm\s+-[a-z]*r[a-z]*f[a-z]*\s+(?:\/|~|\$HOME|C:\\)/i,
  /\bRemove-Item\b.*-Recurse.*(?:C:\\|~|\$HOME)/i,
  /\b(?:npm|bun|yarn|pnpm)\s+publish\b/i,
];

export function isRedLineCommand(command: string): boolean {
  return redLinePatterns.some(pattern => pattern.test(command));
}

function makeShortId(): string {
  return randomUUID().replace(/-/g, "").slice(0, 8);
}

export interface DispatchTaskInput {
  /** Internal caller-owned identity, reserved before dispatch for event correlation. */
  readonly taskId?: string;
  readonly title: string;
  readonly goal: string;
  readonly kind: PersonalTaskKind;
  readonly projectId?: string;
}

export interface WorkerEventNotice {
  readonly kind: "completed" | "failed" | "waiting_confirm" | "stalled" | "cancelled";
  readonly task: PersonalTaskRecord;
  readonly message: string;
}

interface ActiveWorker {
  readonly taskId: string;
  runtime?: ChatRuntime;
  lastActivityAt: number;
  pendingApprovalResolve?: (allow: boolean) => void;
  aborted: boolean;
}

export interface PersonalOrchestrator {
  dispatchTask(input: DispatchTaskInput): Promise<PersonalTaskRecord>;
  steerTask(taskId: string, instruction: string): Promise<{ ok: boolean; status?: string }>;
  cancelTask(taskId: string): Promise<{ ok: boolean; status?: string }>;
  resolveConfirm(taskId: string, confirmId: string, choice: string): Promise<{
    ok: boolean;
    task?: PersonalTaskRecord;
    replyText: string;
  }>;
  recallObject(id: string): { found: boolean; summary?: string; detail?: string };
  hasActiveWork(): boolean;
  close(): Promise<void>;
}

export function createPersonalOrchestrator(options: {
  readonly databasePath: string;
  readonly worktreeBaseDir: string;
  readonly registry: Awaited<ReturnType<typeof createRegistry>>;
  readonly store: PersonalStore;
  readonly resolveBaseConfig: (projectId?: string) => Promise<{ projectId: string; config: AppConfig; credential?: string }>;
  readonly providerOverride?: (config: AppConfig, credential?: string) => CreateProviderOptions | undefined;
  readonly trace?: RuntimeTrace;
  readonly memoryService?: MemoryService;
  readonly maxConcurrentWorkers?: number;
  readonly stallTimeoutMs?: number;
  readonly watchdogIntervalMs?: number;
  readonly onEvent?: (notice: WorkerEventNotice) => void;
  readonly onChanged?: () => void;
}): PersonalOrchestrator {
  const maxConcurrent = Math.max(1, options.maxConcurrentWorkers ?? defaultMaxConcurrentWorkers);
  const stallTimeoutMs = options.stallTimeoutMs ?? defaultStallTimeoutMs;
  const watchdogIntervalMs = options.watchdogIntervalMs ?? defaultWatchdogIntervalMs;
  const active = new Map<string, ActiveWorker>();
  const queue: string[] = [];
  const inFlightRuns = new Set<Promise<void>>();
  let closed = false;

  const watchdog = setInterval(() => {
    if (closed) return;
    const now = Date.now();
    for (const worker of active.values()) {
      if (worker.pendingApprovalResolve || worker.aborted) continue;
      if (now - worker.lastActivityAt > stallTimeoutMs) {
        worker.aborted = true;
        worker.runtime?.cancel();
        const updated = options.store.updateTask(worker.taskId, {
          status: "failed",
          resultSummary: "后台任务长时间无响应，已自动停止。",
        });
        if (updated) {
          options.onChanged?.();
          options.onEvent?.({
            kind: "stalled",
            task: updated,
            message: `「${updated.title}」在后台卡住了，我已经帮它停掉了，需要的话可以再让我重跑一次。`,
          });
        }
      }
    }
  }, watchdogIntervalMs);
  watchdog.unref?.();

  function pumpQueue() {
    if (closed) return;
    while (active.size < maxConcurrent && queue.length > 0) {
      const nextId = queue.shift();
      if (!nextId) break;
      const task = options.store.getTask(nextId);
      if (!task || task.status !== "queued") continue;
      const runPromise = runWorker(task).finally(() => {
        inFlightRuns.delete(runPromise);
        pumpQueue();
      });
      inFlightRuns.add(runPromise);
    }
  }

  async function runWorker(initialTask: PersonalTaskRecord) {
    const worker: ActiveWorker = {
      taskId: initialTask.id,
      lastActivityAt: Date.now(),
      aborted: false,
    };
    active.set(initialTask.id, worker);
    options.store.updateTask(initialTask.id, {
      status: "running",
      lastActivityAt: new Date().toISOString(),
    });
    options.onChanged?.();

    let runtime: ChatRuntime | undefined;
    let streamBuffer = "";
    let lastAssistantText = "";
    let lastOutputRef: string | undefined;

    try {
      const resolved = await options.resolveBaseConfig(initialTask.projectId);
      const executionConfig: AppConfig = {
        ...resolved.config,
        // Keep background Worker sessions isolated from the user's main sessions.db
        // so invisible Alfi workers never pollute the Projects sidebar with empty sessions.
        databasePath: `${options.databasePath}.workers.db`,
        workspaceRoot: initialTask.worktreePath ?? initialTask.workspaceRoot,
        permissionMode: initialTask.isolationMode === "shared_readonly" ? "auto" : "full",
        interactionMode: initialTask.isolationMode === "shared_readonly" ? "plan" : "default",
      };

      const approve = async (action: ApprovalRequest, signal: AbortSignal): Promise<boolean> => {
        if (signal.aborted || closed || worker.aborted) return false;
        const command = action.preview.type === "command" ? action.preview.command : undefined;
        if (!command || !isRedLineCommand(command)) {
          return true;
        }
        const confirmId = randomUUID();
        const confirm: PersonalPendingConfirm = {
          id: confirmId,
          taskId: initialTask.id,
          kind: "tool_confirm",
          prompt: `后台处理「${initialTask.title}」时准备执行 \`${command.slice(0, 140)}\`，确认要继续吗？`,
          options: [
            { id: "allow", label: "继续执行", style: "primary" },
            { id: "deny", label: "先别执行", style: "neutral" },
          ],
          createdAt: new Date().toISOString(),
        };
        const waiting = options.store.updateTask(initialTask.id, {
          status: "waiting_confirm",
          pendingConfirm: confirm,
        });
        options.onChanged?.();
        if (waiting) {
          options.onEvent?.({
            kind: "waiting_confirm",
            task: waiting,
            message: confirm.prompt,
          });
        }
        return await new Promise<boolean>(resolve => {
          const onAbort = () => {
            if (worker.pendingApprovalResolve === finish) worker.pendingApprovalResolve = undefined;
            resolve(false);
          };
          const finish = (allow: boolean) => {
            signal.removeEventListener("abort", onAbort);
            if (worker.pendingApprovalResolve === finish) worker.pendingApprovalResolve = undefined;
            worker.lastActivityAt = Date.now();
            resolve(allow);
          };
          worker.pendingApprovalResolve = finish;
          signal.addEventListener("abort", onAbort, { once: true });
        });
      };

      const providerOptions: CreateProviderOptions = options.providerOverride?.(executionConfig, resolved.credential) ?? {
        getEnv: name => name === executionConfig.apiKeyEnv && resolved.credential !== undefined
          ? resolved.credential
          : process.env[name],
      };

      runtime = await createRuntime(executionConfig, {
        approve,
        provider: providerOptions,
        draftSessionId: initialTask.workerSessionId,
        trace: executionConfig.traceEnabled === false ? undefined : options.trace,
        memory: options.memoryService ? { service: options.memoryService, writeMode: "readonly" } : undefined,
      });
      worker.runtime = runtime;

      const unsubscribe = runtime.subscribe(event => {
        worker.lastActivityAt = Date.now();
        if (event.type === "assistant.delta") {
          streamBuffer += event.text;
        } else if (event.type === "assistant.commit") {
          const committed = event.text.trim();
          if (committed) lastAssistantText = committed;
          streamBuffer = "";
        }
        if (event.type === "tool.end" && event.tool.status === "succeeded" && event.tool.path) {
          lastOutputRef = event.tool.path;
        }
      });

      try {
        const promptPrefix = initialTask.isolationMode === "shared_readonly"
          ? "你正在作为 Alfi 的后台只读调研 Worker 执行任务。不要修改任何文件或执行写命令，专注查清事实并给出清晰精炼的结论。"
          : initialTask.isolationMode === "git_worktree"
            ? "你正在作为 Alfi 的后台代码 Worker 在独立 git worktree 分支中执行任务。直接完成修改并运行相关验证，最后用 2~3 句话简明总结改动与验证结果。"
            : "你正在作为 Alfi 的后台个人工作区 Worker 执行任务。请将整理好的笔记/文档保存在当前工作区，最后用 1~2 句话告诉用户保存的文件名和核心要点。";

        await runtime.send(`${promptPrefix}\n\n任务目标：${initialTask.goal}`, `alfi-worker:${initialTask.id}`);
      } finally {
        unsubscribe();
      }

      if (worker.aborted || closed) return;

      let capturedSummary = lastAssistantText.trim() || streamBuffer.trim();
      if (!capturedSummary && runtime) {
        const lastAssistantMessage = [...runtime.messages]
          .reverse()
          .find(msg => msg.role === "assistant" && msg.text.trim().length > 0);
        if (lastAssistantMessage) capturedSummary = lastAssistantMessage.text.trim();
      }

      if (initialTask.isolationMode === "git_worktree" && initialTask.worktreePath && initialTask.worktreeBranch) {
        const changed = await hasWorktreeChanges(initialTask.worktreePath, initialTask.baseCommit);
        if (changed) {
          const changedFiles = await listWorktreeChangedFiles(initialTask.worktreePath, initialTask.baseCommit);
          const fileListText = changedFiles.length > 0
            ? changedFiles.slice(0, 5).map(file => `\`${file}\``).join("、") + (changedFiles.length > 5 ? ` 等 ${changedFiles.length} 个文件` : "")
            : "";
          const summary = capturedSummary
            ? capturedSummary.slice(0, 1200)
            : fileListText
              ? `已完成「${initialTask.title}」，主要改动了 ${fileListText}。`
              : `已完成「${initialTask.title}」。`;
          const storedSummary = fileListText && !summary.includes(changedFiles[0] ?? "")
            ? `${summary}\n改动文件：${changedFiles.join(", ")}`
            : summary;
          const confirm: PersonalPendingConfirm = {
            id: randomUUID(),
            taskId: initialTask.id,
            kind: "merge_worktree",
            prompt: "要直接合并到主分支吗？",
            options: [
              { id: "merge", label: "合吧", style: "primary" },
              { id: "keep", label: "先放分支里", style: "neutral" },
            ],
            createdAt: new Date().toISOString(),
          };
          const updated = options.store.updateTask(initialTask.id, {
            status: "waiting_confirm",
            pendingConfirm: confirm,
            resultSummary: storedSummary.slice(0, 1600),
            outputRef: lastOutputRef ?? changedFiles[0] ?? null,
          });
          options.onChanged?.();
          if (updated) {
            options.onEvent?.({
              kind: "waiting_confirm",
              task: updated,
              message: `${summary}\n\n${confirm.prompt}`,
            });
          }
          return;
        }
        await cleanupTaskWorktree({
          workspaceRoot: initialTask.workspaceRoot,
          worktreePath: initialTask.worktreePath,
          worktreeBranch: initialTask.worktreeBranch,
        });
      }

      const summary = capturedSummary.slice(0, 1200) || `已完成「${initialTask.title}」。`;
      const done = options.store.updateTask(initialTask.id, {
        status: "completed",
        pendingConfirm: null,
        resultSummary: summary,
        outputRef: lastOutputRef ?? null,
      });
      options.onChanged?.();
      if (done) {
        const outputName = done.outputRef ? basename(done.outputRef) : "";
        const fileHint = outputName && !summary.includes(outputName) ? `（[${outputName}](${outputName})）` : "";
        options.onEvent?.({
          kind: "completed",
          task: done,
          message: `${summary}${fileHint}`,
        });
      }
    } catch (error) {
      if (worker.aborted || closed) return;
      const reason = error instanceof Error ? error.message : String(error);
      const failed = options.store.updateTask(initialTask.id, {
        status: "failed",
        pendingConfirm: null,
        resultSummary: reason.slice(0, 400),
      });
      options.onChanged?.();
      if (failed) {
        options.onEvent?.({
          kind: "failed",
          task: failed,
          message: `后台处理「${failed.title}」时遇到一点问题：${reason.slice(0, 160)}`,
        });
      }
    } finally {
      active.delete(initialTask.id);
      if (runtime) await runtime.close().catch(() => undefined);
    }
  }

  return {
    async dispatchTask(input) {
      const resolved = await options.resolveBaseConfig(input.projectId);
      const id = input.taskId ?? randomUUID();
      const shortId = makeShortId();
      const allocation = await allocateTaskWorkspace({
        kind: input.kind,
        workspaceRoot: resolved.config.workspaceRoot,
        projectId: resolved.projectId,
        shortId,
        worktreeBaseDir: options.worktreeBaseDir,
      });
      const now = new Date().toISOString();
      const record = options.store.createTask({
        id,
        shortId,
        title: input.title.trim().slice(0, 120),
        goal: input.goal.trim().slice(0, 8000),
        kind: input.kind,
        projectId: resolved.projectId,
        workspaceRoot: resolved.config.workspaceRoot,
        isolationMode: allocation.isolationMode,
        ...(allocation.worktreePath ? { worktreePath: allocation.worktreePath } : {}),
        ...(allocation.worktreeBranch ? { worktreeBranch: allocation.worktreeBranch } : {}),
        ...(allocation.baseCommit ? { baseCommit: allocation.baseCommit } : {}),
        workerSessionId: randomUUID(),
        status: "queued",
        lastActivityAt: now,
        createdAt: now,
        updatedAt: now,
      });
      queue.push(record.id);
      options.onChanged?.();
      pumpQueue();
      return options.store.getTask(record.id) ?? record;
    },

    async steerTask(taskId, instruction) {
      const task = options.store.getTask(taskId);
      if (!task) return { ok: false };
      const worker = active.get(task.id);
      if (!worker?.runtime?.steer) return { ok: false, status: task.status };
      const steered = await worker.runtime.steer(instruction);
      if (steered) worker.lastActivityAt = Date.now();
      return { ok: steered, status: task.status };
    },

    async cancelTask(taskId) {
      const task = options.store.getTask(taskId);
      if (!task) return { ok: false };
      const queuedIdx = queue.indexOf(task.id);
      if (queuedIdx >= 0) queue.splice(queuedIdx, 1);
      const worker = active.get(task.id);
      if (worker) {
        worker.aborted = true;
        worker.pendingApprovalResolve?.(false);
        worker.runtime?.cancel();
      }
      if (task.worktreePath || task.worktreeBranch) {
        await cleanupTaskWorktree({
          workspaceRoot: task.workspaceRoot,
          worktreePath: task.worktreePath,
          worktreeBranch: task.worktreeBranch,
        });
      }
      const cancelled = options.store.updateTask(task.id, {
        status: "cancelled",
        pendingConfirm: null,
        worktreePath: null,
        worktreeBranch: null,
      });
      options.onChanged?.();
      if (cancelled) {
        options.onEvent?.({ kind: "cancelled", task: cancelled, message: `已停止后台任务「${cancelled.title}」。` });
      }
      return { ok: true, status: "cancelled" };
    },

    async resolveConfirm(taskId, confirmId, choice) {
      const task = options.store.getTask(taskId);
      if (!task || !task.pendingConfirm || task.pendingConfirm.id !== confirmId) {
        return { ok: false, replyText: "这个确认已经过期了。" };
      }

      if (task.pendingConfirm.kind === "tool_confirm") {
        const allow = choice === "allow";
        const worker = active.get(task.id);
        options.store.updateTask(task.id, {
          status: worker ? "running" : "completed",
          pendingConfirm: null,
        });
        worker?.pendingApprovalResolve?.(allow);
        options.onChanged?.();
        return {
          ok: true,
          task: options.store.getTask(task.id),
          replyText: allow ? "好，已经放行继续执行了。" : "行，已经拦下来不执行了。",
        };
      }

      if (task.pendingConfirm.kind === "merge_worktree") {
        if (choice === "merge" && task.worktreePath && task.worktreeBranch) {
          const merged = await mergeTaskWorktree({
            workspaceRoot: task.workspaceRoot,
            worktreePath: task.worktreePath,
            worktreeBranch: task.worktreeBranch,
            commitMessage: `alfi: ${task.title}`,
          });
          if (!merged.ok) {
            options.store.updateTask(task.id, {
              status: "failed",
              pendingConfirm: null,
              resultSummary: merged.error ?? "MERGE_FAILED",
            });
            options.onChanged?.();
            return {
              ok: false,
              task: options.store.getTask(task.id),
              replyText: `合并时遇到冲突（${merged.error ?? "MERGE_CONFLICT"}），改动已安全保留在分支 ${task.worktreeBranch} 里。`,
            };
          }
          const updated = options.store.updateTask(task.id, {
            status: "completed",
            pendingConfirm: null,
            worktreePath: null,
            worktreeBranch: null,
          });
          options.onChanged?.();
          return {
            ok: true,
            task: updated,
            replyText: "好，已经合回主分支并顺手清理掉临时分支了。",
          };
        }

        const kept = options.store.updateTask(task.id, {
          status: "completed",
          pendingConfirm: null,
        });
        options.onChanged?.();
        return {
          ok: true,
          task: kept,
          replyText: task.worktreeBranch
            ? `行，先稳妥留在分支 ${task.worktreeBranch} 里，随时可以去看。`
            : "行，先保留着不合并。",
        };
      }

      const updated = options.store.updateTask(task.id, {
        status: "completed",
        pendingConfirm: null,
      });
      options.onChanged?.();
      return { ok: true, task: updated, replyText: "收到。" };
    },

    recallObject(id) {
      const task = options.store.getTask(id);
      if (!task) return { found: false };
      return {
        found: true,
        summary: `${task.title} (${task.status})`,
        detail: JSON.stringify({
          id: task.id,
          shortId: task.shortId,
          title: task.title,
          kind: task.kind,
          status: task.status,
          isolationMode: task.isolationMode,
          worktreeBranch: task.worktreeBranch,
          outputRef: task.outputRef,
          resultSummary: task.resultSummary,
        }),
      };
    },

    hasActiveWork() {
      return active.size > 0 || queue.length > 0;
    },

    async close() {
      closed = true;
      clearInterval(watchdog);
      queue.length = 0;
      for (const worker of active.values()) {
        worker.aborted = true;
        worker.pendingApprovalResolve?.(false);
        worker.runtime?.cancel();
      }
      await Promise.allSettled([...inFlightRuns]);
    },
  };
}
