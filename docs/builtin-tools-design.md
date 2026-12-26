# 默认工具模块设计方案（方案一：进程内最小内置工具集）

> 状态：已选定，待实施 ｜ 适用范围：内置工具模块、配置体系、运行时装配、文档约定

## 1. 背景与目标

当前运行时已经具备工具注册表、JSON Schema 参数校验、Agent 事件循环、顺序工具执行、错误回填、取消传播与会话持久化，但核心库不包含任何具体工具，用户需要通过自定义工具、Skills 的 `tools.mjs` 或 MCP 才能让模型读写文件、执行命令。

本方案选型为「进程内最小内置工具集」：由运行时进程直接实现五个默认工具，零新增依赖、不改变 Agent loop 协议，以最小改动补齐基础文件与 Shell 能力。

### 1.1 设计目标

| 目标 | 说明 |
| --- | --- |
| 五个默认工具 | 提供 `read_file`、`write_file`、`edit_file`、`delete_file`、`run_shell` |
| 零新增依赖 | 仅使用 Node 内置模块，不引入 execa、zod、ripgrep、回收站库等 |
| 核心协议零改动 | 不修改 `ToolContext`、`AgentEvent`、`ToolResult` 与 Agent loop |
| 工作区路径围栏 | 文件工具只能操作工作区根目录内的路径，防路径穿越与符号链接逃逸 |
| 输出受控 | 读取、Shell 输出均有字节与行数上限，避免上下文膨胀 |
| 可配置、可关闭 | 通过 `tools.builtin` 配置段控制启用范围、工作区根目录与 Shell 参数 |
| 信任闸门一致 | 未信任的项目、本地配置层不能修改工具配置或扩大工作区 |
| 库与 CLI 均可使用 | 通过公共入口导出 `createBuiltinTools` 供库调用方直接装配 |

### 1.2 非目标

以下能力明确不在本期范围，不为其预留抽象：

- 审批交互、策略引擎、审计日志、软删除回收站；
- OS 沙箱、容器执行、远程执行；
- 二进制文件读写、图片或 PDF 解析；
- 目录递归删除、文件搜索、按正则批量替换；
- 工具并行执行、Shell 输出流式事件；
- 上下文压缩、工具结果自动摘要；
- 通过 profile 覆盖 `tools` 配置（首版仅支持顶层配置）。

### 1.3 关键决策

| 决策维度 | 决策 | 理由 |
| --- | --- | --- |
| 执行位置 | 运行时进程内直接调用 Node API | 结构最简单、调用开销最低、打包与调试链路最短 |
| 默认启用范围 | 四个文件工具默认启用；`run_shell` 默认关闭 | 文件工具风险可控；Shell 拥有当前用户全部权限，必须显式开启 |
| 工作区根目录 | 配置优先，其次 `deps.cwd ?? process.cwd()` | 与 CLI 启动目录、会话元数据 `cwd` 语义一致 |
| 写文件 | 临时文件 + `rename` 原子替换 | 降低写入中断导致文件损坏的概率 |
| 编辑方式 | 字面量精确替换，多数匹配默认报错 | 不依赖行号，对前序编辑不敏感，schema 简单 |
| 删除方式 | `unlink`，仅普通文件 | 不引入隐藏回收目录与清理策略，行为直观；不可恢复列为已知缺口 |
| 失败表达 | 工具内抛 `HarnessError` | 复用 Agent 现有 `isError` 回填与取消语义，核心零改动 |
| 工具冲突 | 启动期直接失败并提示 | 避免内置工具静默覆盖用户工具或 Skill 工具 |
| 安全边界 | 路径围栏 + Shell 默认关闭 + 最小环境变量 | 明确不把路径围栏当作 Shell 沙箱；不制造虚假安全感 |

## 2. 总体架构

### 2.1 设计原则

1. **工具只做一件事**：每个工具只负责自身业务语义，路径围栏、原子写等共享能力用少量内部函数复用，不引入通用框架。
2. **安全检查集中在边界**：所有文件工具先经过统一的 `resolveWorkspacePath`，不允许各工具自行拼接路径。
3. **失败即抛错**：所有可预期失败统一抛 `HarnessError`，由 Agent 转换为 `isError: true` 的工具结果；取消时抛 `AbortError`。
4. **配置与运行时分离**：`config` 模块只产出只读的 `ResolvedToolsConfig`，不读文件系统、不创建工具；工具创建发生在 `bootstrap`。
5. **不为假设需求预留扩展点**：不提前定义审批回调、执行后端接口或多传输层抽象。

### 2.2 模块与依赖

```mermaid
flowchart TB
  subgraph Config["配置模块"]
    TYPES["config/types.ts<br/>ToolsConfig / ResolvedToolsConfig"]
    NORM["normalize.ts<br/>类型校验 + 路径解析"]
    VALID["validate.ts<br/>默认值 + 上限截断 + 信任剥离"]
  end

  subgraph Builtin["src/tools/builtin/"]
    WS["workspace.ts<br/>工作区根目录与路径围栏"]
    FS["fs-tools.ts<br/>read / write / edit / delete"]
    SH["shell.ts<br/>run_shell"]
    IDX["index.ts<br/>createBuiltinTools"]
  end

  subgraph Runtime["运行时"]
    BOOT["runtime/bootstrap.ts<br/>Composition Root"]
    REG["ToolRegistry"]
    AG["Agent Runtime"]
  end

  TYPES --> NORM --> VALID
  VALID --> BOOT
  BOOT --> IDX
  WS --> FS
  WS --> SH
  FS --> IDX
  SH --> IDX
  IDX --> REG
  REG --> AG
```

依赖方向符合现有约定：`tools/builtin` 只依赖 `node:*`、`types.ts`、`errors.ts`，不依赖 `agent`、`config`、`providers`；`bootstrap` 负责把配置转换为工具选项。

### 2.3 注册与调用链路

