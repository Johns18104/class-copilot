/**
 * 匿名树洞（M4.3）路由：复刻旧「班级匿名树洞」的玩法并接入班级工作台。
 * - 同学端（免登录，#/t/<班级公开编号> 投递页，#/t/<班级公开编号>/wall 班级墙）
 * - 管理端（需登录，侧栏「匿名树洞」）：查看列表 / 标记已读·已处理 / 内部备注 / 删除 / 导出 CSV
 * 隐私：同学来稿不记录姓名、学号、IP、UA；IP 只在内存里做 60 秒冷却（不落库）。
 * 提醒：每封新留言按班级「通知邮箱」发一封提醒邮件（沿用旧版主题与版式，正文含留言内容与上墙状态）；
 *       配了启用的 SMTP 发件账号优先直连，否则走 WorkBuddy AI 邮箱 outbox（kind=mail_treehole），
 *       没填通知邮箱则只入库、不发邮件。邮件失败不影响投递。
 */
import { fail } from './http.js';
import { EMAIL_RE } from './mail.js';
import { newSessionToken } from './security.js';
import {
  TREEHOLE_MIN_LEN, TREEHOLE_MAX_LEN, TREEHOLE_COOLDOWN_MS, TREEHOLE_WALL_LIMIT, TREEHOLE_STATUS_LABELS,
  genNick, normalizeTreeholeContent, validateTreeholeContent, treeholeCare,
  treeholeMailSubject, treeholeMailPlain,
} from './treehole.js';

const HONEYPOT_FIELD = 'website';
const numEnv = (name, fallback) => {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
};

