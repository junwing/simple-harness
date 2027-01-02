# 思考可见性、max_tokens 处理与大工具结果治理（实现级设计 v1）

- 文档状态：待评审
- 关联事故会话：`c733dba9-765f-48e5-a3ba-2ed406d2f4a1`（位于 `~/.harness/.harness/sessions/`：该用户级配置 `~/.harness/config.yaml` 中 `session.dir: .harness/sessions` 相对用户层基准目录解析所致；未配置 `session.dir` 时项目默认目录为 `<projectRoot>/.harness/sessions`）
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

**契约版本与 Web 兼容策略**：

- `packages/contract/src/events.ts` 的 `CONTRACT_VERSION` 由 `1` bump 至 `2`：新增 `thinking_delta` 事件与 `run_end.reason` 新值属于 wire 层不兼容变更；`packages/contract/src/validate.ts`、契约/服务端/web 相关测试断言同步改为版本 `2`。
- **契约版本暴露点与测试甄别**：产品暴露点为 `server/src/app.ts:897` 的 `/api/meta` 响应 `contractVersion: CONTRACT_VERSION`（类型见 `packages/contract/src/api.ts:68`），bump 后该字段值变为 `2`；当前 `server/test/auth.test.ts:271` 断言 `metaBody.contractVersion === 1`，需改为 `2`（Web 端不读取该字段）；`web/test/components.test.tsx:111/174/303` 三处 `/api/meta` mock 响应也硬编码了 `contractVersion: 1`——**可保留不改**（`MetaResponse.contractVersion` 为 `number`，`packages/contract/src/api.ts:68`，不会 typecheck 失败；`web/src/App.tsx:614` 只读 `meta.model`、不读该字段，行为不受影响），仅作点名纳入甄别清单；上线前确认无外部监控/客户端依赖 `=== 1`。测试文件中的版本硬编码需逐个甄别，具体见 8.6 第 1、6 条（不得全局一律替换，版本负例必须保留 `v: 1`）。
- 服务端与 Web 前端同仓同步发布（同一部署产物），不承诺旧前端兼容新服务端。
- **Web 前向兼容（严格校验与宽松分类分离）**：严格校验 `isRunEventEnvelope` 保持拒绝未知 `run_end.reason` 与未知事件类型（用于生产端 / 契约测试）；契约包新增宽松分类器 `classifyRunEvent(raw, expectedEvent?)`，并在 `packages/contract/src/index.ts` barrel 重导出（web/server 均从 `@harness/web-contract` 包根导入）。**类型定义位置**：`WidenedRunEndEnvelope` 与 `RunEventClassification` 统一定义在 `packages/contract/src/events.ts`（只定义一份；仓库不存在 `RunEndPayload` 导出，直接使用 `RunEventPayloadMap['run_end']`，见下方类型式）：
  - `WidenedRunEndEnvelope = Omit<Extract<AnyRunEventEnvelope, { type: 'run_end' }>, 'payload'> & { payload: Omit<RunEventPayloadMap['run_end'], 'reason'> & { reason: string } }`——依赖同文件 `AnyRunEventEnvelope`（`events.ts:58-60`）与 `RunEventPayloadMap['run_end']`（`events.ts:40-43` 匿名类型），**不新增 `RunEndPayload` 导出**；
  - `classifyRunEvent` 函数实现放在 `packages/contract/src/validate.ts` 并从 `./events.ts` 导入上述类型，禁止两处各定义一份同名类型。返回类型：
  - `{ kind: 'valid'; event: AnyRunEventEnvelope }`（**必须是 `AnyRunEventEnvelope`**（`events.ts:58-60`），而非默认类型参数的 `RunEventEnvelope`（`events.ts:48-56`）——后者 `type`/`payload` 均为联合、不是可辨识联合，既不能赋给 `App.tsx` 的 `onEvent`，也会让 `switch (event.type)` 收窄失效）
  - `{ kind: 'unknown_type'; type: string }`
  - `{ kind: 'unknown_run_end_reason'; event: WidenedRunEndEnvelope }`（基于 `Extract<AnyRunEventEnvelope, { type: 'run_end' }>` 与 `RunEventPayloadMap['run_end']` 将 `payload.reason` 放宽为 `string`，其余字段不变）
  - `{ kind: 'invalid'; message: string }`
- 职责边界：`JSON.parse` 仍留在 `web/src/api/sse.ts` 的 `dispatch()`（`sse.ts:156-160`），解析失败直接抛 `ProtocolError`；`classifyRunEvent` 只接收**已解析的值**与 SSE `event:` 名（`expectedEvent`，`sse.ts:152` 的 `expectedEvent` 变量；缺省或空串时跳过事件名一致性检查）。
- **判定顺序（固定，前序失败不得回退成后续分类）**：
  1. 版本：`raw` 非对象、缺 `v` 或 `v !== CONTRACT_VERSION` → `invalid`；
  2. 信封必填字段：将严格校验 `validate.ts:113-128` 中**除版本判定与 type 枚举判定之外**的字段部分抽成共享谓词 `isEnvelopeFields(raw)`（模块私有，不导出），由 `isRunEventEnvelope` 与 `classifyRunEvent` 共同调用；**精确边界**——`isEnvelopeFields(raw)` 只检查：`seq` 为**整数且 ≥ 1**、`ts` 为 `Date.parse` 可解析的**字符串**、`runId` / `sessionId` 非空字符串、`typeof type === 'string'`、`isRecord(payload)`（对应原 `:113-128`，其中 `payload` 的 `isRecord` 在 `:126-128`）；**`value.v === CONTRACT_VERSION` 留在第 1 步、`isRunEventType(type)` 留在第 4 步，均不得进入共享谓词**（原 `:113-125` 的 `if` 块同时包含这两项，整块复用会让第 4 步 `unknown_type` 永不可达，与 8.6 第 5 条冲突）。**`isEnvelopeFields` 必须是类型守卫，签名明确为**：

```ts
function isEnvelopeFields(raw: Record<string, unknown>): raw is {
  seq: number;
  ts: string;
  runId: string;
  sessionId: string;
  type: string;
  payload: Record<string, unknown>;
};
```

  （若返回普通 `boolean`，`isRunEventEnvelope` 收窄后调用 `isValidPayload(type, payload)`（`validate.ts:81`）时 `value.payload` 仍为 `unknown`，直接报 TS2345，已在仓库 tsc 实测复现）。任一字段不满足 → `invalid`（注意 `ts: 123`、`seq: 0` 必须判 `invalid`）；
  3. 事件名一致性：`expectedEvent` 非空且 `raw.type !== expectedEvent` → `invalid`（例如 `event: text_delta` + `data.type: unknown` 必须判 `invalid` 而不是 `unknown_type`）；
  4. `type` 是否已知：`isRunEventType(raw.type)` 为假 → `unknown_type`；
  5. 已知 `type` 的 payload 结构：非 `run_end` 直接走严格 `isRunEventEnvelope`（失败 → `invalid`）；`run_end` 先校验 `payload` 基础形状（`reason` 必须为字符串；`usage` 若存在**复用严格校验的 `isUsageWire`**（`validate.ts:53-79`），不做宽松对象检查），不合法 → `invalid`；
  6. 仅对 `type === 'run_end'`：`reason` 不在已知枚举 → `unknown_run_end_reason`；否则走严格 `isRunEventEnvelope`（通过 → `valid`，失败 → `invalid`）。
  - 反例约束：`v: 1` + 未知 `type` → 第 1 步即 `invalid`；版本 / 结构非法优先于 `unknown_type`。
- `dispatch()` 分支行为（`sse.ts:164` 的 `isRunEventType` 与 `:167-168` 的 `isRunEventEnvelope` 两道严格门由 `classifyRunEvent` 取代）：
  - `valid` → 正常调用 `onEvent(event)`；
  - `unknown_type` → 忽略并继续读取后续事件（不调用 `onEvent`、不抛 `ProtocolError`、不终止流）；
  - `unknown_run_end_reason` → **仍调用 `onEvent` 交付放宽后的 `run_end` 事件**（不抛错）：`streamRun` 的 `onEvent` 包装（`sse.ts:270-277`）收到 `run_end` 后置 `terminal = true`，结尾不会因 `!terminal` 抛 `StreamInterruptedError`（`:290-295`），`web/src/App.tsx:447-462` 的 `run_end` 分支可正常执行 `running: false` 与 `markAssistantDone`；未知 `reason` 原样写入 `runEndReason`（`App.tsx:455`），UI 不识别即不作特殊展示；
  - `invalid` → 抛 `ProtocolError`。
- Web 类型放宽点（**三处事件交接签名必须同步放宽为 `AnyRunEventEnvelope | WidenedRunEndEnvelope`，否则 `dispatch()` 中 `onEvent(widened)` 直接编译失败**）：
  - `web/src/types.ts:34`：`runEndReason` 由 `'completed' | 'max_steps'` 放宽为 `'completed' | 'max_steps' | 'max_tokens' | 'empty_output' | (string & {})`（保留已知值补全并允许未知原因字符串），否则 `App.tsx:455` 赋值 `event.payload.reason` 编译失败；**注意 `web/src/types.ts` 全文只有 `RunState` / `runEndReason` 等本地状态类型，不存在事件联合类型**——Web 事件类型全部来自 `@harness/web-contract` 的 `AnyRunEventEnvelope`，`thinking_delta` 随契约包 `events.ts` 类型变更自动获得，`web/src/types.ts` 无需新增事件联合；
  - `web/src/api/sse.ts:50`（`SseParserHandlers.onEvent` 形参）；
  - `web/src/api/sse.ts:182`（`StreamRunOptions.onEvent` 形参）；
  - `web/src/App.tsx:401`（`handleEvent` 形参）。
  - 交接签名放宽只影响从 SSE 进入的入口；`App.tsx` 的 `run_end` 分支（`:447-462`）按事件 `type` 判别后访问 `payload.reason` 仍成立。
- **现有 web 测试同步适配**：`web/test/sse.test.ts` 有 4 处 `const events: AnyRunEventEnvelope[] = []` + `onEvent: (event) => events.push(event)`（行 `34/37`、`59/60`、`137/152`、`166/180`）。`SseParserHandlers.onEvent`（`sse.ts:50`）与 `StreamRunOptions.onEvent`（`:182`）放宽后，内联 handler 把放宽事件 push 进 `AnyRunEventEnvelope[]` 会在 `strict` 下直接 typecheck 失败；而 web 的 `tsconfig.json` 的 `include` 含 `test`，新验收命令又会跑 web typecheck。这 4 处必须同步改为 `Array<AnyRunEventEnvelope | WidenedRunEndEnvelope>`（或在 handler 内收窄），并在 8.6 第 6 条作为用例/编译检查项点名（见 §6、§9 1.6）。
- `web/src/App.tsx` 对 `thinking_delta` 在本期（v2）**无需生产代码改动**：既有 `switch (event.type)` 的 `default: break;`（`App.tsx:402/488`）天然忽略未知事件且不会编译报错，`MessageList.tsx:29` 只判断 `runEndReason === 'max_steps'`、与思考无关。本期仅补 8.6 第 8 条的可判定用例（不崩溃、流不中断、正文不出现思考文本）；缓冲累积与 `<details>` 折叠区渲染仅列为可选增强，S1 不验收。

### 3.2 `run_end.reason` 语义表

| reason | 触发条件 | 会话是否写入 assistant 消息 | CLI 行为 |
| --- | --- | --- | --- |
| `completed` | 模型产出正文或工具调用后正常结束，且无未完成续写 | 是（原有逻辑） | 原有行为 |
| `max_steps` | 达到 `agent.maxSteps` 上限 | 是（原有逻辑） | 既有提示 `[agent] 已达到最大步数，提前停止` |
| `max_tokens` | `finish_reason=max_tokens`，且已有非空正文或工具调用，续写关闭或次数耗尽 | 是（保留已产出内容） | 新增提示：`[agent] 回复达到 maxTokens 上限被截断，本轮已停止（可调大 agent.maxTokens 或开启 agent.continuation.enabled）` |
| `empty_output` | `finish_reason=max_tokens` 且本 step 正文与工具调用均为空 | **否**（不写入空 assistant 消息） | 新增提示：`[agent] 模型未产生正文就结束了（可能思考耗尽 maxTokens 或服务端超时）；空回复未写入会话` |

补充规则：

