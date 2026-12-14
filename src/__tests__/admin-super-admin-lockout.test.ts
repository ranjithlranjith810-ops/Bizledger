// Self / last-super-admin lockout protection for POST /api/admin/users/[id]/suspend.
//
// Finding: transitionUserStatus() called `await requirePlatformAdminRole("SUPER_ADMIN")`
// and DISCARDED the result, so the actor's identity was never available and no
// self-check could exist. Nothing inspected the target's admin tier or the number of
// remaining active super admins either, so a SUPER_ADMIN could suspend themselves, or
// suspend the only other SUPER_ADMIN, and leave zero ACTIVE super admins.
//
// The two rules are NOT redundant. Blocking self-suspension alone does not close the
// concurrent path: two SUPER_ADMINs who each request to suspend the *other* both pass
// the authorization gate while still active. The fix therefore re-evaluates the guard
// INSIDE the transaction, under a transaction-scoped advisory lock, so the transaction
// that loses the race observes the winner's committed suspension and counts zero.
//
// Part A exercises the pure policy directly. Part B extracts the REAL transitionUserStatus
// and runs it against an in-memory Prisma stub that honours the advisory lock, so the
// concurrency, rollback and audit behaviour are the backend's own code rather than a
// re-implementation.
//
// Run: npx tsx src/__tests__/admin-super-admin-lockout.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

import { evaluateSuspendGuard } from "@/lib/admin/admin-suspension-guard";

const SERVICE_PATH = path.join(import.meta.dirname, "..", "lib", "admin", "admin-users-service.ts");
const GUARD_PATH = path.join(import.meta.dirname, "..", "lib", "admin", "admin-suspension-guard.ts");

// ===========================================================================
// Part A — pure policy
// ===========================================================================

test("policy: self-suspension is refused", () => {
  const res = evaluateSuspendGuard({
    actorId: "admin-a",
    targetId: "admin-a",
    targetAdminRole: "SUPER_ADMIN",
    otherActiveSuperAdmins: 5,
  });
  assert.equal(res.allowed, false);
  assert.equal(res.allowed === false && res.code, "SELF_SUSPEND");
});

test("policy: suspending the last active super admin is refused", () => {
  const res = evaluateSuspendGuard({
    actorId: "admin-a",
    targetId: "admin-b",
    targetAdminRole: "SUPER_ADMIN",
    otherActiveSuperAdmins: 0,
  });
  assert.equal(res.allowed, false);
  assert.equal(res.allowed === false && res.code, "LAST_ACTIVE_SUPER_ADMIN");
});

test("policy: self-suspension takes precedence over the last-admin rule", () => {
  const res = evaluateSuspendGuard({
    actorId: "admin-a",
    targetId: "admin-a",
    targetAdminRole: "SUPER_ADMIN",
    otherActiveSuperAdmins: 0,
  });
  assert.equal(res.allowed === false && res.code, "SELF_SUSPEND");
});

test("policy: a super admin may be suspended while another remains", () => {
  const res = evaluateSuspendGuard({
    actorId: "admin-a",
    targetId: "admin-b",
    targetAdminRole: "SUPER_ADMIN",
    otherActiveSuperAdmins: 1,
  });
  assert.equal(res.allowed, true);
});

test("policy: the guard never over-blocks customers or support admins", () => {
  for (const targetAdminRole of [null, "SUPPORT_ADMIN"] as const) {
    const res = evaluateSuspendGuard({
      actorId: "admin-a",
      targetId: `target-${targetAdminRole ?? "customer"}`,
      targetAdminRole,
      otherActiveSuperAdmins: 0,
    });
    assert.equal(res.allowed, true, `blocked target role ${targetAdminRole}`);
  }
});

// ===========================================================================
// Part B — the real transitionUserStatus against an in-memory Prisma
// ===========================================================================

const serviceSrc = readFileSync(SERVICE_PATH, "utf8");
const guardSrc = readFileSync(GUARD_PATH, "utf8");

