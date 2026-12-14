// Server-side Invoice service layer (multi-tenant, historical).
//
// SECURITY: Every operation resolves the authenticated user's membership in the
// requested `businessId` (via getBusinessForMember) before touching any data.
// The `businessId` is a REQUESTED TARGET only â€” the verified membership is the
// source of truth for the tenant scope. The customer, financial year and every
// product are additionally re-verified as belonging to that same business, so a
// caller can never attach another tenant's customer/product/FY to an invoice.
//
// HISTORICAL CORRECTNESS: The invoice is the accounting record. The number is
// minted from the Phase 3B atomic sequence service and stored permanently; the
// per-line product snapshots, the customer snapshot, and the company (seller)
// snapshot are captured at creation time so later edits to Product/Customer/
// Business settings never silently rewrite an issued invoice.
//
// TAX / GST: Totals are RECOMPUTED server-side using the exact same GST engine
// the frontend uses (src/lib/invoice.ts) â€” client-sent totals are never
// trusted. Tax type (CGST+SGST vs IGST) is derived from the seller's state code
// (Business.stateCode) vs the place-of-supply state code.
import { prisma } from "@/lib/prisma";
import { requireBusinessPermission } from "@/lib/business/business-service";
import { assertCreateAllowed } from "@/lib/billing/entitlements-server";
import {
  ValidationError,
  ResourceNotFoundError,
  ConflictError,
  DuplicateResourceError,
} from "@/lib/business/api-error";
import {
  buildCompanySnapshot,
  companyProfileRecord,
  rejectProtectedKeys,
} from "@/lib/sales-document/shared";
import {
  assertFinancialYearActive,
  financialYearForBusinessDate,
} from "@/lib/financial-year/financial-year-service";
import {
  allocateDocumentNumber,
  parseTrailingSequence,
  reserveSequenceAtLeast,
} from "@/lib/sequence/sequence-service";
import { drawDownInvoiceStock } from "@/lib/inventory/stock";
import { INVOICE_STATUS_TRANSITIONS as SHARED_INVOICE_STATUS_TRANSITIONS } from "@/lib/sales-document/status-transitions";
import { INDIAN_STATES } from "@/lib/india";
import {
  calculateInvoiceTotals,
  round2,
  resolveTaxType,
  buildInvoiceNumber,
  normalizeManualInvoiceNumber,
} from "@/lib/invoice";
import { Prisma } from "@/generated/prisma/client";
const MAX_STRING = 1000;
const MAX_ITEMS = 100;
const INVOICE_STATUSES = [
  "Paid",
  "Pending",
  "Overdue",
  "Draft",
  "Cancelled",
] as const;
// F4 â€” statuses a NEW invoice may be born with. "Paid" (a real payment event)
// and "Cancelled" (a closure decision) are recorded through explicit server-side
// transitions (`transitionInvoiceStatus`), never chosen by the client at create
// time. The workflow is Draft -> Pending -> Paid, with Overdue/Cancelled reached
// only by server-authorized lifecycle operations.
const INVOICE_CREATEABLE_STATUSES = ["Draft", "Pending", "Overdue"] as const;
const PRICING_MODES = ["inclusive", "exclusive"] as const;
// India GST slabs currently used by the app (relative GST rate %). Forbidding
// arbitrary rates keeps master data and invoice lines coherent.
const GST_RATES: number[] = [0, 0.25, 3, 5, 12, 18, 28];
function str(v: unknown): string | undefined {
  if (v == null) return undefined;
  const s = String(v).trim();
  return s === "" ? undefined : s;
}
function num(v: unknown): number | undefined {
  if (v == null) return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}
