#!/usr/bin/env node
/**
 * 生成「云端轻量版」发布目录 dist-cloud/（0.13.0）
 *
 * - 发布前强制校验：本机数据库里每个未归档班级都必须有未撤回、范围版本一致的「上云告知与同意」记录，否则拒绝构建；
 * - 只按白名单复制云端运行所需文件（独立的 cloud-server / cloud-schema / web/cloud），不复制完整版源码、data/、uploads/、.env、.workbuddy/；
 * - 从本机主库导出 L1/L2 同步快照 cloud-seed.json（物理上没有邮箱、手机、原始文件、信息确认、邮件明细、树洞原文/备注、审计日志）；
 * - 导出后自动扫描：快照里出现邮箱 / 手机号 / 禁止字段，或云端 schema 出现 L0 列，立即删除产物并报错；
 * - 生成一次性同步令牌：明文只写本机 data/cloud-sync.json（0600），快照里只放 sha256 哈希（用于回拉云端白名单写入）。
 *
 * 用法：node scripts/make-cloud-bundle.mjs [--out dist-cloud] [--url https://你的云端地址]
 * 启动：在 dist-cloud 目录执行 node server/cloud-entry.js（监听 0.0.0.0:$PORT）
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { CLOUD_SCOPE_VERSION } from '../server/cloud-consent.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const argVal = (flag) => { const i = argv.indexOf(flag); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : ''; };
const outDir = path.resolve(argVal('--out') || path.join(root, 'dist-cloud'));
const defaultUrl = argVal('--url');
const dataDir = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(root, 'data');

function die(msg) {
  console.error('生成云端发布包失败：' + msg);
  process.exit(1);
}
if (outDir === root || root.startsWith(outDir + path.sep)) die('输出目录不能是仓库根目录或它的上级目录');
if ([path.join(root, 'server'), path.join(root, 'web'), path.join(root, 'scripts'), path.join(root, 'data')].includes(outDir)) die('输出目录不能是源码 / 数据目录');

/* ---------- 1. 白名单文件（只复制云端需要的文件，按 git 已跟踪清单校验） ---------- */
const WHITELIST = [
  'package.json',
  'LICENSE',
  'server/cloud-entry.js',
  'server/cloud-server.js',
  'server/cloud-schema.sql',
  'server/security.js',
  'web/cloud/index.html',
  'web/cloud/app.js',
  'web/cloud/cloud.css',
];
const ls = spawnSync('git', ['ls-files', '-z', '--cached'], { cwd: root, maxBuffer: 16 * 1024 * 1024, encoding: 'buffer' });
if (ls.error || ls.status !== 0) die('需要 git（读取仓库文件清单）：' + String((ls.error && ls.error.message) || ls.stderr || '').slice(0, 200));
const tracked = new Set(ls.stdout.toString('utf8').split('\0').filter(Boolean));
const missingTracked = WHITELIST.filter((rel) => !tracked.has(rel));
if (missingTracked.length) die('以下云端所需文件还没有提交到仓库（请先 git add）：' + missingTracked.join(', '));
const missingDisk = WHITELIST.filter((rel) => !fs.existsSync(path.join(root, rel)));
if (missingDisk.length) die('以下云端所需文件在磁盘上不存在：' + missingDisk.join(', '));

/* ---------- 2. 读取本机主库：同意校验 + L1/L2 快照 ---------- */
const dbPath = path.join(dataDir, 'class-copilot.db');
if (!fs.existsSync(dbPath)) die(`找不到本机数据库 ${dbPath}（请先启动完整版并完成初始化）`);
let db;
try { db = new DatabaseSync(dbPath, { readOnly: true }); } catch (e) { die('打不开本机数据库：' + (e && e.message)); }
const q = (sql, ...a) => db.prepare(sql).all(...a);
const q1 = (sql, ...a) => db.prepare(sql).get(...a);
const parse = (s, d) => { try { const v = JSON.parse(s || 'null'); return v == null ? d : v; } catch { return d; } };

let classes;
try {
  classes = q('SELECT id, name, school, college, grade, term, public_id FROM classes WHERE archived_at IS NULL ORDER BY id');
} catch (e) { die('数据库结构不是最新版本（缺少 classes.archived_at）：' + (e && e.message)); }
if (!classes.length) die('本机还没有班级，无法发布');

