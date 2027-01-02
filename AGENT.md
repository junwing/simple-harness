# AGENT.md

> 本文件是本仓库的工作指南与架构约定，面向在本仓库工作的 AI 编码 agent 和人类协作者。
> 每次开始任务前先阅读本文；实现与本文冲突时，先向用户确认或先更新本文。

## 1. 项目概述

本项目从零实现一个**通用 Agent 运行时库**（TypeScript），并附带一个轻量 CLI 用于演示和调试。

- **定位**：可复用的库，提供 agent loop、工具系统、模型 Provider 抽象、会话管理与事件流。
- **实现方式**：纯 TypeScript，**不使用任何现成的 agent harness / agent SDK 框架**。
- **依赖策略**：**零框架依赖**；运行时仅允许通用基础解析依赖 `yaml` 与 Node 内置能力（`fetch`、`node:readline`、`node:util` 等）。
- **当前进度**：以第 8 节路线图与仓库实际代码为准；不要提前实现后续阶段。

## 2. 硬约束

以下约束不可擅自放宽，确需调整时先征得用户同意并更新本文。

1. **禁止使用现成 harness / agent 框架**：如 LangChain、LangGraph、Vercel AI SDK、OpenAI Agents SDK、Mastra、Claude Agent SDK、AutoGen、CrewAI 等。模型接口直接用 `fetch` 调用。
2. **零框架依赖与最小运行时依赖**：核心库（根包）运行时仅允许 `yaml`，禁止引入任何业务相关或 Agent / Harness 框架类依赖；核心库 `devDependencies` 仅允许 `typescript` 和 `@types/node`。Web 接入层代码必须放在独立 workspace 包（`packages/contract`、`server/`、`web/`），可在各自 `package.json` 中声明依赖，但不得被核心库导入。
3. **纯 ESM + 原生 TS 执行**：`"type": "module"`；依赖 Node 原生类型剥离能力运行 `.ts` 源码，因此：
   - 仅使用**可擦除**的 TS 语法：禁止 `enum`、`namespace`、构造函数参数属性、旧式装饰器；
   - 相对导入必须写 `.ts` 扩展名（由 `tsconfig` 在构建时改写为 `.js`）；
   - 类型导入使用 `import type`。
4. **Node 版本**：开发与运行要求 Node >= 24（当前环境 v24.12.0）。
5. **公共 API 统一从 `src/index.ts` 导出**：`index.ts` 只做重导出；CLI、examples、测试从公共入口导入；仓库内部模块之间按第 4 节依赖方向直接导入具体模块，不经过 `index.ts`。
6. **测试不访问真实网络与真实模型**：Provider 测试注入 fake `fetch`；Agent 测试注入 fake `Provider`。

## 3. 工作流程

- 开始任务前：阅读本文件、查看现有代码与测试。
- 严格按路线图阶段推进，不触碰未分配阶段的内容；范围外的改进不做。
- 遇到需要决策但信息不足的点，停下来询问用户，不要自行假设。
- 完成标准（Definition of Done）：
  - `pnpm typecheck` 通过；
  - `pnpm test` 通过；
  - 新增行为有对应测试；
  - 公共 API、目录结构、命令或约束发生变化时同步更新本文件。
- 修改公共接口时保持最小化，不做投机性抽象，不为假设的后续需求预留扩展点。
- 不要在本文件中记录进度日志、临时调试信息或个人笔记。

## 4. 架构与模块边界

依赖方向（禁止反向依赖，禁止循环依赖）：

```
types / errors
   ↑        ↑          ↑
 tools    session    config（errors + tools/schema + tools/builtin/types）
   ↑        ↑          ↑
 agent   providers/registry   skills / mcp
      ↑        ↑                   ↑
   runtime/bootstrap
          ↑
         cli            (examples 仅依赖 src/index.ts)
```

- `types.ts`：核心数据类型（消息、内容块、工具、Provider、事件）。
- `errors.ts`：错误类型。
- `session/`：`Session` 接口、`InMemorySession`、JSONL `FileSession` 与 `SessionFactory`（按 `storage` 创建或回放会话）。
- `tools/`：工具注册表、轻量 JSON Schema 校验与内置默认工具（`tools/builtin/`）。
- `config/`：分层 YAML / 环境变量配置的发现、解析、校验、合并、profile、密钥解析与 `tools.builtin` 配置；仅 `parser.ts` 引用 `yaml`，只产出只读 `ResolvedConfig`，不创建运行时对象。
- `providers/`：Provider 接口实现与 `ProviderRegistry`（按 `type` 创建 Provider，内置 `openai-compatible` 与 `anthropic`）。
- `skills/`：原生支持官方 Agent Skills：`parse.ts` 纯函数严格校验 `SKILL.md` frontmatter，`SkillRegistry` 产出按名称排序的索引卡（不注入正文）与三个全局工具 `skill__use` / `skill__read_file` / `skill__run_script`；`scripts/` 通过子进程执行，**不加载任何 Skill 侧模块**（检测到 `tools.mjs` 只告警忽略）。
- `mcp/`：`McpManager`、最小 JSON-RPC 2.0 客户端与 stdio / HTTP 传输，产出 `mcp__<serverId>__<tool>` 工具。
- `agent.ts`：核心 agent loop。
- `runtime/bootstrap.ts`：异步 Composition Root，按 `ResolvedConfig` 装配 Provider、Session、内置默认工具、Skills / MCP 工具与 Agent，并通过 `runtime.close()` 关闭 MCP 连接。
- `cli.ts`：交互式 CLI，使用 `node:util.parseArgs` 解析参数，只做参数解析、配置加载、运行时启动/关闭与事件渲染。
- 核心库内置一组默认工具（`read_file`、`write_file`、`edit_file`、`delete_file` 与默认关闭的 `run_shell`），可通过 `tools.builtin` 配置关闭；网络等其余业务工具不内置。

目标目录结构：

