// Tenant/team SECURITY audit trail — the single write + read path.
//
// SCOPE: this is not generic application logging. A row exists only because a
// supported team mutation SUCCEEDED, and only for the four mutations the product
// actually has today (see TeamAuditAction in prisma/schema.prisma):
// invitation created / revoked / accepted, and member removed. There is no event
// type for member role change, permission change, member suspend or ownership
// transfer, because this codebase has no such mutation to record; inventing an
// endpoint purely to populate an audit row would be a new feature with new
// authorization surface, which is explicitly out of scope. Platform-admin user and
// business suspension IS a mutation, and is already recorded in `platform_admin_log`
// by src/lib/admin/admin-audit-service.ts, so it is not duplicated here.
//
// IMMUTABILITY: insert-only. There is no update and no delete function in this
// module and no route exposes either. Read access goes through
// `listTeamAuditEvents`, which is role-gated and tenant-scoped. The
// `team_audit_log` FK to `business` is `onDelete: Restrict`, so the trail cannot
// be cascade-deleted along with a business either — deleting a tenant that has
// audit history fails loudly at the database instead of silently erasing evidence.
//
// ACTOR AND TENANT INTEGRITY (the part that matters):
//   * `recordTeamAuditEvent` derives businessId AND actorUserId from the
//     authenticated context returned by requireBusinessRole()/getBusinessForMember().
//     It accepts no businessId, no actorId and no actorRole argument at all, so
//     there is no parameter through which a caller could spoof them.
//   * `recordTeamInvitationAcceptedEvent` is the one asymmetric case: an invitee
//     accepting an invitation is NOT yet a member of that business, so there is no
//     membership context to read. The tenant is still taken from the persisted
//     TeamInvitation row (not from the request) and the actor from the server-side
//     session, and the caller must pass the very invitation row it just consumed.
//   * The caller passes `tx` so the audit INSERT commits with the mutation. If the
//     mutation rolls back, the audit row rolls back with it — a successful team
//     change can never exist without its audit record, and an audit record can
//     never describe a change that did not happen.
//
// SECRETS: metadata is sanitized (credential-like keys dropped) and size-bounded
// before the INSERT. The invitation bearer token and its SHA-256 digest are never
// passed in at all; the invite/accept call sites only ever forward ids, roles and
// counts. Reads re-sanitize as defense in depth.

import "server-only";

import type { Prisma } from "@/generated/prisma/client";
import type { BusinessMemberRole, TeamAuditAction } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { sanitizeSnapshot } from "@/lib/audit/sanitize-audit-json";
import { requireBusinessRole } from "@/lib/business/business-service";
import { ValidationError } from "@/lib/business/api-error";

/**
 * Hard ceiling on the serialized size of `metadata`. Metadata is attacker-
 * influenced (invite `designation`/`name`, permission override keys), so without a
 * byte cap a single event could store a megabyte and let a caller bloat the table
 * through an otherwise-authorized invite. Key sanitization bounds the SHAPE; this
 * bounds the SIZE.
 */
export const TEAM_AUDIT_MAX_METADATA_BYTES = 4096;

/** Page-size bounds for the read path. */
export const TEAM_AUDIT_DEFAULT_LIMIT = 50;
export const TEAM_AUDIT_MAX_LIMIT = 200;

const MAX_ID_LENGTH = 64;

/**
 * The authorized tenant context produced by the existing authz layer. Structurally
 * satisfied by the return of `requireBusinessRole()` / `getBusinessForMember()`.
 * Deliberately minimal: this module cannot influence authorization, it only reads
 * an already-authorized result.
 */
export interface TeamAuditActorContext {
  membership: { userId: string; role: BusinessMemberRole };
  business: { id: string };
}

export interface RecordTeamAuditEventInput {
  /** Already-authorized context. Supplies businessId + actorUserId + actorRole. */
  ctx: TeamAuditActorContext;
  action: TeamAuditAction;
  /** Subject user, when the event concerns one person. */
  targetUserId?: string | null;
  /** Membership row id, when the event concerns one. */
  targetMemberId?: string | null;
  /** TeamInvitation row id, for the three invitation events. */
  targetInvitationId?: string | null;
  /**
   * Structured details explaining the event (roles involved, counts, whether a
   * seat row existed). Sanitized and size-capped. Must never receive a token.
   */
  metadata?: unknown;
}

