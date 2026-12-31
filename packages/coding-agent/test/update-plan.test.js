import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { createCodingAgent, readFileTool, updatePlanTool } from '../dist/index';
import { answer, call, fakeModel, fixture, request, results } from './helpers';

test('update_plan creates, updates, warns on multiple in_progress, emits events, and clears plan', async () => {
  await using workspace = await fixture({});
  const events = [];
  const model = fakeModel(
    request(call('update_plan', {
      explanation: 'Initial breakdown',
      plan: [
        { step: 'Inspect codebase', status: 'completed' },
        { step: 'Implement feature', status: 'in_progress' },
        { step: 'Run verification', status: 'pending' },
      ],
    }, 'p1')),
    request(call('update_plan', {
      plan: [
        { id: 'dup', step: 'Task A', status: 'in_progress' },
        { id: 'dup', step: 'Task B', status: 'in_progress' },
      ],
    }, 'p2')),
    request(call('update_plan', { plan: [] }, 'p3')),
    answer('All done.'),
  );

  const agent = await createCodingAgent({
    model,
    cwd: workspace.cwd,
    shell: false,
    tools: [updatePlanTool],
    onEvent: event => events.push(event),
  });
  const res = await agent.prompt('Build the feature');
  await agent.close();

  assert.equal(res.status, 'completed');
  assert.equal(events.length, 3);
  assert.equal(events[0].type, 'plan.updated');
  assert.equal(events[0].plan.explanation, 'Initial breakdown');
  assert.equal(events[0].plan.items.length, 3);
  assert.equal(events[0].plan.items[0].id, 'step-1');
  assert.equal(events[0].plan.items[1].status, 'in_progress');

  assert.equal(events[1].plan.items[0].id, 'dup');
  assert.equal(events[1].plan.items[1].id, 'dup-2');

  assert.equal(events[2].plan.items.length, 0);

  const toolResults = results(agent).map(entry => entry.data);
  assert.equal(toolResults[0].ok, true);
  assert.equal(toolResults[0].data.summary, '1/3 completed · In progress: Implement feature');
  assert.equal(toolResults[0].data.warning, undefined);

  assert.equal(toolResults[1].ok, true);
  assert.match(toolResults[1].data.warning, /at most one/i);

  assert.equal(toolResults[2].ok, true);
  assert.equal(toolResults[2].data.cleared, true);
  assert.equal(toolResults[2].data.summary, 'Plan cleared.');
});

test('initialPlan injects compaction/restore reminder only when no update_plan call is visible', async () => {
  await using workspace = await fixture({});
  const model = fakeModel(
    request(call('update_plan', {
      plan: [
        { id: 'a', step: 'Inspect', status: 'completed' },
        { id: 'b', step: 'Verify', status: 'completed' },
      ],
    }, 'p1')),
    answer('Finished.'),
  );

  const agent = await createCodingAgent({
    model,
    cwd: workspace.cwd,
    shell: false,
    tools: [updatePlanTool],
    initialPlan: {
      explanation: 'Resumed work',
      items: [
        { id: 'a', step: 'Inspect', status: 'completed' },
        { id: 'b', step: 'Verify', status: 'in_progress' },
      ],
      updatedAt: '2026-12-10T05:00:00.000Z',
    },
  });
  await agent.prompt('Continue');
  await agent.close();

  const firstTurnTexts = model.inputs[0].messages.map(m => typeof m.content === 'string' ? m.content : '').join('\n');
  assert.match(firstTurnTexts, /\[Active Task Plan\]/);
  assert.match(firstTurnTexts, /\[in_progress\] Verify/);

  const secondTurnTexts = model.inputs[1].messages.map(m => typeof m.content === 'string' ? m.content : '').join('\n');
  assert.equal(secondTurnTexts.includes('[Active Task Plan]'), false);

  const persisted = agent.state.messages.map(m => m.role === 'user' ? m.content : '').join('\n');
  assert.equal(persisted.includes('[Active Task Plan]'), false);
});

test('initialPlan reminder keeps a stable prefix position across multiple turns before update_plan is called', async () => {
  await using workspace = await fixture({
    'a.txt': 'alpha',
    'b.txt': 'beta',
  });
  const model = fakeModel(
    request(call('read_file', { path: 'a.txt' }, 'r1')),
    request(call('read_file', { path: 'b.txt' }, 'r2')),
    request(call('update_plan', {
      plan: [
        { id: 'a', step: 'Inspect', status: 'completed' },
        { id: 'b', step: 'Verify', status: 'completed' },
      ],
    }, 'p1')),
    answer('All verified.'),
  );

  const agent = await createCodingAgent({
    model,
    cwd: workspace.cwd,
    shell: false,
    tools: [readFileTool, updatePlanTool],
    initialPlan: {
      explanation: 'Resumed checklist',
      items: [
        { id: 'a', step: 'Inspect', status: 'completed' },
        { id: 'b', step: 'Verify', status: 'in_progress' },
      ],
      updatedAt: '2026-12-10T05:00:00.000Z',
    },
  });
  const res = await agent.prompt('Continue verifying');
  await agent.close();

  assert.equal(res.status, 'completed');
  const turn1 = model.inputs[0].messages;
  const turn2 = model.inputs[1].messages;
  const turn3 = model.inputs[2].messages;
  const turn4 = model.inputs[3].messages;

  // Reminder is present on Turn 1 and stays in the exact same prefix position on Turn 2 & Turn 3 (no tail-shifting).
  assert.equal(turn1.some(m => typeof m.content === 'string' && m.content.includes('[Active Task Plan]')), true);
  assert.deepEqual(turn2.slice(0, turn1.length), turn1);
  assert.deepEqual(turn3.slice(0, turn2.length), turn2);

  // Once update_plan is called in visible history, the reminder is no longer injected.
  assert.equal(turn4.some(m => typeof m.content === 'string' && m.content.includes('[Active Task Plan]')), false);
});
