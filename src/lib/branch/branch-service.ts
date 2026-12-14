import { prisma } from "@/lib/prisma";
import { requireBusinessPermission } from "@/lib/business/business-service";
import {
  ValidationError,
  ResourceNotFoundError,
  DuplicateResourceError,
  ConflictError,
} from "@/lib/business/api-error";
import type { Prisma } from "@/generated/prisma/client";

// Seller ("business") branch management.
//
// SECURITY: `businessId` from the request is only a REQUESTED TARGET. Every
// mutation first resolves the caller's ACTIVE membership in that business via
// requireBusinessPermission (module "settings"), then scopes all reads/writes
// to the VERIFIED business id. A branch id that belongs to another tenant is
// therefore indistinguishable from a missing row (404, no data leak).

const NAME_MAX = 255;
const FIELD_MAX = {
  code: 50,
  addressLine1: 300,
  addressLine2: 300,
  city: 100,
  state: 100,
  stateCode: 10,
  pincode: 20,
  country: 100,
  gstin: 15,
  phone: 30,
  email: 254,
} as const;

function str(v: unknown): string | undefined {
  if (v == null) return undefined;
  const s = String(v).trim();
  return s === "" ? undefined : s;
}

function strCap(v: unknown, max: number, label: string): string | undefined {
  const s = str(v);
  if (s === undefined) return undefined;
  if (s.length > max) throw new ValidationError(`${label} is too long`);
  return s;
}

function optBool(v: unknown, label: string): boolean | undefined {
  if (v == null || v === "") return undefined;
  if (typeof v === "boolean") return v;
  if (v === "true" || v === 1 || v === "1") return true;
  if (v === "false" || v === 0 || v === "0") return false;
  throw new ValidationError(`${label} must be a boolean`);
}

function validateBusinessId(businessId: unknown): string {
  const id = str(businessId);
  if (!id) throw new ValidationError("businessId is required");
  if (id.length > 64) throw new ValidationError("businessId is invalid");
  return id;
}

function validateId(id: unknown): string {
  const v = str(id);
  if (!v) throw new ValidationError("Missing branch id");
  if (v.length > 64) throw new ValidationError("Invalid branch id");
  return v;
}

const OPTIONAL_STRING_FIELDS = [
  "code",
  "addressLine1",
  "addressLine2",
  "city",
  "state",
  "stateCode",
  "pincode",
  "country",
  "gstin",
  "phone",
  "email",
] as const;

/**
 * Validates and normalizes branch input. On create (`partial = false`) `name`
 * is required; on update only the supplied keys are returned, and an optional
 * string sent as "" clears the column (null) rather than storing whitespace.
 */
function normalizeBranchInput(
  raw: Record<string, unknown>,
  partial: boolean,
): Record<string, unknown> {
  const data: Record<string, unknown> = {};

  if (!partial || Object.prototype.hasOwnProperty.call(raw, "name")) {
    const name = strCap(raw.name, NAME_MAX, "Branch name");
    if (!name) throw new ValidationError("Branch name is required");
    data.name = name;
  }

  for (const field of OPTIONAL_STRING_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(raw, field)) continue;
    const value = strCap(raw[field], FIELD_MAX[field], `Branch ${field}`);
    data[field] = value ?? null;
  }
  if (typeof data.gstin === "string") {
    data.gstin = (data.gstin as string).toUpperCase();
  }

  if (Object.prototype.hasOwnProperty.call(raw, "isActive")) {
    const isActive = optBool(raw.isActive, "isActive");
    if (isActive !== undefined) data.isActive = isActive;
  }
  if (Object.prototype.hasOwnProperty.call(raw, "isDefault")) {
    const isDefault = optBool(raw.isDefault, "isDefault");
    if (isDefault !== undefined) data.isDefault = isDefault;
  }

  if (partial && Object.keys(data).length === 0) {
    throw new ValidationError("No updatable branch fields supplied");
  }
  return data;
}

function isDuplicateCode(error: unknown): boolean {
  return (error as { code?: string } | null)?.code === "P2002";
}

