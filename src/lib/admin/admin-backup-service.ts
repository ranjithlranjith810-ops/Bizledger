// Platform Admin — complete BUSINESS DATA BACKUP (read-only export).
//
// AUTHORIZATION: SUPER_ADMIN only. Identity is resolved server-side from the
// Better Auth session + platform_admin row (requirePlatformAdminRole); a
// browser-supplied role is never trusted. SUPPORT_ADMIN and anonymous callers
// are rejected before any tenant row is read.
//
// CONTENTS: every business-owned record the application writes — profile,
// members (safe identity fields only), seller/customer branches, customers,
// products, financial years, document sequences, invoices + line items,
// quotations/estimates/purchase orders + items, vehicles, expenses, billing
// subscriptions/payments/invoices and the directory profile.
//
// DELIBERATELY EXCLUDED (credentials/provider internals, not tenant data):
//   - User passwords/accounts/sessions and Better Auth tables
//   - Razorpay webhook event ids and raw webhook/event payloads
//   - Raw invitation token hashes
// This endpoint NEVER mutates data.

import "server-only";

import { prisma } from "@/lib/prisma";
import { ResourceNotFoundError } from "@/lib/business/api-error";
import { requirePlatformAdminRole } from "@/lib/directory/directory-admin-service";
import { ADMIN_LIST_MAX_ROWS } from "@/lib/admin/admin-list-bounds";

/** Hard upper bound per collection so a pathological tenant cannot make the
 * export unbounded. Production tenants are orders of magnitude below this. */
const TAKE = { take: ADMIN_LIST_MAX_ROWS } as const;

export interface AdminBusinessBackup {
  format: "bizledger-business-backup";
  version: 1;
  generatedAt: string;
  businessId: string;
  businessName: string;
  counts: Record<string, number>;
  data: Record<string, unknown>;
}

function slugify(value: string): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60) || "business"
  );
}

/** Suggested download filename for a business backup. */
export function businessBackupFilename(name: string): string {
  const stamp = new Date().toISOString().slice(0, 10);
  return `bizledger-${slugify(name)}-backup-${stamp}.json`;
}

/**
 * Export every record owned by `businessId`. Unknown business -> 404. The
 * export is generated in a single pass; relations are read independently and
 * scoped by the verified business id, never by a client-supplied filter.
 */
