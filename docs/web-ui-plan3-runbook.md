# Web 接入层运维手册（Plan 3）

本手册对应 `docs/web-ui-plan3-guide.md` 第 7.6 节交付要求，覆盖部署、启动与停止、配置与密钥、反向代理与证书、日志与指标、备份恢复、升级回滚与故障处理。文中命令均以仓库根目录 `/opt/harness` 与容器内约定路径 `/var/lib/harness`、`/etc/harness` 为例，可按实际环境替换。

## 1. 服务概览

| 组件 | 说明 |
| --- | --- |
| BFF（`server/dist/server.js`） | Hono 服务，监听 `WEB_HOST:WEB_PORT`（默认 `127.0.0.1:8787`），提供 `/api/*`、静态 SPA、`/api/health`、`/api/ready`、`/api/metrics` |
| Web SPA（`web/dist/`） | Vite 构建产物，由 BFF 通过 `WEB_STATIC_DIR` 托管，非 API 路径回退 `index.html` |
| 反向代理（nginx） | TLS 终止与转发，必须关闭 SSE 响应缓冲（`proxy_buffering off` / `gzip off`） |
| 会话与工作区数据 | `/var/lib/harness/sessions`（JSONL 会话与 `.trash`）与 `/var/lib/harness/workspaces/<userId>` |
| 配置与用户 | `/etc/harness/harness.yaml`（只读挂载）、`/etc/harness/users.json`（文件权限必须 `600`）、`/etc/harness/web.env`（环境变量与密钥） |

单实例部署：指标为进程内存态，会话运行时池与互斥锁也只存在于单进程内。如需多实例，必须先引入共享存储与会话路由，本版本不支持。

## 2. 部署前检查清单

1. 核对运行环境：Node `>= 24`（Docker 镜像使用 `node:24-bookworm-slim`）、pnpm `12.30.1`；生产环境设置 `NODE_ENV=production`，禁止 `WEB_DEV_FAKE_PROVIDER=1`。
2. 准备 `/etc/harness/harness.yaml`：数据目录与工作区根可写，模型密钥通过环境变量引用（`apiKeyEnv`），不要把真实密钥写入 YAML 或镜像。
3. 生成密码哈希与用户文件：
   ```bash
   pnpm --filter @harness/web-server exec node src/scripts/hash-password.ts < /dev/stdin <<'EOF'
   <强密码>
   EOF
   ```
   脚本只从 TTY 无回显读取或 stdin 第一行读取，禁止命令行参数传密码；将输出粘贴到 `users.json` 的 `passwordHash` 字段后执行 `chmod 600 /etc/harness/users.json`。生产启动会校验权限必须为 `600`。
4. 生成会话签名密钥（至少 32 字节）与指标 Token，写入 `/etc/harness/web.env`（权限 `600`），可用 `openssl rand -base64 48` 生成；不要提交到 Git。
5. 预创建并授权数据目录：`mkdir -p /var/lib/harness/{sessions,workspaces}`，属主为容器 `node` 用户（uid `1000`）或运行服务的系统用户；权限建议 `700`。
6. 准备 TLS 证书与私钥，确认 nginx 配置可加载（见 `deploy/nginx.conf`）。
7. 构建前端产物（`pnpm --filter @harness/web-client build`）并让 `WEB_STATIC_DIR` 指向 `web/dist`（镜像内为 `/app/web/dist`）。
8. 确认端口绑定策略：BFF 仅绑定 `127.0.0.1`，公网流量只能经反向代理进入；`WEB_TRUST_PROXY=true` 时需同时设置 `WEB_TRUSTED_PROXY_IPS` 与 nginx 的 `X-Forwarded-For`/`X-Forwarded-Proto`/`Host` 传递。

## 3. 环境变量与来源

配置示例见 `deploy/web.env.example`。所有变量由 service 环境注入，不要写入镜像或代码仓库：

