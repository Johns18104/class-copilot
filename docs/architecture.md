# 架构说明

Class Copilot 由三层组成，每一层都可以单独替换：

```
浏览器（web/ 原生 ES Modules，无构建）
        │  fetch /api/*  （同源 cookie 会话）
        ▼
Node 服务（server/，零 npm 依赖：node:http + node:sqlite + node:crypto）
        │  Repository 方法（store.js） + 文件存储接口（storage.js）
        ▼
数据层：SQLite（DATA_DIR/class-copilot.db） + 上传文件（本地磁盘 DATA_DIR/uploads 或 S3 兼容对象存储）
```

## 后端

| 文件 | 职责 |
|---|---|
| `server.js` | 入口别名，等价于 `server/index.js` |
| `server/index.js` | HTTP 服务：静态文件、安全响应头、`/api/*` 分发 |
| `server/api.js` | 路由处理：初始化、登录/登出、改密、总览、名单、日志；同源校验与统一错误格式 |
| `server/store.js` | 数据访问层（Repository）。路由层不直接写 SQL，换数据库只替换这一层 |
| `server/db.js` + `schema.sql` | `openDb(dataDir)` 打开磁盘 SQLite；`openMemoryDb()` 建 `:memory:` 库并套用同一份 `applySchema`（演示模式用）；按 `PRAGMA user_version` 预留升级位置 |
| `server/security.js` | scrypt 密码哈希（自描述格式）、会话 token 生成、SHA-256 |
| `server/ratelimit.js` | 内存滑动窗口限流（账号维度 + IP 维度） |
| `server/roster.js` | 把粘贴的名单文本解析成结构化行（支持空格 / 逗号 / 制表符，自动识别表头） |
| `server/material.js` | 纸质材料收发统计：三种任务类型的默认状态 / 默认键、颜色表、一键提醒分组文案生成 |
| `server/smtp.js` | 零依赖 SMTP 客户端：隐式 SSL/TLS（如 465）与 STARTTLS（如 587）、AUTH PLAIN/LOGIN、MIME 邮件构造（RFC 2047 编码的显示名与主题、base64 正文）、`RCPT` 拒收识别、`verify()` 通道检测 |
| `server/mail.js` | 邮件通知领域逻辑：粘贴表格解析（Tab / 逗号 / 全角逗号 / 两空格以上，首行表头、第一列姓名）、字段防呆规则（`text / phone / idcard / digits / number / email / select`）与 `sanitizeFields` / `validateRow`、普通通知与信息确认 / 提醒邮件模板、落款 |
| `server/mailer.js` | SMTP 发信队列：全局串行批次；普通通知（notice）全部收件人放 BCC 只发 1 封（失败按账号顺序切换重试）；信息确认 / 确认提醒逐人发送、多账号轮发（第 i 封主账号 `accounts[i % n]`，失败切其余账号重试）、长连接复用、账号失效判定、逐人结果写回；`verify()` 检测发件账号 |
| `server/mail-routes.js` | 邮件通知路由：元数据、发件账号 CRUD / 检测、发通知（普通通知 BCC 合并 1 封）、信息确认解析 / 创建 / 列表 / 详情 / 汇总 / CSV / 提醒 / 删除、发送记录 / 明细 / 补发 / 取消、同学反馈页 `GET/POST /api/fb/:token` |
| `server/treehole.js` | 匿名树洞领域逻辑：随机「形容词 + 水果」昵称（避开已用）、内容清洗（CRLF→LF、去控制字符、trim、截断到 1000 字）与校验（≥ 2 字）、旧版提醒邮件主题 / 灰底 HTML / 纯文本留痕及由留痕还原 HTML、时间格式 |
| `server/treehole-routes.js` | 匿名树洞路由：投递页信息、投递（蜜罐 + 同 IP 内存冷却 + 入库 + 审计 + 邮件提醒）、班级墙、管理端列表 / 未读摘要 / CSV / 状态与备注 / 删除 |
| `server/namecheck.js` | 名单核查领域逻辑：文本抽名（顿号/逗号/空白分隔，姓名后吸附学号）、姓名模糊匹配、重名/名单外判定、增量比对 `applyPresent`、点选切换、名单替换保留规则、自动关闭/重开/清除、结果与催办文案、WorkBuddy 识图提示词、导出表格匹配 `buildExportAOA` |
| `server/namecheck-routes.js` | 名单核查路由：任务 CRUD、点选、比对、名单替换/恢复/移出、名单外与重名处理、关闭/重开/清除、催办文案、识图 API 配置与 OCR 代理、Excel/CSV 解析、老师表格导出 |
| `server/xlsx.js` | 零依赖表格读写：ZIP（central directory + inflateRawSync/deflateRawSync）与 OOXML `sharedStrings / inlineStr / 数字 / 布尔` 解析，第一张工作表；CSV/TSV 解析（分隔符按前 20 个非空行判断，兼容表格上方有标题行）；XLSX 生成（inlineStr、按内容估列宽、可选整行填充色）；`parseTable` 结果附带 `rawRows` 供名单导入识别表头行 |
| `server/roster-meta.js` / `roster-import.js` / `roster-routes.js` | 名单扩展字段与表头识别：`detectHeaderRow` 在前 15 行内按已知字段名（精确 + 去掉括号说明/「学生」前缀/末尾数字的保守变体，不做任意子串匹配）找出含「姓名」列的表头行，跳过上方表名/标题；`GET /api/roster/export?format=csv|xlsx`（仅超管；含启用扩展字段与邮箱/手机；`includeInactive=1` 多一列状态；CSV 带 BOM+CRLF 并防公式注入）；导入支持 `headerRow` 手动指定，异常/导入行号按原表行号计算 |
| `server/demo.js` | 只读演示模式：`createDemoWorld({config, version})` 用 `openMemoryDb()` + 内存文件存储搭建虚构示范班（12 人名单、3 个收集任务 9 个内存生成的极简 PDF / txt、3 个纸质材料任务、1 个信息确认、3 条发送记录、6 条树洞、2 个核对任务、14 条审计），并返回 `createApi({..., demo:true})` 包装后的只读 API |
| `server/storage.js` | 上传文件存储适配器：`createStorage(config)` 返回统一接口 `put / get / del / ping`；本地磁盘实现（目录 0600、路径越界校验）+ S3 兼容对象存储实现（零依赖 AWS SigV4 签名、虚拟主机 / 路径风格、超时、404 回落本地旧文件） |
| `server/config.js` | 读取环境变量，给出默认值；对象存储配置校验（缺项拒绝启动） |

