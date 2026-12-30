/**
 * 名单表格导入：解析 → 字段映射 → 干跑对比（不写库）→ 人工确认选择 → 事务写入 + 快照（可撤销）。
 * 差异全部由规则引擎计算（确定、可复现、可测试）；AI 不参与算 diff。
 * 匹配键：学号优先（sidKey 忽略大小写/分隔符/前导 M）；无学号时以「唯一姓名」兜底；
 * 同名但学号不同属正常重名；同一学号对应不同姓名才是异常。
 */
import { fail } from './http.js';
import {
  FIXED_COLUMNS, FIELD_TYPES, FIELD_KEY_RE, mapHeaders, normHeader, normalizeFieldValue,
  newFieldKey, cleanFieldLabel, parseOptions,
} from './roster-meta.js';
import { sidKey, normText } from './lookup.js';
import { EMAIL_RE } from './mail.js';

const PHONE_RE = /^1\d{10}$/;
export const ROSTER_MAX_ROWS = 500;
const FIXED_LABEL = { name: '姓名', studentNo: '学号', email: '邮箱', phone: '手机' };

export function normalizePhone(raw) {
  return String(raw ?? '').trim().replace(/[\s-]/g, '').replace(/^\+?86/, '');
}

/** 由已映射的列从表格数据生成待导入行；未知列可经 newFields 作为新字段加入 */
export function buildIncoming({ headers, dataRows, mapping, fieldDefs, wantNewFields = [], firstDataLine = 2 }) {
  const auto = mapHeaders(headers, fieldDefs);
  let cols = auto.columns;
  let unknown = auto.unknown;
  const newFields = [];
  const knownKeys = new Set(fieldDefs.map((f) => f.key));
  const usedFixed = new Set();
  const usedKeys = new Set();
  if (Array.isArray(mapping)) {
    cols = [];
    unknown = [];
    const unknownIdx = new Set(auto.unknown.map((u) => u.index));
    const byIndex = new Map(auto.columns.map((c) => [c.index, c.target]));
    headers.forEach((raw, index) => {
      const m = mapping.find((x) => Number(x.index) === index);
      const header = String(raw ?? '').trim();
      if (!m || !m.target) {
        if (unknownIdx.has(index)) unknown.push({ index, header });
        return;
      }
      const t = m.target;
      if (t.kind === 'fixed' && ['name', 'studentNo', 'email', 'phone'].includes(t.field)) {
        // 姓名列必须保留；其余固定列去重
        if (t.field === 'name' || !usedFixed.has(t.field)) { cols.push({ index, header, target: { kind: 'fixed', field: t.field } }); usedFixed.add(t.field); }
        else unknown.push({ index, header });
        return;
      }
      if (t.kind === 'field') {
        const key = String(t.key || '');
        if (!FIELD_KEY_RE.test(key)) { unknown.push({ index, header }); return; }
        if (!knownKeys.has(key)) {
          if (!t.newField || typeof t.newField !== 'object') { unknown.push({ index, header }); return; }
          const label = cleanFieldLabel(t.newField.label || header || key);
          const type = FIELD_TYPES[t.newField.type] ? t.newField.type : 'text';
          const options = type === 'text' ? [] : parseOptions(t.newField.options);
          newFields.push({ key, label, type, options, enabled: true });
          knownKeys.add(key);
        }
        if (usedKeys.has(key)) { unknown.push({ index, header }); return; }
        cols.push({ index, header, target: { kind: 'field', key } });
        usedKeys.add(key);
        return;
      }
      unknown.push({ index, header });
    });
    cols.sort((a, b) => a.index - b.index);
  } else if (Array.isArray(wantNewFields) && wantNewFields.length) {
    // 自动映射后，把表头与 wantNewFields.label 一致的未知列当作新字段加入
    const restUnknown = [];
    const existingKeys = fieldDefs.map((f) => f.key);
    for (const u of unknown) {
      const want = wantNewFields.find((nf) => normHeader(nf && nf.label) === normHeader(u.header));
      if (!want) { restUnknown.push(u); continue; }
      const label = cleanFieldLabel(want.label || u.header);
      const type = FIELD_TYPES[want.type] ? want.type : 'text';
      const options = type === 'text' ? [] : parseOptions(want.options);
      const key = newFieldKey(existingKeys);
      existingKeys.push(key);
      newFields.push({ key, label, type, options, enabled: true });
      cols.push({ index: u.index, header: u.header, target: { kind: 'field', key } });
    }
    unknown = restUnknown;
    cols.sort((a, b) => a.index - b.index);
  }
  const defs = [...fieldDefs, ...newFields];
  const defMap = new Map(defs.map((f) => [f.key, f]));
  const rows = [];
  (dataRows || []).forEach((cells, ri) => {
    const line = firstDataLine + ri; // 默认表头在第 1 行，首条数据第 2 行；表头前有标题行时由调用方传入
    const row = { line, name: '', studentNo: '', email: '', phone: '', fields: {} };
    let empty = true;
    for (const c of cols) {
      const raw = String(cells?.[c.index] ?? '').trim();
      if (raw) empty = false;
      if (c.target.kind === 'fixed') {
        const f = c.target.field;
        if (f === 'email') row.email = raw.toLowerCase();
        else if (f === 'phone') row.phone = normalizePhone(raw);
        else row[f] = raw;
      } else {
        const def = defMap.get(c.target.key);
        const v = normalizeFieldValue(def?.type || 'text', raw);
        if (v) row.fields[c.target.key] = v;
      }
    }
    if (empty) return;
    if (rows.length >= ROSTER_MAX_ROWS) return;
    rows.push(row);
  });
  const labeled = cols.map((c) => ({
    index: c.index,
    header: c.header,
    target: c.target,
    label: c.target.kind === 'fixed' ? FIXED_LABEL[c.target.field] : (defMap.get(c.target.key)?.label || c.target.key),
  }));
  const labels = Object.fromEntries(defs.map((f) => [f.key, f.label]));
  return { columns: labeled, unknown, newFields, rows, fieldDefs: defs, labels };
}

