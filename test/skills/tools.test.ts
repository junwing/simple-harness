import { strict as assert } from 'node:assert';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { ResolvedSkillsConfig } from '../../src/config/types.ts';
import { HarnessError } from '../../src/errors.ts';
import { SkillRegistry } from '../../src/skills/index.ts';
import { validateValue } from '../../src/tools/schema.ts';
import { isErrno } from '../../src/tools/builtin/workspace.ts';
import type { ToolDefinition } from '../../src/types.ts';

const HELLO_SCRIPT = `const result = {
  argv: process.argv.slice(2),
  cwd: process.cwd(),
  env: {
    secret: process.env.TEST_SECRET ?? null,
    pass: process.env.TEST_PASS ?? null,
    home: process.env.HOME ?? null,
    path: process.env.PATH ?? null,
  },
};
process.stdout.write(JSON.stringify(result));
`;

const CHILD_SCRIPT = `import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
writeFileSync(process.argv[2], String(process.pid));
writeFileSync(process.argv[3], String(child.pid));
setInterval(() => {}, 1000);
`;

const WAIT_SCRIPT = `setInterval(() => {}, 1000);
`;

interface Fixture {
  root: string;
  skillDir: string;
}

function createTempDir(t: TestContext): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'harness-skills-tools-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function createFixture(t: TestContext): Fixture {
  const root = createTempDir(t);
  const skillDir = path.join(root, 'demo');
  mkdirSync(path.join(skillDir, 'scripts'), { recursive: true });
  mkdirSync(path.join(skillDir, 'references'), { recursive: true });
  mkdirSync(path.join(skillDir, 'assets'), { recursive: true });
  mkdirSync(path.join(skillDir, 'extra'), { recursive: true });
  writeFileSync(
    path.join(skillDir, 'SKILL.md'),
    `---
name: demo
description: demo skill
license: MIT
compatibility: node
metadata:
  owner: tester
allowed-tools: read_file skill__read_file
---
这是正文第一行。
这是正文第二行。
`,
    'utf8',
  );
  writeFileSync(path.join(skillDir, 'references', 'guide.md'), 'line one\nline two\nline three\n', 'utf8');
  writeFileSync(path.join(skillDir, 'assets', 'logo.bin'), Buffer.from([0x89, 0x50, 0x00, 0x01]));
  writeFileSync(path.join(skillDir, 'notes.txt'), 'root note\n', 'utf8');
  writeFileSync(path.join(skillDir, 'scripts', 'hello.mjs'), HELLO_SCRIPT, 'utf8');
  writeFileSync(path.join(skillDir, 'scripts', 'hello.sh'), 'echo "sh:$1"\n', 'utf8');
  writeFileSync(path.join(skillDir, 'scripts', 'stdin.sh'), 'cat\necho done\n', 'utf8');
  writeFileSync(path.join(skillDir, 'scripts', 'fail.mjs'), 'process.exit(3);\n', 'utf8');
  writeFileSync(path.join(skillDir, 'scripts', 'sleep.mjs'), WAIT_SCRIPT, 'utf8');
  writeFileSync(path.join(skillDir, 'scripts', 'big.mjs'), 'process.stdout.write("x".repeat(5000));\n', 'utf8');
  writeFileSync(path.join(skillDir, 'scripts', 'child.mjs'), CHILD_SCRIPT, 'utf8');
  writeFileSync(path.join(skillDir, 'scripts', 'custom.task'), "process.stdout.write('custom-ok');\n", 'utf8');
  writeFileSync(path.join(skillDir, 'scripts', 'run.py'), 'print("py")\n', 'utf8');
  return { root, skillDir };
}

function baseConfig(overrides: Partial<ResolvedSkillsConfig> = {}): ResolvedSkillsConfig {
  return {
    dirs: [],
    enabled: [],
    disabled: [],
    untrustedDirs: [],
    indexMaxBytes: 16_384,
    scripts: {
      enabled: false,
      timeoutMs: 120_000,
      maxOutputBytes: 131_072,
      interpreters: {},
      envPassthrough: [],
    },
    files: {
      maxReadBytes: 262_144,
      defaultLimit: 1000,
    },
    ...overrides,
  };
}

