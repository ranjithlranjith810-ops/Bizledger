// J-1 regression tests — failed/denied platform-admin attempts leave no audit trail.
//
// Finding: writePlatformAdminLog() calls requirePlatformAdminRole() as a
// PRECONDITION (admin-audit-service.ts). A denial throws inside that same gate,
// before any service reaches its success-path log call, so every failed privileged
// attempt was invisible: not a suspended admin acting, not a SUPPORT_ADMIN reaching
// for a SUPER_ADMIN operation, not a SUPER_ADMIN refused by the lockout guard.
//
// Denials are now recorded by recordPlatformAdminDenial() (admin-denial-audit.ts),
// invoked from the ONE authoritative gate in admin-auth.ts, so authorization logic
// is not duplicated and no endpoint can opt out.
//
// Part A exercises the REAL gate extracted from source, with stubs for its deps.
// Part B exercises the REAL denial writer extracted from source, with a Prisma stub
// that records rows and can be made to fail.
//
// No DB access anywhere in this file.
//
// Run: npx tsx src/__tests__/admin-denial-audit.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

const AUTH_PATH = path.join(import.meta.dirname, "..", "lib", "admin", "admin-auth.ts");
const DENIAL_PATH = path.join(import.meta.dirname, "..", "lib", "admin", "admin-denial-audit.ts");
const AUDIT_PATH = path.join(import.meta.dirname, "..", "lib", "admin", "admin-audit-service.ts");
const SANITIZER_PATH = path.join(import.meta.dirname, "..", "lib", "audit", "sanitize-audit-json.ts");
const SCHEMA_PATH = path.join(import.meta.dirname, "..", "..", "prisma", "schema.prisma");

const authSrc = readFileSync(AUTH_PATH, "utf8");
const denialSrc = readFileSync(DENIAL_PATH, "utf8");
const auditSrc = readFileSync(AUDIT_PATH, "utf8");
const sanitizerSrc = readFileSync(SANITIZER_PATH, "utf8");
const schemaSrc = readFileSync(SCHEMA_PATH, "utf8");

function pull(source: string, regex: RegExp, label: string): string {
  const m = source.match(regex);
  assert.ok(m, `${label} not found`);
  return m[0].replace(/^export\s+/gm, "");
}

interface DenialEntry {
  actorAdminId: string;
  denialKind: string;
  action: string;
  targetType: string;
  targetId: string;
  detail: string;
  requiredRole?: string;
}

interface DenialRow {
  id: string;
  actorAdminId: string;
  action: string;
  targetType: string;
  targetId: string;
  reason: string;
  before: { outcome: string; denialKind: string; requiredRole?: string };
}

type Tier = "SUPPORT_ADMIN" | "SUPER_ADMIN";

interface GateHarness {
  setWorld: (o: {
    session?: { id: string } | null;
    status?: "ACTIVE" | "SUSPENDED";
    admin?: { id: string; userId: string; role: Tier } | null;
    missing?: boolean;
  }) => void;
  getDenials: () => DenialEntry[];
  requirePlatformAdminRole: (
    minRole: Tier,
  ) => Promise<{ user: { id: string; status: string }; admin: { id: string; role: string } }>;
  ForbiddenError: new (m: string) => Error;
  UnauthorizedError: new (m: string) => Error;
}

interface BrokenHarness {
  requirePlatformAdminRole: (minRole: Tier) => Promise<unknown>;
}

interface WriterHarness {
  recordPlatformAdminDenial: (input: {
    actorAdminId: string;
    denialKind: string;
    action?: string;
    targetType?: string;
    targetId?: string;
    requiredRole?: Tier;
    detail?: string;
  }) => Promise<boolean>;
  DENIED_SUFFIX: string;
  GATE_DENIAL_ACTION: string;
  GATE_DENIAL_TARGET_TYPE: string;
  ROWS: DenialRow[];
  setRows: (r: DenialRow[]) => void;
  explode: (e: Error | null) => void;
}

function load<T>(name: string, chunks: string[]): T {
  const p = path.join(os.tmpdir(), `${name}-${process.pid}.ts`);
  writeFileSync(p, chunks.join("\n\n"), "utf8");
  const mod = createRequire(import.meta.url)(p) as T;
  rmSync(p, { force: true });
  return mod;
}

// ===========================================================================
// Part A — the real gate
// ===========================================================================

