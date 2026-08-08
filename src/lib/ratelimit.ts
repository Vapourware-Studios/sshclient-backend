import type { MiddlewareHandler } from 'hono';
import { isIP } from 'node:net';
import { getConnInfo } from '@hono/node-server/conninfo';
import { config } from '../config.js';

/**
 * Minimal in-memory sliding-window limiter. Single-instance only, which
 * matches this deployment; swap for a shared store if the API is ever
 * scaled horizontally.
 */
export class SlidingWindow {
  readonly #hits = new Map<string, number[]>();
  readonly #maxHits: number;
  readonly #windowMs: number;

  constructor(maxHits: number, windowSeconds: number) {
    this.#maxHits = maxHits;
    this.#windowMs = windowSeconds * 1000;
  }

  /** Records a hit against `key`, returning false once the window is full. */
  allow(key: string): boolean {
    const now = Date.now();
    const windowStart = now - this.#windowMs;
    const stamps = (this.#hits.get(key) ?? []).filter((t) => t > windowStart);

    if (stamps.length >= this.#maxHits) {
      this.#hits.set(key, stamps);
      return false;
    }
    stamps.push(now);
    this.#hits.set(key, stamps);

    // Opportunistic cleanup so the map can't grow unbounded.
    if (this.#hits.size > 10_000) {
      for (const [k, value] of this.#hits) {
        if (!value.some((t) => t > windowStart)) this.#hits.delete(k);
      }
    }
    return true;
  }
}

/**
 * The client's address, per TRUST_PROXY. Forwarded headers are only believed
 * when the deployment says every request arrives through a proxy it controls;
 * otherwise a client would just forge its own rate-limit identity.
 */
export function resolveClientIp(
  header: (name: string) => string | undefined,
  remoteAddress: string | undefined,
): string {
  if (config.trustProxy === 'cloudflare') {
    const cf = header('cf-connecting-ip')?.trim();
    if (cf && isIP(cf)) return cf;
  } else if (config.trustProxy === 'forwarded') {
    const xff = header('x-forwarded-for')?.split(',').at(-1)?.trim();
    if (xff && isIP(xff)) return xff;
  }
  return remoteAddress || 'unknown';
}

export function rateLimit(maxRequests: number, windowSeconds: number): MiddlewareHandler {
  const window = new SlidingWindow(maxRequests, windowSeconds);

  return async (c, next) => {
    const ip = resolveClientIp((name) => c.req.header(name), getConnInfo(c).remote.address);
    if (!window.allow(ip)) return c.json({ error: 'rate_limited' }, 429);
    await next();
  };
}
