# CLI 工具调用输出增强设计（方案 D + 方案 B）

## 1. 背景与现状

当前 CLI 在 [src/cli.ts](../src/cli.ts) 的 `streamTurn` 中渲染工具事件：

- `tool_start`：仅输出 `[tool] <name> 开始`，只有 `read_file` 附带 `path`。
- `tool_end`：仅输出 `[tool] <name> 完成|失败`，无耗时、无参数、无结果摘要、无错误原因。
- 不区分 step，多个工具调用连续刷屏，无法判断“谁调了什么、结果如何”。

而事件流已经提供了足够的数据（见 [src/types.ts](../src/types.ts) 的 `AgentEvent`）：

| 事件 | 可用字段 |
|------|----------|
| `step_start` / `step_end` | `step` 序号 |
| `tool_start` | `call.id`、`call.name`、`call.input` |
| `tool_end` | `call`、`result.content`（结果文本/错误信息）、`result.isError` |
| `run_end` | `reason`（`completed` / `max_steps`）、`usage` |

因此本次增强不需要修改核心库的事件类型或 Agent 逻辑，改动集中在 CLI 渲染层。

## 2. 目标与非目标

### 2.1 目标

1. **方案 B（内容结构）**：工具调用结束后，以 step 分组的“调用块”固化输出，包含：
   - 工具名、序号、状态（完成 / 失败）、耗时
   - 按工具定制的参数摘要
   - 成功结果摘要 / 失败原因
2. **方案 D（实时反馈）**：在 TTY 终端下，工具执行期间在 stderr 用单行状态行实时显示“正在执行哪个工具、已耗时多久、参数摘要”；执行结束后清除状态行并固化为方案 B 的调用块。

### 2.2 非目标

- 不引入任何第三方依赖（不使用 Ink、ora、log-update、string-width 等），符合 [AGENT.md](../AGENT.md) 的依赖策略。
- 不实现 `--verbose` / `--quiet` 分级开关（方案 C，后续可扩展）。
- 不实现全屏 TUI，不改动 REPL 输入交互模型。
- 不展示工具结果的完整内容（全文仍在会话消息中），只展示摘要。
- 不修改 `AgentEvent`、`ToolResult` 等核心类型，不修改 `src/agent.ts`；失败摘要不展示 `HarnessError.code`（见 5.4）。
- 不改变现有约定：stdout 只输出模型文本，工具/状态/错误全部输出到 stderr。

## 3. 约束与设计原则

1. **零新增依赖**：动态行只使用 `\r`、`\x1b[2K`、`\x1b[?25l`、`\x1b[?25h` 四个最小 ANSI 序列；宽度与耗时格式化自行实现。
2. **输出流分工不变**：`text_delta` 写 stdout；step 头、调用块、动态状态行、错误写 stderr。
3. **清洗与截断分两步，禁止复用 `sanitizeLogField` 的 200 硬上限**：
   - `escapeControlChars(value)`：只把控制字符（`< 0x20`、`0x7f`、`0x80–0x9f`）转义为 `\uXXXX`，**不截断**；
   - 截断由各摘要函数显式调用 `truncateByChars` / `truncateByWidth` 完成；
   - 现有 `sanitizeLogField` 的 200 字符上限按**输入码点**计数且整段截断，既不可达本文的长度预算，也不适合输出侧计数；它在 `src/cli.ts` 中仅被 `streamTurn` 的三处旧工具日志调用（`:185` / `:189` / `:194`），本次改造后成为死代码，实现时直接删除（连同 `MAX_LOG_FIELD_CHARS`）。`server/src/ops/sanitize.ts` 是独立实现，不受影响。
4. **多行字段处理顺序固定**：先按 `\r\n` 或 `\n` 切行（`\r\n` 视为一个换行；行内孤立 `\r` 留在行内，后续被转义为 `\u000d`）→ 每行 `maskSensitiveText` → 每行 `escapeControlChars` → 每行截断 → 拼装。禁止对整段文本先转义再按换行切分（`\n` 已被转义为 `\u000a`，无法还原真实换行）。
5. **敏感信息掩码**：参数摘要与结果摘要（含失败摘要）在转义与截断前经过 `maskSensitiveText`（best-effort，规则见 5.3，值匹配覆盖带引号含空格的参数）；该掩码只是降低误泄露面，不能保证识别任意密钥格式。
6. **非 TTY 自动降级**：未满足 6.1 的状态行启用条件时，不输出任何 ANSI 序列、不启用定时刷新，直接输出方案 B 调用块。
7. **不暂停 readline**：工具执行期间不调用 `rl.pause()`，避免 raw 模式下 readline 产生的 `SIGINT` 事件失效导致 Ctrl+C 无法取消（见 6.4）。
8. **可测试**：渲染器通过 `CliWriters` 注入输出目标，通过可注入的时钟、刷新定时器与环境变量控制耗时、刷新和 TTY 降级，保证单测确定性。
9. **耗时由 CLI 侧测量**：按 `call.id` 配对 `tool_start` / `tool_end` 计算墙钟耗时，不改核心事件。
10. **格式化逻辑集中**：耗时、宽度截断、参数摘要、结果摘要各自只有一个入口函数，禁止在渲染分支里散落零散实现。

## 4. 总体架构

在 `streamTurn` 内新增三层逻辑，保持 `for await (const event of agent.run(...))` 的单向消费模型：

```
AgentEvent 流
   │
   ├─ 状态跟踪：当前 step、step 头是否已输出、调用序号、stdout 末尾是否有未换行文本、
   │            活动调用表(callId → {startTime, call})
   │
   ├─ 摘要提取
   │    ├─ summarizeToolInput(name, input) → 多行入参展示
   │    └─ summarizeToolResult(name, result) → 单行结果/错误摘要
   │
   └─ 渲染
        ├─ StatusLine（仅满足启用条件时）：单行覆写、计时刷新、光标管理
        └─ BlockWriter：输出 step 头与调用块（追加写，不可回退）
```

