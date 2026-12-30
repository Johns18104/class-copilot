/**
 * 班级名单增强（0.11.4 增强 D）：
 * - 名单页：即时搜索 + 扩展字段筛选、扩展字段列、单人编辑 / 新增 / 停用恢复
 * - 扩展字段设置（内置勾选启用 / 自定义字段增删改）
 * - 表格导入：粘贴或上传 xlsx/csv → 列映射 → 干跑对比 → 逐字段勾选 → 确认写入 → 可撤销
 * - 本地花名册文件检索（data/lookup/，有文件时才显示）
 * - 全局搜索条（Ctrl/⌘ K）+ 同学卡片（基础信息 + 扩展字段 + 任务状态）
 */
import { api } from '../api.js';
import { h, mount, toast, fmtTime, openModal, writable, isDemo, ownerOnly, isOwnerStaff } from '../ui.js';

/* ===================== 公共小工具 ===================== */

function saveBlob(blob, name) {
  const u = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = u; a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(u), 4000);
}

function fieldMap(fields) {
  return Object.fromEntries((fields || []).map((f) => [f.key, f]));
}

function hayOf(m, fields) {
  const parts = [m.name, m.studentNo || '', ...fields.map((f) => m.fields?.[f.key] || ''), ...fields.map((f) => f.label)];
  return parts.join('|').toLowerCase().replace(/[\s\u3000]+/g, '');
}

function memberFieldsModal({ member, fields, onSaved }) {
  let modal;
  const isNew = !member;
  const defs = fields.filter((f) => f.enabled);
  const inputs = {};
  const box = (label, el) => h('label', { class: 'roster-form-row' }, h('span', { class: 'roster-form-label', text: label }), el);
  const nameIn = h('input', { type: 'text', value: member?.name || '', maxlength: '32' });
  const noIn = h('input', { type: 'text', value: member?.studentNo || '', maxlength: '40', placeholder: '如 M2026001' });
  const emailIn = h('input', { type: 'email', value: member?.email || '', maxlength: '120' });
  const phoneIn = h('input', { type: 'tel', value: member?.phone || '', maxlength: '20' });
  inputs.name = nameIn; inputs.studentNo = noIn; inputs.email = emailIn; inputs.phone = phoneIn;
  const fieldInputs = defs.map((f) => {
    const cur = member?.fields?.[f.key] || '';
    let el;
    if (f.type === 'select') {
      el = h('select', {}, h('option', { value: '', text: '（未填）' }), f.options.map((o) => h('option', { value: o, text: o, selected: o === cur })));
    } else if (f.type === 'multi') {
      el = h('input', { type: 'text', placeholder: f.options.length ? `可多选，用顿号或逗号分隔：${f.options.join('、')}` : '多个值用顿号分隔', value: cur });
    } else {
      el = h('input', { type: 'text', value: cur, maxlength: '200', placeholder: '选填' });
    }
    inputs['f:' + f.key] = el;
    return box(f.label, el);
  });
  const saveBtn = h('button', { class: 'btn btn-primary', type: 'button' }, isNew ? '添加成员' : '保存修改');
  const body = h('div', {},
    h('h2', { text: isNew ? '添加成员' : `编辑成员：${member.name}` }),
    h('p', { class: 'desc', text: '学号、邮箱、手机不会出现在检索结果里；停用成员请用名单里的「停用」。' }),
    box('姓名 *', nameIn), box('学号', noIn), box('邮箱', emailIn), box('手机', phoneIn),
    ...fieldInputs,
    h('div', { class: 'row action-row' },
      h('button', { class: 'btn', type: 'button', onClick: () => modal.close() }, '取消'), saveBtn)
  );
  saveBtn.addEventListener('click', async () => {
    if (!nameIn.value.trim()) { toast('请填写姓名', 'err'); return; }
    const payload = { name: nameIn.value.trim(), studentNo: noIn.value.trim(), email: emailIn.value.trim(), phone: phoneIn.value.trim(), fields: {} };
    for (const f of defs) payload.fields[f.key] = inputs['f:' + f.key].value.trim();
    saveBtn.disabled = true;
    try {
      if (isNew) await api('/api/roster', { method: 'POST', body: payload });
      else await api(`/api/roster/${member.rosterId || member.id}`, { method: 'PATCH', body: payload });
      toast(isNew ? '已添加成员' : '已保存');
      modal.close();
      onSaved();
    } catch (e) {
      toast(e.message || '保存失败', 'err');
    } finally { saveBtn.disabled = false; }
  });
  modal = openModal((el) => {
    el.appendChild(body);
    setTimeout(() => nameIn.focus(), 30);
  });
}

/* ===================== 字段设置弹窗 ===================== */

