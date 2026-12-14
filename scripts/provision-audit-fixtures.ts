// Repeatable, test-only fixture provisioner for the four integration suites
// that expect the synthetic "audit" tenant:
//
//   src/__tests__/invoice-persistence-regression.test.ts
//   src/__tests__/sales-doc-api-regression.test.ts
//   src/__tests__/sales-document-edit-persistence.test.ts
//   src/__tests__/company-profile-address.test.ts
//
// Those suites hard-code EMAIL/PASSWORD and resolve the tenant from the signed-in
// session, so this script creates exactly that synthetic user (reserved .test
// domain) plus a business, an active FY, customers, a stocked product, the
// seeded estimate (resolved by id in sales-doc-api), an issued invoice, and a second tenant for
// cross-tenant checks.
//
// SAFETY
//   * Refuses to run without an explicit TEST_DATABASE_URL that differs from the
//     development target (reuses src/__tests__/helpers/require-test-database).
//   * Only talks to the app at TEST_APP_URL (default http://localhost:3000).
//   * Verifies the app actually writes to TEST_DATABASE_URL (reads the signed-up
//     user back through that connection) and aborts otherwise.
//   * Never prints URLs, cookies, passwords or other secrets.
//
// USAGE (app already running on :3000 against the disposable database):
//   $env:TEST_DATABASE_URL="postgresql://postgres@127.0.0.1:55432/bizledger_test"
//   npx tsx --conditions=react-server scripts/provision-audit-fixtures.ts
//
// Idempotent: re-running reuses the user/business/FY/customers/product/estimate
// instead of duplicating them.

import { PrismaClient } from "../src/generated/prisma/client.js";
import { PrismaPg } from "@prisma/adapter-pg";
import { requireTestDatabase } from "../src/__tests__/helpers/require-test-database.js";

const BASE = (process.env.TEST_APP_URL?.trim() || "http://localhost:3000").replace(/\/$/, "");

// Required verbatim by the four suites above.
const EMAIL = "audit-1790052782314-434d0000@bizledger.test";
const PASSWORD = "Audit!pw123456";

const OTHER_EMAIL = "audit-1790052782314-other@bizledger.test";
const OTHER_PASSWORD = "Audit!pw123456";

// Deterministic fiscal year matching the suites' fixed document dates.
const FY_NAME = "Financial Year 2026-27";
const FY_START = "2026-04-01";
const FY_END = "2027-03-31";
const SEEDED_DOCUMENT_DATE = "2026-09-23";
const STATE_CODE = "33";

const PLAN_ID = "plan_fixture_unlimited";

type Json = Record<string, unknown> | null;

class ProvisionError extends Error {}

function fail(message: string): never {
  throw new ProvisionError(message);
}

async function call(
  method: string,
  pathname: string,
  body?: unknown,
  cookie?: string,
): Promise<{ status: number; json: Json; setCookie: string }> {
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
    json = text ? (JSON.parse(text) as Json) : null;
  } catch {
    json = { raw: text };
  }
  return { status: res.status, json, setCookie: res.headers.get("set-cookie") || "" };
}

function pickCookie(setCookie: string): string {
  const match = /better-auth\.session_token=([^;]+)/.exec(setCookie);
  if (!match) fail("Sign-in did not return a Better Auth session cookie");
  return `better-auth.session_token=${match[1]}`;
}

async function signUpAndSignIn(email: string, password: string, name: string): Promise<{ cookie: string; userId: string }> {
  await call("POST", "/api/auth/sign-up/email", { email, password, name });
  // Sign-in after sign-up is deliberate: it works for both a brand-new user and
  // a user that already existed from a previous provisioning run.
  const signIn = await call("POST", "/api/auth/sign-in/email", {
    email,
    password,
    rememberMe: true,
  });
  if (signIn.status !== 200) {
    fail(`Sign-in failed for the synthetic ${name} user (status ${signIn.status})`);
  }
  return { cookie: pickCookie(signIn.setCookie), userId: "" };
}

async function ensureBusiness(cookie: string, name: string, branchCode: string): Promise<string> {
  const res = await call(
    "POST",
    "/api/businesses",
    {
      name,
      country: "India",
      state: "Tamil Nadu",
      stateCode: STATE_CODE,
      gstRegistered: false,
      branchCode,
      branchName: "Head Office",
    },
    cookie,
  );
  if (res.status !== 201) fail(`Business create failed (status ${res.status})`);
  const id = res.json?.id;
  if (typeof id !== "string" || !id) fail("Business create returned no id");
  return id;
}

