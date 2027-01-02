import { classifyRunEvent, isRecord } from '@harness/web-contract';
import type { AnyRunEventEnvelope, WidenedRunEndEnvelope } from '@harness/web-contract';

export class ProtocolError extends Error {
  readonly code = 'PROTOCOL_ERROR';

  constructor(message = '协议错误：无法解析事件流') {
    super(message);
    this.name = 'ProtocolError';
  }
}

export class SseRequestError extends Error {
  readonly status: number;
  readonly code: string;
  readonly requestId?: string;
  readonly retryAfter?: number;

  constructor(options: {
    status: number;
    code: string;
    message: string;
    requestId?: string;
    retryAfter?: number;
  }) {
    super(options.message);
    this.name = 'SseRequestError';
    this.status = options.status;
    this.code = options.code;
    this.requestId = options.requestId;
    this.retryAfter = options.retryAfter;
  }
}

export class StreamInterruptedError extends Error {
  readonly code = 'STREAM_INTERRUPTED';

  constructor() {
    super('连接中断，请刷新历史以获取完整内容');
    this.name = 'StreamInterruptedError';
  }
}

export interface SseParserHandlers {
  onEvent: (event: AnyRunEventEnvelope | WidenedRunEndEnvelope) => void;
  onComment?: (comment: string) => void;
}

/**
 * 增量 SSE 解析器：支持任意分片、CRLF / 孤立 CR、多行 data 与注释心跳。
 * 协议级错误（非法 JSON、未知版本/类型）抛出 ProtocolError 并终止解析。
 */
export class SseParser {
  private buffer = '';
  private eventName = '';
  private dataLines: string[] = [];
  private ended = false;
  private readonly handlers: SseParserHandlers;

  constructor(handlers: SseParserHandlers) {
    this.handlers = handlers;
  }

  feed(chunk: string): void {
    if (this.ended) {
      return;
    }
    this.buffer += chunk;
    this.processBuffer(false);
  }

  end(): void {
    if (this.ended) {
      return;
    }
    this.ended = true;
    this.processBuffer(true);
    if (this.buffer.length > 0) {
      const remaining = this.buffer;
      this.buffer = '';
      this.processLine(remaining);
    }
    this.dispatch();
  }

  private processBuffer(final: boolean): void {
    while (true) {
      let lineEnd = -1;
      let consume = 1;
      for (let index = 0; index < this.buffer.length; index += 1) {
        const char = this.buffer[index];
        if (char === '\n') {
          lineEnd = index;
          consume = 1;
          break;
        }
        if (char === '\r') {
          lineEnd = index;
          if (index + 1 < this.buffer.length) {
            consume = this.buffer[index + 1] === '\n' ? 2 : 1;
          } else if (!final) {
            // 行尾 CR 可能与其后的 LF 分属不同分片，等待下一批数据
            return;
          } else {
            consume = 1;
          }
          break;
        }
      }
      if (lineEnd === -1) {
        return;
      }
      const line = this.buffer.slice(0, lineEnd);
      this.buffer = this.buffer.slice(lineEnd + consume);
      this.processLine(line);
    }
  }

  private processLine(line: string): void {
    if (line === '') {
      this.dispatch();
      return;
    }
    if (line.startsWith(':')) {
      this.handlers.onComment?.(line.slice(1).trimStart());
      return;
    }
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) {
      value = value.slice(1);
    }
    if (field === 'event') {
      this.eventName = value;
    } else if (field === 'data') {
      this.dataLines.push(value);
    }
  }

  private dispatch(): void {
    if (this.dataLines.length === 0) {
      this.eventName = '';
      return;
    }
    const data = this.dataLines.join('\n');
    const expectedEvent = this.eventName;
    this.dataLines = [];
    this.eventName = '';
    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      throw new ProtocolError('协议错误：事件数据不是合法 JSON');
    }
    const classification = classifyRunEvent(parsed, expectedEvent);
    switch (classification.kind) {
      case 'valid':
        this.handlers.onEvent(classification.event);
        return;
      case 'unknown_type':
        // 未知事件类型忽略并继续读取后续事件，不中断流。
        return;
      case 'unknown_run_end_reason':
        // 未知结束原因仍交付给上层以触发收尾（terminal 置位、running 复位）。
        this.handlers.onEvent(classification.event);
        return;
      case 'invalid':
        throw new ProtocolError(`协议错误：${classification.message}`);
    }
  }
}

