// Guards the platform-admin complete-data-backup surface.
//
// The endpoint is authenticated and read-only, so these DB-free assertions
// check the contract that matters most and cannot be proved by a type alone:
//   * SUPER_ADMIN is required before any tenant row is read;
//   * the export is tenant-scoped and bounded;
//   * credentials, sessions, invitation secrets and payment-provider internals
//     never enter the document;
//   * the route returns a download (attachment + no-store) rather than JSON
//     rendered in the console.
//
// Run with: npx tsx src/__tests__/admin-business-backup.test.ts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

const ROOT = process.cwd();
const SERVICE = path.join(ROOT, "src", "lib", "admin", "admin-backup-service.ts");
const ROUTE = path.join(
  ROOT,
  "src",
  "app",
  "api",
  "admin",
  "businesses",
  "[id]",
  "backup",
  "route.ts",
);

const serviceSrc = readFileSync(SERVICE, "utf8");
const routeSrc = readFileSync(ROUTE, "utf8");

describe("admin business backup — authorization", () => {
  it("requires SUPER_ADMIN before reading tenant data", () => {
    assert.match(
      serviceSrc,
      /await requirePlatformAdminRole\("SUPER_ADMIN"\)/,
      "the service must gate on requirePlatformAdminRole(\"SUPER_ADMIN\")",
    );
    const gateAt = serviceSrc.indexOf('requirePlatformAdminRole("SUPER_ADMIN")');
    const firstReadAt = serviceSrc.indexOf("prisma.");
    assert.ok(gateAt >= 0 && firstReadAt > gateAt, "the gate must precede every query");
  });

  it("is not reachable through the customer/business session alone", () => {
    assert.doesNotMatch(
      serviceSrc,
      /requireBusinessPermission|requireBusinessMembership/,
      "a tenant membership must never be sufficient for the platform backup",
    );
  });
});

describe("admin business backup — contents", () => {
  it("exports the business-owned record families", () => {
    for (const model of [
      "businessMember",
      "businessBranch",
      "customerBranch",
      "customer",
      "product",
      "financialYear",
      "invoice",
      "quotation",
      "estimate",
      "purchaseOrder",
      "vehicle",
      "expense",
      "businessSubscription",
      "paymentRecord",
    ]) {
      assert.ok(
        serviceSrc.includes(`prisma.${model}.findMany`),
        `backup must include ${model}`,
      );
    }
  });

  it("includes invoice line items", () => {
    assert.match(
      serviceSrc,
      /prisma\.invoice\.findMany\(\{[\s\S]*?include:\s*\{\s*items:/,
      "invoices must be exported with their line items",
    );
  });

  it("scopes every collection by the verified business id", () => {
    assert.match(serviceSrc, /const where = \{ businessId \};/);
    const findMany = serviceSrc.match(/\.findMany\(\{/g) ?? [];
    const scoped = serviceSrc.match(/\.findMany\(\{\s*where,/g) ?? [];
    assert.equal(
      scoped.length,
      findMany.length,
      "every findMany must start from the business-scoped `where`",
    );
  });

  it("bounds every collection with the shared admin row ceiling", () => {
    assert.ok(
      serviceSrc.includes(
        'import { ADMIN_LIST_MAX_ROWS } from "@/lib/admin/admin-list-bounds"',
      ),
      "the export must reuse the shared admin row bound",
    );
    assert.match(serviceSrc, /const TAKE = \{ take: ADMIN_LIST_MAX_ROWS \}/);
    const queries = serviceSrc.match(/findMany\(\{/g) ?? [];
    const bounded = serviceSrc.match(/\.\.\.TAKE,/g) ?? [];
    assert.equal(
      bounded.length,
      queries.length,
      "every findMany must spread the bounded TAKE",
    );
  });

  it("never exports credentials, sessions or provider internals", () => {
    for (const forbidden of [
      "password",
      "account",
      "session",
      "tokenHash",
      "razorpayEventId",
      "razorpaySubscriptionId",
    ]) {
      assert.ok(
        !new RegExp(`\\b${forbidden}\\b`).test(serviceSrc.replace(/\/\/.*$/gm, "")),
        `backup must not include ${forbidden}`,
      );
    }
  });

  it("returns 404 for an unknown business", () => {
    assert.match(serviceSrc, /new ResourceNotFoundError\("Business not found"\)/);
  });
});

describe("admin business backup — HTTP response", () => {
  it("delegates to the export service", () => {
    assert.ok(routeSrc.includes("exportAdminBusinessBackup"));
    assert.ok(routeSrc.includes("handleApiError(error)"));
  });

  it("downloads as an attachment and is never cached", () => {
    assert.match(routeSrc, /Content-Disposition.*attachment/i);
    assert.match(routeSrc, /"Cache-Control":\s*"no-store"/);
    assert.match(routeSrc, /application\/json/);
  });

  it("uses a filesystem-safe, dated filename", () => {
    assert.match(serviceSrc, /backup-\$\{stamp\}\.json/);
    assert.match(serviceSrc, /\.replace\(\/\[\^a-z0-9\]\+\/g, "-"\)/);
  });
});
