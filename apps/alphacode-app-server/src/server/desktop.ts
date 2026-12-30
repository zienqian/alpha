import type { PersonalDesktopSession } from "../personal/desktop-session";
import { fail, jsonBody, requiredString } from "./security";

const textEncoder = new TextEncoder();

export function createDesktopRoutes(options: {
  readonly desktop: PersonalDesktopSession;
}) {
  return async (request: Request, url: URL): Promise<Response> => {
    const path = url.pathname;

    if (path === "/api/desktop/state") {
      if (request.method !== "GET") return fail(405, "METHOD_NOT_ALLOWED");
      return Response.json({
        busy: options.desktop.isBusy(),
        activityHint: options.desktop.getActivityHint() ?? null,
      });
    }

    if (path === "/api/desktop/turn") {
      if (request.method !== "POST") return fail(405, "METHOD_NOT_ALLOWED");
      const body = await jsonBody(request);
      const input = requiredString(body, "input", 65536).trim();
      if (!input) return fail(400, "INVALID_INPUT");
      const voiceMode = Boolean(body.voiceMode);
      const deepThinking = Boolean(body.deepThinking);

      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          let closed = false;
          const send = (event: Record<string, unknown>) => {
            if (closed) return;
            try {
              controller.enqueue(textEncoder.encode(`${JSON.stringify(event)}\n`));
            } catch {
              closed = true;
            }
          };

          try {
            for await (const event of options.desktop.streamTurn(input, {
              signal: request.signal,
              voiceMode,
              deepThinking,
            })) {
              if (request.signal.aborted) break;
              if (event.type === "activity") {
                send({ type: "activity", text: event.label ?? null });
              } else if (event.type === "text-delta") {
                send({ type: "text-delta", text: event.text });
              } else if (event.type === "done") {
                send({ type: "done", text: event.text });
              }
            }
          } catch (error) {
            if (!request.signal.aborted) {
              const code = (error as { code?: string })?.code ?? "DESKTOP_TURN_FAILED";
              const message = error instanceof Error ? error.message : String(error);
              send({ type: "error", code, message });
            }
          } finally {
            if (!closed) {
              closed = true;
              try {
                controller.close();
              } catch {
                // Stream already closed by client abort.
              }
            }
          }
        },
      });

      return new Response(stream, {
        status: 200,
        headers: {
          "Content-Type": "application/x-ndjson; charset=utf-8",
          "Cache-Control": "no-store",
        },
      });
    }

    if (path === "/api/desktop/steer") {
      if (request.method !== "POST") return fail(405, "METHOD_NOT_ALLOWED");
      const body = await jsonBody(request);
      const input = requiredString(body, "input", 65536).trim();
      if (!input) return fail(400, "INVALID_INPUT");
      const steered = await options.desktop.steer(input);
      return Response.json({ steered });
    }

    if (path === "/api/desktop/cancel") {
      if (request.method !== "POST") return fail(405, "METHOD_NOT_ALLOWED");
      options.desktop.cancel();
      return Response.json({ ok: true });
    }

    if (path === "/api/desktop/reset") {
      if (request.method !== "POST") return fail(405, "METHOD_NOT_ALLOWED");
      await options.desktop.reset();
      return Response.json({ ok: true });
    }

    return fail(404, "NOT_FOUND");
  };
}