const consentRows = q('SELECT class_id AS classId, scope_version AS scopeVersion FROM cloud_consents WHERE revoked_at IS NULL');
const consented = new Set(consentRows.filter((c) => c.scopeVersion === CLOUD_SCOPE_VERSION).map((c) => c.classId));
const notConsented = classes.filter((c) => !consented.has(c.id));
if (notConsented.length) {
  die(`以下班级还没有完成「上云告知与同意」（当前范围版本 ${CLOUD_SCOPE_VERSION}）：${notConsented.map((c) => c.name).join('、')}。\n` +
    '请先在本机网页「设置 → 云端发布」逐项勾选 4 项并点「我已知悉并同意」，再重新运行本脚本。');
}
const classIds = classes.map((c) => c.id);
const inIds = (arr) => arr.length ? arr.map(() => '?').join(',') : 'NULL';

const seed = {
  version: 1,
  scopeVersion: CLOUD_SCOPE_VERSION,
  generatedAt: new Date().toISOString(),
  classes: classes.map((c) => ({ id: c.id, name: c.name, school: c.school || '', college: c.college || '', grade: c.grade || '', term: c.term || '', publicId: c.public_id || '' })),
  users: [],
  userClasses: [],
  roster: [],
  materialTasks: [],
  materialStatuses: [],
  materialTaskRoster: [],
  materialMarks: [],
  collectTasks: [],
  collectProgress: [],
  namecheckTasks: [],
  treeholeWall: [],
};

/* 账号：只导出未停用、已经改过初始密码的账号；角色按各班成员关系 */
const memberRows = q(`SELECT m.user_id AS userId, m.class_id AS classId, m.role, u.username, u.display_name AS displayName, u.password_hash AS passwordHash, u.disabled, u.must_change_password AS mustChange
  FROM class_members m JOIN users u ON u.id = m.user_id WHERE m.class_id IN (${inIds(classIds)}) ORDER BY u.id, m.class_id`, ...classIds);
const skippedUsers = new Set();
const byUser = new Map();
for (const m of memberRows) {
  if (m.disabled || m.mustChange) { skippedUsers.add(m.username); continue; }
  if (!byUser.has(m.userId)) byUser.set(m.userId, { id: m.userId, username: m.username, displayName: m.displayName, passwordHash: m.passwordHash, role: 'admin', ucs: [] });
  const u = byUser.get(m.userId);
  if (m.role === 'owner') u.role = 'owner';
  u.ucs.push({ userId: m.userId, classId: m.classId, role: m.role === 'owner' ? 'owner' : 'admin' });
}
for (const u of byUser.values()) {
  seed.users.push({ id: u.id, username: u.username, displayName: u.displayName, passwordHash: u.passwordHash, role: u.role, disabled: false });
  seed.userClasses.push(...u.ucs);
}

/* 名单：只带 L2b 白名单字段（姓名/学号/宿舍/生源地省市/班级方向），自定义字段与邮箱手机不导出 */
const rosterRows = q(`SELECT id, class_id AS classId, student_no AS studentNo, name FROM roster WHERE class_id IN (${inIds(classIds)}) ORDER BY id`, ...classIds);
const profRows = q(`SELECT roster_id AS rosterId, field_key AS fieldKey, value FROM roster_profile WHERE class_id IN (${inIds(classIds)}) AND field_key IN ('dorm','province','city','track')`, ...classIds);
const prof = new Map();
for (const p of profRows) { if (!prof.has(p.rosterId)) prof.set(p.rosterId, {}); prof.get(p.rosterId)[p.fieldKey] = p.value || ''; }
for (const r of rosterRows) {
  const pf = prof.get(r.id) || {};
  seed.roster.push({ id: r.id, classId: r.classId, studentNo: r.studentNo || '', name: r.name, dorm: pf.dorm || '', province: pf.province || '', city: pf.city || '', direction: pf.track || '' });
}

/* 纸质材料：任务、状态、任务名单、点选记录（不含任何文件） */
seed.materialTasks = q(`SELECT id, class_id AS classId, type, title, notice, deadline, state, pinned_at AS pinnedAt, auto_close_at AS autoCloseAt FROM material_tasks WHERE class_id IN (${inIds(classIds)}) ORDER BY id`, ...classIds);
const taskIds = seed.materialTasks.map((t) => t.id);
seed.materialStatuses = taskIds.length ? q(`SELECT id, task_id AS taskId, status_key AS statusKey, label, color, is_done AS isDone, builtin, sort_no AS sortNo FROM material_statuses WHERE task_id IN (${inIds(taskIds)}) ORDER BY id`, ...taskIds).map((s) => ({ ...s, isDone: !!s.isDone, builtin: !!s.builtin })) : [];
seed.materialTaskRoster = taskIds.length ? q(`SELECT task_id AS taskId, roster_id AS rosterId, sort_no AS sortNo FROM material_task_roster WHERE task_id IN (${inIds(taskIds)}) ORDER BY task_id, sort_no, roster_id`, ...taskIds) : [];
seed.materialMarks = taskIds.length ? q(`SELECT task_id AS taskId, roster_id AS rosterId, status_id AS statusId, operator, updated_at AS updatedAt FROM material_marks WHERE task_id IN (${inIds(taskIds)})`, ...taskIds) : [];

