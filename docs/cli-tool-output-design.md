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
- 不修改 `AgentEvent`、`ToolResult` 等核心类型，不修改 `src/agent.ts`。
- 不改变现有约定：stdout 只输出模型文本，工具/状态/错误全部输出到 stderr。

## 3. 约束与设计原则

1. **零新增依赖**：动态行只使用 `\r`、`\x1b[2K`、`\x1b[?25l`、`\x1b[?25h` 四个最小 ANSI 序列；宽度与耗时格式化自行实现。
2. **输出流分工不变**：`text_delta` 写 stdout；step 头、调用块、动态状态行、错误写 stderr。
3. **安全清洗统一入口**：所有来自模型或工具的字段（工具名、参数、结果摘要、错误文本）都必须经过 `sanitizeLogField`（转义控制字符，防伪造日志行与 ANSI 注入），再做截断与排版。
4. **非 TTY 自动降级**：当 stderr 不是 TTY（管道、重定向、测试环境）时，不输出任何 ANSI 序列、不启用定时刷新，直接输出确定性的方案 B 调用块。
5. **可测试**：渲染器通过 `CliWriters` 注入输出目标，通过可注入的时钟与刷新定时器控制耗时和刷新，保证单测确定性。
6. **耗时由 CLI 侧测量**：按 `call.id` 配对 `tool_start` / `tool_end` 计算墙钟耗时，不改核心事件。
7. **格式化逻辑集中**：耗时、宽度截断、参数摘要、结果摘要各自只有一个入口函数，禁止在渲染分支里散落零散实现。

## 4. 总体架构

在 `streamTurn` 内新增三层逻辑，保持 `for await (const event of agent.run(...))` 的单向消费模型：

```
AgentEvent 流
   │
   ├─ 状态跟踪：当前 step、本 step 工具序号、本 step 是否写过文本、活动调用表(callId → {startTime, call})
   │
   ├─ 摘要提取
   │    ├─ summarizeToolInput(name, input) → 多行入参展示
   │    └─ summarizeToolResult(name, result) → 单行结果/错误摘要
   │
   └─ 渲染
        ├─ StatusLine（仅 stderr 为 TTY）：单行覆写、计时刷新、光标管理
        └─ BlockWriter：输出 step 头与调用块（追加写，不可回退）
```

生命周期：

- `tool_start`：记录计时；TTY 下启动状态行（立即渲染 + 200ms 定时刷新）。
- `tool_end`：停止计时；TTY 下清除状态行并恢复光标；输出调用块。
- `step_end` / `run_end` / 异常 / 取消：兜底停止定时器、清除动态行、恢复光标。
- `streamTurn` 的 `finally` 中调用渲染器 `dispose()`，保证任何退出路径无残留。

## 5. 方案 B：调用块输出规范

### 5.1 step 分组头

- 仅在某个 step **第一次出现 `tool_start`** 时输出 step 头，避免纯文本回答的 step 输出空标题。
- 事件流不预知该 step 的调用总数（`tool_start` 逐个到达），因此头部不显示总数，只在调用头显示递增序号 `[i]`（每个 step 从 1 开始）。
- step 头格式：`── Step {n} ──`。
- 相邻 step 块之间输出一个空行；同一轮的第一个块前不输出空行。
- 若本 step 在工具调用前已经通过 `text_delta` 向 stdout 输出过文本，且文本未以换行结尾，则先向 stdout 补一个 `\n` 并复位“本 step 已写文本”标记，避免 step 头与模型文本粘连在同一行。

### 5.2 调用块格式

```
── Step 2 ──
[1] run_shell 完成 1.2s
    $ python3 scripts/search.py --book "专注的真相"
    → 命中 12 条划线，已写入 /tmp/notes.json
[2] read_file 失败 0.02s
    path=skills/weread/SKILL.md offset=1 limit=80
    ! TOOL_FILE_NOT_FOUND: Skill file not found: SKILL.md
```

排版规则（固定，禁止视情况漂移）：

| 位置 | 前缀 | 说明 |
|------|------|------|
| 调用头 | `[i] ` | `[序号] 工具名 完成|失败 耗时`，单行 |
| 入参行 | 4 空格缩进 | `run_shell` / `skill__run_script` 首行以 `$ ` 开头；其余工具以 `key=value` 对展示；多行时后续行再缩进 4 空格 |
| 成功结果 | 4 空格 + `→ ` | 单行摘要 |
| 失败结果 | 4 空格 + `! ` | 错误摘要，最多 3 行 |

