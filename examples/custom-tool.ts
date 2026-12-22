/**
 * 自定义工具示例（不访问真实网络，可直接运行）：
 * 1. 用脚本化 Provider 模拟模型先请求调用 get_weather 工具；
 * 2. Agent 执行工具并回填结果，模型再给出最终回答。
 *
 * 运行：node examples/custom-tool.ts
 */
import { createAgent, InMemorySession, ToolRegistry } from '../src/index.ts';
import type { Provider, ProviderEvent, ToolDefinition } from '../src/index.ts';

interface WeatherInput {
  city: string;
}

const WEATHER: Record<string, string> = {
  北京: '晴，25℃',
  上海: '多云，22℃',
};

const getWeatherTool: ToolDefinition<WeatherInput, string> = {
  name: 'get_weather',
  description: '查询指定城市的天气',
  inputSchema: {
    type: 'object',
    properties: {
      city: { type: 'string', description: '城市名称，例如 北京' },
    },
    required: ['city'],
  },
  execute: ({ city }) => {
    const weather = WEATHER[city];
    if (weather === undefined) {
      throw new Error(`暂无 ${city} 的天气数据`);
    }
    return `${city}：${weather}`;
  },
};

/** 按顺序回放预设事件的 Provider，用于离线演示一次工具调用循环。 */
class ScriptedProvider implements Provider {
  readonly name = 'scripted';
  private readonly turns: ProviderEvent[][];
  private index = 0;

  constructor(turns: ProviderEvent[][]) {
    this.turns = turns;
  }

  async *stream(): AsyncGenerator<ProviderEvent> {
    const events = this.turns[this.index];
    this.index += 1;
    if (events === undefined) {
      throw new Error('没有更多预设模型响应');
    }
    for (const event of events) {
      yield event;
    }
  }
}

const tools = new ToolRegistry();
tools.register(getWeatherTool);

const provider = new ScriptedProvider([
  [
    { type: 'text_delta', text: '我来查询一下北京的天气。\n' },
    { type: 'tool_call', call: { id: 'call_1', name: 'get_weather', input: { city: '北京' } } },
    { type: 'finish', reason: 'tool_calls' },
  ],
  [
    { type: 'text_delta', text: '北京当前晴，气温 25℃。\n' },
    { type: 'usage', usage: { inputTokens: 42, outputTokens: 16 } },
    { type: 'finish', reason: 'stop' },
  ],
]);

const agent = createAgent({
  provider,
  tools,
  system: '你是一个简洁的天气助手。',
  session: new InMemorySession('example-session'),
});

for await (const event of agent.run('北京天气怎么样？')) {
  if (event.type === 'text_delta') {
    process.stdout.write(event.text);
  } else if (event.type === 'tool_start') {
    process.stdout.write(`[调用工具] ${event.call.name}(${JSON.stringify(event.call.input)})\n`);
  } else if (event.type === 'tool_end') {
    const status = event.result.isError ? '（失败）' : '';
    process.stdout.write(`[工具结果] ${event.result.content}${status}\n`);
  } else if (event.type === 'run_end') {
    process.stdout.write(`[结束] reason=${event.reason}\n`);
  }
}

process.stdout.write('\n--- 会话消息 ---\n');
for (const message of agent.session.messages) {
  const summary = message.content
    .map((block) => {
      if (block.type === 'text') {
        return `text:${JSON.stringify(block.text)}`;
      }
      if (block.type === 'tool_use') {
        return `tool_use:${block.name}`;
      }
      return `tool_result:${JSON.stringify(block.content)}`;
    })
    .join(' | ');
  process.stdout.write(`${message.role}: ${summary}\n`);
}
