#!/usr/bin/env node
/**
 * 云端轻量版服务（0.13.0，CLOUD_LIGHT=1）
 * - 独立单进程、零 npm 依赖：只依赖 node:sqlite 与 ./security.js（密码哈希 / 会话令牌 / 哈希）。
 * - 表结构见 server/cloud-schema.sql：物理上没有邮箱、手机、原始文件、信息确认、邮件明细、树洞原文/备注、审计日志等 L0 字段。
 * - 数据来源：cloud-seed.json（由本机 scripts/make-cloud-bundle.mjs 在完成上云同意后导出，只含 L1/L2）。
 * - 白名单写入（纸质材料点选状态）写 cloud_outbox，由本机「云端同步」拉回合并；本机始终是主库。
 * - 不提供 /api/mcp、SMTP、发信设置、文件上传/下载、审计、账号管理、班级管理。
 */
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { verifyPassword, newSessionToken, sha256Hex } from './security.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const webDir = path.join(root, 'web', 'cloud');
const dataDir = process.env.DATA_DIR || process.env.CLOUD_DATA_DIR || path.join(root, 'data');
const seedFile = process.env.CLOUD_SEED_FILE || path.join(root, 'cloud-seed.json');
const port = Number(process.env.PORT || 8080);
const host = process.env.HOST || '0.0.0.0';
let version = '0.13.2';
try { version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version || version; } catch { /* ignore */ }

const COOKIE = 'cc_cloud';
const SESSION_MS = 7 * 24 * 3600 * 1000;
const MATERIAL_TYPE_LABELS = { collect: '收集', distribute: '发放', other: '其他' };

fs.mkdirSync(dataDir, { recursive: true });
const db = new DatabaseSync(path.join(dataDir, 'cloud.db'));
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = OFF;');
db.exec(fs.readFileSync(path.join(here, 'cloud-schema.sql'), 'utf8'));

function tx(fn) {
  db.exec('BEGIN IMMEDIATE');
  try { const out = fn(); db.exec('COMMIT'); return out; }
  catch (e) { try { db.exec('ROLLBACK'); } catch { /* ignore */ } throw e; }
}
const nowIso = () => new Date().toISOString();
const one = (sql, ...a) => db.prepare(sql).get(...a);
const all = (sql, ...a) => db.prepare(sql).all(...a);
const run = (sql, ...a) => db.prepare(sql).run(...a);

