import { expect, test } from "bun:test";
import { createSnapshotStreams } from "../src/server/snapshot-streams";
import { createClient } from "../src/server/transport";
import { waitFor } from "./helpers";

const decode = (chunk: { value?: Uint8Array }) => new TextDecoder().decode(chunk.value);
function reader(response: Response) {
  if (!response.body) throw new Error("Missing SSE body");
  return response.body.getReader();
}

test("scoped changes reach only their subscribers and global observers; configuration broadcasts to all", async () => {
  const hub = createSnapshotStreams({ eventId: () => "server:1", onDisconnect() { /* No server lifecycle in unit tests. */ } });
  const counts = { a: 0, b: 0, global: 0 };
  const open = (scope?: "a" | "b") => reader(hub.stream(() => {
    counts[scope ?? "global"]++;
    return scope ?? "global";
  }, new AbortController().signal, undefined, scope));
  const a = open("a"), b = open("b"), global = open();
  try {
    await Promise.all([a.read(), b.read(), global.read()]);
    hub.changed("a");
    expect(decode(await a.read())).toContain('data: "a"');
    await global.read();
    expect(counts).toEqual({ a: 2, b: 1, global: 2 });
    hub.changed();
    await Promise.all([a.read(), b.read(), global.read()]);
    expect(counts).toEqual({ a: 3, b: 2, global: 3 });
  } finally { hub.close(); }
});

test("a blocked consumer coalesces thousands of changes and heartbeats without reading or serializing snapshots", async () => {
  let revision = 0, projections = 0;
  const hub = createSnapshotStreams({ eventId: () => `server:${revision}`, onDisconnect() { /* No server lifecycle in unit tests. */ }, heartbeatMs: 5 });
  const slow = reader(hub.stream(() => { projections++; return { revision }; }, new AbortController().signal, undefined, "a"));
  try {
    for (revision = 1; revision <= 10000; revision++) hub.changed("a");
    revision = 10000;
    await Bun.sleep(25);
    expect(projections).toBe(1);
    expect(decode(await slow.read())).toContain('"revision":0');
    expect(decode(await slow.read())).toContain('id: server:10000\ndata: {"revision":10000}');
    expect(projections).toBe(2);
    expect(decode(await slow.read())).toBe(": heartbeat\n\n");
    expect(projections).toBe(2);
  } finally { hub.close(); }
});

test("idle heartbeats contain no snapshot and no event id; the next change still sends current data", async () => {
  let projections = 0;
  const hub = createSnapshotStreams({ eventId: () => "server:7", onDisconnect() { /* No server lifecycle in unit tests. */ }, heartbeatMs: 5 });
  const stream = reader(hub.stream(() => ++projections, new AbortController().signal));
  try {
    expect(decode(await stream.read())).toBe("id: server:7\ndata: 1\n\n");
    expect(decode(await stream.read())).toBe(": heartbeat\n\n");
    expect(projections).toBe(1);
    hub.changed();
    expect(decode(await stream.read())).toBe("id: server:7\ndata: 2\n\n");
  } finally { hub.close(); }
});

test("a slow subscriber does not delay another client of the same session", async () => {
  let revision = 0, projections = 0;
  const hub = createSnapshotStreams({ eventId: () => `server:${revision}`, onDisconnect() { /* No server lifecycle. */ } });
  const open = () => reader(hub.stream(() => { projections++; return revision; }, new AbortController().signal, undefined, "a"));
  const slow = open(), fast = open();
  try {
    await fast.read();
    for (revision = 1; revision <= 100; revision++) {
      hub.changed("a");
      expect(decode(await fast.read())).toContain(`data: ${revision}\n`);
    }
    revision = 100;
    expect(projections).toBe(102); // Two initial frames, then only the fast consumer.
    expect(decode(await slow.read())).toContain("data: 0\n");
    expect(decode(await slow.read())).toContain("data: 100\n");
    expect(projections).toBe(103);
  } finally { hub.close(); }
});