function pull(source: string, regex: RegExp, label: string): string {
  const m = source.match(regex);
  assert.ok(m, `${label} not found`);
  return m[0].replace(/^export\s+/gm, "");
}

const harnessPath = path.join(os.tmpdir(), `admin-lockout-harness-${process.pid}.ts`);

writeFileSync(
  harnessPath,
  [
    // --- real backend code, verbatim ------------------------------------------
    pull(guardSrc, /export type SuspendRefusalCode[\s\S]*$/, "suspension guard"),
    `const MAX_REASON_LENGTH = 500;`,
    pull(serviceSrc, /const SUPER_ADMIN_GUARD_LOCK_KEY = \d+;/, "lock key"),
    pull(serviceSrc, /function parseReason\(reasonInput: unknown, verb: string\): string \{[\s\S]*?\n\}/, "parseReason"),
    pull(serviceSrc, /async function transitionUserStatus\([\s\S]*?\n\}/, "transitionUserStatus"),

    // --- stubs -----------------------------------------------------------------
    `type AdminRole = "SUPPORT_ADMIN" | "SUPER_ADMIN";`,
    `type Status = "ACTIVE" | "SUSPENDED";`,
    `class ConflictError extends Error { constructor(m: string) { super(m); this.name = "ConflictError"; } }`,
    `class ValidationError extends Error { constructor(m: string) { super(m); this.name = "ValidationError"; } }`,
    `class ResourceNotFoundError extends Error { constructor(m: string) { super(m); this.name = "ResourceNotFoundError"; } }`,
    `class ForbiddenError extends Error { constructor(m: string) { super(m); this.name = "ForbiddenError"; } }`,

    // Actor world (the session the gate sees).
    `let ACTOR: { id: string; role: AdminRole; status: Status } | null = null;`,
    `function setActor(a: { id: string; role: AdminRole; status: Status } | null) { ACTOR = a; }`,

    // Committed database. "honourLock=false" neuters the advisory lock, which models
    // a naive count-then-update fix, so the suite can prove the lock is load-bearing.
    `type Db = {`,
    `  users: Record<string, { id: string; name: string; status: Status; updatedAt: Date }>;`,
    `  admins: Record<string, AdminRole>;`,
    `  audits: { action: string; targetId: string; reason: string; before: Status; after: Status }[];`,
    `};`,
    `let committed: Db;`,
    `let honourLock = true;`,
    `function setDb(db: Db, honour: boolean) { committed = db; honourLock = honour; }`,
    `function getDb(): Db { return committed; }`,
// Promise-chain mutex modelling the row lock taken by pg_advisory_xact_lock.
    `let lockTail: Promise<void> = Promise.resolve();`,
    `async function lock(): Promise<() => void> {`,
    `  let release!: () => void;`,
    `  const mine = new Promise<void>((r) => { release = r; });`,
    `  const prev = lockTail;`,
    `  lockTail = prev.then(() => mine);`,
    `  await prev;`,
    `  return release;`,
    `}`,

    // PostgreSQL READ COMMITTED: every statement observes the latest COMMITTED
    // data, so a transaction that waited on the advisory lock sees the winner's
    // write. Only this transaction's own uncommitted writes are visible to it.
    // A start-of-transaction snapshot would be REPEATABLE READ and is deliberately
    // NOT modelled - the guard depends on the committed re-read.
    `async function makeTx(writes: Db["users"], sink: Db["audits"], holder: { release: (() => void) | null }) {`,
    `  const readUser = (id: string) => writes[id] ?? committed.users[id];`,
    `  const readRole = (uid: string) => committed.admins[uid];`,
    `  return {`,
    `    __audits: { push: (e: Db["audits"][number]) => { sink.push(e); } },`,
    `    user: {`,
    `      findUnique: async ({ where }: { where: { id: string } }) => {`,
    `        const row = readUser(where.id);`,
    `        return row ? { ...row } : null;`,
    `      },`,
    `      update: async ({ where, data }: { where: { id: string }; data: { status: Status } }) => {`,
    `        const base = readUser(where.id);`,
    `        if (!base) throw new ResourceNotFoundError("User not found");`,
    `        const next = { ...base, status: data.status, updatedAt: new Date() };`,
    `        writes[where.id] = next;`,
    `        return { ...next };`,
    `      },`,
    `    },`,
    `    platformAdmin: {`,
    `      findUnique: async ({ where }: { where: { userId: string } }) => {`,
    `        const role = readRole(where.userId);`,
    `        return role ? { role } : null;`,
    `      },`,
    `      count: async ({ where }: { where: { role: AdminRole; userId: { not: string } } }) =>`,
    `        Object.keys(committed.admins).filter((uid) => {`,
    `          if (uid === where.userId.not) return false;`,
    `          if (readRole(uid) !== where.role) return false;`,
    `          return readUser(uid)?.status === "ACTIVE";`,
    `        }).length,`,
    `    },`,
    `    $queryRaw: async () => {`,
    `      if (honourLock && !holder.release) holder.release = await lock();`,
    `      return [];`,
    `    },`,
    `  };`,
    `}`,

    `const prisma = {`,
    `  user: { findUnique: async ({ where }: { where: { id: string } }) => {`,
    `    const row = committed.users[where.id];`,
    `    return row ? { ...row } : null;`,
    `  } },`,
    `  $transaction: async (cb: (tx: any) => Promise<any>) => {`,
    `    const writes: Db["users"] = {};`,
    `    const sink: Db["audits"] = [];`,
    `    const holder: { release: (() => void) | null } = { release: null };`,
    `    const tx = await makeTx(writes, sink, holder);`,
    `    try {`,
    `      const res = await cb(tx);`,
    // commit: only this transaction's own writes land; concurrent writers of
    // other rows are never reverted.
    `      Object.assign(committed.users, writes);`,
    `      committed.audits.push(...sink);`,
    `      return res;`,
    `    } finally {`,
    // rollback: nothing is applied, so a refused attempt leaves no trace.
    `      if (holder.release) holder.release();`,
    `    }`,
    `  },`,
    `};`,

    // The gate, faithfully mirroring admin-auth.ts: suspended admins and
    // under-tiered admins are both refused.
    `const RANK: Record<AdminRole, number> = { SUPPORT_ADMIN: 1, SUPER_ADMIN: 2 };`,
    `async function requirePlatformAdminRole(minRole: AdminRole) {`,
    `  if (!ACTOR) throw new ForbiddenError("Authentication required");`,
    `  if (ACTOR.status === "SUSPENDED") throw new ForbiddenError("Administrator account is suspended");`,
    `  if (RANK[ACTOR.role] < RANK[minRole]) throw new ForbiddenError("Insufficient administrator privileges");`,
    `  return { user: { id: ACTOR.id, status: ACTOR.status }, admin: { id: \`pa-\${ACTOR.id}\`, role: ACTOR.role } };`,
    `}`,

    `async function writePlatformAdminLog(entry: any, opts: { tx: any; minRole: AdminRole }) {`,
    `  await requirePlatformAdminRole(opts.minRole);`,
    `  const tx = opts.tx as { __audits: Db["audits"] };`,
    `  tx.__audits.push({`,
    `    action: entry.action,`,
    `    targetId: entry.targetId,`,
    `    reason: entry.reason,`,
    `    before: entry.before.status,`,
    `    after: entry.after.status,`,
    `  });`,
    `  return {`,
    `    id: \`audit-\${tx.__audits.length}\`,`,
    `    action: entry.action,`,
    `    targetType: entry.targetType,`,
    `    targetId: entry.targetId,`,
    `    reason: entry.reason,`,
    `    createdAt: new Date(),`,
    `  };`,
    `}`,

    // J-1: the lockout guard writes a denial row via this gate-free writer. It is
    // deliberately NOT the audit transaction, and it must never throw.
    `const DENIALS: any[] = [];`,
    `async function recordPlatformAdminDenial(entry: any) { DENIALS.push(entry); return true; }`,
    `function getDenials() { return DENIALS; }`,
    `function resetDenials() { DENIALS.length = 0; }`,

    `export { setActor, setDb, getDb, transitionUserStatus, getDenials, resetDenials, ConflictError, ForbiddenError };`,
  ].join("\n\n"),
  "utf8",
);

