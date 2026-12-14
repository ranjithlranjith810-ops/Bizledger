// Server-side Team service layer (multi-tenant).
//
// The Team module REUSES BusinessMember (roles OWNER/ADMIN/MANAGER/STAFF) —
// there is deliberately NO duplicate TeamMember table. A membership is
// business-scoped and tenant-isolated exactly like every other Phase 2-3E
// module: every operation resolves the authenticated user's own membership in
// the requested `businessId` before touching data.
//
// Role display mapping to the frontend TeamRole labels
// (src/types: 'Owner' | 'Manager' | 'Accountant' | 'Staff'): the UI calls the
// DB ADMIN tier "Accountant". Wire format accepts/returns the CANONICAL DB role
// values; the DTO maps to the display labels for the (not-yet-wired) frontend.
//
// Owner protection: the LAST active owner of a business can never be removed —
// "remove/suspend/change sole owner" is rejected. Ownership TRANSFER is out of
// scope for Phase 3F (documented for 3G).
//
// Email invite delivery goes through the shared Resend abstraction
// (src/lib/auth/mail.ts) with a 256-bit single-use token hashed at rest
// (src/lib/team/invitation-token.ts). A brand-new email NO LONGER gets a
// placeholder `User`: the placeholder permanently consumed the unique
// `user.email`, which made Better Auth sign-up fail forever
// (USER_ALREADY_EXISTS) for exactly the people an invitation is meant to
// onboard. The invited address now lives only on the `TeamInvitation` row until
// a real account exists.
//
// Privacy: the list DTO exposes only id/name/email/image of the underlying
// User �?" NEVER password hashes, Account/Verification rows, or sessions.

  import { prisma } from "@/lib/prisma";
  import {
    getBusinessForMember,
    requireBusinessRole,
    ForbiddenError,
  } from "@/lib/business/business-service";
  import {
    MEMBER_ROLES,
    canGrantRole,
    effectivePermissions,
    findPermissionEscalations,
    mergePermissions,
    roleDefaultPermissions,
    type AuthzRole,
  } from "@/lib/authz/authz-core";
  import { assertCreateAllowed } from "@/lib/billing/entitlements-server";
  import { sendTeamInvitationMail } from "@/lib/auth/mail";
import {
  buildInvitationUrl,
  invitationExpiry,
  issueInvitationToken,
  TEAM_INVITATION_TTL_DAYS,
} from "@/lib/team/invitation-token";
import { recordTeamAuditEvent } from "@/lib/team/team-audit-service";
  import type { BusinessMemberRole as RoleEnum } from "@/generated/prisma/client";
import {
  ValidationError,
  ResourceNotFoundError,
  DuplicateResourceError,
} from "@/lib/business/api-error";
import type { Prisma } from "@/generated/prisma/client";

  export const ROLE_LABELS: Record<AuthzRole, string> = {
    OWNER: "Owner",
    ADMIN: "Accountant",
    MANAGER: "Manager",
    STAFF: "Staff",
  };

  export const STATUS_LABELS: Record<string, string> = {
    ACTIVE: "Active",
    INVITED: "Pending Invitation",
    SUSPENDED: "Suspended",
  };

function str(v: unknown): string | undefined {
  if (v == null) return undefined;
  const s = String(v).trim();
  return s === "" ? undefined : s;
}

function assertPlainObject(v: unknown): Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) {
    throw new ValidationError("permissions must be an object");
  }
  return v as Record<string, unknown>;
}

  /** Validate an optional permissions override against the fixed key allowlist.
   * Role baselines and the allowlist live in `@/lib/authz/authz-core` (single
   * server-side source of truth shared with the authorization guards). Exported
   * so the invitation service re-normalizes the SAME stored grant instead of
   * re-implementing the allowlist. */
  export function normalizePermissions(role: AuthzRole, raw: unknown): Record<string, Record<string, boolean>> {
  if (raw === undefined || raw === null) return roleDefaultPermissions(role);
  return mergePermissions(roleDefaultPermissions(role), assertPlainObject(raw));
}

  export function validateBusinessId(businessId: unknown): string {
  const id = str(businessId);
  if (!id) throw new ValidationError("businessId is required");
  if (id.length > 64) throw new ValidationError("businessId is invalid");
  return id;
}

function validateId(id: unknown): string {
  const v = str(id);
  if (!v) throw new ValidationError("Missing resource id");
  if (v.length > 64) throw new ValidationError("Invalid resource id");
  return v;
}