function fieldsModal({ fields, onChanged }) {
  let body;
  const render = (list) => {
    const rows = list.map((f) => {
      const chk = h('input', { type: 'checkbox', checked: f.enabled });
      chk.addEventListener('change', async () => {
        try {
          await api(`/api/roster/fields/${encodeURIComponent(f.key)}`, { method: 'PATCH', body: { enabled: chk.checked } });
          f.enabled = chk.checked;
          toast(chk.checked ? `已启用「${f.label}」` : `已停用「${f.label}」`);
          onChanged();
        } catch (e) { chk.checked = !chk.checked; toast(e.message || '操作失败', 'err'); }
      });
      let ops = null;
      if (!f.builtin) {
        ops = h('button', { class: 'btn btn-ghost btn-sm', type: 'button', text: '删除', onClick: async () => {
          if (!confirm(`删除字段「${f.label}」及其全部取值？（不可恢复）`)) return;
          try { await api(`/api/roster/fields/${encodeURIComponent(f.key)}`, { method: 'DELETE' }); toast('已删除字段'); modal.close(); onChanged(); } catch (e) { toast(e.message || '删除失败', 'err'); }
        } });
      }
      return h('div', { class: 'roster-field-row' },
        h('label', { class: 'roster-field-toggle' }, chk, h('span', { text: f.label })),
        h('span', { class: 'muted', text: (f.builtin ? '内置 · ' : '自定义 · ') + ({ text: '文本', select: '单选', multi: '多选' }[f.type] || '文本') + (f.options?.length ? `（${f.options.join(' / ')}）` : '') }),
        ops
      );
    });
    const labelIn = h('input', { type: 'text', placeholder: '新字段名称（1–12 字，如 兴趣方向）', maxlength: '12' });
    const typeIn = h('select', {}, h('option', { value: 'text', text: '文本' }), h('option', { value: 'select', text: '单选' }), h('option', { value: 'multi', text: '多选' }));
    const optIn = h('input', { type: 'text', placeholder: '选项，用顿号或逗号分隔（单选/多选时填）', class: 'hidden' });
    typeIn.addEventListener('change', () => optIn.classList.toggle('hidden', typeIn.value === 'text'));
    const addBtn = h('button', { class: 'btn btn-sm', type: 'button', text: '添加字段', onClick: async () => {
      const label = labelIn.value.trim();
      if (!label) { toast('请填写字段名称', 'err'); return; }
      try {
        await api('/api/roster/fields', { method: 'POST', body: { label, type: typeIn.value, options: optIn.value } });
        toast(`已添加字段「${label}」`);
        labelIn.value = ''; optIn.value = '';
        modal.close(); onChanged();
      } catch (e) { toast(e.message || '添加失败', 'err'); }
    } });
    mount(body, h('h2', { text: '字段设置' }),
      h('p', { class: 'desc', text: '固定四列（姓名、学号、邮箱、手机）始终保留。勾选启用后，该字段会显示在名单表格、搜索结果与导出里；停用不会删除已填的值。' }),
      h('div', { class: 'roster-field-list' }, rows),
      h('div', { class: 'roster-field-add' }, labelIn, typeIn, optIn, addBtn),
      h('div', { class: 'row action-row' }, h('button', { class: 'btn', type: 'button', text: '完成', onClick: () => modal.close() })));
  };
  let modal = openModal((el) => {
    body = h('div', {});
    el.appendChild(body);
    render(fields);
  });
}

/* ===================== 导入表格弹窗 ===================== */

function parseTargetLabel(t, fieldDefs, types) {
  if (!t) return '忽略';
  if (t.kind === 'fixed') return ({ name: '姓名', studentNo: '学号', email: '邮箱', phone: '手机' })[t.field] || '?';
  const f = fieldDefs.find((x) => x.key === t.key);
  return f ? f.label : `新字段`;
}

