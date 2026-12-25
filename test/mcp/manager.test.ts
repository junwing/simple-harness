import { strict as assert } from 'node:assert';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { ResolvedMcpConfig, ResolvedMcpServerConfig } from '../../src/config/types.ts';
import { HarnessError } from '../../src/errors.ts';
import { McpManager } from '../../src/mcp/index.ts';
import { ToolRegistry } from '../../src/tools/registry.ts';

const MOCK_SERVER = `import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin });
const tools = [{
  name: 'echo',
  description: '回显文本',
  inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
}];
function send(message) {
  process.stdout.write(JSON.stringify(message) + '\\n');
}
rl.on('line', (line) => {
  if (!line.trim()) return;
  const request = JSON.parse(line);
  if (request.id === undefined) return;
  if (request.method === 'initialize') {
    send({ jsonrpc: '2.0', id: request.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'mock', version: '1.0.0' } } });
    return;
  }
  if (request.method === 'tools/list') {
    send({ jsonrpc: '2.0', id: request.id, result: { tools } });
    return;
  }
  if (request.method === 'tools/call') {
    const text = request.params?.arguments?.text;
    if (text === 'fail') {
      send({ jsonrpc: '2.0', id: request.id, result: { content: [{ type: 'text', text: 'boom' }], isError: true } });
      return;
    }
    send({ jsonrpc: '2.0', id: request.id, result: { content: [{ type: 'text', text: 'echo:' + String(text) }] } });
    return;
  }
  send({ jsonrpc: '2.0', id: request.id, error: { code: -32601, message: 'Method not found' } });
});
`;

function createTempDir(t: TestContext): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'harness-mcp-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function stdioServer(scriptPath: string, overrides: Partial<ResolvedMcpServerConfig> = {}): ResolvedMcpServerConfig {
  return {
    transport: 'stdio',
    command: process.execPath,
    args: [scriptPath],
    env: {},
    headersEnv: {},
    enabled: true,
    required: true,
    timeoutMs: 5000,
    ...overrides,
  };
}

test('McpManager 通过 stdio 连接、注册命名空间工具并支持关闭', async (t) => {
  const dir = createTempDir(t);
  const scriptPath = path.join(dir, 'mock-server.mjs');
  writeFileSync(scriptPath, MOCK_SERVER, 'utf8');

  const tools = new ToolRegistry();
  const warnings: string[] = [];
  const manager = new McpManager({ warn: (message) => warnings.push(message) });
  t.after(async () => {
    await manager.close();
  });

  await manager.start({ servers: { mock: stdioServer(scriptPath) } }, tools);
  assert.deepEqual(tools.list().map((tool) => tool.name), ['mcp__mock__echo']);

  const tool = tools.get('mcp__mock__echo');
  assert.ok(tool);
  const context = { sessionId: 's', callId: 'c' };
  assert.equal(await tool.execute({ text: 'hi' }, context), 'echo:hi');

  await assert.rejects(
    async () => tool.execute({ text: 'fail' }, context),
    (error: unknown) =>
      error instanceof HarnessError &&
      error.code === 'MCP_TOOL_ERROR' &&
      error.message === 'boom',
  );
  assert.deepEqual(warnings, []);

  await manager.close();
  await assert.rejects(
    async () => tool.execute({ text: 'after-close' }, context),
    (error: unknown) => error instanceof HarnessError && error.code === 'MCP_TRANSPORT_CLOSED',
  );
});

