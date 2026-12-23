# learn-agent

一个从零实现的**通用 Agent 运行时库**（TypeScript），并附带一个轻量交互式 CLI。

- **纯 TypeScript、零框架依赖**：不使用 LangChain、Vercel AI SDK、OpenAI Agents SDK 等现成 agent 框架；运行时仅依赖 Node 内置能力与通用 YAML 解析器 `yaml`。
- **核心能力**：Agent loop、工具注册与参数校验、OpenAI 兼容流式 Provider、会话历史、事件流与取消。
- **可复用**：核心以库的形式导出，CLI 只是其中一种使用方式。

项目架构与开发约定见 [AGENT.md](./AGENT.md)。

## 环境要求

- Node.js **>= 24**（直接使用 Node 原生 TypeScript 类型剥离运行 `.ts` 源码）
- pnpm（`package.json` 的 `packageManager` 字段锁定 pnpm 版本，可用 corepack 启用）

## 安装与常用命令

```bash
pnpm install        # 安装依赖（typescript、@types/node 与 yaml）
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

模型接入使用 **OpenAI 兼容的 Chat Completions 流式接口**。配置优先级为：

```text
CLI 参数 > 环境变量 > .harness/config.local.yaml > 项目 .harness/config.yaml > 用户 ~/.harness/config.yaml > 内置默认值
```

完整示例见 [.harness/config.example.yaml](./.harness/config.example.yaml)，复制为 `.harness/config.yaml` 即可使用。个人覆盖与密钥放在 `.harness/config.local.yaml`（已 `.gitignore`）；项目级配置禁止明文 `apiKey`，请使用 `apiKeyEnv` 引用环境变量。

```yaml
version: 1
defaultProfile: code

profiles:
  code:
    model: main
    agent:
      maxSteps: 24

models:
  main:
    type: openai-compatible
    baseUrl: https://api.openai.com/v1
    model: gpt-4o-mini
    apiKeyEnv: HARNESS_API_KEY
```

CLI 选项：

| 选项 | 说明 |
| --- | --- |
| `--config <path>` | 指定配置文件（跳过自动发现） |
| `--profile <name>` | 选择 profile（切换模型与运行时参数） |
| `--model <id>` | 指定模型定义 id |
| `-h, --help` | 显示用法 |

不使用配置文件时仍兼容环境变量：

```bash
export HARNESS_BASE_URL="https://api.openai.com/v1"
export HARNESS_API_KEY="sk-your-key"
export HARNESS_MODEL="gpt-4o-mini"

pnpm start
```

其他环境变量：`HARNESS_CONFIG`（等价 `--config`）、`HARNESS_PROFILE`（选择 profile）；`HARNESS_BASE_URL` / `HARNESS_MODEL` 覆盖最终所选模型的连接信息。已配置模型时，`HARNESS_API_KEY` 仅在模型条目未声明 `apiKey` / `apiKeyEnv` 时兜底。

只要服务兼容 OpenAI Chat Completions 的流式响应（SSE）与工具调用格式，就可以替换为其他服务地址和模型名。

### 会话持久化

`session.storage` 支持 `memory`（默认）与 `file`：

```yaml
session:
  storage: file
  dir: .harness/sessions
```

- `file` 存储会在会话目录下为每个会话生成 `<id>.jsonl`：首行是 meta 记录，其后逐条追加 message / `clear` 记录；`/clear` 追加 clear 标记而非截断文件，便于审计与回放。
- 会话目录默认 `<projectRoot>/.harness/sessions`，已加入 `.gitignore`。
- 回放时忽略末尾不完整记录与未知记录类型并告警，保证升级或异常中断后仍可继续使用。

## 使用 CLI

```bash
pnpm start
# 或指定配置文件 / profile / 模型定义
pnpm start -- --profile code
```

启动后直接输入问题并回车即可，模型文本会流式输出。内置命令：

- `/clear`：清空当前会话历史
- `/exit`：退出（也可以用 Ctrl+D 结束输入）

输出约定：

- 模型回复文本写入 **stdout**；提示符、工具调用状态、错误与提示写入 **stderr**，方便将模型文本重定向到文件：`pnpm start > reply.txt`。
- 配置解析失败（文件缺失、校验错误、缺少必要环境变量等）会打印具体原因并以退出码 `1` 退出；`--help` 输出用法。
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
| `FileSession` / `createSessionFactory` | JSONL 文件会话与按 `storage` 创建会话的工厂；`createHarnessFromConfig` 传入 `sessionId` 可续接已有文件会话 |
| `loadHarnessConfig(options)` | 加载分层 YAML / 环境变量 / CLI 配置，返回只读 `ResolvedConfig` |
| `createHarnessFromConfig(config, deps)` | 按配置装配 `provider`、`session` 与 `agent`；可注入 `fetch`、`tools`、`registry`、`sessionId` |
| `ProviderRegistry` / `createDefaultProviderRegistry` | 按模型 `type` 创建 Provider（内置 `openai-compatible`），可注册新类型 |
| `validateValue` | JSON Schema 子集校验，错误路径形如 `$.user.name`、`$[1]` |
| `HarnessError` / `ProviderError` / `ConfigError` | 框架错误基类、Provider 层错误与配置错误 |
| `redactConfig` | 生成脱敏后的配置副本，用于日志与错误展示 |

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
├── errors.ts                # HarnessError / ProviderError / ConfigError
├── agent.ts                 # createAgent / Agent loop
├── cli.ts                   # 交互式 CLI（parseArgs + loadHarnessConfig + bootstrap）
├── config/                  # 分层 YAML 配置：发现、解析、校验、合并、解析 profile 与密钥
├── session/
│   ├── types.ts             # Session / SessionFactory 接口
│   ├── memory.ts            # InMemorySession
│   ├── file.ts              # FileSession（JSONL 持久化）
│   └── factory.ts           # createSessionFactory
├── runtime/
│   └── bootstrap.ts         # createHarnessFromConfig 运行时装配
├── tools/
│   ├── registry.ts          # ToolRegistry
│   └── schema.ts            # 轻量 JSON Schema 校验
└── providers/
    ├── registry.ts          # ProviderRegistry
    └── openai-compatible.ts # OpenAI 兼容流式 Provider
.harness/
└── config.example.yaml      # 项目级配置示例
examples/
└── custom-tool.ts           # 离线自定义工具示例
test/                        # 单元测试与示例测试
```

## 当前范围

当前版本支持分层 YAML 配置、多模型 profile、`openai-compatible` Provider 与 JSONL 文件会话持久化。以下内容**暂不支持**：Web UI、多 Agent 编排、数据库形式的会话存储、权限审批、上下文压缩、工具并行执行、内置文件 / Shell 等具体工具。`skills` 与 `mcp` 配置段已预留结构，运行时能力尚未接入。
