# 思考可见性、max_tokens 处理与大工具结果治理（实现级设计 v1）

- 文档状态：待评审
- 关联事故会话：`c733dba9-765f-48e5-a3ba-2ed406d2f4a1`（`~/.harness/.harness/sessions/`）
- 关联代码基线：`src/providers/openai-compatible.ts`、`src/agent.ts`、`src/cli.ts`、`src/session/`、`src/config/`、`packages/contract/`、`server/`
- 文档目标：把「思考过程不可见 / 思考耗尽 max_tokens 后静默停止 / 大工具结果原样回填」三个问题收敛为可实施、可验收、可排查的三阶段设计方案（S1 / S2 / S3）

---

## 0. 先用人话讲清楚

### 0.1 事故现象

用户提问「看一下我昨天看书的情况」。Agent 调用 `skill__use`、`skill__read_file`、三次 `run_shell` 取时间戳，再用 `run_shell curl` 调微信读书 `/readdata/detail`，返回 21.6KB JSON。之后模型调用持续 500 多秒没有任何输出，随后整轮直接结束，assistant 消息内容为空（`content: []`）；用户输入「继续」后再次重复同样现象。

### 0.2 证据链

| 证据 | 位置 / 数值 |
| --- | --- |
| 会话第 14 条 tool_result 为 21,621 字符的微信读书 JSON | 会话 JSONL 第 14 行 |
| 第 15、17 条 assistant 消息均为 `{"role":"assistant","content":[]}` | 会话 JSONL 第 15、17 行 |
| 本地服务参数 `vllm-mlx serve ... --reasoning-parser qwen3`（端口 7002） | 进程命令行 |
| 实测 SSE delta：思考内容走 `delta.reasoning_content`，正文走 `delta.content` | `curl /v1/chat/completions` 实测 |
| 本仓库 Provider 只读取 `delta.content` | `src/providers/openai-compatible.ts` 第 181–184 行 |
| `agent.maxTokens: 32768`；9B 4-bit 本地约 65 tok/s，32768 / 65 ≈ 500 秒 | `~/.harness/config.yaml` |
| Agent 忽略 `finish.reason === 'max_tokens'`，空文本 + 空工具调用即 `run_end('completed')` | `src/agent.ts` 第 136–148、93–97 行 |
| `run_shell` 默认输出上限 128KB，21.6KB 不会触发截断 | `src/tools/builtin/types.ts` 第 16 行 |

### 0.3 根因链

1. vllm-mlx 开启 `--reasoning-parser qwen3` 后，把 `<think>…</think>` 放入 `reasoning_content`，只有 `</think>` 之后的答案才进入 `content`。
2. 本仓库 Provider 丢弃 `reasoning_content`，CLI 对思考过程完全不可见；但 SSE chunk 持续到达，客户端 180s 空闲超时与服务端 300s 无 chunk 超时都不会触发。
3. 21.6KB 原始 JSON 进入上下文后，小模型陷入长思考，把 32768 的 `max_tokens` 全部消耗在思考阶段，未产出 `</think>`，最终 chunk `finish_reason: length`、`content: null`。
4. Provider 映射出 `finish(max_tokens)`，但 Agent 不消费该事件；因为没有文本和工具调用，Agent 写入一条空 assistant 消息并宣告 `completed`，CLI 不打印任何内容，表现即「500 多秒后直接停了」。
5. 「继续」后上下文更大，同样复现。

### 0.4 三个子问题与阶段对应

| 用户问题 | 本设计对应 | 阶段 |
| --- | --- | --- |
| 思考内容能否输出、完整展示、弱化与折叠 | 思考旁路事件 + 会话思考记录 + CLI 三档展示 + `/thinking` | S1 |
| 达到最大 token 后能否继续 | 明确 `max_tokens` 语义、空输出保护、可选续写、思考预算开关 | S2 |
| 21.6KB 工具结果原样塞会话是否有收益、有无摘要外方案 | 大结果外置为文件 + 占位引用 + 按需读取 + Skill 管线化指引 | S3 |

---

## 1. 范围与非目标

### 1.1 本期范围

- **S1 思考可见性**：Provider 解析 `reasoning_content` / `reasoning` / Anthropic `thinking_delta`；Agent 转发为事件并落盘为会话旁路记录（不进入模型消息历史）；CLI 提供 `off` / `summary` / `full` 三档展示；新增 `/thinking` 命令查看最近一次完整思考；Web 契约与服务端同步适配。
- **S2 长度与空输出治理**：流无 `finish_reason` 且无输出时判为异常；`run_end` 扩展 `max_tokens` 与 `empty_output` 原因；空输出不再写入会话；可选 `max_tokens` 续写；模型级 `extraBody` 透传（用于关闭思考或设置思考预算）。
- **S3 大工具结果治理**：超过阈值的工具结果全文落盘、会话与事件中只保留「首行标记 + 路径 + 预览 + 省略说明」占位文本（stub）；提供失败降级；补充 Skill 侧「先落盘、再用 jq/python 投影」操作指引。

### 1.2 非目标

- 不做摘要模型：不引入第二个模型对工具结果做摘要。
- 不做历史压缩 / compaction：不自动改写已有历史的旧 tool_result，不实现上下文淘汰算法。
- 不做 TUI / Web 交互式折叠的首版必交付：Web 端仅要求契约与流不中断，折叠展示列为可选步骤。
- 不把思考内容回灌到后续模型请求（不回填 assistant 历史的 `reasoning_content` 字段）。
- 不实现外置结果文件的自动垃圾回收（GC）；仅提供手工清理说明。
- 不做通用「自动续写一切错误」；仅处理 `finish_reason=max_tokens` 且可安全续写的文本场景。
- 不改动内置工具（`read_file` / `run_shell` 等）的既有截断与输出语义。

---

## 2. 设计原则

1. **核心库零 CLI 依赖**：Provider / Agent 只产出事件与数据，展示策略全部在 CLI 层。
2. **思考旁路、不回灌**：思考文本只作为事件、会话旁路记录与查看命令的数据源，不进入 `Message.content`，不随下一次请求发给模型。
3. **不静默失败**：模型没有产出正文就结束，必须显式表现为 `empty_output` 或 Provider 错误，绝不写入空 assistant 消息后宣告 `completed`。
4. **无损外置 + 渐进披露**：大结果原文完整保留在磁盘，占位文本保留明确路径与预览，模型可用现有工具按需读取，不丢信息也不默认全量回填。
5. **配置沿既有规则**：新增配置项遵守分层合并、上限收敛（可信层越界截断并告警、未信任层越界忽略并告警）、项目层信任边界；未信任项目层的 `tools.*` 与模型定义仍按现有逻辑整段剥离。
6. **基础设施失败降级**：外置落盘失败时退回原样 inline，不中断对话、不影响工具结果语义。
7. **格式统一入口**：CLI 新增数值格式化（如字符数千分位）集中固化在 `src/cli.ts` 既有格式化区，不得散落。

---

## 3. 公共契约变更

### 3.1 事件类型（`src/types.ts`）

```ts
// ProviderEvent 新增：模型思考流增量（与正文 text_delta 分离）
export type ProviderEvent =
  | { type: 'text_delta'; text: string }
  | { type: 'reasoning_delta'; text: string }
  | { type: 'tool_call'; call: ToolCall }
  | { type: 'usage'; usage: Usage }
  | { type: 'finish'; reason: 'stop' | 'tool_calls' | 'max_tokens' };

// AgentEvent 新增 reasoning_delta，并扩展 run_end 原因
export type AgentEvent =
  | { type: 'run_start'; runId: string }
  | { type: 'step_start'; step: number }
  | { type: 'reasoning_delta'; text: string }
  | { type: 'text_delta'; text: string }
  | { type: 'tool_start'; call: ToolCall }
  | { type: 'tool_end'; call: ToolCall; result: ToolResult }
  | { type: 'step_end'; step: number }
  | {
      type: 'run_end';
      reason: 'completed' | 'max_steps' | 'max_tokens' | 'empty_output';
      usage?: Usage;
    };
```

约束：

- `reasoning_delta.text` 必须为模型原始输出片段，不做 trim；空字符串不得产出事件。
- `reasoning_delta` 仅出现在 `step_start` 之后、同一 step 的 `text_delta` / `tool_start` / `step_end` 之前；Provider 中途产生正文后再出现思考属于异常流，按出现顺序原样转发，不重排。
- 既有事件字段语义不变；`text_delta` 只对应模型正文。

### 3.2 `run_end.reason` 语义表

| reason | 触发条件 | 会话是否写入 assistant 消息 | CLI 行为 |
| --- | --- | --- | --- |
| `completed` | 模型产出正文或工具调用后正常结束，且无未完成续写 | 是（原有逻辑） | 原有行为 |
| `max_steps` | 达到 `agent.maxSteps` 上限 | 是（原有逻辑） | 既有提示 `[agent] 已达到最大步数，提前停止` |
| `max_tokens` | `finish_reason=max_tokens`，且已有非空正文或工具调用，续写关闭或次数耗尽 | 是（保留已产出内容） | 新增提示：`[agent] 回复达到 maxTokens 上限被截断，本轮已停止（可调大 agent.maxTokens 或开启 agent.continuation.enabled）` |
| `empty_output` | `finish_reason=max_tokens` 且本 step 正文与工具调用均为空 | **否**（不写入空 assistant 消息） | 新增提示：`[agent] 模型未产生正文就结束了（可能思考耗尽 maxTokens 或服务端超时）；空回复未写入会话` |