export interface StreamRunOptions {
  url: string;
  input: string;
  csrf: string;
  signal?: AbortSignal;
  onEvent: (event: AnyRunEventEnvelope | WidenedRunEndEnvelope) => void;
  onComment?: (comment: string) => void;
  fetchImpl?: typeof fetch;
}

function createAbortError(): Error {
  const error = new Error('The operation was aborted');
  error.name = 'AbortError';
  return error;
}

function parseRetryAfter(header: string | null): number | undefined {
  if (header === null || header.trim() === '') {
    return undefined;
  }
  const seconds = Number(header);
  return Number.isFinite(seconds) && seconds >= 0 ? Math.ceil(seconds) : undefined;
}

async function toHttpError(response: Response): Promise<SseRequestError> {
  const retryAfter = parseRetryAfter(response.headers.get('retry-after'));
  let text = '';
  try {
    text = await response.text();
  } catch {
    text = '';
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = undefined;
  }
  if (
    isRecord(parsed) &&
    isRecord(parsed.error) &&
    typeof parsed.error.code === 'string' &&
    typeof parsed.error.message === 'string'
  ) {
    return new SseRequestError({
      status: response.status,
      code: parsed.error.code,
      message: parsed.error.message,
      ...(typeof parsed.error.requestId === 'string'
        ? { requestId: parsed.error.requestId }
        : {}),
      ...(retryAfter !== undefined ? { retryAfter } : {}),
    });
  }
  return new SseRequestError({
    status: response.status,
    code: 'HTTP_ERROR',
    message: response.statusText !== '' ? response.statusText : `请求失败（${response.status}）`,
    ...(retryAfter !== undefined ? { retryAfter } : {}),
  });
}

/**
 * 发起 POST SSE 运行并逐事件回调：
 * - 非 2xx 或非 text/event-stream 响应按 JSON 错误抛出，不进入 SSE 状态
 * - 协议错误终止流；用户取消以 AbortError 抛出
 * - 流自然结束但未收到 run_end / run_error 时抛出 STREAM_INTERRUPTED
 */
export async function streamRun(options: StreamRunOptions): Promise<void> {
  const fetchFn = options.fetchImpl ?? fetch;
  const response = await fetchFn(options.url, {
    method: 'POST',
    headers: {
      Accept: 'text/event-stream',
      'Content-Type': 'application/json',
      'X-CSRF-Token': options.csrf,
    },
    credentials: 'same-origin',
    body: JSON.stringify({ input: options.input }),
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
  });
  if (!response.ok) {
    throw await toHttpError(response);
  }
  const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
  if (!contentType.includes('text/event-stream')) {
    throw await toHttpError(response);
  }
  const reader = response.body?.getReader();
  if (reader === undefined) {
    throw new StreamInterruptedError();
  }
  const decoder = new TextDecoder();
  let terminal = false;
  const parser = new SseParser({
    onEvent: (event) => {
      if (event.type === 'run_end' || event.type === 'run_error') {
        terminal = true;
      }
      options.onEvent(event);
    },
    ...(options.onComment !== undefined ? { onComment: options.onComment } : {}),
  });
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      parser.feed(decoder.decode(value, { stream: true }));
    }
    parser.feed(decoder.decode());
    parser.end();
    if (!terminal) {
      if (options.signal?.aborted === true) {
        throw createAbortError();
      }
      throw new StreamInterruptedError();
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    if (options.signal?.aborted === true) {
      await reader.cancel().catch(() => undefined);
    }
    try {
      reader.releaseLock();
    } catch {
      // 读取器已释放
    }
  }
}