export async function exportAdminBusinessBackup(
  businessId: string,
): Promise<AdminBusinessBackup> {
  await requirePlatformAdminRole("SUPER_ADMIN");

  if (!businessId) throw new ResourceNotFoundError("Business not found");

  const business = await prisma.business.findUnique({
    where: { id: businessId },
    select: {
      id: true,
      name: true,
      legalName: true,
      email: true,
      phone: true,
      gstin: true,
      gstRegistered: true,
      addressLine1: true,
      addressLine2: true,
      city: true,
      state: true,
      stateCode: true,
      pincode: true,
      country: true,
      companyProfileJson: true,
      status: true,
      createdAt: true,
      updatedAt: true,
    },
  });
  if (!business) throw new ResourceNotFoundError("Business not found");

  const where = { businessId };

  const [
    members,
    businessBranches,
    customers,
    customerBranches,
    products,
    financialYears,
    documentSequences,
    invoices,
    quotations,
    estimates,
    purchaseOrders,
    vehicles,
    expenses,
    subscriptions,
    payments,
    billingInvoices,
    directoryProfile,
  ] = await Promise.all([
    prisma.businessMember.findMany({
      where,
      ...TAKE,
      orderBy: { createdAt: "asc" },
      select: {
        id: true,
        userId: true,
        role: true,
        status: true,
        designation: true,
        phone: true,
        permissions: true,
        lastActiveAt: true,
        createdAt: true,
        updatedAt: true,
        user: { select: { id: true, name: true, email: true } },
      },
    }),
    prisma.businessBranch.findMany({
      where,
      ...TAKE,
      orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }],
    }),
    prisma.customer.findMany({
      where,
      ...TAKE,
      orderBy: { createdAt: "asc" },
    }),
    prisma.customerBranch.findMany({
      where,
      ...TAKE,
      orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }],
    }),
    prisma.product.findMany({ where, ...TAKE, orderBy: { createdAt: "asc" } }),
    prisma.financialYear.findMany({
      where,
      ...TAKE,
      orderBy: { createdAt: "asc" },
    }),
    prisma.documentSequence.findMany({
      where,
      ...TAKE,
      orderBy: { createdAt: "asc" },
    }),
    prisma.invoice.findMany({
      where,
      ...TAKE,
      orderBy: [{ invoiceDate: "asc" }, { createdAt: "asc" }],
      include: { items: { orderBy: { createdAt: "asc" } } },
    }),
    prisma.quotation.findMany({
      where,
      ...TAKE,
      orderBy: { createdAt: "asc" },
      include: { items: { orderBy: { createdAt: "asc" } } },
    }),
    prisma.estimate.findMany({
      where,
      ...TAKE,
      orderBy: { createdAt: "asc" },
      include: { items: { orderBy: { createdAt: "asc" } } },
    }),
    prisma.purchaseOrder.findMany({
      where,
      ...TAKE,
      orderBy: { createdAt: "asc" },
      include: { items: { orderBy: { createdAt: "asc" } } },
    }),
    prisma.vehicle.findMany({ where, ...TAKE, orderBy: { createdAt: "asc" } }),
    prisma.expense.findMany({ where, ...TAKE, orderBy: { createdAt: "asc" } }),
    prisma.businessSubscription.findMany({
      where,
      ...TAKE,
      orderBy: { createdAt: "asc" },
      select: {
        id: true,
        planId: true,
        status: true,
        period: true,
        startedAt: true,
        renewsAt: true,
        endedAt: true,
        planSnapshot: true,
        createdAt: true,
        updatedAt: true,
        plan: { select: { id: true, name: true } },
      },
    }),
    // Provider-internal ids (razorpayEventId/razorpaySubscriptionId) and raw
    // event payloads are intentionally not part of the tenant backup.
    prisma.paymentRecord.findMany({
      where,
      ...TAKE,
      orderBy: { createdAt: "asc" },
      select: {
        id: true,
        subscriptionId: true,
        planId: true,
        planName: true,
        billingPeriod: true,
        baseAmount: true,
        gstRate: true,
        gstAmount: true,
        totalAmount: true,
        currency: true,
        status: true,
        method: true,
        orderId: true,
        paymentId: true,
        description: true,
        createdAt: true,
        updatedAt: true,
      },
    }),
    prisma.billingInvoice.findMany({ where, ...TAKE, orderBy: { createdAt: "asc" } }),
    prisma.businessDirectoryProfile.findUnique({ where: { businessId } }),
  ]);

  const counts = {
    members: members.length,
    businessBranches: businessBranches.length,
    customers: customers.length,
    customerBranches: customerBranches.length,
    products: products.length,
    financialYears: financialYears.length,
    documentSequences: documentSequences.length,
    invoices: invoices.length,
    invoiceItems: invoices.reduce((sum, inv) => sum + inv.items.length, 0),
    quotations: quotations.length,
    quotationItems: quotations.reduce((sum, q) => sum + q.items.length, 0),
    estimates: estimates.length,
    estimateItems: estimates.reduce((sum, e) => sum + e.items.length, 0),
    purchaseOrders: purchaseOrders.length,
    purchaseOrderItems: purchaseOrders.reduce((sum, p) => sum + p.items.length, 0),
    vehicles: vehicles.length,
    expenses: expenses.length,
    subscriptions: subscriptions.length,
    payments: payments.length,
    billingInvoices: billingInvoices.length,
    directoryProfiles: directoryProfile ? 1 : 0,
  };

  return {
    format: "bizledger-business-backup",
    version: 1,
    generatedAt: new Date().toISOString(),
    businessId: business.id,
    businessName: business.name,
    counts,
    data: {
      business,
      members,
      businessBranches,
      customers,
      customerBranches,
      products,
      financialYears,
      documentSequences,
      invoices,
      quotations,
      estimates,
      purchaseOrders,
      vehicles,
      expenses,
      subscriptions,
      payments,
      billingInvoices,
      directoryProfile,
    },
  };
}
