/**
 * 「待确认」页（#/drafts）：智能体生成的草稿只在这里由真人确认后才生效。
 * - 超管：确认创建 / 批准执行 / 驳回 / 忽略；
 * - 普通管理员（班委）：提交待超管确认 / 忽略（不能直接执行）；
 * - 通知类草稿（mail_notice）对班委强制走「提交 → 超管批准」两级确认。
 */
import { api } from '../api.js';
import { h, mount, toast, fmtTime } from '../ui.js';

const KIND_LABEL = {
  collect_task: '新建收集任务',
  material_task: '新建纸质材料任务',
  mail_notice: '发送邮件通知',
  treehole_note: '树洞处理备注',
  namecheck_batch: '名单核查录入',
  roster_import: '表格导入班级名单',
};
const STATUS_LABEL = {
  pending: '待确认',
  submitted: '待超管审批',
  confirmed: '已确认',
  rejected: '已驳回',
  dismissed: '已忽略',
};
const MATERIAL_TYPE_LABEL = {
  collect: '收集（同学交材料）',
  distribute: '发放（同学来领）',
  other: '其他（只记录）',
};
const ALLOW_LABEL = { doc: '文档', sheet: '表格', slide: '演示', image: '图片', archive: '压缩包' };
const STATUS_HINTS = {
  pending: '草稿还没有生效。确认后才会真正创建 / 发送 / 修改。',
  submitted: '已由班委提交，等待超管批准后才生效。',
  confirmed: '已确认并生效。',
  rejected: '超管已驳回，未生效。',
  dismissed: '已忽略，未生效。',
};

function btn(label, cls, onClick) {
  const b = h('button', { class: `btn btn-sm ${cls}`, type: 'button' }, label);
  b.addEventListener('click', async () => {
    b.disabled = true;
    try { await onClick(); } finally { b.disabled = false; }
  });
  return b;
}

function paramRows(d) {
  const p = d.payload || {};
  const rows = [];
  const add = (k, v, cls) => {
    if (v === undefined || v === null || v === '') return;
    rows.push(h('dt', { text: k }));
    rows.push(h('dd', { class: cls || '', text: String(v) }));
  };
  if (d.kind === 'collect_task') {
    add('任务名称', p.title);
    add('说明', p.description, 'draft-body');
    add('截止时间', p.deadline ? fmtTime(p.deadline) : '不设截止');
    add('允许类型', String(p.allowTypes || '').split(',').filter(Boolean).map((k) => ALLOW_LABEL[k] || k).join('、'));
    add('单文件上限', p.maxMb ? `${p.maxMb} MB` : '');
  } else if (d.kind === 'material_task') {
    add('任务类型', MATERIAL_TYPE_LABEL[p.type] || p.type);
    add('任务名称', p.title);
    add('说明', p.notice, 'draft-body');
    add('截止时间', p.deadline);
    add('自动关闭', p.autoCloseAt ? fmtTime(p.autoCloseAt) : '手动关闭');
    if (Array.isArray(p.statuses) && p.statuses.length) {
      const doneWord = p.type === 'collect' ? '计入已交' : '计入已发';
      add('自定义状态', p.statuses.map((s) => s.label + (s.isDone ? `（${doneWord}）` : '')).join('、'));
    }
  } else if (d.kind === 'mail_notice') {
    add('邮件主题', p.subject);
    add('收件人数', `${(p.rosterIds || []).length} 人（邮箱不在此展示）`);
    add('邮件正文', p.body, 'draft-body');
  } else if (d.kind === 'treehole_note') {
    add('留言编号', `#${p.postId}`);
    add('标记状态', p.status === 'read' ? '已读' : (p.status === 'done' ? '已处理' : ''));
    add('内部备注', p.note, 'draft-body');
  } else if (d.kind === 'namecheck_batch') {
    add('核对任务', `#${p.taskId}${p.title ? ' ' + p.title : ''}`);
    const cands = Array.isArray(p.candidates) ? p.candidates : [];
    const shown = cands.slice(0, 40).map((c) => c.name + (c.sid ? `(${c.sid})` : '')).join('、');
    add('识别到的名字', `${cands.length} 个：${shown}${cands.length > 40 ? ' …' : ''}`, 'draft-body');
    const pv = p.preview || {};
    if (pv.total !== undefined) {
      let line = `新增核对 ${pv.added || 0} 人`;
      if (pv.already) line += `、已核对过 ${pv.already} 人`;
      if (pv.extras) line += `、名单外 ${pv.extras} 人`;
      if (pv.pendingDup) line += `、待确认同名 ${pv.pendingDup} 个`;
      line += pv.autoClosed ? '；录入后全员核对完成，将自动关闭' : `；录入后还差 ${pv.missingAfter ?? '-'} 人`;
      add('录入预览', line);
    }
  } else if (d.kind === 'roster_import') {
    add('导入模式', p.mode === 'overwrite' ? '覆盖（新表里没出现的人将停用）' : '增量（只新增与更新）');
    const pv = p.preview || {};
    add('导入预览', `新增 ${pv.added || 0} 人、${pv.changed || 0} 人有信息变更、${pv.unchanged || 0} 人无变化` + (pv.missing ? `、${pv.missing} 人将停用` : '') + (pv.issues ? `、${pv.issues} 条异常不导入` : ''));
    const names = (p.incoming || []).slice(0, 30).map((r) => r.name + (r.studentNo ? `(${r.studentNo})` : '')).join('、');
    add('表格里的人', `${(p.incoming || []).length} 行：${names}${(p.incoming || []).length > 30 ? ' …' : ''}`, 'draft-body');
    const nf = (p.newFields || []).map((f) => f.label).join('、');
    if (nf) add('新建字段', nf);
    add('说明', '确认后会写入班级名单（不展示邮箱、手机）；写入后可在「班级名单」页撤销这次导入。');
  }
  return rows;
}

