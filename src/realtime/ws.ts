/**
 * The share relay's socket layer: authenticate the upgrade, then shuttle
 * frames between one owner and its viewers.
 *
 * The relay is deliberately incurious. Binary frames are forwarded byte for
 * byte — it checks who may send a given type and how big it is, never what it
 * says. Only the control plane (presence, baton, kicks) is cleartext, because
 * the relay has to take part in it.
 */

import { WebSocketServer, type WebSocket } from 'ws';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { config } from '../config.js';
import { authenticateDeviceToken, bearerToken, type AuthContext } from '../auth/middleware.js';
import { SlidingWindow, resolveClientIp } from '../lib/ratelimit.js';
import {
  BINARY_HEADER_BYTES,
  CloseCode,
  FrameType,
  parseFrameHeader,
  type ClientControl,
} from './protocol.js';
import {
  addViewer,
  attachOwner,
  broadcast,
  chargeOutput,
  closeSession,
  forwardFrame,
  getSession,
  memberList,
  removeMember,
  SHARE_ID_RE,
  sendControl,
  setBaton,
  type Member,
  type ShareSession,
} from './registry.js';

const WS_PATH_RE = /^\/v1\/share\/([^/]+)\/ws$/;

/** Upgrades are cheap to attempt and expensive to serve, so they get their own
 *  budget on top of the HTTP limiter, per client address. */
const UPGRADES_PER_IP = 30;
const UPGRADE_WINDOW_SECONDS = 300;

/** Typing pings are cosmetic; one every 500ms per member is plenty. */
const TYPING_INTERVAL_MS = 500;

/** Keystroke frames a viewer may send per second before it looks like a flood. */
const INPUT_FRAMES_PER_SECOND = 100;

const KEEPALIVE_MS = 30_000;

type UpgradeListener = (req: IncomingMessage, socket: Duplex, head: Buffer) => void;

/** Injectable so the relay's own tests need no database. */
export type Authenticator = (token: string) => Promise<AuthContext | null>;

/** Structural, so it fits whichever server @hono/node-server hands back. */
interface UpgradableServer {
  on(event: 'upgrade', listener: UpgradeListener): unknown;
  off(event: 'upgrade', listener: UpgradeListener): unknown;
}

interface Connection {
  session: ShareSession;
  member: Member;
  alive: boolean;
  lastTypingAt: number;
  inputWindowStart: number;
  inputFrames: number;
}

const connections = new WeakMap<WebSocket, Connection>();

