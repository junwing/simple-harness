import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const port = Number(process.env.DRILL_PORT ?? '8833');
const baseUrl = `http://127.0.0.1:${port}`;
const password = 'S3cret-Password';
const dataDir = path.join(os.tmpdir(), `harness-drill-${process.pid}`);
rmSync(dataDir, { recursive: true, force: true });
const workspaceRoot = path.join(dataDir, 'workspaces');
const sessionRoot = path.join(dataDir, 'sessions');
const backupFile = path.join(dataDir, 'backup.tgz');
mkdirSync(workspaceRoot, { recursive: true });
mkdirSync(sessionRoot, { recursive: true });
mkdirSync(path.join(workspaceRoot, 'alice'), { recursive: true });
writeFileSync(path.join(workspaceRoot, 'alice', 'note.txt'), 'backup drill', 'utf8');

const configPath = path.join(dataDir, 'harness.yaml');
const usersPath = path.join(dataDir, 'users.json');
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
  system: drill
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
  WEB_AUTH_SECRET: 'drill-only-secret-at-least-32-bytes-long-0000',
  WEB_COOKIE_SECURE: 'false',
  WEB_DEV_FAKE_PROVIDER: '1',
  WEB_SHUTDOWN_DRAIN_MS: '2000',
  WEB_LOG_LEVEL: 'error',
  HARNESS_API_KEY: 'dev-placeholder',
};
delete serverEnv.HARNESS_CONFIG;
delete serverEnv.HARNESS_TRUST_PROJECT;

let currentChild;
let stderr = '';

async function startServer() {
  currentChild = spawn(process.execPath, [path.join(rootDir, 'server/dist/server.js')], {
    cwd: rootDir,
    env: serverEnv,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  currentChild.stderr.on('data', (chunk) => {
    stderr = `${stderr}${chunk.toString()}`.slice(-4000);
  });
  const started = Date.now();
  while (Date.now() - started < 15000) {
    try {
      const response = await fetch(`${baseUrl}/api/ready`);
      if (response.status === 200) {
        return;
      }
    } catch {
      // 等待监听
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`服务启动超时：${stderr}`);
}

async function stopServer() {
  if (currentChild === undefined || currentChild.exitCode !== null) {
    return;
  }
  const exitPromise = new Promise((resolve) => currentChild.once('exit', resolve));
  currentChild.kill('SIGTERM');
  const code = await Promise.race([
    exitPromise,
    new Promise((resolve) => setTimeout(() => resolve('timeout'), 10000)),
  ]);
  if (code === 'timeout') {
    currentChild.kill('SIGKILL');
    throw new Error('服务优雅关闭超时');
  }
}

async function login() {
  const response = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'alice', password }),
  });
  if (response.status !== 200) {
    throw new Error(`登录失败：${response.status}`);
  }
  const setCookies = response.headers.getSetCookie();
  const cookie = setCookies.map((item) => item.split(';')[0]).join('; ');
  const csrfPair = setCookies
    .map((item) => item.split(';')[0])
    .find((item) => item.startsWith('harness_csrf='));
  return { cookie, csrf: csrfPair ? csrfPair.slice('harness_csrf='.length) : '' };
}

async function main() {
  await startServer();
  const auth = await login();
  const createResponse = await fetch(`${baseUrl}/api/sessions`, {
    method: 'POST',
    headers: {
      Cookie: auth.cookie,
      'X-CSRF-Token': auth.csrf,
      'Content-Type': 'application/json',
    },
    body: '{}',
  });
  const created = await createResponse.json();
  const sessionId = created.session.id;
  const runResponse = await fetch(`${baseUrl}/api/sessions/${sessionId}/runs`, {
    method: 'POST',
    headers: {
      Cookie: auth.cookie,
      'X-CSRF-Token': auth.csrf,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ input: '备份前消息' }),
  });
  await runResponse.text();
  const messagesBefore = await (
    await fetch(`${baseUrl}/api/sessions/${sessionId}/messages`, {
      headers: { Cookie: auth.cookie },
    })
  ).json();
  const sessionsBefore = await (
    await fetch(`${baseUrl}/api/sessions`, { headers: { Cookie: auth.cookie } })
  ).json();
  await stopServer();

  // 备份会话目录与工作区
  const backup = spawnSync('tar', [
    '-C',
    dataDir,
    '-czf',
    backupFile,
    'sessions',
    'workspaces',
  ]);
  if (backup.status !== 0) {
    throw new Error(`备份失败：${backup.stderr?.toString() ?? ''}`);
  }
  const backupBytes = statSync(backupFile).size;

  // 模拟数据丢失后恢复
  rmSync(sessionRoot, { recursive: true, force: true });
  rmSync(workspaceRoot, { recursive: true, force: true });
  mkdirSync(sessionRoot, { recursive: true });
  mkdirSync(workspaceRoot, { recursive: true });
  const restore = spawnSync('tar', ['-C', dataDir, '-xzf', backupFile]);
  if (restore.status !== 0) {
    throw new Error(`恢复失败：${restore.stderr?.toString() ?? ''}`);
  }

  // 重启（等价于回滚到上一版本后使用同一份数据）
  await startServer();
  const authAfter = await login();
  const sessionsAfter = await (
    await fetch(`${baseUrl}/api/sessions`, { headers: { Cookie: authAfter.cookie } })
  ).json();
  const messagesAfter = await (
    await fetch(`${baseUrl}/api/sessions/${sessionId}/messages`, {
      headers: { Cookie: authAfter.cookie },
    })
  ).json();
  const restoredWorkspaceFile = existsSync(path.join(workspaceRoot, 'alice', 'note.txt'));
  await stopServer();

  const result = {
    backupBytes,
    sessionId,
    sessionsRestored: sessionsAfter.sessions.length,
    messagesRestored: messagesAfter.messages.length,
    sessionsEqual: JSON.stringify(sessionsBefore.sessions) === JSON.stringify(sessionsAfter.sessions),
    messagesEqual: JSON.stringify(messagesBefore.messages) === JSON.stringify(messagesAfter.messages),
    restoredWorkspaceFile,
    rollbackLoginOk: authAfter.cookie.startsWith('harness_session='),
    checks: {
      backupCreated: backupBytes > 0,
      sessionsRestored:
        sessionsAfter.sessions.some((item) => item.id === sessionId),
      messagesEqual:
        JSON.stringify(messagesBefore.messages) === JSON.stringify(messagesAfter.messages),
      workspaceRestored: restoredWorkspaceFile,
      rollbackHistoryReadable: messagesAfter.messages.length === 2,
    },
  };
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  if (Object.values(result.checks).some((value) => !value)) {
    process.exitCode = 1;
  }
}

main()
  .catch(async (error) => {
    process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
    if (stderr !== '') {
      process.stderr.write(`server stderr tail:\n${stderr}\n`);
    }
    process.exitCode = 1;
  })
  .finally(async () => {
    try {
      await stopServer();
    } catch {
      currentChild?.kill('SIGKILL');
    }
    rmSync(dataDir, { recursive: true, force: true });
  });
