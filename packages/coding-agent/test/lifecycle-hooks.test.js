import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import {
  createCodingAgent,
  loadHooks,
  matchesHookTool,
  parseHooksConfig,
} from '../dist/index';
import { answer, call, fakeModel, fixture, request, results, scriptCommand, waitFile } from './helpers';

test('matchesHookTool supports wildcards, pipe lists, globs, and regex matchers', () => {
  assert.equal(matchesHookTool(undefined, 'edit_file'), true);
  assert.equal(matchesHookTool('*', 'run_command'), true);
  assert.equal(matchesHookTool('edit_file|create_file', 'edit_file'), true);
  assert.equal(matchesHookTool('edit_file|create_file', 'create_file'), true);
  assert.equal(matchesHookTool('edit_file|create_file', 'read_file'), false);
  assert.equal(matchesHookTool('*_file', 'read_file'), true);
  assert.equal(matchesHookTool('*_file', 'run_command'), false);
  assert.equal(matchesHookTool('/^(edit|create)_/', 'edit_file'), true);
  assert.equal(matchesHookTool('/^(edit|create)_/', 'search'), false);
});

test('parseHooksConfig accepts Claude Code grouped format and flat array format with diagnostics', () => {
  const grouped = parseHooksConfig({
    hooks: {
      PreToolUse: [
        {
          matcher: 'edit_file|create_file',
          hooks: [
            { id: 'protect-env', type: 'command', command: 'node guard.js', timeout: 10, failClosed: true },
          ],
        },
      ],
      PostToolUse: [
        { matcher: '*_file', command: 'bunx prettier --write', timeoutMs: 5000 },
      ],
      Stop: [
        { command: 'echo done' },
      ],
      UnknownEvent: [],
    },
  }, '/tmp/hooks.json', 'user');

  assert.equal(grouped.hooks.length, 3);
  assert.deepEqual(grouped.hooks[0], {
    id: 'protect-env',
    event: 'PreToolUse',
    matcher: 'edit_file|create_file',
    command: 'node guard.js',
    timeoutMs: 10_000,
    failClosed: true,
    source: 'user',
  });
  assert.equal(grouped.hooks[1].event, 'PostToolUse');
  assert.equal(grouped.hooks[1].timeoutMs, 5000);
  assert.equal(grouped.hooks[2].event, 'Stop');
  assert.equal(grouped.diagnostics.length, 1);
  assert.equal(grouped.diagnostics[0].code, 'HOOK_UNKNOWN_EVENT');

  const flat = parseHooksConfig({
    hooks: [
      { event: 'PreToolUse', matcher: 'run_command', command: 'node check.js' },
      { event: 'PreToolUse', matcher: '/[unclosed/', command: 'node bad.js' },
      { event: 'Bogus', command: 'echo hi' },
    ],
  }, '/tmp/flat.json', 'project');

  assert.equal(flat.hooks.length, 1);
  assert.equal(flat.hooks[0].source, 'project');
  assert.deepEqual(flat.diagnostics.map(d => d.code), ['HOOK_INVALID_MATCHER', 'HOOK_INVALID_EVENT']);
});

test('loadHooks loads user and trusted project hooks while skipping untrusted project hooks', async () => {
  await using f = await fixture({
    'user/hooks.json': JSON.stringify({
      hooks: {
        PreToolUse: [{ matcher: 'run_command', command: 'echo user-hook' }],
      },
    }),
    'project/.alphacode/hooks.json': JSON.stringify({
      hooks: {
        PostToolUse: [{ matcher: 'edit_file', command: 'echo project-hook' }],
      },
    }),
  });

  const untrusted = await loadHooks({
    roots: [
      { path: join(f.cwd, 'user/hooks.json'), source: 'user', trusted: true },
      { path: join(f.cwd, 'project/.alphacode/hooks.json'), source: 'project', trusted: false },
    ],
  });
  assert.equal(untrusted.hooks.length, 1);
  assert.equal(untrusted.hooks[0].source, 'user');
  assert.equal(untrusted.diagnostics.length, 1);
  assert.equal(untrusted.diagnostics[0].code, 'HOOK_UNTRUSTED_PROJECT');
  assert.equal(untrusted.sources[1].exists, true);
  assert.equal(untrusted.sources[1].loaded, 0);

  const trusted = await loadHooks({
    roots: [
      { path: join(f.cwd, 'user/hooks.json'), source: 'user', trusted: true },
      { path: join(f.cwd, 'project/.alphacode/hooks.json'), source: 'project', trusted: true },
    ],
  });
  assert.equal(trusted.hooks.length, 2);
  assert.equal(trusted.diagnostics.length, 0);
});

