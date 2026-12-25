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

const RETRYABLE_STATUS = new Set([408, 429]);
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
        await delay(backoffDelay(retryBaseDelayMs, attempt), signal);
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
    await delay(retryAfterMs ?? backoffDelay(retryBaseDelayMs, attempt), signal);
  }
}

/** 指数退避并加入 ±25% 随机抖动，避免多个并发请求在 429 后同步重试。 */
function backoffDelay(baseDelayMs: number, attempt: number): number {
  const jitter = 0.75 + Math.random() * 0.5;
  return Math.round(baseDelayMs * 2 ** attempt * jitter);
}

function isRetryableStatus(status: number): boolean {
  return RETRYABLE_STATUS.has(status) || status >= 500;
}

export interface IdleTimeoutOptions {
  /** 相邻事件的最大间隔（毫秒）；<= 0 表示禁用。 */
  idleTimeoutMs: number;
  /** 超时触发时中止底层连接，让挂起的读取尽快结束。 */
  onTimeout: () => void;
}

/**
 * 为流式响应增加空闲超时：超过 idleTimeoutMs 未收到下一个事件时抛出 PROVIDER_TIMEOUT。
 * 流已开始消费后不能重放，因此不使用重试语义。
 */
export async function* withIdleTimeout<T>(
  source: AsyncIterable<T>,
  options: IdleTimeoutOptions,
): AsyncGenerator<T> {
  if (options.idleTimeoutMs <= 0) {
    yield* source;
    return;
  }
  const iterator = source[Symbol.asyncIterator]();
  let finished = false;
  try {
    for (;;) {
      let timer: NodeJS.Timeout | undefined;
      try {
        const next = await Promise.race([
          iterator.next(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              options.onTimeout();
              reject(
                new ProviderError(
                  `Model stream idle timeout after ${options.idleTimeoutMs} ms`,
                  { code: 'PROVIDER_TIMEOUT' },
                ),
              );
            }, options.idleTimeoutMs);
          }),
        ]);
        if (next.done === true) {
          finished = true;
          return;
        }
        yield next.value;
      } finally {
        if (timer !== undefined) {
          clearTimeout(timer);
        }
      }
    }
  } finally {
    if (!finished) {
      void iterator.return?.().catch(() => undefined);
    }
  }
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
