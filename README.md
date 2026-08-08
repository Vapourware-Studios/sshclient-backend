<p align="center">
  <a href="https://github.com/vapourware-studios/sshclient-backend/issues"><img alt="issues" src="https://shieldcn.dev/github/vapourware-studios/sshclient-backend/issues.svg" /></a>
  <a href="https://github.com/vapourware-studios/sshclient-backend/graphs/contributors"><img alt="contributors" src="https://shieldcn.dev/github/vapourware-studios/sshclient-backend/contributors.svg" /></a>
  <a href="https://github.com/vapourware-studios/sshclient-backend"><img alt="license" src="https://shieldcn.dev/github/vapourware-studios/sshclient-backend/license.svg?theme=green&amp;logo=github" /></a>
</p>

<p align="center">
  <b>The sync server behind <a href="https://github.com/Vapourware-Studios/sshclient">SSH Client</a>.</b><br>
  Your hosts, keys and snippets — encrypted on your machine, stored as ciphertext here.
</p>

## Overview

**sshclient-backend** keeps your vault in step across machines. Hosts, SSH keys, snippets, known hosts and session history all sync — and every one of them is sealed on your device before it leaves. This server stores blobs it cannot read.

We run a copy for free, forever. You can run your own in about two minutes.

## Zero-knowledge, properly

- The app generates a random 32-byte **Data Encryption Key (DEK)** when you turn sync on. Every record is encrypted with it (AES-256-GCM). The GCM AAD binds each blob to its record type and id, so nobody — including us — can swap blobs between records.
- The DEK is **wrapped** (AES-256-GCM) with a **Key Encryption Key** derived from your vault master password via scrypt (`N=2^17, r=8, p=1`, per-user random salt). Only the wrapped DEK, the salt and the KDF params get uploaded.
- A second device downloads the wrapped DEK and unwraps it with your master password. The password never leaves the machine. Changing it re-wraps the DEK (`PUT /v1/crypto` with `replace: true`) — no record ever needs re-encrypting.
- **Lose the master password and the synced data is gone.** That is the same property that stops anyone else reading it.

## Sharing a terminal

This server also relays live terminal shares. The owner's app opens a share, gets a link, and sends it to whoever should watch. Everyone else is read-only until the owner hands one of them the keyboard, and only one person holds it at a time.

The same rule applies as everywhere else here: **the relay cannot read what it carries.** The owner's app generates a session key, seals every frame of output, size and keystrokes with AES-256-GCM, and puts the key in the *fragment* of the share link — the part browsers never send. This server sees ciphertext, member ids and device names, and nothing else.

Shares are held in memory only. There is no table for them, no log line carrying a share id, and no copy of a frame once it has been forwarded. Restart the server and every live share ends.

Two things worth knowing before you send a link around:

- **Whoever holds the link holds the key.** Anyone signed in who opens it joins and starts watching; the owner sees them appear and can remove them, but nobody is asked to approve them first. Forward a link the way you'd forward the shell itself.
- **Both ends must be on the same server.** A link points at whichever relay the owner uses, so a self-hosted deployment shares within its own team.