## 云托管适配（M4.5）

### 范围

- **数据仍在 SQLite**（`DATA_DIR/class-copilot.db`），容器 / 云主机上把 `DATA_DIR` 挂持久卷即可；不引入外部数据库。
- **上传文件存储可切**：`server/storage.js` 把「保存 / 读取 / 删除上传文件」抽成统一接口，默认本地磁盘，设置 `S3_ENDPOINT` 后改用 S3 兼容对象存储（COS / OSS / MinIO / AWS S3）。路由层只调用 `storage.put / get / del`，不直接碰文件系统或对象存储 SDK。
- **部署适配**：`HOST` / `PORT` / `DATA_DIR` / `TRUST_PROXY` / `COOKIE_SECURE` / `APP_URL` 环境变量；Dockerfile 非 root 运行 + HEALTHCHECK；优雅退出（SIGTERM / SIGINT 关监听、关数据库）；启动失败友好报错（端口占用、数据目录不可写、对象存储配置不完整）。

### 配置校验（`config.js`）

- `S3_ENDPOINT` 为空 → `storage.mode = 'local'`，不读取其他 S3 变量。
- `S3_ENDPOINT` 非空时 `S3_BUCKET` / `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY` 缺一不可，缺失时抛错（启动入口捕获后打印中文原因并以 1 退出，不会悄悄回退本地磁盘）；URL 必须是 http / https。
- 端点风格：`S3_PATH_STYLE` 留空时自动判断——IP 主机（如 `127.0.0.1`、`[::1]`、MinIO）用路径风格 `endpoint/bucket/key`，域名端点用虚拟主机风格 `bucket.endpoint/key`（COS / OSS / S3 通用）；也可填 `1` / `0` 强制。
- `S3_REGION` 默认 `us-east-1`；`S3_PREFIX` 默认 `class-copilot`（自动去首尾斜杠）；`S3_TIMEOUT_MS` 默认 `30000`。

### S3 适配器实现

- 对象键与本地相对路径一致：`<classId>/<storedName>.<ext>`，完整键 = `S3_PREFIX + '/' + key`；每个路径段按 RFC 3986 编码。
- 签名：`signS3Request()` 本地实现 AWS Signature Version 4（`node:crypto` 的 HMAC-SHA256 链 + SHA-256 负载哈希），签 `host`、`x-amz-date`、`x-amz-content-sha256` 与 `content-type`（PUT 时），已在 AWS 官方示例向量上验证签名一致。不依赖第三方 SDK，无额外依赖。
- 请求：`PUT`（上传，`content-type: application/octet-stream`）、`GET`（下载）、`DELETE`（删除）；`AbortSignal.timeout(S3_TIMEOUT_MS)`。
- 错误映射：2xx 正常；GET / DELETE 的 404 视为「对象不存在」；其余非 2xx 抛 `HttpError(502, '对象存储请求失败（HTTP 状态码 [Code]）')`（Code 从 S3 XML 里提取，不含 XML 全文）；网络错误 / 超时抛 502「对象存储连接失败：原因」。删除失败只记一行服务端 `console.warn`（不含凭据），不影响主流程。
- **旧文件回落**：从本地磁盘切到对象存储后，GET 在对象存储 404 时会尝试读本地 `DATA_DIR/uploads/<key>`，旧文件仍可下载（不自动搬运、不自动删除）；`scripts/uploads-to-s3.mjs` 可把本地文件补传到对象存储（幂等、不删本地、失败列出并非 0 退出）。
- 上传 / 下载 / 删除接口行为与本地磁盘完全一致：仍由工作台鉴权后转发，不重定向到对象地址、不暴露桶地址或预签名链接。

### 健康检查与启动

- `GET /api/health` → `{ok:true, version, storage:'local'|'s3'}`；先跑一次 `SELECT 1`，数据库不可用返回 503。不返回桶名、端点、密钥；不做对象存储网络探测（健康检查要快）。
- 启动日志：监听地址、数据目录、存储模式（`local` / `s3`；s3 时也只打印「对象存储（S3 兼容）」，不打印端点、桶名、前缀与密钥）、反向代理模式提示。
- 优雅退出：收到 SIGTERM / SIGINT 后 `server.close()` + 关闭空闲连接 + `db.close()`，5 秒兜底强退。
- Docker：`node:24-slim`，`COPY --chown=node:node`，`/data` 归 `node` 用户，`USER node`，`HEALTHCHECK` 用 Node 原生 `fetch` 访问 `/api/health`；compose 用命名卷 `cc-data` 持久化 `/data`，环境变量通过 `.env` 注入。

### 反向代理适配

- `TRUST_PROXY=1` 时：`clientIp` 取 `X-Forwarded-For` 第一段；`isSecure` 在 `COOKIE_SECURE=1`、TLS 直连 socket、或 `X-Forwarded-Proto: https` 时为真；`appBase` 在 `APP_URL` 为空时按 `https` + `Host` 生成链接。
- 反向代理需保留 `Host` 并覆盖 `X-Forwarded-For`（Nginx 用 `$remote_addr`），否则客户端 IP 可被伪造；`TRUST_PROXY` 默认关闭。