补充规则：

- 流在无 `finish_reason` 的情况下结束且**完全没有**任何正文/工具调用时，Provider 抛 `ProviderError`（code `PROVIDER_STREAM_INCOMPLETE`），不进入 `empty_output`；CLI 按既有 `[error] ...` 输出，不写入空消息。
- `run_end` 的 `reason` 变化同步扩展 `packages/contract/src/events.ts` 的 `run_end.reason` 联合类型与 `packages/contract/src/validate.ts` 的 `run_end` 校验分支（新增允许 `max_tokens`、`empty_output`）。

### 3.3 思考记录与会话接口（`src/session/types.ts`）

```ts
/** 单步模型思考记录；仅用于审计与展示，不参与模型消息历史。 */
export interface ThinkingRecord {
  runId: string;
  step: number;
  /** step 从 1 开始，与该 step 的 Assistant 消息对齐。 */
  durationMs: number;
  text: string;
  /** 超过 agent.thinking.maxBytes 被截断时为 true。 */
  truncated?: boolean;
}

export interface Session {
  readonly id: string;
  readonly messages: readonly Message[];
  /** 当前会话的思考记录（按产出顺序）；回放时从文件恢复。 */
  readonly thinking: readonly ThinkingRecord[];
  append(message: Message): void;
  appendThinking(record: ThinkingRecord): void;
  clear(): void;
}
```

文件会话 JSONL 记录格式（与现有 `message` 记录并列）：

```json
{"type":"thinking","thinking":{"runId":"<runId>","step":2,"durationMs":78412,"text":"...","truncated":false}}
```

- 写入时机：该 step 模型流结束后、写入对应 assistant 消息**之前**；`truncated` 仅在因 `maxBytes` 截断时为 `true`，未截断时省略字段（与现有可选字段省略风格一致）。
- 记录顺序示例：`step_start` 对应 step 的 thinking 记录 → assistant 消息（tool_use/text）→ user 消息（tool_result）。
- `appendThinking` 在内存会话中只追加到内存；在文件会话中追加 JSONL 记录并更新内存列表；IO 失败抛 `HarnessError`（code `SESSION_IO_ERROR`），与 `append` 一致。
- `clear()` 同时清空 `messages` 与 `thinking`（文件会话仍追加 `{"type":"clear"}`，回放时两者一并清空）。
- 回放校验（`src/session/file.ts`）：
  - `record.type === 'thinking'` 时校验 `thinking` 为对象，且 `runId` 非空字符串、`step` 正整数、`durationMs` 非负有限数、`text` 字符串、`truncated` 缺省或布尔；
  - 合法则加入回放结果 `thinking` 列表，不进入 `messages`；非法则告警 `会话思考记录格式无效（第 N 行），已跳过：<path>` 并跳过；
  - 未知 `type` 保持既有告警行为；`thinking` 视为已知类型。
- `agent.thinking.persist: false` 时 Agent 不调用 `appendThinking`（也不追加内存记录）；`/thinking` 只能查看本进程在本次 run 中保留的最近一次思考（见 5.3.3 的 CLI 缓存）。

### 3.4 大工具结果外置占位文本（stub）格式

超出阈值时，写入会话与 `tool_end` 事件的 `ToolResult.content` 使用下列占位文本（原文全文写入磁盘文件）：

```text
[tool result stored: 21621 bytes]
file: /Users/example/Workspaces/learn-agent/.harness/results/9f2c4e1b...c8.txt
preview (first 4096 bytes):
<预览原文，按 5.5.3 规则截取>
[omitted 17525 bytes; inspect the file with run_shell (e.g. jq/python) or read_file offset/limit]
```

规则：

- 第 1 行固定前缀 `[tool result stored: <总字节数> bytes]`；CLI 默认首行摘要会自然显示该行，无需改动调用块渲染。
- 第 2 行 `file: <绝对路径>`，路径必须是已解析的 `tools.results.dir` 下的 `<sha256>.txt`。
- 第 3 行固定 `preview (first <previewBytes> bytes):`。
- 预览原文后若不以换行结尾补一个换行，再输出省略标记行；省略字节数 = 总字节数 − 预览字节数（以实际预览的 UTF-8 字节长度计）。
- `ToolResult.isError` 保持原工具的标记不变；错误结果同样适用外置规则。

### 3.5 续写提示词常量（`src/agent.ts`）

```ts
export const CONTINUATION_USER_PROMPT =
  '[系统续写] 上一条回复因达到输出上限被截断，请紧接上文最后一个字符继续输出，不要重复已输出的内容，也不要重复开头。';
```

- 该常量只在 `agent.continuation.enabled: true` 触发续写时，作为普通 user 消息写入会话并发送给模型；CLI 不主动回显它（它不是用户输入）。

---

## 4. 配置设计

### 4.1 新增配置项总表

| 配置路径 | 类型 | 默认值 | 约束 / 上限 | 说明 |
| --- | --- | --- | --- | --- |
| `agent.thinking.show` | `'off' \| 'summary' \| 'full'` | `summary` | 枚举校验 | CLI 思考展示档位：关闭 / 单行摘要 / 全文弱化流式 |
| `agent.thinking.persist` | boolean | `true` | — | 是否把思考写入会话（内存和文件会话都受控） |
| `agent.thinking.maxBytes` | integer | `262144` | 最小 `1024`，最大 `1048576` | 单 step 思考记录落盘字节上限，超出截断并标 `truncated: true` |
| `agent.continuation.enabled` | boolean | `false` | — | `finish_reason=max_tokens` 且有正文时是否自动续写 |
| `agent.continuation.maxCount` | integer | `2` | `1..5` | 单次 run 内最多自动续写次数（每次续写消耗一个 step） |
| `models.<id>.extraBody` | object | 无 | 序列化后 ≤ 16 KiB；不得包含保留字段 | OpenAI 兼容请求体附加字段（如 `chat_template_kwargs`），仅对 `openai-compatible` 生效 |
| `tools.results.offloadThresholdBytes` | integer | `16384` | `0` 或 `256..1048576`；`0` 表示关闭外置 | 工具结果 UTF-8 字节数 **大于** 该值才外置 |
| `tools.results.previewBytes` | integer | `4096` | `256..offloadThresholdBytes` | 占位文本保留的前缀字节数 |
| `tools.results.dir` | string | `.harness/results` | 非空；相对路径按 `projectRoot` 解析；最终必须位于 `projectRoot` 内 | 外置文件目录；`<dir>/<sha256>.txt` |

补充说明：

- `profiles.<name>.agent` 可覆盖 `thinking` / `continuation` 的子字段（沿用 `agent` 段的既有合并行为）；`agent.system` 的未信任项目层剥离规则不变，新增 `agent.thinking` / `agent.continuation` 不额外剥离（与 `maxSteps` / `maxTokens` / `temperature` 同级）。
- `models.<id>.extraBody` 属于模型连接定义，随现有 `stripUntrustedModels` 规则处理：未信任项目层的模型定义整段不进入合并。
- `tools.results` 位于 `tools` 段下，未信任项目层的 `tools` 整段被剥离，天然不受影响。
- 本设计不新增环境变量；不改变 `HARNESS_*` 覆盖逻辑。

### 4.2 YAML 示例

```yaml
profiles:
  local:
    model: qwen35
    agent:
      maxSteps: 8
      temperature: 0.3
      thinking:
        show: summary        # off | summary | full
        persist: true
        maxBytes: 262144
      continuation:
        enabled: false
        maxCount: 2

models:
  qwen35:
    type: openai-compatible
    baseUrl: http://127.0.0.1:7002/v1
    model: mlx-community/Qwen3.5-9B-MLX-4bit
    apiKeyEnv: HARNESS_API_KEY
    timeoutMs: 120000
    streamIdleTimeoutMs: 180000
    # 可选：向 vllm-mlx 透传模板参数关闭思考（仅 openai-compatible 生效）
    # extraBody:
    #   chat_template_kwargs:
    #     enable_thinking: false

tools:
  results:
    offloadThresholdBytes: 16384  # 0 关闭外置
    previewBytes: 4096
    dir: .harness/results
```

### 4.3 校验、归一化与上限实现规则

1. `src/config/types.ts`：
   - 新增 `AgentThinkingConfig { show?: 'off'|'summary'|'full'; persist?: boolean; maxBytes?: number }`、`AgentContinuationConfig { enabled?: boolean; maxCount?: number }`；
   - `AgentConfig` 增加 `thinking?: AgentThinkingConfig; continuation?: AgentContinuationConfig`；
   - `ModelConfig` 与 `ResolvedModelConfig` 增加 `extraBody?: Record<string, unknown>`；
   - 新增 `ToolsResultsConfig` / `ResolvedToolsResultsConfig { offloadThresholdBytes: number; previewBytes: number; dir: string }`，`ToolsConfig` 与 `ResolvedToolsConfig` 增加 `results`。
