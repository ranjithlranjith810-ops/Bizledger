// DOCUMENT CREATE EXPERIENCE — focused DB-free tests for the beginner-friendly
// create experience (Invoice / Estimate / Quotation / Purchase Order): the
// sample preview, learning tour, in-form warning, confirmation, loading
// overlay, success actions, and the duplicate-invoice dialog, plus the narrow
// invoice-edit payload builder.
//
// Run with:
//   $env:NODE_OPTIONS="--conditions=react-server"
//   npx tsx src/__tests__/document-create-experience.test.ts
//
// NO DATABASE, NO HTTP, NO SIGN-IN. Two kinds of assertion, both labelled:
//
//   * BEHAVIOUR - drives real importable pure code: the document-experience
//     helper library (labels, learning steps, warning/confirmation copy, seen
//     persistence through a localStorage shim), the sample-documents constants
//     (labels + consistent totals via calculateInvoiceTotals), and the narrow
//     toUpdateInput payload builder.
//   * SOURCE   - reads the real client source and asserts each create flow
//     wires the shared components (warning / sample entry / confirmation /
//     loading / success / duplicate dialog) and that the components themselves
//     carry the required labels.

/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-require-imports */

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

const strip = (src: string) =>
  src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");

// Lets an assertion prove a component is GONE, not merely unimported.
const exists = (rel: string) => fs.existsSync(path.resolve(process.cwd(), rel));

// ===========================================================================
// BEHAVIOUR — document-experience helpers.
// ===========================================================================
async function testLearningHelpers() {
  const {
    documentKindLabel,
    documentKindNoun,
    documentLearningSteps,
    documentImmutabilityWarning,
    documentCreateConfirmation,
  } = await import("@/lib/document-experience");

  check("B1  label for invoice", documentKindLabel("invoice") === "Invoice");
  check("B1  label for purchaseOrder", documentKindLabel("purchaseOrder") === "Purchase Order");
  check("B1  noun for estimate", documentKindNoun("estimate") === "estimate");

  for (const kind of ["invoice", "quotation", "estimate", "purchaseOrder"] as const) {
    const steps = documentLearningSteps(kind);
    check(`B2  ${kind} tour has 5 steps`, steps.length === 5);
    check(`B2  ${kind} steps have titles and bodies`, steps.every((s) => s.key && s.title && s.body));
    check(`B2  ${kind} first step frames the sample`, steps[0].title.includes("sample"));
    const last = steps[steps.length - 1];
    check(`B2  ${kind} last step is the confirmation`, /onfirmation/.test(last.title));
  }

  const invSteps = documentLearningSteps("invoice");
  check(
    "B2  invoice editability step names number/product/quantity/price",
    invSteps.some((s) => /number, product, quantity and price/.test(s.body)),
  );

  const warnInv = documentImmutabilityWarning("invoice");
  check("B3  invoice warning keeps the number/product/qty/price edit path", /invoice number, product, quantity and price remain editable/.test(warnInv.message) || /Only the invoice number, product, quantity and price remain editable/.test(warnInv.message));
  for (const kind of ["quotation", "estimate", "purchaseOrder"] as const) {
    check(`B3  ${kind} warning says it cannot be edited`, /cannot be edited/.test(documentImmutabilityWarning(kind).message));
    check(`B3  ${kind} warning carries a heading`, documentImmutabilityWarning(kind).heading.length > 0);
  }

  const confInv = documentCreateConfirmation("invoice");
  check("B4  invoice confirm label", confInv.confirmLabel === "Yes, Create Invoice");
  check("B4  invoice confirm mentions a real numbered tax invoice", /real, numbered tax invoice/.test(confInv.message));
  check("B4  invoice confirm carries the IMPORTANT caution", /IMPORTANT/.test(confInv.important));
  for (const kind of ["quotation", "estimate", "purchaseOrder"] as const) {
    const c = documentCreateConfirmation(kind);
    check(`B4  ${kind} confirm label`, /^(Yes, )?Create (a |this )?/.test(c.confirmLabel) || /^Yes, Create/.test(c.confirmLabel));
    check(`B4  ${kind} confirm warns it is permanent`, /cannot be edited|locked for good/.test(c.important));
  }
}

function fakeLocalStorage(initial: Record<string, string> = {}) {
  const store = new Map<string, string>(Object.entries(initial));
  return {
    getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  };
}

function testSeenPersistence() {
  const { isLearningSeen, markLearningSeen, LEARNING_SEEN_KEY } =
    (globalThis as { __docExp?: typeof import("@/lib/document-experience") }).__docExp ??
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    (require("@/lib/document-experience") as typeof import("@/lib/document-experience"));

  // No window -> helpers are harmless no-ops and never throw.
  check("B5  isLearningSeen is false with no storage", isLearningSeen("invoice") === false);

  // Shim a window with localStorage and re-test the real persistence path.
  const storage = fakeLocalStorage();
  (globalThis as any).window = { localStorage: storage } as Window & typeof globalThis;
  try {
    check("B5  unseen kind starts false", isLearningSeen("invoice") === false);
    markLearningSeen("invoice");
    check("B5  seen kind flips true", isLearningSeen("invoice") === true);
    markLearningSeen("invoice");
    const raw1 = storage.getItem(LEARNING_SEEN_KEY) ?? "";
    check(
      "B5  marking is idempotent (no duplicate entries)",
      (JSON.parse(raw1) as string[]).filter((k) => k === "invoice").length === 1,
    );
    check("B5  other kinds stay unseen", isLearningSeen("estimate") === false);
    const raw2 = storage.getItem(LEARNING_SEEN_KEY) ?? "";
    check(
      "B5  storage key is namespaced",
      LEARNING_SEEN_KEY === "bizledger.document-learning.seen",
    );
    check(
      "B5  only valid kinds are read back",
      isLearningSeen("estimate") === false && raw2.includes("invoice") && !raw2.includes("estimate"),
    );
  } finally {
    delete (globalThis as any).window;
  }

  // Garbage in storage is tolerated (never throws).
  const storageBad = fakeLocalStorage({ [LEARNING_SEEN_KEY]: "{not json" });
  (globalThis as any).window = { localStorage: storageBad } as Window & typeof globalThis;
  try {
    check("B5  malformed stored JSON is ignored", isLearningSeen("invoice") === false);
  } finally {
    delete (globalThis as any).window;
  }
}

