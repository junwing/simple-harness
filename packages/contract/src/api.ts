import type { UsageWire } from './events.ts';

export interface ApiErrorBody {
  error: {
    code: string;
    message: string;
    requestId: string;
  };
}

export type ErrorCode =
  | 'INVALID_BODY'
  | 'INVALID_INPUT'
  | 'INVALID_SESSION_ID'
  | 'AUTH_REQUIRED'
  | 'AUTH_INVALID'
  | 'CSRF_INVALID'
  | 'ORIGIN_INVALID'
  | 'FORBIDDEN'
  | 'SESSION_NOT_FOUND'
  | 'NOT_FOUND'
  | 'RUN_IN_PROGRESS'
  | 'NO_ACTIVE_RUN'
  | 'PAYLOAD_TOO_LARGE'
  | 'RATE_LIMITED'
  | 'INTERNAL_ERROR'
  | 'SESSION_CAPACITY'
  | 'NOT_READY'
  | 'SHUTTING_DOWN';

export type RunErrorCode =
  | 'ABORTED'
  | 'SHUTTING_DOWN'
  | 'PROVIDER_ERROR'
  | 'HARNESS_ERROR'
  | 'INTERNAL_ERROR';

export interface UserInfo {
  id: string;
  username: string;
  displayName: string;
  role: string;
}

export interface LoginRequest {
  username: string;
  password: string;
}

export interface LoginResponse {
  user: UserInfo;
}

export interface MeResponse {
  user: UserInfo;
}

export interface MetaLimits {
  maxInputChars: number;
  heartbeatMs: number;
  historyMaxMessages: number;
  sessionListMax: number;
}

export interface MetaResponse {
  model: string;
  profile?: string;
  contractVersion: number;
  limits: MetaLimits;
}

export interface SessionSummary {
  id: string;
  createdAt: string;
  updatedAt: string;
  model: string;
  profile?: string;
}

export interface SessionsResponse {
  sessions: SessionSummary[];
}

export interface CreateSessionResponse {
  session: SessionSummary;
}

export type MessageWireContentBlock =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
  | { type: 'tool_result'; toolUseId: string; content: string; isError?: boolean };

/** 与核心 `Message` / `ContentBlock` 结构一致，供浏览器与服务端共享。 */
export interface MessageWire {
  role: 'user' | 'assistant';
  content: MessageWireContentBlock[];
}

export interface SessionMessagesResponse {
  sessionId: string;
  messages: MessageWire[];
  truncated: boolean;
  running: boolean;
}

export interface CancelRunResponse {
  cancelled: true;
}

export interface RunRequest {
  input: string;
}

export interface ReadyResponse {
  status: 'ready' | 'not_ready';
  checks: Record<string, boolean>;
}

export interface HealthResponse {
  status: 'ok';
}

export { type UsageWire };
