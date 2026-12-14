-- CreateEnum
CREATE TYPE "TeamAuditAction" AS ENUM ('TEAM_INVITATION_CREATED', 'TEAM_INVITATION_REVOKED', 'TEAM_INVITATION_ACCEPTED', 'TEAM_MEMBER_REMOVED');

-- CreateTable
-- Tenant/team security audit trail. Append-only, tenant-scoped.
--
-- ON DELETE RESTRICT (not CASCADE) on the business foreign key is deliberate and is
-- the main integrity property of this table: a business that has audit history
-- cannot be deleted at all, so the trail can never be silently cascade-wiped along
-- with its tenant. Every other tenant table here cascades; this one must not.
CREATE TABLE "team_audit_log" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "actorUserId" TEXT NOT NULL,
    "actorRole" "BusinessMemberRole",
    "action" "TeamAuditAction" NOT NULL,
    "targetUserId" TEXT,
    "targetMemberId" TEXT,
    "targetInvitationId" TEXT,
    "metadata" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "team_audit_log_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
-- (businessId, createdAt) is the read path: tenant-scoped, newest first.
CREATE INDEX "team_audit_log_businessId_createdAt_idx" ON "team_audit_log"("businessId", "createdAt");

-- CreateIndex
CREATE INDEX "team_audit_log_businessId_action_idx" ON "team_audit_log"("businessId", "action");

-- CreateIndex
CREATE INDEX "team_audit_log_actorUserId_idx" ON "team_audit_log"("actorUserId");

-- CreateIndex
CREATE INDEX "team_audit_log_targetUserId_idx" ON "team_audit_log"("targetUserId");

-- AddForeignKey
ALTER TABLE "team_audit_log" ADD CONSTRAINT "team_audit_log_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "business"("id") ON DELETE RESTRICT ON UPDATE CASCADE;