"use client";

import { http } from "@/lib/api-client";
import { localDateString } from "@/lib/dates";
import type { Invoice, CompanyProfile, PricingMode, BranchSnapshot } from "@/types";

export interface InvoiceBackendItemInput {
  productId?: string;
  description: string;
  quantity: number;
  unit?: string;
  rate: number;
  gstRate: number;
  sku?: string;
  hsnSac?: string;
}

export interface InvoiceBackendInput {
  customerId: string;
  financialYearId: string;
  items: InvoiceBackendItemInput[];
  invoiceDate: string;
  status: Invoice["status"];
  pricingMode: PricingMode;
  invoiceNumber?: string;
  notes?: string;
  terms?: string;
  placeOfSupply?: string;
  placeOfSupplyCode?: string;
  prefix?: string;
  company?: Record<string, unknown> | null;
  vehicle?: {
    vehicleNumber?: string;
    driverName?: string;
    status?: string;
  } | null;
  dueDate?: string;
  ewayBillNumber?: string;
  ewayBillDate?: string;
  sellerBranchId?: string;
  customerBranchId?: string;
  sourceDocument?: { type: "quotation" | "estimate"; id: string };
}

export interface InvoiceBackendItem {
  id: string;
  productId: string | null;
  productName: string;
  sku: string | null;
  hsnSac: string | null;
  unit: string | null;
  quantity: number;
  rate: number;
  pricingMode: string;
  gstRate: number;
  taxableAmount: number;
  cgst: number;
  sgst: number;
  igst: number;
  taxAmount: number;
  totalAmount: number;
}

export interface InvoiceBackendJson {
  id: string;
  businessId: string;
  financialYearId: string;
  invoiceNumber: string;
  invoiceDate: string;
  customerId: string | null;
  placeOfSupply: string | null;
  placeOfSupplyCode: string | null;
  taxType: string;
  status: string;
  pricingMode: string;
  subtotal: number;
  totalDiscount: number;
  taxableAmount: number;
  cgst: number;
  sgst: number;
  igst: number;
  totalTax: number;
  grandTotal: number;
  notes: string | null;
  terms: string | null;
  dueDate: string | null;
  ewayBillNumber: string | null;
  ewayBillDate: string | null;
  customer: Record<string, string> | null;
  company: Record<string, string> | null;
  vehicle: Record<string, string> | null;
  sellerBranchId: string | null;
  customerBranchId: string | null;
  sellerBranch: Record<string, string> | null;
  customerBranch: Record<string, string> | null;
  items: InvoiceBackendItem[];
  createdAt: string;
  updatedAt: string;
}

export interface InvoiceCreateContext {
  financialYearId: string;
  prefix?: string;
  company?: CompanyProfile | null;
}

/** Frontend Invoice (built by the create modal / conversion) -> backend payload. */
export function toBackendInput(
  invoice: Omit<Invoice, "id">,
  ctx: InvoiceCreateContext,
): InvoiceBackendInput {
  // `invoiceNumber` is OPTIONAL and is included only when the user explicitly
  // typed one. In auto mode the field is empty here, which tells the server to
  // allocate the authoritative number inside the create transaction. Sending a
  // preview value would (a) re-introduce the stale-number class of bug and
  // (b) give the client a say it must not have.
  const requestedNumber = invoice.invoiceNumber?.trim();
  return {
    ...(requestedNumber ? { invoiceNumber: requestedNumber } : {}),
    customerId: invoice.customerId,
    financialYearId: ctx.financialYearId,
    items: invoice.items.map((it) => ({
      productId: it.productId,
      description: it.description,
      quantity: it.quantity,
      unit: it.unit || "Pcs",
      rate: it.unitPrice,
      gstRate: it.gstRate,
      hsnSac: it.hsnSac || undefined,
    })),
    invoiceDate: invoice.date || localDateString(),
    status: invoice.status,
    pricingMode: invoice.pricingMode,
    notes: invoice.notes || undefined,
    terms: ctx.company?.invoiceTerms || undefined,
    placeOfSupply: invoice.placeOfSupply || undefined,
    placeOfSupplyCode: invoice.placeOfSupplyCode || undefined,
    prefix: ctx.prefix || "INV",
    company: ctx.company ? { ...ctx.company } : null,
    vehicle: invoice.vehicle || null,
    dueDate: invoice.dueDate || undefined,
    ewayBillNumber: invoice.ewayBillNumber || undefined,
    ewayBillDate: invoice.ewayBillDate || undefined,
    // Explicit branch ids when the form selected one. An omitted value lets the
    // server fall back to the business/customer default branch, exactly as it
    // does for invoices that never had a branch selector.
    sellerBranchId: invoice.sellerBranchId || undefined,
    customerBranchId: invoice.customerBranchId || undefined,
  };
}