function importModal({ fields, onDone, closeOuter }) {
  const state = { text: '', filename: '', fileBase64: '', mode: 'incremental', mapping: null, headerRow: null, acceptIssues: [], preview: null, choices: { changes: {}, disable: {}, add: [] }, busy: false };
  // choices.add 仅在「取消勾选某些新增行」时记录集合；默认全部
  state.excludedAdd = new Set();
  const body = h('div', {});
  const needClose = closeOuter;

  async function callPreview() {
    if (state.busy) return;
    const payload = { mode: state.mode };
    if (state.fileBase64) { payload.fileBase64 = state.fileBase64; payload.filename = state.filename; }
    else payload.text = state.text;
    if (Array.isArray(state.mapping)) payload.mapping = state.mapping;
    if (state.headerRow) payload.headerRow = state.headerRow;
    if (state.acceptIssues.length) payload.acceptIssues = state.acceptIssues;
    state.busy = true;
    try {
      const res = await api('/api/roster/import/preview', { method: 'POST', body: payload });
      state.preview = res;
      state.headerRow = res.headerDetection?.source === 'manual' ? res.headerRow : null;
      const nfByKey = new Map((res.newFields || []).map((f) => [f.key, f]));
      const keepNew = (t) => (t && t.kind === 'field' && nfByKey.has(t.key) && !fields.some((f) => f.key === t.key)
        ? { kind: 'field', key: t.key, newField: { label: nfByKey.get(t.key).label, type: nfByKey.get(t.key).type, options: nfByKey.get(t.key).options || [] } }
        : t);
      state.mapping = res.columns.map((c) => ({ index: c.index, target: keepNew(c.target) })).concat(res.unknown.map((u) => ({ index: u.index, target: null })));
      state.acceptIssues = state.acceptIssues.filter((ln) => res.diff.issues.some((i) => i.line === ln && i.type === 'sid_name_conflict'));
      state.excludedAdd = new Set();
      state.choices = { changes: {}, disable: {} };
      renderPreview();
    } catch (e) {
      // 手动换表头失败时回滚到当前预览正在用的表头行与列映射，并重绘让下拉框回到当前表头行
      state.headerRow = state.preview?.headerDetection?.source === 'manual' ? state.preview.headerRow : null;
      toast(e.message || '对比失败', 'err');
      if (state.preview) {
        const res = state.preview;
        const nfByKey = new Map((res.newFields || []).map((f) => [f.key, f]));
        const keepNew = (t) => (t && t.kind === 'field' && nfByKey.has(t.key) && !fields.some((f) => f.key === t.key)
          ? { kind: 'field', key: t.key, newField: { label: nfByKey.get(t.key).label, type: nfByKey.get(t.key).type, options: nfByKey.get(t.key).options || [] } }
          : t);
        state.mapping = res.columns.map((c) => ({ index: c.index, target: keepNew(c.target) })).concat(res.unknown.map((u) => ({ index: u.index, target: null })));
        renderPreview();
      }
    } finally { state.busy = false; }
  }

  async function doApply() {
    if (state.busy || !state.preview) return;
    const d = state.preview.diff;
    const payload = { mode: state.mode };
    if (state.fileBase64) { payload.fileBase64 = state.fileBase64; payload.filename = state.filename; }
    else payload.text = state.text;
    if (Array.isArray(state.mapping)) payload.mapping = state.mapping;
    if (state.headerRow) payload.headerRow = state.headerRow;
    if (state.acceptIssues.length) payload.acceptIssues = state.acceptIssues;
    const choices = {};
    // 新增：排除掉用户取消勾选的行
    const allAddLines = d.added.map((a) => a.line);
    const keptAdd = allAddLines.filter((ln) => !state.excludedAdd.has(ln));
    if (keptAdd.length !== allAddLines.length) choices.add = keptAdd;
    // 修改：只记录被取消的字段
    const ch = {};
    for (const c of d.changed) {
      const cur = state.choices.changes[c.rosterId] || {};
      const offs = {};
      let anyOff = false;
      for (const x of c.changes) if (cur[x.key] === false) { offs[x.key] = false; anyOff = true; }
      if (anyOff) ch[c.rosterId] = offs;
    }
    if (Object.keys(ch).length) choices.changes = ch;
    // 覆盖模式停用：默认全部停用，用户取消勾选的保留
    if (state.mode === 'overwrite' && d.missing.length) {
      const disable = d.missing.map((m) => m.rosterId).filter((id) => state.choices.disable[id] !== false);
      choices.disable = disable;
    }
    payload.choices = choices;
    state.busy = true;
    try {
      const res = await api('/api/roster/import/apply', { method: 'POST', body: payload });
      toast(`已导入：${res.summary}`);
      closeOuter && closeOuter();
      onDone();
    } catch (e) {
      toast(e.message || '导入失败', 'err');
    } finally { state.busy = false; }
  }

  function renderSource() {
    const ta = h('textarea', { class: 'roster-import-text', placeholder: '从 Excel / WPS 复制整张表（含表头一行）粘贴到这里，例如：\n姓名\t学号\t宿舍\t生源地-省\t班级/方向\n张三\tM2026001\t1号楼201\t河南\t软件工程\n李四\tM2026002\t1号楼202\t江苏\t软件工程\n\n也支持 CSV（逗号分隔）。', value: state.text });
    ta.addEventListener('input', () => { state.text = ta.value; state.fileBase64 = ''; });
    const fileIn = h('input', { type: 'file', accept: '.xlsx,.xlsm,.csv,.tsv' });
    const fileInfo = h('span', { class: 'muted', text: state.filename ? `已选文件：${state.filename}` : '' });
    fileIn.addEventListener('change', () => {
      const f = fileIn.files && fileIn.files[0];
      if (!f) return;
      if (f.size > 8 * 1024 * 1024) { toast('文件太大了（最大 8MB）', 'err'); fileIn.value = ''; return; }
      const rd = new FileReader();
      rd.onload = () => {
        state.fileBase64 = String(rd.result || '').replace(/^data:[^,]*,/, '');
        state.filename = f.name;
        state.text = '';
        fileInfo.textContent = `已选文件：${f.name}`;
        ta.value = '';
      };
      rd.readAsDataURL(f);
    });
    const modeRadios = [['incremental', '增量（推荐）', '只新增与更新本次表里出现的人；没出现的人不动'], ['overwrite', '覆盖', '以新表为准：没出现的人会停用（不删除，历史记录保留）']].map(([v, label, desc]) => {
      const r = h('input', { type: 'radio', name: 'roster-import-mode', value: v, checked: state.mode === v });
      r.addEventListener('change', () => { if (r.checked) { state.mode = v; } });
      return h('label', { class: 'roster-import-mode' }, r, h('span', {}, h('strong', { text: label }), ' — ' + desc));
    });
    const btn = h('button', { class: 'btn btn-primary', type: 'button', text: '读取并对比（不写入）' });
    btn.addEventListener('click', () => {
      if (!state.fileBase64 && !state.text.trim()) { toast('请先粘贴表格内容或选择文件', 'err'); return; }
      state.mapping = null;
      state.headerRow = null;
      callPreview();
    });
    mount(body,
      h('h2', { text: '导入名单表格' }),
      h('p', { class: 'desc', text: '第一步：粘贴或上传表格 → 读取并对比（只算不写）→ 核对列映射与变化 → 确认后才写入，写入后可在名单页撤销。' }),
      h('div', { class: 'roster-import-modes' }, modeRadios),
      h('label', { class: 'roster-import-file' }, h('span', { text: '或上传文件：' }), fileIn, fileInfo),
      ta,
      h('div', { class: 'row action-row' }, h('button', { class: 'btn', type: 'button', text: '取消', onClick: () => closeOuter && closeOuter() }), btn));
  }

  function renderPreview() {
    const pv = state.preview;
    if (!pv) { renderSource(); return; }
    const d = pv.diff;
    const allFields = fields;
    const mapRow = (index, header) => {
      const cur = state.mapping.find((m) => m.index === index)?.target || null;
      const sel = h('select', {});
      sel.appendChild(h('option', { value: '', text: '忽略这一列' }));
      for (const [v, label] of [['fixed:name', '姓名'], ['fixed:studentNo', '学号'], ['fixed:email', '邮箱'], ['fixed:phone', '手机']]) sel.appendChild(h('option', { value: v, text: label, selected: cur && cur.kind === 'fixed' && `fixed:${cur.field}` === v }));
      for (const f of allFields) sel.appendChild(h('option', { value: 'field:' + f.key, text: f.label, selected: cur && cur.kind === 'field' && cur.key === f.key }));
      sel.appendChild(h('option', { value: 'new', text: '作为新字段加入（文本）', selected: cur && cur.kind === 'field' && cur.newField }));
      sel.value = cur ? (cur.kind === 'fixed' ? 'fixed:' + cur.field : (cur.newField ? 'new' : 'field:' + cur.key)) : '';
      sel.addEventListener('change', () => {
        const v = sel.value;
        const entry = state.mapping.find((m) => m.index === index) || (state.mapping.push({ index, target: null }), state.mapping[state.mapping.length - 1]);
        if (!v) entry.target = null;
        else if (v === 'new') {
          const key = 'f_' + Math.random().toString(36).slice(2, 8).padEnd(6, '0');
          entry.target = { kind: 'field', key, newField: { label: header.slice(0, 12) || '新字段', type: 'text', options: [] } };
        } else if (v.startsWith('fixed:')) entry.target = { kind: 'fixed', field: v.slice(6) };
        else entry.target = { kind: 'field', key: v.slice(6) };
        state.mapping = state.mapping.map((x) => x).sort((a, b) => a.index - b.index);
        callPreview();
      });
      return h('div', { class: 'roster-map-row' }, h('span', { class: 'roster-map-head', text: `第 ${index + 1} 列「${header || '（空）'}」→` }), sel);
    };

    const parts = [];
    parts.push(h('h2', { text: '核对导入内容' }));
    parts.push(h('p', { class: 'desc', text: `模式：${pv.mode === 'overwrite' ? '覆盖（新表里没出现的人将停用）' : '增量（只新增与更新）'} · 规则版摘要：${pv.summary}` }));
    // 表头识别结果 + 手动指定（表头上面有表名/标题行时自动跳过；识别不准可手动换一行）
    const hd = pv.headerDetection || {};
    const confLabel = { high: '高', medium: '中', low: '一般' }[hd.confidence] || '';
    const detText = hd.source === 'auto'
      ? `已自动识别第 ${pv.headerRow} 行为表头${hd.skippedRows ? `（已跳过上方 ${hd.skippedRows} 行表名/标题）` : ''}，识别到 ${hd.knownCount} 个字段名，把握：${confLabel}。`
      : hd.source === 'manual'
        ? `已按你手动指定的第 ${pv.headerRow} 行作为表头。`
        : `没有识别到明显的表头行，暂按第 ${pv.headerRow} 行处理；如果不对，请在下面手动指定。`;
    const rowSel = h('select', { class: 'roster-header-select' }, (pv.rowPreviews || []).map((rp) => h('option', { value: String(rp.row), text: `第 ${rp.row} 行：${rp.text || '（空行）'}` })));
    rowSel.value = String(pv.headerRow || 1);
    rowSel.addEventListener('change', () => {
      state.mapping = null;
      state.acceptIssues = [];
      state.headerRow = Number(rowSel.value) || (pv.headerRow || 1);
      callPreview();
    });
    parts.push(h('div', { class: 'roster-header-detect' },
      h('div', { class: 'roster-header-detect-text', text: detText }),
      h('label', { class: 'roster-header-detect-pick' }, h('span', { text: '表头不是这一行？手动指定：' }), rowSel)));
    parts.push(h('div', { class: 'roster-map-grid' },
      h('div', { class: 'roster-map-title', text: '列映射（改了会自动重新对比）' }),
      pv.headers.map((hd, i) => mapRow(i, hd)),
      state.mapping.some((m) => m.target && m.target.newField) ? h('div', { class: 'hint', text: '标为「新字段」的列会在导入后保存为自定义文本字段，可在「字段设置」里改名/改类型。' }) : null));

    // 概览
    parts.push(h('div', { class: 'roster-diff-stats' },
      ['新增 ' + d.counts.added + ' 人', '变更 ' + d.counts.changed + ' 人', '无变化 ' + d.counts.unchanged + ' 人', '异常 ' + d.counts.issues + ' 条', ...(pv.mode === 'overwrite' ? ['将停用 ' + d.counts.missing + ' 人'] : [])].map((t) => h('span', { class: 'roster-chip', text: t }))));

    // 新增
    if (d.added.length) {
      parts.push(h('h3', { class: 'roster-diff-h', text: `新增 ${d.added.length} 人` }));
      const rows = d.added.map((a) => {
        const chk = h('input', { type: 'checkbox', checked: !state.excludedAdd.has(a.line) });
        chk.addEventListener('change', () => { if (chk.checked) state.excludedAdd.delete(a.line); else state.excludedAdd.add(a.line); });
        const extras = [a.email, a.phone, ...(a.fieldsList || []).map((f) => f.label + '：' + f.value)].filter(Boolean).join('；');
        return h('label', { class: 'roster-diff-row' }, chk, h('span', {}, h('strong', { text: a.name }), ` ${a.studentNo || '（无学号）'}`, extras ? h('span', { class: 'muted', text: ' · ' + extras }) : null));
      });
      parts.push(h('div', { class: 'roster-diff-list' }, rows));
    }

    // 修改（字段级勾选）
    if (d.changed.length) {
      parts.push(h('h3', { class: 'roster-diff-h', text: `信息变更 ${d.changed.length} 人（可逐字段勾选）` }));
      const rows = d.changed.map((c) => {
        const opts = c.changes.map((x) => {
          const chk = h('input', { type: 'checkbox', checked: true });
          chk.addEventListener('change', () => {
            if (!state.choices.changes[c.rosterId]) state.choices.changes[c.rosterId] = {};
            state.choices.changes[c.rosterId][x.key] = chk.checked;
          });
          return h('label', { class: 'roster-change-item' }, chk, h('span', {}, `${x.label}：`, h('span', { class: 'muted', text: x.from || '（空）' }), ' → ', h('strong', { text: x.to || '（空）' })));
        });
        return h('div', { class: 'roster-diff-row block' }, h('div', { class: 'roster-change-head' }, h('strong', { text: c.name }), h('span', { class: 'muted', text: ` ${c.studentNo}（第 ${c.line} 行）` })), h('div', { class: 'roster-change-opts' }, opts));
      });
      parts.push(h('div', { class: 'roster-diff-list' }, rows));
    }

    // 异常
    if (d.issues.length) {
      parts.push(h('h3', { class: 'roster-diff-h', text: `异常 ${d.issues.length} 条（默认不导入）` }));
      const rows = d.issues.map((it) => {
        let extra = null;
        if (it.type === 'sid_name_conflict') {
          const chk = h('input', { type: 'checkbox', checked: state.acceptIssues.includes(it.line) });
          chk.addEventListener('change', () => {
            if (chk.checked) { if (!state.acceptIssues.includes(it.line)) state.acceptIssues.push(it.line); }
            else state.acceptIssues = state.acceptIssues.filter((x) => x !== it.line);
            callPreview();
          });
          extra = h('label', { class: 'roster-issue-force' }, chk, h('span', { text: '核对无误，按修改处理' }));
        }
        return h('div', { class: 'roster-diff-row' }, h('span', {}, h('span', { class: 'roster-issue-line', text: `第 ${it.line} 行` }), ' ', it.message), extra);
      });
      parts.push(h('div', { class: 'roster-diff-list' }, rows));
    }

    // 覆盖模式：将停用
    if (pv.mode === 'overwrite' && d.missing.length) {
      parts.push(h('h3', { class: 'roster-diff-h', text: `未出现在新表 ${d.missing.length} 人（默认停用，取消勾选则保留在册）` }));
      const rows = d.missing.map((m) => {
        const chk = h('input', { type: 'checkbox', checked: state.choices.disable[m.rosterId] !== false });
        chk.addEventListener('change', () => { state.choices.disable[m.rosterId] = chk.checked; });
        return h('label', { class: 'roster-diff-row' }, chk, h('span', {}, h('strong', { text: m.name }), ` ${m.studentNo || ''}`));
      });
      parts.push(h('div', { class: 'roster-diff-list' }, rows));
    }

    const applyBtn = h('button', { class: 'btn btn-primary', type: 'button', text: `确认导入（新增 ${d.counts.added} · 变更 ${d.counts.changed}${pv.mode === 'overwrite' ? ' · 停用 ' + d.counts.missing : ''}）` });
    applyBtn.addEventListener('click', doApply);
    parts.push(h('div', { class: 'row action-row' },
      h('button', { class: 'btn', type: 'button', text: '返回修改表格', onClick: () => { state.preview = null; state.mapping = null; state.headerRow = null; state.acceptIssues = []; renderSource(); } }),
      applyBtn));
    mount(body, parts);
  }

  openModal((el, close) => {
    el.appendChild(body);
    closeOuter = close;
    renderSource();
  });
}

