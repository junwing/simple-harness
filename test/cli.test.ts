import { strict as assert } from 'node:assert';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Agent } from '../src/agent.ts';
import {
  buildReplHints,
  composeMessages,
  createCursorExitHandler,
  displayWidth,
  escapeControlChars,
  formatCharCount,
  formatDuration,
  loadConfig,
  maskSensitiveText,
  parseCliArgs,
  runRepl,
  shouldEnableStatusLine,
  streamTurn,
  summarizeToolInput,
  summarizeToolResult,
  truncateByChars,
  truncateByWidth,
} from '../src/cli.ts';
import type { CliWriters, TextWriter } from '../src/cli.ts';
import { HarnessError } from '../src/errors.ts';
import { InMemorySession } from '../src/session/index.ts';
import type { AgentEvent, ToolCall, ToolResult } from '../src/types.ts';

const workspace = fileURLToPath(new URL('..', import.meta.url));
const cliPath = fileURLToPath(new URL('../src/cli.ts', import.meta.url));

interface WritersOptions {
  stderrTTY?: boolean;
  columns?: number;
}

interface WriterEvent {
  stream: 'stdout' | 'stderr';
  chunk: string;
}

function createWriters(options: WritersOptions = {}): {
  writers: CliWriters;
  out: string[];
  err: string[];
  events: WriterEvent[];
} {
  const out: string[] = [];
  const err: string[] = [];
  const events: WriterEvent[] = [];
  const stdout: TextWriter = {
    write: (chunk) => {
      out.push(chunk);
      events.push({ stream: 'stdout', chunk });
      return true;
    },
  };
  const stderr: TextWriter = {
    write: (chunk) => {
      err.push(chunk);
      events.push({ stream: 'stderr', chunk });
      return true;
    },
    ...(options.stderrTTY === true ? { isTTY: true } : {}),
    ...(options.columns !== undefined ? { columns: options.columns } : {}),
  };
  return { writers: { stdout, stderr }, out, err, events };
}

async function* lines(...items: string[]): AsyncGenerator<string> {
  yield* items;
}

function createEventAgent(events: AgentEvent[]): Agent {
  return {
    session: new InMemorySession('test'),
    async *run() {
      for (const event of events) {
        yield event;
      }
    },
  };
}

function toolCall(id: string, name: string, input: Record<string, unknown> = {}): ToolCall {
  return { id, name, input };
}

function toolResult(callId: string, content: string, isError = false): ToolResult {
  return { callId, content, isError };
}

function createDeferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function createGatedEventAgent(
  before: AgentEvent[],
  gate: Promise<void>,
  after: AgentEvent[],
): { agent: Agent; started: Promise<void> } {
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  const agent: Agent = {
    session: new InMemorySession('test'),
    async *run() {
      for (const event of before) {
        yield event;
      }
      markStarted();
      await gate;
      for (const event of after) {
        yield event;
      }
    },
  };
  return { agent, started };
}

function createGatedFailureAgent(
  before: AgentEvent[],
  gate: Promise<void>,
  failure: unknown,
): { agent: Agent; started: Promise<void> } {
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  const agent: Agent = {
    session: new InMemorySession('test'),
    async *run() {
      for (const event of before) {
        yield event;
      }
      markStarted();
      await gate;
      throw failure;
    },
  };
  return { agent, started };
}

interface FakeTimersOptions {
  onClear?: (handle: unknown) => void;
}

function createFakeTimers(options: FakeTimersOptions = {}) {
  let nextHandle = 1;
  const active = new Map<unknown, () => void>();
  const delays: number[] = [];
  const cleared: unknown[] = [];
  const setInterval = (callback: () => void, ms: number): unknown => {
    const handle = nextHandle;
    nextHandle += 1;
    active.set(handle, callback);
    delays.push(ms);
    return handle;
  };
  const clearInterval = (handle: unknown): void => {
    cleared.push(handle);
    active.delete(handle);
    options.onClear?.(handle);
  };
  const tick = (): void => {
    for (const callback of [...active.values()]) {
      callback();
    }
  };
  return {
    setInterval,
    clearInterval,
    tick,
    delays,
    cleared,
    activeCount: () => active.size,
  };
}

const TTY_ENV: NodeJS.ProcessEnv = { TERM: 'xterm-256color' };

function ttyTurnOptions(
  clock: () => number,
  timers: ReturnType<typeof createFakeTimers>,
  env: NodeJS.ProcessEnv = TTY_ENV,
) {
  return {
    clock,
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval,
    env,
  };
}

function hasLoneSurrogate(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

test('loadConfig 读取并去除环境变量两侧空白', () => {
  const config = loadConfig({
    HARNESS_BASE_URL: ' https://example.test/v1 ',
    HARNESS_API_KEY: ' secret ',
    HARNESS_MODEL: ' test-model ',
  });

  assert.deepEqual(config, {
    baseUrl: 'https://example.test/v1',
    apiKey: 'secret',
    model: 'test-model',
  });
});

test('loadConfig 缺少必要环境变量时抛出 HarnessError 并列出变量名', () => {
  assert.throws(
    () => loadConfig({ HARNESS_API_KEY: 'key', HARNESS_MODEL: '  ' }),
    (error: unknown) => {
      assert.ok(error instanceof HarnessError);
      assert.equal(error.code, 'CLI_CONFIG_MISSING');
      assert.match(error.message, /HARNESS_BASE_URL/);
      assert.match(error.message, /HARNESS_MODEL/);
      assert.equal(error.message.includes('HARNESS_API_KEY'), false);
      return true;
    },
  );
});

test('streamTurn 把文本写到 stdout，把工具与状态写到 stderr', async () => {
  const call = toolCall('c1', 'add', { a: 1, b: 2 });
  const agent = createEventAgent([
    { type: 'run_start', runId: 'r1' },
    { type: 'step_start', step: 1 },
    { type: 'text_delta', text: '你好' },
    { type: 'tool_start', call },
    { type: 'tool_end', call, result: toolResult('c1', '3') },
    { type: 'step_end', step: 1 },
    { type: 'run_end', reason: 'max_steps' },
  ]);
  const { writers, out, err } = createWriters();

  await streamTurn(agent, 'hi', writers, undefined, { clock: () => 0 });

  assert.equal(out.join(''), '你好\n');
  assert.equal(
    err.join(''),
    [
      '── Step 1 ──',
      '[1] add 完成 0.00s',
      '    a=1 b=2',
      '    → 3',
      '[agent] 已达到最大步数，提前停止',
      '',
    ].join('\n'),
  );
});

test('streamTurn 在 read_file 调用块中展示路径', async () => {
  const call = toolCall('c1', 'read_file', { path: 'README.md' });
  const agent = createEventAgent([
    { type: 'tool_start', call },
    { type: 'tool_end', call, result: toolResult('c1', 'ok') },
    { type: 'run_end', reason: 'completed' },
  ]);
  const { writers, err } = createWriters();

  await streamTurn(agent, '读文件', writers, undefined, { clock: () => 0 });

  assert.equal(
    err.join(''),
    ['[1] read_file 完成 0.00s', '    path=README.md', '    → ok', ''].join('\n'),
  );
});

test('streamTurn 清洗工具名、参数、结果中的换行、控制字符与敏感信息', async () => {
  const readCall = toolCall('c1', 'read_file', { path: 'bad\n[log]\x1b[31m' });
  const fakeNameCall = toolCall('c2', 'evil\n[tool] fake 完成', { password: 'p@ss' });
  const agent = createEventAgent([
    { type: 'tool_start', call: readCall },
    { type: 'tool_end', call: readCall, result: toolResult('c1', 'ok\nmore') },
    { type: 'tool_start', call: fakeNameCall },
    { type: 'tool_end', call: fakeNameCall, result: toolResult('c2', 'Bearer xyz') },
    { type: 'run_end', reason: 'completed' },
  ]);
  const { writers, err } = createWriters();

  await streamTurn(agent, '读文件', writers, undefined, { clock: () => 0 });

  const log = err.join('');
  assert.equal(
    log,
    [
      '[1] read_file 完成 0.00s',
      '    path=bad\\u000a[log]\\u001b[31m',
      '    → ok',
      '[2] evil\\u000a[tool] fake 完成 完成 0.00s',
      '    password=***',
      '    → Bearer ***',
      '',
    ].join('\n'),
  );
  assert.equal(log.includes('\x1b'), false);
  assert.equal(log.includes('\n[tool] fake'), false);
  assert.equal(log.split('\n').filter((line) => line !== '').length, 6);
  assert.match(log, /\\u000a/);
  assert.match(log, /\\u001b/);
});

test('streamTurn 捕获运行错误：输出到 stderr 且为已输出文本补换行', async () => {
  const agent: Agent = {
    session: new InMemorySession('test'),
    async *run() {
      yield { type: 'run_start', runId: 'r1' };
      yield { type: 'text_delta', text: '部分' };
      throw new Error('网络错误');
    },
  };
  const { writers, out, err, events } = createWriters();

  await streamTurn(agent, 'hi', writers);

  assert.equal(out.join(''), '部分\n');
  assert.match(err.join(''), /\[error\] 网络错误/);
  assert.deepEqual(events, [
    { stream: 'stdout', chunk: '部分' },
    { stream: 'stdout', chunk: '\n' },
    { stream: 'stderr', chunk: '[error] 网络错误\n' },
  ]);
});

test('max_steps 提示前先为未换行的 stdout 文本补换行', async () => {
  const agent = createEventAgent([
    { type: 'text_delta', text: '正在处理' },
    { type: 'run_end', reason: 'max_steps' },
  ]);
  const { writers, out, err, events } = createWriters();

  await streamTurn(agent, 'hi', writers, undefined, { clock: () => 0 });

  assert.equal(out.join(''), '正在处理\n');
  assert.equal(err.join(''), '[agent] 已达到最大步数，提前停止\n');
  assert.deepEqual(events, [
    { stream: 'stdout', chunk: '正在处理' },
    { stream: 'stdout', chunk: '\n' },
    { stream: 'stderr', chunk: '[agent] 已达到最大步数，提前停止\n' },
  ]);
});

test('工具失败输出到 stderr，无文本时 stdout 不追加换行', async () => {
  const call = toolCall('c1', 'boom');
  const agent = createEventAgent([
    { type: 'run_start', runId: 'r1' },
    { type: 'tool_start', call },
    { type: 'tool_end', call, result: toolResult('c1', '炸了', true) },
    { type: 'run_end', reason: 'completed' },
  ]);
  const { writers, out, err } = createWriters();

  await streamTurn(agent, 'hi', writers, undefined, { clock: () => 0 });

  assert.equal(out.join(''), '');
  assert.equal(
    err.join(''),
    ['[1] boom 失败 0.00s', '    （无参数）', '    ! 炸了', ''].join('\n'),
  );
});

test('runRepl 处理 /clear、/exit，跳过空行并继续执行后续输入', async () => {
  const session = new InMemorySession('s');
  session.append({ role: 'user', content: [{ type: 'text', text: '旧消息' }] });
  const calls: string[] = [];
  const agent: Agent = {
    session,
    async *run(input) {
      calls.push(`${input}:${session.messages.length}`);
      yield { type: 'text_delta', text: `回应:${input}` };
      yield { type: 'run_end', reason: 'completed' };
    },
  };
  const { writers, out, err } = createWriters();

  await runRepl(agent, writers, lines('   ', '/clear', 'hi', '/exit', 'after'));

  assert.deepEqual(calls, ['hi:0']);
  assert.equal(out.join(''), '回应:hi\n');
  assert.match(err.join(''), /会话已清空/);
});

test('runRepl 在单轮失败后继续读取下一条输入', async () => {
  const calls: string[] = [];
  const agent: Agent = {
    session: new InMemorySession('s'),
    async *run(input) {
      calls.push(input);
      if (input === 'boom') {
        throw new Error('失败一次');
      }
      yield { type: 'text_delta', text: `ok:${input}` };
      yield { type: 'run_end', reason: 'completed' };
    },
  };
  const { writers, out, err } = createWriters();

  await runRepl(agent, writers, lines('boom', 'next'));

  assert.deepEqual(calls, ['boom', 'next']);
  assert.match(err.join(''), /\[error\] 失败一次/);
  assert.equal(out.join(''), 'ok:next\n');
});

test('composeMessages 把行尾反斜杠的连续行合并为一条多行消息', async () => {
  const messages: string[] = [];
  for await (const message of composeMessages(
    lines('第一行\\', '  第二行\\', '第三行\\  ', '  第四行', '/exit'),
  )) {
    messages.push(message);
  }

  assert.deepEqual(messages, ['第一行\n  第二行\n第三行\n  第四行', '/exit']);
});

test('composeMessages 支持成对反斜杠转义，仅奇数个结尾反斜杠触发续行', async () => {
  const messages: string[] = [];
  for await (const message of composeMessages(
    lines('C:\\path\\\\', 'keep\\\\\\', 'next', '/exit'),
  )) {
    messages.push(message);
  }

  assert.deepEqual(messages, ['C:\\path\\', 'keep\\\nnext', '/exit']);
});

test('composeMessages 在输入流结束时提交未完成的续行内容', async () => {
  const messages: string[] = [];
  for await (const message of composeMessages(lines('只有续行\\', '没有结尾'))) {
    messages.push(message);
  }

  assert.deepEqual(messages, ['只有续行\n没有结尾']);
});

test('composeMessages 保留续行消息首行缩进', async () => {
  const messages: string[] = [];
  for await (const message of composeMessages(
    lines('  第一行\\', '    第二行\\', '  第三行', '   ', '/exit'),
  )) {
    messages.push(message);
  }

  assert.deepEqual(messages, ['  第一行\n    第二行\n  第三行', '/exit']);
});

test('composeMessages 关闭续行时逐行发送，行尾反斜杠不合并', async () => {
  const messages: string[] = [];
  for await (const message of composeMessages(
    lines('C:\\path\\', 'next', '   ', '  hi  '),
    { continuation: false },
  )) {
    messages.push(message);
  }

  assert.deepEqual(messages, ['C:\\path\\', 'next', 'hi']);
});

test('runRepl 支持续行输入并把多行内容作为单条消息发送', async () => {
  const calls: string[] = [];
  const agent: Agent = {
    session: new InMemorySession('s'),
    async *run(input) {
      calls.push(input);
      yield { type: 'text_delta', text: `收到:${input}` };
      yield { type: 'run_end', reason: 'completed' };
    },
  };
  const { writers, out } = createWriters();

  await runRepl(agent, writers, lines('第一行\\', '  第二行', '/exit'));

  assert.deepEqual(calls, ['第一行\n  第二行']);
  assert.equal(out.join(''), '收到:第一行\n  第二行\n');
});

test('runRepl 关闭续行时管道输入逐行发送', async () => {
  const calls: string[] = [];
  const agent: Agent = {
    session: new InMemorySession('s'),
    async *run(input) {
      calls.push(input);
      yield { type: 'run_end', reason: 'completed' };
    },
  };
  const { writers } = createWriters();

  await runRepl(agent, writers, lines('trail\\', 'next', '/exit'), { continuation: false });

  assert.deepEqual(calls, ['trail\\', 'next']);
});

test('parseCliArgs 解析 --config / --profile / --model / --session 与 help', () => {
  assert.deepEqual(parseCliArgs([]), { help: false });
  assert.deepEqual(parseCliArgs(['--config', 'a.yaml', '--profile', 'code', '--model', 'm2', '--session', 's1']), {
    help: false,
    config: 'a.yaml',
    profile: 'code',
    model: 'm2',
    session: 's1',
  });
  assert.deepEqual(parseCliArgs(['--profile=code']), { help: false, profile: 'code' });
  assert.deepEqual(parseCliArgs(['-h']), { help: true });
  assert.deepEqual(parseCliArgs(['--help']), { help: true });
  assert.deepEqual(parseCliArgs(['--trust-project']), { help: false, trustProject: true });
});

test('parseCliArgs 拒绝未知参数、位置参数与空值', () => {
  for (const argv of [['--unknown'], ['prompt'], ['--profile', '  '], ['--model='], ['--session', ' ']]) {
    assert.throws(
      () => parseCliArgs(argv),
      (error: unknown) => error instanceof HarnessError && error.code === 'CLI_ARGS_INVALID',
    );
  }
});

function cleanEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('HARNESS_')) {
      delete env[key];
    }
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete env[key];
    } else {
      env[key] = value;
    }
  }
  return env;
}

