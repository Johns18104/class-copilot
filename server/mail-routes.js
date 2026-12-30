/**
 * 邮件通知（M4.2）路由：发信设置（SMTP 多账号）、发通知、信息确认、汇总与记录、同学反馈页。
 * 发送通道自动选择：配了启用的 SMTP 账号 → 直连 SMTP；否则 → WorkBuddy AI 邮箱（outbox）。
 * 投递方式（0.13.2）：普通通知与未交提醒 → 所有收件人 BCC 密送合并 1 封；信息确认 / 确认提醒 → 逐人单独一封。
 */
import crypto from 'node:crypto';
import { fail } from './http.js';
import {
  EMAIL_RE, MAIL_FIELD_TYPES, MAIL_FIELD_TYPE_LABELS,
  parseMailTable, sanitizeFields, validateRow, isFixedColumn,
} from './mail.js';
import { mapNotifyJob } from './notify.js';
import { newSessionToken } from './security.js';

const KIND_LABEL = { notice: '普通通知', confirm: '信息确认', remind: '确认提醒', treehole: '树洞提醒' };
const CHANNEL_LABEL = { smtp: '直连 SMTP', workbuddy: 'WorkBuddy AI 邮箱' };
const CHOICE_LABEL = { ok: '已确认', change: '需修改', '': '未回复' };
const DEDUP_MS = 10 * 60 * 1000;
const newRecipientToken = () => crypto.randomBytes(18).toString('base64url');

