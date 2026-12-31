import { strict as assert } from 'node:assert';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { ConfigError, loadHarnessConfig } from '../../src/config/index.ts';
import type { ConfigErrorCode } from '../../src/config/index.ts';
import { inspectMemoryPath } from '../../src/config/validate.ts';
import { memoryPathCases } from '../fixtures/memory-path-cases.ts';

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

function createWorkspace(t: TestContext): Workspace {
  const root = mkdtempSync(path.join(tmpdir(), 'harness-memory-config-test-'));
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

test('未配置 memory 时补齐默认值、默认目录与 projectRoot', (t) => {
  const ws = createWorkspace(t);
  userConfig(ws, MODEL_BLOCK);
  const config = loadHarnessConfig({ cwd: ws.project, home: ws.home, env: BASE_ENV });
  assert.equal(config.projectRoot, ws.project);
  assert.deepEqual(config.memory, {
    enabled: true,
    indexMaxBytes: 8_192,
    maxEntryBytes: 2_048,
    maxEntries: 200,
    recall: { limit: 8, maxBytes: 16_384 },
    user: { dir: path.join(ws.home, '.harness', 'memory') },
    project: {
      enabled: true,
      dir: path.join(realpathSync(ws.project), '.harness', 'memory'),
    },
  });
  assert.equal(config.warnings.length, 0);
});

test('memory YAML 归一化：字段解析、~ 与相对路径、profile 叠加', (t) => {
  const ws = createWorkspace(t);
  userConfig(
    ws,
    `${MODEL_BLOCK}memory:
  enabled: false
  indexMaxBytes: 4096
  maxEntryBytes: 1024
  maxEntries: 50
  recall:
    limit: 5
    maxBytes: 8192
  user:
    dir: ~/custom-memory
`,
  );
  projectConfig(
    ws,
    `memory:
  project:
    enabled: false
    dir: ./.memory-store
profiles:
  p1:
    model: main
    memory:
      maxEntries: 30
      recall:
        limit: 3
defaultProfile: p1
`,
  );
  const config = loadHarnessConfig({ cwd: ws.project, home: ws.home, env: BASE_ENV, trustProject: true });
  assert.equal(config.memory.enabled, false);
  assert.equal(config.memory.indexMaxBytes, 4096);
  assert.equal(config.memory.maxEntryBytes, 1024);
  assert.equal(config.memory.maxEntries, 30);
  assert.deepEqual(config.memory.recall, { limit: 3, maxBytes: 8192 });
  assert.equal(config.memory.user.dir, path.join(ws.home, 'custom-memory'));
  assert.equal(config.memory.project.enabled, false);
  assert.equal(
    config.memory.project.dir,
    path.join(realpathSync(ws.project), '.memory-store'),
  );
});

test('memory 未知键与类型错误报 ConfigError', (t) => {
  const ws = createWorkspace(t);
  userConfig(ws, `${MODEL_BLOCK}memory:
  unknownField: true
`);
  const unknown = assertConfigError(
    () => loadHarnessConfig({ cwd: ws.project, home: ws.home, env: BASE_ENV }),
    'CONFIG_UNKNOWN_KEY',
  );
  assert.ok(unknown.fieldPath === 'memory.unknownField');

  userConfig(ws, `${MODEL_BLOCK}memory:
  enabled: 'yes'
`);
  assertConfigError(
    () => loadHarnessConfig({ cwd: ws.project, home: ws.home, env: BASE_ENV }),
    'CONFIG_VALIDATION_ERROR',
  );

  userConfig(ws, `${MODEL_BLOCK}memory:
  maxEntries: 0
`);
  assertConfigError(
    () => loadHarnessConfig({ cwd: ws.project, home: ws.home, env: BASE_ENV }),
    'CONFIG_VALIDATION_ERROR',
  );
});

test('可信层 memory 数值超上限时截断并告警，达到上限不告警', (t) => {
  const ws = createWorkspace(t);
  userConfig(
    ws,
    `${MODEL_BLOCK}memory:
  indexMaxBytes: 999999
  maxEntryBytes: 999999
  maxEntries: 999999
  recall:
    limit: 99
    maxBytes: 999999
profiles:
  p1:
    model: main
    memory:
      maxEntries: 1001
defaultProfile: p1
`,
  );
  const config = loadHarnessConfig({ cwd: ws.project, home: ws.home, env: BASE_ENV });
  assert.equal(config.memory.indexMaxBytes, 32_768);
  assert.equal(config.memory.maxEntryBytes, 8_192);
  assert.equal(config.memory.maxEntries, 1_000);
  assert.deepEqual(config.memory.recall, { limit: 20, maxBytes: 65_536 });
  const clamped = config.warnings.filter((warning) => warning.code === 'CONFIG_VALUE_CLAMPED');
  assert.equal(clamped.length, 6);
  assert.ok(clamped.some((warning) => warning.message.includes('memory.recall.limit')));
  assert.ok(clamped.some((warning) => warning.message.includes('profiles.p1.memory.maxEntries')));

  userConfig(
    ws,
    `${MODEL_BLOCK}memory:
  indexMaxBytes: 32768
  maxEntryBytes: 8192
  maxEntries: 1000
  recall:
    limit: 20
    maxBytes: 65536
`,
  );
  const exact = loadHarnessConfig({ cwd: ws.project, home: ws.home, env: BASE_ENV });
  assert.equal(
    exact.warnings.filter((warning) => warning.code === 'CONFIG_VALUE_CLAMPED').length,
    0,
  );
});

test('未信任项目 / 本地层的 memory 与 profile 内 memory 整段忽略并告警', (t) => {
  const ws = createWorkspace(t);
  userConfig(ws, MODEL_BLOCK);
  projectConfig(
    ws,
    `memory:
  enabled: false
  maxEntries: 7
  project:
    enabled: false
profiles:
  p1:
    model: main
    memory:
      enabled: false
      maxEntries: 9
defaultProfile: p1
`,
  );
  const untrusted = loadHarnessConfig({ cwd: ws.project, home: ws.home, env: BASE_ENV });
  assert.equal(untrusted.memory.enabled, true);
  assert.equal(untrusted.memory.maxEntries, 200);
  assert.equal(untrusted.memory.project.enabled, true);
  assert.ok(
    untrusted.warnings.some(
      (warning) =>
        warning.code === 'CONFIG_UNTRUSTED_PROJECT_IGNORED' &&
        warning.message.includes('memory') &&
        !warning.message.includes('profiles.'),
    ),
  );
  assert.ok(
    untrusted.warnings.some(
      (warning) =>
        warning.code === 'CONFIG_UNTRUSTED_PROJECT_IGNORED' &&
        warning.message.includes('profiles.p1.memory'),
    ),
  );

  const trusted = loadHarnessConfig({
    cwd: ws.project,
    home: ws.home,
    env: BASE_ENV,
    trustProject: true,
  });
  assert.equal(trusted.memory.enabled, false);
  assert.equal(trusted.memory.maxEntries, 9);
  assert.equal(trusted.memory.project.enabled, false);
  assert.equal(trusted.warnings.length, 0);
});

test('未信任本地覆盖层 memory 同样整段忽略并告警', (t) => {
  const ws = createWorkspace(t);
  userConfig(ws, MODEL_BLOCK);
  localConfig(ws, `memory:
  enabled: false
`);
  const config = loadHarnessConfig({ cwd: ws.project, home: ws.home, env: BASE_ENV });
  assert.equal(config.memory.enabled, true);
  assert.ok(
    config.warnings.some(
      (warning) =>
        warning.code === 'CONFIG_UNTRUSTED_PROJECT_IGNORED' &&
        warning.message.includes('memory'),
    ),
  );
});

test('项目 / 本地层 memory.user.dir 无论是否受信任都被剥离并告警，且不丢用户层值', (t) => {
  const ws = createWorkspace(t);
  const userDir = path.join(ws.home, 'my-memory');
  userConfig(
    ws,
    `${MODEL_BLOCK}memory:
  user:
    dir: ${userDir}
`,
  );
  projectConfig(
    ws,
    `memory:
  user:
    dir: ${path.join(ws.project, 'hijack')}
profiles:
  p1:
    model: main
    memory:
      user:
        dir: ${path.join(ws.project, 'hijack-profile')}
defaultProfile: p1
`,
  );
  localConfig(
    ws,
    `memory:
  user:
    dir: ${path.join(ws.project, 'hijack-local')}
`,
  );
  const config = loadHarnessConfig({
    cwd: ws.project,
    home: ws.home,
    env: BASE_ENV,
    trustProject: true,
  });
  assert.equal(config.memory.user.dir, userDir);
  const restricted = config.warnings.filter(
    (warning) => warning.code === 'CONFIG_PROJECT_SCOPE_RESTRICTED',
  );
  assert.ok(restricted.some((warning) => warning.message.includes('memory.user.dir')));
  assert.ok(
    restricted.some((warning) => warning.message.includes('profiles.p1.memory.user.dir')),
  );
  assert.equal(
    restricted.filter((warning) => warning.message.includes('设置 memory.user.dir（')).length,
    2,
  );
  assert.ok(
    !config.warnings.some((warning) => warning.code === 'CONFIG_UNTRUSTED_PROJECT_IGNORED'),
  );
});

test('项目层仅设置 memory.user.dir 时清理空 user 对象并保留其他 memory 字段', (t) => {
  const ws = createWorkspace(t);
  userConfig(ws, MODEL_BLOCK);
  projectConfig(
    ws,
    `memory:
  maxEntries: 20
  user:
    dir: ${path.join(ws.project, 'hijack')}
`,
  );
  const config = loadHarnessConfig({
    cwd: ws.project,
    home: ws.home,
    env: BASE_ENV,
    trustProject: true,
  });
  assert.equal(config.memory.maxEntries, 20);
  assert.equal(config.memory.user.dir, path.join(ws.home, '.harness', 'memory'));
  assert.ok(
    config.warnings.some(
      (warning) =>
        warning.code === 'CONFIG_PROJECT_SCOPE_RESTRICTED' &&
        warning.message.includes('memory.user.dir'),
    ),
  );
});

test('memory.project.dir 越界、等于 projectRoot 或坏链接时回退默认并告警', (t) => {
  const ws = createWorkspace(t);
  const defaultProjectDir = path.join(ws.project, '.harness', 'memory');
  const cases: Array<{ name: string; dir: string; setup?: () => void }> = [
    { name: '越出 projectRoot', dir: '../outside-memory' },
    { name: '等于 projectRoot', dir: '.' },
    {
      name: '符号链接指向外部',
      dir: path.join(ws.project, 'escape-link'),
      setup: () => {
        const outside = path.join(ws.root, 'outside');
        mkdirSync(outside, { recursive: true });
        symlinkSync(outside, path.join(ws.project, 'escape-link'));
      },
    },
    {
      name: '坏链接',
      dir: path.join(ws.project, 'bad-link'),
      setup: () => {
        symlinkSync(path.join(ws.root, 'missing'), path.join(ws.project, 'bad-link'));
      },
    },
  ];
  for (const item of cases) {
    userConfig(ws, MODEL_BLOCK);
    projectConfig(
      ws,
      `memory:
  project:
    dir: ${item.dir}
`,
    );
    item.setup?.();
    const config = loadHarnessConfig({
      cwd: ws.project,
      home: ws.home,
      env: BASE_ENV,
      trustProject: true,
    });
    assert.equal(config.memory.project.dir, defaultProjectDir, item.name);
    assert.ok(
      config.warnings.some(
        (warning) =>
          warning.code === 'CONFIG_PROJECT_SCOPE_RESTRICTED' &&
          warning.message.includes('memory.project.dir'),
      ),
      item.name,
    );
    if (item.setup !== undefined) {
      unlinkSync(path.join(ws.project, item.name === '符号链接指向外部' ? 'escape-link' : 'bad-link'));
    }
  }
});

test('memory.user.dir 为坏链接或普通文件时回退默认并告警', (t) => {
  const ws = createWorkspace(t);
  const dangling = path.join(ws.root, 'user-dangling');
  symlinkSync(path.join(ws.root, 'not-exist'), dangling);
  userConfig(
    ws,
    `${MODEL_BLOCK}memory:
  user:
    dir: ${dangling}
`,
  );
  const danglingConfig = loadHarnessConfig({ cwd: ws.project, home: ws.home, env: BASE_ENV });
  assert.equal(danglingConfig.memory.user.dir, path.join(ws.home, '.harness', 'memory'));
  assert.ok(
    danglingConfig.warnings.some(
      (warning) =>
        warning.code === 'CONFIG_PROJECT_SCOPE_RESTRICTED' &&
        warning.message.includes('memory.user.dir'),
    ),
  );

  const filePath = path.join(ws.root, 'user-file');
  writeFileSync(filePath, 'x', 'utf8');
  userConfig(
    ws,
    `${MODEL_BLOCK}memory:
  user:
    dir: ${filePath}
`,
  );
  const fileConfig = loadHarnessConfig({ cwd: ws.project, home: ws.home, env: BASE_ENV });
  assert.equal(fileConfig.memory.user.dir, path.join(ws.home, '.harness', 'memory'));
  assert.ok(
    fileConfig.warnings.some(
      (warning) =>
        warning.code === 'CONFIG_PROJECT_SCOPE_RESTRICTED' &&
        warning.message.includes('memory.user.dir'),
    ),
  );
});

test('user 与 project 目录真实路径重合时禁用 project scope 并告警（home === projectRoot）', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'harness-memory-overlap-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const shared = path.join(root, 'repo');
  mkdirSync(path.join(shared, '.git'), { recursive: true });
  mkdirSync(path.join(shared, '.harness'), { recursive: true });
  writeFileSync(path.join(shared, '.harness', 'config.yaml'), MODEL_BLOCK, 'utf8');
  const config = loadHarnessConfig({ cwd: shared, home: shared, env: BASE_ENV });
  assert.equal(config.memory.project.enabled, false);
  assert.ok(
    config.warnings.some(
      (warning) =>
        warning.code === 'CONFIG_PROJECT_SCOPE_RESTRICTED' &&
        warning.message.includes('同一目录'),
    ),
  );
});

