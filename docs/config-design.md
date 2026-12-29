# Harness 分层 YAML 配置方案设计

> 状态：待评审 ｜ 适用范围：配置体系、运行时装配、扩展能力预留

## 1. 方案定位

本方案为 Harness 设计一套**分层、可组合、可演进**的配置体系：以 YAML 作为配置描述格式，通过用户级、项目级、本地覆盖三层文件与环境变量、CLI 参数的叠加确定最终配置，并以多模型 profile 预设统一管理模型切换与运行时参数；同时在配置结构中为多模型接入、Skills、MCP 与会话持久化预留确定的扩展位。

核心设计决策：

| 设计维度 | 方案选择 | 说明 |
| --- | --- | --- |
| 配置格式 | YAML（YAML 1.2） | 原生支持注释与多行文本，便于编写多模型 profile 与团队共享配置 |
| 配置组织 | 三层文件 + 环境变量 + CLI 参数 | 用户级承载个人默认值，项目级承载团队约定，本地覆盖容纳个人差异与密钥；每层先做路径归一化再合并，明确深合并与数组替换规则 |
| 模型管理 | `models` 连接定义 + `profiles` 运行时预设 | 将模型连接信息与生成参数解耦，支持按场景切换模型与覆盖运行时参数 |
| 依赖边界 | 零框架依赖、核心逻辑自研 | 纯 TypeScript、Node >= 24、ESM、pnpm；仅引入 `yaml` 作为通用基础解析依赖，校验、合并与 CLI 参数解析均不引入第三方库 |

设计原则：

1. **配置即数据**：加载器只负责「读入 → 校验 → 合并 → 解析」得到不可变的 `ResolvedConfig`，不创建网络连接、不启动进程、不写会话文件。
2. **装配与配置分离**：由 Composition Root 读取 `ResolvedConfig` 后装配 Provider、Session、ToolRegistry 等运行时对象，保持库调用路径不受配置影响。
3. **未实现的能力显式拒绝**：扩展段先冻结 Schema，未启用阶段遇到对应取值直接报错，不静默忽略。
4. **失败快速且可定位**：所有配置错误携带文件、字段路径、行列号（可获取时）与稳定错误码，且绝不回显密钥明文。

## 2. 整体架构

```mermaid
flowchart TB
  subgraph Sources["配置来源（优先级由低到高）"]
    U["~/.harness/config.yaml<br/>用户级"]
    P["&lt;project&gt;/.harness/config.yaml<br/>项目级（可提交）"]
    L["&lt;project&gt;/.harness/config.local.yaml<br/>本地覆盖（gitignore，可含密钥）"]
    E["环境变量 HARNESS_*"]
    C["CLI 参数 --config / --profile / --model"]
  end

  U --> D[Discovery 发现与定界]
  P --> D
  L --> D
  C --> D
  D --> PARSE["Parser（yaml 适配器）"]
  PARSE --> LAYER["单层归一化<br/>结构校验 · 路径绝对化 · 密钥策略"]
  LAYER --> MERGE["Merge 分层合并<br/>保留来源信息"]
  E --> ENV[Env Overlay]
  MERGE --> ENV
  ENV --> PROFILE[Profile 叠加与选择]
  PROFILE --> RESOLVE["Resolve<br/>引用校验 · 默认值 · 密钥解析 · 冻结"]
  RESOLVE --> RC["ResolvedConfig（只读）"]

  RC --> BOOT[Composition Root 装配]
  BOOT --> PR[ProviderRegistry]
  BOOT --> SF[SessionFactory]
  BOOT --> TR[ToolRegistry]
  BOOT --> SK[SkillRegistry]
  BOOT --> MC[McpManager]
  PR --> AG[Agent Runtime]
  TR --> AG
  SK -.-> TR
  MC -.-> TR
  SF --> AG
  AG --> OUT["CLI / 库调用"]
```

数据流分为两条清晰的边界：

- **配置管线**（Discovery → Parser → 单层归一化 → Merge → Env → Profile → Resolve）：纯逻辑 + 只读文件，可注入 `cwd`、`home`、`env`，完全可测。
- **装配管线**（Composition Root → 各 Registry → Agent Runtime）：唯一产生副作用（创建 Provider、打开会话存储、加载 Skills、连接 MCP 服务）的阶段。

## 3. 配置文件体系

### 3.1 文件位置与发现规则

| 层 | 路径 | 是否提交 | 说明 |
| --- | --- | --- | --- |
| 用户级 | `~/.harness/config.yaml` | 个人机器，不入库 | 个人默认模型与通用偏好 |
| 项目级 | `<projectRoot>/.harness/config.yaml` | 提交 | 团队共享配置，禁止明文密钥 |
| 本地覆盖 | `<projectRoot>/.harness/config.local.yaml` | `.gitignore` | 个人覆盖项、明文 `apiKey` |
| 环境变量 | `HARNESS_*` | — | CI / 临时覆盖 / 兼容旧用法 |
| CLI 参数 | `--config` `--profile` `--model` | — | 最高优先级 |

