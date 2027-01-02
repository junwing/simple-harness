import { strict as assert } from 'node:assert';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { mock, test } from 'node:test';
import type { TestContext } from 'node:test';
import { CONTINUATION_USER_PROMPT, createAgent } from '../src/agent.ts';
import { ProviderError } from '../src/errors.ts';
import { InMemorySession } from '../src/session/index.ts';
import type { ThinkingRecord } from '../src/session/index.ts';
import { ToolRegistry } from '../src/tools/registry.ts';
import type {
  AgentEvent,
  ChatRequest,
  Provider,
  ProviderEvent,
  ToolDefinition,
} from '../src/types.ts';

type ScriptEntry = ProviderEvent[] | Error;

class FakeProvider implements Provider {
  readonly name = 'fake';
  readonly requests: ChatRequest[] = [];
  private readonly responses: ScriptEntry[];

  constructor(responses: ScriptEntry[]) {
    this.responses = responses;
  }

  async *stream(request: ChatRequest): AsyncGenerator<ProviderEvent> {
    this.requests.push(request);
    const next = this.responses.shift();
    if (next === undefined) {
      throw new Error('FakeProvider 没有更多预设响应');
    }
    if (next instanceof Error) {
      throw next;
    }
    for (const event of next) {
      yield event;
    }
  }
}

async function collect(events: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const result: AgentEvent[] = [];
  for await (const event of events) {
    result.push(event);
  }
  return result;
}

test('纯文本回复：事件顺序、会话写入与请求参数', async () => {
  const provider = new FakeProvider([
    [
      { type: 'text_delta', text: '你好' },
      { type: 'text_delta', text: '！' },
      { type: 'usage', usage: { inputTokens: 3, outputTokens: 2 } },
      { type: 'finish', reason: 'stop' },
    ],
  ]);
  const agent = createAgent({
    provider,
    system: '你是助手',
    maxTokens: 100,
    temperature: 0.5,
  });

  const [start, ...rest] = await collect(agent.run('hi'));

  assert.ok(start !== undefined && start.type === 'run_start');
  assert.match(start.runId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(rest, [
    { type: 'step_start', step: 1 },
    { type: 'text_delta', text: '你好' },
    { type: 'text_delta', text: '！' },
    { type: 'step_end', step: 1 },
    { type: 'run_end', reason: 'completed', usage: { inputTokens: 3, outputTokens: 2 } },
  ]);
  assert.deepEqual(agent.session.messages, [
    { role: 'user', content: [{ type: 'text', text: 'hi' }] },
    { role: 'assistant', content: [{ type: 'text', text: '你好！' }] },
  ]);
  assert.deepEqual(provider.requests, [
    {
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      system: '你是助手',
      maxTokens: 100,
      temperature: 0.5,
    },
  ]);
});

test('单次工具调用：执行工具、回填结果并继续下一轮', async () => {
  const contexts: Array<{ sessionId: string; callId: string }> = [];
  const addTool: ToolDefinition<{ a: number; b: number }, number> = {
    name: 'add',
    description: '两数相加',
    inputSchema: {
      type: 'object',
      properties: { a: { type: 'number' }, b: { type: 'number' } },
      required: ['a', 'b'],
    },
    execute: ({ a, b }, context) => {
      contexts.push({ sessionId: context.sessionId, callId: context.callId });
      return a + b;
    },
  };
  const registry = new ToolRegistry();
  registry.register(addTool);
  const call = { id: 'call_1', name: 'add', input: { a: 1, b: 2 } };
  const provider = new FakeProvider([
    [
      { type: 'text_delta', text: '我算一下' },
      { type: 'tool_call', call },
      { type: 'finish', reason: 'tool_calls' },
    ],
    [
      { type: 'text_delta', text: '结果是 3' },
      { type: 'finish', reason: 'stop' },
    ],
  ]);
  const agent = createAgent({ provider, tools: registry });

  const [start, ...rest] = await collect(agent.run('1+2?'));

  assert.ok(start !== undefined && start.type === 'run_start');
  assert.deepEqual(rest, [
    { type: 'step_start', step: 1 },
    { type: 'text_delta', text: '我算一下' },
    { type: 'tool_start', call },
    { type: 'tool_end', call, result: { callId: 'call_1', content: '3', isError: false } },
    { type: 'step_end', step: 1 },
    { type: 'step_start', step: 2 },
    { type: 'text_delta', text: '结果是 3' },
    { type: 'step_end', step: 2 },
    { type: 'run_end', reason: 'completed' },
  ]);
  assert.deepEqual(agent.session.messages, [
    { role: 'user', content: [{ type: 'text', text: '1+2?' }] },
    {
      role: 'assistant',
      content: [
        { type: 'text', text: '我算一下' },
        { type: 'tool_use', id: 'call_1', name: 'add', input: { a: 1, b: 2 } },
      ],
    },
    {
      role: 'user',
      content: [{ type: 'tool_result', toolUseId: 'call_1', content: '3', isError: false }],
    },
    { role: 'assistant', content: [{ type: 'text', text: '结果是 3' }] },
  ]);
  assert.deepEqual(contexts, [{ sessionId: agent.session.id, callId: 'call_1' }]);
  assert.equal(provider.requests.length, 2);
  assert.deepEqual(provider.requests[0]?.tools, [
    { name: 'add', description: '两数相加', inputSchema: addTool.inputSchema },
  ]);
  assert.deepEqual(provider.requests[1]?.messages, agent.session.messages.slice(0, 3));
});

test('多个工具调用按顺序逐个执行并汇总为一条 tool_result 消息', async () => {
  const order: string[] = [];
  let active = 0;
  let maxActive = 0;
  const registry = new ToolRegistry();
  for (const name of ['first', 'second']) {
    const tool: ToolDefinition<{ value: string }, string> = {
      name,
      description: `${name} 工具`,
      inputSchema: {
        type: 'object',
        properties: { value: { type: 'string' } },
        required: ['value'],
      },
      execute: async ({ value }) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active -= 1;
        order.push(`${name}:${value}`);
        return `ok:${name}`;
      },
    };
    registry.register(tool);
  }

  const provider = new FakeProvider([
    [
      { type: 'tool_call', call: { id: 'c1', name: 'first', input: { value: 'a' } } },
      { type: 'tool_call', call: { id: 'c2', name: 'second', input: { value: 'b' } } },
      { type: 'finish', reason: 'tool_calls' },
    ],
    [
      { type: 'text_delta', text: '完成' },
      { type: 'finish', reason: 'stop' },
    ],
  ]);
  const agent = createAgent({ provider, tools: registry });

  const [start, ...rest] = await collect(agent.run('执行两个工具'));

  assert.ok(start !== undefined && start.type === 'run_start');
  assert.deepEqual(
    rest.map((event) => event.type),
    [
      'step_start',
      'tool_start',
      'tool_end',
      'tool_start',
      'tool_end',
      'step_end',
      'step_start',
      'text_delta',
      'step_end',
      'run_end',
    ],
  );
  assert.deepEqual(order, ['first:a', 'second:b']);
  assert.equal(maxActive, 1);
  assert.deepEqual(agent.session.messages[2], {
    role: 'user',
    content: [
      { type: 'tool_result', toolUseId: 'c1', content: 'ok:first', isError: false },
      { type: 'tool_result', toolUseId: 'c2', content: 'ok:second', isError: false },
    ],
  });
});