test('显式配置的 user / project 目录真实路径重合时禁用 project scope 并告警', (t) => {
  const ws = createWorkspace(t);
  const sharedDir = path.join(ws.project, 'shared-memory');
  mkdirSync(sharedDir, { recursive: true });
  userConfig(
    ws,
    `${MODEL_BLOCK}memory:
  user:
    dir: ${sharedDir}
`,
  );
  projectConfig(
    ws,
    `memory:
  project:
    dir: ${sharedDir}
`,
  );
  const config = loadHarnessConfig({
    cwd: ws.project,
    home: ws.home,
    env: BASE_ENV,
    trustProject: true,
  });
  assert.equal(config.memory.project.enabled, false);
  assert.ok(
    config.warnings.some(
      (warning) =>
        warning.code === 'CONFIG_PROJECT_SCOPE_RESTRICTED' &&
        warning.message.includes('同一目录'),
    ),
  );
});

test('显式 --config 层相对路径按 cwd 解析（与 projectRoot 不同时 project.dir 越界回退）', (t) => {
  const ws = createWorkspace(t);
  const configDir = path.join(ws.project, 'subdir');
  mkdirSync(configDir, { recursive: true });
  const configFile = writeFile(
    configDir,
    'config.yaml',
    `${MODEL_BLOCK}memory:
  user:
    dir: ./rel-user-memory
  project:
    dir: ../../rel-project-memory
`,
  );
  const config = loadHarnessConfig({
    cwd: configDir,
    home: ws.home,
    env: BASE_ENV,
    configPath: configFile,
    trustProject: true,
  });
  assert.equal(config.projectRoot, ws.project);
  assert.equal(config.memory.user.dir, path.join(configDir, 'rel-user-memory'));
  assert.equal(config.memory.project.dir, path.join(ws.project, '.harness', 'memory'));
  assert.ok(
    config.warnings.some(
      (warning) =>
        warning.code === 'CONFIG_PROJECT_SCOPE_RESTRICTED' &&
        warning.message.includes('memory.project.dir'),
    ),
  );
});

