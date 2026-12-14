// Tiny in-memory fixed-window rate limiter (per-process; the pilot runs
// one server process). Used to blunt floods that the persisted auth
// lockout does not cover: coupon-code enumeration, device-registry
// pollution, chat/complaint spam. Limits are generous by default and
// env-tunable; exceeding one returns 429, never a silent drop of a
// legitimate single request.
export function createRateLimiter({ max, windowMs }) {
  const buckets = new Map(); // key -> { count, resetAt }
  return {
    hit(key, now = Date.now()) {
      let b = buckets.get(key);
      if (!b || b.resetAt <= now) {
        b = { count: 0, resetAt: now + windowMs };
        buckets.set(key, b);
        if (buckets.size > 50000) { // bound memory under key-spraying
          for (const [k, v] of buckets) if (v.resetAt <= now) buckets.delete(k);
        }
      }
      b.count++;
      return { allowed: b.count <= max, count: b.count,
        retry_after_seconds: Math.max(1, Math.ceil((b.resetAt - now) / 1000)) };
    },
  };
}
export function envLimit(name, fallback) {
  const n = Number(process.env[name]);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}
