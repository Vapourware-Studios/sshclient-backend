function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

function optional(name: string): string {
  return process.env[name]?.trim() ?? '';
}

function int(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (Number.isNaN(parsed) || parsed <= 0) throw new Error(`Invalid ${name}: ${raw}`);
  return parsed;
}

// Only the local dev origin of the mainpage. Any deployment that serves a
// browser sign-in page from somewhere else passes its origin in ALLOWED_ORIGINS.
const DEFAULT_ORIGINS = ['http://localhost:5173'];

const allowedOrigins = process.env.ALLOWED_ORIGINS
  ? process.env.ALLOWED_ORIGINS.split(',').map((o) => o.trim()).filter(Boolean)
  : DEFAULT_ORIGINS;

const clerkSecretKey = optional('CLERK_SECRET_KEY');

// allowedOrigins gates both CORS and Clerk's authorizedParties, so a Clerk
// deployment that leaves it unset rejects every sign-in with an opaque 401.
// Refuse to start instead of failing silently in production.
if (clerkSecretKey && !process.env.ALLOWED_ORIGINS) {
  throw new Error(
    'CLERK_SECRET_KEY is set but ALLOWED_ORIGINS is not — set it to the origin of your sign-in page',
  );
}

// Self-hosters can skip Clerk entirely: setting a pairing secret enables the
// built-in /connect page, which trades that secret for a device token.
const pairingSecret = optional('SELFHOST_PAIRING_SECRET');
if (pairingSecret && pairingSecret.length < 16) {
  throw new Error('SELFHOST_PAIRING_SECRET must be at least 16 characters');
}

// AGPL section 13: anyone interacting with a modified version over a network
// must be offered its source, so a fork points this at its own repository.
const UPSTREAM_SOURCE = 'https://github.com/Vapourware-Studios/sshclient-backend';
const configuredSource = optional('SOURCE_URL');
if (configuredSource && !/^https?:\/\//.test(configuredSource)) {
  throw new Error('SOURCE_URL must be an http(s) URL');
}
const sourceUrl = configuredSource || UPSTREAM_SOURCE;

export const config = {
  port: int('PORT', 8080),
  sourceUrl,
  databaseUrl: required('DATABASE_URL'),
  clerkSecretKey,
  clerkEnabled: clerkSecretKey !== '',
  pairingSecret,
  pairingEnabled: pairingSecret !== '',
  // Account the pairing page signs in as, stored as `local:<name>`. Clerk
  // accounts use their Clerk user id, so the two can never collide.
  selfhostUser: optional('SELFHOST_USER') || 'owner',
  allowedOrigins,
  authCodeTtlSeconds: int('AUTH_CODE_TTL_SECONDS', 300),
  maxRecordBytes: int('MAX_RECORD_BYTES', 128 * 1024),
  maxRecordsPerUser: int('MAX_RECORDS_PER_USER', 10_000),
  maxBatchSize: int('MAX_BATCH_SIZE', 200),
  trustProxy:
    process.env.TRUST_PROXY === 'cloudflare'
      ? ('cloudflare' as const)
      : process.env.TRUST_PROXY === 'true'
        ? ('forwarded' as const)
        : (false as const),
  deviceInactivityDays: int('DEVICE_INACTIVITY_DAYS', 90),
  maxKdfParamsBytes: int('MAX_KDF_PARAMS_BYTES', 4096),
  migrationsDir: process.env.MIGRATIONS_DIR ?? 'migrations',

  // Terminal sharing. Sessions live in memory only — nothing about a share is
  // written to disk, and a restart ends every live share.
  shareEnabled: process.env.SHARE_ENABLED !== 'false',
  shareMaxViewers: int('SHARE_MAX_VIEWERS', 8),
  shareMaxPerUser: int('SHARE_MAX_PER_USER', 4),
  shareTtlSeconds: int('SHARE_TTL_SECONDS', 12 * 3600),
  // How long a share survives the owner dropping off, so a flaky network or a
  // closed laptop lid doesn't end the session under the viewers' feet.
  shareOwnerGraceSeconds: int('SHARE_OWNER_GRACE_SECONDS', 30),
  shareMaxFrameBytes: int('SHARE_MAX_FRAME_BYTES', 64 * 1024),
  // A runaway command emits far faster than anyone can read. Past this rate
  // the relay ends the share rather than melt; past the buffer ceiling it
  // drops whichever viewer can't keep up.
  shareMaxOutputBytesPerSecond: int('SHARE_MAX_OUTPUT_BPS', 2 * 1024 * 1024),
  shareMaxBufferedBytes: int('SHARE_MAX_BUFFERED_BYTES', 4 * 1024 * 1024),
};
