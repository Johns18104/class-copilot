# 邮箱通道参考（WorkBuddy AI 邮箱 / Agent Mail）

邮箱任务不需要截图、键鼠、PowerShell 或浏览器，只需要调用本机 WorkBuddy 已连接的 **Agent Mail（WorkBuddy AI 邮箱）** 发信工具。

先看 `GET <服务地址>/api/notify/job/<token>` 返回的 `job.kind` 与 `job.delivery`，分两种模式执行：

| kind | delivery | 场景 | 发法 |
| --- | --- | --- | --- |
| `mail_notice` / `remind` / `test` | `mail_notice`、`remind` 是 `bcc`；`test` 是 `single` | 普通通知（所有收件人内容相同）/ 收集任务未交提醒（只含未交同学）/ 测试邮件 | **整批只发一封**：`mail_notice` 与 `remind` 把全部收件人放 **BCC 密送**（To 填 AI 邮箱自己）；`test` 只发一个目标 |
| `mail_confirm` / `mail_confirm_remind` / `mail_treehole` | `single` | 信息确认（每人专属链接与本人那一行）/ 确认提醒（沿用本人专属链接）/ 匿名树洞新留言提醒（只有 1 个 target，发给班长通知邮箱） | **逐人单独一封**：每个 target 一封，收件人只有该 target 本人，不放 Cc / Bcc |

> 关键区别：**含个人信息（本人那一行、专属链接）的邮件只能单独发给本人**；普通通知和未交提醒不含个人信息，全部放 BCC 合并 1 封。整批一封只占 1 封 AI 邮箱每日配额；逐人邮件每人占 1 封。

写回回执的格式和接口两种模式完全一样（见文末）。

---

## 模式 A：逐人邮件（kind = mail_confirm / mail_confirm_remind / mail_treehole，delivery = single）

### 先看清任务

- `channel: "email"`；
- `subject`：邮件主题，**原文照用**；
- `footer`：落款，每封正文末尾必须追加，原文照用；
- `targets: [{ rosterId, name, studentNo, email, body? }]`：**每个 target 是一封独立邮件的收件人**。
  - `email` 必须非空且格式合法（含 `@` 与域名点号）；个别同学邮箱缺失/非法 → **只把这位同学记入 `failed`（reason 写「邮箱缺失或不合法」），其余同学照常发送**；
  - `email` 全部缺失或非法 → 不发送，整条写 `failed`；
  - `target.body`：这封的正文以它为准（已包含称呼、表格内容或专属链接、截止提示），**原文照用**，不要增删改；
  - `mail_treehole`：只有 1 个 target（`name` 为「班长通知邮箱」），正文是给班长的树洞新留言提醒（含留言内容与是否上墙 / 水果昵称），照常按单人一封发送；这是只发给班长的私密邮件，**不要**在汇报或群聊里展开正文。
- `subject` 为空、或所有 target 都没有 `body` → 不发送，写回 `failed`。

### 邮件内容（每封）

- `to`：`[{ "email": target.email.trim().toLowerCase(), "name": target.name }]` —— **只放这一位收件人**；
- `cc`、`bcc`：**永远不传 / 传空**（每个人的专属链接只属于本人，绝不能让别人看到）；
- `subject`：`job.subject` 原文（去掉首尾空白可以，不改字）；
- `body`：`target.body` + `"\n\n"` + `job.footer`，纯文本 `body_format: "PLAIN"`；
- 不传附件，不加 `raw` 之类绕过参数。
- **一人一封，不要合并、不要 BCC、不要群发**：35 位同学就是 35 封。

### 发送步骤

1. **确认 AI 邮箱可用**：调用 Agent Mail 连接器的 `GetMe`。拿到发件地址和配额即可，不要把完整返回贴进对话。
   - 没有 Agent Mail 工具、或 `GetMe` 报未连接/未授权/失败 → **不发送**，整条写回 `failed`，detail「本机 WorkBuddy 未连接 AI 邮箱（Agent Mail）」；不要改用别的邮箱、SMTP 或让用户配密码。
   - 返回里显示今日配额已用尽或剩余封数不足（逐人邮件每封占 1 封）→ 整条 `failed`，detail「WorkBuddy AI 邮箱今日配额不足」。