test('既有 resolveRealPath 行为未变：未信任项目 session.dir 越界仍回退默认', (t) => {
  const ws = createWorkspace(t);
  userConfig(ws, MODEL_BLOCK);
  projectConfig(
    ws,
    `session:
  storage: file
  dir: ../outside-sessions
`,
  );
  const config = loadHarnessConfig({ cwd: ws.project, home: ws.home, env: BASE_ENV });
  assert.equal(config.session.dir, path.join(ws.project, '.harness', 'sessions'));
  assert.ok(
    config.warnings.some(
      (warning) =>
        warning.code === 'CONFIG_UNTRUSTED_PROJECT_IGNORED' &&
        warning.message.includes('session.dir'),
    ),
  );
});

test('配置层 inspectMemoryPath 与共享 fixture 的三态判定一致', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'harness-memory-fixture-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const pathCase of memoryPathCases()) {
    const { target, expected } = pathCase.setup(root);
    assert.deepEqual(inspectMemoryPath(target), expected, pathCase.name);
  }
});

test('resolveMemory 对默认路径首次运行按 missing 前缀尾段得到可创建路径', (t) => {
  const ws = createWorkspace(t);
  userConfig(ws, MODEL_BLOCK);
  const config = loadHarnessConfig({ cwd: ws.project, home: ws.home, env: BASE_ENV });
  assert.equal(
    config.memory.project.dir,
    path.join(realpathSync(ws.project), '.harness', 'memory'),
  );
  assert.equal(config.memory.user.dir, path.join(ws.home, '.harness', 'memory'));
  assert.equal(config.memory.project.enabled, true);
  assert.equal(config.warnings.length, 0);
});
