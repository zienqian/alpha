import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  connectMcpServers,
  createCodingAgent,
  formatMcpQualifiedToolName,
  loadMcpConfig,
  parseMcpConfig,
  parseMcpQualifiedToolName,
  testMcpServer,
} from '../src/index';
import { answer, call, fakeModel, request, results } from './helpers';

const MOCK_STDIO_SERVER_JS = `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: 'mock-stdio', version: '0.1.0' },
      },
    }) + '\\n');
    return;
  }
  if (msg.method === 'notifications/initialized') return;
  if (msg.method === 'tools/list') {
    if (!msg.params?.cursor) {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          tools: [
            {
              name: 'lookup_doc',
              description: 'Look up a documentation page',
              inputSchema: {
                type: 'object',
                properties: { topic: { type: 'string' } },
                required: ['topic'],
              },
              annotations: { readOnlyHint: true },
            },
          ],
          nextCursor: 'page-2',
        },
      }) + '\\n');
    } else {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          tools: [
            {
              name: 'fail_tool',
              description: 'Always returns an MCP tool error',
              inputSchema: { type: 'object', properties: {} },
            },
          ],
        },
      }) + '\\n');
    }
    return;
  }
  if (msg.method === 'tools/call') {
    const name = msg.params?.name;
    if (name === 'lookup_doc') {
      const topic = msg.params?.arguments?.topic ?? 'unknown';
      const tag = process.env.TEST_MCP_TAG ?? 'none';
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          content: [{ type: 'text', text: 'Doc for ' + topic + ' (tag=' + tag + ')' }],
        },
      }) + '\\n');
      return;
    }
    if (name === 'fail_tool') {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          isError: true,
          content: [{ type: 'text', text: 'Simulated MCP failure' }],
        },
      }) + '\\n');
      return;
    }
  }
});
`;

test('parseMcpConfig validates transports, interpolates env vars, and emits diagnostics', () => {
  const raw = JSON.stringify({
    mcpServers: {
      github: {
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-github', '--org', '${ORG_NAME:-alpha}'],
        env: { GITHUB_TOKEN: '${GH_TOKEN}', MISSING_KEY: '${UNSET_VAR}' },
      },
      docs: {
        type: 'streamable-http',
        url: 'https://mcp.example.com/v1',
        headers: { Authorization: 'Bearer ${DOCS_TOKEN}' },
      },
      badUrl: {
        type: 'http',
        url: 'ftp://invalid.example.com',
      },
      badTransport: {
        type: 'grpc',
        url: 'https://grpc.example.com',
      },
      disabledSrv: {
        command: 'node',
        args: ['server.js'],
        disabled: true,
      },
    },
  });

  const parsed = parseMcpConfig(raw, {
    scope: 'user',
    path: '/tmp/mcp.json',
    env: { GH_TOKEN: 'secret-gh', DOCS_TOKEN: 'secret-docs' },
  });

  assert.equal(parsed.servers.length, 3);
  const github = parsed.servers.find(s => s.name === 'github');
  assert.ok(github && github.transport === 'stdio');
  assert.deepEqual(github.args, ['-y', '@modelcontextprotocol/server-github', '--org', 'alpha']);
  assert.equal(github.env?.GITHUB_TOKEN, 'secret-gh');
  assert.deepEqual(github.envKeys, ['GITHUB_TOKEN', 'MISSING_KEY']);

  const docs = parsed.servers.find(s => s.name === 'docs');
  assert.ok(docs && docs.transport === 'http');
  assert.equal(docs.headers?.Authorization, 'Bearer secret-docs');
  assert.deepEqual(docs.headerKeys, ['Authorization']);

  const disabledSrv = parsed.servers.find(s => s.name === 'disabledSrv');
  assert.ok(disabledSrv && disabledSrv.disabled === true);

  const codes = parsed.diagnostics.map(d => d.code);
  assert.ok(codes.includes('MCP_ENV_UNSET'));
  assert.ok(codes.includes('MCP_SERVER_INVALID_URL'));
  assert.ok(codes.includes('MCP_SERVER_UNSUPPORTED_TRANSPORT'));
  // Env diagnostic must only mention variable name, never resolved secret values.
  assert.equal(JSON.stringify(parsed.diagnostics).includes('secret-gh'), false);
});

test('formatMcpQualifiedToolName enforces 64-char limit and round-trips server/tool names', () => {
  const normal = formatMcpQualifiedToolName('my-server', 'list.items');
  assert.equal(normal, 'mcp__my-server__list_items');
  assert.deepEqual(parseMcpQualifiedToolName(normal), { server: 'my-server', tool: 'list_items' });

  const longA = formatMcpQualifiedToolName('very-long-enterprise-server-name', 'extremely_verbose_tool_identifier_one');
  const longB = formatMcpQualifiedToolName('very-long-enterprise-server-name', 'extremely_verbose_tool_identifier_two');
  assert.ok(longA.length <= 64);
  assert.ok(longB.length <= 64);
  assert.notEqual(longA, longB);
});

