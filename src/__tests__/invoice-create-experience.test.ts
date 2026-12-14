/**
 * F12/F13 — invoice create: authoritative number preview + final-only warning.
 *
 * Two independent defects are locked down here.
 *
 * 1) Number preview. The create form rendered its number from AppContext's
 *    localStorage `docSequences` cache, which starts at 1 on a fresh browser and
 *    is never told what the server already handed out. A business whose FY
 *    already had invoice 001 would preview 001 again. The server allocator is
 *    the authority; the form now reconciles with a read-only peek of the FY it
 *    is previewing (derived from the document date, so it can differ from the
 *    active FY) and re-reconciles after every create attempt so a rejected
 *    create cannot leave the cache one ahead of the server.
 *
 * 2) Warning placement. The large red `DocumentImmutabilityWarning` rendered at
 *    the top of the create form, so the user read a red block before typing
 *    anything, and the detailed immutable/editable list duplicated the caution
 *    already shown in the final confirmation. It now appears exactly once, in
 *    the final confirmation immediately before the create request.
 */
import * as fs from "fs";
import * as path from "path";

let passed = 0;
let failed = 0;
const failures: string[] = [];

function check(name: string, condition: boolean, detail = "") {
  if (condition) {
    passed++;
    console.log(`  PASS  ${name}`);
  } else {
    failed++;
    failures.push(`${name}${detail ? ` -- ${detail}` : ""}`);
    console.log(`  FAIL  ${name}${detail ? ` -- ${detail}` : ""}`);
  }
}

const ROOT = path.resolve(__dirname, "..", "..");
const readRaw = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const read = (rel: string) => readRaw(rel).replace(/\s+/g, " ");

/** Strip comments so source-shape assertions describe real code only. Comments
 *  must be removed from the ORIGINAL multi-line text, before whitespace is
 *  collapsed, otherwise the first `//` swallows the rest of the file. */
const code = (rel: string) =>
  readRaw(rel)
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:])\/\/.*$/gm, "$1 ")
    .replace(/\s+/g, " ");

const invoiceModal = code("src/components/invoices/AddInvoiceModal.tsx");
const confirmation = code("src/components/documents/DocumentCreateConfirmation.tsx");
const appContext = code("src/context/AppContext.tsx");
const sequenceService = read("src/lib/sequence/sequence-service.ts");
const nextRoute = code("src/app/api/sequences/next/route.ts");
const invoiceService = code("src/lib/invoice/invoice-service.ts");
const apiInvoices = code("src/lib/api/invoices.ts");
const financialYear = code("src/lib/financialYear.ts");

const sliceAround = (src: string, needle: string, span = 400) => {
  const i = src.indexOf(needle);
  return i === -1 ? "" : src.slice(i, i + span);
};

console.log("F12/F13 — invoice create experience");

console.log("\n[A] the warning is shown only in the final confirmation");

// The confirmation dialog is what the user sees after validation and before the
// API call. Assert the warning is inside the JSX block that renders it.
const confirmBlock = sliceAround(
  invoiceModal,
  "<DocumentCreateConfirmation",
  700
);
const formBlock = invoiceModal.slice(0, invoiceModal.indexOf("</form>"));

check(
  "A1 the invoice create form no longer renders the immutability warning",
  !formBlock.includes("<DocumentImmutabilityWarning"),
  "found in the <form> body"
);
check(
  "A2 the warning is rendered inside the final confirmation dialog",
  confirmBlock.includes("<DocumentImmutabilityWarning"),
  confirmBlock.slice(0, 200)
);
check(
  "A3 the warning is passed as dialog content, not a bare self-closing dialog",
  /<DocumentCreateConfirmation[\s\S]*?>\s*<DocumentImmutabilityWarning/.test(
    invoiceModal
  )
);

console.log("\n[B] the confirmation stays calm (not an error panel)");

