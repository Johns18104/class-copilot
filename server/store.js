/**
 * 数据访问层（Repository）。
 * 数据目前存在 SQLite（DATA_DIR/class-copilot.db）；上传文件走 server/storage.js 的存储适配器
 * （默认本地磁盘，可切 S3 兼容对象存储）。路由层只依赖这些方法，不直接写 SQL。
 */
import crypto from 'node:crypto';
import { newPublicId } from './security.js';
import { materialDefaultStatuses, materialDefaultKey } from './material.js';
import { BUILTIN_FIELDS } from './roster-meta.js';

export function createStore(db) {
  const now = () => new Date().toISOString();

  function uniquePublicId() {
    for (let i = 0; i < 8; i++) {
      const id = newPublicId(12);
      const hit = db.prepare("SELECT 1 AS x FROM classes WHERE public_id = ?").get(id);
      if (!hit) return id;
    }
    throw new Error('无法生成唯一的班级公开编号');
  }

  const store = {
    now,
    raw: db,

    /** 健康检查用：数据库能否正常查询 */
    ping() {
      const row = db.prepare('SELECT 1 AS ok').get();
      return !!(row && row.ok === 1);
    },

    tx(fn) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const result = fn();
        db.exec('COMMIT');
        return result;
      } catch (err) {
        try { db.exec('ROLLBACK'); } catch { /* ignore */ }
        throw err;
      }
    },

    /* ---------------- 班级 ---------------- */
    classCount() {
      return Number(db.prepare('SELECT COUNT(*) AS c FROM classes').get().c);
    },
    listClasses() {
      return db.prepare('SELECT id, name, school, college, grade, term FROM classes ORDER BY id').all();
    },
    getClassOwner(classId) {
      return db.prepare(`
        SELECT u.id, u.username, u.display_name AS displayName
        FROM class_members m JOIN users u ON u.id = m.user_id
        WHERE m.class_id = ? AND m.role = 'owner' AND u.disabled = 0
        ORDER BY m.id LIMIT 1
      `).get(classId) || null;
    },
    getClass(id) {
      return db.prepare('SELECT id, name, school, college, grade, term, public_id, settings, is_demo, archived_at, created_at FROM classes WHERE id = ?').get(id);
    },
    getClassByPublicId(publicId) {
      return db.prepare('SELECT id, name, school, college, grade, term, public_id, settings, archived_at, created_at FROM classes WHERE public_id = ?').get(String(publicId || '')) || null;
    },
    /** 班级通知等设置（存 classes.settings JSON） */
    getClassSettings(classId) {
      const row = db.prepare('SELECT settings FROM classes WHERE id = ?').get(classId);
      const defaults = { wechatGroup: '', notifyEmail: '' };
      if (!row) return defaults;
      try {
        const obj = JSON.parse(row.settings || '{}');
        return {
          wechatGroup: typeof obj.wechatGroup === 'string' ? obj.wechatGroup : '',
          notifyEmail: typeof obj.notifyEmail === 'string' ? obj.notifyEmail : '',
        };
      } catch {
        return defaults;
      }
    },
    updateClassSettings(classId, patch) {
      const merged = { ...store.getClassSettings(classId), ...patch };
      db.prepare('UPDATE classes SET settings = ? WHERE id = ?').run(JSON.stringify(merged), classId);
      return merged;
    },
    updateClass(classId, patch = {}) {
      const cur = db.prepare('SELECT id, name, school, college, grade, term, archived_at FROM classes WHERE id = ?').get(classId);
      if (!cur) return null;
      const next = {
        name: patch.name !== undefined ? String(patch.name) : cur.name,
        school: patch.school !== undefined ? String(patch.school) : cur.school,
        college: patch.college !== undefined ? String(patch.college) : cur.college,
        grade: patch.grade !== undefined ? String(patch.grade) : cur.grade,
        term: patch.term !== undefined ? String(patch.term) : cur.term,
        archived_at: patch.archived_at !== undefined ? (patch.archived_at || null) : cur.archived_at,
      };
      db.prepare('UPDATE classes SET name = ?, school = ?, college = ?, grade = ?, term = ?, archived_at = ? WHERE id = ?')
        .run(next.name, next.school, next.college, next.grade, next.term, next.archived_at, classId);
      return db.prepare('SELECT id, name, school, college, grade, term, public_id, settings, is_demo, archived_at, created_at FROM classes WHERE id = ?').get(classId);
    },
    deleteClassCascadeCheck(classId) {
      return Number(db.prepare('SELECT COUNT(*) AS c FROM class_members WHERE class_id = ?').get(classId).c);
    },
    createClass({ name, school = '', college = '', grade = '', term = '', isDemo = 0 }) {
      const r = db.prepare(
        'INSERT INTO classes (name, school, college, grade, term, public_id, is_demo, created_at) VALUES (?,?,?,?,?,?,?,?)'
      ).run(name, school, college, grade, term, uniquePublicId(), isDemo ? 1 : 0, now());
      return Number(r.lastInsertRowid);
    },
    /** 老版本建的班级没有公开编号，启动时补上 */
    backfillClassPublicIds() {
      const rows = db.prepare("SELECT id FROM classes WHERE public_id = '' OR public_id IS NULL").all();
      const upd = db.prepare('UPDATE classes SET public_id = ? WHERE id = ?');
      for (const r of rows) upd.run(uniquePublicId(), r.id);
      return rows.length;
    },
    /** 同学免登录 cookie 的签名密钥（首次自动生成并持久化） */
    getAppSecret() {
      const row = db.prepare("SELECT value FROM meta WHERE key = 'app_secret'").get();
      if (row) return row.value;
      const value = crypto.randomBytes(32).toString('hex');
      db.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('app_secret', ?)").run(value);
      return db.prepare("SELECT value FROM meta WHERE key = 'app_secret'").get().value;
    },

    /* ---------------- 管理员账号 ---------------- */
    createUser({ classId, username, displayName, passwordHash, role = 'owner', mustChangePassword = false }) {
      const r = db.prepare(
        'INSERT INTO users (class_id, username, display_name, password_hash, role, must_change_password, created_at) VALUES (?,?,?,?,?,?,?)'
      ).run(classId, username, displayName, passwordHash, role, mustChangePassword ? 1 : 0, now());
      const id = Number(r.lastInsertRowid);
      // 同时在默认班里建立成员关系（老库由 db.js 启动时回填）
      db.prepare('INSERT OR IGNORE INTO class_members (user_id, class_id, role, permissions, created_at) VALUES (?,?,?,?,?)')
        .run(id, classId, role === 'owner' ? 'owner' : 'admin', '{}', now());
      return id;
    },
    findUserByUsername(username) {
      return db.prepare('SELECT * FROM users WHERE username = ?').get(username) || null;
    },
    findUserById(id) {
      return db.prepare('SELECT * FROM users WHERE id = ?').get(id) || null;
    },
    updateUser(userId, patch = {}) {
      const cur = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
      if (!cur) return null;
      const next = {
        username: patch.username !== undefined ? String(patch.username) : cur.username,
        display_name: patch.display_name !== undefined ? String(patch.display_name) : cur.display_name,
        disabled: patch.disabled !== undefined ? (patch.disabled ? 1 : 0) : cur.disabled,
        role: patch.role !== undefined ? String(patch.role) : cur.role,
        class_id: patch.class_id !== undefined ? Number(patch.class_id) : cur.class_id,
        must_change_password: patch.must_change_password !== undefined ? (patch.must_change_password ? 1 : 0) : cur.must_change_password,
      };
      db.prepare('UPDATE users SET username = ?, display_name = ?, disabled = ?, role = ?, class_id = ?, must_change_password = ? WHERE id = ?')
        .run(next.username, next.display_name, next.disabled, next.role, next.class_id, next.must_change_password, userId);
      return db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
    },
    deleteUser(userId) {
      db.prepare('DELETE FROM users WHERE id = ?').run(userId);
    },
    countUsers(classId) {
      return Number(db.prepare('SELECT COUNT(DISTINCT user_id) AS c FROM class_members WHERE class_id = ?').get(classId).c);
    },
    touchLogin(userId) {
      db.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').run(now(), userId);
    },
    updatePassword(userId, passwordHash) {
      db.prepare('UPDATE users SET password_hash = ?, must_change_password = 0 WHERE id = ?').run(passwordHash, userId);
    },

    /* ---------------- 班级成员（多班级 + 两级角色） ---------------- */
    listMembershipsForUser(userId) {
      const rows = db.prepare(`
        SELECT m.class_id AS classId, m.role, m.permissions, m.created_at AS joinedAt,
               c.id, c.name, c.school, c.college, c.grade, c.term, c.public_id, c.archived_at, c.is_demo, c.created_at
        FROM class_members m JOIN classes c ON c.id = m.class_id
        WHERE m.user_id = ? ORDER BY c.id
      `).all(userId);
      let out = rows.map((r) => ({
        classId: r.classId, role: r.role, permissions: r.permissions, joinedAt: r.joinedAt,
        cls: {
          id: r.id, name: r.name, school: r.school, college: r.college, grade: r.grade, term: r.term,
          public_id: r.public_id, archived_at: r.archived_at, is_demo: r.is_demo, created_at: r.created_at,
        },
      }));
      if (!out.length) {
        // 兜底：老库 / 测试里直接写入 users 表、还没有成员记录的账号，按其默认班与 users.role 补一条
        const u = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
        if (u) {
          const c = db.prepare('SELECT id, name, school, college, grade, term, public_id, archived_at, is_demo, created_at FROM classes WHERE id = ?').get(u.class_id);
          if (c) out = [{ classId: c.id, role: u.role === 'owner' ? 'owner' : 'admin', permissions: '{}', joinedAt: u.created_at, cls: c }];
        }
      }
      return out;
    },
    getMembership(userId, classId) {
      const r = db.prepare('SELECT user_id AS userId, class_id AS classId, role, permissions, created_at FROM class_members WHERE user_id = ? AND class_id = ?').get(userId, classId);
      if (r) return r;
      const u = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
      if (u && Number(u.class_id) === Number(classId)) return { userId: u.id, classId: u.class_id, role: u.role === 'owner' ? 'owner' : 'admin', permissions: '{}', created_at: u.created_at };
      return null;
    },
    upsertMembership(userId, classId, { role = 'admin', permissions = {} } = {}) {
      const permJson = typeof permissions === 'string' ? permissions : JSON.stringify(permissions || {});
      const existing = db.prepare('SELECT id FROM class_members WHERE user_id = ? AND class_id = ?').get(userId, classId);
      if (existing) {
        db.prepare('UPDATE class_members SET role = ?, permissions = ? WHERE id = ?').run(role === 'owner' ? 'owner' : 'admin', permJson, existing.id);
      } else {
        db.prepare('INSERT INTO class_members (user_id, class_id, role, permissions, created_at) VALUES (?,?,?,?,?)')
          .run(userId, classId, role === 'owner' ? 'owner' : 'admin', permJson, now());
      }
      return this.getMembership(userId, classId);
    },
    deleteMembership(userId, classId) {
      db.prepare('DELETE FROM class_members WHERE user_id = ? AND class_id = ?').run(userId, classId);
    },
    countClassOwners(classId) {
      return Number(db.prepare("SELECT COUNT(*) AS c FROM class_members WHERE class_id = ? AND role = 'owner'").get(classId).c);
    },
    listClassMembers(classId) {
      return db.prepare(`
        SELECT u.id AS userId, u.username, u.display_name AS displayName, u.role AS userRole,
               u.disabled, u.must_change_password AS mustChangePassword, u.last_login_at AS lastLoginAt,
               u.class_id AS defaultClassId, u.created_at AS createdAt,
               m.role, m.permissions, m.created_at AS joinedAt
        FROM class_members m JOIN users u ON u.id = m.user_id
        WHERE m.class_id = ? ORDER BY CASE m.role WHEN 'owner' THEN 0 ELSE 1 END, u.id
      `).all(classId);
    },
    membershipsOfUser(userId) {
      return db.prepare(`
        SELECT m.class_id AS classId, m.role, c.name, c.archived_at
        FROM class_members m JOIN classes c ON c.id = m.class_id
        WHERE m.user_id = ? ORDER BY c.id
      `).all(userId);
    },

    /* ---------------- 会话 ---------------- */
    createSession({ userId, classId = null, tokenHash, expiresAt, ip = '', ua = '' }) {
      db.prepare(
        'INSERT INTO sessions (user_id, class_id, token_hash, created_at, expires_at, ip, user_agent) VALUES (?,?,?,?,?,?,?)'
      ).run(userId, classId, tokenHash, now(), expiresAt, ip, String(ua || '').slice(0, 300));
    },
    findSession(tokenHash) {
      const row = db.prepare(`
        SELECT s.id AS session_id, s.expires_at, s.class_id AS session_class_id,
               u.id AS user_id, u.class_id, u.username, u.display_name, u.role, u.disabled,
               u.must_change_password
        FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.token_hash = ?
      `).get(tokenHash);
      if (!row) return null;
      if (row.expires_at <= now() || row.disabled) {
        db.prepare('DELETE FROM sessions WHERE id = ?').run(row.session_id);
        return null;
      }
      return row;
    },
    setSessionClass(tokenHash, classId) {
      db.prepare('UPDATE sessions SET class_id = ? WHERE token_hash = ?').run(classId, tokenHash);
    },
    deleteSessionByHash(tokenHash) {
      db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
    },
    deleteSessionsForUser(userId) {
      db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
    },
    purgeExpiredSessions() {
      db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(now());
    },

    /* ---------------- 名单 ---------------- */
    rosterCount(classId) {
      return Number(db.prepare('SELECT COUNT(*) AS c FROM roster WHERE class_id = ? AND active = 1').get(classId).c);
    },
    listRoster(classId) {
      return db.prepare(
        'SELECT id, student_no AS studentNo, name, email, phone FROM roster WHERE class_id = ? AND active = 1 ORDER BY id'
      ).all(classId);
    },
    importRoster(classId, rows) {
      const existing = db.prepare(
        'SELECT id, student_no, name, email, phone, active FROM roster WHERE class_id = ?'
      ).all(classId);
      const byNo = new Map();
      const byName = new Map();
      for (const r of existing) {
        if (r.student_no) byNo.set(r.student_no.toLowerCase(), r);
        if (!byName.has(r.name)) byName.set(r.name, []);
        byName.get(r.name).push(r);
      }

      const insert = db.prepare(
        'INSERT INTO roster (class_id, student_no, name, email, phone, created_at) VALUES (?,?,?,?,?,?)'
      );
      const enrich = db.prepare('UPDATE roster SET student_no = ?, email = ?, phone = ? WHERE id = ?');

      // 用新行补全旧记录里缺失的字段，不覆盖已有的值
      const merge = (cur, incoming) => {
        const email = cur.email || incoming.email || '';
        const phone = cur.phone || incoming.phone || '';
        let studentNo = cur.student_no || '';
        if (!studentNo && incoming.studentNo && !byNo.has(incoming.studentNo.toLowerCase())) {
          studentNo = incoming.studentNo;
        }
        if (studentNo !== cur.student_no || email !== cur.email || phone !== cur.phone) {
          enrich.run(studentNo, email, phone, cur.id);
          cur.student_no = studentNo;
          cur.email = email;
          cur.phone = phone;
          if (studentNo) byNo.set(studentNo.toLowerCase(), cur);
        }
      };

      let added = 0;
      let skipped = 0;
      for (const r of rows) {
        const noKey = r.studentNo ? r.studentNo.toLowerCase() : '';
        const byNoHit = noKey ? byNo.get(noKey) : null;
        if (byNoHit) {
          merge(byNoHit, r);
          skipped += 1;
          continue;
        }
        const sameName = byName.get(r.name) || [];
        if (sameName.length) {
          if (!r.studentNo) {
            merge(sameName[0], r);
            skipped += 1;
            continue;
          }
          // 同名且带了学号：优先补全「还没登记学号」的那条；否则视为同名的另一个人，正常新增
          const blank = sameName.find((x) => !x.student_no);
          if (blank) {
            merge(blank, r);
            skipped += 1;
            continue;
          }
        }
        const res = insert.run(classId, r.studentNo || '', r.name, r.email || '', r.phone || '', now());
        const cur = {
          id: Number(res.lastInsertRowid),
          student_no: r.studentNo || '',
          name: r.name,
          email: r.email || '',
          phone: r.phone || '',
          active: 1,
        };
        if (cur.student_no) byNo.set(cur.student_no.toLowerCase(), cur);
        if (!byName.has(cur.name)) byName.set(cur.name, []);
        byName.get(cur.name).push(cur);
        added += 1;
      }
      return { added, skipped };
    },

    getRosterMember(classId, rosterId) {
      return db.prepare(
        'SELECT id, student_no, name, email, phone FROM roster WHERE id = ? AND class_id = ? AND active = 1'
      ).get(rosterId, classId) || null;
    },

    /* ---------------- 名单扩展字段 / 档案 / 导入快照 ---------------- */
    ensureRosterFields(classId) {
      const n = Number(db.prepare('SELECT COUNT(*) AS c FROM roster_fields WHERE class_id = ?').get(classId).c);
      if (n > 0) return;
      const ins = db.prepare(
        'INSERT OR IGNORE INTO roster_fields (class_id, key, label, type, options, sort, enabled, builtin, created_at) VALUES (?,?,?,?,?,?,?,?,?)'
      );
      for (const f of BUILTIN_FIELDS) {
        ins.run(classId, f.key, f.label, f.type, JSON.stringify(f.options || []), f.sort, f.enabled ? 1 : 0, 1, now());
      }
    },
    listRosterFields(classId, { includeDisabled = true } = {}) {
      store.ensureRosterFields(classId);
      const rows = db.prepare('SELECT key, label, type, options, sort, enabled, builtin FROM roster_fields WHERE class_id = ? ORDER BY sort, id').all(classId);
      return rows
        .map((r) => {
          let options = [];
          try { options = JSON.parse(r.options || '[]'); } catch { options = []; }
          return { key: r.key, label: r.label, type: r.type, options: Array.isArray(options) ? options : [], sort: r.sort, enabled: !!r.enabled, builtin: !!r.builtin };
        })
        .filter((f) => includeDisabled || f.enabled);
    },
    upsertRosterField(classId, { key, label, type = 'text', options = [], enabled = true, sort = 500 }) {
      store.ensureRosterFields(classId);
      const ex = db.prepare('SELECT * FROM roster_fields WHERE class_id = ? AND key = ?').get(classId, key);
      if (ex) {
        db.prepare('UPDATE roster_fields SET label = ?, type = ?, options = ?, enabled = ?, sort = ? WHERE class_id = ? AND key = ?')
          .run(label, type, JSON.stringify(options), enabled ? 1 : 0, sort, classId, key);
        return { created: false };
      }
      db.prepare('INSERT INTO roster_fields (class_id, key, label, type, options, sort, enabled, builtin, created_at) VALUES (?,?,?,?,?,?,?,?,?)')
        .run(classId, key, label, type, JSON.stringify(options), sort, enabled ? 1 : 0, 0, now());
      return { created: true };
    },
    deleteRosterField(classId, key) {
      db.prepare('DELETE FROM roster_profile WHERE class_id = ? AND field_key = ?').run(classId, key);
      return Number(db.prepare('DELETE FROM roster_fields WHERE class_id = ? AND key = ?').run(classId, key).changes);
    },
    setRosterProfileValue(classId, rosterId, key, value) {
      const v = String(value ?? '').trim();
      if (!v) {
        db.prepare('DELETE FROM roster_profile WHERE roster_id = ? AND field_key = ?').run(rosterId, key);
        return;
      }
      db.prepare('INSERT INTO roster_profile (class_id, roster_id, field_key, value) VALUES (?,?,?,?) ON CONFLICT(roster_id, field_key) DO UPDATE SET value = excluded.value')
        .run(classId, rosterId, key, v);
    },
    /** 名单 + 扩展字段（含停用成员可选用）；fields 始终是 { key: value } 对象，空值不出现 */
    listRosterFull(classId, { includeInactive = false } = {}) {
      store.ensureRosterFields(classId);
      const rows = db.prepare(
        `SELECT id, student_no AS studentNo, name, email, phone, active, created_at AS createdAt FROM roster
         WHERE class_id = ?${includeInactive ? '' : ' AND active = 1'} ORDER BY id`
      ).all(classId);
      const prof = db.prepare('SELECT roster_id AS rosterId, field_key AS key, value FROM roster_profile WHERE class_id = ?').all(classId);
      const map = new Map(rows.map((r) => [r.id, {}]));
      for (const p of prof) { const f = map.get(p.rosterId); if (f) f[p.key] = p.value; }
      return rows.map((r) => ({ ...r, active: !!r.active, fields: map.get(r.id) || {} }));
    },
    createRosterMember(classId, { name, studentNo = '', email = '', phone = '', fields = {} }) {
      const res = db.prepare('INSERT INTO roster (class_id, student_no, name, email, phone, active, created_at) VALUES (?,?,?,?,?,1,?)')
        .run(classId, studentNo || '', name, email || '', phone || '', now());
      const id = Number(res.lastInsertRowid);
      for (const [k, v] of Object.entries(fields || {})) store.setRosterProfileValue(classId, id, k, v);
      return id;
    },
    updateRosterMember(classId, rosterId, patch = {}) {
      const cur = db.prepare('SELECT id, student_no, name, email, phone, active FROM roster WHERE id = ? AND class_id = ?').get(rosterId, classId);
      if (!cur) return null;
      const next = {
        name: patch.name !== undefined ? patch.name : cur.name,
        studentNo: patch.studentNo !== undefined ? patch.studentNo : cur.student_no,
        email: patch.email !== undefined ? patch.email : cur.email,
        phone: patch.phone !== undefined ? patch.phone : cur.phone,
      };
      db.prepare('UPDATE roster SET name = ?, student_no = ?, email = ?, phone = ? WHERE id = ? AND class_id = ?')
        .run(next.name, next.studentNo, next.email, next.phone, rosterId, classId);
      if (patch.fields && typeof patch.fields === 'object') {
        for (const [k, v] of Object.entries(patch.fields)) {
          if (typeof k === 'string' && /^[a-z][a-z0-9_]{1,30}$/.test(k)) store.setRosterProfileValue(classId, rosterId, k, v);
        }
      }
      return { id: rosterId, ...next };
    },
    setRosterActive(classId, rosterId, active) {
      return Number(db.prepare('UPDATE roster SET active = ? WHERE id = ? AND class_id = ?').run(active ? 1 : 0, rosterId, classId).changes);
    },
    /** 某位同学在各任务里的状态（同学卡片用）：未提交的收集任务、纸质材料各任务当前状态 */
    rosterTaskStatus(classId, rosterId) {
      const collect = db.prepare(
        `SELECT t.id, t.title, t.status FROM collect_tasks t
         JOIN collect_task_targets tt ON tt.task_id = t.id AND tt.roster_id = ?
         WHERE t.class_id = ? AND NOT EXISTS (SELECT 1 FROM collect_files f WHERE f.task_id = t.id AND f.roster_id = ? AND f.active = 1)
         ORDER BY t.id DESC`
      ).all(rosterId, classId, rosterId);
      const material = db.prepare(
        `SELECT t.id, t.title, t.type, t.state, s.label AS statusLabel, s.is_done AS isDone, s.color AS color
         FROM material_tasks t
         JOIN material_task_roster mtr ON mtr.task_id = t.id AND mtr.roster_id = ?
         LEFT JOIN material_marks m ON m.task_id = t.id AND m.roster_id = ?
         LEFT JOIN material_statuses s ON s.id = m.status_id
         WHERE t.class_id = ? ORDER BY t.id DESC`
      ).all(rosterId, rosterId, classId).map((r) => ({ ...r, isDone: r.isDone === null || r.isDone === undefined ? null : !!r.isDone }));
      return { collectMissing: collect.map((t) => ({ id: t.id, title: t.title })), material };
    },
    saveRosterImport({ classId, mode, counts, snapshot, actor }) {
      const res = db.prepare('INSERT INTO roster_imports (class_id, mode, counts, snapshot, created_by, created_by_name, created_at) VALUES (?,?,?,?,?,?,?)')
        .run(classId, mode, JSON.stringify(counts || {}), JSON.stringify(snapshot || {}), actor?.id ?? null, actor?.name ?? null, now());
      return Number(res.lastInsertRowid);
    },
    listRosterImports(classId, limit = 20) {
      return db.prepare('SELECT id, mode, counts, created_by_name AS actorName, created_at AS createdAt, undone_at AS undoneAt FROM roster_imports WHERE class_id = ? ORDER BY id DESC LIMIT ?')
        .all(classId, Number(limit))
        .map((r) => {
          let counts = {};
          try { counts = JSON.parse(r.counts || '{}'); } catch { counts = {}; }
          return { id: r.id, mode: r.mode, counts, actorName: r.actorName || '', createdAt: r.createdAt, undone: !!r.undoneAt };
        });
    },
    getRosterImport(classId, id) {
      const r = db.prepare('SELECT id, mode, counts, snapshot, created_by_name AS actorName, created_at AS createdAt, undone_at AS undoneAt FROM roster_imports WHERE id = ? AND class_id = ?').get(id, classId);
      if (!r) return null;
      let counts = {};
      let snapshot = {};
      try { counts = JSON.parse(r.counts || '{}'); } catch { counts = {}; }
      try { snapshot = JSON.parse(r.snapshot || '{}'); } catch { snapshot = {}; }
      return { ...r, counts, snapshot, undone: !!r.undoneAt };
    },
    markRosterImportUndone(classId, id) {
      db.prepare('UPDATE roster_imports SET undone_at = ? WHERE id = ? AND class_id = ?').run(now(), id, classId);
    },

    /* ---------------- 文档在线收集：任务 ---------------- */
    createCollectTask({ classId, title, description = '', deadline = null, allowTypes = 'doc,sheet,image', maxMb = 20, createdBy = null }) {
      return store.tx(() => {
        const r = db.prepare(
          `INSERT INTO collect_tasks (class_id, title, description, deadline, allow_types, max_mb, status, created_by, created_at)
           VALUES (?,?,?,?,?,?, 'open', ?, ?)`
        ).run(classId, title, description, deadline || null, allowTypes, maxMb, createdBy, now());
        const taskId = Number(r.lastInsertRowid);
        // 建任务时把当前在册名单快照成「应交名单」，之后名单增删不影响这个任务
        db.prepare(
          'INSERT OR IGNORE INTO collect_task_targets (task_id, roster_id) SELECT ?, id FROM roster WHERE class_id = ? AND active = 1'
        ).run(taskId, classId);
        return taskId;
      });
    },
    listCollectTasks(classId) {
      return db.prepare(`
        SELECT t.id, t.title, t.description, t.deadline, t.allow_types, t.max_mb, t.status, t.pinned, t.created_at, t.closed_at,
          (SELECT COUNT(*) FROM collect_task_targets tt WHERE tt.task_id = t.id) AS total,
          (SELECT COUNT(DISTINCT f.roster_id) FROM collect_files f WHERE f.task_id = t.id AND f.active = 1) AS submitted,
          (SELECT COUNT(*) FROM collect_files f WHERE f.task_id = t.id AND f.active = 1) AS file_count
        FROM collect_tasks t
        WHERE t.class_id = ?
        ORDER BY t.pinned DESC, CASE t.status WHEN 'open' THEN 0 ELSE 1 END, t.id DESC
      `).all(classId);
    },
    getCollectTask(classId, taskId) {
      return db.prepare(
        'SELECT id, class_id, title, description, deadline, allow_types, max_mb, status, pinned, created_at, closed_at FROM collect_tasks WHERE id = ? AND class_id = ?'
      ).get(taskId, classId) || null;
    },
    /** 任务的应交名单 + 已交文件（按人分组） */
    getCollectTaskDetail(classId, taskId) {
      const task = store.getCollectTask(classId, taskId);
      if (!task) return null;
      const targets = db.prepare(`
        SELECT r.id AS rosterId, r.name, r.student_no AS studentNo, r.email
        FROM collect_task_targets tt JOIN roster r ON r.id = tt.roster_id
        WHERE tt.task_id = ? ORDER BY r.id
      `).all(taskId);
      const files = db.prepare(`
        SELECT f.id, f.roster_id AS rosterId, f.original_name AS originalName, f.size, f.created_at AS createdAt
        FROM collect_files f WHERE f.task_id = ? AND f.active = 1 ORDER BY f.id
      `).all(taskId);
      const filesBy = new Map();
      for (const f of files) {
        if (!filesBy.has(f.rosterId)) filesBy.set(f.rosterId, []);
        filesBy.get(f.rosterId).push(f);
      }
      const submitted = [];
      const unsubmitted = [];
      for (const t of targets) {
        const fs = filesBy.get(t.rosterId) || [];
        const item = { rosterId: t.rosterId, name: t.name, studentNo: t.studentNo, email: t.email || '', files: fs };
        if (fs.length) submitted.push(item); else unsubmitted.push(item);
      }
      return { task, targets, submitted, unsubmitted, fileCount: files.length };
    },
    updateCollectTask(classId, taskId, fields) {
      const keys = Object.keys(fields);
      if (!keys.length) return 0;
      const sets = keys.map((k) => `${k} = ?`).join(', ');
      const r = db.prepare(`UPDATE collect_tasks SET ${sets} WHERE id = ? AND class_id = ?`)
        .run(...keys.map((k) => fields[k]), taskId, classId);
      return Number(r.changes);
    },
    /** 删除任务，返回它的文件记录（调用方负责删磁盘文件） */
    deleteCollectTask(classId, taskId) {
      const files = db.prepare('SELECT id, stored_name, ext FROM collect_files WHERE task_id = ? AND class_id = ?').all(taskId, classId);
      const r = db.prepare('DELETE FROM collect_tasks WHERE id = ? AND class_id = ?').run(taskId, classId);
      return Number(r.changes) ? files : null;
    },
    /** 同学视角：我能看到并提交的任务（含我自己已交的文件） */
    listCollectTasksForStudent(classId, rosterId) {
      const tasks = db.prepare(`
        SELECT t.id, t.title, t.description, t.deadline, t.allow_types, t.max_mb, t.status, t.pinned, t.created_at, t.closed_at
        FROM collect_tasks t
        JOIN collect_task_targets tt ON tt.task_id = t.id AND tt.roster_id = ?
        WHERE t.class_id = ?
        ORDER BY t.pinned DESC, CASE t.status WHEN 'open' THEN 0 ELSE 1 END, t.id DESC
      `).all(rosterId, classId);
      const files = db.prepare(
        'SELECT id, task_id AS taskId, original_name AS originalName, size, created_at AS createdAt FROM collect_files WHERE class_id = ? AND roster_id = ? AND active = 1 ORDER BY id'
      ).all(classId, rosterId);
      const byTask = new Map();
      for (const f of files) {
        if (!byTask.has(f.taskId)) byTask.set(f.taskId, []);
        byTask.get(f.taskId).push(f);
      }
      return tasks.map((t) => ({ ...t, files: byTask.get(t.id) || [] }));
    },
    isTaskTarget(taskId, rosterId) {
      return !!db.prepare('SELECT 1 AS x FROM collect_task_targets WHERE task_id = ? AND roster_id = ?').get(taskId, rosterId);
    },

    /* ---------------- 文档在线收集：文件 ---------------- */
    addCollectFile({ taskId, classId, rosterId, originalName, storedName, ext, mime = '', size, sha256 }) {
      const r = db.prepare(
        `INSERT INTO collect_files (task_id, class_id, roster_id, original_name, stored_name, ext, mime, size, sha256, active, created_at)
         VALUES (?,?,?,?,?,?,?,?,?, 1, ?)`
      ).run(taskId, classId, rosterId, originalName, storedName, ext, mime, size, sha256, now());
      return Number(r.lastInsertRowid);
    },
    getCollectFile(id) {
      return db.prepare(
        'SELECT id, task_id AS taskId, class_id AS classId, roster_id AS rosterId, original_name AS originalName, stored_name AS storedName, ext, mime, size, active, created_at AS createdAt FROM collect_files WHERE id = ?'
      ).get(id) || null;
    },
    deactivateCollectFile(id) {
      db.prepare('UPDATE collect_files SET active = 0 WHERE id = ?').run(id);
    },
    /** 导出 ZIP 用：某任务全部有效文件 + 提交人姓名 */
    listCollectFilesForZip(taskId) {
      return db.prepare(`
        SELECT f.id, f.original_name AS originalName, f.stored_name AS storedName, f.ext, f.size,
               r.name AS rosterName, r.student_no AS studentNo
        FROM collect_files f JOIN roster r ON r.id = f.roster_id
        WHERE f.task_id = ? AND f.active = 1 ORDER BY r.id, f.id
      `).all(taskId);
    },
    collectTaskStats(classId) {
      return {
        taskCount: Number(db.prepare('SELECT COUNT(*) AS c FROM collect_tasks WHERE class_id = ?').get(classId).c),
        openTasks: Number(db.prepare("SELECT COUNT(*) AS c FROM collect_tasks WHERE class_id = ? AND status = 'open'").get(classId).c),
        fileCount: Number(db.prepare('SELECT COUNT(*) AS c FROM collect_files WHERE class_id = ? AND active = 1').get(classId).c),
      };
    },

    /* ---------------- 通知任务（outbox） ---------------- */
    createNotifyJob({ classId, taskId = null, channel = 'wechat', kind = 'remind', token, baseUrl = '', groupName = '', subject = '', message = '', targets = [], createdBy = null, createdByName = '' }) {
      const t = now();
      const r = db.prepare(
        `INSERT INTO notify_jobs (class_id, task_id, channel, kind, subject, status, token, base_url, group_name, message, targets, created_by, created_by_name, created_at, confirmed_at)
         VALUES (?,?,?,?,?, 'queued', ?,?,?,?,?,?,?,?,?)`
      ).run(classId, taskId, channel, kind, subject, token, baseUrl, groupName, message, JSON.stringify(targets), createdBy, createdByName, t, t);
      return Number(r.lastInsertRowid);
    },
    getNotifyJob(classId, id) {
      return db.prepare('SELECT * FROM notify_jobs WHERE id = ? AND class_id = ?').get(id, classId) || null;
    },
    getNotifyJobByToken(token) {
      return db.prepare('SELECT * FROM notify_jobs WHERE token = ?').get(String(token || '')) || null;
    },
    listNotifyJobs(classId, taskId = null, limit = 20) {
      if (taskId) {
        return db.prepare('SELECT * FROM notify_jobs WHERE class_id = ? AND task_id = ? ORDER BY id DESC LIMIT ?').all(classId, taskId, Number(limit));
      }
      return db.prepare('SELECT * FROM notify_jobs WHERE class_id = ? ORDER BY id DESC LIMIT ?').all(classId, Number(limit));
    },
    updateNotifyJob(id, fields) {
      const keys = Object.keys(fields);
      if (!keys.length) return 0;
      const sets = keys.map((k) => `${k} = ?`).join(', ');
      const r = db.prepare(`UPDATE notify_jobs SET ${sets} WHERE id = ?`).run(...keys.map((k) => fields[k]), id);
      return Number(r.changes);
    },
    /** 执行器拉取任务时累计尝试次数 */
    bumpNotifyAttempts(id) {
      db.prepare('UPDATE notify_jobs SET attempts = attempts + 1 WHERE id = ?').run(id);
    },

    /* ---------------- 纸质材料收发统计 ---------------- */
    /** 到时自动关闭：把已到点的任务置为 closed */
    expireMaterialTasks(classId) {
      const t = now();
      const r = db.prepare(
        `UPDATE material_tasks SET state = 'closed', closed_at = ?
         WHERE class_id = ? AND state = 'open' AND auto_close_at IS NOT NULL AND auto_close_at <> '' AND auto_close_at <= ?`
      ).run(t, classId, t);
      return Number(r.changes);
    },
    createMaterialTask({ classId, type, title, notice = '', deadline = '', autoCloseAt = null }) {
      return store.tx(() => {
        const r = db.prepare(
          `INSERT INTO material_tasks (class_id, type, title, notice, deadline, state, auto_close_at, created_at)
           VALUES (?,?,?,?,?, 'open', ?, ?)`
        ).run(classId, type, title, notice, deadline, autoCloseAt || null, now());
        const taskId = Number(r.lastInsertRowid);
        const insStatus = db.prepare(
          'INSERT INTO material_statuses (task_id, status_key, label, color, is_done, builtin, sort_no) VALUES (?,?,?,?,?,?,?)'
        );
        materialDefaultStatuses(type).forEach((s, i) => {
          insStatus.run(taskId, s.key, s.label, s.color, s.isDone ? 1 : 0, 1, i);
        });
        // 新建任务时把当前在册名单快照成「任务名单」，之后全班名单变化不影响这个任务
        db.prepare(
          'INSERT OR IGNORE INTO material_task_roster (task_id, roster_id, sort_no) SELECT ?, id, id FROM roster WHERE class_id = ? AND active = 1'
        ).run(taskId, classId);
        return taskId;
      });
    },
    listMaterialTasks(classId) {
      return db.prepare(`
        SELECT t.*,
          (SELECT COUNT(*) FROM material_task_roster tr WHERE tr.task_id = t.id) AS roster_n,
          (SELECT COUNT(*) FROM material_marks m JOIN material_task_roster tr
             ON tr.task_id = m.task_id AND tr.roster_id = m.roster_id
             WHERE m.task_id = t.id) AS marked
        FROM material_tasks t
        WHERE t.class_id = ?
        ORDER BY (t.pinned_at IS NULL), t.pinned_at DESC, (t.state <> 'open'), t.created_at DESC, t.id DESC
      `).all(classId);
    },
    getMaterialTask(classId, taskId) {
      return db.prepare('SELECT * FROM material_tasks WHERE id = ? AND class_id = ?').get(taskId, classId) || null;
    },
    updateMaterialTask(classId, taskId, fields) {
      const keys = Object.keys(fields);
      if (!keys.length) return 0;
      const sets = keys.map((k) => `${k} = ?`).join(', ');
      const r = db.prepare(`UPDATE material_tasks SET ${sets} WHERE id = ? AND class_id = ?`)
        .run(...keys.map((k) => fields[k]), taskId, classId);
      return Number(r.changes);
    },
    deleteMaterialTask(classId, taskId) {
      const r = db.prepare('DELETE FROM material_tasks WHERE id = ? AND class_id = ?').run(taskId, classId);
      return Number(r.changes);
    },
    resetMaterialMarks(taskId) {
      const r = db.prepare('DELETE FROM material_marks WHERE task_id = ?').run(taskId);
      return Number(r.changes);
    },

    listMaterialStatuses(taskId) {
      return db.prepare(
        'SELECT id, status_key AS key, label, color, is_done AS isDone, builtin, sort_no AS sortNo FROM material_statuses WHERE task_id = ? ORDER BY sort_no, id'
      ).all(taskId).map((s) => ({ ...s, isDone: !!s.isDone, builtin: !!s.builtin }));
    },
    getMaterialStatus(taskId, statusId) {
      const row = db.prepare(
        'SELECT id, task_id AS taskId, status_key AS key, label, color, is_done AS isDone, builtin, sort_no AS sortNo FROM material_statuses WHERE task_id = ? AND id = ?'
      ).get(taskId, statusId);
      return row ? { ...row, isDone: !!row.isDone, builtin: !!row.builtin } : null;
    },
    addMaterialStatus(taskId, { key, label, color, isDone = false }) {
      const max = Number(db.prepare('SELECT COALESCE(MAX(sort_no), -1) AS m FROM material_statuses WHERE task_id = ?').get(taskId).m);
      const r = db.prepare(
        'INSERT INTO material_statuses (task_id, status_key, label, color, is_done, builtin, sort_no) VALUES (?,?,?,?,?,0,?)'
      ).run(taskId, key, label, color, isDone ? 1 : 0, max + 1);
      return Number(r.lastInsertRowid);
    },
    updateMaterialStatus(taskId, statusId, { label, color, isDone = false }) {
      const r = db.prepare(
        'UPDATE material_statuses SET label = ?, color = ?, is_done = ? WHERE task_id = ? AND id = ? AND builtin = 0'
      ).run(label, color, isDone ? 1 : 0, taskId, statusId);
      return Number(r.changes);
    },
    /** 删除自定义状态：收集/发放把标了它的同学回落默认状态；其他直接清掉标记（回到未标记） */
    deleteMaterialStatus(taskId, statusId, fallbackStatusId = null) {
      return store.tx(() => {
        let cleared = 0;
        if (fallbackStatusId) {
          const r = db.prepare('UPDATE material_marks SET status_id = ? WHERE task_id = ? AND status_id = ?').run(fallbackStatusId, taskId, statusId);
          cleared = Number(r.changes);
        } else {
          const r = db.prepare('DELETE FROM material_marks WHERE task_id = ? AND status_id = ?').run(taskId, statusId);
          cleared = Number(r.changes);
        }
        db.prepare('DELETE FROM material_statuses WHERE task_id = ? AND id = ? AND builtin = 0').run(taskId, statusId);
        return cleared;
      });
    },

    materialTaskRosterIds(taskId) {
      return db.prepare('SELECT roster_id AS rosterId FROM material_task_roster WHERE task_id = ? ORDER BY sort_no, roster_id').all(taskId).map((r) => r.rosterId);
    },
    isMaterialTaskRoster(taskId, rosterId) {
      return !!db.prepare('SELECT 1 AS x FROM material_task_roster WHERE task_id = ? AND roster_id = ?').get(taskId, rosterId);
    },
    /** 整体替换某任务的名单：被移出的同学在该任务下的点选记录一并清除 */
    setMaterialTaskRoster(classId, taskId, rosterIds) {
      return store.tx(() => {
        const rows = db.prepare('SELECT id FROM roster WHERE class_id = ? AND active = 1 ORDER BY id').all(classId);
        const allowed = new Set(rows.map((r) => r.id));
        const next = [...new Set(rosterIds.map(Number).filter((n) => allowed.has(n)))].sort((a, b) => a - b);
        const prev = new Set(store.materialTaskRosterIds(taskId));
        const nextSet = new Set(next);
        const delMark = db.prepare('DELETE FROM material_marks WHERE task_id = ? AND roster_id = ?');
        for (const rid of prev) {
          if (!nextSet.has(rid)) delMark.run(taskId, rid);
        }
        db.prepare('DELETE FROM material_task_roster WHERE task_id = ?').run(taskId);
        const ins = db.prepare('INSERT INTO material_task_roster (task_id, roster_id, sort_no) VALUES (?,?,?)');
        next.forEach((rid, i) => ins.run(taskId, rid, i));
        return next.length;
      });
    },
    /** 恢复为全班名单（当前在册） */
    restoreMaterialTaskRoster(classId, taskId) {
      return store.tx(() => {
        const all = db.prepare('SELECT id FROM roster WHERE class_id = ? AND active = 1 ORDER BY id').all(classId).map((r) => r.id);
        const allSet = new Set(all);
        const prev = store.materialTaskRosterIds(taskId);
        const delMark = db.prepare('DELETE FROM material_marks WHERE task_id = ? AND roster_id = ?');
        for (const rid of prev) {
          if (!allSet.has(rid)) delMark.run(taskId, rid);
        }
        db.prepare('DELETE FROM material_task_roster WHERE task_id = ?').run(taskId);
        const ins = db.prepare('INSERT INTO material_task_roster (task_id, roster_id, sort_no) VALUES (?,?,?)');
        all.forEach((rid, i) => ins.run(taskId, rid, i));
        return all.length;
      });
    },
    setMaterialMark({ taskId, rosterId, statusId, operator = '' }) {
      const t = now();
      db.prepare(
        `INSERT INTO material_marks (task_id, roster_id, status_id, operator, updated_at)
         VALUES (?,?,?,?,?)
         ON CONFLICT(task_id, roster_id) DO UPDATE SET status_id = excluded.status_id, operator = excluded.operator, updated_at = excluded.updated_at`
      ).run(taskId, rosterId, statusId, operator, t);
      return { rosterId, statusId, operator, updatedAt: t };
    },
    /** 任务详情：状态 + 同学及其「有效状态」（未点选：收集/发放落默认状态，其他为 null） */
    getMaterialTaskDetail(classId, taskId) {
      const task = store.getMaterialTask(classId, taskId);
      if (!task) return null;
      const statuses = store.listMaterialStatuses(taskId);
      const defKey = materialDefaultKey(task.type);
      const def = defKey ? statuses.find((s) => s.key === defKey) : null;
      const defaultStatusId = def ? def.id : null;
      const valid = new Set(statuses.map((s) => s.id));
      const rows = db.prepare(`
        SELECT tr.roster_id AS rosterId, r.name, r.student_no AS studentNo,
               m.status_id AS markStatusId, m.operator, m.updated_at AS updatedAt
        FROM material_task_roster tr
        JOIN roster r ON r.id = tr.roster_id
        LEFT JOIN material_marks m ON m.task_id = tr.task_id AND m.roster_id = tr.roster_id
        WHERE tr.task_id = ?
        ORDER BY tr.sort_no, r.id
      `).all(taskId);
      const students = rows.map((r) => {
        const marked = r.markStatusId !== null && r.markStatusId !== undefined && valid.has(r.markStatusId);
        return {
          rosterId: r.rosterId,
          name: r.name,
          studentNo: r.studentNo || '',
          statusId: marked ? r.markStatusId : defaultStatusId,
          marked,
          operator: marked ? (r.operator || '') : '',
          updatedAt: marked ? (r.updatedAt || null) : null,
        };
      });
      return { task, statuses, students, defaultStatusId };
    },

    /* ---------------- 邮件通知（M4.2）：SMTP 发件账号 ---------------- */
    listMailAccounts(classId) {
      return db.prepare(
        `SELECT id, class_id AS classId, label, host, port, secure, username, password, from_name AS fromName, enabled, sort_no AS sortNo, created_at AS createdAt
         FROM mail_accounts WHERE class_id = ? ORDER BY sort_no, id`
      ).all(classId).map((a) => ({ ...a, secure: !!a.secure, enabled: !!a.enabled }));
    },
    getMailAccount(classId, id) {
      const a = db.prepare(
        `SELECT id, class_id AS classId, label, host, port, secure, username, password, from_name AS fromName, enabled, sort_no AS sortNo, created_at AS createdAt
         FROM mail_accounts WHERE class_id = ? AND id = ?`
      ).get(classId, id);
      return a ? { ...a, secure: !!a.secure, enabled: !!a.enabled } : null;
    },
    addMailAccount({ classId, label = '', host, port = 465, secure = true, username, password, fromName = '', enabled = true }) {
      const r = db.prepare(
        `INSERT INTO mail_accounts (class_id, label, host, port, secure, username, password, from_name, enabled, sort_no, created_at)
         VALUES (?,?,?,?,?,?,?,?,?, (SELECT COALESCE(MAX(sort_no), 0) + 1 FROM mail_accounts WHERE class_id = ?), ?)`
      ).run(classId, label, host, port, secure ? 1 : 0, username, password, fromName, enabled ? 1 : 0, classId, now());
      return Number(r.lastInsertRowid);
    },
    updateMailAccount(classId, id, fields) {
      const map = { label: 'label', host: 'host', port: 'port', secure: 'secure', username: 'username', password: 'password', fromName: 'from_name', enabled: 'enabled' };
      const keys = Object.keys(fields).filter((k) => map[k]);
      if (!keys.length) return 0;
      const sets = keys.map((k) => `${map[k]} = ?`).join(', ');
      const vals = keys.map((k) => (k === 'secure' || k === 'enabled' ? (fields[k] ? 1 : 0) : fields[k]));
      return Number(db.prepare(`UPDATE mail_accounts SET ${sets} WHERE class_id = ? AND id = ?`).run(...vals, classId, id).changes);
    },
    deleteMailAccount(classId, id) {
      return Number(db.prepare('DELETE FROM mail_accounts WHERE class_id = ? AND id = ?').run(classId, id).changes);
    },

    /* ---------------- 邮件通知：发送批次与逐人结果 ---------------- */
    createMailSend({ classId, kind = 'notice', channel = 'smtp', subject = '', body = '', campaignId = null, jobId = null, baseUrl = '', items = [], createdBy = null, createdByName = '' }) {
      const t = now();
      return store.tx(() => {
        const skipped = items.filter((i) => i.status === 'skipped').length;
        const r = db.prepare(
          `INSERT INTO mail_sends (class_id, kind, channel, subject, body, campaign_id, job_id, base_url, total, skipped, status, created_by, created_by_name, created_at)
           VALUES (?,?,?,?,?,?,?,?,?,?, 'queued', ?,?,?)`
        ).run(classId, kind, channel, subject, String(body || '').slice(0, 5000), campaignId, jobId, baseUrl, items.length, skipped, createdBy, createdByName, t);
        const sendId = Number(r.lastInsertRowid);
        const ins = db.prepare('INSERT INTO mail_send_items (send_id, roster_id, name, email, status, error, updated_at) VALUES (?,?,?,?,?,?,?)');
        for (const it of items) {
          ins.run(sendId, it.rosterId ?? null, it.name || '', it.email || '', it.status || 'pending', it.error || '', t);
        }
        return sendId;
      });
    },
    getMailSend(classId, id) {
      return db.prepare('SELECT * FROM mail_sends WHERE class_id = ? AND id = ?').get(classId, id) || null;
    },
    getMailSendById(id) {
      return db.prepare('SELECT * FROM mail_sends WHERE id = ?').get(id) || null;
    },
    getMailSendByJob(jobId) {
      return db.prepare('SELECT * FROM mail_sends WHERE job_id = ?').get(jobId) || null;
    },
    listMailSends(classId, limit = 30) {
      return db.prepare('SELECT * FROM mail_sends WHERE class_id = ? ORDER BY id DESC LIMIT ?').all(classId, Number(limit));
    },
    listMailSendItems(sendId) {
      return db.prepare(
        'SELECT id, send_id AS sendId, roster_id AS rosterId, name, email, status, via, resp, error, updated_at AS updatedAt FROM mail_send_items WHERE send_id = ? ORDER BY id'
      ).all(sendId);
    },
    updateMailSend(id, fields) {
      const map = { status: 'status', error: 'error', sent: 'sent', failed: 'failed', skipped: 'skipped', finishedAt: 'finished_at', jobId: 'job_id', campaignId: 'campaign_id' };
      const keys = Object.keys(fields).filter((k) => map[k]);
      if (!keys.length) return 0;
      const sets = keys.map((k) => `${map[k]} = ?`).join(', ');
      return Number(db.prepare(`UPDATE mail_sends SET ${sets} WHERE id = ?`).run(...keys.map((k) => fields[k]), id).changes);
    },
    updateMailSendItem(id, { status, via, resp, error }) {
      const sets = ['status = ?', 'updated_at = ?'];
      const vals = [status, now()];
      if (via !== undefined) { sets.push('via = ?'); vals.push(String(via).slice(0, 120)); }
      if (resp !== undefined) { sets.push('resp = ?'); vals.push(String(resp).slice(0, 200)); }
      if (error !== undefined) { sets.push('error = ?'); vals.push(String(error).slice(0, 300)); }
      db.prepare(`UPDATE mail_send_items SET ${sets.join(', ')} WHERE id = ?`).run(...vals, id);
    },
    recountMailSend(sendId) {
      const rows = db.prepare('SELECT status, COUNT(*) AS c FROM mail_send_items WHERE send_id = ? GROUP BY status').all(sendId);
      const c = { pending: 0, ok: 0, failed: 0, skipped: 0 };
      for (const r of rows) c[r.status] = Number(r.c);
      db.prepare('UPDATE mail_sends SET sent = ?, failed = ?, skipped = ? WHERE id = ?').run(c.ok, c.failed, c.skipped, sendId);
      return c;
    },
    /** 防重复发送：同一班级、同主题、10 分钟内已成功（或被跳过）的邮箱集合 */
    recentMailSentEmails(classId, subject, sinceIso) {
      return new Set(db.prepare(
        `SELECT DISTINCT lower(i.email) AS email FROM mail_send_items i JOIN mail_sends s ON s.id = i.send_id
         WHERE s.class_id = ? AND s.kind IN ('notice','remind') AND s.subject = ? AND i.status IN ('ok','skipped') AND s.created_at >= ?`
      ).all(classId, subject, sinceIso).map((r) => r.email));
    },
    /** 服务重启时，直连 SMTP 的批次会中断：把残留的 queued/running 标为失败，避免永远停在「发送中」 */
    recoverStalledMailSends() {
      const rows = db.prepare("SELECT id FROM mail_sends WHERE channel = 'smtp' AND status IN ('queued','running')").all();
      const t = now();
      for (const r of rows) {
        db.prepare("UPDATE mail_send_items SET status = 'failed', error = ?, updated_at = ? WHERE send_id = ? AND status = 'pending'").run('服务重启导致发送中断', t, r.id);
        store.recountMailSend(r.id);
        const c = db.prepare('SELECT sent FROM mail_sends WHERE id = ?').get(r.id);
        db.prepare('UPDATE mail_sends SET status = ?, error = ?, finished_at = ? WHERE id = ?').run(c.sent > 0 ? 'partial' : 'failed', '服务重启导致发送中断', t, r.id);
      }
      return rows.length;
    },
    /** WorkBuddy AI 邮箱通道写回回执后，把逐人结果同步进 mail_sends / mail_send_items */
    applyMailJobReceipt(job, { status, sent = [], failed = [], detail = '' }) {
      const send = store.getMailSendByJob(job.id);
      if (!send) return null;
      const items = store.listMailSendItems(send.id);
      const sentSet = new Set(sent);
      const failedMap = new Map(failed.map((f) => [f.name, f.reason || '发送失败']));
      const t = now();
      const upd = db.prepare('UPDATE mail_send_items SET status = ?, via = ?, resp = ?, error = ?, updated_at = ? WHERE id = ?');
      for (const it of items) {
        if (it.status !== 'pending') continue;
        let st;
        if (failedMap.has(it.name)) st = 'failed';
        else if (sentSet.has(it.name)) st = 'ok';
        else st = status === 'sent' ? 'ok' : 'failed';
        const err = st === 'ok' ? '' : (failedMap.get(it.name) || detail || '未收到发送成功回执');
        upd.run(st, st === 'ok' ? 'workbuddy' : '', st === 'ok' ? String(detail || '').slice(0, 120) : '', err, t, it.id);
      }
      store.recountMailSend(send.id);
      const sendStatus = status === 'sent' ? 'done' : status === 'partial' ? 'partial' : 'failed';
      db.prepare('UPDATE mail_sends SET status = ?, error = ?, finished_at = ? WHERE id = ?').run(sendStatus, sendStatus === 'done' ? '' : String(detail || '').slice(0, 300), t, send.id);
      return send.id;
    },
    cancelMailSendByJob(jobId) {
      const send = store.getMailSendByJob(jobId);
      if (!send) return 0;
      const t = now();
      db.prepare("UPDATE mail_send_items SET status = 'failed', error = '通知已取消', updated_at = ? WHERE send_id = ? AND status = 'pending'").run(t, send.id);
      store.recountMailSend(send.id);
      db.prepare("UPDATE mail_sends SET status = 'cancelled', error = '已取消', finished_at = ? WHERE id = ?").run(t, send.id);
      return 1;
    },

    /* ---------------- 信息确认：任务 / 收件人 / 反馈 ---------------- */
    createConfirmCampaign({ classId, title, intro = '', deadline = '', headers = [], fields = null, createdBy = null, createdByName = '', recipients = [] }) {
      const t = now();
      return store.tx(() => {
        const r = db.prepare(
          'INSERT INTO confirm_campaigns (class_id, title, intro, deadline, headers, fields, created_by, created_by_name, created_at) VALUES (?,?,?,?,?,?,?,?,?)'
        ).run(classId, title, intro, deadline, JSON.stringify(headers), JSON.stringify(fields ?? null), createdBy, createdByName, t);
        const campaignId = Number(r.lastInsertRowid);
        const ins = db.prepare(
          'INSERT INTO confirm_recipients (campaign_id, roster_id, name, student_no, email, orig_row, token, created_at) VALUES (?,?,?,?,?,?,?,?)'
        );
        const recipientIds = [];
        for (const rc of recipients) {
          const rr = ins.run(campaignId, rc.rosterId ?? null, rc.name || '', rc.studentNo || '', rc.email || '', JSON.stringify(rc.origRow || []), rc.token, t);
          recipientIds.push(Number(rr.lastInsertRowid));
        }
        return { campaignId, recipientIds };
      });
    },
    updateConfirmRecipientsSendId(campaignId, sendId) {
      db.prepare('UPDATE confirm_recipients SET send_id = ? WHERE campaign_id = ?').run(sendId, campaignId);
    },
    listConfirmCampaigns(classId) {
      const rows = db.prepare(
        'SELECT id, title, intro, deadline, created_at AS createdAt, created_by_name AS createdByName FROM confirm_campaigns WHERE class_id = ? ORDER BY id DESC'
      ).all(classId);
      return rows.map((c) => {
        const stat = db.prepare(
          `SELECT COUNT(*) AS total,
                  COALESCE(SUM(CASE WHEN r.choice = 'ok' THEN 1 ELSE 0 END), 0) AS ok,
                  COALESCE(SUM(CASE WHEN r.choice = 'change' THEN 1 ELSE 0 END), 0) AS chg
           FROM confirm_recipients c LEFT JOIN confirm_responses r ON r.recipient_id = c.id WHERE c.campaign_id = ?`
        ).get(c.id);
        return { ...c, total: Number(stat.total || 0), ok: Number(stat.ok || 0), change: Number(stat.chg || 0) };
      });
    },
    getConfirmCampaign(classId, id) {
      const sql = 'SELECT id, class_id AS classId, title, intro, deadline, headers, fields, created_at AS createdAt, created_by_name AS createdByName FROM confirm_campaigns WHERE ';
      const c = classId == null
        ? db.prepare(sql + 'id = ?').get(id)
        : db.prepare(sql + 'class_id = ? AND id = ?').get(classId, id);
      if (!c) return null;
      let headers = [];
      let fields = null;
      try { headers = JSON.parse(c.headers || '[]'); } catch { headers = []; }
      try { fields = JSON.parse(c.fields || 'null'); } catch { fields = null; }
      return { ...c, headers, fields };
    },
    getConfirmRecipientByToken(token) {
      const r = db.prepare(
        'SELECT id, campaign_id AS campaignId, send_id AS sendId, roster_id AS rosterId, name, student_no AS studentNo, email, orig_row AS origRow, token, created_at AS createdAt FROM confirm_recipients WHERE token = ?'
      ).get(String(token || ''));
      if (!r) return null;
      let origRow = [];
      try { origRow = JSON.parse(r.origRow || '[]'); } catch { origRow = []; }
      return { ...r, origRow };
    },
    saveConfirmResponse(recipientId, { choice, comment = '', row = [] }) {
      db.prepare(
        `INSERT INTO confirm_responses (recipient_id, choice, comment, row, updated_at) VALUES (?,?,?,?,?)
         ON CONFLICT(recipient_id) DO UPDATE SET choice = excluded.choice, comment = excluded.comment, row = excluded.row, updated_at = excluded.updated_at`
      ).run(recipientId, choice, String(comment || '').slice(0, 500), JSON.stringify(row), now());
    },
    listConfirmRecipients(campaignId) {
      return db.prepare(
        `SELECT c.id AS recipientId, c.roster_id AS rosterId, c.name, c.student_no AS studentNo, c.email, c.orig_row, c.token,
                r.choice AS resChoice, r.comment AS resComment, r.row AS resRow, r.updated_at AS resUpdatedAt
         FROM confirm_recipients c LEFT JOIN confirm_responses r ON r.recipient_id = c.id
         WHERE c.campaign_id = ? ORDER BY c.id`
      ).all(campaignId).map((r) => {
        let origRow = [];
        let resRow = null;
        try { origRow = JSON.parse(r.orig_row || '[]'); } catch { origRow = []; }
        if (r.resChoice) {
          try { resRow = JSON.parse(r.resRow || '[]'); } catch { resRow = []; }
        }
        return {
          recipientId: r.recipientId, rosterId: r.rosterId, name: r.name, studentNo: r.studentNo || '', email: r.email || '', origRow, token: r.token,
          response: r.resChoice ? { choice: r.resChoice, comment: r.resComment || '', row: resRow || [], updatedAt: r.resUpdatedAt } : null,
        };
      });
    },
    deleteConfirmCampaign(classId, id) {
      return Number(db.prepare('DELETE FROM confirm_campaigns WHERE class_id = ? AND id = ?').run(classId, id).changes);
    },

    /* ---------------- 匿名树洞 ---------------- */
    createTreeholePost(classId, { content, share = false, nick = '' }) {
      const t = now();
      const r = db.prepare(
        'INSERT INTO treehole_posts (class_id, content, status, note, share, nick, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)'
      ).run(classId, content, 'unread', '', share ? 1 : 0, share ? String(nick || '') : '', t, t);
      return Number(r.lastInsertRowid);
    },
    _treeholeRow(r) {
      return r ? {
        id: r.id, content: r.content, status: r.status, note: r.note, share: !!r.share, nick: r.nick || '',
        createdAt: r.createdAt, updatedAt: r.updatedAt,
      } : null;
    },
    getTreeholePost(classId, id) {
      return store._treeholeRow(db.prepare(
        'SELECT id, content, status, note, share, nick, created_at AS createdAt, updated_at AS updatedAt FROM treehole_posts WHERE class_id = ? AND id = ?'
      ).get(classId, id));
    },
    listTreeholePosts(classId) {
      return db.prepare(
        'SELECT id, content, status, note, share, nick, created_at AS createdAt, updated_at AS updatedAt FROM treehole_posts WHERE class_id = ? ORDER BY id DESC'
      ).all(classId).map((r) => store._treeholeRow(r));
    },
    listTreeholeWall(classId, limit = 200) {
      return db.prepare(
        'SELECT id, content, nick, created_at AS createdAt FROM treehole_posts WHERE class_id = ? AND share = 1 ORDER BY id DESC LIMIT ?'
      ).all(classId, Number(limit)).map((r) => ({ id: r.id, content: r.content, nick: r.nick || '', createdAt: r.createdAt }));
    },
    treeholeWallNicks(classId) {
      return new Set(db.prepare("SELECT nick FROM treehole_posts WHERE class_id = ? AND share = 1 AND nick <> ''").all(classId).map((r) => r.nick));
    },
    updateTreeholePost(classId, id, { status, note } = {}) {
      const sets = [];
      const vals = [];
      if (status !== undefined) { sets.push('status = ?'); vals.push(status); }
      if (note !== undefined) { sets.push('note = ?'); vals.push(note); }
      if (!sets.length) return 0;
      sets.push('updated_at = ?'); vals.push(now());
      return Number(db.prepare(`UPDATE treehole_posts SET ${sets.join(', ')} WHERE class_id = ? AND id = ?`).run(...vals, classId, id).changes);
    },
    deleteTreeholePost(classId, id) {
      return Number(db.prepare('DELETE FROM treehole_posts WHERE class_id = ? AND id = ?').run(classId, id).changes);
    },
    treeholeCounts(classId) {
      const rows = db.prepare('SELECT status, COUNT(*) AS c FROM treehole_posts WHERE class_id = ? GROUP BY status').all(classId);
      const out = { unread: 0, read: 0, done: 0, total: 0 };
      for (const r of rows) {
        if (r.status === 'unread' || r.status === 'read' || r.status === 'done') out[r.status] = Number(r.c);
        out.total += Number(r.c);
      }
      return out;
    },

    /* ---------------- 名单核查（M4.4） ---------------- */
    _namecheckRow(r) {
      if (!r) return null;
      const arr = (raw) => { try { const v = JSON.parse(raw || '[]'); return Array.isArray(v) ? v : []; } catch { return []; } };
      return {
        id: r.id, title: r.title,
        roster: arr(r.roster), checked: arr(r.checked),
        dupPending: arr(r.dup_pending), extras: arr(r.extras), batches: arr(r.batches),
        closedAt: r.closed_at || null, autoClosed: !!r.auto_closed,
        createdAt: r.created_at, updatedAt: r.updated_at,
      };
    },
    listNamecheckTasks(classId) {
      const rows = db.prepare(
        'SELECT id, title, roster, checked, dup_pending, extras, batches, closed_at, auto_closed, created_at, updated_at FROM namecheck_tasks WHERE class_id = ? ORDER BY id DESC'
      ).all(classId).map((r) => store._namecheckRow(r));
      // 进行中在前（新建的在前），已关闭按关闭时间倒序（与旧版一致）
      const open = rows.filter((t) => !t.closedAt);
      const closed = rows.filter((t) => t.closedAt).sort((a, b) => String(b.closedAt).localeCompare(String(a.closedAt)));
      return [...open, ...closed];
    },
    getNamecheckTask(classId, id) {
      return store._namecheckRow(db.prepare(
        'SELECT id, title, roster, checked, dup_pending, extras, batches, closed_at, auto_closed, created_at, updated_at FROM namecheck_tasks WHERE class_id = ? AND id = ?'
      ).get(classId, id));
    },
    createNamecheckTask(classId, { title, roster = [], createdAt }) {
      const r = db.prepare(
        'INSERT INTO namecheck_tasks (class_id, title, roster, checked, dup_pending, extras, batches, closed_at, auto_closed, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)'
      ).run(classId, title, JSON.stringify(roster), '[]', '[]', '[]', '[]', null, 0, createdAt, createdAt);
      return Number(r.lastInsertRowid);
    },
    /** 保存任务的可变字段（roster / checked / dupPending / extras / batches / closedAt / autoClosed / updatedAt） */
    saveNamecheckTask(classId, id, task) {
      return Number(db.prepare(
        'UPDATE namecheck_tasks SET roster = ?, checked = ?, dup_pending = ?, extras = ?, batches = ?, closed_at = ?, auto_closed = ?, updated_at = ? WHERE class_id = ? AND id = ?'
      ).run(
        JSON.stringify(task.roster || []), JSON.stringify(task.checked || []), JSON.stringify(task.dupPending || []),
        JSON.stringify(task.extras || []), JSON.stringify(task.batches || []),
        task.closedAt || null, task.autoClosed ? 1 : 0, task.updatedAt || now(), classId, id
      ).changes);
    },
    deleteNamecheckTask(classId, id) {
      return Number(db.prepare('DELETE FROM namecheck_tasks WHERE class_id = ? AND id = ?').run(classId, id).changes);
    },
    getNamecheckAi(classId) {
      const r = db.prepare('SELECT base_url, model, api_key, updated_at FROM namecheck_ai WHERE class_id = ?').get(classId);
      if (!r) return null;
      return { baseUrl: r.base_url || '', model: r.model || '', apiKey: r.api_key || '', updatedAt: r.updated_at || '' };
    },
    saveNamecheckAi(classId, { baseUrl, model, apiKey, updatedAt }) {
      db.prepare(
        'INSERT INTO namecheck_ai (class_id, base_url, model, api_key, updated_at) VALUES (?,?,?,?,?) ON CONFLICT(class_id) DO UPDATE SET base_url = excluded.base_url, model = excluded.model, api_key = excluded.api_key, updated_at = excluded.updated_at'
      ).run(classId, baseUrl, model, apiKey, updatedAt);
    },
    deleteNamecheckAi(classId) {
      return Number(db.prepare('DELETE FROM namecheck_ai WHERE class_id = ?').run(classId).changes);
    },

    /* ---------------- 智能体草稿（agent_drafts） ---------------- */
    _agentDraftRow(r) {
      if (!r) return null;
      let payload = {};
      try { payload = JSON.parse(r.payload || '{}') || {}; } catch { payload = {}; }
      return {
        id: r.id, classId: r.class_id, kind: r.kind, payload, summary: r.summary || '', status: r.status,
        createdBy: r.created_by ?? null, createdAt: r.created_at, updatedAt: r.updated_at,
        submittedBy: r.submitted_by ?? null, submittedAt: r.submitted_at || null,
        approvedBy: r.approved_by ?? null, approvedAt: r.approved_at || null,
        confirmedAt: r.confirmed_at || null,
      };
    },
    createAgentDraft({ classId, kind, payload = {}, summary = '', createdBy = null, status = 'pending' }) {
      const t = now();
      const r = db.prepare(
        "INSERT INTO agent_drafts (class_id, kind, payload, summary, status, created_by, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)"
      ).run(classId, kind, JSON.stringify(payload || {}), String(summary || '').slice(0, 500), status, createdBy, t, t);
      return Number(r.lastInsertRowid);
    },
    getAgentDraft(classId, id) {
      return store._agentDraftRow(db.prepare('SELECT * FROM agent_drafts WHERE class_id = ? AND id = ?').get(classId, id));
    },
    listAgentDrafts(classId) {
      return db.prepare('SELECT * FROM agent_drafts WHERE class_id = ? ORDER BY id DESC').all(classId).map((r) => store._agentDraftRow(r));
    },
    /** 草稿状态流转：只更新传入的字段；payload 传对象会序列化 */
    updateAgentDraft(id, fields = {}) {
      const map = {
        status: 'status', summary: 'summary', payload: 'payload',
        submittedBy: 'submitted_by', submittedAt: 'submitted_at',
        approvedBy: 'approved_by', approvedAt: 'approved_at', confirmedAt: 'confirmed_at',
      };
      const sets = [];
      const vals = [];
      for (const k of Object.keys(fields)) {
        if (!map[k]) continue;
        sets.push(`${map[k]} = ?`);
        vals.push(k === 'payload' ? JSON.stringify(fields[k] ?? {}) : fields[k]);
      }
      if (!sets.length) return 0;
      sets.push('updated_at = ?');
      vals.push(now(), id);
      return Number(db.prepare(`UPDATE agent_drafts SET ${sets.join(', ')} WHERE id = ?`).run(...vals).changes);
    },
    countAgentDraftsByStatus(classId) {
      const out = { pending: 0, submitted: 0, total: 0 };
      const rows = db.prepare('SELECT status, COUNT(*) AS c FROM agent_drafts WHERE class_id = ? GROUP BY status').all(classId);
      for (const r of rows) {
        const c = Number(r.c);
        out.total += c;
        if (r.status === 'pending' || r.status === 'submitted') out[r.status] = c;
      }
      return out;
    },

    /* ---------------- 审计日志 ---------------- */
    audit(classId, actor, action, detail = '') {
      db.prepare(
        'INSERT INTO audit_log (class_id, actor_id, actor_name, action, detail, created_at) VALUES (?,?,?,?,?,?)'
      ).run(classId ?? null, actor?.id ?? null, actor?.name ?? null, action, String(detail).slice(0, 500), now());
    },
    listAudit(classId, limit = 50) {
      return db.prepare(
        'SELECT id, actor_name AS actorName, action, detail, created_at AS createdAt FROM audit_log WHERE class_id = ? ORDER BY id DESC LIMIT ?'
      ).all(classId, Number(limit));
    },
    auditCount(classId) {
      return Number(db.prepare('SELECT COUNT(*) AS c FROM audit_log WHERE class_id = ?').get(classId).c);
    },

    /* ---------------- 云端发布同意与回拉（0.13.0） ---------------- */
    addCloudConsent(classId, { scopeVersion, checks = {}, byId = null, byName = '' }) {
      const t = now();
      const r = db.prepare(
        'INSERT INTO cloud_consents (class_id, scope_version, checks, accepted_by, accepted_by_name, accepted_at) VALUES (?,?,?,?,?,?)'
      ).run(classId, scopeVersion, JSON.stringify(checks), byId, String(byName || '').slice(0, 60), t);
      return store.getCloudConsent(Number(r.lastInsertRowid));
    },
    getCloudConsent(id) {
      const row = db.prepare(
        'SELECT id, class_id AS classId, scope_version AS scopeVersion, checks, accepted_by AS acceptedBy, accepted_by_name AS acceptedByName, accepted_at AS acceptedAt, revoked_at AS revokedAt FROM cloud_consents WHERE id = ?'
      ).get(id);
      if (!row) return null;
      let checks = {};
      try { checks = JSON.parse(row.checks || '{}'); } catch { /* ignore */ }
      return { ...row, checks };
    },
    getActiveCloudConsent(classId, scopeVersion) {
      const row = db.prepare(
        `SELECT id FROM cloud_consents WHERE class_id = ? AND scope_version = ? AND revoked_at IS NULL ORDER BY id DESC LIMIT 1`
      ).get(classId, scopeVersion);
      return row ? store.getCloudConsent(row.id) : null;
    },
    revokeCloudConsents(classId) {
      const r = db.prepare('UPDATE cloud_consents SET revoked_at = ? WHERE class_id = ? AND revoked_at IS NULL').run(now(), classId);
      return Number(r.changes);
    },
    getMaterialMark(taskId, rosterId) {
      return db.prepare('SELECT task_id AS taskId, roster_id AS rosterId, status_id AS statusId, operator, updated_at AS updatedAt FROM material_marks WHERE task_id = ? AND roster_id = ?').get(taskId, rosterId) || null;
    },
    /** 回拉云端白名单写入（纸质材料点选）：按 updatedAt 合并，本机更新 / 相等的保留本机并作为冲突列出 */
    applyCloudMaterialMark({ classId, taskId, rosterId, statusKey, statusId, operator = '', updatedAt }) {
      const task = db.prepare('SELECT id FROM material_tasks WHERE id = ? AND class_id = ?').get(taskId, classId);
      if (!task) return { result: 'missing-task' };
      const inTask = db.prepare('SELECT 1 AS x FROM material_task_roster WHERE task_id = ? AND roster_id = ?').get(taskId, rosterId);
      if (!inTask) return { result: 'missing-roster' };
      let st = statusKey ? db.prepare('SELECT id FROM material_statuses WHERE task_id = ? AND status_key = ?').get(taskId, statusKey) : null;
      if (!st && statusId) st = db.prepare('SELECT id FROM material_statuses WHERE task_id = ? AND id = ?').get(taskId, statusId);
      if (!st) return { result: 'missing-status' };
      const cur = store.getMaterialMark(taskId, rosterId);
      const ts = String(updatedAt || '');
      if (cur && cur.statusId === st.id && cur.updatedAt === ts) return { result: 'same' };
      if (cur && String(cur.updatedAt) >= ts) return { result: 'local-newer', localStatusId: cur.statusId, localUpdatedAt: cur.updatedAt };
      db.prepare(
        `INSERT INTO material_marks (task_id, roster_id, status_id, operator, updated_at) VALUES (?,?,?,?,?)
         ON CONFLICT(task_id, roster_id) DO UPDATE SET status_id = excluded.status_id, operator = excluded.operator, updated_at = excluded.updated_at`
      ).run(taskId, rosterId, st.id, String(operator || '').slice(0, 40), ts || now());
      return { result: 'applied', statusId: st.id };
    },
  };

  return store;
}