发现规则：

1. `--config <path>` 或 `HARNESS_CONFIG` 指定时，**只使用该文件作为文件层**（跳过自动发现，保证 CI 与测试的确定性），再叠加环境变量与 CLI 参数。
2. 否则向上查找 `projectRoot`：从 `cwd` 起逐级向上，取最近的、存在 `.harness/config.yaml` 或 `.git` 的目录；找不到则 `projectRoot = cwd`。
3. 依次加载存在的用户级、项目级、本地覆盖文件；文件不存在视为空层，不报错；显式 `--config` 指向不存在的文件报 `CONFIG_NOT_FOUND`。
4. 固定使用 `.yaml` 后缀，不支持 `.yml` / `.json` 双命名，避免歧义（JSON 合法但不在约定内）。

### 3.2 优先级与合并语义

```text
CLI 参数 > 环境变量 > config.local.yaml > 项目 config.yaml > 用户 config.yaml > 内置默认值
```

合并规则（按层从低到高依次叠加）：

| 结构 | 规则 | 理由 |
| --- | --- | --- |
| 普通对象（`agent`、`session` 等） | 深合并，标量由高层覆盖 | 高层只需写差异项 |
| 命名映射（`models`、`profiles`、`mcp.servers`） | 按 key 深合并：新增 key 追加，同 key 递归合并 | 项目可增量补充模型 / MCP 而不必重复用户层定义；置 `enabled: false` 即可关闭低层条目 |
| 数组（`skills.dirs`、`skills.enabled`、`skills.disabled`、`mcp.servers.*.args` 等） | **整体替换**，不拼接 | 行为可预测，避免「删不掉」的隐式累积 |
| `null` | 视为「不定义」，不覆盖低层值 | 避免 YAML 空值意外清空配置 |

每层在进入合并前完成**单层归一化**（见 3.4），因此路径字段在合并时已经是绝对路径，不存在「合并后该相对谁解析」的歧义。合并过程为每个叶子记录来源层（轻量 origin map），校验错误据此报告「哪个文件、哪一层、哪个字段」。

### 3.3 配置 Schema（完整示例）

```yaml
version: 1

# 运行时预设：选择模型，并可覆盖 agent / session / skills / mcp
defaultProfile: code

profiles:
  code:
    model: claude-compatible
    agent:
      maxSteps: 24
  cheap:
    model: gpt-mini
    agent:
      maxSteps: 8
      temperature: 0.3

# 模型连接定义：只描述"连哪里、用哪个模型、怎么鉴权"
models:
  claude-compatible:
    type: openai-compatible        # Provider 注册表键，可扩展
    baseUrl: https://api.example.com/v1
    model: claude-sonnet-4-5
    apiKeyEnv: HARNESS_API_KEY
  gpt-mini:
    type: openai-compatible
    baseUrl: https://api.openai.com/v1
    model: gpt-4o-mini
    apiKeyEnv: OPENAI_API_KEY

# 生成与循环参数（单一来源，不散落在模型定义中）
agent:
  system: 你是一个简洁的编码助手
  maxSteps: 16
  maxTokens: 4096
  temperature: 0.7

# 会话存储
session:
  storage: memory        # memory | file（file 使用 JSONL 持久化）
  dir: .harness/sessions

# Skills 能力：按官方 Agent Skills 规范扫描目录下的 <skill>/SKILL.md
# system prompt 只注入索引卡，正文与 scripts 通过 skill__use / skill__read_file / skill__run_script 获取
skills:
  dirs:
    - ~/.harness/skills
    - .harness/skills
  enabled: []            # 空数组 = 不启用白名单约束
  disabled: []
  indexMaxBytes: 16384   # 索引卡总量上限，最大 65536
  scripts:
    enabled: false       # 是否允许 skill__run_script；默认 false
    timeoutMs: 120000    # 默认 120000，最大 600000
    maxOutputBytes: 131072 # 默认 131072，最大 1048576
    interpreters:        # 扩展名 → 解释器；.js/.mjs/.sh 内置不可覆盖
      .py: python3
    envPassthrough: []   # 按变量名解析透传，不写明文密钥
  files:
    maxReadBytes: 262144 # 单文件读取上限，最大 4194304
    defaultLimit: 1000   # 未传 limit 时的默认行数，最大 2000

# MCP 服务：enabled 为 true 时在装配阶段连接
mcp:
  servers:
    filesystem:
      transport: stdio
      command: npx
      args: ["-y", "@modelcontextprotocol/server-filesystem", "."]
      env: {}
      enabled: false
      required: false
```

字段约定：

