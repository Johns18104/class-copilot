/**
 * 快捷检索（网页名单页 / 全局搜索 / MCP 工具 search_students 共用）。
 * 只返回基础字段与扩展字段；**任何情况下都不返回邮箱、手机号**（它们只用于发通知）。
 */
import { BUILTIN_FIELDS, normHeader } from './roster-meta.js';

/** 学号归一：忽略大小写、空格/横线，去掉前导 M（剩余 ≥6 位时） */
export function sidKey(v) {
  let s = String(v ?? '').toLowerCase().replace(/[\s\-_]/g, '');
  if (s.startsWith('m') && s.length >= 7) s = s.slice(1);
  return s;
}

export function normText(v) {
  return String(v ?? '').toLowerCase().replace(/[\s\u3000]+/g, '');
}

/** 字段别名 → 字段 key（"寝室 201" 里的「寝室」当作 dorm 的别名标记） */
const ALIAS_TO_KEY = new Map();
for (const f of BUILTIN_FIELDS) {
  for (const a of [f.label, f.key, ...f.aliases]) ALIAS_TO_KEY.set(normHeader(a), f.key);
}
// 固定列的别名当作普通关键词处理（姓名/学号/邮箱/手机），不要求字段非空
const FIXED_WORD_ALIASES = new Set(['姓名', '名字', '学号', '邮箱', '手机', '电话'].map((x) => normHeader(x)));

/** 解析查询串：多关键词 AND；字段别名词变成「该字段非空」条件；返回 { words, fieldKeys } */
export function parseQuery(q) {
  const raw = String(q ?? '').trim().slice(0, 80);
  const tokens = raw.split(/[\s\u3000,，;；]+/).filter(Boolean);
  const words = [];
  const fieldKeys = [];
  for (const t of tokens) {
    const h = normHeader(t);
    if (!h) continue;
    if (ALIAS_TO_KEY.has(h) && !FIXED_WORD_ALIASES.has(h)) {
      const k = ALIAS_TO_KEY.get(h);
      if (!fieldKeys.includes(k)) fieldKeys.push(k);
      continue;
    }
    words.push(h);
  }
  return { raw, words, fieldKeys };
}

/** 给一位同学建立检索用文本（姓名 + 学号 + 各项字段值 + 字段名，全部小写去空格） */
function haystackOf({ name, studentNo, className, fieldsMap, fieldDefs }) {
  const parts = [name, studentNo, sidKey(studentNo), className];
  for (const f of fieldDefs) {
    const v = fieldsMap[f.key];
    if (v) parts.push(v, f.label);
  }
  // 固定四列之外的键也加上（即使字段被停用，值还在也允许搜到）
  for (const [k, v] of Object.entries(fieldsMap)) if (v) parts.push(v, k);
  return normText(parts.filter(Boolean).join('|'));
}

/** 扩展字段值是否满足筛选（filters: { key: '子串' }；空值忽略） */
export function matchFilters(fieldsMap, filters = {}) {
  for (const [k, want] of Object.entries(filters || {})) {
    const w = String(want ?? '').trim();
    if (!w) continue;
    const val = String(fieldsMap[k] ?? '');
    if (!normText(val).includes(normText(w))) return false;
  }
  return true;
}

/** 单个班内检索（供 searchStudents 与 lookup_roster_files 之外的场景复用） */
export function searchClass(classId, className, rosterFull, fieldDefs, { q, filters }) {
  const { raw, words, fieldKeys } = parseQuery(q);
  const hasFilter = Object.values(filters || {}).some((v) => String(v ?? '').trim());
  const hits = [];
  for (const r of rosterFull) {
    if (!r.active) continue;
    const fieldsMap = r.fields || {};
    if (fieldKeys.some((k) => !String(fieldsMap[k] ?? '').trim())) continue;
    if (!matchFilters(fieldsMap, filters)) continue;
    if (words.length) {
      const hay = haystackOf({ name: r.name, studentNo: r.studentNo, className, fieldsMap, fieldDefs });
      if (!words.every((w) => hay.includes(w))) continue;
    }
    hits.push(r);
  }
  const enabled = fieldDefs.filter((f) => f.enabled);
  return {
    query: raw,
    count: hits.length,
    matches: hits.map((r) => ({
      classId,
      className,
      rosterId: r.id,
      name: r.name,
      studentNo: r.studentNo || '',
      dorm: r.fields?.dorm || '',
      province: r.fields?.province || '',
      city: r.fields?.city || '',
      track: r.fields?.track || '',
      fields: Object.fromEntries(enabled.map((f) => [f.key, { label: f.label, value: r.fields?.[f.key] || '' }])),
    })),
  };
}

/**
 * 检索同学。scope='class' 只查当前班，scope='all' 查所有班。
 * 返回 { query, count, matches: [{ classId, className, rosterId, name, studentNo, dorm, province, city, track, fields }] }
 */
export function searchStudents(store, { classId, scope = 'class', q = '', filters = {} } = {}) {
  const targets = scope === 'all'
    ? store.listClasses().map((c) => store.getClass(c.id)).filter(Boolean)
    : [store.getClass(classId)].filter(Boolean);
  const out = [];
  for (const cls of targets) {
    const defs = store.listRosterFields(cls.id);
    const full = store.listRosterFull(cls.id);
    const res = searchClass(cls.id, cls.name, full, defs, { q, filters });
    out.push(...res.matches);
  }
  return { query: String(q ?? '').trim().slice(0, 80), count: out.length, matches: out };
}