| 变量 | 默认值 | 来源与说明 |
| --- | --- | --- |
| `NODE_ENV` | `development` | 部署清单固定 `production` |
| `HARNESS_CONFIG` / `HARNESS_TRUST_PROJECT` | 禁止设置 | 启动即失败；Web 层只使用 `WEB_HARNESS_CONFIG` 且 `trustProject=false` |
| `WEB_HARNESS_CONFIG` | 必填 | `/etc/harness/harness.yaml` |
| `WEB_HARNESS_PROFILE` | 无 | 可选，覆盖 `harness.yaml` 的 `defaultProfile` |
| `WEB_WORKSPACE_ROOT` | `/var/lib/harness/workspaces` | 持久卷 |
| `WEB_SESSION_ROOT` | `/var/lib/harness/sessions` | 持久卷（备份对象） |
| `WEB_STATIC_DIR` | 生产必填 | 镜像内 `/app/web/dist` |
| `WEB_HOST` / `WEB_PORT` | `127.0.0.1` / `8787` | 服务监听地址与端口 |
| `WEB_AUTH_MODE` | `local` | `local` 使用 `users.json` + 密码登录；`proxy` 信任反代用户头且禁用登录接口 |
| `WEB_AUTH_FILE` | `/etc/harness/users.json` | 只读挂载，权限 `600` |
| `WEB_AUTH_SECRET` | 必填 ≥32 字节 | 密钥管理/环境文件，用于会话 Cookie HMAC |
| `WEB_SESSION_TTL_S` | `28800` | 会话 Cookie 有效秒数（300–86400） |
| `WEB_COOKIE_SECURE` | 生产必须 `true` | 非 HTTPS 本地调试才可设 `false` |
| `WEB_TRUST_PROXY` | `false` | 位于反向代理后设为 `true` |
| `WEB_TRUSTED_PROXY_IPS` | `127.0.0.1,::1` | 仅信任这些对端 IP 的转发头 |
| `WEB_PROXY_USER_HEADER` | `X-Forwarded-User` | `proxy` 模式读取的用户名头，由反代完成认证并覆盖该头 |
| `WEB_MAX_ACTIVE_SESSIONS` | `50` | 活跃运行时池上限；满时回收最久空闲，无空闲返回 `503 SESSION_CAPACITY` |
| `WEB_SESSION_IDLE_TTL_MS` | `1800000` | 空闲运行时回收 TTL（0 表示不按 TTL 回收） |
| `WEB_HEARTBEAT_MS` | `10000` | SSE 心跳注释 `: ping` 间隔 |
| `WEB_MAX_INPUT_CHARS` | `32768` | 单次输入最大字符数 |
| `WEB_JSON_BODY_LIMIT_BYTES` | `65536` | JSON 请求体大小上限，超限 `413 PAYLOAD_TOO_LARGE` |
| `WEB_HISTORY_MAX_MESSAGES` | `200` | 历史消息返回条数上限，超出返回 `truncated=true` |
| `WEB_SESSION_LIST_MAX` | `200` | 会话列表上限 |
| `WEB_RATE_LIMIT_API_PER_MIN` | `300` | 每用户 API 请求/分钟窗口，超限 `429 RATE_LIMITED` |
| `WEB_RATE_LIMIT_RUNS_PER_MIN` | `10` | 每用户发起运行/分钟窗口 |
| `WEB_LOGIN_MAX_ATTEMPTS` | `5` | 登录失败窗口内最大次数（按 IP+用户名） |
| `WEB_LOGIN_WINDOW_MS` | `900000` | 登录失败统计窗口 |
| `WEB_SHUTDOWN_DRAIN_MS` | `8000` | 优雅关闭等待在途运行的最长时间 |
| `WEB_METRICS_TOKEN` | 无 | 设置后 `/api/metrics` 需 `Authorization: Bearer <token>`；未设置时仅回环地址可访问 |
| `WEB_LOG_LEVEL` | `info` | `debug` / `info` / `warn` / `error` |
| `WEB_DEV_FAKE_PROVIDER` | `false` | 仅开发联调，生产启动拒绝 |
| `HARNESS_API_KEY` | 由 `harness.yaml` 的 `apiKeyEnv` 引用 | 上游模型密钥，由密钥管理系统注入，禁止写入仓库与日志 |

## 4. 启动、停止与状态检查

### 4.1 Docker Compose（推荐）

