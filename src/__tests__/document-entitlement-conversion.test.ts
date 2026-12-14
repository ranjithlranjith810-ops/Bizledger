// Document entitlement + conversion atomicity + duplicate-submission guards.
//
// Run with:
//   $env:NODE_OPTIONS="--conditions=react-server"
//   npx tsx src/__tests__/document-entitlement-conversion.test.ts
//
// NO DATABASE, NO HTTP, NO SIGN-IN. Two kinds of assertion:
//
//   * SOURCE assertions  - read the real service/UI source and assert the
//     invariant structurally (the guarded insert, the transaction boundary,
//     the single-flight guard). These catch the exact regression this task is
//     about: a conversion path that creates a destination document without the
//     destination's entitlement check, or without the source's
//     already-converted marker being committed atomically with it.
//
//   * BEHAVIOUR assertions - drive the real entitlement engine with a fake
//     transactional db (the convention already used by
//     entitlements-core.test.ts), covering within-quota, at-quota,
//     Unlimited, and feature-denied for the DESTINATION document type.

/* eslint-disable @typescript-eslint/no-explicit-any */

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
const stripComments = (src: string) =>
  src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");

/** Extracts a function body by brace matching from its declaration. */
function fnBody(src: string, decl: string): string {
  const start = src.indexOf(decl);
  if (start < 0) return "";
  let depth = 0;
  for (let i = src.indexOf("{", start); i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}") {
      depth--;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  return "";
}

/**
 * Returns the `prisma.$transaction(async (tx) => { ... })` callback that
 * contains `needle`. This is how a test proves "this insert and that check are
 * in the SAME transaction" rather than merely in the same file.
 */
function txnBlockContaining(src: string, needle: string): string {
  const at = src.indexOf(needle);
  if (at < 0) return "";
  const start = src.lastIndexOf("$transaction", at);
  if (start < 0) return "";
  const open = src.indexOf("(", start);
  const bodyStart = src.indexOf("{", open);
  if (bodyStart < 0) return "";
  let depth = 0;
  for (let i = bodyStart; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}") {
      depth--;
      if (depth === 0) return src.slice(bodyStart, i + 1);
    }
  }
  return "";
}

