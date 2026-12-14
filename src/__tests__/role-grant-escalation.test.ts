// Focused unit tests for the role → grant-hierarchy core
// (src/lib/authz/role-grants.ts), the privilege-escalation invariant behind
// POST /api/team/invite:
//
//   Only a business OWNER may grant the OWNER role.
//   An invite's `permissions` override may only DELEGATE what the actor holds.
//
// Before the first guard, `inviteTeamMember` accepted any MEMBER_ROLES value (the
// allowlist includes OWNER) from any actor in ["OWNER", "ADMIN"], so an ADMIN
// could mint a new OWNER membership — while the revoke path already refused to
// let a non-owner touch an owner. These tests pin the fix.
//
// Before the SECOND guard, the same invite accepted an arbitrary `permissions`
// override merged onto the target role's baseline with no ceiling, so an ADMIN
// (whose baseline withholds `settings.edit`) could mint a seat that rewrites the
// company's GSTIN / bank account numbers / subscription, and could lift a STAFF
// seat above its documented baseline. The delegation tests below pin that fix.
//
// Run: npx tsx src/__tests__/role-grant-escalation.test.ts

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { ROLES, GRANTABLE_ROLES, canGrantRole, type Role } from "../lib/authz/role-grants";

/** Strip comments so an explanatory comment cannot satisfy an assertion. */
const strip = (src: string) =>
  src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");

/** Extract the text between two markers, for scoping a structural assertion. */
const between = (src: string, start: string, end: string) => {
  const from = src.indexOf(start);
  assert.ok(from > -1, `missing start marker: ${start}`);
  const to = src.indexOf(end, from);
  assert.ok(to > -1, `missing end marker: ${end}`);
  return src.slice(from, to);
};

// `authz-core` reaches `ValidationError` from `@/lib/business/api-error`, which
// carries Next's `import "server-only"` guard. Under plain node (tsx) that
// package throws by design, because there is no React Server Component runtime
// to satisfy it — but everything exercised below is PURE (a role baseline and a
// delegation scan), with no DB, no network and no server runtime involved.
// Neutralize just that guard so the core is importable from a unit test.
// (Same reason `document-lifecycle-rules.test.ts` cannot run today.)
import Module from "node:module";
const moduleInternals = Module as unknown as {
  _load: (request: string, ...rest: unknown[]) => unknown;
};
const originalLoad = moduleInternals._load;
moduleInternals._load = function patchedLoad(this: unknown, request: string, ...rest: unknown[]) {
  if (request === "server-only") return {};
  return originalLoad.call(this, request, ...rest);
} as typeof moduleInternals._load;

// Loaded via require() rather than a static import: the `server-only` patch above
// must be installed first, and a static import is hoisted above it.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const authzCore = require("../lib/authz/authz-core") as typeof import("../lib/authz/authz-core");
const {
  PERMISSION_KEYMAP,
  canPerform,
  effectivePermissions,
  findPermissionEscalations,
  roleDefaultPermissions,
} = authzCore;

type AuthzModule = import("../lib/authz/authz-core").AuthzModule;
type AuthzRole = import("../lib/authz/authz-core").AuthzRole;