2. `src/config/normalize.ts`：
   - `AGENT_KEYS` 增加 `'thinking'`、`'continuation'`；新增 `AGENT_THINKING_KEYS = ['show','persist','maxBytes']`、`AGENT_CONTINUATION_KEYS = ['enabled','maxCount']`；
   - `MODEL_KEYS` 增加 `'extraBody'`；`MODEL_SCHEMA` 增加 `extraBody: { type: 'object', additionalProperties: true }`；
   - `AGENT_SCHEMA` 增加嵌套对象 schema（`thinking`、`continuation` 的属性与类型）；
   - `TOOLS_KEYS` 增加 `'results'`；新增 `TOOLS_RESULTS_KEYS = ['offloadThresholdBytes','previewBytes','dir']` 与对应 schema；
   - 单层归一化只做类型与非空校验；`models.<id>.extraBody` 若为数组/非对象由 schema 拒绝；`tools.results.dir` 非空字符串（空串报字段错误）。
3. `src/config/validate.ts`：
   - `resolveAgent` 补齐 `thinking: { show: 'summary', persist: true, maxBytes: 262144, ...覆盖 }` 与 `continuation: { enabled: false, maxCount: 2, ...覆盖 }`；`show` 非枚举值抛 `ConfigError(CONFIG_VALIDATION_ERROR)`；
   - `extraBody` 校验：
     - 序列化后字节数（UTF-8）> 16384 → `ConfigError`，字段 `models.<id>.extraBody`，消息含上限值；
     - 顶层键命中保留集合 `['model','messages','stream','stream_options','tools','max_tokens','max_completion_tokens','temperature','n','stop','top_p','stream_include_usage']` 任一 → `ConfigError`，消息 `extraBody 不允许覆盖保留字段 "<key>"`；
     - 最终选中模型 `type !== 'openai-compatible'` 且配置了 `extraBody` → `ConfigError`，消息 `extraBody 仅支持 openai-compatible 模型`；
   - `resolveTools` 补齐 `results`：
     - `offloadThresholdBytes = 0` 时跳过关系校验，`previewBytes` 仍按默认 4096 归一；
     - `offloadThresholdBytes > 0` 且 `previewBytes > offloadThresholdBytes` → `ConfigError`，字段 `tools.results.previewBytes`；
     - `dir` 用与 `memory.project.dir` 相同的方式解析为绝对路径（相对 `projectRoot`），并校验 realpath 位于 `projectRoot` 内，越界抛 `ConfigError`（沿用既有措辞风格）。
4. `src/config/index.ts`：
   - 新增上限常量：
     - `MIN_THINKING_MAX_BYTES = 1024`、`MAX_THINKING_MAX_BYTES = 1_048_576`；
     - `MAX_CONTINUATION_COUNT = 5`；
     - `MAX_EXTRA_BODY_BYTES = 16_384`；
     - `MAX_RESULT_OFFLOAD_THRESHOLD = 1_048_576`；
   - 在 `applyAgentLimits` 中处理 `thinking.maxBytes`（沿用 `limitValue` 的「可信层越界截断并告警 / 未信任层越界忽略并告警」语义）与 `continuation.maxCount`（上限 5，0 视为非法按下限 1 处理并告警，与现有 clamp 风格保持一致：越界收敛到 `[1, MAX_CONTINUATION_COUNT]`）；
   - 在 `applyToolsLimits` 中处理 `results.offloadThresholdBytes`（非 0 时收敛到 `[256, MAX_RESULT_OFFLOAD_THRESHOLD]`）与 `previewBytes`（收敛到 `[256, 1048576]`，最终关系校验放在 Resolve 阶段）；
   - 同步导出新增 `Resolved*` 类型（`src/config/index.ts` 与 `src/index.ts`）。
5. `config.example.yaml`：追加 4.2 的示例片段（注释说明默认值与关闭方式）。

---

## 5. 详细设计

### 5.1 S1：Provider 解析思考内容

#### 5.1.1 OpenAI 兼容 Provider（`src/providers/openai-compatible.ts`）

1. 扩展 `OpenAIStreamChunk` 类型：

```ts
interface OpenAIStreamChunk {
  choices?: Array<{
    delta?: {
      content?: string | null;
      reasoning_content?: string | null;
      reasoning?: string | null;
      tool_calls?: OpenAIToolCallDelta[];
    };
    finish_reason?: string | null;
  }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number } | null;
  error?: { message?: string; code?: string; type?: string };
}
```

2. 解析优先级（单个 chunk 内）：
   - 先取 `delta.reasoning_content`，为空/缺省时再取 `delta.reasoning`（两者都是已知服务端字段名：vllm-mlx 序列化为 `reasoning_content`，`api/models.py` 接受 `reasoning_content` / `reasoning` 别名）；仍为空则不产出。
   - 思考字段非空 → `yield { type: 'reasoning_delta', text }`；不写入 `text` 累加器、不影响后续工具调用聚合。
   - `delta.content` 仍只产出 `text_delta`；不得把思考内容合并进 `text_delta`。
3. 同一 chunk 同时带 `reasoning_content` 与 `content` 时：先产出 `reasoning_delta`，再产出 `text_delta`。
4. 不修改工具调用聚合逻辑；思考片段中出现的 `<think>` 标签不剥离（服务端已剥离，客户端保留原文即可）。

#### 5.1.2 Anthropic Provider（`src/providers/anthropic.ts`）

- 流事件 `content_block_delta` 中 `delta.type === 'thinking_delta'` 时，取 `delta.thinking` 产出 `reasoning_delta`；`signature_delta` 忽略；`redacted_thinking` 块忽略（不产出、不报错）。
- 因本设计不回灌思考，不保存 signature。

#### 5.1.3 不完整流检测（与 S2 共用，归此实现）

在 OpenAI 兼容流循环结束后判定：

- 维护 `finishReason: string | null`（既有）与 `producedOutput = textCount > 0 || pendingCalls.size > 0`（`textCount` 在每次 `text_delta` 产出时自增）。
- 若 `finishReason === null` 且 `!producedOutput`：
  - 不产出 `finish` 事件；
  - 抛 `new ProviderError('Model stream ended without finish_reason and produced no output', { code: 'PROVIDER_STREAM_INCOMPLETE' })`。
- 若 `finishReason === null` 且 `producedOutput`：保持现状，`finish` 映射为 `stop`。
- Anthropic 流同理：若未收到 `stop_reason` 且未产出任何文本/工具调用/思考以外的有效输出，抛 `ProviderError(code: 'PROVIDER_STREAM_INCOMPLETE')`；有文本产出则维持现状。

> 说明：vllm-mlx 的 `_disconnect_guard` 无 chunk 超时会静默 `break` 并补 `[DONE]`，此规则用于把该场景转成显式错误，避免再次出现「空回复 + completed」。

### 5.2 S1：Agent 转发与记录思考

#### 5.2.1 `streamModelTurn` 改造

返回结构改为：

```ts
interface StepOutput {
  text: string;
  toolCalls: ToolCall[];
  usage: Usage | undefined;
  finishReason: 'stop' | 'tool_calls' | 'max_tokens' | undefined;
  thinkingText: string;
  thinkingDurationMs: number;
}
```

- 消费 Provider 事件时：
  - `reasoning_delta`：首次收到时记录 `thinkingStartedAt = now()`；`thinkingText += event.text`；`yield { type: 'reasoning_delta', text: event.text }`；
  - `text_delta` / `tool_call` / `usage` 逻辑不变；
  - `finish`：记录 `finishReason = event.reason`（当前实现忽略该事件，需要改为保存）。
- `thinkingDurationMs = thinkingStartedAt === undefined ? 0 : Math.max(0, Math.round(now() - thinkingStartedAt))`，`now` 默认 `Date.now`，可在 `AgentOptions` 注入 `now?: () => number` 以便测试确定性。
- `thinkingText === ''` 时不产生 thinking 记录。

#### 5.2.2 写入思考记录（`AgentRuntime.run` 循环内）

在 `streamModelTurn` 返回后、构造并写入 assistant 消息之前：

1. 若 `thinkingText !== ''` 且 `this.thinkingPersist` 为 true：
   - 按 `this.thinkingMaxBytes` 截断：`Buffer.byteLength(thinkingText, 'utf8') > maxBytes` 时，用 UTF-8 安全前缀截断（实现 `sliceUtf8Prefix`，见 5.5.4）取前 `maxBytes` 字节对应文本，`truncated = true`；否则原样，`truncated` 省略；
   - 调用 `this.session.appendThinking({ runId, step, durationMs, text, ...(truncated ? { truncated: true } : {}) })`；
   - `runId` 使用本轮 `run_start` 生成的 UUID（现有 `run()` 内局部变量，需提升为可复用变量）。
2. `thinkingPersist === false` 时不调用 `appendThinking`；当前进程内 `/thinking` 的查看由 CLI 侧通过事件流缓存实现（见 5.3.3 的 `onThinkingComplete` 回调），Agent 侧不新增额外公开接口。

注意：即使本 step 最终走 `empty_output`（见 5.4.2），只要产生了 `thinkingText` 且 `persist` 为 true，思考记录仍要写入，便于事故复盘；但不写 assistant 消息。

#### 5.2.3 事件顺序保证

单个 step 内事件顺序固定为：

```text
step_start → (reasoning_delta × N) → (text_delta × M / tool_start+tool_end × K) → step_end
```

`run_end` 在所有 step 结束后产出一次。

### 5.3 S1：CLI 思考展示与 `/thinking`

#### 5.3.1 三档展示矩阵

