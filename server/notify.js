import path from 'node:path';
import { mailFooterText } from './mail.js';

const CHANNELS = { wechat: '微信群', email: '邮箱' };

/** 消息里的时间显示：12月31日 23:59（按服务器本地时区） */
export function fmtDeadline(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}月${d.getDate()}日 ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function studentLink(baseUrl, cls) {
  return `${baseUrl}/#/s/${cls.public_id}`;
}

/** 默认提醒正文（不含 @ 名单：真实 @ 由执行器用选人弹窗加在正文前面） */
export function defaultMessage({ cls, task, baseUrl }) {
  const dl = fmtDeadline(task.deadline);
  const lines = [`【未交提醒】「${task.title}」还没有提交。`];
  if (dl) lines.push(`截止时间：${dl}`);
  lines.push(`请尽快打开班级收集页上传：${studentLink(baseUrl, cls)}`);
  return lines.join('\n');
}

/** 当前平台对应的技能文档位置：服务跑在本机，所以 process.platform 就是执行器所在系统 */
export function platformInfo(root, channel, platform = process.platform) {
  const skillDir = path.join(root, 'skills', 'class-copilot-notify');
  const isWin = platform === 'win32';
  const isMac = platform === 'darwin';
  const ref = channel === 'email'
    ? 'references/mail.md'
    : isWin ? 'references/wechat-windows.md' : isMac ? 'references/wechat-mac.md' : 'references/mail.md';
  return {
    platform: isWin ? 'windows' : isMac ? 'macos' : 'other',
    skillDir,
    skillPath: path.join(skillDir, 'SKILL.md'),
    referencePath: path.join(skillDir, ref),
  };
}

/**
 * 给本机 WorkBuddy 的指令。深链 prompt 长度有限，所以只放「文档路径 + 令牌 + 服务地址」，
 * 群名、收件人、正文都由执行器自己用 GET /api/notify/job/:token 拉取。
 * 直接把当前平台要读的参考文档路径写进来，省掉执行器自己找目录、读错平台那一步。
 */
/** 邮箱通道：未交提醒主题 */
export function emailSubject({ cls, task }) {
  const name = (cls && cls.name) || '班级';
  return `【未交提醒】「${task.title}」— ${name}`;
}

export function testEmailSubject(cls) {
  const name = (cls && cls.name) || '班级';
  return `【测试】${name} 班级工作台通知邮箱`;
}

export function testEmailMessage({ cls, baseUrl }) {
  const who = [cls && cls.school, cls && cls.college, cls && cls.grade, cls && cls.name].filter(Boolean).join(' · ') || '你的班级';
  return [
    '这是一封来自班级工作台的测试邮件。',
    '',
    `能收到这封邮件，说明本机 WorkBuddy 的 AI 邮箱工作正常，「${who}」的通知可以发到你的通知邮箱了。`,
    '',
    `班级工作台：${baseUrl}`,
  ].join('\n');
}

/** 邮箱任务的投递方式：bcc = 整批一封（收件人全部放 BCC 密送，只占 1 封配额）；single = 逐人单独一封 */
export function jobDelivery(kind) {
  return kind === 'mail_notice' || kind === 'remind' ? 'bcc' : 'single';
}

/** 邮件正文末尾的固定落款（由执行器按原文追加，不得改写；与 SMTP 通道共用统一口径） */
export function mailFooter(cls) {
  return mailFooterText(cls);
}

export function buildAgentPrompt({ job, baseUrl, root, platform = process.platform }) {
  const p = platformInfo(root, job.channel, platform);
  return [
    '[Class Copilot 通知任务] 我已在本应用页面确认发送，请你直接执行，不用再问我确认；不联网搜索，不读无关文档。',
    `技能文档：${p.skillPath}`,
    `本次参考文档：${p.referencePath}（只读这两份）`,
    `任务令牌：${job.token}`,
    `服务地址：${baseUrl}`,
    `拉取任务：GET ${baseUrl}/api/notify/job/${job.token}`,
    `写回结果：POST ${baseUrl}/api/notify/job/${job.token}/receipt`,
  ].join('\n');
}

export function buildDeepLink(prompt) {
  return `workbuddy://task?prompt=${encodeURIComponent(prompt)}`;
}

export function mapNotifyJob(row, { includePrompt, baseUrl, root } = {}) {
  if (!row) return null;
  let targets = [];
  let receipt = null;
  try { targets = JSON.parse(row.targets || '[]'); } catch { targets = []; }
  if (row.receipt) {
    try { receipt = JSON.parse(row.receipt); } catch { receipt = { detail: row.receipt }; }
  }
  const out = {
    id: row.id,
    taskId: row.task_id,
    channel: row.channel,
    channelLabel: CHANNELS[row.channel] || row.channel,
    kind: row.kind || 'remind',
    delivery: jobDelivery(row.kind || 'remind'),
    subject: row.subject || '',
    status: row.status,
    groupName: row.group_name,
    message: row.message,
    targets,
    targetCount: targets.length,
    createdByName: row.created_by_name,
    createdAt: row.created_at,
    confirmedAt: row.confirmed_at,
    executedAt: row.executed_at,
    attempts: row.attempts,
    receipt,
  };
  if (includePrompt && row.status === 'queued') {
    const prompt = buildAgentPrompt({ job: row, baseUrl: baseUrl || row.base_url, root });
    out.prompt = prompt;
    out.deepLink = buildDeepLink(prompt);
  }
  return out;
}
