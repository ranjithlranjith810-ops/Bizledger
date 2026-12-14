// AUTHORITATIVE DOCUMENT STATUS LIFECYCLE — transition matrix tests.
//
// Run with:
//   npx tsx src/__tests__/document-status-lifecycle.test.ts
//
// NO DATABASE, NO HTTP SERVER.
//
//   * BEHAVIOUR — the transition matrix is real, importable, pure code, so the
//     legal/illegal edges are driven directly and exhaustively (valid succeeds,
//     invalid fails, terminal states are closed, no backwards edges).
//   * SOURCE   — the wiring guarantees that cannot be exercised without a
//     database: the service reads the CURRENT status from the DB and never from
//     the request, authorizes before loading, PATCH still rejects `status`, and
//     the UI derives its options from the same matrix instead of a local
//     setState.

import fs from "node:fs";
import path from "node:path";

import {
  INVOICE_STATUS_TRANSITIONS,
  QUOTATION_STATUS_TRANSITIONS,
  ESTIMATE_STATUS_TRANSITIONS,
  PURCHASE_ORDER_STATUS_TRANSITIONS,
  QUOTATION_STATUSES,
  ESTIMATE_STATUSES,
  PURCHASE_ORDER_STATUSES,
  INVOICE_STATUSES,
  isLegalTransition,
  isTerminalStatus,
  nextInvoiceStatuses,
  nextQuotationStatuses,
  nextEstimateStatuses,
  nextPurchaseOrderStatuses,
} from "@/lib/sales-document/status-transitions";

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

