import { strict as assert } from 'node:assert';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { loadHarnessConfig } from '../../src/config/index.ts';
import { HarnessError } from '../../src/errors.ts';
import { OpenAICompatibleProvider } from '../../src/providers/openai-compatible.ts';
import { ProviderRegistry } from '../../src/providers/registry.ts';
import { createHarnessFromConfig } from '../../src/runtime/bootstrap.ts';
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

async function collectText(agent: ReturnType<typeof createHarnessFromConfig>['agent'], input: string): Promise<string> {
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
  const firstConfig = loadHarnessConfig({ cwd: ws.project, home: ws.home, env });
  const first = createHarnessFromConfig(firstConfig, { fetch: fakeFetch });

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

  const secondConfig = loadHarnessConfig({ cwd: ws.project, home: ws.home, env, profile: 'p2' });
  const second = createHarnessFromConfig(secondConfig, { fetch: fakeFetch });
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
  });
  const runtime = createHarnessFromConfig(config, { registry, tools });

  assert.equal(runtime.provider, fakeProvider);
  assert.deepEqual(executed, []);
  assert.equal(await collectText(runtime.agent, 'go'), 'done');
  assert.deepEqual(executed, ['ping']);
  assert.equal(runtime.session.messages.length, 4);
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
  const config = loadHarnessConfig({ cwd: ws.project, home: ws.home, env });
  assert.equal(config.session.storage, 'file');

  const { fetch: firstFetch } = createFakeFetch();
  const first = createHarnessFromConfig(config, {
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
  const resumed = createHarnessFromConfig(config, {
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
});

test('未注册的 Provider 类型在装配阶段报 CONFIG_PROVIDER_NOT_FOUND', (t) => {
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
  });

  assert.throws(
    () => createHarnessFromConfig(config),
    (error: unknown) => {
      assert.ok(error instanceof HarnessError);
      assert.equal(error.code, 'CONFIG_PROVIDER_NOT_FOUND');
      assert.match(error.message, /unregistered/);
      assert.match(error.message, /openai-compatible/);
      return true;
    },
  );
});
