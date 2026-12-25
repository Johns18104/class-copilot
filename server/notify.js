import path from 'node:path';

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

/**
 * 给本机 WorkBuddy 的指令。深链 prompt 长度有限，所以只放「令牌 + 服务地址 + 技能文档路径」，
 * 群名、收件人、正文都由执行器自己用 GET /api/notify/job/:token 拉取。
 */
export function buildAgentPrompt({ job, baseUrl, root }) {
  const skillPath = path.join(root, 'skills', 'class-copilot-notify', 'SKILL.md');
  return [
    '[Class Copilot 通知任务] 我已在本应用页面确认发送这条班级通知，请你直接执行，不用再问我确认。',
    `先读技能文档：${skillPath}`,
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
