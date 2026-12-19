import { CirclePause, Play, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import type { ChannelAgentRecord, ChannelTaskRecord, ChannelTaskStatus } from "../api";
import { TASK_STATUS_LABEL, isParkedStatus, isTerminalStatus } from "./task-config";
import { AgentAvatar, StatusIcon } from "./task-icons";

export type RunConfirmIntent =
  | {
      readonly mode: "assign";
      readonly task: ChannelTaskRecord;
      readonly agent: ChannelAgentRecord;
      readonly targetStatus?: ChannelTaskStatus;
    }
  | {
      readonly mode: "assign-parked";
      readonly task: ChannelTaskRecord;
      readonly agent: ChannelAgentRecord;
    }
  | {
      readonly mode: "promote";
      readonly task: ChannelTaskRecord;
      readonly agent: ChannelAgentRecord;
      readonly targetStatus: ChannelTaskStatus;
      readonly moveAnchors?: {
        readonly beforeId: string | null;
        readonly afterId: string | null;
        readonly position: number;
      };
    };

/**
 * Pure Multica run-confirm gate predicate: returns a confirmation intent whenever
 * assigning to an agent or promoting an agent-owned task out of Backlog would wake it.
 */
export function resolveRunConfirmIntent(
  task: ChannelTaskRecord,
  patch: {
    readonly status?: ChannelTaskStatus;
    readonly assigneeAgentId?: string | null;
    readonly moveAnchors?: {
      readonly beforeId: string | null;
      readonly afterId: string | null;
      readonly position: number;
    };
  },
  agents: readonly ChannelAgentRecord[],
): RunConfirmIntent | null {
  const effectiveStatus = patch.status ?? task.status;

  if (patch.assigneeAgentId && patch.assigneeAgentId !== task.assigneeAgentId) {
    if (isTerminalStatus(effectiveStatus)) return null;
    const agent = agents.find(a => a.id === patch.assigneeAgentId);
    if (!agent) return null;
    if (isParkedStatus(effectiveStatus)) {
      return { mode: "assign-parked", task, agent };
    }
    return {
      mode: "assign",
      task,
      agent,
      ...(patch.status ? { targetStatus: patch.status } : {}),
    };
  }

  if (
    patch.status
    && patch.status !== task.status
    && isParkedStatus(task.status)
    && !isParkedStatus(patch.status)
    && !isTerminalStatus(patch.status)
    && task.assigneeAgentId
  ) {
    const agent = agents.find(a => a.id === task.assigneeAgentId);
    if (!agent) return null;
    return {
      mode: "promote",
      task,
      agent,
      targetStatus: patch.status,
      ...(patch.moveAnchors ? { moveAnchors: patch.moveAnchors } : {}),
    };
  }

  return null;
}

export function RunConfirmDialog({
  intent,
  onCancel,
  onConfirm,
}: {
  readonly intent: RunConfirmIntent | null;
  readonly onCancel: () => void;
  readonly onConfirm: (decision: {
    readonly start: boolean;
    readonly moveToTodo?: boolean;
  }) => void;
}) {
  if (!intent) return null;

  const isAssignParked = intent.mode === "assign-parked";
  const isPromote = intent.mode === "promote";

  return (
    <Dialog open onOpenChange={open => { if (!open) onCancel(); }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-sm">
            <AgentAvatar agent={intent.agent} size="sm" />
            <span>
              {isAssignParked
                ? `指派给 @${intent.agent.handle}`
                : isPromote
                  ? `移入 ${TASK_STATUS_LABEL[intent.targetStatus]} 并唤醒 @${intent.agent.handle}？`
                  : `指派并唤醒 @${intent.agent.handle}？`}
            </span>
          </DialogTitle>
          <DialogDescription className="pt-1 text-xs leading-relaxed">
            {isAssignParked ? (
              <>
                <span className="font-mono text-foreground">{intent.task.key}</span> 当前处于{" "}
                <span className="inline-flex items-center gap-1 font-medium text-foreground">
                  <CirclePause className="size-3" aria-hidden="true" />
                  Backlog
                </span>{" "}
                暂存列。你可以将其移至 Todo 立即开始执行，或仅记录负责人并保持暂存。
              </>
            ) : isPromote ? (
              <>
                将 <span className="font-mono text-foreground">{intent.task.key}</span> 移出 Backlog 进入{" "}
                <span className="inline-flex items-center gap-1 font-medium text-foreground">
                  <StatusIcon status={intent.targetStatus} className="size-3" />
                  {TASK_STATUS_LABEL[intent.targetStatus]}
                </span>{" "}
                后，将自动唤醒 <span className="font-mono text-foreground">@{intent.agent.handle}</span> 开始执行。
              </>
            ) : (
              <>
                确认将 <span className="font-mono text-foreground">{intent.task.key}</span> 指派给{" "}
                <span className="font-mono text-foreground">@{intent.agent.handle}</span>？选择「确认并启动」将立即在任务线程唤醒该 Agent。
              </>
            )}
          </DialogDescription>
        </DialogHeader>

        <DialogFooter className="gap-2 pt-2 sm:justify-end">
          <Button variant="ghost" size="sm" onClick={onCancel} className="h-8 text-xs">
            取消
          </Button>
          {isAssignParked ? (
            <>
              <Button
                variant="outline"
                size="sm"
                onClick={() => onConfirm({ start: false, moveToTodo: false })}
                className="h-8 text-xs"
              >
                仅指派，留在 Backlog
              </Button>
              <Button
                size="sm"
                onClick={() => onConfirm({ start: true, moveToTodo: true })}
                className="h-8 gap-1.5 text-xs"
              >
                <Play className="size-3" aria-hidden="true" />
                <span>移至 Todo 并启动</span>
              </Button>
            </>
          ) : (
            <>
              <Button
                variant="outline"
                size="sm"
                onClick={() => onConfirm({ start: false })}
                className="h-8 text-xs"
              >
                暂不开始
              </Button>
              <Button
                size="sm"
                onClick={() => onConfirm({ start: true })}
                className="h-8 gap-1.5 text-xs"
              >
                <Play className="size-3" aria-hidden="true" />
                <span>{isPromote ? "移入并启动" : "确认并启动"}</span>
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function DeleteTaskDialog({
  task,
  busy,
  onCancel,
  onConfirm,
}: {
  readonly task: ChannelTaskRecord | null;
  readonly busy: boolean;
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
}) {
  return (
    <AlertDialog open={Boolean(task)} onOpenChange={open => { if (!open && !busy) onCancel(); }}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle className="flex items-center gap-2 text-sm">
            <Trash2 className="size-4 text-status-danger" aria-hidden="true" />
            <span>删除任务 {task?.key}？</span>
          </AlertDialogTitle>
          <AlertDialogDescription className="text-xs leading-relaxed">
            删除后任务「{task?.title}」将从看板永久移除且无法恢复。如果只是不再继续，建议将其状态改为{" "}
            <span className="font-medium text-foreground">Cancelled</span> 以保留历史记录。
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy} className="h-8 text-xs">
            取消
          </AlertDialogCancel>
          <AlertDialogAction
            disabled={busy}
            onClick={e => {
              e.preventDefault();
              onConfirm();
            }}
            className="h-8 bg-destructive text-xs text-destructive-foreground hover:bg-destructive/90"
          >
            {busy ? "删除中…" : "确认删除"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