// ===========================================================================
// BEHAVIOUR — sample documents are internally consistent and labelled.
// ===========================================================================
async function testSampleDocuments() {
  const {
    sampleInvoice,
    sampleCompanyProfile,
    sampleSalesDocumentPdf,
    samplePurchaseOrderPdf,
    SAMPLE_INVOICE_NUMBER,
    SAMPLE_PO_NUMBER,
    SAMPLE_PRODUCT_RATE,
    SAMPLE_QUANTITY,
    SAMPLE_PRODUCT_GST_RATE,
    SAMPLE_CUSTOMER_NAME,
    SAMPLE_DEMO_GSTIN,
    SAMPLE_PREVIEW_LABEL,
    SAMPLE_NOT_REAL_LABEL,
    SAMPLE_PDF_NOTICE,
  } = await import("@/lib/sample-documents");
  const { calculateInvoiceTotals, resolveTaxType } = await import("@/lib/invoice");

  check("B6  sample preview badge carries the exact label", SAMPLE_PREVIEW_LABEL === "SAMPLE PREVIEW");
  check("B6  sample not-a-real badge carries the exact label", SAMPLE_NOT_REAL_LABEL === "NOT A REAL DOCUMENT");
  check("B6  sample pdf notice is embedded", /not a real document|for demonstration|example/i.test(SAMPLE_PDF_NOTICE));

  const company = sampleCompanyProfile();
  check("B6  sample company is GST-registered", company.gstRegistered === "registered");
  check("B6  sample company is the BizLedger brand", /BizLedger/i.test(company.companyName));

  const inv = sampleInvoice();
  check("B6  sample invoice number is labelled", inv.invoiceNumber === SAMPLE_INVOICE_NUMBER);
  check("B6  sample customer name", inv.customerName === SAMPLE_CUSTOMER_NAME);
  check(
    "B6  sample invoice carries the NOT-A-REAL label inside the document",
    (inv.notes || "").includes(SAMPLE_PDF_NOTICE) ||
      (inv.notes || "").includes(SAMPLE_NOT_REAL_LABEL),
  );

  // Its own totals must equal the engine recomputed from its lines (intrastate:
  // seller T.N. vs place of supply T.N. -> CGST+SGST split).
  const taxType = resolveTaxType("33", inv.placeOfSupplyCode || "33");
  const recomputed = calculateInvoiceTotals(
    inv.items.map((it) => ({
      quantity: it.quantity,
      unitPrice: it.unitPrice,
      gstRate: it.gstRate,
    })),
    inv.pricingMode,
    taxType,
  );
  check("B6  sample totals match the GST engine", inv.subtotal === recomputed.subtotal && inv.grandTotal === recomputed.grandTotal);
  check("B6  tax is interstate-only or split consistently", inv.igst === recomputed.igst && inv.cgst === recomputed.cgst && inv.sgst === recomputed.sgst);
  check(
    "B6  sample uses the advertised rate/qty/GST",
    inv.items[0]?.quantity === SAMPLE_QUANTITY &&
      inv.items[0]?.unitPrice === SAMPLE_PRODUCT_RATE &&
      inv.items[0]?.gstRate === SAMPLE_PRODUCT_GST_RATE,
  );
  check(
    "B6  sample demo GSTIN is used",
    inv.customerGstin === SAMPLE_DEMO_GSTIN,
  );

  for (const kind of ["quotation", "estimate"] as const) {
    const opts = sampleSalesDocumentPdf(kind);
    check(`B7  sample ${kind} banner matches kind`, opts.banner.toLowerCase().includes(kind.toLowerCase()));
    check(`B7  sample ${kind} has a sample number`, /SAMPLE/.test(opts.docNumber));
    check(`B7  sample ${kind} has non-empty items`, opts.items.length > 0);
    check(`B7  sample ${kind} footer carries the NOT-A-REAL label`, (opts.footerNote || "").includes(SAMPLE_NOT_REAL_LABEL) || (opts.notes || "").includes(SAMPLE_PDF_NOTICE));
  }

  const poOpts = samplePurchaseOrderPdf();
  check("B8  sample PO banner", /purchase order/i.test(poOpts.banner));
  check("B8  sample PO number is labelled", poOpts.docNumber === SAMPLE_PO_NUMBER);
  check("B8  sample PO has non-empty items", poOpts.items.length > 0);
}

// ===========================================================================
// BEHAVIOUR — the narrow update payload builder.
// ===========================================================================
async function testToUpdateInput() {
  const { toUpdateInput } = await import("@/lib/api/invoices");
  const invoice = {
    id: "inv-1",
    invoiceNumber: "INV/26-27/0042",
    customerId: "c1",
    customerName: "ACME",
    date: "2026-08-14",
    dueDate: "2026-08-29",
    placeOfSupply: "Tamil Nadu (33)",
    placeOfSupplyCode: "33",
    pricingMode: "inclusive",
    notes: "Deliver before noon",
    terms: "Net 15",
    vehicle: { vehicleNumber: "TN01AB1234", driverName: "Ravi" },
    ewayBillNumber: "EWB-1",
    ewayBillDate: "2026-08-14",
    subtotal: 1694.07,
    grandTotal: 1999,
    items: [
      {
        id: "i1",
        productId: "p1",
        description: "Widget",
        hsnSac: "8481",
        unit: "Pcs",
        quantity: 2,
        unitPrice: 500,
        gstRate: 18,
      },
      {
        id: "i2",
        productId: undefined,
        description: "Labour",
        unit: "Hrs",
        quantity: 1,
        unitPrice: 300,
        gstRate: 18,
      },
    ],
  } as never;
  const patch = toUpdateInput(invoice as any);
  check("B9  patch carries the invoice number", patch.invoiceNumber === "INV/26-27/0042");
  check("B9  patch carries the customer", patch.customerId === "c1");
  check("B9  patch carries the invoice date + due date", patch.invoiceDate === "2026-08-14" && patch.dueDate === "2026-08-29");
  check("B9  patch carries place of supply + tax mode", patch.placeOfSupplyCode === "33" && patch.pricingMode === "inclusive");
  check("B9  patch carries notes/terms/vehicle/e-way bill", patch.notes === "Deliver before noon" && patch.terms === "Net 15" && patch.ewayBillNumber === "EWB-1" && patch.vehicle?.vehicleNumber === "TN01AB1234");
  check(
    "B9  patch maps lines to full content (product/description/qty/rate/gst/unit)",
    patch.items?.[0]?.productId === "p1" &&
      patch.items[0].description === "Widget" &&
      patch.items[0].quantity === 2 &&
      patch.items[0].rate === 500 &&
      patch.items[0].gstRate === 18 &&
      patch.items[0].unit === "Pcs",
  );
  check("B9  custom lines send no productId", patch.items?.[1]?.productId === undefined);
  const forbidden = ["subtotal", "grandTotal", "taxableAmount", "totalAmount", "status", "customerSnapshot", "companySnapshot"];
  check("B9  patch never includes totals, status or snapshot fields", !Object.keys(patch).some((k) => forbidden.includes(k)));
  check("B9  patch line items never include totals", !Object.keys(patch.items?.[0] ?? {}).some((k) => ["subtotal", "grandTotal", "taxableAmount", "taxAmount", "totalAmount"].includes(k)));
}

