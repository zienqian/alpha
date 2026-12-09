import type {
  HostToWebviewMessage,
  RpcMethod,
  WebviewToHostMessage,
} from "../../src/shared/protocol";

interface VsCodeApi {
  postMessage(message: unknown): void;
  getState<T = unknown>(): T | undefined;
  setState<T = unknown>(state: T): void;
}

declare function acquireVsCodeApi(): VsCodeApi;

let cachedApi: VsCodeApi | undefined;

function getVsCodeApi(): VsCodeApi {
  if (cachedApi) return cachedApi;
  if (typeof acquireVsCodeApi === "function") {
    cachedApi = acquireVsCodeApi();
    return cachedApi;
  }
  // Browser preview fallback outside VS Code webview host
  cachedApi = {
    postMessage: () => undefined,
    getState: () => undefined,
    setState: () => undefined,
  };
  return cachedApi;
}

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const pending = new Map<string, PendingCall>();
const listeners = new Set<(message: HostToWebviewMessage) => void>();
let listenerAttached = false;
let callCounter = 0;

function ensureMessageListener(): void {
  if (listenerAttached) return;
  listenerAttached = true;
  window.addEventListener("message", event => {
    const data = event.data as HostToWebviewMessage | undefined;
    if (!data || typeof data !== "object" || typeof data.type !== "string") return;

    if (data.type === "rpc:response") {
      const entry = pending.get(data.id);
      if (entry) {
        pending.delete(data.id);
        clearTimeout(entry.timer);
        if (data.ok) {
          entry.resolve(data.data);
        } else {
          const err = new Error(data.message || data.code);
          err.name = data.code;
          entry.reject(err);
        }
      }
      return;
    }

    for (const listener of listeners) {
      listener(data);
    }
  });
}

export function postToHost(message: WebviewToHostMessage): void {
  ensureMessageListener();
  getVsCodeApi().postMessage(message);
}

export function rpc<T>(method: RpcMethod, params?: Record<string, unknown>, timeoutMs = 30_000): Promise<T> {
  ensureMessageListener();
  callCounter += 1;
  const id = `rpc-${Date.now()}-${callCounter}`;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`RPC timeout: ${method}`));
    }, timeoutMs);

    pending.set(id, {
      resolve: value => resolve(value as T),
      reject,
      timer,
    });

    getVsCodeApi().postMessage({
      type: "rpc:request",
      id,
      method,
      ...(params ? { params } : {}),
    } satisfies WebviewToHostMessage);
  });
}

export function onHostMessage(listener: (message: HostToWebviewMessage) => void): () => void {
  ensureMessageListener();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getPersistedState<T>(): T | undefined {
  return getVsCodeApi().getState<T>();
}

export function setPersistedState<T>(state: T): void {
  getVsCodeApi().setState(state);
}