describe("role → grant hierarchy (privilege-escalation invariant)", () => {
  it("uses the canonical role vocabulary", () => {
    assert.deepEqual([...ROLES], ["OWNER", "ADMIN", "MANAGER", "STAFF"]);
  });

  it("defines a grantable set for EVERY role (total decision, no undefined)", () => {
    for (const role of ROLES) {
      assert.ok(Array.isArray(GRANTABLE_ROLES[role]), `${role} must have a grantable set`);
      for (const target of GRANTABLE_ROLES[role]) {
        assert.ok(ROLES.includes(target), `${role} must not grant unknown role ${target}`);
      }
    }
    assert.deepEqual(Object.keys(GRANTABLE_ROLES).sort(), [...ROLES].sort());
  });

  it("OWNER may grant every role, including OWNER", () => {
    for (const target of ROLES) {
      assert.equal(canGrantRole("OWNER", target), true, `OWNER must be able to grant ${target}`);
    }
  });

  it("ADMIN may NOT grant OWNER (the regression)", () => {
    assert.equal(canGrantRole("ADMIN", "OWNER"), false);
  });

  it("ADMIN may still grant ADMIN / MANAGER / STAFF (no over-blocking)", () => {
    assert.equal(canGrantRole("ADMIN", "ADMIN"), true);
    assert.equal(canGrantRole("ADMIN", "MANAGER"), true);
    assert.equal(canGrantRole("ADMIN", "STAFF"), true);
  });

  it("MANAGER may grant only MANAGER / STAFF", () => {
    assert.equal(canGrantRole("MANAGER", "MANAGER"), true);
    assert.equal(canGrantRole("MANAGER", "STAFF"), true);
    assert.equal(canGrantRole("MANAGER", "ADMIN"), false);
    assert.equal(canGrantRole("MANAGER", "OWNER"), false);
  });

  it("STAFF may grant only STAFF", () => {
    assert.equal(canGrantRole("STAFF", "STAFF"), true);
    assert.equal(canGrantRole("STAFF", "MANAGER"), false);
    assert.equal(canGrantRole("STAFF", "ADMIN"), false);
    assert.equal(canGrantRole("STAFF", "OWNER"), false);
  });

  it("exact actor × target matrix", () => {
    const expected: Record<Role, Role[]> = {
      OWNER: ["OWNER", "ADMIN", "MANAGER", "STAFF"],
      ADMIN: ["ADMIN", "MANAGER", "STAFF"],
      MANAGER: ["MANAGER", "STAFF"],
      STAFF: ["STAFF"],
    };
    for (const actor of ROLES) {
      for (const target of ROLES) {
        assert.equal(
          canGrantRole(actor, target),
          expected[actor].includes(target),
          `canGrantRole(${actor}, ${target})`,
        );
      }
    }
  });
});

// ---------------------------------------------------------------------------
// PERMISSIONS channel — delegation ceiling for the invite `permissions`
// override. Same concern as the matrix above (who may hand out what during an
// invite), so it lives in the same suite rather than a parallel one.
// ---------------------------------------------------------------------------

/** Every (module, action) pair in the allowlist, expanded. */
function everyKey(): Array<{ module: AuthzModule; action: string }> {
  return Object.entries(PERMISSION_KEYMAP).flatMap(([module, actions]) =>
    actions.map((action) => ({ module: module as AuthzModule, action })),
  );
}

const escalationId = (e: { module: string; action: string }) => `${e.module}.${e.action}`;

/** Mirror of the guard in `inviteTeamMember`: would this invite be accepted? */
function inviteAccepted(
  actor: AuthzRole,
  target: AuthzRole,
  override: Record<string, unknown>,
  actorStored?: unknown,
): boolean {
  if (!canGrantRole(actor, target)) return false;
  const ceiling = effectivePermissions(actor, actorStored);
  return findPermissionEscalations(override, ceiling).length === 0;
}

