import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createCodingAgent } from '../dist/index';
import { answer, call, fakeModel, fixture, pause, request, results, scriptCommand, waitFile } from './helpers';

async function gone(pid) {
  for (let i = 0; i < 100; i++) {
    try { process.kill(pid, 0); } catch { return; }
    await pause(20);
  }
  assert.fail(`process ${pid} still alive`);
}

async function waitFor(predicate, timeoutMs = 5000, stepMs = 40) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await pause(stepMs);
  }
  assert.fail('timed out waiting for condition');
}

test('monitor streams matched stdout lines with host-side matchPattern, coalesces bursts, and injects once into beforeModel', async () => {
  await using f = await fixture({
    'stream.cjs': [
      "console.log('noise-1');",
      "setTimeout(() => { console.log('READY: listening on 3000'); console.log('noise-2'); console.log('ERROR: db pool exhausted'); }, 150);",
      "setTimeout(() => process.exit(0), 600);",
    ].join('\n'),
  });
  const events = [];
  let bgManager;
  const model = fakeModel(
    request(call('monitor', {
      command: scriptCommand('stream.cjs'),
      description: 'watch service logs',
      matchPattern: '^(READY|ERROR):',
      debounceMs: 100,
    })),
    answer('monitor started'),
    answer('handled events'),
    answer('no duplicate events'),
  );
  const agent = await createCodingAgent({
    cwd: f.cwd,
    model,
    backgroundCommands: {
      monitorMinEmitIntervalMs: 50,
      onReady: mgr => { bgManager = mgr; },
    },
    onEvent: event => {
      if (event.type === 'background.event') events.push(event.event);
    },
    approve: () => 'allow',
  });
  let logPath;
  try {
    const first = await agent.prompt('start watching');
    assert.equal(first.status, 'completed');
    const toolResult = results(agent)[0].data;
    assert.equal(toolResult.ok, true);
    assert.equal(toolResult.data.kind, 'monitor');
    assert.equal(toolResult.data.status, 'monitoring');
    assert.equal(toolResult.data.taskId, 'bg_1');
    assert.ok(toolResult.data.expiresAt);
    logPath = toolResult.data.outputPath;
    assert.ok(logPath);

    await waitFor(() => events.some(e => e.type === 'monitor_lines'));
    const lineEvent = events.find(e => e.type === 'monitor_lines');
    assert.ok(lineEvent);
    assert.equal(lineEvent.taskId, 'bg_1');
    assert.equal(lineEvent.seq, 1);
    assert.equal(lineEvent.eventCount, 1);
    assert.deepEqual(lineEvent.lines, ['READY: listening on 3000', 'ERROR: db pool exhausted']);
    assert.equal(bgManager.isEventPending('bg_1', 1), true);

    // Wait for process exit too.
    await waitFor(() => events.some(e => e.type === 'exited' && e.taskId === 'bg_1'));

    // Next turn consumes notifications once in beforeModel; seq=1 is then marked acked.
    await agent.prompt('check status');
    const secondInputMsgs = model.inputs.at(-1).messages;
    assert.ok(secondInputMsgs.some(m =>
      m.role === 'user'
      && typeof m.content === 'string'
      && m.content.includes('[Background & Monitor Notifications]')
      && m.content.includes('READY: listening on 3000')
      && m.content.includes('ERROR: db pool exhausted'),
    ));
    assert.equal(bgManager.isEventPending('bg_1', 1), false);
    assert.equal(bgManager.markNotified('bg_1', 1), false);

    // A third prompt must NOT re-inject already consumed monitor notifications.
    await agent.prompt('anything else?');
    const thirdInputMsgs = model.inputs.at(-1).messages;
    assert.equal(
      thirdInputMsgs.some(m => m.role === 'user' && typeof m.content === 'string' && m.content.includes('READY: listening on 3000')),
      false,
    );

    // Full log on disk retains even filtered noise lines.
    const fullLog = await readFile(logPath, 'utf8');
    assert.match(fullLog, /noise-1/);
    assert.match(fullLog, /noise-2/);
    assert.match(fullLog, /ERROR: db pool exhausted/);

    // System prompt advertises monitor guidance when monitorTool is present.
    assert.match(model.inputs[0].messages[0].content, /Use monitor for event-driven streaming/);
  } finally {
    await agent.close();
  }
  if (logPath) assert.equal(existsSync(logPath), false);
});