```bash
cd /opt/harness
sudo install -d -m 700 -o 1000 -g 1000 /var/lib/harness/sessions /var/lib/harness/workspaces
sudo install -d -m 750 /etc/harness
sudo cp deploy/harness.yaml deploy/users.example.json /etc/harness/
sudo cp deploy/web.env.example /etc/harness/web.env
# 编辑 /etc/harness/web.env 与 /etc/harness/users.json，并设置权限
sudo chmod 600 /etc/harness/web.env /etc/harness/users.json

# 构建并启动（compose 使用 /etc/harness/web.env，可用 HARNESS_WEB_ENV_FILE 覆盖路径）
docker compose -f deploy/docker-compose.yml up -d --build
docker compose -f deploy/docker-compose.yml ps
docker compose -f deploy/docker-compose.yml logs -f --tail=100 web
```

### 4.2 systemd（裸机备选）

```ini
[Unit]
Description=Harness Web BFF
After=network.target

[Service]
Type=simple
User=harness
WorkingDirectory=/opt/harness
EnvironmentFile=/etc/harness/web.env
ExecStart=/usr/bin/node /opt/harness/server/dist/server.js
Restart=on-failure
RestartSec=3
KillSignal=SIGTERM
TimeoutStopSec=20

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now harness-web
sudo systemctl status harness-web
sudo journalctl -u harness-web -f
```

### 4.3 本地开发联调

```bash
# 终端 1：启动 BFF（开发模式 + fake Provider）
pnpm --filter @harness/web-server exec tsx src/server.ts   # 或 node server/dist/server.js
# 终端 2：启动 Vite（/api 代理到 127.0.0.1:8787）
pnpm --filter @harness/web-client dev
```

### 4.4 健康检查

```bash
curl -fsS http://127.0.0.1:8787/api/health
curl -fsS http://127.0.0.1:8787/api/ready
curl -sS -H "Authorization: Bearer $WEB_METRICS_TOKEN" http://127.0.0.1:8787/api/metrics | head
```

- `/api/health` 仅表示进程存活；`/api/ready` 返回 `{"status":"ready","checks":{"config":true,"storage":true,"shuttingDown":false}}`，非就绪返回 `503 NOT_READY`。容器 `HEALTHCHECK` 与编排就绪探针应使用 `/api/ready`。
- `/api/metrics` 未配置 `WEB_METRICS_TOKEN` 时只允许回环来源访问，非回环返回 `404`（不暴露端点存在性）。

### 4.5 优雅停止

向主进程发送 `SIGTERM`（`docker compose stop` 默认发送 `SIGTERM`）：

1. 服务停止接收新请求并进入 `shuttingDown`，`/api/ready` 返回 503；
2. 在途运行收到 `SHUTTING_DOWN` 流错误并结束，等待时间不超过 `WEB_SHUTDOWN_DRAIN_MS`；
3. 关闭所有会话运行时与 MCP 子进程，关闭 HTTP 服务器并退出，退出码为 0。

`docker-compose.yml` 已设置 `stop_grace_period: 15s`（大于默认 drain 8s）。如需强制终止可 `docker compose kill`，但会丢失在途响应。

## 5. 反向代理与 TLS

`deploy/nginx.conf` 是可直接改用的模板，关键要求：

- 代理到 `127.0.0.1:8787` 并传递 `Host`、`X-Real-IP`、`X-Forwarded-For`、`X-Forwarded-Proto`；
- `location /api/` 必须设置 `proxy_buffering off`、`proxy_cache off`、`gzip off`、`proxy_http_version 1.1`、`proxy_set_header Connection ""`、`proxy_read_timeout 3600s`，避免 SSE 被缓冲或超时断开；
- TLS 仅启用现代协议，开启 HSTS；
- 应用自身已输出 CSP、`X-Content-Type-Options`、`Referrer-Policy`、`Permissions-Policy`、`X-Frame-Options`，不要在反代重复添加冲突值；
- `proxy` 认证模式下反代必须清除客户端传入的用户头并注入可信身份头，例如：
  ```nginx
  proxy_set_header X-Forwarded-User "";
  # 按实际 SSO 模块结果注入
  ```
  同时 `WEB_AUTH_MODE=proxy`、`WEB_TRUST_PROXY=true`、`WEB_TRUSTED_PROXY_IPS=<反代 IP>`。

证书续期示例（ACME 客户端签发后）：

