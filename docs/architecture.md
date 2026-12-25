# 架构说明

Class Copilot 由三层组成，每一层都可以单独替换：

```
浏览器（web/ 原生 ES Modules，无构建）
        │  fetch /api/*  （同源 cookie 会话）
        ▼
Node 服务（server/，零 npm 依赖：node:http + node:sqlite + node:crypto）
        │  Repository 方法（store.js）
        ▼
数据层：SQLite（DATA_DIR/class-copilot.db）  ← 后续可加 WorkBuddy 云托管适配器
```

## 后端

| 文件 | 职责 |
|---|---|
| `server.js` | 入口别名，等价于 `server/index.js` |
| `server/index.js` | HTTP 服务：静态文件、安全响应头、`/api/*` 分发 |
| `server/api.js` | 路由处理：初始化、登录/登出、改密、总览、名单、日志；同源校验与统一错误格式 |
| `server/store.js` | 数据访问层（Repository）。路由层不直接写 SQL，换数据库只替换这一层 |
| `server/db.js` + `schema.sql` | 打开 SQLite、执行建表语句、按 `PRAGMA user_version` 预留升级位置 |
| `server/security.js` | scrypt 密码哈希（自描述格式）、会话 token 生成、SHA-256 |
| `server/ratelimit.js` | 内存滑动窗口限流（账号维度 + IP 维度） |
| `server/roster.js` | 把粘贴的名单文本解析成结构化行（支持空格 / 逗号 / 制表符，自动识别表头） |
| `server/material.js` | 纸质材料收发统计：三种任务类型的默认状态 / 默认键、颜色表、一键提醒分组文案生成 |
| `server/smtp.js` | 零依赖 SMTP 客户端：隐式 SSL/TLS（如 465）与 STARTTLS（如 587）、AUTH PLAIN/LOGIN、MIME 邮件构造（RFC 2047 编码的显示名与主题、base64 正文）、`RCPT` 拒收识别、`verify()` 通道检测 |
| `server/mail.js` | 邮件通知领域逻辑：粘贴表格解析（Tab / 逗号 / 全角逗号 / 两空格以上，首行表头、第一列姓名）、字段防呆规则（`text / phone / idcard / digits / number / email / select`）与 `sanitizeFields` / `validateRow`、普通通知与信息确认 / 提醒邮件模板、落款 |
| `server/mailer.js` | SMTP 发信队列：全局串行批次、多账号轮发（第 i 封主账号 `accounts[i % n]`，失败切其余账号重试）、长连接复用、账号失效判定、逐人结果写回；`verify()` 检测发件账号 |
| `server/mail-routes.js` | 邮件通知路由：元数据、发件账号 CRUD / 检测、发通知、信息确认解析 / 创建 / 列表 / 详情 / 汇总 / CSV / 提醒 / 删除、发送记录 / 明细 / 补发 / 取消、同学反馈页 `GET/POST /api/fb/:token` |
| `server/treehole.js` | 匿名树洞领域逻辑：随机「形容词 + 水果」昵称（避开已用）、内容清洗（CRLF→LF、去控制字符、trim、截断到 1000 字）与校验（≥ 2 字）、旧版提醒邮件主题 / 灰底 HTML / 纯文本留痕及由留痕还原 HTML、时间格式 |
| `server/treehole-routes.js` | 匿名树洞路由：投递页信息、投递（蜜罐 + 同 IP 内存冷却 + 入库 + 审计 + 邮件提醒）、班级墙、管理端列表 / 未读摘要 / CSV / 状态与备注 / 删除 |
| `server/config.js` | 读取环境变量，给出默认值 |

### 数据模型（M1）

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
- 文件落在 `DATA_DIR/uploads/<classId>/<stored_name>.<ext>`，权限 0600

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

- `mail_accounts` SMTP 发件账号：`class_id`、`label`（备注名）、`host`、`port`、`secure`（1 = SSL/TLS 直连 / 0 = STARTTLS）、`username`（发件邮箱）、`password`（授权码，仅本机存库、接口永不回传）、`from_name`（显示名）、`enabled`（是否参与轮发）、`sort_no`（轮发顺序）
- `mail_sends` 发送批次：`kind`（`notice` 普通通知 / `confirm` 信息确认 / `confirm_remind` 提醒未提交 / `treehole` 树洞新留言提醒）、`channel`（`smtp` / `workbuddy`）、`subject`、`body`（正文留痕 ≤ 5000 字）、`campaign_id`、`job_id`（WorkBuddy AI 邮箱回落时对应的 `notify_jobs.id`）、`total / sent / failed / skipped`、`status`（`queued / running / done / partial / failed / cancelled`）、`error`、`created_by_name`、`created_at / finished_at`
- `mail_send_items` 逐人结果：`send_id`、`roster_id`、`name`、`email`、`status`（`pending / sent / failed / skipped`）、`via`（`smtp` 或 `workbuddy`，加上账号备注名）、`resp`（SMTP 响应或回执说明）、`error`（失败原因 / 防重复跳过说明）、`updated_at`
- `confirm_campaigns` 信息确认事项：`class_id`、`title`、`intro`、`deadline`（自由文本）、`headers`（JSON 表头）、`fields`（JSON 字段防呆规则，第 1 列与「学号」列强制为 null）、`creator_*`、`created_at`
- `confirm_recipients` 确认收件人：`campaign_id`、`roster_id`、`name`、`student_no`、`email`、`orig_row`（JSON 原始一行，按列序）、`token`（随机唯一，反馈链接凭据）、`send_id`（提醒 / 补发归属批次）、`created_at`
- `confirm_responses` 同学反馈：`PK(recipient_id)`、`campaign_id`、`result`（`ok` 已确认 / `change` 需修改）、`row`（JSON 提交值）、`changed`（JSON 改动列下标数组）、`comment`、`updated_at`（重复提交覆盖）
- 批次 / 逐人记录的状态：`queued → running → done / partial / failed / cancelled`；防重复跳过的条目计 `skipped`，不计 `failed`；服务启动时 `recoverStalledMailSends()` 把中断在 `running` 的批次恢复为 `failed`（原因：服务重启中断），避免永远转圈

### 两条发送通道与自动切换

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
