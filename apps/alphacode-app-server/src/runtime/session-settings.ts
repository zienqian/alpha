import type { SessionData } from "@alpha/session";
import type { InteractionMode, PermissionMode, ReasoningEffort } from "../chat/contracts";

export interface SessionSettings {
  readonly version: 1;
  readonly modelId: string;
  readonly providerId?: string;
  readonly permissionMode: PermissionMode;
  readonly interactionMode?: InteractionMode;
  readonly reasoningEffort?: ReasoningEffort;
}

export function settingsError(code: string): Error {
  return Object.assign(new Error(code), { code });
}

export function isPermissionMode(value: unknown): value is PermissionMode {
  return value === "ask" || value === "auto" || value === "full";
}

export function isInteractionMode(value: unknown): value is InteractionMode {
  return value === "default" || value === "plan";
}

export function isReasoningEffort(value: unknown): value is ReasoningEffort {
  return value === "off" || value === "minimal" || value === "low" || value === "medium" || value === "high" || value === "xhigh";
}

export function readSessionSettings(data: SessionData): SessionSettings {
  const saved = data.metadata.alphacode;
  if (saved === undefined) {
    // Older AlphaCode archives encoded the model in their compatibility key.
    const modelId = data.agentKey.startsWith("alphacode-v1:") ? data.agentKey.slice("alphacode-v1:".length) : "";
    if (!modelId.trim()) throw settingsError("SESSION_SETTINGS_INVALID");
    return { version: 1, modelId, permissionMode: "ask" };
  }
  if (!saved || typeof saved !== "object" || Array.isArray(saved)) throw settingsError("SESSION_SETTINGS_INVALID");
  const value = saved as Record<string, unknown>;
  if (value.version !== 1 || typeof value.modelId !== "string" || !value.modelId.trim()
    || !isPermissionMode(value.permissionMode)) throw settingsError("SESSION_SETTINGS_INVALID");
  if (value.providerId !== undefined && (typeof value.providerId !== "string" || !value.providerId.trim())) throw settingsError("SESSION_SETTINGS_INVALID");
  if (value.interactionMode !== undefined && !isInteractionMode(value.interactionMode)) throw settingsError("SESSION_SETTINGS_INVALID");
  if (value.reasoningEffort !== undefined && !isReasoningEffort(value.reasoningEffort)) throw settingsError("SESSION_SETTINGS_INVALID");
  return {
    version: 1,
    modelId: value.modelId,
    ...(typeof value.providerId === "string" && value.providerId.trim() ? { providerId: value.providerId.trim() } : {}),
    permissionMode: value.permissionMode,
    ...(value.interactionMode ? { interactionMode: value.interactionMode } : {}),
    ...(value.reasoningEffort ? { reasoningEffort: value.reasoningEffort } : {}),
  };
}

export function sameSettings(left: SessionSettings, right: SessionSettings): boolean {
  return left.modelId === right.modelId
    && (left.providerId ?? "") === (right.providerId ?? "")
    && left.permissionMode === right.permissionMode
    && (left.interactionMode ?? "default") === (right.interactionMode ?? "default")
    && (left.reasoningEffort ?? "off") === (right.reasoningEffort ?? "off");
}

export function hasLocalPermissionOverride(data: SessionData): boolean {
  return data.metadata.alphacodePermissionOverride === true;
}
