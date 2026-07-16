import { createHash, randomBytes } from 'node:crypto';

export function b64url(buf: Buffer): string {
  return buf.toString('base64url');
}

export function sha256(input: string | Buffer): Buffer {
  return createHash('sha256').update(input).digest();
}

/** 32 random bytes, base64url — used for device tokens and auth codes. */
export function randomToken(prefix: string): string {
  return `${prefix}_${b64url(randomBytes(32))}`;
}

/** Decode standard base64, returning null on garbage or wrong length. */
export function decodeBase64(
  value: unknown,
  { minBytes, maxBytes }: { minBytes: number; maxBytes: number },
): Buffer | null {
  if (typeof value !== 'string' || value.length > maxBytes * 2) return null;
  let buf: Buffer;
  try {
    buf = Buffer.from(value, 'base64');
  } catch {
    return null;
  }
  if (buf.length < minBytes || buf.length > maxBytes) return null;
  return buf;
}