/* ===================== 导出名单弹窗（仅超管） ===================== */

function exportModal({ clsName, total }) {
  let modal;
  const fmtRadios = [
    ['xlsx', 'Excel 工作簿（.xlsx，推荐）', '可直接用 Excel / WPS 打开继续编辑'],
    ['csv', 'CSV 文本（.csv）', 'UTF-8 带 BOM，Excel / WPS 可直接打开，也方便导入其他系统'],
  ].map(([v, label, desc]) => {
    const r = h('input', { type: 'radio', name: 'roster-export-format', value: v, checked: v === 'xlsx' });
    return h('label', { class: 'roster-import-mode' }, r, h('span', {}, h('strong', { text: label }), ' — ' + desc));
  });
  const inactiveChk = h('input', { type: 'checkbox' });
  const btn = h('button', { class: 'btn btn-primary', type: 'button', text: '导出并下载' });
  btn.addEventListener('click', async () => {
    const picked = document.querySelector('input[name="roster-export-format"]:checked');
    const fmt = picked && picked.value === 'csv' ? 'csv' : 'xlsx';
    btn.disabled = true;
    try {
      const qs = new URLSearchParams({ format: fmt });
      if (inactiveChk.checked) qs.set('includeInactive', '1');
      const res = await fetch('/api/roster/export?' + qs.toString(), { credentials: 'same-origin' });
      if (!res.ok) {
        let msg = '导出失败';
        try { const j = await res.json(); if (j && j.error) msg = j.error; } catch { /* ignore */ }
        throw new Error(msg);
      }
      const blob = await res.blob();
      const cd = res.headers.get('Content-Disposition') || '';
      let fname = '';
      const m = /filename\*=UTF-8''([^;]+)/i.exec(cd);
      if (m) { try { fname = decodeURIComponent(m[1]); } catch { /* ignore */ } }
      if (!fname) fname = `班级名单.${fmt}`;
      saveBlob(blob, fname);
      toast('已导出：' + fname);
      modal.close();
    } catch (e) {
      toast(e.message || '导出失败', 'err');
    } finally { btn.disabled = false; }
  });
  const body = h('div', {},
    h('h2', { text: '导出班级名单' }),
    h('p', { class: 'desc', text: `导出当前在册的 ${total} 位同学（${clsName || '本班'}）：序号、学号、姓名、已启用的扩展字段、邮箱、手机。文件里含邮箱、手机等个人信息，请只用于班级事务、妥善保管。` }),
    h('div', { class: 'roster-import-modes' }, fmtRadios),
    h('label', { class: 'roster-import-mode' }, inactiveChk, h('span', {}, h('strong', { text: '包含已停用成员' }), ' — 多一列「状态」，会一并导出已停用的同学')),
    h('div', { class: 'row action-row' }, h('button', { class: 'btn', type: 'button', text: '取消', onClick: () => modal.close() }), btn));
  modal = openModal((el) => { el.appendChild(body); });
}

