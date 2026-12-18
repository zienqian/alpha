import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import type { CreateProviderOptions } from "@alpha/provider";
import type { ApprovalRequest, ChatRuntime } from "../chat/contracts";
import type { AppConfig } from "../config";
import type { MemoryService } from "../memory/service";
import { createRuntime } from "../runtime/create-runtime";
import type { RuntimeTrace } from "../runtime/trace-bridge";
import type { UsageRecorder } from "../usage/contracts";
import type { createRegistry } from "../server/storage";
import type {
  PersonalPendingConfirm,
  PersonalMergeRecoveryView,
  PersonalTaskKind,
  PersonalTaskRecord,
} from "./contracts";
import type { PersonalStore } from "./store";
import { recoverPersonalMerges } from "./merge-recovery";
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
  stopReason?: "cancelled" | "stalled" | "interrupted";
  run?: Promise<void>;
  finishing: boolean;
}

export interface PersonalOrchestrator {
  ready(): Promise<void>;
  listMergeRecoveries(): PersonalMergeRecoveryView[];
  reconcileMerge(taskId: string): Promise<PersonalTaskRecord>;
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
  readonly usage?: UsageRecorder;
  readonly memoryService?: MemoryService;
  readonly createWorkerRuntime?: typeof createRuntime;
  readonly mergeWorktree?: typeof mergeTaskWorktree;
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
  const dispatches = new Set<Promise<PersonalTaskRecord>>();
  const cancellations = new Map<string, Promise<{ ok: boolean; status?: string }>>();
  type ConfirmResult = Awaited<ReturnType<PersonalOrchestrator["resolveConfirm"]>>;
  const confirmations = new Map<string, { confirmId: string; choice: string; result: Promise<ConfirmResult> }>();
  const reconciliations = new Map<string, Promise<PersonalTaskRecord>>();
  let closed = false;
  let closing: Promise<void> | undefined;
  let recovering = options.store.listMergeJournals().length > 0;
  const recovery = recovering ? Promise.resolve().then(() => recoverPersonalMerges(options.store)).finally(() => {
    recovering = false;
    options.onChanged?.();
  }) : undefined;
  // Callers observe startup failures through ready(); avoid an unhandled
  // rejection if no client connects before the service shuts down.
  void recovery?.catch(() => undefined);

  function stopWorker(worker: ActiveWorker, reason: NonNullable<ActiveWorker["stopReason"]>) {
    // The first stop request owns the outcome. Shutdown must not turn a user's
    // cancellation into an interruption, or a watchdog failure into success.
    if (worker.stopReason) return;
    worker.stopReason = reason;
    worker.pendingApprovalResolve?.(false);
    worker.runtime?.cancel();
  }

