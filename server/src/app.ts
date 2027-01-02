import { randomUUID } from 'node:crypto';
import { accessSync, constants, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { Hono } from 'hono';
import type { Context } from 'hono';
import {
  CONTRACT_VERSION,
  SSE_HEARTBEAT_FRAME,
  createRunEventEnvelope,
  encodeSseEvent,
} from '@harness/web-contract';
import type { ApiErrorBody, SessionSummary } from '@harness/web-contract';
import type { AgentEvent, ResolvedConfig } from 'learn-agent';
import {
  CSRF_COOKIE_NAME,
  CSRF_HEADER_NAME,
  SESSION_COOKIE_NAME,
  generateCsrfToken,
  parseCookies,
  serializeCookie,
  signSessionToken,
  timingSafeEqualString,
  verifySessionToken,
} from './auth/cookies.ts';
import { verifyPassword } from './auth/password.ts';
import { UserStore as Users } from './auth/users.ts';
import type { UserRecord, UserStore } from './auth/users.ts';
import type { WebEnv } from './env.ts';
import { ApiError, mapRunException, toErrorBody } from './errors.ts';
import { LoginAttemptTracker, SlidingWindowLimiter } from './ops/rate-limit.ts';
import type { Logger } from './ops/logger.ts';
import type { Metrics } from './ops/metrics.ts';
import { sanitizeErrorMessage, sanitizeField } from './ops/sanitize.ts';
import type { ActiveRunHandle, SessionManager } from './session/manager.ts';
import { isValidSessionId } from './session/store.ts';

const CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'";

export interface AppLifecycle {
  shuttingDown: boolean;
}

export interface AppDeps {
  env: WebEnv;
  baseConfig: ResolvedConfig;
  users: UserStore;
  logger: Logger;
  metrics: Metrics;
  manager: SessionManager;
  lifecycle: AppLifecycle;
  now?: () => number;
  getRemoteAddress?: (c: Context<AppEnv>) => string | undefined;
}

interface AppVariables {
  requestId: string;
  userId?: string;
  sessionId?: string;
  errorCode?: string;
}

export type AppEnv = { Variables: AppVariables };

type AppContext = Context<AppEnv>;

interface AppRuntimeDeps extends AppDeps {
  apiLimiter: SlidingWindowLimiter;
  runLimiter: SlidingWindowLimiter;
  loginAttempts: LoginAttemptTracker;
}

function applySecurityHeaders(response: Response, pathname: string): void {
  response.headers.set('Content-Security-Policy', CSP);
  response.headers.set('X-Content-Type-Options', 'nosniff');
  response.headers.set('Referrer-Policy', 'no-referrer');
  response.headers.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  response.headers.set('X-Frame-Options', 'DENY');
  if (pathname.startsWith('/api/') && !response.headers.has('cache-control')) {
    response.headers.set('Cache-Control', 'no-store');
  }
}

function normalizeIp(address: string): string {
  const trimmed = address.trim();
  if (trimmed.startsWith('::ffff:')) {
    return trimmed.slice('::ffff:'.length);
  }
  return trimmed;
}

function isLoopbackAddress(address: string | undefined): boolean {
  if (address === undefined) {
    return false;
  }
  const normalized = normalizeIp(address);
  return normalized === '127.0.0.1' || normalized === '::1';
}

function isTrustedProxyAddress(env: WebEnv, address: string | undefined): boolean {
  if (address === undefined) {
    return false;
  }
  const normalized = normalizeIp(address);
  return env.trustedProxyIps.some((item) => normalizeIp(item) === normalized);
}

function getRemoteAddress(c: AppContext, deps: AppDeps): string | undefined {
  if (deps.getRemoteAddress !== undefined) {
    return deps.getRemoteAddress(c);
  }
  const env = (c.env ?? undefined) as
    | { incoming?: { socket?: { remoteAddress?: string } } }
    | undefined;
  return env?.incoming?.socket?.remoteAddress;
}

/** 认证：本地 Cookie 会话或 proxy 模式可信代理用户头。 */
function authenticate(c: AppContext, deps: AppRuntimeDeps): UserRecord {
  const env = deps.env;
  if (env.authMode === 'proxy') {
    const address = getRemoteAddress(c, deps);
    if (!env.trustProxy || !isTrustedProxyAddress(env, address)) {
      throw new ApiError(401, 'AUTH_REQUIRED', '需要登录');
    }
    const rawHeader = c.req.header(env.proxyUserHeader);
    const username = rawHeader?.trim();
    if (username === undefined || username === '') {
      throw new ApiError(401, 'AUTH_REQUIRED', '需要登录');
    }
    const user = deps.users.getByUsername(username);
    if (user === undefined) {
      throw new ApiError(401, 'AUTH_INVALID', '用户无效');
    }
    return user;
  }
  const cookies = parseCookies(c.req.header('cookie'));
  const token = cookies.get(SESSION_COOKIE_NAME);
  if (token === undefined || token === '') {
    throw new ApiError(401, 'AUTH_REQUIRED', '需要登录');
  }
  const nowSeconds = Math.floor((deps.now?.() ?? Date.now()) / 1000);
  const payload = verifySessionToken(token, env.authSecret, nowSeconds);
  if (payload === undefined) {
    throw new ApiError(401, 'AUTH_INVALID', '登录已失效');
  }
  const user = deps.users.getById(payload.uid);
  if (user === undefined) {
    throw new ApiError(401, 'AUTH_INVALID', '登录已失效');
  }
  return user;
}

function requireAuth(c: AppContext, deps: AppRuntimeDeps): UserRecord {
  const user = authenticate(c, deps);
  c.set('userId', user.id);
  return user;
}

function verifyOrigin(c: AppContext, env: WebEnv): void {
  const origin = c.req.header('origin');
  if (origin === undefined) {
    return;
  }
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    throw new ApiError(403, 'ORIGIN_INVALID', '不接受的请求来源');
  }
  const requestUrl = new URL(c.req.url);
  const forwardedHost = env.trustProxy ? c.req.header('x-forwarded-host') : undefined;
  const hostHeader =
    (forwardedHost ?? c.req.header('host') ?? requestUrl.host).split(',')[0]?.trim().toLowerCase() ??
    '';
  if (hostHeader === '') {
    throw new ApiError(403, 'ORIGIN_INVALID', '不接受的请求来源');
  }
  let proto = requestUrl.protocol.replace(/:$/, '').toLowerCase();
  if (env.trustProxy) {
    const forwardedProto = c.req.header('x-forwarded-proto');
    if (forwardedProto !== undefined && forwardedProto.trim() !== '') {
      proto = (forwardedProto.split(',')[0] ?? proto).trim().toLowerCase();
    }
  }
  if (parsed.protocol.toLowerCase() !== `${proto}:` || parsed.host.toLowerCase() !== hostHeader) {
    throw new ApiError(403, 'ORIGIN_INVALID', '不接受的请求来源');
  }
}

