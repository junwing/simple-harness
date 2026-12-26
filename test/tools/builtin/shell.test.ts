import { strict as assert } from 'node:assert';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { HarnessError } from '../../../src/errors.ts';
import { createShellTool } from '../../../src/tools/builtin/shell.ts';
import type { ShellToolOptions } from '../../../src/tools/builtin/shell.ts';
import { createWorkspaceContext, isErrno } from '../../../src/tools/builtin/workspace.ts';
import type { WorkspaceContext } from '../../../src/tools/builtin/workspace.ts';
import type { ToolContext, ToolDefinition } from '../../../src/types.ts';

async function makeTempDir(t: { after(fn: () => void | Promise<void>): void }): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'harness-shell-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function createTool(
  t: { after(fn: () => void | Promise<void>): void },
  overrides: Partial<ShellToolOptions> = {},
): Promise<{ dir: string; workspace: WorkspaceContext; tool: ToolDefinition }> {
  const dir = await makeTempDir(t);
  const workspace = await createWorkspaceContext(dir);
  const tool = createShellTool(workspace, {
    timeoutMs: 10_000,
    maxOutputBytes: 131_072,
    inheritEnv: false,
    ...overrides,
  });
  return { dir, workspace, tool };
}

function createContext(signal?: AbortSignal): ToolContext {
  return signal === undefined
    ? { sessionId: 'test-session', callId: 'test-call' }
    : { sessionId: 'test-session', callId: 'test-call', signal };
}

async function invoke(tool: ToolDefinition, input: unknown, context: ToolContext): Promise<string> {
  return (await tool.execute(input, context)) as string;
}

async function rejectWithHarnessError(
  promise: Promise<unknown>,
  code: string,
): Promise<HarnessError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof HarnessError, `expected HarnessError, got ${String(error)}`);
    assert.equal(error.code, code);
    return error;
  }
  assert.fail(`expected rejection with code ${code}`);
}

function isAbortError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    (error as { name?: unknown }).name === 'AbortError'
  );
}

async function waitForProcessExit(pid: number, timeoutMs = 2000): Promise<void> {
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

async function waitForPidFile(filePath: string, timeoutMs = 3000): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const content = await readFile(filePath, 'utf8');
      const pid = Number(content.trim());
      if (Number.isInteger(pid) && pid > 0) {
        return pid;
      }
    } catch {
      // 子进程尚未写出 pid 文件，继续轮询。
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail(`pid file was not created: ${filePath}`);
}

test('run_shell：成功命令按固定格式返回退出码与输出', async (t) => {
  const { tool } = await createTool(t);
  assert.equal(tool.name, 'run_shell');

  const output = await invoke(tool, 
    {
      command: `node -e "process.stdout.write('hello-out'); process.stderr.write('hello-err')"`,
    },
    createContext(),
  );
  assert.equal(output, 'exit_code: 0\nstdout:\nhello-out\nstderr:\nhello-err');

  const empty = await invoke(tool, 
    { command: `node -e "process.exit(0)"` },
    createContext(),
  );
  assert.equal(empty, 'exit_code: 0\nstdout:\n(empty)\nstderr:\n(empty)');
});

test('run_shell：非零退出抛 TOOL_SHELL_FAILED 且消息包含输出', async (t) => {
  const { tool } = await createTool(t);
  const error = await rejectWithHarnessError(
    invoke(tool, 
      {
        command: `node -e "process.stdout.write('fail-out'); process.stderr.write('fail-err'); process.exit(3)"`,
      },
      createContext(),
    ),
    'TOOL_SHELL_FAILED',
  );
  assert.ok(error.message.includes('exit code 3'));
  assert.ok(error.message.includes('fail-out'));
  assert.ok(error.message.includes('fail-err'));
});

test('run_shell：超时终止进程并抛 TOOL_SHELL_TIMEOUT', async (t) => {
  const { tool } = await createTool(t, { timeoutMs: 200 });
  const started = Date.now();
  const error = await rejectWithHarnessError(
    invoke(tool, 
      {
        command: `node -e "console.log('pid=' + process.pid); process.stdout.write('before-timeout'); setTimeout(() => {}, 10000)"`,
      },
      createContext(),
    ),
    'TOOL_SHELL_TIMEOUT',
  );
  assert.ok(Date.now() - started < 5000);
  assert.ok(error.message.includes('200 ms'));
  assert.ok(error.message.includes('before-timeout'));

  const match = /pid=(\d+)/.exec(error.message);
  assert.ok(match !== null, 'expected child pid in timeout output');
  await waitForProcessExit(Number(match[1]));
});

