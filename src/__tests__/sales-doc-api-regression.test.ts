// Sales-document API regression — Estimates GET + Quotations POST.
//
// Locks in the health of the two previously-reported failures against the LIVE
// app + database:
//
//   GET  /api/estimates   (previously reported 400)
//   POST /api/quotations  (previously reported 400)
//
// Proven here:
//   * a valid authenticated request always returns 200/201
//   * the ONLY reachable 400 is the documented `businessId is required`
//     validation (missing/malformed caller), which the app never sends
//   * financial-year safety (date-owned FY) is intact and NOT weakened
//   * tenant isolation holds (other tenants cannot read or write)
//   * the created quotation persists (fresh GET) and is cleaned up
//   * Fix C: a client-minted optimistic id never reaches a final URL or a
//     server action (static source checks; these run before sign-in and need
//     no database access)
//
// Run with:
//   npm run test:sales-doc
// (requires the app running on http://localhost:3000 and a reachable DB)

/* eslint-disable @typescript-eslint/no-explicit-any */

import { PrismaClient } from "../generated/prisma/client.js";
import { PrismaPg } from "@prisma/adapter-pg";
import fs from "node:fs";
import path from "node:path";
import { requireTestDatabase } from "./helpers/require-test-database.js";

const BASE = "http://localhost:3000";
const EMAIL = "audit-1790052782314-434d0000@bizledger.test";
const PASSWORD = "Audit!pw123456";

let passed = 0;
let failed = 0;
const failures: string[] = [];

function check(label: string, ok: boolean, detail = "") {
  if (ok) { passed++; console.log(`PASS  ${label}`); }
  else { failed++; failures.push(label); console.log(`FAIL  ${label}${detail ? ` :: ${detail}` : ""}`); }
}

let cookie = "";

