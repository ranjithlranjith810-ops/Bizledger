// Team-invitation acceptance (the "join" half of the invite lifecycle).
//
// An invitation is a bearer credential: whoever presents an unexpired,
// unrevoked, unconsumed token AND is signed in as the invited address becomes an
// ACTIVE member of the invitation's business, with the role and permissions that
// were fixed (and ceiling-checked) when the invitation was issued.
//
// Security properties enforced here:
//   * HASH AT REST - the row is fetched by SHA-256 digest of the presented token;
//     the raw token is never persisted or logged.
//   * SINGLE USE   - consumption is a conditional `updateMany` on
//     `consumedAt: null`, so two concurrent submissions cannot both succeed.
//   * BOUND TO ONE IDENTITY - the signed-in account's email must equal the
//     invited address. A valid token in the wrong inbox grants nothing.
//   * BOUND TO ONE BUSINESS - the membership is written for
//     `invitation.businessId` and nothing else, so a token can never be aimed at
//     a tenant the caller did not receive it for.
//   * NO CLIENT-SUPPLIED GRANT - the role and permissions come from the
//     invitation row. Nothing in the request body can widen them.
//
// The two pending-seat representations are unified here: an invitation issued to
// someone who ALREADY had an account also holds an INVITED BusinessMember (the
// INVITED -> ACTIVE flip), while an invitation issued to a brand-new address
// holds the seat on the invitation alone and the membership is created ACTIVE.
// Acceptance is idempotent only in the sense that a second attempt is REJECTED,
// never silently re-applied.

import "server-only";

import { prisma } from "@/lib/prisma";
import { requireUser } from "@/lib/business/tenant";
import { ForbiddenError } from "@/lib/business/business-service";
import { ConflictError, GoneError, ResourceNotFoundError } from "@/lib/business/api-error";
import { assertCreateAllowed } from "@/lib/billing/entitlements-server";
import {
  hashInvitationToken,
  isInvitationExpired,
  isWellFormedToken,
  tokenHashMatches,
} from "@/lib/team/invitation-token";
import { ROLE_LABELS, toTeamMemberJson } from "@/lib/team/team-service";
import { recordTeamInvitationAcceptedEvent } from "@/lib/team/team-audit-service";
import { roleDefaultPermissions } from "@/lib/authz/authz-core";
import type { Prisma } from "@/generated/prisma/client";

const MEMBER_INCLUDE = {
  user: { select: { id: true, name: true, email: true, image: true } },
} as const;

function normalizeEmail(value: string): string {
  return value.trim().toLowerCase();
}

/**
 * Resolve an invitation from a raw bearer token. Unknown and malformed tokens are
 * both reported identically so the endpoint is not a token oracle.
 */
async function loadInvitation(rawToken: unknown) {
  if (!isWellFormedToken(rawToken)) {
    throw new ResourceNotFoundError("Invitation not found");
  }
  const token = rawToken;
  const invitation = await prisma.teamInvitation.findUnique({
    where: { tokenHash: hashInvitationToken(token) },
    include: {
      business: { select: { id: true, name: true, status: true } },
      invitedBy: { select: { id: true, name: true } },
    },
  });
  if (!invitation) throw new ResourceNotFoundError("Invitation not found");
  // Constant-time re-verification of the digest actually stored on the row.
  if (!tokenHashMatches(token, invitation.tokenHash)) {
    throw new ResourceNotFoundError("Invitation not found");
  }
  return invitation;
}

/** Reject a token that can no longer become valid. 410, never 404. */
function assertUsable(
  invitation: { revokedAt: Date | null; consumedAt: Date | null; expiresAt: Date },
  now: Date = new Date(),
): void {
  if (invitation.revokedAt) throw new GoneError("This invitation has been revoked");
  if (invitation.consumedAt) throw new GoneError("This invitation has already been accepted");
  if (isInvitationExpired(invitation.expiresAt, now)) {
    throw new GoneError("This invitation has expired");
  }
}

/** The token only speaks for the address it was mailed to. */
function assertInvitedAddress(invitation: { email: string }, userEmail: string): void {
  if (normalizeEmail(invitation.email) !== normalizeEmail(userEmail)) {
    throw new ForbiddenError("This invitation was sent to a different email address");
  }
}

/**
 * GET /api/team/invite/accept — read-only preview of an invitation.
 *
 * It never consumes the token and never writes. It is authenticated, and the
 * caller must be the invited address, so it discloses nothing to an anonymous or
 * unrelated visitor.
 */
