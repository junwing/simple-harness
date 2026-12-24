import { HarnessError } from '../errors.ts';
import { errorMessage, extractJsonRpcResult } from './protocol.ts';
import type { McpTransport } from './types.ts';

export interface HttpTransportOptions {
  url: string;
  /** 请求头名称 → 环境变量名映射，避免明文令牌进入配置。 */
  headersEnv?: Record<string, string>;
  /** 可注入自定义 fetch，便于离线测试。 */
  fetch?: typeof fetch;
  env?: NodeJS.ProcessEnv;
}

/** 通过 JSON-RPC over HTTP 与 MCP 服务通信。 */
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
  ): Promise<unknown> {
    const id = this.nextId;
    this.nextId += 1;
    const payload: Record<string, unknown> = { jsonrpc: '2.0', id, method };
    if (params !== undefined) {
      payload.params = params;
    }
    const message = await this.send(payload, timeoutMs, true);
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
    this.closed = true;
  }

  private async send(
    payload: Record<string, unknown>,
    timeoutMs: number | undefined,
    expectResponse: boolean,
  ): Promise<unknown> {
    if (this.closed) {
      throw new HarnessError('MCP HTTP 连接已关闭', { code: 'MCP_TRANSPORT_CLOSED' });
    }
    const headers = this.buildHeaders();
    const controller = new AbortController();
    try {
      return await withTimeout(
        this.performRequest(payload, headers, controller, expectResponse),
        timeoutMs,
        controller,
      );
    } catch (cause) {
      if (cause instanceof HarnessError) {
        throw cause;
      }
      throw new HarnessError(`MCP HTTP 请求失败：${errorMessage(cause)}`, {
        code: 'MCP_HTTP_ERROR',
        cause,
      });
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
    const text = await response.text();
    if (!response.ok) {
      const detail = text.trim() === '' ? '' : `：${truncate(text.trim(), 500)}`;
      throw new HarnessError(`MCP HTTP 请求失败（HTTP ${response.status}）${detail}`, {
        code: 'MCP_HTTP_ERROR',
      });
    }
    if (!expectResponse) {
      return undefined;
    }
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
      accept: 'application/json',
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
  if (timeoutMs === undefined || timeoutMs <= 0) {
    return work;
  }
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new HarnessError(`MCP 请求超时（${timeoutMs} ms）`, { code: 'MCP_TIMEOUT' }));
    }, timeoutMs);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

function truncate(text: string, maxLength: number): string {
  return text.length <= maxLength ? text : `${text.slice(0, maxLength)}…`;
}
