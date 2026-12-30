import { api } from '../api.js';
import { h, mount, toast, fmtTime, openModal, isDemo, writable } from '../ui.js';
import { openJobCreated } from '../notify-ui.js';
import { renderCollect } from './collect.js';
import { renderMaterial } from './material.js';
import { renderMail } from './mail.js';
import { renderTreehole } from './treehole.js';
import { renderNamecheck } from './namecheck.js';
import { renderDrafts } from './drafts.js';

const TABS = [
  { id: 'overview', label: '总览' },
  { id: 'drafts', label: '待确认' },
  { id: 'collect', label: '文档收集' },
  { id: 'material', label: '纸质材料收发统计' },
  { id: 'mail', label: '邮件通知' },
  { id: 'treehole', label: '匿名树洞' },
  { id: 'namecheck', label: '名单核查' },
  { id: 'roster', label: '班级名单' },
  { id: 'audit', label: '操作日志' },
  { id: 'settings', label: '设置' },
];

const ACTION_LABELS = {
  'setup.initialise': '初始化系统',
  'auth.login': '登录',
  'password.change': '修改密码',
  'roster.import': '导入名单',
  'collect.task.create': '新建收集任务',
  'collect.task.update': '修改收集任务',
  'collect.task.delete': '删除收集任务',
  'collect.file.delete': '删除提交文件',
  'class.settings': '更新通知设置',
  'notify.create': '发起提醒（微信 / 邮箱）',
  'class.testMail': '发送测试邮件',
  'notify.cancel': '取消通知任务',
  'notify.claim': 'WorkBuddy 拉取通知',
  'notify.receipt': 'WorkBuddy 写回回执',
  'material.task.create': '新建纸质材料任务',
  'material.task.update': '修改纸质材料任务',
  'material.task.delete': '删除纸质材料任务',
  'material.task.state': '开启 / 关闭纸质材料任务',
  'material.task.pin': '置顶 / 取消置顶纸质材料任务',
  'material.task.reset': '重置纸质材料任务',
  'material.status.add': '新增任务状态',
  'material.status.update': '修改任务状态',
  'material.status.delete': '删除任务状态',
  'material.roster.update': '调整任务名单',
  'material.roster.restore': '任务名单恢复全班',
  'mail.account.add': '新增发件账号',
  'mail.account.update': '修改发件账号',
  'mail.account.delete': '删除发件账号',
  'mail.account.test': '检测发信通道',
  'mail.notice.send': '发送邮件通知',
  'mail.confirm.create': '创建信息确认',
  'mail.confirm.delete': '删除信息确认',
  'mail.confirm.remind': '提醒未确认的同学',
  'mail.send.cancel': '取消邮件发送',
  'mail.send.resend': '补发未收到的邮件',
  'mail.feedback': '同学提交信息确认',
  'treehole.post': '匿名树洞 · 同学匿名投递',
  'treehole.update': '处理匿名树洞（状态 / 备注）',
  'treehole.delete': '删除匿名树洞',
  'treehole.notify': '匿名树洞 · 新来信邮件提醒',
  'namecheck.task.create': '新建核对任务',
  'namecheck.task.delete': '删除核对任务',
  'namecheck.task.close': '手动关闭核对任务',
  'namecheck.task.reopen': '重新开启核对任务',
  'namecheck.stats.clear': '清除核对统计',
  'namecheck.roster.replace': '替换核对任务名单',
  'namecheck.roster.reset': '恢复核对任务名单',
  'namecheck.roster.remove': '移出核对任务名单',
  'namecheck.ai.save': '保存名单核查识图配置',
  'namecheck.ai.delete': '清除名单核查识图配置',
  'agent.draft.create': '智能体 · 生成草稿',
  'agent.draft.confirm': '智能体草稿 · 确认执行',
  'agent.draft.submit': '智能体草稿 · 提交待审批',
  'agent.draft.approve': '智能体草稿 · 批准执行',
  'agent.draft.reject': '智能体草稿 · 驳回',
  'agent.draft.dismiss': '智能体草稿 · 忽略',
};

/** 审计动作名 → 中文；agent.<工具名> 统一显示为智能体工具调用 */
function actionLabel(action) {
  if (ACTION_LABELS[action]) return ACTION_LABELS[action];
  if (typeof action === 'string' && action.startsWith('agent.')) return `智能体工具调用（${action.slice(6)}）`;
  return action;
}

