import type { AssistantMessage, RunResult } from "@alpha/adk/core";
import type { ChatNotice } from "../chat/contracts";

export interface DiagnosticContext {
  readonly maxOutputTokens?: number;
  readonly modelId?: string;
}

export interface AssistantNoteDescriptor {
  readonly note: string;
  readonly noteCode: string;
  readonly noteParams?: Record<string, string | number>;
}

function parseLengthToolName(reason: string): string | undefined {
  if (!reason.startsWith("length:tool:")) return undefined;
  const name = reason.slice("length:tool:".length).trim();
  return name || undefined;
}

function isLengthReason(reason: string): boolean {
  return reason === "length" || reason === "max_tokens" || reason === "max_output_tokens";
}

function isToolTruncatedReason(reason: string): boolean {
  return reason === "length:tool" || reason.startsWith("length:tool:");
}

export function describeAssistantNote(
  message: Pick<AssistantMessage, "outcome" | "incompleteReason" | "finishReason" | "refusal" | "usage">,
  context?: DiagnosticContext,
): AssistantNoteDescriptor | undefined {
  if (message.incompleteReason === "steered") {
    return { noteCode: "RESPONSE_STEERED", note: "Redirected by new instructions" };
  }

  if (message.outcome === "incomplete" || message.incompleteReason) {
    const reason = (message.incompleteReason ?? message.finishReason ?? "").trim();
    const limit = message.usage?.outputTokens ?? context?.maxOutputTokens;
    const model = context?.modelId;

    if (isToolTruncatedReason(reason)) {
      const tool = parseLengthToolName(reason);
      const params: Record<string, string | number> = {
        ...(tool ? { tool } : {}),
        ...(limit ? { limit } : {}),
        ...(model ? { model } : {}),
      };
      const limitText = limit ? ` (${limit.toLocaleString("en-US")} tokens)` : "";
      const note = tool
        ? `Output token limit${limitText} reached while generating tool call "${tool}".`
        : `Output token limit${limitText} reached while generating a tool call.`;
      return {
        noteCode: "RESPONSE_TRUNCATED_TOOL",
        ...(Object.keys(params).length ? { noteParams: params } : {}),
        note,
      };
    }

    if (isLengthReason(reason)) {
      const params: Record<string, string | number> = {
        ...(limit ? { limit } : {}),
        ...(model ? { model } : {}),
      };
      const limitText = limit ? ` (${limit.toLocaleString("en-US")} tokens)` : "";
      return {
        noteCode: "RESPONSE_TRUNCATED_LENGTH",
        ...(Object.keys(params).length ? { noteParams: params } : {}),
        note: `Response truncated at output token limit${limitText}.`,
      };
    }

    if (reason === "model_context_window_exceeded") {
      return {
        noteCode: "RESPONSE_TRUNCATED_CONTEXT",
        note: "Response exceeded the model context window.",
      };
    }

    return {
      noteCode: "RESPONSE_INCOMPLETE",
      ...(reason ? { noteParams: { reason } } : {}),
      note: reason ? `Response incomplete (${reason})` : "Response incomplete",
    };
  }

  if (message.outcome === "refused") {
    const detail = message.refusal?.trim().slice(0, 200);
    return {
      noteCode: "refused",
      ...(detail ? { noteParams: { detail } } : {}),
      note: detail ? `Request refused by the model: ${detail}` : "Request refused by the model",
    };
  }

  if (message.outcome === "unknown") {
    const reason = message.finishReason?.trim();
    return {
      noteCode: "unknown",
      ...(reason ? { noteParams: { reason } } : {}),
      note: reason ? `Outcome unknown (${reason})` : "Outcome unknown",
    };
  }

  return undefined;
}

export function describeRunNotice(
  result: RunResult,
  context?: DiagnosticContext & { readonly lastAssistant?: AssistantMessage },
): ChatNotice | undefined {
  if (result.status === "completed" || result.status === "cancelled") return undefined;

  if (result.status === "failed") {
    const detail = result.error.details?.length ? result.error.details.join("; ").slice(0, 200) : undefined;
    return {
      code: result.error.code,
      ...(detail ? { params: { detail } } : {}),
    };
  }

  if (result.status === "incomplete") {
    const reason = (result.reason ?? context?.lastAssistant?.incompleteReason ?? context?.lastAssistant?.finishReason ?? "").trim();
    const limit = context?.lastAssistant?.usage?.outputTokens ?? context?.maxOutputTokens;
    const model = context?.modelId;
    const baseParams: Record<string, string | number> = {
      ...(limit ? { limit } : {}),
      ...(model ? { model } : {}),
    };

    if (isToolTruncatedReason(reason)) {
      const tool = parseLengthToolName(reason);
      const params: Record<string, string | number> = {
        ...baseParams,
        ...(tool ? { tool } : {}),
      };
      return {
        code: "RESPONSE_TRUNCATED_TOOL",
        ...(Object.keys(params).length ? { params } : {}),
      };
    }

    if (isLengthReason(reason)) {
      return {
        code: "RESPONSE_TRUNCATED_LENGTH",
        ...(Object.keys(baseParams).length ? { params: baseParams } : {}),
      };
    }

    if (reason === "model_context_window_exceeded") {
      return { code: "CONTEXT_LENGTH_EXCEEDED" };
    }

    return {
      code: "RESPONSE_INCOMPLETE",
      ...(reason ? { params: { reason } } : {}),
    };
  }

  if (result.status === "limited") {
    const reason = result.reason?.trim();
    if (reason === "max_model_calls") return { code: "RUN_LIMIT_MODEL_CALLS" };
    if (reason === "max_tool_calls") return { code: "RUN_LIMIT_TOOL_CALLS" };
    if (reason === "history_capacity") return { code: "RUN_LIMIT_HISTORY" };
    return { code: "RUN_LIMITED", ...(reason ? { params: { reason } } : {}) };
  }

  if (result.status === "refused") {
    const detail = (result.reason ?? context?.lastAssistant?.refusal)?.trim().slice(0, 200);
    return {
      code: "RESPONSE_REFUSED",
      ...(detail ? { params: { detail } } : {}),
    };
  }

  if (result.status === "unknown") {
    const reason = (result.reason ?? context?.lastAssistant?.finishReason)?.trim();
    return {
      code: "RESPONSE_UNKNOWN",
      ...(reason ? { params: { reason } } : {}),
    };
  }

  return undefined;
}