生命周期：

- `tool_start`：记录计时；TTY 下启动状态行（立即渲染 + 200ms 定时刷新）。
- `tool_end`：停止计时；TTY 下清除状态行并恢复光标；输出调用块。
- `step_end` / `run_end` / 异常 / 取消：兜底停止定时器、清除动态行、恢复光标。
- `streamTurn` 的 `finally` 中调用渲染器 `dispose()`，保证任何退出路径无残留。

## 5. 方案 B：调用块输出规范

### 5.1 step 分组头与事件容错

- 仅在某个 step **第一次出现 `tool_start`** 时输出 step 头，避免纯文本回答的 step 输出空标题。
- 事件流不预知该 step 的调用总数（`tool_start` 逐个到达），因此头部不显示总数，只在调用头显示递增序号 `[i]`（每个 step 从 1 开始）。
- step 头格式：`── Step {n} ──`。
- 相邻 step 块之间输出一个空行；判定依据是「本轮是否已输出过调用块」而非 step 序号变化：同一轮的第一个块前不输出空行，纯文本 step（无调用块）不触发额外空行。
- **事件缺失容错**：
  - 未收到 `step_start` 就收到 `tool_start`（现有测试即为此形态）：不输出 step 头，调用序号在本轮内连续递增；直到收到 `step_start` 才切换为带 step 头的分组并重置序号。
  - 缺少 `step_end`：在下一个 `step_start`、`run_end` 或 `dispose()` 时收尾当前 step 状态（清空“step 头已输出”标记、序号重置、当前 step 置空）。
  - `tool_end` 找不到配对的 `tool_start`：仍输出调用块，调用序号按到达顺序在当前 step（或未分组区间）内继续递增，参数摘要与结果摘要照常渲染（`event.call.input` / `result.content` 均可用），仅调用头省略耗时字段（不抛错）。
  - 取消导致部分 `tool_start` 没有 `tool_end`：不输出未完成的半块，活动调用表在 `dispose()` 时整体清空。
- **stdout 换行补偿（单一状态 `pendingLineBreak`）**：
  - `pendingLineBreak` 表示“stdout 当前末尾存在未换行的文本”：每次 `text_delta` 写入后按最后字符更新（末尾非 `\n` 为 true，末尾为 `\n` 为 false）；空 `text_delta`（`event.text === ''`）不改变该状态。
  - 在输出 step 头、首次渲染动态状态行、输出调用块、`max_steps` 提示或错误信息之前，若 `pendingLineBreak` 为 true，先向 stdout 写一个 `\n` 并置为 false（否则状态行的 `\r\x1b[2K` 或 stderr 提示会直接粘在同一行的模型文本后面）。
  - `finally` 中若 `pendingLineBreak` 为 true 再补一个 `\n`。该状态取代现有 turn 级 `wroteText`，保证每个换行只补一次：`你好` + 工具调用后 stdout 仍为 `你好\n`（与现有断言一致），文本已以 `\n` 结尾时不再追加空行。

### 5.2 调用块格式

```
── Step 2 ──
[1] run_shell 完成 1.2s
    $ python3 scripts/search.py --book "专注的真相"
    → 命中 12 条划线，已写入 /tmp/notes.json
[2] read_file 失败 0.02s
    path=skills/weread/SKILL.md offset=1 limit=80
    ! File or directory does not exist: skills/weread/SKILL.md
```

排版规则（固定，禁止视情况漂移）：

| 位置 | 前缀 | 说明 |
|------|------|------|
| 调用头 | `[i] ` | `[序号] 工具名 完成|失败 耗时`，单行；无配对 `tool_start` 时省略耗时 |
| 入参行 | 4 空格缩进 | `run_shell` / `skill__run_script` 首行以 `$ ` 开头；其余工具以 `key=value` 对展示；多行时后续行再缩进 2 空格（共 6 空格） |
| 成功结果 | 4 空格 + `→ ` | 单行摘要 |
| 失败结果 | 4 空格 + `! ` | 首行 `! `，后续行再缩进 2 空格；最多 3 行 |

### 5.3 参数摘要规则

处理顺序：每个字段先按 5.3 通用规则切行/掩码/转义/截断，再按下列规则组装；`undefined` 字段不展示。

| 工具 | 入参展示 | 截断规则（清洗后码点数） |
|------|----------|----------|
| `run_shell` | `$ {command}`；显式传入 `cwd` 时追加 `cwd={cwd}`；`timeoutMs` 不展示 | 命令最多 6 行；命令部分总字符数 ≤ 500（不计 `$ ` 前缀、缩进与省略行）；超出在末尾单独一行追加 `…（已省略 N 字符）`，该省略行不计入 6 行与 500 字符预算（即最多 6 行命令 + 1 行省略） |
| `read_file` | `path={path}`；显式传入时追加 `offset={offset}` `limit={limit}` | 单行 ≤ 200 字符 |
| `write_file` | `path={path}`；内容不展示全文，展示 `content={N} 行/{M} 字节`；`overwrite=true` 时追加 | 单行 ≤ 200 字符 |
| `edit_file` | `path={path}`；`oldString` / `newString` 各取首个非空行并带引号；`replaceAll=true` 时追加。两个上限生效顺序：先各自截断至 80 码点，再组装整行并按 200 码点兜底截断 | 单行 ≤ 200 字符 |
| `delete_file` | `path={path}` | 单行 ≤ 200 字符 |
| `skill__use` | `name={name}` | 单行 ≤ 200 字符 |
| `skill__read_file` | `name={name}` `path={path}`；显式 `offset` / `limit` 时追加 | 单行 ≤ 200 字符 |
| `skill__run_script` | `$ {name}/{script}`；`args` 以 JSON 展示；`timeoutMs` 不展示 | 单行 ≤ 200 字符 |
| `mcp__*` | 通用：`key=value` 按键名排序拼接，值非字符串时 `JSON.stringify` | 单行 ≤ 200 字符 |
| 其他 / 未知工具 | 通用：同 `mcp__*`；`input` 为空对象时展示 `（无参数）` | 单行 ≤ 200 字符 |

