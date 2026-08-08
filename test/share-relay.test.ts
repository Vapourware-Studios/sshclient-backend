import './env.js';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import WebSocket from 'ws';
import type { AuthContext } from '../src/auth/middleware.js';
import { attachShareRelay } from '../src/realtime/ws.js';
import { createSession, getSession, resetSessions } from '../src/realtime/registry.js';
import {
  BINARY_HEADER_BYTES,
  CloseCode,
  FrameType,
  PROTOCOL_VERSION,
  type ServerControl,
} from '../src/realtime/protocol.js';

const OWNER_USER = 'user-owner';

const ACCOUNTS: Record<string, AuthContext> = {
  owner: { userId: OWNER_USER, clerkUserId: 'clerk-owner', deviceId: 'dev-owner', deviceName: 'laptop' },
  owner2: { userId: OWNER_USER, clerkUserId: 'clerk-owner', deviceId: 'dev-owner-2', deviceName: 'desktop' },
  guest: { userId: 'user-guest', clerkUserId: 'clerk-guest', deviceId: 'dev-guest', deviceName: 'workstation' },
  guest2: { userId: 'user-guest-2', clerkUserId: 'clerk-guest-2', deviceId: 'dev-guest-2', deviceName: 'thinkpad' },
  guest3: { userId: 'user-guest-3', clerkUserId: 'clerk-guest-3', deviceId: 'dev-guest-3', deviceName: 'macbook' },
  guest4: { userId: 'user-guest-4', clerkUserId: 'clerk-guest-4', deviceId: 'dev-guest-4', deviceName: 'chromebook' },
};

async function authenticate(token: string): Promise<AuthContext | null> {
  return ACCOUNTS[token] ?? null;
}

/** A connected client with queues, so tests can await the next message. */
class Client {
  readonly socket: WebSocket;
  readonly #control: ServerControl[] = [];
  readonly #binary: Buffer[] = [];
  #waiters: (() => void)[] = [];
  closed: { code: number; reason: string } | null = null;

  constructor(socket: WebSocket) {
    this.socket = socket;
    socket.on('message', (data, isBinary) => {
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
      if (isBinary) this.#binary.push(buf);
      else this.#control.push(JSON.parse(buf.toString('utf8')) as ServerControl);
      this.#wake();
    });
    socket.on('close', (code, reason) => {
      this.closed = { code, reason: reason.toString() };
      this.#wake();
    });
  }

  #wake(): void {
    const waiters = this.#waiters;
    this.#waiters = [];
    for (const wake of waiters) wake();
  }

  /** Waits for the next event, or for the poll interval to lapse. */
  #settle(): Promise<void> {
    return new Promise((resolve) => {
      this.#waiters.push(resolve);
      setTimeout(resolve, 50).unref();
    });
  }

  /** Next control message of a given type, or null if none arrives in time. */
  async control(type: ServerControl['type']): Promise<ServerControl | null> {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const index = this.#control.findIndex((m) => m.type === type);
      if (index >= 0) return this.#control.splice(index, 1)[0] ?? null;
      if (this.closed) return null;
      await this.#settle();
    }
    return null;
  }

  async binary(): Promise<Buffer | null> {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const frame = this.#binary.shift();
      if (frame) return frame;
      if (this.closed) return null;
      await this.#settle();
    }
    return null;
  }

  /** Resolves once the server hangs up, or null if it stays open. Long enough
   *  to outlast the one-second owner grace period the tests configure. */
  async waitClose(): Promise<{ code: number; reason: string } | null> {
    for (let attempt = 0; attempt < 60; attempt += 1) {
      if (this.closed) return this.closed;
      await this.#settle();
    }
    return null;
  }

  send(message: unknown): void {
    this.socket.send(JSON.stringify(message));
  }

  sendFrame(type: number, memberId: number, payload = 'hello'): Buffer {
    const body = Buffer.from(payload, 'utf8');
    const frame = Buffer.alloc(BINARY_HEADER_BYTES + body.length);
    frame.writeUInt8(PROTOCOL_VERSION, 0);
    frame.writeUInt8(type, 1);
    frame.writeUInt16BE(memberId, 2);
    frame.writeBigUInt64BE(1n, 4);
    body.copy(frame, BINARY_HEADER_BYTES);
    this.socket.send(frame, { binary: true });
    return frame;
  }
}

