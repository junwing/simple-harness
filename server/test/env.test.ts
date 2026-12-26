import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parseEnv, validateStartupEnvironment } from '../src/env.ts';

function baseEnv(root: string): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'development',
    WEB_HARNESS_CONFIG: path.join(root, 'harness.yaml'),
    WEB_WORKSPACE_ROOT: path.join(root, 'workspaces'),
    WEB_SESSION_ROOT: path.join(root, 'sessions'),
    WEB_AUTH_FILE: path.join(root, 'users.json'),
    WEB_AUTH_SECRET: '0123456789abcdef0123456789abcdef',
    WEB_COOKIE_SECURE: 'false',
  };
}

test('parseEnv 使用默认值并解析可选配置', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'web-env-'));
  try {
    const env = parseEnv(baseEnv(root));
    assert.equal(env.host, '127.0.0.1');
    assert.equal(env.port, 8787);
    assert.equal(env.authMode, 'local');
    assert.equal(env.cookieSecure, false);
    assert.equal(env.heartbeatMs, 10_000);
    assert.equal(env.sessionListMax, 200);
    assert.deepEqual(env.trustedProxyIps, ['127.0.0.1', '::1']);
    assert.equal(env.devFakeProvider, false);
    assert.equal(env.logLevel, 'info');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('parseEnv 拒绝必填缺失与非法值', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'web-env-'));
  try {
    const valid = baseEnv(root);
    assert.throws(() => parseEnv({ ...valid, WEB_HARNESS_CONFIG: '' }), /WEB_HARNESS_CONFIG/);
    assert.throws(
      () => parseEnv({ ...valid, HARNESS_CONFIG: '/tmp/other.yaml' }),
      /HARNESS_CONFIG/,
    );
    assert.throws(
      () => parseEnv({ ...valid, HARNESS_TRUST_PROJECT: '1' }),
      /HARNESS_TRUST_PROJECT/,
    );
    assert.throws(() => parseEnv({ ...valid, WEB_AUTH_SECRET: 'short' }), /WEB_AUTH_SECRET/);
    assert.throws(() => parseEnv({ ...valid, WEB_PORT: '70000' }), /WEB_PORT/);
    assert.throws(() => parseEnv({ ...valid, WEB_PORT: 'abc' }), /WEB_PORT/);
    assert.throws(() => parseEnv({ ...valid, WEB_AUTH_MODE: 'oauth' }), /WEB_AUTH_MODE/);
    assert.throws(() => parseEnv({ ...valid, WEB_LOG_LEVEL: 'trace' }), /WEB_LOG_LEVEL/);
    assert.throws(() => parseEnv({ ...valid, WEB_SESSION_TTL_S: '10' }), /WEB_SESSION_TTL_S/);
    assert.throws(() => parseEnv({ ...valid, WEB_SESSION_LIST_MAX: '501' }), /WEB_SESSION_LIST_MAX/);
    assert.throws(
      () => parseEnv({ ...valid, WEB_DEV_FAKE_PROVIDER: 'maybe' }),
      /WEB_DEV_FAKE_PROVIDER/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('生产环境强制安全默认值与启动前置校验', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'web-env-'));
  try {
    const valid = baseEnv(root);
    const prodBase: NodeJS.ProcessEnv = {
      ...valid,
      NODE_ENV: 'production',
      WEB_COOKIE_SECURE: 'true',
      WEB_STATIC_DIR: path.join(root, 'static'),
    };
    assert.throws(() => parseEnv({ ...prodBase, WEB_COOKIE_SECURE: 'false' }), /WEB_COOKIE_SECURE/);
    assert.throws(() => parseEnv({ ...prodBase, WEB_DEV_FAKE_PROVIDER: '1' }), /WEB_DEV_FAKE_PROVIDER/);
    assert.throws(() => parseEnv({ ...prodBase, WEB_STATIC_DIR: '' }), /WEB_STATIC_DIR/);

    writeFileSync(path.join(root, 'harness.yaml'), 'version: 1\n');
    writeFileSync(path.join(root, 'users.json'), '{"users":[]}');
    const staticDir = path.join(root, 'static');
    mkdirSync(staticDir, { recursive: true });
    writeFileSync(path.join(staticDir, 'index.html'), '<!doctype html>');

    // 非生产模式目录自动创建且不校验 600 权限
    const devEnv = parseEnv(valid);
    validateStartupEnvironment(devEnv);

    const prodEnv = parseEnv(prodBase);
    chmodSync(path.join(root, 'users.json'), 0o644);
    assert.throws(() => validateStartupEnvironment(prodEnv), /600/);
    chmodSync(path.join(root, 'users.json'), 0o600);
    validateStartupEnvironment(prodEnv);

    rmSync(path.join(staticDir, 'index.html'));
    assert.throws(() => validateStartupEnvironment(prodEnv), /index\.html/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('validateStartupEnvironment 拒绝不可读配置与不可写目录', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'web-env-'));
  try {
    const valid = baseEnv(root);
    writeFileSync(path.join(root, 'users.json'), '{"users":[]}');
    const env = parseEnv(valid);
    assert.throws(() => validateStartupEnvironment(env), /WEB_HARNESS_CONFIG/);
    writeFileSync(path.join(root, 'harness.yaml'), 'version: 1\n');
    validateStartupEnvironment(env);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
