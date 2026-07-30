import { verifyToken } from '@clerk/backend';
import { config } from '../config.js';

/**
 * Verify a Clerk session JWT (sent by the browser during the device-link
 * flow) and return the Clerk user id, or null if invalid. Always null when no
 * Clerk secret is configured — Clerk is optional for self-hosted deployments.
 */
export async function verifyClerkToken(token: string): Promise<string | null> {
  if (!config.clerkEnabled) return null;
  try {
    const payload = await verifyToken(token, {
      secretKey: config.clerkSecretKey,
      authorizedParties: config.allowedOrigins,
    });
    return payload.sub ?? null;
  } catch {
    return null;
  }
}