test("abort, reader cancellation, deletion and server shutdown release each subscription exactly once", async () => {
  let disconnected = 0, alive = true;
  const hub = createSnapshotStreams({ eventId: () => "server:1", onDisconnect() { disconnected++; } });
  const abort = new AbortController();
  abort.abort();
  const aborted = reader(hub.stream(() => 1, abort.signal));
  expect((await aborted.read()).done).toBe(true);
  const cancelled = reader(hub.stream(() => 1, new AbortController().signal));
  const deleted = reader(hub.stream(() => 1, new AbortController().signal, () => alive, "deleted"));
  const remaining = reader(hub.stream(() => 1, new AbortController().signal));
  expect(hub.size).toBe(3);
  await cancelled.cancel();
  alive = false;
  hub.changed("deleted");
  await deleted.read(); // The already queued initial snapshot may still be drained.
  expect((await deleted.read()).done).toBe(true);
  expect(hub.size).toBe(1);
  hub.close(); hub.close(); hub.changed();
  await remaining.read();
  expect((await remaining.read()).done).toBe(true);
  expect(hub.size).toBe(0);
  expect(disconnected).toBe(4);
});

test("existing client ignores heartbeat comments and reconnects with a fresh full snapshot", async () => {
  let revision = 1, requests = 0;
  const hub = createSnapshotStreams({ eventId: () => `server:${revision}`, onDisconnect() { /* No server lifecycle in unit tests. */ }, heartbeatMs: 5 });
  const client = createClient({ fetch: async (_url, init) => {
    requests++;
    if (!init.signal) throw new Error("Missing signal");
    return hub.stream(() => ({ revision }), init.signal);
  } });
  const abort = new AbortController();
  const values: number[] = [];
  const work = client.subscribe<{ revision: number }>("/events", value => values.push(value.revision), abort.signal);
  try {
    await waitFor(() => values.length === 1);
    await Bun.sleep(30);
    expect(values).toEqual([1]);
    expect(requests).toBe(1);
    hub.close();
    revision = 2;
    await waitFor(() => values.includes(2));
    expect(values).toEqual([1, 2]);
    expect(requests).toBe(2);
  } finally { abort.abort(); await work; hub.close(); }
});

test("shared projections encode once per notification, even with a repeated event id", async () => {
  let revision = 0, projections = 0, serializations = 0;
  const hub = createSnapshotStreams({ eventId: () => "constant", onDisconnect() { /* No server lifecycle. */ } });
  const open = () => reader(hub.stream(() => {
    projections++;
    return { toJSON() { serializations++; return { revision, text: "长历史🙂".repeat(1000) }; } };
  }, new AbortController().signal, undefined, "a", "view"));
  const clients = Array.from({ length: 8 }, open);
  try {
    await Promise.all(clients.map(client => client.read()));
    projections = 0; serializations = 0;
    for (revision = 1; revision <= 3; revision++) {
      hub.changed("a");
      const frames = await Promise.all(clients.map(async client => decode(await client.read())));
      expect(new Set(frames).size).toBe(1);
      expect(frames[0]).toContain(`"revision":${revision}`);
      expect(frames[0]).toContain("长历史🙂");
      expect(projections).toBe(revision);
      expect(serializations).toBe(revision);
    }
  } finally { hub.close(); }
});

test("sharing is opt-in and separates projection keys and scopes on configuration broadcasts", async () => {
  const hub = createSnapshotStreams({ eventId: () => "server:1", onDisconnect() { /* No server lifecycle. */ } });
  const definitions = [
    { scope: "a", key: "view", value: "a-view" },
    { scope: "a", key: "view", value: "a-view" },
    { scope: "a", key: "details", value: "a-details" },
    { scope: "b", key: "view", value: "b-view" },
    { scope: undefined, key: "view", value: "global" },
    { scope: "a", key: undefined, value: "private-1" },
    { scope: "a", key: undefined, value: "private-2" },
  ];
  let projections = 0;
  const clients = definitions.map(item => reader(hub.stream(() => { projections++; return item.value; },
    new AbortController().signal, undefined, item.scope, item.key)));
  try {
    await Promise.all(clients.map(client => client.read()));
    projections = 0;
    hub.changed();
    const frames = await Promise.all(clients.map(async client => decode(await client.read())));
    expect(frames).toEqual(definitions.map(item => `id: server:1\ndata: "${item.value}"\n\n`));
    expect(projections).toBe(6);
  } finally { hub.close(); }
});