test('McpManager 跳过禁用服务，非必需失败仅告警，必需失败中止装配', async (t) => {
  const dir = createTempDir(t);
  const scriptPath = path.join(dir, 'mock-server.mjs');
  writeFileSync(scriptPath, MOCK_SERVER, 'utf8');
  const failing = stdioServer(path.join(dir, 'missing.mjs'));
  const warnings: string[] = [];
  const tools = new ToolRegistry();
  const manager = new McpManager({ warn: (message) => warnings.push(message) });

  await manager.start(
    {
      servers: {
        disabled: { ...failing, enabled: false, required: true },
        optional: { ...failing, required: false },
        healthy: stdioServer(scriptPath),
      },
    },
    tools,
  );
  assert.deepEqual(tools.list().map((tool) => tool.name), ['mcp__healthy__echo']);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0] ?? '', /optional/);
  assert.match(warnings[0] ?? '', /已跳过/);
  await manager.close();

  const requiredManager = new McpManager({ warn: () => {} });
  await assert.rejects(
    () =>
      requiredManager.start(
        { servers: { requiredOne: { ...failing, required: true } } },
        new ToolRegistry(),
      ),
    (error: unknown) => {
      assert.ok(error instanceof HarnessError);
      assert.equal(error.code, 'MCP_SERVER_REQUIRED_FAILED');
      assert.match(error.message, /requiredOne/);
      return true;
    },
  );
  await requiredManager.close();
});

test('McpManager 对超时的非必需服务告警并清理进程', async (t) => {
  const dir = createTempDir(t);
  const scriptPath = path.join(dir, 'silent-server.mjs');
  writeFileSync(scriptPath, 'process.stdin.resume();\n', 'utf8');
  const warnings: string[] = [];
  const manager = new McpManager({ warn: (message) => warnings.push(message) });

  await manager.start(
    {
      servers: {
        silent: stdioServer(scriptPath, { required: false, timeoutMs: 50 }),
      },
    },
    new ToolRegistry(),
  );
  assert.equal(warnings.length, 1);
  assert.match(warnings[0] ?? '', /超时/);
  await manager.close();
});

test('McpManager 通过 HTTP 发送 JSON-RPC、处理会话头与 headersEnv', async () => {
  interface Captured {
    url: string;
    headers: Headers;
    body: Record<string, unknown>;
  }
  const requests: Captured[] = [];
  const fakeFetch = (async (input, init) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    requests.push({ url: String(input), headers: new Headers(init?.headers), body });
    const method = body.method;
    if (method === 'initialize') {
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'http-mock' } },
        }),
        { status: 200, headers: { 'content-type': 'application/json', 'mcp-session-id': 'session-123' } },
      );
    }
    if (method === 'notifications/initialized') {
      return new Response(null, { status: 202 });
    }
    if (method === 'tools/list') {
      return Response.json({
        jsonrpc: '2.0',
        id: body.id,
        result: {
          tools: [
            {
              name: 'echo',
              description: 'HTTP 回显',
              inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
            },
          ],
        },
      });
    }
    if (method === 'tools/call') {
      const params = body.params as { arguments?: { text?: string } } | undefined;
      return Response.json({
        jsonrpc: '2.0',
        id: body.id,
        result: { content: [{ type: 'text', text: `remote:${params?.arguments?.text ?? ''}` }] },
      });
    }
    return new Response('unexpected', { status: 400 });
  }) satisfies typeof fetch;

  const tools = new ToolRegistry();
  const warnings: string[] = [];
  const manager = new McpManager({
    fetch: fakeFetch,
    env: { MCP_TOKEN: 'secret-token' },
    warn: (message) => warnings.push(message),
  });
  await manager.start(
    {
      servers: {
        remote: {
          transport: 'http',
          args: [],
          env: {},
          url: 'https://mcp.example.test/rpc',
          headersEnv: { Authorization: 'MCP_TOKEN' },
          enabled: true,
          required: true,
          timeoutMs: 1000,
        },
      },
    },
    tools,
  );

  const tool = tools.get('mcp__remote__echo');
  assert.ok(tool);
  assert.equal(await tool.execute({ text: 'hi' }, { sessionId: 's', callId: 'c' }), 'remote:hi');
  assert.deepEqual(warnings, []);
  assert.deepEqual(
    requests.map((request) => request.body.method),
    ['initialize', 'notifications/initialized', 'tools/list', 'tools/call'],
  );
  assert.equal(requests[0]?.headers.get('authorization'), 'secret-token');
  assert.equal(requests[0]?.headers.get('mcp-session-id'), null);
  assert.equal(requests[1]?.headers.get('mcp-session-id'), 'session-123');
  assert.equal(requests[1]?.headers.get('authorization'), 'secret-token');
  assert.equal(requests[3]?.url, 'https://mcp.example.test/rpc');
  assert.deepEqual(requests[3]?.body.params, { name: 'echo', arguments: { text: 'hi' } });
  await manager.close();

  let missingHeaderCalled = false;
  const missingWarnings: string[] = [];
  const missingManager = new McpManager({
    fetch: (async () => {
      missingHeaderCalled = true;
      return new Response(null, { status: 202 });
    }) satisfies typeof fetch,
    env: {},
    warn: (message) => missingWarnings.push(message),
  });
  await missingManager.start(
    {
      servers: {
        missing: {
          transport: 'http',
          args: [],
          env: {},
          url: 'https://mcp.example.test/rpc',
          headersEnv: { Authorization: 'MISSING_TOKEN' },
          enabled: true,
          required: false,
          timeoutMs: 1000,
        },
      },
    },
    new ToolRegistry(),
  );
  assert.equal(missingHeaderCalled, false);
  assert.equal(missingWarnings.length, 1);
  assert.match(missingWarnings[0] ?? '', /MISSING_TOKEN/);
  await missingManager.close();
});

