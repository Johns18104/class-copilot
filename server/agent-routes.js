/**
 * 智能体接入路由：
 * - POST /api/mcp：MCP JSON-RPC 入口。只认本机 key（data/agent.key，0600），只接受回环来源，带代理头一律 403；
 *   未生成密钥或演示模式一律 404；限流 300 次/分钟。
 * - GET /api/agent/status：登录后可看接入状态（不含任何密钥）。
 * 密钥不出现在任何响应、日志、审计里。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fail, readBody, sendJson, sendError } from './http.js';
import { createAgentTools } from './agent.js';
import { createMcpDispatcher, MCP_SERVER_NAME } from './mcp.js';
import { confirmDraft, DRAFT_KINDS, DRAFT_STATUS_LABELS } from './drafts.js';

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1', '::ffff:7f00:1']);
const PROXY_HEADERS = ['x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'forwarded', 'cf-connecting-ip', 'x-real-ip', 'true-client-ip', 'via'];
const RATE_WINDOW_MS = 60 * 1000;
const RATE_MAX = 300;
const MAX_BODY = 256 * 1024;

/** 读取本机智能体密钥；不存在或格式不对返回空串 */
export function readAgentKey(keyFile) {
  try {
    const k = fs.readFileSync(keyFile, 'utf8').trim();
    return /^[a-f0-9]{64}$/i.test(k) ? k : '';
  } catch {
    return '';
  }
}

/** 生成（或保留已有的）本机智能体密钥文件（0600）；返回 { created, key } */
export function ensureAgentKey(keyFile) {
  const existing = readAgentKey(keyFile);
  if (existing) {
    try { fs.chmodSync(keyFile, 0o600); } catch { /* Windows 等平台可忽略 */ }
    return { created: false, key: existing };
  }
  fs.mkdirSync(path.dirname(keyFile), { recursive: true });
  const key = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(keyFile, key + '\n', { mode: 0o600 });
  try { fs.chmodSync(keyFile, 0o600); } catch { /* ignore */ }
  return { created: true, key };
}