// ===========================================================================
// SOURCE — every create flow wires the shared experience.
// ===========================================================================
function testCreateFlowWiring() {
  const invoice = strip(read("src/components/invoices/AddInvoiceModal.tsx"));
  const sales = strip(read("src/components/shared/SalesDocumentModal.tsx"));
  const po = strip(read("src/components/purchaseOrders/AddPurchaseOrderModal.tsx"));

  for (const [label, src] of [
    ["Invoice", invoice],
    ["Quotation/Estimate", sales],
    ["Purchase Order", po],
  ] as const) {
    check(`S10 ${label} flow shows Warning #1 (DocumentImmutabilityWarning)`, /DocumentImmutabilityWarning/.test(src));
    check(`S10 ${label} flow has a sample entry (DocumentExperienceModal)`, /DocumentExperienceModal/.test(src) && /View sample/.test(src));
    check(`S10 ${label} flow confirms before create (DocumentCreateConfirmation)`, /DocumentCreateConfirmation/.test(src));
    check(`S10 ${label} flow shows a loading overlay (DocumentSubmitLoading)`, /DocumentSubmitLoading/.test(src));
    check(`S10 ${label} flow shows a success panel (DocumentCreateSuccess)`, /DocumentCreateSuccess/.test(src));
    check(`S10 ${label} flow gates on a seen-state first run`, /isLearningSeen/.test(src) && /markLearningSeen/.test(src));
  }

  check(
    "S10 the create flow submits NO number, so it needs no duplicate-number dialog",
    // The server allocates inside the create transaction, so a create can never
    // collide on a number. The duplicate dialog belonged to create-form manual
    // mode, which no longer exists; changing a number is an EDIT-time action.
    !/DuplicateInvoiceNumberModal/.test(invoice) &&
      /const finalNumber = ""/.test(invoice) &&
      !/requestedInvoiceNumber/.test(invoice),
  );
  check(
    "S10 Quotation/Estimate and PO flows do NOT offer the invoice-only duplicate dialog",
    !/DuplicateInvoiceNumberModal/.test(sales) && !/DuplicateInvoiceNumberModal/.test(po),
  );
  check(
    "S10 all three flows keep the single-flight submit guard",
    /useSubmitGuard\(\)/.test(invoice) && /useSubmitGuard\(\)/.test(sales) && /useSubmitGuard\(\)/.test(po),
  );
}

function testComponentsCarryLabels() {
  const viewer = strip(read("src/components/documents/DocumentSampleViewer.tsx"));
  check("S11 sample viewer imports the SAMPLE PREVIEW badge", /SAMPLE_PREVIEW_LABEL/.test(viewer) && /\{SAMPLE_PREVIEW_LABEL\}/.test(viewer));
  check("S11 sample viewer imports the NOT A REAL DOCUMENT badge", /SAMPLE_NOT_REAL_LABEL/.test(viewer) && /\{SAMPLE_NOT_REAL_LABEL\}/.test(viewer));
  check("S11 sample viewer renders into an iframe blob", /createObjectURL/.test(viewer) && /iframe/.test(viewer));

  const loading = strip(read("src/components/documents/DocumentSubmitLoading.tsx"));
  for (const stage of ["Preparing…", "Validating…", "Creating…"]) {
    check(`S11 loading overlay includes the ${stage} stage`, loading.includes(stage));
  }
  check("S11 loading overlay respects reduced motion", /prefers-reduced-motion/.test(loading));

  // Invoice numbering is now server-owned end to end: a create never submits a
  // number, so the old "Try Another Number" conflict dialog is GONE from the
  // create flow (and deleted, so it cannot drift back in). Choosing a number is a
  // post-creation action and must remain supported — otherwise there would be no
  // way to set a specific number at all, which would be a product regression.
  const invoiceModalSrc = strip(read("src/components/invoices/AddInvoiceModal.tsx"));
  const salesModalSrc = strip(read("src/components/shared/SalesDocumentModal.tsx"));
  const poModalSrc = strip(read("src/components/purchaseOrders/AddPurchaseOrderModal.tsx"));
  check(
    "S11 automatic creation submits no invoiceNumber (the server allocates)",
    /const finalNumber = ""/.test(invoiceModalSrc) &&
      !/requestedInvoiceNumber/.test(invoiceModalSrc) &&
      !/invoiceNumberMode/.test(invoiceModalSrc) &&
      !/manualInvoiceNumber/.test(invoiceModalSrc),
  );
  check(
    "S11 no duplicate-number creation UI is left in the create flow",
    !/DuplicateInvoiceNumberModal/.test(invoiceModalSrc) &&
      !/DuplicateInvoiceNumberModal/.test(salesModalSrc) &&
      !/DuplicateInvoiceNumberModal/.test(poModalSrc) &&
      // The component itself must stay deleted, not merely unimported.
      !exists("src/components/documents/DuplicateInvoiceNumberModal.tsx"),
  );
  check(
    "S11 the create number field is read-only and labelled server-assigned",
    /readOnly/.test(invoiceModalSrc) &&
      /Server-assigned/.test(invoiceModalSrc) &&
      /Preview only\./.test(invoiceModalSrc),
  );
  check(
    "S11 post-creation Invoice Number editing remains supported (InvoiceEditModal)",
    // AddInvoiceModal renders InvoiceEditModal for an edit, and that modal owns
    // the number edit: it normalizes the typed value and PATCHes it through the
    // server allowlist. This is the path that must keep working now that the
    // create form can no longer supply a number.
    exists("src/components/invoices/InvoiceEditModal.tsx") &&
      /<InvoiceEditModal invoice=\{invoice\}/.test(invoiceModalSrc) &&
      (() => {
        const edit = strip(read("src/components/invoices/InvoiceEditModal.tsx"));
        return (
          /useState<string>\(\s*invoice\.invoiceNumber/.test(edit) &&
          /normalizeManualInvoiceNumber/.test(edit) &&
          /invoiceNumber: parsed\.value/.test(edit)
        );
      })(),
  );

  const success = strip(read("src/components/documents/DocumentCreateSuccess.tsx"));
  check("S11 success panel has View PDF", /View PDF/.test(success));
  check("S11 success panel has Go to {label}s", /Go to \{label\}s/.test(success) || /label\}/.test(success));
}

