import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import type { Agent } from '../src/agent.ts';
import { loadConfig, runRepl, streamTurn } from '../src/cli.ts';
import type { CliWriters } from '../src/cli.ts';
import { HarnessError } from '../src/errors.ts';
import { InMemorySession } from '../src/session.ts';
import type { AgentEvent } from '../src/types.ts';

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
