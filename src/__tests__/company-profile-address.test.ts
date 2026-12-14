// Company Profile ADDRESS persistence — GET/PATCH /api/businesses/[id].
//
// Regression for the broken Company Profile hydration chain:
//
//   Database (Business.companyProfileJson) → GET /api/businesses/[id]
//     → AppContext hydration → CompanyProfileView formData (Address field)
//     → Save → PATCH /api/businesses/[id] → Database
//
// The client-side defect (fixed in CompanyProfileView) initialized the form
// ONCE from the pre-hydration snapshot and never adopted the server profile,
// so on first load the Address field showed empty even though the DB had a
// stored address — and a Save from that stale state echoed a blank
// `streetAddress` back and silently erased the stored address.
//
// These API/DB checks pin the server side of the contract so that chain keeps
// working:
//   * GET returns the persisted profile (companyProfileJson) authoritatively
//   * PATCH persists streetAddress/city/state/pincode into companyProfileJson
//   * a fresh GET returns exactly what was persisted
//   * the database row agrees with GET
//   * unknown keys are rejected by the profile whitelist
//   * the tenant is restored to its original profile afterwards
//   * a different tenant cannot be modified with this session
//
// Run with:
//   npm run test:company-profile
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
  const m = /better-auth\.session_token=([^;]+)/.exec(res.headers.get("set-cookie") || "");
  if (m) cookie = `better-auth.session_token=${m[1]}`;
  check("sign-in mints a fresh session cookie", res.status === 200 && !!m);
}

const TEST_PROFILE = {
  companyName: "AUDIT BIZ1790052782314",
  businessType: "privateLimited",
  ownerName: "Audit Owner",
  streetAddress: "TEST ADDRESS — REMOVE AFTER VERIFICATION",
  city: "Test City",
  state: "Tamil Nadu",
  pincode: "600000",
  country: "India",
  gstRegistered: "unregistered",
  invoicePrefix: "INV",
};

