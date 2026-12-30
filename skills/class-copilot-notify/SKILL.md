---
name: class-copilot-notify
description: 执行 Class Copilot 班级工作台发出的通知任务：微信用语时打开班级微信群真实 @ 未交同学并发送提醒；邮箱任务用 WorkBuddy AI 邮箱（Agent Mail）给未交同学发未交提醒，或发送测试邮件。当用户提示里出现「[Class Copilot 通知任务]」、`/api/notify/job/<token>` 或任务令牌时触发。
---

# Class Copilot 通知任务执行器

页面上的「确认」就是真人发送决定。**不要再用聊天确认一遍**，拿到任务后直接执行；页面会盯着回执，执行完把结果写回。

## 省时省 token（和下面的硬规则一起执行）

- **只读两份文档**：本文件 + 任务里 `referencePath` 指向的那一份（微信按平台是 `wechat-windows.md` / `wechat-mac.md`，邮箱是 `mail.md`）。不读其它技能或参考文档，不联网搜索，不加载通用桌面控制教程。
- **邮箱任务不需要截图、键鼠或 PowerShell**：按 `mail.md` 调邮箱工具发信即可。
- **微信任务少截图、截小图**：只截微信窗口区域并缩到宽 ≤ 1100 px（Windows 用技能自带的 `scripts\win-shot.ps1`，macOS 用 `scripts/mac-shot.sh`，或等价裁剪 + 缩放），不截全屏。能用命令输出、剪贴板或控件文本确认的就不截图。
- **只在检查点停**：进群核对群名 1 张、正文和 @ 全部填完 1 张、发出后确认气泡 1 张；不要每一步都「看一眼 → 动一下」。@ 选人时看候选弹窗的裁剪图即可。
- **合并动作**：能一条命令连续做完的（激活微信 → 搜索 → 粘贴 → 进群）就一条命令做完再核对，减少来回轮次。
- **不汇报中间过程、不复述文档**：执行完一次性汇报。
- **硬停条件一旦命中立刻停**（找不到群、没有唯一候选、收件人邮箱缺失、工具无权限/配额不足、要求验证）：不要为了「再确认一下」反复搜索或反复截图、不要换通道硬发，直接写回 `failed` / `partial`。

## 执行步骤

1. **拉取任务**（不要打印完整令牌到截图里）
   - `GET <服务地址>/api/notify/job/<token>`
   - 返回 `job`：`status`、`channel`（`wechat` / `email`）、`kind`（`remind` 未交提醒 / `test` 测试邮件 / `mail_notice` 普通通知 / `mail_confirm` 信息确认 / `mail_confirm_remind` 确认提醒 / `mail_treehole` 匿名树洞新来信提醒）、`delivery`（`bcc` = 整批一封 BCC 密送 / `single` = 逐人单独一封）、`subject`（邮件主题）、`groupName`、`message`、`footer`、`targets: [{rosterId,name,studentNo,email,body?}]`、`className`、`school`、`taskTitle`、`studentLink`、`skillDir`、`skillPath`、`referencePath`、`platform`。
   - 若请求返回 404 / 410，或 `job.status !== 'queued'`、`job.alreadyHandled === true`：**不要发送**，结束并告诉用户「这条通知已处理过或已取消」。
2. **读参考文档（只读这一份）**
   - 直接读 `job.referencePath`（微信按本机平台给出 Windows / macOS 各一份；邮箱是 `references/mail.md`）。
3. **按渠道分流**
   - `channel: wechat` → 按下面的「微信群通道」执行（细节在 `job.referencePath`）。
   - `channel: email` → 按下面的「邮箱通道」执行（操作细节全在 `references/mail.md`）。

## 邮箱通道（channel=email）

> 细节、工具调用和参数以 `references/mail.md` 为准，这里只列不可违反的底线。

- **先看 `job.kind` / `job.delivery` 决定发法**：
  - `mail_notice`（普通通知）/ `remind`（未交提醒，只含未交同学）→ **整批只发一封**：全部收件人放在 **BCC 密送**（To 填 AI 邮箱自己），主题 = `job.subject` 原文，正文 = `job.message` 原文，空一行后追加 `job.footer` 原文；只占 1 封每日配额。不拆成多封、不加收件人、不加抄送。
  - `test`（测试邮件）→ 只发给 `targets[0].email` 一个人（1 封）。
  - `mail_confirm`（信息确认）/ `mail_confirm_remind`（确认提醒）/ `mail_treehole`（匿名树洞新来信提醒）→ **逐人单独一封**：`targets` 里每个收件人各发一封，To 只放该收件人本人，**不放 Cc / Bcc**；主题 = `job.subject` 原文，正文 = `target.body` 原文，空一行后追加 `job.footer` 原文；一人一封，不合并、不群发（每封占 1 封配额）。个别同学邮箱缺失/非法只记该人 `failed`，其余照发。`mail_treehole` 只有 1 个 target（`name` 为「班长通知邮箱」），正文是旧版树洞新留言提醒（含留言内容与是否上墙 / 水果昵称），照发即可；这是只发给班长的私密提醒，**不要**在汇报或群聊里展开正文。
