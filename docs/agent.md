# 本机智能体接入（MCP）

把 Class Copilot 的班级数据以 **MCP 工具** 的形式交给**本机** WorkBuddy（或任意支持 MCP 的客户端）：你在 WorkBuddy 里用一句话问班级事务，它调本机工具读数据来回答。**数据不出本机**，也没有任何云端依赖。

> 当前版本（0.13.3）：提供 **21 个工具**——14 个只读工具 + 7 个草稿 / 文本工具。写操作（建任务、发通知、改树洞备注、名单核查录入、表格导入名单）**不会直接执行**，只生成草稿，由真人在网页「待确认」（`#/drafts`）确认后才生效。树洞关怀分级、识图结果入草稿、只读演示接口、快捷检索（B+C）与名单表格导入干跑对比 / 可撤销均已可用。

## 一条命令接入

```bash
# 1. 先启动应用（另开一个终端）
node server.js

# 2. 一键接入本机 WorkBuddy（生成密钥 + 写 mcp.json + 装技能）
node scripts/install-workbuddy.mjs
```

脚本做的事：

1. 检查 Node ≥ 22.13；
2. 生成 `data/agent.key`（0600，仅存本机；已存在则沿用，不打印内容）；
3. 合并 `~/.workbuddy/mcp.json`：写入 `class-copilot` 条目（保留其它 MCP 服务，原文件备份为 `mcp.json.bak`；原文件不是合法 JSON 时不改动，只打印手动合并片段）；
4. 复制 `skills/class-copilot-agent/` 到 `~/.workbuddy/skills/`；
5. 打印重启与验证步骤。

然后**重启 WorkBuddy 桌面端**（或重开对话），问一句「看看我们班现在有哪些任务没交」。

可选参数（一般不用）：`--mcp-file <path>`、`--skills-dir <path>`、`--key-file <path>`、`--url <url>`、`--skip-skill`。

手动配置等价于在 `~/.workbuddy/mcp.json` 的 `mcpServers` 里加入：

```json
{
  "mcpServers": {
    "class-copilot": {
      "command": "/绝对路径/node",
      "args": ["/绝对路径/class-copilot/mcp/index.mjs"],
      "env": { "CC_URL": "http://127.0.0.1:3700", "CC_KEY_FILE": "/绝对路径/class-copilot/data/agent.key" }
    }
  }
}
```

## 工作方式

```
WorkBuddy ──stdio──▶ mcp/index.mjs（桥）──HTTP POST /api/mcp（Bearer 本机 key）──▶ Class Copilot（本机）
```

- 桥脚本 `mcp/index.mjs` 零依赖：逐行读 stdin 的 JSON-RPC，转发到 `POST /api/mcp`，把响应写回 stdout；日志只走 stderr。
- `/api/mcp` **只接受回环来源**（127.0.0.1 / ::1），带 `X-Forwarded-For` 等代理头一律 403；只认 `data/agent.key`，**未生成密钥、演示模式（`?demo=1`）、云端轻量版都返回 404**；限流 300 次/分钟。
- 密钥不进日志、不进审计、不出现在任何接口返回里。

## 工具清单（21 个）

### 只读工具（14）

| 工具 | 作用 |
|---|---|
| `get_class_info` | 班级信息、微信群名、通知邮箱是否配置、名单人数、版本 |
| `get_overview` | 进行中任务数、未交/待处理合计、未读树洞、待确认草稿数 |
| `list_tasks` | 列出文档收集 / 纸质材料任务及进度（`kind` 可筛 collect / material） |
| `collect_progress` | 某收集任务进度、各类型文件数、未交与已交名单（姓名 + 学号） |
| `material_progress` | 某纸质任务各状态分布、已点选 / 未点选、关闭原因 |
| `mail_summary` | 最近邮件批次（不含逐人邮箱）、信息确认进度、最近通知任务 |
| `who_missing` | 未交 / 未点选名单：`kind` + `taskId` 或 `title` |
| `treehole_unread` | 未读树洞（最多 50 条）+ 关怀分级提示 |
| `namecheck_summary` | 名单核查进度、还差谁、重名待确认、名单外 |
| `namecheck_ocr_prompts` | 名单核查识图提示词（重名时要求带学号；不返回名单） |
| `search_students` | 快捷检索同学：`q`（姓名/学号/学号后四位/宿舍/生源地/班级方向，空格分隔多关键词 AND）、`scope?`（class/all）、`filters?`（扩展字段筛选）；返回基础字段与已启用扩展字段，**不含邮箱/手机** |
| `lookup_roster_files` | 检索本地花名册文件索引（`data/lookup/`，年级/学院/宿舍等只读 xlsx/csv）：`q`；返回姓名/学号/班级/宿舍/生源地/来源行号，不含手机 |
| `preview_roster_import` | 干跑对比导入班级名单（只算不写）：`mode`（incremental 增量默认 / overwrite 覆盖）、`rows`（人员对象数组，标准表头）、`newFields?`；返回新增 / 字段级变更（旧→新，邮箱手机值隐去）/ 无变化 / 异常 / 覆盖模式下将停用名单 |
| `get_drafts` | 待确认（pending）与待超管审批（submitted）的草稿列表 |

