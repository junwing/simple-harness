import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { InMemorySession } from '../src/session/index.ts';

test('InMemorySession 默认生成 id 并可追加消息', () => {
  const session = new InMemorySession();
  const message = { role: 'user' as const, content: [{ type: 'text' as const, text: '你好' }] };

  session.append(message);

  assert.match(session.id, /^[0-9a-f-]{36}$/);
  assert.deepEqual(session.messages, [message]);
});

test('InMemorySession 支持指定 id 与清空历史', () => {
  const session = new InMemorySession('session-1');
  session.append({ role: 'user', content: [{ type: 'text', text: 'hi' }] });

  assert.equal(session.id, 'session-1');

  session.clear();

  assert.deepEqual(session.messages, []);
});

test('InMemorySession 支持思考记录的追加与清空', () => {
  const session = new InMemorySession('session-1');
  const record = { runId: 'run-1', step: 1, durationMs: 12, text: '思考内容' };
  session.appendThinking(record);
  session.appendThinking({ ...record, step: 2, truncated: true });

  assert.deepEqual(session.thinking, [record, { ...record, step: 2, truncated: true }]);

  session.clear();
  assert.deepEqual(session.thinking, []);
  assert.deepEqual(session.messages, []);
});