test('模型把 integer / boolean 参数传入为字符串时按 schema 转换后执行', async () => {
  const received: unknown[] = [];
  const registry = new ToolRegistry();
  registry.register({
    name: 'read_slice',
    description: '读取片段',
    inputSchema: {
      type: 'object',
      properties: {
        offset: { type: 'integer', minimum: 1 },
        limit: { type: 'integer', minimum: 1, maximum: 2000 },
        replaceAll: { type: 'boolean' },
      },
      required: ['offset'],
    },
    execute: (input) => {
      received.push(input);
      return 'ok';
    },
  });
  const provider = new FakeProvider([
    [
      {
        type: 'tool_call',
        call: {
          id: 'c1',
          name: 'read_slice',
          input: { offset: '201', limit: '50', replaceAll: 'true' },
        },
      },
      { type: 'finish', reason: 'tool_calls' },
    ],
    [
      { type: 'text_delta', text: '完成' },
      { type: 'finish', reason: 'stop' },
    ],
  ]);
  const agent = createAgent({ provider, tools: registry });

  const events = await collect(agent.run('继续读'));

  assert.deepEqual(received, [{ offset: 201, limit: 50, replaceAll: true }]);
  assert.deepEqual(agent.session.messages[1], {
    role: 'assistant',
    content: [
      {
        type: 'tool_use',
        id: 'c1',
        name: 'read_slice',
        input: { offset: 201, limit: 50, replaceAll: true },
      },
    ],
  });
  const toolStart = events.find((event) => event.type === 'tool_start');
  if (toolStart === undefined || toolStart.type !== 'tool_start') {
    throw new Error('tool_start event missing');
  }
  assert.deepEqual(toolStart.call.input, { offset: 201, limit: 50, replaceAll: true });
});

test('工具设置 coerceArguments:false 时关闭入参归一化并保持严格校验', async () => {
  let received: unknown;
  const registry = new ToolRegistry();
  registry.register({
    name: 'strict_int',
    description: '严格整数',
    coerceArguments: false,
    inputSchema: {
      type: 'object',
      properties: { n: { type: 'integer' } },
      required: ['n'],
    },
    execute: (input) => {
      received = input;
      return 'ok';
    },
  });
  const provider = new FakeProvider([
    [
      { type: 'tool_call', call: { id: 'c1', name: 'strict_int', input: { n: '1' } } },
      { type: 'finish', reason: 'tool_calls' },
    ],
    [
      { type: 'text_delta', text: '完成' },
      { type: 'finish', reason: 'stop' },
    ],
  ]);
  const agent = createAgent({ provider, tools: registry });

  await collect(agent.run('测试'));

  assert.equal(received, undefined);
  const resultMessage = agent.session.messages[2];
  const block = resultMessage?.content[0];
  if (block === undefined || block.type !== 'tool_result') {
    throw new Error('tool_result block missing');
  }
  assert.equal(block.isError, true);
  assert.match(String(block.content), /expected integer, got string/);
});

test('工具错误（未知工具、参数非法、执行抛错）回填为 isError 结果', async () => {
  let typedExecuted = false;
  const registry = new ToolRegistry();
  registry.register({
    name: 'typed',
    description: '需要字符串参数',
    inputSchema: {
      type: 'object',
      properties: { x: { type: 'string' } },
      required: ['x'],
    },
    execute: () => {
      typedExecuted = true;
      return 'ok';
    },
  });
  registry.register({
    name: 'boom',
    description: '总是失败',
    inputSchema: { type: 'object' },
    execute: () => {
      throw new Error('炸了');
    },
  });

  const provider = new FakeProvider([
    [
      { type: 'tool_call', call: { id: 'c1', name: 'missing', input: {} } },
      { type: 'tool_call', call: { id: 'c2', name: 'typed', input: { x: 1 } } },
      { type: 'tool_call', call: { id: 'c3', name: 'boom', input: {} } },
      { type: 'finish', reason: 'tool_calls' },
    ],
    [
      { type: 'text_delta', text: '已恢复' },
      { type: 'finish', reason: 'stop' },
    ],
  ]);
  const agent = createAgent({ provider, tools: registry });

  const [start, ...rest] = await collect(agent.run('调用工具'));

  assert.ok(start !== undefined && start.type === 'run_start');
  assert.deepEqual(rest.at(-1), { type: 'run_end', reason: 'completed' });
  assert.equal(provider.requests.length, 2);
  assert.equal(typedExecuted, false);
  assert.deepEqual(agent.session.messages[2], {
    role: 'user',
    content: [
      { type: 'tool_result', toolUseId: 'c1', content: 'Tool "missing" is not registered', isError: true },
      {
        type: 'tool_result',
        toolUseId: 'c2',
        content: 'Invalid arguments for tool "typed": $.x: expected string, got number',
        isError: true,
      },
      { type: 'tool_result', toolUseId: 'c3', content: '炸了', isError: true },
    ],
  });
  assert.deepEqual(agent.session.messages[3], {
    role: 'assistant',
    content: [{ type: 'text', text: '已恢复' }],
  });
});

