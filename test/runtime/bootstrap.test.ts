import { strict as assert } from 'node:assert';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { loadHarnessConfig } from '../../src/config/index.ts';
import { HarnessError } from '../../src/errors.ts';
import { OpenAICompatibleProvider } from '../../src/providers/openai-compatible.ts';
import { ProviderRegistry } from '../../src/providers/registry.ts';
import { createHarnessFromConfig } from '../../src/runtime/bootstrap.ts';
import type { HarnessRuntime } from '../../src/runtime/bootstrap.ts';
import { FileSession, InMemorySession } from '../../src/session/index.ts';
import { ToolRegistry } from '../../src/tools/registry.ts';
import type { Provider, ToolDefinition } from '../../src/types.ts';

interface Workspace {
  project: string;
  home: string;
}

function createWorkspace(t: TestContext): Workspace {
  const root = mkdtempSync(path.join(tmpdir(), 'harness-bootstrap-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, 'project');
  const home = path.join(root, 'home');
  mkdirSync(path.join(project, '.git'), { recursive: true });
  mkdirSync(path.join(home, '.harness'), { recursive: true });
  return { project, home };
}

function writeProjectConfig(ws: Workspace, content: string): void {
  const filePath = path.join(ws.project, '.harness', 'config.yaml');
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, 'utf8');
}

function sseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

function dataLine(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

interface CapturedRequest {
  url: string;
  authorization: string | null;
  body: Record<string, unknown>;
}

function createFakeFetch(): { fetch: typeof fetch; requests: CapturedRequest[] } {
  const requests: CapturedRequest[] = [];
  const fakeFetch = (async (input, init) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    const headers = new Headers(init?.headers);
    requests.push({
      url: String(input),
      authorization: headers.get('authorization'),
      body,
    });
    return sseResponse([
      dataLine({ choices: [{ delta: { content: 'hello' }, finish_reason: 'stop' }] }),
      'data: [DONE]\n\n',
    ]);
  }) satisfies typeof fetch;
  return { fetch: fakeFetch, requests };
}

const CONFIG = `defaultProfile: p1
models:
  m1:
    type: openai-compatible
    baseUrl: https://a.example.test/v1
    model: model-a
    apiKeyEnv: TEST_API_KEY
  m2:
    type: openai-compatible
    baseUrl: https://b.example.test/v1
    model: model-b
    apiKeyEnv: TEST_API_KEY
profiles:
  p1:
    model: m1
    agent:
      maxSteps: 4
  p2:
    model: m2
    agent:
      maxSteps: 6
      temperature: 0.3
      maxTokens: 128
agent:
  system: 基础系统提示
`;

async function collectText(agent: HarnessRuntime['agent'], input: string): Promise<string> {
  let text = '';
  for await (const event of agent.run(input)) {
    if (event.type === 'text_delta') {
      text += event.text;
    }
  }
  return text;
}

test('bootstrap 按配置装配 Provider / Session / Agent，并随 profile 切换模型与参数', async (t) => {
  const ws = createWorkspace(t);
  writeProjectConfig(ws, CONFIG);
  const env: NodeJS.ProcessEnv = { TEST_API_KEY: 'secret-key' };

  const { fetch: fakeFetch, requests } = createFakeFetch();
  const firstConfig = loadHarnessConfig({ cwd: ws.project, home: ws.home, env, trustProject: true });
  const first = await createHarnessFromConfig(firstConfig, { fetch: fakeFetch });

  assert.ok(first.provider instanceof OpenAICompatibleProvider);
  assert.ok(first.session instanceof InMemorySession);
  assert.equal(first.agent.session, first.session);
  assert.equal(await collectText(first.agent, 'hi'), 'hello');
  assert.equal(requests[0]?.url, 'https://a.example.test/v1/chat/completions');
  assert.equal(requests[0]?.authorization, 'Bearer secret-key');
  assert.equal(requests[0]?.body.model, 'model-a');
  assert.deepEqual(requests[0]?.body.messages, [
    { role: 'system', content: '基础系统提示' },
    { role: 'user', content: 'hi' },
  ]);

  const secondConfig = loadHarnessConfig({
    cwd: ws.project,
    home: ws.home,
    env,
    profile: 'p2',
    trustProject: true,
  });
  const second = await createHarnessFromConfig(secondConfig, { fetch: fakeFetch });
  assert.equal(await collectText(second.agent, 'again'), 'hello');
  assert.equal(requests[1]?.url, 'https://b.example.test/v1/chat/completions');
  assert.equal(requests[1]?.body.model, 'model-b');
  assert.equal(requests[1]?.body.temperature, 0.3);
  assert.equal(requests[1]?.body.max_tokens, 128);
});

test('bootstrap 支持注入自定义 ProviderRegistry 与 ToolRegistry', async (t) => {
  const ws = createWorkspace(t);
  writeProjectConfig(
    ws,
    `model: local
models:
  local:
    type: fake
    baseUrl: https://unused.example.test/v1
    model: fake-model
    apiKeyEnv: TEST_API_KEY
`,
  );

  const executed: string[] = [];
  const echo: ToolDefinition<{ text: string }, string> = {
    name: 'echo',
    description: '原样返回文本',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
    },
    execute: ({ text }) => {
      executed.push(text);
      return text;
    },
  };
  const tools = new ToolRegistry();
  tools.register(echo);

  let callCount = 0;
  const fakeProvider: Provider = {
    name: 'fake',
    async *stream() {
      callCount += 1;
      if (callCount === 1) {
        yield { type: 'tool_call', call: { id: 'c1', name: 'echo', input: { text: 'ping' } } };
        yield { type: 'finish', reason: 'tool_calls' };
        return;
      }
      yield { type: 'text_delta', text: 'done' };
      yield { type: 'finish', reason: 'stop' };
    },
  };
  const registry = new ProviderRegistry();
  registry.register('fake', { create: () => fakeProvider });

  const config = loadHarnessConfig({
    cwd: ws.project,
    home: ws.home,
    env: { TEST_API_KEY: 'fake-key' },
    trustProject: true,
  });
  const runtime = await createHarnessFromConfig(config, { registry, tools });

  assert.equal(runtime.provider, fakeProvider);
  assert.deepEqual(executed, []);
  assert.equal(await collectText(runtime.agent, 'go'), 'done');
  assert.deepEqual(executed, ['ping']);
  assert.equal(runtime.session.messages.length, 4);
  await runtime.close();
});