```
.
├── AGENT.md
├── package.json
├── tsconfig.json
├── tsconfig.build.json
├── .harness/
│   └── config.example.yaml      # 项目级配置示例
├── docs/
│   ├── config-design.md         # 配置方案设计
│   ├── builtin-tools-design.md  # 默认内置工具方案设计
│   ├── web-ui-plan3-guide.md    # Web UI 接入实施手册（方案三）
│   └── pr-2-review-archive.md   # PR #2 评审意见归档、关键决策与整改跟踪
├── packages/
│   └── contract/                # @harness/web-contract：Web 接入层共享契约
├── server/                      # @harness/web-server：BFF 服务
├── web/                         # @harness/web-client：React SPA
├── src/
│   ├── index.ts                 # 公共 API 出口
│   ├── types.ts                 # 核心类型
│   ├── errors.ts                # 错误定义
│   ├── sse.ts                   # 共享 SSE 解析（Provider 与 MCP HTTP 复用）
│   ├── session/
│   │   ├── types.ts             # Session / SessionFactory
│   │   ├── memory.ts            # InMemorySession
│   │   ├── file.ts              # FileSession（JSONL）
│   │   └── factory.ts           # createSessionFactory
│   ├── agent.ts                 # createAgent / Agent loop
│   ├── cli.ts                   # CLI 入口
│   ├── config/                  # 分层配置加载与解析
│   ├── skills/
│   │   ├── types.ts             # Skill 类型
│   │   ├── parse.ts             # 官方规范 frontmatter 解析纯函数（公共导出）
│   │   ├── registry.ts          # SkillRegistry：扫描、索引卡与工具装配
│   │   ├── resources.ts         # 资源清单与 NUL 二进制判定
│   │   ├── tools.ts             # skill__use / skill__read_file / skill__run_script
│   │   └── index.ts
│   ├── memory/
│   │   ├── types.ts             # Memory 数据模型、硬常量与校验/转义辅助
│   │   ├── store.ts             # FileMemoryStore：回放、索引、写队列、路径围栏、告警
│   │   ├── prompt.ts            # renderMemoryPrompt：索引卡渲染与预算截断
│   │   ├── tools.ts             # createMemoryTools：memory__recall / remember / forget
│   │   └── index.ts
│   ├── mcp/
│   │   ├── types.ts             # MCP 传输抽象
│   │   ├── protocol.ts          # JSON-RPC 辅助
│   │   ├── client.ts            # McpClient
│   │   ├── stdio.ts             # stdio 传输
│   │   ├── http.ts              # HTTP 传输
│   │   ├── manager.ts           # McpManager
│   │   └── index.ts
│   ├── runtime/
│   │   └── bootstrap.ts         # createHarnessFromConfig（异步）
│   ├── tools/
│   │   ├── registry.ts          # ToolRegistry
│   │   ├── schema.ts            # JSON Schema 轻量校验
│   │   ├── utf8.ts              # sliceUtf8Prefix（UTF-8 前缀安全截断纯函数）
│   │   ├── result-store.ts      # 大工具结果外置（offloadToolResult、独立 realpath 围栏、损坏残留缓存）
│   │   └── builtin/             # 默认内置工具
│   │       ├── types.ts         # 工具名与默认值/上限常量
│   │       ├── workspace.ts     # 工作区根目录与路径围栏
│   │       ├── text-read.ts     # 行式文本流式读取（read_file / skill__read_file 共用）
│   │       ├── process.ts       # 共享进程内核：spawn、进程组、超时取消、输出预算
│   │       ├── fs-tools.ts      # read_file / write_file / edit_file / delete_file
│   │       ├── shell.ts         # run_shell
│   │       └── index.ts         # createBuiltinTools
│   └── providers/
│       ├── registry.ts          # ProviderRegistry
│       ├── retry.ts             # 请求超时与重试退避
│       ├── openai-compatible.ts # OpenAI 兼容流式 Provider
│       └── anthropic.ts         # Anthropic Messages 流式 Provider
├── test/                        # 与 src 镜像的单元/集成测试
└── examples/                    # 可运行示例
```

### 4.1 消息模型

采用与厂商无关的规范格式：消息只有 `user` / `assistant` 两种角色，system prompt 独立传递；工具调用与结果以内容块表示。

```ts
export type ContentBlock =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
  | { type: 'tool_result'; toolUseId: string; content: string; isError?: boolean };

export interface Message {
  role: 'user' | 'assistant';
  content: ContentBlock[];
}
```

- assistant 消息可包含 `text` 和 `tool_use` 块。
- 工具结果作为紧随其后的 `user` 消息中的 `tool_result` 块写入会话（与对应 `tool_use.id` 配对）。
- 各 Provider 负责把规范格式翻译成目标 API 的实际格式。

### 4.2 工具系统

```ts
export type JsonSchema = {
  type?: SchemaType | SchemaType[]; // 允许 ['string', 'null'] 这样的联合类型
  description?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  enum?: unknown[];
  anyOf?: JsonSchema[];
  const?: unknown;
  $ref?: string;               // 本地引用，如 #/$defs/Filter
  $defs?: Record<string, JsonSchema>;
  definitions?: Record<string, JsonSchema>;
  additionalProperties?: boolean | JsonSchema;
  allOf?: JsonSchema[];
  oneOf?: JsonSchema[];
  not?: JsonSchema;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
};

export interface ToolSpec {
  name: string;
  description: string;
  inputSchema: JsonSchema;
}

export interface ToolContext {
  sessionId: string;
  callId: string;
  signal?: AbortSignal;
}

export interface ToolDefinition<Input = unknown, Output = unknown> extends ToolSpec {
  execute(input: Input, context: ToolContext): Promise<Output> | Output;
}

export class ToolRegistry {
  register(tool: ToolDefinition): void;
  get(name: string): ToolDefinition | undefined;
  list(): ToolSpec[];
}
```

- 校验器实现上述 schema 子集：`type`、`properties`、`required`、`items`、`maxItems`、`enum`、`anyOf`、`oneOf`、`allOf`、`not`、`const`、本地 `$ref`（`#/$defs/...` / `#/definitions/...`，带环检测）、`additionalProperties`、`minimum` / `maximum`、`minLength` / `maxLength`、`pattern`，并支持布尔子 schema（`true` 不约束、`false` 恒拒绝）；`format` 等未列出的注解关键字忽略。无法解析或成环的 `$ref`、元组 `items`、非法 `pattern`、非法 `type` 按校验失败报错，不静默放行。
- 注册期静态检查（`validateSchema`）：检查元组 `items`、无法解析 / 成环的 `$ref`、非法 `pattern`、非法 `type`（须为已知 `SchemaType` 或其非空数组）、`not` 恒失败形态（`not: {}` / `not: true`），以及 `required`（非空字符串数组）、`enum`（数组）、`properties`（对象）、`additionalProperties`（布尔或对象）、`anyOf` / `oneOf` / `allOf`（数组）等形态；合法布尔子 schema 正常放行。`ToolRegistry.register` 不通过时抛 `TOOL_SCHEMA_INVALID`，Skills / MCP 适配层告警跳过该工具，避免注册成功后每次调用必然失败。
- 工具名必须满足 `^[a-zA-Z0-9_-]{1,64}$`（模型侧函数名约束）；不满足时 `ToolRegistry.register` 报 `TOOL_NAME_INVALID`，Skills / MCP 适配层需先告警跳过。
- 工具执行默认**顺序**执行，保证结果与事件顺序确定；并行执行不在当前范围内。
- 工具输出转字符串规则：`string` 原样返回；`undefined` 转 `''`；其余 `JSON.stringify`。
- 工具入参校验前先按 schema 做标量字符串归一化（`coerceToolArguments`，同时从 `src/index.ts` 导出，供自建 loop 复用）：当目标 schema 只接受 `integer` / `number` / `boolean` 时，把模型传入的数字字符串（如 `{"offset": "201"}`）或布尔字符串（`"true"` / `"false"`）转为对应类型；schema 接受 `string`、字符串无法安全转换或数字含多余前导零（如 `"007"`）时保持原样，由 `validateValue` 严格报错。归一化在写入会话与产出事件前完成，因此 `tool_use.input`、`tool_start`/`tool_end` 与实际执行入参一致；该机制对所有已注册工具生效，工具可通过 `ToolDefinition.coerceArguments: false` 显式关闭。仅处理带明确 `type` 的标量及 `properties` / `items` / `$ref`，`anyOf` / `oneOf` / `allOf` 与 `additionalProperties` 子 schema 仍按严格类型校验。该转换仅作用于工具入参，不影响配置层校验。
- 大工具结果外置：仅对 `tool.execute` 的返回值（成功或失败，保留 `isError`）应用 `offloadToolResult`（未知工具/参数校验失败等兜底错误路径不外置）；`tools.results` 默认 `offloadThresholdBytes: 16384`、`previewBytes` 未显式配置时取 `min(4096, 阈值)`（阈值 0 取 4096）、`dir: .harness/results`；超过阈值时按内容 SHA-256 写入 `<dir>/<sha256>.txt`（`O_EXCL | O_NOFOLLOW`、0o600、同一 fd 校验普通文件、fsync；已存在文件校验大小与哈希后幂等复用；损坏残留记入进程内 `damagedPaths` 仅告警一次，后续静默降级），`tool_end` 事件与会话 `tool_result` 中替换为 `[tool result stored: N bytes]`、`file: <绝对路径>`、`preview (first P bytes):`、预览与 `[omitted X bytes; inspect the file with run_shell (e.g. jq/python) or read_file offset/limit]`；任何文件系统错误或路径围栏失败（`dir` 必须是 `projectRoot` 的严格子目录，路径段不得为符号链接，缺失目录按 0o700 创建后复核 realpath）不抛错，`warn('工具结果外置失败，已回退为原样返回：<message>')` 后原样返回。`.harness/results/` 已加入 `.gitignore`，可手工 `rm -rf` 清理（stub 引用的旧文件丢失后模型读取会报错，可接受）。
- 工具失败不是致命错误：未知工具、参数校验失败、`validateValue` 自身异常（schema 形态异常）、`execute` 抛错，都转成 `isError: true` 的 `tool_result` 回填给模型，让模型自行恢复。
- 取消发生在工具执行期间时，为所有未回填的 `tool_use` 补 `isError: true` 的 `tool_result`（content 为 `Tool call cancelled`），保证会话历史始终成对；`buildRequest` 还会为回放/异常中断产生的悬空 `tool_use` 临时补合成结果（不修改会话历史）。