test('工具 schema 校验抛错时按 isError 回填而不中断整轮 run', async () => {
  const brokenTool: ToolDefinition = {
    name: 'broken',
    description: '形态异常的 schema',
    inputSchema: { type: 'object', required: 5 as unknown as string[] },
    execute: () => 'never',
  };
  const fakeRegistry = {
    get: (name: string) => (name === 'broken' ? brokenTool : undefined),
    list: () => [
      {
        name: brokenTool.name,
        description: brokenTool.description,
        inputSchema: brokenTool.inputSchema,
      },
    ],
  } as unknown as ToolRegistry;
  const provider = new FakeProvider([
    [
      { type: 'tool_call', call: { id: 'c1', name: 'broken', input: {} } },
      { type: 'finish', reason: 'tool_calls' },
    ],
    [
      { type: 'text_delta', text: '已恢复' },
      { type: 'finish', reason: 'stop' },
    ],
  ]);
  const agent = createAgent({ provider, tools: fakeRegistry });

  const events = await collect(agent.run('调用'));
  assert.deepEqual(events.at(-1), { type: 'run_end', reason: 'completed' });
  assert.equal(provider.requests.length, 2);
  const toolResultMessage = agent.session.messages[2];
  assert.equal(toolResultMessage?.role, 'user');
  const block = (toolResultMessage?.content as Array<Record<string, unknown>>)[0];
  assert.equal(block?.type, 'tool_result');
  assert.equal(block?.isError, true);
  assert.match(String(block?.content), /Invalid schema for tool "broken"/);
});

test('达到 maxSteps 时执行完最后一步工具并停止，保持 tool_use/tool_result 配对', async () => {
  const registry = new ToolRegistry();
  registry.register({
    name: 'add',
    description: '两数相加',
    inputSchema: {
      type: 'object',
      properties: { a: { type: 'number' }, b: { type: 'number' } },
      required: ['a', 'b'],
    },
    execute: () => 3,
  });
  const call = { id: 'call_1', name: 'add', input: { a: 1, b: 2 } };
  const provider = new FakeProvider([
    [
      { type: 'tool_call', call },
      { type: 'usage', usage: { inputTokens: 4, outputTokens: 1 } },
      { type: 'finish', reason: 'tool_calls' },
    ],
  ]);
  const agent = createAgent({ provider, tools: registry, maxSteps: 1 });

  const [start, ...rest] = await collect(agent.run('算一下'));

  assert.ok(start !== undefined && start.type === 'run_start');
  assert.deepEqual(rest, [
    { type: 'step_start', step: 1 },
    { type: 'tool_start', call },
    { type: 'tool_end', call, result: { callId: 'call_1', content: '3', isError: false } },
    { type: 'step_end', step: 1 },
    { type: 'run_end', reason: 'max_steps', usage: { inputTokens: 4, outputTokens: 1 } },
  ]);
  assert.equal(provider.requests.length, 1);
  assert.deepEqual(agent.session.messages, [
    { role: 'user', content: [{ type: 'text', text: '算一下' }] },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'call_1', name: 'add', input: { a: 1, b: 2 } }] },
    {
      role: 'user',
      content: [{ type: 'tool_result', toolUseId: 'call_1', content: '3', isError: false }],
    },
  ]);
});

test('默认 maxSteps 为 16', async () => {
  let calls = 0;
  let toolCalls = 0;
  const provider: Provider = {
    name: 'looping',
    async *stream() {
      calls += 1;
      yield { type: 'tool_call', call: { id: `call_${calls}`, name: 'noop', input: {} } };
      yield { type: 'finish', reason: 'tool_calls' };
    },
  };
  const registry = new ToolRegistry();
  registry.register({
    name: 'noop',
    description: '无操作',
    inputSchema: { type: 'object' },
    execute: () => {
      toolCalls += 1;
      return undefined;
    },
  });
  const agent = createAgent({ provider, tools: registry });

  const events = await collect(agent.run('go'));

  assert.equal(calls, 16);
  assert.equal(toolCalls, 16);
  const last = events.at(-1);
  assert.ok(last !== undefined && last.type === 'run_end' && last.reason === 'max_steps');
  assert.equal(agent.session.messages.length, 1 + 16 * 2);
});

test('多轮 run 共享同一 Session，后续请求携带完整历史', async () => {
  const provider = new FakeProvider([
    [
      { type: 'text_delta', text: '第一轮回复' },
      { type: 'finish', reason: 'stop' },
    ],
    [
      { type: 'text_delta', text: '第二轮回复' },
      { type: 'finish', reason: 'stop' },
    ],
  ]);
  const session = new InMemorySession('session-1');
  const agent = createAgent({ provider, session });

  await collect(agent.run('问题一'));
  await collect(agent.run('问题二'));

  assert.equal(agent.session, session);
  assert.deepEqual(provider.requests[1]?.messages, [
    { role: 'user', content: [{ type: 'text', text: '问题一' }] },
    { role: 'assistant', content: [{ type: 'text', text: '第一轮回复' }] },
    { role: 'user', content: [{ type: 'text', text: '问题二' }] },
  ]);
  assert.deepEqual(session.messages, [
    { role: 'user', content: [{ type: 'text', text: '问题一' }] },
    { role: 'assistant', content: [{ type: 'text', text: '第一轮回复' }] },
    { role: 'user', content: [{ type: 'text', text: '问题二' }] },
    { role: 'assistant', content: [{ type: 'text', text: '第二轮回复' }] },
  ]);
});

test('已中断的 signal：不调用 Provider、不写入会话', async () => {
  const provider = new FakeProvider([]);
  const agent = createAgent({ provider });
  const controller = new AbortController();
  controller.abort();

  await assert.rejects(
    collect(agent.run('hi', { signal: controller.signal })),
    (error: unknown) => error instanceof Error && error.name === 'AbortError',
  );
  assert.equal(provider.requests.length, 0);
  assert.deepEqual(agent.session.messages, []);
});

test('执行中取消：抛出 AbortError 且不写入未完成的 assistant 消息', async () => {
  const provider: Provider = {
    name: 'abortable',
    async *stream(_request, signal) {
      yield { type: 'text_delta', text: '部分' };
      signal?.throwIfAborted();
      yield { type: 'text_delta', text: '不会到达' };
    },
  };
  const agent = createAgent({ provider });
  const controller = new AbortController();
  const seen: AgentEvent[] = [];

  await assert.rejects(
    (async () => {
      for await (const event of agent.run('hi', { signal: controller.signal })) {
        seen.push(event);
        if (event.type === 'text_delta') {
          controller.abort();
        }
      }
    })(),
    (error: unknown) => error instanceof Error && error.name === 'AbortError',
  );

  assert.deepEqual(
    seen.map((event) => event.type),
    ['run_start', 'step_start', 'text_delta'],
  );
  assert.deepEqual(agent.session.messages, [
    { role: 'user', content: [{ type: 'text', text: 'hi' }] },
  ]);
});

