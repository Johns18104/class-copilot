/**
 * 内存滑动窗口限流：用于登录失败锁定，防止口令爆破。
 */
export function createLimiter({ windowMs, maxFails, lockMs }) {
  const map = new Map();

  function sweep(now) {
    if (map.size < 2000) return;
    for (const [k, e] of map) {
      const stale = (e.lockedUntil || 0) <= now && (!e.fails.length || e.fails[e.fails.length - 1] <= now - windowMs);
      if (stale) map.delete(k);
    }
  }

  function get(key) {
    let e = map.get(key);
    if (!e) { e = { fails: [], lockedUntil: 0 }; map.set(key, e); }
    return e;
  }

  return {
    /** 是否处于锁定状态 */
    check(key) {
      const now = Date.now();
      sweep(now);
      const e = get(key);
      if (e.lockedUntil > now) {
        return { blocked: true, retryAfterSec: Math.ceil((e.lockedUntil - now) / 1000) };
      }
      e.fails = e.fails.filter((t) => t > now - windowMs);
      return { blocked: false, retryAfterSec: 0 };
    },
    /** 记一次失败，达到阈值就锁定 */
    fail(key) {
      const now = Date.now();
      const e = get(key);
      e.fails = e.fails.filter((t) => t > now - windowMs);
      e.fails.push(now);
      if (e.fails.length >= maxFails) e.lockedUntil = now + lockMs;
    },
    reset(key) {
      map.delete(key);
    },
  };
}
