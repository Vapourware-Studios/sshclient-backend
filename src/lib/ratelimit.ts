import type { MiddlewareHandler } from 'hono';
import { isIP } from 'node:net';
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
    let ip: string | undefined;
    if (config.trustProxy === 'cloudflare') {
      const cf = c.req.header('cf-connecting-ip')?.trim();
      if (cf && isIP(cf)) ip = cf;
    } else if (config.trustProxy === 'forwarded') {
      const xff = c.req.header('x-forwarded-for')?.split(',').at(-1)?.trim();
      if (xff && isIP(xff)) ip = xff;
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