```text
createHarnessFromConfig(config, deps)
  → 解析工作区根目录（配置 > deps.cwd > process.cwd()）并 realpath
  → 若 config.tools.builtin.enabled：
       createBuiltinTools(options) 生成 ToolDefinition[]
       逐个 register 进 ToolRegistry
       （shell.enabled 为 false 时不生成 run_shell）
  → 注册 Skills 工具 → 注册 MCP 工具（保持现有顺序）
  → createAgent({ tools, ... })
```

调用阶段沿用现有流程：

```text
模型返回 tool_use
  → Agent 用 inputSchema 校验参数
  → tool.execute(input, { sessionId, callId, signal })
  → 工具返回字符串或小对象（由 Agent stringify）
  → 工具抛错则转为 isError: true 的 tool_result
  → signal 取消时工具抛 AbortError，由 Agent 按取消处理
```

### 2.4 公共 API 与内部模块

新增公共导出（`src/index.ts` 仅重导出）：

```ts
// 工具工厂：供不使用 bootstrap 的库调用方直接装配
export { createBuiltinTools } from './tools/builtin/index.ts';
export type { BuiltinToolsOptions, BuiltinShellOptions } from './tools/builtin/index.ts';

// 配置类型
export type {
  ResolvedToolsConfig,
  ResolvedBuiltinToolsConfig,
  ResolvedShellToolsConfig,
} from './config/index.ts';
```

`createBuiltinTools(options)` 为异步函数，启动时完成工作区根目录的 `realpath` 与目录校验，返回 `ToolDefinition[]`。`registerBuiltinTools` 仅作为内部辅助，不导出。

## 3. 工具契约

### 3.1 通用约定

- **名称固定**：`read_file`、`write_file`、`edit_file`、`delete_file`、`run_shell`，全部符合 `^[a-zA-Z0-9_-]{1,64}$`。
- **输入 schema**：使用现有校验器支持的 JSON Schema 子集，顶层使用 `additionalProperties: false` 拒绝多余字段。
- **路径参数**：统一为 `path: string`；相对路径基于工作区根目录解析，绝对路径必须落在工作区内。
- **入参归一化**：校验前由 Agent 按 `inputSchema` 把模型以字符串传入的数字 / 布尔标量转成对应类型（跳过含多余前导零的值，仅处理带明确 `type` 的标量及 `properties` / `items` / `$ref`）；归一化后的入参同时写入会话与事件，工具可通过 `coerceArguments: false` 关闭。
- **输出类型**：`read_file` 与 `run_shell` 返回字符串；其余工具返回小对象，由 Agent `JSON.stringify` 后回填。
- **错误消息**：面向模型使用简洁英文，包含可操作上下文（路径、原因、建议），不回显文件正文与敏感环境变量。
- **错误码**：

| 错误码 | 触发场景 |
| --- | --- |
| `TOOL_WORKSPACE_INVALID` | 工作区根目录不存在、不是目录或无法解析真实路径 |
| `TOOL_PATH_INVALID` | 路径参数为空、含 NUL 或非法格式 |
| `TOOL_PATH_OUTSIDE_WORKSPACE` | 解析后路径越出工作区 |
| `TOOL_NOT_FOUND` | 文件或目录不存在 |
| `TOOL_NOT_FILE` | 目标是目录、符号链接（写/编辑/删除）或非普通文件 |
| `TOOL_NOT_DIRECTORY` | Shell 的 `cwd` 不是目录 |
| `TOOL_ALREADY_EXISTS` | `write_file` 目标已存在且未允许覆盖 |
| `TOOL_BINARY_FILE` | 读取或编辑遇到二进制文件 |
| `TOOL_FILE_TOO_LARGE` | 编辑文件超过内存上限 |
| `TOOL_OFFSET_OUT_OF_RANGE` | `read_file` 的 `offset` 超过文件行数 |
| `TOOL_EDIT_NOT_FOUND` | `edit_file` 未找到 `oldString` |
| `TOOL_EDIT_NOT_UNIQUE` | `oldString` 多次匹配且未启用 `replaceAll` |
| `TOOL_SHELL_FAILED` | Shell 非零退出或启动失败 |
| `TOOL_SHELL_TIMEOUT` | Shell 执行超时 |
| `TOOL_OPERATION_FAILED` | 其他文件系统错误（权限不足等），保留原始 `cause` |

### 3.2 `read_file`

**输入 schema**：

```json
{
  "type": "object",
  "properties": {
    "path": { "type": "string", "minLength": 1 },
    "offset": { "type": "integer", "minimum": 1 },
    "limit": { "type": "integer", "minimum": 1, "maximum": 2000 }
  },
  "required": ["path"],
  "additionalProperties": false
}
```

**行为**：

1. 路径围栏解析后确认目标是普通文件（读取允许指向工作区内的符号链接，其真实目标必须仍在工作区内）。
2. 按块读取并在每个已读块中检查 NUL：包含 NUL 视为二进制，直接报 `TOOL_BINARY_FILE`（与 `edit_file` 的 NUL 检查口径对已读取的块一致，不再只嗅探开头 8 KiB；因行数或字节预算提前停止时，停止点之后未读到的部分不检查）。
3. 按块读取并用流式 UTF-8 解码器解码；遇到非法 UTF-8 序列同样报 `TOOL_BINARY_FILE`，不静默替换。
4. 从 `offset` 行开始输出，未传 `limit` 时默认读 1000 行（由 `tools.builtin.readDefaultLimit` 配置，默认 1000、上限 2000）；每行格式为 6 位右对齐行号 + 制表符 + 内容。
5. 累计输出达到 `maxReadBytes`（默认 256 KiB）或已读取 `limit` 行时停止，不把整个大文件载入内存。若因行数限制或字节限制提前结束，在末尾追加一行：
   `[truncated: showing lines 1-1000; next offset=1001]`；后续行因预算不足未展示时给出 `[truncated: output limit reached; next offset=N]`；首行本身超长被截断时给出 `[truncated: line N exceeds output limit; remainder of this line omitted and cannot be read via offset; next offset=N+1 if the file has more lines]`，明确行内剩余内容无法通过行式 offset 续读。