describe("permissions channel → delegation ceiling (privilege-escalation invariant)", () => {
  it("(2) ADMIN cannot grant settings.edit, which its baseline withholds", () => {
    const override = { settings: { edit: true } };
    assert.equal(canPerform(effectivePermissions("ADMIN", null), "settings", "edit"), false);
    const escalations = findPermissionEscalations(override, effectivePermissions("ADMIN", null));
    assert.deepEqual(escalations.map(escalationId), ["settings.edit"]);
    assert.equal(inviteAccepted("ADMIN", "ADMIN", override), false);
  });

  it("(3) ADMIN cannot grant invoices.delete, which its baseline withholds", () => {
    const override = { invoices: { delete: true } };
    assert.equal(effectivePermissions("ADMIN", null).invoices.delete, false);
    assert.deepEqual(
      findPermissionEscalations(override, effectivePermissions("ADMIN", null)).map(escalationId),
      ["invoices.delete"],
    );
    assert.equal(inviteAccepted("ADMIN", "STAFF", override), false);
  });

  it("(1) OWNER can grant any permission OWNER itself holds", () => {
    const owner = effectivePermissions("OWNER", null);
    for (const { module, action } of everyKey()) {
      if (!canPerform(owner, module, action as never)) continue;
      const override = { [module]: { [action]: true } };
      assert.deepEqual(
        findPermissionEscalations(override, owner),
        [],
        `OWNER must be able to delegate ${module}.${action}`,
      );
    }
    // The concrete escalation case from the audit, for the record.
    assert.equal(inviteAccepted("OWNER", "ADMIN", { settings: { edit: true } }), true);
    assert.equal(inviteAccepted("OWNER", "STAFF", { invoices: { delete: true } }), true);
  });

  it("(4) STAFF cannot escalate itself through the override channel", () => {
    const staff = effectivePermissions("STAFF", null);
    // STAFF's own baseline is view+create only.
    assert.equal(canPerform(staff, "invoices", "create"), true);
    for (const { module, action } of everyKey()) {
      const override = { [module]: { [action]: true } };
      if (canPerform(staff, module, action as never)) {
        assert.equal(
          inviteAccepted("STAFF", "STAFF", override),
          true,
          `STAFF may delegate what it has: ${module}.${action}`,
        );
      } else {
        assert.equal(
          inviteAccepted("STAFF", "STAFF", override),
          false,
          `STAFF must not delegate ${module}.${action}`,
        );
      }
    }
    // Even if a STAFF somehow reached the invite function, it cannot self-elevate.
    assert.equal(inviteAccepted("STAFF", "STAFF", { settings: { edit: true } }), false);
    assert.equal(inviteAccepted("STAFF", "STAFF", { invoices: { delete: true } }), false);
  });

  it("(6) legitimate ADMIN-grantable permissions still work (no over-blocking)", () => {
    const admin = effectivePermissions("ADMIN", null);
    for (const { module, action } of everyKey()) {
      if (!canPerform(admin, module, action as never)) continue;
      const override = { [module]: { [action]: true } };
      assert.deepEqual(
        findPermissionEscalations(override, admin),
        [],
        `ADMIN must keep being able to delegate ${module}.${action}`,
      );
    }
    // The everyday invite shapes must not be broken by the guard.
    assert.equal(inviteAccepted("ADMIN", "STAFF", { invoices: { view: true, create: true } }), true);
    assert.equal(inviteAccepted("ADMIN", "MANAGER", { expenses: { approve: true } }), true);
    assert.equal(inviteAccepted("OWNER", "ADMIN", { settings: { view: true, edit: false } }), true);
  });

  it("narrowing a permission (requested false) is never an escalation", () => {
    // OWNER holds settings.edit; requesting it OFF must stay permitted.
    const owner = effectivePermissions("OWNER", null);
    assert.deepEqual(findPermissionEscalations({ settings: { edit: false } }, owner), []);
    // STAFF holds nothing in settings; requesting both false is still fine.
    const staff = effectivePermissions("STAFF", null);
    assert.deepEqual(findPermissionEscalations({ settings: { edit: false, view: false } }, staff), []);
    // An empty object and an empty module are both no-ops.
    assert.deepEqual(findPermissionEscalations({}, staff), []);
    assert.deepEqual(findPermissionEscalations({ settings: {} }, staff), []);
  });

  it("(8) unknown modules, unknown actions and non-boolean values are still rejected", () => {
    const owner = effectivePermissions("OWNER", null);
    assert.throws(() => findPermissionEscalations({ bogus: { view: true } }, owner), /Unknown permission module 'bogus'/);
    assert.throws(() => findPermissionEscalations({ settings: { nuke: true } }, owner), /Unknown permission 'settings.nuke'/);
    assert.throws(() => findPermissionEscalations({ settings: { edit: "yes" } }, owner), /must be a boolean/);
    assert.throws(() => findPermissionEscalations({ settings: { edit: 1 } }, owner), /must be a boolean/);
    assert.throws(() => findPermissionEscalations({ settings: [] }, owner), /permissions must be an object/);
    assert.throws(() => findPermissionEscalations(null as never, owner), /permissions must be an object/);
  });

  it("(7) the OWNER role still cannot be granted through either channel", () => {
    // Channel 1 — the role field.
    assert.equal(canGrantRole("ADMIN", "OWNER"), false);
    assert.equal(canGrantRole("MANAGER", "OWNER"), false);
    assert.equal(inviteAccepted("ADMIN", "OWNER", {}), false);
    // Channel 2 — OWNER's distinguishing permissions are not a role grant, and
    // an ADMIN still cannot mint them via the override.
    assert.equal(inviteAccepted("ADMIN", "ADMIN", { settings: { edit: true } }), false);
    assert.equal(inviteAccepted("ADMIN", "MANAGER", { vehicles: { manage: true } }), false);
  });

  it("(5) target role defaults remain correct and unclamped by the guard", () => {
    // The guard must NOT strip a target baseline that legitimately exceeds the
    // granting actor: ADMIN may grant MANAGER, whose baseline adds
    // vehicles.manage that ADMIN itself does not have.
    const admin = effectivePermissions("ADMIN", null);
    assert.equal(canPerform(admin, "vehicles", "manage"), false);
    assert.equal(canPerform(roleDefaultPermissions("MANAGER"), "vehicles", "manage"), true);
    assert.equal(inviteAccepted("ADMIN", "MANAGER", {}), true);

    // And the baselines themselves are untouched by the fix.
    assert.equal(roleDefaultPermissions("OWNER").settings.edit, true);
    assert.equal(roleDefaultPermissions("ADMIN").settings.edit, false);
    assert.equal(roleDefaultPermissions("ADMIN").invoices.delete, false);
    assert.equal(roleDefaultPermissions("STAFF").invoices.delete, false);
    assert.equal(roleDefaultPermissions("STAFF").invoices.create, true);
  });

  it("an actor's OWN stored override raises their delegation ceiling (legitimate delegation)", () => {
    // An ADMIN who was themselves granted settings.edit may pass it on. This is
    // the "preserve legitimate delegation" requirement, and the reason the
    // ceiling is the actor's EFFECTIVE permissions rather than their raw role.
    const adminWithSettingsEdit = {
      settings: { view: true, edit: true },
    };
    const ceiling = effectivePermissions("ADMIN", adminWithSettingsEdit);
    assert.equal(canPerform(ceiling, "settings", "edit"), true);
    assert.equal(inviteAccepted("ADMIN", "ADMIN", { settings: { edit: true } }, adminWithSettingsEdit), true);
    // …but only within what they actually hold.
    assert.equal(inviteAccepted("ADMIN", "ADMIN", { invoices: { delete: true } }, adminWithSettingsEdit), false);
  });

  it("a malformed actor override degrades to the role baseline, never to 'grants all'", () => {
    const ceiling = effectivePermissions("ADMIN", { settings: "not-an-object" });
    assert.deepEqual(ceiling, roleDefaultPermissions("ADMIN"));
    assert.equal(inviteAccepted("ADMIN", "ADMIN", { settings: { edit: true } }, { settings: "not-an-object" }), false);
  });

  it("reports EVERY offending key, not just the first", () => {
    const admin = effectivePermissions("ADMIN", null);
    const escalations = findPermissionEscalations(
      { settings: { edit: true }, invoices: { delete: true }, vehicles: { manage: true } },
      admin,
    );
    assert.deepEqual(escalations.map(escalationId).sort(), [
      "invoices.delete",
      "settings.edit",
      "vehicles.manage",
    ]);
  });

  it("mixed override escalates only on the offending keys", () => {
    const admin = effectivePermissions("ADMIN", null);
    // expenses.approve is held by ADMIN; settings.edit is not.
    const escalations = findPermissionEscalations(
      { expenses: { approve: true }, settings: { edit: true } },
      admin,
    );
    assert.deepEqual(escalations.map(escalationId), ["settings.edit"]);
  });
});

