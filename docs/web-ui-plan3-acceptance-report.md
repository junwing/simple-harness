# Web 接入层验收报告（Plan 3）

- 验收日期：2026-12-26（Asia/Shanghai）
- 分支：`feature/web-ui-bff-spa`
- 依据：`docs/web-ui-plan3-guide.md` 第 8、10 章
- 关联交付物：`docs/web-ui-plan3-runbook.md`、`docs/web-ui-plan3-security-signoff.md`、`deploy/*`、`scripts/load-test.mjs`、`scripts/backup-restore-drill.mjs`、`.github/workflows/ci.yml`

## 1. 验证环境与范围说明

| 项 | 值 |
| --- | --- |
| 操作系统 | macOS（arm64） |
| Node / pnpm | Node `v24.12.0` / pnpm `12.30.1`（满足 Node >=24 与固定 packageManager） |
| 核心库依赖 | 根包运行时仅 `yaml`，devDependencies 仅 `typescript`、`@types/node`；Web 接入层位于独立 workspace 包（`packages/contract`、`server`、`web`），未被核心库导入 |
| 浏览器 | Playwright Chromium（本机缓存） |
| 模型 Provider | 仅开发 fake Provider 与本地假 MCP stdio，测试不访问真实网络 |
| 环境限制 | 本机未安装 Docker 守护进程、nginx 与 GitHub CLI（`gh`），因此镜像构建、Compose 启动、真实 nginx 反代链路与 PR #3 正文自动更新未在本机执行；以下以本地等价方式验证并单列待预发复核项 |

## 2. 自动化门禁结果

| 检查项 | 命令 | 结果 |
| --- | --- | --- |
| 核心库类型检查 | `pnpm typecheck` | 通过 |
| 核心库测试 | `pnpm test` | 236/236 通过 |
| 四步构建（核心库、contract、server、web） | `pnpm build && pnpm --filter @harness/web-contract build && pnpm --filter @harness/web-server build && pnpm --filter @harness/web-client build` | 通过 |
| 契约包测试 | `pnpm --filter @harness/web-contract build && pnpm --filter @harness/web-contract test` | 6/6 通过（含 MessageWire 与核心 Message 编译期兼容断言） |
| 服务端类型检查与测试 | `pnpm --filter @harness/web-server typecheck && pnpm --filter @harness/web-server test` | 40/40 通过 |
| 前端类型检查与测试 | `pnpm --filter @harness/web-client typecheck && pnpm --filter @harness/web-client test` | 20/20 通过（SSE 解析、Markdown 消毒、组件交互） |
| Playwright E2E（fake Provider + 构建后静态资源） | `pnpm --filter @harness/web-client e2e` | 5/5 通过（登录、对话/工具调用/历史回放、取消、CSP 无违规、XSS 防护） |
| 开发代理联调 | Vite `dev` 代理 `/api` 到 BFF 8787 | 通过（`/`、`/api/health`、`/api/ready` 均经 `http://localhost:5174` 返回正常） |
| 前端体积 | `gzip -c web/dist/assets/index-*.js` | 184,872 B（约 180.5 KiB）≤ 300KB；CSS gzip 2,042 B；无 `.map` 文件 |
| 产物密钥扫描 | 扫描 `server/dist`、`web/dist`、`packages/contract/dist` 中测试密码/密钥字样 | 未发现测试密钥或硬编码密码；`sourcemap:false` |

说明：`pnpm install --frozen-lockfile` 在新增 workspace 依赖后已更新 `pnpm-lock.yaml`，最终回归时执行验证（见第 8 节）。

## 3. 阶段门禁（V1–V8）

