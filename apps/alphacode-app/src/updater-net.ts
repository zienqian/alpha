import type { ClientRequest, ClientRequestConstructorOptions, IncomingMessage } from "electron";
import type { FetchLike } from "./updater";

export interface ElectronNetLike {
  request(options: ClientRequestConstructorOptions): ClientRequest;
}

const NO_BODY_STATUSES = new Set([204, 205, 304]);

function toHeaders(raw: Record<string, string | string[]> | undefined): Headers {
  const headers = new Headers();
  if (!raw) return headers;
  for (const [key, value] of Object.entries(raw)) {
    try {
      if (Array.isArray(value)) {
        for (const item of value) headers.append(key, item);
      } else if (typeof value === "string") {
        headers.set(key, value);
      }
    } catch { /* Ignore headers rejected by the Fetch Headers guard. */ }
  }
  return headers;
}

function normalizeRequestHeaders(input: RequestInit["headers"]): Record<string, string> {
  const result: Record<string, string> = {};
  if (!input) return result;
  if (input instanceof Headers) {
    input.forEach((value, key) => {
      result[key] = value;
    });
    return result;
  }
  if (Array.isArray(input)) {
    for (const [key, value] of input) {
      result[key] = value;
    }
    return result;
  }
  for (const [key, value] of Object.entries(input)) {
    if (typeof value === "string") {
      result[key] = value;
    }
  }
  return result;
}

/**
 * Adapts Electron's `net.request` to a Fetch-compatible function that properly
 * surfaces 3xx responses when `redirect: "manual"` is requested.
 *
 * Electron's `net.fetch(..., { redirect: "manual" })` rejects with
 * `Error: Redirect was cancelled` on any HTTP redirect because it does not
 * expose the `redirect` target to callers. Using `net.request` preserves
 * Chromium's system proxy/TLS integration while letting `updater.ts` validate
 * every redirect hop explicitly.
 */
export function createElectronUpdateFetch(netModule: ElectronNetLike): FetchLike {
  return (url: string, init?: RequestInit): Promise<Response> => new Promise<Response>((resolve, reject) => {
    const signal = init?.signal ?? undefined;
    if (signal?.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error("ABORTED"));
      return;
    }

    const redirectMode = init?.redirect === "manual"
      ? "manual"
      : init?.redirect === "error"
        ? "error"
        : "follow";

    const request = netModule.request({
      url,
      method: init?.method ?? "GET",
      redirect: redirectMode,
      credentials: "omit",
      ...(init?.cache ? { cache: init.cache } : {}),
      headers: normalizeRequestHeaders(init?.headers),
    });

    let settled = false;
    let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
    let streamClosed = false;

    const cleanupSignal = () => {
      if (signal) signal.removeEventListener("abort", onAbort);
    };

    const fail = (error: unknown) => {
      const err = error instanceof Error ? error : new Error(String(error));
      if (!settled) {
        settled = true;
        cleanupSignal();
        reject(err);
      } else if (streamController && !streamClosed) {
        streamClosed = true;
        cleanupSignal();
        try { streamController.error(err); } catch { /* Stream already closed. */ }
      }
    };

    const onAbort = () => {
      const reason = signal?.reason instanceof Error ? signal.reason : new Error("ABORTED");
      request.abort();
      fail(reason);
    };

    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    if (redirectMode === "manual") {
      request.on("redirect", (statusCode, _method, redirectUrl, responseHeaders) => {
        if (settled) return;
        settled = true;
        cleanupSignal();
        const headers = toHeaders(responseHeaders);
        if (redirectUrl) headers.set("location", redirectUrl);
        request.abort();
        resolve(new Response(null, { status: statusCode, headers }));
      });
    }

    request.on("response", (incoming: IncomingMessage) => {
      if (settled) return;
      settled = true;
      const status = incoming.statusCode;
      const statusText = incoming.statusMessage;
      const headers = toHeaders(incoming.headers);

      if (NO_BODY_STATUSES.has(status)) {
        cleanupSignal();
        resolve(new Response(null, { status, statusText, headers }));
        return;
      }

      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          streamController = controller;
          incoming.on("data", (chunk: Buffer) => {
            if (streamClosed) return;
            controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
          });
          incoming.on("end", () => {
            if (streamClosed) return;
            streamClosed = true;
            cleanupSignal();
            try { controller.close(); } catch { /* Stream already closed. */ }
          });
          incoming.on("error", (error: Error) => {
            fail(error);
          });
          incoming.on("aborted", () => {
            fail(new Error("ABORTED"));
          });
        },
        cancel() {
          streamClosed = true;
          cleanupSignal();
          request.abort();
        },
      });

      resolve(new Response(body, { status, statusText, headers }));
    });

    request.on("error", (error: Error) => {
      fail(error);
    });

    request.end();
  });
}