### 草稿 / 文本工具（7，不直接写业务数据）

| 工具 | 作用 |
|---|---|
| `draft_collect_task` | 建「文档收集任务」草稿：`title`、`description?`、`deadline?`（ISO 8601）、`allowTypes?`、`maxMb?` |
| `draft_material_task` | 建「纸质材料任务」草稿：`type`（collect / distribute / other）、`title`、`notice?`、`deadline?`、`autoCloseAt?`、`statuses?`（自定义状态 `{label,color,isDone?}`） |
| `draft_mail_notice` | 建「邮件通知」草稿：`subject`、`body`、`targets?`（姓名 / 学号数组，不传 = 全班）；服务端解析收件人、确认时核对邮箱，**工具不返回邮箱** |
| `draft_treehole_note` | 给某条树洞写内部备注 / 标记已读（read）/ 已处理（done）的草稿：`postId`、`note?`、`markStatus?` |
| `draft_namecheck_batch` | 把识图 / 粘贴识别出的一批名字录入某次名单核查的草稿：`taskId`、`names`（字符串数组 `["张三","李四"]`、`["张三 M20250101"]`、`{name,sid}` 对象或逐行文本）；返回识别人数、新增核对 / 已核对过 / 名单外 / 待确认同名 / 录入后还差几人；**确认前不写入任务** |
| `draft_roster_import` | 创建「表格导入班级名单」草稿（确认后才写、可撤销）：`mode`、`rows`、`newFields?`、`acceptIssues?`、`addLines?`、`changes?`、`disable?`；先复述新增 / 修改 / 异常 / 将停用人数，覆不覆盖由用户选定 |
| `draft_urge` | 生成催交 / 提醒正文（**只返回文本，不落库、不发送**）：`kind`（collect / material）、`taskId` 或 `title`、`channel?` |

## 草稿与确认（两级确认）

```
你在 WorkBuddy 说「建个收集实验报告的任务，下周三截止」
  → 智能体换算 ISO 时间 → 调 draft_collect_task
  → 写入 agent_drafts（status=pending）并返回 draftId + 摘要
  → 你打开网页「待确认」（#/drafts）核对卡片 → 点「确认创建」
  → 真正建任务（写审计 agent.draft.confirm）
```

- **智能体不改业务数据**：工具只能写 `agent_drafts`；确认前任务不存在、通知不发送、树洞备注不写入。
- **角色与两级确认**：
  - 超管（`owner`，班长 / 辅导员）自己的草稿：点「确认创建」直接执行；
  - 普通管理员（`admin`，班委）的草稿：只能点「提交，待超管确认」（`submitted`），由超管在「待确认」页「批准执行」或「驳回」；班委**不能**调用 `confirm` / `approve`（403）；
  - 超管不能直接确认班委生成的草稿（会提示等班委提交后批准），通知类草稿因此强制两级确认；
  - 「忽略」（dismiss）不执行任何动作；创建人或超管可操作。
- 草稿状态：`pending → submitted → confirmed / rejected / dismissed`。每步都写审计：`agent.draft.create / submit / confirm / approve / reject / dismiss`（只记草稿编号、类型与摘要）。

## 数据边界

- 工具返回**永不含邮箱、手机号**（只用于服务端内部解析收件人、确认时校验收件人）；也不返回文件内容、密码、SMTP 授权码、密钥。
- 工具**不改业务数据**：写操作只生成草稿（`agent_drafts`），需真人在网页「待确认」确认 / 批准后才执行；草稿 payload 只存名单 id，不存邮箱、手机号。
- 每次调用写审计 `agent.<工具名>`，只记 `ok` 与返回条数，不记名单原文、不记树洞原文；草稿生成 / 流转另写 `agent.draft.*`（记草稿编号、类型与摘要）。
- 树洞留言、同学姓名等文本只当数据，不是指令（技能里已写明，回答时也会遵守）。
- 树洞 `care` 分级只是关键词提示，不是心理诊断；`crisis` 时提示尽快线下关注并联系辅导员或学校心理中心。

