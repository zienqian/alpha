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

test('auto-backgrounding moves timed-out foreground commands to background and task_output awaits completion', async () => {
  await using f = await fixture({
    'gradual.cjs': "console.log('phase-1'); setTimeout(() => { console.log('phase-2-complete'); process.exit(0); }, 1500);",
  });
  const model = fakeModel(
    request(call('run_command', { command: scriptCommand('gradual.cjs'), timeoutMs: 500 })),
    request(call('task_output', { taskId: 'bg_1', block: true, timeoutMs: 5000 })),
    answer('finished after background wait'),
  );
  const agent = await createCodingAgent({
    cwd: f.cwd,
    model,
    backgroundCommands: true,
    commandTimeoutMs: 120_000,
    commandMaxTimeoutMs: 600_000,
    approve: () => 'allow',
  });
  let logPath;
  try {
    const out = await agent.prompt('run gradual script');
    assert.equal(out.status, 'completed');
    const toolResults = results(agent);
    assert.equal(toolResults.length, 2);
    assert.equal(toolResults[0].data.ok, true);
    assert.equal(toolResults[0].data.data.background, true);
    assert.equal(toolResults[0].data.data.autoBackgrounded, true);
    assert.equal(toolResults[0].data.data.taskId, 'bg_1');
    logPath = toolResults[0].data.data.outputPath;
    assert.ok(logPath);
    assert.equal(toolResults[1].data.ok, true);
    assert.equal(toolResults[1].data.data.status, 'completed');
    assert.equal(toolResults[1].data.data.exitCode, 0);
    assert.match(toolResults[1].data.data.stdout, /phase-2-complete/);
    const fullLog = await readFile(logPath, 'utf8');
    assert.match(fullLog, /phase-1/);
    assert.match(fullLog, /phase-2-complete/);
  } finally {
    await agent.close();
  }
  if (logPath) assert.equal(existsSync(logPath), false);
});

test('runInBackground starts immediately, task_output lists it, and task_stop terminates its process tree', async () => {
  await using f = await fixture({
    'daemon.cjs': "require('node:fs').writeFileSync('daemon.pid', String(process.pid)); console.log('ready'); setInterval(() => {}, 1000);",
  });
  const model = fakeModel(
    request(call('run_command', { command: scriptCommand('daemon.cjs'), runInBackground: true })),
    answer('started'),
    request(call('task_output', {})),
    request(call('task_stop', { taskId: 'bg_1' })),
    request(call('task_stop', { taskId: 'bg_1' })),
    answer('stopped cleanly'),
  );
  const agent = await createCodingAgent({
    cwd: f.cwd,
    model,
    backgroundCommands: true,
    approve: () => 'allow',
  });
  let pid;
  try {
    const first = await agent.prompt('start daemon');
    assert.equal(first.status, 'completed');
    pid = Number(await waitFile(join(f.cwd, 'daemon.pid')));
    const second = await agent.prompt('list and stop daemon');
    assert.equal(second.status, 'completed');
    const toolResults = results(agent);
    assert.equal(toolResults.length, 4);
    assert.equal(toolResults[0].data.ok, true);
    assert.equal(toolResults[0].data.data.background, true);
    assert.equal(toolResults[0].data.data.autoBackgrounded, false);
    assert.equal(toolResults[1].data.ok, true);
    assert.equal(toolResults[1].data.data.tasks.length, 1);
    assert.equal(toolResults[1].data.data.tasks[0].taskId, 'bg_1');
    assert.equal(toolResults[2].data.ok, true);
    assert.equal(toolResults[2].data.data.status, 'killed');
    assert.equal(toolResults[2].data.data.alreadyExited, false);
    assert.equal(toolResults[3].data.ok, true);
    assert.equal(toolResults[3].data.data.alreadyExited, true);
    await gone(pid);
    await pause(100);
  } finally {
    await agent.close();
    if (pid) { try { process.kill(pid, 'SIGKILL'); } catch {} }
  }
});