| 门禁 | 要求 | 结果 | 证据 |
| --- | --- | --- | --- |
| V1 | Node >=24、pnpm 固定、核心库依赖边界 | 通过 | Node 24.12.0；`package.json` 运行时依赖仅 `yaml`；`AGENT.md` 已修订 Web 层独立 workspace 边界 |
| V2 | 四步构建与各包测试、契约无破坏 | 通过 | 核心 236、契约 6、服务端 40、前端 20 全绿；四步构建通过 |
| V3 | 契约包与类型兼容测试 | 通过 | `packages/contract/test/contract.test.ts` 6 项通过（信封/SSE 编码/错误体/消息 DTO/类型 Equal 断言） |
| V4 | BFF 主链路、fake Provider 与安全/会话用例 | 通过 | 服务端 40 项（含 T01–T18、心跳、限流、隔离、MCP 关闭、静态与 SPA 回退）；8.3 流程由自动化用例与本地冒烟覆盖 |
| V5 | SPA、SSE 解析、Markdown 消毒、单测、与 fake Provider 联调 | 通过 | 前端 20 项；E2E 5 项；Vite 开发代理实测通过；JS gzip 180.5 KiB |
| V6 | 安全基线与安全签收单 | 通过 | `docs/web-ui-plan3-security-signoff.md`；S1–S12 与 T01–T04、T16、T17 全部通过 |
| V7 | 部署文件、日志指标、备份回滚与验证记录 | 本地等价通过；Docker/nginx 待预发复核 | `deploy/Dockerfile`、`docker-compose.yml`、`nginx.conf`、`harness.yaml`、`users.example.json`、`web.env.example`、`docs/web-ui-plan3-runbook.md`；本地验证记录见第 5 节 |
| V8 | 验收报告、CI 门禁、PR #3 验收勾选 | 通过（PR 正文同步受限） | 本报告；`.github/workflows/ci.yml`；第 7 节 8.4 清单与同步说明 |

## 4. 必要功能与安全用例（T01–T20）

| 用例 | 结果 | 验证方式与证据 |
| --- | --- | --- |
| T01 登录/失败限流 | 通过 | `server/test/auth.test.ts`：成功设置 HttpOnly/CSRF Cookie，错误密码 401，失败超限 429，窗口后恢复 |
| T02 未登录 401 | 通过 | `server/test/auth.test.ts`：业务接口返回 `{error:{code:"AUTH_REQUIRED",message,requestId}}` |
| T03 跨用户隔离 | 通过 | `server/test/sessions.test.ts`：用户 B 访问用户 A 的会话/历史/运行/删除均 404，目录互不可见 |
| T04 CSRF 与 Origin | 通过 | `server/test/auth.test.ts`：缺头/错头与跨站 Origin 写请求 403，同源通过 |
| T05 会话 CRUD | 通过 | `server/test/sessions.test.ts`：创建、列表、历史、删除移入 `.trash` 并关闭运行时 |
| T06 SSE 事件序列与响应头 | 通过 | `server/test/runs.test.ts`：事件顺序、`seq` 连续、`text/event-stream` 与禁缓冲头、`v=1` |
| T07 工具调用事件 | 通过 | `server/test/runs.test.ts`：`read_file` 文件存在成功、不存在失败回填、最终文本正常 |
| T08 同会话并发 409 | 通过 | `server/test/runs.test.ts`：同会话第二路 409 `RUN_IN_PROGRESS`，不同会话并发允许 |
| T09 取消运行 | 通过 | `server/test/runs.test.ts`：取消返回 202/409 语义、流内 `run_error(ABORTED)`、锁释放后可继续运行（单测验证 1 秒内释放） |
| T10 客户端断开中止 | 通过 | `server/test/runs.test.ts`：断开触发 abort 与锁释放 |
| T11 Provider 错误映射 | 通过 | `server/test/runs.test.ts`：流内 `run_error(PROVIDER_ERROR)` 且错误内容脱敏 |
| T12 maxSteps 与工具结果成对 | 通过 | `server/test/runs.test.ts`：`run_end.reason=max_steps`，工具调用/结果成对落盘（前端显示提示） |
| T13 历史截断与超长单块 | 通过 | `server/test/sessions.test.ts`：按时间升序、超出返回 `truncated=true`、单块 UTF-8 截断加标记 |
| T14 重启历史回放 | 通过 | `server/test/runs.test.ts`：重启后历史完整回放并可继续对话 |
| T15 CSP 无违规与浏览器安全 | 通过 | `server/test/auth.test.ts` 安全头断言；E2E 监听 `securitypolicyviolation` 与控制台错误均为空 |
| T16 路径与符号链接逃逸 | 通过 | `server/test/sessions.test.ts`：非法 id、路径穿越、符号链接逃逸全部失败；静态目录穿越与符号链接同样拒绝 |
| T17 限流与窗口恢复 | 通过 | `server/test/auth.test.ts`、`server/test/sessions.test.ts`：API 与运行限流 429 带 `Retry-After`，窗口后恢复 |
| T18 优雅关闭与无残留子进程 | 通过 | `server/test/runs.test.ts`、`server/test/mcp-shutdown.test.ts`：在途流收到 `SHUTTING_DOWN`，`/api/ready` 变 503；带 required MCP stdio 子进程的会话关闭后子进程退出、无残留 |
| T19 反代后 SSE 实时到达与心跳 | 本地等价通过；真实 nginx 待预发复核 | 直连 `curl -N` 验证分帧实时到达（`text_delta` 时间戳间隔约 1s）与 `: ping` 注释出现且 `seq` 不受影响；生产默认心跳 10s（单测用 50ms、本地验证用 1s 参数覆盖）；`deploy/nginx.conf` 已关闭 `proxy_buffering`/`gzip`/`proxy_cache` 并设置 `proxy_read_timeout 3600s`；本机无 nginx 未跑真实反代链路 |
| T20 备份与恢复 | 通过 | `node scripts/backup-restore-drill.mjs`：备份 1,039 B 归档，删除数据目录后恢复，会话列表与 2 条消息完全一致，工作区文件恢复；详见第 6 节 |