| `agent.thinking.show` | stderr 为 TTY（且非 `TERM=dumb`、非 CI） | 非 TTY（管道 / 重定向 / dumb / CI） |
| --- | --- | --- |
| `off` | 不输出任何思考内容 | 不输出 |
| `summary`（默认） | 思考期间显示单行动态行 `… 思考中 1,234 字 · 12.3s`；结束时清行并输出一行 `[思考] 1,234 字 / 12.3s（/thinking 查看全文）` | 不显示动态行；step 结束时在 stderr 输出同样一行摘要（若 `persist: false` 则括号提示改为 `（未持久化）`） |
| `full` | 输出 `── 思考 ──` 头；正文以 ANSI dim（`\x1b[2m` 开头、`\x1b[0m` 结尾）流式写 stderr；结束时恢复样式并输出 `── /思考 ──` | 无 ANSI，其余同左（头、原文、尾，均写 stderr） |

- TTY 判定复用 `shouldEnableStatusLine(writers.stderr, env)`；不新增独立开关。
- stdout 永远只承载模型正文 `text_delta`，思考内容一律走 stderr；管道场景 stdout 保持纯净。
- 思考正文输出前必须经现有 `escapeControlChars` 处理（保留 `\n` 与 `\t`）：防止模型输出裸 ANSI/回车破坏终端与动态行。`text_delta` 的既有处理保持不变。

#### 5.3.2 数据结构与格式化

- 在 `src/cli.ts` 格式化区新增 `formatCharCount(count: number): string`：右对齐无要求，按 3 位分组插入英文逗号（如 `1234 → "1,234"`），纯手工实现、不依赖 `toLocaleString`，便于测试确定性。
- 字数统计：按 Unicode 码点计数。增量维护 `thinkingChars += [...delta].length`（对每个 delta 计算，避免整段重数）。
- 动态行文本：`… 思考中 ${formatCharCount(chars)} 字 · ${formatDuration(elapsedMs)}`，用 `this.writer.columns` + 现有 `truncateByWidth` 截断，刷新间隔与清理时序复用 `StatusLine` 的 `STATUS_LINE_INTERVAL_MS` 语义（建议抽公共基类或复用同一套 hideCursor/showCursor 与 `\r\x1b[2K` 清理序列，避免与工具状态行互相覆盖；两者生命周期天然互斥：模型思考只发生在工具执行之前）。

#### 5.3.3 `streamTurn` 展示状态机

`StreamTurnOptions` 增加 `thinkingShow?: 'off' | 'summary' | 'full'`（默认 `'summary'`，由 `main` 从 `config.agent.thinking.show` 经 `runRepl` 透传）。

处理事件：

- `step_start`：复位 step 内思考状态（`active=false`、`fullStarted=false`）。
- `reasoning_delta`：
  - `off`：忽略；
  - `summary`：TTY 下首次触发 `ThinkingLine.start(now)`，后续只累加码点数；非 TTY 只累加；
  - `full`：首次收到时写 `── 思考 ──\n` + `\x1b[2m`（非 TTY 不写 ANSI）；随后写 `escapeControlChars(text)`；记录已写字节以判断结尾换行。
- `text_delta`：若当前处于思考展示（`summary` 动态行活跃或 `full` 未结束），先收尾思考展示（清动态行 / 补 `\x1b[0m` 与换行 / 写 `── /思考 ──\n`），再写正文。避免 dim 样式泄漏到正文。
- `step_end` / `run_end`：若思考展示仍活跃则收尾；`summary` 输出结束摘要行（仅当本 step 有过思考）。摘要行格式：
  - 有持久化：`[思考] ${chars} 字 / ${duration}（/thinking 查看全文）`
  - 无持久化（需 CLI 知道 `persist`，由 `main` 一并透传 `thinkingPersist?: boolean`，默认 true）：`[思考] ${chars} 字 / ${duration}（未持久化）`
- 异常 / 取消（catch 分支）：`finally` 中必须先恢复 ANSI（`\x1b[0m`）并清理动态行/光标，再输出 `[error] ...`；禁止让终端停留在 dim 或隐藏光标状态。
- 思考全文超过终端缓冲不截断（由终端 scrollback 承担）；动态行只在 `summary` 模式生效。

CLI 缓存（供 `/thinking` 使用）：**不使用模块级或全局可变状态**。`runRepl` 维护 `let lastThinking: { step: number; text: string; durationMs: number; truncated: boolean } | undefined`，通过 `StreamTurnOptions.onThinkingComplete?: (record: { step: number; text: string; durationMs: number; truncated: boolean }) => void` 回调接收每个 step 的最终思考（`streamTurn` 在该 step 思考展示收尾时回调一次；无思考的 step 不回调）。`/thinking` 读取优先级：

1. `agent.session.thinking` 的最后一条（若存在）；
2. 否则使用 `lastThinking` 回调缓存（覆盖 `persist: false` 的场景）；
3. 都没有则在 stderr 输出 `暂无思考记录`。

#### 5.3.4 `/thinking` 命令

- 在 `runRepl` 命令分支新增 `command === '/thinking'`（精确匹配，无参数；带参数视为普通消息，与现有 `/exit` `/clear` 行为一致）。
- 输出到 stderr（不污染 stdout）：

```text
── 思考（Step 3 · 1,234 字 · 12.3s）──
<全文，仅做 escapeControlChars 处理>
── /思考 ──
```

- 记录带 `truncated: true` 时，标题行追加 `（已按 agent.thinking.maxBytes 截断）`。
- 若记录的 `text` 为空字符串按无记录处理。
- `/clear` 后 `session.thinking` 为空，`lastThinking` 同步清空（否则会展示已清空会话的旧思考）。

#### 5.3.5 REPL 提示文案

交互模式首行提示更新为：`输入 /exit 退出，/clear 清空会话，/thinking 查看最近思考，行尾加 \ 可续行`；非交互模式为 `输入 /exit 退出，/clear 清空会话，/thinking 查看最近思考`。对应同步更新 `test/cli.test.ts` 中断言提示文案的用例。

### 5.4 S2：max_tokens、空输出与续写

#### 5.4.1 Provider 侧

- `mapFinishReason` 已把 `length` 映射为 `max_tokens`，无需修改。
- 新增 5.1.3 的不完整流检测。
- `OpenAICompatibleProviderOptions` 增加 `extraBody?: Record<string, unknown>`；`buildRequestBody` 合并顺序：
  1. 先写入 `extraBody` 的所有顶层键；
  2. 再写入引擎生成的核心字段（`model`、`messages`、`stream`、`stream_options`、`tools`、`max_tokens`/`max_completion_tokens`、`temperature`），保证核心字段不会被覆盖（配置校验已拒绝保留键，这里是第二道防线）。
- `src/providers/registry.ts` 的 `commonOptions` 透传 `extraBody` 给 OpenAI 兼容 Provider；Anthropic 工厂忽略（配置阶段已拒绝）。

#### 5.4.2 Agent 决策表

`AgentRuntime.run` 在收到 `stepOutput` 后按以下顺序判断（`stepOutput.toolCalls` 为归一化前原始工具调用；注意 `finishReason` 可能为 `undefined`，按 `stop` 语义处理）：

| 条件 | 处理 |
| --- | --- |
| `toolCalls.length > 0`（无论 `finishReason`） | 走既有工具执行分支；若 `finishReason === 'max_tokens'` 且工具参数解析失败，错误已在 Provider 抛出（`PROVIDER_STREAM_PARSE_ERROR`），不执行 |
| `toolCalls.length === 0` 且 `text !== ''` 且 `finishReason !== 'max_tokens'` | 既有逻辑：写 assistant 消息，`run_end('completed')` |
| `toolCalls.length === 0` 且 `text !== ''` 且 `finishReason === 'max_tokens'` | 调用续写决策（5.4.3）；续写不再进行时写 assistant 消息并 `run_end('max_tokens')` |
| `toolCalls.length === 0` 且 `text === ''` 且 `finishReason === 'max_tokens'` | **不**写 assistant 消息；写 thinking 记录（若适用）；`run_end('empty_output')` |
| `toolCalls.length === 0` 且 `text === ''` 且 `finishReason !== 'max_tokens'`（例如模型返回纯空 `stop`） | 不写空 assistant 消息；`run_end('empty_output')`（同属"未产生正文就结束"） |

> 思考记录写入发生在判断之前；`empty_output` 路径下会话新增内容仅有可选的 `thinking` 记录，不产生新的 user/assistant 消息，后续用户再发消息时历史仍是合法的 user 结尾。

#### 5.4.3 续写流程（`agent.continuation.enabled: true` 时）

新增状态：`run` 内 `let continuationCount = 0`。

当命中「`toolCalls.length===0 && text!=='' && finishReason==='max_tokens'`」：

1. 先按既有逻辑写入 assistant 消息（保留已产出的部分正文）。
2. 若 `continuationEnabled && continuationCount < continuationMax && step < this.maxSteps`：
   - 写入合成 user 消息：`this.session.append({ role: 'user', content: [{ type: 'text', text: CONTINUATION_USER_PROMPT }] })`；
   - `continuationCount += 1`；
   - `yield { type: 'step_end', step }`；进入下一轮 `step += 1`（消耗 `maxSteps` 预算），继续请求模型；不产出 `run_end`。
3. 否则（未开启、次数用尽、或步数将尽）：`yield { type: 'step_end', step }`；`yield finishEvent('max_tokens', totalUsage)`；结束。

边界：

