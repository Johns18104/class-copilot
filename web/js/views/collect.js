import { api } from '../api.js';
import { h, mount, toast, fmtTime, fmtSize, copyText, openModal, isDemo, writable, ownerOnly, can, isOwnerStaff } from '../ui.js';
import { openJobCreated, showManualCopy } from '../notify-ui.js';

const TYPE_LABELS = { doc: '文档', sheet: '表格', slide: '演示', image: '图片', archive: '压缩包' };
const TYPE_HINTS = {
  doc: 'PDF / Word / TXT',
  sheet: 'Excel / CSV',
  slide: 'PPT',
  image: 'JPG / PNG / HEIC',
  archive: 'ZIP / RAR / 7Z',
};
const DEFAULT_TYPES = ['doc', 'sheet', 'image'];

export function renderCollect(el, { cls, sub }) {
  if (sub) renderDetail(el, cls, sub);
  else renderList(el, cls);
}

function studentLink(cls) {
  return `${location.origin}${location.pathname}#/s/${cls.publicId}`;
}

async function copyStudentLink(cls) {
  const ok = await copyText(studentLink(cls));
  toast(ok ? '同学入口链接已复制，发到班级群即可' : '复制失败，请手动选中链接复制');
}

/* ---------------- 任务列表 ---------------- */
async function renderList(el, cls) {
  const demo = isDemo();
  const listWrap = h('div', { class: 'task-list' });
  const formHost = h('div', { class: 'hidden' });
  const openBtn = h('button', { class: 'btn btn-primary', type: 'button' }, '新建任务');

  const linkInput = h('input', {
    type: 'text', readonly: true, value: studentLink(cls), class: 'link-input', 'aria-label': '同学入口链接',
  });
  const copyBtn = h('button', { class: 'btn btn-ghost btn-sm', type: 'button', onClick: () => copyStudentLink(cls) }, '复制链接');

  function buildForm() {
    const title = h('input', { type: 'text', placeholder: '例如：提交奖学金申请表', maxlength: '80' });
    const desc = h('textarea', { placeholder: '说明（选填）：交什么、怎么命名、注意事项…', maxlength: '1000' });
    const deadline = h('input', { type: 'datetime-local' });
    const maxMb = h('input', { type: 'number', min: '1', max: '100', step: '1', value: '20' });
    const boxes = Object.keys(TYPE_LABELS).map((key) => {
      const box = h('input', { type: 'checkbox', checked: DEFAULT_TYPES.includes(key) });
      return { key, box, node: h('label', { class: 'check' }, box, TYPE_LABELS[key], h('small', { text: TYPE_HINTS[key] })) };
    });
    const errBox = h('div', { class: 'err hidden' });
    const setErr = (msg) => { errBox.textContent = msg || ''; errBox.classList.toggle('hidden', !msg); };
    const submitBtn = h('button', { class: 'btn btn-primary', type: 'button' }, '创建任务');
    const cancelBtn = h('button', { class: 'btn btn-ghost', type: 'button', onClick: () => { formHost.classList.add('hidden'); setErr(''); } }, '取消');

    submitBtn.addEventListener('click', async () => {
      const allowTypes = boxes.filter((b) => b.box.checked).map((b) => b.key);
      if (!title.value.trim()) return setErr('请填写任务名称');
      if (!allowTypes.length) return setErr('至少选择一种允许的文件类型');
      submitBtn.disabled = true;
      submitBtn.textContent = '创建中…';
      try {
        const res = await api('/api/collect/tasks', {
          method: 'POST',
          body: {
            title: title.value.trim(),
            description: desc.value.trim(),
            deadline: deadline.value || null,
            allowTypes,
            maxMb: Number(maxMb.value || 20),
          },
        });
        toast('任务已创建');
        location.hash = `#/collect/${res.task.id}`;
      } catch (e) {
        setErr(e.message || '创建失败');
      } finally {
        submitBtn.disabled = false;
        submitBtn.textContent = '创建任务';
      }
    });

    return h('div', { class: 'panel' },
      h('h2', { text: '新建收集任务' }),
      h('p', { class: 'desc', text: '创建时会把当前班级名单快照成「应交名单」；任务进行中同学可随时上传、撤回重传。' }),
      errBox,
      h('div', { class: 'field' }, h('label', {}, '任务名称', h('span', { class: 'req', text: '*' })), title),
      h('div', { class: 'field' }, h('label', { text: '说明（选填）' }), desc),
      h('div', { class: 'form-grid' },
        h('div', { class: 'field' }, h('label', { text: '截止时间（选填）' }), deadline),
        h('div', { class: 'field' }, h('label', { text: '单个文件大小上限（MB）' }), maxMb)
      ),
      h('div', { class: 'field' },
        h('label', { text: '允许的文件类型' }),
        h('div', { class: 'checks' }, boxes.map((b) => b.node))
      ),
      h('div', { class: 'row row-end' }, cancelBtn, submitBtn)
    );
  }

  formHost.appendChild(buildForm());
  openBtn.addEventListener('click', () => {
    formHost.classList.toggle('hidden');
    if (!formHost.classList.contains('hidden')) formHost.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  });

  async function load() {
    try {
      const { tasks } = await api('/api/collect/tasks');
      if (!tasks.length) {
        mount(listWrap, h('div', { class: 'panel' },
          h('div', { class: 'empty', text: isOwnerStaff() ? '还没有收集任务。点右上角「新建任务」创建第一个，然后把上面的同学入口链接发到班级群。' : '还没有收集任务。' })
        ));
        return;
      }
      mount(listWrap, ...tasks.map(taskCard));
    } catch (e) {
      toast(e.message || '加载失败', 'err');
    }
  }

  mount(el,
    h('div', { class: 'panel' },
      h('div', { class: 'row row-between' },
        h('div', {},
          h('h2', { text: '文档在线收集' }),
          h('p', { class: 'desc', text: isOwnerStaff()
            ? '同学免登录选名字上传文件；你在这里看谁交了、谁没交，可单独下载或打包导出 ZIP。'
            : '班委账号：可查看每个收集任务的应交 / 已交 / 未交人数与已交明细。' })
        ),
        ...writable(...ownerOnly(openBtn))
      ),
      demo
        ? h('div', { class: 'hint', text: '演示模式只读：可以查看任务、下载文件、打包导出 ZIP；新建 / 关闭 / 删除与提醒发送已隐藏。' })
        : h('div', { class: 'link-box' },
            h('div', { class: 'link-label', text: '同学入口链接（发到班级群，同学打开后选自己的名字）' }),
            h('div', { class: 'link-row' }, linkInput, copyBtn)
          )
    ),
    ...writable(formHost),
    listWrap
  );

  await load();
}

