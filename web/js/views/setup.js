import { api } from '../api.js';
import { h, mount } from '../ui.js';

const USERNAME_RE = /^[A-Za-z][A-Za-z0-9_.-]{2,31}$/;

export function viewSetup(root, { onSuccess }) {
  const state = { step: 1, busy: false };

  const inSchool = h('input', { type: 'text', placeholder: '例如：明德大学', maxlength: '80', autocomplete: 'off' });
  const inCollege = h('input', { type: 'text', placeholder: '例如：信息学院', maxlength: '80', autocomplete: 'off' });
  const inGrade = h('input', { type: 'text', placeholder: '例如：2026 级', maxlength: '40', autocomplete: 'off' });
  const inClassName = h('input', { type: 'text', placeholder: '例如：示范 1 班', maxlength: '60', autocomplete: 'off' });
  const inTerm = h('input', { type: 'text', placeholder: '例如：2026-2027 学年第一学期', maxlength: '40', autocomplete: 'off' });

  const inUsername = h('input', { type: 'text', placeholder: '字母开头，如 banzhang', maxlength: '32', autocomplete: 'username' });
  const inDisplayName = h('input', { type: 'text', placeholder: '例如：张三', maxlength: '32', autocomplete: 'name' });
  const inPassword = h('input', { type: 'password', placeholder: '至少 8 位', maxlength: '128', autocomplete: 'new-password' });
  const inPassword2 = h('input', { type: 'password', placeholder: '再输一次', maxlength: '128', autocomplete: 'new-password' });

  const inRoster = h('textarea', {
    placeholder: '每行一人，例如：\nM2026001  张三  zhangsan@example.com  13800138000\n李四\n王五, wangwu@example.com',
    spellcheck: 'false',
  });

  const errBox = h('div', { class: 'err hidden' });
  const setErr = (msg) => {
    errBox.textContent = msg || '';
    errBox.classList.toggle('hidden', !msg);
  };

  const stepChips = [1, 2, 3].map((n) =>
    h('li', { class: 'step-chip' }, h('span', { class: 'num', text: String(n) }), ['班级信息', '管理员账号', '导入名单'][n - 1])
  );
  const stepEls = [null];
  const pane1 = h('div', {},
    h('div', { class: 'field' }, h('label', { text: '学校' }), inSchool),
    h('div', { class: 'field' }, h('label', { text: '学院 / 系' }), inCollege),
    h('div', { class: 'form-grid' },
      h('div', { class: 'field' }, h('label', { text: '年级' }), inGrade),
      h('div', { class: 'field' }, h('label', {}, '班级名称', h('span', { class: 'req', text: '*' })), inClassName)
    ),
    h('div', { class: 'field' }, h('label', { text: '学期（选填）' }), inTerm),
    h('div', { class: 'row row-end' },
      h('button', { class: 'btn btn-primary', type: 'button', onClick: () => nextFromStep1() }, '下一步')
    )
  );
  const pane2 = h('div', { class: 'hidden' },
    h('div', { class: 'form-grid' },
      h('div', { class: 'field' }, h('label', {}, '管理员账号', h('span', { class: 'req', text: '*' })), inUsername),
      h('div', { class: 'field' }, h('label', {}, '姓名', h('span', { class: 'req', text: '*' })), inDisplayName)
    ),
    h('div', { class: 'form-grid' },
      h('div', { class: 'field' }, h('label', {}, '密码', h('span', { class: 'req', text: '*' })), inPassword),
      h('div', { class: 'field' }, h('label', {}, '确认密码', h('span', { class: 'req', text: '*' })), inPassword2)
    ),
    h('div', { class: 'hint' }, '密码至少 8 位，需包含字母、数字、符号中的两种；账号需以字母开头，3–32 位。'),
    h('div', { class: 'row row-between' },
      h('button', { class: 'btn btn-ghost', type: 'button', onClick: () => setStep(1) }, '上一步'),
      h('button', { class: 'btn btn-primary', type: 'button', onClick: () => nextFromStep2() }, '下一步')
    )
  );
  const btnSubmit = h('button', { class: 'btn btn-primary', type: 'button', onClick: () => submit() }, '完成初始化');
  const pane3 = h('div', { class: 'hidden' },
    h('div', { class: 'field' },
      h('label', { text: '粘贴班级名单（可先跳过）' }),
      inRoster,
      h('div', { class: 'hint' }, '支持「学号 姓名 邮箱 手机」或只写「姓名」，用空格/逗号/制表符分隔都行；之后也可以在「班级名单」里继续补。')
    ),
    h('div', { class: 'row row-between' },
      h('button', { class: 'btn btn-ghost', type: 'button', onClick: () => setStep(2) }, '上一步'),
      btnSubmit
    )
  );

  function setStep(n) {
    state.step = n;
    pane1.classList.toggle('hidden', n !== 1);
    pane2.classList.toggle('hidden', n !== 2);
    pane3.classList.toggle('hidden', n !== 3);
    stepChips.forEach((chip, i) => {
      chip.classList.toggle('active', i + 1 === n);
      chip.classList.toggle('done', i + 1 < n);
    });
    setErr('');
  }

  function nextFromStep1() {
    if (!inClassName.value.trim()) return setErr('请填写班级名称');
    setStep(2);
  }

  function nextFromStep2() {
    const username = inUsername.value.trim();
    if (!USERNAME_RE.test(username)) return setErr('管理员账号需以字母开头，3–32 位，可用字母、数字、点、下划线、连字符');
    if (!inDisplayName.value.trim()) return setErr('请填写管理员姓名');
    const pw = inPassword.value;
    if (pw.length < 8) return setErr('密码至少 8 位');
    if (pw !== inPassword2.value) return setErr('两次输入的密码不一致');
    setStep(3);
  }

  async function submit() {
    if (state.busy) return;
    state.busy = true;
    btnSubmit.disabled = true;
    btnSubmit.textContent = '正在创建…';
    try {
      const res = await api('/api/setup', {
        method: 'POST',
        body: {
          school: inSchool.value.trim(),
          college: inCollege.value.trim(),
          grade: inGrade.value.trim(),
          className: inClassName.value.trim(),
          term: inTerm.value.trim(),
          admin: {
            username: inUsername.value.trim(),
            displayName: inDisplayName.value.trim(),
            password: inPassword.value,
          },
          rosterText: inRoster.value,
        },
      });
      onSuccess(res);
    } catch (e) {
      const msg = e.message || '初始化失败';
      // 服务端校验不通过时回到对应步骤，把原因显示出来
      if (/账号|密码|姓名/.test(msg)) {
        setStep(2);
        setErr(msg);
      } else {
        setErr(msg);
      }
    } finally {
      state.busy = false;
      btnSubmit.disabled = false;
      btnSubmit.textContent = '完成初始化';
    }
  }

  mount(root,
    h('div', { class: 'auth-wrap' },
      h('div', { class: 'card' },
        h('div', { class: 'eyebrow', text: 'Class Copilot · 首次初始化' }),
        h('h1', { text: '把班级搬到网页上' }),
        h('p', { class: 'sub', text: '三步完成初始化：填好班级信息和管理员账号，就可以开始用。完成后这个向导会自动锁定。' }),
        h('ol', { class: 'steps' }, stepChips),
        errBox,
        pane1, pane2, pane3
      )
    )
  );
}
