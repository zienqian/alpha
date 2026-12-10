/** Snapshot SSE with scoped invalidation and one queued frame per connection. */
export function createSnapshotStreams(options: {
  eventId: () => string;
  onDisconnect: () => void;
  heartbeatMs?: number;
}) {
  const groups = new Map<string | undefined, Set<() => void>>();
  const closers = new Set<() => void>();
  const encoder = new TextEncoder();
  const heartbeatFrame = encoder.encode(": heartbeat\n\n");

  function stream(value: () => unknown, signal: AbortSignal, alive = () => true, scope?: string) {
    let controller: ReadableStreamDefaultController<Uint8Array>;
    let dirty = true;
    let heartbeatPending = false;
    let ended = false;
    const listeners = groups.get(scope) ?? new Set<() => void>();
    groups.set(scope, listeners);
    const finish = () => {
      if (ended) return;
      ended = true;
      clearInterval(heartbeat);
      listeners.delete(notify);
      if (!listeners.size) groups.delete(scope);
      closers.delete(finish);
      signal.removeEventListener("abort", finish);
      options.onDisconnect();
      try { controller.close(); } catch { /* The consumer may already have cancelled. */ }
    };
    const flush = () => {
      if (ended || controller.desiredSize === null || controller.desiredSize <= 0) return;
      if (!alive()) { finish(); return; }
      if (dirty) {
        dirty = false;
        heartbeatPending = false;
        controller.enqueue(encoder.encode(`id: ${options.eventId()}\ndata: ${JSON.stringify(value())}\n\n`));
      } else if (heartbeatPending) {
        heartbeatPending = false;
        controller.enqueue(heartbeatFrame);
      }
    };
    const notify = () => {
      if (!alive()) { finish(); return; }
      dirty = true;
      flush();
    };
    const heartbeat = setInterval(() => { heartbeatPending = true; flush(); }, options.heartbeatMs ?? 15000);
    listeners.add(notify);
    closers.add(finish);
    const body = new ReadableStream<Uint8Array>({
      start(target) {
        controller = target;
        if (signal.aborted) finish();
        else { signal.addEventListener("abort", finish, { once: true }); flush(); }
      },
      pull() { flush(); },
      cancel() { finish(); },
    }, { highWaterMark: 1 });
    return new Response(body, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-store", "X-Accel-Buffering": "no" } });
  }

  return {
    stream,
    get size() { return closers.size; },
    /** Unscoped observers receive every change; an unscoped change broadcasts configuration changes. */
    changed(scope?: string) {
      if (scope === undefined) {
        for (const listeners of groups.values()) for (const notify of listeners) notify();
      } else {
        for (const notify of groups.get(undefined) ?? []) notify();
        for (const notify of groups.get(scope) ?? []) notify();
      }
    },
    close() { for (const finish of closers) finish(); },
  };
}
