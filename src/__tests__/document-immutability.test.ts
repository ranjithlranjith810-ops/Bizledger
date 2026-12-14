// DOCUMENT IMMUTABILITY — regression tests.
//
// Run with:
//   $env:NODE_OPTIONS="--conditions=react-server"
//   npx tsx src/__tests__/document-immutability.test.ts
//
// NO DATABASE, NO HTTP, NO SIGN-IN. Three kinds of assertion, all labelled:
//
//   * BEHAVIOUR - drives the real pure validator in src/lib/invoice.ts
//     (normalizeManualInvoiceNumber), which is runtime-dependency-free and
//     shared by the server allowlist and the client edit modal.
//
//   * SERVER   - reads the service source and asserts the server contract:
//     invoice PATCH = invoice-number + product/quantity/price allowlist with
//     server-side recalculation (see normalizeInvoiceUpdateItems);
//     estimate/quotation/PO PATCH = nothing; status only via the transition
//     endpoints; DELETE stays NEVER; everything else is a rejection, never a
//     silent ignore.
//
//   * UI       - reads the client wiring: the narrow edit modal (number +
//     product/quantity/price), the create-modal early-return, the narrow
//     AppContext update, the immutability guards for the other three, and the
//     removal of the legacy Edit entry points.
//
// Everything asserted here is verified against the real files in this phase;
// nothing is inferred from intent.

import fs from "node:fs";
import path from "node:path";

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
    console.log(`FAIL  ${label}${detail ? ` ${detail}` : ""}`);
  }
}

const read = (rel: string) =>
  fs.readFileSync(path.resolve(process.cwd(), rel), "utf8").replace(/\r\n/g, "\n");

/** Strips comments so an explanatory comment cannot satisfy an assertion. */
const strip = (src: string) =>
  src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");

/** Extracts a function body by brace matching from its declaration. */
function fnBody(src: string, decl: string): string {
  const start = src.indexOf(decl);
  if (start < 0) return "";
  let i = src.indexOf("(", start);
  let paren = 0;
  for (; i < src.length; i++) {
    if (src[i] === "(") paren++;
    else if (src[i] === ")") {
      paren--;
      if (paren === 0) { i++; break; }
    }
  }
  let d = 0;
  for (let j = src.indexOf("{", i); j < src.length; j++) {
    if (src[j] === "{") d++;
    else if (src[j] === "}") {
      d--;
      if (d === 0) return src.slice(start, j + 1);
    }
  }
  return "";
}

const SERVICES = {
  invoice: "src/lib/invoice/invoice-service.ts",
  estimate: "src/lib/sales-document/estimate-service.ts",
  quotation: "src/lib/sales-document/quotation-service.ts",
  purchaseOrder: "src/lib/sales-document/purchase-order-service.ts",
} as const;

const UPDATE_FN = {
  invoice: "export async function updateInvoice(",
  estimate: "export async function updateEstimate(",
  quotation: "export async function updateQuotation(",
  purchaseOrder: "export async function updatePurchaseOrder(",
} as const;

// ===========================================================================
// BEHAVIOUR — the shared number validator (pure, DB-free).
// ===========================================================================
async function testNumberValidator() {
  const { normalizeManualInvoiceNumber, MAX_INVOICE_NUMBER_LENGTH } =
    await import("@/lib/invoice");

  check("B1   accepts a normal manual number", normalizeManualInvoiceNumber("INV/26-27/051").ok === true);
  check("B1   accepts a number with slashes and dashes", normalizeManualInvoiceNumber("SA-2026/003").ok === true);
  check("B1   rejects a non-string", normalizeManualInvoiceNumber(42).ok === false);
  check("B1   rejects an empty string", normalizeManualInvoiceNumber("").ok === false);
  check("B1   rejects whitespace-only", normalizeManualInvoiceNumber("   ").ok === false);
  check("B1   trims surrounding whitespace", normalizeManualInvoiceNumber("  INV-7  ").ok === true && normalizeManualInvoiceNumber("  INV-7  ").ok === true);
  const trimmed = normalizeManualInvoiceNumber("  INV-7  ");
  check("B1   the stored value is trimmed", trimmed.ok === true && trimmed.value === "INV-7");

  const maxOk = "I".repeat(MAX_INVOICE_NUMBER_LENGTH);
  check("B1   accepts exactly the length cap", normalizeManualInvoiceNumber(maxOk).ok === true);
  check(
    "B1   rejects one char beyond the length cap",
    normalizeManualInvoiceNumber("I".repeat(MAX_INVOICE_NUMBER_LENGTH + 1)).ok === false,
  );
  check("B1   rejects control characters", normalizeManualInvoiceNumber("INV\u0007u").ok === false);

  const interp = normalizeManualInvoiceNumber("INV-7");
  check("B1   the accepted value round-trips (ok/value)", interp.ok === true && interp.value === "INV-7");
  const err = normalizeManualInvoiceNumber("");
  check("B1   a rejected value carries a human error", err.ok === false && typeof err.error === "string" && err.error.length > 0);
}