- `classes` 班级空间：学校、学院、年级、班级、学期、`public_id`（同学入口的随机编号，12 位、去掉易混字符）、`is_demo`
- `users` 管理员账号：`username` 全局唯一，`password_hash` 为 scrypt 哈希，`role` 目前是 `owner` / `admin`
- `sessions` 登录会话：只存 token 的 SHA-256，有过期时间，可整账号清空（改密踢下线）
- `roster` 班级名单：`class_id + name + student_no` 唯一索引；导入时按学号优先、姓名兜底的规则去重并补全缺失字段
- `audit_log` 操作日志：谁、什么时候、做了什么
- `meta` 键值表：目前存 `app_secret`（同学 cookie 的 HMAC 密钥，首次启动自动生成）

### 数据模型（M2 · 文档在线收集）

- `collect_tasks` 收集任务：`title`、`description`、`deadline`、`allow_types`（逗号分隔：doc/sheet/slide/image/archive）、`max_mb`、`status`（open/closed）、`pinned`
- `collect_task_targets` 应交名单快照：建任务时把当时的在册名单复制进来，之后名单增删不影响旧任务
- `collect_files` 提交文件：`original_name`、`stored_name`（随机 hex，磁盘文件名从不使用用户输入）、`ext`、`size`、`sha256`、`active`（撤回/删除只置 0，磁盘文件同步 unlink）
- 文件默认落在 `DATA_DIR/uploads/<classId>/<stored_name>.<ext>`，权限 0600；切到对象存储后对象键为 `<classId>/<stored_name>.<ext>`（见「云托管适配（M4.5）」）

### 数据模型（M4.1 · 纸质材料收发统计）

- `material_tasks` 任务：`class_id`、`type`（`collect` 收集 / `distribute` 发放 / `other` 其他，创建后不可改）、`title`、`notice`、`deadline`（自由文本）、`state`（`open` / `closed`）、`pinned_at`、`auto_close_at`（到时懒关闭）、`created_at`、`closed_at`
- `material_statuses` 状态标签：属于某个任务，`status_key`（收集 `s_done`/`s_missing`、发放 `s_given`/`s_not_given`、自定义 `c_<hex10>`）、`label`、`color`（7 色之一）、`is_done`（是否「计入已交/已发」；其他任务恒为 0）、`builtin`（默认状态，不可改不可删）、`sort_no`；`UNIQUE(task_id, status_key)`
- `material_task_roster` 该任务名单快照：`task_id + roster_id`；建任务时复制当时在册名单，之后可单独增删
- `material_marks` 点选记录：`PK(task_id, roster_id)`、`status_id`（外键级联）、`operator`（班委自报的操作人）、`updated_at`；没有记录 = 未点选（收集/发放视为默认状态「未交 / 未发」，其他任务显示「未标记」）

## 文档在线收集（M2）

### 两条链路

| 角色 | 入口 | 鉴权 |
|---|---|---|
| 管理员 | `#/collect` 列表、`#/collect/:id` 任务详情 | 管理员会话 cookie |
| 同学 | `#/s/<班级 public_id>` → 选自己的名字 | 免登录；选名后发 `cc_stu` cookie |

- 同学入口链接在「文档收集」页顶部一键复制。`public_id` 是 12 位随机串，相当于「不发到群里就进不来」的邀请码——**它是便利性措施，不是强安全边界**。
- 选名后服务端签发 HMAC-SHA256 签名的 `cc_stu` cookie（HttpOnly、SameSite=Lax、30 天），内容 `{班级 id, 名单 id, 公开编号, 过期时间}`；每次请求都会回查名单确认该同学仍在册。换人只是清 cookie 重选。
- **选名免登录防误交、不防冒名**：知道链接的人可以选别人的名字。需要强身份时由班长在任务详情里核对文件内容，或后续开启「个人链接」（规划中）。

### 上传与下载

- 上传走 `POST /api/s/tasks/:id/files?filename=...`，请求体是文件原始二进制（`application/octet-stream`），**不解析 multipart**，零依赖且没有边界解析风险。
- 校验顺序：同学身份 → 任务存在且属于自己 → 任务处于 open → 文件名清理（去路径分隔符/控制字符）→ 扩展名在全局白名单且属于任务允许类别 → 大小 ≤ 任务 `max_mb`（读请求体时按上限截断，超限 413）→ 非空 → 落盘随机名 → 写库。
- 下载一律 `Content-Type: application/octet-stream` + `Content-Disposition: attachment` + `nosniff`，浏览器不会把上传内容当网页渲染；文件名用 `filename*=UTF-8''` 保留中文。
- 管理员：可下载任意文件、删除单个文件（该同学恢复未交，可重传）、删除整个任务（磁盘文件一并清理）。
- 同学：只能下载/撤回自己的文件，任务关闭后不能上传或撤回。
- ZIP 导出（`server/zip.js`）：纯 JS 实现的最小 ZIP（STORE 不压缩、UTF-8 文件名），按 `姓名/原文件名` 归档，重名自动加 ` (2)` 后缀；不依赖系统 zip 命令。

### 管理端接口

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/collect/tasks` | 任务列表（含已交/应交/文件数） |
| POST | `/api/collect/tasks` | 新建任务（快照应交名单） |
| GET | `/api/collect/tasks/:id` | 任务详情 + 已交/未交名单 |
| PATCH | `/api/collect/tasks/:id` | 改标题/说明/截止时间/类型/上限、关闭/重开、置顶 |
| DELETE | `/api/collect/tasks/:id` | 删除任务及文件 |
| DELETE | `/api/collect/files/:id` | 删除单个文件 |
| GET | `/api/collect/files/:id/download` | 下载单个文件 |
| GET | `/api/collect/tasks/:id/zip` | 打包导出全部文件 |

### 同学端接口

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/s/class/:publicId` | 班级名 + 名单（仅姓名/学号）用于选名字 |
| POST | `/api/s/enter` | 选名字，签发 `cc_stu` cookie |
| POST | `/api/s/leave` | 清除 cookie（换人） |
| GET | `/api/s/me` | 我的任务列表与已交文件 |
| POST | `/api/s/tasks/:id/files` | 上传文件（原始二进制） |
| DELETE | `/api/s/files/:id` | 撤回自己的文件 |
| GET | `/api/s/files/:id/download` | 下载自己的文件 |