/* ===================== 同学卡片弹窗 ===================== */

export function openMemberCard(rosterId, { editable, fields, onChanged }) {
  openModal((el, close) => {
    el.appendChild(h('div', { class: 'muted', text: '加载中…' }));
    api(`/api/lookup/member/${rosterId}`).then(({ member }) => {
      const defs = fields && fields.length ? fields : member.fields;
      const rows = [
        ['姓名', member.name], ['学号', member.studentNo || '（未填）'],
        ['邮箱', member.email || '（未填）'], ['手机', member.phone || '（未填）'], ['所在班', member.className || ''],
        ...defs.filter((f) => f.enabled).map((f) => [f.label, member.fields?.find((x) => x.key === f.key)?.value || '（未填）']),
        ['状态', member.active ? '在册' : '已停用'],
      ];
      const missing = member.tasks?.collectMissing || [];
      const mats = member.tasks?.material || [];
      mount(el,
        h('div', { class: 'row row-between' }, h('h2', { text: member.name }), h('button', { class: 'btn btn-ghost btn-sm', type: 'button', text: '关闭', onClick: close })),
        h('dl', { class: 'roster-card-dl' }, rows.map(([k, v]) => [h('dt', { text: k }), h('dd', { text: v })]).flat()),
        h('h3', { class: 'roster-diff-h', text: '任务状态' }),
        missing.length ? h('div', { class: 'roster-card-tasks' }, h('div', { class: 'muted', text: '未提交的文档收集：' }), missing.map((t) => h('span', { class: 'roster-chip warn', text: t.title }))) : h('div', { class: 'muted', text: '文档收集：没有未交的任务' }),
        mats.length ? h('div', { class: 'roster-card-tasks' }, h('div', { class: 'muted', text: '纸质材料收发统计：' }), mats.map((t) => h('span', { class: 'roster-chip' + (t.isDone === false ? ' warn' : ''), text: `${t.title} · ${t.statusLabel || '未标记'}` }))) : null,
        editable ? h('div', { class: 'row action-row' },
          h('button', { class: 'btn btn-primary', type: 'button', text: '编辑信息', onClick: () => {
            close();
            memberFieldsModal({ member, fields: defs, onSaved: () => { onChanged && onChanged(); } });
          } })) : null);
    }).catch((e) => { mount(el, h('div', { class: 'muted', text: e.message || '加载失败' })); });
  });
}

