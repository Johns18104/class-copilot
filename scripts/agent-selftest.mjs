#!/usr/bin/env node
/**
 * 本机智能体（MCP）自测：用临时 DATA_DIR + 临时密钥，不碰真实数据。
 *
 * 覆盖：
 *  A. 未生成密钥 → /api/mcp 404；错误密钥 401；代理头 403；GET 405；演示模式 404
 *  B. 服务启动 → HTTP 初始化班级与示例数据（收集/纸质/树洞/名单核查）→ 走 stdio 桥
 *     initialize / tools/list / tools/call 全部工具
 *  C. 断言所有工具输出、审计里没有邮箱/手机号/树洞原文；审计写入 agent.<tool>
 *  C2. 草稿工具（draft_collect_task / draft_material_task / draft_mail_notice / draft_treehole_note / draft_urge）
 *  D. GET /api/agent/status 不含密钥；install-workbuddy.mjs 合并 mcp.json 并保留其它服务、坏 JSON 不覆盖
 *  D2. 草稿确认生效 + 两级确认（班委提交 → 超管批准 / 驳回 / 忽略）
 *  I. 云端轻量版：同意校验 → 打包扫描 → 云端登录/点选 → outbox 回拉合并 → 撤回
 *  E. 末尾验证限流 429（300 次/分钟）
 * 全通过退出 0；有失败打印明细并退出 1。
 */
import fs from 'node:fs';
import net from 'node:net';
import tls from 'node:tls';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { ensureAgentKey } from '../server/agent-routes.js';
import { hashPassword } from '../server/security.js';
import { treeholeCare, treeholeMailHtml } from '../server/treehole.js';
import { MAIL_FROM_NAME, mailFooterText, mailBrandFooterText } from '../server/mail.js';
import { mailFooter } from '../server/notify.js';
import { buildMessage } from '../server/smtp.js';
import { parseXlsx, buildXlsx } from '../server/xlsx.js';

const smtpFixture = JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'testdata', 'smtp-test-cert.json'), 'utf8'));

/** 本机假 SMTP 服务器（TLS，仅测试用；记录每封邮件的信封收件人与原始报文） */
function startFakeSmtp() {
  const received = [];
  const server = tls.createServer({
    key: Buffer.from(smtpFixture.keyB64, 'base64'),
    cert: Buffer.from(smtpFixture.certB64, 'base64'),
  }, (sock) => {
    let buf = '';
    let inData = false;
    let dataLines = [];
    let rcpts = [];
    let mailFrom = '';
    let authStep = 0;
    const send = (line) => sock.write(line + '\r\n');
    send('220 fake.smtp.local ESMTP');
    sock.on('error', () => {});
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let idx;
      while ((idx = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        if (inData) {
          if (line === '.') {
            inData = false;
            received.push({ mailFrom, rcpts: rcpts.slice(), raw: dataLines.join('\r\n') });
            rcpts = [];
            dataLines = [];
            send('250 2.0.0 OK queued');
          } else {
            dataLines.push(line.startsWith('..') ? line.slice(1) : line);
          }
          continue;
        }
        if (authStep === 1) { authStep = 2; send('334 UGFzc3dvcmQ6'); continue; }
        if (authStep === 2) { authStep = 0; send('235 2.7.0 Authentication successful'); continue; }
        const up = line.toUpperCase();
        if (up.startsWith('EHLO') || up.startsWith('HELO')) {
          send('250-fake.smtp.local');
          send('250 AUTH LOGIN PLAIN');
        } else if (up === 'AUTH LOGIN') {
          authStep = 1;
          send('334 VXNlcm5hbWU6');
        } else if (up.startsWith('MAIL FROM:')) {
          mailFrom = line;
          send('250 2.1.0 OK');
        } else if (up.startsWith('RCPT TO:')) {
          const m = /<([^>]+)>/.exec(line);
          rcpts.push(m ? m[1] : line.replace(/^RCPT TO:\s*/i, ''));
          send('250 2.1.5 OK');
        } else if (up === 'DATA') {
          inData = true;
          dataLines = [];
          send('354 End data with <CR><LF>.<CR><LF>');
        } else if (up === 'QUIT') {
          send('221 Bye');
          sock.end();
        } else if (up === 'RSET') {
          rcpts = [];
          send('250 OK');
        } else {
          send('250 OK');
        }
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        received,
        close: () => new Promise((res) => { try { server.close(() => res()); } catch { res(); } }),
      });
    });
  });
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-agent-selftest-'));
const dataDir = path.join(tmp, 'data');
const keyFile = path.join(dataDir, 'agent.key');

let pass = 0;
const failures = [];
function ok(cond, name, extra) {
  if (cond) { pass += 1; }
  else { failures.push(name + (extra ? `：${extra}` : '')); console.error(`✗ ${name}${extra ? '：' + extra : ''}`); }
}
function eq(actual, expected, name) {
  ok(actual === expected, name, `期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
    s.on('error', reject);
  });
}

function makeJar() {
  return {
    cookie: '',
    update(res) {
      const list = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
      for (const c of list) {
        const pair = String(c).split(';')[0];
        const i = pair.indexOf('=');
        if (i > 0) this.cookie = pair;
      }
    },
  };
}

const port = await freePort();
const base = `http://127.0.0.1:${port}`;
const admin = makeJar();

async function call(jar, method, p, body, headers = {}) {
  const h = { ...headers };
  if (jar && jar.cookie) h.Cookie = jar.cookie;
  let payload;
  if (body !== undefined && body !== null) {
    if (Buffer.isBuffer(body)) { payload = body; h['Content-Type'] = h['Content-Type'] || 'application/octet-stream'; }
    else { payload = JSON.stringify(body); h['Content-Type'] = 'application/json'; }
  }
  const res = await fetch(base + p, { method, headers: h, body: payload });
  if (jar) jar.update(res);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* ignore */ }
  return { status: res.status, json, text };
}

function startServer(extraEnv = {}) {
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server/index.js'], {
    cwd: root,
    env: {
      ...process.env, DATA_DIR: dataDir, PORT: String(port), HOST: '127.0.0.1', CC_AGENT_KEY_FILE: keyFile,
      CC_TREEHOLE_COOLDOWN_MS: '0', CC_SMTP_INTERVAL_MS: '1', CC_SMTP_FAILOVER_MS: '1', CC_SMTP_INSECURE_TLS: '1', ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d.toString(); });
  child.stderr.on('data', (d) => { out += d.toString(); });
  return { child, getOut: () => out };
}

async function waitHealth(timeoutMs = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const r = await fetch(base + '/api/health');
      if (r.ok) return true;
    } catch { /* retry */ }
    await sleep(120);
  }
  return false;
}

async function waitHealthAt(baseUrl, timeoutMs = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const r = await fetch(baseUrl + '/api/health');
      if (r.ok) return true;
    } catch { /* retry */ }
    await sleep(120);
  }
  return false;
}

class Bridge {
  constructor(env) {
    this.lines = [];
    this.stderr = '';
    this.waiters = [];
    this.buf = '';
    this.proc = spawn(process.execPath, [path.join(root, 'mcp', 'index.mjs')], {
      cwd: root, env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.proc.stdout.on('data', (d) => {
      this.buf += d.toString();
      let idx;
      while ((idx = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, idx).trim();
        this.buf = this.buf.slice(idx + 1);
        if (!line) continue;
        let msg = null;
        try { msg = JSON.parse(line); } catch { msg = { raw: line }; }
        const w = this.waiters.shift();
        if (w) w(msg); else this.lines.push(msg);
      }
    });
    this.proc.stderr.on('data', (d) => { this.stderr += d.toString(); });
  }
  next(timeoutMs = 8000) {
    if (this.lines.length) return Promise.resolve(this.lines.shift());
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('等待桥响应超时；stderr=' + this.stderr.slice(0, 400))), timeoutMs);
      this.waiters.push((m) => { clearTimeout(timer); resolve(m); });
    });
  }
  sendRaw(text) { this.proc.stdin.write(text + '\n'); }
  async send(msg) {
    this.sendRaw(JSON.stringify(msg));
    return this.next();
  }
  async callTool(name, args = {}) {
    const r = await this.send({ jsonrpc: '2.0', id: 'call-' + Math.random().toString(36).slice(2, 8), method: 'tools/call', params: { name, arguments: args } });
    let data = null;
    try { data = JSON.parse(r.result.content[0].text); } catch { /* ignore */ }
    return { raw: r, data, text: r.result?.content?.[0]?.text || '', isError: !!(r.result && r.result.isError) };
  }
  close() { try { this.proc.stdin.end(); } catch { /* ignore */ } try { this.proc.kill(); } catch { /* ignore */ } }
}

let server = null;
let bridge = null;
const extraProcs = [];
const extraCleanup = [];
const allToolTexts = [];