## 纸质材料收发统计（M4.1）

### 模型

- **三种任务类型**：`collect` 默认状态 `s_done`（已交，green，计入已交）+ `s_missing`（未交，slate）；`distribute` 默认状态 `s_given`（已发，green，计入已发）+ `s_not_given`（未发，slate）；`other` 没有默认状态，状态全部由管理员自定义，`is_done` 强制为 0，`defaultStatusId = null`。
- **默认状态锁定**：`builtin=1` 的状态不能改、不能删（接口 400「默认状态不可修改、不可删除」）。自定义状态可改名称 / 颜色 / 是否计入、可删除；其他任务至少保留 1 个状态（删最后一个 400「至少保留一个状态，最后一个状态不能删除」）。
- **点选记录与状态解耦**：改名不改 `status_key`/`id`，已点选不受影响；删除自定义状态时，已点选它的同学回落到默认状态（收集 → 未交、发放 → 未发），其他任务直接删除记录（回「未标记」）。任务名单移除某同学时同样清除其点选记录。
- **未点选**：收集 / 发放未点选就等同于默认状态（`s_missing` / `s_not_given`），接口返回的 `statusId` 为该默认状态、`marked=false`；其他任务返回 `statusId=null, marked=false`，前端显示「未标记」。班委端展示上，收集 / 发放未点选的同学是虚线卡片「未交 · 未点选」（与显式点选的实心「未交」区分；统计与进度仍按默认状态计入），其他任务未点选直接显示「未标记」。
- **进度**：`count(mark.status.is_done=1) / 该任务名单人数`；其他任务没有进度条（自定义状态没有「计入」概念）。
- **排序**：置顶 → 进行中 → 已关闭；组内 `pinned_at desc, created_at desc`。
- **自动关闭**：`auto_close_at` 到点后由 `expireMaterialTasks(classId)` 在读接口时懒关闭（`state=closed`、写 `closed_at`）；重新开启已过期任务会清掉 `auto_close_at`。已关闭任务在班委端不可见，直接调班委端接口返回 409「任务已关闭」。
- **类型不可改**：`PATCH /api/material/tasks/:id` 只改标题 / 说明 / 截止 / 关闭方式；带 type 字段返回 400「任务类型创建后不能修改」。

### 管理端接口（需管理员会话）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/material/panel?taskId=` | 一次拿齐：任务列表、选中任务详情（状态 + 学生点选）、全班名单与该任务名单、通知设置（群名）、颜色与类型字典 |
| POST | `/api/material/tasks` | 新建任务（type、title、notice、deadline、closeMode=manual/auto + 未来时间 autoCloseAt），自动写入默认状态并快照名单 |
| PATCH | `/api/material/tasks/:id` | 改标题 / 说明 / 截止 / 关闭方式（拒绝改类型） |
| DELETE | `/api/material/tasks/:id` | 删除任务（级联状态、名单、点选） |
| POST | `/api/material/tasks/:id/state` | `{state: open|closed}` 关闭 / 重开 |
| POST | `/api/material/tasks/:id/pin` | `{pinned: true|false}` 置顶 / 取消置顶 |
| POST | `/api/material/tasks/:id/reset` | 清空该任务全部点选记录，返回 `cleared` 条数（前端提示「已清空 N 条」或「当前没有点选记录，无需重置」） |
| POST | `/api/material/tasks/:id/statuses` | 新增自定义状态（label、color、isDone；其他任务忽略 isDone） |
| PATCH | `/api/material/tasks/:id/statuses/:sid` | 改自定义状态；默认状态 400 |
| DELETE | `/api/material/tasks/:id/statuses/:sid` | 删自定义状态（回落到默认状态 / 其他任务清记录）；默认状态与最后一个状态 400 |
| PUT | `/api/material/tasks/:id/roster` | 保存该任务名单（`rosterIds` 非空），被移出者清点选记录 |
| POST | `/api/material/tasks/:id/roster/restore` | 恢复为全班名单 |
| GET | `/api/material/tasks/:id/remind?statusIds=1,2` | 按勾选状态分组生成提醒正文 + WorkBuddy 提示词（只生成，不发送） |

### 班委端接口（免登录，凭班级 `public_id`）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/m/:publicId` | 班级名称 + 进行中（open）的任务列表，不含已关闭任务 |
| GET | `/api/m/:publicId/board?taskId=` | 单个任务看板：任务信息、状态列表、学生点选；任务已关闭 409 |
| POST | `/api/m/:publicId/tasks/:taskId/mark` | `{rosterId, statusId, operator}` 点选 / 改状态；校验状态与名单都属于该任务，已关闭 409 |

- 班委端链接形如 `#/m/<publicId>`，页面每 8 秒轮询同步当前看板与任务列表（置顶 / 新增 / 关闭后自动重排；当前任务被关闭或删除时自动回落到列表第一个任务）；操作人存在浏览器 `localStorage`（`cc_mb_operator_v1`），随点选记录写入 `material_marks.operator`，只做展示追溯，不是身份认证；班委端点选不写审计日志（避免刷屏），管理端的任务 / 状态 / 名单变更写审计。**免登录防误操作、不防冒名**（和同学入口同一安全定位）。
- 一键提醒只生成文案：提示词含「按状态分组、真实 @ 对应分组同学」，正文不含姓名；实际发送仍由本机 WorkBuddy 在微信群执行（发送前用户确认）。