test('run_shell：AbortSignal 取消终止进程组并抛 AbortError', async (t) => {
  const { dir, tool } = await createTool(t, { timeoutMs: 10_000 });
  const controller = new AbortController();
  const promise = invoke(tool, 
    {
      command: `node -e "process.getBuiltinModule('node:fs').writeFileSync('child.pid', String(process.pid)); setTimeout(() => {}, 10000)"`,
    },
    createContext(controller.signal),
  );

  const pid = await waitForPidFile(path.join(dir, 'child.pid'));
  controller.abort();
  await assert.rejects(promise, (error: unknown) => {
    assert.equal(isAbortError(error), true);
    assert.equal(error instanceof HarnessError, false);
    return true;
  });
  await waitForProcessExit(pid);
});

/** 构造一个派生 detached 后代并让其继承 stdio 的命令，用于验证管道被持有时的结算。 */
function escapedDescendantCommand(): string {
  return `node -e "const {spawn}=require('node:child_process'); const fs=require('node:fs'); const p=spawn(process.execPath,['-e','setTimeout(()=>{},10000)'],{detached:true,stdio:'inherit'}); p.unref(); fs.writeFileSync('escaped.pid', String(p.pid)); console.log('started'); setTimeout(()=>{}, 10000)"`;
}

async function killEscapedDescendant(dir: string): Promise<void> {
  try {
    const pid = Number((await readFile(path.join(dir, 'escaped.pid'), 'utf8')).trim());
    if (Number.isInteger(pid) && pid > 0) {
      process.kill(pid, 'SIGKILL');
    }
  } catch {
    // 后代未创建或已退出时无需清理。
  }
}

test('run_shell：后代进程逃出进程组并持有管道时超时仍能结算', { skip: process.platform === 'win32' }, async (t) => {
  const { dir, tool } = await createTool(t, { timeoutMs: 800 });
  t.after(() => killEscapedDescendant(dir));
  const started = Date.now();
  const error = await rejectWithHarnessError(
    invoke(tool, { command: escapedDescendantCommand() }, createContext()),
    'TOOL_SHELL_TIMEOUT',
  );
  assert.ok(Date.now() - started < 5000);
  assert.ok(error.message.includes('started'));
});

test('run_shell：后代进程逃出进程组并持有管道时取消仍能结算', { skip: process.platform === 'win32' }, async (t) => {
  const { dir, tool } = await createTool(t, { timeoutMs: 10_000 });
  t.after(() => killEscapedDescendant(dir));
  const controller = new AbortController();
  const started = Date.now();
  const promise = invoke(tool, { command: escapedDescendantCommand() }, createContext(controller.signal));
  await waitForPidFile(path.join(dir, 'escaped.pid'));
  controller.abort();
  await assert.rejects(promise, (error: unknown) => isAbortError(error));
  assert.ok(Date.now() - started < 5000);
});

test('run_shell：已取消的信号不会启动命令', async (t) => {
  const { dir, tool } = await createTool(t);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    invoke(tool, 
      {
        command: `node -e "process.getBuiltinModule('node:fs').writeFileSync('should-not-exist.txt', 'x')"`,
      },
      createContext(controller.signal),
    ),
    (error: unknown) => {
      assert.equal(isAbortError(error), true);
      return true;
    },
  );
  await assert.rejects(readFile(path.join(dir, 'should-not-exist.txt'), 'utf8'), (error: unknown) => {
    assert.equal(isErrno(error, 'ENOENT'), true);
    return true;
  });
});

