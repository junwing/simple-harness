import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  generateCsrfToken,
  parseCookies,
  serializeCookie,
  signSessionToken,
  timingSafeEqualString,
  verifySessionToken,
} from '../src/auth/cookies.ts';
import { hashPassword, parsePasswordHash, verifyPassword } from '../src/auth/password.ts';
import { UserStore } from '../src/auth/users.ts';
import { authHeaders, createTestServer, jsonBody } from './helpers.ts';

test('密码哈希格式、校验与错误密码', () => {
  const hash = hashPassword('P@ssw0rd!');
  assert.match(hash, /^scrypt\$16384\$8\$1\$[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+$/);
  assert.equal(verifyPassword('P@ssw0rd!', hash), true);
  assert.equal(verifyPassword('wrong', hash), false);
  assert.equal(verifyPassword('x', 'not-a-hash'), false);
  assert.equal(parsePasswordHash('scrypt$1$0$1$YQ==$YQ=='), undefined);
  // 每次生成随机盐
  assert.notEqual(hash, hashPassword('P@ssw0rd!'));
});

test('hash-password 脚本支持 stdin 生成哈希并拒绝命令行参数传入密码', () => {
  const scriptPath = fileURLToPath(new URL('../src/scripts/hash-password.ts', import.meta.url));
  const viaStdin = spawnSync(process.execPath, [scriptPath], {
    input: 'Cli-Secret-1\n',
    encoding: 'utf8',
  });
  assert.equal(viaStdin.status, 0);
  const hash = viaStdin.stdout.trim();
  assert.match(hash, /^scrypt\$16384\$8\$1\$/);
  assert.equal(verifyPassword('Cli-Secret-1', hash), true);
  assert.equal(verifyPassword('wrong', hash), false);

  const viaArgs = spawnSync(process.execPath, [scriptPath, 'Cli-Secret-1'], {
    encoding: 'utf8',
  });
  assert.notEqual(viaArgs.status, 0);
  assert.match(viaArgs.stderr, /禁止通过命令行参数/);
});

test('会话令牌签名、过期与篡改校验', () => {
  const secret = '0123456789abcdef0123456789abcdef';
  const now = 1_700_000_000;
  const token = signSessionToken({ uid: 'alice', iat: now, exp: now + 60 }, secret);
  assert.deepEqual(verifySessionToken(token, secret, now + 1), {
    uid: 'alice',
    iat: now,
    exp: now + 60,
  });
  assert.equal(verifySessionToken(token, secret, now + 60), undefined);
  assert.equal(verifySessionToken(`${token}x`, secret, now + 1), undefined);
  assert.equal(verifySessionToken(token, 'another-secret-0123456789abcdef', now + 1), undefined);
  assert.equal(verifySessionToken('bad-token', secret, now + 1), undefined);
  assert.equal(timingSafeEqualString('abc', 'abc'), true);
  assert.equal(timingSafeEqualString('abc', 'abd'), false);
  assert.equal(timingSafeEqualString('abc', 'abcd'), false);
  assert.equal(generateCsrfToken().length >= 40, true);
  const cookies = parseCookies('a=1; harness_csrf=xyz; malformed');
  assert.equal(cookies.get('a'), '1');
  assert.equal(cookies.get('harness_csrf'), 'xyz');
  const serialized = serializeCookie('x', 'y', {
    maxAgeSeconds: 10,
    httpOnly: true,
    secure: true,
  });
  assert.match(serialized, /HttpOnly/);
  assert.match(serialized, /Secure/);
  assert.match(serialized, /Max-Age=10/);
});

test('用户文件校验：id、用户名唯一与哈希格式', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'web-users-'));
  try {
    const file = path.join(root, 'users.json');
    writeFileSync(
      file,
      JSON.stringify({
        users: [
          {
            id: 'alice',
            username: 'alice',
            displayName: 'Alice',
            role: 'member',
            passwordHash: hashPassword('pw'),
          },
        ],
      }),
    );
    const store = UserStore.load(file);
    assert.equal(store.getById('alice')?.username, 'alice');
    assert.equal(store.getByUsername('alice')?.id, 'alice');
    assert.equal(store.list().length, 1);

    const duplicateId = path.join(root, 'dup.json');
    writeFileSync(
      duplicateId,
      JSON.stringify({
        users: [
          { id: 'alice', username: 'a1', displayName: 'A', role: 'member', passwordHash: hashPassword('pw') },
          { id: 'alice', username: 'a2', displayName: 'A', role: 'member', passwordHash: hashPassword('pw') },
        ],
      }),
    );
    assert.throws(() => UserStore.load(duplicateId), /id 重复/);

    const badId = path.join(root, 'bad-id.json');
    writeFileSync(
      badId,
      JSON.stringify({
        users: [
          { id: 'Alice!', username: 'a1', displayName: 'A', role: 'member', passwordHash: hashPassword('pw') },
        ],
      }),
    );
    assert.throws(() => UserStore.load(badId), /id 不合法/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('T01 登录成功设置 Cookie，错误密码 401，失败超限 429 且窗口后恢复', async () => {
  const server = await createTestServer({
    env: { WEB_LOGIN_MAX_ATTEMPTS: '3', WEB_LOGIN_WINDOW_MS: '60000' },
  });
  try {
    const ok = await server.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'alice', password: 'S3cret-Password' }),
    });
    assert.equal(ok.status, 200);
    assert.deepEqual(await jsonBody(ok), {
      user: { id: 'alice', username: 'alice', displayName: 'Alice', role: 'member' },
    });
    const setCookies = ok.headers.getSetCookie();
    assert.equal(setCookies.length, 2);
    assert.ok(setCookies.some((item) => item.startsWith('harness_session=') && item.includes('HttpOnly')));
    assert.ok(setCookies.some((item) => item.startsWith('harness_csrf=') && !item.includes('HttpOnly')));
    assert.ok(setCookies.every((item) => item.includes('SameSite=Lax')));
    assert.ok(setCookies.every((item) => !item.includes('Secure')));

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const failed = await server.request('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'alice', password: 'wrong' }),
      });
      assert.equal(failed.status, 401);
      const failedBody = (await jsonBody(failed)) as { error?: { code: string } };
      assert.equal(failedBody.error?.code, 'AUTH_INVALID');
    }
    const limited = await server.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'alice', password: 'wrong' }),
    });
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers.get('retry-after')) >= 1);
    const limitedBody = (await jsonBody(limited)) as { error: { code: string } };
    assert.equal(limitedBody.error.code, 'RATE_LIMITED');

    server.clock.advance(61_000);
    const recovered = await server.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'alice', password: 'S3cret-Password' }),
    });
    assert.equal(recovered.status, 200);

    // 不存在的用户与错误密码返回相同文案
    const unknown = await server.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'nobody', password: 'wrong' }),
    });
    assert.equal(unknown.status, 401);
    const unknownBody = (await jsonBody(unknown)) as { error: { code: string; message: string } };
    assert.equal(unknownBody.error.code, 'AUTH_INVALID');
    assert.equal(unknownBody.error.message, '用户名或密码错误');
  } finally {
    await server.cleanup();
  }
});

