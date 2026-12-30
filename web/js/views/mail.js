import { api } from '../api.js';
import { h, mount, toast, fmtTime, copyText, openModal, isDemo, writable } from '../ui.js';
import { openJobCreated, showManualCopy } from '../notify-ui.js';

/**
 * 邮件通知（M4.2）管理端：
 *   顶部：AI 邮箱配额与发送方式说明（0.13.2）
 *   ① 发通知（普通通知：全部收件人放 BCC 密送、合并只发 1 封；SMTP 多账号 / 未配 SMTP 时走 WorkBuddy AI 邮箱）
 *   ② 信息确认（粘贴表格 → 每列防呆 → 每人专属链接核对 → 汇总 / CSV / 提醒未提交；含个人信息的邮件逐人一封）
 *   ③ 汇总与记录（信息确认汇总 + 发送记录 / 明细 / 补发 / 取消）
 *   ④ 发信设置（SMTP 发件账号：多账号轮发、检测、启停、排序说明）
 */

const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const DEDUP_MS = 10 * 60 * 1000;

const SEND_LABEL = { queued: '排队中', running: '发送中', done: '已完成', partial: '部分成功', failed: '发送失败', cancelled: '已取消' };
const SEND_BADGE = { queued: 'badge', running: 'badge badge-brand', done: 'badge badge-ok', partial: 'badge badge-warn', failed: 'badge badge-danger', cancelled: 'badge' };
const ITEM_LABEL = { pending: '等待发送', ok: '已发送', failed: '未收到', skipped: '防重复跳过' };
const ITEM_BADGE = { pending: 'badge', ok: 'badge badge-ok', failed: 'badge badge-danger', skipped: 'badge badge-warn' };

const TYPE_OPTIONS = [
  { key: '', label: '不限（不校验）' },
  { key: 'text', label: '文字（可设必填）' },
  { key: 'phone', label: '11 位手机号' },
  { key: 'idcard', label: '18 位身份证号（末位可 X）' },
  { key: 'digits', label: '纯数字' },
  { key: 'number', label: '数字（可带小数）' },
  { key: 'email', label: '邮箱' },
  { key: 'select', label: '下拉选择（只能选预设项）' },
];

function isFixedColumn(index, header) {
  return index === 0 || String(header || '').replace(/\s/g, '') === '学号';
}

function isActiveSend(s) {
  if (!s) return false;
  if (s.channel === 'smtp') return s.status === 'queued' || s.status === 'running';
  if (s.channel === 'workbuddy') return s.status === 'queued';
  return false;
}