function optId(value: string | null | undefined): string | null | undefined {
  if (value === null || value === undefined) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > MAX_ID_LENGTH) {
    throw new ValidationError("audit target id is invalid");
  }
  return trimmed;
}

/**
 * Sanitize + bound metadata. Throws rather than silently truncating, because an
 * oversized or unserializable event is a caller bug, and a silently-partial audit
 * row is worse than a failed mutation.
 */
function prepareMetadata(metadata: unknown): Prisma.InputJsonValue | undefined {
  if (metadata === null || metadata === undefined) return undefined;
  const sanitized = sanitizeSnapshot(metadata);
  if (sanitized === null) return undefined;
  if (typeof sanitized !== "object") {
    throw new ValidationError("audit metadata must be an object");
  }
  const serialized = JSON.stringify(sanitized);
  if (typeof serialized !== "string") {
    throw new ValidationError("audit metadata is not serializable");
  }
  if (Buffer.byteLength(serialized, "utf8") > TEAM_AUDIT_MAX_METADATA_BYTES) {
    throw new ValidationError(
      `audit metadata must be ${TEAM_AUDIT_MAX_METADATA_BYTES} bytes or fewer`,
    );
  }
  return sanitized as Prisma.InputJsonValue;
}

export interface TeamAuditLogRow {
  id: string;
  businessId: string;
  actorUserId: string;
  actorRole: string | null;
  action: string;
  targetUserId: string | null;
  targetMemberId: string | null;
  targetInvitationId: string | null;
  metadata: Prisma.JsonValue;
  createdAt: Date;
}

/**
 * INSERT one immutable audit row inside the caller's transaction.
 *
 * businessId/actorUserId/actorRole come from the authorized `ctx` — this function
 * has no parameter that could carry a caller-chosen tenant or actor.
 */
export async function recordTeamAuditEvent(
  input: RecordTeamAuditEventInput,
  tx: Prisma.TransactionClient,
): Promise<TeamAuditLogRow> {
  const metadata = prepareMetadata(input.metadata);
  const targetUserId = optId(input.targetUserId);
  const targetMemberId = optId(input.targetMemberId);
  const targetInvitationId = optId(input.targetInvitationId);

  const row = await tx.teamAuditLog.create({
    data: {
      businessId: input.ctx.business.id,
      actorUserId: input.ctx.membership.userId,
      actorRole: input.ctx.membership.role,
      action: input.action,
      ...(targetUserId === undefined ? {} : { targetUserId }),
      ...(targetMemberId === undefined ? {} : { targetMemberId }),
      ...(targetInvitationId === undefined ? {} : { targetInvitationId }),
      // Nullable Json column: omit the key so an absent snapshot is SQL NULL
      // rather than JSON null.
      ...(metadata === undefined ? {} : { metadata }),
    },
  });

  return {
    id: row.id,
    businessId: row.businessId,
    actorUserId: row.actorUserId,
    actorRole: row.actorRole,
    action: row.action,
    targetUserId: row.targetUserId,
    targetMemberId: row.targetMemberId,
    targetInvitationId: row.targetInvitationId,
    metadata: row.metadata,
    createdAt: row.createdAt,
  };
}

/**
 * TEAM_INVITATION_ACCEPTED — the one event whose actor is not (yet) a member of the
 * business. The tenant is still server-derived: it comes from the persisted
 * TeamInvitation the caller just consumed, never from the request body or query
 * string. `acceptingUserId` must be the server-side session user id.
 *
 * `role` is the role the invitation granted, recorded as the actor role because at
 * the instant of acceptance that is the role the actor holds in this business.
 */