interface Harness {
  port: number;
  connect(shareId: string, token: string, opts?: { owner?: boolean }): Promise<Client>;
}

async function harness(t: TestContext): Promise<Harness> {
  const server: Server = createServer((_req, res) => res.end());
  const detach = attachShareRelay(server, { authenticate });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;

  const clients: WebSocket[] = [];
  t.after(async () => {
    for (const socket of clients) socket.terminate();
    detach();
    resetSessions();
    server.close();
    await once(server, 'close');
  });

  const url = (shareId: string, owner?: boolean) =>
    `ws://127.0.0.1:${port}/v1/share/${shareId}/ws${owner ? '?role=owner' : ''}`;

  return {
    port,
    async connect(shareId, token, opts) {
      const socket = new WebSocket(url(shareId, opts?.owner), {
        headers: { authorization: `Bearer ${token}` },
      });
      clients.push(socket);
      // Listeners go on before the handshake finishes: the relay sends the
      // welcome the instant it completes, and a late listener misses it.
      const client = new Client(socket);
      await once(socket, 'open');
      return client;
    },
  };
}

/** Upgrade that is expected to fail, resolved to its HTTP status. */
function refusedStatus(port: number, path: string, token: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}${path}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    socket.on('unexpected-response', (_req, res) => {
      res.resume();
      socket.terminate();
      resolve(res.statusCode ?? 0);
    });
    socket.on('open', () => {
      socket.terminate();
      reject(new Error('expected the upgrade to be refused'));
    });
    socket.on('error', (err) => {
      // 'error' also fires after unexpected-response; only the first settles.
      const match = /Unexpected server response: (\d+)/.exec(err.message);
      if (match?.[1]) resolve(Number.parseInt(match[1], 10));
    });
  });
}

test('owner and viewer see each other on join', async (t) => {
  const h = await harness(t);
  const session = createSession(OWNER_USER);

  const owner = await h.connect(session.id, 'owner', { owner: true });
  const ownerWelcome = await owner.control('welcome');
  assert.equal(ownerWelcome?.type === 'welcome' && ownerWelcome.role, 'owner');
  assert.equal(ownerWelcome?.type === 'welcome' && ownerWelcome.member_id, 0);

  const viewer = await h.connect(session.id, 'guest');
  const viewerWelcome = await viewer.control('welcome');
  assert.equal(viewerWelcome?.type === 'welcome' && viewerWelcome.role, 'viewer');
  assert.equal(viewerWelcome?.type === 'welcome' && viewerWelcome.member_id, 1);
  // The device name comes from the account, never from the client.
  assert.deepEqual(
    viewerWelcome?.type === 'welcome' && viewerWelcome.members.map((m) => m.name).sort(),
    ['laptop', 'workstation'],
  );

  const joined = await owner.control('joined');
  assert.equal(joined?.type === 'joined' && joined.member.name, 'workstation');
  assert.equal(joined?.type === 'joined' && joined.member.role, 'viewer');
});

test('owner output reaches viewers byte for byte', async (t) => {
  const h = await harness(t);
  const session = createSession(OWNER_USER);
  const owner = await h.connect(session.id, 'owner', { owner: true });
  const viewer = await h.connect(session.id, 'guest');
  await viewer.control('welcome');

  const sent = owner.sendFrame(FrameType.output, 0, 'sealed-bytes');
  assert.deepEqual(await viewer.binary(), sent);

  const size = owner.sendFrame(FrameType.size, 0, 'cols-rows');
  assert.deepEqual(await viewer.binary(), size);
});

