#!/usr/bin/env node
/**
 * 只读演示入口（比赛 / 展示用）：node server/demo-entry.js
 *
 * - DEMO_ONLY：只用内存演示库（虚构示范班）+ 内存文件存储，绝不打开 / 创建真实 data/ 与 uploads/；
 * - 首页 `/` 直接跳到 `/?demo=1`；所有 API 请求都走演示实例：非 GET/HEAD 一律 403，
 *   仅保留对外只读演示接口 /api/demo/openapi.json 与 /api/demo/tool*（只读工具 + draft_preview，不落库）；
 * - 无 /api/mcp、无真实登录、无 SMTP、无任何外发；
 * - 默认监听 0.0.0.0:$PORT（供云沙箱 / WorkBuddy「发布为应用」访问），可用 HOST/PORT 覆盖。
 */
import http from 'node:http';
import { config } from './config.js';
import { createDemoWorld } from './demo.js';
import { createStaticHandler } from './static.js';

process.env.DEMO_ONLY = '1';

const version = config.version;
const port = Number(process.env.PORT || 3700);
const host = process.env.HOST || '0.0.0.0';

let demoWorld;
try {
  demoWorld = await createDemoWorld({ config: { ...config, port }, version });
} catch (err) {
  console.error(`启动失败：演示数据初始化出错（${err && err.message ? err.message : err}）`);
  process.exit(1);
}

const serveStatic = createStaticHandler({
  webDir: config.webDir,
  extraIndexHeaders() {
    // 统一带演示 cookie（前端实际以 /api/setup/status 的 demo 标记为准），不写任何真实状态
    return { 'Set-Cookie': 'cc_demo=1; Path=/; HttpOnly; SameSite=Lax' };
  },
});

const server = http.createServer((req, res) => {
  let url;
  try {
    url = new URL(req.url, 'http://localhost');
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Bad Request');
    return;
  }
  // 只读演示：根路径直接进 /?demo=1
  if (url.pathname === '/' && url.searchParams.get('demo') !== '1') {
    res.writeHead(302, { Location: '/?demo=1', 'Cache-Control': 'no-store' });
    res.end();
    return;
  }
  if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
    demoWorld.api.handle(req, res, url);
    return;
  }
  serveStatic(req, res, url.pathname, url);
});

server.on('error', (err) => {
  if (err && err.code === 'EADDRINUSE') {
    console.error(`启动失败：端口 ${port} 已被占用。可用 PORT 环境变量换一个端口。`);
  } else {
    console.error(`启动失败：${err && err.message ? err.message : err}`);
  }
  process.exit(1);
});

server.listen(port, host, () => {
  const shown = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
  console.log(`Class Copilot 只读演示版 ${version} 已启动：http://${host}:${port}（本机访问 http://${shown}:${port}/?demo=1）`);
  console.log('只读模式（DEMO_ONLY）：仅使用内存演示库（虚构示范班），不读取也不写入本机 data/ 与 uploads/；所有写操作会被拒绝。');
  console.log('对外只读演示接口：GET /api/demo/openapi.json · POST /api/demo/tool（只读工具 + draft_preview，不落库）');
});

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`收到 ${signal}，正在关闭演示服务…`);
  const finish = () => process.exit(0);
  server.close(finish);
  if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections();
  setTimeout(finish, 5000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
