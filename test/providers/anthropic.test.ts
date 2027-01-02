import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { ProviderError } from '../../src/errors.ts';
import { AnthropicProvider } from '../../src/providers/anthropic.ts';
import type { ChatRequest, ProviderEvent } from '../../src/types.ts';

function eventStream(events: unknown[]): Response {
  const encoder = new TextEncoder();
  const payload = events
    .map((event) => `event: message\ndata: ${JSON.stringify(event)}\n\n`)
    .join('');
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(payload));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

async function collect(provider: AnthropicProvider, request: ChatRequest, signal?: AbortSignal): Promise<ProviderEvent[]> {
  const events: ProviderEvent[] = [];
  for await (const event of provider.stream(request, signal)) {
    events.push(event);
  }
  return events;
}

test('AnthropicProvider 转换请求并聚合文本与工具调用流', async () => {
  let capturedUrl = '';
  let capturedHeaders: Headers | undefined;
  let capturedBody: Record<string, unknown> | undefined;
  const fakeFetch = (async (input, init) => {
    capturedUrl = String(input);
    capturedHeaders = new Headers(init?.headers);
    capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return eventStream([
      {
        type: 'message_start',
        message: { usage: { input_tokens: 10, output_tokens: 1 } },
      },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: '你好' },
      },
      { type: 'content_block_stop', index: 0 },
      {
        type: 'content_block_start',
        index: 1,
        content_block: { type: 'tool_use', id: 'toolu_2', name: 'look_weather', input: {} },
      },
      {
        type: 'content_block_delta',
        index: 1,
        delta: { type: 'input_json_delta', partial_json: '{"city":"' },
      },
      {
        type: 'content_block_delta',
        index: 1,
        delta: { type: 'input_json_delta', partial_json: '北京"}' },
      },
      { type: 'content_block_stop', index: 1 },
      {
        type: 'message_delta',
        delta: { stop_reason: 'tool_use' },
        usage: { output_tokens: 20 },
      },
      { type: 'message_stop' },
    ]);
  }) satisfies typeof fetch;

  const provider = new AnthropicProvider({
    baseUrl: 'https://api.anthropic.com/v1/',
    apiKey: 'sk-ant-test',
    model: 'claude-test',
    fetch: fakeFetch,
  });
  const events = await collect(provider, {
    system: '系统提示',
    messages: [
      { role: 'user', content: [{ type: 'text', text: '你好' }] },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: '查询天气' },
          { type: 'tool_use', id: 'toolu_1', name: 'weather', input: { city: '上海' } },
        ],
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', toolUseId: 'toolu_1', content: '晴', isError: false }],
      },
    ],
    tools: [
      {
        name: 'weather',
        description: '查询天气',
        inputSchema: {
          type: 'object',
          properties: { city: { type: 'string' } },
          required: ['city'],
        },
      },
    ],
    maxTokens: 512,
    temperature: 0.2,
  });

  assert.equal(capturedUrl, 'https://api.anthropic.com/v1/messages');
  assert.equal(capturedHeaders?.get('x-api-key'), 'sk-ant-test');
  assert.equal(capturedHeaders?.get('anthropic-version'), '2023-06-01');
  assert.equal(capturedHeaders?.get('content-type'), 'application/json');
  assert.equal(capturedBody?.model, 'claude-test');
  assert.equal(capturedBody?.max_tokens, 512);
  assert.equal(capturedBody?.stream, true);
  assert.equal(capturedBody?.temperature, 0.2);
  assert.deepEqual(capturedBody?.system, [
    { type: 'text', text: '系统提示', cache_control: { type: 'ephemeral' } },
  ]);
  assert.deepEqual(capturedBody?.tools, [
    {
      name: 'weather',
      description: '查询天气',
      input_schema: {
        type: 'object',
        properties: { city: { type: 'string' } },
        required: ['city'],
      },
      cache_control: { type: 'ephemeral' },
    },
  ]);
  assert.deepEqual(capturedBody?.messages, [
    {
      role: 'user',
      content: [{ type: 'text', text: '你好', cache_control: { type: 'ephemeral' } }],
    },
    {
      role: 'assistant',
      content: [
        { type: 'text', text: '查询天气' },
        { type: 'tool_use', id: 'toolu_1', name: 'weather', input: { city: '上海' } },
      ],
    },
    {
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: 'toolu_1',
          content: '晴',
          is_error: false,
          cache_control: { type: 'ephemeral' },
        },
      ],
    },
  ]);

  assert.deepEqual(events, [
    { type: 'text_delta', text: '你好' },
    {
      type: 'tool_call',
      call: { id: 'toolu_2', name: 'look_weather', input: { city: '北京' } },
    },
    { type: 'usage', usage: { inputTokens: 10, outputTokens: 20 } },
    { type: 'finish', reason: 'tool_calls' },
  ]);
});

