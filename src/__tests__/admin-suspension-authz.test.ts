// C-1 regression tests — suspended platform-administrator authority.
//
// Finding: requirePlatformAdminRole() resolved the session with
// `ignoreSuspension: true` and then compared only `admin.role`, never the
// live User.status. Because `platform_admin` has no status/active column, the
// documented justification ("governed separately by an active PlatformAdmin
// row") had nothing behind it: a SUSPENDED platform admin kept full Admin
// Console authority, including on a session that was never invalidated.
//
// requirePlatformAdminRole is module-private-by-convention (exported, but its
// deps — prisma, requireUser, server-only — are not injectable), and its
// exported wrapper needs a live database plus a real session. Rather than
// re-implement the gate (which would test nothing), this suite extracts the
// REAL declarations from the source and executes them against stub helpers.
// Every behaviour asserted below is the backend's own code.
//
// Run: npx tsx src/__tests__/admin-suspension-authz.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, rmSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

const AUTH_PATH = path.join(import.meta.dirname, "..", "lib", "admin", "admin-auth.ts");
const src = readFileSync(AUTH_PATH, "utf8");

// Pull a top-level declaration verbatim. `export` is stripped because the
// harness re-exports the bindings in a single list at the bottom.
function declaration(regex: RegExp, label: string): string {
  const m = src.match(regex);
  assert.ok(m, `${label} not found in admin-auth.ts`);
  return m[0].replace(/^export\s+/, "");
}

// ---------------------------------------------------------------------------
// Harness: the real ADMIN_ROLE_RANK + requirePlatformAdminRole, driven by a
// switchable fake session/user row and a fake platform_admin table.
// ---------------------------------------------------------------------------

const harnessPath = path.join(os.tmpdir(), `admin-suspension-harness-${process.pid}.ts`);
writeFileSync(
  harnessPath,
  [
    declaration(
      /const ADMIN_ROLE_RANK: Record<AdminRole, number> = \{[\s\S]*?\n\};/,
      "ADMIN_ROLE_RANK",
    ),
    // J-1 denial-audit shim added to the gate; stubbed here so this suite keeps
    // asserting the gate's authorization behaviour and nothing else.
    declaration(/async function auditDenial\([\s\S]*?\n\}/, "auditDenial"),
    `let DENIAL_WRITES = 0;`,
    `async function recordPlatformAdminDenial() { DENIAL_WRITES++; return true; }`,
    `const GATE_DENIAL_ACTION = "ADMIN_AUTHORIZATION";`,
    declaration(
      /export async function requirePlatformAdminRole\(minRole: AdminRole\) \{[\s\S]*?\n\}/,
      "requirePlatformAdminRole",
    ),
    // --- stubs for the gate's dependencies -----------------------------------
    `type AdminRole = "SUPPORT_ADMIN" | "SUPER_ADMIN";`,
    `class ForbiddenError extends Error { constructor(m: string) { super(m); this.name = "ForbiddenError"; } }`,
    `class UnauthorizedError extends Error { constructor(m: string) { super(m); this.name = "UnauthorizedError"; } }`,
    // switchable world
    `let SESSION: { id: string } | null = null;`,
    `let USER_STATUS: "ACTIVE" | "SUSPENDED" = "ACTIVE";`,
    `let ADMIN_ROW: { userId: string; role: AdminRole } | null = null;`,
    // records whether a caller ever tried to skip the suspension test
    `let SUSPENSION_CHECKED = false;`,
    `function setWorld(o: {`,
    `  session: { id: string } | null;`,
    `  status: "ACTIVE" | "SUSPENDED";`,
    `  admin: { userId: string; role: AdminRole } | null;`,
    `}) { SESSION = o.session; USER_STATUS = o.status; ADMIN_ROW = o.admin; SUSPENSION_CHECKED = false; }`,
    `async function requireUser(options: { ignoreSuspension?: boolean } = {}) {`,
    `  if (!SESSION) throw new UnauthorizedError("Authentication required");`,
    `  if (options.ignoreSuspension) {`,
    `    // the gate is expected to perform its own suspension test`,
    `    SUSPENSION_CHECKED = true;`,
    `  } else if (USER_STATUS === "SUSPENDED") {`,
    `    throw new Error("Your account has been suspended");`,
    `  }`,
    `  return { user: { id: SESSION.id, status: USER_STATUS } };`,
    `}`,
    `const prisma = {`,
    `  platformAdmin: {`,
    `    findUnique: async ({ where }: { where: { userId: string } }) =>`,
    `      ADMIN_ROW && ADMIN_ROW.userId === where.userId ? ADMIN_ROW : null,`,
    `  },`,
    `};`,
    `export { setWorld, requirePlatformAdminRole, ForbiddenError, UnauthorizedError };`,
  ].join("\n"),
  "utf8",
);

