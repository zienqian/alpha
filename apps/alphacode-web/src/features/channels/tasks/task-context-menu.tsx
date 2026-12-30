import type { ReactNode } from "react";
import { ContextMenu as ContextMenuPrimitive } from "radix-ui";
import {
  ArrowUpRight,
  Check,
  ChevronRight,
  CircleUser,
  Copy,
  Flag,
  CircleDot,
  Trash2,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { useTranslation } from "@/i18n/react";
import type {
  ChannelAgentRecord,
  ChannelTaskPriority,
  ChannelTaskRecord,
  ChannelTaskStatus,
} from "../api";
import { TASK_PRIORITIES, TASK_STATUSES } from "./task-config";
import { AgentAvatar, PriorityIcon, StatusIcon } from "./task-icons";

const MENU_CONTENT_CLASS = cn(
  "z-50 min-w-44 overflow-hidden rounded-(--radius-overlay) border border-border/70 bg-popover p-1 text-popover-foreground shadow-(--shadow-overlay) animate-in fade-in-0 zoom-in-95 duration-120",
);
const MENU_ITEM_CLASS = cn(
  "relative flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-xs outline-none select-none focus:bg-accent focus:text-accent-foreground data-[disabled]:pointer-events-none data-[disabled]:opacity-45",
);

export function TaskContextMenu({
  task,
  agents,
  onStatusChange,
  onPriorityChange,
  onAssigneeChange,
  onOpenChannel,
  onCopyKey,
  onRequestDelete,
  children,
}: {
  readonly task: ChannelTaskRecord;
  readonly agents: readonly ChannelAgentRecord[];
  readonly onStatusChange: (status: ChannelTaskStatus) => void;
  readonly onPriorityChange: (priority: ChannelTaskPriority) => void;
  readonly onAssigneeChange: (agentId: string | null) => void;
  readonly onOpenChannel: () => void;
  readonly onCopyKey: () => void;
  readonly onRequestDelete: () => void;
  readonly children: ReactNode;
}) {
  const { t } = useTranslation();
  return (
    <ContextMenuPrimitive.Root>
      <ContextMenuPrimitive.Trigger asChild>{children}</ContextMenuPrimitive.Trigger>
      <ContextMenuPrimitive.Portal>
        <ContextMenuPrimitive.Content className={MENU_CONTENT_CLASS}>
          {/* Status Submenu */}
          <ContextMenuPrimitive.Sub>
            <ContextMenuPrimitive.SubTrigger className={MENU_ITEM_CLASS}>
              <CircleDot className="size-3.5 text-muted-foreground" aria-hidden="true" />
              <span className="flex-1">{t("channels:tasks.contextMenu.status")}</span>
              <ChevronRight className="size-3.5 text-muted-foreground" aria-hidden="true" />
            </ContextMenuPrimitive.SubTrigger>
            <ContextMenuPrimitive.Portal>
              <ContextMenuPrimitive.SubContent className={MENU_CONTENT_CLASS}>
                {TASK_STATUSES.map(item => (
                  <ContextMenuPrimitive.Item
                    key={item.status}
                    onSelect={() => onStatusChange(item.status)}
                    className={MENU_ITEM_CLASS}
                  >
                    <StatusIcon status={item.status} className="size-3.5" />
                    <span className="flex-1">{t(item.labelKey)}</span>
                    {task.status === item.status && (
                      <Check className="size-3.5 text-muted-foreground" aria-hidden="true" />
                    )}
                  </ContextMenuPrimitive.Item>
                ))}
              </ContextMenuPrimitive.SubContent>
            </ContextMenuPrimitive.Portal>
          </ContextMenuPrimitive.Sub>

          {/* Priority Submenu */}
          <ContextMenuPrimitive.Sub>
            <ContextMenuPrimitive.SubTrigger className={MENU_ITEM_CLASS}>
              <Flag className="size-3.5 text-muted-foreground" aria-hidden="true" />
              <span className="flex-1">{t("channels:tasks.priorityLabel")}</span>
              <ChevronRight className="size-3.5 text-muted-foreground" aria-hidden="true" />
            </ContextMenuPrimitive.SubTrigger>
            <ContextMenuPrimitive.Portal>
              <ContextMenuPrimitive.SubContent className={MENU_CONTENT_CLASS}>
                {TASK_PRIORITIES.map(item => (
                  <ContextMenuPrimitive.Item
                    key={item.priority}
                    onSelect={() => onPriorityChange(item.priority)}
                    className={MENU_ITEM_CLASS}
                  >
                    <PriorityIcon priority={item.priority} className="size-3.5" />
                    <span className="flex-1">{t(item.labelKey)}</span>
                    {task.priority === item.priority && (
                      <Check className="size-3.5 text-muted-foreground" aria-hidden="true" />
                    )}
                  </ContextMenuPrimitive.Item>
                ))}
              </ContextMenuPrimitive.SubContent>
            </ContextMenuPrimitive.Portal>
          </ContextMenuPrimitive.Sub>

          {/* Assignee Submenu */}
          <ContextMenuPrimitive.Sub>
            <ContextMenuPrimitive.SubTrigger className={MENU_ITEM_CLASS}>
              <CircleUser className="size-3.5 text-muted-foreground" aria-hidden="true" />
              <span className="flex-1">{t("channels:tasks.assignee")}</span>
              <ChevronRight className="size-3.5 text-muted-foreground" aria-hidden="true" />
            </ContextMenuPrimitive.SubTrigger>
            <ContextMenuPrimitive.Portal>
              <ContextMenuPrimitive.SubContent className={cn(MENU_CONTENT_CLASS, "max-h-64 overflow-y-auto")}>
                <ContextMenuPrimitive.Item
                  onSelect={() => onAssigneeChange(null)}
                  className={MENU_ITEM_CLASS}
                >
                  <CircleUser className="size-3.5 text-muted-foreground" aria-hidden="true" />
                  <span className="flex-1 text-muted-foreground">{t("channels:tasks.unassigned")}</span>
                  {!task.assigneeAgentId && (
                    <Check className="size-3.5 text-muted-foreground" aria-hidden="true" />
                  )}
                </ContextMenuPrimitive.Item>
                {agents.map(ag => (
                  <ContextMenuPrimitive.Item
                    key={ag.id}
                    onSelect={() => onAssigneeChange(ag.id)}
                    className={MENU_ITEM_CLASS}
                  >
                    <AgentAvatar agent={ag} size="xs" />
                    <span className="flex-1 truncate font-mono">@{ag.handle}</span>
                    {task.assigneeAgentId === ag.id && (
                      <Check className="size-3.5 text-muted-foreground" aria-hidden="true" />
                    )}
                  </ContextMenuPrimitive.Item>
                ))}
              </ContextMenuPrimitive.SubContent>
            </ContextMenuPrimitive.Portal>
          </ContextMenuPrimitive.Sub>

          <ContextMenuPrimitive.Separator className="-mx-1 my-1 h-px bg-separator" />

          <ContextMenuPrimitive.Item onSelect={onCopyKey} className={MENU_ITEM_CLASS}>
            <Copy className="size-3.5 text-muted-foreground" aria-hidden="true" />
            <span className="flex-1">{t("channels:tasks.contextMenu.copyKey", { key: task.key })}</span>
          </ContextMenuPrimitive.Item>

          <ContextMenuPrimitive.Item onSelect={onOpenChannel} className={MENU_ITEM_CLASS}>
            <ArrowUpRight className="size-3.5 text-muted-foreground" aria-hidden="true" />
            <span className="flex-1">{t("channels:tasks.contextMenu.openChannel")}</span>
          </ContextMenuPrimitive.Item>

          <ContextMenuPrimitive.Separator className="-mx-1 my-1 h-px bg-separator" />

          <ContextMenuPrimitive.Item
            onSelect={onRequestDelete}
            className={cn(
              MENU_ITEM_CLASS,
              "text-status-danger focus:bg-status-danger-bg focus:text-status-danger",
            )}
          >
            <Trash2 className="size-3.5" aria-hidden="true" />
            <span className="flex-1">{t("channels:tasks.contextMenu.deleteTask")}</span>
          </ContextMenuPrimitive.Item>
        </ContextMenuPrimitive.Content>
      </ContextMenuPrimitive.Portal>
    </ContextMenuPrimitive.Root>
  );
}
