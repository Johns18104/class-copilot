import { api } from '../api.js';
import { h, mount, toast } from '../ui.js';

export function viewLogin(root, { onSuccess }) {
  const inUsername = h('input', { type: 'text', placeholder: '管理员账号', autocomplete: 'username', autofocus: true });
  const inPassword = h('input', { type: 'password', placeholder: '密码', autocomplete: 'current-password' });
  const errBox = h('div', { class: 'err hidden' });
  const btn = h('button', { class: 'btn btn-primary btn-block', type: 'submit' }, '登录');

  function setErr(msg) {
    errBox.textContent = msg || '';
    errBox.classList.toggle('hidden', !msg);
  }

  async function submit(ev) {
    ev.preventDefault();
    const username = inUsername.value.trim();
    const password = inPassword.value;
    if (!username || !password) return setErr('请输入账号和密码');
    btn.disabled = true;
    btn.textContent = '登录中…';
    setErr('');
    try {
      const res = await api('/api/auth/login', { method: 'POST', body: { username, password } });
      onSuccess(res);
    } catch (e) {
      setErr(e.message || '登录失败');
      inPassword.value = '';
      inPassword.focus();
    } finally {
      btn.disabled = false;
      btn.textContent = '登录';
    }
  }

  mount(root,
    h('div', { class: 'auth-wrap' },
      h('form', { class: 'card', onSubmit: submit },
        h('div', { class: 'eyebrow', text: 'Class Copilot' }),
        h('h1', { text: '登录班级工作台' }),
        h('p', { class: 'sub', text: '用管理员账号登录。同学不需要登录，打开班长发到群里的链接就行。' }),
        errBox,
        h('div', { class: 'field' }, h('label', { text: '账号' }), inUsername),
        h('div', { class: 'field' }, h('label', { text: '密码' }), inPassword),
        btn
      )
    )
  );
}

/**
 * 首次登录（或超管重置密码后）强制改密：改完之前后端会拒绝其它业务接口。
 * 用初始密码登录后进入这里；改完再进入工作台。
 */
export function viewForcePassword(root, { me, onSuccess, onLogout }) {
  const cur = h('input', { type: 'password', placeholder: '初始密码', autocomplete: 'current-password', autofocus: true });
  const n1 = h('input', { type: 'password', placeholder: '新密码（至少 8 位，含字母和数字）', autocomplete: 'new-password' });
  const n2 = h('input', { type: 'password', placeholder: '再输一次新密码', autocomplete: 'new-password' });
  const errBox = h('div', { class: 'err hidden' });
  const btn = h('button', { class: 'btn btn-primary btn-block', type: 'submit' }, '修改密码并进入工作台');

  function setErr(msg) {
    errBox.textContent = msg || '';
    errBox.classList.toggle('hidden', !msg);
  }

  async function submit(ev) {
    ev.preventDefault();
    if (!cur.value || !n1.value) return setErr('请填写初始密码和新密码');
    if (n1.value !== n2.value) return setErr('两次输入的新密码不一致');
    btn.disabled = true;
    btn.textContent = '保存中…';
    setErr('');
    try {
      const res = await api('/api/auth/change-password', { method: 'POST', body: { currentPassword: cur.value, newPassword: n1.value } });
      toast('密码已修改');
      onSuccess(res.user || { ...me, mustChangePassword: false });
    } catch (e) {
      setErr(e.message || '修改失败');
    } finally {
      btn.disabled = false;
      btn.textContent = '修改密码并进入工作台';
    }
  }

  mount(root,
    h('div', { class: 'auth-wrap' },
      h('form', { class: 'card', onSubmit: submit },
        h('div', { class: 'eyebrow', text: 'Class Copilot' }),
        h('h1', { text: '首次登录，请先修改密码' }),
        h('p', { class: 'sub', text: `${me.displayName || me.username}：你现在用的是超管给的一次性初始密码，改完自己的密码后才能进入工作台。` }),
        errBox,
        h('div', { class: 'field' }, h('label', { text: '初始密码' }), cur),
        h('div', { class: 'field' }, h('label', { text: '新密码' }), n1),
        h('div', { class: 'field' }, h('label', { text: '确认新密码' }), n2),
        btn,
        onLogout ? h('button', { class: 'btn btn-ghost btn-block', type: 'button', onClick: onLogout, style: 'margin-top:8px' }, '退出登录') : null
      )
    )
  );
}
