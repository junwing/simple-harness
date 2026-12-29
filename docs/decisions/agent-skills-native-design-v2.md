# 原生支持官方 Agent Skills 的实施方案（v2）

> 状态：方案设计，暂未修改任何代码。
> 本文替代 `docs/decisions/agent-skills-native-design.md` 的「三方案并列」结构；原文保留作为决策过程记录。
> 参考规范：[Agent Skills Specification](https://agentskills.io/specification)。
> 硬约束（沿用 `AGENT.md` 第 2 节）：不引入 Agent / Harness 框架；核心库运行时只依赖 `yaml`；纯 ESM + 原生 TS（仅可擦除语法）；公共 API 从 `src/index.ts` 导出；测试不访问真实网络与真实模型；工具失败转成 `isError` 结果交还模型，不中断对话；项目 / 本地层的 Skill 目录默认不被信任，需显式授权。

---

## 0. 决策摘要

| 决策点 | 结论 | 理由 |
| --- | --- | --- |
| 落地形态 | **两段式**：第一段在核心库内实现，第二段为可选独立包 `packages/skills-mcp`（核心库零改动） | 第一段单独交付即完整可用；隔离 / 远程 / 多用户需求有明确演进位，不推翻第一段 |
| `tools.mjs` 去留 | **保留，但默认关闭**（新增 `skills.code.enabled`，默认 `false`） | 已是发布过的公共契约，删除是破坏性变更；但它把 Skill 代码 `import()` 进主进程，默认开启等于「信任即任意代码执行」 |
| `name` 校验 | **严格按官方规范，不合规即告警 + 跳过该 Skill**，不做「降级加载」 | 仓库内没有任何真实 Skill 目录，放宽无收益；「name 必须等于父目录名」是规范核心；降级加载会让命名空间永久混入大写 / 下划线 |
| 声明式能力清单（原方案二） | **搁置** | 私有清单格式违背「通用机制」原则；与已有 `src/mcp/` 重复；HTTP 执行器撞上 `AGENT.md` 第 9 节非目标「内置网络工具」，且自建 SSRF 防护挡不住 DNS rebinding / TOCTOU |

一句话总括：**收紧安全默认值（name 严格、脚本默认关、`tools.mjs` 默认关），砍掉投机抽象，接口型能力交给 MCP，隔离需求交给第二段独立包。**

---

## 1. 范围与非目标

### 1.1 第一段：核心库内实现（本文主体，可独立交付）

1. 按官方规范重写 Skill 解析与校验（含 `name` == 父目录名）。
2. 实现渐进披露：system prompt 只放索引卡，正文与资源通过工具按需获取。
3. 新增三个**全局通用工具**：`skill__use` / `skill__read_file` / `skill__run_script`。
4. 复用现有进程执行内核，安全地执行官方 `scripts/`。
5. 新增 `skills.*` 配置项并纳入现有信任闸门。

### 1.2 第二段：可选独立包（本文只定契约，暂不实现）

`packages/skills-mcp`：一个独立进程，实现与第一段相同的三个工具契约，通过现有 `mcp.servers` 配置接入，**核心库一行不改**。详见第 4 节。

### 1.3 明确不做

- 声明式能力清单 `skill.capabilities.json` 与 HTTP 白名单执行器（原方案二，见第 5 节）。
- **来源接口抽象**（本地目录之外的压缩包 / Git 仓库来源）。
- **执行器接口抽象**（子进程之外的容器 / 沙箱执行器）。
  - 理由：`AGENT.md` 第 6 节明确「不为假设的后续需求预留扩展点」。第二段独立包本身就是「来源 / 执行器可替换」的答案，等它真需要时再抽象。
- `allowed-tools` 的强制拦截（规范标注为实验字段，本轮只解析、展示、告警）。
- shebang 推断解释器（与「不猜解释器」原则冲突，Python 等通过可信配置登记）。
- 技能安装、版本锁定、签名校验、热更新、分发（属于第二段范畴）。
- 内置网络工具（`AGENT.md` 第 9 节非目标）。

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

`scripts/` / `references/` / `assets/` 是**约定而非强制**：Skill 目录可包含任意内容，解析层不得因缺少这些目录而拒绝加载。

### 2.2 frontmatter 字段（6 个，缺一不可漏）

| 字段 | 必需 | 约束 | 本轮处理 |
| --- | --- | --- | --- |
| `name` | 是 | 1–64 字符；仅小写字母、数字、连字符；不得以连字符开头或结尾；不得含连续 `--`；**必须等于父目录名** | 严格校验，违规告警 + 跳过该 Skill |
| `description` | 是 | 1–1024 字符，非空；应同时说明「做什么」与「何时用」 | 严格校验，违规告警 + 跳过该 Skill |
| `license` | 否 | 许可证名称或随附许可证文件引用 | 解析为字符串，非字符串告警 + 跳过 |
| `compatibility` | 否 | 1–500 字符；环境要求（目标产品、系统依赖、网络需求） | 超长告警 + 跳过 |
| `metadata` | 否 | 字符串键 → 字符串值的映射 | 非字符串值告警 + 跳过 |
| `allowed-tools` | 否 | 空格分隔的工具名字符串（**实验字段**） | 解析并在 `skill__use` 返回中展示；**不强制拦截**；存在时告警说明「当前不强制」 |

**规范外字段**：只告警，不拒绝加载（避免规范升级或作者加备注导致整个 Skill 不可用）。

### 2.3 渐进披露三层

| 层级 | 内容 | 预算 | 加载时机 |
| --- | --- | --- | --- |
| 元数据 | `name` + `description` | 约 100 token / Skill | 启动时常驻 system prompt |
| 说明 | `SKILL.md` 正文 | 建议 < 5000 token、< 500 行 | `skill__use` 调用时 |
| 资源 | `scripts/` `references/` `assets/` 下的文件 | 按需 | `skill__read_file` / `skill__run_script` 调用时 |

### 2.4 文件引用约定

`SKILL.md` 正文中引用其他文件时使用**相对 Skill 根目录的路径**（如 `references/REFERENCE.md`、`scripts/extract.py`），且建议只嵌套一层。工具侧必须遵守同一约定：所有路径参数都按 Skill 根目录解析。

### 2.5 官方校验器

规范提供 `skills-ref validate ./my-skill`（[agentskills/agentskills](https://github.com/agentskills/agentskills/tree/main/skills-ref)）。**不引入为依赖**，但在写解析层单测时以它的规则作为对照基准，避免自造宽松规则。

---

## 3. 第一段：核心库实施方案

### 3.1 解析层重写

**位置**：新增 `src/skills/parse.ts`，导出纯函数（无 IO 副作用，便于离线单测），由 `src/skills/registry.ts` 调用。**解析层需从 `src/index.ts` 导出**，供第二段独立包复用（见 4.4）。

**读取**：索引阶段只需 frontmatter，实现上读到闭合分隔符 `---` 即停，避免为几十个 Skill 读入全部正文。

**校验流程**（每个 Skill 独立，失败只跳过自身，不影响其他 Skill、不阻断启动）：

1. 文件读不到 / 不是 `SKILL.md` → 静默跳过（目录里没有 `SKILL.md` 的子目录不算 Skill）。
2. frontmatter 缺失、未闭合、YAML 解析失败、解析结果不是对象 → 告警 + 跳过。
3. `name` 缺失 / 非字符串 / 不匹配 `^[a-z0-9]+(-[a-z0-9]+)*$/` / 长度不在 1–64 / 与父目录名不一致 → 告警 + 跳过。
4. `description` 缺失 / 非字符串 / 空 / 超 1024 字符 → 告警 + 跳过。
5. `license` / `compatibility` / `metadata` / `allowed-tools` 类型或长度不合规 → 告警 + 跳过。
6. 出现规范外字段 → **仅告警，继续加载**。

**明确不做「降级加载」**：不合规的 `name` 一律跳过，不做「提醒后仍然加载」。原因见第 0 节决策摘要。

**现有实现差异**（`src/skills/registry.ts`）：

- 现有 `SKILL_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/`（`registry.ts:18`）允许大写与下划线，与规范冲突 → 替换为严格规则。
- 现有 `parseSkillFile`（`registry.ts:130-168`）在名称不合法时 `throw`（`:149-151`），外层 catch 后告警跳过（`:66-71`）——**「告警 + 跳过」的骨架保留**，只需收紧规则并补齐字段校验。
- 现有实现允许 frontmatter 缺失（回落目录名）→ 改为跳过（规范要求 `name` / `description` 必填）。

### 3.2 索引卡与提示词

**改动**：`buildSystemPrompt`（`registry.ts:274-287`）当前把 `name` + `description` + **正文全量**拼进 system prompt，改为**只输出索引卡**。

索引卡形态（顺序按 Skill 名排序，保证稳定）：

```
## Available skills

- pdf-processing: Extracts text and tables from PDF files, fills PDF forms, and merges multiple PDFs. Use when working with PDF documents.
- code-review: Reviews diffs for correctness and style. Use when the user asks for a code review.

Call `skill__use` with a skill name to load its full instructions before using it.
```

**索引卡总量上限**（新增）：`skills.indexMaxBytes`，默认 `16384`，上限 `65536`。超限时按 Skill 名排序截断（保留排序靠前的条目），并告警 `SKILL_INDEX_TRUNCATED`。理由：`description` 单条上限 1024 字符，几十个 Skill 会让 system prompt 常驻上万 token。

### 3.3 三个全局通用工具

**命名**：全局工具，不带 Skill 名 —— `skill__use`、`skill__read_file`、`skill__run_script`。

- 三个名字都满足 `^[a-zA-Z0-9_-]{1,64}$`（`src/tools/registry.ts:6`）。
- 工具数量恒定为 3，不随 Skill 数量增长，避免工具爆炸。
- 与现有 per-skill 命名空间 `skill__<name>__<tool>` 共存（`tools.mjs` 开启时）：前缀长度不同，实际不会撞名，但注册期仍走统一的同名检测，冲突即报 `TOOL_ALREADY_REGISTERED` / `SKILL_TOOL_CONFLICT`。

#### `skill__use`

| 项 | 内容 |
| --- | --- |
| 入参 | `{ name: string }`（必填） |
| 返回 | `SKILL.md` 正文 + 资源清单 + `allowed-tools` 声明（如有） |
| 资源清单 | 列出 `scripts/` `references/` `assets/` 下的直接子项：相对路径、类型（文件 / 目录）、字节数；二进制文件标注「binary」 |
| 正文超长 | 超过 `skills.files.maxReadBytes` 时截断并提示「正文过长，请用 `skill__read_file` 分段读取」 |
| 错误 | 未知 Skill → `SKILL_NOT_FOUND`；未启用脚本时**仍可正常调用**（纯知识型 Skill 不受脚本开关影响） |

#### `skill__read_file`

| 项 | 内容 |
| --- | --- |
| 入参 | `{ name: string, path: string, offset?: integer, limit?: integer }` |
| 路径解析 | 相对 Skill 根目录；拒绝绝对路径、`..` 段、越出 Skill 目录的符号链接、兄弟前缀目录（按 realpath 比较） |
| 拒绝项 | 目录 → 错误；二进制（按扩展名 + NUL 字节探测）→ 只给提示不塞内容；超 `skills.files.maxReadBytes` → 只给提示 |
| 行区间 | 未传 `limit` 时用 `skills.files.defaultLimit`（默认 1000，上限 2000），与 `read_file` 一致 |
| 错误 | `SKILL_FILE_NOT_FOUND` / `SKILL_PATH_ESCAPE` / `SKILL_FILE_BINARY` / `SKILL_FILE_TOO_LARGE` |

**实现复用**：`src/tools/builtin/workspace.ts` 的 `createWorkspaceContext` / `resolveWorkspacePath` 已实现 realpath 围栏、兄弟前缀目录拒绝、符号链接逃逸拒绝与 `mapFsError` 映射 —— 以 Skill 目录为 root 复用，不重写。

#### `skill__run_script`

| 项 | 内容 |
| --- | --- |
| 开关 | `skills.scripts.enabled`，**默认 `false`**；关闭时调用返回 `SKILL_SCRIPT_NOT_ALLOWED`，说明书与参考文档读取不受影响 |
| 入参 | `{ name: string, script: string, args?: string[], timeoutMs?: integer }` |
| 路径约束 | 只接受 `scripts/` 下的相对路径；拒绝 `..`、绝对路径、符号链接逃逸；realpath 必须落在 `<skill>/scripts/` 内 |
| 解释器 | 按扩展名查表：`.mjs` / `.js` → `process.execPath`（当前 Node）；`.sh` → 系统 POSIX shell（规则同 `run_shell` 的 `resolveShell`：仅在 `SHELL` 为已知 POSIX shell 时采用，否则 `/bin/sh`）；其他扩展名必须在可信配置 `skills.scripts.interpreters` 中登记，**未登记即明确报错 `SKILL_INTERPRETER_NOT_REGISTERED`，不猜** |
| 参数 | 数组逐个直传，**不经过命令行拼接 / 不经 Shell**，避免参数被当成命令执行 |
| 工作目录 | 固定为 Skill 根目录（符合规范「相对 Skill 根目录引用资源」） |
| 环境变量 | 默认只透传基础白名单（与 `run_shell` 的 `POSIX_SAFE_ENV_KEYS` / `WINDOWS_SAFE_ENV_KEYS` 一致）；`skills.scripts.envPassthrough` 按**变量名**登记额外透传，配置文件里不出现明文密钥 |
| stdin | **关闭**（`stdio: ['ignore', 'pipe', 'pipe']`，与 `run_shell` 一致）；不提供 stdin 输入 |
| 超时 / 取消 | 默认 120000ms、上限 600000ms（与 `run_shell` 一致）；超时或 `ToolContext.signal` 取消时终止**整个进程组** |
| 输出 | stdout + stderr 合计上限 `skills.scripts.maxOutputBytes`（默认 131072，上限 1048576），两流平分预算；截断时在输出中说明 |
| 失败 | 非零退出、超时、启动失败都转成 `isError` 结果交还模型，由模型决定下一步 |
| 输出可信度 | 脚本输出按**不可信文本原样回填**，不解析、不二次加工、不写入日志（脚本可能把密钥打到 stdout） |

**实现复用**：`src/tools/builtin/shell.ts`（650 行）已实现 spawn、`detached` 进程组、SIGTERM→SIGKILL 宽限、`OutputCapture` 双流预算与 UTF-8 边界处理、环境变量白名单、超时与取消。**必须复用，不重写。**

### 3.4 进程执行内核抽取

从 `src/tools/builtin/shell.ts` 抽出共享内核（建议 `src/tools/builtin/process.ts`），`run_shell` 与 `skill__run_script` 共用：

- 抽出内容：spawn 与进程组终止（`signalPosixGroup` / `terminateWindowsTree` / `hasLiveProcessGroupMembers`）、`OutputCapture`、`buildShellEnv`、`resolveShell`、超时与宽限常量。
- 硬性要求：**抽取不得改变 `run_shell` 的现有行为与任何现有测试断言**，抽取后先跑一遍现有 `test/tools` 全绿再继续。
- 依赖方向：`skills/` 已在 `registry.ts:8-9` 引用 `tools/registry.ts` 与 `tools/schema.ts`，新增 `skills → tools/builtin/process` 不违反 `AGENT.md` 第 4 节依赖图（`skills` 位于 `tools` 之上）。

### 3.5 `tools.mjs`：保留但默认关闭

| 项 | 结论 |
| --- | --- |
| 行为 | 新增 `skills.code.enabled`，默认 `false`。关闭时 `tools.mjs` 存在则告警「未加载，需在可信层显式开启」，不导入 |
| 开启后 | 保持现有行为：`import()` 加载、导出 `tools` 或 `default` 数组、`skill__<name>__<tool>` 命名空间、注册期 `validateSchema` 形态自检、不合法告警跳过 |
| 定位 | **非官方扩展**。官方路径是 `scripts/`；`tools.mjs` 是可信层的强类型增强，用来补 `skill__run_script`「参数靠脚本自己校验」的短板 |
| 信任 | 只能由可信层（用户层、显式 `--config`、已信任的项目 / 本地层）开启；未信任层整段忽略 |
| 风险 | 开启即等于允许 Skill 代码在主进程内执行，权限等同当前用户。文档必须写明 |

### 3.6 配置项

新增 `skills.*` 字段（全部可选），沿用现有分层、profile 覆盖、数组整体替换、未信任层忽略、超限截断并告警（`CONFIG_VALUE_CLAMPED`）规则：

```yaml
skills:
  dirs: []
  enabled: []
  disabled: []
  indexMaxBytes: 16384          # 索引卡总量上限；默认 16384，上限 65536
  code:
    enabled: false              # 是否加载 tools.mjs（非官方扩展）；默认 false
  scripts:
    enabled: false              # 是否允许 skill__run_script；默认 false
    timeoutMs: 120000           # 默认 120000，上限 600000（与 run_shell 一致）
    maxOutputBytes: 131072      # 默认 131072，上限 1048576
    interpreters:               # 扩展名 → 解释器（命令名或绝对路径）；未登记的扩展名报错，不猜
      .py: python3
    envPassthrough: []          # 按变量名透传；配置文件不写明文密钥
  files:
    maxReadBytes: 262144        # 单文件读取上限；默认 262144，上限 4194304
    defaultLimit: 1000          # 未传 limit 时的默认行数；默认 1000，上限 2000
```

**信任闸门扩展**：`skills.scripts.enabled`、`skills.code.enabled`、`skills.scripts.interpreters`、`skills.scripts.envPassthrough` 只能由可信层生效；未信任项目 / 本地层的 `skills` 整段忽略并告警（现有规则已覆盖 `skills.dirs`，需扩展到新增字段）。

**改动点**：`src/config/types.ts`（`SkillsConfig` / `ResolvedSkillsConfig`）、`src/config/normalize.ts`、`src/config/validate.ts`、`src/config/index.ts`。

### 3.7 错误码清单

| 错误码 | 场景 |
| --- | --- |
| `SKILL_FRONTMATTER_INVALID` | frontmatter 缺失 / 未闭合 / YAML 失败 / 非对象 |
| `SKILL_NAME_INVALID` | `name` 缺失、类型错、格式不合规、长度越界 |
| `SKILL_NAME_DIR_MISMATCH` | `name` 与父目录名不一致 |
| `SKILL_FIELD_INVALID` | `description` / `license` / `compatibility` / `metadata` / `allowed-tools` 不合规 |
| `SKILL_NAME_CONFLICT` | 同名 Skill（现有） |
| `SKILL_TOOL_CONFLICT` | 同一 Skill 内工具重名（现有） |
| `SKILL_INDEX_TRUNCATED` | 索引卡超总量上限被截断 |
| `SKILL_NOT_FOUND` | `skill__use` / `skill__read_file` / `skill__run_script` 引用未知 Skill |
| `SKILL_FILE_NOT_FOUND` | 资源文件不存在 |
| `SKILL_PATH_ESCAPE` | 路径越出 Skill 目录（`..` / 绝对路径 / 符号链接 / 兄弟前缀目录） |
| `SKILL_FILE_BINARY` | 目标是二进制文件 |
| `SKILL_FILE_TOO_LARGE` | 超过单文件读取上限 |
| `SKILL_SCRIPT_NOT_ALLOWED` | `skills.scripts.enabled` 为 false |
| `SKILL_SCRIPT_NOT_FOUND` | `scripts/` 下无此脚本 |
| `SKILL_INTERPRETER_NOT_REGISTERED` | 扩展名未登记解释器 |
| `SKILL_SCRIPT_FAILED` | 启动失败 / 非零退出 / 超时 |
| `SKILL_CODE_NOT_ENABLED` | 存在 `tools.mjs` 但 `skills.code.enabled` 为 false |

全部使用 `HarnessError` 稳定错误码（`AGENT.md` 第 4.6 节），错误信息不得包含密钥。

### 3.8 破坏性变更清单

| 变更 | 影响 |
| --- | --- |
| system prompt 不再注入 `SKILL.md` 正文 | 模型行为变化：必须先调 `skill__use` 才看到说明书 |
| `name` 校验收紧 | 原先能加载的大写 / 下划线 / 与目录名不符的 Skill 现在被跳过 |
| frontmatter 缺失不再回落目录名 | 原先无 frontmatter 也能加载，现在跳过 |
| `tools.mjs` 默认不加载 | 原先默认加载的 Skill 工具现在需显式开启 |
| `skill__<name>__<tool>` 命名空间 | **保留**（`tools.mjs` 开启时行为不变） |

**受影响测试**（改动前先跑一遍基线）：

- `test/skills/registry.test.ts`：6 个用例，其中 4 处 `systemPrompt` 断言需重写。
- `test/runtime/bootstrap.test.ts`：`tools.mjs` 相关断言（`:299`、`:409`）需按默认关闭调整。

**需同步文档**：`AGENT.md`（第 4 节模块说明、第 4.7 节信任闸门、第 7 节扩展点）、`README.md`（Skills 章节）、`docs/config-design.md`、`.harness/config.example.yaml`。

### 3.9 测试要点

- **解析纯函数**：6 字段各种组合；未知字段只告警；`name` 违规全覆盖（大写、下划线、首尾连字符、连续 `--`、超 64、与目录名不符）；frontmatter 缺失 / 未闭合 / YAML 非对象；`metadata` 非字符串值；`allowed-tools` 存在时不强制。
- **索引卡**：只含 `name` + `description`、不含正文；排序稳定；总量超限截断并告警。
- **`skill__use`**：正文 + 资源清单；二进制标注；正文超长截断；未知 Skill。
- **`skill__read_file`**：路径逃逸（`..`、绝对路径、符号链接、兄弟前缀目录）、目录、二进制、超限、行区间。
- **`skill__run_script`**：默认关闭；扩展名映射；未登记解释器报错；参数不被 Shell 解释（用 `;`、`$(...)`、反引号等做断言）；非零退出；超时；取消后进程组清理；输出截断；环境变量不泄漏（除显式透传）；stdin 关闭。
- **假模型全链路**：索引卡 → `skill__use` → `skill__read_file` → `skill__run_script` → 错误回填。
- **回归**：`run_shell` 行为与现有断言完全不变（内核抽取无副作用）。
- 全部离线；最后 `pnpm typecheck` / `pnpm test` / `pnpm build` 通过。

### 3.10 风险与投入

| 维度 | 说明 |
| --- | --- |
| 最大风险 | 进程级隔离不是安全沙箱：脚本权限等同当前用户，可访问网络与文件系统。缓解 = 默认关闭 + 仅可信层可开启 + 目录围栏 + 环境变量白名单 + 文档讲清边界；强隔离走第二段 |
| 次要风险 | 模型需先读说明书再决定怎么调，说明书质量影响效果；`tools.mjs` 开启后仍把代码加载进主进程 |
| 改动范围 | 中等：解析层重写、索引卡、三个工具、进程内核抽取、配置与信任闸门、文档；不改 Agent 主循环 |
| 相对投入 | 中等 |

---

## 4. 第二段：可选独立包 `packages/skills-mcp`（本文只定契约）

### 4.1 触发条件（满足任一再启动）

- 需要比进程级更强的隔离（容器 / 系统沙箱）。
- 需要多用户 / 团队共享，集中管理 Skill 权限、版本与运行环境。
- 需要远程 Skill 服务或组织内部分发、审计、签名校验、热更新。
- 需要接入来源不完全可信的第三方 Skill，先关进独立进程再逐步上沙箱。

单机、少量可信 Skill 的场景**不需要**第二段。

### 4.2 契约

对外就是标准 MCP 工具契约（复用现有 `src/mcp/`：JSON-RPC 2.0、stdio / HTTP 传输、`tools/list` 分页、`tools/call` 取消），提供与第一段**能力相同**的三个工具：看说明书、读参考文件、跑 `scripts/` 脚本。

**索引卡搭便车**：MCP 工具列表本来就每轮都发给模型，因此把「有哪些 Skill、各自用途」写进工具描述即可承载索引卡，**不需要改核心库的 system prompt 拼装**。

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

脚本执行策略（默认关闭、解释器登记、参数直传、目录围栏、环境变量白名单、超时取消与进程组清理、输出截断）在包内重新实现一份；后续要换容器 / 沙箱只改这个包。

### 4.4 消除解析规则不一致

第一段与第二段都要解析 Skill，规则必须一致。做法：**第一段的解析层 `src/skills/parse.ts` 从 `src/index.ts` 导出，第二段独立包依赖根包并复用同一个解析函数**，不复制实现。

依赖方向为「workspace 包 → 核心库」，与 `AGENT.md` 第 2 节「Web 接入层不得被核心库导入」不冲突（那是反向）。

### 4.5 明确不做（第二段也先不做）

来源抽象、执行器抽象、HTTP 白名单执行器、技能安装 / 分发 —— 等有具体需求再评估。

---

## 5. 搁置：声明式能力清单（原方案二）

**结论：搁置 `skill.capabilities.json` 与 HTTP 白名单执行器。**

理由：

1. **违背通用原则**：`skill.capabilities.json` 是规范外的私有格式。文档原则是「只要符合官方规范的 Skill 目录都能用同一套规则接入」，而私有清单要求作者额外写一份，纯官方 Skill 拿不到任何执行能力。
2. **与已有 MCP 重复**：`src/mcp/`（8 文件 1038 行）已提供 stdio / HTTP 传输、分页列工具、调用、取消、关闭。接口型能力本来就该走 MCP server。
3. **撞上非目标**：`AGENT.md` 第 9 节明确「内置网络工具」当前不做；核心库目前没有任何 `fetch` 工具。
4. **安全论断站不住**：自建域名白名单 + 禁本机内网 + 跳转复查挡不住 DNS rebinding 与 TOCTOU —— 看起来比方案一更可控，实际换了一类更难防的风险。

**保留的替代路径**：

- 接口型 Skill 走 MCP：Skill 说明书 + 一个 MCP server（第二段的演进位里）。
- 以后若确实需要受限 HTTP 能力，应作为 `src/mcp/http.ts` 的一个受限传输能力来评估，**不给 Skill 发明新清单格式**。

---

## 6. 与原文档的差异对照

| 原文档条目 | 本文结论 |
| --- | --- |
| 方案一 / 二 / 三并列，按场景选一套 | 改为两段式：第一段（方案一最小内核）+ 第二段（方案三的零改动独立包形态）；方案二搁置 |
| 方案一 1.2「不符合官方命名…先提醒并降级加载」 | 改为严格校验 + 告警跳过，**不降级加载** |
| 方案一 1.2「其他语言要在可信配置里显式登记解释器」 | 保留，并明确**不做 shebang 推断** |
| 方案一 1.5「旧的非官方执行方式不保留专用兼容逻辑」 | 改为 `tools.mjs` **保留但默认关闭**，定位为可信层强类型增强 |
| 方案一 1.2 第 5 点「给未来留的接口」（来源 / 执行器抽象） | **删除**，违反「不为假设需求预留扩展点」；由第二段承担 |
| 方案三「新增宿主模块与入口、核心宿主客户端和适配层」，投入「高」 | 改为外部独立包 + 现有 MCP 客户端接入，**核心库零改动**，投入「低」 |
| 方案三「主屋和车间都解析一次，规则要保持一致」 | 解析层从 `src/index.ts` 导出，独立包复用同一函数 |
| frontmatter 字段清单 | 补上漏掉的 **`license`** |
| `allowed-tools` | 统一为「解析 + 展示 + 告警，不强制」，三处口径一致 |
| 索引卡 token 预算 | 新增 `skills.indexMaxBytes` 总量上限 |
| 子进程 stdin | 明确**关闭**，不提供 stdin 输入 |
| 脚本输出可信度 | 明确按**不可信文本原样回填**，不解析不加工不记日志 |
| 工具命名空间 | 明确三个**全局**工具名，并说明与 `skill__<name>__<tool>` 共存与冲突检测 |
| 复用现有实现 | 明确复用 `shell.ts` 进程内核与 `workspace.ts` realpath 围栏，并要求抽取后 `run_shell` 行为不变 |
| 破坏性变更 | 新增 3.8 节清单（4 项变更 + 受影响测试 + 需同步文档） |

---

## 7. 实施顺序建议

1. **抽进程内核**：从 `shell.ts` 抽出共享模块，跑通现有 `test/tools` 全绿，确认 `run_shell` 行为零变化。
2. **解析层重写**：`src/skills/parse.ts` 纯函数 + 全覆盖单测（含 `name` == 目录名、6 字段、未知字段）。
3. **索引卡 + 三个工具**：`buildSystemPrompt` 改为只输出索引卡；实现 `skill__use` / `skill__read_file` / `skill__run_script`。
4. **配置与信任闸门**：`skills.*` 新增字段、默认值与上限、未信任层忽略规则。
5. **`tools.mjs` 默认关闭**：`skills.code.enabled` + 告警。
6. **文档同步**：按 3.8 节清单更新 `AGENT.md`、`README.md`、`docs/config-design.md`、`.harness/config.example.yaml`，并写明破坏性变更。

每一步结束都应满足 `AGENT.md` 第 3 节的完成标准：`pnpm typecheck` 通过、`pnpm test` 通过、新增行为有对应测试、公共 API / 目录结构 / 约束变化同步更新 `AGENT.md`。