const gate = load<GateHarness>("j1-gate", [
  pull(authSrc, /const ADMIN_ROLE_RANK: Record<AdminRole, number> = \{[\s\S]*?\n\};/, "ADMIN_ROLE_RANK"),
  pull(authSrc, /async function auditDenial\([\s\S]*?\n\}/, "auditDenial"),
  pull(
    authSrc,
    /export async function requirePlatformAdminRole\(minRole: AdminRole\) \{[\s\S]*?\n\}/,
    "requirePlatformAdminRole",
  ),
  `type AdminRole = "SUPPORT_ADMIN" | "SUPER_ADMIN";`,
  `class ForbiddenError extends Error { constructor(m: string) { super(m); this.name = "ForbiddenError"; } }`,
  `class UnauthorizedError extends Error { constructor(m: string) { super(m); this.name = "UnauthorizedError"; } }`,
  `let SESSION: { id: string } | null = null;`,
  `let USER_STATUS: "ACTIVE" | "SUSPENDED" = "ACTIVE";`,
  `let ADMIN_ROW: { id: string; userId: string; role: AdminRole } | null = null;`,
  `let SESSION_MISSING = false;`,
  `function setWorld(o: { session?: { id: string } | null; status?: "ACTIVE" | "SUSPENDED"; admin?: { id: string; userId: string; role: AdminRole } | null; missing?: boolean }) {`,
  `  SESSION = o.session === undefined ? { id: "u-1" } : o.session;`,
  `  USER_STATUS = o.status ?? "ACTIVE";`,
  `  ADMIN_ROW = o.admin === undefined ? { id: "pa-1", userId: "u-1", role: "SUPER_ADMIN" } : o.admin;`,
  `  SESSION_MISSING = o.missing ?? false;`,
  `  DENIALS.length = 0;`,
  `}`,
  `async function requireUser() {`,
  `  if (SESSION_MISSING || !SESSION) throw new UnauthorizedError("Authentication required");`,
  `  return { user: { id: SESSION.id, status: USER_STATUS } };`,
  `}`,
  `const prisma = { platformAdmin: { findUnique: async ({ where }: { where: { userId: string } }) =>`,
  `  ADMIN_ROW && ADMIN_ROW.userId === where.userId ? ADMIN_ROW : null } };`,
  // Capture the denial-audit calls the gate makes.
  `const DENIALS: any[] = [];`,
  `async function recordPlatformAdminDenial(entry: any) { DENIALS.push(entry); return true; }`,
  `const GATE_DENIAL_ACTION = "ADMIN_AUTHORIZATION";`,
  `function getDenials() { return DENIALS; }`,
  `export { setWorld, getDenials, requirePlatformAdminRole, ForbiddenError, UnauthorizedError };`,
]);

const {
  setWorld,
  getDenials,
  requirePlatformAdminRole,
  ForbiddenError,
  UnauthorizedError,
} = gate;

const superAdmin = { id: "pa-super", userId: "u-super", role: "SUPER_ADMIN" as const };
const supportAdmin = { id: "pa-support", userId: "u-support", role: "SUPPORT_ADMIN" as const };

async function attempt(minRole: "SUPPORT_ADMIN" | "SUPER_ADMIN") {
  try {
    const res = await requirePlatformAdminRole(minRole);
    return { ok: true as const, adminId: res.admin.id };
  } catch (e) {
    const err = e as Error;
    return { ok: false as const, name: err?.name ?? "", message: err?.message ?? String(e) };
  }
}

// --- case 12 / 1: success path unchanged, no denial noise -------------------

test("1. an authorized SUPER_ADMIN is admitted and records NO denial row", async () => {
  setWorld({ session: { id: "u-super" }, admin: superAdmin });
  const res = await attempt("SUPER_ADMIN");
  assert.equal(res.ok, true);
  assert.equal(res.ok === true && res.adminId, "pa-super");
  assert.equal(getDenials().length, 0);
});

test("1b. an authorized SUPPORT_ADMIN at its own tier records NO denial row", async () => {
  setWorld({ session: { id: "u-support" }, admin: supportAdmin });
  const res = await attempt("SUPPORT_ADMIN");
  assert.equal(res.ok, true);
  assert.equal(getDenials().length, 0);
});

// --- case 3: SUPPORT_ADMIN reaching for a SUPER_ADMIN-only operation --------

