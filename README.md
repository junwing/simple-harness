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

完整示例见 [.harness/config.example.yaml](./.harness/config.example.yaml)。个人连接配置建议放到 `~/.harness/config.yaml` 或项目 `.harness/config.local.yaml`（已 `.gitignore`）；项目级配置禁止明文 `apiKey`，请使用 `apiKeyEnv` 引用环境变量。未信任仓库内配置（项目层与本地覆盖层）中的连接与调参字段（`baseUrl` / `apiKeyEnv` / `apiKey` / `maxTokensField` / `timeoutMs` / `maxRetries` / `retryBaseDelayMs` / `streamIdleTimeoutMs`）以及 `agent.system` 会被忽略并告警，使用这类连接配置需加 `--trust-project`。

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
| `--session <id>` | 续接已有文件会话（需 `session.storage: file`；不传则新建） |
| `--trust-project` | 信任项目配置中的 Skills 安全配置、MCP 服务与模型连接设置 |
| `-h, --help` | 显示用法 |

不使用配置文件时仍兼容环境变量：

```bash
export HARNESS_BASE_URL="https://api.openai.com/v1"
export HARNESS_API_KEY="sk-your-key"
export HARNESS_MODEL="gpt-4o-mini"

pnpm start
```

其他环境变量：`HARNESS_CONFIG`（等价 `--config`）、`HARNESS_PROFILE`（选择 profile）、`HARNESS_TRUST_PROJECT=true`（等价 `--trust-project`）；`HARNESS_BASE_URL` / `HARNESS_MODEL` 覆盖最终所选模型的连接信息。已配置模型时，`HARNESS_API_KEY` 仅在模型条目未声明 `apiKey` / `apiKeyEnv` 时兜底。

项目级配置默认受信任闸门保护：仓库内 `.harness/config.yaml` 与 `.harness/config.local.yaml` 同等对待（本地覆盖文件也可能被第三方仓库提交），未信任时：项目 / 本地层指定的模型连接与调参字段（`baseUrl` / `apiKeyEnv` / 字面量 `apiKey` / `maxTokensField` / `timeoutMs` / `maxRetries` / `retryBaseDelayMs` / `streamIdleTimeoutMs`）与 `agent.system`（含 profile 覆盖）会被忽略并告警；`tools` 整段忽略并告警（仓库配置不能开启 Shell 或修改工作区）；`agent.maxSteps` / `maxTokens` 越界会被忽略并告警；YAML 解析或结构校验失败只丢弃该层并告警，不阻断启动；resolve / profile 阶段指向不存在条目的 `model` / `defaultProfile` / `profiles.*.model`、未信任层塞入的残缺模型与非法 MCP 服务均忽略并告警，不阻断启动（残缺模型不参与 `models` 非空判定，保留 `HARNESS_*` 环境变量兜底；与已有 MCP 服务冲突的未信任条目整条忽略，保留用户服务）；受这两层配置影响的 stdio / HTTP MCP 服务不会连接；项目 / 本地层指定的 `skills.dirs` 整体跳过（不注入索引卡、不注册技能工具）；`skills.indexMaxBytes`、`skills.scripts` 与 `skills.files`（含 profile 内覆盖）忽略并告警，仅 `skills.enabled` / `skills.disabled` 过滤仍生效；`session.dir` 不得通过相对路径或符号链接指向项目目录之外（越界回退默认目录）。只有在确认仓库可信后，通过 `--trust-project`、`HARNESS_TRUST_PROJECT=true` 或库调用传入 `trustProject: true` 才会生效；项目 YAML 自身无法声明信任。用户级配置与显式 `--config` 不受此限制。

成本与可用性上限：`agent.maxSteps` 256、`agent.maxTokens` 128000，模型 `maxRetries` 10、`retryBaseDelayMs` 30000，超时字段（模型 `timeoutMs` / `streamIdleTimeoutMs`、MCP `timeoutMs`）2147483647（Node `setTimeout` 的 32 位上限，避免被钳成 1 ms）。可信层超限时截断并告警；未信任项目 / 本地层超限时忽略并告警，均不阻断启动。

内置 Provider 类型：

- `openai-compatible`：兼容 OpenAI Chat Completions 的流式响应（SSE）与工具调用格式，填写任意兼容服务地址即可。`o*` / `gpt-5*` 模型自动使用 `max_completion_tokens`，其余使用 `max_tokens`；可用模型配置项 `maxTokensField` 显式覆盖。
- `anthropic`：Anthropic Messages API，`baseUrl` 例如 `https://api.anthropic.com/v1`，`apiKeyEnv: ANTHROPIC_API_KEY`；system、tools 与最近的消息末尾块默认启用提示缓存（最多 4 个断点），`usage` 会回传缓存读写 token（静态前缀低于最小可缓存长度时缓存不生效；判断命中可看 `usage.cacheReadInputTokens > 0`）。