test('Provider 致命错误直接抛出，不写入 assistant 消息', async () => {
  const provider: Provider = {
    name: 'failing',
    async *stream() {
      yield { type: 'text_delta', text: '部分' };
      throw new ProviderError('boom', { status: 500 });
    },
  };
  const agent = createAgent({ provider });

  await assert.rejects(
    collect(agent.run('hi')),
    (error: unknown) => error instanceof ProviderError && error.status === 500,
  );
  assert.deepEqual(agent.session.messages, [
    { role: 'user', content: [{ type: 'text', text: 'hi' }] },
  ]);
});

test('工具执行期间取消：补齐 isError tool_result，后续 run 不再出现悬空 tool_use', async () => {
  const registry = new ToolRegistry();
  registry.register({
    name: 'slow',
    description: '等待取消',
    inputSchema: { type: 'object' },
    execute: (_input, context) =>
      new Promise((_resolve, reject) => {
        context.signal?.addEventListener('abort', () => {
          reject(new DOMException('The operation was aborted', 'AbortError'));
        });
      }),
  });
  const call = { id: 'call_cancel', name: 'slow', input: {} };
  const provider = new FakeProvider([
    [
      { type: 'tool_call', call },
      { type: 'finish', reason: 'tool_calls' },
    ],
    [
      { type: 'text_delta', text: '恢复' },
      { type: 'finish', reason: 'stop' },
    ],
  ]);
  const agent = createAgent({ provider, tools: registry });
  const controller = new AbortController();

  await assert.rejects(
    (async () => {
      for await (const event of agent.run('慢工具', { signal: controller.signal })) {
        if (event.type === 'tool_start') {
          controller.abort();
        }
      }
    })(),
    (error: unknown) => error instanceof Error && error.name === 'AbortError',
  );

  assert.deepEqual(agent.session.messages, [
    { role: 'user', content: [{ type: 'text', text: '慢工具' }] },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'call_cancel', name: 'slow', input: {} }] },
    {
      role: 'user',
      content: [
        {
          type: 'tool_result',
          toolUseId: 'call_cancel',
          content: 'Tool call cancelled',
          isError: true,
        },
      ],
    },
  ]);

  const events = await collect(agent.run('继续'));
  assert.equal(events.at(-1)?.type, 'run_end');
  assert.deepEqual(provider.requests[1]?.messages.slice(0, 3), agent.session.messages.slice(0, 3));
});

test('回放存在悬空 tool_use 的会话时，请求自动补 isError tool_result', async () => {
  const session = new InMemorySession('dangling');
  session.append({ role: 'user', content: [{ type: 'text', text: '旧问题' }] });
  session.append({
    role: 'assistant',
    content: [{ type: 'tool_use', id: 'old_call', name: 'old', input: {} }],
  });
  const provider = new FakeProvider([
    [
      { type: 'text_delta', text: '好的' },
      { type: 'finish', reason: 'stop' },
    ],
  ]);
  const agent = createAgent({ provider, session });

  await collect(agent.run('继续'));

  assert.deepEqual(provider.requests[0]?.messages, [
    { role: 'user', content: [{ type: 'text', text: '旧问题' }] },
    {
      role: 'assistant',
      content: [{ type: 'tool_use', id: 'old_call', name: 'old', input: {} }],
    },
    {
      role: 'user',
      content: [
        {
          type: 'tool_result',
          toolUseId: 'old_call',
          content: 'Tool call has no recorded result (interrupted)',
          isError: true,
        },
        { type: 'text', text: '继续' },
      ],
    },
  ]);
});

test('system getter 在创建时不求值，每次模型请求重新求值并看到工具写入后的变化', async () => {
  const registry = new ToolRegistry();
  const marker = { text: '初始' };
  registry.register({
    name: 'remember_like',
    description: '模拟写入记忆',
    inputSchema: { type: 'object' },
    execute: () => {
      marker.text = '已更新';
      return 'ok';
    },
  });
  const call = { id: 'call_memory', name: 'remember_like', input: {} };
  const provider = new FakeProvider([
    [
      { type: 'tool_call', call },
      { type: 'finish', reason: 'tool_calls' },
    ],
    [
      { type: 'text_delta', text: '完成' },
      { type: 'finish', reason: 'stop' },
    ],
  ]);
  let evaluations = 0;
  const agent = createAgent({
    provider,
    tools: registry,
    system: () => {
      evaluations += 1;
      return `索引:${marker.text}`;
    },
  });

  assert.equal(evaluations, 0);
  await collect(agent.run('记住一件事'));
  assert.equal(evaluations, 2);
  assert.equal(provider.requests[0]?.system, '索引:初始');
  assert.equal(provider.requests[1]?.system, '索引:已更新');
});

test('system getter 返回 undefined 时不传 system，返回空字符串时保留空串', async () => {
  const undefinedProvider = new FakeProvider([
    [
      { type: 'text_delta', text: 'ok' },
      { type: 'finish', reason: 'stop' },
    ],
  ]);
  const undefinedAgent = createAgent({ provider: undefinedProvider, system: () => undefined });
  await collect(undefinedAgent.run('hi'));
  assert.equal('system' in (undefinedProvider.requests[0] ?? {}), false);

  const emptyProvider = new FakeProvider([
    [
      { type: 'text_delta', text: 'ok' },
      { type: 'finish', reason: 'stop' },
    ],
  ]);
  const emptyAgent = createAgent({ provider: emptyProvider, system: () => '' });
  await collect(emptyAgent.run('hi'));
  assert.equal(emptyProvider.requests[0]?.system, '');
});

test('system getter 跨 run 实时变化，静态字符串行为保持向后兼容', async () => {
  let current = '第一版';
  const provider = new FakeProvider([
    [
      { type: 'text_delta', text: 'a' },
      { type: 'finish', reason: 'stop' },
    ],
    [
      { type: 'text_delta', text: 'b' },
      { type: 'finish', reason: 'stop' },
    ],
    [
      { type: 'text_delta', text: 'c' },
      { type: 'finish', reason: 'stop' },
    ],
  ]);
  const dynamicAgent = createAgent({ provider, system: () => current });
  await collect(dynamicAgent.run('1'));
  current = '第二版';
  await collect(dynamicAgent.run('2'));
  assert.equal(provider.requests[0]?.system, '第一版');
  assert.equal(provider.requests[1]?.system, '第二版');

  const staticAgent = createAgent({ provider, system: '固定提示' });
  await collect(staticAgent.run('3'));
  assert.equal(provider.requests[2]?.system, '固定提示');
});

