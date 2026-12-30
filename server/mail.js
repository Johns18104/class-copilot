/**
 * 邮件通知（M4.2）的纯逻辑：表格解析、字段防呆校验、邮件 HTML / 纯文本模板。
 * 不依赖数据库或网络，方便单测；发送编排在 mailer.js。
 */

/** 所有外发邮件的发件人显示名（SMTP From 显示名；WorkBuddy AI 邮箱由平台决定，无法自定义） */
export const MAIL_FROM_NAME = 'ClassCopilot邮件通知';

export const MAIL_FIELD_TYPES = ['text', 'phone', 'idcard', 'digits', 'number', 'email', 'select'];
export const MAIL_FIELD_TYPE_LABELS = {
  text: '不限（任意文字）',
  phone: '11 位手机号',
  idcard: '18 位身份证号',
  digits: '纯数字',
  number: '数字（可带小数）',
  email: '邮箱',
  select: '下拉选择',
};

const VALIDATORS = {
  phone: { re: /^1\d{10}$/, msg: '应为 11 位手机号（1 开头的纯数字）' },
  idcard: { re: /^\d{17}[\dXx]$/, msg: '应为 18 位身份证号（末位可为 X）' },
  digits: { re: /^\d+$/, msg: '只能填纯数字' },
  number: { re: /^[+-]?\d+(\.\d+)?$/, msg: '只能填数字（可带小数点）' },
  email: { re: /^[^@\s]+@[^@\s]+\.[^@\s]+$/, msg: '邮箱格式不正确' },
};

export const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

export function escHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** 姓名列（第 1 列）与「学号」列锁定只读，不可设校验、不可修改 */
export function isFixedColumn(index, header) {
  return index === 0 || String(header || '').replace(/\s/g, '') === '学号';
}

/**
 * 把粘贴的表格解析成 { headers, rows }：
 * 第一行表头，之后每行一位同学；单元格用 Tab / 逗号 / 全角逗号 / 两个以上空格分隔。
 */
export function parseMailTable(text) {
  const lines = String(text || '').split(/\r?\n/).filter((l) => l.trim());
  if (lines.length < 2) return null;
  const cells = (l) => l.split(/\t|,|，|\s{2,}/).map((c) => c.trim());
  const headers = cells(lines[0]);
  if (!headers.length || headers.every((h) => !h)) return null;
  const rows = lines.slice(1).map(cells)
    .map((r) => { while (r.length < headers.length) r.push(''); return r.slice(0, headers.length); })
    .filter((r) => r[0]);
  if (!rows.length) return null;
  return { headers, rows };
}

/** 清洗每列的防呆规则（fields[i] 对应第 i 列）：{type, options?, required} */
export function sanitizeFields(raw, headerCount) {
  if (!Array.isArray(raw) || !raw.length) return null;
  const out = raw.slice(0, headerCount).map((f) => {
    if (!f || typeof f !== 'object' || !MAIL_FIELD_TYPES.includes(f.type)) return null;
    if (f.type === 'text') return f.required ? { type: 'text', required: true } : null;
    const o = { type: f.type, required: !!f.required };
    if (f.type === 'select') {
      o.options = (Array.isArray(f.options) ? f.options : [])
        .map((x) => String(x).trim().slice(0, 40)).filter(Boolean).slice(0, 30);
      if (!o.options.length) return null;
    }
    return o;
  });
  while (out.length < headerCount) out.push(null);
  return out.some((x) => x) ? out : null;
}

/** 校验一行提交内容（前端与提交时都会跑，双保险）；返回错误信息数组 */
export function validateRow(row, headers, fields) {
  const errs = [];
  if (!Array.isArray(fields)) return errs;
  fields.forEach((f, i) => {
    if (!f || !f.type) return;
    const v = String((row[i] == null ? '' : row[i])).trim();
    if (f.required && !v) { errs.push(`「${headers[i]}」为必填项，请填写`); return; }
    if (!v) return;
    if (f.type === 'select') {
      if (Array.isArray(f.options) && f.options.length && !f.options.includes(v)) {
        errs.push(`「${headers[i]}」只能选：${f.options.join(' / ')}`);
      }
      return;
    }
    const vd = VALIDATORS[f.type];
    if (vd && !vd.re.test(v)) errs.push(`「${headers[i]}」${vd.msg}`);
  });
  return errs;
}

export function mailFooterText(cls) {
  const who = [cls && cls.school, cls && cls.college, cls && cls.grade, cls && cls.name].filter(Boolean).join(' ') || '班级';
  return `本邮件由「${who}」通过 ${MAIL_FROM_NAME}（WorkBuddy代发）发出，请勿直接回复。`;
}

/** 不带班级信息的统一落款（树洞提醒等只发给班长通知邮箱的邮件用） */
export function mailBrandFooterText() {
  return `本邮件由 ${MAIL_FROM_NAME}（WorkBuddy代发）发出，请勿直接回复。`;
}

