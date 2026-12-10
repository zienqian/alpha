import { test } from 'bun:test';
import assert from 'node:assert/strict';
import {
  applyEditOperations,
  createCodingAgent,
  editFileTool,
  findNearestEditMatches,
  formatUnifiedDiff,
} from '../dist/index';
import { answer, call, fakeModel, fixture, request, results } from './helpers';

test('editFileTool schema remains strict object and rejects invalid input combinations', async () => {
  const signal = new AbortController().signal;
  assert.equal(editFileTool.info.inputSchema.type, 'object');
  assert.equal(editFileTool.info.inputSchema.additionalProperties, false);

  await editFileTool.prepare({ path: 'a.ts', oldText: 'a', newText: 'b' }, signal);
  await editFileTool.prepare({ path: 'a.ts', edits: [{ oldText: 'a', newText: 'b' }] }, signal);

  // Neither single nor edits
  await assert.rejects(editFileTool.prepare({ path: 'a.ts' }, signal), { code: 'TOOL_INPUT_INVALID' });
  // Missing newText
  await assert.rejects(editFileTool.prepare({ path: 'a.ts', oldText: 'a' }, signal), { code: 'TOOL_INPUT_INVALID' });
  // Mixing single and edits
  await assert.rejects(
    editFileTool.prepare({ path: 'a.ts', oldText: 'a', newText: 'b', edits: [{ oldText: 'c', newText: 'd' }] }, signal),
    { code: 'TOOL_INPUT_INVALID' },
  );
  // Empty edits array
  await assert.rejects(editFileTool.prepare({ path: 'a.ts', edits: [] }, signal), { code: 'TOOL_INPUT_INVALID' });
});

test('cascading matcher recovers trailing whitespace and indentation drift while preserving file formatting', () => {
  // Trailing whitespace drift across newline (line-trimmed)
  const trailingFile = 'const a = 1;   \nconst b = 2;\n';
  const trimmed = applyEditOperations(trailingFile, [{
    oldText: 'const a = 1;\nconst b = 2;',
    newText: 'const a = 42;\nconst b = 2;',
  }]);
  assert.equal(trimmed.strategy, 'line-trimmed');
  assert.equal(trimmed.content, 'const a = 42;\nconst b = 2;\n');

  // Indentation drift (indent-flexible) preserves the file's 4-space base indent and CRLF
  const indentedFile = 'class Demo {\r\n    compute(x: number) {\r\n        return x + 1;\r\n    }\r\n}\r\n';
  const reindented = applyEditOperations(indentedFile, [{
    oldText: '  compute(x: number) {\n      return x + 1;\n  }',
    newText: '  compute(x: number) {\n      const next = x * 2;\n      return next + 1;\n  }',
  }]);
  assert.equal(reindented.strategy, 'indent-flexible');
  assert.equal(
    reindented.content,
    'class Demo {\r\n    compute(x: number) {\r\n        const next = x * 2;\r\n        return next + 1;\r\n    }\r\n}\r\n',
  );
});

test('cascading matcher never silently edits ambiguous matches and reports exact lineNumbers', () => {
  const file = [
    'function one() {',
    '    const temp = get();',
    '    return temp;',
    '}',
    'function two() {',
    '  const temp = get();',
    '  return temp;',
    '}',
  ].join('\n');

  assert.throws(
    () => applyEditOperations(file, [{ oldText: '      const temp = get();\n      return temp;', newText: '      return next();' }]),
    (err) => {
      assert.equal(err.code, 'TEXT_NOT_UNIQUE');
      assert.equal(err.detail.matchCount, 2);
      assert.deepEqual(err.detail.lineNumbers, [2, 6]);
      assert.match(err.detail.hint, /replaceAll/);
      return true;
    },
  );

  // replaceAll: true works cleanly across differently-indented matches while preserving each match's indent
  const replaced = applyEditOperations(file, [{
    oldText: '      const temp = get();\n      return temp;',
    newText: '      return next();',
    replaceAll: true,
  }]);
  assert.equal(replaced.totalReplacements, 2);
  assert.equal(replaced.strategy, 'indent-flexible');
  assert.equal(replaced.content, [
    'function one() {',
    '    return next();',
    '}',
    'function two() {',
    '  return next();',
    '}',
  ].join('\n'));
});

test('whitespace-only oldText never triggers loose matching', () => {
  const file = 'const a = 1;\n\nconst b = 2;\n';
  assert.throws(
    () => applyEditOperations(file, [{ oldText: '   ', newText: 'x' }]),
    { code: 'TEXT_NOT_FOUND' },
  );
});

