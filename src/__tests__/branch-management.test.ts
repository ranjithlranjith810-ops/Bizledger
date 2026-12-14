// Branch management — LIVE integration tests (app + disposable PostgreSQL).
//
// Covers the server contract end to end:
//   * unauthenticated access is rejected (401)
//   * authenticated-but-unprivileged access is rejected (403)
//   * creation, listing, update, and SAFE deactivation (never hard delete)
//   * invalid input (400) and duplicate code (409)
//   * cross-tenant ids are rejected as 404 for both seller and customer branches
//   * branches referenced by an issued invoice survive deactivation and the
//     invoice keeps its historical ids + snapshots
//
// Every run creates its own synthetic users/businesses from a fresh run id, so
// repeated runs never collide and never need production data.
//
// Run with the app on :3000 against a disposable database:
//   $env:TEST_DATABASE_URL="postgresql://postgres@127.0.0.1:55432/bizledger_test"
//   npx tsx --conditions=react-server src/__tests__/branch-management.test.ts

/* eslint-disable @typescript-eslint/no-explicit-any */

import { PrismaClient } from "../generated/prisma/client.js";
import { PrismaPg } from "@prisma/adapter-pg";
import { requireTestDatabase } from "./helpers/require-test-database.js";

const BASE = "http://localhost:3000";
const PASSWORD = "BranchTest!pw123456";
const RUN = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
const PLAN_ID = "plan_fixture_unlimited";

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

type Json = any;