function runCli(
  args: string[],
  options: { input?: string; env?: NodeJS.ProcessEnv; cwd?: string } = {},
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      cwd: options.cwd ?? workspace,
      env: cleanEnv(options.env),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(options.input ?? '');
  });
}

function createCliWorkspace(t: TestContext): { project: string; home: string } {
  const root = mkdtempSync(path.join(tmpdir(), 'harness-cli-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, 'project');
  const home = path.join(root, 'home');
  mkdirSync(path.join(project, '.git'), { recursive: true });
  mkdirSync(path.join(home, '.harness'), { recursive: true });
  return { project, home };
}

test('CLI --help 输出用法并以 0 退出', async () => {
  const result = await runCli(['--help']);

  assert.equal(result.code, 0);
  assert.match(result.stdout, /用法：harness/);
  assert.match(result.stdout, /--profile/);
  assert.equal(result.stderr, '');
});

test('CLI 参数错误时输出用法并以退出码 1 结束', async () => {
  const result = await runCli(['--nope']);

  assert.equal(result.code, 1);
  assert.match(result.stderr, /命令行参数解析失败/);
  assert.match(result.stderr, /用法：harness/);
});

test('CLI 通过 --config 与 --profile 加载配置并进入 REPL', async (t) => {
  const ws = createCliWorkspace(t);
  const configPath = path.join(ws.project, '.harness', 'config.yaml');
  mkdirSync(path.dirname(configPath), { recursive: true });
  writeFileSync(
    configPath,
    `defaultProfile: main
models:
  m1:
    type: openai-compatible
    baseUrl: https://example.test/v1
    model: cheap-model
    apiKeyEnv: TEST_API_KEY
profiles:
  main:
    model: m1
`,
    'utf8',
  );

  const result = await runCli(['--config', configPath, '--profile', 'main'], {
    cwd: ws.project,
    input: '/exit\n',
    env: { TEST_API_KEY: 'secret' },
  });

  assert.equal(result.code, 0);
  assert.match(result.stderr, /模型：cheap-model，profile：main/);
  assert.equal(result.stdout, '');
});

test('CLI 无配置文件时沿用 HARNESS_* 环境变量运行', async (t) => {
  const ws = createCliWorkspace(t);
  const result = await runCli([], {
    cwd: ws.project,
    input: '/exit\n',
    env: {
      HOME: ws.home,
      HARNESS_BASE_URL: 'https://env.example.test/v1',
      HARNESS_API_KEY: 'env-key',
      HARNESS_MODEL: 'env-model',
    },
  });

  assert.equal(result.code, 0);
  assert.match(result.stderr, /模型：env-model/);
});

test('CLI --session 续接指定文件会话并回显会话 id', async (t) => {
  const ws = createCliWorkspace(t);
  const configPath = path.join(ws.project, '.harness', 'config.local.yaml');
  mkdirSync(path.dirname(configPath), { recursive: true });
  writeFileSync(
    configPath,
    `models:
  m1:
    type: openai-compatible
    baseUrl: https://example.test/v1
    model: resume-model
    apiKeyEnv: TEST_API_KEY
model: m1
session:
  storage: file
  dir: .harness/sessions
`,
    'utf8',
  );

  const result = await runCli(['--config', configPath, '--session', 'resume-me'], {
    cwd: ws.project,
    input: '/exit\n',
    env: { HOME: ws.home, TEST_API_KEY: 'test-key' },
  });

  assert.equal(result.code, 0);
  assert.match(result.stderr, /会话：resume-me/);
  assert.equal(existsSync(path.join(ws.project, '.harness', 'sessions', 'resume-me.jsonl')), true);
});

test('CLI --session 在 memory 存储下报错而非静默新建', async (t) => {
  const ws = createCliWorkspace(t);
  const configPath = path.join(ws.project, '.harness', 'config.yaml');
  mkdirSync(path.dirname(configPath), { recursive: true });
  writeFileSync(
    configPath,
    `model: m1
models:
  m1:
    type: openai-compatible
    baseUrl: https://example.test/v1
    model: memory-model
    apiKeyEnv: TEST_API_KEY
session:
  storage: memory
`,
    'utf8',
  );

  const result = await runCli(['--config', configPath, '--session', 'memory-session'], {
    cwd: ws.project,
    input: '/exit\n',
    env: { TEST_API_KEY: 'test-key' },
  });

  assert.equal(result.code, 1);
  assert.match(result.stderr, /--session/);
  assert.match(result.stderr, /session\.storage/);
});

test('streamTurn 将 AbortSignal 传给 agent 并把取消渲染为错误信息', async () => {
  let receivedSignal: AbortSignal | undefined;
  const agent: Agent = {
    session: new InMemorySession('test'),
    async *run(_input, options) {
      receivedSignal = options?.signal;
      yield { type: 'run_start', runId: 'r1' };
      yield { type: 'text_delta', text: '部分' };
      throw new DOMException('The operation was aborted', 'AbortError');
    },
  };
  const { writers, out, err } = createWriters();
  const controller = new AbortController();

  await streamTurn(agent, 'hi', writers, controller.signal);

  assert.equal(receivedSignal, controller.signal);
  assert.equal(out.join(''), '部分\n');
  assert.match(err.join(''), /\[error\] 操作已取消/);
});

test('streamTurn run_shell 成功：多行命令、结果首行与耗时', async () => {
  const call = toolCall('c1', 'run_shell', {
    command: ['python3 scripts/search.py \\', '--book "专注的真相"'].join('\n'),
    timeoutMs: 5000,
  });
  let now = 0;
  const agent: Agent = {
    session: new InMemorySession('test'),
    async *run() {
      yield { type: 'step_start', step: 1 };
      yield { type: 'tool_start', call };
      now = 1200;
      yield {
        type: 'tool_end',
        call,
        result: toolResult('c1', '命中 12 条划线，已写入 /tmp/notes.json\n第二行'),
      };
      yield { type: 'step_end', step: 1 };
      yield { type: 'run_end', reason: 'completed' };
    },
  };
  const { writers, out, err } = createWriters();

  await streamTurn(agent, 'hi', writers, undefined, { clock: () => now });

  assert.equal(out.join(''), '');
  assert.equal(
    err.join(''),
    [
      '── Step 1 ──',
      '[1] run_shell 完成 1.2s',
      '    $ python3 scripts/search.py \\',
      '      --book "专注的真相"',
      '    → 命中 12 条划线，已写入 /tmp/notes.json',
      '',
    ].join('\n'),
  );
});

test('streamTurn run_shell 失败：展示前 3 行与 ! 前缀', async () => {
  const call = toolCall('c1', 'run_shell', { command: 'curl http://127.0.0.1:9/notes' });
  let now = 0;
  const agent: Agent = {
    session: new InMemorySession('test'),
    async *run() {
      yield { type: 'step_start', step: 1 };
      yield { type: 'tool_start', call };
      now = 800;
      yield {
        type: 'tool_end',
        call,
        result: toolResult(
          'c1',
          [
            'Shell command failed (exit code 7)',
            'curl: (7) Failed to connect to 127.0.0.1 port 9',
            'third line',
            'fourth line',
          ].join('\n'),
          true,
        ),
      };
      yield { type: 'run_end', reason: 'completed' };
    },
  };
  const { writers, err } = createWriters();

  await streamTurn(agent, 'hi', writers, undefined, { clock: () => now });

  const logLines = err.join('').split('\n');
  assert.deepEqual(logLines.slice(0, 5), [
    '── Step 1 ──',
    '[1] run_shell 失败 0.80s',
    '    $ curl http://127.0.0.1:9/notes',
    '    ! Shell command failed (exit code 7)',
    '      curl: (7) Failed to connect to 127.0.0.1 port 9',
  ]);
  assert.match(logLines[5] ?? '', /^      third line…（已省略 \d+ 字符）$/);
  assert.equal(logLines.includes('      fourth line'), false);
  assert.equal(logLines.length, 7);
  assert.equal(
    summarizeToolResult('run_shell', {
      callId: 'c',
      content: 'Shell command failed (exit code 7)\nline2\nline3',
      isError: true,
    }),
    'Shell command failed (exit code 7)\nline2\nline3',
  );
});

test('read_file 参数与结果摘要：行号范围、截断标记、空文件', async () => {
  const call = toolCall('c1', 'read_file', { path: 'README.md', offset: 1, limit: 80 });
  const agent = createEventAgent([
    { type: 'step_start', step: 1 },
    { type: 'tool_start', call },
    {
      type: 'tool_end',
      call,
      result: toolResult('c1', '     1\talpha\n     2\tbeta\n     3\tgamma\n'),
    },
    { type: 'step_end', step: 1 },
    { type: 'run_end', reason: 'completed' },
  ]);
  const { writers, err } = createWriters();

  await streamTurn(agent, 'hi', writers, undefined, { clock: () => 0 });

  assert.equal(
    err.join(''),
    [
      '── Step 1 ──',
      '[1] read_file 完成 0.00s',
      '    path=README.md offset=1 limit=80',
      '    → 第 1–3 行',
      '',
    ].join('\n'),
  );
  assert.equal(summarizeToolInput('read_file', { path: 'README.md' }), 'path=README.md');
  assert.equal(
    summarizeToolInput('read_file', { path: 'a', offset: 0, limit: 10 }),
    'path=a offset=0 limit=10',
  );
  assert.equal(
    summarizeToolResult('read_file', {
      callId: 'c',
      content: '     1\talpha\n     2\tbeta\n[truncated: maxReadBytes=100]\n',
      isError: false,
    }),
    '第 1–2 行（已截断）',
  );
  assert.equal(
    summarizeToolResult('read_file', {
      callId: 'c',
      content: '[truncated: maxReadBytes=10]',
      isError: false,
    }),
    '无内容（已截断）',
  );
  assert.equal(
    summarizeToolResult('read_file', { callId: 'c', content: '', isError: false }),
    '空文件（0 行）',
  );
  assert.equal(
    summarizeToolResult('read_file', {
      callId: 'c',
      content: '     5\tonly',
      isError: false,
    }),
    '第 5 行',
  );
  assert.equal(
    summarizeToolResult('read_file', {
      callId: 'c',
      content: 'plain text\nsecond',
      isError: false,
    }),
    'plain text',
  );
});

test('write_file / edit_file / delete_file 参数与 JSON 结果摘要', () => {
  assert.equal(
    summarizeToolInput('write_file', {
      path: 'a.txt',
      content: 'line1\nline2\nline3',
      overwrite: true,
    }),
    'path=a.txt content=3 行/17 字节 overwrite=true',
  );
  assert.equal(
    summarizeToolInput('write_file', { path: 'a.txt', content: 'x\ny' }),
    'path=a.txt content=2 行/3 字节',
  );
  assert.equal(
    summarizeToolResult('write_file', {
      callId: 'c',
      content: '{"path":"a.txt","bytes":12,"lines":3,"created":true}',
      isError: false,
    }),
    '新建并写入 3 行（12 字节）',
  );
  assert.equal(
    summarizeToolResult('write_file', {
      callId: 'c',
      content: '{"path":"a.txt","bytes":12,"lines":3,"created":false}',
      isError: false,
    }),
    '写入 3 行（12 字节）',
  );
  assert.equal(
    summarizeToolResult('write_file', {
      callId: 'c',
      content: 'not json\nsecond',
      isError: false,
    }),
    'not json',
  );
  assert.equal(
    summarizeToolInput('edit_file', {
      path: 'a.ts',
      oldString: '\n\nold line\nmore',
      newString: 'new',
      replaceAll: true,
    }),
    'path=a.ts oldString="old line" newString="new" replaceAll=true',
  );
  assert.equal(
    summarizeToolResult('edit_file', {
      callId: 'c',
      content: '{"path":"a.ts","replacements":2,"lines":[3,7],"diff":"..."}',
      isError: false,
    }),
    '替换 2 处（第 3、7 行）',
  );
  assert.equal(
    summarizeToolResult('edit_file', {
      callId: 'c',
      content: '{"path":"a.ts","replacements":2,"lines":[3],"diff":"..."}',
      isError: false,
    }),
    '替换 2 处（第 3 行）',
  );
  assert.equal(
    summarizeToolResult('edit_file', {
      callId: 'c',
      content: '{"path":"a.ts","replacements":5,"lines":[1,2,3,4,5],"diff":"..."}',
      isError: false,
    }),
    '替换 5 处（第 1、2、3 行）…（共 5 行）',
  );
  assert.equal(
    summarizeToolResult('edit_file', {
      callId: 'c',
      content: '{"path":"a.ts","replacements":0,"lines":[]}',
      isError: false,
    }),
    '替换 0 处',
  );
  assert.equal(summarizeToolInput('delete_file', { path: 'a.txt' }), 'path=a.txt');
  assert.equal(
    summarizeToolResult('delete_file', {
      callId: 'c',
      content: '{"path":"a.txt","deleted":true}',
      isError: false,
    }),
    '已删除 a.txt',
  );
});

test('skill 工具参数与结果摘要', () => {
  assert.equal(summarizeToolInput('skill__use', { name: 'weread' }), 'name=weread');
  assert.equal(
    summarizeToolResult('skill__use', {
      callId: 'c',
      content: '# Skill: weread\n\nbody',
      isError: false,
    }),
    '# Skill: weread',
  );
  assert.equal(
    summarizeToolInput('skill__read_file', {
      name: 'weread',
      path: 'SKILL.md',
      offset: 1,
      limit: 80,
    }),
    'name=weread path=SKILL.md offset=1 limit=80',
  );
  assert.equal(
    summarizeToolResult('skill__read_file', {
      callId: 'c',
      content: '    10\tfoo\n    11\tbar\n    12\tbaz',
      isError: false,
    }),
    '第 10–12 行',
  );
  assert.equal(
    summarizeToolInput('skill__run_script', {
      name: 'weread',
      script: 'search.py',
      args: { book: '专注的真相' },
      timeoutMs: 5000,
    }),
    '$ weread/search.py args={"book":"专注的真相"}',
  );
  assert.equal(
    summarizeToolResult('skill__run_script', {
      callId: 'c',
      content: 'done\nmore',
      isError: false,
    }),
    'done',
  );
});

test('MCP 与未知工具通用键值摘要、截断与无参数', () => {
  assert.equal(
    summarizeToolInput('mcp__server__tool', { z: { a: 1 }, a: 'x', b: undefined }),
    'a=x z={"a":1}',
  );
  assert.equal(
    summarizeToolResult('mcp__server__tool', {
      callId: 'c',
      content: 'first line\nsecond',
      isError: false,
    }),
    'first line',
  );
  assert.equal(summarizeToolInput('unknown_tool', {}), '（无参数）');
  assert.equal(summarizeToolInput('unknown_tool', { b: undefined }), '（无参数）');
  const truncated = summarizeToolInput('unknown_tool', { data: 'a'.repeat(250) });
  assert.equal(truncated, `data=${'a'.repeat(195)}…（已省略 55 字符）`);
  assert.equal(Array.from(truncated.replace(/…（已省略 \d+ 字符）$/, '')).length, 200);
});

test('空结果展示（无输出）', async () => {
  assert.equal(
    summarizeToolResult('run_shell', { callId: 'c', content: '', isError: false }),
    '（无输出）',
  );
  assert.equal(
    summarizeToolResult('mcp__server__tool', {
      callId: 'c',
      content: '  \n\t',
      isError: false,
    }),
    '（无输出）',
  );

  const call = toolCall('c1', 'run_shell', { command: 'true' });
  const agent = createEventAgent([
    { type: 'tool_start', call },
    { type: 'tool_end', call, result: toolResult('c1', '') },
    { type: 'run_end', reason: 'completed' },
  ]);
  const { writers, err } = createWriters();
  await streamTurn(agent, 'hi', writers, undefined, { clock: () => 0 });
  assert.equal(
    err.join(''),
    ['[1] run_shell 完成 0.00s', '    $ true', '    → （无输出）', ''].join('\n'),
  );
});

test('streamTurn 纯文本 step 不输出 step 头', async () => {
  const agent = createEventAgent([
    { type: 'run_start', runId: 'r1' },
    { type: 'step_start', step: 1 },
    { type: 'text_delta', text: '纯文本' },
    { type: 'step_end', step: 1 },
    { type: 'run_end', reason: 'completed' },
  ]);
  const { writers, out, err } = createWriters();

  await streamTurn(agent, 'hi', writers);

  assert.equal(out.join(''), '纯文本\n');
  assert.equal(err.join(''), '');
});

test('streamTurn 多 step 序号重置与空行分隔', async () => {
  const first = toolCall('c1', 'a');
  const second = toolCall('c2', 'b');
  const agent = createEventAgent([
    { type: 'step_start', step: 1 },
    { type: 'tool_start', call: first },
    { type: 'tool_end', call: first, result: toolResult('c1', 'ok') },
    { type: 'step_end', step: 1 },
    { type: 'step_start', step: 2 },
    { type: 'tool_start', call: second },
    { type: 'tool_end', call: second, result: toolResult('c2', 'ok') },
    { type: 'step_end', step: 2 },
    { type: 'run_end', reason: 'completed' },
  ]);
  const { writers, err } = createWriters();

  await streamTurn(agent, 'hi', writers, undefined, { clock: () => 0 });

  assert.equal(
    err.join(''),
    [
      '── Step 1 ──',
      '[1] a 完成 0.00s',
      '    （无参数）',
      '    → ok',
      '',
      '── Step 2 ──',
      '[1] b 完成 0.00s',
      '    （无参数）',
      '    → ok',
      '',
    ].join('\n'),
  );
});

test('streamTurn 缺失 step_start 时不输出 step 头且序号连续', async () => {
  const first = toolCall('c1', 'a');
  const second = toolCall('c2', 'b');
  const agent = createEventAgent([
    { type: 'tool_start', call: first },
    { type: 'tool_end', call: first, result: toolResult('c1', 'ok') },
    { type: 'tool_start', call: second },
    { type: 'tool_end', call: second, result: toolResult('c2', 'ok') },
    { type: 'run_end', reason: 'completed' },
  ]);
  const { writers, err } = createWriters();

  await streamTurn(agent, 'hi', writers, undefined, { clock: () => 0 });

  const log = err.join('');
  assert.equal(log.includes('── Step'), false);
  assert.equal(
    log,
    [
      '[1] a 完成 0.00s',
      '    （无参数）',
      '    → ok',
      '[2] b 完成 0.00s',
      '    （无参数）',
      '    → ok',
      '',
    ].join('\n'),
  );
});

test('streamTurn 缺失 step_end 在下一个 step_start 或 run_end 时收尾', async () => {
  const first = toolCall('c1', 'a');
  const second = toolCall('c2', 'b');
  const agent = createEventAgent([
    { type: 'step_start', step: 1 },
    { type: 'tool_start', call: first },
    { type: 'tool_end', call: first, result: toolResult('c1', 'ok') },
    { type: 'step_start', step: 2 },
    { type: 'tool_start', call: second },
    { type: 'tool_end', call: second, result: toolResult('c2', 'ok') },
    { type: 'run_end', reason: 'completed' },
  ]);
  const firstRun = createWriters();
  await streamTurn(agent, 'hi', firstRun.writers, undefined, { clock: () => 0 });
  assert.equal(
    firstRun.err.join(''),
    [
      '── Step 1 ──',
      '[1] a 完成 0.00s',
      '    （无参数）',
      '    → ok',
      '',
      '── Step 2 ──',
      '[1] b 完成 0.00s',
      '    （无参数）',
      '    → ok',
      '',
    ].join('\n'),
  );

  const third = toolCall('c3', 'c');
  const maxAgent = createEventAgent([
    { type: 'step_start', step: 3 },
    { type: 'tool_start', call: third },
    { type: 'tool_end', call: third, result: toolResult('c3', 'ok') },
    { type: 'run_end', reason: 'max_steps' },
  ]);
  const maxRun = createWriters();
  await streamTurn(maxAgent, 'hi', maxRun.writers, undefined, { clock: () => 0 });
  assert.equal(
    maxRun.err.join(''),
    [
      '── Step 3 ──',
      '[1] c 完成 0.00s',
      '    （无参数）',
      '    → ok',
      '[agent] 已达到最大步数，提前停止',
      '',
    ].join('\n'),
  );
});

test('streamTurn 缺失配对 tool_start 时输出调用块并省略耗时', async () => {
  const call = toolCall('c1', 'read_file', { path: 'README.md' });
  const agent = createEventAgent([
    { type: 'step_start', step: 2 },
    { type: 'tool_end', call, result: toolResult('c1', '     1\ta') },
    { type: 'run_end', reason: 'completed' },
  ]);
  const { writers, err } = createWriters();

  await streamTurn(agent, 'hi', writers, undefined, { clock: () => 0 });

  assert.equal(
    err.join(''),
    ['── Step 2 ──', '[1] read_file 完成', '    path=README.md', '    → 第 1 行', ''].join('\n'),
  );

  const noStepAgent = createEventAgent([
    { type: 'tool_end', call, result: toolResult('c1', 'ok') },
    { type: 'run_end', reason: 'completed' },
  ]);
  const noStepRun = createWriters();
  await streamTurn(noStepAgent, 'hi', noStepRun.writers, undefined, { clock: () => 0 });
  assert.equal(
    noStepRun.err.join(''),
    ['[1] read_file 完成', '    path=README.md', '    → ok', ''].join('\n'),
  );
});

test('formatDuration 耗时档位与异常输入', () => {
  assert.equal(formatDuration(0), '0.00s');
  assert.equal(formatDuration(30), '0.03s');
  assert.equal(formatDuration(999), '1.00s');
  assert.equal(formatDuration(1000), '1.0s');
  assert.equal(formatDuration(1200), '1.2s');
  assert.equal(formatDuration(59950), '60.0s');
  assert.equal(formatDuration(60000), '1m00s');
  assert.equal(formatDuration(65000), '1m05s');
  assert.equal(formatDuration(119999), '1m59s');
  assert.equal(formatDuration(-1), '0.00s');
  assert.equal(formatDuration(NaN), '0.00s');
  assert.equal(formatDuration(Infinity), '0.00s');
  assert.equal(formatDuration(-Infinity), '0.00s');
});

test('streamTurn 输出流约定与 pendingLineBreak', async () => {
  const call = toolCall('c1', 'read_file', { path: 'a.txt' });

  {
    const agent = createEventAgent([
      { type: 'step_start', step: 1 },
      { type: 'text_delta', text: '你好' },
      { type: 'text_delta', text: '' },
      { type: 'tool_start', call },
      { type: 'tool_end', call, result: toolResult('c1', 'ok') },
      { type: 'step_end', step: 1 },
      { type: 'run_end', reason: 'completed' },
    ]);
    const { writers, out, err } = createWriters();
    await streamTurn(agent, 'hi', writers, undefined, { clock: () => 0 });
    assert.equal(out.join(''), '你好\n');
    assert.deepEqual(out, ['你好', '\n']);
    assert.equal(out.join('').includes('\x1b'), false);
    assert.equal(out.join('').includes('\r'), false);
    assert.equal(err.join('').startsWith('── Step 1 ──\n'), true);
    assert.equal(err.join('').includes('你好'), false);
    assert.equal(out.join('').includes('[1]'), false);
  }

  {
    const agent = createEventAgent([
      { type: 'step_start', step: 1 },
      { type: 'text_delta', text: '你好\n' },
      { type: 'tool_start', call },
      { type: 'tool_end', call, result: toolResult('c1', 'ok') },
      { type: 'step_end', step: 1 },
      { type: 'run_end', reason: 'completed' },
    ]);
    const { writers, out } = createWriters();
    await streamTurn(agent, 'hi', writers, undefined, { clock: () => 0 });
    assert.equal(out.join(''), '你好\n');
  }

  {
    const agent = createEventAgent([
      { type: 'step_start', step: 1 },
      { type: 'text_delta', text: '部分' },
      { type: 'run_end', reason: 'completed' },
    ]);
    const { writers, out } = createWriters();
    await streamTurn(agent, 'hi', writers);
    assert.equal(out.join(''), '部分\n');
  }
});

test('安全与转义：控制字符、多行切分、截断边界与注入防护', async () => {
  assert.equal(
    escapeControlChars('a\nb\rc\x1bd\u007fe\tf\u0085'),
    'a\\u000ab\\u000dc\\u001bd\\u007fe\\u0009f\\u0085',
  );
  assert.equal(
    summarizeToolInput('read_file', { path: 'bad\n[log]\x1b[31m' }),
    'path=bad\\u000a[log]\\u001b[31m',
  );
  assert.equal(
    summarizeToolInput('run_shell', { command: 'a\r\nb\nc\rd' }),
    '$ a\n  b\n  c\\u000dd',
  );
  assert.equal(
    truncateByChars(`${'a'.repeat(8)}\\u000a` + 'b', 10),
    'aaaaaaaa…（已省略 7 字符）',
  );

  const call = toolCall('c1', 'x\n[1] fake 完成 0.00s', { path: 'a\n── Step 9 ──' });
  const agent = createEventAgent([
    { type: 'tool_start', call },
    { type: 'tool_end', call, result: toolResult('c1', '\x1b[31mred') },
    { type: 'run_end', reason: 'completed' },
  ]);
  const { writers, err } = createWriters();
  await streamTurn(agent, 'hi', writers, undefined, { clock: () => 0 });
  const log = err.join('');
  assert.equal(log.includes('\x1b'), false);
  assert.equal(log.split('\n').some((line) => line === '── Step 9 ──'), false);
  assert.equal(log.split('\n').some((line) => line.startsWith('[1] fake')), false);
  assert.equal(
    log,
    [
      '[1] x\\u000a[1] fake 完成 0.00s 完成 0.00s',
      '    path=a\\u000a── Step 9 ──',
      '    → \\u001b[31mred',
      '',
    ].join('\n'),
  );
});

test('敏感信息掩码覆盖参数、结果、失败摘要且不影响工具名', async () => {
  const cases: Array<[string, string]> = [
    ['Authorization: Bearer xxx', 'Authorization: Bearer ***'],
    ['Bearer yyy', 'Bearer ***'],
    ['password=1', 'password=***'],
    ['passwd: 2', 'passwd: ***'],
    ['pwd=3', 'pwd=***'],
    ['token=4', 'token=***'],
    ['secret=5', 'secret=***'],
    ['api_key=6', 'api_key=***'],
    ['api-key: 7', 'api-key: ***'],
    ['--token 8', '--token ***'],
    ['--pwd 9', '--pwd ***'],
    ['--passwd 10', '--passwd ***'],
    ['--api_key 11', '--api_key ***'],
    ['--apikey 12', '--apikey ***'],
    ['--password "my secret"', '--password ***'],
    ['password="a b c"', 'password=***'],
    ['Authorization: Bearer "abc def"', 'Authorization: Bearer ***'],
    ['PASSWORD=ZZ', 'PASSWORD=***'],
    ['DB_PASSWORD=secret', 'DB_PASSWORD=***'],
    ['export AWS_SECRET_ACCESS_KEY=AKIAIOSFODNN7EXAMPLE', 'export AWS_SECRET_ACCESS_KEY=***'],
    ['export MY_TOKEN_2=abc', 'export MY_TOKEN_2=***'],
    ['curl -u admin:hunter2 https://x', 'curl -u *** https://x'],
    ['curl --user=admin:hunter2 https://x', 'curl --user=*** https://x'],
    ['git remote add origin https://ghp_abc123@github.com/org/repo.git', 'git remote add origin https://***@github.com/org/repo.git'],
    ['https://user:pw@host/path', 'https://***@host/path'],
  ];
  for (const [input, expected] of cases) {
    assert.equal(maskSensitiveText(input), expected);
  }
  assert.equal(
    maskSensitiveText('passwordless tokenizer --tokenize foo'),
    'passwordless tokenizer --tokenize foo',
  );
  assert.equal(maskSensitiveText('sort -u names.txt'), 'sort -u names.txt');
  // `-u` 后含冒号的值按 best-effort 掩码，不区分具体命令。
  assert.equal(maskSensitiveText('sort -u a:b'), 'sort -u ***');
  assert.equal(maskSensitiveText('docker run -u 1000:1000 img'), 'docker run -u *** img');
  // URL 用户信息仅处理 HTTP(S)/FTP(S) 等携带凭据的形式，纯用户名与 SCP 风格保持原样。
  assert.equal(maskSensitiveText('ssh://git@host/repo'), 'ssh://git@host/repo');
  assert.equal(maskSensitiveText('postgres://app@db:5432/x'), 'postgres://app@db:5432/x');
  assert.equal(
    maskSensitiveText('git@github.com:junwing/simple-harness.git'),
    'git@github.com:junwing/simple-harness.git',
  );

  assert.equal(
    summarizeToolInput('run_shell', {
      command: 'curl --password "my secret" https://example.test',
    }),
    '$ curl --password *** https://example.test',
  );
  assert.equal(summarizeToolInput('mcp__server__tool', { token: 'abc' }), 'token=***');
  assert.equal(
    summarizeToolResult('run_shell', {
      callId: 'c',
      content: 'Authorization: Bearer abc123',
      isError: false,
    }),
    'Authorization: Bearer ***',
  );
  assert.equal(
    summarizeToolResult('run_shell', {
      callId: 'c',
      content: 'failed password=secret --token "a b"',
      isError: true,
    }),
    'failed password=*** --token ***',
  );

  const call = toolCall('c1', 'token=raw');
  const agent = createEventAgent([
    { type: 'tool_start', call },
    { type: 'tool_end', call, result: toolResult('c1', 'ok') },
    { type: 'run_end', reason: 'completed' },
  ]);
  const { writers, err } = createWriters();
  await streamTurn(agent, 'hi', writers, undefined, { clock: () => 0 });
  assert.equal(
    err.join(''),
    ['[1] token=raw 完成 0.00s', '    （无参数）', '    → ok', ''].join('\n'),
  );
});

test('摘要截断标记统一且不计入预算，命令块省略行与续行缩进', async () => {
  const success = summarizeToolResult('run_shell', {
    callId: 'c',
    content: `${'x'.repeat(150)}\nsecond`,
    isError: false,
  });
  assert.equal(success, `${'x'.repeat(120)}…（已省略 30 字符）`);
  assert.equal(success.replace(/…（已省略 \d+ 字符）$/, '').includes('…'), false);

  const failure = summarizeToolResult('run_shell', {
    callId: 'c',
    content: 'y'.repeat(350),
    isError: true,
  });
  assert.equal(failure, `${'y'.repeat(300)}…（已省略 50 字符）`);
  assert.equal(failure.replace(/…（已省略 \d+ 字符）$/, '').includes('…'), false);

  const threeLineFailure = summarizeToolResult('run_shell', {
    callId: 'c',
    content: ['a'.repeat(100), 'b'.repeat(100), 'c'.repeat(100), 'tail'].join('\n'),
    isError: true,
  });
  assert.equal(
    threeLineFailure,
    `${'a'.repeat(100)}\n${'b'.repeat(100)}\n${'c'.repeat(98)}…（已省略 6 字符）`,
  );
  assert.equal(
    Array.from(threeLineFailure.replace(/…（已省略 \d+ 字符）$/, '')).length,
    300,
  );

  assert.equal(
    summarizeToolInput('run_shell', { command: 'a'.repeat(520) }),
    `$ ${'a'.repeat(500)}\n…（已省略 20 字符）`,
  );

  const sevenLines = Array.from({ length: 7 }, (_, index) => `line${index + 1}`);
  assert.equal(
    summarizeToolInput('run_shell', { command: sevenLines.join('\n') }),
    [
      '$ line1',
      '  line2',
      '  line3',
      '  line4',
      '  line5',
      '  line6',
      '…（已省略 6 字符）',
    ].join('\n'),
  );

  assert.equal(
    summarizeToolInput('edit_file', {
      path: 'a.ts',
      oldString: 'a'.repeat(100),
      newString: 'b',
    }),
    `path=a.ts oldString="${'a'.repeat(80)}…（已省略 20 字符）" newString="b"`,
  );

  const editLongPath = summarizeToolInput('edit_file', {
    path: 'p'.repeat(190),
    oldString: 'old',
    newString: 'new',
  });
  assert.equal(editLongPath, `path=${'p'.repeat(190)} oldS…（已省略 27 字符）`);
  assert.equal(Array.from(editLongPath.replace(/…（已省略 \d+ 字符）$/, '')).length, 200);

  const longName = 'n'.repeat(250);
  const nameCall = toolCall('c1', longName);
  const nameAgent = createEventAgent([
    { type: 'tool_start', call: nameCall },
    { type: 'tool_end', call: nameCall, result: toolResult('c1', 'ok') },
    { type: 'run_end', reason: 'completed' },
  ]);
  const nameRun = createWriters();
  await streamTurn(nameAgent, 'hi', nameRun.writers, undefined, { clock: () => 0 });
  assert.equal(
    nameRun.err.join(''),
    [
      `[1] ${'n'.repeat(200)}…（已省略 50 字符） 完成 0.00s`,
      '    （无参数）',
      '    → ok',
      '',
    ].join('\n'),
  );

  const shellCall = toolCall('c2', 'run_shell', { command: sevenLines.join('\n') });
  const shellAgent = createEventAgent([
    { type: 'tool_start', call: shellCall },
    { type: 'tool_end', call: shellCall, result: toolResult('c2', 'ok') },
    { type: 'run_end', reason: 'completed' },
  ]);
  const shellRun = createWriters();
  await streamTurn(shellAgent, 'hi', shellRun.writers, undefined, { clock: () => 0 });
  assert.equal(
    shellRun.err.join(''),
    [
      '[1] run_shell 完成 0.00s',
      '    $ line1',
      '      line2',
      '      line3',
      '      line4',
      '      line5',
      '      line6',
      '    …（已省略 6 字符）',
      '    → ok',
      '',
    ].join('\n'),
  );
});

test('TTY tool_start 立即渲染状态行并隐藏光标', async () => {
  const deferred = createDeferred();
  const call = toolCall('c1', 'read_file', { path: 'README.md', offset: 1, limit: 80 });
  const { agent, started } = createGatedEventAgent(
    [
      { type: 'step_start', step: 1 },
      { type: 'tool_start', call },
    ],
    deferred.promise,
    [
      { type: 'tool_end', call, result: toolResult('c1', 'ok') },
      { type: 'step_end', step: 1 },
      { type: 'run_end', reason: 'completed' },
    ],
  );
  const { writers, err } = createWriters({ stderrTTY: true, columns: 200 });
  const timers = createFakeTimers();
  const turn = streamTurn(agent, 'hi', writers, undefined, ttyTurnOptions(() => 0, timers));
  try {
    await started;
    assert.equal(
      err.join(''),
      '── Step 1 ──\n\x1b[?25l\r\x1b[2K… read_file 执行中 0.00s  path=README.md offset=1 limit=80',
    );
    assert.deepEqual(timers.delays, [200]);
    assert.equal(timers.activeCount(), 1);
  } finally {
    deferred.resolve();
    await turn;
  }
  assert.equal(timers.activeCount(), 0);
  assert.equal(timers.cleared.length, 1);
  assert.equal(
    err.join('').includes('\r\x1b[2K\x1b[?25h[1] read_file 完成 0.00s'),
    true,
  );
});

test('TTY 定时刷新状态行耗时', async () => {
  const deferred = createDeferred();
  const call = toolCall('c1', 'run_shell', { command: 'echo hi' });
  const { agent, started } = createGatedEventAgent(
    [
      { type: 'step_start', step: 1 },
      { type: 'tool_start', call },
    ],
    deferred.promise,
    [
      { type: 'tool_end', call, result: toolResult('c1', 'hi') },
      { type: 'step_end', step: 1 },
      { type: 'run_end', reason: 'completed' },
    ],
  );
  const { writers, err } = createWriters({ stderrTTY: true, columns: 200 });
  const timers = createFakeTimers();
  let now = 0;
  const turn = streamTurn(agent, 'hi', writers, undefined, ttyTurnOptions(() => now, timers));
  try {
    await started;
    assert.deepEqual(timers.delays, [200]);
    now = 250;
    timers.tick();
    now = 1000;
    timers.tick();
  } finally {
    deferred.resolve();
    await turn;
  }
  const log = err.join('');
  assert.equal(log.includes('\r\x1b[2K… run_shell 执行中 0.00s  $ echo hi'), true);
  assert.equal(log.includes('\r\x1b[2K… run_shell 执行中 0.25s  $ echo hi'), true);
  assert.equal(log.includes('\r\x1b[2K… run_shell 执行中 1.0s  $ echo hi'), true);
  assert.equal(log.split('\x1b[?25l').length - 1, 1);
  assert.equal(timers.cleared.length, 1);
});

test('TTY tool_end 按停定时器、清行、恢复光标、输出调用块顺序执行', async () => {
  const deferred = createDeferred();
  const call = toolCall('c1', 'read_file', { path: 'README.md' });
  const { agent, started } = createGatedEventAgent(
    [
      { type: 'step_start', step: 1 },
      { type: 'tool_start', call },
    ],
    deferred.promise,
    [
      { type: 'tool_end', call, result: toolResult('c1', 'ok') },
      { type: 'step_end', step: 1 },
      { type: 'run_end', reason: 'completed' },
    ],
  );
  const log: string[] = [];
  const writers: CliWriters = {
    stdout: {
      write(chunk) {
        log.push(`stdout:${chunk}`);
        return true;
      },
    },
    stderr: {
      isTTY: true,
      columns: 200,
      write(chunk) {
        log.push(`stderr:${chunk}`);
        return true;
      },
    },
  };
  const timers = createFakeTimers({
    onClear: (handle) => {
      log.push(`clearInterval:${String(handle)}`);
    },
  });
  let now = 0;
  const turn = streamTurn(agent, 'hi', writers, undefined, ttyTurnOptions(() => now, timers));
  try {
    await started;
    now = 1200;
  } finally {
    deferred.resolve();
    await turn;
  }
  const clearIndex = log.findIndex((entry) => entry.startsWith('clearInterval:'));
  const clearLineIndex = log.indexOf('stderr:\r\x1b[2K');
  const showCursorIndex = log.indexOf('stderr:\x1b[?25h');
  const blockIndex = log.findIndex((entry) => entry.startsWith('stderr:[1] read_file 完成 1.2s'));
  assert.ok(clearIndex >= 0);
  assert.ok(clearLineIndex > clearIndex);
  assert.ok(showCursorIndex > clearLineIndex);
  assert.ok(blockIndex > showCursorIndex);
  assert.equal(timers.activeCount(), 0);
});

test('TTY 状态行按列宽截断并处理 CJK 宽度与代理对', async () => {
  assert.equal(displayWidth('中'), 2);
  assert.equal(displayWidth('。'), 2);
  assert.equal(displayWidth('a\u0301'), 1);
  assert.equal(displayWidth('abc'), 3);
  assert.equal(truncateByWidth('中文中文', 5), '中文…');
  const surrogateTruncated = truncateByWidth('ab\u{20000}', 3);
  assert.equal(surrogateTruncated, 'ab…');
  assert.equal(hasLoneSurrogate(surrogateTruncated), false);

  {
    const deferred = createDeferred();
    const call = toolCall('c1', 'run_shell', {
      command: 'echo 中文中文中文中文中文中文中文',
    });
    const { agent, started } = createGatedEventAgent(
      [
        { type: 'step_start', step: 1 },
        { type: 'tool_start', call },
      ],
      deferred.promise,
      [
        { type: 'tool_end', call, result: toolResult('c1', 'ok') },
        { type: 'step_end', step: 1 },
        { type: 'run_end', reason: 'completed' },
      ],
    );
    const { writers, err } = createWriters({ stderrTTY: true, columns: 40 });
    const timers = createFakeTimers();
    const turn = streamTurn(agent, 'hi', writers, undefined, ttyTurnOptions(() => 0, timers));
    try {
      await started;
      assert.equal(
        err.join(''),
        '── Step 1 ──\n\x1b[?25l\r\x1b[2K… run_shell 执行中 0.00s  $ echo 中文中…',
      );
    } finally {
      deferred.resolve();
      await turn;
    }
  }

  {
    const deferred = createDeferred();
    const call = toolCall('c1', 'unknown', { data: 'a'.repeat(250) });
    const { agent, started } = createGatedEventAgent(
      [{ type: 'tool_start', call }],
      deferred.promise,
      [
        { type: 'tool_end', call, result: toolResult('c1', 'ok') },
        { type: 'run_end', reason: 'completed' },
      ],
    );
    const { writers, err } = createWriters({ stderrTTY: true, columns: 40 });
    const timers = createFakeTimers();
    const turn = streamTurn(agent, 'hi', writers, undefined, ttyTurnOptions(() => 0, timers));
    try {
      await started;
      assert.equal(
        err.join(''),
        '\x1b[?25l\r\x1b[2K… unknown 执行中 0.00s  data=aaaaaaaaaa…',
      );
      const statusLine = '… unknown 执行中 0.00s  data=aaaaaaaaaa…';
      assert.equal(statusLine.includes('已省略'), false);
      assert.equal(statusLine.includes('……'), false);
      assert.equal(displayWidth(statusLine), 40);
      assert.equal(hasLoneSurrogate(statusLine), false);
    } finally {
      deferred.resolve();
      await turn;
    }
  }
});

test('TTY 取消路径清理定时器、动态行与光标并可继续后续输出', async () => {
  const deferred = createDeferred();
  const call = toolCall('c1', 'run_shell', { command: 'sleep 10' });
  const { agent, started } = createGatedFailureAgent(
    [
      { type: 'step_start', step: 1 },
      { type: 'tool_start', call },
    ],
    deferred.promise,
    new DOMException('The operation was aborted', 'AbortError'),
  );
  const { writers, err } = createWriters({ stderrTTY: true, columns: 200 });
  const timers = createFakeTimers();
  const controller = new AbortController();
  const turn = streamTurn(agent, 'hi', writers, controller.signal, ttyTurnOptions(() => 0, timers));
  try {
    await started;
    assert.equal(timers.activeCount(), 1);
    controller.abort();
  } finally {
    deferred.resolve();
    await turn;
  }
  const log = err.join('');
  assert.equal(timers.activeCount(), 0);
  assert.equal(timers.cleared.length, 1);
  assert.equal(log.includes('\r\x1b[2K\x1b[?25h[error] 操作已取消\n'), true);
  assert.equal(log.includes('[1]'), false);
  assert.equal(log.endsWith('\x1b[?25h[error] 操作已取消\n'), true);

  const nextCall = toolCall('c2', 'read_file', { path: 'a.txt' });
  const nextAgent = createEventAgent([
    { type: 'step_start', step: 1 },
    { type: 'tool_start', call: nextCall },
    { type: 'tool_end', call: nextCall, result: toolResult('c2', 'ok') },
    { type: 'step_end', step: 1 },
    { type: 'run_end', reason: 'completed' },
  ]);
  const nextTimers = createFakeTimers();
  await streamTurn(nextAgent, 'hi', writers, undefined, ttyTurnOptions(() => 0, nextTimers));
  assert.equal(nextTimers.cleared.length, 1);
  assert.equal(
    err
      .join('')
      .endsWith(
        '\x1b[?25l\r\x1b[2K… read_file 执行中 0.00s  path=a.txt\r\x1b[2K\x1b[?25h[1] read_file 完成 0.00s\n    path=a.txt\n    → ok\n',
      ),
    true,
  );
});

test('TTY 异常与 run_end 路径完成清理', async () => {
  {
    const deferred = createDeferred();
    const call = toolCall('c1', 'run_shell', { command: 'sleep 10' });
    const { agent, started } = createGatedFailureAgent(
      [
        { type: 'step_start', step: 1 },
        { type: 'tool_start', call },
      ],
      deferred.promise,
      new Error('boom'),
    );
    const { writers, err } = createWriters({ stderrTTY: true, columns: 200 });
    const timers = createFakeTimers();
    const turn = streamTurn(agent, 'hi', writers, undefined, ttyTurnOptions(() => 0, timers));
    try {
      await started;
      assert.equal(timers.activeCount(), 1);
    } finally {
      deferred.resolve();
      await turn;
    }
    const log = err.join('');
    assert.equal(timers.cleared.length, 1);
    assert.equal(timers.activeCount(), 0);
    assert.equal(log.includes('\r\x1b[2K\x1b[?25h[error] boom\n'), true);
    assert.equal(log.includes('[1]'), false);
  }

  {
    const deferred = createDeferred();
    const call = toolCall('c1', 'run_shell', { command: 'sleep 10' });
    const { agent, started } = createGatedEventAgent(
      [
        { type: 'step_start', step: 1 },
        { type: 'tool_start', call },
      ],
      deferred.promise,
      [{ type: 'run_end', reason: 'max_steps' }],
    );
    const { writers, err } = createWriters({ stderrTTY: true, columns: 200 });
    const timers = createFakeTimers();
    const turn = streamTurn(agent, 'hi', writers, undefined, ttyTurnOptions(() => 0, timers));
    try {
      await started;
      assert.equal(timers.activeCount(), 1);
    } finally {
      deferred.resolve();
      await turn;
    }
    const log = err.join('');
    assert.equal(timers.cleared.length, 1);
    assert.equal(timers.activeCount(), 0);
    assert.equal(
      log.includes('\r\x1b[2K\x1b[?25h[agent] 已达到最大步数，提前停止\n'),
      true,
    );
    assert.equal(log.includes('[1]'), false);
  }
});

test('TTY 连续工具调用：结束后清理、下一次重新隐藏并渲染', async () => {
  const first = toolCall('c1', 'read_file', { path: 'a.txt' });
  const second = toolCall('c2', 'read_file', { path: 'b.txt' });
  const agent = createEventAgent([
    { type: 'step_start', step: 1 },
    { type: 'tool_start', call: first },
    { type: 'tool_end', call: first, result: toolResult('c1', 'ok') },
    { type: 'tool_start', call: second },
    { type: 'tool_end', call: second, result: toolResult('c2', 'ok') },
    { type: 'step_end', step: 1 },
    { type: 'run_end', reason: 'completed' },
  ]);
  const { writers, err } = createWriters({ stderrTTY: true, columns: 200 });
  const timers = createFakeTimers();
  await streamTurn(agent, 'hi', writers, undefined, ttyTurnOptions(() => 0, timers));
  const log = err.join('');
  assert.equal(
    log,
    [
      '── Step 1 ──\n',
      '\x1b[?25l',
      '\r\x1b[2K… read_file 执行中 0.00s  path=a.txt',
      '\r\x1b[2K',
      '\x1b[?25h',
      '[1] read_file 完成 0.00s\n    path=a.txt\n    → ok\n',
      '\x1b[?25l',
      '\r\x1b[2K… read_file 执行中 0.00s  path=b.txt',
      '\r\x1b[2K',
      '\x1b[?25h',
      '[2] read_file 完成 0.00s\n    path=b.txt\n    → ok\n',
    ].join(''),
  );
  assert.equal(log.split('\x1b[?25l').length - 1, 2);
  assert.equal(log.split('\x1b[?25h').length - 1, 2);
  assert.deepEqual(timers.delays, [200, 200]);
  assert.deepEqual(timers.cleared, [1, 2]);
  assert.equal(timers.activeCount(), 0);
});

test('shouldEnableStatusLine 启用条件与非 TTY/降级不产生 ANSI', async () => {
  const ttyWriter: TextWriter = { write: () => true, isTTY: true };
  const nonTtyWriter: TextWriter = { write: () => true };
  assert.equal(shouldEnableStatusLine(nonTtyWriter, { TERM: 'xterm-256color' }), false);
  assert.equal(shouldEnableStatusLine({ write: () => true, isTTY: false }, { TERM: 'xterm-256color' }), false);
  assert.equal(shouldEnableStatusLine(ttyWriter, { TERM: 'xterm-256color' }), true);
  assert.equal(shouldEnableStatusLine(ttyWriter, {}), true);
  assert.equal(shouldEnableStatusLine(ttyWriter, { TERM: 'dumb' }), false);
  assert.equal(shouldEnableStatusLine(ttyWriter, { TERM: 'xterm-256color', CI: 'true' }), false);
  assert.equal(shouldEnableStatusLine(ttyWriter, { TERM: 'xterm-256color', CI: '1' }), false);
  assert.equal(shouldEnableStatusLine(ttyWriter, { TERM: 'xterm-256color', CI: '0' }), true);
  assert.equal(shouldEnableStatusLine(ttyWriter, { TERM: 'xterm-256color', CI: '' }), true);
  assert.equal(shouldEnableStatusLine(ttyWriter, { TERM: 'xterm-256color', CI: 'false' }), true);

  const call = toolCall('c1', 'read_file', { path: 'a.txt' });
  const scenarios: Array<{ label: string; tty: boolean; env: NodeJS.ProcessEnv }> = [
    { label: '非 TTY', tty: false, env: { TERM: 'xterm-256color' } },
    { label: 'CI=true', tty: true, env: { TERM: 'xterm-256color', CI: 'true' } },
    { label: 'TERM=dumb', tty: true, env: { TERM: 'dumb' } },
  ];
  for (const scenario of scenarios) {
    const agent = createEventAgent([
      { type: 'step_start', step: 1 },
      { type: 'tool_start', call },
      { type: 'tool_end', call, result: toolResult('c1', 'ok') },
      { type: 'step_end', step: 1 },
      { type: 'run_end', reason: 'completed' },
    ]);
    const { writers, err } = createWriters({ stderrTTY: scenario.tty, columns: 200 });
    const timers = createFakeTimers();
    await streamTurn(agent, 'hi', writers, undefined, {
      clock: () => 0,
      setInterval: timers.setInterval,
      clearInterval: timers.clearInterval,
      env: scenario.env,
    });
    const log = err.join('');
    assert.equal(log.includes('\x1b'), false, scenario.label);
    assert.equal(log.includes('\r'), false, scenario.label);
    assert.deepEqual(timers.delays, [], scenario.label);
    assert.deepEqual(timers.cleared, [], scenario.label);
    assert.equal(
      log,
      ['── Step 1 ──', '[1] read_file 完成 0.00s', '    path=a.txt', '    → ok', ''].join('\n'),
      scenario.label,
    );
  }
});

test('createCursorExitHandler 退出兜底恢复光标且不重复写出', async () => {
  const deferred = createDeferred();
  const call = toolCall('c1', 'run_shell', { command: 'sleep 10' });
  const { agent, started } = createGatedEventAgent(
    [
      { type: 'step_start', step: 1 },
      { type: 'tool_start', call },
    ],
    deferred.promise,
    [
      { type: 'tool_end', call, result: toolResult('c1', 'ok') },
      { type: 'step_end', step: 1 },
      { type: 'run_end', reason: 'completed' },
    ],
  );
  const { writers, err } = createWriters({ stderrTTY: true, columns: 200 });
  const timers = createFakeTimers();
  const exitHandler = createCursorExitHandler(writers.stderr);
  const turn = streamTurn(agent, 'hi', writers, undefined, ttyTurnOptions(() => 0, timers));
  try {
    await started;
    assert.equal(err.join('').includes('\x1b[?25l'), true);
    assert.equal(err.join('').includes('\x1b[?25h'), false);
    const beforeExit = err.length;
    exitHandler();
    assert.equal(err.length, beforeExit + 1);
    assert.equal(err[err.length - 1], '\x1b[?25h');
    exitHandler();
    assert.equal(err.length, beforeExit + 1);
  } finally {
    deferred.resolve();
    await turn;
  }
  const log = err.join('');
  assert.equal(log.split('\x1b[?25h').length - 1, 1);
  exitHandler();
  assert.equal(err.join('').split('\x1b[?25h').length - 1, 1);
  assert.equal(log.includes('\r\x1b[2K\x1b[?25h[1] run_shell 完成 0.00s'), false);
  assert.equal(log.includes('\r\x1b[2K[1] run_shell 完成 0.00s'), true);
});

test('TTY 状态行激活期间收到 text_delta 后抛错：先清行再补换行，无状态行残留', async () => {
  const deferred = createDeferred();
  const call = toolCall('c1', 'run_shell', { command: 'sleep 99' });
  const { agent, started } = createGatedFailureAgent(
    [
      { type: 'step_start', step: 1 },
      { type: 'tool_start', call },
      { type: 'text_delta', text: '工具执行中输出的文本' },
    ],
    deferred.promise,
    new Error('boom'),
  );
  const { writers, out, err, events } = createWriters({ stderrTTY: true, columns: 200 });
  const timers = createFakeTimers();
  const turn = streamTurn(agent, 'hi', writers, undefined, ttyTurnOptions(() => 0, timers));
  try {
    await started;
  } finally {
    deferred.resolve();
    await turn;
  }
  assert.equal(out.join(''), '工具执行中输出的文本\n');
  assert.deepEqual(events, [
    { stream: 'stderr', chunk: '── Step 1 ──\n' },
    { stream: 'stderr', chunk: '\x1b[?25l' },
    { stream: 'stderr', chunk: '\r\x1b[2K… run_shell 执行中 0.00s  $ sleep 99' },
    { stream: 'stdout', chunk: '工具执行中输出的文本' },
    { stream: 'stderr', chunk: '\r\x1b[2K' },
    { stream: 'stderr', chunk: '\x1b[?25h' },
    { stream: 'stdout', chunk: '\n' },
    { stream: 'stderr', chunk: '[error] boom\n' },
  ]);
  assert.equal(err.join('').endsWith('\x1b[?25h[error] boom\n'), true);
});

test('光标隐藏状态按 writer 隔离：并发回合互不影响', async () => {
  const firstGate = createDeferred();
  const secondGate = createDeferred();
  const firstCall = toolCall('c1', 'run_shell', { command: 'sleep 1' });
  const secondCall = toolCall('c2', 'run_shell', { command: 'sleep 2' });
  const first = createGatedEventAgent(
    [
      { type: 'step_start', step: 1 },
      { type: 'tool_start', call: firstCall },
    ],
    firstGate.promise,
    [
      { type: 'tool_end', call: firstCall, result: toolResult('c1', 'ok') },
      { type: 'step_end', step: 1 },
      { type: 'run_end', reason: 'completed' },
    ],
  );
  const second = createGatedEventAgent(
    [
      { type: 'step_start', step: 1 },
      { type: 'tool_start', call: secondCall },
    ],
    secondGate.promise,
    [
      { type: 'tool_end', call: secondCall, result: toolResult('c2', 'ok') },
      { type: 'step_end', step: 1 },
      { type: 'run_end', reason: 'completed' },
    ],
  );
  const firstWriters = createWriters({ stderrTTY: true, columns: 200 });
  const secondWriters = createWriters({ stderrTTY: true, columns: 200 });
  const firstTurn = streamTurn(
    first.agent,
    'hi',
    firstWriters.writers,
    undefined,
    ttyTurnOptions(() => 0, createFakeTimers()),
  );
  const secondTurn = streamTurn(
    second.agent,
    'hi',
    secondWriters.writers,
    undefined,
    ttyTurnOptions(() => 0, createFakeTimers()),
  );
  try {
    await Promise.all([first.started, second.started]);
    assert.equal(firstWriters.err.join('').split('\x1b[?25l').length - 1, 1);
    assert.equal(secondWriters.err.join('').split('\x1b[?25l').length - 1, 1);
    assert.equal(firstWriters.err.join('').includes('\x1b[?25h'), false);
    assert.equal(secondWriters.err.join('').includes('\x1b[?25h'), false);
    firstGate.resolve();
    await firstTurn;
    assert.equal(firstWriters.err.join('').split('\x1b[?25h').length - 1, 1);
    assert.equal(secondWriters.err.join('').includes('\x1b[?25h'), false);
  } finally {
    firstGate.resolve();
    secondGate.resolve();
    await Promise.allSettled([firstTurn, secondTurn]);
  }
  assert.equal(secondWriters.err.join('').split('\x1b[?25h').length - 1, 1);
});

test('TTY 文本未换行时先补 \\n 再渲染状态行', async () => {
  const deferred = createDeferred();
  const call = toolCall('c1', 'read_file', { path: 'a.txt' });
  const { agent, started } = createGatedEventAgent(
    [
      { type: 'step_start', step: 1 },
      { type: 'text_delta', text: '你好' },
      { type: 'tool_start', call },
    ],
    deferred.promise,
    [
      { type: 'tool_end', call, result: toolResult('c1', 'ok') },
      { type: 'step_end', step: 1 },
      { type: 'run_end', reason: 'completed' },
    ],
  );
  const { writers, out, err, events } = createWriters({ stderrTTY: true, columns: 200 });
  const timers = createFakeTimers();
  const turn = streamTurn(agent, 'hi', writers, undefined, ttyTurnOptions(() => 0, timers));
  try {
    await started;
    assert.equal(out.join(''), '你好\n');
    const newlineIndex = events.findIndex(
      (event) => event.stream === 'stdout' && event.chunk === '\n',
    );
    const statusIndex = events.findIndex(
      (event) =>
        event.stream === 'stderr' && event.chunk.includes('\r\x1b[2K… read_file 执行中 0.00s'),
    );
    assert.ok(newlineIndex >= 0);
    assert.ok(statusIndex > newlineIndex);
    assert.equal(err.join('').includes('── Step 1 ──\n\x1b[?25l'), true);
  } finally {
    deferred.resolve();
    await turn;
  }
  assert.equal(out.join(''), '你好\n');
});

test('runRepl 管道模式逐行处理并保持 /clear、/exit 语义', async () => {
  const session = new InMemorySession('s');
  session.append({ role: 'user', content: [{ type: 'text', text: '旧消息' }] });
  const calls: string[] = [];
  const agent: Agent = {
    session,
    async *run(input) {
      calls.push(input);
      yield { type: 'run_end', reason: 'completed' };
    },
  };
  const { writers, err } = createWriters();

  await runRepl(agent, writers, lines('a\\', 'b', '/clear', 'c', '/exit', 'after'), {
    continuation: false,
  });

  assert.deepEqual(calls, ['a\\', 'b', 'c']);
  assert.match(err.join(''), /会话已清空/);
  assert.equal(session.messages.length, 0);
});

test('工具执行期间不调用输入源的 pause/resume', async () => {
  const pauseCalls: string[] = [];
  const source: AsyncIterable<string> & { pause: () => void; resume: () => void } = {
    pause() {
      pauseCalls.push('pause');
    },
    resume() {
      pauseCalls.push('resume');
    },
    async *[Symbol.asyncIterator]() {
      yield 'hi';
      yield '/exit';
    },
  };
  const call = toolCall('c1', 'read_file', { path: 'a.txt' });
  const agent: Agent = {
    session: new InMemorySession('s'),
    async *run() {
      yield { type: 'tool_end', call, result: toolResult('c1', 'ok') };
      yield { type: 'run_end', reason: 'completed' };
    },
  };
  const { writers, out, err } = createWriters();

  await runRepl(agent, writers, source);

  assert.deepEqual(pauseCalls, []);
  assert.equal(out.join(''), '');
  assert.equal(
    err.join(''),
    ['[1] read_file 完成', '    path=a.txt', '    → ok', ''].join('\n'),
  );
});

test('formatCharCount 按 3 位分组插入逗号', () => {
  assert.equal(formatCharCount(0), '0');
  assert.equal(formatCharCount(999), '999');
  assert.equal(formatCharCount(1000), '1,000');
  assert.equal(formatCharCount(1234), '1,234');
  assert.equal(formatCharCount(1234567), '1,234,567');
});

test('buildReplHints 按交互模式区分续行提示', () => {
  assert.equal(
    buildReplHints(true),
    '输入 /exit 退出，/clear 清空会话，/thinking 查看最近思考，行尾加 \\ 可续行',
  );
  assert.equal(
    buildReplHints(false),
    '输入 /exit 退出，/clear 清空会话，/thinking 查看最近思考',
  );
});

test('thinking.show=off 不输出思考但仍在 step 收尾触发一次回调', async () => {
  const agent = createEventAgent([
    { type: 'step_start', step: 1 },
    { type: 'reasoning_delta', text: '思' },
    { type: 'reasoning_delta', text: '考' },
    { type: 'text_delta', text: '答' },
    { type: 'step_end', step: 1 },
    { type: 'run_end', reason: 'completed' },
  ]);
  const { writers, out, err } = createWriters();
  const records: Array<{ step: number; text: string; durationMs: number; truncated: boolean }> = [];
  let ticks = 0;
  await streamTurn(agent, 'hi', writers, undefined, {
    clock: () => {
      ticks += 1;
      return ticks === 1 ? 1000 : 2200;
    },
    thinkingShow: 'off',
    onThinkingComplete: (record) => records.push(record),
  });
  assert.equal(out.join(''), '答\n');
  assert.equal(err.join(''), '');
  assert.deepEqual(records, [{ step: 1, text: '思考', durationMs: 1200, truncated: false }]);
});

test('summary 非 TTY 在正文前输出思考摘要行，且每个 step 仅回调一次', async () => {
  const agent = createEventAgent([
    { type: 'step_start', step: 1 },
    { type: 'reasoning_delta', text: '思' },
    { type: 'reasoning_delta', text: '考' },
    { type: 'text_delta', text: '正文' },
    { type: 'step_end', step: 1 },
    { type: 'run_end', reason: 'completed' },
  ]);
  const { writers, out, err, events } = createWriters();
  const records: Array<{ step: number; text: string; durationMs: number; truncated: boolean }> = [];
  let ticks = 0;
  await streamTurn(agent, 'hi', writers, undefined, {
    clock: () => {
      ticks += 1;
      return ticks === 1 ? 1000 : 2200;
    },
    thinkingShow: 'summary',
    onThinkingComplete: (record) => records.push(record),
  });
  assert.equal(out.join(''), '正文\n');
  assert.equal(err.join(''), '[思考] 2 字 / 1.2s（/thinking 查看全文）\n');
  assert.deepEqual(events, [
    { stream: 'stderr', chunk: '[思考] 2 字 / 1.2s（/thinking 查看全文）\n' },
    { stream: 'stdout', chunk: '正文' },
    { stream: 'stdout', chunk: '\n' },
  ]);
  assert.equal(records.length, 1);
  assert.deepEqual(records[0], { step: 1, text: '思考', durationMs: 1200, truncated: false });
});

test('summary TTY 动态行刷新、异常前清理并恢复光标后输出 [error]', async () => {
  const agent: Agent = {
    session: new InMemorySession('test'),
    async *run(): AsyncGenerator<AgentEvent> {
      yield { type: 'step_start', step: 1 };
      yield { type: 'reasoning_delta', text: '思考中' };
      throw new Error('boom');
    },
  };
  const { writers, err } = createWriters({ stderrTTY: true, columns: 40 });
  const scheduled: Array<() => void> = [];
  const cancelled: unknown[] = [];
  const records: Array<{ step: number; text: string; durationMs: number; truncated: boolean }> = [];
  let now = 1000;
  await streamTurn(agent, 'hi', writers, undefined, {
    env: { TERM: 'xterm-256color' },
    clock: () => now,
    setInterval: (callback) => {
      scheduled.push(callback);
      return scheduled.length;
    },
    clearInterval: (handle) => cancelled.push(handle),
    onThinkingComplete: (record) => records.push(record),
  });
  const log = err.join('');
  assert.match(log, /… 思考中 3 字 · 0\.00s/);
  assert.equal(scheduled.length, 1);
  assert.deepEqual(cancelled, [1]);
  // 动态行清理 → 恢复光标 → 摘要行 → [error]
  const clearIndex = log.lastIndexOf('\r\x1b[2K');
  const showCursorIndex = log.indexOf('\x1b[?25h', clearIndex);
  const summaryIndex = log.indexOf('[思考] 3 字 / 0.00s（/thinking 查看全文）');
  const errorIndex = log.indexOf('[error] boom');
  assert.ok(clearIndex >= 0 && showCursorIndex > clearIndex);
  assert.ok(summaryIndex > showCursorIndex && errorIndex > summaryIndex);
  assert.equal(records.length, 1);
  assert.equal(records[0]?.text, '思考中');
});

test('full TTY 输出思考头、dim、正文、补换行与复位尾', async () => {
  const agent = createEventAgent([
    { type: 'step_start', step: 1 },
    { type: 'reasoning_delta', text: '第一行\n第二行\x1b[31m' },
    { type: 'text_delta', text: '答' },
    { type: 'step_end', step: 1 },
    { type: 'run_end', reason: 'completed' },
  ]);
  const { writers, err } = createWriters({ stderrTTY: true, columns: 80 });
  await streamTurn(agent, 'hi', writers, undefined, {
    env: { TERM: 'xterm-256color' },
    thinkingShow: 'full',
  });
  assert.equal(
    err.join(''),
    [
      '── 思考 ──',
      '\x1b[2m第一行\n第二行\\u001b[31m',
      '\x1b[0m── /思考 ──',
      '',
    ].join('\n'),
  );
});

test('full 非 TTY 不输出 ANSI，保留换行与转义且正文以换行结尾时不重复补换行', async () => {
  const agent = createEventAgent([
    { type: 'step_start', step: 1 },
    { type: 'reasoning_delta', text: '第一行\n' },
    { type: 'text_delta', text: '答' },
    { type: 'step_end', step: 1 },
    { type: 'run_end', reason: 'completed' },
  ]);
  const { writers, err } = createWriters();
  await streamTurn(agent, 'hi', writers, undefined, { thinkingShow: 'full' });
  assert.equal(err.join(''), '── 思考 ──\n第一行\n── /思考 ──\n');
});

test('thinkingPersist=false 时摘要行提示未持久化且仍触发回调', async () => {
  const agent = createEventAgent([
    { type: 'step_start', step: 1 },
    { type: 'reasoning_delta', text: '思考' },
    { type: 'step_end', step: 1 },
    { type: 'run_end', reason: 'completed' },
  ]);
  const { writers, err } = createWriters();
  const records: unknown[] = [];
  await streamTurn(agent, 'hi', writers, undefined, {
    thinkingShow: 'summary',
    thinkingPersist: false,
    onThinkingComplete: (record) => records.push(record),
  });
  assert.equal(err.join(''), '[思考] 2 字 / 0.00s（未持久化）\n');
  assert.equal(records.length, 1);
});

test('onThinkingComplete 按 thinkingMaxBytes 做 UTF-8 截断并标记 truncated', async () => {
  const agent = createEventAgent([
    { type: 'step_start', step: 1 },
    { type: 'reasoning_delta', text: 'a中😀b' },
    { type: 'step_end', step: 1 },
    { type: 'run_end', reason: 'completed' },
  ]);
  const { writers } = createWriters();
  const records: Array<{ step: number; text: string; durationMs: number; truncated: boolean }> = [];
  await streamTurn(agent, 'hi', writers, undefined, {
    thinkingShow: 'off',
    thinkingMaxBytes: 4,
    onThinkingComplete: (record) => records.push(record),
  });
  assert.equal(records.length, 1);
  assert.equal(records[0]?.text, 'a中');
  assert.equal(Buffer.byteLength(records[0]?.text ?? '', 'utf8'), 4);
  assert.equal(records[0]?.text.includes('\uFFFD'), false);
  assert.equal(records[0]?.truncated, true);
});

test('无思考的 step 不触发 onThinkingComplete', async () => {
  const agent = createEventAgent([
    { type: 'step_start', step: 1 },
    { type: 'text_delta', text: '答' },
    { type: 'step_end', step: 1 },
    { type: 'run_end', reason: 'completed' },
  ]);
  const { writers } = createWriters();
  let calls = 0;
  await streamTurn(agent, 'hi', writers, undefined, {
    onThinkingComplete: () => {
      calls += 1;
    },
  });
  assert.equal(calls, 0);
});

test('/thinking 优先读取会话思考记录并输出标题、全文与截断标记', async () => {
  const agent = createEventAgent([]);
  agent.session.appendThinking({
    runId: 'run-1',
    step: 3,
    durationMs: 12300,
    text: '全文思考\n第二行',
    truncated: true,
  });
  const { writers, err } = createWriters();
  await runRepl(agent, writers, lines('/thinking', '/exit'));
  assert.equal(
    err.join(''),
    [
      '── 思考（Step 3 · 8 字 · 12.3s）（已按 agent.thinking.maxBytes 截断）──',
      '全文思考',
      '第二行',
      '── /思考 ──',
      '',
    ].join('\n'),
  );
});

test('/thinking 无会话记录时回退到回调缓存，无记录时提示暂无', async () => {
  const agent = createEventAgent([
    { type: 'step_start', step: 1 },
    { type: 'reasoning_delta', text: '缓存思考' },
    { type: 'step_end', step: 1 },
    { type: 'run_end', reason: 'completed' },
  ]);
  const { writers, err } = createWriters();
  await runRepl(agent, writers, lines('hi', '/thinking', '/exit'), {
    thinkingShow: 'off',
    thinkingPersist: false,
  });
  assert.match(err.join(''), /── 思考（Step 1 · 4 字 · [\d.]+s）──\n缓存思考\n── \/思考 ──\n/);

  const emptyAgent = createEventAgent([]);
  const empty = createWriters();
  await runRepl(emptyAgent, empty.writers, lines('/thinking', '/exit'));
  assert.equal(empty.err.join(''), '暂无思考记录\n');
});

test('summary TTY 动态行按定时器刷新字数与耗时，step 结束清行并输出摘要', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const agent: Agent = {
    session: new InMemorySession('test'),
    async *run(): AsyncGenerator<AgentEvent> {
      yield { type: 'step_start', step: 1 };
      yield { type: 'reasoning_delta', text: '思' };
      await gate;
      yield { type: 'reasoning_delta', text: '考' };
      yield { type: 'step_end', step: 1 };
      yield { type: 'run_end', reason: 'completed' };
    },
  };
  const { writers, err } = createWriters({ stderrTTY: true, columns: 60 });
  const scheduled: Array<() => void> = [];
  let now = 1000;
  const promise = streamTurn(agent, 'hi', writers, undefined, {
    env: { TERM: 'xterm-256color' },
    clock: () => now,
    setInterval: (callback) => {
      scheduled.push(callback);
      return scheduled.length;
    },
    clearInterval: () => undefined,
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  now = 2200;
  scheduled[0]?.();
  await new Promise((resolve) => setTimeout(resolve, 0));
  release();
  await promise;
  const log = err.join('');
  assert.match(log, /… 思考中 1 字 · 1\.2s/);
  assert.match(log, /\[思考\] 2 字 \/ 1\.2s（\/thinking 查看全文）\n/);
  assert.equal(log.includes('\r\x1b[2K'), true);
});

test('full TTY 思考中途抛错时先复位 ANSI 与结束标记再输出 [error]，仍触发一次回调', async () => {
  const agent: Agent = {
    session: new InMemorySession('test'),
    async *run(): AsyncGenerator<AgentEvent> {
      yield { type: 'step_start', step: 1 };
      yield { type: 'reasoning_delta', text: '思考中' };
      throw new Error('boom');
    },
  };
  const { writers, err } = createWriters({ stderrTTY: true, columns: 80 });
  let calls = 0;
  await streamTurn(agent, 'hi', writers, undefined, {
    env: { TERM: 'xterm-256color' },
    thinkingShow: 'full',
    onThinkingComplete: () => {
      calls += 1;
    },
  });
  const log = err.join('');
  const resetIndex = log.indexOf('\x1b[0m');
  const errorIndex = log.indexOf('[error] boom');
  assert.ok(resetIndex >= 0 && errorIndex > resetIndex);
  assert.match(log, /── 思考 ──\n\x1b\[2m思考中\n\x1b\[0m── \/思考 ──\n\[error\] boom/);
  assert.equal(calls, 1);
});

test('reasoning_delta 后紧跟 tool_start 时先收尾思考再启动工具输出', async () => {
  const call = toolCall('c1', 'read_file', { path: 'a.txt' });
  const agent = createEventAgent([
    { type: 'step_start', step: 1 },
    { type: 'reasoning_delta', text: '先思考' },
    { type: 'tool_start', call },
    { type: 'tool_end', call, result: toolResult('c1', 'ok') },
    { type: 'step_end', step: 1 },
    { type: 'run_end', reason: 'completed' },
  ]);
  const { writers, err } = createWriters({ stderrTTY: true, columns: 80 });
  await streamTurn(agent, 'hi', writers, undefined, {
    env: { TERM: 'xterm-256color' },
    thinkingShow: 'full',
    clock: () => 0,
  });
  const log = err.join('');
  const footerIndex = log.indexOf('\x1b[0m── /思考 ──');
  const stepHeaderIndex = log.indexOf('── Step 1 ──');
  assert.ok(footerIndex >= 0 && stepHeaderIndex > footerIndex);
  assert.equal(log.includes('先思考'), true);
});

test('run_end 新 reason 输出对应提示文案，completed 不额外输出', async () => {
  const maxTokens = createWriters();
  await streamTurn(
    createEventAgent([
      { type: 'step_start', step: 1 },
      { type: 'text_delta', text: '半截' },
      { type: 'step_end', step: 1 },
      { type: 'run_end', reason: 'max_tokens' },
    ]),
    'hi',
    maxTokens.writers,
    undefined,
    { clock: () => 0 },
  );
  assert.equal(maxTokens.out.join(''), '半截\n');
  assert.equal(
    maxTokens.err.join(''),
    '[agent] 回复达到 maxTokens 上限被截断，本轮已停止（可调大 agent.maxTokens 或开启 agent.continuation.enabled）\n',
  );

  const emptyOutput = createWriters();
  await streamTurn(
    createEventAgent([
      { type: 'step_start', step: 1 },
      { type: 'step_end', step: 1 },
      { type: 'run_end', reason: 'empty_output' },
    ]),
    'hi',
    emptyOutput.writers,
    undefined,
    { clock: () => 0 },
  );
  assert.equal(emptyOutput.out.join(''), '');
  assert.equal(
    emptyOutput.err.join(''),
    '[agent] 模型未产生正文就结束了（可能思考耗尽 maxTokens 或服务端超时）；空回复未写入会话\n',
  );

  const completed = createWriters();
  await streamTurn(
    createEventAgent([
      { type: 'step_start', step: 1 },
      { type: 'text_delta', text: '完整' },
      { type: 'step_end', step: 1 },
      { type: 'run_end', reason: 'completed' },
    ]),
    'hi',
    completed.writers,
    undefined,
    { clock: () => 0 },
  );
  assert.equal(completed.out.join(''), '完整\n');
  assert.equal(completed.err.join(''), '');
});

test('/clear 同时清空会话消息、思考记录与回调缓存', async () => {
  const agent = createEventAgent([
    { type: 'step_start', step: 1 },
    { type: 'reasoning_delta', text: '会话思考' },
    { type: 'step_end', step: 1 },
    { type: 'run_end', reason: 'completed' },
  ]);
  agent.session.appendThinking({ runId: 'run-1', step: 1, durationMs: 1, text: '旧记录' });
  const { writers, err } = createWriters();
  await runRepl(agent, writers, lines('/clear', '/thinking', '/exit'), {
    thinkingShow: 'off',
    thinkingPersist: false,
  });
  assert.equal(err.join(''), '会话已清空\n暂无思考记录\n');
  assert.deepEqual(agent.session.thinking, []);
});
