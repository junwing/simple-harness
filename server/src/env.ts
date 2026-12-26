import { accessSync, constants, mkdirSync, statSync } from 'node:fs';
import path from 'node:path';
import type { LogLevel } from './ops/logger.ts';

export type AuthMode = 'local' | 'proxy';

export interface WebEnv {
  nodeEnv: string;
  isProduction: boolean;
  host: string;
  port: number;
  harnessConfig: string;
  harnessProfile?: string;
  workspaceRoot: string;
  sessionRoot: string;
  staticDir?: string;
  authMode: AuthMode;
  authFile: string;
  authSecret: string;
  sessionTtlS: number;
  cookieSecure: boolean;
  trustProxy: boolean;
  trustedProxyIps: string[];
  proxyUserHeader: string;
  maxActiveSessions: number;
  sessionIdleTtlMs: number;
  heartbeatMs: number;
  maxInputChars: number;
  jsonBodyLimitBytes: number;
  historyMaxMessages: number;
  sessionListMax: number;
  rateLimitApiPerMin: number;
  rateLimitRunsPerMin: number;
  loginMaxAttempts: number;
  loginWindowMs: number;
  shutdownDrainMs: number;
  metricsToken?: string;
  logLevel: LogLevel;
  devFakeProvider: boolean;
}