- 续写后若下一 step 命中 `empty_output`，按 5.4.2 处理（不写空消息，`run_end('empty_output')`），并结束本轮；此前已写入的部分正文保留。
- 续写后若下一 step 调用工具，正常进入工具分支；本轮剩余续写额度保留。
- 续写相关事件不产生新类型；CLI 不需要专门区分合成 user 消息，继续把新正文流式打印到 stdout。
- 若 `step === maxSteps` 时命中 `max_tokens` 且正文非空：走否则分支，`run_end('max_tokens')`（不因已有步数上限额外报错，`max_steps` 仅在自然跳出循环时产出）。
- 不自动去重接缝重复文本（靠提示词约束）；已知限制写入第 12 章。

#### 5.4.4 CLI 对 `run_end` 的提示

`streamTurn` 的 `run_end` 分支增加：

- `reason === 'max_steps'`：保持现有输出。
- `reason === 'max_tokens'`：`writers.stderr.write('[agent] 回复达到 maxTokens 上限被截断，本轮已停止（可调大 agent.maxTokens 或开启 agent.continuation.enabled）\n')`；若此前无任何正文输出（理论上不会出现：此分支已保证有正文）则忽略。
- `reason === 'empty_output'`：`writers.stderr.write('[agent] 模型未产生正文就结束了（可能思考耗尽 maxTokens 或服务端超时）；空回复未写入会话\n')`。

### 5.5 S3：大工具结果外置与引用

#### 5.5.1 钩子位置（`src/agent.ts`）

在 `AgentRuntime.executeTool` 的 tool 执行成功分支：

```text
rawContent = stringifyToolOutput(output)
→ applyOffload(rawContent) → ToolResult.content
→ yield tool_end（事件里是 stub）
→ session.append(tool_result)（会话里是 stub）
```

- 兜底路径（工具未注册、参数校验失败）的内容通常很小，**不**经过外置（避免把错误路径复杂化）；仅对 `tool.execute` 的返回值（成功或失败）应用外置，`isError` 标记保留。
- `AgentOptions` 增加：

```ts
resultOffload?: {
  /** 外置目录绝对路径（必须已解析且在 projectRoot 内） */
  dir: string;
  /** UTF-8 字节阈值；0 表示关闭 */
  thresholdBytes: number;
  previewBytes: number;
  /** 失败降级时的告警输出，默认 console.warn */
  warn?: (message: string) => void;
};
```

`src/runtime/bootstrap.ts` 在 `createAgent` 时由 `config.tools.results` 组装传入；`storage: memory` 的会话同样应用（内存会话 messages 里的 stub 同样利于压缩后续请求体积，且文件已落盘）。

#### 5.5.2 外置算法（新增模块 `src/tools/result-store.ts`）

导出纯函数与类型：

```ts
export interface OffloadOptions {
  dir: string;
  thresholdBytes: number;
  previewBytes: number;
  projectRoot: string;
}

export interface OffloadResult {
  content: string;
  offloaded: boolean;
  filePath?: string;
  bytes?: number;
}

export function offloadToolResult(content: string, options: OffloadOptions): OffloadResult;
export function sliceUtf8Prefix(buffer: Buffer, maxBytes: number): Buffer;
```

步骤：

1. `bytes = Buffer.byteLength(content, 'utf8')`；若 `options.thresholdBytes <= 0 || bytes <= options.thresholdBytes` → 返回 `{ content, offloaded: false }`（等于阈值不外置）。
2. 计算 `sha256 = createHash('sha256').update(content, 'utf8').digest('hex')`；`filePath = path.join(options.dir, `${sha256}.txt`)`。
3. 目录与路径安全：
   - 校验 `options.dir` 位于 `options.projectRoot` 内（与 memory store 相同做法：`resolveRealPath` 比较；`dir` 不存在时先校验其最近存在的祖先在根内，再 `mkdirSync(dir, { recursive: true, mode: 0o700 })`，创建后再次按 realpath 校验）；
   - 若目标文件已存在：`lstatSync` 检查必须是普通文件（非符号链接、非目录），是则直接复用（内容寻址天然幂等）；
   - 写入使用 POSIX 安全模式：`openSync(filePath, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600)`（`O_NOFOLLOW` 与 `O_EXCL` 同用；Windows 下 `O_NOFOLLOW` 不存在时按平台省略，保持 `O_EXCL`）；写入前后用同一 fd `fstatSync` 确认是普通文件，`writeSync` 一次性写入 `Buffer.from(content, 'utf8')`，`fsyncSync` 后关闭；
   - `EEXIST`：说明并发或已有同名文件，回到「已存在则 lstat 校验后复用」分支；若 `lstat` 发现符号链接/目录/非常规文件 → 走步骤 6 降级。
4. 构造预览：`previewBuf = sliceUtf8Prefix(Buffer.from(content, 'utf8').subarray(0, options.previewBytes), options.previewBytes)`；若预览中最后一个 `\n` 的位置 ≥ `previewBuf.length / 2`，截到该换行（不含换行）；再对尾部做 UTF-8 边界回退。`preview = previewBuf.toString('utf8')`；`previewBytesActual = previewBuf.length`。
5. 生成 stub（严格按 3.4 模板）：

```ts
const omitted = bytes - previewBytesActual;
const lines = [
  `[tool result stored: ${bytes} bytes]`,
  `file: ${filePath}`,
  `preview (first ${previewBytesActual} bytes):`,
];
let body = lines.join('\n');
body += '\n' + preview;
if (!preview.endsWith('\n')) body += '\n';
body += `[omitted ${omitted} bytes; inspect the file with run_shell (e.g. jq/python) or read_file offset/limit]`;
```

   返回 `{ content: body, offloaded: true, filePath, bytes }`。
6. 失败降级：任何文件系统错误（权限、磁盘、路径越界、符号链接冲突等）不抛出，调用 `options.warn?.('工具结果外置失败，已回退为原样返回：<message>')`，返回 `{ content, offloaded: false }`。

#### 5.5.3 `sliceUtf8Prefix` 规则

- 输入 `Buffer` 与 `maxBytes >= 0`；若 `buffer.length <= maxBytes` 原样返回 `buffer.subarray(0, buffer.length)`。
- 从 `maxBytes` 处向前回退：如果 `buffer[maxBytes]`（被排除的第一个字节）是 UTF-8 续字节（`0x80..0xBF`），继续向前跳过续字节，直到找到起始字节，再从起始字节处截断（丢弃被切开的整个字符）。
- 若起始字节本身落在 `maxBytes` 之后且其完整序列超出预算，同样丢弃该字符。
- 结果必须不包含 U+FFFD，可安全 `toString('utf8')`。

#### 5.5.4 兼容性与清理

- 历史会话中已有的完整 tool_result 原样回放，不受影响；新会话的 stub 是合法字符串，回放无需特殊处理。
- 外置文件按内容哈希命名，天然去重；同一结果重复出现不重复写盘。
- `.gitignore` 追加 `.harness/results/`（当前仅有 `.harness/sessions/` 与 `.harness/config.local.yaml`）。
- 运行目录清理说明写入第 10 章排查项（手工 `rm -rf <dir>` 即可，stub 中引用的旧文件丢失后模型读取会报错，可接受）。

#### 5.5.5 Skill 管线化操作指引（非代码交付，随 S3 一起更新本地 Skill 使用说明）

1. 对返回体积大的接口（如微信读书 `/readdata/detail`），在调用命令上改为两步：
   ```sh
   curl -s -X POST "https://i.weread.qq.com/api/agent/gateway" \
     -H "Authorization: Bearer $WEREAD_API_KEY" -H "Content-Type: application/json" \
     -d '{"api_name":"/readdata/detail","mode":"monthly","baseTime":1798588800,"skill_version":"1.0.7"}' \
     > /tmp/weread-readdata.json
   ```
   再用 `python3` / `jq` 只输出所需字段：
   ```sh
   python3 - <<'PY'
   import json
   data = json.load(open('/tmp/weread-readdata.json'))
   day = data.get('readTimes', {}).get('1798588800', 0)
   print(json.dumps({'baseTime': 1798588800, 'seconds': day}, ensure_ascii=False))
   PY
   ```
2. 在对应 `SKILL.md` 的资源文档（如 `readdata.md`）中把「直接 curl 全量返回」改为「落盘 + 投影脚本」两段式示例，并说明字段单位。
3. 若脚本产出仍超过阈值，S3 外置机制会自动兜底并保留完整文件路径，无需额外处理。
4. 本项不改动 `src/` 代码，属于运行配置 / Skill 文档内容，验收标准为：同一问题一次 `run_shell` 输出的 tool_result 不超过 16KB 且模型能直接给出正确结论。

---

## 6. 模块改动清单