async function api(
  method: string,
  pathname: string,
  body?: unknown,
  cookie = "",
): Promise<{ status: number; json: Json }> {
  const res = await fetch(`${BASE}${pathname}`, {
    method,
    headers: {
      "content-type": "application/json",
      origin: BASE,
      ...(cookie ? { cookie } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: Json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }
  return { status: res.status, json };
}

function cookieFrom(res: Response): string {
  const raw = res.headers.get("set-cookie") || "";
  const m = /better-auth\.session_token=([^;]+)/.exec(raw);
  return m ? `better-auth.session_token=${m[1]}` : "";
}

async function signUpAndSignIn(email: string): Promise<string> {
  await fetch(`${BASE}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: BASE },
    body: JSON.stringify({ email, password: PASSWORD, name: "Branch Test" }),
  });
  const res = await fetch(`${BASE}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: BASE },
    body: JSON.stringify({ email, password: PASSWORD, rememberMe: true }),
  });
  return cookieFrom(res);
}

async function createBusiness(cookie: string, name: string): Promise<string> {
  const res = await api("POST", "/api/businesses", {
    name,
    country: "India",
    state: "Tamil Nadu",
    stateCode: "33",
    gstRegistered: false,
  }, cookie);
  const id = res.json?.id;
  if (res.status !== 201 || typeof id !== "string") {
    throw new Error(`business create failed: ${res.status}`);
  }
  return id;
}

async function main(): Promise<void> {
  let dbUrl: string;
  try {
    dbUrl = requireTestDatabase().url;
  } catch (error) {
    check("explicit TEST_DATABASE_URL supplied (fail-closed guard)", false, (error as Error).message);
    finish();
    return;
  }

  const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: dbUrl }) });

  try {
    const ownerAEmail = `branch-${RUN}-a@bizledger.test`;
    const ownerBEmail = `branch-${RUN}-b@bizledger.test`;
    const memberEmail = `branch-${RUN}-m@bizledger.test`;

    const ownerA = await signUpAndSignIn(ownerAEmail);
    const ownerB = await signUpAndSignIn(ownerBEmail);
    const member = await signUpAndSignIn(memberEmail);

    const bizA = await createBusiness(ownerA, `Branch Test A ${RUN}`);
    const bizB = await createBusiness(ownerB, `Branch Test B ${RUN}`);
    check("synthetic tenants created", !!bizA && !!bizB && bizA !== bizB);

    // Generous disposable plan so the single invoice create cannot hit Free caps.
    await prisma.planCatalog.upsert({
      where: { id: PLAN_ID },
      create: {
        id: PLAN_ID,
        name: "Fixture Unlimited",
        price: 0,
        period: "year",
        limits: {
          teamMembers: 1000, customers: 1000, products: 1000,
          invoicesPerMonth: 100000, quotationsPerMonth: 100000,
          estimatesPerMonth: 100000, purchaseOrdersPerMonth: 100000,
          directoryListings: 1000,
        },
        active: true,
      },
      update: {},
    });
    for (const businessId of [bizA, bizB]) {
      const active = await prisma.businessSubscription.findFirst({ where: { businessId, status: "ACTIVE" } });
      if (!active) {
        await prisma.businessSubscription.create({
          data: { businessId, planId: PLAN_ID, status: "ACTIVE", period: "year", startedAt: new Date() },
        });
      }
    }

    // Unprivileged member of tenant A (settings.view/edit are false for STAFF).
    const memberUser = await prisma.user.findUnique({ where: { email: memberEmail }, select: { id: true } });
    if (!memberUser) throw new Error("member user not found in the test database");
    await prisma.businessMember.create({
      data: { userId: memberUser.id, businessId: bizA, role: "STAFF", status: "ACTIVE" },
    });

    // ------------------------------------------------------------ auth gates
    const anonList = await api("GET", `/api/business/branches?businessId=${bizA}`);
    check("unauthenticated list -> 401", anonList.status === 401, `got ${anonList.status}`);
    const anonCreate = await api("POST", `/api/business/branches?businessId=${bizA}`, { name: "Nope" });
    check("unauthenticated create -> 401", anonCreate.status === 401, `got ${anonCreate.status}`);

    const memberList = await api("GET", `/api/business/branches?businessId=${bizA}`, undefined, member);
    check("unprivileged list -> 403", memberList.status === 403, `got ${memberList.status}`);
    const memberCreate = await api("POST", `/api/business/branches?businessId=${bizA}`, { name: "Nope" }, member);
    check("unprivileged create -> 403", memberCreate.status === 403, `got ${memberCreate.status}`);

    // --------------------------------------------------------- seller branches
    const hqCreated = await api("POST", `/api/business/branches?businessId=${bizA}`, {
      name: "Head Office",
      code: "HQ",
    }, ownerA);
    check("first branch is created as the default", hqCreated.status === 201 && hqCreated.json?.branch?.isDefault === true, `got ${hqCreated.status}`);

    const listed = await api("GET", `/api/business/branches?businessId=${bizA}`, undefined, ownerA);
    check("owner can list branches", listed.status === 200 && Array.isArray(listed.json?.branches));
    const hq = (listed.json?.branches ?? []).find((b: any) => b.code === "HQ");
    check("first branch is the default", !!hq?.isDefault);

    const missingName = await api("POST", `/api/business/branches?businessId=${bizA}`, {}, ownerA);
    check("create without name -> 400", missingName.status === 400, `got ${missingName.status}`);
    const badBool = await api("POST", `/api/business/branches?businessId=${bizA}`, { name: "Bad", isDefault: "maybe" }, ownerA);
    check("create with invalid boolean -> 400", badBool.status === 400, `got ${badBool.status}`);
    const longName = await api("POST", `/api/business/branches?businessId=${bizA}`, { name: "x".repeat(300) }, ownerA);
    check("create with oversized name -> 400", longName.status === 400, `got ${longName.status}`);

    const chn = await api("POST", `/api/business/branches?businessId=${bizA}`, {
      name: "Chennai Depot",
      code: "CHN",
      city: "Chennai",
      state: "Tamil Nadu",
      stateCode: "33",
      pincode: "600001",
      country: "India",
      gstin: "33abcde1234f1z5",
    }, ownerA);
    const chnId: string = chn.json?.branch?.id ?? "";
    check("owner creates a branch -> 201", chn.status === 201 && !!chnId, `got ${chn.status}`);
    check("created branch is non-default and active", chn.json?.branch?.isDefault === false && chn.json?.branch?.isActive === true);
    check("GSTIN is normalized to uppercase", chn.json?.branch?.gstin === "33ABCDE1234F1Z5");

    const dupCode = await api("POST", `/api/business/branches?businessId=${bizA}`, { name: "Duplicate", code: "CHN" }, ownerA);
    check("duplicate branch code -> 409", dupCode.status === 409, `got ${dupCode.status}`);

    const promoted = await api("PATCH", `/api/business/branches/${chnId}?businessId=${bizA}`, {
      name: "Chennai Depot 2",
      isDefault: true,
    }, ownerA);
    check("owner updates + promotes a branch -> 200", promoted.status === 200 && promoted.json?.branch?.isDefault === true);

    const demoteDefault = await api("PATCH", `/api/business/branches/${chnId}?businessId=${bizA}`, { isDefault: false }, ownerA);
    check("clearing the default flag -> 409", demoteDefault.status === 409, `got ${demoteDefault.status}`);
    const deactivateDefault = await api("DELETE", `/api/business/branches/${chnId}?businessId=${bizA}`, undefined, ownerA);
    check("deactivating the default branch -> 409", deactivateDefault.status === 409, `got ${deactivateDefault.status}`);

    const hqDeactivated = await api("DELETE", `/api/business/branches/${hq.id}?businessId=${bizA}`, undefined, ownerA);
    check("non-default branch is deactivated (not deleted) -> 200", hqDeactivated.status === 200 && hqDeactivated.json?.branch?.isActive === false);
    const hqRow = await prisma.businessBranch.findUnique({ where: { id: hq.id }, select: { isActive: true } });
    check("deactivated branch row still exists", hqRow !== null && hqRow?.isActive === false);

    // Cross-tenant: B's owner cannot touch A's branch, and A cannot address it
    // through B's business id.
    const crossRead = await api("GET", `/api/business/branches?businessId=${bizA}`, undefined, ownerB);
    check("cross-tenant list -> 404", crossRead.status === 404, `got ${crossRead.status}`);
    const crossPatch = await api("PATCH", `/api/business/branches/${chnId}?businessId=${bizA}`, { name: "Hijack" }, ownerB);
    check("cross-tenant update -> 404", crossPatch.status === 404, `got ${crossPatch.status}`);
    const crossBizPatch = await api("PATCH", `/api/business/branches/${chnId}?businessId=${bizB}`, { name: "Hijack" }, ownerA);
    check("branch addressed through another business -> 404", crossBizPatch.status === 404, `got ${crossBizPatch.status}`);

    // ------------------------------------------------------- customer branches
    const custA = await api("POST", `/api/customers?businessId=${bizA}`, { name: "Branch Customer A" }, ownerA);
    const custAId: string = custA.json?.customer?.id ?? "";
    const custB = await api("POST", `/api/customers?businessId=${bizB}`, { name: "Branch Customer B" }, ownerB);
    const custBId: string = custB.json?.customer?.id ?? "";
    check("test customers created", !!custAId && !!custBId);

    const cb1 = await api("POST", `/api/customers/${custAId}/branches?businessId=${bizA}`, {
      name: "Ship To One",
      code: "S1",
      addressLine1: "12 Harbour Road",
      city: "Chennai",
      stateCode: "33",
    }, ownerA);
    const cb1Id: string = cb1.json?.branch?.id ?? "";
    check("customer branch create -> 201 and default", cb1.status === 201 && cb1.json?.branch?.isDefault === true, `got ${cb1.status}`);

    const cb2 = await api("POST", `/api/customers/${custAId}/branches?businessId=${bizA}`, {
      name: "Ship To Two",
      code: "S2",
    }, ownerA);
    const cb2Id: string = cb2.json?.branch?.id ?? "";
    check("second customer branch is non-default", cb2.status === 201 && cb2.json?.branch?.isDefault === false);

    const cbDup = await api("POST", `/api/customers/${custAId}/branches?businessId=${bizA}`, { name: "Dup", code: "S2" }, ownerA);
    check("duplicate customer branch code -> 409", cbDup.status === 409, `got ${cbDup.status}`);

    const memberCb = await api("POST", `/api/customers/${custAId}/branches?businessId=${bizA}`, { name: "Nope" }, member);
    check("unprivileged customer branch create -> 403", memberCb.status === 403, `got ${memberCb.status}`);

    const crossCustomerBranch = await api("POST", `/api/customers/${custBId}/branches?businessId=${bizA}`, { name: "Cross" }, ownerA);
    check("customer from another tenant -> 404", crossCustomerBranch.status === 404, `got ${crossCustomerBranch.status}`);
    const crossCustomerList = await api("GET", `/api/customers/${custAId}/branches?businessId=${bizB}`, undefined, ownerB);
    check("cross-tenant customer branch list -> 404", crossCustomerList.status === 404, `got ${crossCustomerList.status}`);

    const cbDemote = await api("PATCH", `/api/customers/${custAId}/branches/${cb1Id}?businessId=${bizA}`, { isDefault: false }, ownerA);
    check("clearing a customer default -> 409", cbDemote.status === 409, `got ${cbDemote.status}`);
    const cbPromote = await api("PATCH", `/api/customers/${custAId}/branches/${cb2Id}?businessId=${bizA}`, {
      name: "Ship To Two Updated",
      isDefault: true,
    }, ownerA);
    check("promote customer branch -> 200", cbPromote.status === 200 && cbPromote.json?.branch?.isDefault === true);
    const cbDeactivate = await api("DELETE", `/api/customers/${custAId}/branches/${cb1Id}?businessId=${bizA}`, undefined, ownerA);
    check("non-default customer branch deactivated -> 200", cbDeactivate.status === 200 && cbDeactivate.json?.branch?.isActive === false);

    // --------------------------------------- branches referenced by an invoice
    const fy = await api("POST", `/api/financial-years?businessId=${bizA}`, {
      startDate: "2026-04-01",
      endDate: "2027-03-31",
    }, ownerA);
    const fyId: string = fy.json?.financialYear?.id ?? "";
    const product = await api("POST", `/api/products?businessId=${bizA}`, {
      name: "Branch Widget",
      sku: `BW-${RUN}`,
      hsnSac: "1001",
      unit: "Pcs",
      gstRate: 18,
      unitPrice: 500,
      stockQuantity: 100,
    }, ownerA);
    const productId: string = product.json?.product?.id ?? "";
    check("invoice prerequisites created", !!fyId && !!productId, `fy=${fy.status} product=${product.status}`);

    // A non-default seller branch + a non-default customer branch to reference.
    const sellerRef = await api("POST", `/api/business/branches?businessId=${bizA}`, {
      name: "Referenced Seller Depot",
      code: "REF",
    }, ownerA);
    const sellerRefId: string = sellerRef.json?.branch?.id ?? "";
    const custRef = await api("POST", `/api/customers/${custAId}/branches?businessId=${bizA}`, {
      name: "Referenced Ship To",
      code: "REFS",
    }, ownerA);
    const custRefId: string = custRef.json?.branch?.id ?? "";

    const invoice = await api("POST", `/api/invoices?businessId=${bizA}`, {
      customerId: custAId,
      financialYearId: fyId,
      invoiceDate: "2026-09-23",
      status: "Draft",
      pricingMode: "inclusive",
      placeOfSupplyCode: "33",
      sellerBranchId: sellerRefId,
      customerBranchId: custRefId,
      items: [{ productId, description: "Branch Widget", quantity: 1, rate: 500, gstRate: 18 }],
    }, ownerA);
    const invoiceId: string = invoice.json?.invoice?.id ?? "";
    check("invoice accepts both branch ids -> 201", invoice.status === 201 && !!invoiceId, `got ${invoice.status}`);

    const invoiceJson = invoice.json?.invoice ?? {};
    check("invoice response returns seller branch id", invoiceJson.sellerBranchId === sellerRefId);
    check("invoice response returns customer branch id", invoiceJson.customerBranchId === custRefId);
    check("invoice response returns seller branch snapshot", invoiceJson.sellerBranch?.name === "Referenced Seller Depot");
    check("invoice response returns customer branch snapshot", invoiceJson.customerBranch?.name === "Referenced Ship To");

    const stored = await prisma.invoice.findUnique({
      where: { id: invoiceId },
      select: { sellerBranchId: true, customerBranchId: true, sellerBranchSnapshot: true, customerBranchSnapshot: true },
    });
    check("branch ids + snapshots persisted", stored?.sellerBranchId === sellerRefId && stored?.customerBranchId === custRefId);
    const sellerSnap = stored?.sellerBranchSnapshot as Record<string, string> | null;
    const custSnap = stored?.customerBranchSnapshot as Record<string, string> | null;
    check("persisted snapshots carry the branch names", sellerSnap?.name === "Referenced Seller Depot" && custSnap?.name === "Referenced Ship To");

    // Deactivating a referenced branch must NOT break the invoice or delete rows.
    const deactivateSeller = await api("DELETE", `/api/business/branches/${sellerRefId}?businessId=${bizA}`, undefined, ownerA);
    const deactivateCust = await api("DELETE", `/api/customers/${custAId}/branches/${custRefId}?businessId=${bizA}`, undefined, ownerA);
    check("referenced seller branch deactivates -> 200", deactivateSeller.status === 200 && deactivateSeller.json?.branch?.isActive === false, `got ${deactivateSeller.status}`);
    check("referenced customer branch deactivates -> 200", deactivateCust.status === 200 && deactivateCust.json?.branch?.isActive === false, `got ${deactivateCust.status}`);

    const sellerRow = await prisma.businessBranch.findUnique({ where: { id: sellerRefId }, select: { isActive: true } });
    const custRow = await prisma.customerBranch.findUnique({ where: { id: custRefId }, select: { isActive: true } });
    check("referenced branch rows survive (no hard delete)", sellerRow !== null && custRow !== null);

    const invoiceAfter = await prisma.invoice.findUnique({
      where: { id: invoiceId },
      select: { sellerBranchId: true, customerBranchId: true },
    });
    check("invoice still references the deactivated branches", invoiceAfter?.sellerBranchId === sellerRefId && invoiceAfter?.customerBranchId === custRefId);

    // Historical snapshots must not be rebuilt from live rows: rename the branch
    // and prove the invoice read still returns the old name.
    await prisma.businessBranch.update({ where: { id: sellerRefId }, data: { name: "Renamed After Issue" } });
    const reread = await api("GET", `/api/invoices/${invoiceId}?businessId=${bizA}`, undefined, ownerA);
    check("invoice read uses the stored snapshot, not the live branch", reread.json?.invoice?.sellerBranch?.name === "Referenced Seller Depot");

    // New invoices cannot reference an inactive branch.
    const inactiveRef = await api("POST", `/api/invoices?businessId=${bizA}`, {
      customerId: custAId,
      financialYearId: fyId,
      invoiceDate: "2026-09-23",
      status: "Draft",
      pricingMode: "inclusive",
      placeOfSupplyCode: "33",
      sellerBranchId: sellerRefId,
      items: [{ productId, description: "Branch Widget", quantity: 1, rate: 500, gstRate: 18 }],
    }, ownerA);
    check("new invoice with inactive seller branch -> 400", inactiveRef.status === 400, `got ${inactiveRef.status}`);
  } finally {
    await prisma.$disconnect();
  }
  finish();
}

function finish(): void {
  console.log(`\nBRANCH-MANAGEMENT: ${passed} passed, ${failed} failed`);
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

