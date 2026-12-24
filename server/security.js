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