export async function renderDrafts(el, { me }) {
  el.textContent = '';
  let lastResult = null;
  const resultWrap = h('div');
  const listWrap = h('div');

  function drawResult() {
    if (!lastResult) { mount(resultWrap); return; }
    mount(resultWrap, h('div', { class: 'panel draft-result' },
      h('div', { class: 'draft-result-main' },
        h('span', { class: 'badge badge-ok', text: '已执行' }),
        h('span', { text: lastResult.message || '操作成功' })
      ),
      lastResult.link ? h('a', { class: 'btn btn-ghost btn-sm', href: lastResult.link }, '去查看') : null
    ));
  }

  async function act(id, action, okText) {
    try {
      const res = await api(`/api/agent/drafts/${id}/${action}`, { method: 'POST', body: {} });
      if (res && res.result) lastResult = { ...res.result, at: new Date().toISOString() };
      toast(okText);
      window.dispatchEvent(new Event('cc-drafts-changed'));
      await load();
    } catch (e) {
      toast(e.message || '操作失败', 'err');
    }
  }

  function card(d, { owner, meId }) {
    const st = d.status;
    const actions = [];
    const mine = d.createdBy === meId;
    let hint = STATUS_HINTS[st] || '';
    if (st === 'pending') {
      if (owner) {
        if (mine) actions.push(btn('确认创建', 'btn-primary', () => act(d.id, 'confirm', '已确认并执行')));
        else hint = '由班委账号生成：等班委在网页上点「提交，待超管确认」后，再由你批准执行。';
      } else {
        actions.push(btn('提交，待超管确认', 'btn-primary', () => act(d.id, 'submit', '已提交，等待超管批准')));
      }
      actions.push(btn('忽略', 'btn-ghost', () => act(d.id, 'dismiss', '已忽略')));
    } else if (st === 'submitted' && owner) {
      actions.push(btn('批准执行', 'btn-primary', () => act(d.id, 'approve', '已批准并执行')));
      actions.push(btn('驳回', 'btn-ghost', () => act(d.id, 'reject', '已驳回')));
    } else if (st === 'rejected' && mine) {
      actions.push(btn('忽略', 'btn-ghost', () => act(d.id, 'dismiss', '已忽略')));
    }
    const rows = paramRows(d);
    return h('div', { class: 'draft-card' },
      h('div', { class: 'draft-head' },
        h('span', { class: 'badge badge-brand', text: KIND_LABEL[d.kind] || d.kind }),
        h('span', { class: `draft-status draft-status-${st}`, text: STATUS_LABEL[st] || st }),
        h('span', { class: 'draft-time', text: `生成于 ${fmtTime(d.createdAt)}` })
      ),
      h('div', { class: 'draft-summary', text: d.summary || '' }),
      rows.length ? h('dl', { class: 'kv draft-params' }, ...rows) : null,
      h('div', { class: 'draft-hint', text: hint }),
      actions.length ? h('div', { class: 'action-row draft-actions' }, ...actions) : null
    );
  }

  function section(title, list, owner, emptyText) {
    const meId = (me && me.id) ?? null;
    return h('div', { class: 'panel' },
      h('h2', { text: `${title}（${list.length}）` }),
      list.length ? h('div', { class: 'draft-list' }, ...list.map((d) => card(d, { owner, meId }))) : h('div', { class: 'empty', text: emptyText })
    );
  }

  async function load() {
    drawResult();
    try {
      const res = await api('/api/agent/drafts');
      const owner = !!res.isOwner;
      const drafts = res.drafts || [];
      const pending = drafts.filter((d) => d.status === 'pending');
      const submitted = drafts.filter((d) => d.status === 'submitted');
      const history = drafts.filter((d) => !['pending', 'submitted'].includes(d.status)).slice(0, 20);
      const parts = [];
      if (!owner) {
        parts.push(h('div', { class: 'panel draft-note' },
          h('p', { class: 'desc', text: '你是普通管理员（班委）：你提交的草稿会进入「待超管审批」，由班长 / 辅导员在网页上批准后才会真正生效（尤其是邮件通知必须两级确认）。' })
        ));
      }
      if (owner) parts.push(section('待超管审批', submitted, owner, '没有等待你批准的草稿。'));
      parts.push(section('待确认', pending, owner,
        '还没有待确认的草稿。可以在 WorkBuddy 里对智能体说：「帮我建一个收集实验报告的任务，下周三截止」——智能体只会生成草稿，确认后才会真正生效。'));
      if (history.length) parts.push(section('最近已处理', history, owner, ''));
      mount(listWrap, ...parts);
    } catch (e) {
      mount(listWrap, h('div', { class: 'panel' }, h('div', { class: 'empty', text: e.message || '加载失败' })));
    }
  }

  mount(el,
    h('div', { class: 'panel' },
      h('div', { class: 'row row-between' },
        h('div', {},
          h('h2', { text: '待确认草稿' }),
          h('p', { class: 'desc', text: '智能体（WorkBuddy）用自然语言生成的「建任务 / 发通知 / 树洞备注 / 名单核查录入」只会先存成草稿放在这里，不会自动执行。请核对卡片里的每一项，确认后才会真正生效。' })
        ),
        h('button', { class: 'btn btn-ghost btn-sm', type: 'button', onClick: () => load() }, '刷新')
      )
    ),
    resultWrap,
    listWrap
  );
  await load();
}
