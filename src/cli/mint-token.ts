import 'dotenv/config';
import { config } from '../config.js';
import { pool, withTransaction } from '../db/pool.js';
import { randomToken, sha256 } from '../lib/tokens.js';

/**
 * Mints a device token straight from the command line, without a browser or an
 * identity provider. Intended for scripted self-hosted setups and for getting
 * back in when the pairing page is unreachable.
 *
 *   npm run mint-token -- --device laptop [--user local]
 */
function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1) return undefined;
  return process.argv[index + 1];
}

async function main(): Promise<void> {
  const deviceName = (arg('device') ?? 'CLI').slice(0, 100);
  const user = arg('user') ?? config.selfhostUser;
  const accountId = user.includes(':') ? user : `local:${user}`;

  const token = await withTransaction(async (tx) => {
    const { rows } = await tx.query<{ id: string }>(
      `INSERT INTO users (clerk_user_id) VALUES ($1)
       ON CONFLICT (clerk_user_id) DO UPDATE SET clerk_user_id = EXCLUDED.clerk_user_id
       RETURNING id`,
      [accountId],
    );
    const userId = rows[0]!.id;

    const fresh = randomToken('sst');
    await tx.query(`INSERT INTO devices (user_id, name, token_hash) VALUES ($1, $2, $3)`, [
      userId,
      deviceName,
      sha256(fresh),
    ]);
    return fresh;
  });

  console.log(`account: ${accountId}`);
  console.log(`device:  ${deviceName}`);
  console.log(`token:   ${token}`);
  console.log('\nStored as a SHA-256 hash — this is the only time it is shown.');
}

main()
  .then(() => pool.end())
  .catch(async (err: Error) => {
    console.error(`failed: ${err.message}`);
    await pool.end();
    process.exit(1);
  });