/**
 * 干跑对比（纯函数）。current = listRosterFull(includeInactive:true)。
 * 返回 { mode, added, changed, unchanged, issues, missing, counts }
 */
export function diffRoster({ current, fieldDefs, incoming, mode = 'incremental', acceptIssues = [] }) {
  const acceptSet = new Set((acceptIssues || []).map(Number));
  const defMap = new Map(fieldDefs.map((f) => [f.key, f]));
  const bySid = new Map();
  for (const p of current) if (p.studentNo) bySid.set(sidKey(p.studentNo), p);
  const matched = new Set();
  const seenSid = new Map();
  const seenNameNoSid = new Map();
  const added = [];
  const changed = [];
  const unchanged = [];
  const issues = [];

  const issue = (row, type, message, extra = {}) => issues.push({ line: row.line, type, message, name: row.name || '', studentNo: row.studentNo || '', ...extra });

  for (const row of incoming) {
    if (!row.name) { issue(row, 'empty_name', '缺少姓名，已跳过'); continue; }
    if (row.email && !EMAIL_RE.test(row.email)) { issue(row, 'bad_email', `邮箱格式不正确：${row.email}`, { value: row.email }); continue; }
    if (row.phone && !PHONE_RE.test(row.phone)) { issue(row, 'bad_phone', `手机号格式不正确：${row.phone}`, { value: row.phone }); continue; }
    const sk = row.studentNo ? sidKey(row.studentNo) : '';
    if (sk) {
      if (seenSid.has(sk)) { issue(row, 'dup_row', `表格内学号重复（与第 ${seenSid.get(sk)} 行相同），已跳过`); continue; }
      seenSid.set(sk, row.line);
    } else {
      const nk = normText(row.name);
      if (seenNameNoSid.has(nk)) {
        const cur = current.filter((p) => normText(p.name) === nk);
        if (cur.length <= 1) { issue(row, 'dup_row', `表格内同名重复（与第 ${seenNameNoSid.get(nk)} 行相同且无学号），已跳过`); continue; }
      }
      if (!seenNameNoSid.has(nk)) seenNameNoSid.set(nk, row.line);
    }

    let match = null;
    if (sk) {
      match = bySid.get(sk) || null;
    } else {
      const ns = normText(row.name);
      const cands = current.filter((p) => normText(p.name) === ns);
      if (cands.length === 1) match = cands[0];
      else if (cands.length > 1) {
        issue(row, 'ambiguous_name', `名单里有 ${cands.length} 位同名同学，无法按姓名确定是哪一位（请补充学号）`);
        continue;
      }
    }
    if (match) {
      if (matched.has(match.id)) { issue(row, 'dup_row', `与其它行指向同一人（${match.name}），已跳过`); continue; }
      if (sk && normText(match.name) !== normText(row.name)) {
        if (!acceptSet.has(row.line)) {
          issue(row, 'sid_name_conflict', `学号相同但姓名不同：名单里是「${match.name}」，表格里是「${row.name}」（可能是改名或录错学号，核对后可勾选强制按修改处理）`, { rosterId: match.id, existingName: match.name });
          continue;
        }
      }
      matched.add(match.id);
      const changes = [];
      const cmpFixed = [
        ['name', '姓名', match.name, row.name],
        ['studentNo', '学号', match.studentNo || '', row.studentNo || ''],
        ['email', '邮箱', match.email || '', row.email || ''],
        ['phone', '手机', match.phone || '', row.phone || ''],
      ];
      let nameConflict = false;
      for (const [key, label, from, to] of cmpFixed) {
        if (!to) continue; // 表格里留空不覆盖已有值
        if (key === 'name' && sk && normText(from) !== normText(to)) nameConflict = true;
        if (String(from) !== String(to)) changes.push({ key, label, from, to });
      }
      for (const def of fieldDefs) {
        const to = row.fields[def.key];
        if (!to) continue; // 留空不覆盖
        const from = match.fields?.[def.key] || '';
        if (from !== to) changes.push({ key: def.key, label: def.label, from, to });
      }
      if (!match.active) changes.unshift({ key: 'active', label: '在册状态', from: '已停用', to: '在册' });
      if (changes.length) changed.push({ rosterId: match.id, line: row.line, name: row.name, studentNo: row.studentNo || match.studentNo || '', changes, nameConflict });
      else unchanged.push({ rosterId: match.id, line: row.line, name: match.name, studentNo: match.studentNo || '' });
      continue;
    }
    // 新增
    const fieldsOut = {};
    const fieldsList = [];
    for (const def of fieldDefs) {
      const v = row.fields[def.key];
      if (v) { fieldsOut[def.key] = v; fieldsList.push({ key: def.key, label: def.label, value: v }); }
    }
    added.push({
      line: row.line, name: row.name, studentNo: row.studentNo || '', email: row.email || '', phone: row.phone || '',
      fields: fieldsOut, fieldsList,
    });
  }

  let missing = [];
  if (mode === 'overwrite') {
    for (const p of current) {
      if (p.active && !matched.has(p.id)) missing.push({ rosterId: p.id, name: p.name, studentNo: p.studentNo || '' });
    }
  }
  const counts = {
    incoming: incoming.length, added: added.length, changed: changed.length, unchanged: unchanged.length,
    issues: issues.length, missing: missing.length, totalBefore: current.filter((p) => p.active).length,
    totalAfter: current.filter((p) => p.active).length + added.length - (mode === 'overwrite' ? missing.length : 0),
  };
  return { mode, added, changed, unchanged, issues, missing, counts };
}

