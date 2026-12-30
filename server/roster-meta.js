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
  { kind: 'name', key: 'name', label: '姓名', aliases: ['姓名', '名字', 'name'] },
  { kind: 'studentNo', key: 'student_no', label: '学号', aliases: ['学号', '工号', '编号', 'student_no', 'studentno', 'sid', 'no', 'id'] },
  { kind: 'email', key: 'email', label: '邮箱', aliases: ['邮箱', '电子邮箱', '邮箱地址', 'email', 'e-mail', 'mail'] },
  { kind: 'phone', key: 'phone', label: '手机', aliases: ['手机', '手机号', '手机号码', '电话', '联系电话', 'phone', 'mobile', 'tel'] },
];

export function normHeader(s) {
  return String(s ?? '').trim().toLowerCase().replace(/[\s_\-（）()【】[\]:：*]/g, '');
}

/**
 * 表头 → 字段。knownFields 是当前班级的字段定义（含 key/label）。
 * 返回 { columns: [{ index, header, target }], unknown: [{ index, header }] }
 * target: { kind: 'fixed', field: 'name'|'studentNo'|'email'|'phone' } | { kind: 'field', key } | null
 */
export function mapHeaders(headers, knownFields = []) {
  const norm = (s) => normHeader(s);
  const aliasMap = new Map();
  for (const f of FIXED_COLUMNS) for (const a of f.aliases) aliasMap.set(norm(a), { kind: 'fixed', field: f.kind });
  const labelMap = new Map();
  for (const f of BUILTIN_FIELDS) {
    for (const a of [f.label, f.key, ...f.aliases]) labelMap.set(norm(a), { kind: 'field', key: f.key });
  }
  for (const f of knownFields) {
    if (f.builtin) continue;
    for (const a of [f.label, f.key]) labelMap.set(norm(a), { kind: 'field', key: f.key });
  }
  const columns = [];
  const unknown = [];
  const seen = new Set();
  headers.forEach((raw, index) => {
    const header = String(raw ?? '').trim();
    const h = norm(header);
    let target = h ? (aliasMap.get(h) || labelMap.get(h) || null) : null;
    // 学号列固定只读、不能丢；同一表头出现两次时第二次起当作未识别列
    if (target && seen.has(target.kind + ':' + (target.field || target.key))) target = null;
    else if (target) seen.add(target.kind + ':' + (target.field || target.key));
    if (target) columns.push({ index, header, target });
    else unknown.push({ index, header });
  });
  return { columns, unknown };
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
