# sshclient-backend API

Base URL: configured per environment. All routes under `/v1`.

All request/response bodies are JSON. Binary fields (`iv`, `auth_tag`, `ciphertext`, `kdf_salt`, etc.) are standard base64 strings.

## Auth

Two auth schemes:

- **Clerk session token** — `Authorization: Bearer <clerk-jwt>`. Only used for `POST /v1/auth/device/start`.
- **Device token** — `Authorization: Bearer <sst_...>`. Used for everything else (`/v1/crypto`, `/v1/sync`, `/v1/me`, `/v1/devices`, `/v1/account`). Obtained from `POST /v1/auth/device/complete`.

Device auth failures return `401`.

A device is linked one of two ways, and both end at the same
`POST /v1/auth/device/complete` exchange:

| Path | First step | Enabled by |
|---|---|---|
| Clerk | `POST /v1/auth/device/start` | `CLERK_SECRET_KEY` |
| Pairing secret (self-hosted) | `POST /v1/auth/selfhost/pair` | `SELFHOST_PAIRING_SECRET` |

Whichever is unconfigured returns `501` on its first step, so a client can
probe either endpoint to discover which a server supports.

### POST /v1/auth/device/start

Browser step (signed in with Clerk). Trades a Clerk session token + PKCE code challenge for a one-time authorization code, deep-linked to the desktop app.

Auth: Clerk bearer token.

Request:
```json
{
  "code_challenge": "43-char base64url string (base64url(sha256(verifier)))",
  "device_name": "optional string, truncated to 100 chars"
}
```

Response `200`:
```json
{ "code": "ssc_...", "expires_in": 300 }
```

Errors: `401 unauthorized` (bad/missing Clerk token), `400 invalid_code_challenge`, `501 clerk_not_configured` (no `CLERK_SECRET_KEY` on this server).

### POST /v1/auth/selfhost/pair

Clerk-free equivalent of `device/start`, for self-hosted servers. The browser posts the server's pairing secret instead of a Clerk session and receives the same kind of one-time code. Enabled by setting `SELFHOST_PAIRING_SECRET`.

Auth: the pairing secret, in the body. Compared in constant time.

Request:
```json
{
  "secret": "SELFHOST_PAIRING_SECRET, min 16 chars",
  "code_challenge": "43-char base64url string (base64url(sha256(verifier)))",
  "device_name": "optional string, truncated to 100 chars"
}
```

Response `200`:
```json
{ "code": "ssc_...", "expires_in": 300 }
```

Errors: `401 unauthorized` (wrong secret), `400 invalid_code_challenge`, `429 rate_limited` (10 attempts per 15 min per IP — tighter than the other auth routes, because the secret is reusable), `501 pairing_disabled` (no `SELFHOST_PAIRING_SECRET` on this server).

The account is `local:<SELFHOST_USER>` (default `local:owner`), so every device paired against a given server shares one account.

### POST /v1/auth/device/complete

Desktop app step. Exchanges the one-time code + PKCE verifier for a long-lived device token. No other auth — the verifier is the proof.

Auth: none.

Request:
```json
{ "code": "ssc_...", "code_verifier": "43-128 chars, RFC 7636 unreserved set [A-Za-z0-9-._~]" }
```

Response `200`:
```json
{ "token": "sst_...", "device_id": "uuid", "clerk_user_id": "string" }
```

