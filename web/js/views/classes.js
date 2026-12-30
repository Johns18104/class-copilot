/**
 * 「班级与账号」页（#/classes，仅超管可见）
 * - 班级管理：新建班级（空班 / 粘贴名单）、按年级名单「班级」列自动分班、编辑信息、设为默认、归档 / 恢复；
 * - 账号管理（当前班级）：新建班委 / 超管账号（一次性初始密码，首次登录强制改密）、逐项权限开关、
 *   重置密码、停用 / 恢复、删除、把已有账号加入本班 / 移出本班。
 */
import { api } from '../api.js';
import { h, mount, toast, fmtTime, openModal, copyText, isDemo } from '../ui.js';

const PERM_ORDER = ['material', 'collect', 'collectFiles', 'namecheck', 'roster', 'lookup', 'draft', 'treehole', 'feedback', 'mail'];

function roleBadge(role) {
  return h('span', { class: role === 'owner' ? 'badge badge-brand' : 'badge', text: role === 'owner' ? '超管' : '班委' });
}

function oneTimePasswordModal({ username, displayName, password, note, onClose }) {
  const pwdBox = h('div', { class: 'pwd-box', text: password });
  openModal((body, close) => {
    mount(body,
      h('h2', { text: '一次性初始密码' }),
      h('p', { class: 'desc', text: `账号 ${username}（${displayName}）的初始密码如下。${note || '只显示这一次，请现在复制并转交给本人。'}` }),
      pwdBox,
      h('div', { class: 'action-row' },
        h('button', { class: 'btn btn-primary', type: 'button', onClick: async () => {
          const ok = await copyText(password);
          toast(ok ? '已复制密码' : '复制失败，请手动选中复制', ok ? 'ok' : 'err');
        } }, '复制密码'),
        h('button', { class: 'btn', type: 'button', onClick: () => { close(); if (onClose) onClose(); } }, '我已记下')
      ),
      h('p', { class: 'hint', text: '对方首次登录后必须修改密码；忘记密码时你再点「重置密码」生成新的即可（旧密码立刻失效）。' })
    );
  });
}

/* ===================== 新建班级 ===================== */
function newClassModal(onDone) {
  const name = h('input', { type: 'text', placeholder: '例如：软件工程 2 班', maxlength: '60' });
  const school = h('input', { type: 'text', placeholder: '学校（选填，默认沿用当前班级）', maxlength: '80' });
  const college = h('input', { type: 'text', placeholder: '学院（选填）', maxlength: '80' });
  const grade = h('input', { type: 'text', placeholder: '年级（选填，如 2026级）', maxlength: '40' });
  const term = h('input', { type: 'text', placeholder: '学期（选填）', maxlength: '40' });
  const rosterText = h('textarea', { class: 'roster-import-text', placeholder: '（选填）粘贴班级名单，每行一位同学：学号 姓名 邮箱 手机（空格分隔，顺序不限，邮箱手机可省略）', rows: '5' });
  const err = h('div', { class: 'err hidden' });
  const btn = h('button', { class: 'btn btn-primary', type: 'button' }, '创建并进入新班级');
  btn.addEventListener('click', async () => {
    err.classList.add('hidden');
    if (!name.value.trim()) { err.textContent = '请填写班级名称'; err.classList.remove('hidden'); return; }
    btn.disabled = true;
    try {
      const res = await api('/api/classes', {
        method: 'POST',
        body: { name: name.value.trim(), school: school.value.trim(), college: college.value.trim(), grade: grade.value.trim(), term: term.value.trim(), rosterText: rosterText.value, switch: true },
      });
      toast(res.roster?.added ? `已创建班级并导入 ${res.roster.added} 人` : '已创建班级');
      closeFn();
      onDone();
    } catch (e) {
      err.textContent = e.message || '创建失败';
      err.classList.remove('hidden');
    } finally { btn.disabled = false; }
  });
  let closeFn = () => {};
  const m = openModal((body, close) => {
    closeFn = close;
    mount(body,
      h('h2', { text: '新建班级' }),
      h('p', { class: 'desc', text: '新建后你会是这个班的超管，并自动切换到新班级。不想一个个建？可以关闭这里，改用「按年级名单自动分班」。' }),
      err,
      h('div', { class: 'field' }, h('label', { text: '班级名称 *' }), name),
      h('div', { class: 'form-grid' },
        h('div', { class: 'field' }, h('label', { text: '学校' }), school),
        h('div', { class: 'field' }, h('label', { text: '学院' }), college)),
      h('div', { class: 'form-grid' },
        h('div', { class: 'field' }, h('label', { text: '年级' }), grade),
        h('div', { class: 'field' }, h('label', { text: '学期' }), term)),
      h('div', { class: 'field' }, h('label', { text: '班级名单（选填）' }), rosterText),
      h('div', { class: 'action-row' },
        btn,
        h('button', { class: 'btn', type: 'button', onClick: () => close() }, '取消'))
    );
  });
  void m;
}