function verifyCsrf(c: AppContext): void {
  const cookies = parseCookies(c.req.header('cookie'));
  const cookieToken = cookies.get(CSRF_COOKIE_NAME);
  const headerToken = c.req.header(CSRF_HEADER_NAME);
  if (
    cookieToken === undefined ||
    cookieToken === '' ||
    headerToken === undefined ||
    headerToken === '' ||
    !timingSafeEqualString(cookieToken, headerToken)
  ) {
    throw new ApiError(403, 'CSRF_INVALID', 'CSRF 校验失败');
  }
}

function verifyWriteProtection(c: AppContext, deps: AppRuntimeDeps): void {
  verifyOrigin(c, deps.env);
  verifyCsrf(c);
}

async function readJsonBody(c: AppContext, env: WebEnv): Promise<unknown> {
  const contentType = (c.req.header('content-type') ?? '').split(';')[0]?.trim().toLowerCase();
  if (contentType !== 'application/json') {
    throw new ApiError(400, 'INVALID_BODY', 'Content-Type 必须为 application/json');
  }
  const lengthHeader = c.req.header('content-length');
  if (lengthHeader !== undefined) {
    const declared = Number(lengthHeader);
    if (Number.isFinite(declared) && declared > env.jsonBodyLimitBytes) {
      throw new ApiError(413, 'PAYLOAD_TOO_LARGE', '请求体超过大小限制');
    }
  }
  let text: string;
  try {
    text = await c.req.text();
  } catch {
    throw new ApiError(400, 'INVALID_BODY', '读取请求体失败');
  }
  if (Buffer.byteLength(text, 'utf8') > env.jsonBodyLimitBytes) {
    throw new ApiError(413, 'PAYLOAD_TOO_LARGE', '请求体超过大小限制');
  }
  if (text.trim() === '') {
    throw new ApiError(400, 'INVALID_BODY', '请求体不能为空');
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new ApiError(400, 'INVALID_BODY', '请求体不是合法 JSON');
  }
}