export function createMailRoutes({ store, config, mailer, requireUser, appBase }) {
  const str = (v, max) => String(v ?? '').trim().slice(0, max);
  const idParam = (ctx, notFoundMsg) => {
    const id = Number(ctx.params.id);
    if (!Number.isInteger(id) || id <= 0) fail(404, notFoundMsg);
    return id;
  };

  function publicAccount(a) {
    return {
      id: a.id, label: a.label || '', host: a.host, port: a.port, secure: !!a.secure,
      username: a.username, fromName: a.fromName || '', enabled: !!a.enabled, hasPassword: !!a.password, createdAt: a.createdAt,
    };
  }

  /** 当前生效的发送通道：有启用的 SMTP 账号 → smtp；否则 → workbuddy（AI 邮箱，outbox） */
  function channelFor(classId) {
    const enabled = store.listMailAccounts(classId).filter((a) => a.enabled && a.host && a.username && a.password);
    return { channel: enabled.length ? 'smtp' : 'workbuddy', smtpCount: enabled.length, accounts: enabled };
  }

  function mapSend(s, items) {
    const out = {
      id: s.id, kind: s.kind, kindLabel: KIND_LABEL[s.kind] || s.kind,
      channel: s.channel, channelLabel: CHANNEL_LABEL[s.channel] || s.channel,
      subject: s.subject, body: s.body || '', campaignId: s.campaign_id || null, jobId: s.job_id || null,
      total: s.total, sent: s.sent, failed: s.failed, skipped: s.skipped,
      status: s.status, error: s.error || '', createdByName: s.created_by_name || '',
      createdAt: s.created_at, finishedAt: s.finished_at || null,
    };
    if (items) {
      out.items = items.map((i) => ({
        id: i.id, rosterId: i.rosterId, name: i.name, email: i.email, status: i.status,
        via: i.via || '', resp: i.resp || '', error: i.error || '', updatedAt: i.updatedAt,
      }));
    }
    return out;
  }

  function withJob(ctx, u, sendRow) {
    let job = null;
    if (sendRow.job_id) {
      const j = store.getNotifyJob(u.classId, sendRow.job_id);
      if (j) job = mapNotifyJob(j, { includePrompt: j.status === 'queued', baseUrl: appBase(ctx), root: config.root });
    }
    return job;
  }

  /** 10 分钟内同主题已成功（或已跳过）的邮箱 → 本批标 skipped，不重复发 */
  function dedupeItems(classId, subject, items) {
    const since = new Date(Date.now() - DEDUP_MS).toISOString();
    const recent = store.recentMailSentEmails(classId, subject, since);
    return items.map((it) => (recent.has(String(it.email || '').toLowerCase())
      ? { ...it, status: 'skipped', error: '10 分钟内已发过同主题邮件，自动跳过' }
      : { ...it, status: 'pending' }));
  }

  /** 创建一个 WorkBuddy AI 邮箱通知任务（outbox） */
  function createJob({ u, baseUrl, kind, subject, message = '', targets }) {
    return store.createNotifyJob({
      classId: u.classId, taskId: null, channel: 'email', kind, token: newSessionToken(),
      baseUrl, groupName: '', subject, message, targets, createdBy: u.id, createdByName: u.displayName,
    });
  }

  /** 创建并发送一封普通邮件通知（网页「发通知」与智能体草稿确认共用）；全部收件人 BCC 合并发 1 封；返回 { sendId, jobId, toSendCount, skipped } */
  function sendNotice({ classId, actor, subject, body, rosterIds, baseUrl }) {
    const subj = str(subject, 120);
    if (!subj) fail(400, '请填写邮件主题');
    const text = String(body ?? '').trim().slice(0, 5000);
    if (!text) fail(400, '请填写邮件正文');
    const ids = Array.isArray(rosterIds) ? [...new Set(rosterIds.map(Number).filter((n) => Number.isInteger(n) && n > 0))] : [];
    if (!ids.length) fail(400, '请选择收件人');
    const roster = new Map(store.listRoster(classId).map((r) => [r.id, r]));
    const recipients = [];
    const missing = [];
    for (const rid of ids) {
      const r = roster.get(rid);
      if (!r) fail(400, '名单里有同学已被删除，请刷新页面重试');
      if (!r.email || !EMAIL_RE.test(r.email)) { missing.push(r.name); continue; }
      recipients.push({ rosterId: r.id, name: r.name, studentNo: r.studentNo || '', email: r.email.trim() });
    }
    if (missing.length) fail(400, `这些同学没有邮箱（或邮箱格式不正确），请先到「班级名单」补全：${missing.join('、')}`);
    const ch = channelFor(classId);
    const u = { classId, id: actor.id ?? null, displayName: actor.name || '' };
    const items = dedupeItems(classId, subj, recipients);
    const toSend = items.filter((i) => i.status === 'pending');
    const skippedList = items.filter((i) => i.status === 'skipped').map((i) => ({ name: i.name, email: i.email }));
    let jobId = null;
    if (ch.channel === 'workbuddy' && toSend.length) {
      jobId = createJob({
        u, baseUrl, kind: 'mail_notice', subject: subj, message: text,
        targets: toSend.map((t) => ({ rosterId: t.rosterId, name: t.name, studentNo: t.studentNo, email: t.email })),
      });
    }
    const sendId = store.createMailSend({
      classId, kind: 'notice', channel: ch.channel, subject: subj, body: text, jobId, baseUrl, items,
      createdBy: u.id, createdByName: u.displayName,
    });
    kickSend(ch.channel, sendId, toSend.length);
    store.audit(classId, { id: u.id, name: u.displayName }, 'mail.notice.send',
      `发送邮件通知「${subj}」：${toSend.length} 人（${CHANNEL_LABEL[ch.channel]}，BCC 合并 1 封${skippedList.length ? `，防重复跳过 ${skippedList.length} 人` : ''}）`);
    return { sendId, jobId, toSendCount: toSend.length, skipped: skippedList };
  }

  /** 直连 SMTP 批次：排队发送；若没有需要发的（全被防重复跳过），直接标完成 */
  function kickSend(channel, sendId, pendingCount) {
    if (channel === 'smtp' && pendingCount > 0) { mailer.queueSmtpSend(sendId); return; }
    if (pendingCount === 0) {
      store.recountMailSend(sendId);
      store.updateMailSend(sendId, { status: 'done', finishedAt: store.now() });
    }
  }

  function parseAccountInput(b, existing) {
    const out = {};
    const host = str(b.host, 120).replace(/^smtps?:\/\//i, '').replace(/\/+$/, '');
    if (!host || !/^[A-Za-z0-9.-]+$/.test(host)) fail(400, '请填写正确的 SMTP 服务器地址（例如 smtp.qq.com）');
    out.host = host;
    const port = Number(b.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) fail(400, '端口应为 1–65535 的数字（SSL 常用 465，STARTTLS 常用 587）');
    out.port = port;
    out.secure = !(b.secure === false || b.secure === 0 || b.secure === '0' || b.secure === 'false');
    const username = str(b.username, 120);
    if (!EMAIL_RE.test(username)) fail(400, '发件账号要填完整邮箱地址（例如 12345@qq.com）');
    out.username = username;
    const password = String(b.password ?? '').trim();
    if (!existing && !password) fail(400, '请填写 SMTP 授权码 / 密码（不是邮箱登录密码）');
    if (password) {
      if (password.length > 300) fail(400, '授权码太长了');
      out.password = password;
    }
    out.label = str(b.label, 30) || username.split('@')[0];
    out.fromName = str(b.fromName, 40);
    out.enabled = !(b.enabled === false || b.enabled === 0 || b.enabled === '0' || b.enabled === 'false');
    return out;
  }

  const routes = {
    /* ================= 邮件通知 · 元数据（发通知 / 信息确认页面用） ================= */
    'GET /api/mail/meta': async (ctx) => {
      const u = requireUser(ctx);
      const ch = channelFor(u.classId);
      return {
        ok: true,
        channel: ch.channel,
        smtpCount: ch.smtpCount,
        smtpAccounts: ch.accounts.map((a) => ({ id: a.id, label: a.label || a.username, username: a.username })),
        roster: store.listRoster(u.classId).map((r) => ({ id: r.id, name: r.name, studentNo: r.studentNo || '', email: r.email || '' })),
        fieldTypes: MAIL_FIELD_TYPES.map((t) => ({ key: t, label: MAIL_FIELD_TYPE_LABELS[t] })),
      };
    },

    /* ================= SMTP 发件账号 ================= */
    'GET /api/mail/accounts': async (ctx) => {
      const u = requireUser(ctx);
      const ch = channelFor(u.classId);
      return { ok: true, accounts: store.listMailAccounts(u.classId).map(publicAccount), channel: ch.channel, smtpCount: ch.smtpCount };
    },

    'POST /api/mail/accounts': async (ctx) => {
      const u = requireUser(ctx);
      const input = parseAccountInput(ctx.body || {}, null);
      const id = store.addMailAccount({ classId: u.classId, ...input });
      store.audit(u.classId, { id: u.id, name: u.displayName }, 'mail.account.add', `新增发件账号「${input.label}」${input.username}（${input.host}:${input.port}，${input.secure ? 'SSL/TLS' : 'STARTTLS'}）`);
      return { ok: true, id, accounts: store.listMailAccounts(u.classId).map(publicAccount), channel: channelFor(u.classId).channel };
    },

    'PATCH /api/mail/accounts/:id': async (ctx) => {
      const u = requireUser(ctx);
      const id = idParam(ctx, '发件账号不存在');
      const existing = store.getMailAccount(u.classId, id);
      if (!existing) fail(404, '发件账号不存在');
      const input = parseAccountInput(ctx.body || {}, existing);
      store.updateMailAccount(u.classId, id, input);
      store.audit(u.classId, { id: u.id, name: u.displayName }, 'mail.account.update', `修改发件账号「${input.label}」${input.username}${input.password ? '（同时更新了授权码）' : ''}`);
      return { ok: true, accounts: store.listMailAccounts(u.classId).map(publicAccount), channel: channelFor(u.classId).channel };
    },

    'DELETE /api/mail/accounts/:id': async (ctx) => {
      const u = requireUser(ctx);
      const id = idParam(ctx, '发件账号不存在');
      const existing = store.getMailAccount(u.classId, id);
      if (!existing) fail(404, '发件账号不存在');
      store.deleteMailAccount(u.classId, id);
      store.audit(u.classId, { id: u.id, name: u.displayName }, 'mail.account.delete', `删除发件账号「${existing.label || existing.username}」${existing.username}`);
      return { ok: true, accounts: store.listMailAccounts(u.classId).map(publicAccount), channel: channelFor(u.classId).channel };
    },

    'POST /api/mail/accounts/:id/test': async (ctx) => {
      const u = requireUser(ctx);
      const id = idParam(ctx, '发件账号不存在');
      const acc = store.getMailAccount(u.classId, id);
      if (!acc) fail(404, '发件账号不存在');
      const name = acc.label || acc.username;
      try {
        await mailer.verify(acc);
        store.audit(u.classId, { id: u.id, name: u.displayName }, 'mail.account.test', `检测发信通道「${name}」${acc.username}：正常`);
        return { ok: true, detail: `「${name}」发信通道正常` };
      } catch (e) {
        const msg = String((e && e.message) || e).slice(0, 180);
        store.audit(u.classId, { id: u.id, name: u.displayName }, 'mail.account.test', `检测发信通道「${name}」${acc.username}：失败（${msg}）`);
        fail(400, `检测失败：${msg}`);
      }
    },

    /* ================= 发通知 ================= */
    'POST /api/mail/notices': async (ctx) => {
      const u = requireUser(ctx);
      const b = ctx.body || {};
      const baseUrl = appBase(ctx);
      const out = sendNotice({
        classId: u.classId, actor: { id: u.id, name: u.displayName },
        subject: b.subject, body: b.body, rosterIds: b.rosterIds, baseUrl,
      });
      const job = out.jobId ? store.getNotifyJob(u.classId, out.jobId) : null;
      return {
        ok: true,
        send: mapSend(store.getMailSend(u.classId, out.sendId), store.listMailSendItems(out.sendId)),
        job: job ? mapNotifyJob(job, { includePrompt: true, baseUrl, root: config.root }) : null,
        skipped: out.skipped,
      };
    },

    /* ================= 信息确认：解析预览 / 创建任务 ================= */
    'POST /api/mail/confirm/parse': async (ctx) => {
      const u = requireUser(ctx);
      const tableText = String((ctx.body || {}).table ?? '');
      if (tableText.length > 200000) fail(413, '粘贴的表格太大了（上限约 20 万字符）');
      const parsed = parseMailTable(tableText);
      if (!parsed) fail(400, '表格解析失败：第一行是表头，之后每行一位同学（第一列需为姓名），列之间用 Tab 或逗号分隔');
      if (parsed.headers.length > 30) fail(400, '列数太多（最多 30 列）');
      if (parsed.rows.length > 500) fail(400, '行数太多（一次最多 500 行）');
      const roster = store.listRoster(u.classId);
      const byName = new Map();
      for (const r of roster) if (!byName.has(r.name)) byName.set(r.name, r);
      const matched = [];
      const unmatched = [];
      const missingEmail = [];
      parsed.rows.forEach((row, idx) => {
        const nm = String(row[0] || '').trim();
        const r = byName.get(nm);
        if (!r) { unmatched.push({ rowIndex: idx, name: nm }); return; }
        const hasEmail = !!r.email && EMAIL_RE.test(r.email);
        if (!hasEmail) missingEmail.push(r.name);
        matched.push({ rowIndex: idx, name: r.name, studentNo: r.studentNo || '', email: hasEmail ? r.email.trim() : '', sendable: hasEmail });
      });
      return {
        ok: true, headers: parsed.headers, rowCount: parsed.rows.length, previewRows: parsed.rows.slice(0, 3),
        matched, unmatched, missingEmail, sendableCount: matched.filter((m) => m.sendable).length,
      };
    },

    'POST /api/mail/confirm/campaigns': async (ctx) => {
      const u = requireUser(ctx);
      const b = ctx.body || {};
      const title = str(b.title, 120);
      if (!title) fail(400, '请填写确认事项标题');
      const intro = str(b.intro, 800);
      const deadline = str(b.deadline, 80);
      const tableText = String(b.table ?? '');
      if (tableText.length > 200000) fail(413, '粘贴的表格太大了（上限约 20 万字符）');
      const parsed = parseMailTable(tableText);
      if (!parsed) fail(400, '表格解析失败：第一行是表头，之后每行一位同学（第一列需为姓名），列之间用 Tab 或逗号分隔');
      if (parsed.headers.length > 30) fail(400, '列数太多（最多 30 列）');
      if (parsed.rows.length > 500) fail(400, '行数太多（一次最多 500 行）');
      // 固定列（姓名列、学号列）不可设校验：即使请求里硬塞了 rules 也一律忽略
      let fields = sanitizeFields(b.fields, parsed.headers.length);
      if (fields) {
        parsed.headers.forEach((h, i) => { if (isFixedColumn(i, h)) fields[i] = null; });
        if (!fields.some(Boolean)) fields = null;
      }
      const roster = store.listRoster(u.classId);
      const byName = new Map();
      for (const r of roster) if (!byName.has(r.name)) byName.set(r.name, r);
      const seen = new Set();
      const recipients = [];
      const unmatched = [];
      const missingEmail = [];
      parsed.rows.forEach((row) => {
        const nm = String(row[0] || '').trim();
        const r = byName.get(nm);
        if (!r) { unmatched.push(nm); return; }
        if (seen.has(r.id)) return; // 同一位同学出现多行时只取第一行
        if (!r.email || !EMAIL_RE.test(r.email)) { missingEmail.push(r.name); return; }
        seen.add(r.id);
        recipients.push({
          rosterId: r.id, name: r.name, studentNo: r.studentNo || '', email: r.email.trim(),
          origRow: row.map((x) => String(x == null ? '' : x).slice(0, 200)), token: newRecipientToken(),
        });
      });
      if (!recipients.length) fail(400, '没有任何一行能匹配到名单里且有邮箱的同学（第一列需与名单姓名一致）');

      const ch = channelFor(u.classId);
      const baseUrl = appBase(ctx);
      const subject = `【请确认】${title}`;
      const { campaignId } = store.createConfirmCampaign({
        classId: u.classId, title, intro, deadline, headers: parsed.headers, fields,
        createdBy: u.id, createdByName: u.displayName, recipients,
      });
      const campaign = store.getConfirmCampaign(u.classId, campaignId);
      const recs = store.listConfirmRecipients(campaignId);
      const items = recs.map((rc) => ({ rosterId: rc.rosterId, name: rc.name, email: rc.email, status: 'pending' }));
      let jobId = null;
      let job = null;
      if (ch.channel === 'workbuddy') {
        const targets = recs.map((rc) => ({
          rosterId: rc.rosterId, name: rc.name, studentNo: rc.studentNo, email: rc.email,
          body: mailer.plainBodyFor('confirm', campaign, rc, baseUrl),
        }));
        jobId = createJob({ u, baseUrl, kind: 'mail_confirm', subject, message: '', targets });
        job = store.getNotifyJob(u.classId, jobId);
      }
      const sendId = store.createMailSend({
        classId: u.classId, kind: 'confirm', channel: ch.channel, subject, body: intro || `【信息确认】${title}`,
        campaignId, jobId, baseUrl, items, createdBy: u.id, createdByName: u.displayName,
      });
      store.updateConfirmRecipientsSendId(campaignId, sendId);
      kickSend(ch.channel, sendId, items.length);
      store.audit(u.classId, { id: u.id, name: u.displayName }, 'mail.confirm.create',
        `创建信息确认「${title}」：${recs.length} 人（${CHANNEL_LABEL[ch.channel]}${unmatched.length ? `，未匹配 ${unmatched.length} 行` : ''}${missingEmail.length ? `，缺邮箱 ${missingEmail.length} 人` : ''}）`);
      return {
        ok: true, campaignId,
        send: mapSend(store.getMailSend(u.classId, sendId), store.listMailSendItems(sendId)),
        job: job ? mapNotifyJob(job, { includePrompt: true, baseUrl, root: config.root }) : null,
        unmatched, missingEmail,
      };
    },

    'GET /api/mail/campaigns': async (ctx) => {
      const u = requireUser(ctx);
      return { ok: true, campaigns: store.listConfirmCampaigns(u.classId) };
    },

    'GET /api/mail/campaigns/:id': async (ctx) => {
      const u = requireUser(ctx);
      const c = store.getConfirmCampaign(u.classId, idParam(ctx, '确认任务不存在或已删除'));
      if (!c) fail(404, '确认任务不存在或已删除');
      const recs = store.listConfirmRecipients(c.id);
      const rows = recs.map((r) => {
        const resp = r.response;
        const filled = resp ? resp.row : null;
        return {
          recipientId: r.recipientId, name: r.name, studentNo: r.studentNo || '', email: r.email || '',
          orig: r.origRow, filled, choice: resp ? resp.choice : '', comment: resp ? resp.comment : '',
          updatedAt: resp ? resp.updatedAt : '',
          changed: filled ? filled.map((v, i) => String(v ?? '') !== String(r.origRow[i] ?? '')) : [],
        };
      });
      const stats = {
        total: rows.length,
        ok: rows.filter((r) => r.choice === 'ok').length,
        change: rows.filter((r) => r.choice === 'change').length,
      };
      stats.unreplied = stats.total - stats.ok - stats.change;
      return {
        ok: true,
        campaign: { id: c.id, title: c.title, intro: c.intro, deadline: c.deadline, headers: c.headers, fields: c.fields, createdAt: c.createdAt, createdByName: c.createdByName },
        stats, rows,
      };
    },

    'DELETE /api/mail/campaigns/:id': async (ctx) => {
      const u = requireUser(ctx);
      const c = store.getConfirmCampaign(u.classId, idParam(ctx, '确认任务不存在或已删除'));
      if (!c) fail(404, '确认任务不存在或已删除');
      store.deleteConfirmCampaign(u.classId, c.id);
      store.audit(u.classId, { id: u.id, name: u.displayName }, 'mail.confirm.delete', `删除信息确认「${c.title}」及其全部反馈数据`);
      return { ok: true };
    },

    'GET /api/mail/campaigns/:id/csv': async (ctx) => {
      const u = requireUser(ctx);
      const c = store.getConfirmCampaign(u.classId, idParam(ctx, '确认任务不存在或已删除'));
      if (!c) fail(404, '确认任务不存在或已删除');
      const recs = store.listConfirmRecipients(c.id);
      const esc = (x) => {
        const s = String(x == null ? '' : x);
        return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
      };
      const head = ['姓名', '学号', '确认结果', '留言', '更新时间', ...c.headers];
      const lines = [head.map(esc).join(',')];
      for (const r of recs) {
        const resp = r.response;
        const vals = resp && resp.row ? resp.row : r.origRow;
        lines.push([
          r.name, r.studentNo, CHOICE_LABEL[resp ? resp.choice : ''] || '', resp ? resp.comment : '',
          resp ? resp.updatedAt : '', ...vals,
        ].map(esc).join(','));
      }
      const csv = '\ufeff' + lines.join('\r\n');
      const dlName = `信息确认-${String(c.title || '').replace(/[\\/:*?"<>|\r\n]/g, '_').slice(0, 80) || '汇总'}.csv`;
      return {
        __raw: true, status: 200,
        headers: {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="confirm-${c.id}.csv"; filename*=UTF-8''${encodeURIComponent(dlName)}`,
        },
        body: Buffer.from(csv, 'utf8'),
      };
    },

    'POST /api/mail/campaigns/:id/remind': async (ctx) => {
      const u = requireUser(ctx);
      const c = store.getConfirmCampaign(u.classId, idParam(ctx, '确认任务不存在或已删除'));
      if (!c) fail(404, '确认任务不存在或已删除');
      const recs = store.listConfirmRecipients(c.id);
      const targets = recs.filter((r) => !r.response || r.response.choice === 'change');
      if (!targets.length) fail(400, '所有同学都已确认，没有需要提醒的人');
      const subject = `【请确认·提醒】${c.title}`;
      const ch = channelFor(u.classId);
      const baseUrl = appBase(ctx);
      const items = dedupeItems(u.classId, subject, targets.map((r) => ({
        rosterId: r.rosterId, name: r.name, email: r.email, status: 'pending',
      })));
      const toSend = items.filter((i) => i.status === 'pending');
      const skipped = items.length - toSend.length;
      let jobId = null;
      let job = null;
      if (ch.channel === 'workbuddy' && toSend.length) {
        const jobTargets = toSend.map((it) => {
          const rc = targets.find((r) => (it.rosterId != null && r.rosterId === it.rosterId) || r.name === it.name);
          return {
            rosterId: it.rosterId, name: it.name, studentNo: rc ? rc.studentNo : '', email: it.email,
            body: mailer.plainBodyFor('remind', c, rc, baseUrl),
          };
        });
        jobId = createJob({ u, baseUrl, kind: 'mail_confirm_remind', subject, message: '', targets: jobTargets });
        job = store.getNotifyJob(u.classId, jobId);
      }
      const sendId = store.createMailSend({
        classId: u.classId, kind: 'remind', channel: ch.channel, subject, body: `提醒未提交 / 需修改（${c.title}）`,
        campaignId: c.id, jobId, baseUrl, items, createdBy: u.id, createdByName: u.displayName,
      });
      kickSend(ch.channel, sendId, toSend.length);
      store.audit(u.classId, { id: u.id, name: u.displayName }, 'mail.confirm.remind',
        `提醒「${c.title}」未提交 / 需修改的 ${toSend.length} 人（${CHANNEL_LABEL[ch.channel]}${skipped ? `，防重复跳过 ${skipped} 人` : ''}）`);
      return {
        ok: true, targetCount: targets.length, skipped,
        send: mapSend(store.getMailSend(u.classId, sendId), store.listMailSendItems(sendId)),
        job: job ? mapNotifyJob(job, { includePrompt: true, baseUrl, root: config.root }) : null,
      };
    },

    /* ================= 发送记录 / 补发 / 取消 ================= */
    'GET /api/mail/sends': async (ctx) => {
      const u = requireUser(ctx);
      const lim = Number(ctx.url.searchParams.get('limit'));
      const limit = Number.isInteger(lim) && lim > 0 && lim <= 100 ? lim : 30;
      const rows = store.listMailSends(u.classId, limit);
      return {
        ok: true,
        sends: rows.map((s) => {
          const out = mapSend(s);
          if (s.job_id) {
            const j = store.getNotifyJob(u.classId, s.job_id);
            if (j) out.job = mapNotifyJob(j, { includePrompt: j.status === 'queued', baseUrl: appBase(ctx), root: config.root });
          }
          return out;
        }),
      };
    },

    'GET /api/mail/sends/:id': async (ctx) => {
      const u = requireUser(ctx);
      const id = idParam(ctx, '发送记录不存在');
      const s = store.getMailSend(u.classId, id);
      if (!s) fail(404, '发送记录不存在');
      return {
        ok: true,
        send: mapSend(s, store.listMailSendItems(s.id)),
        job: withJob(ctx, u, s),
      };
    },

    'POST /api/mail/sends/:id/cancel': async (ctx) => {
      const u = requireUser(ctx);
      const id = idParam(ctx, '发送记录不存在');
      const s = store.getMailSend(u.classId, id);
      if (!s) fail(404, '发送记录不存在');
      if (s.channel !== 'workbuddy') fail(409, '直连 SMTP 的批次由服务器直接发送，不能取消');
      if (s.status !== 'queued') fail(409, '这个批次已经开始执行或已结束，不能取消');
      if (s.job_id) {
        const job = store.getNotifyJob(u.classId, s.job_id);
        if (job && job.status === 'queued') store.updateNotifyJob(job.id, { status: 'cancelled', executed_at: store.now() });
        store.cancelMailSendByJob(s.job_id);
      } else {
        store.updateMailSend(s.id, { status: 'cancelled', error: '已取消', finishedAt: store.now() });
      }
      store.audit(u.classId, { id: u.id, name: u.displayName }, 'mail.send.cancel', `取消「${s.subject}」的邮件批次 #${s.id}`);
      return { ok: true, send: mapSend(store.getMailSend(u.classId, id), store.listMailSendItems(id)) };
    },

    'POST /api/mail/sends/:id/resend': async (ctx) => {
      const u = requireUser(ctx);
      const id = idParam(ctx, '发送记录不存在');
      const s = store.getMailSend(u.classId, id);
      if (!s) fail(404, '发送记录不存在');
      if (s.channel === 'smtp' && ['queued', 'running'].includes(s.status)) fail(409, '这个批次还在发送中，等它结束再补发');
      if (s.channel === 'workbuddy' && s.status === 'queued') fail(409, '本机 WorkBuddy 还没执行完这个批次，等回执写回后再补发');
      const failedItems = store.listMailSendItems(s.id).filter((i) => i.status === 'failed');
      if (!failedItems.length) fail(400, '这个批次没有未收到的同学，不需要补发');

      const kind = s.kind;
      const ch = channelFor(u.classId);
      const baseUrl = appBase(ctx);
      let newItems = failedItems.map((i) => ({ rosterId: i.rosterId, name: i.name, email: i.email, status: 'pending' }));
      if (kind === 'notice' || kind === 'remind') newItems = dedupeItems(u.classId, s.subject, newItems);
      const toSend = newItems.filter((i) => i.status === 'pending');

      let jobId = null;
      let job = null;
      if (ch.channel === 'workbuddy' && toSend.length) {
        let jobTargets;
        let jobKind;
        if (kind === 'notice') {
          jobKind = 'mail_notice';
          jobTargets = toSend.map((t) => ({ rosterId: t.rosterId, name: t.name, email: t.email }));
        } else if (kind === 'treehole') {
          jobKind = 'mail_treehole';
          jobTargets = toSend.map((t) => ({ rosterId: null, name: t.name, email: t.email, body: s.body || '' }));
        } else {
          const campaign = s.campaign_id ? store.getConfirmCampaign(u.classId, s.campaign_id) : null;
          if (!campaign) fail(400, '对应的信息确认任务已被删除，无法补发');
          const recs = store.listConfirmRecipients(campaign.id);
          jobKind = kind === 'remind' ? 'mail_confirm_remind' : 'mail_confirm';
          jobTargets = toSend.map((it) => {
            const rc = recs.find((r) => it.rosterId != null && r.rosterId === it.rosterId) || recs.find((r) => r.name === it.name);
            if (!rc) fail(400, `找不到 ${it.name} 的确认记录，无法补发`);
            return {
              rosterId: it.rosterId, name: it.name, studentNo: rc.studentNo || '', email: it.email,
              body: mailer.plainBodyFor(kind === 'remind' ? 'remind' : 'confirm', campaign, rc, baseUrl),
            };
          });
        }
        jobId = createJob({ u, baseUrl, kind: jobKind, subject: s.subject, message: kind === 'notice' ? (s.body || '') : '', targets: jobTargets });
        job = store.getNotifyJob(u.classId, jobId);
      }
      const newSendId = store.createMailSend({
        classId: u.classId, kind, channel: ch.channel, subject: s.subject, body: s.body || '',
        campaignId: s.campaign_id || null, jobId, baseUrl, items: newItems, createdBy: u.id, createdByName: u.displayName,
      });
      kickSend(ch.channel, newSendId, toSend.length);
      store.audit(u.classId, { id: u.id, name: u.displayName }, 'mail.send.resend',
        `补发「${s.subject}」未收到的 ${toSend.length} 人（原批次 #${s.id} → 新批次 #${newSendId}）`);
      return {
        ok: true, skipped: newItems.length - toSend.length,
        send: mapSend(store.getMailSend(u.classId, newSendId), store.listMailSendItems(newSendId)),
        job: job ? mapNotifyJob(job, { includePrompt: true, baseUrl, root: config.root }) : null,
      };
    },

    /* ================= 同学反馈页（免登录，凭专属 token） ================= */
    'GET /api/fb/:token': async (ctx) => {
      const rc = store.getConfirmRecipientByToken(String(ctx.params.token || ''));
      if (!rc) fail(404, '链接无效或已失效，请联系班长');
      const c = store.getConfirmCampaign(null, rc.campaignId);
      if (!c) fail(404, '链接无效或已失效，请联系班长');
      const cls = store.getClass(c.classId);
      const rec = store.listConfirmRecipients(c.id).find((x) => x.recipientId === rc.id);
      const resp = rec && rec.response ? rec.response : null;
      const useRow = resp && Array.isArray(resp.row) && resp.row.length === c.headers.length ? resp.row : rc.origRow;
      return {
        ok: true,
        title: c.title, intro: c.intro, deadline: c.deadline, headers: c.headers, fields: c.fields,
        name: rc.name, studentNo: rc.studentNo || '',
        row: useRow,
        previous: resp ? { choice: resp.choice, comment: resp.comment || '', row: resp.row || [], updatedAt: resp.updatedAt } : null,
        className: cls ? cls.name : '', school: cls ? cls.school : '', college: cls ? cls.college : '', grade: cls ? cls.grade : '',
      };
    },

    'POST /api/fb/:token': async (ctx) => {
      const rc = store.getConfirmRecipientByToken(String(ctx.params.token || ''));
      if (!rc) fail(404, '链接无效或已失效，请联系班长');
      const c = store.getConfirmCampaign(null, rc.campaignId);
      if (!c) fail(404, '链接无效或已失效，请联系班长');
      const b = ctx.body || {};
      const headers = c.headers;
      if (!Array.isArray(b.row) || b.row.length !== headers.length) fail(400, '提交的信息格式不正确，请刷新页面重试');
      const incoming = b.row.map((x) => String(x == null ? '' : x).trim().slice(0, 200));
      // 姓名列与学号列锁定只读：无论前端传什么，都按原始值处理
      for (let i = 0; i < headers.length; i++) if (isFixedColumn(i, headers[i])) incoming[i] = String(rc.origRow[i] ?? '');
      const errs = validateRow(incoming, headers, c.fields);
      if (errs.length) fail(400, errs.join('；'));
      const comment = str(b.comment, 500);
      const changed = incoming.some((v, i) => v !== String(rc.origRow[i] ?? '').trim());
      const choice = changed ? 'change' : 'ok';
      store.saveConfirmResponse(rc.id, { choice, comment, row: incoming });
      store.audit(c.classId, { name: rc.name }, 'mail.feedback', `信息确认「${c.title}」：${choice === 'ok' ? '已确认（未修改）' : '提交了修改'}`);
      return { ok: true, choice, changed, updatedAt: store.now() };
    },
  };

  return { handlers: routes, sendNotice };
}