/* ===================== 按年级名单自动分班 ===================== */
function splitModal(onDone) {
  const text = h('textarea', { class: 'roster-import-text', placeholder: '粘贴年级 / 学院名单（从 Excel 直接复制或 CSV）：第一行要有表头，至少包含「姓名」和「班级」列，可选「学号、邮箱、手机」', rows: '8' });
  const info = h('div', { class: 'muted' });
  const previewHost = h('div', {});
  const err = h('div', { class: 'err hidden' });
  const previewBtn = h('button', { class: 'btn', type: 'button' }, '读取并预览分班');
  const createBtn = h('button', { class: 'btn btn-primary', type: 'button', disabled: true }, '确认建班');
  let groups = [];

  previewBtn.addEventListener('click', async () => {
    err.classList.add('hidden');
    previewHost.textContent = '';
    createBtn.disabled = true;
    previewBtn.disabled = true;
    try {
      const res = await api('/api/classes/split-preview', { method: 'POST', body: { text: text.value } });
      groups = res.groups || [];
      if (!groups.length) { info.textContent = '没有识别到任何班级'; return; }
      const total = groups.reduce((n, g) => n + g.count, 0);
      info.textContent = `识别到 ${groups.length} 个班级、${total} 位同学` + (res.skippedCount ? `；${res.skippedCount} 行缺少姓名或班级被跳过（不会导入）` : '');
      mount(previewHost,
        h('div', { class: 'table-wrap' }, h('table', {},
          h('thead', {}, h('tr', {}, h('th', { text: '班级（新建）' }), h('th', { text: '人数' }), h('th', { text: '前几位同学' }))),
          h('tbody', {}, groups.map((g) => h('tr', {},
            h('td', { text: g.name }),
            h('td', { text: String(g.count) }),
            h('td', { class: 'muted', text: g.previewNames.join('、') + (g.count > g.previewNames.length ? ' …' : '') })))))));
      const skipped = res.skipped || [];
      if (skipped.length) {
        previewHost.appendChild(h('div', { class: 'hint', text: '被跳过的行：' + skipped.slice(0, 5).map((s) => `第 ${s.line} 行（${s.reason}）`).join('；') + (res.skippedCount > 5 ? ` … 共 ${res.skippedCount} 行` : '') }));
      }
      createBtn.disabled = groups.length === 0;
    } catch (e) {
      err.textContent = e.message || '解析失败';
      err.classList.remove('hidden');
    } finally { previewBtn.disabled = false; }
  });

  createBtn.addEventListener('click', async () => {
    if (!groups.length) return;
    if (!confirm(`将新建 ${groups.length} 个班级并导入每位同学的姓名 / 学号 / 邮箱 / 手机（学校 / 学院 / 年级沿用当前班级）。继续？`)) return;
    createBtn.disabled = true;
    try {
      const res = await api('/api/classes/split', { method: 'POST', body: { text: text.value } });
      toast(`已新建 ${res.created.length} 个班级，共导入 ${res.created.reduce((n, c) => n + c.added, 0)} 人`);
      closeFn();
      onDone();
    } catch (e) {
      err.textContent = e.message || '建班失败';
      err.classList.remove('hidden');
      createBtn.disabled = false;
    }
  });

  let closeFn = () => {};
  openModal((body, close) => {
    closeFn = close;
    mount(body,
      h('h2', { text: '按年级 / 学院名单自动分班' }),
      h('p', { class: 'desc', text: '粘贴年级或学院的大名单，系统按「班级」列自动拆成多个班并导入名单（姓名、学号、邮箱、手机）；先预览每个班人数，确认后一次性建班。' }),
      err,
      h('div', { class: 'field' }, text),
      h('div', { class: 'action-row' }, previewBtn, createBtn, h('button', { class: 'btn', type: 'button', onClick: () => close() }, '取消')),
      info,
      previewHost
    );
  });
}

