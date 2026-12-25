/**
 * 数据访问层（Repository）。
 * 目前只有 SQLite 适配器；WorkBuddy 云托管适配器（PostgreSQL 函数）会在后续版本
 * 按同一组方法实现，路由层只依赖这些方法，不直接写 SQL。
 */
import crypto from 'node:crypto';
import { newPublicId } from './security.js';
import { materialDefaultStatuses, materialDefaultKey } from './material.js';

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
      return db.prepare('SELECT id, name, school, college, grade, term, public_id, settings, is_demo, created_at FROM classes WHERE id = ?').get(id);
    },
    getClassByPublicId(publicId) {
      return db.prepare('SELECT id, name, school, college, grade, term, public_id, settings, created_at FROM classes WHERE public_id = ?').get(String(publicId || '')) || null;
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

    getRosterMember(classId, rosterId) {
      return db.prepare(
        'SELECT id, student_no, name, email, phone FROM roster WHERE id = ? AND class_id = ? AND active = 1'
      ).get(rosterId, classId) || null;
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