6. 空文件在默认 `offset: 1` 时返回空串（便于 `write_file` 写入空内容后读回确认）；`offset` 超过总行数（含空文件传 `offset > 1`）时报 `TOOL_OFFSET_OUT_OF_RANGE`，错误消息给出文件总行数（流式读到文件尾即可）。

**示例输出**：

```text
     1	import { readFile } from 'node:fs/promises';
     2	
     3	export async function loadConfig(path: string) {
[truncated: showing lines 1-3; next offset=4]
```

### 3.3 `write_file`

**输入 schema**：

```json
{
  "type": "object",
  "properties": {
    "path": { "type": "string", "minLength": 1 },
    "content": { "type": "string" },
    "overwrite": { "type": "boolean" }
  },
  "required": ["path", "content"],
  "additionalProperties": false
}
```

**行为**：

1. 路径围栏解析；若目标已存在：目录、符号链接或其他非普通文件直接报错；`overwrite !== true` 时报 `TOOL_ALREADY_EXISTS`，提示显式设置 `overwrite: true`。
2. 自动创建缺失的父目录（`mkdir(..., { recursive: true })`）；创建前确认最近存在祖先的真实路径在工作区内。
3. 内容按 UTF-8 编码；内容包含 NUL 时报 `TOOL_BINARY_FILE`（本期仅支持文本文件）。
4. 原子写入：在目标同目录创建唯一临时文件（`wx` 标志），写入完成后如目标已存在则沿用原权限位，再 `rename` 覆盖目标；任一步失败都在 `finally` 中清理临时文件。
5. 返回结果：

```json
{ "path": "src/app.ts", "bytes": 128, "lines": 6, "created": false }
```

`path` 为相对工作区的规范化路径，不回显正文。

### 3.4 `edit_file`

**输入 schema**：

```json
{
  "type": "object",
  "properties": {
    "path": { "type": "string", "minLength": 1 },
    "oldString": { "type": "string", "minLength": 1 },
    "newString": { "type": "string" },
    "replaceAll": { "type": "boolean" }
  },
  "required": ["path", "oldString", "newString"],
  "additionalProperties": false
}
```

**行为**：

1. 路径围栏解析；必须是普通文件，不能是符号链接、目录；文件大小默认上限 2 MiB，超过报 `TOOL_FILE_TOO_LARGE` 并提示改用 `write_file` 或 `run_shell`。
2. 按 UTF-8 严格解码，检测 NUL 与非法编码，二进制报 `TOOL_BINARY_FILE`。
3. 在原始文本上做非重叠字面量匹配：
   - 0 次匹配：报 `TOOL_EDIT_NOT_FOUND`，提示先调用 `read_file` 核对原文；
   - 多次匹配且 `replaceAll !== true`：报 `TOOL_EDIT_NOT_UNIQUE`，消息中包含匹配次数与前 5 个匹配行号，提示扩大上下文或设置 `replaceAll: true`；
   - 只有 1 次匹配或 `replaceAll: true` 时执行替换。
4. 原样保留原有换行符（CRLF / LF）与 BOM，不做换行归一化。
5. 使用与 `write_file` 相同的原子写函数落盘。
6. 返回结果：

```json
{
  "path": "src/app.ts",
  "replacements": 1,
  "lines": [12],
  "diff": "- const timeout = 1000;\n+ const timeout = 5000;"
}
```

`diff` 只包含变更行的简短摘要：最多 20 行、单行原文最多保留约 240 个字符（首尾保留、中间标注省略数，UTF-16 代理对不拆分）、总大小不超过 4 KiB；同一行多次命中只输出一次；超出任一上限时追加 `[diff truncated]`。

### 3.5 `delete_file`

**输入 schema**：

```json
{
  "type": "object",
  "properties": {
    "path": { "type": "string", "minLength": 1 }
  },
  "required": ["path"],
  "additionalProperties": false
}
```

**行为**：

1. 路径围栏解析；`lstat` 确认目标是普通文件，符号链接、目录、设备文件均报 `TOOL_NOT_FILE`；不允许删除工作区根目录。
2. 文件不存在时报 `TOOL_NOT_FOUND`，不做幂等成功。
3. 调用 `unlink`，返回 `{ "path": "tmp/old.log", "deleted": true }`。

### 3.6 `run_shell`

**输入 schema**：

```json
{
  "type": "object",
  "properties": {
    "command": { "type": "string", "minLength": 1, "maxLength": 8192 },
    "cwd": { "type": "string", "minLength": 1 },
    "timeoutMs": { "type": "integer", "minimum": 1 }
  },
  "required": ["command"],
  "additionalProperties": false
}
```

**行为**：

1. 工具是否注册由配置 `tools.builtin.shell.enabled` 决定，默认关闭；关闭时模型看不到该工具。
2. `cwd` 经路径围栏解析并确认是目录，默认工作区根目录；`timeoutMs` 为本次请求上限，实际超时取 `min(输入 timeoutMs ?? 配置 timeoutMs, 配置 timeoutMs)`。
3. 使用显式 Shell 执行，不经过 `shell: true`：
   - POSIX：若 `SHELL` 为已知 POSIX shell（`sh` / `bash` / `zsh` / `dash` / `ksh` / `mksh` / `ash`）则采用，否则回退 `/bin/sh -c <command>`，避免登录 shell 为 csh / fish 时模型生成的 POSIX 命令失败；
   - Windows：`cmd.exe /d /s /c <command>`。
