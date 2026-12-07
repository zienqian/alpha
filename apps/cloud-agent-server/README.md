# Alpha Cloud Agent Server (Go Control Plane + Unified `handsd`)

Alpha Cloud Agent 的 Go 控制面与统一执行守护进程，采用 **Brain & Hands（形态 2 · 方案 ②）** 架构，完整设计见 [cloud-agent-brain-hands-design.md](../../docs/cloud-agent-brain-hands-design.md)。

- **`cmd/server`**（Go 控制面）：公网 REST/SSE 网关、JWT & API Key 鉴权、多租户隔离、设备配对与吊销、WSS 反向隧道中心 `NodeHub`、`HandsGateway`、PostgreSQL（`goose` 迁移）唯一真相源、限流与每日 Token 预算、Prometheus `/metrics`、内置演示台 `/console`。
- **`apps/cloud-brain`**（共享 Bun Brain）：同机 `127.0.0.1` 100% 复用仓库现有 `@alpha/adk`、`@alpha/provider`、`@alpha/coding-agent`（零重写 Loop）。
- **`cmd/handsd`**（~7 MB 跨平台静态单文件守护进程）：装在用户本机（Windows / macOS / Linux）作为本地工作区执行节点，或打进 `Dockerfile.hands` 作为云端兜底 Sandbox。

---

## 本地快速体验（3 步跑通全链路）

### 1. 启动共享 Bun Brain（终端 1，仓库根目录）

```powershell
# 可复制 apps/cloud-brain/config.example.yaml 为 apps/cloud-brain/config.yaml 进行本地配置
bun run --cwd apps/cloud-brain dev
# 如需指定配置文件：bun run --cwd apps/cloud-brain dev -- --config path/to/config.yaml
# 默认监听 http://127.0.0.1:8081
```

### 2. 启动 Go 控制面（终端 2）

```powershell
cd apps/cloud-agent-server
# 可复制 config.example.yaml 为 config.yaml 进行本地配置（config.yaml 已忽略提交）
go run ./cmd/server
# 如需指定配置文件：go run ./cmd/server --config path/to/config.yaml
# 默认监听 http://127.0.0.1:8080
# 打开浏览器访问内置演示台：http://127.0.0.1:8080/console
```

### 3. 启动并配对本机 `handsd` 守护进程（终端 3）

```powershell
cd apps/cloud-agent-server
go run ./cmd/handsd init --server http://127.0.0.1:8080 --workspace alpha=C:\Users\me\project\alpha
go run ./cmd/handsd pair
# 将终端输出的 8 位配对码（如 K7M2-9PXQ）填入 http://127.0.0.1:8080/console 确认绑定
go run ./cmd/handsd run
```

---

## 生产 Docker Compose 一键部署（PostgreSQL + Go Server + Bun Brain）

```bash
cd apps/cloud-agent-server
# 设置强随机密钥与模型 Key（生产 APP_ENV=production 要求密钥 >= 32 字符）
export AUTH_JWT_SECRET="replace-with-32-byte-random-jwt-secret"
export INTERNAL_TOKEN="replace-with-32-byte-random-internal-token"
export OPENAI_API_KEY="sk-..."

docker compose up -d --build
```

如需启用云端兜底 Sandbox 容器（同款 `handsd` 二进制）：

```bash
export HANDSD_DEVICE_TOKEN="dt_..."
docker compose --profile sandbox up -d --build
```

---

## 核心接口一览

| 类别 | 方法与路径 | 说明 |
| --- | --- | --- |
| 运维与控制台 | `GET /healthz` · `/readyz` · `/metrics` · `/console` | 探针、Prometheus 指标、内置 Web 演示台 |
| 认证与密钥 | `POST /api/v1/auth/{register,login}` · `GET /api/v1/auth/me` · `POST/GET/DELETE /api/v1/api-keys` | JWT + `ak_` API Key 鉴权 |
| 设备配对与隧道 | `POST /api/v1/nodes/pair/{start,approve,poll}` · `GET /api/v1/nodes/connect` (WSS) | RFC-8628 风格配对与 WSS 反向长连接 |
| 节点与工作区 | `GET /api/v1/nodes` · `DELETE /api/v1/nodes/:id` · `PATCH /api/v1/workspaces/:id` | 设备列表、一键吊销踢下线、切换 `ask`/`auto`/`full` |
| Agent 与会话 | `POST/GET/PATCH/DELETE /api/v1/agents` · `POST/GET /api/v1/sessions` · `GET /api/v1/sessions/:id/messages` | 租户隔离 CRUD 与历史消息 |
| 执行、审批与用量 | `POST /api/v1/sessions/:id/runs` · `GET /api/v1/runs/:id/events` (SSE + `Last-Event-ID`) · `POST /api/v1/runs/:id/cancel` · `GET /api/v1/runs/:id/approvals` · `POST /api/v1/runs/:id/approvals/:call_id` · `GET /api/v1/usage/summary` | 幂等异步执行、断线续传 SSE、一次性 CAS 审批与每日 Token 汇总 |
| 内部网关（`X-Internal-Token`） | `POST /internal/hands/rpc` · `POST /internal/hands/exec` | 仅供同机 `cloud-brain` 调用 |

---

## 测试与编译

```bash
cd apps/cloud-agent-server
go vet ./...
# 单元测试（无需数据库）
go test -v ./...
# 完整 PostgreSQL 集成测试（每个用例自动创建并清理独立临时 Schema，不污染 public）
TEST_DATABASE_DSN="postgres://postgres:postgres@localhost:5432/cloud_agent?sslmode=disable" go test -v ./...
make build
```