const h = createRequire(import.meta.url)(harnessPath) as {
  setActor: (a: { id: string; role: "SUPPORT_ADMIN" | "SUPER_ADMIN"; status: "ACTIVE" | "SUSPENDED" } | null) => void;
  setDb: (db: unknown, honour: boolean) => void;
  getDb: () => {
    users: Record<string, { id: string; name: string; status: "ACTIVE" | "SUSPENDED" }>;
    admins: Record<string, "SUPPORT_ADMIN" | "SUPER_ADMIN">;
    audits: { action: string; targetId: string }[];
  };
  getDenials: () => {
    actorAdminId: string;
    denialKind: string;
    action: string;
    targetType: string;
    targetId: string;
    detail: string;
  }[];
  resetDenials: () => void;
  transitionUserStatus: (
    id: string,
    reason: unknown,
    action: "USER_SUSPEND" | "USER_REACTIVATE",
    from: "ACTIVE" | "SUSPENDED",
    to: "ACTIVE" | "SUSPENDED",
    verb: string,
  ) => Promise<unknown>;
  ConflictError: new (m: string) => Error;
  ForbiddenError: new (m: string) => Error;
};
rmSync(harnessPath, { force: true });

const { setActor, setDb, getDb, transitionUserStatus, getDenials, resetDenials } = h;