function parseRequestBodyObject(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ApiError(400, 'INVALID_BODY', '请求体必须为 JSON 对象');
  }
  return value as Record<string, unknown>;
}

function buildErrorResponse(
  c: AppContext,
  error: unknown,
  deps: AppDeps,
  requestId: string,
): Response {
  let apiError: ApiError;
  if (error instanceof ApiError) {
    apiError = error;
  } else {
    deps.logger.error('http.unhandled_error', {
      requestId,
      method: c.req.method,
      path: c.req.path,
      message: sanitizeErrorMessage(error instanceof Error ? error.message : String(error)),
    });
    apiError = new ApiError(500, 'INTERNAL_ERROR', '服务内部错误');
  }
  c.set('errorCode', apiError.code);
  const body: ApiErrorBody = toErrorBody(apiError, requestId);
  const headers = new Headers({ 'Content-Type': 'application/json; charset=utf-8' });
  for (const [key, value] of Object.entries(apiError.headers)) {
    headers.set(key, value);
  }
  return new Response(JSON.stringify(body), { status: apiError.status, headers });
}

const STATIC_API_ROUTES = new Set([
  '/api/health',
  '/api/ready',
  '/api/metrics',
  '/api/auth/login',
  '/api/auth/logout',
  '/api/me',
  '/api/meta',
  '/api/sessions',
]);

function normalizeRoutePattern(c: AppContext): string {
  const pathname = c.req.path;
  if (STATIC_API_ROUTES.has(pathname)) {
    return pathname;
  }
  const sessionPatterns: Array<[RegExp, string]> = [
    [/^\/api\/sessions\/[^/]+\/messages$/, '/api/sessions/:id/messages'],
    [/^\/api\/sessions\/[^/]+\/runs$/, '/api/sessions/:id/runs'],
    [/^\/api\/sessions\/[^/]+\/cancel$/, '/api/sessions/:id/cancel'],
    [/^\/api\/sessions\/[^/]+$/, '/api/sessions/:id'],
  ];
  for (const [pattern, label] of sessionPatterns) {
    if (pattern.test(pathname)) {
      return label;
    }
  }
  if (pathname === '/api' || pathname.startsWith('/api/')) {
    return 'api_unmatched';
  }
  return 'static';
}

function finalizeResponse(
  c: AppContext,
  response: Response,
  deps: AppDeps,
  requestId: string,
  startedAt: number,
): Response {
  response.headers.set('X-Request-Id', requestId);
  applySecurityHeaders(response, c.req.path);
  const durationMs = Math.max(0, (deps.now?.() ?? Date.now()) - startedAt);
  const route = normalizeRoutePattern(c);
  deps.metrics.incHttpRequest(c.req.method, route, response.status);
  deps.logger.info('http.request', {
    requestId,
    method: c.req.method,
    path: c.req.path,
    route,
    status: response.status,
    durationMs,
    userId: c.get('userId'),
    sessionId: c.get('sessionId'),
    code: c.get('errorCode'),
  });
  return response;
}

function consumeApiLimit(c: AppContext, deps: AppRuntimeDeps, user: UserRecord): void {
  const decision = deps.apiLimiter.consume(user.id, deps.env.rateLimitApiPerMin);
  if (!decision.allowed) {
    deps.logger.info('rate_limit', {
      requestId: c.get('requestId'),
      userId: user.id,
      path: c.req.path,
      limit: 'api',
    });
    throw new ApiError(429, 'RATE_LIMITED', '请求过于频繁，请稍后再试', {
      'Retry-After': String(decision.retryAfterSeconds),
    });
  }
}

function requireSessionId(c: AppContext): string {
  const sessionId = c.req.param('id');
  if (sessionId === undefined || !isValidSessionId(sessionId)) {
    throw new ApiError(400, 'INVALID_SESSION_ID', '会话 id 不合法');
  }
  c.set('sessionId', sessionId);
  return sessionId;
}

function toWireToolCall(call: { id: string; name: string; input: Record<string, unknown> }) {
  return { id: call.id, name: call.name, input: call.input };
}

