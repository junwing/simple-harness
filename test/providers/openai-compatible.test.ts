import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { ProviderError } from '../../src/errors.ts';
import { OpenAICompatibleProvider } from '../../src/providers/openai-compatible.ts';
import type { OpenAICompatibleProviderOptions } from '../../src/providers/openai-compatible.ts';
import type { ChatRequest, ProviderEvent } from '../../src/types.ts';

const request: ChatRequest = {
  messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
};

function sseResponse(chunks: string[], status = 200): Response {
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
    status,
    headers: { 'content-type': 'text/event-stream' },
  });
}

function dataLine(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

async function collect(events: AsyncIterable<ProviderEvent>): Promise<ProviderEvent[]> {
  const result: ProviderEvent[] = [];
  for await (const event of events) {
    result.push(event);
  }
  return result;
}

function createProvider(
  fetchImpl: typeof fetch,
  options: Partial<OpenAICompatibleProviderOptions> = {},
): OpenAICompatibleProvider {
  return new OpenAICompatibleProvider({
    baseUrl: 'https://example.test/v1',
    apiKey: 'test-key',
    model: 'test-model',
    fetch: fetchImpl,
    maxRetries: 0,
    ...options,
  });
}

test('把规范消息转换为 OpenAI Chat Completions 请求', async () => {
  let capturedUrl = '';
  let capturedInit: RequestInit | undefined;
  const fakeFetch = (async (input, init) => {
    capturedUrl = String(input);
    capturedInit = init;
    return sseResponse([
      dataLine({ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }),
      'data: [DONE]\n\n',
    ]);
  }) satisfies typeof fetch;

  const provider = new OpenAICompatibleProvider({
    baseUrl: 'https://example.test/v1/',
    apiKey: 'secret',
    model: 'test-model',
    fetch: fakeFetch,
  });

  const events = await collect(
    provider.stream({
      system: '你是助手',
      messages: [
        { role: 'user', content: [{ type: 'text', text: '北京天气？' }] },
        {
          role: 'assistant',
          content: [
            { type: 'text', text: '我来查一下。' },
            { type: 'tool_use', id: 'call_1', name: 'get_weather', input: { city: '北京' } },
          ],
        },
        {
          role: 'user',
          content: [
            { type: 'text', text: '谢谢' },
            { type: 'tool_result', toolUseId: 'call_1', content: '晴 25℃' },
          ],
        },
      ],
      tools: [
        {
          name: 'get_weather',
          description: '查询天气',
          inputSchema: {
            type: 'object',
            properties: { city: { type: 'string' } },
            required: ['city'],
          },
        },
      ],
      maxTokens: 256,
      temperature: 0.2,
    }),
  );

  assert.deepEqual(events, [
    { type: 'text_delta', text: 'ok' },
    { type: 'finish', reason: 'stop' },
  ]);
  assert.equal(capturedUrl, 'https://example.test/v1/chat/completions');
  assert.deepEqual(capturedInit?.headers, {
    'content-type': 'application/json',
    accept: 'text/event-stream',
    authorization: 'Bearer secret',
  });
  assert.deepEqual(JSON.parse(String(capturedInit?.body)), {
    model: 'test-model',
    stream: true,
    stream_options: { include_usage: true },
    messages: [
      { role: 'system', content: '你是助手' },
      { role: 'user', content: '北京天气？' },
      {
        role: 'assistant',
        content: '我来查一下。',
        tool_calls: [
          {
            id: 'call_1',
            type: 'function',
            function: { name: 'get_weather', arguments: '{"city":"北京"}' },
          },
        ],
      },
      { role: 'tool', tool_call_id: 'call_1', content: '晴 25℃' },
      { role: 'user', content: '谢谢' },
    ],
    tools: [
      {
        type: 'function',
        function: {
          name: 'get_weather',
          description: '查询天气',
          parameters: {
            type: 'object',
            properties: { city: { type: 'string' } },
            required: ['city'],
          },
        },
      },
    ],
    max_tokens: 256,
    temperature: 0.2,
  });
});

test('解析分片的 SSE 文本流并输出 usage 与 finish', async () => {
  const fakeFetch = (async () =>
    sseResponse([
      'data: {"choices":[{"delta":{"content":"你"}}]}\r\n\r\n',
      ': keep-alive\n\n',
      'data:{"choices":[{"delta":{"content":"好"',
      '}}]}\n\n',
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":2}}\n\n',
      'data: [DONE]\n\n',
    ])) satisfies typeof fetch;

  const events = await collect(createProvider(fakeFetch).stream(request));

  assert.deepEqual(events, [
    { type: 'text_delta', text: '你' },
    { type: 'text_delta', text: '好' },
    { type: 'usage', usage: { inputTokens: 10, outputTokens: 2 } },
    { type: 'finish', reason: 'stop' },
  ]);
});

test('聚合分片的工具调用，并按 index 顺序输出', async () => {
  const fakeFetch = (async () =>
    sseResponse([
      dataLine({
        choices: [
          { delta: { tool_calls: [{ index: 0, id: 'call_a', function: { name: 'get_weather', arguments: '{"ci' } }] } },
        ],
      }),
      dataLine({
        choices: [
          { delta: { tool_calls: [{ index: 1, id: 'call_b', function: { name: 'get_time', arguments: '' } }] } },
        ],
      }),
      dataLine({
        choices: [
          { delta: { tool_calls: [{ index: 0, function: { arguments: 'ty":"北京"}' } }] } },
        ],
      }),
      dataLine({
        choices: [{ delta: {}, finish_reason: 'tool_calls' }],
        usage: { prompt_tokens: 20, completion_tokens: 8 },
      }),
      'data: [DONE]\n\n',
    ])) satisfies typeof fetch;

  const events = await collect(createProvider(fakeFetch).stream(request));

  assert.deepEqual(events, [
    { type: 'tool_call', call: { id: 'call_a', name: 'get_weather', input: { city: '北京' } } },
    { type: 'tool_call', call: { id: 'call_b', name: 'get_time', input: {} } },
    { type: 'usage', usage: { inputTokens: 20, outputTokens: 8 } },
    { type: 'finish', reason: 'tool_calls' },
  ]);
});

test('非 2xx 响应抛出带状态码与截断响应体的 ProviderError', async () => {
  const body = `rate limited: ${'x'.repeat(1000)}`;
  const fakeFetch = (async () =>
    new Response(body, {
      status: 429,
      headers: { 'content-type': 'text/plain' },
    })) satisfies typeof fetch;

  await assert.rejects(collect(createProvider(fakeFetch).stream(request)), (error: unknown) => {
    assert.ok(error instanceof ProviderError);
    assert.equal(error.code, 'PROVIDER_HTTP_ERROR');
    assert.equal(error.status, 429);
    assert.match(error.message, /HTTP 429/);
    assert.match(error.message, /rate limited/);
    assert.equal(error.message.length < 600, true);
    assert.equal(error.message.includes('test-key'), false);
    return true;
  });
});

test('流数据非法或包含错误载荷时抛出 ProviderError', async () => {
  const invalidJsonFetch = (async () => sseResponse(['data: {not json}\n\n'])) satisfies typeof fetch;
  await assert.rejects(
    collect(createProvider(invalidJsonFetch).stream(request)),
    (error: unknown) => error instanceof ProviderError && error.code === 'PROVIDER_STREAM_PARSE_ERROR',
  );

  const streamErrorFetch = (async () =>
    sseResponse([dataLine({ error: { message: 'quota exceeded' } })])) satisfies typeof fetch;
  await assert.rejects(collect(createProvider(streamErrorFetch).stream(request)), (error: unknown) => {
    assert.ok(error instanceof ProviderError);
    assert.equal(error.code, 'PROVIDER_STREAM_ERROR');
    assert.match(error.message, /quota exceeded/);
    return true;
  });
});

test('工具参数不是合法 JSON 对象时抛出 ProviderError', async () => {
  const invalidArgumentsFetch = (async () =>
    sseResponse([
      dataLine({
        choices: [
          {
            delta: {
              tool_calls: [{ index: 0, id: 'call_x', function: { name: 'echo', arguments: '{oops' } }],
            },
          },
        ],
      }),
    ])) satisfies typeof fetch;
  await assert.rejects(
    collect(createProvider(invalidArgumentsFetch).stream(request)),
    (error: unknown) => error instanceof ProviderError && error.code === 'PROVIDER_STREAM_PARSE_ERROR',
  );

  const nonObjectArgumentsFetch = (async () =>
    sseResponse([
      dataLine({
        choices: [
          {
            delta: {
              tool_calls: [{ index: 0, id: 'call_y', function: { name: 'echo', arguments: '["a"]' } }],
            },
          },
        ],
      }),
    ])) satisfies typeof fetch;
  await assert.rejects(
    collect(createProvider(nonObjectArgumentsFetch).stream(request)),
    (error: unknown) => error instanceof ProviderError && error.code === 'PROVIDER_STREAM_PARSE_ERROR',
  );
});

test('已中断的 signal 不会发起请求', async () => {
  let called = false;
  const fakeFetch = (async () => {
    called = true;
    return sseResponse([]);
  }) satisfies typeof fetch;
  const controller = new AbortController();
  controller.abort();

  await assert.rejects(
    collect(createProvider(fakeFetch).stream(request, controller.signal)),
    (error: unknown) => error instanceof Error && error.name === 'AbortError',
  );
  assert.equal(called, false);
});

test('推理模型使用 max_completion_tokens，兼容端点仍使用 max_tokens', async () => {
  const captured: Record<string, unknown>[] = [];
  const fakeFetch = (async (_input, init) => {
    captured.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return sseResponse([
      dataLine({ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }),
      'data: [DONE]\n\n',
    ]);
  }) satisfies typeof fetch;

  const reasoning = createProvider(fakeFetch, { model: 'o3-mini' });
  await collect(reasoning.stream({ ...request, maxTokens: 64 }));
  assert.equal(captured[0]?.max_completion_tokens, 64);
  assert.equal('max_tokens' in (captured[0] ?? {}), false);

  const compatible = createProvider(fakeFetch, { model: 'qwen-plus' });
  await collect(compatible.stream({ ...request, maxTokens: 64 }));
  assert.equal(captured[1]?.max_tokens, 64);
  assert.equal('max_completion_tokens' in (captured[1] ?? {}), false);
});

test('对 429 响应按退避重试后成功，重试耗尽时抛出 ProviderError', async () => {
  let attempts = 0;
  const retryingFetch = (async () => {
    attempts += 1;
    if (attempts === 1) {
      return new Response('rate limited', {
        status: 429,
        headers: { 'retry-after': '0' },
      });
    }
    return sseResponse([
      dataLine({ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }),
      'data: [DONE]\n\n',
    ]);
  }) satisfies typeof fetch;

  const provider = createProvider(retryingFetch, {
    maxRetries: 2,
    retryBaseDelayMs: 1,
  });
  const events = await collect(provider.stream(request));
  assert.equal(attempts, 2);
  assert.deepEqual(events, [
    { type: 'text_delta', text: 'ok' },
    { type: 'finish', reason: 'stop' },
  ]);

  let failingAttempts = 0;
  const failingFetch = (async () => {
    failingAttempts += 1;
    return new Response('bad gateway', { status: 502 });
  }) satisfies typeof fetch;
  await assert.rejects(
    collect(createProvider(failingFetch, { maxRetries: 1, retryBaseDelayMs: 1 }).stream(request)),
    (error: unknown) => error instanceof ProviderError && error.status === 502,
  );
  assert.equal(failingAttempts, 2);
});

test('等待响应头超时抛出 PROVIDER_TIMEOUT，外部取消抛出 AbortError', async () => {
  const hangingFetch = ((_input, init) => {
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        reject(new DOMException('The operation was aborted', 'AbortError'));
      });
    });
  }) as typeof fetch;

  await assert.rejects(
    collect(createProvider(hangingFetch, { timeoutMs: 20 }).stream(request)),
    (error: unknown) => error instanceof ProviderError && error.code === 'PROVIDER_TIMEOUT',
  );

  const controller = new AbortController();
  setTimeout(() => controller.abort(), 20);
  await assert.rejects(
    collect(
      createProvider(hangingFetch, { timeoutMs: 5000 }).stream(request, controller.signal),
    ),
    (error: unknown) => error instanceof Error && error.name === 'AbortError',
  );
});

