# 原生支持官方 Agent Skills：轻量核心实现 + 独立外挂演进（v3）

> 状态：方案设计，已按本文在 `feature/native-agent-skills` 分支完成第一段实现。
> 本文合并了 `docs/decisions/agent-skills-native-design-v2.md` 的工程决策与 `docs/decisions/agent-skills-native-design.md` 的大白话表达；原文档已归档到 `docs/decisions/` 作为决策记录。
> 与 v2 的关键差异：**彻底不加载 `tools.mjs` 或任何 Skill 侧模块**（检测到只告警并给出通用迁移方向），不设 `skills.code.enabled`；同时补齐费曼式讲解、实现级配置、错误码、破坏性变更、测试与实施步骤。
> 参考规范：[Agent Skills Specification](https://agentskills.io/specification)。
> 硬约束（沿用 `AGENT.md`）：不引入 Agent / Harness 框架；核心库运行时只依赖 `yaml`；纯 ESM + 原生 TS（仅可擦除语法）；公共 API 从 `src/index.ts` 导出；测试不访问真实网络与真实模型；工具失败转成 `isError` 结果交还模型，不中断对话；项目 / 本地层的 Skill 目录与安全配置默认不被信任，需显式授权。

---

## 0. 先用人话讲清楚（费曼版）

### 0.1 一个 Skill 到底是什么

按照官方规范，一个 Skill 就是一个文件夹，最少有一份 `SKILL.md`，还可以带三类东西：

```
某个技能文件夹/
├── SKILL.md        ← 封面标签 + 使用说明书
├── scripts/        ← 能实际干活的小程序
├── references/     ← 用到时再翻的参考资料
├── assets/         ← 模板、数据表、图片等素材
└── ...             ← 规范允许其他任意附加文件
```

- `SKILL.md` 开头用 `---` 包起来的那段叫 **frontmatter**，可以理解为「封面标签」，写着技能名字、用途、许可证、环境要求等。
- 标签下面是**正文说明书**，告诉 AI 这个技能怎么用、有哪些步骤、有哪些坑。
- `scripts/`、`references/`、`assets/` 是约定目录，不是强制；Skill 里可以放任意文件，缺这些目录也不应被拒绝加载。

### 0.2 为什么不能把 Skill 一次全塞给 AI

把 AI 的上下文想象成一张书桌：书堆得越多，越难找到真正要用的内容。

官方规范推荐的做法叫**渐进披露**，就像去图书馆：

1. **先看索引卡**：所有 Skill 只先露出「名字 + 一句话用途」，占地方很小；
2. **要用时取书**：判断要用某个 Skill 时，再把它的 `SKILL.md` 正文拿出来看；
3. **要翻附录再翻**：正文里提到某个参考资料或某个脚本，才去读那一页、跑那一个程序。

这样哪怕装了很多 Skill，平时也只占「索引卡」那点空间。

### 0.3 本方案怎么做：一个前台、三个按钮、一个未来的外挂车间

- **前台（核心库）**：只做四件事——认得出 Skill 文件夹、把索引卡放进提示词、提供三个通用按钮、把官方 `scripts/` 安全地跑起来。
- **三个通用按钮**：所有 Skill 共用，数量永远是 3 个，不随 Skill 增多而膨胀：
  - `skill__use`：给我看某本说明书和它有哪些文件；
  - `skill__read_file`：帮我翻某个文件里的几行；
  - `skill__run_script`：帮我按规则跑 `scripts/` 里的某个小程序。
- **不进主屋的陌生电器**：核心库**绝不把 Skill 自带的代码模块直接加载进主进程**，只执行官方规定的 `scripts/` 子进程。这是 v3 的安全底线。
- **两段式演进**：
  - 第一段：上述能力都在核心库内实现，单独交付即可完整使用；
  - 第二段：将来需要独立进程隔离、远程部署、多用户共享时，另做一个独立包 `packages/skills-mcp`，通过现有的 MCP 配置接入，**核心库一行不用改**。

### 0.4 决策摘要

| 决策点 | 结论 | 理由 |
| --- | --- | --- |
| 落地形态 | **两段式**：第一段核心库内实现；第二段可选独立包 `packages/skills-mcp`（核心零改动） | 第一段单独交付即完整可用；隔离 / 远程 / 多用户有明确演进位，不推翻第一段 |
| Skill 侧模块加载 | **彻底不加载**（不加载 `tools.mjs` 或任何 Skill 自定义模块），检测到只告警并提示迁移 | 主进程加载第三方模块等于「信任即任意代码执行」；能力应走官方 `scripts/` 或标准 MCP |
| `name` 校验 | **严格按官方规范，不合规即告警 + 跳过该 Skill**，不降级加载 | 「name 必须等于父目录名」是规范核心；降级会让命名空间混入大写 / 下划线 |
| 声明式能力清单 | **搁置** | 私有清单格式违背通用原则；与现有 `src/mcp/` 重复；HTTP 执行器撞上「不做内置网络工具」的非目标，且自建防护挡不住 DNS rebinding / TOCTOU |
| `allowed-tools` | 解析、在 `skill__use` 中展示、告警说明「当前不强制」 | 官方标注为实验字段，本轮不做强制拦截 |
| 解释器推断 | 不做 shebang 推断；其他语言必须在可信配置登记 | 避免「猜解释器」带来的不确定行为与隐式依赖 |
| 工具命名 | 三个全局工具 `skill__use` / `skill__read_file` / `skill__run_script` | 数量恒定，不随 Skill 增长；与现有工具重名检测统一 |

一句话总括：**主进程只做解析、索引和三个通用按钮；官方脚本按白名单跑子进程；不往主进程里加载任何 Skill 代码；将来要隔离就外挂一个独立的 MCP 技能服务。**

---

## 1. 范围与非目标

### 1.1 第一段：核心库内实现（本文主体，可独立交付）

1. 按官方规范重写 Skill 解析与校验（含 `name` 必须等于父目录名）。
2. 实现渐进披露：system prompt 只放元数据索引卡，正文与资源通过工具按需获取。
3. 新增三个**全局通用工具**：`skill__use` / `skill__read_file` / `skill__run_script`。
4. 复用现有进程执行内核，安全执行官方 `scripts/`。
5. 彻底移除 Skill 模块加载能力，检测到旧模块文件只告警并提示通用迁移方向。
6. 新增 `skills.*` 配置项并纳入现有信任闸门与配置分层规则。

### 1.2 第二段：可选独立包（本文只定契约，暂不实现）

`packages/skills-mcp`：一个独立进程，实现与第一段相同的三个工具契约，通过现有 `mcp.servers` 配置接入，**核心库零改动**。详见第 4 节。

### 1.3 明确不做

- 声明式能力清单 `skill.capabilities.json` 与 HTTP 白名单执行器（原三方案中的「标准点菜单」，见第 5 节）。
- 在主进程内加载任何 Skill 自定义代码模块（包括 `tools.mjs`）。
- **来源接口抽象**（本地目录之外的压缩包 / Git 仓库来源）。
- **执行器接口抽象**（子进程之外的容器 / 沙箱执行器）。
  - 理由：`AGENT.md` 明确「不做投机性抽象，不为假设的后续需求预留扩展点」；第二段独立包本身就是「来源 / 执行器可替换」的答案，真需要时再抽象。
- `allowed-tools` 的强制拦截（规范标注为实验字段，本轮只解析、展示、告警）。
- shebang 推断解释器；Python 等其他语言通过可信配置登记。
- 技能安装、版本锁定、签名校验、热更新、分发（属于第二段范畴）。
- 内置网络工具（`AGENT.md` 非目标）。

---

## 2. 官方规范要点（实现依据）

### 2.1 目录结构

```
skill-name/
├── SKILL.md          # 必需：元数据 + 说明
├── scripts/          # 可选：可执行代码
├── references/       # 可选：按需阅读的参考文档
├── assets/           # 可选：模板、图片、数据表等素材
└── ...               # 允许任意额外文件与目录
```

`scripts/` / `references/` / `assets/` 是**约定而非强制**：解析层不得因缺少这些目录而拒绝加载；列出资源时也要兼容根目录下直接存放的附加文档。

### 2.2 frontmatter 字段（6 个，缺一不可漏）

| 字段 | 必需 | 约束 | 本轮处理 |
| --- | --- | --- | --- |
| `name` | 是 | 1–64 字符；仅小写字母、数字、连字符；不得以连字符开头或结尾；不得含连续 `--`；**必须等于父目录名** | 严格校验，违规告警 + 跳过该 Skill |
| `description` | 是 | 1–1024 字符，非空；应同时说明「做什么」与「何时用」 | 严格校验，违规告警 + 跳过该 Skill |
| `license` | 否 | 许可证名称或随附许可证文件引用 | 非字符串告警 + 跳过 |
| `compatibility` | 否 | 1–500 字符；环境要求（目标产品、系统依赖、网络需求） | 超长或空字符串告警 + 跳过 |
| `metadata` | 否 | 字符串键 → 字符串值的映射 | 非字符串值告警 + 跳过 |
| `allowed-tools` | 否 | 空格分隔的工具名字符串（**实验字段**） | 解析并在 `skill__use` 返回中展示；**不强制拦截**；存在时告警说明「当前不强制」 |

**规范外字段**：只告警，不拒绝加载（避免规范升级或作者加备注导致整个 Skill 不可用）。

### 2.3 渐进披露三层

| 层级 | 内容 | 预算 | 加载时机 |
| --- | --- | --- | --- |
| 元数据 | `name` + `description` | 约 100 token / Skill | 启动时常驻 system prompt |
| 说明 | `SKILL.md` 正文 | 建议 < 5000 token、< 500 行 | `skill__use` 调用时 |
| 资源 | `scripts/` `references/` `assets/` 等目录下的文件 | 按需 | `skill__read_file` / `skill__run_script` 调用时 |

### 2.4 文件引用约定

`SKILL.md` 正文中引用其他文件时使用**相对 Skill 根目录的路径**（如 `references/REFERENCE.md`、`scripts/extract.py`），且建议只嵌套一层。工具侧必须遵守同一约定：所有路径参数都按 Skill 根目录解析。

### 2.5 官方校验器对照

规范提供 `skills-ref validate ./my-skill`（[agentskills/agentskills](https://github.com/agentskills/agentskills/tree/main/skills-ref)）。**不引入为依赖**，但在写解析层单测时以其规则清单作为对照基准，避免自造宽松规则。

---

## 3. 第一段：核心库实施方案

### 3.1 解析层重写

**先用人话讲**：先看每个 Skill 的「封面标签」是否写对了；写错就跳过这一本并提醒管理员，但不影响书架上其他书。

**位置**：新增 `src/skills/parse.ts`，导出纯函数（输入 `SKILL.md` 内容与目录名，不直接做 IO，便于离线单测），由 `src/skills/registry.ts` 负责读文件后调用。**解析层需从 `src/index.ts` 导出**，供第二段独立包复用（见 4.4）。

**读取策略**：`SKILL.md` 整份读入内存（正文要保留给 `skill__use`），但解析时只处理开头的 frontmatter 到闭合 `---` 即停止，正文原样放入 `body` 不参与 YAML 解析；读取前先对 `SKILL.md` 做 realpath 包含性校验（与 `skill__read_file` / 资源清单口径一致），符号链接逃逸出 Skill 目录则告警 `SKILL_PATH_ESCAPE` 并跳过；大小判定（1 MB 上限，与 `parseYamlConfig` 一致）与读取在同一个 fd 上完成（`openSync` + `fstatSync`），避免 stat→read TOCTOU，超限告警并跳过该 Skill。

**校验流程**（每个 Skill 独立，失败只跳过自身，不影响其他 Skill、不阻断启动）：

1. 文件读不到 / 目录里没有 `SKILL.md` → 静默跳过（不算 Skill）。
2. frontmatter 缺失、未闭合、YAML 解析失败、解析结果不是对象 → 告警 + 跳过。
3. `name` 缺失 / 非字符串 / 不匹配 `^[a-z0-9]+(-[a-z0-9]+)*$` / 长度不在 1–64 / 与父目录名不一致 → 告警 + 跳过。
4. `description` 缺失 / 非字符串 / 空 / 超 1024 字符 → 告警 + 跳过。
5. `license` / `compatibility` / `metadata` / `allowed-tools` 类型或长度不合规 → 告警 + 跳过。
6. 出现规范外字段 → **仅告警，继续加载**。

**明确不做「降级加载」**：不合规的 `name` 一律跳过，不做「提醒后仍然加载」，防止命名空间永久混入大写 / 下划线，也避免工具名和规范模型不一致。

**现有实现差异**（[src/skills/registry.ts](file:///Users/ruanzr/Workspaces/learn-agent/src/skills/registry.ts)）：

- 现有 `SKILL_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/` 允许大写与下划线，与规范冲突 → 替换为严格规则；
- 现有 `parseSkillFile` 在名称不合法时 `throw`，外层 catch 后告警跳过 → **「告警 + 跳过」的骨架保留**，只需收紧规则并补齐字段校验；
- 现有实现允许 frontmatter 缺失（回落目录名）→ 改为跳过（规范要求 `name` / `description` 必填）；
- 现有实现会读取并加载 `tools.mjs` → 本版彻底删除该路径（见 3.5）。

### 3.2 索引卡与提示词

**先用人话讲**：以前是「把每本书全文贴在墙上」，现在墙上只贴每本书的**书名和一句话简介**，真要看内容再喊 `skill__use`。

**改动**：`buildSystemPrompt`（[src/skills/registry.ts](file:///Users/ruanzr/Workspaces/learn-agent/src/skills/registry.ts)）当前把 `name` + `description` + 正文全量拼进 system prompt，改为**只输出索引卡**。

索引卡形态（按 Skill 名排序，保证稳定）：

```
## Available skills

- code-review: Reviews diffs for correctness and style. Use when the user asks for a code review.
- pdf-processing: Extracts text and tables from PDF files, fills PDF forms, and merges multiple PDFs. Use when working with PDF documents.

Call `skill__use` with a skill name to load its full instructions before using it.
```

**索引卡总量上限**（新增）：`skills.indexMaxBytes`，默认 `16384`，上限 `65536`。超限时按 Skill 名排序截断（保留排序靠前的条目），并在提示词末尾保留截断说明、同时告警 `SKILL_INDEX_TRUNCATED`。理由：`description` 单条上限 1024 字符，几十个 Skill 会让 system prompt 常驻上万 token。

**注意**：只有通过 enabled / disabled 过滤且成功解析的 Skill 才能进入索引卡；索引卡与 `skill__use` 必须使用同一份已解析清单，避免「索引里有、调用时找不到」。

### 3.3 三个全局通用工具

**先用人话讲**：不管书架上有多少本技能说明书，AI 面前永远只有三个按钮：看说明、翻某页、跑脚本。按钮的用法写在各自描述里，参数格式固定。

**命名**：全局工具，不带 Skill 名 —— `skill__use`、`skill__read_file`、`skill__run_script`。

- 三个名字都满足 `^[a-zA-Z0-9_-]{1,64}$`（[src/tools/registry.ts](file:///Users/ruanzr/Workspaces/learn-agent/src/tools/registry.ts)）。
- 工具数量恒定为 3，不随 Skill 数量增长，避免工具爆炸。
- 至少成功加载 1 个 Skill 时，三个工具一起注册（即使 `skills.scripts.enabled=false` 也注册 `skill__run_script`，调用时返回明确错误，保证工具列表稳定）；没有加载到任何 Skill 时不注册。
- 与用户自定义工具重名时仍走统一注册检测，冲突即报 `TOOL_ALREADY_REGISTERED`；文档注明这三个名字为保留工具名。

#### `skill__use`

| 项 | 内容 |
| --- | --- |
| 入参 | `{ name: string }`（必填） |
| 返回 | `SKILL.md` 正文 + 元数据（`description` / `license` / `compatibility` / `metadata`）+ 资源清单 + `allowed-tools` 声明（如有） |
| 资源清单 | 列出 Skill 根目录直接子项（`SKILL.md` 自身除外）以及 `scripts/` `references/` `assets/` 下的直接文件：相对路径、类型（文件 / 目录）、字节数；二进制文件标注 `binary`（超过 8 MB 的文件跳过 NUL 扫描，标注 `binary` + `unscanned`，按二进制对待而非伪装为已确认含 NUL，避免扫描开销随资源总大小线性增长） |
| 正文超长 | 超过 `skills.files.maxReadBytes` 时截断并提示「正文过长，请用 `skill__read_file` 分段读取」 |
| 错误 | 未知 Skill → `SKILL_NOT_FOUND`；未启用脚本时**仍可正常调用**（纯知识型 Skill 不受脚本开关影响） |

#### `skill__read_file`

| 项 | 内容 |
| --- | --- |
| 入参 | `{ name: string, path: string, offset?: integer, limit?: integer }` |
| 路径解析 | 相对 Skill 根目录；拒绝绝对路径、`..` 段、越出 Skill 目录的符号链接、兄弟前缀目录（按 realpath 比较）；允许读取 `SKILL.md` 自身以支持分段阅读 |
| 拒绝项 | 目录 → 错误；二进制 → 只给提示不塞内容；超 `skills.files.maxReadBytes` → 只给提示（`SKILL.md` 除外：豁免大小校验，保证 `skill__use` 截断后按 `offset` / `limit` 回读不会撞 `SKILL_FILE_TOO_LARGE`） |
| 二进制判定 | 沿用项目统一规则：**流式全量 NUL 字节检查**（与 `read_file` / `edit_file` 对齐）；不只凭扩展名判定 |
| 行区间 | 未传 `limit` 时用 `skills.files.defaultLimit`（默认 1000，上限 2000），与 `read_file` 一致；行号与输出格式与 `read_file` 对齐，必要时抽取共享工具函数，禁止复制两份格式规则 |
| 错误 | `SKILL_FILE_NOT_FOUND` / `SKILL_PATH_ESCAPE` / `SKILL_FILE_BINARY` / `SKILL_FILE_TOO_LARGE` |

**实现复用**：[src/tools/builtin/workspace.ts](file:///Users/ruanzr/Workspaces/learn-agent/src/tools/builtin/workspace.ts) 的 `createWorkspaceContext` / `resolveWorkspacePath` / `mapFsError` 已实现 realpath 围栏、兄弟前缀目录拒绝、符号链接逃逸拒绝与错误映射 —— 以 Skill 目录为 root 复用，不重写第二套。

#### `skill__run_script`

| 项 | 内容 |
| --- | --- |
| 开关 | `skills.scripts.enabled`，**默认 `false`**；关闭时调用返回 `SKILL_SCRIPT_NOT_ALLOWED`，说明书与参考文档读取不受影响 |
| 入参 | `{ name: string, script: string, args?: string[], timeoutMs?: integer }` |
| 路径约束 | 只接受 `scripts/` 下的相对路径；拒绝 `..`、绝对路径、符号链接逃逸；realpath 必须落在 `<skill>/scripts/` 内 |
| 解释器 | 按扩展名查表：`.mjs` / `.js` → `process.execPath`（当前 Node）；`.sh` → 系统 POSIX shell（规则同 `run_shell` 的 `resolveShell`：仅在 `SHELL` 为已知 POSIX shell 时采用，否则 `/bin/sh`）；其他扩展名必须在可信配置 `skills.scripts.interpreters` 中登记，**未登记即明确报错 `SKILL_INTERPRETER_NOT_REGISTERED`，不猜**；配置不得覆盖内置扩展名映射 |
| 参数 | 数组逐个直传，**不经过命令行拼接 / 不经 Shell**，避免参数被当成命令执行 |
| 工作目录 | 固定为 Skill 根目录（符合规范「相对 Skill 根目录引用资源」） |
| 环境变量 | 默认只透传基础白名单（与 `run_shell` 的 `POSIX_SAFE_ENV_KEYS` / `WINDOWS_SAFE_ENV_KEYS` 一致）；`skills.scripts.envPassthrough` 按**变量名**登记额外透传，配置文件里不出现明文密钥 |
| stdin | **关闭**（`stdio: ['ignore', 'pipe', 'pipe']`，与 `run_shell` 一致）；不提供 stdin 输入 |
| 超时 / 取消 | 默认 120000ms、上限 600000ms（与 `run_shell` 一致）；超时或 `ToolContext.signal` 取消时终止**整个进程组** |
| 输出 | stdout + stderr 合计上限 `skills.scripts.maxOutputBytes`（默认 131072，上限 1048576），两流平分预算；截断时在输出中说明 |
| 失败 | 非零退出、超时、启动失败都转成 `isError` 结果交还模型，由模型决定下一步 |
| 输出可信度 | 脚本输出按**不可信文本原样回填**，不解析、不二次加工、不写入日志（脚本可能把密钥打到 stdout） |

**实现复用**：[src/tools/builtin/shell.ts](file:///Users/ruanzr/Workspaces/learn-agent/src/tools/builtin/shell.ts) 已实现 spawn、`detached` 进程组、SIGTERM→SIGKILL 宽限、`OutputCapture` 双流预算与 UTF-8 边界处理、环境变量白名单、超时与取消。**必须复用，不重写。**

**典型调用链**（所有 Skill 通用）：模型看到索引卡 → 调 `skill__use` 看说明书和文件清单 → 需要时用 `skill__read_file` 翻参考资料 → 需要执行时用 `skill__run_script` 跑脚本 → 失败按 `isError` 结果自行修正。

### 3.4 进程执行内核抽取

**先用人话讲**：`run_shell` 已经有一套成熟的「开火、看火候、到点关火、连锅端走」逻辑，跑技能脚本也需要同一套，所以把这套逻辑搬到一个共用厨房工具里，两边共用，不抄两份。

从 `src/tools/builtin/shell.ts` 抽出共享内核（建议 `src/tools/builtin/process.ts`），`run_shell` 与 `skill__run_script` 共用：

- 抽出内容：spawn 与进程组终止（`signalPosixGroup` / `terminateWindowsTree` / `hasLiveProcessGroupMembers`）、`OutputCapture`、`buildShellEnv`、`resolveShell`、超时与宽限常量（`KILL_GRACE_MS` / `STREAM_DRAIN_GRACE_MS` / `FORCED_SETTLE_GRACE_MS`）、必要的输出格式化辅助函数。
- 硬性要求：**抽取只做搬迁与参数化，不得改变 `run_shell` 的现有行为与任何现有测试断言**；抽取完成先跑通现有 `test/tools` 全绿再继续下一步。
- 参数化点：允许传入自定义环境变量集合（基础白名单 + 额外透传名单）、是否启用 stdin（`run_shell` 维持现状、技能脚本固定关闭）、自定义超时上限与输出预算；不得在共享内核里写「如果是技能脚本就……」的分支。
- 依赖方向：`skills/` 已引用 `tools/registry.ts` 与 `tools/schema.ts`，新增 `skills → tools/builtin/process` 不违反 `AGENT.md` 的模块依赖图（`skills` 位于 `tools` 之上）。

### 3.5 不再加载任何 Skill 侧模块（彻底移除 `tools.mjs`）

**先用人话讲**：不再允许技能把「自带电线」直接插进主屋插座。技能想干活，只能用官方规定的 `scripts/` 小工具（由 `skill__run_script` 在独立子进程里跑），或者把能力做成 MCP 服务通过现有配置接入。

| 项 | 结论 |
| --- | --- |
| 加载逻辑 | 删除 `loadSkillTools` / `adaptSkillTool` 及 `pathToFileURL`、`import()` 等模块加载路径；核心库任何地方不得动态导入 Skill 目录内文件 |
| 检测到旧模块文件 | 扫描 Skill 根目录时若发现 `tools.mjs`，只输出告警 `SKILL_LEGACY_MODULE_IGNORED`：「检测到 tools.mjs，本版本不再加载主进程模块，已忽略；如需执行能力请使用官方 scripts/ 或通过 MCP 服务接入」；不阻断启动、不注册任何工具 |
| 配置 | **不新增** `skills.code.enabled`；不提供服务端开关来重新开启模块加载 |
| 通用迁移方向 | 所有旧式 Skill 适用同一原则：需要执行的逻辑迁到 `scripts/`（配 `skills.scripts.enabled` 与解释器登记），需要强类型工具或远程能力则做成 MCP 服务走 `mcp.servers`，不在核心库保留专用兼容分支 |
| 命名空间 | 原 `skill__<name>__<tool>` 命名空间随模块加载一并移除；全局工具仅保留 3.3 的三个 |
| 文档 | 更新 `AGENT.md` 模块说明 / 扩展点与 `README.md`，写明移除原因、替代路径与破坏性变更 |

### 3.6 配置项

**先用人话讲**：安全相关的开关默认都关着；只有用户自己写的可信配置能打开，仓库里带的配置不能自行提权。

新增 `skills.*` 字段（全部可选），沿用现有分层、profile 覆盖、数组整体替换、上限截断并告警（`CONFIG_VALUE_CLAMPED`）规则：

```yaml
skills:
  dirs: []
  enabled: []
  disabled: []
  indexMaxBytes: 16384          # 索引卡总量上限；默认 16384，上限 65536
  scripts:
    enabled: false              # 是否允许 skill__run_script；默认 false
    timeoutMs: 120000           # 默认 120000，上限 600000（与 run_shell 一致）
    maxOutputBytes: 131072      # 默认 131072，上限 1048576
    interpreters:               # 扩展名 → 解释器（命令名或绝对路径）；未登记即报错，不猜
      .py: python3
    envPassthrough: []          # 按变量名透传；配置文件不写明文密钥
  files:
    maxReadBytes: 262144        # 单文件读取上限；默认 262144，上限 4194304
    defaultLimit: 1000          # 未传 limit 时的默认行数；默认 1000，上限 2000
```

**校验规则**：

- `indexMaxBytes`、`scripts.timeoutMs`、`scripts.maxOutputBytes`、`files.maxReadBytes`、`files.defaultLimit` 必须为正整数，超出上限截断并告警；`scripts.interpreters` 键必须是以 `.` 开头的扩展名、值为非空字符串；`scripts.envPassthrough` 为去重后的合法环境变量名数组；`enabled` / `disabled` 行为与现状一致；
- 未知 `skills.*` 字段仍按现有配置规范拒绝，需要同步更新 `SKILLS_KEYS` 与 `SKILLS_SCHEMA`。

**信任闸门扩展（关键实现注意）**：

- 现有实现只对 `skills.dirs` 计算 `untrustedDirs`（[src/config/validate.ts](file:///Users/ruanzr/Workspaces/learn-agent/src/config/validate.ts#L318-L354)），**不会自动保护新增字段**；需要显式扩展，不能假设已有规则覆盖；
- 规则：`indexMaxBytes`、`scripts.enabled`、`scripts.timeoutMs`、`scripts.maxOutputBytes`、`scripts.interpreters`、`scripts.envPassthrough`、`files.maxReadBytes`、`files.defaultLimit` 只能由可信层（用户层、显式 `--config`、已信任的项目 / 本地层）生效；若其来源层包含未信任的项目 / 本地层，则忽略该值并回落到默认值，同时输出 `CONFIG_UNTRUSTED_PROJECT_IGNORED` 告警（参考 `resolveMcpServer` 的 `fromProject && !context.trustProject` 处理模式，需覆盖「任一层定义过即视为项目来源」）；
- `enabled` / `disabled` 仅用于过滤，可沿用现状从项目层读取；`dirs` 继续沿用 `resolveUntrustedSkillDirs` 逻辑；
- profile 中的 `skills` 覆盖同样按上述层级与信任规则处理。

**改动点**：`src/config/types.ts`（`SkillsConfig` / `ResolvedSkillsConfig`）、`src/config/normalize.ts`、`src/config/validate.ts`、`src/config/index.ts`、`.harness/config.example.yaml`、`docs/config-design.md`。

### 3.7 诊断码清单

**先用人话讲**：每个错误和警告都有固定编号，方便排查和写测试；报错文字里不许带出密钥。

**加载期诊断**（`[skills]` 告警文本 / 告警对象，单个 Skill 失败只跳过自身）：

| 诊断码 | 场景 | 处理 |
| --- | --- | --- |
| `SKILL_FRONTMATTER_INVALID` | frontmatter 缺失 / 未闭合 / YAML 失败 / 非对象 | 告警 + 跳过 |
| `SKILL_NAME_INVALID` | `name` 缺失、类型错、格式不合规、长度越界 | 告警 + 跳过 |
| `SKILL_NAME_DIR_MISMATCH` | `name` 与父目录名不一致 | 告警 + 跳过 |
| `SKILL_FIELD_INVALID` | `description` / `license` / `compatibility` / `metadata` / `allowed-tools` 不合规 | 告警 + 跳过 |
| `SKILL_INDEX_TRUNCATED` | 索引卡超总量上限被截断 | 告警 + 保留截断说明 |
| `SKILL_LEGACY_MODULE_IGNORED` | 检测到 `tools.mjs` 等旧模块文件，已忽略 | 告警，不阻断 |
| `SKILL_SYMLINK_SKIPPED` | Skills 目录下指向目录的符号链接条目 | 告警并跳过（只接受真实目录） |
| `SKILL_PATH_ESCAPE` | `SKILL.md` 经符号链接指向 Skill 目录之外 | 告警 + 跳过 |
| `SKILL_WORKSPACE_INVALID` | Skill 目录工作区上下文初始化失败 | 告警 + 跳过该 Skill，不阻断其余加载 |

**运行期错误**（统一 `HarnessError` 稳定错误码，失败回填 `isError`）：

| 错误码 | 场景 |
| --- | --- |
| `SKILL_NAME_CONFLICT` | 同名 Skill（启动期抛出，保持现有语义） |
| `SKILL_NOT_FOUND` | 三个工具引用未知 / 未启用的 Skill |
| `SKILL_FILE_NOT_FOUND` | 资源文件不存在 |
| `SKILL_PATH_ESCAPE` | 路径越出 Skill 目录（`..` / 绝对路径 / 符号链接 / 兄弟前缀目录） |
| `SKILL_FILE_BINARY` | 目标是二进制文件 |
| `SKILL_FILE_TOO_LARGE` | 超过单文件读取上限 |
| `SKILL_SCRIPT_NOT_ALLOWED` | `skills.scripts.enabled` 为 false |
| `SKILL_SCRIPT_NOT_FOUND` | `scripts/` 下无此脚本 |
| `SKILL_INTERPRETER_NOT_REGISTERED` | 扩展名未登记解释器 |
| `SKILL_SCRIPT_FAILED` | 启动失败 / 非零退出 / 超时 |

原 `SKILL_TOOL_CONFLICT`、`SKILL_CODE_NOT_ENABLED` 不再产生（随模块工具移除一起清理）；错误信息不得包含密钥或完整环境变量值。

### 3.8 破坏性变更清单

| 变更 | 影响 |
| --- | --- |
| system prompt 不再注入 `SKILL.md` 正文 | 模型行为变化：必须先调 `skill__use` 才看到说明书 |
| `name` 校验收紧且不再降级加载 | 原先能加载的大写 / 下划线 / 与目录名不符的 Skill 现在被跳过（告警提示） |
| frontmatter 缺失不再回落目录名 | 原先无 frontmatter 也能加载，现在跳过 |
| **彻底移除 `tools.mjs` 模块加载** | 原先依赖模块导出工具的 Skill 不再产生 `skill__<name>__<tool>` 工具；告警提示迁移到官方 `scripts/` 或 MCP 服务 |
| 新增三个全局工具 | `skill__use` / `skill__read_file` / `skill__run_script` 为保留名，用户工具与之重名将启动失败 |
| 配置新增 `skills.*` 可选字段 | 旧配置无需修改即可加载；未知字段仍按配置规范拒绝 |

**受影响测试**（改动前先跑一遍基线）：

- `test/skills/registry.test.ts`：现有 frontmatter / 名称 / systemPrompt / 模块工具用例需按新规则重写；
- `test/runtime/bootstrap.test.ts`：`tools.mjs` 相关断言改为验证「不加载 + 告警」，新增三个全局工具的注册断言；
- 配置相关测试：补充新增字段默认值、上限截断、profile 覆盖、未信任层忽略。

**需同步文档**：`AGENT.md`（模块说明、信任闸门、扩展点、Skill 扩展契约改为官方目录）、`README.md`（Skills 章节）、`docs/config-design.md`、`.harness/config.example.yaml`。

### 3.9 开发与测试要点

全部离线，不访问真实网络与真实模型，使用临时目录、注入的 `cwd` / `home` / 环境变量、fake `Provider`。

- **解析纯函数**：6 个字段各种组合；未知字段只告警；`name` 违规全覆盖（大写、下划线、首尾连字符、连续 `--`、超 64、与目录名不符）；frontmatter 缺失 / 未闭合 / YAML 非对象；`metadata` 非字符串值；`allowed-tools` 存在时只展示不强制；`license` 存在但非字符串时跳过。
- **索引卡**：只含 `name` + `description`、不含正文；按名称稳定排序；总量超限截断并告警；与 `skill__use` 使用同一份清单。
- **`skill__use`**：正文 + 元数据 + 资源清单（含根目录附加文件与约定目录、二进制标注）；正文超长截断；未知 Skill；`allowed-tools` 展示。
- **`skill__read_file`**：路径逃逸（`..`、绝对路径、符号链接、兄弟前缀目录）、目录、二进制（NUL 判定）、超限、行区间与默认行数、读取 `SKILL.md` 分段。
- **`skill__run_script`**：默认关闭；扩展名映射；未登记解释器报错；配置不能覆盖内置映射；参数不被 Shell 解释（用 `;`、`$(...)`、反引号等做断言）；非零退出；超时；取消后进程组清理；输出双流截断；环境变量不泄漏（除显式透传）；stdin 关闭；脚本路径必须在 `scripts/` 内。
- **旧模块移除**：Skill 目录放一个 `tools.mjs` 验证**没有动态导入执行**（可在模块顶层写入副作用标记文件，断言未生成）且输出 `SKILL_LEGACY_MODULE_IGNORED` 告警；不注册任何对应工具。
- **假模型全链路**：索引卡 → `skill__use` → `skill__read_file` → `skill__run_script` → 错误回填。
- **回归**：`run_shell` 行为与现有 `test/tools` 断言完全不变（内核抽取零副作用）；配置加载与 MCP 行为零回归。
- **质量门禁**：`pnpm typecheck` / `pnpm test` / `pnpm build` 通过；文档同步完成。

### 3.10 风险与投入

| 维度 | 说明 |
| --- | --- |
| 最大风险 | 进程级隔离不是安全沙箱：脚本权限等同当前用户，可访问网络与文件系统。缓解 = 默认关闭 + 仅可信层可开启 + 目录围栏 + 环境变量白名单 + 文档讲清边界；强隔离走第二段 |
| 次要风险 | 模型需先读说明书再决定怎么调，说明书质量影响效果；移除 `tools.mjs` 会让依赖旧模块工具的 Skill 失效（用启动告警与通用迁移指引缓解） |
| 改动范围 | 中等：解析层重写、索引卡、三个工具、进程内核抽取、模块加载移除、配置与信任闸门、文档；不改 Agent 主循环 |
| 相对投入 | 中等 |

---

## 4. 第二段：可选独立包 `packages/skills-mcp`（本文只定契约）

**先用人话讲**：第一段是在主屋里放了一台自助机；如果以后人多了、要远程、要更强隔离，就给主屋外面再建一个独立车间，中间用标准对讲机（MCP 协议）联系。主屋只多配一个对讲机地址，内部不用改。

### 4.1 触发条件（满足任一再启动）

- 需要比进程级更强的隔离（容器 / 系统沙箱）。
- 需要多用户 / 团队共享，集中管理 Skill 权限、版本与运行环境。
- 需要远程 Skill 服务或组织内部分发、审计、签名校验、热更新。
- 需要接入来源不完全可信的第三方 Skill，先关进独立进程再逐步上沙箱。

单机、少量可信 Skill 的场景**不需要**第二段。

### 4.2 契约

对外就是标准 MCP 工具契约（复用现有 `src/mcp/`：JSON-RPC 2.0、stdio / HTTP 传输、`tools/list` 分页、`tools/call` 取消），提供与第一段**能力相同**的三个工具：看说明书、读参考文件、跑 `scripts/` 脚本。实际暴露到模型侧的工具名遵循现有 MCP 命名规则（`mcp__<serverId>__<tool>`），因此工具描述里不要写死第一段的 `skill__*` 名字，应描述动作本身。

**索引卡搭便车**：MCP 工具列表本来就每轮都发给模型，因此把「有哪些 Skill、各自用途」写进工具描述即可承载索引卡，**不需要改核心库的 system prompt 拼装**。注意：当 Skill 很多时，工具描述体积会增长，独立包应复用 `indexMaxBytes` 同等的截断策略并说明截断；后续如有需要再评估独立 `list_skills` 工具。

### 4.3 接入方式

现有 `mcp.servers` 配置加一条 stdio 服务即可，**核心库零改动**：

```yaml
mcp:
  servers:
    skills:
      transport: stdio
      command: node
      args: ['packages/skills-mcp/dist/index.js']
      enabled: true
```

脚本执行策略（默认关闭、解释器登记、参数直传、目录围栏、环境变量白名单、超时取消与进程组清理、输出截断）在包内实现；后续要换容器 / 沙箱只改这个包。

**与第一段互斥使用**：不要同时开启本地 `skills.dirs` 加载与 `skills` MCP 服务，否则同一个 Skill 会出现两套入口、浪费提示空间并可能产生工具名混淆；在文档中明确二选一。

### 4.4 消除解析规则不一致

第一段与第二段都要解析 Skill，规则必须一致。做法：**第一段的解析层 `src/skills/parse.ts` 从 `src/index.ts` 导出，第二段独立包依赖根包并复用同一个解析函数**，不复制实现。

依赖方向为「workspace 包 → 核心库」，与 `AGENT.md`「Web 接入层不得被核心库导入」不冲突（那是反向）。

### 4.5 明确不做（第二段也先不做）

来源抽象、执行器抽象、HTTP 白名单执行器、技能安装 / 分发 —— 等有具体需求再评估。

---

## 5. 搁置：声明式能力清单与 HTTP 白名单执行器

**先用人话讲**：曾经设想过让每个 Skill 交一张私有「菜单卡」，主程序按卡发请求或跑白名单命令。看起来安全，但实际上是自己发明格式、重复造已有能力，还踩了项目「不做内置网络工具」的边界，所以本轮不采用。

理由：

1. **违背通用原则**：私有 `skill.capabilities.json` 是规范外格式；本项目原则是「只要符合官方规范的 Skill 目录都能用同一套规则接入」，而私有清单要求作者额外写一份，纯官方 Skill 拿不到执行能力。
2. **与已有 MCP 重复**：`src/mcp/` 已提供 stdio / HTTP 传输、分页列工具、调用、取消、关闭。接口型能力本来就该走 MCP server。
3. **撞上非目标**：`AGENT.md` 明确「内置网络工具」当前不做；核心库目前没有任何 `fetch` 工具。
4. **安全论断站不住**：自建域名白名单 + 禁本机内网 + 跳转复查挡不住 DNS rebinding 与 TOCTOU —— 看起来更可控，实际换了一类更难防的风险。

**保留的替代路径**：

- 接口型 Skill 走 MCP：Skill 说明书 + 一个 MCP server。
- 以后若确实需要受限 HTTP 能力，应作为 `src/mcp/http.ts` 的受限传输能力来评估，**不给 Skill 发明新清单格式**。

---

## 6. 与旧设计及 v2 的差异对照

| 条目 | v2 | v3（本文） |
| --- | --- | --- |
| `tools.mjs` | 保留，默认关闭（`skills.code.enabled`） | **彻底不加载**；检测到告警 `SKILL_LEGACY_MODULE_IGNORED` 并给出通用迁移方向；不新增开关 |
| 表达方式 | 工程决策记录，术语密集 | 每节先用人话 / 比喻讲清，再给实现级细节 |
| 二进制判定 | 「扩展名 + NUL 字节探测」 | 统一为流式全量 NUL 字节检查，与现有文件工具口径一致 |
| 资源清单 | 仅列 `scripts/` `references/` `assets/` | 同时列出 Skill 根目录附加文件与约定目录直接子项，兼容规范允许的任意附加文件 |
| 信任闸门 | 提示需扩展到新增字段 | 明确列出受保护字段、忽略回落默认值策略与参考实现模式 |
| 工具命名空间 | 提及与 `skill__<name>__<tool>` 共存 | 随模块加载一并移除；仅保留三个全局工具 |
| 完整度 | 已有决策、配置、错误码、破坏性变更、步骤 | 沿用并补充诊断码分类、关键校验点、常见问题、每步验收标准 |

其余核心决策与 v2 保持一致：严格校验、索引卡上限、三个全局工具、复用进程内核与路径围栏、搁置声明式清单、第二段独立包契约。

---

## 7. 实施顺序与每步验收

每一步结束都应满足项目完成标准：`pnpm typecheck` 通过、`pnpm test` 通过、新增行为有对应测试、公共 API / 目录结构 / 约束变化同步更新 `AGENT.md`。

| 步骤 | 内容 | 关键验收点 |
| --- | --- | --- |
| 1. 抽进程内核 | 从 `shell.ts` 抽出共享模块（建议 `src/tools/builtin/process.ts`） | 先跑基线再重构；现有 `test/tools` 全绿，`run_shell` 行为与断言零变化 |
| 2. 解析层重写 | 新增 `src/skills/parse.ts` 纯函数，补齐 6 字段严格校验，导出供后续复用 | 单测覆盖所有违规与未知字段；`parse.ts` 无 IO 副作用；`src/index.ts` 导出 |
| 3. 索引卡 + 三个工具 + 移除模块加载 | 改 `buildSystemPrompt` 只输出索引卡；实现 `skill__use` / `skill__read_file` / `skill__run_script`；删除 `tools.mjs` 加载并输出告警 | 索引卡不含正文；三个工具名称 / 入参 / 错误码符合契约；旧模块副作用测试通过；`run_script` 复用内核与围栏 |
| 4. 配置与信任闸门 | 新增 `skills.indexMaxBytes` / `scripts.*` / `files.*`；扩展未信任层忽略规则 | 默认值与上限截断测试；profile 覆盖测试；未信任层逐字段忽略并告警 |
| 5. 清理与回归 | 清理旧命名空间 / 旧配置 / 相关导入；调整 `registry.test.ts`、`bootstrap.test.ts` | 全量测试通过；无残留动态导入 Skill 文件的代码；无失效错误码引用 |
| 6. 文档同步 | 更新 `AGENT.md`、`README.md`、`docs/config-design.md`、`.harness/config.example.yaml` | 写清破坏性变更、三个保留工具名、模块加载移除原因与通用迁移方向、安全边界 |

---

## 8. 关键校验点与常见问题

### 8.1 合并前自查清单

- [ ] 任意 Skill 目录只按官方规范解析，不做按名字 / 来源的特判。
- [ ] 全仓库不存在动态导入 Skill 目录内文件的代码路径。
- [ ] `run_shell` 抽取前后行为与测试完全一致。
- [ ] 三个工具在未启用脚本时仍可读说明书与参考文档；脚本关闭时明确报错。
- [ ] 所有文件读取拒绝 `..`、绝对路径、符号链接逃逸与兄弟前缀目录。
- [ ] 所有脚本执行默认关闭、参数不经 Shell、环境变量白名单、stdin 关闭、超时取消清理进程组。
- [ ] 未信任项目 / 本地层的 `skills` 安全配置被忽略并告警，不静默生效。
- [ ] 破坏性变更、保留工具名与迁移方向已写入项目文档。

### 8.2 常见问题排查

| 现象 | 可能原因 | 处理 |
| --- | --- | --- |
| 某个 Skill 没出现在索引卡 | 目录无 `SKILL.md`；frontmatter 缺失 / 未闭合；`name` 与目录名不一致或含大写 / 下划线；`description` 缺失；被 `disabled` 或不在 `enabled` 白名单 | 看启动 `[skills]` 告警定位；按官方规范修正目录与 frontmatter |
| 模型不知道怎么写脚本参数 | 尚未调用 `skill__use`，或 `SKILL.md` 没写清用法 | 调 `skill__use` 读说明书；由 Skill 作者补全说明与参数示例 |
| `SKILL_SCRIPT_NOT_ALLOWED` | 脚本执行默认关闭 | 在**可信配置层**设置 `skills.scripts.enabled: true`；纯读取需求无需开启 |
| `SKILL_INTERPRETER_NOT_REGISTERED` | 脚本扩展名不在内置映射（`.js` / `.mjs` / `.sh`）也不在登记表 | 在可信配置 `skills.scripts.interpreters` 登记解释器；不依赖 shebang 猜 |
| 脚本拿不到令牌 | 默认只透传基础白名单环境变量 | 在可信配置 `skills.scripts.envPassthrough` 填变量名；不要写明文值 |
| 启动出现 `SKILL_LEGACY_MODULE_IGNORED` | Skill 目录里有旧式模块文件 | 按通用迁移方向改为官方 `scripts/`（配合脚本开关）或做成 MCP 服务 |
| 索引卡被截断 | 启用 Skill 太多或 `description` 过长 | 精简描述、禁用不用的 Skill，或在可信层调高 `skills.indexMaxBytes`（不超过上限） |
| 脚本输出被截断 / 超时 | 输出超过 `skills.scripts.maxOutputBytes` 或超过 `timeoutMs` | 让脚本减少输出或拆分执行；必要时在可信层调整上限，注意上下文预算 |
| `SKILL_PATH_ESCAPE` / `SKILL_FILE_TOO_LARGE` | 路径试图越出 Skill 目录，或非 `SKILL.md` 资源文件超过 `skills.files.maxReadBytes` | 使用 Skill 根目录相对路径；在可信配置调高 `skills.files.maxReadBytes` 上限；`SKILL.md` 豁免该上限，可始终用 `offset` / `limit` 分段读取 |
