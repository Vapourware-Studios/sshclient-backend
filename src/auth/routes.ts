import { Hono } from 'hono';
import { query, withTransaction } from '../db/pool.js';
import { config } from '../config.js';
import { verifyClerkToken } from './clerk.js';
import { deviceAuth, type AppEnv } from './middleware.js';
import { b64url, randomToken, sha256 } from '../lib/tokens.js';

// base64url SHA-256 is always 43 chars
const CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/;
const VERIFIER_RE = /^[A-Za-z0-9\-._~]{43,128}$/;

export const authRoutes = new Hono<AppEnv>();

/**
 * Step 1 (browser, signed in with Clerk): trade a Clerk session token +
 * PKCE code challenge for a one-time authorization code that gets deep-linked
 * back to the desktop app.
 */
authRoutes.post('/device/start', async (c) => {
  const header = c.req.header('authorization') ?? '';
  const clerkToken = header.startsWith('Bearer ') ? header.slice(7) : '';
  const clerkUserId = clerkToken ? await verifyClerkToken(clerkToken) : null;
  if (!clerkUserId) return c.json({ error: 'unauthorized' }, 401);

  const body = await c.req.json().catch(() => null);
  const challenge = body?.code_challenge;
  if (typeof challenge !== 'string' || !CHALLENGE_RE.test(challenge)) {
    return c.json({ error: 'invalid_code_challenge' }, 400);
  }
  const deviceName = String(body?.device_name ?? '').slice(0, 100);

  // Opportunistic cleanup of stale codes.
  await query(`DELETE FROM auth_codes WHERE expires_at < now() - interval '1 hour'`);

  const code = randomToken('ssc');
  await query(
    `INSERT INTO auth_codes (clerk_user_id, code_hash, code_challenge, device_name, expires_at)
     VALUES ($1, $2, $3, $4, now() + make_interval(secs => $5))`,
    [clerkUserId, sha256(code), challenge, deviceName, config.authCodeTtlSeconds],
  );

  return c.json({ code, expires_in: config.authCodeTtlSeconds });
});

/**
 * Step 2 (desktop app): exchange the one-time code + PKCE verifier for a
 * long-lived device token. No other auth — the verifier is the proof.
 */
authRoutes.post('/device/complete', async (c) => {
  const body = await c.req.json().catch(() => null);
  const code = body?.code;
  const verifier = body?.code_verifier;
  if (typeof code !== 'string' || typeof verifier !== 'string' || !VERIFIER_RE.test(verifier)) {
    return c.json({ error: 'invalid_request' }, 400);
  }

  const result = await withTransaction(async (tx) => {
    // Single-use: claim the code atomically.
    const { rows } = await tx.query<{
      clerk_user_id: string;
      code_challenge: string;
      device_name: string;
    }>(
      `UPDATE auth_codes SET used_at = now()
       WHERE code_hash = $1 AND used_at IS NULL AND expires_at > now()
       RETURNING clerk_user_id, code_challenge, device_name`,
      [sha256(code)],
    );
    const authCode = rows[0];
    if (!authCode) return null;
    if (b64url(sha256(verifier)) !== authCode.code_challenge) return null;

    const { rows: userRows } = await tx.query<{ id: string }>(
      `INSERT INTO users (clerk_user_id) VALUES ($1)
       ON CONFLICT (clerk_user_id) DO UPDATE SET clerk_user_id = EXCLUDED.clerk_user_id
       RETURNING id`,
      [authCode.clerk_user_id],
    );
    const userId = userRows[0]!.id;

    const token = randomToken('sst');
    const { rows: deviceRows } = await tx.query<{ id: string }>(
      `INSERT INTO devices (user_id, name, token_hash) VALUES ($1, $2, $3) RETURNING id`,
      [userId, authCode.device_name, sha256(token)],
    );

    return { token, deviceId: deviceRows[0]!.id, clerkUserId: authCode.clerk_user_id };
  });

  if (!result) return c.json({ error: 'invalid_grant' }, 400);
  return c.json({
    token: result.token,
    device_id: result.deviceId,
    clerk_user_id: result.clerkUserId,
  });
});

/** Sign out: revoke the calling device's token. */
authRoutes.post('/device/signout', deviceAuth, async (c) => {
  const { deviceId } = c.get('auth');
  await query(`UPDATE devices SET revoked_at = now() WHERE id = $1`, [deviceId]);
  return c.json({ ok: true });
});
