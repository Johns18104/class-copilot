/**
 * 班级名单增强路由：扩展字段、成员手动编辑/停用、表格导入干跑对比与撤销、快捷检索、本地花名册索引。
 * 隐私：检索接口与导入对比都不对外暴露邮箱/手机以外的更多信息；智能体工具层另外脱敏。
 */
import { fail, readBinary } from './http.js';
import { parseTable, parseCsv, buildXlsx } from './xlsx.js';
import {
  FIELD_TYPES, FIELD_KEY_RE, cleanFieldLabel, parseOptions, newFieldKey, isBuiltinField, normalizeFieldValue, detectHeaderRow,
} from './roster-meta.js';
import { searchStudents } from './lookup.js';
import { buildIncoming, diffRoster, summarizeDiff, applyRosterImport, undoRosterImport, normalizePhone } from './roster-import.js';
import { lookupFilesStatus, rebuildLookupIndex, searchLookupFiles } from './lookup-files.js';
import { EMAIL_RE } from './mail.js';

const EXCEL_MAX = 8 * 1024 * 1024;
const PHONE_RE = /^1\d{10}$/;

export function createRosterRoutes({ store, requireUser, lookupDataDir = '' }) {
  const actorOf = (u) => ({ id: u.id, name: u.displayName });

  async function parseImportTable(ctx) {
    const ct = String(ctx.req.headers['content-type'] || '').toLowerCase();
    if (ct.includes('application/octet-stream') && !ctx.body) {
      const buf = await readBinary(ctx.req, EXCEL_MAX);
      if (!buf.length) fail(400, '文件是空的');
      const filename = String(ctx.url.searchParams.get('filename') || '').slice(0, 160);
      try { return parseTable(buf, filename); } catch (e) { fail(400, e.message || '表格解析失败'); }
    }
    const b64 = typeof ctx.body?.fileBase64 === 'string' ? ctx.body.fileBase64 : '';
    if (b64) {
      if (b64.length > 12 * 1024 * 1024) fail(400, '文件太大了（最大 8MB）');
      let buf;
      try { buf = Buffer.from(b64.replace(/^data:[^,]*,/, ''), 'base64'); } catch { fail(400, '文件内容无法读取'); }
      if (!buf.length) fail(400, '文件是空的');
      if (buf.length > EXCEL_MAX) fail(400, '文件太大了（最大 8MB）');
      const filename = String(ctx.body?.filename || '').slice(0, 160);
      try { return parseTable(buf, filename); } catch (e) { fail(400, e.message || '表格解析失败'); }
    }
    const text = typeof ctx.body?.text === 'string' ? ctx.body.text : '';
    if (!text.trim()) fail(400, '请粘贴表格内容，或上传 .xlsx / .csv 文件');
    if (text.length > 2 * 1024 * 1024) fail(400, '粘贴的内容太长了，请上传文件');
    try { return parseCsv(text); } catch (e) { fail(400, e.message || '表格解析失败'); }
  }

  const fieldsPayload = (classId) => ({
    fields: store.listRosterFields(classId, { includeDisabled: true }),
    types: FIELD_TYPES,
  });

  /**
   * 从原始表格确定表头行（表头前可能有 1 行或多行表名 / 制表人 / 日期等标题行）：
   * - 默认自动识别（detectHeaderRow，纯规则、可复现）；
   * - 请求里带 headerRow（1 基行号）时按用户手动指定；
   * - 返回表头、数据行、首条数据对应的表格行号，以及给界面展示的识别结果和前 15 行预览。
   */
  function prepareImportTable(table, defs, headerRowParam) {
    const raw = Array.isArray(table?.rawRows) && table.rawRows.length ? table.rawRows : null;
    if (!raw) {
      const rowPreviews = [{ row: 1, text: (table.headers || []).join(' | ').slice(0, 90) }];
      return {
        headers: table.headers, dataRows: table.dataRows, firstDataLine: 2, rowPreviews,
        detection: { row: 1, source: 'fallback', confidence: 'none', skippedRows: 0, knownCount: 0 },
      };
    }
    const det = detectHeaderRow(raw, defs);
    let idx = det.index;
    let source = det.detected ? 'auto' : 'fallback';
    if (headerRowParam !== undefined && headerRowParam !== null && headerRowParam !== '') {
      const n = Number(headerRowParam);
      if (!Number.isInteger(n) || n < 1 || n > raw.length) fail(400, `表头行号超出范围（表格共 ${raw.length} 行，表头行号应在 1–${raw.length} 之间）`);
      idx = n - 1;
      source = 'manual';
    }
    const headers = (raw[idx] || []).map((h, i) => String(h ?? '').trim() || `列${i + 1}`);
    const dataRows = raw.slice(idx + 1);
    const previewLimit = Math.min(raw.length, Math.max(12, idx + 5));
    const rowPreviews = raw.slice(0, previewLimit).map((r, i) => ({
      row: i + 1,
      text: r.map((x) => String(x ?? '').trim()).filter(Boolean).join(' | ').slice(0, 90),
    }));
    return {
      headers, dataRows, firstDataLine: idx + 2, rowPreviews,
      detection: {
        row: idx + 1,
        source,
        confidence: source === 'manual' ? 'manual' : det.confidence,
        skippedRows: idx,
        knownCount: source === 'manual' ? 0 : det.knownCount,
        autoRow: det.detected ? det.index + 1 : null,
      },
    };
  }

  function requireNameColumn(inc, detection) {
    const hasName = inc.columns.some((c) => c.target.kind === 'fixed' && c.target.field === 'name');
    if (!hasName) fail(400, `第 ${detection.row} 行表头里没有找到「姓名」列，请检查表头或手动指定表头行`);
  }

  function validateFieldValue(def, value) {
    const v = normalizeFieldValue(def.type, value);
    if (!v) return '';
    if ((def.type === 'select' || def.type === 'multi') && def.options.length) {
      const parts = def.type === 'multi' ? v.split('、').filter(Boolean) : [v];
      const bad = parts.filter((x) => !def.options.includes(x));
      if (bad.length) fail(400, `字段「${def.label}」只能从这些选项里选：${def.options.join('、')}`);
    }
    return v;
  }

  return {
    /* ================= 导出名单（仅超管） ================= */
    'GET /api/roster/export': async (ctx) => {
      const u = requireUser(ctx);
      if (u.role !== 'owner') fail(403, '只有超管可以导出班级名单');
      const q = ctx.url.searchParams;
      const fmtRaw = String(q.get('format') || 'csv').trim().toLowerCase();
      const fmt = fmtRaw === 'csv' ? 'csv' : (fmtRaw === 'xlsx' || fmtRaw === 'excel' ? 'xlsx' : '');
      if (!fmt) fail(400, '导出格式只支持 csv 或 xlsx');
      const includeInactive = q.get('includeInactive') === '1' || q.get('includeInactive') === 'true';
      const fields = store.listRosterFields(u.classId, { includeDisabled: false });
      const roster = store.listRosterFull(u.classId, { includeInactive });
      if (!roster.length) fail(400, '名单还是空的，没有可导出的内容');
      const header = ['序号', '学号', '姓名', ...fields.map((f) => f.label), '邮箱', '手机', ...(includeInactive ? ['状态'] : [])];
      const aoa = [header, ...roster.map((m, i) => [
        i + 1, m.studentNo || '', m.name, ...fields.map((f) => m.fields?.[f.key] || ''), m.email || '', m.phone || '',
        ...(includeInactive ? [m.active ? '在册' : '已停用'] : []),
      ])];
      const cls = store.getClass(u.classId);
      const dateTag = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const classTag = String(cls?.name || '班级').replace(/[\\/:*?"<>|\r\n]/g, '_').trim().slice(0, 40) || '班级';
      const dlName = `${classTag}_班级名单_${dateTag}.${fmt}`;
      store.audit(u.classId, actorOf(u), 'roster.export', `导出班级名单（${fmt.toUpperCase()}，${includeInactive ? '含已停用成员' : '仅展示在册'}，共 ${roster.length} 人）`);
      if (fmt === 'xlsx') {
        const buf = buildXlsx({ sheetName: '班级名单', aoa });
        return {
          __raw: true, status: 200,
          headers: {
            'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            'Content-Disposition': `attachment; filename="class-roster.xlsx"; filename*=UTF-8''${encodeURIComponent(dlName)}`,
          },
          body: buf,
        };
      }
      const esc = (v) => {
        let s = String(v == null ? '' : v);
        if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; // 防 CSV 公式注入
        return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
      };
      const csv = '\ufeff' + aoa.map((r) => r.map(esc).join(',')).join('\r\n') + '\r\n';
      return {
        __raw: true, status: 200,
        headers: {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="class-roster.csv"; filename*=UTF-8''${encodeURIComponent(dlName)}`,
        },
        body: Buffer.from(csv, 'utf8'),
      };
    },

    /* ================= 名单（扩展版） ================= */
    'GET /api/roster': async (ctx) => {
      const u = requireUser(ctx);
      const owner = u.role === 'owner';
      const canLookup = owner || !!(u.permissions && u.permissions.lookup);
      return {
        ok: true,
        role: u.role,
        roster: store.listRosterFull(u.classId),
        fields: store.listRosterFields(u.classId, { includeDisabled: true }),
        // 导入记录、本地花名册文件属于管理信息：班委（普通管理员）只读看名单，不返回这些
        imports: owner ? store.listRosterImports(u.classId, 10) : [],
        lookupFiles: (owner || canLookup) && lookupDataDir
          ? lookupFilesStatus(lookupDataDir)
          : { disabled: true, fileCount: 0, files: [], indexed: null, needsRebuild: false },
      };
    },

    'POST /api/roster': async (ctx) => {
      const u = requireUser(ctx);
      const b = ctx.body || {};
      const name = String(b.name ?? '').trim().slice(0, 32);
      if (!name) fail(400, '请填写姓名');
      const studentNo = String(b.studentNo ?? '').trim().slice(0, 40);
      const email = String(b.email ?? '').trim().toLowerCase().slice(0, 120);
      const phone = normalizePhone(b.phone);
      if (email && !EMAIL_RE.test(email)) fail(400, '邮箱格式不正确');
      if (phone && !PHONE_RE.test(phone)) fail(400, '手机号格式不正确（11 位大陆手机号）');
      const defs = store.listRosterFields(u.classId, { includeDisabled: true });
      const fields = {};
      if (b.fields && typeof b.fields === 'object') {
        for (const [k, raw] of Object.entries(b.fields)) {
          const def = defs.find((f) => f.key === k);
          if (!def) fail(400, `未知的扩展字段：${String(k).slice(0, 30)}`);
          const v = validateFieldValue(def, raw);
          if (v) fields[k] = v;
        }
      }
      const full = store.listRosterFull(u.classId, { includeInactive: true });
      if (studentNo && full.some((r) => r.studentNo && r.studentNo.toLowerCase() === studentNo.toLowerCase())) fail(409, `学号 ${studentNo} 已在名单里`);
      if (full.some((r) => r.name === name && (r.studentNo || '') === studentNo)) fail(409, `名单里已经有「${name}」（学号相同），不能重复添加`);
      const id = store.tx(() => {
        const newId = store.createRosterMember(u.classId, { name, studentNo, email, phone, fields });
        store.audit(u.classId, actorOf(u), 'roster.update', `手动新增成员「${name}」`);
        return newId;
      });
      return { ok: true, id, member: store.listRosterFull(u.classId, { includeInactive: true }).find((r) => r.id === id) };
    },

    'PATCH /api/roster/:id': async (ctx) => {
      const u = requireUser(ctx);
      const id = Number(ctx.params.id);
      if (!Number.isInteger(id) || id <= 0) fail(404, '成员不存在');
      const full = store.listRosterFull(u.classId, { includeInactive: true });
      const cur = full.find((r) => r.id === id);
      if (!cur) fail(404, '成员不存在');
      const b = ctx.body || {};
      const patch = {};
      const changes = [];
      if (b.name !== undefined) {
        const name = String(b.name).trim().slice(0, 32);
        if (!name) fail(400, '姓名不能为空');
        if (name !== cur.name) { patch.name = name; changes.push(`姓名→${name}`); }
      }
      if (b.studentNo !== undefined) {
        const no = String(b.studentNo).trim().slice(0, 40);
        if (no && full.some((r) => r.id !== id && r.studentNo && r.studentNo.toLowerCase() === no.toLowerCase())) fail(409, `学号 ${no} 已被其他同学使用`);
        if (no !== cur.studentNo) { patch.studentNo = no; changes.push(`学号→${no || '（空）'}`); }
      }
      if (b.email !== undefined) {
        const email = String(b.email).trim().toLowerCase().slice(0, 120);
        if (email && !EMAIL_RE.test(email)) fail(400, '邮箱格式不正确');
        if (email !== cur.email) { patch.email = email; changes.push('邮箱已改'); }
      }
      if (b.phone !== undefined) {
        const phone = normalizePhone(b.phone);
        if (phone && !PHONE_RE.test(phone)) fail(400, '手机号格式不正确（11 位大陆手机号）');
        if (phone !== cur.phone) { patch.phone = phone; changes.push('手机已改'); }
      }
      const defs = store.listRosterFields(u.classId, { includeDisabled: true });
      const fieldPatch = {};
      if (b.fields && typeof b.fields === 'object') {
        for (const [k, raw] of Object.entries(b.fields)) {
          const def = defs.find((f) => f.key === k);
          if (!def) fail(400, `未知的扩展字段：${String(k).slice(0, 30)}`);
          const v = validateFieldValue(def, raw);
          if (v !== (cur.fields[k] || '')) { fieldPatch[k] = v; changes.push(`${def.label}已改`); }
        }
        if (Object.keys(fieldPatch).length) patch.fields = fieldPatch;
      }
      if (!changes.length) return { ok: true, member: cur, unchanged: true };
      store.tx(() => {
        store.updateRosterMember(u.classId, id, patch);
        store.audit(u.classId, actorOf(u), 'roster.update', `修改成员「${cur.name}」：${changes.join('，')}`);
      });
      return { ok: true, member: store.listRosterFull(u.classId, { includeInactive: true }).find((r) => r.id === id) };
    },

    'POST /api/roster/:id/disable': async (ctx) => {
      const u = requireUser(ctx);
      const id = Number(ctx.params.id);
      const cur = store.listRosterFull(u.classId, { includeInactive: true }).find((r) => r.id === id);
      if (!cur) fail(404, '成员不存在');
      if (!cur.active) return { ok: true, already: true };
      store.tx(() => {
        store.setRosterActive(u.classId, id, false);
        store.audit(u.classId, actorOf(u), 'roster.update', `停用成员「${cur.name}」（历史任务与提交记录保留）`);
      });
      return { ok: true };
    },

    'POST /api/roster/:id/enable': async (ctx) => {
      const u = requireUser(ctx);
      const id = Number(ctx.params.id);
      const cur = store.listRosterFull(u.classId, { includeInactive: true }).find((r) => r.id === id);
      if (!cur) fail(404, '成员不存在');
      if (cur.active) return { ok: true, already: true };
      store.tx(() => {
        store.setRosterActive(u.classId, id, true);
        store.audit(u.classId, actorOf(u), 'roster.update', `恢复成员「${cur.name}」为在册`);
      });
      return { ok: true };
    },

    /* ================= 扩展字段设置 ================= */
    'GET /api/roster/fields': async (ctx) => {
      const u = requireUser(ctx);
      return { ok: true, ...fieldsPayload(u.classId) };
    },

    'POST /api/roster/fields': async (ctx) => {
      const u = requireUser(ctx);
      const b = ctx.body || {};
      const label = cleanFieldLabel(b.label);
      if (!label) fail(400, '请填写字段名称（1–12 个字）');
      if (/^(姓名|学号|邮箱|手机|手机号|电话)$/.test(label)) fail(400, `「${label}」是固定字段，不需要新建`);
      const type = FIELD_TYPES[b.type] ? b.type : 'text';
      const options = type === 'text' ? [] : parseOptions(b.options);
      if (type !== 'text' && !options.length) fail(400, '单选 / 多选字段至少要填一个选项');
      const existing = store.listRosterFields(u.classId, { includeDisabled: true });
      if (existing.some((f) => f.label === label)) fail(409, `已经有叫「${label}」的字段了`);
      const key = newFieldKey(existing.map((f) => f.key));
      const sort = Math.max(0, ...existing.map((f) => f.sort)) + 10;
      store.tx(() => {
        store.upsertRosterField(u.classId, { key, label, type, options, enabled: b.enabled !== false, sort });
        store.audit(u.classId, actorOf(u), 'roster.field.set', `新建字段「${label}」（${FIELD_TYPES[type]}）`);
      });
      return { ok: true, key, ...fieldsPayload(u.classId) };
    },

    'PATCH /api/roster/fields/:key': async (ctx) => {
      const u = requireUser(ctx);
      const key = String(ctx.params.key || '');
      const existing = store.listRosterFields(u.classId, { includeDisabled: true });
      const cur = existing.find((f) => f.key === key);
      if (!cur) fail(404, '字段不存在');
      const b = ctx.body || {};
      const next = { ...cur };
      const notes = [];
      if (b.enabled !== undefined) {
        const en = !!b.enabled;
        if (en !== cur.enabled) { next.enabled = en; notes.push(`${en ? '启用' : '停用'}字段「${cur.label}」`); }
      }
      if (b.sort !== undefined && Number.isFinite(Number(b.sort))) next.sort = Number(b.sort);
      if (!cur.builtin) {
        if (b.label !== undefined) {
          const label = cleanFieldLabel(b.label);
          if (!label) fail(400, '字段名称不能为空');
          if (label !== cur.label && existing.some((f) => f.key !== key && f.label === label)) fail(409, `已经有叫「${label}」的字段了`);
          if (label !== cur.label) { next.label = label; notes.push(`字段改名→${label}`); }
        }
        if (b.type !== undefined) {
          if (!FIELD_TYPES[b.type]) fail(400, '字段类型只能是 text（文本）/ select（单选）/ multi（多选）');
          if (b.type !== cur.type) {
            if (cur.builtin) fail(400, '内置字段不能改类型');
            next.type = b.type;
            notes.push(`字段类型→${FIELD_TYPES[b.type]}`);
          }
        }
        if (b.options !== undefined) {
          const options = next.type === 'text' ? [] : parseOptions(b.options);
          if (next.type !== 'text' && !options.length) fail(400, '单选 / 多选字段至少要填一个选项');
          next.options = options;
        }
      } else if (b.label !== undefined && cleanFieldLabel(b.label) !== cur.label) {
        fail(400, '内置字段不能改名，只能启用 / 停用');
      }
      if (!notes.length) return { ok: true, ...fieldsPayload(u.classId) };
      store.tx(() => {
        store.upsertRosterField(u.classId, next);
        store.audit(u.classId, actorOf(u), 'roster.field.set', notes.join('；'));
      });
      return { ok: true, ...fieldsPayload(u.classId) };
    },

    'DELETE /api/roster/fields/:key': async (ctx) => {
      const u = requireUser(ctx);
      const key = String(ctx.params.key || '');
      if (isBuiltinField(key)) fail(400, '内置字段不能删除，可在字段设置里停用');
      const cur = store.listRosterFields(u.classId, { includeDisabled: true }).find((f) => f.key === key);
      if (!cur) fail(404, '字段不存在');
      store.tx(() => {
        store.deleteRosterField(u.classId, key);
        store.audit(u.classId, actorOf(u), 'roster.field.set', `删除自定义字段「${cur.label}」及其全部取值`);
      });
      return { ok: true, ...fieldsPayload(u.classId) };
    },

    /* ================= 表格导入：干跑对比 / 写入 / 撤销 ================= */
    'POST /api/roster/import/preview': async (ctx) => {
      const u = requireUser(ctx);
      const table = await parseImportTable(ctx);
      const b = ctx.body || {};
      const defs = store.listRosterFields(u.classId, { includeDisabled: true });
      const prepared = prepareImportTable(table, defs, b.headerRow);
      const inc = buildIncoming({ headers: prepared.headers, dataRows: prepared.dataRows, mapping: Array.isArray(b.mapping) ? b.mapping : undefined, fieldDefs: defs, firstDataLine: prepared.firstDataLine });
      requireNameColumn(inc, prepared.detection);
      if (!inc.rows.length) fail(400, '没有识别到可导入的数据行（表头行下方没有数据）');
      const mode = b.mode === 'overwrite' ? 'overwrite' : 'incremental';
      const current = store.listRosterFull(u.classId, { includeInactive: true });
      const diff = diffRoster({ current, fieldDefs: inc.fieldDefs, incoming: inc.rows, mode, acceptIssues: Array.isArray(b.acceptIssues) ? b.acceptIssues : [] });
      return {
        ok: true, headers: prepared.headers, columns: inc.columns, unknown: inc.unknown, newFields: inc.newFields,
        mode, diff, summary: summarizeDiff(diff), sampleRows: prepared.dataRows.slice(0, 3), totalRows: prepared.dataRows.length,
        headerRow: prepared.detection.row, headerDetection: prepared.detection, rowPreviews: prepared.rowPreviews,
        totalTableRows: Array.isArray(table.rawRows) ? table.rawRows.length : prepared.dataRows.length + 1,
      };
    },

    'POST /api/roster/import/apply': async (ctx) => {
      const u = requireUser(ctx);
      const table = await parseImportTable(ctx);
      const b = ctx.body || {};
      const defs = store.listRosterFields(u.classId, { includeDisabled: true });
      const prepared = prepareImportTable(table, defs, b.headerRow);
      const inc = buildIncoming({ headers: prepared.headers, dataRows: prepared.dataRows, mapping: Array.isArray(b.mapping) ? b.mapping : undefined, fieldDefs: defs, firstDataLine: prepared.firstDataLine });
      requireNameColumn(inc, prepared.detection);
      if (!inc.rows.length) fail(400, '没有识别到可导入的数据行');
      const mode = b.mode === 'overwrite' ? 'overwrite' : 'incremental';
      const out = applyRosterImport({
        store, classId: u.classId, mode, incoming: inc.rows, acceptIssues: Array.isArray(b.acceptIssues) ? b.acceptIssues : [],
        choices: b.choices && typeof b.choices === 'object' ? b.choices : {}, actor: actorOf(u), fieldDefs: defs, newFields: inc.newFields,
      });
      return { ok: true, importId: out.importId, counts: out.counts, summary: summarizeDiff(out.diff) };
    },

    'GET /api/roster/imports': async (ctx) => {
      const u = requireUser(ctx);
      return { ok: true, imports: store.listRosterImports(u.classId, 30) };
    },

    'POST /api/roster/imports/:id/undo': async (ctx) => {
      const u = requireUser(ctx);
      const id = Number(ctx.params.id);
      if (!Number.isInteger(id) || id <= 0) fail(404, '没有找到这次导入记录');
      const r = undoRosterImport({ store, classId: u.classId, importId: id, actor: actorOf(u) });
      return { ok: true, ...r };
    },

    /* ================= 快捷检索 ================= */
    'GET /api/lookup': async (ctx) => {
      const u = requireUser(ctx);
      const q = ctx.url.searchParams;
      const scope = q.get('scope') === 'all' ? 'all' : 'class';
      const text = q.get('q') || '';
      const filters = {};
      const reserved = new Set(['q', 'scope']);
      for (const [k, v] of q.entries()) {
        if (reserved.has(k)) continue;
        if (!/^[a-z][a-z0-9_]{1,30}$/.test(k)) continue;
        const val = String(v || '').trim();
        if (val) filters[k] = val.slice(0, 60);
      }
      const res = searchStudents(store, { classId: u.classId, scope, q: text, filters });
      return { ok: true, ...res, fields: store.listRosterFields(u.classId).filter((f) => f.enabled) };
    },

    'GET /api/lookup/member/:id': async (ctx) => {
      const u = requireUser(ctx);
      const id = Number(ctx.params.id);
      if (!Number.isInteger(id) || id <= 0) fail(404, '成员不存在');
      const full = store.listRosterFull(u.classId, { includeInactive: true });
      const r = full.find((x) => x.id === id);
      if (!r) fail(404, '成员不存在');
      const defs = store.listRosterFields(u.classId, { includeDisabled: true });
      const cls = store.getClass(u.classId);
      // 邮箱 / 手机属 L0：只有具备「查看班级名单」权限（或超管）才在同学卡片里返回
      const canContact = u.role === 'owner' || !!(u.permissions && u.permissions.roster);
      return {
        ok: true,
        member: {
          rosterId: r.id, name: r.name, studentNo: r.studentNo || '', email: canContact ? (r.email || '') : '', phone: canContact ? (r.phone || '') : '', active: r.active,
          className: cls?.name || '', fields: defs.map((f) => ({ key: f.key, label: f.label, enabled: f.enabled, value: r.fields[f.key] || '' })),
          tasks: store.rosterTaskStatus(u.classId, r.id),
        },
      };
    },

    'GET /api/lookup/files': async (ctx) => {
      const u = requireUser(ctx);
      if (!lookupDataDir) return { ok: true, disabled: true, count: 0, matches: [], indexed: false, status: { disabled: true, fileCount: 0, files: [], indexed: null, needsRebuild: false } };
      const res = searchLookupFiles(lookupDataDir, { q: ctx.url.searchParams.get('q') || '' });
      return { ok: true, ...res, status: lookupFilesStatus(lookupDataDir) };
    },

    'POST /api/lookup/rebuild': async (ctx) => {
      requireUser(ctx);
      if (!lookupDataDir) fail(400, '演示模式下没有本地花名册文件');
      try {
        const out = rebuildLookupIndex(lookupDataDir);
        return { ok: true, ...out, status: lookupFilesStatus(lookupDataDir) };
      } catch (e) {
        fail(400, (e && e.message) || '重建索引失败');
      }
    },
  };
}
