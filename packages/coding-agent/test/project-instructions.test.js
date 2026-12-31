import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import {
  createCodingAgent,
  extractImportTargets,
  inspectProjectInstructions,
  matchesRulePaths,
  parseRuleMarkdown,
} from '../dist/index';
import { answer, call, fakeModel, fixture, request } from './helpers';

test('extractImportTargets ignores fenced code blocks and package scopes while matching doc imports', () => {
  const md = [
    '# Project',
    '@docs/architecture.md',
    '@./guides/testing.txt',
    '@alpha/adk',
    'Contact dev@example.com',
    '```markdown',
    '@docs/inside-fence.md',
    '```',
    '~~~',
    '@docs/inside-tilde.md',
    '~~~',
    '@nested/sub/guide.mdx',
  ].join('\n');
  assert.deepEqual(extractImportTargets(md), [
    'docs/architecture.md',
    './guides/testing.txt',
    'nested/sub/guide.mdx',
  ]);
});

test('parseRuleMarkdown handles optional frontmatter, paths/globs aliases, and rejects malformed YAML', () => {
  const plain = parseRuleMarkdown('# Plain rule\nAlways write tests.');
  assert.equal(plain.ok, true);
  assert.equal(plain.paths, undefined);
  assert.equal(plain.content, '# Plain rule\nAlways write tests.');

  const scoped = parseRuleMarkdown([
    '---',
    'description: React UI rules',
    'paths:',
    '  - apps/web/**/*.tsx',
    '  - "*.css"',
    '---',
    'Use semantic buttons.',
  ].join('\n'));
  assert.equal(scoped.ok, true);
  assert.equal(scoped.description, 'React UI rules');
  assert.deepEqual(scoped.paths, ['apps/web/**/*.tsx', '*.css']);
  assert.equal(scoped.content, 'Use semantic buttons.');

  const globsAlias = parseRuleMarkdown('---\nglobs: packages/adk/**\n---\nKeep core minimal.');
  assert.equal(globsAlias.ok, true);
  assert.deepEqual(globsAlias.paths, ['packages/adk/**']);

  const invalid = parseRuleMarkdown('---\npaths: [123]\n---\nBody');
  assert.equal(invalid.ok, false);

  const aliasAttack = parseRuleMarkdown('---\na: &x [1]\nb: *x\n---\nBody');
  assert.equal(aliasAttack.ok, false);

  assert.equal(matchesRulePaths('apps/web/src/Button.tsx', ['apps/web/**/*.tsx']), true);
  assert.equal(matchesRulePaths('apps/web/src/styles.css', ['*.css']), true);
  assert.equal(matchesRulePaths('packages/core/index.ts', ['apps/web/**/*.tsx']), false);
});

test('CLAUDE.md fallback, AGENTS.local.md override, @import expansion, cycle & escape diagnostics', async () => {
  await using f = await fixture({
    'CLAUDE.md': [
      'Root fallback instruction.',
      '@docs/arch.md',
      '@docs/missing.md',
      '@../outside.md',
    ].join('\n'),
    'AGENTS.local.md': 'Personal local override: prefer concise diffs.',
    'docs/arch.md': 'Architecture doc.\n@./cycle-a.md',
    'docs/cycle-a.md': 'Cycle A content.\n@./arch.md',
  });

  const snapshots = [];
  const model = fakeModel(answer());
  const agent = await createCodingAgent({
    model,
    cwd: f.cwd,
    fileAccess: 'host',
    projectInstructions: {
      onSnapshot: snap => snapshots.push(snap),
    },
  });

  await agent.prompt('hello');
  const injected = model.inputs[0].messages[1].content;
  assert.match(injected, /Project instructions from CLAUDE\.md/);
  assert.match(injected, /Architecture doc/);
  assert.match(injected, /Cycle A content/);
  assert.match(injected, /Personal local override: prefer concise diffs/);
  // Never persisted into canonical session history.
  assert.equal(agent.state.messages.some(m => m.content?.includes('Root fallback instruction')), false);

  const snap = snapshots.at(-1);
  assert.ok(snap);
  assert.deepEqual(
    snap.sources.map(s => `${s.kind}:${s.path}`),
    ['root:CLAUDE.md', 'import:docs/arch.md', 'import:docs/cycle-a.md', 'local:AGENTS.local.md'],
  );
  const codes = snap.diagnostics.map(d => d.code).sort();
  assert.deepEqual(codes, ['IMPORT_CYCLE', 'IMPORT_NOT_FOUND', 'IMPORT_OUTSIDE_WORKSPACE']);
  await agent.close();
});