test('AnthropicProvider 默认 max_tokens 并在 HTTP 错误时抛出 ProviderError', async () => {
  let body: Record<string, unknown> | undefined;
  const okFetch = (async (_input, init) => {
    body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return eventStream([
      { type: 'message_start', message: { usage: { input_tokens: 2, output_tokens: 1 } } },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } },
      { type: 'message_stop' },
    ]);
  }) satisfies typeof fetch;
  const provider = new AnthropicProvider({
    baseUrl: 'https://api.anthropic.com/v1',
    apiKey: 'key',
    model: 'claude-test',
    fetch: okFetch,
  });
  const events = await collect(provider, {
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
  });
  assert.equal(body?.max_tokens, 4096);
  assert.equal('system' in (body ?? {}), false);
  assert.equal('tools' in (body ?? {}), false);
  assert.deepEqual(events, [
    { type: 'usage', usage: { inputTokens: 2, outputTokens: 3 } },
    { type: 'finish', reason: 'stop' },
  ]);

  const failingProvider = new AnthropicProvider({
    baseUrl: 'https://api.anthropic.com/v1',
    apiKey: 'key',
    model: 'claude-test',
    maxRetries: 0,
    fetch: (async () => new Response('overloaded', { status: 529 })) satisfies typeof fetch,
  });
  await assert.rejects(
    () =>
      collect(failingProvider, {
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      }),
    (error: unknown) => {
      assert.ok(error instanceof ProviderError);
      assert.equal(error.code, 'PROVIDER_HTTP_ERROR');
      assert.equal(error.status, 529);
      assert.match(error.message, /overloaded/);
      return true;
    },
  );
});

test('AnthropicProvider 汇总缓存读写 token 到 Usage', async () => {
  const fakeFetch = (async () =>
    eventStream([
      {
        type: 'message_start',
        message: {
          usage: {
            input_tokens: 10,
            cache_creation_input_tokens: 100,
            cache_read_input_tokens: 900,
            output_tokens: 1,
          },
        },
      },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } },
      { type: 'message_stop' },
    ])) satisfies typeof fetch;
  const provider = new AnthropicProvider({
    baseUrl: 'https://api.anthropic.com/v1',
    apiKey: 'key',
    model: 'claude-test',
    fetch: fakeFetch,
  });

  const events = await collect(provider, {
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
  });

  assert.deepEqual(events, [
    {
      type: 'usage',
      usage: {
        inputTokens: 1010,
        outputTokens: 5,
        cacheReadInputTokens: 900,
        cacheCreationInputTokens: 100,
      },
    },
    { type: 'finish', reason: 'stop' },
  ]);
});

test('AnthropicProvider 对 529 响应重试后成功', async () => {
  let attempts = 0;
  const fakeFetch = (async () => {
    attempts += 1;
    if (attempts === 1) {
      return new Response('overloaded', { status: 529 });
    }
    return eventStream([
      { type: 'message_start', message: { usage: { input_tokens: 2, output_tokens: 1 } } },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } },
      { type: 'message_stop' },
    ]);
  }) satisfies typeof fetch;
  const provider = new AnthropicProvider({
    baseUrl: 'https://api.anthropic.com/v1',
    apiKey: 'key',
    model: 'claude-test',
    fetch: fakeFetch,
    maxRetries: 2,
    retryBaseDelayMs: 1,
  });

  const events = await collect(provider, {
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
  });
  assert.equal(attempts, 2);
  assert.equal(events.at(-1)?.type, 'finish');
});

test('AnthropicProvider 提示缓存断点不超过 4 个且覆盖消息历史', async () => {
  let body: Record<string, unknown> | undefined;
  const fakeFetch = (async (_input, init) => {
    body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return eventStream([
      { type: 'message_start', message: { usage: { input_tokens: 2, output_tokens: 1 } } },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
      { type: 'message_stop' },
    ]);
  }) satisfies typeof fetch;
  const provider = new AnthropicProvider({
    baseUrl: 'https://api.anthropic.com/v1',
    apiKey: 'key',
    model: 'claude-test',
    fetch: fakeFetch,
  });

  await collect(provider, {
    system: '系统',
    tools: [
      { name: 'noop', description: 'noop', inputSchema: { type: 'object' } },
    ],
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'm1' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'a1' }] },
      { role: 'user', content: [{ type: 'text', text: 'm2' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'a2' }] },
      { role: 'user', content: [{ type: 'text', text: 'm3' }] },
    ],
  });

  const serialized = JSON.stringify(body);
  const breakpointCount = (serialized.match(/cache_control/g) ?? []).length;
  assert.equal(breakpointCount, 4);
  const messages = body?.messages as Array<{ role: string; content: Array<{ text?: string; cache_control?: unknown }> }>;
  assert.equal(messages.at(-1)?.content.at(-1)?.cache_control !== undefined, true);
  assert.equal(messages.at(-3)?.content.at(-1)?.cache_control !== undefined, true);
  assert.equal(messages.at(-5)?.content.at(-1)?.cache_control, undefined);
});

