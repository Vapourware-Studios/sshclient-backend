import type { MiddlewareHandler } from 'hono';
import { getConnInfo } from '@hono/node-server/conninfo';
import { config } from '../config.js';

/**
 * Minimal in-memory sliding-window limiter. Single-instance only, which
 * matches this deployment; swap for a shared store if the API is ever
 * scaled horizontally.
 */
export function rateLimit(maxRequests: number, windowSeconds: number): MiddlewareHandler {
  const hits = new Map<string, number[]>();

  return async (c, next) => {
    // x-forwarded-for is client-controlled unless a proxy we run appends to
    // it, so only honor it behind TRUST_PROXY — and then only the rightmost
    // entry, the one our proxy added. Everything left of it is spoofable.
    let ip: string | undefined;
    if (config.trustProxy) {
      ip = c.req.header('x-forwarded-for')?.split(',').at(-1)?.trim();
    }
    ip ||= getConnInfo(c).remote.address || 'unknown';

    const now = Date.now();
    const windowStart = now - windowSeconds * 1000;
    const stamps = (hits.get(ip) ?? []).filter((t) => t > windowStart);

    if (stamps.length >= maxRequests) {
      return c.json({ error: 'rate_limited' }, 429);
    }
    stamps.push(now);
    hits.set(ip, stamps);

    // Opportunistic cleanup so the map can't grow unbounded.
    if (hits.size > 10_000) {
      for (const [key, value] of hits) {
        if (!value.some((t) => t > windowStart)) hits.delete(key);
      }
    }

    await next();
  };
}
