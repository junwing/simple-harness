import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CONTRACT_VERSION,
  SSE_HEARTBEAT_FRAME,
  createRunEventEnvelope,
  encodeSseEvent,
  isApiErrorBody,
  isMessageWire,
  isRunEventEnvelope,
  parseRunEventEnvelope,
} from '../src/index.ts';
import type { MessageWire } from '../src/index.ts';

// 复制核心库 Message / ContentBlock 结构做编译期一致性断言，不形成运行时依赖。
type CoreContentBlock =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
  | { type: 'tool_result'; toolUseId: string; content: string; isError?: boolean };
interface CoreMessage {
  role: 'user' | 'assistant';
  content: CoreContentBlock[];
}
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
  ? true
  : false;
type Assert<T extends true> = T;
type _MessageWireMatchesCore = Assert<Equal<MessageWire, CoreMessage>>;

test('信封编码与解析保持必填字段和 seq', () => {
  const envelope = createRunEventEnvelope({
    seq: 1,
    runId: 'run-1',
    sessionId: 'session-1',
    type: 'text_delta',
    payload: { text: '你好' },
    ts: '2026-01-01T00:00:00.000Z',
  });
  assert.equal(envelope.v, CONTRACT_VERSION);
  assert.equal(isRunEventEnvelope(envelope), true);
  const encoded = encodeSseEvent(envelope);
  assert.match(encoded, /^event: text_delta\ndata: \{/);
  assert.ok(encoded.endsWith('\n\n'));
  const dataLine = encoded.split('\n')[1] ?? '';
  const parsed = parseRunEventEnvelope(JSON.parse(dataLine.slice('data: '.length)));
  assert.deepEqual(parsed, envelope);
});

test('信封必填字段缺失时拒绝', () => {
  const base = {
    v: 1,
    seq: 1,
    runId: 'r',
    sessionId: 's',
    type: 'run_start',
    payload: {},
    ts: '2026-01-01T00:00:00.000Z',
  };
  assert.equal(isRunEventEnvelope(base), true);
  assert.equal(isRunEventEnvelope({ ...base, seq: 0 }), false);
  assert.equal(isRunEventEnvelope({ ...base, runId: '' }), false);
  assert.equal(isRunEventEnvelope({ ...base, sessionId: '' }), false);
  assert.equal(isRunEventEnvelope({ ...base, ts: 'not-a-date' }), false);
  assert.equal(isRunEventEnvelope({ ...base, v: 2 }), false);
  const { payload: _payload, ...withoutPayload } = base;
  assert.equal(isRunEventEnvelope(withoutPayload), false);
});

test('未知事件 type 被拒绝', () => {
  assert.equal(
    isRunEventEnvelope({
      v: 1,
      seq: 1,
      runId: 'r',
      sessionId: 's',
      type: 'unknown_event',
      payload: {},
      ts: '2026-01-01T00:00:00.000Z',
    }),
    false,
  );
});

test('各类 payload 结构校验', () => {
  const base = { v: 1, seq: 2, runId: 'r', sessionId: 's', ts: '2026-01-01T00:00:00.000Z' };
  assert.equal(
    isRunEventEnvelope({ ...base, type: 'step_start', payload: { step: 1 } }),
    true,
  );
  assert.equal(
    isRunEventEnvelope({ ...base, type: 'step_start', payload: { step: 0 } }),
    false,
  );
  assert.equal(
    isRunEventEnvelope({
      ...base,
      type: 'tool_start',
      payload: { call: { id: 'c1', name: 'read_file', input: { path: 'a' } } },
    }),
    true,
  );
  assert.equal(
    isRunEventEnvelope({
      ...base,
      type: 'tool_end',
      payload: {
        call: { id: 'c1', name: 'read_file', input: {} },
        result: { callId: 'c1', content: 'ok', isError: false },
      },
    }),
    true,
  );
  assert.equal(
    isRunEventEnvelope({
      ...base,
      type: 'tool_end',
      payload: { call: { id: 'c1', name: 'read_file', input: {} } },
    }),
    false,
  );
  assert.equal(
    isRunEventEnvelope({
      ...base,
      type: 'run_end',
      payload: {
        reason: 'completed',
        usage: { inputTokens: 1, outputTokens: 2, cacheReadInputTokens: 0 },
      },
    }),
    true,
  );
  assert.equal(
    isRunEventEnvelope({ ...base, type: 'run_end', payload: { reason: 'other' } }),
    false,
  );
  assert.equal(
    isRunEventEnvelope({
      ...base,
      type: 'run_error',
      payload: { code: 'ABORTED', message: '已取消' },
    }),
    true,
  );
  assert.equal(SSE_HEARTBEAT_FRAME, ': ping\n\n');
});

test('错误对象结构校验', () => {
  assert.equal(
    isApiErrorBody({ error: { code: 'RUN_IN_PROGRESS', message: '运行中', requestId: 'req-1' } }),
    true,
  );
  assert.equal(isApiErrorBody({ error: { code: '', message: 'x', requestId: 'r' } }), false);
  assert.equal(isApiErrorBody({ error: { code: 'X', message: 'x' } }), false);
  assert.equal(isApiErrorBody({}), false);
});

test('MessageWire 结构校验', () => {
  assert.equal(
    isMessageWire({
      role: 'assistant',
      content: [
        { type: 'text', text: 'hi' },
        { type: 'tool_use', id: 'c1', name: 'read_file', input: { path: 'hello.txt' } },
      ],
    }),
    true,
  );
  assert.equal(
    isMessageWire({
      role: 'user',
      content: [{ type: 'tool_result', toolUseId: 'c1', content: 'ok', isError: false }],
    }),
    true,
  );
  assert.equal(isMessageWire({ role: 'system', content: [] }), false);
  assert.equal(isMessageWire({ role: 'user', content: [{ type: 'unknown' }] }), false);
});
