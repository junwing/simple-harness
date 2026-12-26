# Web 接入层安全签收单（Plan 3）

- 签收日期：2026-12-26（Asia/Shanghai）
- 版本分支：`feature/web-ui-bff-spa`
- 范围：`server/` BFF 认证与安全基线、`web/` SPA 渲染与输入处理、`deploy/` 配置样例与部署权限要求
- 依据：`docs/web-ui-plan3-guide.md` 第 6 章与第 10 章阶段 3 门禁 V6

## 1. 安全能力核对

| 编号 | 要求 | 实现位置 | 核对结果 |
| --- | --- | --- | --- |
| S1 | 用户文件校验与 scrypt 密码哈希（`scrypt$16384$8$1$<salt>$<hash>`），缺文件/权限错误/重复用户名启动失败；密码哈希脚本禁止参数传密码 | `server/src/auth/password.ts`、`server/src/auth/users.ts`、`server/src/scripts/hash-password.ts`、`server/src/env.ts` | 通过：`auth.test.ts`、`env.test.ts` 覆盖；生产要求 `users.json` 权限 `600`；脚本仅 TTY 无回显或 stdin 读取，命令行传密码直接拒绝 |
| S2 | 会话 Cookie 签名（HMAC-SHA256、HttpOnly、Secure 生产强制、SameSite=Lax、Max-Age）、登出清理、过期与篡改校验 | `server/src/auth/cookies.ts`、`server/src/app.ts`、`server/src/env.ts` | 通过：令牌过期/篡改校验与登录/登出用例通过；生产 `NODE_ENV=production` 且 `WEB_COOKIE_SECURE=false` 启动失败 |
| S3 | CSRF 双提交（`harness_csrf` Cookie + `X-CSRF-Token` 头）与 Origin 校验（含 trustProxy 场景） | `server/src/app.ts`、`server/src/config.ts` | 通过：缺失/错误 CSRF 与跨站 Origin 写请求 403，同源写请求通过；proxy 模式在 `/api/me` 补发 CSRF Cookie |
| S4 | 会话隔离：会话目录按用户隔离、realpath 归属校验防符号链接逃逸、跨用户访问统一 404、工作区按用户隔离、shell 禁用、无 CORS 放开 | `server/src/config.ts`、`server/src/session/manager.ts`、`server/src/app.ts` | 通过：T03 跨用户 404、T16 非法 id/路径穿越/符号链接逃逸失败；配置强制 `session.storage=file`、用户级 `workspaceRoot`、`shell.enabled=false`、`trustProject=false`；未启用通配 CORS |
| S5 | 安全响应头与 CSP：`default-src 'self'` 等严格策略、`X-Content-Type-Options`、`Referrer-Policy: no-referrer`、`Permissions-Policy`、`X-Frame-Options: DENY`、API 响应 `Cache-Control: no-store` | `server/src/app.ts` | 通过：`auth.test.ts` 安全头测试覆盖 API 与错误响应；E2E 监听 `securitypolicyviolation` 与 console error 均为空 |
| S6 | 限流与登录防爆破：API/运行滑窗限流、登录失败按 `IP + username` 计数、窗口恢复、429 带 `Retry-After` | `server/src/ops/rate-limit.ts`、`server/src/app.ts` | 通过：T01、T17 与会话运行限流用例覆盖；测试使用注入时钟，窗口后恢复且无后台定时器泄漏 |
| S7 | 请求体限制与输入校验：JSON 体上限 64KB 默认、`Content-Type` 必须 `application/json`、非法 JSON/空体/超长输入对应 400/413/400 | `server/src/app.ts`、`server/src/env.ts` | 通过：`runs.test.ts` 输入校验与请求体限制用例覆盖；超限返回 `413 PAYLOAD_TOO_LARGE` |
| S8 | 审计日志与脱敏：结构化 JSON、字段长度截断、拒绝敏感键（Cookie/Authorization/密码/密钥等）、运行与工具调用记录 `requestId/runId/sessionId` | `server/src/ops/logger.ts`、`server/src/ops/sanitize.ts`、`server/src/app.ts` | 通过：字段清洗单测与本地串联验证；日志中不含完整输入、Cookie 或上游密钥 |
| S9 | 启动前置校验与生产护栏：禁止 `HARNESS_CONFIG`/`HARNESS_TRUST_PROJECT`、禁止生产 fake Provider、生产必须有静态入口与 600 用户文件 | `server/src/env.ts` | 通过：`env.test.ts` 覆盖生产强制安全默认值与启动失败路径 |
| S10 | 错误信息脱敏：统一 JSON `{error:{code,message,requestId}}`，SSE 错误映射不泄露堆栈/绝对路径/上游原文 | `server/src/errors.ts`、`server/src/app.ts` | 通过：错误结构与错误映射用例通过；上游错误仅输出清洗后的摘要 |
| S11 | Markdown/XSS 防护：`html:false`、DOMPurify 白名单、禁止 `img/style` 等标签与属性、链接仅允许 `https?:`/`mailto:` 并补 `noopener noreferrer` | `web/src/markdown.ts`、`web/test/markdown.test.ts`、`web/e2e/app.spec.ts` | 通过：单测与 E2E 对 `<img onerror>`、`javascript:` 链接均无脚本执行与危险节点 |
| S12 | 静态资源与路径安全：静态目录穿越拒绝、符号链接逃逸拒绝、API 404 为 JSON、非 API 回退 SPA、生产不启用 sourcemap | `server/src/app.ts`、`web/vite.config.ts` | 通过：静态与 SPA 用例、T16 路径用例覆盖；构建配置 `sourcemap:false` 且 `assetsInlineLimit:0` |