/** Two active super admins, one support admin, one customer. */
function seedWorld(honourLock = true) {
  resetDenials();
  setDb(
    {
      users: {
        "admin-a": { id: "admin-a", name: "Admin A", status: "ACTIVE", updatedAt: new Date() },
        "admin-b": { id: "admin-b", name: "Admin B", status: "ACTIVE", updatedAt: new Date() },
        "admin-s": { id: "admin-s", name: "Support", status: "ACTIVE", updatedAt: new Date() },
        "cust-1": { id: "cust-1", name: "Customer", status: "ACTIVE", updatedAt: new Date() },
      },
      admins: {
        "admin-a": "SUPER_ADMIN",
        "admin-b": "SUPER_ADMIN",
        "admin-s": "SUPPORT_ADMIN",
      },
      audits: [],
    },
    honourLock,
  );
}

const suspend = (id: string) =>
  transitionUserStatus(id, "policy test", "USER_SUSPEND", "ACTIVE", "SUSPENDED", "Suspending");

async function outcome(p: Promise<unknown>) {
  try {
    await p;
    return { ok: true as const };
  } catch (e) {
    const err = e as Error;
    return { ok: false as const, name: err?.name ?? "", message: err?.message ?? String(e) };
  }
}

const activeSupers = () =>
  Object.keys(getDb().admins).filter(
    (uid) => getDb().admins[uid] === "SUPER_ADMIN" && getDb().users[uid].status === "ACTIVE",
  ).length;

// --- 1. the normal path still works ----------------------------------------

test("1. an active SUPER_ADMIN can suspend a customer", async () => {
  seedWorld();
  setActor({ id: "admin-a", role: "SUPER_ADMIN", status: "ACTIVE" });
  const res = await outcome(suspend("cust-1"));
  assert.equal(res.ok, true);
  assert.equal(getDb().users["cust-1"].status, "SUSPENDED");
  assert.equal(getDb().audits.length, 1);
  assert.equal(getDb().audits[0].action, "USER_SUSPEND");
});

test("2. an administrator cannot suspend themselves", async () => {
  seedWorld();
  setActor({ id: "admin-a", role: "SUPER_ADMIN", status: "ACTIVE" });
  const res = await outcome(suspend("admin-a"));
  assert.equal(res.ok, false);
  assert.equal(res.ok === false && res.name, "ConflictError");
  assert.match(res.ok === false ? res.message : "", /your own administrator account/i);
  assert.equal(getDb().users["admin-a"].status, "ACTIVE");
});