function toWireUsage(usage: NonNullable<Extract<AgentEvent, { type: 'run_end' }>['usage']>) {
  return {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    ...(usage.cacheReadInputTokens !== undefined
      ? { cacheReadInputTokens: usage.cacheReadInputTokens }
      : {}),
    ...(usage.cacheCreationInputTokens !== undefined
      ? { cacheCreationInputTokens: usage.cacheCreationInputTokens }
      : {}),
  };
}

function mapAgentEvent(
  event: AgentEvent,
  context: { seq: number; runId: string; sessionId: string },
) {
  switch (event.type) {
    case 'run_start':
      return createRunEventEnvelope({
        seq: context.seq,
        runId: event.runId,
        sessionId: context.sessionId,
        type: 'run_start',
        payload: {},
      });
    case 'step_start':
      return createRunEventEnvelope({
        seq: context.seq,
        runId: context.runId,
        sessionId: context.sessionId,
        type: 'step_start',
        payload: { step: event.step },
      });
    case 'reasoning_delta':
      return createRunEventEnvelope({
        seq: context.seq,
        runId: context.runId,
        sessionId: context.sessionId,
        type: 'thinking_delta',
        payload: { text: event.text },
      });
    case 'text_delta':
      return createRunEventEnvelope({
        seq: context.seq,
        runId: context.runId,
        sessionId: context.sessionId,
        type: 'text_delta',
        payload: { text: event.text },
      });
    case 'tool_start':
      return createRunEventEnvelope({
        seq: context.seq,
        runId: context.runId,
        sessionId: context.sessionId,
        type: 'tool_start',
        payload: { call: toWireToolCall(event.call) },
      });
    case 'tool_end':
      return createRunEventEnvelope({
        seq: context.seq,
        runId: context.runId,
        sessionId: context.sessionId,
        type: 'tool_end',
        payload: {
          call: toWireToolCall(event.call),
          result: {
            callId: event.result.callId,
            content: event.result.content,
            isError: event.result.isError,
          },
        },
      });
    case 'step_end':
      return createRunEventEnvelope({
        seq: context.seq,
        runId: context.runId,
        sessionId: context.sessionId,
        type: 'step_end',
        payload: { step: event.step },
      });
    case 'run_end':
      return createRunEventEnvelope({
        seq: context.seq,
        runId: context.runId,
        sessionId: context.sessionId,
        type: 'run_end',
        payload: {
          reason: event.reason,
          ...(event.usage !== undefined ? { usage: toWireUsage(event.usage) } : {}),
        },
      });
  }
}

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

function isPathInsideRoot(rootReal: string, candidateReal: string): boolean {
  return candidateReal === rootReal || candidateReal.startsWith(`${rootReal}${path.sep}`);
}

function readFileInsideStaticDir(staticDir: string, relativePath: string): Buffer | undefined {
  try {
    const rootReal = realpathSync(staticDir);
    const fullPath = path.join(rootReal, relativePath);
    const real = realpathSync(fullPath);
    if (!isPathInsideRoot(rootReal, real)) {
      return undefined;
    }
    if (!statSync(real).isFile()) {
      return undefined;
    }
    return readFileSync(real);
  } catch {
    return undefined;
  }
}

function serveStatic(c: AppContext, deps: AppRuntimeDeps): Response {
  const staticDir = deps.env.staticDir;
  if (staticDir === undefined) {
    throw new ApiError(404, 'NOT_FOUND', '接口不存在');
  }
  const method = c.req.method;
  if (method !== 'GET' && method !== 'HEAD') {
    throw new ApiError(404, 'NOT_FOUND', '接口不存在');
  }
  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(c.req.path);
  } catch {
    throw new ApiError(404, 'NOT_FOUND', '资源不存在');
  }
  if (decodedPath.includes('\0')) {
    throw new ApiError(404, 'NOT_FOUND', '资源不存在');
  }
  const segments = decodedPath.split('/').filter((segment) => segment !== '');
  if (segments.some((segment) => segment === '..' || segment === '.')) {
    throw new ApiError(404, 'NOT_FOUND', '资源不存在');
  }
  const relative = segments.join('/');
  const tryFile = (target: string): Response | undefined => {
    const body = readFileInsideStaticDir(staticDir, target);
    if (body === undefined) {
      return undefined;
    }
    const isAsset = target.startsWith('assets/');
    const cacheControl =
      target === 'index.html' || !isAsset ? 'no-cache' : 'public, max-age=31536000, immutable';
    const ext = path.extname(target).toLowerCase();
    const contentType = CONTENT_TYPES[ext] ?? 'application/octet-stream';
    const headers = new Headers({
      'Content-Type': contentType,
      'Cache-Control': cacheControl,
      'Content-Length': String(body.byteLength),
    });
    return new Response(method === 'HEAD' ? null : new Uint8Array(body), {
      status: 200,
      headers,
    });
  };
  if (relative !== '') {
    const served = tryFile(relative);
    if (served !== undefined) {
      return served;
    }
  }
  const hasExtension = path.extname(c.req.path) !== '';
  if (!hasExtension) {
    const index = tryFile('index.html');
    if (index !== undefined) {
      return index;
    }
  }
  throw new ApiError(404, 'NOT_FOUND', '资源不存在');
}