function validateBusinessId(businessId: unknown): string {
  const id = str(businessId);
  if (!id) throw new ValidationError("businessId is required");
  if (id.length > 64) throw new ValidationError("businessId is invalid");
  return id;
}
function validateId(id: unknown, field = "Missing resource id"): string {
  const v = str(id);
  if (!v) throw new ValidationError(field);
  if (v.length > 64) throw new ValidationError("Invalid resource id");
  return v;
}
function shortText(v: unknown, field: string): string | undefined {
  const s = str(v);
  if (s && s.length > MAX_STRING) throw new ValidationError(`${field} is too long`);
  return s;
}
// Join the customer billing address the same way the frontend renders it on an
// invoice ("addr1, city, state, pincode"), falling back to available parts.
function joinAddress(parts: (string | null | undefined)[]): string {
  return parts.map((p) => (p ? String(p).trim() : "")).filter(Boolean).join(", ");
}
type InvoiceStatusT = (typeof INVOICE_STATUSES)[number];
type PricingModeT = (typeof PRICING_MODES)[number];
export interface InvoiceItemInput {
  productId?: string;
  description?: string;
  quantity?: number;
  unit?: string;
  rate?: number;
  gstRate?: number;
}
interface NormalizedItem {
  productId: string | null;
  productName: string;
  sku: string | null;
  hsnSac: string | null;
  unit: string | null;
  quantity: number;
  rate: number;
  gstRate: number;
}
function validateMoney(v: unknown, field: string): number {
  const n = num(v);
  if (n == null) throw new ValidationError(`${field} is required`);
  if (!Number.isFinite(n) || n < 0) throw new ValidationError(`${field} must be a non-negative number`);
  return n;
}
// Identity and accounting fields are immutable once minted (id, tenant binding,
// financial-year binding, prefix, conversion linkage). Attempting to supply any
// of them on the ordinary PATCH is rejected (400) â€” those are engine-owned and
// never client-editable.
//
// Content fields (number, customer, date, place of supply, pricing mode, notes,
// terms, due date, e-way bill, vehicle, branches, line items) are editable
// through the strict allowlist in updateInvoice. The keys below are the
// engine-owned identity/linkage fields that stay frozen for the life of the
// invoice. Status moves only through the /status endpoint and totals are always
// recomputed server-side.
const INVOICE_PROTECTED_KEYS = [
  "id",
  "businessId",
  "financialYearId",
  "createdAt",
  "updatedAt",
  "prefix",
  "invoicePrefix",
  "sourceDocument",
] as const;
// F4 â€” keys whose values are engine-computed (never client-supplied).
const INVOICE_TOTAL_KEYS = [
  "subtotal",
  "totalDiscount",
  "taxableAmount",
  "cgst",
  "sgst",
  "igst",
  "totalTax",
  "grandTotal",
] as const;
// --------------------------------------------------------------------------
// Input normalization + per-line GST computation (mirrors src/lib/invoice.ts)
// --------------------------------------------------------------------------
function normalizeInvoiceItems(rawItems: unknown): NormalizedItem[] {
  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    throw new ValidationError("At least one invoice item is required");
  }
  if (rawItems.length > MAX_ITEMS) {
    throw new ValidationError(`Invoice cannot have more than ${MAX_ITEMS} items`);
  }
  return rawItems.map((it, idx) => {
    const item = (it ?? {}) as Record<string, unknown>;
    const prefix = `items[${idx}]`;
    const productIdRaw = str(item.productId);
    const description = shortText(item.description ?? item.productName, `${prefix}.description`) ?? "";
    if (!description) throw new ValidationError(`${prefix}.description is required`);
    const quantity = num(item.quantity);
    if (quantity == null || quantity <= 0) {
      throw new ValidationError(`${prefix}.quantity must be greater than 0`);
    }
    if (quantity > 1_000_000) throw new ValidationError(`${prefix}.quantity is too large`);
    const rate = validateMoney(item.rate, `${prefix}.rate`);
    if (rate > 100_000_000) throw new ValidationError(`${prefix}.rate is too large`);
    const gstRaw = num(item.gstRate);
    if (gstRaw == null) throw new ValidationError(`${prefix}.gstRate is required`);
    if (!GST_RATES.includes(gstRaw)) {
      throw new ValidationError(`${prefix}.gstRate must be one of: ${GST_RATES.join(", ")}`);
    }
    const unit = str(item.unit) ?? "Pcs";
    const sku = shortText(item.sku, `${prefix}.sku`) ?? null;
    const hsnSac = shortText(item.hsnSac, `${prefix}.hsnSac`) ?? null;
    return {
      productId: productIdRaw ? validateId(productIdRaw, `${prefix}.productId is invalid`) : null,
      productName: description,
      sku,
      hsnSac,
      unit,
      quantity,
      rate,
      gstRate: gstRaw,
    };
  });
}
function normalizeInvoicePayload(raw: Record<string, unknown>) {
  const customerId = validateId(raw.customerId, "customerId is required");
  const items = normalizeInvoiceItems(raw.items);
  return {
    customerId,
    items,
    invoiceDate: str(raw.invoiceDate),
    status: (str(raw.status) ?? "Pending") as InvoiceStatusT,
    notes: shortText(raw.notes, "notes"),
    terms: shortText(raw.terms, "terms"),
    placeOfSupply: str(raw.placeOfSupply),
    placeOfSupplyCode: str(raw.placeOfSupplyCode),
    prefix: str(raw.invoicePrefix ?? raw.prefix) ?? undefined,
    invoiceNumber: str(raw.invoiceNumber) ?? undefined,
    company: (raw.company ?? null) as Record<string, unknown> | null,
    vehicle: (raw.vehicle ?? null) as Record<string, unknown> | null,
    dueDate: str(raw.dueDate),
    ewayBillNumber: shortText(raw.ewayBillNumber, "ewayBillNumber"),
    ewayBillDate: str(raw.ewayBillDate),
    sellerBranchId: str(raw.sellerBranchId),
    customerBranchId: str(raw.customerBranchId),
  };
}
// Build the historical seller (company) snapshot. Accepts the snapshot the
// frontend already holds (CompanyProfile-equivalent); never depends on the
// mutable Business row alone because the richer profile (bank/UPI/terms/prefix)
// lives client-side today.
// Resolve the seller's canonical 2-digit GST state code from the Business row.
// Prefer the explicit `stateCode` column; fall back to a state *name* (plain or
// formatted "Tamil Nadu (33)") via the INDIAN_STATES registry. Never trusts the
// client for tax decisions.
function sellerStateCode(business: {
  stateCode: string | null;
  state: string | null;
}): string {
  const explicit = String(business.stateCode ?? "").trim();
  if (explicit) return explicit;
  const raw = String(business.state ?? "").trim();
  const bare = raw.replace(/\s*\(\d+\)\s*$/, "").trim();
  const matched = INDIAN_STATES.find(
    (s) => s.name.toLowerCase() === bare.toLowerCase(),
  );
  return matched ? matched.code : "";
}
// The seller (company) snapshot is built by the shared helper imported above
// (buildCompanySnapshot + companyProfileRecord from @/lib/sales-document/shared)
// so the Invoice, Quotation and Estimate services cannot drift apart. It is fed
// the authoritative stored profile, never a client-supplied object, and it
// validates logoUrl / digitalSignatureUrl as image data URLs rather than
// through the short-text cap.
// Build the customer snapshot from the CURRENT customer master row (server-side,
// authoritative, tenant-scoped). Includes every field the invoice PDF renders.
function buildCustomerSnapshot(customer: {
  name: string;
  gstin: string | null;
  billingAddressLine1: string | null;
  billingAddressLine2: string | null;
  billingCity: string | null;
  billingState: string | null;
  billingPincode: string | null;
  billingCountry: string | null;
  contactMobile: string | null;
  stateCode: string | null;
}): Record<string, string> {
  const out: Record<string, string> = {};
  const set = (k: string, v: string | null) => {
    const s = v ? String(v).trim() : "";
    if (s) out[k] = s;
  };
  set("name", customer.name);
  set("gstin", customer.gstin);
  const address = joinAddress([
    customer.billingAddressLine1,
    customer.billingAddressLine2,
    customer.billingCity,
    customer.billingState,
    customer.billingPincode,
  ]);
  if (address) out["address"] = address;
  set("city", customer.billingCity);
  set("state", customer.billingState);
  set("pincode", customer.billingPincode);
  set("country", customer.billingCountry);
  set("stateCode", customer.stateCode);
  set("phone", customer.contactMobile);
  return out;
}
function buildVehicleSnapshot(raw: Record<string, unknown> | null): Record<string, string> {
  if (!raw || typeof raw !== "object") return {};
  const s = (k: string) => shortText(raw[k], `vehicle.${k}`);
  const out: Record<string, string> = {};
  for (const k of ["vehicleNumber", "driverName", "status"]) {
    const v = s(k);
    if (v !== undefined) out[k] = v;
  }
  return out;
}
// Persist a financial-year lookup + the full invoice intentionally. Keeps
// response helpers and DB writes in one place.
function buildBusinessBranchSnapshot(branch: {
  name: string | null;
  code: string | null;
  addressLine1: string | null;
  addressLine2: string | null;
  city: string | null;
  state: string | null;
  stateCode: string | null;
  pincode: string | null;
  country: string | null;
  gstin: string | null;
  phone: string | null;
  email: string | null;
} | null): Record<string, string> {
  if (!branch) return {};
  const out: Record<string, string> = {};
  const set = (k: string, v: string | null) => {
    const s = v ? String(v).trim() : "";
    if (s) out[k] = s;
  };
  set("name", branch.name);
  set("code", branch.code);
  set("addressLine1", branch.addressLine1);
  set("addressLine2", branch.addressLine2);
  set("city", branch.city);
  set("state", branch.state);
  set("stateCode", branch.stateCode);
  set("pincode", branch.pincode);
  set("country", branch.country);
  set("gstin", branch.gstin);
  set("phone", branch.phone);
  set("email", branch.email);
  const address = joinAddress([
    branch.addressLine1,
    branch.addressLine2,
    branch.city,
    branch.state,
    branch.pincode,
  ]);
  if (address) out["address"] = address;
  return out;
}
function buildCustomerBranchSnapshot(branch: {
  name: string | null;
  code: string | null;
  addressLine1: string | null;
  addressLine2: string | null;
  city: string | null;
  state: string | null;
  stateCode: string | null;
  pincode: string | null;
  country: string | null;
  gstin: string | null;
  phone: string | null;
  email: string | null;
} | null): Record<string, string> {
  return buildBusinessBranchSnapshot(branch);
}
function toInvoiceJson(i: {
  id: string;
  businessId: string;
  financialYearId: string;
  invoiceNumber: string;
  invoiceDate: Date;
  customerId: string | null;
  placeOfSupply: string | null;
  placeOfSupplyCode: string | null;
  taxType: string;
  status: string;
  pricingMode: string;
  subtotal: Prisma.Decimal | number;
  totalDiscount: Prisma.Decimal | number;
  taxableAmount: Prisma.Decimal | number;
  cgst: Prisma.Decimal | number;
  sgst: Prisma.Decimal | number;
  igst: Prisma.Decimal | number;
  totalTax: Prisma.Decimal | number;
  grandTotal: Prisma.Decimal | number;
  notes: string | null;
  terms: string | null;
  dueDate: Date | null;
  ewayBillNumber: string | null;
  ewayBillDate: Date | null;
  customerSnapshot: unknown;
  companySnapshot: unknown;
  vehicleSnapshot: unknown;
  sellerBranchId: string | null;
  customerBranchId: string | null;
  sellerBranchSnapshot: unknown;
  customerBranchSnapshot: unknown;
  createdAt: Date;
  updatedAt: Date;
  items?: {
    id: string;
    productId: string | null;
    productName: string;
    sku: string | null;
    hsnSac: string | null;
    unit: string | null;
    quantity: Prisma.Decimal | number;
    rate: Prisma.Decimal | number;
    gstRate: Prisma.Decimal | number;
    taxableAmount: Prisma.Decimal | number;
    cgst: Prisma.Decimal | number;
    sgst: Prisma.Decimal | number;
    igst: Prisma.Decimal | number;
    taxAmount: Prisma.Decimal | number;
    totalAmount: Prisma.Decimal | number;
    pricingMode: string;
  }[];
}) {
  return {
    id: i.id,
    businessId: i.businessId,
    financialYearId: i.financialYearId,
    invoiceNumber: i.invoiceNumber,
    invoiceDate: i.invoiceDate.toISOString(),
    customerId: i.customerId,
    placeOfSupply: i.placeOfSupply,
    placeOfSupplyCode: i.placeOfSupplyCode,
    taxType: i.taxType,
    status: i.status,
    pricingMode: i.pricingMode,
    subtotal: Number(i.subtotal),
    totalDiscount: Number(i.totalDiscount),
    taxableAmount: Number(i.taxableAmount),
    cgst: Number(i.cgst),
    sgst: Number(i.sgst),
    igst: Number(i.igst),
    totalTax: Number(i.totalTax),
    grandTotal: Number(i.grandTotal),
    notes: i.notes,
    terms: i.terms,
    dueDate: i.dueDate ? i.dueDate.toISOString() : null,
    ewayBillNumber: i.ewayBillNumber,
    ewayBillDate: i.ewayBillDate ? i.ewayBillDate.toISOString() : null,
    customer: i.customerSnapshot,
    company: i.companySnapshot,
    vehicle: i.vehicleSnapshot,
    // Historical branch data is returned from the STORED snapshot only. The
    // API never joins the live branch rows here, so an invoice keeps showing
    // the branch as it was when issued even after it is renamed/deactivated.
    sellerBranchId: i.sellerBranchId,
    customerBranchId: i.customerBranchId,
    sellerBranch: i.sellerBranchSnapshot,
    customerBranch: i.customerBranchSnapshot,
    items: (i.items ?? []).map((it) => ({
      id: it.id,
      productId: it.productId,
      productName: it.productName,
      sku: it.sku,
      hsnSac: it.hsnSac,
      unit: it.unit,
      quantity: Number(it.quantity),
      rate: Number(it.rate),
      pricingMode: it.pricingMode,
      gstRate: Number(it.gstRate),
      taxableAmount: Number(it.taxableAmount),
      cgst: Number(it.cgst),
      sgst: Number(it.sgst),
      igst: Number(it.igst),
      taxAmount: Number(it.taxAmount),
      totalAmount: Number(it.totalAmount),
    })),
    createdAt: i.createdAt.toISOString(),
    updatedAt: i.updatedAt.toISOString(),
  };
}
export type InvoiceJson = ReturnType<typeof toInvoiceJson>;
function normalizeStatus(status: string): InvoiceStatusT {
  if (!(INVOICE_STATUSES as readonly string[]).includes(status)) {
    throw new ValidationError("Invalid invoice status");
  }
  return status as InvoiceStatusT;
}
function normalizePricingMode(pricingMode: string): PricingModeT {
  if (!(PRICING_MODES as readonly string[]).includes(pricingMode)) {
    throw new ValidationError("Invalid pricing mode. Must be inclusive or exclusive");
  }
  return pricingMode as PricingModeT;
}
// Conversion reference (sourceDocument.type/id): when creating an invoice from
// a source quotation or estimate, the source document is updated IN THE SAME
// TRANSACTION (one-time conversion reference + Accepted status). The estimate /
// quotation itself is never deleted or otherwise mutated â€” it stays fully
// renderable. The frontend stores the relationship on the source document, so
// the created invoice carries no back-reference.
function normalizeSourceDocument(
  input: unknown,
): { type: "quotation" | "estimate"; id: string } | null {
  if (input == null) return null;
  const obj = (input ?? {}) as Record<string, unknown>;
  const type = str(obj.type);
  const id = str(obj.id);
  if (type !== "quotation" && type !== "estimate") {
    throw new ValidationError("sourceDocument.type must be quotation or estimate");
  }
  return { type, id: validateId(id, "sourceDocument.id is invalid") };
}
/**
 * Create an invoice in the member's verified business.
 *
 * Atomicity: number allocation and invoice+items insert happen inside ONE
 * transaction. If the transaction fails, the transaction rolls back and the
 * sequence does NOT advance (no gap, no duplicate). This is the strongest
 * policy â€” better than gap-tolerant allocation â€” while remaining fully
 * backwards compatible with the existing sequence API.
 */
