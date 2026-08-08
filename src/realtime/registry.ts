/**
 * Live terminal shares, held entirely in memory.
 *
 * Nothing here is persisted. There is no table, no log line carrying a share
 * id, and no copy of a frame after it has been forwarded — a share exists
 * only as long as this process keeps it in a Map, and a restart ends every
 * one of them. That is deliberate: the relay's whole job is to forward
 * ciphertext it cannot read and then forget it.
 *
 * Single-instance only, like the rate limiter. Two API replicas would each
 * hold their own shares, so a viewer could land on the replica that doesn't
 * know the session; horizontal scaling needs sticky routing on the share id.
 */

import type { WebSocket } from 'ws';
import { createHash, randomBytes } from 'node:crypto';
import { config } from '../config.js';
import {
  CloseCode,
  type MemberInfo,
  type ServerControl,
} from './protocol.js';

export const SHARE_ID_RE = /^shr_[A-Za-z0-9_-]{22}$/;

/** Palette slots a client maps to its own theme colours. One per participant
 *  at full capacity: the owner plus the default eight viewers. */
const COLOR_SLOTS = 9;

/** The owner is always member 0, so viewer ids start at 1. */
const OWNER_MEMBER_ID = 0;

/** Slot 0 belongs to the owner, attached or not. */
const OWNER_COLOR = 0;

export interface Member extends MemberInfo {
  socket: WebSocket;
  userId: string;
  deviceId: string;
}

export interface ShareSession {
  id: string;
  ownerUserId: string;
  createdAt: number;
  expiresAt: number;
  owner: Member | null;
  /** Viewers only; the owner is tracked separately because it is the hub. */
  viewers: Map<number, Member>;
  /** Viewer allowed to type right now, or null while the owner has the keyboard. */
  baton: number | null;
  nextMemberId: number;
  expiryTimer: NodeJS.Timeout;
  /** Runs while the owner is disconnected; firing ends the session. */
  graceTimer: NodeJS.Timeout | null;
  /** Sliding one-second budget for owner output, in bytes. */
  outputWindowStart: number;
  outputWindowBytes: number;
}

const sessions = new Map<string, ShareSession>();

/** Stable, non-reversible handle for an account. Same person, same ref. */
export function userRef(userId: string): string {
  return createHash('sha256').update(userId).digest('hex').slice(0, 8);
}

function send(member: Member, message: ServerControl): void {
  if (member.socket.readyState !== member.socket.OPEN) return;
  member.socket.send(JSON.stringify(message));
}

/** Everyone currently attached, owner first. */
export function participants(session: ShareSession): Member[] {
  return session.owner ? [session.owner, ...session.viewers.values()] : [...session.viewers.values()];
}

export function memberList(session: ShareSession): MemberInfo[] {
  return participants(session).map(({ id, role, name, user_ref, color }) => ({
    id,
    role,
    name,
    user_ref,
    color,
  }));
}

export function broadcast(session: ShareSession, message: ServerControl, exceptId?: number): void {
  for (const member of participants(session)) {
    if (member.id !== exceptId) send(member, message);
  }
}

export { send as sendControl };

/**
 * Picks a palette slot. Preference is derived from the account so a teammate
 * keeps the same colour across sessions, but a slot already taken in this
 * session falls through to the next free one — two people never share a
 * colour while both are watching.
 *
 * The owner's slot is reserved whether or not they are currently attached. A
 * viewer that joined during a reconnect would otherwise be handed it and have
 * it taken away when the owner came back, leaving everyone else's member list
 * pointing at a colour that had already changed.
 */
function pickColor(session: ShareSession, ref: string): number {
  const taken = new Set([OWNER_COLOR, ...participants(session).map((m) => m.color)]);
  const preferred = Number.parseInt(ref.slice(0, 4), 16) % COLOR_SLOTS;
  for (let i = 0; i < COLOR_SLOTS; i += 1) {
    const slot = (preferred + i) % COLOR_SLOTS;
    if (!taken.has(slot)) return slot;
  }
  return preferred;
}

export function listSessionsForUser(userId: string): ShareSession[] {
  return [...sessions.values()].filter((session) => session.ownerUserId === userId);
}

export function countSessionsForUser(userId: string): number {
  return listSessionsForUser(userId).length;
}

export function createSession(ownerUserId: string): ShareSession {
  const id = `shr_${randomBytes(16).toString('base64url')}`;
  const now = Date.now();
  const session: ShareSession = {
    id,
    ownerUserId,
    createdAt: now,
    expiresAt: now + config.shareTtlSeconds * 1000,
    owner: null,
    viewers: new Map(),
    baton: null,
    nextMemberId: OWNER_MEMBER_ID + 1,
    expiryTimer: setTimeout(() => closeSession(id, 'expired'), config.shareTtlSeconds * 1000),
    graceTimer: null,
    outputWindowStart: now,
    outputWindowBytes: 0,
  };
  session.expiryTimer.unref?.();
  sessions.set(id, session);
  return session;
}