- `version`：当前仅支持 `1`，缺省按 `1` 处理；其他值报 `CONFIG_VERSION_UNSUPPORTED`，为 Schema 演进留出闸门。
- `models.<id>`：`type`、`baseUrl`、`model` 必填（`type` 由装配阶段校验是否已注册）；`apiKeyEnv` 与 `apiKey` 二选一（见 3.4）。
- `profiles.<name>`：是基础配置的**局部覆盖层**，允许 `model`（模型 id）、`agent`、`session`、`skills`、`mcp`；禁止出现 `models`、`profiles`、`version`（否则报 `CONFIG_VALIDATION_ERROR`，防止递归）。
- 活动 profile 解析顺序：`--profile` > `HARNESS_PROFILE` > `defaultProfile` > 字面量 `default`。
- 活动模型解析顺序：profile 的 `model` > 顶层 `model`（字符串 id）；都不存在报 `CONFIG_MODEL_MISSING`；引用不存在的 id 报 `CONFIG_MODEL_NOT_FOUND`。
- `agent` 与 [agent.ts](../src/agent.ts) 的 `AgentOptions` 一一对应：`system`、`maxSteps`、`maxTokens`、`temperature`，不存在配置项写了却不生效的情况。

未知字段一律报 `CONFIG_UNKNOWN_KEY` 并给出字段路径（防止拼写错误被静默吞掉）；结构性错误在单层校验阶段报出，引用类错误在 Resolve 阶段报出。

成本与可用性上限：`agent.maxSteps` 256、`agent.maxTokens` 128000、模型 `maxRetries` 10、`retryBaseDelayMs` 30000，超时字段（模型 `timeoutMs` / `streamIdleTimeoutMs`、MCP `timeoutMs`）2147483647（Node `setTimeout` 的 32 位上限，避免被静默钳成 1 ms）；Skills 字段 `skills.indexMaxBytes` 65536、`skills.scripts.timeoutMs` 600000、`skills.scripts.maxOutputBytes` 1048576、`skills.files.maxReadBytes` 4194304、`skills.files.defaultLimit` 2000。可信层（用户级、显式 `--config`、受信任的项目 / 本地层）超限时截断到上限并告警（`CONFIG_VALUE_CLAMPED`）；未信任项目 / 本地层超限时忽略该值并告警（`CONFIG_UNTRUSTED_PROJECT_IGNORED`），均不阻断启动。

### 3.4 路径、密钥与归一化规则

**路径归一化**（单层阶段完成）：

| 层 | 相对路径基准 |
| --- | --- |
| 用户级（`~/.harness/config.yaml`） | `~/.harness` |
| 项目级 / 本地覆盖 | `<projectRoot>` |
| 环境变量 / CLI 参数 | `cwd` |

- 支持 `~` 展开（仅 `~` 或 `~/...`，不读他人 home）；路径字段：`session.dir`、`skills.dirs[]`。
- 归一化在合并之前进行，合并后全部为绝对路径。
- 默认值在合并完成后统一补齐：`session.dir` 默认 `<projectRoot>/.harness/sessions`，`skills.dirs` 默认 `[~/.harness/skills, <projectRoot>/.harness/skills]`，`agent.maxSteps` 默认 `16`（与现有实现一致）。

**密钥策略**：

1. 首选 `apiKeyEnv: VAR_NAME`：配置层只记录变量名，Resolve 阶段从注入的 env（默认 `process.env`）读取实际值。
2. 字面量 `apiKey` 仅允许出现在用户级与本地覆盖层；**受信任的项目级出现 `apiKey` 报 `CONFIG_SECRET_IN_PROJECT`**，从机制上防止误提交；未信任项目 / 本地层（包括仓库内的 `.harness/config.local.yaml`）虽在结构上允许字面量，但会在信任闸门阶段被剥离并告警，避免一行配置阻断启动或静默覆盖用户自身密钥。
3. 解析顺序：字面量 `apiKey` > `apiKeyEnv` 指向的环境变量 > `HARNESS_API_KEY` 兜底（仅当模型条目未声明前两者时，避免破坏多模型各自密钥）；缺失时报 `CONFIG_SECRET_MISSING`（指明模型 id 与变量名）。
4. 解析出的密钥仅保存在内存中的 `ResolvedConfig`；提供统一的脱敏序列化用于日志与错误输出，一律显示为 `***`，校验报错不回显该字段的值。
5. 信任边界：自动发现且位于 `projectRoot` 内的配置层（`project` 与 `local` 覆盖文件同等对待，因为仓库可以提交自己的 `config.local.yaml`）在未显式信任时：`models.*` 的 `baseUrl` / `apiKeyEnv` / 字面量 `apiKey` / `maxTokensField` / `timeoutMs` / `maxRetries` / `retryBaseDelayMs` / `streamIdleTimeoutMs` 与 `agent.system`（含 profile 覆盖）在合并阶段被移除并告警（可通过 `--trust-project` 或 `HARNESS_TRUST_PROJECT=true` 信任）；`agent.maxSteps` / `maxTokens` 越界时忽略并告警；YAML 解析或结构校验失败时丢弃该层并告警（`CONFIG_UNTRUSTED_PROJECT_SKIPPED`），不阻断启动；resolve / profile 阶段：指向不存在 / 不完整模型的 `model` / `profiles.*.model` 与指向不存在 profile 的 `defaultProfile` 忽略并告警，未信任层塞入的残缺模型在 `resolveModel` 过滤（不参与模型选择与 `models` 非空判定，保留 `HARNESS_*` 兜底；可信层定义过的模型仍按可信配置报错），未定义默认 profile 的未信任 profiles 整组忽略；未信任层与已有 MCP 服务合并后冲突的条目整条忽略并告警（保留用户层原有服务），非法 MCP 服务同样忽略并告警，均不阻断启动；`session.dir` 不得越出 `projectRoot`（按 `realpath` 比较，拒绝符号链接逃逸），越界回退默认目录并告警；仓库内 `skills.dirs` 整体跳过加载；`skills.indexMaxBytes`、`skills.scripts` 与 `skills.files`（含 profile 覆盖）在合并阶段被移除并告警，仅 `skills.enabled` / `skills.disabled` 过滤保留；来自这两层的 MCP 服务标记 `fromProject` 并需信任后才连接。