- 流在无 `finish_reason` 的情况下结束且**完全没有**任何正文/工具调用时，Provider 抛 `ProviderError`（code `PROVIDER_STREAM_INCOMPLETE`），不进入 `empty_output`；CLI 按既有 `[error] ...` 输出，不写入空消息。
- `run_end` 的 `reason` 变化同步扩展 `packages/contract/src/events.ts` 的 `run_end.reason` 联合类型与 `packages/contract/src/validate.ts` 的 `run_end` 校验分支（新增允许 `max_tokens`、`empty_output`）；契约版本与 Web 兼容策略见 3.1。
- 服务端 `runs_finished_total` 指标中 `max_tokens` 与 `empty_output` 各自独立成桶；`server/src/app.ts` 的 `finishedReason` 窄联合类型同步扩展并透传真实 `reason`（见 §6）。**边界**：`finishedReason` 六值中 `error` / `cancelled` 仅来自 `mapRunException`（`server/src/errors.ts:34-39`，走 `run_error` 事件）与 abort 分支（`server/src/app.ts:633-635`），**不经 `run_end` 信封**；契约 `RunEventPayloadMap['run_end'].reason`（`events.ts:40-43`）仍只有四值（`completed` / `max_steps` / `max_tokens` / `empty_output`），`isValidPayload` 的 reason 白名单不得加入 `error` / `cancelled`（否则与 8.6 第 2 条「未知 reason 被严格拒绝」冲突）。

### 3.3 思考记录与会话接口（`src/session/types.ts`）

```ts
/** 单步模型思考记录；仅用于审计与展示，不参与模型消息历史。 */
export interface ThinkingRecord {
  runId: string;
  step: number;
  /** step 从 1 开始，与该 step 的 Assistant 消息对齐。 */
  /** 思考起止：首个 reasoning_delta 到最后一个 reasoning_delta 的时间差（不含后续正文生成时间）。 */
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

> **破坏性公共 API 变更（需在发布说明与 `AGENT.md` 标注）**：`Session` 接口由 `src/index.ts` 导出，新增必填成员 `thinking` 与 `appendThinking` 会让外部自定义 `Session` 实现编译失败。当前包版本为 `0.6.0`，本变更随 `v0.7.0` 发布；按 `AGENT.md` §3 DoD，实施时必须同步更新 `AGENT.md` 的 §4.4 Session（接口变化与破坏性说明）、§4.5 Agent 与事件（`reasoning_delta`、`run_end` 新 reason）、§4.7 CLI（三档展示与 `/thinking`）以及目录结构（新增 `src/tools/result-store.ts`）。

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
- 第 3 行固定格式 `preview (first <N> bytes):`，其中 `<N>` 为按 5.5.2 换行对齐后的**实际预览字节数** `previewBytesActual`（≤ 配置的 `previewBytes`，未触发换行对齐时等于 `previewBytes`；3.4 示例中的 4096 即该实际值）。
- 预览原文后若不以换行结尾补一个换行，再输出省略标记行；省略字节数 = 总字节数 − `previewBytesActual`（以实际预览的 UTF-8 字节长度计）。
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
| `tools.results.previewBytes` | integer | 未显式配置时：阈值 > 0 取 `min(4096, offloadThresholdBytes)`，阈值 = 0 取 `4096` | `256..1048576`；显式配置且阈值 > 0 时须 ≤ `offloadThresholdBytes`（见 4.3） | 占位文本保留的前缀字节数上限 |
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
   - 单层归一化只做类型与非空校验；`models.<id>.extraBody` 若为数组/非对象由 schema 拒绝；`tools.results.dir` 非空字符串（空串报字段错误）；`tools.results.offloadThresholdBytes` 用 `takeNonNegativeInteger`（负数/非整数报 `ConfigError`，`0` 合法）；`tools.results.previewBytes`、`agent.thinking.maxBytes`、`agent.continuation.maxCount` 用 `takePositiveInteger`（0/负数/非整数报 `ConfigError`）。
3. `src/config/validate.ts`：
   - agent 解析内联在 `resolveConfig()`（`src/config/validate.ts:75-86`，当前写作 `const agent: ResolvedAgentConfig = { maxSteps: ... }`），在此处补齐默认值：`thinking: { show: agentData.thinking?.show ?? 'summary', persist: agentData.thinking?.persist ?? true, maxBytes: agentData.thinking?.maxBytes ?? 262144 }` 与 `continuation: { enabled: agentData.continuation?.enabled ?? false, maxCount: agentData.continuation?.maxCount ?? 2 }`；`show` 非枚举值抛 `ConfigError(CONFIG_VALIDATION_ERROR)`；
   - `extraBody` 校验：
     - 序列化后字节数（UTF-8）> 16384 → `ConfigError`，字段 `models.<id>.extraBody`，消息含上限值；
     - 顶层键命中保留集合 `['model','messages','stream','stream_options','tools','max_tokens','max_completion_tokens','temperature','n','stop','top_p','stream_include_usage']` 任一 → `ConfigError`，消息 `extraBody 不允许覆盖保留字段 "<key>"`；
     - 最终选中模型 `type !== 'openai-compatible'` 且配置了 `extraBody` → `ConfigError`，消息 `extraBody 仅支持 openai-compatible 模型`；
   - `resolveTools` 补齐 `results`：
     - 阈值缺省为 `16384`；`previewBytes` 未显式配置时：阈值 > 0 取 `Math.min(4096, offloadThresholdBytes)`，阈值 = 0 取 `4096`（避免用户仅调小阈值时被默认 4096 误伤，例如只配 `offloadThresholdBytes: 512` 时默认预览为 512）；
     - 关系校验使用**收敛后**（`applyLayerLimits` 在 `resolveConfig` 之前执行）的生效阈值，而非用户原始配置值：显式配置 `previewBytes` 且生效阈值 > 0 且 `previewBytes > 生效阈值` → `ConfigError`，字段 `tools.results.previewBytes`，消息说明「`previewBytes (<previewBytes>) 不能大于生效的 offloadThresholdBytes (<生效值>，<若与配置原值不同写明原值已按范围 [256, 1048576] 收敛>)，可省略 previewBytes 使用默认值`」；例如配置 `offloadThresholdBytes: 100` 先收敛为 256，显式 `previewBytes: 300` 会因 300 > 256 报错（见 8.5 第 2 条）；阈值 = 0 时跳过该关系校验；
     - `dir` 用与 `memory.project.dir` 相同的方式解析为绝对路径（相对 `projectRoot`），并校验 realpath 位于 `projectRoot` 内，越界抛 `ConfigError`（沿用既有措辞风格）；该校验在配置层独立实现（示例命名 `inspectResultDir`），与 `result-store` 的围栏判定互不复用、由共享 fixture 对齐（见 5.5.2）。
4. `src/config/index.ts`：
   - 新增常量：
     - `MIN_THINKING_MAX_BYTES = 1024`、`MAX_THINKING_MAX_BYTES = 1_048_576`；
     - `MAX_CONTINUATION_COUNT = 5`；
     - `MAX_EXTRA_BODY_BYTES = 16_384`；
     - `MIN_RESULT_OFFLOAD_THRESHOLD = 256`、`MAX_RESULT_OFFLOAD_THRESHOLD = 1_048_576`；
     - `MIN_RESULT_PREVIEW_BYTES = 256`、`MAX_RESULT_PREVIEW_BYTES = 1_048_576`；
   - 现有 `limitValue(value, maximum, fieldPath, context)` 只处理上限，仓库暂无下限收敛机制；本次**新增** `limitRange(value, minimum, maximum, fieldPath, context)`（既有 `limitValue` 不动），语义与 `limitValue` 保持一致：
     - `value === undefined` → 返回 `undefined`；
     - `minimum <= value <= maximum` → 返回 `value`；
     - 未信任层（`context.untrusted`）→ `recordIgnoredField` 并返回 `undefined`（字段删除，Resolve 阶段回退默认值）；
     - 可信层越界 → 收敛为区间边界 `Math.min(Math.max(value, minimum), maximum)` 并推送 `CONFIG_VALUE_CLAMPED` 告警（消息写明原值、范围与收敛结果）。
     - **可达性说明**：`tools.results.*` 位于 `tools` 段，未信任项目层在 `stripUntrustedLayerFields`（`src/config/index.ts:154/204`）已整段删除并被更早的剥离阶段处理，不会进入 `limitRange`；因此未信任忽略分支只对 `agent.thinking.maxBytes` / `agent.continuation.maxCount` 生效（`agent` 段未信任层仅剥离 `system`）。测试按此编写（见 8.5 第 3、4 条）。
   - 在 `applyAgentLimits` 中：`thinking.maxBytes` 用 `limitRange` 范围 `[MIN_THINKING_MAX_BYTES, MAX_THINKING_MAX_BYTES]`；`continuation.maxCount` 用 `limitRange` 范围 `[1, MAX_CONTINUATION_COUNT]`（normalize 已保证为正整数，`>5` 时收敛为 5）。默认值在 Resolve 阶段补齐。
   - 在 `applyToolsLimits` 中：
     - `results.offloadThresholdBytes`：`0` 直接放行（关闭外置）；非 0 用 `limitRange` 范围 `[MIN_RESULT_OFFLOAD_THRESHOLD, MAX_RESULT_OFFLOAD_THRESHOLD]`（如可信层 `512` 保持 `512`；`100` 收敛为 `256` 并告警；未信任层越界则忽略并回退默认）；
     - `results.previewBytes`：用 `limitRange` 范围 `[MIN_RESULT_PREVIEW_BYTES, MAX_RESULT_PREVIEW_BYTES]`；与阈值的关系校验放在 Resolve 阶段（按第 3 条规则）。
   - 同步导出新增 `Resolved*` 类型（`src/config/index.ts` 与 `src/index.ts`）。
5. `.harness/config.example.yaml`：追加 4.2 的示例片段（注释说明默认值与关闭方式）。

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

- 维护 `finishReason: string | null`（既有）与 `producedOutput = textCount > 0 || pendingCalls.size > 0`（`textCount` 在每次 `text_delta` 产出时自增；**思考事件 `reasoning_delta` 不计入 `producedOutput`**）。
- 若 `finishReason === null` 且 `!producedOutput`：
  - 不产出 `finish` 事件；
  - 抛 `new ProviderError('Model stream ended without finish_reason and produced no output', { code: 'PROVIDER_STREAM_INCOMPLETE' })`。
- 若 `finishReason === null` 且 `producedOutput`：保持现状，`finish` 映射为 `stop`。
- Anthropic 流同理：**思考不计入有效输出**（与 OpenAI 侧 `producedOutput` 口径一致）；若未收到 `stop_reason` 且无任何正文文本、无工具调用，则抛 `ProviderError(code: 'PROVIDER_STREAM_INCOMPLETE')`；有正文或工具调用产出但无 `stop_reason` 时维持现状（`finish` 映射为 `stop`）。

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
}

/** 单个 step 的思考状态：由 run() 创建并持有，streamModelTurn 写入（唯一事实来源）。 */
interface StepThinkingState {
  text: string;
  startedAt?: number;
  endedAt?: number;
  written: boolean;
}

// 签名变化：streamModelTurn 增加 stepThinking 参数，返回值不再携带思考字段
async *streamModelTurn(
  signal: AbortSignal,
  stepThinking: StepThinkingState,
): AsyncGenerator<ProviderEvent, StepOutput>;
```

- 消费 Provider 事件时：
  - `reasoning_delta`：若 `stepThinking.startedAt` 未定义则记录 `Date.now()`；每次收到都更新 `stepThinking.endedAt = Date.now()`；`stepThinking.text += event.text`；`yield { type: 'reasoning_delta', text: event.text }`；
  - `text_delta` / `tool_call` / `usage` 逻辑不变；
  - `finish`：记录 `finishReason = event.reason`（当前实现忽略该事件，需要改为保存）。
- 单一来源：`StepOutput` 不再包含 `thinkingText` / `thinkingDurationMs`，思考文本与起止时间只保存在 `run()` 传入的 `stepThinking` 上，避免 `StepOutput` 与 `stepThinking` 双源；`durationMs` 由 `run()` 在写入记录时根据 `stepThinking.startedAt/endedAt` 计算。
- 计时口径：在**最后一个 `reasoning_delta`** 处停表——`durationMs = stepThinking.startedAt === undefined ? 0 : Math.max(0, Math.round((stepThinking.endedAt ?? stepThinking.startedAt) - stepThinking.startedAt))`，只覆盖推理阶段，不把随后的正文生成时间算入（避免 7.5 中动态行与摘要耗时不符的现象）。时钟使用 `Agent` 内部 `Date.now()`，**不新增公开 `AgentOptions.now` 注入**（遵循 AGENT.md §6 不做投机性抽象；同侧既有先例是 CLI 的 `StreamTurnOptions.clock`）；单元测试使用 Node 内置 `mock.timers`（`mock.timers.enable({ apis: ['Date'] })` + `mock.timers.setTime(...)`）推进时间，不依赖生产代码暴露钩子。
- `stepThinking.text === ''` 时不产生 thinking 记录。
- 告警注入：`AgentOptions` 增加可选 `warn?: (message: string) => void`（未提供时默认 `(m) => console.warn(\`[agent] ${m}\`)`，与 `src/session/file.ts:15-16/43` 的注入 `warn` 先例及 `OffloadOptions.warn` 保持一致），用于 `finally` 补写思考记录失败等非致命告警；Agent 内部**不直接调用裸 `console.warn`**（遵循 `AGENT.md:421`「不在 agent 内部耦合日志或 UI」）。`bootstrap` 不新增配置字段，按默认实现注入即可，测试可注入假 `warn` 断言。