### 4.3 Provider 抽象

```ts
export interface Usage {
  inputTokens: number; // 总输入 token（含缓存读写）
  outputTokens: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
}

export interface ToolCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
}

export interface ChatRequest {
  system?: string;
  messages: Message[];
  tools?: ToolSpec[];
  maxTokens?: number;
  temperature?: number;
}

export type ProviderEvent =
  | { type: 'text_delta'; text: string }
  | { type: 'reasoning_delta'; text: string }
  | { type: 'tool_call'; call: ToolCall }
  | { type: 'usage'; usage: Usage }
  | { type: 'finish'; reason: 'stop' | 'tool_calls' | 'max_tokens' };

export interface Provider {
  readonly name: string;
  stream(request: ChatRequest, signal?: AbortSignal): AsyncIterable<ProviderEvent>;
}
```

- Provider 自身持有端点、模型名、密钥等配置；不在 `ChatRequest` 中传模型配置。
- 流式细节（SSE 解析、工具调用参数分片累积、错误码映射）全部封装在具体 Provider 内；Agent 只消费规范化的 `ProviderEvent` 流，不感知厂商格式。
- 内置实现：`OpenAICompatibleProvider`（Chat Completions）与 `AnthropicProvider`（Messages API），配置 `baseUrl`、`apiKey`、`model`，`fetch` 可注入以便测试；SSE 解析共享根目录 `sse.ts`。非 2xx 响应抛出 `ProviderError`（包含状态码与截断后的响应体）；任何日志与错误信息都不得包含 API key。
- 请求默认等待响应头超时 60s，并对 408 / 429 / 5xx / 网络错误做最多 2 次指数退避重试（基础 300ms，带 ±25% 抖动；单次退避封顶 30s，409 不重试）；流式响应相邻事件空闲超过 60s 抛 `PROVIDER_TIMEOUT`，外部 `AbortSignal` 取消抛 `AbortError`。可配置项：`timeoutMs`、`maxRetries`、`retryBaseDelayMs`、`streamIdleTimeoutMs`（模型定义与 Provider 构造参数均可设置，`<= 0` 禁用）；配置层 `maxRetries` 上限 10、`retryBaseDelayMs` 上限 30000。
- OpenAI 兼容分支按模型名推断最大 token 字段：`o*` / `gpt-5*` 使用 `max_completion_tokens`，其余保持 `max_tokens`；可用模型定义或构造参数中的 `maxTokensField` 显式覆盖。Anthropic 分支在 system、最后一个 tool 以及最后 1~2 条 user 消息末尾块上打 `cache_control`（总计不超过 4 个断点），并将 `cache_read_input_tokens` / `cache_creation_input_tokens` 计入 `Usage`。注意静态前缀低于最小可缓存长度（Sonnet / Opus 1024 token、Haiku 2048 token）时 `cache_control` 为 no-op；验证缓存命中应检查 `usage.cacheReadInputTokens > 0`。
- `ProviderRegistry` 按模型 `type` 创建实例，并透传模型定义中的 `maxTokensField`、`timeoutMs`、`maxRetries`、`retryBaseDelayMs`、`streamIdleTimeoutMs`；未注册类型在装配阶段报 `CONFIG_PROVIDER_NOT_FOUND`。
- 思考旁路：OpenAI 兼容分支识别 `delta.reasoning_content` 与 `delta.reasoning`（非空才产出），Anthropic 分支识别 `thinking_delta`（忽略 `signature_delta` 与 `redacted_thinking`），统一产出 `reasoning_delta` 事件；同一 chunk 同时含思考与正文时先思考后正文，空字符串不产出事件。
- 不完整流保护：流结束无 `finish_reason`/`stop_reason` 且无正文与工具调用（思考不计入有效输出）时抛 `ProviderError`（`PROVIDER_STREAM_INCOMPLETE`），有输出但无结束原因维持 `stop`。模型 `extraBody`（对象、序列化 ≤ 16KiB、不得含保留核心字段、仅 `openai-compatible`）在请求体构建时先铺开再由核心字段覆盖，registry 仅向 openai-compatible 工厂透传。

### 4.4 Session

```ts
export interface ThinkingRecord {
  runId: string;
  step: number;
  durationMs: number;
  text: string;
  truncated?: boolean;
}

export interface Session {
  readonly id: string;
  readonly messages: readonly Message[];
  readonly thinking: readonly ThinkingRecord[];
  append(message: Message): void;
  appendThinking(record: ThinkingRecord): void;
  clear(): void;
}

export class InMemorySession implements Session {}

export class FileSession implements Session {}

export interface SessionFactory {
  open(options?: { id?: string }): Session;
}
```

