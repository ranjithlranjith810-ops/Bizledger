import { prisma } from "@/lib/prisma";
import { requireBusinessPermission } from "@/lib/business/business-service";
import {
  ValidationError,
  ResourceNotFoundError,
  DuplicateResourceError,
  ConflictError,
} from "@/lib/business/api-error";
import type { Prisma } from "@/generated/prisma/client";

// Customer ("ship-to") branch management.
//
// SECURITY: `businessId` is verified against the caller's ACTIVE membership,
// and every branch operation additionally proves the customer belongs to that
// same verified business. A branch/customer id from another tenant is reported
// as 404 so tenant boundaries are never disclosed.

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

function validateId(id: unknown, label = "resource id"): string {
  const v = str(id);
  if (!v) throw new ValidationError(`Missing ${label}`);
  if (v.length > 64) throw new ValidationError(`Invalid ${label}`);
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

async function requireCustomerInBusiness(businessId: string, customerId: string) {
  const customer = await prisma.customer.findFirst({
    where: { id: customerId, businessId },
  });
  if (!customer) throw new ResourceNotFoundError("Customer not found");
  return customer;
}

export async function listCustomerBranches(businessIdInput: unknown, customerIdInput: unknown) {
  const businessId = validateBusinessId(businessIdInput);
  const customerId = validateId(customerIdInput, "customer id");
  const membership = await requireBusinessPermission(businessId, "settings", "view");
  const customer = await requireCustomerInBusiness(
    membership.business.id,
    customerId,
  );
  return prisma.customerBranch.findMany({
    where: { businessId: membership.business.id, customerId: customer.id },
    orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }],
  });
}

/**
 * Create a ship-to branch for a customer of the verified business. The first
 * branch, or an explicit `isDefault: true`, becomes the customer's default.
 */
export async function createCustomerBranch(
  businessIdInput: unknown,
  customerIdInput: unknown,
  raw: Record<string, unknown>,
) {
  const businessId = validateBusinessId(businessIdInput);
  const customerId = validateId(customerIdInput, "customer id");
  await requireBusinessPermission(businessId, "settings", "edit");
  const customer = await requireCustomerInBusiness(businessId, customerId);
  const data = normalizeBranchInput(raw, false);

  try {
    return await prisma.$transaction(async (tx) => {
      const existing = await tx.customerBranch.count({
        where: { businessId, customerId: customer.id },
      });
      const requestedDefault = data.isDefault as boolean | undefined;
      const makeDefault = requestedDefault ?? existing === 0;
      if (requestedDefault === false && existing === 0) {
        throw new ValidationError("The first branch must be the default branch");
      }
      if (makeDefault) {
        await tx.customerBranch.updateMany({
          where: { businessId, customerId: customer.id },
          data: { isDefault: false },
        });
      }
      return tx.customerBranch.create({
        data: {
          ...(data as Prisma.CustomerBranchUncheckedCreateInput),
          businessId,
          customerId: customer.id,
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

export async function updateCustomerBranch(
  businessIdInput: unknown,
  customerIdInput: unknown,
  branchIdInput: unknown,
  raw: Record<string, unknown>,
) {
  const businessId = validateBusinessId(businessIdInput);
  const customerId = validateId(customerIdInput, "customer id");
  const branchId = validateId(branchIdInput, "branch id");
  await requireBusinessPermission(businessId, "settings", "edit");
  const customer = await requireCustomerInBusiness(businessId, customerId);

  const existing = await prisma.customerBranch.findFirst({
    where: { id: branchId, businessId, customerId: customer.id },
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
        await tx.customerBranch.updateMany({
          where: { businessId, customerId: customer.id, id: { not: branchId } },
          data: { isDefault: false },
        });
      }
      return tx.customerBranch.update({
        where: { id: branchId },
        data: data as Prisma.CustomerBranchUpdateInput,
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
 * Deactivate a customer branch. As with seller branches, the row is preserved
 * because invoices reference it with ON DELETE RESTRICT and keep snapshots.
 */
export async function deactivateCustomerBranch(
  businessIdInput: unknown,
  customerIdInput: unknown,
  branchIdInput: unknown,
) {
  const businessId = validateBusinessId(businessIdInput);
  const customerId = validateId(customerIdInput, "customer id");
  const branchId = validateId(branchIdInput, "branch id");
  await requireBusinessPermission(businessId, "settings", "edit");
  const customer = await requireCustomerInBusiness(businessId, customerId);

  const existing = await prisma.customerBranch.findFirst({
    where: { id: branchId, businessId, customerId: customer.id },
  });
  if (!existing) throw new ResourceNotFoundError("Branch not found");
  if (existing.isDefault) {
    throw new ConflictError(
      "Promote another branch to default before deactivating this one",
    );
  }

  return prisma.customerBranch.update({
    where: { id: branchId },
    data: { isActive: false },
  });
}