const harness = createRequire(import.meta.url)(harnessPath) as {
  setWorld: (o: {
    session: { id: string } | null;
    status: "ACTIVE" | "SUSPENDED";
    admin: { userId: string; role: "SUPPORT_ADMIN" | "SUPER_ADMIN" } | null;
  }) => void;
  requirePlatformAdminRole: (minRole: "SUPPORT_ADMIN" | "SUPER_ADMIN") => Promise<{
    user: { id: string; status: string | null };
    admin: { role: string };
  }>;
  ForbiddenError: new (m: string) => Error;
  UnauthorizedError: new (m: string) => Error;
  suspensionChecked: boolean;
};
rmSync(harnessPath, { force: true });

const { setWorld, requirePlatformAdminRole, ForbiddenError } = harness;

const ADMIN_ID = "admin-1";
const asSupport = { userId: ADMIN_ID, role: "SUPPORT_ADMIN" } as const;
const asSuper = { userId: ADMIN_ID, role: "SUPER_ADMIN" } as const;

/** Run the gate and classify the outcome. */
async function attempt(minRole: "SUPPORT_ADMIN" | "SUPER_ADMIN") {
  try {
    const res = await requirePlatformAdminRole(minRole);
    return { ok: true as const, role: res.admin.role };
  } catch (e) {
    const err = e as Error;
    const name = err?.name ?? "";
    return {
      ok: false as const,
      kind:
        name === "ForbiddenError"
          ? ("forbidden" as const)
          : name === "UnauthorizedError"
          ? ("unauthorized" as const)
          : ("other" as const),
      message: err?.message ?? String(e),
    };
  }
}

// --- 1. active SUPER_ADMIN is authorized -------------------------------------

test("active SUPER_ADMIN is authorized at both tiers", async () => {
  setWorld({ session: { id: ADMIN_ID }, status: "ACTIVE", admin: asSuper });
  assert.deepEqual(await attempt("SUPER_ADMIN"), { ok: true, role: "SUPER_ADMIN" });
  assert.deepEqual(await attempt("SUPPORT_ADMIN"), { ok: true, role: "SUPER_ADMIN" });
});

// --- 2. active SUPPORT is authorized only for permitted operations -----------

test("active SUPPORT_ADMIN reads are allowed but SUPER_ADMIN operations are refused", async () => {
  setWorld({ session: { id: ADMIN_ID }, status: "ACTIVE", admin: asSupport });
  assert.deepEqual(await attempt("SUPPORT_ADMIN"), { ok: true, role: "SUPPORT_ADMIN" });

  const denied = await attempt("SUPER_ADMIN");
  assert.equal(denied.ok, false);
  assert.equal(denied.kind, "forbidden");
  assert.match((denied as { message: string }).message, /Insufficient administrator privileges/);
});

// --- 3. suspended SUPER_ADMIN is denied --------------------------------------

test("suspended SUPER_ADMIN is denied at every tier", async () => {
  setWorld({ session: { id: ADMIN_ID }, status: "SUSPENDED", admin: asSuper });
  for (const tier of ["SUPPORT_ADMIN", "SUPER_ADMIN"] as const) {
    const res = await attempt(tier);
    assert.equal(res.ok, false, `suspended SUPER_ADMIN must be denied for ${tier}`);
    assert.equal(res.kind, "forbidden");
    assert.match((res as { message: string }).message, /suspended/i);
  }
});

// --- 4. suspended SUPPORT is denied ------------------------------------------

test("suspended SUPPORT_ADMIN is denied", async () => {
  setWorld({ session: { id: ADMIN_ID }, status: "SUSPENDED", admin: asSupport });
  const res = await attempt("SUPPORT_ADMIN");
  assert.equal(res.ok, false);
  assert.equal(res.kind, "forbidden");
  assert.match((res as { message: string }).message, /suspended/i);
});

// --- 5. stale session belonging to a now-suspended admin is denied -----------

test("a still-valid session does not survive suspension", async () => {
  // The session object is identical before and after; only the DB status moves.
  setWorld({ session: { id: ADMIN_ID }, status: "ACTIVE", admin: asSuper });
  assert.equal((await attempt("SUPER_ADMIN")).ok, true);

  setWorld({ session: { id: ADMIN_ID }, status: "SUSPENDED", admin: asSuper });
  const after = await attempt("SUPER_ADMIN");
  assert.equal(after.ok, false, "suspension must not require a logout or session expiry");
  assert.match((after as { message: string }).message, /suspended/i);
});

test("the gate reads status live on every call, not once per session", async () => {
  setWorld({ session: { id: ADMIN_ID }, status: "ACTIVE", admin: asSuper });
  await requirePlatformAdminRole("SUPER_ADMIN");
  // Flip the DB row behind the gate's back; the next call must observe it.
  setWorld({ session: { id: ADMIN_ID }, status: "SUSPENDED", admin: asSuper });
  await assert.rejects(() => requirePlatformAdminRole("SUPER_ADMIN"), ForbiddenError);
  setWorld({ session: { id: ADMIN_ID }, status: "ACTIVE", admin: asSuper });
  assert.equal((await attempt("SUPER_ADMIN")).ok, true, "reactivation restores authority");
});