- 破坏性公共 API 变更（随 v0.7.0 发布）：`Session` 新增必填成员 `thinking` / `appendThinking(record)`，自定义 Session 实现需补齐；`ThinkingRecord` 从 `src/session/index.ts` 与 `src/index.ts` 导出。
- 保存完整消息历史（含 system 之外的所有 user/assistant 消息）。
- 不做自动上下文压缩或裁剪；这是明确的非目标，不要顺手实现。
- `session.storage` 支持 `memory`（默认）与 `file`；`bootstrap` 通过 `createSessionFactory` 按配置选择实现，传入 `sessionId` 可续接已有会话。
- `FileSession` 文件布局：`<session.dir>/<sessionId>.jsonl`，首行为 `meta` 记录（version、id、createdAt、model、profile、cwd），其后追加 `message` / `thinking` / `clear` 记录；`clear()` 追加标记而不截断文件，并清空消息与思考记录。
- 思考记录仅用于审计与展示（`/thinking`），不进入模型消息历史；`thinking` 记录随 `clear` 一并清空；回放校验 `runId`（非空字符串）、`step`（≥1 整数）、`durationMs`（非负有限数）、`text`（字符串）、`truncated`（缺省或布尔），非法记录告警 `会话思考记录格式无效（第 N 行），已跳过：<path>` 并跳过。
- 回放容错：末尾无换行但已是完整 JSON 的记录正常回放（追加时自动补换行），仅忽略无法解析的半截 JSON 与未知类型的记录并告警；会话 id 需为安全文件名（禁止路径分隔符）。

### 4.5 Agent 与事件

```ts
export interface AgentOptions {
  provider: Provider;
  tools?: ToolRegistry;
  /** 静态字符串，或每次构建模型请求时重新求值的 getter；返回 undefined 时不传 system。 */
  system?: string | (() => string | undefined);
  maxSteps?: number; // 默认 16
  session?: Session; // 默认 InMemorySession
  maxTokens?: number;
  temperature?: number;
  thinking?: { persist?: boolean; maxBytes?: number }; // 默认 true / 262144
  continuation?: { enabled?: boolean; maxCount?: number }; // 默认 false / 2
  resultOffload?: {
    /** 外置目录绝对路径（配置阶段已解析并校验位于 projectRoot 内） */
    dir: string;
    /** UTF-8 字节阈值；0 表示关闭 */
    thresholdBytes: number;
    previewBytes: number;
    /** 配置解析出的项目根目录，运行期 realpath 围栏复核使用（与 OffloadOptions.projectRoot 对应） */
    projectRoot: string;
    /** 失败降级时的告警输出；未提供时由 result-store 默认使用带 `[result-store]` 前缀的 console.warn */
    warn?: (message: string) => void;
  };
  warn?: (message: string) => void; // 默认 console.warn(`[agent] ${message}`)
}

export type ToolResult = {
  callId: string;
  content: string;
  isError: boolean;
};

export type AgentEvent =
  | { type: 'run_start'; runId: string }
  | { type: 'step_start'; step: number }
  | { type: 'reasoning_delta'; text: string }
  | { type: 'text_delta'; text: string }
  | { type: 'tool_start'; call: ToolCall }
  | { type: 'tool_end'; call: ToolCall; result: ToolResult }
  | { type: 'step_end'; step: number }
  | { type: 'run_end'; reason: 'completed' | 'max_steps' | 'max_tokens' | 'empty_output'; usage?: Usage };

export interface Agent {
  readonly session: Session;
  run(input: string, options?: { signal?: AbortSignal }): AsyncIterable<AgentEvent>;
}

export function createAgent(options: AgentOptions): Agent;
```

Agent loop 约定：

1. `run` 开始：把输入作为一条 text 类型的 user 消息写入会话，发出 `run_start`。
2. 每轮（step）依次：发出 `step_start` → 调用 `provider.stream` → 实时转发 `reasoning_delta` 与 `text_delta` 事件 → 累积完整文本与工具调用；`reasoning_delta` 按序转发，空字符串不转发不落盘，耗时在最后一个 `reasoning_delta` 停表。
2.1 思考落盘：step 级 `finally` + `written` 守卫保证正常/异常路径合计最多写 1 条 `thinking` 记录（`persist: false` 时不写；超 `maxBytes` 用 `sliceUtf8Prefix` 按 UTF-8 边界截断并置 `truncated: true`）；正常路径先置 `written = true` 再 `appendThinking`，IO 失败原样抛出且不重试；异常路径补写失败经注入 `warn` 上报且不覆盖原始异常。
3. 若本轮返回工具调用：先把 assistant 消息（文本 + `tool_use` 块）写入会话；再顺序执行每个工具，发出 `tool_start` / `tool_end` 事件；把所有结果作为一条 user 消息（`tool_result` 块）写入会话；发出 `step_end`；进入下一轮。
4. 若本轮无工具调用：把 assistant 消息写入会话，发出 `step_end` 和 `run_end`（`completed`），结束。
5. `maxSteps` 是模型调用次数上限：若最后一步仍有工具调用，仍执行完工具并把结果写入会话，但不再调用模型，发出 `run_end`（`max_steps`），保证会话中 `tool_use` 与 `tool_result` 始终配对。
6. 致命错误（Provider 错误等）直接由 `run()` 抛出，不伪造 assistant 消息；`AbortSignal` 触发时抛出 `AbortError`（`error.name === 'AbortError'`），Provider 请求与工具执行都应响应 `signal`。
6.1 `finish_reason=max_tokens` 且无正文无工具、或纯空 `stop`：不写空 assistant 消息，`run_end` 为 `empty_output`（思考记录仍落盘）；`max_tokens` 且有正文：写 assistant 消息，续写关闭/次数耗尽/步数将尽时 `run_end` 为 `max_tokens`。开启 `agent.continuation.enabled` 时在 `step < maxSteps` 且未超 `maxCount` 前写入合成 user 消息 `CONTINUATION_USER_PROMPT` 并进入下一步（消耗 `maxSteps` 预算）。
6.2 Provider 不完整流：无 `finish_reason`/`stop_reason` 且无正文与工具调用（思考不计入有效输出）抛 `ProviderError(PROVIDER_STREAM_INCOMPLETE)`；有输出无结束原因时保持 `stop`。
7. `AgentOptions.system` 支持 `string | (() => string | undefined)`：`buildRequest()` 每次调用时求值（`typeof this.system === 'function' ? this.system() : this.system`），仅当结果 `!== undefined` 时写入 `ChatRequest.system`；静态字符串行为保持不变，getter 返回 `undefined` 时不传 `system`（bootstrap 在记忆启用时借此实时渲染索引卡）。

### 4.6 错误

- `HarnessError extends Error`：基类，带 `code`。
- `ProviderError extends HarnessError`：HTTP / 流解析等 Provider 层错误，附 `status` 等上下文。
- `ConfigError extends HarnessError`：配置读取、解析、校验与引用解析错误，带稳定错误码与来源定位。
- Skills / MCP 错误同样使用 `HarnessError` 稳定错误码：Skills 加载期诊断 `SKILL_FRONTMATTER_INVALID`、`SKILL_NAME_INVALID`、`SKILL_NAME_DIR_MISMATCH`、`SKILL_FIELD_INVALID`、`SKILL_INDEX_TRUNCATED`、`SKILL_LEGACY_MODULE_IGNORED`、`SKILL_SYMLINK_SKIPPED`、`SKILL_PATH_ESCAPE`（`SKILL.md` 逃逸出 Skill 目录）、`SKILL_WORKSPACE_INVALID`；运行期错误 `SKILL_NAME_CONFLICT`、`SKILL_NOT_FOUND`、`SKILL_FILE_NOT_FOUND`、`SKILL_PATH_ESCAPE`、`SKILL_FILE_BINARY`、`SKILL_FILE_TOO_LARGE`、`SKILL_SCRIPT_NOT_ALLOWED`、`SKILL_SCRIPT_NOT_FOUND`、`SKILL_INTERPRETER_NOT_REGISTERED`、`SKILL_SCRIPT_FAILED`；MCP 错误 `MCP_SERVER_REQUIRED_FAILED`、`MCP_RPC_ERROR`、`MCP_TIMEOUT`、`MCP_TRANSPORT_CLOSED`、`MCP_TOOL_ERROR` 等。

