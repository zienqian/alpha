import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { createCodingAgent, delegateTaskTool } from '../dist/index';
import { answer, call, deferred, fakeModel, fixture, request, results } from './helpers';

test('explore subagent runs read-only tools in isolated context, reports stats/usage, and emits lifecycle events', async () => {
  await using dir = await fixture({
    'src/auth.ts': 'export const AUTH_HEADER = "x-alpha-token";\nexport function verifyToken(t: string) { return t.length > 0; }\n',
  });
  const events = [];
  const exploreModel = fakeModel(
    input => {
      // Explore subagent must only see read-only tools (no edit_file, create_file, run_command, delegate_task).
      const toolNames = input.tools.map(t => t.name).sort();
      assert.deepEqual(toolNames, ['list_files', 'readSkill', 'read_file', 'search']);
      return request(call('search', { query: 'AUTH_HEADER' }, 'sub-c1'));
    },
    () => ({
      outcome: 'completed',
      text: 'Found AUTH_HEADER in src/auth.ts line 1.',
      toolCalls: [],
      finishReason: 'stop',
      usage: { inputTokens: 120, outputTokens: 35, totalTokens: 155, cacheReadTokens: 40 },
    }),
  );
  const parentModel = fakeModel(
    input => {
      assert.ok(input.tools.some(t => t.name === 'delegate_task'));
      return request(call('delegate_task', {
        description: 'Locate auth header definition',
        prompt: 'Find where AUTH_HEADER is defined and return file path and line number.',
        profile: 'explore',
      }, 'd1'));
    },
    answer('AUTH_HEADER is defined in src/auth.ts.'),
  );

  const agent = await createCodingAgent({
    model: parentModel,
    cwd: dir.cwd,
    subagents: { exploreModel },
    onEvent: event => events.push(event),
  });
  const run = await agent.prompt('Where is AUTH_HEADER defined?');
  assert.equal(run.status, 'completed');
  assert.equal(exploreModel.inputs.length, 2);

  const toolRes = results(agent);
  assert.equal(toolRes.length, 1);
  assert.equal(toolRes[0].data.ok, true);
  assert.equal(toolRes[0].data.data.profile, 'explore');
  assert.equal(toolRes[0].data.data.status, 'completed');
  assert.equal(toolRes[0].data.data.summary, 'Found AUTH_HEADER in src/auth.ts line 1.');
  assert.equal(toolRes[0].data.data.stats.modelCalls, 2);
  assert.equal(toolRes[0].data.data.stats.toolCalls, 1);
  assert.equal(toolRes[0].data.data.stats.filesChanged, 0);
  assert.equal(toolRes[0].data.data.stats.usage.totalTokens, 155);
  assert.equal(toolRes[0].data.data.stats.usage.cacheReadTokens, 40);

  // Verify live lifecycle events
  assert.equal(events[0].type, 'subagent.start');
  assert.equal(events[0].profile, 'explore');
  assert.ok(events.some(e => e.type === 'subagent.progress' && e.currentTool === 'search' && e.toolCalls === 1));
  const endEvent = events.at(-1);
  assert.equal(endEvent.type, 'subagent.end');
  assert.equal(endEvent.status, 'completed');
  assert.equal(endEvent.stats.toolCalls, 1);
  await agent.close();
});

test('general subagent edits files, forwards file.changed events, inherits parent policy, and never exposes delegate_task (maxDepth=1)', async () => {
  await using dir = await fixture({
    'hello.txt': 'before\n',
  });
  const events = [];
  const policyCalls = [];
  const childModel = fakeModel(
    input => {
      const toolNames = input.tools.map(t => t.name);
      assert.ok(toolNames.includes('edit_file'));
      assert.ok(!toolNames.includes('delegate_task'), 'child subagent must not receive delegate_task');
      assert.ok(!toolNames.includes('update_plan'), 'child subagent must not mutate parent session plan');
      return request(call('read_file', { path: 'hello.txt' }, 'sub-r1'));
    },
    request(call('edit_file', { path: 'hello.txt', oldText: 'before', newText: 'after' }, 'sub-e1')),
    answer('Updated hello.txt from before to after.'),
  );
  const parentModel = fakeModel(
    request(call('delegate_task', {
      description: 'Update hello.txt',
      prompt: 'Read hello.txt and replace before with after.',
      profile: 'general',
    }, 'd-gen')),
    answer('Delegated edit completed.'),
  );

  const agent = await createCodingAgent({
    model: parentModel,
    cwd: dir.cwd,
    subagents: { model: childModel },
    policy: {
      decide(action) {
        policyCalls.push(`${action.call.name}:${action.kind}`);
        return 'allow';
      },
    },
    onEvent: event => events.push(event),
  });

  const run = await agent.prompt('Update hello.txt using a general subagent');
  assert.equal(run.status, 'completed');
  assert.equal(await dir.read('hello.txt'), 'after\n');

  const toolRes = results(agent);
  assert.equal(toolRes[0].data.ok, true);
  assert.equal(toolRes[0].data.data.stats.filesChanged, 1);
  assert.ok(policyCalls.includes('delegate_task:edit'));
  assert.ok(policyCalls.includes('edit_file:edit'));
  const fileChanged = events.find(e => e.type === 'file.changed');
  assert.ok(fileChanged, 'parent must receive forwarded file.changed event for checkpoints');
  assert.equal(fileChanged.beforeContent, 'before\n');
  assert.equal(fileChanged.afterContent, 'after\n');
  await agent.close();
});