// ---------------------------------------------------------------------------
// SERVER WIRING — the pure function above is worthless if the authoritative
// invite path stops calling it. These are structural assertions on the real
// service source (no DB): they pin that the ceiling is enforced SERVER-SIDE, on
// the actor's EFFECTIVE permissions, BEFORE the membership is persisted, and
// that both escalation guards remain independent.
// ---------------------------------------------------------------------------

describe("permissions ceiling is enforced server-side in the invite path", () => {
  const team = strip(
    fs.readFileSync(
      path.resolve(process.cwd(), "src/lib/team/team-service.ts"),
      "utf8",
    ),
  );
  const invite = between(team, "export async function inviteTeamMember(", "\n}");

  it("inviteTeamMember calls findPermissionEscalations with the ACTOR's effective permissions", () => {
    assert.match(invite, /findPermissionEscalations\(/);
    assert.match(invite, /effectivePermissions\(\s*ctx\.membership\.role/);
    // The ceiling must come from the actor's stored override, not the raw role.
    assert.match(invite, /ctx\.membership\.permissions/);
  });

  it("the check runs BEFORE the membership is persisted (fails closed)", () => {
    const guardAt = invite.indexOf("findPermissionEscalations(");
    const writeAt = invite.indexOf("tx.businessMember.create(");
    assert.ok(guardAt > -1, "the delegation ceiling must be called in inviteTeamMember");
    assert.ok(writeAt > -1, "the membership create must exist");
    assert.ok(
      guardAt < writeAt,
      "the ceiling check must run before tx.businessMember.create (no persist-then-validate)",
    );
  });

  it("an escalation throws ForbiddenError rather than being silently clamped", () => {
    assert.match(invite, /escalations\.length > 0/);
    const guardBlock = invite.slice(invite.indexOf("escalations.length > 0"));
    assert.match(guardBlock.slice(0, 400), /throw new ForbiddenError/);
    assert.match(guardBlock.slice(0, 400), /cannot grant/i);
  });

  it("the role hierarchy guard is preserved and independent", () => {
    assert.match(invite, /canGrantRole\(ctx\.membership\.role, data\.role\)/);
    assert.match(invite, /Only an owner can grant the owner role/);
  });

  it("preserved invariants: tenant resolution, seat cap, active member", () => {
    assert.match(invite, /requireBusinessRole\(businessId, \["OWNER", "ADMIN"\]\)/);
    assert.match(invite, /assertActiveMember\(ctx\)/);
    assert.match(invite, /assertCreateAllowed\(tx, businessId, "teamMembers"\)/);
  });

  it("the persisted value is still the normalized role baseline + override", () => {
    assert.match(invite, /permissions: data\.permissions/);
    assert.match(team, /function normalizePermissions\(role: AuthzRole, raw: unknown\)/);
    assert.match(team, /mergePermissions\(roleDefaultPermissions\(role\), assertPlainObject\(raw\)\)/);
  });

  it("the ADD MEMBER UI is not treated as the enforcement point", () => {
    const modal = strip(
      fs.readFileSync(
        path.resolve(process.cwd(), "src/components/team/AddTeamMemberModal.tsx"),
        "utf8",
      ),
    );
    // The modal may keep its UX affordances, but it must not contain an
    // authoritative authorization decision.
    assert.doesNotMatch(modal, /canPerform|effectivePermissions|requirePlatformAdmin/);
  });
});