function taskCard(t) {
  return h('div', { class: 'task-card' },
    h('div', { class: 'task-card-main' },
      h('div', { class: 'task-title-row' },
        t.pinned ? h('span', { class: 'badge badge-brand', text: '置顶' }) : null,
        h('a', { class: 'task-title', href: `#/collect/${t.id}` }, t.title),
        h('span', { class: t.status === 'open' ? 'badge badge-ok' : 'badge', text: t.status === 'open' ? '进行中' : '已关闭' })
      ),
      t.description ? h('div', { class: 'task-desc', text: t.description }) : null,
      h('div', {
        class: 'task-meta',
        text: `${t.deadline ? `截止 ${fmtTime(t.deadline)}` : '未设截止时间'} · 已交 ${t.submitted}/${t.total} 人 · ${t.fileCount} 个文件`,
      })
    ),
    h('div', { class: 'task-actions' }, h('a', { class: 'btn btn-ghost btn-sm', href: `#/collect/${t.id}` }, '查看'))
  );
}

/* ---------------- 任务详情 ---------------- */
async function renderDetail(el, cls, taskId) {
  mount(el, h('div', { class: 'panel' }, h('div', { class: 'empty', text: '加载中…' })));
  let data;
  try {
    data = await api(`/api/collect/tasks/${encodeURIComponent(taskId)}`);
  } catch (e) {
    mount(el, h('div', { class: 'panel' },
      h('a', { class: 'back-link', href: '#/collect' }, '← 返回任务列表'),
      h('div', { class: 'empty', text: e.message || '任务不存在' })
    ));
    return;
  }
  paintDetail(el, cls, data);
}