/** 规则版中文摘要 */
export function summarizeDiff(diff) {
  const c = diff.counts;
  const parts = [`新增 ${c.added} 人`, `${c.changed} 人有信息变更`, `${c.unchanged} 人无变化`];
  if (c.issues) parts.push(`${c.issues} 条异常待核对`);
  if (diff.mode === 'overwrite' && c.missing) parts.push(`${c.missing} 人未出现在新表（将停用）`);
  return parts.join('，');
}

/** 给智能体看的脱敏版 diff（不含邮箱/手机） */
export function redactDiff(diff) {
  const strip = (s) => String(s ?? '').replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '（邮箱已隐去）').replace(/1\d{10}/g, '（手机已隐去）');
  const copy = JSON.parse(JSON.stringify(diff));
  for (const a of copy.added) { delete a.email; delete a.phone; a.fieldsList = (a.fieldsList || []).filter((f) => !['email', 'phone'].includes(f.key)); }
  for (const ch of copy.changed) {
    ch.changes = ch.changes.filter((x) => !['email', 'phone'].includes(x.key));
    ch.nameConflict = undefined;
  }
  for (const is of copy.issues) { if (is.message) is.message = strip(is.message); if (is.value) is.value = '（已隐去）'; }
  return copy;
}

/**
 * 应用导入（人工确认后的选择）：
 * choices = { add?: [line...]（不传=全部新增）, changes?: { rosterId: { fieldKey: bool } }（不传=全部接受）,
 *             disable?: [rosterId...]（覆盖模式下默认=全部 missing）, acceptIssues?: [line...] }
 */
