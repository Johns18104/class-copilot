/**
 * 名单扩展字段的元数据与表头识别（纯函数，无数据库依赖）。
 * 固定四列（姓名、学号、邮箱、手机）仍在 roster 表；其余字段定义存 roster_fields，值存 roster_profile。
 */

/** 内置字段：前 4 个默认启用；后面几个是可选字段（默认关闭，在「字段设置」里勾选后才显示/可导入） */
export const BUILTIN_FIELDS = [
  { key: 'dorm', label: '宿舍', type: 'text', options: [], sort: 10, enabled: 1, aliases: ['宿舍', '寝室', '寝室号', '宿舍号', '宿舍楼', 'dorm'] },
  { key: 'province', label: '生源地-省', type: 'text', options: [], sort: 20, enabled: 1, aliases: ['生源地-省', '生源省', '省份', '省', '生源地', '籍贯', 'province'] },
  { key: 'city', label: '生源地-市', type: 'text', options: [], sort: 30, enabled: 1, aliases: ['生源地-市', '生源市', '城市', '市', 'city'] },
  { key: 'track', label: '班级/方向', type: 'text', options: [], sort: 40, enabled: 1, aliases: ['班级/方向', '班级', '方向', '行政班', '班级方向', 'track', 'class'] },
  { key: 'gender', label: '性别', type: 'select', options: ['男', '女'], sort: 50, enabled: 0, aliases: ['性别', 'gender', 'sex'] },
  { key: 'ethnicity', label: '民族', type: 'text', options: [], sort: 60, enabled: 0, aliases: ['民族', 'ethnicity'] },
  { key: 'political', label: '政治面貌', type: 'select', options: ['中共党员', '中共预备党员', '共青团员', '群众'], sort: 70, enabled: 0, aliases: ['政治面貌', 'political'] },
  { key: 'advisor', label: '导师', type: 'text', options: [], sort: 80, enabled: 0, aliases: ['导师', '指导教师', '指导老师', 'advisor'] },
  { key: 'training', label: '培养方式', type: 'text', options: [], sort: 90, enabled: 0, aliases: ['培养方式', '学习方式', 'training'] },
  { key: 'note', label: '备注', type: 'text', options: [], sort: 100, enabled: 0, aliases: ['备注', '说明', 'note'] },
];

export const FIELD_TYPES = { text: '文本', select: '单选', multi: '多选' };
export const FIELD_KEY_RE = /^[a-z][a-z0-9_]{1,30}$/;
export const FIELD_LABEL_MAX = 12;

const BUILTIN_BY_KEY = new Map(BUILTIN_FIELDS.map((f) => [f.key, f]));
export const isBuiltinField = (key) => BUILTIN_BY_KEY.has(key);

const FIXED_COLUMNS = [
  { kind: 'name', key: 'name', label: '姓名', aliases: ['姓名', '名字', '学生姓名', 'name'] },
  { kind: 'studentNo', key: 'student_no', label: '学号', aliases: ['学号', '学生学号', '学籍号', '工号', '编号', 'student_no', 'studentno', 'studentid', 'sid', 'no', 'id'] },
  { kind: 'email', key: 'email', label: '邮箱', aliases: ['邮箱', '电子邮箱', '邮箱地址', '邮件地址', 'email', 'e-mail', 'mail'] },
  { kind: 'phone', key: 'phone', label: '手机', aliases: ['手机', '手机号', '手机号码', '手机1', '电话', '联系电话', '联系方式', 'phone', 'mobile', 'tel'] },
];

export function normHeader(s) {
  return String(s ?? '').trim().toLowerCase().replace(/[\s_\-（）()【】[\]:：*]/g, '');
}

/**
 * 表头 → 字段。knownFields 是当前班级的字段定义（含 key/label）。
 * 返回 { columns: [{ index, header, target }], unknown: [{ index, header }] }
 * target: { kind: 'fixed', field: 'name'|'studentNo'|'email'|'phone' } | { kind: 'field', key } | null
 */
/**
 * 表头归一化（比 normHeader 更宽容一点）：
 * 先去掉括号里的补充说明（如「学号（必填）」「手机号(11位)」），再走 normHeader。
 */
export function headerNorm(s) {
  let x = String(s ?? '');
  x = x.replace(/[（(【\[][^）)\]】]*[）)\]】]/g, '');
  return normHeader(x);
}

function headerDict(knownFields = []) {
  const fixed = new Map();
  const fields = new Map();
  for (const f of FIXED_COLUMNS) for (const a of f.aliases) fixed.set(headerNorm(a), { kind: 'fixed', field: f.kind });
  for (const f of BUILTIN_FIELDS) for (const a of [f.label, f.key, ...f.aliases]) { const k = headerNorm(a); if (k) fields.set(k, { kind: 'field', key: f.key }); }
  for (const f of knownFields) {
    if (f.builtin) continue;
    for (const a of [f.label, f.key]) { const k = headerNorm(a); if (k) fields.set(k, { kind: 'field', key: f.key }); }
  }
  return { fixed, fields };
}

function lookupHeaderByKey(d, dict) {
  return dict.fixed.get(d) || dict.fields.get(d) || null;
}

/**
 * 单个表头单元格 → 字段目标（固定四列 / 扩展字段 / 未识别）。
 * 只做「精确命中 + 少量保守变体」：去掉括号说明、去掉前缀「学生」、去掉末尾数字编号（如 手机号1），
 * 不做任意子串包含，避免把「家长手机号」「序号」之类误认成学号/手机。
 */