## 邮件通知（M4.2）

### 数据模型（M4.2 · 邮件通知）

- `mail_accounts` SMTP 发件账号：`class_id`、`label`（备注名）、`host`、`port`、`secure`（1 = SSL/TLS 直连 / 0 = STARTTLS）、`username`（发件邮箱）、`password`（授权码，仅本机存库、接口永不回传）、`from_name`（历史字段，已不再使用：发件人显示名统一固定为 ClassCopilot邮件通知）、`enabled`（是否参与轮发）、`sort_no`（轮发顺序）
- `mail_sends` 发送批次：`kind`（`notice` 普通通知 / `confirm` 信息确认 / `confirm_remind` 提醒未提交 / `treehole` 树洞新留言提醒）、`channel`（`smtp` / `workbuddy`）、`subject`、`body`（正文留痕 ≤ 5000 字）、`campaign_id`、`job_id`（WorkBuddy AI 邮箱回落时对应的 `notify_jobs.id`）、`total / sent / failed / skipped`、`status`（`queued / running / done / partial / failed / cancelled`）、`error`、`created_by_name`、`created_at / finished_at`
- `mail_send_items` 逐人结果：`send_id`、`roster_id`、`name`、`email`、`status`（`pending / sent / failed / skipped`）、`via`（`smtp` 或 `workbuddy`，加上账号备注名）、`resp`（SMTP 响应或回执说明）、`error`（失败原因 / 防重复跳过说明）、`updated_at`
- `confirm_campaigns` 信息确认事项：`class_id`、`title`、`intro`、`deadline`（自由文本）、`headers`（JSON 表头）、`fields`（JSON 字段防呆规则，第 1 列与「学号」列强制为 null）、`creator_*`、`created_at`
- `confirm_recipients` 确认收件人：`campaign_id`、`roster_id`、`name`、`student_no`、`email`、`orig_row`（JSON 原始一行，按列序）、`token`（随机唯一，反馈链接凭据）、`send_id`（提醒 / 补发归属批次）、`created_at`
- `confirm_responses` 同学反馈：`PK(recipient_id)`、`campaign_id`、`result`（`ok` 已确认 / `change` 需修改）、`row`（JSON 提交值）、`changed`（JSON 改动列下标数组）、`comment`、`updated_at`（重复提交覆盖）
- 批次 / 逐人记录的状态：`queued → running → done / partial / failed / cancelled`；防重复跳过的条目计 `skipped`，不计 `failed`；服务启动时 `recoverStalledMailSends()` 把中断在 `running` 的批次恢复为 `failed`（原因：服务重启中断），避免永远转圈
- 投递方式（0.13.2）：`notify_jobs` 的 `mail_notice` / `remind` 与 SMTP 的 `notice` 为**整批一封 BCC**（收件人全部密送，只占 AI 邮箱 1 封配额；SMTP 只发 1 封，To 为发件账号自己）；`mail_confirm` / `mail_confirm_remind` / `mail_treehole` 与 SMTP 的对应类型为**逐人单独一封**。`/api/notify/job/:token` 返回 `delivery: 'bcc' | 'single'`；同学反馈页 `POST /api/fb/:token` 只写本机数据库，不发邮件、不占 AI 邮箱配额。

### 两条发送通道与自动切换

### 数据模型（M4.4 · 名单核查）

- `namecheck_tasks` 核对任务：`class_id`（外键级联）、`title`（≤ 60 字）、`roster`（JSON 名单快照 `[{id,name,sid}]`）、`checked`（JSON 已核对成员 id 数组）、`dup_pending`（JSON 重名待确认姓名数组）、`extras`（JSON 名单外识别到的名字数组）、`batches`（JSON 录入记录，最多保留 30 批，前端展示最近 6 批）、`closed_at`、`auto_closed`（1 = 全员完成自动关闭；0 且 `closed_at` 非空 = 手动关闭）、`created_at / updated_at`
- `namecheck_ai` 识图 API 配置（每班一条）：`class_id`（主键 + 外键级联）、`base_url`、`model`、`api_key`（只在本机存库，接口永不回传）、`updated_at`
- 不保存任何截图、上传的 Excel/CSV 或导出文件；任务名单 / 核对状态是唯一持久化数据
- 任务状态 `taskStatus`：`open`（未关闭）/ `done`（自动关闭）/ `closed`（手动关闭）；列表排序：进行中在前（新建在前）→ 已关闭按 `closed_at` 倒序

## 名单核查（M4.4）

### 核心规则

- **增量比对** `applyPresent(task, candidates, source, now)`：按名单同名分组——候选带学号且学号精确对上（`sidEq`：忽略大小写、非字母数字、前导 M，长度 ≥ 6）→ 记该人（重名可精确区分）；组内只有 1 人 → 直接记；同名多人且没有可用学号 → 该姓名进 `dupPending`（不自动记）；名单里完全匹配不到（姓名与学号都匹配不到任何在册者）→ 进 `extras`。已在 `checked` 的人再被识别到只计入本批 `dup`，不重复记；`batches` 只追加、超 30 批裁旧。
- **姓名匹配** `nameMatches`：规范化（去空格、点、连字符、引号、间隔号）后相等 / 互相包含 / 编辑距离容错（被匹配姓名 ≥ 3 字时容错 1，2 字名不容错）。
- **重名待确认**：`pendingDupNames` = `dupPending` 中同名尚未全部核对完的姓名；手动点选该重名者之一后，若所有同名者都已核对则自动消失；可「忽略」（只从 `dupPending` 移除）。
- **自动关闭** `checkAutoClose`：任务未关闭且名单非空、所有成员都在 `checked` → `closedAt=now, autoClosed=true`，清空 `dupPending`；之后修改类接口返回 409「任务已关闭，先『重新开启』再修改」。手动关闭 `closeManual` 置 `autoClosed=false`。
- **替换名单** `replaceRoster`：清理（姓名去空白、截断、≤ 500 人）；旧的已核对成员先按学号匹配保留，否则姓名唯一时保留；重名待确认清空；若任务原为自动关闭且新名单还有人未核对 → 自动重开。名单外 `extras` 保持不变。
- **清除统计** `clearStats`：清空 `checked / dupPending / extras / batches`，已关闭任务同时重开。
- **移除成员**：从任务名单移除并清掉其已核对记录；自动关闭的任务若又出现未核对者自动重开。
- **催办** `buildRemind`：未核对者（含重名按 `personLabel` 带学号）逐个真实 @；正文固定「关于「任务」：还没有{原因=任务名}的同学，看到消息请尽快处理；已完成的同学请忽略。有特殊情况请私聊班长。谢谢配合！」；提示词要求 WorkBuddy 发到群名一致的微信群、发送前确认、发送后截图回报、末尾带「（本条由 WorkBuddy 发送）」；无未核对者返回 `hasTargets=false`。
- **结果文本** `buildResultText`：任务标题与状态、应到 / 已核对 / 还差人数、未核对名单、重名待确认、名单外提示。

