/**
 * 云端轻量版：本机侧的「上云告知与同意」+ 云端写入回拉（0.13.0）
 * - 首次发布前必须逐项勾选 4 项并点「我已知悉并同意」，写 cloud_consents 留痕；发布脚本没有有效同意记录会拒绝构建。
 * - 本机是主库，云端只承载 L1/L2 派生数据；云端白名单写入（纸质材料点选状态）通过 POST /api/cloud/pull 拉回合并。
 * - 同步令牌只保存在本机 data/cloud-sync.json（0600），接口不回显；云端只存它的 sha256 哈希。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fail } from './http.js';
import { ROLE_OWNER } from './class-members.js';

export const CLOUD_SCOPE_VERSION = '2026-12-30.1';

export const CLOUD_CONSENT_CHECKS = [
  { key: 'scope', title: '上云范围（L1 / L2）', text: '我已知悉上云的是：班级与同学名单（姓名、学号、宿舍、生源地省市、班级方向）、纸质材料任务与点选状态、文档收集进度（不含文件）、名单核查结果、已上墙树洞（昵称+内容+日期）、班委/超管账号（用户名、显示名、角色与登录密码哈希）。' },
  { key: 'l0', title: '绝不上云清单（L0）', text: '我已知悉以下数据永远不会进入云端：邮箱、手机号、身份证号等联系方式与证件；原始上传文件及其文件名；信息确认活动与逐人反馈；未上墙树洞原文与内部备注；邮件发送明细与逐人正文；SMTP 账号授权码、智能体密钥、会话密钥；审计日志明细与 IP；名单核查截图与原始 OCR；完整数据库与备份。' },
  { key: 'risk', title: '已知风险', text: '我已知悉：云端链接是公开 URL，拿到链接就能打开登录页（需账号密码）；云端由平台托管，平台运维/合规调取风险无法完全排除；云端只是派生副本，可能因沙箱重启/重新发布而丢失，界面会提示以本机为准；上云相当于委托处理学生个人信息，需遵守学校/学院规定并自行承担合规责任。' },
  { key: 'notify', title: '已向班级告知', text: '我承诺已向班级同学告知上云的数据范围与用途，并取得必要授权；同学提出退出时，我会撤回同意并下线云端数据（或重新发布不含该同学的名单）。' },
];

export const CLOUD_L0_ITEMS = [
  '原始上传文件及其文件名（政审表、档案、奖学金申请、作业等）',
  '邮箱、手机号、身份证号等联系方式 / 证件',
  '信息确认活动与逐人反馈 / 汇总',
  '未上墙树洞原文、内部备注与未读原文',
  '邮件发送明细、收件人、回执与逐人正文',
  'SMTP 账号密码 / 授权码、智能体密钥、会话密钥',
  '审计日志明细与 IP',
  '名单核查截图与原始 OCR',
  '完整数据库与备份',
];

export const CLOUD_SCOPE_ITEMS = [
  'L1 汇总：人数、进度、已交/未交统计、状态分布、核查结果计数',
  'L2a 公开：学校、学院、年级、班级、学期、任务标题/说明/截止/状态',
  'L2b 登录后可见：姓名、学号、宿舍、生源地省市、班级方向、纸质材料/收集状态、已上墙树洞（昵称+内容+日期）、班委账号（用户名/显示名/角色）',
];

export const CLASS_NOTICE_TEMPLATE = `【班级工作台云端版使用告知】
同学们好：为方便大家随时查看纸质材料收发进度、文档提交进度与树洞墙，班级工作台会发布一个云端轻量版页面（需要班委账号登录后才能看到班级信息）。
上云的内容仅限：姓名、学号、宿舍、生源地（省/市）、班级方向、纸质材料与文档提交的进度状态、已上墙的树洞（昵称+内容+日期）。
以下内容不会上云：邮箱、手机号、原始作业/申请文件、信息确认的逐人反馈、未上墙的树洞原文与备注、发信记录。
云端页面仅用于日常查看与纸质材料点选，完整信息仍只保存在班长本机。如你不希望自己的姓名等信息出现在云端页面，请私聊班长，我会撤回同意并调整名单。
`;

export function cloudNoticeText() {
  return {
    title: '班级工作台 · 云端轻量版上云告知书',
    scopeVersion: CLOUD_SCOPE_VERSION,
    scope: CLOUD_SCOPE_ITEMS,
    never: CLOUD_L0_ITEMS,
    checks: CLOUD_CONSENT_CHECKS.map((c) => ({ title: c.title, text: c.text })),
    footer: '本机是唯一主库；云端只是派生副本，只含 L1/L2 数据，可随时撤回同意并下线。',
  };
}

/** data/cloud-sync.json：同步令牌与最近一次回拉结果（0600；令牌永不回显给前端） */
export function syncFilePath(dataDir) {
  return path.join(dataDir, 'cloud-sync.json');
}
export function readCloudSync(dataDir) {
  try {
    const raw = fs.readFileSync(syncFilePath(dataDir), 'utf8');
    const obj = JSON.parse(raw);
    return obj && typeof obj === 'object' ? obj : null;
  } catch {
    return null;
  }
}
export function writeCloudSync(dataDir, obj) {
  fs.mkdirSync(dataDir, { recursive: true });
  const fp = syncFilePath(dataDir);
  fs.writeFileSync(fp, JSON.stringify(obj, null, 2), { mode: 0o600 });
  try { fs.chmodSync(fp, 0o600); } catch { /* Windows 可忽略 */ }
}