export function normalizeTab(tab) {
  return TABS.some((t) => t.id === tab) ? tab : 'overview';
}

export function viewShell(root, { me, classInfo, tab, sub = '', onLogout }) {
  const demo = isDemo();
  const cls = classInfo || {};
  const current = TABS.find((t) => t.id === tab) || TABS[0];
  const classLine = [cls.school, cls.college, cls.grade, cls.name].filter(Boolean).join(' · ') || '班级';
  const content = h('div', { class: 'content' });

  const treeholeBadge = h('span', { class: 'nav-badge hidden' });
  const draftBadge = h('span', { class: 'nav-badge hidden' });
  let draftNav = null;
  const navItems = TABS.map((t) => {
    if (t.id === 'treehole') {
      return h('a', { class: t.id === tab ? 'nav-item active' : 'nav-item', href: `#/${t.id}` }, h('span', { text: t.label }), treeholeBadge);
    }
    if (t.id === 'drafts') {
      draftNav = h('a', { class: (t.id === tab ? 'nav-item active' : 'nav-item') + (t.id === tab ? '' : ' hidden'), href: `#/${t.id}` }, h('span', { text: t.label }), draftBadge);
      return draftNav;
    }
    return h('a', { class: t.id === tab ? 'nav-item active' : 'nav-item', href: `#/${t.id}` }, t.label);
  });

  mount(root,
    h('div', { class: 'shell' },
      h('aside', { class: 'sidebar' },
        h('div', { class: 'brand' },
          h('div', { class: 'brand-logo', text: 'CC' }),
          h('div', {},
            h('div', { class: 'brand-name', text: 'Class Copilot' }),
            h('div', { class: 'brand-sub', text: '班级工作台' })
          )
        ),
        h('nav', { class: 'nav' }, navItems),
        h('div', { class: 'side-foot' },
          h('div', {},
            h('div', { class: 'me-name', text: me.displayName }),
            h('div', { class: 'me-role', text: demo ? '演示账号 · 只读浏览' : `${me.role === 'owner' ? '主管理员' : '管理员'} · ${me.username}` })
          ),
          demo
            ? h('a', { class: 'btn btn-ghost btn-sm', href: '/?demo=0' }, '退出演示')
            : h('button', { class: 'btn btn-ghost btn-sm', type: 'button', onClick: onLogout }, '退出登录')
        )
      ),
      h('main', { class: 'main' },
        demo
          ? h('div', { class: 'demo-banner', role: 'status' },
              h('span', { class: 'demo-tag', text: '演示模式' }),
              h('span', { class: 'demo-banner-text', text: '只读浏览：页面中的班级、名单与文件均为虚构示例，不能修改、上传或发送。' }),
              h('a', { class: 'demo-exit', href: '/?demo=0' }, '退出演示')
            )
          : null,
        h('header', { class: 'topbar' },
          h('div', { class: 'crumb', text: current.label }),
          h('div', { class: 'topbar-class', text: classLine })
        ),
        content
      )
    )
  );

  if (tab === 'drafts') renderDrafts(content, { me });
  else if (tab === 'collect') renderCollect(content, { cls, sub });
  else if (tab === 'material') renderMaterial(content, { cls, sub });
  else if (tab === 'mail') renderMail(content, { cls });
  else if (tab === 'treehole') renderTreehole(content, { cls });
  else if (tab === 'namecheck') renderNamecheck(content, { cls });
  else if (tab === 'roster') renderRoster(content);
  else if (tab === 'audit') renderAudit(content);
  else if (tab === 'settings') renderSettings(content, { me, cls });
  else renderOverview(content, { me, cls });

  refreshTreeholeBadge(treeholeBadge);
  refreshDraftBadge(draftNav, draftBadge);
}

/** 侧栏「待确认」角标与显隐：有 pending/submitted 草稿才显示；挂载后拉一次，之后 30 秒刷新；草稿操作后立即刷新 */
function refreshDraftBadge(navItem, badge) {
  if (!navItem || !badge) return;
  if (isDemo()) { navItem.classList.add('hidden'); return; }
  let timer = null;
  const tick = async () => {
    if (!badge.isConnected) {
      if (timer) clearInterval(timer);
      window.removeEventListener('cc-drafts-changed', tick);
      return;
    }
    try {
      const res = await api('/api/agent/status');
      const n = (res.pendingDrafts || 0) + (res.pendingApprovals || 0);
      badge.textContent = n > 99 ? '99+' : String(n);
      badge.classList.toggle('hidden', n <= 0);
      const onDraftPage = navItem.classList.contains('active');
      navItem.classList.toggle('hidden', n <= 0 && !onDraftPage);
    } catch { /* 未登录或网络抖动时静默 */ }
  };
  window.addEventListener('cc-drafts-changed', tick);
  tick();
  timer = setInterval(tick, 30000);
}

