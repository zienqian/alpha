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
  // Only the synchronous notification fan-out owns this cache. Never retain history
  // between changes: reconnects and delayed pulls must project current state.
  type Frame = { eventId: string; bytes: Uint8Array };
  let broadcastFrames: Map<string | undefined, Map<string, Frame>> | undefined;

  /** sharedKey explicitly identifies identical, synchronous projections within a scope. */
  function stream(value: () => unknown, signal: AbortSignal, alive = () => true, scope?: string, sharedKey?: string) {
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
        try {
          const eventId = options.eventId();
          let frames = broadcastFrames?.get(scope);
          let frame = sharedKey === undefined ? undefined : frames?.get(sharedKey);
          if (!frame || frame.eventId !== eventId) {
            frame = { eventId, bytes: encoder.encode(`id: ${eventId}\ndata: ${JSON.stringify(value())}\n\n`) };
            if (sharedKey !== undefined && broadcastFrames) {
              if (!frames) { frames = new Map(); broadcastFrames.set(scope, frames); }
              frames.set(sharedKey, frame);
            }
          }
          controller.enqueue(frame.bytes);
        } catch (error) {
          // One failed projection must not strand its timer or block other subscribers.
          controller.error(error);
          finish();
        }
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
      const previous = broadcastFrames;
      broadcastFrames = new Map();
      try {
        if (scope === undefined) {
          for (const listeners of groups.values()) for (const notify of listeners) notify();
        } else {
          for (const notify of groups.get(undefined) ?? []) notify();
          for (const notify of groups.get(scope) ?? []) notify();
        }
      } finally { broadcastFrames = previous; }
    },
    close() { for (const finish of closers) finish(); },
  };
}