function paintDetail(el, cls, data) {
  const { task, total, submittedCount, fileCount, submitted, unsubmitted } = data;
  const open = task.status === 'open';
  const overdue = task.deadline && new Date(task.deadline).getTime() < Date.now();
  const reload = () => renderDetail(el, cls, task.id);

  async function patch(body, msg) {
    try {
      await api(`/api/collect/tasks/${task.id}`, { method: 'PATCH', body });
      toast(msg);
      reload();
    } catch (e) {
      toast(e.message || '操作失败', 'err');
    }
  }

  async function removeFile(f) {
    if (!confirm(`删除「${f.originalName}」？删除后该同学可以重新上传。`)) return;
    try {
      await api(`/api/collect/files/${f.id}`, { method: 'DELETE' });
      toast('已删除文件');
      reload();
    } catch (e) {
      toast(e.message || '删除失败', 'err');
    }
  }

  async function removeTask() {
    if (!confirm(`确定删除任务「${task.title}」吗？\n其中已提交的 ${fileCount} 个文件会一并删除，无法恢复。`)) return;
    try {
      await api(`/api/collect/tasks/${task.id}`, { method: 'DELETE' });
      toast('任务已删除');
      location.hash = '#/collect';
    } catch (e) {
      toast(e.message || '删除失败', 'err');
    }
  }

  const remindBtn = h('button', {
    class: 'btn btn-primary btn-sm', type: 'button',
    disabled: !unsubmitted.length,
    onClick: () => openRemind(cls, task, unsubmitted, reload),
  }, unsubmitted.length ? `一键提醒未交（${unsubmitted.length}）` : '都交了，无需提醒');

  const canFiles = can('collectFiles');
  const actions = h('div', { class: 'action-row' },
    ...writable(...ownerOnly(remindBtn)),
    ...writable(...ownerOnly(open
      ? h('button', { class: 'btn btn-ghost btn-sm', type: 'button', onClick: () => patch({ status: 'closed' }, '任务已关闭，同学不能再上传') }, '关闭任务')
      : h('button', { class: 'btn btn-ghost btn-sm', type: 'button', onClick: () => patch({ status: 'open' }, '任务已重新开启') }, '重新开启'))),
    ...writable(...ownerOnly(h('button', {
      class: 'btn btn-ghost btn-sm', type: 'button',
      onClick: () => patch({ pinned: !task.pinned }, task.pinned ? '已取消置顶' : '已置顶'),
    }, task.pinned ? '取消置顶' : '置顶'))),
    canFiles
      ? (fileCount > 0
        ? h('a', { class: 'btn btn-ghost btn-sm', href: `/api/collect/tasks/${task.id}/zip` }, '导出全部 ZIP')
        : h('button', { class: 'btn btn-ghost btn-sm', type: 'button', disabled: true }, '导出全部 ZIP'))
      : null,
    ...writable(...ownerOnly(h('button', { class: 'btn btn-danger-ghost btn-sm', type: 'button', onClick: removeTask }, '删除任务')))
  );

  const head = h('div', { class: 'panel' },
    h('a', { class: 'back-link', href: '#/collect' }, '← 返回任务列表'),
    h('div', { class: 'row row-between' },
      h('div', {},
        h('div', { class: 'task-title-row' },
          h('span', { class: 'detail-title', text: task.title }),
          task.pinned ? h('span', { class: 'badge badge-brand', text: '置顶' }) : null,
          h('span', { class: open ? 'badge badge-ok' : 'badge', text: open ? '进行中' : '已关闭' })
        ),
        h('div', {
          class: 'task-meta',
          text: `${task.deadline ? `截止 ${fmtTime(task.deadline)}${overdue && open ? '（已过截止时间）' : ''}` : '未设截止时间'} · 创建于 ${fmtTime(task.createdAt)}`,
        })
      ),
      actions
    ),
    task.description ? h('p', { class: 'detail-desc', text: task.description }) : null,
    h('div', {
      class: 'task-meta',
      text: `允许：${task.allowTypes.map((k) => TYPE_LABELS[k] || k).join(' / ')} · 单个文件 ≤ ${task.maxMb} MB`,
    })
  );

  const stats = h('div', { class: 'stats' },
    h('div', { class: 'stat' }, h('div', { class: 'stat-num', text: String(total) }), h('div', { class: 'stat-label', text: '应交人数' })),
    h('div', { class: 'stat' }, h('div', { class: 'stat-num', text: String(submittedCount) }), h('div', { class: 'stat-label', text: '已交人数' })),
    h('div', { class: 'stat' }, h('div', { class: 'stat-num', text: String(total - submittedCount) }), h('div', { class: 'stat-label', text: '未交人数' })),
    h('div', { class: 'stat' }, h('div', { class: 'stat-num', text: String(fileCount) }), h('div', { class: 'stat-label', text: '收到文件数' }))
  );

  const unsubmittedPanel = h('div', { class: 'panel' },
    h('h2', { text: `未交名单（${unsubmitted.length}）` }),
    unsubmitted.length
      ? h('div', { class: 'chips' }, unsubmitted.map((s) => h('span', { class: 'chip' },
          s.name,
          s.studentNo ? h('span', { class: 'chip-sub', text: s.studentNo }) : null
        )))
      : h('div', { class: 'empty', text: total ? '全班都交了。' : '这个任务的应交名单是空的（建任务时班级名单为空）。' })
  );

  const rows = submitted.map((s) => h('tr', {},
    h('td', {},
      h('div', { text: s.name }),
      s.studentNo ? h('div', { class: 'muted', text: s.studentNo }) : null
    ),
    h('td', {},
      h('div', { class: 'file-list' }, s.files.map((f) => h('div', { class: 'file-row' },
        canFiles
          ? h('a', { class: 'file-name', href: `/api/collect/files/${f.id}/download` }, f.originalName)
          : h('span', { class: 'file-name', text: f.originalName }),
        h('span', { class: 'muted', text: fmtSize(f.size) }),
        ...writable(...ownerOnly(h('button', { class: 'btn btn-ghost btn-sm', type: 'button', onClick: () => removeFile(f) }, '删除')))
      )))
    ),
    h('td', { class: 'muted nowrap', text: fmtTime(s.files[0] && s.files[0].createdAt) })
  ));

  const submittedPanel = h('div', { class: 'panel' },
    h('h2', { text: `已交明细（${submitted.length} 人）` }),
    submitted.length
      ? h('div', { class: 'table-wrap' }, h('table', {},
          h('thead', {}, h('tr', {},
            h('th', { text: '同学' }), h('th', { text: canFiles ? '文件（点文件名下载）' : '文件（仅超管可下载）' }), h('th', { text: '提交时间' })
          )),
          h('tbody', {}, rows)
        ))
      : h('div', { class: 'empty', text: '还没有人提交文件。' })
  );

  const owner = isOwnerStaff();
  const jobsPanel = owner ? h('div', { class: 'panel' },
    h('h2', { text: '通知记录' }),
    h('div', { class: 'empty', text: '加载中…' })
  ) : null;

  mount(el, head, stats, unsubmittedPanel, submittedPanel, jobsPanel);
  if (jobsPanel) startJobsPanel(jobsPanel, task.id);
}