/* ---------- 首次启动：把 cloud-seed.json 里的 L1/L2 快照装入云端库 ---------- */
function seedIfNeeded() {
  const seeded = one("SELECT value FROM meta WHERE key = 'seeded'");
  if (seeded) return;
  if (!fs.existsSync(seedFile)) {
    console.error(`启动失败：缺少云端数据快照 ${seedFile}（请在本机运行 node scripts/make-cloud-bundle.mjs 生成 dist-cloud/）`);
    process.exit(1);
  }
  const seed = JSON.parse(fs.readFileSync(seedFile, 'utf8'));
  if (!seed || !Array.isArray(seed.classes) || !Array.isArray(seed.users)) {
    console.error('启动失败：cloud-seed.json 格式不正确');
    process.exit(1);
  }
  tx(() => {
    for (const c of seed.classes) run('INSERT INTO classes (id,name,school,college,grade,term,public_id) VALUES (?,?,?,?,?,?,?)',
      c.id, c.name || '', c.school || '', c.college || '', c.grade || '', c.term || '', c.publicId || '');
    for (const u of seed.users) run('INSERT INTO users (id,username,display_name,password_hash,role,disabled) VALUES (?,?,?,?,?,?)',
      u.id, u.username, u.displayName || u.username, u.passwordHash, u.role === 'owner' ? 'owner' : 'admin', u.disabled ? 1 : 0);
    for (const uc of seed.userClasses || []) run('INSERT OR IGNORE INTO user_classes (user_id,class_id,role) VALUES (?,?,?)',
      uc.userId, uc.classId, uc.role === 'owner' ? 'owner' : 'admin');
    for (const r of seed.roster || []) run('INSERT INTO roster (id,class_id,student_no,name,dorm,province,city,direction) VALUES (?,?,?,?,?,?,?,?)',
      r.id, r.classId, r.studentNo || '', r.name || '', r.dorm || '', r.province || '', r.city || '', r.direction || '');
    for (const t of seed.materialTasks || []) run('INSERT INTO material_tasks (id,class_id,type,title,notice,deadline,state,pinned_at,auto_close_at) VALUES (?,?,?,?,?,?,?,?,?)',
      t.id, t.classId, t.type || 'collect', t.title || '', t.notice || '', t.deadline || '', t.state || 'open', t.pinnedAt || null, t.autoCloseAt || null);
    for (const s of seed.materialStatuses || []) run('INSERT INTO material_statuses (id,task_id,status_key,label,color,is_done,builtin,sort_no) VALUES (?,?,?,?,?,?,?,?)',
      s.id, s.taskId, s.statusKey, s.label || '', s.color || 'slate', s.isDone ? 1 : 0, s.builtin ? 1 : 0, s.sortNo || 0);
    for (const tr of seed.materialTaskRoster || []) run('INSERT OR IGNORE INTO material_task_roster (task_id,roster_id,sort_no) VALUES (?,?,?)',
      tr.taskId, tr.rosterId, tr.sortNo || 0);
    for (const m of seed.materialMarks || []) run('INSERT OR REPLACE INTO material_marks (task_id,roster_id,status_id,operator,updated_at) VALUES (?,?,?,?,?)',
      m.taskId, m.rosterId, m.statusId, m.operator || '', m.updatedAt);
    for (const t of seed.collectTasks || []) run('INSERT INTO collect_tasks (id,class_id,title,description,deadline,status,pinned,created_at) VALUES (?,?,?,?,?,?,?,?)',
      t.id, t.classId, t.title || '', t.description || '', t.deadline || null, t.status || 'open', t.pinned ? 1 : 0, t.createdAt || nowIso());
    for (const p of seed.collectProgress || []) run('INSERT OR REPLACE INTO collect_progress (task_id,roster_id,submitted,submitted_at) VALUES (?,?,?,?)',
      p.taskId, p.rosterId, p.submitted ? 1 : 0, p.submittedAt || null);
    for (const n of seed.namecheckTasks || []) run('INSERT INTO namecheck_tasks (id,class_id,title,roster_json,checked_json,dup_pending_json,extras_json,closed_at,auto_closed,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
      n.id, n.classId, n.title || '', JSON.stringify(n.roster || []), JSON.stringify(n.checked || []), JSON.stringify(n.dupPending || []), JSON.stringify(n.extras || []), n.closedAt || null, n.autoClosed ? 1 : 0, n.updatedAt || nowIso());
    for (const w of seed.treeholeWall || []) run('INSERT INTO treehole_wall (id,class_id,content,nick,created_at) VALUES (?,?,?,?,?)',
      w.id, w.classId, w.content || '', w.nick || '', w.createdAt || nowIso());
    run("INSERT INTO meta (key,value) VALUES ('seeded', ?)", nowIso());
    run("INSERT OR REPLACE INTO meta (key,value) VALUES ('sync_token_hash', ?)", String(seed.syncTokenHash || ''));
    run("INSERT OR REPLACE INTO meta (key,value) VALUES ('scope_version', ?)", String(seed.scopeVersion || ''));
    run("INSERT OR REPLACE INTO meta (key,value) VALUES ('generated_at', ?)", String(seed.generatedAt || ''));
  });
  console.log(`云端轻量版：已载入 L1/L2 快照（${seed.classes.length} 个班、${(seed.roster || []).length} 位同学）。本实例不含邮箱、手机、原始文件与审计日志。`);
}
seedIfNeeded();

/* ---------- 会话 ---------- */
function hashOf(token) { return sha256Hex(token); }
function createSession(userId, classId) {
  const token = newSessionToken();
  const t = nowIso();
  const exp = new Date(Date.now() + SESSION_MS).toISOString();
  run('INSERT INTO sessions (token_hash,user_id,class_id,created_at,expires_at) VALUES (?,?,?,?,?)', hashOf(token), userId, classId, t, exp);
  return token;
}
function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k) { try { out[k] = decodeURIComponent(v); } catch { out[k] = v; } }
  }
  return out;
}
function loadUser(req) {
  const token = parseCookies(req)[COOKIE];
  if (!token) return null;
  const s = one('SELECT user_id, class_id, expires_at FROM sessions WHERE token_hash = ?', hashOf(token));
  if (!s || s.expires_at < nowIso()) return null;
  const u = one('SELECT id, username, display_name AS displayName, role, disabled FROM users WHERE id = ?', s.user_id);
  if (!u || u.disabled) return null;
  const cls = one('SELECT id, name, school, college, grade, term FROM classes WHERE id = ?', s.class_id);
  if (!cls) return null;
  return { id: u.id, username: u.username, displayName: u.displayName, role: u.role === 'owner' ? 'owner' : 'admin', classId: cls.id, cls };
}

