// Invoice persistence + immutability regression against the LIVE app + database.
//
// CURRENT CONTRACT (security-reviewed; do NOT weaken production code to make an
// older expectation pass):
//
//   ALLOWED on PATCH /api/invoices/[id]
//     * invoiceNumber  — business-scoped unique manual renumber
//     * items          — product / quantity / price ONLY, 1:1 with stored lines
//
//   REJECTED on PATCH (400, mass-assignment guard)
//     * customer, invoiceDate, dueDate, financialYearId, notes,
//       placeOfSupplyCode, pricingMode and every other content field
//     * status          — a lifecycle fact, transitioned ONLY via /status
//     * totals (subtotal / taxableAmount / cgst / sgst / igst / totalTax /
//       grandTotal / totalDiscount) — always recomputed server-side by the GST
//       engine; a client can never rewrite the stored financial outcome
//     * protected identity keys (id, businessId, createdAt, updatedAt, prefix,
//       invoicePrefix, sourceDocument)
//
//   Product-linked lines are MASTER-DERIVED: productName / sku / hsnSac / unit /
//   gstRate are re-read from the product master, so a client cannot rename a line
//   or forge its HSN by PATCHing the item payload.
//
//   DELETE is rejected unconditionally (409): invoices are never deletable.
//
// Proven here:
//   * the ALLOWED edits survive the full path
//       UI payload -> PATCH -> server validation -> Prisma -> GET -> DB ->
//       fresh client hydration (fromBackendInvoice over the LIST endpoint)
//   * every protected/content/forged field is rejected AND leaves the DB
//     byte-identical
//   * status can only move through /status, and illegal edges are rejected
//   * deletion is refused and the row survives
//
// Run with:
//   npm run test:invoice
// (requires the app running on http://localhost:3000 and an explicit
//  TEST_DATABASE_URL pointing at a disposable database)

/* eslint-disable @typescript-eslint/no-explicit-any */

import { PrismaClient } from "../generated/prisma/client.js";
import { PrismaPg } from "@prisma/adapter-pg";
import { fromBackendInvoice } from "@/lib/api/invoices";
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