export function renderMail(el, { cls }) {
  const demo = isDemo();
  const timers = new Set();
  function later(fn, ms) {
    const t = setTimeout(() => { timers.delete(t); fn(); }, ms);
    timers.add(t);
    return t;
  }

  const state = { meta: null };
  const testResults = {};

  function openJobModal(job) {
    openModal((body, close) => openJobCreated(body, close, job, true));
  }

  async function copyOrShow(text, okMsg) {
    if (await copyText(text)) { toast(okMsg || '已复制'); return; }
    showManualCopy(text);
  }

  function channelShort(m) {
    return m && m.channel === 'smtp'
      ? `直连 SMTP（${m.smtpCount} 个发件账号轮发）`
      : 'WorkBuddy AI 邮箱（未配置 SMTP，由本机 WorkBuddy 发送）';
  }

  /* =====================================================================
   * 通用：发送批次卡片 + 轮询
   * ===================================================================== */

  function statusLine(send) {
    if (send.status === 'queued') return send.channel === 'smtp' ? '排队中，马上开始发送…' : '已生成通知任务，等待本机 WorkBuddy 用 AI 邮箱发送…';
    if (send.status === 'running') return `发送中… 已处理 ${send.sent + send.failed}/${send.total}`;
    if (send.status === 'done') return `全部送达：${send.sent} 封已发出${send.skipped ? `，${send.skipped} 人因 10 分钟内发过同主题邮件被自动跳过` : ''}`;
    if (send.status === 'partial') return `部分送达：${send.sent} 封已发出，${send.failed} 人未收到${send.skipped ? `，${send.skipped} 人跳过` : ''}${send.error ? `（${send.error}）` : ''}`;
    if (send.status === 'failed') return `发送失败${send.error ? `：${send.error}` : ''}`;
    if (send.status === 'cancelled') return '已取消，未发送';
    return send.status;
  }

  function itemsTableEl(items) {
    const rows = items.map((it) => h('tr', {},
      h('td', { text: it.name }),
      h('td', { class: 'muted', text: it.email || '' }),
      h('td', {}, h('span', { class: ITEM_BADGE[it.status] || 'badge', text: ITEM_LABEL[it.status] || it.status })),
      h('td', { class: 'mail-item-note', text: it.status === 'ok' ? [it.via, it.resp].filter(Boolean).join(' · ') : (it.error || '') })
    ));
    return h('div', { class: 'table-wrap mail-items' }, h('table', {},
      h('thead', {}, h('tr', {}, ['姓名', '收件邮箱', '状态', '说明'].map((t) => h('th', { text: t })))),
      h('tbody', {}, rows)
    ));
  }

  /** 给容器渲染一张发送批次卡片（含进度、明细、补发 / 取消 / 打开 WorkBuddy） */
  function renderSendCard(container, send, job, handlers = {}) {
    if (!container.isConnected) return;
    const active = isActiveSend(send);
    const jobQueued = job && job.status === 'queued';
    const canCancel = send.channel === 'workbuddy' && send.status === 'queued';
    const canResend = send.failed > 0 && !active;

    const actions = h('div', { class: 'action-row mail-send-actions' });
    if (jobQueued) {
      if (job.deepLink) actions.appendChild(h('a', { class: 'btn btn-ghost btn-sm', href: job.deepLink }, '打开 WorkBuddy'));
      if (job.prompt) actions.appendChild(h('button', { class: 'btn btn-ghost btn-sm', type: 'button', onClick: () => copyOrShow(job.prompt, '指令已复制，可粘贴到 WorkBuddy 发送') }, '复制指令'));
    }
    if (canCancel) {
      actions.appendChild(h('button', { class: 'btn btn-ghost btn-sm', type: 'button', onClick: async (e) => {
        const btn = e.currentTarget;
        if (!confirm('取消后本机 WorkBuddy 就不会再发这条通知（如果还没开始发），已发出的不受影响。确定取消？')) return;
        btn.disabled = true;
        try {
          await api(`/api/mail/sends/${send.id}/cancel`, { method: 'POST', body: {} });
          toast('已取消');
          if (handlers.onCancelled) handlers.onCancelled();
        } catch (err) { toast(err.message || '取消失败', 'err'); btn.disabled = false; }
      } }, '取消发送'));
    }
    if (canResend) {
      actions.appendChild(h('button', { class: 'btn btn-primary btn-sm', type: 'button', onClick: async (e) => {
        const btn = e.currentTarget;
        if (!confirm(`给这个批次未收到的 ${send.failed} 位同学重新发送一次？\n\n会创建一个新的发送批次（原批次记录保留），同主题 10 分钟内已发过的会自动跳过。`)) return;
        btn.disabled = true; btn.textContent = '提交补发…';
        try {
          const res = await api(`/api/mail/sends/${send.id}/resend`, { method: 'POST', body: {} });
          if (handlers.onSwitched) handlers.onSwitched(res);
        } catch (err) {
          toast(err.message || '补发失败', 'err');
          btn.disabled = false; btn.textContent = `补发未收到的 ${send.failed} 位`;
        }
      } }, `补发未收到的 ${send.failed} 位`));
    }

    mount(container,
      h('div', { class: 'mail-send-card' },
        h('div', { class: 'mail-send-head' },
          h('span', { class: 'job-time', text: fmtTime(send.createdAt) }),
          h('span', { class: 'badge', text: send.kindLabel }),
          h('span', { class: 'badge', text: send.channelLabel }),
          h('span', { class: SEND_BADGE[send.status] || 'badge', text: SEND_LABEL[send.status] || send.status })
        ),
        h('div', { class: 'mail-send-subject', text: send.subject }),
        h('div', { class: 'mail-send-nums' },
          h('span', { text: `共 ${send.total} 人` }),
          h('span', { class: 't-green', text: `已发送 ${send.sent}` }),
          send.failed ? h('span', { class: 't-red', text: `未收到 ${send.failed}` }) : null,
          send.skipped ? h('span', { class: 't-orange', text: `防重复跳过 ${send.skipped}` }) : null
        ),
        h('div', { class: 'mail-progress-text' + (send.status === 'failed' || send.status === 'partial' ? ' is-warn' : '') + (send.status === 'done' ? ' is-ok' : ''), text: statusLine(send) }),
        actions.childNodes.length ? actions : null,
        Array.isArray(send.items) && send.items.length ? itemsTableEl(send.items) : null
      )
    );
  }

  /** 轮询一个发送批次，直到终态；容器移除后自动停 */
  function watchSend(sendId, container, opts = {}) {
    async function run(id) {
      if (!container.isConnected) return;
      let data;
      try {
        data = await api(`/api/mail/sends/${id}`);
      } catch (e) {
        if (container.isConnected) mount(container, h('div', { class: 'err', text: e.message || '加载发送进度失败' }));
        return;
      }
      if (!container.isConnected) return;
      renderSendCard(container, data.send, data.job, {
        onSwitched: (res) => {
          if (res.job) openJobModal(res.job);
          toast(res.skipped ? `已提交补发，${res.skipped} 人因 10 分钟内发过同主题邮件被自动跳过` : `已开始补发 ${res.send.total - (res.skipped || 0)} 位未收到的同学`);
          if (opts.onChanged) opts.onChanged();
          run(res.send.id);
        },
        onCancelled: () => {
          if (opts.onChanged) opts.onChanged();
          run(id);
        },
      });
      if (isActiveSend(data.send)) later(() => run(id), data.send.channel === 'smtp' ? 1500 : 3000);
      else if (opts.onDone) opts.onDone(data.send);
    }
    run(sendId);
  }

  /* =====================================================================
   * 顶部：标题 + 子标签
   * ===================================================================== */

  const PANES = [
    { id: 'notice', label: '发通知' },
    { id: 'confirm', label: '信息确认' },
    { id: 'records', label: '汇总与记录' },
    { id: 'settings', label: '发信设置' },
  ];
  const visiblePanes = demo ? PANES.filter((p) => p.id === 'records' || p.id === 'settings') : PANES;
  const tabBtns = {};
  let activeTab = demo ? 'records' : 'notice';

  const heroPanel = h('div', { class: 'panel' },
    h('div', { class: 'hero' },
      h('div', { class: 'hero-title', text: '邮件通知' }),
      h('div', { class: 'hero-meta', text: '直达同学邮箱：普通通知把所有收件人放 BCC 密送、合并只发 1 封（互相看不到）；信息确认给每位同学单独一封带专属链接的邮件，核对 / 修改后自动汇总，可导出 CSV、一键提醒未提交。配了 SMTP 发件账号由服务器直接发送（多账号轮发），没配则交给本机 WorkBuddy 用 AI 邮箱发送。' })
    )
  );
  const quotaPanel = h('div', { class: 'panel mail-quota-panel' },
    h('h3', { class: 'mail-sub-title', text: 'AI 邮箱配额与发送方式（先看这里）' }),
    h('ul', { class: 'mail-quota-list' },
      h('li', {}, h('strong', { text: 'WorkBuddy AI 邮箱平台限制：' }), '每天最多 50 封、每分钟最多 10 次请求、每小时最多 200 次请求（以 WorkBuddy 当时实际额度为准）。配了 SMTP 发件账号时由服务器直连发送，不占用 AI 邮箱配额。'),
      h('li', {}, h('strong', { text: '只占 1 封（整批 BCC 密送，同学之间互相看不到邮箱）：' }), '普通通知（所选收件人全部放 BCC，合并 1 封）、未交提醒（只发给还没交的同学，放 BCC 合并 1 封）、测试邮件（1 封）。'),
      h('li', {}, h('strong', { text: '逐人单独一封、每人占 1 封：' }), '信息确认、确认提醒（每封带本人专属链接，必须单独发给本人）。35 位同学 = 35 封，按每分钟 10 次约需 4 分钟，并消耗当天 35/50 封配额。'),
      h('li', {}, h('strong', { text: '不占配额：' }), '同学点邮件里的专属链接核对并提交，是在本机网页上提交（不再发邮件），不消耗 AI 邮箱配额，也不限提交次数。')
    )
  );
  const tabsBar = h('div', { class: 'seg-tabs mail-tabs' }, visiblePanes.map((p) => {
    const b = h('button', { class: 'seg-tab', type: 'button', 'data-pane': p.id, onClick: () => switchTab(p.id) }, p.label);
    tabBtns[p.id] = b;
    return b;
  }));

  /* =====================================================================
   * ① 发通知
   * ===================================================================== */

  const noticeChannel = h('div', { class: 'notice notice-info' });
  const subjectInput = h('input', { type: 'text', placeholder: '例如：【通知】本周五班会安排', maxlength: '120', autocomplete: 'off' });
  const bodyInput = h('textarea', { rows: '8', maxlength: '5000', placeholder: '邮件正文（纯文本）：空一行分段，正文末尾会自动加上落款「本邮件由「…」通过 ClassCopilot邮件通知（WorkBuddy代发）发出，请勿直接回复。」', spellcheck: 'false' });
  const rcptCount = h('span', { class: 'muted' });
  const rcptBox = h('div', { class: 'rcpt-grid' });
  const noticeResult = h('div', { class: 'mail-result-box', hidden: true });
  let roster = [];
  let selected = new Set();

  function updateRcptCount() {
    const total = roster.length;
    const noMail = roster.filter((r) => !EMAIL_RE.test(r.email || '')).length;
    rcptCount.textContent = total
      ? `已选 ${selected.size} 人 · 名单共 ${total} 人${noMail ? ` · ${noMail} 人缺邮箱（不可选，请先到「班级名单」补全）` : ''}`
      : '名单还是空的，请先到「班级名单」导入同学（每行：学号 姓名 邮箱 手机）。';
  }

  function renderRcptChips() {
    if (!roster.length) {
      mount(rcptBox, h('div', { class: 'empty', text: '还没有同学名单。' }));
      updateRcptCount();
      return;
    }
    mount(rcptBox, ...roster.map((r) => {
      const hasMail = EMAIL_RE.test(r.email || '');
      if (!hasMail) {
        return h('span', { class: 'rcpt-chip is-nomail', title: '缺邮箱或邮箱格式不正确，请先到「班级名单」补全' }, r.name, h('span', { class: 'rcpt-sub', text: '缺邮箱' }));
      }
      return h('button', {
        class: 'rcpt-chip' + (selected.has(r.id) ? ' is-on' : ''), type: 'button', title: r.email,
        onClick: (e) => {
          if (selected.has(r.id)) selected.delete(r.id); else selected.add(r.id);
          e.currentTarget.classList.toggle('is-on', selected.has(r.id));
          updateRcptCount();
        },
      }, r.name);
    }));
    updateRcptCount();
  }

  function selectAllRcpt(on) {
    selected = on ? new Set(roster.filter((r) => EMAIL_RE.test(r.email || '')).map((r) => r.id)) : new Set();
    renderRcptChips();
  }

  const sendBtn = h('button', { class: 'btn btn-primary', type: 'button' }, '发送邮件');
  sendBtn.addEventListener('click', async () => {
    const subject = subjectInput.value.trim();
    const body = bodyInput.value.trim();
    const ids = [...selected];
    if (!subject) return toast('请填写邮件主题', 'err');
    if (!body) return toast('请填写邮件正文', 'err');
    if (!ids.length) return toast('请先选择收件人', 'err');
    const ch = state.meta && state.meta.channel === 'smtp'
      ? `将通过直连 SMTP 发送 1 封 BCC 密送邮件给 ${ids.length} 位同学（收件人全部放密送，互相看不到；不占用 AI 邮箱配额）。`
      : `当前未配置 SMTP，将生成 1 条通知任务：由本机 WorkBuddy 用 AI 邮箱把 ${ids.length} 位同学全部放 BCC 密送，只发 1 封、只占 1 封每日配额（AI 邮箱每天共 50 封）。`;
    if (!confirm(`${ch}\n\n主题：${subject}\n\n确认发送？`)) return;
    sendBtn.disabled = true; sendBtn.textContent = '提交中…';
    try {
      const res = await api('/api/mail/notices', { method: 'POST', body: { subject, body, rosterIds: ids } });
      noticeResult.hidden = false;
      if (res.job) openJobModal(res.job);
      if (res.skipped && res.skipped.length) toast(`已提交：${res.skipped.length} 人因 10 分钟内发过同主题邮件被自动跳过`);
      else toast('已提交发送');
      watchSend(res.send.id, noticeResult, { onChanged: () => { if (!recordsPane.hidden) refreshSends(); } });
    } catch (e) {
      toast(e.message || '发送失败', 'err');
    } finally {
      sendBtn.disabled = false; sendBtn.textContent = '发送邮件';
    }
  });

  const noticePane = h('div', { class: 'mail-pane' },
    h('div', { class: 'panel' },
      h('h2', { text: '发通知' }),
      h('p', { class: 'desc', text: '给选中的同学发一封普通通知邮件：所有收件人放在 BCC 密送，只发 1 封（同学之间看不到邮箱，也看不到还有谁收到）。WorkBuddy AI 邮箱只占 1 封每日配额；配了 SMTP 时由服务器直连发送、不占 AI 邮箱配额。同一主题 10 分钟内已经成功发过的同学会自动跳过，避免手滑重复发；被跳过的同学可在「汇总与记录」里查看。' }),
      noticeChannel,
      h('div', { class: 'field' },
        h('label', {}, '邮件主题', h('span', { class: 'req', text: '*' })),
        subjectInput
      ),
      h('div', { class: 'field' },
        h('label', {}, '正文', h('span', { class: 'req', text: '*' })),
        bodyInput
      ),
      h('div', { class: 'field' },
        h('label', { text: '收件人（点名字选中 / 取消）' }),
        h('div', { class: 'row row-between mail-rcpt-bar' },
          rcptCount,
          h('div', { class: 'action-row' },
            h('button', { class: 'btn btn-ghost btn-sm', type: 'button', onClick: () => selectAllRcpt(true) }, '全选（有邮箱的）'),
            h('button', { class: 'btn btn-ghost btn-sm', type: 'button', onClick: () => selectAllRcpt(false) }, '清空')
          )
        ),
        rcptBox
      ),
      h('div', { class: 'action-row' }, sendBtn),
      noticeResult
    )
  );

  /* =====================================================================
   * ② 信息确认
   * ===================================================================== */

  const cTitle = h('input', { type: 'text', placeholder: '例如：2026 年秋季学生信息核对', maxlength: '120', autocomplete: 'off' });
  const cIntro = h('textarea', { rows: '2', maxlength: '800', placeholder: '邮件开头的说明（选填）：例如 请核对下面与你相关的信息，有误请直接修改后提交（可留空）', spellcheck: 'false' });
  const cDeadline = h('input', { type: 'text', placeholder: '例如：12 月 31 日 18:00（选填，自由文本，显示在邮件和反馈页里）', maxlength: '80', autocomplete: 'off' });
  const cTable = h('textarea', {
    rows: '8', maxlength: '200000', spellcheck: 'false',
    placeholder: '从 Excel 直接复制粘贴：第一行是表头，之后每行一位同学\n第一列需为姓名（要与班级名单里的姓名完全一致）\n列之间用 Tab（Excel 复制自带）或逗号分隔\n例如：\n姓名\t学号\t手机号\t宿舍\n张三\tM2026001\t13800138000\t1 号楼 201\n李四\tM2026002\t13900139000\t1 号楼 202',
  });
  const parseBtn = h('button', { class: 'btn btn-ghost', type: 'button' }, '解析与预览');
  const createBtn = h('button', { class: 'btn btn-primary', type: 'button' }, '创建并发送确认邮件');
  const previewBox = h('div');
  const cResult = h('div', { class: 'mail-result-box', hidden: true });
  let parsed = null;
  let parsedSourceText = ''; // 解析时的表格原文：创建前比对表格是否又被改过
  let fieldsState = []; // 与 parsed.headers 对齐：{ type, required, optionsText }

  function buildFieldsBox() {
    return h('div', { class: 'mail-fields' }, parsed.headers.map((header, i) => {
      if (isFixedColumn(i, header)) {
        return h('div', { class: 'mail-col-row is-fixed' },
          h('div', { class: 'mail-col-name', text: header || '（空表头）' }),
          h('span', { class: 'badge', text: '固定 · 不可修改' }),
          h('span', { class: 'hint', text: i === 0 ? '第 1 列（姓名）默认只读，不可设防呆' : '「学号」列锁定只读，不可设防呆' })
        );
      }
      const st = fieldsState[i] || (fieldsState[i] = { type: '', required: false, optionsText: '' });
      const typeSel = h('select', { class: 'mail-select' }, TYPE_OPTIONS.map((t) => h('option', { value: t.key, text: t.label })));
      typeSel.value = st.type || '';
      const optionsInput = h('input', { type: 'text', class: 'mail-col-opt', placeholder: '可选项，用逗号分隔，例如：男, 女', maxlength: '600', value: st.optionsText || '' });
      const optionsWrap = h('div', { class: 'mail-col-opt-wrap' + (st.type === 'select' ? '' : ' hidden') }, h('span', { class: 'hint', text: '选项：' }), optionsInput);
      const reqBox = h('input', { type: 'checkbox', checked: !!st.required });
      const reqLabel = h('label', { class: 'check' + (st.type ? '' : ' hidden') }, reqBox, '必填（不能留空）');
      typeSel.addEventListener('change', () => {
        st.type = typeSel.value;
        optionsWrap.classList.toggle('hidden', st.type !== 'select');
        reqLabel.classList.toggle('hidden', !st.type);
      });
      optionsInput.addEventListener('input', () => { st.optionsText = optionsInput.value; });
      reqBox.addEventListener('change', () => { st.required = reqBox.checked; });
      return h('div', { class: 'mail-col-row' },
        h('div', { class: 'mail-col-name', text: header || '（空表头）' }),
        typeSel,
        optionsWrap,
        reqLabel
      );
    }));
  }

  function renderPreview() {
    if (!parsed) { mount(previewBox); return; }
    const previewRows = parsed.previewRows || [];
    mount(previewBox,
      h('div', { class: 'mail-parse-summary' },
        h('span', { class: 'badge badge-brand', text: `表格：${parsed.headers.length} 列 · ${parsed.rowCount} 行` }),
        h('span', { class: 'badge badge-ok', text: `匹配到名单 ${parsed.matched.length} 人` }),
        h('span', { class: 'badge badge-brand', text: `可发送 ${parsed.sendableCount} 人` }),
        parsed.unmatched.length ? h('span', { class: 'badge badge-warn', text: `未匹配 ${parsed.unmatched.length} 行（跳过）` }) : null,
        parsed.missingEmail.length ? h('span', { class: 'badge badge-warn', text: `缺邮箱 ${parsed.missingEmail.length} 人（跳过）` }) : null
      ),
      parsed.unmatched.length ? h('div', { class: 'hint', text: `未匹配到名单、会被跳过的行：${parsed.unmatched.map((u) => u.name || '（空）').join('、')}` }) : null,
      parsed.missingEmail.length ? h('div', { class: 'hint', text: `名单里这些同学缺邮箱（或邮箱格式不对），不会发给他们：${parsed.missingEmail.join('、')}` }) : null,
      h('div', { class: 'table-wrap mail-preview-table' }, h('table', {},
        h('thead', {}, h('tr', {}, parsed.headers.map((hd, i) => h('th', { text: hd || `第 ${i + 1} 列` })))),
        h('tbody', {}, previewRows.map((row) => h('tr', {}, row.map((cell) => h('td', { text: cell || '—' })))))
      )),
      h('div', { class: 'hint', text: previewRows.length < parsed.rowCount ? `（仅预览前 ${previewRows.length} 行，共 ${parsed.rowCount} 行）` : '（以上为全部行）' }),
      h('h3', { class: 'mail-sub-title', text: '字段防呆（可选）' }),
      h('p', { class: 'desc', text: '给每列选一个校验类型：同学在反馈页提交时，前端和服务端都会校验，填错会提示并拦截。第 1 列姓名和「学号」列固定只读、不可设校验。' }),
      buildFieldsBox()
    );
  }

  parseBtn.addEventListener('click', async () => {
    const text = cTable.value;
    if (!text.trim()) return toast('请先粘贴表格（从 Excel 直接复制即可）', 'err');
    parseBtn.disabled = true; parseBtn.textContent = '解析中…';
    try {
      const res = await api('/api/mail/confirm/parse', { method: 'POST', body: { table: text } });
      const prevByHeader = new Map();
      if (parsed) parsed.headers.forEach((hd, i) => { if (fieldsState[i]) prevByHeader.set(hd, fieldsState[i]); });
      parsed = res;
      parsedSourceText = text;
      fieldsState = res.headers.map((hd) => prevByHeader.get(hd) || { type: '', required: false, optionsText: '' });
      renderPreview();
      toast(`解析完成：匹配到 ${res.matched.length} 人（可发送 ${res.sendableCount} 人）`);
    } catch (e) {
      toast(e.message || '解析失败', 'err');
    } finally {
      parseBtn.disabled = false; parseBtn.textContent = '解析与预览';
    }
  });

  createBtn.addEventListener('click', async () => {
    const title = cTitle.value.trim();
    const intro = cIntro.value.trim();
    const deadline = cDeadline.value.trim();
    if (!title) return toast('请填写确认事项标题', 'err');
    if (!parsed || !cTable.value.trim()) return toast('请先粘贴表格并点「解析与预览」', 'err');
    if (!parsed.sendableCount) return toast('表格里没有能匹配到名单且有邮箱的同学，无法发送', 'err');
    if (cTable.value.trim() !== parsedSourceText) return toast('表格内容改过了，请重新点一次「解析与预览」再创建', 'err');
    let badSelect = '';
    const fields = parsed.headers.map((hd, i) => {
      if (isFixedColumn(i, hd)) return null;
      const st = fieldsState[i] || {};
      if (!st.type) return null;
      if (st.type === 'text') return { type: 'text', required: !!st.required };
      if (st.type === 'select') {
        const options = String(st.optionsText || '').split(/[,，、\n]/).map((s) => s.trim()).filter(Boolean);
        if (!options.length) { badSelect = hd || `第 ${i + 1} 列`; return null; }
        return { type: 'select', required: !!st.required, options };
      }
      return { type: st.type, required: !!st.required };
    });
    if (badSelect) return toast(`「${badSelect}」选了「下拉选择」，请填写可选项（用逗号分隔）`, 'err');
    const usesSmtp = state.meta && state.meta.channel === 'smtp';
    const who = `将向 ${parsed.sendableCount} 位同学各发一封信息确认邮件（含本人专属核对链接，每人只看到自己那一行）`;
    const how = usesSmtp
      ? `直连 SMTP（${state.meta.smtpCount} 个账号轮发，不占 AI 邮箱配额）`
      : `WorkBuddy AI 邮箱（本机 WorkBuddy 逐人发送，共 ${parsed.sendableCount} 封，约占 ${parsed.sendableCount} 封每日配额 / 共 50 封）`;
    if (!confirm(`${who}。\n\n确认事项：${title}\n发送通道：${how}\n\n确认创建并发送？`)) return;
    createBtn.disabled = true; createBtn.textContent = '创建中…';
    try {
      const tableText = cTable.value;
      const res = await api('/api/mail/confirm/campaigns', { method: 'POST', body: { title, intro, deadline, table: tableText, fields } });
      const notes = [`已创建信息确认「${title}」，创建时匹配到 ${res.send.total} 人`];
      if (res.unmatched && res.unmatched.length) notes.push(`未匹配跳过 ${res.unmatched.length} 行（${res.unmatched.join('、')}）`);
      if (res.missingEmail && res.missingEmail.length) notes.push(`缺邮箱跳过 ${res.missingEmail.length} 人（${res.missingEmail.join('、')}）`);
      notes.push('到「汇总与记录」查看确认进度、导出 CSV 或提醒未提交。');
      cResult.hidden = false;
      mount(cResult,
        h('div', { class: 'notice notice-ok', text: notes.join('；') }),
        h('div', { class: 'mail-result-box' })
      );
      const box = cResult.querySelector('.mail-result-box');
      if (res.job) openJobModal(res.job);
      toast(`已创建信息确认「${title}」`);
      watchSend(res.send.id, box, { onChanged: () => { if (!recordsPane.hidden) refreshCampaigns(); } });
      // 清空表格，避免手滑重复创建同一批
      cTable.value = ''; parsed = null; parsedSourceText = ''; fieldsState = [];
      mount(previewBox);
    } catch (e) {
      toast(e.message || '创建失败', 'err');
    } finally {
      createBtn.disabled = false; createBtn.textContent = '创建并发送确认邮件';
    }
  });

  const confirmPane = h('div', { class: 'mail-pane', hidden: true },
    h('div', { class: 'panel' },
      h('h2', { text: '信息确认' }),
      h('p', { class: 'desc', text: '把需要每位同学核对的信息（比如手机号、宿舍、身份证号、银行卡号）整理成表格粘贴进来：每位同学只会收到「表头 + 自己那一行」和一封带专属链接的邮件（逐人单独一封，35 位同学 = 35 封，走 AI 邮箱时占 35 封每日配额）；同学点开链接核对，没改就直接「已确认」，改了就能看到「需修改」和改动内容。同学点链接提交核对结果是在本机网页上提交，不再发邮件、不占 AI 邮箱配额。' }),
      h('div', { class: 'field' },
        h('label', {}, '确认事项标题', h('span', { class: 'req', text: '*' })),
        cTitle
      ),
      h('div', { class: 'field' },
        h('label', { text: '邮件开头说明（选填）' }),
        cIntro
      ),
      h('div', { class: 'field' },
        h('label', { text: '截止时间（选填，自由文本）' }),
        cDeadline
      )
    ),
    h('div', { class: 'panel' },
      h('h2', { text: '粘贴表格' }),
      h('p', { class: 'desc', text: '从 Excel / WPS 选中区域复制，直接粘贴到下面。第一行是表头，之后每行一位同学；第一列是姓名（要和班级名单里的姓名一致，否则该行跳过）；列之间用 Tab、逗号或两个以上空格分隔；同一人出现多行只取第一行。' }),
      h('div', { class: 'field' }, cTable),
      h('div', { class: 'action-row' },
        parseBtn,
        createBtn,
        h('span', { class: 'hint', text: '先「解析与预览」核对匹配人数、设置字段防呆，再创建发送。' })
      ),
      previewBox,
      cResult
    )
  );

  /* =====================================================================
   * ③ 汇总与记录
   * ===================================================================== */

  const remindResultBox = h('div', { class: 'mail-remind-result', hidden: true });
  const campaignsBox = h('div', { class: 'mail-rec-box' }, h('div', { class: 'empty', text: '加载中…' }));
  const sendsBox = h('div', { class: 'mail-rec-box' }, h('div', { class: 'empty', text: '加载中…' }));

  let campaignList = [];
  let campaignListSig = '';
  let campaignsBusy = false;
  let sendsList = [];
  let sendsSig = '';
  let sendsBusy = false;
  const expandedCampaigns = new Set();
  const campaignCache = new Map();
  const campaignDetailSig = {};
  const expandedSends = new Set();
  const sendCache = new Map();
  const sendDetailSig = {};

  function summaryText(d) {
    const { campaign: cp, stats, rows } = d;
    const lines = [`【信息确认】${cp.title}`];
    lines.push(`共 ${stats.total} 人：已确认 ${stats.ok} 人 · 需修改 ${stats.change} 人 · 未回复 ${stats.unreplied} 人`);
    if (cp.deadline) lines.push(`截止时间：${cp.deadline}`);
    const changed = rows.filter((r) => r.choice === 'change');
    if (changed.length) {
      lines.push('', '需修改：');
      for (const r of changed) {
        const diffs = [];
        (r.changed || []).forEach((c, i) => {
          if (c) diffs.push(`${cp.headers[i]}：${r.orig[i] || '（空）'} → ${(r.filled || [])[i] || '（空）'}`);
        });
        lines.push(`- ${r.name}${r.studentNo ? `（${r.studentNo}）` : ''}：${diffs.join('；')}${r.comment ? `；留言：${r.comment}` : ''}`);
      }
    }
    const unreplied = rows.filter((r) => !r.choice);
    if (unreplied.length) lines.push('', `未回复（${unreplied.length} 人）：${unreplied.map((r) => r.name).join('、')}`);
    const oks = rows.filter((r) => r.choice === 'ok');
    if (oks.length) lines.push('', `已确认（${oks.length} 人）：${oks.map((r) => r.name).join('、')}`);
    return lines.join('\n');
  }

  function notConfirmedList(cp, rows) {
    const pend = rows.filter((r) => r.choice !== 'ok');
    return `「${cp.title}」还没确认的同学（${pend.length} 人）：\n${pend.map((r) => `${r.name}${r.choice === 'change' ? '（需修改）' : '（未回复）'}`).join('、')}`;
  }

  function campaignDetailInner(id) {
    const d = campaignCache.get(id);
    if (!d) return h('div', { class: 'mail-detail-inner' }, h('div', { class: 'empty', text: '明细加载中…' }));
    const { campaign: cp, stats, rows } = d;
    const cols = [];
    cp.headers.forEach((hd, i) => {
      if (i === 0) return;
      if (String(hd).replace(/\s/g, '') === '学号') return;
      cols.push(i);
    });
    const head = ['姓名', '学号', ...cols.map((i) => cp.headers[i] || `第 ${i + 1} 列`), '结果', '留言', '更新时间'];
    const bodyRows = rows.map((r) => {
      const vals = (r.filled && r.filled.length === cp.headers.length) ? r.filled : r.orig;
      const tds = [h('td', { text: r.name }), h('td', { class: 'muted', text: r.studentNo || '—' })];
      for (const i of cols) {
        const changed = !!(r.changed && r.changed[i]);
        const v = String(vals[i] ?? '');
        tds.push(h('td', {
          class: changed ? 'mail-changed' : '',
          title: changed ? `原值：${r.orig[i] || '（空）'}` : '',
          text: v || '—',
        }));
      }
      const badge = r.choice === 'ok'
        ? h('span', { class: 'badge badge-ok', text: '已确认' })
        : r.choice === 'change'
          ? h('span', { class: 'badge badge-warn', text: '需修改' })
          : h('span', { class: 'badge', text: '未回复' });
      tds.push(h('td', {}, badge), h('td', { class: 'mail-comment-cell', text: r.comment || '' }), h('td', { class: 'muted nowrap', text: r.updatedAt ? fmtTime(r.updatedAt) : '' }));
      return h('tr', {}, tds);
    });
    return h('div', { class: 'mail-detail-inner' },
      h('div', { class: 'mail-cmp-stats' },
        h('span', { class: 'badge badge-ok', text: `已确认 ${stats.ok}` }),
        h('span', { class: 'badge badge-warn', text: `需修改 ${stats.change}` }),
        h('span', { class: 'badge', text: `未回复 ${stats.unreplied}` }),
        h('span', { class: 'badge', text: `共 ${stats.total} 人` }),
        cp.deadline ? h('span', { class: 'hint', text: `截止：${cp.deadline}` }) : null
      ),
      h('div', { class: 'action-row mail-detail-actions' },
        h('button', { class: 'btn btn-ghost btn-sm', type: 'button', onClick: () => copyOrShow(summaryText(d), '汇总文字已复制') }, '复制汇总（文字）'),
        h('button', { class: 'btn btn-ghost btn-sm', type: 'button', onClick: () => copyOrShow(notConfirmedList(cp, rows), '未提交名单已复制') }, '复制未提交名单')
      ),
      h('div', { class: 'hint', text: '橙色底纹 = 同学改过的格子，鼠标停在上面可看原值；「留言」是同学在反馈页填的备注。' }),
      h('div', { class: 'table-wrap' }, h('table', { class: 'mail-detail-table' },
        h('thead', {}, h('tr', {}, head.map((t) => h('th', { text: t })))),
        h('tbody', {}, bodyRows)
      ))
    );
  }

  function campaignRow(c) {
    const unreplied = Math.max(0, c.total - c.ok - c.change);
    const open = expandedCampaigns.has(c.id);
    const actions = h('div', { class: 'job-actions' },
      h('button', { class: 'btn btn-ghost btn-sm', type: 'button', onClick: () => toggleCampaign(c) }, open ? '收起明细' : '查看明细'),
      h('a', { class: 'btn btn-ghost btn-sm', href: `/api/mail/campaigns/${c.id}/csv`, download: `信息确认-${String(c.title || '').replace(/[\\/:*?"<>|\r\n]/g, '_')}.csv` }, '导出 CSV'),
      ...writable(h('button', {
        class: 'btn btn-primary btn-sm', type: 'button', disabled: c.total - c.ok <= 0,
        title: c.total - c.ok <= 0 ? '所有同学都已确认' : '',
        onClick: (e) => remindCampaign(c, e.currentTarget),
      }, '提醒未提交')),
      ...writable(h('button', { class: 'btn btn-danger-ghost btn-sm', type: 'button', onClick: () => deleteCampaign(c) }, '删除'))
    );
    const metaBits = [fmtTime(c.createdAt), c.createdBy ? `创建人 ${c.createdBy}` : ''].filter(Boolean).join(' · ');
    return h('div', { class: 'mail-cmp' },
      h('div', { class: 'job-row' },
        h('div', { class: 'job-main' },
          h('div', { class: 'job-line' },
            h('span', { class: 'job-title', text: c.title }),
            h('span', { class: 'badge badge-ok', text: `已确认 ${c.ok}` }),
            h('span', { class: 'badge badge-warn', text: `需修改 ${c.change}` }),
            h('span', { class: 'badge', text: `未回复 ${unreplied}` }),
            h('span', { class: 'badge', text: `共 ${c.total} 人` }),
            c.deadline ? h('span', { class: 'badge', text: `截止：${c.deadline}` }) : null
          ),
          h('div', { class: 'job-receipt muted', text: `主题：【请确认】${c.title}${metaBits ? ` · ${metaBits}` : ''}` })
        ),
        actions
      ),
      open ? h('div', { class: 'mail-detail' }, campaignDetailInner(c.id)) : null
    );
  }

  function renderCampaigns() {
    if (!campaignList.length) {
      mount(campaignsBox, h('div', { class: 'empty', text: '还没有信息确认任务。到「信息确认」页粘贴表格，创建第一个确认任务。' }));
      return;
    }
    mount(campaignsBox, h('div', { class: 'job-list' }, campaignList.map(campaignRow)));
  }

  async function refreshCampaigns(force) {
    if (campaignsBusy) return;
    campaignsBusy = true;
    try {
      let list;
      try {
        list = (await api('/api/mail/campaigns')).campaigns;
      } catch (e) {
        if (!campaignList.length) mount(campaignsBox, h('div', { class: 'empty', text: e.message || '加载失败' }));
        return;
      }
      let detailChanged = false;
      for (const id of [...expandedCampaigns]) {
        if (!list.some((c) => c.id === id)) { expandedCampaigns.delete(id); campaignCache.delete(id); detailChanged = true; continue; }
        try {
          const d = await api(`/api/mail/campaigns/${id}`);
          const sig = JSON.stringify(d);
          if (campaignDetailSig[id] !== sig) { campaignDetailSig[id] = sig; campaignCache.set(id, d); detailChanged = true; }
        } catch {
          campaignCache.delete(id); expandedCampaigns.delete(id); detailChanged = true;
        }
      }
      const sig = JSON.stringify(list);
      if (!force && sig === campaignListSig && !detailChanged) return;
      campaignListSig = sig;
      campaignList = list;
      renderCampaigns();
    } finally {
      campaignsBusy = false;
    }
  }

  async function toggleCampaign(c) {
    if (expandedCampaigns.has(c.id)) {
      expandedCampaigns.delete(c.id);
      renderCampaigns();
      return;
    }
    expandedCampaigns.add(c.id);
    campaignCache.delete(c.id);
    campaignDetailSig[c.id] = '';
    renderCampaigns();
    await refreshCampaigns(true);
  }

  async function deleteCampaign(c) {
    if (!confirm(`删除信息确认「${c.title}」？\n\n已经收到的同学反馈（已确认 / 需修改 / 留言）会一并删除，不可恢复；对应的邮件里旧链接也会失效。`)) return;
    try {
      await api(`/api/mail/campaigns/${c.id}`, { method: 'DELETE' });
      expandedCampaigns.delete(c.id); campaignCache.delete(c.id);
      toast(`已删除「${c.title}」`);
      await refreshCampaigns(true);
    } catch (e) {
      toast(e.message || '删除失败', 'err');
    }
  }

  async function remindCampaign(c, btn) {
    const unreplied = Math.max(0, c.total - c.ok - c.change);
    const targets = unreplied + c.change;
    if (!targets) return toast('所有同学都已确认，没有需要提醒的人', 'err');
    const quotaNote = state.meta && state.meta.channel === 'workbuddy' ? `；走 AI 邮箱时逐人一封，共占 ${targets} 封每日配额` : '';
    if (!confirm(`给「${c.title}」里还没确认的 ${targets} 位同学发提醒邮件？\n\n其中 未回复 ${unreplied} 人、需修改 ${c.change} 人；提醒邮件每人一封、沿用各自原来的专属链接${quotaNote}，10 分钟内已提醒过的会自动跳过。`)) return;
    btn.disabled = true; btn.textContent = '提交中…';
    try {
      const res = await api(`/api/mail/campaigns/${c.id}/remind`, { method: 'POST', body: {} });
      remindResultBox.hidden = false;
      mount(remindResultBox,
        h('div', { class: 'mail-watch-title', text: `提醒「${c.title}」· ${fmtTime(new Date().toISOString())}` }),
        h('div', { class: 'mail-result-box' })
      );
      const box = remindResultBox.querySelector('.mail-result-box');
      if (res.job) openJobModal(res.job);
      if (res.skipped) toast(`已提交提醒：${res.skipped} 人因 10 分钟内收到过同主题邮件被自动跳过`);
      else toast(`已给 ${res.targetCount} 位同学提交提醒`);
      watchSend(res.send.id, box, { onChanged: () => refreshSends() });
      remindResultBox.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      await refreshSends();
    } catch (e) {
      toast(e.message || '提醒失败', 'err');
    } finally {
      btn.disabled = false; btn.textContent = '提醒未提交';
    }
  }

  function sendDetailInner(s) {
    const d = sendCache.get(s.id);
    if (!d) return h('div', { class: 'mail-detail-inner' }, h('div', { class: 'empty', text: '明细加载中…' }));
    const full = d.send;
    const items = full.items || [];
    const job = d.job || s.job || null;
    return h('div', { class: 'mail-detail-inner' },
      full.body ? h('div', { class: 'mail-body-preview', text: `正文：\n${full.body}` }) : null,
      job && job.receipt && job.receipt.detail ? h('div', { class: 'hint', text: `本机 WorkBuddy 回执：${job.receipt.detail}` }) : null,
      items.length ? itemsTableEl(items) : h('div', { class: 'empty', text: '没有收件人明细。' })
    );
  }

  async function resendSend(s, btn) {
    if (!confirm(`给「${s.subject}」未收到的 ${s.failed} 位同学重新发送一次？\n\n会创建一个新的发送批次（原批次记录保留），同主题 10 分钟内已发过的会自动跳过。`)) return;
    const old = btn.textContent;
    btn.disabled = true; btn.textContent = '提交补发…';
    try {
      const res = await api(`/api/mail/sends/${s.id}/resend`, { method: 'POST', body: {} });
      if (res.job) openJobModal(res.job);
      toast(res.skipped ? `已提交补发，${res.skipped} 人因 10 分钟内发过同主题邮件被自动跳过` : `已开始补发 ${res.send.total - (res.skipped || 0)} 位未收到的同学`);
      await refreshSends(true);
      await refreshCampaigns(true);
    } catch (e) {
      toast(e.message || '补发失败', 'err');
      btn.disabled = false; btn.textContent = old;
    }
  }

  async function cancelSendFromList(s, btn) {
    if (!confirm('取消后本机 WorkBuddy 就不会再发这条通知（如果还没开始发），已发出的不受影响。确定取消？')) return;
    btn.disabled = true;
    try {
      await api(`/api/mail/sends/${s.id}/cancel`, { method: 'POST', body: {} });
      toast('已取消');
      await refreshSends(true);
    } catch (e) {
      toast(e.message || '取消失败', 'err');
      btn.disabled = false;
    }
  }

  async function toggleSend(id) {
    if (expandedSends.has(id)) {
      expandedSends.delete(id);
      renderSends();
      return;
    }
    expandedSends.add(id);
    sendCache.delete(id);
    sendDetailSig[id] = '';
    renderSends();
    try {
      const d = await api(`/api/mail/sends/${id}`);
      sendCache.set(id, d);
      sendDetailSig[id] = JSON.stringify(d);
    } catch (e) {
      expandedSends.delete(id);
      toast(e.message || '加载失败', 'err');
    }
    renderSends();
  }

  function sendRow(s) {
    const open = expandedSends.has(s.id);
    const active = isActiveSend(s);
    const job = s.job || null;
    const jobQueued = job && job.status === 'queued';
    const actions = h('div', { class: 'job-actions' },
      h('button', { class: 'btn btn-ghost btn-sm', type: 'button', onClick: () => toggleSend(s.id) }, open ? '收起明细' : '查看明细')
    );
    if (s.failed > 0 && !active && !demo) {
      actions.appendChild(h('button', { class: 'btn btn-primary btn-sm', type: 'button', onClick: (e) => resendSend(s, e.currentTarget) }, `补发未收到的 ${s.failed} 位`));
    }
    if (s.channel === 'workbuddy' && s.status === 'queued' && !demo) {
      actions.appendChild(h('button', { class: 'btn btn-ghost btn-sm', type: 'button', onClick: (e) => cancelSendFromList(s, e.currentTarget) }, '取消'));
    }
    if (jobQueued) {
      if (job.deepLink) actions.appendChild(h('a', { class: 'btn btn-ghost btn-sm', href: job.deepLink }, '打开 WorkBuddy'));
      if (job.prompt) actions.appendChild(h('button', { class: 'btn btn-ghost btn-sm', type: 'button', onClick: () => copyOrShow(job.prompt, '指令已复制，可粘贴到 WorkBuddy 发送') }, '复制指令'));
    }
    const metaBits = [
      `共 ${s.total} 人`,
      `已发送 ${s.sent}`,
      s.failed ? `未收到 ${s.failed}` : '',
      s.skipped ? `防重复跳过 ${s.skipped}` : '',
      s.error ? `备注：${s.error}` : '',
    ].filter(Boolean).join(' · ');
    return h('div', { class: 'mail-cmp' },
      h('div', { class: 'job-row' },
        h('div', { class: 'job-main' },
          h('div', { class: 'job-line' },
            h('span', { class: 'job-time', text: fmtTime(s.createdAt) }),
            h('span', { class: 'badge', text: s.kindLabel }),
            h('span', { class: 'badge', text: s.channelLabel }),
            h('span', { class: SEND_BADGE[s.status] || 'badge', text: SEND_LABEL[s.status] || s.status }),
            h('span', { class: 'job-title', text: s.subject })
          ),
          h('div', { class: 'job-receipt', text: metaBits }),
          jobQueued ? h('div', { class: 'job-receipt muted', text: '等待本机 WorkBuddy 执行并写回回执…' }) : null
        ),
        actions
      ),
      open ? h('div', { class: 'mail-detail' }, sendDetailInner(s)) : null
    );
  }

  function renderSends() {
    if (!sendsList.length) {
      mount(sendsBox, h('div', { class: 'empty', text: '还没有发送记录。' }));
      return;
    }
    mount(sendsBox, h('div', { class: 'job-list' }, sendsList.map(sendRow)));
  }

  async function refreshSends(force) {
    if (sendsBusy) return;
    sendsBusy = true;
    try {
      let list;
      try {
        list = (await api('/api/mail/sends?limit=30')).sends;
      } catch (e) {
        if (!sendsList.length) mount(sendsBox, h('div', { class: 'empty', text: e.message || '加载失败' }));
        return;
      }
      let detailChanged = false;
      for (const id of [...expandedSends]) {
        if (!list.some((s) => s.id === id)) { expandedSends.delete(id); sendCache.delete(id); detailChanged = true; continue; }
        try {
          const d = await api(`/api/mail/sends/${id}`);
          const sig = JSON.stringify(d);
          if (sendDetailSig[id] !== sig) { sendDetailSig[id] = sig; sendCache.set(id, d); detailChanged = true; }
        } catch {
          sendCache.delete(id); expandedSends.delete(id); detailChanged = true;
        }
      }
      const sig = JSON.stringify(list);
      if (!force && sig === sendsSig && !detailChanged) return;
      sendsSig = sig;
      sendsList = list;
      renderSends();
    } finally {
      sendsBusy = false;
    }
  }

  let recordsPollStarted = false;
  function startRecordsPoll() {
    if (recordsPollStarted) return;
    recordsPollStarted = true;
    (async function loop() {
      if (!el.isConnected) return;
      if (!recordsPane.hidden) {
        try { await refreshCampaigns(); } catch { /* 忽略轮询失败 */ }
        try { await refreshSends(); } catch { /* 忽略轮询失败 */ }
      }
      later(loop, 3500);
    })();
  }

  const recordsPane = h('div', { class: 'mail-pane', hidden: true },
    h('div', { class: 'panel' },
      h('h2', { text: '信息确认 · 汇总' }),
      h('p', { class: 'desc', text: '同学通过邮件里的专属链接核对 / 修改后，这里会自动更新（每 3~4 秒刷新一次）：已确认 = 没改任何内容直接提交；需修改 = 改过内容或留了言；未回复 = 还没点链接提交。' }),
      remindResultBox,
      campaignsBox
    ),
    h('div', { class: 'panel' },
      h('h2', { text: '发送记录' }),
      h('p', { class: 'desc', text: `最近 30 个发送批次（普通通知 BCC 合并 1 封、信息确认与确认提醒逐人一封）。直连 SMTP 逐人发送时每封间隔约 2.5 秒（普通通知只发 1 封），进度自动刷新；未收到的同学可以一键补发（同主题 10 分钟内发过的会自动跳过），AI 邮箱排队中的任务可以取消。` }),
      sendsBox
    )
  );

  /* =====================================================================
   * ④ 发信设置
   * ===================================================================== */

  const settingsChannel = h('div', { class: 'notice notice-info' });
  const accList = h('div', { class: 'mail-acc-list', hidden: true });
  const accEmpty = h('div', { class: 'empty', text: '加载中…' });
  const formTitle = h('h3', { class: 'mail-sub-title', text: '添加 SMTP 发件账号' });
  const fLabel = h('input', { type: 'text', placeholder: '账号备注名，例如：班长 QQ 邮箱（选填，默认取邮箱前缀）', maxlength: '30', autocomplete: 'off' });
  const fHost = h('input', { type: 'text', placeholder: 'SMTP 服务器，例如 smtp.qq.com', maxlength: '120', autocomplete: 'off', spellcheck: 'false' });
  const fPort = h('input', { type: 'number', min: '1', max: '65535', placeholder: '465', value: '465' });
  const fSecureSsl = h('input', { type: 'radio', name: 'mailSecure', value: '1', checked: true });
  const fSecureStart = h('input', { type: 'radio', name: 'mailSecure', value: '0' });
  const fUser = h('input', { type: 'text', placeholder: '发件邮箱完整地址，例如 12345@qq.com', maxlength: '120', autocomplete: 'off', spellcheck: 'false' });
  const fPass = h('input', { type: 'password', placeholder: 'SMTP 授权码 / 密码（QQ、163 邮箱填授权码，不是登录密码）', maxlength: '300', autocomplete: 'new-password' });
  const fEnabled = h('input', { type: 'checkbox', checked: true });
  const saveAccBtn = h('button', { class: 'btn btn-primary', type: 'button' }, '添加发件账号');
  const cancelEditBtn = h('button', { class: 'btn btn-ghost hidden', type: 'button' }, '取消编辑');
  const accForm = h('div', { class: 'mat-form' },
    formTitle,
    h('div', { class: 'form-grid' },
      h('div', { class: 'field' }, h('label', { text: '备注名（选填）' }), fLabel)
    ),
    h('div', { class: 'hint', text: '发件人显示名固定为「ClassCopilot邮件通知」（不可修改）；邮件末尾统一带「ClassCopilot邮件通知（WorkBuddy代发）」落款。' }),
    h('div', { class: 'form-grid' },
      h('div', { class: 'field' }, h('label', {}, 'SMTP 服务器', h('span', { class: 'req', text: '*' })), fHost),
      h('div', { class: 'field' }, h('label', {}, '端口', h('span', { class: 'req', text: '*' })), fPort)
    ),
    h('div', { class: 'field' },
      h('label', { text: '加密方式' }),
      h('div', { class: 'mat-radio-row' },
        h('label', { class: 'mat-radio' }, fSecureSsl, ' SSL/TLS 直连（常用端口 465，QQ / 163 邮箱选这个）'),
        h('label', { class: 'mat-radio' }, fSecureStart, ' STARTTLS 升级加密（常用端口 587，Gmail / 学校邮箱常用）')
      )
    ),
    h('div', { class: 'form-grid' },
      h('div', { class: 'field' }, h('label', {}, '发件邮箱账号', h('span', { class: 'req', text: '*' })), fUser),
      h('div', { class: 'field' }, h('label', {}, '授权码 / 密码', h('span', { class: 'req', text: '*' })), fPass)
    ),
    h('div', { class: 'field' },
      h('label', { class: 'check' }, fEnabled, ' 启用（参与轮发；停用后不参与发送，但配置保留）')
    ),
    h('div', { class: 'action-row' }, saveAccBtn, cancelEditBtn),
    h('div', { class: 'hint', text: '授权码只保存在本机数据库里，页面不再回显；编辑时留空表示不修改。QQ 邮箱：网页版「设置 → 账户 → POP3/IMAP/SMTP 服务」开启 SMTP 并生成授权码；163 邮箱类似。' })
  );

  let accounts = [];
  let editingId = null;

  function secureOf() { return fSecureSsl.checked; }

  function setSecure(secure) {
    fSecureSsl.checked = !!secure;
    fSecureStart.checked = !secure;
  }
  fSecureSsl.addEventListener('change', () => { if (fSecureSsl.checked && (fPort.value === '587' || !fPort.value)) fPort.value = '465'; });
  fSecureStart.addEventListener('change', () => { if (fSecureStart.checked && (fPort.value === '465' || !fPort.value)) fPort.value = '587'; });

  function resetAccForm() {
    editingId = null;
    fLabel.value = ''; fHost.value = ''; fPort.value = '465'; setSecure(true);
    fUser.value = ''; fPass.value = ''; fEnabled.checked = true;
    fPass.placeholder = 'SMTP 授权码 / 密码（QQ、163 邮箱填授权码，不是登录密码）';
    formTitle.textContent = '添加 SMTP 发件账号';
    saveAccBtn.disabled = false;
    saveAccBtn.textContent = '添加发件账号';
    cancelEditBtn.classList.add('hidden');
  }

  function accRow(a) {
    const tr = testResults[a.id] || null;
    const line = h('div', { class: 'mail-acc-line' },
      h('span', { class: 'mail-acc-label', text: a.label || a.username }),
      h('span', { class: 'mail-acc-user', text: a.username }),
      a.enabled ? h('span', { class: 'badge badge-ok', text: '启用 · 参与轮发' }) : h('span', { class: 'badge', text: '已停用' })
    );
    return h('div', { class: 'mail-acc' },
      h('div', { class: 'mail-acc-main' },
        line,
        h('div', { class: 'mail-acc-meta', text: `${a.host}:${a.port} · ${a.secure ? 'SSL/TLS 直连' : 'STARTTLS 升级加密'} · 发件人显示名：ClassCopilot邮件通知` }),
        tr ? h('div', { class: tr.ok ? 'mail-acc-result is-ok' : 'mail-acc-result is-err', text: tr.text }) : null
      ),
      h('div', { class: 'job-actions' },
        ...writable(h('button', { class: 'btn btn-ghost btn-sm', type: 'button', onClick: () => startEditAcc(a) }, '编辑')),
        ...writable(h('button', { class: 'btn btn-ghost btn-sm', type: 'button', onClick: (e) => testAcc(a, e.currentTarget) }, '检测')),
        ...writable(h('button', { class: 'btn btn-danger-ghost btn-sm', type: 'button', onClick: () => deleteAcc(a) }, '删除'))
      )
    );
  }

  function renderAccounts() {
    if (!accounts.length) {
      mount(accList);
      accList.hidden = true;
      accEmpty.hidden = false;
      mount(accEmpty, h('div', { class: 'empty', text: '还没有配置 SMTP 发件账号。不配也能用：发信会自动改走 WorkBuddy AI 邮箱（每天 50 封、每分钟 10 次；普通通知与未交提醒 BCC 合并只占 1 封，信息确认 / 确认提醒逐人一封）。' }));
      return;
    }
    accEmpty.hidden = true;
    accList.hidden = false;
    mount(accList, accounts.map(accRow));
  }

  function startEditAcc(a) {
    editingId = a.id;
    fLabel.value = a.label || '';
    fHost.value = a.host || '';
    fPort.value = String(a.port || 465);
    setSecure(!!a.secure);
    fUser.value = a.username || '';
    fPass.value = '';
    fPass.placeholder = '留空表示不修改授权码 / 密码';
    fEnabled.checked = !!a.enabled;
    formTitle.textContent = `编辑发件账号「${a.label || a.username}」`;
    saveAccBtn.textContent = '保存修改';
    cancelEditBtn.classList.remove('hidden');
    try { accForm.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); } catch { /* ignore */ }
  }

  cancelEditBtn.addEventListener('click', () => resetAccForm());

  async function refreshAccounts() {
    try {
      const res = await api('/api/mail/accounts');
      accounts = res.accounts || [];
      if (state.meta) { state.meta.channel = res.channel; state.meta.smtpCount = res.smtpCount; }
      renderAccounts();
      updateChannelHints();
    } catch (e) {
      if (!accounts.length) mount(accEmpty, h('div', { class: 'empty', text: e.message || '加载失败' }));
    }
  }

  async function testAcc(a, btn) {
    const old = btn.textContent;
    btn.disabled = true; btn.textContent = '检测中…';
    testResults[a.id] = { ok: true, text: '检测中…（正在进行握手与登录验证）' };
    renderAccounts();
    try {
      const res = await api(`/api/mail/accounts/${a.id}/test`, { method: 'POST', body: {} });
      testResults[a.id] = { ok: true, text: `✔ ${res.detail}` };
      toast(res.detail);
    } catch (e) {
      testResults[a.id] = { ok: false, text: `✘ ${e.message || '检测失败'}` };
      toast(e.message || '检测失败', 'err');
    } finally {
      btn.disabled = false; btn.textContent = old;
    }
    renderAccounts();
  }

  async function deleteAcc(a) {
    if (!confirm(`删除发件账号「${a.label || a.username}」（${a.username}）？\n\n删除后不再用它轮发；如果这是最后一个启用的账号，发信会自动改用 WorkBuddy AI 邮箱。`)) return;
    try {
      await api(`/api/mail/accounts/${a.id}`, { method: 'DELETE' });
      delete testResults[a.id];
      if (editingId === a.id) resetAccForm();
      toast('发件账号已删除');
      await refreshAccounts();
      await refreshMeta();
    } catch (e) {
      toast(e.message || '删除失败', 'err');
    }
  }

  saveAccBtn.addEventListener('click', async () => {
    const host = fHost.value.trim();
    const port = Number(fPort.value);
    const username = fUser.value.trim();
    const password = fPass.value;
    if (!host) return toast('请填写 SMTP 服务器（例如 smtp.qq.com）', 'err');
    if (!Number.isInteger(port) || port < 1 || port > 65535) return toast('端口应为 1–65535 的数字（SSL 常用 465，STARTTLS 常用 587）', 'err');
    if (!username) return toast('请填写发件邮箱完整地址', 'err');
    if (!editingId && !password.trim()) return toast('请填写 SMTP 授权码 / 密码（不是邮箱登录密码）', 'err');
    const body = {
      label: fLabel.value.trim(), host, port, secure: secureOf(), username, password, enabled: fEnabled.checked,
    };
    saveAccBtn.disabled = true;
    const wasEditing = editingId;
    const oldText = saveAccBtn.textContent;
    saveAccBtn.textContent = '保存中…';
    try {
      if (editingId) await api(`/api/mail/accounts/${editingId}`, { method: 'PATCH', body });
      else await api('/api/mail/accounts', { method: 'POST', body });
      if (wasEditing) delete testResults[wasEditing];
      toast(wasEditing ? '发件账号已保存' : '发件账号已添加');
      resetAccForm();
      await refreshAccounts();
      await refreshMeta();
    } catch (e) {
      toast(e.message || '保存失败', 'err');
      saveAccBtn.disabled = false; saveAccBtn.textContent = oldText;
    }
  });

  const settingsPane = h('div', { class: 'mail-pane', hidden: true },
    h('div', { class: 'panel' },
      h('h2', { text: '发信设置' }),
      h('p', { class: 'desc', text: '可以在这里配置一个或多个 SMTP 发件账号：普通通知把所有收件人放 BCC 只发 1 封；信息确认 / 确认提醒逐人发送（多个账号按列表顺序轮流作为主发账号，某个账号失败自动切到下一个重试；每个账号整批只登录一次长连接复用，每封间隔约 2.5 秒，降低 535 登录频繁风控）。SMTP 通道不占用 AI 邮箱配额。一个账号都不配时，发信自动改走 WorkBuddy AI 邮箱（每天 50 封、每分钟 10 次、每小时 200 次；普通通知与未交提醒 BCC 合并只占 1 封，信息确认 / 确认提醒逐人一封）。' }),
      settingsChannel,
      demo ? h('div', { class: 'hint', text: '演示模式只读：发信设置不可修改，也不能检测或删除账号。' }) : null,
      accEmpty,
      accList,
      ...writable(accForm)
    )
  );

  function updateChannelHints() {
    const m = state.meta || { channel: 'workbuddy', smtpCount: 0 };
    const isSmtp = m.channel === 'smtp';
    noticeChannel.className = 'notice ' + (isSmtp ? 'notice-ok' : 'notice-info');
    noticeChannel.textContent = isSmtp
      ? `当前通道：直连 SMTP（${m.smtpCount} 个启用的发件账号按顺序轮发，失败自动切下一个重试；普通通知 BCC 合并只发 1 封，信息确认 / 确认提醒逐人发送；不占用 AI 邮箱配额）。`
      : '当前通道：WorkBuddy AI 邮箱（还没有启用的 SMTP 发件账号）。平台限额：每天 50 封、每分钟最多 10 次、每小时最多 200 次；普通通知、未交提醒 BCC 合并只占 1 封；信息确认 / 确认提醒逐人一封（每人占 1 封）；同学点专属链接提交反馈不占配额。想由服务器直接发送，请到「发信设置」添加 SMTP 发件账号。';
    settingsChannel.className = 'notice ' + (isSmtp ? 'notice-ok' : 'notice-info');
    settingsChannel.textContent = isSmtp
      ? `当前生效通道：直连 SMTP（${m.smtpCount} 个启用的发件账号轮发），不占用 AI 邮箱配额。停用或删掉全部账号后会改用 WorkBuddy AI 邮箱。`
      : '当前生效通道：WorkBuddy AI 邮箱（还没有启用的 SMTP 发件账号）。平台限额：每天 50 封、每分钟最多 10 次、每小时最多 200 次；普通通知与未交提醒 BCC 合并只占 1 封，信息确认 / 确认提醒逐人一封。添加并启用一个账号后，立即改用直连 SMTP 发送。';
  }

  async function refreshMeta() {
    try {
      const m = await api('/api/mail/meta');
      const first = !state.meta;
      state.meta = m;
      if (first) {
        roster = m.roster || [];
        selected = new Set(roster.filter((r) => EMAIL_RE.test(r.email || '')).map((r) => r.id));
        renderRcptChips();
      }
      updateChannelHints();
    } catch (e) {
      if (!state.meta) {
        noticeChannel.textContent = `加载通道信息失败：${e.message || '请刷新页面重试'}`;
      }
    }
  }

  /* =====================================================================
   * 组装 + 切换
   * ===================================================================== */

  function switchTab(name) {
    activeTab = name;
    for (const p of PANES) {
      panes[p.id].hidden = p.id !== name;
      if (tabBtns[p.id]) tabBtns[p.id].classList.toggle('active', p.id === name);
    }
    if (name === 'records') {
      startRecordsPoll();
      refreshCampaigns();
      refreshSends();
    } else if (name === 'settings') {
      refreshAccounts();
    } else if (name === 'notice') {
      refreshMeta();
    } else if (name === 'confirm') {
      refreshMeta();
    }
  }

  const panes = { notice: noticePane, confirm: confirmPane, records: recordsPane, settings: settingsPane };

  mount(el, heroPanel, quotaPanel, tabsBar, noticePane, confirmPane, recordsPane, settingsPane);

  if (demo) switchTab('records');
  else tabBtns.notice.classList.add('active');
  updateChannelHints();
  resetAccForm();
  refreshMeta();
}

export default renderMail;
