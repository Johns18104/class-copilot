# Class Copilot · 班级工作台

**把班级事务搬到网页上，让 AI 助手在本机微信 / 邮件里真正执行。**

一个给班长（以及辅导员、班委）用的班级事务工作台：网页应用负责沉淀数据（名单、收集任务、提交记录、通知回执），本机 WorkBuddy 负责在微信桌面端、邮箱里真正把通知发出去。**发送决定永远由真人点确认**，AI 只负责跑腿。

作者：**焦森**（上海工程技术大学 电子电气工程学院） · 许可：[MIT](./LICENSE) · 运行环境：**Node.js >= 22.13** · **零第三方依赖**

---

## 为什么做这个

班级里的事，大多长这样：收一个 PDF 要翻群聊数谁没交；纸质材料收齐了要靠班委在纸质名单上打勾；核对 35 个人的手机号、宿舍、银行卡号，用接龙接出来一团糟；催人只能在群里一条条 @。

这些事单独用一个在线表格也能凑合，但它们之间共享同一份**名单**，也共享同一套**动作**：把状态记下来、把没做的人找出来、把话发出去。

Class Copilot 就是按这个思路重写的：

- 一个班级 = 一份名单 + 若干个任务（文档收集 / 纸质材料 / 邮件确认 / 名单核查 / 匿名树洞），数据落在本机一个 SQLite 文件里；
- 提醒、群发这类对外动作，不直接塞进网页服务，而是生成一条「通知任务」，由本机 WorkBuddy 在微信 / 邮箱里执行并把回执写回来——真人确认在前，AI 跑腿在后。

## 功能一览