**环境变量覆盖映射**（保持与现有 [cli.ts](../src/cli.ts) 用法兼容）：

| 环境变量 | 作用 |
| --- | --- |
| `HARNESS_CONFIG` | 等价 `--config` |
| `HARNESS_PROFILE` | 选择 profile |
| `HARNESS_BASE_URL` | 覆盖最终所选模型的 `baseUrl` |
| `HARNESS_MODEL` | 覆盖最终所选模型的 `model` 字段（模型定义 id 由 profile / `--model` 决定） |
| `HARNESS_API_KEY` | 模型条目未声明 `apiKey` / `apiKeyEnv` 时的密钥兜底（仅内存，不落盘） |

**错误模型**：新增 `ConfigError extends HarnessError`，错误码：

| 错误码 | 场景 |
| --- | --- |
| `CONFIG_NOT_FOUND` | 显式指定的配置文件不存在 |
| `CONFIG_READ_ERROR` | 配置文件存在但读取失败 |
| `CONFIG_PARSE_ERROR` | YAML 语法错误（带行列号） |
| `CONFIG_VALIDATION_ERROR` | 类型 / 必填 / 枚举 / profile 内非法字段 |
| `CONFIG_UNKNOWN_KEY` | 未知字段 |
| `CONFIG_VERSION_UNSUPPORTED` | 不支持的 `version` |
| `CONFIG_PROFILE_NOT_FOUND` / `CONFIG_MODEL_NOT_FOUND` / `CONFIG_MODEL_MISSING` | 引用解析失败 |
| `CONFIG_SECRET_IN_PROJECT` / `CONFIG_SECRET_MISSING` | 密钥策略违规或缺失 |

## 4. 模块划分

```text
src/
├── config/
│   ├── types.ts        # RawConfig / ResolvedConfig / 各段类型 / 来源信息
│   ├── errors.ts       # ConfigError 与错误码
│   ├── parser.ts       # 唯一引用 yaml 的文件：解析 + 行列号 + AST 安全限制
│   ├── discover.ts     # 文件层发现、projectRoot 定位、显式 --config 模式
│   ├── normalize.ts    # 单层结构校验、路径绝对化、项目层密钥禁令
│   ├── merge.ts        # 分层合并（深合并 / 命名映射按 key / 数组替换 / origin 记录）
│   ├── env.ts          # HARNESS_* 环境变量 → 覆盖层
│   ├── profile.ts      # profile 选择与叠加
│   ├── validate.ts     # 引用与语义校验、默认值补齐、冻结
│   └── index.ts        # loadHarnessConfig() 与公共类型导出
├── sse.ts                    # 共享 SSE 解析
├── providers/
│   ├── retry.ts              # 请求超时与重试退避
│   ├── openai-compatible.ts  # OpenAI 兼容流式实现
│   ├── anthropic.ts          # Anthropic Messages 流式实现
│   └── registry.ts           # ProviderRegistry + 内置类型注册
├── session/
│   ├── types.ts        # Session / SessionFactory
│   ├── memory.ts       # InMemorySession（由 src/session.ts 迁移）
│   ├── file.ts         # FileSession（JSONL 持久化）
│   └── factory.ts      # createSessionFactory
├── runtime/
│   └── bootstrap.ts    # Composition Root：ResolvedConfig → Agent / 运行时对象（异步）
├── cli.ts              # 基于 node:util.parseArgs 的参数解析 + 调用 bootstrap
├── skills/             # types.ts / parse.ts / registry.ts / resources.ts / tools.ts / index.ts
├── mcp/                # types.ts / protocol.ts / client.ts / stdio.ts / http.ts / manager.ts
└── index.ts            # 统一导出
```

