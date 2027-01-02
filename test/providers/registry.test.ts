import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import type { ResolvedModelConfig } from '../../src/config/types.ts';
import { HarnessError } from '../../src/errors.ts';
import { OpenAICompatibleProvider } from '../../src/providers/openai-compatible.ts';
import {
  ProviderRegistry,
  createDefaultProviderRegistry,
} from '../../src/providers/registry.ts';
import type { ProviderFactoryDeps } from '../../src/providers/registry.ts';
import type { Provider } from '../../src/types.ts';

const model: ResolvedModelConfig = {
  id: 'main',
  type: 'openai-compatible',
  baseUrl: 'https://example.test/v1',
  model: 'test-model',
  apiKey: 'secret',
};

test('默认注册表内置 openai-compatible 并注入 fetch', () => {
  const registry = createDefaultProviderRegistry();
  assert.equal(registry.has('openai-compatible'), true);
  assert.deepEqual(registry.types(), ['openai-compatible', 'anthropic']);

  const fakeFetch = (async () => {
    throw new Error('unused');
  }) satisfies typeof fetch;
  const provider = registry.create(model, { fetch: fakeFetch });
  assert.ok(provider instanceof OpenAICompatibleProvider);
  assert.equal(provider.name, 'openai-compatible');
});

test('注册自定义工厂时透传模型定义与依赖', () => {
  const registry = new ProviderRegistry();
  const fakeProvider: Provider = {
    name: 'fake',
    async *stream() {
      yield { type: 'finish', reason: 'stop' };
    },
  };
  const factoryDeps: ProviderFactoryDeps = {};
  let receivedModel: ResolvedModelConfig | undefined;
  let receivedDeps: ProviderFactoryDeps | undefined;
  registry.register('fake', {
    create(received, deps) {
      receivedModel = received;
      receivedDeps = deps;
      return fakeProvider;
    },
  });

  const customModel: ResolvedModelConfig = { ...model, id: 'local', type: 'fake' };
  const fakeFetch = (async () => {
    throw new Error('unused');
  }) satisfies typeof fetch;
  const provider = registry.create(customModel, { ...factoryDeps, fetch: fakeFetch });

  assert.equal(provider, fakeProvider);
  assert.deepEqual(receivedModel, customModel);
  assert.equal(receivedDeps?.fetch, fakeFetch);
  assert.deepEqual(registry.types(), ['fake']);
});

test('重复注册与未知 Provider 类型抛出明确错误', () => {
  const registry = new ProviderRegistry();
  const factory = {
    create: () => ({
      name: 'noop',
      async *stream() {
        yield { type: 'finish' as const, reason: 'stop' as const };
      },
    }),
  };
  registry.register('noop', factory);
  assert.throws(
    () => registry.register('noop', factory),
    (error: unknown) => error instanceof HarnessError && error.code === 'PROVIDER_ALREADY_REGISTERED',
  );

  assert.throws(
    () => registry.create({ ...model, type: 'missing-type' }),
    (error: unknown) => {
      assert.ok(error instanceof HarnessError);
      assert.equal(error.code, 'CONFIG_PROVIDER_NOT_FOUND');
      assert.match(error.message, /missing-type/);
      assert.match(error.message, /noop/);
      return true;
    },
  );
});

test('默认注册表透传 maxTokensField / timeoutMs 等 Provider 配置', async () => {
  const registry = createDefaultProviderRegistry();
  let capturedBody: Record<string, unknown> | undefined;
  const fakeFetch = (async (_input, init) => {
    capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
          ),
        );
        controller.close();
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    });
  }) satisfies typeof fetch;

  const provider = registry.create(
    {
      ...model,
      model: 'custom-model',
      maxTokensField: 'max_completion_tokens',
      timeoutMs: 5000,
    },
    { fetch: fakeFetch },
  );
  for await (const event of provider.stream({
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    maxTokens: 16,
  })) {
    assert.ok(event.type !== undefined);
  }
  assert.equal(capturedBody?.max_completion_tokens, 16);
  assert.equal('max_tokens' in (capturedBody ?? {}), false);

  const hangingFetch = ((_input: string | URL | Request, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        reject(new DOMException('The operation was aborted', 'AbortError'));
      });
    })) as typeof fetch;
  const slowProvider = registry.create({ ...model, timeoutMs: 20 }, { fetch: hangingFetch });
  await assert.rejects(
    (async () => {
      for await (const event of slowProvider.stream({
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      })) {
        assert.ok(event.type !== undefined);
      }
    })(),
    (error: unknown) => error instanceof HarnessError && error.code === 'PROVIDER_TIMEOUT',
  );
});

test('默认注册表仅向 openai-compatible 透传 extraBody', async () => {
  const registry = createDefaultProviderRegistry();
  const bodies: Array<Record<string, unknown>> = [];
  const makeFetch = (payload: string) =>
    (async (_input: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      const encoder = new TextEncoder();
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
    }) as typeof fetch;

  const openai = registry.create(
    {
      ...model,
      extraBody: { chat_template_kwargs: { enable_thinking: false } },
    },
    {
      fetch: makeFetch(
        'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      ),
    },
  );
  for await (const event of openai.stream({
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
  })) {
    assert.ok(event.type !== undefined);
  }
  assert.deepEqual(bodies[0]?.chat_template_kwargs, { enable_thinking: false });

  const anthropic = registry.create(
    {
      ...model,
      type: 'anthropic',
      extraBody: { shouldNotLeak: true },
    },
    {
      fetch: makeFetch(
        'event: message\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n',
      ),
    },
  );
  for await (const event of anthropic.stream({
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
  })) {
    assert.ok(event.type !== undefined);
  }
  assert.equal('shouldNotLeak' in (bodies[1] ?? {}), false);
  assert.equal('extraBody' in (bodies[1] ?? {}), false);
});