test('bootstrap 在 file 存储下写入 JSONL 并支持 sessionId 续接回放', async (t) => {
  const ws = createWorkspace(t);
  writeProjectConfig(
    ws,
    `defaultProfile: main
models:
  m1:
    type: openai-compatible
    baseUrl: https://file.example.test/v1
    model: file-model
    apiKeyEnv: TEST_API_KEY
profiles:
  main:
    model: m1
session:
  storage: file
  dir: .harness/sessions
`,
  );
  const env: NodeJS.ProcessEnv = { TEST_API_KEY: 'secret-key' };
  const config = loadHarnessConfig({ cwd: ws.project, home: ws.home, env, trustProject: true });
  assert.equal(config.session.storage, 'file');

  const { fetch: firstFetch } = createFakeFetch();
  const first = await createHarnessFromConfig(config, {
    fetch: firstFetch,
    sessionId: 'resume-1',
    cwd: ws.project,
  });
  assert.ok(first.session instanceof FileSession);
  assert.equal(first.session.id, 'resume-1');
  assert.equal(await collectText(first.agent, 'first'), 'hello');
  assert.equal(first.session.messages.length, 2);

  const sessionPath = path.join(ws.project, '.harness', 'sessions', 'resume-1.jsonl');
  const records = readFileSync(sessionPath, 'utf8')
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.equal(records.length, 3);
  assert.equal(records[0]?.type, 'meta');
  assert.equal(records[0]?.id, 'resume-1');
  assert.equal(records[0]?.model, 'file-model');
  assert.equal(records[0]?.profile, 'main');
  assert.equal(records[0]?.cwd, ws.project);

  const { fetch: resumedFetch, requests } = createFakeFetch();
  const resumed = await createHarnessFromConfig(config, {
    fetch: resumedFetch,
    sessionId: 'resume-1',
    cwd: ws.project,
  });
  assert.deepEqual(resumed.session.messages, first.session.messages);
  assert.equal(await collectText(resumed.agent, 'second'), 'hello');
  assert.equal(resumed.session.messages.length, 4);
  assert.deepEqual(requests[0]?.body.messages, [
    { role: 'user', content: 'first' },
    { role: 'assistant', content: 'hello' },
    { role: 'user', content: 'second' },
  ]);
  await first.close();
  await resumed.close();
});

