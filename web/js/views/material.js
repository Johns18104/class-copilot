import { api } from '../api.js';
import { h, mount, toast, fmtTime, copyText, isDemo, writable } from '../ui.js';

/* 纸质材料收发统计（管理端）：任务 / 状态标签 / 一键提醒 / 任务名单
 * 模型沿用旧看板：状态挂在每个任务上，含 名称 + 颜色 + 是否计入「已交/已发」；
 * 三种任务类型：收集（已交/未交锁定）、发放（已发/未发锁定）、其他（无默认状态、无进度条、至少保留 1 个状态）。
 */

const DONE_LABEL = { collect: '计入已交', distribute: '计入已发', other: '' };
const DONE_CHECK = DONE_LABEL;
const PENDING_WORD = { collect: '未交', distribute: '未发', other: '未标记' };

const COLORS = [
  { key: 'slate', label: '灰' },
  { key: 'green', label: '绿' },
  { key: 'orange', label: '橙' },
  { key: 'purple', label: '紫' },
  { key: 'red', label: '红' },
  { key: 'yellow', label: '黄' },
  { key: 'blue', label: '蓝' },
];

function swatchRow(selected, onPick) {
  return h('div', { class: 'swatch-row' }, COLORS.map((c) => h('button', {
    class: `swatch bg-${c.key}` + (c.key === selected ? ' is-on' : ''),
    type: 'button',
    title: c.label,
    'aria-label': `颜色：${c.label}`,
    onClick: () => onPick(c.key),
  })));
}

