import { strict as assert } from 'node:assert';
import { test } from 'node:test';

test('运行环境满足 Node >= 24', () => {
  const major = Number.parseInt(process.versions.node.split('.')[0] ?? '0', 10);
  assert.ok(major >= 24, `需要 Node >= 24，当前为 ${process.versions.node}`);
});
