/**
 * 本地花名册文件检索（data/lookup/ 放只读的 xlsx / csv / tsv 花名册）：
 * - 派生索引存在 DATA_DIR/lookup-index.db（独立于业务库、只读派生、可随时重建）；
 * - 只索引姓名、学号、班级、宿舍、生源地等基础字段，**不索引邮箱、手机**；
 * - 不参与任务 / 通知，重建索引不影响业务库。
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseTable } from './xlsx.js';
import { mapHeaders, normHeader } from './roster-meta.js';
import { parseQuery, normText, sidKey } from './lookup.js';

const MAX_FILES = 40;
const MAX_ROWS_PER_FILE = 5000;
const EXTS = ['.xlsx', '.xlsm', '.csv', '.tsv'];

function lookupDir(dataDir) {
  return path.join(dataDir, 'lookup');
}
function indexFile(dataDir) {
  return path.join(dataDir, 'lookup-index.db');
}

export function lookupFilesStatus(dataDir) {
  const dir = lookupDir(dataDir);
  let files = [];
  try {
    files = fs.readdirSync(dir).filter((f) => !f.startsWith('.') && EXTS.includes(path.extname(f).toLowerCase())).sort().slice(0, MAX_FILES);
  } catch { files = []; }
  let indexed = null;
  const idx = indexFile(dataDir);
  if (fs.existsSync(idx)) {
    try {
      const db = new DatabaseSync(idx, { readOnly: true });
      const meta = Object.fromEntries(db.prepare('SELECT key, value FROM lookup_meta').all().map((r) => [r.key, r.value]));
      const rows = Number(db.prepare('SELECT COUNT(*) AS c FROM lookup_rows').get().c);
      db.close();
      indexed = { builtAt: meta.builtAt || '', files: Number(meta.files || 0), rows };
    } catch { indexed = null; }
  }
  return { dir, files, fileCount: files.length, indexed, needsRebuild: !!files.length && (!indexed || indexed.files !== files.length) };
}

/** 重建索引（只读解析 data/lookup 下的文件）；返回 { files, rows, errors } */
export function rebuildLookupIndex(dataDir) {
  const dir = lookupDir(dataDir);
  fs.mkdirSync(dir, { recursive: true });
  const files = fs.readdirSync(dir).filter((f) => !f.startsWith('.') && EXTS.includes(path.extname(f).toLowerCase())).sort().slice(0, MAX_FILES);
  const idx = indexFile(dataDir);
  const db = new DatabaseSync(idx);
  try {
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec(`CREATE TABLE IF NOT EXISTS lookup_rows (
      id INTEGER PRIMARY KEY AUTOINCREMENT, file TEXT NOT NULL, line INTEGER NOT NULL,
      name TEXT NOT NULL DEFAULT '', student_no TEXT NOT NULL DEFAULT '', cls TEXT NOT NULL DEFAULT '',
      dorm TEXT NOT NULL DEFAULT '', province TEXT NOT NULL DEFAULT '', city TEXT NOT NULL DEFAULT '',
      hay TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS lookup_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);`);
    db.exec('BEGIN IMMEDIATE');
    db.exec('DELETE FROM lookup_rows');
    const ins = db.prepare('INSERT INTO lookup_rows (file, line, name, student_no, cls, dorm, province, city, hay) VALUES (?,?,?,?,?,?,?,?,?)');
    let total = 0;
    const errors = [];
    for (const file of files) {
      try {
        const buf = fs.readFileSync(path.join(dir, file));
        const table = parseTable(buf, file);
        const { columns } = mapHeaders(table.headers, []);
        const cols = columns.map((c) => ({
          index: c.index,
          kind: c.target.kind,
          key: c.target.kind === 'fixed' ? c.target.field : (c.target.key === 'track' ? 'cls' : c.target.key),
        })).filter((c) => c.key !== 'email' && c.key !== 'phone');
        if (!cols.some((c) => c.key === 'name')) { errors.push(`${file}：缺少「姓名」列，已跳过`); continue; }
        let n = 0;
        table.dataRows.slice(0, MAX_ROWS_PER_FILE).forEach((cells, ri) => {
          const rec = { name: '', student_no: '', cls: '', dorm: '', province: '', city: '' };
          const extra = [];
          for (const c of cols) {
            const v = String(cells?.[c.index] ?? '').trim();
            if (!v) continue;
            if (Object.prototype.hasOwnProperty.call(rec, c.key)) rec[c.key] = v;
            else extra.push(v);
          }
          if (!rec.name) return;
          const hay = normText([rec.name, rec.student_no, sidKey(rec.student_no), rec.cls, rec.dorm, rec.province, rec.city, ...extra, file].join('|'));
          ins.run(file, ri + 2, rec.name, rec.student_no, rec.cls, rec.dorm, rec.province, rec.city, hay);
          n++; total++;
        });
        if (!n) errors.push(`${file}：没有可用数据行`);
      } catch (e) {
        errors.push(`${file}：${(e && e.message) || '解析失败'}`);
      }
    }
    const put = db.prepare('INSERT INTO lookup_meta (key, value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
    put.run('builtAt', new Date().toISOString());
    put.run('files', String(files.length));
    put.run('rows', String(total));
    db.exec('COMMIT');
    return { files: files.length, rows: total, errors };
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw e;
  } finally {
    try { db.close(); } catch { /* ignore */ }
  }
}

/** 在索引里检索；索引不存在或还没重建时返回空结果（不报错）。返回 { query, count, matches: [{name, studentNo, className, dorm, province, city, sources}] } */
export function searchLookupFiles(dataDir, { q = '' } = {}) {
  const idx = indexFile(dataDir);
  const out = { query: String(q ?? '').trim().slice(0, 80), count: 0, matches: [], indexed: false, hint: '' };
  if (!fs.existsSync(idx)) { out.hint = '还没有花名册索引：把花名册（xlsx/csv）放进 data/lookup/ 后在名单页点「重建索引」，或调用 POST /api/lookup/rebuild'; return out; }
  const { words, fieldKeys } = parseQuery(q);
  let db;
  try { db = new DatabaseSync(idx, { readOnly: true }); } catch { out.hint = '索引暂时不可读，请重建索引'; return out; }
  try {
    const rows = db.prepare('SELECT file, line, name, student_no, cls, dorm, province, city, hay FROM lookup_rows').all();
    out.indexed = true;
    const aliasKey = { dorm: 'dorm', province: 'province', city: 'city', track: 'cls', '班级': 'cls' };
    const hits = rows.filter((r) => {
      for (const k of fieldKeys) {
        const col = aliasKey[k] || k;
        if (col in r && !String(r[col] || '').trim()) return false;
      }
      return words.every((w) => r.hay.includes(w));
    });
    const byKey = new Map();
    for (const r of hits) {
      const key = r.student_no ? 'sid:' + sidKey(r.student_no) : 'name:' + normText(r.name) + '|' + normText(r.cls);
      let m = byKey.get(key);
      if (!m) {
        m = { name: r.name, studentNo: r.student_no || '', className: r.cls || '', dorm: r.dorm || '', province: r.province || '', city: r.city || '', sources: [] };
        byKey.set(key, m);
      } else {
        for (const k of ['className', 'dorm', 'province', 'city']) if (!m[k] && r[({ className: 'cls' })[k] || k]) m[k] = r[({ className: 'cls' })[k] || k];
      }
      const src = `${r.file} 第 ${r.line} 行`;
      if (!m.sources.includes(src)) m.sources.push(src);
    }
    out.matches = [...byKey.values()];
    out.count = out.matches.length;
    if (!out.count) out.hint = '花名册文件里没有匹配的同学';
    return out;
  } finally {
    try { db.close(); } catch { /* ignore */ }
  }
}

export { normHeader };