  const watchdog = setInterval(() => {
    if (closed) return;
    const now = Date.now();
    for (const worker of active.values()) {
      if (worker.pendingApprovalResolve || worker.stopReason || worker.finishing) continue;
      if (now - worker.lastActivityAt > stallTimeoutMs) {
        stopWorker(worker, "stalled");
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
      const worker: ActiveWorker = { taskId: task.id, lastActivityAt: Date.now(), finishing: false };
      active.set(task.id, worker);
      const runPromise = runWorker(task, worker).finally(() => {
        inFlightRuns.delete(runPromise);
        pumpQueue();
      });
      worker.run = runPromise;
      inFlightRuns.add(runPromise);
    }
  }

  async function runWorker(initialTask: PersonalTaskRecord, worker: ActiveWorker) {
    options.store.updateTask(initialTask.id, {
      status: "running",
      lastActivityAt: new Date().toISOString(),
    });
    options.onChanged?.();

    let runtime: ChatRuntime | undefined;
    let streamBuffer = "";
    let lastAssistantText = "";
    let lastOutputRef: string | undefined;
    let outcome: {
      patch: Parameters<PersonalStore["updateTask"]>[1];
      kind: WorkerEventNotice["kind"];
      message: string;
    } | undefined;

    try {
      const resolved = await options.resolveBaseConfig(initialTask.projectId);
      if (worker.stopReason) return;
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
        if (signal.aborted || closed || worker.stopReason) return false;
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
          // The notification above can synchronously trigger cancellation.
          if (signal.aborted || closed || worker.stopReason) finish(false);
        });
      };

      const providerOptions: CreateProviderOptions = options.providerOverride?.(executionConfig, resolved.credential) ?? {
        getEnv: name => name === executionConfig.apiKeyEnv && resolved.credential !== undefined
          ? resolved.credential
          : process.env[name],
      };

      runtime = await (options.createWorkerRuntime ?? createRuntime)(executionConfig, {
        approve,
        provider: providerOptions,
        draftSessionId: initialTask.workerSessionId,
        trace: executionConfig.traceEnabled === false ? undefined : options.trace,
        usage: options.usage,
        usageSource: "personal",
        memory: options.memoryService ? { service: options.memoryService, writeMode: "readonly" } : undefined,
      });
      worker.runtime = runtime;
      if (worker.stopReason) return;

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

        const result = await runtime.send(`${promptPrefix}\n\n任务目标：${initialTask.goal}`, `alfi-worker:${initialTask.id}`);
        if (!worker.stopReason && result.status !== "completed") {
          throw new Error(result.error ?? `WORKER_${result.status.toUpperCase()}`);
        }
      } finally {
        unsubscribe();
      }

      if (worker.stopReason) return;
      worker.finishing = true;

      let capturedSummary = lastAssistantText.trim() || streamBuffer.trim();
      if (!capturedSummary && runtime) {
        const lastAssistantMessage = [...runtime.messages]
          .reverse()
          .find(msg => msg.role === "assistant" && msg.text.trim().length > 0);
        if (lastAssistantMessage) capturedSummary = lastAssistantMessage.text.trim();
      }

      if (initialTask.isolationMode === "git_worktree" && initialTask.worktreePath && initialTask.worktreeBranch) {
        const changed = await hasWorktreeChanges(initialTask.worktreePath, initialTask.baseCommit);
        if (worker.stopReason) return;
        if (changed) {
          const changedFiles = await listWorktreeChangedFiles(initialTask.worktreePath, initialTask.baseCommit);
          if (worker.stopReason) return;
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
          outcome = { patch: {
            status: "waiting_confirm",
            pendingConfirm: confirm,
            resultSummary: storedSummary.slice(0, 1600),
            outputRef: lastOutputRef ?? changedFiles[0] ?? null,
          }, kind: "waiting_confirm", message: `${summary}\n\n${confirm.prompt}` };
          return;
        }
      }