function fnBody(src: string, decl: string): string {
  const start = src.indexOf(decl);
  if (start < 0) return "";
  let i = src.indexOf("(", start);
  let p = 0;
  for (; i < src.length; i++) {
    if (src[i] === "(") p++;
    else if (src[i] === ")") {
      p--;
      if (p === 0) {
        i++;
        break;
      }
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

// ===========================================================================
// The UI helper the dropdowns actually call. Behaviour-tested directly so the
// rendered option list and the server's legality check cannot disagree: for
// every status, next*(s) must be exactly the matrix row for s.
// ===========================================================================
function testUiHelpersMatchMatrix() {
  const pairs = [
    ["Estimate", ESTIMATE_STATUS_TRANSITIONS, ESTIMATE_STATUSES, nextEstimateStatuses],
    ["Quotation", QUOTATION_STATUS_TRANSITIONS, QUOTATION_STATUSES, nextQuotationStatuses],
    ["Purchase Order", PURCHASE_ORDER_STATUS_TRANSITIONS, PURCHASE_ORDER_STATUSES, nextPurchaseOrderStatuses],
    ["Invoice", INVOICE_STATUS_TRANSITIONS, INVOICE_STATUSES, nextInvoiceStatuses],
  ] as const;

  for (const [label, matrix, statuses, next] of pairs) {
    const m = matrix as Record<string, readonly string[]>;
    for (const s of statuses) {
      check(
        `next* ${label} '${s}' options === matrix row`,
        JSON.stringify([...next(s)]) === JSON.stringify([...(m[s] ?? [])]),
      );
    }
    // An unknown status must yield NO options rather than opening the matrix up.
    check(
      `next* ${label} unknown status yields no options`,
      next("__not_a_status__").length === 0,
    );
  }
}

// ===========================================================================
// 1-2.  Valid transition succeeds / invalid fails — driven exhaustively over
//       every (current, requested) pair for all four document types.
// ===========================================================================
function testMatrix() {
  const docs: Array<[string, Record<string, readonly string[]>, readonly string[]]> = [
    ["Estimate", ESTIMATE_STATUS_TRANSITIONS, ESTIMATE_STATUSES],
    ["Quotation", QUOTATION_STATUS_TRANSITIONS, QUOTATION_STATUSES],
    ["Purchase Order", PURCHASE_ORDER_STATUS_TRANSITIONS, PURCHASE_ORDER_STATUSES],
    ["Invoice", INVOICE_STATUS_TRANSITIONS, INVOICE_STATUSES],
  ];

  for (const [label, matrix, statuses] of docs) {
    for (const current of statuses) {
      for (const target of statuses) {
        const legal = (matrix[current] ?? []).includes(target);
        const same = current === target;
        check(
          `1-2  ${label} ${current} -> ${target} is ${
            legal ? "ALLOWED" : "REJECTED"
          }`,
          isLegalTransition(matrix, current, target) === legal,
        );
        // Re-requesting the current status is never a transition; the server
        // has no self-edge, so it is rejected rather than silently succeeding.
        if (same) {
          check(
            `1-2  ${label} ${current} -> ${current} has no self-edge`,
            !legal,
            "a no-op status request must not be accepted as a transition",
          );
        }
      }
    }
  }
}

// ===========================================================================
// 3-10. Structural guarantees of the transition services.
// ===========================================================================
function testServiceWiring() {
  const services = [
    [
      "Estimate",
      "src/lib/sales-document/estimate-service.ts",
      "export async function transitionEstimateStatus(",
      "prisma.estimate",
      "Estimate not found",
    ],
    [
      "Quotation",
      "src/lib/sales-document/quotation-service.ts",
      "export async function transitionQuotationStatus(",
      "prisma.quotation",
      "Quotation not found",
    ],
    [
      "Purchase Order",
      "src/lib/sales-document/purchase-order-service.ts",
      "export async function transitionPurchaseOrderStatus(",
      "prisma.purchaseOrder",
      "Purchase order not found",
    ],
  ] as const;

  for (const [label, file, decl, model, notFound] of services) {
    const body = fnBody(strip(read(file)), decl);
    check(`3-10 ${label} transition function exists`, body.length > 0);
    // 4 client cannot forge current status: the current status is read from the
    // DB, and the request body is only used for the REQUESTED target.
    check(
      `3-10 ${label} reads current status from the DB`,
      new RegExp(`${model}\\.findFirst\\(\\{`).test(body) &&
        /select:\s*\{[^}]*status/.test(body),
    );
    check(
      `3-10 ${label} scopes the DB read to the authorized business`,
      new RegExp(`where:\\s*\\{\\s*id,\\s*businessId`).test(body),
    );
    check(
      `3-10 ${label} never accepts a client-supplied current status`,
      !/currentStatus/.test(body) && !/existing\s*=\s*body/.test(body),
    );
    // 6-7 cross-tenant + 13 authorization
    check(
      `3-10 ${label} authorizes before reading the document`,
      body.indexOf("requireBusinessPermission") < body.indexOf("findFirst"),
    );
    check(`3-10 ${label} 404s an unknown/foreign document`, body.includes(notFound));
    // 6 invalid transition rejected, 7 failed transition does not mutate
    check(
      `3-10 ${label} rejects an illegal edge with ConflictError`,
      body.includes("throw new ConflictError(") &&
        /cannot transition from/.test(body),
    );
    // The write is the SUCCESS path, so it must come after the guard, and the
    // guard must be an unconditional `throw` (not a branch that could fall
    // through to the write).
    const throwAt = body.indexOf("throw new ConflictError(");
    const updateAt = body.indexOf(".update(");
    check(
      `3-10 ${label} rejects BEFORE any write`,
      throwAt > 0 && updateAt > throwAt,
    );
    check(
      `3-10 ${label} guard is an unconditional throw (cannot fall through to the write)`,
      /if\s*\([\s\S]*?\)\s*\{\s*throw new ConflictError\(/.test(body),
    );
    // 8 persists, 9 returns authoritative document
    check(
      `3-10 ${label} persists via a single status update`,
      new RegExp(`${model}\\.update\\(\\{`).test(body) &&
        /data:\s*\{\s*status:\s*target\s*\}/.test(body),
    );
    check(
      `3-10 ${label} updates ONLY status (no field spread)`,
      !/data:\s*\{\s*\.\.\./.test(body),
    );
    check(
      `3-10 ${label} returns the authoritative document`,
      /return to[A-Za-z]+Json\(updated\)/.test(body),
    );
    // 10 duplicate: a repeat request re-reads the status and has no self-edge.
    check(
      `3-10 ${label} duplicate request has no self-edge to satisfy`,
      !/\.includes\(target\)\s*&&\s*target\s*===/.test(body),
    );
  }

  // 5 PATCH still rejects status on all three.
  const patchGuards: Array<[string, string]> = [
    ["Estimate", "src/lib/sales-document/estimate-service.ts"],
    ["Quotation", "src/lib/sales-document/quotation-service.ts"],
    ["Purchase Order", "src/lib/sales-document/purchase-order-service.ts"],
  ];
  for (const [label, file] of patchGuards) {
    const keys = fnBody(strip(read(file)), "PROTECTED_KEYS = [");
    check(`3-10 ${label} PATCH still rejects status`, keys.includes('"status"'));
  }
}

// ===========================================================================
// 3-10 (cont). Invoice must remain unchanged.
// ===========================================================================
function testInvoiceUnchanged() {
  const inv = strip(read("src/lib/invoice/invoice-service.ts"));
  check(
    "3-10 Invoice matrix still Draft->[Pending], Pending->[Paid,Overdue,Cancelled]",
    JSON.stringify(INVOICE_STATUS_TRANSITIONS.Draft) === '["Pending"]' &&
      JSON.stringify(INVOICE_STATUS_TRANSITIONS.Pending) ===
        '["Paid","Overdue","Cancelled"]',
  );
  check(
    "3-10 Invoice Overdue still -> Paid/Pending/Cancelled",
    JSON.stringify(INVOICE_STATUS_TRANSITIONS.Overdue) ===
      '["Paid","Pending","Cancelled"]',
  );
  check("3-10 Invoice Paid is still terminal", isTerminalStatus(INVOICE_STATUS_TRANSITIONS, "Paid"));
  check("3-10 Invoice Cancelled is still terminal", isTerminalStatus(INVOICE_STATUS_TRANSITIONS, "Cancelled"));
  check("3-10 Invoice transition function still exists", inv.includes("export async function transitionInvoiceStatus("));
  check("3-10 Invoice still rejects status on the ordinary PATCH", /Invoice status must be changed via the invoice status endpoint/.test(inv));
}

// ===========================================================================
// 14-18. UI derives options from the same matrix and never fakes success.
// ===========================================================================
function testUiWiring() {
  const views = [
    [
      "Estimate/Quotation",
      "src/components/shared/SalesDocumentDetailsView.tsx",
      ["nextQuotationStatuses", "nextEstimateStatuses"],
      "updateQuotationStatus",
      "updateEstimateStatus",
    ],
    [
      "Purchase Order",
      "src/components/purchaseOrders/PurchaseOrderDetailsView.tsx",
      ["nextPurchaseOrderStatuses"],
      "updatePurchaseOrderStatus",
    ],
    ["Invoice", "src/components/invoices/InvoiceDetailsView.tsx", ["nextInvoiceStatuses"], "updateInvoiceStatus"],
  ] as const;

  for (const [label, file, helpers, ...fns] of views) {
    const src = strip(read(file));
    for (const h of helpers) {
      check(`14-18 ${label} derives options from the shared matrix (${h})`, src.includes(h));
    }
    check(
      `14-18 ${label} does NOT hardcode a full status option list`,
      !/const STATUS_OPTIONS = \[/.test(src),
    );
    for (const fn of fns) {
      check(`14-18 ${label} still calls the context ${fn}`, src.includes(fn));
    }
    // 15-16 disabled + loading while pending
    check(`14-18 ${label} disables the control while pending`, /disabled=\{isTransitioning\}/.test(src));
    check(`14-18 ${label} marks the control busy while pending`, /aria-busy=\{isTransitioning\}/.test(src));
    check(`14-18 ${label} tracks the in-flight transition from context`, /transitioningDocument/.test(src));
    // 17 terminal -> read-only, no empty select
    check(
      `14-18 ${label} renders read-only for a terminal status`,
      /nextStatusOptions\.length === 0/.test(src),
    );
    // 18 never claims success locally
    check(
      `14-18 ${label} never setState's the status itself`,
      !/set[A-Za-z]+\(\(prev\)\s*=>\s*prev\.map\([^)]*=>\s*\(\{\s*\.\.\./.test(src),
    );
  }

  // 12 conversion behavior unchanged
  const ctx = strip(read("src/context/AppContext.tsx"));
  check("14-18 conversion single-flight ref is intact", (ctx.match(/convertingRef\.current = id;/g) ?? []).length === 3);
  check("14-18 context transitions call the server API", (ctx.match(/Api\.transitionStatus\(/g) ?? []).length >= 4);
  check("14-18 context never setStates a status locally", !/set(?:Invoices|Quotations|Estimates|PurchaseOrders)\(\(prev\)\s*=>\s*prev\.map\([a-z]+\s*=>\s*\([a-z]+\.id === id \? \{ \.\.\./.test(ctx));
  // 15d the loading indicator is per-document: finishing one transition must
  // keep another in-flight document's indicator alive (4 transitions, 4 blocks).
  check(
    "14-18 finishing one transition keeps a concurrent document's indicator",
    (ctx.match(/setTransitioningDocument\(\s*transitioningRef\.current \? \{ id: transitioningRef\.current \} : null,?\s*\)/g) ?? []).length === 4,
  );
  // 13 delete remains rejected after any transition
  for (const [label, file] of [
    ["Estimate", "src/lib/sales-document/estimate-service.ts"],
    ["Quotation", "src/lib/sales-document/quotation-service.ts"],
    ["Purchase Order", "src/lib/sales-document/purchase-order-service.ts"],
  ] as const) {
    const del = fnBody(strip(read(file)), "export async function delete");
    check(`14-18 ${label} still cannot be deleted in any status`, /throw new ConflictError\(/.test(del) && !/prisma\.[a-zA-Z]+\.delete/.test(del));
  }
}

// ===========================================================================
// 16-19. The user-approved policy is pinned EXACTLY, independent of the matrix
//        being the source of truth for the other tests. If the matrix changes
//        deliberately this block must change deliberately too; it prevents an
//        accidental "receiving progression" (Accepted / Partially Received
//        edges) or a backwards/self edge from reappearing.
// ===========================================================================
function testApprovedPolicyPinned() {
  // Estimate / Quotation: Draft -> [Sent]; Sent -> [Accepted, Rejected, Expired];
  // all other statuses terminal exactly as approved.
  check(
    "16   Estimate matrix pins Draft->[Sent], Sent->[Accepted,Rejected,Expired], rest terminal",
    JSON.stringify(ESTIMATE_STATUS_TRANSITIONS) ===
      JSON.stringify({
        Draft: ["Sent"],
        Sent: ["Accepted", "Rejected", "Expired"],
        Accepted: [],
        Rejected: [],
        Expired: [],
      }),
  );
  check(
    "16   Quotation matrix pins Draft->[Sent], Sent->[Accepted,Rejected,Expired], rest terminal",
    JSON.stringify(QUOTATION_STATUS_TRANSITIONS) ===
      JSON.stringify({
        Draft: ["Sent"],
        Sent: ["Accepted", "Rejected", "Expired"],
        Accepted: [],
        Rejected: [],
        Expired: [],
      }),
  );
  // Purchase Order: Draft -> [Sent]; Sent -> all five later statuses; every
  // status AFTER Draft is terminal (no Accepted/Partially Received progression).
  check(
    "16   PO matrix pins Draft->[Sent], Sent->all five, all others terminal",
    JSON.stringify(PURCHASE_ORDER_STATUS_TRANSITIONS) ===
      JSON.stringify({
        Draft: ["Sent"],
        Sent: ["Accepted", "Partially Received", "Received", "Cancelled"],
        Accepted: [],
        "Partially Received": [],
        Received: [],
        Cancelled: [],
      }),
  );
  // 17 no backwards edge to Draft and no self-edge in any matrix.
  for (const [label, matrix] of [
    ["Estimate", ESTIMATE_STATUS_TRANSITIONS],
    ["Quotation", QUOTATION_STATUS_TRANSITIONS],
    ["Purchase Order", PURCHASE_ORDER_STATUS_TRANSITIONS],
    ["Invoice", INVOICE_STATUS_TRANSITIONS],
  ] as const) {
    const m = matrix as Record<string, readonly string[]>;
    for (const current of Object.keys(m)) {
      check(
        `17   ${label} '${current}' never transitions back to Draft`,
        !m[current].includes("Draft"),
      );
      check(
        `17   ${label} '${current}' has no self-edge`,
        !m[current].includes(current),
      );
    }
  }
}

// ===========================================================================
// 15b. The lifecycle endpoints are transition-only: PATCH and nothing else.
//      A GET/DELETE/POST/PUT on /status would expose or mutate state outside
//      the server-authoritative lifecycle, so none may exist.
// ===========================================================================
function testStatusRoutesArePatchOnly() {
  const routes = [
    "src/app/api/estimates/[id]/status/route.ts",
    "src/app/api/quotations/[id]/status/route.ts",
    "src/app/api/purchase-orders/[id]/status/route.ts",
    "src/app/api/invoices/[id]/status/route.ts",
  ];
  for (const file of routes) {
    const src = strip(read(file));
    check(`15b  ${path.basename(path.dirname(file))} route exports PATCH`, /export async function PATCH\(/.test(src));
    check(`15b  ${path.basename(path.dirname(file))} route has no GET`, !/export async function GET\(/.test(src));
    check(`15b  ${path.basename(path.dirname(file))} route has no DELETE`, !/export async function DELETE\(/.test(src));
    check(`15b  ${path.basename(path.dirname(file))} route has no POST`, !/export async function POST\(/.test(src));
    check(`15b  ${path.basename(path.dirname(file))} route has no PUT`, !/export async function PUT\(/.test(src));
    check(`15b  ${path.basename(path.dirname(file))} route enforces its rate-limit bucket`, /enforceRateLimit\(request, "[a-z-]*-status"\)/.test(src));
    check(`15b  ${path.basename(path.dirname(file))} route delegates to the transition service`, /transition[A-Za-z]+Status\(/.test(src));
  }
}

// ===========================================================================
// 15c. The status write is a single atomic UPDATE keyed by the document id.
//      Reviewed decision: mirror the reference transitionInvoiceStatus exactly
//      (read-status -> validate -> one atomic update). No updateMany, no
//      multi-statement transaction, no deleteMany — a lost-update is limited to
//      a legal target because the guard ran on the DB-read status, and the UI
//      single-flight ref already blocks same-client races.
// ===========================================================================
function testStatusWriteIsSingleAtomicUpdate() {
  const services = [
    ["Estimate", "src/lib/sales-document/estimate-service.ts", "export async function transitionEstimateStatus(", "prisma.estimate"],
    ["Quotation", "src/lib/sales-document/quotation-service.ts", "export async function transitionQuotationStatus(", "prisma.quotation"],
    ["Purchase Order", "src/lib/sales-document/purchase-order-service.ts", "export async function transitionPurchaseOrderStatus(", "prisma.purchaseOrder"],
  ] as const;
  for (const [label, file, decl, model] of services) {
    const body = fnBody(strip(read(file)), decl);
    check(
      `15c  ${label} status write is a single atomic ${model}.update`,
      new RegExp(`${model}\\.update\\(\\{`).test(body) &&
        /data:\s*\{\s*status:\s*target\s*\}/.test(body),
    );
    check(`15c  ${label} status write never uses updateMany`, !new RegExp(`${model}\\.updateMany`).test(body));
    check(`15c  ${label} status write never uses a transaction`, !/\$transaction/.test(body));
    check(`15c  ${label} status write never deletes`, !new RegExp(`${model}\\.delete(Many)?\\b`).test(body));
  }
}

// ===========================================================================
// 15. No status is deletable and no transition creates a deletable state.
//      Every status in every matrix is a terminal-or-lifecycle state; the
//      delete services reject unconditionally, so no edge can re-enable delete.
// ===========================================================================
function testNoTransitionEnablesDelete() {
  for (const [label, matrix, statuses] of [
    ["Estimate", ESTIMATE_STATUS_TRANSITIONS, ESTIMATE_STATUSES],
    ["Quotation", QUOTATION_STATUS_TRANSITIONS, QUOTATION_STATUSES],
    ["Purchase Order", PURCHASE_ORDER_STATUS_TRANSITIONS, PURCHASE_ORDER_STATUSES],
  ] as const) {
    // Every reachable status is either terminal or has a defined forward edge;
    // none maps to a "deletable" concept.
    for (const s of statuses) {
      check(
        `15   ${label} '${s}' has a defined (possibly empty) outgoing edge set`,
        Object.prototype.hasOwnProperty.call(matrix, s),
      );
    }
  }
}

// ===========================================================================
// Run
// ===========================================================================
function main() {
  console.log("--- transition matrix, valid + invalid (1-2) ---");
  testMatrix();
  console.log("--- UI option helper matches the matrix exactly ---");
  testUiHelpersMatchMatrix();
  console.log("--- service wiring (3-13) ---");
  testServiceWiring();
  console.log("--- Invoice lifecycle unchanged (3-10) ---");
  testInvoiceUnchanged();
  console.log("--- UI derives options + no fake success (14-18) ---");
  testUiWiring();
  console.log("--- approved policy pinned (16-19) ---");
  testApprovedPolicyPinned();
  console.log("--- status routes are PATCH-only (15b) ---");
  testStatusRoutesArePatchOnly();
  console.log("--- status write is a single atomic update (15c) ---");
  testStatusWriteIsSingleAtomicUpdate();
  console.log("--- no transition enables delete (15) ---");
  testNoTransitionEnablesDelete();
  console.log(`\nDOCUMENT-STATUS-LIFECYCLE: ${passed} passed, ${failed} failed`);
  if (failures.length) {
    console.log("Failed:" + failures.map((f) => `\n  - ${f}`).join(""));
    process.exit(1);
  }
}

main();
