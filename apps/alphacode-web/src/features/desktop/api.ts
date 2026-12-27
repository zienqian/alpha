import { SessionApiError } from "@/features/sessions/api";

export interface DesktopStateView {
  readonly busy: boolean;
  readonly activityHint: string | null;
}

export type DesktopTurnEvent =
  | { readonly type: "activity"; readonly text: string | null }
  | { readonly type: "text-delta"; readonly text: string }
  | { readonly type: "done"; readonly text: string }
  | { readonly type: "error"; readonly code: string; readonly message?: string };

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    credentials: "omit",
    redirect: "error",
    cache: "no-store",
    ...init,
    headers: {
      ...(init?.body ? { "Content-Type": "application/json" } : {}),
      ...init?.headers,
    },
  });
  const text = await response.text();
  const payload = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  if (!response.ok) {
    throw new SessionApiError(
      response.status,
      typeof payload.code === "string" ? payload.code : `HTTP_${response.status}`,
    );
  }
  return payload as T;
}

export function fetchDesktopState(): Promise<DesktopStateView> {
  return requestJson<DesktopStateView>("/api/desktop/state");
}

export async function streamDesktopTurn(
  input: string,
  options: {
    readonly voiceMode?: boolean;
    readonly deepThinking?: boolean;
    readonly signal?: AbortSignal;
  },
  onEvent: (event: DesktopTurnEvent) => void,
): Promise<void> {
  const response = await fetch("/api/desktop/turn", {
    method: "POST",
    credentials: "omit",
    redirect: "error",
    cache: "no-store",
    signal: options.signal,
    headers: {
      "Content-Type": "application/json",
      Accept: "application/x-ndjson, application/json",
    },
    body: JSON.stringify({
      input,
      ...(options.voiceMode ? { voiceMode: true } : {}),
      ...(options.deepThinking ? { deepThinking: true } : {}),
    }),
  });

  if (!response.ok) {
    const payload = await response.json().catch(() => ({})) as { code?: string };
    throw new SessionApiError(response.status, payload.code ?? `HTTP_${response.status}`);
  }
  if (!response.body) return;

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newlineIdx = buffer.indexOf("\n");
      while (newlineIdx !== -1) {
        const line = buffer.slice(0, newlineIdx).trim();
        buffer = buffer.slice(newlineIdx + 1);
        if (line) {
          onEvent(JSON.parse(line) as DesktopTurnEvent);
        }
        newlineIdx = buffer.indexOf("\n");
      }
    }
    const tail = (buffer + decoder.decode()).trim();
    if (tail) {
      onEvent(JSON.parse(tail) as DesktopTurnEvent);
    }
  } finally {
    reader.releaseLock();
  }
}

export function steerDesktopTurn(input: string): Promise<{ steered: boolean }> {
  return requestJson<{ steered: boolean }>("/api/desktop/steer", {
    method: "POST",
    body: JSON.stringify({ input }),
  });
}

export function cancelDesktopTurn(): Promise<{ ok: true }> {
  return requestJson<{ ok: true }>("/api/desktop/cancel", {
    method: "POST",
  });
}

export function resetDesktopSession(): Promise<{ ok: true }> {
  return requestJson<{ ok: true }>("/api/desktop/reset", {
    method: "POST",
  });
}