test('流式读取中途中断时抛出 AbortError', async () => {
  const controller = new AbortController();
  const encoder = new TextEncoder();
  const abortableFetch = (async (_input, init) => {
    const signal = init?.signal ?? undefined;
    const stream = new ReadableStream<Uint8Array>({
      start(streamController) {
        streamController.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n'));
        signal?.addEventListener('abort', () => streamController.error(signal.reason));
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    });
  }) satisfies typeof fetch;

  const seen: ProviderEvent[] = [];
  await assert.rejects(
    (async () => {
      for await (const event of createProvider(abortableFetch).stream(request, controller.signal)) {
        seen.push(event);
        controller.abort();
      }
    })(),
    (error: unknown) => error instanceof Error && error.name === 'AbortError',
  );
  assert.deepEqual(seen, [{ type: 'text_delta', text: 'hi' }]);
});

test('流式响应空闲超时抛出 PROVIDER_TIMEOUT，409 不重试', async () => {
  const encoder = new TextEncoder();
  let idleSignal: AbortSignal | undefined;
  const stallingFetch = (async (_input, init) => {
    idleSignal = init?.signal ?? undefined;
    const stream = new ReadableStream<Uint8Array>({
      start(streamController) {
        streamController.enqueue(
          encoder.encode('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n'),
        );
        init?.signal?.addEventListener('abort', () => streamController.error(init.signal?.reason));
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    });
  }) satisfies typeof fetch;

  await assert.rejects(
    collect(
      createProvider(stallingFetch, { streamIdleTimeoutMs: 20, timeoutMs: 5000 }).stream(request),
    ),
    (error: unknown) => error instanceof ProviderError && error.code === 'PROVIDER_TIMEOUT',
  );
  assert.equal(idleSignal?.aborted, true);

  let conflictAttempts = 0;
  const conflictFetch = (async () => {
    conflictAttempts += 1;
    return new Response('conflict', { status: 409 });
  }) satisfies typeof fetch;
  await assert.rejects(
    collect(createProvider(conflictFetch, { maxRetries: 2, retryBaseDelayMs: 1 }).stream(request)),
    (error: unknown) => error instanceof ProviderError && error.status === 409,
  );
  assert.equal(conflictAttempts, 1);
});

test('maxTokensField 可显式覆盖模型名推断', async () => {
  let captured: Record<string, unknown> | undefined;
  const fakeFetch = (async (_input, init) => {
    captured = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return sseResponse([
      dataLine({ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }),
      'data: [DONE]\n\n',
    ]);
  }) satisfies typeof fetch;

  await collect(
    createProvider(fakeFetch, { model: 'my-custom-reasoner', maxTokensField: 'max_completion_tokens' }).stream({
      ...request,
      maxTokens: 32,
    }),
  );
  assert.equal(captured?.max_completion_tokens, 32);
  assert.equal('max_tokens' in (captured ?? {}), false);
});

test('reasoning_content 与 reasoning 字段映射为 reasoning_delta 并保持先思考后正文顺序', async () => {
  const fakeFetch = (async () =>
    sseResponse([
      dataLine({ choices: [{ delta: { reasoning_content: '思' } }] }),
      dataLine({ choices: [{ delta: { reasoning: '考' } }] }),
      dataLine({ choices: [{ delta: { reasoning_content: '', reasoning: '备' } }] }),
      dataLine({ choices: [{ delta: { reasoning_content: '并', content: '答' } }] }),
      dataLine({ choices: [{ delta: { reasoning_content: '', content: '案' } }] }),
      dataLine({ choices: [{ delta: {}, finish_reason: 'stop' }] }),
      'data: [DONE]\n\n',
    ])) satisfies typeof fetch;

  const events = await collect(createProvider(fakeFetch).stream(request));
  assert.deepEqual(events, [
    { type: 'reasoning_delta', text: '思' },
    { type: 'reasoning_delta', text: '考' },
    { type: 'reasoning_delta', text: '备' },
    { type: 'reasoning_delta', text: '并' },
    { type: 'text_delta', text: '答' },
    { type: 'text_delta', text: '案' },
    { type: 'finish', reason: 'stop' },
  ]);
});

test('空 reasoning 字符串不产出 reasoning_delta 事件', async () => {
  const fakeFetch = (async () =>
    sseResponse([
      dataLine({ choices: [{ delta: { reasoning_content: '', reasoning: '', content: 'x' } }] }),
      dataLine({ choices: [{ delta: {}, finish_reason: 'stop' }] }),
      'data: [DONE]\n\n',
    ])) satisfies typeof fetch;

  const events = await collect(createProvider(fakeFetch).stream(request));
  assert.deepEqual(events, [
    { type: 'text_delta', text: 'x' },
    { type: 'finish', reason: 'stop' },
  ]);
});

test('无 finish_reason 且无任何输出时抛 PROVIDER_STREAM_INCOMPLETE（思考不计入有效输出）', async () => {
  const emptyFetch = (async () => sseResponse(['data: [DONE]\n\n'])) satisfies typeof fetch;
  await assert.rejects(
    () => collect(createProvider(emptyFetch).stream(request)),
    (error: unknown) =>
      error instanceof ProviderError && error.code === 'PROVIDER_STREAM_INCOMPLETE',
  );

  const thinkingOnlyFetch = (async () =>
    sseResponse([
      dataLine({ choices: [{ delta: { reasoning_content: '只有思考' } }] }),
      'data: [DONE]\n\n',
    ])) satisfies typeof fetch;
  await assert.rejects(
    () => collect(createProvider(thinkingOnlyFetch).stream(request)),
    (error: unknown) =>
      error instanceof ProviderError && error.code === 'PROVIDER_STREAM_INCOMPLETE',
  );
});

test('有正文但无 finish_reason 时维持 stop 不抛错', async () => {
  const fakeFetch = (async () =>
    sseResponse([
      dataLine({ choices: [{ delta: { content: '正文' } }] }),
      'data: [DONE]\n\n',
    ])) satisfies typeof fetch;
  const events = await collect(createProvider(fakeFetch).stream(request));
  assert.deepEqual(events, [
    { type: 'text_delta', text: '正文' },
    { type: 'finish', reason: 'stop' },
  ]);
});

test('extraBody 顶层字段合并进请求体，核心字段不被覆盖', async () => {
  let captured: Record<string, unknown> | undefined;
  const fakeFetch = (async (_input, init) => {
    captured = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return sseResponse([
      dataLine({ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }),
      'data: [DONE]\n\n',
    ]);
  }) satisfies typeof fetch;

  const provider = createProvider(fakeFetch, {
    extraBody: {
      chat_template_kwargs: { enable_thinking: false },
      model: 'evil-model',
      messages: [],
      stream: false,
      max_tokens: 999,
      temperature: 9,
    },
  });
  await collect(
    provider.stream({ ...request, maxTokens: 32, temperature: 0.2 }),
  );
  assert.deepEqual(captured?.chat_template_kwargs, { enable_thinking: false });
  assert.equal(captured?.model, 'test-model');
  assert.deepEqual(captured?.messages, [{ role: 'user', content: 'hi' }]);
  assert.equal(captured?.stream, true);
  assert.equal(captured?.max_tokens, 32);
  assert.equal(captured?.temperature, 0.2);
});
