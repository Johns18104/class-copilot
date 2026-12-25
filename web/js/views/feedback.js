import { api } from '../api.js';
import { h, mount, toast } from '../ui.js';

/**
 * 信息确认 · 同学反馈页（#/fb/<token>，免登录，凭专属令牌）。
 * 每位同学只看到自己的那一行：固定列（第 1 列姓名、学号列）只读，其余列可改；
 * 提交后服务端与原始值比对：未改动 → ok（已确认）；改动过 → change（需修改）。
 */

const VALIDATORS = {
  phone: { re: /^1\d{10}$/, msg: '应为 11 位手机号（1 开头的纯数字）' },
  idcard: { re: /^\d{17}[\dXx]$/, msg: '应为 18 位身份证号（末位可为 X）' },
  digits: { re: /^\d+$/, msg: '只能填纯数字' },
  number: { re: /^[+-]?\d+(\.\d+)?$/, msg: '只能填数字（可带小数点）' },
  email: { re: /^[^@\s]+@[^@\s]+\.[^@\s]+$/, msg: '邮箱格式不正确' },
};

function isFixedColumn(index, header) {
  return index === 0 || String(header || '').replace(/\s/g, '') === '学号';
}

function validateRow(row, headers, fields) {
  const errs = [];
  if (!Array.isArray(fields)) return errs;
  fields.forEach((f, i) => {
    if (!f || !f.type) return;
    const v = String(row[i] == null ? '' : row[i]).trim();
    if (f.required && !v) { errs.push(`「${headers[i]}」为必填项，请填写`); return; }
    if (!v) return;
    if (f.type === 'select') {
      if (Array.isArray(f.options) && f.options.length && !f.options.includes(v)) {
        errs.push(`「${headers[i]}」只能选：${f.options.join(' / ')}`);
      }
      return;
    }
    const vd = VALIDATORS[f.type];
    if (vd && !vd.re.test(v)) errs.push(`「${headers[i]}」${vd.msg}`);
  });
  return errs;
}

function fmtTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function errorCard(message) {
  return h('div', { class: 'auth-wrap' },
    h('div', { class: 'card' },
      h('div', { class: 'eyebrow', text: '信息确认' }),
      h('h1', { text: '链接打不开' }),
      h('p', { class: 'sub', text: message || '链接无效或已失效，请联系班长。' })
    )
  );
}