4. 环境变量默认只透传白名单（`PATH`、`HOME`、`USER`、`LOGNAME`、`SHELL`、`LANG`、`LC_*`、`TERM`、`TMPDIR` 等；Windows 补充 `SystemRoot`、`PATHEXT`、`COMSPEC`、`USERPROFILE`、`TEMP` 等），避免 `HARNESS_API_KEY` 等模型凭据泄露给命令；配置 `inheritEnv: true` 时才继承完整 `process.env`，文档需明确风险。
5. 进程组与终止：
   - POSIX 使用 `detached: true` 建立新进程组，超时或取消时先 `kill(-pid, 'SIGTERM')`，2 秒宽限后 `kill(-pid, 'SIGKILL')`；
   - Windows 使用 `taskkill /pid <pid> /T /F`，失败再调用 `child.kill()`；
   - 正常完成等待 `close` 以收齐输出；主进程 `exit` 后检测进程组：POSIX 下若同组仍有存活后台进程，则保留超时计时器继续等待 `close`（后台结束后收齐输出，过长则超时终止整个进程组），避免静默截断同组后台输出或留下孤儿进程；
   - 若同组后台进程自行关闭或重定向 stdio 导致 `close` 提前触发，工具按主进程退出码返回，并在输出追加 `note: process group still has running process(es); they were not waited for or terminated`；这类进程不会被等待或终止；Windows 不支持 POSIX 进程组检测，不输出该 note；
   - 仅当进程组已无存活成员但 stdout/stderr 仍被逃逸后代持有（或 Windows 无法检测时），给 stdio 短暂排空窗口（200 ms），到期仍未 `close` 时主动销毁管道、在输出追加 `note: output pipes remained open after process exit; remaining output was discarded` 并结算；
   - 超时或取消在 `SIGKILL` 宽限后再设 500 ms 最终硬截止（纯防御分支）：到期仍未结算则销毁管道、补齐同样的输出丢弃 note 并按已捕获输出 reject，确保工具调用不会无限等待。
6. 输出采集：stdout 与 stderr 分别保留头部与尾部，合计上限为 `maxOutputBytes`（默认 128 KiB），超出部分记录省略字节数并插入截断标记；不向模型流式发送中间输出。
7. 返回格式（成功，退出码 0）：

```text
exit_code: 0
stdout:
<内容或 (empty)>
stderr:
<内容或 (empty)>
```

8. 失败语义：
   - 非零退出：抛 `TOOL_SHELL_FAILED`，消息包含退出码/信号与截断后的 stdout、stderr；
   - 超时：抛 `TOOL_SHELL_TIMEOUT`，消息包含超时毫秒数与已捕获输出；
   - 取消：终止进程组后抛 `AbortError`（不包装为 `HarnessError`），由 Agent 按取消处理；
   - 启动失败（Shell 不可执行等）：抛 `TOOL_SHELL_FAILED`。
9. 不提供交互式 stdin（`stdio[0] = 'ignore'`），命令需要输入时由模型使用重定向或参数。

## 4. 路径安全与工作区

### 4.1 工作区根目录解析

- 配置 `tools.builtin.workspaceRoot` 存在时：在配置归一化阶段按现有 `resolveConfigPath` 规则（相对该配置层 `root`，支持 `~`）转为绝对路径；`bootstrap` 使用时做 `realpath` 与目录校验。
- 未配置时：`bootstrap` 取 `deps.cwd ?? process.cwd()`；库调用方直接调用 `createBuiltinTools` 时必须显式传入 `workspaceRoot`。
- 校验失败（不存在、非目录、`realpath` 失败）抛 `TOOL_WORKSPACE_INVALID`，启动失败，不静默回退到其他目录。

### 4.2 路径围栏算法

`resolveWorkspacePath(rootReal, inputPath)` 统一处理所有文件工具与 Shell 的 `cwd`：

1. 拒绝空字符串、包含 NUL、长度超过系统限制的路径。
2. 相对路径以 `rootReal` 为基准 `path.resolve`；绝对路径直接使用。
3. 目标已存在（`lstat` 成功）时，对目标做 `realpath` 得到真实路径；目标不存在（写新文件）时，向上找到最近存在的祖先并对其 `realpath`，再拼接剩余相对段（剩余段中不允许 `..`）。
4. 用 `path.relative(rootReal, candidate)` 判断是否越界：结果为空串、不以 `..` 开头、不是绝对路径才算工作区内的路径。禁止字符串前缀比较，避免 `/work/app-evil` 被误判为 `/work/app` 内。
5. 后续工具执行前对最终目标做类型校验，降低检查与使用之间的窗口影响。

### 4.3 符号链接策略

| 操作 | 目标自身是符号链接 | 父目录含符号链接 |
| --- | --- | --- |
| 读取 | 允许，但 `realpath` 后必须在工作区内 | 以真实路径判断，必须在工作区内 |
| 写入 / 编辑 / 删除 | 拒绝（`lstat.isSymbolicLink()` 报 `TOOL_NOT_FILE`） | 要求解析后的父目录真实路径在工作区内 |

`write_file` 新建文件时若目标路径的最终父目录真实路径越界则拒绝；创建父目录后再次校验目标路径位于工作区内。

### 4.4 已知边界

- 真实路径校验与后续打开/重命名之间仍存在 TOCTOU 窗口；本方案面向单用户本地环境，不承诺抵御恶意并发替换。
- Windows 盘符、大小写不敏感、保留文件名等差异首版仅做条件分支与基础测试，主要验收平台为 macOS / Linux。
- 路径围栏只约束文件工具；`run_shell` 允许任意命令，不能靠路径规则限制，因此默认关闭。
- 通过 `setsid` / 守护化等方式逃出进程组的后代进程无法仅靠进程组信号可靠杀死；实现保证超时、取消与正常结算不会因子进程持有管道而永久挂起，但这类后代可能残留，其退出后继续输出的内容会在 200 ms 排空窗口后丢弃并附 note 提示，后续如需强约束需引入 OS 沙箱或 cgroups。
- 普通同组后台进程（`{ ... } &` 等）不属于逃逸后代：保持 stdout/stderr 打开时其输出会被继续等待至结束或超时，不会被固定排空窗口截断；若其自行关闭/重定向 stdio，工具会立即返回并在输出附 note 提示进程组仍有存活进程，不会等待或终止它们；Windows 不支持 POSIX 进程组检测，沿用排空窗口策略且不输出残留 note。
- `process.kill(-pid, 0)` 无法区分僵尸进程：理论上同组后台进程刚退出、尚未被 init 回收的极短窗口可能误报残留 note；实测已结束的后台命令未触发，仅作为已知边界记录，不引入额外探测。

## 5. 配置设计