export function applyRosterImport({ store, classId, mode, incoming, acceptIssues = [], choices = {}, actor, fieldDefs, newFields = [] }) {
  const c = choices && typeof choices === 'object' ? choices : {};
  const actorObj = actor || { id: null, name: '' };
  return store.tx(() => {
    const defs = fieldDefs || store.listRosterFields(classId, { includeDisabled: true });
    const beforeFields = store.raw.prepare('SELECT * FROM roster_fields WHERE class_id = ? ORDER BY id').all(classId);
    const current = store.listRosterFull(classId, { includeInactive: true });
    // 对比时必须把本次要新建的字段也算进字段定义，否则新字段的值不会出现在 diff 里
    const diffDefs = [...defs, ...(newFields || [])];
    const diff = diffRoster({ current, fieldDefs: diffDefs, incoming, mode, acceptIssues });
    const addLines = Array.isArray(c.add) ? new Set(c.add.map(Number)) : null;
    const touched = new Set();
    const beforePeople = [];
    const beforeProfile = [];
    const snapPerson = (id) => {
      if (touched.has(id)) return;
      touched.add(id);
      const p = store.raw.prepare('SELECT id, student_no, name, email, phone, active FROM roster WHERE id = ? AND class_id = ?').get(id, classId);
      if (p) beforePeople.push(p);
      for (const pr of store.raw.prepare('SELECT roster_id, field_key, value FROM roster_profile WHERE roster_id = ? AND class_id = ?').all(id, classId)) beforeProfile.push(pr);
    };
    const addedIds = [];
    for (const a of diff.added) {
      if (addLines && !addLines.has(a.line)) continue;
      const res = store.raw.prepare('INSERT INTO roster (class_id, student_no, name, email, phone, active, created_at) VALUES (?,?,?,?,?,1,?)')
        .run(classId, a.studentNo || '', a.name, a.email || '', a.phone || '', store.now());
      const id = Number(res.lastInsertRowid);
      addedIds.push(id);
      touched.add(id);
      for (const [k, v] of Object.entries(a.fields || {})) store.setRosterProfileValue(classId, id, k, v);
    }
    let updated = 0;
    for (const ch of diff.changed) {
      const sel = c.changes && c.changes[String(ch.rosterId)];
      const accepted = ch.changes.filter((x) => !sel || sel[x.key] !== false);
      if (!accepted.length) continue;
      snapPerson(ch.rosterId);
      let changed = 0;
      for (const x of accepted) {
        if (x.key === 'name') { store.raw.prepare('UPDATE roster SET name = ? WHERE id = ? AND class_id = ?').run(x.to, ch.rosterId, classId); changed++; }
        else if (x.key === 'studentNo') { store.raw.prepare('UPDATE roster SET student_no = ? WHERE id = ? AND class_id = ?').run(x.to, ch.rosterId, classId); changed++; }
        else if (x.key === 'email') { store.raw.prepare('UPDATE roster SET email = ? WHERE id = ? AND class_id = ?').run(x.to, ch.rosterId, classId); changed++; }
        else if (x.key === 'phone') { store.raw.prepare('UPDATE roster SET phone = ? WHERE id = ? AND class_id = ?').run(x.to, ch.rosterId, classId); changed++; }
        else if (x.key === 'active') { store.setRosterActive(classId, ch.rosterId, true); changed++; }
        else { store.setRosterProfileValue(classId, ch.rosterId, x.key, x.to); changed++; }
      }
      if (changed) updated++;
    }
    let disabled = 0;
    const disableIds = mode === 'overwrite'
      ? (Array.isArray(c.disable) ? new Set(c.disable.map(Number)) : new Set(diff.missing.map((m) => m.rosterId)))
      : new Set();
    for (const id of disableIds) {
      const m = diff.missing.find((x) => x.rosterId === id);
      if (!m) continue;
      snapPerson(id);
      store.setRosterActive(classId, id, false);
      disabled++;
    }
    // 新字段（导入时新建的自定义字段）
    const createdFields = [];
    const sortBase = Math.max(0, ...defs.map((f) => f.sort)) + 10;
    for (const f of newFields || []) {
      if (FIELD_KEY_RE.test(f.key) && !defs.some((d) => d.key === f.key)) {
        store.upsertRosterField(classId, { ...f, sort: sortBase, enabled: true });
        createdFields.push(f);
      }
    }
    const counts = { added: addedIds.length, updated, disabled, fieldsCreated: createdFields.length, issues: diff.issues.length, missing: diff.missing.length };
    const snapshot = { addedIds, beforePeople, beforeProfile, beforeFields, createdFieldKeys: createdFields.map((f) => f.key), diffSummary: diff.counts };
    const importId = store.saveRosterImport({ classId, mode, counts, snapshot, actor: actorObj });
    store.audit(classId, actorObj, 'roster.import',
      `表格导入（${mode === 'overwrite' ? '覆盖' : '增量'}）：新增 ${counts.added} 人、修改 ${counts.updated} 人` + (counts.disabled ? `、停用 ${counts.disabled} 人` : '') + (counts.fieldsCreated ? `、新建字段 ${counts.fieldsCreated} 个` : '') + (counts.issues ? `、${counts.issues} 条异常未导入` : ''));
    return { importId, counts, diff };
  });
}