test("shared slow consumers coalesce independently, catch up fresh and do not cache reconnects", async () => {
  let revision = 0, projections = 0;
  const hub = createSnapshotStreams({ eventId: () => `server:${revision}`, onDisconnect() { /* No server lifecycle. */ } });
  const open = () => reader(hub.stream(() => { projections++; return revision; },
    new AbortController().signal, undefined, "a", "view"));
  const slow = open(), fast = [open(), open()];
  try {
    await Promise.all(fast.map(client => client.read()));
    for (revision = 1; revision <= 100; revision++) {
      hub.changed("a");
      const frames = await Promise.all(fast.map(async client => decode(await client.read())));
      expect(frames).toEqual([`id: server:${revision}\ndata: ${revision}\n\n`, `id: server:${revision}\ndata: ${revision}\n\n`]);
    }
    expect(projections).toBe(103); // Three initial frames plus 100 shared updates.
    revision = 101; // Delayed pull and reconnect must read now, not the last broadcast.
    expect(decode(await slow.read())).toContain("data: 0\n");
    expect(decode(await slow.read())).toBe("id: server:101\ndata: 101\n\n");
    expect(projections).toBe(104);
    expect(decode(await open().read())).toBe("id: server:101\ndata: 101\n\n");
    expect(projections).toBe(105);
  } finally { hub.close(); }
});

test("shared streams still check individual liveness and release aborted clients exactly once", async () => {
  let alive = true, disconnected = 0, revision = 0;
  const hub = createSnapshotStreams({ eventId: () => `server:${revision}`, onDisconnect() { disconnected++; } });
  const abort = new AbortController();
  const open = (signal: AbortSignal, check?: () => boolean) => reader(hub.stream(() => revision, signal, check, "a", "view"));
  const survivor = open(new AbortController().signal);
  const deleted = open(new AbortController().signal, () => alive);
  const cancelled = open(abort.signal);
  try {
    await Promise.all([survivor.read(), deleted.read(), cancelled.read()]);
    revision++; alive = false; abort.abort();
    hub.changed("a");
    expect(decode(await survivor.read())).toContain("data: 1\n");
    expect((await deleted.read()).done).toBe(true);
    expect((await cancelled.read()).done).toBe(true);
    expect(hub.size).toBe(1);
    expect(disconnected).toBe(2);
    hub.close(); hub.close();
    expect(disconnected).toBe(3);
  } finally { hub.close(); }
});

test("projection and encoding failures close only their client and do not poison shared frames", async () => {
  let fail = false, disconnected = 0;
  const hub = createSnapshotStreams({ eventId: () => "server:1", onDisconnect() { disconnected++; } });
  const open = (value: () => unknown, key: string) => reader(hub.stream(value, new AbortController().signal, undefined, "a", key));
  const projection = open(() => { if (fail) throw new Error("projection failed"); return "ready"; }, "projection");
  const encoding = open(() => fail ? 1n : "ready", "encoding");
  const survivor = open(() => "valid", "projection");
  try {
    await Promise.all([projection.read(), encoding.read(), survivor.read()]);
    fail = true;
    hub.changed("a");
    await expect(projection.read()).rejects.toThrow("projection failed");
    await expect(encoding.read()).rejects.toThrow();
    expect(decode(await survivor.read())).toContain('data: "valid"');
    expect(hub.size).toBe(1);
    expect(disconnected).toBe(2);
    const initialFailure = open(() => { throw new Error("initial failed"); }, "initial");
    await expect(initialFailure.read()).rejects.toThrow("initial failed");
    expect(hub.size).toBe(1);
    expect(disconnected).toBe(3);
  } finally { hub.close(); }
});

test("a nested notification cannot reuse an outer notification's stale frame", async () => {
  let revision = 0, nested = false;
  const hub = createSnapshotStreams({ eventId: () => `server:${revision}`, onDisconnect() { /* No server lifecycle. */ } });
  const first = reader(hub.stream(() => revision, new AbortController().signal, undefined, "a", "view"));
  const trigger = reader(hub.stream(() => {
    if (nested) { nested = false; revision++; hub.changed("b"); }
    return revision;
  }, new AbortController().signal, undefined, "a"));
  const last = reader(hub.stream(() => revision, new AbortController().signal, undefined, "a", "view"));
  try {
    await Promise.all([first.read(), trigger.read(), last.read()]);
    revision = 1; nested = true;
    hub.changed("a");
    expect(decode(await first.read())).toContain("data: 1\n");
    await trigger.read();
    expect(decode(await last.read())).toBe("id: server:2\ndata: 2\n\n");
  } finally { hub.close(); }
});
