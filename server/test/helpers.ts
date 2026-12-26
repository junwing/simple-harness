import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import type { ResolvedConfig } from 'learn-agent';
import { hashPassword } from '../src/auth/password.ts';
import { UserStore } from '../src/auth/users.ts';
import { createApp } from '../src/app.ts';
import type { AppEnv, AppLifecycle } from '../src/app.ts';
import { loadBaseConfig } from '../src/config.ts';
import type { RuntimeFactory } from '../src/config.ts';
import { parseEnv } from '../src/env.ts';
import type { WebEnv } from '../src/env.ts';
import { Logger } from '../src/ops/logger.ts';
import { Metrics } from '../src/ops/metrics.ts';
import { SessionManager } from '../src/session/manager.ts';

export const TEST_PASSWORD = 'S3cret-Password';

export interface TestUserSpec {
  id: string;
  username: string;
  displayName?: string;
  role?: string;
  password?: string;
}

export interface CreateTestServerOptions {
  env?: Record<string, string>;
  users?: TestUserSpec[];
  configYaml?: string;
  createRuntime?: RuntimeFactory;
  evictionIntervalMs?: number;
  baseConfigOverride?: (config: ResolvedConfig) => ResolvedConfig;
  loggerSink?: (line: string) => void;
  existingRoot?: string;
  staticFiles?: Record<string, string>;
  remoteAddress?: string;
}

export interface ParsedSseEvent {
  event: string;
  data: Record<string, unknown>;
  raw: string;
  comment: boolean;
}

export interface TestServer {
  root: string;
  workspaceRoot: string;
  sessionRoot: string;
  configPath: string;
  usersPath: string;
  env: WebEnv;
  baseConfig: ResolvedConfig;
  app: Hono<AppEnv>;
  manager: SessionManager;
  metrics: Metrics;
  lifecycle: AppLifecycle;
  logLines: string[];
  logs: Array<Record<string, unknown>>;
  clock: { now: number; advance(ms: number): void };
  request(input: string, init?: RequestInit): Promise<Response>;
  login(username?: string, password?: string): Promise<{ cookie: string; csrf: string }>;
  cleanup(): Promise<void>;
}

const DEFAULT_CONFIG = `version: 1
defaultProfile: web
profiles:
  web:
    model: main
    agent:
      maxSteps: 4
models:
  main:
    type: openai-compatible
    baseUrl: https://api.example.com/v1
    model: gpt-4o-mini
    apiKeyEnv: HARNESS_API_KEY
agent:
  system: test
  maxSteps: 4
session:
  storage: file
  dir: /tmp/unused
tools:
  builtin:
    enabled: true
    workspaceRoot: /tmp/unused
    shell:
      enabled: false
`;

function buildUsersJson(users: TestUserSpec[]): string {
  return JSON.stringify({
    users: users.map((user) => ({
      id: user.id,
      username: user.username,
      displayName: user.displayName ?? user.id,
      role: user.role ?? 'member',
      passwordHash: hashPassword(user.password ?? TEST_PASSWORD),
    })),
  });
}

export function parseSseText(text: string): ParsedSseEvent[] {
  const events: ParsedSseEvent[] = [];
  const blocks = text.replace(/\r\n/g, '\n').split('\n\n');
  for (const block of blocks) {
    if (block.trim() === '') {
      continue;
    }
    if (block.startsWith(':')) {
      events.push({ event: '', data: {}, raw: block, comment: true });
      continue;
    }
    let eventName = '';
    const dataLines: string[] = [];
    for (const line of block.split('\n')) {
      if (line.startsWith(':')) {
        continue;
      }
      if (line.startsWith('event:')) {
        eventName = line.slice('event:'.length).trim();
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice('data:'.length).replace(/^ /, ''));
      }
    }
    if (dataLines.length > 0) {
      events.push({
        event: eventName,
        data: JSON.parse(dataLines.join('\n')) as Record<string, unknown>,
        raw: block,
        comment: false,
      });
    }
  }
  return events;
}

export async function readAllSse(response: Response): Promise<ParsedSseEvent[]> {
  const text = await response.text();
  return parseSseText(text);
}