Protocol details, frame layout and limits are in [API.md](API.md#terminal-sharing).

## Self-hosting

You need Docker and a machine. You do **not** need Cloudflare, and you do **not** need an identity provider.

```sh
git clone https://github.com/Vapourware-Studios/sshclient-backend.git
cd sshclient-backend
cp .env.example .env
```

Fill in two lines:

```sh
POSTGRES_PASSWORD=...        # openssl rand -hex 24
SELFHOST_PAIRING_SECRET=...  # openssl rand -hex 24 — you type this once per device
```

Then bring it up:

```sh
docker compose up -d --build
curl localhost:8080/healthz     # {"ok":true}
```

Migrations run on startup. Data lives in the `pgdata` volume.

### Point the app at it

In SSH Client: **Settings → Account → advanced**, set both URLs to your server.

| Field | Value |
|---|---|
| API URL | `https://sync.example.com` |
| Connect URL | `https://sync.example.com` |

Hit **Sign in**. Your browser opens the pairing page this server hosts at `/connect`, you enter `SELFHOST_PAIRING_SECRET`, and the app is linked. Repeat on every device you want in sync — same secret, same account.

No browser handy? Mint a token directly instead:

```sh
docker compose exec api node dist/cli/mint-token.js --device laptop
```

### Getting traffic to it

The API binds to `127.0.0.1:8080` by default. Put TLS in front of it — Caddy, nginx, Traefik and Cloudflare Tunnel all work. A Cloudflare Tunnel is bundled but stays off unless you ask for it:

```sh
# in .env
COMPOSE_PROFILES=tunnel
CLOUDFLARE_TUNNEL_TOKEN=...   # Zero Trust dashboard → Networks → Tunnels
```

Set `API_BIND=0.0.0.0:8080` only when the proxy lives on another host. Otherwise loopback is the safer default.

`TRUST_PROXY` tells the rate limiter which header carries the real client IP. It takes three values:

| Value | Meaning |
|---|---|
| `false` (default) | Trust nothing; use the TCP peer address. |
| `true` | Trust the **rightmost** entry of `x-forwarded-for` — the one your proxy appended. |
| `cloudflare` | Trust `cf-connecting-ip`. Use this behind a Cloudflare Tunnel. |

> **Security:** set this to anything other than `false` **only** when every request arrives through a proxy you control. On a directly reachable server, a client can send its own `x-forwarded-for` or `cf-connecting-ip` header, forge a fresh identity per request, and walk straight through the rate limit on the auth routes. If you are not sure, leave it alone.

### Sign-in, the other way

Prefer a hosted identity provider over a shared secret? Set `CLERK_SECRET_KEY` to your own [Clerk](https://clerk.com) app's secret key, serve your own build of the [web page](https://github.com/Vapourware-Studios/sshclient-mainpage) with `VITE_CLERK_PUBLISHABLE_KEY` and `VITE_API_URL` set, and add its origin to `ALLOWED_ORIGINS`. That is what the hosted deployment does. It is strictly more work — the pairing secret exists so you can skip all of it.

Set at least one of `SELFHOST_PAIRING_SECRET` or `CLERK_SECRET_KEY`. With neither, existing devices keep syncing but nothing new can link, and the server warns you on boot.

## Configuration

Everything is an environment variable, read from `.env`.

| Variable | Default | Purpose |
|---|---|---|
| `POSTGRES_PASSWORD` | — | **Required.** Password for the bundled Postgres. |
| `DATABASE_URL` | — | **Required** outside compose; compose builds it for you. |
| `SELFHOST_PAIRING_SECRET` | — | Enables the built-in `/connect` pairing page. Min 16 chars. |
| `SELFHOST_USER` | `owner` | Account the pairing page signs in as, stored as `local:<name>`. |
| `CLERK_SECRET_KEY` | — | Only for the Clerk sign-in flow. |
| `ALLOWED_ORIGINS` | `http://localhost:5173` | Comma-separated origins allowed to call `/v1/auth/device/start`, and the `authorizedParties` Clerk checks. **Required whenever `CLERK_SECRET_KEY` is set** — the server refuses to start without it. Not needed for pairing; that page is same-origin. |
| `API_BIND` | `127.0.0.1:8080` | Where compose publishes the API. |
| `TRUST_PROXY` | `false` | `false`, `true` or `cloudflare` — see the table above. Read the warning. |
| `PORT` | `8080` | Port inside the container. |
| `AUTH_CODE_TTL_SECONDS` | `300` | Lifetime of a one-time link code. |
| `MAX_RECORD_BYTES` | `131072` | Per-record ciphertext ceiling. |
| `MAX_RECORDS_PER_USER` | `10000` | Per-account record quota. |
| `MAX_BATCH_SIZE` | `200` | Records per push. |
| `MAX_KDF_PARAMS_BYTES` | `4096` | Ceiling on the stored KDF params blob. |
| `DEVICE_INACTIVITY_DAYS` | `90` | A device token stops working after this long unused. |
| `SOURCE_URL` | upstream repo | Where the pairing page points for source. Set it to your fork if you modify the code — see [Licence](#licence). |
| `SHARE_ENABLED` | `true` | Terminal sharing. `false` turns it off completely. |
| `SHARE_MAX_VIEWERS` | `8` | People who can watch one shared terminal. |
| `SHARE_MAX_PER_USER` | `4` | Shares one account may run at once. |
| `SHARE_TTL_SECONDS` | `43200` | A share expires this long after it opens. |
| `SHARE_OWNER_GRACE_SECONDS` | `30` | How long a share survives the owner dropping off. |
| `SHARE_MAX_FRAME_BYTES` | `65536` | Ceiling on one relayed frame. |
| `SHARE_MAX_OUTPUT_BPS` | `2097152` | Output rate past which a share is cut off. |
| `SHARE_MAX_BUFFERED_BYTES` | `4194304` | Backlog past which a slow viewer is dropped. |

## Auth flow

Device linking is PKCE-style, so the code that travels through the browser is useless on its own:

1. The desktop app generates a `code_verifier` and opens `<connect-url>/connect?challenge=<S256(verifier)>&state=...`.
2. That page proves who you are — pairing secret, or a Clerk session — and receives a one-time code (5 min TTL, single use).
3. The browser hands the code back through `sshclient://signed-in?code=...&state=...`.
4. The app posts that code **plus the verifier** and gets a long-lived device token (`sst_...`). Only its SHA-256 hash is stored, and it is revocable per device.

## API

Every `/v1` route except the auth flow needs `Authorization: Bearer sst_...`.

| Method | Path | Purpose |
|---|---|---|
| POST | `/v1/auth/selfhost/pair` | pairing secret + `code_challenge` → one-time code |
| POST | `/v1/auth/device/start` | Clerk JWT + `code_challenge` → one-time code |
| POST | `/v1/auth/device/complete` | code + `code_verifier` → device token |
| POST | `/v1/auth/device/signout` | revoke the calling device's token |
| GET/PUT | `/v1/crypto` | wrapped DEK + KDF params (PUT is create-only unless `replace: true`) |
| GET | `/v1/sync/records?since=<v>` | pull records newer than `since` (tombstones included) |
| POST | `/v1/sync/records` | push encrypted records / tombstones, last-write-wins |
| GET | `/v1/me` | account + sync cursor |
| GET/DELETE | `/v1/devices` / `/v1/devices/:id` | list / revoke devices |
| DELETE | `/v1/account` | purge all synced data |
| POST/GET | `/v1/share` | open a terminal share / list your live ones |
| DELETE | `/v1/share/:id` | end a share, disconnecting its viewers |
| GET | `/v1/share/:id/ws` | the share relay itself (WebSocket) |
| GET | `/healthz` | liveness + database check |
| GET | `/connect` | pairing page, when `SELFHOST_PAIRING_SECRET` is set |
| GET | `/join` | where a share link lands |

Record envelope: `{ type, id, iv, auth_tag, ciphertext }`, all base64, AES-256-GCM. Types: `host`, `key`, `snippet`, `known_host`, `session_history`.

## Running a server

Update to the latest code:

```sh
git pull
docker compose up -d --build      # rebuilds api, leaves the database alone
docker compose logs -f api        # watch migrations apply
curl localhost:8080/healthz
```

Migrations run on boot and are recorded in `schema_migrations`, so re-running is a no-op. To roll back, check out the previous commit and rebuild.

Back up before anything interesting:

```sh
docker compose exec -T db pg_dump -U sshclient sshclient | gzip > backup-$(date +%F).sql.gz
```

Restore into an empty database:

```sh
gunzip -c backup-2026-07-30.sql.gz | docker compose exec -T db psql -U sshclient sshclient
```

`docker compose down` stops the stack and keeps your data. `docker compose down -v` **deletes the `pgdata` volume** — every synced vault with it.

## Development

```sh
npm install
DATABASE_URL=postgres://localhost/sshclient SELFHOST_PAIRING_SECRET=$(openssl rand -hex 24) npm run dev
```

`npm run migrate` applies migrations against `DATABASE_URL` without starting the server. `npm run build` type-checks and compiles to `dist/`.

## Contributing

Contributions are welcome — open an issue or PR and help make SSH Client better.

### Getting started

1. Fork the repo and clone your fork
2. Install dependencies: `npm install`
3. Run it in dev mode: `npm run dev`
4. Create a branch for your change: `git checkout -b feat/my-change`

### Before you open a PR

- Keep changes focused — one feature or fix per PR
- Follow the existing code style
- Check it compiles: `npm run build`
- Reference any related issue in your PR description
- Never weaken the zero-knowledge boundary: nothing that would let this server read a user's data belongs here

### Reporting bugs

Found something broken? [Open an issue](https://github.com/Vapourware-Studios/sshclient-backend/issues) with steps to reproduce, your deployment shape (compose, bare Node, which proxy), and the relevant `docker compose logs api` output. Never paste a `sst_...` token or your pairing secret into an issue.

<p align="center">
  <a href="https://github.com/vapourware-studios/sshclient-backend/graphs/contributors"><img alt="contributors" src="https://shieldcn.dev/contributors/vapourware-studios/sshclient-backend.svg?title=Our+Contributors&amp;bots=true&amp;mode=dark" /></a>
</p>

## Contact

feedback: the form in the Settings tab of the desktop app

contact us: [website](https://vapourware-studios.net/contact/) or email us at hello@vapourware-studios.net

## Licence

Copyright © 2026 Vapourware Studios.

This program is free software: you can redistribute it and/or modify it under the terms of the **GNU Affero General Public License, version 3 only**, as published by the Free Software Foundation. It is distributed in the hope that it will be useful, but **without any warranty** — without even the implied warranty of merchantability or fitness for a particular purpose. See the [LICENSE](LICENSE) file, or <https://www.gnu.org/licenses/agpl-3.0.html>, for the full text.

The desktop app is [GPL-3.0-only](https://github.com/Vapourware-Studios/sshclient/blob/main/LICENSE); this server is AGPL because a sync server is never handed to anyone, so plain GPL's obligations would never trigger.

**Running it unmodified costs you nothing.** Self-host all you like — no notices, no publishing, no paperwork. AGPL section 13 only asks something of you when you *modify* this code **and** let other people use it over a network: then those users must be able to get your modified source. If you patch it, point `SOURCE_URL` at your fork so the pairing page links the right place.