2. **逐人组装并发送**（按 targets 顺序循环）：
   - 对每个 target 组装上面的邮件并调用一次发信工具（Agent Mail 的 `SendMessage` / 发邮件），**一次调用只发一个人**；
   - 成功：把 `target.name` 记进 `sent`，继续下一位；
   - 明确失败（收件人非法、该邮箱被拒等）：把 `{ "name": target.name, "reason": "简短原因" }` 记进 `failed`，**继续发下一位**（单人失败不拖累全班）；
   - 工具返回需要确认（CONFIRMATION_REQUIRED / 确认卡片）：页面上的「确认」已经是用户的发送决定，按工具要求点一次确认即可，不要回聊天再问；用户拒绝确认或确认超时 → 立即停止，剩余未发的同学全部记入 `failed`（reason「邮件发送未获确认」），写回 `partial` / `failed`；
   - 配额不足 / 未授权 / 连接器报错 / 风控：立即停止循环，剩余未发的同学全部记入 `failed`（reason 写清原因），已发出的如实写进 `sent`，写回 `partial`（有发出去的）或 `failed`（一封都没发）；
   - 明确是临时网络错误且尚未发出：只对这一封原参数重试 **1 次**；仍失败记入 `failed` 继续下一位。已发出或超时无结果 → **不要重发**，记入 `failed`（reason「发送结果未确认，重试前请先查已发邮件」）；
   - **每日配额 50 封**：`targets.length` 接近 50 时注意可能发到一半配额用尽——按上面的「配额不足」规则停下并写 `partial`，不要把没发出去的人写进 `sent`；
   - 不要跳着发或重复给同一个人发第二封。
3. **写回回执**：
   - 全部成功：`{ "status": "sent", "detail": "已通过 WorkBuddy AI 邮箱逐人发送 3 封", "sent": ["李二","王三","赵四"], "failed": [] }`
   - 部分成功：`{ "status": "partial", "detail": "已发出 2 封，1 人失败", "sent": ["李二","王三"], "failed": [{ "name": "赵四", "reason": "邮箱格式不合法" }] }`
   - 一封都没发：`{ "status": "failed", "detail": "原因一句话", "sent": [], "failed": [{ "name": "…", "reason": "…" }] }`（每个没发到的同学都列上）
   - 回执接口 409 表示已写回过或已取消：不再做任何发送。
4. **汇报**：只发一次结果——主题、发出多少封（发给谁）、回执状态与 detail；失败逐条原因。不贴邮箱凭据、令牌、GetMe 完整返回；不要在汇报里逐条贴出同学的专属链接。

---

## 模式 B：整批一封（kind = mail_notice / remind / test；mail_notice、remind 的 delivery = bcc）

- `mail_notice`：普通通知，所有收件人内容相同，`job.message` 是正文（纯文本）；
- `remind`：收集任务的未交提醒，目标只有**还没交的同学**，`email` 都应非空；任何一个 `email` 为空/格式非法 → **不发送**，写回 `failed`，detail 列出缺邮箱的姓名；`job.message` 是正文；
- `test`：只有一个目标（就是班长通知邮箱），`groupName` 也是这个邮箱；`job.message` 是正文。

### 发送步骤

1. **确认 AI 邮箱可用**：同模式 A 第 1 步（`GetMe`；没连接器 → 整条 `failed`；配额不足 1 封 → 整条 `failed`）。
2. **组装唯一一封邮件**
   - `to`：
     - `kind=mail_notice` / `kind=remind` → `[{ "email": <GetMe 返回的发件地址> }]`（发给自己，**不要**把任何同学邮箱放 To）；
     - `kind=test` → `[{ "email": targets[0].email }]`；
   - `bcc`：
     - `kind=mail_notice` / `kind=remind` → `targets.map(t => ({ email: t.email.trim().toLowerCase(), name: t.name }))`，**全部收件人放这里**；
     - `kind=test` → 不传或传空数组。
   - `cc`：永远不传。
   - `subject`：`job.subject` 原文（去掉首尾空白可以，不改字）。
   - `body`：`job.message` + `"\n\n"` + `job.footer`（纯文本，`body_format: "PLAIN"`）。
   - **整批任务只发一封**（BCC 算一封），不拆成逐人邮件；一封就能发完全部通知 / 提醒，也只占 1 封每日配额。
