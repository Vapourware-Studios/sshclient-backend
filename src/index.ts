import 'dotenv/config';
import { serve } from '@hono/node-server';
import { app } from './app.js';
import { config } from './config.js';
import { migrate } from './db/migrate.js';
import { pool } from './db/pool.js';

async function main() {
  await migrate();

  const server = serve({ fetch: app.fetch, port: config.port }, (info) => {
    console.log(`sshclient-backend listening on :${info.port}`);
  });

  const shutdown = async () => {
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
