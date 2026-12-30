/**
 * 年级 / 学院新生名单按「班级」列自动分班（0.12.0 多班级）
 * 纯解析：粘贴一段带表头的文本（Tab / 逗号 / 分号分隔，或从 Excel 直接复制），
 * 自动识别 姓名 / 学号 / 邮箱 / 手机 / 班级（班级 / 班级名称 / 行政班 / 班级/方向 / 方向），
 * 按班级分组返回，供「预览每个班人数 → 确认建班」。
 */
import { parseCsv } from './xlsx.js';

const ALIASES = {
  name: ['姓名', '名字', '学生姓名', 'name'],
  studentNo: ['学号', '学号/工号', '学号/编号', 'studentno', 'student_no', 'student id', 'sid'],
  email: ['邮箱', '电子邮箱', '邮箱地址', 'email', 'e-mail', 'mail'],
  phone: ['手机', '手机号', '手机号码', '电话', '联系电话', 'phone', 'mobile', 'tel'],
  className: ['班级', '班级名称', '行政班', '班级/方向', '班级方向', '方向', 'class', 'classname', 'class_name'],
};

const normHeader = (h) => String(h ?? '').trim().toLowerCase().replace(/\s+/g, '').replace(/[（）()_\-]/g, '');

function matchCol(headers, key) {
  const set = new Set(ALIASES[key].map(normHeader));
  for (let i = 0; i < headers.length; i++) {
    const h = normHeader(headers[i]);
    if (set.has(h)) return i;
  }
  return -1;
}

function splitLoose(text) {
  const s = String(text ?? '').replace(/^\ufeff/, '');
  const firstLine = s.split(/\r?\n/)[0] || '';
  if (firstLine.includes('\t')) return parseCsv(s);
  if (firstLine.includes(',') || firstLine.includes('，')) return parseCsv(s.replace(/，/g, ','));
  return parseLooseSemi(s);
}

function parseLooseSemi(s) {
  // 分号 / 多空格分隔：按行拆，返回同样的 { headers, dataRows }
  const lines = s.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
  if (!lines.length) throw new Error('内容是空的');
  const rows = lines.map((line) => line.split(/\s*[;；]\s*|\s{2,}|\t+/).map((x) => x.trim()));
  const width = Math.max(...rows.map((r) => r.length));
  const norm = rows.map((r) => { const o = []; for (let i = 0; i < width; i++) o.push(r[i] == null ? '' : r[i]); return o; });
  return { headers: norm[0].map((h, i) => h || `列${i + 1}`), dataRows: norm.slice(1) };
}

/**
 * 解析并按班级分组。
 * 返回 { groups: [{ name, count, rows: [{name, studentNo, email, phone}] }], total, skipped: [{line, text, reason}], columns }
 */
export function parseClassSplit(text) {
  const raw = String(text ?? '');
  if (!raw.trim()) throw new Error('请粘贴年级 / 学院名单（第一行要有表头：姓名、学号、班级 等）');
  if (raw.length > 2 * 1024 * 1024) throw new Error('粘贴的内容太长了，请分成几段或先用 Excel 整理');
  const table = splitLoose(raw);
  const headers = table.headers || [];
  const cols = {
    name: matchCol(headers, 'name'),
    studentNo: matchCol(headers, 'studentNo'),
    email: matchCol(headers, 'email'),
    phone: matchCol(headers, 'phone'),
    className: matchCol(headers, 'className'),
  };
  if (cols.name < 0) throw new Error('第一行表头里没有找到「姓名」列');
  if (cols.className < 0) throw new Error('第一行表头里没有找到「班级」列（可用 班级 / 班级名称 / 行政班 / 班级/方向 / 方向）');

  const groups = new Map();
  const skipped = [];
  let total = 0;
  table.dataRows.forEach((row, idx) => {
    const line = idx + 2;
    const cell = (i) => (i >= 0 && i < row.length ? String(row[i] ?? '').trim() : '');
    const name = cell(cols.name);
    const clsName = cell(cols.className).slice(0, 60);
    const rawLine = row.join(' ').trim().slice(0, 120);
    if (!name) { skipped.push({ line, text: rawLine, reason: '缺少姓名' }); return; }
    if (!clsName) { skipped.push({ line, text: rawLine, reason: '缺少班级' }); return; }
    const studentNo = cell(cols.studentNo).slice(0, 40);
    const email = cell(cols.email).toLowerCase().slice(0, 120);
    const phone = cell(cols.phone).replace(/[\s-]/g, '').replace(/^\+?86/, '').slice(0, 20);
    if (!groups.has(clsName)) groups.set(clsName, []);
    groups.get(clsName).push({ name: name.slice(0, 40), studentNo, email, phone });
    total += 1;
  });
  if (!groups.size) throw new Error('没有解析到任何带姓名和班级的行，请检查第一行是否为表头（姓名 / 学号 / 班级）');
  if (groups.size > 40) throw new Error(`一次最多按 40 个班级拆分，当前识别到 ${groups.size} 个，请分几段粘贴`);
  const list = [...groups.entries()]
    .sort((a, b) => a[0].localeCompare(b[0], 'zh-Hans-CN'))
    .map(([name, rows]) => ({ name, count: rows.length, previewNames: rows.slice(0, 5).map((r) => r.name), rows }));
  return { groups: list, total, skipped, columns: Object.fromEntries(Object.entries(cols).map(([k, v]) => [k, v >= 0 ? headers[v] : null])) };
}
