import { expect, test } from "bun:test";
import type { SessionView } from "../src/server/protocol";
import { sseFixture } from "./sse-fixture";
import { waitFor } from "./helpers";

test("multiple HTTP clients share one serialization per session notification and receive the same current state", async () => {
  const fixture = await sseFixture(64 * 1024);
  const abort = new AbortController();
  const work: Promise<void>[] = [];
  try {
    const initial = await fixture.connect();
    const chat = fixture.chats.get(initial.session.id);
    const message = chat?.state.messages[0];
    if (!chat || !message) throw new Error("Missing chat");
    const text = message.text;
    let serializations = 0;
    Object.defineProperty(message, "text", { enumerable: true, get() { serializations++; return text; } });
    const values = Array.from({ length: 4 }, () => [] as SessionView[]);
    for (const clientValues of values) {
      work.push(fixture.client.subscribe<SessionView>(`/api/sessions/${initial.session.id}/events`,
        value => clientValues.push(value), abort.signal));
    }
    await waitFor(() => values.every(clientValues => clientValues.length === 1));
    serializations = 0;
    for (let update = 1; update <= 5; update++) {
      chat.state.sessionTitle = `shared-${update}`;
      chat.emit();
      await waitFor(() => values.every(clientValues => clientValues.at(-1)?.session.title === `shared-${update}`));
    }
    expect(serializations).toBe(5);
    const first = values[0];
    if (!first) throw new Error("Missing first client");
    for (const clientValues of values) {
      expect(clientValues).toEqual(first);
      expect(clientValues.at(-1)?.state.messages[0]?.text).toBe(text);
    }
  } finally { abort.abort(); await Promise.all(work); await fixture.dispose(); }
});

test("native project registration refreshes shared configuration in existing session subscriptions", async () => {
  const fixture = await sseFixture();
  const abort = new AbortController();
  let work: Promise<void> | undefined;
  try {
    const initial = await fixture.connect({ contextWindow: 12345 });
    const values: SessionView[] = [];
    work = fixture.client.subscribe<SessionView>(`/api/sessions/${initial.session.id}/events`, value => values.push(value), abort.signal);
    await waitFor(() => values.length > 0);
    expect(values.at(-1)?.session.defaultContext?.contextWindow).toBe(12345);
    await fixture.connect({ contextWindow: 54321 });
    await waitFor(() => values.at(-1)?.session.defaultContext?.contextWindow === 54321);
  } finally { abort.abort(); await work; await fixture.dispose(); }
});

test("renaming releases the session management lock in the final SSE snapshot without waiting for a heartbeat", async () => {
  const fixture = await sseFixture();
  const abort = new AbortController();
  let work: Promise<void> | undefined;
  try {
    const initial = await fixture.connect();
    const path = `/api/sessions/${initial.session.id}`;
    const values: SessionView[] = [];
    work = fixture.client.subscribe<SessionView>(`${path}/events`, value => values.push(value), abort.signal);
    await waitFor(() => values.length > 0);
    await fixture.client.request(path, { title: "renamed" }, undefined, "PATCH");
    await waitFor(() => values.at(-1)?.session.title === "renamed");
    const current = await fixture.client.request<SessionView>(path);
    expect(current.state.canQueue).toBe(true);
    await waitFor(() => values.at(-1)?.state.canQueue === current.state.canQueue);
    const sequence = values.at(-1)?.sequence ?? 0;
    await expect(fixture.client.request(path, { title: "invalid\ntitle" }, undefined, "PATCH"))
      .rejects.toMatchObject({ status: 400, code: "INVALID_TITLE" });
    await waitFor(() => (values.at(-1)?.sequence ?? 0) > sequence && values.at(-1)?.state.canQueue === true);
  } finally { abort.abort(); await work; await fixture.dispose(); }
});

test("HTTP session subscriptions isolate changes while global events, queue, deletion and reconnect remain live", async () => {
  const fixture = await sseFixture(128 * 1024);
  const abort = new AbortController();
  const work: Promise<void>[] = [];
  try {
    const a = await fixture.connect(), b = await fixture.connect();
    const valuesA: SessionView[] = [], valuesB: SessionView[] = [], global: unknown[] = [], teams: unknown[] = [];
    const pathA = `/api/sessions/${a.session.id}`, pathB = `/api/sessions/${b.session.id}`;
    work.push(fixture.client.subscribe<SessionView>(`${pathA}/events`, value => valuesA.push(value), abort.signal));
    work.push(fixture.client.subscribe<SessionView>(`${pathB}/events`, value => valuesB.push(value), abort.signal));
    work.push(fixture.client.subscribe("/api/events", value => global.push(value), abort.signal));
    work.push(fixture.client.subscribe("/api/teams/events", value => teams.push(value), abort.signal));
    await waitFor(() => valuesA.length > 0 && valuesB.length > 0 && global.length > 0 && teams.length > 0);
    const chat = fixture.chats.get(a.session.id);
    if (!chat) throw new Error("Missing chat");
    const idleCount = valuesB.length;
    const teamCount = teams.length;
    for (let i = 1; i <= 10; i++) {
      chat.state.sessionTitle = `title-${i}`;
      chat.emit();
      await waitFor(() => valuesA.at(-1)?.session.title === `title-${i}`);
    }
    expect(valuesB).toHaveLength(idleCount);
    expect(teams).toHaveLength(teamCount);
    expect(global.length).toBeGreaterThan(1);
    const activeCount = valuesA.length;
    await fixture.client.request("/api/teams/autonomy", { dailyMaxProposals: 3 });
    await waitFor(() => teams.length > teamCount);
    expect(valuesA).toHaveLength(activeCount);
    expect(valuesB).toHaveLength(idleCount);
    // Server-owned queue mutations must also notify the owning session.
    chat.state.busy = true; chat.state.canSend = false; chat.emit();
    await fixture.client.request(`${pathA}/requests`, { input: "queued", requestId: "queue-1" });
    await waitFor(() => valuesA.at(-1)?.state.queuedRequests?.length === 1);
    await fixture.client.request(`${pathA}/queue`, { requestId: "queue-1", action: "edit", input: "edited", expectedInput: "queued" });
    await waitFor(() => valuesA.at(-1)?.state.queuedRequests?.[0]?.input === "edited");
    await fixture.client.request(`${pathA}/cancel`, { requestId: "queue-1", queuedOnly: true });
    await waitFor(() => valuesA.at(-1)?.state.queuedRequests?.length === 0);
    expect(valuesB).toHaveLength(idleCount);
    const reconnected = await fixture.stream(`${pathA}/events`);
    const chunk = await reconnected.reader.read();
    expect(new TextDecoder().decode(chunk.value)).toContain('"title":"title-10"');
    reconnected.abort.abort();
    // The server must close this stream immediately when its session is deleted.
    const deleted = await fixture.stream(`${pathB}/events`);
    await deleted.reader.read();
    await fixture.client.request(pathB, undefined, undefined, "DELETE");
    // HTTP may split the 128 KiB initial frame into multiple chunks. Drain it before EOF.
    while (!(await deleted.reader.read()).done) { /* Drain bytes queued before deletion. */ }
    await expect(fixture.client.request(pathB)).rejects.toMatchObject({ status: 404, code: "SESSION_NOT_FOUND" });
    chat.state.busy = false; chat.state.canSend = true;
  } finally {
    abort.abort();
    await Promise.all(work);
    await fixture.dispose();
  }
});
