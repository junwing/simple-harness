// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  CONTRACT_VERSION,
  encodeSseEvent,
  createRunEventEnvelope,
} from '@harness/web-contract';
import type { AnyRunEventEnvelope, WidenedRunEndEnvelope } from '@harness/web-contract';

type ReceivedEvent = AnyRunEventEnvelope | WidenedRunEndEnvelope;
import {
  ProtocolError,
  SseParser,
  SseRequestError,
  StreamInterruptedError,
  streamRun,
} from '../src/api/sse.ts';

function makeEnvelope(seq: number, type: AnyRunEventEnvelope['type'], payload: unknown) {
  return createRunEventEnvelope({
    seq,
    runId: 'run-1',
    sessionId: 'session-1',
    type: type as never,
    payload: payload as never,
    ts: '2026-01-01T00:00:00.000Z',
  }) as AnyRunEventEnvelope;
}

function encodeFrame(envelope: AnyRunEventEnvelope): string {
  return encodeSseEvent(envelope);
}

describe('SseParser', () => {
  it('支持任意分片、CRLF 跨分片与注释心跳', () => {
    const events: ReceivedEvent[] = [];
    const comments: string[] = [];
    const parser = new SseParser({
      onEvent: (event) => events.push(event),
      onComment: (comment) => comments.push(comment),
    });
    const first = encodeFrame(makeEnvelope(1, 'run_start', {}));
    const second = encodeFrame(makeEnvelope(2, 'text_delta', { text: '你好' }));
    const combined = `: ping\r\n\r\n${first.replace(/\n/g, '\r\n')}${second}`;
    for (let index = 0; index < combined.length; index += 1) {
      parser.feed(combined[index] ?? '');
    }
    parser.end();
    expect(comments).toEqual(['ping']);
    expect(events.map((item) => item.seq)).toEqual([1, 2]);
    expect(events[1]?.payload).toEqual({ text: '你好' });
  });

  it('支持多行 data 内容', () => {
    const envelope = makeEnvelope(1, 'run_start', {});
    const pretty = JSON.stringify(envelope, null, 2);
    const frame = `event: run_start\n${pretty
      .split('\n')
      .map((line) => `data: ${line}`)
      .join('\n')}\n\n`;
    const events: ReceivedEvent[] = [];
    const parser = new SseParser({ onEvent: (event) => events.push(event) });
    parser.feed(frame.slice(0, 37));
    parser.feed(frame.slice(37));
    parser.end();
    expect(events).toHaveLength(1);
    expect(events[0]?.seq).toBe(1);
  });

  it('非法 JSON、未知版本、事件名不一致均抛协议错误；未知类型被忽略', () => {
    const run = (text: string) => {
      const parser = new SseParser({ onEvent: () => undefined });
      parser.feed(text);
      parser.end();
    };
    expect(() => run('event: x\ndata: {bad json}\n\n')).toThrow(ProtocolError);
    expect(() =>
      run(`event: run_start\ndata: ${JSON.stringify({ v: 1, seq: 1, type: 'run_start' })}\n\n`),
    ).toThrow(/版本/);
    expect(() =>
      run(
        `event: unknown\ndata: ${JSON.stringify({
          v: CONTRACT_VERSION,
          seq: 1,
          runId: 'r',
          sessionId: 's',
          type: 'unknown',
          payload: {},
          ts: '2026-01-01T00:00:00.000Z',
        })}\n\n`,
      ),
    ).not.toThrow();
    expect(() => run('event: other\ndata: {"v":1}\n\n')).toThrow(ProtocolError);
  });

  it('未知事件类型被忽略且不调用 onEvent，后续事件继续交付', () => {
    const events: ReceivedEvent[] = [];
    const parser = new SseParser({ onEvent: (event) => events.push(event) });
    const unknown = `event: unknown\ndata: ${JSON.stringify({
      v: CONTRACT_VERSION,
      seq: 1,
      runId: 'r',
      sessionId: 's',
      type: 'unknown',
      payload: {},
      ts: '2026-01-01T00:00:00.000Z',
    })}\n\n`;
    const known = encodeFrame(makeEnvelope(2, 'text_delta', { text: 'ok' }));
    parser.feed(unknown + known);
    parser.end();
    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe('text_delta');
  });

  it('事件名与数据类型不一致仍抛协议错误', () => {
    const parser = new SseParser({ onEvent: () => undefined });
    expect(() => {
      parser.feed(
        `event: text_delta\ndata: ${JSON.stringify({
          v: CONTRACT_VERSION,
          seq: 1,
          runId: 'r',
          sessionId: 's',
          type: 'unknown',
          payload: {},
          ts: '2026-01-01T00:00:00.000Z',
        })}\n\n`,
      );
      parser.end();
    }).toThrow(ProtocolError);
  });

  it('缺失字段或非法 payload 被拒绝', () => {
    const parser = new SseParser({ onEvent: () => undefined });
    expect(() => {
      parser.feed(
        `event: step_start\ndata: ${JSON.stringify({
          v: 2,
          seq: 1,
          runId: 'r',
          sessionId: 's',
          type: 'step_start',
          payload: { step: 0 },
          ts: '2026-01-01T00:00:00.000Z',
        })}\n\n`,
      );
      parser.end();
    }).toThrow(ProtocolError);
  });
});