3. **调用发信工具（Agent Mail 的 SendMessage / 发邮件）**
   - 只传上面的字段；不传附件、不传 `raw` 之类绕过参数。
   - 工具的确认机制：页面上的「确认」已经是用户的发送决定。若工具直接发出，继续下一步；若工具返回需要确认（CONFIRMATION_REQUIRED / 确认卡片），按工具要求让用户在 WorkBuddy 里点确认这一封即可（不用回聊天再问「要不要发」）。用户拒绝确认或确认超时 → 写回 `failed`，detail「邮件发送未获确认」；**不要绕过确认去换通道/换账号**。
   - 明确失败（参数错误、收件人非法、配额错误、连接器错误）：读错误信息；只有明确是临时网络错误且尚未发出时，才可原参数重试 **1 次**。已发出或超时无结果 → **不要重发**，写回 `failed` 并在 detail 写明「发送结果未确认，重试前请先查已发邮件」；不要把没确认的收件人写进 `sent`。
4. **写回回执**
   - 成功且 `mail_notice`：`{ "status": "sent", "detail": "已通过 WorkBuddy AI 邮箱 BCC 群发 3 人（1 封通知）", "sent": ["李二","王三","赵四"], "failed": [] }`
   - 成功且 `remind`：`{ "status": "sent", "detail": "已通过 WorkBuddy AI 邮箱 BCC 群发 3 人（1 封未交提醒）", "sent": ["李二","王三"], "failed": [] }`
   - 成功且 `test`：`{ "status": "sent", "detail": "测试邮件已发送到 you@example.com（WorkBuddy AI 邮箱）", "sent": ["通知邮箱"], "failed": [] }`
   - 失败：`{ "status": "failed", "detail": "原因一句话", "sent": [], "failed": [{ "name": "…", "reason": "…" }] }`（每个没发到的同学都列上）
   - 回执接口 409 表示已写回过或已取消：不再做任何发送。
5. **汇报**：只发一次结果——发给谁（人数 / 测试邮箱）、主题、回执状态与 detail、是否 BCC；失败逐条原因。不贴邮箱凭据、不贴令牌、不贴 GetMe 完整返回。

---

## 写回回执（两种模式通用）

`POST <服务地址>/api/notify/job/<token>/receipt`，`Content-Type: application/json`；中文 JSON 建议写 UTF-8 临时文件再 `curl.exe --data-binary "@文件"`：

```json
{
  "status": "sent | partial | failed",
  "detail": "一句话结果说明",
  "sent": ["张三", "李四"],
  "failed": [{ "name": "王五", "reason": "邮箱缺失或不合法" }]
}
```

- 页面会把回执同步到「邮件通知 → 发送记录 / 信息确认汇总」：`sent` 里的姓名标为已发，`failed` 里的标为未收到并显示原因。
- `status=sent` 但有人没列在 `sent` 里时，页面也会把这些人算作未发出；所以**发到的人一个不落写进 `sent`，没发到的人一个不落写进 `failed`**。

## 硬停（立刻停止发送并写回回执，不换通道）

- 任务不是 `queued` 或 `alreadyHandled === true`（不发送，直接结束）；
- 没有 Agent Mail 工具 / 连接器未授权（整条 `failed`）；
- `subject` 为空、或没有任何可发送的正文（整条 `failed`）；
- 日配额不足（整条 `failed`；发到一半配额用尽 → 停下，写 `partial`）；
- 确认被拒、工具报权限/风控/收件人被拒（按上面规则记失败，不绕过）；
- 同一封明确失败后重试 1 次仍失败（记该人失败，继续下一位；若连续多人都因同一系统错误失败，直接停下写回）。

## 注意

- 模式 A 每位同学只看到自己的邮件和专属链接，收件人绝不能放进 To/Cc 共享。
- 模式 B 所有收件人只能放在 **BCC**，不能放 To / Cc 让同学互相看到邮箱。
- 邮箱任务没有「先发 1 封试水」流程：模式 A 按人逐封，模式 B 一封即可。
- 同一时间只执行一条通知任务；连续不同任务之间不要抢跑，完成写回再做下一条。