/* ---------------- 一键提醒未交（通知记录 + 确认弹窗） ---------------- */

const JOB_BADGES = {
  queued: ['badge badge-brand', '待执行'],
  sent: ['badge badge-ok', '已发送'],
  partial: ['badge badge-warn', '部分成功'],
  failed: ['badge badge-warn', '发送失败'],
  cancelled: ['badge', '已取消'],
};

function jobRow(job, onChanged) {
  const [badgeCls, badgeText] = JOB_BADGES[job.status] || ['badge', job.status];
  const names = job.targets.map((t) => t.name).join('、');
  const isEmail = job.channel === 'email';
  const titleText = isEmail
    ? (job.kind === 'test' ? `邮箱 · 测试邮件 → ${job.groupName}` : `邮箱 · BCC 合并 1 封（${job.targetCount} 人）`)
    : `微信群 · 群「${job.groupName || '—'}」`;
  const whoText = isEmail && job.kind === 'test' ? `收件人：${names}` : `提醒 ${job.targetCount} 人：${names}`;
  const r = job.receipt || {};
  const receiptLines = [];
  if (r.detail) receiptLines.push(r.detail);
  if (Array.isArray(r.failed) && r.failed.length) {
    receiptLines.push(`未成功：${r.failed.map((f) => `${f.name}（${f.reason || '原因未知'}）`).join('、')}`);
  }

  let actions = null;
  if (job.status === 'queued' && !isDemo()) {
    actions = h('div', { class: 'job-actions' },
      job.deepLink ? h('a', { class: 'btn btn-ghost btn-sm', href: job.deepLink }, '重新打开 WorkBuddy') : null,
      job.prompt ? h('button', {
        class: 'btn btn-ghost btn-sm', type: 'button',
        onClick: async () => {
          if (await copyText(job.prompt)) return toast('指令已复制，可粘贴到 WorkBuddy 发送');
          showManualCopy(job.prompt);
        },
      }, '复制指令') : null,
      h('button', {
        class: 'btn btn-danger-ghost btn-sm', type: 'button',
        onClick: async () => {
          if (!confirm('取消这条通知？取消后 WorkBuddy 即使打开也不会发送。')) return;
          try {
            await api(`/api/notify/jobs/${job.id}/cancel`, { method: 'POST', body: {} });
            toast('已取消');
            onChanged();
          } catch (e) {
            toast(e.message || '取消失败', 'err');
          }
        },
      }, '取消')
    );
  }

  return h('div', { class: 'job-row' },
    h('div', { class: 'job-main' },
      h('div', { class: 'job-line' },
        h('span', { class: 'job-time', text: fmtTime(job.createdAt) }),
        h('span', { class: 'job-title', text: titleText }),
        h('span', { class: badgeCls, text: badgeText }),
        h('span', { class: 'muted', text: whoText })
      ),
      receiptLines.length
        ? h('div', { class: 'job-receipt', text: `${fmtTime(job.executedAt)} 回执：${receiptLines.join('；')}` })
        : h('div', { class: 'job-receipt muted', text: job.status === 'cancelled' ? '已取消，未发送' : '等待本机 WorkBuddy 执行并写回回执…' })
    ),
    actions
  );
}

