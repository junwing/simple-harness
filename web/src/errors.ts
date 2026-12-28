import { ApiError } from './api/client.ts';
import { ProtocolError, SseRequestError, StreamInterruptedError } from './api/sse.ts';

interface CodedError {
  status: number;
  message: string;
  retryAfter?: number;
}

function asCodedError(error: unknown): CodedError | undefined {
  if (error instanceof ApiError || error instanceof SseRequestError) {
    return error;
  }
  return undefined;
}

export function describeRequestError(error: unknown): string {
  const coded = asCodedError(error);
  if (coded !== undefined) {
    if (coded.status === 401) {
      return '登录已失效，请重新登录';
    }
    if (coded.status === 403) {
      return '无权限或请求校验失败';
    }
    if (coded.status === 404) {
      return '资源不存在或已被删除';
    }
    if (coded.status === 409) {
      return coded.message !== '' ? coded.message : '该会话已有运行中的任务';
    }
    if (coded.status === 413) {
      return '请求内容过大';
    }
    if (coded.status === 429) {
      return coded.retryAfter !== undefined
        ? `请求过于频繁，请在 ${coded.retryAfter} 秒后重试`
        : '请求过于频繁，请稍后再试';
    }
    if (coded.status >= 500) {
      return '服务暂时不可用，请稍后重试';
    }
    return coded.message !== '' ? coded.message : '请求失败';
  }
  if (error instanceof ProtocolError) {
    return '协议错误：无法解析事件流';
  }
  if (error instanceof StreamInterruptedError) {
    return '连接中断，请刷新历史以获取完整内容';
  }
  if (error instanceof Error && error.name === 'AbortError') {
    return '已取消';
  }
  if (error instanceof TypeError) {
    return '网络错误，请稍后重试';
  }
  return '发生未知错误，请稍后重试';
}

export function loginErrorMessage(error: unknown): string {
  const coded = asCodedError(error);
  if (coded !== undefined) {
    if (coded.status === 401) {
      return '用户名或密码错误';
    }
    if (coded.status === 429) {
      return coded.retryAfter !== undefined
        ? `登录尝试过于频繁，请在 ${coded.retryAfter} 秒后重试`
        : '登录尝试过于频繁，请稍后再试';
    }
  }
  if (error instanceof TypeError) {
    return '网络错误，请稍后重试';
  }
  return '登录失败，请稍后重试';
}

export function isUnauthorized(error: unknown): boolean {
  const coded = asCodedError(error);
  return coded !== undefined && coded.status === 401;
}

export function isConflict(error: unknown): boolean {
  const coded = asCodedError(error);
  return coded !== undefined && coded.status === 409;
}

export function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}
