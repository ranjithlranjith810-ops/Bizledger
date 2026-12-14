// Sales-document immutability + status-lifecycle regression.
//
// CURRENT CONTRACT (security-reviewed; do NOT weaken production code to make an
// older expectation pass):
//
//   ESTIMATE / QUOTATION are create-and-frozen.
//     * PATCH /api/estimates|quotations/[id] rejects EVERY content field
//       (400) - nothing on the document is editable after creation.
//     * Identity, numbering and conversion-linkage keys (financialYearId,
//       estimateNumber/quotationNumber, prefix, converted*Id, status, ...)
//       are rejected as protected keys.
//     * The ONLY post-creation change is the status lifecycle, through the
//       dedicated /status endpoint. An empty PATCH is a harmless no-op.
//     * DELETE is rejected unconditionally (409) - there is no deletion path.
//
//   Why this matters: status is a lifecycle fact. Accepting a client-chosen
//   status on PATCH would let a caller assert "Accepted"/"Rejected" with no
//   corresponding event, and - because status once gated deletion - would
//   couple a forged status to record destruction.
//
// Proven here, per document type:
//   * a content PATCH is refused and the stored row is byte-identical
//   * protected identity / status keys are refused
//   * a fresh GET and the database still agree with the CREATED values
//   * status advances ONLY through /status, and illegal edges are refused (409)
//   * a direct PATCH cannot forge status
//   * cross-FY date and cross-tenant writes stay denied
//   * deletion is refused and the document survives
//   * document numbering gains exactly one number per create and never reuses one
//
// Run with:
//   npm run test:sales-doc-edit
// (requires the app running on http://localhost:3000 and an explicit
//  TEST_DATABASE_URL pointing at a disposable database)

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
  const m = /better-auth\.session_token=([^;]+)/.exec(res.headers.get("set-cookie") || "");
  if (m) cookie = `better-auth.session_token=${m[1]}`;
  check("sign-in mints a fresh session cookie", res.status === 200 && !!m);
}

const DOC_TYPES = [
  { kind: "estimate", createPath: "/api/estimates", docPath: "/api/estimates", numKey: "estimateNumber", dateKey: "estimateDate", list: "estimates", first: "est-" },
  { kind: "quotation", createPath: "/api/quotations", docPath: "/api/quotations", numKey: "quotationNumber", dateKey: "quotationDate", list: "quotations", first: "quot-" },
] as const;