/**
 * Copy a stored branch snapshot into the client type without inventing values.
 * Absent/empty snapshots stay `undefined` so pre-branch invoices render exactly
 * as they did before branch support.
 */
function toBranchSnapshot(
  value: Record<string, string> | null | undefined,
): BranchSnapshot | undefined {
  if (!value || typeof value !== "object") return undefined;
  const out: BranchSnapshot = {};
  for (const [key, raw] of Object.entries(value)) {
    if (typeof raw === "string" && raw.trim() !== "") {
      (out as Record<string, string>)[key] = raw;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Backend InvoiceJson -> frontend Invoice shape. */
export function fromBackendInvoice(inv: InvoiceBackendJson): Invoice {
  const cust = (inv.customer ?? {}) as Record<string, string>;
  const veh = (inv.vehicle ?? {}) as Record<string, string>;
  return {
    id: inv.id,
    invoiceNumber: inv.invoiceNumber,
    customerId: inv.customerId ?? "",
    customerName: cust.name ?? "",
    customerGstin: cust.gstin,
    customerAddress: cust.address,
    customerPhone: cust.phone,
    sellerBranchId: inv.sellerBranchId ?? undefined,
    customerBranchId: inv.customerBranchId ?? undefined,
    sellerBranch: toBranchSnapshot(inv.sellerBranch),
    customerBranch: toBranchSnapshot(inv.customerBranch),
    date: (inv.invoiceDate || "").split("T")[0],
    dueDate: inv.dueDate ? inv.dueDate.split("T")[0] : "",
    placeOfSupply: inv.placeOfSupply ?? undefined,
    placeOfSupplyCode: inv.placeOfSupplyCode ?? undefined,
    vehicle:
      veh.vehicleNumber || veh.driverName
        ? {
            vehicleNumber: veh.vehicleNumber,
            driverName: veh.driverName,
            status: veh.status,
          }
        : undefined,
    items: (inv.items ?? []).map((it) => ({
      id: it.id,
      productId: it.productId ?? undefined,
      description: it.productName ?? "Item",
      hsnSac: it.hsnSac ?? undefined,
      quantity: it.quantity,
      unit: it.unit ?? "Pcs",
      unitPrice: it.rate,
      taxableAmount: it.taxableAmount,
      gstRate: it.gstRate,
      taxAmount: it.taxAmount,
      totalAmount: it.totalAmount,
    })),
    subtotal: inv.subtotal,
    cgst: inv.cgst,
    sgst: inv.sgst,
    igst: inv.igst,
    totalTax: inv.totalTax,
    grandTotal: inv.grandTotal,
    status: inv.status as Invoice["status"],
    pricingMode: inv.pricingMode as PricingMode,
    notes: inv.notes ?? undefined,
    terms: inv.terms ?? undefined,
    ewayBillNumber: inv.ewayBillNumber ?? undefined,
    ewayBillDate: inv.ewayBillDate ? inv.ewayBillDate.split("T")[0] : undefined,
  };
}

/** One editable line on an existing invoice. */
export interface InvoiceUpdateLineInput {
  productId?: string;
  description: string;
  quantity: number;
  rate: number;
  gstRate: number;
  unit?: string;
  hsnSac?: string;
}

/** Full PATCH payload for editing an existing invoice. Totals, status and the
 * identity/snapshot plumbing stay server-owned; everything else is content. */
export interface InvoiceUpdateInput {
  invoiceNumber?: string;
  customerId?: string;
  invoiceDate?: string;
  dueDate?: string | null;
  placeOfSupply?: string;
  placeOfSupplyCode?: string;
  pricingMode?: PricingMode;
  notes?: string;
  terms?: string;
  vehicle?: {
    vehicleNumber?: string;
    driverName?: string;
    status?: string;
  } | null;
  ewayBillNumber?: string;
  ewayBillDate?: string;
  sellerBranchId?: string;
  customerBranchId?: string;
  items?: InvoiceUpdateLineInput[];
}

/** Frontend Invoice -> the full edit patch. Snapshot fields and totals are
 * intentionally excluded: the server re-derives the customer/branch/vehicle
 * snapshots from the masters and recomputes every total with the GST engine. */
export function toUpdateInput(invoice: Invoice): InvoiceUpdateInput {
  const out: InvoiceUpdateInput = {
    customerId: invoice.customerId || "",
    invoiceDate: invoice.date,
    dueDate: invoice.dueDate || null,
    placeOfSupply: invoice.placeOfSupply || "",
    placeOfSupplyCode: invoice.placeOfSupplyCode || "",
    pricingMode: invoice.pricingMode,
    notes: invoice.notes ?? "",
    vehicle: invoice.vehicle ?? null,
    ewayBillNumber: invoice.ewayBillNumber ?? "",
    ewayBillDate: invoice.ewayBillDate ?? "",
    // An empty string explicitly clears the branch; the server re-resolves and
    // re-snapshots a non-empty id, rejecting one that is not active/owned.
    sellerBranchId: invoice.sellerBranchId ?? "",
    customerBranchId: invoice.customerBranchId ?? "",
    items: invoice.items.map((it) => ({
      productId: it.productId ?? undefined,
      description: it.description,
      quantity: it.quantity,
      rate: it.unitPrice,
      gstRate: it.gstRate,
      unit: it.unit,
      hsnSac: it.hsnSac,
    })),
  };
  if (invoice.invoiceNumber?.trim()) out.invoiceNumber = invoice.invoiceNumber;
  if (invoice.terms !== undefined) out.terms = invoice.terms;
  return out;
}

export const invoicesApi = {
  list: (businessId: string) =>
    http.get<{ invoices: InvoiceBackendJson[]; count: number }>("/api/invoices", {
      businessId,
    }),
  create: (businessId: string, input: InvoiceBackendInput) =>
    http.post<{ invoice: InvoiceBackendJson }>("/api/invoices", input, {
      businessId,
    }),
  get: (businessId: string, id: string) =>
    http.get<{ invoice: InvoiceBackendJson }>(`/api/invoices/${id}`, {
      businessId,
    }),
  update: (
    businessId: string,
    id: string,
    input: InvoiceUpdateInput,
  ) =>
    http.patch<{ invoice: InvoiceBackendJson }>(`/api/invoices/${id}`, input, {
      businessId,
    }),
  // Authoritative lifecycle move (the existing /status route). `status` is a
  // requested destination; the server validates the edge against
  // INVOICE_STATUS_TRANSITIONS.
  transitionStatus: (businessId: string, id: string, status: Invoice["status"]) =>
    http.patch<{ invoice: InvoiceBackendJson }>(
      `/api/invoices/${id}/status`,
      { status },
      { businessId },
    ),
  remove: (businessId: string, id: string) =>
    http.del<{ id: string }>(`/api/invoices/${id}`, { businessId }),
};