      const summary = capturedSummary.slice(0, 1200) || `已完成「${initialTask.title}」。`;
      const outputName = lastOutputRef ? basename(lastOutputRef) : "";
      const fileHint = outputName && !summary.includes(outputName) ? `（[${outputName}](${outputName})）` : "";
      outcome = { patch: {
        status: "completed",
        pendingConfirm: null,
        resultSummary: summary,
        outputRef: lastOutputRef ?? null,
      }, kind: "completed", message: `${summary}${fileHint}` };
    } catch (error) {
      if (worker.stopReason) return;
      const reason = error instanceof Error ? error.message : String(error);
      outcome = { patch: {
        status: "failed",
        pendingConfirm: null,
        resultSummary: reason.slice(0, 400),
      }, kind: "failed", message: `后台处理「${initialTask.title}」时遇到一点问题：${reason.slice(0, 160)}` };
    } finally {
      // Hold the slot and schedule ownership through execution, persistence and
      // workspace cleanup. A cancellation request is not proof of termination.
      worker.finishing = true;
      try {
        if (runtime) await runtime.close();
        if (worker.stopReason === "cancelled" || (!worker.stopReason && outcome?.kind === "completed")) {
          await cleanupTaskWorktree(initialTask);
          if (outcome) outcome.patch = { ...outcome.patch, worktreePath: null, worktreeBranch: null };
        }
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        outcome = { patch: { status: "failed", pendingConfirm: null, resultSummary: reason.slice(0, 400) }, kind: "failed", message: `后台任务收尾失败：${reason.slice(0, 160)}` };
        // Preserve the workspace if disposing resources failed.
        worker.stopReason = undefined;
      }
      try {
        if (worker.stopReason) {
          const reason = worker.stopReason;
          const stopped = options.store.updateTask(initialTask.id, {
            status: reason === "stalled" ? "failed" : reason,
            pendingConfirm: null,
            ...(reason === "cancelled" ? { worktreePath: null, worktreeBranch: null } : {}),
            ...(reason === "stalled" ? { resultSummary: "后台任务长时间无响应，已自动停止。" } : {}),
          });
          options.onChanged?.();
          if (stopped && reason !== "interrupted") options.onEvent?.({
            kind: reason,
            task: stopped,
            message: reason === "cancelled" ? `已停止后台任务「${stopped.title}」。` : `「${stopped.title}」在后台卡住了，我已经帮它停掉了，需要的话可以再让我重跑一次。`,
          });
        } else if (outcome) {
          const updated = options.store.updateTask(initialTask.id, outcome.patch);
          options.onChanged?.();
          if (updated) options.onEvent?.({ kind: outcome.kind, task: updated, message: outcome.message });
        }
      } finally {
        active.delete(initialTask.id);
      }
    }
  }

  async function dispatchTask(input: DispatchTaskInput): Promise<PersonalTaskRecord> {
    if (recovery) await recovery;
    if (closed) throw new Error("ORCHESTRATOR_CLOSED");
    const resolved = await options.resolveBaseConfig(input.projectId);
    if (closed) throw new Error("ORCHESTRATOR_CLOSED");
    const id = input.taskId ?? randomUUID();
    const shortId = makeShortId();
    const allocation = await allocateTaskWorkspace({
      kind: input.kind,
      workspaceRoot: resolved.config.workspaceRoot,
      projectId: resolved.projectId,
      shortId,
      worktreeBaseDir: options.worktreeBaseDir,
    });
    if (closed) {
      await cleanupTaskWorktree({ workspaceRoot: resolved.config.workspaceRoot, ...allocation });
      throw new Error("ORCHESTRATOR_CLOSED");
    }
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
  }

  async function cancelTask(task: PersonalTaskRecord): Promise<{ ok: boolean; status?: string }> {
    const queuedIdx = queue.indexOf(task.id);
    if (queuedIdx >= 0) queue.splice(queuedIdx, 1);
    const worker = active.get(task.id);
    if (worker) {
      stopWorker(worker, "cancelled");
      await worker.run;
      const status = options.store.getTask(task.id)?.status;
      return { ok: status === "cancelled", status };
    }
    await cleanupTaskWorktree(task);
    const cancelled = options.store.updateTask(task.id, {
      status: "cancelled", pendingConfirm: null, worktreePath: null, worktreeBranch: null,
    });
    options.onChanged?.();
    if (cancelled) options.onEvent?.({ kind: "cancelled", task: cancelled, message: `已停止后台任务「${cancelled.title}」。` });
    return { ok: true, status: "cancelled" };
  }

  async function resolveConfirm(task: PersonalTaskRecord, choice: string): Promise<ConfirmResult> {
    if (task.pendingConfirm?.kind === "tool_confirm") {
      const allow = choice === "allow";
      const worker = active.get(task.id);
      if (!worker?.pendingApprovalResolve || worker.stopReason || closed) {
        return { ok: false, replyText: "这个确认已经过期了。" };
      }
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

    if (task.pendingConfirm?.kind === "merge_worktree") {
      if (choice === "merge" && (!task.worktreePath || !task.worktreeBranch)) {
        return { ok: false, task, replyText: "工作区信息不完整，已保留确认，请先检查任务分支。" };
      }
      if (choice === "merge" && task.worktreePath && task.worktreeBranch) {
        const merged = await (options.mergeWorktree ?? mergeTaskWorktree)({
          workspaceRoot: task.workspaceRoot,
          worktreePath: task.worktreePath,
          worktreeBranch: task.worktreeBranch,
          commitMessage: `alfi: ${task.title}`,
          checkpoint: checkpoint => options.store.saveMergeJournal(task.id, checkpoint),
        });
        if (!merged.ok) {
          // An abort failure leaves an ambiguous Git operation. Keep its intent
          // and block destructive follow-ups until restart reconciliation.
          if (!merged.error?.startsWith("MERGE_ABORT_FAILED")) options.store.clearMergeJournal(task.id);
          options.store.updateTask(task.id, {
            status: "waiting_confirm",
            resultSummary: merged.error ?? "MERGE_FAILED",
          });
          options.onChanged?.();
          return {
            ok: false,
            task: options.store.getTask(task.id),
            replyText: `合并未完成（${merged.error ?? "MERGE_FAILED"}），已保留分支 ${task.worktreeBranch} 和确认入口，处理后可重试或选择保留。`,
          };
        }
        options.store.settleMergeJournal(task.id, {
          status: "completed",
          pendingConfirm: null,
          ...(merged.cleanupError ? {} : { worktreePath: null, worktreeBranch: null }),
          ...(merged.cleanupError ? { resultSummary: `${task.resultSummary ? `${task.resultSummary}\n` : ""}改动已合并，但临时工作区清理失败：${merged.cleanupError}` } : {}),
        });
        const updated = options.store.getTask(task.id);
        options.onChanged?.();
        return {
          ok: true,
          task: updated,
          replyText: merged.cleanupError
            ? `改动已合并，但临时工作区清理失败（${merged.cleanupError}），已保留工作区记录供检查。`
            : "好，已经合回主分支并顺手清理掉临时分支了。",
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
  }

  return {
    ready() { return recovery ?? Promise.resolve(); },
    listMergeRecoveries() {
      return options.store.listMergeJournals().flatMap(({ taskId, checkpoint }) => {
        const task = options.store.getTask(taskId);
        return task ? [{ ...checkpoint, taskId, title: task.title, worktreePath: task.worktreePath,
          worktreeBranch: task.worktreeBranch, summary: task.resultSummary,
          busy: recovering || confirmations.has(taskId) || reconciliations.has(taskId) }] : [];
      });
    },
    reconcileMerge(taskId) {
      const reject = (status: number, code: string) => Promise.reject(Object.assign(new Error(code), { status, code }));
      if (closed) return reject(503, "PERSONAL_SERVICE_CLOSED");
      const existing = reconciliations.get(taskId);
      if (existing) return existing;
      if (confirmations.has(taskId) || cancellations.has(taskId) || active.has(taskId)) return reject(409, "TASK_BUSY");
      if (!options.store.getTask(taskId)) return reject(404, "TASK_NOT_FOUND");
      // Own this task synchronously, including while startup recovery drains.
      const result = Promise.resolve().then(async () => {
        await recovery;
        await recoverPersonalMerges(options.store, taskId);
        const task = options.store.getTask(taskId);
        if (!task) throw Object.assign(new Error("TASK_NOT_FOUND"), { status: 404, code: "TASK_NOT_FOUND" });
        return task;
      }).finally(() => {
        reconciliations.delete(taskId);
        options.onChanged?.();
      });
      reconciliations.set(taskId, result);
      options.onChanged?.();
      return result;
    },
    dispatchTask(input) {
      const pending = dispatchTask(input).finally(() => { dispatches.delete(pending); });
      dispatches.add(pending);
      return pending;
    },

    async steerTask(taskId, instruction) {
      const task = options.store.getTask(taskId);
      if (!task) return { ok: false };
      const worker = active.get(task.id);
      if (closed || worker?.stopReason || worker?.finishing || !worker?.runtime?.steer) return { ok: false, status: task.status };
      const steered = await worker.runtime.steer(instruction);
      if (steered) worker.lastActivityAt = Date.now();
      return { ok: steered, status: task.status };
    },

    async cancelTask(taskId) {
      if (recovery) await recovery;
      let task = options.store.getTask(taskId);
      if (!task) return { ok: false };
      if (reconciliations.has(taskId)) return { ok: false, status: task.status };
      const confirmation = confirmations.get(task.id);
      if (confirmation) {
        // Merge acceptance wins over a concurrent cancellation. In particular,
        // a failed merge must not turn the waiting cancellation into data loss.
        await confirmation.result;
        if (task.pendingConfirm?.kind === "merge_worktree") return { ok: false, status: options.store.getTask(task.id)?.status };
        task = options.store.getTask(taskId);
        if (!task) return { ok: false };
      }
      const pending = cancellations.get(task.id);
      if (pending) return pending;
      if (options.store.listMergeJournals().some(entry => entry.taskId === task.id)) return { ok: false, status: task.status };
      if (task.status === "cancelled") return { ok: true, status: task.status };
      if (closed || !["queued", "running", "waiting_confirm"].includes(task.status)) return { ok: false, status: task.status };
      const cancellation = cancelTask(task).finally(() => { cancellations.delete(task.id); });
      cancellations.set(task.id, cancellation);
      return cancellation;
    },

    async resolveConfirm(taskId, confirmId, choice) {
      if (recovery) await recovery;
      if (closed) return { ok: false, replyText: "服务正在关闭，请稍后重试。" };
      if (reconciliations.has(taskId)) return { ok: false, replyText: "正在核对上次合并结果，请等待对账完成。" };
      const pending = confirmations.get(taskId);
      if (pending) {
        return pending.confirmId === confirmId && pending.choice === choice
          ? pending.result
          : { ok: false, replyText: "这个确认正在处理中，请等待结果。" };
      }
      const task = options.store.getTask(taskId);
      if (!task || task.status !== "waiting_confirm" || cancellations.has(taskId) || active.get(taskId)?.stopReason || task.pendingConfirm?.id !== confirmId) {
        return { ok: false, replyText: "这个确认已经过期了。" };
      }
      if (options.store.listMergeJournals().some(entry => entry.taskId === task.id)) {
        return { ok: false, task, replyText: "上次合并结果尚未对账，请查看合并恢复证据，检查后点击重新对账；已保留工作区。" };
      }
      if (!task.pendingConfirm.options.some(option => option.id === choice)) {
        return { ok: false, replyText: "请选择这个确认提供的选项。" };
      }
      // Reserve ownership before invoking asynchronous work or notification callbacks.
      // An accepted confirmation drains even if close() is called in this same turn.
      const result = Promise.resolve().then(() => resolveConfirm(task, choice)).catch(error => {
        const reason = error instanceof Error ? error.message : String(error);
        return { ok: false, task: options.store.getTask(taskId), replyText: `处理确认失败（${reason.slice(0, 400)}），已保留任务记录，请检查后重试。` };
      }).finally(() => { confirmations.delete(taskId); });
      confirmations.set(taskId, { confirmId, choice, result });
      return result;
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
      return recovering || reconciliations.size > 0 || active.size > 0 || queue.length > 0 || dispatches.size > 0 || cancellations.size > 0 || confirmations.size > 0;
    },

    close() {
      if (closing) return closing;
      closed = true;
      clearInterval(watchdog);
      for (const taskId of queue) {
        options.store.updateTask(taskId, { status: "interrupted", pendingConfirm: null });
      }
      queue.length = 0;
      for (const worker of active.values()) {
        stopWorker(worker, "interrupted");
      }
      closing = (async () => {
        await recovery;
        await Promise.allSettled([...dispatches]);
        await Promise.allSettled([...inFlightRuns, ...reconciliations.values(), ...cancellations.values(), ...[...confirmations.values()].map(pending => pending.result)]);
        options.onChanged?.();
      })();
      return closing;
    },
  };
}
