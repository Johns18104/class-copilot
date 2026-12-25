# 微信群发送 · macOS 参考

沿用已实测可用的做法（微信 4.x 桌面端 + Python Quartz `CGEventPost`），细节来自长期维护的 `wechat-mac-auto-send` 技能，这里写成只服务于 Class Copilot 通知任务的版本。

## 前提

- 微信桌面端已登录（`pgrep -f WeChat.app`）。
- WorkBuddy 已获「辅助功能 + 屏幕录制」权限；所有操作加 `dangerouslyDisableSandbox: true`。
- 需要 `pyobjc-framework-Quartz`；写剪贴板用 `pbcopy`；截图用技能自带的 `scripts/mac-shot.sh`（`sh "<skillDir>/scripts/mac-shot.sh" /tmp/class-copilot-notify/01-group.jpg "x,y,w,h"`，自动缩到宽 ≤ 1100 px；不传区域就截全屏）。全屏 Retina 图很费 token，尽量裁到微信窗口区域。
- **键鼠操作和核对截图放在同一条命令里连贯完成**——两次调用之间 WorkBuddy 会抢焦点，`open -a WeChat` 重新激活还会关掉搜索浮层。
- **只在检查点截图**（进群后群名 1 张、正文 + @ 填完 1 张、发出后气泡 1 张），中间步骤用命令返回值判断，不要一步步「看一眼动一下」。

## 流程

1. 激活微信 → 定位群：
   - 目标群在左侧会话列表里就直接点列表项（最稳）；左侧没有或对不上再 `⌘F` 搜索 → 粘贴群名 → 截图核对 → 点结果项（回车默认选中的第一个联系人容易误触，别用）。搜索结果里没有逐字一致的群聊 → 直接写回 `failed`，不换关键词反复搜。
   - 搜一搜网页窗口不吃 `⌘W`，要点左上角红色关闭按钮。
   - 进群后截图核对顶部群名：去掉末尾 `(数字)` 与 `job.groupName` 逐字一致。
2. 逐个真实 @：
   - `@` 是 Shift+2，即 `key(19, 1<<17)` 触发选人弹窗；
   - `pbcopy` + `⌘V` 粘贴姓名过滤候选；
   - 截图看候选，**唯一确认**后鼠标点候选项（不要用 Down+Enter）；多个同名候选 → 记为失败，不点，清空重来。
3. 正文：粘贴 `job.message` 原文，另起一行加戳「（本条通知由 WorkBuddy 自动发送）」；若正文本身含 `@` 字符随正文粘贴，不走弹窗。
4. 截图核对完整内容 → 鼠标点「发送」按钮（回车不可靠）→ 截图确认绿色气泡出现。
5. 截图目录 `/tmp/class-copilot-notify/`，先 `mkdir -p`。

## 参考实现

```python
import Quartz, subprocess, time
CMD = 1 << 20

def key(keycode, flags=0):
    d = Quartz.CGEventCreateKeyboardEvent(None, keycode, True)
    if flags: Quartz.CGEventSetFlags(d, flags)
    Quartz.CGEventPost(Quartz.kCGHIDEventTap, d); time.sleep(0.03)
    u = Quartz.CGEventCreateKeyboardEvent(None, keycode, False)
    if flags: Quartz.CGEventSetFlags(u, flags)
    Quartz.CGEventPost(Quartz.kCGHIDEventTap, u)

def click(x, y):  # 坐标为"点"，Retina 截图像素 ÷ 2
    for t in (Quartz.kCGEventMouseMoved, Quartz.kCGEventLeftMouseDown, Quartz.kCGEventLeftMouseUp):
        ev = Quartz.CGEventCreateMouseEvent(None, t, (x, y), Quartz.kCGMouseButtonLeft)
        Quartz.CGEventPost(Quartz.kCGHIDEventTap, ev); time.sleep(0.1)

subprocess.run(['pbcopy'], input='文本'.encode())
# 键码：⌘F=3+CMD, C=8, V=9, W=13, Return=36, @=19+(1<<17)
```

群名不符、找不到唯一候选、微信要求验证 → 立即停止并写回 `failed` / `partial` 回执，不要反复重试。
