import { strict as assert } from 'node:assert';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { loadHarnessConfig } from '../../../src/config/index.ts';
import { HarnessError } from '../../../src/errors.ts';
import { ProviderRegistry } from '../../../src/providers/registry.ts';
import { createHarnessFromConfig } from '../../../src/runtime/bootstrap.ts';
import type { HarnessRuntime } from '../../../src/runtime/bootstrap.ts';
import { ToolRegistry } from '../../../src/tools/registry.ts';
import type {
  AgentEvent,
  ChatRequest,
  Provider,
  ProviderEvent,
  ToolDefinition,
} from '../../../src/types.ts';

type ScriptEntry = ProviderEvent[];

class ScriptedProvider implements Provider {
  readonly name = 'scripted';
  readonly requests: ChatRequest[] = [];
  private readonly entries: ScriptEntry[];

  constructor(entries: ScriptEntry[] = []) {
    this.entries = entries;
  }

  enqueue(entry: ScriptEntry): void {
    this.entries.push(entry);
  }

  async *stream(request: ChatRequest): AsyncGenerator<ProviderEvent> {
    this.requests.push(request);
    const next = this.entries.shift();
    if (next === undefined) {
      throw new Error('ScriptedProvider 没有更多预设响应');
    }
    for (const event of next) {
      yield event;
    }
  }
}

interface Workspace {
  project: string;
  home: string;
}

function createWorkspace(t: TestContext): Workspace {
  const root = mkdtempSync(path.join(tmpdir(), 'harness-builtin-integration-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, 'project');
  const home = path.join(root, 'home');
  mkdirSync(path.join(project, '.git'), { recursive: true });
  mkdirSync(path.join(home, '.harness'), { recursive: true });
  return { project, home };
}

function writeConfig(filePath: string, content: string): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, 'utf8');
}

const MODEL_CONFIG = `model: local
models:
  local:
    type: scripted
    baseUrl: https://unused.example.test/v1
    model: fake-model
    apiKeyEnv: TEST_API_KEY
`;

const SHELL_CONFIG = `${MODEL_CONFIG}tools:
  builtin:
    shell:
      enabled: true
`;

interface RuntimeFixture {
  runtime: HarnessRuntime;
  provider: ScriptedProvider;
  tools: ToolRegistry;
  warnings: string[];
  projectRoot: string;
}

async function createRuntime(
  t: TestContext,
  options: {
    provider: ScriptedProvider;
    projectConfig?: string;
    userConfig?: string;
    tools?: ToolRegistry;
    trustProject?: boolean;
  },
): Promise<RuntimeFixture> {
  const ws = createWorkspace(t);
  if (options.userConfig !== undefined) {
    writeConfig(path.join(ws.home, '.harness', 'config.yaml'), options.userConfig);
  }
  if (options.projectConfig !== undefined) {
    writeConfig(path.join(ws.project, '.harness', 'config.yaml'), options.projectConfig);
  }
  const tools = options.tools ?? new ToolRegistry();
  const config = loadHarnessConfig({
    cwd: ws.project,
    home: ws.home,
    env: { TEST_API_KEY: 'fake-key' },
    trustProject: options.trustProject ?? true,
  });
  const registry = new ProviderRegistry();
  registry.register('scripted', { create: () => options.provider });
  const runtime = await createHarnessFromConfig(config, {
    registry,
    tools,
    cwd: ws.project,
    warn: () => {},
  });
  return {
    runtime,
    provider: options.provider,
    tools,
    warnings: config.warnings.map((warning) => `${warning.code}: ${warning.message}`),
    projectRoot: ws.project,
  };
}

async function collectEvents(agent: HarnessRuntime['agent'], input: string): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for await (const event of agent.run(input)) {
    events.push(event);
  }
  return events;
}

function toolEndResults(events: AgentEvent[]) {
  return events.filter(
    (event): event is Extract<AgentEvent, { type: 'tool_end' }> => event.type === 'tool_end',
  );
}

function toolCall(id: string, name: string, input: Record<string, unknown>): ProviderEvent {
  return { type: 'tool_call', call: { id, name, input } };
}

