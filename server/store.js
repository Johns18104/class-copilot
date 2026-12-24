/**
 * 数据访问层（Repository）。
 * 目前只有 SQLite 适配器；WorkBuddy 云托管适配器（PostgreSQL 函数）会在后续版本
 * 按同一组方法实现，路由层只依赖这些方法，不直接写 SQL。
 */
export function createStore(db) {
  const now = () => new Date().toISOString();

  const store = {
    now,
    raw: db,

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
    getClass(id) {
      return db.prepare('SELECT id, name, school, college, grade, term, is_demo, created_at FROM classes WHERE id = ?').get(id);
    },
    createClass({ name, school = '', college = '', grade = '', term = '', isDemo = 0 }) {
      const r = db.prepare(
        'INSERT INTO classes (name, school, college, grade, term, is_demo, created_at) VALUES (?,?,?,?,?,?,?)'
      ).run(name, school, college, grade, term, isDemo ? 1 : 0, now());
      return Number(r.lastInsertRowid);
    },

    /* ---------------- 管理员账号 ---------------- */
    createUser({ classId, username, displayName, passwordHash, role = 'owner' }) {
      const r = db.prepare(
        'INSERT INTO users (class_id, username, display_name, password_hash, role, created_at) VALUES (?,?,?,?,?,?)'
      ).run(classId, username, displayName, passwordHash, role, now());
      return Number(r.lastInsertRowid);
    },
    findUserByUsername(username) {
      return db.prepare('SELECT * FROM users WHERE username = ?').get(username) || null;
    },
    findUserById(id) {
      return db.prepare('SELECT * FROM users WHERE id = ?').get(id) || null;
    },
    countUsers(classId) {
      return Number(db.prepare('SELECT COUNT(*) AS c FROM users WHERE class_id = ?').get(classId).c);
    },
    touchLogin(userId) {
      db.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').run(now(), userId);
    },
    updatePassword(userId, passwordHash) {
      db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(passwordHash, userId);
    },

    /* ---------------- 会话 ---------------- */
    createSession({ userId, tokenHash, expiresAt, ip = '', ua = '' }) {
      db.prepare(
        'INSERT INTO sessions (user_id, token_hash, created_at, expires_at, ip, user_agent) VALUES (?,?,?,?,?,?)'
      ).run(userId, tokenHash, now(), expiresAt, ip, String(ua || '').slice(0, 300));
    },
    findSession(tokenHash) {
      const row = db.prepare(`
        SELECT s.id AS session_id, s.expires_at,
               u.id AS user_id, u.class_id, u.username, u.display_name, u.role, u.disabled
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
  };

  return store;
}
