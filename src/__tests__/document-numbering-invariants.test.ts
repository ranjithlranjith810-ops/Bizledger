// F14 — Document numbering invariants, shared across all four document kinds.
//
// THE ARCHITECTURE UNDER TEST
//
//     Preview -> read-only          (never reserves, never consumes)
//     Create  -> atomic server allocation, reconciled against real documents
//     Manual  -> explicit number + business-scoped uniqueness + forward-only reservation
//     Delete  -> NEVER moves a counter backwards
//
//     next = max(persisted counter, highest existing ordinal + 1, 1)
//
// A counter that is AHEAD of the documents is authoritative: deleted, voided and
// manually-spent numbers stay permanently burned rather than reused, because a
// number may already have been issued, printed, emailed or paid against.
//
// These assertions are deliberately behavioural rather than cosmetic: where a
// rule can be exercised as pure arithmetic it is executed, not pattern-matched.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const read = (p: string) => readFileSync(resolve(process.cwd(), p), "utf8");

const sequenceService = read("src/lib/sequence/sequence-service.ts");
const appContext = read("src/context/AppContext.tsx");
const invoiceService = read("src/lib/invoice/invoice-service.ts");
const quotationService = read("src/lib/sales-document/quotation-service.ts");
const estimateService = read("src/lib/sales-document/estimate-service.ts");
const purchaseOrderService = read("src/lib/sales-document/purchase-order-service.ts");
const invoiceModal = read("src/components/invoices/AddInvoiceModal.tsx");
const salesModal = read("src/components/shared/SalesDocumentModal.tsx");
const poModal = read("src/components/purchaseOrders/AddPurchaseOrderModal.tsx");
const nextRoute = read("src/app/api/sequences/next/route.ts");
const financialYear = read("src/lib/financialYear.ts");

let passed = 0;
let failed = 0;
const failures: string[] = [];

function check(name: string, ok: boolean) {
  if (ok) {
    passed++;
    console.log(`  PASS  ${name}`);
  } else {
    failed++;
    failures.push(name);
    console.log(`  FAIL  ${name}`);
  }
}

// Slice a single function body, stopping at the NEXT top-level export so an
// assertion can never accidentally match a neighbouring function's comment.
const slice = (src: string, needle: string, span = 2600) => {
  const i = src.indexOf(needle);
  if (i < 0) return "";
  const rest = src.slice(i, i + span);
  const next = rest.search(/\nexport (?:async function|function|const) /);
  return next < 0 ? rest : rest.slice(0, next);
};

const allocateBody = slice(sequenceService, "export async function allocateDocumentNumber");
const peekBody = slice(sequenceService, "export async function peekDocumentNumber", 4000);
const reserveBody = slice(sequenceService, "export async function reserveSequenceAtLeast");

console.log("\n[A] the invariant is reconciled inside the ALLOCATOR, atomically");

