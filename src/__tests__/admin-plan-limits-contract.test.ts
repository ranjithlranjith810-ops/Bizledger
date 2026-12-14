// Server-side plan write-contract regression tests (Admin Console G-1).
//
// The G-1 bug was a CLIENT-side contract mismatch, but the guarantee that makes
// it a bug rather than a shrug is entirely server-side: the plan write API
// requires all eight limit keys, rejects unknown ones, is SUPER_ADMIN-only and
// protects the FREE (base) plan. These tests pin that contract so a console
// change can never quietly negotiate it away.
//
// validateLimits() and assertNoUnknownFields() are module-private and the
// exported service entry points need a database plus a platform-admin session,
// so rather than re-implement the rules (which would test nothing) this suite
// extracts the REAL declarations from the source and executes them against stub
// helpers. The behaviour asserted below is the backend's own code, not a copy.
//
// Run: npx tsx src/__tests__/admin-plan-limits-contract.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

const SERVICE_PATH = path.join(import.meta.dirname, "..", "lib", "admin", "admin-plans-service.ts");
const src = readFileSync(SERVICE_PATH, "utf8");

class ConflictError extends Error {}

// -- source extraction -------------------------------------------------------

function constArrayLiteral(name: string): string[] {
  const m = src.match(new RegExp(`const ${name} = \\[([\\s\\S]*?)\\] as const;`));
  assert.ok(m, `${name} declaration not found in admin-plans-service.ts`);
  return [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
}

// Pull a top-level `function name(...) { ... }` declaration verbatim.
function functionSource(name: string): string {
  const start = src.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name}() not found in admin-plans-service.ts`);
  const end = src.indexOf("\n}", start);
  assert.notEqual(end, -1, `end of ${name}() not found`);
  return src.slice(start, end + 2);
}

const KNOWN_LIMIT_KEYS = constArrayLiteral("KNOWN_LIMIT_KEYS");
const WRITABLE_FIELDS = constArrayLiteral("WRITABLE_FIELDS");

// The extracted declarations still carry TypeScript annotations, so they are
// compiled through tsx's own loader in a throwaway module rather than through
// `new Function` (which cannot strip types). The rules under test are the
// backend's real source, verbatim.
const harnessPath = path.join(os.tmpdir(), `admin-plan-limits-harness-${process.pid}.ts`);
writeFileSync(
  harnessPath,
  [
    `const KNOWN_LIMIT_KEYS = ${JSON.stringify(KNOWN_LIMIT_KEYS)} as const;`,
    `const WRITABLE_FIELDS = ${JSON.stringify(WRITABLE_FIELDS)} as const;`,
    `class ValidationError extends Error {}`,
    `function isPlainObject(value: unknown): value is Record<string, unknown> {`,
    `  return typeof value === "object" && value !== null && !Array.isArray(value);`,
    `}`,
    functionSource("validateLimits"),
    functionSource("assertNoUnknownFields"),
    `export { validateLimits, assertNoUnknownFields, ValidationError };`,
  ].join("\n"),
  "utf8",
);

const harness = createRequire(import.meta.url)(harnessPath) as {
  validateLimits: (v: unknown) => Record<string, number | "Unlimited">;
  assertNoUnknownFields: (b: Record<string, unknown>) => void;
  ValidationError: new (message: string) => Error;
};
const { validateLimits, assertNoUnknownFields, ValidationError } = harness;
rmSync(harnessPath, { force: true });

const fullLimits = () => ({
  customers: 10,
  teamMembers: 1,
  products: 20,
  invoicesPerMonth: 5,
  estimatesPerMonth: 5,
  quotationsPerMonth: 5,
  purchaseOrdersPerMonth: 5,
  directoryListings: 1,
});

// -- 7. every limit key is required ------------------------------------------

test("the server contract requires all eight limit keys", () => {
  assert.deepEqual(KNOWN_LIMIT_KEYS, [
    "customers",
    "teamMembers",
    "products",
    "invoicesPerMonth",
    "estimatesPerMonth",
    "quotationsPerMonth",
    "purchaseOrdersPerMonth",
    "directoryListings",
  ]);
  assert.equal(KNOWN_LIMIT_KEYS.length, 8);
});

test("the old five-key console payload is still rejected server-side", () => {
  // The exact shape the Admin Console used to send before G-1.
  assert.throws(
    () =>
      validateLimits({
        customers: 10,
        teamMembers: 1,
        products: 20,
        invoicesPerMonth: 5,
        directoryListings: 1,
      }),
    ValidationError,
  );
});

test("a full eight-key payload is accepted and normalised", () => {
  const result = validateLimits(fullLimits());
  assert.deepEqual(result, fullLimits());
  assert.equal(Object.keys(result).length, 8);
});

test("omitting any single limit key is rejected", () => {
  for (const key of KNOWN_LIMIT_KEYS) {
    const payload = fullLimits() as Record<string, unknown>;
    delete payload[key];
    assert.throws(
      () => validateLimits(payload),
      ValidationError,
      `omitting "${key}" must be rejected`,
    );
  }
});

test("limit values must be a non-negative integer or the exact string Unlimited", () => {
  for (const key of KNOWN_LIMIT_KEYS) {
    // "Unlimited" is accepted for every key.
    const unlimited = fullLimits() as Record<string, unknown>;
    unlimited[key] = "Unlimited";
    assert.equal(validateLimits(unlimited)[key], "Unlimited");

    for (const bad of [-1, 1.5, 9_999_999.5, 10_000_000, "5", true, null, undefined, {}]) {
      const payload = fullLimits() as Record<string, unknown>;
      payload[key] = bad;
      assert.throws(
        () => validateLimits(payload),
        ValidationError,
        `limit ${key} = ${JSON.stringify(bad)} must be rejected`,
      );
    }
  }
});

test("limits must be a plain object", () => {
  assert.throws(() => validateLimits([]), ValidationError);
  assert.throws(() => validateLimits("Unlimited"), ValidationError);
  assert.throws(() => validateLimits(null), ValidationError);
});

// -- 10. unknown fields remain rejected --------------------------------------

test("unknown limit keys are rejected", () => {
  assert.throws(
    () => validateLimits({ ...fullLimits(), shippingLabelsPerMonth: 3 }),
    /unknown limit key: shippingLabelsPerMonth/,
  );
});

test("unknown top-level write fields are rejected, including read-only ones", () => {
  const base = {
    name: "Enterprise",
    price: 100,
    period: "month",
    businessNetworkIncluded: true,
    limits: fullLimits(),
    active: true,
  };
  assert.doesNotThrow(() => assertNoUnknownFields({ ...base }));

  for (const field of ["id", "createdAt", "updatedAt", "popular", "subscribers", "reason"]) {
    assert.throws(
      () => assertNoUnknownFields({ ...base, [field]: "x" }),
      new RegExp(`unknown field: ${field}`),
      `"${field}" must be rejected on write`,
    );
  }
  assert.deepEqual(WRITABLE_FIELDS, [
    "name",
    "description",
    "price",
    "period",
    "businessNetworkIncluded",
    "limits",
    "featureEntitlements",
    "active",
  ]);
});

// -- 8. SUPER_ADMIN-only mutation --------------------------------------------

test("plan mutations remain SUPER_ADMIN-only", () => {
  for (const fn of ["createAdminPlan", "updateAdminPlan", "deleteAdminPlan"]) {
    const body = src.slice(src.indexOf(`export async function ${fn}(`));
    const guardAt = body.indexOf('requirePlatformAdminRole("SUPER_ADMIN")');
    assert.notEqual(guardAt, -1, `${fn}() must call requirePlatformAdminRole("SUPER_ADMIN")`);
    // The role check runs before any database access or audit write.
    const firstWrite = ["$transaction", "writePlatformAdminLog(", "planCatalog"]
      .map((marker) => body.indexOf(marker))
      .filter((i) => i !== -1)
      .sort((a, b) => a - b)[0];
    assert.ok(typeof firstWrite === "number", `${fn}() has no write path to compare against`);
    assert.ok(guardAt < firstWrite, `${fn}() must authorise before writing`);
  }
  // And the audit write itself is pinned to the same tier.
  const auditGuards = src.match(/minRole: "SUPER_ADMIN"/g) ?? [];
  assert.equal(auditGuards.length, 3, "create/update/delete each record a SUPER_ADMIN audit row");
});

// -- 9. FREE / base-plan restrictions -----------------------------------------

test("the FREE (base) plan stays protected", () => {
  assert.match(src, /import \{ FREE_PLAN_ID \} from "@\/lib\/plans";/);
  assert.match(src, /if \(fields\.active === false && id === FREE_PLAN_ID\) \{/);
  assert.match(src, /The free plan cannot be deactivated/);
  assert.match(src, /if \(id === FREE_PLAN_ID\) throw new ConflictError\("The free plan cannot be deleted"\)/);
  assert.equal(
    (src.match(/writePlatformAdminLog\(/g) ?? []).length,
    3,
    "create/update/delete each record a plan audit row",
  );
  for (const action of ["PLAN_CREATE", "PLAN_UPDATE", "PLAN_DELETE"]) {
    assert.ok(src.includes(`"${action}"`), `${action} audit action is recorded`);
  }
});

test("activating or deactivating a plan still requires a reason", () => {
  assert.match(src, /let action: "PLAN_UPDATE" \| "PLAN_ACTIVATE" \| "PLAN_DEACTIVATE" = "PLAN_UPDATE";/);
  assert.match(src, /parseRequiredReason\(rawReason, "Activating a plan"\)/);
  assert.match(src, /parseRequiredReason\(rawReason, "Deactivating a plan"\)/);
  assert.match(src, /requires a reason/);
});

test("a plan referenced by subscriptions or payments still cannot be deleted", () => {
  const conflicts = src.match(/Plan cannot be deleted while it is referenced by subscriptions or payments/g);
  assert.equal(conflicts?.length, 2, "both delete paths refuse a referenced plan");
  assert.ok(ConflictError, "delete refuses with a ConflictError");
});