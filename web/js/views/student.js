import { api, apiUpload } from '../api.js';
import { h, mount, toast, fmtTime, fmtSize } from '../ui.js';

export async function viewStudent(root, { publicId }) {
  if (!publicId) {
    renderMessage(root, '打不开这个页面', '请使用班长发到群里的班级入口链接打开本页。');
    return;
  }
  // 选过名字且是这个班的，直接进任务列表
  try {
    const me = await api('/api/s/me');
    if (me.class && me.class.publicId === publicId) {
      renderTasks(root, publicId, me);
      return;
    }
  } catch { /* 401 说明还没选名字，往下走 */ }

  try {
    const info = await api(`/api/s/class/${encodeURIComponent(publicId)}`);
    if (!info.roster || !info.roster.length) {
      renderMessage(root, info.className, '班级名单还是空的，请联系班长先导入名单后再打开。');
      return;
    }
    renderPicker(root, publicId, info);
  } catch (e) {
    renderMessage(root, '打不开这个入口', e.message || '班级入口不存在，请向班长确认链接。');
  }
}

function renderMessage(root, title, text) {
  mount(root,
    h('div', { class: 'auth-wrap' },
      h('div', { class: 'card' },
        h('div', { class: 'eyebrow', text: 'Class Copilot · 同学入口' }),
        h('h1', { text: title }),
        h('p', { class: 'sub', text })
      )
    )
  );
}

/* ---------------- 选名字 ---------------- */
function renderPicker(root, publicId, info) {
  const roster = info.roster || [];
  const q = h('input', { type: 'text', placeholder: '输入姓名或学号筛选', autocomplete: 'off' });
  const grid = h('div', { class: 'name-grid' });
  const errBox = h('div', { class: 'err hidden' });
  const setErr = (m) => { errBox.textContent = m || ''; errBox.classList.toggle('hidden', !m); };

  function paint() {
    const kw = q.value.trim().toLowerCase();
    const list = roster.filter((r) => !kw
      || r.name.toLowerCase().includes(kw)
      || String(r.studentNo || '').toLowerCase().includes(kw));
    if (!list.length) {
      mount(grid, h('div', { class: 'empty', text: '没有匹配的名字，换个关键词试试。' }));
      return;
    }
    mount(grid, ...list.map((r) => h('button', {
      class: 'name-chip', type: 'button',
      onClick: async () => {
        setErr('');
        try {
          await api('/api/s/enter', { method: 'POST', body: { publicId, rosterId: r.id } });
          const me = await api('/api/s/me');
          renderTasks(root, publicId, me);
        } catch (e) {
          setErr(e.message || '进入失败，请重试');
        }
      },
    }, r.name, r.studentNo ? h('span', { class: 'name-chip-no', text: r.studentNo }) : null)));
  }

  q.addEventListener('input', paint);
  paint();

  mount(root,
    h('div', { class: 'auth-wrap' },
      h('div', { class: 'card card-wide' },
        h('div', { class: 'eyebrow', text: `${info.school ? info.school + ' · ' : ''}${info.className}` }),
        h('h1', { text: '选择你的名字' }),
        h('p', { class: 'sub', text: '不用注册也不用登录：找到自己的名字点一下，就能看到要交的任务并上传文件，提交记录会记在这个名字下。请只选自己的名字。' }),
        errBox,
        q,
        grid,
        h('div', { class: 'hint', text: '找不到自己的名字？请联系班长把你加进班级名单。' })
      )
    )
  );
}

/* ---------------- 任务列表 ---------------- */
function allowedExts(task, fileTypes) {
  const out = [];
  for (const key of task.allowTypes || []) {
    for (const ext of (fileTypes[key] && fileTypes[key].exts) || []) {
      if (!out.includes(ext)) out.push(ext);
    }
  }
  return out;
}

