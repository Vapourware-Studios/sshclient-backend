import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { logger } from 'hono/logger';
import { bodyLimit } from 'hono/body-limit';
import { config } from './config.js';
import { pool } from './db/pool.js';
import { authRoutes } from './auth/routes.js';
import { PAIRING_PAGE } from './auth/pairing.js';
import { deviceAuth, type AppEnv } from './auth/middleware.js';
import { cryptoRoutes } from './routes/crypto.js';
import { syncRoutes } from './routes/sync.js';
import { accountRoutes } from './routes/account.js';
import { shareRoutes } from './routes/share.js';
import { JOIN_PAGE } from './realtime/joinPage.js';
import { rateLimit } from './lib/ratelimit.js';

export const app = new Hono<AppEnv>();

const syncBodyBytes = Math.ceil(config.maxBatchSize * (config.maxRecordBytes * 4 / 3 + 512));
const syncBodyLimit = bodyLimit({ maxSize: syncBodyBytes });
const defaultBodyLimit = bodyLimit({ maxSize: 1024 * 1024 });

app.use(logger());
app.use('/v1/sync/*', syncBodyLimit);
app.use('/v1/sync', syncBodyLimit);
app.use(async (c, next) =>
  c.req.path.startsWith('/v1/sync') ? next() : defaultBodyLimit(c, next),
);
app.use('/v1/*', rateLimit(300, 60));
app.use(
  '/v1/*',
  cors({
    origin: config.allowedOrigins,
    allowHeaders: ['Authorization', 'Content-Type'],
    allowMethods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    maxAge: 86400,
  }),
);

app.get('/healthz', async (c) => {
  try {
    await pool.query('SELECT 1');
    return c.json({ ok: true });
  } catch {
    return c.json({ ok: false }, 503);
  }
});

// Clerk-free device linking for self-hosted servers. Only mounted when a
// pairing secret is configured; deployments that use Clerk serve their own
// /connect page from the web frontend instead.
if (config.pairingEnabled) {
  app.get('/connect', (c) => {
    c.header('Cache-Control', 'no-store');
    return c.html(PAIRING_PAGE);
  });
}

// Where a share link lands. Served here so a self-hosted server needs no web
// frontend to make sharing work; deployments that have one serve their own.
// The share id and key live in the fragment, so this request carries neither.
if (config.shareEnabled) {
  app.get('/join', (c) => {
    c.header('Cache-Control', 'no-store');
    c.header('Referrer-Policy', 'no-referrer');
    return c.html(JOIN_PAGE);
  });
}

app.use('/v1/auth/*', rateLimit(30, 300));
// The pairing secret is long-lived and reusable, unlike a one-time code, so
// guessing attempts get a much smaller budget than the rest of the auth routes.
app.use('/v1/auth/selfhost/pair', rateLimit(10, 900));
app.route('/v1/auth', authRoutes);

app.use('/v1/crypto/*', deviceAuth);
app.use('/v1/crypto', deviceAuth);
app.route('/v1/crypto', cryptoRoutes);

app.use('/v1/sync/*', deviceAuth);
app.route('/v1/sync', syncRoutes);

// The share WebSocket at /v1/share/:id/ws never reaches Hono — it is handled
// off the server's upgrade event in realtime/ws.ts, which authenticates the
// same device token before touching any share state.
app.use('/v1/share/*', deviceAuth);
app.use('/v1/share', deviceAuth);
app.route('/v1/share', shareRoutes);

app.use('/v1/me', deviceAuth);
app.use('/v1/devices/*', deviceAuth);
app.use('/v1/devices', deviceAuth);
app.use('/v1/account', deviceAuth);
app.route('/v1', accountRoutes);

app.notFound((c) => c.json({ error: 'not_found' }, 404));
app.onError((err, c) => {
  console.error(`unhandled error on ${c.req.method} ${c.req.path}:`, err.message);
  return c.json({ error: 'internal_error' }, 500);
});
