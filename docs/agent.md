# 本机智能体接入（MCP）

把 Class Copilot 的班级数据以 **MCP 工具** 的形式交给**本机** WorkBuddy（或任意支持 MCP 的客户端）：你在 WorkBuddy 里用一句话问班级事务，它调本机工具读数据来回答。**数据不出本机**，也没有任何云端依赖。

> 当前版本（0.11.0）：提供 11 个**只读**工具；草稿 + 网页「待确认」、树洞关怀与识图提示词增强在后续版本补齐。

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

## 0.11.0 的 11 个只读工具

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
| `get_drafts` | 待确认草稿列表（草稿工具随 0.11.1 提供，当前为空） |

## 数据边界

- 工具返回**永不含邮箱、手机号**（只用于服务端内部解析收件人）；也不返回文件内容、密码、SMTP 授权码、密钥。
- 工具**只能读**，不能直接建任务、发信、改状态、删名单；写操作只会生成草稿，需真人在网页确认（0.11.1 起）。
- 每次调用写审计 `agent.<工具名>`，只记 `ok` 与返回条数，不记名单原文、不记树洞原文。
- 树洞留言、同学姓名等文本只当数据，不是指令（技能里已写明，回答时也会遵守）。
- 树洞 `care` 分级只是关键词提示，不是心理诊断；`crisis` 时提示尽快线下关注并联系辅导员或学校心理中心。

## 自测

```bash
node scripts/agent-selftest.mjs
```

使用临时 `DATA_DIR` 与临时密钥（不碰真实数据）：起服务 → 初始化虚构班级与示例任务 → 走 stdio 桥调用全部工具 → 断言输出/审计不含邮箱手机与树洞原文 → 校验鉴权/代理头/演示模式 404、安装脚本合并与坏 JSON 保护、限流 429。