/* ===================== 名单页 ===================== */

export async function renderRoster(el, { cls } = {}) {
  const demo = isDemo();
  const owner = isOwnerStaff();
  const state = { data: null, q: '', filters: {}, editing: null };
  const host = h('div', {});
  mount(el, host);

  async function load() {
    try {
      state.data = await api('/api/roster');
      renderAll();
    } catch (e) { toast(e.message || '加载失败', 'err'); }
  }

  function enabledFields() {
    return (state.data.fields || []).filter((f) => f.enabled);
  }

  function distinctValues(key) {
    const set = new Set();
    for (const m of state.data.roster) {
      const v = m.fields?.[key];
      if (v) {
        if (v.length <= 20) set.add(v);
      }
    }
    return [...set].slice(0, 30);
  }

  function filteredRoster() {
    const fields = enabledFields();
    const words = state.q.trim().toLowerCase().replace(/[\s\u3000]+/g, ' ').split(' ').filter(Boolean).map((w) => w.replace(/\s+/g, ''));
    const activeFilters = Object.entries(state.filters).filter(([, v]) => String(v || '').trim());
    return state.data.roster.filter((m) => {
      for (const [k, v] of activeFilters) {
        const val = (m.fields?.[k] || '').toLowerCase();
        if (!val.includes(String(v).trim().toLowerCase())) return false;
      }
      if (!words.length) return true;
      const hay = hayOf(m, fields);
      return words.every((w) => hay.includes(w));
    });
  }

  function renderTable() {
    const fields = enabledFields();
    const list = filteredRoster();
    const box = h('div', {});
    if (!state.data.roster.length) {
      box.appendChild(h('div', { class: 'empty', text: owner ? '还没有名单。点右上角「导入表格」或「添加成员」开始。' : '还没有名单。请找超管导入班级名单。' }));
      return box;
    }
    if (!list.length) {
      box.appendChild(h('div', { class: 'empty', text: '没有匹配的同学，换个关键词或清空筛选试试。' }));
      return box;
    }
    const head = h('thead', {}, h('tr', {},
      h('th', { text: '#' }), h('th', { text: '学号' }), h('th', { text: '姓名' }),
      ...fields.map((f) => h('th', { text: f.label })),
      h('th', { text: '邮箱' }), h('th', { text: '手机' }), ...(owner ? [h('th', { text: '操作' })] : [])));
    const rows = list.map((m, i) => h('tr', {},
      h('td', { class: 'muted', text: String(i + 1) }),
      h('td', { text: m.studentNo || '' }),
      h('td', {}, h('a', { href: 'javascript:void(0)', text: m.name, onClick: () => openMemberCard(m.id, { editable: !demo && owner, fields: state.data.fields, onChanged: load }) })),
      ...fields.map((f) => h('td', { text: m.fields?.[f.key] || '' })),
      h('td', { text: m.email || '' }),
      h('td', { text: m.phone || '' }),
      owner ? h('td', { class: 'roster-ops' },
        ...writable(
          h('button', { class: 'btn btn-ghost btn-sm', type: 'button', text: '编辑', onClick: () => memberFieldsModal({ member: m, fields: state.data.fields, onSaved: load }) }),
          h('button', { class: 'btn btn-ghost btn-sm', type: 'button', text: '停用', onClick: async () => {
            if (!confirm(`停用「${m.name}」？停用后不再出现在名单和任务里，历史记录保留，可随时恢复。`)) return;
            try { await api(`/api/roster/${m.id}/disable`, { method: 'POST', body: {} }); toast('已停用'); load(); } catch (e) { toast(e.message || '操作失败', 'err'); }
          } })
        )
      ) : null
    ));
    box.appendChild(h('div', { class: 'table-wrap' }, h('table', {}, head, h('tbody', {}, rows))));
    return box;
  }

  function renderAll() {
    const d = state.data;
    const fields = enabledFields();
    const qIn = h('input', { type: 'search', class: 'roster-search', placeholder: '搜索姓名 / 学号 / 宿舍 / 生源地…（多个词用空格）', value: state.q });
    qIn.addEventListener('input', () => { state.q = qIn.value; refreshTable(); });
    const filterSelects = fields.map((f) => {
      const vals = distinctValues(f.key);
      if (!vals.length && !state.filters[f.key]) return null;
      const sel = h('select', { class: 'roster-filter' }, h('option', { value: '', text: `全部${f.label}` }), vals.map((v) => h('option', { value: v, text: v, selected: state.filters[f.key] === v })));
      sel.addEventListener('change', () => { if (sel.value) state.filters[f.key] = sel.value; else delete state.filters[f.key]; refreshTable(); });
      return sel;
    }).filter(Boolean);
    let tableHost = h('div', {});
    function refreshTable() { mount(tableHost, renderTable()); }

    const actions = demo || !owner ? [] : [
      h('button', { class: 'btn btn-sm', type: 'button', text: '字段设置', onClick: () => fieldsModal({ fields: d.fields, onChanged: () => load() }) }),
      h('button', { class: 'btn btn-sm', type: 'button', text: '添加成员', onClick: () => memberFieldsModal({ member: null, fields: d.fields, onSaved: load }) }),
      h('button', { class: 'btn btn-primary btn-sm', type: 'button', text: '导入表格', onClick: () => importModal({ fields: d.fields, onDone: load }) }),
      h('button', { class: 'btn btn-sm', type: 'button', text: '导出名单', onClick: () => exportModal({ clsName: cls?.name || '', total: d.roster.length }) }),
    ];
    const importRows = (d.imports || []).map((im) => {
      const c = im.counts || {};
      const undoBtn = demo ? null : h('button', { class: 'btn btn-ghost btn-sm', type: 'button', text: '撤销这次导入', onClick: async () => {
        if (!confirm(`撤销导入 #${im.id}？将恢复这次被修改/停用的人，并移除这次新增的成员。`)) return;
        try { await api(`/api/roster/imports/${im.id}/undo`, { method: 'POST', body: {} }); toast('已撤销'); load(); } catch (e) { toast(e.message || '撤销失败', 'err'); }
      } });
      return h('div', { class: 'roster-import-item' },
        h('span', {}, h('strong', { text: `#${im.id} ${im.mode === 'overwrite' ? '覆盖' : '增量'}` }), ` · 新增 ${c.added || 0} · 修改 ${c.updated || 0}${c.disabled ? ` · 停用 ${c.disabled}` : ''}${c.fieldsCreated ? ` · 新字段 ${c.fieldsCreated}` : ''} · ${fmtTime(im.createdAt)} · ${im.actorName || '—'}`),
        im.undone ? h('span', { class: 'muted', text: '已撤销' }) : undoBtn);
    });

    const lookup = d.lookupFiles || {};
    let lookupPanel = null;
    if (!lookup.disabled && lookup.fileCount > 0) {
      const out = h('div', { class: 'roster-lookup-out' });
      const lq = h('input', { type: 'search', placeholder: '在本地花名册里查：姓名 / 班级 / 宿舍 / 生源地（如「软件 1 班」「河南」）' });
      const run = async () => {
        if (!lq.value.trim()) { out.textContent = ''; return; }
        try {
          const res = await api('/api/lookup/files?q=' + encodeURIComponent(lq.value.trim()));
          if (!res.count) { mount(out, h('div', { class: 'muted', text: res.hint || '没有匹配的同学' })); return; }
          mount(out, h('div', { class: 'muted', text: `找到 ${res.count} 人（仅姓名 / 学号 / 班级 / 宿舍 / 生源地，不含手机）` }),
            res.matches.slice(0, 30).map((m) => h('div', { class: 'roster-lookup-row' },
              h('strong', { text: m.name }), ` ${m.studentNo || ''}`,
              h('span', { class: 'muted', text: [m.className, m.dorm, [m.province, m.city].filter(Boolean).join(' ')].filter(Boolean).map((x) => ' · ' + x).join('') + `（${m.sources.slice(0, 2).join('；')}${m.sources.length > 2 ? '…' : ''}）` }))));
        } catch (e) { mount(out, h('div', { class: 'muted', text: e.message || '查询失败' })); }
      };
      let timer = null;
      lq.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(run, 250); });
      lookupPanel = h('div', { class: 'panel' },
        h('div', { class: 'row row-between' },
          h('div', {}, h('h2', { text: '本地花名册文件检索' }),
            h('p', { class: 'desc', text: `data/lookup/ 里有 ${lookup.fileCount} 个只读花名册（${lookup.files.slice(0, 3).join('、')}${lookup.files.length > 3 ? ' 等' : ''}）；${lookup.indexed ? `已索引 ${lookup.indexed.rows} 行（${fmtTime(lookup.indexed.builtAt)}）` : '尚未建立索引'}。只读派生数据，不参与任务通知。` })),
          ...writable(...ownerOnly(h('button', { class: 'btn btn-sm', type: 'button', text: lookup.needsRebuild || !lookup.indexed ? '重建索引' : '重新索引', onClick: async () => {
            try { const r = await api('/api/lookup/rebuild', { method: 'POST', body: {} }); toast(`已索引 ${r.rows} 行` + (r.errors?.length ? `，${r.errors.length} 个文件跳过` : '')); load(); } catch (e) { toast(e.message || '重建失败', 'err'); }
          } })))),
        lookup.indexed ? h('div', {}, lq, out) : null);
    }

    mount(host,
      h('div', { class: 'panel' },
        h('div', { class: 'row row-between' },
          h('div', {}, h('h2', { text: '班级名单' }),
            h('p', { class: 'desc', text: owner
              ? '所有收集、纸质材料收发统计、通知模块都共用这份名单。点姓名可看同学卡片；搜索即时生效，支持多个关键词（如「宿舍 201」「河南 女」）。'
              : '班委账号：班级名单为只读（可查看、搜索与打开同学卡片）；修改 / 导入 / 停用成员由超管操作。' })),
          h('div', { class: 'row' }, h('span', { class: 'muted', text: `共 ${d.roster.length} 人` }), ...actions)),
        h('div', { class: 'roster-toolbar' }, qIn, ...filterSelects),
        tableHost),
      (d.imports || []).length ? h('div', { class: 'panel' }, h('h2', { text: '最近导入记录' }), h('p', { class: 'desc', text: '每次表格导入都会留一份快照，可撤销最近的一次（新增的人移除、改过的人恢复）。' }), h('div', { class: 'roster-import-list' }, importRows)) : null,
      lookupPanel
    );
    mount(tableHost, renderTable());
  }

  await load();
  void cls;
}