export async function createInvoice(
  businessIdInput: unknown,
  raw: Record<string, unknown>,
) {
  const businessId = validateBusinessId(businessIdInput);
  const ctx = await requireBusinessPermission(businessId, "invoices", "create");
  const business = ctx.business;
  const pricingMode = normalizePricingMode(
    str(raw.pricingMode) ?? "inclusive",
  );
  const payload = normalizeInvoicePayload(raw);
  // Validate enum-ish values that need the payload.
  const status = normalizeStatus(payload.status);
  // F4: an invoice cannot be born Paid or Cancelled. "Mark as paid" is a real
  // payment lifecycle event performed server-side via `transitionInvoiceStatus`.
  if (!(INVOICE_CREATEABLE_STATUSES as readonly string[]).includes(status)) {
    throw new ValidationError(
      "Invoices cannot be created directly as Paid or Cancelled",
    );
  }
  const fyId = validateId(raw.financialYearId, "financialYearId is required");
  const sourceDocument = normalizeSourceDocument(raw.sourceDocument);
  const invoiceDate = payload.invoiceDate;
  if (!invoiceDate) throw new ValidationError("invoiceDate is required");
  const dateObj = new Date(invoiceDate);
  if (Number.isNaN(dateObj.getTime())) throw new ValidationError("invoiceDate is not a valid date");
  // Normalize the seller state code from the Business row (own record, not the
  // client form) and the place of supply from the payload. Only numeric codes
  // drive the tax decision.
  const businessStateCode = sellerStateCode(business);
  const placeOfSupplyCode = String(payload.placeOfSupplyCode ?? "").trim();
  if (placeOfSupplyCode && !/^\d{2}$/.test(placeOfSupplyCode)) {
    throw new ValidationError("placeOfSupplyCode must be a 2-digit state code");
  }
  const taxType = resolveTaxType(businessStateCode, placeOfSupplyCode);
  // Server-side recomputation of totals. Client totals are ignored.
  const lineTotals = calculateInvoiceTotals(
    payload.items.map((it) => ({
      quantity: it.quantity,
      unitPrice: it.rate,
      gstRate: it.gstRate,
      pricingMode,
    })),
    pricingMode,
    taxType,
  );
  const subtotal = round2(lineTotals.subtotal);
  const cgst = round2(lineTotals.cgst);
  const sgst = round2(lineTotals.sgst);
  const igst = round2(lineTotals.igst);
  const totalTax = round2(lineTotals.totalTax);
  const grandTotal = round2(lineTotals.grandTotal);
  const taxableAmount = round2(lineTotals.subtotal);
  // Product ids referenced by the item lines (productId lines pull their
  // snapshot from the product master at create time).
  const productIds = [
    ...new Set(payload.items.map((it) => it.productId).filter((v): v is string => v !== null)),
  ];
  // Verify tenant ownership of all referenced masters inside the transaction.
  // Reads are parallelized and the interactive-transaction budget is raised:
  // allocation + insert spans several WAN round-trips on hosted Postgres and
  // the 5s Prisma default would abort long-running (or cold) creates.
  // Verify tenant ownership of all referenced masters (reads).
  // Reads live OUTSIDE the transaction so the transaction connection is held as
  // briefly as possible (allocation + insert only) â€” long-lived interactive
  // transactions starve the pool under concurrency on hosted Postgres. The
  // allocation + invoice insert remain a single atomic unit; the unique
  // (businessId, invoiceNumber) constraint is the backstop against duplicates.
  const [customer, fy, found, sourceQuotation, sourceEstimate] = await Promise.all([
    prisma.customer.findFirst({ where: { id: payload.customerId, businessId } }),
    prisma.financialYear.findFirst({ where: { id: fyId, businessId } }),
    productIds.length > 0
      ? prisma.product.findMany({
          where: { id: { in: productIds }, businessId },
          select: { id: true, name: true, sku: true, hsnSac: true, unit: true },
        })
      : Promise.resolve([] as {
          id: string;
          name: string;
          sku: string | null;
          hsnSac: string | null;
          unit: string | null;
        }[]),
    sourceDocument?.type === "quotation"
      ? prisma.quotation.findFirst({
          where: { id: sourceDocument.id, businessId },
          select: { id: true, status: true, convertedInvoiceId: true },
        })
      : Promise.resolve(null),
    sourceDocument?.type === "estimate"
      ? prisma.estimate.findFirst({
          where: { id: sourceDocument.id, businessId },
          select: { id: true, status: true, convertedInvoiceId: true },
        })
      : Promise.resolve(null),
  ]);
  if (!customer) throw new ResourceNotFoundError("Customer not found");
  if (!fy) throw new ResourceNotFoundError("Financial year not found");
  assertFinancialYearActive(fy);
  // F11 â€” date-owned FY authority: derive the FY from the invoice date and
  // verify it matches the client-supplied financialYearId. Never silently
  // replace the requested year; a mismatch is rejected with a 400.
  {
    const derived = await financialYearForBusinessDate(businessId, dateObj);
    if (!derived) {
      throw new ValidationError(
        `Invoice date ${invoiceDate} does not fall within any configured financial year; correct the invoice date or create the financial year first`,
      );
    }
    if (derived.id !== fy.id) {
      throw new ValidationError(
        `The financial year is derived from the invoice date: ${invoiceDate} belongs to ${derived.name}, not the requested ${fy.name}`,
      );
    }
  }
  if (found.length !== productIds.length) {
    throw new ResourceNotFoundError("One or more products were not found");
  }
  if (sourceDocument?.type === "quotation") {
    if (!sourceQuotation) throw new ResourceNotFoundError("Quotation not found");
    if (sourceQuotation.convertedInvoiceId) {
      throw new ValidationError(
        "Quotation has already been converted to an invoice",
      );
    }
  }
  if (sourceDocument?.type === "estimate") {
    if (!sourceEstimate) throw new ResourceNotFoundError("Estimate not found");
    if (sourceEstimate.convertedInvoiceId) {
      throw new ValidationError(
        "Estimate has already been converted to an invoice",
      );
    }
  }
  const productById = Object.fromEntries(found.map((p) => [p.id, p]));
  const companySnapshot = buildCompanySnapshot(companyProfileRecord(business));
  const customerSnapshot = buildCustomerSnapshot(customer);
  const vehicleSnapshot = buildVehicleSnapshot(
    payload.vehicle as Record<string, unknown> | null,
  );
  const created = await prisma.$transaction(
    async (tx) => {
      // F3: the plan's invoice ceiling is enforced server-side inside this
      // transaction (business-row lock â†’ rolling-period count â†’ check) BEFORE
      // the number is allocated and the record inserted.
      await assertCreateAllowed(tx, businessId, "invoices");
      // Conversion guard, AUTHORITATIVE and in-transaction.
      //
      // `assertCreateAllowed` above takes an exclusive lock on the Business row,
      // so every other governed create for this business is serialized behind
      // this transaction. Re-reading the SOURCE document here â€” after the lock,
      // inside the same transaction that inserts the invoice â€” is what makes
      // "already converted" a real invariant.
      //
      // The pre-transaction read above is only a fast path: two concurrent
      // conversions of the SAME source both observe `convertedInvoiceId = null`
      // there, and (before the marker was written in this transaction) both
      // would insert an invoice and consume two quota slots. Re-checking under
      // the lock lets exactly one win; the loser gets the same 400 it would
      // have received sequentially.
      if (sourceDocument) {
        if (sourceDocument.type === "quotation" && sourceQuotation) {
          const lockedQuotation = await tx.quotation.findFirst({
            where: { id: sourceQuotation.id, businessId },
            select: { convertedInvoiceId: true },
          });
          if (lockedQuotation?.convertedInvoiceId) {
            throw new ValidationError(
              "Quotation has already been converted to an invoice",
            );
          }
        }
        if (sourceDocument.type === "estimate" && sourceEstimate) {
          const lockedEstimate = await tx.estimate.findFirst({
            where: { id: sourceEstimate.id, businessId },
            select: { convertedInvoiceId: true },
          });
          if (lockedEstimate?.convertedInvoiceId) {
            throw new ValidationError(
              "Estimate has already been converted to an invoice",
            );
          }
        }
      }
      // Stock draw-down â€” AUTHORITATIVE, server-side, and in the SAME
      // transaction as the invoice insert below. Duplicate lines are aggregated
      // and each product is drawn with one conditional UPDATE, so concurrent
      // invoices cannot both take the last unit and stock can never go
      // negative. A rejection must throw so the transaction aborts and undoes
      // any decrements already applied in this loop.
      const drawDown = await drawDownInvoiceStock(
        tx,
        businessId,
        payload.items,
        productById,
      );
      if (!drawDown.ok) {
        throw new ValidationError(drawDown.message);
      }
      // Number allocation. The server is the ONLY authority for an
      // auto-generated number: it is minted here, inside the same transaction
      // as the insert, from the FY-scoped sequence. A client preview is never
      // trusted and never sent in auto mode.
      //
      // A number is only honoured when the user explicitly asked for one
      // (invoiceNumberMode === "manual" upstream). It is normalized and checked
      // for business-scoped uniqueness; a collision is a 409 and the number is
      // never silently swapped for a different one. When a manual number is
      // used the counter is still advanced past it, so a later auto create
      // cannot hand out a number that is already taken.
      const requested = payload.invoiceNumber;
      let invoiceNumber: string;
      if (requested !== undefined && String(requested).trim() !== "") {
        const parsedManual = normalizeManualInvoiceNumber(requested);
        if (!parsedManual.ok) throw new ValidationError(parsedManual.error);
        invoiceNumber = parsedManual.value;
        const clash = await tx.invoice.findFirst({
          where: { businessId, invoiceNumber },
          select: { id: true },
        });
        if (clash) {
          throw new DuplicateResourceError(
            `Invoice number "${invoiceNumber}" is already in use in this business`,
          );
        }
        // Advance the counter beyond a manually chosen number so the next auto
        // allocation cannot collide with it. Best-effort: a manual number far
        // outside the sequence still cannot be reissued, because the unique
        // (businessId, invoiceNumber) constraint is the backstop.
        const manualSeq = parseTrailingSequence(invoiceNumber);
        if (manualSeq !== null) {
          await reserveSequenceAtLeast(tx, businessId, fyId, "invoice", manualSeq, payload.prefix);
        }
      } else {
        const allocated = await allocateDocumentNumber(
          businessId,
          fyId,
          "invoice",
          payload.prefix,
          { db: tx },
        );
        invoiceNumber = buildInvoiceNumber(
          allocated.prefix,
          fy.name,
          allocated.allocated,
        );
      }
            // Resolve seller (business) branch and customer branch
      let sellerBranchId: string | null = payload.sellerBranchId || null;
      let sellerBranchRec: unknown | null = null;
      if (sellerBranchId) {
        const sb = await tx.businessBranch.findFirst({ where: { id: sellerBranchId, businessId } });
        if (!sb || !sb.isActive) throw new ValidationError('Invalid or inactive seller branch');
        sellerBranchRec = sb;
      } else {
        sellerBranchRec = await tx.businessBranch.findFirst({ where: { businessId, isDefault: true, isActive: true } });
        if (sellerBranchRec && typeof sellerBranchRec === 'object' && sellerBranchRec !== null && 'id' in sellerBranchRec) sellerBranchId = (sellerBranchRec as { id: string }).id;
      }
      let customerBranchId: string | null = payload.customerBranchId || null;
      let cbranch: unknown | null = null;
      if (customerBranchId) {
        const cb = await tx.customerBranch.findFirst({ where: { id: customerBranchId, businessId, customerId: customer.id } });
        if (!cb || !cb.isActive) throw new ValidationError('Invalid or inactive customer branch');
        cbranch = cb;
      } else {
        cbranch = await tx.customerBranch.findFirst({ where: { businessId, customerId: customer.id, isDefault: true, isActive: true } });
        if (cbranch && typeof cbranch === 'object' && cbranch !== null && 'id' in cbranch) customerBranchId = (cbranch as { id: string }).id;
      }
            const invoice = await tx.invoice.create({
      data: {
        businessId,
        financialYearId: fyId,
        invoiceNumber,
        invoiceDate: dateObj,
        customerId: customer.id,
        placeOfSupply: payload.placeOfSupply,
        placeOfSupplyCode: placeOfSupplyCode || null,
        taxType,
        status,
        pricingMode,
        subtotal,
        totalDiscount: 0,
        taxableAmount,
        cgst,
        sgst,
        igst,
        totalTax,
        grandTotal,
        notes: payload.notes,
        terms: payload.terms,
        dueDate: payload.dueDate ? new Date(payload.dueDate) : null,
        ewayBillNumber: payload.ewayBillNumber,
        ewayBillDate: payload.ewayBillDate ? new Date(payload.ewayBillDate) : null,
        customerSnapshot: customerSnapshot as Prisma.InputJsonValue,
        companySnapshot: companySnapshot as Prisma.InputJsonValue,
        vehicleSnapshot: vehicleSnapshot as Prisma.InputJsonValue,
                sellerBranchId: sellerBranchId ?? null,
        customerBranchId: customerBranchId ?? null,
        sellerBranchSnapshot: buildBusinessBranchSnapshot(sellerBranchRec as Parameters<typeof buildBusinessBranchSnapshot>[0]) as Prisma.InputJsonValue,
        customerBranchSnapshot: buildCustomerBranchSnapshot(cbranch as Parameters<typeof buildCustomerBranchSnapshot>[0]) as Prisma.InputJsonValue,
        items: {
          create: payload.items.map((it, idx) => {
            const line = lineTotals.lines[idx];
            const prod = it.productId ? productById[it.productId] : undefined;
            return {
              productId: it.productId,
              productName: it.productName || (prod ? prod.name : it.productName),
              sku: it.sku || (prod ? prod.sku : null),
              hsnSac: it.hsnSac || (prod ? prod.hsnSac : null),
              unit: it.unit || (prod ? prod.unit : "Pcs"),
              quantity: it.quantity,
              rate: it.rate,
              pricingMode,
              gstRate: it.gstRate,
              taxableAmount: line.taxable,
              cgst: line.cgst,
              sgst: line.sgst,
              igst: line.igst,
              taxAmount: line.taxAmount,
              totalAmount: line.totalAmount,
            };
          }),
        },
      },
        include: { items: true },
      });
      // The conversion marker is written in the SAME transaction as the insert.
      // That is what makes the in-transaction guard above authoritative: the
      // marker becomes visible atomically with the invoice, and is already
      // committed by the time the Business-row lock is released, so a competing
      // conversion that acquires the lock next is guaranteed to observe it.
      // (It was previously a second, separate transaction, leaving a window in
      // which a duplicate invoice could be created with no marker at all.)
      if (sourceDocument?.type === "quotation" && sourceQuotation) {
        await tx.quotation.update({
          where: { id: sourceQuotation.id },
          data: {
            status: "Accepted",
            convertedInvoiceId: invoice.id,
            convertedInvoiceNumber: invoice.invoiceNumber,
            convertedAt: new Date(),
          },
        });
      }
      if (sourceDocument?.type === "estimate" && sourceEstimate) {
        await tx.estimate.update({
          where: { id: sourceEstimate.id },
          data: {
            status: "Accepted",
            convertedInvoiceId: invoice.id,
            convertedInvoiceNumber: invoice.invoiceNumber,
            convertedAt: new Date(),
          },
        });
      }
      return invoice;
    },
    { timeout: 30000, maxWait: 30000 },
  );
  return toInvoiceJson(created);
}
/**
 * List invoices for the member's verified business, newest first.
 */
