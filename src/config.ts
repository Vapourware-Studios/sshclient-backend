function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

function int(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (Number.isNaN(parsed) || parsed <= 0) throw new Error(`Invalid ${name}: ${raw}`);
  return parsed;
}

const DEFAULT_ORIGINS = [
  'http://localhost:5173',
  'https://sshclient-mainpage.vapourware.workers.dev',
  'https://sshclient.vapourware-studios.net'
];

export const config = {
  port: int('PORT', 8080),
  databaseUrl: required('DATABASE_URL'),
  clerkSecretKey: required('CLERK_SECRET_KEY'),
  allowedOrigins: process.env.ALLOWED_ORIGINS
    ? process.env.ALLOWED_ORIGINS.split(',').map((o) => o.trim()).filter(Boolean)
    : DEFAULT_ORIGINS,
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
};
