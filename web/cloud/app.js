/**
 * 班级工作台 · 云端轻量版前端（0.13.0）
 * 只展示 L1/L2 数据；邮箱、手机号、原始文件、信息确认等永远不在这里出现。
 * 白名单写入：纸质材料班委端点选状态 → 记云端 outbox，由管理员本机「云端同步」拉回。
 */
const app = document.getElementById('app');
const state = { me: null, tab: 'overview', data: null, modal: null, rosterQuery: '' };

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtTime = (t) => {
  if (!t) return '—';
  const d = new Date(t);
  if (Number.isNaN(d.getTime())) return String(t);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};

async function api(path, opts = {}) {
  const res = await fetch(path, {
    method: opts.method || 'GET',
    headers: opts.body ? { 'Content-Type': 'application/json' } : undefined,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
    credentials: 'same-origin',
  });
  let json = null;
  try { json = await res.json(); } catch { /* ignore */ }
  if (!res.ok) {
    const err = new Error((json && json.error) || `请求失败（${res.status}）`);
    err.status = res.status;
    if (res.status === 401 && state.me) { state.me = null; renderLogin(); }
    throw err;
  }
  return json;
}

const TABS = [
  { id: 'overview', label: '概览' },
  { id: 'roster', label: '班级名单' },
  { id: 'material', label: '纸质材料' },
  { id: 'collect', label: '文档收集进度' },
  { id: 'namecheck', label: '名单核查' },
  { id: 'wall', label: '树洞墙' },
];

const STATUS_COLORS = { green: '#16a34a', red: '#dc2626', amber: '#d97706', blue: '#2563eb', purple: '#7c3aed', pink: '#db2777', slate: '#64748b' };

/* ---------- 登录 ---------- */
function renderLogin(errMsg = '') {
  app.innerHTML = `
    <div class="auth">
      <div class="box">
        <div class="logo" style="margin-bottom:8px">CC</div>
        <h1>班级工作台 · 云端轻量版</h1>
        <p class="muted" style="margin:0 0 6px;font-size:13px">用管理员（超管 / 班委）账号登录。这里只包含轻量数据：邮箱、手机号、原始文件与信息确认仅保存在管理员本机。</p>
        <div class="err ${errMsg ? '' : 'hidden'}" id="login-err">${esc(errMsg)}</div>
        <form id="login-form">
          <div class="field"><label>账号</label><input type="text" id="lu" autocomplete="username" autofocus></div>
          <div class="field"><label>密码</label><input type="password" id="lp" autocomplete="current-password"></div>
          <button class="btn btn-primary btn-block" type="submit" id="lb">登录</button>
        </form>
        <p class="muted" style="font-size:12px;margin:12px 0 0">首次登录请先在管理员本机修改初始密码；忘记密码请找超管在本机重置。</p>
      </div>
    </div>`;
  const form = document.getElementById('login-form');
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const btn = document.getElementById('lb');
    const u = document.getElementById('lu').value.trim();
    const p = document.getElementById('lp').value;
    if (!u || !p) { showLoginErr('请输入账号和密码'); return; }
    btn.disabled = true; btn.textContent = '登录中…';
    try {
      const res = await api('/api/auth/login', { method: 'POST', body: { username: u, password: p } });
      state.me = res.user;
      state.tab = 'overview';
      await renderShell();
    } catch (e) {
      showLoginErr(e.message || '登录失败');
    } finally { btn.disabled = false; btn.textContent = '登录'; }
  });
}
function showLoginErr(msg) {
  const box = document.getElementById('login-err');
  if (!box) return;
  box.textContent = msg;
  box.classList.remove('hidden');
}

