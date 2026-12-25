import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { openDb } from './db.js';
import { createStore } from './store.js';
import { createStorage } from './storage.js';
import { createLimiter } from './ratelimit.js';
import { createApi } from './api.js';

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

function serveStatic(req, res, pathname) {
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
    res.writeHead(200, {
      'Content-Type': type,
      'Content-Length': buf.length,
      'Cache-Control': 'no-cache',
      ...SECURITY_HEADERS,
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
    api.handle(req, res, url);
    return;
  }
  serveStatic(req, res, url.pathname);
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
    console.log(`文件存储：对象存储（S3 兼容）${storage.endpointHost} / 桶 ${storage.bucket}${storage.prefix ? ` / 前缀 ${storage.prefix}` : ''}`);
  } else {
    console.log('文件存储：本地磁盘（uploads/）');
  }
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