/* ===================== 新建 / 编辑账号 ===================== */
function accountModal({ account, permLabels, adminDefaults, onDone }) {
  const isNew = !account;
  const username = h('input', { type: 'text', placeholder: '以字母开头，3–32 位（字母、数字、点、下划线、连字符）', maxlength: '32', value: isNew ? '' : account.username });
  const displayName = h('input', { type: 'text', placeholder: '显示名（如：李班委）', maxlength: '32', value: isNew ? '' : account.displayName });
  const roleSel = h('select', {},
    h('option', { value: 'admin', text: '班委（普通管理员）', selected: isNew || account.role !== 'owner' }),
    h('option', { value: 'owner', text: '超管（班长 / 辅导员）', selected: !isNew && account.role === 'owner' }));
  const pwd = h('input', { type: 'text', placeholder: '留空则自动生成一次性初始密码', maxlength: '64', autocomplete: 'off' });
  const pwdField = h('div', { class: 'field' }, h('label', { text: '初始密码（选填）' }), pwd);
  const permBox = h('div', { class: 'perm-grid' });
  const curPerms = isNew ? { ...adminDefaults } : { ...account.permissions };
  const permInputs = {};
  for (const key of PERM_ORDER) {
    const cb = h('input', { type: 'checkbox', checked: !!curPerms[key] });
    permInputs[key] = cb;
    permBox.appendChild(h('label', { class: 'perm-item', title: key === 'collectFiles' ? '默认关闭：收集的原文件可能含隐私' : '' }, cb, h('span', { text: permLabels[key] || key })));
  }
  const permWrap = h('div', { class: 'field' }, h('label', { text: '班委权限（逐项开关；超管恒为全部权限）' }), permBox,
    h('div', { class: 'hint', text: '默认关闭的敏感权限：下载收集原文件、匿名树洞、信息确认、邮件记录与发信设置。班委新建 / 修改任务、改名单、发信、看日志、管账号始终只有超管能做。' }));
  const syncRole = () => {
    const owner = roleSel.value === 'owner';
    permWrap.classList.toggle('hidden', owner);
    pwdField.classList.toggle('hidden', !isNew);
  };
  roleSel.addEventListener('change', syncRole);
  syncRole();

  const err = h('div', { class: 'err hidden' });
  const saveBtn = h('button', { class: 'btn btn-primary', type: 'button' }, isNew ? '创建账号' : '保存修改');
  saveBtn.addEventListener('click', async () => {
    err.classList.add('hidden');
    if (!username.value.trim() || !displayName.value.trim()) { err.textContent = '请填写账号和显示名'; err.classList.remove('hidden'); return; }
    saveBtn.disabled = true;
    try {
      if (isNew) {
        const permissions = {};
        for (const key of PERM_ORDER) permissions[key] = permInputs[key].checked;
        const res = await api('/api/accounts', {
          method: 'POST',
          body: { username: username.value.trim(), displayName: displayName.value.trim(), role: roleSel.value, password: pwd.value.trim() || undefined, permissions: roleSel.value === 'admin' ? permissions : undefined },
        });
        closeFn();
        if (res.initialPassword) {
          // 先显示一次性密码，等超管点「我已记下」再刷新页面（否则刷新会立刻关掉密码弹窗）
          oneTimePasswordModal({ username: res.account.username, displayName: res.account.displayName, password: res.initialPassword, note: res.note, onClose: () => onDone() });
        } else {
          onDone();
        }
      } else {
        const body = { username: username.value.trim(), displayName: displayName.value.trim(), role: roleSel.value };
        if (roleSel.value === 'admin') {
          body.permissions = {};
          for (const key of PERM_ORDER) body.permissions[key] = permInputs[key].checked;
        }
        await api(`/api/accounts/${account.userId}`, { method: 'PATCH', body });
        toast('已保存');
        closeFn();
        onDone();
      }
    } catch (e) {
      err.textContent = e.message || '保存失败';
      err.classList.remove('hidden');
    } finally { saveBtn.disabled = false; }
  });

  let closeFn = () => {};
  openModal((body, close) => {
    closeFn = close;
    mount(body,
      h('h2', { text: isNew ? '新建账号' : `编辑账号：${account.username}` }),
      h('p', { class: 'desc', text: isNew
        ? '新账号首次登录时必须修改初始密码；初始密码只显示一次。'
        : '可以改账号名（仅超管可改）、显示名、角色与班委权限。重置密码请用列表里的「重置密码」。' }),
      err,
      h('div', { class: 'form-grid' },
        h('div', { class: 'field' }, h('label', { text: '账号 *' }), username),
        h('div', { class: 'field' }, h('label', { text: '显示名 *' }), displayName)),
      h('div', { class: 'field' }, h('label', { text: '角色' }), roleSel),
      pwdField,
      permWrap,
      h('div', { class: 'action-row' },
        saveBtn,
        h('button', { class: 'btn', type: 'button', onClick: () => close() }, '取消'))
    );
  });
}