### 接口（管理员会话）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/namecheck` | 总览：任务列表（含统计、`resultText`、`dupNames`、`pending`、`batches`）、识图配置公开态 `{configured, baseUrl, model, hasKey}`、默认群名、两版 WorkBuddy 识图提示词 |
| POST | `/api/namecheck/text/parse` | `{text}` → `{candidates, count}`（文本抽名预览，用于导入名单与文本比对） |
| GET | `/api/namecheck/ai` | 识图配置公开态（不含 Key） |
| PUT | `/api/namecheck/ai` | 保存配置：`baseUrl`（http/https，自动去尾斜杠与 `/chat/completions`）、`model`、`apiKey`（留空沿用旧 Key，首次必填）；审计 `namecheck.ai.save`（只记地址与模型） |
| DELETE | `/api/namecheck/ai` | 清除配置；审计 `namecheck.ai.delete` |
| POST | `/api/namecheck/tasks` | `{title}` → 快照班级名单建任务；返回 `{task, dupNames}`；审计 `namecheck.task.create` |
| DELETE | `/api/namecheck/tasks/:id` | 删除任务；审计 `namecheck.task.delete` |
| POST | `/api/namecheck/tasks/:id/toggle` | `{personId}` 切换已核对 / 未核对；返回 `{autoClosed, task}`；已关闭 409 |
| POST | `/api/namecheck/tasks/:id/present` | `{candidates, source}` 或 `{text, source}` 比对并合并；返回 `{result:{added, dup, newPending, extras, matched, autoClosed}, task}`；无有效名字 400；已关闭 409 |
| POST | `/api/namecheck/tasks/:id/roster/replace` | `{roster, source}` 替换名单（保留规则见上）；审计 `namecheck.roster.replace` |
| POST | `/api/namecheck/tasks/:id/roster/reset` | 恢复为当前班级名单（班级名单为空 400）；审计 `namecheck.roster.reset` |
| POST | `/api/namecheck/tasks/:id/roster/remove` | `{personId}` 移出名单；审计 `namecheck.roster.remove` |
| POST | `/api/namecheck/tasks/:id/extras` | `{name, action}`，`action` 为 `add` / `ignore`：加入本任务名单（已关闭 409，加入后为未核对）/ 忽略 |
| POST | `/api/namecheck/tasks/:id/dup` | `{name}` 忽略某个重名待确认 |
| POST | `/api/namecheck/tasks/:id/close` | 手动关闭；审计含还差人数 / 待确认数 |
| POST | `/api/namecheck/tasks/:id/reopen` | 重新开启（未关闭 409） |
| POST | `/api/namecheck/tasks/:id/clear` | 清除统计；审计 `namecheck.stats.clear` |
| POST | `/api/namecheck/tasks/:id/remind` | `{group, reason}` → `{hasTargets, count, body, prompt}`（只生成，不发送） |
| POST | `/api/namecheck/ocr` | `{images:[dataURL...], askSid}` ≤ 8 张、只接受 png/jpeg/webp/gif base64 dataURL（单张 ≤ 2,600,000 字符）；逐张转发到自配视觉 API，返回 `results` 数组（每张成功为 `{ok:true, names, count}`，失败为 `{ok:false, error}`）；未配置 400；请求体上限 16MB |
| POST | `/api/namecheck/excel/parse?filename=` | 原始二进制上传（≤ 8MB）→ `{sheetName, headers, dataRows, nameCol, sidCol}`；`.xls` 400 引导另存 |
| POST | `/api/namecheck/tasks/:id/export-excel?filename=&col=&on=&off=` | 原始表格上传 → `__raw` XLSX 下载（`filename="namecheck-export.xlsx"; filename*=UTF-8''<原名>_核对状态.xlsx`）+ 响应头 `X-Nc-Export`（URL 编码 JSON：文件名、总行数、匹配 / 未匹配行数、学号匹配数、未出现在表里的名单成员、列名与显示值） |

### OCR 代理（自配视觉 API）

- 前端把每张图在本机浏览器缩放（长边 ≤ 1600 px、JPEG 0.85）后逐张调用 `/api/namecheck/ocr`；服务端拼装 OpenAI 兼容 `POST <baseUrl>/chat/completions`：`{model, temperature:0, stream:false, messages:[system 提示词, user(text + image_url)]}`，`Authorization: Bearer <apiKey>`，`AbortSignal.timeout(CC_OCR_TIMEOUT_MS || 60000)`。
- 提示词要求只输出 `{"names":[{"name":"张三","sid":"..."}]}`；名单有重名时 `askSid=true`，让模型连学号一起提取；服务端 `parseNamesJson` 容错解析（去代码块、取 JSON 片段、支持数组或 `{names}`、过滤 2–6 字姓名），未要求学号时强制清空 `sid`。
- 失败逐张返回（超时 / 非 2xx（含状态码与错误详情前 200 字）/ 无内容 / 非 JSON 内容解析为 0 人），不影响同批其它截图；识别完成后前端合并全部姓名一次性比对入账。
- 截图、识别原文只在内存中流转：不落盘、不入库、不写日志、不写审计。

