import { strict as assert } from 'node:assert';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Agent } from '../src/agent.ts';
import { composeMessages, loadConfig, parseCliArgs, runRepl, streamTurn } from '../src/cli.ts';
import type { CliWriters } from '../src/cli.ts';
import { HarnessError } from '../src/errors.ts';
import { InMemorySession } from '../src/session/index.ts';
import type { AgentEvent } from '../src/types.ts';

const workspace = fileURLToPath(new URL('..', import.meta.url));
const cliPath = fileURLToPath(new URL('../src/cli.ts', import.meta.url));

function createWriters(): { writers: CliWriters; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  const writers: CliWriters = {
    stdout: {
      write: (chunk) => {
        out.push(chunk);
        return true;
      },
    },
    stderr: {
      write: (chunk) => {
        err.push(chunk);
        return true;
      },
    },
  };
  return { writers, out, err };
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
  const call = { id: 'c1', name: 'add', input: { a: 1, b: 2 } };
  const agent = createEventAgent([
    { type: 'run_start', runId: 'r1' },
    { type: 'step_start', step: 1 },
    { type: 'text_delta', text: '你好' },
    { type: 'tool_start', call },
    { type: 'tool_end', call, result: { callId: 'c1', content: '3', isError: false } },
    { type: 'step_end', step: 1 },
    { type: 'run_end', reason: 'max_steps' },
  ]);
  const { writers, out, err } = createWriters();

  await streamTurn(agent, 'hi', writers);

  assert.equal(out.join(''), '你好\n');
  assert.equal(err.join(''), '[tool] add 开始\n[tool] add 完成\n[agent] 已达到最大步数，提前停止\n');
});

test('streamTurn 在 read_file 启动日志后附加文件路径', async () => {
  const call = { id: 'c1', name: 'read_file', input: { path: 'README.md' } };
  const agent = createEventAgent([
    { type: 'tool_start', call },
    { type: 'tool_end', call, result: { callId: 'c1', content: 'ok', isError: false } },
    { type: 'run_end', reason: 'completed' },
  ]);
  const { writers, err } = createWriters();

  await streamTurn(agent, '读文件', writers);

  assert.equal(err.join(''), '[tool] read_file 开始 README.md\n[tool] read_file 完成\n');
});

test('streamTurn 清洗工具名与路径中的换行和控制字符', async () => {
  const readCall = {
    id: 'c1',
    name: 'read_file',
    input: { path: 'bad\n[log]\x1b[31m' },
  };
  const fakeNameCall = {
    id: 'c2',
    name: 'evil\n[tool] fake 完成',
    input: {},
  };
  const agent = createEventAgent([
    { type: 'tool_start', call: readCall },
    { type: 'tool_end', call: readCall, result: { callId: 'c1', content: 'ok', isError: false } },
    { type: 'tool_start', call: fakeNameCall },
    { type: 'tool_end', call: fakeNameCall, result: { callId: 'c2', content: 'ok', isError: false } },
    { type: 'run_end', reason: 'completed' },
  ]);
  const { writers, err } = createWriters();

  await streamTurn(agent, '读文件', writers);

  const log = err.join('');
  assert.equal(log.includes('\x1b'), false);
  assert.equal(log.includes('\n[tool] fake'), false);
  assert.equal(log.split('\n').filter((line) => line !== '').length, 4);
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
  const { writers, out, err } = createWriters();

  await streamTurn(agent, 'hi', writers);

  assert.equal(out.join(''), '部分\n');
  assert.match(err.join(''), /\[error\] 网络错误/);
});

test('工具失败输出到 stderr，无文本时 stdout 不追加换行', async () => {
  const call = { id: 'c1', name: 'boom', input: {} };
  const agent = createEventAgent([
    { type: 'run_start', runId: 'r1' },
    { type: 'tool_start', call },
    { type: 'tool_end', call, result: { callId: 'c1', content: '炸了', isError: true } },
    { type: 'run_end', reason: 'completed' },
  ]);
  const { writers, out, err } = createWriters();

  await streamTurn(agent, 'hi', writers);

  assert.equal(out.join(''), '');
  assert.equal(err.join(''), '[tool] boom 开始\n[tool] boom 失败\n');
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