test('T02 未登录访问业务接口返回 401 统一错误结构', async () => {
  const server = await createTestServer();
  try {
    for (const [method, pathname] of [
      ['GET', '/api/sessions'],
      ['GET', '/api/meta'],
      ['GET', '/api/me'],
      ['POST', '/api/sessions'],
      ['POST', '/api/sessions/abc/runs'],
    ] as const) {
      const response = await server.request(pathname, {
        method,
        headers: { 'Content-Type': 'application/json' },
        ...(method === 'POST' ? { body: '{}' } : {}),
      });
      assert.equal(response.status, 401, `${method} ${pathname}`);
      const body = (await jsonBody(response)) as {
        error: { code: string; message: string; requestId: string };
      };
      assert.equal(body.error.code, 'AUTH_REQUIRED');
      assert.equal(body.error.requestId, response.headers.get('x-request-id'));
      assert.equal(JSON.stringify(body).includes('stack'), false);
    }
  } finally {
    await server.cleanup();
  }
});

test('T04 缺少或错误 CSRF 头与跨站 Origin 返回 403，同源写请求通过', async () => {
  const server = await createTestServer();
  try {
    const auth = await server.login();
    const noCsrf = await server.request('/api/sessions', {
      method: 'POST',
      headers: { Cookie: auth.cookie, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(noCsrf.status, 403);
    assert.equal(((await jsonBody(noCsrf)) as { error: { code: string } }).error.code, 'CSRF_INVALID');

    const wrongCsrf = await server.request('/api/sessions', {
      method: 'POST',
      headers: { ...authHeaders(auth), 'X-CSRF-Token': 'wrong' },
      body: '{}',
    });
    assert.equal(wrongCsrf.status, 403);

    const badOrigin = await server.request('/api/sessions', {
      method: 'POST',
      headers: { ...authHeaders(auth), Origin: 'https://evil.example' },
      body: '{}',
    });
    assert.equal(badOrigin.status, 403);
    assert.equal(((await jsonBody(badOrigin)) as { error: { code: string } }).error.code, 'ORIGIN_INVALID');

    const sameOrigin = await server.request('/api/sessions', {
      method: 'POST',
      headers: { ...authHeaders(auth), Origin: 'http://localhost' },
      body: '{}',
    });
    assert.equal(sameOrigin.status, 201);
  } finally {
    await server.cleanup();
  }
});

test('登出清理 Cookie，me/meta 返回当前用户与非敏感元信息', async () => {
  const server = await createTestServer();
  try {
    const auth = await server.login();
    const me = await server.request('/api/me', { headers: { Cookie: auth.cookie } });
    assert.equal(me.status, 200);
    assert.equal(((await jsonBody(me)) as { user: { username: string } }).user.username, 'alice');

    const meta = await server.request('/api/meta', { headers: { Cookie: auth.cookie } });
    const metaBody = (await jsonBody(meta)) as Record<string, unknown>;
    assert.equal(metaBody.model, 'gpt-4o-mini');
    assert.equal(metaBody.contractVersion, 1);
    assert.equal(JSON.stringify(metaBody).includes('apiKey'), false);
    assert.equal(JSON.stringify(metaBody).includes('api.example.com'), false);

    const logout = await server.request('/api/auth/logout', {
      method: 'POST',
      headers: authHeaders(auth),
    });
    assert.equal(logout.status, 204);
    const cookies = logout.headers.getSetCookie();
    assert.ok(cookies.some((item) => item.includes('Max-Age=0')));
  } finally {
    await server.cleanup();
  }
});

test('安全响应头覆盖 API 与错误响应', async () => {
  const server = await createTestServer();
  try {
    const response = await server.request('/api/health');
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-security-policy') ?? '', /default-src 'self'/);
    assert.match(response.headers.get('content-security-policy') ?? '', /frame-ancestors 'none'/);
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(response.headers.get('permissions-policy'), 'camera=(), microphone=(), geolocation=()');
    assert.equal(response.headers.get('x-frame-options'), 'DENY');
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.ok(response.headers.get('x-request-id'));

    const error = await server.request('/api/sessions');
    assert.equal(error.status, 401);
    assert.equal(error.headers.get('x-frame-options'), 'DENY');
    assert.equal(error.headers.get('cache-control'), 'no-store');
  } finally {
    await server.cleanup();
  }
});

test('T17 通用 API 限流返回 429，窗口后可恢复', async () => {
  const server = await createTestServer({ env: { WEB_RATE_LIMIT_API_PER_MIN: '2' } });
  try {
    const auth = await server.login();
    const first = await server.request('/api/meta', { headers: { Cookie: auth.cookie } });
    const second = await server.request('/api/me', { headers: { Cookie: auth.cookie } });
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    const third = await server.request('/api/sessions', { headers: { Cookie: auth.cookie } });
    assert.equal(third.status, 429);
    assert.ok(Number(third.headers.get('retry-after')) >= 1);
    const body = (await jsonBody(third)) as { error: { code: string } };
    assert.equal(body.error.code, 'RATE_LIMITED');
    server.clock.advance(61_000);
    const again = await server.request('/api/sessions', { headers: { Cookie: auth.cookie } });
    assert.equal(again.status, 200);
  } finally {
    await server.cleanup();
  }
});

test('proxy 模式仅信任白名单代理与用户头，并补发 CSRF Cookie', async () => {
  const server = await createTestServer({
    env: {
      WEB_AUTH_MODE: 'proxy',
      WEB_TRUST_PROXY: 'true',
      WEB_TRUSTED_PROXY_IPS: '127.0.0.1,::1',
      WEB_PROXY_USER_HEADER: 'X-Forwarded-User',
    },
  });
  try {
    const missing = await server.request('/api/me');
    assert.equal(missing.status, 401);
    const ok = await server.request('/api/me', { headers: { 'X-Forwarded-User': 'alice' } });
    assert.equal(ok.status, 200);
    const setCookies = ok.headers.getSetCookie();
    assert.ok(setCookies.some((item) => item.startsWith('harness_csrf=')));
    assert.equal(setCookies.some((item) => item.startsWith('harness_session=')), false);
    const login = await server.request('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'alice', password: 'S3cret-Password' }),
    });
    assert.equal(login.status, 404);
    const logout = await server.request('/api/auth/logout', { method: 'POST' });
    assert.equal(logout.status, 404);
  } finally {
    await server.cleanup();
  }

  const untrusted = await createTestServer({
    env: {
      WEB_AUTH_MODE: 'proxy',
      WEB_TRUST_PROXY: 'false',
      WEB_TRUSTED_PROXY_IPS: '10.0.0.1',
    },
  });
  try {
    const response = await untrusted.request('/api/me', {
      headers: { 'X-Forwarded-User': 'alice' },
    });
    assert.equal(response.status, 401);
  } finally {
    await untrusted.cleanup();
  }
});
