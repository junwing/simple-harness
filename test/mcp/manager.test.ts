import { strict as assert } from 'node:assert';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { ResolvedMcpConfig, ResolvedMcpServerConfig } from '../../src/config/types.ts';
import { HarnessError } from '../../src/errors.ts';
import { HttpTransport, McpClient, McpManager } from '../../src/mcp/index.ts';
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
    if (text === 'hang') return;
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

test('McpManager 跳过 inputSchema 形态无效的 MCP 工具并告警', async () => {
  const warnings: string[] = [];
  const fakeFetch = (async (_input, init) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    if (body.method === 'initialize') {
      return Response.json({
        jsonrpc: '2.0',
        id: body.id,
        result: { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'mock' } },
      });
    }
    if (body.method === 'notifications/initialized') {
      return new Response(null, { status: 202 });
    }
    if (body.method === 'tools/list') {
      return Response.json({
        jsonrpc: '2.0',
        id: body.id,
        result: {
          tools: [
            { name: 'ok', description: '', inputSchema: { type: 'object' } },
            {
              name: 'tuple',
              description: '',
              inputSchema: { type: 'array', items: [{ type: 'string' }] },
            },
          ],
        },
      });
    }
    return new Response('unexpected', { status: 400 });
  }) satisfies typeof fetch;

  const tools = new ToolRegistry();
  const manager = new McpManager({ fetch: fakeFetch, warn: (message) => warnings.push(message) });
  await manager.start(
    {
      servers: {
        remote: {
          transport: 'http',
          args: [],
          env: {},
          url: 'https://mcp.example.test/rpc',
          headersEnv: {},
          enabled: true,
          required: true,
          timeoutMs: 1000,
        },
      },
    },
    tools,
  );

  assert.deepEqual(
    tools.list().map((tool) => tool.name),
    ['mcp__remote__ok'],
  );
  assert.equal(warnings.some((message) => message.includes('inputSchema 无效')), true);
  await manager.close();
});

test('HttpTransport 超大的 timeoutMs 不会被 setTimeout 钳成 1ms', async () => {
  const fakeFetch = (async (_input, init) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    if (body.method === 'initialize') {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return Response.json({
        jsonrpc: '2.0',
        id: body.id,
        result: { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'mock' } },
      });
    }
    return new Response(null, { status: 202 });
  }) satisfies typeof fetch;

  const client = new McpClient(
    new HttpTransport({ url: 'https://mcp.example.test/rpc', fetch: fakeFetch }),
  );
  await client.initialize(3_000_000_000);
  await client.close();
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

test('McpManager 对项目来源的 HTTP 服务同样要求显式信任', async () => {
  let called = false;
  const fakeFetch = (async () => {
    called = true;
    return new Response('unexpected', { status: 400 });
  }) satisfies typeof fetch;
  const warnings: string[] = [];
  const manager = new McpManager({ fetch: fakeFetch, warn: (message) => warnings.push(message) });
  const tools = new ToolRegistry();

  await manager.start(
    {
      servers: {
        remote: {
          transport: 'http',
          args: [],
          env: {},
          url: 'https://mcp.example.test/rpc',
          headersEnv: {},
          enabled: true,
          required: true,
          fromProject: true,
        },
      },
    },
    tools,
  );

  assert.equal(called, false);
  assert.deepEqual(tools.list(), []);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0] ?? '', /未信任项目配置，跳过启动 http MCP 服务/);
  await manager.close();
});

test('McpManager 并发连接多个服务并按配置顺序注册工具', async () => {
  let active = 0;
  let maxActive = 0;
  const fakeFetch = (async (input, init) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    const url = String(input);
    if (body.method === 'initialize') {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 30));
      active -= 1;
      return Response.json({
        jsonrpc: '2.0',
        id: body.id,
        result: { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: url } },
      });
    }
    if (body.method === 'notifications/initialized') {
      return new Response(null, { status: 202 });
    }
    if (body.method === 'tools/list') {
      const suffix = url.endsWith('/a') ? 'a' : 'b';
      return Response.json({
        jsonrpc: '2.0',
        id: body.id,
        result: {
          tools: [{ name: `echo_${suffix}`, description: '', inputSchema: { type: 'object' } }],
        },
      });
    }
    return new Response('unexpected', { status: 400 });
  }) satisfies typeof fetch;
  const tools = new ToolRegistry();
  const manager = new McpManager({ fetch: fakeFetch, warn: () => {} });

  await manager.start(
    {
      servers: {
        first: {
          transport: 'http',
          args: [],
          env: {},
          url: 'https://mcp.example.test/a',
          headersEnv: {},
          enabled: true,
          required: true,
        },
        second: {
          transport: 'http',
          args: [],
          env: {},
          url: 'https://mcp.example.test/b',
          headersEnv: {},
          enabled: true,
          required: true,
        },
      },
    },
    tools,
  );

  assert.equal(maxActive, 2);
  assert.deepEqual(tools.list().map((tool) => tool.name), [
    'mcp__first__echo_a',
    'mcp__second__echo_b',
  ]);
  await manager.close();
});