test('path-scoped rules and nested AGENTS.md activate lazily on succeeded tool calls without mutating static prefix', async () => {
  await using f = await fixture({
    'AGENTS.md': 'Root rule: run bun test.',
    '.alphacode/rules/always.md': 'Always rule: keep functions pure.',
    '.alphacode/rules/web.md': [
      '---',
      'description: Web UI rule',
      'paths:',
      '  - apps/web/**',
      '---',
      'Web rule: use accessible native buttons.',
    ].join('\n'),
    '.agents/rules/bad.md': '---\npaths: 42\n---\nBroken rule',
    'apps/web/AGENTS.md': 'Nested web AGENTS: run vitest for web tests.',
    'apps/web/src/button.tsx': 'export const Button = () => null;\n',
    'packages/core/index.ts': 'export const core = 1;\n',
  });

  const snapshots = [];
  const model = fakeModel(
    request(call('read_file', { path: 'packages/core/index.ts' })),
    request(call('read_file', { path: 'apps/web/src/button.tsx' })),
    answer('done'),
  );
  const agent = await createCodingAgent({
    model,
    cwd: f.cwd,
    projectInstructions: {
      onSnapshot: snap => snapshots.push(snap),
    },
  });

  const res = await agent.prompt('inspect files');
  assert.equal(res.status, 'completed');

  // Turn 1: only static root + always-active rule; web rule & nested AGENTS.md are NOT yet injected.
  const turn1Msgs = model.inputs[0].messages;
  const staticPrefixTurn1 = turn1Msgs[1].content;
  assert.match(staticPrefixTurn1, /Root rule: run bun test/);
  assert.match(staticPrefixTurn1, /Always rule: keep functions pure/);
  assert.equal(turn1Msgs.some(m => m.content?.includes('Web rule: use accessible native buttons')), false);
  assert.equal(turn1Msgs.some(m => m.content?.includes('Nested web AGENTS')), false);

  // Turn 2 (after reading packages/core/index.ts): still no web rule.
  const turn2Msgs = model.inputs[1].messages;
  assert.equal(turn2Msgs[1].content, staticPrefixTurn1); // Static prefix identical -> prompt cache preserved!
  assert.equal(turn2Msgs.some(m => m.content?.includes('Web rule: use accessible native buttons')), false);

  // Turn 3 (after reading apps/web/src/button.tsx): static prefix STILL identical, dynamic message appended at tail!
  const turn3Msgs = model.inputs[2].messages;
  assert.equal(turn3Msgs[1].content, staticPrefixTurn1);
  const tailMsg = turn3Msgs.at(-1).content;
  assert.match(tailMsg, /Web rule: use accessible native buttons/);
  assert.match(tailMsg, /Nested web AGENTS: run vitest for web tests/);

  // Snapshot reports both dormant -> active transitions and malformed rule diagnostic.
  const finalSnap = snapshots.at(-1);
  assert.ok(finalSnap);
  const webRule = finalSnap.sources.find(s => s.path === '.alphacode/rules/web.md');
  assert.equal(webRule?.active, true);
  assert.equal(webRule?.activatedBy, 'apps/web/src/button.tsx');
  const nestedWeb = finalSnap.sources.find(s => s.path === 'apps/web/AGENTS.md');
  assert.equal(nestedWeb?.kind, 'nested');
  assert.equal(nestedWeb?.active, true);
  assert.equal(finalSnap.diagnostics.some(d => d.code === 'RULE_INVALID_FRONTMATTER'), true);
  await agent.close();
});

test('denied tool calls never activate nested instructions and host absolute paths normalize cleanly', async () => {
  await using f = await fixture({
    'AGENTS.md': 'Root.',
    'secret/AGENTS.md': 'Secret nested rule.',
    'secret/data.txt': 'classified',
    'public/AGENTS.md': 'Public nested rule.',
    'public/info.txt': 'hello',
  });

  const model = fakeModel(
    request(call('read_file', { path: 'secret/data.txt' })),
    request(call('read_file', { path: join(f.cwd, 'public', 'info.txt') })),
    answer('ok'),
  );
  const agent = await createCodingAgent({
    model,
    cwd: f.cwd,
    fileAccess: 'host',
    policy: {
      decide: action => (action.preview.type === 'path' && action.preview.path.includes('secret') ? 'deny' : 'allow'),
    },
  });

  await agent.prompt('check');
  // Turn 2 after denied secret read must NOT contain secret nested instructions.
  assert.equal(model.inputs[1].messages.some(m => m.content?.includes('Secret nested rule')), false);
  // Turn 3 after allowed absolute host path read MUST activate public/AGENTS.md.
  assert.equal(model.inputs[2].messages.some(m => m.content?.includes('Public nested rule')), true);
  await agent.close();

  // Standalone inspectProjectInstructions works read-only without launching an agent.
  const inspected = await inspectProjectInstructions({ cwd: f.cwd });
  assert.equal(inspected.sources.some(s => s.path === 'AGENTS.md' && s.kind === 'root'), true);
});

