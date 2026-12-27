import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, realpath } from "node:fs/promises";
import { basename, isAbsolute, relative, resolve } from "node:path";
import type { CodingAction, CodingDecision } from "@alpha/coding-agent";
import type { SessionSnapshot, SessionStore } from "@alpha/session";
import { createSqliteSessionStore } from "@alpha/session/sqlite";
import type { CreateProviderOptions } from "@alpha/provider";
import type { ApprovalRequest, ChatMessage, ChatRuntime, ChatState, ModelActivity } from "../chat/contracts";
import { applyApproval, applyChatEvent, settlePendingTools } from "../chat/messages";
import type { AppConfig } from "../config";
import type { MemoryService } from "../memory/service";
import { createRuntime, sessionNamespace, type RuntimeBrowserOptions, type RuntimeScheduleOptions } from "../runtime/create-runtime";
import { restoreMessages } from "../runtime/history";
import { splitShellSegments } from "../runtime/permission-rules";
import type { RuntimeTrace } from "../runtime/trace-bridge";
import type { UploadStore } from "../uploads";
import type { UsageRecorder } from "../usage/contracts";
import type { createRegistry } from "../server/storage";
import type {
  PersonalPendingConfirm,
  PersonalMergeRecoveryView,
  PersonalTaskKind,
  PersonalTaskPriority,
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
const defaultBackgroundConfirmTimeoutMs = 15 * 60_000;

/**
 * Streamlined red-line command rules aligned with personal-agent ergonomics:
 * personal workers run full-access by default, and only genuinely destructive,
 * irreversible, or externally mutating commands pause and surface for explicit
 * user confirmation.
 *
 * Each pattern matches against a normalized single shell segment (after
 * splitting chained commands on `&&`, `||`, `;`, `|`, `&`, and newlines and
 * stripping leading wrappers like `sudo`, `env`, `command`, `nohup`, `time`)
 * so ordinary commands such as `Get-Date -Format`, `Format-List`, or
 * `rg "rm -rf"` never trigger false positives.
 */
const redLineSegmentPatterns: readonly RegExp[] = [
  // Destructive recursive + forced deletion (POSIX & PowerShell/Windows)
  /^rm(?=\s)(?=.*\s(?:-[a-z]*r[a-z]*|--recursive)(?:\s|$))(?=.*\s(?:-[a-z]*f[a-z]*|--force)(?:\s|$))/i,
  /^Remove-Item\b(?=.*\s-Recurse\b)(?=.*\s-Force\b)/i,
  /^Remove-Item\b.*\s-Recurse\b.*(?:C:\\|~|\$HOME|\s\/(?:\s|$))/i,
  /^(?:rmdir|rd)\b(?=.*\s\/s\b)/i,
  /^(?:del|erase)\b(?=.*\s\/s\b)(?=.*\s\/f\b)/i,
  // Disk / filesystem wipe
  /^(?:mkfs(?:\.[a-z0-9]+)?|diskpart)(?:\s|$)/i,
  /^format(?:\.com)?\s+[a-z]:/i,
  /^dd\b(?=.*\bof=\/dev\/)/i,
  // Irreversible git remote / worktree destruction & package publishing
  /^git(?:\s+(?:-[A-Za-z]|--[a-z-]+(?:=[^\s]+)?)(?:\s+[^\s-]+)?)*\s+push\b/i,
  /^git(?:\s+(?:-[A-Za-z]|--[a-z-]+(?:=[^\s]+)?)(?:\s+[^\s-]+)?)*\s+reset\s+--hard\b/i,
  /^git(?:\s+(?:-[A-Za-z]|--[a-z-]+(?:=[^\s]+)?)(?:\s+[^\s-]+)?)*\s+clean(?=\s)(?=.*\s(?:-[a-z]*f[a-z]*|--force)(?:\s|$))/i,
  /^(?:npm|bun|yarn|pnpm|cargo)\s+publish\b/i,
  // System power / root permission destruction
  /^(?:shutdown|reboot|Stop-Computer|Restart-Computer)(?:\s|$)/i,
  /^chmod(?=\s)(?=.*\s(?:-R|--recursive)(?:\s|$))(?=.*\s777(?:\s|$)).*\s\/(?:\s|$)/i,
];

const SHELL_WRAPPERS = new Set(["sudo", "doas", "command", "nohup", "time", "env", "exec"]);
const NESTED_SHELL_RE = /^(?:sh|bash|zsh|dash|fish|pwsh|powershell(?:\.exe)?|cmd(?:\.exe)?)\s+(?:-[a-z]*c|-Command|-EncodedCommand|\/c)\s+(.+)$/i;

function stripSegmentWrappers(segment: string): string {
  let current = segment.trim();
  while (current) {
    // Strip leading environment variable assignments like `FOO=bar cmd ...`.
    const envMatch = /^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]*)\s+(.+)$/.exec(current);
    if (envMatch?.[1]) {
      current = envMatch[1].trim();
      continue;
    }
    const tokenMatch = /^([^\s]+)(?:\s+(.+))?$/.exec(current);
    const head = tokenMatch?.[1]?.toLowerCase();
    const rest = tokenMatch?.[2]?.trim();
    if (!head || !rest || !SHELL_WRAPPERS.has(head)) break;
    // Skip short/long flags on wrappers such as `sudo -n` or `env -i`.
    let next = rest;
    while (/^-[A-Za-z-]+(?:\s+|$)/.test(next)) {
      next = next.replace(/^-[A-Za-z-]+\s*/, "").trim();
    }
    if (!next || next === current) break;
    current = next;
  }
  return current;
}

function unquoteShellPayload(raw: string): string {
  const trimmed = raw.trim();
  if (
    trimmed.length >= 2
    && ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function isRedLineSegment(segment: string, depth = 0): boolean {
  const normalized = stripSegmentWrappers(segment);
  if (!normalized) return false;
  if (redLineSegmentPatterns.some(pattern => pattern.test(normalized))) {
    return true;
  }
  if (depth < 2) {
    const nested = NESTED_SHELL_RE.exec(normalized);
    if (nested?.[1]) {
      const inner = unquoteShellPayload(nested[1]);
      if (inner && splitShellSegments(inner).some(part => isRedLineSegment(part, depth + 1))) {
        return true;
      }
    }
  }
  return false;
}

export function isRedLineCommand(command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed) return false;
  const segments = splitShellSegments(trimmed);
  return segments.some(segment => isRedLineSegment(segment));
}

export function evaluatePersonalWorkerPolicyGuard(action: CodingAction): CodingDecision | undefined {
  if (action.kind === "command" && action.preview.type === "command" && isRedLineCommand(action.preview.command)) {
    return "ask";
  }
  return undefined;
}

function makeShortId(): string {
  return randomUUID().replace(/-/g, "").slice(0, 8);
}

function normalizeTaskFingerprint(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, " ");
}

