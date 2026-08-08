import 'dotenv/config';
import { serve } from '@hono/node-server';
import { app } from './app.js';
import { config } from './config.js';
import { migrate } from './db/migrate.js';
import { pool } from './db/pool.js';
import { attachShareRelay } from './realtime/ws.js';
import { resetSessions } from './realtime/registry.js';

async function main() {
  await migrate();

  // Existing device tokens keep working either way, but no new device can be
  // linked without one of the two sign-in paths.
  if (!config.clerkEnabled && !config.pairingEnabled) {
    console.warn(
      'warning: neither CLERK_SECRET_KEY nor SELFHOST_PAIRING_SECRET is set — ' +
        'no new devices can link. Set SELFHOST_PAIRING_SECRET to enable the built-in /connect page.',
    );
  }

  const server = serve({ fetch: app.fetch, port: config.port }, (info) => {
    console.log(`sshclient-backend listening on :${info.port}`);
  });

  // Terminal shares live in this process's memory, so they end when it does.
  const detachRelay = config.shareEnabled ? attachShareRelay(server) : null;

  const shutdown = async () => {
    detachRelay?.();
    resetSessions();
    server.close();
    await pool.end();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('fatal:', err.message);
  process.exit(1);
});