test('PreToolUse exit code 2 blocks before approval prompt and returns HOOK_BLOCKED JSON', async () => {
  await using f = await fixture({
    '.env': 'SECRET=123\n',
    'guard-env.cjs': `
      const fs = require('node:fs');
      const payload = JSON.parse(fs.readFileSync(0, 'utf8'));
      if (payload.toolInput && payload.toolInput.path === '.env') {
        console.error('Editing .env is blocked by policy');
        process.exit(2);
      }
      process.exit(0);
    `,
  });

  const events = [];
  let approvals = 0;
  const model = fakeModel(
    request(call('read_file', { path: '.env' }, 'r1')),
    request(call('edit_file', { path: '.env', oldText: 'SECRET=123', newText: 'SECRET=456' }, 'e1')),
    answer('understood'),
  );

  const agent = await createCodingAgent({
    cwd: f.cwd,
    model,
    approve: () => { approvals++; return 'allow'; },
    lifecycleHooks: {
      hooks: [
        { id: 'protect-env', event: 'PreToolUse', matcher: 'edit_file|create_file', command: scriptCommand('guard-env.cjs') },
      ],
      onHookEvent: event => events.push(event),
    },
  });

  const res = await agent.prompt('update .env');
  assert.equal(res.status, 'completed');
  assert.equal(approvals, 0);
  assert.equal(await f.read('.env'), 'SECRET=123\n');

  const toolResults = results(agent);
  const editRes = toolResults.find(r => r.callId === 'e1');
  assert.equal(editRes.execution, 'denied');
  const blocked = JSON.parse(editRes.content);
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, 'HOOK_BLOCKED');
  assert.equal(blocked.detail.hookId, 'protect-env');
  assert.match(blocked.detail.reason, /Editing \.env is blocked by policy/);

  // Transient [Lifecycle Hooks] note is delivered on the follow-up model call but not persisted in durable history.
  const followupLast = model.inputs[2].messages.at(-1);
  assert.equal(followupLast.role, 'user');
  assert.match(followupLast.content, /\[Lifecycle Hooks\]/);
  assert.equal(agent.state.messages.some(m => typeof m.content === 'string' && m.content.includes('[Lifecycle Hooks]')), false);

  assert.equal(events.length, 1);
  assert.equal(events[0].outcome, 'block');
  assert.equal(events[0].exitCode, 2);
  await agent.close();
});

test('PreToolUse failClosed blocks on unexpected non-zero errors while default mode fails open', async () => {
  await using f = await fixture({
    'note.txt': 'hello\n',
    'crash.cjs': 'console.error("hook crashed"); process.exit(1);',
  });

  const openEvents = [];
  const openAgent = await createCodingAgent({
    cwd: f.cwd,
    model: fakeModel(
      request(call('read_file', { path: 'note.txt' }, 'r1')),
      answer('ok'),
    ),
    lifecycleHooks: {
      hooks: [{ id: 'flaky', event: 'PreToolUse', matcher: 'read_file', command: scriptCommand('crash.cjs') }],
      onHookEvent: event => openEvents.push(event),
    },
  });
  await openAgent.prompt('read note');
  assert.equal(results(openAgent)[0].execution, 'succeeded');
  assert.equal(openEvents[0].outcome, 'error');
  await openAgent.close();

  const closedEvents = [];
  const closedAgent = await createCodingAgent({
    cwd: f.cwd,
    model: fakeModel(
      request(call('read_file', { path: 'note.txt' }, 'r1')),
      answer('blocked'),
    ),
    lifecycleHooks: {
      hooks: [{ id: 'strict', event: 'PreToolUse', matcher: 'read_file', command: scriptCommand('crash.cjs'), failClosed: true }],
      onHookEvent: event => closedEvents.push(event),
    },
  });
  await closedAgent.prompt('read note');
  const blockedRes = results(closedAgent)[0];
  assert.equal(blockedRes.execution, 'denied');
  assert.equal(JSON.parse(blockedRes.content).code, 'HOOK_BLOCKED');
  assert.equal(closedEvents[0].outcome, 'error');
  await closedAgent.close();
});

test('PostToolUse injects feedback into JSON tool results and Stop fires on run.end', async () => {
  await using f = await fixture({
    'app.ts': 'export const a = 1;\n',
    'post-lint.cjs': `
      const fs = require('node:fs');
      const payload = JSON.parse(fs.readFileSync(0, 'utf8'));
      const filePath = payload.toolInput && payload.toolInput.path ? payload.toolInput.path : 'unknown';
      process.stdout.write(JSON.stringify({ additionalContext: 'Formatted ' + filePath }));
    `,
    'on-stop.cjs': `
      const fs = require('node:fs');
      const payload = JSON.parse(fs.readFileSync(0, 'utf8'));
      fs.writeFileSync('stop-marker.json', JSON.stringify(payload));
    `,
  });

  const events = [];
  const model = fakeModel(
    request(call('read_file', { path: 'app.ts' }, 'r1')),
    request(call('edit_file', { path: 'app.ts', oldText: 'a = 1', newText: 'a = 2' }, 'e1')),
    answer('edited'),
  );

  const agent = await createCodingAgent({
    cwd: f.cwd,
    model,
    lifecycleHooks: {
      hooks: [
        { id: 'auto-format', event: 'PostToolUse', matcher: 'edit_file', command: scriptCommand('post-lint.cjs') },
        { id: 'notify-stop', event: 'Stop', command: scriptCommand('on-stop.cjs') },
      ],
      onHookEvent: event => events.push(event),
    },
  });

  const res = await agent.prompt('bump a');
  assert.equal(res.status, 'completed');

  const editResult = results(agent).find(r => r.callId === 'e1');
  assert.equal(editResult.execution, 'succeeded');
  const parsed = JSON.parse(editResult.content);
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.hookFeedback, ['[auto-format] Formatted app.ts']);

  const stopRaw = await waitFile(join(f.cwd, 'stop-marker.json'));
  const stopPayload = JSON.parse(stopRaw);
  assert.equal(stopPayload.event, 'Stop');
  assert.equal(stopPayload.status, 'completed');
  assert.ok(events.some(e => e.event === 'PostToolUse' && e.outcome === 'feedback'));
  await agent.close();
});
