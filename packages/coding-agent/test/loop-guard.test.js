import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { createCodingAgent, createLoopGuardPlugin } from '../dist/index';
import { answer, call, request, fakeModel, results, fixture, scriptCommand } from './helpers';

test('repeated identical failing edits trigger transient pivot nudge then hard circuit-breaker block', async () => {
  await using f = await fixture({ 'a.ts': 'export const value = 1;\n' });
  const interventions = [];
  const model = fakeModel(
    request(call('read_file', { path: 'a.ts' }, 'r1')),
    request(call('edit_file', { path: 'a.ts', oldText: 'missing', newText: 'x' }, 'e1')),
    request(call('edit_file', { path: 'a.ts', oldText: 'missing', newText: 'x' }, 'e2')),
    request(call('edit_file', { path: 'a.ts', oldText: 'missing', newText: 'x' }, 'e3')),
    request(call('edit_file', { path: 'a.ts', oldText: 'missing', newText: 'x' }, 'e4')),
    answer('pivoted'),
  );
  const agent = await createCodingAgent({
    cwd: f.cwd,
    model,
    loopGuard: { onIntervention: event => interventions.push(event) },
  });
  const res = await agent.prompt('fix a.ts');
  assert.equal(res.status, 'completed');
  assert.equal(res.text, 'pivoted');

  // After 2nd identical TEXT_NOT_FOUND failure, 4th model input (index 3) receives a transient pivot nudge.
  const nudgeInput = model.inputs[3].messages.at(-1);
  assert.equal(nudgeInput.role, 'user');
  assert.match(nudgeInput.content, /\[Harness Loop Guard\]/);
  assert.match(nudgeInput.content, /TEXT_NOT_FOUND/);
  assert.match(nudgeInput.content, /read_file/);

  // 4th attempt (e4, after 3 prior identical failures) is hard-blocked by authorizeTool + mapped to LOOP_GUARD_BLOCKED JSON.
  const toolResults = results(agent);
  const e4 = toolResults.find(r => r.callId === 'e4');
  assert.equal(e4.execution, 'denied');
  const blockedPayload = JSON.parse(e4.content);
  assert.equal(blockedPayload.ok, false);
  assert.equal(blockedPayload.code, 'LOOP_GUARD_BLOCKED');
  assert.equal(blockedPayload.detail.tool, 'edit_file');
  assert.equal(blockedPayload.detail.repeatCount, 3);
  assert.equal(blockedPayload.detail.lastErrorCode, 'TEXT_NOT_FOUND');

  // Transient loop-guard messages are never persisted into durable agent history.
  assert.equal(agent.state.messages.some(m => typeof m.content === 'string' && m.content.includes('[Harness Loop Guard]')), false);

  assert.deepEqual(interventions.map(i => i.kind), [
    'repeated_call_nudge',
    'repeated_call_nudge',
    'repeated_call_blocked',
  ]);
  await agent.close();
});

