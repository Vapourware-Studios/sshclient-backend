# sshclient-backend

Zero-knowledge sync backend for [SSH Client](https://github.com/Vapourware-Studios/sshclient). Stores users' hosts, SSH keys, snippets, known hosts, and session history — **always encrypted client-side**. The server only ever sees ciphertext.

## Security model

- The desktop app generates a random 32-byte **Data Encryption Key (DEK)** when sync is enabled. Every synced record is encrypted with it (AES-256-GCM). The GCM AAD binds each blob to its record type + id, so the server can't swap blobs between records.
- The DEK is **wrapped** (AES-256-GCM) with a **Key Encryption Key** derived from the user's vault master password via scrypt (`N=2^17, r=8, p=1`, per-user random salt). Only the wrapped DEK + salt + KDF params are uploaded.
- A second device downloads the wrapped DEK and unwraps it with the master password. The password itself never leaves the device. Password change re-wraps the DEK (`PUT /v1/crypto` with `replace: true`) — records don't need re-encryption.
- The server cannot decrypt anything. Losing the master password means the synced data is unrecoverable — by design.

## Auth

Sign-in is via the project's Clerk app, using a PKCE-style device-link flow:

1. Desktop generates `code_verifier`, opens the browser at the mainpage `/connect?challenge=<S256(verifier)>&state=...`.
2. User signs in with Clerk; the page calls `POST /v1/auth/device/start` (Clerk session JWT) and receives a one-time code (5 min TTL, single use).
3. Browser redirects to `sshclient://signed-in?code=...&state=...`.
4. Desktop calls `POST /v1/auth/device/complete` with `code` + `code_verifier` and receives a long-lived **device token** (`sst_...`). Only its SHA-256 hash is stored; tokens are revocable per device.

## API

All `/v1` routes except the auth flow require `Authorization: Bearer sst_...`.

| Method | Path | Purpose |
|---|---|---|
| POST | `/v1/auth/device/start` | Clerk JWT + `code_challenge` → one-time code |
| POST | `/v1/auth/device/complete` | code + `code_verifier` → device token |
| POST | `/v1/auth/device/signout` | revoke calling device's token |
| GET/PUT | `/v1/crypto` | wrapped DEK + KDF params (PUT is create-only unless `replace: true`) |
| GET | `/v1/sync/records?since=<v>` | pull records with version > since (tombstones included) |
| POST | `/v1/sync/records` | push encrypted records / tombstones, last-write-wins |
| GET | `/v1/me` | account + sync cursor info |
| GET | `/v1/devices` / DELETE `/v1/devices/:id` | list / revoke devices |
| DELETE | `/v1/account` | purge all synced data |

Record envelope: `{ type, id, iv, auth_tag, ciphertext }` (base64, AES-256-GCM). Types: `host`, `key`, `snippet`, `known_host`, `session_history`.

## Running

```sh
cp .env.example .env   # set POSTGRES_PASSWORD (openssl rand -hex 24) and CLERK_SECRET_KEY
docker compose up -d --build
curl localhost:8080/healthz
```

Migrations run automatically on startup. Data lives in the `pgdata` volume.

Local development without Docker:

```sh
npm install
DATABASE_URL=postgres://... CLERK_SECRET_KEY=sk_... npm run dev
```

Env vars: `PORT` (8080), `DATABASE_URL`, `CLERK_SECRET_KEY`, `ALLOWED_ORIGINS` (CORS for the mainpage origin), `AUTH_CODE_TTL_SECONDS` (300), `MAX_RECORD_BYTES` (128 KiB), `MAX_RECORDS_PER_USER` (10000), `MAX_BATCH_SIZE` (200), `TRUST_PROXY` (`true` to trust `x-forwarded-for` for rate limiting — set only when the API is reachable exclusively through a proxy you control; the compose stack sets it because ingress is via the Cloudflare Tunnel).

Production: run behind TLS termination (the compose stack uses a Cloudflare Tunnel; Caddy/nginx/Traefik also work — set `TRUST_PROXY=true` behind any of them).
