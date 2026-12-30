import { api } from '../api.js';
import { h, mount, toast, fmtTime, openModal, isDemo, writable, ownerOnly, isOwnerStaff } from '../ui.js';
import { openJobCreated } from '../notify-ui.js';
import { renderCollect } from './collect.js';
import { renderMaterial } from './material.js';
import { renderMail } from './mail.js';
import { renderTreehole } from './treehole.js';
import { renderNamecheck } from './namecheck.js';
import { renderDrafts } from './drafts.js';
import { renderRoster, mountGlobalSearch } from './roster.js';
import { renderClasses } from './classes.js';

const TABS = [
  { id: 'overview', label: '总览' },
  { id: 'drafts', label: '待确认' },
  { id: 'collect', label: '文档收集' },
  { id: 'material', label: '纸质材料收发统计' },
  { id: 'mail', label: '邮件通知' },
  { id: 'treehole', label: '匿名树洞' },
  { id: 'namecheck', label: '名单核查' },
  { id: 'roster', label: '班级名单' },
  { id: 'classes', label: '班级与账号' },
  { id: 'audit', label: '操作日志' },
  { id: 'settings', label: '设置' },
];

const ACTION_LABELS = {
  'setup.initialise': '初始化系统',
  'auth.login': '登录',
  'password.change': '修改密码',
  'roster.import': '导入名单',
  'roster.import.undo': '撤销名单导入',
  'roster.update': '修改名单成员',
  'roster.field.set': '调整名单字段',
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
  'auth.switchClass': '切换班级',
  'class.create': '新建班级',
  'class.update': '修改班级信息',
  'class.archive': '归档 / 恢复班级',
  'class.split': '按年级名单自动分班',
  'account.create': '新建账号',
  'account.update': '修改账号 / 权限',
  'account.resetPassword': '重置账号密码',
  'account.delete': '删除 / 移出账号',
  'account.addMember': '把已有账号加入班级',
  'account.removeMember': '把账号移出班级',
};

/** 审计动作名 → 中文；agent.<工具名> 统一显示为智能体工具调用 */
function actionLabel(action) {
  if (ACTION_LABELS[action]) return ACTION_LABELS[action];
  if (typeof action === 'string' && action.startsWith('agent.')) return `智能体工具调用（${action.slice(6)}）`;
  return action;
}

/** 当前账号可访问的页面：超管全部；班委按角色 / 权限过滤（后端接口另有一层 403 兜底） */
export function tabAllowed(id, me) {
  if (!me || me.role === 'owner') return true;
  const p = me.permissions || {};
  if (id === 'overview' || id === 'settings') return true;
  if (id === 'drafts') return !!p.draft;
  if (id === 'collect') return !!p.collect;
  if (id === 'material') return !!p.material;
  if (id === 'mail') return !!p.mail;
  if (id === 'treehole') return !!p.treehole;
  if (id === 'namecheck') return !!p.namecheck;
  if (id === 'roster') return !!p.roster;
  return false; // audit / classes 仅超管
}

export function normalizeTab(tab, me) {
  return TABS.some((t) => t.id === tab) && tabAllowed(tab, me) ? tab : 'overview';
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
  const navItems = TABS.filter((t) => tabAllowed(t.id, me) && !(demo && (t.id === 'classes' || t.id === 'audit'))).map((t) => {
    if (t.id === 'treehole') {
      return h('a', { class: t.id === tab ? 'nav-item active' : 'nav-item', href: `#/${t.id}` }, h('span', { text: t.label }), treeholeBadge);
    }
    if (t.id === 'drafts') {
      draftNav = h('a', { class: (t.id === tab ? 'nav-item active' : 'nav-item') + (t.id === tab ? '' : ' hidden'), href: `#/${t.id}` }, h('span', { text: t.label }), draftBadge);
      return draftNav;
    }
    return h('a', { class: t.id === tab ? 'nav-item active' : 'nav-item', href: `#/${t.id}` }, t.label);
  });

  // 侧栏班级切换器：账号可管理多个未归档班级时显示（切换后刷新页面进入新班级的工作台）
  const activeClasses = (me.classes || []).filter((c) => !c.archived);
  let classSwitcher = null;
  if (!demo && activeClasses.length > 1) {
    const sel = h('select', { class: 'class-switch', 'aria-label': '切换班级' },
      activeClasses.map((c) => h('option', { value: String(c.id), selected: c.id === me.classId, text: `${c.name}（${c.role === 'owner' ? '超管' : '班委'}）` })));
    sel.addEventListener('change', async () => {
      const classId = Number(sel.value);
      try {
        await api('/api/auth/switch-class', { method: 'POST', body: { classId } });
        window.location.reload();
      } catch (e) {
        toast(e.message || '切换班级失败', 'err');
        sel.value = String(me.classId);
      }
    });
    classSwitcher = h('div', { class: 'class-switch-wrap' }, sel);
  }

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
        classSwitcher,
        h('nav', { class: 'nav' }, navItems),
        h('div', { class: 'side-foot' },
          h('div', {},
            h('div', { class: 'me-name', text: me.displayName }),
            h('div', { class: 'me-role', text: demo ? '演示账号 · 只读浏览' : `${me.role === 'owner' ? '超管（班长 / 辅导员）' : '班委（普通管理员）'} · ${me.username}` })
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
          h('div', { class: 'topbar-left' },
            h('div', { class: 'crumb', text: current.label }),
            h('div', { class: 'topbar-class', text: classLine })
          ),
          h('div', { class: 'gs-host' })
        ),
        content
      )
    )
  );

  if (tabAllowed('roster', me) && (me.role === 'owner' || (me.permissions && me.permissions.lookup))) mountGlobalSearch(root.querySelector('.gs-host'));

  if (tab === 'drafts') renderDrafts(content, { me });
  else if (tab === 'collect') renderCollect(content, { cls, sub });
  else if (tab === 'material') {
    if (isOwnerStaff()) renderMaterial(content, { cls, sub });
    else renderMaterialReadonly(content, { cls });
  }
  else if (tab === 'mail') renderMail(content, { cls });
  else if (tab === 'treehole') renderTreehole(content, { cls });
  else if (tab === 'namecheck') renderNamecheck(content, { cls });
  else if (tab === 'roster') renderRoster(content, { cls });
  else if (tab === 'classes') renderClasses(content, { me, cls });
  else if (tab === 'audit') renderAudit(content);
  else if (tab === 'settings') renderSettings(content, { me, cls });
  else renderOverview(content, { me, cls });

  if (me.role === 'owner' || (me.permissions && me.permissions.treehole)) refreshTreeholeBadge(treeholeBadge);
  refreshDraftBadge(draftNav, draftBadge);
}

