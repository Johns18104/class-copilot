import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/** 建表 + 老库增量升级（磁盘库与演示用的内存库共用） */
function applySchema(db) {
  const schema = fs.readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');
  db.exec(schema);

  // 老库升级：M1 建的表没有 public_id 列，这里补上（新库在 schema 里已含）
  const hasPublicId = db.prepare("PRAGMA table_info(classes)").all().some((c) => c.name === 'public_id');
  if (!hasPublicId) db.exec("ALTER TABLE classes ADD COLUMN public_id TEXT NOT NULL DEFAULT ''");
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS uq_classes_public ON classes(public_id) WHERE public_id <> ''");

  // 老库升级：M3.5 通知任务增加 kind（remind/test）与 subject（邮件主题）
  const jobCols = db.prepare('PRAGMA table_info(notify_jobs)').all().map((c) => c.name);
  if (!jobCols.includes('kind')) db.exec("ALTER TABLE notify_jobs ADD COLUMN kind TEXT NOT NULL DEFAULT 'remind'");
  if (!jobCols.includes('subject')) db.exec("ALTER TABLE notify_jobs ADD COLUMN subject TEXT NOT NULL DEFAULT ''");

  // 老库升级（0.12.0）：多班级成员表 / 会话当前班级 / 首次登录强制改密 / 班级归档
  const classCols = db.prepare('PRAGMA table_info(classes)').all().map((c) => c.name);
  if (!classCols.includes('archived_at')) db.exec('ALTER TABLE classes ADD COLUMN archived_at TEXT');
  const userCols = db.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
  if (!userCols.includes('must_change_password')) db.exec('ALTER TABLE users ADD COLUMN must_change_password INTEGER NOT NULL DEFAULT 0');
  const sessCols = db.prepare('PRAGMA table_info(sessions)').all().map((c) => c.name);
  if (!sessCols.includes('class_id')) db.exec('ALTER TABLE sessions ADD COLUMN class_id INTEGER');
  // 老库回填：每个已有账号在其默认班级里获得成员身份（超管仍是 owner，其余按普通管理员）
  db.exec(`INSERT OR IGNORE INTO class_members (user_id, class_id, role, permissions, created_at)
    SELECT id, class_id, CASE WHEN role = 'owner' THEN 'owner' ELSE 'admin' END, '{}', COALESCE(created_at, '')
    FROM users`);
}

/**
 * 打开（并按需初始化）SQLite 数据库。
 * 零第三方依赖：使用 Node 22+ 内置的 node:sqlite。
 */
export function openDb(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const file = path.join(dataDir, 'class-copilot.db');
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 3000;');
  applySchema(db);
  return db;
}

/**
 * 演示模式（?demo=1）专用的进程内内存数据库：
 * 不落盘、不读也不写真实数据库（DATA_DIR/class-copilot.db），进程退出即消失。
 */
export function openMemoryDb() {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  applySchema(db);
  return db;
}
