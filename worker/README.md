# Zhi Cloudflare Worker (`worker/`)

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/qingmuhy744/zhi/tree/main/worker)

Zhi 推送服务端的 **Cloudflare Workers + D1** Serverless 实现，与 Go 版 [server/](../server/) 保持 100% Bark / FCM HTTP v1 协议兼容：

- **零第三方运行时依赖**：纯 TypeScript + 原生 Web Crypto (`crypto.subtle` RS256) 签发 Google OAuth2 JWT。
- **Cloudflare D1 持久化**：与 Go 版 SQLite 完全一致的 `devices` 表结构（见 [migrations/0001_init.sql](migrations/0001_init.sql)）。
- **完整协议对齐（含 v0.1.4 通知渠道）**：支持 `GET /`、`GET /ping`、`GET /info`、`GET /metrics`、`POST /register`、`POST /push`、`POST /:key`、`GET /:key/:body`、`GET /:key/:title/:body`、`GET /:key/:category/:title/:body`、E2EE 密文盲转发、频道广播 (`topic_` / `group_`)、`system_notify=1`（`zhi_channel_default_v4` / `zhi_channel_urgent_v4` / `zhi_group_<group>`）、`collapse_key`、`actions`、`image`、`ttl`。
- **可观测与安全**：内置 Cloudflare Workers Logs + Traces 结构化 JSON 日志（不记录正文、标题、密文和设备 Token）、64 KB 请求体上限保护、OAuth2/FCM 超时控制、可选 `METRICS_TOKEN` 鉴权。

---

## 方式一：一键部署到 Cloudflare（推荐）

点击页面顶部的 **Deploy to Cloudflare** 按钮后，Cloudflare 会自动：
1. 复制本子目录（`worker/`）并创建你的 Worker；
2. 自动创建绑定的 D1 数据库 `zhi-push-db` 并执行 `migrations/0001_init.sql`；
3. 部署完成后，在 Cloudflare Dashboard -> **Workers & Pages -> 你的 Worker -> Settings -> Variables and Secrets** 中添加 Secret：
   - 推荐直接添加 `FIREBASE_SERVICE_ACCOUNT_JSON`（值为 Firebase 控制台下载的 `firebase-service-account.json` 完整 JSON 内容）；
   - 或分别添加 `FCM_PROJECT_ID`、`FCM_CLIENT_EMAIL`、`FCM_PRIVATE_KEY`。
4. 按需在 **Settings -> Domains & Routes** 绑定自己的自定义域名（例如 `push.yourdomain.com`）。

> 未配置 Firebase 密钥时，Worker 与 Go 服务端一样自动进入 **MOCK 模式**（`/info` 显示 `fcm_configured: false`），方便先验证接口连通性。

---

## 方式二：Wrangler CLI 手动部署

先按 [docs/FIREBASE_SETUP.md](../docs/FIREBASE_SETUP.md) 准备好 `firebase-service-account.json`，然后在 `worker/` 目录执行：

```bash
cd worker
npm install

# 1. 创建 D1 数据库（若不使用自动创建，请把输出的 database_id 写入本地配置）
npx wrangler d1 create zhi-push-db

# 2. 执行远程 D1 建表迁移
npm run db:migrate:remote

# 3. 写入 Firebase Service Account Secret（支持直接重定向文件）
npx wrangler secret put FIREBASE_SERVICE_ACCOUNT_JSON < ../server/firebase-service-account.json

# 4. 部署上线
npm run deploy
```

### 多环境部署（如 `prod` + `dev` 与自定义域名）

不要直接把个人域名或真实 `database_id` 提交到开源的 `wrangler.jsonc`。可以复制 [wrangler.deploy.example.jsonc](wrangler.deploy.example.jsonc) 为被 `.gitignore` 忽略的 `wrangler.local.jsonc`：

```bash
cp wrangler.deploy.example.jsonc wrangler.local.jsonc
# 填入你的 database_id 与自定义域名后：
npm run deploy:local:dev
npm run deploy:local:prod
```

---

## 环境变量与 Secrets 说明

| 名称 | 类型 | 必填 | 说明 |
| :--- | :--- | :--- | :--- |
| `FIREBASE_SERVICE_ACCOUNT_JSON` | Secret | 推荐（与下方三项二选一） | 完整的 `firebase-service-account.json` 字符串 |
| `FCM_PROJECT_ID` | Secret | 可选 | 拆分配置模式：Firebase 项目 ID |
| `FCM_CLIENT_EMAIL` | Secret | 可选 | 拆分配置模式：Service Account 邮箱 |
| `FCM_PRIVATE_KEY` | Secret | 可选 | 拆分配置模式：PKCS#8 PEM 私钥（支持真实换行或 `\n` 转义） |
| `METRICS_TOKEN` | Secret | 可选 | 若设置，访问 `GET /metrics` 需携带 `Authorization: Bearer <token>` |

> 注意：`GET /metrics` 返回当前 Worker isolate 的内存计数器；跨全球边缘节点的全量请求统计与追踪请直接在 Cloudflare Dashboard 的 **Workers Observability (Logs & Traces)** 查看。

---

## 本地开发与测试

```bash
cd worker
npm install

# 生成最新绑定与运行时类型（修改 wrangler.jsonc 后运行）
npm run types

# 类型检查
npm run typecheck

# 运行基于真实 workerd + D1 的 Vitest 测试套件
npm test

# 启动本地开发服务（默认 MOCK 模式，或复制 .dev.vars.example 为 .dev.vars 填入真实凭证）
npm run db:migrate:local
npm run dev
```