test('TDD loop (edit between failing test commands) is not falsely blocked while blind retries are blocked', async () => {
  await using f = await fixture({
    'app.ts': 'export const v = 0;\n',
    'fail.cjs': 'console.error("test failed"); process.exit(1);',
  });
  const cmd = scriptCommand('fail.cjs');
  let approvals = 0;
  const interventions = [];
  const model = fakeModel(
    request(call('read_file', { path: 'app.ts' }, 'r1')),
    // Legitimate TDD cycle: run test -> edit -> run test -> edit -> run test -> edit -> run test (all allowed)
    request(call('run_command', { command: cmd, description: 'Run test attempt 1' }, 'c1')),
    request(call('edit_file', { path: 'app.ts', oldText: 'v = 0', newText: 'v = 1' }, 'e1')),
    request(call('run_command', { command: cmd, description: 'Run test attempt 2' }, 'c2')),
    request(call('edit_file', { path: 'app.ts', oldText: 'v = 1', newText: 'v = 2' }, 'e2')),
    request(call('run_command', { command: cmd, description: 'Run test attempt 3' }, 'c3')),
    request(call('edit_file', { path: 'app.ts', oldText: 'v = 2', newText: 'v = 3' }, 'e3')),
    request(call('run_command', { command: cmd, description: 'Run test attempt 4' }, 'c4')),
    // Now blind retries with ZERO edits in between (even with different display descriptions!)
    request(call('run_command', { command: cmd, description: 'Retry without changes 1' }, 'c5')),
    request(call('run_command', { command: cmd, description: 'Retry without changes 2' }, 'c6')),
    request(call('run_command', { command: cmd, description: 'Should be blocked before approval' }, 'c7')),
    answer('stopped retrying'),
  );
  const agent = await createCodingAgent({
    cwd: f.cwd,
    model,
    approve: () => { approvals++; return 'allow'; },
    loopGuard: { onIntervention: event => interventions.push(event) },
  });
  assert.equal((await agent.prompt('tdd loop')).status, 'completed');

  const byId = new Map(results(agent).map(r => [r.callId, r]));
  // All 4 TDD test runs executed normally (COMMAND_EXIT_NONZERO, never blocked).
  for (const id of ['c1', 'c2', 'c3', 'c4', 'c5', 'c6']) {
    assert.equal(byId.get(id).execution, 'succeeded');
    assert.equal(byId.get(id).data.code, 'COMMAND_EXIT_NONZERO');
  }
  // c7 is the 4th identical failing run_command in the same mutationEpoch -> blocked BEFORE approval prompt!
  assert.equal(byId.get('c7').execution, 'denied');
  assert.equal(JSON.parse(byId.get('c7').content).code, 'LOOP_GUARD_BLOCKED');
  assert.equal(approvals, 6);
  assert.equal(interventions.some(i => i.kind === 'repeated_call_blocked' && i.toolName === 'run_command'), true);
  await agent.close();
});

test('consecutive distinct tool failures trigger error_streak_nudge and reset after a successful call', async () => {
  await using f = await fixture({ 'a.ts': 'const a = 1;\n' });
  const interventions = [];
  const model = fakeModel(
    request(call('read_file', { path: 'missing-1.ts' }, 'r1')),
    request(call('read_file', { path: 'missing-2.ts' }, 'r2')),
    request(call('read_file', { path: 'missing-3.ts' }, 'r3')),
    request(call('read_file', { path: 'a.ts' }, 'r4')),
    request(call('read_file', { path: 'missing-4.ts' }, 'r5')),
    answer('recovered'),
  );
  const agent = await createCodingAgent({
    cwd: f.cwd,
    model,
    loopGuard: { onIntervention: event => interventions.push(event) },
  });
  assert.equal((await agent.prompt('recover')).status, 'completed');

  // After 3 distinct consecutive failures, next turn gets an error-streak recovery nudge.
  assert.equal(interventions.length, 1);
  assert.equal(interventions[0].kind, 'error_streak_nudge');
  assert.equal(interventions[0].errorStreak, 3);
  const nudgeMsg = model.inputs[3].messages.at(-1);
  assert.match(nudgeMsg.content, /3 consecutive tool calls have failed/);

  // After r4 succeeds, error streak resets so single r5 failure does not re-trigger.
  assert.equal(model.inputs[5].messages.at(-1).role, 'tool');
  await agent.close();
});

test('repeated denied actions are blocked before re-prompting user approval', async () => {
  await using f = await fixture();
  let prompts = 0;
  const model = fakeModel(
    request(call('run_command', { command: 'echo hi' }, 'c1')),
    request(call('run_command', { command: 'echo hi' }, 'c2')),
    request(call('run_command', { command: 'echo hi' }, 'c3')),
    answer('explained blocker'),
  );
  const agent = await createCodingAgent({
    cwd: f.cwd,
    model,
    approve: () => { prompts++; return 'deny'; },
    loopGuard: { nudgeRepeatThreshold: 1, blockRepeatThreshold: 2 },
  });
  assert.equal((await agent.prompt('run')).status, 'completed');
  // c1 & c2 prompted and denied; c3 is blocked directly by loop guard without prompting a 3rd time.
  assert.equal(prompts, 2);
  const c3 = results(agent).find(r => r.callId === 'c3');
  assert.equal(c3.execution, 'denied');
  assert.equal(JSON.parse(c3.content).code, 'LOOP_GUARD_BLOCKED');
  await agent.close();
});