### 老师表格导出

- `buildExportAOA(task, parsed, {colName, vOn, vOff})`：猜列（表头含「姓名 / 名字 / 学生」+100；内容是 2–4 汉字占比 ×50；无任何线索返回 -1 前端拒绝）→ 逐行匹配：先学号精确；否则姓名匹配唯一；同名多人且核对状态全一致 → 按该状态；不一致 → 无法判定视为未匹配 → 未匹配行 0 基下标供整行标黄，状态列留空。
- `buildXlsx({sheetName, aoa, fillRows})`：第一行表头 + 数据行，新增列为最后一列；`fillRows` 中整行所有单元格（含空值）都写 `s="1"` 淡黄 `FFFFF3C4`；未匹配行之外的单元格保持无样式；列宽按表头与内容长度估算 8–24；值统一写成 inlineStr（按文本保留，不丢前导零）。
- 响应说明见上表；统计口径：`matchedRows = 总行数 - 未匹配行数`，`bySid` 仅统计真正靠学号命中的行；`notInExcel` 为名单里从未被任何行匹配到的人（`姓名(学号)`）。

## 匿名树洞（M4.3）

复刻旧版「班级匿名树洞」的玩法：同学免登录投递、可选同步展示到班级墙，班长在管理端接收并收到邮件提醒。

### 数据模型（M4.3 · 匿名树洞）

- `treehole_posts` 留言：`id`、`class_id`（外键，删班级级联）、`content`（≤ 1000 字，保留换行）、`status`（`unread` 未读 / `read` 已读 / `done` 已处理，默认 `unread`）、`note`（内部备注 ≤ 500 字，仅管理端返回）、`share`（1 = 同时展示到班级墙）、`nick`（上墙时的随机水果昵称，不上墙为空）、`created_at / updated_at`
- 表里**没有**姓名、学号、IP、UA 等任何身份字段；IP 只存在于服务进程内存里的冷却表（`班级 + IP → 上次投递时间`），重启即清空

### 接口

| 方法 | 路径 | 鉴权 | 说明 |
|---|---|---|---|
| GET | `/api/t/:publicId` | 免登录 | 投递页信息：班级名、学校 / 学院 / 年级、`minLen=2`、`maxLen=1000`、`cooldownSec`、`wallLimit=200`；公开编号不存在 404「这个班级的匿名树洞打不开，请确认链接是否正确」 |
| POST | `/api/t/:publicId/posts` | 免登录 | `{content, share, website}`：蜜罐 `website` 非空 → 直接返回 `{ok:true, notified:false, share:false, nick:''}` 并丢弃（不占冷却）；否则检查同 IP 冷却（429「提交太频繁啦，休息一分钟再试试」）→ 清洗校验（< 2 字 400「想说的太少啦，多写两句吧」，> 1000 字截断）→ `share` 为真时生成水果昵称 → 入库 → 审计 → 邮件提醒；返回 `{ok, notified, share, nick}` |
| GET | `/api/t/:publicId/wall` | 免登录 | 班级墙：最近 200 条 `share=1` 的留言，仅 `{nick, content, at}`（`at` 为日期 `YYYY-MM-DD`） |
| GET | `/api/treehole` | 管理员 | 全部留言（新→旧）、状态计数、`meta`（通知邮箱、冷却秒数、字数上下限、班级墙条数上限） |
| GET | `/api/treehole/summary` | 管理员 | `{counts:{unread, read, done, total}}`，侧栏未读角标每 30 秒轮询 |
| GET | `/api/treehole/export` | 管理员 | CSV（UTF-8 BOM + CRLF；列：编号、状态、上墙、昵称、内容、内部备注、收到时间）；下载名 `匿名树洞-<班级名>.csv`（响应头 `filename*=UTF-8''` + 页面 `download` 一致） |
| PATCH | `/api/treehole/:id` | 管理员 | 改 `status` / `note`（可只传其一；空 PATCH 400；状态非法 400；备注截断到 500 字）；写审计 `treehole.update` |
| DELETE | `/api/treehole/:id` | 管理员 | 删除留言（班级墙同步消失）；写审计 `treehole.delete` |

### 关键规则

- **随机昵称**：旧版词表 22 个形容词 × 20 种水果随机组合（如「开心的芒果」），生成时取该班班级墙上已用过的昵称集合，最多尝试 30 次避开重复；班级墙无昵称时兜底显示「匿名的水果」。
- **限流与蜜罐**：`CC_TREEHOLE_COOLDOWN_MS`（默认 60000，测试时可调小）控制同班级同 IP 冷却；投递页含隐藏字段 `website`，被自动填写则静默丢弃。投递成功才刷新冷却时间；校验失败不占冷却。
- **邮件提醒**：每封新留言都提醒（不做去重），收件人为「设置 → 通知邮箱」（须为合法邮箱，否则 `notified=false` 只入库）；有启用的 SMTP 发件账号 → 直连（`mail_sends.kind='treehole'`，批次内 1 人「班长通知邮箱」，发送时由留痕纯文本还原旧版灰底留言框 HTML）；否则写 WorkBuddy AI 邮箱 outbox（`notify_jobs.kind='mail_treehole'`，同样 1 个 target）。提醒失败不影响投递结果。主题沿用旧版 `🌳 树洞新留言（YYYY/MM/DD HH:mm:ss）`（Asia/Shanghai），正文含留言内容、是否上墙与昵称。
- **审计**：`treehole.post`（操作人记「匿名同学」，详情只写编号与上墙 / 仅班长可见，不含 IP）、`treehole.notify`（操作人「系统」，写通知邮箱与通道）、`treehole.update`、`treehole.delete`。
- **前端**：`#/t/<publicId>` 投递页与 `#/t/<publicId>/wall` 班级墙在登录检查之前路由（免登录）；管理端 `#/treehole`，未读角标与总览「未读匿名树洞」统计卡；分享链接、班级墙、导出 CSV 位于管理端顶部。