/* ---------- HTTP 工具 ---------- */
function sendJson(res, status, obj, extraHeaders = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...extraHeaders });
  res.end(body);
}
const failRes = (res, status, message) => sendJson(res, status, { ok: false, error: message });
function readJson(req, limit = 128 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(Object.assign(new Error('请求体过大'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { const o = JSON.parse(Buffer.concat(chunks).toString('utf8')); resolve(o && typeof o === 'object' ? o : {}); }
      catch { reject(Object.assign(new Error('请求体不是合法 JSON'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}
const loopback = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

/* ---------- 登录失败限流（内存；8 次失败锁 10 分钟） ---------- */
const attempts = new Map();
function attemptKey(req, username) { return `${req.socket.remoteAddress || ''}|${String(username || '').toLowerCase()}`; }
function isLocked(key) {
  const a = attempts.get(key);
  if (!a) return false;
  if (a.lockedUntil && a.lockedUntil > Date.now()) return true;
  if (a.lockedUntil && a.lockedUntil <= Date.now()) attempts.delete(key);
  return false;
}
function noteFail(key) {
  const now = Date.now();
  const a = attempts.get(key) || { count: 0, first: now, lockedUntil: 0 };
  if (now - a.first > 10 * 60 * 1000) { a.count = 0; a.first = now; a.lockedUntil = 0; }
  a.count += 1;
  if (a.count >= 8) a.lockedUntil = now + 10 * 60 * 1000;
  attempts.set(key, a);
}

/* ---------- 业务数据组装 ---------- */
function materialPanel(classId) {
  const tasks = all('SELECT id, class_id AS classId, type, title, notice, deadline, state, pinned_at AS pinnedAt, auto_close_at AS autoCloseAt FROM material_tasks WHERE class_id = ? ORDER BY (pinned_at IS NULL), pinned_at DESC, id DESC', classId);
  return tasks.map((t) => {
    const statuses = all('SELECT id, status_key AS key, label, color, is_done AS isDone, builtin, sort_no AS sortNo FROM material_statuses WHERE task_id = ? ORDER BY sort_no, id', t.id)
      .map((s) => ({ ...s, isDone: !!s.isDone, builtin: !!s.builtin }));
    const roster = all(`SELECT r.id, r.name, r.student_no AS studentNo, r.dorm, r.province, r.city, r.direction
      FROM material_task_roster tr JOIN roster r ON r.id = tr.roster_id WHERE tr.task_id = ? ORDER BY tr.sort_no, r.id`, t.id);
    const marksRows = all('SELECT task_id AS taskId, roster_id AS rosterId, status_id AS statusId, operator, updated_at AS updatedAt FROM material_marks WHERE task_id = ?', t.id);
    const marks = {};
    for (const m of marksRows) marks[m.rosterId] = m;
    let marked = 0, done = 0;
    for (const r of roster) {
      const m = marks[r.id];
      if (!m) continue;
      marked += 1;
      const st = statuses.find((s) => s.id === m.statusId);
      if (st && st.isDone) done += 1;
    }
    return { ...t, typeLabel: MATERIAL_TYPE_LABELS[t.type] || t.type, statuses, roster, marks, stats: { marked, done, total: roster.length } };
  });
}

function rosterView(classId) {
  return all('SELECT id, student_no AS studentNo, name, dorm, province, city, direction FROM roster WHERE class_id = ? ORDER BY id', classId);
}

function collectView(classId) {
  const tasks = all('SELECT id, class_id AS classId, title, description, deadline, status, pinned, created_at AS createdAt FROM collect_tasks WHERE class_id = ? ORDER BY pinned DESC, id DESC', classId);
  return tasks.map((t) => {
    const roster = all(`SELECT r.id, r.name, r.student_no AS studentNo, COALESCE(p.submitted, 0) AS submitted, p.submitted_at AS submittedAt
      FROM collect_progress p JOIN roster r ON r.id = p.roster_id WHERE p.task_id = ? AND r.class_id = ? ORDER BY r.id`, t.id, classId)
      .map((r) => ({ ...r, submitted: !!r.submitted }));
    return { ...t, pinned: !!t.pinned, roster, stats: { submitted: roster.filter((r) => r.submitted).length, total: roster.length } };
  });
}

function namecheckView(classId) {
  const parse = (s, d) => { try { const v = JSON.parse(s || 'null'); return v == null ? d : v; } catch { return d; } };
  return all('SELECT id, class_id AS classId, title, roster_json, checked_json, dup_pending_json, extras_json, closed_at AS closedAt, auto_closed AS autoClosed, updated_at AS updatedAt FROM namecheck_tasks WHERE class_id = ? ORDER BY id DESC', classId)
    .map((t) => {
      const roster = parse(t.roster_json, []);
      const checked = parse(t.checked_json, []);
      const checkedSet = new Set(checked);
      return {
        id: t.id, classId: t.classId, title: t.title, roster, checked, dupPending: parse(t.dup_pending_json, []), extras: parse(t.extras_json, []),
        closedAt: t.closedAt, autoClosed: !!t.autoClosed, updatedAt: t.updatedAt,
        checkedPeople: roster.filter((p) => checkedSet.has(p.id)).map((p) => ({ id: p.id, name: p.name, sid: p.sid || '' })),
        uncheckPeople: roster.filter((p) => !checkedSet.has(p.id)).map((p) => ({ id: p.id, name: p.name, sid: p.sid || '' })),
      };
    });
}

function wallView(classId) {
  return all('SELECT id, content, nick, created_at AS createdAt FROM treehole_wall WHERE class_id = ? ORDER BY id DESC LIMIT 200', classId)
    .map((w) => ({ id: w.id, nick: w.nick, content: w.content, createdAt: w.createdAt }));
}

async function handleApi(req, res, url) {
  const method = req.method || 'GET';
  const p = url.pathname;
  if (p === '/api/health') return sendJson(res, 200, { ok: true, version, mode: 'cloud-light', storage: 'sqlite' });

  // 同步回拉接口：用同步令牌（Bearer），不需要登录会话；只返回 cloud_outbox
  if (p === '/api/cloud/outbox' && method === 'GET') {
    if (!loopback.has(req.socket.remoteAddress || '') && !/^Bearer\s+/.test(String(req.headers.authorization || ''))) {
      return failRes(res, 401, '需要同步令牌');
    }
    const m = /^Bearer\s+(\S+)\s*$/.exec(String(req.headers.authorization || ''));
    const stored = (one("SELECT value FROM meta WHERE key = 'sync_token_hash'") || {}).value || '';
    if (!m || !stored || !safeEq(sha256Hex(m[1]), stored)) return failRes(res, 401, '同步令牌不正确');
    const since = Math.max(0, Number(url.searchParams.get('since') || 0) || 0);
    const rows = all('SELECT id, class_id AS classId, kind, payload, created_at AS createdAt FROM cloud_outbox WHERE id > ? ORDER BY id LIMIT 500', since);
    return sendJson(res, 200, { ok: true, items: rows, count: rows.length });
  }

  if (p === '/api/mcp' || p.startsWith('/api/mcp/')) return failRes(res, 404, '云端轻量版不提供智能体接口（MCP 只在管理员本机运行）');
  if (p === '/api/auth/login' && method === 'POST') {
    const b = await readJson(req);
    const username = String(b.username || '').trim().toLowerCase();
    const key = attemptKey(req, username);
    if (isLocked(key)) return failRes(res, 429, '尝试次数过多，请 10 分钟后再试');
    const u = username ? one('SELECT id, username, display_name AS displayName, password_hash, role, disabled FROM users WHERE lower(username) = ?', username) : null;
    if (!u || u.disabled || !verifyPassword(String(b.password || ''), u.password_hash)) {
      noteFail(key);
      return failRes(res, 401, '账号或密码不正确（云端版用本机超管创建的账号登录；初始密码请在本机改密后再用）');
    }
    const ucs = all('SELECT c.id, c.name, uc.role FROM user_classes uc JOIN classes c ON c.id = uc.class_id WHERE uc.user_id = ? ORDER BY c.id', u.id);
    if (!ucs.length) return failRes(res, 403, '这个账号还没有加入班级');
    attempts.delete(key);
    const wanted = Number(b.classId) || 0;
    const pick = ucs.find((c) => c.id === wanted) || ucs[0];
    const token = createSession(u.id, pick.id);
    const secure = /^https$/.test(String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim()) || process.env.COOKIE_SECURE === '1';
    return sendJson(res, 200, {
      ok: true, user: { id: u.id, username: u.username, displayName: u.displayName, role: u.role === 'owner' ? 'owner' : 'admin', classId: pick.id, className: pick.name, classes: ucs },
    }, { 'Set-Cookie': `${COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(SESSION_MS / 1000)}${secure ? '; Secure' : ''}` });
  }

  const user = loadUser(req);
  if (!user) return failRes(res, 401, '请先登录');
  const classId = user.classId;

  if (p === '/api/auth/me' && method === 'GET') {
    return sendJson(res, 200, { ok: true, user: { id: user.id, username: user.username, displayName: user.displayName, role: user.role, classId, className: user.cls.name, classes: all('SELECT c.id, c.name, uc.role FROM user_classes uc JOIN classes c ON c.id = uc.class_id WHERE uc.user_id = ? ORDER BY c.id', user.id) } });
  }
  if (p === '/api/auth/logout' && method === 'POST') {
    const token = parseCookies(req)[COOKIE];
    if (token) run('DELETE FROM sessions WHERE token_hash = ?', hashOf(token));
    return sendJson(res, 200, { ok: true }, { 'Set-Cookie': `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0` });
  }
  if (p === '/api/auth/switch-class' && method === 'POST') {
    const b = await readJson(req);
    const cid = Number(b.classId);
    const uc = one('SELECT class_id AS classId, role FROM user_classes WHERE user_id = ? AND class_id = ?', user.id, cid);
    if (!uc) return failRes(res, 403, '没有这个班级的访问权限');
    const token = parseCookies(req)[COOKIE];
    run('UPDATE sessions SET class_id = ? WHERE token_hash = ?', cid, hashOf(token));
    return sendJson(res, 200, { ok: true, classId: cid });
  }
  if (p === '/api/overview' && method === 'GET') {
    const cls = user.cls;
    const rosterN = one('SELECT COUNT(*) AS c FROM roster WHERE class_id = ?', classId).c;
    const materialN = one('SELECT COUNT(*) AS c FROM material_tasks WHERE class_id = ?', classId).c;
    const openMaterialN = one("SELECT COUNT(*) AS c FROM material_tasks WHERE class_id = ? AND state = 'open'", classId).c;
    const collectN = one('SELECT COUNT(*) AS c FROM collect_tasks WHERE class_id = ?', classId).c;
    const namecheckN = one('SELECT COUNT(*) AS c FROM namecheck_tasks WHERE class_id = ?', classId).c;
    const wallN = one('SELECT COUNT(*) AS c FROM treehole_wall WHERE class_id = ?', classId).c;
    return sendJson(res, 200, {
      ok: true, class: { id: cls.id, name: cls.name, school: cls.school, college: cls.college, grade: cls.grade, term: cls.term },
      user: { displayName: user.displayName, role: user.role },
      stats: { rosterCount: rosterN, materialTasks: materialN, materialOpen: openMaterialN, collectTasks: collectN, namecheckTasks: namecheckN, wallPosts: wallN },
      notice: '云端轻量版只含 L1/L2 数据；邮箱、手机号、原始文件与信息确认等完整信息仅保存在管理员本机。',
    });
  }
  if (p === '/api/roster' && method === 'GET') {
    return sendJson(res, 200, { ok: true, roster: rosterView(classId), role: user.role, cloud: true, notice: '邮箱、手机号属于 L0 敏感数据，不上云，仅在本机完整版可见。' });
  }
  if (p === '/api/material/panel' && method === 'GET') {
    return sendJson(res, 200, { ok: true, tasks: materialPanel(classId), role: user.role });
  }
  let mm = /^\/api\/material\/tasks\/(\d+)\/marks$/.exec(p);
  if (mm && method === 'POST') {
    const taskId = Number(mm[1]);
    const task = one('SELECT id, class_id AS classId, state FROM material_tasks WHERE id = ? AND class_id = ?', taskId, classId);
    if (!task) return failRes(res, 404, '任务不存在');
    if (task.state !== 'open') return failRes(res, 400, '任务已关闭，不能再点选状态');
    const b = await readJson(req);
    const rosterId = Number(b.rosterId), statusId = Number(b.statusId);
    const inTask = one('SELECT 1 AS x FROM material_task_roster WHERE task_id = ? AND roster_id = ?', taskId, rosterId);
    if (!inTask) return failRes(res, 400, '这位同学不在本任务的名单里');
    const st = one('SELECT id, status_key AS key FROM material_statuses WHERE task_id = ? AND id = ?', taskId, statusId);
    if (!st) return failRes(res, 400, '状态不存在');
    const operator = String(b.operator || user.displayName || '').trim().slice(0, 40) || user.displayName;
    const updatedAt = nowIso();
    tx(() => {
      run(`INSERT INTO material_marks (task_id, roster_id, status_id, operator, updated_at) VALUES (?,?,?,?,?)
        ON CONFLICT(task_id, roster_id) DO UPDATE SET status_id = excluded.status_id, operator = excluded.operator, updated_at = excluded.updated_at`,
        taskId, rosterId, statusId, operator, updatedAt);
      run('INSERT INTO cloud_outbox (class_id, kind, payload, created_at) VALUES (?,?,?,?)',
        classId, 'material_mark', JSON.stringify({ classId, taskId, rosterId, statusId, statusKey: st.key, operator, updatedAt }), updatedAt);
    });
    return sendJson(res, 200, { ok: true, mark: { taskId, rosterId, statusId, statusKey: st.key, operator, updatedAt } });
  }
  if (p === '/api/collect/tasks' && method === 'GET') {
    return sendJson(res, 200, { ok: true, tasks: collectView(classId), role: user.role });
  }
  if (p === '/api/namecheck/tasks' && method === 'GET') {
    return sendJson(res, 200, { ok: true, tasks: namecheckView(classId), role: user.role });
  }
  if (p === '/api/treehole/wall' && method === 'GET') {
    return sendJson(res, 200, { ok: true, posts: wallView(classId) });
  }
  return failRes(res, 404, '云端轻量版没有这个接口');
}

function safeEq(a, b) {
  const A = Buffer.from(String(a || '')), B = Buffer.from(String(b || ''));
  return A.length === B.length && A.length > 0 && crypto.timingSafeEqual(A, B);
}

/* ---------- 静态页面（web/cloud） ---------- */
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json; charset=utf-8' };
function serveStatic(req, res, pathname) {
  let rel = pathname === '/' ? '/index.html' : pathname;
  try { rel = decodeURIComponent(rel); } catch { /* ignore */ }
  if (rel.includes('..') || rel.includes('\0')) { res.writeHead(400); res.end('bad path'); return; }
  const full = path.join(webDir, rel);
  if (!full.startsWith(webDir + path.sep)) { res.writeHead(403); res.end('forbidden'); return; }
  if (rel === '/favicon.ico') { res.writeHead(204); res.end(); return; }
  let data;
  try { data = fs.readFileSync(full); } catch { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('404'); return; }
  res.writeHead(200, {
    'Content-Type': MIME[path.extname(full).toLowerCase()] || 'application/octet-stream',
    'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'",
  });
  res.end(data);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://localhost');
  try {
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    if (req.method !== 'GET' && req.method !== 'HEAD') return failRes(res, 405, '只支持 GET');
    return serveStatic(req, res, url.pathname);
  } catch (e) {
    const status = (e && e.status) || 500;
    if (status >= 500) console.error('[cloud]', e && e.message ? e.message : e);
    if (!res.headersSent) failRes(res, status, status === 500 ? '服务器内部错误' : ((e && e.message) || '请求失败'));
    else try { res.end(); } catch { /* ignore */ }
  }
});

server.listen(port, host, () => {
  console.log(`班级工作台 · 云端轻量版 v${version} 已启动：http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${port}（L1/L2 轻量数据；无 MCP / SMTP / 原始文件）`);
});