/* 文档收集：任务 + 进度（谁已交/未交/提交时间），绝不含文件名、存储路径或文件 id */
seed.collectTasks = q(`SELECT id, class_id AS classId, title, description, deadline, status, pinned, created_at AS createdAt FROM collect_tasks WHERE class_id IN (${inIds(classIds)}) ORDER BY id`, ...classIds).map((t) => ({ ...t, pinned: !!t.pinned }));
const collectIds = seed.collectTasks.map((t) => t.id);
if (collectIds.length) {
  const targets = q(`SELECT task_id AS taskId, roster_id AS rosterId FROM collect_task_targets WHERE task_id IN (${inIds(collectIds)}) ORDER BY task_id, roster_id`, ...collectIds);
  const subs = q(`SELECT roster_id AS rosterId, task_id AS taskId, MAX(created_at) AS submittedAt FROM collect_files WHERE active = 1 AND task_id IN (${inIds(collectIds)}) GROUP BY task_id, roster_id`, ...collectIds);
  const subKey = new Map(subs.map((s) => [`${s.taskId}:${s.rosterId}`, s.submittedAt]));
  for (const tg of targets) {
    const at = subKey.get(`${tg.taskId}:${tg.rosterId}`);
    seed.collectProgress.push({ taskId: tg.taskId, rosterId: tg.rosterId, submitted: at ? 1 : 0, submittedAt: at || null });
  }
}

/* 名单核查：只带结果快照（姓名+学号+已核对），不含识别截图、原始 OCR 文本与录入批次日志 */
const ncRows = q(`SELECT id, class_id AS classId, title, roster, checked, dup_pending, extras, closed_at AS closedAt, auto_closed AS autoClosed, updated_at AS updatedAt FROM namecheck_tasks WHERE class_id IN (${inIds(classIds)}) ORDER BY id`, ...classIds);
for (const n of ncRows) {
  seed.namecheckTasks.push({
    id: n.id, classId: n.classId, title: n.title,
    roster: parse(n.roster, []).map((p) => ({ id: p.id, name: p.name || '', sid: p.sid || '' })),
    checked: parse(n.checked, []), dupPending: parse(n.dup_pending, []), extras: parse(n.extras, []),
    closedAt: n.closedAt || null, autoClosed: !!n.autoClosed, updatedAt: n.updatedAt,
  });
}

/* 树洞墙：仅勾选「同时展示到班级墙」的留言（昵称 + 内容 + 日期），不含任何来信原文、备注、未读状态 */
seed.treeholeWall = q(`SELECT id, class_id AS classId, content, nick, created_at AS createdAt FROM treehole_posts WHERE share = 1 AND class_id IN (${inIds(classIds)}) ORDER BY id`, ...classIds)
  .map((w) => ({ id: w.id, classId: w.classId, content: w.content, nick: w.nick || '', createdAt: w.createdAt }));

/* 同步令牌：明文只写本机 data/cloud-sync.json，快照只放哈希 */
const token = crypto.randomBytes(32).toString('base64url');
seed.syncTokenHash = crypto.createHash('sha256').update(token).digest('hex');

/* ---------- 3. 敏感扫描：命中即拒绝 ---------- */
const FORBIDDEN_KEYS = new Set(['email', 'phone', 'mobile', 'idcard', 'id_card', 'original_name', 'originalName', 'stored_name', 'storedName', 'sha256', 'api_key', 'apiKey', 'smtp', 'note', 'batches', 'ip', 'user_agent', 'note_internal']);
const scanProblems = [];
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
const PHONE_RE = /(?<!\d)1[3-9]\d{9}(?!\d)/;
function scanSeed(node, trail = '$') {
  if (scanProblems.length > 20) return;
  if (Array.isArray(node)) { node.forEach((v, i) => scanSeed(v, `${trail}[${i}]`)); return; }
  if (node && typeof node === 'object') {
    for (const [k, v] of Object.entries(node)) {
      if (FORBIDDEN_KEYS.has(k)) scanProblems.push(`${trail}.${k}（禁止字段）`);
      scanSeed(v, `${trail}.${k}`);
    }
    return;
  }
  if (typeof node === 'string' && node.includes('@') && trail !== '$.syncTokenHash' && EMAIL_RE.test(node)) scanProblems.push(`${trail}（疑似邮箱）`);
}
scanSeed(seed);
if (scanProblems.length) die('L1/L2 快照里发现疑似 L0 数据：\n  ' + scanProblems.join('\n  '));

