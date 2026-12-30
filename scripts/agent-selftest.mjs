#!/usr/bin/env node
/**
 * 本机智能体（MCP）自测：用临时 DATA_DIR + 临时密钥，不碰真实数据。
 *
 * 覆盖：
 *  A. 未生成密钥 → /api/mcp 404；错误密钥 401；代理头 403；GET 405；演示模式 404
 *  B. 服务启动 → HTTP 初始化班级与示例数据（收集/纸质/树洞/名单核查）→ 走 stdio 桥
 *     initialize / tools/list / tools/call 全部工具
 *  C. 断言所有工具输出、审计里没有邮箱/手机号/树洞原文；审计写入 agent.<tool>
 *  D. GET /api/agent/status 不含密钥；install-workbuddy.mjs 合并 mcp.json 并保留其它服务、坏 JSON 不覆盖
 *  E. 末尾验证限流 429（300 次/分钟）
 * 全通过退出 0；有失败打印明细并退出 1。
 */
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ensureAgentKey } from '../server/agent-routes.js';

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
      CC_TREEHOLE_COOLDOWN_MS: '0', CC_SMTP_INTERVAL_MS: '1', ...extraEnv,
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
  eq(toolNames.length, 11, 'tools/list 返回 11 个工具');
  for (const n of ['get_class_info', 'get_overview', 'list_tasks', 'collect_progress', 'material_progress', 'mail_summary', 'who_missing', 'treehole_unread', 'namecheck_summary', 'namecheck_ocr_prompts', 'get_drafts']) {
    ok(toolNames.includes(n), '工具存在：' + n);
  }
  ok((m.result?.tools || []).every((t) => t.description && t.inputSchema && t.inputSchema.type === 'object'), '每个工具都有 description 与 object inputSchema');

  // 工具逐项
  let t = await bridge.callTool('get_class_info');
  allToolTexts.push(t.text);
  ok(!t.isError && t.data.class?.name === '测试1班' && t.data.rosterCount === 5, 'get_class_info 班级名与人数');
  eq(t.data.notifyEmailConfigured, false, 'get_class_info notifyEmailConfigured=false');
  ok(t.data.class?.school === '测试大学' && t.data.version === '0.11.0', 'get_class_info 学校与版本');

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

  /* ===================== D. 不泄露 + 审计 + 状态 + 安装脚本 ===================== */
  const joined = allToolTexts.join('\n');
  ok(!/example\.com/.test(joined), '所有工具输出不含邮箱');
  ok(!/139000000/.test(joined), '所有工具输出不含手机号');
  ok(!joined.includes(agentKey), '所有工具输出不含本机 key');

  r = await call(admin, 'GET', '/api/agent/status');
  ok(r.status === 200 && r.json?.enabled === true && r.json?.local === true && r.json?.toolCount === 11, 'agent/status 已启用且 11 个工具');
  eq(r.json?.pendingDrafts, 0, 'agent/status pendingDrafts=0');
  ok(!r.text.includes(agentKey), 'agent/status 响应不含密钥');

  r = await call(admin, 'GET', '/api/audit');
  const entries = r.json?.entries || [];
  for (const name of ['get_class_info', 'get_overview', 'list_tasks', 'collect_progress', 'material_progress', 'mail_summary', 'who_missing', 'treehole_unread', 'namecheck_summary', 'namecheck_ocr_prompts', 'get_drafts']) {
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

  /* ===================== E. 限流（300 次/分钟） ===================== */
  let hit429 = false;
  for (let i = 0; i < 330 && !hit429; i++) {
    const rr = await call(null, 'POST', '/api/mcp', { jsonrpc: '2.0', id: i, method: 'ping' }, { Authorization: 'Bearer ' + agentKey });
    if (rr.status === 429) hit429 = true;
  }
  ok(hit429, '超过 300 次/分钟后返回 429');
} catch (err) {
  failures.push('运行异常：' + (err && err.stack ? err.stack : String(err)));
  console.error(err);
} finally {
  try { bridge && bridge.close(); } catch { /* ignore */ }
  try { server && server.child.kill(); } catch { /* ignore */ }
  await sleep(150);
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
