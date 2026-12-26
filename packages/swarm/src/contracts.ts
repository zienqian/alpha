export type SwarmLeadMode = "normal" | "delegate";

export type SwarmAgentType = "explore" | "plan" | "general";

export type SwarmStatus = "active" | "shutting_down" | "completed" | "aborted";

export type SwarmWorkspaceMode = "inherit" | "worktree";

export type SwarmWorkerState =
  | "starting"
  | "working"
  | "waiting"
  | "shutting_down"
  | "stopped"
  | "failed";

export type SwarmTaskStatus =
  | "pending"
  | "blocked"
  | "in_progress"
  | "completed"
  | "cancelled";

export type SwarmMessageKind =
  | "message"
  | "broadcast"
  | "idle_notification"
  | "shutdown_request"
  | "shutdown_response"
  | "plan_approval_request"
  | "plan_approval_response";

export type SwarmProtocolKind = "shutdown_request" | "plan_approval_request";

export type SwarmProtocolStatus = "pending" | "approved" | "rejected" | "cancelled";

export type SwarmErrorCode =
  | "SWARM_NOT_ACTIVE"
  | "SWARM_CLOSED"
  | "SWARM_INVALID_NAME"
  | "SWARM_DUPLICATE_WORKER"
  | "SWARM_WORKER_NOT_FOUND"
  | "SWARM_MAX_WORKERS_REACHED"
  | "SWARM_WORKTREE_UNAVAILABLE"
  | "SWARM_WORKTREE_NOT_ATTACHED"
  | "SWARM_WORKER_BUSY"
  | "SWARM_TASK_NOT_FOUND"
  | "SWARM_TASK_CYCLE"
  | "SWARM_TASK_BLOCKED"
  | "SWARM_TASK_ALREADY_CLAIMED"
  | "SWARM_TASK_INVALID_TRANSITION"
  | "SWARM_PROTOCOL_NOT_FOUND"
  | "SWARM_PROTOCOL_ALREADY_SETTLED"
  | "SWARM_PROTOCOL_UNAUTHORIZED"
  | "SWARM_DELEGATE_MODE_ACTIVE"
  | "SWARM_PLAN_APPROVAL_REQUIRED";

export interface SwarmRecord {
  readonly id: string;
  readonly sessionId: string;
  readonly title: string;
  readonly leadMode: SwarmLeadMode;
  readonly status: SwarmStatus;
  readonly maxWorkers: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface SwarmWorkerRecord {
  readonly id: string;
  readonly swarmId: string;
  readonly name: string;
  readonly role: string;
  readonly brief: string;
  readonly modelId?: string;
  readonly readOnly: boolean;
  readonly autoShutdown: boolean;
  readonly requirePlanApproval: boolean;
  readonly planApproved: boolean;
  readonly workspaceMode: SwarmWorkspaceMode;
  readonly worktreePath?: string;
  readonly worktreeBranch?: string;
  readonly worktreeBaseBranch?: string;
  readonly worktreeBaseCommit?: string;
  readonly worktreeRepoRoot?: string;
  readonly state: SwarmWorkerState;
  readonly turnsCompleted: number;
  readonly lastSummary?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface SwarmTaskRecord {
  readonly id: string;
  readonly swarmId: string;
  readonly title: string;
  readonly description: string;
  readonly status: SwarmTaskStatus;
  readonly ownerWorker?: string;
  readonly blockedBy: readonly string[];
  readonly resultSummary?: string;
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface SwarmMessageRecord {
  readonly id: string;
  readonly swarmId: string;
  readonly fromActor: string;
  readonly toActor: string;
  readonly kind: SwarmMessageKind;
  readonly requestId?: string;
  readonly content: string;
  readonly approved?: boolean;
  readonly readAt?: string;
  readonly createdAt: string;
}

export interface SwarmProtocolRecord {
  readonly requestId: string;
  readonly swarmId: string;
  readonly kind: SwarmProtocolKind;
  readonly sender: string;
  readonly target: string;
  readonly status: SwarmProtocolStatus;
  readonly payload: string;
  readonly responseNote?: string;
  readonly createdAt: string;
  readonly resolvedAt?: string;
}

export type SwarmResult<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly code: SwarmErrorCode; readonly message: string };

export const SWARM_TOOL_NAMES = Object.freeze(new Set<string>([
  "agent",
  "swarm_control",
  "swarm_task",
  "swarm_message",
]));

export const SWARM_DEFAULT_MAX_WORKERS = 6;
export const SWARM_HARD_MAX_WORKERS = 16;

const WORKER_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,23}$/;
const RESERVED_NAMES = new Set(["all", "lead", "coordinator", "*"]);

export function isValidWorkerName(raw: string): boolean {
  const trimmed = raw.trim();
  if (!WORKER_NAME_PATTERN.test(trimmed)) return false;
  if (RESERVED_NAMES.has(trimmed) || trimmed.startsWith("coordinator-")) return false;
  return true;
}

export function isActiveWorkerState(state: SwarmWorkerState): boolean {
  return state === "starting" || state === "working" || state === "waiting" || state === "shutting_down";
}