通用规则：

- **工具名**：单行字段，≤ 200 字符；不参与敏感信息掩码。
- **多行字段**（`run_shell.command`、`edit_file` 的 `oldString` / `newString` 等）：按第 3 节顺序处理；`\r\n` 视为一个换行；孤立 `\r`、`\t`、ESC 等控制字符转义为 `\uXXXX`。
- **单行字段**：`maskSensitiveText` → `escapeControlChars` → `truncateByChars`；因此字段内的 `\n` 会显示为 `\u000a`，不会破坏单行排版。
- **截断与省略计数**：长度按清洗后的输出码点计数；`…（已省略 N 字符）` 中的 N 是截断前文本（清洗后、截断前）被省略的码点数，标记本身不计入 N，也不计入单行 200 / 成功摘要 120 / 失败摘要 300 的字符预算（命令块省略行不计入 6 行与 500 字符预算）。截断按码点处理，禁止切断代理对；截断边界不得切断 `\uXXXX` 转义序列（若截断点落在 `\u` + 4 位十六进制内，回退到该转义序列起点之前，回退的字符计入省略数 N）。
- **`maskSensitiveText` 规则（best-effort）**：仅作用于参数与结果文本，按下列模式把值替换为 `***`，保留键名与分隔符；值匹配支持三种形态——双引号 `"[^"]*"`、单引号 `'[^']*'`、无空格 `\S+`（带引号的值含空格时整体掩码，如 `--password "my secret"` → `--password ***`）：
  - `Authorization: Bearer <value>` / `Bearer <value>` → `Bearer ***`
  - `(?:[A-Za-z0-9]+[_-])*(password|passwd|pwd|token|secret|api[_-]?key)(?:[_-][A-Za-z0-9]+)*\s*[=:]\s*<value>` → 值替换为 `***`（键名允许下划线分隔的前后缀，覆盖 `DB_PASSWORD`、`AWS_SECRET_ACCESS_KEY`、`MY_TOKEN_2` 等环境变量写法）
  - `--?(password|passwd|pwd|token|secret|api[_-]?key)[=\s]+<value>` → 值替换为 `***`（键名与上一条对齐）
  - `(?:-u|--user)(?:=|\s+)<含冒号的无空格值>` → 值替换为 `***`（不区分具体命令，`curl -u user:pass` 会被掩码，`sort -u a:b`、`docker run -u 1000:1000` 等同类参数也会被掩码，属安全侧 best-effort）
  - `(?:https?|ftps?|git\+https?)://<username-or-token>@` → `scheme://***@`（掩码 HTTP(S)/FTP(S) URL 中 `@` 前的用户名或令牌，如 `https://ghp_xxx@github.com/...`；不匹配 `ssh://git@host`、`postgres://app@db` 等纯用户名，也不匹配 SCP 风格 `git@host:path`）
  - 大小写不敏感；未加引号且值本身含空格（如 `--password my secret`）只能掩码首段，其他自定义密钥格式不保证识别。
- 未知工具不猜测语义，统一走通用键值摘要。

### 5.4 结果摘要规则

输入为 `result.content`（已由 `agent.ts` 的 `stringifyToolOutput` 转为字符串）与 `result.isError`。`result.content` 在失败时只包含 `error.message`，**不含 `HarnessError.code`**，因此本设计不展示错误码，示例与测试均按真实 `message` 形态编写。

**成功（`isError === false`）**：

| 工具 | 摘要来源 | 展示 |
|------|----------|------|
| `run_shell` / `skill__run_script` | 输出文本 | 首个非空行，截断至 120 字符；无输出展示 `（无输出）` |
| `read_file` / `skill__read_file` | 带行号文本（行格式 `${lineNo 右对齐 6 位}\t${content}`） | 见下方专门规则 |
| `write_file` | JSON `{path, bytes, lines, created}` | `created=true` 时 `新建并写入 N 行（M 字节）`，否则 `写入 N 行（M 字节）` |
| `edit_file` | JSON `{path, replacements, lines, diff}` | 见下方专门规则 |
| `delete_file` | JSON `{path, deleted}` | `已删除 {path}` |
| `skill__use` | SKILL.md 正文与元数据，首行固定为 `# Skill: {name}` | 取首个非空行原样展示（保留 `# ` 前缀），截断至 120 字符 |
| `mcp__*` / 其他 | 任意文本 | 首个非空行，截断至 120 字符；空字符串展示 `（无输出）` |
| JSON 解析失败时 | — | 回退为“首个非空行截断至 120 字符”，不得抛错 |

成功摘要截断格式：表中「截断至 120 字符」等超长场景统一**行内追加** `…（已省略 N 字符）`（N 为截断前清洗后文本被省略的码点数，与 5.3 一致），不使用裸 `…`；`…（已省略 N 字符）` 标记不计入 120 / 200 / 300 字符预算（与命令块省略行不计入预算口径一致）。失败摘要同理，见下。

**`read_file` / `skill__read_file` 专门规则**：

- `content === ''`（空文件）：展示 `空文件（0 行）`。
- 截断标记恒为独立末行（`finalizeReadOutput` 以 `[truncated:` 开头追加）：判定截断只看末行是否以 `[truncated:` 开头（O(1)，无需全量扫描）。
- 排除末尾截断标记行后，匹配带行号前缀的行（`^\s*(\d+)\t`）：取首个与最后一个带行号前缀的行行号 A、L，展示 `第 A–L 行`（A === L 时展示 `第 L 行`）；若末行为截断标记则追加 `（已截断）`。
- 若存在截断标记但没有任何行号前缀行（仅当 `maxReadBytes` 极小、连 6 位行号前缀也被 `decodeUtf8Prefix` 截空时才会出现）：展示 `无内容（已截断）`。
- 若内容不符合行号格式且非上述情形（异常情况）：回退为“首个非空行截断至 120 字符”。