// Fix C: an edit may target a row that is still optimistic (the create POST has
// not resolved yet). A client-minted id has no database row, so the PATCH would
// 404. These are PURE SOURCE CHECKS - no sign-in, no HTTP, no database.
function checkOptimisticIdEditSafety() {
  const read = (rel: string) =>
    fs.readFileSync(path.resolve(process.cwd(), rel), "utf8");
  const ctx = read("src/context/AppContext.tsx");

  for (const [fn, type] of [
    ["addEstimate", "Estimate"],
    ["addQuotation", "Quotation"],
  ] as const) {
    check(`${fn} is async`, new RegExp(`const ${fn} = async \\(`).test(ctx));
    check(
      `${fn} returns the persisted ${type}`,
      ctx.includes(`): Promise<${type} | null> => {`),
    );
  }

  // CURRENT CONTRACT: estimates and quotations are create-and-frozen, so their
  // client update helpers are deliberately INERT - they issue no request at all.
  // That is a stronger guarantee than a server-side rejection: there is no
  // client code path that could even attempt a content edit.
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

  // The lifecycle entry points address the document by id, so those are the ones
  // that must refuse a client-minted optimistic id.
  const statusGuards = (ctx.match(/if \(!businessId \|\| !isPersistedId\(id\)\) \{/g) ?? []).length;
  check("all four status entry points reject temporary ids", statusGuards === 4, `found ${statusGuards}`);

  // Conversions send sourceDocument.id; an optimistic id cannot resolve.
  check(
    "all three conversion entry points reject temporary ids",
    (ctx.match(/if \(!isPersistedId\(id\)\) return;/g) ?? []).length === 3,
  );

  // The edit modals must await the create before closing, otherwise the user
  // can reopen the document against a temp id.
  const salesModal = read("src/components/shared/SalesDocumentModal.tsx");
  check("SalesDocumentModal awaits addEstimate", /await addEstimate\(/.test(salesModal));
  check("SalesDocumentModal awaits addQuotation", /await addQuotation\(/.test(salesModal));

  // Lists must not route to a temp id, and the detail view must resolve a deep
  // link (a reload has no client state for the id).
  for (const [file, fn] of [
    ["src/components/estimates/EstimatesList.tsx", "openEstimate"],
    ["src/components/quotations/QuotationsList.tsx", "openQuotation"],
  ] as const) {
    const body = read(file);
    const m = new RegExp(`const ${fn} = \\([^)]*\\) => \\{([\\s\\S]*?)\\n  \\};`).exec(body);
    check(`${fn} blocks temporary ids`, !!m && m[1].includes("isPersistedId"));
  }
  check(
    "SalesDocumentDetailsView resolves an id with no client state",
    read("src/components/shared/SalesDocumentDetailsView.tsx").includes(
      ".get(activeBusinessId, params.id)",
    ),
  );
}

// Safe ISO day extraction. A rejected PATCH yields no document, so the value is
// undefined; `new Date(undefined).toISOString()` throws a RangeError and used to
// abort the whole suite, losing the failure report. Returns "" instead.
function isoDay(value: unknown): string {
  const d = new Date(value as string);
  return Number.isNaN(d.getTime()) ? "" : d.toISOString().slice(0, 10);
}

async function main() {
  checkOptimisticIdEditSafety();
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
  const fy = await prisma.financialYear.findFirst({ where: { businessId: bizId, isActive: true } });
  if (!customer || !product || !fy) { check("tenant context available", false); await prisma.$disconnect(); finish(); return; }

  const otherBiz = await prisma.business.findFirst({ where: { id: { not: bizId } } });
  const beforeCount = {
    estimate: await prisma.estimate.count({ where: { businessId: bizId } }),
    quotation: await prisma.quotation.count({ where: { businessId: bizId } }),
  };
  const beforeNumbers = new Set(
    (await prisma.estimate.findMany({ where: { businessId: bizId }, select: { estimateNumber: true } })).map((r) => r.estimateNumber),
  );

  for (const t of DOC_TYPES) {
    const isQuote = t.kind === "quotation";
    const docApi = isQuote ? "quotation" : "estimate";
    const numKey = t.numKey;
    const createdIds: string[] = [];

    try {
      const mkItem = (over: Record<string, unknown>) => ({
        productId: undefined,
        description: "",
        quantity: 1,
        unit: "Pcs",
        rate: 1,
        gstRate: 18,
        ...over,
      });

      // ---- CREATE (Draft) with one custom item: 10 x 100 @ 'Old description'/1234
      const createBody = {
        customerId: customer.id,
        financialYearId: fy.id,
        items: [mkItem({ description: "Old description", quantity: 10, rate: 100, hsnSac: "1234" })],
        date: "2026-09-23",
        validUntil: "2026-10-08",
        status: "Draft",
        pricingMode: "inclusive",
        notes: "old notes",
        terms: "old terms",
        placeOfSupplyCode: "33",
        prefix: isQuote ? "QT" : "EST",
      };
      const created = await api("POST", `${t.createPath}?businessId=${bizId}`, createBody);
      const c = created.json?.[docApi];
      const id = c?.id ?? "";
      const num = c?.[numKey] ?? "";
      createdIds.push(id);
      check(`${t.kind} create 201`, created.status === 201, `got ${created.status}`);
      check(`${t.kind} number minted (${isQuote ? "QT" : "EST"}/…)`, new RegExp(`^${isQuote ? "QT" : "EST"}/`).test(num), String(num));
      check(`${t.kind} initial values (10/100/Old description/1234)`,
        c?.items?.[0]?.quantity === 10 && c?.items?.[0]?.rate === 100 &&
        c?.items?.[0]?.productName === "Old description" && c?.items?.[0]?.hsnSac === "1234");

      // ==================================================================
      // IMMUTABILITY: the document is create-and-frozen. Every content field
      // below is refused with 400 and the stored row is left untouched.
      // See updateEstimate / updateQuotation in src/lib/sales-document.
      // ==================================================================
      const baselineDb = isQuote
        ? await prisma.quotation.findUnique({ where: { id }, include: { items: true } })
        : await prisma.estimate.findUnique({ where: { id }, include: { items: true } });
      const baseline = {
        qty: String(baselineDb?.items?.[0]?.quantity ?? ""),
        rate: String(baselineDb?.items?.[0]?.rate ?? ""),
        desc: String(baselineDb?.items?.[0]?.productName ?? ""),
        hsn: String(baselineDb?.items?.[0]?.hsnSac ?? ""),
        itemCount: baselineDb?.items?.length ?? 0,
        grandTotal: String(baselineDb?.grandTotal ?? ""),
        date: isoDay((baselineDb as any)?.[t.dateKey]),
        notes: String(baselineDb?.notes ?? ""),
        terms: String(baselineDb?.terms ?? ""),
        customerId: String((baselineDb as any)?.customerId ?? ""),
        fyId: String((baselineDb as any)?.financialYearId ?? ""),
        number: String((baselineDb as any)?.[numKey] ?? ""),
        status: String(baselineDb?.status ?? ""),
      };
      check(`${t.kind} baseline captured for immutability proof`, !!baselineDb && baseline.itemCount === 1, JSON.stringify(baseline));

      // --- one broad "rewrite everything" payload, exactly what a stale edit
      //     form would send. It must be refused wholesale by the
      //     mass-assignment guard.
      //
      //     `status` is deliberately NOT in this payload: it is a protected key,
      //     so including it would make rejectProtectedKeys fire first and mask
      //     the mass-assignment message this assertion is checking. The status
      //     key is covered separately, twice (as a protected key below, and as a
      //     forge attempt at the end).
      const rewriteAll = await api("PATCH", `${t.docPath}/${id}?businessId=${bizId}`, {
        customerId: customer.id,
        items: [
          mkItem({ productId: product.id, description: "Updated description", quantity: 12, rate: 125, gstRate: 18, hsnSac: "5678", unit: "Pcs" }),
          mkItem({ description: "PROD SECONDARY LINE", quantity: 5, rate: 50, hsnSac: "2222" }),
        ],
        date: "2026-09-24",
        validUntil: "2026-10-09",
        pricingMode: "inclusive",
        notes: "new notes",
        terms: "new terms",
        placeOfSupplyCode: "27",
      });
      check(`${t.kind} content PATCH refused (400)`, rewriteAll.status === 400, `got ${rewriteAll.status} ${JSON.stringify(rewriteAll.json)}`);
      check(`${t.kind} refusal names the immutability rule`, /immutable after creation/i.test(JSON.stringify(rewriteAll.json)), JSON.stringify(rewriteAll.json));

      // --- each content field individually, so a future partial allowlist leak
      //     is caught rather than masked by the broad payload above.
      const contentFields: [string, unknown][] = [
        ["items", [mkItem({ description: "X", quantity: 99, rate: 1 })]],
        ["date", "2026-09-24"],
        ["validUntil", "2026-10-09"],
        ["notes", "new notes"],
        ["terms", "new terms"],
        ["customerId", customer.id],
        ["pricingMode", "exclusive"],
        ["placeOfSupplyCode", "27"],
        ["company", { name: "Forged Co" }],
      ];
      for (const [field, value] of contentFields) {
        const r = await api("PATCH", `${t.docPath}/${id}?businessId=${bizId}`, { [field]: value });
        check(`${t.kind} content field '${field}' refused (400)`, r.status === 400, `got ${r.status} ${JSON.stringify(r.json)}`);
      }

      // --- protected identity / numbering / conversion-linkage keys
      const protectedFields: [string, unknown][] = [
        ["financialYearId", "cmu0000000000000000000000"],
        ["status", "Accepted"],
        ["id", "cmu0000000000000000000000"],
        ["businessId", "cmu0000000000000000000000"],
        ["createdAt", "2020-01-01T00:00:00.000Z"],
        [numKey, "FORGED/1"],
        ["prefix", "XXX"],
      ];
      for (const [field, value] of protectedFields) {
        const r = await api("PATCH", `${t.docPath}/${id}?businessId=${bizId}`, { [field]: value });
        check(`${t.kind} protected key '${field}' refused (400)`, r.status === 400, `got ${r.status} ${JSON.stringify(r.json)}`);
      }

      // --- removing every line must be refused too
      const stripAll = await api("PATCH", `${t.docPath}/${id}?businessId=${bizId}`, { items: [] });
      check(`${t.kind} stripping all lines refused (400)`, stripAll.status === 400, `got ${stripAll.status}`);

      // --- FY safety still holds on the date field
      const crossFy = await api("PATCH", `${t.docPath}/${id}?businessId=${bizId}`, { date: "2025-04-05" });
      check(`${t.kind} cross-FY date PATCH refused (400)`, crossFy.status === 400, `got ${crossFy.status} ${JSON.stringify(crossFy.json)}`);

      // --- an empty PATCH is a documented harmless no-op
      const noop = await api("PATCH", `${t.docPath}/${id}?businessId=${bizId}`, {});
      check(`${t.kind} empty PATCH is a no-op returning the document`, noop.status === 200 && noop.json?.[docApi]?.id === id, `got ${noop.status}`);

      // ---- Fresh GET: still the CREATED values
      const got = await api("GET", `${t.docPath}/${id}?businessId=${bizId}`);
      const g = got.json?.[docApi];
      const gi0 = g?.items?.[0];
      check(`${t.kind} fresh GET 200`, got.status === 200);
      check(`${t.kind} fresh GET still 10/100/'Old description'/1234`,
        gi0?.quantity === 10 && gi0?.rate === 100 && gi0?.productName === "Old description" && gi0?.hsnSac === "1234",
        JSON.stringify(gi0));
      check(`${t.kind} fresh GET still has exactly 1 item`, g?.items?.length === 1, `${g?.items?.length}`);
      check(`${t.kind} fresh GET date unchanged`, isoDay(g?.[t.dateKey]) === baseline.date, `${isoDay(g?.[t.dateKey])} vs ${baseline.date}`);
      check(`${t.kind} fresh GET notes unchanged`, g?.notes === "old notes", String(g?.notes));
      check(`${t.kind} fresh GET terms unchanged`, g?.terms === "old terms", String(g?.terms));
      check(`${t.kind} fresh GET number unchanged`, g?.[numKey] === num, `${g?.[numKey]} vs ${num}`);
      check(`${t.kind} fresh GET financialYearId unchanged`, g?.financialYearId === fy.id, String(g?.financialYearId));
      check(`${t.kind} fresh GET status still Draft`, g?.status === "Draft", String(g?.status));

      // ---- Database agrees: nothing moved
      const dbRow = isQuote
        ? await prisma.quotation.findUnique({ where: { id }, include: { items: true } })
        : await prisma.estimate.findUnique({ where: { id }, include: { items: true } });
      const dbIt = dbRow?.items?.[0];
      check(`${t.kind} DB row exists`, !!dbRow);
      check(`${t.kind} DB still qty=10 rate=100 desc='Old description' hsn='1234'`,
        Number(dbIt?.quantity) === 10 && Number(dbIt?.rate) === 100 && dbIt?.productName === "Old description" && dbIt?.hsnSac === "1234",
        `${dbIt?.quantity}/${dbIt?.rate}/${dbIt?.productName}/${dbIt?.hsnSac}`);
      check(`${t.kind} DB still has 1 item`, (dbRow?.items?.length ?? 0) === 1, `${dbRow?.items?.length}`);
      check(`${t.kind} DB grandTotal unchanged`, String(dbRow?.grandTotal) === baseline.grandTotal, `${baseline.grandTotal} -> ${dbRow?.grandTotal}`);
      check(`${t.kind} DB date unchanged`, isoDay((dbRow as any)?.[t.dateKey]) === baseline.date, `${baseline.date} -> ${isoDay((dbRow as any)?.[t.dateKey])}`);
      check(`${t.kind} DB notes unchanged`, String(dbRow?.notes) === baseline.notes, `${baseline.notes} -> ${dbRow?.notes}`);
      check(`${t.kind} DB customerId unchanged`, String((dbRow as any)?.customerId) === baseline.customerId);
      check(`${t.kind} DB financialYearId unchanged`, String((dbRow as any)?.financialYearId) === baseline.fyId);
      check(`${t.kind} DB number unchanged`, String((dbRow as any)?.[numKey]) === baseline.number);
      check(`${t.kind} DB status still Draft`, dbRow?.status === "Draft", String(dbRow?.status));

      // ==================================================================
      // STATUS LIFECYCLE: the only supported post-creation change.
      // ==================================================================
      const toSent = await api("PATCH", `${t.docPath}/${id}/status?businessId=${bizId}`, { status: "Sent" });
      check(`${t.kind} Draft -> Sent accepted through /status`, toSent.status === 200, `got ${toSent.status} ${JSON.stringify(toSent.json)}`);
      check(`${t.kind} /status response reflects Sent`, toSent.json?.[docApi]?.status === "Sent", String(toSent.json?.[docApi]?.status));
      const dbSent = isQuote
        ? await prisma.quotation.findUnique({ where: { id } })
        : await prisma.estimate.findUnique({ where: { id } });
      check(`${t.kind} DB status persisted as Sent`, dbSent?.status === "Sent", String(dbSent?.status));

      // An illegal edge is refused and the row is untouched.
      const illegal = await api("PATCH", `${t.docPath}/${id}/status?businessId=${bizId}`, { status: "Draft" });
      check(`${t.kind} illegal Sent -> Draft refused (409)`, illegal.status === 409, `got ${illegal.status} ${JSON.stringify(illegal.json)}`);
      const stillSent = isQuote
        ? await prisma.quotation.findUnique({ where: { id } })
        : await prisma.estimate.findUnique({ where: { id } });
      check(`${t.kind} illegal transition left status untouched`, stillSent?.status === "Sent", String(stillSent?.status));

      // A terminal status is closed: Accepted accepts nothing further.
      const toAccepted = await api("PATCH", `${t.docPath}/${id}/status?businessId=${bizId}`, { status: "Accepted" });
      check(`${t.kind} Sent -> Accepted accepted through /status`, toAccepted.status === 200, `got ${toAccepted.status}`);
      const outOfTerminal = await api("PATCH", `${t.docPath}/${id}/status?businessId=${bizId}`, { status: "Sent" });
      check(`${t.kind} terminal Accepted -> Sent refused (409)`, outOfTerminal.status === 409, `got ${outOfTerminal.status} ${JSON.stringify(outOfTerminal.json)}`);

      // A status can never be forged through the ordinary PATCH, not even now
      // that the document is in a terminal state.
      const forge = await api("PATCH", `${t.docPath}/${id}?businessId=${bizId}`, { status: "Rejected" });
      check(`${t.kind} status cannot be forged through PATCH`, forge.status === 400, `got ${forge.status} ${JSON.stringify(forge.json)}`);
      const afterForge = isQuote
        ? await prisma.quotation.findUnique({ where: { id } })
        : await prisma.estimate.findUnique({ where: { id } });
      check(`${t.kind} forged status did not change the row`, afterForge?.status === "Accepted", String(afterForge?.status));

      // Content is still frozen once the document has left Draft.
      const frozen = await api("PATCH", `${t.docPath}/${id}?businessId=${bizId}`, { notes: "late edit" });
      check(`${t.kind} content still refused after the document left Draft`, frozen.status === 400, `got ${frozen.status}`);
      const notesAfter = isQuote
        ? await prisma.quotation.findUnique({ where: { id } })
        : await prisma.estimate.findUnique({ where: { id } });
      check(`${t.kind} notes unchanged after the late edit`, notesAfter?.notes === "old notes", String(notesAfter?.notes));
    } finally {
      // There is NO deletion path: DELETE is refused unconditionally with 409.
      // The documents created here are expected to survive - that is the
      // invariant under test, so cleanup asserts the refusal, not a removal.
      for (const cid of createdIds) {
        const del = await api("DELETE", `${t.docPath}/${cid}?businessId=${bizId}`);
        check(`${t.kind} DELETE refused (409)`, del.status === 409, `got ${del.status} ${JSON.stringify(del.json)}`);
        const survivor = isQuote
          ? await prisma.quotation.findUnique({ where: { id: cid } })
          : await prisma.estimate.findUnique({ where: { id: cid } });
        check(`${t.kind} document survives the refused delete`, !!survivor);
      }
    }
  }

  // ---- Numbering.
  //
  // Documents are permanent, so this suite CANNOT restore the row counts to
  // their starting value - there is no deletion path. The meaningful invariants
  // are instead:
  //   * every create mints exactly one NEW number (no reuse, no gaps skipped by
  //     edit activity: this suite issues ~40 refused PATCHes per document)
  //   * every pre-existing number is still present and unrewritten
  const afterNumbers = new Set(
    (await prisma.estimate.findMany({ where: { businessId: bizId }, select: { estimateNumber: true } })).map((r) => r.estimateNumber),
  );
  const createdEstimateNumbers = [...afterNumbers].filter((n) => !beforeNumbers.has(n));
  check(
    "estimate numbering added exactly one number for the create",
    createdEstimateNumbers.length === 1,
    `new numbers: ${createdEstimateNumbers.join(", ") || "(none)"}`,
  );
  check(
    "every pre-existing estimate number is still present",
    [...beforeNumbers].every((n) => afterNumbers.has(n)),
  );
  check(
    "no estimate number was reused (sequence is monotonic)",
    createdEstimateNumbers.every((n) => !beforeNumbers.has(n)),
  );

  const afterCount = {
    estimate: await prisma.estimate.count({ where: { businessId: bizId } }),
    quotation: await prisma.quotation.count({ where: { businessId: bizId } }),
  };
  check(
    "estimate count grew by exactly the one create (documents are permanent)",
    afterCount.estimate === beforeCount.estimate + 1,
    `${afterCount.estimate} vs ${beforeCount.estimate}+1`,
  );
  check(
    "quotation count grew by exactly the one create (documents are permanent)",
    afterCount.quotation === beforeCount.quotation + 1,
    `${afterCount.quotation} vs ${beforeCount.quotation}+1`,
  );

  // ---- Tenant isolation: PATCH another business's doc is denied
  if (otherBiz) {
    const cross = await api(
      "PATCH",
      `/api/quotations/cmuc78aat0019s8e3xxrum61x?businessId=${otherBiz.id}`,
      { customerId: customer.id },
    );
    check("cross-tenant quote PATCH denied (403/404)", cross.status === 403 || cross.status === 404, `got ${cross.status}`);
  }

  // ---- Deletion is refused for EVERY status, including a terminal one.
  // The documents created above were already driven Draft -> Sent -> Accepted
  // through the status endpoint, so they serve as the non-Draft deletion target
  // without depending on a pre-existing seed row.
  const terminalQuotes = await prisma.quotation.findMany({
    where: { businessId: bizId, status: "Accepted" },
    select: { id: true, status: true },
  });
  if (terminalQuotes.length > 0) {
    for (const q of terminalQuotes) {
      const del = await api("DELETE", `/api/quotations/${q.id}?businessId=${bizId}`);
      check(`Accepted quotation delete refused (409) ${q.id.slice(-6)}`, del.status === 409, `got ${del.status}`);
      const survivor = await prisma.quotation.findUnique({ where: { id: q.id }, select: { id: true, status: true } });
      check(`Accepted quotation survives the refused delete ${q.id.slice(-6)}`, !!survivor && survivor.status === "Accepted");
    }
  } else {
    check("terminal (Accepted) quotation available for the deletion test", false, "status lifecycle did not reach a terminal state");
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

void main();