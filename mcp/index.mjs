#!/usr/bin/env node
/**
 * Class Copilot 本机智能体 stdio 桥（零依赖）：
 * WorkBuddy（或任意 MCP 客户端）通过 stdio 启动本脚本，脚本逐行读 JSON-RPC，
 * 转发到本机服务 POST http://127.0.0.1:3700/api/mcp（带 data/agent.key），再把响应原样写回 stdout。
 *
 * 环境变量：
 *   CC_URL      本机服务地址（默认 http://127.0.0.1:3700）
 *   CC_KEY_FILE 本机智能体密钥文件路径（默认 <仓库>/data/agent.key）
 * 密钥只在请求头里使用，不打印、不落日志。
 */
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const BASE_URL = String(process.env.CC_URL || 'http://127.0.0.1:3700').replace(/\/+$/, '');
const KEY_FILE = process.env.CC_KEY_FILE
  ? path.resolve(process.env.CC_KEY_FILE)
  : path.resolve(here, '..', 'data', 'agent.key');
const TIMEOUT_MS = Number(process.env.CC_MCP_TIMEOUT_MS) > 0 ? Number(process.env.CC_MCP_TIMEOUT_MS) : 30000;

function log(msg) {
  try { process.stderr.write(`[class-copilot-mcp] ${msg}\n`); } catch { /* ignore */ }
}

function readKey() {
  try {
    return fs.readFileSync(KEY_FILE, 'utf8').trim();
  } catch {
    return '';
  }
}

function writeLine(obj) {
  try { process.stdout.write(JSON.stringify(obj) + '\n'); } catch { /* ignore */ }
}

function rpcErrorFor(line, message) {
  let id = null;
  let hasId = false;
  try {
    const msg = JSON.parse(line);
    if (msg && Object.prototype.hasOwnProperty.call(msg, 'id')) { id = msg.id; hasId = true; }
  } catch { /* ignore */ }
  if (!hasId) return null; // 通知不需要错误回包
  return { jsonrpc: '2.0', id, error: { code: -32000, message } };
}

async function forward(line) {
  const key = readKey();
  if (!key) {
    const e = rpcErrorFor(line, '本机智能体接入未启用：找不到密钥文件 ' + KEY_FILE + '（请先运行 node scripts/install-workbuddy.mjs）');
    if (e) writeLine(e);
    return;
  }
  let res;
  try {
    res = await fetch(BASE_URL + '/api/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
      body: line,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    const hint = err && err.name === 'TimeoutError'
      ? `请求超时（${TIMEOUT_MS}ms）`
      : '无法连接本机 Class Copilot 服务（' + BASE_URL + '），请确认应用已启动';
    log(hint);
    const e = rpcErrorFor(line, hint);
    if (e) writeLine(e);
    return;
  }
  const text = await res.text();
  if (res.status === 202) return; // 通知：无响应体
  if (!res.ok) {
    let hint = `本机服务返回 ${res.status}`;
    if (res.status === 401) hint = '智能体密钥不正确（请重新运行 node scripts/install-workbuddy.mjs 对齐密钥）';
    else if (res.status === 404) hint = '本机服务未启用智能体接入（请重新运行 node scripts/install-workbuddy.mjs）';
    else if (res.status === 429) hint = '请求过于频繁，请稍后再试';
    log(hint);
    // 若服务端给了 JSON-RPC 错误体（如 -32700），直接回传
    try {
      const parsed = JSON.parse(text);
      if (parsed && parsed.jsonrpc === '2.0') { writeLine(parsed); return; }
    } catch { /* ignore */ }
    const e = rpcErrorFor(line, hint);
    if (e) writeLine(e);
    return;
  }
  try {
    const parsed = JSON.parse(text);
    writeLine(parsed);
  } catch {
    const e = rpcErrorFor(line, '本机服务返回了无法解析的内容');
    if (e) writeLine(e);
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let chain = Promise.resolve();
rl.on('line', (line) => {
  const trimmed = String(line || '').trim();
  if (!trimmed) return;
  chain = chain.then(() => forward(trimmed)).catch((err) => {
    log('内部错误：' + (err && err.message ? err.message : String(err)));
  });
});
rl.on('close', () => {
  chain.finally(() => process.exit(0));
});
process.on('uncaughtException', (err) => log('uncaught: ' + (err && err.message ? err.message : String(err))));
process.on('unhandledRejection', (err) => log('unhandled: ' + (err && err.message ? err.message : String(err))));