/** 侧栏「匿名树洞」未读数角标：挂载后拉一次，之后每 30 秒刷新；侧栏被换掉后自动停止 */
function refreshTreeholeBadge(badge) {
  let timer = null;
  async function tick() {
    if (!badge.isConnected) { if (timer) clearInterval(timer); return; }
    try {
      const res = await api('/api/treehole/summary');
      const unread = (res.counts && res.counts.unread) || 0;
      badge.textContent = unread > 99 ? '99+' : String(unread);
      badge.classList.toggle('hidden', unread <= 0);
    } catch { /* 未登录或网络抖动时静默 */ }
  }
  tick();
  timer = setInterval(tick, 30000);
}

/* ---------------- 总览 ---------------- */
async function renderOverview(el, { me, cls }) {
  const header = h('div', { class: 'panel hero' },
    h('div', { class: 'hero-title', text: cls.name || '我的班级' }),
    h('div', { class: 'hero-meta', text: [cls.school, cls.college, cls.grade, cls.term].filter(Boolean).join(' · ') || '还没有填写学校、学院等班级信息' }),
    h('div', { class: 'hero-meta', text: `管理员：${me.displayName}（${me.username}）` })
  );

  const demo = isDemo();

  try {
    const data = await api('/api/overview');
    let agentStatus = null;
    if (!demo) {
      try { agentStatus = await api('/api/agent/status'); } catch { /* 状态卡片加载失败不影响总览 */ }
    }
    const draftActive = agentStatus ? (agentStatus.pendingDrafts || 0) + (agentStatus.pendingApprovals || 0) : 0;
    const draftPanel = !demo && draftActive > 0
      ? h('div', { class: 'panel' },
          h('div', { class: 'row row-between' },
            h('div', {},
              h('h2', { text: '待确认草稿' }),
              h('p', { class: 'desc', text: `智能体生成了 ${draftActive} 张草稿，核对确认后才会真正生效（不会自动建任务或发通知）。` })
            ),
            h('a', { class: 'btn btn-primary btn-sm', href: '#/drafts' }, '去待确认页查看')
          )
        )
      : null;
    const agentPanel = demo ? null : h('div', { class: 'panel' },
      h('div', { class: 'row row-between' },
        h('div', {},
          h('h2', { text: 'WorkBuddy 智能体接入' }),
          h('p', { class: 'desc', text: agentStatus && agentStatus.enabled
            ? `已启用（本机 MCP，共 ${agentStatus.toolCount} 个工具）：可以在本机 WorkBuddy 里用自然语言查班级事务、生成建任务 / 发通知草稿；写操作只生成草稿，到「待确认」由你确认后才生效。数据不出本机。`
            : '未启用：在应用目录执行 node scripts/install-workbuddy.mjs 生成密钥并接入本机 WorkBuddy，然后重启 WorkBuddy 桌面端即可用自然语言查班级事务。' })
        ),
        h('span', { class: agentStatus && agentStatus.enabled ? 'badge badge-ok' : 'badge', text: agentStatus && agentStatus.enabled ? '已启用' : '未启用' })
      )
    );
    const stats = h('div', { class: 'stats stats-5' },
      statCard(data.stats.rosterCount, '班级名单人数'),
      statCard(data.stats.openTasks || 0, '进行中的收集任务'),
      statCard(data.stats.fileCount || 0, '已收到的文件'),
      statCard(data.stats.treeholeUnread || 0, '未读匿名树洞'),
      statCard(data.stats.auditCount, '操作记录条数')
    );

    const rows = (data.recentAudit || []).map((e) => h('tr', {},
      h('td', { class: 'muted', text: fmtTime(e.createdAt) }),
      h('td', { text: e.actorName || '系统' }),
      h('td', { text: actionLabel(e.action) }),
      h('td', { text: e.detail || '' })
    ));

    const recent = h('div', { class: 'panel' },
      h('h2', { text: '最近操作' }),
      rows.length
        ? h('div', { class: 'table-wrap' }, h('table', {},
            h('thead', {}, h('tr', {}, h('th', { text: '时间' }), h('th', { text: '操作人' }), h('th', { text: '动作' }), h('th', { text: '详情' }))),
            h('tbody', {}, rows)
          ))
        : h('div', { class: 'empty', text: '还没有操作记录。' })
    );

    const roadmap = h('div', { class: 'panel' },
      h('h2', { text: '只读演示模式' }),
      h('p', { class: 'desc', text: '想给别人看看效果、又不想动真实数据：打开演示模式会进入一个内置的虚构示范班（独立内存数据，只读浏览，不能修改或发送，也不影响本机真实班级）。' }),
      h('div', { class: 'action-row' }, h('a', { class: 'btn btn-ghost btn-sm', href: '/?demo=1' }, '打开演示模式（只读）'))
    );

    mount(el, header, draftPanel, stats, agentPanel, ...writable(roadmap), recent);
  } catch (e) {
    toast(e.message || '加载失败', 'err');
    mount(el, header, h('div', { class: 'panel' }, h('div', { class: 'empty', text: e.message || '加载失败' })));
  }
}