export interface DispatchTaskInput {
  /** Internal caller-owned identity, reserved before dispatch for event correlation. */
  readonly taskId?: string;
  /** Route into an existing task's worker session (queue/batch if active or queued, resume if finished). */
  readonly routeToTaskId?: string;
  /** Bypass duplicate active-task coalescing when the caller explicitly wants a separate parallel worker. */
  readonly forceNew?: boolean;
  readonly title: string;
  readonly goal: string;
  readonly kind?: PersonalTaskKind;
  readonly priority?: PersonalTaskPriority;
  readonly projectId?: string;
}

export interface RouteTaskResult {
  readonly ok: boolean;
  readonly mode: "batched_queued" | "batched_running" | "resumed" | "rejected";
  readonly task?: PersonalTaskRecord;
  readonly pendingInputCount?: number;
  readonly reason?: string;
}

export interface WorkerEventNotice {
  readonly kind: "completed" | "failed" | "waiting_confirm" | "stalled" | "cancelled";
  readonly task: PersonalTaskRecord;
  readonly message: string;
}

interface ActiveWorker {
  readonly taskId: string;
  readonly priority: PersonalTaskPriority;
  runtime?: ChatRuntime;
  modelId?: string;
  sessionState: ChatState;
  readonly pendingInputs: string[];
  settled?: boolean;
  deltaTimer?: ReturnType<typeof setTimeout>;
  lastDeltaNotifyAt: number;
  lastActivityAt: number;
  pendingApprovalResolve?: (allow: boolean) => void;
  stopReason?: "cancelled" | "stalled" | "interrupted";
  run?: Promise<void>;
  finishing: boolean;
}

interface QueueEntry {
  readonly taskId: string;
  priority: PersonalTaskPriority;
}

const priorityRank: Readonly<Record<PersonalTaskPriority, number>> = {
  urgent: 0,
  normal: 1,
  background: 2,
};

interface QueuedBatch {
  readonly isResume: boolean;
  readonly inputs: string[];
}

export interface WorkerTaskSessionSnapshot {
  readonly task: PersonalTaskRecord;
  readonly busy: boolean;
  readonly phase: ChatState["phase"];
  readonly status: string;
  readonly modelId?: string;
  readonly modelActivity?: ModelActivity;
  readonly activeRunStartedAt?: number;
  readonly messages: readonly ChatMessage[];
  readonly pendingInputCount: number;
  readonly archived: boolean;
  readonly error?: string;
}

function formatWorkerBatchPrompt(inputs: readonly string[], isInitial: boolean): string {
  const cleaned = inputs.map(item => item.trim()).filter(Boolean);
  if (cleaned.length <= 1) return cleaned[0] ?? "";
  const header = isInitial
    ? `[连续收到 ${cleaned.length} 条同一任务的指令，请合并理解并一次性处理]`
    : `[连续收到 ${cleaned.length} 条后续补充指令，请基于上面的会话上下文合并处理]`;
  return `${header}\n${cleaned.map((item, idx) => `${idx + 1}. ${item}`).join("\n")}`;
}

function createInitialWorkerSessionState(sessionTitle: string): ChatState {
  return {
    sessionTitle,
    messages: [],
    busy: true,
    closing: false,
    canSend: false,
    status: "Starting…",
    phase: "thinking",
    permissionMode: "full",
    interactionMode: "default",
    reasoningEffort: "off",
    settingsSaving: false,
    activeRunStartedAt: Date.now(),
  };
}

function extractArchiveModelId(snapshot: SessionSnapshot): string | undefined {
  const appMeta = snapshot.data.metadata?.alphacode as { modelId?: unknown } | undefined;
  const ctxMeta = snapshot.data.metadata?.alphacodeContext as { modelId?: unknown } | undefined;
  if (typeof appMeta?.modelId === "string" && appMeta.modelId.trim()) return appMeta.modelId.trim();
  if (typeof ctxMeta?.modelId === "string" && ctxMeta.modelId.trim()) return ctxMeta.modelId.trim();
  return undefined;
}

export type RecallTaskSection = "summary" | "messages" | "output";

export interface RecallTaskOptions {
  readonly section?: RecallTaskSection;
  readonly offset?: number;
  readonly limit?: number;
}

export interface RecallTaskResult {
  readonly found: boolean;
  readonly section?: RecallTaskSection;
  readonly summary?: string;
  readonly detail?: string;
  readonly content?: string;
  readonly path?: string;
  readonly offset?: number;
  readonly nextOffset?: number;
  readonly totalBytes?: number;
  readonly hasMore?: boolean;
  readonly messageCount?: number;
  readonly links?: readonly { readonly toId: string; readonly relation: string }[];
  readonly error?: string;
}

const defaultRecallLimitBytes = 6144;
const minRecallLimitBytes = 256;
const maxRecallLimitBytes = 8192;

function clampRecallLimit(limit?: number): number {
  if (typeof limit !== "number" || !Number.isFinite(limit)) return defaultRecallLimitBytes;
  return Math.max(minRecallLimitBytes, Math.min(maxRecallLimitBytes, Math.trunc(limit)));
}

function sliceUtf8Page(text: string, rawOffset = 0, rawLimit?: number): {
  readonly content: string;
  readonly offset: number;
  readonly nextOffset: number;
  readonly totalBytes: number;
  readonly hasMore: boolean;
} {
  const buf = Buffer.from(text, "utf8");
  const totalBytes = buf.length;
  let start = Math.max(0, Math.min(totalBytes, Number.isFinite(rawOffset) ? Math.trunc(rawOffset) : 0));
  // Align start forward off UTF-8 continuation bytes (10xxxxxx).
  while (start < totalBytes && ((buf[start] ?? 0) & 0xc0) === 0x80) start++;
  const limit = clampRecallLimit(rawLimit);
  let end = Math.min(totalBytes, start + limit);
  // Align end backward so we never split a multi-byte UTF-8 sequence.
  if (end < totalBytes) {
    let lead = end;
    while (lead > start && ((buf[lead] ?? 0) & 0xc0) === 0x80) lead--;
    if (lead > start) {
      const byte = buf[lead] ?? 0;
      const expectedLen = (byte & 0x80) === 0 ? 1 : (byte & 0xe0) === 0xc0 ? 2 : (byte & 0xf0) === 0xe0 ? 3 : 4;
      if (lead + expectedLen > end) end = lead;
    }
  }
  return {
    content: buf.subarray(start, end).toString("utf8"),
    offset: start,
    nextOffset: end,
    totalBytes,
    hasMore: end < totalBytes,
  };
}