function createRunStream(
  c: AppContext,
  deps: AppRuntimeDeps,
  handle: ActiveRunHandle,
  input: string,
  requestId: string,
  userId: string,
  sessionId: string,
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let closed = false;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let onAbort: (() => void) | undefined;
  let seq = 0;
  let runId = handle.runId;
  let finishedReason:
    | 'completed'
    | 'max_steps'
    | 'max_tokens'
    | 'empty_output'
    | 'error'
    | 'cancelled' = 'error';
  let sawRunEnd = false;
  let runStartLogged = false;
  const startedAt = deps.now?.() ?? Date.now();
  const toolStartTimes = new Map<string, number>();

  return new ReadableStream<Uint8Array>({
    async start(controller) {
      const write = (chunk: string) => {
        if (closed) {
          return;
        }
        try {
          controller.enqueue(encoder.encode(chunk));
        } catch {
          closed = true;
        }
      };
      heartbeat = setInterval(() => {
        write(SSE_HEARTBEAT_FRAME);
      }, deps.env.heartbeatMs);
      heartbeat.unref();
      const abort = () => {
        handle.controller.abort();
      };
      onAbort = abort;
      if (c.req.raw.signal.aborted) {
        abort();
      } else {
        c.req.raw.signal.addEventListener('abort', abort, { once: true });
      }

      try {
        for await (const event of handle.agent.run(input, { signal: handle.controller.signal })) {
          if (event.type === 'run_start') {
            runId = event.runId;
            if (!runStartLogged) {
              runStartLogged = true;
              deps.logger.info('run.start', { requestId, userId, sessionId, runId });
            }
          }
          seq += 1;
          const envelope = mapAgentEvent(event, { seq, runId, sessionId });
          write(encodeSseEvent(envelope));
          if (event.type === 'tool_start') {
            toolStartTimes.set(event.call.id, deps.now?.() ?? Date.now());
          } else if (event.type === 'tool_end') {
            const startedTool = toolStartTimes.get(event.call.id);
            const durationMs =
              startedTool !== undefined
                ? Math.max(0, (deps.now?.() ?? Date.now()) - startedTool)
                : undefined;
            deps.logger.info('tool.call', {
              requestId,
              userId,
              sessionId,
              runId,
              tool: event.call.name,
              isError: event.result.isError,
              ...(durationMs !== undefined ? { durationMs } : {}),
            });
          } else if (event.type === 'run_end') {
            sawRunEnd = true;
            finishedReason = event.reason;
          }
          if (closed) {
            handle.controller.abort();
          }
        }
        if (!sawRunEnd && handle.controller.signal.aborted) {
          finishedReason = 'cancelled';
        }
      } catch (error) {
        const mapping = mapRunException(error, {
          abortedBySignal: handle.controller.signal.aborted,
          shuttingDown: deps.lifecycle.shuttingDown,
        });
        finishedReason = mapping.finishedReason;
        if (mapping.code === 'PROVIDER_ERROR') {
          deps.metrics.incProviderError(String(mapping.providerStatus ?? 'unknown'));
        }
        if (mapping.code === 'INTERNAL_ERROR') {
          deps.logger.error('run.internal_error', {
            requestId,
            userId,
            sessionId,
            runId,
            message: sanitizeErrorMessage(error instanceof Error ? error.message : String(error)),
          });
        }
        if (!closed) {
          seq += 1;
          const envelope = createRunEventEnvelope({
            seq,
            runId,
            sessionId,
            type: 'run_error',
            payload: { code: mapping.code, message: mapping.message },
          });
          write(encodeSseEvent(envelope));
        }
      } finally {
        if (heartbeat !== undefined) {
          clearInterval(heartbeat);
          heartbeat = undefined;
        }
        if (onAbort !== undefined) {
          c.req.raw.signal.removeEventListener('abort', onAbort);
        }
        if (!runStartLogged) {
          runStartLogged = true;
          deps.logger.info('run.start', { requestId, userId, sessionId, runId });
        }
        handle.finish();
        deps.metrics.decSseConnection();
        deps.metrics.incRunFinished(finishedReason);
        deps.logger.info('run.end', {
          requestId,
          userId,
          sessionId,
          runId,
          reason: finishedReason,
          durationMs: Math.max(0, (deps.now?.() ?? Date.now()) - startedAt),
          cancelled: finishedReason === 'cancelled',
        });
        closed = true;
        try {
          controller.close();
        } catch {
          // 客户端已断开或流已关闭
        }
      }
    },
    cancel() {
      closed = true;
      handle.controller.abort();
    },
  });
}