### 5.1 YAML Schema 与默认值

```yaml
tools:
  builtin:
    enabled: true            # 默认 true；false 时不注册任何内置工具
    workspaceRoot: .         # 可选；缺省取 deps.cwd ?? process.cwd()
    maxReadBytes: 262144     # 可选；默认 256 KiB，上限 4 MiB
    readDefaultLimit: 1000   # 可选；read_file 默认读取行数，上限 2000
    maxOutputBytes: 131072   # 可选；默认 128 KiB，上限 1 MiB
    shell:
      enabled: false         # 默认 false；显式开启后才注册 run_shell
      timeoutMs: 120000      # 默认 120 秒，上限 600 秒
      inheritEnv: false      # 默认 false，仅透传基础环境变量
```

解析结果类型：

```ts
export interface ToolsConfig {
  builtin?: {
    enabled?: boolean;
    workspaceRoot?: string;
    maxReadBytes?: number;
    readDefaultLimit?: number;
    maxOutputBytes?: number;
    shell?: {
      enabled?: boolean;
      timeoutMs?: number;
      inheritEnv?: boolean;
    };
  };
}

export interface ResolvedToolsConfig {
  builtin: {
    enabled: boolean;
    workspaceRoot?: string; // 已解析的绝对路径
    maxReadBytes: number;
    readDefaultLimit: number;
    maxOutputBytes: number;
    shell: {
      enabled: boolean;
      timeoutMs: number;
      inheritEnv: boolean;
    };
  };
}
```

默认值：`enabled: true`、`maxReadBytes: 262144`、`readDefaultLimit: 1000`、`maxOutputBytes: 131072`、`shell.enabled: false`、`shell.timeoutMs: 120000`、`shell.inheritEnv: false`。

### 5.2 配置模块改动

| 模块 | 改动 |
| --- | --- |
| `config/types.ts` | 新增 `ToolsConfig`、`ShellToolsConfig`、`ResolvedToolsConfig` 等类型；`NormalizedConfig`、`ResolvedConfig` 增加 `tools` 字段 |
| `config/normalize.ts` | 顶层允许 `tools`；新增字段白名单与 JSON Schema 校验；`workspaceRoot` 用 `resolveConfigPath` 转为绝对路径；数值字段要求正整数 |
| `config/merge.ts` | 无需特殊逻辑，按普通对象深合并；不涉及数组 |
| `config/validate.ts` | 新增 `resolveTools()` 补齐默认值并冻结；新增上限截断/忽略逻辑；未信任层剥离 `tools` |
| `config/index.ts` | 导出新类型；未信任层处理中记录 `tools` 被忽略并告警 |
| `config/profile.ts` | 不增加 `tools` 覆盖；`PROFILE_KEYS` 保持不变，profile 中写 `tools` 按未知配置项报错 |

### 5.3 信任闸门

- 未信任的项目层与本地覆盖层（`isProjectControlledLayer` 为真且 `trustProject` 为假）：
  - 整段 `tools` 配置忽略并删除，告警 `CONFIG_UNTRUSTED_PROJECT_IGNORED`，字段路径为 `tools`；
  - 与 `agent.system` 的处理方式一致：先归一化，再由 `stripUntrustedLayerFields` 在合并前剥离，保证仓库内容不能让配置结构错误阻断启动；
  - 未信任层试图开启 Shell、修改 `workspaceRoot`、放宽上限均不会生效；
  - 信任闸门仅约束配置权限，不改变文件工具的默认可用性：未信任仓库下四个文件工具仍默认启用，可写/删工作区内文件（`delete_file` 不可恢复）；敏感环境通过用户级配置 `tools.builtin.enabled: false` 关闭全部内置工具或在隔离工作区运行。
- 可信层（用户级、显式 `--config`、受信任的项目/本地层）：
  - 数值超上限时截断到上限并告警 `CONFIG_VALUE_CLAMPED`；
  - `workspaceRoot` 允许指向项目外路径（由用户显式配置决定）。
- `--trust-project`、`HARNESS_TRUST_PROJECT=true`、`LoadHarnessConfigOptions.trustProject` 继续沿用现有入口。

### 5.4 上限与截断

| 字段 | 默认 | 上限 | 超限处理（可信层） |
| --- | --- | --- | --- |
| `maxReadBytes` | 262144 | 4194304 | 截断并告警 |
| `readDefaultLimit` | 1000 | 2000 | 截断并告警 |
| `maxOutputBytes` | 131072 | 1048576 | 截断并告警 |
| `shell.timeoutMs` | 120000 | 600000 | 截断并告警 |

- 所有数值字段必须为正整数（`>= 1`），否则归一化阶段报 `CONFIG_VALIDATION_ERROR`。
- 模型传入的 `run_shell.timeoutMs` 同样受配置上限约束（取较小值），不写配置警告。
- `read_file.limit` 由输入 schema 约束上限 2000 行；未传 `limit` 时的默认行数由 `readDefaultLimit` 配置（上限 2000）。

## 6. 运行时集成

### 6.1 `bootstrap` 装配

在 `createHarnessFromConfig` 中：

1. 用 `config.tools.builtin.workspaceRoot ?? deps.cwd ?? process.cwd()` 解析工作区；`deps.cwd` 默认值保持与 `createSession` 元数据一致。
2. 若 `config.tools.builtin.enabled` 为 true，调用 `createBuiltinTools(...)` 生成工具并注册进 `tools` 注册表。
3. 注册前检查冲突：若 `tools.get(name)` 已存在，抛 `HarnessError`，消息提示「内置工具 X 与已注册工具同名，可通过 `tools.builtin.enabled: false` 禁用内置工具」。
4. 之后维持现有 Skills、MCP 加载顺序与冲突行为；原 `existingToolNames` 逻辑继续生效（MCP 与已有工具同名时跳过）。
5. `close()` 无需新增资源清理；内置工具不持有常驻子进程或文件句柄。

### 6.2 对现有模块的影响