const WRAP_STYLE = "font-family:-apple-system,BlinkMacSystemFont,'PingFang SC','Microsoft YaHei',sans-serif;max-width:640px;margin:0 auto;padding:20px;color:#1f2937;font-size:15px;line-height:1.7;";

function wrapHtml(title, inner, footer) {
  return `<div style="${WRAP_STYLE}">`
    + (title ? `<h2 style="font-size:18px;margin:0 0 14px;color:#111827;">${escHtml(title)}</h2>` : '')
    + inner
    + '<hr style="border:none;border-top:1px solid #e5e7eb;margin:22px 0 10px;" />'
    + `<p style="color:#9ca3af;font-size:12px;margin:0;">${escHtml(footer)}</p>`
    + '</div>';
}

/** 纯文本正文 → 段落 HTML（空行分段，段内换行转 <br/>） */
export function bodyTextToHtml(text) {
  return String(text || '').trim().split(/\n{2,}/).map((para) =>
    '<p style="margin:0 0 12px;">' + escHtml(para).replace(/\n/g, '<br/>') + '</p>'
  ).join('');
}

export function noticeEmailHtml({ cls, bodyText }) {
  return wrapHtml('', bodyTextToHtml(bodyText), mailFooterText(cls));
}

function tableHtml(headers, row) {
  let h = '<table style="border-collapse:collapse;font-size:14px;margin:10px 0;">';
  h += '<tr>' + headers.map((x) => `<th style="border:1px solid #d1d5db;background:#f3f4f6;padding:6px 12px;text-align:left;">${escHtml(x)}</th>`).join('') + '</tr>';
  h += '<tr>' + row.map((x) => `<td style="border:1px solid #d1d5db;padding:6px 12px;">${escHtml(x)}</td>`).join('') + '</tr>';
  return h + '</table>';
}

function linkHtml(link) {
  return '<p><a href="' + escHtml(link) + '" style="display:inline-block;background:#2563eb;color:#fff;text-decoration:none;padding:10px 22px;border-radius:8px;font-size:15px;">点我核对 / 填写并提交</a></p>'
    + '<p style="color:#6b7280;font-size:13px;">如按钮无法点击，请复制链接到浏览器打开：<br/>' + escHtml(link) + '</p>';
}

/** 信息确认邮件（每人一封：表头 + 自己那一行 + 专属链接） */
export function confirmEmailHtml({ cls, name, title, intro, headers, row, link, deadline }) {
  const inner = '<div>'
    + `<p>${escHtml(name)} 同学，你好：</p>`
    + (intro ? bodyTextToHtml(intro) : '')
    + '<p>以下是与你相关的信息，请点击下方链接核对或填写：</p>'
    + tableHtml(headers, row)
    + '<p>请点击下面的专属链接（每人链接唯一，仅本人能看到自己的信息）：</p>'
    + linkHtml(link)
    + (deadline ? `<p style="color:#dc2626;font-size:13px;">请于 ${escHtml(deadline)} 前完成。</p>` : '')
    + '</div>';
  return wrapHtml(`【请确认】${title}`, inner, mailFooterText(cls));
}

/** 未提交 / 需修改 的提醒邮件（沿用同一专属链接） */
export function confirmRemindEmailHtml({ cls, name, title, link, deadline }) {
  const inner = '<div>'
    + `<p>${escHtml(name)} 同学，你好：</p>`
    + `<p>「${escHtml(title)}」的信息核对还没有完成（或你之前提交了需要修改的内容），请尽快点击下面的专属链接重新核对并提交：</p>`
    + linkHtml(link)
    + (deadline ? `<p style="color:#dc2626;font-size:13px;">请于 ${escHtml(deadline)} 前完成。</p>` : '')
    + '</div>';
  return wrapHtml(`【请确认·提醒】${title}`, inner, mailFooterText(cls));
}

/** 纯文本版确认邮件正文（WorkBuddy AI 邮箱通道逐人发送用；落款由执行器追加 job.footer） */
export function confirmPlainBody({ name, intro, headers, row, link, deadline }) {
  const lines = [`${name} 同学，你好：`, ''];
  if (intro) { lines.push(intro.trim(), ''); }
  lines.push('以下是与你相关的信息，请核对或填写：');
  headers.forEach((h, i) => lines.push(`${h}：${row[i] == null ? '' : row[i]}`));
  lines.push('', '请点击下面的专属链接（每人链接唯一，仅本人能看到自己的信息）核对 / 填写并提交：', link);
  if (deadline) lines.push('', `请于 ${deadline} 前完成。`);
  return lines.join('\n');
}

export function confirmRemindPlainBody({ name, title, link, deadline }) {
  const lines = [
    `${name} 同学，你好：`,
    '',
    `「${title}」的信息核对还没有完成（或你之前提交了需要修改的内容），请尽快点击下面的专属链接重新核对并提交：`,
    link,
  ];
  if (deadline) lines.push('', `请于 ${deadline} 前完成。`);
  return lines.join('\n');
}