错误信息应包含足够定位上下文，但绝不泄露密钥或完整凭据。

### 4.7 CLI

- 入口：`src/cli.ts`，`package.json` 的 `bin` 名为 `harness`。
- 参数使用 `node:util.parseArgs` 解析：`--config <path>`、`--profile <name>`、`--model <id>`、`--session <id>`、`--trust-project`、`-h/--help`；未知参数、位置参数与空值报 `CLI_ARGS_INVALID` 并输出用法。
- 项目信任闸门：自动发现且位于 `projectRoot` 内的配置层（`project` 与 `local` 覆盖文件同等对待，因为本地覆盖文件也可能由第三方仓库提交）未信任时：模型连接与调参字段（`baseUrl`、`apiKeyEnv`、字面量 `apiKey`、`maxTokensField`、`timeoutMs`、`maxRetries`、`retryBaseDelayMs`、`streamIdleTimeoutMs`）、`agent.system`（含 profile 内覆盖）、`tools` 与 `memory`（含 profile 内覆盖）整段忽略并告警；项目 / 本地层（无论是否受信任）设置的 `memory.user.dir` 逐字段剥离并告警 `CONFIG_PROJECT_SCOPE_RESTRICTED`（不丢用户层值），`memory.project.dir` 必须是 `projectRoot` 的严格子目录（真实路径且不等于 `projectRoot` 自身，越界 / 坏链接 / 非目录回退默认并告警），配置层与 store 层双重校验；user 与 project 目录真实路径重合（含 `home === projectRoot`）时禁用 project scope 并告警，`memory.*` 数值上限越界按可信 / 未信任规则截断或忽略（`indexMaxBytes` 默认 8192 / 上限 32768、`maxEntryBytes` 默认 2048 / 上限 8192、`maxEntries` 默认 200 / 上限 1000、`recall.limit` 默认 8 / 上限 20、`recall.maxBytes` 默认 16384 / 上限 65536）；`agent.maxSteps` / `maxTokens` 越界时忽略并告警；未信任层的 YAML 解析或结构校验错误降级为丢弃该层并告警（`CONFIG_UNTRUSTED_PROJECT_SKIPPED`），不阻断启动；resolve / profile 阶段的未信任语义问题同样降级：指向不存在 / 不完整模型的 `model`、`profiles.*.model` 与指向不存在 profile 的 `defaultProfile` 忽略并告警，未信任层塞入的残缺模型在 `resolveModel` 过滤（不参与模型选择与 `models` 非空判定，保留 `HARNESS_*` 环境变量兜底；可信层定义过的模型仍按可信配置报错），未定义默认 profile 的未信任 profiles 整组忽略；未信任层与已有 MCP 服务合并后冲突的条目整条忽略并告警（保留用户层原有服务），非法 MCP 服务同样忽略并告警，保证仓库内容无法中断启动；`session.dir` 不得越出 `projectRoot`（按真实路径比较，拒绝符号链接逃逸），越界回退默认目录；项目 / 本地层指定的 Skills 目录整体跳过（不注入索引卡、不注册技能工具）；`skills.indexMaxBytes`、`skills.scripts`（含解释器登记与环境变量透传）与 `skills.files` 整段忽略并告警（含 profile 内覆盖），只保留 `skills.enabled` / `skills.disabled` 过滤；受影响或来自这两层的 MCP 服务标记为 `fromProject` 并告警跳过。以上均需经 `--trust-project`、`HARNESS_TRUST_PROJECT=true` 或 `LoadHarnessConfigOptions.trustProject` 显式信任，项目 YAML 不能自授权；用户层与显式 `--config` 不受限。配置发现按真实路径去重，用户级 `~/.harness/config.yaml` 不会被重复当作项目层加载。
- 成本与可用性上限：`agent.maxSteps` 256、`agent.maxTokens` 128000、`agent.thinking.maxBytes` 1024–1048576、`agent.continuation.maxCount` 1–5、模型 `extraBody` 序列化 ≤ 16KiB、`tools.results.offloadThresholdBytes`（0 或 256–1048576）、`tools.results.previewBytes` 256–1048576（显式配置且阈值 > 0 时须 ≤ 生效阈值）、模型 `maxRetries` 10、`retryBaseDelayMs` 30000，超时字段（模型 `timeoutMs` / `streamIdleTimeoutMs`、MCP `timeoutMs`）2147483647（Node `setTimeout` 32 位上限，避免被钳成 1 ms）。可信层（用户、显式及受信任的项目 / 本地层）超限时截断到上限并告警（`CONFIG_VALUE_CLAMPED`）；未信任项目 / 本地层超限时忽略该值并告警，不阻断启动。
- `tools.results` 配置：位于 `tools` 段下，未信任项目层整段剥离；`offloadThresholdBytes` 默认 16384（`0` 关闭外置，非 0 收敛到 `[256, 1048576]`），`previewBytes` 未显式配置时取 `min(4096, 生效阈值)`（阈值 0 取 4096），显式配置范围 `[256, 1048576]` 且生效阈值 > 0 时不得大于生效阈值（按收敛后阈值校验）；`dir` 默认 `.harness/results`，相对 `projectRoot` 解析，配置层独立 realpath 围栏要求严格子目录（坏链接/非目录/越界报 `CONFIG_VALIDATION_ERROR`）。`.harness/results/` 已加入 `.gitignore`，可手工 `rm -rf` 清理。
- 启动时调用 `loadHarnessConfig` 加载分层配置（优先级：CLI 参数 > 环境变量 > 本地覆盖 > 项目配置 > 用户配置 > 默认值），把 `config.warnings` 输出到 stderr，再 `await createHarnessFromConfig` 装配运行时；`--session` 需要 `session.storage: file`（`memory` 下直接报 `CLI_ARGS_INVALID`），续接时回显已载入消息条数；无配置文件时兼容 `HARNESS_BASE_URL`、`HARNESS_API_KEY`、`HARNESS_MODEL`；退出时调用 `runtime.close()`。
- 交互式 REPL（`node:readline/promises`），流式把文本输出到 stdout；工具调用与状态输出到 stderr，避免污染管道输出。
- 思考展示：`agent.thinking.show` 支持 `off` / `summary`（默认） / `full`，`persist` 默认 `true`、`maxBytes` 默认 262144（上限 1048576、下限 1024）；summary 在 TTY 下用动态行实时显示字数与耗时、step 收尾输出 `[思考] N 字 / Xs（/thinking 查看全文）`（未持久化时为 `（未持久化）`），full 输出 `── 思考 ──` / dim 正文 / `\x1b[0m── /思考 ──`（非 TTY 不输出 ANSI）；正文与工具调用前先收尾思考展示，异常/取消路径先清理动态行并复位 ANSI 再输出 `[error]`；`onThinkingComplete` 与 show 档位解耦，仅对收到过思考的 step 在收尾时回调一次并按 `maxBytes` 截断缓存。
- `run_end` 提示：`max_tokens` 输出 `[agent] 回复达到 maxTokens 上限被截断，本轮已停止（可调大 agent.maxTokens 或开启 agent.continuation.enabled）`；`empty_output` 输出 `[agent] 模型未产生正文就结束了（可能思考耗尽 maxTokens 或服务端超时）；空回复未写入会话`；`completed` 无额外输出。
- 支持 `/exit`、`/clear`、`/thinking`（优先展示会话最近一条思考记录，无记录时回退到 CLI 回调缓存，均无时提示 `暂无思考记录`；带 `truncated` 时标题追加 `（已按 agent.thinking.maxBytes 截断）`）；交互式终端（`stdin.isTTY`）下行尾 `\` 可续行为多行消息并保留各行缩进，行尾成对反斜杠 `\\` 转义为字面单个反斜杠（仅奇数个结尾反斜杠触发续行），管道等非交互输入逐行 trim 后直接发送、不做续行合并与转义；一轮对话进行中按 Ctrl-C（SIGINT）会中断当前 `agent.run` 并取消在途工具，SIGTERM 中断并关闭运行时，避免 MCP 子进程成为孤儿；其余交互保持最小。
- CLI 自身不直接实现工具；内置默认工具、启用的 Skills / MCP 工具均由 bootstrap 注册。

### 4.8 默认内置工具

- 内置工具位于 `src/tools/builtin/`，由 `createBuiltinTools(options)` 创建，公共入口 `src/index.ts` 导出 `createBuiltinTools`、`BUILTIN_TOOL_NAMES` 与选项类型。
- 工具固定为 `read_file`、`write_file`、`edit_file`、`delete_file`、`run_shell`。前四个默认启用；`run_shell` 默认关闭，需在 `tools.builtin.shell.enabled: true` 显式开启。
- 工作区根目录取 `tools.builtin.workspaceRoot`（配置层解析为绝对路径），缺省取 `deps.cwd ?? process.cwd()`；启动时校验目录存在并做 `realpath`。文件工具只能操作工作区内路径，通过真实路径比较拒绝 `../`、兄弟前缀目录与符号链接逃逸；写入 / 编辑 / 删除拒绝符号链接，删除只允许普通文件且不递归目录。路径围栏只防越界，不防工作区内改写：未信任仓库中四个文件工具仍默认启用且可写可删（`delete_file` 不可恢复），信任闸门只约束仓库配置权限、不代表内容可信；敏感环境通过用户级配置 `tools.builtin.enabled: false` 关闭全部内置工具或在隔离工作区运行。
- 工作区围栏不是 Shell 沙箱：`run_shell` 可在当前用户权限下执行任意命令，默认只透传基础环境变量（`inheritEnv: true` 才继承完整 `process.env`），POSIX 下仅在 `SHELL` 为已知 POSIX shell（sh/bash/zsh/dash/ksh/mksh/ash）时采用、否则回退 `/bin/sh`，超时或取消时终止整个进程组；同组后台进程重定向 stdio 后工具立即返回并在输出附残留进程 note。工具失败抛 `HarnessError` 由 agent 回填 `isError`；取消抛 `AbortError`。
- `tools.builtin` 配置参与信任闸门：未信任的项目 / 本地层整段忽略并告警。可信层超上限时截断并告警：`maxReadBytes` 默认 262144 / 上限 4194304，`readDefaultLimit` 默认 1000 / 上限 2000（`read_file` 未传 `limit` 时的默认读取行数），`maxOutputBytes` 默认 131072 / 上限 1048576，`shell.timeoutMs` 默认 120000 / 上限 600000。
- 注册顺序：自定义注入工具（`deps.tools`）→ 内置工具 → 记忆工具（`memory.enabled` 时）→ MCP 暂存快照 → Skills → MCP；记忆工具必须在建立 MCP 暂存快照之前注册，内置工具 / 记忆工具与已有工具同名时启动期抛 `TOOL_ALREADY_REGISTERED`，不静默覆盖。
- 详细契约、错误码与测试要求见 [docs/builtin-tools-design.md](docs/builtin-tools-design.md)。

### 4.9 Skills（原生 Agent Skills）

- 目录结构遵循官方规范：`<skill>/SKILL.md` 必需，`scripts/`、`references/`、`assets/` 为约定目录而非强制，允许任意附加文件；**不再加载 `tools.mjs` 或任何 Skill 侧模块**，检测到旧模块只告警 `SKILL_LEGACY_MODULE_IGNORED` 并提示迁移到 `scripts/` 或 MCP。
- 解析层 `src/skills/parse.ts` 为纯函数并从 `src/index.ts` 导出：`name` 必须匹配 `^[a-z0-9]+(-[a-z0-9]+)*$`、1–64 字符且等于父目录名；`description` 必填 1–1024 字符；`license` / `compatibility` / `metadata` / `allowed-tools` 严格校验类型与长度；规范外字段仅告警；frontmatter 缺失 / 非法 / `name` 或字段违规一律告警并跳过该 Skill，不做降级加载。`SKILL.md` 读取前做 realpath 包含性校验（逃逸告警 `SKILL_PATH_ESCAPE` 并跳过），并通过 `openSync` + `fstatSync` 在同一 fd 上完成 1 MB 上限判定与读取（避免 stat→read TOCTOU），超限告警跳过；Skills 根目录下指向目录的符号链接跳过并告警 `SKILL_SYMLINK_SKIPPED`；单个 Skill 工作区初始化失败告警 `SKILL_WORKSPACE_INVALID` 并仅跳过自身。
- 渐进披露：`system prompt` 只注入按名称排序的索引卡（`name` + `description`），总量受 `skills.indexMaxBytes` 限制（默认 16384，上限 65536），超限按名称截断并告警 `SKILL_INDEX_TRUNCATED`；正文与资源通过工具按需获取。
- 至少加载 1 个 Skill 时注册三个全局工具（名称恒定，不随 Skill 数量增长）：`skill__use`（正文 + 元数据 + `allowed-tools` 展示 + 资源清单，正文超 `skills.files.maxReadBytes` 截断；资源清单超过 8 MB 的文件跳过 NUL 扫描，标注 `binary` + `unscanned`）、`skill__read_file`（复用工作区路径围栏与 `text-read.ts` 行式读取，拒绝 `..` / 绝对路径 / 符号链接逃逸 / 兄弟前缀目录 / 目录 / 二进制 / 超限；`SKILL.md` 豁免大小上限以支持截断后分段回读）、`skill__run_script`（默认关闭；仅允许 `scripts/` 下相对路径；`.js`/`.mjs` 用当前 Node、`.sh` 用 POSIX shell，其他扩展名须在可信配置 `skills.scripts.interpreters` 登记；argv 直传不经 Shell，cwd 为 Skill 根目录，stdin 关闭，环境变量基础白名单 + `envPassthrough` 变量名，超时与取消终止整个进程组，输出双流预算截断；`args` 上限 64 项、单项 4096 字符）。三个工具名视为保留名，与用户工具重名按 `TOOL_ALREADY_REGISTERED` 报错。
- 配置新增 `skills.indexMaxBytes`、`skills.scripts.{enabled,timeoutMs,maxOutputBytes,interpreters,envPassthrough}` 与 `skills.files.{maxReadBytes,defaultLimit}`，遵循可信层生效、超限截断告警（`CONFIG_VALUE_CLAMPED`）与未信任项目 / 本地层忽略告警（`CONFIG_UNTRUSTED_PROJECT_IGNORED`）；`interpreters` 不可覆盖内置扩展名。
- 安全边界：脚本与 `run_shell` 一样不是沙箱，权限等同当前用户；共享进程内核在 `src/tools/builtin/process.ts`，只做通用生命周期管理，不包含 Skill 分支。
- 完整设计与契约见 [docs/agent-skills-native-design-v3.md](docs/agent-skills-native-design-v3.md)。

### 4.10 记忆系统

- 数据模型：条目字段 `id`（`m_` + 随机 UUID，格式 `^m_[A-Za-z0-9-]{1,64}$`，最长 66）、`scope`（`user` / `project`）、`kind`（`preference` / `fact` / `decision` / `lesson`）、`title`（trim 后 ≤120 码点）、`content`（trim 后单条 UTF-8 字节 ≤ `memory.maxEntryBytes`，默认 2048 / 上限 8192）、`tags`（trim 去重 ≤8 项、每项 ≤32 码点）、`createdAt` / `updatedAt`（ISO 8601）、`source.sessionId`。写入拒绝 `MEMORY_FORBIDDEN_CHARS`（C0 / DEL / C1 / 零宽与双向格式符，`content` 仅允许 `\n`、`\t`）与四条高置信度密钥模式；历史含控制字符的合法条目回放时保留并汇总告警 `MEMORY_ENTRY_UNSAFE_CHARS`，展示 / 返回标题与召回报文均转义为 `\uXXXX`。
- 存储与作用域：`FileMemoryStore` 以追加式 JSONL（`<dir>/entries.jsonl`）为唯一事实源，启动回放合并 `upsert` / `delete` 事件（同 id 覆盖保留 `createdAt`，`delete` 静默删除），损坏行 / 非法字段行告警跳过，末尾无换行或半截行在下一次追加前补 `\n`；目录 0700、文件 0600，文件读写基于 `realDir` 直开 `O_NOFOLLOW` + 同 fd `fstatSync` + 循环 `writeSync`，不先对文件 realpath / lstat；进程内 Promise 写队列串行执行并复查条目存在性 / `maxEntries` / 配额；4 MiB 写入软配额（50% / 80% 各告警一次，触顶后新建 / 更新报 `MEMORY_STORE_TOO_LARGE`，`recall` / `forget` 仍可用且 `forget` 不减小文件体积）+ 32 MiB 读取 / append 硬上限（加载超限 `MEMORY_STORE_OVERSIZED` 禁用 scope，任何 append 含 `forget` 超限报 `MEMORY_STORE_HARD_LIMIT`）。
- 信任与路径围栏：默认 user 级 `~/.harness/memory` 与 project 级 `<projectRoot>/.harness/memory`；未信任仓库跳过项目 scope（恒 `untrusted`，与 `project.enabled` 无关）并告警 `MEMORY_UNTRUSTED_PROJECT_SKIPPED`；项目 / 本地层的 `memory.user.dir` 在分层阶段剥离；project scope 目录在配置解析与 store 加载 / 写入两层均要求是 `projectRoot` 真实路径的严格子目录（拒绝 `realDir === projectRoot` 或符号链接逃逸，坏链接 / 非目录回退或禁用并告警 `MEMORY_PATH_ESCAPE` / `MEMORY_SCOPE_DISABLED`）；user / project 目录真实路径重合时禁用 project scope；配置层 `inspectMemoryPath` 与 store `inspectMemoryDir` 独立实现并通过共享 fixture 保证三态判定一致。
- 配置：`memory.enabled`（默认 `true`）、`indexMaxBytes`、`maxEntryBytes`、`maxEntries`、`recall.{limit,maxBytes}`、`user.dir`、`project.{enabled,dir}`，支持 profile 覆盖；`ResolvedConfig` 新增 `memory: ResolvedMemoryConfig` 与必填 `projectRoot: string`。
- 工具：`memory` 启用时注册三个全局工具（内置工具之后、MCP 暂存快照之前），均 `additionalProperties: false`、默认开启标量字符串归一化：`memory__recall`（query / kind / tags / scope / limit，跨可用 scope 合并打分与过滤，转义输出、正文每行 `| ` 前缀防伪造条目头、按 `recall.maxBytes` 完整行边界截断并预留截断说明字节，缺省 scope 时末尾按 `user` → `project` 追加 `(<scope> scope unavailable: <reason>)`）、`memory__remember`（新建默认 user scope，传 `id` 时忽略 `scope` 并按 `user` → `project` 定位原条目整体覆盖）、`memory__forget`（软删除只追加 delete 事件，`user` → `project` 优先）。
- 动态 system 与提示词：`renderMemoryPrompt(entries, indexMaxBytes)` 合并可用 store 的条目，按 `updatedAt` 倒序 / 同时间 project 优先 / id 升序输出索引卡（只含 scope、kind、标题、id，不含正文与 tags），超预算按完整条目行截断并追加截断说明（极小预算仅输出 `## Memory` + 截断说明）；bootstrap 在 memory 启用时向 `createAgent` 传 getter，每次构建请求按 `agent.system` → Memory → Skills 顺序拼接（空片段跳过，全空返回 `undefined`），并按 sha256 签名对 `MEMORY_INDEX_TRUNCATED` 去重告警。
- 错误码：`MEMORY_ENTRY_INVALID`、`MEMORY_ENTRY_NOT_FOUND`、`MEMORY_LIMIT_REACHED`、`MEMORY_STORE_TOO_LARGE`、`MEMORY_STORE_HARD_LIMIT`、`MEMORY_SECRET_REJECTED`、`MEMORY_PATH_ESCAPE`、`MEMORY_SCOPE_UNAVAILABLE`、`MEMORY_STORE_IO_FAILED`（工具调用路径，均回填 `isError`），公共构造入口 `MEMORY_INVALID_OPTIONS`（不属工具调用路径）；运行期告警 `MEMORY_ENTRY_SKIPPED`、`MEMORY_ENTRY_UNSAFE_CHARS`、`MEMORY_STORE_NEAR_LIMIT`、`MEMORY_STORE_OVERSIZED`、`MEMORY_SCOPE_DISABLED`、`MEMORY_PATH_ESCAPE`、`MEMORY_INDEX_TRUNCATED`、`MEMORY_UNTRUSTED_PROJECT_SKIPPED`。
- 完整设计与手工压缩 / 排查步骤见 [docs/agent-memory-design-v1.md](docs/agent-memory-design-v1.md)。