test('explore subagent obeys parent deny policy rules and read-only plan policy blocks general subagent', async () => {
  await using dir = await fixture({
    '.env': 'SECRET=123\n',
    'readme.md': 'ok\n',
  });
  const childModel = fakeModel(
    request(call('read_file', { path: '.env' }, 'sub-deny')),
    answer('Access to .env was denied by policy.'),
  );
  const parentModel = fakeModel(
    request(
      call('delegate_task', { description: 'Read env', prompt: 'Read .env', profile: 'explore' }, 'd-exp'),
      call('delegate_task', { description: 'Edit readme', prompt: 'Edit readme.md', profile: 'general' }, 'd-gen'),
    ),
    answer('Handled both.'),
  );

  const agent = await createCodingAgent({
    model: parentModel,
    cwd: dir.cwd,
    subagents: { exploreModel: childModel, model: childModel },
    policy: {
      decide(action) {
        // Simulate read-only plan mode + .env deny rule
        if (action.call.name === 'read_file' && action.call.arguments.path === '.env') return 'deny';
        return action.kind === 'read' || action.kind === 'search' ? 'allow' : 'deny';
      },
    },
  });

  const run = await agent.prompt('Check files in plan mode');
  assert.equal(run.status, 'completed');
  const toolRes = results(agent);
  assert.equal(toolRes.length, 2);
  const expRes = toolRes.find(r => r.callId === 'd-exp');
  const genRes = toolRes.find(r => r.callId === 'd-gen');
  // explore ran, child read_file(.env) was denied, parent got summary
  assert.equal(expRes.execution, 'succeeded');
  assert.equal(expRes.data.ok, true);
  // general was denied upfront by read-only policy
  assert.equal(genRes.execution, 'denied');
  await agent.close();
});

test('parallel explore subagents run concurrently and enforce maxConcurrent cap', async () => {
  await using dir = await fixture({ 'a.txt': 'a\n' });
  const gate = deferred();
  let inFlight = 0;
  let maxObserved = 0;
  const exploreModel = {
    provider: 'fake',
    modelId: 'fast',
    async generate() { throw Error('unexpected'); },
    async *stream() {
      inFlight++;
      maxObserved = Math.max(maxObserved, inFlight);
      if (inFlight === 2) gate.resolve();
      await gate.promise;
      inFlight--;
      yield { type: 'finish', result: answer('parallel result') };
    },
  };
  const parentModel = fakeModel(
    request(
      call('delegate_task', { description: 'Task 1', prompt: 'Investigate 1', profile: 'explore' }, 'p1'),
      call('delegate_task', { description: 'Task 2', prompt: 'Investigate 2', profile: 'explore' }, 'p2'),
    ),
    answer('Both done.'),
  );

  const agent = await createCodingAgent({
    model: parentModel,
    cwd: dir.cwd,
    subagents: { exploreModel, maxConcurrent: 2 },
  });
  const run = await agent.prompt('Run two explores');
  assert.equal(run.status, 'completed');
  assert.equal(maxObserved, 2);
  await agent.close();
});

test('maxTurns limit returns partial summary with warning instead of failing', async () => {
  await using dir = await fixture({ 'x.ts': 'export const x = 1;\n' });
  const childModel = fakeModel(
    request(call('read_file', { path: 'x.ts' }, 'r1')),
    request(call('list_files', {}, 'l1')),
  );
  const parentModel = fakeModel(
    request(call('delegate_task', {
      description: 'Bounded scan',
      prompt: 'Inspect x.ts',
      profile: 'explore',
      maxTurns: 1,
    }, 'd-lim')),
    answer('Got limited result.'),
  );

  const agent = await createCodingAgent({
    model: parentModel,
    cwd: dir.cwd,
    subagents: { exploreModel: childModel },
  });
  const run = await agent.prompt('Scan with 1 turn');
  assert.equal(run.status, 'completed');
  const toolRes = results(agent);
  assert.equal(toolRes[0].data.ok, true);
  assert.equal(toolRes[0].data.data.status, 'limited');
  assert.match(toolRes[0].data.data.warning, /1-turn limit/);
  await agent.close();
});

test('parent AbortSignal cancels running subagent cleanly and delegate_task without runner reports SUBAGENT_DISABLED', async () => {
  await using dir = await fixture({ 'a.txt': 'a\n' });
  const started = deferred();
  const childModel = {
    provider: 'fake',
    modelId: 'slow',
    async generate() { throw Error('unexpected'); },
    async *stream(input) {
      started.resolve();
      await new Promise((_, reject) => {
        input.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
      yield { type: 'finish', result: answer('never') };
    },
  };
  const parentModel = fakeModel(
    request(call('delegate_task', { description: 'Slow task', prompt: 'Wait forever', profile: 'explore' }, 'd-abort')),
  );
  const controller = new AbortController();
  const agent = await createCodingAgent({
    model: parentModel,
    cwd: dir.cwd,
    subagents: { exploreModel: childModel },
  });
  const runPromise = agent.prompt('Start slow task', { signal: controller.signal });
  await started.promise;
  controller.abort();
  const run = await runPromise;
  assert.equal(run.status, 'cancelled');
  await agent.close();

  // Explicit delegateTaskTool with subagents: false reports SUBAGENT_DISABLED
  const disabledModel = fakeModel(
    request(call('delegate_task', { description: 'Disabled', prompt: 'Hi', profile: 'explore' }, 'd-off')),
    answer('Handled disabled'),
  );
  const disabledAgent = await createCodingAgent({
    model: disabledModel,
    cwd: dir.cwd,
    tools: [delegateTaskTool],
    subagents: false,
  });
  const disabledRun = await disabledAgent.prompt('Try delegating');
  assert.equal(disabledRun.status, 'completed');
  const disabledRes = results(disabledAgent);
  assert.equal(disabledRes[0].data.ok, false);
  assert.equal(disabledRes[0].data.code, 'SUBAGENT_DISABLED');
  await disabledAgent.close();
});