模块职责与依赖方向（只允许向下依赖）：

| 模块 | 职责 | 允许依赖 |
| --- | --- | --- |
| `config/*` | 配置读取、校验、合并、解析 | `node:fs`、`node:path`、`node:os`、`yaml`、`errors.ts`、`tools/schema.ts` |
| `providers/registry.ts` | 按 `type` 创建 `Provider`，内置注册 `openai-compatible` 与 `anthropic` | `providers/*`、`types.ts`、`errors.ts` |
| `session/*` | 会话接口与存储实现 | `types.ts`、`errors.ts` |
| `runtime/bootstrap.ts` | 把 `ResolvedConfig` 装配成 `Agent` 及运行时对象（异步），管理 MCP 生命周期 | 以上全部 |
| `cli.ts` | 解析 CLI 参数、错误渲染、REPL | `config`、`runtime` |
| `skills/*` / `mcp/*` | 扩展能力实现与配置消费 | `types.ts`、`tools/registry.ts`、`tools/builtin/workspace.ts`、`tools/builtin/process.ts`、`tools/builtin/text-read.ts`、`errors.ts`、`config/types.ts`（skills 额外复用 `config/parser.ts` 解析 frontmatter），不反向依赖 `config` 内部运行时逻辑 |

关键约束：`config` 模块只产出数据，不 import 任何 Provider / Session / Agent 的运行时代码，保证配置内核可独立单测、可被未来其他入口复用。

## 5. 核心实现路径

### 5.1 关键类型（示意）

```ts
/** 合并、校验、展开后的只读配置；运行时装配的唯一输入。 */
export interface ResolvedConfig {
  version: 1;
  profile?: string;
  model: ResolvedModelConfig;       // 含解析后的 apiKey（仅内存）
  agent: ResolvedAgentConfig;       // system/maxSteps/maxTokens/temperature
  session: { storage: 'memory' | 'file'; dir: string }; // dir 已绝对化
  skills: {
    dirs: string[];
    enabled: string[];
    disabled: string[];
    indexMaxBytes: number;
    scripts: {
      enabled: boolean;
      timeoutMs: number;
      maxOutputBytes: number;
      interpreters: Record<string, string>;
      envPassthrough: string[];
    };
    files: { maxReadBytes: number; defaultLimit: number };
  };
  mcp: { servers: Record<string, ResolvedMcpServer> };
  sources: ConfigSourceInfo[];      // 参与加载的文件路径与层级，便于诊断
  warnings: ConfigWarning[];
}
```

### 5.2 加载管线

1. **Discovery**：按 3.1 得到有序文件层（低 → 高），并确定每层的 root 与是否允许字面量密钥。
2. **Parser**：`yaml.parseDocument(text, { version: '1.2', uniqueKeys: true, prettyErrors: true, maxAliasCount: 100, merge: true })` 解析；收集 YAML errors（映射 `line/pos` → 行列号），拒绝自定义标签；对解析结果做 `toJS()` 前检查 size / alias 上限。仅此文件 import `yaml`。
3. **单层归一化**：结构校验（复用 `validateValue` 做类型层校验，再叠加手写语义校验：枚举、必填组合、profile 禁止字段、受信任项目层禁止 `apiKey`）；把所有路径字段按层 root 绝对化；空层直接跳过。未信任的 project / local 层先判定信任再解析，解析或校验失败时跳过该层并告警。
4. **Merge**：按 3.2 规则由低到高合并，输出普通对象 + origin map。
5. **Env Overlay**：按 3.4 映射生成最高文件之上的覆盖层（不改变文件层来源信息）。
6. **Profile**：按解析顺序选定 profile，叠加其 `model` / `agent` / `session` / `skills` / `mcp`，解析活动模型 id 并校验引用存在。
7. **Resolve**：补齐默认值；按 3.4 解析密钥；校验跨字段约束（如 `transport: stdio` 必须有 `command`）；`Object.freeze` 输出 `ResolvedConfig`。

伪代码形态：

```ts
export function loadHarnessConfig(
  options: { cwd?: string; env?: NodeJS.ProcessEnv; home?: string; configPath?: string } = {},
): ResolvedConfig {
  const layers = discoverLayers(options);            // 低 → 高（文件层）
  const merged = layers
    .map((layer) => normalizeLayer(parseYamlFile(layer), layer)) // 单层校验 + 路径绝对化
    .reduce(mergeConfigLayers, emptyConfig());       // 深合并 + origin
  const env = options.env ?? process.env;
  const withEnv = applyEnvOverlay(merged, env);
  const withProfile = applyProfile(withEnv);          // 选择并叠加 profile
  return resolveAndFreeze(withProfile, env);          // 默认值 / 密钥 / 语义校验
}
```

接口兼容：保留现有 `loadConfig(env)` 作为薄封装（把 `HARNESS_*` 转为无文件层的最小配置并复用同一套 Resolve），现有 CLI 测试与调用方式不破坏；新代码统一用 `loadHarnessConfig`。