export async function listInvoices(businessIdInput: unknown) {
  const businessId = validateBusinessId(businessIdInput);
  await requireBusinessPermission(businessId, "invoices", "view");
  const rows = await prisma.invoice.findMany({
    where: { businessId },
    orderBy: { invoiceDate: "desc" },
    include: { items: true },
  });
  return rows.map(toInvoiceJson);
}
/**
 * Get one invoice by id within the member's verified business. 404 for
 * other-tenant or nonexistent ids (no disclosure).
 */
export async function getInvoice(businessIdInput: unknown, idInput: unknown) {
  const businessId = validateBusinessId(businessIdInput);
  const id = validateId(idInput);
  await requireBusinessPermission(businessId, "invoices", "view");
  const invoice = await prisma.invoice.findFirst({
    where: { id, businessId },
    include: { items: true },
  });
  if (!invoice) throw new ResourceNotFoundError("Invoice not found");
  return toInvoiceJson(invoice);
}
// ---------------------------------------------------------------------------
// PATCH — edit an existing invoice.
//
// An invoice is still a permanent accounting record: it is never deletable and
// its identity, tenant binding and sequence/conversion linkage stay engine-
// owned. But every CONTENT field is editable by a member with `invoices.edit`:
//
//   - `invoiceNumber`  — display number, validated by the shared validator and
//                        business-scoped unique (the database constraint is the
//                        concurrency backstop, P2002 -> 409).
//   - `customerId`     — re-snapshots the customer block from the CURRENT
//                        customer master (tenant-scoped). Clearing it is
//                        allowed for receiver-only (quick/cash) invoices.
//   - `invoiceDate`    — the financial year is RE-DERIVED from the date; the
//                        date must fall inside a configured financial year.
//   - `placeOfSupply` / `placeOfSupplyCode` — the tax type (CGST+SGST vs IGST)
//                        is re-derived from the seller state vs this code.
//   - `pricingMode`    — inclusive/exclusive; totals are recomputed.
//   - `notes`, `terms`, `dueDate`, `ewayBillNumber`, `ewayBillDate`, `vehicle`,
//     `sellerBranchId`, `customerBranchId` — content metadata + snapshots.
//   - `items`          — FULL line replacement (add/remove/change lines). Each
//                        line goes through the create-time item validator;
//                        product-backed lines re-snapshot from the product
//                        master, custom lines take the supplied description.
//
// Status remains a lifecycle fact owned by the dedicated /status endpoint, and
// ALL totals are recomputed server-side by the GST engine — neither is ever
// accepted from the client. Unknown/protected keys are rejected (400) rather
// than silently ignored so a stale edit form surfaces its failure.
// ---------------------------------------------------------------------------
const INVOICE_EDITABLE_KEYS = [
  "invoiceNumber",
  "items",
  "customerId",
  "invoiceDate",
  "placeOfSupply",
  "placeOfSupplyCode",
  "pricingMode",
  "notes",
  "terms",
  "dueDate",
  "ewayBillNumber",
  "ewayBillDate",
  "vehicle",
  "sellerBranchId",
  "customerBranchId",
] as const;

