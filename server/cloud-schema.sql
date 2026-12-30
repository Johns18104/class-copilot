-- 云端轻量版专用表结构（0.13.0）：只有 L1 / L2 数据。
-- 这里物理上不存在：邮箱、手机、原始文件与文件名、信息确认、邮件明细、树洞原文/备注、核查截图与批次日志、SMTP/密钥、审计日志。修改需同步 scripts/make-cloud-bundle.mjs 的白名单导出与敏感词扫描。
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS classes (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  school TEXT NOT NULL DEFAULT '',
  college TEXT NOT NULL DEFAULT '',
  grade TEXT NOT NULL DEFAULT '',
  term TEXT NOT NULL DEFAULT '',
  public_id TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'admin',
  disabled INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS user_classes (
  user_id INTEGER NOT NULL,
  class_id INTEGER NOT NULL,
  role TEXT NOT NULL DEFAULT 'admin',
  PRIMARY KEY (user_id, class_id)
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  class_id INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS roster (
  id INTEGER PRIMARY KEY,
  class_id INTEGER NOT NULL,
  student_no TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL,
  dorm TEXT NOT NULL DEFAULT '',
  province TEXT NOT NULL DEFAULT '',
  city TEXT NOT NULL DEFAULT '',
  direction TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_roster_class ON roster(class_id);

CREATE TABLE IF NOT EXISTS material_tasks (
  id INTEGER PRIMARY KEY,
  class_id INTEGER NOT NULL,
  type TEXT NOT NULL DEFAULT 'collect',
  title TEXT NOT NULL,
  notice TEXT NOT NULL DEFAULT '',
  deadline TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL DEFAULT 'open',
  pinned_at TEXT,
  auto_close_at TEXT
);

CREATE TABLE IF NOT EXISTS material_statuses (
  id INTEGER PRIMARY KEY,
  task_id INTEGER NOT NULL,
  status_key TEXT NOT NULL,
  label TEXT NOT NULL,
  color TEXT NOT NULL DEFAULT 'slate',
  is_done INTEGER NOT NULL DEFAULT 0,
  builtin INTEGER NOT NULL DEFAULT 0,
  sort_no INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS material_task_roster (
  task_id INTEGER NOT NULL,
  roster_id INTEGER NOT NULL,
  sort_no INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (task_id, roster_id)
);

CREATE TABLE IF NOT EXISTS material_marks (
  task_id INTEGER NOT NULL,
  roster_id INTEGER NOT NULL,
  status_id INTEGER NOT NULL,
  operator TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL,
  PRIMARY KEY (task_id, roster_id)
);

CREATE TABLE IF NOT EXISTS collect_tasks (
  id INTEGER PRIMARY KEY,
  class_id INTEGER NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  deadline TEXT,
  status TEXT NOT NULL DEFAULT 'open',
  pinned INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS collect_progress (
  task_id INTEGER NOT NULL,
  roster_id INTEGER NOT NULL,
  submitted INTEGER NOT NULL DEFAULT 0,
  submitted_at TEXT,
  PRIMARY KEY (task_id, roster_id)
);

CREATE TABLE IF NOT EXISTS namecheck_tasks (
  id INTEGER PRIMARY KEY,
  class_id INTEGER NOT NULL,
  title TEXT NOT NULL,
  roster_json TEXT NOT NULL DEFAULT '[]',
  checked_json TEXT NOT NULL DEFAULT '[]',
  dup_pending_json TEXT NOT NULL DEFAULT '[]',
  extras_json TEXT NOT NULL DEFAULT '[]',
  closed_at TEXT,
  auto_closed INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS treehole_wall (
  id INTEGER PRIMARY KEY,
  class_id INTEGER NOT NULL,
  content TEXT NOT NULL,
  nick TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS cloud_outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  class_id INTEGER NOT NULL,
  kind TEXT NOT NULL,
  payload TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
