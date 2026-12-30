/**
 * 静态文件服务（零依赖）：index.js（完整版 / ?demo=1 内嵌演示）与 demo-entry.js（只读演示入口）共用。
 * - 只允许 GET / HEAD；
 * - 防目录穿越；
 * - 统一安全响应头（CSP 等）；
 * - extraHeaders(req, url) 可为首页追加响应头（例如演示 cookie）。
 */
import fs from 'node:fs';
import path from 'node:path';

export const MIME = {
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

export const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
  'X-Frame-Options': 'SAMEORIGIN',
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'self'",
};

/**
 * @param {{ webDir: string, extraIndexHeaders?: (req: import('node:http').IncomingMessage, url: URL) => Record<string,string> }} opts
 */
export function createStaticHandler({ webDir, extraIndexHeaders }) {
  const webRoot = path.resolve(webDir);
  return function serveStatic(req, res, pathname, url) {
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
      let extra = {};
      if ((pathname === '/' || pathname === '/index.html') && typeof extraIndexHeaders === 'function') {
        extra = extraIndexHeaders(req, url) || {};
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
  };
}
