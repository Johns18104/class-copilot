import { api } from '../api.js';
import { h, mount, toast, fmtTime, copyText, isDemo, writable } from '../ui.js';
import { showManualCopy } from '../notify-ui.js';

/**
 * 匿名树洞 · 管理端（侧栏「匿名树洞」）。
 * 列表（全部 / 未读 / 已读 / 已处理 + 搜索）、标记状态、内部备注、删除、导出 CSV、分享链接。
 * 不展示也不存在任何来信人身份信息。
 */

const STATUS_LABEL = { unread: '未读', read: '已读', done: '已处理' };
const STATUS_BADGE = { unread: 'badge badge-danger', read: 'badge', done: 'badge badge-ok' };
const FILTERS = [['all', '全部'], ['unread', '未读'], ['read', '已读'], ['done', '已处理']];

/** 同步侧栏「匿名树洞」未读角标（状态 / 备注 / 删除 / 加载后立即更新，不等 30 秒轮询） */
function syncNavBadge(counts) {
  const badge = document.querySelector('.nav-badge');
  if (!badge) return;
  const unread = (counts && counts.unread) || 0;
  badge.textContent = unread > 99 ? '99+' : String(unread);
  badge.classList.toggle('hidden', unread <= 0);
}

export async function renderTreehole(el, { cls } = {}) {
  const demo = isDemo();
  const state = {
    posts: [], counts: { unread: 0, read: 0, done: 0, total: 0 }, meta: null,
    filter: 'all', q: '',
  };

  const hero = h('div', { class: 'panel' },
    h('div', { class: 'hero' },
      h('div', { class: 'hero-title', text: '匿名树洞' }),
      h('div', { class: 'hero-meta', text: '同学打开下面的链接就能匿名投递，不用登录、不填姓名学号；系统不记录姓名、学号、IP 或设备信息，只保存来信内容和时间。未读留言上的「留意 / 高度关注」标签是按关键词自动提示，不是心理诊断，最终由你判断。' })
    )
  );

  const shareLink = `${location.origin}${location.pathname}#/t/${(cls && cls.publicId) || ''}`;
  const linkInput = h('input', { class: 'th-link-input', type: 'text', readonly: '', value: shareLink, onClick: (e) => e.currentTarget.select() });
  const copyBtn = h('button', { class: 'btn btn-ghost btn-sm', type: 'button' }, '复制链接');
  copyBtn.addEventListener('click', async () => {
    if (await copyText(shareLink)) toast('链接已复制，发给同学即可');
    else showManualCopy(shareLink);
  });
  const emailHint = h('div', { class: 'hint th-email-hint' });
  const exportLink = h('a', {
    class: 'btn btn-ghost btn-sm', href: '/api/treehole/export',
    download: `匿名树洞-${(cls && cls.name) || '班级'}.csv`,
  }, '导出 CSV');
  const wallLink = h('a', {
    class: 'btn btn-ghost btn-sm', href: `#/t/${(cls && cls.publicId) || ''}/wall`, target: '_blank', rel: 'noopener',
  }, '班级墙');
  const refreshBtn = h('button', { class: 'btn btn-ghost btn-sm', type: 'button' }, '刷新');
  refreshBtn.addEventListener('click', () => load());

  const sharePanel = h('div', { class: 'panel' },
    h('div', { class: 'row row-between th-share-row' },
      demo
        ? h('div', { class: 'hint', text: '演示模式只读：匿名投递入口已隐藏（示例班级不对外接收投递）；可以查看班级墙或导出 CSV。' })
        : h('div', { class: 'th-share' },
          h('div', { class: 'field-label', text: '发给同学的匿名投递链接' }),
          h('div', { class: 'th-link-row' }, linkInput, copyBtn)
        ),
      h('div', { class: 'row th-share-actions' }, wallLink, exportLink, refreshBtn)
    ),
    demo ? null : emailHint
  );

  const filterBar = h('div', { class: 'seg-tabs th-filters' });
  const searchInput = h('input', { class: 'th-search', type: 'search', placeholder: '搜索来信内容或备注…', autocomplete: 'off', maxlength: '60' });
  searchInput.addEventListener('input', () => { state.q = searchInput.value; paintList(); });
  const listEl = h('div', { class: 'th-list' });
  const emptyEl = h('div', { class: 'empty th-empty hidden' });
  const errEl = h('div', { class: 'empty', text: '加载中…' });

  mount(el,
    hero,
    sharePanel,
    h('div', { class: 'panel' },
      h('div', { class: 'th-toolbar' }, filterBar, searchInput),
      listEl,
      emptyEl,
      errEl
    )
  );

  /* ---------------- 数据 ---------------- */

  async function load() {
    try {
      const res = await api('/api/treehole');
      state.posts = res.posts || [];
      state.counts = res.counts || state.counts;
      state.meta = res.meta || null;
      syncNavBadge(state.counts);
      errEl.classList.add('hidden');
      paintMeta();
      paintFilters();
      paintList();
    } catch (e) {
      errEl.classList.remove('hidden');
      errEl.textContent = e.message || '加载失败';
      toast(e.message || '加载失败', 'err');
    }
  }

  function paintMeta() {
    const m = state.meta || {};
    emailHint.textContent = m.notifyEmail
      ? `每封新留言都会发一封提醒邮件到 ${m.notifyEmail}（沿用旧版树洞邮件：正文含留言内容与是否上墙 / 昵称；配了 SMTP 发件账号优先直连，否则走 WorkBuddy AI 邮箱 + 本机 WorkBuddy）。`
      : '还没有填写「通知邮箱」：新留言只入库、不发邮件提醒（侧栏仍有未读数）。到「设置 → 通知设置」填好通知邮箱即可启用。';
  }

  function statusNote(p) {
    if (p.share) return `已上墙 · ${p.nick || '匿名的水果'}`;
    return '仅班长可见';
  }

  function paintFilters() {
    const c = state.counts || {};
    const n = { all: c.total || 0, unread: c.unread || 0, read: c.read || 0, done: c.done || 0 };
    mount(filterBar, FILTERS.map(([key, label]) => h('button', {
      class: 'seg-tab' + (state.filter === key ? ' active' : ''),
      type: 'button', 'data-filter': key,
      onClick: () => { state.filter = key; paintFilters(); paintList(); },
    }, `${label}（${n[key]}）`)));
  }

  function filtered() {
    const q = state.q.trim().toLowerCase();
    return state.posts.filter((p) => {
      if (state.filter !== 'all' && p.status !== state.filter) return false;
      if (!q) return true;
      return String(p.content).toLowerCase().includes(q)
        || String(p.note || '').toLowerCase().includes(q)
        || `#${p.id}` === q;
    });
  }

  function paintList() {
    const rows = filtered();
    if (!state.posts.length) {
      mount(listEl);
      emptyEl.textContent = '还没有匿名来信。把上面的链接发给同学后，来信会出现在这里。';
      emptyEl.classList.remove('hidden');
      return;
    }
    if (!rows.length) {
      mount(listEl);
      emptyEl.textContent = '没有符合条件的来信。';
      emptyEl.classList.remove('hidden');
      return;
    }
    emptyEl.classList.add('hidden');
    mount(listEl, rows.map(postCard));
  }

  function postCard(p) {
    const statusBtns = demo ? null : ['unread', 'read', 'done'].map((st) => h('button', {
      class: 'th-st-btn' + (p.status === st ? ' active' : ''),
      type: 'button', 'aria-pressed': p.status === st ? 'true' : 'false', 'data-status': st,
      onClick: () => setStatus(p, st),
    }, STATUS_LABEL[st]));

    const noteInput = h('input', {
      class: 'th-note-input', type: 'text', maxlength: '500', autocomplete: 'off',
      disabled: demo,
      placeholder: demo ? '（无内部备注）' : '内部备注（仅班长可见），例如：已私下沟通',
    });
    noteInput.value = p.note || '';
    const noteBtn = h('button', { class: 'btn btn-ghost btn-sm', type: 'button' }, '保存备注');
    noteBtn.addEventListener('click', () => saveNote(p, noteInput, noteBtn));
    noteInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); saveNote(p, noteInput, noteBtn); }
    });

    const delBtn = h('button', { class: 'btn btn-danger-ghost btn-sm', type: 'button' }, '删除');
    delBtn.addEventListener('click', () => delPost(p));
    // 关怀标签：只给未读项显示；关键词分级只是提示，不是心理诊断
    const care = p.status === 'unread' && p.care && p.care.level && p.care.level !== 'normal' ? p.care : null;
    const careTag = care
      ? h('span', {
        class: `th-care-tag th-care-${care.level}`,
        title: care.tip || '',
        text: care.level === 'crisis' ? '高度关注' : '留意',
      })
      : null;

    return h('div', { class: 'th-post' + (p.status === 'unread' ? ' is-unread' : ''), 'data-id': String(p.id) },
      h('div', { class: 'th-post-head' },
        h('span', { class: 'th-no', text: `#${p.id}` }),
        h('span', { class: STATUS_BADGE[p.status] || 'badge', text: STATUS_LABEL[p.status] || p.status }),
        careTag,
        h('span', { class: 'th-time', text: fmtTime(p.createdAt) }),
        h('span', { class: 'th-share-tag' + (p.share ? ' is-wall' : ''), text: statusNote(p) }),
        h('span', { class: 'th-spacer' }),
        ...writable(h('span', { class: 'th-st-btns' }, statusBtns)),
        ...writable(delBtn)
      ),
      care && care.level === 'crisis' && care.tip ? h('div', { class: 'th-care-tip', text: care.tip }) : null,
      h('div', { class: 'th-content', text: p.content }),
      h('div', { class: 'th-note-row' }, noteInput, ...writable(noteBtn))
    );
  }

  /* ---------------- 操作 ---------------- */

  async function setStatus(p, st) {
    if (p.status === st) return;
    try {
      const res = await api(`/api/treehole/${p.id}`, { method: 'PATCH', body: { status: st } });
      Object.assign(p, res.post);
      state.counts = res.counts || state.counts;
      syncNavBadge(state.counts);
      toast(`#${p.id} 已标为「${STATUS_LABEL[st]}」`);
      paintFilters();
      paintList();
    } catch (e) {
      toast(e.message || '操作失败', 'err');
    }
  }

  async function saveNote(p, input, btn) {
    const note = input.value.trim();
    if (note === String(p.note || '')) { toast('备注没有变化'); return; }
    btn.disabled = true;
    try {
      const res = await api(`/api/treehole/${p.id}`, { method: 'PATCH', body: { note } });
      Object.assign(p, res.post);
      state.counts = res.counts || state.counts;
      syncNavBadge(state.counts);
      toast(note ? '备注已保存' : '备注已清空');
      paintFilters();
      paintList();
    } catch (e) {
      toast(e.message || '保存失败', 'err');
      btn.disabled = false;
    }
  }

  async function delPost(p) {
    if (!confirm(`删除这条匿名树洞（#${p.id}）？\n\n删除后不可恢复。`)) return;
    try {
      const res = await api(`/api/treehole/${p.id}`, { method: 'DELETE' });
      state.posts = state.posts.filter((x) => x.id !== p.id);
      state.counts = res.counts || state.counts;
      syncNavBadge(state.counts);
      toast(`已删除 #${p.id}`);
      paintFilters();
      paintList();
    } catch (e) {
      toast(e.message || '删除失败', 'err');
    }
  }

  await load();
}
