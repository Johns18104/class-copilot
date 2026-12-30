import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { openDb } from './db.js';
import { createStore } from './store.js';
import { createStorage } from './storage.js';
import { createLimiter } from './ratelimit.js';
import { createApi } from './api.js';
import { createDemoWorld } from './demo.js';
import { readAgentKey } from './agent-routes.js';

let config;
try {
  ({ config } = await import('./config.js'));
} catch (err) {
  console.error(`启动失败：${err.message}`);
  process.exit(1);
}

let db;
try {
  db = openDb(config.dataDir);
} catch (err) {
  console.error(`启动失败：无法打开数据目录 ${config.dataDir}（${err.message}）。请检查 DATA_DIR 是否存在且当前用户可写；Docker 部署请确认持久卷已挂载且属主正确。`);
  process.exit(1);
}
const store = createStore(db);
const storage = createStorage(config);
store.purgeExpiredSessions();
const backfilled = store.backfillClassPublicIds();
if (backfilled) console.log(`已为 ${backfilled} 个班级补生成同学入口编号`);
const stalledMailSends = store.recoverStalledMailSends();
if (stalledMailSends) console.log(`已把 ${stalledMailSends} 个因服务重启中断的 SMTP 发送批次标记为中断，可在发送记录里补发`);

const limiters = {
  account: createLimiter({ windowMs: 15 * 60 * 1000, maxFails: 5, lockMs: 10 * 60 * 1000 }),
  ip: createLimiter({ windowMs: 15 * 60 * 1000, maxFails: 30, lockMs: 10 * 60 * 1000 }),
};

const api = createApi({ store, config, limiters, storage, version: config.version });

/* ---------- 演示模式（?demo=1）：独立内存库 + 虚构数据，只读浏览，不碰真实数据 ---------- */
let demoWorld = null;
try {
  demoWorld = await createDemoWorld({ config, version: config.version });
} catch (err) {
  console.error(`演示模式初始化失败（不影响正常使用，只是 /?demo=1 不可用）：${err.message}`);
}

const DEMO_COOKIE = 'cc_demo';
function isSecureReq(req) {
  if (config.cookieSecure) return true;
  if (typeof req.socket.encrypted === 'boolean' && req.socket.encrypted) return true;
  return config.trustProxy && req.headers['x-forwarded-proto'] === 'https';
}
function hasDemoCookie(req) {
  return /(?:^|;\s*)cc_demo=1(?:;|$)/.test(String(req.headers.cookie || ''));
}
/** 这次请求是否走演示模式：?demo=1 进入，?demo=0 退出，其余看 cc_demo 会话 cookie */
function wantsDemo(req, url) {
  if (!demoWorld) return false;
  const q = url.searchParams.get('demo');
  if (q === '1') return true;
  if (q === '0') return false;
  return hasDemoCookie(req);
}
function demoCookieHeader(req, on) {
  const secure = isSecureReq(req) ? '; Secure' : '';
  return on
    ? `${DEMO_COOKIE}=1; Path=/; HttpOnly; SameSite=Lax${secure}`
    : `${DEMO_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`;
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2',
};

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
  'X-Frame-Options': 'SAMEORIGIN',
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'self'",
};

const webRoot = path.resolve(config.webDir);