function statCard(num, label) {
  return h('div', { class: 'stat' }, h('div', { class: 'stat-num', text: String(num) }), h('div', { class: 'stat-label', text: label }));
}

/* ---------------- 班级名单 ---------------- */
async function renderRoster(el) {
  const countEl = h('span', { class: 'muted', text: '' });
  const listWrap = h('div', { class: 'table-wrap' });
  const textarea = h('textarea', {
    placeholder: '每行一人，例如：\nM2026001  张三  zhangsan@example.com  13800138000\n李四\n王五, wangwu@example.com',
    spellcheck: 'false',
  });
  const msgEl = h('div', { class: 'hint', text: '' });
  const btn = h('button', { class: 'btn btn-primary', type: 'button' }, '导入名单');

  btn.addEventListener('click', async () => {
    const text = textarea.value;
    if (!text.trim()) { msgEl.textContent = '请先粘贴名单'; return; }
    btn.disabled = true;
    btn.textContent = '导入中…';
    try {
      const res = await api('/api/roster/import', { method: 'POST', body: { text } });
      msgEl.textContent = `新增 ${res.added} 人，已存在跳过 ${res.skipped} 人` + (res.invalid && res.invalid.length ? `，${res.invalid.length} 行无法识别` : '') + `。当前共 ${res.total} 人。`;
      textarea.value = '';
      toast(`已导入 ${res.added} 人`);
      await load();
    } catch (e) {
      toast(e.message || '导入失败', 'err');
    } finally {
      btn.disabled = false;
      btn.textContent = '导入名单';
    }
  });

  async function load() {
    try {
      const { roster } = await api('/api/roster');
      countEl.textContent = `共 ${roster.length} 人`;
      if (!roster.length) {
        mount(listWrap, h('div', { class: 'empty', text: '还没有名单。在下面的输入框粘贴同学名单，或者手动逐个加（后续版本支持）。' }));
        return;
      }
      const rows = roster.map((r, i) => h('tr', {},
        h('td', { class: 'muted', text: String(i + 1) }),
        h('td', { text: r.studentNo || '' }),
        h('td', { text: r.name }),
        h('td', { text: r.email || '' }),
        h('td', { text: r.phone || '' })
      ));
      mount(listWrap, h('table', {},
        h('thead', {}, h('tr', {}, h('th', { text: '#' }), h('th', { text: '学号' }), h('th', { text: '姓名' }), h('th', { text: '邮箱' }), h('th', { text: '手机' }))),
        h('tbody', {}, rows)
      ));
    } catch (e) {
      toast(e.message || '加载失败', 'err');
    }
  }

  mount(el,
    h('div', { class: 'panel' },
      h('div', { class: 'row row-between' },
        h('div', {}, h('h2', { text: '班级名单' }), h('p', { class: 'desc', text: '所有收集、纸质材料收发统计、通知模块都共用这份名单。' })),
        countEl
      ),
      listWrap
    ),
    ...writable(h('div', { class: 'panel' },
      h('h2', { text: '继续导入名单' }),
      h('div', { class: 'notice' },
        h('p', { class: 'desc', text: '每行一人：学号 姓名 邮箱 手机（邮箱、手机、学号都可以省略）；重复的人会自动跳过。' }),
        textarea,
        h('div', { class: 'row row-between' }, msgEl, btn)
      )
    ))
  );

  await load();
}