function fmtLocal(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function toLocalInput(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function renderMaterial(el, { cls }) {
  const demo = isDemo();
  let panel = null;
  let selectedTaskId = null;
  let editingTaskId = '';
  let formType = 'collect';
  let editingStatusId = null;
  let editStatusColor = '';
  let newStatusColor = 'orange';
  let closeMode = 'manual';

  /* ---------------- 静态骨架 ---------------- */
  const statusTaskName = h('span', { class: 'muted' });
  const taskListBox = h('div', { class: 'mat-task-list' });
  const statusDesc = h('p', { class: 'desc' });
  const statusListBox = h('div', { class: 'mat-status-list' });
  const newStatusInput = h('input', { type: 'text', placeholder: '状态名称，例如：已邮寄 / 已交电子版', maxlength: '20', class: 'mat-status-input' });
  const newStatusDone = h('input', { type: 'checkbox' });
  const newStatusDoneText = h('span');
  const newStatusDoneWrap = h('label', { class: 'check' }, newStatusDone, newStatusDoneText);
  const newStatusColorBox = h('div');
  const addStatusBtn = h('button', { class: 'btn btn-primary btn-sm', type: 'button' }, '新增状态');
  const remindBox = h('div');
  const rosterBox = h('div');

  const titleInput = h('input', { type: 'text', placeholder: '例如：实验室安全教育承诺书（纸质）', maxlength: '80' });
  const noticeInput = h('input', { type: 'text', placeholder: '说明 / 通知文字，例如：请于本周五前交到班长处（可留空）', maxlength: '500' });
  const deadlineInput = h('input', { type: 'text', placeholder: '例如：12 月 31 日前（自由文本，可留空）', maxlength: '60' });
  const typeBtns = Object.keys(DONE_LABEL).map((key) => {
    const b = h('button', { class: 'seg-tab', type: 'button', 'data-type': key, onClick: () => setFormType(key, false) }, ({ collect: '收集', distribute: '发放', other: '其他' })[key]);
    return b;
  });
  const typeRow = h('div', { class: 'seg-tabs' }, typeBtns);
  const typeHint = h('div', { class: 'hint', text: '收集：默认「已交 / 未交」；发放：默认「已发 / 未发」；其他：无默认状态（未点选显示「未标记」）。任务类型创建后不可修改。' });
  const createTypeHint = h('div', { class: 'hint', text: '收集：默认状态 已交 / 未交，可加自定义状态；发放：默认状态 已发 / 未发；其他：没有默认状态，状态全部自定义、不设进度条。创建后类型不可修改。' });

  const radioManual = h('input', { type: 'radio', name: 'matCloseMode', value: 'manual', checked: true });
  const radioAuto = h('input', { type: 'radio', name: 'matCloseMode', value: 'auto' });
  const autoInput = h('input', { type: 'datetime-local', class: 'hidden' });
  const autoHint = h('div', { class: 'hint hidden', text: '选择自动关闭后，到设定时间任务会自动关闭，班委不能再点选；到期前也可随时手动关闭。' });
  const saveTaskBtn = h('button', { class: 'btn btn-primary', type: 'button' }, '新建任务');
  const cancelTaskBtn = h('button', { class: 'btn btn-ghost hidden', type: 'button' }, '取消编辑');

  function setCloseMode(mode, autoIso) {
    closeMode = mode === 'auto' ? 'auto' : 'manual';
    radioManual.checked = closeMode === 'manual';
    radioAuto.checked = closeMode === 'auto';
    autoInput.classList.toggle('hidden', closeMode !== 'auto');
    autoHint.classList.toggle('hidden', closeMode !== 'auto');
    if (closeMode === 'auto') autoInput.value = toLocalInput(autoIso || '') || autoInput.value;
  }
  radioManual.addEventListener('change', () => { if (radioManual.checked) setCloseMode('manual'); });
  radioAuto.addEventListener('change', () => { if (radioAuto.checked) setCloseMode('auto'); });

  /* ---------------- 表单状态 ---------------- */
  function setFormType(type, locked) {
    formType = type;
    for (const b of typeBtns) {
      const active = b.dataset.type === type;
      b.classList.toggle('active', active);
      b.disabled = !!locked;
    }
    createTypeHint.classList.toggle('hidden', !!locked);
    typeHint.classList.toggle('hidden', !locked);
  }

  function clearTaskForm() {
    editingTaskId = '';
    titleInput.value = '';
    noticeInput.value = '';
    deadlineInput.value = '';
    setCloseMode('manual');
    autoInput.value = '';
    setFormType('collect', false);
    saveTaskBtn.textContent = '新建任务';
    cancelTaskBtn.classList.add('hidden');
  }

  function startEditTask(t) {
    editingTaskId = t.id;
    titleInput.value = t.title;
    noticeInput.value = t.notice || '';
    deadlineInput.value = t.deadline || '';
    setCloseMode(t.autoCloseAt ? 'auto' : 'manual', t.autoCloseAt || '');
    setFormType(t.type, true);
    saveTaskBtn.textContent = '保存修改';
    cancelTaskBtn.classList.remove('hidden');
    titleInput.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }
  cancelTaskBtn.addEventListener('click', clearTaskForm);

  /* ---------------- 面板加载 ---------------- */
  function taskById(id) {
    return (panel && panel.tasks.find((t) => t.id === id)) || null;
  }

  async function reload(taskId) {
    try {
      const q = taskId ? `?taskId=${encodeURIComponent(taskId)}` : '';
      const data = await api('/api/material/panel' + q);
      panel = data;
      selectedTaskId = data.taskId || null;
      if (selectedTaskId !== null && data.detail) editingStatusId = null;
      renderTasks();
      renderStatuses();
      renderRemind();
      renderRoster();
    } catch (e) {
      toast(e.message || '加载失败', 'err');
    }
  }

  async function run(fn, okMsg, nextTaskId) {
    try {
      await fn();
      if (okMsg) toast(okMsg);
      await reload(nextTaskId === undefined ? selectedTaskId : nextTaskId);
    } catch (e) {
      toast(e.message || '操作失败', 'err');
    }
  }

  /* ---------------- 任务 ---------------- */
  function selectTask(id) {
    if (selectedTaskId === id) return;
    selectedTaskId = id;
    editingStatusId = null;
    editStatusColor = '';
    newStatusInput.value = '';
    newStatusDone.checked = false;
    newStatusColor = 'orange';
    renderNewSwatches();
    reload(id);
  }

  function renderTasks() {
    const cur = taskById(selectedTaskId);
    if (!panel.tasks.length) {
      mount(taskListBox, h('div', { class: 'empty', text: '还没有任务，在下面新建一个。多个任务可以同时进行，班委端顶部用任务条切换。' }));
    } else {
      mount(taskListBox,
        h('div', { class: 'hint', text: '点击任务卡片选中它——下面的「状态标签」「一键提醒」「任务名单」都针对选中任务配置；顺序为：置顶 → 进行中 → 已关闭（组内按发布时间从新到旧）。已关闭的任务班委端看不到。' }),
        ...panel.tasks.map(taskCard)
      );
    }
    statusTaskName.textContent = cur ? `· ${cur.title}` : '（还没有任务）';
  }

  function taskCard(t) {
    const card = h('div', {
      class: 'mat-task' + (t.id === selectedTaskId ? ' is-selected' : ''),
      role: 'button',
      tabindex: '0',
    });
    const acts = h('div', { class: 'mat-task-acts' });
    const btn = (text, extraCls, fn) => {
      const b = h('button', { class: 'btn btn-ghost btn-sm' + (extraCls ? ' ' + extraCls : ''), type: 'button' }, text);
      b.addEventListener('click', (e) => { e.stopPropagation(); fn(); });
      return b;
    };
    if (!demo) {
    acts.appendChild(btn(t.pinned ? '取消置顶' : '置顶', '', () => run(
      () => api(`/api/material/tasks/${t.id}/pin`, { method: 'POST', body: { pinned: !t.pinned } }),
      t.pinned ? '已取消置顶' : '已置顶，看板默认显示它'
    )));
    acts.appendChild(btn('编辑', '', () => startEditTask(t)));
    acts.appendChild(btn(t.state === 'open' ? '关闭' : '开启', '', () => run(
      () => api(`/api/material/tasks/${t.id}/state`, { method: 'POST', body: { state: t.state === 'open' ? 'closed' : 'open' } }),
      t.state === 'open' ? '任务已关闭' : '任务已开启'
    )));
    acts.appendChild(btn('重置', '', () => {
      if (!confirm(`确定清空「${t.title}」的全部点选记录吗？\n\n清空后所有同学都会回到「${PENDING_WORD[t.type]}」，此操作不可撤销。`)) return;
      run(async () => {
        const res = await api(`/api/material/tasks/${t.id}/reset`, { method: 'POST', body: {} });
        const n = Number(res && res.cleared) || 0;
        toast(n > 0 ? `已清空「${t.title}」的 ${n} 条点选记录` : `「${t.title}」当前没有点选记录，无需重置`);
      }, null);
    }));
    acts.appendChild(btn('删除', 'btn-danger-ghost', () => {
      if (!confirm(`确定删除任务「${t.title}」吗？\n\n该任务的全部点选记录和专属状态会一并永久删除，不可恢复。`)) return;
      if (editingTaskId === t.id) clearTaskForm();
      run(() => api(`/api/material/tasks/${t.id}`, { method: 'DELETE' }), `已删除「${t.title}」`, selectedTaskId === t.id ? null : selectedTaskId);
    }));
    }

    mount(card,
      h('div', { class: 'mat-task-head' },
        h('span', { class: 'mat-task-title', text: t.title }),
        h('span', { class: 'badge', text: `类型：${t.typeLabel}` }),
        h('span', { class: t.state === 'open' ? 'badge badge-ok' : 'badge', text: t.state === 'open' ? '进行中' : '已关闭' }),
        t.pinned ? h('span', { class: 'badge badge-brand', text: '置顶' }) : null,
        t.id === selectedTaskId ? h('span', { class: 'badge badge-brand', text: '当前' }) : null
      ),
      h('div', { class: 'mat-task-sub', text: `已点选 ${t.marked} / ${t.rosterN} 人 · 创建于 ${fmtTime(t.createdAt) || '—'}${t.autoCloseAt ? ` · 自动关闭 ${fmtLocal(t.autoCloseAt)}` : ''}` }),
      demo ? null : acts
    );
    card.addEventListener('click', () => selectTask(t.id));
    card.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); selectTask(t.id); } });
    return card;
  }

  async function doSaveTask() {
    const title = titleInput.value.trim();
    if (!title) return toast('请填写任务名称');
    let autoCloseAt = null;
    if (closeMode === 'auto') {
      const v = autoInput.value;
      if (!v) return toast('请选择自动关闭时间，或改回手动关闭');
      const d = new Date(v);
      if (Number.isNaN(d.getTime())) return toast('自动关闭时间格式不正确');
      if (d.getTime() <= Date.now() - 60000) return toast('自动关闭时间需要晚于现在');
      autoCloseAt = d.toISOString();
    }
    const body = {
      title,
      notice: noticeInput.value.trim(),
      deadline: deadlineInput.value.trim(),
      closeMode,
      autoCloseAt,
    };
    saveTaskBtn.disabled = true;
    try {
      if (editingTaskId) {
        const id = editingTaskId;
        await api(`/api/material/tasks/${id}`, { method: 'PATCH', body });
        toast('修改已保存');
        clearTaskForm();
        await reload(id);
      } else {
        const res = await api('/api/material/tasks', { method: 'POST', body: { ...body, type: formType } });
        toast('任务已创建');
        clearTaskForm();
        await reload(res.taskId);
      }
    } catch (e) {
      toast(e.message || '保存失败', 'err');
    } finally {
      saveTaskBtn.disabled = false;
    }
  }
  saveTaskBtn.addEventListener('click', doSaveTask);

  /* ---------------- 状态标签 ---------------- */
  function renderNewSwatches() {
    mount(newStatusColorBox, swatchRow(newStatusColor, (k) => {
      newStatusColor = k;
      renderNewSwatches();
    }));
  }

  function statusDescription(type) {
    if (type === 'collect') {
      return '每个任务都有自己独立的一套状态。默认的「已交 / 未交」两个状态不可修改、不可删除；其他状态可以自己新增（例如「已邮寄」「已交电子版」），新增的可随时编辑（名称 / 颜色 / 计入已交）或删除。删除某个状态时，该任务下已标为该状态的同学会自动回到「未交」。';
    }
    if (type === 'distribute') {
      return '每个任务都有自己独立的一套状态。默认的「已发 / 未发」两个状态不可修改、不可删除；其他状态可以自己新增（例如「已代领」「待补发」），新增的可随时编辑（名称 / 颜色 / 计入已发）或删除。删除某个状态时，该任务下已标为该状态的同学会自动回到「未发」。';
    }
    return '「其他」任务没有默认状态：没点过的同学显示「未标记」，状态全部由你自定义（至少保留 1 个）。状态可编辑名称、颜色，也可删除；删除后标了该状态的同学回到「未标记」。这个类型不显示进度条，也不设「计入」勾选。';
  }

  function renderStatuses() {
    const cur = taskById(selectedTaskId);
    const hasTask = !!(cur && panel.detail);
    newStatusInput.disabled = !hasTask;
    addStatusBtn.disabled = !hasTask;
    newStatusDone.disabled = !hasTask;
    if (!hasTask) {
      statusDesc.textContent = '先在上方任务列表里选中一个任务，再在这里管理它的状态。';
      mount(statusListBox, h('div', { class: 'empty', text: '还没有任务，先新建一个任务。' }));
      newStatusDoneWrap.classList.add('hidden');
      return;
    }
    const type = cur.type;
    const statuses = panel.detail.statuses;
    statusDesc.textContent = statusDescription(type);
    newStatusDoneWrap.classList.toggle('hidden', type === 'other');
    newStatusDoneText.textContent = type === 'other' ? '' : DONE_CHECK[type];

    mount(statusListBox, ...statuses.map((s) => statusRow(s, type, statuses)));
  }

  function statusRow(s, type, statuses) {
    if (editingStatusId === s.id) {
      if (!editStatusColor) editStatusColor = s.color;
      const labelInput = h('input', { type: 'text', value: s.label, maxlength: '20', class: 'mat-status-input' });
      const doneBox = h('input', { type: 'checkbox', checked: !!s.isDone });
      const row = h('div', { class: 'mat-status-row is-editing' },
        h('div', { class: 'mat-status-line' },
          h('i', { class: `mat-dot c-${editStatusColor}` }),
          labelInput
        ),
        swatchRow(editStatusColor, (k) => { editStatusColor = k; renderStatuses(); }),
        type !== 'other' ? h('label', { class: 'check' }, doneBox, DONE_CHECK[type]) : null,
        h('div', { class: 'mat-status-acts' },
          h('button', {
            class: 'btn btn-primary btn-sm', type: 'button',
            onClick: () => doUpdateStatus(s, labelInput.value, doneBox.checked, editStatusColor),
          }, '保存'),
          h('button', {
            class: 'btn btn-ghost btn-sm', type: 'button',
            onClick: () => { editingStatusId = null; editStatusColor = ''; renderStatuses(); },
          }, '取消')
        )
      );
      setTimeout(() => labelInput.focus(), 20);
      return row;
    }

    const tags = [];
    if (s.builtin) tags.push(h('span', { class: 'badge', text: '默认 · 不可修改' }));
    if (s.isDone && type !== 'other') tags.push(h('span', { class: 'badge badge-ok', text: DONE_LABEL[type] }));

    // 默认状态（内置）锁定：不渲染编辑 / 删除按钮，只保留「默认 · 不可修改」徽标；演示模式全部只读
    let acts = null;
    if (!s.builtin && !demo) {
      acts = h('div', { class: 'mat-status-acts' });
      acts.appendChild(h('button', {
        class: 'btn btn-ghost btn-sm', type: 'button',
        onClick: () => { editingStatusId = s.id; editStatusColor = ''; renderStatuses(); },
      }, '编辑'));
      const lastOther = type === 'other' && statuses.length <= 1;
      const delBtn = h('button', {
        class: 'btn btn-ghost btn-sm btn-danger-ghost', type: 'button',
        title: lastOther ? '至少保留一个状态，最后一个状态不能删除' : null,
        onClick: () => {
          if (lastOther) { toast('至少保留一个状态，最后一个状态不能删除', 'err'); return; }
          const msg = type === 'other'
            ? `删除状态「${s.label}」？\n\n已标为该状态的同学会自动回到「未标记」。`
            : `删除状态「${s.label}」？\n\n已标为该状态的同学会自动回到「${PENDING_WORD[type]}」。`;
          if (!confirm(msg)) return;
          run(() => api(`/api/material/tasks/${selectedTaskId}/statuses/${s.id}`, { method: 'DELETE' }), `已删除状态「${s.label}」`);
        },
      }, '删除');
      acts.appendChild(delBtn);
    }

    return h('div', { class: 'mat-status-row' },
      h('div', { class: 'mat-status-line' },
        h('i', { class: `mat-dot c-${s.color}` }),
        h('span', { class: 'mat-status-label', text: s.label }),
        ...tags
      ),
      acts
    );
  }

  async function doAddStatus() {
    const cur = taskById(selectedTaskId);
    if (!cur) return toast('请先在上方选中一个任务');
    const label = newStatusInput.value.trim();
    if (!label) return toast('请填写状态名称');
    const isDone = cur.type === 'other' ? false : newStatusDone.checked;
    try {
      await api(`/api/material/tasks/${cur.id}/statuses`, { method: 'POST', body: { label, color: newStatusColor, isDone } });
      newStatusInput.value = '';
      newStatusDone.checked = false;
      newStatusColor = 'orange';
      renderNewSwatches();
      toast(`已为选中任务新增状态「${label}」`);
      await reload(cur.id);
    } catch (e) {
      toast(e.message || '新增失败', 'err');
    }
  }
  addStatusBtn.addEventListener('click', doAddStatus);

  async function doUpdateStatus(s, label, isDone, color) {
    const cur = taskById(selectedTaskId);
    if (!cur) return;
    const lbl = String(label || '').trim();
    if (!lbl) return toast('状态名称不能为空');
    try {
      await api(`/api/material/tasks/${cur.id}/statuses/${s.id}`, {
        method: 'PATCH',
        body: { label: lbl, color: color || s.color, isDone: !!isDone },
      });
      editingStatusId = null;
      editStatusColor = '';
      toast(`已保存状态「${lbl}」`);
      await reload(cur.id);
    } catch (e) {
      toast(e.message || '保存失败', 'err');
    }
  }

  /* ---------------- 一键提醒 ---------------- */
  function renderRemind() {
    const cur = taskById(selectedTaskId);
    if (demo) {
      mount(remindBox, h('div', { class: 'hint', text: '演示模式只读：一键提醒（生成给 WorkBuddy 的群发指令）已关闭，不能外发消息。' }));
      return;
    }
    if (!cur || !panel.detail) {
      mount(remindBox, h('div', { class: 'empty', text: '先在上方任务列表里选中一个任务。' }));
      return;
    }
    const statuses = panel.detail.statuses;
    if (!statuses.length) {
      mount(remindBox, h('div', { class: 'empty', text: '这个任务还没有状态可选，先在「状态标签」里添加状态。' }));
      return;
    }
    const chips = statuses.map((s) => {
      const on = cur.type === 'other' ? true : !s.isDone;
      return h('button', {
        class: 'mat-chip' + (on ? ' is-on' : ''),
        type: 'button',
        'data-sid': String(s.id),
        text: s.label,
        onClick: (e) => e.currentTarget.classList.toggle('is-on'),
      });
    });
    const ta = h('textarea', { class: 'remind-preview', rows: '10', hidden: true, spellcheck: 'false' });

    async function genRemind(autoCopy) {
      const wanted = [...remindBox.querySelectorAll('.mat-chip.is-on')].map((c) => c.dataset.sid);
      if (!wanted.length) return toast('请至少勾选一个要提醒的状态');
      try {
        const res = await api(`/api/material/tasks/${cur.id}/remind?statusIds=${wanted.join(',')}`);
        ta.hidden = false;
        ta.value = res.prompt || '';
        if (autoCopy) {
          const ok = await copyText(ta.value);
          if (ok) toast(res.hasTargets ? '提醒提示词已生成并复制，粘贴发给 WorkBuddy 即可' : '已复制');
          else toast('复制失败，请手动全选复制下方文案', 'err');
        } else {
          toast(res.hasTargets ? `已生成「${cur.title}」的提醒文案` : '已生成');
        }
      } catch (e) {
        toast(e.message || '生成失败，请重试', 'err');
      }
    }

    mount(remindBox,
      h('p', { class: 'desc', text: '先选任务，再勾选要催的状态 → 点「复制提醒提示词（发给 WorkBuddy）」→ 直接粘给本机 WorkBuddy，它会带真实 @ 发到班群（发送前 WorkBuddy 会再让你确认一次）。同学姓名只写进给 WorkBuddy 的分组指令里，不写进群消息正文。' }),
      h('div', { class: 'mat-chips' }, ...chips),
      h('div', { class: 'action-row mat-actions' },
        h('button', { class: 'btn btn-primary', type: 'button', onClick: () => genRemind(true) }, '复制提醒提示词（发给 WorkBuddy）'),
        h('button', { class: 'btn btn-ghost', type: 'button', onClick: () => genRemind(false) }, '生成 / 预览文案')
      ),
      ta
    );
  }

  /* ---------------- 任务名单 ---------------- */
  function renderRoster() {
    const cur = taskById(selectedTaskId);
    if (!cur || !panel.detail) {
      mount(rosterBox, h('div', { class: 'empty', text: '先在上方任务列表里选中一个任务。' }));
      return;
    }
    if (!panel.roster.length) {
      mount(rosterBox, h('div', { class: 'empty', text: '全班名单还是空的，请先到「班级名单」导入名单，再回来调整任务名单。' }));
      return;
    }
    const current = new Set(panel.rosterIds);
    const isAll = panel.rosterIds.length === panel.roster.length && panel.roster.every((r) => current.has(r.id));
    const stByRoster = new Map((panel.detail.students || []).map((s) => [s.rosterId, s]));
    const checks = panel.roster.map((r) => {
      const box = h('input', { type: 'checkbox', checked: current.has(r.id), disabled: demo });
      const st = stByRoster.get(r.id);
      const upd = st && st.updatedAt ? `上次更新 ${fmtTime(st.updatedAt)}${st.operator ? `（${st.operator}）` : ''}` : '';
      const node = h('label', { class: 'check mat-roster-item', title: upd || '' },
        box,
        `${r.name}${r.studentNo ? `（${r.studentNo}）` : ''}`,
        upd ? h('span', { class: 'mat-roster-upd', text: upd }) : null
      );
      return { r, box, node };
    });

    async function saveRoster() {
      const ids = checks.filter((c) => c.box.checked).map((c) => c.r.id);
      if (!ids.length) return toast('该任务的名单不能为空', 'err');
      if (!confirm(`将用这 ${ids.length} 人替换「${cur.title}」的名单。\n\n被移出名单的同学在该任务下的点选记录会一并清除，其他任务不受影响。确定继续？`)) return;
      await run(() => api(`/api/material/tasks/${cur.id}/roster`, { method: 'PUT', body: { rosterIds: ids } }), `该任务名单已保存（${ids.length} 人）`);
    }
    async function restoreRoster() {
      if (!confirm(`将该任务的名单恢复为全班名单（${panel.roster.length} 人）？\n\n该任务下不在全班名单里的同学的点选记录会被清除。确定继续？`)) return;
      await run(() => api(`/api/material/tasks/${cur.id}/roster/restore`, { method: 'POST', body: {} }), '已恢复为全班名单');
    }

    mount(rosterBox,
      h('p', { class: 'desc', text: demo
        ? '每个任务默认使用全班名单；演示模式只读，任务名单不可调整。'
        : '每个任务默认使用全班名单；只收 / 只发部分同学时，取消勾选不需要的人再保存，只影响这个任务（被移出同学在该任务下的点选记录会一并清除）。' }),
      h('div', { class: 'mat-roster-info' },
        h('strong', { text: cur.title }),
        h('span', { class: 'muted', text: ` · 共 ${panel.rosterIds.length} 人（${isAll ? '全班名单' : '自定义名单'}）` })
      ),
      h('div', { class: 'mat-roster-checks' }, checks.map((c) => c.node)),
      ...writable(h('div', { class: 'action-row mat-actions' },
        h('button', { class: 'btn btn-primary btn-sm', type: 'button', onClick: saveRoster }, '保存该任务名单'),
        h('button', { class: 'btn btn-ghost btn-sm', type: 'button', onClick: restoreRoster }, '恢复为全班名单')
      ))
    );
  }

  /* ---------------- 首屏骨架 ---------------- */
  const boardLink = cls && cls.publicId ? `${location.origin}${location.pathname}#/m/${cls.publicId}` : '';
  const linkInput = h('input', { type: 'text', class: 'link-input', readonly: '', value: boardLink });
  const copyLinkBtn = h('button', { class: 'btn btn-ghost btn-sm', type: 'button' }, '复制班委端链接');
  copyLinkBtn.addEventListener('click', async () => {
    if (!boardLink) return toast('班级公开编号还没生成，刷新页面后再试', 'err');
    if (await copyText(boardLink)) toast('班委端链接已复制');
    else { linkInput.focus(); linkInput.select(); toast('自动复制失败，请手动复制', 'err'); }
  });

  mount(el,
    h('div', { class: 'panel' },
      h('div', { class: 'hero' },
        h('div', { class: 'hero-title', text: '纸质材料收发统计' }),
        h('div', { class: 'hero-meta', text: '纸质材料不用传文件，班委在手机上点同学名字选状态，多人免登录共同维护同一份数据。分「收集 / 发放 / 其他」三种任务，每个任务各自一套状态，互不影响。' })
      ),
      demo
        ? h('div', { class: 'hint', text: '演示模式只读：任务卡片可点选查看，新建 / 编辑 / 关闭 / 重置 / 删除与班委端链接已隐藏。' })
        : (boardLink ? h('div', { class: 'link-box' },
          h('div', { class: 'link-label', text: '班委端链接（免登录，发到班委群即可；不想让班委看到的已关闭任务，这里不会出现）' }),
          h('div', { class: 'link-row' },
            linkInput,
            copyLinkBtn,
            h('a', { class: 'btn btn-ghost btn-sm', href: `#/m/${cls.publicId}`, target: '_blank', rel: 'noopener' }, '打开班委端')
          )
        ) : h('div', { class: 'hint', text: '班级公开编号还没生成，无法生成班委端链接。' })),

      ...writable(h('div', { class: 'mat-form' },
        h('div', { class: 'field' },
          h('label', {}, '任务名称', h('span', { class: 'req', text: '*' })),
          titleInput
        ),
        h('div', { class: 'field' },
          h('label', { text: '任务类型' }),
          typeRow,
          createTypeHint,
          typeHint
        ),
        h('div', { class: 'field' },
          h('label', { text: '说明 / 通知文字（可留空，显示在看板标题下）' }),
          noticeInput
        ),
        h('div', { class: 'field' },
          h('label', { text: '截止时间（可留空，自由文本，例如「12 月 31 日前」）' }),
          deadlineInput
        ),
        h('div', { class: 'field' },
          h('label', { text: '关闭方式' }),
          h('div', { class: 'mat-radio-row' },
            h('label', { class: 'mat-radio' }, radioManual, ' 手动关闭（默认）'),
            h('label', { class: 'mat-radio' }, radioAuto, ' 到时自动关闭')
          ),
          autoInput,
          autoHint
        ),
        h('div', { class: 'action-row' }, saveTaskBtn, cancelTaskBtn)
      ))
    ),

    h('div', { class: 'panel' },
      h('h2', {}, '任务 ', statusTaskName),
      h('p', { class: 'desc', text: '一件事建一个任务：收集、发放、其他都可以并行。点击任务卡片选中它，下面的状态标签、一键提醒、任务名单都针对选中任务。' }),
      taskListBox
    ),

    h('div', { class: 'panel' },
      h('h2', { text: '状态标签' }),
      statusDesc,
      h('div', { class: 'mat-status-hint', text: '每个任务各自一套状态，互不影响。改状态名称不改 id，已点选记录不受影响。' }),
      statusListBox,
      ...writable(h('div', { class: 'mat-form' },
        h('div', { class: 'field' },
          h('label', { text: '为当前任务新增状态' }),
          newStatusInput
        ),
        h('div', { class: 'mat-add-status' },
          newStatusColorBox,
          newStatusDoneWrap,
          addStatusBtn
        )
      ))
    ),

    h('div', { class: 'panel' },
      h('h2', { text: '一键提醒' }),
      remindBox
    ),

    h('div', { class: 'panel' },
      h('h2', { text: '任务名单' }),
      rosterBox
    )
  );

  clearTaskForm();
  renderNewSwatches();
  reload();
}

export default renderMaterial;