async function main(): Promise<void> {
  const { url } = requireTestDatabase();
  const adapter = new PrismaPg({ connectionString: url });
  const prisma = new PrismaClient({ adapter });

  try {
    // --- fail closed if the app is not actually bound to the disposable DB ---
    const health = await call("GET", "/api/health");
    if (health.status !== 200) {
      fail(`The app is not reachable at ${BASE} (health status ${health.status}). Start it against TEST_DATABASE_URL first.`);
    }

    const { cookie } = await signUpAndSignIn(EMAIL, PASSWORD, "Audit Fixture Owner");
    const auditUser = await prisma.user.findUnique({ where: { email: EMAIL }, select: { id: true } });
    if (!auditUser) {
      fail("The app created the user in a DIFFERENT database. Refusing to continue.");
    }

    // --- tenant ---
    let member = await prisma.businessMember.findFirst({
      where: { userId: auditUser.id, status: "ACTIVE" },
      select: { businessId: true },
    });
    let businessId = member?.businessId;
    if (!businessId) {
      businessId = await ensureBusiness(cookie, "Audit Biz Fixture", "HQ");
      member = { businessId };
    }

    // --- persisted company profile (company-profile-address expects one) ---
    const businessRow = await prisma.business.findUnique({
      where: { id: businessId },
      select: { companyProfileJson: true },
    });
    const storedProfile = businessRow?.companyProfileJson as Record<string, unknown> | null;
    if (!storedProfile || Object.keys(storedProfile).length === 0) {
      const patched = await call("PATCH", `/api/businesses/${businessId}`, {
        companyName: "Audit Biz Fixture",
        businessType: "privateLimited",
        ownerName: "Audit Owner",
        mobile: "9000000000",
        email: "audit-owner@bizledger.test",
        streetAddress: "1 Fixture Street",
        city: "Chennai",
        state: "Tamil Nadu",
        pincode: "600001",
        country: "India",
        gstRegistered: "unregistered",
        invoicePrefix: "INV",
      }, cookie);
      if (patched.status !== 200) {
        fail(`Company profile seed failed (status ${patched.status}: ${JSON.stringify(patched.json)})`);
      }
    }

    // --- generous subscription so repeated suite runs never hit Free ceilings ---
    await prisma.planCatalog.upsert({
      where: { id: PLAN_ID },
      create: {
        id: PLAN_ID,
        name: "Fixture Unlimited",
        description: "Disposable test-only plan (never used in production)",
        price: 0,
        period: "year",
        limits: {
          teamMembers: 1000,
          customers: 1000,
          products: 1000,
          invoicesPerMonth: 100000,
          quotationsPerMonth: 100000,
          estimatesPerMonth: 100000,
          purchaseOrdersPerMonth: 100000,
          directoryListings: 1000,
        },
        active: true,
      },
      update: {},
    });
    const activeSubscription = await prisma.businessSubscription.findFirst({
      where: { businessId, status: "ACTIVE" },
      select: { id: true },
    });
    if (!activeSubscription) {
      await prisma.businessSubscription.create({
        data: {
          businessId,
          planId: PLAN_ID,
          status: "ACTIVE",
          period: "year",
          startedAt: new Date(),
        },
      });
    }

    // --- default seller branch ---
    const branchCount = await prisma.businessBranch.count({ where: { businessId } });
    if (branchCount === 0) {
      const branch = await call("POST", `/api/business/branches?businessId=${businessId}`, {
        name: "Head Office",
        code: "HQ",
        city: "Chennai",
        state: "Tamil Nadu",
        stateCode: STATE_CODE,
        pincode: "600001",
        country: "India",
        isDefault: true,
      }, cookie);
      if (branch.status !== 201) fail(`Branch create failed (status ${branch.status})`);
    }

    // --- active financial year covering the suites' fixed document dates ---
    let fy = await prisma.financialYear.findFirst({
      where: { businessId, isActive: true },
      select: { id: true, name: true },
    });
    if (!fy) {
      const created = await call("POST", `/api/financial-years?businessId=${businessId}`, {
        name: FY_NAME,
        startDate: FY_START,
        endDate: FY_END,
      }, cookie);
      if (created.status !== 201) fail(`Financial year create failed (status ${created.status})`);
      const row = created.json?.financialYear as { id?: string; name?: string } | undefined;
      if (!row?.id) fail("Financial year create returned no id");
      fy = { id: row.id, name: row.name ?? FY_NAME };
    }
    if (fy.name !== FY_NAME) {
      console.warn(`  ! active financial year is "${fy.name}", not "${FY_NAME}"; the seeded-estimate assertion expects the 26-27 FY.`);
    }

    // --- two customers (some suites read a second row) ---
    const customers = await prisma.customer.findMany({
      where: { businessId },
      select: { id: true, name: true },
      orderBy: { createdAt: "asc" },
    });
    const customerNames = ["Audit Customer Alpha", "Audit Customer Beta"];
    for (let i = customers.length; i < 2; i += 1) {
      const res = await call("POST", `/api/customers?businessId=${businessId}`, {
        name: customerNames[i],
        type: "business",
        gstStatus: "unregistered",
        status: "Active",
        stateCode: STATE_CODE,
        billingState: "Tamil Nadu",
        billingCity: "Chennai",
      }, cookie);
      if (res.status !== 201) fail(`Customer create failed (status ${res.status})`);
    }

    // --- one stocked product (invoice creation draws stock down) ---
    let product = await prisma.product.findFirst({
      where: { businessId },
      select: { id: true },
    });
    if (!product) {
      const res = await call("POST", `/api/products?businessId=${businessId}`, {
        name: "Audit Widget",
        sku: "AUDIT-SKU-1",
        category: "General",
        hsnSac: "1001",
        unit: "Pcs",
        gstRate: 18,
        unitPrice: 1000,
        stockQuantity: 1000,
      }, cookie);
      if (res.status !== 201) fail(`Product create failed (status ${res.status})`);
      const row = res.json?.product as { id?: string } | undefined;
      if (!row?.id) fail("Product create returned no id");
      product = { id: row.id };
    }

    const primaryCustomer = await prisma.customer.findFirst({
      where: { businessId },
      select: { id: true },
      orderBy: { createdAt: "asc" },
    });
    if (!primaryCustomer) fail("No customer available after provisioning");

    // --- seeded estimate (sales-doc-api resolves the oldest estimate by id) ---
    const seededEstimate = await prisma.estimate.findFirst({
      where: { businessId },
      select: { id: true },
      orderBy: { createdAt: "asc" },
    });
    if (!seededEstimate) {
      const res = await call("POST", `/api/estimates?businessId=${businessId}`, {
        customerId: primaryCustomer.id,
        financialYearId: fy.id,
        estimateDate: SEEDED_DOCUMENT_DATE,
        status: "Draft",
        pricingMode: "inclusive",
        placeOfSupplyCode: STATE_CODE,
        items: [{ productId: product.id, description: "Audit Widget", quantity: 1, rate: 1000, gstRate: 18 }],
      }, cookie);
      if (res.status !== 201) fail(`Estimate create failed (status ${res.status}: ${JSON.stringify(res.json)})`);
    }

    // --- one issued (non-Draft) invoice for the immutability phase ---
    const issued = await prisma.invoice.findFirst({
      where: { businessId, status: { not: "Draft" } },
      select: { id: true },
    });
    if (!issued) {
      const created = await call("POST", `/api/invoices?businessId=${businessId}`, {
        customerId: primaryCustomer.id,
        financialYearId: fy.id,
        invoiceDate: SEEDED_DOCUMENT_DATE,
        status: "Draft",
        pricingMode: "inclusive",
        placeOfSupplyCode: STATE_CODE,
        items: [{ productId: product.id, description: "Audit Widget", quantity: 1, rate: 1000, gstRate: 18 }],
      }, cookie);
      if (created.status !== 201) fail(`Invoice create failed (status ${created.status}: ${JSON.stringify(created.json)})`);
      const invoiceId = (created.json?.invoice as { id?: string } | undefined)?.id;
      if (!invoiceId) fail("Invoice create returned no id");
      const promoted = await call(
        "PATCH",
        `/api/invoices/${invoiceId}/status?businessId=${businessId}`,
        { status: "Pending" },
        cookie,
      );
      if (promoted.status !== 200) {
        console.warn(`  ! could not promote fixture invoice to Pending (status ${promoted.status})`);
      }
    }

    // --- second tenant for cross-tenant assertions ---
    const otherUser = await prisma.user.findUnique({ where: { email: OTHER_EMAIL }, select: { id: true } });
    if (!otherUser) {
      const other = await signUpAndSignIn(OTHER_EMAIL, OTHER_PASSWORD, "Audit Fixture Other");
      const otherBusinessId = await ensureBusiness(other.cookie, "Audit Biz Fixture Other", "HQ-O");
      const otherActive = await prisma.businessSubscription.findFirst({
        where: { businessId: otherBusinessId, status: "ACTIVE" },
        select: { id: true },
      });
      if (!otherActive) {
        await prisma.businessSubscription.create({
          data: {
            businessId: otherBusinessId,
            planId: PLAN_ID,
            status: "ACTIVE",
            period: "year",
            startedAt: new Date(),
          },
        });
      }
    }

    const counts = {
      branches: await prisma.businessBranch.count({ where: { businessId } }),
      customers: await prisma.customer.count({ where: { businessId } }),
      products: await prisma.product.count({ where: { businessId } }),
      financialYears: await prisma.financialYear.count({ where: { businessId } }),
      estimates: await prisma.estimate.count({ where: { businessId } }),
      invoices: await prisma.invoice.count({ where: { businessId } }),
    };
    console.log("Audit fixtures ready:", JSON.stringify(counts));
    console.log("Synthetic user: audit-…-434d0000@bizledger.test (reserved .test domain)");
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error) => {
  console.error(
    error instanceof ProvisionError
      ? error.message
      : `Fixture provisioning failed: ${(error as Error).message}`,
  );
  process.exit(1);
});
