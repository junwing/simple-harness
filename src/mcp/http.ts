import { HarnessError } from '../errors.ts';
import { clampTimerDelay } from '../timers.ts';
import { parseSse } from '../sse.ts';
import { errorMessage, extractJsonRpcResult, isRecord } from './protocol.ts';
import type { McpTransport } from './types.ts';

export interface HttpTransportOptions {
  url: string;
  /** 请求头名称 → 环境变量名映射，避免明文令牌进入配置。 */
  headersEnv?: Record<string, string>;
  /** 可注入自定义 fetch，便于离线测试。 */
  fetch?: typeof fetch;
  env?: NodeJS.ProcessEnv;
}

/** 通过 JSON-RPC over HTTP 与 MCP 服务通信，兼容 JSON 与 SSE 两种响应形式。 */
export class HttpTransport implements McpTransport {
  private readonly url: string;
  private readonly headersEnv: Record<string, string>;
  private readonly fetchImpl: typeof fetch;
  private readonly env: NodeJS.ProcessEnv;

  private nextId = 1;
  private sessionId: string | undefined;
  private closed = false;

  constructor(options: HttpTransportOptions) {
    this.url = options.url;
    this.headersEnv = options.headersEnv ?? {};
    this.fetchImpl = options.fetch ?? fetch;
    this.env = options.env ?? process.env;
  }

  async request(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<unknown> {
    signal?.throwIfAborted();
    const id = this.nextId;
    this.nextId += 1;
    const payload: Record<string, unknown> = { jsonrpc: '2.0', id, method };
    if (params !== undefined) {
      payload.params = params;
    }
    const message = await this.send(payload, timeoutMs, true, signal);
    return extractJsonRpcResult(message, id);
  }

  async notify(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<void> {
    const payload: Record<string, unknown> = { jsonrpc: '2.0', method };
    if (params !== undefined) {
      payload.params = params;
    }
    await this.send(payload, timeoutMs, false);
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    if (this.sessionId === undefined) {
      return;
    }
    try {
      const response = await this.fetchImpl(this.url, {
        method: 'DELETE',
        headers: this.buildHeaders(),
        signal: AbortSignal.timeout(5000),
      });
      await response.body?.cancel().catch(() => undefined);
    } catch {
      // 终止会话为 best effort：服务端可能不支持 DELETE，关闭时不阻塞退出。
    }
  }

  private async send(
    payload: Record<string, unknown>,
    timeoutMs: number | undefined,
    expectResponse: boolean,
    signal?: AbortSignal,
  ): Promise<unknown> {
    signal?.throwIfAborted();
    if (this.closed) {
      throw new HarnessError('MCP HTTP 连接已关闭', { code: 'MCP_TRANSPORT_CLOSED' });
    }
    const headers = this.buildHeaders();
    const controller = new AbortController();
    const onAbort = (): void => {
      controller.abort(signal?.reason);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      return await withTimeout(
        this.performRequest(payload, headers, controller, expectResponse),
        timeoutMs,
        controller,
      );
    } catch (cause) {
      if (signal?.aborted) {
        throw signal.reason ?? new DOMException('The operation was aborted', 'AbortError');
      }
      if (cause instanceof HarnessError) {
        throw cause;
      }
      throw new HarnessError(`MCP HTTP 请求失败：${errorMessage(cause)}`, {
        code: 'MCP_HTTP_ERROR',
        cause,
      });
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  }

  private async performRequest(
    payload: Record<string, unknown>,
    headers: Record<string, string>,
    controller: AbortController,
    expectResponse: boolean,
  ): Promise<unknown> {
    const response = await this.fetchImpl(this.url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    const sessionHeader = response.headers.get('mcp-session-id');
    if (sessionHeader !== null && sessionHeader !== '') {
      this.sessionId = sessionHeader;
    }
    if (!response.ok) {
      const text = await response.text();
      const detail = text.trim() === '' ? '' : `：${truncate(text.trim(), 500)}`;
      throw new HarnessError(`MCP HTTP 请求失败（HTTP ${response.status}）${detail}`, {
        code: 'MCP_HTTP_ERROR',
      });
    }
    if (!expectResponse) {
      await response.body?.cancel().catch(() => undefined);
      return undefined;
    }
    const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
    if (contentType.includes('text/event-stream')) {
      if (response.body === null) {
        throw new HarnessError('MCP HTTP SSE 响应为空', { code: 'MCP_PROTOCOL_ERROR' });
      }
      const expectedId = typeof payload.id === 'number' ? payload.id : undefined;
      return readSseResponse(response.body, expectedId);
    }
    const text = await response.text();
    if (text.trim() === '') {
      throw new HarnessError('MCP HTTP 响应为空', { code: 'MCP_PROTOCOL_ERROR' });
    }
    try {
      return JSON.parse(text) as unknown;
    } catch (cause) {
      throw new HarnessError('MCP HTTP 响应不是合法 JSON', {
        code: 'MCP_PROTOCOL_ERROR',
        cause,
      });
    }
  }

  private buildHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    };
    if (this.sessionId !== undefined) {
      headers['mcp-session-id'] = this.sessionId;
    }
    for (const [header, envName] of Object.entries(this.headersEnv)) {
      const value = (this.env[envName] ?? '').trim();
      if (value === '') {
        throw new HarnessError(`MCP 请求头 "${header}" 缺少环境变量 ${envName}`, {
          code: 'MCP_HEADERS_ENV_MISSING',
        });
      }
      headers[header] = value;
    }
    return headers;
  }
}

async function withTimeout<T>(
  work: Promise<T>,
  timeoutMs: number | undefined,
  controller: AbortController,
): Promise<T> {
  const effectiveTimeoutMs = timeoutMs === undefined ? 0 : clampTimerDelay(timeoutMs);
  if (effectiveTimeoutMs <= 0) {
    return work;
  }
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(
        new HarnessError(`MCP 请求超时（${effectiveTimeoutMs} ms）`, { code: 'MCP_TIMEOUT' }),
      );
    }, effectiveTimeoutMs);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

async function readSseResponse(
  body: ReadableStream<Uint8Array>,
  expectedId: number | undefined,
): Promise<unknown> {
  for await (const data of parseSse(body)) {
    if (data.trim() === '') {
      continue;
    }
    let message: unknown;
    try {
      message = JSON.parse(data) as unknown;
    } catch (cause) {
      throw new HarnessError('MCP HTTP SSE 响应不是合法 JSON', {
        code: 'MCP_PROTOCOL_ERROR',
        cause,
      });
    }
    if (isRecord(message) && typeof message.id === 'number' && message.id === expectedId) {
      return message;
    }
  }
  throw new HarnessError('MCP HTTP SSE 响应未包含匹配的 JSON-RPC 消息', {
    code: 'MCP_PROTOCOL_ERROR',
  });
}

function truncate(text: string, maxLength: number): string {
  return text.length <= maxLength ? text : `${text.slice(0, maxLength)}…`;
}