/* ---------------- 操作日志 ---------------- */
async function renderAudit(el) {
  mount(el, h('div', { class: 'panel' }, h('h2', { text: '操作日志' }), h('div', { class: 'empty', text: '加载中…' })));
  try {
    const { entries } = await api('/api/audit');
    const rows = entries.map((e) => h('tr', {},
      h('td', { class: 'muted', text: fmtTime(e.createdAt) }),
      h('td', { text: e.actorName || '系统' }),
      h('td', { text: actionLabel(e.action) }),
      h('td', { text: e.detail || '' })
    ));
    mount(el, h('div', { class: 'panel' },
      h('h2', { text: '操作日志' }),
      h('p', { class: 'desc', text: '记录每一次初始化、登录、改密码、导入名单等管理操作，最多显示最近 100 条。' }),
      rows.length
        ? h('div', { class: 'table-wrap' }, h('table', {},
            h('thead', {}, h('tr', {}, h('th', { text: '时间' }), h('th', { text: '操作人' }), h('th', { text: '动作' }), h('th', { text: '详情' }))),
            h('tbody', {}, rows)
          ))
        : h('div', { class: 'empty', text: '还没有操作记录。' })
    ));
  } catch (e) {
    toast(e.message || '加载失败', 'err');
  }
}

/* ---------------- 设置 ---------------- */
function renderSettings(el, { me, cls }) {
  const demo = isDemo();
  const cur = h('input', { type: 'password', placeholder: '当前密码', autocomplete: 'current-password' });
  const n1 = h('input', { type: 'password', placeholder: '新密码（至少 8 位）', autocomplete: 'new-password' });
  const n2 = h('input', { type: 'password', placeholder: '再输一次新密码', autocomplete: 'new-password' });
  const btn = h('button', { class: 'btn btn-primary', type: 'button' }, '修改密码');

  btn.addEventListener('click', async () => {
    if (!cur.value || !n1.value) return toast('请填写当前密码和新密码', 'err');
    if (n1.value !== n2.value) return toast('两次输入的新密码不一致', 'err');
    btn.disabled = true;
    try {
      await api('/api/auth/change-password', { method: 'POST', body: { currentPassword: cur.value, newPassword: n1.value } });
      cur.value = ''; n1.value = ''; n2.value = '';
      toast('密码已修改，其他设备已全部退出登录');
    } catch (e) {
      toast(e.message || '修改失败', 'err');
    } finally {
      btn.disabled = false;
    }
  });

  /* -------- 通知设置 -------- */
  const settings = (cls && cls.settings) || {};
  const inGroup = h('input', { type: 'text', value: settings.wechatGroup || '', placeholder: '例如：专硕 4 班班级群', maxlength: '60', disabled: demo });
  const inMail = h('input', { type: 'text', value: settings.notifyEmail || '', placeholder: '你的邮箱，用于接收测试邮件 / 系统提醒（选填）', maxlength: '120', autocomplete: 'off', disabled: demo });
  const saveNotify = h('button', { class: 'btn btn-primary', type: 'button' }, '保存通知设置');
  saveNotify.addEventListener('click', async () => {
    saveNotify.disabled = true;
    try {
      const res = await api('/api/class/settings', {
        method: 'PATCH',
        body: { wechatGroup: inGroup.value.trim(), notifyEmail: inMail.value.trim() },
      });
      cls.settings = res.settings;
      inGroup.value = res.settings.wechatGroup;
      inMail.value = res.settings.notifyEmail;
      toast('通知设置已保存');
    } catch (e) {
      toast(e.message || '保存失败', 'err');
    } finally {
      saveNotify.disabled = false;
    }
  });

  const testMailBtn = h('button', { class: 'btn btn-ghost', type: 'button' }, '发送测试邮件');
  const testMailStatus = h('div', { class: 'hint' });
  let testPoll = null;
  async function refreshTestStatus() {
    try {
      const { jobs } = await api('/api/notify/jobs');
      const j = jobs.find((x) => x.channel === 'email' && x.kind === 'test');
      if (!j) return;
      const label = { queued: '等待本机 WorkBuddy 执行…', sent: '已发送', partial: '部分成功', failed: '发送失败', cancelled: '已取消' }[j.status] || j.status;
      const r = j.receipt || {};
      testMailStatus.textContent = `最近一次测试邮件（${fmtTime(j.createdAt)} → ${j.groupName}）：${label}${r.detail ? ` · ${r.detail}` : ''}`;
      if (testPoll) clearTimeout(testPoll);
      if (j.status === 'queued' && testMailStatus.isConnected) testPoll = setTimeout(refreshTestStatus, 4000);
    } catch { /* 忽略轮询失败 */ }
  }
  testMailBtn.addEventListener('click', async () => {
    if (!inMail.value.trim()) return toast('请先填写通知邮箱', 'err');
    testMailBtn.disabled = true;
    saveNotify.disabled = true;
    try {
      const saved = await api('/api/class/settings', {
        method: 'PATCH',
        body: { wechatGroup: inGroup.value.trim(), notifyEmail: inMail.value.trim() },
      });
      cls.settings = saved.settings;
      inGroup.value = saved.settings.wechatGroup;
      inMail.value = saved.settings.notifyEmail;
      const res = await api('/api/class/test-mail', { method: 'POST', body: {} });
      openModal((body, close) => openJobCreated(body, close, res.job, true));
      refreshTestStatus();
    } catch (e) {
      toast(e.message || '发送测试邮件失败', 'err');
    } finally {
      testMailBtn.disabled = false;
      saveNotify.disabled = false;
    }
  });
  refreshTestStatus();

  mount(el,
    h('div', { class: 'panel' },
      h('h2', { text: '通知设置' }),
      h('p', { class: 'desc', text: '「一键提醒未交」默认用这里的群名和「确认弹窗」里的正文，由本机 WorkBuddy 打开微信电脑版发送；在确认弹窗里把发送渠道切成「邮箱」时，改用 WorkBuddy AI 邮箱发到同学名单里的邮箱（BCC 密送）。群名必须和微信里显示的完全一致，否则 WorkBuddy 会停下来报告找不到群。' }),
      h('div', { class: 'field' },
        h('label', { text: '班级微信群名称（完整群名，含人数前的名字即可；不要填「(36)」）' }),
        inGroup
      ),
      h('div', { class: 'field' },
        h('label', { text: '通知邮箱（接收测试邮件、匿名树洞新来信提醒，选填）' }),
        inMail
      ),
      writable(h('div', { class: 'action-row' }, saveNotify, testMailBtn)),
      demo ? h('div', { class: 'hint', text: '演示模式只读：通知设置不可修改，也不能发送测试邮件。' }) : null,
      testMailStatus,
      h('div', { class: 'hint', text: '「发送测试邮件」会用本机 WorkBuddy 的 AI 邮箱（WorkBuddy AI 邮箱 / Agent Mail）发到上面的通知邮箱；点击后会生成一条测试通知任务并弹出确认弹窗，按弹窗提示让本机 WorkBuddy 执行即可。提醒未交同学时，在「一键提醒未交」弹窗里把发送渠道切成「邮箱」就会逐人发到名单里的同学邮箱（BCC 密送，一封邮件）。需要直连 SMTP 发件账号（发通知、信息确认等）请到「邮件通知 → 发信设置」配置；不配置时这些邮件也会走 WorkBuddy AI 邮箱逐人发送。' })
    ),
    h('div', { class: 'panel' },
      h('h2', { text: '班级信息' }),
      h('p', { class: 'desc', text: '当前版本这里只读展示；修改班级信息、添加多个管理员会在后续版本开放。' }),
      h('dl', { class: 'kv' },
        h('dt', { text: '学校' }), h('dd', { text: cls.school || '—' }),
        h('dt', { text: '学院' }), h('dd', { text: cls.college || '—' }),
        h('dt', { text: '年级' }), h('dd', { text: cls.grade || '—' }),
        h('dt', { text: '班级' }), h('dd', { text: cls.name || '—' }),
        h('dt', { text: '学期' }), h('dd', { text: cls.term || '—' }),
        h('dt', { text: '当前账号' }), h('dd', { text: `${me.displayName}（${me.username}）` })
      )
    ),
    ...writable(h('div', { class: 'panel' },
      h('h2', { text: '修改密码' }),
      h('p', { class: 'desc', text: '修改成功后，这个账号在其他设备上的登录会全部失效，只保留当前设备。' }),
      h('div', { class: 'field' }, cur),
      h('div', { class: 'form-grid' },
        h('div', { class: 'field' }, n1),
        h('div', { class: 'field' }, n2)
      ),
      btn
    ))
  );
}
