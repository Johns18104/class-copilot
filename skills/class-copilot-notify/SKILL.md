---
name: class-copilot-notify
description: 执行 Class Copilot 班级工作台发出的通知任务（微信用语：打开班级微信群真实 @ 未交同学并发送提醒）。当用户提示里出现「[Class Copilot 通知任务]」、`/api/notify/job/<token>` 或任务令牌时触发。
---

# Class Copilot 通知任务执行器

页面上的「确认」就是真人发送决定。**不要再用聊天确认一遍**，拿到任务后直接执行；页面会盯着回执，执行完把结果写回。

## 执行步骤

1. **拉取任务**（不要打印完整令牌到截图里）
   - `GET <服务地址>/api/notify/job/<token>`
   - 返回 `job`：`status`、`channel`、`groupName`、`message`、`targets: [{rosterId,name,studentNo}]`、`className`、`taskTitle`、`studentLink`、`skillDir`。
   - 若请求返回 404 / 410，或 `job.status !== 'queued'`、`job.alreadyHandled === true`：**不要发送**，结束并告诉用户「这条通知已处理过或已取消」。
2. **按渠道读参考文档**
   - `channel: wechat`：Windows 读 `references/wechat-windows.md`；macOS 读 `references/wechat-mac.md`。
   - `channel: email`：读 `references/mail.md`（当前版本页面只开放微信群，遇到 email 按文档处理或直接写回 failed）。
3. **发送前三条硬规则（宁可停下，不可猜）**
   - **群名逐字一致**：只接受显示名去掉末尾 `(数字)` 人数后缀后与 `job.groupName` 完全相同的群。找不到群、或存在多个同名群 → **不发送**，写回 `failed`，detail 写明原因（例如「没找到群名完全一致的群：xxx」）。**不许新建群、不许改发私聊替代。**
   - **目标逐个可确认**：`targets` 里每个人在选人弹窗或群成员里必须能唯一确认。某人找不到、或出现多个同名候选 → 该人记为 `failed`（reason 写清楚），**绝不盲选**；如果一个人都无法确认 → 整条 `failed`，不发任何消息。
   - **不改内容、不发额外对象**：正文只用 `job.message` 原文；除下面的真实 @ 编排与末尾 WorkBuddy 戳之外不改一个字，不 @、不私聊 `targets` 以外的人。
4. **编排正文（微信）**
   - 先逐个插入**真实 @**（走选人弹窗，具体操作见对应平台参考文档），再粘贴 `job.message` 原文；最后另起一行加戳「（本条通知由 WorkBuddy 自动发送）」。
   - `job.message` 里若本身带有 `@` 字符，随正文一起粘贴，不要触发选人弹窗。
5. **发送并核对**
   - 发送前截图核对：群名、输入框内容（@ 名单 + 正文，无漏字）。
   - 点「发送」按钮（回车可能不触发），发完截图确认绿色气泡出现。
   - 截图存放目录：Windows `%TEMP%\class-copilot-notify\`；macOS `/tmp/class-copilot-notify/`（先 `mkdir -p`）。
6. **写回回执**（必须做）
   - `POST <服务地址>/api/notify/job/<token>/receipt`，`Content-Type: application/json`：

   ```json
   {
     "status": "sent | partial | failed",
     "detail": "一句话结果说明",
     "sent": ["张三", "李四"],
     "failed": [{ "name": "王五", "reason": "群成员里没找到这个人" }]
   }
   ```

   - 全部目标都 @ 到并发出 → `sent`；部分发出/有人未确认 → `partial`；一条都没发 → `failed`。
   - 回执接口返回 409：说明这条任务已经写回过或已取消，**不要再发一次**，直接汇报。
   - 写回失败（服务连不上）→ 在对话里把回执 JSON 原样贴给用户，让他手动重试。
7. **汇报给用户**：发到哪个群、@ 了谁、什么时间、回执状态、截图路径；有失败项逐条说明原因。

## 异常即停

任何一步出现以下情况，立刻停止操作，写回 `failed` / `partial` 回执并说明原因，不要反复尝试：

- 微信未登录、窗口状态异常、找不到「发送」按钮、发出去的是错群或错人
- 扫码/安全验证/风控提示
- 同名候选无法唯一判断
- 本轮已经重试超过 1 次仍失败

不要为了「发成功」而跳过核对、编造回执，或把没发的人的姓名写进 `sent`。
