import type { MiddlewareHandler } from 'hono';
import { config } from '../config.js';
import { query } from '../db/pool.js';
import { sha256 } from '../lib/tokens.js';

const TOKEN_RE = /^sst_[A-Za-z0-9_-]{43}$/;

export interface AuthContext {
  userId: string;
  clerkUserId: string;
  deviceId: string;
  /** Name the device was given when it paired. */
  deviceName: string;
}

export type AppEnv = { Variables: { auth: AuthContext } };

/**
 * Resolves a device token to its account, touching last_seen_at so an active
 * device never ages out. Tokens are looked up by SHA-256 hash; plaintext
 * tokens are never stored or logged. Returns null for anything unusable —
 * malformed, unknown, revoked or expired through inactivity.
 *
 * Shared by the HTTP middleware below and the WebSocket upgrade, which has no
 * Hono context to hang middleware off.
 */
export async function authenticateDeviceToken(token: string): Promise<AuthContext | null> {
  if (!TOKEN_RE.test(token)) return null;

  const { rows } = await query<{
    device_id: string;
    user_id: string;
    clerk_user_id: string;
    name: string | null;
  }>(
    `UPDATE devices d SET last_seen_at = now()
     FROM users u
     WHERE d.token_hash = $1 AND d.revoked_at IS NULL AND u.id = d.user_id
       AND coalesce(d.last_seen_at, d.created_at) > now() - make_interval(days => $2)
     RETURNING d.id AS device_id, u.id AS user_id, u.clerk_user_id, d.name`,
    [sha256(token), config.deviceInactivityDays],
  );
  const row = rows[0];
  if (!row) return null;

  return {
    userId: row.user_id,
    clerkUserId: row.clerk_user_id,
    deviceId: row.device_id,
    deviceName: row.name ?? 'device',
  };
}

/** Pulls the bearer token out of an Authorization header. */
export function bearerToken(header: string | undefined): string {
  const value = header ?? '';
  return value.startsWith('Bearer ') ? value.slice(7) : '';
}

/**
 * Authenticates requests carrying a device token (Authorization: Bearer
 * sst_...).
 */
export const deviceAuth: MiddlewareHandler<AppEnv> = async (c, next) => {
  const auth = await authenticateDeviceToken(bearerToken(c.req.header('authorization')));
  if (!auth) return c.json({ error: 'unauthorized' }, 401);

  c.set('auth', auth);
  await next();
};
