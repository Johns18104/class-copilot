#!/usr/bin/env node
/**
 * 一键把 Class Copilot 接到本机 WorkBuddy 的智能体（MCP）：
 *   1) 检查 Node 版本（>= 22.13）
 *   2) 生成（或保留）data/agent.key（0600，仅存本机，不打印内容）
 *   3) 合并 ~/.workbuddy/mcp.json：新增/更新 class-copilot 条目（保留其它 MCP 服务）
 *   4) 复制 skills/class-copilot-agent 到 ~/.workbuddy/skills/
 *   5) 打印重启与验证步骤
 *
 * 用法：node scripts/install-workbuddy.mjs
 * 可选：--mcp-file <path> --skills-dir <path> --key-file <path> --url <url> --skip-skill
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureAgentKey } from '../server/agent-routes.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const hasFlag = (n) => argv.includes(n);
const opt = (n, def) => {
  const i = argv.indexOf(n);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : def;
};

function fail(msg) {
  console.error('安装失败：' + msg);
  process.exit(1);
}

/* 1) Node 版本 */
const [maj, min] = String(process.versions.node).split('.').map(Number);
if (maj < 22 || (maj === 22 && min < 13)) {
  fail(`需要 Node.js >= 22.13（当前 ${process.versions.node}）。请先升级 Node 后再运行。`);
}

/* 2) 密钥 */
const keyFile = path.resolve(opt('--key-file', process.env.CC_AGENT_KEY_FILE || path.join(root, 'data', 'agent.key')));
let keyInfo;
try {
  keyInfo = ensureAgentKey(keyFile);
} catch (err) {
  fail(`无法写入密钥文件 ${keyFile}（${err.message}）`);
}

/* 3) 合并 WorkBuddy MCP 配置 */
const mcpIndex = path.join(root, 'mcp', 'index.mjs');
if (!fs.existsSync(mcpIndex)) fail(`找不到 ${mcpIndex}（请确认在完整仓库目录里运行）`);
const url = String(opt('--url', process.env.CC_URL || `http://127.0.0.1:${process.env.PORT || 3700}`)).replace(/\/+$/, '');
const mcpFile = path.resolve(opt('--mcp-file', path.join(os.homedir(), '.workbuddy', 'mcp.json')));
const entry = {
  command: process.execPath,
  args: [mcpIndex],
  env: { CC_URL: url, CC_KEY_FILE: keyFile },
};
const snippet = JSON.stringify({ mcpServers: { 'class-copilot': entry } }, null, 2);

let cfg = { mcpServers: {} };
let others = 0;
if (fs.existsSync(mcpFile)) {
  let raw = '';
  try { raw = fs.readFileSync(mcpFile, 'utf8'); } catch (err) { fail(`读取 ${mcpFile} 失败（${err.message}）`); }
  if (raw.trim()) {
    let parsed;
    try { parsed = JSON.parse(raw); } catch {
      console.error(`现有 ${mcpFile} 不是合法 JSON，为避免破坏原有配置，本次没有改动它。请手动把下面这段合并进去（或修好 JSON 后重跑本脚本）：\n\n${snippet}\n`);
      process.exit(1);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      console.error(`现有 ${mcpFile} 内容格式不是对象，未改动。请手动合并：\n\n${snippet}\n`);
      process.exit(1);
    }
    cfg = parsed;
    if (cfg.mcpServers === undefined) cfg.mcpServers = {};
    if (!cfg.mcpServers || typeof cfg.mcpServers !== 'object' || Array.isArray(cfg.mcpServers)) {
      console.error(`现有 ${mcpFile} 的 mcpServers 不是对象，未改动。请手动合并：\n\n${snippet}\n`);
      process.exit(1);
    }
    others = Object.keys(cfg.mcpServers).filter((k) => k !== 'class-copilot').length;
    try { fs.copyFileSync(mcpFile, mcpFile + '.bak'); } catch { /* 备份失败不阻塞 */ }
  }
}
cfg.mcpServers['class-copilot'] = entry;
fs.mkdirSync(path.dirname(mcpFile), { recursive: true });
fs.writeFileSync(mcpFile, JSON.stringify(cfg, null, 2) + '\n', 'utf8');

/* 4) 安装技能 */
const skillsDir = path.resolve(opt('--skills-dir', path.join(os.homedir(), '.workbuddy', 'skills')));
const skillSrc = path.join(root, 'skills', 'class-copilot-agent');
const skillDest = path.join(skillsDir, 'class-copilot-agent');
let skillOk = false;
if (!hasFlag('--skip-skill') && fs.existsSync(skillSrc)) {
  try {
    fs.mkdirSync(skillsDir, { recursive: true });
    fs.rmSync(skillDest, { recursive: true, force: true });
    fs.cpSync(skillSrc, skillDest, { recursive: true });
    skillOk = true;
  } catch (err) {
    console.warn(`提示：技能复制失败（${err.message}），不影响 MCP 工具使用；可稍后手动复制 ${skillSrc} 到 ${skillDest}`);
  }
}

/* 5) 结果 */
console.log('已接入本机 WorkBuddy 智能体：');
console.log(`- 密钥文件：${keyFile}（${keyInfo.created ? '新生成' : '已存在沿用'}，权限 0600，不会显示内容）`);
console.log(`- MCP 配置：${mcpFile}（写入 class-copilot 条目${others ? `，保留其它 ${others} 个服务` : ''}；原文件已备份为 mcp.json.bak）`);
if (skillOk) console.log(`- 智能体技能：${skillDest}`);
console.log('');
console.log('下一步：');
console.log('1. 确认应用正在运行：node server.js（或 npm start），地址 ' + url);
console.log('2. 重启 WorkBuddy 桌面端（或重新打开一个对话），让它重新加载 MCP 配置');
console.log('3. 在 WorkBuddy 里问一句：「看看我们班现在有哪些任务没交」');
console.log('4. 打不开时检查：应用是否启动；' + mcpFile + ' 里 class-copilot 的 command 是否指向当前 Node');