test('AnthropicProvider 处理流内错误与预取消信号', async () => {
  const provider = new AnthropicProvider({
    baseUrl: 'https://api.anthropic.com/v1',
    apiKey: 'key',
    model: 'claude-test',
    fetch: (async () =>
      eventStream([
        { type: 'error', error: { type: 'overloaded_error', message: 'try later' } },
      ])) satisfies typeof fetch,
  });
  await assert.rejects(
    () =>
      collect(provider, {
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      }),
    (error: unknown) => error instanceof ProviderError && error.code === 'PROVIDER_STREAM_ERROR',
  );

  let called = false;
  const abortProvider = new AnthropicProvider({
    baseUrl: 'https://api.anthropic.com/v1',
    apiKey: 'key',
    model: 'claude-test',
    fetch: (async () => {
      called = true;
      return eventStream([]);
    }) satisfies typeof fetch,
  });
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () =>
      collect(
        abortProvider,
        { messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] },
        controller.signal,
      ),
    (error: unknown) => error instanceof Error && error.name === 'AbortError',
  );
  assert.equal(called, false);
});

test('AnthropicProvider 将 thinking_delta 映射为 reasoning_delta 并忽略 signature/redacted', async () => {
  const fakeFetch = (async () =>
    eventStream([
      { type: 'message_start', message: { usage: { input_tokens: 2, output_tokens: 1 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'thinking_delta', thinking: '先想' },
      },
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'thinking_delta', thinking: '' },
      },
      { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig' } },
      { type: 'content_block_stop', index: 0 },
      {
        type: 'content_block_start',
        index: 1,
        content_block: { type: 'redacted_thinking', data: 'xxx' },
      },
      { type: 'content_block_stop', index: 1 },
      { type: 'content_block_start', index: 2, content_block: { type: 'text', text: '' } },
      {
        type: 'content_block_delta',
        index: 2,
        delta: { type: 'text_delta', text: '再答' },
      },
      { type: 'content_block_stop', index: 2 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } },
      { type: 'message_stop' },
    ])) satisfies typeof fetch;
  const provider = new AnthropicProvider({
    baseUrl: 'https://api.anthropic.com/v1',
    apiKey: 'key',
    model: 'claude-test',
    fetch: fakeFetch,
  });

  const events = await collect(provider, {
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
  });
  assert.deepEqual(events, [
    { type: 'reasoning_delta', text: '先想' },
    { type: 'text_delta', text: '再答' },
    { type: 'usage', usage: { inputTokens: 2, outputTokens: 3 } },
    { type: 'finish', reason: 'stop' },
  ]);
});

test('Anthropic 无 stop_reason 且仅有思考时抛 PROVIDER_STREAM_INCOMPLETE，有正文时维持 stop', async () => {
  const thinkingOnly = new AnthropicProvider({
    baseUrl: 'https://api.anthropic.com/v1',
    apiKey: 'key',
    model: 'claude-test',
    fetch: (async () =>
      eventStream([
        { type: 'message_start', message: { usage: { input_tokens: 2, output_tokens: 1 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
        {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'thinking_delta', thinking: '只有思考' },
        },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_stop' },
      ])) satisfies typeof fetch,
  });
  await assert.rejects(
    () =>
      collect(thinkingOnly, {
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      }),
    (error: unknown) =>
      error instanceof ProviderError && error.code === 'PROVIDER_STREAM_INCOMPLETE',
  );

  const textOnly = new AnthropicProvider({
    baseUrl: 'https://api.anthropic.com/v1',
    apiKey: 'key',
    model: 'claude-test',
    fetch: (async () =>
      eventStream([
        { type: 'message_start', message: { usage: { input_tokens: 2, output_tokens: 1 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '正文' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_stop' },
      ])) satisfies typeof fetch,
  });
  const events = await collect(textOnly, {
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
  });
  assert.deepEqual(events, [
    { type: 'text_delta', text: '正文' },
    { type: 'usage', usage: { inputTokens: 2, outputTokens: 1 } },
    { type: 'finish', reason: 'stop' },
  ]);
});
