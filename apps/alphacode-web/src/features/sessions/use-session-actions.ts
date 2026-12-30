import { useEffect, useSyncExternalStore } from "react";
import { useTranslation } from "@/i18n/react";
import type { ApprovalAnswerOptions, ChatAttachment, InteractionMode, PermissionModeTarget, ReasoningEffort, SessionView } from "@/features/sessions/api";
import { useSharedWorkspace } from "./workspace-state";
import { presentActionError } from "@/features/sessions/presentation/errors";

export function useSessionActions(view: SessionView | undefined, selectedId: string) {
  const { t } = useTranslation();
  const { commands } = useSharedWorkspace();
  const state = useSyncExternalStore(commands.subscribe, () => commands.getState(selectedId));
  const canRefresh = useSyncExternalStore(commands.subscribe, commands.canRefresh);

  useEffect(() => { commands.observe(view); }, [commands, view]);

  return {
    canRefresh,
    send: (id: string, input: string, attachmentIds?: readonly string[], optimisticAttachments?: readonly ChatAttachment[]) =>
      commands.send(id, input, attachmentIds, optimisticAttachments),
    error: presentActionError(t, state.error),
    pending: state.pending,
    controlling: state.controlling,
    permissionSaving: Boolean(state.permissionSaving),
    modelSaving: Boolean(state.modelSaving),
    setPermissionMode: (id: string, mode: PermissionModeTarget) => commands.setPermissionMode(id, mode),
    setModel: (id: string, modelId: string, providerId?: string) => commands.setModel(id, modelId, providerId),
    setReasoningEffort: (id: string, effort: ReasoningEffort) => commands.setReasoningEffort(id, effort),
    setInteractionMode: (id: string, mode: InteractionMode) => commands.setInteractionMode(id, mode),
    retry: () => { void commands.retry(selectedId); },
    cancel: () => { void commands.control(selectedId, view, "cancel"); },
    cancelQueued: (requestId: string) => { void commands.cancelQueued(selectedId, requestId); },
    editQueued: (requestId: string, input: string, expectedInput: string) => commands.updateQueue(selectedId, { action: "edit", requestId, input, expectedInput }),
    moveQueued: (requestId: string, beforeRequestId: string | null) => commands.updateQueue(selectedId, { action: "move", requestId, beforeRequestId }),
    steerQueued: (requestId: string) => commands.updateQueue(selectedId, { action: "steer", requestId }),
    approve: (allow: boolean, options?: ApprovalAnswerOptions) => { void commands.control(selectedId, view, "approval", allow, options); },
  };
}