function renderTasks(root, publicId, me) {
  const student = me.student;
  const tasks = me.tasks || [];
  const fileTypes = me.fileTypes || {};

  async function reload() {
    try {
      const fresh = await api('/api/s/me');
      renderTasks(root, publicId, fresh);
    } catch (e) {
      if (e.status === 401) viewStudent(root, { publicId });
      else toast(e.message || '刷新失败，请重试', 'err');
    }
  }

  async function switchName() {
    if (!confirm('切换成其他同学？当前名字的提交记录不会丢，下次选回来还能看到。')) return;
    try { await api('/api/s/leave', { method: 'POST' }); } catch { /* ignore */ }
    viewStudent(root, { publicId });
  }

  async function onUpload(task, files) {
    const allowed = allowedExts(task, fileTypes);
    const limit = task.maxMb * 1024 * 1024;
    let okCount = 0;
    const errs = [];
    for (const file of files) {
      const ext = (file.name.split('.').pop() || '').toLowerCase();
      if (!allowed.includes(ext)) { errs.push(`${file.name}：不支持 .${ext || '?'} 格式`); continue; }
      if (file.size > limit) { errs.push(`${file.name}：超过 ${task.maxMb}MB 上限`); continue; }
      try {
        await apiUpload(`/api/s/tasks/${task.id}/files`, file);
        okCount += 1;
      } catch (e) {
        errs.push(`${file.name}：${e.message || '上传失败'}`);
      }
    }
    if (okCount) toast(`已上传 ${okCount} 个文件`);
    if (errs.length) toast(errs.join('；').slice(0, 160), 'err');
    reload();
  }

  async function onRemove(task, file) {
    if (!confirm(`撤回「${file.originalName}」？撤回后可以重新上传。`)) return;
    try {
      await api(`/api/s/files/${file.id}`, { method: 'DELETE' });
      toast('已撤回');
      reload();
    } catch (e) {
      toast(e.message || '撤回失败', 'err');
    }
  }

  const cards = tasks.map((t) => studentTaskCard(t, { fileTypes, onUpload, onRemove }));

  mount(root,
    h('div', { class: 'student-shell' },
      h('header', { class: 'student-top' },
        h('div', {},
          h('div', { class: 'eyebrow', text: 'Class Copilot · 同学入口' }),
          h('div', { class: 'student-class', text: me.class.name })
        ),
        h('div', { class: 'student-who' },
          h('span', {}, '我是：', h('strong', { text: student.name })),
          h('button', { class: 'btn btn-ghost btn-sm', type: 'button', onClick: switchName }, '不是我？换人')
        )
      ),
      h('main', { class: 'student-tasks' },
        cards.length
          ? cards
          : h('div', { class: 'panel' }, h('div', { class: 'empty', text: '现在没有需要你提交的任务。有新任务时班长会在群里通知。' }))
      )
    )
  );
}

function studentTaskCard(t, { fileTypes, onUpload, onRemove }) {
  const open = t.status === 'open';
  const overdue = t.deadline && new Date(t.deadline).getTime() < Date.now();
  const allowed = allowedExts(t, fileTypes);
  const typeLabels = (t.allowTypes || []).map((k) => (fileTypes[k] && fileTypes[k].label) || k);

  const input = h('input', { type: 'file', multiple: true, class: 'hidden', accept: allowed.map((e) => '.' + e).join(',') });
  const statusEl = h('span', { class: 'hint' });
  const pickBtn = h('button', { class: 'btn btn-primary btn-sm', type: 'button' }, '选择文件上传');
  input.addEventListener('change', async () => {
    const files = [...input.files];
    if (!files.length) return;
    pickBtn.disabled = true;
    pickBtn.textContent = '上传中…';
    statusEl.textContent = `正在上传 ${files.length} 个文件，请稍候…`;
    await onUpload(t, files);
  });
  pickBtn.addEventListener('click', () => input.click());

  const myFiles = t.files.length
    ? h('div', { class: 'file-list' }, t.files.map((f) => h('div', { class: 'file-row' },
        h('a', { class: 'file-name', href: `/api/s/files/${f.id}/download` }, f.originalName),
        h('span', { class: 'muted', text: fmtSize(f.size) }),
        open ? h('button', { class: 'btn btn-ghost btn-sm', type: 'button', onClick: () => onRemove(t, f) }, '撤回') : null
      )))
    : h('div', { class: 'hint', text: '还没有提交文件' });

  return h('div', { class: open ? 'student-task' : 'student-task closed' },
    h('div', { class: 'task-title-row' },
      t.pinned ? h('span', { class: 'badge badge-brand', text: '置顶' }) : null,
      h('span', { class: 'student-task-title', text: t.title }),
      h('span', { class: open ? 'badge badge-ok' : 'badge', text: open ? '进行中' : '已关闭' })
    ),
    t.description ? h('div', { class: 'task-desc', text: t.description }) : null,
    h('div', {
      class: 'task-meta',
      text: `${t.deadline ? `截止 ${fmtTime(t.deadline)}${overdue && open ? '（已过截止时间，以班长关闭任务为准）' : ''}` : '未设截止时间'} · 允许：${typeLabels.join(' / ')} · 单文件 ≤ ${t.maxMb}MB`,
    }),
    h('div', { class: 'my-files-box' },
      h('div', { class: 'field-label', text: '我提交的文件' }),
      myFiles
    ),
    open
      ? h('div', { class: 'upload-box' }, pickBtn, statusEl, input)
      : h('div', { class: 'hint', text: '任务已关闭，不能再上传或撤回文件。' })
  );
}
