// In-memory sliding-window rate limiter (§6.2, §18.1). Single-instance MVP;
// swap the store for Redis when running more than one instance (§15.1).
import { tooMany } from './http.js';

const buckets = new Map();

export function hit(key, limit, windowMs) {
  const now = Date.now();
  const arr = (buckets.get(key) || []).filter((t) => now - t < windowMs);
  arr.push(now);
  buckets.set(key, arr);
  return arr.length <= limit;
}

export function enforce(key, limit, windowMs) {
  if (!hit(key, limit, windowMs)) throw tooMany();
}

/** Express middleware factory keyed by IP + route. */
export function limiter(name, limit, windowMs) {
  return (req, _res, next) => {
    try { enforce(`${name}:${req.ip}`, limit, windowMs); next(); } catch (e) { next(e); }
  };
}

export function resetRateLimits() { buckets.clear(); }

setInterval(() => {
  const now = Date.now();
  for (const [k, arr] of buckets) if (!arr.length || now - arr[arr.length - 1] > 3_600_000) buckets.delete(k);
}, 600_000).unref();
