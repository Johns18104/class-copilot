const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE_RE = /^1\d{10}$/;
const NO_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{2,}$/;
const NAME_RE = /^[\u4e00-\u9fa5A-Za-z·•.\-]{1,32}$/;

const HEADER_1 = /^(学号|工号|编号|no\.?|id|student_?no)$/i;
const HEADER_2 = /^(姓名|名字|name)$/i;

/**
 * 解析粘贴的名单文本，每行一人，支持：
 *   学号 姓名
 *   学号 姓名 邮箱 手机
 *   姓名
 *   姓名,邮箱,手机
 * 也兼容逗号、制表符、中文逗号、顿号分隔，自动跳过表头行与 # 注释。
 */
export function parseRosterText(text) {
  const rows = [];
  const skipped = [];
  const lines = String(text ?? '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i].trim();
    if (!raw || raw.startsWith('#')) continue;
    const tokens = raw.split(/[\s,，、;；\t]+/).filter(Boolean);
    if (tokens.length >= 2 && HEADER_1.test(tokens[0]) && HEADER_2.test(tokens[1])) continue;

    let email = '';
    let phone = '';
    const rest = [];
    for (const t of tokens) {
      if (!email && EMAIL_RE.test(t)) { email = t.toLowerCase(); continue; }
      if (!phone && PHONE_RE.test(t.replace(/^\+?86/, ''))) { phone = t.replace(/^\+?86/, ''); continue; }
      rest.push(t);
    }

    let studentNo = '';
    let name = '';
    if (rest.length === 1 && NAME_RE.test(rest[0])) {
      name = rest[0];
    } else if (rest.length === 2 && NO_RE.test(rest[0]) && /\d/.test(rest[0]) && NAME_RE.test(rest[1])) {
      studentNo = rest[0];
      name = rest[1];
    } else if (rest.length === 2 && NAME_RE.test(rest[0]) && NO_RE.test(rest[1]) && /\d/.test(rest[1])) {
      name = rest[0];
      studentNo = rest[1];
    } else if (!rest.length) {
      skipped.push({ line: i + 1, text: raw, reason: '缺少姓名' });
      continue;
    } else {
      skipped.push({ line: i + 1, text: raw, reason: '无法识别姓名或学号' });
      continue;
    }

    rows.push({ studentNo, name, email, phone });
  }
  return { rows, skipped };
}