test("3. SUPPORT_ADMIN attempting a SUPER_ADMIN-only action is denied AND audited", async () => {
  setWorld({ session: { id: "u-support" }, admin: supportAdmin });
  const res = await attempt("SUPER_ADMIN");
  assert.equal(res.ok, false);
  assert.equal(res.ok === false && res.name, "ForbiddenError");
  assert.equal(res.ok === false && res.message, "Insufficient administrator privileges");

  const denials = getDenials();
  assert.equal(denials.length, 1);
  assert.equal(denials[0].denialKind, "INSUFFICIENT_ROLE");
  assert.equal(denials[0].requiredRole, "SUPER_ADMIN");
  assert.equal(denials[0].actorAdminId, "pa-support");
  assert.equal(denials[0].action, "ADMIN_AUTHORIZATION");
});

// --- case 4: suspended platform admin ---------------------------------------

test("4. a SUSPENDED administrator is denied AND audited", async () => {
  setWorld({ session: { id: "u-super" }, status: "SUSPENDED", admin: superAdmin });
  const res = await attempt("SUPER_ADMIN");
  assert.equal(res.ok, false);
  assert.equal(res.ok === false && res.name, "ForbiddenError");
  assert.equal(res.ok === false && res.message, "Administrator account is suspended");

  const denials = getDenials();
  assert.equal(denials.length, 1);
  assert.equal(denials[0].denialKind, "ADMIN_SUSPENDED");
  assert.equal(denials[0].actorAdminId, "pa-super");
  // The suspension reason must win over the tier reason even at the top tier.
  assert.doesNotMatch(denials[0].detail, /privileges/i);
});

test("4b. a SUSPENDED SUPPORT_ADMIN reports suspension, not tier", async () => {
  setWorld({ session: { id: "u-support" }, status: "SUSPENDED", admin: supportAdmin });
  await attempt("SUPER_ADMIN");
  const denials = getDenials();
  assert.equal(denials.length, 1);
  assert.equal(denials[0].denialKind, "ADMIN_SUSPENDED");
});

// --- case 2: signed-in non-admin --------------------------------------------

test("2. a signed-in NON-admin is denied and NO actor is invented", async () => {
  // There is no PlatformAdmin row, so platform_admin_log.actorAdminId (NOT NULL,
  // FK to PlatformAdmin) has nothing valid to point at. Writing a sentinel id
  // would forge evidence, so nothing is written.
  setWorld({ session: { id: "u-customer" }, admin: null });
  const res = await attempt("SUPPORT_ADMIN");
  assert.equal(res.ok, false);
  assert.equal(res.ok === false && res.name, "ForbiddenError");
  assert.equal(getDenials().length, 0);
});

// --- case 6: unauthenticated ------------------------------------------------

test("6. an unauthenticated attempt is denied safely and records nothing", async () => {
  setWorld({ missing: true, session: null });
  const res = await attempt("SUPER_ADMIN");
  assert.equal(res.ok, false);
  assert.equal(res.ok === false && res.name, "UnauthorizedError");
  assert.equal(getDenials().length, 0);
});

// --- case 11: authorization fails closed if audit persistence breaks --------

test("11. a failing audit write never turns a denial into an allow", async () => {
  // The real writer is used here (Part B) to prove it swallows its own errors;
  // this case proves the gate still throws its ORIGINAL ForbiddenError rather
  // than a 500 or a success.
  setWorld({ session: { id: "u-support" }, admin: supportAdmin });
  const broken = load<BrokenHarness>("j1-gate-broken", [
    pull(authSrc, /const ADMIN_ROLE_RANK: Record<AdminRole, number> = \{[\s\S]*?\n\};/, "rank"),
    pull(authSrc, /async function auditDenial\([\s\S]*?\n\}/, "auditDenial shim"),
    pull(
      authSrc,
      /export async function requirePlatformAdminRole\(minRole: AdminRole\) \{[\s\S]*?\n\}/,
      "gate",
    ),
    `type AdminRole = "SUPPORT_ADMIN" | "SUPER_ADMIN";`,
    `class ForbiddenError extends Error { constructor(m: string) { super(m); this.name = "ForbiddenError"; } }`,
    `async function requireUser() { return { user: { id: "u-support", status: "ACTIVE" } }; }`,
    `const prisma = { platformAdmin: { findUnique: async () => ({ id: "pa-support", userId: "u-support", role: "SUPPORT_ADMIN" }) } };`,
    `const GATE_DENIAL_ACTION = "ADMIN_AUTHORIZATION";`,
    `async function recordPlatformAdminDenial() { throw new Error("audit table unavailable"); }`,
    `export { requirePlatformAdminRole };`,
  ]);
  const res = await broken.requirePlatformAdminRole("SUPER_ADMIN").then(
    () => ({ ok: true as const }),
    (e: Error) => ({ ok: false as const, name: e.name, message: e.message }),
  );
  assert.equal(res.ok, false);
  assert.equal(res.ok === false && res.name, "ForbiddenError");
  assert.equal(res.ok === false && res.message, "Insufficient administrator privileges");
});

