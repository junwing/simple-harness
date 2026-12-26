# Web UI 接入实施手册（方案三：Hono BFF + React SPA）

> 文档状态：设计定稿，待实施  
> 适用仓库：`junwing/simple-harness`（learn-agent）  
> 关联分支 / PR：`feature/web-ui-bff-spa` / [#3](https://github.com/junwing/simple-harness/pull/3)  
> 适用基线：Node.js >= 24、pnpm 12.30.1、learn-agent 0.3.0  
> 目标读者：后端、前端、安全、运维与测试人员

本文是方案三的完整实施指导手册，覆盖从环境准备到上线验收的全部环节。所有步骤均可在仓库中直接执行，不需要依赖未写明的背景知识。文中“必须”表示不能省略；“建议”表示推荐做法；“可选”表示可裁剪项。

**阅读约定**

- 所有命令默认在仓库根目录执行。
- 本文以“标准生产版”为默认交付形态：单实例 BFF、多用户、文件会话、反向代理部署。仅需内部快速试用时，可跳过第 6 章中的审计、限流与观测细节，但不得跳过认证、会话隔离与安全头。
- 多实例、数据库会话、工具审批、模型在线切换不在本版范围，扩展方向见 9.4。
- 每章末尾的“校验节点”必须执行并记录结果后，才能进入下一阶段。

## 通用注意事项（全流程适用）

1. 不得修改核心库 `src/` 的既有行为；Web 层依赖只能写在子包的 `package.json` 中，根包运行时依赖保持只有 `yaml`。
2. 严禁把 `HARNESS_API_KEY`、`WEB_AUTH_SECRET`、用户密码哈希、Cookie 值或完整提示词送入浏览器、日志、镜像与仓库。
3. 排查问题时不得临时关闭认证、CSRF、CSP 或限流；先通过 `requestId` 查日志并定位根因，再修复配置或代码。
4. 生产环境必须保持 `WEB_COOKIE_SECURE=true`，位于反向代理后设置 `WEB_TRUST_PROXY=true`，且提供 `WEB_STATIC_DIR`；HTTP 与 fake Provider 只允许在开发或测试环境使用。
5. 服务端固定 `trustProject=false` 且强制关闭 Shell；不要通过项目配置或环境变量尝试绕过。内置文件工具仍会改写用户自己的工作区，部署方需知悉并隔离重要数据。
6. 同一会话只允许一个运行；所有退出路径都必须在 `finally` 中释放锁。除会话管理流程外，不要绕过 `SessionManager` 直接调用 `agent.run`。
7. SSE 必须逐事件刷新并通过心跳保活；反向代理必须关闭缓冲与压缩，否则流式体验会退化为整段返回。
8. 本版为单实例设计（内存会话池、限流计数、审计日志输出到 stdout）；不要直接横向扩展 BFF 实例，确需多实例时先按 9.4 完成共享存储与事件重放设计。
9. 所有自动化测试必须离线；`WEB_DEV_FAKE_PROVIDER=1` 仅允许在非生产环境启用，生产误配应导致启动失败。
10. 所有提交推送到 `feature/web-ui-bff-spa` 分支，并与 PR #3 的描述、验收勾选及本文档保持同步。

---

## 1. 方案概述

### 1.1 目标

为 learn-agent 增加可落地的 Web UI 接入层，采用“独立 BFF + 独立 SPA”架构：

1. 服务端通过 BFF 调用核心库 `createHarnessFromConfig` 装配运行时，将 `Agent.run()` 的 `AgentEvent` 流转换为 SSE 推送给浏览器。
2. 前端提供会话管理、历史回放、流式对话、工具调用过程展示、取消与错误提示。
3. 多用户隔离：每个用户拥有独立工作区与会话目录，未认证请求无法访问任何业务接口。
4. 安全基线：Cookie 会话、CSRF、CSP、限流、请求大小限制、审计日志，API Key 只保留在服务端。
5. 可靠运维：SSE 心跳与反向代理配置、优雅关闭、会话备份、结构化日志与基础指标。
6. 核心库约束不变：`src/` 不引入框架依赖，现有 CLI 与库 API 行为不变。

### 1.2 总体架构

```text
浏览器（React SPA，静态资源由 BFF 或反向代理提供）
    │  Cookie 会话 + CSRF 头 + JSON / SSE（同源）
    ▼
反向代理（Nginx / Caddy，TLS，关闭 SSE 缓冲）
    ▼
BFF 服务（server/，Hono + @hono/node-server，Node 24）
    ├─ 中间件：requestId、安全头、请求体限制、认证、CSRF、限流、日志
    ├─ SessionManager：sessionId → 运行时、会话级互斥、取消、空闲回收
    ├─ SSE 编码：DTO 信封、seq、心跳、异常收尾
    └─ createHarnessFromConfig → HarnessRuntime
             ├─ Provider（openai-compatible / anthropic）
             ├─ ToolRegistry（内置文件工具；Shell 强制关闭；Skills / MCP 按配置）
             └─ FileSession（每用户独立 JSONL 会话目录）
```

一次对话的完整链路：

1. 浏览器先通过 `POST /api/auth/login` 获得会话 Cookie 与 CSRF Cookie。
2. 前端调用 `POST /api/sessions/:id/runs`，携带 `X-CSRF-Token` 与输入内容。
3. BFF 检查会话归属与互斥锁，组装用户级作用域的配置并创建或复用运行时。
4. BFF 以 SSE 响应头打开流，订阅 `agent.run(input, { signal })`。
5. 每个 `AgentEvent` 被包装为带 `v / seq / runId / sessionId / type / payload / ts` 的事件帧；空闲期间每 10 秒发送一次 `: ping` 心跳。
6. 客户端断连或主动取消时，BFF 调用 `AbortController.abort()`，等待 agent loop 清理本次运行并释放锁。
7. 运行结束或异常时，BFF 发送 `run_end` 或 `run_error` 后关闭流；`finally` 中释放会话锁。
8. 服务退出时停止接收新连接，取消在途运行，并对全部运行时调用 `runtime.close()` 关闭 MCP 连接。

### 1.3 技术选型基线

| 层次 | 选定方案 | 说明 |
| --- | --- | --- |
| BFF 框架 | Hono + `@hono/node-server` | Web 标准 Request/Response，体积小，TS 友好，支持流式响应；不使用任何 Agent / Harness 框架 |
| 运行环境 | Node.js 24 ESM + TypeScript | 服务端源码可直接用 Node 原生类型剥离运行；生产推荐运行编译产物 |
| 前端 | Vite + React + TypeScript | 流式解析使用 `fetch + ReadableStream`，不使用仅支持 GET 的 `EventSource` 发送消息 |
| 前端渲染 | markdown-it + DOMPurify + highlight.js + 原生 CSS 变量 | 不引入富文本编辑器；如需组件库可后续替换，不影响契约与后端 |
| 共享契约 | `packages/contract` | 纯 TypeScript，无运行时依赖，被 `server/` 与 `web/` 同时引用 |
| 会话存储 | 现有 `FileSession`（JSONL） | 每用户独立目录，单实例假设；数据库存储不在本版范围 |
| 反向代理 | Nginx（或等价 Caddy 配置） | 关闭 SSE 缓冲、关闭事件流压缩、延长读超时 |
| 测试 | 后端 `node:test`，前端 Vitest + Testing Library，端到端 Playwright | 全部测试不得访问真实网络，统一使用 fake Provider / fake fetch |
| 部署 | Node 24 基础镜像 + 反向代理 | 单实例；多实例见 9.4 |

若团队坚持使用 Fastify 或 Vue，只需替换对应实现层，契约、会话编排、安全基线、部署配置与验收标准保持不变，本文不重复给出替换步骤。

### 1.4 核心约束（不可放宽）

| 约束 | 落地要求 |
| --- | --- |
| 核心库零框架 | 不修改 `src/` 既有行为；新增依赖只允许出现在 `server/`、`web/`、`packages/contract/` 的独立 `package.json` 中；根 `package.json` 运行时依赖仍只有 `yaml` |
| ESM + 可擦除 TS | `packages/contract` 与 `server/` 遵循核心库同构约束：使用 ESM、`.ts` 相对导入、`import type`，禁止 `enum`、`namespace`、构造函数参数属性、旧式装饰器；`web/` 使用 Vite 默认模块解析即可 |
| 配置信任闸门 | 服务端固定 `trustProject: false`，不因任何请求参数开启；不信任项目内配置提供的模型连接、工具与 Skills |
| 工具暴露 | 服务端强制 `tools.builtin.shell.enabled = false`；本版不提供 Web 侧开启 Shell 的入口 |
| 每会话单运行 | 同一会话同一时刻只允许一个 run，重复发起返回 409；取消或断连后必须释放锁 |
| 密钥安全 | 模型 API Key、Cookie 签名密钥、CSRF 密钥、用户密码哈希只存在服务端；前端产物与接口响应不得包含 |
| 测试离线 | 单元、集成、契约、E2E 全部使用 fake Provider / fake fetch，不访问真实模型网络 |
| 不越界 | 每用户工作区与会话目录由服务端按用户 id 固定派生，不接收客户端传入的目录参数；拒绝符号链接逃逸 |

---

## 2. 前置条件与依赖准备

### 2.1 环境检查

在仓库根目录执行：

```bash
node -v          # 必须为 v24.x，且 >= 24
pnpm -v          # 必须为 12.30.1（与 package.json 的 packageManager 一致）
git --version
docker --version # 仅部署阶段需要；本地开发可跳过
```

若 pnpm 版本不一致，执行 `corepack enable && corepack prepare pnpm@12.30.1 --activate` 后重新校验。若 Node 版本低于 24，必须先升级，不能通过修改 `tsconfig` 绕过。

部署前还需确认：目标域名与 TLS 证书可用；反向代理 443 端口可用；BFF 端口（默认 8787）仅监听本机或内网；服务器可访问模型服务地址；浏览器为支持 `fetch` 流式读取与 `ReadableStream` 的现代版本。

模型服务连通性检查（可选，不写入自动化测试）：

```bash
curl -sS -o /dev/null -w '%{http_code}\n' \
  -H "Authorization: Bearer $HARNESS_API_KEY" \
  "$HARNESS_BASE_URL/models"
```

预期返回 `200` 或 `401`（取决于服务商是否开放模型列表）；只要不是 DNS/连接超时即可。不要把命令输出或 API Key 写入仓库、日志或文档。

> **校验节点 V1（环境）**
> - `node -v` 输出 `v24.x`。
> - `pnpm -v` 输出 `12.30.1`。
> - 仓库根目录存在 `node_modules/`，`pnpm install` 可成功执行。

### 2.2 仓库与协作前置

本工作使用已创建的分支与 Draft PR：

```bash
git status --short --branch   # 必须为 feature/web-ui-bff-spa，且工作区干净
git fetch origin main
git rev-parse main origin/main  # 两个 SHA 应一致；不一致时先合并或变基最新 main
```

- 后续所有提交都推送到 `feature/web-ui-bff-spa`，不直接推 `main`。
- 提交信息使用 Conventional Commits，例如 `feat(web-server): ...`、`feat(web-client): ...`、`docs(web): ...`。
- 每次提交前必须通过根目录 `pnpm typecheck && pnpm test`；涉及 Web 包时追加对应包检查命令。

### 2.3 模型与运行时配置

服务端通过显式配置文件提供模型连接，避免依赖仓库内配置层：

1. 创建目录与配置文件：

```bash
sudo mkdir -p /etc/harness /var/lib/harness/workspaces /var/lib/harness/sessions
sudo chown -R <service-user> /var/lib/harness
sudo chmod 700 /etc/harness /var/lib/harness
sudo chmod 600 /etc/harness/harness.yaml   # 文件创建后执行
```

2. 按附录 A 写入 `/etc/harness/harness.yaml`，至少包含 `version: 1`、一个 `models` 条目、`defaultProfile` 与对应 `profiles`。模型鉴权使用 `apiKeyEnv: HARNESS_API_KEY`，不要写字面量密钥。
3. 将 `HARNESS_API_KEY` 放入服务进程环境（systemd `EnvironmentFile`、容器 secret 或部署平台环境变量），不要写入配置文件、镜像或前端。
4. 服务端加载配置时必须显式指定 `WEB_HARNESS_CONFIG`（所有环境均必填，缺失或文件不可读时拒绝启动）：

```ts
const configPath = process.env.WEB_HARNESS_CONFIG;
if (!configPath) {
  throw new Error('必须设置 WEB_HARNESS_CONFIG');
}
// 禁止使用 HARNESS_CONFIG 替代显式配置，也禁止通过 HARNESS_TRUST_PROJECT 影响信任闸门
if (process.env.HARNESS_CONFIG !== undefined || process.env.HARNESS_TRUST_PROJECT !== undefined) {
  throw new Error('禁止设置 HARNESS_CONFIG / HARNESS_TRUST_PROJECT');
}
const baseConfig = loadHarnessConfig({
  configPath,
  cwd: process.env.WEB_WORKSPACE_ROOT,
  env: process.env,
  trustProject: false,
});
```

说明：
- `loadHarnessConfig` 实际按 `options.configPath ?? readExplicitConfigPath(env)` 选择显式配置，而 `readExplicitConfigPath` 读取的是 `HARNESS_CONFIG` 环境变量。两者都缺失时会重新启用自动发现（从 `cwd` 向上查找 `.harness/` 与用户目录），因此上面的启动校验在缺少 `WEB_HARNESS_CONFIG` 或环境中出现 `HARNESS_CONFIG` 时都会拒绝启动（完整校验顺序见 4.3）。
- 传入 `configPath` 时配置发现被禁用，只加载该文件与 `HARNESS_*` 环境变量覆盖，不会合并 `~/.harness/config.yaml` 或仓库 `.harness/config.yaml`。
- `trustProject` 的解析为 `options.trustProject ?? (HARNESS_TRUST_PROJECT === '1' || 'true')`；本服务显式传 `false`，同时上面的启动校验拒绝环境中出现 `HARNESS_TRUST_PROJECT`，避免误配或后续改动破坏该策略。
- `HARNESS_BASE_URL`、`HARNESS_MODEL`、`HARNESS_PROFILE`、`HARNESS_API_KEY` 仍属允许的模型覆盖变量；生产环境除非有意切换，否则不要设置前三者。

关键事实必须记住：

- `loadHarnessConfig` 返回的 `ResolvedConfig` 是深度冻结对象，不能直接修改；用户级作用域必须通过浅拷贝生成新对象（见 4.3）。
- `session.storage` 必须为 `file`；服务端会为每个用户覆盖 `session.dir`。
- `tools.builtin.shell.enabled` 在服务端作用域中强制为 `false`。
- 启动时把 `config.warnings` 逐条写入结构化日志（字段清洗后输出），不得静默丢弃。

### 2.4 账号与目录准备

服务端使用预置账号文件，不提供注册、找回密码与用户管理界面。

1. 生成密码哈希（哈希脚本在阶段 1 实现，路径 `server/src/scripts/hash-password.ts`）。若当前尚未实现该脚本，可先完成 2.5 的工作区初始化与脚本实现，再回到本步骤生成哈希；阶段 3 认证联调前必须完成：

```bash
read -rsp '输入待哈希密码: ' PW; echo
printf '%s' "$PW" | node server/src/scripts/hash-password.ts
unset PW
# 输出示例：scrypt$16384$8$1$<saltBase64>$<hashBase64>
```

密码只通过 stdin 传入，禁止作为命令行参数（会进入 shell history 与 `ps` 输出）；交互终端下也可直接运行脚本，由脚本关闭回显后读取一行。

2. 按附录 B 写入 `/etc/harness/users.json`，权限设为 `600`。
3. 生成 Cookie 签名密钥并放入服务环境：

```bash
openssl rand -base64 48   # 作为 WEB_AUTH_SECRET，至少 32 字节
```

4. 为每个用户创建目录（服务启动时也会自动创建并校验权限）：

```bash
mkdir -p /var/lib/harness/workspaces/<userId> /var/lib/harness/sessions/<userId>
```

用户 id 规则：`^[a-z0-9][a-z0-9_-]{0,31}$`。工作区根为 `<WEB_WORKSPACE_ROOT>/<userId>`，会话根为 `<WEB_SESSION_ROOT>/<userId>`，均由服务端派生，不能由请求体或查询参数指定。

### 2.5 工作区与依赖准备

Web 相关代码放在独立包中，通过 pnpm workspace 管理：

```text
packages/contract/    # @harness/web-contract：共享 DTO、SSE 信封、运行时校验
server/               # @harness/web-server：BFF 服务
web/                  # @harness/web-client：React SPA
deploy/               # 可选：Dockerfile、compose、Nginx 配置、运维脚本
```

实施步骤：

1. 更新 `AGENT.md`，以下两处必须同步修订（作为独立 docs 提交，在 Definition of Done 检查前完成）：
   - 第 2 节第 2 条（零框架依赖与最小运行时依赖）：改为“核心库（根包）运行时仅允许 `yaml`，禁止引入任何业务相关或 Agent / Harness 框架类依赖；核心库 `devDependencies` 仅允许 `typescript` 和 `@types/node`。Web 接入层代码必须放在独立 workspace 包（`packages/contract`、`server/`、`web/`），可在各自 `package.json` 中声明依赖，但不得被核心库导入。”
   - 第 9 节“当前非目标”：移除“Web / 桌面 UI”，改为“桌面 UI（Web 接入层已启动，见 `docs/web-ui-plan3-guide.md`）”；并在目录结构说明中加入 `docs/web-ui-plan3-guide.md`、`packages/contract/`、`server/`、`web/`。
2. 在仓库根目录创建 `pnpm-workspace.yaml`：

```yaml
packages:
  - 'packages/*'
  - 'server'
  - 'web'
```

3. 在根 `package.json` 的 `exports` 中增加核心库包入口（不修改 `src/`）：

```json
"exports": {
  ".": {
    "types": "./dist/index.d.ts",
    "default": "./dist/index.js"
  }
}
```

4. 在根目录 `.gitignore` 追加：

```text
data/
playwright-report/
test-results/
```

5. 创建三个子包的 `package.json`（按需补充 `exports` 与脚本）：

| 包 | 名称 | 关键脚本 | 依赖 |
| --- | --- | --- | --- |
| `packages/contract` | `@harness/web-contract` | `build`：`tsc -p tsconfig.build.json`；`test`：`node --test "test/**/*.test.ts"` | 无运行时依赖；dev：`typescript`、`@types/node` |
| `server` | `@harness/web-server` | `dev`：`node --watch src/server.ts`；`build`：`tsc -p tsconfig.build.json`；`start`：`node dist/server.js`；`typecheck`：`tsc --noEmit`；`test`：`node --test "test/**/*.test.ts"` | 运行时：`hono`、`@hono/node-server`、`@harness/web-contract`（`workspace:*`）、`learn-agent`（`workspace:*`）；dev：`typescript`、`@types/node` |
| `web` | `@harness/web-client` | `dev`：`vite`；`build`：`vite build`；`preview`：`vite preview`；`typecheck`：`tsc --noEmit`；`test`：`vitest run` | 运行时：`react`、`react-dom`、`@harness/web-contract`（`workspace:*`）、`markdown-it`、`dompurify`、`highlight.js`；dev：`vite`、`@vitejs/plugin-react`、`typescript`、`@types/react`、`@types/react-dom`、`@types/markdown-it`、`vitest`、`jsdom`、`@testing-library/react`、`@testing-library/jest-dom`、`@playwright/test` |

说明：三个子包均设置 `"type": "module"` 与 `"private": true`；`packages/contract` 必须通过 `exports` 暴露构建产物，供 `server` 与 `web` 通过包名导入：

```json
{
  "name": "@harness/web-contract",
  "private": true,
  "type": "module",
  "exports": {
    ".": {
      "types": "./dist/index.d.ts",
      "default": "./dist/index.js"
    }
  },
  "scripts": {
    "build": "tsc -p tsconfig.build.json",
    "typecheck": "tsc --noEmit",
    "test": "node --test \"test/**/*.test.ts\""
  }
}
```

`server` 与 `web` 的 `typecheck` / `test` / `build` 脚本按上表配置；`server` 不需要 `exports`。

注意：workspace 协议依赖（`server` 的 `"learn-agent": "workspace:*"`、`server` 与 `web` 的 `"@harness/web-contract": "workspace:*"`）必须在创建子包 `package.json` 时手写进对应的 `dependencies`；`pnpm add` 不会自动写入 `workspace:*` 协议。先写全三个子包的 `package.json`（含这些依赖与脚本），再执行安装命令；`pnpm add` 仅用于补充 npm 仓库依赖并会保留已有依赖。

6. 安装依赖（依赖版本由 pnpm 写入锁文件）：

```bash
pnpm install
pnpm --filter @harness/web-server add hono @hono/node-server
pnpm --filter @harness/web-client add react react-dom markdown-it dompurify highlight.js
pnpm --filter @harness/web-client add -D vite @vitejs/plugin-react typescript @types/react @types/react-dom @types/markdown-it vitest jsdom @testing-library/react @testing-library/jest-dom @playwright/test
```

说明：`learn-agent` 通过根 `package.json` 的 `exports` 指向 `dist/`，因此首次构建与后续启动前必须先在根目录执行 `pnpm build`。`@harness/web-contract` 同样构建到 `dist/`。

7. `tsconfig` 要求：
   - `packages/contract` 与 `server`：`module` / `moduleResolution` 使用 `NodeNext`，开启 `strict`、`verbatimModuleSyntax`、`erasableSyntaxOnly`、`rewriteRelativeImportExtensions`，构建配置输出 `dist/` 与声明文件。
   - `web`：`moduleResolution: "Bundler"`、`jsx: "react-jsx"`、`lib: ["ES2023", "DOM", "DOM.Iterable"]`、`strict: true`、`noEmit: true`，构建由 Vite 完成。

构建顺序固定为：

```bash
pnpm build                                               # 核心库 → dist/
pnpm --filter @harness/web-contract build
pnpm --filter @harness/web-server build
pnpm --filter @harness/web-client build
```

> **校验节点 V2（工作区与依赖）**
> - `pnpm install` 成功，锁文件更新仅包含新增工作区依赖。
> - `git diff package.json` 只包含 `exports`（以及可选的根脚本），根 `dependencies` 仍只有 `yaml`，`devDependencies` 仍只有 `typescript` 与 `@types/node`。
> - 四步构建命令全部成功，生成 `dist/`、`packages/contract/dist/`、`server/dist/`、`web/dist/`。
> - `pnpm typecheck && pnpm test` 仍通过，核心测试未被改动。

---

## 3. 共享契约（`packages/contract`）

### 3.1 职责与文件

- 只放纯类型、常量、运行时校验函数与 SSE 编解码辅助；不导入 `src/` 或 Node 专属模块，保证浏览器可安全使用。
- 建议文件：`src/index.ts`（统一导出）、`src/events.ts`（事件信封与事件类型）、`src/api.ts`（请求响应 DTO、错误码）、`src/validate.ts`（运行时结构校验）。
- `CONTRACT_VERSION = 1` 作为唯一版本常量。

### 3.2 API 一览

| 方法与路径 | 认证 | 请求 | 成功响应 | 说明 |
| --- | --- | --- | --- | --- |
| `GET /api/health` | 无 | 无 | `200 {"status":"ok"}` | 存活探针 |
| `GET /api/ready` | 无 | 无 | `200/503 {"status":"ready"\|"not_ready","checks":{...}}` | 就绪探针，不返回路径与密钥 |
| `GET /api/metrics` | 可选令牌或仅回环 | 无 | `200 text/plain` | Prometheus 文本格式 |
| `POST /api/auth/login` | 无 | `{"username","password"}` | `200 {"user":{...}}` + Set-Cookie | 登录；失败 401；超限 429 |
| `POST /api/auth/logout` | Cookie + CSRF | 无 | `204` | 清除会话 Cookie 与 CSRF Cookie |
| `GET /api/me` | Cookie | 无 | `200 {"user":{...}}` | 当前用户信息 |
| `GET /api/meta` | Cookie | 无 | `200 {"model","profile?","contractVersion", "limits":{...}}` | 前端展示用元信息，不含密钥 |
| `GET /api/sessions` | Cookie | 无 | `200 {"sessions":[...]}` | 当前用户的会话列表，按 `updatedAt` 降序，最多 `WEB_SESSION_LIST_MAX` 条（默认 200） |
| `POST /api/sessions` | Cookie + CSRF | `{}` | `201 {"session":{...}}` | 创建会话并立即建立空会话文件 |
| `GET /api/sessions/:id/messages` | Cookie | 无 | `200 {"sessionId","messages","truncated","running"}` | 返回最近至多 `WEB_HISTORY_MAX_MESSAGES` 条，按时间升序 |
| `POST /api/sessions/:id/runs` | Cookie + CSRF | `{"input": string}` | `200 text/event-stream` | 发起一轮运行；错误在流开始前以 JSON 返回 |
| `POST /api/sessions/:id/cancel` | Cookie + CSRF | 无 | `202 {"cancelled":true}` | 取消当前运行；无运行返回 409 |
| `DELETE /api/sessions/:id` | Cookie + CSRF | 无 | `204` | 运行中返回 409；文件移入回收目录 |

`Cookie` 行均要求请求携带有效会话 Cookie；`Cookie + CSRF` 还要求请求头 `X-CSRF-Token` 与 `harness_csrf` Cookie 一致，且 `Origin`（若存在）与当前站点同源。`/api/auth/login` 是唯一豁免 CSRF 的写接口。

`WEB_AUTH_MODE=proxy` 时：`POST /api/auth/login` 与 `POST /api/auth/logout` 均返回 404（禁用本地账号登录）；`GET /api/me` 在代理用户头校验通过后，若请求没有 `harness_csrf` Cookie 则补发，前端其余交互保持不变。

### 3.3 错误响应与错误码

非 SSE 错误统一返回：

```json
{
  "error": {
    "code": "RUN_IN_PROGRESS",
    "message": "该会话已有运行中的任务",
    "requestId": "0f5b2c1e-..."
  }
}
```

| HTTP 状态 | 典型 `code` | 触发场景 |
| --- | --- | --- |
| 400 | `INVALID_BODY` / `INVALID_INPUT` / `INVALID_SESSION_ID` | JSON 结构错误、输入为空或超长、会话 id 不合法 |
| 401 | `AUTH_REQUIRED` / `AUTH_INVALID` | 未登录、Cookie 失效、账号密码错误 |
| 403 | `CSRF_INVALID` / `ORIGIN_INVALID` / `FORBIDDEN` | CSRF 校验失败、跨站来源、访问他人资源 |
| 404 | `SESSION_NOT_FOUND` / `NOT_FOUND` | 会话不存在或不属于当前用户 |
| 409 | `RUN_IN_PROGRESS` / `NO_ACTIVE_RUN` | 同会话并发运行；取消不存在的运行 |
| 413 | `PAYLOAD_TOO_LARGE` | 请求体超过限制 |
| 429 | `RATE_LIMITED` | 触发登录、运行或通用限流，响应带 `Retry-After` |
| 500 | `INTERNAL_ERROR` | 未预期异常，日志记录详情，响应不含堆栈 |
| 503 | `SESSION_CAPACITY` / `NOT_READY` / `SHUTTING_DOWN` | 活跃会话已满无法回收、启动未完成、正在关闭 |

SSE 建立后的错误使用 `run_error` 事件收尾，`payload.code` 取值：`ABORTED`、`SHUTTING_DOWN`、`PROVIDER_ERROR`、`HARNESS_ERROR`（沿用 `HarnessError.code`）、`INTERNAL_ERROR`。由于 §4.5 在调用 `agent.run` 前已打开 SSE，模型/Provider 错误固定以流内 `run_error(PROVIDER_ERROR)` 返回，不存在 502 JSON 分支；开流前的 JSON 错误仅来自认证、参数校验、归属、并发、容量与运行时创建失败。

### 3.4 SSE 事件信封与映射

每个事件以命名事件 + JSON 信封发送：

```text
event: text_delta
data: {"v":1,"seq":3,"runId":"...","sessionId":"...","type":"text_delta","payload":{"text":"你好"},"ts":"2026-01-01T00:00:00.000Z"}

: ping
```

信封字段固定为：

```ts
interface RunEventEnvelope<T extends RunEventType = RunEventType> {
  v: 1;
  seq: number;        // 每次 run 从 1 开始严格递增，每个事件 +1
  runId: string;      // 与 run_start 事件的 runId 一致
  sessionId: string;
  type: T;
  payload: RunEventPayloadMap[T];
  ts: string;         // ISO 8601 时间戳
}
```

| 核心 `AgentEvent` | 信封 `type` | `payload` |
| --- | --- | --- |
| `run_start` | `run_start` | `{}`（`runId` 在信封字段） |
| `step_start` | `step_start` | `{"step": number}` |
| `text_delta` | `text_delta` | `{"text": string}` |
| `tool_start` | `tool_start` | `{"call":{"id","name","input"}}` |
| `tool_end` | `tool_end` | `{"call":{"id","name","input"},"result":{"callId","content","isError"}}` |
| `step_end` | `step_end` | `{"step": number}` |
| `run_end` | `run_end` | `{"reason":"completed"\|"max_steps","usage"?:{"inputTokens","outputTokens","cacheReadInputTokens?","cacheCreationInputTokens?"}}` |
| 宿主异常（非 `AgentEvent`） | `run_error` | `{"code": string,"message": string}` |

补充规则：

- 心跳为 SSE 注释行 `: ping\n\n`，每 `WEB_HEARTBEAT_MS`（默认 10000ms）发送一次，不写入 `seq`，不计入数据事件。
- 流开始前失败（认证、参数校验、归属、并发冲突、容量不足、运行时创建失败）：返回普通 JSON 错误，不进入 SSE。
- 流开始后失败（包括全部模型/Provider 调用错误）：发送 `run_error` 后立即结束响应；若客户端已断开则不发送。
- 本版不支持断线续传（`Last-Event-ID`）；前端重连时通过 `GET /api/sessions/:id/messages` 恢复历史。
- 服务端开流时必须设置响应头：`Content-Type: text/event-stream; charset=utf-8`、`Cache-Control: no-cache, no-transform`、`Connection: keep-alive`、`X-Accel-Buffering: no`。

### 3.5 会话相关 DTO

```ts
interface SessionSummary {
  id: string;
  createdAt: string;  // ISO 8601
  updatedAt: string;  // 会话文件 mtime，ISO 8601
  model: string;
  profile?: string;
}

interface SessionMessagesResponse {
  sessionId: string;
  messages: MessageWire[]; // 与核心 Message / ContentBlock 结构一致：role + content 块数组
  truncated: boolean;      // 历史超过上限时为 true
  running: boolean;        // 当前是否正在运行
}
```

`MessageWire` 字段：`role: 'user' | 'assistant'`；`content: Array<{ type: 'text', text } | { type: 'tool_use', id, name, input } | { type: 'tool_result', toolUseId, content, isError? }>`。服务端输出前对单条 `content` 做长度保护（建议 32 KiB，超出截断并追加 `…[truncated]`），避免超大工具输出拖垮浏览器。

> **校验节点 V3（契约）**
> - `pnpm --filter @harness/web-contract build` 成功。
> - 契约单测覆盖：信封必填字段校验、未知 `type` 拒绝、错误对象结构、`MessageWire` 与核心 `Message` 结构一致性（可复制核心类型做编译期断言，不形成运行时依赖）。
> - `pnpm --filter @harness/web-contract test` 通过。

---

## 4. BFF 服务端实施（`server/`）

### 4.1 目录与职责

```text
server/
├── src/
│   ├── server.ts            # 进程入口：加载环境变量、启动 app、监听端口、注册关闭钩子
│   ├── app.ts               # 组装 Hono app 与中间件、路由、静态资源、错误处理
│   ├── env.ts               # 环境变量解析、校验与默认值（未知/非法值直接启动失败）
│   ├── config.ts            # 加载基准配置、按用户派生作用域配置
│   ├── errors.ts            # ApiError 与错误码到 HTTP/SSE 的映射
│   ├── session/manager.ts   # SessionManager：运行时池、互斥锁、取消、回收、删除
│   ├── session/store.ts     # 扫描会话目录、读取 meta、移入回收目录
│   ├── routes/              # auth、sessions、runs、meta、health、metrics
│   ├── auth/                # 用户文件读取、密码校验、Cookie 签名、认证/CSRF/限流中间件
│   ├── ops/                 # requestId、结构化日志、指标、安全响应头、请求体限制
│   ├── dev/fake-provider.ts # 仅开发/测试使用的 Provider（生产强制禁用）
│   └── scripts/hash-password.ts
└── test/                    # 与服务端源码对应的 node:test 用例
```

### 4.2 环境变量与参数配置

所有环境变量在 `env.ts` 中一次性解析并校验；缺失必填项或取值非法时进程以非零码退出，打印明确原因，不进入半启动状态。

模型、`agent`、`session`、`tools`、`skills`、`mcp` 等核心配置字段的含义、默认值与上限沿用核心库 README 与 `.harness/config.example.yaml`，本手册不重复定义；Web 层新增参数如下。

| 变量 | 默认值 | 必填 | 说明 |
| --- | --- | --- | --- |
| `NODE_ENV` | `development` | 否 | 生产必须为 `production` |
| `WEB_HOST` | `127.0.0.1` | 否 | 容器内或同机反代后可设为 `0.0.0.0`，不要直接暴露公网 |
| `WEB_PORT` | `8787` | 否 | 监听端口，1–65535 |
| `WEB_HARNESS_CONFIG` | 空 | 必填（所有环境） | 显式配置文件路径，传给 `loadHarnessConfig({ configPath })`；缺失或不可读时启动失败；禁止用 `HARNESS_CONFIG` 代替 |
| `WEB_HARNESS_PROFILE` | 空 | 否 | 传给 `loadHarnessConfig({ profile })`，覆盖默认 profile |
| `WEB_WORKSPACE_ROOT` | `/var/lib/harness/workspaces` | 是 | 用户工作区根目录，实际目录 `<root>/<userId>` |
| `WEB_SESSION_ROOT` | `/var/lib/harness/sessions` | 是 | 用户会话根目录，实际目录 `<root>/<userId>` |
| `WEB_STATIC_DIR` | 空 | 生产必填 | 前端构建产物目录（`web/dist`），必须包含 `index.html` |
| `WEB_AUTH_MODE` | `local` | 否 | `local` 或 `proxy`；`proxy` 仅信任来自白名单代理地址的用户头 |
| `WEB_AUTH_FILE` | `/etc/harness/users.json` | 是 | 预置用户文件，权限必须为 `600` |
| `WEB_AUTH_SECRET` | 空 | 必填 | Cookie 签名密钥，至少 32 字节，来自环境变量或 secret 文件；缺失或过短时启动失败 |
| `WEB_SESSION_TTL_S` | `28800` | 否 | 登录会话有效期（秒），范围 300–86400 |
| `WEB_COOKIE_SECURE` | 生产 `true`，开发 `false` | 否 | 生产必须为 `true`（HTTPS 下）；开发 HTTP 才允许 `false` |
| `WEB_TRUST_PROXY` | `false` | 否 | 位于反向代理后设为 `true`，才采信 `X-Forwarded-*` |
| `WEB_TRUSTED_PROXY_IPS` | `127.0.0.1,::1` | 否 | `proxy` 模式下允许的用户头来源地址 |
| `WEB_PROXY_USER_HEADER` | `X-Forwarded-User` | 否 | `proxy` 模式的用户名头名称 |
| `WEB_MAX_ACTIVE_SESSIONS` | `50` | 否 | 单实例同时保留的运行时会话上限（每会话最多 1 个运行，也是并发运行上限） |
| `WEB_SESSION_IDLE_TTL_MS` | `1800000` | 否 | 空闲会话运行时回收时间（30 分钟） |
| `WEB_HEARTBEAT_MS` | `10000` | 否 | SSE 心跳间隔，必须小于代理读超时 |
| `WEB_MAX_INPUT_CHARS` | `32768` | 否 | 单次输入最大字符数 |
| `WEB_JSON_BODY_LIMIT_BYTES` | `65536` | 否 | JSON 请求体最大字节数 |
| `WEB_HISTORY_MAX_MESSAGES` | `200` | 否 | 历史接口最多返回的消息条数 |
| `WEB_SESSION_LIST_MAX` | `200` | 否 | 会话列表接口最多返回条数，范围 1–500 |
| `WEB_RATE_LIMIT_API_PER_MIN` | `300` | 否 | 每用户每分钟通用 API 请求上限 |
| `WEB_RATE_LIMIT_RUNS_PER_MIN` | `10` | 否 | 每用户每分钟发起运行上限 |
| `WEB_LOGIN_MAX_ATTEMPTS` | `5` | 否 | 登录窗口内最大失败次数（按 IP + 用户名） |
| `WEB_LOGIN_WINDOW_MS` | `900000` | 否 | 登录失败统计窗口（15 分钟） |
| `WEB_SHUTDOWN_DRAIN_MS` | `8000` | 否 | 收到退出信号后等待在途运行收尾的最长时间 |
| `WEB_METRICS_TOKEN` | 空 | 否 | 设置后 `/api/metrics` 需要 `Authorization: Bearer <token>`；为空仅允许回环地址访问 |
| `WEB_LOG_LEVEL` | `info` | 否 | `debug` / `info` / `warn` / `error` |
| `WEB_DEV_FAKE_PROVIDER` | `0` | 否 | 仅 `NODE_ENV !== 'production'` 允许设为 `1`；生产设置会启动失败 |
| `HARNESS_API_KEY` | 空 | 按模型配置 | 模型 `apiKeyEnv` 引用的密钥，由服务环境提供 |
| `HARNESS_BASE_URL` / `HARNESS_MODEL` / `HARNESS_PROFILE` | 空 | 否 | 环境覆盖；生产如非有意切换，保持未设置 |

`WEB_MAX_ACTIVE_SESSIONS` 同时是单实例并发运行上限（每会话最多 1 个运行）。

固定策略：启动校验一律拒绝环境中存在 `HARNESS_CONFIG` 与 `HARNESS_TRUST_PROJECT`（存在即失败）；`trustProject` 由代码显式传 `false`，不提供环境变量开启；`tools.builtin.shell.enabled` 永远为 `false`；不启用通配 CORS。

### 4.3 启动流程与用户作用域配置

`server.ts` 启动顺序必须为：

1. 读取并校验环境变量；`WEB_HARNESS_CONFIG` 为空或文件不可读时拒绝启动；环境中存在 `HARNESS_CONFIG` 或 `HARNESS_TRUST_PROJECT` 时拒绝启动（所有环境）；创建 `WEB_WORKSPACE_ROOT`、`WEB_SESSION_ROOT`、数据目录并检查可写；生产环境 `WEB_AUTH_FILE` 权限不是 `600` 时拒绝启动；生产环境 `WEB_STATIC_DIR` 为空或缺少 `index.html` 时拒绝启动；`WEB_AUTH_SECRET` 缺失或不足 32 字节时拒绝启动。
2. 用校验后的 `configPath` 调用 `loadHarnessConfig({ configPath, cwd: WEB_WORKSPACE_ROOT, env, trustProject: false })` 加载基准配置，记录 `warnings`（清洗后输出）；校验 `model` 已解析且 `agent.maxSteps >= 1`。不得省略 `trustProject: false`，不得使用 `HARNESS_CONFIG` 替代 `configPath`。
3. 读取用户文件，校验用户 id、用户名唯一性；为每个用户确保工作区与会话目录存在，并对路径做真实路径归属校验。
4. 初始化中间件、路由、静态资源、错误处理；开始监听 `WEB_HOST:WEB_PORT`。
5. 注册 `SIGTERM` / `SIGINT` 处理函数（见 4.8）。
6. 打印一条启动摘要日志：版本、`NODE_ENV`、监听地址、模型名、profile、会话存储、工具策略、是否启用 fake Provider。不得打印密钥、路径中的敏感信息或用户密码哈希。

用户作用域配置必须通过不可变拷贝生成，禁止修改冻结的基准配置：

```ts
function scopeConfig(
  base: ResolvedConfig,
  userId: string,
  workspaceDir: string,
  sessionDir: string,
): ResolvedConfig {
  return {
    ...base,
    session: { ...base.session, storage: 'file', dir: sessionDir },
    tools: {
      ...base.tools,
      builtin: {
        ...base.tools.builtin,
        // 保留基准配置的 tools.builtin.enabled；敏感环境可在基准配置整体关闭内置工具
        workspaceRoot: workspaceDir,
        shell: { ...base.tools.builtin.shell, enabled: false },
      },
    },
  };
}
```

说明：`scopeConfig` 只强制覆盖 `session.storage/dir`、`tools.builtin.workspaceRoot` 与 `tools.builtin.shell.enabled=false`；`tools.builtin.enabled` 等其余字段继承基准配置，保留通过基准配置关闭全部内置工具的能力。注意：含 `[tool]` 的 fake 用例（如 T07）依赖基准配置保持默认的 `tools.builtin.enabled: true`；关闭内置工具的环境下该用例预期为工具失败路径（详见 4.7 与 8.2 T07）。

派生规则：

- `workspaceDir` = `path.join(WEB_WORKSPACE_ROOT, userId)`；`sessionDir` = `path.join(WEB_SESSION_ROOT, userId)`。
- 创建运行时前对两个目录执行 `realpathSync`，确认仍在对应根目录内，拒绝符号链接逃逸；目录不存在时以 `0700` 创建。
- 非 fake 模式下，每个运行时的固定调用方式为（fake 模式的 registry 与 model 覆盖见下一条）：

```ts
const runtime = await createHarnessFromConfig(scopedConfig, {
  sessionId,              // 已有会话传 id 回放；新会话用 randomUUID() 生成
  cwd: workspaceDir,      // 写入会话 meta 的 cwd，也作为工具默认工作区
  env: process.env,
  warn: (message) => logger.warn('harness.runtime.warning', { message: sanitize(message) }),
});
```

- 开发/测试启用 Fake Provider 时，必须额外注入 `registry` 并覆盖用户作用域的 `model`（仅 `NODE_ENV !== 'production'` 且 `WEB_DEV_FAKE_PROVIDER=1` 时允许）：

```ts
import { createDefaultProviderRegistry } from 'learn-agent';
import type { ResolvedConfig } from 'learn-agent';
import { createFakeProvider } from './dev/fake-provider.ts';

const registry = createDefaultProviderRegistry();
registry.register('dev-fake', { create: () => createFakeProvider() });

const fakeConfig: ResolvedConfig = {
  ...scopedConfig,
  model: { ...scopedConfig.model, type: 'dev-fake', apiKey: '' },
};

const runtime = await createHarnessFromConfig(fakeConfig, {
  registry,               // 不传 registry 时默认注册表只含 openai-compatible / anthropic，dev-fake 会抛 CONFIG_PROVIDER_NOT_FOUND
  sessionId,
  cwd: workspaceDir,
  env: process.env,
  warn: (message) => logger.warn('harness.runtime.warning', { message: sanitize(message) }),
});
```

说明：`loadHarnessConfig` 阶段仍会校验模型配置，因此 fake 模式的开发配置或环境需提供占位密钥（例如开发环境设置 `HARNESS_API_KEY=dev-placeholder`，或在开发配置中写占位 `apiKey`）；通过校验后再按上面拷贝把 `model.type` 改为 `dev-fake` 并将 `apiKey` 置空。Fake Provider 本身不使用该密钥；生产环境出现 `WEB_DEV_FAKE_PROVIDER=1` 必须启动失败。

- `createHarnessFromConfig` 会启动内置工具、Skills 与 MCP；每个会话一个运行时，空闲回收与关闭必须调用 `runtime.close()`。若 MCP 启动成本高，在配置中只启用必要服务，并通过 `WEB_MAX_ACTIVE_SESSIONS`、空闲回收控制总量。

### 4.4 SessionManager 规格

内存状态：`Map<sessionId, Entry>`，`Entry` 至少包含 `{ userId, runtime, busy, activeRun?: { runId, controller, done: Promise<void> }, lastActiveAt }`。

规则：

1. **归属**：所有查询、运行、取消、删除前先确认会话目录归属于当前登录用户；会话不在当前用户目录下时统一返回 404（不泄露存在性）。
2. **创建**：`POST /api/sessions` 生成 `randomUUID()` 作为 `sessionId`，立即创建运行时（空会话文件落盘），入池并返回 `SessionSummary`。运行时创建失败时释放已占用资源、不保留半成品，并按错误类型返回 500/503。活跃会话达到上限时，优先回收最久未活跃的空闲运行时；仍无法腾出时返回 503 `SESSION_CAPACITY`。
3. **读取**：会话不在池中但用户目录存在对应 `<id>.jsonl` 时，按需加载运行时（回放历史）并加入池；文件不存在或 id 非法返回 404。
4. **互斥**：发起 run 时同步检查 `entry.busy`；为真立即返回 409 `RUN_IN_PROGRESS`，不能排队。检查通过后立即置 `busy = true`，释放只能放在 `finally` 中。
5. **取消**：`POST /api/sessions/:id/cancel` 仅在 `activeRun` 存在时调用 `controller.abort()` 并返回 202；不存在返回 409 `NO_ACTIVE_RUN`。取消接口不等待运行结束，但客户端可通过流上的 `run_error` 或历史刷新观察结果。
6. **断连**：SSE 连接关闭时触发 `controller.abort()`；服务端仍需等待 `agent.run` 抛出 `AbortError` 并执行清理后再释放锁。核心库已保证工具执行期间取消会为未回填的 `tool_use` 补 `isError` 结果（`Tool call cancelled`），服务端不得跳过等待直接清理。
7. **回收**：定时器（建议 60 秒）扫描，`busy === false` 且 `now - lastActiveAt > WEB_SESSION_IDLE_TTL_MS` 时调用 `runtime.close()` 并从池移除；回收中的条目不能再被并发访问。
8. **删除**：先检查 `busy`，为真返回 409 `RUN_IN_PROGRESS`；否则调用 `runtime.close()`、将 `<id>.jsonl` 移动到 `<sessionDir>/.trash/<id>-<timestamp>.jsonl`（目录 `0700`），再移出池并返回 204。会话 id 必须满足 `^[A-Za-z0-9][A-Za-z0-9._-]*$`（与核心 `FileSession` 校验一致），不能包含路径分隔符。`.trash` 不参与列表与统计，由运维按保留策略定期清理（建议 30 天，具体写入运行手册）。
9. **列表**：扫描当前用户会话目录下的 `*.jsonl`（忽略 `.trash` 与非法文件名），读取首行 meta 记录（形如 `{"type":"meta","version":1,"id","createdAt","model","profile?","cwd"}`），`updatedAt` 取文件 `mtime`；按 `updatedAt` 降序，最多返回 `WEB_SESSION_LIST_MAX` 条（默认 200，范围 1–500）。损坏、`type` 不是 `meta` 或缺少必要字段的文件跳过并记录告警。
10. **历史**：返回 `runtime.session.messages` 最近 `WEB_HISTORY_MAX_MESSAGES` 条（保持时间升序），`truncated` 表示是否截断；`running` 取 `entry.busy`。无运行时但文件存在时按规则 3 加载后再返回。

### 4.5 运行接口与 SSE 实现规格

`POST /api/sessions/:id/runs` 处理顺序固定：

1. 认证与 CSRF 校验通过；读取 JSON 体并校验：`input` 必须为字符串，`trim()` 后非空，长度不超过 `WEB_MAX_INPUT_CHARS`；否则返回 400 `INVALID_INPUT`。
2. 查会话并做归属校验；`busy` 为真返回 409 `RUN_IN_PROGRESS`；否则置 `busy = true`。
3. 设置 SSE 响应头后立即刷新，确保代理不缓冲；创建 `AbortController`，记录 `activeRun`。
4. 启动心跳定时器，每 `WEB_HEARTBEAT_MS` 写入 `: ping\n\n`；同时监听请求/连接关闭事件，触发 `controller.abort()`。
5. 调用 `agent.run(input, { signal: controller.signal })`，按 3.4 的映射逐个编码事件并写入流（`seq` 从 1 自增；`runId` 取 `run_start.runId`）。每个事件写入后必须刷新缓冲区；不要在服务端合并或延迟发送事件。
6. 正常结束：`run_end` 原样作为最后一个事件发送，然后关闭流。
7. 异常处理：
   - `AbortError`：若连接仍可写，发送 `run_error`（`code: "ABORTED"`）；若断连或服务关闭中，按实际场景使用 `ABORTED` / `SHUTTING_DOWN`。
   - `ProviderError`：发送 `run_error`（`code: "PROVIDER_ERROR"`，`message` 为经清洗的摘要，不泄漏内部请求头与密钥）。
   - 其他 `HarnessError`：`code: "HARNESS_ERROR"`，`message` 使用错误消息清洗后的文本。
   - 未预期异常：记录带 `requestId`、`runId` 的错误日志，向客户端发送 `code: "INTERNAL_ERROR"`，不返回堆栈。
8. `finally`：清理心跳定时器，解除流关闭监听，清空 `activeRun`，将 `busy` 置回 `false`，更新 `lastActiveAt`。此顺序不可调换，确保任何退出路径都释放锁。

错误时机约束：模型调用在 `agent.run` 内部执行，此时 SSE 响应头已发送，因此 `ProviderError` 只能作为 `run_error(PROVIDER_ERROR)` 返回；不存在 502 JSON 分支。开流前的 JSON 错误只覆盖步骤 1–2 的校验/归属/并发错误，以及运行时创建失败（见 3.3）。

Hono 实现提示：可用 `streamSSE` 编写流，但必须显式调用写入并等待每次写入完成；若使用原生 `Response` 流，需逐块 `enqueue` 并保证取消信号传到 `AbortController`。无论哪种实现，请求断开都必须中止运行，不能产生“客户端已走、后台还在跑并占锁”的僵尸运行。

### 4.6 异常与错误映射

服务端统一通过 `ApiError` 抛出业务错误，由顶层错误处理器转换为 3.3 的 JSON 结构并附加 `X-Request-Id` 响应头。禁止把 `Error.stack`、文件绝对路径、上游响应体原文返回给浏览器。模型层错误中可安全展示的字段仅限：错误类别、HTTP 状态码（若为 `ProviderError`）、清洗后的短消息（最多 300 字符，去掉控制字符）。

### 4.7 开发用 Fake Provider（仅开发与测试）

为了在不联网环境下完成联调与 E2E，实现 `server/src/dev/fake-provider.ts`：

- 仅当 `NODE_ENV !== 'production'` 且 `WEB_DEV_FAKE_PROVIDER=1` 时启用；生产环境读到 `WEB_DEV_FAKE_PROVIDER=1` 必须启动失败。
- 通过 `ProviderRegistry` 注册自定义类型 `dev-fake`，按 4.3 的 fake 分支将其注入 `deps.registry`，并在用户作用域配置拷贝中把 `model.type` 改为 `dev-fake`、`apiKey` 置为空占位；开发配置需提供占位密钥以通过 `loadHarnessConfig` 校验（例如 `HARNESS_API_KEY=dev-placeholder`）；其余装配（`Session`、内置工具、Skills、MCP）仍走 `createHarnessFromConfig`，保证测到真实链路。
- `createFakeProvider()` 返回的对象必须实现核心库的 `Provider` 接口：`readonly name: string` 与 `stream(request: ChatRequest, signal?: AbortSignal): AsyncIterable<ProviderEvent>`（相关类型从 `learn-agent` 以 `import type` 导入）。`tool_call` 事件的形状为 `{ type: 'tool_call', call: ToolCall }`，其中 `ToolCall` 为 `{ id, name, input }`；工具参数对象的字段名是 `input`（不是 `arguments`），`id` 需在同一次运行内唯一。`stream` 必须接收并尊重 `signal`：`[slow]` 的延迟等待在 `signal` 中止时应立即以 `AbortError` 结束，避免取消/断连用例等待完整延迟。
- 固定行为（测试用例依赖以下约定，此处描述 Fake Provider 的 Provider 层输出）：

| 输入特征 | Fake Provider 行为（Provider 层） |
| --- | --- |
| 普通文本 | 依次产生 3 个 `text_delta` 事件：`echo: `、输入前 80 字符、`\n`；随后产生 `usage`（inputTokens=10，outputTokens=5）与 `finish: stop` |
| 含 `[slow]` | 上述文本分片之间各延迟 1000ms，用于测试取消、心跳与断连 |
| 含 `[tool]` | 第一轮产生 `tool_call` 事件调用 `read_file`（参数 `{"path":"hello.txt","limit":20}`），收到工具结果后的第二轮产生文本 `tool done` 并结束 |
| 含 `[error]` | 在流中抛出 `ProviderError`（`code: "PROVIDER_ERROR"`，`status: 500`），用于验证 `run_error` |

事件层级说明：上表的 `text_delta` 映射为 3.4 的 SSE 事件；`tool_call`、`usage`、`finish` 是 Provider 层事件（`ProviderEvent`），由 Agent loop 内部消费并转换为 `AgentEvent`：工具调用体现为 `tool_start` / `tool_end`，用量只在 `run_end.usage` 中输出，`finish: stop` 不单独发送 SSE 事件。实现时不得把 `ProviderEvent` 直接写入 SSE 信封。

开发与测试初始化时在当前工作区写入 `hello.txt`（内容 `hello`）以便 `[tool]` 成功；同时可删除该文件验证工具失败回填路径。`[tool]` 用例（含 T07）隐含要求基准配置保持 `tools.builtin.enabled: true`（默认值，作用域配置会继承该字段，见 4.3）；若基准配置整体关闭内置工具，Fake Provider 仍会发出 `read_file` 的 `tool_call`，但核心库会回填未注册工具错误（`tool_end.result.isError: true`，内容为 `Tool "read_file" is not registered`），此时应预期工具失败路径而不是文件读取成功。Fake Provider 不发起任何网络请求。

### 4.8 优雅关闭

`SIGTERM` / `SIGINT` 的处理顺序：

1. 标记 `shuttingDown = true`，`/api/ready` 立即返回 503；停止接受新连接（对 HTTP 服务器调用 `close`），但已建立的 SSE 保持可写。
2. 对全部 `activeRun` 调用 `controller.abort()`；等待每个 `activeRun.done` 或超时 `WEB_SHUTDOWN_DRAIN_MS`。
3. 超时仍未完成的运行记录告警，并使用 `code: "SHUTTING_DOWN"` 结束其流（若仍可写）；刻意不无限等待。
4. 对池中所有运行时调用 `runtime.close()`，等待全部完成，清除定时器。
5. 以 `0` 退出；关闭流程自身抛出未处理异常时记录日志并以 `1` 退出。

> **校验节点 V4（BFF 主链路）**
> - `pnpm --filter @harness/web-server typecheck`、`test`、`build` 全部通过；单测必须直接调用 Hono app（无需真实监听端口），使用注入的 fake Provider。
> - 以 `NODE_ENV=development WEB_DEV_FAKE_PROVIDER=1` 启动服务，日志出现启动摘要且无未处理异常。
> - `curl -sS http://127.0.0.1:8787/api/health` 返回 `{"status":"ok"}`；`/api/ready` 返回 `ready`。
> - 按第 8.3 节脚本完成登录、创建会话、发消息，SSE 依次收到 `run_start`、`step_start`、`text_delta`、`step_end`、`run_end`，`seq` 连续；等待超过 10 秒的空闲流能观察到 `: ping`。
> - 同会话并发第二次 run 返回 409；取消正在运行的流后收到 `run_error(ABORTED)`，随后可立即再次发起运行。

---

## 5. SPA 前端实施（`web/`）

### 5.1 目录与职责

```text
web/
├── src/
│   ├── main.tsx
│   ├── App.tsx
│   ├── api/client.ts        # fetch 封装：Cookie、CSRF、错误解析
│   ├── api/sse.ts           # POST SSE 解析器（按 5.3 规格实现）
│   ├── state/chat-store.ts  # 会话、消息、运行状态（可按团队习惯换成等价状态管理）
│   ├── components/          # LoginPage、SessionList、MessageList、Composer、ToolCard、UsageBar 等
│   ├── markdown.ts          # markdown-it + DOMPurify + highlight.js 配置
│   └── styles/              # CSS 变量与全局样式
├── test/                    # Vitest 组件与解析器单测
├── e2e/                     # Playwright 端到端用例
├── vite.config.ts
└── tsconfig.json
```

### 5.2 Vite 配置

- `server.proxy['/api'] = { target: 'http://127.0.0.1:8787', changeOrigin: false }`；开发时使用同源相对路径 `/api/...`，保证 Cookie 与 CSRF 语义与生产一致。
- 构建输出 `dist/`，默认不生成 sourcemap（生产）；资源文件名带哈希。
- 设置 `build.assetsInlineLimit: 0`（避免 Vite 将小 CSS 以 `<style>` 或 data URI 内联，导致 §6.5 的 `style-src 'self'` CSP 违规）；高亮主题等 CSS 统一走构建产出的外部样式表。
- 不配置任何会绕过同源检查的 CORS 或代理例外。

### 5.3 API 客户端与 SSE 解析器

`api/client.ts` 统一处理：

- 所有请求 `credentials: 'same-origin'`；写请求自动附加 `X-CSRF-Token`（从 `document.cookie` 读取 `harness_csrf`）。
- 非 2xx 响应尝试解析 `{error:{code,message,requestId}}`，抛带 `status / code / requestId` 的 `ApiError`；若响应不是 JSON，使用状态文本兜底。
- 收到 401 时清空本地用户状态并跳转登录页；403/404/409/429 保留服务端 `code` 与 `message` 给界面展示。

`api/sse.ts` 解析规则必须严格遵循：

1. 使用 `fetch(url, { method: 'POST', headers: { 'Accept': 'text/event-stream', 'Content-Type': 'application/json', 'X-CSRF-Token': csrf }, credentials: 'same-origin', body: JSON.stringify({ input }), signal })`。
2. 若 `!response.ok` 或 `Content-Type` 不是 `text/event-stream`，按 JSON 错误处理并结束，不进入 SSE 状态。
3. 读取 `response.body.getReader()` + `new TextDecoder()`，维护字符串缓冲；每批解码后按 SSE 规范规范化行结束符（`\r\n` 与孤立 `\r` 视为 `\n`），按 `\n` 切分，保留最后一段不完整行在缓冲中。
4. 维护 `eventName` 与 `dataLines`：空行派发事件；`:` 开头为注释（忽略，用于心跳）；`event:` 设置事件名；`data:` 去掉一个可选前导空格后加入 `dataLines`；未知字段忽略。派发时若 `dataLines` 非空，按 SSE 规范用 `\n` 将多行 `data:` 连接为一个字符串并 `JSON.parse`，校验 `v === 1` 且 `type` 在已知集合内，再交给上层。
5. 协议级错误（非法 JSON、未知版本）终止本次流并显示“协议错误”，不尝试继续解析。
6. 用户点击停止时调用 `AbortController.abort()`；同时保证 `reader.cancel()` 被调用。捕获 `AbortError` 后由界面转为“已取消”状态，不当作网络错误。
7. 流自然结束但未收到 `run_end` / `run_error` 时，视为连接中断（`STREAM_INTERRUPTED`），保留已收到内容并提示用户刷新历史。

### 5.4 状态模型与交互规则

- 会话列表：加载 `GET /api/sessions`；支持新建、切换、删除（删除前二次确认，运行中禁用按钮）。
- 消息存储按 `sessionId` 隔离；`runs: Map<sessionId, RunState>` 保存每个会话的流式状态，因此切换会话不会丢失另一个会话尚未结束的流。
- 每个会话同一时刻只有一个运行：`running` 为真时禁用输入与发送按钮，只显示停止按钮；服务端返回 409 时提示并刷新该会话状态。
- 流式 `text_delta` 先追加到当前助手消息的临时文本；界面渲染使用 `requestAnimationFrame` 或 100ms 节流合并更新，禁止每收到一个 delta 触发整个消息列表重渲染。
- 工具事件以 `call.id` 关联：`tool_start` 创建卡片（运行中），`tool_end` 更新为成功或失败（`result.isError`）；重复事件不得重复创建卡片。
- `run_end.reason === 'max_steps'` 时显示“已达到最大步数”提示；存在 `usage` 时展示输入/输出 token（含缓存字段则一并展示）。
- 刷新页面或重新进入会话时调用 `GET /api/sessions/:id/messages` 完整重建界面；不在浏览器本地持久化消息副本。
- 输入框行为：组合输入（IME）期间按 Enter 不发送；Shift+Enter 换行；空白输入不发送；提交后清空输入框。

### 5.5 渲染与安全规则

- Markdown 使用 markdown-it，构造参数必须为 `{ html: false, linkify: true, breaks: true }`；禁用原始 HTML 输入。
- 代码块使用 highlight.js 高亮，未识别语言回退纯文本转义；高亮输出同样经过 DOMPurify。
- 使用 DOMPurify 清洗渲染结果，只允许安全标签与属性；链接协议仅允许 `http:`、`https:`、`mailto:`，外链统一补 `target="_blank"` 与 `rel="noopener noreferrer"`。不允许 `style` 属性作为 Markdown 输出。
- 工具调用的输入与结果一律按纯文本渲染在 `<pre>` 中，不经过 Markdown 渲染，不拼接 `innerHTML`；默认折叠超过 2000 字符的内容并提供展开。
- 错误信息按纯文本显示；服务端返回的错误文本同样视为不可信内容，不渲染为 HTML。
- 生产构建不得引入 `eval` / `new Function`，以兼容严格 CSP。

### 5.6 登录与错误态

- 应用启动先调用 `GET /api/me`：返回 200 直接进入主界面并加载会话列表；返回 401 显示登录页（`proxy` 模式下反向代理已注入用户头，通常直接进入主界面）。
- 登录页只实现 `POST /api/auth/login` 与 `GET /api/me` 的调用：成功后加载会话列表；失败显示统一提示“用户名或密码错误”，不区分用户是否存在；429 时显示 `Retry-After` 秒数。
- 顶栏提供当前用户显示名与退出按钮（`POST /api/auth/logout` 后回到登录页）。
- 网络错误、401、403、404、409、429、SSE `run_error` 分别有明确文案；所有错误提示不得泄露服务端路径、堆栈或内部错误对象。

> **校验节点 V5（前端）**
> - `pnpm --filter @harness/web-client typecheck`、`test`、`build` 通过。
> - 解析器单测覆盖：分片跨行、`\r\n`、多行 `data:`、注释行心跳、非法 JSON、未知 `v`、流提前结束。
> - 启动 BFF（fake Provider）与 `pnpm --filter @harness/web-client dev`，完成登录、新建会话、发送消息、观察流式文本、工具卡片、停止按钮、刷新后历史恢复。
> - 手动触发 `[tool]`、`[slow]`、`[error]` 输入，分别确认工具卡片、取消、`run_error` 展示正确。
> - 通过 XSS 语料（`<script>`、`<img onerror>`、`javascript:` 链接）验证全部被拦截；浏览器控制台无 CSP 违规。
> - 前端构建产物 gzip 后首屏 JS 不超过 300KB；产物中搜索不到 API Key、`HARNESS_` 密钥字段或测试密码。

---

## 6. 安全基线实施

### 6.1 用户文件与密码

`WEB_AUTH_FILE` 为 JSON：

```json
{
  "users": [
    {
      "id": "alice",
      "username": "alice",
      "displayName": "Alice",
      "role": "member",
      "passwordHash": "scrypt$16384$8$1$<saltBase64>$<hashBase64>"
    }
  ]
}
```

- 密码哈希使用 `node:crypto` 的 `scrypt`，参数 N=16384、r=8、p=1、keylen=64、随机盐 16 字节；格式 `scrypt$<N>$<r>$<p>$<saltBase64>$<hashBase64>`。校验使用 `timingSafeEqual`。
- `hash-password.ts` 禁止从命令行参数读取密码（会暴露到 shell history 与 `ps`）；交互终端下关闭回显读取一行，非交互场景读取 stdin 首个换行前的内容，输出上述哈希字符串后退出。密码不得写入日志、shell 历史或进程参数。
- `id` 必须匹配 `^[a-z0-9][a-z0-9_-]{0,31}$` 且全局唯一；`username` 唯一，仅允许字母、数字与 `._-@`（1–64 字符）。
- `proxy` 模式下可由反向代理传入用户名头，服务端按 `username` 匹配用户文件，匹配不到返回 401；仅当 `WEB_TRUST_PROXY=true` 且 TCP 对端地址在 `WEB_TRUSTED_PROXY_IPS` 时才读取该头，禁止信任来自公网的该头。该模式禁用 `/api/auth/login` 与 `/api/auth/logout`（返回 404），由 `GET /api/me` 在校验通过后补发 `harness_csrf` Cookie。
- 本版 `role` 仅作为展示字段返回，不实现管理端接口；所有登录用户权限等价。该限制必须在部署文档中说明。

### 6.2 Cookie 会话

- 登录成功生成 Cookie `harness_session`：值为 `base64url(payload).base64url(HMAC-SHA256(WEB_AUTH_SECRET, payload))`，payload 为 `{uid, iat, exp}`；`exp = iat + WEB_SESSION_TTL_S`；属性 `HttpOnly; SameSite=Lax; Path=/; Secure`（`Secure` 由 `WEB_COOKIE_SECURE` 控制，生产必须为 `true`）。
- 校验：签名比较使用 `timingSafeEqual`；检查 `exp > now` 且 `uid` 仍存在于用户文件；失败一律 401。
- 同时生成非 HttpOnly 的 `harness_csrf` Cookie（32 字节随机值，`SameSite=Lax; Path=/; Secure` 同会话 Cookie），供前端双提交校验。
- 登出：清除两个 Cookie（`Max-Age=0`）。由于会话为无状态签名令牌，已泄露的旧 Cookie 在过期前仍可能有效；通过缩短 `WEB_SESSION_TTL_S` 控制风险。重启服务不会使已签发 Cookie 失效。
- 登录失败统一返回 401 `AUTH_INVALID`，不区分用户不存在与密码错误；按 IP + 用户名统计失败次数，达到 `WEB_LOGIN_MAX_ATTEMPTS` 后返回 429 并带 `Retry-After`，成功登录后清零该键计数。

### 6.3 CSRF 与来源校验

- 除 `/api/auth/login` 外，所有 `POST` / `DELETE` 请求必须同时满足：Cookie 中存在 `harness_csrf`；请求头 `X-CSRF-Token` 存在且与 Cookie 值恒定时间比较相等。
- 若请求带有 `Origin` 头，其协议与主机必须与请求的 `Host`（结合 `WEB_TRUST_PROXY` 决定是否采用 `X-Forwarded-Host/Proto`）一致，否则 403 `ORIGIN_INVALID`。
- 不启用通配 CORS；需要跨域部署时必须在反向代理与 BFF 侧显式配置允许来源，不能通过关闭 CSRF 绕过。

### 6.4 授权与隔离

- 会话与运行接口一律从认证上下文取得 `userId`，再定位用户目录；不从请求体、查询参数或请求头读取目录、`sessionDir`、`workspaceRoot`。
- 访问其他用户的会话 id 统一返回 404，避免泄露存在性；服务端日志只记录 `userId` 与 `sessionId`，不记录文件内容。
- 启动时对每个用户目录和每次新建目录做 `realpath` 归属校验；若目录为指向根目录之外的符号链接，拒绝启动或拒绝该用户。
- 服务端强制 `trustProject: false` 与 `shell.enabled: false`；仓库内 `.harness` 配置中的模型连接、工具、Skills、MCP 不会生效。
- 内置文件工具仍可读写用户自己工作区内的文件；部署文档必须说明“工作区被模型修改”的固有风险，敏感环境可通过减少工具或使用只读工作区目录降低影响。

### 6.5 安全响应头与 CSP

对 HTML 与 API 响应统一添加：

| 响应头 | 值 |
| --- | --- |
| `Content-Security-Policy` | `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'` |
| `X-Content-Type-Options` | `nosniff` |
| `Referrer-Policy` | `no-referrer` |
| `Permissions-Policy` | `camera=(), microphone=(), geolocation=()` |
| `X-Frame-Options` | `DENY` |
| `Cache-Control`（`/api/*`） | `no-store` |

TLS 终止层（反向代理）额外返回 `Strict-Transport-Security: max-age=31536000; includeSubDomains`。若前端第三方库因内联样式触发 CSP 违规，应移除该内联样式或改用 nonce 机制，禁止直接加入 `'unsafe-inline'` 放过整站；确需放宽时须由安全评审记录理由。

### 6.6 请求限制、限流与审计

- JSON 请求体不得超过 `WEB_JSON_BODY_LIMIT_BYTES`，超出返回 413；同时校验 `Content-Type` 为 `application/json`（除无请求体的写接口外）。
- 限流在内存中按滑动窗口实现（单实例前提）：通用 API 按用户 `WEB_RATE_LIMIT_API_PER_MIN`；运行接口按用户 `WEB_RATE_LIMIT_RUNS_PER_MIN`；登录按 6.2 规则。超限返回 429 + `Retry-After`。定时清理过期键，避免 Map 无限增长。
- 审计日志事件（JSON 行，不含敏感内容）：`auth.login.success`、`auth.login.failure`、`auth.logout`、`session.create`、`session.delete`、`run.start`、`run.end`（含 `reason`、耗时、是否取消）、`tool.call`（仅名称、是否错误、耗时）、`authz.deny`、`rate_limit`、`config.warning`。
- 日志字段清洗沿用 CLI 的方式：去除/转义控制字符与 ANSI 序列，单字段长度上限 200 字符（长消息摘要另设上限 300）；禁止记录密码、Cookie 值、`WEB_AUTH_SECRET`、Authorization 头、API Key、完整 prompt 与工具输入输出。

> **校验节点 V6（安全）**
> - 未登录访问 `/api/sessions`、`/api/meta`、`/api/sessions/:id/runs` 全部 401。
> - 缺少或错误 `X-CSRF-Token` 的写请求返回 403；跨站 `Origin` 返回 403。
> - 用户 B 访问用户 A 的会话 id 返回 404；用户 B 的目录中不出现用户 A 的文件。
> - 连续 `WEB_LOGIN_MAX_ATTEMPTS` 次错误密码后返回 429，等待窗口后可恢复。
> - 响应头包含 6.5 的全部字段；生产环境 HTTPS 响应包含 HSTS；浏览器控制台无 CSP 违规。
> - 尝试通过编码后的路径分隔符、`..`、符号链接访问根外目录全部失败；相关用例进入自动化测试。

---

## 7. 部署与运维实施

### 7.1 构建产物与静态资源

- 生产启动前按 2.5 的顺序完成四步构建；`WEB_STATIC_DIR` 指向 `web/dist`。
- BFF 直接提供静态资源：`/assets/*` 使用 `Cache-Control: public, max-age=31536000, immutable`（Vite 文件名带哈希）；`index.html` 使用 `no-cache`；非 `/api/*` 且无扩展名的 GET 请求回退到 `index.html`（SPA 路由）。`/api/*` 未匹配时返回 JSON 404，不返回 HTML。
- 静态目录不存在、缺少 `index.html` 时生产启动失败。

### 7.2 部署方式（Docker 参考）

附录 D 给出完整 Dockerfile 与 `docker-compose.yml` 参考。要求：

- 基础镜像固定 Node 24 系列；容器内以非 root 用户运行（`node`，uid 1000）；预先 `chown` 宿主机挂载目录。
- 构建阶段完成依赖安装与四步构建；运行阶段设置 `NODE_ENV=production`、`WEB_HOST=0.0.0.0`、`WEB_STATIC_DIR=/app/web/dist`。
- 持久化卷：`/var/lib/harness`（工作区与会话）与 `/etc/harness`（配置文件与用户文件，只读挂载，权限 `600`）。
- 健康检查使用 `GET /api/health`；配置 `stop_grace_period: 15s`，确保 `WEB_SHUTDOWN_DRAIN_MS=8000` 有足够时间完成收尾。
- 镜像与容器内不得包含 `.env`、API Key、测试账号明文密码或 `data/` 目录。

### 7.3 反向代理配置（Nginx 参考）

关键配置项（完整示例见附录 E）：

```nginx
location / {
    proxy_pass http://127.0.0.1:8787;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;

    proxy_buffering off;
    proxy_cache off;
    proxy_request_buffering off;
    gzip off;
    proxy_read_timeout 3600s;
    proxy_send_timeout 3600s;
    client_max_body_size 1m;
}
```

- 必须关闭代理缓冲，并确保不对 `text/event-stream` 做 gzip 等压缩；否则会出现“文本全部生成完才一次性显示”。
- BFF 与代理之间保持同源；`WEB_TRUST_PROXY=true` 时由 BFF 采信 `X-Forwarded-*`，并设置 `WEB_TRUSTED_PROXY_IPS` 仅包含代理地址。
- TLS 证书、HSTS 在代理层配置；代理层不得记录请求体与 Cookie。

### 7.4 备份、恢复与回滚

- 备份对象：`WEB_SESSION_ROOT`（用户会话 JSONL，必需）、`WEB_WORKSPACE_ROOT`（用户工作区，按数据重要程度决定）、`/etc/harness`（配置与用户文件）、部署环境变量/密钥清单（由密钥系统管理，不随普通备份明文扩散）。
- 备份命令示例：

```bash
tar czf /var/backups/harness/sessions-$(date +%F).tar.gz -C /var/lib/harness sessions
tar czf /var/backups/harness/config-$(date +%F).tar.gz -C /etc harness
chmod 600 /var/backups/harness/*.tar.gz
```

- 恢复流程：停止服务 → 校验备份校验和 → 解压回原目录并修正属主 → 启动服务 → 用不同用户账号验证会话列表与历史可回放。恢复演练必须至少执行一次并记录结果。
- 回滚：镜像与配置均按版本打标签（例如 `harness-web:<git-sha>`）；回滚步骤为 `docker compose down && HARNESS_WEB_IMAGE=<previous-tag> docker compose up -d`（或等价 systemd 软链切换），随后执行健康检查与登录冒烟。会话文件格式为追加式 JSONL 且向后兼容，回滚不要求清空数据。

### 7.5 可观测性

- 结构化日志输出到 stdout，每行一个 JSON：`ts`、`level`、`event`、`requestId`、`method`、`path`、`status`、`durationMs`、`userId`、`sessionId`、`runId`、`code` 按需出现；日志轮转由容器运行时 / journald / logrotate 负责。
- 指标端点 `GET /api/metrics` 输出 Prometheus 文本，至少包含：
  - `http_requests_total{method,route,status}`
  - `sse_active_connections`（gauge）
  - `runs_started_total`
  - `runs_finished_total{reason="completed|max_steps|error|cancelled"}`
  - `active_sessions`（gauge）
  - `session_evictions_total`
  - `provider_errors_total{status="..."}`
- 访问保护：设置 `WEB_METRICS_TOKEN` 后仅接受 `Authorization: Bearer <token>`；未设置时仅允许来自 `127.0.0.1` / `::1` 的请求，其余返回 404。
- 建议告警：连续 5 分钟 5xx 比例 > 5%；`sse_active_connections` 接近会话总上限；`ready` 探针失败；磁盘使用率 > 80%；日志中出现未处理的 `uncaughtException` / `unhandledRejection`。
- 健康检查：`/api/health` 只表示进程存活；`/api/ready` 检查配置已加载、目录可写、未处于关闭流程，异常时返回 503 且不带内部路径。

### 7.6 运维手册要点

创建 `docs/web-ui-plan3-runbook.md`（或运维仓库）记录：启动/停止命令、环境变量清单与来源、证书续期、日志位置、指标查询、备份与恢复命令、回滚步骤、常见故障处理入口（第 9 章）、联系人。运维交接前须实际按手册演练一次启动、停止与恢复。

> **校验节点 V7（部署）**
> - 本地或预发环境完成镜像构建与 `docker compose up -d`，`/api/health` 与 `/api/ready` 返回 200。
> - 通过反向代理访问完整流程可用；SSE 文本实时到达，心跳按 10 秒间隔可见（用浏览器网络面板或带时间戳的 `curl -N` 验证）。
> - `docker compose stop` 或 `kill -TERM` 后日志显示运行中止、运行时关闭，退出后无残留 MCP/Shell 子进程。
> - 备份恢复演练成功；回滚到上一镜像版本后登录与历史读取正常。
> - 指标端点与结构化日志可按 `requestId/runId/sessionId` 串联一次完整运行。

---

## 8. 测试、验证与验收

### 8.1 测试分层与离线约定

| 层次 | 工具 | 范围 | 网络约定 |
| --- | --- | --- | --- |
| 核心库回归 | 根目录 `node --test` | 现有 `test/` | 不访问真实网络（既有约定） |
| 契约测试 | `node --test` | 信封/错误/消息结构校验 | 无网络 |
| 服务端单测 | `node --test` | 路由处理、SessionManager、认证、CSRF、限流、SSE 编码 | 注入 fake Provider / fake 用户；不监听真实端口 |
| 服务端集成 | `node --test` | app 级请求流、Mock Provider 完整事件、关闭流程 | 不访问外网 |
| 前端单测 | Vitest + Testing Library | SSE 解析器、Markdown 消毒、组件状态 | jsdom 环境 |
| 端到端 | Playwright | 真实浏览器 + BFF + fake Provider 全链路 | 仅本机回环；`WEB_DEV_FAKE_PROVIDER=1` |
| 压测 | 仓库内脚本或 k6/autocannon | `POST runs` SSE 并发、内存与错误率 | fake Provider，本地回环 |

所有新增测试不得调用真实模型或公网地址。`ProviderError` 网络场景通过 fake fetch 或 fake Provider 抛错模拟。

### 8.2 必备用例清单

| 编号 | 场景 | 预期 |
| --- | --- | --- |
| T01 | 正确/错误密码登录、失败次数达到上限 | 成功设置 Cookie；错误 401；超限 429 带 `Retry-After` |
| T02 | 未登录访问业务接口 | 401 且返回统一错误结构 |
| T03 | 用户 B 访问用户 A 的会话、运行、取消、删除 | 全部 404，文件与日志无越权内容 |
| T04 | 缺少/错误 CSRF 头，跨站 Origin | 403 |
| T05 | 创建会话、列表、历史、删除 | 状态码与 DTO 符合第 3 章；删除后进入回收目录且不再列出 |
| T06 | 普通输入运行的 SSE 事件 | 事件顺序与 3.4 一致，`seq` 连续，含 `run_start/run_end` |
| T07 | `[tool]` 输入（文件存在与不存在；要求基准配置保持 `tools.builtin.enabled: true`，即默认值） | `tool_start`/`tool_end` 各一次；文件存在时成功，文件不存在或基准配置关闭内置工具时 `isError: true`（后者为未注册工具错误）；最终文本正常结束 |
| T08 | 同会话并发运行 | 第二次 409；并发不同会话允许 |
| T09 | `[slow]` 运行中途取消 | 收到 `run_error(ABORTED)`；锁在 1 秒内释放；随后可再次运行 |
| T10 | 客户端强断连接（`curl --max-time`） | 服务端中止运行并释放锁；无后台残留进程 |
| T11 | `[error]` 模型错误 | 流在调用 `agent.run` 前已开启，错误固定以 SSE `run_error(PROVIDER_ERROR)` 返回并关闭流；无 502 JSON 分支 |
| T12 | 达到 `maxSteps`（可配置小值或 fake 行为） | `run_end` 的 `reason` 为 `max_steps`；界面显示提示 |
| T13 | 历史超过 `WEB_HISTORY_MAX_MESSAGES` | 仅返回最近 N 条且 `truncated: true`；顺序为时间升序 |
| T14 | 重启 BFF 后打开旧会话 | 历史完整回放，可继续对话 |
| T15 | XSS 语料输入与工具输出 | 页面不执行脚本；Markdown 消毒生效；CSP 无违规 |
| T16 | 路径穿越与符号链接逃逸（工作区、会话 id） | 请求失败或 404/400；目标不被访问或修改 |
| T17 | 超过通用/运行/登录限流 | 429，窗口后恢复 |
| T18 | 优雅关闭（有活动运行与 MCP 子进程） | 活动运行收到中止、流关闭；`runtime.close()` 完成；0 个残留子进程 |
| T19 | 反向代理下 SSE | 事件逐条到达、无整段缓冲；心跳每 10 秒可见 |
| T20 | 备份与恢复 | 恢复后会话列表与历史与备份时一致 |

### 8.3 端到端快速验收脚本（fake Provider）

在开发环境启动 BFF 后执行：

```bash
BASE=http://127.0.0.1:8787
COOKIE_JAR=/tmp/harness-cookies.txt
rm -f "$COOKIE_JAR"

# 1. 登录（用户文件中的测试账号）
curl -sS -c "$COOKIE_JAR" -H 'Content-Type: application/json' \
  -d '{"username":"alice","password":"S3cret-Password"}' \
  "$BASE/api/auth/login"

# 2. 读取 CSRF Cookie（Netscape 格式第 6/7 列为名称与值）
CSRF=$(awk '$6=="harness_csrf"{print $7}' "$COOKIE_JAR")

# 3. 创建会话
SESSION=$(curl -sS -b "$COOKIE_JAR" -H "X-CSRF-Token: $CSRF" \
  -H 'Content-Type: application/json' -d '{}' "$BASE/api/sessions" \
  | python3 -c 'import sys,json; print(json.load(sys.stdin)["session"]["id"])')
echo "SESSION=$SESSION"

# 4. 发起 SSE 运行（-N 关闭 curl 缓冲）
curl -sS -N -b "$COOKIE_JAR" -H "X-CSRF-Token: $CSRF" \
  -H 'Content-Type: application/json' \
  -d '{"input":"你好"}' \
  "$BASE/api/sessions/$SESSION/runs"
```

预期：第 4 步输出多行 `event:` 与 `data:`，`data` 中 `v=1`、`seq` 从 1 递增，末尾为 `run_end`；`type` 顺序符合 3.4。再执行一次带 `[tool]` 的输入，应看到 `tool_start` 与 `tool_end`。

验证并发互斥与取消：

```bash
# 后台发起慢运行
curl -sS -N -b "$COOKIE_JAR" -H "X-CSRF-Token: $CSRF" \
  -H 'Content-Type: application/json' -d '{"input":"[slow]"}' \
  "$BASE/api/sessions/$SESSION/runs" > /tmp/run.sse &
RUN_PID=$!
sleep 1

# 立即并发第二次运行：应返回 409 RUN_IN_PROGRESS（JSON）
curl -sS -i -b "$COOKIE_JAR" -H "X-CSRF-Token: $CSRF" \
  -H 'Content-Type: application/json' -d '{"input":"again"}' \
  "$BASE/api/sessions/$SESSION/runs" | head -5

# 取消当前运行：应返回 202；随后 /tmp/run.sse 中出现 run_error(ABORTED)
curl -sS -b "$COOKIE_JAR" -H "X-CSRF-Token: $CSRF" -X POST \
  "$BASE/api/sessions/$SESSION/cancel"
wait "$RUN_PID"
tail -5 /tmp/run.sse
```

### 8.4 验收标准与成功指标

功能与安全（与 PR #3 验收项一致）：

- [ ] 登录、会话管理、历史回放、流式对话、工具过程、取消与错误处理全部可用。
- [ ] 未登录 401；跨用户访问 404/403；缺少 CSRF 403；XSS 语料全部被拦截或转义；路径逃逸用例全部失败。
- [ ] 同一会话并发返回 409；取消或断连后 1 秒内释放会话锁并可继续运行。
- [ ] 反向代理后 SSE 实时到达，心跳 10 秒间隔可见，无整段缓冲。
- [ ] 优雅关闭后无残留 MCP / Shell 子进程；会话目录可备份与恢复。
- [ ] `pnpm typecheck`、`pnpm test`、四步构建、各包测试与 Playwright E2E 全部通过，测试不访问真实网络。

性能与容量基线（fake Provider，单实例，记录到验收报告）：

- [ ] 压测环境将 `WEB_MAX_ACTIVE_SESSIONS` 调大至 120，并将 `WEB_RATE_LIMIT_RUNS_PER_MIN` 与 `WEB_RATE_LIMIT_API_PER_MIN` 调大至足以覆盖 100 次运行及相应请求（或用多用户分摊），避免 429 干扰容量结论；默认上限 50 下先验证 50 个会话各 1 路运行。使用 100 个会话各发起 1 路并发 SSE 运行，错误率为 0 且无 `SESSION_CAPACITY`；进程无持续内存增长。
- [ ] 不含模型耗时的接口开销：普通 JSON 接口 P95 ≤ 200ms；SSE 事件从 `AgentEvent` 到写出额外开销 P95 ≤ 200ms。
- [ ] 空闲会话按 `WEB_SESSION_IDLE_TTL_MS` 回收，`active_sessions` 回到基线；进程 RSS 回到稳定水平。
- [ ] 前端首屏 JS gzip ≤ 300KB；页面刷新后会话历史可完整恢复。
- [ ] 单次优雅关闭在 `WEB_SHUTDOWN_DRAIN_MS + 2s` 内完成退出。

交付文档：

- [ ] 本文档与运维手册、部署示例保持同步；所有实际使用的环境变量、错误码与接口在文档中有记录。
- [ ] 安全签收单（第 6 章校验结果）与验收记录归档在 PR #3。

### 8.5 CI 门禁

建议流水线顺序（全部离线）：

1. `pnpm install --frozen-lockfile`
2. `pnpm typecheck && pnpm test && pnpm build`
3. `pnpm --filter @harness/web-contract build && pnpm --filter @harness/web-contract test`
4. `pnpm --filter @harness/web-server typecheck && pnpm --filter @harness/web-server test && pnpm --filter @harness/web-server build`
5. `pnpm --filter @harness/web-client typecheck && pnpm --filter @harness/web-client test && pnpm --filter @harness/web-client build`
6. 启动 fake Provider 的服务端 + 构建后的前端，执行 Playwright 冒烟（登录、发消息、工具卡片、取消、XSS 用例）。
7. 构建镜像并运行健康检查冒烟（可选在部署流水线执行）。

---

## 9. 异常处理与常见问题排查

### 9.1 通用排查顺序

1. 记录请求的 `X-Request-Id` 或错误响应中的 `requestId`，在结构化日志中检索该请求的完整链路。
2. 访问 `/api/health` 与 `/api/ready`：存活但未就绪时看启动日志中的配置告警与目录权限错误。
3. 确认问题属于：认证、网关/代理、SSE 流式、模型 Provider、运行时/工具、会话存储、前端渲染中的哪一类，再按下表处理。
4. 不要通过打印 Cookie、API Key、用户密码或完整 prompt 来调试；必要时对本地日志字段做脱敏后比对。

### 9.2 常见故障与处理

| 现象 | 可能原因 | 排查方式 | 处理方案 |
| --- | --- | --- | --- |
| 启动退出并提示缺少模型或密钥 | `WEB_HARNESS_CONFIG` 未设置/路径错误；`apiKeyEnv` 指向的变量未注入 | 查看启动日志与配置错误码；确认服务进程环境中存在 `HARNESS_API_KEY` | 修正配置文件路径与环境注入；使用显式配置文件，不依赖未信任的项目配置 |
| 启动后模型名或 profile 与预期不符 | `HARNESS_BASE_URL` / `HARNESS_MODEL` / `HARNESS_PROFILE` 覆盖了文件配置 | 检查服务进程环境变量与启动摘要 | 清除无意的覆盖变量或显式调整 |
| 登录成功但后续接口均 401 | 生产通过 HTTP 访问导致 Secure Cookie 不被发送；Cookie 被代理改写或域名不一致；`WEB_AUTH_SECRET` 变更 | 浏览器网络面板查看 Cookie 与响应头；确认 `WEB_COOKIE_SECURE` 与访问协议匹配 | 生产启用 HTTPS；开发才允许 `WEB_COOKIE_SECURE=false`；代理透传 Host 与 Cookie |
| 写请求稳定 403 `CSRF_INVALID` | 前端未读取或未发送 `X-CSRF-Token`；Cookie 被清空；代理剥离自定义头 | 检查请求头与 `harness_csrf` Cookie 是否存在且相等 | 前端写请求统一经 API 客户端附加头；确保 `/api` 同源且代理不删除请求头 |
| 页面刷新访问子路径 404 | BFF 未配置 SPA fallback，或请求落入 `/api/*` 范围 | `curl -i` 访问该路径，看是否返回 JSON 404 | 非 `/api/*` 且无扩展名 GET 回退 `index.html`；确保 `WEB_STATIC_DIR` 正确 |
| SSE 文本一次性出现而非逐字显示 | 反向代理开启缓冲/压缩；服务端未逐事件刷新；客户端按整段读取 | 对比直连 BFF 与经代理的 `curl -N` 时序；检查响应头与代理配置 | 按 7.3 关闭 `proxy_buffering`、`gzip`、`proxy_cache`；服务端每个事件后 flush；确认 `X-Accel-Buffering: no` |
| SSE 长时间无输出后断开 | 空闲模型调用被代理读超时切断；或服务端心跳未生效 | 观察是否有 `: ping`；检查代理 `proxy_read_timeout` | 心跳间隔设为 10 秒并小于代理超时；延长代理读超时到 3600s |
| 同会话一直 409 `RUN_IN_PROGRESS` | 上一个运行未结束；客户端已断但服务端未触发 abort；异常路径跳过锁释放 | 查看该会话运行日志与进程活动；检查 `finally` 是否覆盖全部退出路径 | 修复断连监听与 `finally` 释放锁；重启前按 4.8 优雅关闭；确认 `AbortController` 已传入 `agent.run` |
| 取消后没有 `run_error` | 客户端断连导致无法写入；或取消发生太晚运行已结束 | 查看 `/tmp/run.sse` 是否已结束；检查日志中 `run.end` 原因 | 断连场景以服务端日志与锁释放为准；界面转为“已取消/已结束” |
| 运行报 `PROVIDER_ERROR` | 上游模型超时、429/5xx、密钥失效、`baseUrl` 或模型名错误 | 查看服务日志中清洗后的状态码与摘要；确认 Provider 重试配置 | 检查模型服务与密钥；按 Provider 重试参数调整；不要把上游响应原文暴露给前端 |
| 工具调用全部失败 | 工作区目录不存在或无权限；模型传参不合法；文件在用户工作区中不存在 | 查看用户工作区真实路径与权限；在测试中核对工具输入 | 启动时创建并校验每用户目录权限；确保 `workspaceRoot` 按用户派生而非共享；检查模型工具调用 |
| 历史看不到或重启后丢失 | `session.storage` 仍为 `memory`；用户目录不匹配；文件被移到 `.trash` | 检查 `GET /api/sessions` 与用户目录文件；查看 `config.warnings` | 服务端作用域强制 `storage: 'file'`；确认会话目录按用户 id 固定派生且权限正确 |
| 创建会话返回 503 `SESSION_CAPACITY` | 活跃运行时达到上限且没有空闲可回收；空闲回收未运行；TTL 过大 | 查看 `active_sessions` 指标与空闲条目时间 | 调小 `WEB_SESSION_IDLE_TTL_MS` 或调大上限；确认回收定时器与 `runtime.close()` 生效 |
| MCP 子进程在重启后残留 | 关闭流程未等待或未调用 `runtime.close()`；运行被强杀 | 退出日志是否出现 `runtime.close` 完成记录；`ps` 检查子进程 | 按 4.8 顺序关闭并在超时前完成；容器配置 `stop_grace_period`；排查引发强杀的异常 |
| 页面 Markdown 代码块不高亮或样式错乱 | highlight.js 样式未引入；DOMPurify 清洗掉了 `class`；CSP 拦截样式 | 查看 DOM 与浏览器控制台 CSP 报错 | 引入高亮主题 CSS；在允许列表中保留安全 `class`；移除内联样式或按 6.5 评审 CSP 调整 |
| 前端请求出现 CORS 或 Cookie 丢失 | 开发时访问了非法代理地址；生产前后端不同源 | 查看请求 URL 与响应头 | 统一使用同源 `/api` 与 Vite 代理；不要用通配 CORS 解决 |
| 运行中浏览器卡顿 | 每个 `text_delta` 触发整页渲染；历史消息未做折叠/窗口化 | 性能面板观察重渲染次数 | 按 5.4 合并单帧更新、消息项 memo、长内容折叠；限制历史返回条数 |
| 启动报端口占用 `EADDRINUSE` | 已有实例或测试残留占用 `WEB_PORT` | `lsof -i :8787` 或等价命令 | 停止旧实例或修改 `WEB_PORT`；测试中使用随机端口或直接调用 app 不监听 |

### 9.3 已知限制与设计边界

- 单实例内存态会话池与限流；多实例部署前需引入共享存储与粘性/事件重放（见 9.4）。
- 不支持 SSE 断线续传，刷新或断连后以历史接口恢复。
- 登出为清除 Cookie，无状态令牌在过期前无法主动吊销。
- 无工具执行前人工审批；Shell 固定关闭；文件工具被模型调用时会修改用户工作区，部署方需知悉并隔离重要数据。
- 不支持模型/Profile 在线切换；模型在服务端配置中固定。
- `FileSession` 文件只追加不压缩；长会话持续增长，需监控磁盘并规划历史归档策略。
- 每会话运行时启动时会初始化 Skills/MCP；活跃会话上限与空闲回收控制资源，不提供跨会话共享 MCP 连接池。

### 9.4 后续演进方向（不在本版实施）

- 多实例：把会话索引与消息迁移到共享存储（Postgres 等），引入会话租约与事件日志，SSE 通过粘性会话或 `Last-Event-ID` 重放；限流改用共享计数器。
- 工具审批：在 `server/` 层包装工具执行前挂起并等待控制通道审批，同时扩展事件契约；不改核心 loop 前须单独立项设计。
- 可嵌入组件：将前端聊天界面打包为 Web Component，复用同一 API 与 Cookie/CSRF 契约。

---

## 10. 分阶段实施路线与交付清单

排期为相对周次（W1 为开工周），假设 2 名后端、2 名前端、1 名安全（0.5–1）、1 名 DevOps（0.5–1）、0.5 名 QA、技术负责人评审；人力不同可整体平移。每个阶段的“完成”均以对应校验节点通过为准。

| 阶段 | 时间 | 主要工作（对应章节） | 交付物 | 校验门禁 |
| --- | --- | --- | --- | --- |
| 阶段 0 前置与工作区 | W1 | 环境检查、配置与账号准备、workspace 脚手架、依赖安装（第 2 章） | `pnpm-workspace.yaml`、三个子包骨架、配置与用户文件样例、AGENT.md 边界修订 | V1、V2 |
| 阶段 1 契约与 BFF 主链路 | W1–W2 | 契约包、SessionManager、SSE 映射、取消与回收、fake Provider（第 3、4 章） | 可运行的 BFF、契约测试、服务端单测与集成测试 | V3、V4 |
| 阶段 2 SPA 聊天与工具展示 | W2–W3 | Vite 工程、SSE 解析器、会话/消息/工具卡片、Markdown 消毒（第 5 章） | 可用的 SPA、前端单测、mock 联调记录 | V5（与 fake Provider 联调） |
| 阶段 3 安全基线 | W3–W4 | 用户文件与哈希、Cookie 会话、CSRF、隔离、安全头、限流、审计（第 6 章） | 认证与安全中间件、安全用例集、安全签收单 | V6 |
| 阶段 4 部署与观测 | W4–W5 | 反代、镜像与 compose、日志指标、备份与回滚（第 7 章） | 部署文件、运维手册、指标与日志验证记录 | V7 |
| 阶段 5 测试与验收 | W5–W6 | 全链路 E2E、压测基线、恢复/回滚演练、文档收敛（第 8 章） | 验收报告、CI 门禁、PR #3 验收勾选 | 第 8.4 节全部条目 |
| 缓冲 | W7 | 仅修复验收缺陷，不引入新功能 | 修复提交与回归结果 | 回归全绿 |

开工前检查清单（全部满足后再进入阶段 1）：

- [ ] 第 2 章前置条件与校验节点 V1、V2 全部通过。
- [ ] 已确认本版范围和不包含范围，安全与部署责任人已指定。
- [ ] 模型配置、测试账号、目录权限与密钥注入方式已准备完成。
- [ ] 约定提交都推送到 `feature/web-ui-bff-spa`，并由 PR #3 跟踪进展。

---

## 附录 A：模型与运行时配置示例（`/etc/harness/harness.yaml`）

```yaml
version: 1
defaultProfile: web

profiles:
  web:
    model: main
    agent:
      maxSteps: 24

models:
  main:
    type: openai-compatible
    baseUrl: https://api.example.com/v1
    model: gpt-4o-mini
    apiKeyEnv: HARNESS_API_KEY
    timeoutMs: 60000
    streamIdleTimeoutMs: 60000
    maxRetries: 2
    retryBaseDelayMs: 300

agent:
  system: |
    你是一个团队助手。所有文件操作仅限当前工作区。
  maxSteps: 24
  maxTokens: 4096

# 服务端会按用户覆盖 session.dir 与 tools.builtin.workspaceRoot；此处值仅作为基准配置。
session:
  storage: file
  dir: /var/lib/harness/sessions

skills:
  dirs: []

mcp:
  servers: {}

tools:
  builtin:
    enabled: true
    workspaceRoot: /var/lib/harness/workspaces
    maxReadBytes: 262144
    readDefaultLimit: 1000
    maxOutputBytes: 131072
    shell:
      enabled: false
      timeoutMs: 120000
      inheritEnv: false
```

## 附录 B：用户文件示例（`/etc/harness/users.json`）

```json
{
  "users": [
    {
      "id": "alice",
      "username": "alice",
      "displayName": "Alice",
      "role": "member",
      "passwordHash": "scrypt$16384$8$1$<saltBase64>$<hashBase64>"
    }
  ]
}
```

哈希按 2.4 的 stdin 方式生成（`printf '%s' "$PW" | node server/src/scripts/hash-password.ts`，或交互式运行脚本后关闭回显输入；禁止把密码作为命令行参数）；文件权限 `chown <service-user>:<service-group> /etc/harness/users.json && chmod 600 /etc/harness/users.json`。

## 附录 C：环境变量参考（`/etc/harness/web.env`，权限 600）

```text
NODE_ENV=production
WEB_HOST=127.0.0.1
WEB_PORT=8787
WEB_HARNESS_CONFIG=/etc/harness/harness.yaml
WEB_WORKSPACE_ROOT=/var/lib/harness/workspaces
WEB_SESSION_ROOT=/var/lib/harness/sessions
WEB_STATIC_DIR=/app/web/dist
WEB_AUTH_MODE=local
WEB_AUTH_FILE=/etc/harness/users.json
WEB_AUTH_SECRET=<至少 32 字节随机值>
WEB_COOKIE_SECURE=true
WEB_TRUST_PROXY=true
WEB_TRUSTED_PROXY_IPS=127.0.0.1,::1
WEB_MAX_ACTIVE_SESSIONS=50
WEB_SESSION_IDLE_TTL_MS=1800000
WEB_HEARTBEAT_MS=10000
WEB_MAX_INPUT_CHARS=32768
WEB_RATE_LIMIT_API_PER_MIN=300
WEB_RATE_LIMIT_RUNS_PER_MIN=10
WEB_SHUTDOWN_DRAIN_MS=8000
WEB_SESSION_LIST_MAX=200
WEB_METRICS_TOKEN=<随机令牌，可按需>
# HARNESS_API_KEY 不在此文件配置，由部署平台或密钥系统注入进程环境
```

开发环境最小集：`NODE_ENV=development`、`WEB_HOST=127.0.0.1`、`WEB_PORT=8787`、`WEB_HARNESS_CONFIG=/tmp/harness.yaml`、`WEB_WORKSPACE_ROOT=./data/workspaces`、`WEB_SESSION_ROOT=./data/sessions`、`WEB_STATIC_DIR=`（留空则由 Vite 提供前端）、`WEB_AUTH_MODE=local`、`WEB_AUTH_FILE=./data/users.json`、`WEB_AUTH_SECRET=dev-only-secret-at-least-32-bytes-long`、`WEB_COOKIE_SECURE=false`、`WEB_DEV_FAKE_PROVIDER=1`、`HARNESS_API_KEY=dev-placeholder`（fake 模式仅用于通过配置加载校验，使用真实模型时替换为真实密钥）。

## 附录 D：Dockerfile 与 Compose 参考

```dockerfile
FROM node:24-bookworm-slim

WORKDIR /app
RUN corepack enable

COPY . .
RUN pnpm install --frozen-lockfile \
    && pnpm build \
    && pnpm --filter @harness/web-contract build \
    && pnpm --filter @harness/web-server build \
    && pnpm --filter @harness/web-client build

ENV NODE_ENV=production \
    WEB_HOST=0.0.0.0 \
    WEB_PORT=8787 \
    WEB_STATIC_DIR=/app/web/dist

USER node
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8787/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"
CMD ["node", "server/dist/server.js"]
```

说明：该 Dockerfile 为可复现的基线版本，保留完整依赖以降低工作区链接出错概率；上线前可再按团队规范裁剪镜像体积。`.dockerignore` 至少排除 `node_modules`、`dist`、`data`、`.harness`、`.git`、`*.log`。

```yaml
services:
  harness-web:
    image: harness-web:${HARNESS_WEB_TAG:-latest}
    restart: unless-stopped
    stop_grace_period: 15s
    env_file:
      - /etc/harness/web.env
    environment:
      HARNESS_API_KEY: ${HARNESS_API_KEY}
    ports:
      - "127.0.0.1:8787:8787"
    volumes:
      - /var/lib/harness:/var/lib/harness
      - /etc/harness:/etc/harness:ro
```

## 附录 E：Nginx 反向代理参考

```nginx
server {
    listen 443 ssl http2;
    server_name harness.example.com;

    ssl_certificate     /etc/ssl/harness/fullchain.pem;
    ssl_certificate_key /etc/ssl/harness/privkey.pem;

    add_header Strict-Transport-Security "max-age=31536000; includeSubDomains" always;
    client_max_body_size 1m;

    location / {
        proxy_pass http://127.0.0.1:8787;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;

        proxy_buffering off;
        proxy_cache off;
        proxy_request_buffering off;
        gzip off;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
    }
}
```

## 附录 F：文档与代码基线交叉校验记录

本手册在写入前后与以下仓库事实逐项核对，确保命令、字段、默认值与现有代码一致：

| 校验项 | 依据 | 结果 |
| --- | --- | --- |
| 核心运行接口与事件类型 | [`src/agent.ts`](../src/agent.ts)、[`src/types.ts`](../src/types.ts) | `Agent.run(input, { signal })` 为异步事件流；`AgentEvent` 含 7 类（`run_start`、`step_start`、`text_delta`、`tool_start`、`tool_end`、`step_end`、`run_end`）；事件映射表与之对应 |
| 运行时装配入口 | [`src/runtime/bootstrap.ts`](../src/runtime/bootstrap.ts)、[`src/providers/registry.ts`](../src/providers/registry.ts) | `createHarnessFromConfig(config, deps)` 返回 `agent/provider/session/close()`；`deps` 支持 `fetch/tools/registry/sessionId/cwd/env/warn`；`registry` 缺省为内置注册表（仅 `openai-compatible` / `anthropic`），`dev-fake` 必须显式注入并覆盖 `model.type`；本手册的作用域装配与关闭要求与其一致 |
| 配置类型与限制 | [`src/config/types.ts`](../src/config/types.ts)、[`src/config/index.ts`](../src/config/index.ts)、[`src/config/env.ts`](../src/config/env.ts) | `ResolvedConfig` 字段、`loadHarnessConfig` 选项（`configPath`、`profile`、`trustProject` 等）与信任闸门行为描述一致；`options.configPath ?? HARNESS_CONFIG` 决定显式配置，`trustProject` 可由 `HARNESS_TRUST_PROJECT` 兜底（服务端显式传 `false` 并在启动校验禁用该变量）；配置为深冻结对象 |
| 会话存储细节 | [`src/session/file.ts`](../src/session/file.ts)、[`src/session/factory.ts`](../src/session/factory.ts) | JSONL 文件命名 `<id>.jsonl`、首行 meta、id 校验规则 `^[A-Za-z0-9][A-Za-z0-9._-]*$`、默认目录 `<projectRoot>/.harness/sessions` |
| 内置工具默认值与上限 | [`src/tools/builtin/types.ts`](../src/tools/builtin/types.ts) | `read_file` 默认 1000 行/上限 2000、`maxReadBytes` 262144/上限 4194304、`maxOutputBytes` 131072/上限 1048576、Shell 超时默认 120000/上限 600000、Shell 默认关闭 |
| 项目脚本与版本 | [`package.json`](../package.json) | `typecheck`、`test`（`node --test "test/**/*.test.ts"`）、`build`（`tsc -p tsconfig.build.json`）；`engines.node >= 24`；`packageManager: pnpm@12.30.1`；运行时依赖仅 `yaml` |
| 工程约束 | [`AGENT.md`](../AGENT.md) | 零框架依赖、可擦除 TS、必须使用 `.ts` 相对导入、公共 API 从 `src/index.ts` 导出、测试不访问真实网络；本手册均遵循 |
| 信任闸门与安全边界 | [`AGENT.md`](../AGENT.md) 第 4.7/4.8 节、[`src/config/index.ts`](../src/config/index.ts) | 未信任项目层的模型、工具、Skills、MCP 被忽略；路径围栏不代表 Shell 沙箱；本手册固定 `trustProject=false` 与 Shell 关闭 |
| 文档完整性与要素覆盖 | 本手册目录与校验节点 V1–V7 | 前置条件、依赖准备、分步流程、参数配置、异常处理、验收标准、注意事项、排查指引与验证节点均已分章覆盖；每个实施阶段均定义校验门禁 |

**自检结论**：文档中的端点、事件、配置字段、默认值与命令均与当前仓库基线一致；新增部分（BFF 路由、环境变量、Cookie/CSRF、部署示例）为待实施设计规格，不依赖仓库中尚不存在的实现，实施时按本手册逐章落地并以各校验节点验收。