export function createCloudRoutes({ store, config, requireUser }) {
  const requireOwner = (ctx) => {
    const u = requireUser(ctx);
    if (u.role !== ROLE_OWNER) fail(403, '这个操作仅超管可用');
    return u;
  };
  const actorOf = (u) => ({ id: u.id, name: u.displayName });

  return {
    'GET /api/cloud/status': async (ctx) => {
      const u = requireOwner(ctx);
      const consent = store.getActiveCloudConsent(u.classId, CLOUD_SCOPE_VERSION);
      const sync = readCloudSync(config.dataDir);
      return {
        ok: true,
        scopeVersion: CLOUD_SCOPE_VERSION,
        consented: !!consent,
        consent: consent ? {
          id: consent.id, acceptedAt: consent.acceptedAt, acceptedByName: consent.acceptedByName, checks: consent.checks,
        } : null,
        checks: CLOUD_CONSENT_CHECKS,
        scope: CLOUD_SCOPE_ITEMS,
        never: CLOUD_L0_ITEMS,
        notice: cloudNoticeText(),
        classNotice: CLASS_NOTICE_TEMPLATE,
        syncConfigured: !!(sync && sync.token),
        syncInfo: sync ? {
          scopeVersion: sync.scopeVersion || '', createdAt: sync.createdAt || '', defaultUrl: sync.defaultUrl || '', lastPull: sync.lastPull || null,
        } : null,
      };
    },

    'POST /api/cloud/consent': async (ctx) => {
      const u = requireOwner(ctx);
      const b = ctx.body || {};
      const checks = b && typeof b.checks === 'object' && b.checks ? b.checks : {};
      const missing = CLOUD_CONSENT_CHECKS.filter((c) => checks[c.key] !== true);
      if (missing.length) fail(400, '请先逐项勾选全部 4 项告知内容，再点「我已知悉并同意」');
      if (b.scopeVersion && b.scopeVersion !== CLOUD_SCOPE_VERSION) fail(400, '上云范围版本已更新，请刷新页面重新阅读并确认');
      const clean = {};
      for (const c of CLOUD_CONSENT_CHECKS) clean[c.key] = true;
      const row = store.addCloudConsent(u.classId, { scopeVersion: CLOUD_SCOPE_VERSION, checks: clean, byId: u.id, byName: u.displayName });
      store.audit(u.classId, actorOf(u), 'cloud.consent', `同意本班 L1/L2 数据上云（范围版本 ${CLOUD_SCOPE_VERSION}），4 项告知已逐项勾选`);
      return { ok: true, consented: true, consent: { id: row.id, acceptedAt: row.acceptedAt, acceptedByName: row.acceptedByName, checks: row.checks } };
    },

    'POST /api/cloud/revoke': async (ctx) => {
      const u = requireOwner(ctx);
      const n = store.revokeCloudConsents(u.classId);
      store.audit(u.classId, actorOf(u), 'cloud.revoke', '撤回本班上云同意（云端已有数据需自行下线或删除）');
      return { ok: true, revoked: n };
    },

    'POST /api/cloud/pull': async (ctx) => {
      const u = requireOwner(ctx);
      const b = ctx.body || {};
      const sync = readCloudSync(config.dataDir);
      if (!sync || !sync.token) fail(400, '还没有生成同步令牌：请先在本机运行 node scripts/make-cloud-bundle.mjs 生成云端发布目录');
      let url = String(b.url || sync.defaultUrl || '').trim();
      if (!url) fail(400, '请填写云端地址（如 https://xxxx.workbuddy.cn）');
      let parsed;
      try { parsed = new URL(url); } catch { fail(400, '云端地址格式不正确'); }
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') fail(400, '云端地址只支持 http:// 或 https://');
      let res;
      try {
        const r = await fetch(new URL('/api/cloud/outbox?since=0', parsed).toString(), {
          headers: { Authorization: `Bearer ${sync.token}` },
          signal: AbortSignal.timeout(15000),
        });
        if (r.status === 401) fail(400, '云端地址或同步令牌不匹配（这可能是旧发布包，请重新生成并发布云端目录）');
        if (!r.ok) fail(400, `云端返回 ${r.status}，无法回拉`);
        res = await r.json();
      } catch (e) {
        if (e && e.status) throw e;
        fail(400, '连不上云端：' + ((e && e.message) || '网络错误'));
      }
      const items = Array.isArray(res && res.items) ? res.items : [];
      const summary = { total: items.length, applied: 0, same: 0, localNewer: 0, missing: 0 };
      const details = [];
      for (const it of items) {
        if (!it || it.kind !== 'material_mark') continue;
        let p = {};
        try { p = typeof it.payload === 'string' ? JSON.parse(it.payload) : (it.payload || {}); } catch { continue; }
        const out = store.applyCloudMaterialMark({
          classId: Number(p.classId), taskId: Number(p.taskId), rosterId: Number(p.rosterId),
          statusKey: String(p.statusKey || ''), statusId: Number(p.statusId) || 0,
          operator: String(p.operator || '').slice(0, 40), updatedAt: String(p.updatedAt || ''),
        });
        if (out.result === 'applied') summary.applied += 1;
        else if (out.result === 'same') summary.same += 1;
        else if (out.result === 'local-newer') { summary.localNewer += 1; details.push({ type: 'conflict', ...p }); }
        else { summary.missing += 1; details.push({ type: 'missing', reason: out.result, ...p }); }
      }
      sync.lastPull = { at: store.now(), summary };
      writeCloudSync(config.dataDir, sync);
      store.audit(u.classId, actorOf(u), 'cloud.pull', `回拉云端写入：共 ${summary.total} 条，应用 ${summary.applied}、相同 ${summary.same}、本机较新（冲突保留本机）${summary.localNewer}、缺失 ${summary.missing}`);
      return { ok: true, summary, details: details.slice(0, 30) };
    },
  };
}
