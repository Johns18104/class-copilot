import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(root, 'data');

function envBool(name, fallback) {
  const v = process.env[name];
  if (v === undefined || v === '') return fallback;
  return /^(1|true|yes|on)$/i.test(String(v));
}

/** 上传文件存储：默认本地磁盘；设置 S3_ENDPOINT 后切到 S3 兼容对象存储 */
function readStorageConfig() {
  const env = process.env;
  const endpointRaw = String(env.S3_ENDPOINT || '').trim();
  if (!endpointRaw) return { mode: 'local' };

  const required = { S3_BUCKET: '存储桶', S3_ACCESS_KEY_ID: 'Access Key ID', S3_SECRET_ACCESS_KEY: 'Secret Access Key' };
  const missing = Object.keys(required).filter((k) => !String(env[k] || '').trim());
  if (missing.length) {
    throw new Error(`对象存储配置不完整：缺少 ${missing.map((k) => `${k}（${required[k]}）`).join('、')}；不需要对象存储请清空 S3_ENDPOINT 使用本地磁盘`);
  }
  let endpoint;
  try {
    endpoint = new URL(endpointRaw);
  } catch {
    throw new Error(`S3_ENDPOINT 不是合法的地址：${endpointRaw}（示例：https://cos.ap-shanghai.myqcloud.com）`);
  }
  if (endpoint.protocol !== 'http:' && endpoint.protocol !== 'https:') {
    throw new Error('S3_ENDPOINT 只支持 http:// 或 https:// 地址');
  }
  // 路径风格（endpoint/bucket/key）还是虚拟主机风格（bucket.endpoint/key）：
  // IP 端点（MinIO 等）只能路径风格；域名端点默认虚拟主机风格（COS / OSS / AWS 通用），可用 S3_PATH_STYLE 强制
  const isIpHost = /^\d{1,3}(\.\d{1,3}){3}$/.test(endpoint.hostname) || endpoint.hostname.includes(':');
  const pathStyleRaw = String(env.S3_PATH_STYLE ?? '').trim();
  const pathStyle = pathStyleRaw === '' ? isIpHost : /^(1|true|yes|on)$/i.test(pathStyleRaw);
  const timeout = Number(env.S3_TIMEOUT_MS);
  return {
    mode: 's3',
    endpoint,
    bucket: String(env.S3_BUCKET).trim(),
    region: String(env.S3_REGION || 'us-east-1').trim() || 'us-east-1',
    prefix: (String(env.S3_PREFIX ?? '').trim() || 'class-copilot').replace(/^\/+|\/+$/g, ''),
    pathStyle,
    accessKeyId: String(env.S3_ACCESS_KEY_ID).trim(),
    secretAccessKey: String(env.S3_SECRET_ACCESS_KEY).trim(),
    timeoutMs: Number.isFinite(timeout) && timeout > 0 ? timeout : 30000,
  };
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
  /** 本机 WorkBuddy 执行通知任务时使用的服务地址；留空则用管理员访问页面时的地址 */
  appUrl: String(process.env.APP_URL || '').replace(/\/+$/, ''),
  /** 本机智能体（MCP）接入：密钥文件路径（0600，不进仓库、不进日志） */
  agent: {
    keyFile: process.env.CC_AGENT_KEY_FILE ? path.resolve(process.env.CC_AGENT_KEY_FILE) : path.join(dataDir, 'agent.key'),
  },
  storage: readStorageConfig(),
  version: '0.13.3',
};