export function resolveHeaderCell(raw, dict) {
  const d0 = headerNorm(raw);
  if (!d0) return null;
  let t = lookupHeaderByKey(d0, dict);
  if (t) return t;
  if (d0.length > 2 && d0.startsWith('学生')) {
    t = lookupHeaderByKey(d0.slice(2), dict);
    if (t) return t;
  }
  const noTailDigits = d0.replace(/\d+$/, '');
  if (noTailDigits && noTailDigits !== d0) {
    t = lookupHeaderByKey(noTailDigits, dict);
    if (t) return t;
  }
  return null;
}

export function mapHeaders(headers, knownFields = []) {
  const dict = headerDict(knownFields);
  const columns = [];
  const unknown = [];
  const seen = new Set();
  headers.forEach((raw, index) => {
    const header = String(raw ?? '').trim();
    let target = resolveHeaderCell(header, dict);
    // 学号列固定只读、不能丢；同一表头出现两次时第二次起当作未识别列
    if (target && seen.has(target.kind + ':' + (target.field || target.key))) target = null;
    else if (target) seen.add(target.kind + ':' + (target.field || target.key));
    if (target) columns.push({ index, header, target });
    else unknown.push({ index, header });
  });
  return { columns, unknown };
}

export const HEADER_SCAN_ROWS = 15;
const EMAILISH_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONEISH_RE = /^1[3-9]\d{9}$/;
const HEADER_CELL_MAX_LEN = 30;

/**
 * 自动识别真正的表头行（0 基索引）：表格上方可能有 1 行或多行表名 / 制表人 / 日期等标题行。
 * 规则（纯函数、可复现、不依赖 AI）：
 *  - 只在前 15 行里找；
 *  - 候选行必须含「姓名」类表头（精确或保守变体），且不能像数据行（不含邮箱 / 11 位手机号）；
 *  - 按识别到的已知字段数给候选打分，取最高分（同分取最靠前），返回把握程度。
 * 找不到时退回第 1 行（detected=false），由用户手动指定表头行。
 */
export function detectHeaderRow(rawRows, knownFields = []) {
  const rows = Array.isArray(rawRows) ? rawRows : [];
  const dict = headerDict(knownFields);
  const limit = Math.min(rows.length, HEADER_SCAN_ROWS);
  let best = null;
  for (let idx = 0; idx < limit; idx++) {
    const cells = (rows[idx] || []).map((v) => String(v ?? '').trim());
    const filled = cells.filter(Boolean);
    if (!filled.length) continue;
    if (filled.some((v) => EMAILISH_RE.test(v) || PHONEISH_RE.test(v.replace(/[\s-]/g, '')))) continue;
    const seen = new Set();
    let known = 0;
    let fixedCount = 0;
    let nameHit = false;
    for (const c of cells) {
      if (!c || c.length > HEADER_CELL_MAX_LEN) continue;
      const t = resolveHeaderCell(c, dict);
      if (!t) continue;
      const k = t.kind + ':' + (t.field || t.key);
      if (seen.has(k)) continue;
      seen.add(k);
      known++;
      if (t.kind === 'fixed') {
        fixedCount++;
        if (t.field === 'name') nameHit = true;
      }
    }
    if (!nameHit) continue;
    const score = known * 10 + fixedCount * 3 + Math.min(filled.length, 12);
    if (!best || score > best.score) best = { index: idx, score, known, fixedCount, filled: filled.length };
  }
  if (!best) return { index: 0, detected: false, confidence: 'fallback', skippedRows: 0, knownCount: 0, filledCount: 0 };
  const confidence = best.fixedCount >= 2 || best.known >= 4 ? 'high' : (best.known >= 2 ? 'medium' : 'low');
  return { index: best.index, detected: true, confidence, skippedRows: best.index, knownCount: best.known, filledCount: best.filled };
}

/** 把扩展字段值规整为字符串（multi 用「;」或「,」拆分后去重，以「、」连接存储） */
export function normalizeFieldValue(type, raw) {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  if (type === 'multi') {
    const parts = s.split(/[;；,，、/]+/).map((x) => x.trim()).filter(Boolean);
    return [...new Set(parts)].join('、').slice(0, 200);
  }
  if (type === 'select') {
    const first = s.split(/[;；,，、/]+/).map((x) => x.trim()).filter(Boolean)[0] || '';
    return first.slice(0, 100);
  }
  return s.replace(/\s+/g, ' ').slice(0, 200);
}

/** 生成自定义字段 key：f_ + 随机 6 位（不用拼音，避免重名/编码问题） */
export function newFieldKey(existingKeys = []) {
  const used = new Set(existingKeys);
  for (let i = 0; i < 50; i++) {
    const k = 'f_' + Math.random().toString(36).slice(2, 8).padEnd(6, '0');
    if (!used.has(k)) return k;
  }
  return 'f_' + Date.now().toString(36);
}

export function cleanFieldLabel(raw, fallback = '') {
  const s = String(raw ?? '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, FIELD_LABEL_MAX);
  return s || fallback;
}

export function parseOptions(raw) {
  if (Array.isArray(raw)) return [...new Set(raw.map((x) => String(x ?? '').trim()).filter(Boolean))].slice(0, 50);
  if (typeof raw === 'string') return [...new Set(raw.split(/[\n,，、;；]+/).map((x) => x.trim()).filter(Boolean))].slice(0, 50);
  return [];
}

export { FIXED_COLUMNS };
