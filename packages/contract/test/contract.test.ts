import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CONTRACT_VERSION,
  SSE_HEARTBEAT_FRAME,
  classifyRunEvent,
  createRunEventEnvelope,
  encodeSseEvent,
  isApiErrorBody,
  isMessageWire,
  isRunEventEnvelope,
  isRunEventType,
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
    v: 2,
    seq: 1,
    runId: 'r',
    sessionId: 's',
    type: 'run_start',
    payload: {},
    ts: '2026-01-01T00:00:00.000Z',
  };
  assert.equal(CONTRACT_VERSION, 2);
  assert.equal(isRunEventEnvelope(base), true);
  assert.equal(isRunEventEnvelope({ ...base, seq: 0 }), false);
  assert.equal(isRunEventEnvelope({ ...base, seq: 1.5 }), false);
  assert.equal(isRunEventEnvelope({ ...base, runId: '' }), false);
  assert.equal(isRunEventEnvelope({ ...base, sessionId: '' }), false);
  assert.equal(isRunEventEnvelope({ ...base, ts: 'not-a-date' }), false);
  assert.equal(isRunEventEnvelope({ ...base, ts: 123 }), false);
  assert.equal(isRunEventEnvelope({ ...base, v: 1 }), false);
  const { payload: _payload, ...withoutPayload } = base;
  assert.equal(isRunEventEnvelope(withoutPayload), false);
});

test('未知事件 type 被拒绝', () => {
  assert.equal(
    isRunEventEnvelope({
      v: 2,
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
  const base = { v: 2, seq: 2, runId: 'r', sessionId: 's', ts: '2026-01-01T00:00:00.000Z' };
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
  for (const reason of ['max_tokens', 'empty_output']) {
    assert.equal(
      isRunEventEnvelope({ ...base, type: 'run_end', payload: { reason } }),
      true,
    );
  }
  assert.equal(
    isRunEventEnvelope({ ...base, type: 'run_end', payload: { reason: 'error' } }),
    false,
  );
  assert.equal(
    isRunEventEnvelope({ ...base, type: 'run_end', payload: { reason: 'cancelled' } }),
    false,
  );
  assert.equal(isRunEventType('thinking_delta'), true);
  assert.equal(
    isRunEventEnvelope({ ...base, type: 'thinking_delta', payload: { text: '思考' } }),
    true,
  );
  assert.equal(
    isRunEventEnvelope({ ...base, type: 'thinking_delta', payload: { text: 123 } }),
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

test('classifyRunEvent 按固定顺序分类并覆盖边界', () => {
  const base = {
    v: 2,
    seq: 1,
    runId: 'r',
    sessionId: 's',
    ts: '2026-01-01T00:00:00.000Z',
  };
  const valid = classifyRunEvent({ ...base, type: 'text_delta', payload: { text: 'hi' } });
  assert.equal(valid.kind, 'valid');
  if (valid.kind === 'valid') {
    assert.equal(valid.event.type, 'text_delta');
  }

  // 版本优先于其他判定
  assert.equal(classifyRunEvent({ ...base, v: 1, type: 'text_delta', payload: { text: 'x' } }).kind, 'invalid');
  assert.equal(classifyRunEvent({ ...base, v: 1, type: 'unknown', payload: {} }).kind, 'invalid');
  assert.equal(classifyRunEvent(null).kind, 'invalid');

  // 信封必填字段
  for (const patch of [
    { seq: 0 },
    { seq: 1.5 },
    { ts: 123 },
    { ts: 'not-a-date' },
    { runId: '' },
    { sessionId: '' },
  ]) {
    assert.equal(
      classifyRunEvent({ ...base, ...patch, type: 'text_delta', payload: { text: 'x' } }).kind,
      'invalid',
    );
  }

  // 事件名一致性先于 type 未知判定
  assert.equal(
    classifyRunEvent(
      { ...base, type: 'unknown', payload: {} },
      'text_delta',
    ).kind,
    'invalid',
  );

  // 未知 type
  const unknownType = classifyRunEvent({ ...base, type: 'future_event', payload: {} });
  assert.deepEqual(unknownType, { kind: 'unknown_type', type: 'future_event' });

  // run_end 未知 reason 且基础形状合法
  const unknownReason = classifyRunEvent({
    ...base,
    type: 'run_end',
    payload: { reason: 'future_reason' },
  });
  assert.equal(unknownReason.kind, 'unknown_run_end_reason');
  if (unknownReason.kind === 'unknown_run_end_reason') {
    assert.equal(unknownReason.event.payload.reason, 'future_reason');
  }

  // run_end payload 基础形状非法
  assert.equal(
    classifyRunEvent({ ...base, type: 'run_end', payload: { reason: 123 } }).kind,
    'invalid',
  );
  assert.equal(
    classifyRunEvent({
      ...base,
      type: 'run_end',
      payload: { reason: 'completed', usage: { inputTokens: 'x', outputTokens: 1 } },
    }).kind,
    'invalid',
  );

  // 已知 reason 严格校验通过
  assert.equal(
    classifyRunEvent({ ...base, type: 'run_end', payload: { reason: 'empty_output' } }).kind,
    'valid',
  );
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