const dialogInner = sliceAround(confirmation, "<div className=\"bg-white", 3000);
check(
  "B1 no rose/red error surface remains in the confirmation dialog",
  !/rose-|bg-\[#fef2f2\]|border-\[#efd7d7\]/.test(dialogInner)
);
check(
  "B2 the caution uses advisory amber styling",
  /amber-200/.test(dialogInner)
);
check(
  "B3 the header no longer uses a red shield-alarm icon",
  !/ShieldAlert/.test(dialogInner)
);
check(
  "B4 the dialog is wide enough for the stacked editable/locked lists",
  /max-w-lg/.test(dialogInner)
);
check(
  "B5 the dialog renders caller-supplied detail (the warning slot)",
  /\{children\}/.test(dialogInner)
);

console.log("\n[C] the preview number is reconciled with the server");

check(
  "C1 the create form reconciles ONLY the kind it previews, for the FY it previews",
  /syncServerSequence\(previewFy\.id,\s*"invoice"\)/.test(invoiceModal) &&
    !/syncServerSequence\(previewFy\.id\);/.test(invoiceModal)
);
check(
  "C2 the preview still renders from the FY derived from the document date",
  /documentSequenceFor\(previewFy\.id,\s*"invoice"\)/.test(invoiceModal)
);
check(
  "C3 the form NEVER mints a number; only the server allocates it",
  !/mintDocumentNumber/.test(invoiceModal)
);
check(
  "C4 every create attempt re-reconciles, so a rejected create cannot leave the cache ahead of the server",
  /syncServerSequence\(previewFy\.id,\s*"invoice"\)/.test(
    sliceAround(invoiceModal, "await addInvoice(", 400)
  )
);
const syncBody = sliceAround(appContext, "const syncServerSequence", 1600);
check(
  "C5 AppContext exposes a read-only, single-kind reconciliation that never allocates",
  /const syncServerSequence/.test(appContext) &&
    /api\/sequences\/next/.test(syncBody) &&
    !/allocateDocumentNumber/.test(syncBody) &&
    !/createInvoice|addInvoice/.test(syncBody)
);
check(
  "C5b a synthetic FY id is never sent, because it is not a persisted row (the 404)",
  /isSyntheticFinancialYearId\(fyId\)\) return/.test(syncBody)
);
check(
  "C5b2 the synthetic id is recognised by shape, and only the synthetic shape",
  /export function isSyntheticFinancialYearId/.test(financialYear) &&
    /\^fy-\\d\{4\}-\\d\{4\}\$/.test(financialYear)
);
check(
  "C5c the sync is fire-and-forget: the create form never awaits its number preview",
  !/await syncServerSequence/.test(appContext) &&
    !/await syncServerSequence/.test(invoiceModal)
);
check(
  "C5d there is no app-level eager sequence sync; only the create form previews",
  !/syncServerSequences/.test(appContext) &&
    (appContext.match(/syncServerSequence\(/g) || []).length <= 2
);
check(
  "C5e a failed preview is swallowed, so a 4xx/5xx cannot block creating an invoice",
  /catch \{/.test(syncBody)
);
check(
  "C6 the peek service is a pure read (no counter update)",
  /export async function peekDocumentNumber/.test(sequenceService) &&
    !/update\s*:\s*true/.test(
      sliceAround(sequenceService, "export async function peekDocumentNumber", 700)
    )
);
const peekBody = sliceAround(
  sequenceService,
  "export async function peekDocumentNumber",
  3200
);
check(
  "C7 the peek endpoint is read-only and delegates scoping to the peek service",
  /export async function GET/.test(nextRoute) &&
    /peekDocumentNumber/.test(nextRoute) &&
    !/export async function POST/.test(nextRoute) &&
    !/allocateDocumentNumber/.test(nextRoute)
);
check(
  "C8 the peek is membership- and FY-scoped, so it cannot leak another tenant's counter",
  /getBusinessForMember/.test(peekBody) &&
    /financialYear\.findFirst/.test(peekBody) &&
    /businessId, financialYearId: fiscalYearId/.test(peekBody) &&
    /financialYear\.findFirst/.test(peekBody)
);
check(
  "C9 an existing counter's stored prefix wins over a stale client prefix",
  /storedPrefix \?\? prefixInput/.test(peekBody)
);
check(
  "C10 a counter that does not exist yet previews 1 without creating a row",
  /nextNumber: row \? Number\(row\.nextNumber\) : 1/.test(peekBody) &&
    !/update\s*:\s*true/.test(peekBody) &&
    // A preview must never write: no INSERT, no UPDATE, no reservation.
    !/INSERT INTO/i.test(peekBody) &&
    !/UPDATE "/i.test(peekBody) &&
    !/reserveSequenceAtLeast/.test(peekBody)
);

console.log("\n[D] the create request allocates the number on the server");

check(
  "D1 the server still allocates the authoritative number itself",
  /allocateDocumentNumber/.test(invoiceService)
);
check(
  "D1b the auto path is the fallback: an absent number lets the server mint",
  /if \(requested !== undefined && String\(requested\)\.trim\(\) !== ""\)/.test(
    invoiceService
  )
);
check(
  "D1c a manual number is normalized, and a bad one aborts the transaction",
  /normalizeManualInvoiceNumber\(requested\)/.test(invoiceService) &&
    /if \(!parsedManual\.ok\) throw new ValidationError\(parsedManual\.error\)/.test(
      invoiceService
    )
);
check(
  "D1d a manual number that is already taken is a 409, never silently swapped",
  /tx\.invoice\.findFirst/.test(invoiceService) &&
    /invoiceNumber/.test(invoiceService) &&
    /throw new DuplicateResourceError\(/.test(invoiceService)
);
check(
  "D1e a manual number pushes the auto counter past it, so auto cannot reissue it",
  /parseTrailingSequence/.test(invoiceService) &&
    /reserveSequenceAtLeast/.test(invoiceService) &&
    /export function parseTrailingSequence/.test(sequenceService) &&
    /export async function reserveSequenceAtLeast/.test(sequenceService)
);
const reserveBody = sliceAround(sequenceService, "export async function reserveSequenceAtLeast", 1400);
check(
  "D1f the counter reservation only ever moves forward (never rewinds an advanced counter)",
  /SET "nextNumber" = GREATEST\(s\."nextNumber", \$4 \+ 1/.test(reserveBody) &&
    /consumedOrdinal,/.test(reserveBody) &&
    // Forward-only is enforced by GREATEST against the CURRENT stored value, so
    // a concurrent allocator's bump can never be rewound.
    !/SET "nextNumber" = \$5/.test(reserveBody)
);
check(
  "D1f2 the reservation seeds the row if it is missing, then bumps it forward",
  /ON CONFLICT \("businessId", "financialYearId", "kind"\) DO NOTHING/.test(
    reserveBody
  ) &&
    // seeded at consumedOrdinal + 1, and still reconciled against the documents
    /GREATEST\(\$5 \+ 1,/.test(reserveBody) &&
    /GREATEST\(s\."nextNumber", \$4 \+ 1,/.test(reserveBody)
);
check(
  "D1g the API sends a number only when the user typed one",
  /requestedNumber \? \{ invoiceNumber: requestedNumber \}/.test(apiInvoices) ||
    /invoiceNumber: requestedNumber/.test(apiInvoices)
);
const stockDrawDown = sliceAround(invoiceService, "const drawDown =", 1200);
check(
  "D2 stock is drawn down with the shared helper, in-transaction, using tx",
  /drawDownInvoiceStock\(\s*tx,/.test(stockDrawDown)
);
check(
  "D3 a stock rejection throws a ValidationError so the transaction aborts",
  /if \(!drawDown\.ok\) \{\s*throw new ValidationError\(drawDown\.message\)/.test(
    stockDrawDown
  )
);
check(
  "D4 the draw-down is inside prisma.$transaction and before the invoice insert",
  invoiceService.indexOf("const drawDown =") <
    invoiceService.indexOf("await tx.invoice.create") &&
  /prisma\.\$transaction\(/.test(
    invoiceService.slice(0, invoiceService.indexOf("const drawDown ="))
  )
);
check(
  "D5 the number is still allocated from the same transaction after the draw-down",
  stockDrawDown.indexOf("allocateDocumentNumber") !== -1
);

console.log(
  `\nF12/F13 INVOICE CREATE EXPERIENCE: ${passed} passed, ${failed} failed`
);
if (failed > 0) {
  console.log("Failures:");
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(1);
}
console.log("All F12/F13 assertions passed.");