function readString(raw: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = raw[name];
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

function parseBool(raw: NodeJS.ProcessEnv, name: string, defaultValue: boolean): boolean {
  const value = readString(raw, name);
  if (value === undefined) {
    return defaultValue;
  }
  const normalized = value.toLowerCase();
  if (normalized === 'true' || normalized === '1') {
    return true;
  }
  if (normalized === 'false' || normalized === '0') {
    return false;
  }
  throw new Error(`${name} 必须为 true / false / 1 / 0`);
}

function parseIntValue(
  raw: NodeJS.ProcessEnv,
  name: string,
  defaultValue: number,
  min: number,
  max: number,
): number {
  const value = readString(raw, name);
  if (value === undefined) {
    return defaultValue;
  }
  if (!/^-?\d+$/.test(value)) {
    throw new Error(`${name} 必须为整数`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${name} 必须在 ${min}–${max} 之间`);
  }
  return parsed;
}

const LOG_LEVELS: readonly LogLevel[] = ['debug', 'info', 'warn', 'error'];

/**
 * 解析并校验 Web 层环境变量；缺失必填或取值非法时抛出明确错误，避免半启动状态。
 */
export function parseEnv(raw: NodeJS.ProcessEnv = process.env): WebEnv {
  if (raw.HARNESS_CONFIG !== undefined || raw.HARNESS_TRUST_PROJECT !== undefined) {
    throw new Error('禁止设置 HARNESS_CONFIG / HARNESS_TRUST_PROJECT');
  }
  const nodeEnv = readString(raw, 'NODE_ENV') ?? 'development';
  const isProduction = nodeEnv === 'production';
  const harnessConfig = readString(raw, 'WEB_HARNESS_CONFIG');
  if (harnessConfig === undefined) {
    throw new Error('必须设置 WEB_HARNESS_CONFIG');
  }
  const harnessProfile = readString(raw, 'WEB_HARNESS_PROFILE');
  const workspaceRoot = path.resolve(
    readString(raw, 'WEB_WORKSPACE_ROOT') ?? '/var/lib/harness/workspaces',
  );
  const sessionRoot = path.resolve(
    readString(raw, 'WEB_SESSION_ROOT') ?? '/var/lib/harness/sessions',
  );
  const staticDirRaw = readString(raw, 'WEB_STATIC_DIR');
  if (isProduction && staticDirRaw === undefined) {
    throw new Error('生产环境必须设置 WEB_STATIC_DIR');
  }
  const staticDir = staticDirRaw !== undefined ? path.resolve(staticDirRaw) : undefined;

  const authModeRaw = readString(raw, 'WEB_AUTH_MODE') ?? 'local';
  if (authModeRaw !== 'local' && authModeRaw !== 'proxy') {
    throw new Error('WEB_AUTH_MODE 必须为 local 或 proxy');
  }
  const authMode: AuthMode = authModeRaw;
  const authFile = path.resolve(readString(raw, 'WEB_AUTH_FILE') ?? '/etc/harness/users.json');

  const authSecret = raw.WEB_AUTH_SECRET?.trim() ?? '';
  if (Buffer.byteLength(authSecret, 'utf8') < 32) {
    throw new Error('WEB_AUTH_SECRET 缺失或不足 32 字节');
  }

  const cookieSecure = parseBool(raw, 'WEB_COOKIE_SECURE', isProduction);
  if (isProduction && !cookieSecure) {
    throw new Error('生产环境 WEB_COOKIE_SECURE 必须为 true');
  }

  const devFakeProvider = parseBool(raw, 'WEB_DEV_FAKE_PROVIDER', false);
  if (isProduction && devFakeProvider) {
    throw new Error('生产环境禁止启用 WEB_DEV_FAKE_PROVIDER');
  }

  const trustedProxyRaw = readString(raw, 'WEB_TRUSTED_PROXY_IPS');
  const trustedProxyIps =
    trustedProxyRaw === undefined
      ? ['127.0.0.1', '::1']
      : trustedProxyRaw
          .split(',')
          .map((item) => item.trim())
          .filter((item) => item !== '');

  const logLevelRaw = readString(raw, 'WEB_LOG_LEVEL') ?? 'info';
  if (!(LOG_LEVELS as readonly string[]).includes(logLevelRaw)) {
    throw new Error('WEB_LOG_LEVEL 必须为 debug / info / warn / error');
  }
  const logLevel = logLevelRaw as LogLevel;

  const metricsToken = readString(raw, 'WEB_METRICS_TOKEN');

  return {
    nodeEnv,
    isProduction,
    host: readString(raw, 'WEB_HOST') ?? '127.0.0.1',
    port: parseIntValue(raw, 'WEB_PORT', 8787, 1, 65535),
    harnessConfig: path.resolve(harnessConfig),
    ...(harnessProfile !== undefined ? { harnessProfile } : {}),
    workspaceRoot,
    sessionRoot,
    ...(staticDir !== undefined ? { staticDir } : {}),
    authMode,
    authFile,
    authSecret,
    sessionTtlS: parseIntValue(raw, 'WEB_SESSION_TTL_S', 28800, 300, 86400),
    cookieSecure,
    trustProxy: parseBool(raw, 'WEB_TRUST_PROXY', false),
    trustedProxyIps,
    proxyUserHeader: readString(raw, 'WEB_PROXY_USER_HEADER') ?? 'X-Forwarded-User',
    maxActiveSessions: parseIntValue(raw, 'WEB_MAX_ACTIVE_SESSIONS', 50, 1, 10_000),
    sessionIdleTtlMs: parseIntValue(raw, 'WEB_SESSION_IDLE_TTL_MS', 1_800_000, 0, 86_400_000),
    heartbeatMs: parseIntValue(raw, 'WEB_HEARTBEAT_MS', 10_000, 1, 3_600_000),
    maxInputChars: parseIntValue(raw, 'WEB_MAX_INPUT_CHARS', 32_768, 1, 10_000_000),
    jsonBodyLimitBytes: parseIntValue(raw, 'WEB_JSON_BODY_LIMIT_BYTES', 65_536, 1, 100_000_000),
    historyMaxMessages: parseIntValue(raw, 'WEB_HISTORY_MAX_MESSAGES', 200, 1, 100_000),
    sessionListMax: parseIntValue(raw, 'WEB_SESSION_LIST_MAX', 200, 1, 500),
    rateLimitApiPerMin: parseIntValue(raw, 'WEB_RATE_LIMIT_API_PER_MIN', 300, 1, 10_000_000),
    rateLimitRunsPerMin: parseIntValue(raw, 'WEB_RATE_LIMIT_RUNS_PER_MIN', 10, 1, 10_000_000),
    loginMaxAttempts: parseIntValue(raw, 'WEB_LOGIN_MAX_ATTEMPTS', 5, 1, 10_000),
    loginWindowMs: parseIntValue(raw, 'WEB_LOGIN_WINDOW_MS', 900_000, 1, 86_400_000),
    shutdownDrainMs: parseIntValue(raw, 'WEB_SHUTDOWN_DRAIN_MS', 8000, 0, 600_000),
    ...(metricsToken !== undefined ? { metricsToken } : {}),
    logLevel,
    devFakeProvider,
  };
}

/** 启动期文件系统前置校验：配置可读、目录可写、生产静态资源与用户文件权限符合要求。 */
export function validateStartupEnvironment(env: WebEnv): void {
  let configStat;
  try {
    configStat = statSync(env.harnessConfig);
  } catch (cause) {
    throw new Error(`WEB_HARNESS_CONFIG 不可读：${env.harnessConfig}`, { cause });
  }
  if (!configStat.isFile()) {
    throw new Error(`WEB_HARNESS_CONFIG 不是文件：${env.harnessConfig}`);
  }
  try {
    accessSync(env.harnessConfig, constants.R_OK);
  } catch (cause) {
    throw new Error(`WEB_HARNESS_CONFIG 不可读：${env.harnessConfig}`, { cause });
  }

  for (const root of [env.workspaceRoot, env.sessionRoot]) {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    try {
      accessSync(root, constants.W_OK);
    } catch (cause) {
      throw new Error(`数据目录不可写：${root}`, { cause });
    }
  }

  try {
    accessSync(env.authFile, constants.R_OK);
  } catch (cause) {
    throw new Error(`WEB_AUTH_FILE 不可读：${env.authFile}`, { cause });
  }

  if (env.isProduction) {
    const authStat = statSync(env.authFile);
    if ((authStat.mode & 0o777) !== 0o600) {
      throw new Error('生产环境 WEB_AUTH_FILE 权限必须为 600');
    }
    if (env.staticDir === undefined) {
      throw new Error('生产环境必须设置 WEB_STATIC_DIR');
    }
    try {
      const indexStat = statSync(path.join(env.staticDir, 'index.html'));
      if (!indexStat.isFile()) {
        throw new Error('not a file');
      }
    } catch (cause) {
      throw new Error(`WEB_STATIC_DIR 缺少 index.html：${env.staticDir}`, { cause });
    }
  }
}