function formatTranscriptForRecall(messages: readonly ChatMessage[]): string {
  const blocks: string[] = [];
  for (const msg of messages) {
    if (msg.role === "user") {
      blocks.push(`[USER]\n${msg.text}`);
    } else if (msg.role === "assistant") {
      const parts = [msg.text.trim(), msg.note ? `(note: ${msg.note})` : ""].filter(Boolean);
      if (parts.length > 0) blocks.push(`[ASSISTANT]\n${parts.join("\n")}`);
    } else if (msg.role === "tool" && msg.tool) {
      const head = `[TOOL ${msg.tool.name} (${msg.tool.status})] ${msg.tool.command ?? msg.tool.path ?? msg.tool.description}`;
      const bodyParts: string[] = [];
      if (msg.tool.exitCode !== undefined) bodyParts.push(`exitCode=${msg.tool.exitCode}`);
      if (msg.tool.error) bodyParts.push(`error: ${msg.tool.error}`);
      if (msg.tool.output) bodyParts.push(msg.tool.output);
      blocks.push(bodyParts.length > 0 ? `${head}\n${bodyParts.join("\n")}` : head);
    }
  }
  return blocks.join("\n\n");
}

async function readSafeTaskOutput(task: PersonalTaskRecord): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
  const ref = task.outputRef?.trim();
  if (!ref) return { ok: false, error: "OUTPUT_NOT_FOUND" };
  const roots = [task.worktreePath, task.workspaceRoot].filter((item): item is string => Boolean(item && existsSync(item)));
  let sawOutside = false;
  for (const rawRoot of roots) {
    const rootReal = await realpath(rawRoot).catch(() => resolve(rawRoot));
    const candidate = isAbsolute(ref) ? resolve(ref) : resolve(rootReal, ref);
    const rel = relative(rootReal, candidate);
    if (rel.startsWith("..") || isAbsolute(rel)) {
      sawOutside = true;
      continue;
    }
    if (!existsSync(candidate)) continue;
    const candidateReal = await realpath(candidate).catch(() => candidate);
    const realRel = relative(rootReal, candidateReal);
    if (realRel.startsWith("..") || isAbsolute(realRel)) {
      sawOutside = true;
      continue;
    }
    const text = await readFile(candidateReal, "utf8");
    return { ok: true, text };
  }
  return { ok: false, error: sawOutside ? "OUTPUT_OUTSIDE_WORKSPACE" : "OUTPUT_NOT_FOUND" };
}

