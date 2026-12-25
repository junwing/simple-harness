import { ProviderError } from '../errors.ts';

export interface FetchWithRetryOptions {
  fetchImpl: typeof fetch;
  signal?: AbortSignal;
  /** 等待响应头的超时（毫秒）；<= 0 表示禁用超时。 */
  timeoutMs: number;
  /** 429 / 5xx 与网络错误的最大重试次数。 */
  maxRetries: number;
  /** 指数退避的基础间隔（毫秒）。 */
  retryBaseDelayMs: number;
}

const RETRYABLE_STATUS = new Set([408, 409, 429]);
const MAX_RETRY_AFTER_MS = 30_000;

/**
 * 带响应头超时与指数退避重试的 fetch。
 * 只对 429 / 5xx / 网络错误重试；返回最后一次非 2xx 响应由 Provider 统一映射错误。
 */
export async function fetchWithRetry(
  url: string,
  init: RequestInit,
  options: FetchWithRetryOptions,
): Promise<Response> {
  const { fetchImpl, signal, timeoutMs, maxRetries, retryBaseDelayMs } = options;
  for (let attempt = 0; ; attempt += 1) {
    signal?.throwIfAborted();
    const controller = new AbortController();
    let timedOut = false;
    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            controller.abort();
          }, timeoutMs)
        : undefined;
    const combinedSignal =
      signal === undefined ? controller.signal : AbortSignal.any([signal, controller.signal]);

    let response: Response;
    try {
      response = await fetchImpl(url, { ...init, signal: combinedSignal });
    } catch (cause) {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      if (signal?.aborted) {
        throw signal.reason ?? new DOMException('The operation was aborted', 'AbortError');
      }
      if (attempt < maxRetries) {
        await delay(retryBaseDelayMs * 2 ** attempt, signal);
        continue;
      }
      if (timedOut) {
        throw new ProviderError(`Model request timed out after ${timeoutMs} ms`, {
          code: 'PROVIDER_TIMEOUT',
          cause,
        });
      }
      throw new ProviderError(`Model request failed: ${errorMessage(cause)}`, {
        code: 'PROVIDER_NETWORK_ERROR',
        cause,
      });
    }

    if (timer !== undefined) {
      clearTimeout(timer);
    }
    if (!isRetryableStatus(response.status) || attempt >= maxRetries) {
      return response;
    }
    const retryAfterMs = parseRetryAfter(response.headers.get('retry-after'));
    await response.body?.cancel().catch(() => undefined);
    await delay(retryAfterMs ?? retryBaseDelayMs * 2 ** attempt, signal);
  }
}

function isRetryableStatus(status: number): boolean {
  return RETRYABLE_STATUS.has(status) || status >= 500;
}

function parseRetryAfter(value: string | null): number | undefined {
  if (value === null || value.trim() === '') {
    return undefined;
  }
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(seconds * 1000, MAX_RETRY_AFTER_MS);
  }
  const timestamp = Date.parse(value);
  if (Number.isNaN(timestamp)) {
    return undefined;
  }
  return Math.min(Math.max(timestamp - Date.now(), 0), MAX_RETRY_AFTER_MS);
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    let timer: NodeJS.Timeout | undefined;
    const onAbort = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      reject(signal?.reason ?? new DOMException('The operation was aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
  });
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