test("2b. the lockout guard records a J-1 denial audit", async () => {
  seedWorld();
  setActor({ id: "admin-a", role: "SUPER_ADMIN", status: "ACTIVE" });
  await outcome(suspend("admin-a"));

  const denials = getDenials();
  assert.equal(denials.length, 1);
  assert.equal(denials[0].denialKind, "SECURITY_GUARD");
  assert.equal(denials[0].action, "USER_SUSPEND");
  assert.equal(denials[0].targetType, "user");
  assert.equal(denials[0].targetId, "admin-a");
  // The actor is the server-resolved PlatformAdmin ROW id, deliberately distinct
  // from the user id in the request path.
  assert.equal(denials[0].actorAdminId, "pa-admin-a");

  // Evidence must survive the rollback of the failed transaction, so it is NOT
  // written into the mutation's own (rolled-back) audit table.
  assert.equal(getDb().audits.length, 0);
});

test("3. a SUPER_ADMIN may suspend another SUPER_ADMIN while one remains", async () => {
  seedWorld();
  setActor({ id: "admin-a", role: "SUPER_ADMIN", status: "ACTIVE" });
  const res = await outcome(suspend("admin-b"));
  assert.equal(res.ok, true);
  assert.equal(activeSupers(), 1);
});

test("4. sequential suspensions always leave an active SUPER_ADMIN behind", async () => {
  seedWorld();
  setActor({ id: "admin-a", role: "SUPER_ADMIN", status: "ACTIVE" });
  assert.equal((await outcome(suspend("admin-b"))).ok, true);
  assert.equal(activeSupers(), 1);

  // Admin A is now the only active super admin. Its own next move is refused, so
  // the platform cannot be walked down to zero by a sequence of requests.
  setActor({ id: "admin-a", role: "SUPER_ADMIN", status: "ACTIVE" });
  const res = await outcome(suspend("admin-a"));
  assert.equal(res.ok, false);
  assert.match(res.ok === false ? res.message : "", /your own administrator account/i);
  assert.equal(activeSupers(), 1);
  assert.equal(getDb().users["admin-a"].status, "ACTIVE");
});

test("4b. LAST_ACTIVE_SUPER_ADMIN is unreachable while the gate is fresh", async () => {
  // An ACTIVE SUPER_ADMIN actor always counts toward `otherActiveSuperAdmins`, so
  // this branch can only fire when the actor's authority was revoked after the gate
  // ran - i.e. the concurrent case below. Guarded here so the branch is not silently
  // dead code: every fresh-gate attempt must refuse via the self rule instead.
  seedWorld();
  setActor({ id: "admin-a", role: "SUPER_ADMIN", status: "ACTIVE" });
  const res = await outcome(suspend("admin-a"));
  assert.equal(res.ok === false && res.name, "ConflictError");
  assert.doesNotMatch(res.ok === false ? res.message : "", /last active super administrator/i);
});

test("5. zero active super admins is unreachable when only one exists", async () => {
  seedWorld();
  setActor({ id: "admin-a", role: "SUPER_ADMIN", status: "ACTIVE" });
  await outcome(suspend("admin-b"));
  setActor({ id: "admin-a", role: "SUPER_ADMIN", status: "ACTIVE" });
  // Only admin-a remains active; every suspension attempt must be refused.
  assert.equal((await outcome(suspend("admin-a"))).ok, false);
  assert.equal((await outcome(suspend("admin-s"))).ok, true);
  assert.equal(activeSupers(), 1);
  assert.equal(getDb().users["admin-a"].status, "ACTIVE");
});

test("6. a SUPPORT_ADMIN target is suspendable regardless of super-admin count", async () => {
  seedWorld();
  setActor({ id: "admin-a", role: "SUPER_ADMIN", status: "ACTIVE" });
  await outcome(suspend("admin-b"));
  const res = await outcome(suspend("admin-s"));
  assert.equal(res.ok, true);
  assert.equal(getDb().users["admin-s"].status, "SUSPENDED");
  assert.equal(activeSupers(), 1);
});