function normalizeInviteInput(raw: Record<string, unknown>) {
  const name = str(raw.name);
  if (!name) throw new ValidationError("Member name is required");
  if (name.length > 100) throw new ValidationError("Member name is too long");
  if (name.toLowerCase().includes("<script") || /<\w+[^>]*>/.test(name)) {
    throw new ValidationError("Member name contains content that is not permitted");
  }

  const email = str(raw.email)?.toLowerCase();
  if (!email) throw new ValidationError("Email is required");
  if (email.length > 254) throw new ValidationError("Email is too long");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new ValidationError("Enter a valid email address");
  }

  const role = str(raw.role) as AuthzRole | undefined;
  if (!role) throw new ValidationError("Role is required");
  if (!(MEMBER_ROLES as readonly string[]).includes(role)) {
    throw new ValidationError("Invalid role");
  }

  const designation = str(raw.designation);
  if (designation !== undefined && designation.length > 100) {
    throw new ValidationError("Designation is too long");
  }

  const phone = str(raw.phone);
  if (phone !== undefined) {
    const compact = phone.replace(/\s+/g, "");
    if (!/^(?:\+91|91)?[6-9][0-9]{9}$/.test(compact)) {
      throw new ValidationError("Phone must be a valid 10-digit Indian mobile number");
    }
  }

  const permissions = normalizePermissions(role, raw.permissions);

  return {
    name,
    email,
    role,
    designation,
    phone,
    permissions: permissions as unknown as Prisma.InputJsonValue,
  };
}

  /** Canonical team-member DTO. Exported so the invitation service returns the
   * exact same shape from acceptance that the list and invite routes already
   * return (one wire contract for the whole Team module). */
  export function toTeamMemberJson(m: {
  id: string;
  userId: string;
  role: RoleEnum;
  status: string;
  designation: string | null;
  phone: string | null;
  permissions: Prisma.JsonValue | null;
  lastActiveAt: Date | null;
  createdAt: Date;
  user: { id: string; name: string; email: string; image: string | null };
}) {
  let permissions: Record<string, Record<string, boolean>> | null = null;
  if (m.permissions && typeof m.permissions === "object" && !Array.isArray(m.permissions)) {
    try {
      permissions = normalizePermissions(m.role, m.permissions);
    } catch {
      permissions = null;
    }
  }
  return {
    id: m.id,
    userId: m.userId,
    name: m.user.name,
    email: m.user.email,
    avatar: m.user.image,
    phone: m.phone,
    designation: m.designation,
    role: ROLE_LABELS[m.role],
    status: STATUS_LABELS[m.status] ?? m.status,
    permissions: permissions ?? roleDefaultPermissions(m.role),
    lastActive: m.lastActiveAt ? m.lastActiveAt.toISOString() : null,
    joinedDate: m.createdAt.toISOString().slice(0, 10),
  };
}

  /** Filter for an invitation that can still be acted on: not accepted, not
   * revoked, and not past its server-side expiry. Every read of "is this
   * invitation still open" goes through this one definition. */
  export function openInvitationWhere(now: Date = new Date()) {
    return { consumedAt: null, revokedAt: null, expiresAt: { gt: now } } as const;
  }

  /**
   * DTO for a pending seat that has no user account yet.
   *
   * `id` is the INVITATION id, not a membership id, and that is exactly what the
   * team list hands to `DELETE /api/team/[id]` - so revoking a pending
   * invitation travels the same call the UI already makes. `userId` is empty
   * because no `User` row exists yet; the email comes from the invitation, so
   * the row renders identically to the pre-existing pending-invitation row.
   */
  function toPendingInvitationJson(i: {
    id: string;
    email: string;
    inviteeName: string | null;
    role: RoleEnum;
    designation: string | null;
    phone: string | null;
    permissions: Prisma.JsonValue | null;
    createdAt: Date;
  }) {
    let permissions: Record<string, Record<string, boolean>> | null = null;
    if (i.permissions && typeof i.permissions === "object" && !Array.isArray(i.permissions)) {
      try {
        permissions = normalizePermissions(i.role, i.permissions);
      } catch {
        permissions = null;
      }
    }
    return {
      id: i.id,
      userId: "",
      name: i.inviteeName ?? i.email,
      email: i.email,
      avatar: null,
      phone: i.phone,
      designation: i.designation,
      role: ROLE_LABELS[i.role],
      status: STATUS_LABELS.INVITED,
      permissions: permissions ?? roleDefaultPermissions(i.role),
      lastActive: null,
      joinedDate: i.createdAt.toISOString().slice(0, 10),
    };
  }

  function assertActiveMember(ctx: { membership: { status: string } }) {
  if (ctx.membership.status !== "ACTIVE") {
    throw new ForbiddenError("Membership is not active");
  }
}

