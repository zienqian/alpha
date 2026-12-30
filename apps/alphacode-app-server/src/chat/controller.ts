import { randomUUID } from "node:crypto";
import { errorCode } from "../errors";
import { orderAttachmentsByInlineRefs, publicAttachments } from "../input";
import type { Approvals } from "./approval";
import type { Chat, ChatMessage, ChatRunStatus, ChatRuntime, ChatState } from "./contracts";
import { applyApproval, applyChatEvent, hasOpenPlanSteps, settlePendingTools, statusLabels } from "./messages";
import type { RestoredChat } from "../server/handoff";

export function createChat(runtime: ChatRuntime, approvals: Approvals, restored?: RestoredChat): Chat {
  let state: ChatState = {
    contextUsage: runtime.contextUsage,
    sessionUsage: runtime.sessionUsage,
    ...(runtime.plan ? { plan: runtime.plan } : {}),
    ...(runtime.backgroundTasks?.length ? { backgroundTasks: runtime.backgroundTasks } : {}),
    sessionTitle: runtime.sessionTitle,
    messages: runtime.messages, busy: false, closing: false,
    canSend: !runtime.unsaved && !runtime.blocked, status: "Ready", phase: "idle",
    permissionMode: runtime.permissionMode,
    permissionModeSource: runtime.permissionModeSource ?? "global",
    interactionMode: runtime.interactionMode ?? "default",
    reasoningEffort: runtime.reasoningEffort ?? "off",
    ...(runtime.providerId ? { providerId: runtime.providerId } : {}),
    settingsSaving: false, approval: approvals.pending,
    ...(restored ? { messages: restored.messages, lastRunStatus: restored.lastRunStatus, notice: restored.notice, error: restored.error } : {}),
  };
  const listeners = new Set<(state: ChatState) => void>();
  const update = (patch: Partial<ChatState>) => {
    state = { ...state, ...patch };
    for (const listener of listeners) listener(state);
  };
  const unsubscribe = runtime.subscribe(event => {
    const next = applyChatEvent(state, event);
    update(state.phase === "stopping" && event.type !== "run.end" ? { ...next, phase: "stopping", status: "Stopping…", modelActivity: undefined } : next);
  });
  const unsubscribeApproval = approvals.subscribe(approval => update(applyApproval(state, approval)));
  let closePromise: Promise<void> | undefined;
  return {
    get state() { return state; },
    get canSteer() { return state.busy && !state.closing && Boolean(runtime.canSteer); },
    steer(input, attachments) { return runtime.steer?.(input, attachments) ?? Promise.resolve(false); },
    get modelId() { return runtime.modelId; },
    workspaceRoot: runtime.workspaceRoot,
    sessionId: runtime.sessionId,
    worktree: runtime.worktree,
    skills: runtime.skills,
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    async send(input, requestId, attachments, sendOptions) {
      const text = input.trimStart().startsWith("/") ? input : input.trim();
      const visibleAttachments = publicAttachments(attachments ? orderAttachmentsByInlineRefs(attachments, text) : undefined);
      if ((!text.trim() && !visibleAttachments?.length) || state.busy || !state.canSend || state.closing) return;
      const started = performance.now();
      let outcome: ChatRunStatus = "failed";
      let completion: ChatMessage["completion"];
      let local = false;
      const isSlashCommand = !visibleAttachments?.length && text.trimStart().startsWith("/");
      const clearFinishedPlan = !isSlashCommand && Boolean(state.plan && !hasOpenPlanSteps(state.plan));
      update({
        busy: true, canSend: false, status: "Connecting…", phase: "thinking", error: undefined, notice: undefined, activeRunStartedAt: started, modelActivity: undefined,
        ...(clearFinishedPlan ? { plan: undefined } : {}),
        // Tool results belong to the conversation, including earlier turns.
        // Clearing them here also removes them from every CLI/Web snapshot.
        messages: [...state.messages.map(message => message.completion ? { ...message, completion: undefined } : message),
          { id: randomUUID(), role: "user", text, ...(visibleAttachments?.length ? { attachments: visibleAttachments } : {}), ...(sendOptions?.trigger ? { trigger: sendOptions.trigger } : {}) }],
      });
      try {
        const result = await runtime.send(text, requestId, attachments);
        outcome = result.status;
        completion = result.completion;
        if (result.localText !== undefined) {
          local = true;
          update({ messages: [...state.messages, { id: randomUUID(), role: "assistant", text: result.localText, localResult: result.localResult }] });
        }
        update({
          permissionMode: runtime.permissionMode,
          ...(runtime.permissionModeSource ? { permissionModeSource: runtime.permissionModeSource } : {}),
          status: statusLabels[result.status], lastRunStatus: result.status, error: result.error,
          notice: result.notice ?? (result.error ? { code: result.error, ...(result.errorDetail ? { params: { detail: result.errorDetail } } : {}) } : undefined),
        });
      } catch (error) {
        update({ status: "Request failed", lastRunStatus: "failed", error: errorCode(error), notice: { code: errorCode(error) } });
      } finally {
        const { unsaved, blocked } = runtime;
        const messages = settlePendingTools(state.messages).map(message => message.streaming ? { ...message, streaming: false } : message);
        const last = messages.at(-1);
        if (last && !local) {
          const settledCompletion = completion ?? {
            durationMs: Math.max(0, Math.round(performance.now() - started)), completedAt: Date.now(), status: outcome,
          };
          messages[messages.length - 1] = { ...last, turnDurationMs: settledCompletion.durationMs, turnCompletedAt: settledCompletion.completedAt, completion: settledCompletion };
        }
        update({
          messages,
          busy: false, phase: "idle", activeRunStartedAt: undefined, modelActivity: undefined, canSend: !unsaved && !blocked && !state.closing,
          ...(unsaved ? { error: "Session not saved. Saving will be retried on exit.", notice: { code: "SESSION_UNSAVED" } } : {}),
          ...(blocked ? { error: "Execution state could not be confirmed. Exit and start a new session.", notice: { code: "EXECUTION_UNCONFIRMED" } } : {}),
        });
      }
    },
    getBackgroundTaskOutput(taskId, options) {
      return runtime.getBackgroundTaskOutput?.(taskId, options) ?? Promise.resolve(undefined);
    },
    stopBackgroundTask(taskId) {
      return runtime.stopBackgroundTask?.(taskId) ?? Promise.resolve(false);
    },
    isBackgroundEventPending(taskId, seq) {
      return runtime.isBackgroundEventPending?.(taskId, seq) ?? true;
    },
    markBackgroundTaskNotified(taskId, seq) {
      return runtime.markBackgroundTaskNotified?.(taskId, seq) ?? false;
    },
    cancel() {
      if (!state.busy) return;
      update({ status: "Stopping…", phase: "stopping", modelActivity: undefined });
      approvals.answer(false);
      runtime.cancel();
    },
    answerApproval(allow, options) {
      const current = approvals.pending;
      if (allow && current && options?.scope && options.scope !== "once") {
        const rule = options.rule?.trim() || current.suggestedRule;
        if (rule && runtime.rememberApprovalRule) {
          void Promise.resolve(runtime.rememberApprovalRule(rule, options.scope))
            .catch(() => undefined)
            .finally(() => { approvals.answer(allow); });
          return;
        }
      }
      approvals.answer(allow);
    },
    async setTitle(title) {
      if (state.closing || !runtime.setTitle) throw Object.assign(new Error("SESSION_BUSY"), { code: "SESSION_BUSY" });
      await runtime.setTitle(title);
    },
    async setPermissionMode(mode, options) {
      if (state.busy || state.closing || state.settingsSaving || !state.canSend || state.approval || !["ask", "auto", "full"].includes(mode)) return false;
      update({ settingsSaving: true, canSend: false, error: undefined, notice: undefined });
      try {
        await runtime.setPermissionMode(mode, options);
        update({
          permissionMode: runtime.permissionMode,
          permissionModeSource: runtime.permissionModeSource ?? options?.source ?? "local",
        });
        return true;
      } catch (error) {
        update({ error: `Could not save permissions: ${errorCode(error)}. Previous permissions remain active.`, notice: { code: "PERMISSION_SAVE_FAILED", params: { cause: errorCode(error) } } });
        return false;
      } finally {
        update({ settingsSaving: false, canSend: !state.closing && !runtime.unsaved && !runtime.blocked });
      }
    },
    setUserPermissionRules(permissions) {
      runtime.setUserPermissionRules?.(permissions);
    },
    async setInteractionMode(mode) {
      if (!runtime.setInteractionMode || state.busy || state.closing || state.settingsSaving || !state.canSend || state.approval || !["default", "plan"].includes(mode)) return false;
      update({ settingsSaving: true, canSend: false, error: undefined, notice: undefined });
      try {
        await runtime.setInteractionMode(mode);
        update({ interactionMode: runtime.interactionMode ?? mode });
        return true;
      } catch (error) {
        update({ error: `Could not switch mode: ${errorCode(error)}.`, notice: { code: errorCode(error) } });
        return false;
      } finally {
        update({ settingsSaving: false, canSend: !state.closing && !runtime.unsaved && !runtime.blocked });
      }
    },
    async setReasoningEffort(effort) {
      if (!runtime.setReasoningEffort || state.busy || state.closing || state.settingsSaving || !state.canSend || state.approval
        || !["off", "minimal", "low", "medium", "high", "xhigh"].includes(effort)) return false;
      update({ settingsSaving: true, canSend: false, error: undefined, notice: undefined });
      try {
        await runtime.setReasoningEffort(effort);
        update({ reasoningEffort: runtime.reasoningEffort ?? effort });
        return true;
      } catch (error) {
        update({ error: `Could not update reasoning effort: ${errorCode(error)}.`, notice: { code: errorCode(error) } });
        return false;
      } finally {
        update({ settingsSaving: false, canSend: !state.closing && !runtime.unsaved && !runtime.blocked });
      }
    },
    async setModelId(modelId, providerId) {
      const cleaned = modelId.trim();
      if (!cleaned || !runtime.setModelId || state.busy || state.closing || state.settingsSaving || !state.canSend || state.approval) return false;
      update({ settingsSaving: true, canSend: false, error: undefined, notice: undefined });
      try {
        await runtime.setModelId(cleaned, providerId);
        update({ contextUsage: runtime.contextUsage, sessionUsage: runtime.sessionUsage, providerId: runtime.providerId });
        return true;
      } catch (error) {
        update({ error: `Could not switch model: ${errorCode(error)}.`, notice: { code: errorCode(error) } });
        return false;
      } finally {
        update({ settingsSaving: false, canSend: !state.closing && !runtime.unsaved && !runtime.blocked });
      }
    },
    close() {
      if (!closePromise) {
        update({ closing: true, canSend: false, status: "Saving and exiting…" });
        approvals.answer(false);
        runtime.cancel();
        closePromise = runtime.close().then(() => {
          unsubscribe();
          unsubscribeApproval();
          listeners.clear();
        }).catch(error => {
          closePromise = undefined;
          update({ closing: false, status: "Exit failed. Press Ctrl+C to retry.", error: errorCode(error), notice: { code: "EXIT_FAILED" } });
          throw error;
        });
      }
      return closePromise;
    },
  };
}