```bash
sudo certbot renew --deploy-hook "nginx -t && systemctl reload nginx"
# 或使用内部证书流程后：
sudo nginx -t && sudo systemctl reload nginx
```

续期后复验：`echo | openssl s_client -connect <域名>:443 -servername <域名> 2>/dev/null | openssl x509 -noout -dates`。

## 6. 日志、指标与巡检

### 6.1 日志

- 输出为单行 JSON 到 stdout/stderr，字段已清洗：字符串截断、敏感键剔除；不会输出 Cookie、Authorization、密码、密钥或完整用户输入。
- 常用事件：`http.request`（含 `requestId`、`userId`、`sessionId`、`route`、`status`、`durationMs`）、`run.start`、`run.end`（含 `runId`、`reason`、`cancelled`）、`tool.call`、`server.shutdown.start`、`server.shutdown.complete`（含 `timedOut`）。
- Docker 日志查看：`docker compose -f deploy/docker-compose.yml logs --since 30m web`；systemd 日志：`journalctl -u harness-web --since "30 min ago"`。
- 一次运行串联示例：
  ```bash
  docker compose -f deploy/docker-compose.yml logs web | jq -c 'select(.runId=="<runId>" or .requestId=="<requestId>")'
  ```
- 日志轮转由宿主 Docker 的 `log-driver`/`log-opts` 或 journald 负责，建议单文件 100MB、保留 5 个。

### 6.2 指标与告警建议

| 指标 | 类型 | 用途 |
| --- | --- | --- |
| `http_requests_total{method,route,status}` | counter | QPS、5xx 比例、路由错误 |
| `sse_active_connections` | gauge | 当前 SSE 连接数 |
| `runs_started_total` | counter | 累计开始运行数 |
| `runs_finished_total{reason}` | counter | `completed` / `max_steps` / `error` / `cancelled` 完成分布 |
| `active_sessions` | gauge | 活跃会话运行时数量，接近 `WEB_MAX_ACTIVE_SESSIONS` 关注容量 |
| `session_evictions_total` | counter | 空闲/TTL/容量回收次数 |
| `provider_errors_total{status}` | counter | 上游模型错误状态分布 |
| `process_resident_memory_bytes` | gauge | 进程 RSS，用于容量与内存趋势观察 |

告警参考：

- `sum(rate(http_requests_total{status=~"5.."}[5m])) / sum(rate(http_requests_total[5m])) > 0.01` 持续 5 分钟；
- `active_sessions / 50 > 0.85`（按实际 `WEB_MAX_ACTIVE_SESSIONS` 调整）；
- `increase(provider_errors_total[10m]) > 5`；
- 进程 RSS 连续 30 分钟上升且无回落，排查会话泄漏或并发容量。

采样抓取（Prometheus 需能访问回环或配置 Token）：

```bash
curl -fsS -H "Authorization: Bearer $WEB_METRICS_TOKEN" http://127.0.0.1:8787/api/metrics
```

## 7. 备份与恢复

### 7.1 备份对象与频率

- **必须备份**：`WEB_SESSION_ROOT`（会话 JSONL 与 `.trash`）、`WEB_WORKSPACE_ROOT`（用户工作区文件）、`/etc/harness/harness.yaml` 与 `/etc/harness/users.json`。
- **不要与数据混放**：`/etc/harness/web.env` 与 `HARNESS_API_KEY` 属于密钥，纳入密钥管理系统备份，不写入普通数据备份包。
- **频率**：每日全量 + 变更前手动备份；保留策略建议 7 日热备 + 4 周冷备；定期抽样校验归档可解压。

### 7.2 备份命令（在途停止或文件系统快照下执行）

```bash
STAMP=$(date +%Y%m%d-%H%M%S)
sudo tar -C /var/lib/harness -czf /var/backups/harness-$STAMP.tgz sessions workspaces
sudo tar -C /etc -czf /var/backups/harness-config-$STAMP.tgz harness/harness.yaml harness/users.json
sha256sum /var/backups/harness-$STAMP.tgz /var/backups/harness-config-$STAMP.tgz > /var/backups/harness-$STAMP.sha256
```

