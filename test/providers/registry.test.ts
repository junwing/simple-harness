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
