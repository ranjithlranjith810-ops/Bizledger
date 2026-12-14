-- Incremental migration for the multi-branch feature.
--
-- The previous version of this file replayed the entire baseline (every enum
-- and table from the earlier migrations), so it failed on any database that
-- already had the migration history applied:
--   ERROR: type "BusinessStatus" already exists
--
-- This file contains ONLY the delta between the pre-branch schema (after
-- 20261006120000_team_audit_trail) and the multi-branch schema:
--   * invoice seller/customer branch references and their historical snapshots
--   * the business_branch table (seller branches)
--   * the customer_branch table (customer ship-to branches)
-- plus the indexes, uniqueness constraints and foreign keys declared in
-- prisma/schema.prisma.
--
-- The legacy "branch" table is NOT recreated here: it already exists from
-- 20260904094038_add_business_multitenancy and is mapped by model Branch.

-- AlterTable
ALTER TABLE "invoice" ADD COLUMN     "customerBranchId" TEXT,
ADD COLUMN     "customerBranchSnapshot" JSONB,
ADD COLUMN     "sellerBranchId" TEXT,
ADD COLUMN     "sellerBranchSnapshot" JSONB;

-- CreateTable
CREATE TABLE "business_branch" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "code" TEXT,
    "addressLine1" TEXT,
    "addressLine2" TEXT,
    "city" TEXT,
    "state" TEXT,
    "stateCode" TEXT,
    "pincode" TEXT,
    "country" TEXT,
    "gstin" TEXT,
    "phone" TEXT,
    "email" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "isDefault" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "business_branch_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "customer_branch" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "code" TEXT,
    "addressLine1" TEXT,
    "addressLine2" TEXT,
    "city" TEXT,
    "state" TEXT,
    "stateCode" TEXT,
    "pincode" TEXT,
    "country" TEXT,
    "gstin" TEXT,
    "phone" TEXT,
    "email" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "isDefault" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "customer_branch_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "business_branch_businessId_isDefault_idx" ON "business_branch"("businessId", "isDefault");

-- CreateIndex
CREATE INDEX "business_branch_businessId_isActive_idx" ON "business_branch"("businessId", "isActive");

-- CreateIndex
CREATE UNIQUE INDEX "business_branch_businessId_code_key" ON "business_branch"("businessId", "code");

-- CreateIndex
CREATE INDEX "customer_branch_businessId_customerId_isDefault_idx" ON "customer_branch"("businessId", "customerId", "isDefault");

-- CreateIndex
CREATE INDEX "customer_branch_businessId_customerId_isActive_idx" ON "customer_branch"("businessId", "customerId", "isActive");

-- CreateIndex
CREATE UNIQUE INDEX "customer_branch_customerId_code_key" ON "customer_branch"("customerId", "code");

-- AddForeignKey
ALTER TABLE "business_branch" ADD CONSTRAINT "business_branch_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "business"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_branch" ADD CONSTRAINT "customer_branch_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "business"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_branch" ADD CONSTRAINT "customer_branch_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "customer"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "invoice" ADD CONSTRAINT "invoice_sellerBranchId_fkey" FOREIGN KEY ("sellerBranchId") REFERENCES "business_branch"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "invoice" ADD CONSTRAINT "invoice_customerBranchId_fkey" FOREIGN KEY ("customerBranchId") REFERENCES "customer_branch"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
