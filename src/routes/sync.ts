import { Hono } from 'hono';
import { query, withTransaction } from '../db/pool.js';
import { config } from '../config.js';
import type { AppEnv } from '../auth/middleware.js';
import { decodeBase64 } from '../lib/tokens.js';

const RECORD_TYPES = new Set(['host', 'key', 'snippet', 'known_host', 'session_history']);
const ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

export const syncRoutes = new Hono<AppEnv>();

/** Thrown inside the push transaction to roll back an over-quota batch. */
class QuotaExceededError extends Error {}

/**
 * Pull: all records with version > since, oldest first. Tombstones included
 * so deletes propagate.
 */
syncRoutes.get('/records', async (c) => {
  const { userId } = c.get('auth');
  const since = Number.parseInt(c.req.query('since') ?? '0', 10);
  const limit = Math.min(Math.max(Number.parseInt(c.req.query('limit') ?? '500', 10) || 500, 1), 1000);
  if (!Number.isSafeInteger(since) || since < 0) return c.json({ error: 'invalid_since' }, 400);

  const [{ rows }, { rows: userRows }] = await Promise.all([
    query(
      `SELECT type, id, iv, auth_tag, ciphertext, version, deleted, updated_at
       FROM records WHERE user_id = $1 AND version > $2
       ORDER BY version ASC LIMIT $3`,
      [userId, since, limit + 1],
    ),
    query<{ sync_version: number }>(`SELECT sync_version FROM users WHERE id = $1`, [userId]),
  ]);

  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;

  return c.json({
    records: page.map((r) => ({
      type: r.type,
      id: r.id,
      iv: r.iv ? r.iv.toString('base64') : null,
      auth_tag: r.auth_tag ? r.auth_tag.toString('base64') : null,
      ciphertext: r.ciphertext ? r.ciphertext.toString('base64') : null,
      version: r.version,
      deleted: r.deleted,
      updated_at: r.updated_at,
    })),
    latest_version: userRows[0]?.sync_version ?? 0,
    has_more: hasMore,
  });
});

/**
 * Push: upsert a batch of encrypted records (or tombstones). Last write
 * wins; each accepted record gets the next per-user version number.
 */
syncRoutes.post('/records', async (c) => {
  const { userId } = c.get('auth');
  const body = await c.req.json().catch(() => null);
  const incoming = body?.records;
  if (!Array.isArray(incoming) || incoming.length === 0 || incoming.length > config.maxBatchSize) {
    return c.json({ error: 'invalid_request' }, 400);
  }

  type Parsed = {
    type: string; id: string; deleted: boolean;
    iv: Buffer | null; tag: Buffer | null; ciphertext: Buffer | null;
  };
  const parsed: Parsed[] = [];
  for (const r of incoming) {
    if (!RECORD_TYPES.has(r?.type) || typeof r?.id !== 'string' || !ID_RE.test(r.id)) {
      return c.json({ error: 'invalid_record', record_id: r?.id ?? null }, 400);
    }
    if (r.deleted === true) {
      parsed.push({ type: r.type, id: r.id, deleted: true, iv: null, tag: null, ciphertext: null });
      continue;
    }
    const iv = decodeBase64(r.iv, { minBytes: 12, maxBytes: 16 });
    const tag = decodeBase64(r.auth_tag, { minBytes: 16, maxBytes: 16 });
    const ciphertext = decodeBase64(r.ciphertext, { minBytes: 1, maxBytes: config.maxRecordBytes });
    if (!iv || !tag || !ciphertext) {
      return c.json({ error: 'invalid_record', record_id: r.id }, 400);
    }
    parsed.push({ type: r.type, id: r.id, deleted: false, iv, tag, ciphertext });
  }

  const result = await withTransaction(async (tx) => {
    // Lock the user row: serializes version assignment across devices.
    const { rows: userRows } = await tx.query<{ sync_version: number }>(
      `SELECT sync_version FROM users WHERE id = $1 FOR UPDATE`,
      [userId],
    );
    let version = userRows[0]!.sync_version;

    const results: { type: string; id: string; version: number }[] = [];
    for (const r of parsed) {
      version += 1;
      await tx.query(
        `INSERT INTO records (user_id, type, id, iv, auth_tag, ciphertext, version, deleted, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now())
         ON CONFLICT (user_id, type, id) DO UPDATE SET
           iv = EXCLUDED.iv,
           auth_tag = EXCLUDED.auth_tag,
           ciphertext = EXCLUDED.ciphertext,
           version = EXCLUDED.version,
           deleted = EXCLUDED.deleted,
           updated_at = now()`,
        [userId, r.type, r.id, r.iv, r.tag, r.ciphertext, version, r.deleted],
      );
      results.push({ type: r.type, id: r.id, version });
    }

    // Quota applies to active records after the batch: tombstones and
    // updates to existing records never count against it. Over-quota
    // batches throw, so the whole transaction rolls back.
    const { rows: countRows } = await tx.query<{ n: number }>(
      `SELECT count(*)::bigint AS n FROM records WHERE user_id = $1 AND NOT deleted`,
      [userId],
    );
    if (countRows[0]!.n > config.maxRecordsPerUser) throw new QuotaExceededError();

    await tx.query(`UPDATE users SET sync_version = $2 WHERE id = $1`, [userId, version]);
    return { results, latestVersion: version };
  }).catch((err) => {
    if (err instanceof QuotaExceededError) return { quotaExceeded: true as const };
    throw err;
  });

  if ('quotaExceeded' in result) return c.json({ error: 'quota_exceeded' }, 403);
  return c.json({ results: result.results, latest_version: result.latestVersion });
});
