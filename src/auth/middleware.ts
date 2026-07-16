import type { MiddlewareHandler } from 'hono';
import { query } from '../db/pool.js';
import { sha256 } from '../lib/tokens.js';

export interface AuthContext {
  userId: string;
  clerkUserId: string;
  deviceId: string;
}

export type AppEnv = { Variables: { auth: AuthContext } };

/**
 * Authenticates requests carrying a device token (Authorization: Bearer
 * sst_...). Tokens are looked up by SHA-256 hash; plaintext tokens are never
 * stored or logged.
 */
export const deviceAuth: MiddlewareHandler<AppEnv> = async (c, next) => {
  const header = c.req.header('authorization') ?? '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  if (!token.startsWith('sst_')) {
    return c.json({ error: 'unauthorized' }, 401);
  }

  const { rows } = await query<{
    device_id: string;
    user_id: string;
    clerk_user_id: string;
  }>(
    `UPDATE devices d SET last_seen_at = now()
     FROM users u
     WHERE d.token_hash = $1 AND d.revoked_at IS NULL AND u.id = d.user_id
     RETURNING d.id AS device_id, u.id AS user_id, u.clerk_user_id`,
    [sha256(token)],
  );
  const row = rows[0];
  if (!row) return c.json({ error: 'unauthorized' }, 401);

  c.set('auth', {
    userId: row.user_id,
    clerkUserId: row.clerk_user_id,
    deviceId: row.device_id,
  });
  await next();
};