test('run_shell：cwd 默认工作区根目录并支持相对路径与围栏校验', async (t) => {
  const { dir, workspace, tool } = await createTool(t);
  await mkdir(path.join(dir, 'sub'));
  await writeFile(path.join(dir, 'file.txt'), 'x');

  const rootOutput = await invoke(tool, 
    { command: `node -e "process.stdout.write(process.cwd())"` },
    createContext(),
  );
  assert.ok(rootOutput.includes(workspace.root));

  const subOutput = await invoke(tool, 
    { command: `node -e "process.stdout.write(process.cwd())"`, cwd: 'sub' },
    createContext(),
  );
  assert.ok(subOutput.includes(path.join(workspace.root, 'sub')));

  await rejectWithHarnessError(
    invoke(tool, { command: `node -e ""`, cwd: '..' }, createContext()),
    'TOOL_PATH_OUTSIDE_WORKSPACE',
  );
  await rejectWithHarnessError(
    invoke(tool, { command: `node -e ""`, cwd: 'missing' }, createContext()),
    'TOOL_NOT_FOUND',
  );
  await rejectWithHarnessError(
    invoke(tool, { command: `node -e ""`, cwd: 'file.txt' }, createContext()),
    'TOOL_NOT_DIRECTORY',
  );
});

test('run_shell：默认仅透传环境变量白名单', async (t) => {
  const dir = await makeTempDir(t);
  const workspace = await createWorkspaceContext(dir);
  const injectedEnv: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HARNESS_API_KEY: 'secret-api-key',
    LC_TEST: 'lc-value',
  };
  const tool = createShellTool(workspace, {
    timeoutMs: 10_000,
    maxOutputBytes: 131_072,
    inheritEnv: false,
    env: injectedEnv,
  });

  const output = await invoke(tool, 
    {
      command: `node -e "process.stdout.write('KEY:' + (process.env.HARNESS_API_KEY ?? '') + '|PATH:' + (process.env.PATH ?? '') + '|LC:' + (process.env.LC_TEST ?? ''))"`,
    },
    createContext(),
  );
  assert.ok(output.includes(`KEY:|PATH:${process.env.PATH ?? ''}|LC:lc-value`));
});

test('run_shell：inheritEnv 为 true 时继承完整环境变量', async (t) => {
  const dir = await makeTempDir(t);
  const workspace = await createWorkspaceContext(dir);
  const tool = createShellTool(workspace, {
    timeoutMs: 10_000,
    maxOutputBytes: 131_072,
    inheritEnv: true,
    env: {
      PATH: process.env.PATH,
      HARNESS_API_KEY: 'secret-api-key',
    },
  });

  const output = await invoke(tool, 
    { command: `node -e "process.stdout.write(process.env.HARNESS_API_KEY ?? '')"` },
    createContext(),
  );
  assert.ok(output.includes('secret-api-key'));
});

test('run_shell：输出超限时保留头尾并标注省略字节数', async (t) => {
  const { tool } = await createTool(t, { maxOutputBytes: 64 });
  const output = await invoke(tool, 
    {
      command: `node -e "process.stdout.write('HEAD' + 'x'.repeat(1000) + 'TAIL'); process.stderr.write('ERR'.repeat(100))"`,
    },
    createContext(),
  );

  // 每个流预算 32 字节：头 16 字节 + 尾 16 字节。
  assert.ok(output.includes('[stdout truncated: omitted 976 bytes]'));
  assert.ok(output.includes('[stderr truncated: omitted 268 bytes]'));
  assert.ok(output.includes('HEADxxxxxxxxxxxx'));
  assert.ok(output.includes('xxxxxxxxxxxxTAIL'));
  assert.ok(output.length < 400);

  const unicode = await invoke(tool, 
    {
      command: `node -e "process.stdout.write('\\u4f60\\u597d\\u4e16\\u754c'.repeat(50))"`,
    },
    createContext(),
  );
  assert.ok(unicode.includes('[stdout truncated: omitted'));
  // 头尾切点需对齐 UTF-8 字符边界，不能产生替换字符。
  assert.equal(unicode.includes('\uFFFD'), false);
  assert.ok(unicode.includes('你好世界'));
});

test('run_shell：同组后台子进程的输出在退出后仍被等待', { skip: process.platform === 'win32' }, async (t) => {
  const { tool } = await createTool(t, { timeoutMs: 10_000 });
  const started = Date.now();
  const output = await invoke(tool, 
    { command: `{ echo bg-start; sleep 0.4; echo bg-end; } & echo main` },
    createContext(),
  );

  assert.ok(output.includes('exit_code: 0'));
  assert.ok(output.includes('main'));
  assert.ok(output.includes('bg-start'));
  assert.ok(output.includes('bg-end'));
  assert.ok(Date.now() - started >= 300);
  assert.equal(output.includes('remaining output was discarded'), false);
});

