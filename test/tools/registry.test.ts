import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { HarnessError } from '../../src/errors.ts';
import { ToolRegistry } from '../../src/tools/registry.ts';
import type { JsonSchema, ToolDefinition } from '../../src/types.ts';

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

test('注册时校验 inputSchema 形态，不合法抛出 TOOL_SCHEMA_INVALID', () => {
  const registry = new ToolRegistry();

  assert.throws(
    () =>
      registry.register({
        ...echo,
        inputSchema: { type: 'object', required: 5 as unknown as string[] },
      }),
    (error: unknown) => error instanceof HarnessError && error.code === 'TOOL_SCHEMA_INVALID',
  );
  assert.throws(
    () =>
      registry.register({
        ...echo,
        name: 'tuple',
        inputSchema: {
          type: 'array',
          items: [{ type: 'string' }] as unknown as JsonSchema,
        },
      }),
    (error: unknown) => error instanceof HarnessError && error.code === 'TOOL_SCHEMA_INVALID',
  );
  assert.throws(
    () =>
      registry.register({
        ...echo,
        name: 'badType',
        inputSchema: { type: 'object', properties: { a: { type: 'strng' as unknown as 'string' } } },
      }),
    (error: unknown) => error instanceof HarnessError && error.code === 'TOOL_SCHEMA_INVALID',
  );
  assert.equal(registry.get('echo'), undefined);
  assert.equal(registry.get('tuple'), undefined);
  assert.equal(registry.get('badType'), undefined);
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