export async function viewFeedback(root, { token }) {
  document.title = '信息确认 · 班级工作台';
  mount(root, h('div', { class: 'auth-wrap' }, h('div', { class: 'card' }, h('div', { class: 'empty', text: '加载中…' }))));

  let data;
  try {
    data = await api(`/api/fb/${encodeURIComponent(token)}`);
  } catch (e) {
    mount(root, errorCard(e.message));
    return;
  }

  const { title, intro, deadline, headers, fields, name, row: initialRow, previous } = data;
  const clsLine = [data.school, data.college, data.grade, data.className].filter(Boolean).join(' · ');

  const body = h('div');
  mount(root,
    h('div', { class: 'auth-wrap' },
      h('div', { class: 'card card-wide fb-card' },
        h('div', { class: 'eyebrow', text: '信息确认' }),
        h('h1', { text: title }),
        intro ? h('p', { class: 'sub fb-intro', text: intro }) : null,
        deadline ? h('div', { class: 'fb-deadline', text: `请于 ${deadline} 前完成。` }) : null,
        body,
        clsLine ? h('div', { class: 'fb-foot', text: `本页面由「${clsLine}」班级工作台发出` }) : null
      )
    )
  );

  function renderDone(resp) {
    const isOk = resp.choice === 'ok';
    mount(body,
      h('div', { class: isOk ? 'fb-done fb-done-ok' : 'fb-done fb-done-change' },
        h('div', { class: 'fb-done-title', text: isOk ? '✔ 已提交：信息无误，谢谢配合！' : '✎ 已提交：检测到你修改了内容' }),
        h('div', { class: 'fb-done-sub', text: isOk
          ? '你确认信息没有问题，班长会看到「已确认」。如果之后发现还要改，点下面的「重新编辑」。'
          : '班长会看到你更新后的信息和改动内容。如果还要再改，点下面的「重新编辑」。' }),
        resp.comment ? h('div', { class: 'fb-done-comment', text: `你的留言：${resp.comment}` }) : null,
        resp.updatedAt ? h('div', { class: 'fb-done-time', text: `提交时间：${fmtTime(resp.updatedAt)}` }) : null
      ),
      h('div', { class: 'action-row fb-actions' },
        h('button', { class: 'btn btn-ghost', type: 'button', onClick: () => renderForm(resp.row || initialRow, resp.comment || '') }, '重新编辑')
      )
    );
  }

  function renderForm(rowValues, commentValue) {
    const baseRow = Array.isArray(rowValues) && rowValues.length === headers.length ? rowValues : initialRow;
    const inputs = [];
    const errEls = [];
    const fieldNodes = headers.map((header, i) => {
      const fixed = isFixedColumn(i, header);
      const f = Array.isArray(fields) ? fields[i] : null;
      const cur = String(baseRow[i] == null ? '' : baseRow[i]);
      let input;
      if (fixed) {
        input = h('input', { class: 'fb-input fb-input-fixed', type: 'text', readonly: '', value: cur, tabindex: '-1' });
      } else if (f && f.type === 'select') {
        const options = Array.isArray(f.options) ? f.options.slice() : [];
        if (cur && !options.includes(cur)) options.push(cur);
        input = h('select', { class: 'fb-input fb-select' },
          h('option', { value: '', text: '请选择' }),
          options.map((o) => h('option', { value: o, text: o }))
        );
        input.value = cur && options.includes(cur) ? cur : '';
      } else {
        input = h('input', {
          class: 'fb-input', type: 'text', value: cur, maxlength: '200', autocomplete: 'off', spellcheck: 'false',
          placeholder: f && f.required ? '必填' : '可留空',
        });
      }
      inputs.push({ input, fixed });
      const errEl = h('div', { class: 'fb-err hidden' });
      errEls.push(errEl);
      let hint = '';
      if (fixed) hint = '固定信息，不可修改；如姓名 / 学号有误请联系班长';
      else if (f && f.type === 'phone') hint = '11 位手机号';
      else if (f && f.type === 'idcard') hint = '18 位身份证号（末位可为 X）';
      else if (f && f.type === 'digits') hint = '只能填纯数字';
      else if (f && f.type === 'number') hint = '只能填数字（可带小数点）';
      else if (f && f.type === 'email') hint = '邮箱格式，例如 name@example.com';
      else if (f && f.type === 'select') hint = `下拉选择${f.required ? '（必选）' : ''}`;
      else if (f && f.required) hint = '必填项';
      return h('div', { class: 'fb-field' },
        h('label', { class: fixed ? 'fb-label fb-label-fixed' : 'fb-label' }, header, f && f.required && !fixed ? h('span', { class: 'req', text: ' *' }) : null),
        input,
        hint ? h('div', { class: 'hint', text: hint }) : null,
        errEl
      );
    });

    const commentInput = h('textarea', { class: 'fb-comment', rows: '3', maxlength: '500', placeholder: '备注（可留空），例如：手机号已更换，新号码请以本次填写为准' });
    commentInput.value = commentValue || '';
    const topErr = h('div', { class: 'err hidden' });
    const submitBtn = h('button', { class: 'btn btn-primary btn-block', type: 'button' }, '核对无误，提交');

    submitBtn.addEventListener('click', async () => {
      topErr.classList.add('hidden');
      errEls.forEach((e) => { e.classList.add('hidden'); e.textContent = ''; });
      const values = inputs.map(({ input }) => String(input.value == null ? '' : input.value).trim());
      const errs = validateRow(values, headers, fields);
      if (errs.length) {
        // 把每条错误落到对应输入框下面
        let any = false;
        if (Array.isArray(fields)) {
          fields.forEach((f, i) => {
            if (!f || !f.type) return;
            const single = validateRow([values[i]], [headers[i]], [f]);
            if (single.length && errEls[i]) { errEls[i].textContent = single[0]; errEls[i].classList.remove('hidden'); any = true; }
          });
        }
        topErr.textContent = errs.join('；');
        topErr.classList.remove('hidden');
        if (!any) errEls[0].textContent = errs[0];
        return;
      }
      submitBtn.disabled = true;
      submitBtn.textContent = '提交中…';
      try {
        const res = await api(`/api/fb/${encodeURIComponent(token)}`, {
          method: 'POST',
          body: { row: values, comment: commentInput.value.trim() },
        });
        toast(res.choice === 'ok' ? '已提交：已确认' : '已提交：已记录你的修改');
        renderDone({ choice: res.choice, changed: res.changed, comment: commentInput.value.trim(), row: values, updatedAt: res.updatedAt });
        window.scrollTo(0, 0);
      } catch (e) {
        topErr.textContent = e.message || '提交失败，请稍后重试';
        topErr.classList.remove('hidden');
        submitBtn.disabled = false;
        submitBtn.textContent = '核对无误，提交';
      }
    });

    const hasRow = Array.isArray(rowValues) && rowValues.length === headers.length;
    const hasEmpty = baseRow.some((v) => !String(v == null ? '' : v).trim());
    mount(body,
      h('div', { class: 'fb-greet', text: `${name} 同学，你好：` }),
      h('div', { class: 'fb-tip', text: (!hasRow || hasEmpty)
        ? '请填写空白项并核对已有信息（灰色框为固定信息，不可修改），完成后提交：'
        : '请核对下面的信息，确认无误直接提交；如需修改，直接在框里改完再提交（灰色框为固定信息，不可修改）。' }),
      topErr,
      h('div', { class: 'fb-form' }, fieldNodes),
      h('div', { class: 'fb-field' },
        h('label', { class: 'fb-label', text: '留言（可留空）' }),
        commentInput
      ),
      h('div', { class: 'fb-submit' }, submitBtn)
    );
  }

  if (previous) renderDone(previous);
  else renderForm(initialRow, '');
}

export default viewFeedback;