test('run_shell：同组后台子进程超时后终止进程组且不会静默返回', { skip: process.platform === 'win32' }, async (t) => {
  const { dir, tool } = await createTool(t, { timeoutMs: 500 });
  const started = Date.now();
  const error = await rejectWithHarnessError(
    invoke(tool, { command: `sleep 10 & echo $! > bg.pid; echo main` }, createContext()),
    'TOOL_SHELL_TIMEOUT',
  );

  assert.ok(Date.now() - started < 5000);
  assert.ok(error.message.includes('main'));
  const pid = await waitForPidFile(path.join(dir, 'bg.pid'));
  await waitForProcessExit(pid);
});

test('run_shell：同组后台进程关闭 stdio 后立即返回并追加残留提示', { skip: process.platform === 'win32' }, async (t) => {
  const { dir, tool } = await createTool(t, { timeoutMs: 10_000 });
  t.after(async () => {
    try {
      const content = await readFile(path.join(dir, 'bg.pid'), 'utf8');
      const pid = Number(content.trim());
      if (Number.isInteger(pid) && pid > 0) process.kill(pid, 'SIGKILL');
    } catch {
      // 后台进程未启动或已退出时无需清理。
    }
  });
  const started = Date.now();
  const output = await invoke(tool, 
    { command: `sleep 10 >/dev/null 2>&1 & echo $! > bg.pid; echo main` },
    createContext(),
  );

  assert.ok(Date.now() - started < 2000);
  assert.ok(output.includes('exit_code: 0'));
  assert.ok(output.includes('stdout:\nmain'));
  assert.ok(output.includes('note: process group still has running process(es)'));
  const pid = await waitForPidFile(path.join(dir, 'bg.pid'));
  process.kill(pid, 0);
});

test('run_shell：SHELL 为非 POSIX shell 时回退 /bin/sh', { skip: process.platform === 'win32' }, async (t) => {
  const { tool } = await createTool(t, {
    env: { PATH: process.env.PATH, SHELL: '/nonexistent/csh' },
    inheritEnv: false,
  });

  const output = await invoke(tool, { command: `x=1; echo $x` }, createContext());
  assert.ok(output.includes('exit_code: 0'));
  assert.ok(output.includes('stdout:\n1'));
});

test('run_shell：输入 timeoutMs 受配置上限钳制', async (t) => {
  const { tool } = await createTool(t, { timeoutMs: 150 });
  const started = Date.now();
  const clamped = await rejectWithHarnessError(
    invoke(tool, 
      {
        command: `node -e "setTimeout(() => {}, 10000)"`,
        timeoutMs: 60_000,
      },
      createContext(),
    ),
    'TOOL_SHELL_TIMEOUT',
  );
  assert.ok(clamped.message.includes('150 ms'));
  assert.ok(Date.now() - started < 5000);

  const { tool: generousTool } = await createTool(t, { timeoutMs: 10_000 });
  const tighter = await rejectWithHarnessError(
    invoke(generousTool, 
      {
        command: `node -e "setTimeout(() => {}, 10000)"`,
        timeoutMs: 120,
      },
      createContext(),
    ),
    'TOOL_SHELL_TIMEOUT',
  );
  assert.ok(tighter.message.includes('120 ms'));
});

test('run_shell：Shell 无法启动时抛 TOOL_SHELL_FAILED', async (t) => {
  const dir = await makeTempDir(t);
  const workspace = await createWorkspaceContext(dir);
  const missingShell = path.join(dir, process.platform === 'win32' ? 'no-such-shell' : 'sh');
  const tool = createShellTool(workspace, {
    timeoutMs: 5_000,
    maxOutputBytes: 131_072,
    inheritEnv: false,
    env: {
      PATH: process.env.PATH,
      SHELL: missingShell,
      ComSpec: missingShell,
    },
  });

  await rejectWithHarnessError(
    invoke(tool, { command: `node -e ""` }, createContext()),
    'TOOL_SHELL_FAILED',
  );
});