**`edit_file` 专门规则**：

- `replacements` 为总替换次数；`lines` 为去重后的行号数组（`replaceAll` 时同一行多次命中会导致两者数量不等）。
- 展示：`替换 K 处（第 L1、L2、L3 行）`；行号最多取 `lines` 前 3 个，若 `lines.length > 3` 追加 `…（共 D 行）`（D = `lines.length`）；`lines` 为空时不输出括号部分。

**失败（`isError === true`）**：

- 统一展示 `result.content` 的前 3 个非空行，总字符数 ≤ 300（清洗后码点，含行间换行分隔符），超出在截断点**行内**追加 `…（已省略 N 字符）`（N 定义同 5.3），不使用裸 `…`；不独立成行，保持 §5.2「最多 3 行」不变；省略标记不计入 300 字符预算。
- 首行前缀 `! `，后续行缩进 2 空格；每行依次 `maskSensitiveText` → `escapeControlChars` → 截断。
- 不按工具定制失败摘要，不展示错误码；真实消息示例：`File or directory does not exist: skills/weread/SKILL.md`、`oldString matched 2 times in src/a.ts (lines 3, 7); provide more context to make it unique or set replaceAll: true`、`Shell command failed (exit code 7)`。

### 5.5 耗时格式

耗时 = `tool_end` 时刻与 `tool_start` 时刻的差值（单调时钟，可注入）。

判定与取整口径：**先按未取整的毫秒值判定档位，再在档位内取整**。`< 60s` 两档在档位内四舍五入，取整后可跨档展示（999ms → `1.00s`，59.95s → `60.0s`），不重新分档；`≥ 60s` 档按整秒向下取整（`totalSeconds = Math.floor(ms / 1000)`），再 `m = Math.floor(totalSeconds / 60)`、`ss = totalSeconds % 60`，不四舍五入、不产生 `1m60s`（119999ms → `1m59s`）。异常输入（负值、`NaN`、`±Infinity`，可能来自时钟回拨或注入异常）统一展示 `0.00s`。

| 档位（未取整 ms） | 格式 | 示例 |
|------|------|------|
| `ms < 1000` | `(ms / 1000).toFixed(2)` + `s` | `0.03s`、`1.00s`（999ms） |
| `1000 ≤ ms < 60000` | `(ms / 1000).toFixed(1)` + `s` | `1.0s`、`60.0s`（59.95s） |
| `ms ≥ 60000` | `{m}m{ss}s`（秒向下取整并补足两位） | `1m00s`（60000ms）、`1m05s`（65000ms）、`1m59s`（119999ms） |

## 6. 方案 D：TTY 实时状态行规范

### 6.1 启用条件与组合矩阵

状态行启用需同时满足（判断封装为 `shouldEnableStatusLine(writer, env)`，`env` 可注入）：

1. `writers.stderr.isTTY === true`；
2. `env.TERM !== 'dumb'`；
3. `env.CI` 未设置或为空、`'0'`、`'false'`（避免 CI 分配 pty 时动态行污染日志）。

`stdin` / `stderr` 组合矩阵：

| stdin | stderr | readline `terminal` | 动态行 | 说明 |
|-------|--------|---------------------|--------|------|
| TTY | TTY（满足启用条件） | true | 启用 | 用户按键回显可能与动态行混排，依赖 200ms 重绘自愈 |
| 管道 | TTY（满足启用条件） | false | 启用 | readline 不回显，无冲突 |
| TTY | 重定向 / 管道 | true | 不启用 | 提示符仍写 stderr，但只输出纯块 |
| 管道 | 管道 | false | 不启用 | 纯块输出 |

未启用时：跳过所有动态行逻辑，只输出调用块，不产生 `\r` 与任何 ANSI 序列。

### 6.2 状态行内容与刷新

格式（单行）：

```
… {工具名} 执行中 {耗时}  {参数单行摘要}
```

- 工具名、参数单行摘要均经 5.3 的掩码/转义/截断；参数摘要复用方案 B 的 `summarizeToolInput`，折叠为单行（换行替换为空格）。工具名与参数摘要在 `start()` 时计算一次并缓存，200ms 刷新只重算耗时与列宽截断。随后按终端列宽截断：若列宽截断发生，先移除已有省略标记 `…（已省略 N 字符）` 再截断并只补一个裸 `…`，避免双重省略标记；状态行按宽度截断不适用 §9.1.14 的带计数标记规则。
- 显示宽度按终端列宽（`stderr.columns`，取不到时默认 80）截断，超宽时末尾以 `…` 结尾。宽度函数覆盖范围限定为：CJK 统一表意文字与全角标点区间计 2 列、组合字符（如 U+0300–U+036F）计 0 列、其余计 1 列，禁止拆分代理对；emoji、ZWJ 序列、变体选择符、东亚 Ambiguous 宽度不专门处理（按 1 列计），验收不对其断言。
- 首次渲染在 `tool_start` 时立即执行；之后每 200ms 刷新一次耗时（耗时格式复用 5.5，初始为 `0.00s`）。
- 渲染方式：写 `\r\x1b[2K` + 状态行内容（`\r` 回车、`\x1b[2K` 清整行），不输出换行。
- 首次渲染时隐藏光标（`\x1b[?25l`），`tool_end`、取消、异常与 `dispose()` 时恢复光标（`\x1b[?25h`）；光标状态用布尔标记记录，避免重复发送或遗漏。
- 定时器在 `tool_end` 时立即 `clearInterval`；不依赖定时器回调判断结束。

### 6.3 结束固化

`tool_end` 处理顺序（严格）：

1. 停止计时与刷新定时器。
2. 清除动态行：写 `\r\x1b[2K`。
3. 恢复光标（若此前已隐藏）。
4. 输出方案 B 调用块（正常追加写）。

这样最终终端上只会留下完整的调用块，不会残留动态行或半行内容。

