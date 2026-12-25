import { ProviderError } from '../errors.ts';
import { clampTimerDelay } from '../timers.ts';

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
const MAX_BACKOFF_MS = 30_000;

/**
 * 带响应头超时与指数退避重试的 fetch。
 * 只对 429 / 5xx / 网络错误重试；返回最后一次非 2xx 响应由 Provider 统一映射错误。
 */
export async function fetchWithRetry(
  url: string,
  init: RequestInit,
  options: FetchWithRetryOptions,
): Promise<Response> {
  const { fetchImpl, signal, maxRetries, retryBaseDelayMs } = options;
  // 超过 setTimeout 32 位上限的值会被 Node 钳成 1 ms，这里统一收敛并用于错误信息。
  const timeoutMs = clampTimerDelay(options.timeoutMs);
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

/**
 * 指数退避并加入 ±25% 随机抖动，避免多个并发请求在 429 后同步重试。
 * 对指数与结果封顶，避免超大 attempt / baseDelayMs 溢出成 Infinity / NaN 后被 setTimeout 钳成 1ms。
 */
export function backoffDelay(baseDelayMs: number, attempt: number): number {
  if (!Number.isFinite(baseDelayMs) || baseDelayMs <= 0) {
    return 0;
  }
  const jitter = 0.75 + Math.random() * 0.5;
  const exponential = baseDelayMs * 2 ** Math.min(attempt, 20);
  return Math.round(Math.min(exponential, MAX_BACKOFF_MS) * jitter);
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
  const idleTimeoutMs = clampTimerDelay(options.idleTimeoutMs);
  if (idleTimeoutMs <= 0) {
    yield* source;
    return;
  }
  const iterator = source[Symbol.asyncIterator]();
  let finished = false;
  try {
    for (;;) {
      let timer: NodeJS.Timeout | undefined;
      let timedOut = false;
      let next: IteratorResult<T>;
      try {
        next = await Promise.race([
          iterator.next(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              timedOut = true;
              reject(
                new ProviderError(
                  `Model stream idle timeout after ${idleTimeoutMs} ms`,
                  { code: 'PROVIDER_TIMEOUT' },
                ),
              );
            }, idleTimeoutMs);
          }),
        ]);
      } catch (error) {
        // 只有定时器真正赢得 race 时才中止底层连接；源自身报错不触发 onTimeout。
        if (timedOut) {
          options.onTimeout();
        }
        throw error;
      } finally {
        if (timer !== undefined) {
          clearTimeout(timer);
        }
      }
      if (next.done === true) {
        finished = true;
        return;
      }
      // 定时器已在 yield 前清除，只度量源相邻事件的空闲间隔，不计入消费者处理耗时。
      yield next.value;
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
  // 非有限值或超上限值会被 setTimeout 警告并钳成 1ms，这里统一收敛到安全范围。
  const safeMs = clampTimerDelay(ms);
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
    }, safeMs);
  });
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