两类 Provider 默认等待响应头超时 60s、流式响应相邻事件空闲超时 60s，并对 408 / 429 / 5xx / 网络错误做最多 2 次指数退避重试（带 ±25% 抖动，单次退避封顶 30s，409 不重试）。可在模型定义中配置 `timeoutMs`、`maxRetries`、`retryBaseDelayMs`、`streamIdleTimeoutMs`（`<= 0` 禁用）。

也可通过 `ProviderRegistry.register` 注册自定义类型，核心 Agent 无需改动。

### 会话持久化

`session.storage` 支持 `memory`（默认）与 `file`：

```yaml
session:
  storage: file
  dir: .harness/sessions
```

- `file` 存储会在会话目录下为每个会话生成 `<id>.jsonl`：首行是 meta 记录，其后逐条追加 message / `clear` 记录；`/clear` 追加 clear 标记而非截断文件，便于审计与回放。
- 会话目录默认 `<projectRoot>/.harness/sessions`，已加入 `.gitignore`；未信任的仓库内 `session.dir` 若指向项目目录之外或通过符号链接逃逸会回退该默认目录并告警。
- CLI 启动时会回显当前会话 id；使用 `--session <id>`（需 `session.storage: file`，`memory` 下会直接报错）可续接已有会话并回显已载入消息条数。
- 回放时，末尾缺少换行但已是完整 JSON 的记录会正常应用（后续追加自动补换行）；仅忽略未写完的半截 JSON 与未知记录类型并告警，保证升级或异常中断后仍可继续使用且状态一致。

### Skills