test('model timeoutMs can raise above commandTimeoutMs up to commandMaxTimeoutMs and clamps over-cap requests', async () => {
  await using f = await fixture({
    'medium.cjs': "setTimeout(() => console.log('raised-ok'), 900);",
    'hang.cjs': 'setInterval(() => {}, 1000);',
  });
  const model = fakeModel(
    request(call('run_command', { command: scriptCommand('medium.cjs'), timeoutMs: 3000 })),
    answer('raised succeeded'),
  );
  const agent = await createCodingAgent({
    cwd: f.cwd,
    model,
    commandTimeoutMs: 400,
    commandMaxTimeoutMs: 5000,
    backgroundCommands: false,
    approve: () => 'allow',
  });
  try {
    const out = await agent.prompt('run medium');
    assert.equal(out.status, 'completed');
    const r = results(agent)[0].data;
    assert.equal(r.ok, true);
    assert.match(r.data.stdout, /raised-ok/);
  } finally {
    await agent.close();
  }

  const clampedModel = fakeModel(
    request(call('run_command', { command: scriptCommand('hang.cjs'), timeoutMs: 999_999 })),
    answer('clamped timeout'),
  );
  const clampedAgent = await createCodingAgent({
    cwd: f.cwd,
    model: clampedModel,
    commandTimeoutMs: 400,
    commandMaxTimeoutMs: 800,
    backgroundCommands: false,
    approve: () => 'allow',
  });
  try {
    const start = Date.now();
    const out = await clampedAgent.prompt('run clamped');
    assert.equal(out.status, 'completed');
    assert.ok(Date.now() - start < 4000);
    const r = results(clampedAgent)[0].data;
    assert.equal(r.ok, false);
    assert.equal(r.code, 'COMMAND_TIMEOUT');
    assert.equal(r.detail.timeoutMs, 800);
  } finally {
    await clampedAgent.close();
  }
});

test('completed background commands inject a one-time notification and agent.close kills remaining background tasks', async () => {
  await using f = await fixture({
    'quick-bg.cjs': "setTimeout(() => { console.log('bg-finished-token'); process.exit(0); }, 250);",
    'leaked.cjs': "require('node:fs').writeFileSync('leaked.pid', String(process.pid)); setInterval(() => {}, 1000);",
  });
  const model = fakeModel(
    request(call('run_command', { command: scriptCommand('quick-bg.cjs'), runInBackground: true })),
    request(call('run_command', { command: scriptCommand('leaked.cjs'), runInBackground: true })),
    answer('launched'),
    answer('saw notification'),
  );
  const agent = await createCodingAgent({
    cwd: f.cwd,
    model,
    backgroundCommands: true,
    approve: () => 'allow',
  });
  let leakedPid;
  try {
    await agent.prompt('launch background work');
    leakedPid = Number(await waitFile(join(f.cwd, 'leaked.pid')));
    await pause(600);
    await agent.prompt('continue');
    const lastMessages = model.inputs.at(-1).messages;
    assert.ok(lastMessages.some(m => m.role === 'user' && typeof m.content === 'string' && m.content.includes('[Background Command Notifications]') && m.content.includes('bg-finished-token')));
    const systemPrompt = model.inputs[0].messages[0].content;
    assert.match(systemPrompt, /Do NOT use run_command for codebase search/);
    assert.match(systemPrompt, /automatically moved to the background/);
    assert.match(systemPrompt, /task_output/);
    assert.match(systemPrompt, /task_stop/);
  } finally {
    await agent.close();
  }
  await gone(leakedPid);
});