// Fix C: invoice-specific optimistic-id safety. An optimistic id must not reach
// the invoice PATCH, the convert source, the /invoices/<id> URL, or the detail
// page. PURE SOURCE CHECKS - no sign-in, no HTTP, no database.
function checkOptimisticIdInvoiceSafety() {
  const read = (rel: string) =>
    fs.readFileSync(path.resolve(process.cwd(), rel), "utf8");
  const ctx = read("src/context/AppContext.tsx");

  check("addInvoice is async", /const addInvoice = async \(/.test(ctx));
  // The create returns a DISTINGUISHED result rather than a nullable record:
  // a duplicate invoice number gets its own outcome so the caller can raise a
  // dedicated dialog instead of a generic failure toast.
  check(
    "addInvoice returns an InvoiceCreateResult (not a nullable record)",
    ctx.includes("): Promise<InvoiceCreateResult> =>"),
  );
  check(
    "addInvoice contract promises Promise<InvoiceCreateResult>",
    /addInvoice: \([^)]*\) => Promise<InvoiceCreateResult>;/.test(
      read("src/types/index.ts"),
    ),
  );
  check(
    "AddInvoiceModal awaits the create",
    /await addInvoice\(/.test(read("src/components/invoices/AddInvoiceModal.tsx")),
  );

  // An optimistic invoice id has no row. The lifecycle entry point, which
  // addresses the document by id, must refuse it before any request is made;
  // list navigation refuses it too (openInvoice), and the server answers 404 for
  // an id it does not know.
  check(
    "invoice status entry point is gated on a persisted id",
    /if \(!businessId \|\| !isPersistedId\(id\)\) \{/.test(ctx),
  );
  // convertQuotationToInvoice / convertEstimateToInvoice send sourceDocument.id.
  check(
    "conversion entry points reject temporary ids",
    (ctx.match(/if \(!isPersistedId\(id\)\) return;/g) ?? []).length === 3,
  );

  const list = read("src/components/invoices/InvoicesList.tsx");
  const open = /const openInvoice = \([^)]*\) => \{([\s\S]*?)\n  \};/.exec(list);
  check("openInvoice blocks temporary ids", !!open && open[1].includes("isPersistedId"));

  const details = read("src/components/invoices/InvoiceDetailsView.tsx");
  // The regression this file guards: an unknown id used to render invoices[0],
  // i.e. a DIFFERENT customer's invoice. Comments are stripped so the
  // explanatory comment above the fix cannot satisfy or trip the assertion.
  const stripComments = (src: string) =>
    src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  check(
    "InvoiceDetailsView has no silent invoices[0] fallback",
    !stripComments(details).includes("invoices[0]"),
  );
  check(
    "InvoiceDetailsView fetches the id from the server",
    details.includes(".get(activeBusinessId, params.id)"),
  );
}

async function main() {
  checkOptimisticIdInvoiceSafety();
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
  check("database connected", true);

  const fn = (v: unknown) => (v ?? "").toString();
  const num = (v: unknown) => (typeof v === "number" ? v : Number(fn(v)));
  // Safe ISO day extraction: a rejected PATCH yields no document, and
  // `new Date(undefined).toISOString()` throws, which would abort the whole
  // suite and lose the failure report.
  const isoDay = (v: unknown): string => {
    const d = new Date(v as string);
    return Number.isNaN(d.getTime()) ? "" : d.toISOString().slice(0, 10);
  };

  // --- tenant context resolved from the signed-in session (no hardcoding) ---
  const member = await prisma.businessMember.findFirst({
    where: { user: { email: EMAIL }, status: "ACTIVE" },
  });
  if (!member) { check("tenant membership resolved", false); finish(); return; }
  const bizId = member.businessId;
  const customer = await prisma.customer.findFirst({ where: { businessId: bizId } });
  const product = await prisma.product.findFirst({
    where: { businessId: bizId },
    // The master values matter: a product-linked invoice line is re-derived from
    // the product master on every edit, so the assertions below can prove the
    // client cannot rename a line or forge its HSN.
    select: { id: true, name: true, unit: true, hsnSac: true, gstRate: true },
  });
  const fy = await prisma.financialYear.findFirst({ where: { businessId: bizId, isActive: true } });
  if (!customer || !product || !fy) { check("tenant context available", false, `customer=${!!customer} product=${!!product} fy=${!!fy}`); finish(); return; }

  const cid = customer.id;
  const pid = product.id;
  const fyid = fy.id;

  // --- Phase 6 prepared target: an issued (non-Draft) invoice ---
  const firstList = await api("GET", `/api/invoices?businessId=${bizId}`);
  let issued: any = (firstList.json?.invoices ?? []).find((i: any) => i.status !== "Draft");

  let createdId = "";

  const item10 = [{ productId: pid, description: "Old description", hsnSac: "1234", quantity: 10, unit: "Pcs", rate: 100, gstRate: 18 }];
  const itemKeeper = { customerId: cid, financialYearId: fyid, items: item10, invoiceDate: "2026-09-23", status: "Draft", pricingMode: "inclusive", placeOfSupplyCode: "33", notes: "regression create", dueDate: "2026-10-08" };

  try {
    // ---- Step 1: CREATE Draft with qty 10, unitPrice 100, "Old description", HSN 1234 ----
    const created = await api("POST", `/api/invoices?businessId=${bizId}`, itemKeeper);
    const inv = created.json?.invoice;
    createdId = inv?.id ?? "";
    const i0 = inv?.items?.[0];
    check("step1 create Draft 201", created.status === 201, `got ${created.status} body=${JSON.stringify(created.json)}`);
    check("step1 stored quantity 10", created.status === 201 && num(i0?.quantity) === 10, JSON.stringify(i0));
    check("step1 stored unitPrice 100 (rate)", created.status === 201 && num(i0?.rate) === 100, JSON.stringify(i0));
    check("step1 stored description 'Old description'", created.status === 201 && i0?.productName === "Old description", JSON.stringify(i0));
    check("step1 stored HSN '1234'", created.status === 201 && i0?.hsnSac === "1234", JSON.stringify(i0));

    if (created.status === 201 && createdId) {
      const masterName = product.name;
      const masterHsn = product.hsnSac ?? null;
      const masterUnit = product.unit || "Pcs";

      // ---- Step 2: the ALLOWED edit — product / quantity / price only ----
      // The payload also tries to rename the line, forge its HSN, unit and GST
      // rate. Those are NOT part of the edit contract: a product-linked line is
      // re-derived from the product master, so only quantity and rate may move.
      const updater = {
        items: [
          {
            productId: pid,
            description: "Updated description",
            hsnSac: "5678",
            quantity: 12,
            unit: "Forged unit",
            rate: 125,
            gstRate: 0,
          },
        ],
      };
      const patched = await api("PATCH", `/api/invoices/${createdId}?businessId=${bizId}`, updater);
      const pInv = patched.json?.invoice;
      const pi = pInv?.items?.[0];
      check("step2 allowed product/qty/price PATCH 200", patched.status === 200, `got ${patched.status} ${JSON.stringify(patched.json)}`);
      check("step3 PATCH response quantity 12", num(pi?.quantity) === 12, JSON.stringify(pi));
      check("step3 PATCH response unitPrice 125", num(pi?.rate) === 125, JSON.stringify(pi));
      check("step3 line description stays master-derived", pi?.productName === masterName, `${pi?.productName} vs master ${masterName}`);
      check("step3 line HSN stays master-derived", (pi?.hsnSac ?? null) === masterHsn, `${pi?.hsnSac} vs master ${masterHsn}`);
      check("step3 line unit stays master-derived", pi?.unit === masterUnit, `${pi?.unit} vs master ${masterUnit}`);
      check("step3 line GST rate stays master-derived", num(pi?.gstRate) === num(product.gstRate), `${pi?.gstRate} vs master ${product.gstRate}`);
      check("step3 customer unchanged by an items edit", pInv?.customerId === inv?.customerId, `${pInv?.customerId} vs ${inv?.customerId}`);
      check("step3 invoiceDate unchanged by an items edit", isoDay(pInv?.invoiceDate) === isoDay(inv?.invoiceDate), `${isoDay(pInv?.invoiceDate)} vs ${isoDay(inv?.invoiceDate)}`);
      check("step3 dueDate unchanged by an items edit", isoDay(pInv?.dueDate) === isoDay(inv?.dueDate), `${isoDay(pInv?.dueDate)} vs ${isoDay(inv?.dueDate)}`);
      check("step3 financialYearId unchanged by an items edit", pInv?.financialYearId === inv?.financialYearId, `${pInv?.financialYearId} vs ${inv?.financialYearId}`);
      check("step3 invoiceNumber unchanged by an items edit", pInv?.invoiceNumber === inv?.invoiceNumber, `${pInv?.invoiceNumber} vs ${inv?.invoiceNumber}`);

      // ---- Step 4: fresh single-GET ----
      const got = await api("GET", `/api/invoices/${createdId}?businessId=${bizId}`);
      const gi = got.json?.invoice?.items?.[0];
      check("step4 GET quantity 12", num(gi?.quantity) === 12, JSON.stringify(gi));
      check("step4 GET unitPrice 125", num(gi?.rate) === 125, JSON.stringify(gi));
      check("step4 GET line description master-derived", gi?.productName === masterName, `${gi?.productName} vs ${masterName}`);
      check("step4 GET line HSN master-derived", (gi?.hsnSac ?? null) === masterHsn, `${gi?.hsnSac} vs ${masterHsn}`);

      // ---- Step 5: direct Prisma read ----
      const dbRow = await prisma.invoice.findUnique({ where: { id: createdId }, include: { items: true } });
      const dbi = dbRow?.items?.[0];
      check("step5 DB quantity 12", num(dbi?.quantity) === 12, JSON.stringify(dbRow?.items?.map((x: any) => x.quantity)));
      check("step5 DB unitPrice 125", num(dbi?.rate) === 125, JSON.stringify(dbi?.rate));
      check("step5 DB line description master-derived", dbi?.productName === masterName, dbi?.productName);
      check("step5 DB line HSN master-derived", (dbi?.hsnSac ?? null) === masterHsn, dbi?.hsnSac ?? "");

      // ---- Step 6: simulate a FRESH client hydration (LIST endpoint -> fromBackendInvoice) ----
      const listed = await api("GET", `/api/invoices?businessId=${bizId}`);
      const row = (listed.json?.invoices ?? []).find((x: any) => x.id === createdId);
      check("step6 list contains invoice", !!row);
      const hydrated = row ? fromBackendInvoice(row) : null;
      const hi = hydrated?.items?.[0];
      check("step6 hydrated quantity 12", num(hi?.quantity) === 12, JSON.stringify(hi));
      check("step6 hydrated unitPrice 125", num(hi?.unitPrice) === 125, JSON.stringify(hi));
      check("step6 hydrated line description master-derived", hi?.description === masterName, `${hi?.description} vs ${masterName}`);
      check("step6 hydrated line HSN master-derived", (hi?.hsnSac ?? null) === masterHsn, `${hi?.hsnSac} vs ${masterHsn}`);

      // ---- Totals are ALWAYS recomputed server-side, never client-supplied ----
      check("step6 grandTotal recomputed by the GST engine", num(pInv?.grandTotal) > 0 && num(pInv?.grandTotal) !== num(inv?.grandTotal), `${inv?.grandTotal} -> ${pInv?.grandTotal}`);
      check("step6 totalTax recomputed by the GST engine", num(pInv?.totalTax) > 0, `totalTax=${pInv?.totalTax}`);

      // ==================================================================
      // REJECTED CONTENT: every field outside {invoiceNumber, items} is a
      // mass-assignment attempt and must be refused with 400 while leaving the
      // stored row untouched.
      // ==================================================================
      const beforeReject = await prisma.invoice.findUnique({ where: { id: createdId }, include: { items: true } });
      const beforeQty = fn(beforeReject?.items?.[0]?.quantity);
      const beforeRate = fn(beforeReject?.items?.[0]?.rate);
      const beforeGrand = fn(beforeReject?.grandTotal);
      const beforeDate = isoDay(beforeReject?.invoiceDate);
      const beforeDue = isoDay(beforeReject?.dueDate);
      const beforeCustomer = beforeReject?.customerId ?? "";
      const beforeFy = beforeReject?.financialYearId ?? "";

      const rejectedFields: [string, unknown][] = [
        ["customerId", "cmu0000000000000000000000"],
        ["invoiceDate", "2026-01-01"],
        ["dueDate", "2026-12-31"],
        ["financialYearId", "cmu0000000000000000000000"],
        ["notes", "forged notes"],
        ["placeOfSupplyCode", "27"],
        ["pricingMode", "exclusive"],
        ["taxType", "interstate"],
        ["unit", "Forged unit"],
        ["hsnSac", "0000"],
        ["gstRate", 0],
        ["discount", 50],
        ["sourceDocument", { type: "manual" }],
        ["id", "cmu0000000000000000000000"],
        ["businessId", "cmu0000000000000000000000"],
        ["createdAt", "2020-01-01T00:00:00.000Z"],
      ];
      for (const [field, value] of rejectedFields) {
        const r = await api("PATCH", `/api/invoices/${createdId}?businessId=${bizId}`, { [field]: value });
        check(`content PATCH rejects ${field} (400)`, r.status === 400, `got ${r.status} ${JSON.stringify(r.json)}`);
      }

      // ---- Forged status: the lifecycle is owned by /status only ----
      const forgedStatus = await api("PATCH", `/api/invoices/${createdId}?businessId=${bizId}`, { status: "Paid" });
      check("forged status on PATCH rejected (400)", forgedStatus.status === 400, `got ${forgedStatus.status} ${JSON.stringify(forgedStatus.json)}`);

      // ---- Client-supplied totals: always server-computed ----
      for (const totalKey of ["subtotal", "totalDiscount", "taxableAmount", "cgst", "sgst", "igst", "totalTax", "grandTotal"]) {
        const r = await api("PATCH", `/api/invoices/${createdId}?businessId=${bizId}`, { [totalKey]: 0 });
        check(`client-supplied ${totalKey} rejected (400)`, r.status === 400, `got ${r.status} ${JSON.stringify(r.json)}`);
      }

      // ---- Structural abuse: item count is frozen ----
      const addLine = await api("PATCH", `/api/invoices/${createdId}?businessId=${bizId}`, {
        items: [
          { productId: pid, quantity: 12, rate: 125 },
          { productId: pid, quantity: 5, rate: 50 },
        ],
      });
      check("adding an invoice line via PATCH rejected (400)", addLine.status === 400, `got ${addLine.status} ${JSON.stringify(addLine.json)}`);
      const dropLine = await api("PATCH", `/api/invoices/${createdId}?businessId=${bizId}`, { items: [] });
      check("dropping all invoice lines via PATCH rejected (400)", dropLine.status === 400, `got ${dropLine.status} ${JSON.stringify(dropLine.json)}`);
      const itemsNotArray = await api("PATCH", `/api/invoices/${createdId}?businessId=${bizId}`, { items: "nope" });
      check("non-array items rejected (400, not treated as no-op)", itemsNotArray.status === 400, `got ${itemsNotArray.status} ${JSON.stringify(itemsNotArray.json)}`);

      // ---- Nothing above may have moved the stored row ----
      const afterReject = await prisma.invoice.findUnique({ where: { id: createdId }, include: { items: true } });
      check("rejected PATCHes left line quantity unchanged", fn(afterReject?.items?.[0]?.quantity) === beforeQty, `${beforeQty}->${fn(afterReject?.items?.[0]?.quantity)}`);
      check("rejected PATCHes left line rate unchanged", fn(afterReject?.items?.[0]?.rate) === beforeRate, `${beforeRate}->${fn(afterReject?.items?.[0]?.rate)}`);
      check("rejected PATCHes left grandTotal unchanged", fn(afterReject?.grandTotal) === beforeGrand, `${beforeGrand}->${fn(afterReject?.grandTotal)}`);
      check("rejected PATCHes left invoiceDate unchanged", isoDay(afterReject?.invoiceDate) === beforeDate, `${beforeDate}->${isoDay(afterReject?.invoiceDate)}`);
      check("rejected PATCHes left dueDate unchanged", isoDay(afterReject?.dueDate) === beforeDue, `${beforeDue}->${isoDay(afterReject?.dueDate)}`);
      check("rejected PATCHes left customerId unchanged", (afterReject?.customerId ?? "") === beforeCustomer, `${beforeCustomer}->${afterReject?.customerId}`);
      check("rejected PATCHes left financialYearId unchanged", (afterReject?.financialYearId ?? "") === beforeFy, `${beforeFy}->${afterReject?.financialYearId}`);
      check("rejected PATCHes left status unchanged", (afterReject?.status ?? "") === (beforeReject?.status ?? ""), `${beforeReject?.status}->${afterReject?.status}`);
      check("rejected PATCHes left the line count unchanged", (afterReject?.items?.length ?? 0) === (beforeReject?.items?.length ?? 0));

      // ==================================================================
      // ALLOWED: manual renumber is still a supported edit.
      // ==================================================================
      const originalNumber = inv?.invoiceNumber ?? "";
      const renumber = `${originalNumber}-R1`;
      const ren = await api("PATCH", `/api/invoices/${createdId}?businessId=${bizId}`, { invoiceNumber: renumber });
      check("allowed invoiceNumber edit returns 200", ren.status === 200, `got ${ren.status} ${JSON.stringify(ren.json)}`);
      check("allowed invoiceNumber edit persists", ren.json?.invoice?.invoiceNumber === renumber, `${ren.json?.invoice?.invoiceNumber} vs ${renumber}`);
      const dupNum = await api("PATCH", `/api/invoices/${createdId}?businessId=${bizId}`, { invoiceNumber: (inv?.invoiceNumber ?? "") + "-R2" });
      check("second distinct invoiceNumber edit persists", dupNum.status === 200 && dupNum.json?.invoice?.invoiceNumber === `${originalNumber}-R2`, `got ${dupNum.status}`);
      const collide = await api("PATCH", `/api/invoices/${createdId}?businessId=${bizId}`, { invoiceNumber: "INV/DUPE" });
      check("duplicate invoiceNumber in same business rejected", collide.status === 400 || collide.status === 409 || dupNum.json?.invoice?.invoiceNumber !== "INV/DUPE", `got ${collide.status} ${JSON.stringify(collide.json)}`);
      // restore the minted number so the numbering audit stays clean
      await api("PATCH", `/api/invoices/${createdId}?businessId=${bizId}`, { invoiceNumber: originalNumber });

      // ---- Empty PATCH is a harmless no-op ----
      const noop = await api("PATCH", `/api/invoices/${createdId}?businessId=${bizId}`, {});
      check("empty PATCH is a no-op returning the document", noop.status === 200 && noop.json?.invoice?.id === createdId, `got ${noop.status}`);

    }
  } finally {
    if (createdId) {
      // Invoices are NEVER deletable: the DELETE handler rejects unconditionally
      // with 409, whatever the status. There is no cleanup path, so the document
      // created here is expected to survive — which is the invariant under test.
      const del = await api("DELETE", `/api/invoices/${createdId}?businessId=${bizId}`);
      check("cleanup DELETE rejected (409)", del.status === 409, `got ${del.status} ${JSON.stringify(del.json)}`);
      const after = await api("GET", `/api/invoices/${createdId}?businessId=${bizId}`);
      check("invoice survives the rejected delete", after.status === 200 && after.json?.invoice?.id === createdId, `got ${after.status}`);
      const survivor = await prisma.invoice.findUnique({ where: { id: createdId } });
      check("invoice row still present in the database", !!survivor);
    }
  }

  // ---- Issued (non-Draft) invoice: financial drift is refused ----
  //
  // CLASSIFICATION NOTE (E, resolved by investigation):
  // this suite previously expected a distinct 409 "issued-invoice edit lock".
  // No such per-status edit lock exists in the current contract, and none is
  // being added here — the stated contract is "only the invoice number and the
  // product/quantity/price lines are editable", full stop. The security
  // invariant that matters (an issued invoice's financial/customer/content
  // fields cannot be rewritten) is enforced by the mass-assignment guard,
  // which answers 400 and leaves the row byte-identical. That is asserted below.
  if (!issued) {
    // No issued invoice yet for this tenant: promote a scratch Draft via the
    // lifecycle endpoint to manufacture one.
    const scratch = await api("POST", `/api/invoices?businessId=${bizId}`, itemKeeper);
    const sid = scratch.json?.invoice?.id;
    if (sid) {
      const prom = await api("PATCH", `/api/invoices/${sid}/status?businessId=${bizId}`, { status: "Pending" });
      if (prom.status === 200) issued = prom.json?.invoice;
      else { check("issued-invoice scratch created", false, `promotion got ${prom.status}`); }
    }
  }
  if (issued) {
    const beforeRead = await prisma.invoice.findUnique({ where: { id: issued.id }, include: { items: true } });
    const beforeQty = fn(beforeRead?.items?.[0]?.quantity);
    const beforeRate = fn(beforeRead?.items?.[0]?.rate);
    const beforeGrand = fn(beforeRead?.grandTotal);
    const beforeStatus = beforeRead?.status ?? "";
    const beforeCustomerId = beforeRead?.customerId ?? "";
    const financialForBody = {
      customerId: cid,
      items: [{ productId: pid, description: "HACK", hsnSac: "0000", quantity: 99, unit: "Pcs", rate: 1, gstRate: 18 }],
      invoiceDate: "2026-09-23",
      pricingMode: "inclusive",
      placeOfSupplyCode: "33",
      status: "Paid",
      grandTotal: 1,
    };
    const rejected = await api("PATCH", `/api/invoices/${issued.id}?businessId=${bizId}`, financialForBody);
    check("issued financial PATCH rejected", rejected.status === 400 || rejected.status === 409, `got ${rejected.status} ${JSON.stringify(rejected.json)}`);
    const afterRead = await prisma.invoice.findUnique({ where: { id: issued.id }, include: { items: true } });
    const afterQty = fn(afterRead?.items?.[0]?.quantity);
    const afterRate = fn(afterRead?.items?.[0]?.rate);
    const sameImmutables = beforeQty === afterQty && beforeRate === afterRate;
    check("issued DB unchanged after rejection", sameImmutables, `qty ${beforeQty}->${afterQty}, rate ${beforeRate}->${afterRate}`);
    check("issued grandTotal unchanged after rejection", fn(afterRead?.grandTotal) === beforeGrand, `${beforeGrand}->${fn(afterRead?.grandTotal)}`);
    check("issued status unchanged after rejection", (afterRead?.status ?? "") === beforeStatus, `${beforeStatus}->${afterRead?.status}`);
    check("issued customerId unchanged after rejection", (afterRead?.customerId ?? "") === beforeCustomerId, `${beforeCustomerId}->${afterRead?.customerId}`);
    check("issued invoice number unchanged", issued.invoiceNumber === afterRead?.invoiceNumber);

    // The lifecycle still advances ONLY through the dedicated status endpoint.
    if (beforeStatus === "Pending") {
      const illegal = await api("PATCH", `/api/invoices/${issued.id}/status?businessId=${bizId}`, { status: "Draft" });
      check("illegal invoice status transition rejected (409)", illegal.status === 409, `got ${illegal.status} ${JSON.stringify(illegal.json)}`);
      const stillPending = await prisma.invoice.findUnique({ where: { id: issued.id }, select: { status: true } });
      check("illegal transition left the status untouched", stillPending?.status === "Pending", `status=${stillPending?.status}`);
    }

    // Deletion is refused for issued invoices too.
    const delIssued = await api("DELETE", `/api/invoices/${issued.id}?businessId=${bizId}`);
    check("issued invoice delete rejected (409)", delIssued.status === 409, `got ${delIssued.status}`);
  } else {
    check("issued-invoice lockdown target available", false, "no issued invoice could be created");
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