describe('streamRun', () => {
  const okEvents: AnyRunEventEnvelope[] = [
    makeEnvelope(1, 'run_start', {}),
    makeEnvelope(2, 'run_end', { reason: 'completed' }),
  ];

  function streamResponse(chunks: string[], headers: Record<string, string> = {}): Response {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) {
          controller.enqueue(encoder.encode(chunk));
        }
        controller.close();
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream; charset=utf-8', ...headers },
    });
  }

  it('携带 CSRF 头与输入并回调事件与心跳', async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const events: ReceivedEvent[] = [];
    const comments: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      return streamResponse([
        ': ping\n\n',
        encodeFrame(okEvents[0] as AnyRunEventEnvelope),
        encodeFrame(okEvents[1] as AnyRunEventEnvelope),
      ]);
    }) as typeof fetch;
    await streamRun({
      url: '/api/sessions/s1/runs',
      input: 'hello',
      csrf: 'csrf-token',
      fetchImpl,
      onEvent: (event) => events.push(event),
      onComment: (comment) => comments.push(comment),
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('/api/sessions/s1/runs');
    expect(calls[0]?.init?.method).toBe('POST');
    expect(calls[0]?.init?.credentials).toBe('same-origin');
    expect((calls[0]?.init?.headers as Record<string, string>)['X-CSRF-Token']).toBe('csrf-token');
    expect(calls[0]?.init?.body).toBe(JSON.stringify({ input: 'hello' }));
    expect(events).toHaveLength(2);
    expect(comments).toEqual(['ping']);
  });

  it('非 2xx 或非 SSE 响应按 JSON 错误抛出且不进入事件回调', async () => {
    const events: ReceivedEvent[] = [];
    const fetchConflict = (async () =>
      new Response(
        JSON.stringify({
          error: { code: 'RUN_IN_PROGRESS', message: '该会话已有运行中的任务', requestId: 'r1' },
        }),
        { status: 409, headers: { 'Content-Type': 'application/json' } },
      )) as typeof fetch;
    await expect(
      streamRun({
        url: '/x',
        input: 'a',
        csrf: 'c',
        fetchImpl: fetchConflict,
        onEvent: (event) => events.push(event),
      }),
    ).rejects.toMatchObject({
      status: 409,
      code: 'RUN_IN_PROGRESS',
      message: '该会话已有运行中的任务',
    });
    expect(events).toHaveLength(0);

    const fetchRate = (async () =>
      new Response(
        JSON.stringify({ error: { code: 'RATE_LIMITED', message: 'too many', requestId: 'r2' } }),
        {
          status: 429,
          headers: { 'Content-Type': 'application/json', 'Retry-After': '12' },
        },
      )) as typeof fetch;
    await expect(
      streamRun({
        url: '/x',
        input: 'a',
        csrf: 'c',
        fetchImpl: fetchRate,
        onEvent: () => undefined,
      }),
    ).rejects.toMatchObject({ status: 429, retryAfter: 12 });

    const fetchHtml = (async () =>
      new Response('<html>oops</html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html' },
      })) as typeof fetch;
    await expect(
      streamRun({
        url: '/x',
        input: 'a',
        csrf: 'c',
        fetchImpl: fetchHtml,
        onEvent: () => undefined,
      }),
    ).rejects.toBeInstanceOf(SseRequestError);
  });

  it('run_end 未知 reason 仍交付放宽事件并使流正常结束', async () => {
    const events: ReceivedEvent[] = [];
    const fetchImpl = (async () =>
      streamResponse([
        encodeFrame(makeEnvelope(1, 'run_start', {})),
        `event: run_end\ndata: ${JSON.stringify({
          v: CONTRACT_VERSION,
          seq: 2,
          runId: 'r',
          sessionId: 's',
          type: 'run_end',
          payload: { reason: 'future_reason' },
          ts: '2026-01-01T00:00:00.000Z',
        })}\n\n`,
      ])) as typeof fetch;
    await streamRun({
      url: '/x',
      input: 'a',
      csrf: 'c',
      fetchImpl,
      onEvent: (event) => events.push(event),
    });
    expect(events).toHaveLength(2);
    const runEnd = events[1];
    expect(runEnd?.type).toBe('run_end');
    if (runEnd?.type === 'run_end') {
      expect(runEnd.payload.reason).toBe('future_reason');
    }
  });

  it('流自然结束但缺少终止事件时视为连接中断', async () => {
    const fetchImpl = (async () =>
      streamResponse([encodeFrame(okEvents[0] as AnyRunEventEnvelope)])) as typeof fetch;
    await expect(
      streamRun({
        url: '/x',
        input: 'a',
        csrf: 'c',
        fetchImpl,
        onEvent: () => undefined,
      }),
    ).rejects.toBeInstanceOf(StreamInterruptedError);
  });

  it('协议错误终止流并取消读取器', async () => {
    let cancelled = false;
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('event: run_start\ndata: {bad}\n\n'));
      },
      cancel() {
        cancelled = true;
      },
    });
    const fetchImpl = (async () =>
      new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      })) as typeof fetch;
    await expect(
      streamRun({
        url: '/x',
        input: 'a',
        csrf: 'c',
        fetchImpl,
        onEvent: () => undefined,
      }),
    ).rejects.toBeInstanceOf(ProtocolError);
    expect(cancelled).toBe(true);
  });

  it('用户取消以 AbortError 结束', async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(encodeFrame(okEvents[0] as AnyRunEventEnvelope)));
        setTimeout(() => {
          try {
            controller.close();
          } catch {
            // 已取消
          }
        }, 30);
      },
    });
    const fetchImpl = (async () =>
      new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      })) as typeof fetch;
    const controller = new AbortController();
    const promise = streamRun({
      url: '/x',
      input: 'a',
      csrf: 'c',
      signal: controller.signal,
      fetchImpl,
      onEvent: () => undefined,
    });
    setTimeout(() => controller.abort(), 5);
    await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
  });
});