/* ===================== 全局搜索条（顶栏） ===================== */

export function mountGlobalSearch(host) {
  const input = h('input', { type: 'search', class: 'gs-input', placeholder: '搜索同学（Ctrl/⌘ K）', autocomplete: 'off' });
  const drop = h('div', { class: 'gs-drop hidden' });
  const wrap = h('div', { class: 'gs-wrap' }, input, drop);
  mount(host, wrap);
  let timer = null;
  let seq = 0;
  let items = [];

  function close() { drop.classList.add('hidden'); }
  async function run() {
    const q = input.value.trim();
    if (!q) { close(); return; }
    const my = ++seq;
    try {
      const res = await api('/api/lookup?q=' + encodeURIComponent(q));
      if (my !== seq) return;
      items = res.matches || [];
      if (!items.length) { mount(drop, h('div', { class: 'gs-empty', text: '没有找到匹配的同学（可试试姓名、学号后四位、宿舍、生源地）' })); drop.classList.remove('hidden'); return; }
      mount(drop,
        items.slice(0, 20).map((m) => {
          const extra = [m.studentNo, m.dorm, [m.province, m.city].filter(Boolean).join(' '), m.track].filter(Boolean).join(' · ');
          return h('div', { class: 'gs-item', onClick: () => { close(); input.value = ''; openMemberCard(m.rosterId, { editable: !isDemo(), fields: null, onChanged: () => {} }); } },
            h('strong', { text: m.name }), h('span', { class: 'muted', text: ' ' + extra }),
            m.className ? h('span', { class: 'gs-class', text: m.className }) : null);
        }),
        items.length > 20 ? h('div', { class: 'gs-empty', text: `共 ${items.length} 人，只显示前 20 人，请输入更精确的关键词` }) : null);
      drop.classList.remove('hidden');
    } catch { /* 未登录等静默 */ }
  }
  input.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(run, 200); });
  input.addEventListener('focus', () => { if (input.value.trim()) run(); });
  input.addEventListener('keydown', (e) => { if (e.key === 'Escape') { input.value = ''; close(); input.blur(); } });
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && (e.key === 'k' || e.key === 'K')) {
      if (!wrap.isConnected) return;
      e.preventDefault();
      input.focus();
      input.select();
    }
  });
  document.addEventListener('mousedown', (e) => { if (!wrap.contains(e.target)) close(); });
}
