import type { ApiErrorBody, RunErrorCode } from '@harness/web-contract';
import { ProviderError, HarnessError } from 'learn-agent';
import { sanitizeErrorMessage } from './ops/sanitize.ts';

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly headers: Record<string, string>;

  constructor(
    status: number,
    code: string,
    message: string,
    headers: Record<string, string> = {},
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.headers = headers;
  }
}

export function toErrorBody(error: ApiError, requestId: string): ApiErrorBody {
  return {
    error: {
      code: error.code,
      message: error.message,
      requestId,
    },
  };
}

export interface RunErrorMapping {
  code: RunErrorCode;
  message: string;
  finishedReason: 'error' | 'cancelled';
  providerStatus?: number;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

/**
 * 将 `agent.run` 抛出的异常映射为 SSE 流内 `run_error` 负载。
 * 仅暴露清洗后的摘要，绝不返回堆栈、文件绝对路径或上游响应原文。
 */
export function mapRunException(
  error: unknown,
  options: { abortedBySignal: boolean; shuttingDown: boolean },
): RunErrorMapping {
  if (isAbortError(error) || options.abortedBySignal) {
    if (options.shuttingDown) {
      return {
        code: 'SHUTTING_DOWN',
        message: '服务正在关闭，运行已中止',
        finishedReason: 'cancelled',
      };
    }
    return {
      code: 'ABORTED',
      message: '运行已取消',
      finishedReason: 'cancelled',
    };
  }
  if (error instanceof ProviderError) {
    const prefix = error.status !== undefined ? `HTTP ${error.status}` : '请求失败';
    return {
      code: 'PROVIDER_ERROR',
      message: sanitizeErrorMessage(`模型服务错误（${prefix}）：${error.message}`),
      finishedReason: 'error',
      ...(error.status !== undefined ? { providerStatus: error.status } : {}),
    };
  }
  if (error instanceof HarnessError) {
    return {
      code: 'HARNESS_ERROR',
      message: sanitizeErrorMessage(error.message),
      finishedReason: 'error',
    };
  }
  return {
    code: 'INTERNAL_ERROR',
    message: '服务内部错误',
    finishedReason: 'error',
  };
}
