CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clerk_user_id text NOT NULL UNIQUE,
  sync_version bigint NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Client-side key material. The server can never decrypt any of this:
-- dek_* is the user's random Data Encryption Key wrapped (AES-256-GCM) by a
-- Key Encryption Key derived client-side from their master password (scrypt).
CREATE TABLE crypto_meta (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  kdf text NOT NULL DEFAULT 'scrypt',
  kdf_salt bytea NOT NULL,
  kdf_params jsonb NOT NULL,
  dek_iv bytea NOT NULL,
  dek_auth_tag bytea NOT NULL,
  dek_ciphertext bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Long-lived per-device API tokens. Only the SHA-256 hash is stored.
CREATE TABLE devices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name text NOT NULL DEFAULT '',
  token_hash bytea NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz,
  revoked_at timestamptz
);
CREATE INDEX devices_user_idx ON devices (user_id);

-- One-time authorization codes for the PKCE-style browser -> desktop handoff.
CREATE TABLE auth_codes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clerk_user_id text NOT NULL,
  code_hash bytea NOT NULL UNIQUE,
  code_challenge text NOT NULL,
  device_name text NOT NULL DEFAULT '',
  expires_at timestamptz NOT NULL,
  used_at timestamptz
);

-- Opaque encrypted vault records. iv/auth_tag/ciphertext are NULL for
-- tombstones (deleted = true). version is a per-user monotonic counter used
-- as the sync cursor.
CREATE TABLE records (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type text NOT NULL,
  id text NOT NULL,
  iv bytea,
  auth_tag bytea,
  ciphertext bytea,
  version bigint NOT NULL,
  deleted boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, type, id)
);
CREATE INDEX records_user_version_idx ON records (user_id, version);
