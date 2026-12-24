import crypto from 'node:crypto';

const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };
const SCRYPT_OPTS = { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, maxmem: 64 * 1024 * 1024 };

const norm = (s) => String(s ?? '').normalize('NFKC');

/** 生成 scrypt 哈希，格式：scrypt$N$r$p$salt$hash（salt/hash 为 base64url） */
export function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(norm(password), salt, SCRYPT.keylen, SCRYPT_OPTS);
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('base64url'), hash.toString('base64url')].join('$');
}

/** 常数时间校验密码 */
export function verifyPassword(password, stored) {
  try {
    const parts = String(stored || '').split('$');
    if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
    const N = Number(parts[1]);
    const r = Number(parts[2]);
    const p = Number(parts[3]);
    const salt = Buffer.from(parts[4], 'base64url');
    const expected = Buffer.from(parts[5], 'base64url');
    if (!Number.isFinite(N) || !Number.isFinite(r) || !Number.isFinite(p) || !expected.length) return false;
    const actual = crypto.scryptSync(norm(password), salt, expected.length, {
      N, r, p, maxmem: 64 * 1024 * 1024,
    });
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

const WEAK_PASSWORDS = new Set([
  '12345678', '123456789', '1234567890', 'password', 'password1', 'qwertyui', 'qwerty123',
  '11111111', '00000000', '88888888', '66666666', 'abc12345', 'admin123', 'admin1234',
  'iloveyou', 'woaini1314', 'a1234567',
]);

/** 返回空串表示通过，否则返回中文错误原因 */
export function passwordProblem(password) {
  const pw = String(password ?? '');
  if (pw.length < 8) return '密码至少 8 位';
  if (pw.length > 128) return '密码最多 128 位';
  if (/^(.)\1+$/.test(pw)) return '密码不能是同一个字符重复';
  if (WEAK_PASSWORDS.has(pw.toLowerCase())) return '这个密码太常见了，换一个';
  const kinds = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((re) => re.test(pw)).length;
  if (kinds < 2) return '密码至少包含字母、数字、符号中的两种';
  return '';
}

export function newSessionToken() {
  return crypto.randomBytes(32).toString('base64url');
}

export function sha256Hex(s) {
  return crypto.createHash('sha256').update(String(s)).digest('hex');
}

/** 生成不易混淆的随机公开编号（去掉 0/O/1/l/I 等易混字符） */
const ID_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz';
export function newPublicId(len = 12) {
  const bytes = crypto.randomBytes(len);
  let out = '';
  for (let i = 0; i < len; i++) out += ID_ALPHABET[bytes[i] % ID_ALPHABET.length];
  return out;
}

/** 对任意 JSON 负载做 HMAC 签名，返回 `payload.signature`（用于同学免登录身份 cookie） */
export function signValue(payload, secret) {
  const data = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(data).digest('base64url');
  return `${data}.${sig}`;
}

export function verifyValue(token, secret) {
  try {
    const parts = String(token || '').split('.');
    if (parts.length !== 2) return null;
    const expected = crypto.createHmac('sha256', secret).update(parts[0]).digest('base64url');
    const a = Buffer.from(parts[1]);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    return JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}
