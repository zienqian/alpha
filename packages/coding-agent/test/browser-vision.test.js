import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCodingAgent, formatMcpCallResult } from '../src/index';
import { answer, call, fakeModel, request, results } from './helpers';

// Valid 1x1 PNG bytes
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

test('read_file returns a structured tool image descriptor for PNG screenshots and preserves BINARY_FILE for non-images', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'alpha-read-image-'));
  try {
    await writeFile(join(dir, 'shot.png'), TINY_PNG);
    await writeFile(join(dir, 'data.bin'), Buffer.from([0x00, 0x01, 0x02, 0x03, 0x04]));

    const model = fakeModel(
      request(
        call('read_file', { path: 'shot.png' }, 'c1'),
        call('read_file', { path: 'data.bin' }, 'c2'),
      ),
      answer('checked both files'),
    );
    const agent = await createCodingAgent({ model, cwd: dir, shell: false });
    try {
      await agent.prompt('Inspect shot.png and data.bin');
      const [pngMsg, binMsg] = results(agent);
      const pngRes = pngMsg.data;
      const binRes = binMsg.data;
      assert.equal(pngRes.ok, true);
      assert.equal(pngRes.data.kind, 'image');
      assert.equal(pngRes.data.mediaType, 'image/png');
      assert.equal(pngRes.data.size, TINY_PNG.byteLength);
      assert.equal(pngRes.data.image.kind, 'alpha.tool-image');
      assert.equal(pngRes.data.image.source, 'path');
      assert.equal(typeof pngRes.data.image.sha256, 'string');
      assert.equal(pngRes.data.image.sha256.length, 64);

      assert.equal(binRes.ok, false);
      assert.equal(binRes.code, 'BINARY_FILE');
    } finally {
      await agent.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('formatMcpCallResult preserves supported vision images alongside text summaries', () => {
  const b64 = TINY_PNG.toString('base64');
  const formatted = formatMcpCallResult({
    content: [
      { type: 'text', text: 'Screenshot captured' },
      { type: 'image', mimeType: 'image/png', data: b64 },
      { type: 'image', mimeType: 'image/svg+xml', data: 'PHN2Zz48L3N2Zz4=' },
    ],
  });
  assert.equal(formatted.isError, false);
  assert.match(formatted.content, /Screenshot captured/);
  assert.match(formatted.content, /\[Image content: image\/png/);
  assert.equal(formatted.images?.length, 1);
  assert.equal(formatted.images?.[0]?.mediaType, 'image/png');
  assert.equal(formatted.images?.[0]?.data, b64);
});
