/**
 * Wire format for terminal sharing.
 *
 * One socket carries two channels:
 *
 * - **Binary frames** hold everything the relay must not read: terminal
 *   output, terminal size, guest keystrokes. The payload is AES-256-GCM
 *   ciphertext sealed by the owner's app under a key that never leaves the
 *   fragment of a share link, so it never reaches this server. The relay
 *   routes on the 24-byte header alone.
 * - **JSON text frames** hold the control plane: presence, the typing baton,
 *   kicks. The relay is a participant there, so those are cleartext.
 */

export const PROTOCOL_VERSION = 1;

/**
 * ```
 * 0        protocol version
 * 1        frame type
 * 2..3     sender member id (uint16 BE)
 * 4..11    sender sequence number (uint64 BE)
 * 12..23   AES-GCM iv (12 bytes)
 * 24..     ciphertext || auth tag
 * ```
 *
 * Senders stamp their own member id and the relay drops any frame whose id
 * doesn't match the connection it arrived on, so a viewer cannot forge output
 * as the owner. Both ends bind bytes 0..11 plus the share id into the GCM AAD,
 * which pins every frame to one session, sender, type and position — a frame
 * replayed anywhere else fails to open.
 */
export const BINARY_HEADER_BYTES = 24;

export const FrameType = {
  /** Terminal output, owner -> every viewer. */
  output: 1,
  /** Owner's cols x rows, owner -> every viewer. Encrypted like the rest: the
   *  relay has no business knowing how big anyone's terminal is. */
  size: 2,
  /** Keystrokes, baton-holding viewer -> owner. */
  input: 3,
} as const;

export type FrameTypeValue = (typeof FrameType)[keyof typeof FrameType];

const FRAME_TYPES = new Set<number>(Object.values(FrameType));

export interface FrameHeader {
  version: number;
  type: FrameTypeValue;
  memberId: number;
  seq: bigint;
}

/** Parses a binary frame header, returning null for anything malformed. */
export function parseFrameHeader(data: Buffer): FrameHeader | null {
  if (data.length <= BINARY_HEADER_BYTES) return null;
  const version = data.readUInt8(0);
  const type = data.readUInt8(1);
  if (version !== PROTOCOL_VERSION || !FRAME_TYPES.has(type)) return null;
  return {
    version,
    type: type as FrameTypeValue,
    memberId: data.readUInt16BE(2),
    seq: data.readBigUInt64BE(4),
  };
}

/** A participant as everyone else sees them. Never includes the socket. */
export interface MemberInfo {
  id: number;
  role: 'owner' | 'viewer';
  /** Device name the member chose when pairing. Server-sourced, not claimed
   *  by the client, so it cannot be spoofed to impersonate a teammate. */
  name: string;
  /** First 8 hex of sha256(user id): stable per person, reveals nothing.
   *  Two members with the same ref are the same account on two devices. */
  user_ref: string;
  /** Palette slot, 0-8. The client maps it to its own theme colours so a
   *  member keeps one colour across the viewer list, toasts and cursor. The
   *  owner always holds slot 0. */
  color: number;
}

/** Control messages the relay sends. */
export type ServerControl =
  | {
      type: 'welcome';
      member_id: number;
      role: 'owner' | 'viewer';
      members: MemberInfo[];
      baton: number | null;
      max_viewers: number;
      expires_at: string;
    }
  | { type: 'joined'; member: MemberInfo }
  | { type: 'left'; member_id: number }
  | { type: 'baton'; holder: number | null }
  | { type: 'control_requested'; member_id: number }
  | { type: 'typing'; member_id: number }
  | { type: 'error'; error: string }
  | { type: 'closed'; reason: string };

/** Control messages a client may send. */
export type ClientControl =
  | { type: 'request_control' }
  | { type: 'grant_control'; member_id: number }
  | { type: 'revoke_control' }
  | { type: 'kick'; member_id: number }
  | { type: 'typing' }
  | { type: 'stop' };

/** Close codes. 4000+ is the application-defined range. */
export const CloseCode = {
  normal: 1000,
  /** Owner ended the share, or the session hit its TTL. */
  sessionClosed: 4000,
  /** Owner kicked this viewer. */
  kicked: 4001,
  /** Session is full. */
  full: 4002,
  /** Viewer fell too far behind to keep up. */
  tooSlow: 4003,
  /** Protocol violation: bad frame, forged member id, flood. */
  protocol: 4004,
  /** Owner never came back within the reconnect grace period. */
  ownerGone: 4005,
} as const;