try {
  /* ===================== A. 未生成密钥 ===================== */
  server = startServer();
  ok(await waitHealth(), '服务启动（/api/health）', server.getOut().slice(-300));
  let r = await call(null, 'GET', '/api/agent/status');
  eq(r.status, 401, '未登录不能看 /api/agent/status');

  r = await call(null, 'POST', '/api/mcp', { jsonrpc: '2.0', id: 1, method: 'ping' }, { Authorization: 'Bearer ' + 'a'.repeat(64) });
  eq(r.status, 404, '未生成密钥时 /api/mcp 返回 404');

  /* 生成密钥（无需重启服务：每次请求读文件） */
  const keyInfo = ensureAgentKey(keyFile);
  ok(keyInfo.created && /^[a-f0-9]{64}$/.test(keyInfo.key), 'ensureAgentKey 生成 64 位十六进制密钥');
  const agentKey = keyInfo.key;
  const mode = (fs.statSync(keyFile).mode & 0o777).toString(8);
  ok(mode === '600' || process.platform === 'win32', '密钥文件权限 0600', '实际 ' + mode);
  const keyAgain = ensureAgentKey(keyFile);
  ok(!keyAgain.created && keyAgain.key === agentKey, '重复 ensureAgentKey 沿用已有密钥');

  r = await call(null, 'GET', '/api/mcp');
  eq(r.status, 405, 'GET /api/mcp 返回 405');

  r = await call(null, 'POST', '/api/mcp', { jsonrpc: '2.0', id: 1, method: 'ping' });
  eq(r.status, 401, '无 Bearer 返回 401');
  r = await call(null, 'POST', '/api/mcp', { jsonrpc: '2.0', id: 1, method: 'ping' }, { Authorization: 'Bearer ' + 'b'.repeat(64) });
  eq(r.status, 401, '错误密钥返回 401');
  r = await call(null, 'POST', '/api/mcp', { jsonrpc: '2.0', id: 1, method: 'ping' }, { Authorization: 'Bearer ' + agentKey, 'X-Forwarded-For': '127.0.0.1' });
  eq(r.status, 403, '带代理头时返回 403');
  r = await call(null, 'POST', '/api/mcp', Buffer.from('{"jsonrpc":'), { Authorization: 'Bearer ' + agentKey, 'Content-Type': 'application/json' });
  eq(r.status, 400, '非法 JSON 返回 400（-32700）');
  eq(r.json?.error?.code, -32700, '非法 JSON 错误码 -32700');

  r = await call(null, 'POST', '/api/mcp', { jsonrpc: '2.0', id: 1, method: 'ping' }, { Authorization: 'Bearer ' + agentKey });
  eq(r.status, 200, '正确密钥 ping 返回 200');
  ok(r.json && r.json.jsonrpc === '2.0' && r.json.id === 1 && typeof r.json.result === 'object', 'ping 返回 JSON-RPC result');

  r = await call(null, 'POST', '/api/mcp', { jsonrpc: '2.0', id: 2, method: 'nope/x' }, { Authorization: 'Bearer ' + agentKey });
  eq(r.json?.error?.code, -32601, '未知方法返回 -32601');
  r = await call(null, 'POST', '/api/mcp', { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'not_a_tool', arguments: {} } }, { Authorization: 'Bearer ' + agentKey });
  eq(r.json?.error?.code, -32602, '未知工具返回 -32602');
  r = await call(null, 'POST', '/api/mcp', { jsonrpc: '2.0', method: 'notifications/initialized' }, { Authorization: 'Bearer ' + agentKey });
  eq(r.status, 202, '通知（无 id）返回 202 无内容');
  r = await call(null, 'POST', '/api/mcp', [{ jsonrpc: '2.0', id: 1, method: 'ping' }], { Authorization: 'Bearer ' + agentKey });
  eq(r.json?.error?.code, -32600, '批量请求返回 -32600');

  /* ===================== B. 初始化示例数据（走 HTTP） ===================== */
  const rosterText = [
    'M2026001 张三 zhangsan@example.com 13900000001',
    'M2026002 李四 lisi@example.com 13900000002',
    'M2026003 王五 wangwu@example.com 13900000003',
    'M2026004 赵六 zhaoliu@example.com 13900000004',
    'M2026005 张三 zhangsan2@example.com 13900000005',
  ].join('\n');
  r = await call(admin, 'POST', '/api/setup', {
    school: '测试大学', college: '测试学院', grade: '2026级', className: '测试1班', term: '2026-2027学年第一学期',
    admin: { username: 'banzhang', displayName: '测试班长', password: 'Passw0rd!2026' },
    rosterText,
  });
  ok(r.status === 200 && r.json?.ok, 'HTTP 初始化班级', r.text.slice(0, 200));
  const publicId = r.json.class.publicId;
  ok(!!publicId, '拿到班级 publicId');

  // 班委（普通管理员 role=admin）账号：直接写入临时库，用于两级确认测试
  const TMP_DB = path.join(dataDir, 'class-copilot.db');
  const wbDb = new DatabaseSync(TMP_DB);
  const classRow = wbDb.prepare('SELECT id FROM classes ORDER BY id LIMIT 1').get();
  wbDb.prepare('INSERT INTO users (class_id, username, display_name, password_hash, role, created_at) VALUES (?,?,?,?,?,?)')
    .run(classRow.id, 'banwei', '测试班委', hashPassword('Banwei2026!'), 'admin', new Date().toISOString());
  wbDb.close();

  r = await call(admin, 'POST', '/api/collect/tasks', { title: '提交开题报告', description: '请上传 PDF', deadline: '2026-12-31T15:00:00+08:00' });
  ok(r.status === 200 && r.json?.ok, '创建收集任务', r.text.slice(0, 200));
  const collectTaskId = r.json.task.id;

  // 张三（M2026001）上传一份文件
  const rosterRes = await call(admin, 'GET', '/api/roster');
  const roster = rosterRes.json.roster;
  eq(roster.length, 5, '名单 5 人');
  const zhang = roster.find((x) => x.studentNo === 'M2026001');
  const studentJar = makeJar();
  r = await call(studentJar, 'POST', '/api/s/enter', { publicId, rosterId: zhang.id });
  ok(r.status === 200 && r.json?.ok, '同学免登录进入', r.text.slice(0, 200));
  r = await call(studentJar, 'POST', `/api/s/tasks/${collectTaskId}/files?filename=${encodeURIComponent('开题报告.pdf')}`, Buffer.from('%PDF-1.4\n% selftest file\n'), { 'Content-Type': 'application/octet-stream' });
  ok(r.status === 200 && r.json?.ok, '同学上传开题报告.pdf', r.text.slice(0, 200));

  r = await call(admin, 'POST', '/api/material/tasks', { type: 'collect', title: '收体检表', notice: '交纸质体检表', deadline: '12月31日' });
  ok(r.status === 200 && r.json?.ok, '创建纸质材料任务（收集）', r.text.slice(0, 200));
  const materialId = r.json.taskId;
  const board = (await call(null, 'GET', `/api/m/${publicId}/board?taskId=${materialId}`)).json.board;
  const doneStatus = board.statuses.find((s) => s.key === 's_done');
  ok(!!doneStatus, '纸质任务内置已交状态存在');
  for (const idx of [0, 1]) {
    r = await call(null, 'POST', `/api/m/${publicId}/tasks/${materialId}/mark`, { rosterId: board.students[idx].rosterId, statusId: doneStatus.id, operator: '测试班委' });
    ok(r.status === 200 && r.json?.ok, `标记第 ${idx + 1} 位同学已交`, r.text.slice(0, 120));
  }
  r = await call(admin, 'POST', '/api/material/tasks', { type: 'other', title: '领教材' });
  ok(r.status === 200 && r.json?.ok, '创建纸质材料任务（其他）', r.text.slice(0, 200));
  const otherMaterialId = r.json.taskId;

  r = await call(null, 'POST', `/api/t/${publicId}/posts`, { content: '最近有点焦虑，晚上睡不着', share: false });
  ok(r.status === 200 && r.json?.ok, '树洞投递（仅班长可见）', r.text.slice(0, 200));
  r = await call(null, 'POST', `/api/t/${publicId}/posts`, { content: '今天好开心，谢谢班长', share: true });
  ok(r.status === 200 && r.json?.ok && r.json.share === true && r.json.nick, '树洞投递（上墙，生成昵称）', r.text.slice(0, 200));

  r = await call(admin, 'POST', '/api/namecheck/tasks', { title: '入党申请核对' });
  ok(r.status === 200 && r.json?.ok, '创建名单核查任务', r.text.slice(0, 200));
  const ncId = r.json.task.id;
  r = await call(admin, 'POST', `/api/namecheck/tasks/${ncId}/present`, { candidates: [{ name: '张三', sid: 'M2026001' }, { name: '李四' }, { name: '王五' }], source: '文本' });
  ok(r.status === 200 && r.json?.ok, '名单核查录入 3 人', r.text.slice(0, 200));

  /* ===================== C. 走 stdio 桥调用工具 ===================== */
  bridge = new Bridge({ CC_URL: base, CC_KEY_FILE: keyFile });
  let m = await bridge.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'selftest', version: '1.0.0' } } });
  eq(m.result?.protocolVersion, '2025-06-18', 'initialize 协商协议版本 2025-06-18');
  ok(m.result?.serverInfo?.name === 'class-copilot' && m.result?.capabilities?.tools, 'initialize 返回 serverInfo 与 tools 能力');
  ok(typeof m.result?.instructions === 'string' && m.result.instructions.includes('草稿'), 'initialize 带使用说明');

  // 通知不应有响应：先发通知，再用 ping 验证下一条响应就是 ping（id=2）
  bridge.sendRaw(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }));
  await sleep(150);
  bridge.sendRaw(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }));
  m = await bridge.next();
  eq(m.id, 2, 'notifications/initialized 不产生响应，下一条即 ping');
  ok(m.result && typeof m.result === 'object', 'ping 通过桥返回 result');

  m = await bridge.send({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
  const toolNames = (m.result?.tools || []).map((t) => t.name).sort();
  eq(toolNames.length, 21, 'tools/list 返回 21 个工具');
  for (const n of ['get_class_info', 'get_overview', 'list_tasks', 'collect_progress', 'material_progress', 'mail_summary', 'who_missing', 'treehole_unread', 'namecheck_summary', 'namecheck_ocr_prompts', 'get_drafts', 'draft_collect_task', 'draft_material_task', 'draft_mail_notice', 'draft_treehole_note', 'draft_namecheck_batch', 'draft_urge']) {
    ok(toolNames.includes(n), '工具存在：' + n);
  }
  ok((m.result?.tools || []).every((t) => t.description && t.inputSchema && t.inputSchema.type === 'object'), '每个工具都有 description 与 object inputSchema');

  // 工具逐项
  let t = await bridge.callTool('get_class_info');
  allToolTexts.push(t.text);
  ok(!t.isError && t.data.class?.name === '测试1班' && t.data.rosterCount === 5, 'get_class_info 班级名与人数');
  eq(t.data.notifyEmailConfigured, false, 'get_class_info notifyEmailConfigured=false');
  ok(t.data.class?.school === '测试大学' && t.data.version === '0.13.3', 'get_class_info 学校与版本');

  t = await bridge.callTool('get_overview');
  allToolTexts.push(t.text);
  eq(t.data.collect?.openTasks, 1, 'get_overview 进行中收集任务 1');
  eq(t.data.collect?.missingTotal, 4, 'get_overview 收集未交 4');
  eq(t.data.material?.openTasks, 2, 'get_overview 纸质任务 2');
  eq(t.data.material?.pendingTotal, 3 + 5, 'get_overview 纸质待处理 3(收集)+5(其他未点选)');
  eq(t.data.treehole?.unread, 2, 'get_overview 未读树洞 2');
  eq(t.data.drafts?.pending, 0, 'get_overview 待确认草稿 0');

  t = await bridge.callTool('list_tasks');
  allToolTexts.push(t.text);
  eq(t.data.count, 3, 'list_tasks 共 3 个任务');
  ok(t.data.tasks.some((x) => x.kind === 'collect' && x.id === collectTaskId && x.total === 5 && x.done === 1 && x.pending === 4), 'list_tasks 收集任务进度 1/5');
  const matCollectItem = t.data.tasks.find((x) => x.kind === 'material' && x.id === materialId);
  ok(matCollectItem && matCollectItem.done === 2 && matCollectItem.pending === 3 && matCollectItem.typeLabel === '收集', 'list_tasks 纸质收集 2/5');
  const matOtherItem = t.data.tasks.find((x) => x.kind === 'material' && x.id === otherMaterialId);
  ok(matOtherItem && matOtherItem.done === null && matOtherItem.pending === 5 && matOtherItem.typeLabel === '其他', 'list_tasks 纸质其他任务 done=null、pending=未点选 5');
  t = await bridge.callTool('list_tasks', { kind: 'collect' });
  allToolTexts.push(t.text);
  eq(t.data.count, 1, 'list_tasks kind=collect 只返回 1 个');
  t = await bridge.callTool('list_tasks', { kind: 'bad' });
  ok(t.isError && /kind/.test(t.text), 'list_tasks 非法 kind 返回可懂错误');
  allToolTexts.push(t.text);

  t = await bridge.callTool('collect_progress', { taskId: collectTaskId });
  allToolTexts.push(t.text);
  eq(t.data.total, 5, 'collect_progress total=5');
  eq(t.data.submitted, 1, 'collect_progress submitted=1');
  eq(t.data.missing, 4, 'collect_progress missing=4');
  eq(t.data.byType?.doc, 1, 'collect_progress pdf 计入 doc 1');
  ok(t.data.missingStudents.length === 4 && !t.data.missingStudents.some((s) => s.name === '张三' && s.studentNo === 'M2026001'), 'collect_progress 已交的张三不在未交名单');
  ok(t.data.submittedStudents.length === 1 && t.data.submittedStudents[0].fileCount === 1, 'collect_progress 已交名单含文件数 1');
  t = await bridge.callTool('collect_progress', { taskId: 9999 });
  ok(t.isError && /9999/.test(t.text), 'collect_progress 不存在的任务返回可懂错误');
  allToolTexts.push(t.text);
  t = await bridge.callTool('collect_progress', {});
  ok(t.isError && /taskId/.test(t.text), 'collect_progress 缺 taskId 提示需要 taskId');
  allToolTexts.push(t.text);

  t = await bridge.callTool('material_progress', { taskId: materialId });
  allToolTexts.push(t.text);
  eq(t.data.total, 5, 'material_progress total=5');
  eq(t.data.marked, 2, 'material_progress marked=2');
  eq(t.data.unmarked, 3, 'material_progress unmarked=3');
  const doneCount = t.data.statusCounts.find((s) => s.key === 's_done');
  const missingCount = t.data.statusCounts.find((s) => s.key === 's_missing');
  ok(doneCount && doneCount.count === 2 && doneCount.isDone === true, 'material_progress 已交状态 2 人');
  ok(missingCount && missingCount.count === 3 && missingCount.isDone === false, 'material_progress 未交状态 3 人');
  eq(t.data.task?.closedReason, null, 'material_progress 进行中 closedReason=null');
  t = await bridge.callTool('material_progress', { taskId: otherMaterialId });
  allToolTexts.push(t.text);
  ok(t.data.total === 5 && t.data.marked === 0 && t.data.unmarked === 5 && t.data.statusCounts.length === 0, 'material_progress 其他类任务无内置状态、未点选 5');

  t = await bridge.callTool('mail_summary');
  allToolTexts.push(t.text);
  ok(Array.isArray(t.data.mailSends) && t.data.mailSends.length === 0, 'mail_summary 无邮件时 mailSends=[]');
  ok(Array.isArray(t.data.confirmCampaigns) && Array.isArray(t.data.notifyJobs), 'mail_summary 返回三类数组');

  t = await bridge.callTool('who_missing', { kind: 'collect', taskId: collectTaskId });
  allToolTexts.push(t.text);
  eq(t.data.count, 4, 'who_missing collect 4 人');
  ok(!t.data.students.some((s) => s.name === '张三' && s.studentNo === 'M2026001'), 'who_missing collect 不含已交的 M2026001');
  t = await bridge.callTool('who_missing', { kind: 'collect', title: '开题报告' });
  allToolTexts.push(t.text);
  eq(t.data.count, 4, 'who_missing 按标题片段找到收集任务');
  t = await bridge.callTool('who_missing', { kind: 'material', taskId: materialId });
  allToolTexts.push(t.text);
  eq(t.data.count, 3, 'who_missing material 3 人未交');
  t = await bridge.callTool('who_missing', { kind: 'material', title: '收体检表' });
  allToolTexts.push(t.text);
  eq(t.data.count, 3, 'who_missing 按标题找到纸质任务');
  t = await bridge.callTool('who_missing', { kind: 'material', taskId: otherMaterialId });
  allToolTexts.push(t.text);
  eq(t.data.count, 5, 'who_missing 其他类任务未点选 5 人');
  t = await bridge.callTool('who_missing', { kind: 'collect', title: '不存在的任务名' });
  ok(t.isError, 'who_missing 找不到任务返回错误');
  allToolTexts.push(t.text);

  t = await bridge.callTool('treehole_unread');
  allToolTexts.push(t.text);
  eq(t.data.unreadTotal, 2, 'treehole_unread 未读 2');
  ok(t.data.posts.length === 2 && t.data.posts[0].content === '今天好开心，谢谢班长', 'treehole_unread 最新在前');
  const care1 = t.data.posts.find((p) => p.content.includes('焦虑'));
  const care2 = t.data.posts.find((p) => p.content.includes('开心'));
  ok(care1?.care?.level === 'concern' && care2?.care?.level === 'normal', 'treehole_unread 关怀分级：焦虑=concern、开心=normal');
  ok(t.data.careCounts?.concern === 1 && t.data.careCounts?.normal === 1, 'treehole_unread 返回 careCounts 汇总');
  eq(treeholeCare('真的不想活了，撑不下去').level, 'crisis', 'treeholeCare 高危词判 crisis');
  eq(treeholeCare('最近有点焦虑，晚上睡不着').level, 'concern', 'treeholeCare 负面情绪判 concern');
  eq(treeholeCare('今天食堂的饭挺好吃').level, 'normal', 'treeholeCare 普通内容判 normal');
  ok(/不是心理诊断/.test(treeholeCare('想死').tip || ''), 'treeholeCare crisis 提示写明不是心理诊断');
  // 网页管理端接口也带 care 分级（未读项显示标签用）
  r = await call(admin, 'GET', '/api/treehole');
  const thPosts = r.json?.posts || [];
  ok(thPosts.find((p) => p.content.includes('焦虑'))?.care?.level === 'concern'
    && thPosts.find((p) => p.content.includes('开心'))?.care?.level === 'normal', 'GET /api/treehole 每条留言带 care 分级');
  ok(!('note' in t.data.posts[0]), 'treehole_unread 不返回内部备注');
  t = await bridge.callTool('treehole_unread', { limit: 1 });
  allToolTexts.push(t.text);
  ok(t.data.posts.length === 1 && t.data.truncated === true, 'treehole_unread limit=1 截断标记');

  t = await bridge.callTool('namecheck_summary');
  allToolTexts.push(t.text);
  ok(t.data.task?.id === ncId && t.data.task?.title === '入党申请核对', 'namecheck_summary 默认取进行中任务');
  ok(t.data.task?.stats?.total === 5 && t.data.task?.stats?.found === 3 && t.data.task?.stats?.missing === 2, 'namecheck_summary 5/3/2');
  ok(t.data.task?.missingCount === 2, 'namecheck_summary missingCount=2');
  ok(Array.isArray(t.data.tasks) && t.data.tasks.length === 1, 'namecheck_summary 附任务列表');

  t = await bridge.callTool('namecheck_ocr_prompts', { taskId: ncId });
  allToolTexts.push(t.text);
  ok(t.data.askStudentNo === true && t.data.prompt.includes('学号'), 'namecheck_ocr_prompts 有重名时要求带学号');
  ok(!/张三|李四|王五|赵六/.test(t.text), 'namecheck_ocr_prompts 不返回任何名单姓名');
  ok(!/M2026\d{3}/.test(t.text), 'namecheck_ocr_prompts 不返回学号');

  t = await bridge.callTool('get_drafts');
  allToolTexts.push(t.text);
  ok(t.data.count === 0 && Array.isArray(t.data.drafts), 'get_drafts 当前为空');

  /* ===================== C2. 草稿工具（不直接写业务数据） ===================== */
  // 收集任务草稿：非法输入给可懂错误
  t = await bridge.callTool('draft_collect_task', {});
  ok(t.isError && /任务名称/.test(t.text), 'draft_collect_task 缺 title 报错');
  allToolTexts.push(t.text);
  t = await bridge.callTool('draft_collect_task', { title: '坏时间', deadline: '不是时间' });
  ok(t.isError && /截止时间/.test(t.text), 'draft_collect_task 坏 deadline 报错');
  allToolTexts.push(t.text);
  t = await bridge.callTool('draft_collect_task', { title: '坏类型', allowTypes: ['exe'] });
  ok(t.isError && /文件类型/.test(t.text), 'draft_collect_task 非法 allowTypes 报错');
  allToolTexts.push(t.text);

  t = await bridge.callTool('draft_collect_task', { title: '提交实验报告', description: 'PDF 版实验报告', deadline: '2026-12-31T23:59:00+08:00', allowTypes: ['doc', 'image'], maxMb: 30 });
  allToolTexts.push(t.text);
  const collectDraftId = t.data?.draftId;
  ok(!t.isError && collectDraftId > 0 && t.data.kind === 'collect_task' && t.data.status === 'pending' && t.data.applied === false, 'draft_collect_task 生成草稿 pending 未生效');
  ok(/提交实验报告/.test(t.data?.summary || '') && /待确认/.test(t.data?.nextStep || ''), '草稿摘要与下一步提示齐全');
  t = await bridge.callTool('get_drafts');
  allToolTexts.push(t.text);
  ok(t.data.count === 1 && t.data.drafts[0].id === collectDraftId, 'get_drafts 列出 1 张草稿');
  t = await bridge.callTool('list_tasks', { kind: 'collect' });
  allToolTexts.push(t.text);
  eq(t.data.count, 1, '草稿未确认前不产生收集任务');

  // 纸质材料任务草稿：默认状态由系统自动加，自定义状态按草稿写入
  t = await bridge.callTool('draft_material_task', { type: 'bad', title: 'x' });
  ok(t.isError && /收集 \/ 发放 \/ 其他/.test(t.text), 'draft_material_task 非法 type 报错');
  allToolTexts.push(t.text);
  t = await bridge.callTool('draft_material_task', { type: 'collect', title: '过期自动关闭', autoCloseAt: '2020-01-01T00:00:00+08:00' });
  ok(t.isError && /晚于现在/.test(t.text), 'draft_material_task 过去时间自动关闭报错');
  allToolTexts.push(t.text);
  t = await bridge.callTool('draft_material_task', { type: 'collect', title: '坏颜色', statuses: [{ label: '代交', color: 'pink' }] });
  ok(t.isError && /颜色/.test(t.text), 'draft_material_task 非法颜色报错');
  allToolTexts.push(t.text);
  const futureIso = new Date(Date.now() + 3 * 86400 * 1000).toISOString();
  t = await bridge.callTool('draft_material_task', {
    type: 'collect', title: '收实验报告纸质版', deadline: '12月31日', autoCloseAt: futureIso,
    statuses: [{ label: '代交', color: 'blue', isDone: true }, { label: '缺材料', color: 'red' }],
  });
  allToolTexts.push(t.text);
  const materialDraftId = t.data?.draftId;
  ok(!t.isError && materialDraftId > 0 && /纸质材料任务/.test(t.data?.summary || ''), 'draft_material_task 生成草稿');
  ok(/代交/.test(t.data?.summary || '') && /缺材料/.test(t.data?.summary || ''), '草稿摘要列出自定义状态');

  // 邮件通知草稿
  t = await bridge.callTool('draft_mail_notice', { subject: '', body: 'x' });
  ok(t.isError && /主题/.test(t.text), 'draft_mail_notice 缺主题报错');
  allToolTexts.push(t.text);
  t = await bridge.callTool('draft_mail_notice', { subject: '测试', body: 'x', targets: ['张三'] });
  ok(t.isError && /重名/.test(t.text), 'draft_mail_notice 重名需带学号报错');
  allToolTexts.push(t.text);
  t = await bridge.callTool('draft_mail_notice', { subject: '测试', body: 'x', targets: ['查无此人'] });
  ok(t.isError && /找不到/.test(t.text), 'draft_mail_notice 名单外姓名报错');
  allToolTexts.push(t.text);
  t = await bridge.callTool('draft_mail_notice', { subject: '提交实验报告提醒', body: '请于下周三前提交实验报告。', targets: ['李四', '王五'] });
  allToolTexts.push(t.text);
  const mailDraftId = t.data?.draftId;
  ok(!t.isError && mailDraftId > 0 && /2 位同学/.test(t.data?.summary || ''), 'draft_mail_notice 生成草稿（解析 2 位收件人）');
  t = await bridge.callTool('draft_mail_notice', { subject: '全班通知', body: '明天开班会。' });
  allToolTexts.push(t.text);
  const allMailDraftId = t.data?.draftId;
  ok(!t.isError && /全班/.test(t.data?.summary || ''), 'draft_mail_notice 不传 targets 表示全班');
  // 全班草稿随后忽略掉，避免影响后续计数
  let rr0 = await call(admin, 'POST', `/api/agent/drafts/${allMailDraftId}/dismiss`, {});
  ok(rr0.status === 200 && rr0.json?.draft?.status === 'dismissed', '忽略全班通知草稿');

  // 树洞备注草稿
  const thList = await bridge.callTool('treehole_unread');
  allToolTexts.push(thList.text);
  const thPostId = thList.data.posts[thList.data.posts.length - 1].id;
  t = await bridge.callTool('draft_treehole_note', { postId: thPostId, markStatus: 'bad' });
  ok(t.isError && /markStatus/.test(t.text), 'draft_treehole_note 非法状态报错');
  allToolTexts.push(t.text);
  t = await bridge.callTool('draft_treehole_note', { postId: 99999, note: 'x' });
  ok(t.isError && /99999/.test(t.text), 'draft_treehole_note 留言不存在报错');
  allToolTexts.push(t.text);
  t = await bridge.callTool('draft_treehole_note', { postId: thPostId, note: '已关注，明天找同学聊聊', markStatus: 'done' });
  allToolTexts.push(t.text);
  const treeholeDraftId = t.data?.draftId;
  ok(!t.isError && treeholeDraftId > 0 && /树洞留言/.test(t.data?.summary || ''), 'draft_treehole_note 生成草稿');
  const dbTh = new DatabaseSync(TMP_DB);
  const thRow0 = dbTh.prepare('SELECT status, note FROM treehole_posts WHERE id = ?').get(thPostId);
  dbTh.close();
  ok(thRow0.status === 'unread' && !thRow0.note, '草稿未确认前树洞留言未被修改');

  // 名单核查录入草稿（增强 C：识图结果入草稿）
  t = await bridge.callTool('draft_namecheck_batch', {});
  ok(t.isError && /taskId/.test(t.text), 'draft_namecheck_batch 缺 taskId 报错');
  allToolTexts.push(t.text);
  t = await bridge.callTool('draft_namecheck_batch', { taskId: 99999, names: ['赵六'] });
  ok(t.isError && /99999/.test(t.text), 'draft_namecheck_batch 核对任务不存在报错');
  allToolTexts.push(t.text);
  t = await bridge.callTool('draft_namecheck_batch', { taskId: ncId, names: [] });
  ok(t.isError && /名字/.test(t.text), 'draft_namecheck_batch 空 names 报错');
  allToolTexts.push(t.text);
  t = await bridge.callTool('draft_namecheck_batch', { taskId: ncId, names: ['李四', '赵六', '孙七', '张三'] });
  allToolTexts.push(t.text);
  const ncDraftId = t.data?.draftId;
  ok(!t.isError && ncDraftId > 0 && t.data.kind === 'namecheck_batch' && t.data.applied === false, 'draft_namecheck_batch 生成草稿 pending 未生效');
  const ncSummary = t.data?.summary || '';
  ok(/新增核对 1 人/.test(ncSummary) && /已核对过 1 人/.test(ncSummary) && /名单外 1 人/.test(ncSummary) && /待确认同名 1 个/.test(ncSummary) && /还差 1 人/.test(ncSummary), '名单核查草稿摘要：新增1 / 已核对1 / 名单外1 / 待确认同名1 / 还差1', ncSummary);
  const dbNc0 = new DatabaseSync(TMP_DB);
  const ncRow0 = dbNc0.prepare('SELECT checked, extras, dup_pending FROM namecheck_tasks WHERE id = ?').get(ncId);
  dbNc0.close();
  ok(JSON.parse(ncRow0.checked).length === 3 && JSON.parse(ncRow0.extras).length === 0, '草稿未确认前名单核查任务未被修改（已核对仍 3 人）');
  t = await bridge.callTool('draft_namecheck_batch', { taskId: ncId, names: '钱八 M2026999\n周九' });
  allToolTexts.push(t.text);
  ok(!t.isError && /2 个名字/.test(t.data?.summary || '') && /名单外 2 人/.test(t.data?.summary || ''), 'draft_namecheck_batch 支持文本形式 names（逐行姓名/学号）');
  const ncDraftId2 = t.data?.draftId;
  r = await call(admin, 'POST', `/api/agent/drafts/${ncDraftId2}/dismiss`, {});
  ok(r.status === 200 && r.json?.draft?.status === 'dismissed', '忽略第二张名单核查草稿');

  // 提醒正文（只返回文本、不落库）
  t = await bridge.callTool('draft_urge', { kind: 'collect', taskId: collectTaskId });
  allToolTexts.push(t.text);
  ok(!t.isError && t.data.sent === false && /未交提醒/.test(t.data?.message || '') && t.data.missingCount === 4, 'draft_urge 收集任务返回提醒正文 4 人');
  ok(t.data.targets.includes('李四') && t.data.targets.includes('王五') && t.data.targets.includes('赵六') && t.data.targets.length === 4, 'draft_urge 只列未交同学姓名（李四/王五/赵六/另一位张三）');
  t = await bridge.callTool('draft_urge', { kind: 'material', taskId: materialId });
  allToolTexts.push(t.text);
  ok(!t.isError && t.data.hasTargets === true && /纸质材料收集提醒/.test(t.data?.message || '') && t.data.missingCount === 3, 'draft_urge 纸质任务返回提醒正文 3 人');
  t = await bridge.callTool('draft_urge', { kind: 'bad', taskId: 1 });
  ok(t.isError, 'draft_urge 非法 kind 报错');
  allToolTexts.push(t.text);

  /* ===================== D. 不泄露 + 审计 + 状态 + 安装脚本 ===================== */
  const joined = allToolTexts.join('\n');
  ok(!/example\.com/.test(joined), '所有工具输出不含邮箱');
  ok(!/139000000/.test(joined), '所有工具输出不含手机号');
  ok(!joined.includes(agentKey), '所有工具输出不含本机 key');

  r = await call(admin, 'GET', '/api/agent/status');
  ok(r.status === 200 && r.json?.enabled === true && r.json?.local === true && r.json?.toolCount === 21, 'agent/status 已启用且 21 个工具');
  ok(r.json?.pendingDrafts === 5 && r.json?.pendingApprovals === 0, 'agent/status pendingDrafts=5 pendingApprovals=0', JSON.stringify(r.json));
  ok(!r.text.includes(agentKey), 'agent/status 响应不含密钥');

  r = await call(admin, 'GET', '/api/audit');
  const entries = r.json?.entries || [];
  for (const name of ['get_class_info', 'get_overview', 'list_tasks', 'collect_progress', 'material_progress', 'mail_summary', 'who_missing', 'treehole_unread', 'namecheck_summary', 'namecheck_ocr_prompts', 'get_drafts', 'draft_collect_task', 'draft_material_task', 'draft_mail_notice', 'draft_treehole_note', 'draft_namecheck_batch', 'draft_urge']) {
    ok(entries.some((e) => e.action === 'agent.' + name), '审计存在 agent.' + name);
  }
  const agentAudit = entries.filter((e) => String(e.action).startsWith('agent.'));
  ok(agentAudit.some((e) => /^ok=true/.test(e.detail) && /返回 \d+ 条/.test(e.detail)), '审计 detail 记 ok 与条数');
  ok(agentAudit.some((e) => /^ok=false/.test(e.detail)), '工具出错时也记审计 ok=false');
  const auditText = entries.map((e) => `${e.action} ${e.detail}`).join('\n');
  ok(!/example\.com/.test(auditText) && !/139000000/.test(auditText), '审计不含邮箱手机');
  ok(!auditText.includes('焦虑') && !auditText.includes('谢谢班长'), '审计不含树洞原文');
  ok(!auditText.includes(agentKey), '审计不含密钥');

  // 演示模式下 /api/mcp 404（同一进程内 cc_demo=1 走演示实例）
  r = await call(null, 'POST', '/api/mcp', { jsonrpc: '2.0', id: 1, method: 'ping' }, { Authorization: 'Bearer ' + agentKey, Cookie: 'cc_demo=1' });
  eq(r.status, 404, '演示模式下 /api/mcp 返回 404');

  // 安装脚本：合并 mcp.json 保留其它服务 + 复制技能
  const mcpFile = path.join(tmp, 'wb', 'mcp.json');
  const skillsDir = path.join(tmp, 'wb', 'skills');
  fs.mkdirSync(path.dirname(mcpFile), { recursive: true });
  fs.writeFileSync(mcpFile, JSON.stringify({ mcpServers: { other: { command: 'x', args: [] } }, theme: 'dark' }, null, 2));
  const installKey = path.join(tmp, 'install', 'agent.key');
  const ins = spawnSync(process.execPath, [
    path.join(root, 'scripts', 'install-workbuddy.mjs'),
    '--mcp-file', mcpFile, '--skills-dir', skillsDir, '--key-file', installKey, '--url', base,
  ], { cwd: root, encoding: 'utf8', env: { ...process.env } });
  eq(ins.status, 0, 'install-workbuddy.mjs 退出码 0', (ins.stderr || ins.stdout || '').slice(0, 300));
  const written = JSON.parse(fs.readFileSync(mcpFile, 'utf8'));
  ok(written.mcpServers?.other?.command === 'x' && written.theme === 'dark', 'mcp.json 保留其它服务与字段');
  const cc = written.mcpServers?.['class-copilot'];
  ok(cc && path.isAbsolute(cc.command) && Array.isArray(cc.args) && cc.args[0] === path.join(root, 'mcp', 'index.mjs'), 'mcp.json 写入 class-copilot（绝对路径 command 与 args）');
  ok(cc?.env?.CC_URL === base && cc?.env?.CC_KEY_FILE === installKey, 'mcp.json env 写入 CC_URL 与 CC_KEY_FILE');
  ok(fs.existsSync(mcpFile + '.bak'), 'mcp.json 覆盖前有 .bak 备份');
  ok(fs.existsSync(path.join(skillsDir, 'class-copilot-agent', 'SKILL.md')), '技能 SKILL.md 已复制');
  const installMode = fs.existsSync(installKey) ? (fs.statSync(installKey).mode & 0o777).toString(8) : '';
  // Windows 的 chmod 只影响只读位，0600 在 NTFS 上读回来恒为 666；与上面 keyFile 的断言口径一致
  ok(fs.existsSync(installKey) && (installMode === '600' || process.platform === 'win32'), '安装脚本生成 0600 密钥文件', '实际 ' + installMode);
  ok(!ins.stdout.includes(fs.readFileSync(installKey, 'utf8').trim()), '安装脚本不打印密钥内容');

  // 坏 JSON：不覆盖、退出码 1
  const badFile = path.join(tmp, 'wb', 'bad.json');
  fs.writeFileSync(badFile, '{ not json');
  const bad = spawnSync(process.execPath, [
    path.join(root, 'scripts', 'install-workbuddy.mjs'),
    '--mcp-file', badFile, '--skills-dir', skillsDir, '--key-file', installKey, '--url', base,
  ], { cwd: root, encoding: 'utf8' });
  eq(bad.status, 1, '坏 JSON 时安装脚本退出码 1');
  eq(fs.readFileSync(badFile, 'utf8'), '{ not json', '坏 JSON 时原文件未被改动');
  ok(/class-copilot/.test(bad.stdout + bad.stderr), '坏 JSON 时打印手动合并片段');

  /* ===================== D2. 草稿确认生效 + 两级确认 ===================== */
  const banwei = makeJar();
  r = await call(banwei, 'POST', '/api/auth/login', { username: 'banwei', password: 'Banwei2026!' });
  ok(r.status === 200 && r.json?.user?.role === 'admin', '班委账号登录（role=admin）', r.text.slice(0, 160));

  // 模拟两张草稿由班委账号生成（本机 MCP 默认以超管身份写入；这里直接改临时库 created_by）
  let dbw = new DatabaseSync(TMP_DB);
  const banweiId = dbw.prepare("SELECT id FROM users WHERE username = 'banwei'").get().id;
  dbw.prepare('UPDATE agent_drafts SET created_by = ? WHERE id IN (?, ?)').run(banweiId, mailDraftId, treeholeDraftId);
  dbw.close();

  r = await call(banwei, 'GET', '/api/agent/drafts');
  ok(r.status === 200 && r.json?.isOwner === false && r.json?.drafts?.length === 2, '班委只看到自己账号的 2 张草稿', JSON.stringify({ n: r.json?.drafts?.length }));
  ok(!r.text.includes('example.com') && !/139000000/.test(r.text), '草稿列表不含邮箱手机');
  ok(!r.text.includes(agentKey), '草稿列表不含本机 key');

  r = await call(banwei, 'POST', `/api/agent/drafts/${mailDraftId}/confirm`, {});
  eq(r.status, 403, '班委不能直接确认执行（403）');
  ok(/提交/.test(r.json?.error || ''), '提示班委走提交审批');
  r = await call(banwei, 'POST', `/api/agent/drafts/${collectDraftId}/submit`, {});
  eq(r.status, 403, '班委不能提交超管生成的草稿（403）');
  r = await call(admin, 'POST', `/api/agent/drafts/${mailDraftId}/confirm`, {});
  eq(r.status, 409, '超管不能对班委草稿点 confirm，应走批准（409）');

  r = await call(banwei, 'POST', `/api/agent/drafts/${mailDraftId}/submit`, {});
  ok(r.status === 200 && r.json?.draft?.status === 'submitted', '班委提交通知草稿 → submitted', r.text.slice(0, 160));
  r = await call(banwei, 'POST', `/api/agent/drafts/${treeholeDraftId}/submit`, {});
  ok(r.status === 200 && r.json?.draft?.status === 'submitted', '班委提交树洞备注草稿 → submitted');
  r = await call(admin, 'GET', '/api/agent/status');
  ok(r.json?.pendingDrafts === 3 && r.json?.pendingApprovals === 2, '超管角标：待确认 3 / 待审批 2', JSON.stringify(r.json));

  r = await call(banwei, 'POST', `/api/agent/drafts/${treeholeDraftId}/approve`, {});
  eq(r.status, 403, '班委不能批准草稿（403）');
  r = await call(admin, 'POST', `/api/agent/drafts/${treeholeDraftId}/reject`, {});
  ok(r.status === 200 && r.json?.draft?.status === 'rejected', '超管驳回草稿 → rejected');
  r = await call(banwei, 'POST', `/api/agent/drafts/${treeholeDraftId}/dismiss`, {});
  ok(r.status === 200 && r.json?.draft?.status === 'dismissed', '被驳回后班委可忽略');
  r = await call(admin, 'POST', `/api/agent/drafts/${treeholeDraftId}/approve`, {});
  eq(r.status, 409, '已忽略的草稿不能再批准（409）');
  dbw = new DatabaseSync(TMP_DB);
  const thRow1 = dbw.prepare('SELECT status, note FROM treehole_posts WHERE id = ?').get(thPostId);
  dbw.close();
  ok(thRow1.status === 'unread' && !thRow1.note, '被驳回/忽略的树洞草稿没有修改留言');

  // 超管批准通知草稿 → 真正创建发送记录与待发任务
  r = await call(admin, 'POST', `/api/agent/drafts/${mailDraftId}/approve`, {});
  ok(r.status === 200 && r.json?.draft?.status === 'confirmed', '超管批准通知草稿 → confirmed', r.text.slice(0, 200));
  const mailSendId = r.json?.result?.sendId;
  ok(mailSendId > 0 && r.json?.result?.toSend === 2 && r.json?.result?.jobId > 0, '批准后创建邮件批次与待发任务（2 人）', JSON.stringify(r.json?.result || {}));
  r = await call(admin, 'GET', '/api/mail/sends');
  const noticeSend = (r.json?.sends || []).find((x) => x.id === mailSendId);
  ok(noticeSend && noticeSend.kind === 'notice' && noticeSend.subject === '提交实验报告提醒' && noticeSend.total === 2 && noticeSend.channel === 'workbuddy', '发送记录：普通通知、主题正确、2 人、WorkBuddy 通道', JSON.stringify(noticeSend ? { k: noticeSend.kind, s: noticeSend.subject, t: noticeSend.total, c: noticeSend.channel } : null));
  r = await call(admin, 'GET', `/api/mail/sends/${mailSendId}`);
  ok(r.status === 200 && (r.json?.items || r.json?.send?.items || []).length === 2, '发送明细含 2 位收件人');

  // 回归：网页「发通知」接口在抽出共享发送逻辑后仍正常
  r = await call(admin, 'POST', '/api/mail/notices', { subject: '网页发通知回归', body: '请大家查看群通知。', rosterIds: [roster[1].id] });
  ok(r.status === 200 && r.json?.send?.total === 1 && r.json?.job?.id > 0, '网页「发通知」接口回归正常（1 人，WorkBuddy 通道）', r.text.slice(0, 200));
  r = await call(admin, 'POST', '/api/mail/notices', { subject: '缺收件人', body: 'x', rosterIds: [] });
  eq(r.status, 400, '网页「发通知」缺收件人返回 400');
  // 发件人显示名与统一落款（SMTP / WorkBuddy AI 邮箱一致）
  {
    const demoCls = { school: '示例大学', college: '示例学院', grade: '2026级', name: '示例1班' };
    const foot = mailFooterText(demoCls);
    ok(MAIL_FROM_NAME === 'ClassCopilot邮件通知', '发件人显示名固定为 ClassCopilot邮件通知', MAIL_FROM_NAME);
    ok(foot.includes('ClassCopilot邮件通知') && foot.includes('WorkBuddy代发') && foot.includes('示例大学 示例学院 2026级 示例1班'), '统一落款含品牌名、WorkBuddy代发与班级信息', foot);
    ok(mailFooter(demoCls) === foot, 'WorkBuddy AI 邮箱落款与 SMTP 落款完全一致', mailFooter(demoCls));
    ok(mailBrandFooterText().includes('ClassCopilot邮件通知') && mailBrandFooterText().includes('WorkBuddy代发'), '树洞等无班级落款含品牌名与 WorkBuddy代发', mailBrandFooterText());
    const raw = buildMessage({ fromName: MAIL_FROM_NAME, fromAddress: 'sender@example.com', toAddress: 'to@example.com', subject: '测试主题', html: '<p>hi</p>' });
    const b64 = Buffer.from(MAIL_FROM_NAME, 'utf8').toString('base64');
    ok(raw.includes('From: =?UTF-8?B?' + b64 + '?= <sender@example.com>'), 'SMTP 报文 From 头带 ClassCopilot邮件通知 显示名', raw.split('\r\n')[0]);
    ok(treeholeMailHtml({ content: '测试留言', share: true, nick: '开心苹果' }).includes('WorkBuddy代发'), '树洞提醒邮件 HTML 含 WorkBuddy代发落款');
  }

  // 0.13.2 投递方式：普通通知 / 未交提醒 BCC 合并 1 封；信息确认 / 确认提醒逐人一封；SMTP 实测 BCC
  {
    // —— WorkBuddy AI 邮箱：普通通知任务 delivery=bcc ——
    const jobsRes = await call(admin, 'GET', '/api/notify/jobs');
    const noticeJob = (jobsRes.json?.jobs || []).find((j) => j.id === noticeSend.jobId);
    ok(noticeJob && noticeJob.kind === 'mail_notice' && noticeJob.delivery === 'bcc', 'AI 邮箱普通通知任务 kind=mail_notice / delivery=bcc', JSON.stringify(noticeJob && { k: noticeJob.kind, d: noticeJob.delivery }));
    let r5 = await call(admin, 'POST', '/api/mail/notices', { subject: '多收件人通知 BCC', body: '统一通知正文，所有人收到同一封。', rosterIds: [roster[1].id, roster[2].id] });
    ok(r5.status === 200 && r5.json?.send?.total === 2 && r5.json?.job?.delivery === 'bcc' && r5.json?.send?.channel === 'workbuddy', '多收件人普通通知只生成 1 条 BCC 任务（2 人）', r5.text.slice(0, 200));
    let dbj = new DatabaseSync(TMP_DB);
    const jrow = dbj.prepare('SELECT token, kind, targets, subject, message FROM notify_jobs WHERE id = ?').get(r5.json.job.id);
    dbj.close();
    const jtg = await call(null, 'GET', `/api/notify/job/${jrow.token}`);
    ok(jtg.status === 200 && jtg.json?.job?.delivery === 'bcc' && jtg.json?.job?.kind === 'mail_notice' && jtg.json?.job?.targets?.length === 2 && jtg.json?.job?.targets?.some((t) => t.email === 'lisi@example.com') && jtg.json?.job?.targets?.some((t) => t.email === 'wangwu@example.com'), '执行器拉取普通通知：delivery=bcc，2 位收件人邮箱都在 targets', jtg.text.slice(0, 240));
    ok((jtg.json?.job?.footer || '').includes('WorkBuddy代发') && jtg.json?.job?.subject === '多收件人通知 BCC', '普通通知任务带原文主题与统一落款');

    // —— 收集任务未交提醒：只给未交名单中的人，BCC 合并 1 封 ——
    const rmList = await call(admin, 'GET', `/api/collect/tasks/${collectTaskId}/remind`);
    ok(rmList.status === 200 && rmList.json?.targets?.length === 4 && !rmList.json.targets.some((t) => t.rosterId === zhang.id), '提醒名单只含未交 4 人（不含已交的张三）', JSON.stringify((rmList.json?.targets || []).map((t) => t.name)));
    let rRem = await call(admin, 'POST', `/api/collect/tasks/${collectTaskId}/notify`, { channel: 'email', message: '请尽快提交开题报告', targetIds: [roster[1].id, roster[2].id] });
    ok(rRem.status === 200 && rRem.json?.job?.kind === 'remind' && rRem.json?.job?.delivery === 'bcc' && rRem.json?.job?.targets?.length === 2 && rRem.json?.job?.targets?.every((t) => t.rosterId !== zhang.id), '未交提醒邮箱任务：delivery=bcc，只含选中的未交同学（2 人）', rRem.text.slice(0, 200));
    let rRemAll = await call(admin, 'POST', `/api/collect/tasks/${collectTaskId}/notify`, { channel: 'email', message: '请尽快提交开题报告' });
    ok(rRemAll.status === 200 && rRemAll.json?.job?.targets?.length === 4 && !rRemAll.json?.job?.targets?.some((t) => t.rosterId === zhang.id) && rRemAll.json?.job?.delivery === 'bcc', '未交提醒不传目标时默认全部未交 4 人、delivery=bcc');
    const rRemBad = await call(admin, 'POST', `/api/collect/tasks/${collectTaskId}/notify`, { channel: 'email', message: 'x', targetIds: [zhang.id] });
    eq(rRemBad.status, 400, '未交提醒混入已交同学返回 400');

    // —— SMTP 假服务器实测：普通通知 1 封 BCC；信息确认逐人 2 封；反馈提交不再发信 ——
    const fakeSmtp = await startFakeSmtp();
    try {
      let r = await call(admin, 'POST', '/api/mail/accounts', { label: '假SMTP', host: '127.0.0.1', port: fakeSmtp.port, secure: true, username: 'sender@example.com', password: 'secret-pass', enabled: true });
      ok(r.status === 200, '添加假 SMTP 发件账号', r.text.slice(0, 120));
      r = await call(admin, 'POST', '/api/mail/notices', { subject: 'SMTP BCC 测试', body: 'SMTP 统一通知正文', rosterIds: [roster[1].id, roster[2].id] });
      ok(r.status === 200 && r.json?.send?.channel === 'smtp' && r.json?.job === null, '已配 SMTP 时普通通知走直连（无 outbox 任务）', r.text.slice(0, 160));
      const smtpSendId = r.json.send.id;
      let st = null;
      for (let i = 0; i < 100; i++) {
        const rr = await call(admin, 'GET', `/api/mail/sends/${smtpSendId}`);
        st = rr.json?.send;
        if (st && ['done', 'partial', 'failed'].includes(st.status)) break;
        await sleep(80);
      }
      ok(st && st.status === 'done' && st.sent === 2 && st.failed === 0, 'SMTP 普通通知批次完成（2 人已发）', JSON.stringify(st && { s: st.status, sent: st.sent, failed: st.failed, err: st.error }));
      ok(fakeSmtp.received.length === 1, 'SMTP 普通通知只发出 1 封（BCC 合并）', '收到 ' + fakeSmtp.received.length + ' 封');
      const m1 = fakeSmtp.received[0] || { rcpts: [], raw: '' };
      ok(m1.rcpts.slice().sort().join(',') === 'lisi@example.com,wangwu@example.com', 'SMTP 信封收件人为 2 位同学的邮箱（BCC）', JSON.stringify(m1.rcpts));
      const head1 = m1.raw.split('\r\n\r\n')[0];
      ok(/^To: <sender@example\.com>$/m.test(head1) && !/^Bcc:/mi.test(head1) && !m1.raw.includes('lisi@example.com') && !m1.raw.includes('wangwu@example.com'), 'SMTP 报文头不泄露同学邮箱（To=发件账号自己、无 Bcc 头）', head1.slice(0, 280));
      const html1 = Buffer.from((m1.raw.split('\r\n\r\n')[1] || '').replace(/\r\n/g, ''), 'base64').toString('utf8');
      ok(html1.includes('SMTP 统一通知正文') && html1.includes('WorkBuddy代发') && html1.includes('ClassCopilot邮件通知'), 'SMTP 通知正文含原文与统一落款');

      // 信息确认：含个人信息，逐人单独一封
      r = await call(admin, 'POST', '/api/mail/confirm/campaigns', { title: 'SMTP 信息确认', table: '姓名\t学号\t手机号\n李四\tM2026002\t13900000002\n王五\tM2026003\t13900000003', intro: '请核对', deadline: '' });
      ok(r.status === 200 && r.json?.send?.channel === 'smtp' && r.json?.send?.total === 2, 'SMTP 信息确认创建批次（2 人）', r.text.slice(0, 180));
      const cSendId = r.json.send.id;
      const cCampId = r.json.campaignId;
      for (let i = 0; i < 100; i++) {
        const rr = await call(admin, 'GET', `/api/mail/sends/${cSendId}`);
        st = rr.json?.send;
        if (st && ['done', 'partial', 'failed'].includes(st.status)) break;
        await sleep(80);
      }
      ok(st && st.status === 'done' && st.sent === 2, 'SMTP 信息确认批次完成（2 人已发）', JSON.stringify(st && { s: st.status, sent: st.sent, failed: st.failed, err: st.error }));
      const confirmMsgs = fakeSmtp.received.slice(1);
      ok(confirmMsgs.length === 2 && confirmMsgs.every((m) => m.rcpts.length === 1), '信息确认逐人发送 2 封（每封只有 1 个收件人）', JSON.stringify(confirmMsgs.map((m) => m.rcpts)));
      ok(confirmMsgs.some((m) => m.rcpts[0] === 'lisi@example.com') && confirmMsgs.some((m) => m.rcpts[0] === 'wangwu@example.com'), '信息确认每封只发给本人邮箱');
      ok(confirmMsgs.every((m) => !/^Bcc:/mi.test(m.raw) && m.raw.includes('From: =?UTF-8?B?' + Buffer.from(MAIL_FROM_NAME, 'utf8').toString('base64') + '?= <sender@example.com>')), '信息确认邮件无 Bcc 头且 From 显示名固定');

      // 同学点专属链接提交反馈：只写本机库，不再发邮件、不占配额（SMTP 无新邮件、notify_jobs 不增加）
      const dbc = new DatabaseSync(TMP_DB);
      const tokRow = dbc.prepare('SELECT token FROM confirm_recipients WHERE campaign_id = ? ORDER BY id LIMIT 1').get(cCampId);
      const beforeJobs = dbc.prepare('SELECT COUNT(*) AS c FROM notify_jobs').get().c;
      dbc.close();
      const msgsBefore = fakeSmtp.received.length;
      const fb = await call(null, 'POST', `/api/fb/${tokRow.token}`, { row: ['李四', 'M2026002', '13900000002'], comment: '' });
      ok(fb.status === 200 && fb.json?.ok === true && fb.json?.choice === 'ok', '反馈链接提交成功（已确认）', fb.text.slice(0, 160));
      const dbc2 = new DatabaseSync(TMP_DB);
      const afterJobs = dbc2.prepare('SELECT COUNT(*) AS c FROM notify_jobs').get().c;
      dbc2.close();
      await sleep(150);
      ok(afterJobs === beforeJobs && fakeSmtp.received.length === msgsBefore, '同学提交反馈不再发邮件、不新增通知任务（不占 AI 邮箱配额）', `jobs ${beforeJobs}->${afterJobs}, mails ${msgsBefore}->${fakeSmtp.received.length}`);

      // 清理：删除假 SMTP 账号与信息确认，通道恢复 WorkBuddy AI 邮箱
      r = await call(admin, 'GET', '/api/mail/accounts');
      for (const a of (r.json?.accounts || [])) await call(admin, 'DELETE', `/api/mail/accounts/${a.id}`);
      await call(admin, 'DELETE', `/api/mail/campaigns/${cCampId}`);
      r = await call(admin, 'GET', '/api/mail/meta');
      ok(r.json?.channel === 'workbuddy', '删除假 SMTP 账号后通道恢复 WorkBuddy AI 邮箱');
    } finally {
      await fakeSmtp.close();
    }
  }

  // 超管确认收集任务草稿 → 真正建任务
  r = await call(admin, 'POST', `/api/agent/drafts/${collectDraftId}/confirm`, {});
  ok(r.status === 200 && r.json?.draft?.status === 'confirmed' && r.json?.result?.taskId > 0, '超管确认收集任务草稿并创建任务', r.text.slice(0, 200));
  const newCollectTaskId = r.json?.result?.taskId;
  r = await call(admin, 'GET', '/api/collect/tasks');
  const newTask = (r.json?.tasks || []).find((x) => x.id === newCollectTaskId);
  ok(newTask && newTask.title === '提交实验报告' && newTask.total === 5 && newTask.maxMb === 30 && newTask.description === 'PDF 版实验报告', '新收集任务生效：标题/说明/5 人/30MB', JSON.stringify(newTask || {}));
  ok(Array.isArray(newTask?.allowTypes) && newTask.allowTypes.join(',') === 'doc,image', '新收集任务允许类型 doc,image');
  r = await call(admin, 'POST', `/api/agent/drafts/${collectDraftId}/confirm`, {});
  eq(r.status, 409, '已确认草稿不能重复确认（409）');

  // 超管确认纸质材料任务草稿 → 真正建任务 + 内置状态 + 自定义状态
  r = await call(admin, 'POST', `/api/agent/drafts/${materialDraftId}/confirm`, {});
  ok(r.status === 200 && r.json?.draft?.status === 'confirmed' && r.json?.result?.taskId > 0, '超管确认纸质材料任务草稿并创建任务', r.text.slice(0, 200));
  const newMatId = r.json?.result?.taskId;
  r = await call(admin, 'GET', `/api/material/panel?taskId=${newMatId}`);
  const sts = r.json?.detail?.statuses || [];
  ok(sts.some((x) => x.key === 's_done' && x.isDone) && sts.some((x) => x.key === 's_missing' && !x.isDone), '纸质新任务内置 已交/未交 状态齐全');
  const stDai = sts.find((x) => x.label === '代交');
  const stQue = sts.find((x) => x.label === '缺材料');
  ok(stDai && stDai.isDone === true && stDai.color === 'blue' && stQue && stQue.isDone === false && stQue.color === 'red', '自定义状态按草稿写入（代交计入已交、缺材料不计入）');
  eq(r.json?.detail?.students?.length, 5, '纸质新任务默认全班 5 人');

  // 超管确认名单核查录入草稿 → 真正写入批次（与 /present 同一逻辑，source=智能体识图）
  r = await call(admin, 'POST', `/api/agent/drafts/${ncDraftId}/confirm`, {});
  ok(r.status === 200 && r.json?.draft?.status === 'confirmed' && /已录入名单核查/.test(r.json?.result?.message || ''), '超管确认名单核查草稿并写入批次', r.text.slice(0, 240));
  ok(/新增核对 1 人/.test(r.json?.result?.message || '') && /待确认同名 1 个/.test(r.json?.result?.message || '') && /还差 1 人/.test(r.json?.result?.message || ''), '确认结果显示：新增 1、待确认同名 1、还差 1', r.json?.result?.message);
  const ncAfter = (await call(admin, 'GET', '/api/namecheck')).json?.tasks?.find((x) => x.id === ncId);
  ok(ncAfter && ncAfter.stats?.found === 4 && ncAfter.stats?.missing === 1 && ncAfter.checked?.length === 4, '名单核查任务已核对 4/5、还差 1 人', JSON.stringify(ncAfter?.stats || {}));
  ok((ncAfter?.extras || []).includes('孙七') && (ncAfter?.pending || []).includes('张三'), '名单外 孙七 与 待确认同名 张三 已写入');
  const lastBatch = (ncAfter?.batches || [])[ncAfter.batches.length - 1];
  ok(lastBatch && lastBatch.source === '智能体识图' && lastBatch.added.some((x) => x.startsWith('赵六')), '最后一条录入批次 source=智能体识图 且新增 赵六', JSON.stringify(lastBatch || {}));
  r = await call(admin, 'POST', `/api/agent/drafts/${ncDraftId}/confirm`, {});
  eq(r.status, 409, '已确认的名单核查草稿不能重复确认（409）');
  r = await call(admin, 'GET', '/api/agent/drafts');
  ok(r.status === 200 && Array.isArray(r.json?.drafts), '草稿列表接口仍正常');

  r = await call(admin, 'GET', '/api/agent/status');
  ok(r.json?.pendingDrafts === 0 && r.json?.pendingApprovals === 0, '全部处理完后待确认 0 / 待审批 0', JSON.stringify(r.json));

  // 忽略：新建一张草稿 → dismiss → 不生效
  t = await bridge.callTool('draft_collect_task', { title: '要被忽略的任务' });
  allToolTexts.push(t.text);
  const dismissId = t.data?.draftId;
  r = await call(admin, 'POST', `/api/agent/drafts/${dismissId}/dismiss`, {});
  ok(r.status === 200 && r.json?.draft?.status === 'dismissed', '忽略草稿 → dismissed');
  r = await call(admin, 'GET', '/api/collect/tasks');
  ok(!(r.json?.tasks || []).some((x) => x.title === '要被忽略的任务'), '被忽略的草稿没有创建任务');
  r = await call(admin, 'POST', `/api/agent/drafts/${dismissId}/confirm`, {});
  eq(r.status, 409, '已忽略草稿不能再确认（409）');
  t = await bridge.callTool('get_drafts');
  ok(t.data.count === 0, 'get_drafts 不再列出已处理草稿');

  // 审计：草稿流转动作齐全，且不含邮箱/手机/密钥
  dbw = new DatabaseSync(TMP_DB);
  const audRows = dbw.prepare('SELECT action, detail FROM audit_log').all();
  dbw.close();
  const audActions = [...new Set(audRows.map((x) => x.action))];
  for (const a of ['agent.draft.create', 'agent.draft.submit', 'agent.draft.approve', 'agent.draft.confirm', 'agent.draft.reject', 'agent.draft.dismiss', 'collect.task.create', 'material.task.create', 'mail.notice.send']) {
    ok(audActions.includes(a), '审计存在 ' + a);
  }
  const draftAuditText = audRows.filter((x) => String(x.action).startsWith('agent.')).map((x) => x.detail).join('\n');
  ok(!/example\.com/.test(draftAuditText) && !/139000000/.test(draftAuditText), '草稿审计不含邮箱手机');
  ok(!draftAuditText.includes(agentKey), '草稿审计不含本机 key');

  /* ===================== G. 增强 D：扩展字段 / 检索 / 表格导入对比与撤销 / 本地花名册 ===================== */
  {
    let rr = await call(admin, 'GET', '/api/roster');
    ok(rr.status === 200 && Array.isArray(rr.json.fields) && rr.json.fields.length === 10, '名单接口返回 10 个内置字段定义', rr.text.slice(0, 120));
    const fmap = new Map(rr.json.fields.map((f) => [f.key, f]));
    ok(fmap.get('dorm')?.enabled === true && fmap.get('gender')?.enabled === false && fmap.get('dorm')?.builtin === true, '内置字段默认启用宿舍/生源地/方向，性别等默认关闭');
    ok(Array.isArray(rr.json.roster) && rr.json.roster.every((m) => typeof m.fields === 'object'), '名单每人都带 fields 对象');
    const byNo = new Map(rr.json.roster.map((m) => [m.studentNo, m]));

    // 单人编辑扩展字段（含未启用的内置字段值）
    rr = await call(admin, 'PATCH', `/api/roster/${byNo.get('M2026001').id}`, { fields: { dorm: '1号楼201', province: '河南', city: '郑州', track: '软件工程', gender: '男' } });
    ok(rr.status === 200 && rr.json.member?.fields?.dorm === '1号楼201' && rr.json.member?.fields?.province === '河南', 'PATCH 单人扩展字段（张三）', rr.text.slice(0, 200));
    await call(admin, 'PATCH', `/api/roster/${byNo.get('M2026002').id}`, { fields: { dorm: '1号楼202', province: '江苏', gender: '男' } });
    await call(admin, 'PATCH', `/api/roster/${byNo.get('M2026003').id}`, { fields: { dorm: '1号楼201', province: '河南', gender: '女' } });
    rr = await call(admin, 'PATCH', `/api/roster/${byNo.get('M2026004').id}`, { email: 'bad-email' });
    eq(rr.status, 400, 'PATCH 非法邮箱 400');
    rr = await call(admin, 'PATCH', `/api/roster/${byNo.get('M2026004').id}`, { fields: { nope: 'x' } });
    eq(rr.status, 400, 'PATCH 未知扩展字段 400');
    rr = await call(admin, 'PATCH', '/api/roster/99999', { name: '谁' });
    eq(rr.status, 404, 'PATCH 不存在成员 404');

    // 快捷检索（页面接口）：返回完整基础字段与扩展字段，不含邮箱/手机
    rr = await call(admin, 'GET', '/api/lookup?q=' + encodeURIComponent('河南'));
    ok(rr.status === 200 && rr.json.count === 2, 'lookup 河南 → 2 人', rr.text.slice(0, 160));
    rr = await call(admin, 'GET', '/api/lookup?q=' + encodeURIComponent('河南 女'));
    ok(rr.json.count === 1 && rr.json.matches[0].name === '王五' && rr.json.matches[0].dorm === '1号楼201', 'lookup 多关键词 AND「河南 女」→ 王五');
    rr = await call(admin, 'GET', '/api/lookup?q=6001');
    ok(rr.json.count === 1 && rr.json.matches[0].studentNo === 'M2026001', 'lookup 学号后四位 6001 → 张三');
    rr = await call(admin, 'GET', '/api/lookup?q=' + encodeURIComponent('寝室 201'));
    ok(rr.json.count === 2, 'lookup 字段别名「寝室 201」→ 2 人', String(rr.json.count));
    rr = await call(admin, 'GET', '/api/lookup?q=' + encodeURIComponent('软件工程'));
    ok(rr.json.count === 1 && rr.json.matches[0].name === '张三', 'lookup 自定义值（班级/方向=软件工程）');
    rr = await call(admin, 'GET', '/api/lookup?q=' + encodeURIComponent('201') + '&dorm=' + encodeURIComponent('1号楼201') + '&province=' + encodeURIComponent('江苏'));
    ok(rr.json.count === 0, 'lookup filters 叠加不匹配 → 0 人');
    rr = await call(admin, 'GET', '/api/lookup?q=' + encodeURIComponent('王五'));
    const lm = rr.json.matches[0] || {};
    ok(rr.json.count === 1 && !('email' in lm) && !('phone' in lm) && !('phone' in (lm.fields || {})) && !('email' in (lm.fields || {})), 'lookup 结果不含邮箱/手机字段');
    ok(!/example\.com|1390000/.test(rr.text), 'lookup 响应文本不含邮箱/手机号');
    const detail = await call(admin, 'GET', `/api/lookup/member/${byNo.get('M2026001').id}`);
    ok(detail.status === 200 && detail.json.member?.tasks && Array.isArray(detail.json.member.tasks.collectMissing) && detail.json.member.tasks.material.length >= 1, '同学卡片接口含字段与任务状态');

    // 扩展字段设置：新建自定义 / 内置不能改名不能删 / 启停 / 删除
    rr = await call(admin, 'POST', '/api/roster/fields', { label: '兴趣', type: 'select', options: '篮球、音乐' });
    ok(rr.status === 200 && /^f_[a-z0-9]{6}$/.test(rr.json.key || ''), '新建自定义单选字段「兴趣」', rr.text.slice(0, 160));
    const interestKey = rr.json.key;
    rr = await call(admin, 'POST', '/api/roster/fields', { label: '兴趣', type: 'text' });
    eq(rr.status, 409, '同名字段 409');
    rr = await call(admin, 'PATCH', '/api/roster/fields/dorm', { label: '住的宿舍' });
    eq(rr.status, 400, '内置字段不能改名 400');
    rr = await call(admin, 'DELETE', '/api/roster/fields/dorm');
    eq(rr.status, 400, '内置字段不能删除 400');
    rr = await call(admin, 'PATCH', '/api/roster/fields/dorm', { enabled: false });
    ok(rr.status === 200 && rr.json.fields.find((f) => f.key === 'dorm').enabled === false, '内置字段可停用');
    await call(admin, 'PATCH', '/api/roster/fields/dorm', { enabled: true });
    rr = await call(admin, 'PATCH', `/api/roster/fields/${interestKey}`, { label: '兴趣爱好' });
    ok(rr.status === 200 && rr.json.fields.find((f) => f.key === interestKey)?.label === '兴趣爱好', '自定义字段可改名');
    rr = await call(admin, 'DELETE', `/api/roster/fields/${interestKey}`);
    ok(rr.status === 200 && !rr.json.fields.some((f) => f.key === interestKey), '自定义字段可删除');

    // 手动新增 / 停用 / 恢复
    rr = await call(admin, 'POST', '/api/roster', { name: '钱八', studentNo: 'M2026008', fields: { dorm: '2号楼101' } });
    ok(rr.status === 200 && rr.json.id > 0, '手动新增成员钱八');
    const qianId = rr.json.id;
    rr = await call(admin, 'POST', '/api/roster', { name: '钱八', studentNo: 'M2026008' });
    eq(rr.status, 409, '重复学号新增 409');
    rr = await call(admin, 'POST', `/api/roster/${qianId}/disable`, {});
    rr = await call(admin, 'GET', '/api/lookup?q=' + encodeURIComponent('钱八'));
    ok(rr.json.count === 0, '停用后不出现在检索结果');
    const rrAll = await call(admin, 'GET', '/api/roster');
    ok(!rrAll.json.roster.some((m) => m.id === qianId), '停用后不出现在名单列表');
    await call(admin, 'POST', `/api/roster/${qianId}/enable`, {});
    rr = await call(admin, 'GET', '/api/lookup?q=' + encodeURIComponent('钱八'));
    ok(rr.json.count === 1, '恢复后重新出现在检索结果');

    // 表格导入：干跑对比（含列映射新增字段）→ 逐字段勾选写入 → 撤销
    const tsNames = ['姓名', '学号', '宿舍', '生源地-省', '兴趣爱好'];
    const tsRows = [
      ['李四', 'M2026002', '1号楼203', '江苏', '篮球'],
      ['赵六', 'M2026004', '3号楼301', '浙江', '音乐'],
      ['孙九', 'M2026009', '4号楼401', '安徽', '篮球'],
      ['孙九', 'M2026009', '4号楼402', '安徽', '篮球'],
      ['钱八', 'M2026008', '', '', ''],
      ['周十', 'M20260010', '1号楼201', '河南', ''],
    ];
    const importText = [tsNames.join('\t'), ...tsRows.map((r) => r.join('\t'))].join('\n');
    rr = await call(admin, 'POST', '/api/roster/import/preview', { mode: 'incremental', text: importText });
    ok(rr.status === 200 && rr.json.unknown.some((u) => u.header === '兴趣爱好') && rr.json.diff.counts.added === 2 && rr.json.diff.counts.changed === 2, 'import/preview 自动映射并识别未知列（新增 2、变更 2）', rr.text.slice(0, 300));
    eq(rr.json.diff.issues.filter((i) => i.type === 'dup_row').length, 1, '表内重复行识别为异常（dup_row）');
    ok(rr.json.diff.changed.some((c) => c.name === '李四' && c.changes.some((x) => x.key === 'dorm' && x.from === '1号楼202' && x.to === '1号楼203')), '字段级变更给出旧值→新值（李四 宿舍）');
    const beforeRoster = await call(admin, 'GET', '/api/roster');
    ok(beforeRoster.json.roster.length === 6, '干跑不写库（名单仍 6 人）');
    const mapPayload = [
      { index: 0, target: { kind: 'fixed', field: 'name' } },
      { index: 1, target: { kind: 'fixed', field: 'studentNo' } },
      { index: 2, target: { kind: 'field', key: 'dorm' } },
      { index: 3, target: { kind: 'field', key: 'province' } },
      { index: 4, target: { kind: 'field', key: 'f_int001', newField: { label: '兴趣爱好', type: 'select', options: ['篮球', '音乐'] } } },
    ];
    rr = await call(admin, 'POST', '/api/roster/import/preview', { mode: 'incremental', text: importText, mapping: mapPayload });
    ok(rr.status === 200 && rr.json.newFields.length === 1 && rr.json.newFields[0].key === 'f_int001' && rr.json.diff.added.some((a) => a.name === '孙九' && a.fields.f_int001 === '篮球'), 'import/preview 支持映射为新字段', rr.text.slice(0, 260));
    const liId = byNo.get('M2026002').id;
    rr = await call(admin, 'POST', '/api/roster/import/apply', { mode: 'incremental', text: importText, mapping: mapPayload, choices: { changes: { [liId]: { dorm: false } } } });
    ok(rr.status === 200 && rr.json.counts.added === 2 && rr.json.counts.updated === 2 && rr.json.counts.fieldsCreated === 1, 'import/apply 写入（新增 2、修改 2、新字段 1）', rr.text.slice(0, 260));
    const applyId = rr.json.importId;
    let after = await call(admin, 'GET', '/api/roster');
    const li = after.json.roster.find((m) => m.id === liId);
    ok(li.fields.dorm === '1号楼202' && li.fields.f_int001 === '篮球', '逐字段勾选生效：李四宿舍未改（仍为 1号楼202），兴趣爱好已写入');
    const zhao = after.json.roster.find((m) => m.studentNo === 'M2026004');
    ok(zhao.fields.dorm === '3号楼301' && zhao.fields.f_int001 === '音乐', '赵六宿舍与兴趣爱好已写入');
    ok(after.json.roster.some((m) => m.name === '孙九' && m.fields.f_int001 === '篮球') && after.json.roster.some((m) => m.studentNo === 'M20260010'), '新增成员孙九、周十在册');
    ok(after.json.fields.some((f) => f.key === 'f_int001' && f.label === '兴趣爱好' && f.type === 'select'), '新字段已保存为自定义单选字段');
    rr = await call(admin, 'GET', '/api/lookup?q=' + encodeURIComponent('音乐'));
    ok(rr.json.count === 1 && rr.json.matches[0].name === '赵六', '新字段值可被检索');
    rr = await call(admin, 'GET', '/api/roster/imports');
    ok(rr.json.imports.some((im) => im.id === applyId && im.mode === 'incremental' && im.counts.added === 2), '导入记录列在 /api/roster/imports');
    // 覆盖模式：未出现的人将停用（预览不写库）
    rr = await call(admin, 'POST', '/api/roster/import/preview', { mode: 'overwrite', text: '姓名\t学号\n张三\tM2026001\n李四\tM2026002' });
    ok(rr.status === 200 && rr.json.diff.counts.missing === 6 && rr.json.diff.counts.unchanged === 2, '覆盖模式预览：未出现 6 人将停用', rr.text.slice(0, 220));
    // 撤销导入：恢复字段/删除新增/移除新字段
    rr = await call(admin, 'POST', `/api/roster/imports/${applyId}/undo`, {});
    ok(rr.status === 200 && rr.json.ok, '撤销导入成功', rr.text.slice(0, 160));
    rr = await call(admin, 'POST', `/api/roster/imports/${applyId}/undo`, {});
    eq(rr.status, 409, '重复撤销 409');
    after = await call(admin, 'GET', '/api/roster');
    const zhao2 = after.json.roster.find((m) => m.studentNo === 'M2026004');
    ok(after.json.roster.length === 6 && !after.json.roster.some((m) => m.name === '孙九') && !zhao2.fields.dorm && !after.json.fields.some((f) => f.key === 'f_int001'), '撤销后：新增成员移除、赵六字段恢复、新字段删除');

    // 0.13.3 表头自动识别（表名/标题行在前）+ 手动指定表头行 + 行号对齐
    {
      const titledText = [
        '2026级专硕4班学生信息登记表',
        '填表说明：请如实填写，带 * 为必填项',
        '学生姓名\t学号（必填）\t宿舍\t手机号码\t兴趣爱好',
        '李四\tM2026002\t1号楼205\t13900000002\t篮球',
        '新同学\tM2026011\t2号楼101\t13900000011\t音乐',
      ].join('\n');
      rr = await call(admin, 'POST', '/api/roster/import/preview', { mode: 'incremental', text: titledText });
      ok(rr.status === 200 && rr.json?.headerRow === 3 && rr.json?.headerDetection?.source === 'auto' && rr.json.headerDetection.skippedRows === 2 && rr.json.headerDetection.confidence === 'high', '表头识别：跳过上方 2 行表名/说明，自动定位第 3 行（把握高）', rr.text.slice(0, 280));
      ok(rr.json?.headers?.[0] === '学生姓名' && rr.json.columns?.some((c) => c.target.kind === 'fixed' && c.target.field === 'name') && rr.json.columns?.some((c) => c.target.kind === 'fixed' && c.target.field === 'studentNo') && rr.json.columns?.some((c) => c.target.kind === 'fixed' && c.target.field === 'phone'), '带修饰的表头（学生姓名 / 学号（必填） / 手机号码）正确映射', JSON.stringify(rr.json?.columns || []).slice(0, 260));
      ok(rr.json.diff.counts.added === 1 && rr.json.diff.counts.changed === 1 && rr.json.diff.added[0].name === '新同学' && rr.json.diff.added[0].line === 5, '标题行不算数据；首条数据行号为 4，新增行号对齐为 5', JSON.stringify(rr.json.diff.added.slice(0, 1)));
      ok(rr.json.diff.changed.some((c) => c.name === '李四' && c.changes.some((x) => x.key === 'dorm' && x.from === '1号楼202' && x.to === '1号楼205')), '表头偏移后字段变更仍正确（李四 宿舍）');
      ok(rr.json.rowPreviews?.length >= 5 && rr.json.rowPreviews[2].row === 3, '返回前几行预览供界面手动指定表头');

      // 手动指定表头行：选第 1 行（标题行）→ 400 且提示清楚
      rr = await call(admin, 'POST', '/api/roster/import/preview', { mode: 'incremental', text: titledText, headerRow: 1 });
      ok(rr.status === 400 && /第 1 行表头里没有找到「姓名」列/.test(rr.json?.error || ''), '手动指定错误的表头行 → 400 并提示该行缺「姓名」列', rr.text.slice(0, 180));
      rr = await call(admin, 'POST', '/api/roster/import/preview', { mode: 'incremental', text: titledText, headerRow: 0 });
      ok(rr.status === 400 && /表头行号超出范围/.test(rr.json?.error || ''), '表头行号 0 → 400 超出范围', rr.text.slice(0, 160));
      rr = await call(admin, 'POST', '/api/roster/import/preview', { mode: 'incremental', text: titledText, headerRow: 99 });
      ok(rr.status === 400 && /表头行号超出范围/.test(rr.json?.error || ''), '表头行号 99 → 400 超出范围', rr.text.slice(0, 160));
      rr = await call(admin, 'POST', '/api/roster/import/preview', { mode: 'incremental', text: titledText, headerRow: 2 });
      ok(rr.status === 400 && /第 2 行表头里没有找到「姓名」列/.test(rr.json?.error || ''), '手动指定第 2 行（说明行）→ 400 提示缺「姓名」列', rr.text.slice(0, 160));

      // 无表头数据行：不盲猜、不写入，返回 400
      rr = await call(admin, 'POST', '/api/roster/import/preview', { mode: 'incremental', text: '张三\tM2026001\n李四\tM2026002' });
      ok(rr.status === 400 && /姓名/.test(rr.json?.error || ''), '没有表头的纯数据表 → 400 提示缺「姓名」列（不盲猜）', rr.text.slice(0, 180));

      // 手动指定正确表头行后应用，写入后撤销
      rr = await call(admin, 'POST', '/api/roster/import/apply', { mode: 'incremental', text: titledText, headerRow: 3 });
      ok(rr.status === 200 && rr.json?.counts?.added === 1 && rr.json?.counts?.updated === 1, '按指定表头行应用导入：新增 1、修改 1', rr.text.slice(0, 200));
      let expR = await call(admin, 'GET', '/api/roster');
      const newMate = expR.json.roster.find((m) => m.name === '新同学');
      ok(newMate && newMate.studentNo === 'M2026011' && newMate.phone === '13900000011' && newMate.fields.dorm === '2号楼101' && expR.json.roster.find((m) => m.id === liId).fields.dorm === '1号楼205', '偏移表头导入的数据正确（新同学写入 / 李四宿舍更新为 1号楼205）');
      await call(admin, 'POST', `/api/roster/imports/${rr.json.importId}/undo`, {});
      expR = await call(admin, 'GET', '/api/roster');
      ok(!expR.json.roster.some((m) => m.name === '新同学') && expR.json.roster.length === 6, '撤销偏移表头导入后恢复原名单');

      // XLSX 文件同样识别标题行（上传路径走 parseXlsx → rawRows）
      const xrb = buildXlsx({ sheetName: '名单', aoa: [['2026级学生名单'], ['姓名', '学号', '宿舍'], ['表格新同学', 'M2026012', '5号楼501']] });
      rr = await call(admin, 'POST', '/api/roster/import/preview', { mode: 'incremental', filename: '带标题.xlsx', fileBase64: xrb.toString('base64') });
      ok(rr.status === 200 && rr.json?.headerRow === 2 && rr.json?.headerDetection?.source === 'auto' && rr.json.diff.added?.some((a) => a.name === '表格新同学' && a.line === 3), '上传 XLSX：自动跳过第 1 行表名，第 2 行作表头（新增行号 3）', rr.text.slice(0, 240));
    }

    // 0.13.3 超管导出名单（CSV / XLSX、含停用成员、权限）
    {
      let er = await call(null, 'GET', '/api/roster/export?format=csv');
      eq(er.status, 401, '未登录不能导出名单');
      er = await call(banwei, 'GET', '/api/roster/export?format=csv');
      eq(er.status, 403, '班委（普通管理员）不能导出班级名单（403）');
      er = await call(admin, 'GET', '/api/roster/export?format=pdf');
      eq(er.status, 400, '不支持的导出格式返回 400');

      const rosterNow = (await call(admin, 'GET', '/api/roster')).json;
      const enabledFields = rosterNow.fields.filter((f) => f.enabled);
      const expectedHead = ['序号', '学号', '姓名', ...enabledFields.map((f) => f.label), '邮箱', '手机'];

      const csvResp = await fetch(base + '/api/roster/export?format=csv', { headers: { Cookie: admin.cookie } });
      const csvRaw = Buffer.from(await csvResp.arrayBuffer());
      const csvStr = csvRaw.toString('utf8');
      const csvLines = csvStr.replace(/^\ufeff/, '').trim().split('\r\n');
      ok(csvResp.status === 200 && /text\/csv/.test(csvResp.headers.get('content-type') || '') && csvRaw[0] === 0xef && csvRaw[1] === 0xbb && csvRaw[2] === 0xbf, '导出 CSV：200、text/csv、带 UTF-8 BOM', JSON.stringify(csvRaw.subarray(0, 6)));
      ok(csvLines[0].split(',').join('|') === expectedHead.join('|'), '导出 CSV 表头：序号/学号/姓名/已启用字段/邮箱/手机', csvLines[0]);
      ok(csvLines.length === rosterNow.roster.length + 1 && csvLines.slice(1).some((l) => l.includes('@example.com')), '导出 CSV 行数=在册人数+表头且含邮箱', `rows=${csvLines.length} active=${rosterNow.roster.length}`);
      ok(csvLines.some((l) => l.startsWith('1,') && l.includes('张三') && l.includes('zhangsan@example.com') && l.includes('13900000001')), '导出 CSV 含固定列与扩展字段内容（张三）');
      ok(!csvLines[0].split(',').includes('性别') && !csvLines[0].split(',').includes('兴趣爱好'), '未启用的字段不导出');
      const disp = csvResp.headers.get('content-disposition') || '';
      ok(/^attachment;/.test(disp) && /filename\*=UTF-8''/.test(disp) && decodeURIComponent((disp.match(/filename\*=UTF-8''([^;]+)/) || [])[1] || '').endsWith('.csv'), 'CSV 带附件下载头与中文文件名（.csv）', disp);

      // 停用一位成员后：默认导出不含；includeInactive=1 才多一列「状态」并含已停用
      const targetM = rosterNow.roster.find((m) => m.name === '钱八');
      await call(admin, 'POST', `/api/roster/${targetM.id}/disable`, {});
      const csvDef = await (await fetch(base + '/api/roster/export?format=csv', { headers: { Cookie: admin.cookie } })).text();
      ok(!csvDef.includes(targetM.name), '默认导出不含已停用成员');
      const csvDResp = await fetch(base + '/api/roster/export?format=csv&includeInactive=1', { headers: { Cookie: admin.cookie } });
      const csvDLines = (await csvDResp.text()).replace(/^\ufeff/, '').trim().split('\r\n');
      ok(csvDLines[0].split(',').includes('状态') && csvDLines.some((l) => l.includes(targetM.name) && l.includes('已停用')), 'includeInactive=1：多一列「状态」并含已停用成员', csvDLines[0]);
      // XLSX 导出
      const xResp = await fetch(base + '/api/roster/export?format=xlsx&includeInactive=1', { headers: { Cookie: admin.cookie } });
      const xbuf = Buffer.from(await xResp.arrayBuffer());
      ok(xResp.status === 200 && /spreadsheetml\.sheet/.test(xResp.headers.get('content-type') || '') && xbuf[0] === 0x50 && xbuf[1] === 0x4b, '导出 XLSX：200、OOXML 类型、ZIP 文件头', JSON.stringify(xbuf.subarray(0, 4)));
      const xparsed = parseXlsx(xbuf);
      const xhead = xparsed.rawRows[0];
      ok(xhead.join('|') === [...expectedHead, '状态'].join('|'), '导出 XLSX 表头：与 CSV 一致 + 状态列', xhead.join('|'));
      ok(xparsed.dataRows.length === rosterNow.roster.length && xparsed.dataRows.some((r) => r.includes('已停用') && r.includes(targetM.name)) && xparsed.dataRows.some((r) => r[2] === '张三' && r.includes('zhangsan@example.com')), '导出 XLSX 内容正确（含已停用、邮箱/手机文本不变形）', JSON.stringify(xparsed.dataRows).slice(0, 320));
      const xdisp = xResp.headers.get('content-disposition') || '';
      ok(/filename\*=UTF-8''/.test(xdisp) && decodeURIComponent((xdisp.match(/filename\*=UTF-8''([^;]+)/) || [])[1] || '').endsWith('.xlsx'), 'XLSX 带附件下载头与中文文件名（.xlsx）', xdisp);
      await call(admin, 'POST', `/api/roster/${targetM.id}/enable`, {});
      const auditRes = await call(admin, 'GET', '/api/audit?limit=20');
      ok((auditRes.json?.logs || auditRes.json?.entries || []).length >= 0 && JSON.stringify(auditRes.json).includes('roster.export'), '导出操作写入审计（roster.export）', auditRes.text.slice(0, 160));
    }

    // MCP 工具：search_students（脱敏）/ preview_roster_import / draft_roster_import / lookup_roster_files
    let mt = await bridge.callTool('search_students', { q: '河南' });
    allToolTexts.push(mt.text);
    ok(!mt.isError && mt.data?.count === 2 && mt.data.matches.some((m) => m.name === '张三' && m.dorm === '1号楼201' && m.fields?.province?.value === '河南'), '工具 search_students 河南 → 2 人（带宿舍/生源地）', mt.text.slice(0, 200));
    ok(!/example\.com|1390000|zhangsan/.test(mt.text), 'search_students 返回不含邮箱/手机');
    mt = await bridge.callTool('search_students', {});
    ok(mt.isError, 'search_students 空关键词报错');
    mt = await bridge.callTool('preview_roster_import', { mode: 'incremental', rows: [{ 姓名: '李四', 学号: 'M2026002', 宿舍: '9号楼999' }, { 姓名: '新同学', 学号: 'M2026010', 宿舍: '1号楼101' }] });
    allToolTexts.push(mt.text);
    ok(!mt.isError && mt.data?.counts?.added === 1 && mt.data?.counts?.changed === 1 && mt.data.added[0].name === '新同学', '工具 preview_roster_import 新增 1 变更 1', mt.text.slice(0, 260));
    ok(!/example\.com|1390000/.test(mt.text), 'preview_roster_import 结果不含邮箱/手机');
    mt = await bridge.callTool('preview_roster_import', { rows: [{ 姓名: '假名', 学号: 'M2026001' }] });
    ok(!mt.isError && mt.data?.issues?.[0]?.type === 'sid_name_conflict', 'preview_roster_import 识别学号相同姓名不同');
    mt = await bridge.callTool('preview_roster_import', { rows: [{ 姓名: '新甲', 学号: 'M2026011', 爱好: '足球' }], newFields: [{ label: '爱好', type: 'text' }] });
    ok(!mt.isError && mt.data?.counts?.added === 1 && mt.data.newFields?.[0]?.label === '爱好', 'preview_roster_import 支持 newFields 新列');
    mt = await bridge.callTool('preview_roster_import', { rows: [{ 姓名: '新乙', 学号: 'M2026012', 神秘列: 'x' }] });
    ok(mt.isError, 'preview_roster_import 未声明的新列报错');
    mt = await bridge.callTool('lookup_roster_files', { q: '河南' });
    ok(!mt.isError && mt.data?.count === 0 && /还没有花名册索引/.test(mt.data?.hint || ''), 'lookup_roster_files 未放文件时返回提示');
    // 本地花名册文件：放入 data/lookup/ → 重建索引 → 网页接口与工具都能查（不含手机）
    const lookupDir = path.join(dataDir, 'lookup');
    fs.mkdirSync(lookupDir, { recursive: true });
    fs.writeFileSync(path.join(lookupDir, '年级花名册.csv'), '姓名,学号,班级,宿舍,生源地-省,手机\n外班甲,M2027001,软件1班,5号楼101,河南,13912345678\n外班乙,M2027002,软件2班,6号楼202,江苏,13912345679\n');
    rr = await call(admin, 'POST', '/api/lookup/rebuild', {});
    ok(rr.status === 200 && rr.json.files === 1 && rr.json.rows === 2 && Array.isArray(rr.json.errors) && rr.json.errors.length === 0, '重建本地花名册索引（1 文件 2 行）', rr.text.slice(0, 200));
    rr = await call(admin, 'GET', '/api/lookup/files?q=' + encodeURIComponent('河南'));
    ok(rr.status === 200 && rr.json.count === 1 && rr.json.matches[0].name === '外班甲' && rr.json.matches[0].className === '软件1班' && rr.json.matches[0].dorm === '5号楼101', '本地花名册检索（网页接口）', rr.text.slice(0, 200));
    ok(!/13912345678/.test(rr.text), '本地花名册索引与结果不含手机号');
    mt = await bridge.callTool('lookup_roster_files', { q: '软件' });
    allToolTexts.push(mt.text);
    ok(!mt.isError && mt.data?.count === 2 && mt.data.indexed === true && !/13912345678/.test(mt.text), '工具 lookup_roster_files 按班级检索（不含手机）', mt.text.slice(0, 200));
    rr = await call(admin, 'GET', '/api/roster');
    ok(rr.json.lookupFiles?.fileCount === 1 && rr.json.lookupFiles.indexed?.rows === 2, '名单接口返回本地花名册索引状态');

    // 草稿：draft_roster_import → 待确认列表 → admin 确认 → 生效 → 再撤销
    mt = await bridge.callTool('draft_roster_import', { mode: 'incremental', rows: [{ 姓名: '李四', 学号: 'M2026002', 宿舍: '5号楼555' }] });
    allToolTexts.push(mt.text);
    ok(!mt.isError && mt.data?.summary && /新增 0 人、1 人有信息变更/.test(mt.data.summary), '工具 draft_roster_import 生成草稿摘要', mt.text.slice(0, 200));
    const dls = await call(admin, 'GET', '/api/agent/drafts');
    const rDraft = (dls.json.drafts || []).find((x) => x.kind === 'roster_import' && x.status === 'pending');
    ok(!!rDraft, '待确认列表出现表格导入草稿');
    rr = await call(admin, 'POST', `/api/agent/drafts/${rDraft.id}/confirm`, {});
    ok(rr.status === 200 && /已按表格导入班级名单/.test(rr.json?.result?.message || ''), '确认草稿后写入名单', rr.text.slice(0, 240));
    after = await call(admin, 'GET', '/api/roster');
    ok(after.json.roster.find((m) => m.id === liId).fields.dorm === '5号楼555', '草稿确认生效：李四宿舍→5号楼555');
    const latestImport = (await call(admin, 'GET', '/api/roster/imports')).json.imports.find((im) => !im.undone);
    rr = await call(admin, 'POST', `/api/roster/imports/${latestImport.id}/undo`, {});
    ok(rr.status === 200, '草稿写入的导入也可撤销');
    after = await call(admin, 'GET', '/api/roster');
    ok(after.json.roster.find((m) => m.id === liId).fields.dorm === '1号楼202', '撤销后李四宿舍恢复 1号楼202');
  }


  /* ===================== H. 0.12.0 多班级工作区 + 两级账号（owner 超管 / admin 班委） ===================== */
  {
    let r = await call(admin, 'GET', '/api/auth/me');
    const baseRosterN = ((await call(admin, 'GET', '/api/roster')).json?.roster || []).length;
    ok(r.status === 200 && r.json?.user?.role === 'owner', '超管 /auth/me 返回 role=owner', r.text.slice(0, 160));
    ok(r.json?.user?.permissions && Object.values(r.json.user.permissions).every(Boolean), '超管 permissions 全部为 true');
    ok(Array.isArray(r.json?.user?.classes) && r.json.user.classes.length === 1 && r.json.user.classes[0].isCurrent, '超管 classes 含当前班 1 个');
    eq(r.json?.user?.mustChangePassword, false, '超管 mustChangePassword=false');

    r = await call(admin, 'GET', '/api/classes');
    ok(r.status === 200 && r.json?.classes?.length === 1 && r.json.classes[0].role === 'owner' && r.json.classes[0].rosterCount === baseRosterN, 'GET /api/classes：1 个班、owner、名单人数正确', r.text.slice(0, 400));
    eq((await call(null, 'GET', '/api/classes')).status, 401, '未登录访问 /api/classes 返回 401');

    // 新建班委账号（带明确初始密码）
    r = await call(admin, 'POST', '/api/accounts', { username: 'weiyuan', displayName: '测试委员', password: 'Weiyuan2026!', role: 'admin' });
    ok(r.status === 200 && r.json?.initialPassword === 'Weiyuan2026!', '超管新建班委账号，返回一次性初始密码', r.text.slice(0, 200));
    const wyId = r.json?.account?.userId;
    ok(wyId > 0 && r.json.account.role === 'admin' && r.json.account.mustChangePassword === true, '新账号：admin、待首次改密');
    ok(r.json.account.permissions.material === true && r.json.account.permissions.collect === true && r.json.account.permissions.collectFiles === false
      && r.json.account.permissions.namecheck === true && r.json.account.permissions.roster === true && r.json.account.permissions.lookup === true
      && r.json.account.permissions.draft === true && r.json.account.permissions.treehole === false && r.json.account.permissions.feedback === false && r.json.account.permissions.mail === false,
      '班委默认权限口径正确（可材料/收集/核查/名单/检索/草稿；原文件下载·树洞·信息确认·邮件默认关）', JSON.stringify(r.json.account.permissions));
    eq((await call(admin, 'POST', '/api/accounts', { username: 'weiyuan', displayName: '重复', password: 'Weiyuan2026!' })).status, 409, '重复用户名新建账号返回 409');
    eq((await call(admin, 'POST', '/api/accounts', { username: '1bad', displayName: 'x', password: 'Weiyuan2026!' })).status, 400, '非法用户名返回 400');
    eq((await call(admin, 'POST', '/api/accounts', { username: 'weakpwd', displayName: 'x', password: '123' })).status, 400, '弱初始密码返回 400');

    // 班委首次登录 → 强制改密
    const wy = makeJar();
    r = await call(wy, 'POST', '/api/auth/login', { username: 'weiyuan', password: 'Weiyuan2026!' });
    ok(r.status === 200 && r.json?.mustChangePassword === true && r.json?.user?.mustChangePassword === true && r.json.user.role === 'admin', '班委初始密码登录成功，标记必须改密', r.text.slice(0, 200));
    r = await call(wy, 'GET', '/api/overview');
    eq(r.status, 403, '未改初始密码前，业务接口一律 403');
    ok(/修改初始密码/.test(r.json?.error || ''), '提示先修改初始密码', r.json?.error);
    eq((await call(wy, 'GET', '/api/auth/me')).status, 200, '未改密时 /api/auth/me 仍可用');
    eq((await call(wy, 'POST', '/api/auth/change-password', { currentPassword: 'wrong', newPassword: 'Weiyuan2027!' })).status, 400, '改密时当前密码错误返回 400');
    r = await call(wy, 'POST', '/api/auth/change-password', { currentPassword: 'Weiyuan2026!', newPassword: 'Weiyuan2027!' });
    ok(r.status === 200 && r.json?.mustChangePassword === false && r.json.user.mustChangePassword === false, '首次改密成功并解除强制改密', r.text.slice(0, 200));
    eq((await call(makeJar(), 'POST', '/api/auth/login', { username: 'weiyuan', password: 'Weiyuan2026!' })).status, 401, '初始密码改后立即失效（旧密码登录 401）');

    // 班委默认权限：可看的
    r = await call(wy, 'GET', '/api/overview');
    ok(r.status === 200 && r.json?.role === 'admin' && r.json?.recentAudit?.length === 0 && r.json?.stats?.auditCount === 0, '班委总览：不返回审计记录', r.text.slice(0, 160));
    r = await call(wy, 'GET', '/api/roster');
    ok(r.status === 200 && r.json?.roster?.length === baseRosterN && Array.isArray(r.json?.imports) && r.json.imports.length === 0 && r.json.role === 'admin', '班委可看名单（与名单人数一致），不返回导入记录', r.text.slice(0, 400));
    ok(r.json.roster.some((m) => m.email && m.phone), '本机完整版：班委可看名单邮箱与手机');
    r = await call(wy, 'GET', '/api/lookup?q=' + encodeURIComponent('河南'));
    ok(r.status === 200 && Array.isArray(r.json?.matches), '班委可用快捷检索');
    r = await call(wy, 'GET', '/api/collect/tasks');
    ok(r.status === 200 && Array.isArray(r.json?.tasks), '班委可看文档收集任务列表');
    r = await call(wy, 'GET', `/api/collect/tasks/${collectTaskId}`);
    ok(r.status === 200 && r.json?.task, '班委可看文档收集进度明细');
    r = await call(wy, 'GET', '/api/material/panel');
    ok(r.status === 200 && Array.isArray(r.json?.tasks), '班委可看纸质材料任务与进度');
    r = await call(wy, 'GET', '/api/namecheck');
    ok(r.status === 200 && Array.isArray(r.json?.tasks), '班委可进名单核查');
    r = await call(wy, 'GET', '/api/agent/drafts');
    ok(r.status === 200 && r.json?.isOwner === false, '班委草稿列表 isOwner=false');
    r = await call(wy, 'GET', '/api/agent/status');
    ok(r.status === 200 && r.json?.pendingApprovals === 0, '班委 /api/agent/status 正常');

    // 班委默认权限：不能做的（逐项 403）
    const denied = [
      ['POST', '/api/collect/tasks', { title: 'x' }, '班委不能新建收集任务'],
      ['GET', `/api/collect/tasks/${collectTaskId}/zip`, null, '班委默认不能打包导出原文件'],
      ['POST', '/api/material/tasks', { type: 'collect', title: 'x' }, '班委不能新建纸质任务'],
      ['POST', '/api/namecheck/tasks', { title: 'x' }, '班委不能新建名单核查任务'],
      ['GET', '/api/treehole', null, '班委默认不能看匿名树洞'],
      ['GET', '/api/treehole/summary', null, '班委默认不能看树洞未读数'],
      ['GET', '/api/mail/sends', null, '班委默认不能看邮件记录'],
      ['GET', '/api/audit', null, '班委不能看操作日志'],
      ['GET', '/api/accounts', null, '班委不能看账号管理'],
      ['POST', '/api/classes', { name: '非法班' }, '班委不能新建班级'],
      ['PATCH', '/api/classes/1', { name: '改名' }, '班委不能改班级信息'],
      ['GET', '/api/class/settings', null, '班委不能看通知设置'],
      ['PATCH', '/api/class/settings', { wechatGroup: 'x' }, '班委不能改通知设置'],
      ['POST', '/api/roster', { name: '新同学' }, '班委不能改名单'],
      ['POST', '/api/roster/import/preview', { text: 'x' }, '班委不能导入名单'],
      ['POST', '/api/lookup/rebuild', {}, '班委不能重建花名册索引'],
      ['POST', `/api/agent/drafts/${mailDraftId}/confirm`, {}, '班委不能确认执行草稿'],
    ];
    for (const [method, p, body, name] of denied) {
      r = await call(wy, method, p, body);
      eq(r.status, 403, name);
    }
    r = await call(wy, 'POST', `/api/agent/drafts/${mailDraftId}/confirm`, {});
    ok(/提交/.test(r.json?.error || ''), '班委确认草稿的 403 提示走提交审批', r.json?.error);

    // 超管逐项开关班委权限（只改传进来的项，其余保持）
    r = await call(admin, 'PATCH', `/api/accounts/${wyId}`, { permissions: { collectFiles: true, treehole: true } });
    ok(r.status === 200 && r.json?.account?.permissions?.collectFiles === true && r.json.account.permissions.treehole === true && r.json.account.permissions.collect === true, '超管开启班委「下载原文件」「树洞」权限，其余不变', r.text.slice(0, 200));
    ok((await call(wy, 'GET', '/api/treehole')).status === 200, '开启后班委可看树洞');
    r = await call(wy, 'GET', `/api/collect/tasks/${collectTaskId}/zip`);
    ok(r.status === 200, '开启后班委可打包导出收集原文件', String(r.status));
    r = await call(admin, 'PATCH', `/api/accounts/${wyId}`, { permissions: { material: false } });
    ok(r.status === 200 && r.json?.account?.permissions?.material === false && r.json.account.permissions.treehole === true, '单独关闭班委「纸质材料」权限（树洞保持开启）');
    eq((await call(wy, 'GET', '/api/material/panel')).status, 403, '关闭后班委看纸质面板 403');
    r = await call(admin, 'PATCH', `/api/accounts/${wyId}`, { permissions: { material: true } });
    eq(r.json?.account?.permissions?.material, true, '再打开纸质材料权限');

    // 角色调整：班委 ↔ 超管（权限随角色立即变化）
    r = await call(admin, 'PATCH', `/api/accounts/${wyId}`, { role: 'owner' });
    ok(r.status === 200 && r.json?.account?.role === 'owner' && r.json.account.roleLabel === '超管', '超管把班委提升为超管', r.text.slice(0, 160));
    eq((await call(wy, 'GET', '/api/audit')).status, 200, '提升后原班委立即拥有超管权限（可看审计）');
    r = await call(admin, 'PATCH', `/api/accounts/${wyId}`, { role: 'admin' });
    ok(r.status === 200 && r.json?.account?.role === 'admin', '超管把账号降回班委');
    eq((await call(wy, 'GET', '/api/audit')).status, 403, '降回后立即失去超管权限');

    // 重置密码：一次性新密码 + 旧会话全部失效 + 再次强制改密
    r = await call(admin, 'POST', `/api/accounts/${wyId}/reset-password`, {});
    const newPwd = r.json?.initialPassword || '';
    ok(r.status === 200 && newPwd.length >= 8 && newPwd !== 'Weiyuan2027!', '超管重置班委密码，返回新的一次性密码', r.text.slice(0, 120));
    eq((await call(wy, 'GET', '/api/auth/me')).status, 401, '重置后旧会话失效（/auth/me 401）');
    eq((await call(makeJar(), 'POST', '/api/auth/login', { username: 'weiyuan', password: 'Weiyuan2027!' })).status, 401, '重置后旧密码登录 401');
    const wy2 = makeJar();
    r = await call(wy2, 'POST', '/api/auth/login', { username: 'weiyuan', password: newPwd });
    ok(r.status === 200 && r.json?.mustChangePassword === true, '用新一次性密码登录，必须再次改密', r.text.slice(0, 160));
    r = await call(wy2, 'POST', '/api/auth/change-password', { currentPassword: newPwd, newPassword: 'Weiyuan2028!' });
    ok(r.status === 200 && r.json?.mustChangePassword === false, '改密后可正常进入');

    // 停用 / 恢复
    r = await call(admin, 'PATCH', `/api/accounts/${wyId}`, { disabled: true });
    ok(r.status === 200 && r.json?.account?.disabled === true, '超管停用班委账号');
    eq((await call(wy2, 'GET', '/api/auth/me')).status, 401, '停用后该账号会话立即失效');
    eq((await call(makeJar(), 'POST', '/api/auth/login', { username: 'weiyuan', password: 'Weiyuan2028!' })).status, 401, '停用后不能登录');
    await call(admin, 'PATCH', `/api/accounts/${wyId}`, { disabled: false });
    const wy3 = makeJar();
    r = await call(wy3, 'POST', '/api/auth/login', { username: 'weiyuan', password: 'Weiyuan2028!' });
    ok(r.status === 200 && !r.json?.mustChangePassword, '恢复后班委可正常登录');

    // 超管对自己账号的保护
    r = await call(admin, 'GET', '/api/accounts');
    const meAcc = (r.json?.accounts || []).find((a) => a.isSelf);
    ok(!!meAcc, '账号列表含自己（isSelf）');
    eq((await call(admin, 'PATCH', `/api/accounts/${meAcc.userId}`, { disabled: true })).status, 400, '不能停用自己');
    eq((await call(admin, 'PATCH', `/api/accounts/${meAcc.userId}`, { role: 'admin' })).status, 400, '不能把自己降为班委');
    eq((await call(admin, 'DELETE', `/api/accounts/${meAcc.userId}`)).status, 400, '不能删除自己的账号');
    eq((await call(admin, 'POST', `/api/accounts/${meAcc.userId}/reset-password`, {})).status, 400, '不能通过重置接口改自己密码（去设置里改）');

    // 多班级：新建（粘贴名单）
    r = await call(admin, 'POST', '/api/classes', {
      name: '测试2班', school: '测试大学', grade: '2026级',
      rosterText: 'M2026011 钱十一 qian@example.com 13900000011\nM2026012 孙十二 sun@example.com 13900000012',
      switch: false,
    });
    ok(r.status === 200 && r.json?.class?.id > 1 && r.json?.roster?.added === 2 && r.json?.switched === false, '超管新建班级并导入 2 人（不切换）', r.text.slice(0, 200));
    const class2 = r.json?.class?.id;
    r = await call(admin, 'GET', '/api/classes');
    ok(r.json?.classes?.length === 2 && r.json.classes.find((c) => c.id === class2)?.role === 'owner', 'GET /api/classes：2 个班且新班为 owner');
    eq((await call(admin, 'POST', '/api/classes', { name: '测试2班', school: '测试大学' })).status, 409, '同名校同校名的新建班级返回 409');

    // 切换当前班级：数据隔离
    r = await call(admin, 'POST', '/api/auth/switch-class', { classId: class2 });
    ok(r.status === 200 && r.json?.user?.classId === class2 && r.json?.class?.name === '测试2班', '切换当前班级到 测试2班', r.text.slice(0, 200));
    r = await call(admin, 'GET', '/api/overview');
    ok(r.status === 200 && r.json?.class?.id === class2 && r.json?.stats?.rosterCount === 2, '切换后总览显示 测试2班（2 人）');
    r = await call(admin, 'GET', `/api/collect/tasks/${collectTaskId}`);
    eq(r.status, 404, '原班（测试1班）的任务在新班不可见（404）');
    r = await call(admin, 'GET', '/api/collect/tasks');
    ok(r.status === 200 && r.json?.tasks?.length === 0, '新班文档收集任务列表为空');
    r = await call(admin, 'POST', '/api/collect/tasks', { title: '二班专项收集', description: '只属于二班', deadline: null });
    const task2Id = r.json?.task?.id;
    ok(r.status === 200 && task2Id > 0 && r.json.task.total === 2, '在新班新建收集任务（2 人）');
    await call(admin, 'POST', '/api/auth/switch-class', { classId: 1 });
    eq((await call(admin, 'GET', `/api/collect/tasks/${task2Id}`)).status, 404, '切回测试1班后看不到 测试2班 的任务（404）');
    eq((await call(admin, 'POST', '/api/auth/switch-class', { classId: 99999 })).status, 403, '切换到未授权班级返回 403');

    // 把已有账号加入另一个班（辅导员 / 多班班委）
    r = await call(admin, 'POST', `/api/classes/${class2}/members`, { username: 'weiyuan', role: 'admin' });
    ok(r.status === 200, '把已有班委账号加入 测试2班', r.text.slice(0, 160));
    eq((await call(admin, 'POST', `/api/classes/${class2}/members`, { username: 'weiyuan', role: 'admin' })).status, 409, '重复加入同一班级返回 409');
    eq((await call(admin, 'POST', `/api/classes/${class2}/members`, { username: 'nobody', role: 'admin' })).status, 404, '加入不存在的账号返回 404');
    r = await call(wy3, 'GET', '/api/classes');
    ok(r.status === 200 && r.json?.classes?.length === 2, '班委账号可见 2 个班');
    r = await call(wy3, 'POST', '/api/auth/switch-class', { classId: class2 });
    ok(r.status === 200 && r.json?.user?.classId === class2 && r.json.user.role === 'admin', '班委切换到 测试2班');
    r = await call(wy3, 'GET', '/api/roster');
    ok(r.status === 200 && r.json?.roster?.length === 2 && r.json.roster.every((m) => m.name !== '张三'), '班委在 测试2班 只看到该班 2 人');
    // 移出班级：会话自动回落到默认班
    r = await call(admin, 'DELETE', `/api/classes/${class2}/members/${wyId}`);
    ok(r.status === 200, '把班委移出 测试2班');
    r = await call(wy3, 'GET', '/api/auth/me');
    ok(r.status === 200 && r.json?.user?.classId === 1 && r.json.user.classes.length === 1, '被移出后班委会话自动回落到默认班（测试1班）', r.text.slice(0, 160));
    eq((await call(wy3, 'POST', '/api/auth/switch-class', { classId: class2 })).status, 403, '被移出后不能再切换到该班');

    // 按年级名单「班级」列自动分班
    const splitText = ['姓名\t学号\t班级', '周一\tM2026021\t自动化1班', '吴二\tM2026022\t自动化1班', '郑三\tM2026023\t自动化2班', '没班级\tM2026024\t'].join('\n');
    r = await call(admin, 'POST', '/api/classes/split-preview', { text: splitText });
    ok(r.status === 200 && r.json?.groups?.length === 2 && r.json.total === 3 && r.json.skippedCount === 1, '分班预览：2 个班、3 人、1 行缺班级被跳过', r.text.slice(0, 240));
    ok(r.json.groups.find((g) => g.name === '自动化1班')?.count === 2 && r.json.groups.find((g) => g.name === '自动化2班')?.count === 1, '分班预览人数正确');
    eq((await call(admin, 'POST', '/api/classes/split-preview', { text: '姓名\t学号\n甲\tM1' })).status, 400, '缺「班级」列的分班预览返回 400');
    r = await call(admin, 'POST', '/api/classes/split', { text: splitText });
    ok(r.status === 200 && r.json?.created?.length === 2 && r.json.created.every((c) => c.added >= 1), '一键按班级列建 2 个班并导入名单', r.text.slice(0, 240));
    eq((await call(admin, 'POST', '/api/classes/split', { text: splitText })).status, 409, '同名班级已存在时再次分班返回 409');
    const auto1 = r.json.created.find((c) => c.name === '自动化1班')?.id;
    const auto2 = r.json.created.find((c) => c.name === '自动化2班')?.id;
    r = await call(admin, 'GET', '/api/classes');
    ok(r.json?.classes?.length === 4, '分班后账号共管理 4 个班');
    await call(admin, 'POST', '/api/auth/switch-class', { classId: auto1 });
    r = await call(admin, 'GET', '/api/roster');
    ok(r.status === 200 && r.json?.roster?.length === 2 && r.json.roster.some((m) => m.name === '周一') && r.json.roster.some((m) => m.studentNo === 'M2026022'), '自动化1班 名单：周一、吴二（学号正确）', r.text.slice(0, 200));

    // 班级编辑 / 归档 / 恢复 / 默认班
    r = await call(admin, 'PATCH', `/api/classes/${class2}`, { name: '测试2班（改）', grade: '2027级' });
    ok(r.status === 200 && r.json?.class?.name === '测试2班（改）' && r.json.class.grade === '2027级', '修改班级信息');
    eq((await call(admin, 'PATCH', `/api/classes/${auto1}`, { archived: true })).status, 400, '不能归档当前正在使用的班级');
    r = await call(admin, 'PATCH', `/api/classes/${auto2}`, { archived: true });
    ok(r.status === 200 && r.json?.class?.archived === true, '归档其他班级', r.status + ' ' + r.text.slice(0, 240));
    r = await call(admin, 'GET', '/api/classes');
    ok(r.json.classes.find((c) => c.id === auto2)?.archived === true, 'GET /api/classes 显示已归档标记');
    eq((await call(admin, 'POST', '/api/auth/switch-class', { classId: auto2 })).status, 400, '不能切换到已归档的班级');
    r = await call(admin, 'PATCH', `/api/classes/${auto2}`, { archived: false });
    ok(r.status === 200 && r.json?.class?.archived === false, '恢复已归档的班级');
    r = await call(admin, 'POST', `/api/classes/${class2}/default`, {});
    ok(r.status === 200, '设为默认班级');
    r = await call(admin, 'GET', '/api/classes');
    ok(r.json.classes.find((c) => c.id === class2)?.isDefault === true, '默认班标记生效');

    // 账号删除（只属于当前班的账号彻底删除；仅剩其一不可移出）
    r = await call(admin, 'POST', '/api/accounts', { username: 'tempadmin', displayName: '临时账号', password: 'TempAdmin2026!', role: 'admin' });
    const tmpId = r.json?.account?.userId;
    ok(r.status === 200 && tmpId > 0, '新建临时账号用于删除测试');
    r = await call(admin, 'DELETE', `/api/accounts/${tmpId}`);
    ok(r.status === 200 && r.json?.deletedUser === true, '删除只属于当前班的账号 → 彻底删除', r.text.slice(0, 160));
    eq((await call(makeJar(), 'POST', '/api/auth/login', { username: 'tempadmin', password: 'TempAdmin2026!' })).status, 401, '被删除账号无法登录');
    eq((await call(admin, 'DELETE', '/api/classes/1/members/' + meAcc.userId)).status, 400, '不能把自己移出班级');
    eq((await call(admin, 'DELETE', `/api/classes/1/members/${wyId}`)).status, 400, '不能把只属于本班的账号「移出」（应使用删除账号）');

    // 把默认班切回 测试1班 并确认审计记录
    await call(admin, 'POST', '/api/classes/1/default', {});
    await call(admin, 'POST', '/api/auth/switch-class', { classId: 1 });
    r = await call(admin, 'GET', '/api/audit');
    const acts = new Set((r.json?.entries || []).map((e) => e.action));
    ok(['account.create', 'account.update', 'account.resetPassword', 'class.update', 'auth.switchClass'].every((a) => acts.has(a)), '测试1班审计覆盖账号 / 改班级 / 切班等新动作', [...acts].join(','));
    await call(admin, 'POST', '/api/auth/switch-class', { classId: auto2 });
    const audit2 = await call(admin, 'GET', '/api/audit');
    const acts2 = new Set((audit2.json?.entries || []).map((e) => e.action));
    ok(acts2.has('class.split') && acts2.has('class.archive'), '新班审计记录含「自动分班」「归档 / 恢复」', [...acts2].join(','));
    await call(admin, 'POST', '/api/auth/switch-class', { classId: auto1 });
    const audit0 = await call(admin, 'GET', '/api/audit');
    const acts0 = new Set((audit0.json?.entries || []).map((e) => e.action));
    ok(acts0.has('class.split') && acts0.has('account.create') && acts0.has('account.delete'), '分班得到的班审计含「自动分班」与在该班做的账号新增 / 删除', [...acts0].join(','));
    await call(admin, 'POST', '/api/auth/switch-class', { classId: class2 });
    const audit3 = await call(admin, 'GET', '/api/audit');
    ok((audit3.json?.entries || []).some((e) => e.action === 'class.create'), '新建班级的审计记在新班，含「新建班级」', [...new Set((audit3.json?.entries || []).map((e) => e.action))].join(','));
    await call(admin, 'POST', '/api/auth/switch-class', { classId: 1 });
    r = await call(admin, 'GET', '/api/overview');
    ok(r.status === 200 && r.json?.class?.id === 1 && r.json?.stats?.rosterCount === baseRosterN, '最终切回 测试1班，原名单仍在', r.status + ' ' + r.text.slice(0, 200));
  }

  /* ===================== I. 云端轻量版（0.13.0）：同意 → 打包 → 云端登录/写入 → 回拉 ===================== */
  {
    const cloudTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-cloud-selftest-'));
    const cDataDir = path.join(cloudTmp, 'data'); fs.mkdirSync(cDataDir);
    const cCloudData = path.join(cloudTmp, 'cloud-data'); fs.mkdirSync(cCloudData);
    const cDist = path.join(cloudTmp, 'dist-cloud');
    const cPort = await freePort();
    const cBase = `http://127.0.0.1:${cPort}`;
    const cenv = { ...process.env, DATA_DIR: cDataDir, PORT: String(cPort), HOST: '127.0.0.1', CC_TREEHOLE_COOLDOWN_MS: '0', CC_SMTP_INTERVAL_MS: '1' };
    const app2 = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server/index.js'], { cwd: root, env: cenv, stdio: ['ignore', 'pipe', 'pipe'] });
    let cloudSrv = null;
    const cCall = async (jar, baseUrl, method, p, body, headers = {}) => {
      const h = { ...headers };
      if (jar && jar.cookie) h.Cookie = jar.cookie;
      let payload;
      if (body !== undefined && body !== null) { payload = JSON.stringify(body); h['Content-Type'] = 'application/json'; }
      const res = await fetch(baseUrl + p, { method, headers: h, body: payload });
      if (jar) jar.update(res);
      const text = await res.text();
      let json = null; try { json = JSON.parse(text); } catch { /* ignore */ }
      return { status: res.status, json, text };
    };
    try {
      let up = false;
      for (let i = 0; i < 100 && !up; i++) { try { const r = await fetch(cBase + '/api/health'); up = r.ok; } catch { /* retry */ } if (!up) await sleep(100); }
      ok(up, '云端测试实例启动');
      const a2 = makeJar();
      let r = await cCall(a2, cBase, 'POST', '/api/setup', {
        school: '云端测试大学', college: '云端学院', grade: '2026级', className: '云端1班', term: '2026秋',
        admin: { username: 'cloudbz', displayName: '云端班长', password: 'CloudPass!2026' },
        rosterText: 'M2026901 甲同学 jia@example.com 13900009001\nM2026902 乙同学 yi@example.com 13900009002',
      });
      ok(r.status === 200, '云端测试：初始化班级');
      await cCall(a2, cBase, 'POST', '/api/material/tasks', { type: 'collect', title: '云端测试任务', notice: '', deadline: '' });
      let rp = await cCall(a2, cBase, 'GET', '/api/material/panel');
      const cTask = rp.json.tasks[0]; const cDetail = rp.json.detail;
      const cStDone = cDetail.statuses.find((s) => s.key === 's_done') || cDetail.statuses[0];
      const cRoster = cDetail.students.map((s) => ({ id: s.rosterId, name: s.name }));
      await cCall(a2, cBase, 'POST', '/api/collect/tasks', { title: '云端收集', description: '', deadline: null, allowTypes: ['doc'] });
      // 未同意：打包拒绝
      const bundleEnv = { ...process.env, DATA_DIR: cDataDir };
      let b = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'scripts/make-cloud-bundle.mjs', '--out', cDist], { cwd: root, env: bundleEnv, encoding: 'utf8' });
      ok(b.status !== 0 && !fs.existsSync(cDist), '未同意上云时打包脚本拒绝构建');
      // 少勾选 400，全勾选 200
      eq((await cCall(a2, cBase, 'POST', '/api/cloud/consent', { checks: { scope: true, l0: true, risk: true } })).status, 400, '少勾选一项同意返回 400');
      r = await cCall(a2, cBase, 'POST', '/api/cloud/consent', { checks: { scope: true, l0: true, risk: true, notify: true } });
      ok(r.status === 200 && r.json.consented === true, '4 项全勾选后同意上云');
      b = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'scripts/make-cloud-bundle.mjs', '--out', cDist, '--url', cBase], { cwd: root, env: bundleEnv, encoding: 'utf8' });
      ok(b.status === 0 && fs.existsSync(path.join(cDist, 'cloud-seed.json')), '同意后打包成功', (b.stderr || b.stdout || '').slice(0, 160));
      const seedPath = path.join(cDist, 'cloud-seed.json');
      const seedText = fs.existsSync(seedPath) ? fs.readFileSync(seedPath, 'utf8') : '';
      ok(seedText && !/jia@example\.com|13900009001/.test(seedText) && !fs.existsSync(path.join(cDist, 'web/index.html')) && !fs.existsSync(path.join(cDist, 'server/api.js')), '快照无邮箱手机；发布目录只含云端白名单');
      const seedObj = seedText ? JSON.parse(seedText) : {};
      ok(seedObj.roster?.length === 2 && seedObj.roster.every((x) => !('email' in x) && !('phone' in x)), '快照名单 2 人且无邮箱/手机列');
      const syncInfo = JSON.parse(fs.readFileSync(path.join(cDataDir, 'cloud-sync.json'), 'utf8'));
      ok(!!syncInfo.token && seedObj.syncTokenHash && !seedText.includes(syncInfo.token), '同步令牌明文只在 data/cloud-sync.json，快照只存哈希');
      r = await cCall(a2, cBase, 'GET', '/api/cloud/status');
      ok(r.json.syncConfigured === true, '打包后本机显示同步令牌已生成');
      // 启动云端
      const cloudPort2 = await freePort();
      const cloudBase = `http://127.0.0.1:${cloudPort2}`;
      const cloudEnv = { ...process.env, DATA_DIR: cCloudData, PORT: String(cloudPort2), HOST: '127.0.0.1', CLOUD_SEED_FILE: seedPath };
      cloudSrv = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server/cloud-entry.js'], { cwd: cDist, env: cloudEnv, stdio: ['ignore', 'pipe', 'pipe'] });
      let cup = false;
      for (let i = 0; i < 100 && !cup; i++) { try { const rr = await fetch(cloudBase + '/api/health'); cup = rr.ok; } catch { /* retry */ } if (!cup) await sleep(100); }
      ok(cup, '云端轻量版服务启动');
      if (cup) {
        const ch = await fetch(cloudBase + '/api/health').then((x) => x.json());
        ok(ch.mode === 'cloud-light' && ch.ok === true, '云端 health: mode=cloud-light');
        eq((await fetch(cloudBase + '/api/mcp', { method: 'POST' })).status, 404, '云端不提供 /api/mcp（404）');
        eq((await fetch(cloudBase + '/cloud-seed.json')).status, 404, '云端快照不能通过 HTTP 访问');
        const cdb = new DatabaseSync(path.join(cCloudData, 'cloud.db'), { readOnly: true });
        const cols = [];
        for (const t of cdb.prepare("SELECT name FROM sqlite_master WHERE type='table'").all()) for (const c of cdb.prepare(`PRAGMA table_info(${t.name})`).all()) cols.push(`${t.name}.${c.name}`);
        cdb.close();
        ok(cols.length > 0 && !cols.some((x) => /\.(email|phone|mobile|idcard|original_name|stored_name|api_key|password|note|batches)\b/i.test(x)), '云端库物理上没有 L0 字段');
        const ca = makeJar();
        eq((await cCall(ca, cloudBase, 'POST', '/api/auth/login', { username: 'cloudbz', password: 'wrong-pass-1' })).status, 401, '云端错密码 401');
        r = await cCall(ca, cloudBase, 'POST', '/api/auth/login', { username: 'cloudbz', password: 'CloudPass!2026' });
        ok(r.status === 200 && r.json.user.role === 'owner', '云端可用本机账号登录');
        r = await cCall(ca, cloudBase, 'GET', '/api/roster');
        ok(r.status === 200 && r.json.roster.length === 2 && !r.text.includes('@') && !r.text.includes('1390000'), '云端名单无邮箱手机');
        r = await cCall(ca, cloudBase, 'GET', '/api/collect/tasks');
        ok(r.status === 200 && r.json.tasks.length === 1, '云端收集进度可读');
        eq((await cCall(ca, cloudBase, 'GET', '/api/accounts')).status, 404, '云端没有账号管理接口');
        eq((await cCall(ca, cloudBase, 'GET', '/api/audit')).status, 404, '云端没有审计接口');
        r = await cCall(ca, cloudBase, 'POST', `/api/material/tasks/${cTask.id}/marks`, { rosterId: cRoster[1].id, statusId: cStDone.id, operator: '班委乙' });
        ok(r.status === 200 && r.json.ok, '云端纸质点选写入成功（白名单）');
        eq((await fetch(cloudBase + '/api/cloud/outbox')).status, 401, '拉取 outbox 无令牌 401');
        const ob = await fetch(cloudBase + '/api/cloud/outbox?since=0', { headers: { Authorization: 'Bearer ' + syncInfo.token } });
        const obJson = await ob.json();
        ok(ob.status === 200 && obJson.items.length === 1 && obJson.items[0].kind === 'material_mark', '同步令牌拉取 outbox 得 1 条 material_mark');
        r = await cCall(a2, cBase, 'POST', '/api/cloud/pull', { url: cloudBase });
        ok(r.status === 200 && r.json.summary.total === 1 && r.json.summary.applied === 1, '本机回拉：应用 1 条', r.text.slice(0, 160));
        rp = await cCall(a2, cBase, 'GET', '/api/material/panel');
        const merged = rp.json.detail.students.find((s) => s.rosterId === cRoster[1].id);
        ok(merged && merged.marked && merged.operator === '班委乙', '回拉后本机状态合并成功（操作人班委乙）', JSON.stringify(merged));
        r = await cCall(a2, cBase, 'POST', '/api/cloud/pull', { url: cloudBase });
        ok(r.status === 200 && r.json.summary.same === 1 && r.json.summary.applied === 0, '再次回拉幂等');
        await cCall(a2, cBase, 'POST', '/api/cloud/revoke', {});
        b = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'scripts/make-cloud-bundle.mjs', '--out', path.join(cloudTmp, 'dist-2')], { cwd: root, env: bundleEnv, encoding: 'utf8' });
        ok(b.status !== 0, '撤回同意后打包再次被拒绝');
        // 班委不能访问云端发布接口
        r = await cCall(a2, cBase, 'POST', '/api/accounts', { username: 'cloudbw', displayName: '云端班委', role: 'admin', password: 'CloudBw2026!' });
        const bw = makeJar();
        r = await cCall(bw, cBase, 'POST', '/api/auth/login', { username: 'cloudbw', password: 'CloudBw2026!' });
        ok(r.status === 200 && r.json.mustChangePassword === true, '云端测试：新建班委首次登录需改密');
        await cCall(bw, cBase, 'POST', '/api/auth/change-password', { currentPassword: 'CloudBw2026!', newPassword: 'CloudBw2027!' });
        eq((await cCall(bw, cBase, 'GET', '/api/cloud/status')).status, 403, '班委不能查看云端发布状态（403）');
      }
    } catch (e) {
      ok(false, '云端轻量版自测段异常', (e && e.stack) || String(e));
    } finally {
      try { app2.kill(); } catch { /* ignore */ }
      try { if (cloudSrv) cloudSrv.kill(); } catch { /* ignore */ }
      await sleep(150);
      try { fs.rmSync(cloudTmp, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }

  /* ===================== E. 限流（300 次/分钟） ===================== */
  let hit429 = false;
  for (let i = 0; i < 330 && !hit429; i++) {
    const rr = await call(null, 'POST', '/api/mcp', { jsonrpc: '2.0', id: i, method: 'ping' }, { Authorization: 'Bearer ' + agentKey });
    if (rr.status === 429) hit429 = true;
  }
  ok(hit429, '超过 300 次/分钟后返回 429');

  /* ===================== F. 只读演示（DEMO_ONLY / demo-entry / /api/demo/* / make-demo-bundle） ===================== */
  // 完整版（非演示）不提供演示接口
  r = await call(null, 'GET', '/api/demo/openapi.json');
  eq(r.status, 404, '完整版（非演示）不提供 /api/demo/openapi.json');
  r = await call(null, 'POST', '/api/demo/tool', { name: 'get_overview', args: {} });
  eq(r.status, 404, '完整版（非演示）不提供 /api/demo/tool');

  const demoDataDir = path.join(tmp, 'demo-should-not-exist');
  const demoPort = await freePort();
  const demoBase = `http://127.0.0.1:${demoPort}`;
  const demoProc = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server/demo-entry.js'], {
    cwd: root,
    env: { ...process.env, DATA_DIR: demoDataDir, PORT: String(demoPort), HOST: '127.0.0.1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  extraProcs.push(demoProc);
  let demoOut = '';
  demoProc.stdout.on('data', (d) => { demoOut += d.toString(); });
  demoProc.stderr.on('data', (d) => { demoOut += d.toString(); });
  ok(await waitHealthAt(demoBase), 'DEMO_ONLY 入口启动（/api/health）', demoOut.slice(-300));
  const demoFetch = async (method, p, body) => {
    const res = await fetch(demoBase + p, {
      method, redirect: 'manual',
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* ignore */ }
    return { status: res.status, json, text, location: res.headers.get('location') };
  };
  let d = await demoFetch('GET', '/');
  ok(d.status === 302 && d.location === '/?demo=1', 'DEMO_ONLY 根路径 302 到 /?demo=1');
  d = await demoFetch('GET', '/?demo=1');
  ok(d.status === 200 && /Class Copilot/.test(d.text), 'DEMO_ONLY /?demo=1 返回演示首页');
  d = await demoFetch('GET', '/api/health');
  ok(d.status === 200 && d.json?.ok === true && d.json?.version === '0.13.3' && d.json?.storage === 'memory', 'DEMO_ONLY 健康检查 version=0.13.3 storage=memory', d.text.slice(0, 120));
  d = await demoFetch('GET', '/api/setup/status');
  ok(d.status === 200 && d.json?.demo === true && d.json?.initialised === true, 'DEMO_ONLY setup/status 标记 demo=true');
  ok(!fs.existsSync(demoDataDir), 'DEMO_ONLY 不创建也不读取 DATA_DIR');

  d = await demoFetch('GET', '/api/demo/openapi.json');
  ok(d.status === 200 && /^3\.0/.test(d.json?.openapi || ''), 'openapi.json 是 OpenAPI 3.0', d.text.slice(0, 100));
  const demoPaths = Object.keys(d.json?.paths || {});
  ok(demoPaths.length === 15 && demoPaths.includes('/api/demo/tool/get_overview') && demoPaths.includes('/api/demo/tool/draft_preview'), 'openapi 含 15 个操作（14 只读工具 + draft_preview）', String(demoPaths.length));
  ok(!demoPaths.some((p) => p.includes('draft_collect_task') || p.includes('draft_namecheck_batch') || p.includes('draft_material_task')), 'openapi 不暴露任何 draft_* 写草稿工具');
  ok(Array.isArray(d.json?.servers) && d.json.servers[0]?.url === demoBase, 'openapi servers.url 指向当前演示站');
  ok(!!d.json?.paths?.['/api/demo/tool/list_tasks']?.post?.requestBody?.content?.['application/json']?.schema?.properties?.kind, 'openapi list_tasks 带参数 schema');
  ok(!!d.json?.paths?.['/api/demo/tool/draft_preview']?.post?.requestBody?.content?.['application/json']?.schema?.properties?.kind?.enum?.includes('collect_task'), 'openapi draft_preview 带 kind 枚举');
  ok(!/example\.com|139000000/.test(d.text), 'openapi.json 不含邮箱手机');

  d = await demoFetch('POST', '/api/demo/tool', { name: 'get_overview', args: {} });
  ok(d.status === 200 && d.json?.ok === true && d.json.result.collect?.openTasks === 2 && d.json.result.material?.openTasks === 2 && d.json.result.treehole?.unread === 3, 'POST /api/demo/tool get_overview 返回虚构示范班概览', d.text.slice(0, 200));
  d = await demoFetch('POST', '/api/demo/tool/treehole_unread', { limit: 3 });
  ok(d.status === 200 && d.json?.result?.posts?.length === 3 && d.json.result.posts.every((p) => p.care && p.care.level), 'POST /api/demo/tool/treehole_unread 每条带 care 分级');
  ok(d.json?.result?.careCounts?.concern >= 1, '演示树洞含至少 1 条「留意」示例');
  d = await demoFetch('POST', '/api/demo/tool/draft_preview', { kind: 'collect_task', title: '收集实验报告', deadline: '2026-12-31T23:59:00+08:00', allowTypes: ['doc', 'image'], maxMb: 20 });
  ok(d.status === 200 && d.json?.ok === true && /收集实验报告/.test(d.json?.result?.summary || '') && d.json?.result?.applied === false, 'draft_preview 收集任务只返回摘要且 applied=false', d.text.slice(0, 200));
  d = await demoFetch('POST', '/api/demo/tool', { name: 'draft_preview', args: { kind: 'material_task', type: 'collect', title: '收体检表' } });
  ok(d.status === 200 && /纸质材料任务/.test(d.json?.result?.summary || ''), 'draft_preview 通用入口支持纸质任务');
  d = await demoFetch('POST', '/api/demo/tool/draft_preview', { kind: 'namecheck_batch', taskId: 1, names: ['顾言', '不存在同学'] });
  ok(d.status === 200 && /名单核查/.test(d.json?.result?.summary || '') && /新增核对 1 人/.test(d.json?.result?.summary || '') && /名单外 1 人/.test(d.json?.result?.summary || ''), 'draft_preview 支持名单核查批次预览', d.text.slice(0, 240));
  d = await demoFetch('POST', '/api/demo/tool/draft_preview', { kind: 'bad' });
  eq(d.status, 400, 'draft_preview 非法 kind 返回 400');
  d = await demoFetch('POST', '/api/demo/tool/get_drafts', {});
  ok(d.status === 200 && d.json?.result?.count === 0, 'draft_preview 不落库（get_drafts 仍为 0）');
  d = await demoFetch('POST', '/api/demo/tool', { name: 'draft_collect_task', args: { title: 'x' } });
  eq(d.status, 404, '演示接口不暴露写草稿工具 draft_collect_task');
  d = await demoFetch('POST', '/api/demo/tool', { name: 'nope' });
  eq(d.status, 404, '演示接口未知工具返回 404');
  d = await demoFetch('POST', '/api/collect/tasks', { title: 'x' });
  eq(d.status, 403, 'DEMO_ONLY 下业务写接口 403');
  d = await demoFetch('POST', '/api/mcp', { jsonrpc: '2.0', id: 1, method: 'ping' });
  eq(d.status, 404, 'DEMO_ONLY 下 /api/mcp 返回 404');

  // 限流：单独起一个 CC_DEMO_RATE_MAX=2 的演示实例
  const rlPort = await freePort();
  const rlBase = `http://127.0.0.1:${rlPort}`;
  const rlProc = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server/demo-entry.js'], {
    cwd: root,
    env: { ...process.env, DATA_DIR: demoDataDir, PORT: String(rlPort), HOST: '127.0.0.1', CC_DEMO_RATE_MAX: '2' },
    stdio: 'ignore',
  });
  extraProcs.push(rlProc);
  ok(await waitHealthAt(rlBase), '演示限流测试实例启动');
  const rlCall = async () => {
    const res = await fetch(rlBase + '/api/demo/tool/get_overview', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    return res.status;
  };
  const rl1 = await rlCall();
  const rl2 = await rlCall();
  const rl3 = await rlCall();
  ok(rl1 === 200 && rl2 === 200 && rl3 === 429, '演示接口按 IP 限流（CC_DEMO_RATE_MAX=2 时第 3 次 429）', `${rl1}/${rl2}/${rl3}`);

  // 只读演示包生成：先在仓库里放一个未跟踪的「假备份目录」，验证绝不会被误打进包
  const bundleDecoy = path.join(root, `data-backup-selftest-${process.pid}`);
  extraCleanup.push(bundleDecoy);
  fs.mkdirSync(path.join(bundleDecoy, 'uploads'), { recursive: true });
  fs.writeFileSync(path.join(bundleDecoy, 'uploads', 'private.txt'), 'secret-selftest');
  fs.writeFileSync(path.join(root, `.selftest-untracked-${process.pid}.txt`), 'secret-selftest');
  extraCleanup.push(path.join(root, `.selftest-untracked-${process.pid}.txt`));
  const bundleDir = path.join(tmp, 'dist-demo-bundle');
  const bundle = spawnSync(process.execPath, [path.join(root, 'scripts', 'make-demo-bundle.mjs'), '--out', bundleDir], {
    cwd: root, encoding: 'utf8', env: { ...process.env },
  });
  eq(bundle.status, 0, 'make-demo-bundle.mjs 退出码 0', (bundle.stderr || bundle.stdout || '').slice(0, 300));
  ok(fs.existsSync(path.join(bundleDir, 'server', 'demo-entry.js')) && fs.existsSync(path.join(bundleDir, 'server', 'demo-api.js')) && fs.existsSync(path.join(bundleDir, 'web', 'index.html')) && fs.existsSync(path.join(bundleDir, 'package.json')), '演示包含 demo-entry / demo-api / 前端 / package.json');
  ok(!fs.existsSync(path.join(bundleDir, 'data')) && !fs.existsSync(path.join(bundleDir, 'uploads')) && !fs.existsSync(path.join(bundleDir, '.git')) && !fs.existsSync(path.join(bundleDir, '.workbuddy')), '演示包不含 data / uploads / .git / .workbuddy');
  ok(!fs.existsSync(path.join(bundleDir, path.basename(bundleDecoy))) && !fs.existsSync(path.join(bundleDir, `.selftest-untracked-${process.pid}.txt`)), '演示包不包含未提交的本地文件（假备份目录 data-backup-* / 未跟踪文件不进包）');
  const tracked = new Set(spawnSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'buffer' }).stdout.toString('utf8').split('\0').filter(Boolean));
  const bundleFiles = [];
  const bundleBad = [];
  (function walkBundle(dir) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      const rel = path.relative(bundleDir, full).split(path.sep).join('/');
      if (ent.isDirectory()) { if (['data', 'uploads', '.git', '.workbuddy', 'node_modules'].includes(ent.name)) bundleBad.push(rel); walkBundle(full); }
      else {
        bundleFiles.push(rel);
        if (/^\.env(\..*)?$/.test(ent.name) && ent.name !== '.env.example') bundleBad.push(rel);
        else if (/\.(db|db-wal|db-shm|key|log)$/i.test(ent.name) || ent.name === '.DS_Store') bundleBad.push(rel);
      }
    }
  })(bundleDir);
  ok(bundleBad.length === 0, '演示包不含 .env / *.db / *.key / .DS_Store 等敏感或运行文件', bundleBad.slice(0, 6).join(', '));
  const untrackedInBundle = bundleFiles.filter((f) => !tracked.has(f));
  ok(untrackedInBundle.length === 0, '演示包内每个文件都是仓库已跟踪文件（逐文件核对）', untrackedInBundle.slice(0, 6).join(', '));
  ok(/已忽略 \d+ 个未提交的本地文件/.test(bundle.stdout || ''), '演示包输出提示忽略了未提交的本地文件', (bundle.stdout || '').slice(-200));
  ok(/node server\/demo-entry\.js/.test(bundle.stdout || ''), '演示包输出提示启动命令与发布方式');
} catch (err) {
  failures.push('运行异常：' + (err && err.stack ? err.stack : String(err)));
  console.error(err);
} finally {
  try { bridge && bridge.close(); } catch { /* ignore */ }
  try { server && server.child.kill(); } catch { /* ignore */ }
  for (const p of extraProcs) { try { p.kill(); } catch { /* ignore */ } }
  await sleep(150);
  for (const p of extraCleanup) { try { fs.rmSync(p, { recursive: true, force: true }); } catch { /* ignore */ } }
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
}

console.log('');
if (failures.length) {
  console.error(`智能体自测失败：${failures.length} 项未通过（通过 ${pass} 项）`);
  for (const f of failures) console.error(' - ' + f);
  process.exit(1);
}
console.log(`智能体自测全部通过：${pass} 项（临时目录已清理，未触碰真实数据）`);
process.exit(0);
