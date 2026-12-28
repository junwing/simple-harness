# PR #3 文档评审归档与闭环记录

> 评审对象：`docs/web-ui-plan3-guide.md`（方案三 Web UI 实施手册）  
> 所属 PR：[junwing/simple-harness#3](https://github.com/junwing/simple-harness/pull/3)（分支 `feature/web-ui-bff-spa`）  
> 评审基线：`3ba5b19`（手册首次提交，1291 行）、`137b763`（第二轮评审基线，1342 行）  
> 首轮评审：review `6513634701`（COMMENT 类型 PR review，`state: COMMENTED`，评审人 `junwing`，2026-12-26）  
> 第二轮评审：review `6514105682`（COMMENT 类型 PR review，`state: COMMENTED`，评审基线 `137b763`，评审人 `junwing`，2026-12-26）  
> 整改提交：`0dc5107`（R-01~R-14）、`c81d08c`（二次复核补充 R-16）、`9249304`（N-01~N-03、N-05）；归档更新见本文件所在提交（N-04 及第二轮记录）  
> 归档日期：2026-12-26  
> 最终结论：**通过，文档符合发布标准**；两轮评审闭环完成（累计 21/21 项关闭）

## 1. 评审结论摘要

- 评审方式：通读全文，并逐条对照 `src/` 源码核验附录 F 的 8 项基线断言。
- 基线核验结论：附录 F 原 8 条关于 `AgentEvent` 7 类、`createHarnessFromConfig` 签名、`ResolvedConfig` 深冻结、FileSession 规则、内置工具默认值/上限、项目脚本与版本、AGENT.md 约束、信任闸门的断言**全部准确**。
- 首轮评审共提出问题 **15 项**：阻断 4、严重 4、轻微 1、建议 6；结论为“需修改后复核”。
- 首轮二次复核在整改结果上再次核验，新发现 1 项轻微问题（R-16，压测限流参数未同步放宽），当场补充修正并复核通过；首轮累计 **16 项全部关闭**：阻断 4、严重 4、轻微 2、建议 6。
- 第二轮评审（review `6514105682`，基线 `137b763`）复核确认首轮 16 项全部关闭，新提出 5 项轻微问题（N-01~N-05）；整改提交 `9249304` 与归档更新后，5 项全部关闭。
- 最终累计 **21 项全部关闭**：阻断 4、严重 4、轻微 7、建议 6；无遗留阻塞项。

## 2. 问题台账（按严重程度分类）

统一说明：整改责任人均为文档维护者（R-15 责任人为 PR 维护者）；两轮整改截止时间均为 **2026-12-27 18:00（Asia/Shanghai）**；首轮实际于 **2026-12-26 17:48（Asia/Shanghai）前**完成，第二轮于 **2026-12-26 19:32（Asia/Shanghai）**完成手册整改与 PR 反馈、随后完成归档更新，均通过复核。下表中 R 项位置与行号均指整改提交 `0dc5107` / `c81d08c` 中的 `docs/web-ui-plan3-guide.md`；N 项位置与行号均指整改提交 `9249304` 中的 `docs/web-ui-plan3-guide.md`（N-04 指 `docs/pr-3-doc-review-archive.md`，见本文件所在提交）。

### 2.1 阻断（4 项）

| 编号 | 问题摘要 | 修改位置 | 修改建议 | 预期完成标准 | 责任人 / 截止 | 整改与复核结果 |
| --- | --- | --- | --- | --- | --- | --- |
| R-01 | §4.3 固定调用缺少 `deps.registry`，`scopeConfig` 未覆盖 `model`；§4.7 的 `dev-fake` 会抛 `CONFIG_PROVIDER_NOT_FOUND` | §4.3、§4.7 | 补充 dev 分支：显式注入带 `dev-fake` 的 `registry`，并把 `model.type` 改为 `dev-fake`、`apiKey` 置空；说明加载阶段需占位密钥 | 按文档伪代码可成功注册并运行 Fake Provider，registry 与 model 两处覆盖均明确 | 文档维护者 / 2026-12-27 18:00 | **已关闭**（`0dc5107`）：L585–608 增加 fake 分支；L659 同步 §4.7；已对照 `src/runtime/bootstrap.ts` 与 `src/providers/registry.ts` 确认默认注册表仅含 `openai-compatible` / `anthropic` |
| R-02 | §2.5 仅要求修订 AGENT.md 第 9 节，遗漏第 2 节硬约束（运行时仅 `yaml`、devDeps 仅 `typescript` 与 `@types/node`） | §2.5 步骤 1 | 明列第 2 节第 2 条与第 9 节的修订措辞，说明 Web 依赖只允许存在于独立 workspace 包 | 两处修订措辞可直接照抄执行，不再与 AGENT.md 硬约束冲突 | 文档维护者 / 2026-12-27 18:00 | **已关闭**（`0dc5107`）：L238–240 明确列出两处修订文本 |
| R-03 | §4.2 将 `WEB_HARNESS_CONFIG` 标为“生产建议”，且未处理 `HARNESS_CONFIG` / `HARNESS_TRUST_PROJECT`；两者缺失会重新启用自动发现并隐式影响信任策略 | §2.3、§4.2、§4.3 | 标为必填并加入启动校验；拒绝服务环境中出现 `HARNESS_CONFIG` 与 `HARNESS_TRUST_PROJECT`；说明 `trustProject` 的 `??` 解析规则与显式 `false` | 启动校验清单可拦截缺配置、误用 `HARNESS_CONFIG`、误设 `HARNESS_TRUST_PROJECT` 三种情况 | 文档维护者 / 2026-12-27 18:00 | **已关闭**（`0dc5107`）：L167–186、L497、L530、L536–537 已修改；已对照 `src/config/env.ts` 与 `src/config/index.ts` 确认 `options.configPath ?? readExplicitConfigPath(env)` 及 `HARNESS_TRUST_PROJECT` 解析 |
| R-04 | 先开 SSE 再调用 `agent.run`，导致 §3.3 的 502 `PROVIDER_ERROR` JSON 分支不可达，T11 的“二选一”表述错误 | §3.3、§3.4、§4.5、§8.2 T11 | 删除 502 分支与二选一表述，统一为流内 `run_error(PROVIDER_ERROR)`；列清开流前 JSON 错误的实际来源 | 错误码表、SSE 规则、运行流程与用例四处一致，无不可达分支 | 文档维护者 / 2026-12-27 18:00 | **已关闭**（`0dc5107`）：错误表移除 502 行（L387–390 增加说明）；L431–432、L644–648、L972 同步；grep 确认无 `502` JSON 分支残留 |

### 2.2 严重（4 项）

| 编号 | 问题摘要 | 修改位置 | 修改建议 | 预期完成标准 | 责任人 / 截止 | 整改与复核结果 |
| --- | --- | --- | --- | --- | --- | --- |
| R-05 | `scopeConfig` 强制 `tools.builtin.enabled: true`，与 §6.4 及 AGENT.md 4.8 的“关闭全部内置工具”降级手段矛盾 | §4.3 | 保留基准配置的 `tools.builtin.enabled`，仅强制覆盖 `shell.enabled: false` | 作用域配置代码片段与 §6.4 降级表述一致，敏感环境仍可整体关闭内置工具 | 文档维护者 / 2026-12-27 18:00 | **已关闭**（`0dc5107`）：L557–568 移除 `enabled: true` 强制覆盖并补充说明 |
| R-06 | §8.4“100 路并发 SSE”与 `WEB_MAX_ACTIVE_SESSIONS` 默认 50 冲突，验收指标不可执行 | §8.4 | 写明压测环境将上限调至 120，使用 100 个会话各 1 路运行，并给出默认 50 下的基线 | 并发指标明确可执行，不会因 `SESSION_CAPACITY` 误判失败 | 文档维护者 / 2026-12-27 18:00 | **已关闭**（`0dc5107`，L1050；`c81d08c` 补充限流参数调整） |
| R-07 | §2.5 步骤 6 仅用 `pnpm add`，不会写入 `workspace:*` 协议依赖 | §2.5 步骤 5–6 | 明确三个子包的 `workspace:*` 依赖须在创建 `package.json` 时手写，`pnpm add` 仅用于 npm 包 | 每个包的依赖清单与安装命令可复现，无缺失 workspace 依赖 | 文档维护者 / 2026-12-27 18:00 | **已关闭**（`0dc5107`）：L298–300 增加手写 workspace 依赖说明 |
| R-08 | 密码作为命令行参数传给 `hash-password.ts`，会泄露到 shell history 与 `ps` | §2.4、§6.1、附录 B | 改为 stdin 或关闭回显的交互输入，脚本规格与示例同步更新 | 全文不再出现命令行明文密码用法，脚本只从 stdin/交互输入读取 | 文档维护者 / 2026-12-27 18:00 | **已关闭**（`0dc5107`）：L201–208、L796、L1217 已修改；grep 确认无 `hash-password.ts '<密码>'` 残留 |

### 2.3 建议（6 项）

| 编号 | 问题摘要 | 修改位置 | 修改建议 | 预期完成标准 | 责任人 / 截止 | 整改与复核结果 |
| --- | --- | --- | --- | --- | --- | --- |
| R-09 | §4.7 的 `usage` / `finish` 属 ProviderEvent，非 `AgentEvent`，层级表述易导致实现者将其塞入 SSE 信封 | §4.7 | 显式注明 Provider 层与 SSE 信封的边界；用量只在 `run_end.usage` 输出 | 事件层级表述无歧义，明确不得直接写入 SSE 信封 | 文档维护者 / 2026-12-27 18:00 | **已关闭**（`0dc5107`）：L659–669 更新行为表并增加事件层级说明 |
| R-10 | §5.3 步骤 4 仅写“拼接为字符串”，未说明多行 `data:` 的连接符 | §5.3 步骤 4 | 明确按 SSE 规范用 `\n` 连接多行 `data:` | 解析规则符合 SSE 规范、无歧义 | 文档维护者 / 2026-12-27 18:00 | **已关闭**（`0dc5107`）：L733 明确 `\n` 连接 |
| R-11 | §5.2 Vite 默认 `assetsInlineLimit` 可能内联 `<style>`，与 §6.5 `style-src 'self'` 冲突 | §5.2 | 补充 `build.assetsInlineLimit: 0`，高亮主题等 CSS 走外部样式表 | 构建配置与 §6.5 CSP 策略一致，产物无内联样式 | 文档维护者 / 2026-12-27 18:00 | **已关闭**（`0dc5107`）：L717 增加构建配置要求 |
| R-12 | 会话列表条数硬编码 200，无环境变量控制 | §3.2、§4.2、§4.4、附录 C | 新增 `WEB_SESSION_LIST_MAX`（默认 200，范围 1–500）并统一引用 | 参数表、接口说明、列表规则与示例一致使用该环境变量 | 文档维护者 / 2026-12-27 18:00 | **已关闭**（`0dc5107`）：L353、L516、L626、L1242 已同步 |
| R-13 | 附录 C 的 `HARNESS_API_KEY=<...>` 占位行与 compose `env_file` 冲突 | 附录 C | 删除该行，改为注释说明由部署平台/密钥系统注入 | 示例环境文件中无该占位行，不产生字面量注入风险 | 文档维护者 / 2026-12-27 18:00 | **已关闭**（`0dc5107`）：L1244 改为注释；L1249 开发环境说明同步占位密钥 |
| R-14 | 附录 F 第 9 行引用“用户要求 1–5”，正文无该清单，属悬空引用 | 附录 F | 改为按手册目录与校验节点描述要素覆盖 | 附录 F 无悬空引用，读者可直接核对 | 文档维护者 / 2026-12-27 18:00 | **已关闭**（`0dc5107`）：L1340 重写为“文档完整性与要素覆盖” |

### 2.4 轻微（2 项）

| 编号 | 问题摘要 | 修改位置 | 修改建议 | 预期完成标准 | 责任人 / 截止 | 整改与复核结果 |
| --- | --- | --- | --- | --- | --- | --- |
| R-15 | PR #3 描述仍写“当前提交为空提交，仅用于建立跟踪”，与分支已含 1291 行手册不符 | PR #3 描述 | 更新描述反映文档提交、评审闭环与后续代码提交安排 | PR 描述与分支实际内容一致 | PR 维护者 / 2026-12-27 18:00 | **已关闭**（2026-12-26）：PR 描述已更新为“当前已包含方案三实施手册与文档评审闭环记录；后续代码开发提交统一推送到本分支” |
| R-16 | 二次复核新发现：§8.4 压测仅放宽会话上限，未放宽 `WEB_RATE_LIMIT_RUNS_PER_MIN=10` 等限流，100 路并发会触发 429 | §8.4 | 压测环境同步调大运行与 API 限流（或多用户分摊），避免限流干扰容量结论 | 压测前置配置完整，成功指标可执行且不出现限流误报 | 文档维护者 / 2026-12-27 18:00 | **已关闭**（`c81d08c`）：L1050 补充限流参数调整要求 |

### 2.5 第二轮评审轻微（5 项）

| 编号 | 问题摘要 | 修改位置 | 修改建议 | 预期完成标准 | 责任人 / 截止 | 整改与复核结果 |
| --- | --- | --- | --- | --- | --- | --- |
| N-01 | §4.3 fake 分支示例使用 `ResolvedConfig` 类型注解，但 import 清单缺失该导入 | §4.3 | 补充 `import type { ResolvedConfig } from 'learn-agent';` | 示例导入完整，与 `src/index.ts` 公共导出一致 | 文档维护者 / 2026-12-27 18:00 | **已关闭**（`9249304`）：L593 补充导入；已核对 `src/index.ts` 导出 `ResolvedConfig` |
| N-02 | §4.7 未声明 Fake Provider 必须实现 `Provider` 接口形状，也未提示 `tool_call` 的 `call` 为 `ToolCall { id, name, input }`（字段是 `input` 而非 `arguments`） | §4.7 | 增加 `Provider` 接口约束（`readonly name`、`stream(request, signal?)`、`AsyncIterable<ProviderEvent>`、尊重 `signal`）与 `tool_call` 事件形状说明 | 实现者可仅凭文档写出符合核心类型的 Fake Provider，无字段名歧义 | 文档维护者 / 2026-12-27 18:00 | **已关闭**（`9249304`）：L665 增加接口与事件形状说明；已对照 `src/types.ts` |
| N-03 | R-05 改为继承 `tools.builtin.enabled` 后，`[tool]` 用例（T07）依赖内置工具开启的隐含前提未写明 | §4.3、§4.7、§8.2 T07 | 注明基准配置需保持 `tools.builtin.enabled: true`（默认）；关闭内置工具时说明预期工具失败路径与具体结果 | 与 `scopeConfig` 继承行为一致；T07 断言覆盖文件存在/不存在与关闭内置工具三种情况 | 文档维护者 / 2026-12-27 18:00 | **已关闭**（`9249304`）：L572、L677、L974 三处同步；已核对 `src/agent.ts` 未注册工具返回 `isError: true` 且内容为 `Tool "read_file" is not registered` |
| N-04 | 本归档文件头部将首轮评审类型误写为“COMMIT 类型评论”，实际为 `event=COMMENT` 的 PR review（`state: COMMENTED`） | 归档文件头部 | 改为“COMMENT 类型 PR review（`state: COMMENTED`）”，并同步第二轮评审元信息 | 元信息与实际 GitHub review 事件类型一致 | 文档维护者 / 2026-12-27 18:00 | **已关闭**（本文件所在提交）：头部元信息已修正，并补充第二轮评审、台账、复核与闭环记录 |
| N-05 | §2.3 示例代码仅校验 `WEB_HARNESS_CONFIG` 非空，未体现拒绝 `HARNESS_CONFIG` / `HARNESS_TRUST_PROJECT` 存在的固定策略 | §2.3 | 代码块增加存在即抛错的校验，说明同步指向 §4.3 完整校验顺序 | 示例可直接照抄实现启动校验，与 §4.2、§4.3 策略一致 | 文档维护者 / 2026-12-27 18:00 | **已关闭**（`9249304`）：L169–178 补充校验代码，L187、L189 同步说明；已对照 `src/config/index.ts`、`src/config/env.ts` |

## 3. 同步与整改时间线

| 时间（Asia/Shanghai） | 动作 | 记录 |
| --- | --- | --- |
| 2026-12-26 | 评审人在 PR #3 发布正式评审（COMMENTED，commit `3ba5b19`） | review `6513634701` |
| 2026-12-26 17:47:16 | 将 15 项问题按严重程度汇总，连同修改建议、位置、完成标准与截止时间同步给文档维护者 | [PR 评论 8090062511](https://github.com/junwing/simple-harness/pull/3#issuecomment-8090062511) |
| 2026-12-26 | 文档维护者提交整改：R-01~R-14 文档修复、R-15 更新 PR 描述 | 提交 `0dc5107`；PR 描述已 PATCH 更新 |
| 2026-12-26 | 二次复核发现 R-16（压测限流冲突），补充修正 | 提交 `c81d08c` |
| 2026-12-26 17:48:23 | 评审人发布二次复核结论与评审闭环通知 | [PR 评论 8090082301](https://github.com/junwing/simple-harness/pull/3#issuecomment-8090082301) |
| 2026-12-26 | 归档评审台账与闭环记录至本文件并推送分支 | 本文件所在提交（`137b763`） |
| 2026-12-26 19:28:25 | 评审人在 PR #3 发布第二轮评审（COMMENTED，commit `137b763`），提出 5 项轻微问题 N-01~N-05 | review `6514105682` |
| 2026-12-26 | 文档维护者完成手册整改（N-01~N-03、N-05）并推送分支 | 提交 `9249304` |
| 2026-12-26 19:32:37 | 逐条反馈 N-01~N-05 处理结果、修改内容与验证结论 | [PR 评论 8091923687](https://github.com/junwing/simple-harness/pull/3#issuecomment-8091923687) |
| 2026-12-26 19:32:40 | 评审人发布第二轮复核与闭环结论（5/5 关闭，累计 21/21） | [PR 评论 8091924510](https://github.com/junwing/simple-harness/pull/3#issuecomment-8091924510) |
| 2026-12-26 | 归档更新（N-04、第二轮台账、时间线、复核与闭环）并推送分支 | 本文件所在提交 |

说明：仓库仅有一个协作者账号 `junwing`，无法创建独立评审账号；“同步给文档作者”通过 PR 评审 + 汇总评论完成并保留可追溯记录，评审人与文档维护者角色在台账中分别标注。两轮全部整改均在截止时间前完成。

## 4. 复核验证记录

### 4.1 逐项复核

- 对 R-01~R-15：逐条核对文档中对应修改位置、修改内容、与源码基线的一致性，确认全部满足“预期完成标准”；并 grep 确认旧表述无残留（例如无 `| 502 |` 错误行、无命令行明文密码示例、无 `enabled: true` 的 scopeConfig 强制覆盖、无“用户要求 1–5”引用）。
- 对 R-16：复核 §8.4 压测条目已同时覆盖会话上限与限流参数，避免 200/429/503 误判。
- 复核范围覆盖原评审全部 15 项 + 二次复核新增 1 项，共 16 项；结论全部为“已关闭”。

### 4.2 源码基线复核

| 复核点 | 依据文件 | 结论 |
| --- | --- | --- |
| 缺少 `deps.registry` 时仅使用默认注册表（`openai-compatible`、`anthropic`） | `src/runtime/bootstrap.ts`、`src/providers/registry.ts` | 与 R-01 整改一致；`dev-fake` 必须显式注入 registry |
| `options.configPath ?? HARNESS_CONFIG`、`trustProject` 环境兜底 | `src/config/index.ts`、`src/config/env.ts` | 与 R-03 整改一致；启动校验策略已写入 §4.3 |
| AGENT.md 第 2 节硬约束与第 9 节非目标原文 | `AGENT.md` | 与 R-02 给出的修订措辞一致 |
| `ResolvedModelConfig.apiKey: string` 必填与加载校验时机 | `src/config/types.ts`、`src/config/validate.ts` | 与 fake 模式“占位密钥通过校验后再置空覆盖”的说明一致 |
| ProviderEvent（`tool_call` / `usage` / `finish`）与 AgentEvent 的边界 | `src/agent.ts`、`src/types.ts` | 与 R-09 整改说明一致 |
| 内置工具默认值/上限、FileSession 规则、脚本与版本（附录 F） | `src/tools/builtin/types.ts`、`src/session/file.ts`、`package.json` | 原断言仍全部准确，无回归 |

### 4.3 格式与完整性复核

- 首轮复核时文档共 1342 行，代码围栏 72 个全部配对闭合，14 个 Markdown 表格列数一致；第二轮复核后更新为 1348 行（见 4.6）。
- 校验节点编号统一为 V1–V7，内部章节引用无悬空；附录 F 更新后无外部不可核对引用。
- 新增参数 `WEB_SESSION_LIST_MAX` 在参数表、API 说明、列表规则与附录 C 四处一致；`WEB_HARNESS_CONFIG` 必填要求在 §2.3、§4.2、§4.3 三处一致。

### 4.4 第二轮逐项复核

- 对 N-01~N-05：逐条核对 `9249304` 与本文件修改，确认均满足“预期完成标准”，结论全部为“已关闭”。
- N-01：§4.3 fake 分支代码块已包含 `import type { ResolvedConfig } from 'learn-agent';`，与 `src/index.ts` 公共导出一致。
- N-02：§4.7 已明确 `Provider` 接口、`signal` 处理要求及 `ToolCall { id, name, input }` 字段，与 `src/types.ts` 一致。
- N-03：§4.3、§4.7、§8.2 T07 三处均注明 `tools.builtin.enabled: true` 前提与关闭内置工具时的失败路径，与 `src/agent.ts` 一致。
- N-04：本文件头部已改为“COMMENT 类型 PR review（`state: COMMENTED`）”，与实际 review 事件类型一致。
- N-05：§2.3 示例代码已包含拒绝 `HARNESS_CONFIG` / `HARNESS_TRUST_PROJECT` 的校验，说明与 §4.2、§4.3 一致。
- grep 确认头部元信息与元信息说明均已改为“COMMENT 类型 PR review”，不再以“COMMIT 类型评论”描述评审类型（仅台账问题摘要与复核记录保留原误写引用）。

### 4.5 第二轮源码基线复核

| 复核点 | 依据文件 | 结论 |
| --- | --- | --- |
| `ResolvedConfig` 为公共导出 | `src/index.ts` | N-01 补充的 `import type` 可从 `learn-agent` 导入 |
| `Provider`、`ToolCall`、`ProviderEvent` 类型形状 | `src/types.ts` | N-02 接口约束与 `{ type: 'tool_call', call: ToolCall }`、`ToolCall { id, name, input }` 描述一致 |
| 未注册工具的 `ToolResult` 回填行为 | `src/agent.ts` | N-03 所述 `isError: true` 与 `Tool "read_file" is not registered` 与源码一致 |
| `configPath` / `HARNESS_CONFIG` / `HARNESS_TRUST_PROJECT` 解析 | `src/config/index.ts`、`src/config/env.ts` | N-05 新增校验与上述规则及 §4.3 固定策略一致 |

### 4.6 第二轮格式与完整性复核

- 手册现 1348 行；代码围栏 72 个全部配对闭合；14 个 Markdown 表格列数一致（含本次修改的 T07 行）。
- 一致性：`WEB_HARNESS_CONFIG` 必填与禁用变量校验在 §2.3、§4.2、§4.3 一致；`tools.builtin.enabled` 继承前提在 §4.3、§4.7、§8.2 T07 一致；`Provider` 接口说明与 §4.3 fake 分支、§4.7 行为表一致。
- 回归验证：`pnpm typecheck` 通过，`pnpm test` 236/236 通过；本次仅文档修改，无代码行为变更。

## 5. 评审闭环与发布准入检查

- [x] 首轮全部 15 项问题已整改并逐项复核关闭
- [x] 首轮二次复核新发现 1 项（R-16）已补充修正并复核关闭
- [x] 第二轮评审 5 项（N-01~N-05）已逐条处理、反馈并复核关闭
- [x] 评审结果、修改要求、责任人与截止时间已通过 PR 评论同步给文档维护者
- [x] 全部整改（两轮）在截止时间前完成（实际 2026-12-26，截止 2026-12-27 18:00 Asia/Shanghai）
- [x] 两轮复核通过，无遗留阻塞项或回归
- [x] PR #3 描述已同步更新（R-15）
- [x] 评审台账、复核记录与闭环结论已归档至本文件并推送分支
- [x] N-01~N-05 处理结果与闭环结论已反馈至 PR #3（评论 8091923687、8091924510）

**最终发布结论**：`docs/web-ui-plan3-guide.md` 通过两轮复核，符合发布标准；文档评审流程正式闭环。PR #3 继续保持 **Draft** 状态，待后续代码实施、测试与验收完成后，再按正常 PR 流程申请正式合并评审。