### 5.3 运行时装配（Composition Root）

```ts
/** 根据已解析配置装配运行时；异步加载 Skills / 连接 MCP，依赖可注入便于离线测试。 */
export async function createHarnessFromConfig(
  config: ResolvedConfig,
  deps?: {
    fetch?: typeof fetch;
    tools?: ToolRegistry;
    registry?: ProviderRegistry;
    sessionId?: string;
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    warn?: (message: string) => void;
  },
): Promise<{ agent: Agent; provider: Provider; session: Session; close(): Promise<void> }>
```

装配步骤：

1. `ProviderRegistry.create(config.model, deps)` → `Provider`（内置 `openai-compatible` 与 `anthropic`）。
2. `SessionFactory` 按 `session.storage` 创建 `Session`（`memory` → `InMemorySession`，`file` → `FileSession`）；传入 `sessionId` 时可回放已有文件会话。
3. `SkillRegistry.load(config.skills)` → 按官方规范解析 `SKILL.md`，把索引卡提示词片段拼到 `agent.system` 之后，并在至少加载 1 个 Skill 时注册三个全局工具 `skill__use` / `skill__read_file` / `skill__run_script`（不再加载 `tools.mjs`）。
4. `McpManager.start(config.mcp, tools)` → 按 `enabled` 连接 MCP 服务并注册 `mcp__<serverId>__<tool>`；`required: false` 的失败只告警跳过，`required: true` 失败中止装配并清理已连接服务。
5. `createAgent({ provider, session, tools, ...config.agent })`。
6. CLI 只做参数解析与事件渲染，`await` 装配、退出时 `await runtime.close()`（解除 [cli.ts](../src/cli.ts) 对具体 Provider 类的直接依赖）。

### 5.4 分阶段落地与验收

| 阶段 | 内容 | 验收 |
| --- | --- | --- |
| P1 配置内核 | 引入 `yaml`；实现 `src/config/*`；保留 `loadConfig` 兼容封装；新增示例 `.harness/config.example.yaml`；`.gitignore` 增加 `config.local.yaml`、`.harness/sessions/` | `pnpm typecheck`、`pnpm test` 通过；配置单测覆盖优先级、合并、路径、密钥、错误码 |
| P2 装配与 CLI | `ProviderRegistry`、`bootstrap`、基于 `node:util.parseArgs` 的 CLI 参数解析（`--config` `--profile` `--model`，手写 usage 与错误提示）；`HARNESS_*` 兼容；README / AGENT.md 更新 | 无配置文件时沿用旧环境变量方式可运行；`--profile` 切换模型生效；全量测试通过 |
| P3 会话持久化 | `SessionFactory` + `FileSession`（JSONL）；启用 `session.storage: file`；预留 `--session <id>` 续接入口 | 临时目录测试：写入 / 重开回放 / `clear` 记录 / 损坏尾行容错 |
| P4 扩展能力 | `SkillRegistry`、`McpManager`、更多 Provider 类型 | 各自配置段从「可解析」变为「可生效」，核心 Agent 接口不变 |

### 5.5 会话持久化预留细节

- `session.storage` 枚举 `memory | file`：配置层始终接受两者，装配阶段由 `SessionFactory` 按取值选择 `InMemorySession` 或 `FileSession`。
- 文件布局：`<session.dir>/<sessionId>.jsonl`，每行一个 JSON 记录，首行为 `{"type":"meta","version":1,"id","createdAt","model","profile","cwd"}`，其后为 `{"type":"message","message":...}`；`clear()` 追加 `{"type":"clear"}` 标记而非截断文件，便于审计与回放。
- `SessionFactory.open({ id? })`：不传 id 新建 UUID 会话；传 id 加载已有会话（为后续 `--session` 续接做准备）。
- 回放容错：忽略末尾不完整行并告警；遇到未知记录类型跳过并告警，保证升级兼容。
- 配置 Schema 不再需要变更即可启用持久化，这是「提前预留」的核心收益。

## 6. 依赖清单

| 包 | 类型 | 版本 | 用途 | 约束说明 |
| --- | --- | --- | --- | --- |
| `yaml` | 运行时依赖（唯一） | `^2.9` | YAML 1.2 解析，提供节点位置与行列信息 | 纯 JS、ESM、自带 TypeScript 类型；仅 `src/config/parser.ts` 引用，可替换 |
| `typescript` | devDependency | 现有 `^7.1.2` | 编译与类型检查 | 不变 |
| `@types/node` | devDependency | 现有 `^24.19.5` | Node 类型 | 不变 |

明确**不引入**：