test('viewer keystrokes only reach the owner while it holds the baton', async (t) => {
  const h = await harness(t);
  const session = createSession(OWNER_USER);
  const owner = await h.connect(session.id, 'owner', { owner: true });
  const viewer = await h.connect(session.id, 'guest');
  await viewer.control('welcome');
  await owner.control('joined');

  // No baton: dropped in silence, not a protocol error.
  viewer.sendFrame(FrameType.input, 1, 'whoami\n');
  assert.equal(await owner.binary(), null);
  assert.equal(viewer.closed, null);

  viewer.send({ type: 'request_control' });
  const requested = await owner.control('control_requested');
  assert.equal(requested?.type === 'control_requested' && requested.member_id, 1);

  owner.send({ type: 'grant_control', member_id: 1 });
  const granted = await viewer.control('baton');
  assert.equal(granted?.type === 'baton' && granted.holder, 1);

  const sent = viewer.sendFrame(FrameType.input, 1, 'whoami\n');
  assert.deepEqual(await owner.binary(), sent);

  owner.send({ type: 'revoke_control' });
  const revoked = await viewer.control('baton');
  assert.equal(revoked?.type === 'baton' && revoked.holder, null);
  viewer.sendFrame(FrameType.input, 1, 'rm -rf /\n');
  assert.equal(await owner.binary(), null);
});

test('a viewer cannot forge the owner', async (t) => {
  const h = await harness(t);
  const session = createSession(OWNER_USER);
  const owner = await h.connect(session.id, 'owner', { owner: true });
  const viewer = await h.connect(session.id, 'guest');
  await viewer.control('welcome');

  // Right member id, but a type only the owner may send.
  viewer.sendFrame(FrameType.output, 1, 'fake output');
  assert.equal((await viewer.waitClose())?.code, CloseCode.protocol);
  assert.equal(await owner.binary(), null);
});

test('a frame stamped with somebody else\'s member id is refused', async (t) => {
  const h = await harness(t);
  const session = createSession(OWNER_USER);
  await h.connect(session.id, 'owner', { owner: true });
  const viewer = await h.connect(session.id, 'guest');
  await viewer.control('welcome');

  viewer.sendFrame(FrameType.input, 0, 'pretending to be the owner');
  assert.equal((await viewer.waitClose())?.code, CloseCode.protocol);
});

test('only the owner may grant, kick or stop', async (t) => {
  const h = await harness(t);
  const session = createSession(OWNER_USER);
  await h.connect(session.id, 'owner', { owner: true });
  const viewer = await h.connect(session.id, 'guest');
  const other = await h.connect(session.id, 'guest2');
  await other.control('welcome');

  viewer.send({ type: 'grant_control', member_id: 1 });
  assert.equal((await viewer.control('error'))?.type === 'error', true);
  assert.equal(getSession(session.id)?.baton, null);

  viewer.send({ type: 'kick', member_id: 2 });
  assert.equal((await viewer.control('error'))?.type === 'error', true);
  assert.equal(other.closed, null);

  viewer.send({ type: 'stop' });
  assert.equal((await viewer.control('error'))?.type === 'error', true);
  assert.ok(getSession(session.id));
});

test('owner kicks a viewer', async (t) => {
  const h = await harness(t);
  const session = createSession(OWNER_USER);
  const owner = await h.connect(session.id, 'owner', { owner: true });
  const viewer = await h.connect(session.id, 'guest');
  await viewer.control('welcome');
  await owner.control('joined');

  owner.send({ type: 'kick', member_id: 1 });
  assert.equal((await viewer.waitClose())?.code, CloseCode.kicked);
  const left = await owner.control('left');
  assert.equal(left?.type === 'left' && left.member_id, 1);
});

test('the baton is dropped when its holder disconnects', async (t) => {
  const h = await harness(t);
  const session = createSession(OWNER_USER);
  const owner = await h.connect(session.id, 'owner', { owner: true });
  const viewer = await h.connect(session.id, 'guest');
  await viewer.control('welcome');

  owner.send({ type: 'grant_control', member_id: 1 });
  await viewer.control('baton');
  // The owner is told too; drain it so the assertion below reads the drop.
  await owner.control('baton');
  assert.equal(getSession(session.id)?.baton, 1);

  viewer.socket.close();
  const dropped = await owner.control('baton');
  assert.equal(dropped?.type === 'baton' && dropped.holder, null);
});

test('owner stop ends the session for everyone', async (t) => {
  const h = await harness(t);
  const session = createSession(OWNER_USER);
  const owner = await h.connect(session.id, 'owner', { owner: true });
  const viewer = await h.connect(session.id, 'guest');
  await viewer.control('welcome');

  owner.send({ type: 'stop' });
  assert.equal((await viewer.waitClose())?.code, CloseCode.sessionClosed);
  assert.equal(getSession(session.id), undefined);
});

