// Team-invitation bearer tokens.
//
// The raw token is a 256-bit cryptographically random string. It is handed to the
// invitee ONLY inside the invitation email; the database stores just its SHA-256
// digest. A database dump, a stray log line, or an over-broad admin query
// therefore never yields a usable invitation link.
//
// Why a hash rather than the token itself: the token is a password-equivalent
// credential. Storing it verbatim would turn every read path for the invitation
// row into a credential-disclosure risk, and would make a plaintext leak
// immediately actionable. Hashing at rest means the stored value cannot be
// replayed - an attacker who reads `team_invitation` still needs the pre-image.
//
// Why the comparison is constant-time: acceptance looks the invitation up BY its
// digest, then re-verifies the digest against the freshly computed one with
// `timingSafeEqual`. The lookup is on a unique index and therefore already
// non-oracle, but the explicit compare keeps the guarantee local to this module
// and independent of how the row was fetched.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

/** Bytes of entropy per token. 32 bytes = 256 bits. */
const TOKEN_BYTES = 32;

/** How long a freshly issued invitation stays acceptable. */
export const TEAM_INVITATION_TTL_DAYS = 7;

const TTL_MS = TEAM_INVITATION_TTL_DAYS * 24 * 60 * 60 * 1000;

export interface IssuedInvitationToken {
  /** The secret. Transmitted by email only; never persisted, never logged. */
  raw: string;
  /** SHA-256 hex digest - this is what `team_invitation.tokenHash` stores. */
  tokenHash: string;
}

export function hashInvitationToken(raw: string): string {
  return createHash("sha256").update(raw, "utf8").digest("hex");
}

/** Issues a new invitation token together with the digest to persist. */
export function issueInvitationToken(): IssuedInvitationToken {
  const raw = randomBytes(TOKEN_BYTES).toString("base64url");
  return { raw, tokenHash: hashInvitationToken(raw) };
}

/**
 * Constant-time digest comparison. Both sides are hex digests, so they are
 * compared as bytes of equal length; `timingSafeEqual` throws on a length
 * mismatch, which is why the lengths are checked first.
 */
export function tokenHashMatches(raw: string, expectedHash: string): boolean {
  const actual = Buffer.from(hashInvitationToken(raw), "hex");
  const expected = Buffer.from(expectedHash, "hex");
  if (actual.length !== expected.length) return false;
  return timingSafeEqual(actual, expected);
}

/** Absolute expiry instant for a token issued now. */
export function invitationExpiry(now: Date = new Date()): Date {
  return new Date(now.getTime() + TTL_MS);
}

/** True once `expiresAt` is in the past. Evaluated server-side only. */
export function isInvitationExpired(expiresAt: Date, now: Date = new Date()): boolean {
  return expiresAt.getTime() <= now.getTime();
}

/**
 * App page that hosts the accept flow. Built against `BETTER_AUTH_URL` exactly
 * like the password-reset link, so the emailed link points at the app UI and not
 * at a provider callback route.
 */
export function buildInvitationUrl(raw: string): string {
  const path = `/team/invitations/accept?token=${encodeURIComponent(raw)}`;
  const origin = process.env.BETTER_AUTH_URL;
  return origin ? `${origin}${path}` : path;
}

/** Validates the shape of an inbound token before it is hashed or looked up. */
export function isWellFormedToken(value: unknown): value is string {
  return typeof value === "string" && value.length >= 32 && value.length <= 128;
}
