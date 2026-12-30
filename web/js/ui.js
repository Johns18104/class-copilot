/**
 * 极简 DOM 工具（零依赖、无构建）：
 *   h('div', { class: 'card', onClick: fn }, 'hello', childNode)
 * 文本一律走 textContent，天然防 XSS。
 */
export function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class') el.className = value;
    else if (key === 'text') el.textContent = String(value);
    else if (key.startsWith('on') && typeof value === 'function') {
      el.addEventListener(key.slice(2).toLowerCase(), value);
    } else if (key === 'value') el.value = value;
    else if (key === 'checked' || key === 'disabled' || key === 'hidden') el[key] = !!value;
    else if (value === true) el.setAttribute(key, '');
    else el.setAttribute(key, String(value));
  }
  appendChildren(el, children);
  return el;
}

function appendChildren(el, children) {
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    el.appendChild(child instanceof Node ? child : document.createTextNode(String(child)));
  }
}

export function clear(el) {
  while (el.firstChild) el.removeChild(el.firstChild);
  return el;
}

export function mount(root, ...nodes) {
  clear(root);
  appendChildren(root, nodes);
  return root;
}

let toastHost = null;

export function toast(message, kind = 'ok') {
  if (!toastHost || !toastHost.isConnected) {
    toastHost = h('div', { class: 'toast-host' });
    document.body.appendChild(toastHost);
  }
  const node = h('div', { class: kind === 'err' ? 'toast toast-err' : 'toast', text: message });
  toastHost.appendChild(node);
  setTimeout(() => node.remove(), 3200);
}

export function fmtTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function fmtSize(n) {
  const v = Number(n) || 0;
  if (v < 1024) return `${v} B`;
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`;
  return `${(v / 1024 / 1024).toFixed(1)} MB`;
}

/** 复制文本到剪贴板：优先 Clipboard API，非安全上下文降级为 execCommand */
export async function copyText(text) {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      // 浏览器外链确认框刚关掉时页面可能还没恢复焦点，先主动聚焦一次
      try { window.focus(); } catch { /* ignore */ }
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* 走降级 */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.className = 'copy-proxy';
    ta.setAttribute('readonly', '');
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    ta.setSelectionRange(0, ta.value.length);
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

/** 居中弹窗：build(bodyEl, close) 里往 bodyEl 填充内容；点遮罩或按 Esc 关闭 */
export function openModal(build) {
  const mask = h('div', { class: 'modal-mask' });
  let lastFocus = Date.now();
  const onFocus = () => { lastFocus = Date.now(); };
  window.addEventListener('focus', onFocus);
  const onKey = (e) => {
    if (e.key !== 'Escape') return;
    // 刚从浏览器「要打开 WorkBuddy 吗」确认框切回焦点时，那一下 Esc 不算关闭弹窗
    if (Date.now() - lastFocus < 400) return;
    close();
  };
  const close = () => { mask.remove(); document.removeEventListener('keydown', onKey); window.removeEventListener('focus', onFocus); };
  document.addEventListener('keydown', onKey);
  mask.addEventListener('mousedown', (e) => { if (e.target === mask) close(); });
  const body = h('div', { class: 'modal', role: 'dialog', 'aria-modal': 'true' });
  mask.appendChild(body);
  build(body, close, mask);
  document.body.appendChild(mask);
  return { body, close };
}

/* ---------------- 演示模式（?demo=1 只读浏览） ---------------- */

let demoMode = false;

/** main.js 根据 /api/setup/status 返回的 demo 标记设置；同时给 <html> 挂 class 供样式使用 */
export function setDemoMode(on) {
  demoMode = !!on;
  document.documentElement.classList.toggle('demo-mode', demoMode);
}

export function isDemo() {
  return demoMode;
}

/**
 * 演示模式只读：demo 时返回 null（不渲染写操作控件），正常模式原样返回。
 * 用法：h('div', {}, writable(h('button', ...), h('button', ...)))
 */
export function writable(...nodes) {
  return demoMode ? [] : nodes;
}

/* ---------------- 当前登录账号与角色（0.12.0 多班级 + 两级账号） ---------------- */

let currentUser = null;

/** main.js 拿到 /api/auth/me 或登录结果后调用，供各视图判断角色与权限 */
export function setCurrentUser(u) {
  currentUser = u || null;
}

export function getCurrentUser() {
  return currentUser;
}

/** 是否超管（owner）。演示/未设置时按超管处理（演示是只读浏览，写入口由 writable() 隐藏） */
export function isOwnerStaff() {
  if (!currentUser) return true;
  return currentUser.role === 'owner';
}

/** 当前账号是否拥有某个权限项（超管恒 true；演示账号同超管） */
export function can(perm) {
  if (!currentUser) return true;
  if (currentUser.role === 'owner') return true;
  return !!(currentUser.permissions && currentUser.permissions[perm]);
}

/** 仅超管渲染：班委账号直接不渲染这些写操作 / 管理入口（后端仍会 403 兜底） */
export function ownerOnly(...nodes) {
  return isOwnerStaff() ? nodes : [];
}