/* ===================== 把已有账号加入本班 ===================== */
function addMemberModal(className, onDone) {
  const username = h('input', { type: 'text', placeholder: '已有账号的用户名', maxlength: '32' });
  const roleSel = h('select', {}, h('option', { value: 'admin', text: '班委（普通管理员）' }), h('option', { value: 'owner', text: '超管（班长 / 辅导员）' }));
  const err = h('div', { class: 'err hidden' });
  const btn = h('button', { class: 'btn btn-primary', type: 'button' }, '加入本班');
  btn.addEventListener('click', async () => {
    err.classList.add('hidden');
    btn.disabled = true;
    try {
      await api(`/api/classes/${curClassId}/members`, { method: 'POST', body: { username: username.value.trim(), role: roleSel.value } });
      toast('已加入本班');
      closeFn();
      onDone();
    } catch (e) {
      err.textContent = e.message || '操作失败';
      err.classList.remove('hidden');
    } finally { btn.disabled = false; }
  });
  let closeFn = () => {};
  openModal((body, close) => {
    closeFn = close;
    mount(body,
      h('h2', { text: '把已有账号加入本班' }),
      h('p', { class: 'desc', text: `适用于辅导员一个人管多个班：把已经存在的账号加入「${className}」。全新账号请用「新建账号」。` }),
      err,
      h('div', { class: 'field' }, h('label', { text: '已有账号的用户名' }), username),
      h('div', { class: 'field' }, h('label', { text: '在本班的角色' }), roleSel),
      h('div', { class: 'action-row' },
        btn,
        h('button', { class: 'btn', type: 'button', onClick: () => close() }, '取消'))
    );
  });
}

let curClassId = 0;