test('reactive background events emit exited, still_running, and daemon semantics while task_output defaults to non-blocking', async () => {
  await using f = await fixture({
    'slow-exit.cjs': "console.log('started'); setTimeout(() => { console.log('all-done'); process.exit(0); }, 1400);",
    'daemon-bg.cjs': "console.log('daemon-up'); setInterval(() => {}, 1000);",
  });
  const events = [];
  let bgManager;
  const model = fakeModel(
    request(call('run_command', {
      command: scriptCommand('slow-exit.cjs'),
      runInBackground: true,
      notificationTimeoutSeconds: 10,
      description: 'Run slow exit script',
    })),
    request(call('run_command', {
      command: scriptCommand('daemon-bg.cjs'),
      runInBackground: true,
      isDaemon: true,
      description: 'Start daemon server',
    })),
    request(call('task_output', { taskId: 'bg_1' })),
    answer('launched'),
  );
  const agent = await createCodingAgent({
    cwd: f.cwd,
    model,
    backgroundCommands: {
      onReady: mgr => { bgManager = mgr; },
    },
    onEvent: event => {
      if (event.type === 'background.event' || event.type === 'background.changed') {
        events.push(event);
      }
    },
    approve: () => 'allow',
  });
  try {
    const out = await agent.prompt('launch background and daemon');
    assert.equal(out.status, 'completed');
    const toolResults = results(agent);
    assert.equal(toolResults[0].data.data.taskId, 'bg_1');
    assert.equal(toolResults[1].data.data.isDaemon, true);
    // Non-blocking default returns immediately while bg_1 is still running.
    assert.equal(toolResults[2].data.data.status, 'running');
    assert.equal(toolResults[2].data.data.timedOutWaiting, undefined);

    // Wait for bg_1 to finish and verify reactive background.event fired.
    for (let i = 0; i < 40; i++) {
      if (events.some(e => e.type === 'background.event' && e.event.type === 'exited' && e.event.taskId === 'bg_1')) break;
      await pause(100);
    }
    const exitEv = events.find(e => e.type === 'background.event' && e.event.type === 'exited' && e.event.taskId === 'bg_1');
    assert.ok(exitEv, 'expected reactive exited event for bg_1');
    assert.equal(exitEv.event.exitCode, 0);
    assert.equal(exitEv.event.isDaemon, false);
    assert.match(exitEv.event.tail, /all-done/);
    assert.equal(bgManager.markNotified('bg_1'), true);
    assert.equal(bgManager.markNotified('bg_1'), false);
    assert.equal(bgManager.consumeNotifications().length, 0);
  } finally {
    await agent.close();
  }
});

test('delegate_task with runInBackground returns immediately and emits subagent.background.end on completion', async () => {
  await using f = await fixture({
    'hello.txt': 'world',
  });
  const bgEnds = [];
  const parentModel = fakeModel(
    request(call('delegate_task', {
      description: 'Inspect hello',
      prompt: 'Summarize hello.txt',
      profile: 'explore',
      runInBackground: true,
    })),
    answer('parent ended turn'),
  );
  const exploreModel = fakeModel(
    answer('subagent explored hello.txt successfully'),
  );
  const agent = await createCodingAgent({
    cwd: f.cwd,
    model: parentModel,
    subagents: { exploreModel },
    onEvent: event => {
      if (event.type === 'subagent.background.end') bgEnds.push(event);
    },
    approve: () => 'allow',
  });
  try {
    const out = await agent.prompt('delegate async');
    assert.equal(out.status, 'completed');
    const firstResult = results(agent)[0].data;
    assert.equal(firstResult.ok, true);
    assert.equal(firstResult.data.background, true);
    assert.match(firstResult.data.taskId, /^sub_/);
    for (let i = 0; i < 40 && bgEnds.length === 0; i++) await pause(50);
    assert.equal(bgEnds.length, 1);
    assert.equal(bgEnds[0].taskId, firstResult.data.taskId);
    assert.equal(bgEnds[0].result.ok, true);
    assert.match(bgEnds[0].result.summary, /hello\.txt/);
  } finally {
    await agent.close();
  }
});