const schemaText = fs.readFileSync(path.join(root, 'server/cloud-schema.sql'), 'utf8');
const schemaBad = schemaText.split('\n').filter((line) => !line.trim().startsWith('--')).join('\n').match(/\b(email|phone|mobile|idcard|original_name|stored_name|api_key|smtp|audit_log|confirm_|mail_)\b/i);
if (schemaBad) die('server/cloud-schema.sql 里出现疑似 L0 列 / 表：' + schemaBad[0]);

const seedText = JSON.stringify(seed, null, 1);
if (PHONE_RE.test(seedText.replace(/"(id|studentNo|rosterId|taskId|statusId|classId|userId|grade|term|createdAt|submittedAt|updatedAt|closedAt|pinnedAt|autoCloseAt|generatedAt|scopeVersion|passwordHash|syncTokenHash|version)":\s*("[^"]*"|\d+)/g, ''))) {
  die('L1/L2 快照里发现疑似手机号');
}

/* ---------- 4. 写出发布目录 ---------- */
fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });
let totalBytes = 0;
for (const rel of WHITELIST) {
  const dest = path.join(outDir, rel);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(path.join(root, rel), dest);
  totalBytes += fs.statSync(dest).size;
}
fs.writeFileSync(path.join(outDir, 'cloud-seed.json'), seedText, { mode: 0o644 });
totalBytes += Buffer.byteLength(seedText);

const syncPath = path.join(dataDir, 'cloud-sync.json');
let prevSync = {};
try { prevSync = JSON.parse(fs.readFileSync(syncPath, 'utf8')) || {}; } catch { /* ignore */ }
const syncObj = {
  token, scopeVersion: CLOUD_SCOPE_VERSION, createdAt: new Date().toISOString(),
  defaultUrl: defaultUrl || prevSync.defaultUrl || '',
  lastPull: null,
};
fs.mkdirSync(dataDir, { recursive: true });
fs.writeFileSync(syncPath, JSON.stringify(syncObj, null, 2), { mode: 0o600 });
try { fs.chmodSync(syncPath, 0o600); } catch { /* Windows 可忽略 */ }

/* ---------- 5. 输出摘要 ---------- */
const relShown = path.relative(root, outDir) || '.';
const kb = Math.max(1, Math.round(totalBytes / 1024));
console.log(`云端轻量版发布目录已生成：${relShown}（白名单 ${WHITELIST.length} 个文件 + cloud-seed.json，约 ${kb} KB）`);
console.log(`已导出班级：${classes.map((c) => c.name).join('、')}`);
console.log(`  L2 名单 ${seed.roster.length} 人 · 账号 ${seed.users.length} 个 · 纸质材料任务 ${seed.materialTasks.length} 个 / 点选 ${seed.materialMarks.length} 条 · 文档收集任务 ${seed.collectTasks.length} 个 · 核查任务 ${seed.namecheckTasks.length} 个 · 树洞墙 ${seed.treeholeWall.length} 条`);
if (skippedUsers.size) console.log(`未导出的账号（已停用或还没改初始密码）：${[...skippedUsers].join('、')}`);
console.log('已自动扫描快照与云端 schema：未发现邮箱、手机号、原始文件、信息确认、邮件明细、树洞原文/备注、审计日志等 L0 数据。');
console.log('同步令牌已写入本机 data/cloud-sync.json（0600，明文只在本机，不会显示在页面或日志里）。');
console.log('');
console.log('下一步：');
console.log(`  1) 本地预览：cd ${relShown} && node server/cloud-entry.js   → 打开 http://127.0.0.1:8080（用本机超管 / 班委账号登录）`);
console.log(`  2) 发布到 WorkBuddy「发布为应用」：项目目录选 ${relShown}，启动命令填 node server/cloud-entry.js`);
console.log('  3) 发布后在本机「设置 → 云端发布」填云端地址并点「回拉云端写入」，把云端点选的纸质材料状态合并回主库');
console.log('  4) 撤回同意 / 下线：在本机撤回同意，并在 WorkBuddy 里取消发布（删除云端应用）；本机主库不受影响');
