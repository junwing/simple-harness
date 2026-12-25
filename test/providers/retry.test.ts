import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { ProviderError } from '../../src/errors.ts';
import { backoffDelay, fetchWithRetry, withIdleTimeout } from '../../src/providers/retry.ts';

test('退避延迟对指数与结果封顶，base=0 时返回 0', () => {
  for (const attempt of [0, 23, 100, 1024, 100_000]) {
    const delay = backoffDelay(300, attempt);
    assert.ok(Number.isFinite(delay), `attempt=${attempt} 产生了非有限延迟`);
    assert.ok(delay <= 37_500, `attempt=${attempt} 的延迟 ${delay} 超过封顶`);
    if (attempt >= 7) {
      assert.ok(delay >= 22_500, `attempt=${attempt} 未达到封顶区间`);
    }
  }
  assert.equal(backoffDelay(0, 1024), 0);
});

test('空闲超时只度量源空闲间隔，不把消费者处理耗时计入', async () => {
  let onTimeoutCalls = 0;
  async function* source(): AsyncGenerator<number> {
    for (const value of [1, 2, 3]) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      yield value;
    }
  }

  const seen: number[] = [];
  for await (const value of withIdleTimeout(source(), {
    idleTimeoutMs: 20,
    onTimeout: () => {
      onTimeoutCalls += 1;
    },
  })) {
    seen.push(value);
    await new Promise((resolve) => setTimeout(resolve, 40));
  }

  assert.deepEqual(seen, [1, 2, 3]);
  assert.equal(onTimeoutCalls, 0);
});

test('超大的 timeoutMs 与 idleTimeoutMs 不会被 setTimeout 钳成 1ms', async () => {
  const fetchImpl = (async () => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    return new Response('ok');
  }) as typeof fetch;
  const response = await fetchWithRetry('https://example.test', {}, {
    fetchImpl,
    timeoutMs: 3_000_000_000,
    maxRetries: 0,
    retryBaseDelayMs: 0,
  });
  assert.equal(await response.text(), 'ok');

  async function* source(): AsyncGenerator<number> {
    yield 1;
    await new Promise((resolve) => setTimeout(resolve, 5));
    yield 2;
  }
  const seen: number[] = [];
  for await (const value of withIdleTimeout(source(), {
    idleTimeoutMs: 3_000_000_000,
    onTimeout: () => assert.fail('不应立即触发空闲超时'),
  })) {
    seen.push(value);
  }
  assert.deepEqual(seen, [1, 2]);
});

test('源确实空闲超时抛出 PROVIDER_TIMEOUT 且只触发一次 onTimeout', async () => {
  let onTimeoutCalls = 0;
  async function* stalledSource(): AsyncGenerator<number> {
    await new Promise((resolve) => setTimeout(resolve, 30));
    yield 1;
  }

  await assert.rejects(
    (async () => {
      for await (const _value of withIdleTimeout(stalledSource(), {
        idleTimeoutMs: 10,
        onTimeout: () => {
          onTimeoutCalls += 1;
        },
      })) {
        // 不应到达
      }
    })(),
    (error: unknown) => error instanceof ProviderError && error.code === 'PROVIDER_TIMEOUT',
  );
  assert.equal(onTimeoutCalls, 1);
});