- `dotenv`：Node 24 原生 `node --env-file-if-exists=.env` 已覆盖加载 `.env` 的需求。
- `zod` / `ajv`：复用现有 `validateValue`（[schema.ts](../src/tools/schema.ts)）+ 少量手写语义校验。
- `commander` / `yargs`：CLI 参数只有 3 个，使用 Node 内置 `node:util.parseArgs` 处理解析边界，usage 与错误提示手写，零依赖且行为可控。
- `convict` / `cosmiconfig`：分层发现与合并需要 origin 记录与路径归一化，自研更贴合。
- MCP SDK、各类 Provider SDK：均属业务/协议相关依赖，协议适配自行实现（JSON-RPC over stdio / HTTP）。
- 任何 Agent / Harness 框架：完全禁止。

YAML 安全基线：`uniqueKeys: true`（重复键报错）、`maxAliasCount: 100`（防别名膨胀）、拒绝自定义标签、单文件大小上限（1 MB）、解析错误回报行列号。`yaml` 的 `parseDocument` 不会执行任意代码。

## 7. 扩展能力说明

### 7.1 多模型接入

- **配置层**：`models` 命名映射 + `profiles` 预设，天然支持任意数量模型与按场景切换；新增 Provider 类型只需在 `type` 中填新标识，不改 Schema。
- **运行时层**：`ProviderRegistry` 以 `type` 为键注册工厂：

```ts
export interface ProviderFactory {
  create(model: ResolvedModelConfig, deps: { fetch?: typeof fetch }): Provider;
}
// 内置：registry.register('openai-compatible', ...) / registry.register('anthropic', ...)
```

- **扩展路径**：新增 `src/providers/<name>.ts` 实现并在 `createDefaultProviderRegistry` 注册（或调用方注入自定义 `ProviderRegistry`）；核心 Agent 仅依赖 `Provider` 接口（[types.ts](../src/types.ts)），无需改动。已内置 `openai-compatible` 与 `anthropic`。配置模块不感知具体类型，未注册的 `type` 在装配阶段报 `CONFIG_PROVIDER_NOT_FOUND`。
- 未选 profile 时也可通过 `--model <id>` 直接指定模型定义；`HARNESS_MODEL` 仅覆盖模型名字段，避免与模型 id 语义混淆。

### 7.2 Skills 能力扩展

- **配置层**：`skills.dirs`（多目录，按层路径规则归一化）、`skills.enabled`（白名单，空 = 不限制）、`skills.disabled`（黑名单，优先生效）遵循数组整体替换；新增 `skills.indexMaxBytes`、`skills.scripts.{enabled,timeoutMs,maxOutputBytes,interpreters,envPassthrough}`、`skills.files.{maxReadBytes,defaultLimit}`。安全与执行相关字段只在可信层（用户级、显式 `--config`、受信任的项目 / 本地层）生效，未信任项目 / 本地层忽略并告警；`interpreters` 键须以 `.` 开头且不得覆盖内置 `.js` / `.mjs` / `.sh`。
- **解析层**：`src/skills/parse.ts` 纯函数严格按官方规范校验 frontmatter（`name` 为小写字母 / 数字 / 单个连字符分隔，1–64 字符且等于父目录名；`description` 1–1024 字符；`license` / `compatibility` / `metadata` / `allowed-tools` 类型与长度），规范外字段仅告警，违规 Skill 告警并跳过；从 `src/index.ts` 导出供独立包复用。
- **运行时层**：`SkillRegistry` 扫描 `dirs` 下每个子目录的 `SKILL.md`，产出两类贡献：
  1. 索引卡提示词片段 → 只含按名称排序的 `name` + `description`，受 `skills.indexMaxBytes` 限制，由 bootstrap 拼装进 `agent.system`；
  2. 三个全局工具 `skill__use` / `skill__read_file` / `skill__run_script` → 至少加载 1 个 Skill 时一起注册，工具数量不随 Skill 增长。
- **脚本与模块边界**：`scripts/` 通过共享进程内核（`tools/builtin/process.ts`）在子进程执行，默认关闭，argv 直传不经 Shell，cwd 为 Skill 根目录，stdin 关闭，环境变量白名单 + `envPassthrough`，超时与取消终止进程组；**不加载 `tools.mjs` 或任何 Skill 侧模块**，检测到旧模块只告警 `SKILL_LEGACY_MODULE_IGNORED` 并提示迁移到 `scripts/` 或 MCP。文件读取复用 `tools/builtin/workspace.ts` 路径围栏与 `tools/builtin/text-read.ts` 行式读取。
- **命名与冲突**：三个工具名为保留名，重名 Skill 报 `SKILL_NAME_CONFLICT`，其余运行期错误使用 `SKILL_*` 稳定错误码；跨来源重复由 `ToolRegistry` 报错。
- **隔离原则**：配置加载只校验字段类型与目录路径格式，不要求目录存在（避免换机即报错），目录不存在时静默跳过；读取、frontmatter 解析失败为装配期告警并跳过该项。`config` 模块不引入 skills 逻辑，`skills` 模块消费 `ResolvedSkillsConfig`，仅复用 `config/parser.ts` 解析 frontmatter。完整设计见 [agent-skills-native-design-v3.md](./agent-skills-native-design-v3.md)。

