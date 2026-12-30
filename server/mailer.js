/**
 * 邮件通知（M4.2）发送编排：直连 SMTP 通道。
 * - 普通通知（kind=notice）：所有收件人放 BCC 密送，只发 1 封（To 用发件账号自己），不一次连发几十封触发风控；
 * - 信息确认 / 确认提醒 / 树洞提醒：逐人单独一封（每人内容不同或带本人专属链接）；
 * - 多账号轮发：按启用账号顺序轮流作为主发账号（第 i 封用 accounts[i % n]），失败自动切下一个账号重试；
 * - 长连接复用：每个账号整批只登录一次，避免频繁登录触发 535 风控；
 * - 每封间隔默认 2.5 秒（可用环境变量 CC_SMTP_INTERVAL_MS 调整）；
 * - 全局串行队列：同一时间只跑一个发送批次，避免并发把发信账号打爆。
 */
import { SmtpConnection, verifyAccount } from './smtp.js';
import {
  noticeEmailHtml, confirmEmailHtml, confirmRemindEmailHtml, confirmPlainBody, confirmRemindPlainBody,
} from './mail.js';
import { treeholeMailHtmlFromPlain } from './treehole.js';

const numEnv = (name, fallback) => {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
};

export function createMailer({ store, config }) {
  const intervalMs = () => numEnv('CC_SMTP_INTERVAL_MS', 2500);
  const failoverMs = () => numEnv('CC_SMTP_FAILOVER_MS', 1500);
  const tlsOpts = () => ({
    rejectUnauthorized: process.env.CC_SMTP_INSECURE_TLS !== '1',
    timeoutMs: numEnv('CC_SMTP_TIMEOUT_MS', 20000),
  });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  let chain = Promise.resolve();
  /** 排进全局串行队列（返回的 Promise 在任务结束后 resolve；任务出错不会卡住后续任务） */
  function enqueue(task) {
    chain = chain.then(task).catch((e) => {
      console.error('[mailer] 发送批次异常：', e && e.message ? e.message : e);
    });
    return chain;
  }

  function recipientFor(item, recs) {
    return recs.find((r) => item.rosterId != null && r.rosterId === item.rosterId)
      || recs.find((r) => r.name === item.name && (!item.email || r.email === item.email))
      || recs.find((r) => r.name === item.name)
      || null;
  }

  function feedbackLink(baseUrl, token) {
    return `${String(baseUrl || '').replace(/\/+$/, '')}/#/fb/${token}`;
  }

  function buildItemHtml(send, item, { cls, campaign, recs }) {
    if (send.kind === 'notice') return noticeEmailHtml({ cls, bodyText: send.body });
    // 树洞提醒：沿用旧版树洞邮件版式（灰底留言框 + 上墙状态 / 昵称），从留档纯文本还原
    if (send.kind === 'treehole') return treeholeMailHtmlFromPlain(send.body);
    if (!campaign) throw new Error('确认任务不存在或已删除');
    const rc = recipientFor(item, recs);
    if (!rc) throw new Error('找不到这位同学的确认记录');
    const link = feedbackLink(send.base_url || (config && config.appUrl) || '', rc.token);
    if (send.kind === 'confirm') {
      return confirmEmailHtml({
        cls, name: rc.name, title: campaign.title, intro: campaign.intro,
        headers: campaign.headers, row: rc.origRow, link, deadline: campaign.deadline,
      });
    }
    return confirmRemindEmailHtml({ cls, name: rc.name, title: campaign.title, link, deadline: campaign.deadline });
  }

  /** 给 WorkBuddy AI 邮箱通道（outbox 逐人发送）用的纯文本正文（不含落款，落款由执行器追加 job.footer） */
  function plainBodyFor(kind, campaign, rc, baseUrl) {
    const link = feedbackLink(baseUrl, rc.token);
    if (kind === 'remind') return confirmRemindPlainBody({ name: rc.name, title: campaign.title, link, deadline: campaign.deadline });
    return confirmPlainBody({ name: rc.name, intro: campaign.intro, headers: campaign.headers, row: rc.origRow, link, deadline: campaign.deadline });
  }

  /** 实际发送一个直连 SMTP 批次（由 enqueue 排队调用） */
  async function runSmtpSend(sendId) {
    const send = store.getMailSendById(sendId);
    if (!send || send.channel !== 'smtp') return;
    if (['done', 'partial', 'failed', 'cancelled'].includes(send.status)) return;
    store.updateMailSend(sendId, { status: 'running', error: '' });

    const finish = (status, error = '') => {
      store.recountMailSend(sendId);
      store.updateMailSend(sendId, { status, error: String(error).slice(0, 300), finishedAt: new Date().toISOString() });
    };

    const items = store.listMailSendItems(sendId).filter((i) => i.status === 'pending');
    if (!items.length) return finish('done');

    const accounts = store.listMailAccounts(send.class_id).filter((a) => a.enabled);
    if (!accounts.length) {
      for (const it of items) store.updateMailSendItem(it.id, { status: 'failed', error: '没有可用的 SMTP 发件账号' });
      return finish('failed', '没有可用的 SMTP 发件账号');
    }

    const cls = store.getClass(send.class_id);
    if (send.kind === 'notice') {
      // 普通通知：全部收件人放 BCC，只发 1 封；失败时整批按账号顺序换下一个账号重试
      let html;
      try {
        html = buildItemHtml(send, null, { cls, campaign: null, recs: [] });
      } catch (e) {
        for (const it of items) store.updateMailSendItem(it.id, { status: 'failed', error: `生成邮件内容失败：${e.message}` });
        return finish('failed', `生成邮件内容失败：${e.message}`);
      }
      const emails = items.map((it) => String(it.email || '').trim()).filter(Boolean);
      if (!emails.length) {
        for (const it of items) store.updateMailSendItem(it.id, { status: 'failed', error: '没有可用的收件邮箱' });
        return finish('failed', '没有可用的收件邮箱');
      }
      let sentOk = false;
      let lastErr = '';
      for (const acc of accounts) {
        const name = acc.label || acc.username;
        const conn = new SmtpConnection(acc, tlsOpts());
        try {
          await conn.connect();
          const r = await conn.sendMail({ toAddress: acc.username, bccAddresses: emails, subject: send.subject, html });
          for (const it of items) store.updateMailSendItem(it.id, { status: 'ok', via: name, resp: r.response, error: '' });
          sentOk = true;
          await conn.quit();
          break;
        } catch (e) {
          lastErr = `${name}：${String((e && e.message) || e).slice(0, 200)}`;
          try { conn.destroy(); } catch { /* ignore */ }
        }
      }
      if (!sentOk) {
        for (const it of items) store.updateMailSendItem(it.id, { status: 'failed', error: lastErr || '发送失败' });
      }
      store.recountMailSend(sendId);
      if (sentOk) return finish('done');
      return finish('failed', lastErr || '发送失败');
    }

    let campaign = null;
    let recs = [];
    if (send.kind === 'confirm' || send.kind === 'remind') {
      campaign = send.campaign_id ? store.getConfirmCampaign(send.class_id, send.campaign_id) : null;
      recs = campaign ? store.listConfirmRecipients(campaign.id) : [];
    }

    const conns = new Map(); // accountId -> SmtpConnection
    const dead = new Set();  // 本轮已失效的账号（认证失败 / 连不上 / 断线）
    async function getConn(acc) {
      const cur = conns.get(acc.id);
      if (cur && !dead.has(acc.id)) return cur;
      const conn = new SmtpConnection(acc, tlsOpts());
      await conn.connect();
      conns.set(acc.id, conn);
      return conn;
    }
    function killConn(acc) {
      dead.add(acc.id);
      const cur = conns.get(acc.id);
      if (cur) { try { cur.destroy(); } catch { /* ignore */ } }
    }

    let lastAllErr = '';
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      let html;
      try {
        html = buildItemHtml(send, item, { cls, campaign, recs });
      } catch (e) {
        store.updateMailSendItem(item.id, { status: 'failed', error: `生成邮件内容失败：${e.message}` });
        store.recountMailSend(sendId);
        continue;
      }
      const primary = i % accounts.length;
      const tries = [accounts[primary], ...accounts.filter((_, k) => k !== primary)];
      let ok = false;
      let lastErr = '';
      for (let ti = 0; ti < tries.length; ti++) {
        const acc = tries[ti];
        const name = acc.label || acc.username;
        if (dead.has(acc.id)) { lastErr = lastErr || `账号「${name}」不可用`; continue; }
        try {
          const conn = await getConn(acc);
          const r = await conn.sendMail({ toAddress: item.email, subject: send.subject, html });
          store.updateMailSendItem(item.id, { status: 'ok', via: name, resp: r.response, error: '' });
          ok = true;
          break;
        } catch (e) {
          const msg = String((e && e.message) || e).slice(0, 200);
          lastErr = `${name}：${msg}`;
          const code = e && e.smtpCode;
          // 认证失败 / 连接断开 / 超时 → 这个账号本轮不再使用；单人拒收（550 等）连接仍可继续用
          const broken = !code || [0, 421, 454, 504, 530, 534, 535].includes(code);
          if (broken) killConn(acc);
          if (ti < tries.length - 1) await sleep(failoverMs());
        }
      }
      if (!ok) { store.updateMailSendItem(item.id, { status: 'failed', error: lastErr || '发送失败' }); lastAllErr = lastErr; }
      store.recountMailSend(sendId);

      if (dead.size >= accounts.length) {
        for (let k = i + 1; k < items.length; k++) {
          store.updateMailSendItem(items[k].id, { status: 'failed', error: lastAllErr || '所有发件账号都不可用' });
        }
        store.recountMailSend(sendId);
        break;
      }
      if (i < items.length - 1) await sleep(intervalMs());
    }

    for (const conn of conns.values()) { try { await conn.quit(); } catch { /* ignore */ } }
    const c = store.recountMailSend(sendId);
    const status = c.failed > 0 ? (c.ok > 0 ? 'partial' : 'failed') : 'done';
    finish(status, c.failed > 0 ? `${c.failed} 人未收到` : '');
  }

  /** 把直连 SMTP 批次排进队列（不等待发送完成） */
  function queueSmtpSend(sendId) {
    enqueue(() => runSmtpSend(sendId));
    return sendId;
  }

  /** 检测发信账号（握手 + 登录，不发信） */
  async function verify(account) {
    return verifyAccount(account, tlsOpts());
  }

  return { queueSmtpSend, verify, plainBodyFor, feedbackLink, enqueue };
}