export async function renderClasses(el, { me, cls }) {
  curClassId = (cls && cls.id) || (me && me.classId) || 0;
  if (isDemo()) {
    mount(el, h('div', { class: 'panel' }, h('h2', { text: '班级与账号' }), h('div', { class: 'empty', text: '演示模式只读：这里可以新建 / 切换多个班级、管理班委账号与权限开关，演示站不开放。' })));
    return;
  }
  mount(el, h('div', { class: 'panel' }, h('div', { class: 'empty', text: '加载中…' })));
  let data;
  try {
    const [c, a] = await Promise.all([api('/api/classes'), api('/api/accounts')]);
    data = { classes: c.classes || [], accounts: a.accounts || [], permLabels: a.permLabels || {}, adminDefaults: a.adminDefaults || {} };
  } catch (e) {
    mount(el, h('div', { class: 'panel' }, h('div', { class: 'empty', text: e.message || '加载失败（仅超管可访问）' })));
    return;
  }
  const reload = () => { window.location.reload(); };

  /* -------- 班级管理 -------- */
  const classRows = data.classes.map((c) => {
    const marks = [];
    if (c.isCurrent) marks.push(h('span', { class: 'badge badge-ok', text: '当前' }));
    if (c.isDefault) marks.push(h('span', { class: 'badge', text: '默认班' }));
    if (c.archived) marks.push(h('span', { class: 'badge', text: '已归档' }));
    const ops = [h('span', { class: 'muted' }, roleBadge(c.role), ' '), ...marks];
    const btns = [];
    if (!c.isCurrent && !c.archived) {
      btns.push(h('button', { class: 'btn btn-primary btn-sm', type: 'button', text: '切换过去', onClick: async () => {
        try { await api('/api/auth/switch-class', { method: 'POST', body: { classId: c.id } }); reload(); } catch (e) { toast(e.message || '切换失败', 'err'); }
      } }));
    }
    if (!c.isDefault && !c.archived) {
      btns.push(h('button', { class: 'btn btn-ghost btn-sm', type: 'button', text: '设为默认', onClick: async () => {
        try { await api(`/api/classes/${c.id}/default`, { method: 'POST', body: {} }); toast('已设为默认班级，下次登录默认进入'); reload(); } catch (e) { toast(e.message || '操作失败', 'err'); }
      } }));
    }
    btns.push(h('button', { class: 'btn btn-ghost btn-sm', type: 'button', text: '编辑信息', onClick: () => editClassModal(c, reload) }));
    if (!c.archived) {
      btns.push(h('button', { class: 'btn btn-ghost btn-sm', type: 'button', text: '归档', onClick: async () => {
        if (!confirm(`归档班级「${c.name}」？归档后不出现在班级切换器里，数据保留，可随时恢复。`)) return;
        try { await api(`/api/classes/${c.id}`, { method: 'PATCH', body: { archived: true } }); toast('已归档'); reload(); } catch (e) { toast(e.message || '归档失败', 'err'); }
      } }));
    } else {
      btns.push(h('button', { class: 'btn btn-ghost btn-sm', type: 'button', text: '恢复', onClick: async () => {
        try { await api(`/api/classes/${c.id}`, { method: 'PATCH', body: { archived: false } }); toast('已恢复'); reload(); } catch (e) { toast(e.message || '恢复失败', 'err'); }
      } }));
    }
    return h('tr', {},
      h('td', {}, h('strong', { text: c.name })),
      h('td', { class: 'muted', text: [c.school, c.college, c.grade].filter(Boolean).join(' · ') || '—' }),
      h('td', { text: `${c.rosterCount} 人 · ${c.memberCount} 个账号` }),
      h('td', { class: 'role-cell' }, ...ops),
      h('td', { class: 'roster-ops' }, ...btns));
  });

  const classPanel = h('div', { class: 'panel' },
    h('div', { class: 'row row-between' },
      h('div', {}, h('h2', { text: '班级管理' }),
        h('p', { class: 'desc', text: '一个账号可以管理多个班（辅导员 / 班长）：左上角可以切换当前班级；新建班级后可粘贴名单，或把年级大名单按「班级」列自动分班。' })),
      h('div', { class: 'row' },
        h('button', { class: 'btn btn-sm', type: 'button', text: '按年级名单自动分班', onClick: () => splitModal(reload) }),
        h('button', { class: 'btn btn-primary btn-sm', type: 'button', text: '新建班级', onClick: () => newClassModal(reload) }))),
    h('div', { class: 'table-wrap' }, h('table', {},
      h('thead', {}, h('tr', {}, h('th', { text: '班级' }), h('th', { text: '学校 / 学院 / 年级' }), h('th', { text: '规模' }), h('th', { text: '我的角色' }), h('th', { text: '操作' }))),
      h('tbody', {}, classRows))));

  /* -------- 账号管理 -------- */
  const permSummary = (a) => {
    if (a.role === 'owner') return '全部权限';
    const on = PERM_ORDER.filter((k) => a.permissions && a.permissions[k]);
    if (!on.length) return '无业务权限';
    return `${on.length} 项：` + on.slice(0, 4).map((k) => (data.permLabels[k] || k).split('（')[0]).join('、') + (on.length > 4 ? ' …' : '');
  };

  const accountRows = data.accounts.map((a) => {
    const status = [];
    status.push(h('span', { class: a.disabled ? 'badge' : 'badge badge-ok', text: a.disabled ? '已停用' : '正常' }));
    if (a.mustChangePassword) status.push(h('span', { class: 'badge', text: '待首次改密' }));
    const btns = [];
    btns.push(h('button', { class: 'btn btn-ghost btn-sm', type: 'button', text: '编辑 / 权限', onClick: () => accountModal({ account: a, permLabels: data.permLabels, adminDefaults: data.adminDefaults, onDone: reload }) }));
    if (!a.isSelf) {
      btns.push(h('button', { class: 'btn btn-ghost btn-sm', type: 'button', text: '重置密码', onClick: async () => {
        if (!confirm(`重置「${a.displayName}（${a.username}）」的密码？旧密码立刻失效，对方所有已登录设备都会退出。`)) return;
        try {
          const res = await api(`/api/accounts/${a.userId}/reset-password`, { method: 'POST', body: {} });
          oneTimePasswordModal({ username: a.username, displayName: a.displayName, password: res.initialPassword, note: res.note, onClose: reload });
        } catch (e) { toast(e.message || '重置失败', 'err'); }
      } }));
      btns.push(h('button', { class: 'btn btn-ghost btn-sm', type: 'button', text: a.disabled ? '恢复' : '停用', onClick: async () => {
        if (!a.disabled && !confirm(`停用账号「${a.username}」？停用后无法登录，可随时恢复。`)) return;
        try { await api(`/api/accounts/${a.userId}`, { method: 'PATCH', body: { disabled: !a.disabled } }); toast(a.disabled ? '已恢复' : '已停用'); reload(); } catch (e) { toast(e.message || '操作失败', 'err'); }
      } }));
      if ((a.memberships || []).length > 1) {
        btns.push(h('button', { class: 'btn btn-ghost btn-sm', type: 'button', text: '移出本班', onClick: async () => {
          if (!confirm(`把「${a.username}」移出班级「${cls.name}」？他仍可管理其他班级。`)) return;
          try { await api(`/api/classes/${curClassId}/members/${a.userId}`, { method: 'DELETE' }); toast('已移出本班'); reload(); } catch (e) { toast(e.message || '操作失败', 'err'); }
        } }));
      }
      btns.push(h('button', { class: 'btn btn-danger-ghost btn-sm', type: 'button', text: '删除', onClick: async () => {
        const extra = (a.memberships || []).length > 1 ? '（该账号还管理其他班级，只会移出本班）' : '（账号与登录会话一并删除，无法恢复）';
        if (!confirm(`删除账号「${a.displayName}（${a.username}）」？${extra}`)) return;
        try { await api(`/api/accounts/${a.userId}`, { method: 'DELETE' }); toast('已删除'); reload(); } catch (e) { toast(e.message || '删除失败', 'err'); }
      } }));
    }
    const members = (a.memberships || []).map((m) => m.name).join('、');
    return h('tr', {},
      h('td', {}, h('strong', { text: a.displayName }), h('div', { class: 'muted', text: a.username + (a.isSelf ? '（我）' : '') })),
      h('td', {}, roleBadge(a.role)),
      h('td', { class: 'muted', text: permSummary(a) }),
      h('td', { class: 'muted', text: members + (a.isDefaultClass ? '（默认）' : '') }),
      h('td', {}, ...status),
      h('td', { class: 'muted', text: a.lastLoginAt ? fmtTime(a.lastLoginAt) : '从未登录' }),
      h('td', { class: 'roster-ops' }, ...btns));
  });

  const accountPanel = h('div', { class: 'panel' },
    h('div', { class: 'row row-between' },
      h('div', {}, h('h2', { text: `账号管理（${cls.name || '当前班级'}）` }),
        h('p', { class: 'desc', text: '班委（普通管理员）账号由你创建并逐项开关权限：默认可以看文档收集进度、纸质材料进度、名单核查、名单（只读）与快捷检索，以及生成通知 / 催办草稿（需你批准才发送）；树洞、信息确认、发信设置、日志、改名单、管账号默认仅超管可用。' })),
      h('div', { class: 'row' },
        h('button', { class: 'btn btn-sm', type: 'button', text: '把已有账号加入本班', onClick: () => addMemberModal(cls.name || '当前班级', reload) }),
        h('button', { class: 'btn btn-primary btn-sm', type: 'button', text: '新建账号', onClick: () => accountModal({ account: null, permLabels: data.permLabels, adminDefaults: data.adminDefaults, onDone: reload }) }))),
    h('div', { class: 'table-wrap' }, h('table', {},
      h('thead', {}, h('tr', {}, h('th', { text: '账号 / 姓名' }), h('th', { text: '角色' }), h('th', { text: '权限' }), h('th', { text: '可管理的班级' }), h('th', { text: '状态' }), h('th', { text: '最近登录' }), h('th', { text: '操作' }))),
      h('tbody', {}, accountRows))));

  mount(el, classPanel, accountPanel);
}

