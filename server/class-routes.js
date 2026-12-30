/**
 * 多班级工作区与账号管理路由（0.12.0）
 * - 班级：新建 / 改名与信息 / 归档与恢复 / 设为默认 / 按「班级」列自动分班
 * - 账号：超管新建班委（一次性初始密码、首次登录强制改密）、改角色 / 权限开关、重置密码、停用、删除、加入 / 移出班级
 * 权限：本文件所有接口都要求当前班级的 owner（超管）；路由层 class-members.js 也有一层兜底。
 */
import { fail } from './http.js';
import { hashPassword, passwordProblem, sha256Hex } from './security.js';
import { ADMIN_PERMS, PERM_LABELS, normalizePermissions, sanitizePermissions, randomPassword, ROLE_OWNER, ROLE_ADMIN } from './class-members.js';
import { parseRosterText } from './roster.js';
import { parseClassSplit } from './class-split.js';

const USERNAME_RE = /^[A-Za-z][A-Za-z0-9_.-]{2,31}$/;
const str = (v, max) => String(v ?? '').trim().slice(0, max);
const roleLabel = (r) => (r === ROLE_OWNER ? '超管' : '班委');

function publicClassRow(c) {
  let settings = { wechatGroup: '', notifyEmail: '' };
  try {
    const o = JSON.parse(c.settings || '{}');
    settings = { wechatGroup: o.wechatGroup || '', notifyEmail: o.notifyEmail || '' };
  } catch { /* ignore */ }
  return {
    id: c.id, name: c.name, school: c.school, college: c.college, grade: c.grade, term: c.term,
    publicId: c.public_id, settings, isDemo: !!c.is_demo, archived: !!c.archived_at, archivedAt: c.archived_at || null, createdAt: c.created_at,
  };
}