export async function createTestServer(options: CreateTestServerOptions = {}): Promise<TestServer> {
  const root = options.existingRoot ?? mkdtempSync(path.join(os.tmpdir(), 'harness-web-test-'));
  const workspaceRoot = path.join(root, 'workspaces');
  const sessionRoot = path.join(root, 'sessions');
  mkdirSync(workspaceRoot, { recursive: true });
  mkdirSync(sessionRoot, { recursive: true });
  const configPath = path.join(root, 'harness.yaml');
  writeFileSync(configPath, options.configYaml ?? DEFAULT_CONFIG, 'utf8');
  const usersPath = path.join(root, 'users.json');
  const users = options.users ?? [{ id: 'alice', username: 'alice', displayName: 'Alice' }];
  writeFileSync(usersPath, buildUsersJson(users), 'utf8');
  let staticDir: string | undefined;
  if (options.staticFiles !== undefined) {
    staticDir = path.join(root, 'static');
    for (const [relative, content] of Object.entries(options.staticFiles)) {
      const target = path.join(staticDir, relative);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, content, 'utf8');
    }
  }

  const env = parseEnv({
    NODE_ENV: 'development',
    WEB_HARNESS_CONFIG: configPath,
    WEB_WORKSPACE_ROOT: workspaceRoot,
    WEB_SESSION_ROOT: sessionRoot,
    WEB_AUTH_FILE: usersPath,
    WEB_AUTH_SECRET: 'test-only-secret-at-least-32-bytes-long-0000',
    WEB_COOKIE_SECURE: 'false',
    WEB_DEV_FAKE_PROVIDER: '1',
    ...(staticDir !== undefined ? { WEB_STATIC_DIR: staticDir } : {}),
    ...options.env,
  });
  const baseConfig = options.baseConfigOverride
    ? options.baseConfigOverride(loadBaseConfig(env, { HARNESS_API_KEY: 'dev-placeholder' }))
    : loadBaseConfig(env, { HARNESS_API_KEY: 'dev-placeholder' });

  const logLines: string[] = [];
  const logs: Array<Record<string, unknown>> = [];
  const sink = (line: string) => {
    logLines.push(line);
    logs.push(JSON.parse(line) as Record<string, unknown>);
    options.loggerSink?.(line);
  };
  const logger = new Logger({ level: 'debug', sink });
  const metrics = new Metrics();
  const lifecycle: AppLifecycle = { shuttingDown: false };
  const clock = {
    now: Date.now(),
    advance(ms: number) {
      clock.now += ms;
    },
  };
  const manager = new SessionManager({
    env,
    baseConfig,
    logger,
    metrics,
    now: () => clock.now,
    evictionIntervalMs: options.evictionIntervalMs ?? 0,
    ...(options.createRuntime !== undefined ? { createRuntime: options.createRuntime } : {}),
  });
  const userStore = UserStore.load(usersPath);
  const app = createApp({
    env,
    baseConfig,
    users: userStore,
    logger,
    metrics,
    manager,
    lifecycle,
    now: () => clock.now,
    getRemoteAddress: () => options.remoteAddress ?? '127.0.0.1',
  });

  const request = async (input: string, init: RequestInit = {}): Promise<Response> =>
    await app.request(input, init);

  const login = async (
    username = 'alice',
    password = users[0]?.password ?? TEST_PASSWORD,
  ): Promise<{ cookie: string; csrf: string }> => {
    const response = await request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    if (response.status !== 200) {
      throw new Error(`测试登录失败：${response.status} ${await response.text()}`);
    }
    const setCookies = response.headers.getSetCookie();
    const pairs = setCookies.map((value) => value.split(';')[0] ?? '');
    const cookie = pairs.join('; ');
    const csrfPair = pairs.find((pair) => pair.startsWith('harness_csrf='));
    const csrf = csrfPair !== undefined ? csrfPair.slice('harness_csrf='.length) : '';
    return { cookie, csrf };
  };

  return {
    root,
    workspaceRoot,
    sessionRoot,
    configPath,
    usersPath,
    env,
    baseConfig,
    app,
    manager,
    metrics,
    lifecycle,
    logLines,
    logs,
    clock,
    request,
    login,
    async cleanup() {
      await manager.shutdown(100);
      rmSync(root, { recursive: true, force: true });
    },
  };
}

export async function jsonBody(response: Response): Promise<Record<string, unknown>> {
  return (await response.json()) as Record<string, unknown>;
}

export function authHeaders(auth: { cookie: string; csrf: string }): Record<string, string> {
  return {
    Cookie: auth.cookie,
    'X-CSRF-Token': auth.csrf,
    'Content-Type': 'application/json',
  };
}