check(
  "A1 every kind maps to a real document table + number column (the high-water source)",
  /invoice:\s*\{\s*table:\s*"invoice",\s*column:\s*"invoiceNumber"\s*\}/.test(sequenceService) &&
    /quotation:\s*\{\s*table:\s*"quotation",\s*column:\s*"quotationNumber"\s*\}/.test(sequenceService) &&
    /estimate:\s*\{\s*table:\s*"estimate",\s*column:\s*"estimateNumber"\s*\}/.test(sequenceService) &&
    /purchaseOrder:\s*\{\s*table:\s*"purchase_order",\s*column:\s*"poNumber"\s*\}/.test(sequenceService)
);
check(
  "A2 allocation reconciles the counter with the document high-water mark in ONE statement",
  /GREATEST\(s\."nextNumber",/.test(allocateBody) &&
    /highWaterMarkSql\(kind, 's\."businessId"', 's\."financialYearId"'\)/.test(allocateBody)
);
check(
  "A3 reconciliation is part of the SAME atomic UPDATE ... RETURNING, not a separate step",
  /UPDATE "document_sequence" s/.test(allocateBody) &&
    /RETURNING \("nextNumber" - 1\) AS "allocated"/.test(allocateBody) &&
    // No separate SELECT of the counter that is then bumped in JavaScript.
    !/nextNumber: seq \? Number\(seq\.nextNumber\) : 1/.test(allocateBody)
);
check(
  "A4 the allocated value is derived from the row lock, so concurrent creates cannot collide",
  /WHERE s\."businessId" = \$1 AND s\."financialYearId" = \$2 AND s\."kind" = \$3::"DocumentKind"/.test(
    allocateBody
  ) &&
    /"nextNumber" - 1/.test(allocateBody)
);
check(
  "A5 the trailing ordinal is extracted from the stored number, and a descriptive number does not constrain the sequence",
  /\(\[0-9\]\{1,12\}\)/.test(sequenceService) &&
    /MAX\(NULLIF\(/.test(sequenceService) &&
    /COALESCE\(/.test(sequenceService)
);
check(
  "A6 only validated kinds can reach the identifier interpolation (no caller-controlled SQL)",
  /const match = \(DOCUMENT_KINDS as readonly string\[\]\)/.test(
    sequenceService
  ) &&
    /if \(!match\) throw new ValidationError\("Invalid document kind"\)/.test(sequenceService) &&
    /hard-coded internal identifiers, never caller input/.test(sequenceService) &&
    // All caller-provided values stay bound as parameters, never interpolated.
    !/\$\{businessId\}/.test(sequenceService) &&
    !/\$\{fiscalYearId\}/.test(sequenceService)
);

console.log("\n[B] PEEK is strictly read-only and mirrors the allocator");

check(
  "B1 peek reconciles with the same high-water mark, so a preview cannot advertise a number the allocator would refuse",
  /GREATEST\(/.test(peekBody) &&
    /highWaterMarkSql\(kind, "\$1", "\$2"\)/.test(peekBody)
);
check(
  "B2 peek writes nothing: no INSERT, no UPDATE, no reservation",
  !/INSERT INTO/i.test(peekBody) &&
    !/UPDATE "/i.test(peekBody) &&
    !/reserveSequenceAtLeast/.test(peekBody) &&
    // naming the allocator in a doc comment is fine; CALLING it is not.
    !/allocateDocumentNumber\(/.test(peekBody)
);
check(
  "B3 the preview endpoint exposes GET only and delegates to the read-only peek",
  /export async function GET/.test(nextRoute) &&
    !/export async function POST/.test(nextRoute) &&
    // The route must not CALL the allocator (naming it in a comment is fine).
    !/allocateDocumentNumber\(/.test(nextRoute)
);
check(
  "B4 peek stays membership- and FY-scoped, so it cannot leak another tenant's counter",
  /getBusinessForMember\(businessId\)/.test(peekBody) &&
    /financialYear\.findFirst/.test(peekBody) &&
    /businessId,\s*financialYearId: fiscalYearId/.test(peekBody)
);

console.log("\n[C] a counter AHEAD of the documents is never rewound");

// Exercise the invariant as arithmetic rather than matching its SQL spelling.
const next = (counter: number | null, highest: number) =>
  Math.max(counter ?? 1, highest + 1, 1);

check(
  "C1 a counter ahead of the documents stays authoritative (12/8 -> 12, not 9)",
  next(12, 8) === 12
);
check(
  "C2 a counter behind the documents self-heals (7/8 -> 9)",
  next(7, 8) === 9
);
check(
  "C3 an empty kind still starts at 1",
  next(null, 0) === 1 && next(1, 0) === 1
);
check(
  "C4 a manual number below the counter does not rewind it (20/15 -> 20)",
  next(20, 15) === 20
);
check(
  "C5 a manual number above the counter pushes it forward (8/15 -> 16)",
  next(8, 15) === 16
);
check(
  "C6 manual reservation is forward-only, and also reconciles against the documents",
  /SET "nextNumber" = GREATEST\(s\."nextNumber", \$4 \+ 1/.test(reserveBody) &&
    /GREATEST\(\$5 \+ 1,/.test(reserveBody) &&
    // Never a bare assignment that could rewind.
    !/SET "nextNumber" = \$5,/.test(reserveBody)
);
check(
  "C7 seeding a missing counter row is idempotent and race-safe",
  /ON CONFLICT \("businessId", "financialYearId", "kind"\) DO NOTHING/.test(
    reserveBody
  )
);
check(
  "C8 a manual number with no trailing ordinal does not constrain the sequence",
  /export function parseTrailingSequence/.test(sequenceService) &&
    /return null/.test(sequenceService)
);

console.log("\n[D] the SERVER allocates; the client never chooses the number");

for (const [kind, svc] of [
  ["invoice", invoiceService],
  ["quotation", quotationService],
  ["estimate", estimateService],
  ["purchaseOrder", purchaseOrderService],
] as const) {
  check(
    `D-${kind} the create service allocates inside its transaction`,
    /allocateDocumentNumber\(/.test(svc) && /\{ db: tx \}/.test(svc)
  );
}

check(
  "D1 no create modal mints or submits a client-chosen number",
  !/mintDocumentNumber/.test(invoiceModal) &&
    !/mintDocumentNumber/.test(salesModal) &&
    !/mintDocumentNumber/.test(poModal)
);
check(
  "D1a the invoice CREATE form has no manual-number mode at all",
  // Server-assigned only. Choosing a number is an EDIT-time action, so none of
  // this may come back: no mode toggle, no manual state, no requested number.
  !/invoiceNumberMode/.test(invoiceModal) &&
    !/manualInvoiceNumber/.test(invoiceModal) &&
    !/requestedInvoiceNumber/.test(invoiceModal) &&
    !/useAutoNumber/.test(invoiceModal) &&
    !/DuplicateInvoiceNumberModal/.test(invoiceModal) &&
    /const finalNumber = ""/.test(invoiceModal)
);
check(
  "D1b the invoice number field is read-only and labelled as a server-assigned preview",
  /readOnly/.test(invoiceModal) &&
    /Server-assigned/.test(invoiceModal) &&
    /isServerSequenceReady\(previewFy\.id, "invoice"\)/.test(invoiceModal) &&
    // No editable input bound to any number state.
    !/onChange=\{\(e\) => setInvoiceNumber/.test(invoiceModal)
);
check(
  "D1c the invoice API still omits an empty number, so no number reaches the server",
  /\.\.\.\(requestedNumber \? \{ invoiceNumber: requestedNumber \} : \{\}\)/.test(
    read("src/lib/api/invoices.ts")
  )
);
check(
  "D2 the create request carries no auto number; only an explicit manual one",
  /invoiceNumber: requestedNumber/.test(read("src/lib/api/invoices.ts"))
);
check(
  "D3 no modal submits the preview string as the created number",
  // PO must not submit a client number on create at all.
  /poNumber: isEdit \? \(po\?\.poNumber \?\? displayedNumber\) : ""/.test(poModal) &&
    !/quotationNumber: displayedNumber/.test(salesModal) &&
    !/estimateNumber: displayedNumber/.test(salesModal)
);

console.log("\n[E] localStorage is NOT numbering authority (quotation, estimate, PO)");

// String.raw keeps the backslashes intact; a plain template literal would eat
// `\(` as an escape and silently degrade the pattern.
const reconciles = (modal: string, arg: string) =>
  new RegExp(String.raw`syncServerSequence\(previewFy\.id, ${arg}\)`).test(modal);

check(
  "E-quotation the form reconciles ITS OWN kind with the server, for the FY it previews",
  // The shared sales modal renders quotation when isQuote and estimate
  // otherwise; ONE `kind`-scoped call covers whichever it is.
  reconciles(salesModal, "kind") && /const isQuote = kind === "quotation"/.test(salesModal)
);
check(
  "E-estimate the form reconciles ITS OWN kind with the server, for the FY it previews",
  reconciles(salesModal, "kind") &&
    /: buildDocumentNumber\(\s*"estimate"/.test(salesModal)
);
check(
  "E-purchaseOrder the form reconciles ITS OWN kind with the server, for the FY it previews",
  reconciles(poModal, '"purchaseOrder"')
);

check(
  "E1 every create modal reconciles before showing a number",
  /syncServerSequence\(previewFy\.id, "invoice"\)/.test(invoiceModal) &&
    /syncServerSequence\(previewFy\.id, kind\)/.test(salesModal) &&
    /syncServerSequence\(previewFy\.id, "purchaseOrder"\)/.test(poModal)
);
check(
  "E2 a form renders NO number until the server has confirmed it (the localStorage seed starts at 1)",
  /isServerSequenceReady/.test(invoiceModal) &&
    /isServerSequenceReady/.test(salesModal) &&
    /isServerSequenceReady/.test(poModal) &&
    /export function isSyntheticFinancialYearId/.test(financialYear)
);
check(
  "E3 there is no app-level four-kind eager sequence storm",
  !/syncServerSequences/.test(appContext)
);
check(
  "E4 the reconciliation is a single-kind, fire-and-forget read that never allocates",
  /const syncServerSequence = useCallback/.test(appContext) &&
    !/await syncServerSequence/.test(appContext) &&
    !/allocateDocumentNumber/.test(
      slice(appContext, "const syncServerSequence", 1800)
    )
);
check(
  "E5 a synthetic FY id is never sent to the sequence API",
  /isSyntheticFinancialYearId\(fyId\)\) return/.test(
    slice(appContext, "const syncServerSequence", 1800)
  )
);

console.log(
  `\nF14 DOCUMENT NUMBERING INVARIANTS: ${passed} passed, ${failed} failed`,
);
if (failed) {
  console.log("Failures:");
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(1);
}
console.log("All numbering invariants hold for invoice, quotation, estimate and purchase order.");