## 2. 安全验收用例结果（T01–T04、T16、T17 及补充）

| 用例 | 覆盖内容 | 自动化证据 | 结果 |
| --- | --- | --- | --- |
| T01 | 登录成功、错误密码 401、失败超限 429、窗口后恢复 | `server/test/auth.test.ts`「T01 登录成功设置 Cookie…」 | 通过 |
| T02 | 未登录访问业务接口返回 401 统一错误结构 | `server/test/auth.test.ts`「T02 未登录访问业务接口…」 | 通过 |
| T03 | 用户 B 访问用户 A 会话全部 404，目录互不可见 | `server/test/sessions.test.ts`「T03 用户 B 访问用户 A…」 | 通过 |
| T04 | 缺失/错误 CSRF 与跨站 Origin 返回 403，同源写请求通过 | `server/test/auth.test.ts`「T04 缺少或错误 CSRF 头…」 | 通过 |
| T16 | 非法会话 id、路径穿越与符号链接逃逸失败 | `server/test/sessions.test.ts`「T16 会话 id 非法…」 | 通过 |
| T17 | 通用 API 与运行接口限流 429，窗口后恢复 | `server/test/auth.test.ts`、`server/test/sessions.test.ts` | 通过 |
| 补充-1 | 密码哈希格式/篡改、hash-password CLI 仅 stdin 可用 | `server/test/auth.test.ts` 前两项 | 通过 |
| 补充-2 | 会话令牌签名/过期/篡改、用户文件校验 | `server/test/auth.test.ts` | 通过 |
| 补充-3 | 安全响应头覆盖 API 与错误响应 | `server/test/auth.test.ts`「安全响应头…」 | 通过 |
| 补充-4 | proxy 模式只信任白名单代理与用户头、补发 CSRF | `server/test/auth.test.ts`「proxy 模式…」 | 通过 |
| 补充-5 | 生产环境安全默认值、目录权限与静态入口校验 | `server/test/env.test.ts` | 通过 |
| 补充-6 | 前端 Markdown/XSS 与 E2E 无 CSP 违规 | `web/test/markdown.test.ts`、`web/e2e/app.spec.ts` | 通过 |

## 3. 复现命令

```bash
pnpm --filter @harness/web-server typecheck
pnpm --filter @harness/web-server test
pnpm --filter @harness/web-client test
node scripts/load-test.mjs --sessions 50 --max-sessions 50 --port 8831
```

最近一次执行结果：服务端 40/40 通过（含 T01–T18、安全头、proxy 模式、MCP 关闭）；前端单测 20/20 通过；E2E 5/5 通过；压测错误率 0（详见验收报告）。

## 4. 残余风险与使用约束

1. **单实例内存态**：限流计数、会话运行时与指标均为进程内存态，重启或多实例部署会重置/不一致；本版本明确限定单实例。
2. **无服务端会话吊销列表**：Cookie 为 HMAC 无状态令牌，登出通过清除浏览器 Cookie 实现；密钥轮换（更换 `WEB_AUTH_SECRET`）会使全部已签发会话失效，属预期应急手段。
3. **工具能力边界**：Web 用户工作区限制在各自目录内且禁用 shell，但文件类工具可修改用户工作区文件；这是产品预期能力，需通过目录权限与备份策略约束。
4. **无审批流**：当前工具调用直接执行（指南非目标明确审批 UI 不纳入本期），高风险部署应限制工具集与工作区权限。
5. **反代身份头信任**：`WEB_AUTH_MODE=proxy` 时安全性依赖反向代理清除客户端伪造头并只允许白名单反代 IP 访问；未正确配置反代时不应启用 proxy 模式。
6. **运行期文件权限**：`verifyPassword` 使用 scrypt 同步实现，恶意高频登录已由登录限流缓解，但仍可能造成短时 CPU 压力，需配合反代与应用层限流。

## 5. 签收结论

安全基线 S1–S12 与阶段 3 要求的 T01–T04、T16、T17 全部实现并通过自动化验证；无已知高危未处置项。残余风险均为已记录的单实例/部署配置约束，需在部署与运维流程中落实。**阶段 3 门禁 V6：通过。**

| 角色 | 结论 | 备注 |
| --- | --- | --- |
| 研发自检 | 通过 | 2026-12-26，基于仓库自动化测试与本地验证 |
| 安全复核（待团队签章） | 待签 | 建议结合部署环境反向代理配置与密钥管理流程完成最终复核 |