| 模块 | 能做什么 | 详细说明 |
|---|---|---|
| **班级与账号** | 多班级空间（一份部署服务多个班）、管理员账号（scrypt 哈希 + 会话）、同学端免登录、操作日志 | [使用指南](docs/guide.md#快速开始) |
| **文档在线收集** | 多任务、同学选名字上传 / 撤回、谁没交看板、单文件下载、ZIP 导出、关闭 / 置顶、自动截止 | [使用指南](docs/guide.md#文档在线收集) |
| **纸质材料收发统计** | 线下收表 / 发材料按人头点状态：收集 / 发放 / 其他三种任务、自定义状态标签、班委免登录看板（多人同时点、自动同步）、一键催办 | [使用指南](docs/guide.md#纸质材料收发统计) |
| **邮件通知** | 逐人一封普通通知；信息确认（专属核对链接 + 字段防呆 + 免登录反馈页 + 汇总 / CSV）；直连 SMTP 多账号轮发或自动回落 WorkBuddy AI 邮箱 | [使用指南](docs/guide.md#邮件通知) |
| **匿名树洞** | 免登录匿名投递、随机「形容词+水果」昵称、可选上班级墙、新留言邮件提醒、管理端未读 / 备注 / 导出 | [使用指南](docs/guide.md#匿名树洞) |
| **名单核查** | 把截图 / 文本 / Excel 里的人名与名单比对，谁还没交一眼看到；重名按学号确认；导出老师表格（状态反填 + 未匹配标黄） | [使用指南](docs/guide.md#名单核查) |
| **WorkBuddy 联动** | 一键提醒未交：页面确认 → 深链唤醒本机 WorkBuddy → 微信电脑版逐人真实 @ → 回执写回；含配套技能 `skills/class-copilot-notify` | [使用指南](docs/guide.md#一键提醒未交workbuddy-发微信) |
| **本机智能体（MCP）** | 一条命令把班级数据接给本机 WorkBuddy：对话查任务进度、未交名单、未读树洞、名单核查（只读，不含邮箱手机；数据不出本机） | [智能体接入](docs/agent.md) |
| **只读演示模式** | `/?demo=1` 内置虚构示范班，独立内存库，写操作界面隐藏且后端 403，不碰真实数据 | [使用指南](docs/guide.md#只读演示模式) |

## 在线演示

不用装、不用初始化，启动后打开 **`http://127.0.0.1:3700/?demo=1`** 就能只读浏览一整套虚构示范班：12 人名单、3 个文档收集任务（示例文件可下载）、3 个纸质材料任务、1 个信息确认、3 条邮件发送记录、6 条树洞来信、2 个核对任务、14 条操作日志。

演示数据全部在进程内存里（独立内存数据库 + 内存文件存储），与磁盘上的真实数据完全隔离；演示管理员只读，后端对所有非 GET/HEAD 请求返回 403。访问 `/?demo=0` 或点侧栏「退出演示」回到真实实例。

## 快速开始

```bash
git clone https://github.com/Johns18104/class-copilot.git class-copilot
cd class-copilot
node server.js        # 或 npm start
```

打开 http://127.0.0.1:3700 ，按**首次初始化向导**填学校 / 学院 / 年级 / 班级 / 学期，设定主管理员账号与密码，粘贴班级名单（每行一人，`学号 姓名 邮箱 手机` 或只写 `姓名`，可先跳过）。提交后自动登录并锁定向导（想重新初始化：删掉 `data/` 目录）。

**上手第一件事**：进「文档收集」→ 复制同学入口链接发到班级群 → 建一个收集任务。同学免登录、选名字就能传。

## 部署

同一份代码既能在本机跑，也能直接放到云主机 / 容器：

- **Docker**：`cp .env.example .env && docker compose up -d --build`。容器非 root 运行、内置健康检查、命名卷持久化。
- **HTTPS 反向代理**：设 `TRUST_PROXY=1`、`COOKIE_SECURE=1`、`APP_URL=https://你的域名`，前面挂 Caddy / Nginx。Nginx 示例配置见 [部署指南](docs/deploy.md#https-反向代理)。
- **上传文件换对象存储**（可选）：设 `S3_ENDPOINT` 等变量后改存 S3 兼容对象存储（腾讯云 COS / 阿里云 OSS / MinIO / AWS S3），零依赖 SigV4 签名，数据库仍是本地 SQLite。
- **备份**：备份 `DATA_DIR`（`class-copilot.db` + `uploads/`）即可。

完整步骤、环境变量表、对象存储字段说明见 [部署指南](docs/deploy.md)。

## 技术特点

- **零第三方依赖**：只用 Node 22+ 内置的 `node:http`、`node:sqlite`、`node:crypto`；`git clone` 完不用 `npm install`，无需联网下载包。SMTP 客户端、ZIP、XLSX 解析 / 生成、S3 SigV4 签名都是仓库内的几百行原生实现。
- **原生前端、无构建**：纯 ES Modules，打开源码就能读，改完刷新就生效。
- **本地优先**：数据在你的机器上（一个 SQLite 文件 + 上传目录），不依赖任何 SaaS；要不要上云、上不上对象存储由你决定。
- **真人确认，AI 执行**：所有外发动作都先由人点确认；WorkBuddy 只按令牌拉取任务、执行、写回回执，看不到其他数据。
- **多班级空间**：一份部署可以服务多个班级，每个班有独立的名单、管理员、数据。
- **安全默认**：管理员是账号（scrypt 密码哈希 + 会话 token），同学端免登录；登录限流、审计日志、改密踢下线、同源校验、严格 CSP。

## 安全与隐私

- **密码**：`scrypt` 哈希后存库（随机盐、自描述格式）；不存明文、不进日志。
- **会话**：32 字节随机 token 只放在 HttpOnly + SameSite=Lax 的 cookie 里，库里只存 SHA-256；改密码清空该账号所有会话。
- **限流与防枚举**：同一账号 15 分钟失败 5 次锁 10 分钟；同一 IP 失败 30 次锁 10 分钟；账号不存在也跑一次 scrypt，统一提示「账号或密码不正确」。
- **CSRF / 响应头**：状态变更接口校验同源；严格 CSP（`default-src 'self'`）、`nosniff`、`X-Frame-Options`、`Referrer-Policy`。前端零 `innerHTML`，文本全走 `textContent`。
- **上传安全**：扩展名白名单、磁盘文件名为随机串、流式限长、下载一律 `attachment` + `nosniff`；同学只能看 / 删自己的文件。
- **凭据不落日志**：SMTP 授权码、识图 API Key、S3 密钥只存在本机配置 / 数据库，接口只回「是否已配置」，不回显、不进审计；`/api/health` 只返回 `{ok, version, storage}`。
- **同学端免登录**：班级入口带 12 位随机 `public_id`（相当于发到群里才进得来的邀请码，**防误交不防冒名**），选名后签发 HMAC 签名的 HttpOnly cookie。
- **通知令牌**：每条通知 44 位随机令牌，Worker 只能读写这一条通知；回执只能写一次，已取消返回 410。
- **演示隔离**：演示数据只在进程内存里，演示会话固定 `demo` 管理员，不读真实 cookie，后端拒绝一切非 GET / HEAD。

更细的凭据存放位置与校验逻辑见 [架构说明](docs/architecture.md)。

## 目录结构

```
class-copilot/
├── server.js               入口别名（等价于 server/index.js）
├── server/                 零依赖后端（Node 原生 http + sqlite + crypto）
│   ├── index.js            静态文件 + 路由入口（含 /?demo=1 演示分流）
│   ├── api.js              接口处理与校验
│   ├── store.js            数据访问层（Repository）
│   ├── db.js / schema.sql  SQLite 连接与表结构
│   ├── security.js / ratelimit.js  scrypt 哈希、会话、限流
│   ├── storage.js          上传文件存储：本地磁盘 / S3 兼容对象存储
│   ├── demo.js             只读演示模式（内存库 + 内存存储的虚构示范班）
│   ├── smtp.js / mailer.js / mail-routes.js   邮件通知
│   ├── treehole.js / treehole-routes.js       匿名树洞
│   ├── namecheck.js / namecheck-routes.js / xlsx.js  名单核查与表格读写
│   ├── material.js        纸质材料收发统计
│   └── config.js           环境变量
├── web/                    原生前端（ES Modules，无构建）
│   ├── index.html / styles.css（自适应亮/暗色）
│   └── js/                 路由、ui 工具、views/ 各页面
├── skills/class-copilot-notify/   WorkBuddy 执行技能（微信 / 邮箱通道规则）
├── docs/                   使用指南 / 部署指南 / 架构说明
├── scripts/uploads-to-s3.mjs     本地历史文件补传对象存储（可选）
├── Dockerfile / docker-compose.yml / .env.example
└── LICENSE (MIT)
```

## 文档

- [使用指南](docs/guide.md) — 每个模块怎么用：文档收集、纸质材料、邮件通知、匿名树洞、名单核查、演示模式
- [部署指南](docs/deploy.md) — 本机 / Docker / HTTPS 反向代理 / 对象存储 / 环境变量 / 备份
- [架构说明](docs/architecture.md) — 架构、数据模型、权限模型、WorkBuddy 联动设计

## 已知限制

- **WorkBuddy 联动依赖本机 WorkBuddy 应用**（深链 `workbuddy://task` + 技能执行）；没装时邮件通知仍可用（直连 SMTP），文档收集、纸质材料、树洞、名单核查的网页功能也都可用。
- **演示模式只读**，不能上传、不能改数据；演示数据在内存里，重启即重置。
- **单实例 SQLite**：适合一个班级或一个学院的规模，不面向高并发多节点部署。
- **免登录入口是邀请码级别**：同学端 / 班委端靠随机 `public_id` 和「选名字」认人，防误操作，不防有心的冒名。
- **名单核查的截图识别**有两条路：自己配一个 OpenAI 兼容的视觉模型 API，或点「复制 WorkBuddy 识图提示词」把截图交给本机 WorkBuddy 识别（不需要 API）。

## 开发

```bash
node --disable-warning=ExperimentalWarning --watch server/index.js   # npm run dev
```

改完前端刷新页面即可；后端无构建步骤。数据目录默认 `./data`，可通过 `DATA_DIR` 指定。演示模式（`/?demo=1`）适合改完立即看效果。

## 许可

[MIT](./LICENSE) © 2026 焦森（上海工程技术大学 电子电气工程学院）