test('dynamic scoped instructions stay anchored at their activation turn for prompt-cache stability across subsequent turns', async () => {
  await using f = await fixture({
    'AGENTS.md': 'Root rule.',
    'apps/web/AGENTS.md': 'Nested web AGENTS rule.',
    'apps/web/src/button.tsx': 'export const Button = () => null;\n',
    'packages/api/AGENTS.md': 'Nested api AGENTS rule.',
    'packages/api/src/index.ts': 'export const api = 1;\n',
    'packages/core/index.ts': 'export const core = 1;\n',
  });

  const model = fakeModel(
    request(call('read_file', { path: 'apps/web/src/button.tsx' })),
    request(call('read_file', { path: 'packages/core/index.ts' })),
    request(call('read_file', { path: 'packages/api/src/index.ts' })),
    request(call('read_file', { path: 'packages/core/index.ts' })),
    answer('done'),
  );
  const agent = await createCodingAgent({ model, cwd: f.cwd });
  const res = await agent.prompt('inspect workspace');
  assert.equal(res.status, 'completed');

  const turn2 = model.inputs[1].messages;
  const turn3 = model.inputs[2].messages;
  const turn4 = model.inputs[3].messages;
  const turn5 = model.inputs[4].messages;

  // Turn 2 introduces web scoped rule at the end of turn 1's tool batch.
  assert.match(turn2.at(-1).content, /Nested web AGENTS rule/);

  // Turn 3 must preserve the ENTIRE Turn 2 message prefix byte-identically (web rule did not shift to tail).
  assert.deepEqual(turn3.slice(0, turn2.length), turn2);
  assert.equal(turn3.at(-1).content.includes('Nested web AGENTS rule'), false);

  // Turn 4 preserves the ENTIRE Turn 3 prefix and anchors only the newly activated api rule at turn 3's tool batch.
  assert.deepEqual(turn4.slice(0, turn3.length), turn3);
  assert.match(turn4.at(-1).content, /Nested api AGENTS rule/);
  assert.equal(turn4.at(-1).content.includes('Nested web AGENTS rule'), false);

  // Turn 5 preserves the ENTIRE Turn 4 prefix byte-identically.
  assert.deepEqual(turn5.slice(0, turn4.length), turn4);

  await agent.close();
});

test('parallel tool calls anchor combined dynamic instructions after the complete tool batch', async () => {
  await using f = await fixture({
    'AGENTS.md': 'Root rule.',
    'apps/web/AGENTS.md': 'Parallel web rule.',
    'apps/web/a.ts': 'export const a = 1;\n',
    'packages/api/AGENTS.md': 'Parallel api rule.',
    'packages/api/b.ts': 'export const b = 2;\n',
    'packages/core/c.ts': 'export const c = 3;\n',
  });

  const model = fakeModel(
    request(
      call('read_file', { path: 'apps/web/a.ts' }, 'c1'),
      call('read_file', { path: 'packages/api/b.ts' }, 'c2'),
    ),
    request(call('read_file', { path: 'packages/core/c.ts' }, 'c3')),
    answer('done'),
  );
  const agent = await createCodingAgent({ model, cwd: f.cwd });
  const res = await agent.prompt('read parallel');
  assert.equal(res.status, 'completed');

  const turn2 = model.inputs[1].messages;
  const turn3 = model.inputs[2].messages;

  // Both parallel tool results come immediately before the single anchored scoped-instructions message.
  assert.equal(turn2.at(-3).role, 'tool');
  assert.equal(turn2.at(-2).role, 'tool');
  assert.equal(turn2.at(-1).role, 'user');
  assert.match(turn2.at(-1).content, /Parallel web rule/);
  assert.match(turn2.at(-1).content, /Parallel api rule/);

  // Turn 3 preserves the entire Turn 2 prefix byte-identically.
  assert.deepEqual(turn3.slice(0, turn2.length), turn2);

  await agent.close();
});