export function createTreeholeRoutes({ store, mailer, requireUser, appBase }) {
  const str = (v, max) => String(v ?? '').trim().slice(0, max);
  const idParam = (ctx) => {
    const id = Number(ctx.params.id);
    if (!Number.isInteger(id) || id <= 0) fail(404, '这条树洞不存在或已删除');
    return id;
  };
  const cooldownMs = () => numEnv('CC_TREEHOLE_COOLDOWN_MS', TREEHOLE_COOLDOWN_MS);

  /* ---------- 60 秒冷却（内存，按 班级 + IP；不落库） ---------- */
  const lastHit = new Map();
  function checkCooldown(classId, ip) {
    const key = `${classId}|${ip || ''}`;
    const now = Date.now();
    const prev = lastHit.get(key) || 0;
    if (now - prev < cooldownMs()) fail(429, '提交太频繁啦，休息一分钟再试试');
    return () => {
      lastHit.set(key, Date.now());
      if (lastHit.size > 2000) {
        for (const [k, t] of lastHit) if (Date.now() - t > cooldownMs() * 10) lastHit.delete(k);
      }
    };
  }

  function publicPost(p) {
    return {
      id: p.id, content: p.content, status: p.status, note: p.note, share: !!p.share, nick: p.nick || '',
      createdAt: p.createdAt, updatedAt: p.updatedAt,
      care: treeholeCare(p.content),
    };
  }

  /* ---------- 新留言邮件提醒（失败不影响投递） ---------- */
  function maybeRemind(classId, { content, share, nick }, baseUrl) {
    const to = str(store.getClassSettings(classId).notifyEmail, 120);
    if (!to || !EMAIL_RE.test(to)) return false;
    const enabled = store.listMailAccounts(classId).filter((a) => a.enabled && a.host && a.username && a.password);
    const channel = enabled.length ? 'smtp' : 'workbuddy';
    const subject = treeholeMailSubject();
    const body = treeholeMailPlain({ content, share, nick });
    const items = [{ rosterId: null, name: '班长通知邮箱', email: to, status: 'pending' }];
    let jobId = null;
    if (channel === 'workbuddy') {
      jobId = store.createNotifyJob({
        classId, taskId: null, channel: 'email', kind: 'mail_treehole', token: newSessionToken(),
        baseUrl, groupName: '', subject, message: '',
        targets: [{ rosterId: null, name: '班长通知邮箱', email: to, body }],
        createdBy: null, createdByName: '匿名树洞',
      });
    }
    const sendId = store.createMailSend({
      classId, kind: 'treehole', channel, subject, body, jobId, baseUrl, items,
      createdBy: null, createdByName: '匿名树洞',
    });
    if (channel === 'smtp') mailer.queueSmtpSend(sendId);
    store.audit(classId, { id: null, name: '系统' }, 'treehole.notify',
      `树洞新留言邮件提醒：发到通知邮箱 ${to}（${channel === 'smtp' ? '直连 SMTP' : 'WorkBuddy AI 邮箱'}）`);
    return true;
  }

  return {
    /* ================= 同学端（免登录） ================= */

    'GET /api/t/:publicId': async (ctx) => {
      const cls = store.getClassByPublicId(ctx.params.publicId);
      if (!cls) fail(404, '这个班级的匿名树洞打不开，请确认链接是否正确');
      return {
        ok: true,
        className: cls.name || '', school: cls.school || '', college: cls.college || '', grade: cls.grade || '',
        term: cls.term || '',
        minLen: TREEHOLE_MIN_LEN, maxLen: TREEHOLE_MAX_LEN, cooldownSec: Math.round(cooldownMs() / 1000),
        wallLimit: TREEHOLE_WALL_LIMIT,
      };
    },

    'POST /api/t/:publicId/posts': async (ctx) => {
      const cls = store.getClassByPublicId(ctx.params.publicId);
      if (!cls) fail(404, '这个班级的匿名树洞打不开，请确认链接是否正确');
      const b = ctx.body || {};
      // 蜜罐：正常页面里这个隐藏字段是空的；被填了就当成功收下但直接丢弃，不提示机器人
      if (String(b[HONEYPOT_FIELD] ?? '').trim()) return { ok: true, notified: false, share: false, nick: '' };
      const doneCool = checkCooldown(cls.id, ctx.ip);
      const content = normalizeTreeholeContent(b.content);
      const err = validateTreeholeContent(content);
      if (err) fail(400, err);
      const wantShare = Boolean(b.share);
      let share = false;
      let nick = '';
      if (wantShare) {
        share = true;
        nick = genNick(store.treeholeWallNicks(cls.id));
      }
      const id = store.createTreeholePost(cls.id, { content, share, nick });
      doneCool();
      store.audit(cls.id, { id: null, name: '匿名同学' }, 'treehole.post',
        `收到新的匿名来信 #${id}（${share ? `展示到班级墙，昵称「${nick}」` : '仅班长可见'}）`);
      let notified = false;
      try {
        notified = maybeRemind(cls.id, { content, share, nick }, appBase(ctx));
      } catch (e) {
        console.error('[treehole] 邮件提醒失败：', e && e.message ? e.message : e);
      }
      return { ok: true, notified, share, nick };
    },

    'GET /api/t/:publicId/wall': async (ctx) => {
      const cls = store.getClassByPublicId(ctx.params.publicId);
      if (!cls) fail(404, '这个班级的匿名树洞打不开，请确认链接是否正确');
      const posts = store.listTreeholeWall(cls.id, TREEHOLE_WALL_LIMIT).map((p) => ({
        nick: p.nick || '匿名的水果', content: p.content, at: String(p.createdAt || '').slice(0, 10),
      }));
      return { ok: true, className: cls.name || '', school: cls.school || '', posts };
    },

    /* ================= 管理端（需登录） ================= */

    'GET /api/treehole': async (ctx) => {
      const u = requireUser(ctx);
      const settings = store.getClassSettings(u.classId);
      return {
        ok: true,
        posts: store.listTreeholePosts(u.classId).map(publicPost),
        counts: store.treeholeCounts(u.classId),
        meta: {
          notifyEmail: settings.notifyEmail || '',
          cooldownSec: Math.round(cooldownMs() / 1000),
          minLen: TREEHOLE_MIN_LEN, maxLen: TREEHOLE_MAX_LEN, wallLimit: TREEHOLE_WALL_LIMIT,
        },
      };
    },

    'GET /api/treehole/summary': async (ctx) => {
      const u = requireUser(ctx);
      return { ok: true, counts: store.treeholeCounts(u.classId) };
    },

    'GET /api/treehole/export': async (ctx) => {
      const u = requireUser(ctx);
      const cls = store.getClass(u.classId);
      const posts = store.listTreeholePosts(u.classId);
      const esc = (x) => {
        const s = String(x == null ? '' : x);
        return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
      };
      const lines = [['编号', '状态', '上墙', '昵称', '内容', '内部备注', '收到时间'].join(',')];
      for (const p of posts) {
        lines.push([
          String(p.id), TREEHOLE_STATUS_LABELS[p.status] || p.status, p.share ? '是' : '否', p.nick || '',
          p.content, p.note || '', p.createdAt,
        ].map(esc).join(','));
      }
      const csv = '\ufeff' + lines.join('\r\n');
      const dlName = `匿名树洞-${String((cls && cls.name) || '').replace(/[\\/:*?"<>|\r\n]/g, '_').slice(0, 60) || '班级'}.csv`;
      return {
        __raw: true, status: 200,
        headers: {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="treehole-export.csv"; filename*=UTF-8''${encodeURIComponent(dlName)}`,
        },
        body: Buffer.from(csv, 'utf8'),
      };
    },

    'PATCH /api/treehole/:id': async (ctx) => {
      const u = requireUser(ctx);
      const id = idParam(ctx);
      const post = store.getTreeholePost(u.classId, id);
      if (!post) fail(404, '这条树洞不存在或已删除');
      const b = ctx.body || {};
      const patch = {};
      if ('status' in b) {
        if (!TREEHOLE_STATUS_LABELS[b.status]) fail(400, '状态只能是未读 / 已读 / 已处理');
        patch.status = b.status;
      }
      if ('note' in b) patch.note = str(b.note, 500);
      if (!Object.keys(patch).length) fail(400, '没有要保存的内容');
      store.updateTreeholePost(u.classId, id, patch);
      const bits = [];
      if (patch.status && patch.status !== post.status) bits.push(`标为「${TREEHOLE_STATUS_LABELS[patch.status]}」`);
      if (patch.note !== undefined && patch.note !== post.note) bits.push('更新内部备注');
      store.audit(u.classId, { id: u.id, name: u.displayName }, 'treehole.update', `树洞 #${id}：${bits.join('，') || '无变化'}`);
      return { ok: true, post: publicPost(store.getTreeholePost(u.classId, id)), counts: store.treeholeCounts(u.classId) };
    },

    'DELETE /api/treehole/:id': async (ctx) => {
      const u = requireUser(ctx);
      const id = idParam(ctx);
      const post = store.getTreeholePost(u.classId, id);
      if (!post) fail(404, '这条树洞不存在或已删除');
      store.deleteTreeholePost(u.classId, id);
      store.audit(u.classId, { id: u.id, name: u.displayName }, 'treehole.delete', `删除树洞 #${id}`);
      return { ok: true, counts: store.treeholeCounts(u.classId) };
    },
  };
}