test('思考事件按序转发并写入会话思考记录（不进入消息历史）', async () => {
  const provider = new FakeProvider([
    [
      { type: 'reasoning_delta', text: '先' },
      { type: 'reasoning_delta', text: '想' },
      { type: 'text_delta', text: '答' },
      { type: 'usage', usage: { inputTokens: 3, outputTokens: 2 } },
      { type: 'finish', reason: 'stop' },
    ],
  ]);
  const agent = createAgent({ provider });

  const [start, ...rest] = await collect(agent.run('hi'));

  assert.ok(start !== undefined && start.type === 'run_start');
  assert.deepEqual(rest, [
    { type: 'step_start', step: 1 },
    { type: 'reasoning_delta', text: '先' },
    { type: 'reasoning_delta', text: '想' },
    { type: 'text_delta', text: '答' },
    { type: 'step_end', step: 1 },
    { type: 'run_end', reason: 'completed', usage: { inputTokens: 3, outputTokens: 2 } },
  ]);
  assert.deepEqual(agent.session.messages, [
    { role: 'user', content: [{ type: 'text', text: 'hi' }] },
    { role: 'assistant', content: [{ type: 'text', text: '答' }] },
  ]);
  assert.equal(agent.session.thinking.length, 1);
  const record = agent.session.thinking[0];
  assert.ok(record !== undefined);
  assert.equal(record.runId, start.runId);
  assert.equal(record.step, 1);
  assert.equal(record.text, '先想');
  assert.equal(typeof record.durationMs, 'number');
  assert.ok(record.durationMs >= 0);
  assert.equal('truncated' in record, false);
});

test('多 step 思考记录按 step 独立落盘且 runId 一致', async () => {
  const call = { id: 'call_1', name: 'noop', input: {} };
  const registry = new ToolRegistry();
  registry.register({
    name: 'noop',
    description: 'noop',
    inputSchema: { type: 'object' },
    execute: () => 'ok',
  });
  const provider = new FakeProvider([
    [
      { type: 'reasoning_delta', text: '第一步思考' },
      { type: 'tool_call', call },
      { type: 'finish', reason: 'tool_calls' },
    ],
    [
      { type: 'reasoning_delta', text: '第二步思考' },
      { type: 'text_delta', text: '完成' },
      { type: 'finish', reason: 'stop' },
    ],
  ]);
  const agent = createAgent({ provider, tools: registry });
  const [start] = await collect(agent.run('go'));
  assert.ok(start !== undefined && start.type === 'run_start');
  assert.deepEqual(
    agent.session.thinking.map((record) => ({ runId: record.runId, step: record.step, text: record.text })),
    [
      { runId: start.runId, step: 1, text: '第一步思考' },
      { runId: start.runId, step: 2, text: '第二步思考' },
    ],
  );
});

test('thinking.persist=false 时不写入会话思考记录', async () => {
  const provider = new FakeProvider([
    [
      { type: 'reasoning_delta', text: '思考' },
      { type: 'text_delta', text: '答' },
      { type: 'finish', reason: 'stop' },
    ],
  ]);
  const agent = createAgent({ provider, thinking: { persist: false } });
  const events = await collect(agent.run('hi'));
  assert.equal(events.filter((event) => event.type === 'reasoning_delta').length, 1);
  assert.equal(agent.session.thinking.length, 0);
  assert.deepEqual(agent.session.messages, [
    { role: 'user', content: [{ type: 'text', text: 'hi' }] },
    { role: 'assistant', content: [{ type: 'text', text: '答' }] },
  ]);
});

test('空字符串 reasoning_delta 不转发也不落盘', async () => {
  const provider = new FakeProvider([
    [
      { type: 'reasoning_delta', text: '' },
      { type: 'text_delta', text: '答' },
      { type: 'finish', reason: 'stop' },
    ],
  ]);
  const agent = createAgent({ provider });
  const events = await collect(agent.run('hi'));
  assert.equal(events.some((event) => event.type === 'reasoning_delta'), false);
  assert.equal(agent.session.thinking.length, 0);
});

test('正常路径 appendThinking 抛错时不重试，错误向上传播且不写 Assistant 消息', async () => {
  const session = new InMemorySession();
  let calls = 0;
  session.appendThinking = () => {
    calls += 1;
    throw new Error('disk full');
  };
  const provider = new FakeProvider([
    [
      { type: 'reasoning_delta', text: '思考' },
      { type: 'text_delta', text: '答' },
      { type: 'finish', reason: 'stop' },
    ],
  ]);
  const warnings: string[] = [];
  const agent = createAgent({
    provider,
    session,
    warn: (message) => warnings.push(message),
  });
  await assert.rejects(() => collect(agent.run('hi')), /disk full/);
  assert.equal(calls, 1);
  assert.deepEqual(warnings, []);
  assert.deepEqual(session.messages, [
    { role: 'user', content: [{ type: 'text', text: 'hi' }] },
  ]);
});

test('正常路径写入失败后 finally 因 written 守卫不再重试', async () => {
  const session = new InMemorySession();
  let calls = 0;
  session.appendThinking = () => {
    calls += 1;
    throw new Error(`fail-${calls}`);
  };
  const provider = new FakeProvider([
    [
      { type: 'reasoning_delta', text: '思考' },
      { type: 'text_delta', text: '答' },
      { type: 'finish', reason: 'stop' },
    ],
  ]);
  const warnings: string[] = [];
  const agent = createAgent({
    provider,
    session,
    warn: (message) => warnings.push(message),
  });
  await assert.rejects(() => collect(agent.run('hi')), /fail-1/);
  // 正常路径失败后 written 已置位，finally 不应再次补写
  assert.equal(calls, 1);
  assert.equal(warnings.length, 0);
});

test('Provider 在 reasoning_delta 后抛错时 finally 补写思考且不输出补写告警', async () => {
  const provider: Provider = {
    name: 'throwing',
    async *stream(): AsyncGenerator<ProviderEvent> {
      yield { type: 'reasoning_delta', text: '已收到的思考' };
      throw new Error('network down');
    },
  };
  const session = new InMemorySession();
  const warnings: string[] = [];
  const agent = createAgent({
    provider,
    session,
    warn: (message) => warnings.push(message),
  });
  await assert.rejects(() => collect(agent.run('hi')), /network down/);
  assert.equal(session.thinking.length, 1);
  assert.equal(session.thinking[0]?.text, '已收到的思考');
  assert.equal(session.thinking[0]?.step, 1);
  assert.deepEqual(warnings, []);
});