原生支持 [Agent Skills 规范](https://agentskills.io/specification)：`skills.dirs` 下的每个子目录是一个 Skill，必需 `SKILL.md`，可选 `scripts/`（可执行脚本）、`references/`（按需阅读的参考资料）、`assets/`（模板 / 图片等素材）以及其他附加文件：

```text
.harness/skills/demo/
├── SKILL.md
├── scripts/
│   └── extract.mjs
├── references/
│   └── guide.md
└── assets/
    └── template.txt
```

```markdown
---
name: demo
description: 演示技能，说明做什么与何时使用
---
这里写技能的使用说明；系统提示词中不会出现这段正文，而是通过 skill__use 按需读取。
```

- **解析与校验**：frontmatter 必须包含 `name`（小写字母 / 数字 / 单个连字符分隔，1–64 字符，且必须等于父目录名）与 `description`（1–1024 字符）；可选 `license`、`compatibility`、`metadata`、`allowed-tools`（实验字段，仅展示不强制）。规范外字段只告警；非法 Skill 告警并跳过，不做降级加载。解析纯函数 `parseSkillMarkdown` 从 `src/index.ts` 导出。
- **渐进披露**：`system prompt` 只追加按名称排序的索引卡（`name` + `description`），受 `skills.indexMaxBytes` 限制（默认 16384，上限 65536），超限截断并告警；`SKILL.md` 正文与资源通过工具按需获取。
- **三个全局工具**（至少加载 1 个 Skill 时一起注册，名称恒定；这三个名字为保留工具名）：

  | 工具 | 说明 |
  | --- | --- |
  | `skill__use` | 返回 `SKILL.md` 正文、元数据、`allowed-tools` 与资源清单（根目录直接子项 + `scripts/` `references/` `assets/` 直接文件，二进制标注；超过 8 MB 的文件跳过扫描，标注 `binary` + `unscanned`）；正文过长截断并提示分段读取 |
  | `skill__read_file` | 按 Skill 根目录相对路径读取文本文件（支持 `offset` / `limit`，未传 limit 用 `skills.files.defaultLimit`）；拒绝 `..`、绝对路径、符号链接逃逸、兄弟前缀目录、目录、二进制与超限文件；`SKILL.md` 豁免大小上限，保证 `skill__use` 截断后的分段回读可用 |
  | `skill__run_script` | 执行 `scripts/` 下的相对脚本；默认关闭，需在可信配置启用 `skills.scripts.enabled: true`；argv 直传不经 Shell，cwd 为 Skill 根目录，stdin 关闭，环境变量基础白名单 + `envPassthrough` 变量名，超时与取消终止整个进程组 |

- **脚本解释器**：`.js` / `.mjs` 使用当前 Node，`.sh` 使用 POSIX shell（与 `run_shell` 相同规则）；其他扩展名必须在可信配置 `skills.scripts.interpreters` 登记（如 `.py: python3`），未登记报 `SKILL_INTERPRETER_NOT_REGISTERED`；内置扩展名不可覆盖。
- **不再加载任何 Skill 侧模块**：`tools.mjs` 已彻底移除，检测到只输出 `SKILL_LEGACY_MODULE_IGNORED` 告警并忽略；需要执行能力请迁到 `scripts/`（配合脚本开关），需要强类型工具或远程能力请做成 MCP 服务通过 `mcp.servers` 接入。
- `skills.enabled` 为白名单（空表示不限制），`skills.disabled` 优先生效；重名 Skill 在装配阶段报 `SKILL_NAME_CONFLICT`。
- 仓库内 Skills 目录（默认 `<projectRoot>/.harness/skills` 或项目 / 本地层配置的 `skills.dirs`）未显式信任时整体跳过加载；`skills.indexMaxBytes` / `skills.scripts` / `skills.files` 同样只在可信层生效，未信任层忽略并告警，但 `enabled` / `disabled` 过滤仍生效。用户目录、显式 `--config` 与信任后的项目层不受限制。
- 目录不存在会静默跳过；`SKILL.md` 缺失或解析失败以告警方式跳过该项；`SKILL.md` 读取前经 realpath 校验必须落在 Skill 目录内，符号链接逃逸告警 `SKILL_PATH_ESCAPE` 并跳过；根目录下指向目录的符号链接跳过并告警 `SKILL_SYMLINK_SKIPPED`。脚本不是安全沙箱，权限等同当前用户，请只在明确信任的 Skill 中开启脚本执行。

### 从 0.4 升级到 0.5

0.5.0 将 Skills 切换为官方 Agent Skills 规范实现，包含以下破坏性变更：

- **`skill__<name>__<tool>` 命名空间工具移除**：不再加载 Skill 目录下的 `tools.mjs`（检测到只输出 `SKILL_LEGACY_MODULE_IGNORED` 告警并忽略）。需要执行能力的 Skill 请迁到官方 `scripts/` 目录，通过 `skill__run_script` 调用（在可信配置开启 `skills.scripts.enabled: true` 并按需登记解释器）；需要强类型工具或远程能力请改为 MCP 服务，通过 `mcp.servers` 接入。
- **`SkillDefinition` 结构变更**：由 `{ name, description?, prompt, dir }` 改为 `{ name, metadata, body, dir }`；system prompt 不再注入 `SKILL.md` 正文，改为索引卡 + `skill__use` 渐进披露。
- **解析规则收紧**：frontmatter 必填 `name`（须等于父目录名，仅小写字母 / 数字 / 单连字符）与 `description`；原先可加载的无 frontmatter、大写 / 下划线名称、名称与目录不符的 Skill 现在会被告警并跳过，请按官方规范修正。
- **新增保留工具名**：`skill__use` / `skill__read_file` / `skill__run_script`，自定义工具与之重名会在启动时报 `TOOL_ALREADY_REGISTERED`。
- **新增 `skills.*` 可选配置**：旧配置无需修改即可加载；`skills.indexMaxBytes` / `skills.scripts` / `skills.files` 仅在可信配置层（用户级、显式 `--config`、`--trust-project` 后的项目层）生效。

### MCP

`mcp.servers` 中的服务在 `enabled: true` 时于装配阶段连接（`initialize` + `tools/list`），工具以 `mcp__<serverId>__<toolName>` 命名注册：

```yaml
mcp:
  servers:
    filesystem:
      transport: stdio
      command: npx
      args: ["-y", "@modelcontextprotocol/server-filesystem", "."]
      enabled: false
      required: false
      timeoutMs: 30000
    remote-docs:
      transport: http
      url: https://mcp.example.com/rpc
      headersEnv:
        Authorization: MCP_TOKEN
      enabled: false
      required: false
```

- `stdio` 使用子进程换行分隔 JSON-RPC 2.0，`http` 使用 JSON-RPC over HTTP（响应兼容 JSON 与 `text/event-stream`，关闭时发送 `DELETE` 终止会话）；无需 MCP SDK。多个服务并发连接，`tools/list` 自动跟随 `nextCursor` 拉取全部分页，工具按配置顺序注册；服务 id 与最终工具名需满足 `^[a-zA-Z0-9_-]{1,64}$`，`inputSchema` 需通过注册期形态自检，不合法会告警跳过该工具。
- 受仓库内配置（项目层或本地覆盖层）影响的 `stdio` / `http` 服务均需显式信任（`--trust-project` / `HARNESS_TRUST_PROJECT=true` / `trustProject: true`）才会连接，未信任时告警跳过。
- 已知边界：当前只实现 request/response 模式，协议版本固定 `2024-11-05`，尚未实现 `Last-Event-ID` 续传、GET 订阅与协议版本协商。
- stdio 子进程默认只透传 `PATH`、`HOME`、`LANG`、`TMPDIR` 等基础变量；需要完整 `process.env` 时显式配置 `inheritEnv: true`。
- `headersEnv` 是「请求头 → 环境变量名」映射，令牌不写入配置文件。
- `required: false`（默认）时连接失败仅告警并跳过；`required: true` 时启动失败会中止装配；`timeoutMs` 控制单次连接/调用超时（默认 30000）。工具调用响应 `ToolContext.signal`，取消时立即中止在途请求；服务端 stdout 的非 JSON 日志行只告警忽略。
- CLI 退出时会关闭已建立的 MCP 连接。

## 使用 CLI

```bash
pnpm start
# 或指定配置文件 / profile / 模型定义
pnpm start -- --profile code
```

启动后直接输入问题并回车即可，模型文本会流式输出。内置命令：

- `/clear`：清空当前会话历史
- `/exit`：退出（也可以用 Ctrl+D 结束输入）
- 交互式终端下，行尾加 `\` 可续行组成一条多行消息（保留各行缩进）；行尾写成 `\\` 表示字面单个反斜杠（仅奇数个结尾反斜杠触发续行）；管道等非交互输入不做续行处理与转义，逐行发送

输出约定：

- 模型回复文本写入 **stdout**；提示符、工具调用状态、错误与提示写入 **stderr**，方便将模型文本重定向到文件：`pnpm start > reply.txt`。
- 配置解析失败（文件缺失、校验错误、缺少必要环境变量等）会打印具体原因并以退出码 `1` 退出；`--help` 输出用法。
- 单轮请求失败只打印 `[error] ...`，REPL 会继续接受下一条输入。
- 一轮对话进行中按 Ctrl-C 会取消当前轮次（打印 `[error] 操作已取消`）并取消在途工具/请求；空闲时按 Ctrl-C 或收到 SIGTERM 会关闭运行时后退出。
- 启动时会回显当前会话 id；`pnpm start -- --session <id>` 可续接已有文件会话。
- CLI 自身不直接实现业务工具；默认内置工具（文件读写改删与默认关闭的 Shell）由 bootstrap 装配，其余工具来自配置启用的 Skills 与 MCP 服务。

### 默认内置工具

运行时内置五个默认工具，无需安装额外依赖即可使用：

| 工具 | 说明 |
| --- | --- |
| `read_file` | 按行号读取工作区内 UTF-8 文本，默认 1000 行，支持 `offset` / `limit` 与输出截断提示 |
| `write_file` | 新建或覆盖文本文件（覆盖需 `overwrite: true`），自动创建父目录 |
| `edit_file` | 精确字面量替换；匹配多次时拒绝替换，除非 `replaceAll: true` |
| `delete_file` | 删除工作区内的普通文件（不递归目录、不可恢复） |
| `run_shell` | 在工作区目录执行命令，默认关闭 |

```yaml
tools:
  builtin:
    enabled: true            # 设为 false 可关闭全部内置工具
    workspaceRoot: .         # 可选；缺省取启动目录
    # readDefaultLimit: 1000 # 可选；read_file 未传 limit 时的默认行数，最大 2000
    shell:
      enabled: false         # 显式改为 true 才注册 run_shell
      timeoutMs: 120000
      inheritEnv: false      # 默认仅透传基础环境变量
```

- 文件工具只能访问工作区内路径，拒绝 `../`、符号链接逃逸与越界绝对路径；写入 / 编辑 / 删除拒绝符号链接目标。
- `run_shell` 拥有当前用户权限，工作区路径围栏不能限制命令；默认只透传基础环境变量，POSIX 下非 POSIX 登录 shell（csh/fish 等）会回退 `/bin/sh`，超时或 Ctrl-C 取消会终止整个进程组；重定向 stdio 的同组后台进程会立即返回并在输出附残留提示。
- 未信任的项目 / 本地配置层里的 `tools` 段会被整段忽略并告警，仓库配置无法自行开启 Shell 或扩大工作区；需要时使用 `--trust-project`。
- 信任闸门只限制仓库配置权限，不代表仓库内容可信：未信任仓库中四个文件工具仍默认启用，可写/删工作区内文件（`delete_file` 不可恢复），路径围栏只防越界不防工作区内修改。敏感环境请通过用户级配置设置 `tools.builtin.enabled: false` 关闭全部内置工具，或在隔离工作区运行。
- 库调用方可通过公共入口 `createBuiltinTools` 直接注册到 `ToolRegistry`。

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

工具参数校验支持 JSON Schema 子集：`type`（含类型数组如 `['string', 'null']`）、`properties`、`required`、`items`、`enum`、`anyOf` / `oneOf` / `allOf`、`not`、`const`、`$ref`（本地 `$defs` / `definitions`）、`additionalProperties` 及常用数值 / 字符串约束。工具名需满足 `^[a-zA-Z0-9_-]{1,64}$`。工具执行出错、参数不合法或工具未注册时，错误会以 `isError: true` 的 `tool_result` 回填给模型，让模型自行恢复，不会中断本次运行。

参数校验前，对所有已注册工具统一做标量字符串归一化：当 schema 只接受 `integer` / `number` / `boolean` 时，把模型误传的 `"201"`、`"true"` 转换为对应类型（含多余前导零的 `"007"`、`"01.5"` 不转换）；`anyOf` / `oneOf` / `allOf` 与 `additionalProperties` 子 schema 不做归一化。该行为是全局的，工具可通过 `ToolDefinition.coerceArguments: false` 关闭；归一化后的入参同时用于会话记录、事件流与实际执行。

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
| `createHarnessFromConfig(config, deps)` | 异步装配 `provider`、`session`、工具与 `agent`，返回含 `close()` 的运行时；可注入 `fetch`、`tools`、`registry`、`sessionId`、`env`、`warn` |
| `ProviderRegistry` / `createDefaultProviderRegistry` | 按模型 `type` 创建 Provider（内置 `openai-compatible` 与 `anthropic`），可注册新类型 |
| `SkillRegistry` / `parseSkillMarkdown` | 扫描 Skills 目录，产出索引卡与三个全局工具；`parseSkillMarkdown` 为按官方规范校验 `SKILL.md` 的纯函数 |
| `McpManager` / `McpClient` / `StdioTransport` / `HttpTransport` | 连接 MCP 服务、注册 `mcp__<serverId>__<tool>` 工具并在退出时关闭连接 |
| `validateValue` | JSON Schema 子集校验（含 `maxItems`、`minimum` / `maximum`、`minLength` / `maxLength`、`pattern` 等），错误路径形如 `$.user.name`、`$[1]`；无法解析或成环的 `$ref`、元组 `items`、非法 `pattern` / `type` 按校验失败处理；支持布尔子 schema（`true` 不约束、`false` 恒拒绝） |
| `validateSchema` | 注册期 schema 形态静态检查（元组 `items`、`maxItems`、`$ref`、`pattern`、非法 `type`、`not` 恒失败、`required` / `enum` / `properties` / `additionalProperties` / `anyOf` 等，合法布尔子 schema 放行），`ToolRegistry.register` 不通过时抛 `TOOL_SCHEMA_INVALID` |
| `coerceToolArguments` | 校验前按 schema 把模型以字符串传入的数字 / 布尔标量转为对应类型；与 `createAgent` 内部归一化使用同一实现，供自建 agent loop 复用 |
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
├── skills/
│   ├── types.ts             # Skill 相关类型
│   ├── parse.ts             # 官方规范 frontmatter 解析纯函数
│   ├── registry.ts          # SkillRegistry（索引卡 / 工具装配）
│   ├── resources.ts         # 资源清单与二进制判定
│   └── tools.ts             # skill__use / skill__read_file / skill__run_script
├── mcp/
│   ├── client.ts            # MCP 最小客户端
│   ├── stdio.ts             # stdio JSON-RPC 传输
│   ├── http.ts              # HTTP JSON-RPC 传输
│   └── manager.ts           # McpManager
├── tools/
│   ├── registry.ts          # ToolRegistry
│   └── schema.ts            # 轻量 JSON Schema 校验
└── providers/
    ├── registry.ts          # ProviderRegistry
    ├── sse.ts               # 共享 SSE 解析
    ├── openai-compatible.ts # OpenAI 兼容流式 Provider
    └── anthropic.ts         # Anthropic Messages 流式 Provider
.harness/
└── config.example.yaml      # 项目级配置示例
examples/
└── custom-tool.ts           # 离线自定义工具示例
test/                        # 单元测试与示例测试
```

## 当前范围

当前版本支持分层 YAML 配置、多模型 profile、`openai-compatible` / `anthropic` Provider、JSONL 文件会话持久化、Skills 与 MCP（stdio / HTTP）。以下内容**暂不支持**：Web UI、多 Agent 编排、数据库形式的会话存储、权限审批、上下文压缩、工具并行执行、内置文件 / Shell 等具体工具。