test('monitor enforces bounded timeoutMs cap, terminates process tree, emits monitor_expired, and emits nothing after stop', async () => {
  await using f = await fixture({
    'long.cjs': [
      "require('node:fs').writeFileSync('long.pid', String(process.pid));",
      "setInterval(() => { console.log('TICK'); }, 120);",
    ].join('\n'),
  });
  const events = [];
  const model = fakeModel(
    request(call('monitor', {
      command: scriptCommand('long.cjs'),
      description: 'watch heartbeat',
      timeoutMs: 999_999,
      debounceMs: 100,
    })),
    answer('started bounded monitor'),
  );
  const agent = await createCodingAgent({
    cwd: f.cwd,
    model,
    backgroundCommands: {
      monitorMaxTimeoutMs: 550,
      monitorMinEmitIntervalMs: 50,
    },
    onEvent: event => {
      if (event.type === 'background.event') events.push(event.event);
    },
    approve: () => 'allow',
  });
  let pid;
  try {
    const out = await agent.prompt('watch forever');
    assert.equal(out.status, 'completed');
    const data = results(agent)[0].data.data;
    assert.equal(data.timeoutMs, 550);
    pid = Number(await waitFile(join(f.cwd, 'long.pid')));

    await waitFor(() => events.some(e => e.type === 'monitor_expired'), 5000);
    const expired = events.find(e => e.type === 'monitor_expired');
    assert.ok(expired);
    assert.equal(expired.reason, 'timeout');
    assert.equal(expired.taskId, 'bg_1');
    await gone(pid);

    const countAtExpiry = events.length;
    await pause(300);
    assert.equal(events.length, countAtExpiry, 'no events may be emitted after terminal monitor_expired');
  } finally {
    await agent.close();
    if (pid) { try { process.kill(pid, 'SIGKILL'); } catch {} }
  }
});

test('monitor enforces maxEvents quota with quota_reached expiry and supports includeStderr + explicit task_stop suppression', async () => {
  await using f = await fixture({
    'burst.cjs': [
      "let n = 0;",
      "const timer = setInterval(() => { n++; console.error('ERR_' + n); if (n >= 10) clearInterval(timer); }, 140);",
    ].join('\n'),
    'quiet.cjs': "require('node:fs').writeFileSync('quiet.pid', String(process.pid)); setInterval(() => { console.log('ALIVE'); }, 250);",
  });
  const events = [];
  const model = fakeModel(
    request(call('monitor', {
      command: scriptCommand('burst.cjs'),
      description: 'watch stderr burst',
      includeStderr: true,
      matchPattern: 'ERR_',
      debounceMs: 100,
      maxEvents: 2,
    })),
    answer('quota monitor started'),
    request(call('monitor', {
      command: scriptCommand('quiet.cjs'),
      description: 'watch quiet',
      debounceMs: 100,
    })),
    request(call('task_stop', { taskId: 'bg_2' })),
    answer('stopped second monitor'),
  );
  const agent = await createCodingAgent({
    cwd: f.cwd,
    model,
    backgroundCommands: {
      monitorMinEmitIntervalMs: 80,
    },
    onEvent: event => {
      if (event.type === 'background.event') events.push(event.event);
    },
    approve: () => 'allow',
  });
  let quietPid;
  try {
    await agent.prompt('watch burst');
    await waitFor(() => events.some(e => e.type === 'monitor_expired' && e.taskId === 'bg_1'), 5000);
    const lineBatches = events.filter(e => e.type === 'monitor_lines' && e.taskId === 'bg_1');
    assert.equal(lineBatches.length, 2);
    assert.ok(lineBatches[0].lines.some(l => l.startsWith('[stderr] ERR_')));
    const expired = events.find(e => e.type === 'monitor_expired' && e.taskId === 'bg_1');
    assert.equal(expired.reason, 'quota_reached');
    assert.equal(expired.eventCount, 2);

    // Explicit stop terminates process tree and emits no spurious post-stop events.
    await agent.prompt('start and immediately stop quiet');
    const stopRes = results(agent).at(-1).data;
    assert.equal(stopRes.ok, true);
    assert.equal(stopRes.data.taskId, 'bg_2');
    assert.equal(stopRes.data.status, 'killed');
    if (existsSync(join(f.cwd, 'quiet.pid'))) {
      quietPid = Number(await readFile(join(f.cwd, 'quiet.pid'), 'utf8'));
      await gone(quietPid);
    }
    const bg2Events = events.filter(e => e.taskId === 'bg_2');
    await pause(300);
    assert.equal(events.filter(e => e.taskId === 'bg_2').length, bg2Events.length);
  } finally {
    await agent.close();
    if (quietPid) { try { process.kill(quietPid, 'SIGKILL'); } catch {} }
  }
});