Errors: `400 invalid_request` (missing/malformed fields), `400 invalid_grant` (code expired/used/unknown, or verifier doesn't match challenge).

Store `token` — it's the device's long-lived credential (`Authorization: Bearer sst_...` on every subsequent request). Tokens expire after `DEVICE_INACTIVITY_DAYS` (default 90) without use; any authenticated request resets the clock.

### POST /v1/auth/device/signout

Revokes the calling device's token.

Auth: device token.

Response `200`: `{ "ok": true }`

Rate limits (per client IP): all of `/v1/*` at 300 requests / 60s; `/v1/auth/*` additionally at 30 requests / 300s; `PUT /v1/crypto` at 20 / hour; `DELETE /v1/account` at 10 / hour. Exceeding a limit returns `429 rate_limited`. Behind Cloudflare (`TRUST_PROXY=cloudflare`) the client IP comes from `CF-Connecting-IP`; behind another trusted proxy (`TRUST_PROXY=true`) from the rightmost `X-Forwarded-For` entry.

## Crypto (wrapped DEK)

Stores the user's wrapped Data Encryption Key. Server never sees the DEK or master password — everything here is opaque ciphertext wrapped client-side.

Auth: device token required for all routes.

### GET /v1/crypto

Response `200`:
```json
{
  "kdf": "scrypt",
  "kdf_salt": "base64",
  "kdf_params": { "...": "opaque object, whatever was stored" },
  "wrapped_dek": {
    "iv": "base64",
    "auth_tag": "base64",
    "ciphertext": "base64"
  },
  "updated_at": "ISO timestamp"
}
```

Errors: `404 not_found` (no crypto record yet — first-time setup).

### PUT /v1/crypto

Creates or replaces the wrapped DEK.

Request:
```json
{
  "kdf": "scrypt",
  "kdf_salt": "base64, 16-64 bytes decoded",
  "kdf_params": { "...": "opaque object, max 4 KiB serialized" },
  "wrapped_dek": {
    "iv": "base64, 12-16 bytes decoded",
    "auth_tag": "base64, exactly 16 bytes decoded",
    "ciphertext": "base64, 16-256 bytes decoded"
  },
  "replace": false
}
```

- `kdf` must be exactly `"scrypt"`.
- `replace` (optional, default `false`/omitted): if `false`, this only succeeds the *first* time (no-op insert-if-absent). Set `replace: true` only for an explicit password-change flow — it overwrites the existing wrapped DEK, which makes other devices' locally-cached DEK unusable until they re-fetch and unwrap with the new password.

Response: `201 { "ok": true }` on first create, `200 { "ok": true }` on replace.

Errors: `400 invalid_request` (missing/malformed fields, wrong `kdf`, byte lengths out of range), `409 already_exists` (tried to create without `replace: true` when one already exists).

## Sync

Encrypted record sync (hosts, keys, snippets, known_hosts, session_history). All ciphertext is opaque to the server; the server only sees `type`, `id`, and version/tombstone metadata in the clear.

Auth: device token required for all routes.

Record types (`type` field): `host`, `key`, `snippet`, `known_host`, `session_history`.

Record `id`: string, 1-128 chars, matching `^[A-Za-z0-9_.:-]{1,128}$` — **no spaces, slashes, or other punctuation**. Use a UUID or similar.

### GET /v1/sync/records?since=0&limit=500

Pull: all records with `version > since`, oldest first, including tombstones (deleted records) so deletes propagate to other devices.

Query params:
- `since` (required-ish, default `0`): only records with a higher version are returned.
- `limit` (optional, default 500, max 1000).

Response `200`:
```json
{
  "records": [
    {
      "type": "host",
      "id": "string",
      "iv": "base64 or null (null if deleted)",
      "auth_tag": "base64 or null",
      "ciphertext": "base64 or null",
      "version": 42,
      "deleted": false,
      "updated_at": "ISO timestamp"
    }
  ],
  "latest_version": 42,
  "has_more": false
}
```

If `has_more` is `true`, page again with `since = records[records.length - 1].version`.

Errors: `400 invalid_since`.

### POST /v1/sync/records

Push: upsert a batch of encrypted records (or tombstones). Last write wins; each accepted record gets the next per-user version number, assigned serially and atomically (the whole batch is one transaction).

Request:
```json
{
  "records": [
    {
      "type": "host",
      "id": "string, matches ID_RE",
      "deleted": false,
      "iv": "base64, 12-16 bytes decoded",
      "auth_tag": "base64, exactly 16 bytes decoded",
      "ciphertext": "base64, 1 byte - MAX_RECORD_BYTES decoded (default 128 KiB)"
    },
    {
      "type": "key",
      "id": "string",
      "deleted": true
    }
  ]
}
```

**Field names are exactly as shown — snake_case (`auth_tag`, not `authTag`).**

- For a tombstone (delete), set `"deleted": true` and omit `iv`/`auth_tag`/`ciphertext` entirely (or they're ignored).
- For a live record, `"deleted"` must be absent or `false`, and `iv`/`auth_tag`/`ciphertext` are required and must all decode successfully within their byte-length bounds.
- Batch size: 1 to `MAX_BATCH_SIZE` records (default 200). The sync request body limit is sized to fit a max batch of max-size records; all other routes cap bodies at 1 MiB.

Response `200`:
```json
{
  "results": [
    { "type": "host", "id": "string", "version": 43 }
  ],
  "latest_version": 43
}
```

Errors:
- `400 invalid_request` — body isn't `{ records: [...] }`, empty array, or batch too large.
- `400 invalid_record` (with `record_id`) — a record's `type`/`id` failed validation, **or** `iv`/`auth_tag`/`ciphertext` failed to decode/length-check. (Same error for both cases — check field names and byte lengths if you hit this.)
- `403 quota_exceeded` — accepting this batch would put the user's active (non-deleted) record count over `MAX_RECORDS_PER_USER` (default 10,000). Tombstones and updates to existing records never count against quota. The whole batch is rolled back — nothing partially applied.

## Account

Auth: device token required for all routes.

### GET /v1/me

Response `200`:
```json
{
  "clerk_user_id": "string",
  "device_id": "uuid",
  "sync_version": 43,
  "created_at": "ISO timestamp or null"
}
```

### GET /v1/devices

Response `200`:
```json
{
  "devices": [
    {
      "id": "uuid",
      "name": "string",
      "created_at": "ISO timestamp",
      "last_seen_at": "ISO timestamp or null",
      "revoked": false,
      "current": true
    }
  ]
}
```

### DELETE /v1/devices/:id

Revokes a specific device's token (e.g. remote-signout another device).

Response `200`: `{ "ok": true }`
Errors: `404 not_found` (unknown id, not owned by caller, or already revoked).

### DELETE /v1/account

**Destructive.** Permanently deletes the account and all synced data (cascades to all tables: crypto meta, records, devices).

Response `200`: `{ "ok": true }`

## Terminal sharing

Live relay for shared terminals. One owner streams a terminal; viewers watch, and one of them at a time may be handed the keyboard.

Everything the terminal actually says — output, size, keystrokes — is AES-256-GCM ciphertext sealed by the owner's app. The key is generated on the owner's machine and travels only in the fragment of the share link, so it never reaches this server. The relay routes on frame headers and forwards the rest untouched.

**Nothing is persisted.** Shares live in this process's memory: no table, no log line carrying a share id, no copy of a frame after it is forwarded. A restart ends every live share. Single-instance only, like the rate limiter — two replicas would each hold their own shares.

Auth: device token required for all routes, including the WebSocket upgrade.

Disabled entirely with `SHARE_ENABLED=false`, in which case `POST /v1/share` returns `501 share_disabled` and the WebSocket path 404s.

### POST /v1/share

Opens a share. The response carries no key material — the caller generated the key locally and never sends it.

Request: no body.

Response `201`:
```json
{
  "share_id": "shr_...",
  "ws_path": "/v1/share/shr_.../ws",
  "expires_at": "ISO timestamp",
  "max_viewers": 8
}
```

Errors: `429 too_many_shares` (over `SHARE_MAX_PER_USER`, default 4), `429 rate_limited` (30 creates per hour per IP), `501 share_disabled`.

### GET /v1/share

The caller's live shares, so an app that restarted can tidy up after itself.

Response `200`:
```json
{
  "shares": [
    {
      "share_id": "shr_...",
      "created_at": "ISO timestamp",
      "expires_at": "ISO timestamp",
      "viewers": 2,
      "owner_connected": true
    }
  ]
}
```

### DELETE /v1/share/:id

Ends a share and disconnects every viewer on it.

Response `200`: `{ "ok": true }`
Errors: `404 not_found` (unknown id, or not the caller's share).

### GET /v1/share/:id/ws

WebSocket upgrade. Handled off the server's upgrade event rather than by the router, but the token check is the same one every other route uses.

Query params:
- `role=owner` — connect as the owner. Only the account that created the share may; anyone else gets `403`. Omit it to join as a viewer.

The `Authorization: Bearer sst_...` header is required, which is why viewers are desktop clients: a browser cannot set headers on a WebSocket.

Upgrade errors are plain HTTP statuses, not JSON: `401` (bad token), `403` (`role=owner` on somebody else's share), `404` (unknown/malformed share id, or sharing disabled), `409` (viewer cap reached), `429` (30 upgrades per 5 min per IP).

#### Binary frames

Everything the relay must not read. Big-endian throughout:

| Bytes | Field |
|---|---|
| 0 | protocol version (`1`) |
| 1 | frame type |
| 2–3 | sender member id (uint16) |
| 4–11 | sender sequence number (uint64) |
| 12–23 | AES-GCM iv (12 bytes) |
| 24… | ciphertext ‖ auth tag |

| Type | Name | Direction |
|---|---|---|
| `1` | terminal output | owner → every viewer |
| `2` | terminal size | owner → every viewer |
| `3` | keystrokes | baton-holding viewer → owner |

Both ends bind bytes 0–11 plus the share id into the GCM AAD, so a frame cannot be replayed into another session, sender, type or position.

Senders stamp their own member id. A mismatch closes the connection — a viewer cannot pass a frame off as the owner's. Types `1` and `2` from a viewer close the connection too. Type `3` from a viewer without the baton is dropped silently, since losing the baton mid-keystroke is normal.

Frames over `SHARE_MAX_FRAME_BYTES` (default 64 KiB) close the connection. Output beyond `SHARE_MAX_OUTPUT_BPS` (default 2 MiB/s) ends the whole share; a viewer whose socket backs up past `SHARE_MAX_BUFFERED_BYTES` (default 4 MiB) is dropped on its own.

#### Control messages

JSON text frames. The relay takes part in these, so they are cleartext — member ids, device names and palette slots, never terminal content.

From the server:

```json
{ "type": "welcome", "member_id": 0, "role": "owner",
  "members": [{ "id": 0, "role": "owner", "name": "laptop", "user_ref": "1a2b3c4d", "color": 0 }],
  "baton": null, "max_viewers": 8, "expires_at": "ISO timestamp" }
{ "type": "joined", "member": { "id": 1, "role": "viewer", "name": "workstation", "user_ref": "...", "color": 3 } }
{ "type": "left", "member_id": 1 }
{ "type": "baton", "holder": 1 }
{ "type": "control_requested", "member_id": 1 }
{ "type": "typing", "member_id": 1 }
{ "type": "error", "error": "forbidden" }
{ "type": "closed", "reason": "stopped" }
```

`name` is the device name from the account, never a value the client claimed, so it cannot be used to impersonate a teammate. `user_ref` is the first 8 hex of sha256 over the account id: stable per person, reveals nothing, and equal across that person's devices. `color` is a palette slot (0–8) the client maps to its own theme; the owner always gets `0` — reserved even while they are reconnecting — and no two people watching at once share a slot. Nine slots covers a full session: the owner plus the default eight viewers. Raise `SHARE_MAX_VIEWERS` past that and slots start repeating.

From the client:

```json
{ "type": "request_control" }
{ "type": "grant_control", "member_id": 1 }
{ "type": "revoke_control" }
{ "type": "kick", "member_id": 1 }
{ "type": "typing" }
{ "type": "stop" }
```

`grant_control`, `kick` and `stop` are owner-only; a viewer sending one gets `{ "type": "error", "error": "forbidden" }`. `revoke_control` from the viewer holding the baton hands it back — giving up something you hold is always allowed. `typing` is throttled to one per 500ms per member and rebroadcast to everyone else.

Exactly one viewer holds the baton at a time. It clears when the holder disconnects or is kicked, so control is never stranded on a dead socket.

#### Close codes

| Code | Meaning |
|---|---|
| `4000` | share ended — owner stopped it, or it hit its TTL |
| `4001` | kicked by the owner |
| `4002` | viewer cap reached |
| `4003` | viewer fell too far behind |
| `4004` | protocol violation — bad frame, forged member id, flood |
| `4005` | owner never returned within the grace period |

The relay pings every 30s and drops connections that stop answering. An owner that disconnects has `SHARE_OWNER_GRACE_SECONDS` (default 30) to reconnect before the share ends under its viewers; reconnecting replaces the stale socket rather than racing it. Shares also expire `SHARE_TTL_SECONDS` (default 12h) after creation, whatever else is happening.

## Misc

### GET /healthz

No auth. Response `200 { "ok": true }` if DB reachable, else `503 { "ok": false }`.

### GET /connect

No auth. The self-hosted pairing page: an HTML form that reads `challenge`, `state` and `device` from the query string, posts them with the pairing secret to `POST /v1/auth/selfhost/pair`, then redirects to `sshclient://signed-in?code=...&state=...`.

Served only when `SELFHOST_PAIRING_SECRET` is set; `404 not_found` otherwise. Deployments that use Clerk serve their own `/connect` from a web frontend instead, which is why the desktop app's Connect URL is configurable separately from its API URL.

### GET /join

No auth. Where a share link lands. The share id and the session key both ride in the URL *fragment* (`/join#s=shr_...&k=...`), which browsers never put on the wire — this request tells the server neither which share is being opened nor the key that opens it. The page reads them from `location.hash` and hands them to the desktop app as `sshclient://join?s=...&k=...`, then wipes the hash from history.

Served whenever sharing is enabled, for the same reason as `/connect`: a self-hosted server should need no web frontend. Deployments that have one serve their own.

## Error shape

All errors: `{ "error": "error_code" }` with an appropriate HTTP status. Unhandled server errors return `500 { "error": "internal_error" }`.

## CORS

`/v1/*` allows origins from `ALLOWED_ORIGINS` (comma-separated) or a built-in default list. Only `Authorization` and `Content-Type` headers are allowed; methods `GET, POST, PUT, DELETE, OPTIONS`.