## 只读演示模式（M4.6）

访问 `/?demo=1` 即可在**不初始化、不登录、不碰真实数据**的前提下浏览一整套虚构示范班；适合演示、录屏、给老师 / 同学看效果。

### 服务端组装（`server/index.js` + `server/demo.js`）

- 进程启动时调用一次 `createDemoWorld({ config, version })`，得到 `{ api, store, storage }`：
  - 数据库：`openMemoryDb()`（`new DatabaseSync(':memory:')` + `foreign_keys=ON` + `applySchema`），与磁盘上的 `DATA_DIR/class-copilot.db` 完全无关；
  - 文件存储：内存 `Map`，键规则与本地磁盘一致 `<classId>/<storedName>.<ext>`；示例 PDF 由 `samplePdf()` 在内存里生成（合法 `%PDF-1.4` 结构，英文占位内容），另含 1 个 `txt`；
  - 虚构数据：班级「软件工程 2 班（演示班）」（星河理工大学 · 计算机学院 · 2025 级），管理员 `demo`（演示管理员），12 人名单（无重名，邮箱 `*@example.com`、手机 `13800000001~12`），覆盖文档收集 / 纸质材料 / 邮件通知 / 匿名树洞 / 名单核查 / 操作日志各模块。所有时间戳都相对启动时刻往前偏移。
- 初始化失败只打印「演示模式初始化失败（不影响正常使用，只是 /?demo=1 不可用）」，不阻止正常服务启动。
- 进入 / 退出：
  - `GET /?demo=1`（或 `/index.html?demo=1`）→ 响应额外带 `Set-Cookie: cc_demo=1; Path=/; HttpOnly; SameSite=Lax`（HTTPS 时加 `Secure`）；
  - `GET /?demo=0` → `cc_demo=` + `Max-Age=0` 清除；
  - 请求判定 `wantsDemo(req, url)`：`?demo=1` → true，`?demo=0` → false，否则看 `cc_demo=1` cookie。
- 请求分发：`/api/health` 永远交给真实 API（反映真实服务与真实存储模式）；其余 `/api/*` 在 `wantsDemo` 为真时交给 `demoWorld.api`；静态文件与页面外壳不区分，前端靠接口返回的 `demo` 标记切换只读 UI。

### 只读保证（`server/api.js`，`createApi({ ..., demo: true })`）

- `loadSession` 在 demo 模式下忽略真实 session cookie，固定以演示管理员 `demo` 的身份设置 `ctx.user`（真实管理员带着登录态访问演示模式，看到的仍是只读演示数据）。
- `handle()` 在路由匹配前拦截：`demo && method !== GET/HEAD` → 直接 `403「演示模式只读：这里只能浏览示例数据，不能修改或发送」`，不解析请求体、不写库、不外发邮件 / 通知。
- `/api/setup/status` 与 `/api/auth/me` 在 demo 模式下多返回一个 `demo: true`；`publicUser` 同样带 `demo: true`。
- 允许的 GET 接口与真实模式一致：总览、名单、日志、班级设置、收集任务 / 文件下载 / ZIP、纸质材料看板、邮件汇总与发送记录 / 明细 / CSV / 发件账号列表（授权码仍不回显）、树洞列表 / CSV、名单核查任务与结果、同学端 / 班委端 / 树洞公开页接口等。
- 演示数据只在进程内存里，重启即重置；演示模式不向真实 `DATA_DIR` 写入任何数据库行或上传文件。

### 前端只读适配（`web/js/ui.js` 等）

- `ui.js` 新增 `setDemoMode(on)`（给 `<html>` 加 `demo-mode` class）、`isDemo()`、`writable(...nodes)`（演示模式返回 `[]`，否则原样返回节点数组，便于用 `...writable(node)` 隐藏写操作）。
- `main.js` 在拿到 `/api/setup/status` 后调用 `setDemoMode(!!status.demo)`；演示模式下 `#/login` 直接跳转总览，退出登录改为访问 `/?demo=0`；`/#` 壳层显示「演示模式」横幅、侧栏「演示账号 · 只读浏览」与「退出演示」。
- 各视图用 `isDemo()` / `writable()` 隐藏写操作并显示只读说明：文档收集（隐藏新建 / 同学入口 / 编辑 / 删除 / 提醒 / 任务操作，保留下载与 ZIP）、纸质材料（隐藏建房 / 状态编辑 / 名单保存 / 任务操作，一键提醒改为只读提示，名单勾选框禁用）、邮件通知（只保留「汇总与记录」「发信设置」两个页签，隐藏发通知 / 信息确认表单及提醒 / 删除 / 补发 / 取消按钮与账号编辑，保留明细与 CSV）、匿名树洞（隐藏投递链接分享 / 状态按钮 / 删除 / 保存备注，备注只读，保留班级墙 / 导出 CSV / 刷新）、名单核查（隐藏新建 / 录入 / 删除 / 关闭重开 / 导出老师表格 / 催办 / 加入名单 / 忽略，chips 不绑定点击，保留复制结果与名单）、班级名单（隐藏导入面板）、设置（输入框禁用，隐藏保存 / 测试邮件 / 修改密码面板）、总览（隐藏「只读演示模式」入口面板，真实模式则显示该入口链接到 `/?demo=1`）。
- 样式：`web/styles.css` 末尾追加 `.demo-banner` 等横幅样式，亮 / 暗色各一套。
