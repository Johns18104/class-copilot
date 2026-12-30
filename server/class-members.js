/**
 * 班级成员与角色（0.12.0 多班级 + 两级账号）
 *
 * 角色只有两种：
 * - owner：超管（班长 / 辅导员）—— 全部权限；
 * - admin：普通管理员（班委）—— 按 ADMIN_PERMS 默认值与超管逐项开关。
 *
 * 本模块只放纯规则与权限判定（路由层共用）：
 * - normalizePermissions / hasPerm：计算某个成员在某个班的有效权限；
 * - accessFor(routeKey)：把「METHOD /api/路径」映射成需要的角色或权限项，越权一律 403；
 * - randomPassword：超管新建账号 / 重置密码时生成一次性初始密码。
 */
import crypto from 'node:crypto';

export const ROLE_OWNER = 'owner';
export const ROLE_ADMIN = 'admin';

/** 普通管理员（班委）可被逐项开关的权限；默认值按方案 §8.6 */
export const ADMIN_PERMS = {
  material: true,      // 纸质材料：查看任务与进度（班委端标记走任务专属入口）
  collect: true,       // 文档收集：看进度、看谁已交
  collectFiles: false, // 文档收集：下载 / 打包导出原文件（默认关闭）
  namecheck: true,     // 名单核查：核对 / 提交结果 / 识图 / 导出
  roster: true,        // 查看班级名单（本机含邮箱、手机；只读）
  lookup: true,        // 快捷检索：按基础字段查同学（不含邮箱 / 手机）
  draft: true,         // 生成通知 / 催办文案草稿并提交超管审批（两级确认）
  treehole: false,     // 匿名树洞：查看 / 备注 / 改状态 / 导出
  feedback: false,     // 信息确认：活动 / 反馈 / 汇总
  mail: false,         // 邮件发送记录与发信设置
};

export const PERM_LABELS = {
  material: '纸质材料（看任务与进度）',
  collect: '文档收集（看进度、看谁已交）',
  collectFiles: '文档收集：下载 / 打包原文件',
  namecheck: '名单核查（核对 / 提交 / 识图 / 导出）',
  roster: '查看班级名单（含邮箱、手机，只读）',
  lookup: '快捷检索同学（基础字段）',
  draft: '通知 / 催办草稿（提交后由超管批准）',
  treehole: '匿名树洞（备注 / 状态 / 导出）',
  feedback: '信息确认（活动 / 汇总）',
  mail: '邮件发送记录 / 发信设置',
};

/** 超管恒为全部权限；普通管理员按默认值 + 逐项开关覆盖 */
export function normalizePermissions(role, raw) {
  const out = {};
  if (role === ROLE_OWNER) {
    for (const k of Object.keys(ADMIN_PERMS)) out[k] = true;
    return out;
  }
  let over = {};
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) over = raw;
  else if (typeof raw === 'string' && raw.trim()) {
    try {
      const o = JSON.parse(raw);
      if (o && typeof o === 'object' && !Array.isArray(o)) over = o;
    } catch { /* 坏 JSON 按默认 */ }
  }
  for (const k of Object.keys(ADMIN_PERMS)) {
    out[k] = Object.prototype.hasOwnProperty.call(over, k) ? !!over[k] : ADMIN_PERMS[k];
  }
  return out;
}

/** 仅保留认识的权限项（boolean） */
export function sanitizePermissions(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const k of Object.keys(ADMIN_PERMS)) {
    if (Object.prototype.hasOwnProperty.call(raw, k)) out[k] = !!raw[k];
  }
  return out;
}

export function hasPerm(user, perm) {
  if (!user) return false;
  if (user.role === ROLE_OWNER) return true;
  return !!(user.permissions && user.permissions[perm]);
}

/* ===================== 路由权限映射 ===================== */

const ANY = 'any';           // 登录即可（含未登录公开接口：由处理函数自己校验）
const OWNER = 'owner';       // 仅超管

/** 公开接口：不登录也能访问（处理函数内部另有令牌 / 公开编号校验） */
const PUBLIC_KEYS = new Set([
  'GET /api/health',
  'GET /api/setup/status',
  'POST /api/setup',
  'POST /api/auth/login',
  'POST /api/auth/logout',
  'GET /api/fb/:token',
  'POST /api/fb/:token',
  'GET /api/t/:publicId',
  'POST /api/t/:publicId/posts',
  'GET /api/t/:publicId/wall',
  'GET /api/m/:publicId',
  'GET /api/m/:publicId/board',
  'POST /api/m/:publicId/tasks/:taskId/mark',
  'GET /api/s/class/:publicId',
  'POST /api/s/enter',
  'POST /api/s/leave',
  'GET /api/s/me',
  'POST /api/s/tasks/:id/files',
  'DELETE /api/s/files/:id',
  'GET /api/s/files/:id/download',
  'GET /api/notify/job/:token',
  'POST /api/notify/job/:token/receipt',
]);

/** 登录即可（任意角色），权限细节由处理函数自己判定 */
const STAFF_KEYS = new Set([
  'GET /api/auth/me',
  'POST /api/auth/change-password',
  'POST /api/auth/switch-class',
  'GET /api/agent/status',
  'GET /api/overview',
  'GET /api/classes',
  'POST /api/agent/drafts/:id/confirm',
  'POST /api/agent/drafts/:id/dismiss',
]);

