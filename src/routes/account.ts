import { Hono } from 'hono';
import { query } from '../db/pool.js';
import type { AppEnv } from '../auth/middleware.js';
import { rateLimit } from '../lib/ratelimit.js';

export const accountRoutes = new Hono<AppEnv>();

accountRoutes.get('/me', async (c) => {
  const { userId, clerkUserId, deviceId } = c.get('auth');
  const { rows } = await query<{ sync_version: number; created_at: Date }>(
    `SELECT sync_version, created_at FROM users WHERE id = $1`,
    [userId],
  );
  return c.json({
    clerk_user_id: clerkUserId,
    device_id: deviceId,
    sync_version: rows[0]?.sync_version ?? 0,
    created_at: rows[0]?.created_at ?? null,
  });
});

accountRoutes.get('/devices', async (c) => {
  const { userId, deviceId } = c.get('auth');
  const { rows } = await query(
    `SELECT id, name, created_at, last_seen_at, revoked_at
     FROM devices WHERE user_id = $1 ORDER BY created_at ASC`,
    [userId],
  );
  return c.json({
    devices: rows.map((d) => ({
      id: d.id,
      name: d.name,
      created_at: d.created_at,
      last_seen_at: d.last_seen_at,
      revoked: d.revoked_at !== null,
      current: d.id === deviceId,
    })),
  });
});

accountRoutes.delete('/devices/:id', async (c) => {
  const { userId } = c.get('auth');
  const { rowCount } = await query(
    `UPDATE devices SET revoked_at = now() WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL`,
    [c.req.param('id'), userId],
  );
  if (!rowCount) return c.json({ error: 'not_found' }, 404);
  return c.json({ ok: true });
});

/** Permanently delete the account's synced data (cascades to all tables). */
accountRoutes.delete('/account', rateLimit(10, 3600), async (c) => {
  const { userId } = c.get('auth');
  await query(`DELETE FROM users WHERE id = $1`, [userId]);
  return c.json({ ok: true });
});