test('turn-budget meter injects wrap-up awareness near maxModelCalls without polluting history', async () => {
  await using f = await fixture({ 'a.ts': 'hello\n' });
  const interventions = [];
  const model = fakeModel(
    request(call('read_file', { path: 'a.ts' }, 'r1')),
    request(call('read_file', { path: 'a.ts' }, 'r2')),
    request(call('read_file', { path: 'a.ts' }, 'r3')),
    request(call('read_file', { path: 'a.ts' }, 'r4')),
    answer('wrapped up cleanly'),
  );
  const agent = await createCodingAgent({
    cwd: f.cwd,
    model,
    limits: { maxModelCalls: 5 },
    loopGuard: { onIntervention: event => interventions.push(event) },
  });
  assert.equal((await agent.prompt('work')).status, 'completed');

  // On turn 5 (4 of 5 calls already started -> 1 remaining), final-turn budget warning is injected.
  assert.equal(interventions.some(i => i.kind === 'budget_warning' && i.modelCallsUsed === 4 && i.maxModelCalls === 5), true);
  const finalInputMsg = model.inputs[4].messages.at(-1);
  assert.equal(finalInputMsg.role, 'user');
  assert.match(finalInputMsg.content, /Model turn budget nearly exhausted/);
  assert.equal(agent.state.messages.some(m => typeof m.content === 'string' && m.content.includes('Model turn budget')), false);
  await agent.close();
});

test('loopGuard can be disabled, resets cleanly across runs, and swallows observer exceptions', async () => {
  await using f = await fixture({ 'a.ts': 'hello\n' });
  // 1. Disabled via loopGuard: false
  const disabledModel = fakeModel(
    request(call('edit_file', { path: 'a.ts', oldText: 'missing', newText: 'x' }, 'e1')),
    request(call('edit_file', { path: 'a.ts', oldText: 'missing', newText: 'x' }, 'e2')),
    request(call('edit_file', { path: 'a.ts', oldText: 'missing', newText: 'x' }, 'e3')),
    request(call('edit_file', { path: 'a.ts', oldText: 'missing', newText: 'x' }, 'e4')),
    answer('done'),
  );
  const disabledAgent = await createCodingAgent({ cwd: f.cwd, model: disabledModel, loopGuard: false });
  assert.equal((await disabledAgent.prompt('disabled')).status, 'completed');
  assert.equal(results(disabledAgent).find(r => r.callId === 'e4').data.code, 'FILE_NOT_READ');
  assert.equal(disabledModel.inputs.some(inp => inp.messages.some(m => typeof m.content === 'string' && m.content.includes('[Harness Loop Guard]'))), false);
  await disabledAgent.close();

  // 2. Resets across runs + observer errors are swallowed
  const resetModel = fakeModel(
    request(call('edit_file', { path: 'a.ts', oldText: 'missing', newText: 'x' }, 'r1e1')),
    request(call('edit_file', { path: 'a.ts', oldText: 'missing', newText: 'x' }, 'r1e2')),
    answer('run 1 done'),
    request(call('edit_file', { path: 'a.ts', oldText: 'missing', newText: 'x' }, 'r2e1')),
    answer('run 2 done'),
  );
  const resetAgent = await createCodingAgent({
    cwd: f.cwd,
    model: resetModel,
    loopGuard: {
      nudgeRepeatThreshold: 2,
      blockRepeatThreshold: 2,
      onIntervention() { throw new Error('observer failure'); },
    },
  });
  assert.equal((await resetAgent.prompt('run 1')).status, 'completed');
  assert.equal((await resetAgent.prompt('run 2')).status, 'completed');
  // In run 2, r2e1 is the 1st failure in that fresh run, so it must NOT be blocked by run 1's count.
  const r2e1 = results(resetAgent).find(r => r.callId === 'r2e1');
  assert.equal(r2e1.execution, 'succeeded');
  assert.equal(r2e1.data.code, 'FILE_NOT_READ');
  await resetAgent.close();

  // 3. Invalid options rejected eagerly
  assert.throws(() => createLoopGuardPlugin({ nudgeRepeatThreshold: 3, blockRepeatThreshold: 2 }), { code: 'INVALID_LOOP_GUARD_BLOCK_THRESHOLD' });
  assert.throws(() => createLoopGuardPlugin({ budgetWarningRatio: 1 }), { code: 'INVALID_LOOP_GUARD_BUDGET_RATIO' });
});
