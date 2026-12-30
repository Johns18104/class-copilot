import { h, mount, toast, copyText, openModal } from './ui.js';

/** 自动复制被浏览器拦下时的兜底：给一个已选中的文本框，手动 Ctrl/⌘+C */
export function showManualCopy(text) {
  openModal((body, close) => {
    const ta = h('textarea', { class: 'manual-copy', rows: '7', readonly: '' });
    ta.value = text || '';
    mount(body,
      h('h2', { text: '自动复制被浏览器拦了' }),
      h('p', { class: 'desc', text: '刚才浏览器弹的「要打开 WorkBuddy 吗」确认框会抢走页面焦点，导致自动复制失败。下面已选中指令全文，按 Ctrl/⌘+C 复制；或者关掉确认框后回到页面再点一次「复制指令」。' }),
      ta,
      h('div', { class: 'action-row' },
        h('button', { class: 'btn btn-ghost', type: 'button', onClick: close }, '关闭')
      )
    );
    setTimeout(() => { ta.focus(); ta.select(); }, 30);
  });
}

/** 通知任务生成后的弹窗内容（收集任务「一键提醒」和设置页「发送测试邮件」共用） */
export function openJobCreated(body, close, job, autoOpen) {
  const names = job.targets.map((t) => t.name).join('、');
  const prompt = job.prompt || '';

  let desc;
  if (job.channel === 'email') {
    if (job.kind === 'mail_notice') {
      desc = `已交给本机 WorkBuddy：用 WorkBuddy AI 邮箱（Agent Mail）发送 1 封普通通知邮件——${job.targets.length} 位收件人全部放 BCC 密送（互相看不到邮箱），主题「${job.subject}」。只占 1 封 AI 邮箱每日配额；执行完成后回执会同步到下方发送进度里。`;
    } else if (job.kind === 'mail_confirm') {
      desc = `已交给本机 WorkBuddy：用 WorkBuddy AI 邮箱（Agent Mail）逐人发送信息确认邮件，共 ${job.targets.length} 封（每人一封、占 ${job.targets.length} 封每日配额；正文里是本人专属核对链接，互不可见），主题「${job.subject}」。执行完成后回执会同步到下方发送进度里。`;
    } else if (job.kind === 'mail_confirm_remind') {
      desc = `已交给本机 WorkBuddy：用 WorkBuddy AI 邮箱（Agent Mail）逐人发送确认提醒邮件，共 ${job.targets.length} 封（每人一封、占 ${job.targets.length} 封每日配额；沿用本人原来的专属链接），主题「${job.subject}」。执行完成后回执会同步到下方发送进度里。`;
    } else if (job.kind === 'test') {
      desc = `已交给本机 WorkBuddy：用 WorkBuddy AI 邮箱（Agent Mail）把测试邮件发到「${job.groupName}」（1 封），主题「${job.subject}」。执行完成后下方会显示回执。`;
    } else {
      desc = `已交给本机 WorkBuddy：用 WorkBuddy AI 邮箱（Agent Mail）给未交的 ${names}（共 ${job.targets.length} 人）发送 1 封提醒邮件——收件人全部放 BCC 密送（同学之间互相看不到邮箱），只占 1 封每日配额，主题「${job.subject}」。执行完成后回执会在「通知记录」里显示。`;
    }
  } else {
    desc = `已交给本机 WorkBuddy：打开微信群「${job.groupName}」，真实 @ ${names}，发送正文。执行完成后回执会自动显示在下方「通知记录」里。`;
  }

  const ta = h('textarea', { class: 'manual-copy', rows: '7', readonly: '' });
  ta.value = prompt;
  const fallback = h('div', { class: 'copy-fallback hidden' },
    h('div', { class: 'hint', text: '自动复制被浏览器拦了（多半是刚才的「要打开 WorkBuddy 吗」确认框还没点掉）。下面已选中指令全文，直接按 Ctrl/⌘+C 复制；关掉确认框后再点一次「复制指令」也可以。' }),
    ta
  );

  async function doCopy() {
    if (await copyText(prompt)) {
      fallback.classList.add('hidden');
      toast('指令已复制');
      return;
    }
    fallback.classList.remove('hidden');
    setTimeout(() => { ta.focus(); ta.select(); }, 30);
    toast('自动复制失败，已选中指令文本，请按 Ctrl/⌘+C', 'err');
  }

  mount(body,
    h('h2', { text: '通知任务已生成' }),
    h('p', { class: 'desc', text: desc }),
    autoOpen
      ? h('div', { class: 'notice notice-info' },
          '如果浏览器弹出「要打开 WorkBuddy 吗？」，点「允许」。如果 WorkBuddy 已经开着，系统可能只把窗口提到前台、不新建会话：这时点下面的「复制指令」，切到 WorkBuddy 任意对话粘贴并发送，它就会开始执行。')
      : h('div', { class: 'notice notice-info' }, '指令已生成。切到本机 WorkBuddy，新开一个对话粘贴并回车即可。'),
    fallback,
    h('div', { class: 'action-row' },
      job.deepLink ? h('a', { class: 'btn btn-primary', href: job.deepLink }, '打开 WorkBuddy') : null,
      h('button', { class: 'btn btn-ghost', type: 'button', onClick: doCopy }, '复制指令'),
      h('button', { class: 'btn btn-ghost', type: 'button', onClick: close }, '关闭')
    )
  );

  if (!autoOpen) doCopy();

  if (autoOpen && job.deepLink) {
    setTimeout(() => {
      try { window.location.href = job.deepLink; } catch { /* 浏览器拦截时用弹窗里的按钮兜底 */ }
    }, 120);
  }
}