### 5.3 参数摘要规则

所有值先经 `sanitizeLogField` 清洗，再按下列规则组装；`undefined` 字段不展示。

| 工具 | 入参展示 | 截断规则 |
|------|----------|----------|
| `run_shell` | `$ {command}`；显式传入 `cwd` 时追加 `cwd={cwd}`；`timeoutMs` 不展示 | 最多 6 行；总字符数 ≤ 500；超出在末尾追加 `…（已省略 N 字符）` |
| `read_file` | `path={path}`；显式传入时追加 `offset={offset}` `limit={limit}` | 单行 ≤ 200 字符 |
| `write_file` | `path={path}`；内容不展示全文，展示 `content={N} 行/{M} 字节`；`overwrite=true` 时追加 | 单行 ≤ 200 字符 |
| `edit_file` | `path={path}`；`oldString` / `newString` 各取首个非空行，截断至 80 字符并带引号；`replaceAll=true` 时追加 | 单行 ≤ 200 字符 |
| `delete_file` | `path={path}` | 单行 ≤ 200 字符 |
| `skill__use` | `name={name}` | 单行 ≤ 200 字符 |
| `skill__read_file` | `name={name}` `path={path}`；显式 `offset` / `limit` 时追加 | 单行 ≤ 200 字符 |
| `skill__run_script` | `$ {name}/{script}`；`args` 以 JSON 展示；`timeoutMs` 不展示 | 单行 ≤ 200 字符 |
| `mcp__*` | 通用：`key=value` 按键名排序拼接，值非字符串时 `JSON.stringify` | 单行 ≤ 200 字符 |
| 其他 / 未知工具 | 通用：同 `mcp__*`；`input` 为空对象时展示 `（无参数）` | 单行 ≤ 200 字符 |

通用规则：

- 多行字符串（命令、oldString 等）中的 `\n` 在排版时按实际换行输出并逐行缩进；控制字符仍由 `sanitizeLogField` 转义为 `\uXXXX`。
- 截断按 Unicode 码点处理，禁止切断代理对。
- 未知工具不猜测语义，统一走通用键值摘要。

### 5.4 结果摘要规则

输入为 `result.content`（已由 `agent.ts` 的 `stringifyToolOutput` 转为字符串）与 `result.isError`。

**成功（`isError === false`）**：

| 工具 | 摘要来源 | 展示 |
|------|----------|------|
| `run_shell` / `skill__run_script` | 输出文本 | 首个非空行，截断至 120 字符；无输出展示 `（无输出）` |
| `read_file` / `skill__read_file` | 带行号的文本 | 统计非空行数展示 `共 N 行`；若结果含截断/续读提示，追加 `（已截断）` |
| `write_file` | JSON `{path, bytes, lines, created}` | `写入 N 行（M 字节）`；`created=true` 时前缀 `新建 ` |
| `edit_file` | JSON `{path, replacements, lines, diff}` | `替换 K 处（第 L 行）`，行号取 `lines` 前 3 个 |
| `delete_file` | JSON `{path, deleted}` | `已删除 {path}` |
| `skill__use` | SKILL.md 正文与元数据 | 首个非空行（通常为标题），截断至 120 字符 |
| `mcp__*` / 其他 | 任意文本 | 首个非空行，截断至 120 字符；空字符串展示 `（无输出）` |
| JSON 解析失败时 | — | 回退为“首个非空行截断至 120 字符”，不得抛错 |

**失败（`isError === true`）**：

- 统一展示 `result.content` 的前 3 个非空行，总字符数 ≤ 300，超出追加 `…`；每行经清洗并逐行缩进。
- 不按工具定制失败摘要：工具抛出的错误消息本身就是最准确的失败原因（例如 `Shell command failed (exit code 1)`、`TOOL_EDIT_NOT_UNIQUE` 等）。

### 5.5 耗时格式

耗时 = `tool_end` 时刻与 `tool_start` 时刻的差值（单调时钟，可注入）。

| 范围 | 格式 | 示例 |
|------|------|------|
| `< 1s` | 保留 2 位小数 | `0.03s` |
| `1s ≤ d < 60s` | 保留 1 位小数 | `1.2s` |
| `≥ 60s` | `m` 分 `ss` 秒 | `1m05s` |

## 6. 方案 D：TTY 实时状态行规范

### 6.1 启用条件

