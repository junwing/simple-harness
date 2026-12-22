# learn-agent

一个从零实现的**通用 Agent 运行时库**（TypeScript），并附带一个轻量交互式 CLI。

- **纯 TypeScript、零运行时依赖**：不使用 LangChain、Vercel AI SDK、OpenAI Agents SDK 等现成 agent 框架，运行时只依赖 Node 内置能力（`fetch`、`node:readline` 等）。
- **核心能力**：Agent loop、工具注册与参数校验、OpenAI 兼容流式 Provider、会话历史、事件流与取消。
- **可复用**：核心以库的形式导出，CLI 只是其中一种使用方式。

项目架构与开发约定见 [AGENT.md](./AGENT.md)。

## 环境要求

- Node.js **>= 24**（直接使用 Node 原生 TypeScript 类型剥离运行 `.ts` 源码）
- pnpm（`package.json` 的 `packageManager` 字段锁定 pnpm 版本，可用 corepack 启用）

## 安装与常用命令

```bash
pnpm install        # 安装开发依赖（仅 typescript 与 @types/node）
pnpm start          # 以源码方式启动 CLI，等价于 node src/cli.ts
pnpm test           # 运行全部测试（node --test，不访问真实网络）
pnpm typecheck      # 类型检查
pnpm build          # 编译到 dist/（JS + .d.ts）
```

构建后也可以直接运行编译产物：

```bash
node dist/cli.js
```

## 配置大模型

模型接入使用 **OpenAI 兼容的 Chat Completions 流式接口**。CLI 从以下环境变量读取配置：

| 环境变量 | 必填 | 说明 |
| --- | --- | --- |
| `HARNESS_BASE_URL` | 是 | API 基础地址，例如 `https://api.openai.com/v1`（实际请求会拼接 `/chat/completions`） |
| `HARNESS_API_KEY` | 是 | API 密钥，以 `Authorization: Bearer <key>` 发送 |
| `HARNESS_MODEL` | 是 | 模型名，例如 `gpt-4o-mini` |

示例：

```bash
export HARNESS_BASE_URL="https://api.openai.com/v1"
export HARNESS_API_KEY="sk-your-key"
export HARNESS_MODEL="gpt-4o-mini"

pnpm start
```

只要服务兼容 OpenAI Chat Completions 的流式响应（SSE）与工具调用格式，就可以替换为其他服务地址和模型名。

## 使用 CLI

```bash
pnpm start
```

启动后直接输入问题并回车即可，模型文本会流式输出。内置命令：

- `/clear`：清空当前会话历史
- `/exit`：退出（也可以用 Ctrl+D 结束输入）

输出约定：

- 模型回复文本写入 **stdout**；提示符、工具调用状态、错误与提示写入 **stderr**，方便将模型文本重定向到文件：`pnpm start > reply.txt`。
- 缺少必要环境变量时会列出缺失项，并以退出码 `1` 退出。
- 单轮请求失败只打印 `[error] ...`，REPL 会继续接受下一条输入。
- CLI 默认**不注册任何工具**，核心库也不内置文件 / Shell 等有副作用的工具。

## 作为库使用

源码中的公共 API 统一从 [src/index.ts](./src/index.ts) 导出。Node 24 可直接运行 `.ts` 文件。

### 最简示例

在项目根目录创建 `demo.ts`：

```ts
import { OpenAICompatibleProvider, createAgent } from './src/index.ts';

const provider = new OpenAICompatibleProvider({
  baseUrl: process.env.HARNESS_BASE_URL ?? 'https://api.openai.com/v1',
  apiKey: process.env.HARNESS_API_KEY ?? '',
  model: process.env.HARNESS_MODEL ?? 'gpt-4o-mini',
});

const agent = createAgent({
  provider,
  system: '你是一个简洁的助手。',
});

for await (const event of agent.run('用一句话介绍这个项目')) {
  if (event.type === 'text_delta') {
    process.stdout.write(event.text);
  }
}
process.stdout.write('\n');
```

运行：

```bash
node demo.ts
```

同一个 `agent` 多次调用 `run()` 会共享默认的 `InMemorySession`，历史消息会自动带入后续请求；也可以自己传入 `session` 管理多轮对话。

### 自定义工具

用 `ToolDefinition` 定义工具，注册到 `ToolRegistry` 后传给 `createAgent`：