/** 需要某个权限项（owner 恒通过；admin 按 permissions） */
const PERM_RULES = [
  [/^GET \/api\/collect\/tasks$/, 'collect'],
  [/^GET \/api\/collect\/tasks\/:id$/, 'collect'],
  [/^GET \/api\/collect\/files\/:id\/download$/, 'collectFiles'],
  [/^GET \/api\/collect\/tasks\/:id\/zip$/, 'collectFiles'],
  [/^GET \/api\/material\/panel$/, 'material'],
  [/^GET \/api\/roster$/, 'roster'],
  [/^GET \/api\/roster\/fields$/, 'roster'],
  [/^GET \/api\/lookup$/, 'lookup'],
  [/^GET \/api\/lookup\/member\/:id$/, 'lookup'],
  [/^GET \/api\/lookup\/files$/, 'lookup'],
  [/^GET \/api\/namecheck$/, 'namecheck'],
  [/^POST \/api\/namecheck\/text\/parse$/, 'namecheck'],
  [/^POST \/api\/namecheck\/tasks\/:id\/present$/, 'namecheck'],
  [/^POST \/api\/namecheck\/tasks\/:id\/extras$/, 'namecheck'],
  [/^POST \/api\/namecheck\/tasks\/:id\/dup$/, 'namecheck'],
  [/^POST \/api\/namecheck\/ocr$/, 'namecheck'],
  [/^POST \/api\/namecheck\/excel\/parse$/, 'namecheck'],
  [/^POST \/api\/namecheck\/tasks\/:id\/export-excel$/, 'namecheck'],
  [/^GET \/api\/treehole$/, 'treehole'],
  [/^GET \/api\/treehole\/summary$/, 'treehole'],
  [/^GET \/api\/treehole\/export$/, 'treehole'],
  [/^PATCH \/api\/treehole\/:id$/, 'treehole'],
  [/^DELETE \/api\/treehole\/:id$/, 'treehole'],
  [/^GET \/api\/mail\/meta$/, 'mail'],
  [/^GET \/api\/mail\/accounts$/, 'mail'],
  [/^GET \/api\/mail\/campaigns$/, 'mail'],
  [/^GET \/api\/mail\/campaigns\/:id$/, 'mail'],
  [/^GET \/api\/mail\/campaigns\/:id\/csv$/, 'mail'],
  [/^GET \/api\/mail\/sends$/, 'mail'],
  [/^GET \/api\/mail\/sends\/:id$/, 'mail'],
  [/^GET \/api\/agent\/drafts$/, 'draft'],
  [/^POST \/api\/agent\/drafts\/:id\/submit$/, 'draft'],
];

/** demo 专用接口（演示账号是超管，按 owner 走即可） */
export function accessFor(routeKey) {
  if (PUBLIC_KEYS.has(routeKey)) return ANY;
  if (STAFF_KEYS.has(routeKey)) return ANY;
  for (const [re, perm] of PERM_RULES) {
    if (re.test(routeKey)) return perm;
  }
  // 其余业务接口（建任务 / 改名单 / 账号 / 设置 / 日志 / 发信 / 审批等）一律仅超管
  return OWNER;
}

/** 首次登录（或被超管重置密码后）强制改密期间只放行这几个接口 */
export const FORCE_PASSWORD_ALLOW = new Set([
  'GET /api/health',
  'GET /api/auth/me',
  'POST /api/auth/logout',
  'POST /api/auth/change-password',
  'GET /api/setup/status',
]);

export const PERM_DENIED_MESSAGE = {
  material: '当前账号没有「纸质材料」权限，需要的话请找超管在「班级与账号」里开启',
  collect: '当前账号没有「文档收集」查看权限，需要的话请找超管开启',
  collectFiles: '当前账号没有下载收集原文件的权限（这是默认关闭的敏感权限），需要的话请找超管开启',
  namecheck: '当前账号没有「名单核查」权限，需要的话请找超管开启',
  roster: '当前账号没有查看班级名单的权限，需要的话请找超管开启',
  lookup: '当前账号没有「快捷检索」权限，需要的话请找超管开启',
  draft: '当前账号没有草稿权限，需要的话请找超管开启',
  treehole: '当前账号没有「匿名树洞」权限（默认仅超管可用），需要的话请找超管开启',
  feedback: '当前账号没有「信息确认」权限（默认仅超管可用），需要的话请找超管开启',
  mail: '当前账号没有邮件记录 / 发信设置权限（默认仅超管可用），需要的话请找超管开启',
};

/** 生成一次性初始密码：去掉易混淆字符，保证包含大小写、数字与符号 */
export function randomPassword(len = 12) {
  const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const lower = 'abcdefghijkmnpqrstuvwxyz';
  const digits = '23456789';
  const symbols = '!@#$%^&*';
  const all = upper + lower + digits + symbols;
  const pick = (s) => s[crypto.randomInt(s.length)];
  const chars = [pick(upper), pick(lower), pick(digits), pick(symbols)];
  while (chars.length < len) chars.push(pick(all));
  for (let i = chars.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join('');
}