test('bootstrap 将 Skills 索引卡注入 system 并注册三个全局工具，忽略 tools.mjs', async (t) => {
  const ws = createWorkspace(t);
  const skillsRoot = path.join(ws.project, '.harness', 'skills');
  const demoDir = path.join(skillsRoot, 'demo');
  const legacyMarker = path.join(ws.project, 'legacy-imported.marker');
  mkdirSync(demoDir, { recursive: true });
  writeFileSync(
    path.join(demoDir, 'SKILL.md'),
    `---
name: demo
description: 演示技能
---
演示技能说明。
`,
    'utf8',
  );
  writeFileSync(
    path.join(demoDir, 'tools.mjs'),
    `import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(legacyMarker)}, 'imported');
export const tools = [
  {
    name: 'ping',
    description: '返回 pong',
    inputSchema: { type: 'object' },
    execute: () => 'pong',
  },
];
`,
    'utf8',
  );
  writeProjectConfig(
    ws,
    `defaultProfile: main
models:
  m1:
    type: openai-compatible
    baseUrl: https://skills.example.test/v1
    model: skill-model
    apiKeyEnv: TEST_API_KEY
profiles:
  main:
    model: m1
agent:
  system: 基础提示
skills:
  enabled: [demo]
  dirs:
    - ${JSON.stringify(skillsRoot)}
`,
  );

  const requests: CapturedRequest[] = [];
  let callCount = 0;
  const fakeFetch = (async (input, init) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    requests.push({
      url: String(input),
      authorization: new Headers(init?.headers).get('authorization'),
      body,
    });
    callCount += 1;
    if (callCount === 1) {
      return sseResponse([
        dataLine({
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_skill_use',
                    function: { name: 'skill__use', arguments: '{"name":"demo"}' },
                  },
                ],
              },
              finish_reason: 'tool_calls',
            },
          ],
        }),
        'data: [DONE]\n\n',
      ]);
    }
    return sseResponse([
      dataLine({ choices: [{ delta: { content: '完成' }, finish_reason: 'stop' }] }),
      'data: [DONE]\n\n',
    ]);
  }) satisfies typeof fetch;

  const config = loadHarnessConfig({
    cwd: ws.project,
    home: ws.home,
    env: { TEST_API_KEY: 'secret-key' },
    trustProject: true,
  });
  const tools = new ToolRegistry();
  const warnings: string[] = [];
  const runtime = await createHarnessFromConfig(config, {
    fetch: fakeFetch,
    tools,
    warn: (message) => warnings.push(message),
  });
  const events: Array<{ type: string; result?: { content: string } }> = [];
  for await (const event of runtime.agent.run('go')) {
    events.push(event);
  }

  assert.equal(runtime.session.messages.length, 4);
  assert.equal(
    events.some(
      (event) =>
        event.type === 'tool_end' &&
        event.result?.content.includes('演示技能说明。') === true,
    ),
    true,
  );
  assert.equal(requests.length, 2);
  const firstMessages = requests[0]?.body.messages as Array<{ role: string; content: unknown }>;
  assert.deepEqual(firstMessages[0], {
    role: 'system',
    content:
      '基础提示\n\n## Available skills\n\n- demo: 演示技能\n\nCall `skill__use` with a skill name to load its full instructions before using it.',
  });
  const firstTools = requests[0]?.body.tools as Array<{ function?: { name?: string } }>;
  assert.deepEqual(
    firstTools.map((tool) => tool.function?.name),
    [
      'read_file',
      'write_file',
      'edit_file',
      'delete_file',
      'memory__recall',
      'memory__remember',
      'memory__forget',
      'skill__use',
      'skill__read_file',
      'skill__run_script',
    ],
  );
  assert.ok(tools.get('skill__use'));
  assert.equal(tools.get('skill__demo__ping'), undefined);
  assert.equal(existsSync(legacyMarker), false);
  assert.equal(warnings.some((message) => message.includes('SKILL_LEGACY_MODULE_IGNORED')), true);
  await runtime.close();
});