### 6.4 与 readline 输入的协作

当前 REPL 的提示符重绘发生在输入行被消费且整轮结束后（`main` 中 `yield line` 之后的 `rl.prompt()`），因此工具执行期间屏幕上本来就没有活动提示符，动态行不会覆盖提示符。

执行期间用户按键的本地回显可能与动态行混排（仅 `stdin` 为 TTY 时存在）。处理策略：

- **默认不调用 `rl.pause()`**：`terminal: true` 时 readline 把输入置于 raw 模式，Ctrl+C 不会产生进程级 `SIGINT`，而是由 readline 从 keypress emit `SIGINT`；`rl.pause()` 会停止读取输入，导致工具执行期间 Ctrl+C 失效，与 6.5 的取消路径冲突。
- 接受短暂回显冲突：动态行每 200ms 整行清除重绘，冲突会自行消失；工具结束后正常重绘提示符。
- 不向 `streamTurn` 引入 readline 依赖或暂停回调，保持渲染层与输入层解耦。

### 6.5 取消、异常与进程退出兜底

- Ctrl+C 触发 `AbortController.abort()` 后，`agent.run` 抛 `AbortError`，`streamTurn` 的 `catch` 先调用 `dispose()` 停定时器、清动态行、恢复光标，再补齐 stdout 未换行文本的 `\n` 并输出 `[error] 操作已取消`（顺序不可颠倒，否则换行会把光标移到新行，状态行残留），`finally` 兜底再次 `dispose()`。
- 取消可能发生在工具执行中，此时不会收到对应 `tool_end`：活动调用表在 `dispose()` 时整体清空，不等待配对。
- `max_steps`、网络错误、渲染过程自身异常同样走 `dispose()`，保证终端状态可恢复。
- **进程级光标兜底**：`main` 启动时注册一次 `process.on('exit', ...)`（同步写出），若光标仍处于隐藏状态则向 stderr 写 `\x1b[?25h`；覆盖 `SIGTERM`、未捕获异常等未走到 `dispose()` 的路径。光标隐藏状态按 writer 记录在模块级 `WeakSet<TextWriter>` 中，`StatusLine` 与 exit 回调共同读写，`dispose()` 恢复光标后移除记录，避免重复发送，同时保证并发回合使用不同 writer 时互不干扰。

## 7. 完整输出示例

### 7.1 TTY 交互模式（含动态行）

工具执行中（动态行，原地刷新）：

```
… run_shell 执行中 2.4s  $ python3 scripts/search.py --book "专注的真相"
```

工具结束后，终端最终内容：

```
> 你怎么看《专注的真相》这本书？

── Step 1 ──
[1] skill__use 完成 0.01s
    name=weread
    → # Skill: weread
[2] run_shell 完成 2.4s
    $ python3 scripts/search.py --book "专注的真相"
    → 命中 12 条划线，已写入 /tmp/notes.json

── Step 2 ──
[1] read_file 完成 0.02s
    path=/tmp/notes.json limit=200
    → 第 1–120 行
[2] run_shell 失败 0.8s
    $ curl http://127.0.0.1:9/notes
    ! Shell command failed (exit code 7)
      curl: (7) Failed to connect to 127.0.0.1 port 9
```

### 7.2 非 TTY（管道 / 重定向）

输出格式与 7.1 的最终块一致（耗时随真实执行变化，单测中通过注入时钟固定），区别仅在于：

- 没有动态状态行；
- 不产生 `\r`、不隐藏/恢复光标、无任何 ANSI 序列。

### 7.3 长命令与截断

```
── Step 1 ──
[1] run_shell 完成 3.1s
    $ python3 scripts/export.py \
      --book "专注的真相" \
      --format markdown \
      --out /tmp/notes.md
    …（已省略 320 字符）
    → 已导出 42 条划线
```

（N = 320 为截断前命令文本中未展示的码点数，不含省略标记本身。）

## 8. 实现改动清单

仅改 CLI 层与测试，核心库零改动。

### 8.1 `src/cli.ts`

| 改动项 | 说明 |
|--------|------|
| 扩展 `TextWriter` / `CliWriters` 类型 | 允许 stderr 可选携带 `isTTY?: boolean`、`columns?: number`；`process.stderr` 天然满足，测试注入对象默认非 TTY |
| 新增 `escapeControlChars(value)` | 只转义控制字符，不截断（替代新调用块对 `sanitizeLogField` 的直接复用） |
| 删除 `sanitizeLogField` 与 `MAX_LOG_FIELD_CHARS` | 改造后无调用方（仅 `streamTurn` 三处旧日志使用）；`server/src/ops/sanitize.ts` 为独立实现，不受影响 |
| 新增 `maskSensitiveText(text)` | best-effort 敏感信息掩码，按 5.3 规则 |
| 新增 `truncateByChars(text, maxChars)` / `displayWidth(text)` / `truncateByWidth(text, maxCols)` | 唯一截断与宽度入口，处理 CJK 宽度与代理对 |
| 新增 `formatDuration(ms)` | 唯一耗时格式化入口，按 5.5 规则 |
| 新增 `summarizeToolInput(name, input)` | 按 5.3 规则生成多行入参文本（含切行、掩码、转义、截断） |
| 新增 `summarizeToolResult(name, result)` | 按 5.4 规则生成结果/错误摘要（含掩码、转义、截断） |
| 新增 `shouldEnableStatusLine(writer, env)` | 按 6.1 条件判定是否启用状态行 |
| 新增 `StatusLine`（内部类或工厂函数） | 管理动态行渲染、计时刷新、光标显隐、`dispose()`；构造时可注入 clock / setInterval / clearInterval；`start()` 缓存工具名与参数摘要，刷新只重算耗时与截断；与 `main` 共享按 writer 记录的光标隐藏 WeakSet（见 6.5） |
| 重构 `streamTurn` | 维护 step 状态（当前 step、step 头是否已输出、调用序号、`pendingLineBreak`、活动调用表）；处理 `step_start` / `tool_start` / `tool_end` / `step_end` / `run_end`；保留 `text_delta`、错误处理与 `run_end.reason === 'max_steps'` 的 `[agent] 已达到最大步数，提前停止` 提示（输出在新块之后）；`finally` 调用 `dispose()` 并处理 `pendingLineBreak` |
| 新增 `streamTurn` 可选参数 | 注入渲染选项（clock、定时器、环境变量），保持现有调用签名兼容 |
| `main` | 注册一次 `process.on('exit', ...)` 光标恢复兜底；`writers.stderr` 已是 `process.stderr`，无需额外适配 |