function serveStatic(req, res, pathname, url) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD', ...SECURITY_HEADERS });
    res.end('Method Not Allowed');
    return;
  }
  let rel;
  try {
    rel = decodeURIComponent(pathname);
  } catch {
    res.writeHead(400, SECURITY_HEADERS);
    res.end('Bad Request');
    return;
  }
  if (rel === '/') rel = '/index.html';
  let filePath = path.resolve(webRoot, '.' + rel);
  if (filePath !== webRoot && !filePath.startsWith(webRoot + path.sep)) {
    res.writeHead(403, SECURITY_HEADERS);
    res.end('Forbidden');
    return;
  }
  try {
    if (fs.statSync(filePath).isDirectory()) filePath = path.join(filePath, 'index.html');
  } catch { /* stat 失败交给下面的 404 */ }

  fs.readFile(filePath, (err, buf) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', ...SECURITY_HEADERS });
      res.end('Not Found');
      return;
    }
    const type = MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
    const extra = {};
    // 首页带 ?demo=1 进入演示（写会话 cookie，后续接口与下载都自动走演示模式）；?demo=0 退出
    if (pathname === '/' || pathname === '/index.html') {
      const demoParam = url && url.searchParams.get('demo');
      if (demoParam === '1' && demoWorld) extra['Set-Cookie'] = demoCookieHeader(req, true);
      else if (demoParam === '0') extra['Set-Cookie'] = demoCookieHeader(req, false);
    }
    res.writeHead(200, {
      'Content-Type': type,
      'Content-Length': buf.length,
      'Cache-Control': 'no-cache',
      ...SECURITY_HEADERS,
      ...extra,
    });
    res.end(req.method === 'HEAD' ? undefined : buf);
  });
}

const server = http.createServer((req, res) => {
  let url;
  try {
    url = new URL(req.url, 'http://localhost');
  } catch {
    res.writeHead(400);
    res.end('Bad Request');
    return;
  }
  if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
    // /api/health 永远反映真实服务状态；其余接口在演示模式下由独立的内存演示实例处理
    if (url.pathname !== '/api/health' && wantsDemo(req, url)) demoWorld.api.handle(req, res, url);
    else api.handle(req, res, url);
    return;
  }
  serveStatic(req, res, url.pathname, url);
});

server.on('error', (err) => {
  if (err && err.code === 'EADDRINUSE') {
    console.error(`启动失败：端口 ${config.port} 已被占用。请先停止占用该端口的进程，或用 PORT 环境变量换一个端口。`);
  } else if (err && err.code === 'EACCES') {
    console.error(`启动失败：没有权限监听 ${config.host}:${config.port}（1024 以下端口需要管理员权限）。`);
  } else {
    console.error(`启动失败：${err && err.message ? err.message : err}`);
  }
  try { db.close(); } catch { /* ignore */ }
  process.exit(1);
});

server.listen(config.port, config.host, () => {
  const displayHost = config.host === '0.0.0.0' || config.host === '::' ? '127.0.0.1' : config.host;
  console.log(`Class Copilot ${config.version} 已启动：http://${config.host}:${config.port}（本机访问 http://${displayHost}:${config.port}）`);
  console.log(`数据目录：${config.dataDir}`);
  if (storage.mode === 's3') {
    console.log('文件存储：对象存储（S3 兼容），端点 / 桶 / 前缀见 S3_* 环境变量');
  } else {
    console.log('文件存储：本地磁盘（uploads/）');
  }
  if (demoWorld) console.log('演示模式：访问 /?demo=1 可只读浏览虚构示例数据（独立内存数据库，不影响本机真实数据）');
  console.log(readAgentKey(config.agent.keyFile)
    ? '本机智能体接入：已启用（MCP 入口 /api/mcp 仅本机可访问）'
    : '本机智能体接入：未启用（运行 node scripts/install-workbuddy.mjs 可一键接入本机 WorkBuddy）');
  if (config.trustProxy) console.log('反向代理模式：已信任 X-Forwarded-For / X-Forwarded-Proto');
  if (config.host !== '127.0.0.1' && config.host !== 'localhost' && config.host !== '::1' && !config.trustProxy) {
    console.log('提示：当前监听非本机地址；如果放在 HTTPS 反向代理后面，请设置 TRUST_PROXY=1 和 APP_URL=https://你的域名');
  }
});

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`收到 ${signal}，正在关闭服务…`);
  const finish = () => {
    try { db.close(); } catch { /* ignore */ }
    process.exit(0);
  };
  server.close(finish);
  if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections();
  setTimeout(finish, 5000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

const timer = setInterval(() => store.purgeExpiredSessions(), 60 * 60 * 1000);
timer.unref();