function refuse(socket: Duplex, status: number, message: string): void {
  socket.write(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\n\r\n`);
  socket.destroy();
}

/**
 * Binds the relay to the HTTP server. Kept off the Hono app on purpose: the
 * upgrade needs the raw socket, and doing the token lookup here means an
 * unauthenticated upgrade is refused before any share state is touched.
 */
export function attachShareRelay(
  server: UpgradableServer,
  { authenticate = authenticateDeviceToken }: { authenticate?: Authenticator } = {},
): () => void {
  const wss = new WebSocketServer({ noServer: true, maxPayload: config.shareMaxFrameBytes });
  const upgradeWindow = new SlidingWindow(UPGRADES_PER_IP, UPGRADE_WINDOW_SECONDS);

  const onUpgrade: UpgradeListener = (req, socket, head) => {
    void handleUpgrade(wss, req, socket, head, { authenticate, upgradeWindow });
  };
  server.on('upgrade', onUpgrade);

  // Drop connections that stop answering pings, so a laptop that vanished off
  // the network doesn't sit in a viewer list forever.
  const keepalive = setInterval(() => {
    for (const socket of wss.clients) {
      const conn = connections.get(socket);
      if (!conn) continue;
      if (!conn.alive) {
        socket.terminate();
        continue;
      }
      conn.alive = false;
      socket.ping();
    }
  }, KEEPALIVE_MS);
  keepalive.unref?.();

  return () => {
    clearInterval(keepalive);
    server.off('upgrade', onUpgrade);
    for (const socket of wss.clients) socket.terminate();
    wss.close();
  };
}

async function handleUpgrade(
  wss: WebSocketServer,
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  { authenticate, upgradeWindow }: { authenticate: Authenticator; upgradeWindow: SlidingWindow },
): Promise<void> {
  socket.on('error', () => socket.destroy());

  if (!config.shareEnabled) return refuse(socket, 404, 'Not Found');

  const url = new URL(req.url ?? '/', 'http://localhost');
  const shareId = WS_PATH_RE.exec(url.pathname)?.[1];
  if (!shareId || !SHARE_ID_RE.test(shareId)) return refuse(socket, 404, 'Not Found');

  const ip = resolveClientIp((name) => headerValue(req, name), req.socket.remoteAddress);
  if (!upgradeWindow.allow(ip)) return refuse(socket, 429, 'Too Many Requests');

  let auth: AuthContext | null = null;
  try {
    auth = await authenticate(bearerToken(headerValue(req, 'authorization')));
  } catch (err) {
    console.error('share upgrade auth failed:', (err as Error).message);
    return refuse(socket, 500, 'Internal Server Error');
  }
  if (!auth) return refuse(socket, 401, 'Unauthorized');

  // Looking the session up after the await keeps a share that ended mid-auth
  // from being resurrected.
  const session = getSession(shareId);
  if (!session) return refuse(socket, 404, 'Not Found');

  const wantsOwner = url.searchParams.get('role') === 'owner';
  if (wantsOwner && session.ownerUserId !== auth.userId) return refuse(socket, 403, 'Forbidden');
  if (!wantsOwner && session.viewers.size >= config.shareMaxViewers) {
    return refuse(socket, 409, 'Conflict');
  }

  const authenticated = auth;
  wss.handleUpgrade(req, socket, head, (ws) => {
    wss.emit('connection', ws, req);
    admit(ws, session, authenticated, wantsOwner);
  });
}

function headerValue(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

function admit(
  socket: WebSocket,
  session: ShareSession,
  auth: AuthContext,
  asOwner: boolean,
): void {
  const identity = {
    userId: auth.userId,
    deviceId: auth.deviceId,
    name: auth.deviceName,
  };
  const member = asOwner ? attachOwner(session, socket, identity) : addViewer(session, socket, identity);
  if (!member) {
    socket.close(CloseCode.full, 'full');
    return;
  }

  const conn: Connection = {
    session,
    member,
    alive: true,
    lastTypingAt: 0,
    inputWindowStart: Date.now(),
    inputFrames: 0,
  };
  connections.set(socket, conn);

  sendControl(member, {
    type: 'welcome',
    member_id: member.id,
    role: member.role,
    members: memberList(session),
    baton: session.baton,
    max_viewers: config.shareMaxViewers,
    expires_at: new Date(session.expiresAt).toISOString(),
  });
  broadcast(
    session,
    {
      type: 'joined',
      member: {
        id: member.id,
        role: member.role,
        name: member.name,
        user_ref: member.user_ref,
        color: member.color,
      },
    },
    member.id,
  );

  socket.on('pong', () => {
    conn.alive = true;
  });
  socket.on('message', (data, isBinary) => {
    const buf = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer);
    if (isBinary) onFrame(socket, conn, buf);
    else onControl(socket, conn, buf);
  });
  socket.on('error', () => socket.terminate());
  socket.on('close', () => {
    if (connections.get(socket) !== conn) return;
    connections.delete(socket);
    removeMember(session, member);
  });
}

/** Routes one encrypted frame. Nothing past the header is examined. */
function onFrame(socket: WebSocket, conn: Connection, data: Buffer): void {
  const { session, member } = conn;
  if (data.length > config.shareMaxFrameBytes) {
    socket.close(CloseCode.protocol, 'frame_too_large');
    return;
  }

  const header = parseFrameHeader(data);
  if (!header) {
    socket.close(CloseCode.protocol, 'bad_frame');
    return;
  }
  // Senders stamp their own id, so a forged one means either a bug or an
  // attempt to pass a frame off as somebody else's.
  if (header.memberId !== member.id) {
    socket.close(CloseCode.protocol, 'member_mismatch');
    return;
  }

  if (header.type === FrameType.output || header.type === FrameType.size) {
    if (member.role !== 'owner') {
      socket.close(CloseCode.protocol, 'not_owner');
      return;
    }
    if (!chargeOutput(session, data.length - BINARY_HEADER_BYTES)) {
      closeSession(session.id, 'output_flood');
      return;
    }
    forwardFrame(session, data, [...session.viewers.values()]);
    return;
  }

  // Keystrokes: only from the viewer currently holding the baton, and only to
  // the owner, whose app is what actually writes to the terminal.
  if (session.baton !== member.id) return;
  if (!chargeInput(conn)) {
    socket.close(CloseCode.protocol, 'input_flood');
    return;
  }
  if (session.owner) forwardFrame(session, data, [session.owner]);
}

function chargeInput(conn: Connection): boolean {
  const now = Date.now();
  if (now - conn.inputWindowStart >= 1000) {
    conn.inputWindowStart = now;
    conn.inputFrames = 0;
  }
  conn.inputFrames += 1;
  return conn.inputFrames <= INPUT_FRAMES_PER_SECOND;
}

function onControl(socket: WebSocket, conn: Connection, data: Buffer): void {
  const { session, member } = conn;
  let message: ClientControl;
  try {
    message = JSON.parse(data.toString('utf8')) as ClientControl;
  } catch {
    socket.close(CloseCode.protocol, 'bad_control');
    return;
  }
  if (!message || typeof message.type !== 'string') {
    socket.close(CloseCode.protocol, 'bad_control');
    return;
  }

  const isOwner = member.role === 'owner';

  switch (message.type) {
    case 'request_control': {
      if (isOwner || !session.owner) return;
      sendControl(session.owner, { type: 'control_requested', member_id: member.id });
      return;
    }
    case 'grant_control': {
      if (!isOwner) return void sendControl(member, { type: 'error', error: 'forbidden' });
      if (typeof message.member_id !== 'number') return;
      setBaton(session, message.member_id);
      return;
    }
    case 'revoke_control': {
      if (!isOwner) {
        // A viewer handing control back is giving up something it holds, not
        // taking something it doesn't — always allowed.
        if (session.baton === member.id) setBaton(session, null);
        return;
      }
      setBaton(session, null);
      return;
    }
    case 'kick': {
      if (!isOwner) return void sendControl(member, { type: 'error', error: 'forbidden' });
      const target = session.viewers.get(message.member_id);
      if (target) target.socket.close(CloseCode.kicked, 'kicked');
      return;
    }
    case 'typing': {
      const now = Date.now();
      if (now - conn.lastTypingAt < TYPING_INTERVAL_MS) return;
      conn.lastTypingAt = now;
      broadcast(session, { type: 'typing', member_id: member.id }, member.id);
      return;
    }
    case 'stop': {
      if (!isOwner) return void sendControl(member, { type: 'error', error: 'forbidden' });
      closeSession(session.id, 'stopped');
      return;
    }
    default:
      sendControl(member, { type: 'error', error: 'unknown_message' });
  }
}
