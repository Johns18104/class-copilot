import crypto from 'node:crypto';
import { HttpError, fail, readJson, readBinary, parseCookies, serializeCookie, sendJson, sendError } from './http.js';
import { hashPassword, verifyPassword, passwordProblem, newSessionToken, sha256Hex, signValue, verifyValue } from './security.js';
import { parseRosterText } from './roster.js';
import { buildZip, safeName } from './zip.js';
import { defaultMessage, emailSubject, testEmailSubject, testEmailMessage, mailFooter, studentLink, mapNotifyJob, platformInfo, jobDelivery } from './notify.js';
import { MATERIAL_COLORS, MATERIAL_TYPES, materialDefaultKey, materialRemindText } from './material.js';
import { createMailer } from './mailer.js';
import { createMailRoutes } from './mail-routes.js';
import { createTreeholeRoutes } from './treehole-routes.js';
import { createNamecheckRoutes } from './namecheck-routes.js';
import { createRosterRoutes } from './roster-routes.js';
import { createAgentRoutes } from './agent-routes.js';
import { createDemoApiHandlers } from './demo-api.js';
import { createClassRoutes } from './class-routes.js';
import { createCloudRoutes } from './cloud-consent.js';
import { accessFor, hasPerm, normalizePermissions, PERM_DENIED_MESSAGE, FORCE_PASSWORD_ALLOW, ROLE_OWNER } from './class-members.js';
import { collectTaskInput, materialTaskInput, createMaterialTaskFromInput, parseAllowTypes, parseDeadline, parseMaxMb, parseMaterialAutoClose } from './task-input.js';

const COOKIE_NAME = 'cc_session';
const STUDENT_COOKIE = 'cc_stu';
const STUDENT_COOKIE_DAYS = 30;
const USERNAME_RE = /^[A-Za-z][A-Za-z0-9_.-]{2,31}$/;

