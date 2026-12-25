PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS classes (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT NOT NULL,
  school     TEXT NOT NULL DEFAULT '',
  college    TEXT NOT NULL DEFAULT '',
  grade      TEXT NOT NULL DEFAULT '',
  term       TEXT NOT NULL DEFAULT '',
  public_id  TEXT NOT NULL DEFAULT '',
  settings   TEXT NOT NULL DEFAULT '{}',
  is_demo    INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  class_id      INTEGER NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
  username      TEXT NOT NULL UNIQUE,
  display_name  TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role          TEXT NOT NULL DEFAULT 'admin',
  disabled      INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL,
  last_login_at TEXT
);

CREATE TABLE IF NOT EXISTS sessions (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  ip         TEXT,
  user_agent TEXT
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

CREATE TABLE IF NOT EXISTS audit_log (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  class_id   INTEGER,
  actor_id   INTEGER,
  actor_name TEXT,
  action     TEXT NOT NULL,
  detail     TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_class ON audit_log(class_id, id);

CREATE TABLE IF NOT EXISTS roster (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  class_id   INTEGER NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
  student_no TEXT NOT NULL DEFAULT '',
  name       TEXT NOT NULL,
  email      TEXT NOT NULL DEFAULT '',
  phone      TEXT NOT NULL DEFAULT '',
  active     INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_roster ON roster(class_id, name, student_no);

-- 文档在线收集：任务、应交所覆盖的同学、已上传文件
CREATE TABLE IF NOT EXISTS collect_tasks (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  class_id    INTEGER NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
  title       TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  deadline    TEXT,
  allow_types TEXT NOT NULL DEFAULT 'doc,sheet,image',
  max_mb      INTEGER NOT NULL DEFAULT 20,
  status      TEXT NOT NULL DEFAULT 'open',
  pinned      INTEGER NOT NULL DEFAULT 0,
  created_by  INTEGER,
  created_at  TEXT NOT NULL,
  closed_at   TEXT
);
CREATE INDEX IF NOT EXISTS idx_collect_tasks_class ON collect_tasks(class_id, status);

CREATE TABLE IF NOT EXISTS collect_task_targets (
  task_id   INTEGER NOT NULL REFERENCES collect_tasks(id) ON DELETE CASCADE,
  roster_id INTEGER NOT NULL REFERENCES roster(id) ON DELETE CASCADE,
  PRIMARY KEY (task_id, roster_id)
);

CREATE TABLE IF NOT EXISTS collect_files (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id       INTEGER NOT NULL REFERENCES collect_tasks(id) ON DELETE CASCADE,
  class_id      INTEGER NOT NULL,
  roster_id     INTEGER NOT NULL,
  original_name TEXT NOT NULL,
  stored_name   TEXT NOT NULL,
  ext           TEXT NOT NULL,
  mime          TEXT NOT NULL DEFAULT '',
  size          INTEGER NOT NULL,
  sha256        TEXT NOT NULL,
  active        INTEGER NOT NULL DEFAULT 1,
  created_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_collect_files_task ON collect_files(task_id, active);
CREATE INDEX IF NOT EXISTS idx_collect_files_roster ON collect_files(roster_id, active);

-- 通知任务（outbox）：页面确认后生成，交给本机 WorkBuddy（微信 / AI 邮箱）执行并写回回执
CREATE TABLE IF NOT EXISTS notify_jobs (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  class_id        INTEGER NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
  task_id         INTEGER,
  channel         TEXT NOT NULL DEFAULT 'wechat',  -- wechat | email
  kind            TEXT NOT NULL DEFAULT 'remind',   -- remind（未交提醒）| test（测试邮件）
  subject         TEXT NOT NULL DEFAULT '',          -- 邮件主题（邮箱通道用）
  status          TEXT NOT NULL DEFAULT 'queued',   -- queued | sent | partial | failed | cancelled
  token           TEXT NOT NULL UNIQUE,
  base_url        TEXT NOT NULL DEFAULT '',
  group_name      TEXT NOT NULL DEFAULT '',
  message         TEXT NOT NULL DEFAULT '',
  targets         TEXT NOT NULL DEFAULT '[]',
  created_by      INTEGER,
  created_by_name TEXT NOT NULL DEFAULT '',
  created_at      TEXT NOT NULL,
  confirmed_at    TEXT,
  executed_at     TEXT,
  receipt         TEXT NOT NULL DEFAULT '',
  attempts        INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_notify_class ON notify_jobs(class_id, id);
CREATE INDEX IF NOT EXISTS idx_notify_task ON notify_jobs(task_id, id);

-- 纸质材料收发统计：收集 / 发放 / 其他 三种任务（不传文件，只用状态点选）
CREATE TABLE IF NOT EXISTS material_tasks (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  class_id      INTEGER NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
  type          TEXT NOT NULL DEFAULT 'collect',   -- collect（收集）| distribute（发放）| other（其他）
  title         TEXT NOT NULL,
  notice        TEXT NOT NULL DEFAULT '',          -- 说明 / 通知文字
  deadline      TEXT NOT NULL DEFAULT '',          -- 截止时间（自由文本）
  state         TEXT NOT NULL DEFAULT 'open',      -- open | closed
  pinned_at     TEXT,                              -- 置顶时间（NULL = 未置顶）
  auto_close_at TEXT,                              -- 到时自动关闭（NULL = 手动关闭）
  created_at    TEXT NOT NULL,
  closed_at     TEXT
);
CREATE INDEX IF NOT EXISTS idx_material_tasks_class ON material_tasks(class_id, state);

-- 状态挂在每个任务上，各自一套：名称 + 颜色 + 是否计入「已交/已发」+ 是否内置
CREATE TABLE IF NOT EXISTS material_statuses (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id    INTEGER NOT NULL REFERENCES material_tasks(id) ON DELETE CASCADE,
  status_key TEXT NOT NULL,
  label      TEXT NOT NULL,
  color      TEXT NOT NULL DEFAULT 'slate',
  is_done    INTEGER NOT NULL DEFAULT 0,           -- 是否计入进度（其他类型恒为 0）
  builtin    INTEGER NOT NULL DEFAULT 0,           -- 默认状态：不可改名、不可改色、不可删
  sort_no    INTEGER NOT NULL DEFAULT 0,
  UNIQUE (task_id, status_key)
);
CREATE INDEX IF NOT EXISTS idx_material_statuses_task ON material_statuses(task_id, sort_no, id);

-- 按任务名单：新建任务时从全班名单复制一份，只影响这个任务
CREATE TABLE IF NOT EXISTS material_task_roster (
  task_id   INTEGER NOT NULL REFERENCES material_tasks(id) ON DELETE CASCADE,
  roster_id INTEGER NOT NULL REFERENCES roster(id) ON DELETE CASCADE,
  sort_no   INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (task_id, roster_id)
);

-- 点选记录：没有记录 = 未点选（收集/发放按默认状态算，其他显示「未标记」）
CREATE TABLE IF NOT EXISTS material_marks (
  task_id    INTEGER NOT NULL REFERENCES material_tasks(id) ON DELETE CASCADE,
  roster_id  INTEGER NOT NULL REFERENCES roster(id) ON DELETE CASCADE,
  status_id  INTEGER NOT NULL REFERENCES material_statuses(id) ON DELETE CASCADE,
  operator   TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL,
  PRIMARY KEY (task_id, roster_id)
);
CREATE INDEX IF NOT EXISTS idx_material_marks_status ON material_marks(task_id, status_id);