async function loadTools(
  fixture: Fixture,
  overrides: Partial<ResolvedSkillsConfig> = {},
  env?: NodeJS.ProcessEnv,
): Promise<Map<string, ToolDefinition>> {
  const config = baseConfig({ ...overrides, dirs: [fixture.root] });
  const contributions = await new SkillRegistry({
    warn: () => {},
    ...(env !== undefined ? { env } : {}),
  }).load(config);
  return new Map(contributions.tools.map((tool) => [tool.name, tool]));
}

async function invoke(
  tools: Map<string, ToolDefinition>,
  name: string,
  input: unknown,
  signal?: AbortSignal,
): Promise<unknown> {
  const tool = tools.get(name);
  assert.ok(tool, `缺少工具 ${name}`);
  return await tool.execute(input, {
    sessionId: 's',
    callId: 'c',
    ...(signal !== undefined ? { signal } : {}),
  });
}

async function rejectCode(promise: Promise<unknown>, code: string): Promise<HarnessError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof HarnessError, `期望 HarnessError，实际为 ${String(error)}`);
    assert.equal(error.code, code);
    return error;
  }
  assert.fail(`期望抛出 ${code}`);
}

function parseStdoutJson(output: string): Record<string, unknown> {
  const match = /^exit_code: 0\nstdout:\n([\s\S]*)\nstderr:\n/.exec(output);
  assert.ok(match, `unexpected output: ${output}`);
  return JSON.parse(match[1] ?? '') as Record<string, unknown>;
}

async function waitForFile(filePath: string, timeoutMs = 3000): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const pid = Number(readFileSync(filePath, 'utf8').trim());
      if (Number.isInteger(pid) && pid > 0) {
        return pid;
      }
    } catch {
      // 文件尚未生成，继续轮询。
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail(`file was not created: ${filePath}`);
}