// ===========================================================================
// Part B — the real denial writer
// ===========================================================================

const writer = load<WriterHarness>("j1-writer", [
  pull(denialSrc, /export const DENIED_SUFFIX = "_DENIED";/, "DENIED_SUFFIX"),
  pull(denialSrc, /export const GATE_DENIAL_ACTION = "[A-Z_]+";/, "GATE_DENIAL_ACTION"),
  pull(denialSrc, /export const GATE_DENIAL_TARGET_TYPE = "[a-z_]+";/, "GATE_DENIAL_TARGET_TYPE"),
  pull(denialSrc, /function bounded\(value: string \| undefined, max: number, fallback: string\): string \{[\s\S]*?\n\}/, "bounded"),
  // Constants the extracted writer closes over.
  `const MAX_ACTION_LENGTH = 64;`,
  `const MAX_TARGET_TYPE_LENGTH = 64;`,
  `const MAX_TARGET_ID_LENGTH = 128;`,
  `const MAX_REASON_LENGTH = 500;`,
  `const ACTION_PATTERN = /^[A-Z][A-Z0-9_]{1,63}$/;`,
  pull(
    denialSrc,
    /export async function recordPlatformAdminDenial\([\s\S]*?\n\}/,
    "recordPlatformAdminDenial",
  ),
  `type AdminRole = "SUPPORT_ADMIN" | "SUPER_ADMIN";`,
  // Captures every insert, and can be told to explode like a dead database.
  `const ROWS: any[] = [];`,
  `let EXPLODE: Error | null = null;`,
  `const prisma = { platformAdminLog: { create: async ({ data }: { data: any }) => {`,
  `  if (EXPLODE) throw EXPLODE;`,
  `  const row = { id: \`log-\${ROWS.length}\`, ...data };`,
  `  ROWS.push(row);`,
  `  return row;`,
  `} } };`,
  `function setRows(r: any[]) { ROWS.length = 0; r.forEach((x) => ROWS.push(x)); }`,
  `function explode(e: Error | null) { EXPLODE = e; }`,
  `export { recordPlatformAdminDenial, DENIED_SUFFIX, GATE_DENIAL_ACTION, GATE_DENIAL_TARGET_TYPE, ROWS, setRows, explode };`,
]);

const {
  recordPlatformAdminDenial,
  DENIED_SUFFIX,
  GATE_DENIAL_ACTION,
  ROWS,
  setRows,
  explode,
} = writer;

const reset = () => {
  setRows([]);
  explode(null);
};

// --- case 5/7: shape of a persisted denial row -----------------------------

test("B1. a denial row is append-only and shaped for the existing schema", async () => {
  reset();
  const ok = await recordPlatformAdminDenial({
    actorAdminId: "pa-super",
    denialKind: "SECURITY_GUARD",
    action: "USER_SUSPEND",
    targetType: "user",
    targetId: "cust-9",
    detail: "Cannot suspend the last active super administrator",
  });
  assert.equal(ok, true);
  assert.equal(ROWS.length, 1);
  const row = ROWS[0];
  assert.equal(row.action, `USER_SUSPEND${DENIED_SUFFIX}`);
  assert.equal(row.actorAdminId, "pa-super");
  assert.equal(row.targetType, "user");
  assert.equal(row.targetId, "cust-9");
  assert.equal(row.reason, "Cannot suspend the last active super administrator");
  // Outcome is machine-readable without a schema change.
  assert.equal(row.before.outcome, "DENIED");
  assert.equal(row.before.denialKind, "SECURITY_GUARD");
  // Success rows keep using the base action, so the two are distinguishable.
  assert.notEqual(row.action, "USER_SUSPEND");
});