补充用例（非 T 编号）：空闲 TTL 回收、容量满优先回收空闲且无空闲返回 503、并发加载去重、删除运行中会话 409、优雅关闭超时仍关闭运行时、静态资源缓存与 SPA fallback、空闲 SSE 心跳、输入校验与请求体限制、proxy 认证模式白名单与 CSRF 补发、密码哈希 CLI 仅 stdin 可传密码，均在服务端 40 项测试中通过。

## 5. V7 本地验证记录（部署与观测）

| 验证项 | 命令/方法 | 结果 |
| --- | --- | --- |
| 启动与就绪 | 本地以 `server/dist/server.js` + `WEB_STATIC_DIR=web/dist` 启动，`curl /api/health`、`/api/ready` | 200；ready checks `config/storage/shuttingDown` 正常 |
| SSE 增量与心跳 | `WEB_HEARTBEAT_MS=1000` 运行 `[slow]`，`curl -N` 抓取 | 事件帧 `run_start/step_start/text_delta(3)/step_end/run_end` 按 `seq=1..7` 连续到达，流内出现 2 次 `: ping` 注释 |
| 日志指标串联 | 同一运行按 `requestId=889a6aac-...`、`runId=1af9fb20-...` 过滤 JSON 日志并抓取 `/api/metrics` | `run.start`、`http.request`、`run.end` 共享 `requestId`/`runId`/`sessionId`；指标 `runs_started_total 1`、`runs_finished_total{reason="completed"} 1`、`http_requests_total` 按归一化路由计数、`active_sessions 1` |
| 心跳与 seq | 抓包帧检查 | `: ping` 为注释帧，不占用 `seq`；后续 `text_delta` 仍为连续序号 |
| 优雅关闭 | 向进程发送 `SIGTERM` | 退出码 0；日志 `server.shutdown.start` 与 `server.shutdown.complete`（`timedOut:false`）；`/api/ready` 关闭阶段 503 |
| 备份恢复与回滚兼容 | `node scripts/backup-restore-drill.mjs` | 备份归档 1,039 B；删除 `sessions/workspaces` 后恢复；`sessionsEqual=true`、`messagesEqual=true`、`messagesRestored=2`、`restoredWorkspaceFile=true`、`rollbackLoginOk=true` |
| 反向代理 | 本机无 nginx；静态审阅 `deploy/nginx.conf` 并完成直连分帧/E2E | 配置覆盖 TLS、SSE 禁缓冲与长读超时；真实反代链路由预发环境复核（待办） |
| 容器镜像与 Compose | 本机无 Docker；`deploy/Dockerfile` 与 `docker-compose.yml` 已按附录 D 交付，node:24-bookworm-slim、pnpm 12.30.1、`stop_grace_period: 15s`、`/var/lib/harness` 与 `/etc/harness` 挂载 | 本机未执行构建/启动；由部署流水线按指南 8.5 第 7 步执行健康检查冒烟（待办） |

