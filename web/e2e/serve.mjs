import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const webDir = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(webDir, '../..');
const port = process.env.WEB_E2E_PORT ?? '8792';
const dataDir = path.join(os.tmpdir(), `harness-web-e2e-${port}`);

rmSync(dataDir, { recursive: true, force: true });
const workspaceRoot = path.join(dataDir, 'workspaces');
const sessionRoot = path.join(dataDir, 'sessions');
mkdirSync(workspaceRoot, { recursive: true });
mkdirSync(sessionRoot, { recursive: true });
mkdirSync(path.join(workspaceRoot, 'alice'), { recursive: true });
writeFileSync(path.join(workspaceRoot, 'alice', 'hello.txt'), 'hello e2e', 'utf8');

writeFileSync(
  path.join(dataDir, 'harness.yaml'),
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
  system: e2e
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
  { input: 'S3cret-Password\n', encoding: 'utf8' },
);
if (hashResult.status !== 0) {
  process.stderr.write(hashResult.stderr);
  process.exit(1);
}
const passwordHash = hashResult.stdout.trim();
const usersPath = path.join(dataDir, 'users.json');
writeFileSync(
  usersPath,
  JSON.stringify({
    users: [
      {
        id: 'alice',
        username: 'alice',
        displayName: 'Alice',
        role: 'member',
        passwordHash,
      },
    ],
  }),
);

const env = {
  ...process.env,
  NODE_ENV: 'development',
  WEB_HOST: '127.0.0.1',
  WEB_PORT: port,
  WEB_HARNESS_CONFIG: path.join(dataDir, 'harness.yaml'),
  WEB_WORKSPACE_ROOT: workspaceRoot,
  WEB_SESSION_ROOT: sessionRoot,
  WEB_STATIC_DIR: path.join(rootDir, 'web/dist'),
  WEB_AUTH_MODE: 'local',
  WEB_AUTH_FILE: usersPath,
  WEB_AUTH_SECRET: 'e2e-only-secret-at-least-32-bytes-long-0000',
  WEB_COOKIE_SECURE: 'false',
  WEB_DEV_FAKE_PROVIDER: '1',
  HARNESS_API_KEY: 'dev-placeholder',
  WEB_LOG_LEVEL: 'warn',
};
delete env.HARNESS_CONFIG;
delete env.HARNESS_TRUST_PROJECT;

const child = spawn(process.execPath, [path.join(rootDir, 'server/dist/server.js')], {
  cwd: rootDir,
  env,
  stdio: 'inherit',
});

const shutdown = (signal) => {
  if (!child.killed) {
    child.kill(signal);
  }
};
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
child.on('exit', (code) => {
  rmSync(dataDir, { recursive: true, force: true });
  process.exit(code ?? 0);
});
