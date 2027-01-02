import { strict as assert } from 'node:assert';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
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

function defaultResults(project: string) {
  return {
    offloadThresholdBytes: 16_384,
    previewBytes: 4096,
    dir: path.join(realpathSync(project), '.harness', 'results'),
  };
}

function defaultTools(project: string) {
  return {
    builtin: {
      enabled: true,
      maxReadBytes: 262_144,
      readDefaultLimit: 1000,
      maxOutputBytes: 131_072,
      shell: {
        enabled: false,
        timeoutMs: 120_000,
        inheritEnv: false,
      },
    },
    results: defaultResults(project),
  };
}

function createWorkspace(t: TestContext): Workspace {
  const root = mkdtempSync(path.join(tmpdir(), 'harness-tools-config-test-'));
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

test('未配置 tools 时补齐内置默认值', (t) => {
  const ws = createWorkspace(t);
  userConfig(ws, MODEL_BLOCK);

  const config = loadHarnessConfig({ cwd: ws.project, home: ws.home, env: BASE_ENV });

  assert.deepEqual(config.tools, defaultTools(ws.project));
  assert.equal(config.tools.builtin.workspaceRoot, undefined);
  assert.equal('workspaceRoot' in config.tools.builtin, false);
  assert.deepEqual(config.warnings, []);
});

test('用户级 tools 配置生效，workspaceRoot 相对用户层目录解析并支持 ~ 展开', (t) => {
  const ws = createWorkspace(t);
  userConfig(ws, `${MODEL_BLOCK}tools:
  builtin:
    enabled: false
    workspaceRoot: projects/app
    maxReadBytes: 1024
    readDefaultLimit: 500
    maxOutputBytes: 2048
    shell:
      enabled: true
      timeoutMs: 5000
      inheritEnv: true
`);

  const config = loadHarnessConfig({ cwd: ws.project, home: ws.home, env: BASE_ENV });
  assert.deepEqual(config.tools, {
    builtin: {
      enabled: false,
      workspaceRoot: path.join(ws.home, '.harness', 'projects', 'app'),
      maxReadBytes: 1024,
      readDefaultLimit: 500,
      maxOutputBytes: 2048,
      shell: {
        enabled: true,
        timeoutMs: 5000,
        inheritEnv: true,
      },
    },
    results: defaultResults(ws.project),
  });

  userConfig(ws, `${MODEL_BLOCK}tools:
  builtin:
    workspaceRoot: ~/workspace
`);
  const tilde = loadHarnessConfig({ cwd: ws.project, home: ws.home, env: BASE_ENV });
  assert.equal(tilde.tools.builtin.workspaceRoot, path.join(ws.home, 'workspace'));
});

test('tools 合并时高层覆盖低层标量，workspaceRoot 按所在层基准目录解析', (t) => {
  const ws = createWorkspace(t);
  userConfig(ws, `${MODEL_BLOCK}tools:
  builtin:
    enabled: false
    workspaceRoot: user-ws
    maxReadBytes: 1000
    readDefaultLimit: 400
    maxOutputBytes: 2000
    shell:
      enabled: true
      timeoutMs: 5000
      inheritEnv: true
`);
  projectConfig(ws, `tools:
  builtin:
    enabled: true
    workspaceRoot: ./project-ws
    maxReadBytes: 3000
    readDefaultLimit: 600
    shell:
      timeoutMs: 7000
`);

  const config = loadHarnessConfig({
    cwd: ws.project,
    home: ws.home,
    env: BASE_ENV,
    trustProject: true,
  });
  assert.deepEqual(config.tools, {
    builtin: {
      enabled: true,
      workspaceRoot: path.join(ws.project, 'project-ws'),
      maxReadBytes: 3000,
      readDefaultLimit: 600,
      maxOutputBytes: 2000,
      shell: {
        enabled: true,
        timeoutMs: 7000,
        inheritEnv: true,
      },
    },
    results: defaultResults(ws.project),
  });
});

test('显式 --config 的 tools 配置不受信任闸门限制，workspaceRoot 基于 cwd 解析', (t) => {
  const ws = createWorkspace(t);
  writeFile(
    ws.project,
    'custom.yaml',
    `${MODEL_BLOCK}tools:
  builtin:
    workspaceRoot: workspace
    shell:
      enabled: true
`,
  );

  const config = loadHarnessConfig({
    cwd: ws.project,
    home: ws.home,
    env: BASE_ENV,
    configPath: 'custom.yaml',
  });
  assert.equal(config.trustProject, false);
  assert.equal(config.tools.builtin.workspaceRoot, path.join(ws.project, 'workspace'));
  assert.equal(config.tools.builtin.shell.enabled, true);
  assert.deepEqual(config.sources.map((source) => source.layer), ['explicit']);
  assert.deepEqual(config.warnings, []);
});

test('tools 字段类型错误、非正整数与未知字段报带字段路径的 ConfigError', (t) => {
  const ws = createWorkspace(t);
  const cases: Array<{
    name: string;
    content: string;
    code: ConfigErrorCode;
    fieldPath: string;
  }> = [
    { name: 'tools 非对象', content: 'tools: 1\n', code: 'CONFIG_VALIDATION_ERROR', fieldPath: 'tools' },
    {
      name: 'builtin 非对象',
      content: 'tools:\n  builtin: abc\n',
      code: 'CONFIG_VALIDATION_ERROR',
      fieldPath: 'tools.builtin',
    },
    {
      name: 'shell 非对象',
      content: 'tools:\n  builtin:\n    shell: abc\n',
      code: 'CONFIG_VALIDATION_ERROR',
      fieldPath: 'tools.builtin.shell',
    },
    {
      name: 'enabled 非布尔',
      content: 'tools:\n  builtin:\n    enabled: "yes"\n',
      code: 'CONFIG_VALIDATION_ERROR',
      fieldPath: 'tools.builtin.enabled',
    },
    {
      name: 'workspaceRoot 为空白字符串',
      content: 'tools:\n  builtin:\n    workspaceRoot: "  "\n',
      code: 'CONFIG_VALIDATION_ERROR',
      fieldPath: 'tools.builtin.workspaceRoot',
    },
    {
      name: 'maxReadBytes 非整数',
      content: 'tools:\n  builtin:\n    maxReadBytes: 1.5\n',
      code: 'CONFIG_VALIDATION_ERROR',
      fieldPath: 'tools.builtin.maxReadBytes',
    },
    {
      name: 'readDefaultLimit 为 0',
      content: 'tools:\n  builtin:\n    readDefaultLimit: 0\n',
      code: 'CONFIG_VALIDATION_ERROR',
      fieldPath: 'tools.builtin.readDefaultLimit',
    },
    {
      name: 'readDefaultLimit 非整数',
      content: 'tools:\n  builtin:\n    readDefaultLimit: 1.5\n',
      code: 'CONFIG_VALIDATION_ERROR',
      fieldPath: 'tools.builtin.readDefaultLimit',
    },
    {
      name: 'maxOutputBytes 为 0',
      content: 'tools:\n  builtin:\n    maxOutputBytes: 0\n',
      code: 'CONFIG_VALIDATION_ERROR',
      fieldPath: 'tools.builtin.maxOutputBytes',
    },
    {
      name: 'shell.enabled 非布尔',
      content: 'tools:\n  builtin:\n    shell:\n      enabled: 1\n',
      code: 'CONFIG_VALIDATION_ERROR',
      fieldPath: 'tools.builtin.shell.enabled',
    },
    {
      name: 'shell.timeoutMs 为负数',
      content: 'tools:\n  builtin:\n    shell:\n      timeoutMs: -1\n',
      code: 'CONFIG_VALIDATION_ERROR',
      fieldPath: 'tools.builtin.shell.timeoutMs',
    },
    {
      name: 'shell.inheritEnv 非布尔',
      content: 'tools:\n  builtin:\n    shell:\n      inheritEnv: "true"\n',
      code: 'CONFIG_VALIDATION_ERROR',
      fieldPath: 'tools.builtin.shell.inheritEnv',
    },
    {
      name: 'tools 未知字段',
      content: 'tools:\n  bad: 1\n',
      code: 'CONFIG_UNKNOWN_KEY',
      fieldPath: 'tools.bad',
    },
    {
      name: 'builtin 未知字段',
      content: 'tools:\n  builtin:\n    bad: 1\n',
      code: 'CONFIG_UNKNOWN_KEY',
      fieldPath: 'tools.builtin.bad',
    },
    {
      name: 'shell 未知字段',
      content: 'tools:\n  builtin:\n    shell:\n      bad: 1\n',
      code: 'CONFIG_UNKNOWN_KEY',
      fieldPath: 'tools.builtin.shell.bad',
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

test('profile 中写 tools 报 CONFIG_UNKNOWN_KEY', (t) => {
  const ws = createWorkspace(t);
  userConfig(ws, `${MODEL_BLOCK}profiles:
  default:
    tools:
      builtin:
        enabled: false
`);

  const error = assertConfigError(
    () => loadHarnessConfig({ cwd: ws.project, home: ws.home, env: BASE_ENV }),
    'CONFIG_UNKNOWN_KEY',
  );
  assert.equal(error.fieldPath, 'profiles.default.tools');
});

test('可信层 tools 数值超上限时截断到上限并告警，达到上限不告警', (t) => {
  const ws = createWorkspace(t);
  userConfig(ws, `${MODEL_BLOCK}tools:
  builtin:
    maxReadBytes: ${MAX_READ_BYTES_LIMIT + 1}
    readDefaultLimit: ${MAX_READ_LIMIT + 1}
    maxOutputBytes: ${MAX_OUTPUT_BYTES_LIMIT + 1}
    shell:
      timeoutMs: ${MAX_SHELL_TIMEOUT_MS + 1}
`);

  const clamped = loadHarnessConfig({ cwd: ws.project, home: ws.home, env: BASE_ENV });
  assert.equal(clamped.tools.builtin.maxReadBytes, 4_194_304);
  assert.equal(clamped.tools.builtin.readDefaultLimit, 2000);
  assert.equal(clamped.tools.builtin.maxOutputBytes, 1_048_576);
  assert.equal(clamped.tools.builtin.shell.timeoutMs, 600_000);
  assert.equal(clamped.tools.builtin.maxReadBytes, MAX_READ_BYTES_LIMIT);
  assert.equal(clamped.tools.builtin.readDefaultLimit, MAX_READ_LIMIT);
  assert.equal(clamped.tools.builtin.maxOutputBytes, MAX_OUTPUT_BYTES_LIMIT);
  assert.equal(clamped.tools.builtin.shell.timeoutMs, MAX_SHELL_TIMEOUT_MS);
  const clampedWarnings = clamped.warnings.filter(
    (warning) => warning.code === 'CONFIG_VALUE_CLAMPED',
  );
  assert.equal(clampedWarnings.length, 4);
  for (const field of [
    'tools.builtin.maxReadBytes',
    'tools.builtin.readDefaultLimit',
    'tools.builtin.maxOutputBytes',
    'tools.builtin.shell.timeoutMs',
  ]) {
    assert.equal(
      clampedWarnings.some((warning) => warning.message.includes(field)),
      true,
      `缺少 ${field} 的截断告警`,
    );
  }

  userConfig(ws, `${MODEL_BLOCK}tools:
  builtin:
    maxReadBytes: ${MAX_READ_BYTES_LIMIT}
    readDefaultLimit: ${MAX_READ_LIMIT}
    maxOutputBytes: ${MAX_OUTPUT_BYTES_LIMIT}
    shell:
      timeoutMs: ${MAX_SHELL_TIMEOUT_MS}
`);
  const ok = loadHarnessConfig({ cwd: ws.project, home: ws.home, env: BASE_ENV });
  assert.equal(ok.tools.builtin.maxReadBytes, MAX_READ_BYTES_LIMIT);
  assert.equal(ok.tools.builtin.readDefaultLimit, MAX_READ_LIMIT);
  assert.equal(ok.tools.builtin.maxOutputBytes, MAX_OUTPUT_BYTES_LIMIT);
  assert.equal(ok.tools.builtin.shell.timeoutMs, MAX_SHELL_TIMEOUT_MS);
  assert.deepEqual(ok.warnings, []);
});

test('未信任项目/本地层写入 tools 整段忽略并告警，信任后生效', (t) => {
  const ws = createWorkspace(t);
  userConfig(ws, MODEL_BLOCK);
  projectConfig(ws, `tools:
  builtin:
    enabled: true
    workspaceRoot: ../outside
    maxReadBytes: 1024
    readDefaultLimit: 50
    maxOutputBytes: 1024
    shell:
      enabled: true
      timeoutMs: 1000
      inheritEnv: true
`);
  localConfig(ws, `tools:
  builtin:
    enabled: false
    shell:
      enabled: true
`);

  const untrusted = loadHarnessConfig({ cwd: ws.project, home: ws.home, env: BASE_ENV });
  assert.deepEqual(untrusted.tools, defaultTools(ws.project));
  const ignoredWarnings = untrusted.warnings.filter(
    (warning) => warning.code === 'CONFIG_UNTRUSTED_PROJECT_IGNORED',
  );
  assert.equal(ignoredWarnings.length, 2);
  for (const warning of ignoredWarnings) {
    assert.match(warning.message, /已忽略 tools/);
  }

  const trusted = loadHarnessConfig({
    cwd: ws.project,
    home: ws.home,
    env: BASE_ENV,
    trustProject: true,
  });
  assert.deepEqual(trusted.tools, {
    builtin: {
      enabled: false,
      workspaceRoot: path.resolve(ws.project, '../outside'),
      maxReadBytes: 1024,
      readDefaultLimit: 50,
      maxOutputBytes: 1024,
      shell: {
        enabled: true,
        timeoutMs: 1000,
        inheritEnv: true,
      },
    },
    results: defaultResults(ws.project),
  });
  assert.deepEqual(trusted.warnings, []);
});

test('用户级 tools 不受信任闸门限制，且不能被未信任项目层覆盖', (t) => {
  const ws = createWorkspace(t);
  userConfig(ws, `${MODEL_BLOCK}tools:
  builtin:
    enabled: true
    workspaceRoot: ~/my-workspace
    maxReadBytes: 1000
    shell:
      enabled: true
`);
  projectConfig(ws, `tools:
  builtin:
    enabled: false
    workspaceRoot: /tmp/attacker-workspace
    maxReadBytes: 64
    shell:
      enabled: false
`);

  const config = loadHarnessConfig({ cwd: ws.project, home: ws.home, env: BASE_ENV });
  assert.deepEqual(config.tools, {
    builtin: {
      enabled: true,
      workspaceRoot: path.join(ws.home, 'my-workspace'),
      maxReadBytes: 1000,
      readDefaultLimit: 1000,
      maxOutputBytes: 131_072,
      shell: {
        enabled: true,
        timeoutMs: 120_000,
        inheritEnv: false,
      },
    },
    results: defaultResults(ws.project),
  });
  assert.equal(
    config.warnings.some(
      (warning) =>
        warning.code === 'CONFIG_UNTRUSTED_PROJECT_IGNORED' &&
        warning.message.includes('tools'),
    ),
    true,
  );
});

test('ResolvedConfig.tools 深度冻结不可变', (t) => {
  const ws = createWorkspace(t);
  userConfig(ws, `${MODEL_BLOCK}tools:
  builtin:
    workspaceRoot: workspace
    shell:
      enabled: true
`);

  const config = loadHarnessConfig({ cwd: ws.project, home: ws.home, env: BASE_ENV });
  assert.equal(Object.isFrozen(config), true);
  assert.equal(Object.isFrozen(config.tools), true);
  assert.equal(Object.isFrozen(config.tools.builtin), true);
  assert.equal(Object.isFrozen(config.tools.builtin.shell), true);
  assert.throws(() => {
    config.tools.builtin.shell.enabled = false;
  }, TypeError);
  assert.throws(() => {
    config.tools.builtin.enabled = false;
  }, TypeError);
  assert.equal(Object.isFrozen(config.tools.results), true);
  assert.throws(() => {
    config.tools.results.previewBytes = 1;
  }, TypeError);
});

test('tools.results 默认值、显式配置与相对路径解析', (t) => {
  const ws = createWorkspace(t);
  userConfig(ws, MODEL_BLOCK);
  const defaults = loadHarnessConfig({ cwd: ws.project, home: ws.home, env: BASE_ENV });
  assert.deepEqual(defaults.tools.results, {
    offloadThresholdBytes: 16_384,
    previewBytes: 4096,
    dir: path.join(realpathSync(ws.project), '.harness', 'results'),
  });

  userConfig(ws, `${MODEL_BLOCK}tools:
  results:
    offloadThresholdBytes: 512
    dir: artifacts/out
`);
  const thresholdOnly = loadHarnessConfig({ cwd: ws.project, home: ws.home, env: BASE_ENV });
  // 未显式配置 previewBytes 时取 min(4096, threshold)
  assert.deepEqual(thresholdOnly.tools.results, {
    offloadThresholdBytes: 512,
    previewBytes: 512,
    dir: path.join(realpathSync(ws.project), 'artifacts', 'out'),
  });

  userConfig(ws, `${MODEL_BLOCK}tools:
  results:
    offloadThresholdBytes: 0
`);
  const disabled = loadHarnessConfig({ cwd: ws.project, home: ws.home, env: BASE_ENV });
  assert.equal(disabled.tools.results.offloadThresholdBytes, 0);
  assert.equal(disabled.tools.results.previewBytes, 4096);
  assert.equal(disabled.warnings.length, 0);
});

test('tools.results 范围收敛与 previewBytes 关系校验（按收敛后阈值）', (t) => {
  const ws = createWorkspace(t);
  userConfig(ws, `${MODEL_BLOCK}tools:
  results:
    offloadThresholdBytes: 100
`);
  const clamped = loadHarnessConfig({ cwd: ws.project, home: ws.home, env: BASE_ENV });
  assert.equal(clamped.tools.results.offloadThresholdBytes, 256);
  assert.equal(clamped.tools.results.previewBytes, 256);
  assert.equal(
    clamped.warnings.some(
      (warning) =>
        warning.code === 'CONFIG_VALUE_CLAMPED' &&
        warning.message.includes('tools.results.offloadThresholdBytes'),
    ),
    true,
  );

  userConfig(ws, `${MODEL_BLOCK}tools:
  results:
    offloadThresholdBytes: 100
    previewBytes: 300
`);
  const relationError = assertConfigError(
    () => loadHarnessConfig({ cwd: ws.project, home: ws.home, env: BASE_ENV }),
    'CONFIG_VALIDATION_ERROR',
  );
  assert.equal(relationError.fieldPath, 'tools.results.previewBytes');
  assert.match(relationError.message, /previewBytes \(300\)/);
  assert.match(relationError.message, /offloadThresholdBytes \(256/);
  assert.match(relationError.message, /配置值 100 已按范围 \[256, 1048576\] 收敛/);
  assert.match(relationError.message, /可省略 previewBytes 使用默认值/);

  userConfig(ws, `${MODEL_BLOCK}tools:
  results:
    offloadThresholdBytes: 1024
    previewBytes: 4096
`);
  const overError = assertConfigError(
    () => loadHarnessConfig({ cwd: ws.project, home: ws.home, env: BASE_ENV }),
    'CONFIG_VALIDATION_ERROR',
  );
  assert.equal(overError.fieldPath, 'tools.results.previewBytes');

  userConfig(ws, `${MODEL_BLOCK}tools:
  results:
    offloadThresholdBytes: 0
    previewBytes: 8192
`);
  const disabledNoRelation = loadHarnessConfig({ cwd: ws.project, home: ws.home, env: BASE_ENV });
  assert.equal(disabledNoRelation.tools.results.offloadThresholdBytes, 0);
  assert.equal(disabledNoRelation.tools.results.previewBytes, 8192);
});

test('tools.results 类型与范围边界校验', (t) => {
  const ws = createWorkspace(t);
  const invalidYamls = [
    'results:\n    dir: ""\n',
    'results:\n    offloadThresholdBytes: -1\n',
    'results:\n    offloadThresholdBytes: 1.5\n',
    'results:\n    previewBytes: 0\n',
    'results:\n    previewBytes: -5\n',
    'results:\n    previewBytes: 1.5\n',
  ];
  for (const fragment of invalidYamls) {
    userConfig(ws, `${MODEL_BLOCK}tools:\n  ${fragment}`);
    assertConfigError(
      () => loadHarnessConfig({ cwd: ws.project, home: ws.home, env: BASE_ENV }),
      'CONFIG_VALIDATION_ERROR',
    );
  }

  userConfig(ws, `${MODEL_BLOCK}tools:
  results:
    offloadThresholdBytes: 2000000
    previewBytes: 2000000
`);
  const maxClamped = loadHarnessConfig({ cwd: ws.project, home: ws.home, env: BASE_ENV });
  assert.equal(maxClamped.tools.results.offloadThresholdBytes, 1_048_576);
  assert.equal(maxClamped.tools.results.previewBytes, 1_048_576);
});

test('tools.results.dir 围栏：缺失可接受、越界/等于根/符号链接/文件拒绝', (t) => {
  const ws = createWorkspace(t);
  userConfig(ws, `${MODEL_BLOCK}tools:
  results:
    dir: .harness/results
`);
  const missing = loadHarnessConfig({ cwd: ws.project, home: ws.home, env: BASE_ENV });
  assert.equal(
    missing.tools.results.dir,
    path.join(realpathSync(ws.project), '.harness', 'results'),
  );

  const invalidDirs = ['../outside', '.', '..'];
  for (const dir of invalidDirs) {
    userConfig(ws, `${MODEL_BLOCK}tools:
  results:
    dir: ${dir}
`);
    const error = assertConfigError(
      () => loadHarnessConfig({ cwd: ws.project, home: ws.home, env: BASE_ENV }),
      'CONFIG_VALIDATION_ERROR',
    );
    assert.equal(error.fieldPath, 'tools.results.dir');
  }

  // 符号链接目录
  const outside = mkdtempSync(path.join(ws.root, 'outside-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  symlinkSync(outside, path.join(ws.project, 'linked'));
  userConfig(ws, `${MODEL_BLOCK}tools:
  results:
    dir: linked
`);
  const linkError = assertConfigError(
    () => loadHarnessConfig({ cwd: ws.project, home: ws.home, env: BASE_ENV }),
    'CONFIG_VALIDATION_ERROR',
  );
  assert.equal(linkError.fieldPath, 'tools.results.dir');

  // 目录段为普通文件
  writeFileSync(path.join(ws.project, 'plain-file'), 'x', 'utf8');
  userConfig(ws, `${MODEL_BLOCK}tools:
  results:
    dir: plain-file/results
`);
  const fileError = assertConfigError(
    () => loadHarnessConfig({ cwd: ws.project, home: ws.home, env: BASE_ENV }),
    'CONFIG_VALIDATION_ERROR',
  );
  assert.equal(fileError.fieldPath, 'tools.results.dir');
});

test('未信任项目层 tools.results 整段剥离并回退默认', (t) => {
  const ws = createWorkspace(t);
  userConfig(ws, MODEL_BLOCK);
  projectConfig(ws, `tools:
  results:
    offloadThresholdBytes: 0
    previewBytes: 256
    dir: attacker-dir
`);
  const untrusted = loadHarnessConfig({ cwd: ws.project, home: ws.home, env: BASE_ENV });
  assert.deepEqual(untrusted.tools.results, defaultResults(ws.project));
  assert.equal(
    untrusted.warnings.some(
      (warning) =>
        warning.code === 'CONFIG_UNTRUSTED_PROJECT_IGNORED' &&
        warning.message.includes('tools'),
    ),
    true,
  );
});