test('findNearestEditMatches and TEXT_NOT_FOUND diagnostics locate closest line ranges', () => {
  const file = [
    'import { readFile } from "node:fs/promises";',
    '',
    'export function calculateTotalPrice(items: number[], taxRate: number) {',
    '  const subtotal = items.reduce((sum, item) => sum + item, 0);',
    '  return subtotal * (1 + taxRate);',
    '}',
    '',
    'export function greet(name: string) {',
    '  return `Hello ${name}`;',
    '}',
  ].join('\n');

  const nearest = findNearestEditMatches(
    file,
    'export function calculateTotalPrice(items: number[]) {\n  const subtotal = items.reduce((sum, item) => sum + item, 0);',
  );
  assert.ok(nearest.length >= 1);
  assert.equal(nearest[0].startLine, 3);
  assert.ok(nearest[0].score >= 0.5);

  assert.throws(
    () => applyEditOperations(file, [{
      oldText: 'export function calculateTotalPrice(items: number[]) {\n  const subtotal = items.reduce((sum, item) => sum + item, 0);',
      newText: 'changed',
    }]),
    (err) => {
      assert.equal(err.code, 'TEXT_NOT_FOUND');
      assert.ok(Array.isArray(err.detail.nearestMatches));
      assert.equal(err.detail.nearestMatches[0].startLine, 3);
      assert.match(err.detail.hint, /line 3/);
      return true;
    },
  );
});

test('formatUnifiedDiff produces standard line-numbered unified diff hunks', () => {
  const before = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j'].join('\n') + '\n';
  const after = ['a', 'B', 'c', 'd', 'e', 'f', 'g', 'h', 'I', 'I2', 'j'].join('\n') + '\n';
  const unified = formatUnifiedDiff('src/demo.ts', before, after, 1);
  assert.equal(unified.truncated, false);
  assert.match(unified.diff, /^--- a\/src\/demo\.ts\n\+\+\+ b\/src\/demo\.ts\n@@ -1,3 \+1,3 @@/);
  assert.ok(unified.diff.includes('-b\n+B'));
  assert.ok(unified.diff.includes('@@ -8,3 +8,4 @@'));
  assert.ok(unified.diff.includes('-i\n+I\n+I2'));
});

test('atomic multi-hunk edit_file applies all edits in one write and rolls back on failure', async () => {
  const initial = [
    'import { alpha } from "./alpha";',
    '',
    'export function run() {',
    '    const count = 1;',
    '    return alpha(count);',
    '}',
    '',
  ].join('\n');

  await using f = await fixture({ 'src.ts': initial });
  let approvalPreview;
  const model = fakeModel(
    request(call('read_file', { path: 'src.ts' })),
    // Atomic failure: edit 0 matches, edit 1 fails -> file remains untouched, detail carries editIndex: 1
    request(call('edit_file', {
      path: 'src.ts',
      edits: [
        { oldText: 'import { alpha } from "./alpha";', newText: 'import { beta } from "./beta";' },
        { oldText: 'does_not_exist_anywhere', newText: 'nope' },
      ],
    })),
    // Atomic success: 2 edits (one exact, one indent-flexible) applied together
    request(call('edit_file', {
      path: 'src.ts',
      edits: [
        { oldText: 'import { alpha } from "./alpha";', newText: 'import { beta } from "./beta";' },
        { oldText: '  const count = 1;\n  return alpha(count);', newText: '  const count = 2;\n  return beta(count);' },
      ],
    })),
    answer(),
  );

  const agent = await createCodingAgent({
    cwd: f.cwd,
    model,
    shell: false,
    policy: { decide: action => action.kind === 'edit' ? 'ask' : 'allow' },
    approve: action => { approvalPreview = action.preview; return 'allow'; },
  });
  assert.equal((await agent.prompt('multi-edit')).status, 'completed');

  const toolResults = results(agent);
  // Failed multi-edit returns editIndex: 1 and never mutates the file
  assert.equal(toolResults[1].data.ok, false);
  assert.equal(toolResults[1].data.code, 'TEXT_NOT_FOUND');
  assert.equal(toolResults[1].data.detail.editIndex, 1);
  assert.equal(toolResults[1].data.detail.editsTotal, 2);

  // Successful multi-edit reports editsApplied, replacements, mixed matchStrategy, and unified diff preview
  assert.equal(toolResults[2].data.ok, true);
  assert.equal(toolResults[2].data.data.editsApplied, 2);
  assert.equal(toolResults[2].data.data.replacements, 2);
  assert.equal(toolResults[2].data.data.matchStrategy, 'mixed');
  assert.match(approvalPreview.diff, /^--- a\/src\.ts\n\+\+\+ b\/src\.ts\n@@ /);

  assert.equal(await f.read('src.ts'), [
    'import { beta } from "./beta";',
    '',
    'export function run() {',
    '    const count = 2;',
    '    return beta(count);',
    '}',
    '',
  ].join('\n'));
  await agent.close();
});