### 8.2 不改动

- `src/types.ts`、`src/agent.ts`（事件结构与执行流程不变，失败结果不携带错误码）
- `src/config/*`（本次不新增配置项）
- `CLI_USAGE`（本次不新增命令行参数）
- `runRepl` 与 readline 交互（不调用 `rl.pause()`，不引入 `onToolActiveChange`）
- `server/src/ops/sanitize.ts` 的独立日志清洗实现（CLI 删除 `sanitizeLogField` 不影响它）

### 8.3 测试 `test/cli.test.ts`

- 更新现有断言：`[tool] xxx 开始/完成/失败` 改为新的 step 头 + 调用块格式；原“清洗工具名与路径”用例保留并扩展到参数、结果与掩码。
- 新增用例见第 9 节。

## 9. 测试设计

所有测试不访问网络、不使用真实定时器等待，TTY、环境变量与时钟全部注入。

### 9.1 非 TTY（块格式，确定性输出）

1. `run_shell` 成功：多行命令按实际换行展示、结果首行摘要、耗时格式正确。
2. `run_shell` 失败：展示错误前 3 行与 `! ` 前缀；`Shell command failed (exit code 7)` 原样展示。
3. `read_file`：`path` 与显式 `offset`/`limit` 展示；首末行号解析为 `第 A–L 行`；末行为 `[truncated:` 标记时仍正确解析 L 并追加 `（已截断）`；仅有标记行无行号时展示 `无内容（已截断）`；空文件展示 `空文件（0 行）`。
4. `write_file` / `edit_file` / `delete_file`：JSON 结果摘要解析正确（`created=true` 展示 `新建并写入 N 行（M 字节）`，否则 `写入 N 行（M 字节）`；`replacements`、去重 `lines`）；`replaceAll` 同行多次命中时展示 `替换 K 处（第 L 行）`；`lines.length > 3` 时展示省略形式。
5. `skill__use` / `skill__read_file` / `skill__run_script`：参数与结果摘要正确；`skill__use` 首行展示 `# Skill: {name}`。
6. MCP 工具（`mcp__server__tool`）与未知工具：通用键值摘要、200 字符截断、`（无参数）`。
7. 空结果展示 `（无输出）`。
8. step 分组：纯文本 step 不输出 step 头；多 step 序号与空行分隔正确；每 step 调用序号从 1 重置；缺失 `step_start` 不输出头且序号连续；缺失 `step_end` 在下一 `step_start` / `run_end` 收尾；缺失配对 `tool_end` 时省略耗时。
9. `run_end.reason === 'max_steps'` 时，块之后仍输出 `[agent] 已达到最大步数，提前停止`。
10. 耗时边界：0ms → `0.00s`，999ms → `1.00s`，1000ms → `1.0s`，59950ms → `60.0s`，60000ms → `1m00s`，119999ms → `1m59s`（不产生 `1m60s`）；负值、`NaN`、`Infinity` → `0.00s`。
11. 输出流约定：`text_delta` 仍只进 stdout；工具块只进 stderr；stdout 无 ANSI、无 `\r`；文本未换行时补一次 `\n`（`你好` → `你好\n`，不重复补）；文本已以 `\n` 结尾时不追加空行；空 `text_delta` 不改变 `pendingLineBreak`。
12. 安全与转义：单行字段中的 `\n`、`\r`、`\x1b`、`\u007f`、`\t` 转义为 `\uXXXX`；多行命令按 `\r\n` / `\n` 切行、孤立 `\r` 转义；截断边界不切断 `\uXXXX` 序列；无法伪造调用头 `[i] ...` 行或 step 头 `── Step n ──`，无法注入终端序列。
13. 敏感信息掩码：`Authorization: Bearer xxx`、`password=xxx`、`--token xxx`、`--pwd xxx`、`--passwd xxx`、`--api_key xxx`、`--apikey xxx`、下划线环境变量（`DB_PASSWORD=xxx`、`AWS_SECRET_ACCESS_KEY=xxx`、`MY_TOKEN_2=xxx`）、`curl -u user:pass`（`-u` 后含冒号的值不区分命令，`sort -u a:b`、`docker run -u 1000:1000` 同样会被掩码）、HTTP(S)/FTP(S) URL 凭据（`https://ghp_xxx@github.com/...`、`https://user:pw@host/path`）以及带引号含空格的值（`--password "my secret"`、`password="a b c"`、`Authorization: Bearer "abc def"`）在参数与结果摘要中整体替换为 `***`；无冒号的 `sort -u names.txt` 不受影响；`ssh://git@host/repo`、`postgres://app@db:5432/x`、SCP 风格 `git@github.com:org/repo.git` 保持原样；工具名不受影响；失败摘要同样掩码。
14. 摘要截断标记统一：参数、成功摘要、失败摘要超长时均行内追加 `…（已省略 N 字符）`，不出现裸 `…`（状态行按显示列宽截断不适用本条，仍使用裸 `…`；与 5.3 摘要叠加时只保留一个 `…`）；省略标记不计入 120 / 200 / 300 字符预算；命令块省略行不计入 6 行与 500 字符预算；多行入参续行缩进 6 空格。

### 9.2 TTY（动态状态行，注入假写入器、假时钟与假环境）