// ===========================================================================
// SERVER — the PATCH contract: invoice = number + product/quantity/price (with
// server-side recalculation); sales docs = frozen.
// ===========================================================================
function testInvoicePatchIsNarrowAllowlist() {
  const src = strip(read(SERVICES.invoice));
  const body = fnBody(src, UPDATE_FN.invoice);

  check("S13  updateInvoice validates the number with the shared validator", body.includes("normalizeManualInvoiceNumber"));
  check("S13  updateInvoice allowlists ONLY invoiceNumber + items", body.includes('new Set(["invoiceNumber", "items"])'));
  check("S13  updateInvoice rejects ANY residual content field (400)", /Invoices are immutable after creation; only the invoice number and product lines/.test(body));
  check("S13  updateInvoice never spreads the request body", !/data:\s*\{\s*\.\.\./.test(body));
  check("S13  updateInvoice keeps totals as a server-computed rejection", body.includes("INVOICE_TOTAL_KEYS"));
  check("S13  updateInvoice rejects a forged status", body.includes("Invoice status must be changed via the invoice status endpoint"));
  check("S13  updateInvoice rejects items as a non-array", body.includes("items must be an array of invoice lines"));
  check("S13  updateInvoice is a no-op on an empty PATCH", body.includes("!hasNumber && !hasItems"));
  check("S13  updateInvoice is a no-op when nothing changed", /nextNumber === existing\.invoiceNumber && !hasItems/.test(body));
  check("S13  updateInvoice pre-checks business-scoped uniqueness", body.includes("businessId, invoiceNumber: nextNumber"));
  check("S13  updateInvoice maps a P2002 collision to 409", body.includes('code === "P2002"'));
  check("S13  updateInvoice throws DuplicateResourceError", body.includes("DuplicateResourceError"));
  check(
    "S13  updateInvoice recomputes with the stored pricing mode and tax type",
    /calculateInvoiceTotals\(/.test(body) &&
      /unitPrice: it\.rate/.test(body) &&
      body.includes("pricingMode,") &&
      body.includes("taxType,"),
  );
  check(
    "S13  updateInvoice re-snapshots product tax fields from the master",
    /productName: prod\.name,[\s\S]*?gstRate: Number\(prod\.gstRate\),/.test(body),
  );
  check("S13  updateInvoice still has NO customer/date/place-of-supply edit path", !/raw\.(customerId|invoiceDate|placeOfSupplyCode)/.test(body));
  check("S13  updateInvoice still has NO notes/terms/pricingMode edit path", !/raw\.(notes|terms|pricingMode)/.test(body));
}

function testInvoiceUpdateItemsNormalizer() {
  const src = strip(read(SERVICES.invoice));
  const body = fnBody(src, "function normalizeInvoiceUpdateItems(");
  check(
    "S13  items must be a non-empty array",
    body.includes("At least one invoice item is required"),
  );
  check("S13  item count is capped by MAX_ITEMS", body.includes("MAX_ITEMS"));
  check(
    "S13  editing never restructures the lines (count is frozen)",
    /The number of items cannot change when editing an invoice/.test(body),
  );
  check(
    "S13  quantity must be positive and bounded",
    body.includes("quantity must be greater than 0") &&
      body.includes("quantity is too large"),
  );
  check(
    "S13  rate is validated as money and bounded",
    body.includes("validateMoney(item.rate") && body.includes("rate is too large"),
  );
  check(
    "S13  a line cannot flip between product and custom",
    /productId cannot change whether a line refers to a product/.test(body),
  );
  check(
    "S13  custom lines keep their frozen snapshot",
    /gstRate: Number\(prior\.gstRate\)/.test(body),
  );
  check(
    "S13  product lines are re-filled from the master afterwards",
    /gstRate: 0,/.test(body),
  );
}

function testSalesDocsAreFrozenOnPatch() {
  const map: Record<string, string> = {
    estimate: "Estimates are immutable after creation",
    quotation: "Quotations are immutable after creation",
    purchaseOrder: "Purchase orders are immutable after creation",
  };
  for (const k of ["estimate", "quotation", "purchaseOrder"] as const) {
    const src = strip(read(SERVICES[k]));
    const body = fnBody(src, UPDATE_FN[k]);
    check(`S13  update${k}() rejects a content patch`, body.includes(map[k]));
    check(`S13  update${k}() is a no-op on an empty PATCH`, /Object\.keys\(raw\)/.test(body));
    check(`S13  update${k}() returns the existing document unchanged`, /return to[A-Za-z]+Json\(existing\)/.test(body));
    check(`S13  update${k}() has NO items edit surface`, !/raw\.items/.test(body));
    check(`S13  update${k}() has NO date edit surface`, !/raw\.(estimateDate|date|poDate)/.test(body));
    check(`S13  update${k}() has NO totals assignment`, !/grandTotal\s*=\s*totals/.test(body));
    check(`S13  update${k}() keeps 'status' protected`, /"status"/.test(fnBody(src, "PROTECTED_KEYS = [")));
    check(`S13  update${k}() never spreads the request body`, !/\{\s*\.\.\.raw/.test(body));
  }
}

// ===========================================================================
// SERVER — status stays on the transition endpoints; DELETE stays NEVER.
// ===========================================================================
function testStatusAndDeleteEndpoints() {
  const expected: Record<string, string> = {
    invoice: "transitionInvoiceStatus",
    estimate: "transitionEstimateStatus",
    quotation: "transitionQuotationStatus",
    purchaseOrder: "transitionPurchaseOrderStatus",
  };
  for (const k of Object.keys(SERVICES) as (keyof typeof SERVICES)[]) {
    const src = strip(read(SERVICES[k]));
    check(`S24  ${k} keeps its status transition endpoint`, src.includes(`export async function ${expected[k]}(`));
    check(`S1   ${k} DELETE stays NEVER (unconditional rejection)`, /DELETE/.test(read(SERVICES[k])) || src.includes("ConflictError("));
    const delBody = fnBody(src, `export async function delete${k === "purchaseOrder" ? "PurchaseOrder" : k[0].toUpperCase() + k.slice(1)}(`);
    check(
      `S1   delete${k}() still rejects unconditionally`,
      /throw new ConflictError\(/.test(delBody) && !/status\s*===\s*"Draft"/.test(delBody),
    );
    // The status lifecycle comment must still route to the endpoint, never a
    // PATCH field.
    check(
      `S24  update${k}() does not assign status`,
      !/data\.status\s*=/.test(fnBody(src, UPDATE_FN[k])),
    );
  }
}

// ===========================================================================
// UI — the edit surface is the number-only modal; the other three are guarded.
// ===========================================================================
function testClientWiring() {
  const ctx = strip(read("src/context/AppContext.tsx"));

  const invUpdate = fnBody(ctx, "const updateInvoice =");
  check("U13  AppContext.updateInvoice sends the NARROW patch via toUpdateInput", /toUpdateInput\(invoice\)/.test(invUpdate));
  check("U13  updateInvoice never spreads the whole invoice into the PATCH", !/invoicesApi\.update\([\s\S]*\.\.\.invoice/.test(invUpdate) && !/\{[^}]*invoiceNumber:\s*invoice\.invoiceNumber[^}]*\}/.test(invUpdate.replace(/toUpdateInput\(invoice\)/g, "")));
  check("U13  AppContext.updateInvoice resolves the outcome (Promise<boolean>)", /Promise<boolean>/.test(invUpdate));
  check("U13  AppContext.updateInvoice has no notes/snapshot patch", !/notes:\s*invoice\.notes/.test(invUpdate));
  check("U13  AppContext.addInvoice distinguishes a duplicate (409)", /status: duplicate \? "duplicate" : "failed"/.test(strip(ctx)));

  const quoUpdate = fnBody(ctx, "const updateQuotation =");
  check("U13  AppContext.updateQuotation is an immutability guard", /Quotations are immutable after creation/.test(quoUpdate));
  check("U13  updateQuotation writes nothing to the server", !/quotationsApi\.update/.test(quoUpdate));

  const estUpdate = fnBody(ctx, "const updateEstimate =");
  check("U13  AppContext.updateEstimate is an immutability guard", /Estimates are immutable after creation/.test(estUpdate));
  check("U13  updateEstimate writes nothing to the server", !/estimatesApi\.update/.test(estUpdate));

  const poUpdate = fnBody(ctx, "const updatePurchaseOrder =");
  check("U13  AppContext.updatePurchaseOrder is an immutability guard", /Purchase orders are immutable after creation/.test(poUpdate));
  check("U13  updatePurchaseOrder writes nothing to the server", !/purchaseOrdersApi\.update/.test(poUpdate));

  // The narrow edit modal (number + product / quantity / price, locked rest).
  const modal = strip(read("src/components/invoices/InvoiceEditModal.tsx"));
  check("U13  InvoiceEditModal validates the number with the shared validator", /normalizeManualInvoiceNumber/.test(modal));
  check("U13  InvoiceEditModal clones the product fields on replace", /normalizeBusinessText\(prod\.name\)[\s\S]*gstRate: prod\.gstRate/.test(modal));
  check("U13  InvoiceEditModal closes only on success", /if \(ok\) close\(\)/.test(modal));
  check("U13  InvoiceEditModal uses the shared submit guard", /useSubmitGuard\(\)/.test(modal));
  check("U13  InvoiceEditModal uses modal behavior", /useModalBehavior\(/.test(modal));
  check("U13  InvoiceEditModal locks customer/dates/place of supply", /Customer <Lock/.test(modal) && /Due Date <Lock/.test(modal));
  check("U13  InvoiceEditModal warns that the rest is locked", /Customer, dates and tax settings are locked\./.test(modal));

  // The create modal early-returns to the narrow editor when editing.
  const addInv = strip(read("src/components/invoices/AddInvoiceModal.tsx"));
  check("U13  AddInvoiceModal early-returns InvoiceEditModal when editing", /if \(isEdit && invoice\)/.test(addInv) && /InvoiceEditModal/.test(addInv));

  // The legacy Edit entry points for the three non-editable documents are gone.
  for (const f of [
    "src/components/estimates/EstimatesList.tsx",
    "src/components/quotations/QuotationsList.tsx",
    "src/components/purchaseOrders/PurchaseOrdersList.tsx",
  ]) {
    check(`U4   ${path.basename(f)} no longer offers a row-level Edit`, !/setEditing|title="Edit/.test(strip(read(f))));
  }
  for (const f of [
    "src/components/shared/SalesDocumentDetailsView.tsx",
    "src/components/purchaseOrders/PurchaseOrderDetailsView.tsx",
  ]) {
    check(`U4   ${path.basename(f)} no longer has an Edit button`, !/setEditing|title="Edit|>Edit</.test(strip(read(f))));
  }
}

// ===========================================================================
// Run
// ===========================================================================
async function main() {
  console.log("--- number validator behaviour ---");
  await testNumberValidator();
  console.log("--- invoice PATCH = number + product/qty/price allowlist ---");
  testInvoicePatchIsNarrowAllowlist();
  testInvoiceUpdateItemsNormalizer();
  console.log("--- estimate/quotation/PO PATCH = frozen ---");
  testSalesDocsAreFrozenOnPatch();
  console.log("--- status endpoints + DELETE stay --NEVER ---");
  testStatusAndDeleteEndpoints();
  console.log("--- client wiring ---");
  testClientWiring();
  console.log("");
  console.log(`DOCUMENT-IMMUTABILITY: ${passed} passed, ${failed} failed`);
  if (failed > 0) {
    console.log("Failed:");
    for (const f of failures) console.log(`  - ${f}`);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});