| 模块 | 是否需要改动 | 说明 |
| --- | --- | --- |
| `types.ts` | 否 | 复用 `ToolDefinition`、`ToolContext`、`JsonSchema` |
| `agent.ts` | 否 | 已支持参数校验、错误回填、取消传播 |
| `tools/registry.ts` / `tools/schema.ts` | 否 | 现有注册与 JSON Schema 校验足够 |
| `session/` | 否 | 工具调用与结果照常写入会话（含 FileSession） |
| `cli.ts` | 否 | 配置告警已由 CLI 统一输出；无需新增参数 |
| `runtime/bootstrap.ts` | 是 | 解析工具选项、注册内置工具、冲突检查 |
| `config/*`、`index.ts` | 是 | 新增配置段、默认值、信任剥离与公共导出 |
| `package.json` | 否 | 不新增依赖，不新增脚本或 bin |

### 6.3 工具描述与提示词

- 工具 `description` 用简洁英文说明用途、默认限制与注意事项（例如「`run_shell` 在工作区目录执行命令；默认不含环境变量密钥；命令失败返回错误结果」）。
- 描述中不暴露实现细节（如错误码、内部函数名），但明确文本文件限制与覆盖要求，降低模型误用。
- 五个工具名的固定名称与字段名视为公共契约，变更需同步更新测试、示例与 `AGENT.md`。

### 6.4 文档与约定同步

选择本方案意味着修改现有架构约定，实施时必须同步更新：

- `AGENT.md` 第 4 节：目录结构加入 `src/tools/builtin/`；将「核心库不包含任何具体业务工具」调整为「核心库内置一组默认工具，可通过配置关闭；其余业务工具仍通过扩展机制接入」；补充 `tools.builtin` 配置与信任规则。
- `AGENT.md` 第 7 节扩展点：说明默认工具与自定义工具、Skills、MCP 的注册顺序与同名冲突策略。
- `AGENT.md` 第 9 节非目标：移除「内置文件 / Shell 工具」，保留审批、沙箱、回收站等非目标。
- `.harness/config.example.yaml` 与 `README.md`：补充 `tools.builtin` 配置示例、默认关闭 Shell 的说明与信任闸门提示。
- `docs/config-design.md`：补充 `tools` 配置段说明（或标注以本文档为准）。

## 7. 测试策略

所有测试离线运行，不访问真实网络与真实模型；文件测试使用 `os.tmpdir()` 下 `mkdtemp` 创建的临时目录并在结束后清理。

### 7.1 单元测试

| 测试文件 | 覆盖内容 |
| --- | --- |
| `test/tools/builtin/workspace.test.ts` | 相对/绝对路径解析；`../` 穿越；兄弟前缀目录；绝对路径越界；工作区内符号链接读取；工作区外符号链接拒绝；新建文件经符号链接父目录逃逸；`lstat` 拒绝写/删符号链接；根目录为文件时报 `TOOL_WORKSPACE_INVALID` |
| `test/tools/builtin/fs-tools.test.ts` | `read_file` 行号、offset/limit、字节截断与 next offset、offset 越界、空文件、二进制 NUL（含 8 KiB 之后与 `edit_file` 判定一致）/非法 UTF-8、目录；`write_file` 创建父目录、未覆盖拒绝、覆盖成功、保留权限、内容字节与行数、NUL 拒绝；`edit_file` 唯一替换、未命中、歧义（含行号）、`replaceAll`、CRLF/BOM 保留、大文件拒绝、diff 截断；`delete_file` 成功、不存在、目录、符号链接 |
| `test/tools/builtin/shell.test.ts` | 退出码 0 与输出格式；非零退出抛 `TOOL_SHELL_FAILED` 且含 stdout/stderr；超时终止并抛 `TOOL_SHELL_TIMEOUT`；`AbortSignal` 取消终止进程组并抛 `AbortError`；`cwd` 围栏与不存在；环境变量白名单不含 `HARNESS_API_KEY`；`inheritEnv: true`；输出截断保留头尾且 UTF-8 边界不产生替换字符；同组后台输出等待、同组后台超时清理、重定向 stdio 后台残留提示；非 POSIX `SHELL` 回退 `/bin/sh`；输入 `timeoutMs` 被配置上限钳制 |
| `test/config/tools.test.ts` | `tools` 段归一化与类型错误；默认值；`workspaceRoot` 相对解析与 `~` 展开；合并与 profile 不允许 `tools`；上限截断告警；未信任项目/本地层 `tools` 整段忽略并告警；受信任层与 `--config` 生效 |

Shell 测试只使用本地命令（如 `node -e`、`printf`、`sleep`），不联网；进程组终止测试通过标记文件或子进程存活检查确认没有残留进程，设置足够短的超时避免测试卡住。

### 7.2 集成测试

`test/tools/builtin/integration.test.ts`：

- 用 `createHarnessFromConfig` + fake Provider 验证默认装配：四个文件工具被注册、`run_shell` 未注册。
- 开启 `shell.enabled` 后 `run_shell` 注册且可执行。
- 通过 fake Provider 返回 `tool_use`，验证 `write_file → read_file → edit_file → delete_file` 全链路结果回填与会话记录。
- 工具报错（路径越界、编辑歧义、Shell 非零退出）回填为 `isError: true`，会话中 `tool_use` 与 `tool_result` 成对。
- 取消场景：Agent 运行中触发 `AbortSignal`，Shell 被终止且 `run()` 抛出 `AbortError`。
- 用户注入的 `deps.tools` 与内置工具同名时启动失败，提示关闭内置工具。

### 7.3 回归验证

- 现有 `pnpm test` 全部通过，不修改既有测试的预期行为。
- `pnpm typecheck`、`pnpm build` 通过。
- 人工冒烟：在临时工作区启动 CLI，确认文件工具可读写、`run_shell` 默认不可用；在用户配置中开启后可用；在未信任仓库配置中写 `tools.builtin.shell.enabled: true` 时出现告警且不生效。

## 8. 实施方案

### 8.1 阶段总览