1. `tool_start` 立即渲染状态行：含工具名、`执行中`、`0.00s` 初始耗时、参数单行摘要；首次渲染前输出 `\x1b[?25l`。
2. 推进假时钟并触发刷新回调：状态行以 `\r\x1b[2K` 开头重绘，耗时更新。
3. `tool_end` 顺序：停定时器 → `\r\x1b[2K` → `\x1b[?25h` → 输出调用块。
4. 超宽截断：按注入列宽（如 40）截断，CJK 字符按 2 列计算，不切坏代理对，末尾带 `…`。
5. 取消路径：abort 后 `dispose()` 清理定时器、清除动态行、恢复光标，且后续输出正常。
6. 工具抛出异常 / `run_end` 异常结束：同样完成清理。
7. 连续工具调用：上一个结束后动态行已清、光标已恢复，下一个开始时重新隐藏并渲染。
8. 启用条件：仅断言 `stderr` TTY 与环境变量组合——`CI=true` / `TERM=dumb` / `stderr` 非 TTY 时不启用，`stderr` TTY 且环境正常时启用；`shouldEnableStatusLine` 不读取 `stdin`（§6.1 矩阵为说明性描述）；非 TTY 时 StatusLine 不产生任何 ANSI 输出。
9. 退出兜底：模拟 `process` exit 回调，光标仍隐藏时写出 `\x1b[?25h`；已恢复后不重复写出。
10. 文本未换行时先补 `\n` 再渲染状态行，确保 `\r\x1b[2K` 不擦除模型文本。

### 9.3 兼容性

1. 管道输入保持逐行处理语义，续行功能、`/exit`、`/clear` 行为不变。
2. 工具执行期间不调用 `rl.pause()` / `rl.resume()`（通过假 readline 或调用约定断言）。
3. `streamTurn` 现有 `finally` 补换行断言（如 `'部分\n'`）继续通过。

## 10. 实施步骤与验收

### 阶段 1：方案 B（摘要与调用块，非 TTY 路径）

1. 在 `src/cli.ts` 新增 `escapeControlChars`、`maskSensitiveText`、`truncateByChars`、`displayWidth`、`truncateByWidth`、`formatDuration`、`summarizeToolInput`、`summarizeToolResult`。
2. 重构 `streamTurn` 的 step / 工具事件渲染为调用块格式（含事件缺失容错与 `pendingLineBreak`），暂不实现动态行。
3. 更新现有 CLI 测试并补齐 9.1、9.3 用例。
4. 验收：`pnpm typecheck && pnpm test && pnpm build` 通过；管道运行 CLI 人工确认输出格式与 7.2 一致。

### 阶段 2：方案 D（TTY 状态行）

1. 实现 `shouldEnableStatusLine` 与 `StatusLine`（渲染、刷新定时器、光标管理、`dispose()`），依赖全部可注入。
2. 接入 `streamTurn` 的 `tool_start` / `tool_end` / `finally`，并在 `main` 注册 `process.on('exit')` 光标兜底。
3. 补充 9.2 用例。
4. 验收：`pnpm typecheck && pnpm test && pnpm build` 通过。

### 阶段 3：人工验收与收尾

1. 真实终端按第 12 节人工验收清单逐项验证（含 CI/TERM=dumb、管道、取消路径、窄终端、CJK）。
2. 确认无无关文件（如 `.workbuddy/`）进入提交，全量测试通过后更新 PR 验收项。

## 11. 注意事项与常见问题排查

### 11.1 注意事项

- **先切行再清洗，先清洗再截断**：`escapeControlChars` 会把控制字符展开为多字符 `\uXXXX`；单行字段先转义再按输出码点截断，多行字段先按 `\r\n`/`\n` 切行再逐行处理，否则真实换行会被转义；截断边界不得切断 `\uXXXX` 序列（回退到序列起点前）。`edit_file` 先对 `oldString` / `newString` 各截断至 80 码点，再组装整行按 200 码点兜底截断。
- **长度预算独立于 `sanitizeLogField`**：单行 ≤ 200、成功摘要 ≤ 120、失败摘要 ≤ 3 行且 ≤ 300（含行间换行分隔符），均按清洗后输出码点计数，省略标记 `…（已省略 N 字符）` 不计入这些预算；命令块 ≤ 6 行且 ≤ 500（省略行不计入 6 行与 500 字符预算）；省略计数 N 为截断前（清洗后）被省略的码点数；参数、成功摘要、失败摘要的截断标记统一为行内 `…（已省略 N 字符）`，不使用裸 `…`（状态行按列宽截断除外）。
- **代理对与组合字符**：所有按码点或显示宽度的截断都要避免把高位代理与低位代理拆开；宽度函数只覆盖第 6.2 节限定范围，不对 emoji / ZWJ / 变体选择符做承诺。
- **耗时档位**：先按未取整毫秒判定档位再在档位内取整；`< 60s` 四舍五入允许 `999ms → 1.00s`、`59.95s → 60.0s` 跨档展示，`≥ 60s` 按整秒向下取整避免 `1m60s`（`119999ms → 1m59s`）；负值 / `NaN` / `Infinity` 统一展示 `0.00s`。
- **不暂停 readline**：`rl.pause()` 会让 raw 模式下的 Ctrl+C 失效，默认不调用；接受用户输入回显与动态行的短暂混排，由 200ms 整行重绘自愈。
- **凭据泄露风险**：输出完整命令与结果首行会扩大敏感信息暴露面（如 `curl -H "Authorization: Bearer ..."`、`--password=xxx`、`.env` 内容）。`maskSensitiveText` 对常见明文模式做 best-effort 掩码，覆盖带引号含空格的参数、下划线环境变量、`-u`/`--user` 后含冒号的值与 HTTP(S)/FTP(S) URL 凭据（可能误掩同类含冒号参数，属可接受的安全侧偏差；纯用户名 URL 与 SCP 风格不处理），但仍不能保证覆盖未加引号且含空格的值或其他自定义密钥格式；失败原因同样会被掩码，可能出现“原因显示为 `***`”；后续可通过 `--quiet` 进一步收敛输出，使用敏感凭据时仍建议改用环境变量或配置文件。
- **定时器与光标清理**：`tool_end`、`AbortError`、任意异常、`streamTurn` 的 `finally` 都要停表并恢复光标；`main` 的 `process.on('exit')` 作为最后兜底；定时器回调内再检查“是否仍有活动调用”，防止清除后仍写入。
- **不泄露全文**：结果摘要只取首行/前几行，避免把大输出刷到终端；全文仍保留在会话中供模型使用。
- **非 TTY 输出稳定性**：非 TTY 路径禁止出现 `\r`、`\x1b`，耗时在注入时钟的测试中固定。