## 6. 性能与容量基线（fake Provider，单实例，本地回环）

脚本：`scripts/load-test.mjs`，启动真实构建后的 BFF 并配置 fake Provider，高限流阈值避免 429 干扰，记录 JSON 接口 P95、SSE 事件时间戳到接收端时延 P95、并发运行错误、`active_sessions`、进程 RSS 与优雅关闭耗时。

| 指标 | 默认容量 50（`--sessions 50 --max-sessions 50`） | 扩容 120（`--sessions 100 --max-sessions 120`） | 预算/结论 |
| --- | --- | --- | --- |
| 并发会话/运行数 | 50 会话各 1 路 SSE | 100 会话各 1 路 SSE | 无 `SESSION_CAPACITY` |
| 运行错误数 | 0 | 0 | 要求 0，通过 |
| 普通 JSON 接口 P95 | 0.82 ms | 1.03 ms | ≤200ms，通过 |
| 会话创建 P95 | 2.83 ms | 1.19 ms | ≤200ms，通过 |
| SSE 事件时延 P95（事件 `ts` 到接收） | 1 ms | 2 ms | ≤200ms，通过 |
| 并发运行墙钟耗时 | 19 ms | 35 ms | 全部成功完成 |
| 完成后 `active_sessions` | 50 | 100 | 与创建会话数一致 |
| 进程 RSS（基线 → 并发后） | 209,360 KB → 214,080 KB（+4.6 MB） | 209,104 KB → 217,136 KB（+7.8 MB） | 增量与会话运行时数量成正比，未见异常持续增长；长稳观察需预发环境持续压测 |
| 优雅关闭耗时（含在途慢运行） | 10 ms，退出码 0 | 13 ms，退出码 0 | ≤ `WEB_SHUTDOWN_DRAIN_MS + 2s`（默认 4s / 配置 2s 时 4s 预算），通过 |

说明：

1. 空闲会话 TTL 回收与 `active_sessions` 回落已由 `server/test/session-manager.test.ts` 的「空闲会话按 TTL 回收并调用 runtime.close()」验证（注入时钟精确推进 TTL）；压测脚本未等待 30 分钟默认 TTL 周期，也未做数小时长稳内存曲线，建议预发环境用指标 `process_resident_memory_bytes` 与 `active_sessions` 做持续观察。
2. SSE 事件时延使用契约信封时间戳与客户端接收时间差近似，包含本机调度与解析开销；未计入真实模型耗时，符合“不含模型耗时”的预算口径。
3. 压测通过直连 BFF 回环执行，未经过真实反向代理/公网，网络延迟与 TLS 开销需在预发容量测试中补充评估。

## 7. 第 8.4 节验收清单与 PR #3 同步说明

以下清单对应指南 8.4 与 PR #3 验收项。**本机未安装 `gh` 且无 GitHub CLI 凭据，未自动更新 PR #3 正文；请据此在 PR 中同步勾选。**

功能与安全：

- [x] 登录、会话管理、历史回放、流式对话、工具过程、取消与错误处理全部可用（服务端 40 项 + 前端 20 项 + E2E 5 项）
- [x] 未登录 401；跨用户访问 404/403；缺少 CSRF 403；XSS 语料全部被拦截或转义；路径逃逸用例全部失败（T02/T03/T04/T16 与 E2E XSS 用例）
- [x] 同一会话并发返回 409；取消或断连后 1 秒内释放会话锁并可继续运行（T08/T09/T10）
- [x] 反向代理后 SSE 实时到达，心跳 10 秒间隔可见，无整段缓冲（**本地等价**：直连分帧与心跳注释验证 + `deploy/nginx.conf` 配置审阅；**待预发环境用真实 nginx/浏览器网络面板复核**）
- [x] 优雅关闭后无残留 MCP / Shell 子进程；会话目录可备份与恢复（T18、MCP 子进程测试、备份恢复演练）
- [x] `pnpm typecheck`、`pnpm test`、四步构建、各包测试与 Playwright E2E 全部通过，测试不访问真实网络