export function getSession(id: string): ShareSession | undefined {
  return sessions.get(id);
}

/**
 * Ends a share and disconnects everyone still on it. An owner that never came
 * back gets its own close code, so a viewer can tell "they dropped off" from
 * "they ended it" without reading the reason string.
 */
export function closeSession(id: string, reason: string): void {
  const session = sessions.get(id);
  if (!session) return;
  sessions.delete(id);
  clearTimeout(session.expiryTimer);
  if (session.graceTimer) clearTimeout(session.graceTimer);

  const code = reason === 'owner_gone' ? CloseCode.ownerGone : CloseCode.sessionClosed;
  for (const member of participants(session)) {
    send(member, { type: 'closed', reason });
    member.socket.close(code, reason);
  }
  session.viewers.clear();
  session.owner = null;
}

/**
 * Attaches an owner connection. The newest owner connection wins: reconnecting
 * after a dropout replaces the stale socket instead of racing it.
 */
export function attachOwner(
  session: ShareSession,
  socket: WebSocket,
  { userId, deviceId, name }: { userId: string; deviceId: string; name: string },
): Member {
  const previous = session.owner;
  session.owner = null;
  if (previous) previous.socket.close(CloseCode.protocol, 'replaced');

  if (session.graceTimer) {
    clearTimeout(session.graceTimer);
    session.graceTimer = null;
  }

  const ref = userRef(userId);
  const owner: Member = {
    id: OWNER_MEMBER_ID,
    role: 'owner',
    name,
    user_ref: ref,
    color: OWNER_COLOR,
    socket,
    userId,
    deviceId,
  };
  session.owner = owner;
  return owner;
}

export function addViewer(
  session: ShareSession,
  socket: WebSocket,
  { userId, deviceId, name }: { userId: string; deviceId: string; name: string },
): Member | null {
  if (session.viewers.size >= config.shareMaxViewers) return null;

  const ref = userRef(userId);
  const viewer: Member = {
    id: session.nextMemberId,
    role: 'viewer',
    name,
    user_ref: ref,
    color: pickColor(session, ref),
    socket,
    userId,
    deviceId,
  };
  session.nextMemberId += 1;
  session.viewers.set(viewer.id, viewer);
  return viewer;
}

/**
 * Detaches a connection. An owner leaving starts the reconnect grace period
 * rather than ending the share outright; a viewer leaving drops the baton if
 * they were holding it, so control never gets stranded on a closed socket.
 */
export function removeMember(session: ShareSession, member: Member): void {
  if (member.role === 'owner') {
    // A stale socket that lost the race to a reconnect must not start a grace
    // timer against the connection that replaced it.
    if (session.owner !== member) return;
    session.owner = null;
    session.graceTimer = setTimeout(
      () => closeSession(session.id, 'owner_gone'),
      config.shareOwnerGraceSeconds * 1000,
    );
    session.graceTimer.unref?.();
    broadcast(session, { type: 'left', member_id: member.id });
    return;
  }

  if (!session.viewers.delete(member.id)) return;
  if (session.baton === member.id) setBaton(session, null);
  broadcast(session, { type: 'left', member_id: member.id });
}

export function setBaton(session: ShareSession, holder: number | null): void {
  if (holder !== null && !session.viewers.has(holder)) return;
  if (session.baton === holder) return;
  session.baton = holder;
  broadcast(session, { type: 'baton', holder });
}

/**
 * Charges owner output against a one-second budget. Returns false once a
 * session is emitting faster than the relay is willing to fan out.
 */
export function chargeOutput(session: ShareSession, bytes: number): boolean {
  const now = Date.now();
  if (now - session.outputWindowStart >= 1000) {
    session.outputWindowStart = now;
    session.outputWindowBytes = 0;
  }
  session.outputWindowBytes += bytes;
  return session.outputWindowBytes <= config.shareMaxOutputBytesPerSecond;
}

/**
 * Forwards an encrypted frame verbatim. A viewer whose socket has backed up
 * past the buffer ceiling is dropped instead of being allowed to hold the
 * session's memory hostage.
 */
export function forwardFrame(session: ShareSession, frame: Buffer, to: Member[]): void {
  for (const member of to) {
    if (member.socket.readyState !== member.socket.OPEN) continue;
    if (member.socket.bufferedAmount > config.shareMaxBufferedBytes) {
      member.socket.close(CloseCode.tooSlow, 'too_slow');
      continue;
    }
    member.socket.send(frame, { binary: true });
  }
}

/** Test hook: drops all state and clears the timers behind it. */
export function resetSessions(): void {
  for (const id of [...sessions.keys()]) closeSession(id, 'shutdown');
}

export function sessionCount(): number {
  return sessions.size;
}
