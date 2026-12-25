import { api } from '../api.js';
import { h, mount, toast, fmtTime, openModal } from '../ui.js';

/* 纸质材料收发统计 · 班委端（免登录，按班级公开编号进入）
 * 手机优先：点同学名字弹底部状态层；支持操作人留痕、连续标记画笔、搜索、8 秒自动同步。
 * 三种任务类型：收集（已交/未交 + 进度条）、发放（已发/未发 + 进度条）、其他（无默认状态/未标记/无进度条）。
 */

const OP_KEY = 'cc_mb_operator_v1';
const POLL_MS = 8000;

function readLS(k) { try { return localStorage.getItem(k) || ''; } catch { return ''; } }
function writeLS(k, v) { try { localStorage.setItem(k, v); } catch { /* ignore */ } }

export function viewMaterialBoard(root, { publicId } = {}) {
  if (!publicId) {
    mount(root, h('div', { class: 'auth-wrap' },
      h('div', { class: 'card' },
        h('div', { class: 'eyebrow', text: 'Class Copilot · 纸质材料收发统计' }),
        h('h1', { text: '打不开这个页面' }),
        h('p', { class: 'sub', text: '请使用班长发的班委端链接打开本页。' })
      )
    ));
    return;
  }

  const S = {
    tasks: [],
    taskId: '',
    board: null,
    overlay: {},
    pending: {},
    brush: null,
    filter: '',
    operator: readLS(OP_KEY),
    syncing: false,
    timer: null,
  };

  /* ---------------- 骨架 ---------------- */
  const classNameEl = h('div', { class: 'mb-class' });
  const classSubEl = h('div', { class: 'mb-title', text: '点同学名字 → 选对应状态' });
  const operatorBtn = h('button', { class: 'btn btn-ghost btn-sm', type: 'button' });
  const taskBar = h('div', { class: 'mb-taskbar hidden' });

  const taskTitle = h('h1');
  const taskBadge = h('span', { class: 'badge' });
  const taskMeta = h('div', { class: 'mb-meta' });
  const progressText = h('b');
  const progressBar = h('progress', { class: 'mb-progress-bar', max: '1', value: '0' });
  const progressWrap = h('div', { class: 'mb-progress-wrap' },
    h('div', { class: 'mb-progress-row' }, h('span', { text: '进度（计入完成的状态）' }), progressText),
    progressBar
  );
  const statRow = h('div', { class: 'mb-stats' });
  const legend = h('div', { class: 'mb-legend' });
  const searchInput = h('input', { type: 'search', class: 'mb-search', placeholder: '搜索姓名或学号', autocomplete: 'off' });
  const brushBtn = h('button', { class: 'btn btn-ghost btn-sm', type: 'button' }, '连续标记：关');
  const brushHint = h('div', { class: 'hint hidden' });
  const studentGrid = h('div', { class: 'mb-grid' });
  const syncDot = h('span', { class: 'sync-dot' });
  const syncText = h('span');

  const boardBox = h('div', {},
    h('div', { class: 'mb-card' },
      h('div', { class: 'mb-head' }, taskTitle, taskBadge),
      taskMeta,
      progressWrap,
      statRow,
      legend,
      h('div', { class: 'mb-tools-row' }, searchInput, brushBtn),
      brushHint,
      studentGrid,
      h('div', { class: 'mb-sync' }, syncDot, syncText)
    )
  );
  const emptyCard = h('div', { class: 'mb-card mb-empty hidden' });

  const sheetMask = h('div', { class: 'mb-sheet-mask hidden' });
  const sheetName = h('div', { class: 'mb-sheet-name' });
  const sheetClose = h('button', { class: 'btn btn-ghost btn-sm', type: 'button' }, '关闭');
  const sheetSub = h('div', { class: 'mb-sheet-sub' });
  const sheetOptions = h('div', { class: 'mb-sheet-opts' });
  mount(sheetMask, h('div', { class: 'mb-sheet' },
    h('div', { class: 'mb-sheet-head' }, sheetName, sheetClose),
    sheetSub,
    sheetOptions
  ));

  const mbShell = h('div', { class: 'mb-shell' },
    h('header', { class: 'mb-top' },
      h('div', {}, h('div', { class: 'eyebrow', text: 'Class Copilot · 纸质材料收发统计' }), classNameEl, classSubEl),
      h('div', { class: 'mb-tools' }, operatorBtn)
    ),
    taskBar,
    boardBox,
    emptyCard
  );
  mount(root, mbShell, sheetMask);

  /* ---------------- 小工具 ---------------- */
  function statusMap() {
    const m = new Map();
    for (const s of (S.board && S.board.statuses) || []) m.set(s.id, s);
    return m;
  }
  function labelOf(statusId) {
    const s = statusMap().get(statusId);
    return s ? s.label : '未标记';
  }
  function effStatus(st) {
    return Object.prototype.hasOwnProperty.call(S.overlay, st.rosterId) ? S.overlay[st.rosterId] : st.statusId;
  }
  function findStudent(rosterId) {
    if (!S.board) return null;
    return S.board.students.find((st) => st.rosterId === rosterId) || null;
  }
  function setSyncOk() {
    syncDot.className = 'sync-dot';
    syncText.textContent = `已同步 · ${fmtTime(new Date().toISOString()).slice(11)}（每 8 秒自动对齐）`;
  }
  function setSyncErr(msg) {
    syncDot.className = 'sync-dot is-err';
    syncText.textContent = `同步失败：${msg || '网络异常'}`;
  }
  function updateOperatorBtn() {
    operatorBtn.textContent = `我：${S.operator || '未设置'}`;
  }

  /* ---------------- 加载 ---------------- */
  function setFatal(msg) {
    boardBox.classList.add('hidden');
    emptyCard.classList.remove('hidden');
    mount(emptyCard, h('strong', { text: '打不开这个看板' }), h('div', { class: 'hint', text: msg || '请检查链接是否正确，或联系班长。' }));
  }

  async function loadPublic() {
    try {
      const d = await api(`/api/m/${encodeURIComponent(publicId)}`);
      S.tasks = d.tasks || [];
      classNameEl.textContent = d.className || '班级';
      document.title = `纸质材料收发统计 · ${d.className || ''}`;
      if (!S.tasks.some((t) => t.id === S.taskId)) S.taskId = S.tasks.length ? S.tasks[0].id : '';
      renderTaskBar();
      if (!S.taskId) {
        S.board = null;
        S.overlay = {};
        S.pending = {};
        boardBox.classList.add('hidden');
        emptyCard.classList.remove('hidden');
        mount(emptyCard, h('strong', { text: '暂无进行中的任务' }), h('div', { class: 'hint', text: '等班长创建任务后，这里会自动出现（每 8 秒同步一次）。' }));
        syncDot.className = 'sync-dot';
        syncText.textContent = '暂无进行中的任务';
        return;
      }
      boardBox.classList.remove('hidden');
      emptyCard.classList.add('hidden');
      await refreshBoard();
    } catch (e) {
      if (e.status === 404) setFatal(e.message);
      else toast(e.message || '加载失败', 'err');
    }
  }

  function renderTaskBar() {
    if (S.tasks.length < 2) {
      taskBar.classList.add('hidden');
      mount(taskBar);
      return;
    }
    taskBar.classList.remove('hidden');
    mount(taskBar, ...S.tasks.map((t) => {
      const b = h('button', {
        class: 'mb-task-chip' + (t.id === S.taskId ? ' is-active' : ''),
        type: 'button',
        text: (t.pinned ? '📌 ' : '') + t.title,
      });
      b.addEventListener('click', () => {
        if (t.id === S.taskId) return;
        S.taskId = t.id;
        S.board = null;
        S.overlay = {};
        S.pending = {};
        S.filter = '';
        searchInput.value = '';
        setBrush(null);
        renderTaskBar();
        refreshBoard();
      });
      return b;
    }));
  }

  async function refreshBoard() {
    if (!S.taskId || S.syncing) return;
    S.syncing = true;
    syncDot.className = 'sync-dot is-loading';
    try {
      const res = await api(`/api/m/${encodeURIComponent(publicId)}/board?taskId=${encodeURIComponent(S.taskId)}`);
      S.board = res.board;
      Object.keys(S.pending).forEach((sid) => { delete S.overlay[sid]; });
      renderBoard();
      setSyncOk();
    } catch (e) {
      S.syncing = false;
      if (e.status === 409 || e.status === 404) {
        S.taskId = '';
        await loadPublic();
        return;
      }
      setSyncErr(e.message);
      return;
    }
    S.syncing = false;
  }

  /* ---------------- 渲染 ---------------- */
  function renderBoard() {
    const b = S.board;
    if (!b) return;
    const m = statusMap();
    const statuses = b.statuses || [];
    const students = b.students || [];
    const counts = new Map();
    let done = 0;
    for (const st of students) {
      const sid = effStatus(st);
      counts.set(sid, (counts.get(sid) || 0) + 1);
      const opt = sid !== null && sid !== undefined ? m.get(sid) : null;
      if (opt && opt.isDone) done += 1;
    }
    const total = students.length;

    taskTitle.textContent = b.task.title;
    taskBadge.textContent = b.task.typeLabel;
    const meta = [];
    if (b.task.notice) meta.push(b.task.notice);
    if (b.task.deadline) meta.push(`截止：${b.task.deadline}`);
    if (b.task.autoCloseAt) meta.push(`将于 ${fmtTime(b.task.autoCloseAt)} 自动关闭`);
    taskMeta.textContent = meta.join(' · ');
    taskMeta.hidden = !meta.length;

    if (b.task.type === 'other') {
      progressWrap.hidden = true;
    } else {
      progressWrap.hidden = false;
      progressText.textContent = `${done} / ${total}`;
      progressBar.max = total > 0 ? total : 1;
      progressBar.value = done;
    }

    const stats = statuses.map((s) => h('div', { class: 'mb-stat' },
      h('b', { class: `t-${s.color}`, text: String(counts.get(s.id) || 0) }),
      h('span', { text: s.label })
    ));
    const unmarked = counts.get(null) || 0;
    if (b.task.type === 'other' && unmarked > 0) {
      stats.push(h('div', { class: 'mb-stat' },
        h('b', { class: 't-slate', text: String(unmarked) }),
        h('span', { text: '未标记' })
      ));
    }
    mount(statRow, ...stats);

    const legendItems = statuses.map((s) => h('span', { class: 'mb-legend-item' },
      h('i', { class: `mb-dot c-${s.color}` }),
      h('span', { text: s.label })
    ));
    if (b.task.type === 'other' && unmarked > 0) {
      legendItems.push(h('span', { class: 'mb-legend-item' },
        h('i', { class: 'mb-dot c-slate' }),
        h('span', { text: '未标记' })
      ));
    }
    mount(legend, ...legendItems);

    renderGrid();
  }

  function renderGrid() {
    const b = S.board;
    if (!b) return;
    const m = statusMap();
    const kw = (S.filter || '').trim().toLowerCase();
    const isOther = b.task.type === 'other';
    const cards = [];
    for (const st of b.students || []) {
      if (kw && !st.name.toLowerCase().includes(kw) && !String(st.studentNo || '').toLowerCase().includes(kw)) continue;
      const sid = effStatus(st);
      const opt = sid !== null && sid !== undefined ? m.get(sid) : null;
      const touched = !!st.marked || Object.prototype.hasOwnProperty.call(S.overlay, st.rosterId);
      // 收集/发放：未点选的同学仍计为「未交 / 未发」，但卡片用虚线 +「未点选」区分；点选后变实心
      const unmarked = !isOther && !touched;
      const label = (opt ? opt.label : '未标记') + (unmarked ? ' · 未点选' : '');
      const color = opt ? opt.color : 'slate';
      const btn = h('button', {
        class: `mb-stu c-${color}` + (S.pending[st.rosterId] ? ' is-pending' : '') + (unmarked ? ' is-unmarked' : ''),
        type: 'button',
        'data-roster': String(st.rosterId),
      },
        h('span', { class: 'mb-stu-name', text: st.name }),
        h('span', { class: 'mb-stu-status', text: label })
      );
      btn.addEventListener('click', () => onStudentClick(st.rosterId));
      cards.push(btn);
    }
    if (!cards.length) cards.push(h('div', { class: 'hint mb-grid-empty', text: '没有匹配的同学' }));
    mount(studentGrid, ...cards);
  }

  /* ---------------- 点选 ---------------- */
  function onStudentClick(rosterId) {
    if (S.brush !== null) {
      setMark(rosterId, S.brush);
      return;
    }
    openStatusSheet(rosterId);
  }

  function openStatusSheet(rosterId) {
    const st = findStudent(rosterId);
    if (!st) return;
    const cur = effStatus(st);
    sheetName.textContent = st.name;
    const subParts = [];
    if (st.studentNo) subParts.push(st.studentNo);
    if (st.updatedAt) {
      let t = `上次更新 ${fmtTime(st.updatedAt)}`;
      if (st.operator) t += `（${st.operator}）`;
      subParts.push(t);
    }
    sheetSub.textContent = subParts.join(' · ') || '还没有人点选过';

    mount(sheetOptions, ...(S.board.statuses || []).map((s) => {
      const btn = h('button', { class: 'mb-opt' + (cur === s.id ? ' is-current' : ''), type: 'button' },
        h('span', { class: 'mb-opt-left' },
          h('i', { class: `mb-dot c-${s.color}` }),
          h('span', { text: s.label })
        ),
        cur === s.id ? h('span', { class: 'mb-opt-check', text: '当前' }) : null
      );
      btn.addEventListener('click', () => { closeSheet(); setMark(rosterId, s.id); });
      return btn;
    }));
    sheetMask.classList.remove('hidden');
  }
  function closeSheet() { sheetMask.classList.add('hidden'); }
  sheetClose.addEventListener('click', closeSheet);
  sheetMask.addEventListener('mousedown', (e) => { if (e.target === sheetMask) closeSheet(); });

  async function setMark(rosterId, statusId) {
    if (!S.taskId || !S.board) return;
    const st = findStudent(rosterId);
    if (!st) return;
    S.overlay[rosterId] = statusId;
    S.pending[rosterId] = true;
    renderBoard();
    try {
      const res = await api(`/api/m/${encodeURIComponent(publicId)}/tasks/${encodeURIComponent(S.taskId)}/mark`, {
        method: 'POST',
        body: { rosterId, statusId, operator: S.operator || '' },
      });
      delete S.overlay[rosterId];
      delete S.pending[rosterId];
      st.statusId = res.mark.statusId;
      st.marked = true;
      st.operator = res.mark.operator || '';
      st.updatedAt = res.mark.updatedAt;
      renderBoard();
      setSyncOk();
    } catch (e) {
      delete S.overlay[rosterId];
      delete S.pending[rosterId];
      renderBoard();
      if (e.status === 409 || e.status === 404) {
        toast(e.message || '任务已关闭', 'err');
        S.taskId = '';
        await loadPublic();
      } else {
        toast(e.message || '保存失败，请重试', 'err');
        refreshBoard();
      }
    }
  }

  /* ---------------- 连续标记 ---------------- */
  function setBrush(statusId) {
    S.brush = statusId;
    if (statusId === null) {
      brushBtn.textContent = '连续标记：关';
      brushBtn.classList.remove('btn-primary');
      brushHint.classList.add('hidden');
    } else {
      brushBtn.textContent = `连续标记：${labelOf(statusId)}`;
      brushBtn.classList.add('btn-primary');
      brushHint.textContent = `画笔已开启（${labelOf(statusId)}）：点同学名字即完成标记，再点一次按钮即可关闭。`;
      brushHint.classList.remove('hidden');
    }
  }
  function openBrushSheet() {
    sheetName.textContent = '连续标记';
    sheetSub.textContent = '选一个状态作为「画笔」，之后每点一位同学就直接标成它，适合批量点选。';
    mount(sheetOptions, ...(S.board.statuses || []).map((s) => {
      const btn = h('button', { class: 'mb-opt', type: 'button' },
        h('span', { class: 'mb-opt-left' },
          h('i', { class: `mb-dot c-${s.color}` }),
          h('span', { text: s.label })
        )
      );
      btn.addEventListener('click', () => { closeSheet(); setBrush(s.id); });
      return btn;
    }));
    sheetMask.classList.remove('hidden');
  }
  brushBtn.addEventListener('click', () => {
    if (S.brush !== null) { setBrush(null); return; }
    if (!S.board) return;
    openBrushSheet();
  });

  /* ---------------- 操作人 ---------------- */
  operatorBtn.addEventListener('click', () => {
    openModal((body, close) => {
      const input = h('input', { type: 'text', value: S.operator, placeholder: '例如：张三（班委本人姓名）', maxlength: '20' });
      const save = () => {
        S.operator = input.value.trim().slice(0, 20);
        writeLS(OP_KEY, S.operator);
        updateOperatorBtn();
        close();
        toast(S.operator ? `已记录：${S.operator}` : '已清除操作人');
      };
      mount(body,
        h('h2', { text: '操作人' }),
        h('p', { class: 'desc', text: '填一次你的名字，之后每次点选都会记下「操作人」，方便班委之间核对是谁改的。只保存在当前浏览器里。' }),
        input,
        h('div', { class: 'action-row' },
          h('button', { class: 'btn btn-ghost', type: 'button', onClick: () => { S.operator = ''; writeLS(OP_KEY, ''); updateOperatorBtn(); close(); toast('已清除操作人'); } }, '清除'),
          h('button', { class: 'btn btn-ghost', type: 'button', onClick: close }, '取消'),
          h('button', { class: 'btn btn-primary', type: 'button', onClick: save }, '保存')
        )
      );
      setTimeout(() => input.focus(), 30);
    });
  });

  /* ---------------- 搜索 / 轮询 ---------------- */
  searchInput.addEventListener('input', () => {
    S.filter = searchInput.value;
    renderBoard2Grid();
  });
  function renderBoard2Grid() {
    if (S.board) renderGrid();
  }

  /* 任务条同步：管理端置顶 / 新增 / 关闭任务后，班委端不用手动刷新，8 秒内自动重排或回落 */
  async function refreshTasks() {
    let d;
    try {
      d = await api(`/api/m/${encodeURIComponent(publicId)}`);
    } catch (e) {
      return;
    }
    const next = d.tasks || [];
    const key = (list) => list.map((t) => `${t.id}:${t.pinned ? 1 : 0}:${t.title}`).join('|');
    if (key(next) === key(S.tasks)) return;
    S.tasks = next;
    if (!S.tasks.some((t) => t.id === S.taskId)) {
      S.taskId = '';
      await loadPublic();
      return;
    }
    renderTaskBar();
  }

  function startPoll() {
    if (S.timer) clearInterval(S.timer);
    S.timer = setInterval(async () => {
      if (!mbShell.isConnected) { clearInterval(S.timer); S.timer = null; return; }
      if (document.hidden) return;
      await refreshTasks();
      if (S.taskId) await refreshBoard();
    }, POLL_MS);
  }
  document.addEventListener('visibilitychange', () => {
    if (document.hidden || !mbShell.isConnected) return;
    refreshTasks().finally(() => { if (S.taskId) refreshBoard(); });
  });

  /* ---------------- 初始化 ---------------- */
  updateOperatorBtn();
  setBrush(null);
  loadPublic().finally(startPoll);
}