async function waitForProcessExit(pid: number, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if (isErrno(error, 'ESRCH')) {
        return;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail(`process ${pid} is still alive`);
}

test('skill__use 返回元数据、allowed-tools、资源清单与正文', async (t) => {
  const fixture = createFixture(t);
  const tools = await loadTools(fixture);
  assert.deepEqual([...tools.keys()], ['skill__use', 'skill__read_file', 'skill__run_script']);

  const output = (await invoke(tools, 'skill__use', { name: 'demo' })) as string;
  assert.equal(output.includes('# Skill: demo'), true);
  assert.equal(output.includes('description: demo skill'), true);
  assert.equal(output.includes('license: MIT'), true);
  assert.equal(output.includes('compatibility: node'), true);
  assert.equal(output.includes('metadata:\n  owner: tester'), true);
  assert.equal(
    output.includes('allowed-tools: read_file skill__read_file (experimental; not enforced by this harness)'),
    true,
  );
  assert.equal(output.includes('这是正文第一行。'), true);
  assert.equal(output.includes('- scripts/ (directory)'), true);
  assert.equal(output.includes('- extra/ (directory)'), true);
  assert.equal(output.includes('- notes.txt (file, 10 bytes)'), true);
  assert.equal(output.includes('- references/guide.md (file,'), true);
  assert.equal(output.includes('- assets/logo.bin (file, 4 bytes, binary)'), true);
  assert.equal(output.includes('- SKILL.md ('), false);

  await rejectCode(invoke(tools, 'skill__use', { name: 'missing' }), 'SKILL_NOT_FOUND');
});

test('skill__use 正文超过 files.maxReadBytes 时截断，提示的回读路径可用', async (t) => {
  const fixture = createFixture(t);
  const tools = await loadTools(fixture, {
    files: { maxReadBytes: 40, defaultLimit: 1000 },
  });
  const output = (await invoke(tools, 'skill__use', { name: 'demo' })) as string;
  assert.equal(output.includes('truncated at 40 bytes'), true);
  assert.equal(output.includes('skill__read_file'), true);
  assert.equal(output.includes('这是正文第二行。'), false);

  // SKILL.md 豁免单项大小上限：按提示用 offset/limit 回读必须成功而不是 SKILL_FILE_TOO_LARGE。
  const rest = (await invoke(tools, 'skill__read_file', {
    name: 'demo',
    path: 'SKILL.md',
    offset: 10,
    limit: 1,
  })) as string;
  assert.equal(rest.includes('    10\t这是正文第一行。'), true);
  assert.equal(rest.includes('next offset=11'), true);
});

test('skill__read_file 按行号返回并支持 offset/limit 与读取 SKILL.md 分段', async (t) => {
  const fixture = createFixture(t);
  const tools = await loadTools(fixture);
  const pad = (lineNo: number): string => String(lineNo).padStart(6);

  const full = (await invoke(tools, 'skill__read_file', {
    name: 'demo',
    path: 'references/guide.md',
  })) as string;
  assert.equal(
    full,
    `${pad(1)}\tline one\n${pad(2)}\tline two\n${pad(3)}\tline three\n`,
  );

  const partial = (await invoke(tools, 'skill__read_file', {
    name: 'demo',
    path: 'references/guide.md',
    offset: 2,
    limit: 1,
  })) as string;
  assert.equal(
    partial,
    `${pad(2)}\tline two\n[truncated: showing lines 2-2; next offset=3]`,
  );

  const skillMd = (await invoke(tools, 'skill__read_file', {
    name: 'demo',
    path: 'SKILL.md',
    offset: 1,
    limit: 2,
  })) as string;
  assert.equal(skillMd.startsWith(`${pad(1)}\t---\n${pad(2)}\tname: demo\n`), true);
  assert.equal(skillMd.includes('next offset=3'), true);
});

test('skill__read_file 拒绝缺失、目录、二进制、超限与路径逃逸', async (t) => {
  const fixture = createFixture(t);
  const tools = await loadTools(fixture);

  await rejectCode(
    invoke(tools, 'skill__read_file', { name: 'demo', path: 'no-such.md' }),
    'SKILL_FILE_NOT_FOUND',
  );
  await rejectCode(
    invoke(tools, 'skill__read_file', { name: 'demo', path: 'references' }),
    'SKILL_FILE_NOT_FOUND',
  );
  await rejectCode(
    invoke(tools, 'skill__read_file', { name: 'demo', path: 'assets/logo.bin' }),
    'SKILL_FILE_BINARY',
  );
  await rejectCode(
    invoke(tools, 'skill__read_file', { name: 'demo', path: '../escape.md' }),
    'SKILL_PATH_ESCAPE',
  );
  await rejectCode(
    invoke(tools, 'skill__read_file', {
      name: 'demo',
      path: path.join(fixture.skillDir, 'notes.txt'),
    }),
    'SKILL_PATH_ESCAPE',
  );

  const outsideFile = path.join(fixture.root, 'outside.txt');
  writeFileSync(outsideFile, 'secret\n', 'utf8');
  symlinkSync(outsideFile, path.join(fixture.skillDir, 'escape-link.md'));
  await rejectCode(
    invoke(tools, 'skill__read_file', { name: 'demo', path: 'escape-link.md' }),
    'SKILL_PATH_ESCAPE',
  );

  const siblingDir = path.join(fixture.root, 'demo-evil');
  mkdirSync(siblingDir, { recursive: true });
  writeFileSync(path.join(siblingDir, 'secret.txt'), 'secret\n', 'utf8');
  symlinkSync(
    path.join(siblingDir, 'secret.txt'),
    path.join(fixture.skillDir, 'sibling-link.txt'),
  );
  await rejectCode(
    invoke(tools, 'skill__read_file', { name: 'demo', path: 'sibling-link.txt' }),
    'SKILL_PATH_ESCAPE',
  );

  const smallTools = await loadTools(fixture, {
    files: { maxReadBytes: 10, defaultLimit: 1000 },
  });
  await rejectCode(
    invoke(smallTools, 'skill__read_file', {
      name: 'demo',
      path: 'references/guide.md',
    }),
    'SKILL_FILE_TOO_LARGE',
  );
});

test('skill__read_file 未传 limit 时使用 files.defaultLimit', async (t) => {
  const fixture = createFixture(t);
  const tools = await loadTools(fixture, {
    files: { maxReadBytes: 262_144, defaultLimit: 2 },
  });
  const output = (await invoke(tools, 'skill__read_file', {
    name: 'demo',
    path: 'references/guide.md',
  })) as string;
  assert.equal(
    output,
    '     1\tline one\n     2\tline two\n[truncated: showing lines 1-2; next offset=3]',
  );
});

test('skill__use 对超过 8 MB 的资源跳过 NUL 扫描并标注 binary 与 unscanned', async (t) => {
  const fixture = createFixture(t);
  const largeBytes = 8 * 1024 * 1024 + 1;
  writeFileSync(path.join(fixture.skillDir, 'assets', 'large.txt'), Buffer.alloc(largeBytes, 0x61));
  const tools = await loadTools(fixture);
  const output = (await invoke(tools, 'skill__use', { name: 'demo' })) as string;
  assert.equal(
    output.includes(`- assets/large.txt (file, ${largeBytes} bytes, binary, unscanned)`),
    true,
  );
});

test('skill__run_script 限制 args 数量与单项长度', async (t) => {
  const fixture = createFixture(t);
  const tools = await loadTools(fixture);
  const tool = tools.get('skill__run_script');
  assert.ok(tool);
  assert.equal(
    validateValue(tool.inputSchema, {
      name: 'demo',
      script: 'scripts/hello.mjs',
      args: new Array(65).fill('a'),
    }).valid,
    false,
  );
  assert.equal(
    validateValue(tool.inputSchema, {
      name: 'demo',
      script: 'scripts/hello.mjs',
      args: ['x'.repeat(4097)],
    }).valid,
    false,
  );
  assert.equal(
    validateValue(tool.inputSchema, {
      name: 'demo',
      script: 'scripts/hello.mjs',
      args: new Array(64).fill('a'),
    }).valid,
    true,
  );
});

test('skill__run_script 默认关闭，启用后按扩展名执行且不经 Shell 解释参数', async (t) => {
  const fixture = createFixture(t);
  const disabledTools = await loadTools(fixture);
  await rejectCode(
    invoke(disabledTools, 'skill__run_script', {
      name: 'demo',
      script: 'scripts/hello.mjs',
    }),
    'SKILL_SCRIPT_NOT_ALLOWED',
  );

  const env: NodeJS.ProcessEnv = {
    PATH: '/usr/bin:/bin',
    HOME: '/home/tester',
    TEST_SECRET: 'secret-value',
    TEST_PASS: 'pass-value',
  };
  const tools = await loadTools(
    fixture,
    {
      scripts: {
        enabled: true,
        timeoutMs: 5000,
        maxOutputBytes: 131_072,
        interpreters: {},
        envPassthrough: ['TEST_PASS'],
      },
    },
    env,
  );

  const args = ['a b', '; echo pwned', '$(echo pwned)', '`echo pwned`'];
  const output = (await invoke(tools, 'skill__run_script', {
    name: 'demo',
    script: 'scripts/hello.mjs',
    args,
  })) as string;
  const parsed = parseStdoutJson(output);
  assert.deepEqual(parsed.argv, args);
  assert.equal(parsed.cwd, realpathSync(fixture.skillDir));
  assert.deepEqual(parsed.env, {
    secret: null,
    pass: 'pass-value',
    home: '/home/tester',
    path: '/usr/bin:/bin',
  });

  const shOutput = (await invoke(tools, 'skill__run_script', {
    name: 'demo',
    script: 'scripts/hello.sh',
    args: ['hello'],
  })) as string;
  assert.equal(shOutput, 'exit_code: 0\nstdout:\nsh:hello\n\nstderr:\n(empty)');

  const stdinOutput = (await invoke(tools, 'skill__run_script', {
    name: 'demo',
    script: 'scripts/stdin.sh',
  })) as string;
  assert.equal(stdinOutput, 'exit_code: 0\nstdout:\ndone\n\nstderr:\n(empty)');
});

test('skill__run_script 支持登记解释器并拒绝未登记扩展名', async (t) => {
  const fixture = createFixture(t);
  const baseScripts = {
    enabled: true,
    timeoutMs: 5000,
    maxOutputBytes: 131_072,
    envPassthrough: [],
  };
  const unregisteredTools = await loadTools(fixture, {
    scripts: { ...baseScripts, interpreters: {} },
  });
  await rejectCode(
    invoke(unregisteredTools, 'skill__run_script', {
      name: 'demo',
      script: 'scripts/run.py',
    }),
    'SKILL_INTERPRETER_NOT_REGISTERED',
  );

  const registeredTools = await loadTools(fixture, {
    scripts: { ...baseScripts, interpreters: { '.task': process.execPath } },
  });
  const output = (await invoke(registeredTools, 'skill__run_script', {
    name: 'demo',
    script: 'scripts/custom.task',
  })) as string;
  assert.equal(output, 'exit_code: 0\nstdout:\ncustom-ok\nstderr:\n(empty)');
});

test('skill__run_script 处理非零退出、超时、输出截断与取消清理进程组', async (t) => {
  const fixture = createFixture(t);
  const tools = await loadTools(fixture, {
    scripts: {
      enabled: true,
      timeoutMs: 200,
      maxOutputBytes: 200,
      interpreters: {},
      envPassthrough: [],
    },
  });

  const failed = await rejectCode(
    invoke(tools, 'skill__run_script', { name: 'demo', script: 'scripts/fail.mjs' }),
    'SKILL_SCRIPT_FAILED',
  );
  assert.equal(failed.message.includes('exit code 3'), true);
  assert.equal(failed.message.includes('stdout:'), true);

  const timedOut = await rejectCode(
    invoke(tools, 'skill__run_script', {
      name: 'demo',
      script: 'scripts/sleep.mjs',
      timeoutMs: 5000,
    }),
    'SKILL_SCRIPT_FAILED',
  );
  assert.equal(timedOut.message.includes('timed out after 200 ms'), true);

  const bigOutput = (await invoke(tools, 'skill__run_script', {
    name: 'demo',
    script: 'scripts/big.mjs',
  })) as string;
  assert.equal(bigOutput.includes('[stdout truncated: omitted'), true);
  assert.equal(bigOutput.length < 1000, true);

  const pidFile = path.join(fixture.root, 'main.pid');
  const childPidFile = path.join(fixture.root, 'child.pid');
  const controller = new AbortController();
  const pending = invoke(
    tools,
    'skill__run_script',
    {
      name: 'demo',
      script: 'scripts/child.mjs',
      args: [pidFile, childPidFile],
    },
    controller.signal,
  );
  const mainPid = await waitForFile(pidFile);
  const childPid = await waitForFile(childPidFile);
  controller.abort();
  await assert.rejects(pending, (error: unknown) => {
    return (
      typeof error === 'object' &&
      error !== null &&
      'name' in error &&
      (error as { name?: unknown }).name === 'AbortError'
    );
  });
  await waitForProcessExit(mainPid);
  await waitForProcessExit(childPid);
});

test('skill__run_script 仅允许 scripts/ 下的相对脚本路径', async (t) => {
  const fixture = createFixture(t);
  const tools = await loadTools(fixture, {
    scripts: {
      enabled: true,
      timeoutMs: 5000,
      maxOutputBytes: 131_072,
      interpreters: {},
      envPassthrough: [],
    },
  });

  await rejectCode(
    invoke(tools, 'skill__run_script', { name: 'demo', script: '../escape.mjs' }),
    'SKILL_PATH_ESCAPE',
  );
  await rejectCode(
    invoke(tools, 'skill__run_script', {
      name: 'demo',
      script: path.join(fixture.skillDir, 'scripts', 'hello.mjs'),
    }),
    'SKILL_PATH_ESCAPE',
  );
  await rejectCode(
    invoke(tools, 'skill__run_script', { name: 'demo', script: 'notes.txt' }),
    'SKILL_PATH_ESCAPE',
  );
  await rejectCode(
    invoke(tools, 'skill__run_script', { name: 'demo', script: 'scripts/missing.mjs' }),
    'SKILL_SCRIPT_NOT_FOUND',
  );

  symlinkSync(
    path.join(fixture.skillDir, 'references', 'guide.md'),
    path.join(fixture.skillDir, 'scripts', 'linked.mjs'),
  );
  await rejectCode(
    invoke(tools, 'skill__run_script', { name: 'demo', script: 'scripts/linked.mjs' }),
    'SKILL_PATH_ESCAPE',
  );
});