#### 5.2.2 写入思考记录（`AgentRuntime.run` 循环内）

在 `streamModelTurn` 返回后、构造并写入 assistant 消息之前：

1. 若 `stepThinking.text !== ''` 且 `this.thinkingPersist` 为 true：
   - 计算 `durationMs = stepThinking.startedAt === undefined ? 0 : Math.max(0, Math.round((stepThinking.endedAt ?? stepThinking.startedAt) - stepThinking.startedAt))`；
   - 按 `this.thinkingMaxBytes` 截断：`Buffer.byteLength(stepThinking.text, 'utf8') > maxBytes` 时，用 UTF-8 安全前缀截断（`sliceUtf8Prefix` 实现于 `src/tools/utf8.ts`，S1 创建，规则见 5.5.3）取前 `maxBytes` 字节对应文本，`truncated = true`；否则原样，`truncated` 省略；
   - **先置 `stepThinking.written = true`，再调用** `this.session.appendThinking({ runId, step, durationMs, text, ...(truncated ? { truncated: true } : {}) })`：若 `appendThinking` 抛 `SESSION_IO_ERROR`，该错误直接向上抛出，`finally` 因 `written` 已为 true 不会再次写入或掩盖原始异常；
   - `runId` 使用本轮 `run_start` 生成的 UUID（现有 `run()` 内局部变量，需提升为可复用变量）。
2. `thinkingPersist === false` 时不调用 `appendThinking`；当前进程内 `/thinking` 的查看由 CLI 侧通过事件流缓存实现（见 5.3.3 的 `onThinkingComplete` 回调），Agent 侧不新增额外公开接口。
3. **异常路径同样落盘（step 级 finally + `written` 守卫 + 异常隔离）**：`run()` 的 step 循环中，为**每一次模型流调用**新建独立 `stepThinking: StepThinkingState = { text: '', written: false }`（每轮 step 新建，作用域严格限定在单个 step 内，多 step 之间不串状态），并把该 step 的模型调用包装为 `try/catch/finally`：
   - `streamModelTurn(signal, stepThinking)` 每产出 `reasoning_delta` 时更新该对象（不依赖正常返回值；`StepOutput` 不再携带思考字段，单一来源见 5.2.1）；
   - 正常路径按第 1 条处理（先置 `written = true` 再写入）：若写入抛 `SESSION_IO_ERROR`，直接抛出该 IO 错误，`finally` 不再重试；
   - `finally` 中仅当 `!stepThinking.written && stepThinking.text !== '' && persist` 时，按第 1 条同一套截断与记录规则补写一次，且**补写整体包在 `try/catch` 中**：补写失败（例如同样抛 `SESSION_IO_ERROR`）不覆盖当前正在抛出的原始异常，仅通过注入的 `this.warn('思考记录补写失败：<message>')` 记录一次（默认 `[agent]` 前缀 `console.warn`，见 5.2.1；测试注入假 `warn` 断言）；随后异常继续向上抛出。因此正常路径只写 1 条、Provider 异常路径（`PROVIDER_STREAM_INCOMPLETE`、流解析错误、网络错误、Abort 取消）也最多写 1 条，且原始异常不会被 `finally` 的二次错误替换；
   - 代价是会话文件可能出现「只有 `thinking` 记录、没有对应 assistant 消息」的条目，回放与 `repairToolUsePairs` 均不受影响（`thinking` 不进入 `messages`，见 10.1 第 10 条）。

注意：即使本 step 最终走 `empty_output`（见 5.4.2），只要 `stepThinking.text` 非空且 `persist` 为 true，思考记录仍要写入，便于事故复盘；但不写 assistant 消息。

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
- 动态行文本：`… 思考中 ${formatCharCount(chars)} 字 · ${formatDuration(elapsedMs)}`，用 `this.writer.columns` + 现有 `truncateByWidth` 截断，刷新间隔与清理时序复用 `StatusLine` 的 `STATUS_LINE_INTERVAL_MS` 语义（建议抽公共基类或复用同一套 hideCursor/showCursor 与 `\r\x1b[2K` 清理序列）。**思考展示必须在 `text_delta` 与 `tool_start` 之前收尾**（见 5.3.3）：否则 `StatusLine.start()` 会与思考动态行争抢同一行，dim 样式也会泄漏到工具调用块。
- 耗时展示统一复用既有 `formatDuration`（`src/cli.ts:295-303`，实际三档：`<1000ms` 输出两位小数如 `0.05s`（极短/0 耗时也走此档，摘要行会是 `0.0s` / `0.05s` 而非一位小数）、`<60s` 输出一位小数 `12.3s`、`≥60s` 输出 `1m18s` 且秒向下取整），不得在思考展示中另写中文单位格式；第 7 章示例与该格式一致。
- 计数口径说明（有意设计）：展示层「字数」按 Unicode 码点统计（面向阅读体验）；持久化截断按 UTF-8 字节 `maxBytes`（面向磁盘预算），两者口径不同、互不换算。

#### 5.3.3 `streamTurn` 展示状态机

`StreamTurnOptions` 增加：

- `thinkingShow?: 'off' | 'summary' | 'full'`（默认 `'summary'`）；
- `thinkingPersist?: boolean`（默认 `true`，用于摘要行文案区分「/thinking 查看全文」与「未持久化」）；
- `thinkingMaxBytes?: number`（默认 `262144`，用于回调记录按与 Agent 相同的 `sliceUtf8Prefix` 截断并计算 `truncated`；`sliceUtf8Prefix` 从 S1 创建的中立纯函数模块 `src/tools/utf8.ts` 导入，见 5.5.3 与 §6，CLI → tools 方向不产生反向依赖）；
- `onThinkingComplete?: (record: { step: number; text: string; durationMs: number; truncated: boolean }) => void`（**与 `show` 档位解耦**：只要本 step 收到过至少一个 `reasoning_delta`，无论 `off` / `summary` / `full`，都在 step 收尾时回调一次；无思考的 step 不回调）。

以上选项由 `main` 从 `config.agent.thinking` 取值，经扩展后的 `RunReplOptions` 透传到 `streamTurn`（见 5.3.5）。

处理事件：

- `step_start`：复位 step 内思考状态（`active=false`、`fullStarted=false`、`chars=0`、文本缓冲清空、`hadThinking=false`）。
- `reasoning_delta`：任何档位都先更新内部累积状态（`hadThinking=true`、码点数、文本缓冲）；展示行为按档位：
  - `off`：不展示任何内容，但仍维护状态以保证收尾时触发 `onThinkingComplete`；
  - `summary`：TTY 下首次触发 `ThinkingLine.start(now)`，后续只累加码点数；非 TTY 只累加；
  - `full`：首次收到时写 `── 思考 ──\n` + `\x1b[2m`（非 TTY 不写 ANSI）；随后写 `escapeControlChars(text)`；记录已写字节以判断结尾换行。
- `text_delta`：若当前处于思考展示（`summary` 动态行活跃或 `full` 未结束），先收尾思考展示（清动态行 / 补 `\x1b[0m` 与换行 / 写 `── /思考 ──\n`），再写正文。避免 dim 样式泄漏到正文。
- `tool_start`：与 `text_delta` 执行**完全相同**的思考收尾（清动态行 / 补 `\x1b[0m` 与换行 / 写 `── /思考 ──\n`），之后才允许 `StatusLine.start()` 接管同一行。5.2.3 明确支持 `reasoning_delta → tool_start` 的无正文路径，不在此收尾会导致动态行争抢与 dim 泄漏到工具调用块。
- `step_end` / `run_end`：若思考展示仍活跃则收尾；`summary` 输出结束摘要行（仅当本 step 有过思考）；若本 step `hadThinking`，无论 `show` 档位，均触发一次 `onThinkingComplete` 回调（回调文本先按 `thinkingMaxBytes` 用 `sliceUtf8Prefix` 截断，超出时 `truncated: true`；`durationMs` 使用 `reasoning_delta` 最后一次到达时间与首次到达时间之差）。摘要行格式：
  - 有持久化：`[思考] ${chars} 字 / ${duration}（/thinking 查看全文）`
  - 无持久化（由 `thinkingPersist` 决定）：`[思考] ${chars} 字 / ${duration}（未持久化）`
- 异常 / 取消（catch 分支）：`finally` 中必须先恢复 ANSI（`\x1b[0m`）并清理动态行/光标，再输出 `[error] ...`；禁止让终端停留在 dim 或隐藏光标状态。若异常前本 step 已有思考，仍先触发 `onThinkingComplete` 再抛错。
- 思考全文超过终端缓冲不截断（由终端 scrollback 承担）；动态行只在 `summary` 模式生效。

CLI 缓存（供 `/thinking` 使用）：**不使用模块级或全局可变状态**。`runRepl` 维护 `let lastThinking: { step: number; text: string; durationMs: number; truncated: boolean } | undefined`，通过 `StreamTurnOptions.onThinkingComplete` 回调更新（每次回调覆盖为最近一个有思考的 step；触发条件与 `show` 档位解耦，见上）。回调记录中的 `truncated` 与截断文本由 `streamTurn` 依据 `thinkingMaxBytes` 自行计算（与 Agent 持久化规则一致），不依赖 Agent 额外事件。`/thinking` 读取优先级：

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

#### 5.3.5 REPL 选项透传与提示文案

- `RunReplOptions` 增加 `thinkingShow?: 'off' | 'summary' | 'full'`、`thinkingPersist?: boolean`、`thinkingMaxBytes?: number`；`runRepl` 调用 `streamTurn(agent, line, writers, controller.signal, { thinkingShow, thinkingPersist, thinkingMaxBytes, onThinkingComplete })`（当前调用点 `src/cli.ts:1007` 不带 options，需要同步修改）；`onThinkingComplete` 把记录写入 `runRepl` 维护的 `lastThinking`。
- `main()` 从 `config.agent.thinking` 取值传入 `runRepl`：`thinkingShow: config.agent.thinking.show`、`thinkingPersist: config.agent.thinking.persist`、`thinkingMaxBytes: config.agent.thinking.maxBytes`。
- `runRepl` 的 `/clear` 分支在 `agent.session.clear()` 后同时置 `lastThinking = undefined`。
- 提示文案生成抽成可导出的纯函数：`export function buildReplHints(interactive: boolean): string`，`main()` 调用它替代内联拼接。交互模式返回 `输入 /exit 退出，/clear 清空会话，/thinking 查看最近思考，行尾加 \ 可续行`；非交互模式返回 `输入 /exit 退出，/clear 清空会话，/thinking 查看最近思考`。`test/cli.test.ts` 目前没有任何提示文案断言（`replHints` 仅存在于未导出的 `main()` 中），因此本次为**新增** `buildReplHints` 两个分支的用例，而不是更新既有断言。

### 5.4 S2：max_tokens、空输出与续写

#### 5.4.1 Provider 侧

- `mapFinishReason` 已把 `length` 映射为 `max_tokens`，无需修改。
- 新增 5.1.3 的不完整流检测。
- `OpenAICompatibleProviderOptions` 增加 `extraBody?: Record<string, unknown>`；`buildRequestBody` 合并顺序：
  1. 先写入 `extraBody` 的所有顶层键；
  2. 再写入引擎生成的核心字段（`model`、`messages`、`stream`、`stream_options`、`tools`、`max_tokens`/`max_completion_tokens`、`temperature`），保证核心字段不会被覆盖（配置校验已拒绝保留键，这里是第二道防线）。
- `src/providers/registry.ts`：`commonOptions(model, deps)` 被 openai-compatible 与 anthropic 两个工厂共用，**不得**把 `extraBody` 放进 `commonOptions`（对象变量传参不做多余属性检查，会静默传入 Anthropic 工厂）。只在 openai-compatible 的 `create` 中展开：

```ts
registry.register('openai-compatible', {
  create: (model, deps) =>
    new OpenAICompatibleProvider({
      ...commonOptions(model, deps),
      ...(model.maxTokensField !== undefined ? { maxTokensField: model.maxTokensField } : {}),
      ...(model.extraBody !== undefined ? { extraBody: model.extraBody } : {}),
    }),
});
```

  `commonOptions` 保持 provider 无关；Anthropic 工厂不接收 `extraBody`（配置阶段已对非 openai-compatible 模型拒绝该字段）。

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
```

`src/runtime/bootstrap.ts` 在 `createAgent` 时由 `config.tools.results` 与 `config.projectRoot` 组装传入（`dir`、`thresholdBytes`、`previewBytes`、`projectRoot` 一一对应 `OffloadOptions` 同名字段；`warn` 若 `AgentOptions.resultOffload` 上显式提供了则一并透传给 `offloadToolResult`，未提供则不传、由 result-store 使用默认带前缀 `console.warn`）；`storage: memory` 的会话同样应用（内存会话 messages 里的 stub 同样利于压缩后续请求体积，且文件已落盘）。

#### 5.5.2 外置算法（新增模块 `src/tools/result-store.ts`）

导出纯函数与类型：

```ts
export interface OffloadOptions {
  dir: string;
  thresholdBytes: number;
  previewBytes: number;
  projectRoot: string;
  /** 可选告警出口；未提供时模块内部使用 `(m) => console.warn(\`[result-store] ${m}\`)`（非静默） */
  warn?: (message: string) => void;
}