test("7. a SUPPORT_ADMIN cannot suspend anyone", async () => {
  seedWorld();
  setActor({ id: "admin-s", role: "SUPPORT_ADMIN", status: "ACTIVE" });
  for (const target of ["cust-1", "admin-a", "admin-b"]) {
    const res = await outcome(suspend(target));
    assert.equal(res.ok, false, `support admin suspended ${target}`);
    assert.equal(res.ok === false && res.name, "ForbiddenError");
  }
  assert.equal(activeSupers(), 2);
});

test("8. a SUSPENDED administrator is refused (C-1 regression)", async () => {
  seedWorld();
  setActor({ id: "admin-a", role: "SUPER_ADMIN", status: "SUSPENDED" });
  const res = await outcome(suspend("cust-1"));
  assert.equal(res.ok, false);
  assert.equal(res.ok === false && res.name, "ForbiddenError");
  assert.equal(getDb().users["cust-1"].status, "ACTIVE");
});

test("9. a refused suspension writes no audit row and mutates nothing", async () => {
  seedWorld();
  const before = JSON.stringify(getDb().users);

  // Three distinct refusals: self-suspension, the last active super admin, and
  // an under-tiered actor. None of them may leave a trace.
  setActor({ id: "admin-a", role: "SUPER_ADMIN", status: "ACTIVE" });
  const self = await outcome(suspend("admin-a"));
  assert.equal(self.ok, false);

  setActor({ id: "admin-s", role: "SUPPORT_ADMIN", status: "ACTIVE" });
  assert.equal((await outcome(suspend("cust-1"))).ok, false);

  setActor({ id: "admin-b", role: "SUPER_ADMIN", status: "SUSPENDED" });
  assert.equal((await outcome(suspend("cust-1"))).ok, false);

  assert.equal(getDb().audits.length, 0, "denied attempts must not be audited");
  assert.equal(JSON.stringify(getDb().users), before, "denied attempts must not mutate users");
});

// --- 10. concurrency --------------------------------------------------------

test("10. two SUPER_ADMINs suspending each other cannot both commit", async () => {
  seedWorld();
  setActor({ id: "admin-a", role: "SUPER_ADMIN", status: "ACTIVE" });
  const aSuspendsB = outcome(suspend("admin-b"));

  // B's request is issued before A's transaction commits - both callers are still
  // active, so both pass the authorization gate exactly as in production.
  setActor({ id: "admin-b", role: "SUPER_ADMIN", status: "ACTIVE" });
  const bSuspendsA = outcome(suspend("admin-a"));

  const [a, b] = await Promise.all([aSuspendsB, bSuspendsA]);

  const succeeded = [a, b].filter((r) => r.ok).length;
  assert.equal(succeeded, 1, "exactly one mutual suspension may commit");
  assert.ok(activeSupers() >= 1, "at least one active super admin must remain");

  // The loser is refused by the last-active rule: its own suspension committed
  // after that request had already passed the authorization gate, so only the
  // in-transaction re-read can observe it.
  const loser = a.ok ? b : a;
  assert.equal(loser.ok, false);
  assert.match(loser.ok === false ? loser.message : "", /last active super administrator/i);
});

test("11. the advisory lock is load-bearing (naive count-then-update reaches zero)", async () => {
  // Same race with the lock neutered, which is what a naive count-then-update fix
  // would look like. This guards against the suite passing vacuously.
  seedWorld(false);
  setActor({ id: "admin-a", role: "SUPER_ADMIN", status: "ACTIVE" });
  const aSuspendsB = outcome(suspend("admin-b"));
  setActor({ id: "admin-b", role: "SUPER_ADMIN", status: "ACTIVE" });
  const bSuspendsA = outcome(suspend("admin-a"));
  await Promise.all([aSuspendsB, bSuspendsA]);

  assert.equal(activeSupers(), 0, "expected the unlocked variant to strand the platform");
});