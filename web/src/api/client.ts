import { isRecord } from '@harness/web-contract';
import type {
  CancelRunResponse,
  CreateSessionResponse,
  LoginResponse,
  MeResponse,
  MetaResponse,
  SessionMessagesResponse,
  SessionsResponse,
} from '@harness/web-contract';

export class ApiError extends Error {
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
    this.name = 'ApiError';
    this.status = options.status;
    this.code = options.code;
    this.requestId = options.requestId;
    this.retryAfter = options.retryAfter;
  }
}

export function readCookie(name: string): string | undefined {
  if (typeof document === 'undefined') {
    return undefined;
  }
  for (const part of document.cookie.split(';')) {
    const index = part.indexOf('=');
    if (index === -1) {
      continue;
    }
    if (part.slice(0, index).trim() === name) {
      return part.slice(index + 1).trim();
    }
  }
  return undefined;
}

function parseRetryAfter(response: Response): number | undefined {
  const header = response.headers.get('retry-after');
  if (header === null || header.trim() === '') {
    return undefined;
  }
  const seconds = Number(header);
  return Number.isFinite(seconds) && seconds >= 0 ? Math.ceil(seconds) : undefined;
}

interface RequestOptions {
  method?: 'GET' | 'POST' | 'DELETE';
  body?: unknown;
  signal?: AbortSignal;
  skipCsrf?: boolean;
}

export async function apiRequest<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const method = options.method ?? 'GET';
  const headers: Record<string, string> = {};
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  if (method !== 'GET' && options.skipCsrf !== true) {
    headers['X-CSRF-Token'] = readCookie('harness_csrf') ?? '';
  }
  const response = await fetch(path, {
    method,
    credentials: 'same-origin',
    headers,
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
  });
  if (response.status === 204) {
    return undefined as T;
  }
  if (!response.ok) {
    throw await toApiError(response);
  }
  return (await response.json()) as T;
}

async function toApiError(response: Response): Promise<ApiError> {
  const retryAfter = parseRetryAfter(response);
  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch {
    parsed = undefined;
  }
  if (
    isRecord(parsed) &&
    isRecord(parsed.error) &&
    typeof parsed.error.code === 'string' &&
    typeof parsed.error.message === 'string'
  ) {
    return new ApiError({
      status: response.status,
      code: parsed.error.code,
      message: parsed.error.message,
      ...(typeof parsed.error.requestId === 'string'
        ? { requestId: parsed.error.requestId }
        : {}),
      ...(retryAfter !== undefined ? { retryAfter } : {}),
    });
  }
  return new ApiError({
    status: response.status,
    code: 'HTTP_ERROR',
    message: response.statusText !== '' ? response.statusText : `请求失败（${response.status}）`,
    ...(retryAfter !== undefined ? { retryAfter } : {}),
  });
}

export function runUrl(sessionId: string): string {
  return `/api/sessions/${encodeURIComponent(sessionId)}/runs`;
}

export const api = {
  login(username: string, password: string): Promise<LoginResponse> {
    return apiRequest<LoginResponse>('/api/auth/login', {
      method: 'POST',
      body: { username, password },
      skipCsrf: true,
    });
  },
  logout(): Promise<void> {
    return apiRequest<void>('/api/auth/logout', { method: 'POST' });
  },
  me(): Promise<MeResponse> {
    return apiRequest<MeResponse>('/api/me');
  },
  meta(): Promise<MetaResponse> {
    return apiRequest<MetaResponse>('/api/meta');
  },
  listSessions(): Promise<SessionsResponse> {
    return apiRequest<SessionsResponse>('/api/sessions');
  },
  createSession(): Promise<CreateSessionResponse> {
    return apiRequest<CreateSessionResponse>('/api/sessions', {
      method: 'POST',
      body: {},
    });
  },
  getMessages(sessionId: string): Promise<SessionMessagesResponse> {
    return apiRequest<SessionMessagesResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/messages`,
    );
  },
  cancelRun(sessionId: string): Promise<CancelRunResponse> {
    return apiRequest<CancelRunResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/cancel`,
      { method: 'POST' },
    );
  },
  deleteSession(sessionId: string): Promise<void> {
    return apiRequest<void>(`/api/sessions/${encodeURIComponent(sessionId)}`, {
      method: 'DELETE',
    });
  },
};