如果必须在线备份：先 `docker compose stop web`（或 `systemctl stop harness-web`）保证 JSONL 不写入一半，再打包，然后启动。也可对持久卷做存储层快照，但恢复时需保证 sessions 与 workspaces 同一快照点。

### 7.3 恢复步骤

```bash
# 1. 停止服务，保留当前目录用于排查
docker compose -f deploy/docker-compose.yml stop web
sudo mv /var/lib/harness /var/lib/harness.before-restore-$(date +%s)
sudo mkdir -p /var/lib/harness
sudo tar -C /var/lib/harness -xzf /var/backups/harness-<STAMP>.tgz
sudo chown -R 1000:1000 /var/lib/harness
sudo chmod 700 /var/lib/harness/sessions /var/lib/harness/workspaces

# 2. 恢复配置（如需）
sudo tar -C /etc -xzf /var/backups/harness-config-<STAMP>.tgz
sudo chmod 600 /etc/harness/users.json

# 3. 启动并验收
docker compose -f deploy/docker-compose.yml up -d
curl -fsS http://127.0.0.1:8787/api/ready
```

验收：浏览器登录后会话列表与历史消息与备份前一致；抽查工作区文件存在且属主正确；查看日志无启动错误。本地演练脚本与结果见本手册第 10 节与验收报告。

## 8. 升级与回滚

### 8.1 升级

```bash
cd /opt/harness
# 1. 备份数据与配置
STAMP=$(date +%Y%m%d-%H%M%S)
sudo tar -C /var/lib/harness -czf /var/backups/harness-pre-upgrade-$STAMP.tgz sessions workspaces

# 2. 拉取/构建新版本并标记镜像
git fetch origin && git checkout feature/web-ui-bff-spa && git pull --ff-only
docker build -f deploy/Dockerfile -t harness-web:<new-tag> .
docker compose -f deploy/docker-compose.yml up -d --no-build
# 若使用镜像仓库：更新 compose 中 image，再 docker compose up -d

# 3. 冒烟验收
curl -fsS http://127.0.0.1:8787/api/ready
curl -sS -o /dev/null -w '%{http_code}\n' https://<域名>/api/health
```

升级检查项：登录、创建会话、普通对话、`[tool]`/工具调用、历史回放、取消、查看日志与指标。

### 8.2 回滚

本版本会话 JSONL 格式与核心运行时保持一致、无破坏性迁移；回滚只需切回上一镜像/构建并保留数据目录：

```bash
cd /opt/harness
# 方式 A：使用已保留的上一版本镜像
docker tag harness-web:<previous-tag> harness-web:current
docker compose -f deploy/docker-compose.yml up -d --no-build

# 方式 B：git 回到上一提交重新构建
git checkout <previous-commit>
docker build -f deploy/Dockerfile -t harness-web:rollback .
docker compose -f deploy/docker-compose.yml up -d --no-build

# 验证
curl -fsS http://127.0.0.1:8787/api/ready
curl -sS http://127.0.0.1:8787/api/health
```

回滚验收：登录正常；回滚前产生的会话仍可在列表看到并可回放历史；新运行可正常发起。若配置也发生不兼容变更，用第 7.3 节恢复配置包。回滚后不要把新版本写入的会话目录与旧快照混用，优先基于恢复点核对。

## 9. 故障处理入口

