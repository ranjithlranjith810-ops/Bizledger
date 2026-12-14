// Invoice branch DTO + GST PDF — DB-free tests.
//
// Proves three things without a database or HTTP:
//   1. fromBackendInvoice() maps the stored branch ids/snapshots into the
//      shared client type and leaves pre-branch invoices untouched.
//   2. renderGstInvoicePdf() WRITES the historical snapshot values into the
//      PDF (seller branch block + customer ship-to block).
//   3. Rendering never reaches for live branch rows: the PDF module imports no
//      Prisma/branch service, and the invoice DTO maps the *Snapshot fields.
//
// Run with:
//   npx tsx src/__tests__/invoice-branch-pdf.test.ts

import { inflateSync } from "node:zlib";
import fs from "node:fs";
import path from "node:path";
import type { CompanyProfile, Invoice } from "@/types";
import { fromBackendInvoice, type InvoiceBackendJson } from "@/lib/api/invoices";
import { renderGstInvoicePdf } from "@/lib/invoice/gst-invoice-pdf";

let passed = 0;
let failed = 0;
const failures: string[] = [];

function check(label: string, ok: boolean, detail = "") {
  if (ok) {
    passed++;
    console.log(`PASS  ${label}`);
  } else {
    failed++;
    failures.push(label);
    console.log(`FAIL  ${label}${detail ? ` :: ${detail}` : ""}`);
  }
}

const read = (rel: string) =>
  fs.readFileSync(path.resolve(process.cwd(), rel), "utf8").replace(/\r\n/g, "\n");

/**
 * pdf-lib compresses content streams; inflate every Flate stream and decode the
 * hex-encoded text runs (`<...> Tj`) that pdf-lib emits for drawn text, so the
 * page copy can be searched as plain ASCII.
 */
function pdfText(bytes: Uint8Array): string {
  const buf = Buffer.from(bytes);
  const parts: string[] = [];
  let cursor = 0;
  while (cursor < buf.length) {
    const streamAt = buf.indexOf("stream", cursor);
    if (streamAt === -1) break;
    let start = streamAt + "stream".length;
    if (buf[start] === 0x0d) start++;
    if (buf[start] === 0x0a) start++;
    const end = buf.indexOf("endstream", start);
    if (end === -1) break;
    try {
      const decoded = inflateSync(buf.subarray(start, end)).toString("latin1");
      parts.push(decoded);
      for (const match of decoded.matchAll(/<([0-9A-Fa-f]{2,})>/g)) {
        const hex = match[1];
        if (hex.length % 2 !== 0) continue;
        parts.push(Buffer.from(hex, "hex").toString("latin1"));
      }
    } catch {
      // Not a Flate stream (fonts/images) — ignore.
    }
    cursor = end + "endstream".length;
  }
  return parts.join("\n");
}

const COMPANY: CompanyProfile = {
  companyName: "Ledger Works Pvt Ltd",
  businessType: "Manufacturing",
  ownerName: "Test Owner",
  mobile: "9000000000",
  email: "billing@ledger.test",
  website: "https://ledger.test",
  streetAddress: "Old Company Street",
  addressLine1: "Old Company Street",
  city: "Coimbatore",
  state: "Tamil Nadu",
  pincode: "641001",
  country: "India",
  gstin: "33AAAAA0000A1Z5",
  pan: "AAAAA0000A",
  gstRegistered: "registered",
  bankName: "Test Bank",
  accountNumber: "000123456789",
  ifscCode: "TEST0000001",
  invoiceTerms: "Payment due within 15 days.",
  invoicePrefix: "INV",
  invoiceStartingNumber: 1,
};

function baseInvoice(overrides: Partial<Invoice> = {}): Invoice {
  return {
    id: "inv_test_1",
    invoiceNumber: "INV/26-27/001",
    customerId: "cust_1",
    customerName: "Sunrise Traders",
    customerGstin: "33BBBBB0000B1Z5",
    customerAddress: "Old Customer Road, Chennai, 600002",
    customerPhone: "9111111111",
    date: "2026-09-23",
    dueDate: "2026-10-08",
    placeOfSupply: "Tamil Nadu",
    placeOfSupplyCode: "33",
    items: [
      {
        id: "line_1",
        description: "Widget",
        hsnSac: "1001",
        quantity: 2,
        unit: "Pcs",
        unitPrice: 500,
        taxableAmount: 1000,
        gstRate: 18,
        taxAmount: 180,
        totalAmount: 1180,
      },
    ],
    subtotal: 1000,
    cgst: 90,
    sgst: 90,
    igst: 0,
    totalTax: 180,
    grandTotal: 1180,
    status: "Pending",
    pricingMode: "inclusive",
    ...overrides,
  };
}

