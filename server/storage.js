/**
 * 上传文件存储适配器。
 * - local：默认，存 DATA_DIR/uploads/<classId>/<storedName>.<ext>
 * - s3：S3 兼容对象存储（腾讯云 COS / 阿里云 OSS / MinIO / AWS S3），零依赖 SigV4 签名
 *
 * 路由层只通过 put / get / del 访问文件，不关心后端；对象键（key）两路一致：`<classId>/<storedName>.<ext>`。
 * 从本地磁盘切到 S3 后，旧文件仍可在 S3 读不到时回落到本地磁盘读取（不自动搬运），
 * 可运行 `node scripts/uploads-to-s3.mjs` 把旧文件补传到对象存储。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { HttpError } from './http.js';

const sha256hex = (data) => crypto.createHash('sha256').update(data).digest('hex');
const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();

/** RFC 3986 编码（AWS SigV4 要求；encodeURIComponent 不编码 ! ' ( ) *） */
export function uriEncode(value) {
  return encodeURIComponent(String(value)).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}

/** ISO 时间 → 20130524T000000Z */
export function amzDate(d) {
  return d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

/**
 * AWS Signature Version 4（S3）请求签名。
 * 返回最终请求头与中间结果（中间结果只用于测试对照）。
 */
export function signS3Request({
  method, url, headers = {}, payloadHash, accessKeyId, secretAccessKey, region = 'us-east-1', service = 's3', date = new Date(),
}) {
  const u = new URL(url);
  const stamp = amzDate(date);
  const short = stamp.slice(0, 8);

  const lower = {};
  for (const [k, v] of Object.entries(headers)) lower[k.toLowerCase()] = String(v).trim().replace(/\s+/g, ' ');
  lower.host = u.host;
  lower['x-amz-content-sha256'] = payloadHash;
  lower['x-amz-date'] = stamp;

  const names = Object.keys(lower).sort();
  const canonicalHeaders = names.map((n) => `${n}:${lower[n]}\n`).join('');
  const signedHeaders = names.join(';');
  const canonicalUri = u.pathname || '/';
  const canonicalQuery = [...u.searchParams.entries()]
    .sort(([ak, av], [bk, bv]) => (ak === bk ? (av < bv ? -1 : av > bv ? 1 : 0) : (ak < bk ? -1 : 1)))
    .map(([k, v]) => `${uriEncode(k)}=${uriEncode(v)}`)
    .join('&');
  const canonicalRequest = [method.toUpperCase(), canonicalUri, canonicalQuery, canonicalHeaders, signedHeaders, payloadHash].join('\n');

  const scope = `${short}/${region}/${service}/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', stamp, scope, sha256hex(canonicalRequest)].join('\n');
  let key = hmac('AWS4' + secretAccessKey, short);
  key = hmac(key, region);
  key = hmac(key, service);
  key = hmac(key, 'aws4_request');
  const signature = crypto.createHmac('sha256', key).update(stringToSign).digest('hex');

  return {
    headers: {
      ...headers,
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': stamp,
      Authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    },
    canonicalRequest,
    stringToSign,
    signature,
  };
}

function uploadKeyOf(classId, storedName, ext) {
  return `${classId}/${storedName}.${ext}`;
}

function createLocalStorage(uploadsRoot) {
  const root = path.resolve(uploadsRoot);
  const resolve = (key) => {
    const p = path.resolve(root, key);
    if (p !== root && !p.startsWith(root + path.sep)) throw new HttpError(400, '非法的文件路径');
    return p;
  };
  return {
    mode: 'local',
    label: '本地磁盘',
    keyOf: uploadKeyOf,
    async put(key, buf) {
      const dest = resolve(key);
      await fs.promises.mkdir(path.dirname(dest), { recursive: true });
      await fs.promises.writeFile(dest, buf, { mode: 0o600 });
    },
    async get(key) {
      try {
        return await fs.promises.readFile(resolve(key));
      } catch (err) {
        if (err && err.code === 'ENOENT') return null;
        throw err;
      }
    },
    async del(key) {
      try { await fs.promises.unlink(resolve(key)); } catch { /* 已不在磁盘上就忽略 */ }
    },
    async ping() {
      await fs.promises.mkdir(root, { recursive: true });
      await fs.promises.access(root, fs.constants.W_OK);
    },
  };
}

function createS3Storage(sc, localRoot) {
  const endpoint = sc.endpoint instanceof URL ? sc.endpoint : new URL(sc.endpoint);
  const bucket = sc.bucket;
  const region = sc.region || 'us-east-1';
  const prefix = String(sc.prefix || '').replace(/^\/+|\/+$/g, '');
  const pathStyle = !!sc.pathStyle;
  const timeoutMs = Number(sc.timeoutMs) > 0 ? Number(sc.timeoutMs) : 30000;
  const basePath = endpoint.pathname.replace(/\/+$/, '');

  function objectUrl(key) {
    const encodedKey = String(key).split('/').map(uriEncode).join('/');
    const full = (prefix ? `${prefix}/` : '') + encodedKey;
    let url;
    if (pathStyle) {
      url = `${endpoint.origin}${basePath}/${uriEncode(bucket)}/${full}`;
    } else {
      url = `${endpoint.protocol}//${bucket}.${endpoint.host}${basePath}/${full}`;
    }
    return new URL(url);
  }

  function errText(res) {
    return res.text().then((t) => {
      const code = /<Code>([^<]{1,80})<\/Code>/.exec(t || '');
      return code ? code[1] : '';
    }).catch(() => '');
  }

  async function request(method, key, body) {
    const url = objectUrl(key);
    const payload = body || Buffer.alloc(0);
    const headers = body && body.length ? { 'content-type': 'application/octet-stream' } : {};
    const signed = signS3Request({
      method, url, headers, payloadHash: sha256hex(payload),
      accessKeyId: sc.accessKeyId, secretAccessKey: sc.secretAccessKey, region,
    });
    let res;
    try {
      res = await fetch(url, {
        method,
        headers: signed.headers,
        body: method === 'PUT' || method === 'POST' ? payload : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const cause = err && err.cause && (err.cause.code || err.cause.message);
      const reason = err && err.name === 'TimeoutError' ? `超时（${timeoutMs}ms）` : (cause || err.message || '网络错误');
      throw new HttpError(502, `对象存储连接失败：${reason}`);
    }
    if (res.status >= 200 && res.status < 300) return res;
    if (res.status === 404) {
      try { await res.arrayBuffer(); } catch { /* 忽略响应体 */ }
      const e = new Error('not found');
      e.status = 404;
      throw e;
    }
    const code = await errText(res);
    throw new HttpError(502, `对象存储请求失败（HTTP ${res.status}${code ? ` ${code}` : ''}）`);
  }

  async function readLocalFallback(key) {
    if (!localRoot) return null;
    const p = path.resolve(localRoot, key);
    if (p !== path.resolve(localRoot) && !p.startsWith(path.resolve(localRoot) + path.sep)) return null;
    try { return await fs.promises.readFile(p); } catch { return null; }
  }

  return {
    mode: 's3',
    label: '对象存储（S3 兼容）',
    keyOf: uploadKeyOf,
    bucket,
    prefix,
    endpointHost: endpoint.host,
    async put(key, buf) {
      const res = await request('PUT', key, buf);
      try { await res.arrayBuffer(); } catch { /* 忽略响应体 */ }
    },
    async get(key) {
      try {
        const res = await request('GET', key);
        return Buffer.from(await res.arrayBuffer());
      } catch (err) {
        if (err && err.status === 404) {
          // 兼容：切换对象存储前保存在本地磁盘的旧文件
          const old = await readLocalFallback(key);
          if (old) return old;
          return null;
        }
        throw err;
      }
    },
    async del(key) {
      try {
        const res = await request('DELETE', key);
        try { await res.arrayBuffer(); } catch { /* 忽略响应体 */ }
      } catch (err) {
        if (err && err.status === 404) return;
        // 删除失败不影响主流程（数据库记录已删），仅记一行服务端日志，不包含凭据
        console.warn('[storage] 删除对象失败：', err.message || err);
      }
    },
    async ping() {
      // 不发起网络请求（健康检查要快且不能依赖对象存储可用性）；配置合法性在启动时已校验
    },
  };
}

/** 按 config.storage 创建存储适配器 */
export function createStorage(config) {
  const sc = config.storage || { mode: 'local' };
  if (sc.mode === 's3') return createS3Storage(sc, path.resolve(config.uploadsDir));
  return createLocalStorage(config.uploadsDir);
}