export async function getInvitationPreview(rawToken: unknown) {
  const { user } = await requireUser();
  const invitation = await loadInvitation(rawToken);
  assertInvitedAddress(invitation, user.email);
  assertUsable(invitation);

  return {
    email: invitation.email,
    businessName: invitation.business.name,
    inviterName: invitation.invitedBy.name,
    role: ROLE_LABELS[invitation.role],
    expiresAt: invitation.expiresAt.toISOString(),
    status: "PENDING" as const,
  };
}

/**
 * POST /api/team/invite/accept — the one canonical acceptance transition.
 *
 * Consumption and membership write happen in ONE transaction, and consumption is
 * conditional, so a double submit or a revoke racing an accept can never produce
 * two ACTIVE seats or a consumed-but-unactivated token.
 */
export async function acceptTeamInvitation(rawToken: unknown) {
  const { user } = await requireUser();
  const invitation = await loadInvitation(rawToken);
  assertInvitedAddress(invitation, user.email);
  assertUsable(invitation);

  if (invitation.business.status !== "ACTIVE") {
    throw new ForbiddenError("This business is not accepting new members");
  }

  const now = new Date();
  // Which of the two pending-seat representations this acceptance resolved. Read
  // INSIDE the transaction so the audit event cannot disagree with the write it
  // describes.
  let flippedExistingSeat = false;
  // The stored grant is copied through UNCHANGED. It was produced and
  // ceiling-checked by the server at invite time, so re-running the override
  // validator here would add nothing - and would in fact reject a legitimate
  // row: `roleDefaultPermissions` builds every module map from a shared
  // all-false action superset (so an `invoices` map carries `export: false`),
  // while the override allowlist is per-module. Acceptance therefore never
  // re-derives the grant, it only ever copies the one the inviter was allowed
  // to create.
  const permissions = (invitation.permissions ??
    roleDefaultPermissions(invitation.role)) as Prisma.InputJsonValue;

  const member = await prisma.$transaction(
    async (tx) => {
      // Conditional consume: the WHERE clause carries the single-use guarantee.
      // A concurrent second submission, or a revoke that landed first, matches
      // zero rows and is rejected.
      const consumed = await tx.teamInvitation.updateMany({
        where: { id: invitation.id, consumedAt: null, revokedAt: null },
        data: { consumedAt: now, acceptedByUserId: user.id },
      });
      if (consumed.count !== 1) {
        throw new GoneError("This invitation is no longer valid");
      }

      const existing = await tx.businessMember.findUnique({
        where: {
          userId_businessId: { userId: user.id, businessId: invitation.businessId },
        },
        include: MEMBER_INCLUDE,
      });

      // The two pending-seat representations converge on one variable so the audit
      // write below is emitted on BOTH paths exactly once.
      let member: Prisma.BusinessMemberGetPayload<{ include: typeof MEMBER_INCLUDE }>;

      if (!existing) {
        // No seat row existed (the invitee registered AFTER the invitation was
        // issued, which is exactly the pre-account case). This write is what
        // adds a seat, so the plan ceiling is enforced here rather than trusting
        // a check that ran when no membership existed yet.
        await assertCreateAllowed(tx, invitation.businessId, "teamMembers");
        member = await tx.businessMember.create({
          data: {
            userId: user.id,
            businessId: invitation.businessId,
            role: invitation.role,
            status: "ACTIVE",
            designation: invitation.designation,
            phone: invitation.phone,
            permissions,
          },
          include: MEMBER_INCLUDE,
        });
      } else {
        if (existing.status === "ACTIVE") {
          throw new ConflictError("You are already a member of this business");
        }
        if (existing.status === "SUSPENDED") {
          throw new ForbiddenError("Your access to this business is suspended");
        }

        flippedExistingSeat = true;

        // INVITED -> ACTIVE. Role and permissions are deliberately NOT re-read from
        // the request: they are already on the membership from invite time.
        member = await tx.businessMember.update({
          where: { id: existing.id },
          data: { status: "ACTIVE" },
          include: MEMBER_INCLUDE,
        });
      }

      // TEAM_INVITATION_ACCEPTED, inside the SAME transaction as the conditional
      // consume and the membership write — so a committed seat always has its audit
      // row, and a rollback (replay, revoke race, seat ceiling) leaves neither.
      // Tenant comes from the persisted invitation row and the actor from the
      // server session (`user.id`), neither from the request. The raw token is
      // deliberately not passed: only ids, the granted role and a boolean.
      await recordTeamInvitationAcceptedEvent(
        {
          invitation,
          acceptingUserId: user.id,
          memberId: member.id,
          flippedExistingSeat,
        },
        tx,
      );

      return member;
    },
    { timeout: 30001, maxWait: 30000 },
  );

  return toTeamMemberJson(member);
}
