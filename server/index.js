import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { openDb } from './db.js';
import { createStore } from './store.js';
import { createLimiter } from './ratelimit.js';
import { createApi } from './api.js';

const db = openDb(config.dataDir);
const store = createStore(db);
store.purgeExpiredSessions();
const backfilled = store.backfillClassPublicIds();
if (backfilled) console.log(`已为 ${backfilled} 个班级补生成同学入口编号`);
const stalledMailSends = store.recoverStalledMailSends();
if (stalledMailSends) console.log(`已把 ${stalledMailSends} 个因服务重启中断的 SMTP 发送批次标记为中断，可在发送记录里补发`);

const limiters = {
  account: createLimiter({ windowMs: 15 * 60 * 1000, maxFails: 5, lockMs: 10 * 60 * 1000 }),
  ip: createLimiter({ windowMs: 15 * 60 * 1000, maxFails: 30, lockMs: 10 * 60 * 1000 }),
};

const api = createApi({ store, config, limiters, version: config.version });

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

server.listen(config.port, config.host, () => {
  console.log(`Class Copilot ${config.version} 已启动：http://${config.host}:${config.port}`);
  console.log(`数据目录：${config.dataDir}`);
});

const timer = setInterval(() => store.purgeExpiredSessions(), 60 * 60 * 1000);
timer.unref();