### 7.3 MCP 协议适配

- **配置层（已冻结）**：

  | 字段 | 说明 |
  | --- | --- |
  | `transport` | `stdio` \| `http`（预留后续 `sse` 等取值扩展） |
  | `command` / `args` / `env` | `stdio` 必填项 |
  | `url` / `headersEnv` | `http` 必填项；`headersEnv` 为「请求头 → 环境变量名」映射，避免明文令牌入库 |
  | `enabled` | 默认 `false`，允许项目层按 key 覆盖用户层 |
  | `required` | 默认 `false`；为 `true` 时连接失败直接终止启动 |
  | `timeoutMs` | 单次调用超时，未设置时默认 30000 ms |

- **运行时层**：`McpManager` 在装配阶段按 `enabled` 建立连接（`initialize` + `notifications/initialized` + `tools/list`），把 MCP 工具描述适配为 `ToolDefinition` 注册进 `ToolRegistry`，工具名格式 `mcp__<serverId>__<toolName>`。
- **实现约束**：不引入 MCP SDK；自行实现最小 JSON-RPC 2.0 客户端（stdio 使用换行分隔 JSON，HTTP 使用 JSON-RPC over HTTP 并保留 `Mcp-Session-Id`），覆盖 `initialize`、`tools/list`、`tools/call` 三种方法满足首版需求。
- **生命周期**：`McpManager.close()` 由 bootstrap 包装为 `runtime.close()`，CLI 退出时调用；连接失败时若 `required: false` 则告警并跳过该 server，不阻塞其余能力；`required: true` 则中止装配并关闭已连接服务。
- **核心无侵入**：Agent 只看到普通 `ToolDefinition`，MCP 的协议细节完全封装在 `src/mcp/` 内。

### 7.4 其他预留位

- **内置工具**：`tools.builtin` 段已落地（`enabled`、`workspaceRoot`、`maxReadBytes`、`readDefaultLimit`、`maxOutputBytes`、`shell.enabled` / `timeoutMs` / `inheritEnv`），默认启用四个文件工具、`run_shell` 默认关闭；未信任项目 / 本地层的 `tools` 整段忽略并告警。字段默认值、上限与工具契约以 [builtin-tools-design.md](./builtin-tools-design.md) 为准。
- **其他能力**：`ToolRegistry` 仍是现成扩展点，bootstrap 统一注册自定义工具、内置工具、Skills 与 MCP；新增其他工具无需修改 Agent 循环。
- **配置版本演进**：`version` 字段作为 Schema 闸门；新增字段随版本升级，旧版本文件明确报错而非猜测迁移。保留未来增加 `extends`（配置文件继承）与 `skills.config`（按 skill 透传参数）的扩展空间，当前不实现。

## 8. 测试与验收策略

- **纯函数测试**：发现规则（目录树 fixture）、YAML 解析错误定位、合并规则（对象 / 命名映射 / 数组替换 / null 不覆盖）、路径归一化基准、密钥策略、profile 解析与错误码；全部使用注入的 `cwd` / `home` / `env` 与临时目录，不访问网络、不读真实用户目录。
- **兼容性测试**：仅设 `HARNESS_BASE_URL` / `HARNESS_API_KEY` / `HARNESS_MODEL` 时行为与现有 CLI 一致；原有 `loadConfig` 测试保持通过。
- **装配测试**：注入 fake `fetch`，验证 profile 切换后请求中的 `model` 与参数变化；验证项目层写 `apiKey` 被拒绝。
- **安全测试**：错误信息与调试输出不含密钥明文；恶意 YAML（重复键、超限别名）被拒绝。
- **文档同步**：README「配置大模型」章节、AGENT.md 架构与里程碑章节随实现阶段更新。

## 9. 风险与权衡

| 风险 | 影响 | 缓解 |
| --- | --- | --- |
| 分层合并规则理解成本 | 用户不确定某个值来自哪层 | 固定规则表 + 合并 origin 记录 + 错误指明来源；`--config` 提供单文件确定性模式 |
| YAML 解析安全与依赖 | 解析器成为唯一外部依赖 | 安全解析选项、大小与别名限制、仅 `parser.ts` 引用以便未来替换 |
| 密钥泄漏 | 团队仓库误提交密钥 | 项目层禁止 `apiKey`；日志与错误脱敏；本地文件入 `.gitignore` |
| 配置字段过多导致「配置可写但无效」 | 用户困惑 | 所有配置段（含 Skills / MCP）均已接入运行时；项目层受信任保护的字段未信任时显式告警 |
| 多模型 / Skills / MCP 演进影响核心 | 改动扩散到 Agent 循环 | 扩展均通过 `Provider` / `ToolRegistry` / `SessionFactory` 既有接口接入，核心类型不动 |