- **收件人只能来自 `job.targets`**：每人必须有合法邮箱。`remind` 里任何一个邮箱缺失/非法就不发送整条 `failed`；逐人邮件里只把缺邮箱的人记 `failed`。普通通知与未交提醒的多个收件人只能放 **BCC**；信息确认 / 确认提醒 / 树洞提醒绝不把多位同学放进同一个 To / Cc 让彼此看见。
- **内容逐字照用**：主题 = `job.subject` 原文；正文按上面规则取原文（`target.body` 已含称呼/信息表/专属链接/截止提示，不要改写）；不改一个字，不加称呼、不添附件、不加入未在任务里的信息，也不要把 A 同学的链接发给 B 同学。
- **用本机 WorkBuddy 的 AI 邮箱（Agent Mail 连接器）发**：不换别的发件方式、不登录第三方邮箱、不写 SMTP。若连接器不可用或未授权 → `failed`（detail 写明原因）。每日配额 50 封（普通通知 / 未交提醒 BCC 合并只占 1 封，信息确认 / 确认提醒逐人每封占 1 封），逐人发送时接近上限要注意配额用尽，发到一半用尽就停下写 `partial`。
- **确认**：页面确认已表达发送决定；若发信工具本身仍弹出确认卡片，按工具提示点一次确认即可，不要回聊天里再问一遍。用户拒绝或工具报权限/配额错误 → 停止并如实写回执，不绕过、不换通道。
- **写回回执**：同上文回执格式；`sent` 填已发到的同学姓名（一个不落），`failed` 逐人写原因。detail 说明用了 WorkBuddy AI 邮箱、发送封数（逐人发送封数，或 BCC 合并 1 封的人数 / 测试邮件收件人）。

## 微信群通道（channel=wechat）

### 发送前三条硬规则（宁可停下，不可猜）

- **群名逐字一致**：只接受显示名去掉末尾 `(数字)` 人数后缀后与 `job.groupName` 完全相同的群。先看左侧会话列表，可见列表里没有再搜；搜索结果里没有逐字一致的群聊就**直接写回 `failed`**，不要换关键词反复搜。找不到群、或存在多个同名群 → **不发送**，写回 `failed`，detail 写明原因（例如「没找到群名完全一致的群：xxx」）。**不许新建群、不许改发私聊替代。**
- **目标逐个可确认**：`targets` 里每个人在选人弹窗或群成员里必须能唯一确认。某人找不到、或出现多个同名候选 → 该人记为 `failed`（reason 写清楚），**绝不盲选**；如果一个人都无法确认 → 整条 `failed`，不发任何消息。
- **不改内容、不发额外对象**：正文只用 `job.message` 原文；除下面的真实 @ 编排与末尾 WorkBuddy 戳之外不改一个字，不 @、不私聊 `targets` 以外的人。

### 编排正文

- 先逐个插入**真实 @**（走选人弹窗，具体操作见对应平台参考文档），再粘贴 `job.message` 原文；最后另起一行加戳「（本条通知由 WorkBuddy 自动发送）」。
- `job.message` 里若本身带有 `@` 字符，随正文一起粘贴，不要触发选人弹窗。

### 发送并核对

- 发送前截图核对：群名、输入框内容（@ 名单 + 正文，无漏字）。
- 点「发送」按钮（回车可能不触发），发完截图确认绿色气泡出现。
- 截图用窗口裁剪 + 缩小（宽 ≤ 1100 px），存放目录：Windows `%TEMP%\class-copilot-notify\`；macOS `/tmp/class-copilot-notify/`（先 `mkdir -p`）。

## 写回回执（必须做）

- `POST <服务地址>/api/notify/job/<token>/receipt`，`Content-Type: application/json`：

  ```json
  {
    "status": "sent | partial | failed",
    "detail": "一句话结果说明",
    "sent": ["张三", "李四"],
    "failed": [{ "name": "王五", "reason": "群成员里没找到这个人" }]
  }
  ```

- Windows 下中文 JSON 内联在命令行容易乱码：把 JSON 用 UTF-8 写进临时文件，再 `curl.exe -s -X POST "<url>" -H "Content-Type: application/json" --data-binary "@<文件>"`。

- 全部目标都发到 → `sent`；部分发到/有人未确认 → `partial`；一条都没发 → `failed`。
- 回执接口返回 409：说明这条任务已经写回过或已取消，**不要再发一次**，直接汇报。
- 写回失败（服务连不上）→ 在对话里把回执 JSON 原样贴给用户，让他手动重试。

## 汇报给用户

说清：发到哪个群 / 哪个邮箱（收件人数、是否 BCC）、发了谁、什么时间、回执状态、截图路径（邮箱任务无截图）；有失败项逐条说明原因，不编造、不把没发的人写进 `sent`。

## 异常即停

任何一步出现以下情况，立刻停止操作，写回 `failed` / `partial` 回执并说明原因，不要反复尝试：

- 微信未登录、窗口状态异常、找不到「发送」按钮、发出去的是错群或错人
- 扫码/安全验证/风控提示
- 同名候选无法唯一判断
- 邮箱连接器未连接/未授权、配额不足、收件人邮箱缺失或不合法、发信工具报错
- 本轮已经重试超过 1 次仍失败

不要为了「发成功」而跳过核对、编造回执，或把没发的人的姓名写进 `sent`。