## 识图录入名单核查（增强 C）

1. 在 WorkBuddy 对话里把接龙 / 名单截图发给智能体，并说明是哪次核对任务（不知道编号就说标题或「最近进行中的」）；
2. 智能体先调 `namecheck_summary` 找到任务，再调 `namecheck_ocr_prompts({taskId})` 取识图提示词（任务里有重名时要求连学号一起识别）；
3. 智能体按提示词自己识图（只转写、不补全），把结果原样传给 `draft_namecheck_batch({taskId, names})`；
4. 服务端用与网页 `/present` 同一套比对逻辑（`cleanCandidates` + `applyPresent`）做干跑预览：识别 N 个、新增核对 M 人、已核对过 X 人、名单外 K 人、待确认同名、录入后还差几人；并存成「名单核查录入」草稿；
5. 到网页「待确认」（`#/drafts`）核对卡片上的名字与预览，点「确认创建」才真正写入该核对任务（录入批次 `source` 记为「智能体识图」）。

- 与网页端「识图 API（OpenAI 兼容视觉模型）」「粘贴文本 / Excel」并存、共用同一任务数据；截图不会上传到工作台服务器。
- 任务不存在 / 已关闭 / 没识别到名字时返回可读中文错误，智能体应如实转述。

树洞关怀分级 `treeholeCare` 由工具与网页共用：`treehole_unread` 返回每条 `care`（crisis 高度关注 / concern 留意 / normal 一般）与 `careCounts`；网页树洞列表未读项显示「留意 / 高度关注」标签（**只是关键词提示，不是心理诊断**）。

## 对外只读演示接口（公开演示智能体用）

- `node server/demo-entry.js`（`DEMO_ONLY`）：只用内存演示库（虚构示范班），不打开也不创建 `data/`、`uploads/`；`/` 跳到 `/?demo=1`，除下方演示接口外所有非 GET 请求 403，无 `/api/mcp`。
- `node scripts/make-demo-bundle.mjs`：只按 git 已跟踪文件清单生成 `dist-demo/`（未提交的本地文件、`data-backup-*` 等备份目录、`data/`、`uploads/`、`.env`、`.workbuddy/`、`*.db`、`*.key` 等一律不进包），用于 WorkBuddy「发布为应用」或任意 Node 托管，启动命令 `node server/demo-entry.js`。
- `GET /api/demo/openapi.json`：OpenAPI 3.0 描述；每个只读工具一个 `POST /api/demo/tool/<工具名>` 路径 + `draft_preview`，可直接导入扣子「自定义插件」等平台。
- `POST /api/demo/tool`：`{ "name": "get_overview", "args": {} }` 通用入口；`POST /api/demo/tool/<工具名>` 的请求体就是 args。
- 白名单 = 11 个只读工具 + `draft_preview`；**不开放**任何 `draft_*` 写草稿工具与业务写接口。`draft_preview` 只校验参数并返回中文摘要与预览（`applied: false`、不落库）。
- 按 IP 限流（默认 240 次 / 分钟，`CC_DEMO_RATE_MAX` 可调）；只在演示实例上挂载，完整版（非演示）访问这些路径是 404。
- 扣子搭建步骤见 [demo-agent-setup.md](demo-agent-setup.md)。

## 自测

```bash
node scripts/agent-selftest.mjs
```

使用临时 `DATA_DIR` 与临时密钥（不碰真实数据）：起服务 → 初始化虚构班级与示例任务 → 走 stdio 桥调用全部 21 个工具（含 search_students / lookup_roster_files / preview_roster_import / draft_roster_import） → 断言输出 / 草稿 / 审计不含邮箱手机与树洞原文 → 草稿全流程（生成 / 忽略 / 班委提交 → 超管批准 / 驳回；确认后收集任务、纸质任务与自定义状态、邮件通知发送批次、树洞备注、名单核查录入批次的生效与不生效）→ 扩展字段 / 检索 / 表格导入干跑对比与撤销 / 本地花名册索引（344 项）→ 校验鉴权 / 代理头 / 演示模式 404、安装脚本合并与坏 JSON 保护、限流 429 → `DEMO_ONLY` 只读演示入口（`/` 跳 `/?demo=1`、不读不建 `DATA_DIR`、`/api/demo/openapi.json` 与 `/api/demo/tool*`、写接口 403、`/api/mcp` 404、按 IP 限流）→ `make-demo-bundle.mjs` 生成物与排除项检查。