function editClassModal(c, onDone) {
  const name = h('input', { type: 'text', value: c.name, maxlength: '60' });
  const school = h('input', { type: 'text', value: c.school || '', maxlength: '80' });
  const college = h('input', { type: 'text', value: c.college || '', maxlength: '80' });
  const grade = h('input', { type: 'text', value: c.grade || '', maxlength: '40' });
  const term = h('input', { type: 'text', value: c.term || '', maxlength: '40' });
  const err = h('div', { class: 'err hidden' });
  const btn = h('button', { class: 'btn btn-primary', type: 'button' }, '保存');
  btn.addEventListener('click', async () => {
    err.classList.add('hidden');
    if (!name.value.trim()) { err.textContent = '班级名称不能为空'; err.classList.remove('hidden'); return; }
    btn.disabled = true;
    try {
      await api(`/api/classes/${c.id}`, { method: 'PATCH', body: { name: name.value.trim(), school: school.value.trim(), college: college.value.trim(), grade: grade.value.trim(), term: term.value.trim() } });
      toast('已保存班级信息');
      closeFn();
      onDone();
    } catch (e) {
      err.textContent = e.message || '保存失败';
      err.classList.remove('hidden');
    } finally { btn.disabled = false; }
  });
  let closeFn = () => {};
  openModal((body, close) => {
    closeFn = close;
    mount(body,
      h('h2', { text: `编辑班级：${c.name}` }),
      err,
      h('div', { class: 'field' }, h('label', { text: '班级名称' }), name),
      h('div', { class: 'form-grid' },
        h('div', { class: 'field' }, h('label', { text: '学校' }), school),
        h('div', { class: 'field' }, h('label', { text: '学院' }), college)),
      h('div', { class: 'form-grid' },
        h('div', { class: 'field' }, h('label', { text: '年级' }), grade),
        h('div', { class: 'field' }, h('label', { text: '学期' }), term)),
      h('div', { class: 'action-row' },
        btn,
        h('button', { class: 'btn', type: 'button', onClick: () => close() }, '取消'))
    );
  });
}