export interface PersonalOrchestrator {
  ready(): Promise<void>;
  listMergeRecoveries(): PersonalMergeRecoveryView[];
  reconcileMerge(taskId: string): Promise<PersonalTaskRecord>;
  dispatchTask(input: DispatchTaskInput): Promise<PersonalTaskRecord>;
  routeToTask(taskId: string, instruction: string): Promise<RouteTaskResult>;
  steerTask(taskId: string, instruction: string): Promise<{ ok: boolean; status?: string }>;
  cancelTask(taskId: string): Promise<{ ok: boolean; status?: string }>;
  resolveConfirm(taskId: string, confirmId: string, choice: string): Promise<{
    ok: boolean;
    task?: PersonalTaskRecord;
    replyText: string;
  }>;
  recallObject(id: string): { found: boolean; summary?: string; detail?: string };
  recallTaskDetail?(id: string, options?: RecallTaskOptions): Promise<RecallTaskResult>;
  getTaskSession(taskId: string): Promise<WorkerTaskSessionSnapshot | undefined>;
  peekTaskSession(taskId: string): WorkerTaskSessionSnapshot | undefined;
  getPendingInputCount(taskId: string): number;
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
  readonly uploads?: UploadStore;
  readonly browser?: RuntimeBrowserOptions;
  readonly resolveSchedules?: (projectId?: string) => RuntimeScheduleOptions | undefined;
  readonly createWorkerRuntime?: typeof createRuntime;
  readonly mergeWorktree?: typeof mergeTaskWorktree;
  readonly maxConcurrentWorkers?: number;
  readonly reservedUrgentSlots?: number;
  readonly stallTimeoutMs?: number;
  readonly watchdogIntervalMs?: number;
  readonly backgroundConfirmTimeoutMs?: number;
  readonly onEvent?: (notice: WorkerEventNotice) => void;
  readonly onChanged?: () => void;
  readonly onTaskChanged?: (taskId: string) => void;
}): PersonalOrchestrator {
  const maxConcurrent = Math.max(1, options.maxConcurrentWorkers ?? defaultMaxConcurrentWorkers);
  const reservedUrgentSlots = Math.max(
    0,
    Math.min(maxConcurrent - 1, options.reservedUrgentSlots ?? (maxConcurrent > 1 ? 1 : 0)),
  );
  const backgroundSlotCap = maxConcurrent - reservedUrgentSlots;
  const stallTimeoutMs = options.stallTimeoutMs ?? defaultStallTimeoutMs;
  const watchdogIntervalMs = options.watchdogIntervalMs ?? defaultWatchdogIntervalMs;
  const backgroundConfirmTimeoutMs = options.backgroundConfirmTimeoutMs ?? defaultBackgroundConfirmTimeoutMs;
  const workersDbPath = options.databasePath === ":memory:" ? undefined : `${options.databasePath}.workers.db`;
  let workerArchiveStorePromise: Promise<SessionStore> | undefined;
  const active = new Map<string, ActiveWorker>();
  const queue: QueueEntry[] = [];
  const queuedBatches = new Map<string, QueuedBatch>();
  const inFlightRuns = new Set<Promise<void>>();
  const dispatches = new Set<Promise<PersonalTaskRecord>>();
  const routes = new Set<Promise<RouteTaskResult>>();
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

  function notifyTaskNow(taskId: string) {
    const worker = active.get(taskId);
    if (worker?.deltaTimer) {
      clearTimeout(worker.deltaTimer);
      worker.deltaTimer = undefined;
    }
    if (worker) worker.lastDeltaNotifyAt = Date.now();
    options.onTaskChanged?.(taskId);
  }

  function notifyTaskDelta(worker: ActiveWorker) {
    const now = Date.now();
    if (now - worker.lastDeltaNotifyAt >= 60) {
      notifyTaskNow(worker.taskId);
      return;
    }
    if (worker.deltaTimer) return;
    worker.deltaTimer = setTimeout(() => {
      worker.deltaTimer = undefined;
      worker.lastDeltaNotifyAt = Date.now();
      options.onTaskChanged?.(worker.taskId);
    }, 60);
    worker.deltaTimer.unref?.();
  }

  async function openWorkerArchiveStore(): Promise<SessionStore | undefined> {
    if (!workersDbPath || !existsSync(workersDbPath) || closed) return undefined;
    if (!workerArchiveStorePromise) {
      workerArchiveStorePromise = createSqliteSessionStore({ filename: workersDbPath }).catch(error => {
        workerArchiveStorePromise = undefined;
        throw error;
      });
    }
    return await workerArchiveStorePromise;
  }

  function lookupArchiveNamespace(sessionId: string): string | undefined {
    if (!workersDbPath || !existsSync(workersDbPath)) return undefined;
    let db: Database | undefined;
    try {
      db = new Database(workersDbPath, { readonly: true, strict: true });
      const row = db.query<{ namespace: string }, [string]>(
        "SELECT namespace FROM sessions WHERE id = ?1 AND deleted = 0 LIMIT 1",
      ).get(sessionId);
      return row?.namespace;
    } finally {
      db?.close();
    }
  }

  async function readArchivedWorkerSession(
    task: PersonalTaskRecord,
  ): Promise<{ readonly snapshot: SessionSnapshot; readonly namespace: string } | undefined> {
    const archiveStore = await openWorkerArchiveStore();
    if (!archiveStore) return undefined;
    const candidates = new Set<string>();
    if (task.projectId) candidates.add(task.projectId);
    if (task.worktreePath) candidates.add(sessionNamespace(task.worktreePath));
    if (task.workspaceRoot) candidates.add(sessionNamespace(task.workspaceRoot));
    for (const namespace of candidates) {
      const found = await archiveStore.read({ namespace, id: task.workerSessionId });
      if (found) return { snapshot: found, namespace };
    }
    const discoveredNamespace = lookupArchiveNamespace(task.workerSessionId);
    if (!discoveredNamespace || candidates.has(discoveredNamespace)) return undefined;
    const found = await archiveStore.read({ namespace: discoveredNamespace, id: task.workerSessionId });
    return found ? { snapshot: found, namespace: discoveredNamespace } : undefined;
  }

  function getPendingInputCount(taskId: string): number {
    const worker = active.get(taskId);
    if (worker) return worker.pendingInputs.length;
    const queued = queuedBatches.get(taskId);
    return queued ? queued.inputs.length : 0;
  }

  function projectActiveWorker(task: PersonalTaskRecord, worker: ActiveWorker): WorkerTaskSessionSnapshot {
    const busy = !worker.settled;
    return {
      task,
      busy,
      phase: busy ? worker.sessionState.phase : "idle",
      status: busy ? worker.sessionState.status : task.status,
      ...(worker.modelId ? { modelId: worker.modelId } : {}),
      ...(busy && worker.sessionState.modelActivity ? { modelActivity: worker.sessionState.modelActivity } : {}),
      ...(busy && worker.sessionState.activeRunStartedAt !== undefined ? { activeRunStartedAt: worker.sessionState.activeRunStartedAt } : {}),
      messages: worker.sessionState.messages,
      pendingInputCount: busy ? worker.pendingInputs.length : 0,
      archived: false,
      ...(worker.sessionState.error ? { error: worker.sessionState.error } : {}),
    };
  }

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

  function findQueueEntry(taskId: string): QueueEntry | undefined {
    return queue.find(entry => entry.taskId === taskId);
  }

  function pickNextQueueIndex(): number {
    let bestIdx = -1;
    let bestRank = Number.POSITIVE_INFINITY;
    for (let i = 0; i < queue.length; i++) {
      const entry = queue[i];
      if (!entry) continue;
      if (entry.priority === "background" && active.size >= backgroundSlotCap) continue;
      const rank = priorityRank[entry.priority];
      if (rank < bestRank) {
        bestRank = rank;
        bestIdx = i;
        if (rank === 0) break;
      }
    }
    return bestIdx;
  }

  function pumpQueue() {
    if (closed) return;
    while (active.size < maxConcurrent && queue.length > 0) {
      const nextIdx = pickNextQueueIndex();
      if (nextIdx < 0) break;
      const [entry] = queue.splice(nextIdx, 1);
      if (!entry) break;
      const task = options.store.getTask(entry.taskId);
      if (!task || task.status !== "queued") {
        queuedBatches.delete(entry.taskId);
        continue;
      }
      const queuedBatch = queuedBatches.get(task.id);
      queuedBatches.delete(task.id);
      const worker: ActiveWorker = {
        taskId: task.id,
        priority: entry.priority,
        sessionState: createInitialWorkerSessionState(task.title),
        pendingInputs: [],
        lastDeltaNotifyAt: 0,
        lastActivityAt: Date.now(),
        finishing: false,
      };
      active.set(task.id, worker);
      const runPromise = runWorker(task, worker, queuedBatch).finally(() => {
        inFlightRuns.delete(runPromise);
        pumpQueue();
      });
      worker.run = runPromise;
      inFlightRuns.add(runPromise);
    }
  }

  async function runWorker(initialTask: PersonalTaskRecord, worker: ActiveWorker, queuedBatch?: QueuedBatch) {
    options.store.updateTask(initialTask.id, {
      status: "running",
      lastActivityAt: new Date().toISOString(),
    });
    options.onChanged?.();
    notifyTaskNow(initialTask.id);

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
      worker.modelId = resolved.config.modelId;
      const existingArchive = await readArchivedWorkerSession(initialTask).catch(() => undefined);
      if (worker.stopReason) return;
      const executionConfig: AppConfig = {
        ...resolved.config,
        // Keep background Worker sessions isolated from the user's main sessions.db
        // so invisible Alfi workers never pollute the Projects sidebar with empty sessions.
        databasePath: `${options.databasePath}.workers.db`,
        sessionNamespace: existingArchive?.namespace ?? resolved.projectId,
        ...(existingArchive ? { sessionId: initialTask.workerSessionId } : {}),
        workspaceRoot: initialTask.worktreePath ?? initialTask.workspaceRoot,
        // Preserve the parent project root when executing inside an isolated git worktree
        // so project trust (skills, MCP servers, plugins, and .alphacode/permissions.json)
        // resolves identically to a main session worktree.
        projectRoot: resolved.config.projectRoot ?? initialTask.workspaceRoot,
        // Personal workers run full-access by default; destructive/irreversible
        // red-line commands (and explicit user `ask` rules) escalate via policyGuard
        // into Alfi's `waiting_confirm` confirmation flow instead of silently denying.
        permissionMode: "full",
        interactionMode: "default",
      };

      const approve = async (action: ApprovalRequest, signal: AbortSignal): Promise<boolean> => {
        if (signal.aborted || closed || worker.stopReason) return false;
        const command = action.preview.type === "command" ? action.preview.command : undefined;
        const actionLabel = command ? `\`${command.slice(0, 140)}\`` : `工具 \`${action.name}\``;
        const confirmId = randomUUID();
        const confirm: PersonalPendingConfirm = {
          id: confirmId,
          taskId: initialTask.id,
          kind: "tool_confirm",
          prompt: `后台处理「${initialTask.title}」时准备执行 ${actionLabel}，确认要继续吗？`,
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
        worker.sessionState = { ...worker.sessionState, ...applyApproval(worker.sessionState, action) };
        options.onChanged?.();
        notifyTaskNow(initialTask.id);
        if (waiting) {
          options.onEvent?.({
            kind: "waiting_confirm",
            task: waiting,
            message: confirm.prompt,
          });
        }
        return await new Promise<boolean>(resolve => {
          let settled = false;
          let confirmTimer: ReturnType<typeof setTimeout> | undefined;
          const cleanup = () => {
            if (confirmTimer) {
              clearTimeout(confirmTimer);
              confirmTimer = undefined;
            }
            signal.removeEventListener("abort", onAbort);
            if (worker.pendingApprovalResolve === finish) worker.pendingApprovalResolve = undefined;
          };
          const onAbort = () => {
            if (settled) return;
            settled = true;
            cleanup();
            worker.sessionState = { ...worker.sessionState, ...applyApproval(worker.sessionState, undefined) };
            notifyTaskNow(initialTask.id);
            resolve(false);
          };
          const finish = (allow: boolean) => {
            if (settled) return;
            settled = true;
            cleanup();
            worker.lastActivityAt = Date.now();
            worker.sessionState = { ...worker.sessionState, ...applyApproval(worker.sessionState, undefined) };
            notifyTaskNow(initialTask.id);
            resolve(allow);
          };
          worker.pendingApprovalResolve = finish;
          signal.addEventListener("abort", onAbort, { once: true });
          // Unattended scheduled/background tasks auto-deny after the fallback timeout
          // so a 3 AM cron hit on a red-line command cannot wedge a concurrency slot forever.
          if (worker.priority === "background" && backgroundConfirmTimeoutMs > 0) {
            confirmTimer = setTimeout(() => {
              const current = options.store.getTask(initialTask.id);
              if (current?.status === "waiting_confirm" && current.pendingConfirm?.id === confirmId) {
                options.store.updateTask(initialTask.id, { status: "running", pendingConfirm: null });
                options.onChanged?.();
              }
              finish(false);
            }, backgroundConfirmTimeoutMs);
            confirmTimer.unref?.();
          }
          // The notification above can synchronously trigger cancellation.
          if (signal.aborted || closed || worker.stopReason) finish(false);
        });
      };

      const providerOptions: CreateProviderOptions = options.providerOverride?.(executionConfig, resolved.credential) ?? {
        getEnv: name => name === executionConfig.apiKeyEnv && resolved.credential !== undefined
          ? resolved.credential
          : process.env[name],
      };

      const schedules = options.resolveSchedules?.(resolved.projectId);
      runtime = await (options.createWorkerRuntime ?? createRuntime)(executionConfig, {
        approve,
        policyGuard: evaluatePersonalWorkerPolicyGuard,
        provider: providerOptions,
        ...(existingArchive ? {} : { draftSessionId: initialTask.workerSessionId }),
        trace: executionConfig.traceEnabled === false ? undefined : options.trace,
        usage: options.usage,
        usageSource: "personal",
        memory: options.memoryService ? { service: options.memoryService, writeMode: "readonly" } : undefined,
        ...(options.uploads ? { uploads: options.uploads } : {}),
        ...(options.browser ? { browser: options.browser } : {}),
        ...(schedules ? { schedules } : {}),
      });
      // Heal legacy archived workers that persisted `permissionMode: "auto"` or
      // `interactionMode: "plan"` before personal workers moved to full-access + red-line guard.
      if (runtime.permissionMode !== "full") {
        await runtime.setPermissionMode("full");
      }
      if ((runtime.interactionMode ?? "default") !== "default") {
        await runtime.setInteractionMode?.("default");
      }
      worker.runtime = runtime;
      worker.modelId = runtime.modelId || worker.modelId;
      if (worker.stopReason) return;

      const unsubscribe = runtime.subscribe(event => {
        worker.lastActivityAt = Date.now();
        worker.sessionState = applyChatEvent(worker.sessionState, event);
        if (event.type === "assistant.delta") {
          streamBuffer += event.text;
          notifyTaskDelta(worker);
          return;
        }
        if (event.type === "assistant.activity") {
          notifyTaskDelta(worker);
          return;
        }
        if (event.type === "assistant.commit") {
          const committed = event.text.trim();
          if (committed) lastAssistantText = committed;
          streamBuffer = "";
        }
        if (event.type === "tool.end" && event.tool.status === "succeeded" && event.tool.path) {
          lastOutputRef = event.tool.path;
        }
        notifyTaskNow(initialTask.id);
      });

      try {
        const promptPrefix = initialTask.isolationMode === "git_worktree"
          ? "你正在作为 Alfi 的后台独立 Worker 在隔离的 git worktree 中执行任务。完成后用简明的话汇报结果与关键产物。"
          : "你正在作为 Alfi 的后台独立 Worker 在当前工作区执行任务。完成后用简明的话汇报结果与关键产物。";

        const isResume = Boolean(queuedBatch?.isResume);
        const initialInputs = isResume
          ? (queuedBatch?.inputs ?? [])
          : [initialTask.goal, ...(queuedBatch?.inputs ?? [])];
        let currentPrompt = isResume
          ? formatWorkerBatchPrompt(initialInputs, false)
          : `${promptPrefix}\n\n任务目标：${formatWorkerBatchPrompt(initialInputs, true)}`;

        worker.sessionState = {
          ...worker.sessionState,
          messages: [...runtime.messages],
        };

        let turnIndex = 0;
        while (!worker.stopReason && !closed) {
          turnIndex++;
          streamBuffer = "";
          const turnId = turnIndex === 1 && !isResume
            ? `alfi-worker:${initialTask.id}`
            : `alfi-worker:${initialTask.id}:${randomUUID().slice(0, 8)}`;
          worker.sessionState = {
            ...worker.sessionState,
            messages: [
              ...worker.sessionState.messages,
              { id: `alfi-worker-user:${turnId}`, role: "user", text: currentPrompt },
            ],
            busy: true,
            phase: "thinking",
            status: "Connecting…",
            activeRunStartedAt: Date.now(),
          };
          notifyTaskNow(initialTask.id);

          const result = await runtime.send(currentPrompt, turnId);
          if (!worker.stopReason && result.status !== "completed") {
            throw new Error(result.error ?? `WORKER_${result.status.toUpperCase()}`);
          }

          if (worker.stopReason || closed) break;
          // Drain all follow-up instructions queued while this turn was running and batch them
          // into a single consolidated turn inside the same worker session.
          if (worker.pendingInputs.length === 0) {
            worker.finishing = true;
            break;
          }
          const nextBatch = worker.pendingInputs.splice(0, worker.pendingInputs.length);
          currentPrompt = formatWorkerBatchPrompt(nextBatch, false);
          options.onChanged?.();
          notifyTaskNow(initialTask.id);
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
        let finalTask: PersonalTaskRecord | undefined;
        if (worker.stopReason) {
          const reason = worker.stopReason;
          const stopped = options.store.updateTask(initialTask.id, {
            status: reason === "stalled" ? "failed" : reason,
            pendingConfirm: null,
            ...(reason === "cancelled" ? { worktreePath: null, worktreeBranch: null } : {}),
            ...(reason === "stalled" ? { resultSummary: "后台任务长时间无响应，已自动停止。" } : {}),
          });
          finalTask = stopped;
          options.onChanged?.();
          if (stopped && reason !== "interrupted") options.onEvent?.({
            kind: reason,
            task: stopped,
            message: reason === "cancelled" ? `已停止后台任务「${stopped.title}」。` : `「${stopped.title}」在后台卡住了，我已经帮它停掉了，需要的话可以再让我重跑一次。`,
          });
        } else if (outcome) {
          const updated = options.store.updateTask(initialTask.id, outcome.patch);
          if (updated?.outputRef) {
            options.store.upsertLink({
              fromId: updated.id,
              toId: updated.outputRef,
              relation: "output",
              createdAt: new Date().toISOString(),
            });
          }
          finalTask = updated;
          options.onChanged?.();
          if (updated) options.onEvent?.({ kind: outcome.kind, task: updated, message: outcome.message });
        }
        const settledMessages = settlePendingTools(worker.sessionState.messages).map(message => (
          message.streaming ? { ...message, streaming: false } : message
        ));
        worker.settled = true;
        worker.sessionState = {
          ...worker.sessionState,
          messages: settledMessages,
          busy: false,
          phase: "idle",
          status: finalTask?.status ?? "completed",
          modelActivity: undefined,
          activeRunStartedAt: undefined,
        };
        notifyTaskNow(initialTask.id);
      } finally {
        if (worker.deltaTimer) {
          clearTimeout(worker.deltaTimer);
          worker.deltaTimer = undefined;
        }
        active.delete(initialTask.id);
      }
    }
  }

  function promotePriority(current: PersonalTaskPriority, incoming?: PersonalTaskPriority): PersonalTaskPriority {
    if (!incoming) return current === "background" ? "normal" : current;
    return priorityRank[incoming] < priorityRank[current] ? incoming : current;
  }

  async function routeToTask(
    taskId: string,
    rawInstruction: string,
    priority?: PersonalTaskPriority,
  ): Promise<RouteTaskResult> {
    if (recovery) await recovery;
    if (closed) throw new Error("ORCHESTRATOR_CLOSED");
    const instruction = rawInstruction.trim().slice(0, 8000);
    if (!instruction) return { ok: false, mode: "rejected", reason: "EMPTY_INSTRUCTION" };

    let task = options.store.getTask(taskId);
    if (!task) return { ok: false, mode: "rejected", reason: "TASK_NOT_FOUND" };
    const canonicalTaskId = task.id;

    if (
      confirmations.has(canonicalTaskId)
      || cancellations.has(canonicalTaskId)
      || reconciliations.has(canonicalTaskId)
      || options.store.listMergeJournals().some(entry => entry.taskId === canonicalTaskId)
    ) {
      return { ok: false, mode: "rejected", task, reason: "TASK_BUSY" };
    }

    // Case 1: Live worker in flight.
    const existingWorker = active.get(task.id);
    if (existingWorker) {
      if (!existingWorker.stopReason && !existingWorker.finishing) {
        existingWorker.pendingInputs.push(instruction);
        existingWorker.lastActivityAt = Date.now();
        options.store.updateTask(task.id, { lastActivityAt: new Date().toISOString() });
        options.onChanged?.();
        notifyTaskNow(task.id);
        return {
          ok: true,
          mode: "batched_running",
          task: options.store.getTask(task.id) ?? task,
          pendingInputCount: existingWorker.pendingInputs.length,
        };
      }
      // If the worker is already finishing its turn (closing runtime), wait for it to settle
      // and then cleanly resume the same worker session instead of dropping the follow-up.
      if (existingWorker.stopReason) {
        return { ok: false, mode: "rejected", task, reason: "TASK_STOPPING" };
      }
      await existingWorker.run;
      if (closed) throw new Error("ORCHESTRATOR_CLOSED");
      task = options.store.getTask(task.id);
      if (!task) return { ok: false, mode: "rejected", reason: "TASK_NOT_FOUND" };
    }

    // Case 2: Already queued waiting for a concurrency slot — coalesce into its queued batch.
    const queuedEntry = findQueueEntry(task.id);
    if (task.status === "queued" && queuedEntry) {
      queuedEntry.priority = promotePriority(queuedEntry.priority, priority);
      const batch = queuedBatches.get(task.id) ?? { isResume: false, inputs: [] };
      batch.inputs.push(instruction);
      queuedBatches.set(task.id, batch);
      const updated = options.store.updateTask(task.id, { lastActivityAt: new Date().toISOString() }) ?? task;
      options.onChanged?.();
      notifyTaskNow(task.id);
      pumpQueue();
      return {
        ok: true,
        mode: "batched_queued",
        task: updated,
        pendingInputCount: batch.inputs.length,
      };
    }

    // Case 3: Settled / waiting_confirm / interrupted / failed / cancelled — resume the SAME workerSessionId.
    let worktreePatch: {
      worktreePath?: string;
      worktreeBranch?: string;
      baseCommit?: string;
    } = {};
    if (task.isolationMode === "git_worktree") {
      const hasLiveWorktree = Boolean(task.worktreePath && existsSync(task.worktreePath));
      if (!hasLiveWorktree) {
        const allocation = await allocateTaskWorkspace({
          workspaceRoot: task.workspaceRoot,
          projectId: task.projectId,
          shortId: makeShortId(),
          worktreeBaseDir: options.worktreeBaseDir,
        });
        if (closed) {
          await cleanupTaskWorktree({ workspaceRoot: task.workspaceRoot, ...allocation });
          throw new Error("ORCHESTRATOR_CLOSED");
        }
        worktreePatch = {
          ...(allocation.worktreePath ? { worktreePath: allocation.worktreePath } : {}),
          ...(allocation.worktreeBranch ? { worktreeBranch: allocation.worktreeBranch } : {}),
          ...(allocation.baseCommit ? { baseCommit: allocation.baseCommit } : {}),
        };
      }
    }

    // Re-check queue/active in case another concurrent routeToTask queued this task while allocating worktree.
    const racedWorker = active.get(task.id);
    if (racedWorker && !racedWorker.stopReason && !racedWorker.finishing) {
      if (worktreePatch.worktreePath) {
        await cleanupTaskWorktree({ workspaceRoot: task.workspaceRoot, ...worktreePatch });
      }
      racedWorker.pendingInputs.push(instruction);
      racedWorker.lastActivityAt = Date.now();
      options.onChanged?.();
      notifyTaskNow(task.id);
      return {
        ok: true,
        mode: "batched_running",
        task: options.store.getTask(task.id) ?? task,
        pendingInputCount: racedWorker.pendingInputs.length,
      };
    }
    const racedQueuedEntry = findQueueEntry(task.id);
    if (racedQueuedEntry) {
      if (worktreePatch.worktreePath) {
        await cleanupTaskWorktree({ workspaceRoot: task.workspaceRoot, ...worktreePatch });
      }
      racedQueuedEntry.priority = promotePriority(racedQueuedEntry.priority, priority);
      const batch = queuedBatches.get(task.id) ?? { isResume: true, inputs: [] };
      batch.inputs.push(instruction);
      queuedBatches.set(task.id, batch);
      options.onChanged?.();
      notifyTaskNow(task.id);
      pumpQueue();
      return {
        ok: true,
        mode: "batched_queued",
        task: options.store.getTask(task.id) ?? task,
        pendingInputCount: batch.inputs.length,
      };
    }

    const now = new Date().toISOString();
    const updated = options.store.updateTask(task.id, {
      status: "queued",
      pendingConfirm: null,
      ...worktreePatch,
      lastActivityAt: now,
      updatedAt: now,
    }) ?? task;
    queuedBatches.set(task.id, { isResume: true, inputs: [instruction] });
    queue.push({ taskId: task.id, priority: priority ?? "normal" });
    options.onChanged?.();
    notifyTaskNow(task.id);
    pumpQueue();
    return {
      ok: true,
      mode: "resumed",
      task: options.store.getTask(task.id) ?? updated,
      pendingInputCount: getPendingInputCount(task.id),
    };
  }

  function findDuplicateActiveTask(resolvedProjectId: string, input: DispatchTaskInput): PersonalTaskRecord | undefined {
    const normalizedTitle = normalizeTaskFingerprint(input.title);
    const normalizedGoal = normalizeTaskFingerprint(input.goal);
    if (!normalizedTitle && !normalizedGoal) return undefined;

    const candidates = options.store.listTasks({ limit: 30, statuses: ["queued", "running", "waiting_confirm"] });
    return candidates.find(task => {
      if ((task.projectId ?? "") !== resolvedProjectId) return false;
      // Only auto-deduplicate into genuinely in-flight tasks (queued/running, or a live worker waiting on tool approval).
      // Avoid silently clearing a settled worktree's merge_worktree confirmation pill.
      if (task.status === "waiting_confirm" && !active.has(task.id)) return false;
      const worker = active.get(task.id);
      if (worker && (worker.stopReason || worker.finishing)) return false;
      const sameTitle = normalizedTitle.length > 0 && normalizeTaskFingerprint(task.title) === normalizedTitle;
      const sameGoal = normalizedGoal.length > 0 && normalizeTaskFingerprint(task.goal) === normalizedGoal;
      return sameTitle || sameGoal;
    });
  }

  function isIdenticalGoalInFlight(task: PersonalTaskRecord, rawGoal: string): boolean {
    const normalizedGoal = normalizeTaskFingerprint(rawGoal);
    if (!normalizedGoal) return true;
    if (normalizeTaskFingerprint(task.goal) === normalizedGoal) return true;
    const worker = active.get(task.id);
    if (worker?.pendingInputs.some(item => normalizeTaskFingerprint(item) === normalizedGoal)) return true;
    const queued = queuedBatches.get(task.id);
    if (queued?.inputs.some(item => normalizeTaskFingerprint(item) === normalizedGoal)) return true;
    return false;
  }

  async function dispatchTask(input: DispatchTaskInput): Promise<PersonalTaskRecord> {
    if (input.routeToTaskId) {
      const routed = await routeToTask(input.routeToTaskId, input.goal, input.priority);
      if (routed.ok && routed.task) return routed.task;
      throw Object.assign(new Error(routed.reason ?? "TASK_ROUTE_FAILED"), { code: routed.reason ?? "TASK_ROUTE_FAILED" });
    }
    if (recovery) await recovery;
    if (closed) throw new Error("ORCHESTRATOR_CLOSED");
    const resolved = await options.resolveBaseConfig(input.projectId);
    if (closed) throw new Error("ORCHESTRATOR_CLOSED");

    if (!input.forceNew && !input.taskId) {
      const duplicate = findDuplicateActiveTask(resolved.projectId, input);
      if (duplicate) {
        if (isIdenticalGoalInFlight(duplicate, input.goal)) {
          const queuedEntry = findQueueEntry(duplicate.id);
          if (queuedEntry && input.priority) {
            queuedEntry.priority = promotePriority(queuedEntry.priority, input.priority);
          }
          const refreshed = options.store.updateTask(duplicate.id, { lastActivityAt: new Date().toISOString() }) ?? duplicate;
          options.onChanged?.();
          pumpQueue();
          return refreshed;
        }
        const routed = await routeToTask(duplicate.id, input.goal, input.priority);
        if (routed.ok && routed.task) return routed.task;
      }
    }

    const id = input.taskId ?? randomUUID();
    const shortId = makeShortId();
    const allocation = await allocateTaskWorkspace({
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
      kind: input.kind ?? "coding",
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
    if (record.projectId) {
      options.store.upsertLink({ fromId: record.id, toId: record.projectId, relation: "project", createdAt: now });
    }
    queue.push({ taskId: record.id, priority: input.priority ?? "normal" });
    options.onChanged?.();
    pumpQueue();
    return options.store.getTask(record.id) ?? record;
  }

  async function cancelTask(task: PersonalTaskRecord): Promise<{ ok: boolean; status?: string }> {
    const queuedIdx = queue.findIndex(entry => entry.taskId === task.id);
    if (queuedIdx >= 0) queue.splice(queuedIdx, 1);
    queuedBatches.delete(task.id);
    const worker = active.get(task.id);
    if (worker) {
      worker.pendingInputs.length = 0;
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
    options.onTaskChanged?.(task.id);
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
      options.onTaskChanged?.(task.id);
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
          options.onTaskChanged?.(task.id);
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
        options.onTaskChanged?.(task.id);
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
      options.onTaskChanged?.(task.id);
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
    options.onTaskChanged?.(task.id);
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
        options.onTaskChanged?.(taskId);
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

    routeToTask(taskId, instruction) {
      const pending = routeToTask(taskId, instruction).finally(() => { routes.delete(pending); });
      routes.add(pending);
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

    async recallTaskDetail(id, recallOpts = {}) {
      const task = options.store.getTask(id);
      if (!task) return { found: false };
      const section: RecallTaskSection = recallOpts.section ?? "summary";
      const links = options.store.listLinks(task.id).map(link => ({ toId: link.toId, relation: link.relation }));

      if (section === "messages") {
        const sessionSnapshot = await this.getTaskSession(task.id);
        const messages = sessionSnapshot?.messages ?? [];
        const transcript = formatTranscriptForRecall(messages);
        const page = sliceUtf8Page(transcript, recallOpts.offset ?? 0, recallOpts.limit);
        return {
          found: true,
          section: "messages",
          summary: `${task.title} (${task.status})`,
          content: page.content,
          offset: page.offset,
          nextOffset: page.nextOffset,
          totalBytes: page.totalBytes,
          hasMore: page.hasMore,
          messageCount: messages.length,
        };
      }

      if (section === "output") {
        const fileRes = await readSafeTaskOutput(task);
        if (!fileRes.ok) {
          return {
            found: true,
            section: "output",
            summary: `${task.title} (${task.status})`,
            ...(task.outputRef ? { path: task.outputRef } : {}),
            error: fileRes.error,
          };
        }
        const page = sliceUtf8Page(fileRes.text, recallOpts.offset ?? 0, recallOpts.limit);
        return {
          found: true,
          section: "output",
          summary: `${task.title} (${task.status})`,
          ...(task.outputRef ? { path: task.outputRef } : {}),
          content: page.content,
          offset: page.offset,
          nextOffset: page.nextOffset,
          totalBytes: page.totalBytes,
          hasMore: page.hasMore,
        };
      }

      const sessionSnapshot = await this.getTaskSession(task.id).catch(() => undefined);
      return {
        found: true,
        section: "summary",
        summary: `${task.title} (${task.status})`,
        detail: JSON.stringify({
          id: task.id,
          shortId: task.shortId,
          title: task.title,
          goal: task.goal,
          kind: task.kind,
          status: task.status,
          isolationMode: task.isolationMode,
          worktreeBranch: task.worktreeBranch,
          outputRef: task.outputRef,
          resultSummary: task.resultSummary,
          messageCount: sessionSnapshot?.messages.length ?? 0,
          hasOutput: Boolean(task.outputRef),
          recallHints: {
            messages: `alphacode task recall ${task.id} --section messages`,
            ...(task.outputRef ? { output: `alphacode task recall ${task.id} --section output` } : {}),
          },
        }),
        messageCount: sessionSnapshot?.messages.length ?? 0,
        links,
      };
    },

    async getTaskSession(taskId) {
      const task = options.store.getTask(taskId);
      if (!task) return undefined;
      const worker = active.get(task.id);
      if (worker) {
        return projectActiveWorker(task, worker);
      }
      const archived = await readArchivedWorkerSession(task);
      const pendingInputCount = getPendingInputCount(task.id);
      if (task.status === "queued") {
        const modelId = archived ? extractArchiveModelId(archived.snapshot) : undefined;
        return {
          task,
          busy: true,
          phase: "queued",
          status: "Queued",
          ...(modelId ? { modelId } : {}),
          messages: archived ? restoreMessages(archived.snapshot.data) : [],
          pendingInputCount,
          archived: Boolean(archived),
        };
      }
      if (!archived) {
        return {
          task,
          busy: false,
          phase: "idle",
          status: task.status,
          messages: [],
          pendingInputCount: 0,
          archived: false,
        };
      }
      const modelId = extractArchiveModelId(archived.snapshot);
      return {
        task,
        busy: false,
        phase: "idle",
        status: task.status,
        ...(modelId ? { modelId } : {}),
        messages: restoreMessages(archived.snapshot.data),
        pendingInputCount: 0,
        archived: true,
      };
    },

    peekTaskSession(taskId) {
      const task = options.store.getTask(taskId);
      if (!task) return undefined;
      const worker = active.get(task.id);
      if (worker) {
        return projectActiveWorker(task, worker);
      }
      if (task.status === "queued") {
        return {
          task,
          busy: true,
          phase: "queued",
          status: "Queued",
          messages: [],
          pendingInputCount: getPendingInputCount(task.id),
          archived: false,
        };
      }
      return undefined;
    },

    getPendingInputCount(taskId) {
      return getPendingInputCount(taskId);
    },

    hasActiveWork() {
      return recovering || reconciliations.size > 0 || active.size > 0 || queue.length > 0 || dispatches.size > 0 || routes.size > 0 || cancellations.size > 0 || confirmations.size > 0;
    },

    close() {
      if (closing) return closing;
      closed = true;
      clearInterval(watchdog);
      for (const entry of queue) {
        options.store.updateTask(entry.taskId, { status: "interrupted", pendingConfirm: null });
      }
      queue.length = 0;
      queuedBatches.clear();
      for (const worker of active.values()) {
        worker.pendingInputs.length = 0;
        if (worker.deltaTimer) {
          clearTimeout(worker.deltaTimer);
          worker.deltaTimer = undefined;
        }
        stopWorker(worker, "interrupted");
      }
      closing = (async () => {
        await recovery;
        await Promise.allSettled([...dispatches, ...routes]);
        await Promise.allSettled([...inFlightRuns, ...reconciliations.values(), ...cancellations.values(), ...[...confirmations.values()].map(pending => pending.result)]);
        const archiveStore = workerArchiveStorePromise ? await workerArchiveStorePromise.catch(() => undefined) : undefined;
        workerArchiveStorePromise = undefined;
        await archiveStore?.close().catch(() => undefined);
        options.onChanged?.();
      })();
      return closing;
    },
  };
}