export interface OffloadResult {
  content: string;
  offloaded: boolean;
  filePath?: string;
  bytes?: number;
}

export function offloadToolResult(content: string, options: OffloadOptions): OffloadResult;
// 从 `./utf8.ts` 导入 `sliceUtf8Prefix(buffer, maxBytes)`（S1 已创建，不再在本模块重复实现或导出）
```

内部先解析告警出口：`const warn = options.warn ?? ((m: string) => console.warn(\`[result-store] ${m}\`))`；下文步骤 3、6 中的 `warn(...)` 均指该已解析出口（不使用会静默的 `options.warn?.(...)`）。

步骤：

1. `bytes = Buffer.byteLength(content, 'utf8')`；若 `options.thresholdBytes <= 0 || bytes <= options.thresholdBytes` → 返回 `{ content, offloaded: false }`（等于阈值不外置）。
2. 计算 `sha256 = createHash('sha256').update(content, 'utf8').digest('hex')`；`filePath = path.join(options.dir, `${sha256}.txt`)`。
3. 目录与路径安全：
   - **独立实现围栏，不依赖配置层**：`src/config/validate.ts` 的 `resolveRealPath` 是私有函数，且依赖方向为 `config → tools`，`src/tools/` 不能反向依赖 `src/config/`（违反 AGENT.md §4）。因此在本模块内独立实现 realpath 围栏判定（私有函数，例如 `isPathInsideRoot` / `resolveRealDir`），与配置层 `inspectResultDir` 各自实现、由共享 fixture 对齐三态判定（参照 AGENT.md §4.10 memory 的 `inspectMemoryPath` / `inspectMemoryDir` 先例）。校验 `options.dir` 位于 `options.projectRoot` 内（`dir` 不存在时先校验其最近存在的祖先在根内），再 `mkdirSync(dir, { recursive: true, mode: 0o700 })`，创建后再次按 realpath 校验；配置层负责启动期报错，运行层复核防止检查后目录被替换为符号链接；
   - 若目标文件已存在：先查模块内 `damagedPaths: Set<string>`，命中则直接按步骤 6 降级（不再读盘、不再重算、不再告警）；否则 `lstatSync` 检查必须是普通文件（非符号链接、非目录），并读取该文件校验 `size === bytes` 且重算 `sha256` 与文件名一致；两项都匹配才复用以保持内容寻址幂等。残留文件被手工改写、截断或 0 字节导致任一不匹配时：把 `filePath` 加入 `damagedPaths`，不删除该文件，调用已解析的 `warn` 一次（文案提示手工清理该残留文件，同进程内需重启进程才会重新校验），按步骤 6 降级；后续同一路径直接命中缓存静默降级。模块额外导出仅测试用复位函数 `resetDamagedPathsForTest()`（清空 `damagedPaths`，仅在 `test/tools/result-store.test.ts` 的用例间调用，生产代码禁止调用，见 10.1 第 12 条）；
   - 写入使用 POSIX 安全模式：`openSync(filePath, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600)`（`O_NOFOLLOW` 与 `O_EXCL` 同用；Windows 下 `O_NOFOLLOW` 不存在时按平台省略，保持 `O_EXCL`）；写入前后用同一 fd `fstatSync` 确认是普通文件，`writeSync` 一次性写入 `Buffer.from(content, 'utf8')`，`fsyncSync` 后关闭；
   - `EEXIST`：说明并发或已有同名文件，回到「已存在则查 `damagedPaths` / lstat + 大小/哈希校验后复用」分支；若已在 `damagedPaths` 中，或 `lstat` 发现符号链接/目录/非常规文件，或大小/哈希校验不一致（记入 `damagedPaths` 并只 warn 一次）→ 走步骤 6 降级。
4. 构造预览：`previewBuf = sliceUtf8Prefix(Buffer.from(content, 'utf8'), options.previewBytes)`（**不要先 `subarray(0, previewBytes)` 预截断**，否则 `buffer.length <= maxBytes` 快速路径会跳过多字节边界回退）；若预览中最后一个 `\n` 的位置 ≥ `previewBuf.length / 2`，截到该换行（不含换行；`\n` 为单字节 ASCII，截断后尾部天然落在字符边界，无需二次回退）。`preview = previewBuf.toString('utf8')`；`previewBytesActual = previewBuf.length`。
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
6. 失败降级：任何文件系统错误（权限、磁盘、路径越界、符号链接冲突等）或已存在文件的类型/大小/哈希校验失败不抛出，调用已解析的 `warn('工具结果外置失败，已回退为原样返回：<message>')`（`damagedPaths` 命中的后续调用静默降级、不再重复 warn），返回 `{ content, offloaded: false }`。

#### 5.5.3 `sliceUtf8Prefix` 规则（实现于 `src/tools/utf8.ts`，S1 创建）

- 定位：中立纯函数模块 `src/tools/utf8.ts`，**S1 即交付**（与事件/Agent/CLI 同阶段），S3 的 `src/tools/result-store.ts` 与 Agent 思考截断、CLI `onThinkingComplete` 缓存截断共用同一实现；仅包含纯函数，不依赖任何项目模块（不依赖 `src/config/*`、不依赖工具实现），避免 S1 依赖 S3 模块，也避免反向依赖。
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
| `src/providers/registry.ts` | S2 | 仅在 openai-compatible 工厂 `create` 中展开 `extraBody`；`commonOptions` 保持 provider 无关（不向 Anthropic 工厂传递） |
| `src/session/types.ts` | S1 | `ThinkingRecord`、`Session.thinking`、`Session.appendThinking`（破坏性公共 API 变更，随 v0.7.0 并在 AGENT.md 标注） |
| `src/session/memory.ts` | S1 | 实现 `thinking` 列表与 `appendThinking`；`clear` 同步清空 |
| `src/session/file.ts` | S1 | 追加/回放 `type: "thinking"` 记录；校验与告警；`clear` 语义 |
| `src/agent.ts` | S1/S2/S3 | 转发思考事件、写思考记录（step 级 `finally` + `written` 守卫，补写失败经注入 `warn` 上报；`sliceUtf8Prefix` 来自 `src/tools/utf8.ts`）；捕获 finish reason；`empty_output` / 续写；工具结果外置钩子；新增 `AgentOptions` 仅 `thinking` / `continuation` / `resultOffload` / `warn`（不新增 `now`，测试用 `mock.timers`） |
| `src/tools/utf8.ts`（新增） | S1 | 纯函数 `sliceUtf8Prefix`，供 Agent 思考截断、CLI 回调缓存截断与 S3 `result-store` 预览截断共享；不依赖其他项目模块 |
| `src/tools/result-store.ts`（新增） | S3 | `offloadToolResult`、`OffloadOptions.warn`（未提供时默认带 `[result-store]` 前缀 `console.warn`）、独立 realpath 围栏、安全写盘（大小/哈希复核）、`damagedPaths` 进程内缓存（损坏残留仅 warn 一次）、仅测试用 `resetDamagedPathsForTest()` 与降级；从 `./utf8.ts` 导入 `sliceUtf8Prefix` |
| `src/cli.ts` | S1/S2 | `formatCharCount`；思考三档展示与 `text_delta` / `tool_start` 收尾、`show: off` 仍回调；`onThinkingComplete` 缓存（`sliceUtf8Prefix` 来自 `src/tools/utf8.ts`）；`buildReplHints` 纯函数；扩展 `RunReplOptions` 并让 `runRepl` / `main` 透传 `thinkingShow/Persist/MaxBytes`；`/thinking`；`run_end` 新提示 |
| `src/config/types.ts` | S1/S2/S3 | 新增配置类型与 Resolved 类型 |
| `src/config/normalize.ts` | S1/S2/S3 | 新增键列表与 schema |
| `src/config/validate.ts` | S1/S2/S3 | `resolveConfig()` 内联 agent 解析处补齐 `thinking` / `continuation` 默认值；`extraBody` 保留字段与 provider 限制；`resolveTools` 补 `results` 默认值与 `previewBytes` 关系校验、独立 `inspectResultDir` 围栏 |
| `src/config/index.ts` | S1/S2/S3 | 新增范围常量与 `limitRange` 区间收敛辅助（既有 `limitValue` 不动）；`applyAgentLimits` / `applyToolsLimits` 扩展（未信任分支仅对 `agent.*` 新字段可达；`tools` 段已在 `stripUntrustedLayerFields` 整段删除，`results.*` 不走未信任分支）；导出类型 |
| `src/runtime/bootstrap.ts` | S1/S2/S3 | 向 Agent 传 thinking / continuation 配置；`resultOffload` 传入 `dir` / `thresholdBytes` / `previewBytes` / `projectRoot` |
| `src/index.ts` | S1/S2/S3 | 导出新类型（`ThinkingRecord`、相关 Resolved 类型）与 `offloadToolResult`（按需）；**不得重导出 `resetDamagedPathsForTest`**（仅测试用，见 10.1 第 12 条） |
| `AGENT.md` | S1/S2/S3 | 按 §3 DoD 同步 §4.4 Session（新成员与破坏性变更）、§4.5 Agent 与事件**内联代码块**（`AGENT.md:295` 的 `export interface AgentOptions {` 同步新增 `thinking` / `continuation` / `resultOffload` / `warn` 四个可选字段；`AGENT.md:319` 的 `AgentEvent` 联合同步 `reasoning_delta` 与 `run_end` 新 reason）、§4.7 CLI（三档展示与 `/thinking`）、目录结构新增 `src/tools/utf8.ts`（S1）与 `src/tools/result-store.ts`（S3） |
| `packages/contract/src/events.ts` | S1/S2 | `CONTRACT_VERSION` 1→2；增 `thinking_delta` 事件类型与 payload `{ text: string }`；`run_end.reason` 扩展 `max_tokens` / `empty_output`；**定义 `WidenedRunEndEnvelope` 与 `RunEventClassification`（唯一位置，基于本文件 `AnyRunEventEnvelope` 与 `RunEventPayloadMap['run_end']`，不新增 `RunEndPayload` 导出）** |
| `packages/contract/src/validate.ts` | S1/S2 | 校验 `thinking_delta` payload 与新的 `run_end.reason`；版本断言更新为 2；**`RUN_EVENT_TYPES`（`:12-21`）追加 `'thinking_delta'`；`isValidPayload`（`:81-103`）为无 `default` 的穷尽 switch，`strict` 下漏 case 直接报 TS2366（返回类型穷尽检查，与 `noImplicitReturns` 无关，属编译期保护），故必须追加 `case 'thinking_delta': return typeof payload.text === 'string'`，并将 `case 'run_end'` reason 白名单扩为四个值（与 3.2 一致）**；抽出模块私有共享谓词 `isEnvelopeFields`（**必须是类型守卫**，签名见 3.1；否则 `isRunEventEnvelope` 收窄后把 `payload: unknown` 传给 `isValidPayload` 报 TS2345），仅覆盖 `:113-128` 中除版本/`isRunEventType` 外的 `seq`/`ts`/`runId`/`sessionId`/`type` 字符串/`payload` `isRecord` 字段判定（版本留在第 1 步、type 枚举留在第 4 步），供 `isRunEventEnvelope` 与 `classifyRunEvent` 共用，差异只在 type/reason 判定；新增宽松分类器 `classifyRunEvent(raw, expectedEvent?)`（返回类型从 `./events.ts` 导入；`valid` 返回 `AnyRunEventEnvelope`；`valid` / `unknown_type` / `unknown_run_end_reason` / `invalid`，固定判定顺序见 3.1；信封字段与 `isUsageWire` 复用严格校验共享谓词）供 Web `dispatch()` 使用；严格 `isRunEventEnvelope` 保持拒绝未知 reason |
| `packages/contract/src/index.ts` | S1/S2 | barrel 重导出 `classifyRunEvent`（来自 `./validate.ts`）与 `RunEventClassification` / `WidenedRunEndEnvelope`（来自 `./events.ts`）（web/server 从 `@harness/web-contract` 包根导入）；修改后须先执行 `pnpm build && pnpm --filter @harness/web-contract build`（根包与契约包 `dist/` 均被 gitignore；server 从 `learn-agent` 根包导入并指向根 `dist/`），子包才能看到新导出与新类型 |
| `server/src/app.ts` | S1/S2 | `mapAgentEvent` 增加 `reasoning_delta → thinking_delta` 分支；扩展 `finishedReason` 窄联合类型（`src/app.ts:564`）为 `'completed' \| 'max_steps' \| 'max_tokens' \| 'empty_output' \| 'error' \| 'cancelled'`，`event.reason` 直接透传，落日志（`:685`）记录真实 `reason`；**边界：`error` / `cancelled` 仅来自 `mapRunException`（`server/src/errors.ts:34-39` → `run_error`）与 abort 分支（`src/app.ts:633-635`），不经 `run_end` 信封（契约 `run_end.reason` 仅四值，`isValidPayload` 白名单不加这两值）**；`/api/meta`（`:897`）的 `contractVersion: CONTRACT_VERSION` 随 bump 变为 2（更新 `server/test/auth.test.ts:271` 断言，确认无外部依赖 `=== 1`；`web/test/components.test.tsx:111/174/303` 的 mock `contractVersion: 1` 可保留） |
| `server/src/ops/metrics.ts` | S2 | **必改**：`render()` 的固定数组（`src/ops/metrics.ts:100`）追加 `'max_tokens'`、`'empty_output'`，两个新 reason **各自独立成桶**（不并入 `completed` 或 `error`）；同步指标测试 |
| `server/test/runs.test.ts`、`packages/contract/test/contract.test.ts`、server 指标测试 | S1/S2 | 新增事件映射、契约版本 2、新 reason 与新指标桶用例 |
| `web/src/types.ts`、`web/src/api/sse.ts`、`web/test/*` | S1/S2 | 同步本地状态类型改版本 2（`web/src/types.ts` 仅 `runEndReason` 放宽为 `'completed' \| 'max_steps' \| 'max_tokens' \| 'empty_output' \| (string & {})`，允许未知 reason 原值写入 `App.tsx:455`；事件类型来自契约包 `AnyRunEventEnvelope`，`web/src/types.ts` 无本地事件联合，无需新增）；事件交接签名三处放宽为 `AnyRunEventEnvelope \| WidenedRunEndEnvelope`：`sse.ts:50`（`SseParserHandlers.onEvent`）、`sse.ts:182`（`StreamRunOptions.onEvent`）、`App.tsx:401`（`handleEvent` 形参）；`dispatch()` 调用 `classifyRunEvent(parsed, expectedEvent)` 取代 `isRunEventType`（`:164`）与 `isRunEventEnvelope`（`:167-168`）两道门：`unknown_type` 忽略并继续，`unknown_run_end_reason` **仍调用 `onEvent` 交付放宽后的 `run_end`**（使 `streamRun` 的 `onEvent` 包装置 `terminal = true`，避免结尾误抛 `StreamInterruptedError`），`invalid` 仍抛 `ProtocolError`；**同步改造 `web/test/sse.test.ts`：4 处内联 handler 的 `events` 数组类型改为 `Array<AnyRunEventEnvelope \| WidenedRunEndEnvelope>`（`:34/37`、`:59/60`、`:137/152`、`:166/180`）、`:76` 版本负例改 `v: 1`（或 `v: 3`）、`:90` 未知 type 断言由 `toThrow(/未知事件类型/)` 改为「不抛错且 `onEvent` 未被调用」**；补兼容用例 |
| `web/src/App.tsx`、`web/src/components/MessageList.tsx` | S1（仅 `handleEvent` 形参类型与测试，无行为改动） | `App.tsx:401` 的 `handleEvent` 形参按上条放宽为 `AnyRunEventEnvelope \| WidenedRunEndEnvelope`（类型适配，行为不变）；既有 `App.tsx:402/488` 的 `default: break;` 已天然忽略 `thinking_delta`，不崩溃、不中断流、不参与正文渲染；`MessageList.tsx:29` 只判断 `runEndReason === 'max_steps'`，与思考无关。本期仅补 8.6 第 8 条用例，不改行为；缓冲累积与 `<details>` 折叠列为可选增强，S1 不验收 |
| `server/src/app.ts`（透传确认）、`web/src/components/ToolCard.tsx`、`web/test/*` | S3 | 确认 stub 透传/渲染无长度/结构假设：`app.ts:423` 直接透传 `event.result.content`；`ToolCard.tsx` 直接渲染文本、不做 JSON/结构解析，但其 `LongText` 以 2000 **字符**为折叠阈值（`ToolCard.tsx:5`，按 `text.length` 判定）——默认 `previewBytes = 4096` 时 stub 约 4.2K 字符，**默认配置即会折叠为前 2000 字符 + 「展开」按钮**，展开可见完整预览；补一条 stub 文本透传/渲染用例（断言渲染文本且可展开，不要断言「不折叠」） |
| `.harness/config.example.yaml` | S1/S2/S3 | 追加示例配置段 |
| `.gitignore` | S3 | 追加 `.harness/results/` |
| `test/agent.test.ts`、`test/cli.test.ts`、`test/session.test.ts`、`test/config.test.ts`、`test/providers/*.test.ts` | S1/S2 | 扩充既有用例（见第 8 章） |
| `test/tools/utf8.test.ts`（新增） | S1 | `sliceUtf8Prefix` 边界单测（8.7 第 1 条迁入） |
| `test/tools/result-store.test.ts`（新增） | S3 | 外置逻辑单测（阈值、stub、损坏残留一次性告警、围栏共享 fixture 对齐三态判定） |

### 6.1 不改动范围

- 内置工具实现 `src/tools/builtin/*`（含 `read_file`、`run_shell` 截断语义）。
- Skills 扫描与脚本执行、Memory 存储与工具、MCP 管理器。
- Web UI 既有布局与 SSE 心跳/重连机制（仅按契约最小适配）。

---

## 7. 输出示例

### 7.1 S1：TTY + `show: summary`（本次事故场景的正常表现）

```text
── Step 4 ──
[4] run_shell 完成 1.2s
    curl -s -X POST https://i.weread.qq.com/api/agent/gateway ...
    → {"readTimes":{"1796054400":4617,...
… 思考中 2,140 字 · 18.2s
[思考] 12,480 字 / 1m18s（/thinking 查看全文）
昨天（2026-12-30）你共阅读 58 分钟，主要读了《……》。
```

（动态行在 TTY 中被清除，仅留下 `[思考] …` 摘要行；上面的 `思考中` 行为思考中途快照，结束时以摘要行的最终字数与耗时为准；答案随后出现在 stdout。）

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
[思考] 12,480 字 / 1m18s（未持久化）
```

（stdout 无任何思考内容，可安全重定向。）

### 7.4 S1：`/thinking`

```text
> /thinking
── 思考（Step 4 · 12,480 字 · 1m18s）──
用户问的是"昨天"，今天是 2026-12-31，所以昨天是 2026-12-30……
── /思考 ──
```

### 7.5 S2：再次出现思考耗尽预算（`continuation` 关闭）

```text
── Step 4 ──
… 思考中 4,870 字 · 8m44s
[思考] 4,870 字 / 8m44s（/thinking 查看全文）
[agent] 模型未产生正文就结束了（可能思考耗尽 maxTokens 或服务端超时）；空回复未写入会话
```

注：本场景耗尽的是 `agent.maxTokens: 32768`（token 预算）；上行「字」按 Unicode 码点统计（5.3.2），与 token 数无固定换算，示例特意取不同数值以示两者口径独立。会话文件新增 `thinking` 记录，不再新增空 assistant 消息。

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
[4] run_shell 完成 1.3s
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

全部测试离线执行，沿用注入假 `fetch`、假写入器、假时钟的模式。验收前确认本机 Node >= 24（仓库 `engines` 要求；低版本 pnpm 会输出 Unsupported engine 警告，且根包 `node --test` 的原生 TS 剥离与 `mock.timers` 行为可能与 CI 不一致）。验收必须使用全仓命令：

```sh
pnpm build && pnpm --filter @harness/web-contract build && pnpm -r --include-workspace-root typecheck && pnpm -r --include-workspace-root test
```

原因：① `pnpm -r` 默认不含根包（仓库无 `.npmrc`，`include-workspace-root` 默认 `false`，`pnpm -r exec` 只列出 `@harness/web-contract` / `@harness/web-client` / `@harness/web-server`），而 S1–S3 绝大部分代码在根包 `src/` + `test/`，必须加 `--include-workspace-root`；② `server/src/*` 从 `learn-agent` 导入、指向根包被 `.gitignore` 忽略的 `dist/`，只构建契约包时 server 的类型检查/测试会跑在陈旧根 `dist` 上（步骤 1.1 的 exhaustive switch 报错不会触发、8.6 第 3 条会假绿），因此必须先执行根包 `pnpm build`（顺序与 `deploy/Dockerfile` 一致）。根 `pnpm typecheck` / `pnpm test` 只覆盖根包、漏子包，同样不能作为验收依据。

### 8.1 Provider（`test/providers/openai-compatible.test.ts`、`anthropic.test.ts`）

1. 流含 `delta.reasoning_content`：产出 `reasoning_delta` 序列且 `text_delta` 为空；最终 `finish` 正常。
2. 流含 `delta.reasoning` 别名：同上。
3. 同 chunk 同时含 `reasoning_content` 与 `content`：事件顺序为先 reasoning 后 text。
4. 既有纯 `content` 流：行为与事件序列不变（回归）。
5. 流只有 `[DONE]`、无 `finish_reason`、无输出 → 抛 `ProviderError.code === 'PROVIDER_STREAM_INCOMPLETE'`。
6. 流有正文、无 `finish_reason` → 维持 `stop`，不抛错。
7. `extraBody` 合并：顶层自定义键出现在请求体；核心字段（`model`/`messages`/`stream`/`max_tokens`）不被覆盖。
8. Anthropic `thinking_delta` → `reasoning_delta`；`signature_delta` 被忽略；`redacted_thinking` 不报错；无 `stop_reason` 且仅有思考（无正文、无工具调用）→ 抛 `PROVIDER_STREAM_INCOMPLETE`（思考不计入有效输出）。

### 8.2 Agent（`test/agent.test.ts`）

1. 思考事件顺序：`step_start → reasoning_delta* → text_delta* → step_end → run_end`。
2. 思考落盘：会话 `thinking` 列表新增记录，字段（`runId`/`step`/`durationMs`/`text`）正确；`persist: false` 时不新增；**正常路径只写入 1 条**（验证 `finally` 的 `written` 守卫不会重复落盘）。
3. 思考截断：超过 `maxBytes` 时 `truncated: true` 且文本为合法 UTF-8 前缀（含多字节字符边界用例）。
4. `finish_reason=max_tokens` 且无正文无工具：不写入 assistant 消息；`run_end.reason === 'empty_output'`；thinking 记录（若有）仍写入。
5. `finish_reason=max_tokens` 且有正文、续写关闭：写 assistant 消息；`run_end.reason === 'max_tokens'`。
6. 续写开启：验证合成 user 消息内容等于 `CONTINUATION_USER_PROMPT`、后续请求携带该消息、次数不超过 `maxCount`、续写耗尽后 `run_end('max_tokens')`；续写消耗 `maxSteps` 预算。
7. 续写后命中空输出：`empty_output` 结束，部分正文保留。
8. 纯空 `stop`（无文本无工具非 max_tokens）：`empty_output` 且不写空消息。
9. 工具结果外置：结果字节数 > 阈值时 `tool_end.result.content` 为 stub、会话中为 stub、磁盘文件内容等于原文；等于阈值时不外置；`thresholdBytes: 0` 关闭。
10. 外置失败降级：注入不可写目录 / 目标为符号链接时返回原文并通过注入的 `warn`（`AgentOptions.resultOffload.warn` 透传）告警，run 正常完成；未注入 `warn` 时降级为默认带 `[result-store]` 前缀的 `console.warn`（非静默）。
11. 既有工具错误结果路径（未注册工具、参数校验失败）不经过外置。
12. 思考耗时停表：用 Node 内置 `mock.timers`（`enable({ apis: ['Date'] })`）在 reasoning 事件之后、text 事件之前推进时间，断言写入 `session.thinking` 记录的 `durationMs` 只计算到最后一个 `reasoning_delta`，不包含正文生成时间；不依赖任何时钟注入钩子（`AgentOptions` 不提供 `now`）。
13. Provider 异常路径：流中途抛 `PROVIDER_STREAM_INCOMPLETE` 或解析错误时，已收到的思考仍写入 `session.thinking`（`persist: true`）且仅 1 条，异常继续向上抛出；`persist: false` 时不写入。
14. step 级状态隔离：第 1 步正常产出思考、第 2 步抛错时，两条 thinking 记录的 `step` / `text` / `durationMs` 各自正确，不出现状态串用或重复写入（`StepOutput` 无思考字段由 `typecheck` 保证，可加 `// @ts-expect-error` 编译期断言，运行时不判定）。
15. 正常路径写入失败：`appendThinking` 抛 `SESSION_IO_ERROR` 时原样抛出该 IO 错误，`finally` 因 `written` 已提前置位不再二次写入。
16. 异常路径写入隔离：Provider 抛错且 `finally` 补写也抛 `SESSION_IO_ERROR` 时，最终向上抛出的是原始 Provider 错误，且注入的 `AgentOptions.warn` 被调用一次（消息含 `思考记录补写失败`）；生产默认 `warn` 带 `[agent]` 前缀输出到 `console.warn`（可用假 `warn` 或 stub `console.warn` 断言）。

### 8.3 Session（`test/session.test.ts`）

1. FileSession 写入并回放 `thinking` 记录：`session.thinking` 恢复，`messages` 不包含思考内容。
2. 非法 `thinking` 记录（缺字段 / 类型错误）→ 触发 warn 并跳过，其余记录正常回放。
3. `clear()` 同时清空 `messages` 与 `thinking`，文件会话重开回放一致。
4. InMemorySession 同等语义。

### 8.4 CLI（`test/cli.test.ts`）

1. `show: off`：任何事件组合均不向 stderr/stdout 输出思考展示文本，但仍触发 `onThinkingComplete` 回调（回调缓存可被 `/thinking` 使用）。
2. `show: summary` + 假 TTY writer：动态行序列、结束清行、摘要行文本与 `formatCharCount` / `formatDuration` 结果符合预期（注入假时钟固定耗时）。
3. `show: summary` + 非 TTY：无动态行无 ANSI，仅有摘要行。
4. `show: full` + 假 TTY：`── 思考 ──` / dim 起止 / `── /思考 ──` 顺序与 ANSI 配对；思考未以换行结尾时仍正确补换行。
5. `full` 中思考文本含 `\x1b[31m` 等控制字符：被转义不原样写入。
6. 思考中途抛错 / Abort：ANSI 已恢复（输出包含 `\x1b[0m`）且先清动态行再输出 `[error]`；若异常前已有思考，`onThinkingComplete` 仍被调用一次。
7. `reasoning_delta` 后紧跟 `text_delta` 或 `tool_start`：两种路径都先完成思考收尾（清动态行 / 恢复 ANSI / 写 `── /思考 ──`），再写正文或启动工具状态行，正文与工具块不带 dim 残留。
8. `/thinking`：有记录时输出标题与全文；无记录输出 `暂无思考记录`；`persist: false` 时通过回调缓存仍可查看；思考文本超过 `thinkingMaxBytes` 时缓存按 UTF-8 前缀截断并带 `truncated: true`；`/clear` 后清空。
9. `run_end` 新 reason 的 CLI 提示文案；`completed` / `max_steps` 行为回归。
10. 新增 `buildReplHints(interactive)` 两个分支的文案用例（`test/cli.test.ts` 原无提示文案断言，本次为新增用例）。

### 8.5 Config（`test/config.test.ts`）

1. 新配置项默认值（`show=summary`、`persist=true`、`maxBytes=262144`、续写默认关闭且默认 `maxCount=2`、`offloadThresholdBytes=16384`、`previewBytes=4096`、`dir=<projectRoot>/.harness/results`）；`previewBytes` 缺省时的联动：仅配 `offloadThresholdBytes: 512` 时默认 `previewBytes=512`，阈值 `0` 时默认 `previewBytes=4096`。
2. 非法取值报错：`show: 'verbose'`、显式 `previewBytes > 生效 offloadThresholdBytes`（阈值非 0；含联动用例：`offloadThresholdBytes: 100` 先收敛为 256，显式 `previewBytes: 300` 报错且错误消息包含生效阈值 256 与原始值 100 的收敛说明）、`offloadThresholdBytes` 为负数/非整数、`previewBytes` 为 0/负数、`maxBytes` / `maxCount` 为非正整数、`extraBody` 含保留字段、`extraBody` 超 16KiB、anthropic 模型配置 `extraBody`、`tools.results.dir` 越出 projectRoot。
3. 范围收敛与忽略（按 4.3 的 `limitRange` 语义）：`agent.thinking.maxBytes` 与 `agent.continuation.maxCount` 在可信层越界收敛到边界并告警、在未信任层越界忽略并回退默认（`agent` 段仅剥离 `system`，未信任分支可达）；`maxCount` > 5 收敛为 5；`tools.results.offloadThresholdBytes: 100` / 越界 `previewBytes` 在可信层分别收敛为 256 / 边界值并告警；`results.*` 的未信任层不走 `limitRange`（`tools` 段已在 `stripUntrustedLayerFields` 整段删除，见 `src/config/index.ts:154/204`），由第 4 条覆盖；`offloadThresholdBytes: 0` 合法且关闭外置。
4. 未信任项目层：`tools.results` 被整段剥离并告警（`results.*` 不进入 `limitRange` 未信任分支）；项目层模型 `extraBody` 不生效；`agent.thinking.maxBytes` / `continuation.maxCount` 未信任层越界忽略并回退默认、告警。
5. profile 层覆盖 `agent.thinking.show` / `agent.continuation.enabled` 生效。
6. `tools.results.dir` 相对路径按 projectRoot 解析为绝对路径。

### 8.6 契约与服务端（`packages/contract/test/contract.test.ts`、`server/test/runs.test.ts`、`web/test/*`）

1. `CONTRACT_VERSION` 为 2；`v: 2` 的 `thinking_delta` 信封通过 `isRunEventEnvelope`，`v: 1` 被拒；非法 payload（非字符串 text）被拒绝；`isRunEventType('thinking_delta') === true`（`RUN_EVENT_TYPES` 已追加）且 `isValidPayload` 的 `thinking_delta` case 返回正确。测试版本字面量需甄别点（**不能只数 `v: 1`**）：`v: 1` 五处（`contract.test.ts:51/72/85` + `web/test/sse.test.ts:91/99`）+ `v: 2` 两处负例（`contract.test.ts:64`、`web/test/sse.test.ts:76/77`）+ `sse.test.ts:90` 未知 type 断言；另有 `web/test/components.test.tsx:111/174/303` 三处 `/api/meta` mock 的 `contractVersion: 1`，**可保留不改**（`MetaResponse.contractVersion` 为 `number` 不会编译失败，`web/src/App.tsx:614` 不读该字段）。具体改法：`contract.test.ts:51` base 正例改 `v: 2`；`:64` 版本负例由 `v: 2` 改为 `v: 1`；`:72`（未知 type）与 `:85`（payload 正例）改 `v: 2`；`web/test/sse.test.ts:76/77` 的 `{ v: 2, seq: 1, type: 'run_start' }` + `toThrow(/版本/)` 必须改为 `v: 1`（或 `v: 3`）以保留版本负例语义；`sse.test.ts:90` 的 `event: unknown` + `type: 'unknown'` 后 `toThrow(/未知事件类型/)` 与新行为互斥，须改为「不抛错且 `onEvent` 未被调用」；`contract.test.ts:39`（`assert.equal(envelope.v, CONTRACT_VERSION)`）与 `web/test/sse.test.ts:81`（`v: CONTRACT_VERSION`）使用常量**无需改动**。
2. `run_end` reason 为 `max_tokens` / `empty_output` 时校验通过；旧值仍通过；未知值被严格 `isRunEventEnvelope` 拒绝；`finishedReason` 的 `error` / `cancelled` 不经 `run_end` 信封（仅 `mapRunException` / abort 走 `run_error`），`isValidPayload` 的 reason 白名单仅四值，不加入二者。
3. `mapAgentEvent` 对 `reasoning_delta` 产出 `thinking_delta` 信封；`finishedReason` 可接受并透传两个新 reason，落日志记录真实 `reason`；服务端转发流不中断。
4. `metrics.render()` 输出包含 `max_tokens` 与 `empty_output` 两个独立桶（计数值分别正确，不合并进其他桶）。
5. `classifyRunEvent(raw, expectedEvent?)` 分类用例按 3.1 固定顺序覆盖全部边界：合法事件 → `valid`（返回类型为 `AnyRunEventEnvelope`，由 `typecheck` 保证可赋给 web 的 `onEvent`）；版本不符（`v: 1`）→ `invalid`；信封必填字段缺失/类型错误 → `invalid`（含 `seq: 0`、`seq: 1.5`、`ts: 123`、`ts: 'not-a-date'`、`runId: ''`）；`expectedEvent` 与 `type` 不一致 → `invalid`（含 `event: text_delta` + `data.type: unknown` 判 `invalid` 而非 `unknown_type`）；`v: 1` + 未知 type → `invalid`（版本优先）；版本/信封/事件名均合法但 `type` 未知 → `unknown_type`；已知 `run_end` 未知 reason 且 payload 基础形状合法 → `unknown_run_end_reason`；`run_end` payload 基础形状非法（如 `reason` 非字符串，或 `usage` 不满足 `isUsageWire`）→ `invalid`。两侧边界用例均**通过导出入口** `isRunEventEnvelope` 与 `classifyRunEvent` 间接覆盖（`isEnvelopeFields` 保持模块私有，不为了测试挂进 barrel），防止两处实现漂移。
6. web 兼容用例（`dispatch()` 改用 `classifyRunEvent(parsed, expectedEvent)` 后）：未知 type → 忽略且流不中断、不调用 `onEvent`（覆盖原 `isRunEventType` 门）；`run_end` 未知 reason → **仍调用 `onEvent` 交付放宽事件**，`streamRun` 置 `terminal = true` 并正常结束（不抛 `StreamInterruptedError`、不抛 `ProtocolError`），`runEndReason` 保留未知 reason 原值，`App.tsx` 的 `run_end` 分支执行收尾（`running: false` / `markAssistantDone`）；非法 JSON / 版本不符 / 结构非法 / 事件名不一致仍抛 `ProtocolError`。`web/test/sse.test.ts:99`（非法 payload）改 `v: 2`，`:91` 的 `{"v":1}` 是版本负例**必须保持 `v: 1` 不变**，`:76` 的 `v: 2` 版本负例改为 `v: 1`（或 `v: 3`），`:90` 的未知类型断言改为「不抛错且 `onEvent` 未被调用」；**同文件 4 处内联 handler 的 `const events: AnyRunEventEnvelope[] = []`（`:34/37`、`:59/60`、`:137/152`、`:166/180`）同步改为 `Array<AnyRunEventEnvelope | WidenedRunEndEnvelope>`（或在 handler 内收窄）以通过 web typecheck**；web 构建与既有单测通过。
7. `/api/meta` 响应 `contractVersion` 为 2：更新 `server/test/auth.test.ts:271` 的 `1` → `2`。
8. `web/src/App.tsx` 最小实现验收（无生产代码改动，仅新增用例）：输入 `thinking_delta` 时组件不崩溃、流不中断、正文消息区不出现思考文本（按既有 `default: break` 忽略判定，不断言缓冲累积）。

### 8.7 外置模块单测（`test/tools/utf8.test.ts`、`test/tools/result-store.test.ts`）

1. `sliceUtf8Prefix`（实现在 `src/tools/utf8.ts`，用例位于 `test/tools/utf8.test.ts`，**S1 交付**）：ASCII、2/3/4 字节边界、`maxBytes=0`、`buffer.length <= maxBytes`、不产生 U+FFFD。
2. `offloadToolResult`：阈值边界（等于/大于）、sha256 文件名、重复调用复用同一文件、stub 格式逐字符断言、预览按换行对齐规则、`previewBytesActual` 与省略字节数一致性；**多字节字符恰好跨 `previewBytes` 边界时预览不含 U+FFFD**（验证未先 `subarray` 预截断）；已有同名文件被截断/改写导致大小或哈希不匹配时降级并 `warn`。
3. 损坏残留一次性告警：每个用例前后调用 `resetDamagedPathsForTest()` 隔离模块级缓存；同一损坏路径连续两次外置，首次读取文件并 `warn` 一次，第二次命中 `damagedPaths` 直接降级（不再读盘、不重算、不再 `warn`）；未注入 `warn` 时默认经 `console.warn('[result-store] ...')` 输出（stub 全局 `console.warn` 断言非静默）。
4. 符号链接目标 / 非常规文件存在时降级并告警。
5. 目录不存在时自动创建且权限为 `0o700`，文件权限 `0o600`。
6. 独立 realpath 围栏判定与配置层 `inspectResultDir` 使用共享 fixture（根目录内、根目录外、符号链接逃逸三态）得到一致结论；`result-store.ts` 不导入 `src/config/*`（可静态检查或依赖方向测试）。

---

## 9. 实施步骤与验收

依赖顺序：S1 → S2 → S3（S2 的不完整流检测与 S1 共用 Provider 改动，但可独立提交验证）。每个阶段完成后必须执行全仓验收命令：

```sh
pnpm build && pnpm --filter @harness/web-contract build && pnpm -r --include-workspace-root typecheck && pnpm -r --include-workspace-root test
```

（必须包含根包 `pnpm build` 与 `--include-workspace-root`，原因见 §8 开头；根命令或缺少任一构建都会假绿），并做对应人工验收。

### 阶段 S1：思考可见性

| 步骤 | 操作 | 完成标志 / 验收 |
| --- | --- | --- |
| 1.1 | 修改 `src/types.ts` 事件类型；同步更新所有 exhaustive switch 的编译报错位置（`src/agent.ts`、`src/cli.ts`、`server/src/app.ts`） | `pnpm build && pnpm --filter @harness/web-contract build && pnpm -r --include-workspace-root typecheck` 通过（根 `pnpm build` 让 server 看到最新根 `dist` 类型，否则 exhaustive switch 报错不会触发） |
| 1.2 | 扩展 `src/session/types.ts`、`memory.ts`、`file.ts`：`ThinkingRecord`、`appendThinking`、`thinking` 回放与 `clear`；记录 `Session` 破坏性变更 | 8.3 用例通过 |
| 1.3 | 扩展 Provider 解析思考字段（`openai-compatible.ts`、`anthropic.ts`） | 8.1 的 1–4 用例通过 |
| 1.4 | 先创建 `src/tools/utf8.ts` 实现 `sliceUtf8Prefix`；再扩展 `AgentRuntime`：转发 `reasoning_delta`、step 级 `finally` + `written` 守卫与异常隔离（补写失败经注入 `AgentOptions.warn` 上报，默认带 `[agent]` 前缀 `console.warn`）记录 `thinking`、`stepThinking` 单一来源（`StepOutput` 去掉思考字段）、最后 `reasoning_delta` 停表（内部 `Date.now()`，不新增 `AgentOptions.now`）、支持 `AgentOptions` 的 thinking 配置 | 8.7 第 1 条（utf8）与 8.2 的 1–3、12–16 用例通过（13 可先用任意 ProviderError 桩验证）；原有 Agent 用例全绿 |
| 1.5 | 扩展配置 `agent.thinking`、新增 `limitRange` 并接入 `applyAgentLimits` | 8.5 中与 thinking 相关用例通过 |
| 1.6 | 契约 `CONTRACT_VERSION` 1→2、`events.ts` 定义 `WidenedRunEndEnvelope`（基于 `AnyRunEventEnvelope` 与 `RunEventPayloadMap['run_end']`，不新增 `RunEndPayload`）/ `RunEventClassification`、`validate.ts` 更新 `RUN_EVENT_TYPES` 追加 `thinking_delta`、`isValidPayload`（穷尽 switch，`strict` 下漏 case 报 TS2366）补 `thinking_delta` case 并扩展 `run_end` reason 白名单、新增 `classifyRunEvent(raw, expectedEvent?)`（严格按 3.1 顺序，`valid` 返回 `AnyRunEventEnvelope`，共享谓词 `isEnvelopeFields` 必须是类型守卫且只覆盖字段判定、不含版本/type 枚举，`usage` 复用 `isUsageWire`）、并在 `packages/contract/src/index.ts` barrel 重导出后执行 `pnpm build && pnpm --filter @harness/web-contract build`（根包与契约包 `dist/` 均需重建）；`/api/meta` 暴露点与 `server/test/auth.test.ts:271` 断言更新、服务端映射；Web `types.ts:34` 仅放宽 `runEndReason`（无本地事件联合），`sse.ts:50`、`sse.ts:182`、`App.tsx:401` 三处事件交接签名放宽为 `AnyRunEventEnvelope \| WidenedRunEndEnvelope`，`web/test/sse.test.ts` 4 处内联 handler 的 `events` 数组类型同步改造（`:34/37`、`:59/60`、`:137/152`、`:166/180`）且版本负例 `:76` 改 `v: 1`、未知 type 断言 `:90` 改为不抛错且不调用 `onEvent`；`dispatch()` 改用 `classifyRunEvent`（覆盖两道严格门）、`unknown_run_end_reason` 仍调用 `onEvent` 交付放宽事件以置 `terminal`；`App.tsx` 除形参类型外无行为改动，仅补用例 | 8.6 的 1、3、5、6、7、8 用例通过；web typecheck 通过 |
| 1.7 | 实现 CLI 三档展示（`text_delta` / `tool_start` 收尾、`show: off` 仍回调）、`formatCharCount`、`onThinkingComplete` 缓存（截断用 `src/tools/utf8.ts`）、`RunReplOptions` 透传、`buildReplHints`、`/thinking` | 8.4 的 1–8、10 用例通过 |
| 1.8 | 更新 `.harness/config.example.yaml` | 示例与 4.2 一致 |
| 1.9 | 更新 `AGENT.md`：§4.4 Session（新成员与破坏性变更）、§4.5 内联代码块（`AGENT.md:295` `AgentOptions` 增加 `thinking` / `continuation` / `resultOffload` / `warn` 四个可选字段；`AGENT.md:319` `AgentEvent` 联合新增 `reasoning_delta` 与 `run_end` 新 reason）、§4.7 CLI | 文档内容与实现一致，无遗漏公共契约 |
| 1.10 | 人工验收：启动本地 vllm-mlx + `show: summary` 发送带工具调用的问题 | TTY 下能看到动态行与摘要行；`/thinking` 输出完整思考；stdout 正文干净；回答正常出现 |

S1 验收标准：

1. `agent.thinking.show: summary` 时，模型思考期间终端有实时耗时/字数指示，思考结束折叠为一行摘要；`full` 时思考全文以 dim 样式流式展示并在结束时恢复样式；`off` 无任何思考输出。
2. 思考内容不出现在模型下一轮请求体中（检查抓包/假 fetch 断言），会话 `messages` 中不存在思考文本。
3. `/thinking` 能查看最近一次完整思考；`--session` 续接旧会话后仍可查看已持久化的思考。
4. 非 TTY 下 stdout 输出与改动前完全一致。
5. `CONTRACT_VERSION` 已升至 2，契约 / 服务端 / Web 同步联调通过（`/api/meta.contractVersion === 2`）；Web 经 `classifyRunEvent` 对未知事件类型与未知 `run_end.reason` 前向兼容；`AGENT.md` §4.4 / §4.5 / §4.7 已同步并标注 `Session` 破坏性变更（随 `v0.7.0`）。

### 阶段 S2：max_tokens、空输出与续写

| 步骤 | 操作 | 完成标志 / 验收 |
| --- | --- | --- |
| 2.1 | Provider 增加不完整流检测（`openai-compatible.ts`、`anthropic.ts`） | 8.1 的 5、6 用例通过 |
| 2.2 | `AgentRuntime` 捕获 `finishReason`，实现 5.4.2 决策表与 `empty_output` / `max_tokens` 两个 `run_end` 原因 | 8.2 的 4、5、8 用例通过 |
| 2.3 | 实现续写流程（`agent.continuation` 配置、`CONTINUATION_USER_PROMPT`、次数与步数边界） | 8.2 的 6、7 用例通过 |
| 2.4 | 配置层：`agent.continuation`、`models.<id>.extraBody`（含保留字段与类型校验）、Provider registry 透传 | 8.5 的 1、2、4、5 与 8.1 的 7 用例通过 |
| 2.5 | 同步契约 `run_end.reason` 严格校验；`server/src/app.ts` 的 `finishedReason` 联合类型与日志 `reason`；`metrics.ts` 固定数组新增 `max_tokens` / `empty_output` 独立桶；确认 web 经 `classifyRunEvent` 对两个新 reason 正常走 `valid` 分支 | 8.6 的 2、3、4 用例通过；第 6 条的 web 兼容用例回归通过 |
| 2.6 | CLI 新增 `max_tokens` / `empty_output` 提示 | 8.4 的 9 用例通过 |
| 2.7 | 人工验收：复原事故场景（大工具结果 + 本地思考模型 + `maxTokens: 32768`） | 不再出现"静默 500 秒后 completed"；结束原因是 `empty_output` 且 CLI 有明确提示；会话不产生空 assistant 消息 |
| 2.8 | 人工验收：给 qwen35 配置 `extraBody.chat_template_kwargs.enable_thinking: false` 后重复 2.7 问题 | 模型不再长时间思考，能正常输出正文结论文本 |

S2 验收标准：

1. 任何「无正文、无工具调用」的结束场景都有明确归属：`empty_output` 或 `PROVIDER_STREAM_INCOMPLETE` 错误，不存在静默 `completed`。
2. `empty_output` 不污染会话历史（重新 `--session` 后不存在 `content: []` 的 assistant 消息）。
3. 续写功能在假流测试中次数、步数、消息顺序均符合 5.4.3 定义；默认关闭，不影响现有行为。
4. `extraBody` 可成功关闭本地模型思考或传递思考预算参数；保留字段被拒且报错字段路径准确。
5. `runs_finished_total` 能看到 `max_tokens` 与 `empty_output` 两个独立桶；服务端与 Web 在 `CONTRACT_VERSION = 2` 下同仓联调通过。

### 阶段 S3：大工具结果外置

| 步骤 | 操作 | 完成标志 / 验收 |
| --- | --- | --- |
| 3.1 | 新增 `src/tools/result-store.ts` 实现 `offloadToolResult`（从 `./utf8.ts` 导入 `sliceUtf8Prefix`；`OffloadOptions.warn` 未提供时默认带 `[result-store]` 前缀 `console.warn`；含独立 realpath 围栏、大小/哈希复核、`damagedPaths` 一次性告警、仅测试用 `resetDamagedPathsForTest()`、安全写盘与降级） | 8.7 第 2–6 条用例通过（第 1 条已在 S1 通过） |
| 3.2 | 配置层 `tools.results`（归一化、默认值与 `previewBytes` 联动、`limitRange` 范围收敛、独立 `inspectResultDir` 围栏） | 8.5 中与 results 相关用例通过；与 3.1 共享围栏 fixture 结论一致 |
| 3.3 | `AgentRuntime` 集成外置钩子；`bootstrap` 注入含 `projectRoot` 的 `resultOffload`；`src/index.ts` 按需导出 | 8.2 的 9–11 用例通过 |
| 3.4 | `.gitignore` 追加 `.harness/results/`；`.harness/config.example.yaml` 增加 `tools.results` 示例 | git status 不出现外置产物 |
| 3.5 | 按 5.5.5 更新本地 Skill 文档（`~/.harness/skills/weread-skills/readdata.md` 等）并验证投影脚本 | 同一问题一次 `run_shell` 输出 ≤ 16KB 且结论正确 |
| 3.6 | 人工验收：再次触发微信读书问题，观察会话文件 | 会话中该 tool_result 为 stub；`.harness/results/<sha256>.txt` 保存完整原文；模型按需读取后可正确作答 |
| 3.7 | 回归验收：普通小结果（`date`、`read_file` 等）路径不变 | 既有工具调用块与结果内容完全一致 |
| 3.8 | 更新 `AGENT.md` 目录结构，登记 `src/tools/result-store.ts`（`utf8.ts` 已在 S1 登记） | 目录结构文档与仓库一致 |
| 3.9 | 确认 `server/src/app.ts:423` 透传与 `web/src/components/ToolCard.tsx`（`LongText` 以 2000 字符为折叠阈值，默认 4K 预览的 stub 约 4.2K 字符会自动折叠并提供「展开」按钮）无结构假设，补一条 stub 透传/渲染用例（断言可渲染文本且可展开，不断言不折叠） | 8.6 相关用例新增且通过；服务端/前端展示 stub 正常 |

S3 验收标准：

1. 超过阈值的工具结果不再把全文写入会话与后续每轮请求；占位文本包含完整原文路径、字节数与预览。
2. 外置文件权限、目录围栏、符号链接防护符合 5.5.2；任何写盘异常均触发降级且不影响本轮完成。
3. 阈值边界（等于/大于/0 关闭）行为与文档一致。
4. 微信读书类大结果场景下，模型首轮请求不再携带 21KB 原始 JSON。
5. `result-store.ts` 不依赖 `src/config/*`，与配置层目录围栏共享 fixture 得到一致三态判定；`sliceUtf8Prefix` 复用 `src/tools/utf8.ts`（S1 已交付，S3 不重复实现）；`AGENT.md` 目录结构已登记 `result-store.ts`（`utf8.ts` 已在 S1 登记）；服务端与 `ToolCard` 对 stub 文本透传与渲染已确认无假设并有测试。

---

## 10. 注意事项与常见问题排查

### 10.1 注意事项

1. **不要回灌思考**：任何情况下不要为了"提高多轮一致性"把 `thinking` 写回 OpenAI/Anthropic 请求消息；本设计明确排除。Anthropic 官方行为边界：丢弃**全部** thinking 块不会 400（只是丢失推理）；只有保留部分块、重排块、签名校验失败、或保留 thinking 却丢弃 `redacted_thinking` 时才可能 400。因此「整段不回灌」是安全取舍；代价是同一 turn 内工具调用后模型会失去前置推理，后续不要为了补回推理而"顺手保留部分块"。
2. **dim 样式必须成对**：`full` 模式下所有早退路径（异常、Abort、step 切换）都要在 `finally` 输出 `\x1b[0m`，并沿用现有 `hiddenCursorWriters` 机制恢复光标。
3. **不要污染 stdout**：思考、摘要行、`/thinking` 输出、`run_end` 提示全部走 stderr；只有模型正文 `text_delta` 走 stdout。
4. **`empty_output` 不落消息**：保持会话最后一条消息仍为 user 消息，确保下一次请求消息交替合法；`repairToolUsePairs` 无需改动。
5. **续写会写入合成 user 消息**：会话 JSONL 中会看到 `[系统续写] ...` 消息，属于预期；后续做压缩或摘要时不应把它当作真实用户意图。
6. **外置文件的读取限制**：`read_file` 对单行超长文本会触发 `line-truncated` 且无法用 offset 继续读该行（既有行为）；对单行 JSON 大结果应通过 `run_shell` + `jq`/`python3` 读取。若 `tools.builtin.workspaceRoot` 与 `projectRoot` 不同，`tools.results.dir` 默认落在 projectRoot 下、可能位于 read_file 围栏之外，此时应把 `tools.results.dir` 配到 workspaceRoot 内，或只用 `run_shell` 读取。
7. **`.harness/results/` 不入库**：外置文件可能包含敏感接口返回（如微信读书数据），目录权限 `0o700`、文件 `0o600`，并加入 `.gitignore`。
8. **配置校验优先于降级**：`previewBytes > offloadThresholdBytes`、保留字段冲突等属于配置错误，启动即报错，不要留到运行时才发现。
9. **本地模型吞吐参考**：9B 4-bit 约 65 tok/s，`maxTokens: 32768` 最坏可拖 8 分钟以上；在启用思考的本地小模型上建议把 `agent.maxTokens` 降到 4096–8192，并用 `extraBody` 控制思考，或依靠 S3 把输入变小。
10. **异常路径的孤儿 `thinking` 记录**：Provider 抛错时仍可能写入 `thinking` 记录但没有对应 assistant 消息（见 5.2.2 第 3 条；正常路径与异常路径通过 step 级 `written` 守卫保证合计只写 1 条）；回放、`/thinking`、`repairToolUsePairs` 均按正常数据处理，不要在校验中要求 thinking 必须与 assistant 成对。
11. **思考耗时与字数口径**：`durationMs` 在最后一个 `reasoning_delta` 处停表；展示「字数」按 Unicode 码点、持久化截断按 UTF-8 字节 `maxBytes`，均为有意设计，见 5.2.1 / 5.3.2。
12. **仅测试用的导出函数**：`src/tools/result-store.ts` 导出的 `resetDamagedPathsForTest()` 只用于清空模块级 `damagedPaths` 缓存以隔离测试用例，**生产代码禁止调用，且不得从 `src/index.ts` 重导出**（`src/index.ts` 只按需导出 `offloadToolResult` 等公共 API，见 §6）；它是模块内闭包状态的唯一复位入口，不通过环境变量或隐藏开关暴露。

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
| 出现 `ProtocolError`（未知事件类型/版本不符）或 `STREAM_INTERRUPTED` | 旧版 Web 前端与新版服务端混用（`CONTRACT_VERSION` 已升为 2，新增 `thinking_delta`）；`dispatch()` 遇到未知类型抛错 | 同仓同步部署服务端与前端并刷新浏览器缓存；新版客户端已对未知事件类型与未知 `run_end.reason` 前向兼容 |
| 运行时 warn：工具结果外置失败，已回退为原样返回 | 已有同名 `<sha256>.txt` 但大小/哈希不匹配（被改写或截断）、符号链接/非常规文件冲突、权限不足 | 检查并清理 `tools.results.dir` 下对应残留文件；**同进程内损坏路径已记入 `damagedPaths` 并只告警一次，清理后仍需重启进程才会重新校验**（或直接清理该目录，stub 引用会失效，可接受）；重启后缓存为空，重新按层校验 |
| 调用方/监控断言 `/api/meta.contractVersion === 1` 失败 | `CONTRACT_VERSION` 已 bump 至 2 | 更新调用方断言为 `2`（同仓 Web 不读取该字段）；确认无外部监控/客户端仍硬编码 `1` |
| 验收命令本地行为与 CI 不一致（`node --test` 原生 TS 剥离、`mock.timers`），或出现 Unsupported engine 警告 | 本机 Node < 24（仓库 `engines` 要求 `>=24`） | 切换到 Node 24 后重新执行全仓验收命令，不要用 Node 22 的结果替代 CI 结论 |
| 配置报错 `previewBytes (300) 不能大于生效的 offloadThresholdBytes (256，配置值 100 已按范围 [256, 1048576] 收敛)` | 显式配置了大于**生效（收敛后）**阈值的 `previewBytes`（limiter 先于 Resolve 执行） | 看错误消息中的生效阈值：省略 `previewBytes` 让其按 `min(4096, 生效阈值)` 自动取值，或把 `previewBytes` 调到不超过生效阈值 |

---

## 11. 关键节点校验清单

### S1 完成前

- [ ] `src/types.ts` 事件类型与契约包 `thinking_delta` 已同步（`validate.ts` 的 `RUN_EVENT_TYPES` 追加 `thinking_delta`、`isValidPayload` 补 `thinking_delta` case 与四值 `run_end` reason 白名单），服务端 `mapAgentEvent` 无遗漏分支；`CONTRACT_VERSION` 已 bump 至 2，契约 / 服务端 / Web 同步更新；`/api/meta.contractVersion` 断言改为 2；测试版本字面量逐个甄别：`contract.test.ts:64` 与 `sse.test.ts:91` 保留/改为 `v: 1`、`sse.test.ts:76` 版本负例改 `v: 1`（或 `v: 3`）、`sse.test.ts:90` 未知 type 断言改为不抛错且不调 `onEvent`；`contract.test.ts:39`、`sse.test.ts:81` 常量行不改；`web/test/components.test.tsx:111/174/303` 的 mock `contractVersion: 1` 可保留（不读该字段）
- [ ] 契约新增 `classifyRunEvent(raw, expectedEvent?)`（四态、固定判定顺序：版本/信封/事件名先于 `unknown_type`；`valid` 返回 `AnyRunEventEnvelope`；信封字段 `seq`/`ts`/`runId`/`sessionId` 与 `isUsageWire` 复用严格校验共享谓词）并在 `packages/contract/src/index.ts` barrel 重导出；已执行 `pnpm build && pnpm --filter @harness/web-contract build`（根包与契约包 `dist/` 均被 gitignore，不重建子包看不到新导出/新类型且 server 跑在陈旧根 `dist` 上）；分类边界用例齐全
- [ ] Web `dispatch()` 改用 `classifyRunEvent(parsed, expectedEvent)` 取代两道严格门：未知类型忽略且不调 `onEvent`、未知 `run_end.reason` **仍调用 `onEvent` 并置 `terminal = true`**（不抛 `StreamInterruptedError`，`runEndReason` 保留未知原值）、非法仍抛 `ProtocolError`；`web/src/types.ts:34` 放宽 `runEndReason`，`sse.ts:50`、`sse.ts:182`、`App.tsx:401` 三处事件交接签名放宽为 `AnyRunEventEnvelope | WidenedRunEndEnvelope`（`App.tsx` 除形参类型外无行为改动），`web/test/sse.test.ts` 4 处内联 handler 的 `events` 数组类型同步调整通过 web typecheck，仅补 8.6 第 8 条用例
- [ ] 类型位置唯一：`WidenedRunEndEnvelope`（基于 `AnyRunEventEnvelope` 与 `RunEventPayloadMap['run_end']`，不新增 `RunEndPayload`）/ `RunEventClassification` 定义在 `packages/contract/src/events.ts`，`classifyRunEvent` 在 `validate.ts` 导入；共享谓词 `isEnvelopeFields` 为**类型守卫**（签名见 3.1，仅字段判定、不含版本与 `isRunEventType`），被 `isRunEventEnvelope` 与 `classifyRunEvent` 共同调用且无重复实现，保持模块私有；`isValidPayload` 补 case 通过 `strict` 编译检查
- [ ] `src/tools/utf8.ts` 已交付并含 8.7 第 1 条单测；S1 的 Agent / CLI 截断复用该模块，不依赖 S3 的 `result-store.ts`
- [ ] 思考事件不进入 `messages`；假 fetch 断言下一轮请求体不含思考文本
- [ ] `thinking` 记录回放、非法记录告警、`clear()` 同步清空均有测试
- [ ] `summary` / `full` 在 TTY 与非 TTY、`off`（仍触发 `onThinkingComplete`）、`text_delta` / `tool_start` 前收尾、异常中断下的输出与 ANSI 收尾有测试
- [ ] 思考耗时在最后一个 `reasoning_delta` 停表（测试用 `mock.timers`，未新增 `AgentOptions.now`）；step 级 `finally` + `written` 守卫保证正常/异常路径各只写 1 条 `thinking` 记录，补写失败经注入 `AgentOptions.warn`（默认 `[agent]` 前缀 `console.warn`）上报且不覆盖原异常，多 step 状态隔离有测试
- [ ] `/thinking` 三种来源（session / 回调缓存 / 无记录）与 `/clear` 后清空有测试；`buildReplHints` 两个分支有新增用例
- [ ] `AGENT.md` §4.4 Session（含破坏性变更）/ §4.5 内联代码块（`:295` `AgentOptions` 新增 `thinking` / `continuation` / `resultOffload` / `warn`，`:319` `AgentEvent` 新增 `reasoning_delta` 与 `run_end` 新 reason）/ §4.7 CLI 已同步；目录结构已登记 `src/tools/utf8.ts`
- [ ] `pnpm build && pnpm --filter @harness/web-contract build && pnpm -r --include-workspace-root typecheck && pnpm -r --include-workspace-root test` 全绿；本地 vllm-mlx 人工验收通过

### S2 完成前

- [ ] 不完整流 → `PROVIDER_STREAM_INCOMPLETE`；有输出无 `finish_reason` 保持 `stop`
- [ ] `empty_output` 不写 assistant 消息；`max_tokens` 保留已产出消息
- [ ] 续写次数、步数、合成 user 消息、默认关闭均有测试与文档一致
- [ ] `extraBody` 保留字段与 anthropic 限制在配置阶段报错；`commonOptions` 不携带 `extraBody`；合并时核心字段优先级正确
- [ ] 契约 `run_end.reason` 严格校验更新（未知 reason 仍被 `isRunEventEnvelope` 拒绝）；`server/src/app.ts` 的 `finishedReason` 联合类型与日志 `reason` 已更新；`metrics.ts` 固定数组已含 `max_tokens` / `empty_output` 独立桶；web 类型与经 `classifyRunEvent` 的未知 reason 容忍（含 `onEvent` 交付与 `terminal`）已更新并有回归用例
- [ ] Provider 抛 `PROVIDER_STREAM_INCOMPLETE` 时已收到的思考仍落盘（且仅 1 条，被 `written` 守卫覆盖）
- [ ] 事故场景人工复核：不再静默结束

### S3 完成前

- [ ] `offloadToolResult` 阈值边界、UTF-8 截断（预览未预截断、多字节跨边界无 U+FFFD）、预览换行对齐、stub 逐字格式均有测试
- [ ] 外置目录围栏独立实现且与 config 层共享 fixture；无 `tools → config` 依赖；`O_NOFOLLOW` + `O_EXCL`、已存在文件类型/大小/哈希校验、`damagedPaths` 同路径仅告警一次（用例间调用 `resetDamagedPathsForTest()` 隔离且该函数不重导出到 `src/index.ts`）与失败降级路径有测试；`OffloadOptions.warn` 未提供时默认带 `[result-store]` 前缀 `console.warn`（非静默）；`sliceUtf8Prefix` 复用 `src/tools/utf8.ts`
- [ ] `tools.results` 配置默认值（含 `previewBytes` 与阈值联动）、可信层 `limitRange` 范围收敛（`results.*` 不依赖不可达的未信任分支）、`previewBytes` 关系校验使用收敛后阈值、`agent.*` 未信任忽略、`dir` 解析与未信任层整段剥离有测试
- [ ] `.harness/results/` 已加入 `.gitignore`，文件/目录权限符合 `0o600` / `0o700`；`.harness/config.example.yaml` 已更新
- [ ] `AGENT.md` 目录结构已登记 `src/tools/result-store.ts`；server `app.ts:423` 透传与 `ToolCard.tsx` 渲染 stub 无结构假设并有测试（长预览按既有 2000 字符阈值折叠并可展开，不断言不折叠）
- [ ] 微信读书场景人工验收：会话记录为 stub，原文可查，模型结论正确；Skill 投影脚本生效
- [ ] 全套 `pnpm build && pnpm --filter @harness/web-contract build && pnpm -r --include-workspace-root typecheck && pnpm -r --include-workspace-root test` 与既有功能回归通过

---

## 12. 后续可选扩展（本期不做）

1. **Web UI 折叠展示**：利用 `<details>` 把 `thinking_delta` 渲染为默认可折叠思考区（S1 已具备事件流，升级纯前端）。
2. **历史大结果置换 / 上下文压缩**：run 内或会话级把更早的 tool_result 替换为占位引用；与外置存储天然衔接。
3. **思考预算与续写自动去重**：接缝重叠检测、按前缀/后缀自动裁剪重复文本。
4. **外置文件 GC**：按会话删除、按时间或容量回收 `tools.results.dir`。
5. **工具级结构化投影**：在工具/技能层返回聚合视图 + 明细二级调用，减少进入外置阈值的概率。
6. **Anthropic 思考签名回放**：仅当需要跨轮保持思考一致性时评估，需单独安全与兼容设计。
7. **`/thinking` 翻页与导出**：支持指定 step、导出到文件或打开编辑器。