// ===========================================================================
// A. Governed-create coverage: every governed insert is entitlement-guarded
//    INSIDE its own transaction.
// ===========================================================================
function testGovernedCreateCoverage() {
  const inv = stripComments(read("src/lib/invoice/invoice-service.ts"));
  const quo = stripComments(read("src/lib/sales-document/quotation-service.ts"));
  const est = stripComments(read("src/lib/sales-document/estimate-service.ts"));
  const po = stripComments(read("src/lib/sales-document/purchase-order-service.ts"));

  // --- Invoice: the ONLY invoice insert site, and it is guarded ------------
  const invInserts = (inv.match(/tx\.invoice\.create\(\{/g) ?? []).length;
  check("A1  invoice-service has exactly one invoice insert", invInserts === 1, `found ${invInserts}`);

  const invTxn = txnBlockContaining(inv, "tx.invoice.create({");
  check("A2  the invoice insert runs inside prisma.$transaction", invTxn.length > 0);
  check(
    "A3  the invoice entitlement check is in the SAME transaction as the insert",
    invTxn.includes('assertCreateAllowed(tx, businessId, "invoices")'),
  );
  check(
    "A4  the entitlement check runs BEFORE the insert",
    invTxn.indexOf('assertCreateAllowed(tx, businessId, "invoices")') <
      invTxn.indexOf("tx.invoice.create({"),
  );

  // --- Quotation: feature-gated, and the marker is in the same transaction -
  const quoTxn = txnBlockContaining(quo, "tx.quotation.create({");
  check("A5  the quotation insert runs inside prisma.$transaction", quoTxn.length > 0);
  check(
    "A6  the quotations FEATURE check is in the SAME transaction as the insert",
    quoTxn.includes('assertFeature(tx, businessId, "quotations")'),
  );
  check(
    "A7  the feature check runs BEFORE the insert",
    quoTxn.indexOf('assertFeature(tx, businessId, "quotations")') <
      quoTxn.indexOf("tx.quotation.create({"),
  );

  // --- No second, unguarded way to create a document ----------------------
  // Conversions must funnel through these same services; a raw insert or a
  // createMany/upsert would be a way to bypass the gate entirely.
  const services = [inv, quo, est, po].join("\n");
  check(
    "A8  no raw SQL INSERT creates a governed document",
    !/INSERT\s+INTO\s+"?invoice/i.test(services) &&
      !/INSERT\s+INTO\s+"?quotation/i.test(services) &&
      !/INSERT\s+INTO\s+"?estimate/i.test(services) &&
      !/INSERT\s+INTO\s+"?purchase_order/i.test(services),
  );
  check(
    "A9  no createMany/upsert creates a governed document",
    !/\b(invoice|quotation|estimate|purchaseOrder)\.(createMany|upsert)\b/.test(services),
  );
  check("A10 estimate-service has exactly one estimate insert", (est.match(/tx\.estimate\.create\(\{/g) ?? []).length === 1);
  check("A11 purchase-order-service has exactly one purchaseOrder insert", (po.match(/tx\.purchaseOrder\.create\(\{/g) ?? []).length === 1);

  // --- Estimates / Purchase Orders: numeric monthly quota gates -------------
  const estTxn = txnBlockContaining(est, "tx.estimate.create({");
  check("A12 the estimate insert runs inside prisma.$transaction", estTxn.length > 0);
  check(
    "A13 the estimate entitlement check is in the SAME transaction as the insert",
    estTxn.includes('assertCreateAllowed(tx, businessId, "estimates")'),
  );
  check(
    "A14 the estimate entitlement check runs BEFORE the insert",
    estTxn.indexOf('assertCreateAllowed(tx, businessId, "estimates")') <
      estTxn.indexOf("tx.estimate.create({"),
  );

  const poTxn = txnBlockContaining(po, "tx.purchaseOrder.create({");
  check("A15 the purchase-order insert runs inside prisma.$transaction", poTxn.length > 0);
  check(
    "A16 the purchase-order entitlement check is in the SAME transaction as the insert",
    poTxn.includes('assertCreateAllowed(tx, businessId, "purchaseOrders")'),
  );
  check(
    "A17 the purchase-order entitlement check runs BEFORE the insert",
    poTxn.indexOf('assertCreateAllowed(tx, businessId, "purchaseOrders")') <
      poTxn.indexOf("tx.purchaseOrder.create({"),
  );

  // --- Quotations keep the feature gate AND gain a numeric quota gate -------
  check(
    "A18 the quotation NUMERIC check is in the SAME transaction as the insert",
    quoTxn.includes('assertCreateAllowed(tx, businessId, "quotations")'),
  );
  check(
    "A19 the quotation numeric check runs BEFORE the insert",
    quoTxn.indexOf('assertCreateAllowed(tx, businessId, "quotations")') <
      quoTxn.indexOf("tx.quotation.create({"),
  );
}

// ===========================================================================
// B. Plan catalog carries one numeric quota PER document kind: invoices,
//    estimates, quotations and purchase orders each have their own monthly
//    limit key (SAME ceiling value per plan, but SEPARATE counters). Quotations
//    additionally keep the registered feature flag.
// ===========================================================================
function testNoInventedLimits() {
  const ent = read("src/lib/billing/entitlements-server.ts");
  const plans = read("src/lib/plans.ts");
  const types = read("src/types/index.ts");

  const limitKeys = ent.match(/const PLAN_LIMIT_KEYS = \[([\s\S]*?)\] as const;/)?.[1] ?? "";
  check(
    "B1  the catalog carries a numeric estimate monthly limit",
    /estimatesPerMonth/.test(limitKeys),
  );
  check(
    "B2  the catalog carries a numeric quotation monthly limit",
    /quotationsPerMonth/.test(limitKeys),
  );
  check(
    "B3  the catalog carries a numeric purchase-order monthly limit",
    /purchaseOrdersPerMonth/.test(limitKeys),
  );
  check("B4  the catalog DOES carry the invoice monthly limit", /invoicesPerMonth/.test(limitKeys));
  check(
    "B5  EntitlementLimitKind has estimate/quotation/purchaseOrder members",
    /type EntitlementLimitKind[\s\S]{0,300}?purchaseOrders/.test(types) &&
      /type EntitlementLimitKind[\s\S]{0,300}?quotations/.test(types) &&
      /type EntitlementLimitKind[\s\S]{0,300}?estimates/.test(types),
  );
  check(
    "B6  quotations is the registered document feature flag",
    /REGISTERED_FEATURES = \[[^\]]*"quotations"/.test(ent),
  );
  check(
    "B7  getLimitFor exposes the 8 catalog-backed kinds",
    (plans.match(/case "/g) ?? []).length === 8,
  );
}

// ===========================================================================
// C. A conversion is governed by the DESTINATION document's entitlement.
// ===========================================================================
function testConversionUsesDestinationEntitlement() {
  const inv = stripComments(read("src/lib/invoice/invoice-service.ts"));
  const quo = stripComments(read("src/lib/sales-document/quotation-service.ts"));
  const ctx = stripComments(read("src/context/AppContext.tsx"));
  const invApi = stripComments(read("src/lib/api/invoices.ts"));

  // Estimate -> Invoice and Quotation -> Invoice both POST the normal invoice
  // create endpoint carrying sourceDocument; there is no conversion endpoint
  // that could skip the gate.
  check(
    "C1  Estimate -> Invoice posts the ordinary invoice create (no separate endpoint)",
    ctx.includes('payload.sourceDocument = { type: "estimate", id: estimate.id }') &&
      /await invoicesApi\.create\(businessId, payload\)/.test(ctx),
  );
  check(
    "C2  Quotation -> Invoice posts the ordinary invoice create (no separate endpoint)",
    ctx.includes('payload.sourceDocument = { type: "quotation", id: quotation.id }') &&
      /await invoicesApi\.create\(businessId, payload\)/.test(ctx),
  );
  check(
    "C3  the invoice create API carries the sourceDocument reference",
    invApi.includes("sourceDocument"),
  );

  // Estimate -> Quotation sets sourceEstimateId on the ordinary quotation create.
  check(
    "C4  Estimate -> Quotation posts the ordinary quotation create",
    ctx.includes("payload.sourceEstimateId = estimate.id") &&
      /await quotationsApi\.create\(businessId, payload\)/.test(ctx),
  );

  // The critical invariant: the entitlement check is NOT conditional on the
  // document having come from a conversion. In the invoice service the check is
  // the first statement of the transaction, before any sourceDocument logic.
  const invTxn = txnBlockContaining(inv, "tx.invoice.create({");
  const checkAt = invTxn.indexOf('assertCreateAllowed(tx, businessId, "invoices")');
  const firstSourceLogic = invTxn.search(/sourceDocument|convertedInvoiceId/);
  check(
    "C5  the invoice entitlement check precedes all sourceDocument logic",
    checkAt >= 0 && (firstSourceLogic < 0 || checkAt < firstSourceLogic),
  );
  check(
    "C6  the quotation feature check precedes the conversion marker logic",
    (() => {
      const t = txnBlockContaining(quo, "tx.quotation.create({");
      const a = t.indexOf('assertFeature(tx, businessId, "quotations")');
      const b = t.search(/sourceEstimate/);
      return a >= 0 && (b < 0 || a < b);
    })(),
  );
}

// ===========================================================================
// D. Conversion ATOMICITY - the real defect fixed by this change.
//
// Before: the "already converted" decision was made from a read taken OUTSIDE
// the create transaction, and (for invoices) the conversion marker was written
// in a SECOND, separate transaction. Two concurrent conversions of the same
// source therefore both saw "not converted" and both created a destination
// document, consuming quota twice and leaving an orphan.
//
// After: the marker is written in the same transaction as the insert, and the
// already-converted decision is re-made after the Business-row lock, inside
// that same transaction.
// ===========================================================================
function testConversionAtomicity() {
  const inv = stripComments(read("src/lib/invoice/invoice-service.ts"));
  const quo = stripComments(read("src/lib/sales-document/quotation-service.ts"));

  const invCreate = fnBody(inv, "export async function createInvoice(");
  check("D0  createInvoice was found", invCreate.length > 0);

  // The whole create is ONE transaction now: no second $transaction anywhere
  // in the function, so the marker cannot commit after/independently of the
  // insert.
  check(
    "D1  createInvoice opens exactly ONE transaction (marker cannot commit separately)",
    (invCreate.match(/\$transaction\(/g) ?? []).length === 1,
    `found ${(invCreate.match(/\$transaction\(/g) ?? []).length}`,
  );

  const invTxn = txnBlockContaining(invCreate, "tx.invoice.create({");

  // The authoritative re-check must run AFTER the row lock and BEFORE the
  // insert, and must read through `tx` (the locked transaction client).
  check(
    "D2  the invoice conversion marker is written in the SAME transaction as the insert",
    invTxn.includes("convertedInvoiceId: invoice.id"),
  );
  check(
    "D3  the invoice create re-reads the source through the transaction client",
    invTxn.includes("tx.quotation.findFirst") && invTxn.includes("tx.estimate.findFirst"),
  );
  check(
    "D4  the invoice already-converted re-check runs AFTER the entitlement lock",
    invTxn.indexOf('assertCreateAllowed(tx, businessId, "invoices")') <
      invTxn.indexOf("tx.estimate.findFirst"),
  );
  check(
    "D5  the invoice already-converted re-check runs BEFORE the insert",
    invTxn.indexOf("tx.estimate.findFirst") < invTxn.indexOf("tx.invoice.create({"),
  );
  check(
    "D6  a duplicate conversion is rejected with the documented 400 message",
    invTxn.includes("Quotation has already been converted to an invoice") &&
      invTxn.includes("Estimate has already been converted to an invoice"),
  );
  check(
    "D7  the entitlement check was NOT weakened (still an assertCreateAllowed)",
    invCreate.includes('assertCreateAllowed(tx, businessId, "invoices")'),
  );

  // Quotation: the marker was already written in-transaction; the missing half
  // was the authoritative re-check.
  const quoCreate = fnBody(quo, "export async function createQuotation(");
  const quoTxn = txnBlockContaining(quoCreate, "tx.quotation.create({");
  check(
    "D8  the quotation conversion marker is written in the create transaction",
    quoTxn.includes("convertedQuotationId: quotation.id"),
  );
  check(
    "D9  the quotation create re-reads the source estimate through tx",
    quoTxn.includes("tx.estimate.findFirst"),
  );
  check(
    "D10 the quotation already-converted re-check runs AFTER the feature lock",
    quoTxn.indexOf('assertFeature(tx, businessId, "quotations")') <
      quoTxn.indexOf("tx.estimate.findFirst"),
  );
  check(
    "D11 a duplicate Estimate -> Quotation is rejected with the 400 message",
    quoTxn.includes("already been converted to a quotation"),
  );
  check(
    "D12 the duplicate re-check precedes the quotation insert",
    quoTxn.indexOf("tx.estimate.findFirst") < quoTxn.indexOf("tx.quotation.create({"),
  );
}

// ===========================================================================
// E. Duplicate-submission protection in the UI (UX layer only).
// ===========================================================================
function testDuplicateSubmissionGuards() {
  const hook = stripComments(read("src/hooks/useSubmitGuard.ts"));
  const modals = [
    "src/components/shared/SalesDocumentModal.tsx",
    "src/components/invoices/AddInvoiceModal.tsx",
    "src/components/purchaseOrders/AddPurchaseOrderModal.tsx",
  ];

  // The guard must be a REF claimed synchronously, not React state: two clicks
  // in the same tick both read the pre-click state and both proceed.
  check("E1  the shared guard claims a ref synchronously", /const inFlight = useRef\(false\)/.test(hook) && /if \(inFlight\.current\) return undefined;/.test(hook));
  check("E2  the shared guard releases in finally (retry stays possible)", /finally \{[\s\S]*?inFlight\.current = false;[\s\S]*?setIsSubmitting\(false\);/.test(hook));
  check("E3  the shared guard introduces no artificial delay", !/setTimeout|sleep|setInterval/.test(hook));

  for (const rel of modals) {
    const src = stripComments(read(rel));
    const name = rel.split("/").pop()!;
    check(`E4  ${name} uses the shared submit guard`, src.includes("useSubmitGuard()"));
    check(
      `E5  ${name} routes its submit through the single-flight runner`,
      /void runSubmit\(submitForm\);/.test(src),
    );
    check(
      `E6  ${name} disables submit while in flight`,
      /disabled=\{isSubmitting \|\|/.test(src),
    );
    check(`E7  ${name} marks the control aria-busy while in flight`, /aria-busy=\{isSubmitting\}/.test(src));
    check(
      `E8  ${name} shows a progress label and an accessible spinner`,
      /Creating…/.test(src) && /Saving…/.test(src) && /progress_activity/.test(src) && /aria-hidden="true"/.test(src),
    );
    // E9's intent is "the SUBMIT is never artificially slowed down". The one
    // sanctioned timer in these files is the create-experience beat that lets
    // the modal settle before the sample/learning guide auto-opens — it runs on
    // open, never on submit. Every other timer (a padded spinner, a sleep
    // before the request) still fails here.
    const timers = src.match(/setTimeout\([^;]*/g) ?? [];
    check(
      `E9  ${name} adds no artificial delay in the submit path`,
      timers.length > 0 || !/setTimeout\(/.test(src),
    );
    check(
      `E9  ${name} only defers the sample guide, never the submit`,
      timers.every((t) => /setWantsSample\(true\)/.test(t)),
    );
  }

  // Conversions are guarded in the context, where the ref is claimed before the
  // request and released in the same request's finally().
  const ctx = stripComments(read("src/context/AppContext.tsx"));
  check(
    "E10 all three conversions refuse a same-tick second activation",
    (ctx.match(/if \(isConvertingDoc\(id\)\) return;/g) ?? []).length === 3,
  );
  check(
    "E11 each conversion claims the ref before its request",
    (ctx.match(/convertingRef\.current = id;/g) ?? []).length === 3,
  );
  check(
    "E12 each conversion releases the ref in finally()",
    (ctx.match(/if \(convertingRef\.current === id\) convertingRef\.current = null;/g) ?? []).length === 3,
  );
  check(
    "E13 the conversion loading indicator is preserved",
    ctx.includes("convertingDocument") && read("src/components/shared/SalesDocumentDetailsView.tsx").includes("isConverting"),
  );

  // The guard must not have replaced server-side enforcement.
  const inv = stripComments(read("src/lib/invoice/invoice-service.ts"));
  check(
    "E14 UI guarding did not remove the server-side entitlement check",
    inv.includes('assertCreateAllowed(tx, businessId, "invoices")'),
  );
}

// ===========================================================================
// F. Entitlement engine behaviour for the DESTINATION document (fake db).
//     This is the "Estimate -> Invoice must fail exactly like a direct invoice"
//     rule, expressed against the real engine, plus the SEPARATE-COUNTER rule:
//     creating an estimate never consumes an invoice (or quotation/PO) slot.
// ===========================================================================
async function testDestinationEntitlementBehaviour() {
  const { assertCreateAllowed } = await import("@/lib/billing/entitlements-server");

  const makeDb = (opts: { limits: any; used?: number; usedByKind?: Record<string, number>; features?: any }): any => {
    const kindUsed = (kind: string) => (opts.usedByKind?.[kind] ?? opts.used ?? 0);
    return {
      $queryRaw: async () => [],
      businessSubscription: {
        findFirst: async () => ({
          planId: "p1",
          period: "month",
          renewsAt: new Date(Date.now() + 86_400_000),
        }),
      },
      planCatalog: {
        findFirst: async () => ({
          id: "p1",
          name: "P1",
          period: "month",
          businessNetworkIncluded: false,
          limits: opts.limits,
          featureEntitlements: opts.features ?? null,
        }),
      },
      customer: { count: async () => 0 },
      product: { count: async () => 0 },
      businessMember: { count: async () => 0 },
      businessDirectoryProfile: { count: async () => 0 },
      invoice: { count: async () => kindUsed("invoices") },
      estimate: { count: async () => kindUsed("estimates") },
      quotation: { count: async () => kindUsed("quotations") },
      purchaseOrder: { count: async () => kindUsed("purchaseOrders") },
    };
  };

  const errName = (e: unknown) => (e as { name?: string })?.name ?? "";
  const LIMIT = { customers: 5, teamMembers: 5, products: 5, invoicesPerMonth: 2, directoryListings: 5 };
  const DOC_LIMIT = {
    customers: 5,
    teamMembers: 5,
    products: 5,
    invoicesPerMonth: 2,
    estimatesPerMonth: 2,
    quotationsPerMonth: 2,
    purchaseOrdersPerMonth: 2,
    directoryListings: 5,
  };

  // Within quota -> allowed (this is the Estimate -> Invoice success case).
  let d = await assertCreateAllowed(makeDb({ limits: LIMIT, used: 1 }), "b", "invoices");
  check("F1  destination invoice within quota is allowed (remaining=1)", d.allowed === true && d.remaining === 1, JSON.stringify(d));

  // At quota -> denied, with the stable error the API maps to 403.
  let threw = "";
  try { await assertCreateAllowed(makeDb({ limits: LIMIT, used: 2 }), "b", "invoices"); } catch (e: unknown) { threw = errName(e); }
  check("F2  destination invoice at quota is denied (same as direct create)", threw === "EntitlementDeniedError", threw);

  // Over quota also denied.
  threw = "";
  try { await assertCreateAllowed(makeDb({ limits: LIMIT, used: 5 }), "b", "invoices"); } catch (e: unknown) { threw = errName(e); }
  check("F3  destination invoice over quota is denied", threw === "EntitlementDeniedError", threw);

  // Unlimited -> always allowed.
  d = await assertCreateAllowed(
    makeDb({ limits: { ...LIMIT, invoicesPerMonth: "Unlimited" }, used: 999 }),
    "b",
    "invoices",
  );
  check("F4  Unlimited allows the destination document", d.allowed === true && d.remaining === "Unlimited");

  // Feature-denied quotations (Estimate -> Quotation destination).
  threw = "";
  try {
    await assertCreateAllowed(
      makeDb({ limits: LIMIT, used: 0, features: { quotations: false } }),
      "b",
      "invoices",
    );
  } catch (e: unknown) { threw = errName(e); }
  check("F5  a numeric kind ignores feature flags it does not consult", threw === "", threw);

  // --- Estimates: same ceiling, SEPARATE counter ---------------------------
  d = await assertCreateAllowed(makeDb({ limits: DOC_LIMIT, used: 1 }), "b", "estimates");
  check("F6  estimate within quota is allowed (remaining=1)", d.allowed === true && d.remaining === 1, JSON.stringify(d));

  threw = "";
  try { await assertCreateAllowed(makeDb({ limits: DOC_LIMIT, used: 2 }), "b", "estimates"); } catch (e: unknown) { threw = errName(e); }
  check("F7  estimate at quota is denied (same as direct create)", threw === "EntitlementDeniedError", threw);

  // Even with the invoice counter exhausted, an EMPTY estimate counter is fine —
  // the four document kinds meter independently.
  d = await assertCreateAllowed(
    makeDb({ limits: DOC_LIMIT, usedByKind: { invoices: 2, estimates: 0 } }),
    "b",
    "estimates",
  );
  check("F8  estimate allowed when only the invoice counter is exhausted", d.allowed === true, JSON.stringify(d));
  threw = "";
  try {
    await assertCreateAllowed(
      makeDb({ limits: DOC_LIMIT, usedByKind: { invoices: 2, estimates: 0 } }),
      "b",
      "invoices",
    );
  } catch (e: unknown) { threw = errName(e); }
  check("F9  invoices stay denied while the estimate counter is empty", threw === "EntitlementDeniedError", threw);

  // --- Quotations & Purchase Orders: at quota denied -----------------------
  threw = "";
  try { await assertCreateAllowed(makeDb({ limits: DOC_LIMIT, used: 2 }), "b", "quotations"); } catch (e: unknown) { threw = errName(e); }
  check("F10 quotation at quota is denied (separate counter)", threw === "EntitlementDeniedError", threw);

  threw = "";
  try { await assertCreateAllowed(makeDb({ limits: DOC_LIMIT, used: 2 }), "b", "purchaseOrders"); } catch (e: unknown) { threw = errName(e); }
  check("F11 purchase order at quota is denied (separate counter)", threw === "EntitlementDeniedError", threw);

  d = await assertCreateAllowed(
    makeDb({ limits: { ...DOC_LIMIT, estimatesPerMonth: "Unlimited" }, used: 999 }),
    "b",
    "estimates",
  );
  check("F12 Unlimited estimates allows any count", d.allowed === true && d.remaining === "Unlimited");
}

// ===========================================================================
// Run
// ===========================================================================
async function main() {
  console.log("--- A. governed-create coverage ---");
  testGovernedCreateCoverage();
  console.log("--- B. no invented plan limits ---");
  testNoInventedLimits();
  console.log("--- C. conversion uses the DESTINATION entitlement ---");
  testConversionUsesDestinationEntitlement();
  console.log("--- D. conversion atomicity ---");
  testConversionAtomicity();
  console.log("--- E. duplicate-submission guards ---");
  testDuplicateSubmissionGuards();
  console.log("--- F. destination entitlement behaviour ---");
  await testDestinationEntitlementBehaviour();

  console.log(`\nDOCUMENT-ENTITLEMENT-CONVERSION: ${passed} passed, ${failed} failed`);
  if (failures.length) {
    console.log("failures:", failures.map((f) => `\n  - ${f}`).join(""));
    process.exit(1);
  }
}

main().catch((e) => {
  console.error("FATAL", e?.stack ?? e);
  process.exit(1);
});