仅当 `writers.stderr` 具备 TTY 能力（`isTTY === true`）时启用。判断逻辑封装为 `isTtyWriter(writer)`，测试注入的普通对象默认为非 TTY。

- 启用时：工具执行期间显示动态状态行，结束后清除并输出调用块。
- 未启用时：跳过所有动态行逻辑，只输出调用块，不产生 `\r` 与任何 ANSI 序列。

### 6.2 状态行内容与刷新

格式（单行）：

```
… {工具名} 执行中 {耗时}  {参数单行摘要}
```

- 工具名、参数单行摘要均经清洗；参数摘要复用方案 B 的 `summarizeToolInput`，折叠为单行（换行替换为空格）。
- 显示宽度按终端列宽（`stderr.columns`，取不到时默认 80）截断，超宽时末尾以 `…` 结尾；宽度计算需按显示列宽：CJK 全角与全角标点计 2 列，组合字符计 0 列，其余计 1 列。
- 首次渲染在 `tool_start` 时立即执行；之后每 200ms 刷新一次耗时。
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

需要处理的是**执行期间用户按键的本地回显**：readline 在终端原始模式下会回显用户输入，可能与动态行混排。处理策略：

- 推荐：在工具执行期间调用 `rl.pause()` 暂停输入消费，结束后 `rl.resume()`；暂停期间按键不会触发回显与数据事件。
- 兜底：若实测发现暂停导致输入丢失或 Ctrl+C 行为异常，则取消暂停策略，接受短暂回显冲突——动态行每 200ms 整行清除重绘，冲突会自行消失。
- 该协作通过 `streamTurn` 的可选回调（如 `onToolActiveChange(active: boolean)`）传递给 `main`，不把 readline 依赖带入渲染层。

### 6.5 取消与异常路径

- Ctrl+C 触发 `AbortController.abort()` 后，`agent.run` 抛 `AbortError`，`streamTurn` 的 `catch` 输出 `[error] 操作已取消`，`finally` 调用渲染器 `dispose()`：停定时器、清动态行、恢复光标。
- 取消可能发生在工具执行中，此时不会收到对应 `tool_end`：活动调用表在 `dispose()` 时整体清空，不等待配对。
- `max_steps`、网络错误、渲染过程自身异常同样走 `dispose()`，保证终端状态可恢复。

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
    → # WeRead Skill
[2] run_shell 完成 2.4s
    $ python3 scripts/search.py --book "专注的真相"
    → 命中 12 条划线，已写入 /tmp/notes.json

── Step 2 ──
[1] read_file 完成 0.02s
    path=/tmp/notes.json limit=200
    → 共 120 行
[2] run_shell 失败 0.8s
    $ curl http://127.0.0.1:9/notes
    ! Shell command failed (exit code 7)
      curl: (7) Failed to connect to 127.0.0.1 port 9
