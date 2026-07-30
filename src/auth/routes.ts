import { Hono } from 'hono';
import { query, withTransaction } from '../db/pool.js';
import { config } from '../config.js';
import { verifyClerkToken } from './clerk.js';
import { pairingSecretMatches } from './pairing.js';
import { deviceAuth, type AppEnv } from './middleware.js';
import { b64url, randomToken, sha256 } from '../lib/tokens.js';

// base64url SHA-256 is always 43 chars
const CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/;
const VERIFIER_RE = /^[A-Za-z0-9\-._~]{43,128}$/;

export const authRoutes = new Hono<AppEnv>();

/**
 * Mints the one-time code that the browser deep-links back to the desktop app.
 * `accountId` is a Clerk user id, or `local:<name>` for the self-hosted
 * pairing flow.
 */
async function issueAuthCode(
  accountId: string,
  challenge: string,
  deviceName: string,
): Promise<string> {
  // Opportunistic cleanup of stale codes.
  await query(`DELETE FROM auth_codes WHERE expires_at < now() - interval '1 hour'`);

  const code = randomToken('ssc');
  await query(
    `INSERT INTO auth_codes (clerk_user_id, code_hash, code_challenge, device_name, expires_at)
     VALUES ($1, $2, $3, $4, now() + make_interval(secs => $5))`,
    [accountId, sha256(code), challenge, deviceName, config.authCodeTtlSeconds],
  );
  return code;
}

function readLinkRequest(body: unknown): { challenge: string; deviceName: string } | null {
  const fields = body as { code_challenge?: unknown; device_name?: unknown } | null;
  const challenge = fields?.code_challenge;
  if (typeof challenge !== 'string' || !CHALLENGE_RE.test(challenge)) return null;
  return { challenge, deviceName: String(fields?.device_name ?? '').slice(0, 100) };
}

/**
 * Step 1 (browser, signed in with Clerk): trade a Clerk session token +
 * PKCE code challenge for a one-time authorization code that gets deep-linked
 * back to the desktop app.
 */
authRoutes.post('/device/start', async (c) => {
  if (!config.clerkEnabled) return c.json({ error: 'clerk_not_configured' }, 501);

  const header = c.req.header('authorization') ?? '';
  const clerkToken = header.startsWith('Bearer ') ? header.slice(7) : '';
  const clerkUserId = clerkToken ? await verifyClerkToken(clerkToken) : null;
  if (!clerkUserId) return c.json({ error: 'unauthorized' }, 401);

  const link = readLinkRequest(await c.req.json().catch(() => null));
  if (!link) return c.json({ error: 'invalid_code_challenge' }, 400);

  const code = await issueAuthCode(clerkUserId, link.challenge, link.deviceName);
  return c.json({ code, expires_in: config.authCodeTtlSeconds });
});

/**
 * Clerk-free alternative for self-hosted servers: the built-in /connect page
 * posts the pairing secret from SELFHOST_PAIRING_SECRET instead of a Clerk
 * session. Everything after this is identical to the Clerk flow — the code
 * still only converts into a token with the desktop app's PKCE verifier.
 */
authRoutes.post('/selfhost/pair', async (c) => {
  if (!config.pairingEnabled) return c.json({ error: 'pairing_disabled' }, 501);

  const body = (await c.req.json().catch(() => null)) as { secret?: unknown } | null;
  if (typeof body?.secret !== 'string' || !pairingSecretMatches(body.secret)) {
    return c.json({ error: 'unauthorized' }, 401);
  }
  const link = readLinkRequest(body);
  if (!link) return c.json({ error: 'invalid_code_challenge' }, 400);

  const code = await issueAuthCode(
    `local:${config.selfhostUser}`,
    link.challenge,
    link.deviceName,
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
