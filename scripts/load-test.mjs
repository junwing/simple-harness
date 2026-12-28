import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';


const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = new Map();
for (let index = 2; index < process.argv.length; index += 2) {
  args.set(process.argv[index], process.argv[index + 1]);
}
const sessionCount = Number(args.get('--sessions') ?? '100');
const maxSessions = Number(args.get('--max-sessions') ?? '120');
const port = Number(args.get('--port') ?? '8830');
const baseUrl = `http://127.0.0.1:${port}`;
const password = 'S3cret-Password';

const dataDir = path.join(os.tmpdir(), `harness-load-${process.pid}`);
rmSync(dataDir, { recursive: true, force: true });
const workspaceRoot = path.join(dataDir, 'workspaces');
const sessionRoot = path.join(dataDir, 'sessions');
mkdirSync(workspaceRoot, { recursive: true });
mkdirSync(sessionRoot, { recursive: true });
const configPath = path.join(dataDir, 'harness.yaml');
const usersPath = path.join(dataDir, 'users.json');
const pidFile = path.join(dataDir, 'server.pid');

writeFileSync(
  configPath,
  `version: 1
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
  system: load
  maxSteps: 4
session:
  storage: file
  dir: ${sessionRoot}
tools:
  builtin:
    enabled: true
    workspaceRoot: ${workspaceRoot}
    shell:
      enabled: false
`,
);
const hashResult = spawnSync(
  process.execPath,
  [path.join(rootDir, 'server/src/scripts/hash-password.ts')],
  { input: `${password}\n`, encoding: 'utf8' },
);
if (hashResult.status !== 0) {
  process.stderr.write(hashResult.stderr);
  process.exit(1);
}
writeFileSync(
  usersPath,
  JSON.stringify({
    users: [
      {
        id: 'alice',
        username: 'alice',
        displayName: 'Alice',
        role: 'member',
        passwordHash: hashResult.stdout.trim(),
      },
    ],
  }),
);

const serverEnv = {
  ...process.env,
  NODE_ENV: 'development',
  WEB_HOST: '127.0.0.1',
  WEB_PORT: String(port),
  WEB_HARNESS_CONFIG: configPath,
  WEB_WORKSPACE_ROOT: workspaceRoot,
  WEB_SESSION_ROOT: sessionRoot,
  WEB_AUTH_MODE: 'local',
  WEB_AUTH_FILE: usersPath,
  WEB_AUTH_SECRET: 'load-only-secret-at-least-32-bytes-long-0000',
  WEB_COOKIE_SECURE: 'false',
  WEB_DEV_FAKE_PROVIDER: '1',
  WEB_MAX_ACTIVE_SESSIONS: String(maxSessions),
  WEB_RATE_LIMIT_API_PER_MIN: '100000',
  WEB_RATE_LIMIT_RUNS_PER_MIN: '100000',
  WEB_SHUTDOWN_DRAIN_MS: '2000',
  WEB_LOG_LEVEL: 'error',
  HARNESS_API_KEY: 'dev-placeholder',
};
delete serverEnv.HARNESS_CONFIG;
delete serverEnv.HARNESS_TRUST_PROJECT;

let stderr = '';
const child = spawn(process.execPath, [path.join(rootDir, 'server/dist/server.js')], {
  cwd: rootDir,
  env: serverEnv,
  stdio: ['ignore', 'ignore', 'pipe'],
});
child.stderr.on('data', (chunk) => {
  stderr = `${stderr}${chunk.toString()}`.slice(-4000);
});
writeFileSync(pidFile, String(child.pid));

function p95(values) {
  if (values.length === 0) {
    return 0;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1);
  return Math.round((sorted[index] ?? 0) * 100) / 100;
}

async function readMetrics() {
  const response = await fetch(`${baseUrl}/api/metrics`);
  const text = await response.text();
  const activeSessions = Number(text.match(/^active_sessions (\d+)$/m)?.[1] ?? 'NaN');
  const rssBytes = Number(
    text.match(/^process_resident_memory_bytes (\d+)$/m)?.[1] ?? '0',
  );
  return { text, activeSessions, rssKb: Math.round(rssBytes / 1024) };
}

async function waitForReady(timeoutMs = 15000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const response = await fetch(`${baseUrl}/api/ready`);
      if (response.status === 200) {
        return;
      }
    } catch {
      // 尚未监听
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('服务启动超时');
}

async function timedFetch(url, init) {
  const started = performance.now();
  const response = await fetch(url, init);
  const latency = performance.now() - started;
  return { response, latency };
}

let cookie = '';
let csrf = '';

async function apiFetch(url, init = {}, jsonMethod = false) {
  const headers = { ...(init.headers ?? {}) };
  if (cookie !== '') {
    headers.Cookie = cookie;
  }
  if (jsonMethod) {
    headers['X-CSRF-Token'] = csrf;
  }
  return timedFetch(baseUrl + url, { ...init, headers });
}

async function login() {
  const { response } = await apiFetch('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'alice', password }),
  });
  if (response.status !== 200) {
    throw new Error(`登录失败：${response.status}`);
  }
  const setCookies = response.headers.getSetCookie();
  cookie = setCookies.map((item) => item.split(';')[0]).join('; ');
  const csrfPair = setCookies.map((item) => item.split(';')[0]).find((item) => item.startsWith('harness_csrf='));
  csrf = csrfPair ? csrfPair.slice('harness_csrf='.length) : '';
}