export async function listBusinessBranches(businessId: string) {
  const verified = validateBusinessId(businessId);
  const membership = await requireBusinessPermission(verified, "settings", "view");
  return prisma.businessBranch.findMany({
    where: { businessId: membership.business.id },
    orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }],
  });
}

/**
 * Create a seller branch. `settings.edit` is required (OWNER only in the
 * default role matrix). The first branch, or an explicit `isDefault: true`,
 * becomes the single default branch for the business.
 */
export async function createBusinessBranch(
  businessIdInput: unknown,
  raw: Record<string, unknown>,
) {
  const businessId = validateBusinessId(businessIdInput);
  await requireBusinessPermission(businessId, "settings", "edit");
  const data = normalizeBranchInput(raw, false);

  try {
    return await prisma.$transaction(async (tx) => {
      const existing = await tx.businessBranch.count({ where: { businessId } });
      const requestedDefault = data.isDefault as boolean | undefined;
      const makeDefault = requestedDefault ?? existing === 0;
      if (requestedDefault === false && existing === 0) {
        // A business must always have a default branch to fall back on when
        // invoices are issued without an explicit seller branch.
        throw new ValidationError("The first branch must be the default branch");
      }
      if (makeDefault) {
        await tx.businessBranch.updateMany({
          where: { businessId },
          data: { isDefault: false },
        });
      }
      return tx.businessBranch.create({
        data: {
          ...(data as Prisma.BusinessBranchUncheckedCreateInput),
          businessId,
          isDefault: makeDefault,
        },
      });
    });
  } catch (error) {
    if (isDuplicateCode(error)) {
      throw new DuplicateResourceError("Branch code already exists");
    }
    throw error;
  }
}

/**
 * Update only a branch that belongs to the verified business. Promoting a
 * branch to default demotes the previous default inside the same transaction.
 */
export async function updateBusinessBranch(
  businessIdInput: unknown,
  idInput: unknown,
  raw: Record<string, unknown>,
) {
  const businessId = validateBusinessId(businessIdInput);
  const id = validateId(idInput);
  await requireBusinessPermission(businessId, "settings", "edit");

  const existing = await prisma.businessBranch.findFirst({
    where: { id, businessId },
  });
  if (!existing) throw new ResourceNotFoundError("Branch not found");

  const data = normalizeBranchInput(raw, true);

  if (data.isDefault === false && existing.isDefault) {
    throw new ConflictError(
      "A default branch is required; promote another branch instead of clearing this one",
    );
  }
  if (data.isActive === false && existing.isDefault) {
    throw new ConflictError(
      "Promote another branch to default before deactivating this one",
    );
  }

  try {
    return await prisma.$transaction(async (tx) => {
      if (data.isDefault === true) {
        await tx.businessBranch.updateMany({
          where: { businessId, id: { not: id } },
          data: { isDefault: false },
        });
      }
      return tx.businessBranch.update({
        where: { id },
        data: data as Prisma.BusinessBranchUpdateInput,
      });
    });
  } catch (error) {
    if (isDuplicateCode(error)) {
      throw new DuplicateResourceError("Branch code already exists");
    }
    throw error;
  }
}

/**
 * Deactivate a branch. Hard deletion is never performed: invoices reference
 * branches with ON DELETE RESTRICT and carry immutable snapshots, so the row
 * must survive for historical accuracy. The default branch cannot be
 * deactivated while it is the fallback for new invoices.
 */
export async function deactivateBusinessBranch(
  businessIdInput: unknown,
  idInput: unknown,
) {
  const businessId = validateBusinessId(businessIdInput);
  const id = validateId(idInput);
  await requireBusinessPermission(businessId, "settings", "edit");

  const existing = await prisma.businessBranch.findFirst({
    where: { id, businessId },
  });
  if (!existing) throw new ResourceNotFoundError("Branch not found");
  if (existing.isDefault) {
    throw new ConflictError(
      "Promote another branch to default before deactivating this one",
    );
  }

  return prisma.businessBranch.update({
    where: { id },
    data: { isActive: false },
  });
}
