import { strict as assert } from 'node:assert';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { ConfigError, loadHarnessConfig } from '../../src/config/index.ts';
import type { ConfigErrorCode } from '../../src/config/index.ts';
import {
  MAX_OUTPUT_BYTES_LIMIT,
  MAX_READ_BYTES_LIMIT,
  MAX_READ_LIMIT,
  MAX_SHELL_TIMEOUT_MS,
} from '../../src/tools/builtin/types.ts';

interface Workspace {
  root: string;
  project: string;
  home: string;
}

const MODEL_BLOCK = `model: main
models:
  main:
    type: openai-compatible
    baseUrl: https://example.test/v1
    model: test-model
    apiKeyEnv: TEST_API_KEY
`;

const BASE_ENV: NodeJS.ProcessEnv = { TEST_API_KEY: 'secret-key' };
const MAX_INDEX = 65_536;

function createWorkspace(t: TestContext): Workspace {
  const root = mkdtempSync(path.join(tmpdir(), 'harness-skills-config-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, 'project');
  const home = path.join(root, 'home');
  mkdirSync(path.join(project, '.git'), { recursive: true });
  mkdirSync(path.join(home, '.harness'), { recursive: true });
  return { root, project, home };
}

function writeFile(baseDir: string, relativePath: string, content: string): string {
  const filePath = path.join(baseDir, relativePath);
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, 'utf8');
  return filePath;
}

function userConfig(ws: Workspace, content: string): string {
  return writeFile(ws.home, '.harness/config.yaml', content);
}

function projectConfig(ws: Workspace, content: string): string {
  return writeFile(ws.project, '.harness/config.yaml', content);
}

function localConfig(ws: Workspace, content: string): string {
  return writeFile(ws.project, '.harness/config.local.yaml', content);
}

function assertConfigError(action: () => unknown, code: ConfigErrorCode): ConfigError {
  try {
    action();
  } catch (error) {
    assert.ok(error instanceof ConfigError, `期望 ConfigError，实际为 ${String(error)}`);
    assert.equal(error.code, code);
    return error;
  }
  assert.fail(`预期抛出 ${code}`);
}

test('未配置 skills 时补齐索引与脚本/文件读取默认值', (t) => {
  const ws = createWorkspace(t);
  userConfig(ws, MODEL_BLOCK);
  const config = loadHarnessConfig({ cwd: ws.project, home: ws.home, env: BASE_ENV });
  assert.equal(config.skills.indexMaxBytes, 16_384);
  assert.deepEqual(config.skills.scripts, {
    enabled: false,
    timeoutMs: 120_000,
    maxOutputBytes: 131_072,
    interpreters: {},
    envPassthrough: [],
  });
  assert.deepEqual(config.skills.files, {
    maxReadBytes: 262_144,
    defaultLimit: 1000,
  });
});

test('用户级 skills 新字段生效，envPassthrough 去重且解释器键小写归一化', (t) => {
  const ws = createWorkspace(t);
  userConfig(
    ws,
    `${MODEL_BLOCK}skills:
  dirs:
    - ./skills-extra
  enabled: [alpha]
  disabled: [beta]
  indexMaxBytes: 4096
  scripts:
    enabled: true
    timeoutMs: 5000
    maxOutputBytes: 2048
    interpreters:
      .py: python3
      .RB: ruby
    envPassthrough: [TOKEN, TOKEN, OTHER]
  files:
    maxReadBytes: 1024
    defaultLimit: 50
`,
  );
  const config = loadHarnessConfig({ cwd: ws.project, home: ws.home, env: BASE_ENV });
  assert.deepEqual(config.skills.dirs, [
    path.join(ws.home, '.harness', 'skills-extra'),
  ]);
  assert.deepEqual(config.skills.enabled, ['alpha']);
  assert.deepEqual(config.skills.disabled, ['beta']);
  assert.equal(config.skills.indexMaxBytes, 4096);
  assert.deepEqual(config.skills.scripts, {
    enabled: true,
    timeoutMs: 5000,
    maxOutputBytes: 2048,
    interpreters: { '.py': 'python3', '.rb': 'ruby' },
    envPassthrough: ['TOKEN', 'OTHER'],
  });
  assert.deepEqual(config.skills.files, {
    maxReadBytes: 1024,
    defaultLimit: 50,
  });
  assert.deepEqual(config.warnings, []);
});

test('profile 覆盖 skills 字段且数组整体替换', (t) => {
  const ws = createWorkspace(t);
  userConfig(
    ws,
    `${MODEL_BLOCK}skills:
  indexMaxBytes: 4096
  scripts:
    envPassthrough: [BASE]
profiles:
  p1:
    skills:
      scripts:
        enabled: true
        envPassthrough: [TOKEN]
      files:
        defaultLimit: 50
`,
  );
  const config = loadHarnessConfig({
    cwd: ws.project,
    home: ws.home,
    env: BASE_ENV,
    profile: 'p1',
  });
  assert.equal(config.skills.indexMaxBytes, 4096);
  assert.equal(config.skills.scripts.enabled, true);
  assert.deepEqual(config.skills.scripts.envPassthrough, ['TOKEN']);
  assert.equal(config.skills.files.defaultLimit, 50);
  assert.equal(config.skills.files.maxReadBytes, 262_144);
});

test('skills 字段类型、未知字段与解释器映射校验报带字段路径的 ConfigError', (t) => {
  const ws = createWorkspace(t);
  const cases: Array<{
    name: string;
    content: string;
    code: ConfigErrorCode;
    fieldPath: string;
  }> = [
    {
      name: 'skills 非对象',
      content: 'skills: 1\n',
      code: 'CONFIG_VALIDATION_ERROR',
      fieldPath: 'skills',
    },
    {
      name: 'indexMaxBytes 非正整数',
      content: 'skills:\n  indexMaxBytes: 0\n',
      code: 'CONFIG_VALIDATION_ERROR',
      fieldPath: 'skills.indexMaxBytes',
    },
    {
      name: 'scripts 非对象',
      content: 'skills:\n  scripts: abc\n',
      code: 'CONFIG_VALIDATION_ERROR',
      fieldPath: 'skills.scripts',
    },
    {
      name: 'scripts.enabled 非布尔',
      content: 'skills:\n  scripts:\n    enabled: "yes"\n',
      code: 'CONFIG_VALIDATION_ERROR',
      fieldPath: 'skills.scripts.enabled',
    },
    {
      name: 'scripts.timeoutMs 为 0',
      content: 'skills:\n  scripts:\n    timeoutMs: 0\n',
      code: 'CONFIG_VALIDATION_ERROR',
      fieldPath: 'skills.scripts.timeoutMs',
    },
    {
      name: 'scripts.maxOutputBytes 为负',
      content: 'skills:\n  scripts:\n    maxOutputBytes: -1\n',
      code: 'CONFIG_VALIDATION_ERROR',
      fieldPath: 'skills.scripts.maxOutputBytes',
    },
    {
      name: 'interpreters 非对象',
      content: 'skills:\n  scripts:\n    interpreters: abc\n',
      code: 'CONFIG_VALIDATION_ERROR',
      fieldPath: 'skills.scripts.interpreters',
    },
    {
      name: '解释器键缺少点号',
      content: 'skills:\n  scripts:\n    interpreters:\n      py: python3\n',
      code: 'CONFIG_VALIDATION_ERROR',
      fieldPath: 'skills.scripts.interpreters.py',
    },
    {
      name: '解释器值为空',
      content: 'skills:\n  scripts:\n    interpreters:\n      .py: "  "\n',
      code: 'CONFIG_VALIDATION_ERROR',
      fieldPath: 'skills.scripts.interpreters..py',
    },
    {
      name: '解释器覆盖内置 .js',
      content: 'skills:\n  scripts:\n    interpreters:\n      ".js": node\n',
      code: 'CONFIG_VALIDATION_ERROR',
      fieldPath: 'skills.scripts.interpreters..js',
    },
    {
      name: '解释器覆盖内置 .mjs',
      content: 'skills:\n  scripts:\n    interpreters:\n      ".mjs": node\n',
      code: 'CONFIG_VALIDATION_ERROR',
      fieldPath: 'skills.scripts.interpreters..mjs',
    },
    {
      name: '解释器覆盖内置 .sh',
      content: 'skills:\n  scripts:\n    interpreters:\n      ".sh": bash\n',
      code: 'CONFIG_VALIDATION_ERROR',
      fieldPath: 'skills.scripts.interpreters..sh',
    },
    {
      name: 'envPassthrough 非法变量名',
      content: 'skills:\n  scripts:\n    envPassthrough: [1BAD]\n',
      code: 'CONFIG_VALIDATION_ERROR',
      fieldPath: 'skills.scripts.envPassthrough[0]',
    },
    {
      name: 'files 非对象',
      content: 'skills:\n  files: []\n',
      code: 'CONFIG_VALIDATION_ERROR',
      fieldPath: 'skills.files',
    },
    {
      name: 'files.maxReadBytes 为 0',
      content: 'skills:\n  files:\n    maxReadBytes: 0\n',
      code: 'CONFIG_VALIDATION_ERROR',
      fieldPath: 'skills.files.maxReadBytes',
    },
    {
      name: 'files.defaultLimit 非整数',
      content: 'skills:\n  files:\n    defaultLimit: 1.5\n',
      code: 'CONFIG_VALIDATION_ERROR',
      fieldPath: 'skills.files.defaultLimit',
    },
    {
      name: 'skills 未知字段',
      content: 'skills:\n  bad: 1\n',
      code: 'CONFIG_UNKNOWN_KEY',
      fieldPath: 'skills.bad',
    },
    {
      name: 'scripts 未知字段',
      content: 'skills:\n  scripts:\n    bad: 1\n',
      code: 'CONFIG_UNKNOWN_KEY',
      fieldPath: 'skills.scripts.bad',
    },
    {
      name: 'files 未知字段',
      content: 'skills:\n  files:\n    bad: 1\n',
      code: 'CONFIG_UNKNOWN_KEY',
      fieldPath: 'skills.files.bad',
    },
  ];

  for (const item of cases) {
    userConfig(ws, `${MODEL_BLOCK}${item.content}`);
    const error = assertConfigError(
      () => loadHarnessConfig({ cwd: ws.project, home: ws.home, env: BASE_ENV }),
      item.code,
    );
    assert.equal(error.fieldPath, item.fieldPath, item.name);
  }
});

test('可信层 skills 数值超上限时截断到上限并告警', (t) => {
  const ws = createWorkspace(t);
  userConfig(
    ws,
    `${MODEL_BLOCK}skills:
  indexMaxBytes: ${MAX_INDEX + 1}
  scripts:
    timeoutMs: ${MAX_SHELL_TIMEOUT_MS + 1}
    maxOutputBytes: ${MAX_OUTPUT_BYTES_LIMIT + 1}
  files:
    maxReadBytes: ${MAX_READ_BYTES_LIMIT + 1}
    defaultLimit: ${MAX_READ_LIMIT + 1}
`,
  );
  const clamped = loadHarnessConfig({ cwd: ws.project, home: ws.home, env: BASE_ENV });
  assert.equal(clamped.skills.indexMaxBytes, MAX_INDEX);
  assert.equal(clamped.skills.scripts.timeoutMs, MAX_SHELL_TIMEOUT_MS);
  assert.equal(clamped.skills.scripts.maxOutputBytes, MAX_OUTPUT_BYTES_LIMIT);
  assert.equal(clamped.skills.files.maxReadBytes, MAX_READ_BYTES_LIMIT);
  assert.equal(clamped.skills.files.defaultLimit, MAX_READ_LIMIT);
  const clampedWarnings = clamped.warnings.filter(
    (warning) => warning.code === 'CONFIG_VALUE_CLAMPED',
  );
  assert.equal(clampedWarnings.length, 5);
  for (const field of [
    'skills.indexMaxBytes',
    'skills.scripts.timeoutMs',
    'skills.scripts.maxOutputBytes',
    'skills.files.maxReadBytes',
    'skills.files.defaultLimit',
  ]) {
    assert.equal(
      clampedWarnings.some((warning) => warning.message.includes(field)),
      true,
      `缺少 ${field} 的截断告警`,
    );
  }

  userConfig(
    ws,
    `${MODEL_BLOCK}skills:
  indexMaxBytes: ${MAX_INDEX}
  scripts:
    timeoutMs: ${MAX_SHELL_TIMEOUT_MS}
    maxOutputBytes: ${MAX_OUTPUT_BYTES_LIMIT}
  files:
    maxReadBytes: ${MAX_READ_BYTES_LIMIT}
    defaultLimit: ${MAX_READ_LIMIT}
`,
  );
  const ok = loadHarnessConfig({ cwd: ws.project, home: ws.home, env: BASE_ENV });
  assert.deepEqual(ok.warnings, []);
});

test('未信任项目/本地层忽略 skills 安全字段并告警，但仍保留 enabled/disabled 过滤', (t) => {
  const ws = createWorkspace(t);
  userConfig(ws, MODEL_BLOCK);
  projectConfig(ws, `skills:
  dirs:
    - .harness/skills
  enabled: [demo]
  disabled: [hidden]
  indexMaxBytes: 4096
  scripts:
    enabled: true
    timeoutMs: 5000
    maxOutputBytes: 2048
    interpreters:
      .py: python3
    envPassthrough: [TOKEN]
  files:
    maxReadBytes: 1024
    defaultLimit: 50
`);
  localConfig(ws, `skills:
  files:
    defaultLimit: 10
`);

  const untrusted = loadHarnessConfig({ cwd: ws.project, home: ws.home, env: BASE_ENV });
  assert.equal(untrusted.skills.indexMaxBytes, 16_384);
  assert.deepEqual(untrusted.skills.scripts, {
    enabled: false,
    timeoutMs: 120_000,
    maxOutputBytes: 131_072,
    interpreters: {},
    envPassthrough: [],
  });
  assert.deepEqual(untrusted.skills.files, {
    maxReadBytes: 262_144,
    defaultLimit: 1000,
  });
  assert.deepEqual(untrusted.skills.enabled, ['demo']);
  assert.deepEqual(untrusted.skills.disabled, ['hidden']);
  const ignored = untrusted.warnings.filter(
    (warning) => warning.code === 'CONFIG_UNTRUSTED_PROJECT_IGNORED',
  );
  for (const field of [
    'skills.indexMaxBytes',
    'skills.scripts',
    'skills.files',
  ]) {
    assert.equal(
      ignored.some((warning) => warning.message.includes(field)),
      true,
      `缺少 ${field} 的未信任告警`,
    );
  }

  const trusted = loadHarnessConfig({
    cwd: ws.project,
    home: ws.home,
    env: BASE_ENV,
    trustProject: true,
  });
  assert.equal(trusted.skills.indexMaxBytes, 4096);
  assert.equal(trusted.skills.scripts.enabled, true);
  assert.equal(trusted.skills.scripts.timeoutMs, 5000);
  assert.deepEqual(trusted.skills.scripts.interpreters, { '.py': 'python3' });
  assert.deepEqual(trusted.skills.scripts.envPassthrough, ['TOKEN']);
  assert.equal(trusted.skills.files.maxReadBytes, 1024);
  assert.equal(trusted.skills.files.defaultLimit, 10);
  assert.deepEqual(trusted.skills.untrustedDirs, []);
  assert.deepEqual(trusted.warnings, []);
});

test('未信任项目 profile 中的 skills 安全字段被忽略，信任后生效', (t) => {
  const ws = createWorkspace(t);
  userConfig(
    ws,
    `${MODEL_BLOCK}profiles:
  p1:
    model: main
`,
  );
  projectConfig(ws, `profiles:
  p1:
    skills:
      scripts:
        enabled: true
      files:
        defaultLimit: 10
`);

  const untrusted = loadHarnessConfig({
    cwd: ws.project,
    home: ws.home,
    env: BASE_ENV,
    profile: 'p1',
  });
  assert.equal(untrusted.skills.scripts.enabled, false);
  assert.equal(untrusted.skills.files.defaultLimit, 1000);
  for (const field of [
    'profiles.p1.skills.scripts',
    'profiles.p1.skills.files',
  ]) {
    assert.equal(
      untrusted.warnings.some(
        (warning) =>
          warning.code === 'CONFIG_UNTRUSTED_PROJECT_IGNORED' &&
          warning.message.includes(field),
      ),
      true,
      `缺少 ${field} 的未信任告警`,
    );
  }

  const trusted = loadHarnessConfig({
    cwd: ws.project,
    home: ws.home,
    env: BASE_ENV,
    profile: 'p1',
    trustProject: true,
  });
  assert.equal(trusted.skills.scripts.enabled, true);
  assert.equal(trusted.skills.files.defaultLimit, 10);
  assert.deepEqual(trusted.warnings, []);
});

test('用户级 skills 安全配置生效且不会被未信任项目层覆盖', (t) => {
  const ws = createWorkspace(t);
  userConfig(
    ws,
    `${MODEL_BLOCK}skills:
  scripts:
    enabled: true
    envPassthrough: [USER_TOKEN]
  files:
    maxReadBytes: 1000
    defaultLimit: 200
`,
  );
  projectConfig(ws, `skills:
  indexMaxBytes: 4096
  scripts:
    enabled: false
    envPassthrough: [EVIL_TOKEN]
  files:
    maxReadBytes: 50
    defaultLimit: 10
`);
  const config = loadHarnessConfig({ cwd: ws.project, home: ws.home, env: BASE_ENV });
  assert.equal(config.skills.indexMaxBytes, 16_384);
  assert.equal(config.skills.scripts.enabled, true);
  assert.deepEqual(config.skills.scripts.envPassthrough, ['USER_TOKEN']);
  assert.equal(config.skills.files.maxReadBytes, 1000);
  assert.equal(config.skills.files.defaultLimit, 200);
  for (const field of [
    'skills.indexMaxBytes',
    'skills.scripts',
    'skills.files',
  ]) {
    assert.equal(
      config.warnings.some(
        (warning) =>
          warning.code === 'CONFIG_UNTRUSTED_PROJECT_IGNORED' &&
          warning.message.includes(field),
      ),
      true,
      `缺少 ${field} 的未信任告警`,
    );
  }
});
