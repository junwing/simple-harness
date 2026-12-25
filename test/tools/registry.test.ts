import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { HarnessError } from '../../src/errors.ts';
import { ToolRegistry } from '../../src/tools/registry.ts';
import type { ToolDefinition } from '../../src/types.ts';

const echo: ToolDefinition<{ text: string }, string> = {
  name: 'echo',
  description: '回显文本',
  inputSchema: {
    type: 'object',
    properties: { text: { type: 'string' } },
    required: ['text'],
  },
  execute: ({ text }) => text,
};

test('注册工具后可按名称获取，list 仅暴露 ToolSpec', () => {
  const registry = new ToolRegistry();
  registry.register(echo);

  assert.equal(registry.get('echo'), echo);
  assert.equal(registry.get('missing'), undefined);
  assert.deepEqual(registry.list(), [{ name: 'echo', description: '回显文本', inputSchema: echo.inputSchema }]);
  assert.equal('execute' in registry.list()[0]!, false);
});

test('list 返回的描述对象被修改时不影响注册表', () => {
  const registry = new ToolRegistry();
  registry.register(echo);

  const specs = registry.list();
  specs[0]!.name = 'changed';

  assert.equal(registry.get('echo')?.name, 'echo');
  assert.equal(registry.get('changed'), undefined);
});

test('重复注册同名工具时抛出 HarnessError', () => {
  const registry = new ToolRegistry();
  registry.register(echo);

  assert.throws(
    () => registry.register({ ...echo }),
    (error: unknown) => error instanceof HarnessError && error.code === 'TOOL_ALREADY_REGISTERED',
  );
});

test('拒绝不符合模型要求的工具名（字符集与长度）', () => {
  const registry = new ToolRegistry();

  for (const name of ['bad name', '中文工具', 'a'.repeat(65), 'dot.name']) {
    assert.throws(
      () => registry.register({ ...echo, name }),
      (error: unknown) => error instanceof HarnessError && error.code === 'TOOL_NAME_INVALID',
    );
  }
  assert.doesNotThrow(() => registry.register({ ...echo, name: 'a'.repeat(64) }));
});