test('Provider 异常且补写思考失败时输出告警并保留原始错误', async () => {
  const provider: Provider = {
    name: 'throwing',
    async *stream(): AsyncGenerator<ProviderEvent> {
      yield { type: 'reasoning_delta', text: '思考' };
      throw new Error('stream broken');
    },
  };
  const session = new InMemorySession();
  session.appendThinking = () => {
    throw new Error('io error');
  };
  const warnings: string[] = [];
  const agent = createAgent({
    provider,
    session,
    warn: (message) => warnings.push(message),
  });
  await assert.rejects(() => collect(agent.run('hi')), /stream broken/);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0] ?? '', /思考记录补写失败.*io error/);
});

test('未注入 warn 时补写失败默认经 console.warn 输出 [agent] 前缀告警', async () => {
  const provider: Provider = {
    name: 'throwing',
    async *stream(): AsyncGenerator<ProviderEvent> {
      yield { type: 'reasoning_delta', text: '思考' };
      throw new Error('stream broken');
    },
  };
  const session = new InMemorySession();
  session.appendThinking = () => {
    throw new Error('io error');
  };
  const captured: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    captured.push(args.map(String).join(' '));
  };
  try {
    const agent = createAgent({ provider, session });
    await assert.rejects(() => collect(agent.run('hi')), /stream broken/);
  } finally {
    console.warn = originalWarn;
  }
  assert.equal(captured.length, 1);
  assert.match(captured[0] ?? '', /^\[agent\] 思考记录补写失败/);
});

test('思考记录超过 maxBytes 按 UTF-8 字符边界截断并标记 truncated', async () => {
  const text = 'a中😀b';
  const provider = new FakeProvider([
    [
      { type: 'reasoning_delta', text },
      { type: 'text_delta', text: '答' },
      { type: 'finish', reason: 'stop' },
    ],
  ]);
  // 'a'=1, '中'=3, '😀'=4, 'b'=1；maxBytes=4 时应截到 'a中'（4 字节），不切断 😀
  const agent = createAgent({ provider, thinking: { maxBytes: 4 } });
  await collect(agent.run('hi'));
  const record: ThinkingRecord | undefined = agent.session.thinking[0];
  assert.ok(record !== undefined);
  assert.equal(record.text, 'a中');
  assert.equal(Buffer.byteLength(record.text, 'utf8'), 4);
  assert.equal(record.text.includes('\uFFFD'), false);
  assert.equal(record.truncated, true);
});

test('未超限思考记录不携带 truncated 字段', async () => {
  const provider = new FakeProvider([
    [
      { type: 'reasoning_delta', text: '短' },
      { type: 'text_delta', text: '答' },
      { type: 'finish', reason: 'stop' },
    ],
  ]);
  const agent = createAgent({ provider, thinking: { maxBytes: 1024 } });
  await collect(agent.run('hi'));
  assert.equal('truncated' in (agent.session.thinking[0] ?? {}), false);
});

test('思考耗时在最后一个 reasoning_delta 停表，不包含正文生成时间', async () => {
  mock.timers.enable({ apis: ['Date'], now: 0 });
  try {
    const provider: Provider = {
      name: 'timed',
      async *stream(): AsyncGenerator<ProviderEvent> {
        yield { type: 'reasoning_delta', text: 'a' };
        mock.timers.tick(100);
        yield { type: 'reasoning_delta', text: 'b' };
        mock.timers.tick(500);
        yield { type: 'text_delta', text: 'x' };
        mock.timers.tick(1000);
        yield { type: 'finish', reason: 'stop' };
      },
    };
    const agent = createAgent({ provider });
    await collect(agent.run('hi'));
    assert.equal(agent.session.thinking[0]?.durationMs, 100);
  } finally {
    mock.timers.reset();
  }
});

test('Provider 异常且 persist=false 时不写入思考记录', async () => {
  const provider: Provider = {
    name: 'throwing',
    async *stream(): AsyncGenerator<ProviderEvent> {
      yield { type: 'reasoning_delta', text: '思考' };
      throw new Error('stream broken');
    },
  };
  const agent = createAgent({ provider, thinking: { persist: false } });
  await assert.rejects(() => collect(agent.run('hi')), /stream broken/);
  assert.equal(agent.session.thinking.length, 0);
});

test('step 级思考状态隔离：第 1 步正常、第 2 步抛错时各自记录独立', async () => {
  const registry = new ToolRegistry();
  registry.register({
    name: 'noop',
    description: 'noop',
    inputSchema: { type: 'object' },
    execute: () => 'ok',
  });
  mock.timers.enable({ apis: ['Date'], now: 0 });
  try {
    const provider: Provider = {
      name: 'step-throw',
      async *stream(request: ChatRequest): AsyncGenerator<ProviderEvent> {
        const last = request.messages[request.messages.length - 1];
        const hasToolResult =
          last?.content.some((block) => block.type === 'tool_result') === true;
        if (!hasToolResult) {
          yield { type: 'reasoning_delta', text: '第一' };
          mock.timers.tick(30);
          yield { type: 'reasoning_delta', text: '步' };
          yield { type: 'tool_call', call: { id: 'call-1', name: 'noop', input: {} } };
          yield { type: 'finish', reason: 'tool_calls' };
          return;
        }
        yield { type: 'reasoning_delta', text: '第二' };
        mock.timers.tick(70);
        yield { type: 'reasoning_delta', text: '步' };
        throw new ProviderError('broken', { code: 'PROVIDER_STREAM_INCOMPLETE' });
      },
    };
    const agent = createAgent({ provider, tools: registry });
    await assert.rejects(
      () => collect(agent.run('hi')),
      (error: unknown) => error instanceof ProviderError,
    );
    assert.deepEqual(
      agent.session.thinking.map((record) => ({
        step: record.step,
        text: record.text,
        durationMs: record.durationMs,
      })),
      [
        { step: 1, text: '第一步', durationMs: 30 },
        { step: 2, text: '第二步', durationMs: 70 },
      ],
    );
  } finally {
    mock.timers.reset();
  }
});

test('思考文本不进入后续模型请求体', async () => {
  const registry = new ToolRegistry();
  registry.register({
    name: 'noop',
    description: 'noop',
    inputSchema: { type: 'object' },
    execute: () => 'ok',
  });
  const provider = new FakeProvider([
    [
      { type: 'reasoning_delta', text: '机密思考内容' },
      { type: 'tool_call', call: { id: 'call-1', name: 'noop', input: {} } },
      { type: 'finish', reason: 'tool_calls' },
    ],
    [
      { type: 'text_delta', text: '完成' },
      { type: 'finish', reason: 'stop' },
    ],
  ]);
  const agent = createAgent({ provider, tools: registry });
  await collect(agent.run('hi'));
  assert.equal(provider.requests.length, 2);
  assert.equal(JSON.stringify(provider.requests[1]).includes('机密思考内容'), false);
  assert.equal(JSON.stringify(agent.session.messages).includes('机密思考内容'), false);
});