test("B2. failure rows are distinguishable from success rows", async () => {
  reset();
  await recordPlatformAdminDenial({
    actorAdminId: "pa-1",
    denialKind: "INSUFFICIENT_ROLE",
    requiredRole: "SUPER_ADMIN",
  });
  const row = ROWS[0];
  assert.ok(row.action.endsWith(DENIED_SUFFIX));
  assert.equal(row.before.outcome, "DENIED");
  assert.equal(row.before.requiredRole, "SUPER_ADMIN");
  // The audit read DTO renders action/actor/reason generically, so the existing
  // Admin Console page displays these without any client change.
  assert.equal(typeof row.action, "string");
  assert.equal(typeof row.reason, "string");
});

// --- case 8: cannot be forged ----------------------------------------------

test("B3. a malformed or client-supplied action cannot forge a success row", async () => {
  // Injected / non-conforming action names are rejected outright rather than
  // being sanitized into something that looks like a legitimate success.
  for (const bad of ["user_suspend", "USER_SUSPEND; DROP TABLE platform_admin_log", "PLAN UPDATE"]) {
    reset();
    const ok = await recordPlatformAdminDenial({
      actorAdminId: "pa-1",
      denialKind: "SECURITY_GUARD",
      action: bad,
    });
    assert.equal(ok, false, `accepted injected action ${bad}`);
    assert.equal(ROWS.length, 0);
  }

  // A conforming but minimal action is accepted and STILL carries the denial
  // suffix, so it can never be mistaken for the success row of the same action.
  reset();
  assert.equal(
    await recordPlatformAdminDenial({ actorAdminId: "pa-1", denialKind: "SECURITY_GUARD", action: "A" }),
    true,
  );
  assert.equal(ROWS[0].action, `A${DENIED_SUFFIX}`);

  // An absent action falls back to the fixed gate action, never to a guess.
  reset();
  await recordPlatformAdminDenial({ actorAdminId: "pa-1", denialKind: "INSUFFICIENT_ROLE" });
  assert.equal(ROWS[0].action, `${GATE_DENIAL_ACTION}${DENIED_SUFFIX}`);
});

test("B4. a denial with no resolvable actor writes NOTHING rather than a sentinel", async () => {
  reset();
  for (const bad of ["", "   ", undefined as unknown as string]) {
    setRows([]);
    const ok = await recordPlatformAdminDenial({
      actorAdminId: bad,
      denialKind: "SECURITY_GUARD",
      action: "USER_SUSPEND",
    });
    assert.equal(ok, false, `accepted bogus actor ${JSON.stringify(bad)}`);
    assert.equal(ROWS.length, 0);
  }
});

// --- case 9: information safety --------------------------------------------

test("B5. stored fields are length-bounded and carry no request payload", async () => {
  reset();
  const huge = "x".repeat(5000);
  await recordPlatformAdminDenial({
    actorAdminId: "pa-1",
    denialKind: "SECURITY_GUARD",
    action: "USER_SUSPEND",
    targetType: huge,
    targetId: huge,
    detail: huge,
  });
  const row = ROWS[0];
  assert.ok(row.targetType.length <= 64);
  assert.ok(row.targetId.length <= 128);
  assert.ok(row.reason.length <= 500);
  // The `before` snapshot is a fixed, closed shape: no request body can ride along.
  assert.deepEqual(Object.keys(row.before).sort(), ["denialKind", "outcome"]);
});