/* ---------- 外壳 ---------- */
async function renderShell() {
  const me = state.me;
  app.innerHTML = `
    <div class="banner">本页含上云数据（仅 L1/L2 轻量信息），完整信息与原始文件仅保存在管理员本机；云端写入需管理员在本机「云端同步」回拉。</div>
    <header class="top">
      <div class="top-inner">
        <div class="brand"><div class="logo">CC</div><div>${esc(me.className || '')}<small>云端轻量版</small></div></div>
        <div class="who">
          <select id="class-pick" class="btn" style="padding:4px 8px" aria-label="切换班级">
            ${(me.classes || []).map((c) => `<option value="${c.id}" ${c.id === me.classId ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}
          </select>
          <span>${esc(me.displayName)}（${me.role === 'owner' ? '超管' : '班委'}）</span>
          <button class="btn" id="logout">退出</button>
        </div>
      </div>
      <nav class="tabs">
        ${TABS.map((t) => `<button class="tab ${t.id === state.tab ? 'active' : ''}" data-tab="${t.id}">${t.label}</button>`).join('')}
      </nav>
    </header>
    <main class="wrap" id="view"><div class="empty">加载中…</div></main>
    <footer class="foot">云端轻量版不含：邮箱、手机号、身份证号等联系方式；原始上传文件与文件名；信息确认逐人反馈；未上墙树洞原文与内部备注；邮件明细；审计日志。需要完整功能请在本机打开完整版。</footer>`;
  app.querySelectorAll('.tab').forEach((b) => b.addEventListener('click', () => { state.tab = b.dataset.tab; state.rosterQuery = ''; renderShell(); }));
  document.getElementById('logout').addEventListener('click', async () => {
    try { await api('/api/auth/logout', { method: 'POST', body: {} }); } catch { /* ignore */ }
    state.me = null; renderLogin();
  });
  const pick = document.getElementById('class-pick');
  if ((me.classes || []).length > 1) {
    pick.addEventListener('change', async () => {
      try {
        await api('/api/auth/switch-class', { method: 'POST', body: { classId: Number(pick.value) } });
        const meRes = await api('/api/auth/me');
        state.me = meRes.user; state.tab = 'overview'; renderShell();
      } catch (e) { alert(e.message || '切换失败'); pick.value = String(me.classId); }
    });
  } else pick.classList.add('hidden');
  await renderView();
}

async function renderView() {
  const host = document.getElementById('view');
  if (!host) return;
  try {
    if (state.tab === 'overview') await viewOverview(host);
    else if (state.tab === 'roster') await viewRoster(host);
    else if (state.tab === 'material') await viewMaterial(host);
    else if (state.tab === 'collect') await viewCollect(host);
    else if (state.tab === 'namecheck') await viewNamecheck(host);
    else if (state.tab === 'wall') await viewWall(host);
  } catch (e) {
    if (e.status === 401) return;
    host.innerHTML = `<div class="panel"><div class="err">${esc(e.message || '加载失败')}</div></div>`;
  }
}

/* ---------- 视图 ---------- */
async function viewOverview(host) {
  const d = await api('/api/overview');
  const s = d.stats || {};
  host.innerHTML = `
    <div class="panel">
      <h2>${esc(d.class.name)}</h2>
      <p class="desc">${esc([d.class.school, d.class.college, d.class.grade, d.class.term].filter(Boolean).join(' · ') || '—')}</p>
      <div class="ok-note">${esc(d.notice || '')}</div>
    </div>
    <div class="cards">
      <div class="card"><div class="num">${s.rosterCount ?? 0}</div><div class="lbl">班级名单人数</div></div>
      <div class="card"><div class="num">${s.materialOpen ?? 0} / ${s.materialTasks ?? 0}</div><div class="lbl">进行中 / 全部纸质材料任务</div></div>
      <div class="card"><div class="num">${s.collectTasks ?? 0}</div><div class="lbl">文档收集任务</div></div>
      <div class="card"><div class="num">${s.namecheckTasks ?? 0}</div><div class="lbl">名单核查任务</div></div>
      <div class="card"><div class="num">${s.wallPosts ?? 0}</div><div class="lbl">树洞墙已上墙留言</div></div>
    </div>
    <div class="panel">
      <h2>这个云端版能做什么</h2>
      <p class="desc" style="margin-bottom:0">查看名单（不含邮箱/手机）、查看纸质材料任务进度并点选状态（会记入云端待回拉记录，管理员在本机「云端同步」后写入主库）、查看文档收集进度（不含文件）、查看名单核查结果、浏览树洞墙。建任务、改名单、发通知、看文件、信息确认、匿名树洞来信等操作只在管理员本机完整版提供。</p>
    </div>`;
}

async function viewRoster(host) {
  const d = await api('/api/roster');
  const all = d.roster || [];
  host.innerHTML = `
    <div class="panel">
      <h2>班级名单（${all.length} 人）</h2>
      <p class="desc">${esc(d.notice || '邮箱、手机号仅在本机完整版可见。')}</p>
      <div class="field" style="margin-top:0;max-width:340px"><input type="text" id="rq" placeholder="搜索姓名 / 学号 / 宿舍 / 生源地 / 方向" value="${esc(state.rosterQuery)}"></div>
      <div class="table-wrap" style="margin-top:10px">
        <table>
          <thead><tr><th>姓名</th><th>学号</th><th>宿舍</th><th>生源地</th><th>班级 / 方向</th><th>邮箱 / 手机</th></tr></thead>
          <tbody id="rbody"></tbody>
        </table>
      </div>
    </div>`;
  const paint = () => {
    const q = state.rosterQuery.trim().toLowerCase();
    const rows = all.filter((r) => !q || [r.name, r.studentNo, r.dorm, r.province, r.city, r.direction].some((v) => String(v || '').toLowerCase().includes(q)));
    document.getElementById('rbody').innerHTML = rows.length
      ? rows.map((r) => `<tr><td>${esc(r.name)}</td><td>${esc(r.studentNo || '—')}</td><td>${esc(r.dorm || '—')}</td><td>${esc([r.province, r.city].filter(Boolean).join(' ') || '—')}</td><td>${esc(r.direction || '—')}</td><td class="muted">仅本机可见</td></tr>`).join('')
      : `<tr><td colspan="6" class="empty">没有匹配的同学</td></tr>`;
  };
  paint();
  const rq = document.getElementById('rq');
  rq.addEventListener('input', () => { state.rosterQuery = rq.value; paint(); });
}

async function viewMaterial(host) {
  const d = await api('/api/material/panel');
  const tasks = d.tasks || [];
  host.innerHTML = `
    <div class="panel">
      <h2>纸质材料收发统计</h2>
      <p class="desc">点同学卡片选择状态（操作人记为 ${esc(state.me.displayName)}）。云端点选会记入待回拉记录，管理员在本机「云端同步」后写入主库；任务已关闭或已自动关闭时不能修改。可在此看进度，点选状态请直接操作（本页就是班委端看板）。</p>
      ${tasks.length ? '' : '<div class="empty">还没有纸质材料任务</div>'}
    </div>
    <div id="mtasks">${tasks.map(renderMaterialTask).join('')}</div>
    <div id="modal-host"></div>`;
  bindMaterial(host, tasks);
}

function renderMaterialTask(t) {
  const statusById = Object.fromEntries((t.statuses || []).map((s) => [s.id, s]));
  const open = t.state === 'open';
  const pct = t.stats.total ? Math.round((t.stats.done / t.stats.total) * 100) : 0;
  const progress = t.type === 'other' ? '' : `<div class="progress"><i style="width:${pct}%"></i></div><div class="muted" style="font-size:12px;margin-top:4px">${t.type === 'distribute' ? '已发' : '已交'} ${t.stats.done} / ${t.stats.total}（已点选 ${t.stats.marked} 人）</div>`;
  return `<div class="panel task-card ${open ? 'open' : ''}">
    <div class="task-head">
      <strong>${esc(t.title)}</strong>
      <span class="badge">${esc(t.typeLabel || t.type)}</span>
      <span class="badge ${open ? 'badge-green' : ''}">${open ? '进行中' : '已关闭'}</span>
      ${t.deadline ? `<span class="muted" style="font-size:12px">截止：${esc(t.deadline)}</span>` : ''}
    </div>
    ${t.notice ? `<div class="muted" style="font-size:13px;margin-top:4px">${esc(t.notice)}</div>` : ''}
    ${progress}
    <div class="roster-grid">
      ${(t.roster || []).map((r) => {
        const m = t.marks && t.marks[r.id];
        const st = m ? statusById[m.statusId] : null;
        const label = st ? st.label : (t.type === 'other' ? '未标记' : (t.type === 'distribute' ? '未发' : '未交'));
        const cls = st && st.isDone ? 'done' : (t.type === 'other' && !st ? '' : 'miss');
        const color = st ? (STATUS_COLORS[st.color] || '#64748b') : '#cbd2e0';
        return `<button class="person" data-task="${t.id}" data-roster="${r.id}" ${open ? '' : 'disabled'}>
          <div class="nm">${esc(r.name)}</div>
          <div class="st ${cls}"><span class="status-dot" style="background:${color}"></span>${esc(label)}</div>
          ${m && m.updatedAt ? `<div class="muted" style="font-size:11px;margin-top:2px">${esc(fmtTime(m.updatedAt))}${m.operator ? ' · ' + esc(m.operator) : ''}</div>` : ''}
        </button>`;
      }).join('')}
    </div>
  </div>`;
}

function bindMaterial(host, tasks) {
  host.querySelectorAll('.person').forEach((btn) => {
    btn.addEventListener('click', () => {
      const task = tasks.find((t) => t.id === Number(btn.dataset.task));
      const rosterId = Number(btn.dataset.roster);
      if (!task || task.state !== 'open') return;
      const person = (task.roster || []).find((r) => r.id === rosterId);
      const cur = task.marks && task.marks[rosterId];
      const modalHost = document.getElementById('modal-host');
      modalHost.innerHTML = `<div class="modal-mask"><div class="modal">
        <h3>${esc(person ? person.name : '同学')}</h3>
        <div class="muted" style="font-size:12px">${esc(task.title)} · 当前：${esc(cur ? ((task.statuses.find((s) => s.id === cur.statusId) || {}).label || '—') : (task.type === 'other' ? '未标记' : (task.type === 'distribute' ? '未发' : '未交')))}</div>
        <div class="status-list">${(task.statuses || []).map((s) => `<button data-st="${s.id}"><span class="status-dot" style="background:${STATUS_COLORS[s.color] || '#64748b'}"></span>${esc(s.label)}${s.isDone ? ' <span class="badge badge-green">计入</span>' : ''}</button>`).join('')}</div>
        <div class="err hidden" id="mk-err"></div>
        <button class="btn btn-block" id="mk-cancel">取消</button>
      </div></div>`;
      document.getElementById('mk-cancel').addEventListener('click', () => { modalHost.innerHTML = ''; });
      modalHost.querySelectorAll('[data-st]').forEach((sb) => {
        sb.addEventListener('click', async () => {
          sb.disabled = true;
          try {
            await api(`/api/material/tasks/${task.id}/marks`, { method: 'POST', body: { rosterId, statusId: Number(sb.dataset.st), operator: state.me.displayName } });
            modalHost.innerHTML = '';
            await renderView();
          } catch (e) {
            sb.disabled = false;
            const box = document.getElementById('mk-err');
            if (box) { box.textContent = e.message || '保存失败'; box.classList.remove('hidden'); }
          }
        });
      });
    });
  });
}

async function viewCollect(host) {
  const d = await api('/api/collect/tasks');
  const tasks = d.tasks || [];
  host.innerHTML = `
    <div class="panel">
      <h2>文档在线收集进度</h2>
      <p class="desc">只显示谁已交 / 谁未交与提交时间；原文件与文件名属于 L0 敏感数据，不上云、不可在云端下载。</p>
      ${tasks.length ? '' : '<div class="empty">还没有文档收集任务</div>'}
    </div>
    ${tasks.map((t) => {
      const pct = t.stats.total ? Math.round((t.stats.submitted / t.stats.total) * 100) : 0;
      return `<div class="panel">
        <div class="task-head"><strong>${esc(t.title)}</strong><span class="badge ${t.status === 'open' ? 'badge-green' : ''}">${t.status === 'open' ? '进行中' : '已关闭'}</span>${t.deadline ? `<span class="muted" style="font-size:12px">截止：${esc(fmtTime(t.deadline))}</span>` : ''}</div>
        ${t.description ? `<div class="muted" style="font-size:13px;margin-top:4px">${esc(t.description)}</div>` : ''}
        <div class="progress"><i style="width:${pct}%"></i></div>
        <div class="muted" style="font-size:12px;margin:4px 0 10px">已交 ${t.stats.submitted} / ${t.stats.total}</div>
        <div class="roster-grid">
          ${(t.roster || []).map((r) => `<div class="person" style="cursor:default"><div class="nm">${esc(r.name)}</div><div class="st ${r.submitted ? 'done' : 'miss'}">${r.submitted ? `已交${r.submittedAt ? ' · ' + esc(fmtTime(r.submittedAt)) : ''}` : '未交'}</div></div>`).join('')}
        </div>
      </div>`;
    }).join('')}`;
}

async function viewNamecheck(host) {
  const d = await api('/api/namecheck/tasks');
  const tasks = d.tasks || [];
  host.innerHTML = `
    <div class="panel">
      <h2>名单核查结果</h2>
      <p class="desc">只读展示各任务的核对进度与结果（不上云识别截图与原始录入日志；录入请在本机完整版操作）。</p>
      ${tasks.length ? '' : '<div class="empty">还没有名单核查任务</div>'}
    </div>
    ${tasks.map((t) => `
      <div class="panel">
        <div class="task-head"><strong>${esc(t.title)}</strong><span class="badge ${t.closedAt ? '' : 'badge-green'}">${t.closedAt ? (t.autoClosed ? '全员核对完成 · 自动关闭' : '已关闭') : '进行中'}</span><span class="muted" style="font-size:12px">已核对 ${t.checked.length} / ${t.roster.length}</span></div>
        <div class="progress"><i style="width:${t.roster.length ? Math.round(t.checked.length / t.roster.length * 100) : 0}%"></i></div>
        <div style="display:flex;gap:16px;flex-wrap:wrap;margin-top:10px">
          <div style="flex:1;min-width:220px"><div class="muted" style="font-size:12px;margin-bottom:4px">未核对（${t.uncheckPeople.length}）</div>${t.uncheckPeople.length ? t.uncheckPeople.map((p) => `<span class="badge badge-red" style="margin:0 4px 4px 0">${esc(p.name)}${p.sid ? ' ' + esc(p.sid) : ''}</span>`).join('') : '<span class="muted">全部已核对</span>'}</div>
          <div style="flex:1;min-width:220px"><div class="muted" style="font-size:12px;margin-bottom:4px">已核对（${t.checkedPeople.length}）</div>${t.checkedPeople.map((p) => `<span class="badge badge-green" style="margin:0 4px 4px 0">${esc(p.name)}</span>`).join('') || '<span class="muted">—</span>'}</div>
        </div>
        ${t.dupPending.length ? `<div class="muted" style="font-size:12px;margin-top:8px">重名待确认：${esc(t.dupPending.join('、'))}</div>` : ''}
        ${t.extras.length ? `<div class="muted" style="font-size:12px;margin-top:4px">名单外：${esc(t.extras.join('、'))}</div>` : ''}
      </div>`).join('')}`;
}

async function viewWall(host) {
  const d = await api('/api/treehole/wall');
  const posts = d.posts || [];
  host.innerHTML = `
    <div class="panel">
      <h2>班级墙</h2>
      <p class="desc">这里只展示匿名树洞中勾选了「同时展示到班级墙」的留言（随机水果昵称，无身份信息）；未上墙的来信与内部备注不会上云。</p>
      ${posts.length ? posts.map((p) => `<div class="task-card"><div style="font-weight:600">${esc(p.nick || '匿名同学')}</div><div style="margin:4px 0;white-space:pre-wrap">${esc(p.content)}</div><div class="muted" style="font-size:12px">${esc(fmtTime(p.createdAt))}</div></div>`).join('') : '<div class="empty">还没有上墙的留言</div>'}
    </div>`;
}

/* ---------- 启动 ---------- */
(async function boot() {
  try {
    const res = await api('/api/auth/me');
    state.me = res.user;
    await renderShell();
  } catch {
    renderLogin();
  }
})();