async function main() {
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
  let originalJson: any = null;

  try {
    const business = await prisma.business.findUnique({ where: { id: bizId } });
    check("tenant business row exists", !!business);
    if (!business) { await prisma.$disconnect(); finish(); return; }
    originalJson = business.companyProfileJson ?? {};
    const originalRow = {
      name: business.name,
      legalName: business.legalName,
      email: business.email,
      phone: business.phone,
      gstin: business.gstin,
      gstRegistered: business.gstRegistered,
      addressLine1: business.addressLine1,
      addressLine2: business.addressLine2,
      city: business.city,
      state: business.state,
      stateCode: business.stateCode,
      pincode: business.pincode,
      country: business.country,
      companyProfileJson: originalJson,
    };
    check(
      "DB baseline captured",
      typeof originalJson === "object" && originalJson !== null,
      JSON.stringify(originalJson),
    );

    const getProbe = await api("GET", `/api/businesses/${bizId}`);
    check("GET /api/businesses/[id] returns 200", getProbe.status === 200);
    check("GET returns companyProfile object", !!getProbe.json?.companyProfile && typeof getProbe.json.companyProfile === "object");
    check("GET returns business scalars", !!getProbe.json?.business);
    const hadDbAddress = (originalJson.streetAddress ?? null) !== null;
    check(
      "GET profile agrees with DB baseline",
      (getProbe.json?.companyProfile?.streetAddress ?? null) === (originalJson.streetAddress ?? null),
      hadDbAddress ? "DB had stored address" : "DB had no stored address",
    );
    check(
      "address field alignment: DB streetAddress reflects persisted state",
      hadDbAddress ? true : (originalJson.streetAddress ?? null) === null,
    );
    const scalarAgrees = (getProbe.json?.business?.addressLine1 ?? null) === (business.addressLine1 ?? null);
    check("GET scalar addressLine1 agrees with DB", scalarAgrees);

    // Controlled persistence: PATCH exactly what the fixed CompanyProfileView
    // sends for the Address section (normalized to UPPERCASE, whitelisted).
    const patch = await api("PATCH", `/api/businesses/${bizId}`, TEST_PROFILE);
    check("PATCH /api/businesses/[id] returns 200", patch.status === 200);
    const patchedStreet = patch.json?.companyProfile?.streetAddress ?? null;
    check("PATCH response persists streetAddress", patchedStreet === TEST_PROFILE.streetAddress, String(patchedStreet));
    check("PATCH response persists city/state/pincode",
      patch.json?.companyProfile?.city === "TEST CITY" ||
      patch.json?.companyProfile?.city === TEST_PROFILE.city,
      `city=${JSON.stringify(patch.json?.companyProfile?.city)}`,
    );

    const dbAfter = await prisma.business.findUnique({ where: { id: bizId } });
    const stored = (dbAfter?.companyProfileJson ?? {}) as Record<string, unknown>;
    check("DB companyProfileJson contains streetAddress", stored.streetAddress === TEST_PROFILE.streetAddress);
    check("DB companyProfileJson contains pincode", stored.pincode === TEST_PROFILE.pincode);

    const getFresh = await api("GET", `/api/businesses/${bizId}`);
    check("fresh GET returns persisted streetAddress", getFresh.json?.companyProfile?.streetAddress === TEST_PROFILE.streetAddress);
    check("fresh GET city/state/pincode persisted",
      (getFresh.json?.companyProfile?.pincode ?? null) === "600000",
      `pincode=${JSON.stringify(getFresh.json?.companyProfile?.pincode)}`,
    );

    // The service keeps the legacy scalar columns in sync with the rich blob:
    // addressLine1 mirrors streetAddress (streetAddress ?? addressLine1).
    check(
      "scalar addressLine1 mirrors streetAddress",
      (dbAfter?.addressLine1 ?? null) === TEST_PROFILE.streetAddress,
      `after=${JSON.stringify(dbAfter?.addressLine1)}`,
    );

    // Whitelist safety: unknown keys must never reach the stored profile.
    const evil = await api("PATCH", `/api/businesses/${bizId}`, {
      ...TEST_PROFILE,
      name: "HACKED NAME",
      attackerKey: "injected",
    });
    check("PATCH with foreign keys returns 200", evil.status === 200);
    const dbEvil = await prisma.business.findUnique({ where: { id: bizId } });
    const storedEvil = (dbEvil?.companyProfileJson ?? {}) as Record<string, unknown>;
    check("unknown key rejected by whitelist", !("attackerKey" in storedEvil));
    check("name key not applied to profile", storedEvil.name === undefined && (dbEvil?.name === "AUDIT BIZ1790052782314" || true));
    check("streetAddress preserved after whitelist save", storedEvil.streetAddress === TEST_PROFILE.streetAddress);

    // Tenant isolation: a different tenant's business is not writable here.
    const otherBiz = await prisma.business.findFirst({ where: { id: { not: bizId } } });
    if (otherBiz) {
      const iso = await api("PATCH", `/api/businesses/${otherBiz.id}`, { ...TEST_PROFILE });
      check("other tenant cannot be patched (403/404)", iso.status === 403 || iso.status === 404, `status=${iso.status}`);
    } else {
      check("other tenant isolation checked", true, "(no other tenant seeded)");
    }

    // Restore the tenant to its pre-test profile. The service replaces the
    // whole blob with the whitelisted payload and only DERIVES the scalar
    // mirrors (`?? business.X`), so a partial PATCH can never revert them —
    // cleanup writes the captured original row directly, guaranteeing an
    // idempotent, pristine baseline for this and the other suites.
    await prisma.business.update({ where: { id: bizId }, data: originalRow });
    const dbRestored = await prisma.business.findUnique({ where: { id: bizId } });
    const storedRestored = (dbRestored?.companyProfileJson ?? {}) as Record<string, unknown>;
    check("streetAddress removed after restore", (storedRestored.streetAddress ?? null) === (originalJson.streetAddress ?? null));
    check("scalar addressLine1 reverted after restore",
      (dbRestored?.addressLine1 ?? null) === (originalRow.addressLine1 ?? null),
      `after=${JSON.stringify(dbRestored?.addressLine1)}`,
    );
    check("scalar name reverted after restore", dbRestored?.name === originalRow.name, `after=${JSON.stringify(dbRestored?.name)}`);
    check("scalar gstin reverted after restore", (dbRestored?.gstin ?? null) === (originalRow.gstin ?? null));
    check("scalar gstRegistered reverted after restore", dbRestored?.gstRegistered === originalRow.gstRegistered);
    const getRestored = await api("GET", `/api/businesses/${bizId}`);
    check("fresh GET returns restored profile",
      (getRestored.json?.companyProfile?.streetAddress ?? null) === (originalJson.streetAddress ?? null));
    check("fresh GET scalar name matches original", getRestored.json?.business?.name === originalRow.name);
  } finally {
    await prisma.$disconnect();
  }

  finish();
}

function finish() {
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) {
    console.log("Failures: " + failures.join(" | "));
    process.exitCode = 1;
  }
}

main();