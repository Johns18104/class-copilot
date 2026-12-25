import { api } from '../api.js';
import { h, mount, toast, fmtTime } from '../ui.js';
import { renderCollect } from './collect.js';

const TABS = [
  { id: 'overview', label: '总览' },
  { id: 'collect', label: '文档收集' },
  { id: 'board', label: '纸质看板', soon: true },
  { id: 'mail', label: '邮件通知', soon: true },
  { id: 'treehole', label: '匿名树洞', soon: true },
  { id: 'namecheck', label: '名单核查', soon: true },
  { id: 'roster', label: '班级名单' },
  { id: 'audit', label: '操作日志' },
  { id: 'settings', label: '设置' },
];

const SOON_DESC = {
  board: '班委在手机上点选「已交 / 未交」，多人实时协作。',
  mail: '邮件直达同学邮箱，逐人唯一链接确认信息。',
  treehole: '同学匿名提建议，自动通知班长，可选展示班级墙。',
  namecheck: '截图、文本或 Excel 识别人名，对照名单看谁没交。',
};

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
  'notify.create': '发起微信提醒',
  'notify.cancel': '取消通知任务',
  'notify.claim': 'WorkBuddy 拉取通知',
  'notify.receipt': 'WorkBuddy 写回回执',
};

export function normalizeTab(tab) {
  return TABS.some((t) => t.id === tab) ? tab : 'overview';
}

export function viewShell(root, { me, classInfo, tab, sub = '', onLogout }) {
  const cls = classInfo || {};
  const current = TABS.find((t) => t.id === tab) || TABS[0];
  const classLine = [cls.school, cls.college, cls.grade, cls.name].filter(Boolean).join(' · ') || '班级';
  const content = h('div', { class: 'content' });

  const navItems = TABS.map((t) => {
    if (t.soon) {
      return h('span', { class: 'nav-item soon' }, h('span', { text: t.label }), h('span', { class: 'tag', text: '即将上线' }));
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
            h('div', { class: 'me-role', text: `${me.role === 'owner' ? '主管理员' : '管理员'} · ${me.username}` })
          ),
          h('button', { class: 'btn btn-ghost btn-sm', type: 'button', onClick: onLogout }, '退出登录')
        )
      ),
      h('main', { class: 'main' },
        h('header', { class: 'topbar' },
          h('div', { class: 'crumb', text: current.label }),
          h('div', { class: 'topbar-class', text: classLine })
        ),
        content
      )
    )
  );

  if (current.soon) renderSoon(content, current);
  else if (tab === 'collect') renderCollect(content, { cls, sub });
  else if (tab === 'roster') renderRoster(content);
  else if (tab === 'audit') renderAudit(content);
  else if (tab === 'settings') renderSettings(content, { me, cls });
  else renderOverview(content, { me, cls });
}

/* ---------------- 总览 ---------------- */
async function renderOverview(el, { me, cls }) {
  const header = h('div', { class: 'panel hero' },
    h('div', { class: 'hero-title', text: cls.name || '我的班级' }),
    h('div', { class: 'hero-meta', text: [cls.school, cls.college, cls.grade, cls.term].filter(Boolean).join(' · ') || '还没有填写学校、学院等班级信息' }),
    h('div', { class: 'hero-meta', text: `管理员：${me.displayName}（${me.username}）` })
  );

  try {
    const data = await api('/api/overview');
    const stats = h('div', { class: 'stats' },
      statCard(data.stats.rosterCount, '班级名单人数'),
      statCard(data.stats.openTasks || 0, '进行中的收集任务'),
      statCard(data.stats.fileCount || 0, '已收到的文件'),
      statCard(data.stats.auditCount, '操作记录条数')
    );

    const rows = (data.recentAudit || []).map((e) => h('tr', {},
      h('td', { class: 'muted', text: fmtTime(e.createdAt) }),
      h('td', { text: e.actorName || '系统' }),
      h('td', { text: ACTION_LABELS[e.action] || e.action }),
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
      h('h2', { text: '接下来上线的模块' }),
      h('p', { class: 'desc', text: '底座、「文档收集」和「一键提醒（WorkBuddy 发微信）」已经上线；其余业务模块会按里程碑陆续接进来。' }),
      h('div', { class: 'soon-box' }, '纸质看板 · 邮件通知 · 匿名树洞 · 名单核查 · 邮箱通知（WorkBuddy AI 邮箱）')
    );

    mount(el, header, stats, roadmap, recent);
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
        h('div', {}, h('h2', { text: '班级名单' }), h('p', { class: 'desc', text: '后续所有收集、看板、通知模块都共用这份名单。' })),
        countEl
      ),
      listWrap
    ),
    h('div', { class: 'panel' },
      h('h2', { text: '继续导入名单' }),
      h('p', { class: 'desc', text: '每行一人：学号 姓名 邮箱 手机（邮箱、手机、学号都可以省略）；重复的人会自动跳过。' }),
      textarea,
      h('div', { class: 'row row-between' }, msgEl, btn)
    )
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
      h('td', { text: ACTION_LABELS[e.action] || e.action }),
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
  const inGroup = h('input', { type: 'text', value: settings.wechatGroup || '', placeholder: '例如：专硕 4 班班级群', maxlength: '60' });
  const inMail = h('input', { type: 'text', value: settings.notifyEmail || '', placeholder: '留空则只在应用内提醒（选填）', maxlength: '120', autocomplete: 'off' });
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

  mount(el,
    h('div', { class: 'panel' },
      h('h2', { text: '通知设置' }),
      h('p', { class: 'desc', text: '「一键提醒未交」会用这里的群名和「确认弹窗」里的正文，由本机 WorkBuddy 打开微信电脑版发送。群名必须和微信里显示的完全一致，否则 WorkBuddy 会停下来报告找不到群。' }),
      h('div', { class: 'field' },
        h('label', { text: '班级微信群名称（完整群名，含人数前的名字即可；不要填「(36)」）' }),
        inGroup
      ),
      h('div', { class: 'field' },
        h('label', { text: '班长通知邮箱（后续邮箱通知、树洞提醒用，选填）' }),
        inMail
      ),
      saveNotify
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
    h('div', { class: 'panel' },
      h('h2', { text: '修改密码' }),
      h('p', { class: 'desc', text: '修改成功后，这个账号在其他设备上的登录会全部失效，只保留当前设备。' }),
      h('div', { class: 'field' }, cur),
      h('div', { class: 'form-grid' },
        h('div', { class: 'field' }, n1),
        h('div', { class: 'field' }, n2)
      ),
      btn
    )
  );
}

/* ---------------- 即将上线 ---------------- */
function renderSoon(el, tab) {
  mount(el, h('div', { class: 'panel' },
    h('h2', { text: tab.label }),
    h('p', { class: 'desc', text: SOON_DESC[tab.id] || '' }),
    h('div', { class: 'soon-box' }, `「${tab.label}」还没上线，会在后续里程碑接进来。`)
  ));
}