性能与容量基线：

- [x] 默认 50 与扩容 120 压测：50/100 会话各 1 路并发 SSE，错误率 0、无 `SESSION_CAPACITY`、RSS 无异常持续增长（第 6 节）
- [x] 普通 JSON 接口 P95 ≤ 200ms；SSE 事件额外开销 P95 ≤ 200ms（实测 0.82–1.03ms / 1–2ms）
- [x] 空闲会话按 `WEB_SESSION_IDLE_TTL_MS` 回收，`active_sessions` 回到基线（服务端注入时钟用例；RSS 长稳观察列为预发待办）
- [x] 前端首屏 JS gzip ≤ 300KB（180.5 KiB）；刷新后历史完整恢复（E2E）
- [x] 单次优雅关闭在 `WEB_SHUTDOWN_DRAIN_MS + 2s` 内完成退出（10–13ms，退出码 0）

交付文档与流水线：

- [x] 本文档与运维手册、部署示例保持同步；实际使用的环境变量、错误码与接口均有记录（见第 9 节一致性核对）
- [x] 安全签收单与验收记录归档在仓库 `docs/` 并随分支提交；**PR #3 正文/勾选同步待具备 GitHub 权限的环境完成**

## 8. 最终整体回归

最终回归执行顺序（与 CI 一致）：

1. `pnpm install --frozen-lockfile`
2. `pnpm typecheck && pnpm test && pnpm build`
3. `pnpm --filter @harness/web-contract build && pnpm --filter @harness/web-contract test`
4. `pnpm --filter @harness/web-server typecheck && pnpm --filter @harness/web-server test && pnpm --filter @harness/web-server build`
5. `pnpm --filter @harness/web-client typecheck && pnpm --filter @harness/web-client test && pnpm --filter @harness/web-client build`
6. `pnpm --filter @harness/web-client e2e`
7. `node scripts/load-test.mjs --sessions 50 --max-sessions 50 --port 8831` 与 `--sessions 100 --max-sessions 120 --port 8832`
8. `node scripts/backup-restore-drill.mjs`

回归结果记录：

| 步骤 | 结果 |
| --- | --- |
| 1 冻结锁文件安装 | 通过（`pnpm install --frozen-lockfile`，最终回归执行通过） |
| 2 核心库 typecheck/test/build | 通过：236/236 |
| 3 契约包 build/test | 通过：6/6 |
| 4 服务端 typecheck/test/build | 通过：40/40 |
| 5 前端 typecheck/test/build | 通过：20/20；JS gzip 184,872 B |
| 6 Playwright E2E | 通过：5/5 |
| 7 压测 50 / 100 | 通过：错误 0、所有 checks 为 true |
| 8 备份恢复演练 | 通过：全部 checks 为 true |

## 9. 文档一致性校验