### 11.2 常见问题排查

| 现象 | 可能原因 | 排查方式 |
|------|----------|----------|
| 看不到动态状态行 | stderr 被重定向、非 TTY、`CI` 已设置或 `TERM=dumb` | 检查 `2>` 重定向、`TERM`、`CI` 环境变量；属预期降级 |
| CI 日志出现动态行 | 未按 `CI` / `TERM=dumb` 降级 | 检查 `shouldEnableStatusLine` 的环境判断 |
| 动态行残留半行 | 结束前未先 `\r\x1b[2K` 清行，或异常路径未清理 | 检查 `tool_end` 与 `dispose()` 的清理顺序 |
| 光标消失 | `\x1b[?25h` 未发送、异常路径漏恢复或进程异常退出 | 检查光标标记、`finally` 与 `process.on('exit')` 兜底；终端可用 `reset` 恢复 |
| 状态行与用户输入混排 | readline 回显与动态行冲突（预期行为） | 无需 pause；等待下一次 200ms 整行重绘清除 |
| 模型文本被状态行擦除 | 未先补 `\n` 就写 `\r\x1b[2K` | 检查 `pendingLineBreak` 补偿时机 |
| 输出行错位 | 宽度计算未考虑 CJK 全角或终端列宽变化 | 检查 `displayWidth`；每次刷新重新读取列宽 |
| 测试断言不稳定 | 使用了真实时钟、真实定时器或未注入环境 | 注入假时钟/假定时器/假环境，断言前推进固定时长 |
| 工具失败但看不到原因 | 结果摘要未处理 `isError` 分支或未清洗 | 检查 `summarizeToolResult` 的失败分支与事件字段 |
| 失败原因显示为 `***` | 失败摘要经过 `maskSensitiveText`，消息含 `token=` / `password:` 等敏感模式 | 检查掩码规则；该行为属预期保护，需查看完整错误时查看会话或日志 |
| 错误码未展示 | `result.content` 只有 `error.message` | 属当前设计（核心库零改动）；如需错误码需后续扩展 `ToolResult` |

## 12. 关键节点校验清单

- [ ] 非 TTY 输出格式确定，不含 ANSI 与 `\r`（耗时在注入时钟的测试中固定）。
- [ ] TTY 下工具结束后无动态行残留、光标可见；`process.on('exit')` 兜底生效，光标隐藏状态按 writer 隔离且 `dispose()` 后清除。
- [ ] `tool_end` 顺序严格为：停定时器 → 清行 → 恢复光标 → 输出调用块。
- [ ] 所有模型/工具可控字段经 `maskSensitiveText` → `escapeControlChars` → 显式截断；单行字段 ≤ 200 字符，命令块 ≤ 6 行且 ≤ 500 字符（省略行不计入），失败摘要 ≤ 3 行且 ≤ 300 字符（含行间换行符）；成功/失败/参数摘要截断统一行内追加 `…（已省略 N 字符）`，省略标记不计入 120 / 200 / 300 字符预算（状态行按列宽截断仍用裸 `…` 且不出现双标记）；多行字段按 `\r\n`/`\n` 切行后逐行处理、续行缩进 6 空格；截断不切断 `\uXXXX` 序列；`edit_file` 先 80 码点再整行 200 码点兜底。
- [ ] 耗时口径：`< 60s` 档位内四舍五入，`≥ 60s` 按整秒向下取整（`119999ms → 1m59s`），负值 / `NaN` / `Infinity` → `0.00s`。
- [ ] 纯文本 step 不输出 step 头；每 step 调用序号从 1 开始；空行按「本轮是否已输出过调用块」判定；缺失 `step_start` / `step_end` / 配对 `tool_end` 时按 5.1 容错（未配对 `tool_end` 仍展示参数与结果摘要）。
- [ ] 输出 step 头、状态行或调用块前若 stdout 有未换行文本，先补 `\n` 且不重复补换行；空 `text_delta` 不改变 `pendingLineBreak`。
- [ ] `run_end.reason === 'max_steps'` 提示行保留并有测试覆盖。
- [ ] 工具执行期间不调用 `rl.pause()`，Ctrl+C 取消正常；取消、异常、`max_steps` 三种结束路径均完成终端清理，后续输入正常。
- [ ] 敏感模式（Bearer / password / token 等，含带引号含空格的值）被掩码为 `***`；失败摘要同样掩码。
- [ ] stdout 只含模型文本；stderr 只含状态/工具块/错误。
- [ ] 现有管道逐行语义、续行功能、`/exit`、`/clear` 行为不变。
- [ ] `pnpm typecheck`、`pnpm test`、`pnpm build` 全部通过。
- [ ] 真实终端人工验收：长耗时命令动态计时、多步多工具、失败工具、窄终端截断、CJK 输出、CI/TERM=dumb 降级、管道输出。

## 13. 后续可选扩展（不在本次范围）

- 方案 C：`--verbose` / `--quiet` 分级开关与配置项。
- 查看最近一次工具完整输出的 REPL 指令（如 `/last-tool`）。
- 并行工具调用支持后，将单状态行扩展为多行活动调用面板。
- 若后续需要展示错误码，可在核心库为 `ToolResult` 增加可选 `code` 字段。