test('finish_reason=max_tokens 且无正文无工具：不写 assistant，run_end 为 empty_output，思考仍落盘', async () => {
  const provider = new FakeProvider([
    [
      { type: 'reasoning_delta', text: '耗尽预算的思考' },
      { type: 'finish', reason: 'max_tokens' },
    ],
  ]);
  const agent = createAgent({ provider });
  const events = await collect(agent.run('hi'));
  assert.deepEqual(events.at(-1), { type: 'run_end', reason: 'empty_output' });
  assert.deepEqual(agent.session.messages, [
    { role: 'user', content: [{ type: 'text', text: 'hi' }] },
  ]);
  assert.equal(agent.session.thinking.length, 1);
  assert.equal(agent.session.thinking[0]?.text, '耗尽预算的思考');
});

test('finish_reason=max_tokens 且有正文、续写关闭：保留 assistant 并返回 max_tokens', async () => {
  const provider = new FakeProvider([
    [
      { type: 'text_delta', text: '半截回复' },
      { type: 'finish', reason: 'max_tokens' },
    ],
  ]);
  const agent = createAgent({ provider });
  const events = await collect(agent.run('hi'));
  assert.deepEqual(events.at(-1), { type: 'run_end', reason: 'max_tokens' });
  assert.deepEqual(agent.session.messages, [
    { role: 'user', content: [{ type: 'text', text: 'hi' }] },
    { role: 'assistant', content: [{ type: 'text', text: '半截回复' }] },
  ]);
});

test('续写开启：写入合成 user 提示、次数不超过 maxCount，耗尽后返回 max_tokens', async () => {
  const provider = new FakeProvider([
    [
      { type: 'text_delta', text: 'a' },
      { type: 'finish', reason: 'max_tokens' },
    ],
    [
      { type: 'text_delta', text: 'b' },
      { type: 'finish', reason: 'max_tokens' },
    ],
    [
      { type: 'text_delta', text: 'c' },
      { type: 'finish', reason: 'max_tokens' },
    ],
  ]);
  const agent = createAgent({
    provider,
    maxSteps: 5,
    continuation: { enabled: true, maxCount: 2 },
  });
  const events = await collect(agent.run('hi'));
  assert.deepEqual(events.at(-1), { type: 'run_end', reason: 'max_tokens' });
  assert.equal(provider.requests.length, 3);
  assert.deepEqual(provider.requests[1]?.messages, [
    { role: 'user', content: [{ type: 'text', text: 'hi' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'a' }] },
    { role: 'user', content: [{ type: 'text', text: CONTINUATION_USER_PROMPT }] },
  ]);
  assert.deepEqual(agent.session.messages, [
    { role: 'user', content: [{ type: 'text', text: 'hi' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'a' }] },
    { role: 'user', content: [{ type: 'text', text: CONTINUATION_USER_PROMPT }] },
    { role: 'assistant', content: [{ type: 'text', text: 'b' }] },
    { role: 'user', content: [{ type: 'text', text: CONTINUATION_USER_PROMPT }] },
    { role: 'assistant', content: [{ type: 'text', text: 'c' }] },
  ]);
  // step_start / step_end 各 3 次，续写消耗 step 预算
  assert.equal(events.filter((event) => event.type === 'step_start').length, 3);
  assert.equal(events.filter((event) => event.type === 'step_end').length, 3);
});

test('续写消耗 maxSteps 预算：最后一步命中 max_tokens 时不再续写', async () => {
  const provider = new FakeProvider([
    [
      { type: 'text_delta', text: 'a' },
      { type: 'finish', reason: 'max_tokens' },
    ],
    [
      { type: 'text_delta', text: 'b' },
      { type: 'finish', reason: 'max_tokens' },
    ],
  ]);
  const agent = createAgent({
    provider,
    maxSteps: 2,
    continuation: { enabled: true, maxCount: 5 },
  });
  const events = await collect(agent.run('hi'));
  assert.deepEqual(events.at(-1), { type: 'run_end', reason: 'max_tokens' });
  assert.equal(provider.requests.length, 2);
  assert.equal(agent.session.messages.length, 4);
  assert.equal(
    agent.session.messages.filter(
      (message) =>
        message.role === 'user' &&
        message.content.some(
          (block) => block.type === 'text' && block.text === CONTINUATION_USER_PROMPT,
        ),
    ).length,
    1,
  );
});

test('续写后命中空输出：返回 empty_output 且保留已产出的部分正文', async () => {
  const provider = new FakeProvider([
    [
      { type: 'text_delta', text: '部分正文' },
      { type: 'finish', reason: 'max_tokens' },
    ],
    [{ type: 'finish', reason: 'max_tokens' }],
  ]);
  const agent = createAgent({
    provider,
    continuation: { enabled: true, maxCount: 2 },
  });
  const events = await collect(agent.run('hi'));
  assert.deepEqual(events.at(-1), { type: 'run_end', reason: 'empty_output' });
  assert.deepEqual(agent.session.messages, [
    { role: 'user', content: [{ type: 'text', text: 'hi' }] },
    { role: 'assistant', content: [{ type: 'text', text: '部分正文' }] },
    { role: 'user', content: [{ type: 'text', text: CONTINUATION_USER_PROMPT }] },
  ]);
});

test('纯空 stop 返回 empty_output 且不写入空 assistant 消息', async () => {
  const provider = new FakeProvider([
    [
      { type: 'reasoning_delta', text: '只有思考' },
      { type: 'finish', reason: 'stop' },
    ],
  ]);
  const agent = createAgent({ provider });
  const events = await collect(agent.run('hi'));
  assert.deepEqual(events.at(-1), { type: 'run_end', reason: 'empty_output' });
  assert.deepEqual(agent.session.messages, [
    { role: 'user', content: [{ type: 'text', text: 'hi' }] },
  ]);
  assert.equal(agent.session.thinking.length, 1);
});

test('无 finish 事件但有正文时按 stop 语义处理为 completed', async () => {
  const provider = new FakeProvider([[{ type: 'text_delta', text: '答' }]]);
  const agent = createAgent({ provider });
  const events = await collect(agent.run('hi'));
  assert.deepEqual(events.at(-1), { type: 'run_end', reason: 'completed' });
});

