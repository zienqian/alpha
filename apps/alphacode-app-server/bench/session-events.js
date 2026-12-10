// bun apps/alphacode-app-server/bench/session-events.js
// Real loopback HTTP, temporary databases, synthetic chats; no models or user data.
import assert from 'node:assert/strict';
import { sseFixture } from '../test/sse-fixture';

const sessions = 9, clientsPerSession = 2, updates = 40, payloadBytes = 128 * 1024;
const fixture = await sseFixture(payloadBytes);
const pumps = [];
try {
  const views = [];
  for (let i = 0; i < sessions; i++) views.push(await fixture.connect());
  const counters = [];
  for (let i = 0; i < sessions; i++) for (let j = 0; j < clientsPerSession; j++) {
    const { reader } = await fixture.stream(`/api/sessions/${views[i].session.id}/events`);
    const counter = { session: i, bytes: 0, frames: 0 };
    counters.push(counter);
    pumps.push((async () => {
      let buffer = '';
      const decoder = new TextDecoder();
      try { while (true) {
        const chunk = await reader.read();
        if (chunk.done) return;
        counter.bytes += chunk.value.byteLength;
        buffer += decoder.decode(chunk.value, { stream: true });
        let boundary;
        while ((boundary = buffer.indexOf('\n\n')) >= 0) {
          if (buffer.slice(0, boundary).includes('data: ')) counter.frames++;
          buffer = buffer.slice(boundary + 2);
        }
      } } catch { /* Expected on cleanup abort. */ }
    })());
  }
  async function waitFor(check) {
    const deadline = performance.now() + 5000;
    while (!check()) {
      assert.ok(performance.now() < deadline, 'SSE delivery timed out');
      await Bun.sleep(1);
    }
  }
  await waitFor(() => counters.every(c => c.frames >= 1));
  await Bun.sleep(50);
  for (const c of counters) { c.bytes = 0; c.frames = 0; }
  const active = fixture.chats.get(views[0].session.id);
  const notificationMs = [], deliveryMs = [], requestMs = [];
  const cpu = process.cpuUsage();
  for (let update = 1; update <= updates; update++) {
    active.state.sessionTitle = `update-${update}`;
    const start = performance.now();
    active.emit();
    notificationMs.push(performance.now() - start);
    await waitFor(() => counters.filter(c => c.session === 0).every(c => c.frames >= update));
    deliveryMs.push(performance.now() - start);
    const requestStart = performance.now();
    await fixture.client.request(`/api/sessions/${views[0].session.id}`);
    requestMs.push(performance.now() - requestStart);
    await Bun.sleep(2);
  }
  await Bun.sleep(50);
  const used = process.cpuUsage(cpu);
  const median = values => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
  console.log(JSON.stringify({ bun: Bun.version, sessions, clientsPerSession, updates, payloadBytes,
    unrelatedBytes: counters.filter(c => c.session !== 0).reduce((sum, c) => sum + c.bytes, 0),
    unrelatedFrames: counters.filter(c => c.session !== 0).reduce((sum, c) => sum + c.frames, 0),
    activeFrames: counters.filter(c => c.session === 0).map(c => c.frames),
    notificationMedianMs: median(notificationMs), deliveryMedianMs: median(deliveryMs),
    getMedianMs: median(requestMs), processCpuMs: (used.user + used.system) / 1000 }, null, 2));
} finally {
  await fixture.dispose();
  await Promise.all(pumps);
}