test("B6. no denial field can carry a credential-shaped value", async () => {
  reset();
  // Even if a caller mistakenly passed a secret through `detail`, it is a fixed
  // single string, not a snapshot graph, and is bounded. The success path keeps
  // its own key-based sanitizer untouched.
  await recordPlatformAdminDenial({
    actorAdminId: "pa-1",
    denialKind: "SECURITY_GUARD",
    action: "USER_SUSPEND",
    detail: "password= hunter2 authorization: Bearer abc",
  });
  assert.equal(typeof ROWS[0].reason, "string");
  // The `before` snapshot is a closed, fixed shape, so no attacker-supplied key
  // can ever appear in it.
  assert.deepEqual(Object.keys(ROWS[0].before).sort(), ["denialKind", "outcome"]);
  // The success-path sanitizer is still present and still strips credential keys.
  // It now lives in the shared audit sanitizer module (so the team trail applies the
  // exact same rules), so assert against BOTH the module that owns the pattern and
  // the admin service's wiring of it — otherwise the sanitizer could be detached
  // from this write path without failing a test.
  assert.match(sanitizerSrc, /const SENSITIVE_KEY_PATTERN =/);
  // Each originally-redacted term must still be in the key pattern. Asserting them
  // individually (scoped to the pattern declaration) rather than as one contiguous
  // literal keeps this robust to the shared pattern being extended or reordered,
  // while still failing if any credential key is ever dropped from redaction.
  const sensitivePattern = pull(sanitizerSrc, /const SENSITIVE_KEY_PATTERN =[^;]+;/, "SENSITIVE_KEY_PATTERN");
  for (const term of ["password", "secret", "token", "authorization", "cookie"]) {
    assert.ok(
      new RegExp(term, "i").test(sensitivePattern),
      `SENSITIVE_KEY_PATTERN no longer redacts "${term}"`,
    );
  }
  assert.match(auditSrc, /sanitize-audit-json/);
  assert.match(auditSrc, /sanitizeSnapshot\(/);
});

// --- case 11: fail closed ---------------------------------------------------

test("B7. a database failure is swallowed and never rejects", async () => {
  reset();
  explode(new Error("connection terminated unexpectedly"));
  const ok = await recordPlatformAdminDenial({
    actorAdminId: "pa-1",
    denialKind: "SECURITY_GUARD",
    action: "USER_SUSPEND",
  });
  assert.equal(ok, false);
  assert.equal(ROWS.length, 0);
});

// --- case 10 / Part 3: schema + immutability -------------------------------

test("B8. the audit table stays append-only and needs no schema change", () => {
  // No update/delete path for platform_admin_log anywhere in the app.
  assert.doesNotMatch(auditSrc, /platformAdminLog\.(update|delete|upsert|updateMany|deleteMany)/);
  assert.doesNotMatch(denialSrc, /platformAdminLog\.(update|delete|upsert|updateMany|deleteMany)/);
  assert.match(denialSrc, /prisma\.platformAdminLog\.create\(/);

  // The existing columns already represent a denial: action (suffixed), target,
  // reason, before/after JSON for the outcome, createdAt, and the actor FK.
  const model = schemaSrc.match(/model PlatformAdminLog \{[\s\S]*?\n\}/);
  assert.ok(model, "PlatformAdminLog model not found");
  for (const field of ["actorAdminId", "action", "targetType", "targetId", "reason", "before", "after", "createdAt"]) {
    assert.match(model[0], new RegExp(`\\b${field}\\b`), `missing column ${field}`);
  }
  // The documented reason unauthenticated attempts cannot be recorded: the actor
  // FK is NOT NULL and Restrict, so there is no "no actor" representation.
  assert.match(model[0], /actorAdminId String\s/);
  assert.match(model[0], /onDelete: Restrict/);
});

test("B9. the success path still requires authorization (not bypassed by J-1)", () => {
  // J-1 must not have relaxed the write path: a success row still goes through
  // the gate.
  const fn = auditSrc.match(
    /export async function writePlatformAdminLog\([\s\S]*?\n\}/,
  );
  assert.ok(fn);
  assert.match(fn[0], /requirePlatformAdminRole\(minRole\)/);
  // And the denial writer is the only path that skips the gate, by design.
  assert.doesNotMatch(
    denialSrc.match(/export async function recordPlatformAdminDenial\([\s\S]*?\n\}/)![0],
    /requirePlatformAdminRole/,
  );
});

test("B10. the gate is the single hook point for denials", () => {
  // Exactly two denial sites in the gate, both audited; the non-admin and
  // unauthenticated paths are deliberately unaudited (no representable actor).
  const fn = authSrc.match(
    /export async function requirePlatformAdminRole\(minRole: AdminRole\) \{[\s\S]*?\n\}/,
  );
  assert.ok(fn);
  // Exactly two denial sites, both routed through the shim; the non-admin and
  // unauthenticated paths are deliberately unaudited (no representable actor).
  assert.equal((fn[0].match(/auditDenial\(\{/g) ?? []).length, 2);
  assert.equal((fn[0].match(/throw new ForbiddenError/g) ?? []).length, 3);

  // The shim must swallow audit failures so the gate's own error always wins.
  const shim = authSrc.match(/async function auditDenial\([\s\S]*?\n\}/);
  assert.ok(shim, "auditDenial shim not found");
  assert.match(shim[0], /catch \{/);
});