// --- 6. unauthenticated is denied -------------------------------------------

test("unauthenticated request is refused with 401-class UnauthorizedError", async () => {
  setWorld({ session: null, status: "ACTIVE", admin: asSuper });
  const res = await attempt("SUPER_ADMIN");
  assert.equal(res.ok, false);
  assert.equal(res.kind, "unauthorized");
});

// --- 7. normal customer user is denied ---------------------------------------

test("a signed-in non-admin is refused, active or suspended alike", async () => {
  for (const status of ["ACTIVE", "SUSPENDED"] as const) {
    setWorld({ session: { id: "customer-9" }, status, admin: null });
    const res = await attempt("SUPER_ADMIN");
    assert.equal(res.ok, false);
    assert.equal(res.kind, "forbidden");
    assert.match((res as { message: string }).message, /Administrator access required/);
  }
});

// --- 8. no alternate authorization path can bypass suspension ----------------

test("suspension is enforced inside the single shared gate", () => {
  // Every admin service must reach authorization through this function. If a
  // new service resolved the admin row itself, the invariant would be lost.
  const gateBody = declaration(
    /export async function requirePlatformAdminRole\(minRole: AdminRole\) \{[\s\S]*?\n\}/,
    "requirePlatformAdminRole",
  );
  assert.match(gateBody, /user\.status === "SUSPENDED"/);
  assert.ok(
    gateBody.indexOf('user.status === "SUSPENDED"') < gateBody.indexOf("ADMIN_ROLE_RANK[admin.role] <"),
    "suspension must be checked before the tier comparison",
  );

  // admin-auth.ts is the only definition; directory-admin-service re-exports it
  // rather than re-implementing it.
  const directoryService = readFileSync(
    path.join(import.meta.dirname, "..", "lib", "directory", "directory-admin-service.ts"),
    "utf8",
  );
  assert.match(
    directoryService,
    /export \{ requirePlatformAdmin, requirePlatformAdminRole \} from "@\/lib\/admin\/admin-auth";/,
  );
  assert.ok(
    !/function requirePlatformAdminRole\s*\(/.test(directoryService),
    "directory-admin-service must not define its own gate",
  );

  // And no admin service may read platform_admin outside the gate.
  const adminLib = path.join(import.meta.dirname, "..", "lib", "admin");
  const offenders: string[] = [];
  for (const f of readdirSync(adminLib) as string[]) {
    if (!f.endsWith(".ts") || f === "admin-auth.ts") continue;
    const body = readFileSync(path.join(adminLib, f), "utf8");
    if (/prisma\.platformAdmin\.find/.test(body)) offenders.push(f);
  }
  assert.deepEqual(offenders, [], "only admin-auth.ts may resolve the platform_admin row");
});

// --- 9. existing legitimate behaviour is unchanged ---------------------------

test("active-tier behaviour and the non-admin denial message are unchanged", async () => {
  // Messages the console and the existing tests rely on.
  setWorld({ session: { id: "customer-9" }, status: "ACTIVE", admin: null });
  const nonAdmin = await attempt("SUPPORT_ADMIN");
  assert.equal((nonAdmin as { message: string }).message, "Administrator access required");

  setWorld({ session: { id: ADMIN_ID }, status: "ACTIVE", admin: asSupport });
  const lowTier = await attempt("SUPER_ADMIN");
  assert.equal((lowTier as { message: string }).message, "Insufficient administrator privileges");

  // ADMIN_ROLE_RANK ordering is untouched.
  assert.match(src, /SUPPORT_ADMIN: 0,\s*\n\s*SUPER_ADMIN: 1,/);
});

// --- 10. audit write path shares the same gate ------------------------------

test("audit writes are authorized by the same suspension-enforcing gate", () => {
  const audit = readFileSync(
    path.join(import.meta.dirname, "..", "lib", "admin", "admin-audit-service.ts"),
    "utf8",
  );
  // A suspended admin must not be able to append to the audit trail either.
  assert.match(
    audit,
    /import \{ requirePlatformAdminRole \} from "@\/lib\/admin\/admin-auth";/,
    "admin-audit-service must use the shared gate",
  );
  assert.match(audit, /const \{ admin \} = await requirePlatformAdminRole\(minRole\);/);
});

// --- documentation must not re-assert the old behaviour ----------------------

test("comments no longer claim a suspended admin keeps privileged duties", () => {
  const usersService = readFileSync(
    path.join(import.meta.dirname, "..", "lib", "admin", "admin-users-service.ts"),
    "utf8",
  );
  const tenant = readFileSync(path.join(import.meta.dirname, "..", "lib", "business", "tenant.ts"), "utf8");

  assert.ok(
    !/suspended PlatformAdmin can still perform privileged duties/.test(usersService),
    "admin-users-service still documents the pre-fix behaviour",
  );
  assert.ok(
    !/governed separately by an\s*\n\s*\* active PlatformAdmin row/.test(tenant),
    "tenant.ts still documents a PlatformAdmin 'active' row that does not exist",
  );
});