function backendJson(overrides: Partial<InvoiceBackendJson> = {}): InvoiceBackendJson {
  return {
    id: "inv_test_1",
    businessId: "biz_1",
    financialYearId: "fy_1",
    invoiceNumber: "INV/26-27/001",
    invoiceDate: "2026-09-23T00:00:00.000Z",
    customerId: "cust_1",
    placeOfSupply: "Tamil Nadu",
    placeOfSupplyCode: "33",
    taxType: "intrastate",
    status: "Pending",
    pricingMode: "inclusive",
    subtotal: 1000,
    totalDiscount: 0,
    taxableAmount: 1000,
    cgst: 90,
    sgst: 90,
    igst: 0,
    totalTax: 180,
    grandTotal: 1180,
    notes: null,
    terms: null,
    dueDate: "2026-10-08T00:00:00.000Z",
    ewayBillNumber: null,
    ewayBillDate: null,
    customer: { name: "Sunrise Traders", gstin: "33BBBBB0000B1Z5", address: "Old Customer Road" },
    company: { name: "Ledger Works Pvt Ltd" },
    vehicle: null,
    sellerBranchId: null,
    customerBranchId: null,
    sellerBranch: null,
    customerBranch: null,
    items: [
      {
        id: "line_1",
        productId: null,
        productName: "Widget",
        sku: null,
        hsnSac: "1001",
        unit: "Pcs",
        quantity: 2,
        rate: 500,
        pricingMode: "inclusive",
        gstRate: 18,
        taxableAmount: 1000,
        cgst: 90,
        sgst: 90,
        igst: 0,
        taxAmount: 180,
        totalAmount: 1180,
      },
    ],
    createdAt: "2026-09-23T00:00:00.000Z",
    updatedAt: "2026-09-23T00:00:00.000Z",
    ...overrides,
  };
}

const SELLER_BRANCH = {
  name: "Chennai Depot",
  code: "CHN",
  addressLine1: "12 Harbour Road",
  city: "Chennai",
  state: "Tamil Nadu",
  stateCode: "33",
  pincode: "600001",
  country: "India",
  gstin: "33ABCDE1234F1Z5",
  phone: "9444444444",
};
const CUSTOMER_BRANCH = {
  name: "Ship To Chennai",
  code: "S1",
  addressLine1: "88 Port Avenue",
  city: "Chennai",
  state: "Tamil Nadu",
  pincode: "600003",
  gstin: "33CCCCC0000C1Z5",
  phone: "9555555555",
};

async function main(): Promise<void> {
  // ---------------------------------------------------------------- DTO mapping
  const withBranches = fromBackendInvoice(
    backendJson({
      sellerBranchId: "br_seller",
      customerBranchId: "br_customer",
      sellerBranch: SELLER_BRANCH,
      customerBranch: CUSTOMER_BRANCH,
    }),
  );
  check("DTO maps the seller branch id", withBranches.sellerBranchId === "br_seller");
  check("DTO maps the customer branch id", withBranches.customerBranchId === "br_customer");
  check("DTO maps the seller snapshot name", withBranches.sellerBranch?.name === "Chennai Depot");
  check("DTO maps the customer snapshot name", withBranches.customerBranch?.name === "Ship To Chennai");

  const oldInvoice = fromBackendInvoice(backendJson());
  check("pre-branch invoice has no branch ids", oldInvoice.sellerBranchId === undefined && oldInvoice.customerBranchId === undefined);
  check("pre-branch invoice has no branch snapshots", oldInvoice.sellerBranch === undefined && oldInvoice.customerBranch === undefined);

  const filtered = fromBackendInvoice(
    backendJson({ sellerBranch: { name: "", gstin: "33ABCDE1234F1Z5" } as Record<string, string> }),
  );
  check("empty snapshot strings are dropped", filtered.sellerBranch?.name === undefined && filtered.sellerBranch?.gstin === "33ABCDE1234F1Z5");

  // ------------------------------------------------------------ source contract
  const service = read("src/lib/invoice/invoice-service.ts");
  check(
    "invoice DTO maps the stored snapshot fields (never a live branch join)",
    /sellerBranchId: i\.sellerBranchId/.test(service) &&
      /customerBranchId: i\.customerBranchId/.test(service) &&
      /sellerBranch: i\.sellerBranchSnapshot/.test(service) &&
      /customerBranch: i\.customerBranchSnapshot/.test(service),
  );
  const pdfSource = read("src/lib/invoice/gst-invoice-pdf.ts");
  check(
    "PDF renderer takes branch data from the invoice, not from Prisma/branch services",
    !/from ["']@\/lib\/prisma/.test(pdfSource) &&
      !/branch-service/.test(pdfSource) &&
      /invoice\.sellerBranch/.test(pdfSource) &&
      /invoice\.customerBranch/.test(pdfSource),
  );

  // -------------------------------------------------------------- PDF: populated
  const populated = await renderGstInvoicePdf(
    baseInvoice({ sellerBranch: SELLER_BRANCH, customerBranch: CUSTOMER_BRANCH }),
    COMPANY,
  );
  const populatedText = pdfText(populated);
  check("PDF with branches is a valid PDF", Buffer.from(populated).subarray(0, 5).toString() === "%PDF-");
  check("PDF renders the seller branch name", populatedText.includes("Chennai Depot"));
  check("PDF renders the seller branch address", populatedText.includes("12 Harbour Road"));
  check("PDF renders the seller branch GSTIN", populatedText.includes("33ABCDE1234F1Z5"));
  check("PDF renders the branch shipping address", populatedText.includes("Ship To Chennai"));
  check("PDF renders the customer branch address", populatedText.includes("88 Port Avenue"));
  check("PDF renders the customer branch GSTIN", populatedText.includes("33CCCCC0000C1Z5"));

  // --------------------------------------------------------------- PDF: legacy
  const legacy = await renderGstInvoicePdf(baseInvoice(), COMPANY);
  const legacyText = pdfText(legacy);
  check("PDF without snapshots still renders the company address", legacyText.includes("Old Company Street"));
  check("PDF without snapshots renders the customer address", legacyText.includes("Old Customer Road"));
  check("PDF without snapshots contains no branch block", !legacyText.includes("Branch:"));

  console.log(`\nINVOICE-BRANCH-PDF: ${passed} passed, ${failed} failed`);
  if (failed > 0) {
    console.log("Failed:");
    for (const f of failures) console.log(`  - ${f}`);
    process.exit(1);
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