test('默认装配注册四个文件工具与三个记忆工具且不注册 run_shell', async (t) => {
  const fixture = await createRuntime(t, {
    provider: new ScriptedProvider(),
    projectConfig: MODEL_CONFIG,
  });

  const names = fixture.tools.list().map((tool) => tool.name);
  assert.deepEqual(names, [
    'read_file',
    'write_file',
    'edit_file',
    'delete_file',
    'memory__recall',
    'memory__remember',
    'memory__forget',
  ]);
  await fixture.runtime.close();
});

test('开启 shell 后通过 fake Provider 完成写读改删链路', async (t) => {
  const fixture = await createRuntime(t, {
    provider: new ScriptedProvider(),
    projectConfig: SHELL_CONFIG,
  });
  const provider = fixture.provider;
  provider.enqueue([
    toolCall('c1', 'write_file', { path: 'notes/a.txt', content: 'hello world\nsecond line\n' }),
    { type: 'finish', reason: 'tool_calls' },
  ]);
  provider.enqueue([
    toolCall('c2', 'read_file', { path: 'notes/a.txt' }),
    { type: 'finish', reason: 'tool_calls' },
  ]);
  provider.enqueue([
    toolCall('c3', 'edit_file', {
      path: 'notes/a.txt',
      oldString: 'world',
      newString: 'there',
    }),
    { type: 'finish', reason: 'tool_calls' },
  ]);
  provider.enqueue([
    toolCall('c4', 'delete_file', { path: 'notes/a.txt' }),
    { type: 'finish', reason: 'tool_calls' },
  ]);
  provider.enqueue([{ type: 'text_delta', text: 'done' }, { type: 'finish', reason: 'stop' }]);

  const events = await collectEvents(fixture.runtime.agent, 'edit notes');
  const results = toolEndResults(events);
  assert.equal(results.length, 4);
  assert.ok(results.every((event) => !event.result.isError));
  assert.match(results[0]?.result.content ?? '', /"created":true/);
  assert.match(results[1]?.result.content ?? '', /hello world/);
  assert.match(results[2]?.result.content ?? '', /"replacements":1/);
  assert.match(results[3]?.result.content ?? '', /"deleted":true/);

  const messages = fixture.runtime.session.messages;
  assert.equal(messages.length, 10);
  assert.equal(messages[messages.length - 1]?.content[0]?.type, 'text');
  const toolUseIds = messages.flatMap((message) =>
    message.content.filter((block) => block.type === 'tool_use').map((block) => block.id),
  );
  const toolResultIds = messages.flatMap((message) =>
    message.content
      .filter((block) => block.type === 'tool_result')
      .map((block) => block.toolUseId),
  );
  assert.deepEqual(toolResultIds, toolUseIds);

  await fixture.runtime.close();
});

test('路径越界、编辑歧义与 Shell 非零退出均回填为 isError', async (t) => {
  const fixture = await createRuntime(t, {
    provider: new ScriptedProvider(),
    projectConfig: SHELL_CONFIG,
  });
  // 在项目外创建真实文件，确保触发的是路径越界而非文件不存在。
  writeFileSync(path.join(path.dirname(fixture.projectRoot), 'outside.txt'), 'secret', 'utf8');
  await fixture.tools.get('write_file')?.execute(
    { path: 'dup.txt', content: 'x\nx\n' },
    { sessionId: fixture.runtime.session.id, callId: 'setup' },
  );

  const provider = fixture.provider;
  provider.enqueue([
    toolCall('e1', 'read_file', { path: '../outside.txt' }),
    { type: 'finish', reason: 'tool_calls' },
  ]);
  provider.enqueue([
    toolCall('e2', 'edit_file', { path: 'dup.txt', oldString: 'x', newString: 'y' }),
    { type: 'finish', reason: 'tool_calls' },
  ]);
  provider.enqueue([
    toolCall('e3', 'run_shell', {
      command: 'node -e "console.error(\'boom\'); process.exit(2)"',
    }),
    { type: 'finish', reason: 'tool_calls' },
  ]);
  provider.enqueue([{ type: 'text_delta', text: 'handled' }, { type: 'finish', reason: 'stop' }]);

  const events = await collectEvents(fixture.runtime.agent, 'trigger errors');
  const results = toolEndResults(events);
  assert.equal(results.length, 3);
  assert.ok(results.every((event) => event.result.isError));
  assert.match(results[0]?.result.content ?? '', /outside the workspace root/);
  assert.match(results[1]?.result.content ?? '', /matched 2 times/);
  assert.match(results[2]?.result.content ?? '', /exit_code: 2/);
  assert.match(results[2]?.result.content ?? '', /boom/);

  await fixture.runtime.close();
});