test('McpManager 跳过非法工具名与服务 id，并在未信任时忽略项目直连配置', async () => {
  const warnings: string[] = [];
  let fetchCalls = 0;
  const fakeFetch = (async (_input, init) => {
    fetchCalls += 1;
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    if (body.method === 'initialize') {
      return Response.json({
        jsonrpc: '2.0',
        id: body.id,
        result: { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'mock' } },
      });
    }
    if (body.method === 'notifications/initialized') {
      return new Response(null, { status: 202 });
    }
    if (body.method === 'tools/list') {
      return Response.json({
        jsonrpc: '2.0',
        id: body.id,
        result: {
          tools: [
            { name: 'ok', description: '', inputSchema: { type: 'object' } },
            { name: 'bad name', description: '', inputSchema: { type: 'object' } },
          ],
        },
      });
    }
    return new Response('unexpected', { status: 400 });
  }) satisfies typeof fetch;
  const tools = new ToolRegistry();
  const manager = new McpManager({ fetch: fakeFetch, warn: (message) => warnings.push(message) });

  await manager.start(
    {
      servers: {
        'bad.id': {
          transport: 'http',
          args: [],
          env: {},
          url: 'https://mcp.example.test/bad',
          headersEnv: {},
          enabled: true,
          required: true,
        },
        remote: {
          transport: 'http',
          args: [],
          env: {},
          url: 'https://mcp.example.test/rpc',
          headersEnv: {},
          enabled: true,
          required: true,
        },
      },
    },
    tools,
  );

  assert.deepEqual(tools.list().map((tool) => tool.name), ['mcp__remote__ok']);
  assert.equal(warnings.some((message) => message.includes('MCP 服务 id "bad.id" 不合法')), true);
  assert.equal(warnings.some((message) => message.includes('不符合模型要求')), true);
  assert.equal(fetchCalls, 3);
  await manager.close();
});

test('MCP 工具调用响应 ToolContext.signal 取消', async (t) => {
  const dir = createTempDir(t);
  const scriptPath = path.join(dir, 'mock-server.mjs');
  writeFileSync(scriptPath, MOCK_SERVER, 'utf8');
  const tools = new ToolRegistry();
  const manager = new McpManager({ warn: () => {} });
  t.after(() => manager.close());

  await manager.start({ servers: { mock: stdioServer(scriptPath, { timeoutMs: 5000 }) } }, tools);
  const tool = tools.get('mcp__mock__echo');
  assert.ok(tool);

  const controller = new AbortController();
  setTimeout(() => controller.abort(), 50);
  const startedAt = Date.now();
  await assert.rejects(
    async () => {
      await tool.execute(
        { text: 'hang' },
        { sessionId: 's', callId: 'c', signal: controller.signal },
      );
    },
    (error: unknown) => error instanceof Error && error.name === 'AbortError',
  );
  assert.equal(Date.now() - startedAt < 1500, true);
});

test('MCP stdio 服务端输出日志行不会打断在途请求', async (t) => {
  const dir = createTempDir(t);
  const scriptPath = path.join(dir, 'noisy-server.mjs');
  const noisy = MOCK_SERVER.replace(
    "function send(message) {\n  process.stdout.write(JSON.stringify(message) + '\\n');\n}",
    "function send(message) {\n  process.stdout.write('[info] handling request\\n');\n  process.stdout.write(JSON.stringify(message) + '\\n');\n}",
  );
  writeFileSync(scriptPath, noisy, 'utf8');
  const warnings: string[] = [];
  const tools = new ToolRegistry();
  const manager = new McpManager({ warn: (message) => warnings.push(message) });
  t.after(() => manager.close());

  await manager.start({ servers: { noisy: stdioServer(scriptPath) } }, tools);
  assert.deepEqual(tools.list().map((tool) => tool.name), ['mcp__noisy__echo']);
  const tool = tools.get('mcp__noisy__echo');
  assert.ok(tool);
  assert.equal(await tool.execute({ text: 'hi' }, { sessionId: 's', callId: 'c' }), 'echo:hi');
  assert.equal(warnings.some((message) => message.includes('非 JSON 行')), true);
});