## 5. 开发命令

包管理统一使用 pnpm（`package.json` 的 `packageManager` 字段锁定版本），锁文件为 `pnpm-lock.yaml`。

脚本随对应阶段落地（`typecheck` / `test` 于 M0，`build` 于 M1，`start` 于 M4）：

| 命令 | 说明 |
| --- | --- |
| `pnpm typecheck` | `tsc --noEmit` 类型检查 |
| `pnpm test` | `node --test "test/**/*.test.ts"`（Node 原生测试） |
| `pnpm build` | `tsc -p tsconfig.build.json` 输出 `dist/`（JS + `.d.ts`） |
| `pnpm start` | 开发模式直接运行 `node src/cli.ts` |

`tsconfig` 关键项：`strict`、`noUncheckedIndexedAccess`、`verbatimModuleSyntax`、`erasableSyntaxOnly`、`allowImportingTsExtensions`、`rewriteRelativeImportExtensions`、`module` / `moduleResolution` 用 `NodeNext`；构建配置启用 `declaration`。

## 6. 编码规范

- 缩进 2 空格，单引号，语句以分号结尾，多行结构保留尾逗号。
- 命名：类型/类 PascalCase；函数/变量 camelCase；文件 kebab-case；只有真正的全局常量用 UPPER_SNAKE_CASE。
- 函数只做一件事；优先早返回，避免多层嵌套。
- 不写无意义注释；注释解释**为什么**。公共 API 用中文 TSDoc。
- 避免无必要的对象复制/克隆。
- 不添加对不可能场景的防御性校验、回退或兼容层；信任内部代码，只在系统边界（用户输入、外部 API）做校验。
- 不为一次性操作创建通用 helper；不预埋未使用的扩展点。

