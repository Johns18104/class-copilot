# 邮箱通道参考（WorkBuddy AI 邮箱 / Agent Mail）

邮箱任务不需要截图、键鼠、PowerShell 或浏览器，只需要调用本机 WorkBuddy 已连接的 **Agent Mail（WorkBuddy AI 邮箱）** 发信工具。全流程目标是 3~4 次工具调用完成：`GetMe` → `SendMessage` → 写回回执。

## 先看清任务

`GET <服务地址>/api/notify/job/<token>` 返回的 `job` 里与邮箱有关的关键字段：

- `channel: "email"`，`kind: "remind" | "test"`；
- `subject`：邮件主题，**原文照用**；
- `message`：邮件正文，**原文照用**；`footer`：正文末尾必须追加的落款，原文照用；
- `targets: [{ rosterId, name, studentNo, email }]`：
  - `kind=remind`：所有未交同学，`email` 都应非空；任何一个 `email` 为空/格式非法 → **不发送**，写回 `failed`，detail 列出缺邮箱的姓名；
  - `kind=test`：只有一个目标（就是班长通知邮箱），`groupName` 也是这个邮箱；
- `className` / `school` 只在写回回执的 `detail` 里用于说明，不要改正文。

## 发送步骤

1. **确认 AI 邮箱可用**
   - 调用 Agent Mail 连接器的 `GetMe`。拿到当前绑定的发件地址（形如 `xxxx@agent.qq.com`）和可用状态即可，不要把完整返回贴进对话。
   - 若没有 Agent Mail 工具、或 `GetMe` 报未连接/未授权/失败：**不发送**，写回 `failed`，detail「本机 WorkBuddy 未连接 AI 邮箱（Agent Mail）」；不要改用别的邮箱、SMTP 或让用户配密码。
   - 若返回里能看到每日发送配额已用尽或不足 1 封：写回 `failed`，detail「WorkBuddy AI 邮箱今日配额不足」。
2. **组装唯一一封邮件**
   - `to`：
     - `kind=test` → `[{ "email": targets[0].email }]`；
     - `kind=remind` → `[{ "email": <GetMe 返回的发件地址> }]`（发给自己，**不要**把学生邮箱放 To）。
   - `bcc`：
     - `kind=remind` → `targets.map(t => ({ email: t.email.trim().toLowerCase(), name: t.name }))`，全部收件人放这里；
     - `kind=test` → 不传或传空数组。
   - `cc`：永远不传。
   - `subject`：`job.subject` 原文（去掉首尾空白可以，不改字）。
   - `body`：`job.message` + `"\n\n"` + `job.footer`（纯文本，`body_format: "PLAIN"`）。
     - 例：`job.message` 以「请尽快打开班级收集页上传：https://…」结尾，下一段就是「本邮件由「…」班级工作台通过 WorkBuddy AI 邮箱自动发出，请勿直接回复。」
     - 不改正文、不加称呼/落款/附件、不把老师/同学加进收件人。
   - **整批任务只发一封**（BCC 算一封），不拆成逐人邮件；一封就能发完全部提醒，也只占 1 封每日配额。
3. **调用发信工具（Agent Mail 的 SendMessage / 发邮件）**
   - 只传上面的字段；不传附件、不传 `raw` 之类绕过参数。
   - 工具的确认机制：页面上的「确认」已经是用户的发送决定。若工具直接发出，继续下一步；若工具返回需要确认（CONFIRMATION_REQUIRED / 确认卡片），这是平台强制的发信确认——按工具要求让用户在 WorkBuddy 里点确认这一封即可（不用回聊天再问「要不要发」）。用户拒绝确认或确认超时 → 写回 `failed`，detail「邮件发送未获确认」；**不要绕过确认去换通道/换账号**。
   - 成功：工具返回发送成功（含 message id 等）。
   - 明确失败（参数错误、收件人非法、配额错误、连接器错误）：读错误信息；只有明确是临时网络错误且尚未发出时，才可原参数重试 **1 次**。已发出或超时无结果 → **不要重发**，写回 `failed` 并在 detail 写明「发送结果未确认，重试前请先查已发邮件」；不要把没确认的收件人写进 `sent`。
4. **写回回执**
   - `POST <服务地址>/api/notify/job/<token>/receipt`（令牌同上；中文 JSON 建议写 UTF-8 临时文件 + `curl.exe --data-binary "@文件"`）：
     - 成功且 `remind`：`{ "status": "sent", "detail": "已通过 WorkBuddy AI 邮箱 BCC 群发 3 人", "sent": ["李二","王三"], "failed": [] }`
     - 成功且 `test`：`{ "status": "sent", "detail": "测试邮件已发送到 you@example.com（WorkBuddy AI 邮箱）", "sent": ["通知邮箱"], "failed": [] }`
     - 失败：`{ "status": "failed", "detail": "原因一句话", "sent": [], "failed": [{ "name": "…", "reason": "…" }] }`
   - 回执接口 409 表示已写回过或已取消：不再做任何发送。
5. **汇报**：只发一次结果——发给谁（人数 / 测试邮箱）、主题、回执状态与 detail、是否 BCC；失败逐条原因。不贴邮箱凭据、不贴令牌、不贴 GetMe 完整返回。

## 硬停（立刻写回 `failed`，不重试、不换通道）

- 任务不是 `queued` 或 `alreadyHandled === true`；
- 没有 Agent Mail 工具 / 连接器未授权；
- 任一收件人 `email` 缺失或非法（remind）；
- `subject` / `message` 为空；
- 日配额不足（50 封/天，本任务只需 1 封）；
- 确认被拒、工具报权限/风控/收件人被拒；
- 一次明确失败后重试 1 次仍失败。

## 注意

- 同学邮箱只在 BCC 里，正文以 `job.message` 为准；不要在回执 detail 或汇报里逐个贴出同学邮箱。
- 邮箱任务没有「先发 1 封试水」流程：`remind` 是一封 BCC 群发（一封即全部），`test` 本身就是测试邮件。
- 同一时间只执行一条通知任务；连续不同任务之间不要抢跑，完成写回再做下一条。
