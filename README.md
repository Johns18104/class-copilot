# Class Copilot · 班级工作台

> 把班级事务搬到网页上，让 AI 助手在本机微信 / 邮件里真的执行。

一个给班长（以及辅导员、班委）用的班级事务工作台：网页应用负责沉淀数据（名单、收集任务、提交记录、通知回执），本机跑的 WorkBuddy 负责在微信桌面端、邮箱里真正把通知发出去。
**发送决定永远由真人点确认**，AI 只负责跑腿。

- 零第三方依赖：Node 22+ 内置的 `node:sqlite`、`node:crypto`、`node:http` 直接用，`git clone` 完不用 `npm install`，也无需联网下载包。
- 原生前端、无构建：打开源码就能读，改完刷新就生效。
- 多班级空间：一份部署可以服务多个班级，每个班有独立的名单、管理员、数据。
- 安全默认：管理员是账号（密码 scrypt 哈希 + 会话 token），同学端免登录；登录限流、审计日志、改密踢下线、同源校验、严格 CSP。

## 现在做到哪了（v0.2.0 · M1 底座 + M2 文档收集）

| 里程碑 | 内容 | 状态 |
|---|---|---|
| **M1** | 初始化向导、管理员账号体系、多班级、班级名单、操作日志、工作台外壳 | ✅ 已完成 |
| **M2** | 文档在线收集：多任务、同学免登录选名字上传/撤回、谁没交看板、单文件下载、ZIP 导出、关闭/置顶 | ✅ 已完成 |
| **M3** | WorkBuddy 联动：深链一键唤醒 → 本地桥 → 微信发送 + AI 邮箱（Agent Mail）发送 skill（Windows + macOS） | ⏳ 计划中 |
| **M4** | 纸质看板、邮件通知、匿名树洞、名单核查、云托管适配器、`?demo=1` 演示模式 | ⏳ 计划中 |

## 快速开始

要求：**Node.js >= 22.13**（推荐 Node 24 LTS）。

```bash
git clone <这个仓库的地址> class-copilot
cd class-copilot
node server.js        # 或 npm start
```

打开 http://127.0.0.1:3700 ，会进入**首次初始化向导**：

1. 填学校 / 学院 / 年级 / 班级名称 / 学期
2. 设定主管理员账号与密码（密码至少 8 位，含字母、数字、符号中的两种）
3. 粘贴班级名单（每行一人，`学号 姓名 邮箱 手机` 或只写 `姓名`，可先跳过）

提交后自动登录并锁定向导（想重新初始化：删掉 `data/` 目录即可）。

初始化完成后就能用「文档收集」：

- **管理员**：左侧「文档收集」→ 顶部有「同学入口链接」，复制发到班级群；点「新建任务」设置名称、说明、截止时间、允许的文件类型（文档 / 表格 / 演示 / 图片 / 压缩包）和单文件大小上限。任务详情页能看到应交、已交、未交名单，可单独下载文件、删除误交文件、打包导出 ZIP、关闭或置顶任务。
- **同学**：打开入口链接 → 选自己的名字（不用注册登录）→ 在任务卡片里点「选择文件上传」，可传多个、可撤回重传，任务关闭后不能再改。

### Docker

```bash
docker compose up -d --build
# 打开 http://127.0.0.1:3700
```

### 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `PORT` | `3700` | 监听端口 |
| `HOST` | `127.0.0.1` | 监听地址；局域网/容器访问设为 `0.0.0.0` |
| `DATA_DIR` | `./data` | SQLite 数据库与上传文件（`uploads/`）的存放目录 |
| `TRUST_PROXY` | `0` | 部署在反向代理后设为 `1`（用于读取客户端 IP、识别 https） |
| `COOKIE_SECURE` | `0` | 强制会话 cookie 只走 HTTPS |

## 目录结构

