# 部署指南

同一份代码既能在本机跑，也能直接放到云主机 / 容器里用；上传文件默认存本地磁盘，也可以一键切到 S3 兼容对象存储。数据层（SQLite，`DATA_DIR/class-copilot.db`）与文件层（`server/storage.js`）分开，切存储不用改数据库、不用迁数据。

## 目录

- [本机运行](#本机运行)
- [Docker Compose](#docker-compose)
- [HTTPS 反向代理](#https-反向代理)
- [上传文件切到对象存储](#上传文件切到对象存储)
- [环境变量](#环境变量)
- [备份与恢复](#备份与恢复)

---

## 本机运行

```bash
node server.js        # 或 npm start
```

数据在 `./data`；收到 `SIGTERM` / `Ctrl+C` 时会先关闭监听和数据库再退出。要求 **Node.js >= 22.13**（推荐 Node 24 LTS），零第三方依赖，不需要 `npm install`。

---

## Docker Compose

```bash
cp .env.example .env        # 按需填写域名 / 对象存储，不填也能跑
docker compose up -d --build
curl http://127.0.0.1:3700/api/health   # {"ok":true,"version":"x.y.z","storage":"local"}
```

- 容器内以非 root 用户（`node`）运行；内置健康检查每 30 秒访问 `/api/health`；数据库与上传文件放在命名卷 `cc-data`，重建容器不丢。
- 想改用宿主机目录挂载，把 `docker-compose.yml` 里的 `cc-data:/data` 换成 `./data:/data`，并确保 `./data` 对容器里的 node 用户（uid 1000）可写：`mkdir -p data && sudo chown -R 1000:1000 data`。
- 健康检查打 `GET /api/health`；数据库不可用时返回 503。

---

## HTTPS 反向代理

把服务跑在 `0.0.0.0:3700`，前面挂 Caddy / Nginx 申请 HTTPS 证书，然后在 `.env` 里设：

- `TRUST_PROXY=1`：信任 `X-Forwarded-For` / `X-Forwarded-Proto`（登录限流的客户端 IP、会话 cookie 的 Secure 判断都看它）；
- `COOKIE_SECURE=1`：强制会话 cookie 只走 HTTPS；
- `APP_URL=https://你的域名`：通知 / 回执里的链接、同学入口链接都按这个地址生成（不填则按管理员打开页面时的地址）。

Nginx 最简配置（Caddy 用 `reverse_proxy 127.0.0.1:3700` 即可，Caddy 会自动申请证书并设置转发头）：

```nginx
server {
    listen 443 ssl http2;
    server_name class.example.com;
    # ssl_certificate / ssl_certificate_key 按你的证书路径填写

    client_max_body_size 105m;   # 收集任务单文件上限最高 100MB

    location / {
        proxy_pass http://127.0.0.1:3700;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $remote_addr;   # 覆盖而不是追加，防止伪造客户端 IP
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

- 保留 `Host` 头（同源校验与同学入口链接依赖它）；`X-Forwarded-For` 用 `$remote_addr` 覆盖而不是追加，避免客户端自带伪造头影响登录限流。
- 工作台不依赖会话粘滞或 WebSocket，单实例 + 反向代理即可。

---

## 上传文件切到对象存储

「文档收集」里同学上传的文件默认存在 `DATA_DIR/uploads/`。在 `.env` 配一组 S3 兼容对象存储（腾讯云 COS、阿里云 OSS、MinIO、AWS S3 均可）后改存对象存储，数据库仍是本地 SQLite 文件。

| 变量 | 默认 | 说明 |
|---|---|---|
| `S3_ENDPOINT` | 空 | 对象存储访问域名（如 `https://cos.ap-shanghai.myqcloud.com`、`http://127.0.0.1:9000`）；**留空即用本地磁盘** |
| `S3_BUCKET` | 空 | 存储桶名（COS 形如 `class-copilot-1250000000`） |
| `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY` | 空 | 访问密钥；只从环境变量读取，不写数据库、不写日志、不进审计 |
| `S3_REGION` | `us-east-1` | 地域（COS 填 `ap-shanghai` 之类，OSS 填 `cn-hangzhou` 之类，MinIO 默认即可） |
| `S3_PREFIX` | `class-copilot` | 对象键前缀 |
| `S3_PATH_STYLE` | 空 | 留空自动：IP 端点用路径风格（MinIO 等），域名端点用虚拟主机风格（COS / OSS / S3 通用）；也可填 `1` / `0` 强制指定 |
| `S3_TIMEOUT_MS` | `30000` | 单次对象存储请求超时（毫秒） |

- 配置不完整（缺桶名或密钥）时服务直接拒绝启动并指出缺哪一项，不会悄悄落回本地磁盘。
- 启动日志与 `/api/health` 只显示存储模式（`local` / `s3`），不输出端点、桶名、前缀与密钥（桶名等配置只在进程内存里用于签名，排障请核对 `.env`）。
- 对象键与本地路径一致：`<班级 id>/<随机文件名>.<扩展名>`；签名在服务端本地计算（AWS SigV4，`node:crypto`），不依赖任何第三方 SDK。
- **从本地磁盘切到对象存储**：旧文件不用搬迁也能继续下载（对象存储里没有时自动回落读取本地 `DATA_DIR/uploads/`）；想彻底搬过去，运行 `node --env-file=.env scripts/uploads-to-s3.mjs`（只补传、不删本地文件，可重复执行）。
- 下载仍由工作台鉴权后从对象存储读回再转发给浏览器，不暴露桶地址与预签名链接，鉴权规则与本地磁盘完全一致。
- 权限上只需要该桶的读 / 写 / 删对象权限（`GetObject`、`PutObject`、`DeleteObject`），不需要列桶。
- 切了对象存储后数据库仍需随 `DATA_DIR` 一起备份。

---

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `PORT` | `3700` | 监听端口 |
| `HOST` | `127.0.0.1` | 监听地址；局域网 / 容器 / 云主机设为 `0.0.0.0` |
| `DATA_DIR` | `./data` | SQLite 数据库与上传文件（`uploads/`）的存放目录 |
| `TRUST_PROXY` | `0` | 部署在可信反向代理后设为 `1`（读取 `X-Forwarded-For` 客户端 IP、识别 `X-Forwarded-Proto: https`） |
| `COOKIE_SECURE` | `0` | 强制会话 cookie 只走 HTTPS |
| `APP_URL` | 空 | 通知 / 回执里访问服务的地址（如 `https://class.example.com`）；留空则使用管理员打开页面时的地址 |
| `CC_OCR_TIMEOUT_MS` | `60000` | 名单核查「AI 识别」调用自配视觉 API 时的单张超时（毫秒） |
| `S3_ENDPOINT` 等 | 空 | 对象存储配置，见上面「上传文件切到对象存储」；全部留空用本地磁盘 |

---

## 备份与恢复

- 备份就是备份 `DATA_DIR`。停服务后复制整个目录最稳妥；也可以在线备份数据库：`sqlite3 class-copilot.db ".backup out.db"`。
- 恢复时把备份的 `class-copilot.db` 与 `uploads/`（若切了对象存储，数据库仍需随 `DATA_DIR` 一起备份）放回 `DATA_DIR`，重新启动即可。
- 演示模式（`/?demo=1`）的数据全在内存里，不写入 `DATA_DIR`，无需备份。
