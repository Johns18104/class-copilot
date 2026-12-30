import { api } from './api.js';
import { h, mount, toast, setDemoMode, setCurrentUser } from './ui.js';
import { viewSetup } from './views/setup.js';
import { viewLogin, viewForcePassword } from './views/login.js';
import { viewShell, normalizeTab } from './views/shell.js';
import { viewStudent } from './views/student.js';
import { viewMaterialBoard } from './views/material-board.js';
import { viewFeedback } from './views/feedback.js';
import { viewTreeholePublic, viewTreeholeWall } from './views/treehole-public.js';

const root = document.getElementById('app');
const state = { status: null, me: null, classInfo: null };

function currentRoute() {
  const raw = location.hash.replace(/^#\/?/, '');
  const segs = raw.split('/').filter(Boolean);
  return { tab: segs[0] || 'overview', sub: segs[1] || '', sub2: segs[2] || '' };
}

function errorScreen(message) {
  mount(root,
    h('div', { class: 'auth-wrap' },
      h('div', { class: 'card' },
        h('div', { class: 'eyebrow', text: 'Class Copilot' }),
        h('h1', { text: '连不上服务' }),
        h('p', { class: 'sub', text: message || '请确认服务已启动后刷新页面。' }),
        h('button', { class: 'btn btn-primary', type: 'button', onClick: () => location.reload() }, '重新加载')
      )
    )
  );
}

function afterAuth() {
  if (location.hash === '#/overview') route();
  else location.hash = '#/overview';
}

async function doLogout() {
  if (state.status && state.status.demo) {
    // 演示模式：清掉演示 cookie 后回到正常入口
    location.href = '/?demo=0';
    return;
  }
  try { await api('/api/auth/logout', { method: 'POST' }); } catch { /* 忽略 */ }
  state.me = null;
  state.classInfo = null;
  setCurrentUser(null);
  location.hash = '#/login';
  route();
}

function showForcePassword() {
  viewForcePassword(root, {
    me: state.me,
    onSuccess: (user) => {
      state.me = user || state.me;
      setCurrentUser(state.me);
      toast(`欢迎，${state.me.displayName}`);
      afterAuth();
    },
    onLogout: doLogout,
  });
}

function showSetup() {
  viewSetup(root, {
    onSuccess: (res) => {
      state.me = res.user;
      state.classInfo = res.class;
      setCurrentUser(state.me);
      state.status = { initialised: true };
      afterAuth();
    },
  });
}

function showLogin() {
  viewLogin(root, {
    onSuccess: (res) => {
      state.me = res.user;
      state.classInfo = res.class;
      setCurrentUser(state.me);
      if (res.user.mustChangePassword || res.mustChangePassword) {
        showForcePassword();
        return;
      }
      toast(`欢迎回来，${res.user.displayName}`);
      afterAuth();
    },
  });
}

async function route() {
  try {
    if (!state.status) state.status = await api('/api/setup/status');
  } catch (e) {
    errorScreen(e.message);
    return;
  }
  setDemoMode(!!state.status.demo);
  if (!state.status.initialised) {
    showSetup();
    return;
  }

  const route = currentRoute();
  const raw = route.tab;

  // 同学入口（#/s/<班级公开编号>）：不用管理员登录
  if (raw === 's') {
    viewStudent(root, { publicId: route.sub });
    return;
  }

  // 纸质材料收发统计 · 班委入口（#/m/<班级公开编号>）：不用管理员登录
  if (raw === 'm') {
    viewMaterialBoard(root, { publicId: route.sub });
    return;
  }

  // 信息确认 · 同学反馈页（#/fb/<专属令牌>）：不用管理员登录，令牌即凭据
  if (raw === 'fb') {
    viewFeedback(root, { token: route.sub });
    return;
  }

  // 匿名树洞 · 同学匿名投递页（#/t/<班级公开编号>）与班级墙（#/t/<班级公开编号>/wall）：不用管理员登录
  if (raw === 't') {
    if (route.sub2 === 'wall') viewTreeholeWall(root, { publicId: route.sub });
    else viewTreeholePublic(root, { publicId: route.sub });
    return;
  }

  if (raw === 'setup') {
    location.replace('#/overview');
    return;
  }
  if (raw === 'login') {
    if (state.status.demo || state.me) {
      location.replace('#/overview');
      return;
    }
    showLogin();
    return;
  }

  if (!state.me) {
    try {
      const meRes = await api('/api/auth/me');
      state.me = meRes.user;
      state.classInfo = meRes.class;
      setCurrentUser(state.me);
    } catch (e) {
      if (e.status === 401) {
        showLogin();
        return;
      }
      errorScreen(e.message);
      return;
    }
  }
  if (state.me.mustChangePassword) {
    showForcePassword();
    return;
  }

  viewShell(root, {
    me: state.me,
    classInfo: state.classInfo,
    tab: normalizeTab(raw, state.me),
    sub: route.sub,
    onLogout: doLogout,
  });
}

window.addEventListener('hashchange', () => route());
route();