| 文件 | 阶段 | 改动摘要 |
| --- | --- | --- |
| `src/types.ts` | S1/S2 | `ProviderEvent` 增 `reasoning_delta`；`AgentEvent` 增 `reasoning_delta`；`run_end.reason` 增 `max_tokens` / `empty_output` |
| `src/providers/openai-compatible.ts` | S1/S2 | 解析 `reasoning_content` / `reasoning`；不完整流检测；`extraBody` 支持 |
| `src/providers/anthropic.ts` | S1/S2 | `thinking_delta` → `reasoning_delta`；不完整流检测 |
| `src/providers/registry.ts` | S2 | 透传 `extraBody` 给 OpenAI 兼容工厂 |
| `src/session/types.ts` | S1 | `ThinkingRecord`、`Session.thinking`、`Session.appendThinking` |
| `src/session/memory.ts` | S1 | 实现 `thinking` 列表与 `appendThinking`；`clear` 同步清空 |
| `src/session/file.ts` | S1 | 追加/回放 `type: "thinking"` 记录；校验与告警；`clear` 语义 |
| `src/agent.ts` | S1/S2/S3 | 转发思考事件、写思考记录；捕获 finish reason；`empty_output` / 续写；工具结果外置钩子；新增 AgentOptions 字段 |
| `src/tools/result-store.ts`（新增） | S3 | `offloadToolResult`、`sliceUtf8Prefix`、安全写盘与降级 |
| `src/cli.ts` | S1/S2 | `formatCharCount`；思考三档展示与动态行收尾；`/thinking`；`run_end` 新提示；提示文案 |
| `src/config/types.ts` | S1/S2/S3 | 新增配置类型与 Resolved 类型 |
| `src/config/normalize.ts` | S1/S2/S3 | 新增键列表与 schema |
| `src/config/validate.ts` | S1/S2/S3 | 默认值、关系校验、`extraBody` 保留字段与 provider 限制、`dir` 围栏 |
| `src/config/index.ts` | S1/S2/S3 | 新增上限常量；`applyAgentLimits` / `applyToolsLimits` 扩展；导出类型 |
| `src/runtime/bootstrap.ts` | S1/S2/S3 | 向 Agent 传 thinking / continuation / resultOffload 配置 |
| `src/index.ts` | S1/S2/S3 | 导出新类型（`ThinkingRecord`、相关 Resolved 类型）与 `offloadToolResult`（按需） |
| `packages/contract/src/events.ts` | S1/S2 | 增 `thinking_delta` 事件类型与 payload `{ text: string }`；`run_end.reason` 扩展 `max_tokens` / `empty_output` |
| `packages/contract/src/validate.ts` | S1/S2 | 校验 `thinking_delta` payload 与新的 `run_end.reason` |
| `server/src/app.ts` | S1/S2 | `mapAgentEvent` 增加 `reasoning_delta → thinking_delta` 分支；`mapAgentEvent` 返回类型不再缺少分支；run 状态记录兼容新 `run_end.reason` |
| `server/src/ops/metrics.ts` | S2 | 检查 `run_end.reason` 统计分组，纳入新 reason（如仅按成功/失败归类，明确 `max_tokens`/`empty_output` 的归类） |
| `server/test/runs.test.ts`、`packages/contract/test/contract.test.ts` | S1/S2 | 新增事件映射与契约校验用例 |
| `web/src/types.ts`、`web/src/api/sse.ts` | S1 | 同步事件联合类型；解析 `thinking_delta` 不抛错 |
| `web/src/App.tsx`、`web/src/components/MessageList.tsx` | S1（最小） | 处理 `thinking_delta`：最小实现为累积到当前 run 的思考缓冲并忽略渲染；推荐可选实现为折叠区（`<details>`）展示 |
| `config.example.yaml` | S1/S2/S3 | 追加示例配置段 |
| `.gitignore` | S3 | 追加 `.harness/results/` |
| `test/agent.test.ts`、`test/cli.test.ts`、`test/session.test.ts`、`test/config.test.ts`、`test/providers/*.test.ts` | S1/S2 | 扩充既有用例（见第 8 章） |
| `test/tools/result-store.test.ts`（新增） | S3 | 外置逻辑单测 |

### 6.1 不改动范围

- 内置工具实现 `src/tools/builtin/*`（含 `read_file`、`run_shell` 截断语义）。
- Skills 扫描与脚本执行、Memory 存储与工具、MCP 管理器。
- Web UI 既有布局与 SSE 心跳/重连机制（仅按契约最小适配）。

---

## 7. 输出示例

### 7.1 S1：TTY + `show: summary`（本次事故场景的正常表现）

```text
── Step 4 ──
[4] run_shell 完成 1.2秒
    curl -s -X POST https://i.weread.qq.com/api/agent/gateway ...
    → {"readTimes":{"1796054400":4617,...
… 思考中 2,140 字 · 18.2秒
[思考] 12,480 字 / 1分18.4秒（/thinking 查看全文）
昨天（2026-12-30）你共阅读 58 分钟，主要读了《……》。
```

（动态行在 TTY 中被清除，仅留下 `[思考] …` 摘要行；答案随后出现在 stdout。）

### 7.2 S1：TTY + `show: full`

```text
── Step 4 ──
── 思考 ──
（以下为 dim 样式流式输出）
用户问的是"昨天"，今天是 2026-12-31，所以昨天是 2026-12-30，时间戳应为 1798588800……
（思考结束，恢复样式）
── /思考 ──
昨天（2026-12-30）你共阅读 58 分钟，主要读了《……》。
```

### 7.3 S1：非 TTY + `show: summary`

```text
$ harness < input.txt
昨天（2026-12-30）你共阅读 58 分钟，主要读了《……》。
# stderr：
── Step 4 ──
...
[思考] 12,480 字 / 1分18.4秒（未持久化）
```

（stdout 无任何思考内容，可安全重定向。）

### 7.4 S1：`/thinking`

```text
> /thinking
── 思考（Step 4 · 12,480 字 · 1分18.4秒）──
用户问的是"昨天"，今天是 2026-12-31，所以昨天是 2026-12-30……
── /思考 ──
```

### 7.5 S2：再次出现思考耗尽预算（`continuation` 关闭）

```text
── Step 4 ──
… 思考中 26,900 字 · 8分42.1秒
[思考] 32,768 字 / 8分44.0秒（/thinking 查看全文）
[agent] 模型未产生正文就结束了（可能思考耗尽 maxTokens 或服务端超时）；空回复未写入会话
```

会话文件新增 `thinking` 记录，不再新增空 assistant 消息。

### 7.6 S2：开启续写后正文被截断

```text
> 写一篇 3000 字的年度总结
（正文流式输出……在第 32768 个 token 处中断）
（Agent 自动追加系统续写消息并继续请求，继续输出剩余正文）
[agent] 回复达到 maxTokens 上限被截断，本轮已停止（可调大 agent.maxTokens 或开启 agent.continuation.enabled）
```

### 7.7 S3：大工具结果外置

CLI 调用块：

```text
[4] run_shell 完成 1.3秒
    curl -s -X POST https://i.weread.qq.com/api/agent/gateway ...
    → [tool result stored: 21621 bytes]
```

会话文件中该条 tool_result 内容：

```text
[tool result stored: 21621 bytes]
file: /Users/example/Workspaces/learn-agent/.harness/results/9f2c4e1b7a0d4c3f8b1a2e6d5c7f0a9b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f.txt
preview (first 4096 bytes):
{"readTimes":{"1796054400":4617,"1796140800":5767,...}}
[omitted 17525 bytes; inspect the file with run_shell (e.g. jq/python) or read_file offset/limit]
```

---

## 8. 测试计划

全部测试离线执行，沿用注入假 `fetch`、假写入器、假时钟的模式；`pnpm typecheck && pnpm test` 必须全绿。

### 8.1 Provider（`test/providers/openai-compatible.test.ts`、`anthropic.test.ts`）

1. 流含 `delta.reasoning_content`：产出 `reasoning_delta` 序列且 `text_delta` 为空；最终 `finish` 正常。
2. 流含 `delta.reasoning` 别名：同上。
3. 同 chunk 同时含 `reasoning_content` 与 `content`：事件顺序为先 reasoning 后 text。
4. 既有纯 `content` 流：行为与事件序列不变（回归）。
5. 流只有 `[DONE]`、无 `finish_reason`、无输出 → 抛 `ProviderError.code === 'PROVIDER_STREAM_INCOMPLETE'`。
6. 流有正文、无 `finish_reason` → 维持 `stop`，不抛错。
7. `extraBody` 合并：顶层自定义键出现在请求体；核心字段（`model`/`messages`/`stream`/`max_tokens`）不被覆盖。
8. Anthropic `thinking_delta` → `reasoning_delta`；`signature_delta` 被忽略；`redacted_thinking` 不报错。

### 8.2 Agent（`test/agent.test.ts`）

1. 思考事件顺序：`step_start → reasoning_delta* → text_delta* → step_end → run_end`。
2. 思考落盘：会话 `thinking` 列表新增记录，字段（`runId`/`step`/`durationMs`/`text`）正确；`persist: false` 时不新增。
3. 思考截断：超过 `maxBytes` 时 `truncated: true` 且文本为合法 UTF-8 前缀（含多字节字符边界用例）。
4. `finish_reason=max_tokens` 且无正文无工具：不写入 assistant 消息；`run_end.reason === 'empty_output'`；thinking 记录（若有）仍写入。
5. `finish_reason=max_tokens` 且有正文、续写关闭：写 assistant 消息；`run_end.reason === 'max_tokens'`。
6. 续写开启：验证合成 user 消息内容等于 `CONTINUATION_USER_PROMPT`、后续请求携带该消息、次数不超过 `maxCount`、续写耗尽后 `run_end('max_tokens')`；续写消耗 `maxSteps` 预算。
7. 续写后命中空输出：`empty_output` 结束，部分正文保留。
8. 纯空 `stop`（无文本无工具非 max_tokens）：`empty_output` 且不写空消息。
9. 工具结果外置：结果字节数 > 阈值时 `tool_end.result.content` 为 stub、会话中为 stub、磁盘文件内容等于原文；等于阈值时不外置；`thresholdBytes: 0` 关闭。
10. 外置失败降级：注入不可写目录 / 目标为符号链接时返回原文并调用 `warn`，run 正常完成。
11. 既有工具错误结果路径（未注册工具、参数校验失败）不经过外置。