function sameKey(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

export function createAgentRoutes({ store, config, requireUser, version, demo = false, mailNotice = null, appBase = null }) {
  const keyFile = config.agent.keyFile;
  const tools = createAgentTools({ store, config, version });
  const mcp = createMcpDispatcher({ tools, version });
  let rateBucket = { start: 0, count: 0 };

  const isOwner = (u) => u.role === 'owner';
  const actorOf = (u) => ({ id: u.id, name: u.displayName });

  function draftView(d) {
    return {
      id: d.id, kind: d.kind, kindLabel: DRAFT_KINDS[d.kind] || d.kind,
      payload: d.payload, summary: d.summary, status: d.status,
      createdAt: d.createdAt, updatedAt: d.updatedAt,
      submittedAt: d.submittedAt, approvedAt: d.approvedAt, confirmedAt: d.confirmedAt,
      createdBy: d.createdBy,
    };
  }

  function loadDraft(ctx) {
    const u = requireUser(ctx);
    const id = Number(ctx.params.id);
    if (!Number.isInteger(id) || id <= 0) fail(404, '草稿不存在');
    const d = store.getAgentDraft(u.classId, id);
    if (!d) fail(404, '草稿不存在或已被处理');
    return { u, d };
  }

  function baseUrlOf(ctx) {
    if (typeof appBase === 'function') return appBase(ctx);
    return config.appUrl || `http://127.0.0.1:${config.port}`;
  }

  /** 校验草稿仍处于允许动作的状态；不允许时给出中文原因 */
  function requireStatus(d, allowed, actionLabel) {
    if (allowed.includes(d.status)) return;
    const label = DRAFT_STATUS_LABELS[d.status] || d.status;
    fail(409, `这张草稿当前是「${label}」，不能${actionLabel}`);
  }

  function auditDraft(u, action, d, suffix = '') {
    store.audit(u.classId, actorOf(u), action, `草稿 #${d.id}（${DRAFT_KINDS[d.kind] || d.kind}）：${d.summary}${suffix}`);
  }

  function rateOk() {
    const now = Date.now();
    if (now - rateBucket.start >= RATE_WINDOW_MS) {
      rateBucket = { start: now, count: 0 };
    }
    rateBucket.count += 1;
    return rateBucket.count <= RATE_MAX;
  }

  async function handleMcp(req, res) {
    if (demo) return sendError(res, 404, '演示模式下不提供智能体接口');
    if (req.method !== 'POST') {
      res.writeHead(405, { Allow: 'POST', 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: '只支持 POST' }));
      return;
    }
    const remote = req.socket.remoteAddress || '';
    if (!LOOPBACK.has(remote)) return sendError(res, 403, '仅允许本机访问智能体接口');
    if (PROXY_HEADERS.some((h) => req.headers[h] !== undefined)) {
      return sendError(res, 403, '拒绝经代理转发的智能体请求');
    }
    const key = readAgentKey(keyFile);
    if (!key) return sendError(res, 404, '本机智能体接入未启用（尚未生成密钥，可运行 node scripts/install-workbuddy.mjs）');
    const auth = String(req.headers.authorization || '');
    const m = /^Bearer\s+(\S+)\s*$/i.exec(auth);
    if (!m || !sameKey(m[1], key)) {
      res.writeHead(401, { 'WWW-Authenticate': 'Bearer', 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: '智能体密钥不正确' }));
      return;
    }
    if (!rateOk()) return sendError(res, 429, '智能体请求过于频繁，请稍后再试');

    let raw;
    try {
      raw = await readBody(req, MAX_BODY);
    } catch (err) {
      return sendError(res, err && err.status ? err.status : 400, err && err.message ? err.message : '请求体不合法');
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error：请求不是合法 JSON' } });
    }
    const out = await mcp.handleText(JSON.stringify(parsed));
    if (out === null) {
      // JSON-RPC 通知（无 id）：按 MCP Streamable HTTP 约定回 202 无内容
      res.writeHead(202, { 'Cache-Control': 'no-store' });
      res.end();
      return;
    }
    sendJson(res, 200, out);
  }

  const handlers = {
    'GET /api/agent/status': async (ctx) => {
      const u = requireUser(ctx);
      if (demo) {
        return { ok: true, enabled: false, local: false, demo: true, pendingDrafts: 0, pendingApprovals: 0, toolCount: 0 };
      }
      let pendingDrafts = 0;
      let pendingApprovals = 0;
      if (isOwner(u)) {
        const drafts = store.countAgentDraftsByStatus(u.classId);
        pendingDrafts = drafts.pending;
        pendingApprovals = drafts.submitted;
      } else {
        pendingDrafts = store.listAgentDrafts(u.classId).filter((d) => d.createdBy === u.id && d.status === 'pending').length;
      }
      return {
        ok: true,
        enabled: !!readAgentKey(keyFile),
        local: true,
        serverName: MCP_SERVER_NAME,
        toolCount: tools.definitions.length,
        pendingDrafts,
        pendingApprovals,
        version,
      };
    },

    /* ===================== 智能体草稿（网页「待确认」页用） ===================== */
    'GET /api/agent/drafts': async (ctx) => {
      const u = requireUser(ctx);
      if (demo) return { ok: true, isOwner: false, role: u.role, drafts: [] };
      const status = String(ctx.url.searchParams.get('status') || '');
      const all = store.listAgentDrafts(u.classId);
      const visible = isOwner(u) ? all : all.filter((d) => d.createdBy === u.id);
      const list = status ? visible.filter((d) => d.status === status) : visible.slice(0, 100);
      return { ok: true, isOwner: isOwner(u), role: u.role, drafts: list.map(draftView) };
    },

    'POST /api/agent/drafts/:id/submit': async (ctx) => {
      const { u, d } = loadDraft(ctx);
      requireStatus(d, ['pending'], '提交');
      if (d.createdBy !== u.id) fail(403, '只能提交自己账号生成的草稿');
      if (isOwner(u)) fail(400, '超管可以直接点「确认创建」执行，不需要提交审批');
      store.updateAgentDraft(d.id, { status: 'submitted', submittedBy: u.id, submittedAt: store.now() });
      auditDraft(u, 'agent.draft.submit', d, '（待超管审批）');
      return { ok: true, draft: draftView(store.getAgentDraft(u.classId, d.id)) };
    },

    'POST /api/agent/drafts/:id/confirm': async (ctx) => {
      const { u, d } = loadDraft(ctx);
      if (!isOwner(u)) fail(403, '普通管理员不能直接执行草稿，请点「提交，待超管确认」，由超管批准后生效');
      requireStatus(d, ['pending'], '确认');
      if (d.createdBy !== u.id) fail(409, '这张草稿由班委账号生成：需要班委先点「提交，待超管确认」，再由超管批准执行');
      const result = confirmDraft({ store, mailNotice, classId: u.classId, draft: d, actor: actorOf(u), baseUrl: baseUrlOf(ctx) });
      const now = store.now();
      store.updateAgentDraft(d.id, { status: 'confirmed', confirmedAt: now, approvedBy: u.id, approvedAt: now });
      auditDraft(u, 'agent.draft.confirm', d);
      return { ok: true, draft: draftView(store.getAgentDraft(u.classId, d.id)), result };
    },

    'POST /api/agent/drafts/:id/approve': async (ctx) => {
      const { u, d } = loadDraft(ctx);
      if (!isOwner(u)) fail(403, '只有超管可以批准草稿');
      requireStatus(d, ['submitted'], '批准');
      const result = confirmDraft({ store, mailNotice, classId: u.classId, draft: d, actor: actorOf(u), baseUrl: baseUrlOf(ctx) });
      const now = store.now();
      store.updateAgentDraft(d.id, { status: 'confirmed', confirmedAt: now, approvedBy: u.id, approvedAt: now });
      auditDraft(u, 'agent.draft.approve', d);
      return { ok: true, draft: draftView(store.getAgentDraft(u.classId, d.id)), result };
    },

    'POST /api/agent/drafts/:id/reject': async (ctx) => {
      const { u, d } = loadDraft(ctx);
      if (!isOwner(u)) fail(403, '只有超管可以驳回草稿');
      requireStatus(d, ['submitted'], '驳回');
      store.updateAgentDraft(d.id, { status: 'rejected', approvedBy: u.id, approvedAt: store.now() });
      auditDraft(u, 'agent.draft.reject', d);
      return { ok: true, draft: draftView(store.getAgentDraft(u.classId, d.id)) };
    },

    'POST /api/agent/drafts/:id/dismiss': async (ctx) => {
      const { u, d } = loadDraft(ctx);
      if (!isOwner(u) && d.createdBy !== u.id) fail(403, '只能忽略自己账号生成的草稿');
      requireStatus(d, ['pending', 'submitted', 'rejected'], '忽略');
      store.updateAgentDraft(d.id, { status: 'dismissed' });
      auditDraft(u, 'agent.draft.dismiss', d);
      return { ok: true, draft: draftView(store.getAgentDraft(u.classId, d.id)) };
    },
  };

  return { handlers, handleMcp, tools };
}
