import { HttpError, fail, readJson, parseCookies, serializeCookie, sendJson, sendError } from './http.js';
import { hashPassword, verifyPassword, passwordProblem, newSessionToken, sha256Hex } from './security.js';
import { parseRosterText } from './roster.js';

const COOKIE_NAME = 'cc_session';
const USERNAME_RE = /^[A-Za-z][A-Za-z0-9_.-]{2,31}$/;

const str = (v, max) => String(v ?? '').trim().slice(0, max);

export function createApi({ store, config, limiters, version }) {
  // 用于「账号不存在」时也走一次 scrypt，避免靠响应时间猜账号是否存在
  const DUMMY_HASH = hashPassword('dummy-password-for-timing');

  function publicUser(u) {
    return {
      id: u.id,
      username: u.username,
      displayName: u.displayName ?? u.display_name,
      role: u.role,
      classId: u.classId ?? u.class_id,
    };
  }

  function publicClass(c) {
    if (!c) return null;
    return {
      id: c.id,
      name: c.name,
      school: c.school,
      college: c.college,
      grade: c.grade,
      term: c.term,
      isDemo: !!c.is_demo,
      createdAt: c.created_at,
    };
  }

  function extraCookies(ctx, token, maxAgeSec) {
    ctx.cookies.push(serializeCookie(COOKIE_NAME, token || '', { maxAge: maxAgeSec, secure: ctx.secure }));
  }

  function startSession(ctx, user) {
    const token = newSessionToken();
    const ttlSec = config.sessionDays * 86400;
    const expiresAt = new Date(Date.now() + ttlSec * 1000).toISOString();
    store.createSession({
      userId: user.id,
      tokenHash: sha256Hex(token),
      expiresAt,
      ip: ctx.ip,
      ua: ctx.req.headers['user-agent'] || '',
    });
    extraCookies(ctx, token, ttlSec);
  }

  function loadSession(ctx) {
    const token = parseCookies(ctx.req)[COOKIE_NAME];
    if (!token) return;
    const row = store.findSession(sha256Hex(token));
    if (!row) return;
    ctx.token = token;
    ctx.user = {
      id: row.user_id,
      classId: row.class_id,
      username: row.username,
      displayName: row.display_name,
      role: row.role,
    };
  }

  function requireUser(ctx) {
    if (!ctx.user) fail(401, '请先登录');
    return ctx.user;
  }

  const handlers = {
    'GET /api/health': async () => ({ ok: true, version }),

    'GET /api/setup/status': async () => ({ ok: true, initialised: store.classCount() > 0 }),

    /* 初始化向导：只在系统里还没有任何班级时可调用一次 */
    'POST /api/setup': async (ctx) => {
      if (store.classCount() > 0) fail(409, '系统已初始化，请直接登录');
      const b = ctx.body;
      const school = str(b.school, 80);
      const college = str(b.college, 80);
      const grade = str(b.grade, 40);
      const className = str(b.className, 60) || str(b.class, 60);
      const term = str(b.term, 40);
      if (!className) fail(400, '请填写班级名称');

      const admin = b.admin && typeof b.admin === 'object' ? b.admin : {};
      const username = String(admin.username || '').trim();
      const displayName = str(admin.displayName, 32);
      const password = String(admin.password || '');
      if (!USERNAME_RE.test(username)) fail(400, '管理员账号需以字母开头，3–32 位，可用字母、数字、点、下划线、连字符');
      if (!displayName) fail(400, '请填写管理员姓名');
      const problem = passwordProblem(password);
      if (problem) fail(400, problem);
      if (store.findUserByUsername(username)) fail(409, '这个账号已被使用，换一个');

      const rosterText = typeof b.rosterText === 'string' ? b.rosterText : '';
      const parsed = parseRosterText(rosterText);
      if (parsed.rows.length > 500) fail(400, '名单一次最多 500 人');

      const passwordHash = hashPassword(password);
      const out = store.tx(() => {
        if (store.classCount() > 0) fail(409, '系统已初始化，请直接登录');
        const classId = store.createClass({ name: className, school, college, grade, term });
        const userId = store.createUser({ classId, username, displayName, passwordHash, role: 'owner' });
        let added = 0;
        if (parsed.rows.length) added = store.importRoster(classId, parsed.rows).added;
        store.audit(
          classId,
          { id: userId, name: displayName },
          'setup.initialise',
          `初始化班级「${className}」，导入名单 ${added} 人`
        );
        return { classId, userId, added, skipped: parsed.rows.length - added + parsed.skipped.length };
      });

      const user = { id: out.userId, classId: out.classId, username, displayName, role: 'owner' };
      startSession(ctx, user);
      return {
        ok: true,
        user: publicUser(user),
        class: publicClass(store.getClass(out.classId)),
        roster: { added: out.added, skipped: out.skipped },
      };
    },

    'POST /api/auth/login': async (ctx) => {
      if (store.classCount() === 0) fail(409, '系统尚未初始化');
      const username = String(ctx.body.username || '').trim();
      const password = String(ctx.body.password || '');
      if (!username || !password) fail(400, '请输入账号和密码');

      const keyUser = `user:${username.toLowerCase()}`;
      const keyIp = `ip:${ctx.ip}`;
      for (const [limiter, key] of [[limiters.account, keyUser], [limiters.ip, keyIp]]) {
        const r = limiter.check(key);
        if (r.blocked) {
          fail(429, `尝试次数过多，请 ${Math.max(1, Math.ceil(r.retryAfterSec / 60))} 分钟后再试`);
        }
      }

      const u = store.findUserByUsername(username);
      let ok = false;
      if (u && !u.disabled) ok = verifyPassword(password, u.password_hash);
      else verifyPassword(password, DUMMY_HASH);

      if (!ok) {
        limiters.account.fail(keyUser);
        limiters.ip.fail(keyIp);
        fail(401, '账号或密码不正确');
      }

      limiters.account.reset(keyUser);
      store.touchLogin(u.id);
      const user = { id: u.id, classId: u.class_id, username: u.username, displayName: u.display_name, role: u.role };
      startSession(ctx, user);
      store.audit(u.class_id, { id: u.id, name: u.display_name }, 'auth.login', `登录成功（IP ${ctx.ip}）`);
      return { ok: true, user: publicUser(user), class: publicClass(store.getClass(u.class_id)) };
    },

    'POST /api/auth/logout': async (ctx) => {
      if (ctx.token) store.deleteSessionByHash(sha256Hex(ctx.token));
      extraCookies(ctx, '', 0);
      return { ok: true };
    },

    'GET /api/auth/me': async (ctx) => {
      const u = requireUser(ctx);
      return { ok: true, user: publicUser(u), class: publicClass(store.getClass(u.classId)) };
    },

    /* 改密码后：该账号所有设备的会话全部失效，当前设备换发新会话 */
    'POST /api/auth/change-password': async (ctx) => {
      const u = requireUser(ctx);
      const currentPassword = String(ctx.body.currentPassword || '');
      const newPassword = String(ctx.body.newPassword || '');
      const row = store.findUserById(u.id);
      if (!row || !verifyPassword(currentPassword, row.password_hash)) fail(400, '当前密码不正确');
      const problem = passwordProblem(newPassword);
      if (problem) fail(400, problem);
      if (newPassword === currentPassword) fail(400, '新密码不能和当前密码相同');

      store.updatePassword(u.id, hashPassword(newPassword));
      store.deleteSessionsForUser(u.id);
      startSession(ctx, u);
      store.audit(u.classId, { id: u.id, name: u.displayName }, 'password.change', '修改密码，其他设备已全部退出登录');
      return { ok: true };
    },

    'GET /api/overview': async (ctx) => {
      const u = requireUser(ctx);
      return {
        ok: true,
        class: publicClass(store.getClass(u.classId)),
        stats: {
          rosterCount: store.rosterCount(u.classId),
          userCount: store.countUsers(u.classId),
          auditCount: store.auditCount(u.classId),
        },
        recentAudit: store.listAudit(u.classId, 6),
      };
    },

    'GET /api/roster': async (ctx) => {
      const u = requireUser(ctx);
      return { ok: true, roster: store.listRoster(u.classId) };
    },

    'POST /api/roster/import': async (ctx) => {
      const u = requireUser(ctx);
      const text = typeof ctx.body.text === 'string' ? ctx.body.text : '';
      if (!text.trim()) fail(400, '请先粘贴名单');
      const parsed = parseRosterText(text);
      if (!parsed.rows.length) fail(400, '没有识别到可导入的名单行，每行写「学号 姓名 邮箱 手机」或「姓名」');
      if (parsed.rows.length > 500) fail(400, '一次最多导入 500 人');
      const r = store.importRoster(u.classId, parsed.rows);
      store.audit(
        u.classId,
        { id: u.id, name: u.displayName },
        'roster.import',
        `导入名单：新增 ${r.added} 人，已存在 ${r.skipped} 人` + (parsed.skipped.length ? `，${parsed.skipped.length} 行无法识别` : '')
      );
      return {
        ok: true,
        added: r.added,
        skipped: r.skipped,
        invalid: parsed.skipped.slice(0, 20),
        total: store.rosterCount(u.classId),
      };
    },

    'GET /api/audit': async (ctx) => {
      const u = requireUser(ctx);
      return { ok: true, entries: store.listAudit(u.classId, 100) };
    },
  };

  function clientIp(req) {
    if (config.trustProxy) {
      const xff = req.headers['x-forwarded-for'];
      if (typeof xff === 'string' && xff.trim()) return xff.split(',')[0].trim();
    }
    return req.socket.remoteAddress || '';
  }

  function isSecure(req) {
    if (config.cookieSecure) return true;
    if (typeof req.socket.encrypted === 'boolean' && req.socket.encrypted) return true;
    return config.trustProxy && req.headers['x-forwarded-proto'] === 'https';
  }

  /** 仅接受同源请求的状态变更（配合 SameSite=Lax cookie 防 CSRF） */
  function checkOrigin(req) {
    const origin = req.headers.origin;
    if (origin) {
      let host = '';
      try { host = new URL(origin).host; } catch { fail(403, '来源校验失败'); }
      if (host !== req.headers.host) fail(403, '已拒绝跨站请求');
    }
    const site = req.headers['sec-fetch-site'];
    if (site && site !== 'same-origin' && site !== 'none') fail(403, '已拒绝跨站请求');
  }

  async function handle(req, res, url) {
    const pathname = url.pathname.replace(/\/+$/, '') || '/';
    const ctx = {
      req, res, url, body: null, user: null, token: null, cookies: [],
      ip: clientIp(req), secure: isSecure(req),
    };
    try {
      const fn = handlers[`${req.method} ${pathname}`];
      if (!fn) fail(404, '接口不存在');
      loadSession(ctx);
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        checkOrigin(req);
        ctx.body = await readJson(req);
      }
      const out = await fn(ctx);
      const headers = ctx.cookies.length ? { 'Set-Cookie': ctx.cookies } : {};
      sendJson(res, 200, out, headers);
    } catch (err) {
      if (res.headersSent) { try { res.end(); } catch { /* ignore */ } return; }
      if (err instanceof HttpError) {
        const headers = ctx.cookies.length ? { 'Set-Cookie': ctx.cookies } : {};
        sendError(res, err.status, err.message, headers);
        return;
      }
      console.error('[api] unexpected error:', err);
      sendError(res, 500, '服务器开小差了，请稍后再试');
    }
  }

  return { handle, handlers };
}