### 8.3 Session（`test/session.test.ts`）

1. FileSession 写入并回放 `thinking` 记录：`session.thinking` 恢复，`messages` 不包含思考内容。
2. 非法 `thinking` 记录（缺字段 / 类型错误）→ 触发 warn 并跳过，其余记录正常回放。
3. `clear()` 同时清空 `messages` 与 `thinking`，文件会话重开回放一致。
4. InMemorySession 同等语义。

### 8.4 CLI（`test/cli.test.ts`）

1. `show: off`：任何事件组合均不向 stderr/stdout 输出思考文本。
2. `show: summary` + 假 TTY writer：动态行序列、结束清行、摘要行文本与 `formatCharCount` 结果符合预期（注入假时钟固定耗时）。
3. `show: summary` + 非 TTY：无动态行无 ANSI，仅有摘要行。
4. `show: full` + 假 TTY：`── 思考 ──` / dim 起止 / `── /思考 ──` 顺序与 ANSI 配对；思考未以换行结尾时仍正确补换行。
5. `full` 中思考文本含 `\x1b[31m` 等控制字符：被转义不原样写入。
6. 思考中途抛错 / Abort：ANSI 已恢复（输出包含 `\x1b[0m`）且先清动态行再输出 `[error]`。
7. `reasoning_delta` 后紧跟 `text_delta`：思考收尾完成后再写正文，正文不带 dim 残留。
8. `/thinking`：有记录时输出标题与全文；无记录输出 `暂无思考记录`；`persist: false` 时通过回调缓存仍可查看；`/clear` 后清空。
9. `run_end` 新 reason 的 CLI 提示文案；`completed` / `max_steps` 行为回归。
10. 新提示文案断言更新。

### 8.5 Config（`test/config.test.ts`）

1. 新配置项默认值（`show=summary`、`persist=true`、`maxBytes=262144`、续写默认关闭且默认 `maxCount=2`、`offloadThresholdBytes=16384`、`previewBytes=4096`、`dir=<projectRoot>/.harness/results`）。
2. 非法取值报错：`show: 'verbose'`、`previewBytes > offloadThresholdBytes`（阈值非 0）、`offloadThresholdBytes` 非 0 且 < 256、`extraBody` 含保留字段、`extraBody` 超 16KiB、anthropic 模型配置 `extraBody`、`tools.results.dir` 越出 projectRoot。
3. 边界与收敛：`maxBytes` 越界时可信层截断告警 / 未信任层忽略告警；`continuation.maxCount` 收敛 `[1,5]`；`offloadThresholdBytes: 0` 合法且关闭外置。
4. 未信任项目层：`tools.results` 被整段剥离并告警；项目层模型 `extraBody` 不生效。
5. profile 层覆盖 `agent.thinking.show` / `agent.continuation.enabled` 生效。
6. `tools.results.dir` 相对路径按 projectRoot 解析为绝对路径。

### 8.6 契约与服务端（`packages/contract/test/contract.test.ts`、`server/test/runs.test.ts`、`web/test/*`）

1. `thinking_delta` 信封通过 `isRunEventEnvelope`；非法 payload（非字符串 text）被拒绝。
2. `run_end` reason 为 `max_tokens` / `empty_output` 时校验通过；旧值仍通过；未知值拒绝。
3. `mapAgentEvent` 对 `reasoning_delta` 产出 `thinking_delta` 信封；服务端转发流不中断。
4. web 构建与单测通过（未知事件类型不抛错）。

### 8.7 外置模块单测（`test/tools/result-store.test.ts`）

1. `sliceUtf8Prefix`：ASCII、2/3/4 字节边界、`maxBytes=0`、`buffer.length <= maxBytes`、不产生 U+FFFD。
2. `offloadToolResult`：阈值边界（等于/大于）、sha256 文件名、重复调用复用同一文件、stub 格式逐字符断言、预览按换行对齐规则、`previewBytes` 与省略字节数一致性。
3. 符号链接目标 / 非常规文件存在时降级并告警。
4. 目录不存在时自动创建且权限为 `0o700`，文件权限 `0o600`。

---

## 9. 实施步骤与验收

依赖顺序：S1 → S2 → S3（S2 的不完整流检测与 S1 共用 Provider 改动，但可独立提交验证）。每个阶段完成后必须执行 `pnpm typecheck && pnpm test`，并做对应人工验收。

### 阶段 S1：思考可见性

| 步骤 | 操作 | 完成标志 / 验收 |
| --- | --- | --- |
| 1.1 | 修改 `src/types.ts` 事件类型；同步更新所有 exhaustive switch 的编译报错位置（`src/agent.ts`、`src/cli.ts`、`server/src/app.ts`） | `pnpm typecheck` 通过 |
| 1.2 | 扩展 `src/session/types.ts`、`memory.ts`、`file.ts`：`ThinkingRecord`、`appendThinking`、`thinking` 回放与 `clear` | 8.3 用例通过 |
| 1.3 | 扩展 Provider 解析思考字段（`openai-compatible.ts`、`anthropic.ts`） | 8.1 的 1–4、8 用例通过 |
| 1.4 | 扩展 `AgentRuntime`：转发 `reasoning_delta`、记录 `thinking`、支持 `AgentOptions` 的 thinking 配置与 `now` 注入 | 8.2 的 1–3 用例通过；原有 Agent 用例全绿 |
| 1.5 | 扩展配置 `agent.thinking` 与 `applyAgentLimits` | 8.5 中与 thinking 相关用例通过 |
| 1.6 | 扩展契约与服务端映射（`thinking_delta`），web 最小适配 | 8.6 的 1、3、4 用例通过 |
| 1.7 | 实现 CLI 三档展示、`formatCharCount`、`/thinking`、提示文案 | 8.4 的 1–8、10 用例通过 |
| 1.8 | 更新 `config.example.yaml` | 示例与 4.2 一致 |
| 1.9 | 人工验收：启动本地 vllm-mlx + `show: summary` 发送带工具调用的问题 | TTY 下能看到动态行与摘要行；`/thinking` 输出完整思考；stdout 正文干净；回答正常出现 |

S1 验收标准：

1. `agent.thinking.show: summary` 时，模型思考期间终端有实时耗时/字数指示，思考结束折叠为一行摘要；`full` 时思考全文以 dim 样式流式展示并在结束时恢复样式；`off` 无任何思考输出。
2. 思考内容不出现在模型下一轮请求体中（检查抓包/假 fetch 断言），会话 `messages` 中不存在思考文本。
3. `/thinking` 能查看最近一次完整思考；`--session` 续接旧会话后仍可查看已持久化的思考。
4. 非 TTY 下 stdout 输出与改动前完全一致。

### 阶段 S2：max_tokens、空输出与续写

| 步骤 | 操作 | 完成标志 / 验收 |
| --- | --- | --- |
| 2.1 | Provider 增加不完整流检测（`openai-compatible.ts`、`anthropic.ts`） | 8.1 的 5、6 用例通过 |
| 2.2 | `AgentRuntime` 捕获 `finishReason`，实现 5.4.2 决策表与 `empty_output` / `max_tokens` 两个 `run_end` 原因 | 8.2 的 4、5、8 用例通过 |
| 2.3 | 实现续写流程（`agent.continuation` 配置、`CONTINUATION_USER_PROMPT`、次数与步数边界） | 8.2 的 6、7 用例通过 |
| 2.4 | 配置层：`agent.continuation`、`models.<id>.extraBody`（含保留字段与类型校验）、Provider registry 透传 | 8.5 的 1、2、4、5 与 8.1 的 7 用例通过 |
| 2.5 | 同步契约 `run_end.reason`、服务端 metrics 归类与 web 类型 | 8.6 的 2 用例通过 |
| 2.6 | CLI 新增 `max_tokens` / `empty_output` 提示 | 8.4 的 9 用例通过 |
| 2.7 | 人工验收：复原事故场景（大工具结果 + 本地思考模型 + `maxTokens: 32768`） | 不再出现"静默 500 秒后 completed"；结束原因是 `empty_output` 且 CLI 有明确提示；会话不产生空 assistant 消息 |
| 2.8 | 人工验收：给 qwen35 配置 `extraBody.chat_template_kwargs.enable_thinking: false` 后重复 2.7 问题 | 模型不再长时间思考，能正常输出正文结论文本 |

S2 验收标准：

1. 任何「无正文、无工具调用」的结束场景都有明确归属：`empty_output` 或 `PROVIDER_STREAM_INCOMPLETE` 错误，不存在静默 `completed`。
2. `empty_output` 不污染会话历史（重新 `--session` 后不存在 `content: []` 的 assistant 消息）。
3. 续写功能在假流测试中次数、步数、消息顺序均符合 5.4.3 定义；默认关闭，不影响现有行为。
4. `extraBody` 可成功关闭本地模型思考或传递思考预算参数；保留字段被拒且报错字段路径准确。

### 阶段 S3：大工具结果外置