function parseOptionalDate(v: unknown, field: string): Date | null {
  const s = str(v);
  if (!s) return null;
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) {
    throw new ValidationError(`${field} is not a valid date`);
  }
  return d;
}

function optionalText(v: unknown, field: string): string | null {
  const s = shortText(v, field);
  return s ?? null;
}

function normalizeInvoiceUpdateItems(rawItems: unknown): NormalizedItem[] {
  // An edit uses exactly the same line validator as a create, so it can never
  // accept a value a create would reject (quantity, price, GST slab,
  // description, unit, HSN/SAC). Product-backed lines are re-snapshotted from
  // the tenant's product master after the lookup in updateInvoice.
  return normalizeInvoiceItems(rawItems);
}

export async function updateInvoice(
  businessIdInput: unknown,
  idInput: unknown,
  raw: Record<string, unknown>,
) {
  const businessId = validateBusinessId(businessIdInput);
  const id = validateId(idInput);
  const ctx = await requireBusinessPermission(businessId, "invoices", "edit");
  const business = ctx.business;
  rejectProtectedKeys(raw, INVOICE_PROTECTED_KEYS);
  // F4 — status is a lifecycle fact, transitioned ONLY through the dedicated
  // status endpoint. A forged status on PATCH is rejected outright.
  if (raw.status !== undefined) {
    throw new ValidationError(
      "Invoice status must be changed via the invoice status endpoint",
    );
  }
  // F4 — totals are ALWAYS recomputed server-side by the GST engine; a client
  // can never rewrite the stored financial outcome of an invoice.
  for (const k of INVOICE_TOTAL_KEYS) {
    if (raw[k] !== undefined) {
      throw new ValidationError(
        "Invoice totals are computed by the server and cannot be supplied",
      );
    }
  }
  // Strict allowlist: reject any field the PATCH surface does not own instead
  // of silently dropping it, so an outdated edit form cannot pretend success.
  const allowedEditKeys = new Set<string>(INVOICE_EDITABLE_KEYS);
  const unknownKeys = Object.keys(raw).filter((k) => !allowedEditKeys.has(k));
  if (unknownKeys.length > 0) {
    throw new ValidationError(
      `Unsupported invoice field${unknownKeys.length === 1 ? "" : "s"}: ${unknownKeys.join(", ")}`,
    );
  }
  if (raw.items !== undefined && !Array.isArray(raw.items)) {
    throw new ValidationError("items must be an array of invoice lines");
  }
  // Load the record scoped to the authorized business (404 for foreign/unknown,
  // no existence disclosure). An empty PATCH is a harmless no-op.
  const existing = await prisma.invoice.findFirst({
    where: { id, businessId },
    include: { items: true },
  });
  if (!existing) throw new ResourceNotFoundError("Invoice not found");
  const has = (k: string) => raw[k] !== undefined;
  if (Object.keys(raw).length === 0) return toInvoiceJson(existing);

  // ---- invoice number -----------------------------------------------------
  let nextNumber = existing.invoiceNumber;
  if (has("invoiceNumber")) {
    const parsed = normalizeManualInvoiceNumber(raw.invoiceNumber);
    if (!parsed.ok) throw new ValidationError(parsed.error);
    nextNumber = parsed.value;
  }
  // Business-scoped uniqueness. The explicit pre-check gives a clear user
  // error for the common sequential-UI case; the database unique constraint
  // on (businessId, invoiceNumber) is the authoritative race backstop.
  if (nextNumber !== existing.invoiceNumber) {
    const duplicate = await prisma.invoice.findFirst({
      where: { id: { not: id }, businessId, invoiceNumber: nextNumber },
      select: { id: true },
    });
    if (duplicate) {
      throw new DuplicateResourceError(
        "An invoice with this number already exists in this business",
      );
    }
  }

  // ---- customer (re-snapshot from the current master) ---------------------
  let nextCustomerId = existing.customerId;
  let nextCustomerSnapshot: unknown = existing.customerSnapshot;
  let customerChanged = false;
  if (has("customerId")) {
    const requestedCustomerId = str(raw.customerId);
    if (!requestedCustomerId) {
      nextCustomerId = null;
      nextCustomerSnapshot = {};
      customerChanged = existing.customerId !== null;
    } else {
      const cid = validateId(requestedCustomerId, "customerId is invalid");
      if (cid !== existing.customerId) {
        const customer = await prisma.customer.findFirst({
          where: { id: cid, businessId },
        });
        if (!customer) throw new ResourceNotFoundError("Customer not found");
        nextCustomerId = customer.id;
        nextCustomerSnapshot = buildCustomerSnapshot(customer);
        customerChanged = true;
      }
    }
  }

  // ---- invoice date -> financial year (the date owns the FY) --------------
  let nextInvoiceDate = existing.invoiceDate;
  let nextFinancialYearId = existing.financialYearId;
  if (has("invoiceDate")) {
    const rawDate = str(raw.invoiceDate);
    if (!rawDate) throw new ValidationError("invoiceDate is required");
    const dateObj = new Date(rawDate);
    if (Number.isNaN(dateObj.getTime())) {
      throw new ValidationError("invoiceDate is not a valid date");
    }
    const derived = await financialYearForBusinessDate(businessId, dateObj);
    if (!derived) {
      throw new ValidationError(
        `Invoice date ${rawDate} does not fall within any configured financial year; create the financial year first`,
      );
    }
    nextInvoiceDate = dateObj;
    nextFinancialYearId = derived.id;
  }

  // ---- place of supply -> tax type ---------------------------------------
  const nextPlaceOfSupply = has("placeOfSupply")
    ? (str(raw.placeOfSupply) ?? null)
    : existing.placeOfSupply;
  let nextPlaceOfSupplyCode = existing.placeOfSupplyCode;
  if (has("placeOfSupplyCode")) {
    const code = str(raw.placeOfSupplyCode) ?? "";
    if (code && !/^\d{2}$/.test(code)) {
      throw new ValidationError(
        "placeOfSupplyCode must be a 2-digit state code",
      );
    }
    nextPlaceOfSupplyCode = code || null;
  }
  const nextTaxType = resolveTaxType(
    sellerStateCode(business),
    nextPlaceOfSupplyCode ?? "",
  );

  // ---- pricing mode ------------------------------------------------------
  const nextPricingMode = has("pricingMode")
    ? normalizePricingMode(str(raw.pricingMode) ?? "")
    : (existing.pricingMode as PricingModeT);

  // ---- branches (validate + re-snapshot) ---------------------------------
  let nextSellerBranchId = existing.sellerBranchId;
  let nextSellerBranchSnapshot: unknown = existing.sellerBranchSnapshot;
  if (has("sellerBranchId")) {
    const bid = str(raw.sellerBranchId);
    if (!bid) {
      nextSellerBranchId = null;
      nextSellerBranchSnapshot = {};
    } else {
      const branch = await prisma.businessBranch.findFirst({
        where: { id: bid, businessId },
      });
      if (!branch || !branch.isActive) {
        throw new ValidationError("Invalid or inactive seller branch");
      }
      nextSellerBranchId = branch.id;
      nextSellerBranchSnapshot = buildBusinessBranchSnapshot(branch);
    }
  }
  let nextCustomerBranchId = existing.customerBranchId;
  let nextCustomerBranchSnapshot: unknown = existing.customerBranchSnapshot;
  if (has("customerBranchId")) {
    const bid = str(raw.customerBranchId);
    if (!bid) {
      nextCustomerBranchId = null;
      nextCustomerBranchSnapshot = {};
    } else {
      if (!nextCustomerId) {
        throw new ValidationError(
          "Select a customer before assigning a customer branch",
        );
      }
      const branch = await prisma.customerBranch.findFirst({
        where: { id: bid, businessId, customerId: nextCustomerId },
      });
      if (!branch || !branch.isActive) {
        throw new ValidationError("Invalid or inactive customer branch");
      }
      nextCustomerBranchId = branch.id;
      nextCustomerBranchSnapshot = buildCustomerBranchSnapshot(branch);
    }
  }

  // ---- line items + totals (always engine-computed) ----------------------
  const totalsNeedRefresh =
    has("items") ||
    nextPricingMode !== existing.pricingMode ||
    nextTaxType !== existing.taxType;
  let itemEdit: {
    createRows: Prisma.InvoiceItemCreateWithoutInvoiceInput[];
    subtotal: number;
    taxableAmount: number;
    cgst: number;
    sgst: number;
    igst: number;
    totalTax: number;
    grandTotal: number;
  } | null = null;
  if (totalsNeedRefresh) {
    let lines: NormalizedItem[];
    if (has("items")) {
      const normalizedItems = normalizeInvoiceUpdateItems(raw.items);
      const productIds = [
        ...new Set(
          normalizedItems
            .map((it) => it.productId)
            .filter((v): v is string => v !== null),
        ),
      ];
      const found =
        productIds.length > 0
          ? await prisma.product.findMany({
              where: { id: { in: productIds }, businessId },
              select: {
                id: true,
                name: true,
                sku: true,
                hsnSac: true,
                unit: true,
                gstRate: true,
              },
            })
          : [];
      if (found.length !== productIds.length) {
        throw new ResourceNotFoundError("One or more products were not found");
      }
      const productById = new Map(found.map((p) => [p.id, p]));
      lines = normalizedItems.map((it) => {
        if (!it.productId) return it;
        const prod = productById.get(it.productId);
        if (!prod) {
          throw new ResourceNotFoundError(
            "One or more products were not found",
          );
        }
        return {
          ...it,
          productName: prod.name,
          sku: prod.sku ?? null,
          hsnSac: prod.hsnSac ?? null,
          unit: prod.unit ?? "Pcs",
          gstRate: Number(prod.gstRate),
        };
      });
    } else {
      // No line edit: reuse the stored line snapshots, but recompute the split
      // for the (possibly) new pricing mode / tax type.
      lines = existing.items.map((it) => ({
        productId: it.productId,
        productName: it.productName,
        sku: it.sku ?? null,
        hsnSac: it.hsnSac ?? null,
        unit: it.unit ?? "Pcs",
        quantity: Number(it.quantity),
        rate: Number(it.rate),
        gstRate: Number(it.gstRate),
      }));
    }
    const lineTotals = calculateInvoiceTotals(
      lines.map((it) => ({
        quantity: it.quantity,
        unitPrice: it.rate,
        gstRate: it.gstRate,
      })),
      nextPricingMode,
      nextTaxType,
    );
    const createRows = lines.map((it, idx) => {
      const line = lineTotals.lines[idx];
      return {
        productId: it.productId,
        productName: it.productName || "ITEM",
        sku: it.sku,
        hsnSac: it.hsnSac,
        unit: it.unit || "Pcs",
        quantity: it.quantity,
        rate: it.rate,
        pricingMode: nextPricingMode,
        gstRate: it.gstRate,
        taxableAmount: line.taxable,
        cgst: line.cgst,
        sgst: line.sgst,
        igst: line.igst,
        taxAmount: line.taxAmount,
        totalAmount: line.totalAmount,
      };
    });
    itemEdit = {
      createRows,
      subtotal: round2(lineTotals.subtotal),
      taxableAmount: round2(lineTotals.subtotal),
      cgst: round2(lineTotals.cgst),
      sgst: round2(lineTotals.sgst),
      igst: round2(lineTotals.igst),
      totalTax: round2(lineTotals.totalTax),
      grandTotal: round2(lineTotals.grandTotal),
    };
  }

  try {
    const updated = await prisma.$transaction(
      async (tx) => {
        // Strict allowlist: the update data is built ONLY from validated values
        // and engine-computed totals — never a spread of the request body.
        const data: Prisma.InvoiceUncheckedUpdateInput = {};
        if (nextNumber !== existing.invoiceNumber) {
          data.invoiceNumber = nextNumber;
        }
        if (customerChanged) {
          data.customerId = nextCustomerId;
          data.customerSnapshot = nextCustomerSnapshot as Prisma.InputJsonValue;
        }
        if (nextFinancialYearId !== existing.financialYearId) {
          data.financialYearId = nextFinancialYearId;
        }
        if (has("invoiceDate")) data.invoiceDate = nextInvoiceDate;
        if (has("placeOfSupply")) data.placeOfSupply = nextPlaceOfSupply;
        if (has("placeOfSupplyCode")) {
          data.placeOfSupplyCode = nextPlaceOfSupplyCode;
        }
        if (nextTaxType !== existing.taxType) data.taxType = nextTaxType;
        if (nextPricingMode !== existing.pricingMode) {
          data.pricingMode = nextPricingMode;
        }
        if (has("notes")) data.notes = optionalText(raw.notes, "notes");
        if (has("terms")) data.terms = optionalText(raw.terms, "terms");
        if (has("dueDate")) {
          data.dueDate = parseOptionalDate(raw.dueDate, "dueDate");
        }
        if (has("ewayBillNumber")) {
          data.ewayBillNumber = optionalText(
            raw.ewayBillNumber,
            "ewayBillNumber",
          );
        }
        if (has("ewayBillDate")) {
          data.ewayBillDate = parseOptionalDate(raw.ewayBillDate, "ewayBillDate");
        }
        if (has("vehicle")) {
          data.vehicleSnapshot = buildVehicleSnapshot(
            (raw.vehicle ?? null) as Record<string, unknown> | null,
          ) as Prisma.InputJsonValue;
        }
        if (has("sellerBranchId")) {
          data.sellerBranchId = nextSellerBranchId;
          data.sellerBranchSnapshot =
            nextSellerBranchSnapshot as Prisma.InputJsonValue;
        }
        if (has("customerBranchId")) {
          data.customerBranchId = nextCustomerBranchId;
          data.customerBranchSnapshot =
            nextCustomerBranchSnapshot as Prisma.InputJsonValue;
        }
        if (itemEdit) {
          data.subtotal = itemEdit.subtotal;
          data.taxableAmount = itemEdit.taxableAmount;
          data.cgst = itemEdit.cgst;
          data.sgst = itemEdit.sgst;
          data.igst = itemEdit.igst;
          data.totalTax = itemEdit.totalTax;
          data.grandTotal = itemEdit.grandTotal;
          data.items = {
            deleteMany: {},
            create: itemEdit.createRows,
          };
        }
        return tx.invoice.update({
          where: { id },
          data,
          include: { items: true },
        });
      },
      { timeout: 30000, maxWait: 30000 },
    );
    return toInvoiceJson(updated);
  } catch (err) {
    if (
      err instanceof Prisma.PrismaClientKnownRequestError &&
      err.code === "P2002"
    ) {
      throw new DuplicateResourceError(
        "An invoice with this number already exists in this business",
      );
    }
    throw err;
  }
}
// ---------------------------------------------------------------------------
// PATCH .../status â€” the ONLY server-side lifecycle path that changes invoice
// status (F4). The browser can never write the status field directly:
//
//   Draft    -> Pending     (issue)
//   Pending  -> Paid        (record payment)
//   Pending  -> Overdue     (aging, server/compliance flow)
//   Pending  -> Cancelled   (void an unpaid issued invoice)
//   Overdue  -> Paid        (record payment)
//   Overdue  -> Pending     (reopen after missed window)
//   Overdue  -> Cancelled   (void an unpaid overdue invoice)
//   Paid     -> (terminal)  no transitions
//   Cancelled-> (terminal)  no transitions
//
// Transitions are server-authoritative: an allowed edge only ever moves the
// status FORWARD on the lifecycle and requires `invoices.edit` â€” the same gate
// that guards editing any invoice. Unpermitted edges are a 409 (state conflict).
// ---------------------------------------------------------------------------
// The matrix itself is imported from the shared, dependency-free module so the
// Invoice status select in the UI and this service read one definition and
// cannot drift. Its VALUES are unchanged from the previous local literal.
const INVOICE_STATUS_TRANSITIONS: Record<string, readonly string[]> =
  SHARED_INVOICE_STATUS_TRANSITIONS;