test('run_shell 取消会终止命令并以 AbortError 结束 run', async (t) => {
  const fixture = await createRuntime(t, {
    provider: new ScriptedProvider(),
    projectConfig: SHELL_CONFIG,
  });
  fixture.provider.enqueue([
    toolCall('a1', 'run_shell', {
      command: 'node -e "setTimeout(() => {}, 10000)"',
    }),
    { type: 'finish', reason: 'tool_calls' },
  ]);

  const controller = new AbortController();
  const started = Date.now();
  let abortError: unknown;
  try {
    for await (const event of fixture.runtime.agent.run('slow', { signal: controller.signal })) {
      if (event.type === 'tool_start') {
        // 留出时间让 Shell 真正启动，再验证取消会终止子进程树。
        setTimeout(() => controller.abort(), 150);
      }
    }
  } catch (error) {
    abortError = error;
  }
  assert.ok(abortError instanceof Error);
  assert.equal(abortError.name, 'AbortError');
  assert.ok(Date.now() - started < 4000, '取消后应在宽限期前后迅速结束');
  await fixture.runtime.close();
});

test('配置 tools.builtin.readDefaultLimit 控制 read_file 默认页大小', async (t) => {
  const fixture = await createRuntime(t, {
    provider: new ScriptedProvider(),
    projectConfig: `${MODEL_CONFIG}tools:
  builtin:
    readDefaultLimit: 2
`,
  });
  writeFileSync(path.join(fixture.projectRoot, 'lines.txt'), 'one\ntwo\nthree\n', 'utf8');
  fixture.provider.enqueue([
    toolCall('r1', 'read_file', { path: 'lines.txt' }),
    { type: 'finish', reason: 'tool_calls' },
  ]);
  fixture.provider.enqueue([{ type: 'text_delta', text: 'done' }, { type: 'finish', reason: 'stop' }]);

  const events = await collectEvents(fixture.runtime.agent, 'read');
  const results = toolEndResults(events);
  assert.equal(
    results[0]?.result.content,
    '     1\tone\n     2\ttwo\n[truncated: showing lines 1-2; next offset=3]',
  );
  await fixture.runtime.close();
});

test('用户注入同名工具时启动失败并提示关闭内置工具', async (t) => {
  const tools = new ToolRegistry();
  const custom: ToolDefinition = {
    name: 'read_file',
    description: 'custom',
    inputSchema: { type: 'object' },
    execute: () => 'custom',
  };
  tools.register(custom);

  await assert.rejects(
    createRuntime(t, {
      provider: new ScriptedProvider(),
      projectConfig: MODEL_CONFIG,
      tools,
    }),
    (error: unknown) => {
      assert.ok(error instanceof HarnessError);
      assert.equal(error.code, 'TOOL_ALREADY_REGISTERED');
      assert.match(error.message, /tools\.builtin\.enabled/);
      return true;
    },
  );
});

test('未信任项目配置里的 tools 被忽略，产生告警且不注册 run_shell', async (t) => {
  const fixture = await createRuntime(t, {
    provider: new ScriptedProvider(),
    userConfig: MODEL_CONFIG,
    projectConfig: `tools:
  builtin:
    shell:
      enabled: true
`,
    trustProject: false,
  });

  const names = fixture.tools.list().map((tool) => tool.name);
  assert.ok(!names.includes('run_shell'));
  assert.ok(
    fixture.warnings.some(
      (warning) =>
        warning.startsWith('CONFIG_UNTRUSTED_PROJECT_IGNORED') && warning.includes('tools'),
    ),
  );
  await fixture.runtime.close();
});