/** 撤销某次导入（恢复被修改/停用的人与字段定义，删除该次新增的人） */
export function undoRosterImport({ store, classId, importId, actor }) {
  const rec = store.getRosterImport(classId, importId);
  if (!rec) fail(404, '没有找到这次导入记录');
  if (rec.undone) fail(409, '这次导入已经撤销过了');
  const snap = rec.snapshot || {};
  const actorObj = actor || { id: null, name: '' };
  store.tx(() => {
    for (const id of snap.addedIds || []) {
      store.raw.prepare('DELETE FROM roster_profile WHERE roster_id = ? AND class_id = ?').run(id, classId);
      store.raw.prepare('DELETE FROM roster WHERE id = ? AND class_id = ?').run(id, classId);
    }
    // 恢复被改过的人
    const touched = new Set();
    for (const p of snap.beforePeople || []) {
      touched.add(p.id);
      store.raw.prepare('UPDATE roster SET student_no = ?, name = ?, email = ?, phone = ?, active = ? WHERE id = ? AND class_id = ?')
        .run(p.student_no || '', p.name, p.email || '', p.phone || '', p.active ? 1 : 0, p.id, classId);
    }
    if (touched.size) {
      for (const id of touched) store.raw.prepare('DELETE FROM roster_profile WHERE roster_id = ? AND class_id = ?').run(id, classId);
      for (const pr of snap.beforeProfile || []) {
        store.raw.prepare('INSERT INTO roster_profile (class_id, roster_id, field_key, value) VALUES (?,?,?,?)').run(classId, pr.roster_id, pr.field_key, pr.value);
      }
    }
    // 恢复字段定义（含被本次新建的自定义字段）
    if (Array.isArray(snap.beforeFields)) {
      store.raw.prepare('DELETE FROM roster_fields WHERE class_id = ?').run(classId);
      const ins = store.raw.prepare('INSERT INTO roster_fields (id, class_id, key, label, type, options, sort, enabled, builtin, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)');
      for (const f of snap.beforeFields) ins.run(f.id, classId, f.key, f.label, f.type, f.options, f.sort, f.enabled, f.builtin, f.created_at);
    }
    store.markRosterImportUndone(classId, importId);
    store.audit(classId, actorObj, 'roster.import.undo', `撤销导入 #${importId}：恢复 ${(snap.beforePeople || []).length} 人信息，移除 ${(snap.addedIds || []).length} 位本次新增成员`);
  });
  return { importId };
}

/** 把「对象数组」形式的人员行（智能体解析好的数据）转成表格结构：键是表头，按首次出现顺序排列 */
export function tableFromObjects(rows, newFields = []) {
  const list = Array.isArray(rows) ? rows.filter((x) => x && typeof x === 'object' && !Array.isArray(x)) : [];
  const headers = [];
  for (const r of list) for (const k of Object.keys(r)) if (!headers.includes(k)) headers.push(k);
  const dataRows = list.map((r) => headers.map((h) => (r[h] === null || r[h] === undefined ? '' : String(r[h]))));
  return { headers, dataRows, newFields: Array.isArray(newFields) ? newFields : [] };
}

export { FIXED_COLUMNS };
