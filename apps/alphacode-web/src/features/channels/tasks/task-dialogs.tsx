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
import { useTranslation } from "@/i18n/react";
import type { ChannelAgentRecord, ChannelTaskRecord, ChannelTaskStatus } from "../api";
import { TASK_STATUS_LABEL_KEY, isParkedStatus, isTerminalStatus } from "./task-config";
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
  const { t } = useTranslation();
  if (!intent) return null;

  const isAssignParked = intent.mode === "assign-parked";
  const isPromote = intent.mode === "promote";
  const promoteStatusLabel = isPromote ? t(TASK_STATUS_LABEL_KEY[intent.targetStatus]) : "";

  return (
    <Dialog open onOpenChange={open => { if (!open) onCancel(); }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-sm">
            <AgentAvatar agent={intent.agent} size="sm" />
            <span>
              {isAssignParked
                ? t("channels:tasks.dialogs.assignParkedTitle", { handle: intent.agent.handle })
                : isPromote
                  ? t("channels:tasks.dialogs.promoteTitle", {
                      status: promoteStatusLabel,
                      handle: intent.agent.handle,
                    })
                  : t("channels:tasks.dialogs.assignWakeTitle", { handle: intent.agent.handle })}
            </span>
          </DialogTitle>
          <DialogDescription className="pt-1 text-xs leading-relaxed">
            {isAssignParked ? (
              <span className="inline-flex flex-wrap items-center gap-1">
                <CirclePause className="size-3 shrink-0 text-foreground" aria-hidden="true" />
                <span>{t("channels:tasks.dialogs.assignParkedDesc", { key: intent.task.key })}</span>
              </span>
            ) : isPromote ? (
              <span className="inline-flex flex-wrap items-center gap-1">
                <StatusIcon status={intent.targetStatus} className="size-3 shrink-0" />
                <span>
                  {t("channels:tasks.dialogs.promoteDesc", {
                    key: intent.task.key,
                    status: promoteStatusLabel,
                    handle: intent.agent.handle,
                  })}
                </span>
              </span>
            ) : (
              t("channels:tasks.dialogs.assignWakeDesc", {
                key: intent.task.key,
                handle: intent.agent.handle,
              })
            )}
          </DialogDescription>
        </DialogHeader>

        <DialogFooter className="gap-2 pt-2 sm:justify-end">
          <Button variant="ghost" size="sm" onClick={onCancel} className="h-8 text-xs">
            {t("channels:dialogs.cancel")}
          </Button>
          {isAssignParked ? (
            <>
              <Button
                variant="outline"
                size="sm"
                onClick={() => onConfirm({ start: false, moveToTodo: false })}
                className="h-8 text-xs"
              >
                {t("channels:tasks.dialogs.assignKeepBacklog")}
              </Button>
              <Button
                size="sm"
                onClick={() => onConfirm({ start: true, moveToTodo: true })}
                className="h-8 gap-1.5 text-xs"
              >
                <Play className="size-3" aria-hidden="true" />
                <span>{t("channels:tasks.dialogs.moveToTodoAndStart")}</span>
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
                {t("channels:tasks.dialogs.dontStartYet")}
              </Button>
              <Button
                size="sm"
                onClick={() => onConfirm({ start: true })}
                className="h-8 gap-1.5 text-xs"
              >
                <Play className="size-3" aria-hidden="true" />
                <span>
                  {isPromote
                    ? t("channels:tasks.dialogs.moveAndStart")
                    : t("channels:tasks.dialogs.confirmAndStart")}
                </span>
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
  const { t } = useTranslation();
  return (
    <AlertDialog open={Boolean(task)} onOpenChange={open => { if (!open && !busy) onCancel(); }}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle className="flex items-center gap-2 text-sm">
            <Trash2 className="size-4 text-status-danger" aria-hidden="true" />
            <span>{t("channels:tasks.dialogs.deleteTitle", { key: task?.key ?? "" })}</span>
          </AlertDialogTitle>
          <AlertDialogDescription className="text-xs leading-relaxed">
            {t("channels:tasks.dialogs.deleteDesc", { title: task?.title ?? "" })}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy} className="h-8 text-xs">
            {t("channels:dialogs.cancel")}
          </AlertDialogCancel>
          <AlertDialogAction
            disabled={busy}
            onClick={e => {
              e.preventDefault();
              onConfirm();
            }}
            className="h-8 bg-destructive text-xs text-destructive-foreground hover:bg-destructive/90"
          >
            {busy ? t("channels:tasks.dialogs.deleting") : t("channels:tasks.dialogs.confirmDelete")}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