/** 班委（普通管理员）的纸质材料页：只读看任务与进度，点选标记去任务专属班委端 */
async function renderMaterialReadonly(el, { cls }) {
  mount(el, h('div', { class: 'panel' }, h('div', { class: 'empty', text: '加载中…' })));
  try {
    const d = await api('/api/material/panel');
    const tasks = d.tasks || [];
    const boardHref = `#/m/${cls.publicId || ''}`;
    mount(el, h('div', { class: 'panel' },
      h('div', { class: 'row row-between' },
        h('div', {},
          h('h2', { text: '纸质材料收发统计' }),
          h('p', { class: 'desc', text: '班委账号：可查看各任务进度；点选标记（谁已交 / 未交、连续标记）请打开班委端看板，把链接发到班委群即可免登录使用。' })),
        h('a', { class: 'btn btn-primary btn-sm', href: boardHref, target: '_blank' }, '打开班委端看板')),
      tasks.length
        ? h('div', { class: 'table-wrap' }, h('table', {},
            h('thead', {}, h('tr', {}, h('th', { text: '任务' }), h('th', { text: '类型' }), h('th', { text: '状态' }), h('th', { text: '进度' }))),
            h('tbody', {}, tasks.map((t) => h('tr', {},
              h('td', { text: t.title }),
              h('td', { text: t.typeLabel }),
              h('td', { text: t.state === 'open' ? '进行中' : (t.state === 'closed' ? '已关闭' : t.state) }),
              h('td', { text: `${t.marked || 0} / ${t.rosterN || 0}` }))))))
        : h('div', { class: 'empty', text: '还没有纸质材料任务。' })));
  } catch (e) {
    mount(el, h('div', { class: 'panel' }, h('div', { class: 'empty', text: e.message || '加载失败' })));
  }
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
    h('div', { class: 'hero-meta', text: `${me.role === 'owner' ? '超管' : '班委'}：${me.displayName}（${me.username}）` + (me.role === 'owner' ? '' : ' · 仅显示与权限对应的数据与入口') })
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

  const owner = isOwnerStaff();
  mount(el,
    ...(owner ? [h('div', { class: 'panel' },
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
    )] : []),
    h('div', { class: 'panel' },
      h('h2', { text: '班级信息' }),
      h('p', { class: 'desc', text: owner
        ? '修改班级信息、新建 / 切换 / 归档班级、管理班委账号请到「班级与账号」。'
        : '当前是班委账号：班级信息只读；通知设置、发信配置、名单修改与账号管理由超管负责。' }),
      h('dl', { class: 'kv' },
        h('dt', { text: '学校' }), h('dd', { text: cls.school || '—' }),
        h('dt', { text: '学院' }), h('dd', { text: cls.college || '—' }),
        h('dt', { text: '年级' }), h('dd', { text: cls.grade || '—' }),
        h('dt', { text: '班级' }), h('dd', { text: cls.name || '—' }),
        h('dt', { text: '学期' }), h('dd', { text: cls.term || '—' }),
        h('dt', { text: '当前账号' }), h('dd', { text: `${me.displayName}（${me.username}）· ${me.role === 'owner' ? '超管' : '班委'}` }),
        owner ? null : h('dt', { text: '我的权限' }),
        owner ? null : h('dd', { text: Object.entries(me.permissions || {}).filter(([, v]) => v).length ? '按超管授权显示对应模块（见左侧菜单）' : '暂无业务权限' })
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
