import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { HarnessError, ProviderError } from '../src/errors.ts';

test('HarnessError 保留 code 与 cause', () => {
  const cause = new Error('底层失败');
  const error = new HarnessError('出错了', { code: 'TEST_ERROR', cause });

  assert.equal(error.name, 'HarnessError');
  assert.equal(error.code, 'TEST_ERROR');
  assert.equal(error.cause, cause);
  assert.ok(error instanceof Error);
});

test('ProviderError 继承 HarnessError 并携带 status', () => {
  const error = new ProviderError('请求失败', { status: 429 });

  assert.equal(error.name, 'ProviderError');
  assert.equal(error.code, 'PROVIDER_ERROR');
  assert.equal(error.status, 429);
  assert.ok(error instanceof HarnessError);
});
