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
  archived_at TEXT,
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
  must_change_password INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL,
  last_login_at TEXT
);

CREATE TABLE IF NOT EXISTS sessions (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  class_id   INTEGER,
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

-- 邮件通知（M4.2）：SMTP 发件账号（密码只存本机数据库，接口不回传明文；多账号按 sort_no 轮发）
CREATE TABLE IF NOT EXISTS mail_accounts (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  class_id   INTEGER NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
  label      TEXT NOT NULL DEFAULT '',
  host       TEXT NOT NULL,
  port       INTEGER NOT NULL DEFAULT 465,
  secure     INTEGER NOT NULL DEFAULT 1,           -- 1 = 465 隐式 TLS；0 = 587 STARTTLS
  username   TEXT NOT NULL,
  password   TEXT NOT NULL,
  from_name  TEXT NOT NULL DEFAULT '',
  enabled    INTEGER NOT NULL DEFAULT 1,
  sort_no    INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_mail_accounts_class ON mail_accounts(class_id, sort_no, id);

-- 邮件发送批次：kind = notice（普通通知）| confirm（信息确认首发 / 补发）| remind（提醒未提交）
-- channel = smtp（直连 SMTP）| workbuddy（WorkBuddy AI 邮箱，outbox 逐人执行）
CREATE TABLE IF NOT EXISTS mail_sends (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  class_id    INTEGER NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL DEFAULT 'notice',
  channel     TEXT NOT NULL DEFAULT 'smtp',
  subject     TEXT NOT NULL DEFAULT '',
  body        TEXT NOT NULL DEFAULT '',            -- 正文留档（纯文本，≤5000 字；确认任务存说明）
  campaign_id INTEGER,
  job_id      INTEGER,                             -- workbuddy 通道对应的 notify_jobs.id
  base_url    TEXT NOT NULL DEFAULT '',            -- 生成确认链接用的服务地址
  total       INTEGER NOT NULL DEFAULT 0,
  sent        INTEGER NOT NULL DEFAULT 0,
  failed      INTEGER NOT NULL DEFAULT 0,
  skipped     INTEGER NOT NULL DEFAULT 0,
  status      TEXT NOT NULL DEFAULT 'queued',      -- queued | running | done | partial | failed | cancelled
  error       TEXT NOT NULL DEFAULT '',
  created_by  INTEGER,
  created_by_name TEXT NOT NULL DEFAULT '',
  created_at  TEXT NOT NULL,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_mail_sends_class ON mail_sends(class_id, id);

-- 每个收件人的发送结果：status = pending | ok | failed | skipped
CREATE TABLE IF NOT EXISTS mail_send_items (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  send_id    INTEGER NOT NULL REFERENCES mail_sends(id) ON DELETE CASCADE,
  roster_id  INTEGER,
  name       TEXT NOT NULL DEFAULT '',
  email      TEXT NOT NULL DEFAULT '',
  status     TEXT NOT NULL DEFAULT 'pending',
  via        TEXT NOT NULL DEFAULT '',             -- 实际发信账号（标签 / 账号）或 workbuddy
  resp       TEXT NOT NULL DEFAULT '',             -- SMTP 250 回执原文
  error      TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_mail_send_items_send ON mail_send_items(send_id, id);

-- 信息确认任务：标题、说明、截止时间、表头与每列防呆规则（JSON）
CREATE TABLE IF NOT EXISTS confirm_campaigns (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  class_id   INTEGER NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
  title      TEXT NOT NULL,
  intro      TEXT NOT NULL DEFAULT '',
  deadline   TEXT NOT NULL DEFAULT '',
  headers    TEXT NOT NULL DEFAULT '[]',
  fields     TEXT NOT NULL DEFAULT 'null',
  created_by INTEGER,
  created_by_name TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_confirm_campaigns_class ON confirm_campaigns(class_id, id);

-- 每位收件人：原始那一行 + 唯一 token（确认链接的凭据）
CREATE TABLE IF NOT EXISTS confirm_recipients (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  campaign_id  INTEGER NOT NULL REFERENCES confirm_campaigns(id) ON DELETE CASCADE,
  send_id      INTEGER,
  roster_id    INTEGER,
  name         TEXT NOT NULL DEFAULT '',
  student_no   TEXT NOT NULL DEFAULT '',
  email        TEXT NOT NULL DEFAULT '',
  orig_row     TEXT NOT NULL DEFAULT '[]',
  token        TEXT NOT NULL UNIQUE,
  created_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_confirm_recipients_camp ON confirm_recipients(campaign_id, id);

-- 同学提交的反馈：choice = ok（未改动，已确认）| change（改动过，需修改）；可重复提交覆盖
CREATE TABLE IF NOT EXISTS confirm_responses (
  recipient_id INTEGER PRIMARY KEY REFERENCES confirm_recipients(id) ON DELETE CASCADE,
  choice       TEXT NOT NULL,
  comment      TEXT NOT NULL DEFAULT '',
  row          TEXT NOT NULL DEFAULT '[]',
  updated_at   TEXT NOT NULL
);

-- 匿名树洞：同学免登录匿名投递；不记录任何身份信息（姓名 / 学号 / IP / 设备都不落库）
CREATE TABLE IF NOT EXISTS treehole_posts (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  class_id   INTEGER NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
  content    TEXT NOT NULL,
  status     TEXT NOT NULL DEFAULT 'unread',      -- unread（未读）| read（已读）| done（已处理）
  note       TEXT NOT NULL DEFAULT '',            -- 班长内部备注，仅管理员可见
  share      INTEGER NOT NULL DEFAULT 0,          -- 1 = 同学勾选了「同时展示到班级墙」
  nick       TEXT NOT NULL DEFAULT '',            -- 上墙时的随机水果昵称（无身份信息）
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_treehole_posts_class ON treehole_posts(class_id, id);

-- 名单核查（M4.4）：多任务制核对；名单、已核对、重名待确认、名单外、录入记录存 JSON 快照（成员有唯一 id）
CREATE TABLE IF NOT EXISTS namecheck_tasks (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  class_id      INTEGER NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
  title         TEXT NOT NULL,
  roster        TEXT NOT NULL DEFAULT '[]',   -- [{id,name,sid}] 本任务名单快照（可替换 / 重置）
  checked       TEXT NOT NULL DEFAULT '[]',   -- 已核对人员 id
  dup_pending   TEXT NOT NULL DEFAULT '[]',   -- 重名待人工确认的姓名
  extras        TEXT NOT NULL DEFAULT '[]',   -- 名单外识别到的名字
  batches       TEXT NOT NULL DEFAULT '[]',   -- 录入记录 [{time,source,added,dup}]（最多保留 30 条）
  closed_at     TEXT,                         -- 非空 = 已关闭
  auto_closed   INTEGER NOT NULL DEFAULT 0,   -- 1 = 全员核对完成自动关闭
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_namecheck_tasks_class ON namecheck_tasks(class_id, id);

-- 名单核查识图 API 设置：每班一份（OpenAI 兼容 /chat/completions 视觉模型）；api_key 只存本机、接口不回传
CREATE TABLE IF NOT EXISTS namecheck_ai (
  class_id   INTEGER PRIMARY KEY REFERENCES classes(id) ON DELETE CASCADE,
  base_url   TEXT NOT NULL DEFAULT '',
  model      TEXT NOT NULL DEFAULT '',
  api_key    TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL
);

-- 智能体草稿（MCP 不直接写业务数据，只能写草稿，由真人在网页确认后执行）
CREATE TABLE IF NOT EXISTS agent_drafts (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  class_id      INTEGER NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
  kind          TEXT NOT NULL,              -- collect_task | material_task | mail_notice | treehole_note | namecheck_batch | roster_import
  payload       TEXT NOT NULL DEFAULT '{}',
  summary       TEXT NOT NULL DEFAULT '',
  status        TEXT NOT NULL DEFAULT 'pending',  -- pending（待提交人确认）| submitted（待超管审批）| confirmed | rejected | dismissed
  created_by    INTEGER,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  submitted_by  INTEGER,
  submitted_at  TEXT,
  approved_by   INTEGER,
  approved_at   TEXT,
  confirmed_at  TEXT
);
CREATE INDEX IF NOT EXISTS idx_agent_drafts_class_status ON agent_drafts(class_id, status);

-- 名单扩展字段定义（固定四列姓名/学号/邮箱/手机仍在 roster；其余字段在这里定义，值存 roster_profile）
CREATE TABLE IF NOT EXISTS roster_fields (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  class_id   INTEGER NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
  key        TEXT NOT NULL,
  label      TEXT NOT NULL,
  type       TEXT NOT NULL DEFAULT 'text',      -- text | select | multi
  options    TEXT NOT NULL DEFAULT '[]',
  sort       INTEGER NOT NULL DEFAULT 0,
  enabled    INTEGER NOT NULL DEFAULT 1,
  builtin    INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  UNIQUE(class_id, key)
);
CREATE INDEX IF NOT EXISTS idx_roster_fields_class ON roster_fields(class_id, sort, id);

-- 同学扩展字段值（roster_id + field_key 一条；空值不存）
CREATE TABLE IF NOT EXISTS roster_profile (
  class_id  INTEGER NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
  roster_id INTEGER NOT NULL REFERENCES roster(id) ON DELETE CASCADE,
  field_key TEXT NOT NULL,
  value     TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (roster_id, field_key)
);
CREATE INDEX IF NOT EXISTS idx_roster_profile_class ON roster_profile(class_id, field_key);

-- 表格导入记录与撤销快照（before/after 只含变更行，可一键撤销最近一次导入）
CREATE TABLE IF NOT EXISTS roster_imports (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  class_id        INTEGER NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
  mode            TEXT NOT NULL,                -- incremental | overwrite
  counts          TEXT NOT NULL DEFAULT '{}',
  snapshot        TEXT NOT NULL DEFAULT '{}',
  created_by      INTEGER,
  created_by_name TEXT,
  created_at      TEXT NOT NULL,
  undone_at       TEXT
);
CREATE INDEX IF NOT EXISTS idx_roster_imports_class ON roster_imports(class_id, id);

-- 班级成员与角色（一个账号可管理多个班）：owner 超管（班长/辅导员），admin 普通管理员（班委）
CREATE TABLE IF NOT EXISTS class_members (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  class_id    INTEGER NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
  role        TEXT NOT NULL DEFAULT 'admin',     -- owner | admin
  permissions TEXT NOT NULL DEFAULT '{}',        -- 普通管理员逐项开关（JSON）；超管恒为全部权限
  created_at  TEXT NOT NULL,
  UNIQUE(user_id, class_id)
);
CREATE INDEX IF NOT EXISTS idx_class_members_class ON class_members(class_id);
CREATE INDEX IF NOT EXISTS idx_class_members_user ON class_members(user_id);

-- 云端发布同意记录（0.13.0）：每次同意一条；撤回填 revoked_at；发布脚本要求存在未撤回且范围版本一致的记录
CREATE TABLE IF NOT EXISTS cloud_consents (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  class_id         INTEGER NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
  scope_version    TEXT NOT NULL,
  checks           TEXT NOT NULL DEFAULT '{}',
  accepted_by      INTEGER,
  accepted_by_name TEXT NOT NULL DEFAULT '',
  accepted_at      TEXT NOT NULL,
  revoked_at       TEXT
);
CREATE INDEX IF NOT EXISTS idx_cloud_consents_class ON cloud_consents(class_id, id);