test('monitor validates regex preflight, enforces maxConcurrentMonitors pre-spawn, and requires command approval', async () => {
  await using f = await fixture({
    'stay.cjs': 'setInterval(() => {}, 1000);',
  });
  const seenActions = [];
  const model = fakeModel(
    // 1. Invalid regex rejected in preflight without asking approval.
    request(call('monitor', { command: scriptCommand('stay.cjs'), description: 'bad regex', matchPattern: '[unclosed' })),
    // 2. Denied approval never starts process.
    request(call('monitor', { command: scriptCommand('stay.cjs'), description: 'denied watch' })),
    // 3. First allowed monitor starts cleanly.
    request(call('monitor', { command: scriptCommand('stay.cjs'), description: 'first watch' })),
    // 4. Second monitor exceeds maxConcurrentMonitors=1 and fails pre-spawn cleanly without blocking session.
    request(call('monitor', { command: scriptCommand('stay.cjs'), description: 'second watch' })),
    answer('checked all guardrails'),
  );
  let allowCount = 0;
  const agent = await createCodingAgent({
    cwd: f.cwd,
    model,
    backgroundCommands: { maxConcurrentMonitors: 1 },
    approve: action => {
      seenActions.push(action);
      allowCount++;
      return allowCount === 1 ? 'deny' : 'allow';
    },
  });
  try {
    const out = await agent.prompt('test guardrails');
    assert.equal(out.status, 'completed');
    const allResults = results(agent);
    assert.equal(allResults.length, 4);

    // Invalid regex rejected before approval!
    assert.equal(allResults[0].data.ok, false);
    assert.equal(allResults[0].data.code, 'INVALID_MONITOR_PATTERN');

    // Denied by approval -> tool denied, not executed.
    assert.equal(allResults[1].execution, 'denied');

    // First allowed started.
    assert.equal(allResults[2].data.ok, true);
    assert.equal(allResults[2].data.data.taskId, 'bg_1');

    // Second exceeded monitor concurrency cleanly without outcome_unknown.
    assert.equal(allResults[3].data.ok, false);
    assert.equal(allResults[3].data.code, 'MONITOR_LIMIT_EXCEEDED');

    // Every approval action for monitor is kind === 'command' with preview.type === 'command'.
    assert.equal(seenActions.length, 3);
    for (const action of seenActions) {
      assert.equal(action.kind, 'command');
      assert.equal(action.preview.type, 'command');
    }
  } finally {
    await agent.close();
  }
});