```ts
import { OpenAICompatibleProvider, ToolRegistry, createAgent } from './src/index.ts';
import type { ToolDefinition } from './src/index.ts';

const wordCount: ToolDefinition<{ text: string }, number> = {
  name: 'word_count',
  description: '统计输入文本的字符数',
  inputSchema: {
    type: 'object',
    properties: { text: { type: 'string' } },
    required: ['text'],
  },
  execute: ({ text }) => text.length,
};

const tools = new ToolRegistry();
tools.register(wordCount);

const provider = new OpenAICompatibleProvider({
  baseUrl: process.env.HARNESS_BASE_URL ?? 'https://api.openai.com/v1',
  apiKey: process.env.HARNESS_API_KEY ?? '',
  model: process.env.HARNESS_MODEL ?? 'gpt-4o-mini',
});

const agent = createAgent({
  provider,
  tools,
  system: '需要统计字符数时调用 word_count 工具。',
});

for await (const event of agent.run('“hello world”一共有多少个字符？')) {
  if (event.type === 'text_delta') {
    process.stdout.write(event.text);
  } else if (event.type === 'tool_end') {
    process.stderr.write(`[tool] ${event.call.name} -> ${event.result.content}\n`);
  }
}
process.stdout.write('\n');
```

不联网的完整示例见 [examples/custom-tool.ts](./examples/custom-tool.ts)，直接运行即可看到完整的工具调用循环与会话消息：

```bash
node examples/custom-tool.ts
```

工具参数校验只支持 JSON Schema 子集：`type`、`properties`、`required`、`items`、`enum`。工具执行出错、参数不合法或工具未注册时，错误会以 `isError: true` 的 `tool_result` 回填给模型，让模型自行恢复，不会中断本次运行。

## 核心 API

| API | 说明 |
| --- | --- |
| `OpenAICompatibleProvider` | OpenAI 兼容流式 Provider；配置 `baseUrl`、`apiKey`、`model`，`fetch` 可注入以便测试 |
| `Provider` | Provider 接口；实现 `stream(request, signal)` 即可接入其他模型服务 |
| `createAgent(options)` | 创建 Agent；`options` 支持 `provider`、`tools`、`system`、`maxSteps`（默认 16）、`session`、`maxTokens`、`temperature` |
| `agent.run(input, { signal })` | 执行一轮对话，返回 `AgentEvent` 异步迭代流 |
| `ToolDefinition` / `ToolRegistry` | 工具定义与注册表（`register` / `get` / `list`） |
| `InMemorySession` | 内存会话，提供 `id`、`messages`、`append`、`clear` |
| `validateValue` | JSON Schema 子集校验，错误路径形如 `$.user.name`、`$[1]` |
| `HarnessError` / `ProviderError` | 框架错误基类与 Provider 层错误 |

`agent.run()` 的事件顺序：

```text
run_start → [step_start → text_delta* → (tool_start → tool_end)* → step_end]* → run_end
```

- `run_end.reason` 为 `completed` 或 `max_steps`；累计 `usage` 会随 `run_end` 返回。
- 达到 `maxSteps` 时仍会执行完最后一步的工具并回填结果，保证 `tool_use` 与 `tool_result` 始终配对。
- 传入 `AbortSignal` 可取消运行，取消时抛出 `AbortError`；Provider 异常等致命错误直接抛出，不会写入未完成的 assistant 消息。

## 目录结构

```text
src/
├── index.ts                 # 公共 API 出口
├── types.ts                 # 消息、工具、Provider、事件类型
├── errors.ts                # HarnessError / ProviderError
├── session.ts               # Session / InMemorySession
├── agent.ts                 # createAgent / Agent loop
├── cli.ts                   # 交互式 CLI
├── tools/
│   ├── registry.ts          # ToolRegistry
│   └── schema.ts            # 轻量 JSON Schema 校验
└── providers/
    └── openai-compatible.ts # OpenAI 兼容流式 Provider
examples/
└── custom-tool.ts           # 离线自定义工具示例
test/                        # 单元测试与示例测试
```

## 当前范围

当前版本聚焦最小可用的通用 Agent 运行时，以下内容**暂不支持**：Web UI、多 Agent 编排、MCP、会话持久化、权限审批、上下文压缩、工具并行执行、内置文件 / Shell 等具体工具。