async function main() {
  await waitForReady();
  await login();
  const baselineMetrics = await readMetrics();
  const rssBaselineKb = baselineMetrics.rssKb;

  // JSON 接口开销采样（不含模型耗时）
  const jsonLatencies = [];
  for (let index = 0; index < 20; index += 1) {
    const meta = await apiFetch('/api/meta');
    await meta.response.text();
    jsonLatencies.push(meta.latency);
    const list = await apiFetch('/api/sessions');
    await list.response.text();
    jsonLatencies.push(list.latency);
  }

  // 顺序创建会话，记录创建耗时
  const sessionIds = [];
  const createLatencies = [];
  for (let index = 0; index < sessionCount; index += 1) {
    const created = await apiFetch(
      '/api/sessions',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      },
      true,
    );
    const body = await created.response.json();
    if (created.response.status !== 201) {
      throw new Error(`创建会话失败：${created.response.status} ${JSON.stringify(body)}`);
    }
    sessionIds.push(body.session.id);
    createLatencies.push(created.latency);
  }

  // 并发发起 N 路 SSE 运行
  const runErrors = [];
  const eventLags = [];
  const runLatencies = [];
  const startedAt = performance.now();
  await Promise.all(
    sessionIds.map(async (sessionId) => {
      const begin = performance.now();
      try {
        const response = await fetch(`${baseUrl}/api/sessions/${sessionId}/runs`, {
          method: 'POST',
          headers: {
            Cookie: cookie,
            'X-CSRF-Token': csrf,
            'Content-Type': 'application/json',
            Accept: 'text/event-stream',
          },
          body: JSON.stringify({ input: 'load test' }),
        });
        if (response.status !== 200) {
          runErrors.push(`status=${response.status}`);
          await response.text().catch(() => undefined);
          return;
        }
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let text = '';
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            break;
          }
          const receivedAt = Date.now();
          const chunk = decoder.decode(value, { stream: true });
          text += chunk;
          for (const match of chunk.matchAll(/data: (\{.*\})/g)) {
            try {
              const event = JSON.parse(match[1]);
              if (typeof event.ts === 'string') {
                eventLags.push(Math.max(0, receivedAt - Date.parse(event.ts)));
              }
            } catch {
              // 忽略跨分片数据
            }
          }
        }
        runLatencies.push(performance.now() - begin);
        if (!text.includes('event: run_end')) {
          runErrors.push('missing run_end');
        }
      } catch (error) {
        runErrors.push(error instanceof Error ? error.message : String(error));
      }
    }),
  );
  const concurrencyWallMs = Math.round(performance.now() - startedAt);

  await new Promise((resolve) => setTimeout(resolve, 300));
  const afterRunsMetrics = await readMetrics();
  const activeSessions = afterRunsMetrics.activeSessions;
  const rssAfterRunsKb = afterRunsMetrics.rssKb;

  // 触发一次在途慢运行后立即优雅关闭，测量退出耗时
  const slowSession = sessionIds[0];
  const slowPromise = fetch(`${baseUrl}/api/sessions/${slowSession}/runs`, {
    method: 'POST',
    headers: {
      Cookie: cookie,
      'X-CSRF-Token': csrf,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ input: '[slow]' }),
  }).then((response) => response.text());
  await new Promise((resolve) => setTimeout(resolve, 150));
  const shutdownStarted = Date.now();
  const exitPromise = new Promise((resolve) => child.once('exit', resolve));
  child.kill('SIGTERM');
  const exitCode = await Promise.race([
    exitPromise,
    new Promise((resolve) => setTimeout(() => resolve('timeout'), 15000)),
  ]);
  const shutdownMs = Date.now() - shutdownStarted;
  await slowPromise.catch(() => undefined);

  const result = {
    sessions: sessionCount,
    maxActiveSessions: maxSessions,
    runErrors: runErrors.slice(0, 5),
    runErrorCount: runErrors.length,
    jsonP95Ms: p95(jsonLatencies),
    createP95Ms: p95(createLatencies),
    sseEventLagP95Ms: p95(eventLags),
    runnerWallMs: concurrencyWallMs,
    activeSessionsAfterRuns: activeSessions,
    rssBaselineKb,
    rssAfterRunsKb,
    rssDeltaKb: rssAfterRunsKb - rssBaselineKb,
    gracefulShutdownMs: shutdownMs,
    gracefulShutdownExitCode: exitCode,
    checks: {
      runErrorFree: runErrors.length === 0,
      jsonP95Within200ms: p95(jsonLatencies) <= 200,
      createP95Within200ms: p95(createLatencies) <= 200,
      sseLagP95Within200ms: p95(eventLags) <= 200,
      activeSessionsMatch: activeSessions === sessionCount,
      shutdownWithinDrainPlus2s: exitCode === 0 && shutdownMs <= 4000,
    },
  };
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  const failed = Object.entries(result.checks).filter(([, ok]) => !ok);
  if (failed.length > 0) {
    if (stderr !== '') {
      process.stderr.write(`server stderr tail:\n${stderr}\n`);
    }
    process.exitCode = 1;
  }
}

main()
  .catch(async (error) => {
    process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
    if (stderr !== '') {
      process.stderr.write(`server stderr tail:\n${stderr}\n`);
    }
    if (child.exitCode === null) {
      child.kill('SIGKILL');
    }
    process.exitCode = 1;
  })
  .finally(() => {
    if (child.exitCode === null) {
      child.kill('SIGKILL');
    }
    rmSync(dataDir, { recursive: true, force: true });
  });
