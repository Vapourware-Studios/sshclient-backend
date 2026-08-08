import { Hono } from 'hono';
import { config } from '../config.js';
import type { AppEnv } from '../auth/middleware.js';
import { rateLimit } from '../lib/ratelimit.js';
import {
  closeSession,
  countSessionsForUser,
  createSession,
  getSession,
  listSessionsForUser,
  SHARE_ID_RE,
} from '../realtime/registry.js';

export const shareRoutes = new Hono<AppEnv>();

/**
 * Opens a share and hands back its id. The session key never appears here —
 * the owner's app generates it locally and puts it in the fragment of the
 * link it shows the user, so it reaches the people they send the link to and
 * nobody else. This server only ever learns that a share exists.
 */
shareRoutes.post('/', rateLimit(30, 3600), async (c) => {
  if (!config.shareEnabled) return c.json({ error: 'share_disabled' }, 501);
  const { userId } = c.get('auth');

  if (countSessionsForUser(userId) >= config.shareMaxPerUser) {
    return c.json({ error: 'too_many_shares' }, 429);
  }

  const session = createSession(userId);
  return c.json(
    {
      share_id: session.id,
      ws_path: `/v1/share/${session.id}/ws`,
      expires_at: new Date(session.expiresAt).toISOString(),
      max_viewers: config.shareMaxViewers,
    },
    201,
  );
});

/** The caller's live shares, so an app that restarted can tidy up after itself. */
shareRoutes.get('/', async (c) => {
  const { userId } = c.get('auth');
  return c.json({
    shares: listSessionsForUser(userId).map((session) => ({
      share_id: session.id,
      created_at: new Date(session.createdAt).toISOString(),
      expires_at: new Date(session.expiresAt).toISOString(),
      viewers: session.viewers.size,
      owner_connected: session.owner !== null,
    })),
  });
});

/** Ends a share and disconnects every viewer on it. */
shareRoutes.delete('/:id', async (c) => {
  const { userId } = c.get('auth');
  const id = c.req.param('id');
  if (!SHARE_ID_RE.test(id)) return c.json({ error: 'not_found' }, 404);

  const session = getSession(id);
  if (!session || session.ownerUserId !== userId) return c.json({ error: 'not_found' }, 404);

  closeSession(id, 'stopped');
  return c.json({ ok: true });
});
