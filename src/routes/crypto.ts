import { Hono } from 'hono';
import { config } from '../config.js';
import { query } from '../db/pool.js';
import type { AppEnv } from '../auth/middleware.js';
import { rateLimit } from '../lib/ratelimit.js';
import { decodeBase64 } from '../lib/tokens.js';

/**
 * Stores the user's wrapped Data Encryption Key. Everything here is opaque
 * to the server: the DEK is wrapped client-side with a key derived from the
 * user's master password.
 */
export const cryptoRoutes = new Hono<AppEnv>();

cryptoRoutes.get('/', async (c) => {
  const { userId } = c.get('auth');
  const { rows } = await query(
    `SELECT kdf, kdf_salt, kdf_params, dek_iv, dek_auth_tag, dek_ciphertext, updated_at
     FROM crypto_meta WHERE user_id = $1`,
    [userId],
  );
  const row = rows[0];
  if (!row) return c.json({ error: 'not_found' }, 404);

  return c.json({
    kdf: row.kdf,
    kdf_salt: row.kdf_salt.toString('base64'),
    kdf_params: row.kdf_params,
    wrapped_dek: {
      iv: row.dek_iv.toString('base64'),
      auth_tag: row.dek_auth_tag.toString('base64'),
      ciphertext: row.dek_ciphertext.toString('base64'),
    },
    updated_at: row.updated_at,
  });
});

cryptoRoutes.put('/', rateLimit(20, 3600), async (c) => {
  const { userId } = c.get('auth');
  const body = await c.req.json().catch(() => null);
  if (!body) return c.json({ error: 'invalid_request' }, 400);

  const kdf = body.kdf;
  const salt = decodeBase64(body.kdf_salt, { minBytes: 16, maxBytes: 64 });
  const iv = decodeBase64(body.wrapped_dek?.iv, { minBytes: 12, maxBytes: 16 });
  const tag = decodeBase64(body.wrapped_dek?.auth_tag, { minBytes: 16, maxBytes: 16 });
  const ciphertext = decodeBase64(body.wrapped_dek?.ciphertext, { minBytes: 16, maxBytes: 256 });
  const params = body.kdf_params;

  if (kdf !== 'scrypt' || !salt || !iv || !tag || !ciphertext || typeof params !== 'object' || params === null) {
    return c.json({ error: 'invalid_request' }, 400);
  }
  const paramsJson = JSON.stringify(params);
  if (Buffer.byteLength(paramsJson) > config.maxKdfParamsBytes) {
    return c.json({ error: 'invalid_request' }, 400);
  }

  // Replacing an existing wrapped DEK is destructive if the new one wraps a
  // *different* DEK (other devices' data becomes undecryptable), so it must
  // be explicit: replace=true is sent only by the password-change flow.
  if (body.replace !== true) {
    const { rowCount } = await query(
      `INSERT INTO crypto_meta (user_id, kdf, kdf_salt, kdf_params, dek_iv, dek_auth_tag, dek_ciphertext)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (user_id) DO NOTHING`,
      [userId, kdf, salt, paramsJson, iv, tag, ciphertext],
    );
    if (!rowCount) return c.json({ error: 'already_exists' }, 409);
    return c.json({ ok: true }, 201);
  }

  await query(
    `INSERT INTO crypto_meta (user_id, kdf, kdf_salt, kdf_params, dek_iv, dek_auth_tag, dek_ciphertext)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (user_id) DO UPDATE SET
       kdf = EXCLUDED.kdf,
       kdf_salt = EXCLUDED.kdf_salt,
       kdf_params = EXCLUDED.kdf_params,
       dek_iv = EXCLUDED.dek_iv,
       dek_auth_tag = EXCLUDED.dek_auth_tag,
       dek_ciphertext = EXCLUDED.dek_ciphertext,
       updated_at = now()`,
    [userId, kdf, salt, paramsJson, iv, tag, ciphertext],
  );
  return c.json({ ok: true });
});
