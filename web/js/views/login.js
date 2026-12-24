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