function createOffloadProject(t: TestContext): { root: string; dir: string } {
  const root = mkdtempSync(path.join(tmpdir(), 'harness-agent-offload-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, dir: path.join(root, '.harness', 'results') };
}

test('大工具结果在 tool_end 事件与会话 tool_result 中均替换为 stub，原文落盘', async (t) => {
  const { root, dir } = createOffloadProject(t);
  const large = 'A'.repeat(200);
  const registry = new ToolRegistry();
  registry.register({
    name: 'big',
    description: 'big',
    inputSchema: { type: 'object' },
    execute: () => large,
  });
  const provider = new FakeProvider([
    [
      { type: 'tool_call', call: { id: 'call-1', name: 'big', input: {} } },
      { type: 'finish', reason: 'tool_calls' },
    ],
    [
      { type: 'text_delta', text: '完成' },
      { type: 'finish', reason: 'stop' },
    ],
  ]);
  const agent = createAgent({
    provider,
    tools: registry,
    resultOffload: { dir, thresholdBytes: 32, previewBytes: 16, projectRoot: root },
  });
  const events = await collect(agent.run('go'));

  const toolEnd = events.find((event) => event.type === 'tool_end');
  assert.ok(toolEnd !== undefined && toolEnd.type === 'tool_end');
  assert.equal(toolEnd.result.isError, false);
  assert.match(toolEnd.result.content, /^\[tool result stored: 200 bytes\]\nfile: /);
  assert.match(toolEnd.result.content, /\[omitted 184 bytes;/);

  const toolResultMessage = agent.session.messages[2];
  assert.ok(toolResultMessage !== undefined);
  const block = toolResultMessage.content[0];
  assert.ok(block !== undefined && block.type === 'tool_result');
  assert.equal(block.content, toolEnd.result.content);
  assert.equal(block.isError, false);

  const fileLine = toolEnd.result.content.split('\n')[1] ?? '';
  const filePath = fileLine.replace('file: ', '');
  assert.equal(readFileSync(filePath, 'utf8'), large);
  assert.equal(path.dirname(filePath), path.join(realpathSync(root), '.harness', 'results'));
});

test('小工具结果不外置；工具抛错的大错误文本同样外置且保留 isError', async (t) => {
  const { root, dir } = createOffloadProject(t);
  const registry = new ToolRegistry();
  registry.register({
    name: 'small',
    description: 'small',
    inputSchema: { type: 'object' },
    execute: () => 'ok',
  });
  registry.register({
    name: 'failbig',
    description: 'failbig',
    inputSchema: { type: 'object' },
    execute: () => {
      throw new Error('E'.repeat(120));
    },
  });
  const provider = new FakeProvider([
    [
      { type: 'tool_call', call: { id: 'call-1', name: 'small', input: {} } },
      { type: 'finish', reason: 'tool_calls' },
    ],
    [
      { type: 'tool_call', call: { id: 'call-2', name: 'failbig', input: {} } },
      { type: 'finish', reason: 'tool_calls' },
    ],
    [
      { type: 'text_delta', text: '完成' },
      { type: 'finish', reason: 'stop' },
    ],
  ]);
  const agent = createAgent({
    provider,
    tools: registry,
    resultOffload: { dir, thresholdBytes: 32, previewBytes: 16, projectRoot: root },
  });
  const events = await collect(agent.run('go'));
  const ends = events.filter((event) => event.type === 'tool_end');
  assert.equal(ends.length, 2);
  const smallEnd = ends[0];
  const bigEnd = ends[1];
  assert.ok(smallEnd !== undefined && smallEnd.type === 'tool_end');
  assert.ok(bigEnd !== undefined && bigEnd.type === 'tool_end');
  assert.deepEqual(smallEnd.result, { callId: 'call-1', content: 'ok', isError: false });
  assert.equal(bigEnd.result.isError, true);
  assert.match(bigEnd.result.content, /^\[tool result stored: 120 bytes\]/);
});

test('兜底错误路径（未注册工具/参数校验失败）不经过外置', async (t) => {
  const { root, dir } = createOffloadProject(t);
  const registry = new ToolRegistry();
  registry.register({
    name: 'strict',
    description: 'strict',
    inputSchema: {
      type: 'object',
      properties: { value: { type: 'string' } },
      required: ['value'],
      additionalProperties: false,
    },
    execute: () => 'ok',
  });
  const longName = `missing_${'x'.repeat(80)}`;
  const provider = new FakeProvider([
    [
      { type: 'tool_call', call: { id: 'call-1', name: longName, input: {} } },
      { type: 'finish', reason: 'tool_calls' },
    ],
    [
      { type: 'tool_call', call: { id: 'call-2', name: 'strict', input: { extra: 'y'.repeat(80) } } },
      { type: 'finish', reason: 'tool_calls' },
    ],
    [
      { type: 'text_delta', text: '完成' },
      { type: 'finish', reason: 'stop' },
    ],
  ]);
  const agent = createAgent({
    provider,
    tools: registry,
    resultOffload: { dir, thresholdBytes: 32, previewBytes: 16, projectRoot: root },
  });
  const events = await collect(agent.run('go'));
  const ends = events.filter((event) => event.type === 'tool_end');
  for (const end of ends) {
    assert.equal(end.type, 'tool_end');
    assert.equal(end.result.isError, true);
    assert.equal(end.result.content.startsWith('[tool result stored:'), false);
  }
});

test('resultOffload.warn 显式提供时透传失败降级告警', async (t) => {
  const { root } = createOffloadProject(t);
  const registry = new ToolRegistry();
  registry.register({
    name: 'big',
    description: 'big',
    inputSchema: { type: 'object' },
    execute: () => 'B'.repeat(200),
  });
  const provider = new FakeProvider([
    [
      { type: 'tool_call', call: { id: 'call-1', name: 'big', input: {} } },
      { type: 'finish', reason: 'tool_calls' },
    ],
    [
      { type: 'text_delta', text: '完成' },
      { type: 'finish', reason: 'stop' },
    ],
  ]);
  const warnings: string[] = [];
  const agent = createAgent({
    provider,
    tools: registry,
    resultOffload: {
      dir: path.join(root, '..', 'escape'),
      thresholdBytes: 32,
      previewBytes: 16,
      projectRoot: root,
      warn: (message) => warnings.push(message),
    },
  });
  const events = await collect(agent.run('go'));
  const end = events.find((event) => event.type === 'tool_end');
  assert.ok(end !== undefined && end.type === 'tool_end');
  assert.equal(end.result.content, 'B'.repeat(200));
  assert.equal(warnings.length, 1);
  assert.match(warnings[0] ?? '', /^工具结果外置失败，已回退为原样返回：/);
});