/**
 * GET /api/team — list every membership of the caller's business. Visible to
 * any ACTIVE member of that business (read-only); mutations are role-gated.
 * The DTO never exposes sensitive User columns.
 */
export async function listTeam(businessIdInput: unknown) {
  const businessId = validateBusinessId(businessIdInput);
  const ctx = await getBusinessForMember(businessId);
  assertActiveMember(ctx);

    const rows = await prisma.businessMember.findMany({
      where: { businessId },
      include: {
        user: { select: { id: true, name: true, email: true, image: true } },
      },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });

    // Pending seats are held on `TeamInvitation`. When the invitee already had an
    // account at invite time the seat is ALSO an INVITED BusinessMember (that is
    // the row acceptance flips to ACTIVE); when they did not, the invitation is
    // the only row that exists. Merge both sources so the UI keeps rendering one
    // "Pending Invitation" row either way, and de-duplicate by email so an
    // existing-user invite is never listed twice.
    const now = new Date();
    const pending = await prisma.teamInvitation.findMany({
      where: { businessId, ...openInvitationWhere(now) },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
    const emailsWithSeat = new Set(
      rows
        .filter((r) => r.status === "INVITED")
        .map((r) => r.user.email.toLowerCase()),
    );

    const entries = [
      ...rows.map((r) => ({
        json: toTeamMemberJson(r),
        createdAt: r.createdAt,
        id: r.id,
      })),
      ...pending
        .filter((i) => !emailsWithSeat.has(i.email.toLowerCase()))
        .map((i) => ({
          json: toPendingInvitationJson(i),
          createdAt: i.createdAt,
          id: i.id,
        })),
    ];
    entries.sort(
      (a, b) => a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );

    return entries.map((e) => e.json);
  }

  /**
   * POST /api/team/invite �?" issue a token-bearing invitation for the target
   * email. Requires OWNER or ADMIN of the business.
   *
   * Idempotency is preserved on BOTH sources of a seat: an existing membership of
   * this address is a 409, and so is a still-open invitation for it. The role and
   * permission ceiling checks above are unchanged.
   */
  export async function inviteTeamMember(businessIdInput: unknown, raw: Record<string, unknown>) {
  const businessId = validateBusinessId(businessIdInput);
  const ctx = await requireBusinessRole(businessId, ["OWNER", "ADMIN"]);
  assertActiveMember(ctx);

  const data = normalizeInviteInput(raw);

  // Privilege-escalation guard: only a business OWNER may grant the OWNER role
  // (mirrors the revoke rule "only an owner can remove another owner"). Without
  // this, an ADMIN caller could mint a new OWNER membership via invite.
  if (!canGrantRole(ctx.membership.role, data.role)) {
    throw new ForbiddenError("Only an owner can grant the owner role");
  }

  // Privilege-escalation guard for the PARALLEL `permissions` channel.
  // `canGrantRole` above bounds the `role` field only. The override was, until
  // now, merged onto the target role's baseline with no ceiling at all, so any
  // actor in ["OWNER", "ADMIN"] could hand out an arbitrary allowlisted
  // permission — including `settings.edit` (GSTIN / bank account numbers /
  // subscription) which the ADMIN baseline deliberately withholds, and including
  // permissions that lift a STAFF seat above its documented baseline.
  //
  // Rule: an override may DELEGATE only what the actor already holds
  // (actor effective permissions = role baseline merged with the actor's own
  // stored override). Requesting `false` is always allowed — narrowing a seat
  // is never an escalation. The target role's baseline is left untouched: the
  // checks above already decide whether the actor may grant that role at all.
  const requestedOverride =
    raw.permissions === undefined || raw.permissions === null
      ? null
      : assertPlainObject(raw.permissions);
  if (requestedOverride) {
    const actorPermissions = effectivePermissions(
      ctx.membership.role as AuthzRole,
      ctx.membership.permissions,
    );
    const escalations = findPermissionEscalations(requestedOverride, actorPermissions);
    if (escalations.length > 0) {
      const first = escalations[0];
      throw new ForbiddenError(
        `You cannot grant '${first.module}.${first.action}' — your own role does not have that permission`,
      );
    }
  }

    const now = new Date();
    const token = issueInvitationToken();

    const created = await prisma.$transaction(
      async (tx) => {
        // F3: the plan's team-seat ceiling is enforced server-side inside this
        // transaction (business-row lock → count non-OWNER seats → check).
        await assertCreateAllowed(tx, businessId, "teamMembers");

        // Duplicate seat: an existing membership of this address in this business
        // (any status), or a still-open invitation for the same address.
        const existingMembership = await tx.businessMember.findFirst({
          where: { businessId, user: { email: data.email } },
          select: { id: true },
        });
        if (existingMembership) {
          throw new DuplicateResourceError("This user is already a team member of this business");
        }
        const existingInvitation = await tx.teamInvitation.findFirst({
          where: { businessId, email: data.email, ...openInvitationWhere(now) },
          select: { id: true },
        });
        if (existingInvitation) {
          throw new DuplicateResourceError(
            "An invitation is already pending for this email address",
          );
        }

        // A REAL account already exists: hold the seat as an INVITED membership so
        // acceptance is a single status flip on a row the team list already
        // renders. No account: NO placeholder row is created. The invitation alone
        // holds the seat, which is what keeps ordinary sign-up possible for the
        // invitee (see the module header).
        const user = await tx.user.findUnique({
          where: { email: data.email },
          select: { id: true },
        });
        let seatId: string | null = null;
        if (user) {
          const seat = await tx.businessMember.create({
            data: {
              userId: user.id,
              businessId,
              role: data.role,
              status: "INVITED",
              designation: data.designation,
              phone: data.phone,
              permissions: data.permissions,
            },
          });
          seatId = seat.id;
        }

        const invitation = await tx.teamInvitation.create({
          data: {
            businessId,
            email: data.email,
            inviteeName: data.name,
            role: data.role,
            designation: data.designation,
            phone: data.phone,
            permissions: data.permissions,
            tokenHash: token.tokenHash,
            invitedByUserId: ctx.membership.userId,
            expiresAt: invitationExpiry(now),
          },
        });

        // TEAM_INVITATION_CREATED, inside the SAME transaction as the seat and the
        // invitation row: the audit row cannot outlive a rolled-back invite, and an
        // invite cannot commit without it. The actor and tenant are taken from the
        // authorized `ctx`, so no client input reaches these columns. Only ids,
        // roles and booleans are recorded — never `token.raw` or `token.tokenHash`.
        await recordTeamAuditEvent(
          {
            ctx,
            action: "TEAM_INVITATION_CREATED",
            targetUserId: user?.id ?? null,
            targetMemberId: seatId,
            targetInvitationId: invitation.id,
            metadata: {
              invitedRole: data.role,
              hasSeat: seatId !== null,
            },
          },
          tx,
        );

        return { invitation, hasSeat: Boolean(user) };
      },
      { timeout: 30001, maxWait: 30000 },
    );

    // Delivery happens OUTSIDE the transaction and is not awaited into the
    // response path. A Resend outage must not roll back a seat that was just
    // charged against the plan, and inviting must not block on a third-party
    // round-trip. The raw token leaves the server only here, inside the message
    // body; src/lib/auth/mail.ts logs only sanitized facts on failure. If
    // delivery fails the invitation stays pending and can be revoked and re-issued.
    void sendTeamInvitationMail({
      to: data.email,
      inviterName: ctx.user.name,
      businessName: ctx.business.name,
      roleLabel: ROLE_LABELS[data.role],
      acceptUrl: buildInvitationUrl(token.raw),
      expiresInDays: TEAM_INVITATION_TTL_DAYS,
    }).catch(() => {
      // Already diagnosed generically by src/lib/auth/mail.ts.
    });

    if (!created.hasSeat) return toPendingInvitationJson(created.invitation);

    // Re-read the membership the transaction just created so the response is
    // built from the persisted row, exactly as before this change.
    const membership = await prisma.businessMember.findFirstOrThrow({
      where: { businessId, status: "INVITED", user: { email: data.email } },
      include: { user: { select: { id: true, name: true, email: true, image: true } } },
    });
    return toTeamMemberJson(membership);
  }

/**
 * DELETE /api/team/[memberId] — revoke a membership OR a pending invitation.
 * Requires OWNER or ADMIN. An OWNER member may only be removed by an OWNER, and
 * the LAST owner of a business can never be removed (sole-owner protection).
 *
 * Revoking must also KILL the invitation link: deleting the membership alone
 * would leave a still-valid token in the invitee's inbox that could re-create the
 * seat on acceptance. Membership deletion and token invalidation therefore happen
 * in one transaction, in both directions of the pending-seat representation.
 */
export async function revokeTeamMember(businessIdInput: unknown, memberIdInput: unknown) {
  const businessId = validateBusinessId(businessIdInput);
  const actor = await requireBusinessRole(businessId, ["OWNER", "ADMIN"]);
  assertActiveMember(actor);
  const memberId = validateId(memberIdInput);

  const target = await prisma.businessMember.findFirst({
    where: { id: memberId, businessId },
  });

  if (target) {
    if (target.role === "OWNER" && actor.membership.role !== "OWNER") {
      throw new ForbiddenError("Only an owner can remove another owner");
    }

    // Sole-owner protection applies only when the TARGET is an active owner
    // (a pending/suspended owner can always be withdrawn — they are not acting
    // owners of the business).
    if (target.role === "OWNER" && target.status === "ACTIVE") {
      const activeOwnerCount = await prisma.businessMember.count({
        where: { businessId, role: "OWNER", status: "ACTIVE" },
      });
      if (activeOwnerCount <= 1) {
        throw new ValidationError("Cannot remove the sole owner of the business");
      }
    }

    const revokedAt = new Date();
    const actorId = actor.membership.userId;
    await prisma.$transaction(async (tx) => {
      await tx.businessMember.delete({ where: { id: memberId } });
      // Invalidate by the seat holder's ADDRESS rather than by id: the invitation
      // is keyed on the invited email, which is the same value in both the
      // existing-account and no-account cases.
      const holder = await tx.user.findUnique({
        where: { id: target.userId },
        select: { email: true },
      });
      let revokedInvitations = 0;
      if (holder) {
        const revoked = await tx.teamInvitation.updateMany({
          where: {
            businessId,
            email: holder.email.toLowerCase(),
            consumedAt: null,
            revokedAt: null,
          },
          data: { revokedAt, revokedByUserId: actorId },
        });
        revokedInvitations = revoked.count;
      }

      // TEAM_MEMBER_REMOVED. This DELETE is one operation, so it is ONE event:
      // the invitations it invalidated are reported as a count rather than as
      // separate TEAM_INVITATION_REVOKED rows, because the caller performed a
      // single revoke, not a revoke per invitation. `targetMemberId` /
      // `targetUserId` are plain history pointers — the membership row they name
      // is deleted by this very transaction, which is why the schema has no
      // foreign key there.
      await recordTeamAuditEvent(
        {
          ctx: actor,
          action: "TEAM_MEMBER_REMOVED",
          targetUserId: target.userId,
          targetMemberId: memberId,
          metadata: {
            removedRole: target.role,
            removedStatus: target.status,
            revokedInvitationCount: revokedInvitations,
          },
        },
        tx,
      );
    });
    return { id: memberId };
  }

  // No membership row: the id is a pending invitation whose invitee has no
  // account yet. Revoke the token and drop the INVITED seat if one was bound to
  // the same address (the invitee registered between invite and revoke).
  const invitation = await prisma.teamInvitation.findFirst({
    where: { id: memberId, businessId },
  });
  if (!invitation) throw new ResourceNotFoundError("Team member not found");

  const revokedAt = new Date();
  const actorId = actor.membership.userId;
  await prisma.$transaction(async (tx) => {
    await tx.teamInvitation.update({
      where: { id: invitation.id },
      data: { revokedAt, revokedByUserId: actorId },
    });
    const bound = await tx.businessMember.findFirst({
      where: {
        businessId,
        status: "INVITED",
        user: { email: { equals: invitation.email, mode: "insensitive" } },
      },
      select: { id: true },
    });
    if (bound) await tx.businessMember.delete({ where: { id: bound.id } });

    // TEAM_INVITATION_REVOKED, same transaction as the token kill and the dropped
    // pending seat. A revoke is the operation that closes the access path, so it
    // gets its own event type rather than being folded into member removal — this
    // branch never had a membership to remove at call time.
    await recordTeamAuditEvent(
      {
        ctx: actor,
        action: "TEAM_INVITATION_REVOKED",
        targetInvitationId: invitation.id,
        metadata: {
          invitedRole: invitation.role,
          // True when the invitee had registered in the meantime, so this revoke
          // also removed the seat they had been holding.
          droppedPendingSeat: bound !== null,
        },
      },
      tx,
    );
  });
  return { id: memberId };
}