export function createApp(options: AppDeps): Hono<AppEnv> {
  const deps: AppRuntimeDeps = {
    ...options,
    apiLimiter: new SlidingWindowLimiter({ windowMs: 60_000, now: options.now }),
    runLimiter: new SlidingWindowLimiter({ windowMs: 60_000, now: options.now }),
    loginAttempts: new LoginAttemptTracker({
      windowMs: options.env.loginWindowMs,
      maxAttempts: options.env.loginMaxAttempts,
      now: options.now,
    }),
  };
  const app = new Hono<AppEnv>();
  const now = deps.now ?? Date.now;

  app.use('*', async (c, next) => {
    const requestId = randomUUID();
    c.set('requestId', requestId);
    const startedAt = now();
    try {
      await next();
    } catch (error) {
      const response = buildErrorResponse(c, error, deps, requestId);
      return finalizeResponse(c, response, deps, requestId, startedAt);
    }
    return finalizeResponse(c, c.res, deps, requestId, startedAt);
  });

  app.get('/api/health', (c) => c.json({ status: 'ok' }));

  app.get('/api/ready', (c) => {
    let storageOk = true;
    try {
      accessSync(deps.env.workspaceRoot, constants.W_OK);
      accessSync(deps.env.sessionRoot, constants.W_OK);
    } catch {
      storageOk = false;
    }
    const checks = {
      config: true,
      storage: storageOk,
      shuttingDown: deps.lifecycle.shuttingDown,
    };
    const ready = checks.config && checks.storage && !checks.shuttingDown;
    return c.json({ status: ready ? 'ready' : 'not_ready', checks }, ready ? 200 : 503);
  });

  app.get('/api/metrics', (c) => {
    if (deps.env.metricsToken !== undefined) {
      const authorization = c.req.header('authorization') ?? '';
      const prefix = 'Bearer ';
      if (
        !authorization.startsWith(prefix) ||
        !timingSafeEqualString(authorization.slice(prefix.length), deps.env.metricsToken)
      ) {
        throw new ApiError(401, 'AUTH_REQUIRED', '需要认证');
      }
    } else if (!isLoopbackAddress(getRemoteAddress(c, deps))) {
      throw new ApiError(404, 'NOT_FOUND', '接口不存在');
    }
    return new Response(deps.metrics.render(), {
      status: 200,
      headers: { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8' },
    });
  });

  app.post('/api/auth/login', async (c) => {
    if (deps.env.authMode === 'proxy') {
      throw new ApiError(404, 'NOT_FOUND', '接口不存在');
    }
    verifyOrigin(c, deps.env);
    const body = parseRequestBodyObject(await readJsonBody(c, deps.env));
    const username = body.username;
    const password = body.password;
    if (
      typeof username !== 'string' ||
      username.trim() === '' ||
      username.length > 64 ||
      typeof password !== 'string' ||
      password === '' ||
      password.length > 1024
    ) {
      throw new ApiError(400, 'INVALID_BODY', '用户名或密码格式不合法');
    }
    const ip = getRemoteAddress(c, deps) ?? 'unknown';
    const attemptKey = `${ip}|${username}`;
    const blocked = deps.loginAttempts.check(attemptKey);
    if (blocked.blocked) {
      deps.logger.info('rate_limit', {
        requestId: c.get('requestId'),
        path: c.req.path,
        limit: 'login',
      });
      throw new ApiError(429, 'RATE_LIMITED', '登录尝试过于频繁，请稍后再试', {
        'Retry-After': String(blocked.retryAfterSeconds),
      });
    }
    const user = deps.users.getByUsername(username);
    const valid = user !== undefined && verifyPassword(password, user.passwordHash);
    if (!valid) {
      deps.loginAttempts.recordFailure(attemptKey);
      deps.logger.info('auth.login.failure', {
        requestId: c.get('requestId'),
        username: sanitizeField(username),
      });
      throw new ApiError(401, 'AUTH_INVALID', '用户名或密码错误');
    }
    deps.loginAttempts.reset(attemptKey);
    const nowSeconds = Math.floor(now() / 1000);
    const token = signSessionToken(
      { uid: user.id, iat: nowSeconds, exp: nowSeconds + deps.env.sessionTtlS },
      deps.env.authSecret,
    );
    const csrf = generateCsrfToken();
    const response = c.json({ user: Users.toPublic(user) });
    response.headers.append(
      'Set-Cookie',
      serializeCookie(SESSION_COOKIE_NAME, token, {
        maxAgeSeconds: deps.env.sessionTtlS,
        httpOnly: true,
        secure: deps.env.cookieSecure,
      }),
    );
    response.headers.append(
      'Set-Cookie',
      serializeCookie(CSRF_COOKIE_NAME, csrf, {
        maxAgeSeconds: deps.env.sessionTtlS,
        httpOnly: false,
        secure: deps.env.cookieSecure,
      }),
    );
    deps.logger.info('auth.login.success', {
      requestId: c.get('requestId'),
      userId: user.id,
    });
    return response;
  });

  app.post('/api/auth/logout', (c) => {
    if (deps.env.authMode === 'proxy') {
      throw new ApiError(404, 'NOT_FOUND', '接口不存在');
    }
    const user = requireAuth(c, deps);
    consumeApiLimit(c, deps, user);
    verifyWriteProtection(c, deps);
    const response = new Response(null, { status: 204 });
    response.headers.append(
      'Set-Cookie',
      serializeCookie(SESSION_COOKIE_NAME, '', {
        maxAgeSeconds: 0,
        httpOnly: true,
        secure: deps.env.cookieSecure,
      }),
    );
    response.headers.append(
      'Set-Cookie',
      serializeCookie(CSRF_COOKIE_NAME, '', {
        maxAgeSeconds: 0,
        httpOnly: false,
        secure: deps.env.cookieSecure,
      }),
    );
    deps.logger.info('auth.logout', { requestId: c.get('requestId'), userId: user.id });
    return response;
  });

  app.get('/api/me', (c) => {
    const user = requireAuth(c, deps);
    consumeApiLimit(c, deps, user);
    if (deps.env.authMode === 'proxy') {
      const cookies = parseCookies(c.req.header('cookie'));
      if (!cookies.has(CSRF_COOKIE_NAME)) {
        const csrf = generateCsrfToken();
        const response = c.json({ user: Users.toPublic(user) });
        response.headers.append(
          'Set-Cookie',
          serializeCookie(CSRF_COOKIE_NAME, csrf, {
            maxAgeSeconds: deps.env.sessionTtlS,
            httpOnly: false,
            secure: deps.env.cookieSecure,
          }),
        );
        return response;
      }
    }
    return c.json({ user: Users.toPublic(user) });
  });

  app.get('/api/meta', (c) => {
    const user = requireAuth(c, deps);
    consumeApiLimit(c, deps, user);
    return c.json({
      model: deps.baseConfig.model.model,
      ...(deps.baseConfig.profile !== undefined ? { profile: deps.baseConfig.profile } : {}),
      contractVersion: CONTRACT_VERSION,
      limits: {
        maxInputChars: deps.env.maxInputChars,
        heartbeatMs: deps.env.heartbeatMs,
        historyMaxMessages: deps.env.historyMaxMessages,
        sessionListMax: deps.env.sessionListMax,
      },
    });
  });

  app.get('/api/sessions', async (c) => {
    const user = requireAuth(c, deps);
    consumeApiLimit(c, deps, user);
    let sessions: SessionSummary[];
    try {
      sessions = await deps.manager.listSessions(user.id);
    } catch (error) {
      if (error instanceof ApiError) {
        throw error;
      }
      deps.logger.error('session.list_failed', {
        requestId: c.get('requestId'),
        userId: user.id,
        message: sanitizeErrorMessage(error instanceof Error ? error.message : String(error)),
      });
      throw new ApiError(500, 'INTERNAL_ERROR', '读取会话列表失败');
    }
    return c.json({ sessions });
  });

  app.post('/api/sessions', async (c) => {
    const user = requireAuth(c, deps);
    consumeApiLimit(c, deps, user);
    verifyWriteProtection(c, deps);
    if (deps.lifecycle.shuttingDown) {
      throw new ApiError(503, 'SHUTTING_DOWN', '服务正在关闭');
    }
    parseRequestBodyObject(await readJsonBody(c, deps.env));
    const session = await deps.manager.createSession(user.id);
    c.set('sessionId', session.id);
    deps.logger.info('session.create', {
      requestId: c.get('requestId'),
      userId: user.id,
      sessionId: session.id,
    });
    return c.json({ session }, 201);
  });

  app.get('/api/sessions/:id/messages', async (c) => {
    const user = requireAuth(c, deps);
    consumeApiLimit(c, deps, user);
    const sessionId = requireSessionId(c);
    const result = await deps.manager.getMessages(user.id, sessionId);
    return c.json(result);
  });

  app.post('/api/sessions/:id/runs', async (c) => {
    const requestId = c.get('requestId');
    const user = requireAuth(c, deps);
    consumeApiLimit(c, deps, user);
    verifyWriteProtection(c, deps);
    const sessionId = requireSessionId(c);
    if (deps.lifecycle.shuttingDown) {
      throw new ApiError(503, 'SHUTTING_DOWN', '服务正在关闭');
    }
    const body = parseRequestBodyObject(await readJsonBody(c, deps.env));
    const input = body.input;
    if (
      typeof input !== 'string' ||
      input.trim() === '' ||
      input.length > deps.env.maxInputChars
    ) {
      throw new ApiError(400, 'INVALID_INPUT', '输入不能为空且不能超过长度限制');
    }
    const runDecision = deps.runLimiter.consume(user.id, deps.env.rateLimitRunsPerMin);
    if (!runDecision.allowed) {
      deps.logger.info('rate_limit', {
        requestId,
        userId: user.id,
        path: c.req.path,
        limit: 'runs',
      });
      throw new ApiError(429, 'RATE_LIMITED', '发起运行过于频繁，请稍后再试', {
        'Retry-After': String(runDecision.retryAfterSeconds),
      });
    }
    const handle = await deps.manager.startRun(user.id, sessionId);
    deps.metrics.incSseConnection();
    const stream = createRunStream(c, deps, handle, input, requestId, user.id, sessionId);
    return new Response(stream, {
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      },
    });
  });

  app.post('/api/sessions/:id/cancel', async (c) => {
    const user = requireAuth(c, deps);
    consumeApiLimit(c, deps, user);
    verifyWriteProtection(c, deps);
    const sessionId = requireSessionId(c);
    await deps.manager.cancelRun(user.id, sessionId);
    return c.json({ cancelled: true }, 202);
  });

  app.delete('/api/sessions/:id', async (c) => {
    const user = requireAuth(c, deps);
    consumeApiLimit(c, deps, user);
    verifyWriteProtection(c, deps);
    const sessionId = requireSessionId(c);
    if (deps.lifecycle.shuttingDown) {
      throw new ApiError(503, 'SHUTTING_DOWN', '服务正在关闭');
    }
    await deps.manager.deleteSession(user.id, sessionId);
    deps.logger.info('session.delete', {
      requestId: c.get('requestId'),
      userId: user.id,
      sessionId,
    });
    return new Response(null, { status: 204 });
  });

  app.all('*', (c) => {
    if (c.req.path === '/api' || c.req.path.startsWith('/api/')) {
      throw new ApiError(404, 'NOT_FOUND', '接口不存在');
    }
    return serveStatic(c, deps);
  });

  app.onError((error, c) => {
    const requestId = c.get('requestId') ?? randomUUID();
    const response = buildErrorResponse(c, error, deps, requestId);
    return finalizeResponse(c, response, deps, requestId, now());
  });

  app.notFound((c) => {
    const requestId = c.get('requestId') ?? randomUUID();
    const response = buildErrorResponse(
      c,
      new ApiError(404, 'NOT_FOUND', '接口不存在'),
      deps,
      requestId,
    );
    return finalizeResponse(c, response, deps, requestId, now());
  });

  return app;
}
