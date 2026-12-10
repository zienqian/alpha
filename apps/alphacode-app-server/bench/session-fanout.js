// bun apps/alphacode-app-server/bench/session-fanout.js [clients=12] [payloadKiB=1024] [updates=40]
// Real loopback HTTP and temporary databases; no models or user data.
import assert from 'node:assert/strict';
import { sseFixture } from '../test/sse-fixture';

const [clients = 12, payloadKiB = 1024, updates = 40] = process.argv.slice(2).map(Number);
for (const value of [clients, payloadKiB, updates]) assert.ok(Number.isSafeInteger(value) && value > 0);
const fixture = await sseFixture(payloadKiB * 1024);
const pumps = [];
try {
  const view = await fixture.connect();
  const chat = fixture.chats.get(view.session.id);
  let serializations = 0;
  const text = chat.state.messages[0].text;
  Object.defineProperty(chat.state.messages[0], 'text', { enumerable: true, get() { serializations++; return text; } });
  const counters = [];
  for (let i = 0; i < clients; i++) {
    const { reader } = await fixture.stream(`/api/sessions/${view.session.id}/events`);
    const counter = { bytes: 0, frames: 0, title: '' };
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
          const frame = buffer.slice(0, boundary);
          if (frame.includes('data: ')) {
            counter.frames++;
            counter.title = /"sessionTitle":"([^"]+)"/.exec(frame)?.[1] ?? '';
          }
          buffer = buffer.slice(boundary + 2);
        }
      } } catch { /* Expected on cleanup abort. */ }
    })());
  }
  async function waitFor(check) {
    const deadline = performance.now() + 10000;
    while (!check()) {
      assert.ok(performance.now() < deadline, 'SSE delivery timed out');
      await Bun.sleep(1);
    }
  }
  await waitFor(() => counters.every(c => c.frames === 1));
  for (const c of counters) { c.bytes = 0; c.frames = 0; }
  serializations = 0;
  const notificationMs = [], deliveryMs = [];
  const cpu = process.cpuUsage();
  for (let update = 1; update <= updates; update++) {
    chat.state.sessionTitle = `update-${update}`;
    const start = performance.now();
    chat.emit();
    notificationMs.push(performance.now() - start);
    await waitFor(() => counters.every(c => c.frames === update && c.title === `update-${update}`));
    deliveryMs.push(performance.now() - start);
    await Bun.sleep(2);
  }
  const used = process.cpuUsage(cpu);
  const median = values => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
  console.log(JSON.stringify({ bun: Bun.version, clients, payloadKiB, updates, serializations,
    frames: counters.map(c => c.frames), bytes: counters.reduce((sum, c) => sum + c.bytes, 0),
    notificationMedianMs: median(notificationMs), deliveryMedianMs: median(deliveryMs),
    processCpuMs: (used.user + used.system) / 1000 }, null, 2));
} finally {
  await fixture.dispose();
  await Promise.all(pumps);
}