| 阶段 | 内容 | 主要产出 | 依赖 |
| --- | --- | --- | --- |
| 阶段 0 | 契约冻结与类型定义 | 工具选项与结果结构、错误码表、配置类型 | 无 |
| 阶段 1 | 工作区路径守卫 | `workspace.ts` 与单测 | 阶段 0 |
| 阶段 2 | 四个文件工具 | `fs-tools.ts` 与单测 | 阶段 1 |
| 阶段 3 | Shell 工具 | `shell.ts` 与单测 | 阶段 1 |
| 阶段 4 | 配置段与信任闸门 | `config/*` 改动与配置测试 | 阶段 0 |
| 阶段 5 | 装配与公共导出 | `bootstrap.ts`、`index.ts`、集成测试 | 阶段 2、3、4 |
| 阶段 6 | 文档与验收 | `AGENT.md`、示例配置、README、全量验证 | 阶段 5 |

阶段 1、3、4 在阶段 0 契约冻结后可以并行推进；阶段 2 依赖阶段 1，阶段 5 汇总所有模块。

### 8.2 阶段 0：契约冻结与骨架

任务：

1. 新建 `src/tools/builtin/types.ts`，定义 `BuiltinToolsOptions`、`BuiltinShellOptions`（工作区根目录、读取上限、Shell 开关/超时/环境策略）。
2. 定义五个工具名常量与错误码常量（或直接在各模块内使用统一字符串，保证集中可查）。
3. 确认工具输入 schema 字段名与本文档一致，后续不再随意改动。
4. 在 `config/types.ts` 增加配置类型（可与阶段 4 合并，但先冻结字段名）。

验收：

- 类型定义自洽，不引入编译错误；尚未被引用的类型可与阶段 4 配置改动合并提交。
- 五个工具名、参数名、返回结构与本设计一致。

### 8.3 阶段 1：工作区路径守卫

新增文件：

- `src/tools/builtin/workspace.ts`
- `test/tools/builtin/workspace.test.ts`

任务：

1. 实现 `createWorkspaceContext(root)`：异步完成目录校验与 `realpath`，失败抛 `TOOL_WORKSPACE_INVALID`。
2. 实现 `resolveWorkspacePath(workspace, inputPath, mode)`：统一处理已有/新建路径、真实路径解析、`path.relative` 越界判断。
3. 实现 `assertRegularFile`、`assertDirectory`、`assertNotSymlink` 等少量辅助函数；不引入通用校验框架。
4. 实现文件系统错误到 `TOOL_*` 错误码的统一映射（`ENOENT`、`EISDIR`、`EACCES`、`EEXIST` 等）。
5. 编写路径穿越、符号链接与兄弟前缀目录等边界测试。

验收：

- 工作区内外、符号链接、新建文件的父目录逃逸均被正确判定。
- 不依赖平台特定命令即可运行测试；Windows 条件分支有测试或明确跳过标记。

### 8.4 阶段 2：四个文件工具

新增文件：

- `src/tools/builtin/fs-tools.ts`
- `src/tools/builtin/atomic-write.ts`（若不复杂可并入 `fs-tools.ts`）
- `test/tools/builtin/fs-tools.test.ts`

任务：

1. 实现 `read_file`：严格 UTF-8 流式读取、前 8 KiB 二进制嗅探、行号格式化、`offset/limit`、字节截断与 next offset 标记。
2. 实现共享的 `writeFileAtomic(target, content, mode?)`：唯一临时文件、失败清理、`rename`、保留原权限位。
3. 实现 `write_file`：覆盖保护、父目录创建、NUL 拒绝、返回元数据。
4. 实现 `edit_file`：2 MiB 上限、严格解码、字面量匹配与歧义/未命中错误、`replaceAll`、原样保留换行与 BOM、简短 diff 摘要。
5. 实现 `delete_file`：仅普通文件、`lstat` 校验、`unlink`、不存在报错。
6. 编写覆盖边界与失败分支的单测。

验收：

- 测试覆盖本文档 7.1 中 `fs-tools` 所列场景。
- 大文件、超长单行、二进制、符号链接、覆盖保护均返回清晰错误而非崩溃。
- 工具输出满足上下文控制要求，写/改/删不回显正文。

### 8.5 阶段 3：Shell 工具

新增文件：

- `src/tools/builtin/shell.ts`
- `test/tools/builtin/shell.test.ts`

任务：

1. 实现 Shell 选择、`cwd` 解析、白名单环境变量构造与 `inheritEnv` 分支。
2. 实现进程启动（`spawn` + 显式参数、`stdio: ['ignore', 'pipe', 'pipe']`、POSIX `detached`）。
3. 实现输出采集器：头尾保留、合计字节上限、截断标记，处理 UTF-8 边界与流关闭。
4. 实现超时与取消：进程组 `SIGTERM → 宽限 → SIGKILL`、Windows `taskkill /T /F`、等待 `close`、清理定时器与监听器。
5. 实现结果格式化与三类失败（非零退出、超时、取消）的错误语义。
6. 编写测试：成功输出、非零退出、超时、取消、环境变量隔离、输出截断、`cwd` 围栏、`timeoutMs` 上限。

验收：

- 测试结束后无残留测试子进程；取消与超时场景能在合理时间内结束。
- 非零退出与超时结果包含足以让模型判断的截断输出。
- 默认环境变量下命令看不到 `HARNESS_API_KEY` 等非白名单变量。

### 8.6 阶段 4：配置段与信任闸门

修改文件：

- `src/config/types.ts`、`normalize.ts`、`validate.ts`、`index.ts`
- `test/config/tools.test.ts`（新增）、既有配置测试按需补充

任务：

1. 顶层白名单加入 `tools`；为 `tools.builtin`、`tools.builtin.shell` 实现字段白名单与类型校验。
2. `workspaceRoot` 使用 `resolveConfigPath` 解析；数值字段使用正整数校验。
3. `resolveTools()` 补齐默认值并返回冻结对象，加入 `ResolvedConfig.tools`。
4. 实现可信层上限截断与 `CONFIG_VALUE_CLAMPED` 告警。
5. 在未信任项目/本地层处理中整段忽略 `tools` 并记录 `CONFIG_UNTRUSTED_PROJECT_IGNORED`。
6. 确认 profile 中写 `tools` 会报 `CONFIG_UNKNOWN_KEY`，并在测试中固化该行为。
7. 更新 `config/index.ts` 与 `src/index.ts` 的类型导出。