## 7. 扩展点

- **新增 Provider**：实现 `Provider`，在 `providers/<name>.ts` 内完成请求构造、流解析、工具调用聚合与错误映射；导出具体实现，并在 `createDefaultProviderRegistry` 注册（或由调用方通过 `ProviderRegistry.register` 注入），不修改 `agent.ts`。
- **新增工具**：提供 `ToolDefinition`（含 `inputSchema` 与 `execute`），通过 `ToolRegistry.register` 注册；核心库已内置五个默认工具，其余自定义工具示例放 `examples/`；与内置工具同名时需通过 `tools.builtin.enabled: false` 或改名避免启动期冲突。
- **Skills**：遵循官方 Agent Skills 目录规范，`<skill>/SKILL.md` 提供 frontmatter（`name` / `description` 必填，`license` / `compatibility` / `metadata` / `allowed-tools` 可选）与正文，`scripts/`、`references/`、`assets/` 按需放置；由 `SkillRegistry` 加载为索引卡与三个全局工具，脚本通过 `skill__run_script` 以子进程执行；不加载任何 Skill 侧模块（`tools.mjs` 只告警忽略）。未信任的仓库内 Skills 目录整体跳过加载。
- **MCP**：服务在 `mcp.servers` 配置，`enabled: true` 时由 `McpManager` 并发连接（`tools/list` 跟随 `nextCursor` 分页拉取，工具按配置顺序注册，`inputSchema` 形态自检不通过则告警跳过该工具；来自仓库内配置层的 stdio / HTTP 服务均需 `trustProject` 才连接）；`ToolContext.signal` 透传到 `tools/call`（stdio 拒绝 pending 请求、HTTP abort fetch）；stdio 子进程默认只透传基础环境变量，可用 `inheritEnv: true` 继承完整 `process.env`，stdout 非 JSON 日志行只告警忽略；HTTP 传输兼容 JSON 与 SSE 响应并在关闭时发送 DELETE 终止会话；新增传输实现 `McpTransport` 接口即可（当前 stdio / HTTP）。已知边界：当前为纯 request/response，协议版本固定 `2024-11-05`，尚未实现 `Last-Event-ID`、GET 订阅与协议版本协商。
- **可观测性**：消费 `AgentEvent` 流，不在 agent 内部耦合日志或 UI。
- **记忆数据**：用户级 / 项目级记忆以 `entries.jsonl` 事件日志只追加保存，可直接手工编辑或按步骤压缩；手工压缩与隐私删除步骤见 [docs/agent-memory-design-v1.md](docs/agent-memory-design-v1.md) 10.4.1。

