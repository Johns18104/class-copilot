#!/usr/bin/env node
/**
 * 生成「只读演示包」dist-demo/：用于 WorkBuddy「发布为应用」或任意静态 / Node 托管做比赛演示站。
 *
 * - 只按 `git ls-files --cached` 复制**已提交到仓库**的文件：未跟踪/未提交的本地文件一律不进包
 *   （避免把个人备份目录、真实数据、草稿文件误打进公开演示包）；
 * - 再强制排除运行数据与敏感文件：data/、uploads/、data-backup-20261226 这类备份目录、.env、.workbuddy/、.git/、*.db*、*.key、dist-*、node_modules/ 等；
 * - 复制后自检：必须包含 server/demo-entry.js 与 web/index.html，且输出目录里不存在被排除的文件；
 * - 演示站只用内存演示库（虚构示范班），不读不写真实数据，写操作全部被拒绝。
 *
 * 用法：node scripts/make-demo-bundle.mjs [--out dist-demo]
 * 启动：node server/demo-entry.js（默认监听 0.0.0.0:$PORT）
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const outArgIdx = argv.indexOf('--out');
const outDir = path.resolve(outArgIdx >= 0 && argv[outArgIdx + 1] ? argv[outArgIdx + 1] : path.join(root, 'dist-demo'));

function die(msg) {
  console.error('生成演示包失败：' + msg);
  process.exit(1);
}

if (outDir === root || root.startsWith(outDir + path.sep)) die('输出目录不能是仓库根目录或它的上级目录');
if (outDir === path.join(root, 'server') || outDir === path.join(root, 'web') || outDir === path.join(root, 'scripts')) {
  die('输出目录不能是源码目录');
}

/* ---------- 收集文件清单 ---------- */
const ls = spawnSync('git', ['ls-files', '-z', '--cached'], {
  cwd: root, maxBuffer: 64 * 1024 * 1024, encoding: 'buffer',
});
if (ls.error || ls.status !== 0) {
  die('需要 git（读取仓库文件清单）：' + String((ls.error && ls.error.message) || ls.stderr || '').slice(0, 200));
}
// 只用于提示「有多少未提交的本地文件没进包」，绝不参与打包
const untrackedLs = spawnSync('git', ['ls-files', '-z', '--others', '--exclude-standard'], {
  cwd: root, maxBuffer: 64 * 1024 * 1024, encoding: 'buffer',
});
const untrackedCount = untrackedLs.status === 0 ? untrackedLs.stdout.toString('utf8').split('\0').filter(Boolean).length : 0;
const relOut = path.relative(root, outDir).split(path.sep).join('/');
const DENY_PREFIX = ['.git/', '.workbuddy/', '.github/', 'node_modules/', 'dist-', 'tmp/', 'scripts/private/', 'scripts/testdata/'];
// data/、uploads/、data-backup-20261226/ 这类目录在任意层级都不进包（database.js 之类源码不受影响）
const DENY_SEGMENT = /^(data([-_.].*)?|uploads|backups?)$/i;
const DENY_NAME = /^(\.env(\..*)?|\.DS_Store|.*\.db|.*\.db-wal|.*\.db-shm|.*\.sqlite3?|.*\.key|.*\.log)$/i;
// 开发自测脚本不进演示包（演示站不需要它，也能让演示包更精简）
const DENY_EXACT = new Set(['scripts/agent-selftest.mjs']);
function denied(rel) {
  if (rel === '.env.example') return false;
  if (DENY_EXACT.has(rel)) return true;
  if (relOut && (rel === relOut || rel.startsWith(relOut + '/'))) return true;
  if (DENY_PREFIX.some((p) => rel.startsWith(p))) return true;
  if (rel.split('/').some((seg) => DENY_SEGMENT.test(seg))) return true;
  if (rel.split('/').some((seg) => DENY_NAME.test(seg))) return true;
  return false;
}

const all = ls.stdout.toString('utf8').split('\0').filter(Boolean);
const picked = [];
const skipped = [];
for (const rel of all) {
  if (denied(rel)) { skipped.push(rel); continue; }
  const src = path.join(root, rel);
  let st;
  try { st = fs.statSync(src); } catch { continue; }
  if (!st.isFile()) continue;
  picked.push({ rel, size: st.size });
}
if (!picked.some((f) => f.rel === 'server/demo-entry.js')) die('文件清单里没有 server/demo-entry.js（请确认在完整仓库里运行）');
if (!picked.some((f) => f.rel === 'web/index.html')) die('文件清单里没有 web/index.html');

/* ---------- 复制（先清空输出目录） ---------- */
fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });
let total = 0;
for (const f of picked) {
  const dest = path.join(outDir, f.rel);
  if (!dest.startsWith(outDir + path.sep)) die('检测到不安全的文件路径：' + f.rel);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(path.join(root, f.rel), dest);
  total += f.size;
}

/* ---------- 复制后自检 ---------- */
const bad = [];
function walk(dir) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    const rel = path.relative(outDir, full).split(path.sep).join('/');
    if (ent.isDirectory()) {
      if (['data', 'uploads', '.git', '.workbuddy', 'node_modules'].includes(ent.name) || DENY_SEGMENT.test(ent.name)) bad.push(rel + '/');
      walk(full);
    } else if (denied(rel)) {
      bad.push(rel);
    }
  }
}
walk(outDir);
if (bad.length) die('演示包里出现了不应打包的文件：' + bad.slice(0, 10).join(', '));
for (const must of ['server/demo-entry.js', 'web/index.html', 'package.json']) {
  if (!fs.existsSync(path.join(outDir, must))) die('演示包缺少 ' + must);
}

const kb = Math.max(1, Math.round(total / 1024));
const relShown = path.relative(root, outDir) || '.';
console.log(`只读演示包已生成：${relShown}（${picked.length} 个文件，约 ${kb} KB，仅含已提交文件）`);
if (skipped.length) console.log(`已排除 ${skipped.length} 个运行数据 / 敏感文件（data/、uploads/、.env、.workbuddy/、*.db、*.key 等）`);
if (untrackedCount) console.log(`已忽略 ${untrackedCount} 个未提交的本地文件（未纳入版本管理，不会进包；新文件请先 git add 提交）`);
console.log('');
console.log('下一步：');
console.log('  1) 本地预览：node server/demo-entry.js   → 打开 http://127.0.0.1:3700/?demo=1 （虚构示范班，只读）');
console.log(`     等价：cd ${relShown} && node server/demo-entry.js`);
console.log('  2) 发布到 WorkBuddy「发布为应用」：项目目录选 dist-demo，启动命令填 node server/demo-entry.js');
console.log('  3) 对外只读演示接口（给扣子等公开智能体插件）：GET /api/demo/openapi.json · POST /api/demo/tool');
console.log('     搭建说明见 docs/demo-agent-setup.md');