export async function transitionInvoiceStatus(
  businessIdInput: unknown,
  idInput: unknown,
  requestedStatus: unknown,
) {
  const businessId = validateBusinessId(businessIdInput);
  const id = validateId(idInput);
  await requireBusinessPermission(businessId, "invoices", "edit");
  const target = normalizeStatus(str(requestedStatus) ?? "");
  const existing = await prisma.invoice.findFirst({
    where: { id, businessId },
    select: { id: true, status: true },
  });
  if (!existing) throw new ResourceNotFoundError("Invoice not found");
  const allowed = INVOICE_STATUS_TRANSITIONS[existing.status];
  if (!allowed.includes(target)) {
    throw new ConflictError(
      `Invoice cannot transition from ${existing.status} to ${target}`,
    );
  }
  const updated = await prisma.invoice.update({
    where: { id },
    data: { status: target },
    include: { items: true },
  });
  return toInvoiceJson(updated);
}
// ---------------------------------------------------------------------------
// DELETE â€” NEVER. Invoices are accounting records and are not deletable in
// ANY status, by ANY user, through ANY API.
//
// This supersedes the earlier policy, which permitted physical removal of a
// Draft invoice. A draft is still a numbered, financial-year-scoped document
// that has already consumed an invoice number from its DocumentSequence, so
// removing it leaves a permanent gap in an auditable numbering run.
//
// The route is kept (rather than removed) for API compatibility, but it can
// only ever reach this rejection: `prisma.invoice.delete` and `deleteMany` are
// NOT called from anywhere in the application. Correcting a mistake is done by
// the status lifecycle (Draft -> Pending -> Paid / Cancelled), never by
// erasing the row.
//
// Authorization is still evaluated FIRST, so an unauthenticated caller gets
// 401 and a caller without `invoices.delete` on the business gets 403 â€” the
// same as before. Only an authorized caller reaches the 409.
// ---------------------------------------------------------------------------
export async function deleteInvoice(businessIdInput: unknown, idInput: unknown) {
  const businessId = validateBusinessId(businessIdInput);
  validateId(idInput);
  await requireBusinessPermission(businessId, "invoices", "delete");
  throw new ConflictError(
    "Invoices cannot be deleted. Correct the invoice with its status (for example, cancel it) instead.",
  );
}