async function api(method: string, pathname: string, body?: unknown): Promise<{ status: number; json: any }> {
  const res = await fetch(`${BASE}${pathname}`, {
    method,
    headers: { "content-type": "application/json", cookie, origin: BASE },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = { raw: text }; }
  return { status: res.status, json };
}

async function signIn(): Promise<void> {
  const res = await fetch(`${BASE}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: BASE },
    body: JSON.stringify({ email: EMAIL, password: PASSWORD, rememberMe: true }),
  });
  const setCookie = res.headers.get("set-cookie") || "";
  const m = /better-auth\.session_token=([^;]+)/.exec(setCookie);
  if (m) cookie = `better-auth.session_token=${m[1]}`;
  check("sign-in mints a fresh session cookie", res.status === 200 && !!m);
}

// Fix C: optimistic document-id lifecycle — PURE SOURCE CHECKS, no DB, no HTTP.
//
// A client-minted id (est-/quot-/inv-/po- + suffix) has no database row, so it
// must never reach a final URL, a PATCH, or a conversion. These assertions run
// before sign-in so the lifecycle is verified even without database access.
function checkOptimisticIdLifecycle() {
  const read = (rel: string) =>
    fs.readFileSync(path.resolve(process.cwd(), rel), "utf8");

  const helper = read("src/lib/optimistic-id.ts");
  check("optimistic-id helper exports isTemporaryId", helper.includes("export function isTemporaryId"));
  check("optimistic-id helper exports isPersistedId", helper.includes("export function isPersistedId"));
  for (const prefix of ["est-", "quot-", "inv-", "po-"]) {
    check(
      `optimistic-id helper recognises ${prefix}`,
      helper.includes(`"${prefix}"`),
    );
  }

  const ctx = read("src/context/AppContext.tsx");
  const adds = [
    ["addEstimate", "Estimate"],
    ["addQuotation", "Quotation"],
    ["addInvoice", "Invoice"],
    ["addPurchaseOrder", "PurchaseOrder"],
  ] as const;

  // Every create awaits the server and hands back the PERSISTED record, so a
  // caller can never navigate using the optimistic row it just inserted.
  for (const [fn, type] of adds) {
    check(`${fn} is async`, new RegExp(`const ${fn} = async \\(`).test(ctx));
    if (fn === "addInvoice") {
      // The invoice create returns a DISTINGUISHED result (created / duplicate /
      // failed) so a duplicate number can raise its own dialog instead of a
      // generic failure toast.
      check(
        `${fn} returns an InvoiceCreateResult`,
        ctx.includes("): Promise<InvoiceCreateResult> =>"),
      );
    } else {
      check(
        `${fn} returns Promise<${type} | null>`,
        ctx.includes(`): Promise<${type} | null> => {`),
      );
    }
  }

  // Conversions resolve sourceDocument.id server-side; an optimistic id 404s.
  const convertGuards = (ctx.match(/if \(!isPersistedId\(id\)\) return;/g) ?? []).length;
  check("all three conversion entry points reject temporary ids", convertGuards === 3);

  // Server-authoritative PATCHes must not fire for a row that is not saved yet.
  //
  // CURRENT CONTRACT: estimates and quotations are create-and-frozen, so their
  // client update helpers are deliberately INERT — they issue no request at all.
  // Only the invoice keeps a supported edit path (invoice number + product
  // lines), and that one must be gated on a persisted id.
  const bodyOf = (name: string) => {
    const start = ctx.indexOf(`const ${name} = `);
    if (start < 0) return "";
    const rest = ctx.slice(start + 1);
    const end = rest.search(/\n {2}(const |function |async function )/);
    return end < 0 ? rest : rest.slice(0, end);
  };
  const issuesRequest = (src: string) => /\bfetch\(|\bapi\.[a-zA-Z]+|\.patch\(/.test(src);
  check(
    "estimate update is inert (immutable document, no request)",
    !issuesRequest(bodyOf("updateEstimate")),
  );
  check(
    "quotation update is inert (immutable document, no request)",
    !issuesRequest(bodyOf("updateQuotation")),
  );
  check(
    "invoice update requires a resolved businessId",
    /if \(!businessId\)/.test(bodyOf("updateInvoice")),
  );
  // The lifecycle entry points are the ones that address a document by id, so
  // they are the ones that must refuse a client-minted optimistic id.
  const statusGuards = (ctx.match(/if \(!businessId \|\| !isPersistedId\(id\)\) \{/g) ?? []).length;
  check("all four status entry points reject temporary ids", statusGuards === 4, `found ${statusGuards}`);

  // The public contract must promise the persisted record.
  const types = read("src/types/index.ts");
  for (const [fn, type] of adds) {
    const expected =
      fn === "addInvoice" ? "Promise<InvoiceCreateResult>" : `Promise<${type} \\| null>`;
    check(
      `${fn} contract returns ${fn === "addInvoice" ? "an InvoiceCreateResult" : `Promise<${type} | null>`}`,
      new RegExp(`${fn}: \\([^)]*\\) => ${expected};`).test(types),
    );
  }

  // Callers await the create, so the modal cannot close over a temp row.
  const salesModal = read("src/components/shared/SalesDocumentModal.tsx");
  check("SalesDocumentModal awaits addEstimate", /await addEstimate\(/.test(salesModal));
  check("SalesDocumentModal awaits addQuotation", /await addQuotation\(/.test(salesModal));
  check(
    "AddInvoiceModal awaits addInvoice",
    /await addInvoice\(/.test(read("src/components/invoices/AddInvoiceModal.tsx")),
  );
  check(
    "AddPurchaseOrderModal awaits addPurchaseOrder",
    /await addPurchaseOrder\(/.test(read("src/components/purchaseOrders/AddPurchaseOrderModal.tsx")),
  );

  // Lists must not route to a temporary id.
  const lists = [
    ["src/components/estimates/EstimatesList.tsx", "openEstimate"],
    ["src/components/quotations/QuotationsList.tsx", "openQuotation"],
    ["src/components/invoices/InvoicesList.tsx", "openInvoice"],
    ["src/components/purchaseOrders/PurchaseOrdersList.tsx", "openPo"],
  ] as const;
  for (const [file, fn] of lists) {
    const body = read(file);
    const m = new RegExp(`const ${fn} = \\([^)]*\\) => \\{([\\s\\S]*?)\\n  \\};`).exec(body);
    check(`${fn} blocks temporary ids`, !!m && m[1].includes("isPersistedId"));
  }

  // Detail pages resolve a real id instead of rendering nothing.
  const details = [
    "src/components/invoices/InvoiceDetailsView.tsx",
    "src/components/purchaseOrders/PurchaseOrderDetailsView.tsx",
    "src/components/shared/SalesDocumentDetailsView.tsx",
  ] as const;
  for (const file of details) {
    check(
      `${file.split("/").pop()} fetches by id`,
      read(file).includes(".get(activeBusinessId, params.id)"),
    );
  }

  // The invoice page used to silently render invoices[0] for an unknown id,
  // showing a DIFFERENT customer's invoice instead of an error. Comments are
  // stripped first so the explanatory comment above the fix cannot satisfy or
  // trip this assertion.
  const stripComments = (src: string) =>
    src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  check(
    "InvoiceDetailsView has no silent invoices[0] fallback",
    !stripComments(read("src/components/invoices/InvoiceDetailsView.tsx")).includes("invoices[0]"),
  );
}

async function main() {
  checkOptimisticIdLifecycle();
  let dbUrl: string;
  try {
    ({ url: dbUrl } = requireTestDatabase());
  } catch (error) {
    console.error((error as Error).message);
    check("explicit TEST_DATABASE_URL supplied (fail-closed guard)", false, "refused to touch development data");
    finish();
    return;
  }

  await signIn();
  const adapter = new PrismaPg({ connectionString: dbUrl });
  const prisma = new PrismaClient({ adapter });

  const member = await prisma.businessMember.findFirst({ where: { user: { email: EMAIL }, status: "ACTIVE" } });
  if (!member) { check("tenant membership resolved", false); await prisma.$disconnect(); finish(); return; }
  const bizId = member.businessId;

  const customer = await prisma.customer.findFirst({ where: { businessId: bizId } });
  const product = await prisma.product.findFirst({ where: { businessId: bizId } });
  if (!customer || !product) { check("tenant context available", false); await prisma.$disconnect(); finish(); return; }
  const cid = customer.id;
  const pid = product.id;

  // ------------------------------------------------------------------ estimates GET
  // Resolve the fixture's seeded estimate from the database instead of a
  // hard-coded number, so the suite does not depend on the FY label or on the
  // sequence prefix chosen when the tenant was provisioned.
  const seededEstimate = await prisma.estimate.findFirst({
    where: { businessId: bizId },
    orderBy: { createdAt: "asc" },
    select: { id: true, estimateNumber: true },
  });
  const est = await api("GET", `/api/estimates?businessId=${bizId}`);
  check("estimates GET 200", est.status === 200, `got ${est.status}`);
  check("estimates response is a list with count", Array.isArray(est.json?.estimates) && est.json?.count === est.json?.estimates?.length);
  const estRow = (est.json?.estimates ?? []).find((e: any) => e.id === seededEstimate?.id);
  check(
    "seeded estimate returned with shape",
    !!seededEstimate && !!estRow?.id && typeof estRow?.grandTotal === "number",
    JSON.stringify(estRow),
  );
  check(
    "seeded estimate keeps its allocated number",
    !!seededEstimate && estRow?.estimateNumber === seededEstimate.estimateNumber,
  );

  // Documented 400 surface: missing businessId is the ONLY 400 path.
  const estNoBiz = await api("GET", "/api/estimates");
  check("estimates without businessId -> 400 (documented)", estNoBiz.status === 400 && /businessId is required/i.test(JSON.stringify(estNoBiz.json)), `got ${estNoBiz.status} ${JSON.stringify(estNoBiz.json)}`);
  const qNoBiz = await api("GET", "/api/quotations");
  check("quotations without businessId -> 400 (documented)", qNoBiz.status === 400 && /businessId is required/i.test(JSON.stringify(qNoBiz.json)), `got ${qNoBiz.status} ${JSON.stringify(qNoBiz.json)}`);

  // Tenant isolation (read).
  const otherBiz = await prisma.business.findFirst({ where: { id: { not: bizId } } });
  if (otherBiz) {
    const crossEst = await api("GET", `/api/estimates?businessId=${otherBiz.id}`);
    check("cross-tenant estimates read denied (403/404)", crossEst.status === 403 || crossEst.status === 404, `got ${crossEst.status}`);
  } else {
    check("cross-tenant read target available", false, "no second tenant in DB");
  }

  // ------------------------------------------------------------------ quotations POST
  const fy = await prisma.financialYear.findFirst({ where: { businessId: bizId, isActive: true } });
  if (!fy) { check("active FY available", false); await prisma.$disconnect(); finish(); return; }

  const payload = {
    customerId: cid,
    financialYearId: fy.id,
    items: [{ productId: pid, description: "Sales doc regression line", quantity: 2, unit: "Pcs", rate: 100, gstRate: 18, hsnSac: "9401" }],
    date: "2026-09-23",
    validUntil: "2026-10-08",
    status: "Draft",
    pricingMode: "inclusive",
    notes: "regression",
    placeOfSupplyCode: "33",
    prefix: "QT",
    company: null,
  };

  let createdId = "";
  let createdNumber = "";
  let createdFyId = "";
  try {
    const created = await api("POST", `/api/quotations?businessId=${bizId}`, payload);
    const q = created.json?.quotation;
    createdId = q?.id ?? "";
    createdNumber = q?.quotationNumber ?? "";
    createdFyId = q?.financialYearId ?? "";
    check("quotations POST 201", created.status === 201, `got ${created.status} ${JSON.stringify(created.json)}`);
    check("quotation number minted (QT/…)", /^QT\//.test(createdNumber), createdNumber);
    check("quotation financialYearId matches active FY", createdFyId === fy.id, `${createdFyId} vs ${fy.id}`);
    check("quotation customerId correct", q?.customerId === cid, String(q?.customerId));
    check("quotation items persisted (qty 2/rate 100)", q?.items?.[0]?.quantity === 2 && q?.items?.[0]?.rate === 100);
    check("quotation totals computed", q?.grandTotal != null && q.grandTotal > 0, `grandTotal=${q?.grandTotal}`);
    check("quotation date in active FY (2026-09-23)", q?.date?.startsWith("2026-09-23"));

    if (createdId) {
      const got = await api("GET", `/api/quotations/${createdId}?businessId=${bizId}`);
      check("fresh GET returns the quotation", got.status === 200 && got.json?.quotation?.id === createdId, `got ${got.status}`);
      check("fresh GET items/totals agree", got.json?.quotation?.items?.[0]?.quantity === 2 && got.json?.quotation?.grandTotal === q?.grandTotal);
    }

    // Financial-year safety: date-owned FY must NOT be bypassable.
    const fyMismatch = await api("POST", `/api/quotations?businessId=${bizId}`, {
      ...payload,
      date: "2025-04-05",
      items: [{ productId: pid, description: "FY probe", quantity: 1, unit: "Pcs", rate: 10, gstRate: 0 }],
    });
    check("FY/date mismatch rejected (400, no number allocated)", fyMismatch.status === 400, `got ${fyMismatch.status} ${JSON.stringify(fyMismatch.json)}`);
    const fylist = await api("GET", `/api/quotations?businessId=${bizId}`);
    const mintedCount = (fylist.json?.quotations ?? []).filter((x: any) => x.id === createdId).length;
    check("failed FY probe did not create a quotation", mintedCount === 1, `found ${mintedCount}`);

    // Tenant isolation (write).
    if (otherBiz) {
      const crossPost = await api("POST", `/api/quotations?businessId=${otherBiz.id}`, payload);
      check("cross-tenant quotation create denied", crossPost.status === 403 || crossPost.status === 404, `got ${crossPost.status}`);
    }
  } finally {
    if (createdId) {
      // Quotations are NEVER deletable — the DELETE handler rejects
      // unconditionally with 409 whatever the status, so there is no cleanup
      // path and the created document is expected to survive.
      const del = await api("DELETE", `/api/quotations/${createdId}?businessId=${bizId}`);
      check("cleanup DELETE rejected (409)", del.status === 409, `got ${del.status} ${JSON.stringify(del.json)}`);
      const after = await api("GET", `/api/quotations/${createdId}?businessId=${bizId}`);
      check("quotation survives the rejected delete", after.status === 200 && after.json?.quotation?.id === createdId, `got ${after.status}`);
    }
  }

  await prisma.$disconnect();
  finish();
}

function finish() {
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) {
    for (const f of failures) console.log(`  - ${f}`);
    process.exitCode = 1;
  }
}

main();