```
class-copilot/
├── server.js               入口别名（等价于 server/index.js）
├── server/                 零依赖后端（Node 原生 http + sqlite）
│   ├── index.js            静态文件 + 路由入口
│   ├── api.js              接口处理与校验
│   ├── store.js            数据访问层（Repository，可替换适配器）
│   ├── db.js / schema.sql  SQLite 连接与表结构
│   ├── security.js         scrypt 密码哈希、会话 token
│   ├── ratelimit.js        登录失败限流
│   ├── roster.js           名单文本解析
│   ├── zip.js              零依赖 ZIP 打包（STORE + UTF-8 文件名）
│   └── config.js           环境变量
├── web/                    原生前端（ES Modules，无构建）
│   ├── index.html
│   ├── styles.css          自适应亮/暗色
│   └── js/
│       ├── main.js         极简路由（hash）
│       ├── api.js          fetch 封装
│       ├── ui.js           h() 极简 DOM 工具
│       └── views/          setup / login / shell / collect（管理员）/ student（同学入口）
├── docs/
│   └── architecture.md     架构、数据模型、权限模型、WorkBuddy 联动方案
├── scripts/                私有迁移脚本等（不进仓库）
├── Dockerfile
└── docker-compose.yml
```

## 安全设计

- **密码**：`scrypt`（N=16384, r=8, p=1，随机盐）哈希后存库，格式自描述，支持平滑升级；不存明文、不进日志。
- **会话**：登录后签发 32 字节随机 token，只在 HttpOnly + SameSite=Lax 的 cookie 里；数据库只存 token 的 SHA-256。改密码会清空该账号所有会话。
- **限流**：同一账号 15 分钟内失败 5 次 → 锁 10 分钟；同一 IP 失败 30 次 → 锁 10 分钟。
- **CSRF**：状态变更接口校验 `Origin` 与 `Sec-Fetch-Site` 只能同源，配合 SameSite cookie。
- **账号枚举**：账号不存在时也执行一次 scrypt，避免靠响应时间判断账号是否存在；登录失败统一提示「账号或密码不正确」。
- **响应头**：严格 CSP（`default-src 'self'`）、`nosniff`、`X-Frame-Options: SAMEORIGIN`、`Referrer-Policy: same-origin`。
- **初始化锁定**：系统里存在班级后，`POST /api/setup` 一律 409，无法被二次初始化。
- **审计**：初始化、登录、改密、导名单都会写入 `audit_log`，谁在什么时间做了什么一目了然。
- **前端零 innerHTML**：所有文本走 `textContent`，天然防 XSS。
- **同学入口**：班级入口带 12 位随机 `public_id`（相当于发到群里才进得来的邀请码，不是强安全边界）；选名后签发 HMAC 签名、HttpOnly 的 `cc_stu` cookie，30 天有效，每次请求回查名册。「选名字免登录」防误交不防冒名。
- **上传安全**：只接受扩展名白名单内的文件（不含 html/svg/js 等可执行内容）；磁盘文件名用随机串，永不采用用户文件名；按任务上限流式限长（超限 413）；下载一律 `application/octet-stream` + `attachment` + `nosniff`，浏览器不会渲染上传内容；同学只能看/删自己的文件，越权一律 404。

## 通知怎么发出去（微信 / 邮件）

应用本身**不保存任何发信账号、授权码或第三方密钥**。所有对外发送都走同一个模式：

1. 页面把要发的邮件 / 微信提醒写成待发队列（outbox），并弹出确认框（发给谁、原文、消耗多少配额）；
2. **用户点确认** = 真人决定；
3. 本机 WorkBuddy 领取任务，调对应通道执行：桌面微信（`wechat-send` skill）或 **WorkBuddy AI 邮箱**（`mail-send` skill，连接器 Agent Mail，地址形如 `xxxx@agent.qq.com`）；
4. 执行结果（成功 / 失败 / 时间）写回 outbox，页面显示回执。

关于 AI 邮箱要知道的：每天 50 封发送配额、单封附件 ≤ 20MB、发件地址是随机串（收件人可能觉得陌生）。
所以全班逐人发一轮（35 封）基本占满一天配额，模块支持「只给未确认的人补发」；普通通知可改用一封 BCC 群发。
批量发送采用「**先发 1 封试水、确认无误再放行剩余**」：WorkBuddy 先发第一封给你看实际效果，你点头后才发其余。
没有 WorkBuddy 的部署者，可自行接自定义 SMTP 作为降级通道（默认关闭，不配置就不出现）。详见 [docs/architecture.md](docs/architecture.md)。

## 许可

[MIT](./LICENSE) © 2026 焦森（上海工程技术大学）
