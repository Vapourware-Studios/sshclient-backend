/**
 * Import this first in every test file. config.ts reads the environment at
 * import time and throws on a missing DATABASE_URL, so the variables have to
 * be in place before anything under src/ is evaluated.
 *
 * Nothing here connects to Postgres — pg builds its pool lazily, and the
 * relay tests inject their own authenticator instead of querying.
 */
process.env.DATABASE_URL ??= 'postgres://test:test@127.0.0.1:5432/test';
process.env.SHARE_MAX_VIEWERS ??= '3';
process.env.SHARE_OWNER_GRACE_SECONDS ??= '1';