| 步骤 | 操作 | 完成标志 / 验收 |
| --- | --- | --- |
| 3.1 | 新增 `src/tools/result-store.ts` 实现 `sliceUtf8Prefix` 与 `offloadToolResult`（含安全写盘与降级） | 8.7 全量用例通过 |
| 3.2 | 配置层 `tools.results`（归一化、默认值、上限、dir 围栏） | 8.5 中与 results 相关用例通过 |
| 3.3 | `AgentRuntime` 集成外置钩子；`bootstrap` 注入 `resultOffload`；`src/index.ts` 按需导出 | 8.2 的 9–11 用例通过 |
| 3.4 | `.gitignore` 追加 `.harness/results/`；`config.example.yaml` 增加 `tools.results` 示例 | git status 不出现外置产物 |
| 3.5 | 按 5.5.5 更新本地 Skill 文档（`~/.harness/skills/weread-skills/readdata.md` 等）并验证投影脚本 | 同一问题一次 `run_shell` 输出 ≤ 16KB 且结论正确 |
| 3.6 | 人工验收：再次触发微信读书问题，观察会话文件 | 会话中该 tool_result 为 stub；`.harness/results/<sha256>.txt` 保存完整原文；模型按需读取后可正确作答 |
| 3.7 | 回归验收：普通小结果（`date`、`read_file` 等）路径不变 | 既有工具调用块与结果内容完全一致 |

S3 验收标准：

1. 超过阈值的工具结果不再把全文写入会话与后续每轮请求；占位文本包含完整原文路径、字节数与预览。
2. 外置文件权限、目录围栏、符号链接防护符合 5.5.2；任何写盘异常均触发降级且不影响本轮完成。
3. 阈值边界（等于/大于/0 关闭）行为与文档一致。
4. 微信读书类大结果场景下，模型首轮请求不再携带 21KB 原始 JSON。

---

## 10. 注意事项与常见问题排查

### 10.1 注意事项

1. **不要回灌思考**：任何情况下不要为了"提高多轮一致性"把 `thinking` 写回 OpenAI/Anthropic 请求消息；Anthropic 的思考回放需要签名且跨模型不兼容，本设计明确排除。
2. **dim 样式必须成对**：`full` 模式下所有早退路径（异常、Abort、step 切换）都要在 `finally` 输出 `\x1b[0m`，并沿用现有 `hiddenCursorWriters` 机制恢复光标。
3. **不要污染 stdout**：思考、摘要行、`/thinking` 输出、`run_end` 提示全部走 stderr；只有模型正文 `text_delta` 走 stdout。
4. **`empty_output` 不落消息**：保持会话最后一条消息仍为 user 消息，确保下一次请求消息交替合法；`repairToolUsePairs` 无需改动。
5. **续写会写入合成 user 消息**：会话 JSONL 中会看到 `[系统续写] ...` 消息，属于预期；后续做压缩或摘要时不应把它当作真实用户意图。
6. **外置文件的读取限制**：`read_file` 对单行超长文本会触发 `line-truncated` 且无法用 offset 继续读该行（既有行为）；对单行 JSON 大结果应通过 `run_shell` + `jq`/`python3` 读取。若 `tools.builtin.workspaceRoot` 与 `projectRoot` 不同，`tools.results.dir` 默认落在 projectRoot 下、可能位于 read_file 围栏之外，此时应把 `tools.results.dir` 配到 workspaceRoot 内，或只用 `run_shell` 读取。
7. **`.harness/results/` 不入库**：外置文件可能包含敏感接口返回（如微信读书数据），目录权限 `0o700`、文件 `0o600`，并加入 `.gitignore`。
8. **配置校验优先于降级**：`previewBytes > offloadThresholdBytes`、保留字段冲突等属于配置错误，启动即报错，不要留到运行时才发现。
9. **本地模型吞吐参考**：9B 4-bit 约 65 tok/s，`maxTokens: 32768` 最坏可拖 8 分钟以上；在启用思考的本地小模型上建议把 `agent.maxTokens` 降到 4096–8192，并用 `extraBody` 控制思考，或依靠 S3 把输入变小。

### 10.2 常见问题排查

| 现象 | 可能原因 | 处理 |
| --- | --- | --- |
| `show: summary/full` 仍看不到任何思考，但回答正常 | 本地服务未开启 `--reasoning-parser qwen3`（思考以 `<think>` 原样混在 `content` 中）；或使用了会丢弃思考字段的网关 | 检查服务启动参数；无 reasoning parser 时思考会出现在正文 `text_delta` 中，属于服务端行为 |
| `run_end` 报 `empty_output`，`/thinking` 有长文本 | 模型思考耗尽 `maxTokens`（与事故一致） | 查看 `/thinking` 尾部确认是否处于思考；对 qwen35 配置 `extraBody.chat_template_kwargs.enable_thinking: false` 或降低 `agent.maxTokens`；检查 `tools.results` 是否已启用并生效 |
| 出现 `Model stream ended without finish_reason and produced no output` | 服务端无 chunk 超时（vllm-mlx 默认 300s）静默 `[DONE]` | 检查 vllm-mlx 日志 `OUTPUT INACTIVITY TIMEOUT`；调大服务端 `--timeout` 或减小上下文；本提示即为预期保护 |
| `full` 模式终端颜色异常 / 正文变暗 | 思考流未正常收尾即出错或中断 | 属于缺陷：检查 `streamTurn` 的 `finally` 是否输出 `\x1b[0m`，补用例覆盖 |
| `/thinking` 提示 `暂无思考记录` 但模型确实思考了 | 服务未设 reasoning parser；或使用了 `persist: false` 且新进程未保留缓存 | 确认服务参数；需要跨会话查看时保持 `persist: true` |
| 续写后正文开头重复上一段 | 模型未遵守 `CONTINUATION_USER_PROMPT` | 当前不做自动去重；可降低 `temperature`、关闭思考、或关闭 `agent.continuation.enabled` 手工续写 |
| 工具结果未外置 | 结果字节数 ≤ `offloadThresholdBytes`；`tools.results.offloadThresholdBytes: 0`；项目层配置未信任被剥离；写盘失败降级并 warn | 检查配置解析结果（启动告警）与运行时 warn 日志 |
| 模型读不到外置文件 | `tools.results.dir` 在 `workspaceRoot` 之外被 `read_file` 围栏拒绝 | 把 `tools.results.dir` 配到 workspaceRoot 内，或让模型使用 `run_shell` 读取 |
| `.harness/results` 占满磁盘 | 缺少自动 GC | 清空目录即可；后续可按 sha256 引用计数或按时间清理实现 GC |
| 配置报错 `extraBody 不允许覆盖保留字段` | 误把 `max_tokens`、`messages` 等核心字段写进 `extraBody` | 仅保留给模型服务端的非核心字段（如 `chat_template_kwargs`），核心字段走既有配置项 |

---

## 11. 关键节点校验清单

### S1 完成前

- [ ] `src/types.ts` 事件类型与契约包 `thinking_delta` 已同步，服务端 `mapAgentEvent` 无遗漏分支
- [ ] 思考事件不进入 `messages`；假 fetch 断言下一轮请求体不含思考文本
- [ ] `thinking` 记录回放、非法记录告警、`clear()` 同步清空均有测试
- [ ] `summary` / `full` 在 TTY 与非 TTY、`off`、异常中断下的输出与 ANSI 收尾有测试
- [ ] `/thinking` 三种来源（session / 回调缓存 / 无记录）与 `/clear` 后清空有测试
- [ ] `pnpm typecheck && pnpm test` 全绿；本地 vllm-mlx 人工验收通过

### S2 完成前

- [ ] 不完整流 → `PROVIDER_STREAM_INCOMPLETE`；有输出无 `finish_reason` 保持 `stop`
- [ ] `empty_output` 不写 assistant 消息；`max_tokens` 保留已产出消息
- [ ] 续写次数、步数、合成 user 消息、默认关闭均有测试与文档一致
- [ ] `extraBody` 保留字段与 anthropic 限制在配置阶段报错；合并时核心字段优先级正确
- [ ] 契约 `run_end.reason` 校验、服务端 metrics、web 类型全部更新
- [ ] 事故场景人工复核：不再静默结束

### S3 完成前

- [ ] `offloadToolResult` 阈值边界、UTF-8 截断、预览换行对齐、stub 逐字格式均有测试
- [ ] 外置目录围栏、`O_NOFOLLOW` + `O_EXCL`、已存在文件类型校验与失败降级路径有测试
- [ ] `tools.results` 配置默认值、上限、`dir` 解析与未信任层剥离有测试
- [ ] `.harness/results/` 已加入 `.gitignore`，文件/目录权限符合 `0o600` / `0o700`
- [ ] 微信读书场景人工验收：会话记录为 stub，原文可查，模型结论正确；Skill 投影脚本生效
- [ ] 全套 `pnpm typecheck && pnpm test` 与既有功能回归通过

---

## 12. 后续可选扩展（本期不做）

1. **Web UI 折叠展示**：利用 `<details>` 把 `thinking_delta` 渲染为默认可折叠思考区（S1 已具备事件流，升级纯前端）。
2. **历史大结果置换 / 上下文压缩**：run 内或会话级把更早的 tool_result 替换为占位引用；与外置存储天然衔接。
3. **思考预算与续写自动去重**：接缝重叠检测、按前缀/后缀自动裁剪重复文本。
4. **外置文件 GC**：按会话删除、按时间或容量回收 `tools.results.dir`。
5. **工具级结构化投影**：在工具/技能层返回聚合视图 + 明细二级调用，减少进入外置阈值的概率。
6. **Anthropic 思考签名回放**：仅当需要跨轮保持思考一致性时评估，需单独安全与兼容设计。
7. **`/thinking` 翻页与导出**：支持指定 step、导出到文件或打开编辑器。