test('McpManager 对项目来源的 stdio 服务要求显式信任，并拉取分页工具', async (t) => {
  const dir = createTempDir(t);
  const scriptPath = path.join(dir, 'paged-server.mjs');
  const markerPath = path.join(dir, 'spawned.marker');
  writeFileSync(
    scriptPath,
    `import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
writeFileSync(${JSON.stringify(markerPath)}, 'spawned');
const rl = createInterface({ input: process.stdin });
function send(message) {
  process.stdout.write(JSON.stringify(message) + '\\n');
}
rl.on('line', (line) => {
  if (!line.trim()) return;
  const request = JSON.parse(line);
  if (request.id === undefined) return;
  if (request.method === 'initialize') {
    send({ jsonrpc: '2.0', id: request.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'paged' } } });
    return;
  }
  if (request.method === 'tools/list') {
    const cursor = request.params?.cursor;
    if (cursor === undefined) {
      send({ jsonrpc: '2.0', id: request.id, result: { tools: [{ name: 'page_one' }], nextCursor: 'p2' } });
      return;
    }
    if (cursor === 'p2') {
      send({ jsonrpc: '2.0', id: request.id, result: { tools: [{ name: 'page_two' }], nextCursor: 'p3' } });
      return;
    }
    send({ jsonrpc: '2.0', id: request.id, result: { tools: [{ name: 'page_three' }] } });
    return;
  }
  send({ jsonrpc: '2.0', id: request.id, result: { content: [{ type: 'text', text: 'ok' }] } });
});
`,
    'utf8',
  );

  const warnings: string[] = [];
  const untrustedTools = new ToolRegistry();
  const untrusted = new McpManager({ warn: (message) => warnings.push(message) });
  await untrusted.start({ servers: { proj: stdioServer(scriptPath, { fromProject: true }) } }, untrustedTools);
  assert.deepEqual(untrustedTools.list(), []);
  assert.equal(existsSync(markerPath), false);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0] ?? '', /未信任项目配置/);
  await untrusted.close();

  const trustedTools = new ToolRegistry();
  const trusted = new McpManager({ trustProject: true, warn: (message) => warnings.push(message) });
  t.after(() => trusted.close());
  await trusted.start({ servers: { proj: stdioServer(scriptPath, { fromProject: true }) } }, trustedTools);
  assert.deepEqual(trustedTools.list().map((tool) => tool.name), [
    'mcp__proj__page_one',
    'mcp__proj__page_two',
    'mcp__proj__page_three',
  ]);
  assert.equal(existsSync(markerPath), true);
  assert.equal(warnings.length, 1);
  await trusted.close();
});