export function createClassRoutes({ store, requireUser }) {
  const actorOf = (u) => ({ id: u.id, name: u.displayName });

  function requireOwnerOfClass(u, classId) {
    if (u.role !== ROLE_OWNER) fail(403, '这个操作仅超管可用');
    const m = store.getMembership(u.id, classId);
    if (!m || m.role !== ROLE_OWNER) fail(403, '只有这个班级的超管可以管理它');
    return m;
  }

  function accountView(row, currentUserId) {
    const memberships = store.membershipsOfUser(row.userId)
      .filter((m) => !m.archived_at || m.classId === row.classId)
      .map((m) => ({ classId: m.classId, name: m.name, role: m.role, archived: !!m.archived_at }));
    return {
      userId: row.userId,
      username: row.username,
      displayName: row.displayName,
      role: row.role,
      roleLabel: roleLabel(row.role),
      permissions: normalizePermissions(row.role, row.permissions),
      disabled: !!row.disabled,
      mustChangePassword: !!row.mustChangePassword,
      lastLoginAt: row.lastLoginAt || null,
      createdAt: row.createdAt,
      joinedAt: row.joinedAt,
      isSelf: row.userId === currentUserId,
      isDefaultClass: Number(row.defaultClassId) === Number(row.classId),
      memberships,
    };
  }

  function loadClass(ctx) {
    const id = Number(ctx.params.id);
    if (!Number.isInteger(id) || id <= 0) fail(404, '班级不存在');
    const cls = store.getClass(id);
    if (!cls) fail(404, '班级不存在');
    return { id, cls };
  }

  return {
    /* ================= 班级 ================= */
    'GET /api/classes': async (ctx) => {
      const u = requireUser(ctx);
      const list = store.listMembershipsForUser(u.id).map((m) => {
        const c = m.cls;
        return {
          id: c.id, name: c.name, school: c.school, college: c.college, grade: c.grade, term: c.term,
          role: m.role, roleLabel: roleLabel(m.role), permissions: normalizePermissions(m.role, m.permissions),
          archived: !!c.archived_at, isCurrent: c.id === u.classId, isDefault: c.id === (u.defaultClassId ?? c.id),
          rosterCount: store.rosterCount(c.id), memberCount: store.countUsers(c.id),
        };
      });
      return { ok: true, classes: list };
    },

    'POST /api/classes': async (ctx) => {
      const u = requireUser(ctx);
      if (u.role !== ROLE_OWNER) fail(403, '只有超管可以新建班级');
      const b = ctx.body || {};
      const name = str(b.name, 60);
      if (!name) fail(400, '请填写班级名称');
      const school = str(b.school, 80);
      const college = str(b.college, 80);
      const grade = str(b.grade, 40);
      const term = str(b.term, 40);
      const rosterText = typeof b.rosterText === 'string' ? b.rosterText : '';
      const parsed = parseRosterText(rosterText);
      if (parsed.rows.length > 1000) fail(400, '名单一次最多 1000 人');
      if (store.listMembershipsForUser(u.id).some((m) => !m.cls.archived_at && m.cls.name === name && m.cls.school === (school || m.cls.school))) {
        fail(409, `你已经有一个叫「${name}」的班级了，换一个名字或先归档原来的`);
      }
      const out = store.tx(() => {
        const classId = store.createClass({ name, school, college, grade, term });
        store.upsertMembership(u.id, classId, { role: ROLE_OWNER, permissions: {} });
        const added = parsed.rows.length ? store.importRoster(classId, parsed.rows).added : 0;
        store.audit(classId, actorOf(u), 'class.create', `新建班级「${name}」${added ? `，导入名单 ${added} 人` : ''}`);
        return { classId, added };
      });
      const cls = store.getClass(out.classId);
      let switched = false;
      if (b.switch !== false && ctx.token) {
        store.setSessionClass(sha256Hex(ctx.token), out.classId);
        switched = true;
      }
      return { ok: true, class: publicClassRow(cls), roster: { added: out.added }, switched };
    },

    'PATCH /api/classes/:id': async (ctx) => {
      const u = requireUser(ctx);
      const { id, cls } = loadClass(ctx);
      requireOwnerOfClass(u, id);
      const b = ctx.body || {};
      const patch = {};
      const changes = [];
      if ('name' in b) {
        const name = str(b.name, 60);
        if (!name) fail(400, '班级名称不能为空');
        if (name !== cls.name) changes.push(`名称「${cls.name}」→「${name}」`);
        patch.name = name;
      }
      if ('school' in b) { patch.school = str(b.school, 80); }
      if ('college' in b) { patch.college = str(b.college, 80); }
      if ('grade' in b) { patch.grade = str(b.grade, 40); }
      if ('term' in b) { patch.term = str(b.term, 40); }
      let archiveAction = '';
      if ('archived' in b) {
        const want = !!b.archived;
        if (want && id === u.classId) fail(400, '不能归档当前正在使用的班级，请先切换到其他班级');
        if (want) {
          const others = store.listMembershipsForUser(u.id).filter((m) => m.classId !== id && !m.cls.archived_at);
          if (!others.length) fail(400, '至少保留一个未归档的班级');
        }
        if (want !== !!cls.archived_at) {
          patch.archived_at = want ? store.now() : null;
          archiveAction = want ? 'archive' : 'unarchive';
          changes.push(want ? '归档班级' : '恢复班级');
        } else {
          patch.archived_at = cls.archived_at;
        }
      }
      if (!Object.keys(patch).length) fail(400, '没有要保存的内容');
      // 归档时，其他账号在这个班的默认班需要回落到他们其他未归档的班级
      if (archiveAction === 'archive') {
        const members = store.listClassMembers(id);
        store.tx(() => {
          store.updateClass(id, patch);
          for (const m of members) {
            if (Number(m.defaultClassId) !== id) continue;
            const other = store.membershipsOfUser(m.userId).find((x) => x.classId !== id && !x.archived_at);
            if (other) {
              store.updateUser(m.userId, { class_id: other.classId, role: other.role === ROLE_OWNER ? 'owner' : 'admin' });
            }
          }
          store.audit(id, actorOf(u), archiveAction === 'archive' ? 'class.archive' : 'class.update', `修改班级信息：${changes.join('、') || '更新资料'}`);
        });
      } else {
        store.updateClass(id, patch);
        store.audit(id, actorOf(u), 'class.update', `修改班级信息：${changes.join('、') || '更新资料'}`);
      }
      return { ok: true, class: publicClassRow(store.getClass(id)) };
    },

    'POST /api/classes/:id/default': async (ctx) => {
      const u = requireUser(ctx);
      const { id, cls } = loadClass(ctx);
      requireOwnerOfClass(u, id);
      if (cls.archived_at) fail(400, '已归档的班级不能设为默认班级');
      store.updateUser(u.id, { class_id: id, role: ROLE_OWNER });
      store.audit(id, actorOf(u), 'class.update', `把「${cls.name}」设为默认班级`);
      return { ok: true, class: publicClassRow(store.getClass(id)) };
    },

    'POST /api/classes/split-preview': async (ctx) => {
      const u = requireUser(ctx);
      if (u.role !== ROLE_OWNER) fail(403, '这个操作仅超管可用');
      const b = ctx.body || {};
      let res;
      try { res = parseClassSplit(b.text); } catch (e) { fail(400, (e && e.message) || '解析失败'); }
      return {
        ok: true,
        total: res.total,
        skipped: res.skipped.slice(0, 50),
        skippedCount: res.skipped.length,
        columns: res.columns,
        groups: res.groups.map((g) => ({ name: g.name, count: g.count, previewNames: g.previewNames })),
      };
    },

    'POST /api/classes/split': async (ctx) => {
      const u = requireUser(ctx);
      if (u.role !== ROLE_OWNER) fail(403, '这个操作仅超管可用');
      const b = ctx.body || {};
      let res;
      try { res = parseClassSplit(b.text); } catch (e) { fail(400, (e && e.message) || '解析失败'); }
      const cur = store.getClass(u.classId) || {};
      const school = 'school' in b ? str(b.school, 80) : (cur.school || '');
      const college = 'college' in b ? str(b.college, 80) : (cur.college || '');
      const grade = 'grade' in b ? str(b.grade, 40) : (cur.grade || '');
      const term = 'term' in b ? str(b.term, 40) : (cur.term || '');
      const existing = new Set(store.listMembershipsForUser(u.id).filter((m) => !m.cls.archived_at).map((m) => m.cls.name));
      const dup = res.groups.filter((g) => existing.has(g.name)).map((g) => g.name);
      if (dup.length) fail(409, `这些班级已经存在：${dup.join('、')}，请改名或先归档原班级`);
      const created = store.tx(() => {
        const out = [];
        for (const g of res.groups) {
          const classId = store.createClass({ name: g.name, school, college, grade, term });
          store.upsertMembership(u.id, classId, { role: ROLE_OWNER, permissions: {} });
          const added = store.importRoster(classId, g.rows).added;
          store.audit(classId, actorOf(u), 'class.split', `按年级名单自动分班：新建班级「${g.name}」，导入名单 ${added} 人`);
          out.push({ id: classId, name: g.name, added });
        }
        return out;
      });
      return { ok: true, created, skipped: res.skipped.slice(0, 50), skippedCount: res.skipped.length };
    },

    'POST /api/classes/:id/members': async (ctx) => {
      const u = requireUser(ctx);
      const { id, cls } = loadClass(ctx);
      requireOwnerOfClass(u, id);
      const b = ctx.body || {};
      const username = str(b.username, 32);
      const role = b.role === ROLE_OWNER ? ROLE_OWNER : ROLE_ADMIN;
      if (!username) fail(400, '请填写已有账号的用户名');
      const user = store.findUserByUsername(username);
      if (!user) fail(404, `没有找到账号「${username}」，请先用「新建账号」创建`);
      if (user.disabled) fail(400, '这个账号已被停用，不能加入班级');
      if (store.getMembership(user.id, id)) fail(409, `账号「${username}」已经在班级「${cls.name}」里了`);
      store.upsertMembership(user.id, id, { role, permissions: {} });
      store.audit(id, actorOf(u), 'account.addMember', `把已有账号 ${user.username}（${user.display_name}）加入班级，角色：${roleLabel(role)}`);
      return { ok: true };
    },

    'DELETE /api/classes/:id/members/:userId': async (ctx) => {
      const u = requireUser(ctx);
      const { id, cls } = loadClass(ctx);
      requireOwnerOfClass(u, id);
      const userId = Number(ctx.params.userId);
      const target = Number.isInteger(userId) && userId > 0 ? store.findUserById(userId) : null;
      const m = target ? store.getMembership(userId, id) : null;
      if (!target || !m) fail(404, '这个账号不在当前班级里');
      if (userId === u.id) fail(400, '不能把自己移出班级，可先把其他账号设为超管');
      if (m.role === ROLE_OWNER && store.countClassOwners(id) <= 1) fail(400, '每个班级至少保留一位超管');
      const others = store.membershipsOfUser(userId).filter((x) => x.classId !== id);
      if (!others.length) fail(400, '这个账号只属于当前班级；如需移除，请在账号列表里「删除账号」');
      store.tx(() => {
        store.deleteMembership(userId, id);
        if (Number(target.class_id) === id) {
          const next = others.find((x) => !x.archived_at) || others[0];
          store.updateUser(userId, { class_id: next.classId, role: next.role === ROLE_OWNER ? 'owner' : 'admin' });
        }
        store.audit(id, actorOf(u), 'account.removeMember', `把账号 ${target.username}（${target.display_name}）移出班级「${cls.name}」`);
      });
      return { ok: true };
    },

    /* ================= 账号 ================= */
    'GET /api/accounts': async (ctx) => {
      const u = requireUser(ctx);
      requireOwnerOfClass(u, u.classId);
      const accounts = store.listClassMembers(u.classId).map((row) => accountView(row, u.id));
      return { ok: true, accounts, permLabels: PERM_LABELS, adminDefaults: ADMIN_PERMS };
    },

    'POST /api/accounts': async (ctx) => {
      const u = requireUser(ctx);
      requireOwnerOfClass(u, u.classId);
      const b = ctx.body || {};
      const username = String(b.username || '').trim();
      const displayName = str(b.displayName, 32);
      const role = b.role === ROLE_OWNER ? ROLE_OWNER : ROLE_ADMIN;
      if (!USERNAME_RE.test(username)) fail(400, '账号需以字母开头，3–32 位，可用字母、数字、点、下划线、连字符');
      if (!displayName) fail(400, '请填写显示名（同学 / 班委看到的名字）');
      if (store.findUserByUsername(username)) fail(409, '这个账号已被使用，换一个');
      let rawPwd = typeof b.password === 'string' && b.password ? b.password : '';
      if (rawPwd) {
        const problem = passwordProblem(rawPwd);
        if (problem) fail(400, problem);
      }
      const initialPassword = rawPwd || randomPassword(12);
      const cleanPerms = role === ROLE_ADMIN ? sanitizePermissions(b.permissions) : {};
      let classIds = Array.isArray(b.classIds) ? [...new Set(b.classIds.map(Number).filter((n) => Number.isInteger(n) && n > 0))] : [];
      if (!classIds.length) classIds = [u.classId];
      if (!classIds.includes(u.classId)) classIds.unshift(u.classId);
      for (const cid of classIds) {
        const cls = store.getClass(cid);
        if (!cls) fail(400, `班级 #${cid} 不存在`);
        if (cls.archived_at) fail(400, `班级「${cls.name}」已归档，不能把账号加进去`);
        const m = store.getMembership(u.id, cid);
        if (!m || m.role !== ROLE_OWNER) fail(403, `你不是班级「${cls.name}」的超管，不能把账号加到那个班`);
      }
      const out = store.tx(() => {
        const userId = store.createUser({
          classId: classIds[0], username, displayName, passwordHash: hashPassword(initialPassword),
          role, mustChangePassword: true,
        });
        for (const cid of classIds) store.upsertMembership(userId, cid, { role, permissions: cleanPerms });
        store.audit(u.classId, actorOf(u), 'account.create', `新建账号 ${username}（${displayName}，${roleLabel(role)}），可管理 ${classIds.length} 个班；初始密码一次性显示`);
        return { userId };
      });
      const row = store.listClassMembers(u.classId).find((x) => x.userId === out.userId);
      return {
        ok: true,
        account: row ? accountView(row, u.id) : { userId: out.userId, username, displayName, role, roleLabel: roleLabel(role) },
        initialPassword,
        note: '初始密码只显示这一次，请转交给本人；本人首次登录后必须修改密码。',
      };
    },

    'PATCH /api/accounts/:id': async (ctx) => {
      const u = requireUser(ctx);
      requireOwnerOfClass(u, u.classId);
      const id = Number(ctx.params.id);
      const target = Number.isInteger(id) && id > 0 ? store.findUserById(id) : null;
      const m = target ? store.getMembership(id, u.classId) : null;
      if (!target || !m) fail(404, '账号不存在或不在当前班级');
      const b = ctx.body || {};
      const changes = [];
      const userPatch = {};
      if ('displayName' in b) {
        const displayName = str(b.displayName, 32);
        if (!displayName) fail(400, '显示名不能为空');
        if (displayName !== target.display_name) { changes.push(`显示名「${target.display_name}」→「${displayName}」`); userPatch.display_name = displayName; }
      }
      if ('username' in b) {
        const username = String(b.username || '').trim();
        if (username !== target.username) {
          if (!USERNAME_RE.test(username)) fail(400, '账号需以字母开头，3–32 位，可用字母、数字、点、下划线、连字符');
          const other = store.findUserByUsername(username);
          if (other && other.id !== id) fail(409, '这个账号已被使用，换一个');
          changes.push(`账号「${target.username}」→「${username}」`);
          userPatch.username = username;
        }
      }
      if ('disabled' in b) {
        const disabled = !!b.disabled;
        if (disabled && id === u.id) fail(400, '不能停用自己的账号');
        if (disabled !== !!target.disabled) { changes.push(disabled ? '停用账号' : '恢复账号'); userPatch.disabled = disabled; }
      }
      const newRole = 'role' in b ? (b.role === ROLE_OWNER ? ROLE_OWNER : ROLE_ADMIN) : m.role;
      if (newRole !== m.role) {
        if (m.role === ROLE_OWNER && newRole === ROLE_ADMIN && store.countClassOwners(u.classId) <= 1) {
          fail(400, '每个班级至少保留一位超管，先把其他账号设为超管再调整');
        }
        if (id === u.id && m.role === ROLE_OWNER && newRole === ROLE_ADMIN) fail(400, '不能把自己降为普通管理员');
        changes.push(`角色 ${roleLabel(m.role)} → ${roleLabel(newRole)}`);
      }
      let permChanged = false;
      if ('permissions' in b && newRole !== ROLE_OWNER) {
        const curPerm = normalizePermissions(m.role, m.permissions);
        const clean = sanitizePermissions(b.permissions);
        const merged = { ...curPerm, ...clean };
        const changedKeys = Object.keys(ADMIN_PERMS).filter((k) => merged[k] !== curPerm[k]);
        if (changedKeys.length) {
          permChanged = true;
          changes.push(`权限调整：${changedKeys.map((k) => `${PERM_LABELS[k]}${merged[k] ? '开' : '关'}`).join('、')}`);
        }
        b.__perm = merged;
      } else if ('permissions' in b && newRole === ROLE_OWNER) {
        permChanged = true; // 超管权限恒为全部，重置为默认
      }
      if (!Object.keys(userPatch).length && newRole === m.role && !permChanged) fail(400, '没有要保存的内容');
      store.tx(() => {
        if (Object.keys(userPatch).length) store.updateUser(id, userPatch);
        if (newRole !== m.role || permChanged) {
          const perms = newRole === ROLE_OWNER ? {} : (b.__perm || normalizePermissions(m.role, m.permissions));
          store.upsertMembership(id, u.classId, { role: newRole, permissions: perms });
          if (Number(target.class_id) === u.classId) store.updateUser(id, { role: newRole });
        }
        if (userPatch.disabled) store.deleteSessionsForUser(id);
        store.audit(u.classId, actorOf(u), 'account.update', `修改账号 ${userPatch.username || target.username}：${changes.join('、') || '更新资料'}`);
      });
      const row = store.listClassMembers(u.classId).find((x) => x.userId === id);
      return { ok: true, account: accountView(row, u.id) };
    },

    'POST /api/accounts/:id/reset-password': async (ctx) => {
      const u = requireUser(ctx);
      requireOwnerOfClass(u, u.classId);
      const id = Number(ctx.params.id);
      const target = Number.isInteger(id) && id > 0 ? store.findUserById(id) : null;
      const m = target ? store.getMembership(id, u.classId) : null;
      if (!target || !m) fail(404, '账号不存在或不在当前班级');
      if (id === u.id) fail(400, '修改自己的密码请到「设置 → 修改密码」');
      const initialPassword = randomPassword(12);
      store.tx(() => {
        store.updatePassword(id, hashPassword(initialPassword));
        store.updateUser(id, { must_change_password: true });
        store.deleteSessionsForUser(id);
        store.audit(u.classId, actorOf(u), 'account.resetPassword', `重置账号 ${target.username}（${target.display_name}）的密码为一次性初始密码，旧登录已全部失效`);
      });
      return { ok: true, initialPassword, note: '新密码只显示这一次；本人下次登录必须修改密码，其他设备已退出。' };
    },

    'DELETE /api/accounts/:id': async (ctx) => {
      const u = requireUser(ctx);
      requireOwnerOfClass(u, u.classId);
      const id = Number(ctx.params.id);
      const target = Number.isInteger(id) && id > 0 ? store.findUserById(id) : null;
      const m = target ? store.getMembership(id, u.classId) : null;
      if (!target || !m) fail(404, '账号不存在或不在当前班级');
      if (id === u.id) fail(400, '不能删除自己的账号');
      if (m.role === ROLE_OWNER && store.countClassOwners(u.classId) <= 1) fail(400, '每个班级至少保留一位超管，不能删除最后一位超管');
      const others = store.membershipsOfUser(id).filter((x) => x.classId !== u.classId);
      let deletedUser = false;
      store.tx(() => {
        if (others.length) {
          store.deleteMembership(id, u.classId);
          if (Number(target.class_id) === u.classId) {
            const next = others.find((x) => !x.archived_at) || others[0];
            store.updateUser(id, { class_id: next.classId, role: next.role === ROLE_OWNER ? 'owner' : 'admin' });
          }
          store.audit(u.classId, actorOf(u), 'account.delete', `把账号 ${target.username}（${target.display_name}）移出当前班级（仍管理其他班级）`);
        } else {
          store.deleteUser(id);
          deletedUser = true;
          store.audit(u.classId, actorOf(u), 'account.delete', `删除账号 ${target.username}（${target.display_name}），其登录会话一并失效`);
        }
      });
      return { ok: true, deletedUser };
    },
  };
}