test('the session ends if the owner never comes back', async (t) => {
  const h = await harness(t);
  const session = createSession(OWNER_USER);
  const owner = await h.connect(session.id, 'owner', { owner: true });
  const viewer = await h.connect(session.id, 'guest');
  await viewer.control('welcome');

  owner.socket.close();
  // SHARE_OWNER_GRACE_SECONDS is 1 in the test environment. The code says the
  // owner dropped off rather than ended the share deliberately.
  assert.equal((await viewer.waitClose())?.code, CloseCode.ownerGone);
  assert.equal(getSession(session.id), undefined);
});

test('a viewer that joins mid-reconnect never takes the owner colour', async (t) => {
  const h = await harness(t);
  const session = createSession(OWNER_USER);
  const first = await h.connect(session.id, 'owner', { owner: true });
  await first.control('welcome');

  // Owner drops; the share survives its grace period, and someone joins in
  // the gap. Their colour must still be right once the owner is back.
  first.socket.close();
  const viewer = await h.connect(session.id, 'guest');
  const welcome = await viewer.control('welcome');
  const mine = welcome?.type === 'welcome' ? welcome.members.find((m) => m.id === 1) : null;
  assert.notEqual(mine?.color, 0);

  const second = await h.connect(session.id, 'owner2', { owner: true });
  await second.control('welcome');
  const live = getSession(session.id);
  const viewerColor = live?.viewers.get(1)?.color;
  assert.equal(viewerColor, mine?.color);
  assert.notEqual(viewerColor, live?.owner?.color);
});

test('an owner reconnect replaces the old socket and keeps the share alive', async (t) => {
  const h = await harness(t);
  const session = createSession(OWNER_USER);
  const first = await h.connect(session.id, 'owner', { owner: true });
  const viewer = await h.connect(session.id, 'guest');
  await viewer.control('welcome');

  const second = await h.connect(session.id, 'owner2', { owner: true });
  await second.control('welcome');
  assert.equal((await first.waitClose())?.code, CloseCode.protocol);
  assert.ok(getSession(session.id));

  const sent = second.sendFrame(FrameType.output, 0, 'still here');
  assert.deepEqual(await viewer.binary(), sent);
});

test('upgrades are refused without a valid token, share or ownership', async (t) => {
  const h = await harness(t);
  const session = createSession(OWNER_USER);

  assert.equal(await refusedStatus(h.port, `/v1/share/${session.id}/ws`, 'nobody'), 401);
  assert.equal(await refusedStatus(h.port, '/v1/share/shr_0000000000000000000000/ws', 'guest'), 404);
  assert.equal(await refusedStatus(h.port, '/v1/share/not-a-share-id/ws', 'guest'), 404);
  // A guest cannot claim to be the owner of somebody else's share.
  assert.equal(await refusedStatus(h.port, `/v1/share/${session.id}/ws?role=owner`, 'guest'), 403);
});

test('the viewer cap is enforced', async (t) => {
  const h = await harness(t);
  const session = createSession(OWNER_USER);
  await h.connect(session.id, 'owner', { owner: true });

  // SHARE_MAX_VIEWERS is 3 in the test environment.
  for (const token of ['guest', 'guest2', 'guest3']) {
    const viewer = await h.connect(session.id, token);
    await viewer.control('welcome');
  }
  assert.equal(await refusedStatus(h.port, `/v1/share/${session.id}/ws`, 'guest4'), 409);
});

test('every participant gets a distinct colour slot', async (t) => {
  const h = await harness(t);
  const session = createSession(OWNER_USER);
  await h.connect(session.id, 'owner', { owner: true });
  for (const token of ['guest', 'guest2', 'guest3']) {
    const viewer = await h.connect(session.id, token);
    await viewer.control('welcome');
  }

  const live = getSession(session.id);
  const colors = [live?.owner?.color, ...[...(live?.viewers.values() ?? [])].map((v) => v.color)];
  assert.equal(new Set(colors).size, colors.length);
  assert.equal(live?.owner?.color, 0);
});