/** 收集任务允许的文件类别：键存库，值是扩展名白名单（不含 html/svg/js 等可执行内容） */
const FILE_TYPES = {
  doc: { label: '文档', exts: ['pdf', 'doc', 'docx', 'wps', 'txt', 'md', 'rtf', 'odt'] },
  sheet: { label: '表格', exts: ['xls', 'xlsx', 'csv', 'et', 'ods'] },
  slide: { label: '演示', exts: ['ppt', 'pptx', 'dps', 'odp'] },
  image: { label: '图片', exts: ['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'heic', 'heif'] },
  archive: { label: '压缩包', exts: ['zip', 'rar', '7z'] },
};
const ALLOWED_EXTS = new Set(Object.values(FILE_TYPES).flatMap((t) => t.exts));
const EXT_MIME = {
  pdf: 'application/pdf', doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp',
  zip: 'application/zip',
};

const str = (v, max) => String(v ?? '').trim().slice(0, max);

// 任务入参校验统一在 task-input.js（网页接口与智能体草稿共用）

function attachmentHeaders(ext, originalName) {
  const ascii = `download.${ext || 'bin'}`;
  const utf8 = encodeURIComponent(originalName || ascii).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
  return {
    'Content-Type': 'application/octet-stream',
    'Content-Disposition': `attachment; filename="${ascii}"; filename*=UTF-8''${utf8}`,
  };
}

function safeFileInput(raw) {
  return String(raw ?? '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 160);
}

export function createApi({ store, config, limiters, storage, version, demo = false }) {
  const files = storage || createStorage(config);
  // 演示模式（?demo=1）：独立内存库 + 虚构示例数据；自动以演示管理员身份浏览，所有写请求一律拒绝
  const demoUserRow = demo ? store.findUserByUsername('demo') : null;
  if (demo && !demoUserRow) throw new Error('演示数据缺少演示管理员账号');
  // 用于「账号不存在」时也走一次 scrypt，避免靠响应时间猜账号是否存在
  const DUMMY_HASH = hashPassword('dummy-password-for-timing');

  /** 某账号可见的班级列表（用于切换器） */
  function classListOf(u) {
    const list = u.classes || (u.id ? store.listMembershipsForUser(u.id) : []);
    return list.map((m) => ({
      id: m.classId ?? m.id,
      name: m.cls ? m.cls.name : (m.name || ''),
      role: m.role,
      archived: !!(m.cls ? m.cls.archived_at : m.archived),
      isCurrent: (m.classId ?? m.id) === (u.classId ?? u.class_id),
      isDefault: (m.classId ?? m.id) === (u.defaultClassId ?? u.class_id),
    }));
  }

  function publicUser(u) {
    const role = u.role;
    return {
      id: u.id,
      username: u.username,
      displayName: u.displayName ?? u.display_name,
      role,
      classId: u.classId ?? u.class_id,
      permissions: u.permissions || normalizePermissions(role, null),
      mustChangePassword: !!u.mustChangePassword,
      classes: classListOf(u),
      ...(demo ? { demo: true } : {}),
    };
  }

  function parseClassSettings(raw) {
    try {
      const o = JSON.parse(raw || '{}');
      return {
        wechatGroup: typeof o.wechatGroup === 'string' ? o.wechatGroup : '',
        notifyEmail: typeof o.notifyEmail === 'string' ? o.notifyEmail : '',
      };
    } catch {
      return { wechatGroup: '', notifyEmail: '' };
    }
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
      publicId: c.public_id,
      settings: parseClassSettings(c.settings),
      isDemo: !!c.is_demo,
      createdAt: c.created_at,
    };
  }

  /** 本机 WorkBuddy 执行通知任务时访问服务的基地址 */
  function appBase(ctx) {
    if (config.appUrl) return config.appUrl;
    const proto = ctx.secure ? 'https' : 'http';
    return `${proto}://${ctx.req.headers.host || `${config.host}:${config.port}`}`;
  }

  function notifyIdParam(ctx) {
    const id = Number(ctx.params.id);
    if (!Number.isInteger(id) || id <= 0) fail(404, '通知任务不存在');
    return id;
  }

  function mapTask(t) {
    return {
      id: t.id,
      title: t.title,
      description: t.description,
      deadline: t.deadline || null,
      allowTypes: String(t.allow_types || '').split(',').filter(Boolean),
      maxMb: t.max_mb,
      status: t.status,
      pinned: !!t.pinned,
      createdAt: t.created_at,
      closedAt: t.closed_at || null,
    };
  }

  const uploadKey = (classId, storedName, ext) => files.keyOf(classId, storedName, ext);
  async function removeUploads(classId, list) {
    for (const f of list) await files.del(uploadKey(classId, f.stored_name ?? f.storedName, f.ext));
  }
  function sha256Buffer(buf) {
    return crypto.createHash('sha256').update(buf).digest('hex');
  }

  /* ---------- 同学免登录身份：HMAC 签名的 cc_stu cookie ---------- */
  function loadStudent(ctx) {
    const token = parseCookies(ctx.req)[STUDENT_COOKIE];
    if (!token) return null;
    const payload = verifyValue(token, store.getAppSecret());
    if (!payload || !payload.cid || !payload.rid || !payload.exp || payload.exp < Date.now()) return null;
    const member = store.getRosterMember(payload.cid, payload.rid);
    if (!member) return null;
    return { classId: payload.cid, rosterId: payload.rid, name: member.name, studentNo: member.student_no || '' };
  }
  function setStudentCookie(ctx, { cid, rid, pid }) {
    const maxAge = STUDENT_COOKIE_DAYS * 86400;
    const token = signValue({ cid, rid, pid, exp: Date.now() + maxAge * 1000 }, store.getAppSecret());
    ctx.cookies.push(serializeCookie(STUDENT_COOKIE, token, { maxAge, secure: ctx.secure }));
  }
  function requireStudent(ctx) {
    const s = loadStudent(ctx);
    if (!s) fail(401, '请先选择你的名字');
    return s;
  }
  function taskIdParam(ctx) {
    const id = Number(ctx.params.id);
    if (!Number.isInteger(id) || id <= 0) fail(404, '任务不存在');
    return id;
  }
  function adminTask(ctx, classId) {
    const task = store.getCollectTask(classId, taskIdParam(ctx));
    if (!task) fail(404, '任务不存在或已被删除');
    return task;
  }
  function extAllowedForTask(task, ext) {
    return String(task.allow_types || '').split(',').some((k) => FILE_TYPES[k]?.exts.includes(ext));
  }

  /* ---------- 纸质材料收发统计：辅助 ---------- */
  function materialColor(v) {
    const c = String(v || 'slate');
    if (!MATERIAL_COLORS.includes(c)) fail(400, '颜色不在可选范围内');
    return c;
  }
  function mapMaterialTask(t) {
    const meta = MATERIAL_TYPES[t.type] || MATERIAL_TYPES.other;
    return {
      id: t.id,
      type: t.type,
      typeLabel: meta.label,
      title: t.title,
      notice: t.notice || '',
      deadline: t.deadline || '',
      state: t.state,
      pinned: !!t.pinned_at,
      autoCloseAt: t.auto_close_at || null,
      createdAt: t.created_at,
      closedAt: t.closed_at || null,
      rosterN: Number(t.roster_n ?? t.rosterN ?? 0),
      marked: Number(t.marked ?? 0),
    };
  }
  function materialTask(ctx, classId) {
    store.expireMaterialTasks(classId);
    const id = Number(ctx.params.id);
    if (!Number.isInteger(id) || id <= 0) fail(404, '任务不存在或已被删除');
    const task = store.getMaterialTask(classId, id);
    if (!task) fail(404, '任务不存在或已被删除');
    return task;
  }
  function materialDetailPayload(classId, taskId) {
    const d = store.getMaterialTaskDetail(classId, taskId);
    if (!d) fail(404, '任务不存在或已被删除');
    const marked = d.students.filter((x) => x.marked).length;
    return {
      task: mapMaterialTask({ ...d.task, roster_n: d.students.length, marked }),
      statuses: d.statuses,
      students: d.students,
      defaultStatusId: d.defaultStatusId,
    };
  }
  function materialDefaultStatusId(taskId, type) {
    const key = materialDefaultKey(type);
    if (!key) return null;
    const st = store.listMaterialStatuses(taskId).find((s) => s.key === key);
    return st ? st.id : null;
  }
  function materialPublicClass(ctx) {
    const cls = store.getClassByPublicId(ctx.params.publicId);
    if (!cls) fail(404, '班级入口不存在，请向班长确认链接');
    return cls;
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
      classId: user.classId ?? null,
      tokenHash: sha256Hex(token),
      expiresAt,
      ip: ctx.ip,
      ua: ctx.req.headers['user-agent'] || '',
    });
    extraCookies(ctx, token, ttlSec);
  }

  function loadSession(ctx) {
    if (demo) {
      // 演示模式不需要也不读取真实会话：固定以演示管理员身份只读浏览
      const role = demoUserRow.role || ROLE_OWNER;
      ctx.user = {
        id: demoUserRow.id,
        classId: demoUserRow.class_id,
        defaultClassId: demoUserRow.class_id,
        username: demoUserRow.username,
        displayName: demoUserRow.display_name,
        role,
        permissions: normalizePermissions(role, null),
        mustChangePassword: false,
      };
      return;
    }
    const token = parseCookies(ctx.req)[COOKIE_NAME];
    if (!token) return;
    const row = store.findSession(sha256Hex(token));
    if (!row) return;
    ctx.token = token;
    // 多班级：会话里带当前班级（sessions.class_id），没有或已失效时回落到默认班 / 第一个可管理的班
    const memberships = store.listMembershipsForUser(row.user_id);
    const fallback = memberships.find((m) => m.classId === row.class_id) || memberships[0];
    const current = (row.session_class_id ? memberships.find((m) => m.classId === row.session_class_id) : null) || fallback;
    if (!current) return;
    const role = current.role === ROLE_OWNER ? ROLE_OWNER : 'admin';
    ctx.user = {
      id: row.user_id,
      classId: current.classId,
      defaultClassId: row.class_id,
      username: row.username,
      displayName: row.display_name,
      role,
      permissions: normalizePermissions(role, current.permissions),
      mustChangePassword: !!row.must_change_password,
      classes: memberships,
    };
  }

  function requireUser(ctx) {
    if (!ctx.user) fail(401, '请先登录');
    return ctx.user;
  }

  const mailer = createMailer({ store, config });
  const mailRoutes = createMailRoutes({ store, config, mailer, requireUser, appBase });
  const treeholeRoutes = createTreeholeRoutes({ store, mailer, requireUser, appBase });
  const namecheckRoutes = createNamecheckRoutes({ store, requireUser });
  // 名单增强（扩展字段 / 表格导入对比 / 快捷检索 / 本地花名册索引）；演示模式不读真实 data/lookup
  const rosterRoutes = createRosterRoutes({ store, requireUser, lookupDataDir: demo ? '' : config.dataDir });
  // 多班级工作区与账号管理（0.12.0）
  const classRoutes = createClassRoutes({ store, requireUser });
  // 云端轻量版：上云告知同意与写入回拉（0.13.0）
  const cloudRoutes = createCloudRoutes({ store, config, requireUser });
  // 智能体接入（本机 /api/mcp + 状态接口 + 草稿确认）；演示实例里不提供 MCP
  const agentRoutes = createAgentRoutes({ store, config, requireUser, version, demo, mailNotice: mailRoutes.sendNotice, appBase });
  // 对外只读演示接口（/api/demo/openapi.json、/api/demo/tool*）：只在演示实例里挂载
  const demoApiHandlers = demo ? createDemoApiHandlers({ tools: agentRoutes.tools, store, config, version }) : {};

  const handlers = {
    ...mailRoutes.handlers,
    ...treeholeRoutes,
    ...namecheckRoutes,
    ...rosterRoutes,
    ...classRoutes,
    ...cloudRoutes,
    ...agentRoutes.handlers,
    ...demoApiHandlers,
    'GET /api/health': async () => {
      let dbOk = false;
      try { dbOk = store.ping(); } catch { dbOk = false; }
      if (!dbOk) fail(503, '数据库暂时不可用');
      return { ok: true, version, storage: files.mode };
    },

    'GET /api/setup/status': async () => ({ ok: true, initialised: store.classCount() > 0, ...(demo ? { demo: true } : {}) }),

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

      const user = { id: out.userId, classId: out.classId, defaultClassId: out.classId, username, displayName, role: 'owner', permissions: normalizePermissions('owner', null), mustChangePassword: false };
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
      // 登录默认进入账号的默认班级（users.class_id）；角色 / 权限以该班成员关系为准
      const memberships = store.listMembershipsForUser(u.id);
      const cur = memberships.find((m) => m.classId === u.class_id) || memberships[0];
      if (!cur) fail(403, '这个账号还没有被分配到任何班级，请联系超管');
      const role = cur.role === ROLE_OWNER ? ROLE_OWNER : 'admin';
      const user = {
        id: u.id, classId: cur.classId, defaultClassId: u.class_id, username: u.username, displayName: u.display_name,
        role, permissions: normalizePermissions(role, cur.permissions), mustChangePassword: !!u.must_change_password, classes: memberships,
      };
      startSession(ctx, user);
      store.audit(cur.classId, { id: u.id, name: u.display_name }, 'auth.login', `登录成功（IP ${ctx.ip}）`);
      return {
        ok: true, user: publicUser(user), class: publicClass(store.getClass(cur.classId)),
        mustChangePassword: user.mustChangePassword, ...(demo ? { demo: true } : {}),
      };
    },

    'POST /api/auth/logout': async (ctx) => {
      if (ctx.token) store.deleteSessionByHash(sha256Hex(ctx.token));
      extraCookies(ctx, '', 0);
      return { ok: true };
    },

    'GET /api/auth/me': async (ctx) => {
      const u = requireUser(ctx);
      return { ok: true, user: publicUser(u), class: publicClass(store.getClass(u.classId)), ...(demo ? { demo: true } : {}) };
    },

    /* 切换当前班级（会话级）：必须是该班成员，已归档的班不能切过去 */
    'POST /api/auth/switch-class': async (ctx) => {
      const u = requireUser(ctx);
      const classId = Number(ctx.body?.classId);
      if (!Number.isInteger(classId) || classId <= 0) fail(400, '请指定要切换到的班级');
      const memberships = store.listMembershipsForUser(u.id);
      const target = memberships.find((m) => m.classId === classId);
      if (!target) fail(403, '这个账号没有被授权管理该班级');
      if (target.cls && target.cls.archived_at) fail(400, '该班级已归档，不能切换过去（超管可先恢复）');
      const cls = store.getClass(classId);
      if (!cls) fail(404, '班级不存在');
      if (ctx.token) store.setSessionClass(sha256Hex(ctx.token), classId);
      const role = target.role === ROLE_OWNER ? ROLE_OWNER : 'admin';
      const next = { ...u, classId, role, permissions: normalizePermissions(role, target.permissions), classes: memberships };
      store.audit(classId, { id: u.id, name: u.displayName }, 'auth.switchClass', `切换到班级「${cls.name}」`);
      return { ok: true, user: publicUser(next), class: publicClass(cls) };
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

      const forced = !!u.mustChangePassword;
      store.updatePassword(u.id, hashPassword(newPassword));
      store.deleteSessionsForUser(u.id);
      const next = { ...u, mustChangePassword: false };
      startSession(ctx, next);
      store.audit(u.classId, { id: u.id, name: u.displayName }, 'password.change',
        forced ? '首次登录修改初始密码成功，其他设备已全部退出登录' : '修改密码，其他设备已全部退出登录');
      return { ok: true, user: publicUser(next), mustChangePassword: false };
    },

    'GET /api/overview': async (ctx) => {
      const u = requireUser(ctx);
      const owner = u.role === ROLE_OWNER;
      const collect = owner ? store.collectTaskStats(u.classId) : {};
      return {
        ok: true,
        role: u.role,
        class: publicClass(store.getClass(u.classId)),
        stats: {
          rosterCount: store.rosterCount(u.classId),
          userCount: store.countUsers(u.classId),
          auditCount: owner ? store.auditCount(u.classId) : 0,
          treeholeUnread: hasPerm(u, 'treehole') ? store.treeholeCounts(u.classId).unread : 0,
          ...collect,
        },
        recentAudit: owner ? store.listAudit(u.classId, 6) : [],
      };
    },

    'GET /api/audit': async (ctx) => {
      const u = requireUser(ctx);
      return { ok: true, entries: store.listAudit(u.classId, 100) };
    },

    /* ================= 班级设置（通知渠道） ================= */

    'GET /api/class/settings': async (ctx) => {
      const u = requireUser(ctx);
      return { ok: true, settings: store.getClassSettings(u.classId) };
    },

    'PATCH /api/class/settings': async (ctx) => {
      const u = requireUser(ctx);
      const b = ctx.body || {};
      const patch = {};
      if ('wechatGroup' in b) patch.wechatGroup = str(b.wechatGroup, 60);
      if ('notifyEmail' in b) {
        const email = str(b.notifyEmail, 120);
        if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail(400, '通知邮箱格式不正确');
        patch.notifyEmail = email;
      }
      if (!Object.keys(patch).length) fail(400, '没有要保存的内容');
      const settings = store.updateClassSettings(u.classId, patch);
      store.audit(u.classId, { id: u.id, name: u.displayName }, 'class.settings', '更新通知设置');
      return { ok: true, settings };
    },

    /* ---------- 发送测试邮件（WorkBuddy AI 邮箱，发给设置里的通知邮箱） ---------- */
    'POST /api/class/test-mail': async (ctx) => {
      const u = requireUser(ctx);
      const cls = store.getClass(u.classId);
      const settings = store.getClassSettings(u.classId);
      const to = settings.notifyEmail;
      if (!to) fail(400, '请先在「通知设置」填写并保存通知邮箱');
      const baseUrl = appBase(ctx);
      const jobId = store.createNotifyJob({
        classId: u.classId, taskId: null, channel: 'email', kind: 'test', token: newSessionToken(),
        baseUrl, groupName: to, subject: testEmailSubject(cls),
        message: testEmailMessage({ cls, baseUrl }),
        targets: [{ rosterId: null, name: '通知邮箱', email: to }],
        createdBy: u.id, createdByName: u.displayName,
      });
      store.audit(u.classId, { id: u.id, name: u.displayName }, 'class.testMail', `发送测试邮件到 ${to}`);
      const job = store.getNotifyJob(u.classId, jobId);
      return { ok: true, job: mapNotifyJob(job, { includePrompt: true, baseUrl, root: config.root }) };
    },

    /* ================= 文档在线收集 · 管理员 ================= */

    'GET /api/collect/tasks': async (ctx) => {
      const u = requireUser(ctx);
      const tasks = store.listCollectTasks(u.classId).map((t) => ({
        ...mapTask(t),
        total: Number(t.total),
        submitted: Number(t.submitted),
        fileCount: Number(t.file_count),
      }));
      return { ok: true, tasks, fileTypes: FILE_TYPES };
    },

    'POST /api/collect/tasks': async (ctx) => {
      const u = requireUser(ctx);
      const input = collectTaskInput(ctx.body || {});
      if (store.rosterCount(u.classId) === 0) fail(400, '班级名单还是空的，请先到「班级名单」导入同学名单');

      const taskId = store.createCollectTask({
        classId: u.classId, ...input, createdBy: u.id,
      });
      store.audit(u.classId, { id: u.id, name: u.displayName }, 'collect.task.create', `新建收集任务「${input.title}」`);
      const task = store.getCollectTask(u.classId, taskId);
      return { ok: true, task: { ...mapTask(task), total: store.rosterCount(u.classId), submitted: 0, fileCount: 0 } };
    },

    'GET /api/collect/tasks/:id': async (ctx) => {
      const u = requireUser(ctx);
      const task = adminTask(ctx, u.classId);
      const d = store.getCollectTaskDetail(u.classId, task.id);
      return {
        ok: true,
        task: mapTask(task),
        total: d.targets.length,
        submittedCount: d.submitted.length,
        fileCount: d.fileCount,
        submitted: d.submitted,
        unsubmitted: d.unsubmitted,
        fileTypes: FILE_TYPES,
      };
    },

    'PATCH /api/collect/tasks/:id': async (ctx) => {
      const u = requireUser(ctx);
      const task = adminTask(ctx, u.classId);
      const b = ctx.body;
      const fields = {};
      const changes = [];
      if ('title' in b) {
        const title = str(b.title, 80);
        if (!title) fail(400, '任务名称不能为空');
        fields.title = title; changes.push('名称');
      }
      if ('description' in b) {
        fields.description = str(b.description, 1000); changes.push('说明');
      }
      if ('deadline' in b) {
        fields.deadline = parseDeadline(b.deadline); changes.push('截止时间');
      }
      if ('allowTypes' in b) {
        const keys = parseAllowTypes(b.allowTypes);
        if (!keys.length) fail(400, '至少选择一种允许的文件类型');
        fields.allow_types = keys.join(','); changes.push('文件类型');
      }
      if ('maxMb' in b) {
        fields.max_mb = parseMaxMb(b.maxMb); changes.push('大小上限');
      }
      if ('pinned' in b) {
        fields.pinned = b.pinned ? 1 : 0; changes.push(b.pinned ? '置顶' : '取消置顶');
      }
      if ('status' in b) {
        const s = String(b.status || '');
        if (s !== 'open' && s !== 'closed') fail(400, '状态只能是 open 或 closed');
        fields.status = s;
        fields.closed_at = s === 'closed' ? store.now() : null;
        changes.push(s === 'closed' ? '关闭任务' : '重新开启任务');
      }
      if (!Object.keys(fields).length) fail(400, '没有要修改的内容');
      store.updateCollectTask(u.classId, task.id, fields);
      store.audit(u.classId, { id: u.id, name: u.displayName }, 'collect.task.update', `任务「${task.title}」：${changes.join('、')}`);
      return { ok: true, task: mapTask(store.getCollectTask(u.classId, task.id)) };
    },

    'DELETE /api/collect/tasks/:id': async (ctx) => {
      const u = requireUser(ctx);
      const task = adminTask(ctx, u.classId);
      const files = store.deleteCollectTask(u.classId, task.id);
      if (!files) fail(404, '任务不存在或已被删除');
      await removeUploads(u.classId, files);
      store.audit(u.classId, { id: u.id, name: u.displayName }, 'collect.task.delete', `删除收集任务「${task.title}」及其中 ${files.length} 个文件`);
      return { ok: true, removedFiles: files.length };
    },

    'DELETE /api/collect/files/:id': async (ctx) => {
      const u = requireUser(ctx);
      const id = Number(ctx.params.id);
      const file = store.getCollectFile(id);
      if (!file || file.classId !== u.classId || !file.active) fail(404, '文件不存在或已被删除');
      store.deactivateCollectFile(id);
      await removeUploads(u.classId, [{ stored_name: file.storedName, ext: file.ext }]);
      store.audit(u.classId, { id: u.id, name: u.displayName }, 'collect.file.delete', `删除文件「${file.originalName}」（任务 #${file.taskId}）`);
      return { ok: true };
    },

    'GET /api/collect/files/:id/download': async (ctx) => {
      const u = requireUser(ctx);
      const id = Number(ctx.params.id);
      const file = store.getCollectFile(id);
      if (!file || file.classId !== u.classId || !file.active) fail(404, '文件不存在或已被删除');
      const buf = await files.get(uploadKey(file.classId, file.storedName, file.ext));
      if (!buf) fail(404, '文件已不在服务器上');
      return { __raw: true, status: 200, headers: attachmentHeaders(file.ext, file.originalName), body: buf };
    },

    /* ---------- 一键提醒未交（生成通知任务并唤醒本机 WorkBuddy） ---------- */

    'GET /api/collect/tasks/:id/remind': async (ctx) => {
      const u = requireUser(ctx);
      const task = adminTask(ctx, u.classId);
      const d = store.getCollectTaskDetail(u.classId, task.id);
      const cls = store.getClass(u.classId);
      const settings = store.getClassSettings(u.classId);
      const baseUrl = appBase(ctx);
      return {
        ok: true,
        groupName: settings.wechatGroup || '',
        message: defaultMessage({ cls, task, baseUrl }),
        studentLink: studentLink(baseUrl, cls),
        targets: d.unsubmitted.map((s) => ({ rosterId: s.rosterId, name: s.name, studentNo: s.studentNo || '', email: s.email || '' })),
      };
    },

    'POST /api/collect/tasks/:id/notify': async (ctx) => {
      const u = requireUser(ctx);
      const task = adminTask(ctx, u.classId);
      const b = ctx.body || {};
      const channel = String(b.channel || 'wechat');
      if (!['wechat', 'email'].includes(channel)) fail(400, '目前只支持微信群或邮箱通知');
      const message = str(b.message, 800);
      if (!message) fail(400, '提醒正文不能为空');
      const d = store.getCollectTaskDetail(u.classId, task.id);
      const targetIds = Array.isArray(b.targetIds)
        ? [...new Set(b.targetIds.map(Number).filter((n) => Number.isInteger(n) && n > 0))]
        : d.unsubmitted.map((s) => s.rosterId);
      if (!targetIds.length) fail(400, '没有选择要提醒的同学');
      const unsub = new Map(d.unsubmitted.map((s) => [s.rosterId, s]));
      const targets = [];
      for (const id of targetIds) {
        const s = unsub.get(id);
        if (!s) fail(400, '只能提醒这个任务里还没交的同学（名单可能刚变化，请刷新页面重试）');
        targets.push({ rosterId: s.rosterId, name: s.name, studentNo: s.studentNo || '', email: s.email || '' });
      }
      let groupName = '';
      let subject = '';
      if (channel === 'wechat') {
        groupName = str(b.groupName, 60);
        if (!groupName) fail(400, '请填写班级微信群名称（可在「设置」里保存默认群名）');
      } else {
        const missing = targets.filter((t) => !t.email);
        if (missing.length) fail(400, `这些同学没有邮箱，请先到「班级名单」补全：${missing.map((t) => t.name).join('、')}`);
        subject = str(emailSubject({ cls: store.getClass(u.classId), task }), 200);
      }
      const baseUrl = appBase(ctx);
      const jobId = store.createNotifyJob({
        classId: u.classId, taskId: task.id, channel, kind: 'remind', token: newSessionToken(),
        baseUrl, groupName, subject, message, targets, createdBy: u.id, createdByName: u.displayName,
      });
      const auditDetail = channel === 'email'
        ? `发起邮箱提醒：「${task.title}」未交 ${targets.length} 人（BCC 合并 1 封）`
        : `发起微信群提醒：「${task.title}」未交 ${targets.length} 人（群：${groupName}）`;
      store.audit(u.classId, { id: u.id, name: u.displayName }, 'notify.create', auditDetail);
      const job = store.getNotifyJob(u.classId, jobId);
      return { ok: true, job: mapNotifyJob(job, { includePrompt: true, baseUrl, root: config.root }) };
    },

    'GET /api/notify/jobs': async (ctx) => {
      const u = requireUser(ctx);
      const raw = ctx.url.searchParams.get('taskId');
      let taskId = null;
      if (raw !== null && raw !== '') {
        taskId = Number(raw);
        if (!Number.isInteger(taskId) || taskId <= 0) fail(400, '参数不正确');
      }
      const rows = store.listNotifyJobs(u.classId, taskId, 20);
      return {
        ok: true,
        jobs: rows.map((r) => mapNotifyJob(r, { includePrompt: true, baseUrl: appBase(ctx), root: config.root })),
      };
    },

    'POST /api/notify/jobs/:id/cancel': async (ctx) => {
      const u = requireUser(ctx);
      const id = notifyIdParam(ctx);
      const job = store.getNotifyJob(u.classId, id);
      if (!job) fail(404, '通知任务不存在');
      if (job.status !== 'queued') fail(409, '这条通知已经开始执行或已结束，不能取消');
      store.updateNotifyJob(id, { status: 'cancelled', executed_at: store.now() });
      store.cancelMailSendByJob(id);
      store.audit(u.classId, { id: u.id, name: u.displayName }, 'notify.cancel', `取消通知 #${id}`);
      return { ok: true, job: mapNotifyJob(store.getNotifyJob(u.classId, id)) };
    },

    /* ---------- 给本机 WorkBuddy 执行器用的令牌接口（不需要管理员会话，令牌本身就是凭据） ---------- */

    'GET /api/notify/job/:token': async (ctx) => {
      const job = store.getNotifyJobByToken(ctx.params.token);
      if (!job) fail(404, '通知任务不存在或令牌无效');
      if (job.status === 'cancelled') fail(410, '这条通知已被取消，不要发送');
      const cls = store.getClass(job.class_id);
      const baseUrl = config.appUrl || job.base_url || appBase(ctx);
      const pinfo = platformInfo(config.root, job.channel);
      let targets = [];
      try { targets = JSON.parse(job.targets || '[]'); } catch { targets = []; }
      const claimDetail = job.channel === 'email'
        ? `执行器拉取通知 #${job.id}（邮箱，${targets.length} 人）`
        : `执行器拉取通知 #${job.id}（${job.group_name}，${targets.length} 人）`;
      if (job.status === 'queued') {
        store.bumpNotifyAttempts(job.id);
        store.audit(job.class_id, { name: 'WorkBuddy（本机助手）' }, 'notify.claim', claimDetail);
      }
      return {
        ok: true,
        job: {
          id: job.id,
          status: job.status,
          alreadyHandled: job.status !== 'queued',
          channel: job.channel,
          kind: job.kind || 'remind',
          delivery: jobDelivery(job.kind || 'remind'),
          subject: job.subject || '',
          groupName: job.group_name,
          message: job.message,
          footer: job.channel === 'email' && cls ? mailFooter(cls) : '',
          targets,
          taskTitle: (() => { const t = job.task_id ? store.getCollectTask(job.class_id, job.task_id) : null; return t ? t.title : ''; })(),
          className: cls ? cls.name : '',
          school: cls ? cls.school : '',
          studentLink: cls ? studentLink(baseUrl, cls) : '',
          skillDir: pinfo.skillDir,
          skillPath: pinfo.skillPath,
          referencePath: pinfo.referencePath,
          platform: pinfo.platform,
          createdAt: job.created_at,
        },
      };
    },

    'POST /api/notify/job/:token/receipt': async (ctx) => {
      const job = store.getNotifyJobByToken(ctx.params.token);
      if (!job) fail(404, '通知任务不存在或令牌无效');
      if (job.status === 'cancelled') fail(409, '这条通知已被取消，回执没有记录');
      if (job.status !== 'queued') fail(409, '这条通知已经写回过结果');
      const b = ctx.body || {};
      const status = String(b.status || '');
      if (!['sent', 'partial', 'failed'].includes(status)) fail(400, 'status 只能是 sent / partial / failed');
      const sent = Array.isArray(b.sent) ? b.sent.map((x) => String(x).slice(0, 60)).slice(0, 300) : [];
      const failed = Array.isArray(b.failed)
        ? b.failed.slice(0, 300).map((f) => ({ name: String(f && f.name || '').slice(0, 60), reason: String(f && f.reason || '').slice(0, 200) }))
        : [];
      const detail = str(b.detail, 500);
      const receipt = { status, detail, sent, failed, reportedAt: store.now() };
      store.updateNotifyJob(job.id, { status, receipt: JSON.stringify(receipt), executed_at: receipt.reportedAt });
      if (String(job.kind || '').startsWith('mail_')) store.applyMailJobReceipt(job, { status, sent, failed, detail });
      store.audit(job.class_id, { name: 'WorkBuddy（本机助手）' }, 'notify.receipt', `通知 #${job.id} 回执：${status}${detail ? `（${detail.slice(0, 160)}）` : ''}`);
      return { ok: true, job: mapNotifyJob(store.getNotifyJob(job.class_id, job.id)) };
    },

    'GET /api/collect/tasks/:id/zip': async (ctx) => {
      const u = requireUser(ctx);
      const task = adminTask(ctx, u.classId);
      const rows = store.listCollectFilesForZip(task.id);
      const entries = [];
      const used = new Set();
      for (const r of rows) {
        let buf;
        try {
          buf = await files.get(uploadKey(u.classId, r.storedName, r.ext));
        } catch (err) {
          // 单个文件读不到（已不在存储里）就跳过；存储整体不可用时直接把 502 抛给前端
          if (err instanceof HttpError) throw err;
          continue;
        }
        if (!buf) continue;
        const folder = safeName(r.rosterName, '未知同学');
        let entryPath = `${folder}/${safeName(r.originalName, '未命名')}`;
        if (used.has(entryPath)) {
          const dot = entryPath.lastIndexOf('.');
          const base = dot > entryPath.lastIndexOf('/') ? entryPath.slice(0, dot) : entryPath;
          const extPart = dot > entryPath.lastIndexOf('/') ? entryPath.slice(dot) : '';
          for (let i = 2; ; i++) {
            const cand = `${base} (${i})${extPart}`;
            if (!used.has(cand)) { entryPath = cand; break; }
          }
        }
        used.add(entryPath);
        entries.push({ path: entryPath, data: buf });
      }
      if (!entries.length) fail(404, '这个任务还没有人提交文件');
      const zip = buildZip(entries);
      return {
        __raw: true,
        status: 200,
        headers: attachmentHeaders('zip', `${safeName(task.title, '收集任务')}-提交汇总.zip`),
        body: zip,
      };
    },

    /* ================= 纸质材料收发统计 · 管理员 ================= */

    'GET /api/material/panel': async (ctx) => {
      const u = requireUser(ctx);
      store.expireMaterialTasks(u.classId);
      const tasks = store.listMaterialTasks(u.classId).map(mapMaterialTask);
      let taskId = Number(ctx.url.searchParams.get('taskId') || 0) || null;
      if (!taskId || !tasks.some((t) => t.id === taskId)) taskId = tasks.length ? tasks[0].id : null;
      const detail = taskId ? materialDetailPayload(u.classId, taskId) : null;
      const rosterIds = taskId ? store.materialTaskRosterIds(taskId) : [];
      return {
        ok: true,
        tasks,
        taskId,
        detail,
        roster: store.listRoster(u.classId).map((r) => ({ id: r.id, name: r.name, studentNo: r.studentNo || '' })),
        rosterIds,
        settings: store.getClassSettings(u.classId),
        colors: MATERIAL_COLORS,
        types: Object.values(MATERIAL_TYPES).map((t) => ({ key: t.key, label: t.label, doneLabel: t.doneLabel, pendingWord: t.pendingWord })),
      };
    },

    'POST /api/material/tasks': async (ctx) => {
      const u = requireUser(ctx);
      const input = materialTaskInput(ctx.body || {});
      if (store.rosterCount(u.classId) === 0) fail(400, '班级名单还是空的，请先到「班级名单」导入同学名单');
      const created = createMaterialTaskFromInput(store, u.classId, input);
      store.audit(u.classId, { id: u.id, name: u.displayName }, 'material.task.create',
        `新建纸质材料任务「${input.title}」（${MATERIAL_TYPES[input.type].label}）` + (input.statuses.length ? `，含 ${input.statuses.length} 个自定义状态` : ''));
      return { ok: true, taskId: created };
    },

    'PATCH /api/material/tasks/:id': async (ctx) => {
      const u = requireUser(ctx);
      const task = materialTask(ctx, u.classId);
      const b = ctx.body || {};
      if ('type' in b && String(b.type) !== task.type) fail(400, '任务类型创建后不能修改');
      const fields = {};
      const changes = [];
      if ('title' in b) {
        const title = str(b.title, 80);
        if (!title) fail(400, '任务名称不能为空');
        fields.title = title; changes.push('名称');
      }
      if ('notice' in b) { fields.notice = str(b.notice, 500); changes.push('说明'); }
      if ('deadline' in b) { fields.deadline = str(b.deadline, 60); changes.push('截止时间'); }
      if ('closeMode' in b || 'autoCloseAt' in b) {
        const mode = b.closeMode === 'auto' ? 'auto' : 'manual';
        fields.auto_close_at = parseMaterialAutoClose({ closeMode: mode, autoCloseAt: b.autoCloseAt });
        changes.push(mode === 'auto' ? '改为到时自动关闭' : '改为手动关闭');
      }
      if (!Object.keys(fields).length) fail(400, '没有要修改的内容');
      store.updateMaterialTask(u.classId, task.id, fields);
      store.audit(u.classId, { id: u.id, name: u.displayName }, 'material.task.update', `任务「${task.title}」：修改${changes.join('、')}`);
      return { ok: true };
    },

    'DELETE /api/material/tasks/:id': async (ctx) => {
      const u = requireUser(ctx);
      const task = materialTask(ctx, u.classId);
      if (!store.deleteMaterialTask(u.classId, task.id)) fail(404, '任务不存在或已被删除');
      store.audit(u.classId, { id: u.id, name: u.displayName }, 'material.task.delete', `删除任务「${task.title}」及其状态与点选记录`);
      return { ok: true };
    },

    'POST /api/material/tasks/:id/state': async (ctx) => {
      const u = requireUser(ctx);
      const task = materialTask(ctx, u.classId);
      const state = String((ctx.body || {}).state || '');
      if (!['open', 'closed'].includes(state)) fail(400, '状态只能是 open 或 closed');
      const fields = { state, closed_at: state === 'closed' ? store.now() : null };
      // 手动重新开启已到期的任务时，自动清掉过期时间（与旧看板一致）
      if (state === 'open' && task.auto_close_at && task.auto_close_at <= store.now()) fields.auto_close_at = null;
      store.updateMaterialTask(u.classId, task.id, fields);
      store.audit(u.classId, { id: u.id, name: u.displayName }, 'material.task.state', `任务「${task.title}」：${state === 'closed' ? '关闭' : '重新开启'}`);
      return { ok: true };
    },

    'POST /api/material/tasks/:id/pin': async (ctx) => {
      const u = requireUser(ctx);
      const task = materialTask(ctx, u.classId);
      const pinned = !!(ctx.body || {}).pinned;
      store.updateMaterialTask(u.classId, task.id, { pinned_at: pinned ? store.now() : null });
      store.audit(u.classId, { id: u.id, name: u.displayName }, 'material.task.pin', `任务「${task.title}」：${pinned ? '置顶' : '取消置顶'}`);
      return { ok: true };
    },

    'POST /api/material/tasks/:id/reset': async (ctx) => {
      const u = requireUser(ctx);
      const task = materialTask(ctx, u.classId);
      const n = store.resetMaterialMarks(task.id);
      const meta = MATERIAL_TYPES[task.type] || MATERIAL_TYPES.other;
      store.audit(u.classId, { id: u.id, name: u.displayName }, 'material.task.reset',
        `清空任务「${task.title}」的点选记录（${n} 条），同学回到「${meta.pendingWord}」`);
      return { ok: true, cleared: n };
    },

    'POST /api/material/tasks/:id/statuses': async (ctx) => {
      const u = requireUser(ctx);
      const task = materialTask(ctx, u.classId);
      const b = ctx.body || {};
      const label = str(b.label, 20);
      if (!label) fail(400, '请填写状态名称');
      const color = materialColor(b.color);
      const isDone = task.type === 'other' ? false : !!b.isDone;
      const key = 'c_' + crypto.randomBytes(5).toString('hex');
      const id = store.addMaterialStatus(task.id, { key, label, color, isDone });
      const meta = MATERIAL_TYPES[task.type] || MATERIAL_TYPES.other;
      store.audit(u.classId, { id: u.id, name: u.displayName }, 'material.status.add',
        `为任务「${task.title}」新增状态「${label}」${isDone ? `（${meta.doneLabel}）` : ''}`);
      return { ok: true, id };
    },

    'PATCH /api/material/tasks/:id/statuses/:sid': async (ctx) => {
      const u = requireUser(ctx);
      const task = materialTask(ctx, u.classId);
      const sid = Number(ctx.params.sid);
      const st = Number.isInteger(sid) ? store.getMaterialStatus(task.id, sid) : null;
      if (!st) fail(404, '状态不存在或已被删除');
      if (st.builtin) fail(400, '默认状态不可修改、不可删除');
      const b = ctx.body || {};
      const label = str(b.label, 20);
      if (!label) fail(400, '状态名称不能为空');
      const color = materialColor(b.color ?? st.color);
      const isDone = task.type === 'other' ? false : (('isDone' in b) ? !!b.isDone : st.isDone);
      store.updateMaterialStatus(task.id, sid, { label, color, isDone });
      store.audit(u.classId, { id: u.id, name: u.displayName }, 'material.status.update', `修改任务「${task.title}」的状态「${st.label}」→「${label}」`);
      return { ok: true };
    },

    'DELETE /api/material/tasks/:id/statuses/:sid': async (ctx) => {
      const u = requireUser(ctx);
      const task = materialTask(ctx, u.classId);
      const sid = Number(ctx.params.sid);
      const st = Number.isInteger(sid) ? store.getMaterialStatus(task.id, sid) : null;
      if (!st) fail(404, '状态不存在或已被删除');
      if (st.builtin) fail(400, '默认状态不可修改、不可删除');
      if (task.type === 'other' && store.listMaterialStatuses(task.id).length <= 1) {
        fail(400, '至少保留一个状态，最后一个状态不能删除');
      }
      const fallback = task.type === 'other' ? null : materialDefaultStatusId(task.id, task.type);
      const n = store.deleteMaterialStatus(task.id, st.id, fallback);
      const meta = MATERIAL_TYPES[task.type] || MATERIAL_TYPES.other;
      store.audit(u.classId, { id: u.id, name: u.displayName }, 'material.status.delete',
        `删除任务「${task.title}」的状态「${st.label}」` + (fallback ? `，${n} 位同学回到「${meta.pendingWord}」` : ''));
      return { ok: true, affected: n };
    },

    'PUT /api/material/tasks/:id/roster': async (ctx) => {
      const u = requireUser(ctx);
      const task = materialTask(ctx, u.classId);
      const b = ctx.body || {};
      const ids = Array.isArray(b.rosterIds) ? b.rosterIds.map(Number).filter((n) => Number.isInteger(n) && n > 0) : [];
      if (!ids.length) fail(400, '该任务的名单不能为空');
      const n = store.setMaterialTaskRoster(u.classId, task.id, ids);
      if (!n) fail(400, '该任务的名单不能为空');
      store.audit(u.classId, { id: u.id, name: u.displayName }, 'material.roster.update', `调整任务「${task.title}」的名单为 ${n} 人`);
      return { ok: true, count: n };
    },

    'POST /api/material/tasks/:id/roster/restore': async (ctx) => {
      const u = requireUser(ctx);
      const task = materialTask(ctx, u.classId);
      const n = store.restoreMaterialTaskRoster(u.classId, task.id);
      if (!n) fail(400, '班级名单还是空的');
      store.audit(u.classId, { id: u.id, name: u.displayName }, 'material.roster.restore', `任务「${task.title}」名单恢复为全班名单（${n} 人）`);
      return { ok: true, count: n };
    },

    'GET /api/material/tasks/:id/remind': async (ctx) => {
      const u = requireUser(ctx);
      const task = materialTask(ctx, u.classId);
      const d = store.getMaterialTaskDetail(u.classId, task.id);
      const rawIds = String(ctx.url.searchParams.get('statusIds') || '')
        .split(',').map(Number).filter((n) => Number.isInteger(n) && n > 0);
      const wanted = d.statuses.filter((s) => rawIds.includes(s.id));
      if (!wanted.length) fail(400, '请至少勾选一个要提醒的状态');
      const groups = wanted.map((s) => ({
        statusId: s.id,
        label: s.label,
        names: d.students.filter((st) => st.statusId === s.id).map((st) => st.name),
      }));
      const settings = store.getClassSettings(u.classId);
      const out = materialRemindText({
        type: task.type, title: task.title, groups, groupName: settings.wechatGroup || '',
      });
      return { ok: true, ...out, groups };
    },

    /* ================= 纸质材料收发统计 · 班委端（免登录，按班级公开编号） ================= */

    'GET /api/m/:publicId': async (ctx) => {
      const cls = materialPublicClass(ctx);
      store.expireMaterialTasks(cls.id);
      const tasks = store.listMaterialTasks(cls.id)
        .filter((t) => t.state === 'open')
        .map((t) => ({
          id: t.id,
          type: t.type,
          typeLabel: (MATERIAL_TYPES[t.type] || MATERIAL_TYPES.other).label,
          title: t.title,
          pinned: !!t.pinned_at,
        }));
      return { ok: true, className: cls.name, school: cls.school || '', publicId: cls.public_id, tasks };
    },

    'GET /api/m/:publicId/board': async (ctx) => {
      const cls = materialPublicClass(ctx);
      store.expireMaterialTasks(cls.id);
      const taskId = Number(ctx.url.searchParams.get('taskId'));
      if (!Number.isInteger(taskId) || taskId <= 0) fail(400, '缺少任务编号');
      const task = store.getMaterialTask(cls.id, taskId);
      if (!task) fail(404, '任务不存在或已删除');
      if (task.state !== 'open') fail(409, '任务已关闭');
      const d = store.getMaterialTaskDetail(cls.id, taskId);
      const meta = MATERIAL_TYPES[task.type] || MATERIAL_TYPES.other;
      return {
        ok: true,
        board: {
          task: {
            id: task.id,
            type: task.type,
            typeLabel: meta.label,
            title: task.title,
            notice: task.notice || '',
            deadline: task.deadline || '',
            autoCloseAt: task.auto_close_at || null,
            state: task.state,
          },
          statuses: d.statuses,
          students: d.students,
          defaultStatusId: d.defaultStatusId,
        },
      };
    },

    'POST /api/m/:publicId/tasks/:taskId/mark': async (ctx) => {
      const cls = materialPublicClass(ctx);
      store.expireMaterialTasks(cls.id);
      const taskId = Number(ctx.params.taskId);
      const task = Number.isInteger(taskId) && taskId > 0 ? store.getMaterialTask(cls.id, taskId) : null;
      if (!task) fail(404, '任务不存在或已删除');
      if (task.state !== 'open') fail(409, '任务已关闭，不能再修改状态');
      const b = ctx.body || {};
      const rosterId = Number(b.rosterId);
      const statusId = Number(b.statusId);
      if (!Number.isInteger(rosterId) || !Number.isInteger(statusId)) fail(400, '参数不正确');
      if (!store.isMaterialTaskRoster(taskId, rosterId)) fail(400, '这位同学不在该任务的名单里，请刷新页面重试');
      if (!store.getMaterialStatus(taskId, statusId)) fail(400, '这个状态不存在，请刷新页面重试');
      const mark = store.setMaterialMark({ taskId, rosterId, statusId, operator: str(b.operator, 30) });
      return { ok: true, mark };
    },

    /* ================= 文档在线收集 · 同学端（免登录，选名字） ================= */

    'GET /api/s/class/:publicId': async (ctx) => {
      const cls = store.getClassByPublicId(ctx.params.publicId);
      if (!cls) fail(404, '班级入口不存在，请向班长确认链接');
      const roster = store.listRoster(cls.id).map((r) => ({ id: r.id, name: r.name, studentNo: r.studentNo || '' }));
      return { ok: true, className: cls.name, school: cls.school || '', publicId: cls.public_id, roster };
    },

    'POST /api/s/enter': async (ctx) => {
      const publicId = str(ctx.body.publicId, 32);
      const rosterId = Number(ctx.body.rosterId);
      const cls = store.getClassByPublicId(publicId);
      if (!cls) fail(404, '班级入口不存在，请向班长确认链接');
      if (!Number.isInteger(rosterId) || rosterId <= 0) fail(400, '请选择你的名字');
      const member = store.getRosterMember(cls.id, rosterId);
      if (!member) fail(400, '名单里没有这个名字，请刷新页面或联系班长');
      setStudentCookie(ctx, { cid: cls.id, rid: member.id, pid: cls.public_id });
      return {
        ok: true,
        class: { name: cls.name, publicId: cls.public_id },
        student: { id: member.id, name: member.name, studentNo: member.student_no || '' },
      };
    },

    'POST /api/s/leave': async (ctx) => {
      ctx.cookies.push(serializeCookie(STUDENT_COOKIE, '', { maxAge: 0, secure: ctx.secure }));
      return { ok: true };
    },

    'GET /api/s/me': async (ctx) => {
      const s = requireStudent(ctx);
      const cls = store.getClass(s.classId);
      if (!cls) fail(401, '请重新选择你的名字');
      const tasks = store.listCollectTasksForStudent(s.classId, s.rosterId).map((t) => ({
        ...mapTask(t),
        files: t.files,
      }));
      return {
        ok: true,
        class: { name: cls.name, publicId: cls.public_id },
        student: { id: s.rosterId, name: s.name, studentNo: s.studentNo },
        tasks,
        fileTypes: FILE_TYPES,
      };
    },

    'POST /api/s/tasks/:id/files': async (ctx) => {
      const s = requireStudent(ctx);
      const task = store.getCollectTask(s.classId, taskIdParam(ctx));
      if (!task || !store.isTaskTarget(task.id, s.rosterId)) fail(404, '任务不存在或你不在这个任务的名单里');
      if (task.status !== 'open') fail(409, '这个任务已关闭，不能再上传');

      const originalName = safeFileInput(ctx.url.searchParams.get('filename'));
      if (!originalName) fail(400, '缺少文件名');
      const dot = originalName.lastIndexOf('.');
      const ext = dot > 0 ? originalName.slice(dot + 1).toLowerCase() : '';
      if (!ext || !ALLOWED_EXTS.has(ext)) fail(400, '不支持这种文件类型');
      if (!extAllowedForTask(task, ext)) fail(400, `这个任务不允许上传 .${ext} 文件`);

      const limit = Math.max(1, Number(task.max_mb)) * 1024 * 1024;
      const buf = await readBinary(ctx.req, limit);
      if (!buf.length) fail(400, '文件是空的');

      const storedName = crypto.randomBytes(12).toString('hex');
      await files.put(uploadKey(s.classId, storedName, ext), buf);

      const id = store.addCollectFile({
        taskId: task.id,
        classId: s.classId,
        rosterId: s.rosterId,
        originalName,
        storedName,
        ext,
        mime: EXT_MIME[ext] || 'application/octet-stream',
        size: buf.length,
        sha256: sha256Buffer(buf),
      });
      return {
        ok: true,
        file: { id, originalName, size: buf.length, createdAt: store.now() },
      };
    },

    'DELETE /api/s/files/:id': async (ctx) => {
      const s = requireStudent(ctx);
      const id = Number(ctx.params.id);
      const file = store.getCollectFile(id);
      if (!file || file.classId !== s.classId || file.rosterId !== s.rosterId || !file.active) fail(404, '文件不存在或已被撤回');
      const task = store.getCollectTask(s.classId, file.taskId);
      if (!task || task.status !== 'open') fail(409, '任务已关闭，不能再撤回文件');
      store.deactivateCollectFile(id);
      await removeUploads(s.classId, [{ stored_name: file.storedName, ext: file.ext }]);
      return { ok: true };
    },

    'GET /api/s/files/:id/download': async (ctx) => {
      const s = requireStudent(ctx);
      const id = Number(ctx.params.id);
      const file = store.getCollectFile(id);
      if (!file || file.classId !== s.classId || file.rosterId !== s.rosterId || !file.active) fail(404, '文件不存在或已被撤回');
      const buf = await files.get(uploadKey(file.classId, file.storedName, file.ext));
      if (!buf) fail(404, '文件已不在服务器上');
      return { __raw: true, status: 200, headers: attachmentHeaders(file.ext, file.originalName), body: buf };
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

  // 把 `METHOD /api/path/:param` 形式的键编译成可匹配的路由表
  const routes = Object.entries(handlers).map(([key, fn]) => {
    const sp = key.indexOf(' ');
    return { key, method: key.slice(0, sp), segs: key.slice(sp + 1).split('/'), fn };
  });

  function matchRoute(method, pathname) {
    const segs = pathname.split('/');
    for (const r of routes) {
      if (r.method !== method || r.segs.length !== segs.length) continue;
      const params = {};
      let ok = true;
      for (let i = 0; i < segs.length; i++) {
        const p = r.segs[i];
        if (p.startsWith(':')) {
          try { params[p.slice(1)] = decodeURIComponent(segs[i]); } catch { ok = false; break; }
        } else if (p !== segs[i]) {
          ok = false; break;
        }
      }
      if (ok) return { fn: r.fn, params, key: r.key };
    }
    return null;
  }

  async function handle(req, res, url) {
    const pathname = url.pathname.replace(/\/+$/, '') || '/';
    const ctx = {
      req, res, url, body: null, user: null, token: null, cookies: [], params: {},
      ip: clientIp(req), secure: isSecure(req),
    };
    try {
      // 本机智能体 MCP 入口：单独分流（不走 session / Origin 校验），只认本机 key + 回环来源
      if (pathname === '/api/mcp') {
        await agentRoutes.handleMcp(req, res);
        return;
      }
      // 演示模式只读：除了 GET / HEAD 一律拒绝（不解析请求体、不碰数据库、不触发任何外发）；
      // 例外：对外只读演示接口 /api/demo/tool* 接受 POST（只调只读工具 / draft_preview，不写数据）。
      const demoPostAllowed = demo && req.method === 'POST'
        && (pathname === '/api/demo/tool' || /^\/api\/demo\/tool\/[a-z0-9_]+$/.test(pathname));
      if (demo && req.method !== 'GET' && req.method !== 'HEAD' && !demoPostAllowed) {
        fail(403, '演示模式只读：这里只能浏览示例数据，不能修改或发送');
      }
      const matched = matchRoute(req.method, pathname);
      if (!matched) fail(404, '接口不存在');
      ctx.params = matched.params;
      loadSession(ctx);
      // 权限即过滤器（0.12.0）：首次登录强制改密、超管专属、班委逐项权限；越权一律 403
      if (ctx.user) {
        if (ctx.user.mustChangePassword && !FORCE_PASSWORD_ALLOW.has(matched.key)) {
          fail(403, '首次登录（或密码被重置）后请先修改初始密码');
        }
        const need = accessFor(matched.key);
        if (need === ROLE_OWNER) {
          if (ctx.user.role !== ROLE_OWNER) fail(403, '这个操作仅超管可用');
        } else if (need !== 'any' && !hasPerm(ctx.user, need)) {
          fail(403, PERM_DENIED_MESSAGE[need] || '当前账号没有这个权限');
        }
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        checkOrigin(req);
        const ct = String(req.headers['content-type'] || '').toLowerCase();
        // application/octet-stream 是文件上传的原始体，交给处理函数自己按上限读取
        if (!ct.includes('application/octet-stream')) {
          // 名单核查截图识别：多张 base64 截图放在 JSON 里，单独放宽请求体上限（默认 1MB）
          const bigJson = pathname === '/api/namecheck/ocr' || pathname === '/api/roster/import/preview' || pathname === '/api/roster/import/apply';
          ctx.body = await readJson(req, bigJson ? 16 * 1024 * 1024 : undefined);
        }
      }
      const out = await matched.fn(ctx);
      if (out && out.__raw) {
        const headers = {
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'no-store',
          ...(ctx.cookies.length ? { 'Set-Cookie': ctx.cookies } : {}),
          ...(out.headers || {}),
        };
        res.writeHead(out.status || 200, headers);
        res.end(req.method === 'HEAD' ? undefined : out.body);
        return;
      }
      const headers = ctx.cookies.length ? { 'Set-Cookie': ctx.cookies } : {};
      sendJson(res, 200, out ?? { ok: true }, headers);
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