| 核对项 | 结论 |
| --- | --- |
| 接口路径与方法 | `server/src/app.ts` 实现的 `/api/health`、`/api/ready`、`/api/metrics`、`/api/auth/login`、`/api/auth/logout`、`/api/me`、`/api/meta`、`/api/sessions`（GET/POST）、`/api/sessions/:id/messages`、`/api/sessions/:id/runs`（POST SSE）、`/api/sessions/:id/cancel`、`/api/sessions/:id`（DELETE）与指南第 3 章一致；契约类型与 DTO 字段一致 |
| 错误码 | 400 `INVALID_BODY`/`INVALID_INPUT`/`INVALID_SESSION_ID`，401 `AUTH_REQUIRED`/`AUTH_INVALID`，403 `CSRF_INVALID`/`ORIGIN_INVALID`/`FORBIDDEN`，404 `SESSION_NOT_FOUND`/`NOT_FOUND`，409 `RUN_IN_PROGRESS`/`NO_ACTIVE_RUN`，413 `PAYLOAD_TOO_LARGE`，429 `RATE_LIMITED`，500 `INTERNAL_ERROR`，503 `SESSION_CAPACITY`/`NOT_READY`/`SHUTTING_DOWN`，SSE `run_error` 为 `ABORTED`/`SHUTTING_DOWN`/`PROVIDER_ERROR`/`HARNESS_ERROR`/`INTERNAL_ERROR`；与指南错误码表一致 |
| 环境变量 | `server/src/env.ts` 解析的 `WEB_*` 与 `NODE_ENV`、禁止 `HARNESS_CONFIG`/`HARNESS_TRUST_PROJECT` 全部记录在运维手册第 3 节与 `deploy/web.env.example`；示例包含指南附录 C 全部变量；只读挂载 `/etc/harness`、数据卷 `/var/lib/harness` 与 Compose 一致 |
| 指标名 | `http_requests_total`、`sse_active_connections`、`runs_started_total`、`runs_finished_total{reason}`、`active_sessions`、`session_evictions_total`、`provider_errors_total{status}` 与指南一致；额外提供 `process_resident_memory_bytes` 用于内存观察，并在运维手册指标表中记录 |
| 部署示例 | `deploy/harness.yaml`、`deploy/users.example.json`、`deploy/web.env.example`、`deploy/Dockerfile`、`deploy/docker-compose.yml`、`deploy/nginx.conf` 分别与指南附录 A/B/C/D/E 及第 7 章要求对应；Dockerfile 使用 `node:24-bookworm-slim`、`corepack` + pnpm `12.30.1`、四步构建、非 root `USER node`、`HEALTHCHECK` 访问 `/api/health` |
| 密码哈希脚本 | 指南附录 B 的 stdin 用法与 `server/src/scripts/hash-password.ts` 一致；禁止命令行参数传密码并由测试覆盖；产物与仓库不含测试密码/密钥 |
| 文档交叉引用 | 指南第 10 章交付清单在运维手册（第 4–10 节）、安全签收单（第 1–3 节）与本报告（第 2–9 节）均有对应记录；指南附录 F 的核心库命令与四步构建保持一致 |
| 已发现偏差与说明 | 运维手册与本报告中记录的 Docker/nginx/PR 同步未在本机执行项已明确标注；`process_resident_memory_bytes` 为观测新增指标且已补文档；本机 `pnpm` 执行 workspace 脚本在 `--filter` 下参数传递与直接 `exec` 有差异，已在验证中使用可复现命令 |

## 10. 已知限制、残余风险与后续待办

1. **预发环境复核待办**：执行 `docker build`/`docker compose up` 验证镜像健康检查；使用真实 nginx 按 `deploy/nginx.conf` 验证 TLS、SSE 实时到达、10 秒心跳与长连接超时；在预发环境执行一次完整备份恢复与回滚演练。
2. **PR #3 同步**：本机无 `gh`/GitHub 凭据，未更新 PR #3 正文与勾选框；需将本报告第 7 节清单同步到 PR #3，并可附上安全签收单与压测/演练记录。
3. **长稳与容量**：当前压测为本地短时回环基线；上线前需在预发以真实模型延迟与代理链路做持续压测，观察 `process_resident_memory_bytes`、`active_sessions`、`session_evictions_total` 与 5xx/429 比例。
4. **单实例限制**：会话运行时池、限流计数、指标均为进程内存态；多实例与断线续传不在本版范围（见指南 9.3/9.4）。
5. **安全残余风险**：无状态 Cookie 无主动吊销列表、无工具审批流、proxy 模式依赖反代正确清除身份头、文件工具可修改用户工作区；已在安全签收单第 4 节记录，需在部署与运维中落实约束。
6. **验收结论**：阶段 0–5 代码、测试、部署示例、运维手册、安全签收单、CI 门禁与验收报告均已交付；自动化测试与本地等价演练全部通过。**准予进入预发环境完成 Docker/nginx/PR 同步等剩余环境依赖项后最终上线。**