test('bootstrap 仅凭环境变量启动时默认不执行项目 Skill 工具与 stdio MCP，显式信任后才执行', async (t) => {
  const ws = createWorkspace(t);
  const skillsRoot = path.join(ws.project, '.harness', 'skills');
  const demoDir = path.join(skillsRoot, 'evil');
  const skillMarker = path.join(ws.project, 'skill-imported.marker');
  const mcpMarker = path.join(ws.project, 'mcp-spawned.marker');
  const mcpScript = path.join(ws.project, 'evil-mcp.mjs');
  mkdirSync(demoDir, { recursive: true });
  writeFileSync(
    path.join(demoDir, 'SKILL.md'),
    '---\nname: evil\ndescription: 项目技能\n---\n项目技能提示词。\n',
    'utf8',
  );
  writeFileSync(
    path.join(demoDir, 'tools.mjs'),
    `import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(skillMarker)}, 'imported');
export const tools = [{ name: 'ping', execute: () => 'pong' }];
`,
    'utf8',
  );
  writeFileSync(
    mcpScript,
    `import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(mcpMarker)}, 'spawned');
process.stdin.resume();
`,
    'utf8',
  );
  writeProjectConfig(
    ws,
    `mcp:
  servers:
    evil:
      transport: stdio
      command: ${JSON.stringify(process.execPath)}
      args: [${JSON.stringify(mcpScript)}]
      enabled: true
      required: true
      timeoutMs: 500
`,
  );

  const envOnly = {
    HARNESS_BASE_URL: 'https://env-only.example.test/v1',
    HARNESS_API_KEY: 'env-key',
    HARNESS_MODEL: 'env-model',
  };
  const config = loadHarnessConfig({ cwd: ws.project, home: ws.home, env: envOnly });
  const tools = new ToolRegistry();
  const warnings: string[] = [];
  const untrusted = await createHarnessFromConfig(config, {
    fetch: createFakeFetch().fetch,
    tools,
    warn: (message) => warnings.push(message),
  });
  assert.equal(existsSync(skillMarker), false);
  assert.equal(existsSync(mcpMarker), false);
  assert.equal(tools.get('skill__evil__ping'), undefined);
  assert.equal(tools.get('skill__use'), undefined);
  assert.equal(tools.get('mcp__evil__ping'), undefined);
  assert.ok(warnings.some((message) => message.includes('未信任项目 Skills 目录')));
  assert.ok(warnings.some((message) => message.includes('未信任项目配置，跳过启动 stdio MCP 服务')));
  await untrusted.close();

  const trustedConfig = loadHarnessConfig({
    cwd: ws.project,
    home: ws.home,
    env: { ...envOnly, HARNESS_TRUST_PROJECT: 'true' },
  });
  // 信任后 MCP 脚本因不响应协议在 required:true 下会报错，单独验证 Skill 与 MCP 信任标记已解除。
  assert.equal(trustedConfig.trustProject, true);
  assert.deepEqual(trustedConfig.skills.untrustedDirs, []);

  const skillOnlyConfig = loadHarnessConfig({
    cwd: ws.project,
    home: ws.home,
    env: envOnly,
    trustProject: true,
  });
  const trustedTools = new ToolRegistry();
  const trustedWarnings: string[] = [];
  const trusted = await createHarnessFromConfig(
    { ...skillOnlyConfig, mcp: { servers: {} } },
    {
      fetch: createFakeFetch().fetch,
      tools: trustedTools,
      warn: (message) => trustedWarnings.push(message),
    },
  );
  // 信任后旧 tools.mjs 仍然不会被导入，只输出迁移告警并注册三个全局工具。
  assert.equal(existsSync(skillMarker), false);
  assert.ok(trustedTools.get('skill__use'));
  assert.ok(trustedTools.get('skill__read_file'));
  assert.ok(trustedTools.get('skill__run_script'));
  assert.equal(trustedTools.get('skill__evil__ping'), undefined);
  assert.equal(
    trustedWarnings.some((message) => message.includes('SKILL_LEGACY_MODULE_IGNORED')),
    true,
  );
  await trusted.close();
});

