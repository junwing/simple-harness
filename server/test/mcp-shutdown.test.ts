import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createTestServer } from './helpers.ts';

const fixturePath = fileURLToPath(new URL('./fixtures/fake-mcp-server.mjs', import.meta.url));

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test('T18 优雅关闭会结束运行中的流并关闭 MCP 子进程，无残留进程', async () => {
  const pidFile = path.join(
    process.env.TMPDIR ?? '/tmp',
    `harness-mcp-pid-${process.pid}-${Date.now()}.txt`,
  );
  const server = await createTestServer({
    configYaml: `version: 1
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
mcp:
  servers:
    fake:
      transport: stdio
      command: ${process.execPath}
      args: [${JSON.stringify(fixturePath)}, ${JSON.stringify(pidFile)}]
      enabled: true
      required: true
      timeoutMs: 5000
tools:
  builtin:
    enabled: true
    workspaceRoot: /tmp/unused
    shell:
      enabled: false
`,
    env: { WEB_SESSION_IDLE_TTL_MS: '600000' },
  });
  try {
    const auth = await server.login();
    const created = await server.request('/api/sessions', {
      method: 'POST',
      headers: {
        Cookie: auth.cookie,
        'X-CSRF-Token': auth.csrf,
        'Content-Type': 'application/json',
      },
      body: '{}',
    });
    assert.equal(created.status, 201);
    const createdBody = (await created.json()) as { session: { id: string } };
    const sessionId = createdBody.session.id;

    // 等待 MCP 子进程写出 PID
    for (let attempt = 0; attempt < 100 && !existsSync(pidFile); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(existsSync(pidFile), true, 'MCP 子进程应已启动');
    const pid = Number(readFileSync(pidFile, 'utf8').trim());
    assert.ok(Number.isInteger(pid) && pid > 0);
    assert.equal(isAlive(pid), true);

    const slow = await server.request(`/api/sessions/${sessionId}/runs`, {
      method: 'POST',
      headers: {
        Cookie: auth.cookie,
        'X-CSRF-Token': auth.csrf,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ input: '[slow]' }),
    });
    assert.equal(slow.status, 200);
    server.lifecycle.shuttingDown = true;
    const started = Date.now();
    const [shutdown, text] = await Promise.all([server.manager.shutdown(2000), slow.text()]);
    assert.equal(shutdown.timedOut, false);
    assert.ok(Date.now() - started < 2000 + 2000);
    assert.match(text, /SHUTTING_DOWN/);

    // 关闭是异步回收子进程的，轮询确认无残留
    let alive = true;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      alive = isAlive(pid);
      if (!alive) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(alive, false, 'MCP 子进程应在 runtime.close() 后退出');
  } finally {
    if (existsSync(pidFile)) {
      const pid = Number(readFileSync(pidFile, 'utf8').trim());
      if (Number.isInteger(pid) && pid > 0 && isAlive(pid)) {
        process.kill(pid, 'SIGKILL');
      }
    }
    await server.cleanup();
  }
});