// ===========================================================================
// BEHAVIOUR — "don't show this guide again" preference.
// ===========================================================================
function testLearningDismissal() {
  const {
    isLearningDismissed,
    isLearningSuppressed,
    markLearningDismissed,
    LEARNING_DISMISSED_KEY,
    LEARNING_SEEN_KEY,
  } = require("@/lib/document-experience") as typeof import("@/lib/document-experience");

  check("B6a dismissed is false with no storage", isLearningDismissed("invoice") === false);

  const storage = fakeLocalStorage();
  (globalThis as any).window = { localStorage: storage } as Window & typeof globalThis;
  try {
    // Suppression is "seen OR dismissed": the tour is never auto-offered
    // twice. "Dismissed" is strictly stronger — it also hides the button.
    check("B6a suppression requires seen or dismissed", isLearningSuppressed("invoice") === false);
    markLearningDismissed("invoice");
    check("B6a dismissed flips true", isLearningDismissed("invoice") === true);
    check("B6a dismissed alone already suppresses the auto-offer", isLearningSuppressed("invoice") === true);
    check("B6a other kinds are unaffected", isLearningDismissed("estimate") === false);
    check(
      "B6a dismissed key is namespaced separately from seen",
      (LEARNING_DISMISSED_KEY as string) === "bizledger.document-learning.dismissed" &&
        (LEARNING_DISMISSED_KEY as string) !== (LEARNING_SEEN_KEY as string),
    );

    const { markLearningSeen } = require("@/lib/document-experience") as typeof import("@/lib/document-experience");
    markLearningSeen("invoice");
    check("B6a seen + dismissed stays suppressed", isLearningSuppressed("invoice") === true);
    // Seen on its own (closed the guide, no opt-out) still suppresses the
    // auto-offer, but must NOT be read back as an explicit opt-out.
    markLearningSeen("estimate");
    check("B6a seen alone suppresses the auto-offer", isLearningSuppressed("estimate") === true);
    check("B6a seen alone is not an opt-out", isLearningDismissed("estimate") === false);
  } finally {
    delete (globalThis as any).window;
  }

  const storageBad = fakeLocalStorage({ [LEARNING_DISMISSED_KEY]: "[[[" });
  (globalThis as any).window = { localStorage: storageBad } as Window & typeof globalThis;
  try {
    check("B6a malformed dismissed JSON is ignored", isLearningDismissed("invoice") === false);
  } finally {
    delete (globalThis as any).window;
  }
}

// ===========================================================================
// BEHAVIOUR — payment terms / terms & conditions / GST support resolution.
// The defaults must live in exactly ONE place (documentConfig) and be consumed
// by the PDF, so an account can never end up with two competing term sets.
// ===========================================================================
async function testTermsResolution() {
  const {
    DEFAULT_PAYMENT_TERMS,
    DEFAULT_INVOICE_TERMS,
    resolvePaymentTerms,
    resolveInvoiceTerms,
    resolveGstSupportInfo,
  } = await import("@/lib/documentConfig");

  check("B7 default payment terms is set", DEFAULT_PAYMENT_TERMS.length > 0);
  check("B7 default terms are a non-empty clause list", DEFAULT_INVOICE_TERMS.length === 5);
  check(
    "B7 default terms cover returns, defects, payment, interest and jurisdiction",
    /not be taken back/.test(DEFAULT_INVOICE_TERMS[0]) &&
      /manufacturing defects/.test(DEFAULT_INVOICE_TERMS[1]) &&
      /payment terms/.test(DEFAULT_INVOICE_TERMS[2]) &&
      /18%/.test(DEFAULT_INVOICE_TERMS[3]) &&
      /Tamil Nadu/.test(DEFAULT_INVOICE_TERMS[4]),
  );

  check("B7 missing profile falls back to default terms", resolveInvoiceTerms(null).length === 5);
  check("B7 missing profile falls back to default payment terms", resolvePaymentTerms(undefined) === DEFAULT_PAYMENT_TERMS);

  const custom = resolveInvoiceTerms({
    invoiceTerms: "First clause.\n\nSecond clause.\nThird clause.",
  } as never);
  check("B7 custom terms split on blank lines and drop empties", custom.length === 3 && custom[2] === "Third clause.");

  // A whitespace-only value is NOT a custom override: the defaults still show.
  check("B7 blank-ish terms fall back to the defaults", resolveInvoiceTerms({ invoiceTerms: "   \n  " } as never).length === 5);

  check("B7 custom payment terms win", resolvePaymentTerms({ paymentTerms: "Net 30" } as never) === "Net 30");
  check("B7 blank payment terms fall back", resolvePaymentTerms({ paymentTerms: "  " } as never) === DEFAULT_PAYMENT_TERMS);
  check("B7 GST support info is opt-in", resolveGstSupportInfo({} as never) === "");
  check("B7 GST support info is trimmed", resolveGstSupportInfo({ gstSupportInfo: "  Mon-Sat  " } as never) === "Mon-Sat");
}

