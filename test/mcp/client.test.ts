import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { HarnessError } from '../../src/errors.ts';
import { McpClient } from '../../src/mcp/index.ts';
import type { McpTransport } from '../../src/mcp/types.ts';

function fakeTransport(
  respond: (method: string, params: Record<string, unknown> | undefined) => unknown,
): { transport: McpTransport; calls: Array<{ method: string; params: Record<string, unknown> | undefined }> } {
  const calls: Array<{ method: string; params: Record<string, unknown> | undefined }> = [];
  const transport: McpTransport = {
    async request(method, params) {
      calls.push({ method, params });
      return respond(method, params);
    },
    async notify() {},
    async close() {},
  };
  return { transport, calls };
}

test('McpClient.listTools 跟随 nextCursor 拉取所有分页并透传游标', async () => {
  const pages: Record<string, unknown> = {
    first: {
      tools: [{ name: 't1', description: '第一页' }],
      nextCursor: 'cursor-2',
    },
    'cursor-2': {
      tools: [{ name: 't2', inputSchema: { type: 'object' } }],
      nextCursor: 'cursor-3',
    },
    'cursor-3': {
      tools: [{ name: 't3' }],
      nextCursor: null,
    },
  };
  const { transport, calls } = fakeTransport((_method, params) => {
    const cursor = typeof params?.cursor === 'string' ? params.cursor : 'first';
    return pages[cursor];
  });

  const tools = await new McpClient(transport).listTools(1000);
  assert.deepEqual(tools.map((tool) => tool.name), ['t1', 't2', 't3']);
  assert.deepEqual(calls, [
    { method: 'tools/list', params: {} },
    { method: 'tools/list', params: { cursor: 'cursor-2' } },
    { method: 'tools/list', params: { cursor: 'cursor-3' } },
  ]);
});

test('McpClient.listTools 对异常分页响应、非法或重复游标抛出协议错误', async () => {
  for (const result of [
    { nextCursor: 'x' },
    { tools: [], nextCursor: 123 },
    { tools: [], nextCursor: '' },
  ]) {
    const { transport } = fakeTransport(() => result);
    await assert.rejects(
      () => new McpClient(transport).listTools(),
      (error: unknown) => error instanceof HarnessError && error.code === 'MCP_PROTOCOL_ERROR',
    );
  }

  const { transport } = fakeTransport((_method, params) =>
    params?.cursor === undefined
      ? { tools: [{ name: 'a' }], nextCursor: 'same' }
      : { tools: [{ name: 'b' }], nextCursor: 'same' },
  );
  await assert.rejects(
    () => new McpClient(transport).listTools(),
    (error: unknown) =>
      error instanceof HarnessError &&
      error.code === 'MCP_PROTOCOL_ERROR' &&
      /重复的分页游标/.test(error.message),
  );
});