export async function recordTeamInvitationAcceptedEvent(
  input: {
    invitation: { id: string; businessId: string; role: BusinessMemberRole };
    acceptingUserId: string;
    memberId?: string | null;
    /** True when an INVITED seat was flipped to ACTIVE rather than created. */
    flippedExistingSeat: boolean;
    metadata?: unknown;
  },
  tx: Prisma.TransactionClient,
): Promise<TeamAuditLogRow> {
  const metadata = prepareMetadata({
    ...(typeof input.metadata === "object" && input.metadata !== null && !Array.isArray(input.metadata)
      ? input.metadata
      : {}),
    grantedRole: input.invitation.role,
    flippedExistingSeat: input.flippedExistingSeat,
  });

  const row = await tx.teamAuditLog.create({
    data: {
      businessId: input.invitation.businessId,
      actorUserId: input.acceptingUserId,
      actorRole: input.invitation.role,
      action: "TEAM_INVITATION_ACCEPTED",
      targetUserId: input.acceptingUserId,
      ...(optId(input.memberId) === undefined ? {} : { targetMemberId: optId(input.memberId) }),
      targetInvitationId: input.invitation.id,
      metadata: metadata as Prisma.InputJsonValue,
    },
  });

  return {
    id: row.id,
    businessId: row.businessId,
    actorUserId: row.actorUserId,
    actorRole: row.actorRole,
    action: row.action,
    targetUserId: row.targetUserId,
    targetMemberId: row.targetMemberId,
    targetInvitationId: row.targetInvitationId,
    metadata: row.metadata,
    createdAt: row.createdAt,
  };
}

export interface TeamAuditEventDto {
  id: string;
  action: string;
  actor: { userId: string; role: string | null };
  target: {
    userId: string | null;
    memberId: string | null;
    invitationId: string | null;
  };
  metadata: unknown;
  createdAt: string;
}

/**
 * GET /api/team/audit — the tenant's own security trail, newest first.
 *
 * Tenant isolation is structural: the query is filtered by `ctx.business.id`, the
 * id from the membership the authz layer just proved. A caller asking for another
 * business's id gets a BusinessNotFoundError from that same layer and never reaches
 * the query. Page size is clamped to TEAM_AUDIT_MAX_LIMIT, and `cursor` keyset-
 * paginates so a long trail cannot be walked with deep offsets.
 *
 * OWNER/ADMIN only. MANAGER/STAFF are refused: this trail names who removed whom
 * and what roles were granted, which is management information, and the team list
 * itself is visible to every member.
 */
export async function listTeamAuditEvents(
  businessIdInput: unknown,
  options?: { limit?: unknown; cursor?: unknown },
): Promise<{ events: TeamAuditEventDto[]; nextCursor: string | null }> {
  // Narrowed here rather than reusing team-service's validateBusinessId, because
  // importing that module would make this module depend on the module that calls
  // it (team-service -> team-audit-service -> team-service). The check is identical
  // in effect: anything malformed is refused, and `requireBusinessRole` fails closed
  // on anything that is not an existing membership.
  if (typeof businessIdInput !== "string" || businessIdInput.trim().length === 0) {
    throw new ValidationError("businessId is required");
  }
  if (businessIdInput.length > MAX_ID_LENGTH) {
    throw new ValidationError("businessId is invalid");
  }
  const ctx = await requireBusinessRole(businessIdInput, ["OWNER", "ADMIN"]);

  let limit = TEAM_AUDIT_DEFAULT_LIMIT;
  if (options?.limit !== undefined && options?.limit !== null && options?.limit !== "") {
    const parsed = Number(options.limit);
    if (!Number.isFinite(parsed) || parsed < 1) {
      throw new ValidationError("limit must be a positive number");
    }
    limit = Math.min(Math.floor(parsed), TEAM_AUDIT_MAX_LIMIT);
  }

  const cursor =
    typeof options?.cursor === "string" && options.cursor.trim()
      ? options.cursor.trim().slice(0, MAX_ID_LENGTH)
      : null;

  // +1 lets us detect "there is a next page" without a second COUNT query.
  const rows = await prisma.teamAuditLog.findMany({
    where: { businessId: ctx.business.id },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: limit + 1,
    ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
  });

  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;

  return {
    events: page.map((row) => ({
      id: row.id,
      action: row.action,
      actor: { userId: row.actorUserId, role: row.actorRole },
      target: {
        userId: row.targetUserId,
        memberId: row.targetMemberId,
        invitationId: row.targetInvitationId,
      },
      // Re-sanitized on read so a stray credential can never reach an administrator.
      metadata: sanitizeSnapshot(row.metadata),
      createdAt: row.createdAt.toISOString(),
    })),
    nextCursor: hasMore ? page[page.length - 1]!.id : null,
  };
}