function startJobsPanel(panel, taskId) {
  let timer = null;
  const refresh = async () => {
    if (!panel.isConnected) return;
    let jobs;
    try {
      ({ jobs } = await api(`/api/notify/jobs?taskId=${encodeURIComponent(taskId)}`));
    } catch {
      return;
    }
    if (!panel.isConnected) return;
    mount(panel,
      h('h2', { text: '通知记录' }),
      jobs.length
        ? h('div', { class: 'job-list' }, jobs.map((j) => jobRow(j, refresh)))
        : h('div', { class: 'empty', text: isDemo() ? '还没有发过提醒。' : '还没有发过提醒。点上方「一键提醒未交」，在确认弹窗里选微信群或邮箱并确认，由本机 WorkBuddy 发送后，回执会显示在这里。' })
    );
    if (jobs.some((j) => j.status === 'queued') && panel.isConnected) {
      timer = setTimeout(refresh, 4000);
    }
  };
  refresh();
}

async function openRemind(cls, task, unsubmitted, reload) {
  let preview;
  try {
    preview = await api(`/api/collect/tasks/${encodeURIComponent(task.id)}/remind`);
  } catch (e) {
    return toast(e.message || '加载失败', 'err');
  }
  if (!preview.targets.length) return toast('没有未交的同学');
  const emailReady = preview.targets.filter((t) => t.email).length;

  openModal((body, close) => {
    let channel = 'wechat';
    const group = h('input', { type: 'text', value: preview.groupName || '', placeholder: '例如：专硕 4 班班级群', maxlength: '60' });
    const msg = h('textarea', { rows: '5', maxlength: '800' });
    msg.value = preview.message;

    const checks = preview.targets.map((t) => {
      const box = h('input', { type: 'checkbox', checked: true });
      const rec = { t, box, wechatChecked: true, emailChecked: !!t.email };
      box.addEventListener('change', () => {
        if (channel === 'email') rec.emailChecked = box.checked; else rec.wechatChecked = box.checked;
      });
      rec.node = h('label', { class: 'check' }, box, t.name,
        h('small', { text: [t.studentNo, t.email || '缺邮箱'].filter(Boolean).join(' · ') }));
      return rec;
    });

    const desc = h('p', { class: 'desc' });
    const emailNote = h('div', { class: 'hint email-note' });
    const groupField = h('div', { class: 'field' },
      h('label', {}, '微信群名称', h('span', { class: 'req', text: '*' })),
      group,
      preview.groupName ? null : h('div', { class: 'hint', text: '还没保存默认群名。填好后到「设置 → 通知设置」保存一次，以后就会自动带出来。' })
    );

    const btnWechat = h('button', { class: 'seg-tab active', type: 'button' }, '微信群');
    const btnEmail = h('button', { class: 'seg-tab', type: 'button' }, `邮箱（${emailReady} 人有邮箱）`);

    function applyChannel() {
      groupField.classList.toggle('hidden', channel !== 'wechat');
      for (const c of checks) {
        const missing = !c.t.email;
        c.box.disabled = channel === 'email' && missing;
        c.box.checked = channel === 'email' ? (!missing && c.emailChecked) : c.wechatChecked;
        c.node.classList.toggle('disabled', channel === 'email' && missing);
      }
      if (channel === 'email') {
        const miss = preview.targets.length - emailReady;
        emailNote.textContent = emailReady
          ? `会用本机 WorkBuddy 的 AI 邮箱只发 1 封邮件：选中的未交同学全部放 BCC 密送（互相看不到），只占 1 封 AI 邮箱每日配额（共 50 封/天）。${miss ? `有 ${miss} 位同学缺邮箱，已置灰；去「班级名单」补全后即可勾选。` : ''}`
          : '名单里还没有任何同学的邮箱：请先到「班级名单」补全邮箱，再回来用邮箱提醒。';
        desc.textContent = '确认后生成一条邮箱通知任务并唤起本机 WorkBuddy，由它用你的 WorkBuddy AI 邮箱（Agent Mail）把提醒发到未交同学邮箱（全部放 BCC 密送，只发 1 封）。点「确认」这一步就是你的发送决定。';
      } else {
        emailNote.textContent = '';
        desc.textContent = '确认后生成一条通知任务并唤起本机 WorkBuddy，由它打开你的微信电脑版，在群里真实 @ 未交同学并发送正文。点「确认」这一步就是你的发送决定。';
      }
    }
    function setChannel(v) {
      channel = v;
      btnWechat.classList.toggle('active', v === 'wechat');
      btnEmail.classList.toggle('active', v === 'email');
      applyChannel();
    }
    btnWechat.addEventListener('click', () => setChannel('wechat'));
    btnEmail.addEventListener('click', () => setChannel('email'));

    const errBox = h('div', { class: 'err hidden' });
    const setErr = (m) => { errBox.textContent = m || ''; errBox.classList.toggle('hidden', !m); };

    const confirmBtn = h('button', { class: 'btn btn-primary', type: 'button' }, '确认并唤醒 WorkBuddy');
    const copyBtn = h('button', { class: 'btn btn-ghost', type: 'button' }, '仅复制指令');
    const cancelBtn = h('button', { class: 'btn btn-ghost', type: 'button', onClick: close }, '取消');

    async function submit(autoOpen) {
      const targetIds = checks.filter((c) => c.box.checked && !c.box.disabled).map((c) => c.t.rosterId);
      if (!targetIds.length) return setErr(channel === 'email' ? '至少勾选一位有邮箱的同学' : '至少勾选一位要提醒的同学');
      if (channel === 'wechat' && !group.value.trim()) return setErr('请填写班级微信群名称（填一次后可在「设置」里保存为默认）');
      if (!msg.value.trim()) return setErr('提醒正文不能为空');
      setErr('');
      confirmBtn.disabled = true;
      copyBtn.disabled = true;
      let res;
      try {
        res = await api(`/api/collect/tasks/${encodeURIComponent(task.id)}/notify`, {
          method: 'POST',
          body: {
            channel,
            groupName: channel === 'wechat' ? group.value.trim() : '',
            message: msg.value.trim(),
            targetIds,
          },
        });
      } catch (e) {
        setErr(e.message || '生成通知任务失败');
        confirmBtn.disabled = false;
        copyBtn.disabled = false;
        return;
      }
      reload();
      openJobCreated(body, close, res.job, autoOpen);
    }
    confirmBtn.addEventListener('click', () => submit(true));
    copyBtn.addEventListener('click', () => submit(false));

    mount(body,
      h('h2', { text: `提醒未交同学（${preview.targets.length} 人）` }),
      desc,
      h('div', { class: 'field' },
        h('label', { text: '发送渠道' }),
        h('div', { class: 'seg-tabs' }, btnWechat, btnEmail),
        emailNote
      ),
      errBox,
      groupField,
      h('div', { class: 'field' },
        h('label', { text: '提醒正文（可在下面勾选要提醒的同学）' }),
        h('div', { class: 'checks job-targets' }, checks.map((c) => c.node))
      ),
      h('div', { class: 'field' }, msg),
      h('div', { class: 'action-row row-end' }, cancelBtn, copyBtn, confirmBtn)
    );
    applyChannel();
    setTimeout(() => { if (channel === 'wechat' && !group.value) group.focus(); }, 30);
  });
}