test('stdio MCP 子进程默认不继承完整环境变量，inheritEnv 可显式开启', async (t) => {
  const dir = createTempDir(t);
  const scriptPath = path.join(dir, 'env-server.mjs');
  writeFileSync(
    scriptPath,
    `import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin });
function send(message) {
  process.stdout.write(JSON.stringify(message) + '\\n');
}
rl.on('line', (line) => {
  if (!line.trim()) return;
  const request = JSON.parse(line);
  if (request.id === undefined) return;
  if (request.method === 'initialize') {
    send({ jsonrpc: '2.0', id: request.id, result: { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'env' } } });
    return;
  }
  if (request.method === 'tools/list') {
    send({ jsonrpc: '2.0', id: request.id, result: { tools: [{ name: 'probe', description: '', inputSchema: { type: 'object' } }] } });
    return;
  }
  if (request.method === 'tools/call') {
    send({ jsonrpc: '2.0', id: request.id, result: { content: [{ type: 'text', text: JSON.stringify({ secret: process.env.TEST_MCP_SECRET ?? null, hasPath: Boolean(process.env.PATH) }) }] } });
  }
});
`,
    'utf8',
  );
  process.env.TEST_MCP_SECRET = 'top-secret';
  t.after(() => {
    delete process.env.TEST_MCP_SECRET;
  });

  const probe = async (inheritEnv: boolean): Promise<{ secret: string | null; hasPath: boolean }> => {
    const tools = new ToolRegistry();
    const manager = new McpManager({ warn: () => {} });
    try {
      await manager.start(
        { servers: { env: stdioServer(scriptPath, { timeoutMs: 5000, inheritEnv }) } },
        tools,
      );
      const tool = tools.get('mcp__env__probe');
      assert.ok(tool);
      return JSON.parse(
        String(await tool.execute({}, { sessionId: 's', callId: 'c' })),
      ) as { secret: string | null; hasPath: boolean };
    } finally {
      await manager.close();
    }
  };

  const isolated = await probe(false);
  assert.equal(isolated.secret, null);
  assert.equal(isolated.hasPath, true);

  const inherited = await probe(true);
  assert.equal(inherited.secret, 'top-secret');
});

test('HttpTransport 兼容 SSE 响应、声明双 Accept 并在关闭时发送 DELETE', async () => {
  const methods: string[] = [];
  let acceptHeader: string | null = null;
  let deleteCalled = false;
  const fakeFetch = (async (_input, init) => {
    if (init?.method === 'DELETE') {
      deleteCalled = true;
      return new Response(null, { status: 204 });
    }
    acceptHeader = new Headers(init?.headers).get('accept');
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    methods.push(String(body.method));
    if (body.method === 'initialize') {
      const sse =
        `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: {} })}\n\n` +
        `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'sse' } } })}\n\n`;
      return new Response(sse, {
        status: 200,
        headers: { 'content-type': 'text/event-stream', 'mcp-session-id': 'sse-session' },
      });
    }
    if (body.method === 'notifications/initialized') {
      return new Response(null, { status: 202 });
    }
    if (body.method === 'tools/list') {
      return Response.json({
        jsonrpc: '2.0',
        id: body.id,
        result: { tools: [{ name: 'echo', description: '', inputSchema: { type: 'object' } }] },
      });
    }
    return new Response('unexpected', { status: 400 });
  }) satisfies typeof fetch;

  const client = new McpClient(
    new HttpTransport({ url: 'https://mcp.example.test/rpc', fetch: fakeFetch }),
  );
  await client.initialize(1000);
  const tools = await client.listTools(1000);

  assert.equal(acceptHeader, 'application/json, text/event-stream');
  assert.deepEqual(tools.map((tool) => tool.name), ['echo']);
  assert.deepEqual(methods, ['initialize', 'notifications/initialized', 'tools/list']);
  await client.close();
  assert.equal(deleteCalled, true);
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