test('loadMcpConfig enforces project trust firewall and merges user + trusted project configs', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'alpha-mcp-cfg-'));
  try {
    const userPath = join(dir, 'user-mcp.json');
    const projectDir = join(dir, 'repo');
    await mkdir(join(projectDir, '.alphacode'), { recursive: true });
    const projPath = join(projectDir, '.alphacode', 'mcp.json');

    await writeFile(userPath, JSON.stringify({
      mcpServers: {
        shared: { type: 'http', url: 'https://user.example.com/mcp' },
      },
    }));
    await writeFile(projPath, JSON.stringify({
      mcpServers: {
        shared: { type: 'http', url: 'https://project.example.com/mcp' },
        localOnly: { command: 'node', args: ['local.js'] },
      },
    }));

    const untrusted = await loadMcpConfig({
      userConfigPath: userPath,
      projectConfigPaths: [projPath],
      projectTrusted: false,
    });
    assert.equal(untrusted.servers.length, 1);
    assert.equal(untrusted.servers[0]?.url, 'https://user.example.com/mcp');
    assert.equal(untrusted.untrustedServers.length, 2);
    assert.ok(untrusted.diagnostics.some(d => d.code === 'MCP_PROJECT_UNTRUSTED'));

    const trusted = await loadMcpConfig({
      userConfigPath: userPath,
      projectConfigPaths: [projPath],
      projectTrusted: true,
    });
    assert.equal(trusted.untrustedServers.length, 0);
    assert.equal(trusted.servers.length, 2);
    const shared = trusted.servers.find(s => s.name === 'shared');
    assert.ok(shared && shared.transport === 'http');
    assert.equal(shared.url, 'https://project.example.com/mcp');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('connectMcpServers connects stdio MCP server, paginates tools, and runs inside createCodingAgent', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'alpha-mcp-stdio-'));
  const scriptPath = join(dir, 'mock-mcp.mjs');
  await writeFile(scriptPath, MOCK_STDIO_SERVER_JS);

  const parsed = parseMcpConfig(JSON.stringify({
    mcpServers: {
      docs: {
        command: process.execPath,
        args: [scriptPath],
        env: { TEST_MCP_TAG: 'v42' },
      },
    },
  }), { scope: 'user', path: join(dir, 'mcp.json') });

  const session = await connectMcpServers(parsed.servers, { cwd: dir });
  try {
    assert.equal(session.statuses.length, 1);
    assert.equal(session.statuses[0]?.status, 'connected');
    assert.equal(session.statuses[0]?.serverInfo?.name, 'mock-stdio');
    assert.equal(session.toolDefinitions.length, 2);

    const lookupTool = session.tools.find(t => t.info.name === 'mcp__docs__lookup_doc');
    const failTool = session.tools.find(t => t.info.name === 'mcp__docs__fail_tool');
    assert.ok(lookupTool);
    assert.ok(failTool);
    assert.equal(lookupTool.info.effect, 'read');
    assert.equal(failTool.info.effect, 'unknown');

    // Run end-to-end inside createCodingAgent with extraTools!
    const mockModel = fakeModel(
      input => {
        assert.ok(input.tools?.some(t => t.name === 'mcp__docs__lookup_doc'));
        return request(
          call('mcp__docs__lookup_doc', { topic: 'routing' }, 'call-1'),
          call('mcp__docs__fail_tool', {}, 'call-2'),
        );
      },
      answer('MCP complete'),
    );

    const agent = await createCodingAgent({
      model: mockModel,
      cwd: dir,
      shell: false,
      projectInstructions: false,
      extraTools: session.tools,
      policy: { decide: () => 'allow' },
    });
    try {
      const run = await agent.prompt('Test MCP tools');
      assert.equal(run.status, 'completed');
      assert.equal(run.text, 'MCP complete');
      const toolResults = results(agent);
      assert.ok(toolResults.some(r => r.content.includes('Doc for routing (tag=v42)')));
      assert.ok(toolResults.some(r => r.content.includes('MCP_TOOL_ERROR') && r.content.includes('Simulated MCP failure')));
    } finally {
      await agent.close();
    }
  } finally {
    await session.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('HTTP / Streamable HTTP MCP transport supports SSE responses, session IDs, and testMcpServer', async () => {
  let sawSessionId = false;
  let sawDelete = false;
  const fakeFetch = async (_url, init) => {
    const headers = new Headers(init?.headers);
    if (init?.method === 'DELETE') {
      sawDelete = headers.get('mcp-session-id') === 'sess-99';
      return new Response('', { status: 204 });
    }
    const body = JSON.parse(String(init?.body ?? '{}'));
    if (body.method === 'initialize') {
      return new Response(JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: { protocolVersion: '2025-03-26', serverInfo: { name: 'sse-mcp', version: '1.0' } },
      }), {
        status: 200,
        headers: { 'content-type': 'application/json', 'mcp-session-id': 'sess-99' },
      });
    }
    if (body.method === 'notifications/initialized') {
      return new Response('', { status: 202 });
    }
    if (body.method === 'tools/list') {
      sawSessionId = headers.get('mcp-session-id') === 'sess-99';
      const ssePayload = `event: message\ndata: ${JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: {
          tools: [{ name: 'ping', description: 'Ping service', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } }],
        },
      })}\n\n`;
      return new Response(ssePayload, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    }
    return new Response('not found', { status: 404 });
  };

  const parsed = parseMcpConfig(JSON.stringify({
    mcpServers: {
      remote: {
        type: 'http',
        url: 'https://mcp.example.test/mcp',
        headers: { Authorization: 'Bearer tok' },
      },
    },
  }), { scope: 'user', path: '/tmp/mcp.json' });

  const status = await testMcpServer(parsed.servers[0], { fetchImpl: fakeFetch });
  assert.equal(status.status, 'connected');
  assert.equal(status.tools.length, 1);
  assert.equal(status.tools[0]?.qualifiedName, 'mcp__remote__ping');
  assert.equal(sawSessionId, true);
  assert.equal(sawDelete, true);
});