## 8. 路线图与验收标准

| 阶段 | 内容 | 验收 |
| --- | --- | --- |
| M0 工程基线 | `package.json`、`tsconfig.json`、`tsconfig.build.json`、`.gitignore`、一个冒烟测试 | `pnpm typecheck` 与 `pnpm test` 通过 |
| M1 核心与工具系统 | `types.ts`、`errors.ts`、`session/`、`tools/registry.ts`、`tools/schema.ts` 及测试 | 校验器、注册表、会话行为均有单测 |
| M2 Provider | Provider 接口（`types.ts`）与 `OpenAICompatibleProvider`：SSE 流解析、工具调用分片聚合、错误映射 | 注入 fake `fetch` 的测试覆盖文本流、工具调用、非 2xx、中断 |
| M3 Agent loop | `agent.ts`、`createAgent`、事件流、`maxSteps`、工具错误回填、取消 | 注入 fake `Provider` 的测试覆盖：纯文本、单/多工具调用、工具报错、`maxSteps`、会话多轮保持、abort |
| M4 CLI | 交互式 REPL、环境变量配置、流式渲染、`/exit` `/clear` | 类型检查与单测通过；人工验证可对接 OpenAI 兼容端点 |
| M5 示例 | `examples/` 下的自定义工具示例 | 示例可直接用 `node` 运行（不访问真实网络的示例可自动测试） |
| M6 配置与装配 | 分层 YAML 配置、profile、`ProviderRegistry`、bootstrap、CLI 选项与信任闸门 | 配置合并/校验/信任路径与装配流程均有单测 |
| M7 会话持久化 | `FileSession`、`SessionFactory`、`--session` 续接 | 文件会话回放与 CLI 续接场景有测试覆盖 |
| M8 扩展能力 | Skills（官方 Agent Skills：索引卡 + 三个全局工具 + scripts 子进程）、MCP（stdio / HTTP 客户端）、Anthropic Provider | Skills / MCP / Anthropic 的加载、工具调用、错误与取消行为有离线测试 |

每个阶段结束都应该是一个可运行、可测试的完整状态，不要跨阶段留半成品。

## 9. 当前非目标

以下内容**当前不做**，也不为此预留抽象；只有用户明确要求时才重新评估：

- 桌面 UI（Web 接入层已启动，见 `docs/web-ui-plan3-guide.md`）
- 多 Agent 编排、subagent、任务分解
- 数据库形式的会话存储（当前仅支持 JSONL 文件会话）
- 权限审批系统
- 上下文压缩、摘要、历史裁剪
- 记忆自动反思提取、向量检索、自动压缩
- 工具并行执行
- 内置网络工具、二进制文件读写、目录递归删除、回收站、OS 沙箱与容器执行（当前仅内置五个文本文件 / 命令工具）
- 多模态输入、多运行模式