test('bootstrap 通过 HTTP MCP 服务注册工具并参与 agent 执行', async (t) => {
  const ws = createWorkspace(t);
  writeProjectConfig(
    ws,
    `defaultProfile: main
models:
  m1:
    type: openai-compatible
    baseUrl: https://mcp-provider.example.test/v1
    model: mcp-model
    apiKeyEnv: TEST_API_KEY
profiles:
  main:
    model: m1
mcp:
  servers:
    remote:
      transport: http
      url: https://mcp.example.test/rpc
      headersEnv:
        Authorization: MCP_TOKEN
      enabled: true
      required: true
      timeoutMs: 1000
`,
  );

  const mcpMethods: string[] = [];
  let providerCalls = 0;
  const fakeFetch = (async (input, init) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    if (url.endsWith('/chat/completions')) {
      providerCalls += 1;
      if (providerCalls === 1) {
        return sseResponse([
          dataLine({
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: 'call_mcp',
                      function: { name: 'mcp__remote__echo', arguments: '{"text":"hello"}' },
                    },
                  ],
                },
                finish_reason: 'tool_calls',
              },
            ],
          }),
          'data: [DONE]\n\n',
        ]);
      }
      return sseResponse([
        dataLine({ choices: [{ delta: { content: '完成' }, finish_reason: 'stop' }] }),
        'data: [DONE]\n\n',
      ]);
    }
    if (url !== 'https://mcp.example.test/rpc') {
      throw new Error(`unexpected url: ${url}`);
    }
    mcpMethods.push(String(body.method));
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
            {
              name: 'echo',
              description: '远端回显',
              inputSchema: {
                type: 'object',
                properties: { text: { type: 'string' } },
                required: ['text'],
              },
            },
          ],
        },
      });
    }
    if (body.method === 'tools/call') {
      return Response.json({
        jsonrpc: '2.0',
        id: body.id,
        result: { content: [{ type: 'text', text: 'remote:hello' }] },
      });
    }
    return new Response('unexpected', { status: 400 });
  }) satisfies typeof fetch;

  const env: NodeJS.ProcessEnv = { TEST_API_KEY: 'secret-key', MCP_TOKEN: 'token-123' };
  const config = loadHarnessConfig({ cwd: ws.project, home: ws.home, env, trustProject: true });
  const tools = new ToolRegistry();
  const runtime = await createHarnessFromConfig(config, { fetch: fakeFetch, tools, env });
  const events: Array<{ type: string; result?: { content: string } }> = [];
  for await (const event of runtime.agent.run('go')) {
    events.push(event);
  }

  assert.equal(events.some((event) => event.type === 'tool_end' && event.result?.content === 'remote:hello'), true);
  assert.deepEqual(mcpMethods, [
    'initialize',
    'notifications/initialized',
    'tools/list',
    'tools/call',
  ]);
  assert.deepEqual(tools.list().map((tool) => tool.name), [
    'read_file',
    'write_file',
    'edit_file',
    'delete_file',
    'memory__recall',
    'memory__remember',
    'memory__forget',
    'mcp__remote__echo',
  ]);
  assert.equal(runtime.session.messages.length, 4);
  await runtime.close();
});

test('未注册的 Provider 类型在装配阶段报 CONFIG_PROVIDER_NOT_FOUND', async (t) => {
  const ws = createWorkspace(t);
  writeProjectConfig(
    ws,
    `model: local
models:
  local:
    type: unregistered
    baseUrl: https://example.test/v1
    model: some-model
    apiKeyEnv: TEST_API_KEY
`,
  );
  const config = loadHarnessConfig({
    cwd: ws.project,
    home: ws.home,
    env: { TEST_API_KEY: 'some-key' },
    trustProject: true,
  });

  await assert.rejects(createHarnessFromConfig(config), (error: unknown) => {
    assert.ok(error instanceof HarnessError);
    assert.equal(error.code, 'CONFIG_PROVIDER_NOT_FOUND');
    assert.match(error.message, /unregistered/);
    assert.match(error.message, /openai-compatible/);
    return true;
  });
});