```

### 7.2 非 TTY（管道 / 重定向）

输出内容与 7.1 的最终块完全一致，区别仅在于：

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

## 8. 实现改动清单

仅改 CLI 层与测试，核心库零改动。

### 8.1 `src/cli.ts`

| 改动项 | 说明 |
|--------|------|
| 扩展 `TextWriter` / `CliWriters` 类型 | 允许 stderr 可选携带 `isTTY?: boolean`、`columns?: number`；`process.stderr` 天然满足，测试注入对象默认非 TTY |
| 新增 `formatDuration(ms)` | 唯一耗时格式化入口，按 5.5 规则 |
| 新增 `displayWidth(text)` / `truncateByWidth(text, maxCols)` | 唯一宽度计算与截断入口，处理 CJK 宽度与代理对 |
| 新增 `summarizeToolInput(name, input)` | 按 5.3 规则生成多行入参文本；内部使用 `sanitizeLogField` |
| 新增 `summarizeToolResult(name, result)` | 按 5.4 规则生成结果/错误摘要；内部使用 `sanitizeLogField` |
| 新增 `StatusLine`（内部类或工厂函数） | 管理动态行渲染、计时刷新、光标显隐、`dispose()`；构造时可注入 clock / setInterval / clearInterval |
| 重构 `streamTurn` | 维护 step 状态（当前 step、调用序号、本 step 是否写过文本、活动调用表）；处理 `step_start` / `tool_start` / `tool_end` / `step_end` / `run_end`；保留 `text_delta` 与错误处理逻辑；`finally` 调用 `dispose()` |
| 新增 `streamTurn` 可选参数 | 注入渲染选项（如自定义时钟、`onToolActiveChange` 回调），保持现有调用签名兼容 |
| `runRepl` / `main` | 透传 `onToolActiveChange` 到 readline 的 `pause()` / `resume()`；`main` 中 `writers.stderr` 已是 `process.stderr`，无需额外适配 |

### 8.2 不改动

- `src/types.ts`、`src/agent.ts`（事件结构与执行流程不变）
- `src/config/*`（本次不新增配置项）
- `CLI_USAGE`（本次不新增命令行参数）
- `sanitizeLogField` 现有语义与 200 字符上限（复用于所有字段）

### 8.3 测试 `test/cli.test.ts`

- 更新现有断言：`[tool] xxx 开始/完成/失败` 改为新的 step 头 + 调用块格式；原“清洗工具名与路径”用例保留并扩展到参数与结果清洗。
- 新增用例见第 9 节。

## 9. 测试设计

所有测试不访问网络、不使用真实定时器等待，TTY 与时钟全部注入。

### 9.1 非 TTY（块格式，确定性输出）

1. `run_shell` 成功：多行命令展示、结果首行摘要、耗时格式正确。
2. `run_shell` 失败：展示错误前 3 行与 `! ` 前缀。
3. `read_file`：`path` 与显式 `offset`/`limit` 展示，结果行数摘要。
4. `write_file` / `edit_file` / `delete_file`：JSON 结果摘要解析正确（含 `created`、`replacements`、`lines`）。
5. `skill__use` / `skill__read_file` / `skill__run_script`：参数与结果摘要正确。
6. MCP 工具（`mcp__server__tool`）与未知工具：通用键值摘要、200 字符截断。
7. 空结果展示 `（无输出）`；`input` 为空对象展示 `（无参数）`。
8. step 分组：纯文本 step 不输出 step 头；多 step 序号与空行分隔正确；每 step 调用序号从 1 重置。
9. 耗时边界：0ms → `0.00s`，999ms → `1.00s`（四舍五入后按 1s 档，需在实现中明确先判定再格式化），59.95s → `1m00s`。
10. 输出流约定：`text_delta` 仍只进 stdout；工具块只进 stderr；stdout 无 ANSI、无 `\r`。
11. 安全：工具名、参数、结果中注入 `\n`、`\x1b`、`\r`、`\u007f` 均被转义，无法伪造 `[tool]` 行或注入终端序列。

### 9.2 TTY（动态状态行，注入假写入器与假时钟）

1. `tool_start` 立即渲染状态行：含工具名、`执行中`、`0.0s` 初始耗时、参数单行摘要；首次渲染前输出 `\x1b[?25l`。
2. 推进假时钟并触发刷新回调：状态行以 `\r\x1b[2K` 开头重绘，耗时更新。
3. `tool_end` 顺序：停定时器 → `\r\x1b[2K` → `\x1b[?25h` → 输出调用块。
4. 超宽截断：按注入列宽（如 40）截断，CJK 字符按 2 列计算，不切坏代理对，末尾带 `…`。
5. 取消路径：abort 后 `dispose()` 清理定时器、清除动态行、恢复光标，且后续输出正常。
6. 工具抛出异常 / `run_end` 异常结束：同样完成清理。
7. 连续工具调用：上一个结束后动态行已清、光标已恢复，下一个开始时重新隐藏并渲染。
8. 非 TTY 时 StatusLine 不产生任何 ANSI 输出（对比测试）。

### 9.3 REPL 协作

1. `onToolActiveChange(true/false)` 在工具执行前后各触发一次，且异常路径也触发 `false`。
2. 管道输入（非交互）下不改变逐行处理与续行语义。
3. `rl.pause()` / `rl.resume()` 调用顺序正确（通过注入假回调断言）。

## 10. 实施步骤与验收

### 阶段 1：方案 B（摘要与调用块，非 TTY 路径）

1. 在 `src/cli.ts` 新增 `formatDuration`、`displayWidth`、`truncateByWidth`、`summarizeToolInput`、`summarizeToolResult`。
2. 重构 `streamTurn` 的 step / 工具事件渲染为调用块格式，暂不实现动态行。
3. 更新现有 CLI 测试并补齐 9.1 用例。
4. 验收：`pnpm typecheck && pnpm test && pnpm build` 通过；管道运行 CLI 人工确认输出与 7.2 一致。

### 阶段 2：方案 D（TTY 状态行）

1. 实现 `StatusLine`（渲染、刷新定时器、光标管理、`dispose()`），依赖全部可注入。
2. 接入 `streamTurn` 的 `tool_start` / `tool_end` / `finally`。
3. 补充 9.2 用例。
4. 验收：`pnpm typecheck && pnpm test && pnpm build` 通过。

### 阶段 3：REPL 协作与人工验收

1. 接入 `onToolActiveChange` 与 `rl.pause()` / `rl.resume()`。
2. 补充 9.3 用例。
3. 真实终端人工验收清单见第 12 节。
4. 验收：全量测试通过；人工验收清单全部勾选。

## 11. 注意事项与常见问题排查

### 11.1 注意事项

- **先清洗再截断**：`sanitizeLogField` 会把控制字符展开为多字符 `\uXXXX`，必须清洗后再做长度/宽度截断，否则可能截断转义序列本身。
- **代理对与组合字符**：所有按码点或显示宽度的截断都要避免把高位代理与低位代理拆开。
- **耗时档位边界**：`formatDuration` 先四舍五入到目标精度再决定档位，避免出现 `60.0s` 或 `1m00s` 与 `59.9s` 并存的歧义。
- **定时器清理**：`tool_end`、`AbortError`、任意异常、`streamTurn` 的 `finally` 都要停表；定时器回调内再检查“是否仍有活动调用”，防止清除后仍写入。
- **不泄露全文**：结果摘要只取首行/前几行，避免把大输出或敏感内容刷到终端；全文仍保留在会话中供模型使用。
- **非 TTY 输出稳定性**：非 TTY 路径禁止出现 `\r`、`\x1b`，保证日志采集与测试断言稳定。

### 11.2 常见问题排查

| 现象 | 可能原因 | 排查方式 |
|------|----------|----------|
| 看不到动态状态行 | stderr 被重定向或不是 TTY | 检查 `2>` 重定向、CI 环境；属预期降级 |
| 动态行残留半行 | 结束前未先 `\r\x1b[2K` 清行，或异常路径未清理 | 检查 `tool_end` 与 `dispose()` 的清理顺序 |
| 光标消失 | `\x1b[?25h` 未发送或异常路径漏恢复 | 检查光标状态标记与 `finally`；终端可用 `reset` 恢复 |
| 状态行与用户输入混排 | readline 回显与动态行冲突 | 确认已调用 `rl.pause()`；或等待下一次刷新整行清除 |
| 输出行错位 | 宽度计算未考虑 CJK 全角或终端列宽变化 | 检查 `displayWidth`；每次刷新重新读取列宽 |
| 测试断言不稳定 | 使用了真实时钟或真实定时器 | 改为注入假时钟/假定时器，或断言前推进固定时长 |
| 工具失败但看不到原因 | 结果摘要未处理 `isError` 分支或未清洗 | 检查 `summarizeToolResult` 的失败分支与事件字段 |

## 12. 关键节点校验清单

- [ ] 非 TTY 输出与第 5、7.2 节规范逐字符一致，不含 ANSI 与 `\r`。
- [ ] TTY 下工具结束后无动态行残留、光标可见。
- [ ] `tool_end` 顺序严格为：停定时器 → 清行 → 恢复光标 → 输出调用块。
- [ ] 所有模型/工具可控字段均经 `sanitizeLogField`；单行字段 ≤ 200 字符，命令块 ≤ 6 行且 ≤ 500 字符，失败摘要 ≤ 3 行且 ≤ 300 字符。
- [ ] 纯文本 step 不输出 step 头；每 step 调用序号从 1 开始；step 间有空行。
- [ ] 工具执行前若 stdout 已有未换行文本，step 头从新行开始。
- [ ] Ctrl+C 取消、异常、`max_steps` 三种结束路径均完成终端清理，后续输入正常。
- [ ] stdout 只含模型文本；stderr 只含状态/工具块/错误。
- [ ] 现有管道逐行语义、续行功能、`/exit`、`/clear` 行为不变。
- [ ] `pnpm typecheck`、`pnpm test`、`pnpm build` 全部通过。
- [ ] 真实终端人工验收：长耗时命令动态计时、多步多工具、失败工具、窄终端截断、CJK 输出、管道输出。

## 13. 后续可选扩展（不在本次范围）

- 方案 C：`--verbose` / `--quiet` 分级开关与配置项。
- 查看最近一次工具完整输出的 REPL 指令（如 `/last-tool`）。
- 并行工具调用支持后，将单状态行扩展为多行活动调用面板。