// ===========================================================================
// SOURCE — invoice PDF footer layout, help centre, landing story, domain.
// ===========================================================================
function testPdfFooterSource() {
  const pdf = read("src/lib/invoice/gst-invoice-pdf.ts");

  check("P1  PDF consumes the shared terms resolver", /resolveInvoiceTerms/.test(pdf));
  check("P1  PDF consumes the shared payment-terms resolver", /resolvePaymentTerms/.test(pdf));
  check("P1  PDF terms clauses are numbered", /\bindex \+ 1\b|\$\{i \+ 1\}|termsFooterLines/.test(pdf));
  check("P1  PDF pre-wraps long terms clauses", /wrapText|LEFT_LH|wrap/.test(pdf));
  check("P1  PDF reserves footer height before drawing", /footerTop|FOOTER_/.test(pdf));
  check("P1  PDF moves the signatory block to a new page rather than overlapping", /addPage/.test(pdf));
  check("P1  PDF signatory column sits right of the terms column", /SIGN|signX|signatory/i.test(pdf));

  // The terms/support block and the signatory block must never share a column.
  const cols = pdf.match(/const\s+LEFT_[A-Z_]+/g) ?? [];
  check("P1  PDF defines separate left/right footer columns", cols.length >= 2);
}

function testHelpCenterSource() {
  const constants = read("src/lib/constants.ts");
  const page = strip(read("src/app/help/page.tsx"));
  const content = read("src/lib/help-content.ts");

  check("H1  /help route is declared", /help:\s*"\/help"/.test(constants));
  check("H1  sidebar links Support to Help & Guides", /label:\s*"Help & Guides",\s*href:\s*"\/help"/.test(constants));

  for (const kind of ["invoice", "quotation", "estimate", "purchaseOrder"] as const) {
    check(`H2  help content covers ${kind}`, new RegExp(`"${kind}"`).test(content));
  }
  check("H2  help content explains the status flow", /documentStatusFlow/.test(content));
  check("H2  help content is pure data (no React import)", !/from "react"/.test(content));

  check("H3  help page can reopen the sample guide manually", /DocumentSampleViewer|DocumentExperienceModal/.test(page));
  check("H3  help page lists the guides", /allDocumentHelpGuides|documentHelpGuide/.test(page));
  check("H3  help content is static data (no DB or network access)", !/prisma|fetch\(|@\/lib\/api\//.test(content));
  check(
    "H3  the public landing page does not link to /help",
    !/href="\/help"/.test(read("src/components/auth/LandingView.tsx")),
  );
}

function testLandingAndDomainSource() {
  const story = read("src/components/auth/ProductStory.tsx");
  const mocks = read("src/components/auth/product-story-mocks.tsx");
  const landing = read("src/components/auth/LandingView.tsx");
  const css = read("src/app/globals.css");
  const viewer = strip(read("src/components/documents/DocumentSampleViewer.tsx"));
  const sheet = strip(read("src/components/shared/DocPrintSheet.tsx"));
  const legal = read("src/config/legal.ts");
  const mock = read("src/data/mockData.ts");
  const mail = read("src/lib/auth/mail.ts");

  // The base rule applied to an INACTIVE stage. Scoping to this block is what
  // lets the test prove the stage is muted without ever being hidden.
  const inactiveStageRule = css.split(".bl-story .bl-story-step {")[1]?.split("}")[0] ?? "";
  const stageIds = story.match(/^ {4}id: "/gm) ?? [];
  const mockIds = mocks.match(/^ {2}[a-zA-Z]+: [A-Z][A-Za-z]+Mock,$/gm) ?? [];
  const WORKFLOW_STAGES = [
    "customers",
    "products",
    "estimates",
    "quotations",
    "purchaseOrders",
    "invoices",
    "expenses",
    "teamBusiness",
  ];

  // Scroll-driven product demo.
  check("L1  product story is wired into the landing page", /ProductStory/.test(landing));
  check("L1  product story uses an IntersectionObserver", /IntersectionObserver/.test(story));
  check("L1  product story disconnects its observer", /observer\.disconnect/.test(story));
  check("L1  product story has multiple scroll-linked stages", /STEPS: StoryStep\[\]/.test(story) && /STEPS\.length/.test(story));
  check("L1  the story runs the full eight-stage business workflow", stageIds.length === 8 && mockIds.length === 8);
  check(
    "L1  every stage has its own sample screen",
    WORKFLOW_STAGES.every((id) => new RegExp(`id: "${id}"`).test(story) && new RegExp(`^ {2}${id}:`, "m").test(mocks)),
  );
  check("L1  product story respects reduced motion", /prefers-reduced-motion/.test(story));
  check(
    "L1  the first stage is active in the initial state (no post-hydration flash)",
    /useState\(0\)/.test(story),
  );
  check(
    "L1  inactive stages are muted, never hidden",
    /opacity:\s*0\.5/.test(inactiveStageRule) && !/opacity:\s*0\s*;/.test(inactiveStageRule),
  );
  check("L1  product story is responsive (stacked on mobile, sticky on desktop)", /lg:grid-cols-\[minmax\(0,0\.95fr\)_minmax\(0,1\.2fr\)\]/.test(story) && /lg:hidden/.test(story));
  check("L1  product frame can never exceed the viewport width", /max-w-full/.test(story) && /max-w-full/.test(mocks));
  check("L1  sample screens are labelled as sample data, not live records", /Sample/.test(mocks));
  check("L1  sample screens are clipped instead of scrolling sideways", /overflow-hidden/.test(mocks));

  // The desktop preview fills its sticky viewport instead of floating above a
  // void, and the stage controls are attached to the panel they drive.
  check(
    "L1  the sticky preview canvas fills the available story viewport",
    /sticky top-20/.test(story) &&
      /min-h-\[calc\(100dvh-8rem\)\]/.test(story) &&
      /bl-stage-canvas/.test(story) &&
      // `min-h`, never a fixed `h`: a tall sample screen must grow the panel
      // rather than be cropped by it.
      !/sticky top-20 flex h-\[/.test(story),
  );
  check(
    "L1  the stage canvas extends the frame toward the bottom of the viewport",
    /bl-stage-canvas flex min-h-0 flex-1 items-center/.test(story) && /\.bl-stage-canvas \{/.test(css),
  );
  check(
    "L1  previous/next are real, focusable, equal-size icon buttons",
    /aria-label="Previous stage"/.test(story) &&
      /aria-label="Next stage"/.test(story) &&
      (story.match(/h-10 w-10/g) ?? []).length >= 2 &&
      (story.match(/focus-visible:outline-2/g) ?? []).length >= 2,
  );
  check(
    "L1  previous/next are disabled at the tour boundaries",
    /disabled=\{active === 0\}/.test(story) && /disabled=\{active === STEPS\.length - 1\}/.test(story),
  );
  check(
    "L1  previous/next stay attached to the preview they control",
    /bl-stage-canvas[\s\S]*?aria-label="Previous stage"[\s\S]*?aria-label="Next stage"/.test(story),
  );
  check("L1  the placeholder text navigation is gone", !/Prev: /.test(story) && !/Next: /.test(story));

  // The controls must land on exactly the stage they name. The scroll-driven
  // observer only recomputes when an element crosses its band, so during a
  // smooth programmatic scroll it used to evaluate mid-flight, pick a
  // neighbour, and never fire again once the target was centred — which made
  // "Next" jump several stages.
  check(
    "L1  a stage control sets the stage it names, so it cannot land on a neighbour",
    /function goToStage[\s\S]*?setActive\(index\);[\s\S]*?scrollIntoView/.test(story),
  );
  check(
    "L1  the scroll-driven observer does not fight a stage control mid-scroll",
    /if \(programmaticScroll\.current\) return;/.test(story) &&
      /programmaticScroll\.current = true;/.test(story) &&
      /programmaticScroll\.current = false;/.test(story),
  );
  check(
    "L1  reduced-motion users get an instant jump and no scroll suppression",
    /prefers-reduced-motion/.test(story) &&
      /if \(reduce\) \{\s*programmaticScroll\.current = false;/.test(story),
  );
  check(
    "L1  an out-of-range stage is ignored rather than clamped",
    /const node = stepRefs\.current\[index\];\s*if \(!node\) return;/.test(story),
  );

  // First-viewport landing structure.
  check("L1  the first viewport is a full-width ~40/60 split", /lg:grid-cols-\[minmax\(0,40%\)_minmax\(0,60%\)\]/.test(landing));
  check("L1  the hero shows the brand, the promise and both CTAs", /One place for the work behind your business/.test(landing) && /Run your business books with/.test(landing) && /Get Started Free/.test(landing) && /I have an account/.test(landing));
  check(
    "L1  the product tour sits directly under the hero (workflow strip removed)",
    /<ProductStory \/>/.test(landing) &&
      !/id="workflow"/.test(landing) &&
      !/How the work flows/.test(landing) &&
      !/WORKFLOW/.test(landing) &&
      // The strip's last pill, "Business Overview", was exclusive to it.
      !/Business Overview/.test(landing),
  );
  check(
    "L1  the hero's 'See how BizLedger works' link targets the tour that replaced it",
    /href="#product-tour"/.test(landing) && !/href="#workflow"/.test(landing),
  );
  // Every in-page anchor must still resolve, so removing a section can never
  // leave a dead "#..." link behind.
  const anchorTargets = [...(landing + story).matchAll(/href="#([\w-]+)"/g)].map((m) => m[1]);
  const anchorIds = [...(landing + story).matchAll(/id="([\w-]+)"/g)].map((m) => m[1]);
  check(
    "L1  every in-page anchor still resolves to a real section",
    anchorTargets.length > 0 &&
      anchorTargets.every((t) => anchorIds.includes(t)) &&
      !anchorTargets.includes("workflow"),
    `targets=${[...new Set(anchorTargets)].join(",")}`,
  );
  check("L1  the page explains why, how and trust, then closes with a CTA", /Why BizLedger/.test(landing) && /How it works/.test(landing) && /Built on controls, not claims/.test(landing) && /Put your business books in one place/.test(landing));
  check("L1  the header is compact and shrinks on scroll", /useSyncExternalStore/.test(landing) && /scrolled \? "h-14" : "h-16"/.test(landing));
  check("L1  revealed headings stay visible without JavaScript", /<noscript>/.test(landing));
  const heroBgRule = css.split(".bl-hero-bg {")[1]?.split("}")[0] ?? "";
  const heroBgLayers = [...heroBgRule.matchAll(/rgba\(([^)]+)\)/g)].map((m) => ({
    rgb: m[1].split(",").slice(0, 3).map((s) => Number(s.trim())).join(","),
    alpha: Number(m[1].split(",")[3]?.trim()),
  }));
  // The layers that actually carry brand colour must stay translucent over the
  // light base, so dark body copy on the hero keeps a comfortable WCAG margin.
  const brandLayers = heroBgLayers.filter((l) => ["149,0,42", "190,18,60", "21,26,33"].includes(l.rgb));
  check(
    "L1  the hero background carries the logo's own colours as restrained washes",
    /bl-hero-bg/.test(landing) &&
      (heroBgRule.match(/radial-gradient/g) ?? []).length === 3 &&
      /linear-gradient/.test(heroBgRule) &&
      // Brand reds from the logo itself, not an arbitrary hue.
      /rgba\(149,\s*0,\s*42,/.test(heroBgRule) &&
      /rgba\(190,\s*18,\s*60,/.test(heroBgRule),
  );
  check(
    "L1  the hero wash stays restrained (no loud fill behind the copy)",
    brandLayers.length === 3 &&
      brandLayers.every((l) => l.alpha > 0 && l.alpha <= 0.2) &&
      /background-color:\s*#f7f9fb/.test(heroBgRule),
  );
  check(
    "L1  the hero logo is centred in its column",
    /lg:text-center/.test(landing) && /lg:justify-center/.test(landing) && /items-center/.test(landing),
  );
  check(
    "L1  the landing page invents no social proof or metrics",
    !/testimonial|trusted by|\u2605|\b\d+\+?\s+(customers|users|businesses|members)\b/i.test(landing),
  );

  // Motion stays calm, and is fully neutralised for reduced-motion visitors.
  const enterKeyframes = css.split("@keyframes blEnter")[1]?.split("@keyframes")[0] ?? "";
  check("L1  landing entrance motion is opacity/transform only", /bl-enter/.test(landing) && /opacity/.test(enterKeyframes) && /translateY\(14px\)/.test(enterKeyframes));
  check(
    "L1  reduced-motion visitors get the landing content immediately",
    /\[class\*="skeleton"\],\s*\.bl-reveal,\s*\.bl-enter,\s*\.bl-stage-frame/.test(css),
  );

  // PDF preview containment.
  check("V1  sample preview is width-contained", /max-w-full/.test(viewer) && /overflow-hidden/.test(viewer));
  check("V1  print sheet is width-contained", /max-w-full/.test(sheet));
  check("V1  line-item tables scroll inside their own container", /overflow-x-auto/.test(read("src/components/shared/LineItemsEditor.tsx")));

  // Domain split: website on .dev, transactional email still on .io.
  check("D1  legal website is bizledger.dev", /website:\s*"https:\/\/bizledger\.dev"/.test(legal));
  check("D1  support email stays on the verified mail domain", /contactEmail:\s*"support@bizledger\.io"/.test(legal));
  check("D1  demo profile website is bizledger.dev", /website:\s*"https:\/\/bizledger\.dev"/.test(mock));
  check("D1  transactional sender is untouched", /bizledger\.io/.test(mail));
  check(
    "D1  no stray .io website URL is left in shipped source",
    !/https:\/\/bizledger\.io/.test(legal + mock + landing + story + mocks + viewer),
  );
}

// ===========================================================================
// Run
// ===========================================================================
// Entry routing — the persisted `lastRoute` resume slot.
//
// `lastRoute` lives in localStorage and outlives the session, so it is the one
// piece of client routing state that can force a user somewhere they never
// asked to go. Regression cover for the bug where a single visit to Help
// permanently pinned app entry (post-login routing and app reopen) to /help.
// ===========================================================================
async function testEntryResumeRouting() {
  const { resolveHomeRoute, isResumableAppRoute } = await import("@/lib/constants");

  const onboarded = { completed: true, currentStep: 6 } as never;
  const entry = (lastRoute: string | null) =>
    resolveHomeRoute({
      isAuthenticated: true,
      onboarding: onboarded,
      lastRoute,
      exitedToLanding: false,
    }).redirectTo;

  check(
    "R1  /help is not a valid resume target",
    !isResumableAppRoute("/help"),
  );
  check(
    "R1  the user's actual working tab is still resumed",
    isResumableAppRoute("/invoices") &&
      isResumableAppRoute("/customers") &&
      isResumableAppRoute("/purchase-orders") &&
      isResumableAppRoute("/invoices/abc123") &&
      entry("/invoices") === "/invoices",
  );
  check(
    "R1  a stored /help cannot force entry into Help (the reported bug)",
    entry("/help") === "/dashboard",
  );
  check(
    "R1  Help stays a reachable app route, just never a forced destination",
    (await import("@/lib/constants")).ROUTES.help === "/help",
  );
  check(
    "R1  entry still lands on the dashboard with nothing usable stored",
    entry(null) === "/dashboard" && entry("/") === "/dashboard" && entry("/login") === "/dashboard",
  );

  // SOURCE — the WRITE site must also be guarded. Fixing only the read side
  // would leave Help permanently stored, so the value has to stop being written
  // in the first place.
  const appShell = read("src/components/layout/AppShell.tsx");
  const wizard = read("src/components/onboarding/OnboardingWizard.tsx");
  check(
    "R1  AppShell only records resumable routes as the resume target",
    /if \(isResumableAppRoute\(pathname\)\) \{\s*setLastRoute\(pathname\);/.test(appShell),
  );
  check(
    "R1  the onboarding finish destination uses the same resumable check",
    /isResumableAppRoute\(lastRoute\)/.test(wizard) && !/isValidAppRoute/.test(wizard),
  );
}

// ===========================================================================
function testLoginCentering() {
  const login = read("src/app/login/page.tsx");
  const footer = read("src/components/legal/LegalFooter.tsx");

  // The composition must own the whole visible viewport, not the leftover
  // space beside a full-width footer band.
  check(
    "G1  login page sizes itself to the dynamic viewport, not 100vh",
    /min-h-dvh/.test(login) && !/min-h-screen/.test(login),
  );
  check(
    "G1  login centres on a single auto-margin column (no top-margin offsets)",
    /<div className="flex min-h-dvh flex-col bg-background px-4 py-8 sm:px-6 sm:py-10">/.test(login) &&
      /<div className="mx-auto my-auto w-full max-w-md">/.test(login),
  );
  check(
    "G1  the login card is not offset by arbitrary top margins",
    // the only vertical rhythm is responsive padding plus natural flow spacing
    /py-8 sm:px-6 sm:py-10/.test(login) && !/mt-\[?\d+px/.test(login) && !/pt-\[?\d+px/.test(login),
  );

  // The compact legal row keeps every link but shares the card's centre axis.
  check(
    "G1  the login page uses the compact legal row inside the centred column",
    /<LegalFooter variant="compact" \/>/.test(login),
  );
  // The compact block is the one returned first, so it runs from the guard to
  // the first </footer>.
  const compact = footer.split('variant === "compact"')[1]?.split("</footer>")[0] ?? "";
  check(
    "G1  the compact legal row centres its links and keeps all of them",
    compact.length > 0 &&
      /justify-center/.test(compact) &&
      /text-center/.test(compact) &&
      /LEGAL_LINKS\.map/.test(compact) &&
      /LEGAL\.contactEmail/.test(compact) &&
      /flex-wrap/.test(compact),
  );

  // Every other page keeps the original full-width band.
  const otherPages = [
    "src/app/signup/page.tsx",
    "src/app/forgot-password/page.tsx",
    "src/app/reset-password/[token]/page.tsx",
    "src/app/verify-email/page.tsx",
    "src/components/legal/LegalLayout.tsx",
  ];
  check(
    "G1  no other page opts into the compact footer",
    otherPages.every((f) => !/LegalFooter[^>]*variant=/.test(read(f))),
  );
  check(
    "G1  the default footer band is preserved for every other page",
    /variant = "default"/.test(footer) &&
      /py-10/.test(footer) &&
      /max-w-4xl/.test(footer) &&
      /<BizLedgerLogo size="compact" \/>/.test(footer),
  );

  // The composition's vertical rhythm. Measured in the browser, the gaps
  // between units used to run 24 / 8 / 32 / 32, so the logo sat FURTHER from
  // the heading than the heading sat from the card and the card read as
  // detached. Every gap BETWEEN units is now the same 16px, with one tight
  // 8px pair holding the heading to its subtitle.
  const logoToHeading = /<h1 className="mt-4 text-2xl font-bold">/.test(login) ? 16 : NaN; // logo -> heading
  const headingToSubtitle = /<p className="mt-2 text-sm text-outline">/.test(login) ? 8 : NaN; // one tight pair
  const subtitleToCard = /<div className="mb-4 flex flex-col items-center text-center">/.test(login) ? 16 : NaN; // subtitle -> card
  const cardToLegal = /<footer className="mt-4 text-center">/.test(compact) ? 16 : NaN; // card -> legal row
  const betweenUnitGaps = [logoToHeading, subtitleToCard, cardToLegal];
  check(
    "G1  every gap between composition units is the same 16px",
    betweenUnitGaps.every((g) => g === 16) && /<LegalFooter variant="compact" \/>/.test(login),
    `gaps=${betweenUnitGaps.join(",")}`,
  );
  check(
    "G1  the heading keeps exactly one tight 8px pair with its subtitle",
    headingToSubtitle === 8,
  );
  check(
    "G1  the composition has no leftover mt-6/mb-8 heading offsets",
    !/className="mt-6 text-2xl font-bold"/.test(login) &&
      !/className="mb-8 flex flex-col items-center/.test(login),
  );

  // The legal row must not read as a second visual block: no hard rule, and it
  // shares the composition's 16px rhythm.
  check(
    "G1  the compact legal row has no divider rule and shares the 16px rhythm",
    !/border-t/.test(compact) && !/pt-5/.test(compact) && cardToLegal === 16,
  );

  // Centring is already exact, so it must be preserved rather than re-tuned:
  // the outer box is a dvh flex COLUMN and the inner one takes the free space
  // with auto margins. Scope the check to the real classNames — a comment and
  // the password-reveal button legitimately contain "justify-center".
  const outerClass = login.match(/<div className="(flex min-h-dvh[^"]*)"/)?.[1] ?? "";
  const columnClass = login.match(/<div className="(mx-auto my-auto[^"]*)"/)?.[1] ?? "";
  check(
    "G1  the composition still centres via dvh + auto margins (not magic offsets)",
    /min-h-dvh/.test(outerClass) &&
      /flex-col/.test(outerClass) &&
      !/justify-center/.test(outerClass) &&
      /mx-auto my-auto/.test(columnClass) &&
      /max-w-md/.test(columnClass),
    `outer="${outerClass}" column="${columnClass}"`,
  );

  // Auth behaviour must be untouched by a layout change. Post-login routing
  // honours a validated same-origin `?next=` (team invitations) and otherwise
  // falls back to "/" via postAuthRedirect; the fallback itself is covered by
  // src/__tests__/team-invitation-core.test.ts.
  check(
    "G1  login keeps its auth wiring (validate, submit, safe post-login route)",
    /await login\(\{ email, password \}\)/.test(login) &&
      /isValidEmail\(email\)/.test(login) &&
      /postAuthRedirect\(searchParams\?\.get\("next"\)\)/.test(login) &&
      /router\.replace\(destination\)/.test(login) &&
      /<form onSubmit=\{handleSubmit\}>/.test(login) &&
      /autoComplete="current-password"/.test(login),
  );
}

function testPdfPageFrame() {
  const frame = read("src/lib/print/page-frame.ts");
  const sales = read("src/lib/print/document-pdf.ts");
  const tax = read("src/lib/invoice/gst-invoice-pdf.ts");

  // One definition, shared by both renderers, so all four document types are
  // framed identically rather than by four copies of the same numbers.
  check("P1  the A4 page frame has a single shared definition", /export const PAGE_FRAME_INSET/.test(frame) && /export const PAGE_FRAME_WIDTH/.test(frame) && /export function stampPageFrame/.test(frame));
  check("P1  every page is framed, including overflow pages", /for \(const page of doc\.getPages\(\)\)/.test(frame));
  check(
    "P1  the frame is stroked, not filled, so it can never obscure content",
    /borderColor/.test(frame) && /borderWidth/.test(frame) && !/\bcolor:/.test(frame.split("borderWidth")[1]),
  );

  // Geometry: the frame must sit inside the trimmed edge (no printer clipping)
  // and clear the renderers' 48pt content margin on all four sides.
  const inset = Number(/PAGE_FRAME_INSET = ([\d.]+)/.exec(frame)?.[1]);
  const stroke = Number(/PAGE_FRAME_WIDTH = ([\d.]+)/.exec(frame)?.[1]);
  const margins = [sales, tax].map((s) => Number(/const MARGIN = ([\d.]+)/.exec(s)?.[1]));
  check("P1  the frame inset and stroke weight are real numbers", inset > 0 && stroke > 0, `inset=${inset} stroke=${stroke}`);
  check("P1  both renderers use the same 48pt content margin", margins[0] === 48 && margins[1] === 48, `margins=${margins.join(",")}`);
  check("P1  the frame clears the content margin on every side", margins.every((m) => inset + stroke / 2 < m), `inset+half=${(inset + stroke / 2).toFixed(2)} margin=48`);
  check("P1  the frame is a hairline, not a heavy box", stroke <= 1, `stroke=${stroke}`);
  check("P1  the frame sits inside the trimmed edge (not clipped)", inset >= 12, `inset=${inset}`);

  // Both renderers must stamp the frame after their last draw, before save().
  for (const [label, src] of [["quotation/estimate/purchase order", sales], ["invoice", tax]] as const) {
    check(`P1  ${label} renderer stamps the frame`, /stampPageFrame/.test(src));
    check(
      `P1  ${label} renderer stamps the frame after drawing, before saving`,
      src.indexOf("stampPageFrame(doc") > src.lastIndexOf("drawRectangle") &&
        src.indexOf("stampPageFrame(doc") < src.indexOf("doc.save()"),
    );
  }
}

async function main() {
  console.log("--- learning helpers ---");
  await testLearningHelpers();
  console.log("--- seen persistence ---");
  testSeenPersistence();
  console.log("--- learning dismissal preference ---");
  testLearningDismissal();
  console.log("--- terms resolution ---");
  await testTermsResolution();
  console.log("--- sample documents ---");
  await testSampleDocuments();
  console.log("--- narrow update payload ---");
  await testToUpdateInput();
  console.log("--- create-flow wiring ---");
  testCreateFlowWiring();
  console.log("--- component labels ---");
  testComponentsCarryLabels();
  console.log("--- pdf footer layout ---");
  testPdfFooterSource();
  console.log("--- pdf page frame ---");
  testPdfPageFrame();
  console.log("--- help centre ---");
  testHelpCenterSource();
  console.log("--- landing story + domain ---");
  testLandingAndDomainSource();
  console.log("--- entry resume routing ---");
  await testEntryResumeRouting();
  console.log("--- login centering ---");
  testLoginCentering();
  console.log(`\nDOCUMENT-CREATE-EXPERIENCE: ${passed} passed, ${failed} failed`);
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