验收：

- 默认配置得到正确默认值；用户层与受信任项目层配置生效；未信任层无效且告警。
- 未知字段、错误类型、非正整数、profile 内 `tools` 均给出带字段路径的 `ConfigError`。
- 既有配置测试全部通过。

### 8.7 阶段 5：装配、公共导出与集成测试

修改文件：

- `src/tools/builtin/index.ts`（新增）
- `src/runtime/bootstrap.ts`
- `src/index.ts`
- `test/tools/builtin/integration.test.ts`（新增）
- 既有 `test/runtime/bootstrap.test.ts` 补充默认工具断言

任务：

1. 实现 `createBuiltinTools(options)`：创建并返回启用的工具数组；工作区校验失败时抛错。
2. 在 `bootstrap` 中解析工作区根目录、按配置注册内置工具、处理同名冲突。
3. 保持 Skills / MCP 加载顺序与 `existingToolNames` 逻辑不变。
4. 从 `src/index.ts` 导出 `createBuiltinTools` 与相关类型。
5. 补充集成测试：默认装配、开启 Shell、工具链路、错误回填、取消、冲突失败。

验收：

- `createHarnessFromConfig` 默认注册四个文件工具、不注册 `run_shell`。
- 通过 fake Provider 的工具调用链路完整，错误与取消行为与会话配对正确。
- 库调用方可不经过配置模块，直接用 `createBuiltinTools` 注册到 `ToolRegistry`。

### 8.8 阶段 6：文档与全量验收

修改文件：

- `AGENT.md`（第 4、7、9 节）
- `.harness/config.example.yaml`
- `README.md`
- `docs/config-design.md`（只补充 `tools` 段说明，不重复本文档）

任务：

1. 更新架构说明、目录结构、扩展规则与非目标列表，使文档与实现一致。
2. 补充配置示例与字段说明，明确 `run_shell` 默认关闭与信任闸门行为。
3. 执行全量验证命令并人工冒烟。
4. 检查无新增依赖、无临时调试文件、无与范围无关的改动。

验收命令：

```bash
pnpm typecheck
pnpm test
pnpm build
```

人工冒烟：

1. 在临时工作区启动 CLI，模型可调用 `read_file`、`write_file`、`edit_file`、`delete_file`；尝试越界路径被拒绝。
2. 默认配置下模型看不到 `run_shell`；在用户配置加入 `tools.builtin.shell.enabled: true` 后可用。
3. 在未信任仓库的 `.harness/config.yaml` 写入 `tools.builtin.shell.enabled: true`，启动出现忽略告警且 Shell 未启用。

### 8.9 完成定义

- [ ] 五个工具实现完成，工具名、输入字段、错误码与本文档一致。
- [ ] 工作区路径围栏覆盖穿越、符号链接与新建文件父目录场景。
- [ ] 配置段、默认值、上限截断与信任闸门均有测试覆盖。
- [ ] `createBuiltinTools` 从公共入口导出，`bootstrap` 默认装配正确。
- [ ] `pnpm typecheck`、`pnpm test`、`pnpm build` 全部通过。
- [ ] `AGENT.md`、示例配置与 README 已同步，无新增运行时依赖。

## 9. 风险与缓解

| 风险 | 影响 | 缓解措施 |
| --- | --- | --- |
| Prompt 注入诱导 Shell 执行危险命令 | 数据损坏、凭据泄露 | `run_shell` 默认关闭；默认最小环境变量；文档明确高权限本质；后续再引入审批或沙箱 |
| Prompt 注入诱导写 / 删工作区文件 | 工作区内文件被改写或删除（`delete_file` 不可恢复） | 四个文件工具默认启用且不受信任闸门降权；信任闸门只限制仓库配置权限、不代表内容可信；路径围栏只防越界不防工作区内修改；文档明确边界，敏感环境通过用户级配置 `tools.builtin.enabled: false` 关闭全部内置工具或在隔离工作区运行；后续可评估只读模式与审批 |
| 取消或超时后残留子进程或挂起 | 后台进程继续写文件、占用资源或工具调用卡死 | 独立进程组、`SIGTERM` 后 `SIGKILL`、Windows 树杀；同组后台进程退出后继续等待输出直到结束或超时，重定向 stdio 的残留进程附 note 提示，仅对无同组存活成员的逃逸后代使用 200 ms 排空窗口并附 note；最终硬截止销毁管道时同样补齐 note 兜底；测试覆盖同组后台输出等待、后台超时清理、重定向后台残留提示与逃逸后代场景，并记录无法可靠杀死逃逸进程的边界 |
| 大文件或超长输出撑爆内存/上下文 | 运行时卡顿、token 超限 | 读取流式提前停止；字节上限；写/改/删只返回元数据；Shell 头尾截断并标注 |
| 符号链接或路径构造逃逸工作区 | 读写工作区外文件 | 统一 `realpath` + `path.relative` 围栏；写/改/删拒绝符号链接；新建文件校验最近祖先 |
| 编辑匹配歧义或换行差异 | 改错内容或反复失败 | 字面量唯一匹配；歧义错误列出匹配行号；保留原始换行；失败提示先读取核对 |
| 与用户工具、Skills 同名冲突 | 启动失败或行为被覆盖 | 启动期同名直接失败并给出关闭内置的提示；不静默覆盖 |
| 平台差异（Shell、进程组、路径） | 某些平台行为不一致 | POSIX 为验收平台；Windows 条件分支与测试标记；文档列明差异 |
| 配置改动引入回归 | 既有配置加载或信任行为受影响 | 配置测试覆盖默认、合并、上限、未信任剥离；不触碰 profile 覆盖逻辑 |
| 与现有 `AGENT.md` 约定冲突 | 文档与实现不一致 | 阶段 6 必须同步更新第 4、7、9 节与示例配置 |
