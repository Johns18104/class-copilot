import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(root, 'data');

function envBool(name, fallback) {
  const v = process.env[name];
  if (v === undefined || v === '') return fallback;
  return /^(1|true|yes|on)$/i.test(String(v));
}

export const config = {
  root,
  webDir: path.join(root, 'web'),
  dataDir,
  uploadsDir: path.join(dataDir, 'uploads'),
  port: Number(process.env.PORT || 3700),
  host: process.env.HOST || '127.0.0.1',
  /** 在反向代理（HTTPS）后部署时设为 1，cookie 才会带 Secure */
  trustProxy: envBool('TRUST_PROXY', false),
  /** 强制 cookie 带 Secure（HTTPS 部署时用） */
  cookieSecure: envBool('COOKIE_SECURE', false),
  sessionDays: 7,
  version: '0.2.0',
};