| 现象 | 排查入口 | 处理 |
| --- | --- | --- |
| 启动失败 | 日志首条错误 / `docker compose logs web` | 核对 `WEB_AUTH_SECRET` ≥32 字节、生产 `WEB_STATIC_DIR/index.html` 存在、`users.json` 权限 `600`、未设置 `HARNESS_CONFIG`/`HARNESS_TRUST_PROJECT`、未启用 fake provider |
| 登录总是 401/429 | 检查 `users.json` 哈希前缀 `scrypt$16384$8$1$`；查看登录限流窗口 | 用 `hash-password` 重新生成哈希；等待窗口或重启释放内存限流（限流为进程内存态） |
| 403 `CSRF_INVALID` / `ORIGIN_INVALID` | 浏览器是否携带 `X-CSRF-Token` 与正确 `Origin`；`WEB_TRUST_PROXY`、`Host`/`X-Forwarded-*` | 确认同源访问；反代正确传递 Host 与协议；跨域场景不在支持范围 |
| SSE 卡住不流式 | nginx 是否关闭缓冲；`X-Accel-Buffering` 是否被覆盖；网络面板是否收到 `: ping` | 应用 `deploy/nginx.conf` 中 `/api/` 缓冲关闭配置并 reload nginx |
| 429 频繁 | 指标 `http_requests_total{status="429"}`；用户操作频率 | 按容量调整 `WEB_RATE_LIMIT_*`，或让用户等待窗口结束 |
| 503 `SESSION_CAPACITY` | `active_sessions` 是否接近上限；是否有长运行/空闲会话 | 等待空闲 TTL 回收，或评估调大 `WEB_MAX_ACTIVE_SESSIONS` 并扩容内存 |
| 上游模型错误 | `provider_errors_total{status}` 与 `run_error` 流事件 | 检查 `HARNESS_API_KEY` 与上游可用性；错误已按契约脱敏 |
| 流中断/重启后历史缺失 | 会话目录是否被误删/权限错误；备份包是否完整 | 用第 7.3 节恢复；检查 `WEB_SESSION_ROOT` 属主 |
| 健康检查失败 | `/api/ready` 的 `checks` 字段与启动日志 | 修复配置/目录可写性/关闭状态后重启 |

## 10. 交接演练记录

演练时间：2026-12-26；环境：macOS（Node 24.12.0，pnpm 12.30.1；本机未安装 Docker、nginx 与 GitHub CLI）。

| 演练项 | 方法 | 结果 |
| --- | --- | --- |
| 本地等价部署启动 | 构建后直接以 `server/dist/server.js` 托管 `web/dist`，开发假 Provider 与本地 `users.json` | 通过：`/api/health` 200、`/api/ready` 200、静态页与 API 正常 |
| SSE 心跳与增量写出 | 本机设 `WEB_HEARTBEAT_MS=1000` 运行 `[slow]`（生产默认 10000ms，单测用 50ms 覆盖），`curl -N` 抓取分帧 | 通过：`run_start`/`text_delta`/`run_end` 实时到达，流内出现 2 次 `: ping` 注释且不影响 `seq` |
| 日志与指标串联 | 同一运行按 `requestId`/`runId`/`sessionId` 过滤 JSON 日志并抓取 `/api/metrics` | 通过：`run.start`、`http.request`、`run.end` 同 `requestId` 与 `runId` 串联；指标计数与完成原因正确 |
| 优雅关闭 | 向服务发送 `SIGTERM` | 通过：退出码 0，日志出现 `server.shutdown.start` 与 `server.shutdown.complete`（`timedOut:false`），无残留进程 |
| 备份与恢复 | 运行 `node scripts/backup-restore-drill.mjs`：创建会话运行→停止→`tar` 备份→删除数据目录→恢复→重启对比 | 通过：会话列表与消息完全一致，工作区文件恢复，`backupBytes=1036` |
| 回滚兼容 | 见上：恢复后重启（等价切换上一版本后使用同一数据目录） | 通过：登录成功，历史消息可读（`messagesRestored=2`） |
| Docker 镜像与 Compose | 本机无 Docker 守护进程，未执行 `docker build` / `compose up` | 未在本机执行：交付 `deploy/Dockerfile`、`deploy/docker-compose.yml` 与示例文件，需在预发环境按第 4.1 节复核 |
| nginx 反向代理 SSE | 本机无 nginx，未执行真实反代链路 | 未在本机执行：交付 `deploy/nginx.conf`，以直连分帧与 Playwright 真实浏览器覆盖协议与流式行为，需在预发环境复核 nginx 配置 |

## 11. 联系人

| 角色 | 职责 | 联系方式 |
| --- | --- | --- |
| 值班研发（Web 接入层） | 启动/回滚/故障定位 | 待团队填写值班群与电话 |
| 平台/运维 | 主机、Docker、nginx、证书与备份主机 | 待团队填写值班群与工单入口 |
| 安全负责人 | 用户文件、密钥轮换、安全事件 | 待团队填写安全事件通道 |

交接注意：值班交接时确认 `/api/ready` 正常、最近日志无 5xx 激增、最近一次备份时间与校验和已归档。
